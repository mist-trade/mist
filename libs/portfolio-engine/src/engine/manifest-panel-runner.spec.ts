import type { StrategyBar } from '@app/market-data';
import {
  availabilityKey,
  InMemoryFactorPluginRegistry,
  type DecisionFlowNode,
  type FactorPlugin,
  yuanToLi,
} from '@app/strategy';
import {
  createEntryAnchorEnvelope,
  DecisionFlowAlphaPlugin,
  PassThroughEventOptimizer,
  RealtimePortfolioRuntime,
  runPortfolioManifestBacktest,
  seriesLookupKey,
  type CrossSectionalPlugin,
  type RealtimeBarEvent,
  type RegisteredStrategyConfig,
  type TargetIntent,
} from '@app/portfolio-engine';

function makeBar(
  securityCode: string,
  period: number,
  timestampIso: string,
  open: number,
  high: number,
  low: number,
  close: number,
): StrategyBar {
  return {
    securityCode,
    source: 'qmt',
    period,
    timestamp: new Date(timestampIso),
    open,
    high,
    low,
    close,
    volume: '100000',
    amount: String(Math.round(close * 100000)),
    type: 'complete',
  };
}

function toBarEvent(bar: StrategyBar): RealtimeBarEvent {
  return {
    securityCode: bar.securityCode,
    period: bar.period,
    bar,
    barTimestampMs: bar.timestamp.getTime(),
    effectiveMs: availabilityKey({
      period: bar.period,
      timestamp: bar.timestamp,
    }).getTime(),
    status: 'closed',
  };
}

