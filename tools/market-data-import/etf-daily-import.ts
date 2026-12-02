#!/usr/bin/env node
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Readable } from 'node:stream';
import * as mysql from 'mysql2/promise';
import pl from 'nodejs-polars';
import {
  ETF_DAILY_PERIOD,
  ETF_DAILY_REQUIRED_COLUMNS,
  ETF_DAILY_SOURCE,
  ETF_RECONCILE_DEFAULT_PRICE_TOLERANCE,
  ETF_RECONCILE_DEFAULT_VOLUME_TOLERANCE,
  ETF_TS_CODE_KINDS,
  EtfDailyImportError,
  classifyEtfTsCode,
  formatEtfDailyCsvLine,
  normalizeEtfTradeDate,
  reconcileVendorAgainstQmt,
  transformEtfDailyRows,
  type EtfDailyRawRow,
  type EtfDailyTransformResult,
  type EtfReconcileBarInput,
  type MissingEtfSecurity,
} from '@app/market-data';
import { DataSource } from '@app/shared-data';

const SUBCOMMAND_IMPORT = 'import';
const SUBCOMMAND_RECONCILE = 'reconcile';

const CLI_FLAG_INPUT = 'input';
const CLI_FLAG_OUT_DIR = 'out-dir';
const CLI_FLAG_DRY_RUN = '--dry-run';
const CLI_FLAG_OFFLINE = '--offline';
const CLI_FLAG_REGISTER_MISSING = '--register-missing-securities';
const CLI_FLAG_ETF_BASIC = 'etf-basic';
const CLI_FLAG_SERVER_INFILE_PATH = 'server-infile-path';
const CLI_FLAG_FROM = 'from';
const CLI_FLAG_TO = 'to';
const CLI_FLAG_LOOKBACK_DAYS = 'lookback-days';
const CLI_FLAG_PRICE_TOLERANCE = 'price-tolerance';
const CLI_FLAG_VOLUME_TOLERANCE = 'volume-tolerance';
const CLI_FLAG_CODES = 'codes';

const DEFAULT_OUT_DIR = '/tmp/mist-etf-daily-import';
const DEFAULT_MYSQL_PORT = '3306';
const DEFAULT_LOOKBACK_DAYS = 60;
const MIN_TCP_PORT = 1;
const MAX_TCP_PORT = 65_535;
const DECIMAL_RADIX = 10;
const JSON_INDENT = 2;
const HOME_PREFIX = '~';
const DOUBLE_DASH_PREFIX = '--';
const COMMA_SEPARATOR = ',';
const EQUAL_SIGN = '=';
const NEWLINE = '\n';
const CSV_FILENAME = 'etf_daily_k_vendor_a.csv';
const MANIFEST_FILENAME = 'etf_daily_manifest.json';
const SHANGHAI_MYSQL_TIMEZONE = '+08:00';
const MYSQL_LOCAL_FILES_FLAG = '+LOCAL_FILES';
const LOCAL_INFILE_ON_TEXT = 'ON';
const DEFAULT_MYSQL_FILES_DIR = '/var/lib/mysql-files';
const WALL_CLOCK_MIDNIGHT_SUFFIX = ' 00:00:00';
const PARQUET_EXTENSION = '.parquet';
const ETF_BASIC_TS_CODE_COL = 'ts_code';
const ETF_BASIC_CSNAME_COL = 'csname';
const ETF_BASIC_CNAME_COL = 'cname';
const ETF_BASIC_NAME_COL = 'name';
const QMT_SOURCE_LITERAL = DataSource.QMT;
const VENDOR_SOURCE_LITERAL = ETF_DAILY_SOURCE;
const DAILY_PERIOD_VALUE = ETF_DAILY_PERIOD;
const DEFAULT_QMT_PRIORITY = 10;
const ACTIVE_STATUS_VALUE = 1;
const ENABLED_FLAG_VALUE = 1;
const DAY_MS = 86_400_000;
const YEAR_PAD_WIDTH = 4;
const TWO_DIGIT_PAD_WIDTH = 2;
const PAD_ZERO = '0';

const ENV_MYSQL_HOST = 'mysql_server_host';
const ENV_MYSQL_PORT = 'mysql_server_port';
const ENV_MYSQL_USER = 'mysql_server_username';
const ENV_MYSQL_PASSWORD = 'mysql_server_password';
const ENV_MYSQL_DATABASE = 'mysql_server_database';

const SQL_SET_TIME_ZONE = "SET time_zone = '+08:00'";
const SQL_SELECT_SECURITIES = 'SELECT `id`, `code` FROM `securities`';
const SQL_SELECT_SECURITY_ID_BY_CODE =
  'SELECT `id` FROM `securities` WHERE `code` = ? LIMIT 1';
const SQL_INSERT_MISSING_SECURITY =
  "INSERT IGNORE INTO `securities` (`code`, `name`, `type`, `status`) VALUES (?, ?, 'STOCK', ?)";
