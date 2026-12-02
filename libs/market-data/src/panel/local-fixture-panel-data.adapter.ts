import * as fs from 'node:fs';
import * as path from 'node:path';
import { normalizeSecurityCode } from '@app/utils';
import pl from 'nodejs-polars';
import {
  createCanonicalStrategyBar,
  resolveSuspendFlag,
} from '../k-strategy-bar-mapper';
import type {
  StrategyBar,
  StrategyHistorySource,
  StrategyMarketSource,
} from '../strategy-bar';
import {
  PANEL_CACHE_DEFAULTS,
  PANEL_DEFAULT_SOURCE_PRIORITY,
  PANEL_FIXTURE_DEFAULTS,
  PANEL_MYSQL_DEFAULTS,
  PANEL_PERIODS,
  PANEL_SOURCE_KINDS,
} from './panel.constants';
import type {
  DailyPanelQuery,
  IntradayBarsQuery,
  PanelDataPort,
  PanelFrame,
  PanelSourceSelection,
} from './panel-data.port';
import { computePanelCacheKey, PanelFeatureCache } from './panel-feature-cache';
import {
  createEmptyRawColumnarData,
  createPanelFrame,
  materializePanelFrame,
} from './panel-feature.engine';
import {
  buildRawColumnarData,
  clipPolicySegmentsForRange,
  DEFAULT_PANEL_SOURCE_SELECTION,
  mergeIntradayHoldingRanges,
  type NormalizedDailyRowInput,
  resolveRequestedCodeMap,
  resolveSourceWatermark,
  validateDailyPanelQuery,
} from './panel-shared.util';

const DEFAULT_SYNTHETIC_SECURITY_ID_BASE = 1;
const KEY_SEP = ':';
const NON_SUSPENDED_FLAG = 0;
const SUSPENDED_FLAG = 1;

export interface LocalFixtureDailyRecord {
  readonly securityCode: string;
  readonly timestampMs?: number;
  readonly timestamp?: Date | string | number;
  readonly source?: StrategyMarketSource;
  readonly period?: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly amount: number;
  readonly adjFactor?: number;
  readonly isSuspended?: boolean | number | null;
}

export interface LocalFixtureIntradayRecord {
  readonly securityCode: string;
  readonly securityId?: number;
  readonly source: StrategyMarketSource;
  readonly period?: number;
  readonly timestampMs?: number;
  readonly timestamp?: Date | string | number;
  readonly open: number | string;
  readonly high: number | string;
  readonly low: number | string;
  readonly close: number | string;
  readonly volume: string | number | null;
  readonly amount: string | number | null;
  readonly isSuspended?: boolean | number | null;
}

export interface LocalFixtureAdapterOptions {
  readonly dailyBars: readonly LocalFixtureDailyRecord[];
  readonly intradayBars?: readonly LocalFixtureIntradayRecord[];
  readonly fixtureId?: string;
  readonly cache?: PanelFeatureCache;
}

interface IndexedDailyRecord {
  readonly canonicalCode: string;
  readonly timestampMs: number;
  readonly source: StrategyMarketSource;
  readonly period: number;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly amount: number;
  readonly adjFactor: number;
  readonly isSuspended: number;
}

interface IndexedIntradayRecord {
  readonly canonicalCode: string;
  readonly securityId: number;
  readonly source: StrategyMarketSource;
  readonly period: number;
  readonly timestampMs: number;
  readonly open: number | string;
  readonly high: number | string;
  readonly low: number | string;
  readonly close: number | string;
  readonly volume: string | null;
  readonly amount: string | null;
  readonly isSuspended: boolean | undefined;
}

function resolveRecordTimestampMs(record: {
  readonly timestampMs?: number;
  readonly timestamp?: Date | string | number;
}): number {
  if (typeof record.timestampMs === 'number') {
    if (!Number.isFinite(record.timestampMs)) {
      throw new TypeError(`Invalid fixture timestampMs: ${record.timestampMs}`);
    }
    return record.timestampMs;
  }
  const ts = record.timestamp;
  if (ts instanceof Date) {
    return ts.getTime();
  }
  if (typeof ts === 'number') {
    return ts;
  }
  if (typeof ts === 'string') {
    const ms = new Date(ts).getTime();
    if (!Number.isFinite(ms)) {
      throw new TypeError(`Invalid fixture timestamp string: ${ts}`);
    }
    return ms;
  }
  throw new TypeError(
    'Fixture bar record must provide timestampMs or timestamp',
  );
}

