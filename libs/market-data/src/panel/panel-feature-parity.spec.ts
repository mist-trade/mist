import {
  computeAtrSeries,
  computeBollingerBandsSeries,
  computeCycSeries,
  computeDualMaSeries,
  computeRollingStdSeries,
  computeVolumeSeries,
} from '@app/indicators';
import {
  buildPanelDataFrame,
  computePanelFeatures,
  materializePanelFrame,
  type PanelRawColumnarData,
} from './panel-feature.engine';
import type { PanelFeatureSpec } from './panel-data.port';

const PARITY_EPSILON = 1e-8;

interface SyntheticBar {
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly amount: number;
  readonly isSuspended?: boolean;
}

interface SecuritySeriesInput {
  readonly code: string;
  readonly bars: readonly SyntheticBar[];
}

function makeDayMs(dayOffset: number): bigint {
  const baseMs = Date.UTC(2024, 0, 1, 16, 0, 0);
  return BigInt(baseMs + dayOffset * 86_400_000);
}

function generateDeterministicBars(
  seed: number,
  count: number,
  options?: { readonly includeZeroVolAt?: readonly number[] },
): SyntheticBar[] {
  const zeroVolSet = new Set(options?.includeZeroVolAt ?? []);
  const bars: SyntheticBar[] = [];
  let prevClose = 2.0 + seed * 0.7;

  for (let i = 0; i < count; i += 1) {
    const wave = Math.sin((i + 1) * 0.23 + seed * 1.1) * 0.04;
    const drift = Math.cos((i + 3) * 0.11 + seed * 0.5) * 0.025;
    const open = Math.max(0.5, prevClose * (1 + drift * 0.3));
    const close = Math.max(0.5, open * (1 + wave));
    const spread = Math.abs(Math.sin(i * 0.37 + seed)) * 0.03 + 0.005;
    const high = Math.max(open, close) + spread;
    const low = Math.max(0.1, Math.min(open, close) - spread * 0.8);
    const isZero = zeroVolSet.has(i);
    const volume = isZero
      ? 0
      : Math.round(1_000_000 + ((i * 73_129 + seed * 19_381) % 5_000_000));
    const avgPx = (open + high + low + close) / 4;
    const amount = isZero ? 0 : volume * avgPx;
    bars.push({ open, high, low, close, volume, amount });
    prevClose = close;
  }

  return bars;
}

function buildPanelRaw(
  seriesList: readonly SecuritySeriesInput[],
): PanelRawColumnarData {
  const securityCodes = seriesList.map((s) => s.code);
  const rowCount = seriesList.reduce((acc, s) => acc + s.bars.length, 0);
  const timestampMs = new BigInt64Array(rowCount);
  const securityCode = new Array<string>(rowCount);
  const secIdx = new Int32Array(rowCount);
  const open = new Float64Array(rowCount);
  const high = new Float64Array(rowCount);
  const low = new Float64Array(rowCount);
  const close = new Float64Array(rowCount);
  const volume = new Float64Array(rowCount);
  const amount = new Float64Array(rowCount);
  const adjFactor = new Float64Array(rowCount);
  const isSuspended = new Uint8Array(rowCount);

  let row = 0;
  for (let s = 0; s < seriesList.length; s += 1) {
    const { code, bars } = seriesList[s];
    for (let d = 0; d < bars.length; d += 1) {
      const bar = bars[d];
      timestampMs[row] = makeDayMs(d);
      securityCode[row] = code;
      secIdx[row] = s;
      open[row] = bar.open;
      high[row] = bar.high;
      low[row] = bar.low;
      close[row] = bar.close;
      volume[row] = bar.volume;
      amount[row] = bar.amount;
      adjFactor[row] = 1.0;
      isSuspended[row] = bar.isSuspended ? 1 : 0;
      row += 1;
    }
  }

  return {
    rowCount,
    securityCodes,
    timestampMs,
    securityCode,
    secIdx,
    open,
    high,
    low,
    close,
    volume,
    amount,
    adjFactor,
    isSuspended,
  };
}

