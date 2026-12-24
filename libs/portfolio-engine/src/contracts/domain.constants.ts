/**
 * Portfolio engine domain literal constants.
 *
 * Centralizes shared string/numeric discriminants used across broker, ledger,
 * checkpoint, rebalancer, and engine orchestration so comparisons and error
 * codes stay typo-safe without altering any runtime wire values.
 */

export const ORDER_SIDE = {
  BUY: 'BUY',
  SELL: 'SELL',
} as const;

export const ORDER_TYPE = {
  MARKET: 'MARKET',
  LIMIT: 'LIMIT',
  STOP: 'STOP',
} as const;

export const ORDER_SIZING_KIND = {
  EXACT_SHARES: 'EXACT_SHARES',
  CASH_BUFFER_RATIO: 'CASH_BUFFER_RATIO',
} as const;

export const ORDER_STATUS = {
  DEFERRED: 'DEFERRED',
} as const;

export const INTENT_SOURCE = {
  ALPHA: 'ALPHA',
  RISK_EXIT: 'RISK_EXIT',
} as const;

export const INTENT_MODE = {
  WEIGHT: 'WEIGHT',
  EVENT: 'EVENT',
} as const;

export const DECISION_KIND = {
  EXIT: 'EXIT',
  POSITIVE: 'POSITIVE',
} as const;

export const OPINION_ACTION = {
  NEUTRAL: 'NEUTRAL',
} as const;

export const SIGNAL_INTENT = {
  RISK_CUT: 'RISK_CUT',
} as const;

export const EXECUTION_MODE = {
  SAME_BAR_CLOSE: 'same_bar_close',
  NEXT_BAR_OPEN: 'next_bar_open',
} as const;

export const NETTING_MODE = {
  DISABLED: 'DISABLED',
  INTERNAL_NETTING: 'INTERNAL_NETTING',
} as const;

export const LIMIT_CHECK_MODE = {
  ONE_WORD: 'ONE_WORD',
  TOUCH: 'TOUCH',
} as const;

export const CASH_POOL_MODE = {
  SHARED_POOL: 'SHARED_POOL',
  ISOLATED: 'ISOLATED',
} as const;

export const POSITION_LIFECYCLE = {
  OPENED: 'OPENED',
  CLOSED: 'CLOSED',
  REJECTED: 'REJECTED',
} as const;

export const ALLOCATION_POLICY = {
  PRO_RATA_SCALE: 'PRO_RATA_SCALE',
  PRIORITY_TRUNCATE: 'PRIORITY_TRUNCATE',
} as const;

export const WEIGHT_BASE = {
  PORTFOLIO_EQUITY: 'PORTFOLIO_EQUITY',
  STRATEGY_EQUITY: 'STRATEGY_EQUITY',
} as const;

export const LOCKOUT_RULE_KIND = {
  UNTIL_SIGNAL_RESETS: 'UNTIL_SIGNAL_RESETS',
} as const;

export const AUCTION_STATUS = {
  SUSPENDED: 'SUSPENDED',
  MATCHED: 'MATCHED',
} as const;

export const AUCTION_ASSET_CLASS = {
  INDEX: 'INDEX',
} as const;

export const LIMIT_SIDE = {
  UP: 'UP',
  DOWN: 'DOWN',
} as const;

export const TICK_KIND = {
  BAR_CLOSE_5M: 'BAR_CLOSE_5M',
  BAR_CLOSE_30M: 'BAR_CLOSE_30M',
  MARKET_OPEN_0930: 'MARKET_OPEN_0930',
  EOD_SENTINEL_1430: 'EOD_SENTINEL_1430',
  EOD_SENTINEL_1450: 'EOD_SENTINEL_1450',
  MARKET_CLOSE_1500: 'MARKET_CLOSE_1500',
} as const;

export const TICK_PERIOD_MINUTES = {
  FIVE_MIN: 5,
  THIRTY_MIN: 30,
  DAILY: 1440,
} as const;

export const ORDER_PRIORITY_RANK = {
  RISK_EXIT_ORDER: 3,
  URGENT_RISK_CUT_BONUS: 1_000_000,
} as const;

