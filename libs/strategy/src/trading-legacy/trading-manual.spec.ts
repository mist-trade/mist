import type { TradingDecision } from '../trading-shared/domain.types';
import { buildTradingManual } from './manual';

function makeEmptyDecision(): TradingDecision {
  return {
    instructions: [],
    rejections: [],
    accountAfter: {
      cashLi: 1_000_000_000n,
      positions: new Map(),
      tradingDay: '2026-11-30',
    },
  };
}

describe('buildTradingManual (isDailyClose header formatting)', () => {
  it('renders YYYY-MM-DD（日线收盘）for UTC midnight daily bar when isDailyClose=true', () => {
    const text = buildTradingManual({
      securityCode: '000001',
      securityName: '平安银行',
      effectiveTime: new Date('2026-11-29T16:00:00.000Z'),
      isDailyClose: true,
      decision: makeEmptyDecision(),
    });

    expect(text).toContain('2026-11-30（日线收盘）');
    expect(text).not.toContain('2026-11-29');
  });

  it('renders YYYY-MM-DD（日线收盘）for daily available timestamp when isDailyClose=true', () => {
    const text = buildTradingManual({
      securityCode: '000001',
      securityName: '平安银行',
      effectiveTime: new Date('2026-11-30T07:01:00.000Z'),
      isDailyClose: true,
      decision: makeEmptyDecision(),
    });

    expect(text).toContain('2026-11-30（日线收盘）');
  });

  it('preserves YYYY-MM-DD HH:mm format when isDailyClose is omitted or false', () => {
    const textDefault = buildTradingManual({
      securityCode: '000001',
      securityName: '平安银行',
      effectiveTime: new Date('2026-11-30T07:01:00.000Z'),
      decision: makeEmptyDecision(),
    });
    const textFalse = buildTradingManual({
      securityCode: '000001',
      securityName: '平安银行',
      effectiveTime: new Date('2026-11-30T07:01:00.000Z'),
      isDailyClose: false,
      decision: makeEmptyDecision(),
    });

    expect(textDefault).toContain('| 2026-11-30 15:01 ｜');
    expect(textFalse).toContain('| 2026-11-30 15:01 ｜');
  });
});
