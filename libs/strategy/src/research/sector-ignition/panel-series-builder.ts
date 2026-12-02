import { formatShanghaiDateString } from '@app/timezone';
import {
  FEATURE_ALIASES,
  SECTOR_IGNITION_DEFAULT_THEME_GROUP,
  SECTOR_IGNITION_HOLDOUT_MODULO,
} from './sector-ignition.constants';
import type {
  DailySecuritySeries,
  ResearchPanelColumns,
  SectorSecurityMeta,
  TrackPartitionEntry,
  TrackPartitionResult,
} from './sector-ignition.types';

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

function readExtraNumericColumn(
  extra: Readonly<
    Record<string, readonly (number | boolean | string | null)[]>
  >,
  alias: string,
  expectedLength: number,
): readonly (number | boolean | string | null)[] {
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

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * 将列式面板视图按 securityCode 切分为时间严格升序的单标的连续日线序列，
 * 并附带 Asia/Shanghai 交易日字符串。
 */
export function buildDailySecuritySeries(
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

  const extra = columns.extra;
  const rawEma10 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.EMA10,
    totalRows,
  );
  const rawEma12 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.EMA12,
    totalRows,
  );
  const rawEma20 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.EMA20,
    totalRows,
  );
  const rawSma10 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.SMA10,
    totalRows,
  );
  const rawSma12 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.SMA12,
    totalRows,
  );
  const rawSma20 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.SMA20,
    totalRows,
  );
  const rawClv = readExtraNumericColumn(extra, FEATURE_ALIASES.CLV, totalRows);
  const rawPrevClose = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.PREV_CLOSE,
    totalRows,
  );
  const rawPrevHigh = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.PREV_HIGH,
    totalRows,
  );
  const rawPrevLow = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.PREV_LOW,
    totalRows,
  );
  const rawPrevVol = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.PREV_VOL,
    totalRows,
  );
  const rawCloseLag3 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.CLOSE_LAG3,
    totalRows,
  );
  const rawCloseLag5 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.CLOSE_LAG5,
    totalRows,
  );
  const rawAtr20 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.ATR20,
    totalRows,
  );
  const rawDownBarMaxVol10 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.DOWN_BAR_MAX_VOL_10,
    totalRows,
  );
  const rawPrevAvgVol20 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.PREV_AVG_VOL_20,
    totalRows,
  );
  const rawPrevMaxVol20 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.PREV_MAX_VOL_20,
    totalRows,
  );
  const rawPrevMaxClose15 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.PREV_MAX_CLOSE_15,
    totalRows,
  );
  const rawPrevMinClose15 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.PREV_MIN_CLOSE_15,
    totalRows,
  );
  const rawPrevMinLow10 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.PREV_MIN_LOW_10,
    totalRows,
  );
  const rawPrevMinLow20 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.PREV_MIN_LOW_20,
    totalRows,
  );
  const rawPrevEma10 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.PREV_EMA10,
    totalRows,
  );
  const rawPrevSma10 = readExtraNumericColumn(
    extra,
    FEATURE_ALIASES.PREV_SMA10,
    totalRows,
  );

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
  const dateStringCache = new Map<number, string>();
  const formatTradingDayCached = (ts: number): string => {
    let cached = dateStringCache.get(ts);
    if (cached === undefined) {
      cached = formatShanghaiDateString(ts);
      dateStringCache.set(ts, cached);
    }
    return cached;
  };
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
      ema10: sliceNumericFeature(rawEma10, indices),
      ema12: sliceNumericFeature(rawEma12, indices),
      ema20: sliceNumericFeature(rawEma20, indices),
      sma10: sliceNumericFeature(rawSma10, indices),
      sma12: sliceNumericFeature(rawSma12, indices),
      sma20: sliceNumericFeature(rawSma20, indices),
      clv: sliceNumericFeature(rawClv, indices),
      prevClose: sliceNumericFeature(rawPrevClose, indices),
      prevHigh: sliceNumericFeature(rawPrevHigh, indices),
      prevLow: sliceNumericFeature(rawPrevLow, indices),
      prevVol: sliceNumericFeature(rawPrevVol, indices),
      closeLag3: sliceNumericFeature(rawCloseLag3, indices),
      closeLag5: sliceNumericFeature(rawCloseLag5, indices),
      atr20: sliceNumericFeature(rawAtr20, indices),
      downBarMaxVol10: sliceNumericFeature(rawDownBarMaxVol10, indices),
      prevAvgVol20: sliceNumericFeature(rawPrevAvgVol20, indices),
      prevMaxVol20: sliceNumericFeature(rawPrevMaxVol20, indices),
      prevMaxClose15: sliceNumericFeature(rawPrevMaxClose15, indices),
      prevMinClose15: sliceNumericFeature(rawPrevMinClose15, indices),
      prevMinLow10: sliceNumericFeature(rawPrevMinLow10, indices),
      prevMinLow20: sliceNumericFeature(rawPrevMinLow20, indices),
      prevEma10: sliceNumericFeature(rawPrevEma10, indices),
      prevSma10: sliceNumericFeature(rawPrevSma10, indices),
    });
  }

  return result;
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
