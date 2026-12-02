import pl from 'nodejs-polars';
import {
  computeMacdSeries,
  computeMacdObservation,
  IndicatorInputError,
  IndicatorValueError,
} from '../index';

function referenceBaselineMacd(
  closes: readonly number[],
  fastPeriod = 12,
  slowPeriod = 26,
  signalPeriod = 9,
) {
  const refEma = (arr: readonly number[], period: number): number[] => {
    const s = pl.Series('v', arr as number[]).cast(pl.Float64);
    const sma = s.rollingMean(period).toArray() as (number | null)[];
    const seed = sma[period - 1] as number;
    const tail = [seed, ...arr.slice(period)];
    return pl
      .Series('tail', tail)
      .cast(pl.Float64)
      .ewmMean(2 / (period + 1), false)
      .toArray() as number[];
  };
  const fastTail = refEma(closes, fastPeriod);
  const slowTail = refEma(closes, slowPeriod);
  const fastForSlow = fastTail.slice(slowPeriod - fastPeriod);
  const dif = fastForSlow.map((v, i) => v - slowTail[i]);
  const signal = refEma(dif, signalPeriod);
  const macd = dif.slice(signalPeriod - 1);
  const histogram = macd.map((v, i) => v - signal[i]);
  return {
    begIndex: closes.length - macd.length,
    macd,
    signal,
    histogram,
  };
}

describe('computeMacdSeries', () => {
  const close = Array.from(
    { length: 80 },
    (_, index) => 100 + Math.sin(index / 3) * 5 + index * 0.7,
  );

  it('matches the historical IndicatorService output exactly (golden)', () => {
    const result = computeMacdSeries(close);

    expect(result.begIndex).toBe(33);
    expect(result.macd).toHaveLength(47);
    expect(result.signal).toHaveLength(47);
    expect(result.histogram).toHaveLength(47);
    expect(result.macd[0]).toBeCloseTo(4.010272, 6);
    expect(result.signal[0]).toBeCloseTo(5.290475, 6);
    expect(result.histogram[0]).toBeCloseTo(-1.280203, 6);
  });

  it('aligns output so that out[i] corresponds to in[i + begIndex]', () => {
    const result = computeMacdSeries(close);

    expect(close[result.begIndex]).toBe(close[33]);
    expect(result.macd.length + result.begIndex).toBe(close.length);
  });

  it('is deterministic and does not mutate its input', () => {
    const snapshot = [...close];
    const first = computeMacdSeries(close);
    const second = computeMacdSeries(close);

    expect(second).toEqual(first);
    expect(close).toEqual(snapshot);
    expect(Object.isFrozen(close)).toBe(false); // caller's array untouched
  });

  it('returns empty output with begIndex == input length for empty input', () => {
    const result = computeMacdSeries([]);

    expect(result.begIndex).toBe(0);
    expect(result.macd).toEqual([]);
    expect(result.signal).toEqual([]);
    expect(result.histogram).toEqual([]);
  });

  it('returns empty output for insufficient warm-up (no error)', () => {
    const result = computeMacdSeries(close.slice(0, 10));

    expect(result.macd).toEqual([]);
    expect(result.begIndex).toBe(10);
  });

  it('supports custom fast, slow, and signal periods', () => {
    // Custom shorter periods (5, 10, 3)
    const customResult = computeMacdSeries(close, {
      fastPeriod: 5,
      slowPeriod: 10,
      signalPeriod: 3,
    });

    const expectedMinLen = 10 + 3 - 1; // 12
    expect(customResult.begIndex).toBe(expectedMinLen - 1); // 11
    expect(customResult.macd.length).toBe(close.length - (expectedMinLen - 1));
    expect(customResult.signal.length).toBe(customResult.macd.length);
    expect(customResult.histogram.length).toBe(customResult.macd.length);
  });

  it('validates custom period parameters', () => {
    expect(() =>
      computeMacdSeries(close, { fastPeriod: 20, slowPeriod: 10 }),
    ).toThrow(IndicatorInputError);

    expect(() => computeMacdSeries(close, { fastPeriod: -1 })).toThrow(
      IndicatorInputError,
    );
  });

  it.each([80, 2000])(
    'maintains < 1e-12 numerical parity vs rollingMean baseline on %i bars',
    (length) => {
      const series = Array.from(
        { length },
        (_, index) => 100 + Math.sin(index / 3) * 5 + index * 0.7,
      );
      const actual = computeMacdSeries(series);
      const baseline = referenceBaselineMacd(series);

      expect(actual.begIndex).toBe(baseline.begIndex);
      expect(actual.macd.length).toBe(baseline.macd.length);

      let maxDiff = 0;
      for (let i = 0; i < actual.macd.length; i += 1) {
        maxDiff = Math.max(
          maxDiff,
          Math.abs(actual.macd[i] - baseline.macd[i]),
          Math.abs(actual.signal[i] - baseline.signal[i]),
          Math.abs(actual.histogram[i] - baseline.histogram[i]),
        );
      }
      expect(maxDiff).toBeLessThan(1e-12);
    },
  );
});

describe('computeMacdObservation', () => {
  const close = Array.from(
    { length: 130 },
    (_, index) => 100 + Math.sin(index / 3) * 5 + index * 0.7,
  );

  it('matches the trailing series value (invariant)', () => {
    const series = computeMacdSeries(close);
    const observation = computeMacdObservation(close, { windowSize: 130 });

    expect(observation.line).toBeCloseTo(series.macd.at(-1) as number, 12);
    expect(observation.signal).toBeCloseTo(series.signal.at(-1) as number, 12);
    expect(observation.histogram).toBeCloseTo(
      series.histogram.at(-1) as number,
      12,
    );
  });

  it('enforces an exact window size', () => {
    expect(() =>
      computeMacdObservation(close.slice(0, 129), { windowSize: 130 }),
    ).toThrow(IndicatorInputError);
  });

  it('accepts any sufficient window when windowSize is omitted', () => {
    const observation = computeMacdObservation(close);

    expect(Number.isFinite(observation.line)).toBe(true);
    expect(Number.isFinite(observation.signal)).toBe(true);
    expect(Number.isFinite(observation.histogram)).toBe(true);
  });

  it('throws IndicatorValueError when the trailing value is unavailable', () => {
    expect(() =>
      computeMacdObservation(close.slice(0, 10), { windowSize: 10 }),
    ).toThrow(IndicatorValueError);
  });
});
