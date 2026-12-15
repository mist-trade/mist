import type { FactorPlugin, Li, SignalIntent } from '@app/strategy';
import type { CrossSectionalPlugin } from '../adapter/cross-sectional-plugin';
import type {
  PriorityStrategyBudgetArbiterOptions,
  StrategyArbiterRule,
} from '../arbiter/strategy-budget-arbiter';
import type { TickBlackboard } from '../blackboard/tick-blackboard';
import type {
  BrokerExecutionMode,
  BrokerFillRecord,
  BrokerRejectionRecord,
  DeferredSellOrder,
  MultiAssetBrokerOptions,
} from '../broker/broker.types';
import type { MultiAssetBroker } from '../broker/multi-asset-broker';
import type {
  EngineTickKind,
  OrderRequest,
  PanelSlice,
  PortfolioLedgerSnapshot,
  PortfolioOptimizer,
  PortfolioRebalancer,
  PositionExitPlugin,
  RiskLockoutRule,
  SecurityCode,
  SecurityLotSizeMap,
  StrategyBudgetArbiter,
  StrategyBudgetDirective,
  StrategyId,
  StrategySchedulePolicy,
  TargetIntent,
  TimeSeriesPluginAdapter,
} from '../contracts/types';
import type { InMemoryExitStateStore } from '../exit/exit-state-store';
import type {
  InternalNettingReceipt,
  PortfolioLedgerOptions,
} from '../ledger/ledger.types';
import type { PortfolioLedger } from '../ledger/portfolio-ledger';
import type { InMemoryRiskLockoutRegistry } from '../lockout/risk-lockout-registry';

/**
 * `[0]` 市场背景板与公共特征预求值器：
 * 仅在 `[0]` 阶段持有可写 `TickBlackboard`，求值结束后引擎强制 `freeze()`。
 */
export interface ContextBlackboardEvaluator {
  readonly id: string;
  /** 可选：声明该求值器仅在指定 tickKind 触发（省略时每次非快进切片均触发）。 */
  readonly subscribedTicks?: readonly EngineTickKind[];
  /** 可选：声明该求值器覆盖的标的代码集合（供启动期 offenseSecurityCode 一致性校验）。 */
  readonly securityCodes?: readonly SecurityCode[];
  evaluate(blackboard: TickBlackboard, slice: PanelSlice): void | Promise<void>;
}

/**
 * 挂载至 `[1]` 纯时序 Alpha 层的单插件声明。
 */
export interface TimeSeriesPluginRegistration {
  readonly plugin: FactorPlugin;
  readonly params?: Readonly<Record<string, unknown>>;
  readonly signalIntent?: SignalIntent;
}

/**
 * 注册至 `PortfolioEngine` 的单策略完整配置。
 */
export interface RegisteredStrategyConfig {
  readonly strategyId: StrategyId;
  readonly schedule: StrategySchedulePolicy;
  /** 纯截面 / 混合漏斗插件（直接消费整张冻结 `PanelSlice`）。 */
  readonly crossSectionalPlugin?: CrossSectionalPlugin;
  readonly crossSectionalParams?: Readonly<Record<string, unknown>>;
  /** 纯时序 Alpha 插件列表（经 `DefaultTimeSeriesPluginAdapter` 隔离单标的窗口）。 */
  readonly timeSeriesPlugins?: readonly TimeSeriesPluginRegistration[];
  /** 时序插件评估标的池；省略时遍历当前 `slice.barsBySecurity` 全部标的（按代码升序）。 */
  readonly universeCodes?: readonly SecurityCode[];
  readonly timeSeriesAdapter?: TimeSeriesPluginAdapter;
  /** `[3B]` 策略内组合优化器。 */
  readonly optimizer: PortfolioOptimizer;
  /** `[4]` 独立风控出场插件列表（按注册顺序求值，拥一票否决权）。 */
  readonly exitPlugins?: readonly PositionExitPlugin[];
  /** 引擎策略级声明式出场冷却规则（`[4]` 产出否决意图时自动写入 `[2]` 冷却锁）。 */
  readonly exitLockoutRule?: RiskLockoutRule;
  /** 策略级调仓器覆盖；省略时复用引擎默认 `rebalancer`。 */
  readonly rebalancer?: PortfolioRebalancer;
  /** 未显式传入 `arbiter` 实例时用于构造默认 `PriorityStrategyBudgetArbiter` 的规则项。 */
  readonly arbiterRule?: Omit<StrategyArbiterRule, 'strategyId'>;
}

