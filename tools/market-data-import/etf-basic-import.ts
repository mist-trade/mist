#!/usr/bin/env node
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as mysql from 'mysql2/promise';
import pl from 'nodejs-polars';
import {
  ETF_BASIC_FIELD_NAMES,
  ETF_BASIC_OPTIONAL_COLUMNS,
  ETF_BASIC_REQUIRED_COLUMNS,
  ETF_TS_CODE_KINDS,
  EtfBasicImportError,
  classifyEtfTsCode,
  transformEtfBasicRows,
  type EtfBasicRawRow,
  type EtfBasicTransformResult,
  type MissingEtfBasicSecurity,
  type NormalizedEtfMetadataRow,
} from '@app/market-data';
import { DataSource } from '@app/shared-data';

const CLI_FLAG_INPUT = 'input';
const CLI_FLAG_OUT_DIR = 'out-dir';
const CLI_FLAG_DRY_RUN = '--dry-run';
const CLI_FLAG_OFFLINE = '--offline';
const CLI_FLAG_REGISTER_MISSING = '--register-missing-securities';

const DEFAULT_OUT_DIR = '/tmp/mist-etf-basic-import';
const MANIFEST_FILENAME = 'etf_basic_manifest.json';
const UPSERT_BATCH_SIZE = 500;
const DEFAULT_MYSQL_PORT = '3306';
const MIN_TCP_PORT = 1;
const MAX_TCP_PORT = 65_535;
const DECIMAL_RADIX = 10;
const JSON_INDENT = 2;
const HOME_PREFIX = '~';
const DOUBLE_DASH_PREFIX = '--';
const EQUAL_SIGN = '=';
const PARQUET_EXTENSION = '.parquet';
const SHANGHAI_MYSQL_TIMEZONE = '+08:00';
const QMT_SOURCE_LITERAL = DataSource.QMT;
const DEFAULT_QMT_PRIORITY = 10;
const ACTIVE_STATUS_VALUE = 1;
const ENABLED_FLAG_VALUE = 1;
const UTF8_ENCODING = 'utf8';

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
const SQL_UPSERT_ETF_METADATA_PREFIX = `
INSERT INTO \`etf_metadata\` (
  \`security_id\`, \`ts_code\`, \`csname\`, \`cname\`, \`etf_type\`,
  \`asset_class\`, \`tracking_index_code\`, \`tracking_index_name\`, \`theme_group\`,
  \`setup_date\`, \`list_date\`, \`list_status\`, \`exchange\`,
  \`mgr_name\`, \`custod_name\`, \`mgt_fee\`
) VALUES 
`.trim();
const SQL_UPSERT_ETF_METADATA_ROW_PLACEHOLDERS =
  '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
const SQL_VALUES_SEPARATOR = ', ';
const SQL_UPSERT_ETF_METADATA_SUFFIX = `
 ON DUPLICATE KEY UPDATE
  \`security_id\` = VALUES(\`security_id\`),
  \`ts_code\` = VALUES(\`ts_code\`),
  \`csname\` = VALUES(\`csname\`),
  \`cname\` = VALUES(\`cname\`),
  \`etf_type\` = VALUES(\`etf_type\`),
  \`asset_class\` = VALUES(\`asset_class\`),
  \`tracking_index_code\` = VALUES(\`tracking_index_code\`),
  \`tracking_index_name\` = VALUES(\`tracking_index_name\`),
  \`theme_group\` = VALUES(\`theme_group\`),
  \`setup_date\` = VALUES(\`setup_date\`),
  \`list_date\` = VALUES(\`list_date\`),
  \`list_status\` = VALUES(\`list_status\`),
  \`exchange\` = VALUES(\`exchange\`),
  \`mgr_name\` = VALUES(\`mgr_name\`),
  \`custod_name\` = VALUES(\`custod_name\`),
  \`mgt_fee\` = VALUES(\`mgt_fee\`)
`.trimEnd();
const SQL_COUNT_ETF_METADATA =
  'SELECT COUNT(*) AS totalCount FROM `etf_metadata`';

interface MysqlEnvConfig {
  readonly host: string;
  readonly port: number;
  readonly user: string;
  readonly password: string;
  readonly database: string;
}

