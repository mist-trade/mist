export const PANEL_COLUMNS = Object.freeze({
  TIMESTAMP_MS: 'timestampMs',
  SECURITY_CODE: 'securityCode',
  OPEN: 'open',
  HIGH: 'high',
  LOW: 'low',
  CLOSE: 'close',
  VOLUME: 'volume',
  AMOUNT: 'amount',
  ADJ_FACTOR: 'adjFactor',
  IS_SUSPENDED: 'isSuspended',
  TRADABLE_MASK: 'tradableMask',
  LISTED_TRADING_DAYS: 'listedTradingDays',
  AVG_AMOUNT_20: 'avgAmount20',
} as const);

export const PANEL_INTERNAL_COLUMNS = Object.freeze({
  SEC_IDX: '_secIdx',
  ROW_IDX: '_rowIdx',
  RUN_START: '_runStart',
  TS_TRACK_KEY: '_tsTrackKey',
  LIST_DATE_MS: '_listDateMs',
  ASSET_CLASS_ALLOWED: '_assetClassAllowed',
  BASE_TRADABLE: '_baseTradable',
  ELIGIBLE_AMOUNT: '_eligibleAmount',
  TRACK_RANK: '_trackRank',
  ROW_NUM: '_rowNum',
  PREV_CLOSE: '_prevClose',
  TR_12: '_tr12',
  TR_3: '_tr3',
  TRUE_RANGE: '_tr',
  TRUE_RANGE_TALIB: '_trTalib',
  TR_SMA: '_trSma',
  TR_SEED: '_trSeed',
  EMA_AMOUNT: '_emaAmount',
  EMA_VOLUME: '_emaVolume',
  SHIFTED_CLOSE: '_shiftedClose',
  SHIFTED_DOWN_VOL: '_shiftedDownVol',
  CS_MEAN: '_csMean',
  CS_STD: '_csStd',
} as const);

export const PANEL_PERIODS = Object.freeze({
  DAILY: 1440,
  FIVE_MIN: 5,
} as const);

export const PANEL_DEFAULT_SOURCE_PRIORITY = Object.freeze([
  'qmt',
  'vendor_a',
  'tdx',
] as const);

export const PANEL_TRADABLE_DEFAULTS = Object.freeze({
  MIN_LISTED_TRADING_DAYS: 60,
  AVG_AMOUNT_WINDOW: 20,
  MIN_AVG_AMOUNT_CNY: 50_000_000,
  MAX_SECURITIES_PER_TRACK: 1,
  REQUIRE_POSITIVE_TURNOVER: true,
} as const);

export const PANEL_BIT_PACKING = Object.freeze({
  MS_PER_MINUTE: 60_000n,
  MAX_TRACK_GROUP_COUNT: 65_536,
  TRACK_KEY_MULTIPLIER: 65_536n,
} as const);

export const PANEL_ASSET_CLASSES = Object.freeze([
  'SECTOR_ETF',
  'BROAD_ETF',
  'BOND_ETF',
  'MONEY_ETF',
  'COMMODITY_ETF',
  'CROSS_BORDER_ETF',
  'OTHER_ETF',
] as const);

export const PANEL_ASSET_CLASS_SET: ReadonlySet<string> = new Set(
  PANEL_ASSET_CLASSES,
);

export const PANEL_CACHE_DEFAULTS = Object.freeze({
  SCHEMA_VERSION: 'v2',
  RELATIVE_DIR: '.data/panel-cache',
  PARQUET_EXT: '.parquet',
  META_EXT: '.meta.json',
  TMP_INFIX: '.tmp.',
  HASH_HEX_LENGTH: 32,
  ADAPTER_MYSQL: 'mysql',
  ADAPTER_LOCAL_FIXTURE: 'local_fixture',
  HASH_ALGORITHM: 'sha256',
  HEX_ENCODING: 'hex',
  UTF8_ENCODING: 'utf8',
  NONCE_RADIX: 36,
  NONCE_SLICE_START: 2,
  EMPTY_WATERMARK: '0:0:0:0',
} as const);

