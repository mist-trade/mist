import {
  GapBucketMode,
  GapZoneDirection,
  GapZoneKind,
  NormalizedGapOptions,
  NormalizedGapZone,
} from '../causal-contracts';
import { PaK } from '../contracts';
import { Li, liToYuan, midpointLi, yuanToLi } from './money-li';
import { formatShanghaiDate } from './shanghai-time';
import { computeWilderAtrSeries } from './wilder-atr';

interface MutableGapZone {
  readonly id: string;
  readonly kind: GapZoneKind;
  readonly direction: GapZoneDirection;
  readonly lowLi: Li;
  readonly highLi: Li;
  readonly midpointLi: Li;
  readonly widthAtrMultiple: number;
  readonly formedAtIndex: number;
  readonly formedDate: string;
  fillRatio: number;
}

function freezeGap(zone: MutableGapZone): NormalizedGapZone {
  return {
    id: zone.id,
    kind: zone.kind,
    direction: zone.direction,
    lowLi: zone.lowLi,
    highLi: zone.highLi,
    midpointLi: zone.midpointLi,
    widthAtrMultiple: zone.widthAtrMultiple,
    formedAtIndex: zone.formedAtIndex,
    formedDate: zone.formedDate,
    fillRatio: zone.fillRatio,
  };
}

function clamp01(value: number): number {
  if (value <= 0) return 0;
  if (value >= 1) return 1;
  return value;
}

function computeFillRatio(
  zone: MutableGapZone,
  barLowLi: Li,
  barHighLi: Li,
): number {
  const width = zone.highLi - zone.lowLi;
  if (width <= 0n) {
    return 1;
  }
  const penetration =
    zone.direction === 'BULLISH'
      ? zone.highLi - barLowLi
      : barHighLi - zone.lowLi;
  return clamp01(Number(penetration) / Number(width));
}

function computeWidthAtrMultiple(
  lowLi: Li,
  highLi: Li,
  atrYuan: number | null,
): number {
  if (atrYuan === null || atrYuan <= 0) {
    return 0;
  }
  const widthYuan = liToYuan(highLi - lowLi);
  return widthYuan / atrYuan;
}

export class NormalizedGapZoneDetector {
  /**
   * 逐 Bar 构建严格因果的归一化缺口时间线（支持 G0/G1/G2/G3 显式分桶消融）。
   * 返回数组下标 `t` 处的快照仅依赖 `klines[0..t]`。
   */
  public static buildTimeline(
    klines: readonly PaK[],
    options: NormalizedGapOptions = {},
    precomputedAtr?: readonly (number | null)[],
  ): readonly (readonly NormalizedGapZone[])[] {
    const bucketMode: GapBucketMode = options.bucketMode ?? 'G2';
    const atrPeriod = options.atrPeriod ?? 14;
    const minWidthAtrMultiple = options.minWidthAtrMultiple ?? 0;

    const len = klines.length;
    if (len === 0) {
      return [];
    }

    const highs = klines.map((k) => yuanToLi(k.high));
    const lows = klines.map((k) => yuanToLi(k.low));
    const dates = klines.map((k) => formatShanghaiDate(k.time));
    const atrSeries =
      precomputedAtr ?? computeWilderAtrSeries(klines, atrPeriod);

    const emitOvernight = bucketMode === 'G2' || bucketMode === 'G3';
    const emitIntraday =
      bucketMode === 'G0' || bucketMode === 'G1' || bucketMode === 'G2';
    const allowCrossDayFvg = bucketMode === 'G0';

    const zones: MutableGapZone[] = [];
    const timeline: (readonly NormalizedGapZone[])[] = [];

    for (let i = 0; i < len; i++) {
      const curLow = lows[i];
      const curHigh = highs[i];
      const curDate = dates[i];
      const atrYuan = atrSeries[i] ?? null;

      // 1. 单调更新已有缺口的 fillRatio（仅更新 formedAtIndex < i 的缺口）
      for (const zone of zones) {
        if (zone.fillRatio >= 1) continue;
        const ratio = computeFillRatio(zone, curLow, curHigh);
        if (ratio > zone.fillRatio) {
          zone.fillRatio = ratio;
        }
      }

      // 2. 隔夜跳空独立分桶：Asia/Shanghai 交易日切换 (curDate > prevDate)
      if (emitOvernight && i >= 1 && curDate > dates[i - 1]) {
        const prevHigh = highs[i - 1];
        const prevLow = lows[i - 1];

        if (curLow > prevHigh) {
          this.tryPushZone(
            zones,
            'OVERNIGHT_GAP',
            'BULLISH',
            prevHigh,
            curLow,
            i,
            curDate,
            atrYuan,
            minWidthAtrMultiple,
          );
        } else if (curHigh < prevLow) {
          this.tryPushZone(
            zones,
            'OVERNIGHT_GAP',
            'BEARISH',
            curHigh,
            prevLow,
            i,
            curDate,
            atrYuan,
            minWidthAtrMultiple,
          );
        }
      }

      // 3. 三棒盘中失衡缺口 (INTRADAY_FVG)
      if (emitIntraday && i >= 2) {
        const isSameDayTriplet =
          dates[i] === dates[i - 1] && dates[i - 1] === dates[i - 2];

        if (allowCrossDayFvg || isSameDayTriplet) {
          const k0High = highs[i - 2];
          const k0Low = lows[i - 2];

          if (curLow > k0High) {
            this.tryPushZone(
              zones,
              'INTRADAY_FVG',
              'BULLISH',
              k0High,
              curLow,
              i,
              curDate,
              atrYuan,
              minWidthAtrMultiple,
            );
          } else if (curHigh < k0Low) {
            this.tryPushZone(
              zones,
              'INTRADAY_FVG',
              'BEARISH',
              curHigh,
              k0Low,
              i,
              curDate,
              atrYuan,
              minWidthAtrMultiple,
            );
          }
        }
      }

      timeline.push(zones.map(freezeGap));
    }

    return timeline;
  }

  /**
   * 获取截至序列末尾（或指定 `asOfIndex`）的归一化缺口快照。
   */
  public static detect(
    klines: readonly PaK[],
    options: NormalizedGapOptions = {},
    asOfIndex?: number,
    precomputedAtr?: readonly (number | null)[],
  ): readonly NormalizedGapZone[] {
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
    return timeline[targetIdx];
  }

  private static tryPushZone(
    zones: MutableGapZone[],
    kind: GapZoneKind,
    direction: GapZoneDirection,
    lowLi: Li,
    highLi: Li,
    formedAtIndex: number,
    formedDate: string,
    atrYuan: number | null,
    minWidthAtrMultiple: number,
  ): void {
    if (highLi <= lowLi) {
      return;
    }
    const widthAtrMultiple = computeWidthAtrMultiple(lowLi, highLi, atrYuan);
    if (minWidthAtrMultiple > 0 && widthAtrMultiple < minWidthAtrMultiple) {
      return;
    }
    const kindPrefix = kind === 'OVERNIGHT_GAP' ? 'ogap' : 'fvg';
    const dirPrefix = direction === 'BULLISH' ? 'bull' : 'bear';
    zones.push({
      id: `${kindPrefix}_${dirPrefix}_${formedDate}_${formedAtIndex}`,
      kind,
      direction,
      lowLi,
      highLi,
      midpointLi: midpointLi(lowLi, highLi),
      widthAtrMultiple,
      formedAtIndex,
      formedDate,
      fillRatio: 0,
    });
  }
}
