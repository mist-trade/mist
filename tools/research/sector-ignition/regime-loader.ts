import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PERIOD_MINUTES } from '@app/constants';
import type { PanelDataPort } from '@app/market-data/panel';
import { formatShanghaiDateString } from '@app/timezone';
import {
  ExternalFactorPluginLoader,
  type FactorContext,
  type FactorPlugin,
} from '../../../libs/strategy/src/factor';
import {
  BINARY_MARKET_REGIMES,
  RAW_MARKET_REGIME_LABELS,
  REGIME_CACHE_SCHEMA_VERSION,
  REGIME_DEFAULT_CACHE_SUBDIR,
  REGIME_DEFAULT_PROXY_CODE,
  REGIME_DEFAULT_START_DATE,
  REGIME_LOAD_STATUSES,
  REGIME_MAX_WINDOW_BARS,
  REGIME_PLUGIN_ID,
  type BinaryMarketRegime,
  type DailyMarketRegimeEntry,
  type MarketRegimeByDate,
  type MarketRegimeLoadMeta,
  type RawMarketRegimeLabel,
} from '../../../libs/strategy/src/research/sector-ignition';

const HASH_ALGO_SHA256 = 'sha256';
const UTF8_ENCODING = 'utf8';
const SERIES_PREFIX = 'series.';
const DOT_SEP = '.';
const REGIME_MODE_DUAL_SPEED = 'dual_speed';
const SCHMITT_BULL = 'BULL';
const SCHMITT_BEAR = 'BEAR';
const SOURCE_KIND_MYSQL = 'mysql';
const SOURCE_KIND_JSON = 'json';
const SOURCE_KIND_NONE = 'none';
const SHANGHAI_DAY_START_SUFFIX = 'T00:00:00+08:00';
const SHANGHAI_DAY_END_SUFFIX = 'T23:59:59+08:00';
const WATERMARK_PREFIX_LEN = 16;
const CACHE_FILE_PREFIX = 'regime-';
const CACHE_FILE_EXT = '.json';
const TMP_FILE_PREFIX = '.tmp-';
const SANITIZE_REGEX = /[^A-Za-z0-9._-]/g;
const SANITIZE_REPLACEMENT = '_';
const DEFAULT_PROXY_INDEX_SUFFIX = '.SH';
const INDEX_CODE_000001 = '000001';
const INDEX_CODE_000001_SH = '000001.SH';
const PROXY_SECURITY_ID = 0;
const NS_PER_MS = 1_000_000n;
const FLOATS_PER_BAR_WATERMARK = 5;
const FIELD_OFFSET_OPEN = 1;
const FIELD_OFFSET_HIGH = 2;
const FIELD_OFFSET_LOW = 3;
const FIELD_OFFSET_CLOSE = 4;

interface NormalizedProxyBar {
  readonly timestamp: Date;
  readonly timestampMs: number;
  readonly dayStr: string;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly amount: number | null;
}

interface RegimeCachePayload {
  readonly schemaVersion: string;
  readonly proxyCode: string;
  readonly pluginId: string;
  readonly pluginVersion: string;
  readonly watermark: string;
  readonly evalStartDate: string;
  readonly evalEndDate: string;
  readonly loadedBarsCount: number;
  readonly rawEntriesByDate: Readonly<Record<string, DailyMarketRegimeEntry>>;
}

export interface LoadMarketRegimeOptions {
  readonly adapter: PanelDataPort;
  readonly tradingCalendar: readonly string[];
  readonly evalStartDate: string;
  readonly evalEndDate: string;
  readonly proxyCode?: string;
  readonly regimeJsonPath?: string;
  readonly noRegime?: boolean;
  readonly cacheEnabled?: boolean;
  readonly regimeCacheDir?: string;
}

export interface LoadMarketRegimeResult {
  readonly regimeByDate?: MarketRegimeByDate;
  readonly meta: MarketRegimeLoadMeta;
}

