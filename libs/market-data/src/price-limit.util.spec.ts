import type { StrategyBar } from './strategy-bar';
import {
  CHINEXT_20PCT_EFFECTIVE_MS,
  FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE,
  calculatePriceLimits,
  getPriceLimitRatio,
  isBseMarket,
  isChiNextOrStarEtf,
  isChiNextOrStarMarket,
  isEtfSecurity,
  isOneWordLimitDown,
  isOneWordLimitDownRaw,
  isOneWordLimitUp,
  isOneWordLimitUpRaw,
  isStSecurity,
} from './price-limit.util';

function makeBar(
  open: number,
  high: number,
  low: number,
  close: number,
  securityCode = '600519',
  timestamp = new Date('2026-10-16T15:00:00.000Z'),
): StrategyBar {
  return {
    securityId: 1,
    securityCode,
    source: 'tdx',
    period: 1440,
    timestamp,
    open,
    high,
    low,
    close,
    volume: '1000',
    amount: '10000',
    type: 'complete',
  };
}

describe('isEtfSecurity', () => {
  it('correctly recognizes all ETF code series including 516, 517, 56x', () => {
    expect(isEtfSecurity('510050')).toBe(true);
    expect(isEtfSecurity('512010.SH')).toBe(true);
    expect(isEtfSecurity('SH512010')).toBe(true);
    expect(isEtfSecurity('SZ159915')).toBe(true);
    expect(isEtfSecurity('516160')).toBe(true); // 产业 ETF
    expect(isEtfSecurity('517050')).toBe(true); // 港股通 ETF
    expect(isEtfSecurity('560010')).toBe(true); // 56x ETF
    expect(isEtfSecurity('563000.SH')).toBe(true); // 56x ETF
    expect(isEtfSecurity('568800')).toBe(true); // 新型 568 ETF
    expect(isEtfSecurity('519000')).toBe(true); // 519 ETF
    expect(isEtfSecurity('520000')).toBe(true); // 52x ETF
    expect(isEtfSecurity('520500.SH')).toBe(true); // 港股通 520 ETF
    expect(isEtfSecurity('520880.SH')).toBe(true); // 520 ETF
    expect(isEtfSecurity('529000')).toBe(true); // 529 ETF
    expect(isEtfSecurity('530001')).toBe(true); // 530 ETF
    expect(isEtfSecurity('530060.SH')).toBe(true); // 2026 沪市 530 ETF
    expect(isEtfSecurity('551800.SH')).toBe(true); // 2026 沪市 551 债券 ETF
    expect(isEtfSecurity('588000')).toBe(true); // 科创 50 ETF
    expect(isEtfSecurity('589000.SH')).toBe(true); // 589 ETF
    expect(isEtfSecurity('159915')).toBe(true); // 创业板 ETF
    expect(isEtfSecurity('500001')).toBe(false);
    expect(isEtfSecurity('540001')).toBe(false);
    expect(isEtfSecurity('600519')).toBe(false);
    expect(isEtfSecurity('000001')).toBe(false);
  });
});

describe('isChiNextOrStarMarket', () => {
  it('identifies ChiNext, STAR 688, and STAR CDR 689', () => {
    expect(isChiNextOrStarMarket('300750')).toBe(true);
    expect(isChiNextOrStarMarket('301001.SZ')).toBe(true);
    expect(isChiNextOrStarMarket('688981')).toBe(true);
    expect(isChiNextOrStarMarket('689009')).toBe(true);
    expect(isChiNextOrStarMarket('600519')).toBe(false);
  });
});

describe('isBseMarket', () => {
  it('identifies Beijing Stock Exchange stock prefixes across bare, suffixed, and prefixed formats', () => {
    expect(isBseMarket('832000')).toBe(true);
    expect(isBseMarket('430047.BJ')).toBe(true);
    expect(isBseMarket('BJ430047')).toBe(true);
    expect(isBseMarket('bj832000')).toBe(true);
    expect(isBseMarket('871981')).toBe(true);
    expect(isBseMarket('920002')).toBe(true);
    expect(isBseMarket('920002.BJ')).toBe(true);
    expect(isBseMarket('BJ920002')).toBe(true);
    expect(isBseMarket('600519')).toBe(false);
  });
});