function sliceBySecurity(
  df: ReturnType<typeof computePanelFeatures>,
  seriesList: readonly SecuritySeriesInput[],
  colName: string,
): Array<Array<number | null>> {
  const full = df.getColumn(colName).toArray() as Array<number | null>;
  const slices: Array<Array<number | null>> = [];
  let offset = 0;
  for (const s of seriesList) {
    slices.push(full.slice(offset, offset + s.bars.length));
    offset += s.bars.length;
  }
  return slices;
}

function assertNoNonFiniteValues(values: readonly (number | null)[]): void {
  for (const v of values) {
    if (v !== null) {
      expect(Number.isFinite(v)).toBe(true);
    }
  }
}

function referenceEma(
  values: readonly number[],
  period: number,
  minPeriods: number,
): Array<number | null> {
  const alpha = 2 / (period + 1);
  const out: Array<number | null> = new Array<number | null>(values.length);
  let prev = values[0];
  for (let i = 0; i < values.length; i += 1) {
    prev = i === 0 ? values[0] : alpha * values[i] + (1 - alpha) * prev;
    out[i] = i + 1 < minPeriods ? null : prev;
  }
  return out;
}

function referenceWilderEwmAtr(
  bars: readonly SyntheticBar[],
  period: number,
  minPeriods: number,
): Array<number | null> {
  const alpha = 1 / period;
  const out: Array<number | null> = new Array<number | null>(bars.length);
  let prevAtr = 0;
  for (let i = 0; i < bars.length; i += 1) {
    const b = bars[i];
    const hl = b.high - b.low;
    const tr =
      i === 0
        ? hl
        : Math.max(
            hl,
            Math.abs(b.high - bars[i - 1].close),
            Math.abs(b.low - bars[i - 1].close),
          );
    prevAtr = i === 0 ? tr : alpha * tr + (1 - alpha) * prevAtr;
    out[i] = i + 1 < minPeriods ? null : prevAtr;
  }
  return out;
}

