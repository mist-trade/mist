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
