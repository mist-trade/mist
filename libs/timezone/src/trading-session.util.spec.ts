import { Period } from '@app/shared-data';
import {
  isInTradingHours,
  isIntradayAddWindow,
  INTRADAY_ADD_WINDOW_START_MIN,
  INTRADAY_ADD_WINDOW_END_MIN,
  formatShanghaiDateString,
  formatShanghaiDateTimeString,
  formatShanghaiDateTimeSecondsString,
  isSessionCloseBar,
} from './trading-session.util';

import {
  CRON_PRE_MARKET_DIVIDEND_CHECK_0900,
  CRON_PRE_MARKET_INSPECTION_0905,
  CRON_SUBSCRIPTION_RESET_0915,
  CRON_MARKET_BREADTH_NIGHTLY_2130,
  CRON_PRE_MARKET_STRATEGY_WARMUP_0920,
} from './cron-schedules.constants';

/** Build a Date for a specific Asia/Shanghai wall-clock time (no DST, fixed +8). */
function shanghai(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
): Date {
  return new Date(Date.UTC(year, month - 1, day, hour - 8, minute));
}

describe('trading-session.util isInTradingHours', () => {
  it.each([
    ['09:30 open', 2026, 8, 13, 9, 30, true],
    ['09:29 before open', 2026, 8, 13, 9, 29, false],
    ['11:30 last morning bucket', 2026, 8, 13, 11, 30, true],
    ['11:31 morning closed', 2026, 8, 13, 11, 31, false],
    ['12:00 lunch break', 2026, 8, 13, 12, 0, false],
    ['13:00 afternoon open', 2026, 8, 13, 13, 0, true],
    ['15:00 last afternoon bucket', 2026, 8, 13, 15, 0, true],
    ['15:01 afternoon closed', 2026, 8, 13, 15, 1, false],
    ['16:00 after close', 2026, 8, 13, 16, 0, false],
  ] as const)('%s', (_label, y, mo, d, h, mi, expected) => {
    expect(isInTradingHours(shanghai(y, mo, d, h, mi))).toBe(expected);
  });
});

describe('trading-session.util isIntradayAddWindow', () => {
  it('correctly flags intraday window boundaries', () => {
    expect(INTRADAY_ADD_WINDOW_START_MIN).toBe(555); // 09:15
    expect(INTRADAY_ADD_WINDOW_END_MIN).toBe(900); // 15:00
  });

  it.each([
    // 2026-08-13 is a Thursday (weekday)
    ['09:14 before window', 2026, 8, 13, 9, 14, false],
    ['09:15 window open', 2026, 8, 13, 9, 15, true],
    ['12:00 during lunch', 2026, 8, 13, 12, 0, true],
    ['14:59 before close', 2026, 8, 13, 14, 59, true],
    ['15:00 window closed', 2026, 8, 13, 15, 0, false],
    ['15:01 after close', 2026, 8, 13, 15, 1, false],
    // 2026-08-16 is a Sunday (weekend)
    ['09:30 on weekend', 2026, 8, 16, 9, 30, false],
    // 2026-08-15 is a Saturday (weekend)
    ['10:00 on saturday', 2026, 8, 15, 10, 0, false],
  ] as const)('%s', (_label, y, mo, d, h, mi, expected) => {
    expect(isIntradayAddWindow(shanghai(y, mo, d, h, mi))).toBe(expected);
  });
});

describe('cron-schedules.const', () => {
  it('exports valid 5 or 6-part cron expressions', () => {
    const cronRegex = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+(\S+))?$/;
    expect(CRON_PRE_MARKET_DIVIDEND_CHECK_0900).toMatch(cronRegex);
    expect(CRON_PRE_MARKET_INSPECTION_0905).toMatch(cronRegex);
    expect(CRON_SUBSCRIPTION_RESET_0915).toMatch(cronRegex);
    expect(CRON_MARKET_BREADTH_NIGHTLY_2130).toMatch(cronRegex);
    expect(CRON_PRE_MARKET_STRATEGY_WARMUP_0920).toMatch(cronRegex);

    expect(CRON_PRE_MARKET_DIVIDEND_CHECK_0900).toBe('0 0 9 * * 1-5');
    expect(CRON_PRE_MARKET_INSPECTION_0905).toBe('0 5 9 * * 1-5');
    expect(CRON_SUBSCRIPTION_RESET_0915).toBe('0 15 9 * * 1-5');
    expect(CRON_MARKET_BREADTH_NIGHTLY_2130).toBe('30 21 * * 1-5');
    expect(CRON_PRE_MARKET_STRATEGY_WARMUP_0920).toBe('0 20 9 * * 1-5');
  });
});