describe('runPortfolioManifestBacktest', () => {
  it('is 0-cent equivalent to RealtimePortfolioRuntime.hydrate() with CrossSectionalPlugin.prewarmSlice and externalContextTargets', async () => {
    const eqBars: StrategyBar[] = [
      makeBar(
        '510300.SH',
        1440,
        '2026-08-02T16:00:00.000Z',
        4.0,
        4.05,
        3.98,
        4.02,
      ),
      makeBar(
        '510300.SH',
        1440,
        '2026-08-03T16:00:00.000Z',
        4.03,
        4.1,
        4.01,
        4.08,
      ),
      makeBar(
        '510300.SH',
        1440,
        '2026-08-04T16:00:00.000Z',
        4.1,
        4.18,
        4.08,
        4.15,
      ),
      makeBar(
        '510300.SH',
        1440,
        '2026-08-05T16:00:00.000Z',
        4.16,
        4.22,
        4.12,
        4.2,
      ),
    ];
    const ctxBars: StrategyBar[] = [
      makeBar(
        '000001.SH',
        1440,
        '2026-08-02T16:00:00.000Z',
        3000,
        3020,
        2990,
        3010,
      ),
      makeBar(
        '000001.SH',
        1440,
        '2026-08-03T16:00:00.000Z',
        3010,
        3050,
        3005,
        3040,
      ),
      makeBar(
        '000001.SH',
        1440,
        '2026-08-04T16:00:00.000Z',
        3040,
        3060,
        3020,
        3050,
      ),
      makeBar(
        '000001.SH',
        1440,
        '2026-08-05T16:00:00.000Z',
        3050,
        3080,
        3040,
        3070,
      ),
    ];

    const publicFrom = availabilityKey({
      period: 1440,
      timestamp: eqBars[2].timestamp,
    });

    const createStrategy = (prewarmCount: {
      value: number;
    }): readonly RegisteredStrategyConfig[] => {
      const seenPrewarm: number[] = [];
      const plugin: CrossSectionalPlugin = {
        id: 'plugin.manifest.parity',
        prewarmSlice: () => {
          prewarmCount.value += 1;
          seenPrewarm.push(prewarmCount.value);
        },
        evaluate: ({ strategyId, slice }) => {
          const day = slice.effectiveTime.toISOString().slice(0, 10);
          const bar = slice.barsBySecurity.get('510300.SH');
          if (!bar) return [];
          const intents: TargetIntent[] = [];
          if (day === '2026-08-05') {
            intents.push({
              strategyId,
              securityCode: '510300.SH',
              effectiveTime: slice.effectiveTime,
              source: 'ALPHA',
              mode: 'WEIGHT',
              targetWeight: seenPrewarm.length >= 2 ? 0.5 : 0.1,
              priorityScore: 100,
              entryAnchors: createEntryAnchorEnvelope({
                signalAnchorPriceLi: yuanToLi(bar.close),
                originPluginId: 'plugin.manifest.parity',
              }),
            });
          } else if (day === '2026-08-06') {
            intents.push({
              strategyId,
              securityCode: '510300.SH',
              effectiveTime: slice.effectiveTime,
              source: 'ALPHA',
              mode: 'WEIGHT',
              targetWeight: 0,
              priorityScore: 100,
            });
          }
          return intents;
        },
      };
      return [
        {
          strategyId: 'manifest-s1',
          schedule: {
            strategyId: 'manifest-s1',
            decisionTicks: ['MARKET_CLOSE_1500'],
            exitTicks: ['MARKET_CLOSE_1500'],
          },
          crossSectionalPlugin: plugin,
          optimizer: new PassThroughEventOptimizer(),
        },
      ];
    };

    const manifestPrewarm = { value: 0 };
    const manifestResult = await runPortfolioManifestBacktest({
      strategies: createStrategy(manifestPrewarm),
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 100_000_000n,
        strategyIds: ['manifest-s1'],
      },
      executionMode: 'next_bar_open',
      brokerOptions: { executionMode: 'next_bar_open', feeEnabled: true },
      barsBySecurityAndPeriod: new Map([
        [seriesLookupKey('510300.SH', 1440), eqBars],
        [seriesLookupKey('000001.SH', 1440), ctxBars],
      ]),
      externalContextTargets: [{ securityCode: '000001.SH', period: 1440 }],
      publicFrom,
    });

    const rtPrewarm = { value: 0 };
    const runtime = new RealtimePortfolioRuntime({
      strategies: createStrategy(rtPrewarm),
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 100_000_000n,
        strategyIds: ['manifest-s1'],
      },
      executionMode: 'next_bar_open',
      brokerOptions: { executionMode: 'next_bar_open', feeEnabled: true },
      tradableSecurityCodes: ['510300.SH'],
      externalContextTargets: [{ securityCode: '000001.SH', period: 1440 }],
      decisionPeriods: [1440],
    });
    await runtime.hydrate({
      events: [...eqBars, ...ctxBars].map(toBarEvent),
      activeFromEffectiveMs: publicFrom.getTime(),
    });

    expect(manifestPrewarm.value).toBe(2);
    expect(rtPrewarm.value).toBe(2);
    expect(manifestResult.prewarmEventCount).toBe(4);
    expect(manifestResult.finalLedgerSnapshot.totalPhysicalCashLi).toBe(
      runtime.getLedgerSnapshot().totalPhysicalCashLi,
    );
    expect(
      manifestResult.fills.map((f) => ({
        securityCode: f.securityCode,
        side: f.side,
        shares: f.shares,
        priceLi: f.priceLi,
        turnoverLi: f.turnoverLi,
        totalFeesLi: f.fees.totalFeesLi,
        netCashDeltaLi: f.netCashDeltaLi,
      })),
    ).toEqual(
      runtime.getAllFills().map((f) => ({
        securityCode: f.securityCode,
        side: f.side,
        shares: f.shares,
        priceLi: f.priceLi,
        turnoverLi: f.turnoverLi,
        totalFeesLi: f.fees.totalFeesLi,
        netCashDeltaLi: f.netCashDeltaLi,
      })),
    );
    expect(manifestResult.engine.exportStateCheckpoint().schemaVersion).toBe(1);
  });

  it('triggers DecisionFlowAlphaPlugin.evaluateSilent during prewarm and matches RealtimePortfolioRuntime.hydrate() to 0 cents', async () => {
    const eqBars: StrategyBar[] = [
      makeBar(
        '510300.SH',
        1440,
        '2026-08-02T16:00:00.000Z',
        4.0,
        4.05,
        3.98,
        4.02,
      ),
      makeBar(
        '510300.SH',
        1440,
        '2026-08-03T16:00:00.000Z',
        4.03,
        4.1,
        4.01,
        4.08,
      ),
      makeBar(
        '510300.SH',
        1440,
        '2026-08-04T16:00:00.000Z',
        4.1,
        4.18,
        4.08,
        4.15,
      ),
      makeBar(
        '510300.SH',
        1440,
        '2026-08-05T16:00:00.000Z',
        4.16,
        4.22,
        4.12,
        4.2,
      ),
    ];

    const publicFrom = availabilityKey({
      period: 1440,
      timestamp: eqBars[2].timestamp,
    });

    const createStrategies = (silentCalls: { value: number }) => {
      const registry = new InMemoryFactorPluginRegistry();
      let seenEvaluateCount = 0;
      const factorPlugin: FactorPlugin = {
        id: 'plugin.test.silent-prewarm',
        name: 'Silent Prewarm Test Plugin',
        category: 'TECHNICAL',
        version: '1.0.0',
        description: 'Test silent prewarm plugin',
        evaluate: async (ctx) => {
          seenEvaluateCount += 1;
          const day = ctx.timestamp.toISOString().slice(0, 10);
          if (day === '2026-08-05' && seenEvaluateCount >= 2) {
            return {
              action: 'BUY',
              confidence: 1,
              reason: 'post_prewarm_buy',
            };
          }
          if (day === '2026-08-06') {
            return {
              action: 'SELL',
              confidence: 1,
              reason: 'post_prewarm_sell',
            };
          }
          return { action: 'NEUTRAL', confidence: 0, reason: 'wait' };
        },
      };
      registry.register(factorPlugin);

      const flow: DecisionFlowNode = {
        id: 'root',
        name: 'silent prewarm guard',
        type: 'GUARD',
        pluginId: factorPlugin.id,
        requiredAction: 'BUY',
        onPass: {
          id: 'term-buy',
          type: 'TERMINAL',
          action: 'INHERIT',
          signalTag: 'TEST_BUY',
        },
        onFail: {
          id: 'term-abort',
          type: 'TERMINAL',
          action: 'ABORT',
        },
      };

      const alphaPlugin = new DecisionFlowAlphaPlugin({
        strategyId: 'df-s1',
        flow,
        registry,
        evaluationPeriod: 1440,
        requiredBarCount: 1,
      });

      const origEvaluateSilent = alphaPlugin.evaluateSilent.bind(alphaPlugin);
      alphaPlugin.evaluateSilent = async (input) => {
        silentCalls.value += 1;
        return origEvaluateSilent(input);
      };

      const strategies: readonly RegisteredStrategyConfig[] = [
        {
          strategyId: 'df-s1',
          schedule: {
            strategyId: 'df-s1',
            decisionTicks: ['MARKET_CLOSE_1500'],
            exitTicks: ['MARKET_CLOSE_1500'],
          },
          timeSeriesPlugins: [{ plugin: alphaPlugin }],
          universeCodes: ['510300.SH'],
          optimizer: new PassThroughEventOptimizer(),
        },
      ];
      return strategies;
    };

    const manifestSilentCalls = { value: 0 };
    const manifestResult = await runPortfolioManifestBacktest({
      strategies: createStrategies(manifestSilentCalls),
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 100_000_000n,
        strategyIds: ['df-s1'],
      },
      executionMode: 'next_bar_open',
      brokerOptions: { executionMode: 'next_bar_open', feeEnabled: true },
      barsBySecurityAndPeriod: new Map([
        [seriesLookupKey('510300.SH', 1440), eqBars],
      ]),
      publicFrom,
    });

    const rtSilentCalls = { value: 0 };
    const runtime = new RealtimePortfolioRuntime({
      strategies: createStrategies(rtSilentCalls),
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: 100_000_000n,
        strategyIds: ['df-s1'],
      },
      executionMode: 'next_bar_open',
      brokerOptions: { executionMode: 'next_bar_open', feeEnabled: true },
      tradableSecurityCodes: ['510300.SH'],
      decisionPeriods: [1440],
    });
    await runtime.hydrate({
      events: eqBars.map(toBarEvent),
      activeFromEffectiveMs: publicFrom.getTime(),
    });

    expect(manifestSilentCalls.value).toBe(1);
    expect(rtSilentCalls.value).toBe(1);
    expect(manifestResult.finalLedgerSnapshot.totalPhysicalCashLi).toBe(
      runtime.getLedgerSnapshot().totalPhysicalCashLi,
    );
    expect(
      manifestResult.fills.map((f) => ({
        securityCode: f.securityCode,
        side: f.side,
        shares: f.shares,
        priceLi: f.priceLi,
        turnoverLi: f.turnoverLi,
        totalFeesLi: f.fees.totalFeesLi,
        netCashDeltaLi: f.netCashDeltaLi,
      })),
    ).toEqual(
      runtime.getAllFills().map((f) => ({
        securityCode: f.securityCode,
        side: f.side,
        shares: f.shares,
        priceLi: f.priceLi,
        turnoverLi: f.turnoverLi,
        totalFeesLi: f.fees.totalFeesLi,
        netCashDeltaLi: f.netCashDeltaLi,
      })),
    );
  });
});
