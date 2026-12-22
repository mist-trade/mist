import { Logger } from '@nestjs/common';
import type {
  StrategyBar,
  StrategyRealtimeMarketDataPort,
} from '@app/market-data';
import {
  CANDLE_FINALIZED_JOB_NAME,
  STRATEGY_TRIGGER_JOB_TIMEOUT_MS,
  decodeCandleFinalizedTriggerV1,
  toStrategyTrigger,
} from '@app/contracts';
import { REALTIME_STRATEGY_PERIODS } from '@app/strategy';
import type { ShadowStrategyCandidate } from '@app/signal';
import type {
  SignalRegistryDefinition,
  SignalRegistryExecutionPlan,
  SignalRegistrySnapshot,
} from '../signal-registry.types';
import {
  type LiveStrategyPersistenceOutcome,
  type LiveStrategyPersistenceResult,
  LiveStrategyPersistenceService,
  type PortfolioCheckpointWriteInput,
} from './live-strategy-persistence.service';
import type { EngineStateCheckpointV1 } from '@app/portfolio-engine';
import type { RuntimeObservabilityService } from '../observability/runtime-observability.service';
import { formatShanghaiDateString } from '@app/timezone';
import {
  PORTFOLIO_DECISION_OUTCOME_MATCHED,
  PORTFOLIO_DECISION_OUTCOME_NOT_MATCHED,
  PORTFOLIO_MODE_ON,
  PORTFOLIO_MODE_SHADOW,
  REALTIME_SOURCE_QMT,
  REALTIME_SOURCE_TDX,
  TRIGGER_OUTCOME_SEALED,
  type RealtimePortfolioTriggerPort,
} from './portfolio';

const STAGE_TRADING_DAY_BEFORE = 'trading_day_validation:before';
const STAGE_TRADING_DAY_AFTER = 'trading_day_validation:after';
const STAGE_REDIS_OBSERVATION = 'redis_observation';
const STAGE_ANALYSIS_EVALUATION = 'analysis_evaluation';
const STAGE_PERSISTENCE = 'persistence';
const STAGE_SUFFIX_BEFORE = 'before';
const STAGE_SUFFIX_AFTER = 'after';
const DEADLINE_EXCEEDED_ERROR_CODE = 'REALTIME_STRATEGY_JOB_DEADLINE_EXCEEDED';
const DEADLINE_EXCEEDED_ERROR_NAME = 'RealtimeStrategyJobDeadlineExceededError';
const OUTCOME_COMPLETED = 'completed' as const;
const OUTCOME_EXPIRED_TRADING_DAY = 'expired_trading_day' as const;
const OUTCOME_OUT_OF_ORDER_DISCARDED =
  'out_of_order_trigger_discarded' as const;
const OUTCOME_SKIPPED = 'skipped' as const;
const REASON_MISSING_BAR_DATA = 'missing_bar_data' as const;
const PERSISTENCE_OUTCOME_FAILED = 'failed' as const;
const CURSOR_KEY_SEP = '\u0000';
const CANDIDATE_KEY_PREFIX = '0:';
const SUPPORTED_REALTIME_PERIODS: ReadonlySet<number> = new Set<number>(
  REALTIME_STRATEGY_PERIODS,
);

export type CandleFinalizedJobOutcome =
  | typeof OUTCOME_COMPLETED
  | typeof OUTCOME_EXPIRED_TRADING_DAY
  | typeof OUTCOME_OUT_OF_ORDER_DISCARDED
  | typeof OUTCOME_SKIPPED;

export interface CandleFinalizedJobResult {
  readonly outcome: CandleFinalizedJobOutcome;
  readonly reason?: string;
  readonly candidates: readonly ShadowStrategyCandidate[];
}

export class RealtimeStrategyJobDeadlineExceededError extends Error {
  readonly code = DEADLINE_EXCEEDED_ERROR_CODE;

