import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  resolveRealtimePortfolioMode,
  resolveRealtimeStrategyMode,
  type RealtimePortfolioMode,
  type RealtimeStrategyMode,
} from '@app/config';
import type { SignalHealthVo, SignalPortfolioHealthVo } from './health.vo';
import { RuntimeObservabilityService } from '../observability/runtime-observability.service';

const PORTFOLIO_OFF_MODE: RealtimePortfolioMode = 'off';

@Injectable()
export class HealthStateService {
  private readonly runtime: RuntimeObservabilityService;

  constructor(
    // Explicit @Inject preserves DI metadata even under ts-loader transpileOnly;
    // @Optional + fallback keeps isolated 0-arg unit test instantiation working.
    @Optional()
    @Inject(RuntimeObservabilityService)
    runtime?: RuntimeObservabilityService,
  ) {
    this.runtime = runtime ?? new RuntimeObservabilityService();
  }
  private readonly realtimeMode: RealtimeStrategyMode =
    resolveRealtimeStrategyMode(process.env.REALTIME_STRATEGY_MODE);
  private portfolio: SignalPortfolioHealthVo | undefined =
    initialPortfolioHealthState(
      resolveRealtimePortfolioMode(process.env.REALTIME_PORTFOLIO_MODE),
    );
  private registry: SignalHealthVo['registry'] = {
    ready: false,
    generation: 0,
    definitionCount: 0,
    executionPlanCount: 0,
    lastRefreshAt: null,
    lastRefreshOutcome: null,
    lastFailureCode: null,
  };
  private marketData: SignalHealthVo['marketData'] = {
    state: this.realtimeMode === 'off' ? 'off' : 'ready',
    lastTriggerTime: null,
    lastAcceptedAt: null,
    windowGroupCount: 0,
    rawBarCount: 0,
    derivedBarCount: 0,
    lastFailureCode: null,
  };
  private queue: SignalHealthVo['queue'] = {
    state: this.realtimeMode === 'off' ? 'off' : 'ready',
    workerRunning: false,
    concurrency: 1,
    activeCount: 0,
    processedCount: 0,
    failedCount: 0,
    lastProcessedAt: null,
    lastOutcome: null,
    lastFailureCode: null,
  };
  private evaluation: SignalHealthVo['evaluation'] = {
    state: this.realtimeMode === 'off' ? 'off' : 'idle',
    lastEvaluatedAt: null,
    lastOutcome: null,
    lastPersistenceOutcome: null,
    lastFailureCode: null,
  };
  private preMarketWarmup: SignalHealthVo['preMarketWarmup'] = {
    state: 'off',
    warmedAt: null,
    anchorTradingDay: null,
    total: 0,
    succeeded: 0,
    skipped: 0,
    failed: 0,
    lastFailureCode: null,
  };

  recordRegistrySuccess(
    generation: number,
    definitionCount: number,
    executionPlanCount: number,
    refreshedAt: string,
  ): void {
    this.registry = {
      ready: true,
      generation,
      definitionCount,
      executionPlanCount,
      lastRefreshAt: refreshedAt,
      lastRefreshOutcome: 'success',
      lastFailureCode: null,
    };
  }

  recordRegistryFailure(failureCode: string, failedAt: string): void {
    this.registry = {
      ...this.registry,
      lastRefreshAt: failedAt,
      lastRefreshOutcome: 'failed',
      lastFailureCode: failureCode,
    };
  }

  recordWorkerRunning(running: boolean): void {
    this.queue = { ...this.queue, workerRunning: running };
  }

  recordJobStarted(): void {
    this.queue = {
      ...this.queue,
      state: 'ready',
      activeCount: this.queue.activeCount + 1,
    };
    this.evaluation = { ...this.evaluation, state: 'running' };
  }

