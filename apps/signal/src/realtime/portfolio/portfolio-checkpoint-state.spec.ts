import {
  deserializeEngineStateCheckpoint,
  PortfolioEngine,
  RealtimePortfolioRuntime,
  serializeEngineStateCheckpoint,
  type JsonValue,
  type RegisteredStrategyConfig,
} from '@app/portfolio-engine';
import {
  collectStatefulPluginBindings,
  exportPluginStates,
  restorePluginStates,
} from './portfolio-checkpoint-state';

function makeMockCrossSectionalPlugin(
  overrides: Partial<{
    id: string;
    stateKey: string;
    initialState: JsonValue;
  }> = {},
) {
  let state: JsonValue = overrides.initialState ?? {
    dayIndex: 10,
    lastObservedTimeMs: 1798095660000,
    amountOverheatState: {
      '159985.SZ': {
        closeHistory: [2.2, 2.21],
        amountHistory: [1000, 1200],
        atr14: 0.05,
        hold5Rem: 0,
        lastInTrend: true,
        lastTriggered: false,
        lastMultiplier: 1,
      },
    },
  };
  const exportState = jest.fn(() => state);
  const restoreState = jest.fn((next: JsonValue) => {
    state = next;
  });
  return {
    plugin: {
      ...(overrides.id !== undefined ? { id: overrides.id } : {}),
      ...(overrides.stateKey !== undefined
        ? { stateKey: overrides.stateKey }
        : {}),
      prewarmSlice: jest.fn(),
      evaluate: jest.fn(() => []),
      exportState,
      restoreState,
    },
    getState: () => state,
    setState: (next: JsonValue) => {
      state = next;
    },
    exportState,
    restoreState,
  };
}

function makeStrategyCfg(
  strategyId: string,
  crossSectionalPlugin: unknown,
): RegisteredStrategyConfig {
  return {
    strategyId,
    crossSectionalPlugin,
  } as unknown as RegisteredStrategyConfig;
}