function normalizeFixtureSuspendInt(
  raw: boolean | number | null | undefined,
): number {
  if (typeof raw === 'boolean') {
    return raw ? SUSPENDED_FLAG : NON_SUSPENDED_FLAG;
  }
  if (raw === null || raw === undefined) {
    return NON_SUSPENDED_FLAG;
  }
  return resolveSuspendFlag(raw) ? SUSPENDED_FLAG : NON_SUSPENDED_FLAG;
}

function normalizeFixtureSuspendBoolean(
  raw: boolean | number | null | undefined,
): boolean | undefined {
  if (typeof raw === 'boolean') {
    return raw;
  }
  return resolveSuspendFlag(raw);
}

function readRecordsFromPath<T>(filePath: string): T[] {
  if (filePath.endsWith(PANEL_CACHE_DEFAULTS.PARQUET_EXT)) {
    const df = pl.readParquet(filePath);
    return df.toRecords() as unknown as T[];
  }
  const raw = fs.readFileSync(filePath, PANEL_CACHE_DEFAULTS.UTF8_ENCODING);
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new TypeError(`Fixture file "${filePath}" must contain a JSON array`);
  }
  return parsed as T[];
}

function resolveSourceRank(
  source: StrategyMarketSource,
  sourceSelection: PanelSourceSelection,
): number | null {
  if (sourceSelection.kind === PANEL_SOURCE_KINDS.PROVIDER) {
    return source === sourceSelection.source ? 0 : null;
  }
  if (sourceSelection.kind === PANEL_SOURCE_KINDS.PRIORITY) {
    const idx = sourceSelection.sources.indexOf(
      source as StrategyHistorySource,
    );
    return idx >= 0 ? idx : null;
  }
  return null;
}

export class LocalFixturePanelDataAdapter implements PanelDataPort {
  private readonly dailyByCanonical = new Map<string, IndexedDailyRecord[]>();
  private readonly intradayByCanonical = new Map<
    string,
    IndexedIntradayRecord[]
  >();
  private readonly fixtureId: string;
  private readonly cache: PanelFeatureCache;

