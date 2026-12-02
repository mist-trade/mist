import {
  validateBarSeriesWithPolars,
  type BarSeriesIntegrityInput,
} from './bar-series-integrity';

function makeBar(
  index: number,
  overrides?: Partial<BarSeriesIntegrityInput>,
): BarSeriesIntegrityInput {
  return {
    period: 5,
    timestamp: new Date(Date.UTC(2026, 0, 1, 9, 30) + index * 60_000),
    open: 10 + index * 0.1,
    high: 11 + index * 0.1,
    low: 9 + index * 0.1,
    close: 10.5 + index * 0.1,
    ...overrides,
  };
}

describe('validateBarSeriesWithPolars', () => {
  it('returns insufficient_bars when bars length is below max(1, minRequiredBars)', () => {
    expect(validateBarSeriesWithPolars([], 1)).toEqual({
      ok: false,
      reason: 'insufficient_bars',
    });
    expect(validateBarSeriesWithPolars([makeBar(0), makeBar(1)], 3)).toEqual({
      ok: false,
      reason: 'insufficient_bars',
    });
  });

  it('returns ok: true for valid chronologically non-decreasing bars', () => {
    const bars = Array.from({ length: 10 }, (_, i) => makeBar(i));
    expect(validateBarSeriesWithPolars(bars, 5)).toEqual({ ok: true });
  });

  it('detects contains_null_or_nan for NaN or null/undefined OHLC values', () => {
    const barsNan = [makeBar(0), makeBar(1, { close: Number.NaN }), makeBar(2)];
    expect(validateBarSeriesWithPolars(barsNan, 3)).toEqual({
      ok: false,
      reason: 'contains_null_or_nan',
    });

    const barsNull = [
      makeBar(0),
      makeBar(1, { open: null as unknown as number }),
      makeBar(2),
    ];
    expect(validateBarSeriesWithPolars(barsNull, 3)).toEqual({
      ok: false,
      reason: 'contains_null_or_nan',
    });

    for (const field of ['open', 'high', 'low', 'close'] as const) {
      expect(
        validateBarSeriesWithPolars(
          [makeBar(0), makeBar(1, { [field]: Number.NaN }), makeBar(2)],
          3,
        ),
      ).toEqual({
        ok: false,
        reason: 'contains_null_or_nan',
      });
    }
  });

  it('detects timestamp_reversed when timestamp decreases', () => {
    const bars = [
      makeBar(0),
      makeBar(2),
      makeBar(1), // reversed
    ];
    expect(validateBarSeriesWithPolars(bars, 3)).toEqual({
      ok: false,
      reason: 'timestamp_reversed',
    });
  });

  it('detects invalid_price when any OHLC price is negative', () => {
    for (const field of ['open', 'high', 'low', 'close'] as const) {
      const bars = [makeBar(0), makeBar(1, { [field]: -0.5 }), makeBar(2)];
      expect(validateBarSeriesWithPolars(bars, 3)).toEqual({
        ok: false,
        reason: 'invalid_price',
      });
    }
  });

  it('detects price_boundary_violation when high < low', () => {
    const bars = [makeBar(0), makeBar(1, { high: 8, low: 10 }), makeBar(2)];
    expect(validateBarSeriesWithPolars(bars, 3)).toEqual({
      ok: false,
      reason: 'price_boundary_violation',
    });
  });

  it('enforces exact failure precedence across coexisting anomalies', () => {
    // 1. insufficient_bars beats contains_null_or_nan
    expect(
      validateBarSeriesWithPolars([makeBar(0, { close: Number.NaN })], 2),
    ).toEqual({
      ok: false,
      reason: 'insufficient_bars',
    });

    // 2. contains_null_or_nan beats timestamp_reversed, invalid_price, price_boundary_violation
    expect(
      validateBarSeriesWithPolars(
        [
          makeBar(2),
          makeBar(1, { close: Number.NaN, low: -1, high: 5 }),
          makeBar(3),
        ],
        3,
      ),
    ).toEqual({
      ok: false,
      reason: 'contains_null_or_nan',
    });

    // 3. timestamp_reversed beats invalid_price and price_boundary_violation
    expect(
      validateBarSeriesWithPolars(
        [makeBar(2), makeBar(1, { low: -1, high: -2 }), makeBar(3)],
        3,
      ),
    ).toEqual({
      ok: false,
      reason: 'timestamp_reversed',
    });

    // 4. invalid_price beats price_boundary_violation
    expect(
      validateBarSeriesWithPolars(
        [makeBar(0), makeBar(1, { high: -2, low: -1 }), makeBar(2)],
        3,
      ),
    ).toEqual({
      ok: false,
      reason: 'invalid_price',
    });
  });
});
