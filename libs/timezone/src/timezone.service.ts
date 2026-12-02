import {
  HttpException,
  HttpStatus,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import axios, { type AxiosInstance } from 'axios';
import {
  format,
  fromUnixTime,
  millisecondsToSeconds,
  parseISO,
  subDays,
} from 'date-fns';
import { toZonedTime } from 'date-fns-tz';
import { ERROR_MESSAGES } from '@app/constants';
import {
  ASIA_SHANGHAI_TIMEZONE,
  BEIJING_DATE_REGEX,
} from './date-format.constants';
import { formatTradingDayString } from './trading-session.util';

const TRADING_DAY_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_SZSE_TIMEOUT_MS = 10_000;
const DEFAULT_LOOKBACK_DAYS = 10;
const SATURDAY_DAY_INDEX = 6;
const DATE_KEY_PATTERN = 'yyyy-MM-dd';
const YEAR_MONTH_PATTERN = 'yyyy-MM';
const SZSE_TRADING_FLAG = '1';
const SZSE_MONTH_LIST_URL =
  'http://www.szse.cn/api/report/exchange/onepersistenthour/monthList';
const BEIJING_TIME_SEPARATOR = 'T';
const BEIJING_UTC_OFFSET = '+08:00';
const MIDNIGHT_SUFFIX = '00:00:00';

/**
 * SZSE API response type.
 */
interface SzseTradingDayResponse {
  data: Array<{
    zrxh: number; // 序号
    jybz: string; // 交易标志: '1' = 交易日, '0' = 非交易日
    jyrq: string; // 交易日期, format: 'yyyy-MM-dd'
  }>;
}

@Injectable()
export class TimezoneService {
  private readonly logger = new Logger(TimezoneService.name);
  private readonly axios: AxiosInstance;

  /**
   * Trading day cache.
   * Key: 'yyyy-MM-dd', Value: boolean (true = trading day, false = non-trading day)
   */
  private tradingDayCache: Map<string, boolean> = new Map();

  /**
   * Cache expiry time (in milliseconds). Default: 24 hours.
   */
  private readonly cacheExpiry = TRADING_DAY_CACHE_TTL_MS;

  /**
   * Cache timestamp map.
   * Key: 'yyyy-MM-dd', Value: timestamp when the entry was cached
   */
  private cacheTimestamps: Map<string, number> = new Map();

  /**
   * Single-flight in-progress month queries keyed by 'yyyy-MM'.
   */
  private readonly inFlightMonthQueries = new Map<
    string,
    Promise<Map<string, boolean>>
  >();

  // The parameter exists for tests only. It MUST stay @Optional(): under the
  // webpack `transpileOnly` build the emitted `design:paramtypes` for an
  // interface-typed parameter is `Object`, which Nest cannot resolve and would
  // crash the application at boot (hit in production on 2026-10-24).
  constructor(@Optional() axiosInstance?: AxiosInstance) {
    this.axios =
      axiosInstance ??
      axios.create({
        timeout: DEFAULT_SZSE_TIMEOUT_MS,
      });
  }

  convertTimestamp2Date(timestamp: number) {
    return fromUnixTime(millisecondsToSeconds(timestamp));
  }

  /**
   * Parse date string to Date object.
   * Accepts "YYYY-MM-DD HH:MM:SS" or "YYYY-MM-DD".
   * Interpreted as Beijing time (Asia/Shanghai, UTC+8).
   *
   * Implementation: appends "+08:00" and uses Date constructor,
   * which is timezone-agnostic (works regardless of server timezone).
   */
  parseDateString(dateStr: string): Date {
    if (!BEIJING_DATE_REGEX.test(dateStr)) {
      throw new HttpException(
        `Invalid date format: "${dateStr}". Expected YYYY-MM-DD or YYYY-MM-DD HH:MM:SS`,
        HttpStatus.BAD_REQUEST,
      );
    }

    // Append " 00:00:00" if date-only, then convert to ISO with +08:00 offset
    const normalized = dateStr.includes(' ')
      ? dateStr
      : `${dateStr} ${MIDNIGHT_SUFFIX}`;
    const isoString =
      normalized.replace(' ', BEIJING_TIME_SEPARATOR) + BEIJING_UTC_OFFSET;
    const result = parseISO(isoString);

    if (isNaN(result.getTime())) {
      throw new HttpException(
        `Invalid date: "${dateStr}". Date values are out of range.`,
        HttpStatus.BAD_REQUEST,
      );
    }

    return result;
  }

  /**
   * Get current Beijing time.
   *
   * Converts the current system time (UTC) to Beijing timezone (Asia/Shanghai).
   * Use this method instead of `new Date()` when you need the current time in Beijing timezone.
   *
   * @returns Current date/time in Beijing timezone
   */
  getCurrentBeijingTime(): Date {
    return toZonedTime(new Date(), ASIA_SHANGHAI_TIMEZONE);
  }

  /**
   * Format Date object to Beijing date string (YYYY-MM-DD).
   */
  formatDate(date: Date): string {
    return format(date, DATE_KEY_PATTERN);
  }

  /**
   * Format Date or timestamp to Beijing trading day string (YYYYMMDD).
   */
  formatTradingDay(dateOrTimestamp: Date | number): string {
    return formatTradingDayString(dateOrTimestamp);
  }

  /**
   * Resolve the previous A-share trading day by looking back up to maxLookbackDays.
   *
   * @param currentDate - Reference date
   * @param maxLookbackDays - Maximum days to check (default: 10)
   * @returns Previous trading day Date or null if not found within lookback
   */
  async resolvePreviousTradingDay(
    currentDate: Date,
    maxLookbackDays = DEFAULT_LOOKBACK_DAYS,
  ): Promise<Date | null> {
    for (let i = 1; i <= maxLookbackDays; i++) {
      const candidate = subDays(currentDate, i);
      if (await this.isTradingDay(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  /**
   * Check if a given date is a trading day.
   *
   * Uses Shenzhen Stock Exchange (SZSE) API to get trading calendar.
   * Populates the full month into the 24h TTL cache and deduplicates concurrent
   * same-month queries via single-flight promises.
   *
   * @param date - Date to check
   * @returns Promise<boolean> - true if trading day, false otherwise
   */
  async isTradingDay(date: Date): Promise<boolean> {
    const dateKey = format(date, DATE_KEY_PATTERN);

    // Check cache first
    const cached = this.getCachedTradingDay(dateKey);
    if (cached !== null) {
      return cached;
    }

    const yearMonth = format(date, YEAR_MONTH_PATTERN);

    try {
      let monthPromise = this.inFlightMonthQueries.get(yearMonth);
      if (!monthPromise) {
        monthPromise = this.fetchTradingMonthFromSZSE(yearMonth).finally(() => {
          this.inFlightMonthQueries.delete(yearMonth);
        });
        this.inFlightMonthQueries.set(yearMonth, monthPromise);
      }

      const monthMap = await monthPromise;
      const fromMonth = monthMap.get(dateKey);
      if (fromMonth !== undefined) {
        return fromMonth;
      }

      this.setCachedTradingDay(dateKey, false);
      return false;
    } catch (error) {
      this.logger.error(
        `Failed to fetch trading day from SZSE API, using weekend fallback: ${error}`,
      );
      // Fallback to weekend check
      const isWeekend = this.isWeekend(date);
      this.setCachedTradingDay(dateKey, !isWeekend);
      return !isWeekend;
    }
  }

  /**
   * Fetch trading day status for an entire month from SZSE API and populate cache.
   */
  private async fetchTradingMonthFromSZSE(
    yearMonth: string,
  ): Promise<Map<string, boolean>> {
    try {
      const response = await this.axios.get<SzseTradingDayResponse>(
        SZSE_MONTH_LIST_URL,
        {
          params: {
            yearMonth,
          },
        },
      );

      // axios wraps response body in response.data (AxiosResponse<SzseTradingDayResponse>)
      // SZSE API body itself also has a "data" field → need response.data.data
      const tradingDays = response.data?.data;
      if (!Array.isArray(tradingDays)) {
        this.logger.warn(
          `SZSE API returned unexpected structure: ${JSON.stringify(response.data)}`,
        );
        return new Map<string, boolean>();
      }

      const monthMap = new Map<string, boolean>();
      const cachedAt = Date.now();
      for (const day of tradingDays) {
        if (day && typeof day.jyrq === 'string') {
          const isTrading = day.jybz === SZSE_TRADING_FLAG;
          monthMap.set(day.jyrq, isTrading);
          this.tradingDayCache.set(day.jyrq, isTrading);
          this.cacheTimestamps.set(day.jyrq, cachedAt);
        }
      }

      return monthMap;
    } catch (error) {
      if (axios.isAxiosError(error)) {
        this.logger.error(
          `SZSE API error: ${error.message}`,
          error.response?.data,
        );
        throw new HttpException(
          ERROR_MESSAGES.TRADING_DAY_CHECK_FAILED,
          HttpStatus.SERVICE_UNAVAILABLE,
        );
      }
      throw error;
    }
  }

  /**
   * Check if a date is on weekend (Saturday or Sunday).
   */
  private isWeekend(date: Date): boolean {
    const day = date.getDay();
    return day === 0 || day === SATURDAY_DAY_INDEX;
  }

  /**
   * Get cached trading day status.
   * Returns null if not cached or cache expired.
   */
  private getCachedTradingDay(dateKey: string): boolean | null {
    const timestamp = this.cacheTimestamps.get(dateKey);
    if (!timestamp) {
      return null;
    }

    const now = Date.now();
    if (now - timestamp > this.cacheExpiry) {
      // Cache expired
      this.tradingDayCache.delete(dateKey);
      this.cacheTimestamps.delete(dateKey);
      return null;
    }

    return this.tradingDayCache.get(dateKey) ?? null;
  }

  /**
   * Set cached trading day status.
   */
  private setCachedTradingDay(dateKey: string, isTradingDay: boolean): void {
    this.tradingDayCache.set(dateKey, isTradingDay);
    this.cacheTimestamps.set(dateKey, Date.now());
  }

  /**
   * Clear trading day cache.
   * Useful for testing or force refresh.
   */
  clearTradingDayCache(): void {
    this.tradingDayCache.clear();
    this.cacheTimestamps.clear();
    this.inFlightMonthQueries.clear();
  }
}
