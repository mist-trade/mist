#!/usr/bin/env node
import * as fs from 'node:fs';
import * as path from 'node:path';
import { PERIOD_MINUTES } from '@app/constants';
import {
  LocalFixturePanelDataAdapter,
  MySqlPanelDataAdapter,
  type PanelDataPort,
  type PanelFeatureSpec,
  type PanelSecurityMetadata,
} from '@app/market-data/panel';
import { formatShanghaiDateString } from '@app/timezone';
import * as mysql from 'mysql2/promise';
import {
  buildDailySecuritySeries,
  PHASE2_STUDY_GRID,
  runPhase2EntryStudy,
  runPhase3ExitAblation,
  runPhase3ReadOnlyAttribution,
  SECTOR_IGNITION_AVG_AMOUNT_WINDOW,
  SECTOR_IGNITION_DEFAULT_END,
  SECTOR_IGNITION_DEFAULT_IN_SAMPLE_END,
  SECTOR_IGNITION_DEFAULT_IN_SAMPLE_START,
  SECTOR_IGNITION_DEFAULT_MAX_PER_TRACK,
  SECTOR_IGNITION_DEFAULT_MIN_AVG_AMOUNT,
  SECTOR_IGNITION_DEFAULT_OOS_START,
  SECTOR_IGNITION_DEFAULT_SLIPPAGE_RATIO,
  SECTOR_IGNITION_DEFAULT_THEME_GROUP,
  SECTOR_IGNITION_EXECUTION_MODE,
  SECTOR_IGNITION_FEATURE_SPECS,
  SECTOR_IGNITION_MIN_LISTED_TRADING_DAYS,
  SECTOR_IGNITION_REQUIRED_FEATURE_ALIASES,
  SECTOR_IGNITION_WARMUP_CALENDAR_DAYS,
  V1_DAILY_DEGRADATIONS,
  type DailySecuritySeries,
  type EntryRuleConfig,
  type Phase2EntryStudyResult,
  type Phase3AblationAndValidationResult,
  type Phase3AttributionReport,
  type SectorSecurityMeta,
} from '../../../libs/strategy/src/research/sector-ignition';
import { loadMarketRegimeByDate } from './regime-loader';
import { renderSectorIgnitionReport } from './report-renderer';

const FLAG_PHASE = 'phase';
const FLAG_START = 'start';
const FLAG_OOS_START = 'oos-start';
const FLAG_END = 'end';
const FLAG_MIN_AVG_AMOUNT = 'min-avg-amount';
const FLAG_MAX_PER_TRACK = 'max-per-track';
const FLAG_SLIPPAGE = 'slippage';
const FLAG_CACHE = '--cache';
const FLAG_OUT_DIR = 'out-dir';
const FLAG_FIXTURE_DIR = 'fixture-dir';
const FLAG_ENTRY_VARIANT = 'entry-variant';
const FLAG_REGIME_PROXY = 'regime-proxy';
const FLAG_REGIME_JSON = 'regime-json';
const FLAG_NO_REGIME = '--no-regime';
const FLAG_REGIME_CACHE_DIR = 'regime-cache-dir';

const MS_PER_SECOND = 1000;
const TIMING_DECIMALS = 2;

const PHASE_PHASE2 = 'phase2';
const PHASE_PHASE3 = 'phase3';
const PHASE_FULL = 'full';

const DEFAULT_OUT_DIR = '/tmp/mist-sector-ignition-report';
const FILE_PHASE2_JSON = 'phase2-entry-mfe.json';
const FILE_PHASE3_JSON = 'phase3-exit-ablation.json';
const FILE_ATTRIBUTION_JSON = 'phase3-attribution.json';
const FILE_REPORT_MD = 'sector-ignition-report.md';
const FILE_FIXTURE_DAILY_JSON = 'daily.json';
const FILE_FIXTURE_META_JSON = 'etf_metadata.json';
const SKIPPED_LABEL = 'SKIPPED';

const ENV_MYSQL_HOST = 'mysql_server_host';
const ENV_MYSQL_PORT = 'mysql_server_port';
const ENV_MYSQL_USER = 'mysql_server_username';
const ENV_MYSQL_PASSWORD = 'mysql_server_password';
const ENV_MYSQL_DATABASE = 'mysql_server_database';

