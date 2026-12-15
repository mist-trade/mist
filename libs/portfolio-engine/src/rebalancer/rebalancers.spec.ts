import type { StrategyBar } from '@app/market-data';
import {
  MarketRiskRegime,
  createAllInWithBuffer,
  yuanToLi,
} from '@app/strategy';
import {
  AllInSingleAssetSizer,
  InvalidRebalancerConfigError,
  PortfolioLedger,
  PriorityCappedAllocator,
  TargetWeightDiffRebalancer,
  TickBlackboard,
  createEntryAnchorEnvelope,
  type PanelSlice,
  type TargetIntent,
} from '@app/portfolio-engine';

function makeBar(
  securityCode: string,
  close: number,
  timestamp: Date,
  overrides: Partial<StrategyBar> = {},
): StrategyBar {
  return {
    securityCode,
    source: 'qmt',
    period: 1440,
    timestamp,
    type: 'complete',
    open: overrides.open ?? close,
    high: overrides.high ?? close,
    low: overrides.low ?? close,
    close,
    volume: overrides.volume ?? '1000000',
    amount: overrides.amount ?? '10000000',
    ...(overrides.isSuspended !== undefined
      ? { isSuspended: overrides.isSuspended }
      : {}),
  };
}

function makeSlice(
  bars: readonly StrategyBar[],
  effectiveTime = new Date('2026-06-01T06:50:00.000Z'),
): PanelSlice {
  const barsBySecurity = new Map<string, StrategyBar>();
  const tradableMask = new Map<string, boolean>();
  for (const bar of bars) {
    barsBySecurity.set(bar.securityCode, bar);
    tradableMask.set(bar.securityCode, bar.isSuspended !== true);
  }
  return {
    effectiveTime,
    tickKind: 'EOD_SENTINEL_1450',
    barsBySecurity,
    tradableMask,
    blackboard: new TickBlackboard().freeze(),
  };
}

