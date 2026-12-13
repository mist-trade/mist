import type { DecisionFlowNode } from '../decision-flow/decision-flow.types';
import type { FactorContext } from '../factor/factor.types';
import type { FactorPluginRegistry } from '../factor/factor-plugin-registry';
import type { VirtualExitPolicyPort } from '../virtual-exit/virtual-exit.port';

/**
 * 组内单条策略的内核求值计划（编译边界产物，运行时唯一形态）。
 * 三条链路（实时 / 单步推演 / 批量回测）共用同一形态，求值层禁止按 legacy kind 分派。
 */
/**
 * 跨标的上下文依赖声明：内核为外部标的维护独立窗口（与自身窗口同机制），
 * 插件通过 `series.<securityCode>.<period>` 读取。
 */
export interface ExternalContextRequirement {
  readonly securityCode: string;
  /** 仅持久化/实时边缘适配器按 id 拉取外部窗口时挂载的过渡路由提示 */
  readonly securityId?: number;
  readonly period: number;
  readonly minBars: number;
}

export interface KernelPlan {
  readonly definitionId: number;
  readonly versionId: number;
  readonly flow: DecisionFlowNode;
  readonly signalKind?: 'entry' | 'exit';
  readonly ruleSnapshot: Readonly<Record<string, unknown>>;
  /** 求值周期：该 plan 只在此周期的 bar 收盘时求值 */
  readonly period: number;
  /** 求值周期窗口预算 */
  readonly requiredBarCount: number;
  /**
   * context 周期 → 最少保留根数（编译边界由插件元数据推导，不含求值周期）。
   * 任一声明窗口不足 → 该 plan 本次不判定（insufficient_history，fail-closed）。
   */
  readonly contextRequirements: Readonly<Record<number, number>>;
  /**
   * context 周期 → 滑窗保留上限（可选，编译边界由插件 resolveContextWindowBudgets 推导）。
   * 未声明时保留上限与最少根数一致；声明更大值时，内核达标 contextRequirements 即启动求值，
   * 滑窗随数据累积扩展至 contextWindowBudgets 才触发淘汰裁剪。
   */
  readonly contextWindowBudgets?: Readonly<Record<number, number>>;
  /**
   * 跨标的 context 依赖（可选）：内核为每个外部标的维护独立窗口，
   * 并以 `series.<securityCode>.<period>` 注入黑板。任一窗口不足 → fail-closed。
   */
  readonly externalContextRequirements?: readonly ExternalContextRequirement[];
  /**
   * 轻量监控周期（可选，如日线策略挂载 [5] 分钟穿透）：
   * 跳过重型决策流与滑窗，仅在公开相直通 virtualExitPolicy.onBar(bar, period)。
   */
  readonly surveillancePeriods?: readonly number[];
}

export interface KernelConfig {
  readonly securityCode: string;
  /**
   * 相位边界：`timestamp < publicFrom` 为预热相（静默求值、插件游标推进、不发射）；
   * `>= publicFrom` 为公开相（发射当期增量信号）。
   */
  readonly publicFrom: Date;
  readonly plans: readonly KernelPlan[];
  readonly registry?: FactorPluginRegistry;
  /**
   * 虚拟出场策略（可选）：内核只负责收集规则并转发，
   * 具体算法由外部实现注入（私仓），内核不感知任何持仓细节。
   */
  readonly virtualExitPolicy?: VirtualExitPolicyPort;
  /** 附加轻量监控周期（如 [5]），与 plan.surveillancePeriods 自动并集 */
  readonly surveillancePeriods?: readonly number[];
  /**
   * 可选的黑板上下文增强回调（例如预计算 Layer 0 共享体制快照写入 attributes）：
   * 在内核注入 `series.<code/id>.<period>` 之后、`prefetchContextOpinions` 之前执行。
   */
  readonly contextEnricher?: (context: FactorContext) => void | Promise<void>;
  /**
   * 多周期：不再有单值 period——内核周期集合 = ∪ plans 的求值周期 ∪ contextRequirements keys，
   * 每周期一个独立滑窗（StrategySeriesImputer）与单调游标。
   */
}

