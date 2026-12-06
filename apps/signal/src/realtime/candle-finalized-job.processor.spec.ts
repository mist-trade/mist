import { LegacyStrategyCompiler } from '@app/strategy';
import type { StrategyBar } from '@app/market-data';
import type { ShadowStrategyCandidate } from '@app/signal';
import { StrategySignalKind } from '@app/shared-data';
import type { SignalRegistryDefinition } from '../signal-registry.types';
import { CANDLE_FINALIZED_JOB_NAME } from '@app/contracts';
import {
  CandleFinalizedJobProcessor,
  RealtimeStrategyJobDeadlineExceededError,
} from './candle-finalized-job.processor';

describe('CandleFinalizedJobProcessor', () => {
  it('resolves one sealed observation, hydrates once and emits a shadow candidate', async () => {
    const bar = makeBar('2026-08-04T06:44:00.000Z', 28);
    const marketData = {
      loadRealtimeWindow: jest.fn().mockResolvedValue({ bars: [] }),
      resolveRealtimeObservation: jest
        .fn()
        .mockResolvedValue({ outcome: 'sealed', bar }),
    };
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      () => [
        {
          definitionId: 3,
          versionId: 7,
          source: 'tdx',
          period: 1,
          ruleSnapshot: { field: 'k.close', operator: 'gt', value: 27 },
          kind: 'decision_flow',
          flow: LegacyStrategyCompiler.compileRuleToDecisionFlow(
            { field: 'k.close', operator: 'gt', value: 27 },
            'entry',
          ),
          requiredBarCount: 1,
          contextRequirements: {},
        },
      ],
      () => new Date('2026-08-04T07:00:00.000Z'),
    );

    const result = await processor.process(
      CANDLE_FINALIZED_JOB_NAME,
      sealedPayload(bar),
    );

    expect(result.outcome).toBe('completed');
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({
      definitionId: 3,
      versionId: 7,
      securityId: 9,
      source: 'tdx',
      period: 1,
      signalKind: 'entry',
      signalTime: bar.timestamp,
      triggerPrice: 28,
      pivotTime: null,
      pivotPrice: null,
      barType: 'complete',
      contextSnapshot: {
        action: 'BUY',
        signalTag: 'LEGACY_DSL',
      },
    });
    expect(marketData.resolveRealtimeObservation).toHaveBeenCalledTimes(1);
    expect(marketData.loadRealtimeWindow).toHaveBeenCalledTimes(1);
  });

  it('derives surveillancePeriods bars when closed 1m triggers surveillance boundary without firing main flow', async () => {
    const bar5mClose = makeBar('2026-08-04T01:34:00.000Z', 9.5); // 09:35 5m close boundary
    const marketData = {
      loadRealtimeWindow: jest.fn().mockResolvedValue({ bars: [] }),
      resolveRealtimeObservation: jest
        .fn()
        .mockResolvedValue({ outcome: 'sealed', bar: bar5mClose }),
    };
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      () => [
        {
          definitionId: 6,
          versionId: 1,
          source: 'tdx',
          period: 1440,
          ruleSnapshot: { field: 'k.close', operator: 'gt', value: 100 },
          kind: 'decision_flow',
          flow: LegacyStrategyCompiler.compileRuleToDecisionFlow(
            { field: 'k.close', operator: 'gt', value: 100 },
            'entry',
          ),
          requiredBarCount: 1,
          contextRequirements: {},
          surveillancePeriods: [5],
        },
      ],
      () => new Date('2026-08-04T01:36:00.000Z'),
    );

    const result = await processor.process(
      CANDLE_FINALIZED_JOB_NAME,
      sealedPayload(bar5mClose),
    );
    expect(result.outcome).toBe('completed');
    // 确认 loadRealtimeWindow 为主周期(1440)及监控周期(5m)均完成了水合调度
    expect(marketData.loadRealtimeWindow).toHaveBeenCalledWith(
      expect.objectContaining({ period: 1440 }),
    );
    expect(marketData.loadRealtimeWindow).toHaveBeenCalledWith(
      expect.objectContaining({ period: 5 }),
    );
  });

  it('does not read a 1m bar for discarded and can close an incomplete period', async () => {
    const first = makeBar('2026-08-04T06:40:00.000Z', 28);
    const marketData = {
      loadRealtimeWindow: jest.fn().mockResolvedValue({ bars: [] }),
      resolveRealtimeObservation: jest
        .fn()
        .mockResolvedValue({ outcome: 'sealed', bar: first }),
    };
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      () => [
        {
          definitionId: 4,
          versionId: 8,
          source: 'tdx',
          period: 5,
          ruleSnapshot: {
            field: 'k.type',
            operator: 'eq',
            value: 'incomplete',
          },
          kind: 'decision_flow',
          flow: LegacyStrategyCompiler.compileRuleToDecisionFlow(
            { field: 'k.type', operator: 'eq', value: 'incomplete' },
            'entry',
          ),
          requiredBarCount: 1,
          contextRequirements: {},
        },
      ],
      () => new Date('2026-08-04T07:00:00.000Z'),
    );
    await processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(first));

    const result = await processor.process(CANDLE_FINALIZED_JOB_NAME, {
      contractVersion: 1,
      securityId: 9,
      source: 'tdx',
      period: '1m',
      triggerTime: '2026-08-04T06:44:00.000Z',
      outcome: 'discarded',
      triggerPrice: null,
    });

    expect(marketData.resolveRealtimeObservation).toHaveBeenCalledTimes(1);
    expect(result.candidates).toHaveLength(1);
    expect(result.candidates[0]).toMatchObject({
      period: 5,
      signalTime: new Date('2026-08-04T06:45:00.000Z'),
      triggerPrice: 28,
      barType: 'incomplete',
    });
  });

  it('rejects unsupported jobs before market resolution', async () => {
    const marketData = {
      loadRealtimeWindow: jest.fn(),
      resolveRealtimeObservation: jest.fn(),
    };
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      () => [],
      () => new Date('2026-08-04T07:00:00.000Z'),
    );

    await expect(
      processor.process('snapshot_update', { anything: true }),
    ).rejects.toThrow('unsupported strategy trigger job');
    expect(marketData.resolveRealtimeObservation).not.toHaveBeenCalled();
  });

  it('does not start Redis observation after the overall deadline', async () => {
    const marketData = {
      loadRealtimeWindow: jest.fn(),
      resolveRealtimeObservation: jest.fn(),
    };
    let call = 0;
    const times = [0, 1, 2, 2, 10];
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      () => [],
      () => new Date(Date.UTC(2026, 7, 4, 7, 0, 0, times[call++] ?? 10)),
      undefined,
      undefined,
      10,
    );

    await expect(
      processor.process(
        CANDLE_FINALIZED_JOB_NAME,
        sealedPayload(makeBar('2026-08-04T06:44:00.000Z', 28)),
      ),
    ).rejects.toEqual(
      expect.objectContaining<
        Partial<RealtimeStrategyJobDeadlineExceededError>
      >({
        code: 'REALTIME_STRATEGY_JOB_DEADLINE_EXCEEDED',
        stage: 'redis_observation:before',
      }),
    );
    expect(marketData.resolveRealtimeObservation).not.toHaveBeenCalled();
  });

  it('fails after a stage that consumes the remaining budget', async () => {
    const bar = makeBar('2026-08-04T06:44:00.000Z', 28);
    const marketData = {
      loadRealtimeWindow: jest.fn(),
      resolveRealtimeObservation: jest
        .fn()
        .mockResolvedValue({ outcome: 'sealed', bar }),
    };
    let call = 0;
    const times = [0, 1, 2, 3, 4, 10];
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      () => [],
      () => new Date(Date.UTC(2026, 7, 4, 7, 0, 0, times[call++] ?? 10)),
      undefined,
      undefined,
      10,
    );

    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar)),
    ).rejects.toMatchObject({
      code: 'REALTIME_STRATEGY_JOB_DEADLINE_EXCEEDED',
      stage: 'redis_observation:after',
    });
    expect(marketData.resolveRealtimeObservation).toHaveBeenCalledTimes(1);
  });

  it('rejects a trigger price that conflicts with the sealed Redis candle', async () => {
    const bar = makeBar('2026-08-04T06:44:00.000Z', 28);
    const marketData = {
      loadRealtimeWindow: jest.fn(),
      resolveRealtimeObservation: jest
        .fn()
        .mockResolvedValue({ outcome: 'sealed', bar }),
    };
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      () => [],
      () => new Date('2026-08-04T07:00:00.000Z'),
    );

    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, {
        ...sealedPayload(bar),
        triggerPrice: 29,
      }),
    ).rejects.toThrow('conflicts with Redis candle close');
  });

  it('ignores identical finalization and rejects conflicting content', async () => {
    const bar = makeBar('2026-08-04T06:44:00.000Z', 28);
    const marketData = {
      loadRealtimeWindow: jest.fn().mockResolvedValue({ bars: [] }),
      resolveRealtimeObservation: jest
        .fn()
        .mockResolvedValueOnce({ outcome: 'sealed', bar })
        .mockResolvedValueOnce({ outcome: 'sealed', bar })
        .mockResolvedValueOnce({
          outcome: 'sealed',
          bar: { ...bar, high: 29 },
        }),
    };
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      () => [],
      () => new Date('2026-08-04T07:00:00.000Z'),
    );
    const payload = sealedPayload(bar);

    await processor.process(CANDLE_FINALIZED_JOB_NAME, payload);
    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, payload),
    ).resolves.toEqual({ outcome: 'completed', candidates: [] });
    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, payload),
    ).rejects.toThrow('conflicting candle finalization identity');
  });

  it('expires a prior-day job before reading market data', async () => {
    const marketData = {
      loadRealtimeWindow: jest.fn(),
      resolveRealtimeObservation: jest.fn(),
    };
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      () => [],
      () => new Date('2026-08-05T01:00:00.000Z'),
    );

    await expect(
      processor.process(
        CANDLE_FINALIZED_JOB_NAME,
        sealedPayload(makeBar('2026-08-04T06:44:00.000Z', 28)),
      ),
    ).resolves.toEqual({
      outcome: 'expired_trading_day',
      candidates: [],
    });
    expect(marketData.resolveRealtimeObservation).not.toHaveBeenCalled();
  });

  it('discards an older trigger after a newer terminal was accepted', async () => {
    const newer = makeBar('2026-08-04T06:44:00.000Z', 28);
    const marketData = {
      loadRealtimeWindow: jest.fn().mockResolvedValue({ bars: [] }),
      resolveRealtimeObservation: jest
        .fn()
        .mockResolvedValue({ outcome: 'sealed', bar: newer }),
    };
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      () => [],
      () => new Date('2026-08-04T07:00:00.000Z'),
    );
    await processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(newer));

    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, {
        contractVersion: 1,
        securityId: 9,
        source: 'tdx',
        period: '1m',
        triggerTime: '2026-08-04T06:43:00.000Z',
        outcome: 'discarded',
        triggerPrice: null,
      }),
    ).resolves.toEqual({
      outcome: 'out_of_order_trigger_discarded',
      candidates: [],
    });
    expect(marketData.resolveRealtimeObservation).toHaveBeenCalledTimes(1);
  });

  it('emits raw candidates per matched bar in shadow mode (no delivery-level suppression)', async () => {
    const first = makeBar('2026-08-04T06:43:00.000Z', 28);
    const second = makeBar('2026-08-04T06:44:00.000Z', 29);
    const marketData = sequentialMarketData(first, second);
    const persistence = {
      persist: jest.fn(),
      publishGroupedDeliveries: jest.fn(async () => undefined),
    };
    const processor = modeProcessor(
      marketData,
      'shadow',
      persistence,
      () => new Date('2026-08-04T07:00:00.000Z'),
    );

    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(first)),
    ).resolves.toMatchObject({ candidates: [expect.any(Object)] });
    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(second)),
    ).resolves.toMatchObject({ candidates: [expect.any(Object)] });
    expect(persistence.persist).not.toHaveBeenCalled();
  });

  it('persists every matched bar in on mode after a rollback (delivery dedup moved downstream)', async () => {
    const first = makeBar('2026-08-04T06:42:00.000Z', 28);
    const second = makeBar('2026-08-04T06:43:00.000Z', 29);
    const third = makeBar('2026-08-04T06:44:00.000Z', 30);
    const failure = new Error('rollback');
    const persistence = {
      persist: jest
        .fn()
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce({
          outcome: 'created',
          alertEventId: null,
          candidate: null,
        })
        .mockResolvedValueOnce({
          outcome: 'created',
          alertEventId: null,
          candidate: null,
        }),
      publishGroupedDeliveries: jest.fn(async () => undefined),
    };
    const processor = modeProcessor(
      sequentialMarketData(first, second, third),
      'on',
      persistence,
      () => new Date('2026-08-04T07:00:00.000Z'),
    );

    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(first)),
    ).rejects.toBe(failure);
    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(second)),
    ).resolves.toMatchObject({ candidates: [expect.any(Object)] });
    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(third)),
    ).resolves.toMatchObject({ candidates: [expect.any(Object)] });
    expect(persistence.persist).toHaveBeenCalledTimes(3);
  });

  it('clears episode continuity on the first trigger of a new Shanghai day', async () => {
    const first = makeBar('2026-08-04T06:44:00.000Z', 28);
    const nextDay = makeBar('2026-08-05T01:30:00.000Z', 29);
    const marketData = sequentialMarketData(first, nextDay);
    let now = new Date('2026-08-04T07:00:00.000Z');
    const processor = modeProcessor(
      marketData,
      'shadow',
      {
        persist: jest.fn(),
        publishGroupedDeliveries: jest.fn(async () => undefined),
      },
      () => now,
    );

    const firstResult = await processor.process(
      CANDLE_FINALIZED_JOB_NAME,
      sealedPayload(first),
    );
    now = new Date('2026-08-05T02:00:00.000Z');
    const nextResult = await processor.process(
      CANDLE_FINALIZED_JOB_NAME,
      sealedPayload(nextDay),
    );

    expect(firstResult.candidates).toHaveLength(1);
    expect(nextResult.candidates).toHaveLength(1);
  });

  it('does not persist a quantity plan when the field is unavailable', async () => {
    const bar = makeBar('2026-08-04T06:44:00.000Z', 28);
    const marketData = sequentialMarketData(bar);
    const persistence = {
      persist: jest.fn(),
      publishGroupedDeliveries: jest.fn(async () => undefined),
    };
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      () => [
        {
          definitionId: 3,
          versionId: 7,
          source: 'tdx',
          period: 1,
          ruleSnapshot: { field: 'k.volume', operator: 'gt', value: '0' },
          kind: 'decision_flow',
          flow: LegacyStrategyCompiler.compileRuleToDecisionFlow(
            { field: 'k.volume', operator: 'gt', value: '0' },
            'entry',
          ),
          requiredBarCount: 1,
          contextRequirements: {},
        },
      ],
      () => new Date('2026-08-04T07:00:00.000Z'),
      undefined,
      undefined,
      30_000,
      'on',
      persistence,
    );

    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar)),
    ).resolves.toEqual({ outcome: 'completed', candidates: [] });
    expect(persistence.persist).not.toHaveBeenCalled();
  });

  it('reconciles window, period and episode scope after registry cutover', () => {
    const periodBuilder = {
      accept: jest.fn(),
      reset: jest.fn(),
      retainGroups: jest.fn(),
    };
    const evaluation = {
      evaluate: jest.fn(),
      reset: jest.fn(),
      retainRegistryScopes: jest.fn(),
    };
    const processor = new CandleFinalizedJobProcessor(
      {
        loadRealtimeWindow: jest.fn(),
        resolveRealtimeObservation: jest.fn(),
      },
      () => [],
      () => new Date('2026-08-04T07:00:00.000Z'),
      periodBuilder as never,
      evaluation as never,
    );

    const definitions = new Map<number, SignalRegistryDefinition>([
      [
        1,
        {
          definitionId: 1,
          versionId: 3,
          signalKind: StrategySignalKind.ENTRY,
          targetUniverse: ['000001.SZ'],
          securityIds: new Set([9]),
          periods: [1, 5],
          sources: ['tdx' as never],
          executionPlan: {
            kind: 'decision_flow',
            flow: {
              id: 'guard_legacy_rule',
              type: 'GUARD',
              name: '存量规则门禁',
              pluginId: 'plugin.legacy.rule-dsl',
              params: {},
              requiredAction: 'BUY',
              onPass: {
                id: 'term_pass',
                type: 'TERMINAL',
                action: 'BUY',
                signalTag: 'LEGACY_DSL',
                reason: 'matched',
              },
              onFail: {
                id: 'term_fail',
                type: 'TERMINAL',
                action: 'ABORT',
                reason: 'unmatched',
              },
            },
            signalKind: StrategySignalKind.ENTRY,
            requiredBarCount: 1,
            contextRequirements: {},
            sourceKind: 'rule_dsl',
          },
          ruleSnapshot: { field: 'k.close', operator: 'gt', value: 1 },
        },
      ],
    ]);
    processor.reconcileRegistry({
      generation: 2,
      definitions,
    });

    expect(periodBuilder.retainGroups).toHaveBeenCalledWith([
      { securityId: 9, source: 'tdx', period: 1 },
      { securityId: 9, source: 'tdx', period: 5 },
    ]);
    expect(evaluation.retainRegistryScopes).toHaveBeenCalledWith([
      { securityId: 9, source: 'tdx', period: 1 },
      { securityId: 9, source: 'tdx', period: 5 },
    ]);
  });

  it('releases listener-bound cursor memory when a series leaves the registry', async () => {
    const bar = makeBar('2026-08-04T06:44:00.000Z', 28);
    const marketData = sequentialMarketData(bar);
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      () => [
        {
          definitionId: 3,
          versionId: 7,
          source: 'tdx',
          period: 1,
          ruleSnapshot: { field: 'k.close', operator: 'gt', value: 27 },
          kind: 'decision_flow',
          flow: LegacyStrategyCompiler.compileRuleToDecisionFlow(
            { field: 'k.close', operator: 'gt', value: 27 },
            'entry',
          ),
          requiredBarCount: 1,
          contextRequirements: {},
        },
      ],
      () => new Date('2026-08-04T07:00:00.000Z'),
    );
    await processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar));

    // After the first trigger, a cursor for series (9, tdx) must exist.
    // reconcileRegistry with an EMPTY registry drops it, releasing memory.
    processor.reconcileRegistry({
      generation: 1,
      definitions: new Map(),
    });

    // A second identical trigger must be treated as a NEW first observation
    // (not a duplicate) because the cursor was released — proving the cursor
    // map is listener-bound and does not leak after removal.
    marketData.resolveRealtimeObservation.mockClear();
    const bar2 = makeBar('2026-08-04T06:45:00.000Z', 29);
    marketData.resolveRealtimeObservation.mockResolvedValueOnce({
      outcome: 'sealed',
      bar: bar2,
    });
    const result = await processor.process(
      CANDLE_FINALIZED_JOB_NAME,
      sealedPayload(bar2),
    );
    expect(result.outcome).toBe('completed');
    expect(result.candidates).toHaveLength(1);
    expect(marketData.resolveRealtimeObservation).toHaveBeenCalledTimes(1);
  });

  it('batches persisted results across all emitted timeframes sharing effectiveTime into one publishGroupedDeliveries call', async () => {
    const minutes = [
      makeBar('2026-08-04T01:30:00.000Z', 25),
      makeBar('2026-08-04T01:31:00.000Z', 25),
      makeBar('2026-08-04T01:32:00.000Z', 25),
      makeBar('2026-08-04T01:33:00.000Z', 25),
      makeBar('2026-08-04T01:34:00.000Z', 35),
    ];
    const marketData = sequentialMarketData(...minutes);
    const persistence = {
      persist: jest
        .fn()
        .mockImplementationOnce(async (candidate) => ({
          outcome: 'created' as const,
          alertEventId: 101,
          candidate,
        }))
        .mockImplementationOnce(async (candidate) => ({
          outcome: 'created' as const,
          alertEventId: 102,
          candidate,
        })),
      publishGroupedDeliveries: jest.fn(async () => undefined),
    };
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      () => [
        {
          definitionId: 3,
          versionId: 7,
          source: 'tdx',
          period: 1,
          ruleSnapshot: { field: 'k.close', operator: 'gt', value: 30 },
          kind: 'decision_flow',
          flow: LegacyStrategyCompiler.compileRuleToDecisionFlow(
            { field: 'k.close', operator: 'gt', value: 30 },
            'entry',
          ),
          requiredBarCount: 1,
          contextRequirements: {},
        },
        {
          definitionId: 4,
          versionId: 8,
          source: 'tdx',
          period: 5,
          ruleSnapshot: { field: 'k.close', operator: 'gt', value: 30 },
          kind: 'decision_flow',
          flow: LegacyStrategyCompiler.compileRuleToDecisionFlow(
            { field: 'k.close', operator: 'gt', value: 30 },
            'entry',
          ),
          requiredBarCount: 1,
          contextRequirements: {},
        },
      ],
      () => new Date('2026-08-04T02:00:00.000Z'),
      undefined,
      undefined,
      30_000,
      'on',
      persistence,
    );

    for (const bar of minutes.slice(0, 4)) {
      const res = await processor.process(
        CANDLE_FINALIZED_JOB_NAME,
        sealedPayload(bar),
      );
      expect(res.candidates).toEqual([]);
    }

    const closing = await processor.process(
      CANDLE_FINALIZED_JOB_NAME,
      sealedPayload(minutes[4]),
    );

    expect(closing.outcome).toBe('completed');
    expect(closing.candidates.map((c) => c.period)).toEqual([1, 5]);
    expect(persistence.persist).toHaveBeenCalledTimes(2);
    expect(persistence.publishGroupedDeliveries).toHaveBeenCalledTimes(1);
    expect(persistence.publishGroupedDeliveries).toHaveBeenCalledWith([
      expect.objectContaining({ alertEventId: 101 }),
      expect.objectContaining({ alertEventId: 102 }),
    ]);
  });

  it('retries cleanly after transient persistence failure without losing closed multi-period bars or cursor', async () => {
    const minutes = [
      makeBar('2026-08-04T01:30:00.000Z', 25),
      makeBar('2026-08-04T01:31:00.000Z', 25),
      makeBar('2026-08-04T01:32:00.000Z', 25),
      makeBar('2026-08-04T01:33:00.000Z', 25),
      makeBar('2026-08-04T01:34:00.000Z', 35),
    ];
    // Closing bar resolved twice (attempt 1 fails on persist, attempt 2 retries) + attempt 3 idempotent check
    const marketData = sequentialMarketData(...minutes, minutes[4], minutes[4]);
    const dbLockTimeout = new Error('Lock wait timeout exceeded');
    const persistence = {
      persist: jest
        .fn()
        // Attempt 1: 1m commits, 5m fails with DB lock timeout
        .mockImplementationOnce(async (candidate) => ({
          outcome: 'created' as const,
          alertEventId: 201,
          candidate,
        }))
        .mockRejectedValueOnce(dbLockTimeout)
        // Attempt 2: 5m completes on retry
        .mockImplementationOnce(async (candidate) => ({
          outcome: 'created' as const,
          alertEventId: 202,
          candidate,
        })),
      publishGroupedDeliveries: jest.fn(async () => undefined),
    };
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      () => [
        {
          definitionId: 3,
          versionId: 7,
          source: 'tdx',
          period: 1,
          ruleSnapshot: { field: 'k.close', operator: 'gt', value: 30 },
          kind: 'decision_flow',
          flow: LegacyStrategyCompiler.compileRuleToDecisionFlow(
            { field: 'k.close', operator: 'gt', value: 30 },
            'entry',
          ),
          requiredBarCount: 1,
          contextRequirements: {},
        },
        {
          definitionId: 4,
          versionId: 8,
          source: 'tdx',
          period: 5,
          ruleSnapshot: { field: 'k.close', operator: 'gt', value: 30 },
          kind: 'decision_flow',
          flow: LegacyStrategyCompiler.compileRuleToDecisionFlow(
            { field: 'k.close', operator: 'gt', value: 30 },
            'entry',
          ),
          requiredBarCount: 1,
          contextRequirements: {},
        },
      ],
      () => new Date('2026-08-04T02:00:00.000Z'),
      undefined,
      undefined,
      30_000,
      'on',
      persistence,
    );

    for (const bar of minutes.slice(0, 4)) {
      await processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar));
    }

    // Attempt 1 fails transiently during persistence
    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(minutes[4])),
    ).rejects.toBe(dbLockTimeout);
    expect(persistence.publishGroupedDeliveries).not.toHaveBeenCalled();

    // Attempt 2 retries the exact same trigger: must emit BOTH 1m and 5m without loss
    const retried = await processor.process(
      CANDLE_FINALIZED_JOB_NAME,
      sealedPayload(minutes[4]),
    );
    expect(retried.outcome).toBe('completed');
    expect(retried.candidates.map((c) => c.period)).toEqual([1, 5]);
    expect(persistence.publishGroupedDeliveries).toHaveBeenCalledTimes(1);
    expect(persistence.publishGroupedDeliveries).toHaveBeenCalledWith([
      expect.objectContaining({ alertEventId: 201 }),
      expect.objectContaining({ alertEventId: 202 }),
    ]);

    // Attempt 3 after successful commit is idempotently ignored
    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(minutes[4])),
    ).resolves.toEqual({ outcome: 'completed', candidates: [] });
  });

  it('rejects conflicting candle finalization identity on uncommitted retry', async () => {
    const bar = makeBar('2026-08-04T06:44:00.000Z', 28);
    const conflictingBar = { ...bar, high: 99 };
    const marketData = {
      loadRealtimeWindow: jest.fn().mockResolvedValue({ bars: [] }),
      resolveRealtimeObservation: jest
        .fn()
        .mockResolvedValueOnce({ outcome: 'sealed', bar })
        .mockResolvedValueOnce({ outcome: 'sealed', bar: conflictingBar }),
    };
    const failure = new Error('db unavailable');
    const persistence = {
      persist: jest.fn().mockRejectedValueOnce(failure),
      publishGroupedDeliveries: jest.fn(async () => undefined),
    };
    const processor = modeProcessor(
      marketData,
      'on',
      persistence,
      () => new Date('2026-08-04T07:00:00.000Z'),
    );

    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar)),
    ).rejects.toBe(failure);

    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar)),
    ).rejects.toThrow('conflicting candle finalization identity');
  });

  it('uses persistBatch once when multiple candidates fire in a trigger and persistBatch is available', async () => {
    const minutes = [
      makeBar('2026-08-04T01:30:00.000Z', 25),
      makeBar('2026-08-04T01:31:00.000Z', 25),
      makeBar('2026-08-04T01:32:00.000Z', 25),
      makeBar('2026-08-04T01:33:00.000Z', 25),
      makeBar('2026-08-04T01:34:00.000Z', 35),
    ];
    const marketData = sequentialMarketData(...minutes);
    const persistence = {
      persist: jest.fn(),
      persistBatch: jest.fn(
        async (candidates: readonly ShadowStrategyCandidate[]) =>
          candidates.map((candidate, idx) => ({
            outcome: 'created' as const,
            alertEventId: 301 + idx,
            candidate,
          })),
      ),
      publishGroupedDeliveries: jest.fn(async () => undefined),
    };
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      () => [
        {
          definitionId: 3,
          versionId: 7,
          source: 'tdx',
          period: 1,
          ruleSnapshot: { field: 'k.close', operator: 'gt', value: 30 },
          kind: 'decision_flow',
          flow: LegacyStrategyCompiler.compileRuleToDecisionFlow(
            { field: 'k.close', operator: 'gt', value: 30 },
            'entry',
          ),
          requiredBarCount: 1,
          contextRequirements: {},
        },
        {
          definitionId: 4,
          versionId: 8,
          source: 'tdx',
          period: 5,
          ruleSnapshot: { field: 'k.close', operator: 'gt', value: 30 },
          kind: 'decision_flow',
          flow: LegacyStrategyCompiler.compileRuleToDecisionFlow(
            { field: 'k.close', operator: 'gt', value: 30 },
            'entry',
          ),
          requiredBarCount: 1,
          contextRequirements: {},
        },
      ],
      () => new Date('2026-08-04T02:00:00.000Z'),
      undefined,
      undefined,
      30_000,
      'on',
      persistence,
    );

    for (const bar of minutes.slice(0, 4)) {
      await processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar));
    }

    const closing = await processor.process(
      CANDLE_FINALIZED_JOB_NAME,
      sealedPayload(minutes[4]),
    );

    expect(closing.outcome).toBe('completed');
    expect(closing.candidates.map((c) => c.period)).toEqual([1, 5]);
    expect(persistence.persist).not.toHaveBeenCalled();
    expect(persistence.persistBatch).toHaveBeenCalledTimes(1);
    expect(persistence.persistBatch).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ period: 1 }),
        expect.objectContaining({ period: 5 }),
      ]),
    );
    expect(persistence.publishGroupedDeliveries).toHaveBeenCalledWith([
      expect.objectContaining({ alertEventId: 301 }),
      expect.objectContaining({ alertEventId: 302 }),
    ]);
  });
});

