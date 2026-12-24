import { PaK } from '../contracts';
import { Li, yuanToLi } from './money-li';

/**
 * 纯 JS Wilder 平滑 ATR 序列计算（零 FFI / 零 Polars 依赖）。
 *
 * 严格因果：`result[t]` 仅依赖 `klines[0..t]`。
 * 索引 `0 .. period - 2` 返回 `null`；索引 `period - 1` 为前 `period` 根 TR 的算术均值；
 * 其后按 Wilder 递推：`atr[i] = (atr[i - 1] * (period - 1) + tr[i]) / period`。
 */
export function computeWilderAtrSeries(
  klines: readonly PaK[],
  period = 14,
): readonly (number | null)[] {
  if (!Number.isInteger(period) || period < 1) {
    throw new RangeError(
      `computeWilderAtrSeries: period must be a positive integer, got ${period}`,
    );
  }

  const len = klines.length;
  const result = new Array<number | null>(len).fill(null);
  if (len === 0 || len < period) {
    return result;
  }

  let trSum = 0;
  let prevAtr = 0;

  for (let i = 0; i < len; i++) {
    const k = klines[i];
    const tr =
      i === 0
        ? k.high - k.low
        : Math.max(
            k.high - k.low,
            Math.abs(k.high - klines[i - 1].close),
            Math.abs(k.low - klines[i - 1].close),
          );

    if (i < period - 1) {
      trSum += tr;
    } else if (i === period - 1) {
      trSum += tr;
      prevAtr = trSum / period;
      result[i] = prevAtr;
    } else {
      prevAtr = (prevAtr * (period - 1) + tr) / period;
      result[i] = prevAtr;
    }
  }

  return result;
}

/**
 * 计算整数厘（Li）版本的 Wilder ATR 序列。
 */
export function computeWilderAtrLiSeries(
  klines: readonly PaK[],
  period = 14,
): readonly (Li | null)[] {
  return computeWilderAtrSeries(klines, period).map((v) =>
    v === null ? null : yuanToLi(v),
  );
}
