import { calculateExecutionFeesLi, yuanToLi } from '@app/strategy';
import {
  LedgerInvariantViolationError,
  PortfolioLedger,
  PortfolioLedgerError,
  SHARED_CASH_POOL_KEY,
  createEntryAnchorEnvelope,
  encodeStrategySecurityKey,
  type EntryAnchorEnvelope,
  type PortfolioLedgerSnapshot,
} from '@app/portfolio-engine';

function makeAnchor(
  priceLi: bigint,
  pluginId: string,
  tag?: string,
): EntryAnchorEnvelope {
  return createEntryAnchorEnvelope({
    signalAnchorPriceLi: priceLi,
    initialDefensePriceLi: priceLi - 100n,
    entryLowLi: priceLi - 50n,
    atr0Li: 45n,
    originPluginId: pluginId,
    ...(tag !== undefined ? { custom: { tag } } : {}),
  });
}

describe('PortfolioLedger (双层整数厘账本与内部净额轧差)', () => {
  const DAY1_OPEN = new Date('2026-05-04T01:30:00.000Z');
  const DAY1_CLOSE = new Date('2026-05-04T07:00:00.000Z');
  const DAY2_OPEN = new Date('2026-05-05T01:30:00.000Z');
  const DAY2_CLOSE = new Date('2026-05-05T07:00:00.000Z');
  const DAY3_OPEN = new Date('2026-05-06T01:30:00.000Z');

  describe('整数厘精确算术与守恒校验（对齐 account-fold.ts 公式）', () => {
    it('computes exact integer-Li weighted cost, pro-rata buy fees, and multi-round cumulative realized PnL', () => {
      const seedLi = 1_000_000_000n; // 100 万元
      const ledger = new PortfolioLedger({
        initialCashByStrategyLi: { 'broad-cta': seedLi },
        initialEffectiveTime: DAY1_OPEN,
      });

      expect(ledger.nettingMode).toBe('DISABLED');
      expect(ledger.cashPoolMode).toBe('ISOLATED');
      expect(ledger.getTotalPhysicalCashLi()).toBe(seedLi);

      // Round 1: Buy 2000 shares @ 10.000 (10000n), explicit fee 20000n
      const buy1 = ledger.recordBuyFill({
        strategyId: 'broad-cta',
        securityCode: '000001.SH',
        shares: 2000,
        priceLi: 10000n,
        feesLi: 20000n,
        effectiveTime: DAY1_OPEN,
        entryAnchors: makeAnchor(10000n, 'plugin.cyc', 'r1'),
      });
      expect(buy1.turnoverLi).toBe(20_000_000n);
      expect(buy1.totalCostLi).toBe(20_020_000n);
      expect(buy1.netCashDeltaLi).toBe(-20_020_000n);
      expect(ledger.getTotalPhysicalCashLi()).toBe(seedLi - 20_020_000n);

      ledger.settleDayClose(DAY1_CLOSE);

      // Partial sell 500 shares @ 11.000 (11000n), fee 8000n
      // Matches account-fold.spec.ts: (5,500,000 - 8,000) - (500 * 10,000) - 20,000*(500/2000) = 487,000n
      const sell1 = ledger.recordSellFill({
        strategyId: 'broad-cta',
        securityCode: '000001.SH',
        shares: 500,
        priceLi: 11000n,
        feesLi: 8000n,
        effectiveTime: DAY2_OPEN,
      });
      expect(sell1.allocatedBuyFeesLi).toBe(5000n);
      expect(sell1.realizedPnlLi).toBe(487_000n);
      expect(ledger.getPhysicalPosition('000001.SH')?.totalShares).toBe(1500);
      expect(
        ledger.getPhysicalPosition('000001.SH')?.accumulatedBuyFeesLi,
      ).toBe(15000n);

      // Full close remaining 1500 shares @ 12.000 (12000n), fee 15000n
      const sell2 = ledger.recordSellFill({
        strategyId: 'broad-cta',
        securityCode: '000001.SH',
        shares: 1500,
        priceLi: 12000n,
        feesLi: 15000n,
        effectiveTime: DAY2_OPEN,
      });
      // (18,000,000 - 15,000) - (1500 * 10,000) - 15,000 = 2,970,000n
      expect(sell2.allocatedBuyFeesLi).toBe(15000n);
      expect(sell2.realizedPnlLi).toBe(2_970_000n);
      // Flat physical position is not projected in active view, cumulative PnL retained
      expect(ledger.getPhysicalPosition('000001.SH')).toBeUndefined();
      expect(ledger.snapshot().physicalPositions.size).toBe(0);
      expect(ledger.getRealizedPnlLi('000001.SH')).toBe(487_000n + 2_970_000n);

      // Round 2 re-entry: realizedPnlLi carries forward across rounds, avgCost resets
      ledger.recordBuyFill({
        strategyId: 'broad-cta',
        securityCode: '000001.SH',
        shares: 1000,
        priceLi: 12500n,
        feesLi: 12000n,
        effectiveTime: DAY3_OPEN,
        entryAnchors: makeAnchor(12500n, 'plugin.cyc', 'r2'),
      });
      const physRound2 = ledger.getPhysicalPosition('000001.SH')!;
      expect(physRound2.totalShares).toBe(1000);
      expect(physRound2.actualAvgCostLi).toBe(12500n);
      expect(physRound2.accumulatedBuyFeesLi).toBe(12000n);
      expect(physRound2.realizedPnlLi).toBe(487_000n + 2_970_000n);
      expect(() => ledger.assertInvariants()).not.toThrow();
    });

    it('reuses @app/strategy calculateExecutionFeesLi for ETF (0 stamp duty) and stock (with stamp duty) when feesLi is omitted', () => {
      const ledger = new PortfolioLedger({
        initialCashByStrategyLi: { etf: 500_000_000n, stock: 500_000_000n },
      });

      // 3-decimal ETF price 0.501 Yuan = 501n Li (zero float rounding error)
      const etfPriceLi = yuanToLi(0.501);
      expect(etfPriceLi).toBe(501n);
      const etfBuy = ledger.recordBuyFill({
        strategyId: 'etf',
        securityCode: '520500.SH',
        shares: 100_000,
        priceLi: etfPriceLi,
        effectiveTime: DAY1_OPEN,
        entryAnchors: makeAnchor(etfPriceLi, 'plugin.etf'),
      });
      const expectedEtfBuyFee = calculateExecutionFeesLi(
        'BUY',
        etfPriceLi,
        100_000,
        '520500.SH',
      ).totalFeesLi;
      expect(etfBuy.feesLi).toBe(expectedEtfBuyFee);

      const stockBuy = ledger.recordBuyFill({
        strategyId: 'stock',
        securityCode: '600519.SH',
        shares: 100,
        priceLi: 1500_000n,
        effectiveTime: DAY1_OPEN,
        entryAnchors: makeAnchor(1500_000n, 'plugin.stock'),
      });
      expect(stockBuy.feesLi).toBe(
        calculateExecutionFeesLi('BUY', 1500_000n, 100, '600519.SH')
          .totalFeesLi,
      );

      ledger.settleDayClose(DAY1_CLOSE);

      const etfSell = ledger.recordSellFill({
        strategyId: 'etf',
        securityCode: '520500.SH',
        shares: 100_000,
        priceLi: 520n,
        effectiveTime: DAY2_OPEN,
      });
      const expectedEtfSellFees = calculateExecutionFeesLi(
        'SELL',
        520n,
        100_000,
        '520500.SH',
      );
      expect(expectedEtfSellFees.stampDutyLi).toBe(0n);
      expect(etfSell.feesLi).toBe(expectedEtfSellFees.totalFeesLi);

      const stockSell = ledger.recordSellFill({
        strategyId: 'stock',
        securityCode: '600519.SH',
        shares: 100,
        priceLi: 1600_000n,
        effectiveTime: DAY2_OPEN,
      });
      const expectedStockSellFees = calculateExecutionFeesLi(
        'SELL',
        1600_000n,
        100,
        '600519.SH',
      );
      expect(expectedStockSellFees.stampDutyLi).toBeGreaterThan(0n);
      expect(stockSell.feesLi).toBe(expectedStockSellFees.totalFeesLi);
    });
  });

  describe('多策略共享同一 securityCode 隔离', () => {
    it('isolates logical shares, anchors, lifecycle, and cash when Strategy A reduces or closes while Strategy B stays open', () => {
      const ledger = new PortfolioLedger({
        initialCashByStrategyLi: {
          'strat-a': 500_000_000n,
          'strat-b': 500_000_000n,
        },
      });
      const anchorA = makeAnchor(4000n, 'plugin.a', 'anchor-a');
      const anchorB = makeAnchor(4200n, 'plugin.b', 'anchor-b');

      ledger.recordBuyFill({
        strategyId: 'strat-a',
        securityCode: '510300.SH',
        shares: 1000,
        priceLi: 4000n,
        feesLi: 5000n,
        effectiveTime: DAY1_OPEN,
        entryAnchors: anchorA,
      });
      ledger.recordBuyFill({
        strategyId: 'strat-b',
        securityCode: '510300.SH',
        shares: 2000,
        priceLi: 4200n,
        feesLi: 6000n,
        effectiveTime: DAY1_OPEN,
        entryAnchors: anchorB,
      });

      const physAfterBuys = ledger.getPhysicalPosition('510300.SH')!;
      expect(physAfterBuys.totalShares).toBe(3000);
      expect(physAfterBuys.sellableShares).toBe(0);
      // (1000*4000 + 2000*4200) / 3000 = 12,400,000 / 3000 = 4133n (bigint floor)
      expect(physAfterBuys.actualAvgCostLi).toBe(4133n);
      expect(physAfterBuys.accumulatedBuyFeesLi).toBe(11000n);

      ledger.settleDayClose(DAY1_CLOSE);

      // Strategy A partially reduces 400 shares, then closes remaining 600 shares
      ledger.recordSellFill({
        strategyId: 'strat-a',
        securityCode: '510300.SH',
        shares: 400,
        priceLi: 4500n,
        feesLi: 5000n,
        effectiveTime: DAY2_OPEN,
      });
      expect(
        ledger.getLogicalPosition({
          strategyId: 'strat-a',
          securityCode: '510300.SH',
        })?.shares,
      ).toBe(600);
      expect(
        ledger.getLogicalPosition({
          strategyId: 'strat-b',
          securityCode: '510300.SH',
        })?.shares,
      ).toBe(2000);

      // Strategy A cannot oversell into Strategy B's physical shares!
      expect(() =>
        ledger.recordSellFill({
          strategyId: 'strat-a',
          securityCode: '510300.SH',
          shares: 700,
          priceLi: 4500n,
          feesLi: 5000n,
          effectiveTime: DAY2_OPEN,
        }),
      ).toThrow(PortfolioLedgerError);

      ledger.recordSellFill({
        strategyId: 'strat-a',
        securityCode: '510300.SH',
        shares: 600,
        priceLi: 4500n,
        feesLi: 5000n,
        effectiveTime: DAY2_OPEN,
      });

      // Strategy A is CLOSED with active anchors cleared
      const posA = ledger.getLogicalPosition({
        strategyId: 'strat-a',
        securityCode: '510300.SH',
      })!;
      expect(posA.lifecycleState).toBe('CLOSED');
      expect(posA.shares).toBe(0);
      expect(posA.entryAnchors).toBeUndefined();
      expect(posA.openedAt).toBeUndefined();

      // Strategy B is 100% untouched (shares, anchor, openedAt, cash)
      const posB = ledger.getLogicalPosition({
        strategyId: 'strat-b',
        securityCode: '510300.SH',
      })!;
      expect(posB.lifecycleState).toBe('OPENED');
      expect(posB.shares).toBe(2000);
      expect(posB.entryAnchors).toEqual(anchorB);
      expect(posB.openedAt?.getTime()).toBe(DAY1_OPEN.getTime());
      expect(ledger.getAvailableCashLi('strat-b')).toBe(
        500_000_000n - 2000n * 4200n - 6000n,
      );

      // Physical matches remaining Strategy B holdings
      expect(ledger.getPhysicalPosition('510300.SH')?.totalShares).toBe(2000);
      expect(ledger.getPhysicalPosition('510300.SH')?.sellableShares).toBe(
        2000,
      );
      expect(() => ledger.assertInvariants()).not.toThrow();
    });
  });

  describe('StrategyPositionView 零成本/零现金泄漏隔离', () => {
    it('strips actualAvgCostLi, accumulatedBuyFeesLi, realizedPnlLi, virtualT1FrozenShares, and all cash fields', () => {
      const ledger = new PortfolioLedger({
        initialCashByStrategyLi: { 'broad-cta': 1_000_000_000n },
      });
      const anchor = makeAnchor(4250n, 'plugin.cyc', 'exit-ref');

      // Never traded -> CLOSED, 0 shares
      const flatView = ledger.getStrategyPositionView({
        strategyId: 'broad-cta',
        securityCode: '510300.SH',
      });
      expect(flatView).toEqual({
        strategyId: 'broad-cta',
        securityCode: '510300.SH',
        lifecycleState: 'CLOSED',
        logicalShares: 0,
      });

      // Open position
      ledger.recordBuyFill({
        strategyId: 'broad-cta',
        securityCode: '510300.SH',
        shares: 1000,
        priceLi: 4280n, // real fill differs from signal anchor 4250n (slippage)
        feesLi: 5000n,
        effectiveTime: DAY1_OPEN,
        entryAnchors: anchor,
      });

      const view = ledger.getStrategyPositionView({
        strategyId: 'broad-cta',
        securityCode: '510300.SH',
      });
      expect(Object.isFrozen(view)).toBe(true);
      expect(view).toEqual({
        strategyId: 'broad-cta',
        securityCode: '510300.SH',
        lifecycleState: 'OPENED',
        logicalShares: 1000,
        entryAnchors: anchor,
        openedAt: DAY1_OPEN,
      });

      const allowedKeys = new Set([
        'strategyId',
        'securityCode',
        'lifecycleState',
        'logicalShares',
        'entryAnchors',
        'openedAt',
      ]);
      for (const key of Object.keys(view)) {
        expect(allowedKeys.has(key)).toBe(true);
      }
      expect('actualAvgCostLi' in view).toBe(false);
      expect('accumulatedBuyFeesLi' in view).toBe(false);
      expect('realizedPnlLi' in view).toBe(false);
      expect('virtualT1FrozenShares' in view).toBe(false);
      expect('availableCashLi' in view).toBe(false);
      expect('totalPhysicalCashLi' in view).toBe(false);
      expect('cashLi' in view).toBe(false);

      // Mutating returned Date clone must not corrupt internal ledger openedAt
      view.openedAt?.setFullYear(1999);
      expect(
        ledger
          .getStrategyPositionView({
            strategyId: 'broad-cta',
            securityCode: '510300.SH',
          })
          .openedAt?.getTime(),
      ).toBe(DAY1_OPEN.getTime());
    });
  });

  describe('T+1 物理与虚拟双重冻结、拒单态与日终解冻', () => {
    it('blocks same-day sell before settleDayClose and allows selling only unfrozen tranche on scale-in day', () => {
      const ledger = new PortfolioLedger({
        initialCashByStrategyLi: { cta: 1_000_000_000n },
      });

      ledger.recordBuyFill({
        strategyId: 'cta',
        securityCode: '510300.SH',
        shares: 1000,
        priceLi: 4000n,
        feesLi: 5000n,
        effectiveTime: DAY1_OPEN,
        entryAnchors: makeAnchor(4000n, 'plugin.cta'),
      });

      expect(
        ledger.getLogicalSellableShares({
          strategyId: 'cta',
          securityCode: '510300.SH',
        }),
      ).toBe(0);
      expect(ledger.getPhysicalPosition('510300.SH')?.sellableShares).toBe(0);

      // Same-day sell blocked by T+1
      expect(() =>
        ledger.recordSellFill({
          strategyId: 'cta',
          securityCode: '510300.SH',
          shares: 100,
          priceLi: 4100n,
          feesLi: 5000n,
          effectiveTime: DAY1_OPEN,
        }),
      ).toThrow(/T\+1 sellable/);

      // Day 1 close unfreezes 1000 shares
      ledger.settleDayClose(DAY1_CLOSE);
      expect(ledger.getPhysicalPosition('510300.SH')?.sellableShares).toBe(
        1000,
      );
      expect(
        ledger.getLogicalSellableShares({
          strategyId: 'cta',
          securityCode: '510300.SH',
        }),
      ).toBe(1000);

      // Day 2 scale-in adds 500 frozen shares (total 1500, sellable still 1000)
      ledger.recordBuyFill({
        strategyId: 'cta',
        securityCode: '510300.SH',
        shares: 500,
        priceLi: 4100n,
        feesLi: 5000n,
        effectiveTime: DAY2_OPEN,
      });
      expect(
        ledger.getLogicalSellableShares({
          strategyId: 'cta',
          securityCode: '510300.SH',
        }),
      ).toBe(1000);

      // Trying to sell 1100 is blocked; selling 1000 succeeds
      expect(() =>
        ledger.recordSellFill({
          strategyId: 'cta',
          securityCode: '510300.SH',
          shares: 1100,
          priceLi: 4200n,
          feesLi: 5000n,
          effectiveTime: DAY2_OPEN,
        }),
      ).toThrow(PortfolioLedgerError);

      ledger.recordSellFill({
        strategyId: 'cta',
        securityCode: '510300.SH',
        shares: 1000,
        priceLi: 4200n,
        feesLi: 5000n,
        effectiveTime: DAY2_OPEN,
      });
      expect(ledger.getPhysicalPosition('510300.SH')?.totalShares).toBe(500);
      expect(ledger.getPhysicalPosition('510300.SH')?.sellableShares).toBe(0);
      expect(
        ledger.getLogicalSellableShares({
          strategyId: 'cta',
          securityCode: '510300.SH',
        }),
      ).toBe(0);

      // Day 2 close unfreezes remaining 500 shares
      ledger.settleDayClose(DAY2_CLOSE);
      expect(ledger.getPhysicalPosition('510300.SH')?.sellableShares).toBe(500);
      expect(
        ledger.getLogicalSellableShares({
          strategyId: 'cta',
          securityCode: '510300.SH',
        }),
      ).toBe(500);
    });

    it('records REJECTED lifecycle on failed flat open without persisting anchors, and preserves OPENED on active position rejection', () => {
      const ledger = new PortfolioLedger({
        initialCashByStrategyLi: { cta: 100_000_000n },
      });

      const rejected = ledger.recordOrderRejection({
        strategyId: 'cta',
        securityCode: '510300.SH',
        effectiveTime: DAY1_OPEN,
        reason: 'LIMIT_UP_BLOCKED',
      });
      expect(rejected.lifecycleState).toBe('REJECTED');
      expect(rejected.shares).toBe(0);
      expect(rejected.entryAnchors).toBeUndefined();
      expect(rejected.lastRejectionReason).toBe('LIMIT_UP_BLOCKED');

      const rejectedView = ledger.getStrategyPositionView({
        strategyId: 'cta',
        securityCode: '510300.SH',
      });
      expect(rejectedView.lifecycleState).toBe('REJECTED');
      expect(rejectedView.logicalShares).toBe(0);
      expect(rejectedView.entryAnchors).toBeUndefined();

      // Next day buy succeeds -> transitions cleanly to OPENED
      const anchor = makeAnchor(4000n, 'plugin.cta');
      ledger.recordBuyFill({
        strategyId: 'cta',
        securityCode: '510300.SH',
        shares: 1000,
        priceLi: 4000n,
        feesLi: 5000n,
        effectiveTime: DAY2_OPEN,
        entryAnchors: anchor,
      });

      // Rejection while holding must NOT corrupt OPENED state or wipe anchors
      const activeRejection = ledger.recordOrderRejection({
        strategyId: 'cta',
        securityCode: '510300.SH',
        effectiveTime: DAY2_OPEN,
        reason: 'LIMIT_DOWN_SELL_DEFERRED',
      });
      expect(activeRejection.lifecycleState).toBe('OPENED');
      expect(activeRejection.shares).toBe(1000);
      expect(activeRejection.entryAnchors).toEqual(anchor);
      expect(activeRejection.lastRejectionReason).toBe(
        'LIMIT_DOWN_SELL_DEFERRED',
      );
    });
  });

  describe('INTERNAL_NETTING 内部划转与防幽灵 T+0 虚拟冻结', () => {
    it('rejects internal netting when nettingMode is DISABLED (default)', () => {
      const ledger = new PortfolioLedger({
        initialCashByStrategyLi: {
          seller: 500_000_000n,
          buyer: 500_000_000n,
        },
      });
      ledger.recordBuyFill({
        strategyId: 'seller',
        securityCode: '510300.SH',
        shares: 1000,
        priceLi: 4000n,
        feesLi: 5000n,
        effectiveTime: DAY1_OPEN,
        entryAnchors: makeAnchor(4000n, 'plugin.seller'),
      });
      ledger.settleDayClose(DAY1_CLOSE);

      expect(() =>
        ledger.recordInternalNettingTransfer({
          securityCode: '510300.SH',
          sellerStrategyId: 'seller',
          buyerStrategyId: 'buyer',
          shares: 400,
          referencePriceLi: 4200n,
          effectiveTime: DAY2_OPEN,
          buyerEntryAnchors: makeAnchor(4200n, 'plugin.buyer'),
        }),
      ).toThrow(PortfolioLedgerError);
    });

    it('transfers shares with zero external fees, conserves physical totals, and forces buyer virtual T+1 freeze to forbid ghost T+0', () => {
      const ledger = new PortfolioLedger({
        initialCashByStrategyLi: {
          'broad-cta': 500_000_000n,
          'sector-cta': 500_000_000n,
        },
        nettingMode: 'INTERNAL_NETTING',
      });

      ledger.recordBuyFill({
        strategyId: 'broad-cta',
        securityCode: '510300.SH',
        shares: 1000,
        priceLi: 4000n,
        feesLi: 5000n,
        effectiveTime: DAY1_OPEN,
        entryAnchors: makeAnchor(4000n, 'plugin.broad'),
      });
      ledger.settleDayClose(DAY1_CLOSE);

      const physicalCashBefore = ledger.getTotalPhysicalCashLi();
      const physicalBefore = ledger.getPhysicalPosition('510300.SH')!;

      // Day 2: broad-cta internally transfers 400 shares to sector-cta @ 4.200 (4200n)
      const buyerAnchor = makeAnchor(4200n, 'plugin.sector', 'netted-in');
      const receipt = ledger.recordInternalNettingTransfer({
        securityCode: '510300.SH',
        sellerStrategyId: 'broad-cta',
        buyerStrategyId: 'sector-cta',
        shares: 400,
        referencePriceLi: 4200n,
        effectiveTime: DAY2_OPEN,
        buyerEntryAnchors: buyerAnchor,
      });

      expect(receipt.notionalLi).toBe(1_680_000n);
      expect(receipt.externalFeesLi).toBe(0n);

      // Physical shares, sellableShares, avgCost, buyFees, and total cash strictly conserved
      const physicalAfter = ledger.getPhysicalPosition('510300.SH')!;
      expect(ledger.getTotalPhysicalCashLi()).toBe(physicalCashBefore);
      expect(physicalAfter.totalShares).toBe(physicalBefore.totalShares);
      expect(physicalAfter.sellableShares).toBe(1000);
      expect(physicalAfter.actualAvgCostLi).toBe(
        physicalBefore.actualAvgCostLi,
      );
      expect(physicalAfter.accumulatedBuyFeesLi).toBe(
        physicalBefore.accumulatedBuyFeesLi,
      );

      // Cash shifted internally between isolated strategy quotas
      expect(ledger.getAvailableCashLi('sector-cta')).toBe(
        500_000_000n - 1_680_000n,
      );
      expect(ledger.getAvailableCashLi('broad-cta')).toBe(
        500_000_000n - 4_005_000n + 1_680_000n,
      );

      // CRITICAL: Buyer has virtual T+1 freeze on all 400 netted shares -> Ghost T+0 MUST be blocked!
      const buyerLogical = ledger.getLogicalPosition({
        strategyId: 'sector-cta',
        securityCode: '510300.SH',
      })!;
      expect(buyerLogical.shares).toBe(400);
      expect(buyerLogical.virtualT1FrozenShares).toBe(400);
      expect(buyerLogical.entryAnchors).toEqual(buyerAnchor);
      expect(
        ledger.getLogicalSellableShares({
          strategyId: 'sector-cta',
          securityCode: '510300.SH',
        }),
      ).toBe(0);

      // Attempt ghost T+0 physical sell by buyer on Day 2 -> MUST throw!
      expect(() =>
        ledger.recordSellFill({
          strategyId: 'sector-cta',
          securityCode: '510300.SH',
          shares: 100,
          priceLi: 4300n,
          feesLi: 5000n,
          effectiveTime: DAY2_OPEN,
        }),
      ).toThrow(/logical T\+1 sellable/);

      // Attempt ghost T+0 reverse internal netting by buyer on Day 2 -> MUST throw!
      expect(() =>
        ledger.recordInternalNettingTransfer({
          securityCode: '510300.SH',
          sellerStrategyId: 'sector-cta',
          buyerStrategyId: 'broad-cta',
          shares: 100,
          referencePriceLi: 4300n,
          effectiveTime: DAY2_OPEN,
        }),
      ).toThrow(/logical T\+1 sellable/);

      // Seller CAN still physically sell its remaining 600 unfrozen shares on Day 2
      ledger.recordSellFill({
        strategyId: 'broad-cta',
        securityCode: '510300.SH',
        shares: 600,
        priceLi: 4300n,
        feesLi: 5000n,
        effectiveTime: DAY2_OPEN,
      });
      expect(
        ledger.getLogicalPosition({
          strategyId: 'broad-cta',
          securityCode: '510300.SH',
        })?.lifecycleState,
      ).toBe('CLOSED');
      expect(ledger.getPhysicalPosition('510300.SH')?.totalShares).toBe(400);

      // Even after seller exits, buyer is STILL blocked on Day 2 until settleDayClose!
      expect(() =>
        ledger.recordSellFill({
          strategyId: 'sector-cta',
          securityCode: '510300.SH',
          shares: 100,
          priceLi: 4300n,
          feesLi: 5000n,
          effectiveTime: DAY2_OPEN,
        }),
      ).toThrow(/logical T\+1 sellable/);

      // Day 2 close unfreezes buyer's virtual T+1 -> Day 3 sell succeeds
      ledger.settleDayClose(DAY2_CLOSE);
      expect(
        ledger.getLogicalSellableShares({
          strategyId: 'sector-cta',
          securityCode: '510300.SH',
        }),
      ).toBe(400);
      ledger.recordSellFill({
        strategyId: 'sector-cta',
        securityCode: '510300.SH',
        shares: 400,
        priceLi: 4400n,
        feesLi: 5000n,
        effectiveTime: DAY3_OPEN,
      });
      expect(ledger.getPhysicalPosition('510300.SH')).toBeUndefined();
      expect(() => ledger.assertInvariants()).not.toThrow();
    });

    it('supports SHARED_POOL cash mapping while preserving sum(availableCashByStrategyLi) === totalPhysicalCashLi and virtual T+1 on netting', () => {
      const ledger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 1_000_000_000n,
        strategyIds: ['broad-cta', 'sector-cta'],
        nettingMode: 'INTERNAL_NETTING',
      });

      expect(
        ledger.getAvailableCashByStrategyLi().get(SHARED_CASH_POOL_KEY),
      ).toBe(1_000_000_000n);
      expect(ledger.getAvailableCashLi('broad-cta')).toBe(1_000_000_000n);
      expect(ledger.getAvailableCashLi('sector-cta')).toBe(1_000_000_000n);

      ledger.recordBuyFill({
        strategyId: 'broad-cta',
        securityCode: '510300.SH',
        shares: 1000,
        priceLi: 4000n,
        feesLi: 5000n,
        effectiveTime: DAY1_OPEN,
        entryAnchors: makeAnchor(4000n, 'plugin.broad'),
      });
      ledger.settleDayClose(DAY1_CLOSE);

      const cashBefore = ledger.getTotalPhysicalCashLi();
      ledger.recordInternalNettingTransfer({
        securityCode: '510300.SH',
        sellerStrategyId: 'broad-cta',
        buyerStrategyId: 'sector-cta',
        shares: 1000,
        referencePriceLi: 4200n,
        effectiveTime: DAY2_OPEN,
        buyerEntryAnchors: makeAnchor(4200n, 'plugin.sector'),
      });

      expect(ledger.getTotalPhysicalCashLi()).toBe(cashBefore);
      expect(ledger.getAvailableCashLi('sector-cta')).toBe(cashBefore);
      expect(
        ledger.getLogicalSellableShares({
          strategyId: 'sector-cta',
          securityCode: '510300.SH',
        }),
      ).toBe(0);
      expect(() => ledger.assertInvariants()).not.toThrow();
    });
  });

  describe('守恒不变量 fail-closed、快照隔离与事务回滚', () => {
    it('isolates historical snapshots from subsequent mutations and supports checkpoint rollback & clone', () => {
      const ledger = new PortfolioLedger({
        initialCashByStrategyLi: { a: 500_000_000n, b: 500_000_000n },
      });

      const snap0 = ledger.snapshot(DAY1_OPEN);
      const cp0 = ledger.createCheckpoint();

      ledger.recordBuyFill({
        strategyId: 'a',
        securityCode: '510300.SH',
        shares: 1000,
        priceLi: 4000n,
        feesLi: 5000n,
        effectiveTime: DAY1_OPEN,
        entryAnchors: makeAnchor(4000n, 'plugin.a'),
      });
      const snap1 = ledger.snapshot(DAY1_OPEN);

      // Historical snap0 must remain untouched
      expect(snap0.totalPhysicalCashLi).toBe(1_000_000_000n);
      expect(snap0.physicalPositions.size).toBe(0);
      expect(snap1.physicalPositions.get('510300.SH')?.totalShares).toBe(1000);

      // Clone is completely independent
      const cloned = ledger.clone();
      cloned.settleDayClose(DAY1_CLOSE);
      expect(cloned.getPhysicalPosition('510300.SH')?.sellableShares).toBe(
        1000,
      );
      expect(ledger.getPhysicalPosition('510300.SH')?.sellableShares).toBe(0);

      // Atomic rollback on mid-batch error
      expect(() =>
        ledger.runAtomic((tx) => {
          tx.transferCashBetweenStrategies({
            fromStrategyId: 'b',
            toStrategyId: 'a',
            amountLi: 100_000_000n,
          });
          // Force failure via insufficient cash buy
          tx.recordBuyFill({
            strategyId: 'b',
            securityCode: '510500.SH',
            shares: 1_000_000,
            priceLi: 10_000n,
            feesLi: 5000n,
            effectiveTime: DAY1_OPEN,
            entryAnchors: makeAnchor(10_000n, 'plugin.b'),
          });
        }),
      ).toThrow(PortfolioLedgerError);
      // Strategy B cash transfer was rolled back atomically
      expect(ledger.getAvailableCashLi('b')).toBe(500_000_000n);

      // Explicit checkpoint restore reverts back to cp0
      ledger.restoreCheckpoint(cp0);
      expect(ledger.getTotalPhysicalCashLi()).toBe(1_000_000_000n);
      expect(ledger.getPhysicalPosition('510300.SH')).toBeUndefined();
      expect(ledger.snapshot().logicalPositions.size).toBe(0);
    });

    it('detects cash and share conservation violations fail-closed', () => {
      const anchor = makeAnchor(4000n, 'plugin.a');
      const logicalKey = encodeStrategySecurityKey({
        strategyId: 'a',
        securityCode: '510300.SH',
      });

      const badCashSnap: PortfolioLedgerSnapshot = {
        effectiveTime: DAY1_OPEN,
        totalPhysicalCashLi: 1_000_000_000n,
        availableCashByStrategyLi: new Map([['a', 999_999_999n]]),
        logicalPositions: new Map(),
        physicalPositions: new Map(),
      };
      expect(() =>
        PortfolioLedger.validateSnapshotInvariants(badCashSnap),
      ).toThrow(LedgerInvariantViolationError);

      const badShareSnap: PortfolioLedgerSnapshot = {
        effectiveTime: DAY1_OPEN,
        totalPhysicalCashLi: 500_000_000n,
        availableCashByStrategyLi: new Map([['a', 500_000_000n]]),
        logicalPositions: new Map([
          [
            logicalKey,
            {
              strategyId: 'a',
              securityCode: '510300.SH',
              lifecycleState: 'OPENED',
              shares: 1000,
              virtualT1FrozenShares: 0,
              entryAnchors: anchor,
            },
          ],
        ]),
        physicalPositions: new Map([
          [
            '510300.SH',
            {
              securityCode: '510300.SH',
              totalShares: 900, // mismatch!
              sellableShares: 900,
              actualAvgCostLi: 4000n,
              accumulatedBuyFeesLi: 5000n,
              realizedPnlLi: 0n,
              lastPriceLi: 4000n,
            },
          ],
        ]),
      };
      expect(() =>
        PortfolioLedger.validateSnapshotInvariants(badShareSnap),
      ).toThrow(LedgerInvariantViolationError);

      const badT1Snap: PortfolioLedgerSnapshot = {
        effectiveTime: DAY1_OPEN,
        totalPhysicalCashLi: 500_000_000n,
        availableCashByStrategyLi: new Map([['a', 500_000_000n]]),
        logicalPositions: new Map([
          [
            logicalKey,
            {
              strategyId: 'a',
              securityCode: '510300.SH',
              lifecycleState: 'OPENED',
              shares: 1000,
              virtualT1FrozenShares: 0, // logical says 1000 sellable
              entryAnchors: anchor,
            },
          ],
        ]),
        physicalPositions: new Map([
          [
            '510300.SH',
            {
              securityCode: '510300.SH',
              totalShares: 1000,
              sellableShares: 500, // physical only has 500 sellable -> violation!
              actualAvgCostLi: 4000n,
              accumulatedBuyFeesLi: 5000n,
              realizedPnlLi: 0n,
              lastPriceLi: 4000n,
            },
          ],
        ]),
      };
      expect(() =>
        PortfolioLedger.validateSnapshotInvariants(badT1Snap),
      ).toThrow(LedgerInvariantViolationError);
    });

    it('enforces fail-closed validation on invalid configs, fills, transfers, netting edge cases, and checkpoints', () => {
      // Invalid configs
      expect(
        () => new PortfolioLedger({ initialCashByStrategyLi: {} }),
      ).toThrow(PortfolioLedgerError);
      expect(
        () =>
          new PortfolioLedger({
            initialCashByStrategyLi: { a: -1n },
          }),
      ).toThrow(PortfolioLedgerError);
      expect(
        () =>
          new PortfolioLedger({
            initialCashByStrategyLi: { [SHARED_CASH_POOL_KEY]: 1000n },
          }),
      ).toThrow(PortfolioLedgerError);
      expect(
        () =>
          new PortfolioLedger({
            cashPoolMode: 'SHARED_POOL',
            initialCashLi: 1000n,
            strategyIds: ['a', 'a'],
          }),
      ).toThrow(PortfolioLedgerError);
      expect(
        () =>
          new PortfolioLedger({
            initialCashByStrategyLi: { a: 1000n },
            nettingMode: 'INVALID' as never,
          }),
      ).toThrow(PortfolioLedgerError);

      const ledger = new PortfolioLedger({
        initialCashByStrategyLi: { a: 10_000_000n, b: 1_000_000n },
        nettingMode: 'INTERNAL_NETTING',
      });

      // Unknown strategy / invalid buy fill inputs
      expect(() => ledger.getAvailableCashLi('unknown')).toThrow(
        PortfolioLedgerError,
      );
      expect(() =>
        ledger.recordBuyFill({
          strategyId: 'a',
          securityCode: '510300.SH',
          shares: 100,
          priceLi: 4000n,
          feesLi: 5000n,
          effectiveTime: DAY1_OPEN,
          // missing entryAnchors on fresh open
        }),
      ).toThrow(PortfolioLedgerError);
      expect(() =>
        ledger.recordBuyFill({
          strategyId: 'a',
          securityCode: '510300.SH',
          shares: 0,
          priceLi: 4000n,
          feesLi: 5000n,
          effectiveTime: DAY1_OPEN,
          entryAnchors: makeAnchor(4000n, 'plugin.a'),
        }),
      ).toThrow(PortfolioLedgerError);
      expect(() =>
        ledger.recordBuyFill({
          strategyId: 'a',
          securityCode: '510300.SH',
          shares: 100,
          priceLi: 0n,
          feesLi: 5000n,
          effectiveTime: DAY1_OPEN,
          entryAnchors: makeAnchor(4000n, 'plugin.a'),
        }),
      ).toThrow(PortfolioLedgerError);
      expect(() =>
        ledger.recordBuyFill({
          strategyId: 'a',
          securityCode: '510300.SH',
          shares: 100,
          priceLi: 4000n,
          feesLi: -1n,
          effectiveTime: DAY1_OPEN,
          entryAnchors: makeAnchor(4000n, 'plugin.a'),
        }),
      ).toThrow(PortfolioLedgerError);
      expect(() =>
        ledger.recordBuyFill({
          strategyId: 'a',
          securityCode: '510300.SH',
          shares: 100,
          priceLi: 4000n,
          feesLi: 5000n,
          effectiveTime: new Date('invalid'),
          entryAnchors: makeAnchor(4000n, 'plugin.a'),
        }),
      ).toThrow(PortfolioLedgerError);
      expect(() =>
        ledger.recordSellFill({
          strategyId: 'a',
          securityCode: '510300.SH',
          shares: 100,
          priceLi: 4000n,
          feesLi: 5000n,
          effectiveTime: DAY1_OPEN,
        }),
      ).toThrow(PortfolioLedgerError);

      // Buy for Strategy A on Day 1 (frozen today)
      ledger.recordBuyFill({
        strategyId: 'a',
        securityCode: '510300.SH',
        shares: 1000,
        priceLi: 4000n,
        feesLi: 5000n,
        effectiveTime: DAY1_OPEN,
        entryAnchors: makeAnchor(4000n, 'plugin.a'),
      });

      // Internal netting edge cases: same strategy, frozen seller, buyer cash shortfall, missing anchors
      expect(() =>
        ledger.recordInternalNettingTransfer({
          securityCode: '510300.SH',
          sellerStrategyId: 'a',
          buyerStrategyId: 'a',
          shares: 100,
          referencePriceLi: 4000n,
          effectiveTime: DAY1_OPEN,
          buyerEntryAnchors: makeAnchor(4000n, 'plugin.a'),
        }),
      ).toThrow(PortfolioLedgerError);
      expect(() =>
        ledger.recordInternalNettingTransfer({
          securityCode: '510300.SH',
          sellerStrategyId: 'a',
          buyerStrategyId: 'b',
          shares: 100,
          referencePriceLi: 4000n,
          effectiveTime: DAY1_OPEN,
          buyerEntryAnchors: makeAnchor(4000n, 'plugin.b'),
        }),
      ).toThrow(PortfolioLedgerError);

      ledger.settleDayClose(DAY1_CLOSE);
      // Buyer B has 1_000_000n cash; 500 * 4000n = 2_000_000n -> INSUFFICIENT_CASH
      expect(() =>
        ledger.recordInternalNettingTransfer({
          securityCode: '510300.SH',
          sellerStrategyId: 'a',
          buyerStrategyId: 'b',
          shares: 500,
          referencePriceLi: 4000n,
          effectiveTime: DAY2_OPEN,
          buyerEntryAnchors: makeAnchor(4000n, 'plugin.b'),
        }),
      ).toThrow(PortfolioLedgerError);
      expect(() =>
        ledger.recordInternalNettingTransfer({
          securityCode: '510300.SH',
          sellerStrategyId: 'a',
          buyerStrategyId: 'b',
          shares: 100,
          referencePriceLi: 4000n,
          effectiveTime: DAY2_OPEN,
          // missing buyerEntryAnchors on fresh open
        }),
      ).toThrow(PortfolioLedgerError);

      // Total realized PnL across multiple securities + SHARED_POOL cash transfer guard
      ledger.recordSellFill({
        strategyId: 'a',
        securityCode: '510300.SH',
        shares: 1000,
        priceLi: 4500n,
        feesLi: 5000n,
        effectiveTime: DAY2_OPEN,
      });
      expect(ledger.getTotalRealizedPnlLi()).toBe(490_000n);

      const sharedLedger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 10_000_000n,
      });
      expect(() =>
        sharedLedger.transferCashBetweenStrategies({
          fromStrategyId: 'a',
          toStrategyId: 'b',
          amountLi: 1000n,
        }),
      ).toThrow(PortfolioLedgerError);

      // Checkpoint mode mismatch fails closed without corrupting target ledger
      const isolatedCp = ledger.createCheckpoint();
      expect(() => sharedLedger.restoreCheckpoint(isolatedCp)).toThrow(
        LedgerInvariantViolationError,
      );
      expect(sharedLedger.getTotalPhysicalCashLi()).toBe(10_000_000n);
    });
  });

  describe('按标的粒度的 T+0 结算白名单（t0SecurityCodes）', () => {
    it('allows same-day sell for T+0 whitelisted securities while keeping T+1 lock for non-whitelisted ones, across netting, settleDayClose, and clone', () => {
      const t0Code = '513100.SH';
      const t1Code = '510300.SH';
      const ledger = new PortfolioLedger({
        cashPoolMode: 'ISOLATED',
        initialCashByStrategyLi: {
          a: 100_000_000n,
          b: 100_000_000n,
        },
        nettingMode: 'INTERNAL_NETTING',
        initialEffectiveTime: DAY1_OPEN,
        t0SecurityCodes: new Set([t0Code]),
      });

      expect(ledger.isT0Security(t0Code)).toBe(true);
      expect(ledger.isT0Security(t1Code)).toBe(false);

      // Buy both T+0 and T+1 securities on Day 1
      ledger.recordBuyFill({
        strategyId: 'a',
        securityCode: t0Code,
        shares: 1000,
        priceLi: 2000n,
        feesLi: 0n,
        effectiveTime: DAY1_OPEN,
        entryAnchors: makeAnchor(2000n, 'plugin.a'),
      });
      ledger.recordBuyFill({
        strategyId: 'a',
        securityCode: t1Code,
        shares: 1000,
        priceLi: 4000n,
        feesLi: 0n,
        effectiveTime: DAY1_OPEN,
        entryAnchors: makeAnchor(4000n, 'plugin.a'),
      });

      expect(
        ledger.getLogicalSellableShares({
          strategyId: 'a',
          securityCode: t0Code,
        }),
      ).toBe(1000);
      expect(ledger.getPhysicalPosition(t0Code)?.sellableShares).toBe(1000);
      expect(
        ledger.getLogicalPosition({ strategyId: 'a', securityCode: t0Code })
          ?.virtualT1FrozenShares,
      ).toBe(0);

      expect(
        ledger.getLogicalSellableShares({
          strategyId: 'a',
          securityCode: t1Code,
        }),
      ).toBe(0);
      expect(ledger.getPhysicalPosition(t1Code)?.sellableShares).toBe(0);
      expect(
        ledger.getLogicalPosition({ strategyId: 'a', securityCode: t1Code })
          ?.virtualT1FrozenShares,
      ).toBe(1000);

      // Same-day internal netting on T+0: buyer receives sellable shares (virtualT1FrozenShares = 0)
      ledger.recordInternalNettingTransfer({
        securityCode: t0Code,
        sellerStrategyId: 'a',
        buyerStrategyId: 'b',
        shares: 400,
        referencePriceLi: 2100n,
        effectiveTime: DAY1_OPEN,
        buyerEntryAnchors: makeAnchor(2100n, 'plugin.b'),
      });
      expect(
        ledger.getLogicalSellableShares({
          strategyId: 'b',
          securityCode: t0Code,
        }),
      ).toBe(400);

      // Same-day sell on T+0 succeeds for both strategy a and strategy b
      ledger.recordSellFill({
        strategyId: 'a',
        securityCode: t0Code,
        shares: 600,
        priceLi: 2200n,
        feesLi: 0n,
        effectiveTime: DAY1_OPEN,
      });
      ledger.recordSellFill({
        strategyId: 'b',
        securityCode: t0Code,
        shares: 400,
        priceLi: 2200n,
        feesLi: 0n,
        effectiveTime: DAY1_OPEN,
      });
      expect(ledger.getPhysicalPosition(t0Code)).toBeUndefined();

      // Same-day sell on T+1 fails closed
      expect(() =>
        ledger.recordSellFill({
          strategyId: 'a',
          securityCode: t1Code,
          shares: 100,
          priceLi: 4100n,
          feesLi: 0n,
          effectiveTime: DAY1_OPEN,
        }),
      ).toThrow(PortfolioLedgerError);

      // clone() preserves t0SecurityCodes
      const cloned = ledger.clone();
      expect(cloned.isT0Security(t0Code)).toBe(true);
      cloned.recordBuyFill({
        strategyId: 'b',
        securityCode: t0Code,
        shares: 500,
        priceLi: 2000n,
        feesLi: 0n,
        effectiveTime: DAY1_OPEN,
        entryAnchors: makeAnchor(2000n, 'plugin.b'),
      });
      expect(
        cloned.getLogicalSellableShares({
          strategyId: 'b',
          securityCode: t0Code,
        }),
      ).toBe(500);

      // settleDayClose unlocks T+1 security
      ledger.settleDayClose(DAY1_CLOSE);
      expect(
        ledger.getLogicalSellableShares({
          strategyId: 'a',
          securityCode: t1Code,
        }),
      ).toBe(1000);
      ledger.assertInvariants();
    });

    it('rejects invalid t0SecurityCodes config fail-closed', () => {
      expect(
        () =>
          new PortfolioLedger({
            cashPoolMode: 'SHARED_POOL',
            initialCashLi: 1_000_000n,
            t0SecurityCodes: [''],
          }),
      ).toThrow();
      expect(
        () =>
          new PortfolioLedger({
            cashPoolMode: 'SHARED_POOL',
            initialCashLi: 1_000_000n,
            t0SecurityCodes: '513100.SH' as unknown as readonly string[],
          }),
      ).toThrow(PortfolioLedgerError);
    });
  });
});
