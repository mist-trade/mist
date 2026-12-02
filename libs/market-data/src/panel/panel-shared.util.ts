import { isValidDate, normalizeSecurityCode } from '@app/utils';
import { resolveSegments } from '../canonical/splice-policy';
import type { SplicePolicy } from '../canonical/splice-policy.types';
import type { StrategyHistorySource } from '../strategy-bar';
import {
  PANEL_DEFAULT_SOURCE_PRIORITY,
  PANEL_MYSQL_DEFAULTS,
  PANEL_PERIODS,
  PANEL_SOURCE_KINDS,
} from './panel.constants';
import type {
  DailyPanelQuery,
  IntradayHoldingRange,
  PanelSourceSelection,
} from './panel-data.port';
import type { PanelRawColumnarData } from './panel-feature.engine';

export interface RequestedCodeEntry {
  readonly requestedCode: string;
  readonly canonicalCode: string;
}

export interface RequestedCodeResolution {
  readonly entries: readonly RequestedCodeEntry[];
  readonly canonicalCodes: readonly string[];
  readonly requestedByCanonical: ReadonlyMap<string, string>;
}

export interface MergedHoldingInterval {
  readonly startMs: number;
  readonly endMs: number;
}

export interface MergedHoldingsByCode {
  readonly resolution: RequestedCodeResolution;
  readonly intervalsByCanonical: ReadonlyMap<
    string,
    readonly MergedHoldingInterval[]
  >;
}

export interface ClippedPolicySegment {
  readonly source: StrategyHistorySource;
  readonly startMs: number;
  readonly endMs: number;
  readonly endExclusive: boolean;
}

export interface NormalizedDailyRowInput {
  readonly secIdx: number;
  readonly requestedCode: string;
  readonly timestampMs: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly amount: number;
  readonly adjFactor: number;
  readonly isSuspended: number;
}

export const DEFAULT_PANEL_SOURCE_SELECTION: PanelSourceSelection = {
  kind: PANEL_SOURCE_KINDS.PRIORITY,
  sources: [...PANEL_DEFAULT_SOURCE_PRIORITY],
};

/**
 * Normalizes caller securityCodes via `@app/utils` `normalizeSecurityCode` while preserving
 * exact caller formatting and failing closed on conflicting aliases (e.g. '510300.SH' & '510300').
 */
export function resolveRequestedCodeMap(
  securityCodes: readonly string[],
): RequestedCodeResolution {
  const entries: RequestedCodeEntry[] = [];
  const requestedByCanonical = new Map<string, string>();
  const seenRequested = new Set<string>();

  for (const rawCode of securityCodes) {
    if (typeof rawCode !== 'string') {
      throw new TypeError('securityCode must be a string');
    }
    const trimmed = rawCode.trim();
    if (trimmed.length === 0) {
      throw new TypeError('securityCode must be a non-empty string');
    }
    if (seenRequested.has(trimmed)) {
      continue;
    }
    seenRequested.add(trimmed);

    const canonicalCode = normalizeSecurityCode(trimmed);
    const existingRequested = requestedByCanonical.get(canonicalCode);
    if (existingRequested !== undefined) {
      throw new TypeError(
        `Conflicting securityCode aliases "${existingRequested}" and "${trimmed}" both normalize to "${canonicalCode}"`,
      );
    }

    requestedByCanonical.set(canonicalCode, trimmed);
    entries.push({ requestedCode: trimmed, canonicalCode });
  }

  return {
    entries,
    canonicalCodes: entries.map((entry) => entry.canonicalCode),
    requestedByCanonical,
  };
}

export function validateDailyPanelQuery(query: DailyPanelQuery): {
  readonly period: number;
  readonly sourceSelection: PanelSourceSelection;
} {
  if (!isValidDate(query.startDate) || !isValidDate(query.endDate)) {
    throw new TypeError(
      'DailyPanelQuery startDate and endDate must be valid Dates',
    );
  }
  if (query.startDate.getTime() > query.endDate.getTime()) {
    throw new RangeError('DailyPanelQuery startDate must be <= endDate');
  }

  const period = query.period ?? PANEL_PERIODS.DAILY;
  if (!Number.isSafeInteger(period) || period <= 0) {
    throw new RangeError(
      `DailyPanelQuery period must be a positive integer, got ${period}`,
    );
  }

  const sourceSelection =
    query.sourceSelection ?? DEFAULT_PANEL_SOURCE_SELECTION;
  if (
    sourceSelection.kind === PANEL_SOURCE_KINDS.PRIORITY &&
    sourceSelection.sources.length === 0
  ) {
    throw new TypeError(
      'priority sourceSelection must include at least one source',
    );
  }

  return { period, sourceSelection };
}