describe('Two-phase real-cash rebalancers ([5] & [7])', () => {
  const t1 = new Date('2026-06-01T06:50:00.000Z');
  const anchor = (priceLi: bigint, pluginId = 'plugin.test') =>
    createEntryAnchorEnvelope({
      signalAnchorPriceLi: priceLi,
      originPluginId: pluginId,
    });

  describe('AllInSingleAssetSizer(0.95)', () => {
    it('outputs CASH_BUFFER_RATIO using createAllInWithBuffer(0.95) instead of totalEquity * targetWeight', () => {
      const ledger = new PortfolioLedger({
        cashPoolMode: 'ISOLATED',
        initialCashByStrategyLi: { 'cys-cyc': 1_000_000_000n },
      });
      const slice = makeSlice([makeBar('510300.SH', 4.0, t1)], t1);
      const sizer = new AllInSingleAssetSizer(0.95);

      const buyIntent: TargetIntent = {
        strategyId: 'cys-cyc',
        securityCode: '510300.SH',
        effectiveTime: t1,
        source: 'ALPHA',
        mode: 'EVENT',
        targetWeight: 0.5, // 离散 BUY 绝不按 0.5 * totalEquity 反算
        priorityScore: 100,
        entryAnchors: anchor(4000n, 'plugin.tactical.cyc-breakthrough'),
      };

      expect(
        sizer.planSellOrders({
          slice,
          finalIntents: [buyIntent],
          ledger: ledger.snapshot(t1),
        }),
      ).toEqual([]);

      const buyOrders = sizer.planBuyOrders({
        slice,
        finalIntents: [buyIntent],
        ledgerAfterSells: ledger.snapshot(t1),
      });

      const expectedQty = createAllInWithBuffer(0.95)({
        cashLi: 1_000_000_000n,
        priceLi: yuanToLi(4.0),
        lotSize: 100,
      }).quantity;

      expect(buyOrders).toHaveLength(1);
      expect(buyOrders[0].sizing).toEqual({
        kind: 'CASH_BUFFER_RATIO',
        bufferRatio: 0.95,
        requestedQuantity: expectedQty, // 237_500, NOT 125_000
      });
      expect(buyOrders[0].entryAnchors?.originPluginId).toBe(
        'plugin.tactical.cyc-breakthrough',
      );
    });

    it('halves buffer under ELEVATED_RISK macroRegime and consolidates same-key exit over buy', () => {
      const ledger = new PortfolioLedger({
        cashPoolMode: 'ISOLATED',
        initialCashByStrategyLi: { 'cys-cyc': 1_000_000_000n },
      });
      const slice = makeSlice([makeBar('510300.SH', 4.0, t1)], t1);
      const sizer = new AllInSingleAssetSizer({
        bufferRatio: 0.95,
        macroRegime: {
          regime: MarketRiskRegime.ELEVATED_RISK,
          marketAtrPercentile: 0.9,
          isLiquidityFrozen: false,
        },
      });

      const buyIntent: TargetIntent = {
        strategyId: 'cys-cyc',
        securityCode: '510300.SH',
        effectiveTime: t1,
        source: 'ALPHA',
        mode: 'EVENT',
        targetWeight: 1.0,
        priorityScore: 100,
        entryAnchors: anchor(4000n),
      };
      const buyOrders = sizer.planBuyOrders({
        slice,
        finalIntents: [buyIntent],
        ledgerAfterSells: ledger.snapshot(t1),
      });
      const expectedQty = createAllInWithBuffer(0.95)({
        cashLi: 1_000_000_000n,
        priceLi: 4000n,
        lotSize: 100,
        macroRegime: {
          regime: MarketRiskRegime.ELEVATED_RISK,
          marketAtrPercentile: 0.9,
          isLiquidityFrozen: false,
        },
      }).quantity;
      expect(buyOrders[0].sizing).toEqual({
        kind: 'CASH_BUFFER_RATIO',
        bufferRatio: 0.95,
        requestedQuantity: expectedQty,
      });

      // Open position, unlock T+1, test same-key exit overrides buy & partial scale
      ledger.recordBuyFill({
        strategyId: 'cys-cyc',
        securityCode: '510300.SH',
        shares: 1000,
        priceLi: 4000n,
        effectiveTime: t1,
        entryAnchors: anchor(4000n),
        feesLi: 0n,
      });
      ledger.settleDayClose(t1);

      const exitIntent: TargetIntent = {
        strategyId: 'cys-cyc',
        securityCode: '510300.SH',
        effectiveTime: t1,
        source: 'RISK_EXIT',
        mode: 'EVENT',
        scaleCurrentPosition: 0.4, // sell 600 shares
        urgentRiskCut: true,
        reason: 'atr_defense',
      };

      const sells = sizer.planSellOrders({
        slice,
        finalIntents: [buyIntent, exitIntent],
        ledger: ledger.snapshot(t1),
      });
      expect(sells).toHaveLength(1);
      expect(sells[0].side).toBe('SELL');
      expect(sells[0].sizing).toEqual({ kind: 'EXACT_SHARES', shares: 600 });
      expect(sells[0].urgentRiskCut).toBe(true);
      expect(sells[0].intentSource).toBe('RISK_EXIT');

      // Same-key exit suppresses buy in planBuyOrders
      const buysAfterConflict = sizer.planBuyOrders({
        slice,
        finalIntents: [buyIntent, exitIntent],
        ledgerAfterSells: ledger.snapshot(t1),
      });
      expect(buysAfterConflict).toHaveLength(0);
    });
  });

  describe('TargetWeightDiffRebalancer', () => {
    it('enforces rebalance tolerance for drifts while bypassing tolerance for full exit / RISK_EXIT', () => {
      const ledger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 1_000_000_000n,
      });
      ledger.recordBuyFill({
        strategyId: 'cs-rot',
        securityCode: '510300.SH',
        shares: 50_000, // 500,000 yuan at 10.0 = 50% equity
        priceLi: 10_000n,
        effectiveTime: t1,
        entryAnchors: anchor(10_000n),
        feesLi: 0n,
      });
      ledger.settleDayClose(t1);

      const slice = makeSlice([makeBar('510300.SH', 10.0, t1)], t1);
      const rebalancer = new TargetWeightDiffRebalancer({
        rebalanceToleranceWeight: 0.03,
        feeEnabled: false,
      });

      // Drift 50% -> 48% (diff 2% <= 3% tolerance): no sell
      const minorTrim: TargetIntent = {
        strategyId: 'cs-rot',
        securityCode: '510300.SH',
        effectiveTime: t1,
        source: 'ALPHA',
        mode: 'WEIGHT',
        targetWeight: 0.48,
      };
      expect(
        rebalancer.planSellOrders({
          slice,
          finalIntents: [minorTrim],
          ledger: ledger.snapshot(t1),
        }),
      ).toEqual([]);

      // Drift 50% -> 52% (diff 2% <= 3% tolerance): no buy
      const minorAdd: TargetIntent = {
        ...minorTrim,
        targetWeight: 0.52,
      };
      expect(
        rebalancer.planBuyOrders({
          slice,
          finalIntents: [minorAdd],
          ledgerAfterSells: ledger.snapshot(t1),
        }),
      ).toEqual([]);

      // Full liquidation targetWeight = 0 ALWAYS bypasses tolerance
      const fullExit: TargetIntent = {
        ...minorTrim,
        targetWeight: 0,
      };
      const sells = rebalancer.planSellOrders({
        slice,
        finalIntents: [fullExit],
        ledger: ledger.snapshot(t1),
      });
      expect(sells).toHaveLength(1);
      expect(sells[0].sizing).toEqual({ kind: 'EXACT_SHARES', shares: 50_000 });
    });

    it('applies PRO_RATA_SCALE on real cash shortfall and skips orders scaled below 100 shares', () => {
      const ledger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 1_000_000_000n, // 1,000,000 yuan
      });
      // Holding X worth 800,000 yuan (sell deferred -> real cash only 200,000 yuan!)
      ledger.recordBuyFill({
        strategyId: 'cs-rot',
        securityCode: '510050.SH',
        shares: 80_000,
        priceLi: 10_000n,
        effectiveTime: t1,
        entryAnchors: anchor(10_000n),
        feesLi: 0n,
      });
      ledger.settleDayClose(t1);

      // Buy A (price 10.0, target 0.4 -> wants 400k), B (price 10.0, target 0.4 -> wants 400k),
      // C (price 500.0, target 0.06 -> wants 60k = 100 shares, scaled 200/860 ~ 13.9k < 50k = 1 lot -> skipped!)
      const slice = makeSlice(
        [
          makeBar('510050.SH', 10.0, t1),
          makeBar('510300.SH', 10.0, t1),
          makeBar('510500.SH', 10.0, t1),
          makeBar('600519.SH', 500.0, t1),
        ],
        t1,
      );

      const rebalancer = new TargetWeightDiffRebalancer({
        feeEnabled: false,
      });
      expect(rebalancer.cashShortfallPolicy).toBe('PRO_RATA_SCALE');

      const intents: TargetIntent[] = [
        {
          strategyId: 'cs-rot',
          securityCode: '510300.SH',
          effectiveTime: t1,
          source: 'ALPHA',
          mode: 'WEIGHT',
          targetWeight: 0.4,
          priorityScore: 90,
          entryAnchors: anchor(10_000n),
        },
        {
          strategyId: 'cs-rot',
          securityCode: '510500.SH',
          effectiveTime: t1,
          source: 'ALPHA',
          mode: 'WEIGHT',
          targetWeight: 0.4,
          priorityScore: 80,
          entryAnchors: anchor(10_000n),
        },
        {
          strategyId: 'cs-rot',
          securityCode: '600519.SH',
          effectiveTime: t1,
          source: 'ALPHA',
          mode: 'WEIGHT',
          targetWeight: 0.06,
          priorityScore: 70,
          entryAnchors: anchor(500_000n),
        },
      ];

      // Real cash in ledgerAfterSells is 200,000 yuan (200_000_000n Li)
      const buys = rebalancer.planBuyOrders({
        slice,
        finalIntents: intents,
        ledgerAfterSells: ledger.snapshot(t1),
      });

      // C (600519.SH) scales below 100 shares -> skipped; A & B both scaled down pro-rata
      expect(buys.map((b) => b.securityCode)).toEqual([
        '510300.SH',
        '510500.SH',
      ]);
      const sharesA =
        buys[0].sizing.kind === 'EXACT_SHARES' ? buys[0].sizing.shares : 0;
      const sharesB =
        buys[1].sizing.kind === 'EXACT_SHARES' ? buys[1].sizing.shares : 0;
      expect(sharesA).toBe(sharesB);
      expect(sharesA % 100).toBe(0);
      expect(sharesA).toBeGreaterThan(0);
      expect(sharesA).toBeLessThan(40_000);
      // Total spend strictly <= real available cash (200,000 yuan)
      expect(BigInt(sharesA + sharesB) * 10_000n).toBeLessThanOrEqual(
        200_000_000n,
      );
    });
  });

  describe('PriorityCappedAllocator', () => {
    it('defaults to PRIORITY_TRUNCATE: buys highest-priority full and abandons tail weak signals', () => {
      const ledger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 1_000_000_000n,
      });
      // Holding blocked asset worth 500,000 yuan -> real cash = 500,000 yuan
      ledger.recordBuyFill({
        strategyId: 'cta-sector',
        securityCode: '510050.SH',
        shares: 50_000,
        priceLi: 10_000n,
        effectiveTime: t1,
        entryAnchors: anchor(10_000n),
        feesLi: 0n,
      });

      const slice = makeSlice(
        [
          makeBar('510050.SH', 10.0, t1),
          makeBar('512480.SH', 10.0, t1),
          makeBar('515030.SH', 10.0, t1),
          makeBar('512010.SH', 10.0, t1),
        ],
        t1,
      );

      const allocator = new PriorityCappedAllocator({ feeEnabled: false });
      expect(allocator.cashShortfallPolicy).toBe('PRIORITY_TRUNCATE');

      const intents: TargetIntent[] = [
        {
          strategyId: 'cta-sector',
          securityCode: '512010.SH',
          effectiveTime: t1,
          source: 'ALPHA',
          mode: 'EVENT',
          targetWeight: 0.35, // wants 350k
          priorityScore: 60,
          entryAnchors: anchor(10_000n),
        },
        {
          strategyId: 'cta-sector',
          securityCode: '512480.SH',
          effectiveTime: t1,
          source: 'ALPHA',
          mode: 'EVENT',
          targetWeight: 0.4, // wants 400k (fits in 500k -> bought FULL!)
          priorityScore: 95,
          entryAnchors: anchor(10_000n),
        },
        {
          strategyId: 'cta-sector',
          securityCode: '515030.SH',
          effectiveTime: t1,
          source: 'ALPHA',
          mode: 'EVENT',
          targetWeight: 0.35, // wants 350k (> remaining 100k -> truncated!)
          priorityScore: 80,
          entryAnchors: anchor(10_000n),
        },
      ];

      const buys = allocator.planBuyOrders({
        slice,
        finalIntents: intents,
        ledgerAfterSells: ledger.snapshot(t1),
      });

      expect(buys).toHaveLength(1);
      expect(buys[0].securityCode).toBe('512480.SH');
      expect(buys[0].sizing).toEqual({
        kind: 'EXACT_SHARES',
        shares: 40_000,
      });
    });

    it('rejects invalid configuration parameters fail-closed', () => {
      expect(() => new AllInSingleAssetSizer(0)).toThrow(
        InvalidRebalancerConfigError,
      );
      expect(() => new AllInSingleAssetSizer({ lotSize: -100 })).toThrow(
        InvalidRebalancerConfigError,
      );
      expect(
        () =>
          new TargetWeightDiffRebalancer({
            rebalanceToleranceLi: -1n,
          }),
      ).toThrow(InvalidRebalancerConfigError);
      expect(
        () =>
          new TargetWeightDiffRebalancer({
            rebalanceToleranceRelativeRatio: 0,
          }),
      ).toThrow(InvalidRebalancerConfigError);
      expect(
        () =>
          new TargetWeightDiffRebalancer({
            rebalanceToleranceRelativeRatio: 1.01,
          }),
      ).toThrow(InvalidRebalancerConfigError);
      expect(
        () =>
          new PriorityCappedAllocator({
            maxNotionalPerOrderLi: 0n,
          }),
      ).toThrow(InvalidRebalancerConfigError);
    });

    it('applies hybrid relative tolerance min(absTol, relRatio * targetWeight) on existing positions and bypasses tolerance on entry when configured', () => {
      const ledger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 1_000_000_000n,
      });
      // Existing position: 5,000 shares @ 10.0 = 50,000 yuan = 5% of 1,000,000 equity
      ledger.recordBuyFill({
        strategyId: 'cs-rot',
        securityCode: '510300.SH',
        shares: 5_000,
        priceLi: 10_000n,
        effectiveTime: t1,
        entryAnchors: anchor(10_000n),
        feesLi: 0n,
      });
      ledger.settleDayClose(t1);

      const slice = makeSlice(
        [makeBar('510300.SH', 10.0, t1), makeBar('510500.SH', 10.0, t1)],
        t1,
      );

      // absTol = 0.02, relativeRatio = 0.2 -> for targetWeight = 0.06, effectiveTol = min(0.02, 0.012) = 0.012
      // Current weight = 0.05 -> diff = 0.01 <= 0.012 -> suppressed (still within effective tolerance)
      // For targetWeight = 0.065 -> effectiveTol = min(0.02, 0.013) = 0.013 -> diff = 0.015 > 0.013 -> triggers buy!
      // (Without relativeRatio, absTol = 0.02 would have swallowed the 0.015 diff.)
      const hybridRebalancer = new TargetWeightDiffRebalancer({
        rebalanceToleranceWeight: 0.02,
        rebalanceToleranceRelativeRatio: 0.2,
        rebalanceToleranceLi: 15_000_000n, // 15,000 yuan
        bypassToleranceOnEntry: true,
        feeEnabled: false,
      });

      const smallAddIntent: TargetIntent = {
        strategyId: 'cs-rot',
        securityCode: '510300.SH',
        effectiveTime: t1,
        source: 'ALPHA',
        mode: 'WEIGHT',
        targetWeight: 0.06,
        entryAnchors: anchor(10_000n),
      };
      expect(
        hybridRebalancer.planBuyOrders({
          slice,
          finalIntents: [smallAddIntent],
          ledgerAfterSells: ledger.snapshot(t1),
        }),
      ).toEqual([]);

      const mediumAddIntent: TargetIntent = {
        ...smallAddIntent,
        targetWeight: 0.066, // diff = 0.016 > effectiveTol (0.0132), diffValue = 16,000 > 15,000 Li
      };
      const addOrders = hybridRebalancer.planBuyOrders({
        slice,
        finalIntents: [mediumAddIntent],
        ledgerAfterSells: ledger.snapshot(t1),
      });
      expect(addOrders).toHaveLength(1);
      expect(addOrders[0].sizing).toEqual({
        kind: 'EXACT_SHARES',
        shares: 1600,
      });

      // Sell trim with hybrid relative tolerance:
      // targetWeight = 0.03 -> effectiveTol = min(0.02, 0.006) = 0.006 -> diff = 0.02 > 0.006 -> triggers sell!
      // (Without relativeRatio, absTol = 0.02 would have suppressed 0.05 -> 0.03.)
      const trimIntent: TargetIntent = {
        ...smallAddIntent,
        targetWeight: 0.03,
      };
      const trimOrders = hybridRebalancer.planSellOrders({
        slice,
        finalIntents: [trimIntent],
        ledger: ledger.snapshot(t1),
      });
      expect(trimOrders).toHaveLength(1);
      expect(trimOrders[0].sizing).toEqual({
        kind: 'EXACT_SHARES',
        shares: 2000,
      });

      // Small fresh entry (510500.SH, currentShares = 0, targetWeight = 0.01 < absTol 0.02 and value 10k < 15k):
      // With bypassToleranceOnEntry: false -> swallowed; with bypassToleranceOnEntry: true -> generates buy!
      const freshSmallEntry: TargetIntent = {
        strategyId: 'cs-rot',
        securityCode: '510500.SH',
        effectiveTime: t1,
        source: 'ALPHA',
        mode: 'WEIGHT',
        targetWeight: 0.01,
        entryAnchors: anchor(10_000n),
      };
      const defaultEntryRebalancer = new TargetWeightDiffRebalancer({
        rebalanceToleranceWeight: 0.02,
        rebalanceToleranceRelativeRatio: 0.2,
        rebalanceToleranceLi: 15_000_000n,
        feeEnabled: false,
      });
      expect(
        defaultEntryRebalancer.planBuyOrders({
          slice,
          finalIntents: [freshSmallEntry],
          ledgerAfterSells: ledger.snapshot(t1),
        }),
      ).toEqual([]);

      const entryOrders = hybridRebalancer.planBuyOrders({
        slice,
        finalIntents: [freshSmallEntry],
        ledgerAfterSells: ledger.snapshot(t1),
      });
      expect(entryOrders).toHaveLength(1);
      expect(entryOrders[0].securityCode).toBe('510500.SH');
      expect(entryOrders[0].sizing).toEqual({
        kind: 'EXACT_SHARES',
        shares: 1000,
      });
    });

    it('P0-14: assumePostDayCloseUnlocked unlocks T+1 frozen shares for next_bar_open EOD weight trim and full exit', () => {
      const t0 = new Date('2026-05-29T06:50:00.000Z');
      const ledger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 1_000_000_000n,
      });
      // 500 old + 1000 today-bought = 1500 total (1000 T+1 frozen)
      ledger.recordBuyFill({
        strategyId: 'cs-rot',
        securityCode: '510300.SH',
        shares: 500,
        priceLi: 10_000n,
        effectiveTime: t0,
        entryAnchors: anchor(10_000n),
        feesLi: 0n,
      });
      ledger.settleDayClose(t0);
      ledger.recordBuyFill({
        strategyId: 'cs-rot',
        securityCode: '510300.SH',
        shares: 1000,
        priceLi: 10_000n,
        effectiveTime: t1,
        entryAnchors: anchor(10_000n),
        feesLi: 0n,
      });

      const slice = makeSlice([makeBar('510300.SH', 10.0, t1)], t1);
      const rebalancer = new TargetWeightDiffRebalancer({ feeEnabled: false });

      // Without assumePostDayCloseUnlocked (same_bar_close), truncated to 500 old shares
      const sameBarOrders = rebalancer.planSellOrders({
        slice,
        finalIntents: [
          {
            strategyId: 'cs-rot',
            securityCode: '510300.SH',
            effectiveTime: t1,
            source: 'ALPHA',
            mode: 'WEIGHT',
            targetWeight: 0,
          },
        ],
        ledger: ledger.snapshot(t1),
      });
      expect(sameBarOrders[0].sizing).toEqual({
        kind: 'EXACT_SHARES',
        shares: 500,
      });

      // With assumePostDayCloseUnlocked (next_bar_open EOD), sells full 1500 shares
      const nextBarOrders = rebalancer.planSellOrders({
        slice,
        finalIntents: [
          {
            strategyId: 'cs-rot',
            securityCode: '510300.SH',
            effectiveTime: t1,
            source: 'ALPHA',
            mode: 'WEIGHT',
            targetWeight: 0,
          },
        ],
        ledger: ledger.snapshot(t1),
        assumePostDayCloseUnlocked: true,
      });
      expect(nextBarOrders[0].sizing).toEqual({
        kind: 'EXACT_SHARES',
        shares: 1500,
      });
    });

    it('S3-06: supports per-security lotSizeBySecurity (000001.SH=1 vs defense ETF=100) across rebalancers', () => {
      const ledger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 1_000_000_000n, // 1,000,000 yuan
      });
      const slice = makeSlice(
        [makeBar('000001.SH', 3600.0, t1), makeBar('518880.SH', 6.12, t1)],
        t1,
      );
      const lotSizeBySecurity = { '000001.SH': 1, '518880.SH': 100 };

      const allInSizer = new AllInSingleAssetSizer({
        bufferRatio: 0.95,
        lotSize: 100,
        lotSizeBySecurity,
      });
      const idxOrders = allInSizer.planBuyOrders({
        slice,
        finalIntents: [
          {
            strategyId: 'cys-cyc',
            securityCode: '000001.SH',
            effectiveTime: t1,
            source: 'ALPHA',
            mode: 'EVENT',
            targetWeight: 1.0,
            priorityScore: 100,
            entryAnchors: anchor(3_600_000n),
          },
        ],
        ledgerAfterSells: ledger.snapshot(t1),
      });
      expect(idxOrders).toHaveLength(1);
      // 950,000 / 3,600 = 263 units (would fail or floor to 200 under scalar lotSize=100!)
      expect(idxOrders[0].sizing).toEqual({
        kind: 'CASH_BUFFER_RATIO',
        bufferRatio: 0.95,
        requestedQuantity: 263,
      });

      const weightDiff = new TargetWeightDiffRebalancer({
        lotSize: 100,
        lotSizeBySecurity,
        feeEnabled: false,
      });
      const mixedBuys = weightDiff.planBuyOrders({
        slice,
        finalIntents: [
          {
            strategyId: 'mix',
            securityCode: '000001.SH',
            effectiveTime: t1,
            source: 'ALPHA',
            mode: 'WEIGHT',
            targetWeight: 0.5,
            priorityScore: 100,
            entryAnchors: anchor(3_600_000n),
          },
          {
            strategyId: 'mix',
            securityCode: '518880.SH',
            effectiveTime: t1,
            source: 'ALPHA',
            mode: 'WEIGHT',
            targetWeight: 0.5,
            priorityScore: 80,
            entryAnchors: anchor(6120n),
          },
        ],
        ledgerAfterSells: ledger.snapshot(t1),
      });
      const buyByCode = new Map(
        mixedBuys.map((o) => [
          o.securityCode,
          o.sizing.kind === 'EXACT_SHARES' ? o.sizing.shares : 0,
        ]),
      );
      // 500,000 / 3,600 = 138 units (odd lot=1)
      expect(buyByCode.get('000001.SH')).toBe(138);
      // 500,000 / 6.12 = 81,699 -> 81,600 (ETF lotSize=100)
      expect(buyByCode.get('518880.SH')).toBe(81_600);
    });
  });
});
