import type { StrategyBar } from '@app/market-data';
import type { PriorityStrategyBudgetArbiterOptions } from '../arbiter/strategy-budget-arbiter';
import type {
  BrokerExecutionMode,
  MultiAssetBrokerOptions,
} from '../broker/broker.types';
import type { MultiAssetBroker } from '../broker/multi-asset-broker';
import type {
  EngineTickKind,
  PortfolioLedgerSnapshot,
  PortfolioRebalancer,
  PositionExitPlugin,
  RiskLockoutRule,
  SecurityCode,
  SecurityLotSizeMap,
  StrategyBudgetArbiter,
} from '../contracts/types';
import type {
  ContextBlackboardEvaluator,
  PortfolioStepResult,
  RegisteredStrategyConfig,
} from '../engine/engine.types';
import type { InMemoryExitStateStore } from '../exit/exit-state-store';
import type { PortfolioLedgerOptions } from '../ledger/ledger.types';
import type { PortfolioLedger } from '../ledger/portfolio-ledger';
import type { InMemoryRiskLockoutRegistry } from '../lockout/risk-lockout-registry';

/** 上游实时 Bar 事件封存状态：`closed` 为有效封存 K 线，`discarded` 为显式停牌/丢弃占位。 */
export type RealtimeBarStatus = 'closed' | 'discarded';

/**
 * 实时组合运行时单根 Bar 输入事件（全程以 `securityCode` 标识标的）。
 */
export interface RealtimeBarEvent {
  readonly securityCode: SecurityCode;
  readonly period: number;
  readonly bar: StrategyBar;
  /** Bar 规范化时间戳（毫秒），用于 `(securityCode, period, barTimestamp)` 精确幂等键。 */
  readonly barTimestampMs: number;
  /** Bar 可用/闭合时刻（毫秒），与离线 `strategy-panel-runner.ts` 的 `availabilityKey` 口径完全一致。 */
  readonly effectiveMs: number;
  /** 可选：上游显式标记该刻停牌或丢弃，允许横截面无需等待超时即可推进。 */
  readonly status?: RealtimeBarStatus;
}

/**
 * 实时组合运行时单根 `1m` K 线输入事件（全程以 `securityCode` 标识标的）。
 */
export interface RealtimeMinuteBarEvent {
  readonly securityCode: SecurityCode;
  /** `1m` K 线事实（`status !== 'discarded'` 时必填且 `period === 1`）。 */
  readonly bar: StrategyBar;
  /** `1m` 桶规范化左标时间戳（毫秒），用于 `(securityCode, 1, barTimestampMs)` 精确幂等键。 */
  readonly barTimestampMs: number;
  /** `1m` 封存可用时刻（毫秒，左标 + 1 分钟，与 `availabilityKey` 口径完全一致）。 */
  readonly effectiveMs: number;
  /** 可选：上游显式标记该分钟停牌或丢弃，命中目标周期边界时自动向横截面投递缺席通知。 */
  readonly status?: RealtimeBarStatus;
}

/**
 * 细粒度纯上下文标的流声明（仅更新 `TickBlackboard` 全局及标的滑窗，绝不进入 `tradableMask`）。
 */
export interface RealtimeExternalContextTarget {
  readonly securityCode: SecurityCode;
  readonly period: number;
  readonly windowBudget?: number;
}

/**
 * `RealtimePortfolioRuntime` 构造配置：
 * - 完整复用并透传 `PortfolioEngine` `[0]..[7]` 标准分层插槽；
 * - 严格隔离交易标的池与纯上下文标的池；
 * - 强制锁定 `batchFastMode: false`（传入 `true` 构造期 fail-fast 抛错）。
 */
export interface RealtimeBeforeStepInfo {
  readonly effectiveTime: Date;
  readonly tickKind: EngineTickKind;
  readonly expectedCodes: readonly SecurityCode[];
  readonly arrivedCodes: readonly SecurityCode[];
  readonly missingCodes: readonly SecurityCode[];
}

