import {
  normalizeVirtualFillTradingDay,
  virtualFillTradingDayTransformer,
} from './virtual-fill-event.entity';

describe('virtualFillTradingDayTransformer', () => {
  it('normalizes a Date read from MySQL (16:00Z = Shanghai next-day midnight) into YYYY-MM-DD', () => {
    const raw = new Date('2026-12-08T16:00:00.000Z');

    expect(virtualFillTradingDayTransformer.from(raw)).toBe('2026-12-09');
    expect(normalizeVirtualFillTradingDay(raw)).toBe('2026-12-09');
  });

  it('normalizes ISO timestamp strings and keeps plain YYYY-MM-DD on read and write', () => {
    expect(
      virtualFillTradingDayTransformer.from('2026-12-08T16:00:00.000Z'),
    ).toBe('2026-12-09');
    expect(virtualFillTradingDayTransformer.from('2026-12-09')).toBe(
      '2026-12-09',
    );
    expect(virtualFillTradingDayTransformer.to('2026-12-09')).toBe(
      '2026-12-09',
    );
    expect(
      virtualFillTradingDayTransformer.to(new Date('2026-12-08T16:00:00.000Z')),
    ).toBe('2026-12-09');
  });
});