const DEFAULT_MYSQL_HOST = '127.0.0.1';
const DEFAULT_MYSQL_PORT = 3306;
const DEFAULT_MYSQL_USER = 'mist';
const DEFAULT_MYSQL_DATABASE = 'mist';
const MYSQL_CONNECTION_LIMIT = 4;
const MYSQL_TIMEZONE_OFFSET = '+08:00';

const ASSET_CLASS_SECTOR_ETF = 'SECTOR_ETF';
const SQL_SELECT_SECTOR_ETF_METADATA =
  "SELECT `ts_code`, `cname`, `tracking_index_code`, `theme_group`, DATE_FORMAT(`list_date`, '%Y-%m-%d') AS `list_date` FROM `etf_metadata` WHERE `asset_class` = 'SECTOR_ETF' ORDER BY `ts_code` ASC";

const DAY_MS = 86_400_000;
const JSON_INDENT = 2;
const DOUBLE_DASH = '--';
const EQUAL_SIGN = '=';
const UTF8_ENCODING = 'utf8';
const SHANGHAI_DAY_START_SUFFIX = 'T00:00:00+08:00';
const SHANGHAI_DAY_END_SUFFIX = 'T23:59:59+08:00';

type CliPhase = 'phase2' | 'phase3' | 'full';

interface CliOptions {
  readonly phase: CliPhase;
  readonly startDate: string;
  readonly oosStartDate: string;
  readonly endDate: string;
  readonly minAvgAmount: number;
  readonly maxPerTrack: number;
  readonly slippageRatio: number;
  readonly cacheEnabled: boolean;
  readonly outDir: string;
  readonly fixtureDir?: string;
  readonly entryVariantId?: string;
  readonly regimeProxy?: string;
  readonly regimeJsonPath?: string;
  readonly noRegime: boolean;
  readonly regimeCacheDir?: string;
}

interface EtfMetadataRow {
  readonly ts_code: string;
  readonly cname: string | null;
  readonly tracking_index_code: string | null;
  readonly theme_group: string | null;
  readonly list_date: string | null;
}

function getArgValue(
  args: readonly string[],
  name: string,
): string | undefined {
  const eqPrefix = `${DOUBLE_DASH}${name}${EQUAL_SIGN}`;
  const eqHit = args.find((arg) => arg.startsWith(eqPrefix));
  if (eqHit !== undefined) {
    return eqHit.slice(eqPrefix.length);
  }
  const idx = args.indexOf(`${DOUBLE_DASH}${name}`);
  if (idx !== -1 && idx + 1 < args.length) {
    return args[idx + 1];
  }
  return undefined;
}

function parsePhase(raw: string | undefined): CliPhase {
  if (
    raw === undefined ||
    raw === PHASE_FULL ||
    raw === PHASE_PHASE2 ||
    raw === PHASE_PHASE3
  ) {
    return (raw as CliPhase | undefined) ?? PHASE_FULL;
  }
  throw new RangeError(`Invalid --phase "${raw}", expected phase2|phase3|full`);
}

function parsePositiveNumber(
  raw: string | undefined,
  fallback: number,
): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new RangeError(`Expected non-negative number, got "${raw}"`);
  }
  return parsed;
}

function parsePositiveInt(raw: string | undefined, fallback: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new RangeError(`Expected positive integer, got "${raw}"`);
  }
  return parsed;
}

