import type { RealtimePortfolioMode, RealtimeStrategyMode } from '@app/config';
import type { BaseHealthVo, HealthStatus } from '@app/transport';

export interface SignalPortfolioHealthVo {
  readonly mode: RealtimePortfolioMode;
  readonly hydrated: boolean;
  readonly stepCount: number;
  readonly fillCount: number;
  readonly duplicateCount: number;
  readonly outOfOrderCount: number;
  readonly activeLockoutCount: number;
  readonly hasPendingNextBarBatch: boolean;
  readonly reconciliationMismatchCount: number;
  readonly lastHydratedAt: string | null;
  readonly lastFailureCode: string | null;
}

export interface SignalHealthVo extends BaseHealthVo {
  status: HealthStatus;
  service: 'signal';
  instance: 'signal';
  timestamp: string;
  realtimeMode: RealtimeStrategyMode;
  registry: {
    ready: boolean;
    generation: number;
    definitionCount: number;
    executionPlanCount: number;
    lastRefreshAt: string | null;
    lastRefreshOutcome: 'success' | 'failed' | null;
    lastFailureCode: string | null;
  };
  marketData: {
    state: 'off' | 'ready' | 'error';
    lastTriggerTime: string | null;
    lastAcceptedAt: string | null;
    windowGroupCount: number;
    rawBarCount: number;
    derivedBarCount: number;
    lastFailureCode: string | null;
  };
  queue: {
    state: 'off' | 'ready' | 'reconnecting' | 'error';
    workerRunning: boolean;
    concurrency: 1;
    activeCount: number;
    processedCount: number;
    failedCount: number;
    lastProcessedAt: string | null;
    lastOutcome:
      | 'completed'
      | 'failed'
      | 'expired_trading_day'
      | 'out_of_order_trigger_discarded'
      | null;
    lastFailureCode: string | null;
  };
  preMarketWarmup: {
    state: 'off' | 'ready' | 'partial' | 'error';
    warmedAt: string | null;
    anchorTradingDay: string | null;
    total: number;
    succeeded: number;
    skipped: number;
    failed: number;
    lastFailureCode: string | null;
  };
  evaluation: {
    state: 'off' | 'idle' | 'running' | 'error';
    lastEvaluatedAt: string | null;
    lastOutcome:
      | 'evaluated_matched'
      | 'evaluated_not_matched'
      | 'unavailable'
      | 'failed'
      | null;
    lastPersistenceOutcome: 'created' | 'duplicate_skipped' | 'failed' | null;
    lastFailureCode: string | null;
  };
  runtime: {
    processStartedAt: string;
    heapUsedBytes: number;
    heapTotalBytes: number;
    rssBytes: number;
    heapHighWaterBytes: number;
    gcCount: number;
    gcPauseSeconds: number;
    consumerRemovalCount: number;
    tradingDayRolloverCount: number;
    lastCleanupOutcome: 'consumer_removed' | 'trading_day_rolled_over' | null;
  };
  portfolio?: SignalPortfolioHealthVo;
}