  private constructor(options: LocalFixtureAdapterOptions) {
    this.fixtureId =
      options.fixtureId ?? PANEL_FIXTURE_DEFAULTS.DEFAULT_FIXTURE_ID;
    this.cache = options.cache ?? new PanelFeatureCache();

    const syntheticIdByCanonical = new Map<string, number>();
    let nextSyntheticId = DEFAULT_SYNTHETIC_SECURITY_ID_BASE;

    for (const row of options.dailyBars) {
      const canonicalCode = normalizeSecurityCode(row.securityCode);
      if (!syntheticIdByCanonical.has(canonicalCode)) {
        syntheticIdByCanonical.set(canonicalCode, nextSyntheticId);
        nextSyntheticId += 1;
      }
      const indexed: IndexedDailyRecord = {
        canonicalCode,
        timestampMs: resolveRecordTimestampMs(row),
        source: row.source ?? PANEL_DEFAULT_SOURCE_PRIORITY[0],
        period: row.period ?? PANEL_PERIODS.DAILY,
        open: Number(row.open),
        high: Number(row.high),
        low: Number(row.low),
        close: Number(row.close),
        volume: Number(row.volume),
        amount: Number(row.amount),
        adjFactor:
          row.adjFactor !== undefined && row.adjFactor !== null
            ? Number(row.adjFactor)
            : PANEL_MYSQL_DEFAULTS.IDENTITY_ADJ_FACTOR,
        isSuspended: normalizeFixtureSuspendInt(row.isSuspended),
      };
      let bucket = this.dailyByCanonical.get(canonicalCode);
      if (!bucket) {
        bucket = [];
        this.dailyByCanonical.set(canonicalCode, bucket);
      }
      bucket.push(indexed);
    }

    for (const row of options.intradayBars ?? []) {
      const canonicalCode = normalizeSecurityCode(row.securityCode);
      let securityId =
        row.securityId ?? syntheticIdByCanonical.get(canonicalCode);
      if (securityId === undefined) {
        securityId = nextSyntheticId;
        nextSyntheticId += 1;
        syntheticIdByCanonical.set(canonicalCode, securityId);
      }
      const isSuspended = normalizeFixtureSuspendBoolean(row.isSuspended);
      const indexed: IndexedIntradayRecord = {
        canonicalCode,
        securityId,
        source: row.source,
        period: row.period ?? PANEL_PERIODS.FIVE_MIN,
        timestampMs: resolveRecordTimestampMs(row),
        open: typeof row.open === 'number' ? row.open : String(row.open),
        high: typeof row.high === 'number' ? row.high : String(row.high),
        low: typeof row.low === 'number' ? row.low : String(row.low),
        close: typeof row.close === 'number' ? row.close : String(row.close),
        volume:
          row.volume === null || row.volume === undefined
            ? null
            : String(row.volume),
        amount:
          row.amount === null || row.amount === undefined
            ? null
            : String(row.amount),
        isSuspended,
      };
      let bucket = this.intradayByCanonical.get(canonicalCode);
      if (!bucket) {
        bucket = [];
        this.intradayByCanonical.set(canonicalCode, bucket);
      }
      bucket.push(indexed);
    }
  }

  static fromRecords(
    options: LocalFixtureAdapterOptions,
  ): LocalFixturePanelDataAdapter {
    return new LocalFixturePanelDataAdapter(options);
  }

  static fromDirectory(
    dirPath: string,
    options?: {
      readonly fixtureId?: string;
      readonly cache?: PanelFeatureCache;
    },
  ): LocalFixturePanelDataAdapter {
    const resolvedDir = path.resolve(dirPath);
    const dailyParquet = path.join(
      resolvedDir,
      PANEL_FIXTURE_DEFAULTS.DAILY_PARQUET,
    );
    const dailyJson = path.join(resolvedDir, PANEL_FIXTURE_DEFAULTS.DAILY_JSON);

    let dailyBars: LocalFixtureDailyRecord[];
    if (fs.existsSync(dailyParquet)) {
      dailyBars = readRecordsFromPath<LocalFixtureDailyRecord>(dailyParquet);
    } else if (fs.existsSync(dailyJson)) {
      dailyBars = readRecordsFromPath<LocalFixtureDailyRecord>(dailyJson);
    } else {
      throw new Error(
        `Fixture directory "${resolvedDir}" missing ${PANEL_FIXTURE_DEFAULTS.DAILY_PARQUET} or ${PANEL_FIXTURE_DEFAULTS.DAILY_JSON}`,
      );
    }

    const intradayParquet = path.join(
      resolvedDir,
      PANEL_FIXTURE_DEFAULTS.INTRADAY_5M_PARQUET,
    );
    const intradayJson = path.join(
      resolvedDir,
      PANEL_FIXTURE_DEFAULTS.INTRADAY_5M_JSON,
    );
    let intradayBars: LocalFixtureIntradayRecord[] = [];
    if (fs.existsSync(intradayParquet)) {
      intradayBars =
        readRecordsFromPath<LocalFixtureIntradayRecord>(intradayParquet);
    } else if (fs.existsSync(intradayJson)) {
      intradayBars =
        readRecordsFromPath<LocalFixtureIntradayRecord>(intradayJson);
    }

    return new LocalFixturePanelDataAdapter({
      dailyBars,
      intradayBars,
      fixtureId: options?.fixtureId ?? path.basename(resolvedDir),
      cache: options?.cache,
    });
  }