  constructor(readonly stage: string) {
    super(`realtime strategy job deadline exceeded at ${stage}`);
    this.name = DEADLINE_EXCEEDED_ERROR_NAME;
  }
}

interface FinalizationCursor {
  readonly timestampMs: number;
  readonly outcome: 'sealed' | 'discarded';
  readonly bar: StrategyBar | null;
}

interface PendingFinalizationCommit {
  readonly timestampMs: number;
  readonly outcome: 'sealed' | 'discarded';
  readonly bar: StrategyBar | null;
  evaluatedCandidates: readonly ShadowStrategyCandidate[] | null;
  hasMatchedActivity: boolean;
  hasStateChange: boolean;
  preStepCheckpoint: EngineStateCheckpointV1 | null;
  checkpointWriteInput: PortfolioCheckpointWriteInput | null;
  readonly persistedByCandidate: Map<string, LiveStrategyPersistenceResult>;
}

/**
 * 唯一实时 1m 封存任务处理器：
 * 消费 `CandleFinalizedTriggerV1` -> 校验交易日/单调游标/Redis 封存事实 ->
 * 统一路由 `RealtimePortfolioHostService.onMinuteCandleTrigger()` ->
 * `REALTIME_STRATEGY_MODE === 'on'` 时经 `LiveStrategyPersistenceService` 落库并分组派发。
 */
export class CandleFinalizedJobProcessor {
  private readonly logger = new Logger(CandleFinalizedJobProcessor.name);
  private readonly cursors = new Map<string, FinalizationCursor>();
  private readonly pendingCommits = new Map<
    string,
    PendingFinalizationCommit
  >();
  private activeTradingDay: string | null = null;
  private acceptedRawBarCount = 0;
  private lastPersistenceOutcome:
    | LiveStrategyPersistenceOutcome
    | typeof PERSISTENCE_OUTCOME_FAILED
    | null = null;
  private lastJobAcceptedTriggerTime: string | null = null;
  private lastJobEvaluationStarted = false;
  private lastJobEvaluated = false;
  private lastPortfolioOutcome:
    | typeof PORTFOLIO_DECISION_OUTCOME_MATCHED
    | typeof PORTFOLIO_DECISION_OUTCOME_NOT_MATCHED
    | null = null;

  constructor(
    private readonly marketData: Pick<
      StrategyRealtimeMarketDataPort,
      'resolveRealtimeObservation'
    >,
    private readonly portfolioHost: RealtimePortfolioTriggerPort,
    private readonly now: () => Date,
    private readonly jobTimeoutMs = STRATEGY_TRIGGER_JOB_TIMEOUT_MS,
    private readonly mode:
      | typeof PORTFOLIO_MODE_SHADOW
      | typeof PORTFOLIO_MODE_ON = PORTFOLIO_MODE_SHADOW,
    private readonly persistence?: Pick<
      LiveStrategyPersistenceService,
      'persist' | 'publishGroupedDeliveries'
    > &
      Partial<
        Pick<
          LiveStrategyPersistenceService,
          'persistBatch' | 'savePortfolioCheckpoint'
        >
      >,
    private readonly runtimeObservability?: Pick<
      RuntimeObservabilityService,
      'recordTradingDayRollover' | 'recordConsumerRemoval'
    >,
  ) {}