export const PANEL_MYSQL_DEFAULTS = Object.freeze({
  TIME_ZONE_OFFSET: '+08:00',
  SQL_SET_TIME_ZONE: "SET time_zone = '+08:00'",
  WALL_CLOCK_FORMAT: 'yyyy-MM-dd HH:mm:ss',
  HOLDING_BATCH_SIZE: 64,
  IDENTITY_ADJ_FACTOR: 1.0,
  DEFAULT_PORT: 3306,
  DEFAULT_POOL_LIMIT: 4,
  QMT_SOURCE: 'qmt',
  COMPLETE_BAR_TYPE: 'complete',
  MILLISECOND_FACTOR: 1_000,
  ONE_MILLISECOND: 1,
  DEDUP_UNSET_SENTINEL: -1,
} as const);

export const PANEL_MYSQL_DAILY_ROW_COLS = Object.freeze({
  SECURITY_ID: 0,
  SOURCE: 1,
  TIMESTAMP_MS: 2,
  OPEN: 3,
  HIGH: 4,
  LOW: 5,
  CLOSE: 6,
  VOLUME: 7,
  AMOUNT: 8,
  SUSPEND_FLAG: 9,
} as const);

export const PANEL_MASK_SENTINELS = Object.freeze({
  NO_LIST_DATE_MS: -1n,
  LIST_DATE_PATTERN: /^\d{4}-\d{2}-\d{2}$/,
  SHANGHAI_MIDNIGHT_SUFFIX: 'T00:00:00+08:00',
  ZERO_FLOAT: 0.0,
  NEUTRAL_CLV: 0.5,
  DEFAULT_EWM_MIN_PERIODS: 1,
  DEFAULT_STD_DDOF: 1,
  POPULATION_STD_DDOF: 0,
  ORDINAL_RANK_METHOD: 'ordinal',
  INTERNAL_COL_PREFIX: '_',
} as const);

export const PANEL_FEATURE_KINDS = Object.freeze({
  EMA: 'ema',
  ATR: 'atr',
  CYC: 'cyc',
  ROLLING_MEAN: 'rolling_mean',
  ROLLING_STD: 'rolling_std',
  ROLLING_MAX: 'rolling_max',
  ROLLING_MIN: 'rolling_min',
  ROLLING_SUM: 'rolling_sum',
  DOWN_BAR_MAX_VOLUME: 'down_bar_max_volume',
  CLV: 'clv',
  SHIFT: 'shift',
  RETURN_N: 'return_n',
  LISTED_DAYS: 'listed_days',
  CS_RANK: 'cs_rank',
  CS_ZSCORE: 'cs_zscore',
} as const);

export const PANEL_ATR_INIT_MODES = Object.freeze({
  EWM: 'ewm',
  WILDER_SMA: 'wilder_sma',
} as const);

export const PANEL_SOURCE_KINDS = Object.freeze({
  PRIORITY: 'priority',
  PROVIDER: 'provider',
  POLICY: 'policy',
} as const);

export const PANEL_FIXTURE_DEFAULTS = Object.freeze({
  DAILY_PARQUET: 'daily.parquet',
  DAILY_JSON: 'daily.json',
  INTRADAY_5M_PARQUET: 'intraday_5m.parquet',
  INTRADAY_5M_JSON: 'intraday_5m.json',
  DEFAULT_FIXTURE_ID: 'memory',
  COMPLETE_BAR_TYPE: 'complete',
} as const);