describe('portfolio-checkpoint-state', () => {
  it('registers cfg.crossSectionalPlugin and exports/restores amountOverheatState round-trip', () => {
    const cs = makeMockCrossSectionalPlugin({
      id: 'plugin.portfolio.pure-bear5-comm4',
    });
    const bindings = collectStatefulPluginBindings(
      [makeStrategyCfg('PureBear5_Comm4', cs.plugin)],
      [],
      [],
    );

    expect(bindings.map((b) => b.key)).toEqual([
      'plugin.portfolio.pure-bear5-comm4',
    ]);

    const exported = exportPluginStates(bindings);
    expect(exported).toEqual({
      'plugin.portfolio.pure-bear5-comm4': expect.objectContaining({
        amountOverheatState: expect.objectContaining({
          '159985.SZ': expect.objectContaining({
            closeHistory: [2.2, 2.21],
            amountHistory: [1000, 1200],
            atr14: 0.05,
            hold5Rem: 0,
            lastInTrend: true,
            lastTriggered: false,
            lastMultiplier: 1,
          }),
        }),
      }),
    });

    // Simulate engine checkpoint JSON serialization round-trip
    const engine = new PortfolioEngine({
      ledgerOptions: {
        initialCashLi: 1_000_000_000n,
        cashPoolMode: 'SHARED_POOL',
      },
      strategies: [
        {
          strategyId: 'PureBear5_Comm4',
          schedule: {
            strategyId: 'PureBear5_Comm4',
            decisionTicks: ['MARKET_CLOSE_1500'],
            exitTicks: ['MARKET_CLOSE_1500'],
          },
          universeCodes: ['159985.SZ'],
          optimizer: { optimize: () => [] },
          crossSectionalPlugin: cs.plugin,
        } as never,
      ],
    });
    const json = serializeEngineStateCheckpoint(
      engine.exportStateCheckpoint({ pluginStates: exported }),
    );
    const decoded = deserializeEngineStateCheckpoint(json);

    cs.setState({ corrupted: true });
    restorePluginStates(bindings, decoded.pluginStates);
    expect(cs.restoreState).toHaveBeenCalledTimes(1);
    expect(cs.getState()).toEqual(
      exported['plugin.portfolio.pure-bear5-comm4'],
    );
  });

  it('falls back to cs:<strategyId> key when crossSectionalPlugin omits stateKey and id', () => {
    const cs = makeMockCrossSectionalPlugin();
    const bindings = collectStatefulPluginBindings(
      [makeStrategyCfg('PureBear5_Comm4', cs.plugin)],
      [],
      [],
    );
    expect(bindings.map((b) => b.key)).toEqual(['cs:PureBear5_Comm4']);
  });

  it('deduplicates shared crossSectionalPlugin object reference and explicit stateKey wrappers', () => {
    const sharedObj = makeMockCrossSectionalPlugin({
      id: 'plugin.portfolio.pure-bear5-shared',
    });
    const refBindings = collectStatefulPluginBindings(
      [
        makeStrategyCfg('PureBear5_Comm4', sharedObj.plugin),
        makeStrategyCfg('PureBear5_Bond', sharedObj.plugin),
      ],
      [],
      [],
    );
    expect(refBindings).toHaveLength(1);
    expect(Object.keys(exportPluginStates(refBindings))).toEqual([
      'plugin.portfolio.pure-bear5-shared',
    ]);
    expect(sharedObj.exportState).toHaveBeenCalledTimes(1);

    // Distinct wrapper objects sharing explicit stateKey
    const w1 = makeMockCrossSectionalPlugin({
      id: 'plugin.portfolio.pure-bear5-comm4',
      stateKey: 'pure-bear5-shared-state',
    });
    const w2 = makeMockCrossSectionalPlugin({
      id: 'plugin.portfolio.pure-bear5-bond',
      stateKey: 'pure-bear5-shared-state',
    });
    const keyBindings = collectStatefulPluginBindings(
      [
        makeStrategyCfg('PureBear5_Comm4', w1.plugin),
        makeStrategyCfg('PureBear5_Bond', w2.plugin),
      ],
      [],
      [],
    );
    expect(keyBindings.map((b) => b.key)).toEqual(['pure-bear5-shared-state']);
    expect(exportPluginStates(keyBindings)).toHaveProperty(
      'pure-bear5-shared-state',
    );
    expect(w1.exportState).toHaveBeenCalledTimes(1);
    expect(w2.exportState).not.toHaveBeenCalled();

    // Distinct wrappers with distinct ids (no stateKey) stay sorted deterministically
    const idA = makeMockCrossSectionalPlugin({
      id: 'plugin.portfolio.pure-bear5-bond',
    });
    const idB = makeMockCrossSectionalPlugin({
      id: 'plugin.portfolio.pure-bear5-comm4',
    });
    const idBindings = collectStatefulPluginBindings(
      [
        makeStrategyCfg('PureBear5_Comm4', idB.plugin),
        makeStrategyCfg('PureBear5_Bond', idA.plugin),
      ],
      [],
      [],
    );
    expect(idBindings.map((b) => b.key)).toEqual([
      'plugin.portfolio.pure-bear5-bond',
      'plugin.portfolio.pure-bear5-comm4',
    ]);
  });

  it('safely treats missing pluginStates in legacy checkpoints as a no-op', () => {
    const cs = makeMockCrossSectionalPlugin({
      id: 'plugin.portfolio.pure-bear5-comm4',
      initialState: { prewarmed: true },
    });
    const bindings = collectStatefulPluginBindings(
      [makeStrategyCfg('PureBear5_Comm4', cs.plugin)],
      [],
      [],
    );

    expect(() => restorePluginStates(bindings, undefined)).not.toThrow();
    expect(cs.restoreState).not.toHaveBeenCalled();
    expect(cs.getState()).toEqual({ prewarmed: true });
  });

  it('invokes onCheckpointRestored AFTER executePrewarmWindow inside hydrateFromCheckpoint', async () => {
    const order: string[] = [];
    const plugin = {
      id: 'cs-order-test',
      universeCodes: ['159985.SZ'],
      prewarmSlice: jest.fn(() => {
        order.push('prewarmSlice');
      }),
      evaluate: jest.fn(() => []),
      exportState: jest.fn(() => ({ tag: 'saved' })),
      restoreState: jest.fn(() => {
        order.push('restoreState');
      }),
    };
    const runtime = new RealtimePortfolioRuntime({
      tradableSecurityCodes: ['159985.SZ'],
      decisionPeriods: [1440],
      strategies: [
        {
          strategyId: 'PureBear5_Comm4',
          universeCodes: ['159985.SZ'],
          schedule: {
            strategyId: 'PureBear5_Comm4',
            decisionTicks: ['MARKET_CLOSE_1500'],
            exitTicks: ['MARKET_CLOSE_1500'],
          },
          optimizer: { optimize: () => [] },
          crossSectionalPlugin: plugin,
        } as never,
      ],
      ledgerOptions: {
        initialCashLi: 1_000_000_000n,
        cashPoolMode: 'SHARED_POOL',
      },
      lotSizeBySecurity: new Map([['159985.SZ', 100]]),
    });

    const ckpt = runtime.exportStateCheckpoint({
      pluginStates: { 'cs-order-test': { tag: 'saved' } },
    });
    const bindings = collectStatefulPluginBindings(
      [makeStrategyCfg('PureBear5_Comm4', plugin)],
      [],
      [],
    );

    const barTs = new Date('2026-12-23T00:00:00+08:00');
    await runtime.hydrateFromCheckpoint({
      checkpoint: {
        ...ckpt,
        runtime: {
          ...ckpt.runtime!,
          lastCommittedEffectiveMs: new Date(
            '2026-12-24T15:01:00+08:00',
          ).getTime(),
        },
      },
      historicalEvents: [
        {
          securityCode: '159985.SZ',
          period: 1440,
          barTimestampMs: barTs.getTime(),
          effectiveMs: new Date('2026-12-23T15:01:00+08:00').getTime(),
          status: 'closed',
          bar: {
            securityCode: '159985.SZ',
            source: 'qmt',
            period: 1440,
            timestamp: barTs,
            open: 2.2,
            high: 2.25,
            low: 2.18,
            close: 2.22,
            volume: '1000',
            amount: '2220',
            type: 'complete',
          },
        },
      ],
      onCheckpointRestored: (restored) => {
        restorePluginStates(bindings, restored.pluginStates);
      },
    });

    expect(order).toEqual(['prewarmSlice', 'restoreState']);
  });
});
