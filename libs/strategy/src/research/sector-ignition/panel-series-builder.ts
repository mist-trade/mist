import { formatShanghaiDateString } from '@app/timezone';
import {
  FEATURE_ALIASES,
  SECTOR_IGNITION_DEFAULT_THEME_GROUP,
  SECTOR_IGNITION_HOLDOUT_MODULO,
} from './sector-ignition.constants';
import type {
  DailySecuritySeries,
  ResearchPanelColumns,
  ResearchPanelColumnsInput,
  ResearchTypedPanelColumns,
  SectorSecurityMeta,
  TrackPartitionEntry,
  TrackPartitionResult,
} from './sector-ignition.types';

interface ExtractedExtraColumns<T> {
  readonly ema10: T;
  readonly ema12: T;
  readonly ema20: T;
  readonly sma10: T;
  readonly sma12: T;
  readonly sma20: T;
  readonly clv: T;
  readonly prevClose: T;
  readonly prevHigh: T;
  readonly prevLow: T;
  readonly prevVol: T;
  readonly closeLag3: T;
  readonly closeLag5: T;
  readonly atr20: T;
  readonly downBarMaxVol10: T;
  readonly prevAvgVol20: T;
  readonly prevMaxVol20: T;
  readonly prevMaxClose15: T;
  readonly prevMinClose15: T;
  readonly prevMinLow10: T;
  readonly prevMinLow20: T;
  readonly prevEma10: T;
  readonly prevSma10: T;
}

function resolveMeta(
  metaByCode:
    | ReadonlyMap<string, SectorSecurityMeta>
    | Readonly<Record<string, SectorSecurityMeta>>,
  securityCode: string,
): SectorSecurityMeta {
  const found =
    metaByCode instanceof Map
      ? metaByCode.get(securityCode)
      : (metaByCode as Readonly<Record<string, SectorSecurityMeta>>)[
          securityCode
        ];
  if (found) {
    return found;
  }
  return {
    securityCode,
    cname: '',
    trackGroup: securityCode,
    themeGroup: SECTOR_IGNITION_DEFAULT_THEME_GROUP,
  };
}

function readExtraColumn<T extends { readonly length: number }>(
  extra: Readonly<Record<string, T>>,
  alias: string,
  expectedLength: number,
): T {
  const column = extra[alias];
  if (!column) {
    throw new Error(
      `Missing required panel feature column "${alias}" in ResearchPanelColumns.extra`,
    );
  }
  if (column.length !== expectedLength) {
    throw new Error(
      `Column "${alias}" length ${column.length} !== expected ${expectedLength}`,
    );
  }
  return column;
}

function extractRequiredExtras<T extends { readonly length: number }>(
  extra: Readonly<Record<string, T>>,
  expectedLength: number,
): ExtractedExtraColumns<T> {
  return {
    ema10: readExtraColumn(extra, FEATURE_ALIASES.EMA10, expectedLength),
    ema12: readExtraColumn(extra, FEATURE_ALIASES.EMA12, expectedLength),
    ema20: readExtraColumn(extra, FEATURE_ALIASES.EMA20, expectedLength),
    sma10: readExtraColumn(extra, FEATURE_ALIASES.SMA10, expectedLength),
    sma12: readExtraColumn(extra, FEATURE_ALIASES.SMA12, expectedLength),
    sma20: readExtraColumn(extra, FEATURE_ALIASES.SMA20, expectedLength),
    clv: readExtraColumn(extra, FEATURE_ALIASES.CLV, expectedLength),
    prevClose: readExtraColumn(
      extra,
      FEATURE_ALIASES.PREV_CLOSE,
      expectedLength,
    ),
    prevHigh: readExtraColumn(extra, FEATURE_ALIASES.PREV_HIGH, expectedLength),
    prevLow: readExtraColumn(extra, FEATURE_ALIASES.PREV_LOW, expectedLength),
    prevVol: readExtraColumn(extra, FEATURE_ALIASES.PREV_VOL, expectedLength),
    closeLag3: readExtraColumn(
      extra,
      FEATURE_ALIASES.CLOSE_LAG3,
      expectedLength,
    ),
    closeLag5: readExtraColumn(
      extra,
      FEATURE_ALIASES.CLOSE_LAG5,
      expectedLength,
    ),
    atr20: readExtraColumn(extra, FEATURE_ALIASES.ATR20, expectedLength),
    downBarMaxVol10: readExtraColumn(
      extra,
      FEATURE_ALIASES.DOWN_BAR_MAX_VOL_10,
      expectedLength,
    ),
    prevAvgVol20: readExtraColumn(
      extra,
      FEATURE_ALIASES.PREV_AVG_VOL_20,
      expectedLength,
    ),
    prevMaxVol20: readExtraColumn(
      extra,
      FEATURE_ALIASES.PREV_MAX_VOL_20,
      expectedLength,
    ),
    prevMaxClose15: readExtraColumn(
      extra,
      FEATURE_ALIASES.PREV_MAX_CLOSE_15,
      expectedLength,
    ),
    prevMinClose15: readExtraColumn(
      extra,
      FEATURE_ALIASES.PREV_MIN_CLOSE_15,
      expectedLength,
    ),
    prevMinLow10: readExtraColumn(
      extra,
      FEATURE_ALIASES.PREV_MIN_LOW_10,
      expectedLength,
    ),
    prevMinLow20: readExtraColumn(
      extra,
      FEATURE_ALIASES.PREV_MIN_LOW_20,
      expectedLength,
    ),
    prevEma10: readExtraColumn(
      extra,
      FEATURE_ALIASES.PREV_EMA10,
      expectedLength,
    ),
    prevSma10: readExtraColumn(
      extra,
      FEATURE_ALIASES.PREV_SMA10,
      expectedLength,
    ),
  };
}