describe('isStSecurity', () => {
  it('identifies ST and *ST security names or symbols', () => {
    expect(isStSecurity('*ST某某')).toBe(true);
    expect(isStSecurity('ST平安')).toBe(true);
    expect(isStSecurity('sst股票')).toBe(true);
    expect(isStSecurity('贵州茅台')).toBe(false);
  });
});

describe('getPriceLimitRatio', () => {
  it('returns 0.20 for ChiNext, STAR market, and STAR CDR securities', () => {
    expect(getPriceLimitRatio('300750')).toBe(0.2);
    expect(getPriceLimitRatio('301001.SZ')).toBe(0.2);
    expect(getPriceLimitRatio('688981')).toBe(0.2);
    expect(getPriceLimitRatio('688001.SH')).toBe(0.2);
    expect(getPriceLimitRatio('689009')).toBe(0.2); // 科创板 CDR
  });

  it('returns 0.30 for Beijing Stock Exchange (BSE) securities', () => {
    expect(getPriceLimitRatio('832000')).toBe(0.3);
    expect(getPriceLimitRatio('430047.BJ')).toBe(0.3);
    expect(getPriceLimitRatio('871981')).toBe(0.3);
    expect(getPriceLimitRatio('920002')).toBe(0.3);
  });

  it('returns 0.05 for ST or *ST securities when indicated', () => {
    expect(getPriceLimitRatio('600000', '*ST某某')).toBe(0.05);
    expect(getPriceLimitRatio('000001', 'ST平安')).toBe(0.05);
  });

  it('returns 0.10 for main board securities or unspecified code', () => {
    expect(getPriceLimitRatio('600519')).toBe(0.1);
    expect(getPriceLimitRatio('000001')).toBe(0.1);
    expect(getPriceLimitRatio()).toBe(0.1);
  });
});

describe('calculatePriceLimits', () => {
  it('calculates 10% limit correctly with rounding to 2 decimals', () => {
    const limits = calculatePriceLimits(10.0, '600519');
    expect(limits.limitUp).toBe(11.0);
    expect(limits.limitDown).toBe(9.0);
  });

  it('calculates 20% limit correctly for ChiNext', () => {
    const limits = calculatePriceLimits(10.0, '300750');
    expect(limits.limitUp).toBe(12.0);
    expect(limits.limitDown).toBe(8.0);
  });

  it('calculates 5% limit correctly for ST stock by securityName', () => {
    const limits = calculatePriceLimits(10.0, '600000', '*ST某某');
    expect(limits.limitUp).toBe(10.5);
    expect(limits.limitDown).toBe(9.5);
  });

  it('handles rounding edge cases properly', () => {
    // 10.55 * 1.1 = 11.605 -> 11.61
    // 10.55 * 0.9 = 9.495 -> 9.50
    const limits = calculatePriceLimits(10.55, '600000');
    expect(limits.limitUp).toBe(11.61);
    expect(limits.limitDown).toBe(9.5);
  });

  it('calculates 3-decimal ETF limits using deterministic half-up rounding', () => {
    expect(calculatePriceLimits(0.501, '510300.SH')).toEqual({
      limitUp: 0.551,
      limitDown: 0.451,
    });
    // IEEE-754 float regression: 0.565 * 1.1 = 0.6215000000000001 -> 0.622, 0.565 * 0.9 = 0.5085 -> 0.509
    expect(calculatePriceLimits(0.565, '520500.SH')).toEqual({
      limitUp: 0.622,
      limitDown: 0.509,
    });
    expect(calculatePriceLimits(1.234, '159915.SZ')).toEqual({
      limitUp: 1.357,
      limitDown: 1.111,
    });
    expect(calculatePriceLimits(1.5, '520880.SH')).toEqual({
      limitUp: 1.65,
      limitDown: 1.35,
    });
    expect(calculatePriceLimits(1.015, '530060.SH')).toEqual({
      limitUp: 1.117,
      limitDown: 0.914,
    });
    expect(calculatePriceLimits(100.125, '551800.SH')).toEqual({
      limitUp: 110.138,
      limitDown: 90.113,
    });
  });
});