export interface RealtimePortfolioRuntimeOptions {
  /** `[1/3B/4]` 注册策略列表（含 `DecisionFlowAlphaPlugin` / `CrossSectionalPlugin` / `optimizer` / `exitPlugins`）。 */
  readonly strategies: readonly RegisteredStrategyConfig[];
  /** `[7]` 可选预构造双层账本实例（与 `ledgerOptions` 二选一）。 */
  readonly ledger?: PortfolioLedger;
  /** `[7]` 双层账本构造参数（当未直接传入 `ledger` 时必填）。 */
  readonly ledgerOptions?: PortfolioLedgerOptions;
  /** `[0]` 市场背景板与公共特征预求值器列表。 */
  readonly contextEvaluators?: readonly ContextBlackboardEvaluator[];
  /** `[2]` 冷却锁注册表。 */
  readonly lockoutRegistry?: InMemoryRiskLockoutRegistry;
  /** `[3A]` 跨策略资金仲裁器。 */
  readonly arbiter?: StrategyBudgetArbiter;
  /** `[3A]` 默认优先级仲裁器构造参数。 */
  readonly arbiterOptions?: Omit<PriorityStrategyBudgetArbiterOptions, 'rules'>;
  /** `[4]` 独立出场状态托管存储。 */
  readonly exitStateStore?: InMemoryExitStateStore;
  /** `[4]` 可选运行时级出场插件列表（与各策略 `exitPlugins` 按引用去重合并）。 */
  readonly exitPlugins?: readonly PositionExitPlugin[];
  /** `[4]` 可选单个运行时级出场插件快捷插槽（等价于追加到 `exitPlugins`）。 */
  readonly positionExitPlugin?: PositionExitPlugin;
  /** `[4]` 可选运行时级默认出场冷却锁规则（当策略未显式声明 `exitLockoutRule` 时继承）。 */
  readonly exitLockoutRule?: RiskLockoutRule;
  /** 可选预热期回调钩子：仅在 `hydrate()` 预热段 (`effectiveMs < activeFromEffectiveMs`) 触发，严禁触发交易。 */
  readonly onPrewarmBar?: (event: RealtimeBarEvent) => void | Promise<void>;
  /** 可选步进前只读观测钩子：在提交引擎结算步前上报本切片预期/已到/缺失标的集合（G-03 齐套性门禁）。 */
  readonly onBeforeStep?: (info: RealtimeBeforeStepInfo) => void;
  /** `[5/7]` 默认调仓器。 */
  readonly rebalancer?: PortfolioRebalancer;
  /** `[6/7]` 多标的撮合执行层。 */
  readonly broker?: MultiAssetBroker;
  /** `[6/7]` 默认撮合层构造参数。 */
  readonly brokerOptions?: MultiAssetBrokerOptions;
  /** 按标的覆写最小交易手数（如 `000001.SH` 配 `1`，ETF 默认 `100`）。 */
  readonly lotSizeBySecurity?:
    | SecurityLotSizeMap
    | Readonly<Record<string, number>>;
  /** 撮合口径（`same_bar_close` 或 `next_bar_open`）。 */
  readonly executionMode?: BrokerExecutionMode;
  /** 5m 空仓切片快进开关（默认 `true`，允许显式关闭）。 */
  readonly enableSkipTickFastPath?: boolean;
  /** 实时安全锁：强制锁定 `false`，显式传入 `true` 构造阶段直接抛错拒绝。 */
  readonly batchFastMode?: boolean;

