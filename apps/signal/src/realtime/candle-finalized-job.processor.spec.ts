import type { StrategyBar } from '@app/market-data';
import type { ShadowStrategyCandidate } from '@app/signal';
import { DataSource, Period, StrategySignalKind } from '@app/shared-data';
import type { SignalRegistryDefinition } from '../signal-registry.types';
import { CANDLE_FINALIZED_JOB_NAME } from '@app/contracts';
import {
  CandleFinalizedJobProcessor,
  RealtimeStrategyJobDeadlineExceededError,
} from './candle-finalized-job.processor';
import type {
  RealtimePortfolioDecisionOutput,
  RealtimePortfolioTriggerPort,
} from './portfolio';

function makeCandidate(
  overrides: Partial<ShadowStrategyCandidate> = {},
): ShadowStrategyCandidate {
  return {
    definitionId: 3,
    versionId: 7,
    securityId: 9,
    source: 'tdx',
    period: 1,
    signalKind: 'entry',
    signalTime: new Date('2026-08-04T06:44:00.000Z'),
    triggerPrice: 28,
    pivotTime: null,
    pivotPrice: null,
    signalType: 'PORTFOLIO_BUY_INTENT',
    barType: 'complete',
    decisionTrace: { eventCategory: 'BUY_INTENT' },
    contextSnapshot: { triggerPrice: 28 },
    ruleSnapshot: { field: 'k.close', operator: 'gt', value: 27 },
    ...overrides,
  };
}

function makePortfolioOutput(
  candidates: readonly ShadowStrategyCandidate[] = [],
  overrides: Partial<RealtimePortfolioDecisionOutput> = {},
): RealtimePortfolioDecisionOutput {
  return {
    mode: 'on',
    trigger: {
      securityId: 9,
      securityCode: '000001.SZ',
      source: 'tdx',
      barTimestampMs: new Date('2026-08-04T06:44:00.000Z').getTime(),
      effectiveMs: new Date('2026-08-04T06:45:00.000Z').getTime(),
      outcome: 'sealed',
    },
    ingestStatus: 'committed',
    steps: [],
    alphaSignals: [],
    exitSignals: [],
    fills: [],
    rejections: [],
    candidates,
    ...overrides,
  };
}

function makePortfolioHost(
  mode: 'shadow' | 'on' = 'shadow',
  onMinuteCandleTrigger?: jest.Mock,
): RealtimePortfolioTriggerPort & { onMinuteCandleTrigger: jest.Mock } {
  return {
    mode,
    onMinuteCandleTrigger:
      onMinuteCandleTrigger ??
      jest.fn().mockResolvedValue(makePortfolioOutput([], { mode })),
  };
}