interface EtfBasicCliOptions {
  readonly inputPath: string;
  readonly outDir: string;
  readonly dryRun: boolean;
  readonly offline: boolean;
  readonly registerMissingSecurities: boolean;
}

interface SecurityIdCodeRow extends mysql.RowDataPacket {
  readonly id: number;
  readonly code: string;
}

interface SecurityIdRow extends mysql.RowDataPacket {
  readonly id: number;
}

interface EtfMetadataCountRow extends mysql.RowDataPacket {
  readonly totalCount: number;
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

function parseCliOptions(argv: readonly string[]): EtfBasicCliOptions {
  const inputRaw = getArgValue(argv, CLI_FLAG_INPUT);
  if (!inputRaw) {
    throw new EtfBasicImportError('--input <path> is required');
  }
  const outDirRaw = getArgValue(argv, CLI_FLAG_OUT_DIR) ?? DEFAULT_OUT_DIR;
  const dryRun = argv.includes(CLI_FLAG_DRY_RUN);
  const offline = argv.includes(CLI_FLAG_OFFLINE);
  if (offline && !dryRun) {
    throw new EtfBasicImportError(
      '--offline can only be used together with --dry-run',
    );
  }

  return {
    inputPath: path.resolve(resolveHome(inputRaw)),
    outDir: path.resolve(resolveHome(outDirRaw)),
    dryRun,
    offline,
    registerMissingSecurities: argv.includes(CLI_FLAG_REGISTER_MISSING),
  };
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
    throw new EtfBasicImportError(
      `Missing required MySQL environment variables: ${missing.join(', ')}`,
    );
  }

