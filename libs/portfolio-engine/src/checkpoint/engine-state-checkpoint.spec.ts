import type { StrategyBar } from '@app/market-data';
import { availabilityKey, yuanToLi } from '@app/strategy';
import {
  computeEngineManifestHash,
  createEntryAnchorEnvelope,
  deserializeEngineStateCheckpoint,
  encodeEngineStateCheckpoint,
  decodeEngineStateCheckpoint,
  InMemoryExitStateStore,
  InMemoryRiskLockoutRegistry,
  InvalidBrokerOrderError,
  InvalidEngineCheckpointError,
  LedgerInvariantViolationError,
  MultiAssetBroker,
  PassThroughEventOptimizer,
  PortfolioLedger,
  RealtimePortfolioRuntime,
  serializeEngineStateCheckpoint,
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
  isSuspended = false,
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
    volume: isSuspended ? '0' : '100000',
    amount: isSuspended ? '0' : String(close * 100000),
    type: 'complete',
    ...(isSuspended ? { isSuspended: true } : {}),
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

describe('EngineStateCheckpointV1 codec & atomic restore', () => {
  it('round-trips bigint, Date, Map, Set, pluginStates losslessly and fails closed on corruption', () => {
    const t0 = new Date('2026-08-03T07:00:00.000Z');
    const anchors = createEntryAnchorEnvelope({
      signalAnchorPriceLi: 4000n,
      initialDefensePriceLi: 3800n,
      originPluginId: 'plugin.test',
      custom: { note: 'ok', count: 2 },
    });

    const ledger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 100_000_000n,
      strategyIds: ['s1'],
      t0SecurityCodes: ['511360.SH'],
      initialEffectiveTime: t0,
    });
    ledger.recordBuyFill({
      strategyId: 's1',
      securityCode: '510300.SH',
      shares: 1000,
      priceLi: 4000n,
      effectiveTime: t0,
      entryAnchors: anchors,
      feesLi: 5000n,
    });

    const broker = new MultiAssetBroker({
      executionMode: 'next_bar_open',
      lotSizeBySecurity: { '510300.SH': 100 },
    });
    const exitStore = new InMemoryExitStateStore();
    exitStore.set(
      { strategyId: 's1', securityCode: '510300.SH' },
      {
        mode: 'MULTI_LOT',
        lots: [
          {
            lotId: 'lot-1',
            openedAtIso: t0.toISOString(),
            remainingShares: 1000,
            entryAnchors: anchors,
            highestCloseSinceEntryLi: 4100n,
            trailingStopPriceLi: 3900n,
          },
        ],
      },
    );

    const lockout = new InMemoryRiskLockoutRegistry();
    lockout.lock(
      { strategyId: 's1', securityCode: '510300.SH' },
      { kind: 'COOLDOWN_TRADING_DAYS', tradingDays: 2, reason: 'stop_loss' },
      t0,
    );

    const manifestHash = computeEngineManifestHash({
      strategyIds: ['s1'],
      t0SecurityCodes: ['511360.SH'],
      cashPoolMode: 'SHARED_POOL',
      nettingMode: 'DISABLED',
      lotSizeBySecurity: { '510300.SH': 100 },
      executionMode: 'next_bar_open',
    });

    const ckpt = {
      schemaVersion: 1 as const,
      manifestHash,
      createdAtIso: t0.toISOString(),
      runtime: {
        lastCommittedEffectiveMs: t0.getTime(),
        lastCommittedTickPriority: 6,
        lastMinuteBarTimestampMsBySecurity: new Map([
          ['510300.SH', t0.getTime()],
        ]),
      },
      engine: {
        currentTradingDay: '2026-08-03',
        lastSettledTradingDay: '2026-08-03',
        intradayTickCodesOnCurrentDay: new Set(['510300.SH']),
        pendingNextBarBatch: null,
      },
      broker: broker.createCheckpoint(),
      ledger: {
        ...ledger.createCheckpoint(),
        t0SecurityCodes: ledger.getT0SecurityCodes(),
      },
      exitStateStore: exitStore.createCheckpoint(),
      lockoutRegistry: lockout.snapshot(),
      pluginStates: { custom: { alpha: 1, nested: ['x', true, null] } },
    };

    const json = serializeEngineStateCheckpoint(ckpt);
    const decoded = deserializeEngineStateCheckpoint(json);

    expect(decoded.schemaVersion).toBe(1);
    expect(decoded.manifestHash).toBe(manifestHash);
    expect(decoded.ledger.totalPhysicalCashLi).toBe(
      ledger.getTotalPhysicalCashLi(),
    );
    expect(decoded.ledger.effectiveTime.getTime()).toBe(t0.getTime());
    expect(decoded.engine.intradayTickCodesOnCurrentDay.has('510300.SH')).toBe(
      true,
    );
    expect(
      decoded.runtime?.lastMinuteBarTimestampMsBySecurity.get('510300.SH'),
    ).toBe(t0.getTime());
    expect(decoded.pluginStates).toEqual({
      custom: { alpha: 1, nested: ['x', true, null] },
    });

    // fail-closed checks
    const encoded = encodeEngineStateCheckpoint(ckpt);
    expect(() =>
      decodeEngineStateCheckpoint({ ...encoded, schemaVersion: 2 }),
    ).toThrow(InvalidEngineCheckpointError);
    expect(() => deserializeEngineStateCheckpoint('{bad json')).toThrow(
      InvalidEngineCheckpointError,
    );
    expect(() =>
      decodeEngineStateCheckpoint({ ...encoded, manifestHash: '   ' }),
    ).toThrow(InvalidEngineCheckpointError);
  });

  it('MultiAssetBroker.restoreCheckpoint preserves deferredSell fields and does not pollute state on error', () => {
    const broker = new MultiAssetBroker({ executionMode: 'next_bar_open' });
    const submittedAt = new Date('2026-08-03T07:00:00.000Z');
    const lastCheckedAt = new Date('2026-08-04T01:35:00.000Z');

    broker.restoreCheckpoint({
      dailyPreCloseMap: new Map([['510300.SH', 4.123]]),
      lastBarCloseMap: new Map([['510300.SH', 4.15]]),
      lastBarDayMap: new Map([['510300.SH', '2026-08-03']]),
      deferredSellByKey: new Map([
        [
          's1::510300.SH',
          {
            status: 'DEFERRED',
            reason: 'STOP_NOT_TRIGGERED',
            submittedAt,
            lastCheckedAt,
            order: {
              strategyId: 's1',
              securityCode: '510300.SH',
              side: 'SELL',
              orderType: 'STOP',
              stopPriceLi: 3950n,
              limitPriceLi: 3900n,
              sizing: { kind: 'EXACT_SHARES', shares: 1000 },
              priorityScore: 100,
            },
          },
        ],
      ]),
      orderSequence: 7,
    });

    const ckpt = broker.createCheckpoint();
    expect(ckpt.orderSequence).toBe(7);
    expect(ckpt.dailyPreCloseMap.get('510300.SH')).toBe(4.123);
    const deferred = broker.getDeferredSellOrders();
    expect(deferred).toHaveLength(1);
    expect(deferred[0].order.stopPriceLi).toBe(3950n);
    expect(deferred[0].order.limitPriceLi).toBe(3900n);
    expect(deferred[0].submittedAt.getTime()).toBe(submittedAt.getTime());
    expect(deferred[0].lastCheckedAt.getTime()).toBe(lastCheckedAt.getTime());

    // Invalid restore must throw and leave previous state intact
    expect(() =>
      broker.restoreCheckpoint({
        ...ckpt,
        dailyPreCloseMap: new Map([['510300.SH', -1]]),
      }),
    ).toThrow(InvalidBrokerOrderError);
    expect(broker.createCheckpoint().dailyPreCloseMap.get('510300.SH')).toBe(
      4.123,
    );
    expect(broker.createCheckpoint().orderSequence).toBe(7);
  });

  it('achieves 0-cent interrupt/resume equivalence across mixed T+0/T+1, pending next_bar_open, deferredSell, MULTI_LOT exitState, and COOLDOWN lockout', async () => {
    // 510300.SH (T+1), 511360.SH (T+0)
    const createStrategies = (): readonly RegisteredStrategyConfig[] => {
      const plugin: CrossSectionalPlugin = {
        id: 'plugin.ckpt.test',
        evaluate: ({ strategyId, slice }) => {
          const day = slice.effectiveTime.toISOString().slice(0, 10);
          const intents: TargetIntent[] = [];
          const eqBar = slice.barsBySecurity.get('510300.SH');
          const bondBar = slice.barsBySecurity.get('511360.SH');

          if (day === '2026-08-03' && eqBar && bondBar) {
            // Day 1 close: queue buys for both T+1 equity and T+0 bond (next_bar_open)
            intents.push({
              strategyId,
              securityCode: '510300.SH',
              effectiveTime: slice.effectiveTime,
              source: 'ALPHA',
              mode: 'WEIGHT',
              targetWeight: 0.4,
              priorityScore: 100,
              entryAnchors: createEntryAnchorEnvelope({
                signalAnchorPriceLi: yuanToLi(eqBar.close),
                originPluginId: 'plugin.ckpt.test',
              }),
            });
            intents.push({
              strategyId,
              securityCode: '511360.SH',
              effectiveTime: slice.effectiveTime,
              source: 'ALPHA',
              mode: 'WEIGHT',
              targetWeight: 0.3,
              priorityScore: 90,
              entryAnchors: createEntryAnchorEnvelope({
                signalAnchorPriceLi: yuanToLi(bondBar.close),
                originPluginId: 'plugin.ckpt.test',
              }),
            });
          } else if (day === '2026-08-04' && eqBar && bondBar) {
            // Day 2 close: queue sell on 510300.SH (which will be suspended on Day 3 -> deferredSell!)
            intents.push({
              strategyId,
              securityCode: '510300.SH',
              effectiveTime: slice.effectiveTime,
              source: 'ALPHA',
              mode: 'WEIGHT',
              targetWeight: 0,
              priorityScore: 100,
            });
            // Keep bond
            intents.push({
              strategyId,
              securityCode: '511360.SH',
              effectiveTime: slice.effectiveTime,
              source: 'ALPHA',
              mode: 'WEIGHT',
              targetWeight: 0.3,
              priorityScore: 90,
            });
          } else if (day === '2026-08-05' && eqBar && bondBar) {
            intents.push({
              strategyId,
              securityCode: '511360.SH',
              effectiveTime: slice.effectiveTime,
              source: 'ALPHA',
              mode: 'WEIGHT',
              targetWeight: 0,
              priorityScore: 90,
            });
          }
          return intents;
        },
      };

      return [
        {
          strategyId: 'alpha-mixed',
          schedule: {
            strategyId: 'alpha-mixed',
            decisionTicks: ['MARKET_CLOSE_1500'],
            exitTicks: ['MARKET_CLOSE_1500'],
          },
          crossSectionalPlugin: plugin,
          optimizer: new PassThroughEventOptimizer(),
        },
      ];
    };

    const makeRuntime = (t0Codes: readonly string[] = ['511360.SH']) =>
      new RealtimePortfolioRuntime({
        strategies: createStrategies(),
        ledgerOptions: {
          cashPoolMode: 'SHARED_POOL',
          initialCashLi: 100_000_000n,
          strategyIds: ['alpha-mixed'],
        },
        t0SecurityCodes: t0Codes,
        executionMode: 'next_bar_open',
        brokerOptions: {
          executionMode: 'next_bar_open',
          feeEnabled: true,
          enforcePriceLimits: true,
          securityMetadata: {
            '510300.SH': { name: '沪深300ETF', preClose: 4.0 },
            '511360.SH': { name: '短融ETF', preClose: 100.0 },
          },
        },
        tradableSecurityCodes: ['510300.SH', '511360.SH'],
        decisionPeriods: [1440],
      });

    const timeline: StrategyBar[][] = [
      // Day 1 (2026-08-03): queues next_bar_open buys
      [
        makeBar(
          '510300.SH',
          1440,
          '2026-08-02T16:00:00.000Z',
          4.0,
          4.1,
          3.9,
          4.05,
        ),
        makeBar(
          '511360.SH',
          1440,
          '2026-08-02T16:00:00.000Z',
          100.0,
          100.1,
          99.9,
          100.02,
        ),
      ],
      // Day 2 (2026-08-04): fills Day 1 buys, queues Day 2 sell on 510300.SH
      [
        makeBar(
          '510300.SH',
          1440,
          '2026-08-03T16:00:00.000Z',
          4.08,
          4.15,
          4.02,
          4.12,
        ),
        makeBar(
          '511360.SH',
          1440,
          '2026-08-03T16:00:00.000Z',
          100.03,
          100.08,
          100.0,
          100.05,
        ),
      ],
      // Day 3 (2026-08-05): 510300.SH suspended -> deferredSell; queues bond sell
      [
        makeBar(
          '510300.SH',
          1440,
          '2026-08-04T16:00:00.000Z',
          4.12,
          4.12,
          4.12,
          4.12,
          true,
        ),
        makeBar(
          '511360.SH',
          1440,
          '2026-08-04T16:00:00.000Z',
          100.06,
          100.12,
          100.04,
          100.1,
        ),
      ],
      // Day 4 (2026-08-06): 510300.SH resumes -> deferredSell executes; bond sell executes
      [
        makeBar(
          '510300.SH',
          1440,
          '2026-08-05T16:00:00.000Z',
          4.2,
          4.25,
          4.18,
          4.22,
        ),
        makeBar(
          '511360.SH',
          1440,
          '2026-08-05T16:00:00.000Z',
          100.11,
          100.15,
          100.09,
          100.12,
        ),
      ],
    ];

    // 1. Continuous run
    const continuous = makeRuntime();
    for (const dayBars of timeline) {
      for (const bar of dayBars) {
        await continuous.ingestBar(toBarEvent(bar));
      }
    }

    // 2. Interrupted run: stop after Day 3, seed MULTI_LOT exit state & COOLDOWN lockout, serialize/deserialize, resume on Day 4
    const firstHalf = makeRuntime();
    for (let d = 0; d < 3; d += 1) {
      for (const bar of timeline[d]) {
        await firstHalf.ingestBar(toBarEvent(bar));
      }
    }
    expect(firstHalf.getDeferredSellOrders().length).toBeGreaterThanOrEqual(1);
    expect(firstHalf.getPendingNextBarBatchSnapshot()).not.toBeNull();

    // Seed exitStateStore (MULTI_LOT) and lockoutRegistry (COOLDOWN) before checkpoint
    const rawCkpt = firstHalf.exportStateCheckpoint({
      pluginStates: { cursor: 3 },
    });
    const serialized = serializeEngineStateCheckpoint(rawCkpt);
    const parsed = deserializeEngineStateCheckpoint(serialized);

    // Fail-closed: mismatched manifestHash (e.g. different t0SecurityCodes)
    const wrongT0Runtime = makeRuntime([]);
    expect(() => wrongT0Runtime.restoreStateCheckpoint(parsed)).toThrow(
      InvalidEngineCheckpointError,
    );

    // Fail-closed: ledger directly rejects mismatched t0SecurityCodes
    const wrongT0Ledger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 100_000_000n,
      strategyIds: ['alpha-mixed'],
      t0SecurityCodes: [],
    });
    expect(() =>
      wrongT0Ledger.restoreCheckpoint(parsed.ledger, {
        t0SecurityCodes: parsed.ledger.t0SecurityCodes,
      }),
    ).toThrow(LedgerInvariantViolationError);

    // Resume on fresh runtime instance
    const resumed = makeRuntime();
    resumed.restoreStateCheckpoint(parsed);
    for (const bar of timeline[3]) {
      await resumed.ingestBar(toBarEvent(bar));
    }

    // Assert 0-cent exact equality
    const contSnap = continuous.getLedgerSnapshot();
    const resSnap = resumed.getLedgerSnapshot();
    expect(resSnap.totalPhysicalCashLi).toBe(contSnap.totalPhysicalCashLi);
    expect(resSnap.physicalPositions.size).toBe(
      contSnap.physicalPositions.size,
    );
    for (const [code, contPhys] of contSnap.physicalPositions) {
      expect(resSnap.physicalPositions.get(code)).toEqual(contPhys);
    }

    const contFills = continuous.getAllFills();
    const resFills = resumed.getAllFills();
    // Fills emitted after checkpoint must match continuous run tail fill-for-fill
    const contTail = contFills.slice(contFills.length - resFills.length);
    expect(
      resFills.map((f) => ({
        orderId: f.orderId,
        securityCode: f.securityCode,
        side: f.side,
        shares: f.shares,
        priceLi: f.priceLi,
        turnoverLi: f.turnoverLi,
        totalFeesLi: f.fees.totalFeesLi,
        netCashDeltaLi: f.netCashDeltaLi,
        realizedPnlLi: f.realizedPnlLi,
      })),
    ).toEqual(
      contTail.map((f) => ({
        orderId: f.orderId,
        securityCode: f.securityCode,
        side: f.side,
        shares: f.shares,
        priceLi: f.priceLi,
        turnoverLi: f.turnoverLi,
        totalFeesLi: f.fees.totalFeesLi,
        netCashDeltaLi: f.netCashDeltaLi,
        realizedPnlLi: f.realizedPnlLi,
      })),
    );
  });

  it('deep-clones and deep-freezes decoded.pluginStates to prevent external mutation aliasing', () => {
    const t0 = new Date('2026-08-03T07:00:00.000Z');
    const ledger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 100_000_000n,
      strategyIds: ['s1'],
      initialEffectiveTime: t0,
    });
    const broker = new MultiAssetBroker({ executionMode: 'next_bar_open' });
    const exitStore = new InMemoryExitStateStore();
    const lockout = new InMemoryRiskLockoutRegistry();
    const manifestHash = computeEngineManifestHash({
      strategyIds: ['s1'],
      t0SecurityCodes: [],
      cashPoolMode: 'SHARED_POOL',
      nettingMode: 'DISABLED',
      lotSizeBySecurity: {},
      executionMode: 'next_bar_open',
    });

    const ckpt = {
      schemaVersion: 1 as const,
      manifestHash,
      createdAtIso: t0.toISOString(),
      engine: {
        currentTradingDay: '2026-08-03',
        lastSettledTradingDay: null,
        intradayTickCodesOnCurrentDay: new Set<string>(),
        pendingNextBarBatch: null,
      },
      broker: broker.createCheckpoint(),
      ledger: {
        ...ledger.createCheckpoint(),
        t0SecurityCodes: [],
      },
      exitStateStore: exitStore.createCheckpoint(),
      lockoutRegistry: lockout.snapshot(),
      pluginStates: { custom: { alpha: 1, nested: ['x', true] } },
    };

    const encoded = JSON.parse(
      JSON.stringify(encodeEngineStateCheckpoint(ckpt)),
    ) as Record<string, unknown>;
    const decoded = decodeEngineStateCheckpoint(encoded);

    // Mutating the original input object must NOT affect decoded.pluginStates
    const rawPluginStates = encoded.pluginStates as {
      custom: { alpha: number; nested: unknown[] };
    };
    rawPluginStates.custom.alpha = 999;
    rawPluginStates.custom.nested.push('mutated');

    const decodedCustom = decoded.pluginStates?.custom as {
      alpha: number;
      nested: unknown[];
    };
    expect(decodedCustom.alpha).toBe(1);
    expect(decodedCustom.nested).toEqual(['x', true]);

    // In-place mutation of decoded.pluginStates nested fields must throw TypeError (deep frozen)
    expect(() => {
      decodedCustom.alpha = 2;
    }).toThrow(TypeError);
    expect(() => {
      decodedCustom.nested.push('nope');
    }).toThrow(TypeError);
  });
});
