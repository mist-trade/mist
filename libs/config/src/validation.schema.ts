import * as Joi from 'joi';
import {
  REALTIME_CANDLE_GRACE_LIMITS,
  REALTIME_CANDLE_QUEUE_LIMITS,
  REALTIME_CANDLE_TERMINAL_GRACE_LIMITS,
  type RealtimeProductizationMode,
} from './realtime-candle.config';

/**
 * Common environment variable validation schema
 * Shared across all apps that need database connection
 */
export const commonEnvSchema = Joi.object({
  // MySQL Configuration
  mysql_server_host: Joi.string().hostname().required(),
  mysql_server_port: Joi.number().port().default(3306),
  mysql_server_username: Joi.string().required(),
  mysql_server_password: Joi.string().required(),
  mysql_server_database: Joi.string().required(),

  // Environment
  NODE_ENV: Joi.string()
    .valid('development', 'production', 'test')
    .default('development'),

  // AKTools
  AKTOOLS_BASE_URL: Joi.string().uri().default('http://localhost:8080'),
});

/**
 * Mist app-specific environment variable validation
 */
export const mistEnvSchema = commonEnvSchema
  .append({
    PORT: Joi.number().port().default(8001),
    // Mock mode (MIST_MOCK_MODE=true) starts without MySQL: the mysql_server_*
    // variables become optional. Production (unset/false) keeps them required.
    MIST_MOCK_MODE: Joi.valid('true', 'false')
      .default('false')
      .description(
        'true=start backend without MySQL (mock mode); unset/false=production behavior',
      ),
    MIST_MOCK_CLOCK_OFFSET_MS: Joi.alternatives()
      .try(
        Joi.string()
          .allow('')
          .pattern(/^-?\d+$/),
        Joi.number().integer(),
      )
      .optional()
      .description(
        'Optional integer millisecond offset for mock clock in non-production environments',
      ),
    MIST_MOCK_CLOCK_SPEED: Joi.number()
      .min(1)
      .max(5)
      .empty('')
      .default(1)
      .description(
        'Mock clock speed multiplier in [1, 5] for non-production environments (requires MIST_MOCK_MODE=true when != 1)',
      ),
    MIST_MOCK_CLOCK_ANCHOR_REAL_MS: Joi.number()
      .integer()
      .min(0)
      .empty('')
      .optional()
      .description(
        'Optional UTC epoch milliseconds anchor for aligning mock clock speed-up across processes',
      ),
    mysql_server_host: Joi.string().hostname().when('MIST_MOCK_MODE', {
      is: 'true',
      then: Joi.optional(),
      otherwise: Joi.required(),
    }),
    mysql_server_username: Joi.string().when('MIST_MOCK_MODE', {
      is: 'true',
      then: Joi.optional(),
      otherwise: Joi.required(),
    }),
    mysql_server_password: Joi.string().when('MIST_MOCK_MODE', {
      is: 'true',
      then: Joi.optional(),
      otherwise: Joi.required(),
    }),
    mysql_server_database: Joi.string().when('MIST_MOCK_MODE', {
      is: 'true',
      then: Joi.optional(),
      otherwise: Joi.required(),
    }),

    // Data source configuration
    // Accepts enum values ('ef', 'tdx', 'qmt') or enum keys ('EAST_MONEY', 'TDX', 'QMT')
    DEFAULT_DATA_SOURCE: Joi.string()
      .valid('ef', 'tdx', 'qmt', 'EAST_MONEY', 'TDX', 'QMT')
      .default('ef')
      .description('Default data source for queries (enum value or key)'),

    // TDX data source configuration
    TDX_BASE_URL: Joi.string()
      .uri()
      .optional()
      .description('TDX data source base URL (mist-datasource service)'),

    // WebSocket client identification for multi-connection support
    // Each data source has its own WebSocket endpoint and client ID
    TDX_WS_CLIENT_ID: Joi.string()
      .default('mist-backend-tdx')
      .description('WebSocket client ID for TDX data source connection'),

    TDX_WS_RECONNECT_DELAY_MS: Joi.number()
      .integer()
      .positive()
      .default(5000)
      .description('TDX WebSocket reconnect delay in milliseconds'),

    TDX_WS_HEARTBEAT_INTERVAL_MS: Joi.number()
      .integer()
      .positive()
      .default(30000)
      .description('TDX WebSocket heartbeat interval in milliseconds'),

    TDX_SUBSCRIPTION_CONTROL_TIMEOUT_MS: Joi.number()
      .integer()
      .positive()
      .default(10_000)
      .description('TDX subscription control request timeout in milliseconds'),

    TDX_REALTIME_MODE: Joi.string()
      .valid('off', 'builtin')
      .default('builtin')
      .description('TDX realtime mode: builtin (default) or off for rollback'),

    // QMT historical bars datasource configuration
    QMT_BASE_URL: Joi.string()
      .uri()
      .optional()
      .description('QMT data source base URL (mist-qmt-datasource service)'),

    // QMT realtime streaming uses the same production mode contract as TDX.
    QMT_WS_CLIENT_ID: Joi.string()
      .default('mist-backend-qmt')
      .description(
        'WebSocket client ID for QMT realtime data source connection',
      ),

    QMT_WS_RECONNECT_DELAY_MS: Joi.number()
      .integer()
      .positive()
      .default(5000)
      .description('QMT WebSocket reconnect delay in milliseconds'),

    QMT_SUBSCRIPTION_CONTROL_TIMEOUT_MS: Joi.number()
      .integer()
      .positive()
      .default(10_000)
      .description('QMT subscription control request timeout in milliseconds'),

    QMT_REALTIME_MODE: Joi.string()
      .valid('off', 'builtin')
      .default('builtin')
      .description('QMT realtime mode: builtin (default) or off for rollback'),

    // ===== B1: current-day realtime market data productization =====
    // Single-node V1 may share this persistent Redis endpoint with realtime
    // BullMQ. Market state and queue state still require separate prefixes,
    // client owners and capacity observations.
    MIST_REALTIME_REDIS_URL: Joi.string()
      .uri()
      .allow('')
      .default('')
      .description(
        'Persistent Redis URL for current-day realtime candles; empty = disabled (memory-only)',
      ),

    REALTIME_PRODUCTIZATION_MODE: Joi.string()
      .valid('off', 'shadow', 'on')
      .default('off')
      .description(
        'off=memory-only (default); shadow=aggregate+write Redis but hide from query; on=expose Redis-backed current-day query',
      ),

    REALTIME_STRATEGY_MODE: Joi.string()
      .valid('off', 'shadow', 'on')
      .default('off')
      .description(
        'off=registry only; shadow=evaluate without strategy persistence; on=enable live signal persistence',
      ),

    REALTIME_STRATEGY_JOB_TIMEOUT_MS: Joi.number()
      .integer()
      .positive()
      .default(30_000)
      .description('Overall candle_finalized worker deadline in milliseconds'),

    REALTIME_RECONCILE_INTERVAL_MS: Joi.number()
      .integer()
      .positive()
      .default(60_000)
      .description(
        'Realtime subscription reconciliation interval in milliseconds',
      ),

    SIGNAL_RPC_HOST: Joi.string().hostname().default('signal'),
    SIGNAL_RPC_PORT: Joi.number().port().default(9010),

    BACKTEST_RPC_HOST: Joi.string().hostname().default('127.0.0.1'),
    BACKTEST_RPC_PORT: Joi.number().port().default(8005),
    BACKTEST_HEALTH_URL: Joi.string()
      .uri({ scheme: ['http', 'https'] })
      .default('http://127.0.0.1:8004/health'),
    BACKTEST_COMMAND_TIMEOUT_MS: Joi.number()
      .integer()
      .min(500)
      .max(30_000)
      .default(3_000),

    REALTIME_CANDLE_GRACE_MS: Joi.number()
      .integer()
      .min(REALTIME_CANDLE_GRACE_LIMITS.min)
      .max(REALTIME_CANDLE_GRACE_LIMITS.max)
      .default(REALTIME_CANDLE_GRACE_LIMITS.default),

    REALTIME_CANDLE_TERMINAL_GRACE_MS: Joi.number()
      .integer()
      .min(REALTIME_CANDLE_TERMINAL_GRACE_LIMITS.min)
      .max(REALTIME_CANDLE_TERMINAL_GRACE_LIMITS.max)
      .default(REALTIME_CANDLE_TERMINAL_GRACE_LIMITS.default),

    REALTIME_CANDLE_QUEUE_MAX_PENDING_PER_SERIES: Joi.number()
      .integer()
      .min(REALTIME_CANDLE_QUEUE_LIMITS.perSeries.min)
      .max(REALTIME_CANDLE_QUEUE_LIMITS.perSeries.max)
      .default(REALTIME_CANDLE_QUEUE_LIMITS.perSeries.default),

    REALTIME_CANDLE_QUEUE_MAX_PENDING_GLOBAL: Joi.number()
      .integer()
      .min(REALTIME_CANDLE_QUEUE_LIMITS.global.min)
      .max(REALTIME_CANDLE_QUEUE_LIMITS.global.max)
      .default(REALTIME_CANDLE_QUEUE_LIMITS.global.default),
  })
  .custom((value: Record<string, unknown>, helpers) => {
    const perSeries = value[
      'REALTIME_CANDLE_QUEUE_MAX_PENDING_PER_SERIES'
    ] as number;
    const global = value['REALTIME_CANDLE_QUEUE_MAX_PENDING_GLOBAL'] as number;
    if (global < perSeries) {
      return helpers.message({
        custom:
          'REALTIME_CANDLE_QUEUE_MAX_PENDING_GLOBAL must be greater than or equal to REALTIME_CANDLE_QUEUE_MAX_PENDING_PER_SERIES',
      });
    }
    if (value['NODE_ENV'] === 'production') {
      if (value['MIST_MOCK_MODE'] === 'true') {
        return helpers.message({
          custom: 'MIST_MOCK_MODE=true is forbidden when NODE_ENV=production',
        });
      }
      const rawOffset = value['MIST_MOCK_CLOCK_OFFSET_MS'];
      if (rawOffset !== undefined && rawOffset !== '') {
        const parsedOffset = Number(rawOffset);
        if (!Number.isFinite(parsedOffset) || parsedOffset !== 0) {
          return helpers.message({
            custom:
              'Non-zero MIST_MOCK_CLOCK_OFFSET_MS is forbidden when NODE_ENV=production',
          });
        }
      }
      const speed = value['MIST_MOCK_CLOCK_SPEED'] as number | undefined;
      if (speed !== undefined && speed !== 1) {
        return helpers.message({
          custom:
            'MIST_MOCK_CLOCK_SPEED != 1 is forbidden when NODE_ENV=production',
        });
      }
      if (value['MIST_MOCK_CLOCK_ANCHOR_REAL_MS'] !== undefined) {
        return helpers.message({
          custom:
            'MIST_MOCK_CLOCK_ANCHOR_REAL_MS is forbidden when NODE_ENV=production',
        });
      }
    } else if (
      value['MIST_MOCK_MODE'] !== 'true' &&
      value['MIST_MOCK_CLOCK_SPEED'] !== undefined &&
      value['MIST_MOCK_CLOCK_SPEED'] !== 1
    ) {
      return helpers.message({
        custom: 'MIST_MOCK_CLOCK_SPEED != 1 requires MIST_MOCK_MODE=true',
      });
    }
    return value;
  }, 'realtime candle queue limit relationship and production mock guard');