function parseCliArgs(argv: readonly string[]): CliOptions {
  const phase = parsePhase(getArgValue(argv, FLAG_PHASE));
  const startDate =
    getArgValue(argv, FLAG_START) ?? SECTOR_IGNITION_DEFAULT_IN_SAMPLE_START;
  const oosStartDate =
    getArgValue(argv, FLAG_OOS_START) ?? SECTOR_IGNITION_DEFAULT_OOS_START;
  const endDate = getArgValue(argv, FLAG_END) ?? SECTOR_IGNITION_DEFAULT_END;
  const minAvgAmount = parsePositiveNumber(
    getArgValue(argv, FLAG_MIN_AVG_AMOUNT),
    SECTOR_IGNITION_DEFAULT_MIN_AVG_AMOUNT,
  );
  const maxPerTrack = parsePositiveInt(
    getArgValue(argv, FLAG_MAX_PER_TRACK),
    SECTOR_IGNITION_DEFAULT_MAX_PER_TRACK,
  );
  const slippageRatio = parsePositiveNumber(
    getArgValue(argv, FLAG_SLIPPAGE),
    SECTOR_IGNITION_DEFAULT_SLIPPAGE_RATIO,
  );
  const cacheEnabled = argv.includes(FLAG_CACHE);
  const outDir = path.resolve(
    getArgValue(argv, FLAG_OUT_DIR) ?? DEFAULT_OUT_DIR,
  );
  const fixtureDirRaw = getArgValue(argv, FLAG_FIXTURE_DIR);
  const fixtureDir =
    fixtureDirRaw !== undefined ? path.resolve(fixtureDirRaw) : undefined;
  const entryVariantRaw = getArgValue(argv, FLAG_ENTRY_VARIANT);
  const entryVariantId =
    entryVariantRaw !== undefined && entryVariantRaw.trim().length > 0
      ? entryVariantRaw.trim()
      : undefined;
  const regimeProxyRaw = getArgValue(argv, FLAG_REGIME_PROXY);
  const regimeProxy =
    regimeProxyRaw !== undefined && regimeProxyRaw.trim().length > 0
      ? regimeProxyRaw.trim()
      : undefined;
  const regimeJsonRaw = getArgValue(argv, FLAG_REGIME_JSON);
  const regimeJsonPath =
    regimeJsonRaw !== undefined && regimeJsonRaw.trim().length > 0
      ? path.resolve(regimeJsonRaw.trim())
      : undefined;
  const noRegime = argv.includes(FLAG_NO_REGIME);
  const regimeCacheDirRaw = getArgValue(argv, FLAG_REGIME_CACHE_DIR);
  const regimeCacheDir =
    regimeCacheDirRaw !== undefined && regimeCacheDirRaw.trim().length > 0
      ? path.resolve(regimeCacheDirRaw.trim())
      : undefined;

  return {
    phase,
    startDate,
    oosStartDate,
    endDate,
    minAvgAmount,
    maxPerTrack,
    slippageRatio,
    cacheEnabled,
    outDir,
    fixtureDir,
    entryVariantId,
    regimeProxy,
    regimeJsonPath,
    noRegime,
    regimeCacheDir,
  };
}

function collectTradingCalendar(
  seriesList: readonly DailySecuritySeries[],
  startDate: string,
  endDate: string,
): string[] {
  const days = new Set<string>();
  for (const s of seriesList) {
    for (let i = 0; i < s.tradingDays.length; i += 1) {
      const d = s.tradingDays[i];
      if (d >= startDate && d <= endDate) {
        days.add(d);
      }
    }
  }
  return Array.from(days).sort();
}

function resolveLockedEntryVariant(variantId: string): EntryRuleConfig {
  const matched = PHASE2_STUDY_GRID.find((v) => v.variantId === variantId);
  if (!matched) {
    const validIds = PHASE2_STUDY_GRID.map((v) => v.variantId).join(', ');
    throw new RangeError(
      `Unknown --entry-variant "${variantId}". Expected one of: ${validIds}`,
    );
  }
  return matched;
}

function formatElapsedSeconds(startMs: number): string {
  return `${((Date.now() - startMs) / MS_PER_SECOND).toFixed(TIMING_DECIMALS)}s`;
}

function subtractCalendarDays(dateStr: string, days: number): string {
  const baseMs = Date.parse(`${dateStr}${SHANGHAI_DAY_START_SUFFIX}`);
  if (!Number.isFinite(baseMs)) {
    throw new RangeError(`Invalid YYYY-MM-DD date string: "${dateStr}"`);
  }
  return formatShanghaiDateString(baseMs - days * DAY_MS);
}

function resolveInSampleEndDate(oosStartDate: string): string {
  if (oosStartDate === SECTOR_IGNITION_DEFAULT_OOS_START) {
    return SECTOR_IGNITION_DEFAULT_IN_SAMPLE_END;
  }
  return subtractCalendarDays(oosStartDate, 1);
}

