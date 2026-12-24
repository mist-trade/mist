import {
  CausalLiquidityPool,
  CausalPaAnalysisOptions,
  CausalPaSnapshot,
  NormalizedGapZone,
} from './causal-contracts';
import { PaK } from './contracts';
import { assertPaKSeries } from './internal/assert-pa-k-series';
import { CausalLiquidityPoolDetector } from './internal/causal-liquidity-pool';
import {
  absDiffLi,
  Li,
  liToYuan,
  midpointLi,
  yuanToLi,
} from './internal/money-li';
import { NormalizedGapZoneDetector } from './internal/normalized-gap-zone';
import { NormalizedSweepEventDetector } from './internal/normalized-sweep-event';
import { formatShanghaiDate, toIsoTimestamp } from './internal/shanghai-time';
import { computeWilderAtrSeries } from './internal/wilder-atr';

export interface CausalStreamOptions extends CausalPaAnalysisOptions {
  /** 仅保留最近 `maxRetainedPools` 个池子（按 ACTIVE/SWEPT 优先 + 最近确认），降低超长分钟线内存 O(N^2)->O(N) */
  readonly maxRetainedPools?: number;
  /** 仅保留最近 `maxRetainedGaps` 个缺口（按未回补 fillRatio<1 优先 + 最近形成），降低内存 */
  readonly maxRetainedGaps?: number;
}

/**
 * 严格因果 PA 分析引擎。
 *
 * 所有原语统一共享单次纯 JS Wilder ATR 计算（零 FFI / 零 Polars），
 * 输出索引 `t` 的快照严格仅依赖 `klines[0..t]`。
 */
export class CausalPaEngine {
  /**
   * 生成全序列逐 Bar 因果快照时间线。
   */
  public static buildSnapshotTimeline(
    klines: readonly PaK[],
    options: CausalPaAnalysisOptions = {},
  ): readonly CausalPaSnapshot[] {
    assertPaKSeries(klines);

    const atrPeriod = options.atrPeriod ?? 14;
    const atrSeries = computeWilderAtrSeries(klines, atrPeriod);

    const poolTimeline = CausalLiquidityPoolDetector.buildTimeline(
      klines,
      { atrPeriod, ...options.poolOptions },
      atrSeries,
    );
    const gapTimeline = NormalizedGapZoneDetector.buildTimeline(
      klines,
      { atrPeriod, ...options.gapOptions },
      atrSeries,
    );

    const sweepOptions = { atrPeriod, ...options.sweepOptions };
    const snapshots: CausalPaSnapshot[] = [];

    for (let i = 0; i < klines.length; i++) {
      const bar = klines[i];
      const atrYuan = atrSeries[i] ?? null;
      const poolStep = poolTimeline[i];
      const sweeps = NormalizedSweepEventDetector.detectAtBar(
        bar,
        i > 0 ? klines[i - 1] : undefined,
        i,
        poolStep.enteringPools,
        atrYuan,
        sweepOptions,
      );

      snapshots.push({
        asOfIndex: i,
        asOfDate: formatShanghaiDate(bar.time),
        asOfTime: toIsoTimestamp(bar.time),
        atrLi: atrYuan === null ? null : yuanToLi(atrYuan),
        pools: poolStep.pools,
        gaps: gapTimeline[i],
        sweeps,
      });
    }

    return snapshots;
  }