function normalizeRawRegimeLabel(raw: unknown): RawMarketRegimeLabel {
  if (
    raw === RAW_MARKET_REGIME_LABELS.BULL ||
    raw === RAW_MARKET_REGIME_LABELS.POST_BULL_OSCILLATION ||
    raw === RAW_MARKET_REGIME_LABELS.BEAR ||
    raw === RAW_MARKET_REGIME_LABELS.POST_BEAR_OSCILLATION ||
    raw === RAW_MARKET_REGIME_LABELS.NEUTRAL
  ) {
    return raw;
  }
  return RAW_MARKET_REGIME_LABELS.NEUTRAL;
}

function mapToBinaryRegime(
  rawRegime: RawMarketRegimeLabel,
  schmittState: 'BULL' | 'BEAR',
): BinaryMarketRegime {
  if (
    rawRegime === RAW_MARKET_REGIME_LABELS.BULL ||
    rawRegime === RAW_MARKET_REGIME_LABELS.POST_BULL_OSCILLATION
  ) {
    return BINARY_MARKET_REGIMES.BULL;
  }
  if (
    rawRegime === RAW_MARKET_REGIME_LABELS.BEAR ||
    rawRegime === RAW_MARKET_REGIME_LABELS.POST_BEAR_OSCILLATION
  ) {
    return BINARY_MARKET_REGIMES.NON_BULL;
  }
  return schmittState === BINARY_MARKET_REGIMES.BULL
    ? BINARY_MARKET_REGIMES.BULL
    : BINARY_MARKET_REGIMES.NON_BULL;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string') {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function toTimestampMs(record: Record<string, unknown>): number | null {
  const tsMs = toFiniteNumber(record.timestampMs);
  if (tsMs !== null) {
    return tsMs;
  }
  const rawTs = record.timestamp ?? record.time;
  if (typeof rawTs === 'number' && Number.isFinite(rawTs)) {
    return rawTs;
  }
  if (typeof rawTs === 'string') {
    const parsed = Date.parse(rawTs);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function extractJsonBarRecords(parsed: unknown): readonly unknown[] {
  if (Array.isArray(parsed)) {
    return parsed;
  }
  if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.bars)) {
      return obj.bars;
    }
    if (Array.isArray(obj.data)) {
      return obj.data;
    }
  }
  throw new TypeError(
    'Invalid --regime-json payload: expected JSON array or { bars } / { data } array',
  );
}

function resolveJsonProxyCode(
  records: readonly unknown[],
  explicitProxyCode: string | undefined,
  jsonPath: string,
): string {
  if (explicitProxyCode !== undefined && explicitProxyCode.trim().length > 0) {
    return explicitProxyCode.trim();
  }
  for (const item of records) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const rawSym =
      typeof obj.securityCode === 'string'
        ? obj.securityCode.trim()
        : typeof obj.symbol === 'string'
          ? obj.symbol.trim()
          : '';
    if (rawSym.length > 0) {
      if (rawSym === INDEX_CODE_000001) {
        return INDEX_CODE_000001_SH;
      }
      return rawSym.includes(DOT_SEP)
        ? rawSym
        : `${rawSym}${DEFAULT_PROXY_INDEX_SUFFIX}`;
    }
  }
  return path.basename(jsonPath, CACHE_FILE_EXT);
}