function buildMetadataMaps(rows: readonly EtfMetadataRow[]): {
  readonly securityCodes: readonly string[];
  readonly panelMetaByCode: ReadonlyMap<string, PanelSecurityMetadata>;
  readonly researchMetaByCode: ReadonlyMap<string, SectorSecurityMeta>;
} {
  const securityCodes: string[] = [];
  const panelMetaByCode = new Map<string, PanelSecurityMetadata>();
  const researchMetaByCode = new Map<string, SectorSecurityMeta>();

  for (const row of rows) {
    const code = row.ts_code.trim();
    const cname = (row.cname ?? EMPTY_STRING_VAL).trim();
    const trackGroup = (row.tracking_index_code ?? code).trim() || code;
    const themeGroup =
      (row.theme_group ?? SECTOR_IGNITION_DEFAULT_THEME_GROUP).trim() ||
      SECTOR_IGNITION_DEFAULT_THEME_GROUP;
    const listDate =
      typeof row.list_date === 'string' && row.list_date.trim().length > 0
        ? row.list_date.trim()
        : undefined;

    securityCodes.push(code);
    panelMetaByCode.set(code, {
      assetClass: ASSET_CLASS_SECTOR_ETF,
      trackGroup,
      themeGroup,
      ...(listDate !== undefined ? { listDate } : {}),
    });
    researchMetaByCode.set(code, {
      securityCode: code,
      cname,
      trackGroup,
      themeGroup,
      ...(listDate !== undefined ? { listDate } : {}),
    });
  }

  return { securityCodes, panelMetaByCode, researchMetaByCode };
}

const EMPTY_STRING_VAL = '';

function loadFixtureMetadataRows(fixtureDir: string): EtfMetadataRow[] {
  const metaPath = path.join(fixtureDir, FILE_FIXTURE_META_JSON);
  if (fs.existsSync(metaPath)) {
    const raw = fs.readFileSync(metaPath, UTF8_ENCODING);
    return JSON.parse(raw) as EtfMetadataRow[];
  }
  const dailyPath = path.join(fixtureDir, FILE_FIXTURE_DAILY_JSON);
  if (!fs.existsSync(dailyPath)) {
    return [];
  }
  const dailyRecords = JSON.parse(
    fs.readFileSync(dailyPath, UTF8_ENCODING),
  ) as { readonly securityCode: string }[];
  const uniqueCodes = Array.from(
    new Set(dailyRecords.map((r) => r.securityCode)),
  ).sort();
  return uniqueCodes.map((code) => ({
    ts_code: code,
    cname: code,
    tracking_index_code: code,
    theme_group: SECTOR_IGNITION_DEFAULT_THEME_GROUP,
    list_date: null,
  }));
}