  async loadDailyPanel(query: DailyPanelQuery): Promise<PanelFrame> {
    const { period, sourceSelection } = validateDailyPanelQuery(query);
    const resolution = resolveRequestedCodeMap(query.securityCodes);

    if (resolution.entries.length === 0) {
      return materializePanelFrame({
        raw: createEmptyRawColumnarData([]),
        features: query.features,
        tradableMask: query.tradableMask,
        securityMetaByCode: query.securityMetaByCode,
        dataWatermark: PANEL_CACHE_DEFAULTS.EMPTY_WATERMARK,
      });
    }

    const matchedEntries = resolution.entries.filter((entry) =>
      this.dailyByCanonical.has(entry.canonicalCode),
    );
    if (matchedEntries.length === 0) {
      return materializePanelFrame({
        raw: createEmptyRawColumnarData([]),
        features: query.features,
        tradableMask: query.tradableMask,
        securityMetaByCode: query.securityMetaByCode,
        dataWatermark: PANEL_CACHE_DEFAULTS.EMPTY_WATERMARK,
      });
    }

    const matchedCodes = matchedEntries.map((entry) => entry.requestedCode);
    const startMs = query.startDate.getTime();
    const endMs = query.endDate.getTime();
    const rows = this.collectDailyRows(
      matchedEntries,
      period,
      startMs,
      endMs,
      sourceSelection,
    );

    const dataWatermark = resolveSourceWatermark(rows, this.fixtureId);
    let cacheKey: string | null = null;

    if (query.cache?.enabled) {
      cacheKey = computePanelCacheKey({
        adapterKind: PANEL_CACHE_DEFAULTS.ADAPTER_LOCAL_FIXTURE,
        securityCodes: matchedCodes,
        period,
        startMs,
        endMs,
        sourceSelection,
        features: query.features ?? [],
        tradableMask: query.tradableMask,
        securityMetaByCode: query.securityMetaByCode,
        dataWatermark,
      });

      const cached = this.cache.get(
        cacheKey,
        dataWatermark,
        query.cache.cacheDir,
      );
      if (cached) {
        return createPanelFrame({
          dataFrame: cached.dataFrame,
          securityCodes: cached.securityCodes,
          cacheHit: true,
          cacheKey,
          dataWatermark,
        });
      }
    }

    const raw = buildRawColumnarData(matchedCodes, rows);
    const frame = materializePanelFrame({
      raw,
      features: query.features,
      tradableMask: query.tradableMask,
      securityMetaByCode: query.securityMetaByCode,
      cacheHit: false,
      cacheKey,
      dataWatermark,
    });

    if (query.cache?.enabled && cacheKey !== null) {
      this.cache.set({
        cacheKey,
        dataWatermark,
        securityCodes: frame.securityCodes,
        dataFrame: frame.dataFrame,
        cacheDir: query.cache.cacheDir,
      });
    }

    return frame;
  }