/** 通道引用：账本归属的最小单元 = (策略定义, 求值周期)。 */
export interface SignalChannelRef {
  readonly definitionId: number;
  readonly versionId: number;
  /** 求值周期（该 plan 只在此周期收盘时求值） */
  readonly period: number;
}

/**
 * 信号意图：替代 `signalKind` 的二值重载。
 * - ENTRY：开仓/加仓
 * - EXIT：按本通道策略逻辑平仓
 * - RISK_CUT：风控清仓，可按 scope 跨通道扇出
 */
export type SignalIntent = 'ENTRY' | 'EXIT' | 'RISK_CUT';

/** 通道键（内存 Map / 唯一索引 / 日志统一口径）：`definitionId:period`。 */
export function channelKeyOf(channel: SignalChannelRef): string {
  return `${channel.definitionId}:${channel.period}`;
}

/** 双时间戳法定分离契约的内核信号形状（三链路统一，输出适配器各自映射）。 */
export interface KernelSignal {
  readonly definitionId: number;
  readonly versionId: number;
  readonly signalKind: 'entry' | 'exit';
  /** 通道引用：账本归属的最小单元（主策略周期）。 */
  readonly channel?: SignalChannelRef;
  /** 实际触发该信号的 Bar 周期（例如 5m 次级穿透平仓主通道 1440m 仓位时为 5）。 */
  readonly triggerPeriod?: number;
  /** 信号意图。阶段一由 action 推导（SELL → EXIT），编译期一致性校验在阶段二启用。 */
  readonly intent?: SignalIntent;
  /** 产出最终决策 opinion 的插件 id，仅归因，不参与归属判断。 */
  readonly originPluginId?: string;
  /** 决策确立时刻 = 当前确认 Bar timestamp（纯观点确立时刻） */
  readonly signalTime: Date;
  /** 决策确立基准观察价（当前确认 Bar 收盘价，非成交价；实际撮合由交易引擎在 Next-Bar 执行） */
  readonly triggerPrice: number;
  /** 形态几何极值时刻（图表 Marker 定位），无 pivot 语义时为 null */
  readonly pivotTime: string | null;
  /** 形态几何极值点价格（初始止损关键参考基准），无 pivot 语义时为 null */
  readonly pivotPrice: number | null;
  readonly signalType: string;
  readonly badgeText?: string;
  readonly displayTag?: string;
  readonly styleMeta?: Readonly<{
    color?: string;
    position?: 'above' | 'below';
  }>;
  readonly decisionTrace: Record<string, unknown>;
  readonly contextSnapshot: Record<string, unknown>;
  readonly ruleSnapshot: Readonly<Record<string, unknown>>;
}

/**
 * 预热状态（数据源适配器供给预热段不足时的统一降级标记）：
 * - full：预热段满额，首个公开 Bar 到达时窗口已热；
 * - partial：预热段有供给但不足额；
 * - empty：预热段 0 根（数据源起点即公开起点等预热踩空场景）。
 * 窗口不足 requiredBarCount 期间三链路统一不判定不发射。
 */
export type PrewarmStatus = 'full' | 'partial' | 'empty';

export interface KernelPeriodDiagnostics {
  readonly period: number;
  readonly windowSize: number;
  readonly budget: number;
  readonly prewarmStatus: PrewarmStatus;
  readonly prewarmActual: number;
  readonly prewarmExpected: number;
}

export interface KernelExternalWindowDiagnostics {
  readonly securityCode: string;
  readonly period: number;
  readonly windowSize: number;
  readonly budget: number;
}

export interface KernelDiagnostics {
  /** 全周期最大游标（兼容字段） */
  readonly lastPushedTimestamp: string | null;
  /** 跨周期最差预热状态 */
  readonly prewarmStatus: PrewarmStatus;
  /** 跨周期最小预热实际根数（最差）与其对应预算 */
  readonly prewarmActual: number;
  readonly prewarmExpected: number;
  readonly publicBarCount: number;
  readonly emittedSignalCount: number;
  /** 因声明 context 不足 / 缺键而被跳过的 plan 求值次数（有界诊断） */
  readonly planSkips: number;
  readonly perPeriod: readonly KernelPeriodDiagnostics[];
  /** 跨标的上下文窗口（可选，供观测数据断供） */
  readonly externalWindows?: readonly KernelExternalWindowDiagnostics[];
}