  async process(
    jobName: string,
    data: unknown,
  ): Promise<CandleFinalizedJobResult> {
    this.lastJobAcceptedTriggerTime = null;
    this.lastJobEvaluationStarted = false;
    this.lastJobEvaluated = false;
    this.lastPortfolioOutcome = null;
    this.lastPersistenceOutcome = null;
    const deadlineAt = this.now().getTime() + this.jobTimeoutMs;
    if (jobName !== CANDLE_FINALIZED_JOB_NAME) {
      throw new TypeError(`unsupported strategy trigger job: ${jobName}`);
    }
    const payload = decodeCandleFinalizedTriggerV1(data);
    const trigger = toStrategyTrigger(payload);
    this.assertWithinDeadline(deadlineAt, STAGE_TRADING_DAY_BEFORE);
    const tradingDay = shanghaiDay(trigger.timestamp);
    const currentDay = shanghaiDay(this.now());
    if (tradingDay < currentDay) {
      return completed(OUTCOME_EXPIRED_TRADING_DAY);
    }
    if (tradingDay > currentDay) {
      throw new RangeError('candle_finalized triggerTime is in the future day');
    }
    this.assertWithinDeadline(deadlineAt, STAGE_TRADING_DAY_AFTER);
    if (this.activeTradingDay !== tradingDay) {
      if (this.activeTradingDay !== null) {
        this.runtimeObservability?.recordTradingDayRollover();
      }
      this.activeTradingDay = tradingDay;
      this.cursors.clear();
      this.pendingCommits.clear();
      this.acceptedRawBarCount = 0;
    }

    const cursorKey = `${trigger.securityId}${CURSOR_KEY_SEP}${trigger.source}`;
    const triggerMs = trigger.timestamp.getTime();
    const prior = this.cursors.get(cursorKey);
    const pendingPrior = this.pendingCommits.get(cursorKey);
    if (
      (prior && triggerMs < prior.timestampMs) ||
      (pendingPrior && triggerMs < pendingPrior.timestampMs)
    ) {
      return completed(OUTCOME_OUT_OF_ORDER_DISCARDED);
    }

    let sealedBar: StrategyBar | null = null;
    if (payload.outcome === TRIGGER_OUTCOME_SEALED) {
      if (payload.triggerPrice == null) {
        this.logger?.warn?.(
          `skipping sealed candle_finalized job with missing triggerPrice securityId=${trigger.securityId} source=${trigger.source} triggerTime=${trigger.timestamp.toISOString()}`,
        );
        return skipped(REASON_MISSING_BAR_DATA);
      }
      const triggerPrice = payload.triggerPrice;
      sealedBar = await this.runStage(deadlineAt, STAGE_REDIS_OBSERVATION, () =>
        this.resolveSealed(trigger, triggerPrice),
      );
      if (sealedBar === null) {
        return skipped(REASON_MISSING_BAR_DATA);
      }
    }
    if (prior && triggerMs === prior.timestampMs) {
      if (sameFinalizationIdentity(prior, trigger.outcome, sealedBar)) {
        return Object.freeze({
          outcome: OUTCOME_COMPLETED,
          candidates: Object.freeze([]),
        });
      }
      throw new Error('conflicting candle finalization identity');
    }

    let pendingCommit: PendingFinalizationCommit;
    if (pendingPrior && triggerMs === pendingPrior.timestampMs) {
      if (!sameFinalizationIdentity(pendingPrior, trigger.outcome, sealedBar)) {
        throw new Error('conflicting candle finalization identity');
      }
      pendingCommit = pendingPrior;
    } else {
      pendingCommit = {
        timestampMs: triggerMs,
        outcome: trigger.outcome,
        bar: sealedBar,
        evaluatedCandidates: null,
        hasMatchedActivity: false,
        hasStateChange: false,
        preStepCheckpoint: null,
        checkpointWriteInput: null,
        persistedByCandidate: new Map(),
      };
      this.pendingCommits.set(cursorKey, pendingCommit);
    }
    this.lastJobAcceptedTriggerTime = trigger.timestamp.toISOString();

    this.lastJobEvaluationStarted = true;
    let portfolioCandidates = pendingCommit.evaluatedCandidates;
    if (portfolioCandidates === null) {
      const portfolioOutput = await this.runStage(
        deadlineAt,
        STAGE_ANALYSIS_EVALUATION,
        () =>
          this.portfolioHost.onMinuteCandleTrigger({
            trigger,
            sealedBar,
          }),
      );
      portfolioCandidates = portfolioOutput?.candidates ?? [];
      pendingCommit.evaluatedCandidates = portfolioCandidates;
      pendingCommit.hasMatchedActivity =
        portfolioCandidates.length > 0 ||
        (portfolioOutput !== null &&
          (portfolioOutput.alphaSignals.length > 0 ||
            portfolioOutput.exitSignals.length > 0 ||
            portfolioOutput.fills.length > 0));
      pendingCommit.hasStateChange = portfolioOutput?.hasStateChange === true;
      pendingCommit.preStepCheckpoint =
        portfolioOutput?.preStepCheckpoint ?? null;
      pendingCommit.checkpointWriteInput =
        portfolioOutput?.checkpointWriteInput ?? null;
    }
    this.lastJobEvaluated = true;
    this.lastPortfolioOutcome = pendingCommit.hasMatchedActivity
      ? PORTFOLIO_DECISION_OUTCOME_MATCHED
      : PORTFOLIO_DECISION_OUTCOME_NOT_MATCHED;

    const candidates: ShadowStrategyCandidate[] = [];
    const indexedCandidates: {
      readonly candKey: string;
      readonly candidate: ShadowStrategyCandidate;
    }[] = [];

    for (
      let candIndex = 0;
      candIndex < portfolioCandidates.length;
      candIndex += 1
    ) {
      const candidate = portfolioCandidates[candIndex];
      indexedCandidates.push({
        candKey: `${CANDIDATE_KEY_PREFIX}${candIndex}`,
        candidate,
      });
      candidates.push(candidate);
    }

    const allResults: LiveStrategyPersistenceResult[] = [];
    if (this.mode === PORTFOLIO_MODE_ON && indexedCandidates.length > 0) {
      if (!this.persistence) {
        throw new Error('on-mode live strategy persistence is unavailable');
      }
      const uncached = indexedCandidates.filter(
        (item) => !pendingCommit.persistedByCandidate.has(item.candKey),
      );
      const checkpointOption = pendingCommit.checkpointWriteInput
        ? { checkpoint: pendingCommit.checkpointWriteInput }
        : undefined;
      if (
        uncached.length > 1 &&
        typeof this.persistence.persistBatch === 'function'
      ) {
        try {
          const batchResults = await this.runStage(
            deadlineAt,
            STAGE_PERSISTENCE,
            () =>
              this.persistence!.persistBatch!(
                uncached.map((item) => item.candidate),
                checkpointOption,
              ),
          );
          for (let i = 0; i < uncached.length; i += 1) {
            const result = batchResults[i];
            if (result) {
              pendingCommit.persistedByCandidate.set(
                uncached[i].candKey,
                result,
              );
              this.lastPersistenceOutcome = result.outcome;
            }
          }
        } catch (error) {
          this.lastPersistenceOutcome = PERSISTENCE_OUTCOME_FAILED;
          if (pendingCommit.preStepCheckpoint) {
            this.portfolioHost.rollbackToCheckpoint?.(
              pendingCommit.preStepCheckpoint,
            );
            if (pendingCommit.persistedByCandidate.size === 0) {
              this.pendingCommits.delete(cursorKey);
            }
          }
          throw error;
        }
      } else {
        for (let idx = 0; idx < uncached.length; idx += 1) {
          const item = uncached[idx];
          const isLast = idx === uncached.length - 1;
          try {
            const result = await this.runStage(
              deadlineAt,
              STAGE_PERSISTENCE,
              async (): Promise<LiveStrategyPersistenceResult> => {
                const persisted = await this.persistence!.persist(
                  item.candidate,
                  isLast ? checkpointOption : undefined,
                );
                pendingCommit.persistedByCandidate.set(item.candKey, persisted);
                return persisted;
              },
            );
            this.lastPersistenceOutcome = result.outcome;
          } catch (error) {
            this.lastPersistenceOutcome = PERSISTENCE_OUTCOME_FAILED;
            if (idx === 0 && pendingCommit.persistedByCandidate.size === 0) {
              if (pendingCommit.preStepCheckpoint) {
                this.portfolioHost.rollbackToCheckpoint?.(
                  pendingCommit.preStepCheckpoint,
                );
                this.pendingCommits.delete(cursorKey);
              }
            }
            throw error;
          }
        }
      }

      for (const item of indexedCandidates) {
        const persisted = pendingCommit.persistedByCandidate.get(item.candKey);
        if (persisted) {
          this.lastPersistenceOutcome = persisted.outcome;
          allResults.push(persisted);
        }
      }
    } else if (
      this.mode === PORTFOLIO_MODE_ON &&
      indexedCandidates.length === 0 &&
      pendingCommit.hasStateChange &&
      pendingCommit.checkpointWriteInput &&
      typeof this.persistence?.savePortfolioCheckpoint === 'function'
    ) {
      try {
        await this.runStage(deadlineAt, STAGE_PERSISTENCE, () =>
          this.persistence!.savePortfolioCheckpoint!(
            pendingCommit.checkpointWriteInput!,
          ),
        );
      } catch (error) {
        this.lastPersistenceOutcome = PERSISTENCE_OUTCOME_FAILED;
        if (pendingCommit.preStepCheckpoint) {
          this.portfolioHost.rollbackToCheckpoint?.(
            pendingCommit.preStepCheckpoint,
          );
          if (pendingCommit.persistedByCandidate.size === 0) {
            this.pendingCommits.delete(cursorKey);
          }
        }
        throw error;
      }
    }

    this.pendingCommits.delete(cursorKey);
    this.cursors.set(cursorKey, {
      timestampMs: triggerMs,
      outcome: trigger.outcome,
      bar: sealedBar,
    });
    if (sealedBar !== null) {
      this.acceptedRawBarCount += 1;
    }

    // Batch-grouped best-effort handoff (V2): one deliver.fanout per
    // (securityId, effectiveTime) group across all emitted timeframes;
    // failures leave events PENDING for the sweep. Must not fail the committed batch.
    const createdResults = allResults.filter(
      (result) => result.alertEventId !== null,
    );
    if (createdResults.length > 0 && this.persistence) {
      try {
        await this.persistence.publishGroupedDeliveries(createdResults);
      } catch (error) {
        this.logger?.warn?.(
          `grouped delivery handoff failed (events stay PENDING): ${String(error)}`,
        );
      }
    }

    return Object.freeze({
      outcome: OUTCOME_COMPLETED,
      candidates: Object.freeze(candidates),
    });
  }

