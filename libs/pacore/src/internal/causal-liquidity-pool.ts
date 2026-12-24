import {
  CausalLiquidityPool,
  CausalPoolOptions,
  LiquidityPoolSide,
  LiquidityPoolStatus,
} from '../causal-contracts';
import { PaK } from '../contracts';
import { absDiffLi, Li, liToYuan, yuanToLi } from './money-li';
import { toIsoTimestamp } from './shanghai-time';
import { computeWilderAtrSeries } from './wilder-atr';

interface MutablePoolState {
  readonly id: string;
  readonly side: LiquidityPoolSide;
  levelPriceLi: Li;
  zoneLowLi: Li;
  zoneHighLi: Li;
  readonly pivotIndex: number;
  readonly confirmedAtIndex: number;
  readonly confirmedAtTime: string;
  touchCount: number;
  status: LiquidityPoolStatus;
}

function freezePool(pool: MutablePoolState): CausalLiquidityPool {
  return {
    id: pool.id,
    side: pool.side,
    levelPriceLi: pool.levelPriceLi,
    zoneLowLi: pool.zoneLowLi,
    zoneHighLi: pool.zoneHighLi,
    pivotIndex: pool.pivotIndex,
    confirmedAtIndex: pool.confirmedAtIndex,
    confirmedAtTime: pool.confirmedAtTime,
    touchCount: pool.touchCount,
    status: pool.status,
  };
}

function isSwingHigh(
  highs: readonly Li[],
  pivotIndex: number,
  leftBars: number,
  rightBars: number,
): boolean {
  const pivotHigh = highs[pivotIndex];
  for (let j = pivotIndex - leftBars; j <= pivotIndex + rightBars; j++) {
    if (j === pivotIndex) continue;
    if (highs[j] > pivotHigh) return false;
    if (highs[j] === pivotHigh && j < pivotIndex) return false;
  }
  return true;
}

function isSwingLow(
  lows: readonly Li[],
  pivotIndex: number,
  leftBars: number,
  rightBars: number,
): boolean {
  const pivotLow = lows[pivotIndex];
  for (let j = pivotIndex - leftBars; j <= pivotIndex + rightBars; j++) {
    if (j === pivotIndex) continue;
    if (lows[j] < pivotLow) return false;
    if (lows[j] === pivotLow && j < pivotIndex) return false;
  }
  return true;
}

function resolveToleranceLi(
  pivotPriceLi: Li,
  atrYuan: number | null,
  clusterAtrMultiple: number,
  clusterToleranceBps: number,
): Li {
  if (atrYuan !== null && atrYuan > 0) {
    return yuanToLi(atrYuan * clusterAtrMultiple);
  }
  const fallbackYuan = Math.abs(liToYuan(pivotPriceLi)) * clusterToleranceBps;
  return yuanToLi(fallbackYuan);
}

export interface PoolTimelineStepResult {
  /** 在索引 `t` 处进入该 Bar 前（确认于 `< t`）的池子快照 */
  readonly enteringPools: readonly CausalLiquidityPool[];
  /** 在索引 `t` 处完成状态更新与新 Pivot 确认后的池子快照 */
  readonly pools: readonly CausalLiquidityPool[];
}