export interface PortfolioEngineOptions {
  readonly strategies: readonly RegisteredStrategyConfig[];
  readonly ledger?: PortfolioLedger;
  readonly ledgerOptions?: PortfolioLedgerOptions;
  /** 可选 T+0 结算白名单（若未显式传入 `ledger`，初始化 `PortfolioLedger` 时透传给 `ledgerOptions`）。 */
  readonly t0SecurityCodes?:
    | readonly SecurityCode[]
    | ReadonlySet<SecurityCode>;
  readonly contextEvaluators?: readonly ContextBlackboardEvaluator[];
  readonly lockoutRegistry?: InMemoryRiskLockoutRegistry;
  readonly arbiter?: StrategyBudgetArbiter;
  readonly arbiterOptions?: Omit<PriorityStrategyBudgetArbiterOptions, 'rules'>;
  readonly exitStateStore?: InMemoryExitStateStore;
  readonly rebalancer?: PortfolioRebalancer;
  readonly broker?: MultiAssetBroker;
  readonly brokerOptions?: MultiAssetBrokerOptions;
  /** 按标的覆写最小交易手数（如 `000001.SH` 配 `1`，ETF 默认 `100`）；未传入独立 `broker` 时同时透传至默认 Broker 与各调仓器。 */
  readonly lotSizeBySecurity?:
    | SecurityLotSizeMap
    | Readonly<Record<string, number>>;
  /** 是否将 T+1 冻结拦截的卖单自动顺延至次一可卖 Bar（默认 `false` 透传至默认 Broker）。 */
  readonly deferT1LockedSells?: boolean;
  /** 覆盖撮合口径（默认取 `broker.executionMode` 或 `'same_bar_close'`）。 */
  readonly executionMode?: BrokerExecutionMode;
  /**
   * 5m 等高频无订阅空仓切片快进开关（默认 `true`；单测可显式置 `false` 做双跑 0 厘等价对照）。
   * 当且仅当无策略订阅该 `tickKind` 的 `decisionTicks`、账本空仓、无挂起顺延单、无待执行 `next_bar_open` 挂单且非交易日切换/日终结算时触发。
   */
  readonly enableSkipTickFastPath?: boolean;
  /**
   * 批跑回测性能模式（默认 `false`）：显式关闭高频步进结果的冗余 `Object.freeze` 与平仓空切片全量快照克隆；
   * 单元测试及默认调用始终保持全量深冻结与完整只读隔离。
   */
  readonly batchFastMode?: boolean;
}

/**
 * 逐日整数厘净值快照（零浮点现金误差）。
 */
export interface DailyNavPointLi {
  readonly tradingDay: string;
  readonly effectiveTime: Date;
  readonly cashLi: Li;
  readonly marketValueLi: Li;
  readonly totalEquityLi: Li;
  readonly realizedPnlLi: Li;
}

export interface PendingNextBarBatchSnapshot {
  readonly signalTime: Date;
  readonly finalIntents: readonly TargetIntent[];
  readonly sellOrders: readonly OrderRequest[];
  readonly presizedCashBufferBuys: readonly OrderRequest[];
}

export interface PortfolioStepResult {
  readonly effectiveTime: Date;
  readonly tickKind: EngineTickKind;
  readonly tradingDay: string;
  readonly awakenedDecisionStrategies: readonly StrategyId[];
  readonly awakenedExitStrategies: readonly StrategyId[];
  readonly directives: ReadonlyMap<StrategyId, StrategyBudgetDirective>;
  readonly finalIntents: readonly TargetIntent[];
  readonly sellOrders: readonly OrderRequest[];
  readonly buyOrders: readonly OrderRequest[];
  readonly nettingFills: readonly InternalNettingReceipt[];
  readonly sellFills: readonly BrokerFillRecord[];
  readonly buyFills: readonly BrokerFillRecord[];
  readonly fills: readonly BrokerFillRecord[];
  /** 当前步中由隔夜（跨交易日挂起）next_bar_open / 顺延批次结算成交的 orderId 集合。 */
  readonly overnightSettlementOrderIds?: ReadonlySet<string>;
  readonly rejections: readonly BrokerRejectionRecord[];
  readonly deferredSells: readonly DeferredSellOrder[];
  readonly ledgerSnapshot: PortfolioLedgerSnapshot;
  readonly navPoint: DailyNavPointLi;
}

export interface PortfolioRunResult {
  readonly steps: readonly PortfolioStepResult[];
  readonly fills: readonly BrokerFillRecord[];
  readonly nettingFills: readonly InternalNettingReceipt[];
  readonly rejections: readonly BrokerRejectionRecord[];
  readonly deferredSells: readonly DeferredSellOrder[];
  readonly dailyNav: readonly DailyNavPointLi[];
  readonly finalLedgerSnapshot: PortfolioLedgerSnapshot;
}
