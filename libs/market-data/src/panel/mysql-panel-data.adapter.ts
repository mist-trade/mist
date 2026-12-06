import { ASIA_SHANGHAI_TIMEZONE } from '@app/timezone';
import { isValidDate } from '@app/utils';
import { formatInTimeZone } from 'date-fns-tz';
import * as mysql from 'mysql2/promise';
import {
  createCanonicalStrategyBar,
  resolveSuspendFlag,
} from '../k-strategy-bar-mapper';
import { SecurityIdentityMap } from '../security-identity-map';
import type {
  StrategyBar,
  StrategyHistorySource,
  StrategyMarketSource,
} from '../strategy-bar';
import {
  PANEL_ASSET_CLASS_SET,
  PANEL_CACHE_DEFAULTS,
  PANEL_MYSQL_DAILY_ROW_COLS,
  PANEL_MYSQL_DEFAULTS,
  PANEL_PERIODS,
  PANEL_SOURCE_KINDS,
  PANEL_SQL_FRAGMENTS,
} from './panel.constants';
import type {
  DailyPanelQuery,
  IntradayBarsQuery,
  PanelAssetClass,
  PanelDataPort,
  PanelFrame,
  PanelSecurityMetadata,
  PanelSourceSelection,
} from './panel-data.port';
import { computePanelCacheKey, PanelFeatureCache } from './panel-feature-cache';
import {
  createEmptyRawColumnarData,
  createPanelFrame,
  materializePanelFrame,
  type PanelRawColumnarData,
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

const NON_SUSPENDED_FLAG = 0;
const SUSPENDED_FLAG = 1;
const DEFAULT_MYSQL_HOST = '127.0.0.1';
const WATERMARK_SEP = ':';
const SQL_GROUP_KEY_SEP = '|';

export interface PanelMysqlQueryOptions {
  readonly sql: string;
  readonly values: readonly unknown[];
  readonly rowsAsArray: true;
}

export interface PanelMysqlQueryExecutor {
  queryRows(
    options: PanelMysqlQueryOptions,
  ): Promise<readonly (readonly unknown[])[]>;
  close?(): Promise<void>;
}

export interface MysqlPoolConnectionLike {
  query(options: string | PanelMysqlQueryOptions): Promise<[unknown, unknown]>;
  release(): void;
}

export interface MysqlPoolLike {
  getConnection(): Promise<MysqlPoolConnectionLike>;
  end(): Promise<void>;
}

export interface MySqlPanelConnectionConfig {
  readonly host?: string;
  readonly port?: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
  readonly connectionLimit?: number;
}

export type MySqlPanelAdapterOptions =
  | {
      readonly executor: PanelMysqlQueryExecutor;
      readonly cache?: PanelFeatureCache;
      readonly identityMap?: SecurityIdentityMap;
    }
  | {
      readonly pool: MysqlPoolLike;
      readonly cache?: PanelFeatureCache;
      readonly identityMap?: SecurityIdentityMap;
    }
  | {
      readonly connection: MySqlPanelConnectionConfig;
      readonly cache?: PanelFeatureCache;
      readonly identityMap?: SecurityIdentityMap;
    };

interface MatchedSecurity {
  readonly securityId: number;
  readonly secIdx: number;
  readonly requestedCode: string;
  readonly canonicalCode: string;
  readonly dbMeta?: PanelSecurityMetadata;
}

interface IntradayPredicateItem {
  readonly securityId: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly endExclusive: boolean;
  readonly sourceFilter?: StrategyHistorySource;
}

/**
 * Appends items sequentially to avoid V8 call-stack overflow from `push(...largeArray)`.
 */
function appendAll<T>(target: T[], items: readonly T[]): void {
  for (const item of items) {
    target.push(item);
  }
}

/**
 * Generates an explicit `?, ?, ...` SQL IN placeholder list.
 */
export function buildInPlaceholders(count: number): string {
  if (!Number.isSafeInteger(count) || count <= 0) {
    throw new RangeError(
      `buildInPlaceholders requires a positive integer count, got ${count}`,
    );
  }
  return Array.from(
    { length: count },
    () => PANEL_SQL_FRAGMENTS.PLACEHOLDER,
  ).join(PANEL_SQL_FRAGMENTS.PLACEHOLDER_SEP);
}

/**
 * Formats a JS Date into Asia/Shanghai wall-clock `YYYY-MM-DD HH:mm:ss` string.
 */
export function formatShanghaiWallClock(date: Date): string {
  if (!isValidDate(date)) {
    throw new TypeError('formatShanghaiWallClock requires a valid Date');
  }
  return formatInTimeZone(
    date,
    ASIA_SHANGHAI_TIMEZONE,
    PANEL_MYSQL_DEFAULTS.WALL_CLOCK_FORMAT,
  );
}

/**
 * Wraps a `mysql2` pool so every physical connection initializes `SET time_zone = '+08:00'`
 * once (tracked via WeakSet) and executes queries with `{ rowsAsArray: true }`.
 */
export function createMysqlPoolExecutor(
  pool: MysqlPoolLike,
): PanelMysqlQueryExecutor {
  const initializedConnections = new WeakSet<object>();

  return {
    async queryRows(
      options: PanelMysqlQueryOptions,
    ): Promise<readonly (readonly unknown[])[]> {
      const connection = await pool.getConnection();
      try {
        if (!initializedConnections.has(connection)) {
          await connection.query(PANEL_MYSQL_DEFAULTS.SQL_SET_TIME_ZONE);
          initializedConnections.add(connection);
        }
        const [rows] = await connection.query({
          sql: options.sql,
          values: [...options.values],
          rowsAsArray: true,
        });
        return rows as readonly (readonly unknown[])[];
      } finally {
        connection.release();
      }
    },
    async close(): Promise<void> {
      await pool.end();
    },
  };
}

function createPoolFromConfig(
  config: MySqlPanelConnectionConfig,
): MysqlPoolLike {
  return mysql.createPool({
    host: config.host ?? DEFAULT_MYSQL_HOST,
    port: config.port ?? PANEL_MYSQL_DEFAULTS.DEFAULT_PORT,
    user: config.user,
    password: config.password,
    database: config.database,
    connectionLimit:
      config.connectionLimit ?? PANEL_MYSQL_DEFAULTS.DEFAULT_POOL_LIMIT,
    waitForConnections: true,
    timezone: PANEL_MYSQL_DEFAULTS.TIME_ZONE_OFFSET,
  }) as unknown as MysqlPoolLike;
}

function toSuspendInt(rawFlag: unknown): number {
  if (rawFlag === null || rawFlag === undefined) {
    return NON_SUSPENDED_FLAG;
  }
  const flag = resolveSuspendFlag(rawFlag as number | string);
  return flag ? SUSPENDED_FLAG : NON_SUSPENDED_FLAG;
}

function parsePriceInput(raw: unknown): number | string {
  if (typeof raw === 'number') {
    return raw;
  }
  return String(raw);
}

function parseQuantityInput(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  return String(raw);
}

export class MySqlPanelDataAdapter implements PanelDataPort {
  private readonly executor: PanelMysqlQueryExecutor;
  private readonly cache: PanelFeatureCache;
  private readonly identityMap: SecurityIdentityMap;

  constructor(options: MySqlPanelAdapterOptions) {
    if ('executor' in options) {
      this.executor = options.executor;
    } else if ('pool' in options) {
      this.executor = createMysqlPoolExecutor(options.pool);
    } else {
      this.executor = createMysqlPoolExecutor(
        createPoolFromConfig(options.connection),
      );
    }
    this.cache = options.cache ?? new PanelFeatureCache();
    this.identityMap = options.identityMap ?? new SecurityIdentityMap();
  }

  public getIdentityMap(): SecurityIdentityMap {
    return this.identityMap;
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

    const matched = await this.resolveMatchedSecurities(
      resolution.entries,
      resolution.canonicalCodes,
      true,
    );
    if (matched.length === 0) {
      return materializePanelFrame({
        raw: createEmptyRawColumnarData([]),
        features: query.features,
        tradableMask: query.tradableMask,
        securityMetaByCode: query.securityMetaByCode,
        dataWatermark: PANEL_CACHE_DEFAULTS.EMPTY_WATERMARK,
      });
    }

    const resolvedSecurityMetaByCode = this.mergeSecurityMetadata(
      matched,
      query.securityMetaByCode,
    );
    const matchedCodes = matched.map((m) => m.requestedCode);
    const startWall = formatShanghaiWallClock(query.startDate);
    const endWall = formatShanghaiWallClock(query.endDate);
    const watermarkSources = this.collectWatermarkSources(
      matched,
      sourceSelection,
      period,
      query.startDate.getTime(),
      query.endDate.getTime(),
    );

    let cacheKey: string | null = null;
    let dataWatermark: string | null = null;

    if (query.cache?.enabled) {
      dataWatermark =
        watermarkSources.length === 0
          ? PANEL_CACHE_DEFAULTS.EMPTY_WATERMARK
          : await this.probeDataWatermark(
              matched.map((m) => m.securityId),
              watermarkSources,
              period,
              startWall,
              endWall,
            );
      cacheKey = computePanelCacheKey({
        adapterKind: PANEL_CACHE_DEFAULTS.ADAPTER_MYSQL,
        securityCodes: matchedCodes,
        period,
        startMs: query.startDate.getTime(),
        endMs: query.endDate.getTime(),
        sourceSelection,
        features: query.features ?? [],
        tradableMask: query.tradableMask,
        securityMetaByCode: resolvedSecurityMetaByCode,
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

    const { raw, watermark: resolvedRowWatermark } =
      await this.fetchDailyRawColumnar(
        matched,
        matchedCodes,
        period,
        query.startDate.getTime(),
        query.endDate.getTime(),
        startWall,
        endWall,
        sourceSelection,
      );

    const resolvedWatermark = dataWatermark ?? resolvedRowWatermark;
    const frame = materializePanelFrame({
      raw,
      features: query.features,
      tradableMask: query.tradableMask,
      securityMetaByCode: resolvedSecurityMetaByCode,
      cacheHit: false,
      cacheKey,
      dataWatermark: resolvedWatermark,
    });

    if (query.cache?.enabled && cacheKey !== null) {
      this.cache.set({
        cacheKey,
        dataWatermark: resolvedWatermark,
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
    const matched = await this.resolveMatchedSecurities(
      resolution.entries,
      resolution.canonicalCodes,
      false,
    );
    if (matched.length === 0) {
      return new Map();
    }

    const matchedById = new Map<number, MatchedSecurity>();
    for (const sec of matched) {
      matchedById.set(sec.securityId, sec);
    }

    const rawRows =
      sourceSelection.kind === PANEL_SOURCE_KINDS.POLICY
        ? await this.fetchIntradayPolicyRows(
            matched,
            intervalsByCanonical,
            period,
            sourceSelection.policy,
          )
        : await this.fetchIntradaySourceRows(
            matched,
            intervalsByCanonical,
            period,
            sourceSelection.kind === PANEL_SOURCE_KINDS.PROVIDER
              ? [sourceSelection.source]
              : sourceSelection.sources,
            sourceSelection.kind === PANEL_SOURCE_KINDS.PRIORITY,
          );

    const barsByCode = new Map<string, StrategyBar[]>();
    const seenKeys = new Set<string>();

    for (const row of rawRows) {
      const securityId = Number(row[0]);
      const source = String(row[1]) as StrategyMarketSource;
      const tsMs = Number(row[2]);
      const sec = matchedById.get(securityId);
      if (!sec) {
        continue;
      }
      const securityCode = this.identityMap.requireCode(securityId);

      const dedupKey = `${securityId}${WATERMARK_SEP}${tsMs}`;
      if (seenKeys.has(dedupKey)) {
        continue;
      }
      seenKeys.add(dedupKey);

      const suspendFlag = resolveSuspendFlag(
        row[9] as number | string | null | undefined,
      );
      const bar = createCanonicalStrategyBar({
        securityId,
        securityCode,
        source,
        period,
        timestamp: new Date(tsMs),
        open: parsePriceInput(row[3]),
        high: parsePriceInput(row[4]),
        low: parsePriceInput(row[5]),
        close: parsePriceInput(row[6]),
        volume: parseQuantityInput(row[7]),
        amount: parseQuantityInput(row[8]),
        type: PANEL_MYSQL_DEFAULTS.COMPLETE_BAR_TYPE,
        ...(suspendFlag !== undefined ? { isSuspended: suspendFlag } : {}),
      });

      let list = barsByCode.get(securityCode);
      if (!list) {
        list = [];
        barsByCode.set(securityCode, list);
      }
      list.push(bar);
    }

    for (const list of barsByCode.values()) {
      list.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
    }

    return barsByCode;
  }

  async close(): Promise<void> {
    if (this.executor.close) {
      await this.executor.close();
    }
  }

  private parseDbSecurityMeta(
    rawListDate: unknown,
    rawTrackGroup: unknown,
    rawAssetClass: unknown,
    rawThemeGroup: unknown,
  ): PanelSecurityMetadata | undefined {
    const listDate =
      typeof rawListDate === 'string' && rawListDate.trim().length > 0
        ? rawListDate.trim()
        : undefined;
    const trackGroup =
      typeof rawTrackGroup === 'string' && rawTrackGroup.trim().length > 0
        ? rawTrackGroup.trim()
        : undefined;
    let assetClass: PanelAssetClass | undefined;
    if (typeof rawAssetClass === 'string') {
      const trimmed = rawAssetClass.trim();
      if (trimmed.length > 0) {
        if (!PANEL_ASSET_CLASS_SET.has(trimmed)) {
          throw new TypeError(`Unknown etf_metadata.asset_class "${trimmed}"`);
        }
        assetClass = trimmed as PanelAssetClass;
      }
    }
    const themeGroup =
      typeof rawThemeGroup === 'string' && rawThemeGroup.trim().length > 0
        ? rawThemeGroup.trim()
        : undefined;

    if (
      listDate === undefined &&
      trackGroup === undefined &&
      assetClass === undefined &&
      themeGroup === undefined
    ) {
      return undefined;
    }

    return {
      ...(listDate !== undefined ? { listDate } : {}),
      ...(trackGroup !== undefined ? { trackGroup } : {}),
      ...(assetClass !== undefined ? { assetClass } : {}),
      ...(themeGroup !== undefined ? { themeGroup } : {}),
    };
  }

  private mergeSecurityMetadata(
    matched: readonly MatchedSecurity[],
    callerMeta?: ReadonlyMap<string, PanelSecurityMetadata>,
  ): ReadonlyMap<string, PanelSecurityMetadata> | undefined {
    const merged = new Map<string, PanelSecurityMetadata>();

    for (const sec of matched) {
      const db = sec.dbMeta;
      const caller = callerMeta?.get(sec.requestedCode);
      const listDate = caller?.listDate ?? db?.listDate;
      const trackGroup = caller?.trackGroup ?? db?.trackGroup;
      const assetClass = caller?.assetClass ?? db?.assetClass;
      const themeGroup = caller?.themeGroup ?? db?.themeGroup;

      if (
        listDate !== undefined ||
        trackGroup !== undefined ||
        assetClass !== undefined ||
        themeGroup !== undefined
      ) {
        merged.set(sec.requestedCode, {
          ...(listDate !== undefined ? { listDate } : {}),
          ...(trackGroup !== undefined ? { trackGroup } : {}),
          ...(assetClass !== undefined ? { assetClass } : {}),
          ...(themeGroup !== undefined ? { themeGroup } : {}),
        });
      }
    }

    if (callerMeta) {
      for (const [code, meta] of callerMeta.entries()) {
        if (!merged.has(code)) {
          merged.set(code, meta);
        }
      }
    }

    return merged.size > 0 ? merged : undefined;
  }

  private async resolveMatchedSecurities(
    entries: readonly { requestedCode: string; canonicalCode: string }[],
    canonicalCodes: readonly string[],
    includeMetadata: boolean,
  ): Promise<MatchedSecurity[]> {
    const selectPrefix = includeMetadata
      ? PANEL_SQL_FRAGMENTS.SELECT_SECURITIES_WITH_META_PREFIX
      : PANEL_SQL_FRAGMENTS.SELECT_SECURITIES_PREFIX;
    const sql = `${selectPrefix}${buildInPlaceholders(canonicalCodes.length)}${PANEL_SQL_FRAGMENTS.SELECT_SECURITIES_SUFFIX}`;
    const rows = await this.executor.queryRows({
      sql,
      values: canonicalCodes,
      rowsAsArray: true,
    });

    const idByCanonical = new Map<string, number>();
    const dbMetaByCanonical = new Map<string, PanelSecurityMetadata>();
    for (const row of rows) {
      const [
        rawId,
        rawCode,
        rawListDate,
        rawTrackGroup,
        rawAssetClass,
        rawThemeGroup,
      ] = row;
      const canonicalCode = String(rawCode);
      idByCanonical.set(canonicalCode, Number(rawId));
      if (includeMetadata) {
        const parsedMeta = this.parseDbSecurityMeta(
          rawListDate,
          rawTrackGroup,
          rawAssetClass,
          rawThemeGroup,
        );
        if (parsedMeta) {
          dbMetaByCanonical.set(canonicalCode, parsedMeta);
        }
      }
    }

    const matched: MatchedSecurity[] = [];
    for (const entry of entries) {
      const securityId = idByCanonical.get(entry.canonicalCode);
      if (securityId !== undefined) {
        this.identityMap.register(securityId, entry.requestedCode);
        const dbMeta = dbMetaByCanonical.get(entry.canonicalCode);
        matched.push({
          securityId,
          secIdx: matched.length,
          requestedCode: entry.requestedCode,
          canonicalCode: entry.canonicalCode,
          ...(dbMeta ? { dbMeta } : {}),
        });
      }
    }
    return matched;
  }

  private collectWatermarkSources(
    matched: readonly MatchedSecurity[],
    sourceSelection: PanelSourceSelection,
    period: number,
    startMs: number,
    endMs: number,
  ): readonly StrategyHistorySource[] {
    if (sourceSelection.kind === PANEL_SOURCE_KINDS.PROVIDER) {
      return [sourceSelection.source];
    }
    if (sourceSelection.kind === PANEL_SOURCE_KINDS.PRIORITY) {
      return [...sourceSelection.sources];
    }
    const sources = new Set<StrategyHistorySource>();
    for (const sec of matched) {
      const clipped = clipPolicySegmentsForRange(
        sourceSelection.policy,
        sec.canonicalCode,
        period,
        startMs,
        endMs,
      );
      for (const seg of clipped) {
        sources.add(seg.source);
      }
    }
    return [...sources];
  }

  private async probeDataWatermark(
    securityIds: readonly number[],
    sources: readonly StrategyHistorySource[],
    period: number,
    startWall: string,
    endWall: string,
  ): Promise<string> {
    const sql = `${PANEL_SQL_FRAGMENTS.SELECT_WATERMARK_PREFIX}${buildInPlaceholders(securityIds.length)}${PANEL_SQL_FRAGMENTS.WATERMARK_SOURCE_IN_PREFIX}${buildInPlaceholders(sources.length)}${PANEL_SQL_FRAGMENTS.WATERMARK_BOUNDS_SUFFIX}`;
    const rows = await this.executor.queryRows({
      sql,
      values: [...securityIds, ...sources, period, startWall, endWall],
      rowsAsArray: true,
    });
    const row = rows[0];
    if (!row) {
      return PANEL_CACHE_DEFAULTS.EMPTY_WATERMARK;
    }
    return `${Number(row[0])}${WATERMARK_SEP}${Number(row[1])}${WATERMARK_SEP}${Number(row[2])}${WATERMARK_SEP}${Number(row[3])}`;
  }

  private packSingleQueryRowsDirect(
    rawRows: readonly (readonly unknown[])[],
    matched: readonly MatchedSecurity[],
    matchedById: ReadonlyMap<number, MatchedSecurity>,
    matchedCodes: readonly string[],
  ): {
    readonly raw: PanelRawColumnarData;
    readonly watermark: string;
  } | null {
    const securityCount = matched.length;
    const countsBySec = new Int32Array(securityCount);
    const seenSecEnded = new Uint8Array(securityCount);
    let totalRows = 0;
    let minTs = Infinity;
    let maxTs = -Infinity;
    let lastSecId: number = PANEL_MYSQL_DEFAULTS.DEDUP_UNSET_SENTINEL;
    let lastSecIdx: number = PANEL_MYSQL_DEFAULTS.DEDUP_UNSET_SENTINEL;
    let lastTsMs: number = PANEL_MYSQL_DEFAULTS.DEDUP_UNSET_SENTINEL;

    for (let i = 0; i < rawRows.length; i += 1) {
      const row = rawRows[i];
      const securityId = Number(row[PANEL_MYSQL_DAILY_ROW_COLS.SECURITY_ID]);
      const tsMs = Number(row[PANEL_MYSQL_DAILY_ROW_COLS.TIMESTAMP_MS]);
      const sec = matchedById.get(securityId);
      if (!sec) {
        continue;
      }
      if (securityId === lastSecId) {
        if (tsMs === lastTsMs) {
          continue;
        }
        if (tsMs < lastTsMs) {
          return null;
        }
      } else {
        if (seenSecEnded[sec.secIdx] === 1) {
          return null;
        }
        if (lastSecIdx !== PANEL_MYSQL_DEFAULTS.DEDUP_UNSET_SENTINEL) {
          seenSecEnded[lastSecIdx] = 1;
        }
        lastSecId = securityId;
        lastSecIdx = sec.secIdx;
      }
      lastTsMs = tsMs;
      countsBySec[sec.secIdx] += 1;
      totalRows += 1;
      if (tsMs < minTs) minTs = tsMs;
      if (tsMs > maxTs) maxTs = tsMs;
    }

    if (totalRows === 0) {
      return {
        raw: createEmptyRawColumnarData(matchedCodes),
        watermark: resolveSourceWatermark([]),
      };
    }

    const writePosBySec = new Int32Array(securityCount);
    let cursor = 0;
    for (let s = 0; s < securityCount; s += 1) {
      writePosBySec[s] = cursor;
      cursor += countsBySec[s];
    }

    const timestampMs = new BigInt64Array(totalRows);
    const securityCode = new Array<string>(totalRows);
    const secIdx = new Int32Array(totalRows);
    const open = new Float64Array(totalRows);
    const high = new Float64Array(totalRows);
    const low = new Float64Array(totalRows);
    const close = new Float64Array(totalRows);
    const volume = new Float64Array(totalRows);
    const amount = new Float64Array(totalRows);
    const adjFactor = new Float64Array(totalRows);
    adjFactor.fill(PANEL_MYSQL_DEFAULTS.IDENTITY_ADJ_FACTOR);
    const isSuspended = new Uint8Array(totalRows);

    lastSecId = PANEL_MYSQL_DEFAULTS.DEDUP_UNSET_SENTINEL;
    lastTsMs = PANEL_MYSQL_DEFAULTS.DEDUP_UNSET_SENTINEL;

    for (let i = 0; i < rawRows.length; i += 1) {
      const row = rawRows[i];
      const securityId = Number(row[PANEL_MYSQL_DAILY_ROW_COLS.SECURITY_ID]);
      const tsMs = Number(row[PANEL_MYSQL_DAILY_ROW_COLS.TIMESTAMP_MS]);
      const sec = matchedById.get(securityId);
      if (!sec) {
        continue;
      }
      if (securityId === lastSecId && tsMs === lastTsMs) {
        continue;
      }
      lastSecId = securityId;
      lastTsMs = tsMs;

      const pos = writePosBySec[sec.secIdx];
      writePosBySec[sec.secIdx] = pos + 1;

      timestampMs[pos] = BigInt(tsMs);
      securityCode[pos] = sec.requestedCode;
      secIdx[pos] = sec.secIdx;
      open[pos] = Number(row[PANEL_MYSQL_DAILY_ROW_COLS.OPEN]);
      high[pos] = Number(row[PANEL_MYSQL_DAILY_ROW_COLS.HIGH]);
      low[pos] = Number(row[PANEL_MYSQL_DAILY_ROW_COLS.LOW]);
      close[pos] = Number(row[PANEL_MYSQL_DAILY_ROW_COLS.CLOSE]);
      volume[pos] = Number(row[PANEL_MYSQL_DAILY_ROW_COLS.VOLUME]);
      amount[pos] = Number(row[PANEL_MYSQL_DAILY_ROW_COLS.AMOUNT]);
      isSuspended[pos] = toSuspendInt(
        row[PANEL_MYSQL_DAILY_ROW_COLS.SUSPEND_FLAG],
      );
    }

    return {
      raw: {
        rowCount: totalRows,
        securityCodes: [...matchedCodes],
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
      },
      watermark: `${totalRows}${WATERMARK_SEP}${minTs}${WATERMARK_SEP}${maxTs}${WATERMARK_SEP}${PANEL_MYSQL_DEFAULTS.IDENTITY_ADJ_FACTOR}`,
    };
  }

  private packRowsWithLegacySort(
    rawRows: readonly (readonly unknown[])[],
    matchedById: ReadonlyMap<number, MatchedSecurity>,
    matchedCodes: readonly string[],
  ): {
    readonly raw: PanelRawColumnarData;
    readonly watermark: string;
  } {
    const deduped: NormalizedDailyRowInput[] = [];
    const seen = new Set<string>();
    for (const row of rawRows) {
      const securityId = Number(row[PANEL_MYSQL_DAILY_ROW_COLS.SECURITY_ID]);
      const tsMs = Number(row[PANEL_MYSQL_DAILY_ROW_COLS.TIMESTAMP_MS]);
      const sec = matchedById.get(securityId);
      if (!sec) {
        continue;
      }
      const key = `${securityId}${WATERMARK_SEP}${tsMs}`;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);

      deduped.push({
        secIdx: sec.secIdx,
        requestedCode: sec.requestedCode,
        timestampMs: tsMs,
        open: Number(row[PANEL_MYSQL_DAILY_ROW_COLS.OPEN]),
        high: Number(row[PANEL_MYSQL_DAILY_ROW_COLS.HIGH]),
        low: Number(row[PANEL_MYSQL_DAILY_ROW_COLS.LOW]),
        close: Number(row[PANEL_MYSQL_DAILY_ROW_COLS.CLOSE]),
        volume: Number(row[PANEL_MYSQL_DAILY_ROW_COLS.VOLUME]),
        amount: Number(row[PANEL_MYSQL_DAILY_ROW_COLS.AMOUNT]),
        adjFactor: PANEL_MYSQL_DEFAULTS.IDENTITY_ADJ_FACTOR,
        isSuspended: toSuspendInt(row[PANEL_MYSQL_DAILY_ROW_COLS.SUSPEND_FLAG]),
      });
    }

    return {
      raw: buildRawColumnarData(matchedCodes, deduped),
      watermark: resolveSourceWatermark(deduped),
    };
  }

  private async fetchDailyRawColumnar(
    matched: readonly MatchedSecurity[],
    matchedCodes: readonly string[],
    period: number,
    startMs: number,
    endMs: number,
    startWall: string,
    endWall: string,
    sourceSelection: PanelSourceSelection,
  ): Promise<{
    readonly raw: PanelRawColumnarData;
    readonly watermark: string;
  }> {
    const matchedById = new Map<number, MatchedSecurity>();
    const securityIds: number[] = [];
    for (const sec of matched) {
      matchedById.set(sec.securityId, sec);
      securityIds.push(sec.securityId);
    }

    if (sourceSelection.kind === PANEL_SOURCE_KINDS.PROVIDER) {
      const sql = `${PANEL_SQL_FRAGMENTS.SELECT_DAILY_PREFIX}${buildInPlaceholders(securityIds.length)}${PANEL_SQL_FRAGMENTS.DAILY_PROVIDER_SUFFIX}`;
      const rows = await this.executor.queryRows({
        sql,
        values: [
          ...securityIds,
          sourceSelection.source,
          period,
          startWall,
          endWall,
        ],
        rowsAsArray: true,
      });
      return (
        this.packSingleQueryRowsDirect(
          rows,
          matched,
          matchedById,
          matchedCodes,
        ) ?? this.packRowsWithLegacySort(rows, matchedById, matchedCodes)
      );
    }

    if (sourceSelection.kind === PANEL_SOURCE_KINDS.PRIORITY) {
      const sources = sourceSelection.sources;
      const sql = `${PANEL_SQL_FRAGMENTS.SELECT_DAILY_PREFIX}${buildInPlaceholders(securityIds.length)}${PANEL_SQL_FRAGMENTS.DAILY_PRIORITY_MID}${buildInPlaceholders(sources.length)}${PANEL_SQL_FRAGMENTS.DAILY_PRIORITY_ORDER_MID}${buildInPlaceholders(sources.length)}${PANEL_SQL_FRAGMENTS.ORDER_FIELD_SUFFIX}`;
      const rows = await this.executor.queryRows({
        sql,
        values: [
          ...securityIds,
          ...sources,
          period,
          startWall,
          endWall,
          ...sources,
        ],
        rowsAsArray: true,
      });
      return (
        this.packSingleQueryRowsDirect(
          rows,
          matched,
          matchedById,
          matchedCodes,
        ) ?? this.packRowsWithLegacySort(rows, matchedById, matchedCodes)
      );
    }

    const rawRows: (readonly unknown[])[] = [];
    const groups = new Map<
      string,
      {
        readonly source: StrategyHistorySource;
        readonly lowerWall: string;
        readonly upperOp: string;
        readonly upperWall: string;
        readonly securityIds: number[];
      }
    >();
    for (const sec of matched) {
      const segments = clipPolicySegmentsForRange(
        sourceSelection.policy,
        sec.canonicalCode,
        period,
        startMs,
        endMs,
      );
      for (const seg of segments) {
        const lowerWall = formatShanghaiWallClock(new Date(seg.startMs));
        const upperWall = formatShanghaiWallClock(new Date(seg.endMs));
        const upperOp = seg.endExclusive
          ? PANEL_SQL_FRAGMENTS.UPPER_EXCLUSIVE_OP
          : PANEL_SQL_FRAGMENTS.UPPER_INCLUSIVE_OP;
        const groupKey = `${seg.source}${SQL_GROUP_KEY_SEP}${lowerWall}${SQL_GROUP_KEY_SEP}${upperOp}${SQL_GROUP_KEY_SEP}${upperWall}`;
        let group = groups.get(groupKey);
        if (!group) {
          group = {
            source: seg.source,
            lowerWall,
            upperOp,
            upperWall,
            securityIds: [],
          };
          groups.set(groupKey, group);
        }
        group.securityIds.push(sec.securityId);
      }
    }

    for (const group of groups.values()) {
      const sql = `${PANEL_SQL_FRAGMENTS.SELECT_DAILY_PREFIX}${buildInPlaceholders(group.securityIds.length)}${PANEL_SQL_FRAGMENTS.DAILY_POLICY_MID}${group.upperOp}${PANEL_SQL_FRAGMENTS.DAILY_POLICY_END}`;
      const rows = await this.executor.queryRows({
        sql,
        values: [
          ...group.securityIds,
          group.source,
          period,
          group.lowerWall,
          group.upperWall,
        ],
        rowsAsArray: true,
      });
      appendAll(rawRows, rows);
    }

    return this.packRowsWithLegacySort(rawRows, matchedById, matchedCodes);
  }

  private async fetchIntradaySourceRows(
    matched: readonly MatchedSecurity[],
    intervalsByCanonical: ReadonlyMap<
      string,
      readonly { readonly startMs: number; readonly endMs: number }[]
    >,
    period: number,
    sources: readonly StrategyHistorySource[],
    isPriority: boolean,
  ): Promise<(readonly unknown[])[]> {
    const predicates: IntradayPredicateItem[] = [];
    for (const sec of matched) {
      const intervals = intervalsByCanonical.get(sec.canonicalCode) ?? [];
      for (const interval of intervals) {
        predicates.push({
          securityId: sec.securityId,
          startMs: interval.startMs,
          endMs: interval.endMs,
          endExclusive: false,
        });
      }
    }

    const rows: (readonly unknown[])[] = [];
    const batchSize = PANEL_MYSQL_DEFAULTS.HOLDING_BATCH_SIZE;
    for (let i = 0; i < predicates.length; i += batchSize) {
      const batch = predicates.slice(i, i + batchSize);
      const disjunction = batch
        .map(() => PANEL_SQL_FRAGMENTS.INTRADAY_SINGLE_RANGE)
        .join(PANEL_SQL_FRAGMENTS.DISJUNCTION_SEP);
      const values: unknown[] = [period, ...sources];
      for (const item of batch) {
        values.push(
          item.securityId,
          formatShanghaiWallClock(new Date(item.startMs)),
          formatShanghaiWallClock(new Date(item.endMs)),
        );
      }
      let sql = `${PANEL_SQL_FRAGMENTS.SELECT_INTRADAY_PREFIX}${buildInPlaceholders(sources.length)}${PANEL_SQL_FRAGMENTS.INTRADAY_PREDICATES_PREFIX}${disjunction}`;
      if (isPriority) {
        sql += `${PANEL_SQL_FRAGMENTS.INTRADAY_PRIORITY_ORDER_PREFIX}${buildInPlaceholders(sources.length)}${PANEL_SQL_FRAGMENTS.ORDER_FIELD_SUFFIX}`;
        appendAll(values, sources);
      } else {
        sql += PANEL_SQL_FRAGMENTS.INTRADAY_ORDER_ASC;
      }

      const batchRows = await this.executor.queryRows({
        sql,
        values,
        rowsAsArray: true,
      });
      appendAll(rows, batchRows);
    }

    return rows;
  }

  private async fetchIntradayPolicyRows(
    matched: readonly MatchedSecurity[],
    intervalsByCanonical: ReadonlyMap<
      string,
      readonly { readonly startMs: number; readonly endMs: number }[]
    >,
    period: number,
    policy: Extract<PanelSourceSelection, { kind: 'policy' }>['policy'],
  ): Promise<(readonly unknown[])[]> {
    const bySource = new Map<StrategyHistorySource, IntradayPredicateItem[]>();

    for (const sec of matched) {
      const intervals = intervalsByCanonical.get(sec.canonicalCode) ?? [];
      for (const interval of intervals) {
        const clipped = clipPolicySegmentsForRange(
          policy,
          sec.canonicalCode,
          period,
          interval.startMs,
          interval.endMs,
        );
        for (const seg of clipped) {
          let list = bySource.get(seg.source);
          if (!list) {
            list = [];
            bySource.set(seg.source, list);
          }
          list.push({
            securityId: sec.securityId,
            startMs: seg.startMs,
            endMs: seg.endExclusive
              ? seg.endMs - PANEL_MYSQL_DEFAULTS.ONE_MILLISECOND
              : seg.endMs,
            endExclusive: seg.endExclusive,
            sourceFilter: seg.source,
          });
        }
      }
    }

    const rows: (readonly unknown[])[] = [];
    const batchSize = PANEL_MYSQL_DEFAULTS.HOLDING_BATCH_SIZE;
    for (const [source, predicates] of bySource.entries()) {
      for (let i = 0; i < predicates.length; i += batchSize) {
        const batch = predicates.slice(i, i + batchSize);
        const disjunction = batch
          .map(() => PANEL_SQL_FRAGMENTS.INTRADAY_SINGLE_RANGE)
          .join(PANEL_SQL_FRAGMENTS.DISJUNCTION_SEP);
        const values: unknown[] = [period, source];
        for (const item of batch) {
          values.push(
            item.securityId,
            formatShanghaiWallClock(new Date(item.startMs)),
            formatShanghaiWallClock(new Date(item.endMs)),
          );
        }
        const sql = `${PANEL_SQL_FRAGMENTS.SELECT_INTRADAY_PREFIX}${PANEL_SQL_FRAGMENTS.PLACEHOLDER}${PANEL_SQL_FRAGMENTS.INTRADAY_PREDICATES_PREFIX}${disjunction}${PANEL_SQL_FRAGMENTS.INTRADAY_ORDER_ASC}`;
        const batchRows = await this.executor.queryRows({
          sql,
          values,
          rowsAsArray: true,
        });
        appendAll(rows, batchRows);
      }
    }

    return rows;
  }
}