/**
 * Chan app-specific environment variable validation
 */
export const chanEnvSchema = commonEnvSchema.append({
  PORT: Joi.number().port().default(8008),

  // TDX data source configuration
  TDX_BASE_URL: Joi.string()
    .uri()
    .optional()
    .description('TDX data source base URL (mist-datasource service)'),
});

/**
 * Schedule app-specific environment variable validation
 */
export const scheduleEnvSchema = commonEnvSchema.append({
  PORT: Joi.number().port().default(8003),
  SIGNAL_HEALTH_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('http://signal:8010/health'),
  BACKEND_HEALTH_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .default('http://mist-backend:8001/health'),
  NOTIFICATION_FEISHU_WEBHOOK: Joi.string().uri().allow('').default(''),
  NOTIFICATION_FEISHU_SECRET: Joi.string().allow('').default(''),
  OO_ALERT_FEISHU_WEBHOOK: Joi.string().uri().allow('').default(''),
  OO_ALERT_FEISHU_SECRET: Joi.string().allow('').default(''),
});

/**
 * Signal app-specific environment variable validation.
 * Realtime Redis is required only when shadow/on modules are assembled.
 */
export const signalEnvSchema = commonEnvSchema.append({
  PORT: Joi.number().port().default(8010),
  SIGNAL_RPC_PORT: Joi.number().port().default(9010),
  REALTIME_STRATEGY_MODE: Joi.string()
    .valid('off', 'shadow', 'on')
    .default('off'),
  MIST_REALTIME_REDIS_URL: Joi.string().uri().allow('').default(''),
  REALTIME_STRATEGY_JOB_TIMEOUT_MS: Joi.number()
    .integer()
    .positive()
    .default(30_000),
  REALTIME_PORTFOLIO_MODE: Joi.string()
    .valid('off', 'shadow', 'on')
    .default('off')
    .description(
      'off=disabled (default); shadow=mirror 1m triggers into portfolio runtime with audit log only; on=portfolio runtime drives decisions',
    ),
  REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: Joi.number()
    .positive()
    .default(1_000_000)
    .description(
      'Initial seed capital in yuan for RealtimePortfolioRuntime ledger',
    ),
  REALTIME_PORTFOLIO_HYDRATION_LOOKBACK_DAYS: Joi.number()
    .integer()
    .positive()
    .default(30)
    .description(
      'Active replay lookback window in trading days for startup portfolio hydration',
    ),
  REALTIME_PORTFOLIO_FLUSH_GRACE_MS: Joi.number()
    .integer()
    .min(0)
    .default(3_000)
    .description(
      'Bounded grace period in ms before forcing flushUpTo on incomplete cross-section (0=explicit flush only)',
    ),
});