  diagnostics() {
    return Object.freeze({
      groupCount: this.cursors.size,
      rawBarCount: this.acceptedRawBarCount,
      derivedBarCount: 0,
      lastOutcome: this.lastJobEvaluated ? this.lastPortfolioOutcome : null,
      lastPersistenceOutcome: this.lastPersistenceOutcome,
      acceptedTriggerTime: this.lastJobAcceptedTriggerTime,
      evaluationStarted: this.lastJobEvaluationStarted,
      evaluated: this.lastJobEvaluated,
    });
  }

  private async runStage<T>(
    deadlineAt: number,
    stage: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    this.assertWithinDeadline(deadlineAt, `${stage}:${STAGE_SUFFIX_BEFORE}`);
    const result = await operation();
    this.assertWithinDeadline(deadlineAt, `${stage}:${STAGE_SUFFIX_AFTER}`);
    return result;
  }

  private assertWithinDeadline(deadlineAt: number, stage: string): void {
    if (this.now().getTime() >= deadlineAt) {
      throw new RealtimeStrategyJobDeadlineExceededError(stage);
    }
  }

  private async resolveSealed(
    trigger: ReturnType<typeof toStrategyTrigger>,
    triggerPrice: number,
  ): Promise<StrategyBar | null> {
    const observation =
      await this.marketData.resolveRealtimeObservation(trigger);
    if (observation.outcome !== TRIGGER_OUTCOME_SEALED) {
      throw new TypeError('sealed trigger resolved to a discarded observation');
    }
    const bar = observation.bar;
    if (
      !bar ||
      typeof bar.open !== 'number' ||
      !Number.isFinite(bar.open) ||
      typeof bar.close !== 'number' ||
      !Number.isFinite(bar.close)
    ) {
      this.logger?.warn?.(
        `skipping candle_finalized job with missing bar OHLC securityId=${trigger.securityId} source=${trigger.source} triggerTime=${trigger.timestamp.toISOString()}`,
      );
      return null;
    }
    if (bar.close !== triggerPrice) {
      throw new Error('sealed trigger price conflicts with Redis candle close');
    }
    return bar;
  }