  const port = Number.parseInt(portRaw, DECIMAL_RADIX);
  if (!Number.isInteger(port) || port < MIN_TCP_PORT || port > MAX_TCP_PORT) {
    throw new EtfBasicImportError(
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
): Promise<mysql.Connection> {
  const connection = await mysql.createConnection({
    host: config.host,
    port: config.port,
    user: config.user,
    password: config.password,
    database: config.database,
    timezone: SHANGHAI_MYSQL_TIMEZONE,
    dateStrings: true,
  });
  await connection.query(SQL_SET_TIME_ZONE);
  return connection;
}

function getOptionalColumnArray(
  df: pl.DataFrame,
  columnSet: ReadonlySet<string>,
  colName: string,
): unknown[] | null {
  return columnSet.has(colName) ? df.getColumn(colName).toArray() : null;
}

function readEtfBasicFileRows(inputPath: string): EtfBasicRawRow[] {
  if (!fs.existsSync(inputPath)) {
    throw new EtfBasicImportError(`Input file not found: ${inputPath}`);
  }

  const df = inputPath.toLowerCase().endsWith(PARQUET_EXTENSION)
    ? pl.readParquet(inputPath)
    : pl.readCSV(inputPath);
  const columnSet = new Set(df.columns);
  const missingColumns = ETF_BASIC_REQUIRED_COLUMNS.filter(
    (col) => !columnSet.has(col),
  );
  if (missingColumns.length > 0) {
    throw new EtfBasicImportError(
      `Input missing required columns: [${missingColumns.join(', ')}]`,
    );
  }

  const [
    tsCodeColName,
    cnameColName,
    etfTypeColName,
    listDateColName,
    setupDateColName,
  ] = ETF_BASIC_REQUIRED_COLUMNS;
  const [
    csnameColName,
    extnameColName,
    indexCodeColName,
    indexNameColName,
    listStatusColName,
    exchangeColName,
    mgrNameColName,
    custodNameColName,
    mgtFeeColName,
  ] = ETF_BASIC_OPTIONAL_COLUMNS;

  const tsCodes = df.getColumn(tsCodeColName).toArray();
  const cnames = df.getColumn(cnameColName).toArray();
  const etfTypes = df.getColumn(etfTypeColName).toArray();
  const listDates = df.getColumn(listDateColName).toArray();
  const setupDates = df.getColumn(setupDateColName).toArray();

  const csnames = getOptionalColumnArray(df, columnSet, csnameColName);
  const extnames = getOptionalColumnArray(df, columnSet, extnameColName);
  const indexCodes = getOptionalColumnArray(df, columnSet, indexCodeColName);
  const indexNames = getOptionalColumnArray(df, columnSet, indexNameColName);
  const listStatuses = getOptionalColumnArray(df, columnSet, listStatusColName);
  const exchanges = getOptionalColumnArray(df, columnSet, exchangeColName);
  const mgrNames = getOptionalColumnArray(df, columnSet, mgrNameColName);
  const custodNames = getOptionalColumnArray(df, columnSet, custodNameColName);
  const mgtFees = getOptionalColumnArray(df, columnSet, mgtFeeColName);

  const rowCount = tsCodes.length;
  const rows: EtfBasicRawRow[] = new Array(rowCount);
  for (let i = 0; i < rowCount; i += 1) {
    rows[i] = {
      [ETF_BASIC_FIELD_NAMES.TS_CODE]: tsCodes[i],
      [ETF_BASIC_FIELD_NAMES.CNAME]: cnames[i],
      [ETF_BASIC_FIELD_NAMES.ETF_TYPE]: etfTypes[i],
      list_date: listDates[i],
      setup_date: setupDates[i],
      [ETF_BASIC_FIELD_NAMES.CSNAME]: csnames ? csnames[i] : null,
      extname: extnames ? extnames[i] : null,
      [ETF_BASIC_FIELD_NAMES.INDEX_CODE]: indexCodes ? indexCodes[i] : null,
      [ETF_BASIC_FIELD_NAMES.INDEX_NAME]: indexNames ? indexNames[i] : null,
      [ETF_BASIC_FIELD_NAMES.LIST_STATUS]: listStatuses
        ? listStatuses[i]
        : null,
      exchange: exchanges ? exchanges[i] : null,
      [ETF_BASIC_FIELD_NAMES.MGR_NAME]: mgrNames ? mgrNames[i] : null,
      [ETF_BASIC_FIELD_NAMES.CUSTOD_NAME]: custodNames ? custodNames[i] : null,
      mgt_fee: mgtFees ? mgtFees[i] : null,
    };
  }
  return rows;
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
  rawRows: readonly EtfBasicRawRow[],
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
  missing: readonly MissingEtfBasicSecurity[],
): Promise<void> {
  await connection.beginTransaction();
  try {
    for (const item of missing) {
      await connection.execute(SQL_INSERT_MISSING_SECURITY, [
        item.canonicalCode,
        item.displayName,
        ACTIVE_STATUS_VALUE,
      ]);
      const [idRows] = await connection.execute<SecurityIdRow[]>(
        SQL_SELECT_SECURITY_ID_BY_CODE,
        [item.canonicalCode],
      );
      if (idRows.length === 0) {
        throw new EtfBasicImportError(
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

async function upsertMetadataBatches(
  connection: mysql.Connection,
  rows: readonly NormalizedEtfMetadataRow[],
): Promise<void> {
  if (rows.length === 0) {
    return;
  }
  await connection.beginTransaction();
  try {
    for (let i = 0; i < rows.length; i += UPSERT_BATCH_SIZE) {
      const batch = rows.slice(i, i + UPSERT_BATCH_SIZE);
      const valueClauses: string[] = [];
      const params: unknown[] = [];

      for (const row of batch) {
        valueClauses.push(SQL_UPSERT_ETF_METADATA_ROW_PLACEHOLDERS);
        params.push(
          row.securityId,
          row.tsCode,
          row.csname,
          row.cname,
          row.etfType,
          row.assetClass,
          row.trackingIndexCode,
          row.trackingIndexName,
          row.themeGroup,
          row.setupDate,
          row.listDate,
          row.listStatus,
          row.exchange,
          row.mgrName,
          row.custodName,
          row.mgtFee,
        );
      }

      const sql = `${SQL_UPSERT_ETF_METADATA_PREFIX} ${valueClauses.join(SQL_VALUES_SEPARATOR)}${SQL_UPSERT_ETF_METADATA_SUFFIX}`;
      await connection.execute(sql, params);
    }
    await connection.commit();
  } catch (error) {
    await connection.rollback();
    throw error;
  }
}

async function main(): Promise<void> {
  const rawArgs = process.argv.slice(2);
  const args = rawArgs[0] === DOUBLE_DASH_PREFIX ? rawArgs.slice(1) : rawArgs;
  const options = parseCliOptions(args);
  const rawRows = readEtfBasicFileRows(options.inputPath);

  let connection: mysql.Connection | null = null;
  try {
    let result: EtfBasicTransformResult;
    let missingSecuritiesSnapshot: readonly MissingEtfBasicSecurity[] = [];
    let dbMetadataRowCount: number | null = null;

    if (options.offline) {
      const precheck = transformEtfBasicRows(rawRows, new Map());
      missingSecuritiesSnapshot = precheck.missingSecurities;
      const virtualMap = buildVirtualSecurityMap(new Map(), rawRows);
      result = transformEtfBasicRows(rawRows, virtualMap);
    } else {
      const mysqlConfig = loadMysqlEnvConfig();
      connection = await openShanghaiMysqlConnection(mysqlConfig);
      let securityMap = await fetchSecurityIdByCode(connection);
      result = transformEtfBasicRows(rawRows, securityMap);
      missingSecuritiesSnapshot = result.missingSecurities;

      if (result.missingSecurities.length > 0) {
        if (options.dryRun && options.registerMissingSecurities) {
          const virtualMap = buildVirtualSecurityMap(securityMap, rawRows);
          result = transformEtfBasicRows(rawRows, virtualMap);
        } else if (!options.registerMissingSecurities) {
          console.error(
            `[etf-basic-import] Missing ${result.missingSecurities.length} ETF(s) in securities table:`,
          );
          for (const missing of result.missingSecurities) {
            console.error(
              `  - ${missing.canonicalCode} (${missing.tsCode}) ${missing.displayName}`,
            );
          }
          throw new EtfBasicImportError(
            'Aborted: unregistered ETFs present. Re-run with --register-missing-securities to insert them.',
          );
        } else {
          await registerMissingSecurities(connection, result.missingSecurities);
          securityMap = await fetchSecurityIdByCode(connection);
          result = transformEtfBasicRows(rawRows, securityMap);
          if (result.missingSecurities.length > 0) {
            throw new EtfBasicImportError(
              `Missing securities remain after registration: ${result.missingSecurities.map((m) => m.canonicalCode).join(', ')}`,
            );
          }
        }
      }

      if (!options.dryRun) {
        await upsertMetadataBatches(connection, result.rows);
        const [countRows] = await connection.query<EtfMetadataCountRow[]>(
          SQL_COUNT_ETF_METADATA,
        );
        dbMetadataRowCount = Number(countRows[0]?.totalCount ?? 0);
      }
    }

    fs.mkdirSync(options.outDir, { recursive: true });
    const manifestPath = path.resolve(options.outDir, MANIFEST_FILENAME);
    const manifest = {
      generatedAt: new Date().toISOString(),
      inputPath: options.inputPath,
      dryRun: options.dryRun,
      offline: options.offline,
      registerMissingSecurities: options.registerMissingSecurities,
      missingSecurities: missingSecuritiesSnapshot,
      outputRowCount: result.rows.length,
      dbMetadataRowCount,
      summary: result.summary,
    };
    fs.writeFileSync(
      manifestPath,
      JSON.stringify(manifest, null, JSON_INDENT),
      UTF8_ENCODING,
    );

    console.log(
      `[etf-basic-import] dryRun=${options.dryRun} offline=${options.offline} ` +
        `inputRows=${result.summary.inputRows} validEtfRows=${result.summary.validEtfRows} ` +
        `skippedInvalidCode=${result.summary.skippedInvalidCodeRows} ` +
        `skippedNonEtf=${result.summary.skippedNonEtfRows} ` +
        `nullListDateRows=${result.summary.nullListDateRows} ` +
        `fallbackTrackingIndexRows=${result.summary.fallbackTrackingIndexRows} ` +
        `outputRows=${result.rows.length} manifest=${manifestPath}`,
    );
  } finally {
    if (connection) {
      await connection.end();
    }
  }
}

main().catch((error: unknown) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[etf-basic-import] ERROR: ${message}`);
  process.exitCode = 1;
});