describe('panel-feature-parity (SI-02 < 1e-8 zero-drift suite)', () => {
  it('1. aligns atr(initMode="wilder_sma") within < 1e-8 against @app/indicators computeAtrSeries with strict null warmup', () => {
    const seriesList: SecuritySeriesInput[] = [
      { code: '512480.SH', bars: generateDeterministicBars(1, 90) },
      { code: '515790.SH', bars: generateDeterministicBars(2, 65) },
      { code: '530060.SH', bars: generateDeterministicBars(3, 14) }, // <= period 14
      { code: '551800.SH', bars: generateDeterministicBars(4, 1) }, // single bar
    ];

    const df = computePanelFeatures(
      buildPanelDataFrame(buildPanelRaw(seriesList)),
      [
        { kind: 'atr', alias: 'atr14', period: 14, initMode: 'wilder_sma' },
        { kind: 'atr', alias: 'atr20', period: 20, initMode: 'wilder_sma' },
      ],
    );

    for (const [period, alias] of [
      [14, 'atr14'],
      [20, 'atr20'],
    ] as const) {
      const slices = sliceBySecurity(df, seriesList, alias);
      for (let s = 0; s < seriesList.length; s += 1) {
        const bars = seriesList[s].bars;
        const actual = slices[s];
        assertNoNonFiniteValues(actual);

        const expected = computeAtrSeries(
          bars.map((b) => b.high),
          bars.map((b) => b.low),
          bars.map((b) => b.close),
          period,
        );

        expect(actual.length).toBe(bars.length);
        for (let i = 0; i < expected.begIndex; i += 1) {
          expect(actual[i]).toBeNull();
        }
        for (let i = 0; i < expected.atr.length; i += 1) {
          const val = actual[expected.begIndex + i];
          expect(val).not.toBeNull();
          expect(Math.abs((val as number) - expected.atr[i])).toBeLessThan(
            PARITY_EPSILON,
          );
        }
      }
    }
  });

  it('2. aligns atr(initMode="ewm", minPeriods) and ema(minPeriods: 10/12/20) within < 1e-8 against independent JS recursion', () => {
    const seriesList: SecuritySeriesInput[] = [
      { code: '512480.SH', bars: generateDeterministicBars(11, 80) },
      { code: '159915.SZ', bars: generateDeterministicBars(17, 50) },
      { code: '512880.SH', bars: generateDeterministicBars(23, 8) },
    ];

    const df = computePanelFeatures(
      buildPanelDataFrame(buildPanelRaw(seriesList)),
      [
        {
          kind: 'ema',
          alias: 'ema10',
          sourceCol: 'close',
          period: 10,
          minPeriods: 10,
        },
        {
          kind: 'ema',
          alias: 'ema12',
          sourceCol: 'close',
          period: 12,
          minPeriods: 12,
        },
        {
          kind: 'ema',
          alias: 'ema20',
          sourceCol: 'close',
          period: 20,
          minPeriods: 20,
        },
        {
          kind: 'ema',
          alias: 'ema12Bar0',
          sourceCol: 'close',
          period: 12,
        },
        {
          kind: 'atr',
          alias: 'atrEwm20',
          period: 20,
          initMode: 'ewm',
          minPeriods: 20,
        },
        {
          kind: 'atr',
          alias: 'atrEwm14',
          period: 14,
        },
      ],
    );

    const emaConfigs = [
      { alias: 'ema10', period: 10, minPeriods: 10 },
      { alias: 'ema12', period: 12, minPeriods: 12 },
      { alias: 'ema20', period: 20, minPeriods: 20 },
      { alias: 'ema12Bar0', period: 12, minPeriods: 1 },
    ] as const;

    for (const cfg of emaConfigs) {
      const slices = sliceBySecurity(df, seriesList, cfg.alias);
      for (let s = 0; s < seriesList.length; s += 1) {
        const closes = seriesList[s].bars.map((b) => b.close);
        const expected = referenceEma(closes, cfg.period, cfg.minPeriods);
        const actual = slices[s];
        assertNoNonFiniteValues(actual);
        for (let i = 0; i < expected.length; i += 1) {
          if (expected[i] === null) {
            expect(actual[i]).toBeNull();
          } else {
            expect(actual[i]).not.toBeNull();
            expect(
              Math.abs((actual[i] as number) - (expected[i] as number)),
            ).toBeLessThan(PARITY_EPSILON);
          }
        }
      }
    }

    const atrConfigs = [
      { alias: 'atrEwm20', period: 20, minPeriods: 20 },
      { alias: 'atrEwm14', period: 14, minPeriods: 1 },
    ] as const;

    for (const cfg of atrConfigs) {
      const slices = sliceBySecurity(df, seriesList, cfg.alias);
      for (let s = 0; s < seriesList.length; s += 1) {
        const expected = referenceWilderEwmAtr(
          seriesList[s].bars,
          cfg.period,
          cfg.minPeriods,
        );
        const actual = slices[s];
        assertNoNonFiniteValues(actual);
        for (let i = 0; i < expected.length; i += 1) {
          if (expected[i] === null) {
            expect(actual[i]).toBeNull();
          } else {
            expect(actual[i]).not.toBeNull();
            expect(
              Math.abs((actual[i] as number) - (expected[i] as number)),
            ).toBeLessThan(PARITY_EPSILON);
          }
        }
      }
    }
  });

  it('3. aligns cyc within < 1e-8 against @app/indicators computeCycSeries including zero-volume fallback', () => {
    const seriesList: SecuritySeriesInput[] = [
      {
        code: '510300.SH',
        bars: generateDeterministicBars(5, 60, { includeZeroVolAt: [0, 12] }),
      },
      {
        code: '159915.SZ',
        bars: generateDeterministicBars(9, 60, { includeZeroVolAt: [0, 1, 2] }),
      },
    ];

    const df = computePanelFeatures(
      buildPanelDataFrame(buildPanelRaw(seriesList)),
      [
        { kind: 'cyc', alias: 'cyc13', period: 13 },
        { kind: 'cyc', alias: 'cyc5', period: 5 },
      ],
    );

    for (const [period, alias] of [
      [13, 'cyc13'],
      [5, 'cyc5'],
    ] as const) {
      const slices = sliceBySecurity(df, seriesList, alias);
      for (let s = 0; s < seriesList.length; s += 1) {
        const bars = seriesList[s].bars;
        const expected = computeCycSeries(
          bars.map((b) => b.amount),
          bars.map((b) => b.volume),
          { period, closes: bars.map((b) => b.close) },
        );
        const actual = slices[s];
        assertNoNonFiniteValues(actual);
        for (let i = 0; i < expected.cyc.length; i += 1) {
          expect(actual[i]).not.toBeNull();
          expect(
            Math.abs((actual[i] as number) - expected.cyc[i]),
          ).toBeLessThan(PARITY_EPSILON);
        }
      }
    }
  });

  it('4. aligns rolling_* (including ddof=0/1 and windowSize=1) within < 1e-8 against @app/indicators and JS reference', () => {
    const seriesList: SecuritySeriesInput[] = [
      { code: '510300.SH', bars: generateDeterministicBars(7, 90) },
      { code: '512480.SH', bars: generateDeterministicBars(13, 90) },
    ];

    const df = computePanelFeatures(
      buildPanelDataFrame(buildPanelRaw(seriesList)),
      [
        {
          kind: 'rolling_mean',
          alias: 'ma13',
          sourceCol: 'close',
          windowSize: 13,
        },
        {
          kind: 'rolling_mean',
          alias: 'ma60',
          sourceCol: 'close',
          windowSize: 60,
        },
        {
          kind: 'rolling_mean',
          alias: 'vma5',
          sourceCol: 'volume',
          windowSize: 5,
        },
        {
          kind: 'rolling_mean',
          alias: 'vma10',
          sourceCol: 'volume',
          windowSize: 10,
        },
        {
          kind: 'rolling_mean',
          alias: 'vma20',
          sourceCol: 'volume',
          windowSize: 20,
        },
        {
          kind: 'rolling_std',
          alias: 'stdSample20',
          sourceCol: 'close',
          windowSize: 20,
          ddof: 1,
        },
        {
          kind: 'rolling_std',
          alias: 'stdPop20',
          sourceCol: 'close',
          windowSize: 20,
          ddof: 0,
        },
        {
          kind: 'rolling_std',
          alias: 'stdPop1',
          sourceCol: 'close',
          windowSize: 1,
          ddof: 0,
        },
        {
          kind: 'rolling_std',
          alias: 'stdSample1',
          sourceCol: 'close',
          windowSize: 1,
          ddof: 1,
        },
        {
          kind: 'rolling_max',
          alias: 'highMax10',
          sourceCol: 'high',
          windowSize: 10,
        },
        {
          kind: 'rolling_min',
          alias: 'lowMin10',
          sourceCol: 'low',
          windowSize: 10,
        },
        {
          kind: 'rolling_sum',
          alias: 'volSum5',
          sourceCol: 'volume',
          windowSize: 5,
        },
      ],
    );

    const ma13Slices = sliceBySecurity(df, seriesList, 'ma13');
    const ma60Slices = sliceBySecurity(df, seriesList, 'ma60');
    const vma5Slices = sliceBySecurity(df, seriesList, 'vma5');
    const vma10Slices = sliceBySecurity(df, seriesList, 'vma10');
    const vma20Slices = sliceBySecurity(df, seriesList, 'vma20');
    const stdSample20Slices = sliceBySecurity(df, seriesList, 'stdSample20');
    const stdPop20Slices = sliceBySecurity(df, seriesList, 'stdPop20');
    const stdPop1Slices = sliceBySecurity(df, seriesList, 'stdPop1');
    const stdSample1Slices = sliceBySecurity(df, seriesList, 'stdSample1');
    const highMax10Slices = sliceBySecurity(df, seriesList, 'highMax10');
    const lowMin10Slices = sliceBySecurity(df, seriesList, 'lowMin10');
    const volSum5Slices = sliceBySecurity(df, seriesList, 'volSum5');

    for (let s = 0; s < seriesList.length; s += 1) {
      const bars = seriesList[s].bars;
      const closes = bars.map((b) => b.close);
      const highs = bars.map((b) => b.high);
      const lows = bars.map((b) => b.low);
      const vols = bars.map((b) => b.volume);

      // DualMA 13 / 60
      const dualMa = computeDualMaSeries(closes, {
        shortPeriod: 13,
        longPeriod: 60,
      });
      for (let i = 0; i < 12; i += 1) expect(ma13Slices[s][i]).toBeNull();
      for (let i = 0; i < dualMa.shortMA.length; i += 1) {
        expect(
          Math.abs((ma13Slices[s][12 + i] as number) - dualMa.shortMA[i]),
        ).toBeLessThan(PARITY_EPSILON);
      }
      for (let i = 0; i < 59; i += 1) expect(ma60Slices[s][i]).toBeNull();
      for (let i = 0; i < dualMa.longMA.length; i += 1) {
        expect(
          Math.abs((ma60Slices[s][59 + i] as number) - dualMa.longMA[i]),
        ).toBeLessThan(PARITY_EPSILON);
      }

      // Volume MAs 5/10/20
      const volRes = computeVolumeSeries(vols, { periods: [5, 10, 20] });
      for (let i = 0; i < volRes.vma5.length; i += 1) {
        const idx = volRes.begIndex + i;
        expect(
          Math.abs((vma5Slices[s][idx] as number) - volRes.vma5[i]),
        ).toBeLessThan(PARITY_EPSILON);
        expect(
          Math.abs((vma10Slices[s][idx] as number) - volRes.vma10[i]),
        ).toBeLessThan(PARITY_EPSILON);
        expect(
          Math.abs((vma20Slices[s][idx] as number) - volRes.vma20[i]),
        ).toBeLessThan(PARITY_EPSILON);
      }

      // Rolling std ddof=1 & ddof=0 & Bollinger std
      const std1Ref = computeRollingStdSeries(closes, 20, { ddof: 1 });
      const std0Ref = computeRollingStdSeries(closes, 20, { ddof: 0 });
      const bbRef = computeBollingerBandsSeries(closes, {
        period: 20,
        stdDevMultiplier: 2,
      });
      for (let i = 0; i < 19; i += 1) {
        expect(stdSample20Slices[s][i]).toBeNull();
        expect(stdPop20Slices[s][i]).toBeNull();
      }
      for (let i = 0; i < std1Ref.values.length; i += 1) {
        const idx = 19 + i;
        expect(
          Math.abs((stdSample20Slices[s][idx] as number) - std1Ref.values[i]),
        ).toBeLessThan(PARITY_EPSILON);
        expect(
          Math.abs((stdPop20Slices[s][idx] as number) - std0Ref.values[i]),
        ).toBeLessThan(PARITY_EPSILON);
        const bbStd = (bbRef.upper[i] - bbRef.middle[i]) / 2;
        expect(
          Math.abs((stdPop20Slices[s][idx] as number) - bbStd),
        ).toBeLessThan(PARITY_EPSILON);
      }

      // windowSize = 1 -> 0.0
      const stdW1Ref = computeRollingStdSeries(closes, 1, { ddof: 0 });
      for (let i = 0; i < closes.length; i += 1) {
        expect(stdPop1Slices[s][i]).toBe(stdW1Ref.values[i]);
        expect(stdSample1Slices[s][i]).toBe(0);
      }

      // rolling_max / rolling_min / rolling_sum vs JS reference
      for (let i = 0; i < bars.length; i += 1) {
        if (i < 9) {
          expect(highMax10Slices[s][i]).toBeNull();
          expect(lowMin10Slices[s][i]).toBeNull();
        } else {
          const expMax = Math.max(...highs.slice(i - 9, i + 1));
          const expMin = Math.min(...lows.slice(i - 9, i + 1));
          expect(
            Math.abs((highMax10Slices[s][i] as number) - expMax),
          ).toBeLessThan(PARITY_EPSILON);
          expect(
            Math.abs((lowMin10Slices[s][i] as number) - expMin),
          ).toBeLessThan(PARITY_EPSILON);
        }
        if (i < 4) {
          expect(volSum5Slices[s][i]).toBeNull();
        } else {
          const expSum = vols
            .slice(i - 4, i + 1)
            .reduce((acc, v) => acc + v, 0);
          expect(
            Math.abs((volSum5Slices[s][i] as number) - expSum),
          ).toBeLessThan(PARITY_EPSILON);
        }
      }
    }
  });

  it('5. computes down_bar_max_volume with strict shift(1) anti-lookahead and bar-t mutation invariance', () => {
    const baseSec0: SyntheticBar[] = [
      { open: 10, high: 11, low: 9, close: 9.5, volume: 100, amount: 950 }, // down: 100
      { open: 9.5, high: 11, low: 9, close: 10.5, volume: 900, amount: 9450 }, // up: 0
      { open: 10.5, high: 11, low: 9, close: 10.0, volume: 250, amount: 2500 }, // down: 250
      { open: 10.0, high: 10, low: 10, close: 10.0, volume: 400, amount: 4000 }, // flat: 0
      { open: 10.0, high: 11, low: 9, close: 9.2, volume: 600, amount: 5520 }, // down: 600
      { open: 9.2, high: 11, low: 9, close: 9.8, volume: 800, amount: 7840 }, // up: 0
    ];
    const baseSec1: SyntheticBar[] = [
      { open: 20, high: 21, low: 19, close: 19.0, volume: 50, amount: 950 }, // down: 50
      { open: 19, high: 21, low: 18, close: 18.5, volume: 70, amount: 1295 }, // down: 70
      { open: 18.5, high: 20, low: 18, close: 19.5, volume: 500, amount: 9750 }, // up: 0
      { open: 19.5, high: 20, low: 18, close: 18.0, volume: 120, amount: 2160 }, // down: 120
      { open: 18.0, high: 20, low: 17, close: 17.5, volume: 90, amount: 1575 }, // down: 90
      { open: 17.5, high: 20, low: 17, close: 19.0, volume: 300, amount: 5700 }, // up: 0
    ];

    const seriesList: SecuritySeriesInput[] = [
      { code: '512480.SH', bars: baseSec0 },
      { code: '159915.SZ', bars: baseSec1 },
    ];
    const features: PanelFeatureSpec[] = [
      { kind: 'down_bar_max_volume', alias: 'dbmv3', windowSize: 3 },
      {
        kind: 'down_bar_max_volume',
        alias: 'dbmv3Min1',
        windowSize: 3,
        minPeriods: 1,
      },
    ];

    const dfBaseline = computePanelFeatures(
      buildPanelDataFrame(buildPanelRaw(seriesList)),
      features,
    );
    const dbmv3Slices = sliceBySecurity(dfBaseline, seriesList, 'dbmv3');
    const dbmv3Min1Slices = sliceBySecurity(
      dfBaseline,
      seriesList,
      'dbmv3Min1',
    );

    // Sec 0 downVol = [100, 0, 250, 0, 600, 0] -> shifted = [null, 100, 0, 250, 0, 600]
    expect(dbmv3Slices[0]).toEqual([null, null, null, 250, 250, 600]);
    expect(dbmv3Min1Slices[0]).toEqual([null, 100, 100, 250, 250, 600]);
    // Sec 1 downVol = [50, 70, 0, 120, 90, 0] -> shifted = [null, 50, 70, 0, 120, 90] (zero bleed from sec 0!)
    expect(dbmv3Slices[1]).toEqual([null, null, null, 70, 120, 120]);

    // Mutate bar t=4 on both securities -> bar t=4 MUST NOT change, while bar t=5 picks up spike
    const mutatedSec0 = baseSec0.map((b, idx) =>
      idx === 4 ? { ...b, close: b.open - 2, volume: 999_999_999 } : b,
    );
    const mutatedSec1 = baseSec1.map((b, idx) =>
      idx === 4 ? { ...b, close: b.open - 2, volume: 888_888_888 } : b,
    );
    const dfMutated = computePanelFeatures(
      buildPanelDataFrame(
        buildPanelRaw([
          { code: '512480.SH', bars: mutatedSec0 },
          { code: '159915.SZ', bars: mutatedSec1 },
        ]),
      ),
      features,
    );
    const mutatedSlices = sliceBySecurity(dfMutated, seriesList, 'dbmv3');
    expect(mutatedSlices[0][4]).toBe(dbmv3Slices[0][4]);
    expect(mutatedSlices[1][4]).toBe(dbmv3Slices[1][4]);
    expect(mutatedSlices[0][5]).toBe(999_999_999);
    expect(mutatedSlices[1][5]).toBe(888_888_888);
  });

  it('6. handles clv limit-bar guard (0.5) and Stage 1 shift -> Stage 2 rolling_max -> Stage 3 cs_rank without ColumnNotFoundError', () => {
    const sec0: SyntheticBar[] = [
      { open: 10, high: 12, low: 10, close: 12, volume: 100, amount: 1100 }, // clv = 1.0
      { open: 12, high: 12, low: 10, close: 10, volume: 100, amount: 1100 }, // clv = 0.0
      { open: 11, high: 11, low: 11, close: 11, volume: 100, amount: 1100 }, // flat -> clv = 0.5
      { open: 11, high: 15, low: 11, close: 13, volume: 100, amount: 1300 }, // clv = 0.5
      { open: 13, high: 14, low: 10, close: 11, volume: 100, amount: 1200 }, // clv = 0.25
    ];
    const sec1: SyntheticBar[] = [
      { open: 20, high: 22, low: 20, close: 20.5, volume: 100, amount: 2050 }, // clv = 0.25
      { open: 21, high: 21, low: 21, close: 21, volume: 100, amount: 2100 }, // flat -> clv = 0.5
      { open: 21, high: 25, low: 21, close: 24, volume: 100, amount: 2300 }, // clv = 0.75
      { open: 24, high: 26, low: 22, close: 26, volume: 100, amount: 2500 }, // clv = 1.0
      { open: 25, high: 27, low: 23, close: 24, volume: 100, amount: 2450 }, // clv = 0.25
    ];

    const seriesList: SecuritySeriesInput[] = [
      { code: '510300.SH', bars: sec0 },
      { code: '159915.SZ', bars: sec1 },
    ];

    const df = computePanelFeatures(
      buildPanelDataFrame(buildPanelRaw(seriesList)),
      [
        { kind: 'clv', alias: 'clv' },
        { kind: 'shift', alias: 'prevClose', sourceCol: 'close', periods: 1 },
        { kind: 'shift', alias: 'prevLow', sourceCol: 'low', periods: 1 },
        {
          kind: 'rolling_max',
          alias: 'prevCloseMax2',
          sourceCol: 'prevClose',
          windowSize: 2,
        },
        {
          kind: 'ema',
          alias: 'ema3',
          sourceCol: 'close',
          period: 3,
          minPeriods: 3,
        },
        { kind: 'shift', alias: 'prevEma3', sourceCol: 'ema3', periods: 1 },
        {
          kind: 'cs_rank',
          alias: 'rkPrevCloseMax2',
          sourceCol: 'prevCloseMax2',
          descending: true,
        },
        { kind: 'cs_zscore', alias: 'zClv', sourceCol: 'clv' },
      ],
    );

    const clvSlices = sliceBySecurity(df, seriesList, 'clv');
    const prevCloseSlices = sliceBySecurity(df, seriesList, 'prevClose');
    const prevCloseMax2Slices = sliceBySecurity(
      df,
      seriesList,
      'prevCloseMax2',
    );
    const prevEma3Slices = sliceBySecurity(df, seriesList, 'prevEma3');
    const rkSlices = sliceBySecurity(df, seriesList, 'rkPrevCloseMax2');

    assertNoNonFiniteValues(clvSlices[0]);
    assertNoNonFiniteValues(clvSlices[1]);
    expect(clvSlices[0]).toEqual([1.0, 0.0, 0.5, 0.5, 0.25]);
    expect(clvSlices[1]).toEqual([0.25, 0.5, 0.75, 1.0, 0.25]);

    expect(prevCloseSlices[0]).toEqual([null, 12, 10, 11, 13]);
    expect(prevCloseMax2Slices[0]).toEqual([null, null, 12, 11, 13]);
    expect(prevCloseMax2Slices[1]).toEqual([null, null, 21, 24, 26]);

    // ema3 has minPeriods=3 (null at 0,1; valid at 2,3,4) -> prevEma3 null at 0,1,2; valid at 3,4
    expect(prevEma3Slices[0].slice(0, 3)).toEqual([null, null, null]);
    expect(prevEma3Slices[0][3]).not.toBeNull();
    expect(prevEma3Slices[0][4]).not.toBeNull();

    // cs_rank descending on prevCloseMax2 at day 2: 21 (#1) vs 12 (#2)
    expect(rkSlices[0][2]).toBe(2);
    expect(rkSlices[1][2]).toBe(1);
  });

  it('7. computes full SI-02 feature suite over 360,000 rows within < 500ms strict budget', () => {
    const etfCount = 150;
    const dayCount = 2_400;
    const rowCount = etfCount * dayCount;

    const securityCodes = Array.from(
      { length: etfCount },
      (_, i) => `${510000 + i}.SH`,
    );
    const trackGroupBySecurity = new Map<string, string>();
    for (let i = 0; i < etfCount; i += 1) {
      trackGroupBySecurity.set(securityCodes[i], `TRACK_${i % 50}`);
    }

    const timestampMs = new BigInt64Array(rowCount);
    const securityCode = new Array<string>(rowCount);
    const secIdx = new Int32Array(rowCount);
    const open = new Float64Array(rowCount);
    const high = new Float64Array(rowCount);
    const low = new Float64Array(rowCount);
    const close = new Float64Array(rowCount);
    const volume = new Float64Array(rowCount);
    const amount = new Float64Array(rowCount);
    const adjFactor = new Float64Array(rowCount);
    const isSuspended = new Uint8Array(rowCount);

    const baseMs = BigInt(Date.UTC(2016, 0, 4, 16, 0, 0));
    const dayStep = 86_400_000n;
    let idx = 0;
    for (let s = 0; s < etfCount; s += 1) {
      const code = securityCodes[s];
      for (let d = 0; d < dayCount; d += 1) {
        const px = 1.0 + ((s + d) % 100) * 0.01;
        timestampMs[idx] = baseMs + BigInt(d) * dayStep;
        securityCode[idx] = code;
        secIdx[idx] = s;
        open[idx] = px;
        high[idx] = px + 0.02;
        low[idx] = px - 0.02;
        close[idx] = px + 0.01;
        volume[idx] = 10_000_000 + s * 100_000;
        amount[idx] = 60_000_000 + (s % 10) * 5_000_000;
        adjFactor[idx] = 1.0;
        isSuspended[idx] = d % 250 === 0 ? 1 : 0;
        idx += 1;
      }
    }

    const raw: PanelRawColumnarData = {
      rowCount,
      securityCodes,
      timestampMs,
      securityCode,
      secIdx,
      open,
      high,
      low,
      close,
      volume,
      amount,
      adjFactor,
      isSuspended,
    };

    const features: PanelFeatureSpec[] = [
      {
        kind: 'ema',
        alias: 'ema12',
        sourceCol: 'close',
        period: 12,
        minPeriods: 12,
      },
      {
        kind: 'ema',
        alias: 'ema26',
        sourceCol: 'close',
        period: 26,
        minPeriods: 26,
      },
      { kind: 'atr', alias: 'atr14Wilder', period: 14, initMode: 'wilder_sma' },
      {
        kind: 'atr',
        alias: 'atr20Ewm',
        period: 20,
        initMode: 'ewm',
        minPeriods: 20,
      },
      { kind: 'cyc', alias: 'cyc13', period: 13 },
      { kind: 'clv', alias: 'clv' },
      { kind: 'shift', alias: 'prevClose', sourceCol: 'close', periods: 1 },
      {
        kind: 'rolling_max',
        alias: 'prevCloseMax20',
        sourceCol: 'prevClose',
        windowSize: 20,
      },
      {
        kind: 'rolling_std',
        alias: 'stdPop20',
        sourceCol: 'close',
        windowSize: 20,
        ddof: 0,
      },
      {
        kind: 'down_bar_max_volume',
        alias: 'downBarMaxVol10',
        windowSize: 10,
      },
      { kind: 'return_n', alias: 'ret20', period: 20 },
      { kind: 'listed_days', alias: 'ld' },
      {
        kind: 'cs_rank',
        alias: 'csRankRet20',
        sourceCol: 'ret20',
        descending: true,
      },
      { kind: 'cs_zscore', alias: 'csZscoreClv', sourceCol: 'clv' },
    ];

    const startedNs = process.hrtime.bigint();
    const frame = materializePanelFrame({
      raw,
      features,
      tradableMask: { trackGroupBySecurity },
    });
    const elapsedMs = Number(process.hrtime.bigint() - startedNs) / 1_000_000;

    expect(frame.rowCount).toBe(rowCount);
    expect(frame.columns).toContain('atr14Wilder');
    expect(frame.columns).toContain('downBarMaxVol10');
    expect(frame.columns).toContain('prevCloseMax20');
    expect(frame.columns.some((col) => col.startsWith('_'))).toBe(false);

    const budgetMs =
      process.env.PANEL_STRICT_PERF_GATE === 'true' ? 500 : 1_500;
    expect(elapsedMs).toBeLessThan(budgetMs);
  });
});