  reconcileRegistry(snapshot: SignalRegistrySnapshot): void {
    const retainedSeries = new Set<string>();
    for (const definition of snapshot.definitions.values()) {
      const realtimeSources = definition.sources.filter(
        (source) =>
          (source as string) === REALTIME_SOURCE_TDX ||
          (source as string) === REALTIME_SOURCE_QMT,
      );
      if (realtimeSources.length === 0) continue;
      const hasSupportedPeriod = definition.periods.some((period) =>
        SUPPORTED_REALTIME_PERIODS.has(period),
      );
      if (!hasSupportedPeriod) continue;
      for (const source of realtimeSources) {
        for (const securityId of definition.securityIds) {
          retainedSeries.add(`${securityId}${CURSOR_KEY_SEP}${source}`);
        }
        for (const plan of collectPlansOfDefinition(definition)) {
          for (const req of plan.externalContextRequirements ?? []) {
            if (req.securityId !== undefined) {
              retainedSeries.add(`${req.securityId}${CURSOR_KEY_SEP}${source}`);
            }
          }
        }
      }
    }
    let removedCount = 0;
    for (const key of this.cursors.keys()) {
      if (!retainedSeries.has(key)) {
        this.cursors.delete(key);
        removedCount += 1;
      }
    }
    for (const key of this.pendingCommits.keys()) {
      if (!retainedSeries.has(key)) {
        this.pendingCommits.delete(key);
      }
    }
    if (removedCount > 0) {
      this.runtimeObservability?.recordConsumerRemoval(removedCount);
    }
  }
}

