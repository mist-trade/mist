import type { Li } from './internal/money-li';

export type LiquidityPoolSide = 'BSL' | 'SSL';
export type LiquidityPoolStatus = 'ACTIVE' | 'SWEPT' | 'BROKEN';

/**
 * 因果流动性池（Causal Liquidity Pool）。
 *
 * 硬因果约束：在索引 `t` 仅允许读取 `confirmedAtIndex <= t` 的池子，
 * 且 `confirmedAtIndex = pivotIndex + rightBars`。
 * 全字段纯 JSON 安全（价格为整数厘 `Li = bigint`，时间为 ISO 字符串，无 Date/Map/Set）。
 */
export interface CausalLiquidityPool {
  readonly id: string;
  readonly side: LiquidityPoolSide;
  readonly levelPriceLi: Li;
  readonly zoneLowLi: Li;
  readonly zoneHighLi: Li;
  readonly pivotIndex: number;
  readonly confirmedAtIndex: number;
  readonly confirmedAtTime: string;
  readonly touchCount: number;
  readonly status: LiquidityPoolStatus;
}

export type GapZoneKind = 'INTRADAY_FVG' | 'OVERNIGHT_GAP';
export type GapZoneDirection = 'BULLISH' | 'BEARISH';

/**
 * G 组隔夜跳空分桶消融开关：
 * - `G0`: 混合基线（不区分日切，全部三棒缺口归入 `INTRADAY_FVG`，不单独产出 `OVERNIGHT_GAP`）
 * - `G1`: 仅盘中三棒 `INTRADAY_FVG`（剔除跨日跳空）
 * - `G2`: 显式双桶（默认：同日三棒 `INTRADAY_FVG` + 日切 `OVERNIGHT_GAP` 独立分桶）
 * - `G3`: 仅日切 `OVERNIGHT_GAP`
 */
export type GapBucketMode = 'G0' | 'G1' | 'G2' | 'G3';

/**
 * 归一化缺口/失衡区（Normalized Gap Zone）。
 */
export interface NormalizedGapZone {
  readonly id: string;
  readonly kind: GapZoneKind;
  readonly direction: GapZoneDirection;
  readonly lowLi: Li;
  readonly highLi: Li;
  readonly midpointLi: Li;
  readonly widthAtrMultiple: number;
  readonly formedAtIndex: number;
  readonly formedDate: string;
  readonly fillRatio: number;
}

export type NormalizedSweepSide = 'BULLISH_SWEEP' | 'BEARISH_SWEEP';

/**
 * 归一化流动性扫损收回事件（Normalized Sweep Event）。
 */
export interface NormalizedSweepEvent {
  readonly poolId: string;
  readonly side: NormalizedSweepSide;
  readonly levelPriceLi: Li;
  readonly extremePriceLi: Li;
  readonly pierceAtrMultiple: number;
  readonly reclaimBodyRatio: number;
  readonly isOvernightGapInvolved: boolean;
}

export interface CausalPoolOptions {
  readonly leftBars?: number;
  readonly rightBars?: number;
  readonly atrPeriod?: number;
  /** EQH/EQL 聚类容差（ATR 倍数，默认 0.25；当 ATR 未预热时回退至 clusterToleranceBps） */
  readonly clusterAtrMultiple?: number;
  /** ATR 未预热时的相对价差聚类容差（默认 0.002 即 0.2%） */
  readonly clusterToleranceBps?: number;
  /** 同侧已扫/失效池是否仍参与 EQH/EQL 聚类（默认 false，仅 ACTIVE 参与） */
  readonly clusterIncludeSwept?: boolean;
}

export interface NormalizedGapOptions {
  readonly bucketMode?: GapBucketMode;
  readonly atrPeriod?: number;
  readonly minWidthAtrMultiple?: number;
}

export interface NormalizedSweepOptions {
  readonly atrPeriod?: number;
  readonly minPierceAtrMultiple?: number;
  readonly minReclaimBodyRatio?: number;
}

export interface CausalPaAnalysisOptions {
  readonly atrPeriod?: number;
  readonly poolOptions?: CausalPoolOptions;
  readonly gapOptions?: NormalizedGapOptions;
  readonly sweepOptions?: NormalizedSweepOptions;
}

/**
 * 在索引 `asOfIndex` 处的严格因果 PA 快照。
 * 任意字段仅依赖 `klines[0..asOfIndex]`。
 */
export interface CausalPaSnapshot {
  readonly asOfIndex: number;
  readonly asOfDate: string;
  readonly asOfTime: string;
  readonly atrLi: Li | null;
  readonly pools: readonly CausalLiquidityPool[];
  readonly gaps: readonly NormalizedGapZone[];
  readonly sweeps: readonly NormalizedSweepEvent[];
}