export class CausalLiquidityPoolDetector {
  /**
   * 逐 Bar 构建严格因果流动性池时间线。
   * 返回数组下标 `t` 处的快照仅依赖 `klines[0..t]`，未来 K 线永远不会回写历史快照。
   */
  public static buildTimeline(
    klines: readonly PaK[],
    options: CausalPoolOptions = {},
    precomputedAtr?: readonly (number | null)[],
  ): readonly PoolTimelineStepResult[] {
    const leftBars = options.leftBars ?? 2;
    const rightBars = options.rightBars ?? 2;
    const atrPeriod = options.atrPeriod ?? 14;
    const clusterAtrMultiple = options.clusterAtrMultiple ?? 0.25;
    const clusterToleranceBps = options.clusterToleranceBps ?? 0.002;
    const clusterIncludeSwept = options.clusterIncludeSwept ?? false;

    if (!Number.isInteger(leftBars) || leftBars < 1) {
      throw new RangeError(
        `CausalLiquidityPoolDetector: leftBars must be >= 1, got ${leftBars}`,
      );
    }
    if (!Number.isInteger(rightBars) || rightBars < 1) {
      throw new RangeError(
        `CausalLiquidityPoolDetector: rightBars must be >= 1, got ${rightBars}`,
      );
    }

    const len = klines.length;
    if (len === 0) {
      return [];
    }

    const highs = klines.map((k) => yuanToLi(k.high));
    const lows = klines.map((k) => yuanToLi(k.low));
    const closes = klines.map((k) => yuanToLi(k.close));
    const atrSeries =
      precomputedAtr ?? computeWilderAtrSeries(klines, atrPeriod);

    const activePools: MutablePoolState[] = [];
    const timeline: PoolTimelineStepResult[] = [];

    for (let t = 0; t < len; t++) {
      const barHigh = highs[t];
      const barLow = lows[t];
      const barClose = closes[t];

      // 1. 记录进入 Bar t 之前的已确认池子快照（供 Sweep 检测与因果对齐使用）
      const enteringPools = activePools.map(freezePool);

      // 2. 用 Bar t 的价格更新已确认池子（confirmedAtIndex < t）的状态（单向演化）
      for (const pool of activePools) {
        if (pool.status === 'BROKEN') {
          continue;
        }
        if (pool.side === 'BSL') {
          if (barHigh > pool.zoneHighLi) {
            pool.status = barClose > pool.zoneHighLi ? 'BROKEN' : 'SWEPT';
          }
        } else {
          if (barLow < pool.zoneLowLi) {
            pool.status = barClose < pool.zoneLowLi ? 'BROKEN' : 'SWEPT';
          }
        }
      }

      // 3. 硬因果门禁：在 Bar t 仅允许确认 pivotIndex = t - rightBars 的摆动极值
      const pivotIndex = t - rightBars;
      if (pivotIndex >= leftBars) {
        const confirmedAtTime = toIsoTimestamp(klines[t].time);
        const atrYuan = atrSeries[t] ?? null;

        if (isSwingHigh(highs, pivotIndex, leftBars, rightBars)) {
          this.registerPivotPool(
            activePools,
            'BSL',
            highs[pivotIndex],
            pivotIndex,
            t,
            confirmedAtTime,
            resolveToleranceLi(
              highs[pivotIndex],
              atrYuan,
              clusterAtrMultiple,
              clusterToleranceBps,
            ),
            clusterIncludeSwept,
          );
        }

        if (isSwingLow(lows, pivotIndex, leftBars, rightBars)) {
          this.registerPivotPool(
            activePools,
            'SSL',
            lows[pivotIndex],
            pivotIndex,
            t,
            confirmedAtTime,
            resolveToleranceLi(
              lows[pivotIndex],
              atrYuan,
              clusterAtrMultiple,
              clusterToleranceBps,
            ),
            clusterIncludeSwept,
          );
        }
      }

      timeline.push({
        enteringPools,
        pools: activePools.map(freezePool),
      });
    }

    return timeline;
  }

  /**
   * 获取截至序列末尾（或指定 `asOfIndex`）的严格因果流动性池快照。
   */
  public static detect(
    klines: readonly PaK[],
    options: CausalPoolOptions = {},
    asOfIndex?: number,
    precomputedAtr?: readonly (number | null)[],
  ): readonly CausalLiquidityPool[] {
    if (klines.length === 0) {
      return [];
    }
    const targetIdx =
      asOfIndex === undefined
        ? klines.length - 1
        : Math.min(asOfIndex, klines.length - 1);
    if (targetIdx < 0) {
      return [];
    }
    const slice =
      targetIdx === klines.length - 1 ? klines : klines.slice(0, targetIdx + 1);
    const atrSlice =
      precomputedAtr === undefined
        ? undefined
        : targetIdx === klines.length - 1
          ? precomputedAtr
          : precomputedAtr.slice(0, targetIdx + 1);
    const timeline = this.buildTimeline(slice, options, atrSlice);
    return timeline[targetIdx].pools;
  }

  private static registerPivotPool(
    pools: MutablePoolState[],
    side: LiquidityPoolSide,
    priceLi: Li,
    pivotIndex: number,
    confirmedAtIndex: number,
    confirmedAtTime: string,
    toleranceLi: Li,
    clusterIncludeSwept: boolean,
  ): void {
    // 查找同侧可聚类的 EQH/EQL 池（按最近距离匹配）
    let bestMatch: MutablePoolState | null = null;
    let bestDistance: Li | null = null;

    for (const pool of pools) {
      if (pool.side !== side) continue;
      if (pool.status === 'BROKEN') continue;
      if (!clusterIncludeSwept && pool.status !== 'ACTIVE') continue;

      const dist = absDiffLi(priceLi, pool.levelPriceLi);
      if (dist <= toleranceLi) {
        if (bestDistance === null || dist < bestDistance) {
          bestDistance = dist;
          bestMatch = pool;
        }
      }
    }

    if (bestMatch) {
      bestMatch.touchCount += 1;
      if (priceLi < bestMatch.zoneLowLi) {
        bestMatch.zoneLowLi = priceLi;
      }
      if (priceLi > bestMatch.zoneHighLi) {
        bestMatch.zoneHighLi = priceLi;
      }
      if (side === 'BSL' && priceLi > bestMatch.levelPriceLi) {
        bestMatch.levelPriceLi = priceLi;
      } else if (side === 'SSL' && priceLi < bestMatch.levelPriceLi) {
        bestMatch.levelPriceLi = priceLi;
      }
      return;
    }

    pools.push({
      id: `pool_${side.toLowerCase()}_${pivotIndex}_${confirmedAtIndex}`,
      side,
      levelPriceLi: priceLi,
      zoneLowLi: priceLi,
      zoneHighLi: priceLi,
      pivotIndex,
      confirmedAtIndex,
      confirmedAtTime,
      touchCount: 1,
      status: 'ACTIVE',
    });
  }
}
