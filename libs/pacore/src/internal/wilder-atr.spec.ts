import { PaK } from '../contracts';
import { computeWilderAtrLiSeries, computeWilderAtrSeries } from './wilder-atr';

function makeBar(
  index: number,
  open: number,
  high: number,
  low: number,
  close: number,
): PaK {
  return {
    id: index,
    time: new Date(Date.UTC(2023, 0, 2 + index, 1, 30, 0)),
    open,
    high,
    low,
    close,
  };
}

describe('computeWilderAtrSeries', () => {
  it('computes SMA seed and Wilder smoothing accurately', () => {
    const bars: PaK[] = [
      makeBar(0, 10, 12, 10, 11), // TR = 2
      makeBar(1, 11, 13, 10, 12), // TR = max(3, 2, 1) = 3
      makeBar(2, 12, 14, 11, 13), // TR = max(3, 2, 1) = 3
      makeBar(3, 13, 18, 12, 17), // TR = max(6, 5, 1) = 6
    ];

    const atr = computeWilderAtrSeries(bars, 3);
    expect(atr[0]).toBeNull();
    expect(atr[1]).toBeNull();
    // seed = (2 + 3 + 3) / 3 = 2.666666...
    expect(atr[2]).toBeCloseTo(8 / 3, 10);
    // next = ((8/3) * 2 + 6) / 3 = (34/3) / 3 = 34/9
    expect(atr[3]).toBeCloseTo(34 / 9, 10);

    const atrLi = computeWilderAtrLiSeries(bars, 3);
    expect(atrLi[0]).toBeNull();
    expect(atrLi[2]).toBe(2667n);
    expect(atrLi[3]).toBe(3778n);
  });

  it('returns nulls when series is shorter than period', () => {
    const bars = [makeBar(0, 1, 2, 1, 1.5), makeBar(1, 1.5, 2.1, 1.4, 2)];
    expect(computeWilderAtrSeries(bars, 14)).toEqual([null, null]);
  });
});
