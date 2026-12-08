import type { RealtimePortfolioMode } from '@app/config';
import type { StrategyRealtimeSource } from '@app/market-data';

export const PORTFOLIO_MODE_OFF: RealtimePortfolioMode = 'off';
export const PORTFOLIO_MODE_SHADOW: RealtimePortfolioMode = 'shadow';
export const PORTFOLIO_MODE_ON: RealtimePortfolioMode = 'on';

export const CONFIG_KEY_PORTFOLIO_MODE = 'REALTIME_PORTFOLIO_MODE';
export const CONFIG_KEY_SEED_CAPITAL_YUAN =
  'REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN';
export const CONFIG_KEY_HYDRATION_LOOKBACK_DAYS =
  'REALTIME_PORTFOLIO_HYDRATION_LOOKBACK_DAYS';
export const CONFIG_KEY_FLUSH_GRACE_MS = 'REALTIME_PORTFOLIO_FLUSH_GRACE_MS';
export const CONFIG_KEY_STRATEGY_MODE = 'REALTIME_STRATEGY_MODE';

export const DEFAULT_REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN = 1_000_000;
export const DEFAULT_REALTIME_PORTFOLIO_HYDRATION_LOOKBACK_DAYS = 30;
export const DEFAULT_REALTIME_PORTFOLIO_FLUSH_GRACE_MS = 3_000;

export const MINUTE_PERIOD = 1;
export const FIVE_MIN_PERIOD = 5;
export const FIFTEEN_MIN_PERIOD = 15;
export const THIRTY_MIN_PERIOD = 30;
export const SIXTY_MIN_PERIOD = 60;
export const DAILY_PERIOD = 1440;

export const BARS_PER_TRADING_DAY_BY_PERIOD: Readonly<Record<number, number>> =
  Object.freeze({
    [DAILY_PERIOD]: 1,
    [SIXTY_MIN_PERIOD]: 4,
    [THIRTY_MIN_PERIOD]: 8,
    [FIFTEEN_MIN_PERIOD]: 16,
    [FIVE_MIN_PERIOD]: 48,
    [MINUTE_PERIOD]: 242,
  });

export const DEFAULT_PORTFOLIO_WINDOW_BUDGET = 120;
export const DEFAULT_BROKER_SLIPPAGE_RATIO = 0.0005;
export const DEFAULT_BROKER_EXECUTION_MODE = 'next_bar_open' as const;
export const DEFAULT_EXIT_EXECUTION_MODE = 'next_bar_open' as const;
export const DEFAULT_EXIT_LOCKOUT_KIND = 'SAME_DAY_ONLY' as const;
export const DEFAULT_EXIT_LOCKOUT_REASON = 'same_day_exit_lockout';

export const PORTFOLIO_STRATEGY_ID_PREFIX = 'def-';
export const PORTFOLIO_STRATEGY_ID_VERSION_SEP = '-v';
export const PORTFOLIO_STRATEGY_ID_PERIOD_SEP = '-p';
export const PORTFOLIO_PLAN_SCOPE_SEP = ':';
export const PORTFOLIO_STREAM_KEY_SEP = ':';

export const STRATEGY_BAR_TYPE_COMPLETE = 'complete' as const;
export const STRATEGY_BAR_TYPE_INCOMPLETE = 'incomplete' as const;
export const REALTIME_BAR_STATUS_CLOSED = 'closed' as const;
export const REALTIME_BAR_STATUS_DISCARDED = 'discarded' as const;
export const TRIGGER_OUTCOME_SEALED = 'sealed' as const;
export const TRIGGER_OUTCOME_DISCARDED = 'discarded' as const;
export const DEFAULT_REALTIME_SOURCE: StrategyRealtimeSource = 'tdx';
export const REALTIME_SOURCE_TDX: StrategyRealtimeSource = 'tdx';
export const REALTIME_SOURCE_QMT: StrategyRealtimeSource = 'qmt';
export const ZERO_QUANTITY_TEXT = '0';

export const SIGNAL_KIND_ENTRY = 'entry' as const;
export const SIGNAL_KIND_EXIT = 'exit' as const;
export const INTENT_SOURCE_RISK_EXIT = 'RISK_EXIT' as const;
export const ACTION_BUY = 'BUY' as const;
export const ACTION_SELL = 'SELL' as const;
export const DECISION_STATUS_EMITTED = 'SIGNAL_EMITTED' as const;
export const FALLBACK_ENTRY_SIGNAL_TYPE = 'PORTFOLIO_ENTRY';
export const FALLBACK_EXIT_SIGNAL_TYPE = 'PORTFOLIO_EXIT';
export const FALLBACK_RISK_EXIT_KIND = 'risk_exit';
export const FALLBACK_RISK_EXIT_REASON = 'RISK_EXIT';
export const DEFERRED_SELL_KEY_SEP = '::';
export const MS_PER_MINUTE = 60_000;
export const SHANGHAI_MIDNIGHT_OFFSET_SUFFIX = 'T00:00:00.000+08:00';

export const TICK_KIND_BAR_CLOSE_5M = 'BAR_CLOSE_5M' as const;
export const TICK_KIND_BAR_CLOSE_30M = 'BAR_CLOSE_30M' as const;
export const TICK_KIND_MARKET_CLOSE_1500 = 'MARKET_CLOSE_1500' as const;

export const MS_PER_DAY = 24 * 60 * 60 * 1_000;
export const SHANGHAI_MIDNIGHT_SUFFIX = 'T00:00:00.000';
export const SATURDAY_DAY_INDEX = 6;
export const SUNDAY_DAY_INDEX = 0;

export const HYDRATION_K_ALIAS = 'k';
export const HYDRATION_K_COLUMNS: readonly string[] = Object.freeze([
  'k.id',
  'k.source',
  'k.period',
  'k.timestamp',
  'k.open',
  'k.high',
  'k.low',
  'k.close',
  'k.volume',
  'k.amount',
]);
export const HYDRATION_K_SECURITY_ID_COLUMN = 'k.securityId';
export const HYDRATION_QMT_EXT_RELATION = 'k.kExtensionQmt';
export const HYDRATION_QMT_EXT_ALIAS = 'kExtQmt';
export const HYDRATION_QMT_EXT_COLUMNS: readonly string[] = Object.freeze([
  'kExtQmt.id',
  'kExtQmt.suspendFlag',
]);
export const HYDRATION_VFE_ALIAS = 'vfe';

export const CANONICAL_ERROR_POLICY_UNAVAILABLE =
  'CANONICAL_POLICY_UNAVAILABLE';
export const FAILURE_CODE_RECONCILIATION_MISMATCH =
  'PORTFOLIO_RECONCILIATION_MISMATCH';
export const FAILURE_CODE_HYDRATION_FAILED = 'PORTFOLIO_HYDRATION_FAILED';

export const RECONCILE_REASON_MISSING_IN_RUNTIME =
  'missing_in_runtime' as const;
export const RECONCILE_REASON_EXTRA_IN_RUNTIME = 'extra_in_runtime' as const;
export const RECONCILE_REASON_FIELD_MISMATCH = 'field_mismatch' as const;

export const PORTFOLIO_DECISION_OUTCOME_MATCHED = 'evaluated_matched' as const;
export const PORTFOLIO_DECISION_OUTCOME_NOT_MATCHED =
  'evaluated_not_matched' as const;
