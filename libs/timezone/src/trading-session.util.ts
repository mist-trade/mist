import { toZonedTime } from 'date-fns-tz';
import { Period } from '@app/shared-data';
import { ASIA_SHANGHAI_TIMEZONE } from './date-format.constants';

/**
 * A-share trading-session boundaries (Asia/Shanghai), half-open with a 1-minute
 * close extension — shared by the candle pipeline (`candle-bucket.util`) and
 * the realtime health alert receiver so session membership is defined once.
 *
 *   morning   [09:30, 11:31)  → 11:30 is the last bucket
 *   afternoon [13:00, 15:01)  → 15:00 is the last bucket
 */
const TIME_ZONE = ASIA_SHANGHAI_TIMEZONE;

export const MORNING_START_MIN = 9 * 60 + 30; // 09:30
export const MORNING_END_MIN = 11 * 60 + 31; // 11:31 (half-open)
export const AFTERNOON_START_MIN = 13 * 60; // 13:00
export const AFTERNOON_END_MIN = 15 * 60 + 1; // 15:01 (half-open)

/**
 * Weekday Intraday Subscription Add Window boundaries (09:15 to 15:00).
 */
export const INTRADAY_ADD_WINDOW_START_MIN = 9 * 60 + 15; // 09:15
export const INTRADAY_ADD_WINDOW_END_MIN = 15 * 60; // 15:00

/** True when `date`'s wall-clock time (Asia/Shanghai) is within a session. */
export function isInTradingHours(date: Date): boolean {
  const zoned = toZonedTime(date, TIME_ZONE);
  const minutesOfDay = zoned.getHours() * 60 + zoned.getMinutes();
  return (
    (minutesOfDay >= MORNING_START_MIN && minutesOfDay < MORNING_END_MIN) ||
    (minutesOfDay >= AFTERNOON_START_MIN && minutesOfDay < AFTERNOON_END_MIN)
  );
}

/**
 * True when `date`'s wall-clock time (Asia/Shanghai) is on a weekday within 09:15-15:00
 * (the intraday subscription activation window).
 */
export function isIntradayAddWindow(now: Date): boolean {
  const shanghai = toZonedTime(now, TIME_ZONE);
  const day = shanghai.getDay();
  if (day === 0 || day === 6) return false;
  const minutes = shanghai.getHours() * 60 + shanghai.getMinutes();
  return (
    minutes >= INTRADAY_ADD_WINDOW_START_MIN &&
    minutes < INTRADAY_ADD_WINDOW_END_MIN
  );
}

/**
 * True when `dateOrTimestamp` falls on Saturday or Sunday in Asia/Shanghai.
 */
export function isShanghaiWeekend(dateOrTimestamp: Date | number): boolean {
  const date =
    typeof dateOrTimestamp === 'number'
      ? new Date(dateOrTimestamp)
      : dateOrTimestamp;
  const day = toZonedTime(date, TIME_ZONE).getDay();
  return day === 0 || day === 6;
}

/**
 * Format a Date or timestamp into Beijing trading day string (YYYYMMDD).
 */
export function formatTradingDayString(dateOrTimestamp: Date | number): string {
  const { year, month, day } = formatShanghaiDateTimeParts(dateOrTimestamp);
  return `${year}${month}${day}`;
}

/**
 * Format a Date or timestamp into Shanghai datetime parts (Asia/Shanghai wall clock).
 */
function formatShanghaiDateTimeParts(dateOrTimestamp: Date | number): {
  year: string;
  month: string;
  day: string;
  hours: string;
  minutes: string;
  seconds: string;
} {
  const date =
    typeof dateOrTimestamp === 'number'
      ? new Date(dateOrTimestamp)
      : dateOrTimestamp;
  const zoned = toZonedTime(date, TIME_ZONE);
  return {
    year: zoned.getFullYear().toString().padStart(4, '0'),
    month: (zoned.getMonth() + 1).toString().padStart(2, '0'),
    day: zoned.getDate().toString().padStart(2, '0'),
    hours: zoned.getHours().toString().padStart(2, '0'),
    minutes: zoned.getMinutes().toString().padStart(2, '0'),
    seconds: zoned.getSeconds().toString().padStart(2, '0'),
  };
}

/**
 * Format a Date or timestamp into Shanghai date string (YYYY-MM-DD).
 */
export function formatShanghaiDateString(
  dateOrTimestamp: Date | number,
): string {
  const { year, month, day } = formatShanghaiDateTimeParts(dateOrTimestamp);
  return `${year}-${month}-${day}`;
}

/**
 * Format a Date or timestamp into Shanghai datetime string (YYYY-MM-DD HH:mm).
 */
export function formatShanghaiDateTimeString(
  dateOrTimestamp: Date | number,
): string {
  const { year, month, day, hours, minutes } =
    formatShanghaiDateTimeParts(dateOrTimestamp);
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

/**
 * Format a Date or timestamp into Shanghai datetime string with seconds (YYYY-MM-DD HH:mm:ss).
 */
export function formatShanghaiDateTimeSecondsString(
  dateOrTimestamp: Date | number,
): string {
  const { year, month, day, hours, minutes, seconds } =
    formatShanghaiDateTimeParts(dateOrTimestamp);
  return `${year}-${month}-${day} ${hours}:${minutes}:${seconds}`;
}

/**
 * Check if the given bar timestamp marks a session close (15:00 in Asia/Shanghai).
 * For day-level or longer periods (period >= Period.DAY), any bar is effectively a session close.
 * For intraday bars (< Period.DAY), checks if the wall-clock time in Asia/Shanghai is 15:00.
 */
export function isSessionCloseBar(timestamp: Date, period: Period): boolean {
  if (period >= Period.DAY) {
    return true;
  }
  const zoned = toZonedTime(timestamp, TIME_ZONE);
  return zoned.getHours() === 15 && zoned.getMinutes() === 0;
}

/**
 * 提取给定时间在上海时区（Asia/Shanghai）的实际挂钟时、分及日内累计分钟数
 */
export function getShanghaiHourAndMinute(dateOrTimestamp: Date | number): {
  readonly hour: number;
  readonly minute: number;
  readonly wallMinute: number;
} {
  const date =
    typeof dateOrTimestamp === 'number'
      ? new Date(dateOrTimestamp)
      : dateOrTimestamp;
  const zoned = toZonedTime(date, TIME_ZONE);
  const hour = zoned.getHours();
  const minute = zoned.getMinutes();
  return {
    hour,
    minute,
    wallMinute: hour * 60 + minute,
  };
}