const SQL_INSERT_MISSING_QMT_CONFIG =
  'INSERT IGNORE INTO `security_source_configs` (`security_id`, `source`, `format_code`, `priority`, `enabled`) VALUES (?, ?, ?, ?, ?)';
const SQL_CREATE_STAGING_TABLE = `
CREATE TEMPORARY TABLE \`stg_etf_daily_k\` (
  \`security_id\` int NOT NULL,
  \`source\` enum('ef','tdx','qmt','vendor_a') NOT NULL,
  \`period\` int NOT NULL,
  \`timestamp\` datetime NOT NULL,
  \`open\` decimal(20,4) NOT NULL,
  \`high\` decimal(20,4) NOT NULL,
  \`low\` decimal(20,4) NOT NULL,
  \`close\` decimal(20,4) NOT NULL,
  \`volume\` decimal(36,8) NULL,
  \`amount\` decimal(36,8) NULL
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
`.trim();
const SQL_PROBE_INFILE_SETTINGS =
  'SELECT @@GLOBAL.local_infile AS localInfile, @@GLOBAL.secure_file_priv AS secureFilePriv';
const SQL_LOAD_DATA_LOCAL_STAGING = `
LOAD DATA LOCAL INFILE ?
INTO TABLE \`stg_etf_daily_k\`
FIELDS TERMINATED BY ','
LINES TERMINATED BY '\\n'
(\`security_id\`, \`source\`, \`period\`, \`timestamp\`, \`open\`, \`high\`, \`low\`, \`close\`, \`volume\`, \`amount\`)
`.trim();
const SQL_LOAD_DATA_SERVER_STAGING = `
LOAD DATA INFILE ?
INTO TABLE \`stg_etf_daily_k\`
FIELDS TERMINATED BY ','
LINES TERMINATED BY '\\n'
(\`security_id\`, \`source\`, \`period\`, \`timestamp\`, \`open\`, \`high\`, \`low\`, \`close\`, \`volume\`, \`amount\`)
`.trim();
const SQL_UPSERT_FROM_STAGING = `
INSERT INTO \`k\` (
  \`security_id\`, \`source\`, \`period\`, \`timestamp\`,
  \`open\`, \`high\`, \`low\`, \`close\`, \`volume\`, \`amount\`
)
SELECT
  \`security_id\`, \`source\`, \`period\`, \`timestamp\`,
  \`open\`, \`high\`, \`low\`, \`close\`, \`volume\`, \`amount\`
FROM \`stg_etf_daily_k\`
ON DUPLICATE KEY UPDATE
  \`open\` = VALUES(\`open\`),
  \`high\` = VALUES(\`high\`),
  \`low\` = VALUES(\`low\`),
  \`close\` = VALUES(\`close\`),
  \`volume\` = VALUES(\`volume\`),
  \`amount\` = VALUES(\`amount\`)
`.trim();
const SQL_COUNT_STAGING =
  'SELECT COUNT(*) AS stagedCount FROM `stg_etf_daily_k`';
const SQL_AUDIT_TOPOLOGY = `
SELECT COUNT(*) AS invalidTopologyCount
FROM \`k\`
WHERE \`source\` = ?
  AND \`period\` = ?
  AND (\`high\` < GREATEST(\`open\`, \`close\`) OR \`low\` > LEAST(\`open\`, \`close\`))
`.trim();
const SQL_SELECT_MAX_OVERLAP_DATE = `
SELECT DATE_FORMAT(MAX(v.\`timestamp\`), '%Y-%m-%d') AS maxDate
FROM \`k\` v
INNER JOIN \`k\` q
  ON v.\`security_id\` = q.\`security_id\`
 AND v.\`period\` = q.\`period\`
 AND v.\`timestamp\` = q.\`timestamp\`
WHERE v.\`source\` = ?
  AND q.\`source\` = ?
  AND v.\`period\` = ?
`.trim();
const SQL_SELECT_OVERLAP_BARS_PREFIX = `
SELECT
  s.\`code\` AS canonicalCode,
  DATE_FORMAT(v.\`timestamp\`, '%Y-%m-%d') AS tradeDate,
  v.\`open\` AS vendorOpen,
  v.\`high\` AS vendorHigh,
  v.\`low\` AS vendorLow,
  v.\`close\` AS vendorClose,
  v.\`volume\` AS vendorVolume,
  v.\`amount\` AS vendorAmount,
  q.\`open\` AS qmtOpen,
  q.\`high\` AS qmtHigh,
  q.\`low\` AS qmtLow,
  q.\`close\` AS qmtClose,
  q.\`volume\` AS qmtVolume,
  q.\`amount\` AS qmtAmount
FROM \`k\` v
INNER JOIN \`k\` q
  ON v.\`security_id\` = q.\`security_id\`
 AND v.\`period\` = q.\`period\`
 AND v.\`timestamp\` = q.\`timestamp\`
INNER JOIN \`securities\` s
  ON s.\`id\` = v.\`security_id\`
WHERE v.\`source\` = ?
  AND q.\`source\` = ?
  AND v.\`period\` = ?
  AND v.\`timestamp\` >= ?
  AND v.\`timestamp\` <= ?
`.trim();
const SQL_OVERLAP_ORDER_SUFFIX = ' ORDER BY s.`code` ASC, v.`timestamp` ASC';
const SQL_CODE_FILTER_PREFIX = ' AND s.`code` IN (';
const SQL_CODE_FILTER_SUFFIX = ')';
const SQL_PLACEHOLDER = '?';