  /** 参与组合交易、`tradableMask` 与横截面凑齐的交易标的池（非空）。 */
  readonly tradableSecurityCodes: readonly SecurityCode[];
  /** 可选 T+0 结算白名单（透传至 `PortfolioEngine`、`PortfolioLedger` 与 `[4]` 出场插件）。 */
  readonly t0SecurityCodes?:
    | readonly SecurityCode[]
    | ReadonlySet<SecurityCode>;
  /** 纯上下文标的池（仅更新 `TickBlackboard` 滑窗，严禁进入 `tradableMask` 或生成交易指令）。 */
  readonly contextSecurityCodes?: readonly SecurityCode[];
  /** 细粒度纯上下文目标声明（按 `(securityCode, period)` 精确声明外部背景序列）。 */
  readonly externalContextTargets?: readonly RealtimeExternalContextTarget[];

  /** 触发决策步进 (`engine.step`) 的主周期列表（如 `[30]`、`[1440]`、`[30, 1440]`）。 */
  readonly decisionPeriods: readonly number[];
  /** 触发独立风控出场巡检步进 (`engine.step`) 的高频周期列表（如 `[5]`）。 */
  readonly exitSurveillancePeriods?: readonly number[];
  /** 仅更新滑窗但不触发 `engine.step()` 的纯背景板/上下文周期列表（如 `[1440]`、`[60]`）。 */
  readonly contextPeriods?: readonly number[];
  /** 可选：按周期覆写交易标的横截面预期集合（省略时由各策略 `universeCodes` 与 `schedule` 自动派生）。 */
  readonly expectedTradableCodesByPeriod?: Readonly<
    Record<number, readonly SecurityCode[]>
  >;
  /** 可选：按周期指定默认有界滑窗容量（默认 `120`）。 */
  readonly windowBudgets?: Readonly<Record<number, number>>;
  /** 可选：按 `seriesLookupKey(securityCode, period)` 覆写单流滑窗容量。 */
  readonly windowBudgetBySecurityAndPeriod?: ReadonlyMap<string, number>;
}

export type RealtimeIngestStatus =
  | 'committed'
  | 'buffered'
  | 'duplicate'
  | 'out_of_order'
  | 'ignored';

export interface RealtimeIngestResult {
  readonly status: RealtimeIngestStatus;
  readonly idempotencyKey: string;
  readonly steps: readonly PortfolioStepResult[];
  readonly committedBucketCount?: number;
  readonly reason?: string;
}

export interface RealtimeFlushResult {
  readonly flushedBucketCount: number;
  readonly steps: readonly PortfolioStepResult[];
  readonly lastCommittedEffectiveMs: number | null;
}

export interface RealtimeHydrationInput {
  /** 来自历史持久层的多周期 Bar 事件（向后兼容既有字段；可与 `historicalEvents` 二选一或合并提供）。 */
  readonly events?: Iterable<RealtimeBarEvent>;
  /** `events` 的语义别名：来自历史持久层的 `5m / 30m / 1440m` 历史多周期 Bar 事件。 */
  readonly historicalEvents?: Iterable<RealtimeBarEvent>;
  /** 可选：来自盘中缓存的当日已封存 `1m` K 线流，按时间升序喂入各标的 `RealtimePeriodBuilder` 重建闭合桶与盘中半截桶。 */
  readonly intradayMinuteEvents?: Iterable<RealtimeMinuteBarEvent>;
  /** 可选：Phase 4 集合竞价官方开盘存证，消除冷启动 09:25–09:35 重启盲区。 */
  readonly openingAuctionEvents?: Iterable<
    RealtimeBarEvent | OpeningAuctionOpenBatch
  >;
  /** 可选活跃起始可用时刻（毫秒）：严格小于该值的历史/盘中派生事件仅做预热，大于等于该值的事件驱动 `engine.step()` 无损重建。 */
  readonly activeFromEffectiveMs?: number;
}

export interface OpeningAuctionOpenQuote {
  readonly securityCode: SecurityCode;
  readonly source: 'qmt' | 'tdx';
  readonly assetClass: 'ETF' | 'STOCK' | 'INDEX';
  readonly auctionStatus: 'MATCHED' | 'UNMATCHED' | 'SUSPENDED';
  readonly preCloseLi: string;
  readonly openPriceLi: string | null;
  readonly auctionVolumeLots: number;
  readonly bidVol1Lots: number;
  readonly askVol1Lots: number;
  readonly limitUpLi: string | null;
  readonly limitDownLi: string | null;
}

