import type { StrategyBar, StrategyTrigger } from '@app/market-data';
import {
  availabilityKey,
  liToYuan,
  REALTIME_STRATEGY_PERIODS,
  RealtimePeriodBuilder,
  resolveSessionPosition,
  shanghaiMidnightOf,
} from '@app/strategy';
import { DecisionFlowAlphaPlugin } from '../adapter/decision-flow-alpha.plugin';
import { TickBlackboard } from '../blackboard/tick-blackboard';
import type {
  EngineStateCheckpointV1,
  ExportEngineStateCheckpointOptions,
  RestoreEngineStateCheckpointOptions,
} from '../checkpoint/engine-state-checkpoint';
import type {
  BrokerExecutionMode,
  BrokerFillRecord,
  BrokerRejectionRecord,
  DeferredSellOrder,
} from '../broker/broker.types';
import {
  assertValidSecurityCode,
  type AuctionExecutionHint,
  type EngineTickKind,
  type PanelSlice,
  type PortfolioLedgerSnapshot,
  type PortfolioRebalancer,
  type PositionExitPlugin,
  type SecurityCode,
  type SecurityLotSizeMap,
  type StrategyId,
} from '../contracts/types';
import type {
  DailyNavPointLi,
  PendingNextBarBatchSnapshot,
  PortfolioStepResult,
  RegisteredStrategyConfig,
} from '../engine/engine.types';
import {
  BACKGROUND_TICK_PRIORITY,
  DAILY_PERIOD_MINUTES,
  DEFAULT_SERIES_WINDOW_BUDGET,
  TICK_KIND_MARKET_OPEN_0930,
} from '../engine/panel-slice.constants';
import {
  assemblePanelSlice,
  BoundedSeriesWindowStore,
  comparePanelBarEvents,
  getTickPriority,
  mapPeriodToTickKind,
  seriesLookupKey,
} from '../engine/panel-slice-shared';
import { PortfolioEngine } from '../engine/portfolio-engine';
import {
  InvalidEngineCheckpointError,
  InvalidPortfolioEngineConfigError,
} from '../portfolio-engine.errors';
import {
  ASHARE_AFTERNOON_CLOSE_MINUTE,
  ASHARE_AFTERNOON_OPEN_MINUTE,
  ASHARE_DAILY_AVAILABILITY_MINUTE,
  ASHARE_MORNING_AVAILABILITY_MINUTE,
  ASHARE_MORNING_CLOSE_MINUTE,
  ASHARE_MORNING_OPEN_MINUTE,
  ASHARE_SESSION_LENGTH_MINUTES,
  CONFIG_FIELD_CONTEXT_PERIODS,
  CONFIG_FIELD_CONTEXT_SECURITY_CODES,
  CONFIG_FIELD_DECISION_PERIODS,
  CONFIG_FIELD_EXIT_SURVEILLANCE_PERIODS,
  CONFIG_FIELD_TRADABLE_SECURITY_CODES,
  DEFAULT_REALTIME_BAR_SOURCE,
  MINUTE_BAR_VALIDATION_SUBJECT,
  MINUTE_PERIOD_MINUTES,
  MINUTES_PER_DAY,
  MS_PER_MINUTE,
  REALTIME_BAR_STATUS_CLOSED,
  REALTIME_BAR_STATUS_DISCARDED,
  REALTIME_IDEMPOTENCY_SEPARATOR,
  REALTIME_INGEST_STATUS_BUFFERED,
  REALTIME_INGEST_STATUS_COMMITTED,
  REALTIME_INGEST_STATUS_DUPLICATE,
  REALTIME_INGEST_STATUS_IGNORED,
  REALTIME_INGEST_STATUS_OUT_OF_ORDER,
  SHANGHAI_UTC_OFFSET_MS,
  STRATEGY_BAR_TYPE_COMPLETE,
  STRATEGY_BAR_TYPE_INCOMPLETE,
  STRATEGY_TRIGGER_OUTCOME_DISCARDED,
  STRATEGY_TRIGGER_OUTCOME_SEALED,
  ZERO_QUANTITY_CANONICAL,
} from './realtime-portfolio.constants';
import type {
  OpeningAuctionIngestionResult,
  OpeningAuctionOpenBatch,
  OpeningAuctionOpenQuote,
  RealtimeBarEvent,
  RealtimeBarStatus,
  RealtimeBeforeStepInfo,
  RealtimeCheckpointHydrationInput,
  RealtimeFlushResult,
  RealtimeHydrationInput,
  RealtimeHydrationSummary,
  RealtimeIngestResult,
  RealtimeMinuteBarEvent,
  RealtimePortfolioRuntimeOptions,
  RealtimeRuntimeStats,
} from './realtime-portfolio.types';

const EMPTY_STEPS: readonly PortfolioStepResult[] = Object.freeze([]);
const EMPTY_FROZEN_BLACKBOARD = new TickBlackboard().freeze();
const MAX_IDEMPOTENCY_KEY_CACHE_SIZE = 50_000;
const SUPPORTED_AGGREGATION_PERIOD_SET: ReadonlySet<number> = new Set<number>(
  REALTIME_STRATEGY_PERIODS.filter((period) => period > MINUTE_PERIOD_MINUTES),
);

interface EngineStreamSpec {
  readonly lookupKey: string;
  readonly securityCode: SecurityCode;
  readonly period: number;
  readonly tickKind: EngineTickKind;
  readonly tickPriority: number;
}

interface BackgroundStreamSpec {
  readonly lookupKey: string;
  readonly securityCode: SecurityCode;
  readonly period: number;
  readonly isTradable: boolean;
  readonly isExternalContext: boolean;
}

interface ClassifiedRealtimeBarEvent {
  readonly rawEvent: RealtimeBarEvent;
  readonly idempotencyKey: string;
  readonly lookupKey: string;
  readonly securityCode: SecurityCode;
  readonly period: number;
  readonly bar: StrategyBar;
  readonly barTimeMs: number;
  readonly effectiveMs: number;
  readonly status: RealtimeBarStatus;
  readonly isEngineTick: boolean;
  readonly isTradable: boolean;
  readonly tickKind?: EngineTickKind;
  readonly tickPriority: number;
}

interface PendingEngineBucket {
  readonly tickKind: EngineTickKind;
  readonly tickPriority: number;
  readonly entries: Map<string, ClassifiedRealtimeBarEvent>;
}

interface PendingTimeSlot {
  readonly effectiveMs: number;
  readonly backgroundEvents: Map<string, ClassifiedRealtimeBarEvent>;
  readonly engineBuckets: Map<EngineTickKind, PendingEngineBucket>;
}

interface SecurityMinuteAggregationSpec {
  readonly securityCode: SecurityCode;
  readonly hasDirectMinuteStream: boolean;
  readonly aggregationPeriodSet: ReadonlySet<number>;
  readonly sortedAggregationPeriods: readonly number[];
  readonly streamPrioritiesByPeriod: ReadonlyMap<number, number>;
  readonly builder: RealtimePeriodBuilder | null;
  lastSource: StrategyBar['source'];
}

interface ClosingPeriodSpec {
  readonly period: number;
  readonly barTimestampMs: number;
  readonly effectiveMs: number;
}

interface ValidatedMinuteBarEvent {
  readonly rawEvent: RealtimeMinuteBarEvent;
  readonly idempotencyKey: string;
  readonly securityCode: SecurityCode;
  readonly barTimestampMs: number;
  readonly effectiveMs: number;
  readonly status: RealtimeBarStatus;
  readonly normalizedBar: StrategyBar | null;
  readonly rawSource: StrategyBar['source'] | undefined;
}

interface ScheduledAuctionBatch {
  readonly batch: OpeningAuctionOpenBatch;
  readonly effectiveMs: number;
  readonly tickPriority: number;
}

function toCanonicalStrategyBar(bar: StrategyBar): StrategyBar {
  return {
    securityCode: bar.securityCode,
    source: bar.source,
    period: bar.period,
    timestamp: bar.timestamp,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
    amount: bar.amount,
    type: bar.type,
    ...(bar.isSuspended !== undefined ? { isSuspended: bar.isSuspended } : {}),
  };
}

function createDiscardedPlaceholderBar(
  securityCode: SecurityCode,
  period: number,
  barTimestampMs: number,
  source: StrategyBar['source'],
): StrategyBar {
  return Object.freeze({
    securityCode,
    source,
    period,
    timestamp: new Date(barTimestampMs),
    open: 0,
    high: 0,
    low: 0,
    close: 0,
    volume: ZERO_QUANTITY_CANONICAL,
    amount: ZERO_QUANTITY_CANONICAL,
    type: STRATEGY_BAR_TYPE_INCOMPLETE,
    isSuspended: true,
  });
}

function createRealtimeMinuteTrigger(
  source: StrategyBar['source'],
  timestamp: Date,
  outcome:
    | typeof STRATEGY_TRIGGER_OUTCOME_SEALED
    | typeof STRATEGY_TRIGGER_OUTCOME_DISCARDED,
): StrategyTrigger {
  return {
    source,
    period: MINUTE_PERIOD_MINUTES,
    timestamp,
    outcome,
  } as unknown as StrategyTrigger;
}

/**
 * 按 `RealtimePeriodBuilder` 同源收盘口径，计算指定左标 `1m` 桶触发闭合的目标周期及其右标时间戳/可用时刻。
 */
function resolveClosingPeriodsForMinute(
  barTimestampMs: number,
  sortedAggregationPeriods: readonly number[],
): readonly ClosingPeriodSpec[] {
  if (sortedAggregationPeriods.length === 0) {
    return [];
  }

  const barDate = new Date(barTimestampMs);
  const position = resolveSessionPosition(
    barDate,
    MINUTE_BAR_VALIDATION_SUBJECT,
  );
  const wallMinute = getShanghaiWallMinute(barTimestampMs);
  const isMorningTerminal = wallMinute === ASHARE_MORNING_CLOSE_MINUTE;
  const isAfternoonTerminal = wallMinute === ASHARE_AFTERNOON_CLOSE_MINUTE;
  const isTerminal = isMorningTerminal || isAfternoonTerminal;

  const closing: ClosingPeriodSpec[] = [];
  for (const period of sortedAggregationPeriods) {
    if (period === DAILY_PERIOD_MINUTES) {
      if (isAfternoonTerminal) {
        const dailyTimestamp = shanghaiMidnightOf(barDate);
        closing.push({
          period: DAILY_PERIOD_MINUTES,
          barTimestampMs: dailyTimestamp.getTime(),
          effectiveMs: availabilityKey({
            period: DAILY_PERIOD_MINUTES,
            timestamp: dailyTimestamp,
          }).getTime(),
        });
      }
      continue;
    }

    let slotOffset: number;
    let closesNow: boolean;
    if (isTerminal) {
      slotOffset = ASHARE_SESSION_LENGTH_MINUTES - period;
      closesNow = true;
    } else {
      slotOffset = Math.floor(position.minuteOffset / period) * period;
      const isLastRegularSlot =
        slotOffset + period >= ASHARE_SESSION_LENGTH_MINUTES;
      closesNow =
        position.minuteOffset - slotOffset === period - 1 && !isLastRegularSlot;
    }

    if (closesNow) {
      const slotEndMs =
        position.sessionStartMs + (slotOffset + period) * MS_PER_MINUTE;
      closing.push({
        period,
        barTimestampMs: slotEndMs,
        effectiveMs: availabilityKey({
          period,
          timestamp: new Date(slotEndMs),
        }).getTime(),
      });
    }
  }

  return closing;
}

/**
 * 计算左标 `1m` 桶在指定目标周期 `period` 下所属槽最终闭合时的 `effectiveMs`（与 `availabilityKey` 对齐）。
 */
function resolveContainingSlotEffectiveMs(
  barTimestampMs: number,
  period: number,
  minuteEffectiveMs: number,
): number {
  if (period === MINUTE_PERIOD_MINUTES) {
    return minuteEffectiveMs;
  }

  const barDate = new Date(barTimestampMs);
  if (period === DAILY_PERIOD_MINUTES) {
    const dailyTimestamp = shanghaiMidnightOf(barDate);
    return availabilityKey({
      period: DAILY_PERIOD_MINUTES,
      timestamp: dailyTimestamp,
    }).getTime();
  }

  const position = resolveSessionPosition(
    barDate,
    MINUTE_BAR_VALIDATION_SUBJECT,
  );
  const wallMinute = getShanghaiWallMinute(barTimestampMs);
  const isTerminal =
    wallMinute === ASHARE_MORNING_CLOSE_MINUTE ||
    wallMinute === ASHARE_AFTERNOON_CLOSE_MINUTE;
  const slotOffset = isTerminal
    ? ASHARE_SESSION_LENGTH_MINUTES - period
    : Math.floor(position.minuteOffset / period) * period;
  const slotEndMs =
    position.sessionStartMs + (slotOffset + period) * MS_PER_MINUTE;
  return availabilityKey({
    period,
    timestamp: new Date(slotEndMs),
  }).getTime();
}

function isOpeningAuctionOpenBatch(
  value: unknown,
): value is OpeningAuctionOpenBatch {
  if (!value || typeof value !== 'object') return false;
  const b = value as Record<string, unknown>;
  return (
    b.schemaVersion === 1 &&
    (b.phase === 'OPEN_0925' || b.phase === 'PREVIEW_0922') &&
    typeof b.tradingDay === 'string' &&
    typeof b.batchId === 'string' &&
    Array.isArray(b.quotes)
  );
}

/** 计算指定交易日 `OPEN_0925` 集合竞价的规范可用时刻（`09:25:00+08:00`）。 */
export function resolveOpeningAuctionEffectiveMs(tradingDay: string): number {
  const ms = Date.parse(`${tradingDay}T09:25:00.000+08:00`);
  if (!Number.isFinite(ms)) {
    throw new InvalidPortfolioEngineConfigError(
      `Invalid opening auction tradingDay: ${JSON.stringify(tradingDay)}`,
    );
  }
  return ms;
}

/**
 * 构造实时 Bar 精确幂等去重键：`${securityCode}:${period}:${barTimestampMs}`。
 */
export function buildRealtimeBarIdempotencyKey(
  securityCode: SecurityCode,
  period: number,
  barTimestampMs: number,
): string {
  return `${securityCode}${REALTIME_IDEMPOTENCY_SEPARATOR}${period}${REALTIME_IDEMPOTENCY_SEPARATOR}${barTimestampMs}`;
}

function getShanghaiDayIndex(ms: number): number {
  return Math.floor(
    (ms + SHANGHAI_UTC_OFFSET_MS) / (MINUTES_PER_DAY * MS_PER_MINUTE),
  );
}