  recordJobSucceeded(input: {
    acceptedAt: string;
    outcome: Exclude<SignalHealthVo['queue']['lastOutcome'], 'failed' | null>;
    acceptedTriggerTime: string | null;
    evaluated: boolean;
    windowGroupCount: number;
    rawBarCount: number;
    derivedBarCount: number;
    evaluationOutcome: Exclude<
      SignalHealthVo['evaluation']['lastOutcome'],
      'failed'
    >;
    persistenceOutcome: SignalHealthVo['evaluation']['lastPersistenceOutcome'];
  }): void {
    this.queue = {
      ...this.queue,
      activeCount: Math.max(0, this.queue.activeCount - 1),
      processedCount: this.queue.processedCount + 1,
      lastProcessedAt: input.acceptedAt,
      lastOutcome: input.outcome,
      lastFailureCode: null,
    };
    if (input.acceptedTriggerTime !== null) {
      this.marketData = {
        ...this.marketData,
        state: 'ready',
        lastTriggerTime: input.acceptedTriggerTime,
        lastAcceptedAt: input.acceptedAt,
        windowGroupCount: input.windowGroupCount,
        rawBarCount: input.rawBarCount,
        derivedBarCount: input.derivedBarCount,
        lastFailureCode: null,
      };
    }
    this.evaluation = {
      ...this.evaluation,
      state: 'idle',
      ...(input.evaluated
        ? {
            lastEvaluatedAt: input.acceptedAt,
            lastOutcome: input.evaluationOutcome,
            lastPersistenceOutcome: input.persistenceOutcome,
          }
        : {}),
      lastFailureCode: null,
    };
  }

  recordJobFailed(input: {
    failureCode: string;
    failedAt: string;
    acceptedTriggerTime: string | null;
    evaluationStarted: boolean;
    windowGroupCount: number;
    rawBarCount: number;
    derivedBarCount: number;
    persistenceOutcome: SignalHealthVo['evaluation']['lastPersistenceOutcome'];
  }): void {
    this.queue = {
      ...this.queue,
      state: 'error',
      activeCount: Math.max(0, this.queue.activeCount - 1),
      processedCount: this.queue.processedCount + 1,
      failedCount: this.queue.failedCount + 1,
      lastProcessedAt: input.failedAt,
      lastOutcome: 'failed',
      lastFailureCode: input.failureCode,
    };
    if (input.acceptedTriggerTime !== null) {
      this.marketData = {
        ...this.marketData,
        lastTriggerTime: input.acceptedTriggerTime,
        lastAcceptedAt: input.failedAt,
        windowGroupCount: input.windowGroupCount,
        rawBarCount: input.rawBarCount,
        derivedBarCount: input.derivedBarCount,
      };
    }
    this.evaluation = input.evaluationStarted
      ? {
          ...this.evaluation,
          state: 'error',
          lastEvaluatedAt: input.failedAt,
          lastOutcome: 'failed',
          lastPersistenceOutcome: input.persistenceOutcome,
          lastFailureCode: input.failureCode,
        }
      : { ...this.evaluation, state: 'idle' };
  }

  snapshot(): SignalHealthVo {
    return {
      status: 'ok',
      service: 'signal',
      instance: 'signal',
      timestamp: new Date().toISOString(),
      realtimeMode: this.realtimeMode,
      registry: { ...this.registry },
      marketData: { ...this.marketData },
      queue: { ...this.queue },
      evaluation: { ...this.evaluation },
      preMarketWarmup: { ...this.preMarketWarmup },
      runtime: this.runtime.snapshot(),
      ...(this.portfolio ? { portfolio: { ...this.portfolio } } : {}),
    };
  }

  recordPortfolioState(state: SignalPortfolioHealthVo): void {
    this.portfolio = { ...state };
  }

  /** 盘前预热结果上屏：失败只记有界原因，绝不置服务 unready。 */
  recordPreMarketWarmup(
    report: Readonly<{
      total: number;
      succeeded: number;
      skipped: number;
      failed: number;
      failedTargets: readonly { reason: string }[];
    }>,
    warmedAt: string,
    anchorTradingDay: string,
  ): void {
    this.preMarketWarmup = {
      state:
        report.failed > 0
          ? report.succeeded > 0
            ? 'partial'
            : 'error'
          : 'ready',
      warmedAt,
      anchorTradingDay,
      total: report.total,
      succeeded: report.succeeded,
      skipped: report.skipped,
      failed: report.failed,
      lastFailureCode: report.failedTargets[0]?.reason ?? null,
    };
  }
}

function initialPortfolioHealthState(
  mode: RealtimePortfolioMode,
): SignalPortfolioHealthVo | undefined {
  if (mode === PORTFOLIO_OFF_MODE) {
    return undefined;
  }
  return {
    mode,
    hydrated: false,
    stepCount: 0,
    fillCount: 0,
    duplicateCount: 0,
    outOfOrderCount: 0,
    activeLockoutCount: 0,
    hasPendingNextBarBatch: false,
    reconciliationMismatchCount: 0,
    lastHydratedAt: null,
    lastFailureCode: null,
  };
}