/**
 * Notification worker app environment. Consumes the strategy-alert-delivery
 * BullMQ queue (MIST_REALTIME_REDIS_URL) and calls QQ/WeCom channel adapters
 * directly. NOTIFICATION_CHANNELS is informational; adapters self-disable
 * (permanent_failure) when their per-channel env is absent.
 */
export const notificationEnvSchema = commonEnvSchema.append({
  PORT: Joi.number().port().default(8006),
  MIST_REALTIME_REDIS_URL: Joi.string().uri().required(),
  NOTIFICATION_CHANNELS: Joi.string().default('wechat'),
  NOTIFICATION_QQ_BASE_URL: Joi.string().uri().allow('').default(''),
  NOTIFICATION_QQ_ACCESS_TOKEN: Joi.string().allow('').default(''),
  NOTIFICATION_QQ_TARGET: Joi.string().allow('').default(''),
  NOTIFICATION_QQ_MESSAGE_TYPE: Joi.string()
    .valid('group', 'private')
    .default('group'),
  NOTIFICATION_WECHAT_WEBHOOK: Joi.string().uri().allow('').default(''),
  NOTIFICATION_FEISHU_WEBHOOK: Joi.string().uri().allow('').default(''),
  NOTIFICATION_FEISHU_SECRET: Joi.string().allow('').default(''),
  FEISHU_TRADE_WEBHOOK_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .allow('')
    .default(''),
  FEISHU_TRADE_SECRET: Joi.string().allow('').default(''),
  FEISHU_OPS_WEBHOOK_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .allow('')
    .default(''),
  FEISHU_OPS_SECRET: Joi.string().allow('').default(''),
  BARK_ENABLED: Joi.boolean().default(false),
  BARK_SERVER_URL: Joi.string()
    .uri({ scheme: ['http', 'https'] })
    .allow('')
    .default(''),
  BARK_DEVICE_KEY: Joi.string().allow('').default(''),
  BARK_AES_KEY: Joi.string().length(32).allow('').default(''),
  BARK_AES_IV: Joi.string().length(12).allow('').default(''),
  BARK_TIMEOUT_MS: Joi.number().integer().positive().default(3000),
  NOTIFICATION_HTTP_TIMEOUT_MS: Joi.number()
    .integer()
    .positive()
    .default(10_000),
  // OO health-alert receiver (add-oo-health-alerts). Token unset => 401 (safe
  // default); WeCom bot unset => WeCom send permanent_failure (QQ/日志 fallback).
  OO_ALERT_RECEIVER_TOKEN: Joi.string().allow('').default(''),
  OO_ALERT_WECHAT_WEBHOOK: Joi.string().uri().allow('').default(''),
  OO_ALERT_FEISHU_WEBHOOK: Joi.string().uri().allow('').default(''),
  OO_ALERT_FEISHU_SECRET: Joi.string().allow('').default(''),
});