export const REASON_SEPARATOR = '; ';

export const BROKER_REASON = {
  INSUFFICIENT_SHARES: 'INSUFFICIENT_SHARES',
  INVALID_LOT_SIZE: 'INVALID_LOT_SIZE',
  MISSING_BAR: 'MISSING_BAR',
  SELL_DEFERRED_SUSPENDED: 'SELL_DEFERRED_SUSPENDED',
  STOP_NOT_TRIGGERED: 'STOP_NOT_TRIGGERED',
  INVALID_PRICE: 'INVALID_PRICE',
  SELL_BLOCKED_LIMIT_DOWN: 'SELL_BLOCKED_LIMIT_DOWN',
  LIMIT_NOT_MET: 'LIMIT_NOT_MET',
  SELL_DEFERRED_T1_LOCKED: 'SELL_DEFERRED_T1_LOCKED',
  BUY_REJECTED_SUSPENDED: 'BUY_REJECTED_SUSPENDED',
  BUY_REJECTED_LIMIT_UP: 'BUY_REJECTED_LIMIT_UP',
  BUY_REJECTED_LIMIT_PRICE: 'BUY_REJECTED_LIMIT_PRICE',
  INSUFFICIENT_CASH: 'INSUFFICIENT_CASH',
  MISSING_ENTRY_ANCHORS: 'MISSING_ENTRY_ANCHORS',
} as const;

export const LEDGER_ERROR_CODE = {
  INVARIANT_VIOLATION: 'LEDGER_INVARIANT_VIOLATION',
  INVALID_CONFIG: 'INVALID_LEDGER_CONFIG',
  INVALID_FEES: 'INVALID_FEES',
} as const;

export const LEDGER_FIELD_NAME = {
  TOTAL_PHYSICAL_CASH_LI: 'totalPhysicalCashLi',
  INITIAL_EFFECTIVE_TIME: 'initialEffectiveTime',
  INITIAL_CASH_LI: 'initialCashLi',
  SNAPSHOT_EFFECTIVE_TIME: 'snapshot.effectiveTime',
  CHECKPOINT_EFFECTIVE_TIME: 'checkpoint.effectiveTime',
  EFFECTIVE_TIME: 'effectiveTime',
  SHARES: 'shares',
  PRICE_LI: 'priceLi',
  REFERENCE_PRICE_LI: 'referencePriceLi',
  FEES_LI: 'feesLi',
  AMOUNT_LI: 'amountLi',
} as const;

export const JS_TYPEOF = {
  BIGINT: 'bigint',
  SYMBOL: 'symbol',
} as const;

export const CHECKPOINT_HASH_ALGO = 'sha256';
export const CHECKPOINT_DECIMAL_RADIX = 10;

export const CHECKPOINT_TAG = {
  BIGINT: 'bigint',
  DATE: 'Date',
  MAP: 'Map',
  SET: 'Set',
} as const;

export const CHECKPOINT_FIELD = {
  MANIFEST_HASH: 'manifestHash',
  RUNTIME: 'runtime',
  ENGINE: 'engine',
  BROKER: 'broker',
  LEDGER: 'ledger',
  EXIT_STATE_STORE: 'exitStateStore',
  LOCKOUT_REGISTRY: 'lockoutRegistry',
  PLUGIN_STATES: 'pluginStates',
  ENGINE_CURRENT_TRADING_DAY: 'engine.currentTradingDay',
  ENGINE_LAST_SETTLED_TRADING_DAY: 'engine.lastSettledTradingDay',
  RUNTIME_MINUTE_BAR_KEY: 'runtime.lastMinuteBarTimestampMsBySecurity key',
} as const;

