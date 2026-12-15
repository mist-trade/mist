import type { StrategyBar } from '@app/market-data';
import {
  ORDER_SIDES,
  applySlippageLi,
  recomputeNextBarOpenBuyQuantity,
  yuanToLi,
  type FactorPlugin,
} from '@app/strategy';
import {
  AllInSingleAssetSizer,
  CrossSectionalWeightOptimizer,
  InMemoryExitStateStore,
  InMemoryRiskLockoutRegistry,
  InvalidPortfolioEngineConfigError,
  MultiAssetBroker,
  PassThroughEventOptimizer,
  PortfolioEngine,
  PortfolioLedger,
  PriceLevelPositionExitPlugin,
  PriorityCappedAllocator,
  PriorityStrategyBudgetArbiter,
  SlotCappedCtaOptimizer,
  TargetWeightDiffRebalancer,
  TickBlackboard,
  createContextKey,
  createEntryAnchorEnvelope,
  type CrossSectionalPlugin,
  type EngineTickKind,
  type PanelSlice,
  type PositionExitPlugin,
} from '@app/portfolio-engine';

function makeBar(
  securityCode: string,
  ohlc: { open: number; high: number; low: number; close: number },
  timestamp: Date,
  options: { period?: number; isSuspended?: boolean } = {},
): StrategyBar {
  return {
    securityCode,
    source: 'qmt',
    period: options.period ?? 1440,
    timestamp,
    type: 'complete',
    open: ohlc.open,
    high: ohlc.high,
    low: ohlc.low,
    close: ohlc.close,
    volume: options.isSuspended ? '0' : '1000000',
    amount: options.isSuspended ? '0' : '10000000',
    ...(options.isSuspended !== undefined
      ? { isSuspended: options.isSuspended }
      : {}),
  };
}

function makeSlice(params: {
  effectiveTime: Date;
  tickKind: EngineTickKind;
  bars: readonly StrategyBar[];
  tradableOverrides?: Record<string, boolean>;
  blackboard?: TickBlackboard;
}): PanelSlice {
  const barsBySecurity = new Map<string, StrategyBar>();
  const tradableMask = new Map<string, boolean>();
  for (const b of params.bars) {
    barsBySecurity.set(b.securityCode, b);
    tradableMask.set(
      b.securityCode,
      params.tradableOverrides?.[b.securityCode] ?? b.isSuspended !== true,
    );
  }
  return {
    effectiveTime: params.effectiveTime,
    tickKind: params.tickKind,
    barsBySecurity,
    tradableMask,
    blackboard: params.blackboard ?? new TickBlackboard(),
  };
}