function collectPlansOfDefinition(
  definition: SignalRegistryDefinition,
): readonly SignalRegistryExecutionPlan[] {
  if (!definition.plansByPeriod) {
    return [definition.executionPlan];
  }
  return [definition.executionPlan, ...Object.values(definition.plansByPeriod)];
}

function sameFinalizationIdentity(
  cursor: Pick<FinalizationCursor, 'outcome' | 'bar'>,
  outcome: 'sealed' | 'discarded',
  sealedBar: StrategyBar | null,
): boolean {
  return (
    cursor.outcome === outcome &&
    (sealedBar === null
      ? cursor.bar === null
      : cursor.bar !== null && sameBar(cursor.bar, sealedBar))
  );
}

function sameBar(left: StrategyBar, right: StrategyBar): boolean {
  if (!left || !right) {
    return left === right;
  }
  return (
    left.securityId === right.securityId &&
    left.source === right.source &&
    left.period === right.period &&
    left.timestamp.getTime() === right.timestamp.getTime() &&
    left.open === right.open &&
    left.high === right.high &&
    left.low === right.low &&
    left.close === right.close &&
    left.volume === right.volume &&
    left.amount === right.amount &&
    left.type === right.type
  );
}

function completed(
  outcome: Exclude<
    CandleFinalizedJobOutcome,
    typeof OUTCOME_COMPLETED | typeof OUTCOME_SKIPPED
  >,
) {
  return Object.freeze({ outcome, candidates: Object.freeze([]) });
}

function skipped(reason: string): CandleFinalizedJobResult {
  return Object.freeze({
    outcome: OUTCOME_SKIPPED,
    reason,
    candidates: Object.freeze([]),
  });
}

function shanghaiDay(timestamp: Date): string {
  return formatShanghaiDateString(timestamp);
}