function getShanghaiWallMinute(effectiveMs: number): number {
  const totalMinutes = Math.floor(
    (effectiveMs + SHANGHAI_UTC_OFFSET_MS) / MS_PER_MINUTE,
  );
  return ((totalMinutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
}

/**
 * 按 A 股连续交易时段与 `availabilityKey` 封存口径判断某周期是否在 `effectiveMs` 闭合。
 */
function isPeriodExpectedAtEffectiveMs(
  period: number,
  effectiveMs: number,
): boolean {
  const wallMinute = getShanghaiWallMinute(effectiveMs);
  if (period === DAILY_PERIOD_MINUTES) {
    return wallMinute === ASHARE_DAILY_AVAILABILITY_MINUTE;
  }

  if (period === MINUTE_PERIOD_MINUTES) {
    return (
      (wallMinute > ASHARE_MORNING_OPEN_MINUTE &&
        wallMinute <= ASHARE_MORNING_AVAILABILITY_MINUTE) ||
      (wallMinute > ASHARE_AFTERNOON_OPEN_MINUTE &&
        wallMinute <= ASHARE_DAILY_AVAILABILITY_MINUTE)
    );
  }

  // 派生周期（5m / 15m / 30m / 60m）的午休与收盘终端桶统一在 11:31 / 15:01 封存可用，
  // 11:30 与 15:00 仅可能出现 1m 桶可用时刻，严禁误判派生周期在 11:30 / 15:00 闭合。
  if (
    wallMinute === ASHARE_MORNING_CLOSE_MINUTE ||
    wallMinute === ASHARE_AFTERNOON_CLOSE_MINUTE
  ) {
    return false;
  }
  if (
    wallMinute === ASHARE_MORNING_AVAILABILITY_MINUTE ||
    wallMinute === ASHARE_DAILY_AVAILABILITY_MINUTE
  ) {
    return true;
  }

  if (
    wallMinute > ASHARE_MORNING_OPEN_MINUTE &&
    wallMinute < ASHARE_MORNING_CLOSE_MINUTE
  ) {
    return (wallMinute - ASHARE_MORNING_OPEN_MINUTE) % period === 0;
  }
  if (
    wallMinute > ASHARE_AFTERNOON_OPEN_MINUTE &&
    wallMinute < ASHARE_AFTERNOON_CLOSE_MINUTE
  ) {
    return (wallMinute - ASHARE_AFTERNOON_OPEN_MINUTE) % period === 0;
  }
  return false;
}

function normalizePositivePeriods(
  periods: readonly number[] | undefined,
  fieldName: string,
  required: boolean,
): readonly number[] {
  if (periods === undefined) {
    if (required) {
      throw new InvalidPortfolioEngineConfigError(
        `${fieldName} must be a non-empty array of positive safe integers`,
      );
    }
    return Object.freeze([]);
  }
  if (!Array.isArray(periods) || (required && periods.length === 0)) {
    throw new InvalidPortfolioEngineConfigError(
      `${fieldName} must be a non-empty array of positive safe integers`,
    );
  }
  const unique = new Set<number>();
  for (let i = 0; i < periods.length; i += 1) {
    const p = periods[i];
    if (typeof p !== 'number' || !Number.isSafeInteger(p) || p <= 0) {
      throw new InvalidPortfolioEngineConfigError(
        `${fieldName}[${i}] must be a positive safe integer, got ${String(p)}`,
      );
    }
    unique.add(p);
  }
  return Object.freeze([...unique].sort((a, b) => a - b));
}

function normalizeUniqueSecurityCodes(
  codes: readonly SecurityCode[] | undefined,
  fieldName: string,
  required: boolean,
): readonly SecurityCode[] {
  if (codes === undefined) {
    if (required) {
      throw new InvalidPortfolioEngineConfigError(
        `${fieldName} must be a non-empty array of valid security codes`,
      );
    }
    return Object.freeze([]);
  }
  if (!Array.isArray(codes) || (required && codes.length === 0)) {
    throw new InvalidPortfolioEngineConfigError(
      `${fieldName} must be a non-empty array of valid security codes`,
    );
  }
  const seen = new Set<SecurityCode>();
  const out: SecurityCode[] = [];
  for (const code of codes) {
    assertValidSecurityCode(code);
    if (!seen.has(code)) {
      seen.add(code);
      out.push(code);
    }
  }
  return Object.freeze(out);
}

/**
 * 实时组合运行时（`RealtimePortfolioRuntime`）与两段式无损重放水合内核：
 *
 * - 纯确定性、零挂钟依赖（不调用真实系统时钟）；
 * - 强制锁定 `batchFastMode: false`，默认开启 `enableSkipTickFastPath: true`；
 * - 复用 `panel-slice-shared` 同源排序器、有界滚动滑窗与 `PanelSlice` 组装器，与离线回测 0 厘等价；
 * - 支持跨标的/跨周期正常并发横截面汇聚、精确幂等去重、单调高水位乱序守卫、超时 `flushUpTo` 推进与两段式无损水合 `hydrate()`。
 */
export class RealtimePortfolioRuntime {
  readonly batchFastMode = false as const;
  readonly enableSkipTickFastPath: boolean;
  readonly executionMode: BrokerExecutionMode;
  readonly tradableSecurityCodes: readonly SecurityCode[];
  readonly contextSecurityCodes: readonly SecurityCode[];
  readonly decisionPeriods: readonly number[];
  readonly exitSurveillancePeriods: readonly number[];
  readonly contextPeriods: readonly number[];
  /** 由 `decisionPeriods ∪ exitSurveillancePeriods ∪ contextPeriods ∪ externalContextTargets` 自动推导的目标聚合周期（不含 `1m`）。 */
  readonly aggregationPeriods: readonly number[];

  private readonly engine: PortfolioEngine;
  private readonly strategies: readonly RegisteredStrategyConfig[];
  private readonly windowStore = new BoundedSeriesWindowStore();
  private readonly onPrewarmBar?: (
    event: RealtimeBarEvent,
  ) => void | Promise<void>;
  private readonly onBeforeStep?: (info: RealtimeBeforeStepInfo) => void;

  private readonly tradableCodeSet: ReadonlySet<SecurityCode>;
  private readonly decisionPeriodSet: ReadonlySet<number>;
  private readonly engineStreamByKey = new Map<string, EngineStreamSpec>();
  private readonly engineStreamsByTickKind = new Map<
    EngineTickKind,
    readonly EngineStreamSpec[]
  >();
  private readonly orderedEngineTickKinds: readonly EngineTickKind[];
  private readonly backgroundStreamByKey = new Map<
    string,
    BackgroundStreamSpec
  >();
  private readonly backgroundStreamsByPeriod = new Map<
    number,
    readonly BackgroundStreamSpec[]
  >();
  private readonly minuteSpecBySecurity = new Map<
    SecurityCode,
    SecurityMinuteAggregationSpec
  >();

  private readonly processedIdempotencyKeys = new Map<string, number>();
  private readonly processedMinuteIdempotencyKeys = new Map<string, number>();
  private readonly lastMinuteBarTimestampMsBySecurity = new Map<
    SecurityCode,
    number
  >();
  private readonly pendingByEffectiveMs = new Map<number, PendingTimeSlot>();

  private hydrated = false;
  private hydrating = false;
  private hasConsumedRealtimeEvent = false;
  private prewarmBoundaryEffectiveMs: number | null = null;
  private lastPrewarmEffectiveMs: number | null = null;
  private lastCommittedEffectiveMs: number | null = null;
  private lastCommittedTickPriority: number | null = null;

  private ingestedCount = 0;
  private prewarmEventCount = 0;
  private activeHydrationEventCount = 0;
  private committedBucketCount = 0;
  private stepCount = 0;
  private duplicateCount = 0;
  private outOfOrderCount = 0;
  private ignoredCount = 0;

  constructor(options: RealtimePortfolioRuntimeOptions) {
    if (!options || typeof options !== 'object') {
      throw new InvalidPortfolioEngineConfigError(
        'RealtimePortfolioRuntime options must be a non-null object',
      );
    }
    if (options.batchFastMode === true) {
      throw new InvalidPortfolioEngineConfigError(
        'RealtimePortfolioRuntime forbids batchFastMode=true; batchFastMode is locked to false in realtime mode',
      );
    }

    this.tradableSecurityCodes = normalizeUniqueSecurityCodes(
      options.tradableSecurityCodes,
      CONFIG_FIELD_TRADABLE_SECURITY_CODES,
      true,
    );
    this.tradableCodeSet = new Set(this.tradableSecurityCodes);

    this.contextSecurityCodes = normalizeUniqueSecurityCodes(
      options.contextSecurityCodes,
      CONFIG_FIELD_CONTEXT_SECURITY_CODES,
      false,
    );
    for (const ctxCode of this.contextSecurityCodes) {
      if (this.tradableCodeSet.has(ctxCode)) {
        throw new InvalidPortfolioEngineConfigError(
          `contextSecurityCodes must not overlap tradableSecurityCodes: ${ctxCode}`,
        );
      }
    }

    this.decisionPeriods = normalizePositivePeriods(
      options.decisionPeriods,
      CONFIG_FIELD_DECISION_PERIODS,
      true,
    );
    this.decisionPeriodSet = new Set(this.decisionPeriods);
    this.exitSurveillancePeriods = normalizePositivePeriods(
      options.exitSurveillancePeriods,
      CONFIG_FIELD_EXIT_SURVEILLANCE_PERIODS,
      false,
    );
    this.contextPeriods = normalizePositivePeriods(
      options.contextPeriods,
      CONFIG_FIELD_CONTEXT_PERIODS,
      false,
    );
    this.onPrewarmBar = options.onPrewarmBar;
    this.onBeforeStep = options.onBeforeStep;

    const sharedExitPlugins: PositionExitPlugin[] = [];
    for (const plugin of options.exitPlugins ?? []) {
      if (!sharedExitPlugins.includes(plugin)) {
        sharedExitPlugins.push(plugin);
      }
    }
    if (
      options.positionExitPlugin !== undefined &&
      !sharedExitPlugins.includes(options.positionExitPlugin)
    ) {
      sharedExitPlugins.push(options.positionExitPlugin);
    }

    const normalizedStrategies: RegisteredStrategyConfig[] = (
      options.strategies ?? []
    ).map((cfg) => {
      if (!cfg || typeof cfg !== 'object') {
        return cfg;
      }
      const mergedExits: PositionExitPlugin[] = [...(cfg.exitPlugins ?? [])];
      for (const plugin of sharedExitPlugins) {
        if (!mergedExits.includes(plugin)) {
          mergedExits.push(plugin);
        }
      }
      const resolvedLockoutRule =
        cfg.exitLockoutRule ?? options.exitLockoutRule;
      return {
        ...cfg,
        ...(mergedExits.length > 0 ? { exitPlugins: mergedExits } : {}),
        ...(resolvedLockoutRule !== undefined
          ? { exitLockoutRule: resolvedLockoutRule }
          : {}),
      };
    });
    this.strategies = Object.freeze(normalizedStrategies);

    this.enableSkipTickFastPath = options.enableSkipTickFastPath !== false;
    this.engine = new PortfolioEngine({
      strategies: this.strategies,
      ...(options.ledger !== undefined ? { ledger: options.ledger } : {}),
      ...(options.ledgerOptions !== undefined
        ? { ledgerOptions: options.ledgerOptions }
        : {}),
      ...(options.t0SecurityCodes !== undefined
        ? { t0SecurityCodes: options.t0SecurityCodes }
        : {}),
      ...(options.contextEvaluators !== undefined
        ? { contextEvaluators: options.contextEvaluators }
        : {}),
      ...(options.lockoutRegistry !== undefined
        ? { lockoutRegistry: options.lockoutRegistry }
        : {}),
      ...(options.arbiter !== undefined ? { arbiter: options.arbiter } : {}),
      ...(options.arbiterOptions !== undefined
        ? { arbiterOptions: options.arbiterOptions }
        : {}),
      ...(options.exitStateStore !== undefined
        ? { exitStateStore: options.exitStateStore }
        : {}),
      ...(options.rebalancer !== undefined
        ? { rebalancer: options.rebalancer }
        : {}),
      ...(options.broker !== undefined ? { broker: options.broker } : {}),
      ...(options.brokerOptions !== undefined
        ? { brokerOptions: options.brokerOptions }
        : {}),
      ...(options.lotSizeBySecurity !== undefined
        ? { lotSizeBySecurity: options.lotSizeBySecurity }
        : {}),
      ...(options.executionMode !== undefined
        ? { executionMode: options.executionMode }
        : {}),
      enableSkipTickFastPath: this.enableSkipTickFastPath,
      batchFastMode: false,
    });
    this.executionMode = this.engine.executionMode;

    const resolveBudget = (code: SecurityCode, period: number): number => {
      const exact = options.windowBudgetBySecurityAndPeriod?.get(
        seriesLookupKey(code, period),
      );
      if (exact !== undefined && Number.isFinite(exact) && exact >= 1) {
        return Math.trunc(exact);
      }
      const byPeriod = options.windowBudgets?.[period];
      if (
        byPeriod !== undefined &&
        Number.isFinite(byPeriod) &&
        byPeriod >= 1
      ) {
        return Math.trunc(byPeriod);
      }
      return DEFAULT_SERIES_WINDOW_BUDGET;
    };

    // 1. 注册引擎步进流（decisionPeriods ∪ exitSurveillancePeriods）
    const enginePeriodSet = new Set<number>([
      ...this.decisionPeriods,
      ...this.exitSurveillancePeriods,
    ]);
    const sortedEnginePeriods = [...enginePeriodSet].sort((a, b) => a - b);
    const streamsByTickBuilder = new Map<EngineTickKind, EngineStreamSpec[]>();

    for (const period of sortedEnginePeriods) {
      const tickKind = mapPeriodToTickKind(period);
      const tickPriority = getTickPriority(tickKind);
      const expectedCodes = this.resolveExpectedTradableCodesForPeriod(
        period,
        tickKind,
        options.expectedTradableCodesByPeriod,
      );

      let list = streamsByTickBuilder.get(tickKind);
      if (!list) {
        list = [];
        streamsByTickBuilder.set(tickKind, list);
      }

      for (const code of expectedCodes) {
        const lookupKey = this.windowStore.registerWindow({
          securityCode: code,
          period,
          budget: resolveBudget(code, period),
        });
        const spec: EngineStreamSpec = Object.freeze({
          lookupKey,
          securityCode: code,
          period,
          tickKind,
          tickPriority,
        });
        this.engineStreamByKey.set(lookupKey, spec);
        list.push(spec);
      }
    }

    for (const [tickKind, list] of streamsByTickBuilder) {
      this.engineStreamsByTickKind.set(tickKind, Object.freeze(list));
    }
    this.orderedEngineTickKinds = Object.freeze(
      [...this.engineStreamsByTickKind.keys()].sort(
        (a, b) => getTickPriority(a) - getTickPriority(b),
      ),
    );

    // 2. 注册背景板 / 纯外部上下文流（仅更新滑窗，绝不进入 tradableMask 或生成交易指令）
    const bgByPeriodBuilder = new Map<number, BackgroundStreamSpec[]>();
    const registerBackgroundStream = (
      code: SecurityCode,
      period: number,
      budget: number,
      exposeGlobally: boolean,
      isExternalContext: boolean,
    ): void => {
      const lookupKey = this.windowStore.registerWindow({
        securityCode: code,
        period,
        budget,
        exposeGlobally,
      });
      if (this.engineStreamByKey.has(lookupKey)) {
        return;
      }
      if (this.backgroundStreamByKey.has(lookupKey)) {
        return;
      }
      const spec: BackgroundStreamSpec = Object.freeze({
        lookupKey,
        securityCode: code,
        period,
        isTradable: this.tradableCodeSet.has(code),
        isExternalContext,
      });
      this.backgroundStreamByKey.set(lookupKey, spec);
      let list = bgByPeriodBuilder.get(period);
      if (!list) {
        list = [];
        bgByPeriodBuilder.set(period, list);
      }
      list.push(spec);
    };

    const explicitExternalCodes = new Set<SecurityCode>();
    for (const target of options.externalContextTargets ?? []) {
      assertValidSecurityCode(target.securityCode);
      if (!Number.isSafeInteger(target.period) || target.period <= 0) {
        throw new InvalidPortfolioEngineConfigError(
          `externalContextTargets period must be a positive safe integer, got ${String(target.period)}`,
        );
      }
      explicitExternalCodes.add(target.securityCode);
      const budget =
        target.windowBudget !== undefined &&
        Number.isFinite(target.windowBudget) &&
        target.windowBudget >= 1
          ? Math.trunc(target.windowBudget)
          : resolveBudget(target.securityCode, target.period);
      registerBackgroundStream(
        target.securityCode,
        target.period,
        budget,
        true,
        true,
      );
    }

    const defaultContextPeriods =
      this.contextPeriods.length > 0
        ? this.contextPeriods
        : this.decisionPeriods;
    for (const ctxCode of this.contextSecurityCodes) {
      if (explicitExternalCodes.has(ctxCode)) {
        continue;
      }
      for (const period of defaultContextPeriods) {
        registerBackgroundStream(
          ctxCode,
          period,
          resolveBudget(ctxCode, period),
          true,
          true,
        );
      }
    }

    for (const period of this.contextPeriods) {
      for (const tradableCode of this.tradableSecurityCodes) {
        registerBackgroundStream(
          tradableCode,
          period,
          resolveBudget(tradableCode, period),
          false,
          false,
        );
      }
    }

    for (const [period, list] of bgByPeriodBuilder) {
      this.backgroundStreamsByPeriod.set(period, Object.freeze(list));
    }

    // 3. 为全池标的（交易标的 + 外部上下文标的）注册独立 RealtimePeriodBuilder 纵向周期聚合器
    const registeredStreamsBySecurity = new Map<
      SecurityCode,
      Map<number, number>
    >();
    const recordSecurityPeriodPriority = (
      code: SecurityCode,
      period: number,
      priority: number,
    ): void => {
      let periodMap = registeredStreamsBySecurity.get(code);
      if (!periodMap) {
        periodMap = new Map<number, number>();
        registeredStreamsBySecurity.set(code, periodMap);
      }
      const prev = periodMap.get(period);
      if (prev === undefined || priority < prev) {
        periodMap.set(period, priority);
      }
    };

    for (const spec of this.engineStreamByKey.values()) {
      recordSecurityPeriodPriority(
        spec.securityCode,
        spec.period,
        spec.tickPriority,
      );
    }
    for (const spec of this.backgroundStreamByKey.values()) {
      recordSecurityPeriodPriority(
        spec.securityCode,
        spec.period,
        BACKGROUND_TICK_PRIORITY,
      );
    }

    const globalAggregationPeriods = new Set<number>();
    for (const [
      securityCode,
      periodPriorityMap,
    ] of registeredStreamsBySecurity) {
      const hasDirectMinuteStream = periodPriorityMap.has(
        MINUTE_PERIOD_MINUTES,
      );
      const sortedAggregationPeriods: number[] = [];
      for (const period of periodPriorityMap.keys()) {
        if (SUPPORTED_AGGREGATION_PERIOD_SET.has(period)) {
          sortedAggregationPeriods.push(period);
          globalAggregationPeriods.add(period);
        }
      }
      sortedAggregationPeriods.sort((a, b) => a - b);

      const relevantPriorities = new Map<number, number>();
      if (hasDirectMinuteStream) {
        relevantPriorities.set(
          MINUTE_PERIOD_MINUTES,
          periodPriorityMap.get(MINUTE_PERIOD_MINUTES)!,
        );
      }
      for (const period of sortedAggregationPeriods) {
        relevantPriorities.set(period, periodPriorityMap.get(period)!);
      }

      this.minuteSpecBySecurity.set(securityCode, {
        securityCode,
        hasDirectMinuteStream,
        aggregationPeriodSet: new Set(sortedAggregationPeriods),
        sortedAggregationPeriods: Object.freeze(sortedAggregationPeriods),
        streamPrioritiesByPeriod: relevantPriorities,
        builder:
          sortedAggregationPeriods.length > 0
            ? new RealtimePeriodBuilder()
            : null,
        lastSource: DEFAULT_REALTIME_BAR_SOURCE,
      });
    }

    this.aggregationPeriods = Object.freeze(
      [...globalAggregationPeriods].sort((a, b) => a - b),
    );
  }

  /**
   * 两段式无损重放水合（支持「历史多周期 + 当日已封存 `1m`」混合水合）：
   * - 仅允许在首次实时事件消费前调用一次（重复调用或实时消费后调用显式抛错）；
   * - `events` / `historicalEvents`（来自历史持久层的 `5m / 30m / 1440m`）与 `intradayMinuteEvents`（来自盘中缓存的当日已封存 `1m`）统一按同源时序重建；
   * - `effectiveMs < activeFromEffectiveMs`：仅填充有界滑窗、同步券商前收基准、触发 `onPrewarmBar` 与有状态 Alpha 静默预热，严禁 `engine.step()`；
   * - `effectiveMs >= activeFromEffectiveMs`（省略时全量活跃）：严格按同源顺序驱动 `engine.step()` 完整重建账本、止损、冷却锁与挂单状态；
   * - 当日尚未闭合的半截 `5m / 30m / 1440m` 桶自然滞留在各标的 `RealtimePeriodBuilder` 内存中，水合完成后 `1m` 幂等集与高水位即刻生效。
   */
  async hydrate(
    input: RealtimeHydrationInput,
  ): Promise<RealtimeHydrationSummary> {
    this.assertCanHydrate('hydrate', input);
    if (
      input.events !== undefined &&
      typeof input.events?.[Symbol.iterator] !== 'function'
    ) {
      throw new InvalidPortfolioEngineConfigError(
        'RealtimeHydrationInput.events must be an Iterable<RealtimeBarEvent>',
      );
    }
    if (
      input.historicalEvents !== undefined &&
      typeof input.historicalEvents?.[Symbol.iterator] !== 'function'
    ) {
      throw new InvalidPortfolioEngineConfigError(
        'RealtimeHydrationInput.historicalEvents must be an Iterable<RealtimeBarEvent>',
      );
    }
    if (
      input.intradayMinuteEvents !== undefined &&
      typeof input.intradayMinuteEvents?.[Symbol.iterator] !== 'function'
    ) {
      throw new InvalidPortfolioEngineConfigError(
        'RealtimeHydrationInput.intradayMinuteEvents must be an Iterable<RealtimeMinuteBarEvent>',
      );
    }
    if (
      input.events === undefined &&
      input.historicalEvents === undefined &&
      input.intradayMinuteEvents === undefined
    ) {
      throw new InvalidPortfolioEngineConfigError(
        'RealtimeHydrationInput must provide events, historicalEvents, or intradayMinuteEvents',
      );
    }
    if (
      input.activeFromEffectiveMs !== undefined &&
      (typeof input.activeFromEffectiveMs !== 'number' ||
        !Number.isFinite(input.activeFromEffectiveMs))
    ) {
      throw new InvalidPortfolioEngineConfigError(
        `activeFromEffectiveMs must be a finite number, got ${String(input.activeFromEffectiveMs)}`,
      );
    }

    this.hydrating = true;
    try {
      const classifiedEvents: ClassifiedRealtimeBarEvent[] = [];
      const intradayDerivedKeys = new Set<string>();
      const seenInHydration = new Set<string>();

      const pushClassified = (ev: ClassifiedRealtimeBarEvent): void => {
        classifiedEvents.push(ev);
      };
      this.collectClassifiedEvents(
        input.events,
        seenInHydration,
        pushClassified,
      );
      this.collectClassifiedEvents(
        input.historicalEvents,
        seenInHydration,
        pushClassified,
      );

      // 预先校验全部盘中 1m 事件，确保非法输入 fail-fast 不污染 builder
      const validatedMinuteEvents = this.collectAndSortMinuteEvents(
        input.intradayMinuteEvents,
      );
      this.ingestMinuteEventsIntoBuilders(
        validatedMinuteEvents,
        seenInHydration,
        false,
        (classified) => {
          intradayDerivedKeys.add(classified.idempotencyKey);
          classifiedEvents.push(classified);
        },
      );

      const activeFrom = input.activeFromEffectiveMs;
      const scheduledAuctionBatches = this.partitionOpeningAuctionEvents(
        input.openingAuctionEvents,
        seenInHydration,
        pushClassified,
        (meta) => activeFrom === undefined || meta.effectiveMs >= activeFrom,
      );

      classifiedEvents.sort(comparePanelBarEvents);
      const prewarmEvents: ClassifiedRealtimeBarEvent[] = [];
      const activeEvents: ClassifiedRealtimeBarEvent[] = [];

      for (const ev of classifiedEvents) {
        if (activeFrom !== undefined && ev.effectiveMs < activeFrom) {
          prewarmEvents.push(ev);
        } else {
          activeEvents.push(ev);
        }
      }

      if (activeFrom !== undefined) {
        this.prewarmBoundaryEffectiveMs = activeFrom;
      }

      const prewarmCount = await this.executePrewarmWindow(prewarmEvents);
      return await this.replayActiveEvents(
        activeEvents,
        intradayDerivedKeys,
        prewarmCount,
        scheduledAuctionBatches,
      );
    } catch (error) {
      if (!this.hydrated) {
        this.resetHydrationMinuteState();
      }
      throw error;
    } finally {
      this.hydrating = false;
    }
  }

  /**
   * 接入 `OPEN_0925` 官方集合竞价批量存证执行旁路开盘结算：
   * - 严禁污染 `windowStore` 或 `minuteBarBuilders`；
   * - 水位 `(effectiveMs, TICK_KIND_PRIORITY.MARKET_OPEN_0930)` 幂等保护；
   * - 卖方 `UNMATCHED` / 缺失（非停牌）时整批跳过并留待 `09:35` 兜底；
   * - 结算前先用权威 `preCloseLi` 刷新 `broker.setDailyPreClose`。
   */
  async ingestOpeningAuctionOpen(
    batch: OpeningAuctionOpenBatch,
  ): Promise<OpeningAuctionIngestionResult> {
    this.hasConsumedRealtimeEvent = true;
    return this.executeOpeningAuctionBatch(batch);
  }

  private async executeOpeningAuctionBatch(
    batch: OpeningAuctionOpenBatch,
  ): Promise<OpeningAuctionIngestionResult> {
    if (!isOpeningAuctionOpenBatch(batch) || batch.phase !== 'OPEN_0925') {
      throw new InvalidPortfolioEngineConfigError(
        'ingestOpeningAuctionOpen requires a valid OpeningAuctionOpenBatch with phase=OPEN_0925',
      );
    }
    const effectiveMs = resolveOpeningAuctionEffectiveMs(batch.tradingDay);
    const tickPriority = getTickPriority(TICK_KIND_MARKET_OPEN_0930);
    if (this.isPhaseCommitted(effectiveMs, tickPriority)) {
      return Object.freeze({
        batchId: batch.batchId,
        effectiveMs,
        skippedReason: 'ALREADY_COMMITTED' as const,
        steps: EMPTY_STEPS,
      });
    }

    const quoteByCode = new Map<SecurityCode, OpeningAuctionOpenQuote>();
    for (const q of batch.quotes) {
      quoteByCode.set(q.securityCode, q);
    }

    // 卖方 unmatched 原子性守卫：任一待卖标的（非停牌）缺失或 UNMATCHED → 整批跳过
    const pendingSellCodes = new Set<SecurityCode>();
    const pendingBatch = this.engine.getPendingNextBarBatchSnapshot();
    if (pendingBatch) {
      for (const ord of pendingBatch.sellOrders) {
        pendingSellCodes.add(ord.securityCode);
      }
      const weightStrategyIds = new Set<StrategyId>();
      for (const intent of pendingBatch.finalIntents) {
        if (
          intent.source === 'RISK_EXIT' ||
          (intent.targetWeight !== undefined && intent.targetWeight <= 0) ||
          (intent.scaleCurrentPosition !== undefined &&
            intent.scaleCurrentPosition < 1)
        ) {
          pendingSellCodes.add(intent.securityCode);
        }
        if (intent.mode === 'WEIGHT') {
          weightStrategyIds.add(intent.strategyId);
        }
      }
      if (weightStrategyIds.size > 0) {
        const ledgerSnapshot = this.engine.ledger.snapshot();
        for (const pos of ledgerSnapshot.logicalPositions.values()) {
          if (pos.shares > 0 && weightStrategyIds.has(pos.strategyId)) {
            const phys = ledgerSnapshot.physicalPositions.get(pos.securityCode);
            if ((phys?.totalShares ?? 0) > 0) {
              pendingSellCodes.add(pos.securityCode);
            }
          }
        }
      }
    }
    for (const deferred of this.engine.broker.getDeferredSellOrders()) {
      pendingSellCodes.add(deferred.order.securityCode);
    }
    const blockedSellCodes: SecurityCode[] = [];
    for (const code of pendingSellCodes) {
      const q = quoteByCode.get(code);
      if (q === undefined || q.auctionStatus === 'UNMATCHED') {
        blockedSellCodes.push(code);
      }
    }
    if (blockedSellCodes.length > 0) {
      blockedSellCodes.sort();
      return Object.freeze({
        batchId: batch.batchId,
        effectiveMs,
        skippedReason: 'SELLER_UNMATCHED_DEFERRED_TO_0935' as const,
        blockedSellCodes: Object.freeze(blockedSellCodes),
        steps: EMPTY_STEPS,
      });
    }

    // 先刷新本组合标的权威昨收 / 除权参考价
    for (const q of batch.quotes) {
      if (!this.tradableCodeSet.has(q.securityCode)) continue;
      const preCloseLi = BigInt(q.preCloseLi);
      if (preCloseLi > 0n) {
        this.engine.broker.setDailyPreClose(
          q.securityCode,
          liToYuan(preCloseLi),
        );
      }
    }

    const barsBySecurity = new Map<SecurityCode, StrategyBar>();
    const auctionExecutionHints = new Map<SecurityCode, AuctionExecutionHint>();
    for (const q of batch.quotes) {
      if (!this.tradableCodeSet.has(q.securityCode)) continue;
      auctionExecutionHints.set(q.securityCode, {
        assetClass: q.assetClass,
        auctionStatus: q.auctionStatus,
        bidVol1Lots: q.bidVol1Lots,
        askVol1Lots: q.askVol1Lots,
        limitUpLi: q.limitUpLi !== null ? BigInt(q.limitUpLi) : null,
        limitDownLi: q.limitDownLi !== null ? BigInt(q.limitDownLi) : null,
      });
      if (q.auctionStatus === 'MATCHED' && q.openPriceLi !== null) {
        const openPrice = liToYuan(BigInt(q.openPriceLi));
        if (openPrice > 0) {
          barsBySecurity.set(q.securityCode, {
            securityCode: q.securityCode,
            source: q.source,
            period: MINUTE_PERIOD_MINUTES,
            timestamp: new Date(effectiveMs),
            open: openPrice,
            high: openPrice,
            low: openPrice,
            close: openPrice,
            volume: String(q.auctionVolumeLots * 100),
            amount: ZERO_QUANTITY_CANONICAL,
            type: STRATEGY_BAR_TYPE_COMPLETE,
            isSuspended: false,
          });
        }
      } else if (q.auctionStatus === 'SUSPENDED') {
        const refPrice = liToYuan(BigInt(q.preCloseLi));
        barsBySecurity.set(q.securityCode, {
          securityCode: q.securityCode,
          source: q.source,
          period: MINUTE_PERIOD_MINUTES,
          timestamp: new Date(effectiveMs),
          open: refPrice,
          high: refPrice,
          low: refPrice,
          close: refPrice,
          volume: ZERO_QUANTITY_CANONICAL,
          amount: ZERO_QUANTITY_CANONICAL,
          type: STRATEGY_BAR_TYPE_COMPLETE,
          isSuspended: true,
        });
      }
      // UNMATCHED 非停牌标的严禁伪造开盘价，不写入 barsBySecurity
    }

    const slice: PanelSlice = {
      ...assemblePanelSlice({
        effectiveMs,
        tickKind: TICK_KIND_MARKET_OPEN_0930,
        barsBySecurity,
        windowStore: this.windowStore,
      }),
      auctionExecutionHints,
    };
    const stepResult = await this.engine.step(slice);
    this.stepCount += 1;
    this.committedBucketCount += 1;
    this.advanceWatermark(effectiveMs, tickPriority);
    return Object.freeze({
      batchId: batch.batchId,
      effectiveMs,
      steps: Object.freeze([stepResult]),
    });
  }

  /**
   * 增量喂入单根 `1m` 实时 Bar 事件：
   * 1. 先检查 `1m` 层精确幂等键 `${securityCode}:1:${barTimestampMs}`（防重复累加或提前闭合桶）；
   * 2. 再检查该标的 `1m` 高水位与引擎已提交高水位乱序守卫；
   * 3. 正常封存喂入该标的独立 `RealtimePeriodBuilder`，将本次新闭合的目标周期 Bar（按周期升序）无缝转入 `ingestBar()`；
   * 4. `status === 'discarded'` 时，若命中目标周期边界且槽内无封存成分，自动向 `ingestBar()` 投递对应目标周期的 `discarded` 缺席通知。
   */
  async ingestMinuteBar(
    event: RealtimeMinuteBarEvent,
  ): Promise<RealtimeIngestResult> {
    this.hasConsumedRealtimeEvent = true;

    const validated = this.validateMinuteBarEvent(event);
    const spec = this.minuteSpecBySecurity.get(validated.securityCode);
    if (spec === undefined) {
      this.ignoredCount += 1;
      return Object.freeze({
        status: REALTIME_INGEST_STATUS_IGNORED,
        idempotencyKey: validated.idempotencyKey,
        steps: EMPTY_STEPS,
        reason: `Unregistered security for 1m stream (${validated.securityCode})`,
      });
    }

    if (
      this.processedMinuteIdempotencyKeys.has(validated.idempotencyKey) ||
      this.processedIdempotencyKeys.has(validated.idempotencyKey)
    ) {
      this.duplicateCount += 1;
      return Object.freeze({
        status: REALTIME_INGEST_STATUS_DUPLICATE,
        idempotencyKey: validated.idempotencyKey,
        steps: EMPTY_STEPS,
      });
    }

    const outOfOrderReason = this.checkMinuteOutOfOrderReason(validated, spec);
    if (outOfOrderReason !== null) {
      this.outOfOrderCount += 1;
      return Object.freeze({
        status: REALTIME_INGEST_STATUS_OUT_OF_ORDER,
        idempotencyKey: validated.idempotencyKey,
        steps: EMPTY_STEPS,
        reason: outOfOrderReason,
      });
    }

    const derivedEvents = this.deriveEventsFromMinuteBar(validated, spec);
    this.recordProcessedMinuteKey(
      validated.idempotencyKey,
      validated.effectiveMs,
    );
    this.lastMinuteBarTimestampMsBySecurity.set(
      validated.securityCode,
      validated.barTimestampMs,
    );

    if (derivedEvents.length === 0) {
      return Object.freeze({
        status: REALTIME_INGEST_STATUS_BUFFERED,
        idempotencyKey: validated.idempotencyKey,
        steps: EMPTY_STEPS,
        committedBucketCount: 0,
      });
    }

    const aggregatedSteps: PortfolioStepResult[] = [];
    let totalCommittedBuckets = 0;

    for (const derivedEvent of derivedEvents) {
      const ingestResult = await this.ingestBar(derivedEvent);
      if (ingestResult.steps.length > 0) {
        aggregatedSteps.push(...ingestResult.steps);
      }
      totalCommittedBuckets += ingestResult.committedBucketCount ?? 0;
    }

    if (totalCommittedBuckets > 0) {
      return Object.freeze({
        status: REALTIME_INGEST_STATUS_COMMITTED,
        idempotencyKey: validated.idempotencyKey,
        steps:
          aggregatedSteps.length === 0
            ? EMPTY_STEPS
            : Object.freeze(aggregatedSteps),
        committedBucketCount: totalCommittedBuckets,
      });
    }

    return Object.freeze({
      status: REALTIME_INGEST_STATUS_BUFFERED,
      idempotencyKey: validated.idempotencyKey,
      steps: EMPTY_STEPS,
      committedBucketCount: 0,
    });
  }

  /**
   * 增量喂入单根实时 Bar 事件：
   * 1. 先检查精确幂等键 `${securityCode}:${period}:${barTimestampMs}`；
   * 2. 再检查已提交高水位与预热边界乱序守卫；
   * 3. 合规事件入缓冲池，若满足横截面凑齐且无更早/同刻更高优未释放桶则立即按严格顺序释放。
   */
  async ingestBar(event: RealtimeBarEvent): Promise<RealtimeIngestResult> {
    this.hasConsumedRealtimeEvent = true;

    const classified = this.validateAndClassifyEvent(event);
    if (classified === null) {
      const fallbackKey = buildRealtimeBarIdempotencyKey(
        event.securityCode,
        event.period,
        event.barTimestampMs,
      );
      this.ignoredCount += 1;
      return Object.freeze({
        status: REALTIME_INGEST_STATUS_IGNORED,
        idempotencyKey: fallbackKey,
        steps: EMPTY_STEPS,
        reason: `Unregistered stream (${event.securityCode}, period=${event.period})`,
      });
    }

    if (this.processedIdempotencyKeys.has(classified.idempotencyKey)) {
      this.duplicateCount += 1;
      return Object.freeze({
        status: REALTIME_INGEST_STATUS_DUPLICATE,
        idempotencyKey: classified.idempotencyKey,
        steps: EMPTY_STEPS,
      });
    }

    const outOfOrderReason = this.checkOutOfOrderReason(
      classified.effectiveMs,
      classified.tickPriority,
    );
    if (outOfOrderReason !== null) {
      this.outOfOrderCount += 1;
      return Object.freeze({
        status: REALTIME_INGEST_STATUS_OUT_OF_ORDER,
        idempotencyKey: classified.idempotencyKey,
        steps: EMPTY_STEPS,
        reason: outOfOrderReason,
      });
    }

    this.recordProcessedBarKey(
      classified.idempotencyKey,
      classified.effectiveMs,
    );
    this.ingestedCount += 1;
    this.bufferClassifiedEvent(classified);

    const drained = await this.drainReadyBuckets();
    if (drained.committedBucketCount > 0) {
      return Object.freeze({
        status: REALTIME_INGEST_STATUS_COMMITTED,
        idempotencyKey: classified.idempotencyKey,
        steps:
          drained.steps.length === 0
            ? EMPTY_STEPS
            : Object.freeze(drained.steps),
        committedBucketCount: drained.committedBucketCount,
      });
    }

    return Object.freeze({
      status: REALTIME_INGEST_STATUS_BUFFERED,
      idempotencyKey: classified.idempotencyKey,
      steps: EMPTY_STEPS,
      committedBucketCount: 0,
    });
  }

  /**
   * 显式超时/水位强制推进：按严格顺序释放全部 `effectiveMs <= targetEffectiveMs` 的未凑齐桶，
   * 随后自动排空因早刻阻塞解除而现已完全凑齐的后续桶。
   */
  async flushUpTo(effectiveMs: number): Promise<RealtimeFlushResult> {
    if (typeof effectiveMs !== 'number' || !Number.isFinite(effectiveMs)) {
      throw new InvalidPortfolioEngineConfigError(
        `flushUpTo effectiveMs must be a finite number, got ${String(effectiveMs)}`,
      );
    }
    this.hasConsumedRealtimeEvent = true;

    const steps: PortfolioStepResult[] = [];
    let flushedBucketCount = 0;

    const targetTimestamps = [...this.pendingByEffectiveMs.keys()]
      .filter((ts) => ts <= effectiveMs)
      .sort((a, b) => a - b);

    for (const ts of targetTimestamps) {
      const slot = this.pendingByEffectiveMs.get(ts);
      if (slot === undefined) {
        continue;
      }
      const slotOutcome = await this.forceFlushSlot(slot);
      flushedBucketCount += slotOutcome.committedBucketCount;
      steps.push(...slotOutcome.steps);
      this.pendingByEffectiveMs.delete(ts);
    }

    const subsequent = await this.drainReadyBuckets();
    flushedBucketCount += subsequent.committedBucketCount;
    steps.push(...subsequent.steps);

    return Object.freeze({
      flushedBucketCount,
      steps: steps.length === 0 ? EMPTY_STEPS : Object.freeze(steps),
      lastCommittedEffectiveMs: this.lastCommittedEffectiveMs,
    });
  }

  getLedgerSnapshot(): PortfolioLedgerSnapshot {
    if (this.lastCommittedEffectiveMs !== null) {
      return this.engine.ledger.snapshot(
        new Date(this.lastCommittedEffectiveMs),
      );
    }
    return this.engine.ledger.snapshot();
  }

  getRuntimeStats(): RealtimeRuntimeStats {
    let pendingBucketCount = 0;
    let pendingEventCount = 0;
    for (const slot of this.pendingByEffectiveMs.values()) {
      if (slot.backgroundEvents.size > 0) {
        pendingBucketCount += 1;
        pendingEventCount += slot.backgroundEvents.size;
      }
      for (const bucket of slot.engineBuckets.values()) {
        if (bucket.entries.size > 0) {
          pendingBucketCount += 1;
          pendingEventCount += bucket.entries.size;
        }
      }
    }

    return Object.freeze({
      hydrated: this.hydrated,
      ingestedCount: this.ingestedCount,
      prewarmEventCount: this.prewarmEventCount,
      activeHydrationEventCount: this.activeHydrationEventCount,
      committedBucketCount: this.committedBucketCount,
      stepCount: this.stepCount,
      duplicateCount: this.duplicateCount,
      outOfOrderCount: this.outOfOrderCount,
      ignoredCount: this.ignoredCount,
      pendingBucketCount,
      pendingEventCount,
      lastCommittedEffectiveMs: this.lastCommittedEffectiveMs,
      lastCommittedTickPriority: this.lastCommittedTickPriority,
      activeLockoutCount: this.engine.lockoutRegistry.getActiveLocks().length,
      hasPendingNextBarBatch: this.engine.hasPendingNextBarBatch(),
      deferredSellCount: this.engine.broker.getDeferredSellOrders().length,
      skippedTickCount: this.engine.getSkippedTickCount(),
    });
  }

  getAllFills(): readonly BrokerFillRecord[] {
    return this.engine.getFills();
  }

  getAllRejections(): readonly BrokerRejectionRecord[] {
    return this.engine.getRejections();
  }

  getDeferredSellOrders(): readonly DeferredSellOrder[] {
    return this.engine.broker.getDeferredSellOrders();
  }

  getDailyNav(): readonly DailyNavPointLi[] {
    return this.engine.getDailyNavSeries();
  }

  getLotSizeBySecurity(): SecurityLotSizeMap {
    return this.engine.getLotSizeBySecurity();
  }

  getRebalancerForStrategy(strategyId: StrategyId): PortfolioRebalancer {
    return this.engine.getRebalancerForStrategy(strategyId);
  }

  getLatestSliceBars(): ReadonlyMap<SecurityCode, StrategyBar> {
    const latest = new Map<
      SecurityCode,
      { readonly bar: StrategyBar; readonly effectiveMs: number }
    >();
    for (const spec of this.windowStore.getRegisteredSpecs()) {
      if (!this.tradableCodeSet.has(spec.securityCode)) {
        continue;
      }
      const series = this.windowStore.readSeriesByKey(spec.lookupKey);
      const tail = series[series.length - 1]?.rawBar;
      if (!tail) {
        continue;
      }
      const effMs = availabilityKey({
        period: spec.period,
        timestamp: tail.timestamp,
      }).getTime();
      const prev = latest.get(spec.securityCode);
      if (prev === undefined || effMs > prev.effectiveMs) {
        latest.set(spec.securityCode, { bar: tail, effectiveMs: effMs });
      }
    }
    const result = new Map<SecurityCode, StrategyBar>();
    for (const [code, entry] of latest) {
      result.set(code, entry.bar);
    }
    return result;
  }

  getPendingNextBarBatchSnapshot(): PendingNextBarBatchSnapshot | null {
    return this.engine.getPendingNextBarBatchSnapshot();
  }

  getIdempotencyCacheStats(): {
    readonly barKeyCount: number;
    readonly minuteKeyCount: number;
  } {
    return {
      barKeyCount: this.processedIdempotencyKeys.size,
      minuteKeyCount: this.processedMinuteIdempotencyKeys.size,
    };
  }

  /**
   * 计算当前组合运行时底层引擎的配置指纹（SHA-256 hex），供 checkpoint 持久化与恢复校验。
   */
  computeManifestHash(): string {
    return this.engine.computeManifestHash();
  }

  /**
   * 导出实时组合运行时与底层引擎的原子状态检查点（不序列化 `RealtimePeriodBuilder` 半截桶内存态）。
   */
  exportStateCheckpoint(
    options: ExportEngineStateCheckpointOptions = {},
  ): EngineStateCheckpointV1 {
    return this.engine.exportStateCheckpoint({
      ...options,
      runtime: {
        lastCommittedEffectiveMs: this.lastCommittedEffectiveMs,
        lastCommittedTickPriority: this.lastCommittedTickPriority,
        lastMinuteBarTimestampMsBySecurity: new Map(
          this.lastMinuteBarTimestampMsBySecurity,
        ),
      },
    });
  }

  /**
   * 恢复实时组合运行时与底层引擎状态检查点：
   * - 推荐协作工作流：先完成外部元数据注册（如 `broker.registerSecurity`）与纯滑窗预热 `hydrate()`，
   *   再调用 `restoreStateCheckpoint(checkpoint)`，最后仅重放 checkpoint 之后的增量事件；
   * - 严格先于本方法完成 `broker.registerSecurity(...)`，避免静态 `preClose` 覆盖快照中的 `dailyPreCloseMap`。
   */
  restoreStateCheckpoint(
    checkpoint: EngineStateCheckpointV1,
    options?: RestoreEngineStateCheckpointOptions,
  ): void {
    const nextMinuteWatermarks = new Map<SecurityCode, number>();
    if (checkpoint.runtime !== undefined) {
      if (
        checkpoint.runtime.lastCommittedEffectiveMs !== null &&
        (typeof checkpoint.runtime.lastCommittedEffectiveMs !== 'number' ||
          !Number.isFinite(checkpoint.runtime.lastCommittedEffectiveMs))
      ) {
        throw new InvalidEngineCheckpointError(
          'checkpoint.runtime.lastCommittedEffectiveMs must be null or a finite number',
        );
      }
      if (
        checkpoint.runtime.lastCommittedTickPriority !== null &&
        (typeof checkpoint.runtime.lastCommittedTickPriority !== 'number' ||
          !Number.isFinite(checkpoint.runtime.lastCommittedTickPriority))
      ) {
        throw new InvalidEngineCheckpointError(
          'checkpoint.runtime.lastCommittedTickPriority must be null or a finite number',
        );
      }
      if (
        !(checkpoint.runtime.lastMinuteBarTimestampMsBySecurity instanceof Map)
      ) {
        throw new InvalidEngineCheckpointError(
          'checkpoint.runtime.lastMinuteBarTimestampMsBySecurity must be a Map',
        );
      }
      for (const [code, ts] of checkpoint.runtime
        .lastMinuteBarTimestampMsBySecurity) {
        assertValidSecurityCode(code);
        if (typeof ts !== 'number' || !Number.isFinite(ts)) {
          throw new InvalidEngineCheckpointError(
            `checkpoint.runtime.lastMinuteBarTimestampMsBySecurity[${code}] must be a finite number`,
          );
        }
        nextMinuteWatermarks.set(code, ts);
      }
    }

    this.engine.restoreStateCheckpoint(checkpoint, options);

    if (checkpoint.runtime !== undefined) {
      this.lastCommittedEffectiveMs =
        checkpoint.runtime.lastCommittedEffectiveMs;
      this.lastCommittedTickPriority =
        checkpoint.runtime.lastCommittedTickPriority;
      this.lastMinuteBarTimestampMsBySecurity.clear();
      for (const [code, ts] of nextMinuteWatermarks) {
        this.lastMinuteBarTimestampMsBySecurity.set(code, ts);
      }
    }
    this.hydrated = true;
  }

  /**
   * 基于 Checkpoint 的快速恢复编排（Mist v2.0 Phase 3）：
   * 1. 纯预热历史滑窗（严禁调用 `engine.step()`）；
   * 2. 调用 `restoreStateCheckpoint()`（fail-closed 校验 `manifestHash` 并还原账本/券商/锁/水位）；
   * 3. 喂入当日 Redis `1m` 重建半截桶，仅对严格晚于 `(lastCommittedEffectiveMs, lastCommittedTickPriority)` 的
   *    历史 Bar、派生桶与可选 `openingAuctionEvents`（Phase 4 缝隙 #2）执行增量步进重放。
   */
  async hydrateFromCheckpoint(
    input: RealtimeCheckpointHydrationInput,
  ): Promise<RealtimeHydrationSummary> {
    this.assertCanHydrate('hydrateFromCheckpoint', input);
    if (!input.checkpoint) {
      throw new InvalidPortfolioEngineConfigError(
        'RealtimeCheckpointHydrationInput.checkpoint is required',
      );
    }

    const watermarkMs =
      input.checkpoint.runtime?.lastCommittedEffectiveMs ?? null;
    const watermarkPriority =
      input.checkpoint.runtime?.lastCommittedTickPriority ?? null;
    const isAfterWatermark = (
      ev: Pick<ClassifiedRealtimeBarEvent, 'effectiveMs' | 'tickPriority'>,
    ): boolean =>
      watermarkMs === null ||
      ev.effectiveMs > watermarkMs ||
      (ev.effectiveMs === watermarkMs &&
        (watermarkPriority === null || ev.tickPriority > watermarkPriority));

    this.hydrating = true;
    try {
      const seenInHydration = new Set<string>();
      const prewarmEvents: ClassifiedRealtimeBarEvent[] = [];
      const activeEvents: ClassifiedRealtimeBarEvent[] = [];
      const intradayDerivedKeys = new Set<string>();
      const routePostRestoreEvent = (
        ev: ClassifiedRealtimeBarEvent,
        isIntradayDerived: boolean,
      ): void => {
        if (isAfterWatermark(ev)) {
          if (isIntradayDerived) intradayDerivedKeys.add(ev.idempotencyKey);
          activeEvents.push(ev);
        } else {
          this.recordProcessedBarKey(ev.idempotencyKey, ev.effectiveMs);
          if (ev.status !== REALTIME_BAR_STATUS_DISCARDED) {
            this.windowStore.pushBarByKey(ev.lookupKey, ev.bar);
          }
        }
      };

      this.collectClassifiedEvents(
        input.historicalEvents,
        seenInHydration,
        (ev) => (isAfterWatermark(ev) ? activeEvents : prewarmEvents).push(ev),
      );
      prewarmEvents.sort(comparePanelBarEvents);
      if (watermarkMs !== null) {
        this.prewarmBoundaryEffectiveMs = watermarkMs;
      }

      const prewarmCount = await this.executePrewarmWindow(prewarmEvents);
      this.restoreStateCheckpoint(input.checkpoint, {
        ...(input.expectedManifestHash !== undefined
          ? { expectedManifestHash: input.expectedManifestHash }
          : {}),
        ...(input.verifyManifestHash !== undefined
          ? { verifyManifestHash: input.verifyManifestHash }
          : {}),
      });
      if (input.onCheckpointRestored !== undefined) {
        await input.onCheckpointRestored(input.checkpoint);
      }

      const validatedMinuteEvents = this.collectAndSortMinuteEvents(
        input.intradayMinuteEvents,
      );
      this.ingestMinuteEventsIntoBuilders(
        validatedMinuteEvents,
        seenInHydration,
        true,
        (ev) => routePostRestoreEvent(ev, true),
      );
      const scheduledAuctionBatches = this.partitionOpeningAuctionEvents(
        input.openingAuctionEvents,
        seenInHydration,
        (ev) => routePostRestoreEvent(ev, false),
        isAfterWatermark,
      );

      activeEvents.sort(comparePanelBarEvents);
      return await this.replayActiveEvents(
        activeEvents,
        intradayDerivedKeys,
        prewarmCount,
        scheduledAuctionBatches,
      );
    } catch (error) {
      this.hydrated = false;
      this.resetHydrationMinuteState();
      throw error;
    } finally {
      this.hydrating = false;
    }
  }

  private partitionOpeningAuctionEvents(
    items: Iterable<RealtimeBarEvent | OpeningAuctionOpenBatch> | undefined,
    seenInHydration: Set<string>,
    onBarEvent: (ev: ClassifiedRealtimeBarEvent) => void,
    includeBatch: (
      meta: Pick<ClassifiedRealtimeBarEvent, 'effectiveMs' | 'tickPriority'>,
    ) => boolean,
  ): ScheduledAuctionBatch[] {
    const rawAuctionBarEvents: RealtimeBarEvent[] = [];
    const scheduledAuctionBatches: ScheduledAuctionBatch[] = [];
    const auctionPriority = getTickPriority(TICK_KIND_MARKET_OPEN_0930);
    for (const item of items ?? []) {
      if (isOpeningAuctionOpenBatch(item)) {
        if (item.phase !== 'OPEN_0925') {
          throw new InvalidPortfolioEngineConfigError(
            'ingestOpeningAuctionOpen requires a valid OpeningAuctionOpenBatch with phase=OPEN_0925',
          );
        }
        const effectiveMs = resolveOpeningAuctionEffectiveMs(item.tradingDay);
        if (includeBatch({ effectiveMs, tickPriority: auctionPriority })) {
          scheduledAuctionBatches.push({
            batch: item,
            effectiveMs,
            tickPriority: auctionPriority,
          });
        }
      } else {
        rawAuctionBarEvents.push(item);
      }
    }
    this.collectClassifiedEvents(
      rawAuctionBarEvents,
      seenInHydration,
      onBarEvent,
    );
    return scheduledAuctionBatches.sort(
      (a, b) =>
        a.effectiveMs - b.effectiveMs ||
        a.tickPriority - b.tickPriority ||
        (a.batch.batchId < b.batch.batchId
          ? -1
          : a.batch.batchId > b.batch.batchId
            ? 1
            : 0),
    );
  }

  private assertCanHydrate(
    methodName: 'hydrate' | 'hydrateFromCheckpoint',
    input: unknown,
  ): void {
    if (this.hydrated || this.hydrating) {
      throw new InvalidPortfolioEngineConfigError(
        `RealtimePortfolioRuntime.${methodName}() can only be called once`,
      );
    }
    if (this.hasConsumedRealtimeEvent) {
      throw new InvalidPortfolioEngineConfigError(
        `RealtimePortfolioRuntime.${methodName}() cannot be called after realtime ingestion has started`,
      );
    }
    if (!input || typeof input !== 'object') {
      throw new InvalidPortfolioEngineConfigError(
        `Realtime${methodName === 'hydrate' ? 'Hydration' : 'CheckpointHydration'}Input must be a non-null object`,
      );
    }
  }

  private collectClassifiedEvents(
    iterable: Iterable<RealtimeBarEvent> | undefined,
    seenInHydration: Set<string>,
    onEvent: (ev: ClassifiedRealtimeBarEvent) => void,
  ): void {
    if (iterable === undefined) {
      return;
    }
    for (const rawEvent of iterable) {
      const classified = this.validateAndClassifyEvent(rawEvent);
      if (classified === null) {
        this.ignoredCount += 1;
        continue;
      }
      if (seenInHydration.has(classified.idempotencyKey)) {
        this.duplicateCount += 1;
        continue;
      }
      seenInHydration.add(classified.idempotencyKey);
      onEvent(classified);
    }
  }

  private collectAndSortMinuteEvents(
    iterable: Iterable<RealtimeMinuteBarEvent> | undefined,
  ): ValidatedMinuteBarEvent[] {
    const out: ValidatedMinuteBarEvent[] = [];
    if (iterable !== undefined) {
      for (const raw of iterable) {
        const v = this.validateMinuteBarEvent(raw);
        if (this.minuteSpecBySecurity.has(v.securityCode)) out.push(v);
        else this.ignoredCount += 1;
      }
    }
    return out.sort((a, b) =>
      a.barTimestampMs !== b.barTimestampMs
        ? a.barTimestampMs - b.barTimestampMs
        : a.securityCode < b.securityCode
          ? -1
          : a.securityCode > b.securityCode
            ? 1
            : 0,
    );
  }

  private ingestMinuteEventsIntoBuilders(
    validatedMinuteEvents: readonly ValidatedMinuteBarEvent[],
    seenInHydration: Set<string>,
    advanceOnlyForward: boolean,
    onDerived: (ev: ClassifiedRealtimeBarEvent) => void,
  ): void {
    const seenMinuteKeys = new Set<string>();
    for (const minuteEv of validatedMinuteEvents) {
      if (seenMinuteKeys.has(minuteEv.idempotencyKey)) {
        this.duplicateCount += 1;
        continue;
      }
      seenMinuteKeys.add(minuteEv.idempotencyKey);
      const spec = this.minuteSpecBySecurity.get(minuteEv.securityCode)!;
      const derivedEvents = this.deriveEventsFromMinuteBar(minuteEv, spec);
      this.recordProcessedMinuteKey(
        minuteEv.idempotencyKey,
        minuteEv.effectiveMs,
      );
      const priorTs = this.lastMinuteBarTimestampMsBySecurity.get(
        minuteEv.securityCode,
      );
      if (
        !advanceOnlyForward ||
        priorTs === undefined ||
        minuteEv.barTimestampMs > priorTs
      ) {
        this.lastMinuteBarTimestampMsBySecurity.set(
          minuteEv.securityCode,
          minuteEv.barTimestampMs,
        );
      }
      for (const derivedEvent of derivedEvents) {
        const classified = this.validateAndClassifyEvent(derivedEvent);
        if (classified === null) continue;
        if (seenInHydration.has(classified.idempotencyKey)) {
          this.duplicateCount += 1;
          continue;
        }
        seenInHydration.add(classified.idempotencyKey);
        onDerived(classified);
      }
    }
  }

  private async executePrewarmWindow(
    prewarmEvents: readonly ClassifiedRealtimeBarEvent[],
  ): Promise<number> {
    let prewarmCount = 0;
    const prewarmedDecisionKeys = new Set<string>();
    const crossSectionalByTick =
      this.buildCrossSectionalPrewarmStrategiesByTick();
    let i = 0;
    while (i < prewarmEvents.length) {
      const head = prewarmEvents[i];
      const groupMs = head.effectiveMs;
      const groupTick = head.isEngineTick ? head.tickKind : undefined;
      const subscribed =
        groupTick !== undefined
          ? crossSectionalByTick.get(groupTick)
          : undefined;
      const groupBars =
        subscribed !== undefined ? new Map<SecurityCode, StrategyBar>() : null;
      while (
        i < prewarmEvents.length &&
        prewarmEvents[i].effectiveMs === groupMs &&
        (prewarmEvents[i].isEngineTick
          ? prewarmEvents[i].tickKind
          : undefined) === groupTick
      ) {
        const ev = prewarmEvents[i++];
        prewarmCount += 1;
        await this.processPrewarmEvent(ev, prewarmedDecisionKeys);
        if (groupBars !== null && ev.status !== REALTIME_BAR_STATUS_DISCARDED) {
          groupBars.set(ev.securityCode, ev.bar);
        }
      }
      if (
        subscribed &&
        groupTick !== undefined &&
        groupBars &&
        groupBars.size > 0
      ) {
        const rawSlice = assemblePanelSlice({
          effectiveMs: groupMs,
          tickKind: groupTick,
          barsBySecurity: groupBars,
          windowStore: this.windowStore,
        });
        if (
          rawSlice.blackboard instanceof TickBlackboard &&
          !rawSlice.blackboard.isFrozen()
        ) {
          rawSlice.blackboard.freeze();
        }
        const frozenSlice = Object.freeze(rawSlice);
        for (const cfg of subscribed) {
          await cfg.crossSectionalPlugin!.prewarmSlice!(frozenSlice);
        }
      }
    }
    if (prewarmedDecisionKeys.size > 0) {
      await this.runSilentPrewarmForDecisionFlowPlugins(prewarmedDecisionKeys);
    }
    return prewarmCount;
  }

  private async replayActiveEvents(
    activeEvents: readonly ClassifiedRealtimeBarEvent[],
    intradayDerivedKeys: ReadonlySet<string>,
    prewarmCount: number,
    auctionBatches: readonly ScheduledAuctionBatch[] = [],
  ): Promise<RealtimeHydrationSummary> {
    const { readyActiveEvents, deferredTailEvents } =
      this.partitionInFlightIntradayTail(activeEvents, intradayDerivedKeys);
    let activeCount = 0;
    let hydrationSteps = 0;
    let cursor = 0;
    let auctionCursor = 0;

    while (
      cursor < readyActiveEvents.length ||
      auctionCursor < auctionBatches.length
    ) {
      const nextEv = readyActiveEvents[cursor];
      const nextAuction = auctionBatches[auctionCursor];

      const runAuctionNext =
        nextAuction !== undefined &&
        (nextEv === undefined ||
          nextAuction.effectiveMs < nextEv.effectiveMs ||
          (nextAuction.effectiveMs === nextEv.effectiveMs &&
            nextAuction.tickPriority <
              (nextEv.isEngineTick
                ? nextEv.tickPriority
                : BACKGROUND_TICK_PRIORITY)));

      if (runAuctionNext) {
        auctionCursor += 1;
        const res = await this.executeOpeningAuctionBatch(nextAuction.batch);
        if (res.skippedReason === undefined) {
          activeCount += 1;
          this.activeHydrationEventCount += 1;
          hydrationSteps += res.steps.length;
        }
        continue;
      }

      const cur = nextEv;
      const tickEffectiveMs = cur.effectiveMs;
      const isEngine = cur.isEngineTick;
      const tickKind = isEngine ? cur.tickKind! : undefined;
      const tickPriority = isEngine
        ? cur.tickPriority
        : BACKGROUND_TICK_PRIORITY;
      const tickBars = isEngine ? new Map<SecurityCode, StrategyBar>() : null;

      while (
        cursor < readyActiveEvents.length &&
        readyActiveEvents[cursor].effectiveMs === tickEffectiveMs &&
        (isEngine
          ? readyActiveEvents[cursor].tickKind === tickKind
          : !readyActiveEvents[cursor].isEngineTick)
      ) {
        const item = readyActiveEvents[cursor++];
        this.recordProcessedBarKey(item.idempotencyKey, item.effectiveMs);
        activeCount += 1;
        this.activeHydrationEventCount += 1;
        if (item.status !== REALTIME_BAR_STATUS_DISCARDED) {
          this.windowStore.pushBarByKey(item.lookupKey, item.bar);
          tickBars?.set(item.securityCode, item.bar);
        }
      }
      if (tickBars && tickBars.size > 0) {
        const slice = assemblePanelSlice({
          effectiveMs: tickEffectiveMs,
          tickKind: tickKind!,
          barsBySecurity: tickBars,
          windowStore: this.windowStore,
        });
        await this.engine.step(slice);
        hydrationSteps += 1;
        this.stepCount += 1;
      }
      this.committedBucketCount += 1;
      this.advanceWatermark(tickEffectiveMs, tickPriority);
    }

    for (const deferredEv of deferredTailEvents) {
      this.recordProcessedBarKey(
        deferredEv.idempotencyKey,
        deferredEv.effectiveMs,
      );
      this.bufferClassifiedEvent(deferredEv);
    }
    this.hydrated = true;
    this.pruneCommittedIdempotencyKeys();

    return Object.freeze({
      prewarmEventCount: prewarmCount,
      activeEventCount: activeCount,
      stepCount: hydrationSteps,
      lastCommittedEffectiveMs: this.lastCommittedEffectiveMs,
      fillCount: this.engine.getFills().length,
      ledgerSnapshot: this.getLedgerSnapshot(),
      activeLockoutCount: this.engine.lockoutRegistry.getActiveLocks().length,
      hasPendingNextBarBatch: this.engine.hasPendingNextBarBatch(),
    });
  }

  private resetHydrationMinuteState(): void {
    this.processedMinuteIdempotencyKeys.clear();
    this.lastMinuteBarTimestampMsBySecurity.clear();
    for (const spec of this.minuteSpecBySecurity.values()) {
      spec.builder?.reset();
    }
  }

  private resolveExpectedTradableCodesForPeriod(
    period: number,
    tickKind: EngineTickKind,
    explicitByPeriod:
      | Readonly<Record<number, readonly SecurityCode[]>>
      | undefined,
  ): readonly SecurityCode[] {
    const explicit = explicitByPeriod?.[period];
    if (explicit !== undefined) {
      const normalized = normalizeUniqueSecurityCodes(
        explicit,
        `expectedTradableCodesByPeriod[${period}]`,
        true,
      );
      for (const code of normalized) {
        if (!this.tradableCodeSet.has(code)) {
          throw new InvalidPortfolioEngineConfigError(
            `expectedTradableCodesByPeriod[${period}] contains non-tradable securityCode: ${code}`,
          );
        }
      }
      return normalized;
    }

    const derived = new Set<SecurityCode>();
    for (const cfg of this.strategies) {
      const subscribed =
        cfg.schedule.decisionTicks.includes(tickKind) ||
        cfg.schedule.exitTicks.includes(tickKind);
      if (!subscribed) {
        continue;
      }
      if (cfg.universeCodes === undefined) {
        for (const code of this.tradableSecurityCodes) {
          derived.add(code);
        }
      } else {
        for (const code of cfg.universeCodes) {
          if (this.tradableCodeSet.has(code)) {
            derived.add(code);
          }
        }
      }
    }

    if (derived.size === 0) {
      return this.tradableSecurityCodes;
    }
    return Object.freeze(
      this.tradableSecurityCodes.filter((code) => derived.has(code)),
    );
  }

  private validateAndClassifyEvent(
    event: RealtimeBarEvent,
  ): ClassifiedRealtimeBarEvent | null {
    if (!event || typeof event !== 'object') {
      throw new InvalidPortfolioEngineConfigError(
        'RealtimeBarEvent must be a non-null object',
      );
    }
    assertValidSecurityCode(event.securityCode);
    if (
      typeof event.period !== 'number' ||
      !Number.isSafeInteger(event.period) ||
      event.period <= 0
    ) {
      throw new InvalidPortfolioEngineConfigError(
        `RealtimeBarEvent.period must be a positive safe integer, got ${String(event.period)}`,
      );
    }
    if (
      typeof event.barTimestampMs !== 'number' ||
      !Number.isFinite(event.barTimestampMs)
    ) {
      throw new InvalidPortfolioEngineConfigError(
        `RealtimeBarEvent.barTimestampMs must be a finite number, got ${String(event.barTimestampMs)}`,
      );
    }
    if (
      typeof event.effectiveMs !== 'number' ||
      !Number.isFinite(event.effectiveMs)
    ) {
      throw new InvalidPortfolioEngineConfigError(
        `RealtimeBarEvent.effectiveMs must be a finite number, got ${String(event.effectiveMs)}`,
      );
    }

    const status: RealtimeBarStatus =
      event.status ?? REALTIME_BAR_STATUS_CLOSED;
    if (
      status !== REALTIME_BAR_STATUS_CLOSED &&
      status !== REALTIME_BAR_STATUS_DISCARDED
    ) {
      throw new InvalidPortfolioEngineConfigError(
        `Unsupported RealtimeBarEvent.status: ${String(status)}`,
      );
    }

    if (status === REALTIME_BAR_STATUS_CLOSED) {
      if (!event.bar || typeof event.bar !== 'object') {
        throw new InvalidPortfolioEngineConfigError(
          'RealtimeBarEvent.bar must be a non-null StrategyBar when status is closed',
        );
      }
      if (event.bar.securityCode !== event.securityCode) {
        throw new InvalidPortfolioEngineConfigError(
          `RealtimeBarEvent.bar.securityCode (${event.bar.securityCode}) must match event.securityCode (${event.securityCode})`,
        );
      }
      if (
        !(event.bar.timestamp instanceof Date) ||
        Number.isNaN(event.bar.timestamp.getTime())
      ) {
        throw new InvalidPortfolioEngineConfigError(
          'RealtimeBarEvent.bar.timestamp must be a valid Date',
        );
      }
    }

    const lookupKey = seriesLookupKey(event.securityCode, event.period);
    const idempotencyKey = buildRealtimeBarIdempotencyKey(
      event.securityCode,
      event.period,
      event.barTimestampMs,
    );

    const engineSpec = this.engineStreamByKey.get(lookupKey);
    if (engineSpec !== undefined) {
      return {
        rawEvent: event,
        idempotencyKey,
        lookupKey,
        securityCode: event.securityCode,
        period: event.period,
        bar: event.bar,
        barTimeMs: event.barTimestampMs,
        effectiveMs: event.effectiveMs,
        status,
        isEngineTick: true,
        isTradable: true,
        tickKind: engineSpec.tickKind,
        tickPriority: engineSpec.tickPriority,
      };
    }

    const bgSpec = this.backgroundStreamByKey.get(lookupKey);
    if (bgSpec !== undefined) {
      return {
        rawEvent: event,
        idempotencyKey,
        lookupKey,
        securityCode: event.securityCode,
        period: event.period,
        bar: event.bar,
        barTimeMs: event.barTimestampMs,
        effectiveMs: event.effectiveMs,
        status,
        isEngineTick: false,
        isTradable: bgSpec.isTradable,
        tickPriority: BACKGROUND_TICK_PRIORITY,
      };
    }

    return null;
  }

  private checkOutOfOrderReason(
    effectiveMs: number,
    tickPriority: number,
  ): string | null {
    if (
      this.prewarmBoundaryEffectiveMs !== null &&
      effectiveMs < this.prewarmBoundaryEffectiveMs
    ) {
      return `effectiveMs (${effectiveMs}) precedes active hydration boundary (${this.prewarmBoundaryEffectiveMs})`;
    }
    if (
      this.lastPrewarmEffectiveMs !== null &&
      effectiveMs <= this.lastPrewarmEffectiveMs
    ) {
      return `effectiveMs (${effectiveMs}) does not advance past prewarm watermark (${this.lastPrewarmEffectiveMs})`;
    }
    if (this.lastCommittedEffectiveMs !== null) {
      if (effectiveMs < this.lastCommittedEffectiveMs) {
        return `effectiveMs (${effectiveMs}) precedes committed watermark (${this.lastCommittedEffectiveMs})`;
      }
      if (
        effectiveMs === this.lastCommittedEffectiveMs &&
        this.lastCommittedTickPriority !== null &&
        tickPriority <= this.lastCommittedTickPriority
      ) {
        return `tickPriority (${tickPriority}) at effectiveMs (${effectiveMs}) <= committed tickPriority (${this.lastCommittedTickPriority})`;
      }
    }
    return null;
  }

  private isPhaseCommitted(effectiveMs: number, tickPriority: number): boolean {
    if (this.lastCommittedEffectiveMs === null) {
      return false;
    }
    if (effectiveMs < this.lastCommittedEffectiveMs) {
      return true;
    }
    if (
      effectiveMs === this.lastCommittedEffectiveMs &&
      this.lastCommittedTickPriority !== null &&
      tickPriority <= this.lastCommittedTickPriority
    ) {
      return true;
    }
    return false;
  }

  private advanceWatermark(effectiveMs: number, tickPriority: number): void {
    const prevMs = this.lastCommittedEffectiveMs;
    if (prevMs === null || effectiveMs > prevMs) {
      this.lastCommittedEffectiveMs = effectiveMs;
      this.lastCommittedTickPriority = tickPriority;
      if (
        prevMs !== null &&
        getShanghaiDayIndex(effectiveMs) > getShanghaiDayIndex(prevMs)
      ) {
        this.pruneCommittedIdempotencyKeys();
      }
      return;
    }
    if (
      effectiveMs === prevMs &&
      (this.lastCommittedTickPriority === null ||
        tickPriority > this.lastCommittedTickPriority)
    ) {
      this.lastCommittedTickPriority = tickPriority;
    }
  }

  private recordProcessedBarKey(key: string, effectiveMs: number): void {
    this.processedIdempotencyKeys.set(key, effectiveMs);
    if (this.processedIdempotencyKeys.size > MAX_IDEMPOTENCY_KEY_CACHE_SIZE) {
      this.pruneCommittedIdempotencyKeys();
      this.enforceCapacityCapOnMap(this.processedIdempotencyKeys);
    }
  }

  private recordProcessedMinuteKey(key: string, effectiveMs: number): void {
    this.processedMinuteIdempotencyKeys.set(key, effectiveMs);
    if (
      this.processedMinuteIdempotencyKeys.size > MAX_IDEMPOTENCY_KEY_CACHE_SIZE
    ) {
      this.pruneCommittedIdempotencyKeys();
      this.enforceCapacityCapOnMap(this.processedMinuteIdempotencyKeys);
    }
  }

  private computeSafePruningWatermarkMs(): number | null {
    const watermark =
      this.lastCommittedEffectiveMs ?? this.lastPrewarmEffectiveMs;
    if (watermark === null) {
      return null;
    }
    let safeWatermark = watermark;
    for (const pendingMs of this.pendingByEffectiveMs.keys()) {
      if (pendingMs < safeWatermark) {
        safeWatermark = pendingMs;
      }
    }
    return safeWatermark;
  }

  private pruneMapBelowDayWatermark(
    cache: Map<string, number>,
    safeWatermarkMs: number,
    watermarkDayIndex: number,
  ): void {
    for (const [key, entryEffectiveMs] of cache) {
      if (
        entryEffectiveMs < safeWatermarkMs &&
        getShanghaiDayIndex(entryEffectiveMs) < watermarkDayIndex
      ) {
        cache.delete(key);
      }
    }
  }

  private enforceCapacityCapOnMap(cache: Map<string, number>): void {
    if (cache.size <= MAX_IDEMPOTENCY_KEY_CACHE_SIZE) {
      return;
    }
    const safeWatermarkMs = this.computeSafePruningWatermarkMs();
    if (safeWatermarkMs === null) {
      return;
    }
    for (const [key, entryEffectiveMs] of cache) {
      if (cache.size <= MAX_IDEMPOTENCY_KEY_CACHE_SIZE) {
        break;
      }
      if (entryEffectiveMs < safeWatermarkMs) {
        cache.delete(key);
      }
    }
  }

  private pruneCommittedIdempotencyKeys(): void {
    const safeWatermarkMs = this.computeSafePruningWatermarkMs();
    if (safeWatermarkMs === null) {
      return;
    }
    const watermarkDayIndex = getShanghaiDayIndex(safeWatermarkMs);
    this.pruneMapBelowDayWatermark(
      this.processedIdempotencyKeys,
      safeWatermarkMs,
      watermarkDayIndex,
    );
    this.pruneMapBelowDayWatermark(
      this.processedMinuteIdempotencyKeys,
      safeWatermarkMs,
      watermarkDayIndex,
    );
  }

  private appendClassifiedEventToSlot(
    slot: PendingTimeSlot,
    ev: ClassifiedRealtimeBarEvent,
  ): void {
    if (!ev.isEngineTick) {
      slot.backgroundEvents.set(ev.lookupKey, ev);
      return;
    }

    const tickKind = ev.tickKind!;
    let bucket = slot.engineBuckets.get(tickKind);
    if (bucket === undefined) {
      bucket = {
        tickKind,
        tickPriority: ev.tickPriority,
        entries: new Map<string, ClassifiedRealtimeBarEvent>(),
      };
      slot.engineBuckets.set(tickKind, bucket);
    }
    bucket.entries.set(ev.lookupKey, ev);
  }

  private bufferClassifiedEvent(ev: ClassifiedRealtimeBarEvent): void {
    let slot = this.pendingByEffectiveMs.get(ev.effectiveMs);
    if (slot === undefined) {
      slot = {
        effectiveMs: ev.effectiveMs,
        backgroundEvents: new Map<string, ClassifiedRealtimeBarEvent>(),
        engineBuckets: new Map<EngineTickKind, PendingEngineBucket>(),
      };
      this.pendingByEffectiveMs.set(ev.effectiveMs, slot);
    }
    this.appendClassifiedEventToSlot(slot, ev);
  }

  private collectExpectedBackgroundKeysAt(
    effectiveMs: number,
    slot: PendingTimeSlot,
  ): ReadonlySet<string> {
    const presentPeriods = new Set<number>();
    for (const ev of slot.backgroundEvents.values()) {
      presentPeriods.add(ev.period);
    }

    const expected = new Set<string>();
    for (const [period, specs] of this.backgroundStreamsByPeriod) {
      if (
        presentPeriods.has(period) ||
        isPeriodExpectedAtEffectiveMs(period, effectiveMs)
      ) {
        for (const spec of specs) {
          expected.add(spec.lookupKey);
        }
      }
    }
    return expected;
  }

  private collectExpectedEngineKeysForTickAt(
    tickKind: EngineTickKind,
    effectiveMs: number,
    bucket: PendingEngineBucket | undefined,
  ): ReadonlySet<string> {
    const specs = this.engineStreamsByTickKind.get(tickKind);
    if (specs === undefined || specs.length === 0) {
      return new Set<string>();
    }

    const presentPeriods = new Set<number>();
    if (bucket !== undefined) {
      for (const ev of bucket.entries.values()) {
        presentPeriods.add(ev.period);
      }
    }

    const expected = new Set<string>();
    for (const spec of specs) {
      if (
        presentPeriods.has(spec.period) ||
        isPeriodExpectedAtEffectiveMs(spec.period, effectiveMs)
      ) {
        expected.add(spec.lookupKey);
      }
    }
    return expected;
  }

  private async drainReadyBuckets(): Promise<{
    readonly committedBucketCount: number;
    readonly steps: PortfolioStepResult[];
  }> {
    const steps: PortfolioStepResult[] = [];
    let committedBucketCount = 0;

    while (this.pendingByEffectiveMs.size > 0) {
      let earliestMs = Number.POSITIVE_INFINITY;
      for (const ts of this.pendingByEffectiveMs.keys()) {
        if (ts < earliestMs) {
          earliestMs = ts;
        }
      }
      const slot = this.pendingByEffectiveMs.get(earliestMs)!;
      let progressed = false;

      // 1. 优先检查背景窗口 Bar 阶段（tickPriority = 0）
      if (!this.isPhaseCommitted(earliestMs, BACKGROUND_TICK_PRIORITY)) {
        const expectedBgKeys = this.collectExpectedBackgroundKeysAt(
          earliestMs,
          slot,
        );
        if (expectedBgKeys.size > 0) {
          const allBgArrived = this.areAllKeysPresent(
            expectedBgKeys,
            slot.backgroundEvents,
          );
          if (!allBgArrived) {
            break;
          }
          this.commitBackgroundEvents(earliestMs, slot.backgroundEvents);
          slot.backgroundEvents.clear();
          committedBucketCount += 1;
          progressed = true;
        }
      }

      // 2. 按严格优先级依次检查同刻各引擎 Tick 桶（BAR_CLOSE_5M -> BAR_CLOSE_30M -> MARKET_CLOSE_1500）
      let maxBufferedPriority = -1;
      for (const bucket of slot.engineBuckets.values()) {
        if (
          bucket.entries.size > 0 &&
          bucket.tickPriority > maxBufferedPriority
        ) {
          maxBufferedPriority = bucket.tickPriority;
        }
      }

      let blockedInSlot = false;
      for (const tickKind of this.orderedEngineTickKinds) {
        const tickPriority = getTickPriority(tickKind);
        if (this.isPhaseCommitted(earliestMs, tickPriority)) {
          continue;
        }
        const bucket = slot.engineBuckets.get(tickKind);
        const hasBuffered = bucket !== undefined && bucket.entries.size > 0;
        const expectedKeys = this.collectExpectedEngineKeysForTickAt(
          tickKind,
          earliestMs,
          bucket,
        );

        if (!hasBuffered) {
          // 若存在更高优先级且本刻预期闭合的桶尚未到达，阻断低优先级同刻桶提前释放
          if (maxBufferedPriority > tickPriority && expectedKeys.size > 0) {
            blockedInSlot = true;
            break;
          }
          continue;
        }

        const allArrived =
          expectedKeys.size > 0 &&
          this.areAllKeysPresent(expectedKeys, bucket.entries);
        if (!allArrived) {
          blockedInSlot = true;
          break;
        }

        const stepResult = await this.commitEngineBucket(
          earliestMs,
          tickKind,
          tickPriority,
          bucket.entries,
        );
        slot.engineBuckets.delete(tickKind);
        committedBucketCount += 1;
        progressed = true;
        if (stepResult !== null) {
          steps.push(stepResult);
        }
      }

      if (slot.backgroundEvents.size === 0 && slot.engineBuckets.size === 0) {
        this.pendingByEffectiveMs.delete(earliestMs);
      }

      if (blockedInSlot || !progressed) {
        break;
      }
    }

    return { committedBucketCount, steps };
  }

  private async forceFlushSlot(slot: PendingTimeSlot): Promise<{
    readonly committedBucketCount: number;
    readonly steps: PortfolioStepResult[];
  }> {
    const steps: PortfolioStepResult[] = [];
    let committedBucketCount = 0;

    if (slot.backgroundEvents.size > 0) {
      this.commitBackgroundEvents(slot.effectiveMs, slot.backgroundEvents);
      slot.backgroundEvents.clear();
      committedBucketCount += 1;
    }

    const sortedBuckets = [...slot.engineBuckets.values()].sort(
      (a, b) => a.tickPriority - b.tickPriority,
    );
    for (const bucket of sortedBuckets) {
      if (bucket.entries.size === 0) {
        continue;
      }
      const stepResult = await this.commitEngineBucket(
        slot.effectiveMs,
        bucket.tickKind,
        bucket.tickPriority,
        bucket.entries,
      );
      committedBucketCount += 1;
      if (stepResult !== null) {
        steps.push(stepResult);
      }
    }
    slot.engineBuckets.clear();

    return { committedBucketCount, steps };
  }

  private areAllKeysPresent(
    expectedKeys: ReadonlySet<string>,
    arrivedMap: ReadonlyMap<string, ClassifiedRealtimeBarEvent>,
  ): boolean {
    for (const key of expectedKeys) {
      if (!arrivedMap.has(key)) {
        return false;
      }
    }
    return true;
  }

  private commitBackgroundEvents(
    effectiveMs: number,
    eventsMap: ReadonlyMap<string, ClassifiedRealtimeBarEvent>,
  ): void {
    const ordered = [...eventsMap.values()].sort(comparePanelBarEvents);
    for (const ev of ordered) {
      if (ev.status !== REALTIME_BAR_STATUS_DISCARDED) {
        this.windowStore.pushBarByKey(ev.lookupKey, ev.bar);
      }
    }
    this.committedBucketCount += 1;
    this.advanceWatermark(effectiveMs, BACKGROUND_TICK_PRIORITY);
  }

  private async commitEngineBucket(
    effectiveMs: number,
    tickKind: EngineTickKind,
    tickPriority: number,
    entriesMap: ReadonlyMap<string, ClassifiedRealtimeBarEvent>,
  ): Promise<PortfolioStepResult | null> {
    const ordered = [...entriesMap.values()].sort(comparePanelBarEvents);
    const tickBars = new Map<SecurityCode, StrategyBar>();

    for (const ev of ordered) {
      if (ev.status !== REALTIME_BAR_STATUS_DISCARDED) {
        this.windowStore.pushBarByKey(ev.lookupKey, ev.bar);
        tickBars.set(ev.securityCode, ev.bar);
      }
    }

    let stepResult: PortfolioStepResult | null = null;
    if (tickBars.size > 0) {
      this.notifyBeforeStepCompleteness(
        effectiveMs,
        tickKind,
        ordered,
        tickBars,
      );
      const slice = assemblePanelSlice({
        effectiveMs,
        tickKind,
        barsBySecurity: tickBars,
        windowStore: this.windowStore,
      });
      stepResult = await this.engine.step(slice);
      this.stepCount += 1;
    }

    this.committedBucketCount += 1;
    this.advanceWatermark(effectiveMs, tickPriority);
    return stepResult;
  }

  private notifyBeforeStepCompleteness(
    effectiveMs: number,
    tickKind: EngineTickKind,
    ordered: readonly ClassifiedRealtimeBarEvent[],
    tickBars: ReadonlyMap<SecurityCode, StrategyBar>,
  ): void {
    if (!this.onBeforeStep) return;
    const presentPeriods = new Set(ordered.map((ev) => ev.period));
    const expectedCodes = [
      ...new Set(
        (this.engineStreamsByTickKind.get(tickKind) ?? [])
          .filter(
            (s) =>
              presentPeriods.has(s.period) ||
              isPeriodExpectedAtEffectiveMs(s.period, effectiveMs),
          )
          .map((s) => s.securityCode),
      ),
    ].sort();
    this.onBeforeStep({
      effectiveTime: new Date(effectiveMs),
      tickKind,
      expectedCodes,
      arrivedCodes: [...tickBars.keys()].sort(),
      missingCodes: expectedCodes.filter((code) => !tickBars.has(code)),
    });
  }

  private buildCrossSectionalPrewarmStrategiesByTick(): ReadonlyMap<
    EngineTickKind,
    readonly RegisteredStrategyConfig[]
  > {
    const byTick = new Map<EngineTickKind, RegisteredStrategyConfig[]>();
    for (const cfg of this.strategies) {
      if (typeof cfg.crossSectionalPlugin?.prewarmSlice !== 'function') {
        continue;
      }
      for (const tickKind of cfg.schedule.decisionTicks) {
        let list = byTick.get(tickKind);
        if (!list) {
          list = [];
          byTick.set(tickKind, list);
        }
        if (!list.includes(cfg)) {
          list.push(cfg);
        }
      }
    }
    return byTick;
  }

  private async processPrewarmEvent(
    ev: ClassifiedRealtimeBarEvent,
    prewarmedDecisionKeys: Set<string>,
  ): Promise<void> {
    this.recordProcessedBarKey(ev.idempotencyKey, ev.effectiveMs);
    this.prewarmEventCount += 1;
    this.lastPrewarmEffectiveMs = ev.effectiveMs;

    if (ev.status !== REALTIME_BAR_STATUS_DISCARDED) {
      const pushed = this.windowStore.pushBarByKey(ev.lookupKey, ev.bar);
      if (pushed) {
        if (ev.isTradable && this.decisionPeriodSet.has(ev.period)) {
          prewarmedDecisionKeys.add(ev.lookupKey);
        }
        if (
          ev.isTradable &&
          (ev.period === DAILY_PERIOD_MINUTES ||
            this.decisionPeriodSet.has(ev.period))
        ) {
          this.observePrewarmBarOnBroker(ev);
        }
      }
      if (this.onPrewarmBar !== undefined) {
        await this.onPrewarmBar(ev.rawEvent);
      }
    }
  }

  private observePrewarmBarOnBroker(ev: ClassifiedRealtimeBarEvent): void {
    const prewarmSlice: PanelSlice = {
      effectiveTime: new Date(ev.effectiveMs),
      tickKind: mapPeriodToTickKind(ev.period),
      barsBySecurity: new Map([[ev.securityCode, ev.bar]]),
      tradableMask: new Map([[ev.securityCode, ev.bar.isSuspended !== true]]),
      blackboard: EMPTY_FROZEN_BLACKBOARD,
    };
    this.engine.broker.observeSliceBars(prewarmSlice);
  }

  private async runSilentPrewarmForDecisionFlowPlugins(
    prewarmedDecisionKeys: ReadonlySet<string>,
  ): Promise<void> {
    const prewarmAttributes = this.windowStore.buildAttributesSnapshot();

    for (const cfg of this.strategies) {
      if (!cfg.timeSeriesPlugins || cfg.timeSeriesPlugins.length === 0) {
        continue;
      }
      const targetCodes = cfg.universeCodes ?? this.tradableSecurityCodes;

      for (const entry of cfg.timeSeriesPlugins) {
        if (!(entry.plugin instanceof DecisionFlowAlphaPlugin)) {
          continue;
        }
        for (const code of targetCodes) {
          for (const period of this.decisionPeriods) {
            const tickKind = mapPeriodToTickKind(period);
            if (!cfg.schedule.decisionTicks.includes(tickKind)) {
              continue;
            }
            const lookupKey = seriesLookupKey(code, period);
            if (!prewarmedDecisionKeys.has(lookupKey)) {
              continue;
            }
            const series = this.windowStore.readSeriesByKey(lookupKey);
            const lastBar = series[series.length - 1]?.rawBar;
            if (!lastBar) {
              continue;
            }
            const effectiveTime = availabilityKey({
              period,
              timestamp: lastBar.timestamp,
            });
            await entry.plugin.evaluateSilent({
              securityCode: code,
              timestamp: effectiveTime,
              period,
              attributes: new Map(prewarmAttributes),
            });
          }
        }
      }
    }
  }

  private validateMinuteBarEvent(
    event: RealtimeMinuteBarEvent,
  ): ValidatedMinuteBarEvent {
    if (!event || typeof event !== 'object') {
      throw new InvalidPortfolioEngineConfigError(
        'RealtimeMinuteBarEvent must be a non-null object',
      );
    }
    assertValidSecurityCode(event.securityCode);
    if (
      typeof event.barTimestampMs !== 'number' ||
      !Number.isFinite(event.barTimestampMs)
    ) {
      throw new InvalidPortfolioEngineConfigError(
        `RealtimeMinuteBarEvent.barTimestampMs must be a finite number, got ${String(event.barTimestampMs)}`,
      );
    }
    if (
      typeof event.effectiveMs !== 'number' ||
      !Number.isFinite(event.effectiveMs)
    ) {
      throw new InvalidPortfolioEngineConfigError(
        `RealtimeMinuteBarEvent.effectiveMs must be a finite number, got ${String(event.effectiveMs)}`,
      );
    }

    const status: RealtimeBarStatus =
      event.status ?? REALTIME_BAR_STATUS_CLOSED;
    if (
      status !== REALTIME_BAR_STATUS_CLOSED &&
      status !== REALTIME_BAR_STATUS_DISCARDED
    ) {
      throw new InvalidPortfolioEngineConfigError(
        `Unsupported RealtimeMinuteBarEvent.status: ${String(status)}`,
      );
    }

    let normalizedBar: StrategyBar | null = null;
    let rawSource: StrategyBar['source'] | undefined;

    if (status === REALTIME_BAR_STATUS_CLOSED) {
      if (!event.bar || typeof event.bar !== 'object') {
        throw new InvalidPortfolioEngineConfigError(
          'RealtimeMinuteBarEvent.bar must be a non-null StrategyBar when status is closed',
        );
      }
      if (event.bar.securityCode !== event.securityCode) {
        throw new InvalidPortfolioEngineConfigError(
          `RealtimeMinuteBarEvent.bar.securityCode (${event.bar.securityCode}) must match event.securityCode (${event.securityCode})`,
        );
      }
      if (event.bar.period !== MINUTE_PERIOD_MINUTES) {
        throw new InvalidPortfolioEngineConfigError(
          `RealtimeMinuteBarEvent.bar.period must be ${MINUTE_PERIOD_MINUTES}, got ${String(event.bar.period)}`,
        );
      }
      if (
        !(event.bar.timestamp instanceof Date) ||
        Number.isNaN(event.bar.timestamp.getTime())
      ) {
        throw new InvalidPortfolioEngineConfigError(
          'RealtimeMinuteBarEvent.bar.timestamp must be a valid Date',
        );
      }
      if (event.bar.timestamp.getTime() !== event.barTimestampMs) {
        throw new InvalidPortfolioEngineConfigError(
          `RealtimeMinuteBarEvent.bar.timestamp (${event.bar.timestamp.getTime()}) must match barTimestampMs (${event.barTimestampMs})`,
        );
      }
      if (event.bar.type !== STRATEGY_BAR_TYPE_COMPLETE) {
        throw new InvalidPortfolioEngineConfigError(
          `RealtimeMinuteBarEvent.bar.type must be ${STRATEGY_BAR_TYPE_COMPLETE} when status is closed, got ${String(event.bar.type)}`,
        );
      }
      normalizedBar = toCanonicalStrategyBar(event.bar);
      rawSource = normalizedBar.source;
    } else {
      rawSource = event.bar?.source;
    }

    const idempotencyKey = buildRealtimeBarIdempotencyKey(
      event.securityCode,
      MINUTE_PERIOD_MINUTES,
      event.barTimestampMs,
    );

    return {
      rawEvent: event,
      idempotencyKey,
      securityCode: event.securityCode,
      barTimestampMs: event.barTimestampMs,
      effectiveMs: event.effectiveMs,
      status,
      normalizedBar,
      rawSource,
    };
  }

  private checkMinuteOutOfOrderReason(
    validated: ValidatedMinuteBarEvent,
    spec: SecurityMinuteAggregationSpec,
  ): string | null {
    const lastMinuteMs = this.lastMinuteBarTimestampMsBySecurity.get(
      validated.securityCode,
    );
    if (lastMinuteMs !== undefined && validated.barTimestampMs < lastMinuteMs) {
      return `1m barTimestampMs (${validated.barTimestampMs}) precedes security 1m watermark (${lastMinuteMs})`;
    }

    let firstOutOfOrderReason: string | null = null;
    for (const [period, tickPriority] of spec.streamPrioritiesByPeriod) {
      const slotEffectiveMs = resolveContainingSlotEffectiveMs(
        validated.barTimestampMs,
        period,
        validated.effectiveMs,
      );
      const engineOutOfOrderReason = this.checkOutOfOrderReason(
        slotEffectiveMs,
        tickPriority,
      );
      if (engineOutOfOrderReason === null) {
        return null;
      }
      if (firstOutOfOrderReason === null) {
        firstOutOfOrderReason = engineOutOfOrderReason;
      }
    }

    return firstOutOfOrderReason;
  }

  private deriveEventsFromMinuteBar(
    validated: ValidatedMinuteBarEvent,
    spec: SecurityMinuteAggregationSpec,
  ): readonly RealtimeBarEvent[] {
    const resolvedSource = validated.rawSource ?? spec.lastSource;
    if (validated.status === REALTIME_BAR_STATUS_CLOSED) {
      spec.lastSource = resolvedSource;
    }

    const derivedEvents: RealtimeBarEvent[] = [];

    if (spec.hasDirectMinuteStream) {
      derivedEvents.push({
        securityCode: validated.securityCode,
        period: MINUTE_PERIOD_MINUTES,
        bar:
          validated.normalizedBar ??
          createDiscardedPlaceholderBar(
            validated.securityCode,
            MINUTE_PERIOD_MINUTES,
            validated.barTimestampMs,
            resolvedSource,
          ),
        barTimestampMs: validated.barTimestampMs,
        effectiveMs: validated.effectiveMs,
        status: validated.status,
      });
    }

    if (spec.builder === null || spec.sortedAggregationPeriods.length === 0) {
      return derivedEvents;
    }

    const triggerOutcome =
      validated.status === REALTIME_BAR_STATUS_DISCARDED
        ? STRATEGY_TRIGGER_OUTCOME_DISCARDED
        : STRATEGY_TRIGGER_OUTCOME_SEALED;
    const trigger = createRealtimeMinuteTrigger(
      resolvedSource,
      new Date(validated.barTimestampMs),
      triggerOutcome,
    );
    const emittedBars = spec.builder.accept(
      trigger,
      validated.normalizedBar,
      spec.aggregationPeriodSet,
    );

    if (validated.status !== REALTIME_BAR_STATUS_DISCARDED) {
      for (const derivedBar of emittedBars) {
        const derivedBarTimestampMs = derivedBar.timestamp.getTime();
        const derivedEffectiveMs = availabilityKey({
          period: derivedBar.period,
          timestamp: derivedBar.timestamp,
        }).getTime();
        derivedEvents.push({
          securityCode: validated.securityCode,
          period: derivedBar.period,
          bar: derivedBar,
          barTimestampMs: derivedBarTimestampMs,
          effectiveMs: derivedEffectiveMs,
          status: REALTIME_BAR_STATUS_CLOSED,
        });
      }
      return derivedEvents;
    }

    const emittedByPeriod = new Map<number, StrategyBar>();
    for (const derivedBar of emittedBars) {
      emittedByPeriod.set(derivedBar.period, derivedBar);
    }

    const closingSpecs = resolveClosingPeriodsForMinute(
      validated.barTimestampMs,
      spec.sortedAggregationPeriods,
    );
    for (const closing of closingSpecs) {
      const emittedBar = emittedByPeriod.get(closing.period);
      if (emittedBar !== undefined) {
        const derivedBarTimestampMs = emittedBar.timestamp.getTime();
        const derivedEffectiveMs = availabilityKey({
          period: emittedBar.period,
          timestamp: emittedBar.timestamp,
        }).getTime();
        derivedEvents.push({
          securityCode: validated.securityCode,
          period: emittedBar.period,
          bar: emittedBar,
          barTimestampMs: derivedBarTimestampMs,
          effectiveMs: derivedEffectiveMs,
          status: REALTIME_BAR_STATUS_CLOSED,
        });
      } else {
        derivedEvents.push({
          securityCode: validated.securityCode,
          period: closing.period,
          bar: createDiscardedPlaceholderBar(
            validated.securityCode,
            closing.period,
            closing.barTimestampMs,
            resolvedSource,
          ),
          barTimestampMs: closing.barTimestampMs,
          effectiveMs: closing.effectiveMs,
          status: REALTIME_BAR_STATUS_DISCARDED,
        });
      }
    }

    return derivedEvents;
  }

  private partitionInFlightIntradayTail(
    activeEvents: readonly ClassifiedRealtimeBarEvent[],
    intradayDerivedKeys: ReadonlySet<string>,
  ): {
    readonly readyActiveEvents: readonly ClassifiedRealtimeBarEvent[];
    readonly deferredTailEvents: readonly ClassifiedRealtimeBarEvent[];
  } {
    if (intradayDerivedKeys.size === 0 || activeEvents.length === 0) {
      return { readyActiveEvents: activeEvents, deferredTailEvents: [] };
    }

    const inFlightPeriodSlotKeys = new Set<string>();
    for (const [securityCode, lastMs] of this
      .lastMinuteBarTimestampMsBySecurity) {
      const spec = this.minuteSpecBySecurity.get(securityCode);
      if (spec === undefined || spec.sortedAggregationPeriods.length === 0) {
        continue;
      }
      const closingPeriodSet = new Set(
        resolveClosingPeriodsForMinute(
          lastMs,
          spec.sortedAggregationPeriods,
        ).map((c) => c.period),
      );
      for (const period of spec.sortedAggregationPeriods) {
        if (closingPeriodSet.has(period)) {
          continue;
        }
        const slotEffectiveMs = resolveContainingSlotEffectiveMs(
          lastMs,
          period,
          lastMs + MS_PER_MINUTE,
        );
        inFlightPeriodSlotKeys.add(
          `${period}${REALTIME_IDEMPOTENCY_SEPARATOR}${slotEffectiveMs}`,
        );
      }
    }

    let firstIntradayEffectiveMs: number | null = null;
    for (const ev of activeEvents) {
      if (intradayDerivedKeys.has(ev.idempotencyKey)) {
        firstIntradayEffectiveMs = ev.effectiveMs;
        break;
      }
    }
    if (firstIntradayEffectiveMs === null) {
      return { readyActiveEvents: activeEvents, deferredTailEvents: [] };
    }

    let firstDeferredIndex = -1;
    let cursor = 0;
    while (cursor < activeEvents.length) {
      const slotEffectiveMs = activeEvents[cursor].effectiveMs;
      if (slotEffectiveMs < firstIntradayEffectiveMs) {
        cursor += 1;
        continue;
      }

      const slotStartIndex = cursor;
      const slot: PendingTimeSlot = {
        effectiveMs: slotEffectiveMs,
        backgroundEvents: new Map<string, ClassifiedRealtimeBarEvent>(),
        engineBuckets: new Map<EngineTickKind, PendingEngineBucket>(),
      };
      let hasInFlightPeriodSlot = false;

      while (
        cursor < activeEvents.length &&
        activeEvents[cursor].effectiveMs === slotEffectiveMs
      ) {
        const ev = activeEvents[cursor];
        cursor += 1;
        if (
          intradayDerivedKeys.has(ev.idempotencyKey) &&
          inFlightPeriodSlotKeys.has(
            `${ev.period}${REALTIME_IDEMPOTENCY_SEPARATOR}${ev.effectiveMs}`,
          )
        ) {
          hasInFlightPeriodSlot = true;
        }
        this.appendClassifiedEventToSlot(slot, ev);
      }

      if (
        hasInFlightPeriodSlot ||
        !this.isIntradayHydrationSlotComplete(slot)
      ) {
        firstDeferredIndex = slotStartIndex;
        break;
      }
    }

    if (firstDeferredIndex === -1) {
      return { readyActiveEvents: activeEvents, deferredTailEvents: [] };
    }

    return {
      readyActiveEvents: activeEvents.slice(0, firstDeferredIndex),
      deferredTailEvents: activeEvents.slice(firstDeferredIndex),
    };
  }

  private isIntradayHydrationSlotComplete(slot: PendingTimeSlot): boolean {
    const expectedBgKeys = this.collectExpectedBackgroundKeysAt(
      slot.effectiveMs,
      slot,
    );
    if (
      expectedBgKeys.size > 0 &&
      !this.areAllKeysPresent(expectedBgKeys, slot.backgroundEvents)
    ) {
      return false;
    }

    for (const tickKind of this.orderedEngineTickKinds) {
      const bucket = slot.engineBuckets.get(tickKind);
      const expectedKeys = this.collectExpectedEngineKeysForTickAt(
        tickKind,
        slot.effectiveMs,
        bucket,
      );
      if (
        expectedKeys.size > 0 &&
        (bucket === undefined ||
          !this.areAllKeysPresent(expectedKeys, bucket.entries))
      ) {
        return false;
      }
    }

    return true;
  }
}