describe('CandleFinalizedJobProcessor (single portfolio path)', () => {
  it('resolves one sealed observation and routes directly to RealtimePortfolioHostService', async () => {
    const bar = makeBar('2026-08-04T06:44:00.000Z', 28);
    const candidate = makeCandidate({ signalTime: bar.timestamp });
    const marketData = {
      resolveRealtimeObservation: jest
        .fn()
        .mockResolvedValue({ outcome: 'sealed', bar }),
    };
    const portfolioHost = makePortfolioHost(
      'on',
      jest.fn().mockResolvedValue(makePortfolioOutput([candidate])),
    );
    const persistence = {
      persist: jest.fn(async (c) => ({
        outcome: 'created' as const,
        alertEventId: 101,
        candidate: c,
      })),
      publishGroupedDeliveries: jest.fn(async () => undefined),
    };
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      portfolioHost,
      () => new Date('2026-08-04T07:00:00.000Z'),
      30_000,
      'on',
      persistence,
    );

    const result = await processor.process(
      CANDLE_FINALIZED_JOB_NAME,
      sealedPayload(bar),
    );

    expect(result.outcome).toBe('completed');
    expect(result.candidates).toEqual([candidate]);
    expect(marketData.resolveRealtimeObservation).toHaveBeenCalledTimes(1);
    expect(portfolioHost.onMinuteCandleTrigger).toHaveBeenCalledWith({
      trigger: expect.objectContaining({
        securityId: 9,
        source: 'tdx',
        period: 1,
        outcome: 'sealed',
      }),
      sealedBar: bar,
    });
    expect(persistence.persist).toHaveBeenCalledTimes(1);
    expect(persistence.publishGroupedDeliveries).toHaveBeenCalledTimes(1);
    expect(processor.diagnostics()).toMatchObject({
      groupCount: 1,
      rawBarCount: 1,
      derivedBarCount: 0,
      lastOutcome: 'evaluated_matched',
      lastPersistenceOutcome: 'created',
      acceptedTriggerTime: bar.timestamp.toISOString(),
      evaluationStarted: true,
      evaluated: true,
    });
  });

  it('does not read Redis for discarded triggers and still forwards discarded event to portfolioHost', async () => {
    const marketData = {
      resolveRealtimeObservation: jest.fn(),
    };
    const portfolioHost = makePortfolioHost('shadow');
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      portfolioHost,
      () => new Date('2026-08-04T07:00:00.000Z'),
    );

    const result = await processor.process(CANDLE_FINALIZED_JOB_NAME, {
      contractVersion: 1,
      securityId: 9,
      source: 'tdx',
      period: '1m',
      triggerTime: '2026-08-04T06:44:00.000Z',
      outcome: 'discarded',
      triggerPrice: null,
    });

    expect(result).toEqual({ outcome: 'completed', candidates: [] });
    expect(marketData.resolveRealtimeObservation).not.toHaveBeenCalled();
    expect(portfolioHost.onMinuteCandleTrigger).toHaveBeenCalledWith({
      trigger: expect.objectContaining({
        securityId: 9,
        outcome: 'discarded',
      }),
      sealedBar: null,
    });
    expect(processor.diagnostics()).toMatchObject({
      groupCount: 1,
      rawBarCount: 0,
      lastOutcome: 'evaluated_not_matched',
    });
  });

  it('safely skips sealed triggers when resolved bar is missing or lacks finite open without throwing TypeError', async () => {
    const marketData = {
      resolveRealtimeObservation: jest.fn().mockResolvedValue({
        outcome: 'sealed',
        bar: undefined,
      }),
    };
    const portfolioHost = makePortfolioHost('shadow');
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      portfolioHost,
      () => new Date('2026-08-04T07:00:00.000Z'),
    );

    const result = await processor.process(CANDLE_FINALIZED_JOB_NAME, {
      contractVersion: 1,
      securityId: 9,
      source: 'tdx',
      period: '1m',
      triggerTime: '2026-08-04T06:44:00.000Z',
      outcome: 'sealed',
      triggerPrice: 28,
    });

    expect(result).toEqual({
      outcome: 'skipped',
      reason: 'missing_bar_data',
      candidates: [],
    });
    expect(portfolioHost.onMinuteCandleTrigger).not.toHaveBeenCalled();
  });

  it('rejects unsupported jobs before market resolution', async () => {
    const marketData = { resolveRealtimeObservation: jest.fn() };
    const portfolioHost = makePortfolioHost('shadow');
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      portfolioHost,
      () => new Date('2026-08-04T07:00:00.000Z'),
    );

    await expect(
      processor.process('snapshot_update', { anything: true }),
    ).rejects.toThrow('unsupported strategy trigger job');
    expect(marketData.resolveRealtimeObservation).not.toHaveBeenCalled();
    expect(portfolioHost.onMinuteCandleTrigger).not.toHaveBeenCalled();
  });

  it('rejects future-day triggers before market resolution', async () => {
    const marketData = { resolveRealtimeObservation: jest.fn() };
    const portfolioHost = makePortfolioHost('shadow');
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      portfolioHost,
      () => new Date('2026-08-04T07:00:00.000Z'),
    );

    await expect(
      processor.process(
        CANDLE_FINALIZED_JOB_NAME,
        sealedPayload(makeBar('2026-08-05T01:30:00.000Z', 28)),
      ),
    ).rejects.toThrow('future day');
    expect(marketData.resolveRealtimeObservation).not.toHaveBeenCalled();
  });

  it('does not start Redis observation after the overall deadline', async () => {
    const marketData = { resolveRealtimeObservation: jest.fn() };
    const portfolioHost = makePortfolioHost('shadow');
    let call = 0;
    const times = [0, 1, 2, 2, 10];
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      portfolioHost,
      () => new Date(Date.UTC(2026, 7, 4, 7, 0, 0, times[call++] ?? 10)),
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
      resolveRealtimeObservation: jest
        .fn()
        .mockResolvedValue({ outcome: 'sealed', bar }),
    };
    const portfolioHost = makePortfolioHost('shadow');
    let call = 0;
    const times = [0, 1, 2, 3, 4, 10];
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      portfolioHost,
      () => new Date(Date.UTC(2026, 7, 4, 7, 0, 0, times[call++] ?? 10)),
      10,
    );

    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar)),
    ).rejects.toMatchObject({
      code: 'REALTIME_STRATEGY_JOB_DEADLINE_EXCEEDED',
      stage: 'redis_observation:after',
    });
    expect(marketData.resolveRealtimeObservation).toHaveBeenCalledTimes(1);
    expect(portfolioHost.onMinuteCandleTrigger).not.toHaveBeenCalled();
  });

  it('rejects a trigger price that conflicts with the sealed Redis candle or discarded observation', async () => {
    const bar = makeBar('2026-08-04T06:44:00.000Z', 28);
    const marketData = {
      resolveRealtimeObservation: jest
        .fn()
        .mockResolvedValueOnce({ outcome: 'sealed', bar })
        .mockResolvedValueOnce({
          outcome: 'discarded',
          securityId: 9,
          source: 'tdx',
          period: 1,
          timestamp: bar.timestamp,
        }),
    };
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      makePortfolioHost('shadow'),
      () => new Date('2026-08-04T07:00:00.000Z'),
    );

    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, {
        ...sealedPayload(bar),
        triggerPrice: 29,
      }),
    ).rejects.toThrow('conflicts with Redis candle close');

    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar)),
    ).rejects.toThrow('sealed trigger resolved to a discarded observation');
  });

  it('ignores identical finalization and rejects conflicting content', async () => {
    const bar = makeBar('2026-08-04T06:44:00.000Z', 28);
    const marketData = {
      resolveRealtimeObservation: jest
        .fn()
        .mockResolvedValueOnce({ outcome: 'sealed', bar })
        .mockResolvedValueOnce({ outcome: 'sealed', bar })
        .mockResolvedValueOnce({
          outcome: 'sealed',
          bar: { ...bar, high: 29 },
        }),
    };
    const portfolioHost = makePortfolioHost('shadow');
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      portfolioHost,
      () => new Date('2026-08-04T07:00:00.000Z'),
    );
    const payload = sealedPayload(bar);

    await processor.process(CANDLE_FINALIZED_JOB_NAME, payload);
    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, payload),
    ).resolves.toEqual({ outcome: 'completed', candidates: [] });
    expect(portfolioHost.onMinuteCandleTrigger).toHaveBeenCalledTimes(1);

    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, payload),
    ).rejects.toThrow('conflicting candle finalization identity');
  });

  it('expires a prior-day job before reading market data', async () => {
    const marketData = { resolveRealtimeObservation: jest.fn() };
    const portfolioHost = makePortfolioHost('shadow');
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      portfolioHost,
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
    expect(portfolioHost.onMinuteCandleTrigger).not.toHaveBeenCalled();
  });

  it('discards an older trigger after a newer terminal was accepted', async () => {
    const newer = makeBar('2026-08-04T06:44:00.000Z', 28);
    const marketData = {
      resolveRealtimeObservation: jest
        .fn()
        .mockResolvedValue({ outcome: 'sealed', bar: newer }),
    };
    const portfolioHost = makePortfolioHost('shadow');
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      portfolioHost,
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
    expect(portfolioHost.onMinuteCandleTrigger).toHaveBeenCalledTimes(1);
  });

  it('never writes DB or dispatches alerts in shadow mode while marking matched activity in diagnostics', async () => {
    const bar = makeBar('2026-08-04T06:43:00.000Z', 28);
    const marketData = sequentialMarketData(bar);
    const portfolioHost = makePortfolioHost(
      'shadow',
      jest.fn().mockResolvedValue(
        makePortfolioOutput([], {
          mode: 'shadow',
          alphaSignals: [{ strategyId: 'def-3-v7-p1' } as never],
        }),
      ),
    );
    const persistence = {
      persist: jest.fn(),
      publishGroupedDeliveries: jest.fn(),
    };
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      portfolioHost,
      () => new Date('2026-08-04T07:00:00.000Z'),
      30_000,
      'shadow',
      persistence,
    );

    const result = await processor.process(
      CANDLE_FINALIZED_JOB_NAME,
      sealedPayload(bar),
    );

    expect(result).toEqual({ outcome: 'completed', candidates: [] });
    expect(portfolioHost.onMinuteCandleTrigger).toHaveBeenCalledTimes(1);
    expect(persistence.persist).not.toHaveBeenCalled();
    expect(persistence.publishGroupedDeliveries).not.toHaveBeenCalled();
    expect(processor.diagnostics().lastOutcome).toBe('evaluated_matched');
  });

  it('throws in on mode when candidates exist but persistence is unavailable', async () => {
    const bar = makeBar('2026-08-04T06:44:00.000Z', 28);
    const processor = new CandleFinalizedJobProcessor(
      sequentialMarketData(bar),
      makePortfolioHost(
        'on',
        jest.fn().mockResolvedValue(makePortfolioOutput([makeCandidate()])),
      ),
      () => new Date('2026-08-04T07:00:00.000Z'),
      30_000,
      'on',
    );

    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar)),
    ).rejects.toThrow('on-mode live strategy persistence is unavailable');
  });

  it('clears cursors and records rollover on the first trigger of a new Shanghai day', async () => {
    const first = makeBar('2026-08-04T06:44:00.000Z', 28);
    const nextDay = makeBar('2026-08-05T01:30:00.000Z', 29);
    let now = new Date('2026-08-04T07:00:00.000Z');
    const observability = {
      recordTradingDayRollover: jest.fn(),
      recordConsumerRemoval: jest.fn(),
    };
    const processor = new CandleFinalizedJobProcessor(
      sequentialMarketData(first, nextDay),
      makePortfolioHost('shadow'),
      () => now,
      30_000,
      'shadow',
      undefined,
      observability,
    );

    await processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(first));
    expect(processor.diagnostics().rawBarCount).toBe(1);

    now = new Date('2026-08-05T02:00:00.000Z');
    await processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(nextDay));
    expect(observability.recordTradingDayRollover).toHaveBeenCalledTimes(1);
    expect(processor.diagnostics().rawBarCount).toBe(1);
  });

  it('releases listener-bound cursor memory when a series leaves the registry while retaining external context series', async () => {
    const bar = makeBar('2026-08-04T06:44:00.000Z', 28);
    const extBar: StrategyBar = {
      ...bar,
      securityId: 77,
      securityCode: '880003',
    };
    const marketData = {
      resolveRealtimeObservation: jest
        .fn()
        .mockResolvedValueOnce({ outcome: 'sealed', bar })
        .mockResolvedValueOnce({ outcome: 'sealed', bar: extBar })
        .mockResolvedValueOnce({
          outcome: 'sealed',
          bar: makeBar('2026-08-04T06:45:00.000Z', 29),
        }),
    };
    const observability = {
      recordTradingDayRollover: jest.fn(),
      recordConsumerRemoval: jest.fn(),
    };
    const portfolioHost = makePortfolioHost('shadow');
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      portfolioHost,
      () => new Date('2026-08-04T07:00:00.000Z'),
      30_000,
      'shadow',
      undefined,
      observability,
    );
    await processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar));
    await processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(extBar));
    expect(processor.diagnostics().groupCount).toBe(2);

    // Registry keeps only definition with securityId=10 and external securityId=77 -> evicts 9, keeps 77
    const def: SignalRegistryDefinition = {
      definitionId: 1,
      versionId: 1,
      signalKind: StrategySignalKind.ENTRY,
      targetUniverse: ['600000.SH'],
      securityIds: new Set([10]),
      periods: [Period.FIVE_MIN],
      sources: [DataSource.TDX],
      executionPlan: {
        kind: 'decision_flow',
        flow: { id: 't', type: 'TERMINAL', action: 'ABORT', reason: 'noop' },
        requiredBarCount: 1,
        contextRequirements: {},
        externalContextRequirements: [
          { securityCode: '880003', securityId: 77, period: 1440, minBars: 5 },
        ],
        sourceKind: 'decision_flow',
      },
      ruleSnapshot: {},
    };
    processor.reconcileRegistry({
      generation: 1,
      definitions: new Map([[1, def]]),
    });

    expect(observability.recordConsumerRemoval).toHaveBeenCalledWith(1);
    expect(processor.diagnostics().groupCount).toBe(1);

    // Emptying registry drops remaining cursor
    processor.reconcileRegistry({
      generation: 2,
      definitions: new Map(),
    });
    expect(observability.recordConsumerRemoval).toHaveBeenLastCalledWith(1);
    expect(processor.diagnostics().groupCount).toBe(0);

    const bar2 = makeBar('2026-08-04T06:45:00.000Z', 29);
    const result = await processor.process(
      CANDLE_FINALIZED_JOB_NAME,
      sealedPayload(bar2),
    );
    expect(result.outcome).toBe('completed');
    expect(processor.diagnostics().groupCount).toBe(1);
  });

  it('retries cleanly after transient persistence failure without re-invoking portfolioHost or duplicating committed candidates', async () => {
    const bar = makeBar('2026-08-04T01:34:00.000Z', 35);
    const cand1 = makeCandidate({
      definitionId: 3,
      period: 1,
      signalTime: bar.timestamp,
      triggerPrice: 35,
    });
    const cand2 = makeCandidate({
      definitionId: 4,
      period: 5,
      signalTime: new Date('2026-08-04T01:35:00.000Z'),
      triggerPrice: 35,
    });
    const marketData = sequentialMarketData(bar, bar, bar);
    const dbLockTimeout = new Error('Lock wait timeout exceeded');
    const persistence = {
      persist: jest
        .fn()
        .mockImplementationOnce(async (candidate) => ({
          outcome: 'created' as const,
          alertEventId: 201,
          candidate,
        }))
        .mockRejectedValueOnce(dbLockTimeout)
        .mockImplementationOnce(async (candidate) => ({
          outcome: 'created' as const,
          alertEventId: 202,
          candidate,
        })),
      publishGroupedDeliveries: jest.fn(async () => undefined),
    };
    const portfolioHost = makePortfolioHost(
      'on',
      jest
        .fn()
        .mockResolvedValue(makePortfolioOutput([cand1, cand2], { mode: 'on' })),
    );
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      portfolioHost,
      () => new Date('2026-08-04T02:00:00.000Z'),
      30_000,
      'on',
      persistence,
    );

    // Attempt 1 fails transiently during persistence of candidate 2
    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar)),
    ).rejects.toBe(dbLockTimeout);
    expect(persistence.publishGroupedDeliveries).not.toHaveBeenCalled();
    expect(processor.diagnostics().lastPersistenceOutcome).toBe('failed');

    // Attempt 2 retries the exact same trigger: portfolioHost is NOT re-called, candidate 1 is cached, candidate 2 persists
    const retried = await processor.process(
      CANDLE_FINALIZED_JOB_NAME,
      sealedPayload(bar),
    );
    expect(retried.outcome).toBe('completed');
    expect(retried.candidates.map((c) => c.period)).toEqual([1, 5]);
    expect(portfolioHost.onMinuteCandleTrigger).toHaveBeenCalledTimes(1);
    expect(persistence.persist).toHaveBeenCalledTimes(3);
    expect(persistence.publishGroupedDeliveries).toHaveBeenCalledTimes(1);
    expect(persistence.publishGroupedDeliveries).toHaveBeenCalledWith([
      expect.objectContaining({ alertEventId: 201 }),
      expect.objectContaining({ alertEventId: 202 }),
    ]);

    // Attempt 3 after successful commit is idempotently ignored
    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar)),
    ).resolves.toEqual({ outcome: 'completed', candidates: [] });
  });

  it('rejects conflicting candle finalization identity on uncommitted retry', async () => {
    const bar = makeBar('2026-08-04T06:44:00.000Z', 28);
    const conflictingBar = { ...bar, high: 99 };
    const marketData = {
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
    const processor = new CandleFinalizedJobProcessor(
      marketData,
      makePortfolioHost(
        'on',
        jest.fn().mockResolvedValue(makePortfolioOutput([makeCandidate()])),
      ),
      () => new Date('2026-08-04T07:00:00.000Z'),
      30_000,
      'on',
      persistence,
    );

    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar)),
    ).rejects.toBe(failure);

    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar)),
    ).rejects.toThrow('conflicting candle finalization identity');
  });

  it('uses persistBatch once when multiple candidates fire in a trigger and tolerates best-effort delivery handoff failure', async () => {
    const bar = makeBar('2026-08-04T01:34:00.000Z', 35);
    const cand1 = makeCandidate({ period: 1, triggerPrice: 35 });
    const cand2 = makeCandidate({ period: 5, triggerPrice: 35 });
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
      publishGroupedDeliveries: jest
        .fn()
        .mockRejectedValueOnce(new Error('redis temporarily unreachable')),
    };
    const processor = new CandleFinalizedJobProcessor(
      sequentialMarketData(bar),
      makePortfolioHost(
        'on',
        jest.fn().mockResolvedValue(makePortfolioOutput([cand1, cand2])),
      ),
      () => new Date('2026-08-04T02:00:00.000Z'),
      30_000,
      'on',
      persistence,
    );

    const closing = await processor.process(
      CANDLE_FINALIZED_JOB_NAME,
      sealedPayload(bar),
    );

    expect(closing.outcome).toBe('completed');
    expect(closing.candidates.map((c) => c.period)).toEqual([1, 5]);
    expect(persistence.persist).not.toHaveBeenCalled();
    expect(persistence.persistBatch).toHaveBeenCalledTimes(1);
    expect(persistence.publishGroupedDeliveries).toHaveBeenCalledWith([
      expect.objectContaining({ alertEventId: 301 }),
      expect.objectContaining({ alertEventId: 302 }),
    ]);
  });

  it('clears pendingCommit after persistBatch rollback so BullMQ retry re-evaluates and keeps memory aligned with postStepCheckpoint', async () => {
    const bar = makeBar('2026-08-04T01:34:00.000Z', 35);
    const cand1 = makeCandidate({ period: 1, triggerPrice: 35 });
    const cand2 = makeCandidate({ period: 5, triggerPrice: 35 });
    const preCkpt = { schemaVersion: 1, manifestHash: 'h-pre' } as never;
    const postCkpt = { schemaVersion: 1, manifestHash: 'h-post' } as never;
    const checkpointWriteInput = {
      portfolioId: 'default',
      schemaVersion: 1,
      manifestHash: 'h-post',
      lastCommittedEffectiveMs: 1_700_000_000_000,
      tradingDay: '2026-08-04',
      checkpointJson: '{"state":"post"}',
    };

    let memoryState: 'pre' | 'post' = 'pre';
    const onMinuteCandleTrigger = jest.fn(async () => {
      memoryState = 'post';
      return makePortfolioOutput([cand1, cand2], {
        mode: 'on',
        hasStateChange: true,
        preStepCheckpoint: preCkpt,
        postStepCheckpoint: postCkpt,
        checkpointWriteInput,
      });
    });
    const rollbackToCheckpoint = jest.fn((ckpt) => {
      if (ckpt === preCkpt) {
        memoryState = 'pre';
      }
    });
    const committedCheckpoints: unknown[] = [];
    const persistBatch = jest
      .fn()
      .mockRejectedValueOnce(new Error('mysql deadlock'))
      .mockImplementationOnce(
        async (
          candidates: readonly ShadowStrategyCandidate[],
          opts?: { readonly checkpoint?: unknown },
        ) => {
          committedCheckpoints.push(opts?.checkpoint);
          return candidates.map((candidate, idx) => ({
            outcome: 'created' as const,
            alertEventId: 401 + idx,
            candidate,
          }));
        },
      );
    const publishGroupedDeliveries = jest.fn(async () => undefined);

    const processor = new CandleFinalizedJobProcessor(
      sequentialMarketData(bar, bar),
      {
        mode: 'on',
        onMinuteCandleTrigger,
        rollbackToCheckpoint,
      },
      () => new Date('2026-08-04T02:00:00.000Z'),
      30_000,
      'on',
      {
        persist: jest.fn(),
        persistBatch,
        publishGroupedDeliveries,
      },
    );

    // Attempt 1 fails on persistBatch -> rolls back memory to pre and clears pendingCommit
    await expect(
      processor.process(CANDLE_FINALIZED_JOB_NAME, sealedPayload(bar)),
    ).rejects.toThrow('mysql deadlock');
    expect(rollbackToCheckpoint).toHaveBeenCalledTimes(1);
    expect(rollbackToCheckpoint).toHaveBeenCalledWith(preCkpt);
    expect(memoryState).toBe('pre');
    expect(publishGroupedDeliveries).not.toHaveBeenCalled();

    // Attempt 2 retries same job -> re-runs onMinuteCandleTrigger so memory advances to post before committing
    const retryResult = await processor.process(
      CANDLE_FINALIZED_JOB_NAME,
      sealedPayload(bar),
    );
    expect(retryResult.outcome).toBe('completed');
    expect(onMinuteCandleTrigger).toHaveBeenCalledTimes(2);
    expect(persistBatch).toHaveBeenCalledTimes(2);
    expect(memoryState).toBe('post');
    expect(committedCheckpoints).toEqual([checkpointWriteInput]);
    expect(publishGroupedDeliveries).toHaveBeenCalledTimes(1);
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
    resolveRealtimeObservation,
  };
}