interface MysqlEnvConfig {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

interface ImportCliOptions {
  readonly inputPath: string;
  readonly outDir: string;
  readonly dryRun: boolean;
  readonly offline: boolean;
  readonly registerMissingSecurities: boolean;
  readonly etfBasicPath?: string;
  readonly serverInfilePath?: string;
}

interface ReconcileCliOptions {
  readonly from?: string;
  readonly to?: string;
  readonly lookbackDays: number;
  readonly priceTolerance: number;
  readonly volumeTolerance: number;
  readonly codes?: readonly string[];
}

interface InfileProbeRow extends mysql.RowDataPacket {
  readonly localInfile: number | string | null;
  readonly secureFilePriv: string | null;
}

interface SecurityIdCodeRow extends mysql.RowDataPacket {
  readonly id: number;
  readonly code: string;
}

interface SecurityIdRow extends mysql.RowDataPacket {
  readonly id: number;
}

interface StagingCountRow extends mysql.RowDataPacket {
  readonly stagedCount: number;
}

interface TopologyAuditRow extends mysql.RowDataPacket {
  readonly invalidTopologyCount: number;
}

interface MaxOverlapDateRow extends mysql.RowDataPacket {
  readonly maxDate: string | null;
}

interface OverlapBarQueryRow extends mysql.RowDataPacket {
  readonly canonicalCode: string;
  readonly tradeDate: string;
  readonly vendorOpen: string | number;
  readonly vendorHigh: string | number;
  readonly vendorLow: string | number;
  readonly vendorClose: string | number;
  readonly vendorVolume: string | number;
  readonly vendorAmount: string | number;
  readonly qmtOpen: string | number;
  readonly qmtHigh: string | number;
  readonly qmtLow: string | number;
  readonly qmtClose: string | number;
  readonly qmtVolume: string | number;
  readonly qmtAmount: string | number;
}

function resolveHome(input: string): string {
  return input.startsWith(HOME_PREFIX)
    ? path.join(os.homedir(), input.slice(HOME_PREFIX.length))
    : input;
}

function getArgValue(
  argv: readonly string[],
  flag: string,
): string | undefined {
  const prefix = `${DOUBLE_DASH_PREFIX}${flag}${EQUAL_SIGN}`;
  const inline = argv.find((arg) => arg.startsWith(prefix));
  if (inline) {
    return inline.slice(prefix.length);
  }
  const fullFlag = `${DOUBLE_DASH_PREFIX}${flag}`;
  const index = argv.indexOf(fullFlag);
  if (index !== -1 && index + 1 < argv.length) {
    return argv[index + 1];
  }
  return undefined;
}

function loadMysqlEnvConfig(
  env: NodeJS.ProcessEnv = process.env,
): MysqlEnvConfig {
  const host = env[ENV_MYSQL_HOST];
  const user = env[ENV_MYSQL_USER];
  const password = env[ENV_MYSQL_PASSWORD];
  const database = env[ENV_MYSQL_DATABASE];
  const portRaw = env[ENV_MYSQL_PORT] ?? DEFAULT_MYSQL_PORT;

  const missing: string[] = [];
  if (!host) missing.push(ENV_MYSQL_HOST);
  if (!user) missing.push(ENV_MYSQL_USER);
  if (!password) missing.push(ENV_MYSQL_PASSWORD);
  if (!database) missing.push(ENV_MYSQL_DATABASE);

  if (missing.length > 0) {
    throw new EtfDailyImportError(
      `Missing required MySQL environment variables: ${missing.join(', ')}`,
    );
  }

  const port = Number.parseInt(portRaw, DECIMAL_RADIX);
  if (!Number.isInteger(port) || port < MIN_TCP_PORT || port > MAX_TCP_PORT) {
    throw new EtfDailyImportError(
      `Invalid ${ENV_MYSQL_PORT} value: ${portRaw}`,
    );
  }

  return {
    host: host as string,
    port,
    user: user as string,
    password: password as string,
    database: database as string,
  };
}

async function openShanghaiMysqlConnection(
  config: MysqlEnvConfig,
  infileStreamFactory?: (requestedPath: string) => Readable,
): Promise<mysql.Connection> {
  const connection = await mysql.createConnection({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    timezone: SHANGHAI_MYSQL_TIMEZONE,
    dateStrings: true,
    ...(infileStreamFactory
      ? {
          flags: [MYSQL_LOCAL_FILES_FLAG],
          infileStreamFactory,
        }
      : {}),
  });
  await connection.query(SQL_SET_TIME_ZONE);
  return connection;
}

function readEtfParquetRows(inputPath: string): EtfDailyRawRow[] {
  if (!fs.existsSync(inputPath)) {
    throw new EtfDailyImportError(`Parquet input file not found: ${inputPath}`);
  }

  const df = pl.readParquet(inputPath);
  const columnSet = new Set(df.columns);
  const missingColumns = ETF_DAILY_REQUIRED_COLUMNS.filter(
    (col) => !columnSet.has(col),
  );
  if (missingColumns.length > 0) {
    throw new EtfDailyImportError(
      `Parquet missing required columns: [${missingColumns.join(', ')}]`,
    );
  }

  const tsCodes = df.getColumn(ETF_DAILY_REQUIRED_COLUMNS[0]).toArray();
  const tradeDates = df.getColumn(ETF_DAILY_REQUIRED_COLUMNS[1]).toArray();
  const opens = df.getColumn(ETF_DAILY_REQUIRED_COLUMNS[2]).toArray();
  const highs = df.getColumn(ETF_DAILY_REQUIRED_COLUMNS[1 + 2]).toArray();
  const lows = df.getColumn(ETF_DAILY_REQUIRED_COLUMNS[2 + 2]).toArray();
  const closes = df.getColumn(ETF_DAILY_REQUIRED_COLUMNS[2 + 2 + 1]).toArray();
  const vols = df.getColumn(ETF_DAILY_REQUIRED_COLUMNS[2 + 2 + 2]).toArray();
  const amounts = df
    .getColumn(ETF_DAILY_REQUIRED_COLUMNS[2 + 2 + 2 + 1])
    .toArray();
  const adjFactors = df
    .getColumn(ETF_DAILY_REQUIRED_COLUMNS[2 + 2 + 2 + 2])
    .toArray();

  const rowCount = tsCodes.length;
  const rows: EtfDailyRawRow[] = new Array(rowCount);
  for (let i = 0; i < rowCount; i += 1) {
    rows[i] = {
      ts_code: tsCodes[i],
      trade_date: tradeDates[i],
      open: opens[i],
      high: highs[i],
      low: lows[i],
      close: closes[i],
      vol: vols[i],
      amount: amounts[i],
      adj_factor: adjFactors[i],
    };
  }
  return rows;
}

function readEtfBasicNameMap(
  etfBasicPath?: string,
): ReadonlyMap<string, string> {
  const map = new Map<string, string>();
  if (!etfBasicPath) {
    return map;
  }
  if (!fs.existsSync(etfBasicPath)) {
    throw new EtfDailyImportError(
      `--etf-basic file not found: ${etfBasicPath}`,
    );
  }

  const df = etfBasicPath.toLowerCase().endsWith(PARQUET_EXTENSION)
    ? pl.readParquet(etfBasicPath)
    : pl.readCSV(etfBasicPath);
  const cols = new Set(df.columns);
  if (!cols.has(ETF_BASIC_TS_CODE_COL)) {
    throw new EtfDailyImportError(
      `--etf-basic file missing column ${ETF_BASIC_TS_CODE_COL}`,
    );
  }

  const nameArrays: unknown[][] = [];
  if (cols.has(ETF_BASIC_CSNAME_COL)) {
    nameArrays.push(df.getColumn(ETF_BASIC_CSNAME_COL).toArray());
  }
  if (cols.has(ETF_BASIC_CNAME_COL)) {
    nameArrays.push(df.getColumn(ETF_BASIC_CNAME_COL).toArray());
  }
  if (cols.has(ETF_BASIC_NAME_COL)) {
    nameArrays.push(df.getColumn(ETF_BASIC_NAME_COL).toArray());
  }
  if (nameArrays.length === 0) {
    return map;
  }

  const tsCodes = df.getColumn(ETF_BASIC_TS_CODE_COL).toArray();
  for (let i = 0; i < tsCodes.length; i += 1) {
    const rawCode = tsCodes[i];
    if (typeof rawCode !== 'string') {
      continue;
    }
    const classified = classifyEtfTsCode(rawCode);
    if (classified.kind !== ETF_TS_CODE_KINDS.ETF) {
      continue;
    }
    for (const colValues of nameArrays) {
      const rawName = colValues[i];
      if (typeof rawName !== 'string') {
        continue;
      }
      const trimmedName = rawName.trim();
      if (trimmedName) {
        map.set(classified.tsCode, trimmedName);
        break;
      }
    }
  }
  return map;
}

async function fetchSecurityIdByCode(
  connection: mysql.Connection,
): Promise<Map<string, number>> {
  const [rows] = await connection.query<SecurityIdCodeRow[]>(
    SQL_SELECT_SECURITIES,
  );
  const map = new Map<string, number>();
  for (const row of rows) {
    map.set(String(row.code), Number(row.id));
  }
  return map;
}

function buildVirtualSecurityMap(
  baseMap: ReadonlyMap<string, number>,
  rawRows: readonly EtfDailyRawRow[],
): Map<string, number> {
  const virtualMap = new Map(baseMap);
  let nextId = 1;
  for (const existingId of virtualMap.values()) {
    if (existingId >= nextId) {
      nextId = existingId + 1;
    }
  }
  const codes = new Set<string>();
  for (const row of rawRows) {
    const classified = classifyEtfTsCode(row.ts_code);
    if (classified.kind === ETF_TS_CODE_KINDS.ETF) {
      codes.add(classified.canonicalCode);
    }
  }
  const sortedCodes = [...codes].sort((a, b) => a.localeCompare(b));
  for (const code of sortedCodes) {
    if (!virtualMap.has(code)) {
      virtualMap.set(code, nextId);
      nextId += 1;
    }
  }
  return virtualMap;
}

async function registerMissingSecurities(
  connection: mysql.Connection,
  missing: readonly MissingEtfSecurity[],
  nameByTsCode: ReadonlyMap<string, string>,
): Promise<void> {
  await connection.beginTransaction();
  try {
    for (const item of missing) {
      const displayName = nameByTsCode.get(item.tsCode) ?? item.tsCode;
      await connection.execute(SQL_INSERT_MISSING_SECURITY, [
        item.canonicalCode,
        displayName,
        ACTIVE_STATUS_VALUE,
      ]);
      const [idRows] = await connection.execute<SecurityIdRow[]>(
        SQL_SELECT_SECURITY_ID_BY_CODE,
        [item.canonicalCode],
      );
      if (idRows.length === 0) {
        throw new EtfDailyImportError(
          `Failed to read back security id for ${item.canonicalCode}`,
        );
      }
      const securityId = Number(idRows[0].id);
      await connection.execute(SQL_INSERT_MISSING_QMT_CONFIG, [
        securityId,
        QMT_SOURCE_LITERAL,
        item.tsCode,
        DEFAULT_QMT_PRIORITY,
        ENABLED_FLAG_VALUE,
      ]);
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}

function isLocalInfileEnabled(raw: number | string | null): boolean {
  if (raw === null) {
    return false;
  }
  return (
    Number(raw) === 1 ||
    String(raw).trim().toUpperCase() === LOCAL_INFILE_ON_TEXT
  );
}

function assertPathWithinSecureFilePriv(
  serverInfilePath: string,
  secureFilePriv: string | null,
): string {
  if (secureFilePriv === null) {
    throw new EtfDailyImportError(
      'MySQL local_infile is OFF and secure_file_priv is NULL (server LOAD DATA INFILE disabled)',
    );
  }
  const resolvedServerPath = path.resolve(serverInfilePath);
  const trimmedPriv = secureFilePriv.trim();
  if (trimmedPriv.length > 0) {
    const resolvedPrivDir = path.resolve(trimmedPriv);
    const relative = path.relative(resolvedPrivDir, resolvedServerPath);
    if (
      relative.startsWith('..') ||
      path.isAbsolute(relative) ||
      relative.length === 0
    ) {
      throw new EtfDailyImportError(
        `--server-infile-path (${resolvedServerPath}) must reside inside @@GLOBAL.secure_file_priv (${resolvedPrivDir})`,
      );
    }
  }
  return resolvedServerPath;
}

function parseImportOptions(argv: readonly string[]): ImportCliOptions {
  const inputRaw = getArgValue(argv, CLI_FLAG_INPUT);
  if (!inputRaw) {
    throw new EtfDailyImportError('--input <path> is required for import');
  }
  const outDirRaw = getArgValue(argv, CLI_FLAG_OUT_DIR) ?? DEFAULT_OUT_DIR;
  const dryRun = argv.includes(CLI_FLAG_DRY_RUN);
  const offline = argv.includes(CLI_FLAG_OFFLINE);
  if (offline && !dryRun) {
    throw new EtfDailyImportError(
      '--offline can only be used together with --dry-run',
    );
  }
  const etfBasicRaw = getArgValue(argv, CLI_FLAG_ETF_BASIC);
  const serverInfileRaw = getArgValue(argv, CLI_FLAG_SERVER_INFILE_PATH);

  return {
    inputPath: path.resolve(resolveHome(inputRaw)),
    outDir: path.resolve(resolveHome(outDirRaw)),
    dryRun,
    offline,
    registerMissingSecurities: argv.includes(CLI_FLAG_REGISTER_MISSING),
    etfBasicPath: etfBasicRaw
      ? path.resolve(resolveHome(etfBasicRaw))
      : undefined,
    serverInfilePath: serverInfileRaw
      ? resolveHome(serverInfileRaw)
      : undefined,
  };
}

function parseReconcileOptions(argv: readonly string[]): ReconcileCliOptions {
  const fromRaw = getArgValue(argv, CLI_FLAG_FROM);
  const toRaw = getArgValue(argv, CLI_FLAG_TO);
  const lookbackRaw = getArgValue(argv, CLI_FLAG_LOOKBACK_DAYS);
  const priceTolRaw = getArgValue(argv, CLI_FLAG_PRICE_TOLERANCE);
  const volumeTolRaw = getArgValue(argv, CLI_FLAG_VOLUME_TOLERANCE);
  const codesRaw = getArgValue(argv, CLI_FLAG_CODES);

  const lookbackDays = lookbackRaw
    ? Number.parseInt(lookbackRaw, DECIMAL_RADIX)
    : DEFAULT_LOOKBACK_DAYS;
  if (!Number.isInteger(lookbackDays) || lookbackDays <= 0) {
    throw new EtfDailyImportError(
      `Invalid --lookback-days value: ${String(lookbackRaw)}`,
    );
  }

  const priceTolerance = priceTolRaw
    ? Number(priceTolRaw)
    : ETF_RECONCILE_DEFAULT_PRICE_TOLERANCE;
  if (!Number.isFinite(priceTolerance) || priceTolerance <= 0) {
    throw new EtfDailyImportError(
      `Invalid --price-tolerance value: ${String(priceTolRaw)}`,
    );
  }

  const volumeTolerance = volumeTolRaw
    ? Number(volumeTolRaw)
    : ETF_RECONCILE_DEFAULT_VOLUME_TOLERANCE;
  if (!Number.isFinite(volumeTolerance) || volumeTolerance <= 0) {
    throw new EtfDailyImportError(
      `Invalid --volume-tolerance value: ${String(volumeTolRaw)}`,
    );
  }

  const codes = codesRaw
    ? codesRaw
        .split(COMMA_SEPARATOR)
        .map((c) => c.trim())
        .filter((c) => c.length > 0)
    : undefined;

  return {
    from: fromRaw ? normalizeEtfTradeDate(fromRaw) : undefined,
    to: toRaw ? normalizeEtfTradeDate(toRaw) : undefined,
    lookbackDays,
    priceTolerance,
    volumeTolerance,
    codes,
  };
}

function subtractCalendarDays(isoDate: string, days: number): string {
  const ms = Date.parse(`${isoDate}T00:00:00.000Z`) - days * DAY_MS;
  const d = new Date(ms);
  const yyyy = String(d.getUTCFullYear()).padStart(YEAR_PAD_WIDTH, PAD_ZERO);
  const mm = String(d.getUTCMonth() + 1).padStart(
    TWO_DIGIT_PAD_WIDTH,
    PAD_ZERO,
  );
  const dd = String(d.getUTCDate()).padStart(TWO_DIGIT_PAD_WIDTH, PAD_ZERO);
  return `${yyyy}-${mm}-${dd}`;
}

async function runImportSubcommand(argv: readonly string[]): Promise<void> {
  const options = parseImportOptions(argv);
  const rawRows = readEtfParquetRows(options.inputPath);

  let connection: mysql.Connection | null = null;
  let allowedLocalInfilePath: string | null = null;

  try {
    let result: EtfDailyTransformResult;
    let missingSecuritiesSnapshot: readonly MissingEtfSecurity[] = [];

    if (options.offline) {
      const precheck = transformEtfDailyRows(rawRows, new Map());
      missingSecuritiesSnapshot = precheck.missingSecurities;
      const virtualMap = buildVirtualSecurityMap(new Map(), rawRows);
      result = transformEtfDailyRows(rawRows, virtualMap);
    } else {
      const mysqlConfig = loadMysqlEnvConfig();
      connection = await openShanghaiMysqlConnection(
        mysqlConfig,
        (requestedPath: string) => {
          if (
            allowedLocalInfilePath === null ||
            path.resolve(requestedPath) !== allowedLocalInfilePath
          ) {
            throw new EtfDailyImportError(
              `Disallowed LOCAL INFILE path requested: ${requestedPath}`,
            );
          }
          return fs.createReadStream(allowedLocalInfilePath);
        },
      );

      let securityMap = await fetchSecurityIdByCode(connection);
      result = transformEtfDailyRows(rawRows, securityMap);
      missingSecuritiesSnapshot = result.missingSecurities;

      if (result.missingSecurities.length > 0) {
        if (!options.registerMissingSecurities) {
          console.error(
            `[etf-daily-import] Missing ${result.missingSecurities.length} ETF(s) in securities table:`,
          );
          for (const missing of result.missingSecurities) {
            console.error(`  - ${missing.canonicalCode} (${missing.tsCode})`);
          }
          throw new EtfDailyImportError(
            'Aborted: unregistered ETFs present. Re-run with --register-missing-securities to insert them.',
          );
        }

        if (options.dryRun) {
          const virtualMap = buildVirtualSecurityMap(securityMap, rawRows);
          result = transformEtfDailyRows(rawRows, virtualMap);
        } else {
          const nameMap = readEtfBasicNameMap(options.etfBasicPath);
          await registerMissingSecurities(
            connection,
            result.missingSecurities,
            nameMap,
          );
          securityMap = await fetchSecurityIdByCode(connection);
          result = transformEtfDailyRows(rawRows, securityMap);
          if (result.missingSecurities.length > 0) {
            throw new EtfDailyImportError(
              `Missing securities remain after registration: ${result.missingSecurities.map((m) => m.canonicalCode).join(', ')}`,
            );
          }
        }
      }
    }

    fs.mkdirSync(options.outDir, { recursive: true });
    const resolvedCsvPath = path.resolve(options.outDir, CSV_FILENAME);
    const resolvedManifestPath = path.resolve(
      options.outDir,
      MANIFEST_FILENAME,
    );

    const csvPayload =
      result.rows.length > 0
        ? `${result.rows.map(formatEtfDailyCsvLine).join(NEWLINE)}${NEWLINE}`
        : '';
    fs.writeFileSync(resolvedCsvPath, csvPayload, 'utf8');

    const manifest = {
      generatedAt: new Date().toISOString(),
      inputPath: options.inputPath,
      csvPath: resolvedCsvPath,
      dryRun: options.dryRun,
      offline: options.offline,
      registerMissingSecurities: options.registerMissingSecurities,
      missingSecurities: missingSecuritiesSnapshot,
      outputRowCount: result.rows.length,
      summary: result.summary,
    };
    fs.writeFileSync(
      resolvedManifestPath,
      JSON.stringify(manifest, null, JSON_INDENT),
      'utf8',
    );

    console.log(
      `[etf-daily-import] dryRun=${options.dryRun} offline=${options.offline} ` +
        `inputRows=${result.summary.inputRows} validRows=${result.summary.validRows} ` +
        `skippedInvalidCode=${result.summary.skippedInvalidCodeRows} ` +
        `skippedNonEtf=${result.summary.skippedNonEtfRows} ` +
        `skippedKnownMissing=${result.summary.skippedKnownMissingTotal} ` +
        `skippedZeroOhlc=${result.summary.skippedZeroOhlcRows} ` +
        `repairedAdj=${result.summary.repairedAdjFactorRows} ` +
        `skippedUnrepairableAdj=${result.summary.skippedUnrepairableAdjFactorRows} ` +
        `skippedEmptySecurities=${result.summary.skippedEmptySecurities.length} ` +
        `securities=${result.summary.securityCount} csv=${resolvedCsvPath}`,
    );

    if (options.dryRun) {
      return;
    }

    if (!connection) {
      throw new EtfDailyImportError('MySQL connection is not initialized');
    }

    await connection.query(SQL_CREATE_STAGING_TABLE);
    const [probeRows] = await connection.query<InfileProbeRow[]>(
      SQL_PROBE_INFILE_SETTINGS,
    );
    const probe = probeRows[0];
    const localInfileOn = isLocalInfileEnabled(probe?.localInfile ?? null);
    const secureFilePriv = probe?.secureFilePriv ?? null;

    if (localInfileOn) {
      allowedLocalInfilePath = resolvedCsvPath;
      try {
        await connection.query(SQL_LOAD_DATA_LOCAL_STAGING, [resolvedCsvPath]);
      } finally {
        allowedLocalInfilePath = null;
      }
    } else if (options.serverInfilePath) {
      const validatedServerPath = assertPathWithinSecureFilePriv(
        options.serverInfilePath,
        secureFilePriv,
      );
      await connection.query(SQL_LOAD_DATA_SERVER_STAGING, [
        validatedServerPath,
      ]);
    } else {
      const targetDir =
        secureFilePriv && secureFilePriv.trim().length > 0
          ? secureFilePriv.trim()
          : DEFAULT_MYSQL_FILES_DIR;
      const targetFile = path.join(targetDir, CSV_FILENAME);
      throw new EtfDailyImportError(
        `MySQL @@GLOBAL.local_infile is OFF. Copy ${resolvedCsvPath} into ${targetDir} and re-run with --server-infile-path ${targetFile}`,
      );
    }

    await connection.beginTransaction();
    try {
      await connection.query(SQL_UPSERT_FROM_STAGING);
      await connection.commit();
    } catch (error) {
      await connection.rollback();
      throw error;
    }

    const [stagingRows] =
      await connection.query<StagingCountRow[]>(SQL_COUNT_STAGING);
    const stagedCount = Number(stagingRows[0]?.stagedCount ?? 0);
    if (stagedCount !== result.rows.length) {
      throw new EtfDailyImportError(
        `Postflight mismatch: stg_etf_daily_k stagedCount=${stagedCount} !== expected=${result.rows.length}`,
      );
    }

    const [topologyRows] = await connection.query<TopologyAuditRow[]>(
      SQL_AUDIT_TOPOLOGY,
      [VENDOR_SOURCE_LITERAL, DAILY_PERIOD_VALUE],
    );
    const invalidTopologyCount = Number(
      topologyRows[0]?.invalidTopologyCount ?? 0,
    );
    if (invalidTopologyCount !== 0) {
      throw new EtfDailyImportError(
        `Postflight topology audit failed: ${invalidTopologyCount} invalid vendor_a daily bars`,
      );
    }

    console.log(
      `[etf-daily-import] committed rows=${stagedCount} topologyViolations=${invalidTopologyCount}`,
    );
  } finally {
    if (connection) {
      await connection.end();
    }
  }
}

async function runReconcileSubcommand(argv: readonly string[]): Promise<void> {
  const options = parseReconcileOptions(argv);
  const mysqlConfig = loadMysqlEnvConfig();
  const connection = await openShanghaiMysqlConnection(mysqlConfig);

  try {
    let toDate = options.to;
    if (!toDate) {
      const [maxRows] = await connection.query<MaxOverlapDateRow[]>(
        SQL_SELECT_MAX_OVERLAP_DATE,
        [VENDOR_SOURCE_LITERAL, QMT_SOURCE_LITERAL, DAILY_PERIOD_VALUE],
      );
      const maxDate = maxRows[0]?.maxDate;
      if (!maxDate) {
        throw new EtfDailyImportError(
          'No overlapping vendor_a and qmt daily bars found in k table',
        );
      }
      toDate = maxDate;
    }

    const fromDate =
      options.from ?? subtractCalendarDays(toDate, options.lookbackDays);

    const queryParams: Array<string | number> = [
      VENDOR_SOURCE_LITERAL,
      QMT_SOURCE_LITERAL,
      DAILY_PERIOD_VALUE,
      `${fromDate}${WALL_CLOCK_MIDNIGHT_SUFFIX}`,
      `${toDate}${WALL_CLOCK_MIDNIGHT_SUFFIX}`,
    ];

    let sql = SQL_SELECT_OVERLAP_BARS_PREFIX;
    if (options.codes && options.codes.length > 0) {
      const placeholders = options.codes
        .map(() => SQL_PLACEHOLDER)
        .join(COMMA_SEPARATOR);
      sql = `${sql}${SQL_CODE_FILTER_PREFIX}${placeholders}${SQL_CODE_FILTER_SUFFIX}`;
      queryParams.push(...options.codes);
    }
    sql = `${sql}${SQL_OVERLAP_ORDER_SUFFIX}`;

    const [rows] = await connection.query<OverlapBarQueryRow[]>(
      sql,
      queryParams,
    );

    const vendorBars: EtfReconcileBarInput[] = [];
    const qmtBars: EtfReconcileBarInput[] = [];

    for (const row of rows) {
      vendorBars.push({
        canonicalCode: String(row.canonicalCode),
        tradeDate: String(row.tradeDate),
        open: Number(row.vendorOpen),
        high: Number(row.vendorHigh),
        low: Number(row.vendorLow),
        close: Number(row.vendorClose),
        volume: Number(row.vendorVolume),
        amount: Number(row.vendorAmount),
      });
      qmtBars.push({
        canonicalCode: String(row.canonicalCode),
        tradeDate: String(row.tradeDate),
        open: Number(row.qmtOpen),
        high: Number(row.qmtHigh),
        low: Number(row.qmtLow),
        close: Number(row.qmtClose),
        volume: Number(row.qmtVolume),
        amount: Number(row.qmtAmount),
      });
    }

    const report = reconcileVendorAgainstQmt(vendorBars, qmtBars, {
      priceTolerance: options.priceTolerance,
      volumeTolerance: options.volumeTolerance,
    });

    console.log(
      JSON.stringify(
        {
          window: { fromDate, toDate },
          ...report,
        },
        null,
        JSON_INDENT,
      ),
    );

    if (!report.passed) {
      process.exitCode = 1;
    }
  } finally {
    await connection.end();
  }
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === DOUBLE_DASH_PREFIX ? rawArgs.slice(1) : rawArgs;
  const subcommand = args[0];
  const rest = args.slice(1);

  if (subcommand === SUBCOMMAND_IMPORT) {
    await runImportSubcommand(rest);
    return;
  }
  if (subcommand === SUBCOMMAND_RECONCILE) {
    await runReconcileSubcommand(rest);
    return;
  }

  throw new EtfDailyImportError(
    `Usage: pnpm data:etf-daily-import -- <${SUBCOMMAND_IMPORT}|${SUBCOMMAND_RECONCILE}> [options]`,
  );
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[etf-daily-import] ERROR: ${message}`);
  process.exitCode = 1;
});