function loadBarsFromJsonFile(
  jsonPath: string,
  evalEndDate: string,
  explicitProxyCode?: string,
): {
  readonly proxyCode: string;
  readonly bars: readonly NormalizedProxyBar[];
} {
  const rawContent = fs.readFileSync(jsonPath, UTF8_ENCODING);
  const parsed = JSON.parse(rawContent) as unknown;
  const records = extractJsonBarRecords(parsed);
  const proxyCode = resolveJsonProxyCode(records, explicitProxyCode, jsonPath);

  const byTs = new Map<number, NormalizedProxyBar>();
  for (const item of records) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const tsMs = toTimestampMs(rec);
    const open = toFiniteNumber(rec.open);
    const high = toFiniteNumber(rec.high);
    const low = toFiniteNumber(rec.low);
    const close = toFiniteNumber(rec.close);
    if (
      tsMs === null ||
      open === null ||
      high === null ||
      low === null ||
      close === null ||
      open <= 0 ||
      high <= 0 ||
      low <= 0 ||
      close <= 0
    ) {
      continue;
    }
    const dayStr = formatShanghaiDateString(tsMs);
    if (dayStr > evalEndDate) {
      continue;
    }
    const volume = toFiniteNumber(rec.volume) ?? 0;
    const amount = toFiniteNumber(rec.amount);
    byTs.set(tsMs, {
      timestamp: new Date(tsMs),
      timestampMs: tsMs,
      dayStr,
      open,
      high,
      low,
      close,
      volume,
      amount,
    });
  }

  const bars = Array.from(byTs.values()).sort(
    (a, b) => a.timestampMs - b.timestampMs,
  );
  if (bars.length === 0) {
    throw new Error(`No valid proxy bars found in JSON file: ${jsonPath}`);
  }
  return { proxyCode, bars };
}

async function loadBarsFromAdapter(
  adapter: PanelDataPort,
  proxyCode: string,
  evalEndDate: string,
  cacheEnabled: boolean,
): Promise<readonly NormalizedProxyBar[]> {
  const frame = await adapter.loadDailyPanel({
    securityCodes: [proxyCode],
    startDate: new Date(
      `${REGIME_DEFAULT_START_DATE}${SHANGHAI_DAY_START_SUFFIX}`,
    ),
    endDate: new Date(`${evalEndDate}${SHANGHAI_DAY_END_SUFFIX}`),
    period: PERIOD_MINUTES['1d'],
    cache: { enabled: cacheEnabled },
  });

  if (frame.rowCount === 0) {
    return [];
  }

  const cols = frame.toTypedColumns({ includeAdjFactor: false });
  const bars: NormalizedProxyBar[] = [];
  for (let i = 0; i < cols.rowCount; i += 1) {
    const tsMs = cols.timestampMs[i];
    const open = cols.open[i];
    const high = cols.high[i];
    const low = cols.low[i];
    const close = cols.close[i];
    if (
      !Number.isFinite(tsMs) ||
      !Number.isFinite(open) ||
      !Number.isFinite(high) ||
      !Number.isFinite(low) ||
      !Number.isFinite(close) ||
      open <= 0 ||
      high <= 0 ||
      low <= 0 ||
      close <= 0
    ) {
      continue;
    }
    bars.push({
      timestamp: new Date(tsMs),
      timestampMs: tsMs,
      dayStr: formatShanghaiDateString(tsMs),
      open,
      high,
      low,
      close,
      volume: Number.isFinite(cols.volume[i]) ? cols.volume[i] : 0,
      amount: Number.isFinite(cols.amount[i]) ? cols.amount[i] : null,
    });
  }

  bars.sort((a, b) => a.timestampMs - b.timestampMs);
  return bars;
}

function buildFrozenPluginParams(
  proxyCode: string,
): Readonly<Record<string, unknown>> {
  return Object.freeze({
    mode: REGIME_MODE_DUAL_SPEED,
    macroIndexCode: proxyCode,
    useSelfSeries: false,
    enableOscillationSubtype: true,
  });
}

