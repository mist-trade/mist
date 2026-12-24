import {
  CausalLiquidityPool,
  NormalizedSweepEvent,
  NormalizedSweepOptions,
  NormalizedSweepSide,
} from '../causal-contracts';
import { PaK } from '../contracts';
import { liToYuan, yuanToLi } from './money-li';
import { formatShanghaiDate } from './shanghai-time';

function clamp01(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

export class NormalizedSweepEventDetector {
  /**
   * 检测单根 Bar `bar` 对进入该 Bar 前已确认且 `ACTIVE` 的流动性池形成的扫损收回事件。
   *
   * `reclaimBodyRatio` 定义（[0, 1]）：
   * - `BULLISH_SWEEP`: `(closeLi - lowLi) / (highLi - lowLi)`
   * - `BEARISH_SWEEP`: `(highLi - closeLi) / (highLi - lowLi)`
   */
  public static detectAtBar(
    bar: PaK,
    prevBar: PaK | undefined,
    barIndex: number,
    enteringPools: readonly CausalLiquidityPool[],
    atrYuan: number | null,
    options: NormalizedSweepOptions = {},
  ): readonly NormalizedSweepEvent[] {
    const minPierceAtrMultiple = options.minPierceAtrMultiple ?? 0;
    const minReclaimBodyRatio = options.minReclaimBodyRatio ?? 0;

    const openLi = yuanToLi(bar.open);
    const highLi = yuanToLi(bar.high);
    const lowLi = yuanToLi(bar.low);
    const closeLi = yuanToLi(bar.close);
    const totalRangeLi = highLi - lowLi;
    if (totalRangeLi <= 0n) {
      return [];
    }

    const curDate = formatShanghaiDate(bar.time);
    const isDaySwitch =
      prevBar !== undefined && curDate > formatShanghaiDate(prevBar.time);
    const hasOvernightGap =
      isDaySwitch &&
      prevBar !== undefined &&
      (lowLi > yuanToLi(prevBar.high) || highLi < yuanToLi(prevBar.low));

    const events: NormalizedSweepEvent[] = [];

    for (const pool of enteringPools) {
      if (pool.confirmedAtIndex >= barIndex) continue;
      if (pool.status !== 'ACTIVE') continue;

      let side: NormalizedSweepSide | null = null;
      let extremePriceLi = lowLi;
      let pierceLi = 0n;
      let reclaimLi = 0n;
      let openCrossedPool = false;

      if (pool.side === 'SSL') {
        if (lowLi < pool.levelPriceLi && closeLi >= pool.levelPriceLi) {
          side = 'BULLISH_SWEEP';
          extremePriceLi = lowLi;
          pierceLi = pool.levelPriceLi - lowLi;
          reclaimLi = closeLi - lowLi;
          openCrossedPool = openLi <= pool.levelPriceLi;
        }
      } else {
        if (highLi > pool.levelPriceLi && closeLi <= pool.levelPriceLi) {
          side = 'BEARISH_SWEEP';
          extremePriceLi = highLi;
          pierceLi = highLi - pool.levelPriceLi;
          reclaimLi = highLi - closeLi;
          openCrossedPool = openLi >= pool.levelPriceLi;
        }
      }

      if (side === null) {
        continue;
      }

      const pierceAtrMultiple =
        atrYuan !== null && atrYuan > 0 ? liToYuan(pierceLi) / atrYuan : 0;
      const reclaimBodyRatio = clamp01(
        Number(reclaimLi) / Number(totalRangeLi),
      );

      if (
        minPierceAtrMultiple > 0 &&
        pierceAtrMultiple < minPierceAtrMultiple
      ) {
        continue;
      }
      if (minReclaimBodyRatio > 0 && reclaimBodyRatio < minReclaimBodyRatio) {
        continue;
      }

      const isOvernightGapInvolved =
        isDaySwitch && (hasOvernightGap || openCrossedPool);

      events.push({
        poolId: pool.id,
        side,
        levelPriceLi: pool.levelPriceLi,
        extremePriceLi,
        pierceAtrMultiple,
        reclaimBodyRatio,
        isOvernightGapInvolved,
      });
    }

    return events;
  }
}