describe('isOneWordLimitUp', () => {
  it('returns true when four prices are equal and equal to or above limit up', () => {
    const bar = makeBar(11.0, 11.0, 11.0, 11.0, '600519');
    expect(isOneWordLimitUp(bar, 10.0)).toBe(true);
  });

  it('returns true for ST stock hitting 5% limit up with securityName', () => {
    const bar = makeBar(10.5, 10.5, 10.5, 10.5, '600000');
    expect(isOneWordLimitUp(bar, 10.0, '*ST某某')).toBe(true);
  });

  it('returns false for ST stock at 10.5 when evaluated as normal main board (without ST name)', () => {
    const bar = makeBar(10.5, 10.5, 10.5, 10.5, '600000');
    expect(isOneWordLimitUp(bar, 10.0)).toBe(false);
  });

  it('returns false when bar touched limit up but opened lower or traded below (not four prices equal)', () => {
    const bar = makeBar(10.5, 11.0, 10.5, 11.0, '600519');
    expect(isOneWordLimitUp(bar, 10.0)).toBe(false);
  });

  it('returns false when four prices are equal but price did not reach limit up', () => {
    const bar = makeBar(10.5, 10.5, 10.5, 10.5, '600519');
    expect(isOneWordLimitUp(bar, 10.0)).toBe(false);
  });

  it('returns false if prevClose is invalid', () => {
    const bar = makeBar(11.0, 11.0, 11.0, 11.0, '600519');
    expect(isOneWordLimitUp(bar, 0)).toBe(false);
  });

  it('validates 3-decimal ETF one-word limit up for 520500.SH', () => {
    expect(
      isOneWordLimitUp(makeBar(0.622, 0.622, 0.622, 0.622, '520500.SH'), 0.565),
    ).toBe(true);
    expect(
      isOneWordLimitUp(makeBar(0.621, 0.621, 0.621, 0.621, '520500.SH'), 0.565),
    ).toBe(false);
  });
});

describe('isOneWordLimitDown', () => {
  it('returns true when four prices are equal and equal to or below limit down', () => {
    const bar = makeBar(9.0, 9.0, 9.0, 9.0, '600519');
    expect(isOneWordLimitDown(bar, 10.0)).toBe(true);
  });

  it('returns true for ST stock hitting 5% limit down with securityName', () => {
    const bar = makeBar(9.5, 9.5, 9.5, 9.5, '600000');
    expect(isOneWordLimitDown(bar, 10.0, '*ST某某')).toBe(true);
  });

  it('returns false when bar touched limit down but opened higher or bounced', () => {
    const bar = makeBar(9.5, 9.5, 9.0, 9.0, '600519');
    expect(isOneWordLimitDown(bar, 10.0)).toBe(false);
  });

  it('returns false when four prices are equal but price is above limit down', () => {
    const bar = makeBar(9.5, 9.5, 9.5, 9.5, '600519');
    expect(isOneWordLimitDown(bar, 10.0)).toBe(false);
  });

  it('validates 3-decimal ETF one-word limit down for 520500.SH', () => {
    expect(
      isOneWordLimitDown(
        makeBar(0.509, 0.509, 0.509, 0.509, '520500.SH'),
        0.565,
      ),
    ).toBe(true);
    expect(
      isOneWordLimitDown(makeBar(0.51, 0.51, 0.51, 0.51, '520500.SH'), 0.565),
    ).toBe(false);
  });
});