export interface OpeningAuctionOpenBatch {
  readonly schemaVersion: 1;
  readonly phase: 'PREVIEW_0922' | 'OPEN_0925';
  readonly tradingDay: string;
  readonly batchId: string;
  readonly quotes: readonly OpeningAuctionOpenQuote[];
}

export type OpeningAuctionSkipReason =
  | 'ALREADY_COMMITTED'
  | 'SELLER_UNMATCHED_DEFERRED_TO_0935';

export interface OpeningAuctionIngestionResult {
  readonly batchId: string;
  readonly effectiveMs: number;
  readonly skippedReason?: OpeningAuctionSkipReason;
  readonly blockedSellCodes?: readonly SecurityCode[];
  readonly steps: readonly PortfolioStepResult[];
}

export interface RealtimeCheckpointHydrationInput {
  /** 待恢复的原子检查点快照（含 `engine / broker / ledger / exitStateStore / lockoutRegistry / runtime`）。 */
  readonly checkpoint: import('../checkpoint/engine-state-checkpoint').EngineStateCheckpointV1;
  /** 用于纯预热滑窗及增量重放水位后历史 Bar 的多周期事件集合（预热阶段严禁调用 `engine.step()`）。 */
  readonly historicalEvents?: Iterable<RealtimeBarEvent>;
  /** 当日已封存 `1m` K 线流：重建半截 `5m/30m/1440m` 桶，仅严格晚于水位的派生桶触发增量步进。 */
  readonly intradayMinuteEvents?: Iterable<RealtimeMinuteBarEvent>;
  /** Phase 4 集合竞价官方开盘存证（支持 `RealtimeBarEvent` 或与 `OpeningAuctionBatchV1` 结构兼容的批次对象，严格按 `(effectiveMs, tickPriority)` 水位过滤）。 */
  readonly openingAuctionEvents?: Iterable<
    RealtimeBarEvent | OpeningAuctionOpenBatch
  >;
  /** 可选显式期望配置指纹（省略时使用当前运行时 `computeManifestHash()`）。 */
  readonly expectedManifestHash?: string;
  /** 是否校验 `manifestHash`（默认 `true`，fail-closed）。 */
  readonly verifyManifestHash?: boolean;
  /** 可选钩子：在 `executePrewarmWindow` 与 `restoreStateCheckpoint` 之后、`replayActiveEvents` 之前执行（用于恢复插件 `pluginStates` 防止预热回写覆盖）。 */
  readonly onCheckpointRestored?: (
    checkpoint: import('../checkpoint/engine-state-checkpoint').EngineStateCheckpointV1,
  ) => void | Promise<void>;
}

export interface RealtimeHydrationSummary {
  readonly prewarmEventCount: number;
  readonly activeEventCount: number;
  readonly stepCount: number;
  readonly lastCommittedEffectiveMs: number | null;
  readonly fillCount: number;
  readonly ledgerSnapshot: PortfolioLedgerSnapshot;
  readonly activeLockoutCount: number;
  readonly hasPendingNextBarBatch: boolean;
}

export interface RealtimeRuntimeStats {
  readonly hydrated: boolean;
  readonly ingestedCount: number;
  readonly prewarmEventCount: number;
  readonly activeHydrationEventCount: number;
  readonly committedBucketCount: number;
  readonly stepCount: number;
  readonly duplicateCount: number;
  readonly outOfOrderCount: number;
  readonly ignoredCount: number;
  readonly pendingBucketCount: number;
  readonly pendingEventCount: number;
  readonly lastCommittedEffectiveMs: number | null;
  readonly lastCommittedTickPriority: number | null;
  readonly activeLockoutCount: number;
  readonly hasPendingNextBarBatch: boolean;
  readonly deferredSellCount: number;
  readonly skippedTickCount: number;
}