function computeBarsWatermark(params: {
  readonly proxyCode: string;
  readonly sourceKind: 'mysql' | 'json';
  readonly pluginVersion: string;
  readonly evalStartDate: string;
  readonly evalEndDate: string;
  readonly frozenParams: Readonly<Record<string, unknown>>;
  readonly bars: readonly NormalizedProxyBar[];
}): string {
  const hash = createHash(HASH_ALGO_SHA256);
  hash.update(
    JSON.stringify({
      schemaVersion: REGIME_CACHE_SCHEMA_VERSION,
      proxyCode: params.proxyCode,
      sourceKind: params.sourceKind,
      pluginVersion: params.pluginVersion,
      evalStartDate: params.evalStartDate,
      evalEndDate: params.evalEndDate,
      frozenParams: params.frozenParams,
    }),
  );
  const floatBuf = new Float64Array(
    params.bars.length * FLOATS_PER_BAR_WATERMARK,
  );
  for (let i = 0; i < params.bars.length; i += 1) {
    const b = params.bars[i];
    const base = i * FLOATS_PER_BAR_WATERMARK;
    floatBuf[base] = b.timestampMs;
    floatBuf[base + FIELD_OFFSET_OPEN] = b.open;
    floatBuf[base + FIELD_OFFSET_HIGH] = b.high;
    floatBuf[base + FIELD_OFFSET_LOW] = b.low;
    floatBuf[base + FIELD_OFFSET_CLOSE] = b.close;
  }
  hash.update(
    Buffer.from(floatBuf.buffer, floatBuf.byteOffset, floatBuf.byteLength),
  );
  return hash.digest('hex');
}

function tryReadRegimeCache(
  cacheFilePath: string,
  expectedWatermark: string,
  expectedProxyCode: string,
  expectedPluginVersion: string,
): Readonly<Record<string, DailyMarketRegimeEntry>> | null {
  if (!fs.existsSync(cacheFilePath)) {
    return null;
  }
  try {
    const raw = fs.readFileSync(cacheFilePath, UTF8_ENCODING);
    const parsed = JSON.parse(raw) as Partial<RegimeCachePayload>;
    if (
      parsed.schemaVersion !== REGIME_CACHE_SCHEMA_VERSION ||
      parsed.watermark !== expectedWatermark ||
      parsed.proxyCode !== expectedProxyCode ||
      parsed.pluginVersion !== expectedPluginVersion ||
      !parsed.rawEntriesByDate ||
      typeof parsed.rawEntriesByDate !== 'object'
    ) {
      return null;
    }
    return parsed.rawEntriesByDate;
  } catch {
    return null;
  }
}