describe('trading-session.util formatShanghaiDateString and formatShanghaiDateTimeString', () => {
  it('formats Date and number timestamp as YYYY-MM-DD in Shanghai timezone', () => {
    // 2026-10-16 16:30:00 UTC = 2026-10-17 00:30:00 Asia/Shanghai
    const utcDate = new Date('2026-10-16T16:30:00Z');
    expect(formatShanghaiDateString(utcDate)).toBe('2026-10-17');
    expect(formatShanghaiDateString(utcDate.getTime())).toBe('2026-10-17');
  });

  it('formats Date and number timestamp as YYYY-MM-DD HH:mm in Shanghai timezone', () => {
    // 2026-10-17 01:30:00 UTC = 2026-10-17 09:30:00 Asia/Shanghai
    const utcDate = new Date('2026-10-17T01:30:00Z');
    expect(formatShanghaiDateTimeString(utcDate)).toBe('2026-10-17 09:30');
    expect(formatShanghaiDateTimeString(utcDate.getTime())).toBe(
      '2026-10-17 09:30',
    );
  });

  it('formats daily UTC midnight and close availability timestamps in Shanghai timezone with seconds', () => {
    // 2026-11-29T16:00:00.000Z = 2026-11-30 00:00:00 Asia/Shanghai
    const dailyMidnightUtc = new Date('2026-11-29T16:00:00.000Z');
    expect(formatShanghaiDateString(dailyMidnightUtc)).toBe('2026-11-30');
    expect(formatShanghaiDateTimeSecondsString(dailyMidnightUtc)).toBe(
      '2026-11-30 00:00:00',
    );
    expect(
      formatShanghaiDateTimeSecondsString(dailyMidnightUtc.getTime()),
    ).toBe('2026-11-30 00:00:00');

    // 2026-11-30T07:01:00.000Z = 2026-11-30 15:01:00 Asia/Shanghai
    const dailyAvailableUtc = new Date('2026-11-30T07:01:00.000Z');
    expect(formatShanghaiDateTimeSecondsString(dailyAvailableUtc)).toBe(
      '2026-11-30 15:01:00',
    );
    expect(
      formatShanghaiDateTimeSecondsString(dailyAvailableUtc.getTime()),
    ).toBe('2026-11-30 15:01:00');
  });
});

describe('trading-session.util isSessionCloseBar', () => {
  it('returns true for daily and higher periods regardless of bar time', () => {
    const morningDate = shanghai(2026, 10, 17, 9, 30);
    expect(isSessionCloseBar(morningDate, Period.DAY)).toBe(true);
    expect(isSessionCloseBar(morningDate, Period.WEEK)).toBe(true);
    expect(isSessionCloseBar(morningDate, Period.MONTH)).toBe(true);
  });

  it('evaluates 15:00 Shanghai time correctly for intraday periods', () => {
    const at1500 = shanghai(2026, 10, 17, 15, 0);
    const at1459 = shanghai(2026, 10, 17, 14, 59);
    const at1501 = shanghai(2026, 10, 17, 15, 1);
    const at1130 = shanghai(2026, 10, 17, 11, 30);

    expect(isSessionCloseBar(at1500, Period.ONE_MIN)).toBe(true);
    expect(isSessionCloseBar(at1500, Period.FIVE_MIN)).toBe(true);
    expect(isSessionCloseBar(at1500, Period.THIRTY_MIN)).toBe(true);
    expect(isSessionCloseBar(at1500, Period.SIXTY_MIN)).toBe(true);

    expect(isSessionCloseBar(at1459, Period.ONE_MIN)).toBe(false);
    expect(isSessionCloseBar(at1501, Period.ONE_MIN)).toBe(false);
    expect(isSessionCloseBar(at1130, Period.ONE_MIN)).toBe(false);
  });
});