function sliceNumericFeature(
  rawColumn: readonly (number | boolean | string | null)[],
  indices: readonly number[],
): (number | null)[] {
  const out = new Array<number | null>(indices.length);
  for (let i = 0; i < indices.length; i += 1) {
    const value = rawColumn[indices[i]];
    out[i] = typeof value === 'number' && Number.isFinite(value) ? value : null;
  }
  return out;
}

function sliceNumbers(
  rawColumn: readonly number[],
  indices: readonly number[],
): number[] {
  const out = new Array<number>(indices.length);
  for (let i = 0; i < indices.length; i += 1) {
    out[i] = rawColumn[indices[i]];
  }
  return out;
}

function sliceBooleans(
  rawColumn: readonly boolean[],
  indices: readonly number[],
): boolean[] {
  const out = new Array<boolean>(indices.length);
  for (let i = 0; i < indices.length; i += 1) {
    out[i] = Boolean(rawColumn[indices[i]]);
  }
  return out;
}

function gatherFloat64(col: Float64Array, indices: Int32Array): Float64Array {
  const out = new Float64Array(indices.length);
  for (let i = 0; i < indices.length; i += 1) {
    out[i] = col[indices[i]];
  }
  return out;
}

function gatherUint8(col: Uint8Array, indices: Int32Array): Uint8Array {
  const out = new Uint8Array(indices.length);
  for (let i = 0; i < indices.length; i += 1) {
    out[i] = col[indices[i]];
  }
  return out;
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isTypedPanelColumns(
  columns: ResearchPanelColumnsInput,
): columns is ResearchTypedPanelColumns {
  return (
    'securityRunStarts' in columns && ArrayBuffer.isView(columns.timestampMs)
  );
}

function createTradingDayFormatter(): (ts: number) => string {
  const dateStringCache = new Map<number, string>();
  return (ts: number): string => {
    let cached = dateStringCache.get(ts);
    if (cached === undefined) {
      cached = formatShanghaiDateString(ts);
      dateStringCache.set(ts, cached);
    }
    return cached;
  };
}

function buildDailySecuritySeriesFromTyped(
  columns: ResearchTypedPanelColumns,
  metaByCode:
    | ReadonlyMap<string, SectorSecurityMeta>
    | Readonly<Record<string, SectorSecurityMeta>>,
): DailySecuritySeries[] {
  const totalRows = columns.rowCount;
  const baseArrays: readonly { readonly length: number }[] = [
    columns.timestampMs,
    columns.secIdx,
    columns.open,
    columns.high,
    columns.low,
    columns.close,
    columns.volume,
    columns.amount,
    columns.isSuspended,
    columns.tradableMask,
    ...(columns.adjFactor !== undefined ? [columns.adjFactor] : []),
  ];
  for (const arr of baseArrays) {
    if (arr.length !== totalRows) {
      throw new Error(
        `ResearchTypedPanelColumns base column length mismatch: ${arr.length} !== ${totalRows}`,
      );
    }
  }

  const runCount = columns.securityRunSecIdx.length;
  if (
    columns.securityRunStarts.length !== runCount ||
    columns.securityRunLengths.length !== runCount
  ) {
    throw new Error(
      `ResearchTypedPanelColumns RLE array length mismatch: starts=${columns.securityRunStarts.length}, lengths=${columns.securityRunLengths.length}, secIdx=${runCount}`,
    );
  }

  if (totalRows === 0) {
    return [];
  }

  const rawExtras = extractRequiredExtras(columns.extra, totalRows);
  const numSecurities = columns.securityCodes.length;
  const runIndicesBySec: number[][] = Array.from(
    { length: numSecurities },
    () => [],
  );

  for (let r = 0; r < runCount; r += 1) {
    const sIdx = columns.securityRunSecIdx[r];
    if (sIdx < 0 || sIdx >= numSecurities) {
      throw new RangeError(
        `securityRunSecIdx[${r}] (${sIdx}) out of bounds [0, ${numSecurities})`,
      );
    }
    runIndicesBySec[sIdx].push(r);
  }

  const activeSecIndices: number[] = [];
  for (let s = 0; s < numSecurities; s += 1) {
    if (runIndicesBySec[s].length > 0) {
      activeSecIndices.push(s);
    }
  }
  activeSecIndices.sort((a, b) =>
    compareAscii(columns.securityCodes[a], columns.securityCodes[b]),
  );

  const formatTradingDayCached = createTradingDayFormatter();
  const result: DailySecuritySeries[] = [];

  for (const sIdx of activeSecIndices) {
    const securityCode = columns.securityCodes[sIdx];
    const runs = runIndicesBySec[sIdx];

    let isContiguousAscending = false;
    let contiguousStart = 0;
    let contiguousEnd = 0;
    if (runs.length === 1) {
      const r = runs[0];
      const start = columns.securityRunStarts[r];
      const len = columns.securityRunLengths[r];
      const end = start + len;
      if (start < 0 || len < 0 || end > totalRows) {
        throw new RangeError(
          `RLE run [${start}, ${end}) out of bounds [0, ${totalRows}) for "${securityCode}"`,
        );
      }
      if (len > 0) {
        let ascending = true;
        for (let i = start + 1; i < end; i += 1) {
          if (columns.timestampMs[i] <= columns.timestampMs[i - 1]) {
            ascending = false;
            break;
          }
        }
        if (ascending) {
          isContiguousAscending = true;
          contiguousStart = start;
          contiguousEnd = end;
        }
      }
    }

    if (isContiguousAscending) {
      const start = contiguousStart;
      const end = contiguousEnd;
      const timestampMs = columns.timestampMs.subarray(start, end);
      const tradingDays = new Array<string>(timestampMs.length);
      for (let i = 0; i < timestampMs.length; i += 1) {
        tradingDays[i] = formatTradingDayCached(timestampMs[i]);
      }
      result.push({
        securityCode,
        meta: resolveMeta(metaByCode, securityCode),
        length: timestampMs.length,
        timestampMs,
        tradingDays,
        open: columns.open.subarray(start, end),
        high: columns.high.subarray(start, end),
        low: columns.low.subarray(start, end),
        close: columns.close.subarray(start, end),
        volume: columns.volume.subarray(start, end),
        amount: columns.amount.subarray(start, end),
        ...(columns.adjFactor !== undefined
          ? { adjFactor: columns.adjFactor.subarray(start, end) }
          : {}),
        isSuspended: columns.isSuspended.subarray(start, end),
        tradableMask: columns.tradableMask.subarray(start, end),
        ema10: rawExtras.ema10.subarray(start, end),
        ema12: rawExtras.ema12.subarray(start, end),
        ema20: rawExtras.ema20.subarray(start, end),
        sma10: rawExtras.sma10.subarray(start, end),
        sma12: rawExtras.sma12.subarray(start, end),
        sma20: rawExtras.sma20.subarray(start, end),
        clv: rawExtras.clv.subarray(start, end),
        prevClose: rawExtras.prevClose.subarray(start, end),
        prevHigh: rawExtras.prevHigh.subarray(start, end),
        prevLow: rawExtras.prevLow.subarray(start, end),
        prevVol: rawExtras.prevVol.subarray(start, end),
        closeLag3: rawExtras.closeLag3.subarray(start, end),
        closeLag5: rawExtras.closeLag5.subarray(start, end),
        atr20: rawExtras.atr20.subarray(start, end),
        downBarMaxVol10: rawExtras.downBarMaxVol10.subarray(start, end),
        prevAvgVol20: rawExtras.prevAvgVol20.subarray(start, end),
        prevMaxVol20: rawExtras.prevMaxVol20.subarray(start, end),
        prevMaxClose15: rawExtras.prevMaxClose15.subarray(start, end),
        prevMinClose15: rawExtras.prevMinClose15.subarray(start, end),
        prevMinLow10: rawExtras.prevMinLow10.subarray(start, end),
        prevMinLow20: rawExtras.prevMinLow20.subarray(start, end),
        prevEma10: rawExtras.prevEma10.subarray(start, end),
        prevSma10: rawExtras.prevSma10.subarray(start, end),
      });
      continue;
    }

    let totalSecRows = 0;
    for (const r of runs) {
      const start = columns.securityRunStarts[r];
      const len = columns.securityRunLengths[r];
      const end = start + len;
      if (start < 0 || len < 0 || end > totalRows) {
        throw new RangeError(
          `RLE run [${start}, ${end}) out of bounds [0, ${totalRows}) for "${securityCode}"`,
        );
      }
      totalSecRows += len;
    }
    if (totalSecRows === 0) {
      continue;
    }
    const indices = new Int32Array(totalSecRows);
    let writeIdx = 0;
    for (const r of runs) {
      const start = columns.securityRunStarts[r];
      const len = columns.securityRunLengths[r];
      for (let k = 0; k < len; k += 1) {
        indices[writeIdx] = start + k;
        writeIdx += 1;
      }
    }
    indices.sort((ia, ib) => columns.timestampMs[ia] - columns.timestampMs[ib]);
    for (let i = 1; i < indices.length; i += 1) {
      if (
        columns.timestampMs[indices[i]] === columns.timestampMs[indices[i - 1]]
      ) {
        throw new Error(
          `Duplicate timestampMs ${columns.timestampMs[indices[i]]} for security "${securityCode}"`,
        );
      }
    }

    const timestampMs = gatherFloat64(columns.timestampMs, indices);
    const tradingDays = new Array<string>(timestampMs.length);
    for (let i = 0; i < timestampMs.length; i += 1) {
      tradingDays[i] = formatTradingDayCached(timestampMs[i]);
    }
    result.push({
      securityCode,
      meta: resolveMeta(metaByCode, securityCode),
      length: indices.length,
      timestampMs,
      tradingDays,
      open: gatherFloat64(columns.open, indices),
      high: gatherFloat64(columns.high, indices),
      low: gatherFloat64(columns.low, indices),
      close: gatherFloat64(columns.close, indices),
      volume: gatherFloat64(columns.volume, indices),
      amount: gatherFloat64(columns.amount, indices),
      ...(columns.adjFactor !== undefined
        ? { adjFactor: gatherFloat64(columns.adjFactor, indices) }
        : {}),
      isSuspended: gatherUint8(columns.isSuspended, indices),
      tradableMask: gatherUint8(columns.tradableMask, indices),
      ema10: gatherFloat64(rawExtras.ema10, indices),
      ema12: gatherFloat64(rawExtras.ema12, indices),
      ema20: gatherFloat64(rawExtras.ema20, indices),
      sma10: gatherFloat64(rawExtras.sma10, indices),
      sma12: gatherFloat64(rawExtras.sma12, indices),
      sma20: gatherFloat64(rawExtras.sma20, indices),
      clv: gatherFloat64(rawExtras.clv, indices),
      prevClose: gatherFloat64(rawExtras.prevClose, indices),
      prevHigh: gatherFloat64(rawExtras.prevHigh, indices),
      prevLow: gatherFloat64(rawExtras.prevLow, indices),
      prevVol: gatherFloat64(rawExtras.prevVol, indices),
      closeLag3: gatherFloat64(rawExtras.closeLag3, indices),
      closeLag5: gatherFloat64(rawExtras.closeLag5, indices),
      atr20: gatherFloat64(rawExtras.atr20, indices),
      downBarMaxVol10: gatherFloat64(rawExtras.downBarMaxVol10, indices),
      prevAvgVol20: gatherFloat64(rawExtras.prevAvgVol20, indices),
      prevMaxVol20: gatherFloat64(rawExtras.prevMaxVol20, indices),
      prevMaxClose15: gatherFloat64(rawExtras.prevMaxClose15, indices),
      prevMinClose15: gatherFloat64(rawExtras.prevMinClose15, indices),
      prevMinLow10: gatherFloat64(rawExtras.prevMinLow10, indices),
      prevMinLow20: gatherFloat64(rawExtras.prevMinLow20, indices),
      prevEma10: gatherFloat64(rawExtras.prevEma10, indices),
      prevSma10: gatherFloat64(rawExtras.prevSma10, indices),
    });
  }

  return result;
}

function buildDailySecuritySeriesFromLegacy(
  columns: ResearchPanelColumns,
  metaByCode:
    | ReadonlyMap<string, SectorSecurityMeta>
    | Readonly<Record<string, SectorSecurityMeta>>,
): DailySecuritySeries[] {
  const totalRows = columns.timestampMs.length;
  const baseArrays: readonly { length: number }[] = [
    columns.securityCode,
    columns.open,
    columns.high,
    columns.low,
    columns.close,
    columns.volume,
    columns.amount,
    columns.adjFactor,
    columns.isSuspended,
    columns.tradableMask,
  ];
  for (const arr of baseArrays) {
    if (arr.length !== totalRows) {
      throw new Error(
        `ResearchPanelColumns base column length mismatch: ${arr.length} !== ${totalRows}`,
      );
    }
  }

  if (totalRows === 0) {
    return [];
  }

  const rawExtras = extractRequiredExtras(columns.extra, totalRows);

  const indicesByCode = new Map<string, number[]>();
  for (let row = 0; row < totalRows; row += 1) {
    const code = columns.securityCode[row];
    let bucket = indicesByCode.get(code);
    if (!bucket) {
      bucket = [];
      indicesByCode.set(code, bucket);
    }
    bucket.push(row);
  }

  const sortedCodes = Array.from(indicesByCode.keys()).sort(compareAscii);
  const formatTradingDayCached = createTradingDayFormatter();
  const result: DailySecuritySeries[] = [];

  for (const securityCode of sortedCodes) {
    const indices = indicesByCode.get(securityCode)!;
    let isSortedAscending = true;
    for (let i = 1; i < indices.length; i += 1) {
      if (
        columns.timestampMs[indices[i]] <= columns.timestampMs[indices[i - 1]]
      ) {
        isSortedAscending = false;
        break;
      }
    }
    if (!isSortedAscending) {
      indices.sort(
        (ia, ib) => columns.timestampMs[ia] - columns.timestampMs[ib],
      );
      for (let i = 1; i < indices.length; i += 1) {
        if (
          columns.timestampMs[indices[i]] ===
          columns.timestampMs[indices[i - 1]]
        ) {
          throw new Error(
            `Duplicate timestampMs ${columns.timestampMs[indices[i]]} for security "${securityCode}"`,
          );
        }
      }
    }

    const timestampMs = sliceNumbers(columns.timestampMs, indices);
    const tradingDays = new Array<string>(timestampMs.length);
    for (let i = 0; i < timestampMs.length; i += 1) {
      tradingDays[i] = formatTradingDayCached(timestampMs[i]);
    }

    result.push({
      securityCode,
      meta: resolveMeta(metaByCode, securityCode),
      length: indices.length,
      timestampMs,
      tradingDays,
      open: sliceNumbers(columns.open, indices),
      high: sliceNumbers(columns.high, indices),
      low: sliceNumbers(columns.low, indices),
      close: sliceNumbers(columns.close, indices),
      volume: sliceNumbers(columns.volume, indices),
      amount: sliceNumbers(columns.amount, indices),
      adjFactor: sliceNumbers(columns.adjFactor, indices),
      isSuspended: sliceBooleans(columns.isSuspended, indices),
      tradableMask: sliceBooleans(columns.tradableMask, indices),
      ema10: sliceNumericFeature(rawExtras.ema10, indices),
      ema12: sliceNumericFeature(rawExtras.ema12, indices),
      ema20: sliceNumericFeature(rawExtras.ema20, indices),
      sma10: sliceNumericFeature(rawExtras.sma10, indices),
      sma12: sliceNumericFeature(rawExtras.sma12, indices),
      sma20: sliceNumericFeature(rawExtras.sma20, indices),
      clv: sliceNumericFeature(rawExtras.clv, indices),
      prevClose: sliceNumericFeature(rawExtras.prevClose, indices),
      prevHigh: sliceNumericFeature(rawExtras.prevHigh, indices),
      prevLow: sliceNumericFeature(rawExtras.prevLow, indices),
      prevVol: sliceNumericFeature(rawExtras.prevVol, indices),
      closeLag3: sliceNumericFeature(rawExtras.closeLag3, indices),
      closeLag5: sliceNumericFeature(rawExtras.closeLag5, indices),
      atr20: sliceNumericFeature(rawExtras.atr20, indices),
      downBarMaxVol10: sliceNumericFeature(rawExtras.downBarMaxVol10, indices),
      prevAvgVol20: sliceNumericFeature(rawExtras.prevAvgVol20, indices),
      prevMaxVol20: sliceNumericFeature(rawExtras.prevMaxVol20, indices),
      prevMaxClose15: sliceNumericFeature(rawExtras.prevMaxClose15, indices),
      prevMinClose15: sliceNumericFeature(rawExtras.prevMinClose15, indices),
      prevMinLow10: sliceNumericFeature(rawExtras.prevMinLow10, indices),
      prevMinLow20: sliceNumericFeature(rawExtras.prevMinLow20, indices),
      prevEma10: sliceNumericFeature(rawExtras.prevEma10, indices),
      prevSma10: sliceNumericFeature(rawExtras.prevSma10, indices),
    });
  }

  return result;
}

/**
 * 将列式面板视图按 securityCode 切分为时间严格升序的单标的连续日线序列，
 * 并附带 Asia/Shanghai 交易日字符串。
 */
export function buildDailySecuritySeries(
  columns: ResearchPanelColumnsInput,
  metaByCode:
    | ReadonlyMap<string, SectorSecurityMeta>
    | Readonly<Record<string, SectorSecurityMeta>>,
): DailySecuritySeries[] {
  if (isTypedPanelColumns(columns)) {
    return buildDailySecuritySeriesFromTyped(columns, metaByCode);
  }
  return buildDailySecuritySeriesFromLegacy(columns, metaByCode);
}

/**
 * 确定性 80/20 赛道分组切分：
 * 按规范化 trackGroup ASCII 升序编号 trackIndex = 0, 1, 2, ...；
 * trackIndex % 5 === 0 划入 20% 留出样本外池（Security-Holdout OOS），
 * 其余 80% 划入样本内池（IS）。
 */
export function partitionTrackGroups(
  seriesList: readonly DailySecuritySeries[],
): TrackPartitionResult {
  const codesByTrack = new Map<string, string[]>();
  const trackKeyBySecurity = new Map<string, string>();

  for (const series of seriesList) {
    const trimmedTrack = series.meta.trackGroup.trim();
    const trackKey =
      trimmedTrack.length > 0 ? trimmedTrack : series.securityCode;
    trackKeyBySecurity.set(series.securityCode, trackKey);
    let codes = codesByTrack.get(trackKey);
    if (!codes) {
      codes = [];
      codesByTrack.set(trackKey, codes);
    }
    codes.push(series.securityCode);
  }

  const sortedTrackKeys = Array.from(codesByTrack.keys()).sort(compareAscii);
  const trackIndexByGroup: Record<string, number> = {};
  const tracks: TrackPartitionEntry[] = [];
  const holdoutTrackGroups: string[] = [];
  const inSampleTrackGroups: string[] = [];

  for (
    let trackIndex = 0;
    trackIndex < sortedTrackKeys.length;
    trackIndex += 1
  ) {
    const trackGroup = sortedTrackKeys[trackIndex];
    const isHoldoutTrack = trackIndex % SECTOR_IGNITION_HOLDOUT_MODULO === 0;
    const isInSampleTrack = !isHoldoutTrack;
    trackIndexByGroup[trackGroup] = trackIndex;
    const securityCodes = [...(codesByTrack.get(trackGroup) ?? [])].sort(
      compareAscii,
    );
    tracks.push({
      trackGroup,
      trackIndex,
      isHoldoutTrack,
      isInSampleTrack,
      securityCodes,
    });
    if (isHoldoutTrack) {
      holdoutTrackGroups.push(trackGroup);
    } else {
      inSampleTrackGroups.push(trackGroup);
    }
  }

  const inSampleSeries: DailySecuritySeries[] = [];
  const holdoutSeries: DailySecuritySeries[] = [];
  for (const series of seriesList) {
    const trackKey = trackKeyBySecurity.get(series.securityCode)!;
    const trackIndex = trackIndexByGroup[trackKey];
    if (trackIndex % SECTOR_IGNITION_HOLDOUT_MODULO === 0) {
      holdoutSeries.push(series);
    } else {
      inSampleSeries.push(series);
    }
  }

  return {
    allSeries: [...seriesList],
    inSampleSeries,
    holdoutSeries,
    tracks,
    trackIndexByGroup,
    holdoutTrackGroups,
    inSampleTrackGroups,
  };
}