function makeBar(timestamp: string, close: number): StrategyBar {
  return {
    securityId: 9,
    securityCode: '000001',
    source: 'tdx',
    period: 1,
    timestamp: new Date(timestamp),
    open: close,
    high: close,
    low: close,
    close,
    volume: null,
    amount: null,
    type: 'complete',
  };
}

function sealedPayload(bar: StrategyBar) {
  return {
    contractVersion: 1,
    securityId: bar.securityId,
    source: bar.source,
    period: '1m',
    triggerTime: bar.timestamp.toISOString(),
    outcome: 'sealed',
    triggerPrice: bar.close,
  };
}

function sequentialMarketData(...bars: StrategyBar[]) {
  const resolveRealtimeObservation = jest.fn();
  bars.forEach((bar) =>
    resolveRealtimeObservation.mockResolvedValueOnce({
      outcome: 'sealed',
      bar,
    }),
  );
  return {
    loadRealtimeWindow: jest.fn().mockResolvedValue({ bars: [] }),
    resolveRealtimeObservation,
  };
}

function modeProcessor(
  marketData: ReturnType<typeof sequentialMarketData>,
  mode: 'shadow' | 'on',
  persistence: {
    persist: jest.Mock;
    publishGroupedDeliveries: jest.Mock;
  },
  now: () => Date,
) {
  return new CandleFinalizedJobProcessor(
    marketData,
    () => [
      {
        definitionId: 3,
        versionId: 7,
        source: 'tdx',
        period: 1,
        ruleSnapshot: { field: 'k.close', operator: 'gt', value: 27 },
        kind: 'decision_flow',
        flow: LegacyStrategyCompiler.compileRuleToDecisionFlow(
          { field: 'k.close', operator: 'gt', value: 27 },
          'entry',
        ),
        requiredBarCount: 1,
        contextRequirements: {},
      },
    ],
    now,
    undefined,
    undefined,
    30_000,
    mode,
    persistence,
  );
}