function writeRegimeCacheAtomic(
  cacheDir: string,
  cacheFilePath: string,
  payload: RegimeCachePayload,
): void {
  fs.mkdirSync(cacheDir, { recursive: true });
  const tmpPath = `${cacheFilePath}${TMP_FILE_PREFIX}${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload), UTF8_ENCODING);
  fs.renameSync(tmpPath, cacheFilePath);
}

function isSortedAscending(days: readonly string[]): boolean {
  for (let i = 1; i < days.length; i += 1) {
    if (days[i] < days[i - 1]) {
      return false;
    }
  }
  return true;
}

function alignRegimeToCalendar(params: {
  readonly rawEntriesByDate: Readonly<Record<string, DailyMarketRegimeEntry>>;
  readonly tradingCalendar: readonly string[];
  readonly evalStartDate: string;
  readonly evalEndDate: string;
}): {
  readonly regimeByDate: MarketRegimeByDate;
  readonly evaluatedDaysCount: number;
  readonly bullDaysCount: number;
  readonly nonBullDaysCount: number;
  readonly carriedForwardDaysCount: number;
  readonly missingRegimeDaysCount: number;
} {
  const { rawEntriesByDate, tradingCalendar, evalStartDate, evalEndDate } =
    params;
  const calendarDays =
    tradingCalendar.length > 0
      ? isSortedAscending(tradingCalendar)
        ? tradingCalendar
        : [...tradingCalendar].sort()
      : Object.keys(rawEntriesByDate).sort();

  const aligned: Record<string, DailyMarketRegimeEntry> = {};
  let lastEntry: DailyMarketRegimeEntry | undefined;
  let evaluatedDaysCount = 0;
  let bullDaysCount = 0;
  let nonBullDaysCount = 0;
  let carriedForwardDaysCount = 0;
  let missingRegimeDaysCount = 0;

  for (const dayStr of calendarDays) {
    if (dayStr < evalStartDate || dayStr > evalEndDate) {
      continue;
    }
    evaluatedDaysCount += 1;
    const direct = rawEntriesByDate[dayStr];
    if (direct !== undefined) {
      lastEntry = direct;
      aligned[dayStr] = direct;
      if (direct.regime === BINARY_MARKET_REGIMES.BULL) {
        bullDaysCount += 1;
      } else {
        nonBullDaysCount += 1;
      }
      continue;
    }
    if (lastEntry !== undefined) {
      const carried: DailyMarketRegimeEntry = {
        ...lastEntry,
        carriedForward: true,
      };
      aligned[dayStr] = carried;
      carriedForwardDaysCount += 1;
      if (carried.regime === BINARY_MARKET_REGIMES.BULL) {
        bullDaysCount += 1;
      } else {
        nonBullDaysCount += 1;
      }
      continue;
    }
    missingRegimeDaysCount += 1;
  }

  return {
    regimeByDate: aligned,
    evaluatedDaysCount,
    bullDaysCount,
    nonBullDaysCount,
    carriedForwardDaysCount,
    missingRegimeDaysCount,
  };
}

async function evaluateBarsCausal(params: {
  readonly plugin: FactorPlugin;
  readonly proxyCode: string;
  readonly bars: readonly NormalizedProxyBar[];
  readonly evalStartDate: string;
  readonly evalEndDate: string;
  readonly frozenParams: Readonly<Record<string, unknown>>;
}): Promise<Record<string, DailyMarketRegimeEntry>> {
  const { plugin, proxyCode, bars, evalStartDate, evalEndDate, frozenParams } =
    params;
  const seriesKey = `${SERIES_PREFIX}${proxyCode}${DOT_SEP}${PERIOD_MINUTES['1d']}`;
  const rawEntriesByDate: Record<string, DailyMarketRegimeEntry> = {};
  const mutableParams: Record<string, unknown> = { ...frozenParams };

  for (let i = 0; i < bars.length; i += 1) {
    const bar = bars[i];
    if (bar.dayStr < evalStartDate || bar.dayStr > evalEndDate) {
      continue;
    }
    const prefixStart = Math.max(0, i + 1 - REGIME_MAX_WINDOW_BARS);
    const prefix = bars.slice(prefixStart, i + 1);
    const context: FactorContext = {
      securityId: PROXY_SECURITY_ID,
      securityCode: proxyCode,
      timestamp: bar.timestamp,
      period: PERIOD_MINUTES['1d'],
      attributes: new Map([[seriesKey, prefix]]),
    };
    const opinion = await plugin.evaluate(context, mutableParams);
    const evidence = opinion.evidence;
    const rawRegime = normalizeRawRegimeLabel(evidence?.regime);
    const schmittState =
      evidence?.schmittState === SCHMITT_BULL ? SCHMITT_BULL : SCHMITT_BEAR;
    const regime = mapToBinaryRegime(rawRegime, schmittState);
    rawEntriesByDate[bar.dayStr] = {
      regime,
      rawRegime,
      schmittState,
    };
  }

  return rawEntriesByDate;
}

function buildDegradedMeta(params: {
  readonly status: MarketRegimeLoadMeta['status'];
  readonly proxyCode: string;
  readonly sourceKind: MarketRegimeLoadMeta['sourceKind'];
  readonly loadStartMs: number;
  readonly note: string;
}): MarketRegimeLoadMeta {
  return {
    status: params.status,
    proxyCode: params.proxyCode,
    sourceKind: params.sourceKind,
    cacheHit: false,
    cacheLookupMs: 0,
    loadElapsedMs: Date.now() - params.loadStartMs,
    loadedBarsCount: 0,
    evaluatedDaysCount: 0,
    bullDaysCount: 0,
    nonBullDaysCount: 0,
    carriedForwardDaysCount: 0,
    missingRegimeDaysCount: 0,
    note: params.note,
  };
}

/**
 * 动态发现冻结宏观体制插件 `plugin.regime.shanghai-index`（零静态私有导入），
 * 逐日截断前缀 `[max(0, i+1-2500) .. i]` 因果求值并按水印磁盘缓存与 `T-1` 顺延对齐。
 */
export async function loadMarketRegimeByDate(
  options: LoadMarketRegimeOptions,
): Promise<LoadMarketRegimeResult> {
  const loadStartMs = Date.now();
  const explicitProxy = options.proxyCode?.trim();
  const initialProxyCode =
    explicitProxy && explicitProxy.length > 0
      ? explicitProxy
      : REGIME_DEFAULT_PROXY_CODE;

  if (options.noRegime) {
    return {
      meta: buildDegradedMeta({
        status: REGIME_LOAD_STATUSES.SKIPPED_BY_FLAG,
        proxyCode: initialProxyCode,
        sourceKind: SOURCE_KIND_NONE,
        loadStartMs,
        note: 'Skipped by --no-regime flag.',
      }),
    };
  }

  let plugin: FactorPlugin | undefined;
  try {
    const plugins = ExternalFactorPluginLoader.loadPlugins();
    plugin = plugins.find((p) => p.id === REGIME_PLUGIN_ID);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(`[sector-ignition] Regime plugin discovery failed: ${msg}`);
    return {
      meta: buildDegradedMeta({
        status: REGIME_LOAD_STATUSES.DEGRADED_PLUGIN_UNAVAILABLE,
        proxyCode: initialProxyCode,
        sourceKind: SOURCE_KIND_NONE,
        loadStartMs,
        note: `External plugin discovery error: ${msg}`,
      }),
    };
  }

  if (!plugin) {
    console.warn(
      `[sector-ignition] Regime plugin "${REGIME_PLUGIN_ID}" unavailable; degrading cleanly without Table 6.3.`,
    );
    return {
      meta: buildDegradedMeta({
        status: REGIME_LOAD_STATUSES.DEGRADED_PLUGIN_UNAVAILABLE,
        proxyCode: initialProxyCode,
        sourceKind: SOURCE_KIND_NONE,
        loadStartMs,
        note: `External plugin "${REGIME_PLUGIN_ID}" not discovered.`,
      }),
    };
  }

  const sourceKind = options.regimeJsonPath
    ? SOURCE_KIND_JSON
    : SOURCE_KIND_MYSQL;

  try {
    let proxyCode = initialProxyCode;
    let bars: readonly NormalizedProxyBar[];
    if (options.regimeJsonPath) {
      const loaded = loadBarsFromJsonFile(
        options.regimeJsonPath,
        options.evalEndDate,
        explicitProxy,
      );
      proxyCode = loaded.proxyCode;
      bars = loaded.bars;
    } else {
      bars = await loadBarsFromAdapter(
        options.adapter,
        proxyCode,
        options.evalEndDate,
        options.cacheEnabled === true,
      );
    }

    if (bars.length === 0) {
      console.warn(
        `[sector-ignition] Regime proxy "${proxyCode}" returned 0 bars; degrading cleanly without Table 6.3.`,
      );
      return {
        meta: buildDegradedMeta({
          status: REGIME_LOAD_STATUSES.DEGRADED_PROXY_MISSING,
          proxyCode,
          sourceKind,
          loadStartMs,
          note: `No daily bars loaded for proxy "${proxyCode}".`,
        }),
      };
    }

    const frozenParams = buildFrozenPluginParams(proxyCode);
    const cacheDir =
      options.regimeCacheDir ??
      path.join(os.tmpdir(), REGIME_DEFAULT_CACHE_SUBDIR);
    const cacheLookupStartNs = process.hrtime.bigint();
    const watermark = computeBarsWatermark({
      proxyCode,
      sourceKind,
      pluginVersion: plugin.version,
      evalStartDate: options.evalStartDate,
      evalEndDate: options.evalEndDate,
      frozenParams,
      bars,
    });

    const sanitizedProxy = proxyCode.replace(
      SANITIZE_REGEX,
      SANITIZE_REPLACEMENT,
    );
    const cacheFileName = `${CACHE_FILE_PREFIX}${sanitizedProxy}-${plugin.version}-${watermark.slice(0, WATERMARK_PREFIX_LEN)}${CACHE_FILE_EXT}`;
    const cacheFilePath = path.join(cacheDir, cacheFileName);

    const cachedRaw = tryReadRegimeCache(
      cacheFilePath,
      watermark,
      proxyCode,
      plugin.version,
    );

    if (cachedRaw !== null) {
      const aligned = alignRegimeToCalendar({
        rawEntriesByDate: cachedRaw,
        tradingCalendar: options.tradingCalendar,
        evalStartDate: options.evalStartDate,
        evalEndDate: options.evalEndDate,
      });
      const cacheLookupMs = Number(
        (process.hrtime.bigint() - cacheLookupStartNs) / NS_PER_MS,
      );
      return {
        regimeByDate: aligned.regimeByDate,
        meta: {
          status: REGIME_LOAD_STATUSES.LOADED_CACHE,
          proxyCode,
          sourceKind,
          pluginId: plugin.id,
          pluginVersion: plugin.version,
          watermark,
          cacheHit: true,
          cacheLookupMs,
          loadElapsedMs: Date.now() - loadStartMs,
          loadedBarsCount: bars.length,
          evaluatedDaysCount: aligned.evaluatedDaysCount,
          bullDaysCount: aligned.bullDaysCount,
          nonBullDaysCount: aligned.nonBullDaysCount,
          carriedForwardDaysCount: aligned.carriedForwardDaysCount,
          missingRegimeDaysCount: aligned.missingRegimeDaysCount,
        },
      };
    }

    const rawEntriesByDate = await evaluateBarsCausal({
      plugin,
      proxyCode,
      bars,
      evalStartDate: options.evalStartDate,
      evalEndDate: options.evalEndDate,
      frozenParams,
    });

    writeRegimeCacheAtomic(cacheDir, cacheFilePath, {
      schemaVersion: REGIME_CACHE_SCHEMA_VERSION,
      proxyCode,
      pluginId: plugin.id,
      pluginVersion: plugin.version,
      watermark,
      evalStartDate: options.evalStartDate,
      evalEndDate: options.evalEndDate,
      loadedBarsCount: bars.length,
      rawEntriesByDate,
    });

    const aligned = alignRegimeToCalendar({
      rawEntriesByDate,
      tradingCalendar: options.tradingCalendar,
      evalStartDate: options.evalStartDate,
      evalEndDate: options.evalEndDate,
    });
    const cacheLookupMs = Number(
      (process.hrtime.bigint() - cacheLookupStartNs) / NS_PER_MS,
    );

    return {
      regimeByDate: aligned.regimeByDate,
      meta: {
        status:
          sourceKind === SOURCE_KIND_JSON
            ? REGIME_LOAD_STATUSES.LOADED_JSON
            : REGIME_LOAD_STATUSES.LOADED_LIVE,
        proxyCode,
        sourceKind,
        pluginId: plugin.id,
        pluginVersion: plugin.version,
        watermark,
        cacheHit: false,
        cacheLookupMs,
        loadElapsedMs: Date.now() - loadStartMs,
        loadedBarsCount: bars.length,
        evaluatedDaysCount: aligned.evaluatedDaysCount,
        bullDaysCount: aligned.bullDaysCount,
        nonBullDaysCount: aligned.nonBullDaysCount,
        carriedForwardDaysCount: aligned.carriedForwardDaysCount,
        missingRegimeDaysCount: aligned.missingRegimeDaysCount,
      },
    };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.warn(
      `[sector-ignition] Regime evaluation degraded with error: ${msg}`,
    );
    return {
      meta: buildDegradedMeta({
        status: REGIME_LOAD_STATUSES.DEGRADED_ERROR,
        proxyCode: initialProxyCode,
        sourceKind,
        loadStartMs,
        note: msg,
      }),
    };
  }
}