export const BACKTEST_EXECUTION_MODES = Object.freeze({
  STANDARD: 'standard',
  PORTFOLIO: 'portfolio',
  UNLIMITED: 'unlimited',
} as const);

export type BacktestExecutionMode =
  (typeof BACKTEST_EXECUTION_MODES)[keyof typeof BACKTEST_EXECUTION_MODES];

export const BACKTEST_BAR_LIMITS = Object.freeze({
  MIN: 10_000,
  STANDARD_DEFAULT: 10_000_000,
  STANDARD_MAX: 50_000_000,
  PORTFOLIO_DEFAULT: 50_000_000,
  PORTFOLIO_MAX: 200_000_000,
  UNLIMITED_SENTINEL: 0,
} as const);

/**
 * Backtest owns the historical replay runtime and its internal TCP command
 * listener.  These limits are process admission/deadline controls, not
 * public request parameters.
 */
export const backtestEnvSchema = commonEnvSchema
  .append({
    PORT: Joi.number().port().default(8004),
    BACKTEST_RPC_PORT: Joi.number().port().default(8005),
    BACKTEST_QUEUE_CAPACITY: Joi.number().integer().min(1).max(64).default(8),
    BACKTEST_CONCURRENCY: Joi.number().integer().min(1).max(8).default(2),
    BACKTEST_RUN_TIMEOUT_MS: Joi.number()
      .integer()
      .min(60_000)
      .max(86_400_000)
      .default(1_800_000),
    BACKTEST_EXECUTION_MODE: Joi.string()
      .valid(
        BACKTEST_EXECUTION_MODES.STANDARD,
        BACKTEST_EXECUTION_MODES.PORTFOLIO,
        BACKTEST_EXECUTION_MODES.UNLIMITED,
      )
      .default(BACKTEST_EXECUTION_MODES.STANDARD),
    BACKTEST_MAX_BARS_PER_RUN: Joi.when('BACKTEST_EXECUTION_MODE', {
      switch: [
        {
          is: BACKTEST_EXECUTION_MODES.PORTFOLIO,
          then: Joi.number()
            .integer()
            .min(BACKTEST_BAR_LIMITS.MIN)
            .max(BACKTEST_BAR_LIMITS.PORTFOLIO_MAX)
            .default(BACKTEST_BAR_LIMITS.PORTFOLIO_DEFAULT),
        },
        {
          is: BACKTEST_EXECUTION_MODES.UNLIMITED,
          then: Joi.alternatives()
            .try(
              Joi.number().valid(BACKTEST_BAR_LIMITS.UNLIMITED_SENTINEL),
              Joi.number()
                .integer()
                .min(BACKTEST_BAR_LIMITS.MIN)
                .max(BACKTEST_BAR_LIMITS.PORTFOLIO_MAX),
            )
            .default(BACKTEST_BAR_LIMITS.UNLIMITED_SENTINEL),
        },
      ],
      otherwise: Joi.number()
        .integer()
        .min(BACKTEST_BAR_LIMITS.MIN)
        .max(BACKTEST_BAR_LIMITS.STANDARD_MAX)
        .default(BACKTEST_BAR_LIMITS.STANDARD_DEFAULT),
    }),
  })
  .custom((value: Record<string, unknown>, helpers) => {
    if (value.PORT === value.BACKTEST_RPC_PORT) {
      return helpers.message({
        custom: 'PORT and BACKTEST_RPC_PORT must be different',
      });
    }
    if (
      value.NODE_ENV === 'production' &&
      value.BACKTEST_EXECUTION_MODE === BACKTEST_EXECUTION_MODES.UNLIMITED
    ) {
      return helpers.message({
        custom:
          'BACKTEST_EXECUTION_MODE=unlimited is forbidden when NODE_ENV=production',
      });
    }
    return value;
  }, 'backtest listener port relationship');