export const PANEL_SQL_FRAGMENTS = Object.freeze({
  PLACEHOLDER: '?',
  PLACEHOLDER_SEP: ', ',
  DISJUNCTION_SEP: ' OR ',
  UPPER_INCLUSIVE_OP: '<=',
  UPPER_EXCLUSIVE_OP: '<',
  SELECT_SECURITIES_PREFIX:
    'SELECT `id`, `code` FROM `securities` WHERE `code` IN (',
  SELECT_SECURITIES_WITH_META_PREFIX:
    "SELECT s.`id`, s.`code`, DATE_FORMAT(m.`list_date`, '%Y-%m-%d'), m.`tracking_index_code`, m.`asset_class`, m.`theme_group` FROM `securities` s LEFT JOIN `etf_metadata` m ON m.`security_id` = s.`id` WHERE s.`code` IN (",
  SELECT_SECURITIES_SUFFIX: ')',
  SELECT_DAILY_PREFIX:
    "SELECT k.security_id, k.source, CAST(UNIX_TIMESTAMP(k.timestamp) AS SIGNED) * 1000 AS ts_ms, CAST(k.open AS DOUBLE), CAST(k.high AS DOUBLE), CAST(k.low AS DOUBLE), CAST(k.close AS DOUBLE), CAST(COALESCE(k.volume, 0) AS DOUBLE), CAST(COALESCE(k.amount, 0) AS DOUBLE), q.suspend_flag FROM k LEFT JOIN k_extensions_qmt q ON q.k_id = k.id AND k.source = 'qmt' WHERE k.security_id IN (",
  DAILY_PROVIDER_SUFFIX:
    ') AND k.source = ? AND k.period = ? AND k.timestamp >= ? AND k.timestamp <= ? ORDER BY k.security_id ASC, k.timestamp ASC',
  DAILY_PRIORITY_MID: ') AND k.source IN (',
  DAILY_PRIORITY_ORDER_MID:
    ') AND k.period = ? AND k.timestamp >= ? AND k.timestamp <= ? ORDER BY k.security_id ASC, k.timestamp ASC, FIELD(k.source, ',
  ORDER_FIELD_SUFFIX: ') ASC',
  DAILY_POLICY_MID:
    ') AND k.source = ? AND k.period = ? AND k.timestamp >= ? AND k.timestamp ',
  DAILY_POLICY_END: ' ? ORDER BY k.security_id ASC, k.timestamp ASC',
  SELECT_WATERMARK_PREFIX:
    'SELECT COUNT(*), COALESCE(CAST(UNIX_TIMESTAMP(MIN(k.timestamp)) AS SIGNED) * 1000, 0), COALESCE(CAST(UNIX_TIMESTAMP(MAX(k.timestamp)) AS SIGNED) * 1000, 0), COALESCE(CAST(UNIX_TIMESTAMP(MAX(k.updated_at)) AS SIGNED) * 1000, 0) FROM k WHERE k.security_id IN (',
  WATERMARK_SOURCE_IN_PREFIX: ') AND k.source IN (',
  WATERMARK_BOUNDS_SUFFIX:
    ') AND k.period = ? AND k.timestamp >= ? AND k.timestamp <= ?',
  SELECT_INTRADAY_PREFIX:
    "SELECT k.security_id, k.source, CAST(UNIX_TIMESTAMP(k.timestamp) AS SIGNED) * 1000 AS ts_ms, CAST(k.open AS CHAR), CAST(k.high AS CHAR), CAST(k.low AS CHAR), CAST(k.close AS CHAR), CAST(k.volume AS CHAR), CAST(k.amount AS CHAR), q.suspend_flag FROM k LEFT JOIN k_extensions_qmt q ON q.k_id = k.id AND k.source = 'qmt' WHERE k.period = ? AND k.source IN (",
  INTRADAY_PREDICATES_PREFIX: ') AND (',
  INTRADAY_SINGLE_RANGE:
    '(k.security_id = ? AND k.timestamp >= ? AND k.timestamp <= ?)',
  INTRADAY_ORDER_ASC: ') ORDER BY k.security_id ASC, k.timestamp ASC',
  INTRADAY_PRIORITY_ORDER_PREFIX:
    ') ORDER BY k.security_id ASC, k.timestamp ASC, FIELD(k.source, ',
} as const);
