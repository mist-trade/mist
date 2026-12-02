/**
 * 盘前主动巡检相关常量与默认配置
 */

export const PRE_MARKET_INSPECTION_CONFIG = Object.freeze({
  DEFAULT_PROBE_TIMEOUT_MS: 5_000,
  FEISHU_WEBHOOK_TIMEOUT_MS: 10_000,
  DEFAULT_TDX_BASE_URL: 'http://tdx-datasource:9001',
  DEFAULT_QMT_BASE_URL: 'http://qmt-datasource:9002',
  DEFAULT_SIGNAL_HEALTH_URL: 'http://signal:8010/health',
  DEFAULT_BACKEND_HEALTH_URL: 'http://mist-backend:8001/health',
} as const);

export const INSPECTION_STATUS = Object.freeze({
  PASSED: 'PASSED',
  FAILED: 'FAILED',
  OK: 'ok',
  UNKNOWN: 'unknown',
} as const);

export const BEIJING_DATE_SUFFIX = Object.freeze({
  START_OF_DAY: 'T00:00:00+08:00',
  END_OF_DAY: 'T23:59:59+08:00',
} as const);

export const DIVIDEND_INSPECTION_CONFIG = Object.freeze({
  DEVIATION_THRESHOLD: 0.005,
  HEALTH_PROBE_PATH: '/health',
  PERCENT_MULTIPLIER: 100,
  PERCENT_DECIMALS: 2,
  PRICE_DECIMALS: 4,
  PRE_CLOSE_BATCH_SIZE: 50,
  REFRESH_CONCURRENCY: 2,
} as const);

export const DIVIDEND_INSPECTION_STATUS = Object.freeze({
  PASSED: 'PASSED',
  PARTIAL_FAILED: 'PARTIAL_FAILED',
  DEGRADED_QMT_UNAVAILABLE: 'DEGRADED_QMT_UNAVAILABLE',
  SKIPPED_NO_PREVIOUS_TRADING_DAY: 'SKIPPED_NO_PREVIOUS_TRADING_DAY',
} as const);

export const DIVIDEND_FEISHU_TITLES = Object.freeze({
  DEGRADED: '⚠️ 09:00 盘前除权巡检降级 (QMT 不可用)',
  PARTIAL_FAILED: '🔴 09:00 盘前除权巡检部分失败 (需人工核查)',
  REFRESHED: '🔄 09:00 盘前除权巡检已自动重刷 front_ratio',
} as const);

export const DIVIDEND_SKIP_REASONS = Object.freeze({
  INDEX_SECURITY: 'index_security',
  INVALID_FORMAT_CODE: 'invalid_format_code',
  MISSING_MYSQL_PREV_CLOSE: 'missing_mysql_prev_close',
  MISSING_PROVIDER_PRE_CLOSE: 'missing_provider_pre_close',
} as const);