export type RealtimeStrategyMode = RealtimeProductizationMode;
export type RealtimePortfolioMode = RealtimeProductizationMode;

/**
 * Mock mode reads the same env the schema validates; single source of truth.
 * MIST_MOCK_MODE=true starts the backend without MySQL and without the
 * business modules (chan/schedule/strategy/backtest/collector), keeping only
 * the realtime chain for local mock verification.
 */
export function isMockMode(): boolean {
  return process.env.MIST_MOCK_MODE === 'true';
}

export function resolveRealtimeStrategyMode(
  value: string | undefined,
): RealtimeStrategyMode {
  const normalized = (value ?? 'off').trim().toLowerCase();
  if (normalized === 'off' || normalized === 'shadow' || normalized === 'on') {
    return normalized;
  }
  throw new Error(
    `Unsupported REALTIME_STRATEGY_MODE=${JSON.stringify(value)}; expected off, shadow or on`,
  );
}

export function resolveRealtimePortfolioMode(
  value: string | undefined,
): RealtimePortfolioMode {
  const normalized = (value ?? 'off').trim().toLowerCase();
  if (normalized === 'off' || normalized === 'shadow' || normalized === 'on') {
    return normalized;
  }
  throw new Error(
    `Unsupported REALTIME_PORTFOLIO_MODE=${JSON.stringify(value)}; expected off, shadow or on`,
  );
}
