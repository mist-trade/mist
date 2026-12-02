import { computeMacdSeries, type MacdSeriesResult } from '../classic/macd';

export interface UnitForceTrendInput {
  readonly startTime: Date;
  readonly endTime: Date;
  readonly trend: string;
}

export interface UnitForceItem {
  readonly area: number;
  readonly peak: number;
}

export interface ChanForcePrecomputedContext {
  readonly macd: MacdSeriesResult;
  readonly kTimes?: readonly Date[];
}

/**
 * High-level momentum force pipeline for Chan trading units (Bis or Duans):
 * Computes directional MACD area and DIF peak magnitude per unit interval.
 */
export function computeChanUnitForces(
  klines: readonly { close: number; time: Date }[],
  units: readonly UnitForceTrendInput[],
  precomputed?: ChanForcePrecomputedContext,
): readonly UnitForceItem[] {
  if (units.length === 0 || klines.length === 0) {
    return Object.freeze([]);
  }
  const kTimes = precomputed?.kTimes ?? klines.map((k) => k.time);
  const macd =
    precomputed?.macd ?? computeMacdSeries(klines.map((k) => k.close));
  const directions = units.map((unit) =>
    unit.trend.toLowerCase() === 'up' ? ('up' as const) : ('down' as const),
  );
  const areas = computeUnitDirectionalAreas(
    macd.histogram,
    macd.begIndex,
    kTimes,
    units,
    directions,
  );
  const peaks = computeUnitLinePeaks(macd.macd, macd.begIndex, kTimes, units);
  return Object.freeze(
    units.map((_unit, index) => {
      const direction = directions[index];
      const peak = direction === 'up' ? peaks[index].max : peaks[index].min;
      return Object.freeze({
        area: areas[index],
        peak: Math.abs(peak),
      });
    }),
  );
}

/**
 * Unit force aggregation for Chan divergence momentum (背驰力度).
 *
 * `histogram` is produced by `computeMacdSeries(closes).histogram` and aligns to the original K
 * series such that `histogram[i - begIndex]` corresponds to `kTimes[i]` for `i >= begIndex`.
 */
export function computeUnitForces(
  histogram: readonly number[],
  begIndex: number,
  kTimes: readonly Date[],
  units: readonly { startTime: Date; endTime: Date }[],
): number[] {
  return units.map((unit) => {
    const start = binaryLowerBound(kTimes, unit.startTime);
    const end = binaryUpperBound(kTimes, unit.endTime);

    let sum = 0;
    for (let i = start; i < end; i++) {
      const histogramIndex = i - begIndex;
      if (histogramIndex >= 0 && histogramIndex < histogram.length) {
        sum += histogram[histogramIndex];
      }
    }
    return sum;
  });
}

/**
 * Unit directional histogram area per Chan lesson 24 ("向上的看红柱子，向下看绿柱子"):
 * only bars of the same direction as the unit count as its force — an up unit sums its red bars
 * (`max(histogram, 0)`), a down unit sums its green bars (`max(-histogram, 0)`), both as a positive
 * "stronger is larger" scalar. This differs from {@link computeUnitForces} (signed sum), which would
 * rank a weaker down move as numerically smaller and mis-detect divergence.
 */
export function computeUnitDirectionalAreas(
  histogram: readonly number[],
  begIndex: number,
  kTimes: readonly Date[],
  units: readonly { startTime: Date; endTime: Date }[],
  directions: readonly ('up' | 'down')[],
): number[] {
  return units.map((unit, unitIndex) => {
    const start = binaryLowerBound(kTimes, unit.startTime);
    const end = binaryUpperBound(kTimes, unit.endTime);
    const isUp = directions[unitIndex] === 'up';

    let sum = 0;
    for (let i = start; i < end; i++) {
      const histogramIndex = i - begIndex;
      if (histogramIndex >= 0 && histogramIndex < histogram.length) {
        const bar = histogram[histogramIndex];
        if (isUp ? bar > 0 : bar < 0) {
          sum += isUp ? bar : -bar;
        }
      }
    }
    return sum;
  });
}

/** Per-unit DIF (yellow-white line) extremes over the unit interval. */
export interface UnitLinePeaks {
  readonly max: number; // highest DIF value in the interval
  readonly min: number; // lowest DIF value in the interval
}

/**
 * Per-unit DIF extremes (`computeMacdSeries(closes).macd`), same alignment as
 * {@link computeUnitForces}. The function does not resolve direction: a caller picks the extreme for
 * the unit direction and takes its absolute value (`up → |max|`, `down → |min|`) — in a divergence
 * setup the compared A/C units are same-direction, so their DIF extremes sit on the same side of the
 * zero axis and absolute values are directly comparable ("does not make a new high / low").
 */
export function computeUnitLinePeaks(
  dif: readonly number[],
  begIndex: number,
  kTimes: readonly Date[],
  units: readonly { startTime: Date; endTime: Date }[],
): UnitLinePeaks[] {
  return units.map((unit) => {
    const start = binaryLowerBound(kTimes, unit.startTime);
    const end = binaryUpperBound(kTimes, unit.endTime);

    let max: number | null = null;
    let min: number | null = null;
    for (let i = start; i < end; i++) {
      const difIndex = i - begIndex;
      if (difIndex >= 0 && difIndex < dif.length) {
        const value = dif[difIndex];
        if (max === null || value > max) max = value;
        if (min === null || value < min) min = value;
      }
    }
    return { max: max ?? 0, min: min ?? 0 };
  });
}

/** First index whose time is >= target (binary search). */
function binaryLowerBound(times: readonly Date[], target: Date): number {
  let low = 0;
  let high = times.length;
  const targetMs = target.getTime();
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (times[mid].getTime() < targetMs) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

/** First index whose time is > target (binary search). */
function binaryUpperBound(times: readonly Date[], target: Date): number {
  let low = 0;
  let high = times.length;
  const targetMs = target.getTime();
  while (low < high) {
    const mid = (low + high) >>> 1;
    if (times[mid].getTime() <= targetMs) {
      low = mid + 1;
    } else {
      high = mid;
    }
  }
  return low;
}

/**
 * 检验中枢区间内 MACD 柱体是否发生红绿交替（回抽 0 轴）。
 * 遍历中枢 [firstUnitTime, lastUnitTime] 范围内的 MACD histogram，若同时出现正值和负值返回 true，否则返回 false。
 */
export function checkZhongshuZeroRetracement(
  klines: readonly { close: number; time: Date }[],
  zhongshu: { firstUnitTime: Date; lastUnitTime: Date },
  precomputed?: ChanForcePrecomputedContext,
): boolean {
  if (klines.length === 0) return false;
  const kTimes = precomputed?.kTimes ?? klines.map((k) => k.time);
  const macd =
    precomputed?.macd ?? computeMacdSeries(klines.map((k) => k.close));
  const start = binaryLowerBound(kTimes, zhongshu.firstUnitTime);
  const end = binaryUpperBound(kTimes, zhongshu.lastUnitTime);

  let hasPositive = false;
  let hasNegative = false;
  for (let i = start; i < end; i++) {
    const idx = i - macd.begIndex;
    if (idx >= 0 && idx < macd.histogram.length) {
      const val = macd.histogram[idx];
      if (val > 0) hasPositive = true;
      if (val < 0) hasNegative = true;
      if (hasPositive && hasNegative) return true;
    }
  }
  return hasPositive && hasNegative;
}
