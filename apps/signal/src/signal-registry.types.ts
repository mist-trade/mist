import type { StrategyRealtimeSource } from '@app/market-data';
import type { DataSource, Period, StrategySignalKind } from '@app/shared-data';
import type {
  CompiledPortfolioAssemblySpec,
  DecisionFlowNode,
  ExternalContextRequirement,
  StoredDefinitionSourceKind,
} from '@app/strategy';

/**
 * 统一求值计划（编译边界产物）：运行时只有 decision_flow 单一形态。
 * legacy kind（rule_dsl / chan_bsp）已在编译边界经共享 helper 透明编译为决策流树。
 */
export type SignalRegistryExecutionPlan = {
  readonly kind: 'decision_flow';
  readonly flow: DecisionFlowNode;
  readonly signalKind?: StrategySignalKind;
  readonly requiredBarCount: number;
  /** context 周期 → 最少保留根数（编译产物） */
  readonly contextRequirements: Readonly<Record<number, number>>;
  /** 跨标的上下文依赖（编译产物 + 外部标的主键填充） */
  readonly externalContextRequirements?: readonly ExternalContextRequirement[];
  /** 轻量监控周期集合（如 [5]） */
  readonly surveillancePeriods?: readonly number[];
  readonly sourceKind: StoredDefinitionSourceKind;
  /** 外部通用组合装配声明（仅当 decision_flow 规则声明 portfolioAssemblyId 时存在） */
  readonly portfolioAssembly?: CompiledPortfolioAssemblySpec;
};

export interface SignalRegistryDefinition {
  readonly definitionId: number;
  readonly versionId: number;
  readonly signalKind: StrategySignalKind;
  readonly targetUniverse: readonly string[];
  readonly securityIds: ReadonlySet<number>;
  readonly periods: readonly Period[];
  readonly sources: readonly DataSource[];
  readonly executionPlan: SignalRegistryExecutionPlan;
  readonly plansByPeriod?: Readonly<
    Record<number, SignalRegistryExecutionPlan>
  >;
  readonly ruleSnapshot: Readonly<Record<string, unknown>>;
}

export interface SignalRegistrySnapshot {
  readonly generation: number;
  readonly definitions: ReadonlyMap<number, SignalRegistryDefinition>;
}

export type RealtimeStrategyExecutionPlan = SignalRegistryExecutionPlan & {
  readonly definitionId: number;
  readonly versionId: number;
  readonly source: StrategyRealtimeSource;
  readonly period: number;
  readonly ruleSnapshot: Readonly<Record<string, unknown>>;
};