describe('isChiNextOrStarEtf & 20% ETF price-limit segmentation', () => {
  const preReformTs = Date.parse('2020-08-21T15:00:00+08:00');
  const reformDayTs = CHINEXT_20PCT_EFFECTIVE_MS;

  it('returns 0.20 for 588/589 STAR ETFs with or without securityName', () => {
    expect(isChiNextOrStarEtf('588200.SH')).toBe(true);
    expect(isChiNextOrStarEtf('589010.SH', '科创板综合ETF')).toBe(true);
    expect(getPriceLimitRatio('588200.SH')).toBe(0.2);
    expect(getPriceLimitRatio('589010.SH')).toBe(0.2);
    expect(calculatePriceLimits(1.0, '588200.SH')).toEqual({
      limitUp: 1.2,
      limitDown: 0.8,
    });
  });

  it('segments 159xxx ChiNext/STAR/Double-STAR ETFs at 2020-08-24 when securityName matches', () => {
    expect(isChiNextOrStarEtf('159958.SZ', '创业板ETF', preReformTs)).toBe(
      false,
    );
    expect(isChiNextOrStarEtf('159958.SZ', '创业板ETF', reformDayTs)).toBe(
      true,
    );
    expect(isChiNextOrStarEtf('159781.SZ', '双创50ETF', reformDayTs)).toBe(
      true,
    );
    expect(getPriceLimitRatio('159958.SZ', '创业板ETF', preReformTs)).toBe(0.1);
    expect(getPriceLimitRatio('159958.SZ', '创业板ETF', reformDayTs)).toBe(0.2);
    expect(
      calculatePriceLimits(1.0, '159958.SZ', '创业板ETF', preReformTs),
    ).toEqual({
      limitUp: 1.1,
      limitDown: 0.9,
    });
    expect(
      calculatePriceLimits(1.0, '159958.SZ', '创业板ETF', reformDayTs),
    ).toEqual({
      limitUp: 1.2,
      limitDown: 0.8,
    });
  });

  it('preserves 0.10 fallback when securityName is omitted on 159915.SZ and avoids false-positive on 创新药ETF', () => {
    expect(isChiNextOrStarEtf('159915.SZ')).toBe(false);
    expect(getPriceLimitRatio('159915.SZ')).toBe(0.1);
    expect(isChiNextOrStarEtf('159992.SZ', '创新药ETF', reformDayTs)).toBe(
      false,
    );
    expect(getPriceLimitRatio('159992.SZ', '创新药ETF', reformDayTs)).toBe(0.1);
    expect(isChiNextOrStarEtf('600519.SH', '创业板概念')).toBe(false);
  });

  it('detects front-ratio one-word limit-up/down with toleranceRatio = 0.005 while keeping default tick-exact mode', () => {
    const mainBoardBar96 = makeBar(1.096, 1.096, 1.096, 1.096, '512480.SH');
    expect(isOneWordLimitUp(mainBoardBar96, 1.0, '半导体ETF')).toBe(false);
    expect(
      isOneWordLimitUp(mainBoardBar96, 1.0, '半导体ETF', {
        toleranceRatio: FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE,
      }),
    ).toBe(true);

    const openDifferentBar = makeBar(1.096, 1.1, 1.09, 1.096, '512480.SH');
    expect(
      isOneWordLimitUp(openDifferentBar, 1.0, '半导体ETF', {
        toleranceRatio: FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE,
      }),
    ).toBe(false);

    const starLimitDown196 = makeBar(0.804, 0.804, 0.804, 0.804, '588200.SH');
    expect(isOneWordLimitDown(starLimitDown196, 1.0, '科创芯片ETF')).toBe(
      false,
    );
    expect(
      isOneWordLimitDown(starLimitDown196, 1.0, '科创芯片ETF', {
        toleranceRatio: FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE,
      }),
    ).toBe(true);

    expect(() =>
      isOneWordLimitUp(mainBoardBar96, 1.0, '半导体ETF', {
        toleranceRatio: -0.001,
      }),
    ).toThrow(RangeError);
    expect(() =>
      isOneWordLimitDown(starLimitDown196, 1.0, '科创芯片ETF', {
        toleranceRatio: Number.NaN,
      }),
    ).toThrow(RangeError);
  });

  it('matches StrategyBar wrappers identically via allocation-free raw predicates across 10%/20%/tolerance/error cases', () => {
    const cases: Array<{
      open: number;
      high: number;
      low: number;
      close: number;
      prevClose: number;
      code: string;
      name?: string;
      ts: number;
      tol?: number;
    }> = [
      // Main-board 10% ETF tick-exact & tolerance
      {
        open: 1.1,
        high: 1.1,
        low: 1.1,
        close: 1.1,
        prevClose: 1.0,
        code: '512480.SH',
        name: '半导体ETF',
        ts: reformDayTs,
      },
      {
        open: 1.096,
        high: 1.096,
        low: 1.096,
        close: 1.096,
        prevClose: 1.0,
        code: '512480.SH',
        name: '半导体ETF',
        ts: reformDayTs,
        tol: FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE,
      },
      {
        open: 0.9,
        high: 0.9,
        low: 0.9,
        close: 0.9,
        prevClose: 1.0,
        code: '512480.SH',
        name: '半导体ETF',
        ts: reformDayTs,
      },
      // 588 STAR ETF 20%
      {
        open: 1.2,
        high: 1.2,
        low: 1.2,
        close: 1.2,
        prevClose: 1.0,
        code: '588200.SH',
        name: '科创50ETF',
        ts: preReformTs,
      },
      {
        open: 0.804,
        high: 0.804,
        low: 0.804,
        close: 0.804,
        prevClose: 1.0,
        code: '588200.SH',
        name: '科创芯片ETF',
        ts: reformDayTs,
        tol: FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE,
      },
      // Segmented ChiNext ETF before & after 2020-08-24
      {
        open: 1.1,
        high: 1.1,
        low: 1.1,
        close: 1.1,
        prevClose: 1.0,
        code: '159915.SZ',
        name: '创业板ETF',
        ts: preReformTs,
      },
      {
        open: 1.1,
        high: 1.1,
        low: 1.1,
        close: 1.1,
        prevClose: 1.0,
        code: '159915.SZ',
        name: '创业板ETF',
        ts: reformDayTs,
      },
      {
        open: 0.8,
        high: 0.8,
        low: 0.8,
        close: 0.8,
        prevClose: 1.0,
        code: '159915.SZ',
        name: '创业板ETF',
        ts: reformDayTs,
      },
      // Non-one-word & invalid prevClose
      {
        open: 1.09,
        high: 1.1,
        low: 1.09,
        close: 1.1,
        prevClose: 1.0,
        code: '512480.SH',
        ts: reformDayTs,
      },
      {
        open: 1.1,
        high: 1.1,
        low: 1.1,
        close: 1.1,
        prevClose: 0,
        code: '512480.SH',
        ts: reformDayTs,
      },
    ];

    for (const c of cases) {
      const bar = makeBar(
        c.open,
        c.high,
        c.low,
        c.close,
        c.code,
        new Date(c.ts),
      );
      const opts = c.tol !== undefined ? { toleranceRatio: c.tol } : undefined;
      expect(
        isOneWordLimitUpRaw(
          c.open,
          c.high,
          c.low,
          c.close,
          c.prevClose,
          c.code,
          c.ts,
          c.name,
          opts,
        ),
      ).toBe(isOneWordLimitUp(bar, c.prevClose, c.name, opts));
      expect(
        isOneWordLimitDownRaw(
          c.open,
          c.high,
          c.low,
          c.close,
          c.prevClose,
          c.code,
          c.ts,
          c.name,
          opts,
        ),
      ).toBe(isOneWordLimitDown(bar, c.prevClose, c.name, opts));
    }

    expect(() =>
      isOneWordLimitUpRaw(
        1.1,
        1.1,
        1.1,
        1.1,
        1.0,
        '512480.SH',
        reformDayTs,
        undefined,
        {
          toleranceRatio: -0.001,
        },
      ),
    ).toThrow(RangeError);
    expect(() =>
      isOneWordLimitDownRaw(
        0.9,
        0.9,
        0.9,
        0.9,
        1.0,
        '512480.SH',
        reformDayTs,
        undefined,
        {
          toleranceRatio: Number.NaN,
        },
      ),
    ).toThrow(RangeError);
  });
});
