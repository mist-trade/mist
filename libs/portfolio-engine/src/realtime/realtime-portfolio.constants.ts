import type { StrategyBarType, StrategyRealtimeSource } from '@app/market-data';
import type {
  RealtimeBarStatus,
  RealtimeIngestStatus,
} from './realtime-portfolio.types';

export const REALTIME_BAR_STATUS_CLOSED: RealtimeBarStatus = 'closed';
export const REALTIME_BAR_STATUS_DISCARDED: RealtimeBarStatus = 'discarded';

export const REALTIME_INGEST_STATUS_COMMITTED: RealtimeIngestStatus =
  'committed';
export const REALTIME_INGEST_STATUS_BUFFERED: RealtimeIngestStatus = 'buffered';
export const REALTIME_INGEST_STATUS_DUPLICATE: RealtimeIngestStatus =
  'duplicate';
export const REALTIME_INGEST_STATUS_OUT_OF_ORDER: RealtimeIngestStatus =
  'out_of_order';
export const REALTIME_INGEST_STATUS_IGNORED: RealtimeIngestStatus = 'ignored';

export const REALTIME_IDEMPOTENCY_SEPARATOR = ':';

/** 1 分钟基础输入周期（分钟表示）。 */
export const MINUTE_PERIOD_MINUTES = 1 as const;

/** A 股单半场连续交易时长（上午/下午各 120 分钟）。 */
export const ASHARE_SESSION_LENGTH_MINUTES = 120;

/** 1m 触发结果：正常封存。 */
export const STRATEGY_TRIGGER_OUTCOME_SEALED = 'sealed' as const;
/** 1m 触发结果：停牌/丢弃。 */
export const STRATEGY_TRIGGER_OUTCOME_DISCARDED = 'discarded' as const;

/** Bar 完整性标记：完整。 */
export const STRATEGY_BAR_TYPE_COMPLETE: StrategyBarType = 'complete';
/** Bar 完整性标记：不完整（如缺席/停牌占位）。 */
export const STRATEGY_BAR_TYPE_INCOMPLETE: StrategyBarType = 'incomplete';

/** 缺席/停牌占位默认数据源标记。 */
export const DEFAULT_REALTIME_BAR_SOURCE: StrategyRealtimeSource = 'tdx';
/** 缺席/停牌占位零成交量/成交额字符串。 */
export const ZERO_QUANTITY_CANONICAL = '0';
/** 1m 时段校验错误主体描述。 */
export const MINUTE_BAR_VALIDATION_SUBJECT = 'realtime 1m bar';

export const CONFIG_FIELD_TRADABLE_SECURITY_CODES = 'tradableSecurityCodes';
export const CONFIG_FIELD_CONTEXT_SECURITY_CODES = 'contextSecurityCodes';
export const CONFIG_FIELD_DECISION_PERIODS = 'decisionPeriods';
export const CONFIG_FIELD_EXIT_SURVEILLANCE_PERIODS = 'exitSurveillancePeriods';
export const CONFIG_FIELD_CONTEXT_PERIODS = 'contextPeriods';

export const SHANGHAI_UTC_OFFSET_MS = 8 * 60 * 60 * 1000;
export const MS_PER_MINUTE = 60_000;
export const MINUTES_PER_DAY = 1440;

/** A 股早盘开盘分钟（09:30）。 */
export const ASHARE_MORNING_OPEN_MINUTE = 9 * 60 + 30;
/** A 股早盘收盘分钟（11:30）。 */
export const ASHARE_MORNING_CLOSE_MINUTE = 11 * 60 + 30;
/** A 股早盘终端桶封存分钟（11:31，对应 availabilityKey +1m）。 */
export const ASHARE_MORNING_AVAILABILITY_MINUTE = 11 * 60 + 31;
/** A 股午盘开盘分钟（13:00）。 */
export const ASHARE_AFTERNOON_OPEN_MINUTE = 13 * 60;
/** A 股午盘收盘分钟（15:00）。 */
export const ASHARE_AFTERNOON_CLOSE_MINUTE = 15 * 60;
/** A 股日终封存分钟（15:01，对应 5m/30m 终端桶与 1440m 日线 availabilityKey）。 */
export const ASHARE_DAILY_AVAILABILITY_MINUTE = 15 * 60 + 1;