  /**
   * 流式逐 Bar 严格因果快照遍历（O(N) 内存，零 O(N²) 历史快照数组复制）。
   * 适合万根级分钟线回测预构建 `PaV2CausalTimelineCache`。
   */
  public static forEachSnapshot(
    klines: readonly PaK[],
    visitor: (snapshot: CausalPaSnapshot, bar: PaK) => void,
    options: CausalStreamOptions = {},
  ): void {
    assertPaKSeries(klines);

    const atrPeriod = options.atrPeriod ?? 14;
    const atrSeries = computeWilderAtrSeries(klines, atrPeriod);

    const leftBars = options.poolOptions?.leftBars ?? 2;
    const rightBars = options.poolOptions?.rightBars ?? 2;
    const clusterAtrMultiple = options.poolOptions?.clusterAtrMultiple ?? 0.25;
    const clusterToleranceBps =
      options.poolOptions?.clusterToleranceBps ?? 0.002;
    const clusterIncludeSwept =
      options.poolOptions?.clusterIncludeSwept ?? false;
    const maxRetainedPools = options.maxRetainedPools ?? 64;

    const bucketMode = options.gapOptions?.bucketMode ?? 'G2';
    const minWidthAtrMultiple = options.gapOptions?.minWidthAtrMultiple ?? 0;
    const maxRetainedGaps = options.maxRetainedGaps ?? 64;
    const emitOvernight = bucketMode === 'G2' || bucketMode === 'G3';
    const emitIntraday =
      bucketMode === 'G0' || bucketMode === 'G1' || bucketMode === 'G2';
    const allowCrossDayFvg = bucketMode === 'G0';

    const sweepOptions = { atrPeriod, ...options.sweepOptions };

    const len = klines.length;
    const highs = klines.map((k) => yuanToLi(k.high));
    const lows = klines.map((k) => yuanToLi(k.low));
    const closes = klines.map((k) => yuanToLi(k.close));
    const dates = klines.map((k) => formatShanghaiDate(k.time));

    interface MutPool {
      id: string;
      side: 'BSL' | 'SSL';
      levelPriceLi: Li;
      zoneLowLi: Li;
      zoneHighLi: Li;
      pivotIndex: number;
      confirmedAtIndex: number;
      confirmedAtTime: string;
      touchCount: number;
      status: 'ACTIVE' | 'SWEPT' | 'BROKEN';
    }
    interface MutGap {
      id: string;
      kind: 'INTRADAY_FVG' | 'OVERNIGHT_GAP';
      direction: 'BULLISH' | 'BEARISH';
      lowLi: Li;
      highLi: Li;
      midpointLi: Li;
      widthAtrMultiple: number;
      formedAtIndex: number;
      formedDate: string;
      fillRatio: number;
    }

    const activePools: MutPool[] = [];
    const activeGaps: MutGap[] = [];

    const freezePool = (p: MutPool): CausalLiquidityPool => ({
      id: p.id,
      side: p.side,
      levelPriceLi: p.levelPriceLi,
      zoneLowLi: p.zoneLowLi,
      zoneHighLi: p.zoneHighLi,
      pivotIndex: p.pivotIndex,
      confirmedAtIndex: p.confirmedAtIndex,
      confirmedAtTime: p.confirmedAtTime,
      touchCount: p.touchCount,
      status: p.status,
    });
    const freezeGap = (g: MutGap): NormalizedGapZone => ({
      id: g.id,
      kind: g.kind,
      direction: g.direction,
      lowLi: g.lowLi,
      highLi: g.highLi,
      midpointLi: g.midpointLi,
      widthAtrMultiple: g.widthAtrMultiple,
      formedAtIndex: g.formedAtIndex,
      formedDate: g.formedDate,
      fillRatio: g.fillRatio,
    });

    const isSwingHigh = (pivotIndex: number): boolean => {
      const ph = highs[pivotIndex];
      for (let j = pivotIndex - leftBars; j <= pivotIndex + rightBars; j++) {
        if (j === pivotIndex) continue;
        if (highs[j] > ph) return false;
        if (highs[j] === ph && j < pivotIndex) return false;
      }
      return true;
    };
    const isSwingLow = (pivotIndex: number): boolean => {
      const pl = lows[pivotIndex];
      for (let j = pivotIndex - leftBars; j <= pivotIndex + rightBars; j++) {
        if (j === pivotIndex) continue;
        if (lows[j] < pl) return false;
        if (lows[j] === pl && j < pivotIndex) return false;
      }
      return true;
    };

    const registerPool = (
      side: 'BSL' | 'SSL',
      priceLi: Li,
      pivotIndex: number,
      confirmedAtIndex: number,
      confirmedAtTime: string,
      toleranceLi: Li,
    ): void => {
      let best: MutPool | null = null;
      let bestDist: Li | null = null;
      for (const pool of activePools) {
        if (pool.side !== side || pool.status === 'BROKEN') continue;
        if (!clusterIncludeSwept && pool.status !== 'ACTIVE') continue;
        const dist = absDiffLi(priceLi, pool.levelPriceLi);
        if (dist <= toleranceLi && (bestDist === null || dist < bestDist)) {
          bestDist = dist;
          best = pool;
        }
      }
      if (best) {
        best.touchCount += 1;
        if (priceLi < best.zoneLowLi) best.zoneLowLi = priceLi;
        if (priceLi > best.zoneHighLi) best.zoneHighLi = priceLi;
        if (side === 'BSL' && priceLi > best.levelPriceLi)
          best.levelPriceLi = priceLi;
        if (side === 'SSL' && priceLi < best.levelPriceLi)
          best.levelPriceLi = priceLi;
        return;
      }
      activePools.push({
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
    };

    const pushGap = (
      kind: 'INTRADAY_FVG' | 'OVERNIGHT_GAP',
      direction: 'BULLISH' | 'BEARISH',
      lowLi: Li,
      highLi: Li,
      formedAtIndex: number,
      formedDate: string,
      atrYuan: number | null,
    ): void => {
      if (highLi <= lowLi) return;
      const widthAtrMultiple =
        atrYuan !== null && atrYuan > 0
          ? liToYuan(highLi - lowLi) / atrYuan
          : 0;
      if (minWidthAtrMultiple > 0 && widthAtrMultiple < minWidthAtrMultiple)
        return;
      const kp = kind === 'OVERNIGHT_GAP' ? 'ogap' : 'fvg';
      const dp = direction === 'BULLISH' ? 'bull' : 'bear';
      activeGaps.push({
        id: `${kp}_${dp}_${formedDate}_${formedAtIndex}`,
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
    };

    for (let i = 0; i < len; i++) {
      const bar = klines[i];
      const barHigh = highs[i];
      const barLow = lows[i];
      const barClose = closes[i];
      const curDate = dates[i];
      const atrYuan = atrSeries[i] ?? null;

      // 1. Entering pools snapshot (only ACTIVE pools needed for sweep detection)
      const enteringPools = activePools
        .filter((p) => p.status === 'ACTIVE')
        .map(freezePool);

      const sweeps = NormalizedSweepEventDetector.detectAtBar(
        bar,
        i > 0 ? klines[i - 1] : undefined,
        i,
        enteringPools,
        atrYuan,
        sweepOptions,
      );

      // 2. Update pool statuses monotonically
      for (const pool of activePools) {
        if (pool.status === 'BROKEN') continue;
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

      // 3. Confirm new pivot at pivotIndex = i - rightBars
      const pivotIndex = i - rightBars;
      if (pivotIndex >= leftBars) {
        const confirmedAtTime = toIsoTimestamp(bar.time);
        const tol =
          atrYuan !== null && atrYuan > 0
            ? yuanToLi(atrYuan * clusterAtrMultiple)
            : yuanToLi(
                Math.abs(liToYuan(highs[pivotIndex])) * clusterToleranceBps,
              );
        if (isSwingHigh(pivotIndex)) {
          registerPool(
            'BSL',
            highs[pivotIndex],
            pivotIndex,
            i,
            confirmedAtTime,
            tol,
          );
        }
        if (isSwingLow(pivotIndex)) {
          registerPool(
            'SSL',
            lows[pivotIndex],
            pivotIndex,
            i,
            confirmedAtTime,
            tol,
          );
        }
      }

      // 4. Prune stale pools (keep bounded O(1) memory)
      if (activePools.length > maxRetainedPools) {
        let dropIdx = -1;
        for (let k = 0; k < activePools.length; k++) {
          if (activePools[k].status === 'BROKEN') {
            dropIdx = k;
            break;
          }
        }
        activePools.splice(dropIdx >= 0 ? dropIdx : 0, 1);
      }

      // 5. Monotonically update gap fillRatio
      for (const gap of activeGaps) {
        if (gap.fillRatio >= 1) continue;
        const width = gap.highLi - gap.lowLi;
        if (width <= 0n) {
          gap.fillRatio = 1;
          continue;
        }
        const pen =
          gap.direction === 'BULLISH'
            ? gap.highLi - barLow
            : barHigh - gap.lowLi;
        const ratio =
          pen <= 0n ? 0 : pen >= width ? 1 : Number(pen) / Number(width);
        if (ratio > gap.fillRatio) gap.fillRatio = ratio;
      }

      // 6. Detect new gaps
      if (emitOvernight && i >= 1 && curDate > dates[i - 1]) {
        if (barLow > highs[i - 1]) {
          pushGap(
            'OVERNIGHT_GAP',
            'BULLISH',
            highs[i - 1],
            barLow,
            i,
            curDate,
            atrYuan,
          );
        } else if (barHigh < lows[i - 1]) {
          pushGap(
            'OVERNIGHT_GAP',
            'BEARISH',
            barHigh,
            lows[i - 1],
            i,
            curDate,
            atrYuan,
          );
        }
      }
      if (emitIntraday && i >= 2) {
        const sameDay =
          curDate === dates[i - 1] && dates[i - 1] === dates[i - 2];
        if (allowCrossDayFvg || sameDay) {
          if (barLow > highs[i - 2]) {
            pushGap(
              'INTRADAY_FVG',
              'BULLISH',
              highs[i - 2],
              barLow,
              i,
              curDate,
              atrYuan,
            );
          } else if (barHigh < lows[i - 2]) {
            pushGap(
              'INTRADAY_FVG',
              'BEARISH',
              barHigh,
              lows[i - 2],
              i,
              curDate,
              atrYuan,
            );
          }
        }
      }

      // 7. Prune fully filled old gaps
      if (activeGaps.length > maxRetainedGaps) {
        let dropIdx = -1;
        for (let k = 0; k < activeGaps.length; k++) {
          if (activeGaps[k].fillRatio >= 1) {
            dropIdx = k;
            break;
          }
        }
        activeGaps.splice(dropIdx >= 0 ? dropIdx : 0, 1);
      }

      visitor(
        {
          asOfIndex: i,
          asOfDate: curDate,
          asOfTime: toIsoTimestamp(bar.time),
          atrLi: atrYuan === null ? null : yuanToLi(atrYuan),
          pools: activePools.map(freezePool),
          gaps: activeGaps.map(freezeGap),
          sweeps,
        },
        bar,
      );
    }
  }

  /**
   * 计算截至指定索引 `asOfIndex`（默认最后一根 Bar）的严格因果 PA 快照。
   */
  public static analyzeAt(
    klines: readonly PaK[],
    asOfIndex?: number,
    options: CausalPaAnalysisOptions = {},
  ): CausalPaSnapshot {
    assertPaKSeries(klines);
    const targetIdx =
      asOfIndex === undefined
        ? klines.length - 1
        : Math.min(Math.max(0, asOfIndex), klines.length - 1);
    const slice =
      targetIdx === klines.length - 1 ? klines : klines.slice(0, targetIdx + 1);
    const timeline = this.buildSnapshotTimeline(slice, options);
    return timeline[targetIdx];
  }
}