async function runCli(): Promise<void> {
  const options = parseCliArgs(process.argv.slice(2));
  const warmupStartDate = subtractCalendarDays(
    options.startDate,
    SECTOR_IGNITION_WARMUP_CALENDAR_DAYS,
  );
  const inSampleEndDate = resolveInSampleEndDate(options.oosStartDate);

  let pool: mysql.Pool | null = null;
  let adapter: PanelDataPort;
  let metaRows: EtfMetadataRow[];

  try {
    if (options.fixtureDir !== undefined) {
      adapter = LocalFixturePanelDataAdapter.fromDirectory(options.fixtureDir);
      metaRows = loadFixtureMetadataRows(options.fixtureDir);
    } else {
      const password = process.env[ENV_MYSQL_PASSWORD];
      if (!password) {
        throw new Error(
          `Missing required environment variable ${ENV_MYSQL_PASSWORD} (or pass --fixture-dir for offline mode)`,
        );
      }
      const host = process.env[ENV_MYSQL_HOST] ?? DEFAULT_MYSQL_HOST;
      const port = Number(process.env[ENV_MYSQL_PORT] ?? DEFAULT_MYSQL_PORT);
      const user = process.env[ENV_MYSQL_USER] ?? DEFAULT_MYSQL_USER;
      const database =
        process.env[ENV_MYSQL_DATABASE] ?? DEFAULT_MYSQL_DATABASE;

      pool = mysql.createPool({
        host,
        port,
        user,
        password,
        database,
        connectionLimit: MYSQL_CONNECTION_LIMIT,
        waitForConnections: true,
        timezone: MYSQL_TIMEZONE_OFFSET,
      });

      const [rows] = await pool.query(SQL_SELECT_SECTOR_ETF_METADATA);
      metaRows = rows as EtfMetadataRow[];
      adapter = new MySqlPanelDataAdapter({
        pool: pool as unknown as ConstructorParameters<
          typeof MySqlPanelDataAdapter
        >[0] extends { readonly pool: infer P }
          ? P
          : never,
      });
    }

    const { securityCodes, panelMetaByCode, researchMetaByCode } =
      buildMetadataMaps(metaRows);

    if (securityCodes.length === 0) {
      throw new Error('No SECTOR_ETF securities found to evaluate');
    }

    const cliStartMs = Date.now();
    const overrideEntryConfig =
      options.entryVariantId !== undefined
        ? resolveLockedEntryVariant(options.entryVariantId)
        : undefined;

    console.log(
      `[sector-ignition] Loading ${securityCodes.length} SECTOR_ETF securities (${warmupStartDate} ~ ${options.endDate}, warmup ${SECTOR_IGNITION_WARMUP_CALENDAR_DAYS}d)...`,
    );

    const tLoadPanel = Date.now();
    const frame = await adapter.loadDailyPanel({
      securityCodes,
      startDate: new Date(`${warmupStartDate}${SHANGHAI_DAY_START_SUFFIX}`),
      endDate: new Date(`${options.endDate}${SHANGHAI_DAY_END_SUFFIX}`),
      period: PERIOD_MINUTES['1d'],
      features: SECTOR_IGNITION_FEATURE_SPECS as readonly PanelFeatureSpec[],
      tradableMask: {
        allowedAssetClasses: [ASSET_CLASS_SECTOR_ETF],
        minListedTradingDays: SECTOR_IGNITION_MIN_LISTED_TRADING_DAYS,
        avgAmountWindow: SECTOR_IGNITION_AVG_AMOUNT_WINDOW,
        minAvgAmount: options.minAvgAmount,
        maxSecuritiesPerTrack: options.maxPerTrack,
        requirePositiveTurnover: true,
      },
      securityMetaByCode: panelMetaByCode,
      cache: { enabled: options.cacheEnabled },
    });
    console.log(
      `[sector-ignition] Timing loadDailyPanel=${formatElapsedSeconds(tLoadPanel)} (rows=${frame.rowCount})`,
    );

    const tToTypedColumns = Date.now();
    const columns = frame.toTypedColumns({
      extraColumns: SECTOR_IGNITION_REQUIRED_FEATURE_ALIASES,
      includeAdjFactor: false,
    });
    console.log(
      `[sector-ignition] Timing toTypedColumns=${formatElapsedSeconds(tToTypedColumns)}`,
    );

    const tBuildSeries = Date.now();
    const seriesList = buildDailySecuritySeries(columns, researchMetaByCode);
    console.log(
      `[sector-ignition] Timing buildDailySecuritySeries=${formatElapsedSeconds(tBuildSeries)} (securities=${seriesList.length})`,
    );

    const allowFallback = options.fixtureDir !== undefined;
    let phase2Result: Phase2EntryStudyResult | undefined;
    let lockedEntryConfig: EntryRuleConfig;
    if (overrideEntryConfig !== undefined) {
      lockedEntryConfig = overrideEntryConfig;
      console.log(
        `[sector-ignition] Timing Phase 2=skipped (--entry-variant=${lockedEntryConfig.variantId})`,
      );
    } else {
      const tPhase2 = Date.now();
      phase2Result = runPhase2EntryStudy(seriesList, {
        inSampleStartDate: options.startDate,
        inSampleEndDate,
        allowFallbackWhenBelowThreshold: allowFallback,
      });
      lockedEntryConfig = phase2Result.selection.winner.config;
      console.log(
        `[sector-ignition] Timing Phase 2=${formatElapsedSeconds(tPhase2)} (winner=${lockedEntryConfig.variantId})`,
      );
    }

    let phase3Result: Phase3AblationAndValidationResult | undefined;
    let attributionResult: Phase3AttributionReport | undefined;
    if (
      options.phase === PHASE_PHASE3 ||
      options.phase === PHASE_FULL ||
      overrideEntryConfig !== undefined
    ) {
      const tPhase3 = Date.now();
      phase3Result = runPhase3ExitAblation(seriesList, lockedEntryConfig, {
        inSampleStartDate: options.startDate,
        inSampleEndDate,
        oosStartDate: options.oosStartDate,
        endDate: options.endDate,
        slippageRatio: options.slippageRatio,
        allowFallbackWhenBelowThreshold: allowFallback,
      });
      console.log(
        `[sector-ignition] Timing Phase 3=${formatElapsedSeconds(tPhase3)} (winner=${phase3Result.winningExitConfig.variantId}, verdict=${phase3Result.goNoGo.verdict})`,
      );

      const tRegime = Date.now();
      const tradingCalendar = collectTradingCalendar(
        seriesList,
        options.startDate,
        options.endDate,
      );
      const regimeLoaded = await loadMarketRegimeByDate({
        adapter,
        tradingCalendar,
        evalStartDate: options.startDate,
        evalEndDate: options.endDate,
        proxyCode: options.regimeProxy,
        regimeJsonPath: options.regimeJsonPath,
        noRegime: options.noRegime,
        cacheEnabled: options.cacheEnabled,
        regimeCacheDir: options.regimeCacheDir,
      });
      console.log(
        `[sector-ignition] Timing loadRegime=${formatElapsedSeconds(tRegime)} (status=${regimeLoaded.meta.status}, proxy=${regimeLoaded.meta.proxyCode}, cacheHit=${regimeLoaded.meta.cacheHit}, cacheLookupMs=${regimeLoaded.meta.cacheLookupMs}ms)`,
      );

      const tAttribution = Date.now();
      attributionResult = runPhase3ReadOnlyAttribution(
        seriesList,
        phase3Result,
        {
          slippageRatio: options.slippageRatio,
          marketRegimeByDate: regimeLoaded.regimeByDate,
          regimeMeta: regimeLoaded.meta,
        },
      );
      console.log(
        `[sector-ignition] Timing phase3Attribution=${formatElapsedSeconds(tAttribution)} (annualRows=${attributionResult.annualPerformance.length}, otherBucket=${attributionResult.otherBucketTotalCount}, verdict=${attributionResult.symmetryFalsification?.verdict ?? SKIPPED_LABEL})`,
      );
    }

    const tRender = Date.now();
    fs.mkdirSync(options.outDir, { recursive: true });
    if (
      phase2Result !== undefined &&
      (options.phase === PHASE_PHASE2 || options.phase === PHASE_FULL)
    ) {
      fs.writeFileSync(
        path.join(options.outDir, FILE_PHASE2_JSON),
        JSON.stringify(phase2Result, null, JSON_INDENT),
        UTF8_ENCODING,
      );
    }
    if (phase3Result !== undefined) {
      fs.writeFileSync(
        path.join(options.outDir, FILE_PHASE3_JSON),
        JSON.stringify(phase3Result, null, JSON_INDENT),
        UTF8_ENCODING,
      );
    }
    if (attributionResult !== undefined) {
      fs.writeFileSync(
        path.join(options.outDir, FILE_ATTRIBUTION_JSON),
        JSON.stringify(attributionResult, null, JSON_INDENT),
        UTF8_ENCODING,
      );
    }

    const reportMd = renderSectorIgnitionReport({
      generatedAtIso: new Date().toISOString(),
      phase: options.phase,
      executionMode: SECTOR_IGNITION_EXECUTION_MODE,
      degradations: V1_DAILY_DEGRADATIONS,
      startDate: options.startDate,
      inSampleEndDate,
      oosStartDate: options.oosStartDate,
      endDate: options.endDate,
      slippageRatio: options.slippageRatio,
      minAvgAmount: options.minAvgAmount,
      maxPerTrack: options.maxPerTrack,
      phase2: phase2Result,
      phase3: phase3Result,
      attribution: attributionResult,
    });

    fs.writeFileSync(
      path.join(options.outDir, FILE_REPORT_MD),
      reportMd,
      UTF8_ENCODING,
    );
    console.log(
      `[sector-ignition] Timing renderReport=${formatElapsedSeconds(tRender)}`,
    );

    console.log(
      `[sector-ignition] Complete in ${formatElapsedSeconds(cliStartMs)}. Entry=${lockedEntryConfig.variantId}, Verdict=${phase3Result?.goNoGo.verdict ?? PHASE_PHASE2}. Output: ${options.outDir}`,
    );
  } finally {
    if (pool !== null) {
      await pool.end();
    }
  }
}

runCli().catch((err) => {
  console.error('[sector-ignition] Failed:', err);
  process.exit(1);
});