export const CHECKPOINT_ERROR_MSG = {
  ROOT_PLAIN_OBJECT: 'EngineStateCheckpointV1 must be a plain object',
  CREATED_AT_ISO: 'createdAtIso must be a valid ISO timestamp string',
  RUNTIME_PLAIN_OBJECT: 'runtime must be a plain object when provided',
  RUNTIME_LAST_EFFECTIVE_MS:
    'runtime.lastCommittedEffectiveMs must be null or a finite number',
  RUNTIME_LAST_TICK_PRIORITY:
    'runtime.lastCommittedTickPriority must be null or a finite number',
  RUNTIME_MINUTE_BAR_MAP:
    'runtime.lastMinuteBarTimestampMsBySecurity must be a Map',
  ENGINE_PLAIN_OBJECT: 'engine must be a plain object',
  ENGINE_INTRADAY_SET: 'engine.intradayTickCodesOnCurrentDay must be a Set',
  ENGINE_PENDING_BATCH_OBJ:
    'engine.pendingNextBarBatch must be null or an object',
  ENGINE_PENDING_SIGNAL_TIME:
    'engine.pendingNextBarBatch.signalTime must be a Date',
  ENGINE_PENDING_FINAL_INTENTS:
    'engine.pendingNextBarBatch.finalIntents must be an array',
  ENGINE_PENDING_SELL_ORDERS:
    'engine.pendingNextBarBatch.sellOrders must be an array',
  ENGINE_PENDING_PRESIZED_BUYS:
    'engine.pendingNextBarBatch.presizedCashBufferBuys must be an array',
  ENGINE_PENDING_PRESIZED_KEYS:
    'engine.pendingNextBarBatch.presizedBuyKeys must be a Set',
  ENGINE_PENDING_SIGNAL_MAP:
    'engine.pendingNextBarBatch.signalTimeByKey must be a Map',
  BROKER_PLAIN_OBJECT: 'broker must be a plain object',
  LEDGER_PLAIN_OBJECT: 'ledger must be a plain object',
  LEDGER_T0_CODES: 'ledger.t0SecurityCodes must be an array',
  EXIT_STORE_PLAIN_OBJECT: 'exitStateStore must be a plain object',
  LOCKOUT_PLAIN_OBJECT: 'lockoutRegistry must be a plain object',
  ENCODED_PLAIN_OBJECT: 'Encoded checkpoint must be a plain JSON object',
} as const;

export const ARBITER_PREEMPTION_MODE = {
  FREEZE_NEW_ONLY: 'FREEZE_NEW_ONLY',
  PREEMPT_LIQUIDATE: 'PREEMPT_LIQUIDATE',
} as const;

export const ARBITER_REGIME_EXIT_MODE = {
  FREEZE_NEW_ONLY: 'FREEZE_NEW_ONLY',
  LIQUIDATE_NON_LOCKED: 'LIQUIDATE_NON_LOCKED',
} as const;

export const ARBITER_REASON = {
  IDLE_READY: 'idle_ready',
  ACTIVE_GRANTED: 'active_granted',
  UNREGISTERED_STRATEGY: 'unregistered_strategy',
} as const;

export const ARBITER_ERROR_MSG = {
  OPTIONS_OBJECT: 'PriorityStrategyBudgetArbiter options must be an object',
  MIN_ONE_RULE:
    'PriorityStrategyBudgetArbiter requires at least one strategy rule',
  INPUT_OBJECT: 'StrategyBudgetArbiterInput must be a non-null object',
  SLICE_BLACKBOARD:
    'StrategyBudgetArbiterInput.slice must contain a valid blackboard',
  LEDGER_REQUIRED: 'StrategyBudgetArbiterInput.ledger is required',
} as const;

export const ARBITER_FIELD = {
  TOTAL_BUDGET_RATIO: 'totalBudgetRatio',
} as const;

export const ENVELOPE_FIELD = {
  ENVELOPE: 'EntryAnchorEnvelope',
  SERIALIZED_ENVELOPE: 'SerializedEntryAnchorEnvelope',
  SIGNAL_ANCHOR_PRICE_LI: 'signalAnchorPriceLi',
  INITIAL_DEFENSE_PRICE_LI: 'initialDefensePriceLi',
  ENTRY_LOW_LI: 'entryLowLi',
  ATR0_LI: 'atr0Li',
  CUSTOM: 'custom',
} as const;