  async loadIntradayBars(
    query: IntradayBarsQuery,
  ): Promise<ReadonlyMap<string, readonly StrategyBar[]>> {
    if (query.holdings.length === 0) {
      return new Map();
    }

    const period = query.period ?? PANEL_PERIODS.FIVE_MIN;
    if (!Number.isSafeInteger(period) || period <= 0) {
      throw new RangeError(
        `IntradayBarsQuery period must be a positive integer, got ${period}`,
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

    const { resolution, intervalsByCanonical } = mergeIntradayHoldingRanges(
      query.holdings,
    );
    const result = new Map<string, StrategyBar[]>();

    for (const entry of resolution.entries) {
      const records = this.intradayByCanonical.get(entry.canonicalCode);
      if (!records || records.length === 0) {
        continue;
      }
      const intervals = intervalsByCanonical.get(entry.canonicalCode) ?? [];
      const bestByTs = new Map<
        number,
        { readonly rank: number; readonly record: IndexedIntradayRecord }
      >();

      for (const rec of records) {
        if (rec.period !== period) {
          continue;
        }
        const inInterval = intervals.some(
          (iv) => rec.timestampMs >= iv.startMs && rec.timestampMs <= iv.endMs,
        );
        if (!inInterval) {
          continue;
        }

        let rank: number | null = null;
        if (sourceSelection.kind === PANEL_SOURCE_KINDS.POLICY) {
          const clipped = clipPolicySegmentsForRange(
            sourceSelection.policy,
            entry.canonicalCode,
            period,
            rec.timestampMs,
            rec.timestampMs,
          );
          const matching = clipped.find(
            (seg) =>
              seg.source === rec.source &&
              rec.timestampMs >= seg.startMs &&
              (seg.endExclusive
                ? rec.timestampMs < seg.endMs
                : rec.timestampMs <= seg.endMs),
          );
          if (matching) {
            rank = 0;
          }
        } else {
          rank = resolveSourceRank(rec.source, sourceSelection);
        }

        if (rank === null) {
          continue;
        }

        const existing = bestByTs.get(rec.timestampMs);
        if (!existing || rank < existing.rank) {
          bestByTs.set(rec.timestampMs, { rank, record: rec });
        }
      }

      if (bestByTs.size === 0) {
        continue;
      }

      const sortedEntries = [...bestByTs.entries()].sort((a, b) => a[0] - b[0]);
      const bars = sortedEntries.map(([, chosen]) => {
        const rec = chosen.record;
        return createCanonicalStrategyBar({
          securityId: rec.securityId,
          securityCode: entry.requestedCode,
          source: rec.source,
          period: rec.period,
          timestamp: new Date(rec.timestampMs),
          open: rec.open,
          high: rec.high,
          low: rec.low,
          close: rec.close,
          volume: rec.volume,
          amount: rec.amount,
          type: PANEL_FIXTURE_DEFAULTS.COMPLETE_BAR_TYPE,
          ...(rec.isSuspended !== undefined
            ? { isSuspended: rec.isSuspended }
            : {}),
        });
      });

      result.set(entry.requestedCode, bars);
    }

    return result;
  }

  private collectDailyRows(
    matchedEntries: readonly {
      readonly requestedCode: string;
      readonly canonicalCode: string;
    }[],
    period: number,
    startMs: number,
    endMs: number,
    sourceSelection: PanelSourceSelection,
  ): NormalizedDailyRowInput[] {
    const collected: NormalizedDailyRowInput[] = [];

    for (let secIdx = 0; secIdx < matchedEntries.length; secIdx += 1) {
      const entry = matchedEntries[secIdx];
      const candidates = this.dailyByCanonical.get(entry.canonicalCode) ?? [];
      const bestByTs = new Map<
        string,
        { readonly rank: number; readonly row: IndexedDailyRecord }
      >();

      const segments =
        sourceSelection.kind === PANEL_SOURCE_KINDS.POLICY
          ? clipPolicySegmentsForRange(
              sourceSelection.policy,
              entry.canonicalCode,
              period,
              startMs,
              endMs,
            )
          : null;

      for (const rec of candidates) {
        if (
          rec.period !== period ||
          rec.timestampMs < startMs ||
          rec.timestampMs > endMs
        ) {
          continue;
        }

        let rank: number | null = null;
        if (segments !== null) {
          const matching = segments.find(
            (seg) =>
              seg.source === rec.source &&
              rec.timestampMs >= seg.startMs &&
              (seg.endExclusive
                ? rec.timestampMs < seg.endMs
                : rec.timestampMs <= seg.endMs),
          );
          if (matching) {
            rank = 0;
          }
        } else {
          rank = resolveSourceRank(rec.source, sourceSelection);
        }

        if (rank === null) {
          continue;
        }

        const dedupKey = `${secIdx}${KEY_SEP}${rec.timestampMs}`;
        const existing = bestByTs.get(dedupKey);
        if (!existing || rank < existing.rank) {
          bestByTs.set(dedupKey, { rank, row: rec });
        }
      }

      for (const { row } of bestByTs.values()) {
        collected.push({
          secIdx,
          requestedCode: entry.requestedCode,
          timestampMs: row.timestampMs,
          open: row.open,
          high: row.high,
          low: row.low,
          close: row.close,
          volume: row.volume,
          amount: row.amount,
          adjFactor: row.adjFactor,
          isSuspended: row.isSuspended,
        });
      }
    }

    return collected;
  }
}