describe('PortfolioEngine [0] -> [7] end-to-end integration', () => {
  const anchor = (priceLi: bigint, pluginId = 'plugin.test') =>
    createEntryAnchorEnvelope({
      signalAnchorPriceLi: priceLi,
      initialDefensePriceLi: priceLi - 100n,
      originPluginId: pluginId,
    });

  describe('Scenario 1: Suspended / limit-down sell deferred -> [7] real cash shortfall triggers PRO_RATA_SCALE vs PRIORITY_TRUNCATE', () => {
    const day1 = new Date('2026-06-01T06:50:00.000Z');
    const day1Close = new Date('2026-06-01T07:00:00.000Z');
    const day2 = new Date('2026-06-02T06:50:00.000Z');
    const day3 = new Date('2026-06-03T06:50:00.000Z');

    it('triggers PRO_RATA_SCALE on TargetWeightDiffRebalancer when suspended sell cannot release cash, then settles deferred sell on resume', async () => {
      const ledger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 1_000_000_000n, // 1,000,000 yuan
      });
      // Seed 600,000 yuan position in 510050.SH -> 400,000 yuan real cash left
      ledger.recordBuyFill({
        strategyId: 'cs-rot',
        securityCode: '510050.SH',
        shares: 60_000,
        priceLi: 10_000n,
        effectiveTime: day1,
        entryAnchors: anchor(10_000n),
        feesLi: 0n,
      });
      ledger.settleDayClose(day1Close);

      const csPlugin: CrossSectionalPlugin = {
        id: 'plugin.cs.rotation',
        evaluate: ({ strategyId, slice }) => [
          {
            strategyId,
            securityCode: '510300.SH',
            effectiveTime: slice.effectiveTime,
            source: 'ALPHA',
            mode: 'WEIGHT',
            priorityScore: 90,
          },
          {
            strategyId,
            securityCode: '510500.SH',
            effectiveTime: slice.effectiveTime,
            source: 'ALPHA',
            mode: 'WEIGHT',
            priorityScore: 80,
          },
        ],
      };

      const engine = new PortfolioEngine({
        ledger,
        rebalancer: new TargetWeightDiffRebalancer({ feeEnabled: false }),
        broker: new MultiAssetBroker({ feeEnabled: false }),
        strategies: [
          {
            strategyId: 'cs-rot',
            schedule: {
              strategyId: 'cs-rot',
              decisionTicks: ['EOD_SENTINEL_1450'],
              exitTicks: [],
            },
            crossSectionalPlugin: csPlugin,
            optimizer: new CrossSectionalWeightOptimizer({ topK: 2 }),
          },
        ],
      });

      // Day 2: 510050.SH is suspended -> optimizer locks 510050.SH? No, let's test direct limit-down!
      // On one-word limit-down (not suspended), optimizer tries to liquidate 510050.SH (targetWeight: 0),
      // broker defers sell in [6] -> cash remains 400,000 yuan -> [7] PRO_RATA_SCALE scales 510300 & 510500 equally!
      engine.broker.registerSecurity('510050.SH', { preClose: 10.0 });

      const day2Slice = makeSlice({
        effectiveTime: day2,
        tickKind: 'EOD_SENTINEL_1450',
        bars: [
          // 10% one-word limit down at 9.000
          makeBar(
            '510050.SH',
            { open: 9.0, high: 9.0, low: 9.0, close: 9.0 },
            day2,
          ),
          makeBar(
            '510300.SH',
            { open: 10.0, high: 10.0, low: 10.0, close: 10.0 },
            day2,
          ),
          makeBar(
            '510500.SH',
            { open: 10.0, high: 10.0, low: 10.0, close: 10.0 },
            day2,
          ),
        ],
      });

      const step2 = await engine.step(day2Slice);
      expect(step2.sellFills).toHaveLength(0);
      expect(step2.deferredSells).toHaveLength(1);
      expect(step2.deferredSells[0].reason).toBe('SELL_BLOCKED_LIMIT_DOWN');

      // Both 510300.SH and 510500.SH bought via PRO_RATA_SCALE using ONLY the 400,000 yuan real cash!
      expect(step2.buyFills).toHaveLength(2);
      const shares300 = step2.buyFills.find(
        (f) => f.securityCode === '510300.SH',
      )!.shares;
      const shares500 = step2.buyFills.find(
        (f) => f.securityCode === '510500.SH',
      )!.shares;
      expect(shares300).toBe(20_000); // 200,000 yuan each (scaled from 470k down to 200k!)
      expect(shares500).toBe(20_000);
      expect(step2.ledgerSnapshot.totalPhysicalCashLi).toBe(0n);

      // Day 3: 510050.SH opens off limit-down -> deferred sell auto-executes and releases cash!
      const day3Slice = makeSlice({
        effectiveTime: day3,
        tickKind: 'MARKET_CLOSE_1500',
        bars: [
          makeBar(
            '510050.SH',
            { open: 9.1, high: 9.2, low: 9.05, close: 9.15 },
            day3,
          ),
          makeBar(
            '510300.SH',
            { open: 10.0, high: 10.0, low: 10.0, close: 10.0 },
            day3,
          ),
          makeBar(
            '510500.SH',
            { open: 10.0, high: 10.0, low: 10.0, close: 10.0 },
            day3,
          ),
        ],
      });
      const step3 = await engine.step(day3Slice);
      expect(step3.sellFills).toHaveLength(1);
      expect(step3.sellFills[0].securityCode).toBe('510050.SH');
      expect(step3.sellFills[0].shares).toBe(60_000);
      expect(step3.deferredSells).toHaveLength(0);
      expect(step3.ledgerSnapshot.totalPhysicalCashLi).toBe(60_000n * 9150n);
    });

    it('triggers PRIORITY_TRUNCATE on PriorityCappedAllocator when limit-down sell defers cash', async () => {
      const ledger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 1_000_000_000n,
      });
      // Holding 510050.SH worth 550,000 yuan -> real cash = 450,000 yuan
      ledger.recordBuyFill({
        strategyId: 'cta-funnel',
        securityCode: '510050.SH',
        shares: 55_000,
        priceLi: 10_000n,
        effectiveTime: day1,
        entryAnchors: anchor(10_000n),
        feesLi: 0n,
      });
      ledger.settleDayClose(day1Close);

      const ctaPlugin: CrossSectionalPlugin = {
        id: 'plugin.cta.funnel',
        evaluate: ({ strategyId, slice }) => [
          {
            strategyId,
            securityCode: '510050.SH',
            effectiveTime: slice.effectiveTime,
            source: 'ALPHA',
            mode: 'EVENT',
            targetWeight: 0,
            priorityScore: 100,
          },
          {
            strategyId,
            securityCode: '512480.SH',
            effectiveTime: slice.effectiveTime,
            source: 'ALPHA',
            mode: 'EVENT',
            targetWeight: 1,
            priorityScore: 95,
            entryAnchors: anchor(10_000n),
          },
          {
            strategyId,
            securityCode: '515030.SH',
            effectiveTime: slice.effectiveTime,
            source: 'ALPHA',
            mode: 'EVENT',
            targetWeight: 1,
            priorityScore: 70,
            entryAnchors: anchor(10_000n),
          },
        ],
      };

      const engine = new PortfolioEngine({
        ledger,
        rebalancer: new PriorityCappedAllocator({ feeEnabled: false }),
        broker: new MultiAssetBroker({
          feeEnabled: false,
          securityMetadata: { '510050.SH': { preClose: 10.0 } },
        }),
        strategies: [
          {
            strategyId: 'cta-funnel',
            schedule: {
              strategyId: 'cta-funnel',
              decisionTicks: ['EOD_SENTINEL_1450'],
              exitTicks: [],
            },
            crossSectionalPlugin: ctaPlugin,
            // 3 slots total, 1 held -> 2 empty slots -> each new slot gets ~0.333 of equity (~315k each -> 630k needed, only 450k real cash!)
            optimizer: new SlotCappedCtaOptimizer({ maxSlots: 3 }),
          },
        ],
      });

      const day2Slice = makeSlice({
        effectiveTime: day2,
        tickKind: 'EOD_SENTINEL_1450',
        bars: [
          makeBar(
            '510050.SH',
            { open: 9.0, high: 9.0, low: 9.0, close: 9.0 },
            day2,
          ),
          makeBar(
            '512480.SH',
            { open: 10.0, high: 10.0, low: 10.0, close: 10.0 },
            day2,
          ),
          makeBar(
            '515030.SH',
            { open: 10.0, high: 10.0, low: 10.0, close: 10.0 },
            day2,
          ),
        ],
      });

      const step2 = await engine.step(day2Slice);
      expect(step2.deferredSells).toHaveLength(1);
      // PRIORITY_TRUNCATE fills high-priority 512480.SH full and drops weak tail 515030.SH!
      expect(step2.buyFills).toHaveLength(1);
      expect(step2.buyFills[0].securityCode).toBe('512480.SH');
    });
  });

  describe('Scenario 2: Clock isolation — BAR_CLOSE_5M wakes ONLY [4] stop-loss, never EOD_SENTINEL_1450 [1] Alpha', () => {
    it('isolates intraday 5m exit from EOD 14:50 alpha, freezes [0] blackboard, updates ExitStateStore and writes lockout', async () => {
      const REGIME_KEY = createContextKey<string>('regime.self');
      const alphaCalls: string[] = [];
      const exitCalls: string[] = [];

      const ledger = new PortfolioLedger({
        cashPoolMode: 'ISOLATED',
        initialCashByStrategyLi: { 'broad-cta': 1_000_000_000n },
      });
      const day1 = new Date('2026-06-01T06:50:00.000Z');
      ledger.recordBuyFill({
        strategyId: 'broad-cta',
        securityCode: '510300.SH',
        shares: 10_000,
        priceLi: 4000n,
        effectiveTime: day1,
        entryAnchors: anchor(4000n),
        feesLi: 0n,
      });
      ledger.settleDayClose(day1);

      const exitStateStore = new InMemoryExitStateStore();
      exitStateStore.set(
        { strategyId: 'broad-cta', securityCode: '510300.SH' },
        {
          mode: 'MULTI_LOT',
          lots: [
            {
              lotId: 'lot-1',
              openedAtIso: day1.toISOString(),
              remainingShares: 6000,
              entryAnchors: anchor(4000n),
            },
            {
              lotId: 'lot-2',
              openedAtIso: day1.toISOString(),
              remainingShares: 4000,
              entryAnchors: anchor(4000n),
            },
          ],
        },
      );

      const tsPlugin: FactorPlugin = {
        id: 'plugin.alpha.eod',
        name: 'EOD Alpha',
        category: 'TACTICAL',
        description: 'EOD test alpha',
        version: '1.0.0',
        evaluate: async (ctx) => {
          alphaCalls.push(`${ctx.securityCode}@${ctx.timestamp.toISOString()}`);
          return {
            action: 'BUY',
            reason: 'eod_buy',
            evidence: {
              entryAnchors: anchor(3900n, 'plugin.alpha.eod'),
            },
          };
        },
      };

      const intradayExitPlugin: PositionExitPlugin = {
        id: 'plugin.exit.5m-stop',
        evaluateExit: ({ slice, position }) => {
          exitCalls.push(`${position.securityCode}@${slice.tickKind}`);
          // Verify [0] blackboard value is readable and frozen
          expect(slice.blackboard.get(REGIME_KEY)).toBe('BEAR');
          // Verify StrategyPositionView never leaks actualAvgCostLi or cash
          expect('actualAvgCostLi' in position).toBe(false);
          expect('availableCashLi' in position).toBe(false);

          const bar = slice.barsBySecurity.get(position.securityCode)!;
          if (bar.close <= 3.85) {
            return {
              overrideIntent: {
                strategyId: position.strategyId,
                securityCode: position.securityCode,
                effectiveTime: slice.effectiveTime,
                source: 'RISK_EXIT',
                mode: 'EVENT',
                scaleCurrentPosition: 0.5, // cut half position -> scaleLotsProRata(0.5)!
                urgentRiskCut: true,
                reason: '5m_hard_stop_half',
              },
            };
          }
          return {};
        },
      };

      const engine = new PortfolioEngine({
        ledger,
        exitStateStore,
        rebalancer: new AllInSingleAssetSizer(0.95),
        broker: new MultiAssetBroker({ feeEnabled: false }),
        contextEvaluators: [
          {
            id: 'ctx.regime',
            evaluate: (board) => {
              board.set(REGIME_KEY, 'BEAR');
            },
          },
        ],
        strategies: [
          {
            strategyId: 'broad-cta',
            schedule: {
              strategyId: 'broad-cta',
              decisionTicks: ['EOD_SENTINEL_1450'],
              exitTicks: ['BAR_CLOSE_5M', 'EOD_SENTINEL_1450'],
            },
            timeSeriesPlugins: [{ plugin: tsPlugin }],
            optimizer: new PassThroughEventOptimizer(),
            exitPlugins: [intradayExitPlugin],
            exitLockoutRule: {
              kind: 'SAME_DAY_ONLY',
              reason: 'intraday_stop_lockout',
            },
          },
        ],
      });

      // Intraday 5m bar at 10:05: triggers [4] partial stop-loss (half), MUST NOT wake [1] EOD Alpha
      const day2Intraday = new Date('2026-06-02T02:05:00.000Z');
      const step5m = await engine.step(
        makeSlice({
          effectiveTime: day2Intraday,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              '510300.SH',
              { open: 3.9, high: 3.92, low: 3.82, close: 3.84 },
              day2Intraday,
              { period: 5 },
            ),
          ],
        }),
      );

      expect(step5m.awakenedDecisionStrategies).toEqual([]);
      expect(step5m.awakenedExitStrategies).toEqual(['broad-cta']);
      expect(alphaCalls).toEqual([]); // [1] NEVER awakened on BAR_CLOSE_5M!
      expect(exitCalls).toEqual(['510300.SH@BAR_CLOSE_5M']);
      expect(step5m.sellFills).toHaveLength(1);
      expect(step5m.sellFills[0].shares).toBe(5000);

      // Verify ExitStateStore MULTI_LOT was scaled pro-rata (6000->3000, 4000->2000)
      const postExitState = exitStateStore.get({
        strategyId: 'broad-cta',
        securityCode: '510300.SH',
      });
      expect(postExitState?.mode).toBe('MULTI_LOT');
      if (postExitState?.mode === 'MULTI_LOT') {
        expect(postExitState.lots.map((l) => l.remainingShares)).toEqual([
          3000, 2000,
        ]);
      }

      // Same day 14:50 EOD tick: [1] wakes up, emits BUY, but SAME_DAY_ONLY lockout blocks re-entry!
      const day2Eod = new Date('2026-06-02T06:50:00.000Z');
      const stepEod = await engine.step(
        makeSlice({
          effectiveTime: day2Eod,
          tickKind: 'EOD_SENTINEL_1450',
          bars: [
            makeBar(
              '510300.SH',
              { open: 3.88, high: 3.95, low: 3.86, close: 3.92 },
              day2Eod,
            ),
          ],
        }),
      );
      expect(stepEod.awakenedDecisionStrategies).toEqual(['broad-cta']);
      expect(alphaCalls).toHaveLength(1);
      expect(stepEod.buyFills).toHaveLength(0); // blocked by SAME_DAY_ONLY lockout!
    });
  });

  describe('Scenario 3: Cross-strategy FREEZE_NEW_ONLY & INTERNAL_NETTING virtual T+1 isolation', () => {
    const day1 = new Date('2026-06-01T06:50:00.000Z');
    const day2 = new Date('2026-06-02T06:50:00.000Z');
    const day2Close = new Date('2026-06-02T07:00:00.000Z');
    const day3 = new Date('2026-06-03T06:50:00.000Z');

    it('FREEZE_NEW_ONLY blocks low-priority strategy new entries when high-priority CTA triggers without liquidating old holdings', async () => {
      const ledger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 1_000_000_000n,
      });
      // Low-priority sector strategy already holds 512480.SH (300,000 yuan)
      ledger.recordBuyFill({
        strategyId: 'sector-cta',
        securityCode: '512480.SH',
        shares: 30_000,
        priceLi: 10_000n,
        effectiveTime: day1,
        entryAnchors: anchor(10_000n),
        feesLi: 0n,
      });
      ledger.settleDayClose(day1);

      const broadPlugin: CrossSectionalPlugin = {
        id: 'plugin.broad.cta',
        evaluate: ({ strategyId, slice }) => [
          {
            strategyId,
            securityCode: '510300.SH',
            effectiveTime: slice.effectiveTime,
            source: 'ALPHA',
            mode: 'EVENT',
            targetWeight: 1.0,
            priorityScore: 100,
            entryAnchors: anchor(4000n, 'plugin.broad.cta'),
          },
        ],
      };

      const sectorPlugin: CrossSectionalPlugin = {
        id: 'plugin.sector.cta',
        evaluate: ({ strategyId, slice }) => [
          {
            strategyId,
            securityCode: '515030.SH', // tries to open new position
            effectiveTime: slice.effectiveTime,
            source: 'ALPHA',
            mode: 'EVENT',
            targetWeight: 1.0,
            priorityScore: 90,
            entryAnchors: anchor(5000n, 'plugin.sector.cta'),
          },
        ],
      };

      const engine = new PortfolioEngine({
        ledger,
        arbiter: new PriorityStrategyBudgetArbiter({
          preemptionMode: 'FREEZE_NEW_ONLY',
          rules: [
            { strategyId: 'broad-cta', priority: 100, maxBudgetRatio: 1.0 },
            { strategyId: 'sector-cta', priority: 50, maxBudgetRatio: 1.0 },
          ],
        }),
        rebalancer: new PriorityCappedAllocator({ feeEnabled: false }),
        broker: new MultiAssetBroker({ feeEnabled: false }),
        strategies: [
          {
            strategyId: 'broad-cta',
            schedule: {
              strategyId: 'broad-cta',
              decisionTicks: ['EOD_SENTINEL_1450'],
              exitTicks: [],
            },
            crossSectionalPlugin: broadPlugin,
            optimizer: new PassThroughEventOptimizer(),
            rebalancer: new AllInSingleAssetSizer(0.95),
          },
          {
            strategyId: 'sector-cta',
            schedule: {
              strategyId: 'sector-cta',
              decisionTicks: ['EOD_SENTINEL_1450'],
              exitTicks: [],
            },
            crossSectionalPlugin: sectorPlugin,
            optimizer: new SlotCappedCtaOptimizer({ maxSlots: 2 }),
          },
        ],
      });

      const step2 = await engine.step(
        makeSlice({
          effectiveTime: day2,
          tickKind: 'EOD_SENTINEL_1450',
          bars: [
            makeBar(
              '510300.SH',
              { open: 4.0, high: 4.0, low: 4.0, close: 4.0 },
              day2,
            ),
            makeBar(
              '512480.SH',
              { open: 10.0, high: 10.0, low: 10.0, close: 10.0 },
              day2,
            ),
            makeBar(
              '515030.SH',
              { open: 5.0, high: 5.0, low: 5.0, close: 5.0 },
              day2,
            ),
          ],
        }),
      );

      // Arbiter freezes new entries for sector-cta, does NOT force-liquidate
      expect(step2.directives.get('sector-cta')?.allowNewEntries).toBe(false);
      expect(step2.directives.get('sector-cta')?.forceLiquidateNonLocked).toBe(
        false,
      );
      // broad-cta buys 510300.SH; sector-cta does NOT open 515030.SH AND keeps its 30,000 shares of 512480.SH!
      expect(step2.sellFills).toHaveLength(0);
      expect(step2.buyFills).toHaveLength(1);
      expect(step2.buyFills[0].strategyId).toBe('broad-cta');
      expect(
        ledger.getLogicalPosition({
          strategyId: 'sector-cta',
          securityCode: '512480.SH',
        })?.shares,
      ).toBe(30_000);
      expect(
        ledger.getLogicalPosition({
          strategyId: 'sector-cta',
          securityCode: '515030.SH',
        }),
      ).toBeUndefined();
    });

    it('executes INTERNAL_NETTING across strategies with zero external fees and enforces buyer virtual T+1 isolation', async () => {
      const ledger = new PortfolioLedger({
        cashPoolMode: 'ISOLATED',
        initialCashByStrategyLi: {
          'strat-a': 500_000_000n,
          'strat-b': 500_000_000n,
        },
        nettingMode: 'INTERNAL_NETTING',
      });
      ledger.recordBuyFill({
        strategyId: 'strat-a',
        securityCode: '510300.SH',
        shares: 10_000,
        priceLi: 4000n,
        effectiveTime: day1,
        entryAnchors: anchor(4000n),
        feesLi: 0n,
      });
      ledger.settleDayClose(day1);

      const exitStateStore = new InMemoryExitStateStore();
      exitStateStore.set(
        { strategyId: 'strat-a', securityCode: '510300.SH' },
        { mode: 'MERGED', highestCloseSinceEntryLi: 4200n },
      );

      let dayNumber = 2;
      const stratAPlugin: CrossSectionalPlugin = {
        id: 'plugin.a',
        evaluate: ({ strategyId, slice }) =>
          dayNumber === 2
            ? [
                {
                  strategyId,
                  securityCode: '510300.SH',
                  effectiveTime: slice.effectiveTime,
                  source: 'ALPHA',
                  mode: 'EVENT',
                  targetWeight: 0, // sell all 10,000
                  priorityScore: 10,
                },
              ]
            : [],
      };

      const stratBPlugin: CrossSectionalPlugin = {
        id: 'plugin.b',
        evaluate: ({ strategyId, slice }) =>
          dayNumber === 2
            ? [
                {
                  strategyId,
                  securityCode: '510300.SH',
                  effectiveTime: slice.effectiveTime,
                  source: 'ALPHA',
                  mode: 'WEIGHT',
                  targetWeight: 0.05, // 5% of 500k = 25k yuan -> 6,200 shares at 4.0
                  priorityScore: 10,
                  entryAnchors: anchor(4000n, 'plugin.b'),
                },
              ]
            : [],
      };

      const stratBIntradayExit: PositionExitPlugin = {
        id: 'plugin.b.exit',
        evaluateExit: ({ slice, position }) => ({
          overrideIntent: {
            strategyId: position.strategyId,
            securityCode: position.securityCode,
            effectiveTime: slice.effectiveTime,
            source: 'RISK_EXIT',
            mode: 'EVENT',
            targetWeight: 0,
            reason: 'same_day_sell_attempt',
          },
        }),
      };

      const engine = new PortfolioEngine({
        ledger,
        exitStateStore,
        arbiter: new PriorityStrategyBudgetArbiter({
          rules: [
            {
              strategyId: 'strat-a',
              priority: 100,
              maxBudgetRatio: 0.5,
              exclusiveOnActive: false,
            },
            {
              strategyId: 'strat-b',
              priority: 90,
              maxBudgetRatio: 0.5,
              exclusiveOnActive: false,
            },
          ],
        }),
        rebalancer: new TargetWeightDiffRebalancer({ feeEnabled: false }),
        broker: new MultiAssetBroker({
          nettingMode: 'INTERNAL_NETTING',
          feeEnabled: false,
        }),
        strategies: [
          {
            strategyId: 'strat-a',
            schedule: {
              strategyId: 'strat-a',
              decisionTicks: ['EOD_SENTINEL_1450'],
              exitTicks: [],
            },
            crossSectionalPlugin: stratAPlugin,
            optimizer: new PassThroughEventOptimizer(),
          },
          {
            strategyId: 'strat-b',
            schedule: {
              strategyId: 'strat-b',
              decisionTicks: ['EOD_SENTINEL_1450'],
              exitTicks: ['MARKET_CLOSE_1500'],
            },
            crossSectionalPlugin: stratBPlugin,
            optimizer: new CrossSectionalWeightOptimizer({
              topK: 1,
              maxWeightPerAsset: 0.05,
            }),
            exitPlugins: [stratBIntradayExit],
          },
        ],
      });

      // Day 2 14:50: strat-a sells 10,000, strat-b buys 6,200 -> 6,200 netted internally (0 fees), only 3,800 sold externally!
      const step2 = await engine.step(
        makeSlice({
          effectiveTime: day2,
          tickKind: 'EOD_SENTINEL_1450',
          bars: [
            makeBar(
              '510300.SH',
              { open: 4.0, high: 4.0, low: 4.0, close: 4.0 },
              day2,
            ),
          ],
        }),
      );

      expect(step2.nettingFills).toHaveLength(1);
      expect(step2.nettingFills[0].shares).toBe(6200);
      expect(step2.nettingFills[0].externalFeesLi).toBe(0n);
      expect(step2.sellFills).toHaveLength(1);
      expect(step2.sellFills[0].shares).toBe(3800);
      expect(step2.buyFills).toHaveLength(0);
      // strat-a fully closed -> ExitStateStore cleaned up!
      expect(
        exitStateStore.get({
          strategyId: 'strat-a',
          securityCode: '510300.SH',
        }),
      ).toBeUndefined();

      // Same day 15:00: strat-b tries to sell its netted 6,200 shares -> REJECTED by virtual T+1!
      dayNumber = 2;
      const step2Close = await engine.step(
        makeSlice({
          effectiveTime: day2Close,
          tickKind: 'MARKET_CLOSE_1500',
          bars: [
            makeBar(
              '510300.SH',
              { open: 4.0, high: 4.0, low: 4.0, close: 4.0 },
              day2Close,
            ),
          ],
        }),
      );
      expect(step2Close.sellFills).toHaveLength(0);
      expect(step2Close.rejections).toHaveLength(1);
      expect(step2Close.rejections[0].reason).toBe('T1_LOCKED_SHARES');

      // After MARKET_CLOSE_1500 settlement, day 3 strat-b virtualT1FrozenShares is 0 (unlocked!)
      dayNumber = 3;
      const step3 = await engine.step(
        makeSlice({
          effectiveTime: day3,
          tickKind: 'MARKET_CLOSE_1500',
          bars: [
            makeBar(
              '510300.SH',
              { open: 4.1, high: 4.1, low: 4.1, close: 4.1 },
              day3,
            ),
          ],
        }),
      );
      expect(step3.sellFills).toHaveLength(1);
      expect(step3.sellFills[0].shares).toBe(6200);
    });

    it('supports PREEMPT_LIQUIDATE while respecting T+1 locked floor and preserves UNTIL_SIGNAL_RESETS across sleeping intraday ticks', async () => {
      const ledger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 1_000_000_000n,
      });
      // sector-cta holds 512480.SH (unlocked, 20k) + 515030.SH (T+1 frozen today, 20k)
      ledger.recordBuyFill({
        strategyId: 'sector-cta',
        securityCode: '512480.SH',
        shares: 20_000,
        priceLi: 10_000n,
        effectiveTime: day1,
        entryAnchors: anchor(10_000n),
        feesLi: 0n,
      });
      ledger.settleDayClose(day1);
      ledger.recordBuyFill({
        strategyId: 'sector-cta',
        securityCode: '515030.SH',
        shares: 20_000,
        priceLi: 10_000n,
        effectiveTime: day2,
        entryAnchors: anchor(10_000n),
        feesLi: 0n,
      });

      const lockoutRegistry = new InMemoryRiskLockoutRegistry();
      lockoutRegistry.lock(
        { strategyId: 'broad-cta', securityCode: '510300.SH' },
        { kind: 'UNTIL_SIGNAL_RESETS', reason: 'wait_reset' },
        day1,
      );

      let broadSignalActive = false;
      const broadPlugin: CrossSectionalPlugin = {
        id: 'plugin.broad.preempt',
        evaluate: ({ strategyId, slice }) =>
          broadSignalActive
            ? [
                {
                  strategyId,
                  securityCode: '510300.SH',
                  effectiveTime: slice.effectiveTime,
                  source: 'ALPHA',
                  mode: 'EVENT',
                  targetWeight: 1.0,
                  priorityScore: 100,
                  entryAnchors: anchor(4000n),
                },
              ]
            : [],
      };

      const engine = new PortfolioEngine({
        ledger,
        lockoutRegistry,
        arbiter: new PriorityStrategyBudgetArbiter({
          preemptionMode: 'PREEMPT_LIQUIDATE',
          rules: [
            { strategyId: 'broad-cta', priority: 100, maxBudgetRatio: 1.0 },
            { strategyId: 'sector-cta', priority: 50, maxBudgetRatio: 1.0 },
          ],
        }),
        rebalancer: new TargetWeightDiffRebalancer({ feeEnabled: false }),
        broker: new MultiAssetBroker({ feeEnabled: false }),
        strategies: [
          {
            strategyId: 'broad-cta',
            schedule: {
              strategyId: 'broad-cta',
              decisionTicks: ['EOD_SENTINEL_1450'],
              exitTicks: [],
            },
            crossSectionalPlugin: broadPlugin,
            optimizer: new PassThroughEventOptimizer(),
          },
          {
            strategyId: 'sector-cta',
            schedule: {
              strategyId: 'sector-cta',
              decisionTicks: ['EOD_SENTINEL_1450'],
              exitTicks: [],
            },
            optimizer: new SlotCappedCtaOptimizer({ maxSlots: 2 }),
          },
        ],
      });

      // Intraday 5m tick where broad-cta is sleeping -> UNTIL_SIGNAL_RESETS lock MUST stay intact!
      const day2Morning = new Date('2026-06-02T02:00:00.000Z');
      await engine.step(
        makeSlice({
          effectiveTime: day2Morning,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              '510300.SH',
              { open: 4.0, high: 4.0, low: 4.0, close: 4.0 },
              day2Morning,
              { period: 5 },
            ),
            makeBar(
              '512480.SH',
              { open: 10.0, high: 10.0, low: 10.0, close: 10.0 },
              day2Morning,
              { period: 5 },
            ),
            makeBar(
              '515030.SH',
              { open: 10.0, high: 10.0, low: 10.0, close: 10.0 },
              day2Morning,
              { period: 5 },
            ),
          ],
        }),
      );
      expect(
        lockoutRegistry.isBuyBlocked(
          { strategyId: 'broad-cta', securityCode: '510300.SH' },
          day2Morning,
        ),
      ).toBe(true);

      // EOD 14:50 with broadSignalActive = false -> broad-cta wakes and signal is absent -> UNTIL_SIGNAL_RESETS unlocks!
      await engine.step(
        makeSlice({
          effectiveTime: day2,
          tickKind: 'EOD_SENTINEL_1450',
          bars: [
            makeBar(
              '510300.SH',
              { open: 4.0, high: 4.0, low: 4.0, close: 4.0 },
              day2,
            ),
            makeBar(
              '512480.SH',
              { open: 10.0, high: 10.0, low: 10.0, close: 10.0 },
              day2,
            ),
            makeBar(
              '515030.SH',
              { open: 10.0, high: 10.0, low: 10.0, close: 10.0 },
              day2,
            ),
          ],
        }),
      );
      expect(
        lockoutRegistry.isBuyBlocked(
          { strategyId: 'broad-cta', securityCode: '510300.SH' },
          day2,
        ),
      ).toBe(false);

      // Now broadSignalActive = true on same day -> PREEMPT_LIQUIDATE sells unlocked 512480.SH while preserving T+1 locked 515030.SH!
      broadSignalActive = true;
      const stepPreempt = await engine.step(
        makeSlice({
          effectiveTime: day2,
          tickKind: 'EOD_SENTINEL_1450',
          bars: [
            makeBar(
              '510300.SH',
              { open: 4.0, high: 4.0, low: 4.0, close: 4.0 },
              day2,
            ),
            makeBar(
              '512480.SH',
              { open: 10.0, high: 10.0, low: 10.0, close: 10.0 },
              day2,
            ),
            makeBar(
              '515030.SH',
              { open: 10.0, high: 10.0, low: 10.0, close: 10.0 },
              day2,
            ),
          ],
        }),
      );
      expect(
        stepPreempt.directives.get('sector-cta')?.forceLiquidateNonLocked,
      ).toBe(true);
      expect(
        stepPreempt.sellFills.some((f) => f.securityCode === '512480.SH'),
      ).toBe(true);
      expect(
        ledger.getLogicalPosition({
          strategyId: 'sector-cta',
          securityCode: '515030.SH',
        })?.shares,
      ).toBe(20_000);
    });
  });

  describe('Scenario 4: AllInSingleAssetSizer(0.95) in next_bar_open gap-up & gap-down parity + daily Li NAV', () => {
    it('matches recomputeNextBarOpenBuyQuantity() to the exact Li on gap-up and emits daily Li NAV series', async () => {
      const day1 = new Date('2026-06-01T06:50:00.000Z');
      const day2 = new Date('2026-06-02T01:30:00.000Z');
      const day3 = new Date('2026-06-03T01:30:00.000Z');
      const day4 = new Date('2026-06-04T01:30:00.000Z');

      const ledger = new PortfolioLedger({
        cashPoolMode: 'ISOLATED',
        initialCashByStrategyLi: { 'cys-cyc': 1_000_000_000n },
      });

      const signalPlugin: FactorPlugin = {
        id: 'plugin.tactical.cyc-breakthrough',
        name: 'CYC Breakthrough',
        category: 'TACTICAL',
        description: 'CYC test breakout',
        version: '2.0.0',
        evaluate: async (ctx) => {
          if (ctx.timestamp.getTime() === day1.getTime()) {
            return {
              action: 'BUY',
              reason: 'cyc_breakout',
              evidence: {
                entryAnchors: anchor(4000n, 'plugin.tactical.cyc-breakthrough'),
              },
            };
          }
          if (ctx.timestamp.getTime() === day3.getTime()) {
            return { action: 'SELL', reason: 'cyc_exit' };
          }
          return { action: 'NEUTRAL', reason: 'idle' };
        },
      };

      const engine = new PortfolioEngine({
        ledger,
        executionMode: 'next_bar_open',
        rebalancer: new AllInSingleAssetSizer(0.95),
        broker: new MultiAssetBroker({
          executionMode: 'next_bar_open',
          slippageRatio: 0.001,
          feeEnabled: true,
          lotSize: 100,
        }),
        lockoutRegistry: new InMemoryRiskLockoutRegistry(),
        strategies: [
          {
            strategyId: 'cys-cyc',
            schedule: {
              strategyId: 'cys-cyc',
              decisionTicks: ['EOD_SENTINEL_1450', 'MARKET_OPEN_0930'],
              exitTicks: ['EOD_SENTINEL_1450', 'MARKET_OPEN_0930'],
            },
            timeSeriesPlugins: [{ plugin: signalPlugin }],
            optimizer: new PassThroughEventOptimizer({
              pluginPriority: ['plugin.tactical.cyc-breakthrough'],
            }),
          },
        ],
      });

      const runResult = await engine.run([
        // Day 1: signal close = 4.000 -> queues CASH_BUFFER_RATIO(0.95, requestedQuantity=237_500)
        makeSlice({
          effectiveTime: day1,
          tickKind: 'EOD_SENTINEL_1450',
          bars: [
            makeBar(
              '510300.SH',
              { open: 3.95, high: 4.02, low: 3.94, close: 4.0 },
              day1,
            ),
          ],
        }),
        // Day 2: gaps UP to open = 4.500 -> broker recomputes via recomputeNextBarOpenBuyQuantity()
        makeSlice({
          effectiveTime: day2,
          tickKind: 'MARKET_OPEN_0930',
          bars: [
            makeBar(
              '510300.SH',
              { open: 4.5, high: 4.6, low: 4.48, close: 4.55 },
              day2,
            ),
          ],
        }),
        // Day 3: emits SELL -> queued for Day 4 open
        makeSlice({
          effectiveTime: day3,
          tickKind: 'MARKET_OPEN_0930',
          bars: [
            makeBar(
              '510300.SH',
              { open: 4.6, high: 4.65, low: 4.58, close: 4.62 },
              day3,
            ),
          ],
        }),
        // Day 4: SELL fills at open = 4.700
        makeSlice({
          effectiveTime: day4,
          tickKind: 'MARKET_OPEN_0930',
          bars: [
            makeBar(
              '510300.SH',
              { open: 4.7, high: 4.72, low: 4.68, close: 4.71 },
              day4,
            ),
          ],
        }),
      ]);

      expect(runResult.fills).toHaveLength(2);
      const buyFill = runResult.fills[0];
      const sellFill = runResult.fills[1];

      const expectedBuyPriceLi = applySlippageLi(
        yuanToLi(4.5),
        ORDER_SIDES.BUY,
        0.001,
      );
      const expectedQty = recomputeNextBarOpenBuyQuantity({
        cashLi: 1_000_000_000n,
        fillPriceLi: expectedBuyPriceLi,
        requestedQuantity: 237_500,
        cashAllocationRatio: 0.95,
        lotSize: 100,
        securityCode: '510300.SH',
        feeEnabled: true,
      });

      expect(buyFill.side).toBe('BUY');
      expect(buyFill.shares).toBe(expectedQty);
      expect(buyFill.priceLi).toBe(expectedBuyPriceLi);
      expect(buyFill.effectiveTime.getTime()).toBe(day2.getTime());

      expect(sellFill.side).toBe('SELL');
      expect(sellFill.shares).toBe(expectedQty);
      expect(sellFill.priceLi).toBe(
        applySlippageLi(yuanToLi(4.7), ORDER_SIDES.SELL, 0.001),
      );
      expect(sellFill.effectiveTime.getTime()).toBe(day4.getTime());

      // Daily Li NAV series covers all 4 trading days with strict bigint conservation
      expect(runResult.dailyNav.map((p) => p.tradingDay)).toEqual([
        '2026-06-01',
        '2026-06-02',
        '2026-06-03',
        '2026-06-04',
      ]);
      for (const point of runResult.dailyNav) {
        expect(point.cashLi + point.marketValueLi).toBe(point.totalEquityLi);
      }
      expect(runResult.dailyNav[3].marketValueLi).toBe(0n);
      expect(runResult.dailyNav[3].totalEquityLi).toBeGreaterThan(
        1_000_000_000n,
      );
    });

    it('defers 15:00 BAR_CLOSE_5M pending batch past same-day MARKET_CLOSE_1500 to next trading day 09:35 BAR_CLOSE_5M', async () => {
      const day1Open5m = new Date('2026-06-01T01:35:00.000Z'); // 09:35+08
      const day1Close1d = new Date('2026-05-31T16:00:00.000Z'); // 2026-06-01 00:00+08
      const day2Close5m1500 = new Date('2026-06-02T07:00:00.000Z'); // 2026-06-02 15:00+08
      const day2Close1d = new Date('2026-06-01T16:00:00.000Z'); // 2026-06-02 00:00+08
      const day3Open5m0935 = new Date('2026-06-03T01:35:00.000Z'); // 2026-06-03 09:35+08

      const ledger = new PortfolioLedger({
        cashPoolMode: 'ISOLATED',
        initialCashByStrategyLi: { 'dual-core': 1_000_000_000n },
      });
      ledger.recordBuyFill({
        strategyId: 'dual-core',
        securityCode: '000001.SH',
        shares: 200,
        priceLi: 3_000_000n,
        effectiveTime: day1Open5m,
        entryAnchors: anchor(3_000_000n),
        feesLi: 0n,
      });
      ledger.settleDayClose(day1Close1d);

      const exitAt1500: PositionExitPlugin = {
        id: 'exit.1500',
        evaluateExit: ({ slice, position }) => {
          if (
            slice.tickKind === 'BAR_CLOSE_5M' &&
            slice.effectiveTime.getTime() === day2Close5m1500.getTime()
          ) {
            return {
              overrideIntent: {
                strategyId: position.strategyId,
                securityCode: position.securityCode,
                effectiveTime: slice.effectiveTime,
                source: 'RISK_EXIT',
                mode: 'EVENT',
                targetWeight: 0,
                reason: '5m_1500_exit',
              },
            };
          }
          return {};
        },
      };

      const engine = new PortfolioEngine({
        ledger,
        executionMode: 'next_bar_open',
        rebalancer: new AllInSingleAssetSizer({
          bufferRatio: 1.0,
          lotSize: 1,
          allowFractionalShares: true,
        }),
        broker: new MultiAssetBroker({
          executionMode: 'next_bar_open',
          feeEnabled: false,
          lotSize: 1,
          allowFractionalShares: true,
        }),
        strategies: [
          {
            strategyId: 'dual-core',
            schedule: {
              strategyId: 'dual-core',
              decisionTicks: ['MARKET_CLOSE_1500'],
              exitTicks: ['BAR_CLOSE_5M', 'MARKET_CLOSE_1500'],
            },
            optimizer: new PassThroughEventOptimizer(),
            exitPlugins: [exitAt1500],
            exitLockoutRule: { kind: 'SAME_DAY_ONLY', reason: 'exit' },
          },
        ],
      });

      // Day 2 15:00 5m queues SELL
      const step5m = await engine.step(
        makeSlice({
          effectiveTime: day2Close5m1500,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              '000001.SH',
              { open: 3010, high: 3012, low: 2990, close: 2995 },
              day2Close5m1500,
              { period: 5 },
            ),
          ],
        }),
      );
      expect(step5m.sellFills).toHaveLength(0);

      // Day 2 MARKET_CLOSE_1500 (open = 3050 from 09:30) MUST NOT fill Day 2 15:00's exit!
      const step1d = await engine.step(
        makeSlice({
          effectiveTime: day2Close1d,
          tickKind: 'MARKET_CLOSE_1500',
          bars: [
            makeBar(
              '000001.SH',
              { open: 3050, high: 3060, low: 2990, close: 2995 },
              day2Close1d,
              { period: 1440 },
            ),
          ],
        }),
      );
      expect(step1d.sellFills).toHaveLength(0);

      // Day 3 09:35 5m fills the SELL at open = 2980
      const stepNextOpen = await engine.step(
        makeSlice({
          effectiveTime: day3Open5m0935,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              '000001.SH',
              { open: 2980, high: 2990, low: 2975, close: 2985 },
              day3Open5m0935,
              { period: 5 },
            ),
          ],
        }),
      );
      expect(stepNextOpen.sellFills).toHaveLength(1);
      expect(stepNextOpen.sellFills[0].priceLi).toBe(2_980_000n);
      expect(stepNextOpen.sellFills[0].effectiveTime.getTime()).toBe(
        day3Open5m0935.getTime(),
      );
    });

    it('rejects invalid engine construction options fail-closed', () => {
      expect(
        () =>
          new PortfolioEngine({
            strategies: [],
            ledgerOptions: {
              cashPoolMode: 'SHARED_POOL',
              initialCashLi: 1_000_000_000n,
            },
          }),
      ).toThrow(InvalidPortfolioEngineConfigError);

      expect(
        () =>
          new PortfolioEngine({
            strategies: [
              {
                strategyId: 's1',
                schedule: {
                  strategyId: 's1',
                  decisionTicks: ['EOD_SENTINEL_1450'],
                  exitTicks: [],
                },
                optimizer: new PassThroughEventOptimizer(),
              },
            ],
          }),
      ).toThrow(InvalidPortfolioEngineConfigError);
    });

    it('forwards t0SecurityCodes from PortfolioEngineOptions to PortfolioLedger for mixed T+0/T+1 intraday round-trips', async () => {
      const t0Code = '513100.SH';
      const t1Code = '510300.SH';
      const bar1Time = new Date('2026-06-01T02:00:00.000Z');
      const bar2Time = new Date('2026-06-01T06:30:00.000Z');

      const engine = new PortfolioEngine({
        ledgerOptions: {
          cashPoolMode: 'SHARED_POOL',
          initialCashLi: 1_000_000_000n,
        },
        t0SecurityCodes: [t0Code],
        rebalancer: new TargetWeightDiffRebalancer({ feeEnabled: false }),
        broker: new MultiAssetBroker({
          feeEnabled: false,
          enforcePriceLimits: false,
        }),
        strategies: [
          {
            strategyId: 's-t0',
            schedule: {
              strategyId: 's-t0',
              decisionTicks: ['BAR_CLOSE_30M', 'EOD_SENTINEL_1430'],
              exitTicks: [],
            },
            crossSectionalPlugin: {
              id: 'plugin.test.t0-roundtrip',
              evaluate({ strategyId, slice }) {
                if (slice.tickKind === 'BAR_CLOSE_30M') {
                  return [
                    {
                      strategyId,
                      securityCode: t0Code,
                      effectiveTime: slice.effectiveTime,
                      source: 'ALPHA',
                      mode: 'WEIGHT',
                      targetWeight: 0.2,
                      entryAnchors: anchor(2000n),
                    },
                    {
                      strategyId,
                      securityCode: t1Code,
                      effectiveTime: slice.effectiveTime,
                      source: 'ALPHA',
                      mode: 'WEIGHT',
                      targetWeight: 0.2,
                      entryAnchors: anchor(4000n),
                    },
                  ];
                }
                return [
                  {
                    strategyId,
                    securityCode: t0Code,
                    effectiveTime: slice.effectiveTime,
                    source: 'ALPHA',
                    mode: 'WEIGHT',
                    targetWeight: 0,
                  },
                  {
                    strategyId,
                    securityCode: t1Code,
                    effectiveTime: slice.effectiveTime,
                    source: 'ALPHA',
                    mode: 'WEIGHT',
                    targetWeight: 0,
                  },
                ];
              },
            },
            optimizer: new PassThroughEventOptimizer(),
          },
        ],
      });

      const stepBuy = await engine.step(
        makeSlice({
          effectiveTime: bar1Time,
          tickKind: 'BAR_CLOSE_30M',
          bars: [
            makeBar(
              t0Code,
              { open: 2.0, high: 2.0, low: 2.0, close: 2.0 },
              bar1Time,
              { period: 30 },
            ),
            makeBar(
              t1Code,
              { open: 4.0, high: 4.0, low: 4.0, close: 4.0 },
              bar1Time,
              { period: 30 },
            ),
          ],
        }),
      );
      expect(stepBuy.buyFills).toHaveLength(2);

      // Same-day exit: T+0 fills immediately, T+1 is rejected with T1_LOCKED_SHARES
      const stepSell = await engine.step(
        makeSlice({
          effectiveTime: bar2Time,
          tickKind: 'EOD_SENTINEL_1430',
          bars: [
            makeBar(
              t0Code,
              { open: 2.1, high: 2.1, low: 2.1, close: 2.1 },
              bar2Time,
              { period: 1440 },
            ),
            makeBar(
              t1Code,
              { open: 4.1, high: 4.1, low: 4.1, close: 4.1 },
              bar2Time,
              { period: 1440 },
            ),
          ],
        }),
      );
      expect(stepSell.sellFills).toHaveLength(1);
      expect(stepSell.sellFills[0].securityCode).toBe(t0Code);
      expect(stepSell.rejections).toHaveLength(1);
      expect(stepSell.rejections[0].securityCode).toBe(t1Code);
      expect(stepSell.rejections[0].reason).toBe('T1_LOCKED_SHARES');
    });

    it('propagates t0SecurityCodes to PriceLevelPositionExitPlugin so T+0 intraday 5m stop-loss exits same day while T+1 stays locked', async () => {
      const t0Code = '518880.SH';
      const t1Code = '510300.SH';
      const openTime = new Date('2026-06-01T02:00:00.000Z'); // 10:00+08
      const entryFillTime = new Date('2026-06-01T02:05:00.000Z'); // 10:05+08
      const stopTime = new Date('2026-06-01T02:10:00.000Z'); // 10:10+08
      const nextFillTime = new Date('2026-06-01T02:15:00.000Z'); // 10:15+08

      const priceLevelExit = new PriceLevelPositionExitPlugin({
        rules: [{ kind: 'stop', lossRatio: 0.03 }],
        executionMode: 'next_bar_open',
        enforceT1: true,
      });

      const engine = new PortfolioEngine({
        ledgerOptions: {
          cashPoolMode: 'SHARED_POOL',
          initialCashLi: 200_000_000n,
        },
        t0SecurityCodes: [t0Code],
        rebalancer: new TargetWeightDiffRebalancer({
          allowFractionalShares: true,
          feeEnabled: false,
        }),
        broker: new MultiAssetBroker({
          executionMode: 'next_bar_open',
          feeEnabled: false,
        }),
        executionMode: 'next_bar_open',
        strategies: [
          {
            strategyId: 's-t0-exit',
            schedule: {
              strategyId: 's-t0-exit',
              decisionTicks: ['BAR_CLOSE_30M'],
              exitTicks: ['BAR_CLOSE_5M'],
            },
            crossSectionalPlugin: {
              id: 'plugin.test.t0-exit-entry',
              evaluate: ({ slice }) => {
                if (slice.effectiveTime.getTime() !== openTime.getTime()) {
                  return [];
                }
                return [
                  {
                    strategyId: 's-t0-exit',
                    securityCode: t0Code,
                    effectiveTime: openTime,
                    source: 'ALPHA',
                    mode: 'EVENT',
                    targetWeight: 0.4,
                    priorityScore: 100,
                    entryAnchors: anchor(5000n, 'plugin.test.t0-exit-entry'),
                  },
                  {
                    strategyId: 's-t0-exit',
                    securityCode: t1Code,
                    effectiveTime: openTime,
                    source: 'ALPHA',
                    mode: 'EVENT',
                    targetWeight: 0.4,
                    priorityScore: 90,
                    entryAnchors: anchor(4000n, 'plugin.test.t0-exit-entry'),
                  },
                ];
              },
            },
            optimizer: new PassThroughEventOptimizer(),
            exitPlugins: [priceLevelExit],
          },
        ],
      });

      // 10:00 30m 发出买单，next_bar_open 挂至 10:05 成交开仓
      await engine.step(
        makeSlice({
          effectiveTime: openTime,
          tickKind: 'BAR_CLOSE_30M',
          bars: [
            makeBar(t0Code, { open: 5, high: 5, low: 5, close: 5 }, openTime, {
              period: 30,
            }),
            makeBar(t1Code, { open: 4, high: 4, low: 4, close: 4 }, openTime, {
              period: 30,
            }),
          ],
        }),
      );

      // 10:05 5m 开盘成交开仓（openedAt = 10:05）
      const stepBuyFill = await engine.step(
        makeSlice({
          effectiveTime: entryFillTime,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              t0Code,
              { open: 5.0, high: 5.0, low: 5.0, close: 5.0 },
              entryFillTime,
              { period: 5 },
            ),
            makeBar(
              t1Code,
              { open: 4.0, high: 4.0, low: 4.0, close: 4.0 },
              entryFillTime,
              { period: 5 },
            ),
          ],
        }),
      );
      expect(stepBuyFill.buyFills).toHaveLength(2);

      // 10:10 5m 同日暴跌 -4% 触发止损：T+0 标的放行出场，T+1 标的受 enforceT1 拦截不出场
      const stepStop = await engine.step(
        makeSlice({
          effectiveTime: stopTime,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              t0Code,
              { open: 5.0, high: 5.0, low: 4.8, close: 4.8 },
              stopTime,
              { period: 5 },
            ),
            makeBar(
              t1Code,
              { open: 4.0, high: 4.0, low: 3.8, close: 3.84 },
              stopTime,
              { period: 5 },
            ),
          ],
        }),
      );
      expect(
        stepStop.finalIntents.some(
          (i) => i.securityCode === t0Code && i.source === 'RISK_EXIT',
        ),
      ).toBe(true);
      expect(
        stepStop.finalIntents.some(
          (i) => i.securityCode === t1Code && i.source === 'RISK_EXIT',
        ),
      ).toBe(false);

      // 10:15 5m 撮合卖出：T+0 标的同日止损成交平仓，T+1 标的依然持有
      const stepFill = await engine.step(
        makeSlice({
          effectiveTime: nextFillTime,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              t0Code,
              { open: 4.79, high: 4.8, low: 4.78, close: 4.79 },
              nextFillTime,
              { period: 5 },
            ),
            makeBar(
              t1Code,
              { open: 3.83, high: 3.85, low: 3.82, close: 3.84 },
              nextFillTime,
              { period: 5 },
            ),
          ],
        }),
      );
      expect(stepFill.sellFills).toHaveLength(1);
      expect(stepFill.sellFills[0].securityCode).toBe(t0Code);
      expect(
        engine.getRejections().filter((r) => r.securityCode === t0Code),
      ).toHaveLength(0);
    });

    it('P0-11: executes mixed-period next_bar_open per slice availability without MISSING_BAR or sawIntradayTickOnCurrentDay deadlock', async () => {
      const day1Close1d = new Date('2026-06-01T07:00:00.000Z'); // 15:00+08
      const day2Open5m = new Date('2026-06-02T01:35:00.000Z'); // 09:35+08
      const day2Close1d = new Date('2026-06-02T07:00:00.000Z'); // 15:00+08
      const day3Open5m = new Date('2026-06-03T01:35:00.000Z'); // 09:35+08
      const day3Close1d = new Date('2026-06-03T07:00:00.000Z'); // 15:00+08

      const dailyCode = '600000.SH';
      const intradayCode = '000001.SZ';

      const dailyPlugin: FactorPlugin = {
        id: 'plugin.daily.mixed',
        name: 'Daily Mixed',
        category: 'TACTICAL',
        description: 'Day1 buy, Day2 sell',
        version: '1.0.0',
        evaluate: async (ctx) => {
          if (ctx.timestamp.getTime() === day1Close1d.getTime()) {
            return {
              action: 'BUY',
              reason: 'day1_buy',
              evidence: { entryAnchors: anchor(10_000n, 'plugin.daily.mixed') },
            };
          }
          if (ctx.timestamp.getTime() === day2Close1d.getTime()) {
            return { action: 'SELL', reason: 'day2_sell' };
          }
          return { action: 'NEUTRAL', reason: 'idle' };
        },
      };

      const noop5mPlugin: FactorPlugin = {
        id: 'plugin.5m.noop',
        name: '5m Noop',
        category: 'TACTICAL',
        description: '5m noop',
        version: '1.0.0',
        evaluate: async () => ({ action: 'NEUTRAL', reason: 'idle' }),
      };

      const engine = new PortfolioEngine({
        ledgerOptions: {
          cashPoolMode: 'ISOLATED',
          initialCashByStrategyLi: {
            'strat-1d': 1_000_000_000n,
            'strat-5m': 1_000_000_000n,
          },
        },
        executionMode: 'next_bar_open',
        rebalancer: new AllInSingleAssetSizer({
          bufferRatio: 0.95,
          lotSize: 100,
        }),
        broker: new MultiAssetBroker({
          executionMode: 'next_bar_open',
          feeEnabled: false,
          lotSize: 100,
        }),
        strategies: [
          {
            strategyId: 'strat-1d',
            schedule: {
              strategyId: 'strat-1d',
              decisionTicks: ['MARKET_CLOSE_1500'],
              exitTicks: ['MARKET_CLOSE_1500'],
            },
            universeCodes: [dailyCode],
            timeSeriesPlugins: [{ plugin: dailyPlugin }],
            optimizer: new PassThroughEventOptimizer({
              pluginPriority: ['plugin.daily.mixed'],
            }),
          },
          {
            strategyId: 'strat-5m',
            schedule: {
              strategyId: 'strat-5m',
              decisionTicks: ['BAR_CLOSE_5M'],
              exitTicks: ['BAR_CLOSE_5M'],
            },
            universeCodes: [intradayCode],
            timeSeriesPlugins: [{ plugin: noop5mPlugin }],
            optimizer: new PassThroughEventOptimizer({
              pluginPriority: ['plugin.5m.noop'],
            }),
          },
        ],
      });

      const res = await engine.run([
        makeSlice({
          effectiveTime: day1Close1d,
          tickKind: 'MARKET_CLOSE_1500',
          bars: [
            makeBar(
              dailyCode,
              { open: 10, high: 10, low: 10, close: 10 },
              day1Close1d,
            ),
          ],
        }),
        // Day 2 09:35 5m: ONLY intradayCode has a bar -> MUST NOT reject dailyCode buy with MISSING_BAR
        makeSlice({
          effectiveTime: day2Open5m,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              intradayCode,
              { open: 20, high: 20, low: 20, close: 20 },
              day2Open5m,
              { period: 5 },
            ),
          ],
        }),
        // Day 2 15:00 1440: dailyCode BUY executes AND dailyCode SELL queues for Day 3
        makeSlice({
          effectiveTime: day2Close1d,
          tickKind: 'MARKET_CLOSE_1500',
          bars: [
            makeBar(
              dailyCode,
              { open: 10.2, high: 10.4, low: 10.1, close: 10.3 },
              day2Close1d,
            ),
          ],
        }),
        // Day 3 09:35 5m: ONLY intradayCode has a bar -> dailyCode SELL waits without deadlock
        makeSlice({
          effectiveTime: day3Open5m,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              intradayCode,
              { open: 20.1, high: 20.2, low: 20.0, close: 20.1 },
              day3Open5m,
              { period: 5 },
            ),
          ],
        }),
        // Day 3 15:00 1440: dailyCode SELL MUST fill at Day 3 open (not deadlocked by intradayCode)
        makeSlice({
          effectiveTime: day3Close1d,
          tickKind: 'MARKET_CLOSE_1500',
          bars: [
            makeBar(
              dailyCode,
              { open: 10.6, high: 10.7, low: 10.5, close: 10.6 },
              day3Close1d,
            ),
          ],
        }),
      ]);

      expect(res.rejections).toHaveLength(0);
      expect(res.fills).toHaveLength(2);
      expect(res.fills[0].side).toBe('BUY');
      expect(res.fills[0].securityCode).toBe(dailyCode);
      expect(res.fills[1].side).toBe('SELL');
      expect(res.fills[1].securityCode).toBe(dailyCode);
      expect(res.fills[1].shares).toBe(res.fills[0].shares);
    });

    it('routes missing-bar pending SELL for subscribed 5m strategy into deferredSells while keeping unsubscribed daily BUY in remaining', async () => {
      const day1Open5m = new Date('2026-06-01T01:35:00.000Z'); // 09:35+08
      const day1Close1d = new Date('2026-06-01T07:00:00.000Z'); // 15:00+08
      const day2Sell5m = new Date('2026-06-02T01:35:00.000Z'); // 09:35+08
      const day2Missing5m = new Date('2026-06-02T01:40:00.000Z'); // 09:40+08
      const day2Close1d = new Date('2026-06-02T07:00:00.000Z'); // 15:00+08
      const day3Resume5m = new Date('2026-06-03T01:35:00.000Z'); // 09:35+08

      const code5m = '600000.SH';
      const activePeer5m = '000002.SZ';
      const dailyCode = '000001.SZ';

      const plugin5m: FactorPlugin = {
        id: 'plugin.5m.susp',
        name: '5m Susp',
        category: 'TACTICAL',
        description: 'Day1 buy, Day2 09:35 sell',
        version: '1.0.0',
        evaluate: async (ctx) => {
          if (ctx.timestamp.getTime() === day1Open5m.getTime()) {
            return {
              action: 'BUY',
              reason: 'buy_5m',
              evidence: { entryAnchors: anchor(10_000n, 'plugin.5m.susp') },
            };
          }
          if (ctx.timestamp.getTime() === day2Sell5m.getTime()) {
            return { action: 'SELL', reason: 'sell_5m' };
          }
          return { action: 'NEUTRAL', reason: 'idle' };
        },
      };

      const plugin1d: FactorPlugin = {
        id: 'plugin.1d.hold',
        name: '1d Hold',
        category: 'TACTICAL',
        description: 'Day1 close buy',
        version: '1.0.0',
        evaluate: async (ctx) => {
          if (ctx.timestamp.getTime() === day1Close1d.getTime()) {
            return {
              action: 'BUY',
              reason: 'buy_1d',
              evidence: { entryAnchors: anchor(20_000n, 'plugin.1d.hold') },
            };
          }
          return { action: 'NEUTRAL', reason: 'idle' };
        },
      };

      const engine = new PortfolioEngine({
        ledgerOptions: {
          cashPoolMode: 'ISOLATED',
          initialCashByStrategyLi: {
            'strat-5m': 1_000_000_000n,
            'strat-1d': 1_000_000_000n,
          },
        },
        executionMode: 'next_bar_open',
        rebalancer: new AllInSingleAssetSizer({
          bufferRatio: 0.95,
          lotSize: 100,
        }),
        broker: new MultiAssetBroker({
          executionMode: 'next_bar_open',
          feeEnabled: false,
          lotSize: 100,
        }),
        strategies: [
          {
            strategyId: 'strat-5m',
            arbiterRule: { maxBudgetRatio: 0.5 },
            schedule: {
              strategyId: 'strat-5m',
              decisionTicks: ['BAR_CLOSE_5M'],
              exitTicks: ['BAR_CLOSE_5M'],
            },
            universeCodes: [code5m],
            timeSeriesPlugins: [{ plugin: plugin5m }],
            optimizer: new PassThroughEventOptimizer({
              pluginPriority: ['plugin.5m.susp'],
            }),
          },
          {
            strategyId: 'strat-1d',
            arbiterRule: { maxBudgetRatio: 0.5 },
            schedule: {
              strategyId: 'strat-1d',
              decisionTicks: ['MARKET_CLOSE_1500'],
              exitTicks: ['MARKET_CLOSE_1500'],
            },
            universeCodes: [dailyCode],
            timeSeriesPlugins: [{ plugin: plugin1d }],
            optimizer: new PassThroughEventOptimizer({
              pluginPriority: ['plugin.1d.hold'],
            }),
          },
        ],
      });

      // Day 1 09:35 5m -> strat-5m emits BUY; Day 1 09:40 5m -> fills 5m BUY;
      // Day 1 15:00 1440 -> strat-1d emits BUY (queued for next MARKET_CLOSE_1500).
      await engine.step(
        makeSlice({
          effectiveTime: day1Open5m,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              code5m,
              { open: 10, high: 10, low: 10, close: 10 },
              day1Open5m,
              { period: 5 },
            ),
          ],
        }),
      );
      await engine.step(
        makeSlice({
          effectiveTime: new Date('2026-06-01T01:40:00.000Z'),
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              code5m,
              { open: 10, high: 10, low: 10, close: 10 },
              new Date('2026-06-01T01:40:00.000Z'),
              { period: 5 },
            ),
          ],
        }),
      );
      await engine.step(
        makeSlice({
          effectiveTime: day1Close1d,
          tickKind: 'MARKET_CLOSE_1500',
          bars: [
            makeBar(
              dailyCode,
              { open: 20, high: 20, low: 20, close: 20 },
              day1Close1d,
            ),
          ],
        }),
      );

      // Day 2 09:35 5m -> strat-5m emits SELL; strat-1d pending BUY still waits in remaining
      const sellTriggerStep = await engine.step(
        makeSlice({
          effectiveTime: day2Sell5m,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              code5m,
              { open: 9.5, high: 9.5, low: 9.4, close: 9.4 },
              day2Sell5m,
              { period: 5 },
            ),
          ],
        }),
      );
      expect(sellTriggerStep.rejections).toHaveLength(0);

      // Day 2 09:40 5m -> code5m is suspended (no bar); only unrelated 5m peer arrives.
      // 5m SELL MUST enter broker -> deferredSells (MISSING_BAR); daily BUY MUST stay remaining!
      const missingStep = await engine.step(
        makeSlice({
          effectiveTime: day2Missing5m,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              activePeer5m,
              { open: 5, high: 5, low: 5, close: 5 },
              day2Missing5m,
              { period: 5 },
            ),
          ],
        }),
      );
      expect(missingStep.deferredSells).toHaveLength(1);
      expect(missingStep.deferredSells[0].order.securityCode).toBe(code5m);
      expect(missingStep.deferredSells[0].reason).toBe('MISSING_BAR');
      expect(missingStep.rejections).toHaveLength(0);

      // Day 2 15:00 1440 -> daily BUY still fills (not killed during 5m slices)
      const day2CloseStep = await engine.step(
        makeSlice({
          effectiveTime: day2Close1d,
          tickKind: 'MARKET_CLOSE_1500',
          bars: [
            makeBar(
              dailyCode,
              { open: 20.5, high: 20.5, low: 20.5, close: 20.5 },
              day2Close1d,
            ),
          ],
        }),
      );
      expect(day2CloseStep.buyFills).toHaveLength(1);
      expect(day2CloseStep.buyFills[0].securityCode).toBe(dailyCode);
      expect(day2CloseStep.rejections).toHaveLength(0);

      // Day 3 09:35 5m -> code5m resumes; deferred SELL auto-fills
      const resumeStep = await engine.step(
        makeSlice({
          effectiveTime: day3Resume5m,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              code5m,
              { open: 9.2, high: 9.3, low: 9.2, close: 9.3 },
              day3Resume5m,
              { period: 5 },
            ),
          ],
        }),
      );
      expect(resumeStep.sellFills).toHaveLength(1);
      expect(resumeStep.sellFills[0].securityCode).toBe(code5m);
      expect(resumeStep.deferredSells).toHaveLength(0);
    });

    it('P0-12: supersedes pending presized BUY on SELL override (no ghost buy) and deduplicates repeated BUY intents', async () => {
      const day1Close5m = new Date('2026-06-01T07:00:00.000Z'); // 15:00+08
      const day1Close1d = new Date('2026-06-01T07:00:00.000Z'); // same-day 15:00
      const day2Open5m = new Date('2026-06-02T01:35:00.000Z'); // 09:35+08
      const code = '600000.SH';

      // Case A: 5m queues AllInSingleAssetSizer BUY, then same-day MARKET_CLOSE_1500 overrides with SELL -> zero ghost buy
      const buy5mSell1d = new PortfolioEngine({
        ledger: (() => {
          const l = new PortfolioLedger({
            cashPoolMode: 'ISOLATED',
            initialCashByStrategyLi: { s1: 1_000_000_000n },
          });
          l.recordBuyFill({
            strategyId: 's1',
            securityCode: code,
            shares: 1000,
            priceLi: 10_000n,
            effectiveTime: new Date('2026-05-29T01:35:00.000Z'),
            entryAnchors: anchor(10_000n),
            feesLi: 0n,
          });
          l.settleDayClose(new Date('2026-05-29T07:00:00.000Z'));
          return l;
        })(),
        executionMode: 'next_bar_open',
        rebalancer: new AllInSingleAssetSizer({
          bufferRatio: 0.95,
          lotSize: 100,
          allowPyramiding: true,
        }),
        broker: new MultiAssetBroker({
          executionMode: 'next_bar_open',
          feeEnabled: false,
          lotSize: 100,
        }),
        strategies: [
          {
            strategyId: 's1',
            schedule: {
              strategyId: 's1',
              decisionTicks: ['BAR_CLOSE_5M', 'MARKET_CLOSE_1500'],
              exitTicks: [],
            },
            timeSeriesPlugins: [
              {
                plugin: {
                  id: 'plugin.override',
                  name: 'Override',
                  category: 'TACTICAL',
                  description: '5m buy then 1d sell',
                  version: '1.0.0',
                  evaluate: async (ctx) => {
                    if (
                      ctx.period === 5 &&
                      ctx.timestamp.getTime() === day1Close5m.getTime()
                    ) {
                      return {
                        action: 'BUY',
                        reason: 'intraday_buy',
                        evidence: {
                          entryAnchors: anchor(10_000n, 'plugin.override'),
                        },
                      };
                    }
                    if (ctx.period === 1440) {
                      return { action: 'SELL', reason: 'eod_sell_override' };
                    }
                    return { action: 'NEUTRAL', reason: 'idle' };
                  },
                },
              },
            ],
            optimizer: new PassThroughEventOptimizer({
              pluginPriority: ['plugin.override'],
            }),
          },
        ],
      });

      const resA = await buy5mSell1d.run([
        makeSlice({
          effectiveTime: day1Close5m,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              code,
              { open: 10, high: 10, low: 10, close: 10 },
              day1Close5m,
              { period: 5 },
            ),
          ],
        }),
        makeSlice({
          effectiveTime: day1Close1d,
          tickKind: 'MARKET_CLOSE_1500',
          bars: [
            makeBar(
              code,
              { open: 10, high: 10, low: 10, close: 10 },
              day1Close1d,
              { period: 1440 },
            ),
          ],
        }),
        makeSlice({
          effectiveTime: day2Open5m,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              code,
              { open: 10, high: 10, low: 10, close: 10 },
              day2Open5m,
              { period: 5 },
            ),
          ],
        }),
      ]);

      expect(resA.fills).toHaveLength(1);
      expect(resA.fills[0].side).toBe('SELL');
      expect(resA.fills[0].shares).toBe(1000);

      // Case B: consecutive BUY intents in same pending batch -> only 1 BUY executes
      const doubleBuyEngine = new PortfolioEngine({
        ledgerOptions: {
          cashPoolMode: 'ISOLATED',
          initialCashByStrategyLi: { s1: 1_000_000_000n },
        },
        executionMode: 'next_bar_open',
        rebalancer: new AllInSingleAssetSizer({
          bufferRatio: 0.95,
          lotSize: 100,
        }),
        broker: new MultiAssetBroker({
          executionMode: 'next_bar_open',
          feeEnabled: false,
          lotSize: 100,
        }),
        strategies: [
          {
            strategyId: 's1',
            schedule: {
              strategyId: 's1',
              decisionTicks: ['BAR_CLOSE_5M', 'MARKET_CLOSE_1500'],
              exitTicks: [],
            },
            timeSeriesPlugins: [
              {
                plugin: {
                  id: 'plugin.double-buy',
                  name: 'DoubleBuy',
                  category: 'TACTICAL',
                  description: '5m buy then 1d buy',
                  version: '1.0.0',
                  evaluate: async (ctx) => {
                    if (ctx.timestamp.getTime() === day1Close5m.getTime()) {
                      return {
                        action: 'BUY',
                        reason: 'buy_signal',
                        evidence: {
                          entryAnchors: anchor(10_000n, 'plugin.double-buy'),
                        },
                      };
                    }
                    return { action: 'NEUTRAL', reason: 'idle' };
                  },
                },
              },
            ],
            optimizer: new PassThroughEventOptimizer({
              pluginPriority: ['plugin.double-buy'],
            }),
          },
        ],
      });

      const resB = await doubleBuyEngine.run([
        makeSlice({
          effectiveTime: day1Close5m,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              code,
              { open: 10, high: 10, low: 10, close: 10 },
              day1Close5m,
              { period: 5 },
            ),
          ],
        }),
        makeSlice({
          effectiveTime: day1Close1d,
          tickKind: 'MARKET_CLOSE_1500',
          bars: [
            makeBar(
              code,
              { open: 10, high: 10, low: 10, close: 10 },
              day1Close1d,
              { period: 1440 },
            ),
          ],
        }),
        makeSlice({
          effectiveTime: day2Open5m,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              code,
              { open: 10, high: 10, low: 10, close: 10 },
              day2Open5m,
              { period: 5 },
            ),
          ],
        }),
      ]);

      expect(resB.fills).toHaveLength(1);
      expect(resB.fills[0].side).toBe('BUY');
    });

    it('P0-14: next_bar_open EOD liquidation sells full old+new shares (1500) on next open without T+1 zombie shares, while same_bar_close preserves T+1', async () => {
      const day1Close = new Date('2026-06-01T07:00:00.000Z');
      const day2Open = new Date('2026-06-02T01:35:00.000Z');
      const day2Close = new Date('2026-06-02T07:00:00.000Z');
      const day3Open = new Date('2026-06-03T01:35:00.000Z');
      const code = '600000.SH';

      const buildLedgerWith500OldPlus1000Today = () => {
        const l = new PortfolioLedger({
          cashPoolMode: 'ISOLATED',
          initialCashByStrategyLi: { s1: 1_000_000_000n },
        });
        l.recordBuyFill({
          strategyId: 's1',
          securityCode: code,
          shares: 500,
          priceLi: 10_000n,
          effectiveTime: day1Close,
          entryAnchors: anchor(10_000n),
          feesLi: 0n,
        });
        l.settleDayClose(day1Close);
        // Day 2 morning add-on 1000 shares (T+1 frozen during Day 2)
        l.recordBuyFill({
          strategyId: 's1',
          securityCode: code,
          shares: 1000,
          priceLi: 10_000n,
          effectiveTime: day2Open,
          entryAnchors: anchor(10_000n),
          feesLi: 0n,
        });
        return l;
      };

      const makeEodExitPlugin = (): FactorPlugin => ({
        id: 'plugin.eod-exit',
        name: 'EOD Exit',
        category: 'TACTICAL',
        description: 'Exit at day2 close',
        version: '1.0.0',
        evaluate: async (ctx) => {
          if (ctx.timestamp.getTime() === day2Close.getTime()) {
            return { action: 'SELL', reason: 'eod_exit' };
          }
          return { action: 'NEUTRAL', reason: 'idle' };
        },
      });

      const nextBarEngine = new PortfolioEngine({
        ledger: buildLedgerWith500OldPlus1000Today(),
        executionMode: 'next_bar_open',
        rebalancer: new TargetWeightDiffRebalancer({ feeEnabled: false }),
        broker: new MultiAssetBroker({
          executionMode: 'next_bar_open',
          feeEnabled: false,
          lotSize: 100,
        }),
        strategies: [
          {
            strategyId: 's1',
            schedule: {
              strategyId: 's1',
              decisionTicks: ['MARKET_CLOSE_1500'],
              exitTicks: [],
            },
            timeSeriesPlugins: [{ plugin: makeEodExitPlugin() }],
            optimizer: new PassThroughEventOptimizer({
              pluginPriority: ['plugin.eod-exit'],
            }),
          },
        ],
      });

      const nextBarRes = await nextBarEngine.run([
        makeSlice({
          effectiveTime: day2Close,
          tickKind: 'MARKET_CLOSE_1500',
          bars: [
            makeBar(
              code,
              { open: 10, high: 10, low: 10, close: 10 },
              day2Close,
            ),
          ],
        }),
        makeSlice({
          effectiveTime: day3Open,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              code,
              { open: 10, high: 10, low: 10, close: 10 },
              day3Open,
              { period: 5 },
            ),
          ],
        }),
      ]);

      expect(nextBarRes.fills).toHaveLength(1);
      expect(nextBarRes.fills[0].side).toBe('SELL');
      expect(nextBarRes.fills[0].shares).toBe(1500);
      expect(nextBarEngine.ledger.hasOpenPositions()).toBe(false);

      // same_bar_close MUST still strictly enforce T+1 on Day 2 15:00 (only 500 old shares sellable!)
      const sameBarEngine = new PortfolioEngine({
        ledger: buildLedgerWith500OldPlus1000Today(),
        executionMode: 'same_bar_close',
        rebalancer: new TargetWeightDiffRebalancer({ feeEnabled: false }),
        broker: new MultiAssetBroker({
          executionMode: 'same_bar_close',
          feeEnabled: false,
          lotSize: 100,
        }),
        strategies: [
          {
            strategyId: 's1',
            schedule: {
              strategyId: 's1',
              decisionTicks: ['MARKET_CLOSE_1500'],
              exitTicks: [],
            },
            timeSeriesPlugins: [{ plugin: makeEodExitPlugin() }],
            optimizer: new PassThroughEventOptimizer({
              pluginPriority: ['plugin.eod-exit'],
            }),
          },
        ],
      });

      const sameBarStep = await sameBarEngine.step(
        makeSlice({
          effectiveTime: day2Close,
          tickKind: 'MARKET_CLOSE_1500',
          bars: [
            makeBar(
              code,
              { open: 10, high: 10, low: 10, close: 10 },
              day2Close,
            ),
          ],
        }),
      );
      expect(sameBarStep.sellFills).toHaveLength(1);
      expect(sameBarStep.sellFills[0].shares).toBe(500);
    });

    it('sizes next_bar_open PRO_RATA_SCALE buy orders using bar.open on bearish high-open 5m bar to prevent INSUFFICIENT_CASH rejection', async () => {
      const code = '510300.SH';
      const initialCashLi = 800_000_000n; // 800,000 yuan
      const feeConfig = {
        commissionRate: 0.0001,
        minCommissionLi: 0n,
        transferFeeRate: 0,
      };
      const slippageRatio = 0.0005;

      const day1Close = new Date('2026-11-27T15:00:00+08:00');
      const day2First5m = new Date('2026-11-30T09:35:00+08:00');

      const entryPlugin: FactorPlugin = {
        id: 'plugin.test.high-open-entry',
        name: 'High Open Entry',
        category: 'TACTICAL',
        description: 'Trigger entry on day1 close',
        version: '1.0.0',
        evaluate: async (ctx) => {
          if (ctx.timestamp.getTime() === day1Close.getTime()) {
            return {
              action: 'BUY',
              reason: 'trigger_entry',
            };
          }
          return {
            action: 'NEUTRAL',
            reason: 'idle',
          };
        },
      };

      const engine = new PortfolioEngine({
        executionMode: 'next_bar_open',
        ledgerOptions: {
          cashPoolMode: 'SHARED_POOL',
          initialCashLi,
          strategyIds: ['s1'],
        },
        arbiter: new PriorityStrategyBudgetArbiter({
          preemptionMode: 'PREEMPT_LIQUIDATE',
          rules: [
            {
              strategyId: 's1',
              priority: 100,
              maxBudgetRatio: 1.0,
            },
          ],
        }),
        brokerOptions: {
          executionMode: 'next_bar_open',
          slippageRatio,
          minSlippageLi: 1n,
          lotSize: 100,
          feeEnabled: true,
          feeConfig,
        },
        strategies: [
          {
            strategyId: 's1',
            schedule: {
              strategyId: 's1',
              decisionTicks: ['MARKET_CLOSE_1500'],
              exitTicks: ['BAR_CLOSE_5M'],
            },
            universeCodes: [code],
            timeSeriesPlugins: [{ plugin: entryPlugin }],
            optimizer: new PassThroughEventOptimizer({
              pluginPriority: ['plugin.test.high-open-entry'],
            }),
            rebalancer: new PriorityCappedAllocator({
              cashShortfallPolicy: 'PRO_RATA_SCALE',
              lotSize: 100,
              allowFractionalShares: false,
              cashBufferRatio: 1.0,
              slippageRatio,
              feeEnabled: true,
              feeConfig,
              allowPyramiding: false,
            }),
          },
        ],
      });

      const step1 = await engine.step(
        makeSlice({
          effectiveTime: day1Close,
          tickKind: 'MARKET_CLOSE_1500',
          bars: [
            makeBar(
              code,
              { open: 4.12, high: 4.14, low: 4.11, close: 4.13 },
              day1Close,
            ),
          ],
        }),
      );
      expect(step1.fills).toHaveLength(0);
      expect(engine.hasPendingNextBarBatch()).toBe(true);

      // Next trading day 09:35 5m bearish bar: open (4.145) > close (4.136).
      // Previously, sizing with bar.close (4.136) produced 193,300 shares, whose open-price
      // cost at 4.145 + 0.05% slippage exceeded 800,000 yuan and triggered INSUFFICIENT_CASH.
      const closeSizedFillPriceLi = applySlippageLi(
        yuanToLi(4.136),
        ORDER_SIDES.BUY,
        slippageRatio,
      );
      const openSizedFillPriceLi = applySlippageLi(
        yuanToLi(4.145),
        ORDER_SIDES.BUY,
        slippageRatio,
      );
      const closeSizedShares =
        Math.floor(Number(initialCashLi / closeSizedFillPriceLi) / 100) * 100;
      expect(openSizedFillPriceLi * BigInt(closeSizedShares)).toBeGreaterThan(
        initialCashLi,
      );

      const step2 = await engine.step(
        makeSlice({
          effectiveTime: day2First5m,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              code,
              { open: 4.145, high: 4.146, low: 4.135, close: 4.136 },
              day2First5m,
              { period: 5 },
            ),
          ],
        }),
      );

      expect(step2.rejections).toHaveLength(0);
      expect(step2.buyFills).toHaveLength(1);
      expect(step2.buyFills[0].securityCode).toBe(code);
      expect(step2.buyFills[0].priceLi).toBe(openSizedFillPriceLi);
      expect(step2.buyFills[0].shares).toBeLessThan(closeSizedShares);
      expect(step2.buyFills[0].shares).toBeGreaterThan(190_000);
      expect(
        step2.overnightSettlementOrderIds?.has(step2.buyFills[0].orderId),
      ).toBe(true);
    });

    it('S3-06: propagates lotSizeBySecurity for 000001.SH=1 and marks overnight vs same-day settlement orderIds', async () => {
      const codeIdx = '000001.SH';
      const initialCashLi = 1_000_000_000n;
      const day1Close = new Date('2026-12-14T15:00:00.000+08:00');
      const day2Open5m = new Date('2026-12-15T09:35:00.000+08:00');
      const day2Mid5m = new Date('2026-12-15T10:15:00.000+08:00');
      const day2Next5m = new Date('2026-12-15T10:20:00.000+08:00');

      let emittedEntry = false;
      const engine = new PortfolioEngine({
        executionMode: 'next_bar_open',
        t0SecurityCodes: [codeIdx],
        lotSizeBySecurity: { [codeIdx]: 1 },
        ledgerOptions: {
          cashPoolMode: 'SHARED_POOL',
          initialCashLi,
          strategyIds: ['offense'],
        },
        arbiter: new PriorityStrategyBudgetArbiter({
          preemptionMode: 'PREEMPT_LIQUIDATE',
          rules: [
            { strategyId: 'offense', priority: 100, maxBudgetRatio: 0.95 },
          ],
        }),
        brokerOptions: {
          executionMode: 'next_bar_open',
          slippageRatio: 0,
          lotSize: 100,
          feeEnabled: false,
          enforcePriceLimits: false,
        },
        rebalancer: new AllInSingleAssetSizer({
          bufferRatio: 0.95,
          lotSize: 100,
        }),
        strategies: [
          {
            strategyId: 'offense',
            schedule: {
              strategyId: 'offense',
              decisionTicks: ['MARKET_CLOSE_1500'],
              exitTicks: ['BAR_CLOSE_5M'],
            },
            universeCodes: [codeIdx],
            timeSeriesPlugins: [
              {
                plugin: {
                  id: 'plugin.b1.entry',
                  name: 'B1 Entry',
                  category: 'TECHNICAL',
                  version: '1.0.0',
                  description: 'B1 odd-lot entry test',
                  evaluate: async () => {
                    if (emittedEntry) {
                      return { action: 'NEUTRAL', reason: 'done' };
                    }
                    emittedEntry = true;
                    return { action: 'BUY', reason: 'b1_entry_signal' };
                  },
                },
              },
            ],
            optimizer: new PassThroughEventOptimizer({
              pluginPriority: ['plugin.b1.entry'],
            }),
            exitPlugins: [
              {
                id: 'plugin.intraday.cut',
                evaluateExit: ({ slice, position }) => {
                  if (
                    slice.effectiveTime.getTime() === day2Mid5m.getTime() &&
                    position.logicalShares > 0
                  ) {
                    return {
                      overrideIntent: {
                        strategyId: position.strategyId,
                        securityCode: position.securityCode,
                        effectiveTime: slice.effectiveTime,
                        source: 'RISK_EXIT',
                        mode: 'EVENT',
                        targetWeight: 0,
                        urgentRiskCut: true,
                        reason: 'L0_5M_HARD_STOP',
                      },
                    };
                  }
                  return {};
                },
              },
            ],
          },
        ],
      });

      const stepClose = await engine.step(
        makeSlice({
          effectiveTime: day1Close,
          tickKind: 'MARKET_CLOSE_1500',
          bars: [
            makeBar(
              codeIdx,
              { open: 3580, high: 3610, low: 3570, close: 3600 },
              day1Close,
            ),
          ],
        }),
      );
      expect(stepClose.fills).toHaveLength(0);
      expect(engine.hasPendingNextBarBatch()).toBe(true);

      const stepOpen5m = await engine.step(
        makeSlice({
          effectiveTime: day2Open5m,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              codeIdx,
              { open: 3600, high: 3605, low: 3595, close: 3602 },
              day2Open5m,
              { period: 5 },
            ),
          ],
        }),
      );
      expect(stepOpen5m.rejections).toHaveLength(0);
      expect(stepOpen5m.buyFills).toHaveLength(1);
      // floor(950,000 / 3,600) = 263 (odd lot under lotSize=1)
      expect(stepOpen5m.buyFills[0].shares).toBe(263);
      expect(
        stepOpen5m.overnightSettlementOrderIds?.has(
          stepOpen5m.buyFills[0].orderId,
        ),
      ).toBe(true);

      const stepStopTrig = await engine.step(
        makeSlice({
          effectiveTime: day2Mid5m,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              codeIdx,
              { open: 3590, high: 3592, low: 3540, close: 3545 },
              day2Mid5m,
              { period: 5 },
            ),
          ],
        }),
      );
      expect(stepStopTrig.finalIntents).toHaveLength(1);
      expect(stepStopTrig.finalIntents[0].urgentRiskCut).toBe(true);

      const stepStopFill = await engine.step(
        makeSlice({
          effectiveTime: day2Next5m,
          tickKind: 'BAR_CLOSE_5M',
          bars: [
            makeBar(
              codeIdx,
              { open: 3542, high: 3545, low: 3530, close: 3535 },
              day2Next5m,
              { period: 5 },
            ),
          ],
        }),
      );
      expect(stepStopFill.sellFills).toHaveLength(1);
      expect(stepStopFill.sellFills[0].shares).toBe(263);
      // Same-day intraday stop fill is NOT marked overnightSettlementOrderIds
      expect(stepStopFill.overnightSettlementOrderIds).toBeUndefined();
    });
  });
});