export function mergeIntradayHoldingRanges(
  holdings: readonly IntradayHoldingRange[],
): MergedHoldingsByCode {
  const rawCodes: string[] = [];
  for (const holding of holdings) {
    if (!isValidDate(holding.startAt) || !isValidDate(holding.endAt)) {
      throw new TypeError(
        'IntradayHoldingRange startAt and endAt must be valid Dates',
      );
    }
    if (holding.startAt.getTime() > holding.endAt.getTime()) {
      throw new RangeError(
        `IntradayHoldingRange startAt must be <= endAt for "${holding.securityCode}"`,
      );
    }
    rawCodes.push(holding.securityCode);
  }

  const resolution = resolveRequestedCodeMap(rawCodes);
  const grouped = new Map<string, MergedHoldingInterval[]>();

  for (const holding of holdings) {
    const canonical = normalizeSecurityCode(holding.securityCode.trim());
    let list = grouped.get(canonical);
    if (!list) {
      list = [];
      grouped.set(canonical, list);
    }
    list.push({
      startMs: holding.startAt.getTime(),
      endMs: holding.endAt.getTime(),
    });
  }

  const intervalsByCanonical = new Map<
    string,
    readonly MergedHoldingInterval[]
  >();
  for (const [canonical, list] of grouped.entries()) {
    list.sort((a, b) => a.startMs - b.startMs || a.endMs - b.endMs);
    const merged: MergedHoldingInterval[] = [];
    for (const item of list) {
      const prev = merged[merged.length - 1];
      if (prev && item.startMs <= prev.endMs) {
        merged[merged.length - 1] = {
          startMs: prev.startMs,
          endMs: Math.max(prev.endMs, item.endMs),
        };
      } else {
        merged.push(item);
      }
    }
    intervalsByCanonical.set(canonical, merged);
  }

  return { resolution, intervalsByCanonical };
}

export function clipPolicySegmentsForRange(
  policy: SplicePolicy,
  canonicalCode: string,
  period: number,
  startMs: number,
  endMs: number,
): readonly ClippedPolicySegment[] {
  const segments = resolveSegments(policy, canonicalCode, period);
  const clipped: ClippedPolicySegment[] = [];

  for (const seg of segments) {
    const segStart = seg.from ? seg.from.getTime() : startMs;
    const lower = Math.max(startMs, segStart);
    if (seg.before !== null) {
      const segBefore = seg.before.getTime();
      if (segBefore <= startMs || lower > endMs) {
        continue;
      }
      if (segBefore <= endMs) {
        if (lower < segBefore) {
          clipped.push({
            source: seg.source as StrategyHistorySource,
            startMs: lower,
            endMs: segBefore,
            endExclusive: true,
          });
        }
        continue;
      }
    }
    if (lower <= endMs) {
      clipped.push({
        source: seg.source as StrategyHistorySource,
        startMs: lower,
        endMs,
        endExclusive: false,
      });
    }
  }

  return clipped;
}

export function buildRawColumnarData(
  securityCodes: readonly string[],
  rows: NormalizedDailyRowInput[],
): PanelRawColumnarData {
  rows.sort((a, b) => a.secIdx - b.secIdx || a.timestampMs - b.timestampMs);

  const rowCount = rows.length;
  const timestampMs = new BigInt64Array(rowCount);
  const securityCode = new Array<string>(rowCount);
  const secIdx = new Int32Array(rowCount);
  const open = new Float64Array(rowCount);
  const high = new Float64Array(rowCount);
  const low = new Float64Array(rowCount);
  const close = new Float64Array(rowCount);
  const volume = new Float64Array(rowCount);
  const amount = new Float64Array(rowCount);
  const adjFactor = new Float64Array(rowCount);
  const isSuspended = new Uint8Array(rowCount);

  for (let i = 0; i < rowCount; i += 1) {
    const row = rows[i];
    timestampMs[i] = BigInt(row.timestampMs);
    securityCode[i] = row.requestedCode;
    secIdx[i] = row.secIdx;
    open[i] = row.open;
    high[i] = row.high;
    low[i] = row.low;
    close[i] = row.close;
    volume[i] = row.volume;
    amount[i] = row.amount;
    adjFactor[i] = row.adjFactor;
    isSuspended[i] = row.isSuspended;
  }

  return {
    rowCount,
    securityCodes: [...securityCodes],
    timestampMs,
    securityCode,
    secIdx,
    open,
    high,
    low,
    close,
    volume,
    amount,
    adjFactor,
    isSuspended,
  };
}

export function resolveSourceWatermark(
  rows: readonly NormalizedDailyRowInput[],
  suffix: string = String(PANEL_MYSQL_DEFAULTS.IDENTITY_ADJ_FACTOR),
): string {
  if (rows.length === 0) {
    return `${0}:${0}:${0}:${suffix}`;
  }
  let minTs = rows[0].timestampMs;
  let maxTs = rows[0].timestampMs;
  for (let i = 1; i < rows.length; i += 1) {
    const ts = rows[i].timestampMs;
    if (ts < minTs) minTs = ts;
    if (ts > maxTs) maxTs = ts;
  }
  return `${rows.length}:${minTs}:${maxTs}:${suffix}`;
}
