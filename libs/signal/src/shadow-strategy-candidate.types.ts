import type { StrategyBar, StrategyRealtimeSource } from '@app/market-data';

export interface ShadowStrategyCandidate {
  readonly definitionId: number;
  readonly versionId: number;
  readonly securityId: number;
  readonly source: StrategyRealtimeSource;
  readonly period: number;
  readonly signalKind: 'entry' | 'exit';
  /** 决策触发时刻 = 当前确认 Bar timestamp（撮合/游标唯一认可时刻） */
  readonly signalTime: Date;
  readonly triggerPrice: number;
  /** 形态几何极值时刻（图表 Marker 定位），无 pivot 语义为 null */
  readonly pivotTime: string | null;
  /** 形态几何极值点价格（止损参考），无 pivot 语义为 null */
  readonly pivotPrice: number | null;
  /** 信号类型标签（决策流 signalTag ?? action） */
  readonly signalType: string;
  readonly barType: StrategyBar['type'];
  readonly decisionTrace: Record<string, unknown> | null;
  readonly contextSnapshot: Readonly<Record<string, unknown>>;
  readonly ruleSnapshot: Readonly<Record<string, unknown>>;
  /** 可选显式确定性幂等键（组合引擎链路提供，优先于旧版 live-v1 派生键） */
  readonly dedupeKey?: string;
}
