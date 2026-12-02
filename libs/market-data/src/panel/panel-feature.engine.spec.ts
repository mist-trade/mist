import { EtfAssetClass } from '@app/shared-data';
import {
  buildPanelDataFrame,
  computePanelFeatures,
  computeTradableMask,
  createEmptyRawColumnarData,
  createPanelFrame,
  materializePanelFrame,
  parseShanghaiMidnightMs,
  type PanelRawColumnarData,
} from './panel-feature.engine';
import type {
  PanelFeatureSpec,
  PanelSecurityMetadata,
} from './panel-data.port';

function makeDayMs(dayOffset: number): bigint {
  // 2024-01-02 00:00:00 Asia/Shanghai in UTC ms + dayOffset days
  const baseMs = Date.UTC(2024, 0, 1, 16, 0, 0);
  return BigInt(baseMs + dayOffset * 86_400_000);
}

function buildMultiSecurityRaw(
  configs: Array<{
    code: string;
    days: Array<{
      dayOffset: number;
      open: number;
      high: number;
      low: number;
      close: number;
      volume: number;
      amount: number;
      isSuspended?: boolean;
    }>;
  }>,
): PanelRawColumnarData {
  const securityCodes = configs.map((c) => c.code);
  const total = configs.reduce((sum, c) => sum + c.days.length, 0);
  const timestampMs = new BigInt64Array(total);
  const securityCode = new Array<string>(total);
  const secIdx = new Int32Array(total);
  const open = new Float64Array(total);
  const high = new Float64Array(total);
  const low = new Float64Array(total);
  const close = new Float64Array(total);
  const volume = new Float64Array(total);
  const amount = new Float64Array(total);
  const adjFactor = new Float64Array(total);
  const isSuspended = new Uint8Array(total);

  let row = 0;
  for (let s = 0; s < configs.length; s += 1) {
    const cfg = configs[s];
    for (const bar of cfg.days) {
      timestampMs[row] = makeDayMs(bar.dayOffset);
      securityCode[row] = cfg.code;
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
    rowCount: total,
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

function expectTypedViewsEqual(
  actual: ReturnType<
    ReturnType<typeof materializePanelFrame>['toTypedColumns']
  >,
  expected: ReturnType<
    ReturnType<typeof materializePanelFrame>['toTypedColumns']
  >,
): void {
  expect(actual.rowCount).toBe(expected.rowCount);
  expect(actual.securityCodes).toEqual(expected.securityCodes);
  expect(Array.from(actual.timestampMs)).toEqual(
    Array.from(expected.timestampMs),
  );
  expect(Array.from(actual.secIdx)).toEqual(Array.from(expected.secIdx));
  expect(Array.from(actual.securityRunStarts)).toEqual(
    Array.from(expected.securityRunStarts),
  );
  expect(Array.from(actual.securityRunLengths)).toEqual(
    Array.from(expected.securityRunLengths),
  );
  expect(Array.from(actual.securityRunSecIdx)).toEqual(
    Array.from(expected.securityRunSecIdx),
  );
  expect(Array.from(actual.open)).toEqual(Array.from(expected.open));
  expect(Array.from(actual.high)).toEqual(Array.from(expected.high));
  expect(Array.from(actual.low)).toEqual(Array.from(expected.low));
  expect(Array.from(actual.close)).toEqual(Array.from(expected.close));
  expect(Array.from(actual.volume)).toEqual(Array.from(expected.volume));
  expect(Array.from(actual.amount)).toEqual(Array.from(expected.amount));
  if (expected.adjFactor === undefined) {
    expect(actual.adjFactor).toBeUndefined();
  } else {
    expect(actual.adjFactor).toBeDefined();
    expect(Array.from(actual.adjFactor!)).toEqual(
      Array.from(expected.adjFactor),
    );
  }
  expect(Array.from(actual.isSuspended)).toEqual(
    Array.from(expected.isSuspended),
  );
  expect(Array.from(actual.tradableMask)).toEqual(
    Array.from(expected.tradableMask),
  );
  expect(Object.keys(actual.extra).sort()).toEqual(
    Object.keys(expected.extra).sort(),
  );
  for (const key of Object.keys(expected.extra)) {
    const aArr = actual.extra[key];
    const eArr = expected.extra[key];
    expect(aArr.length).toBe(eArr.length);
    for (let i = 0; i < eArr.length; i += 1) {
      expect(Object.is(aArr[i], eArr[i])).toBe(true);
    }
  }
}

describe('panel-feature.engine', () => {
  describe('parseShanghaiMidnightMs', () => {
    it('parses valid YYYY-MM-DD as Asia/Shanghai midnight epoch ms', () => {
      expect(parseShanghaiMidnightMs('2024-01-02')).toBe(
        BigInt(Date.UTC(2024, 0, 1, 16, 0, 0)),
      );
    });

    it('rejects malformed format and invalid calendar dates', () => {
      expect(() => parseShanghaiMidnightMs('2024/01/02')).toThrow(TypeError);
      expect(() => parseShanghaiMidnightMs('2024-02-31')).toThrow(TypeError);
    });
  });

  describe('buildPanelDataFrame and computePanelFeatures', () => {
    it('returns empty DataFrame with canonical schema when rowCount is 0', () => {
      const frame = materializePanelFrame({
        raw: createEmptyRawColumnarData([]),
        features: [
          { kind: 'ema', alias: 'ema3', sourceCol: 'close', period: 3 },
        ],
      });
      expect(frame.rowCount).toBe(0);
      expect(frame.columns).toContain('securityCode');
      expect(frame.columns).toContain('tradableMask');
      expect(frame.columns).toContain('ema3');
      expect(frame.columns.some((col) => col.startsWith('_'))).toBe(false);
    });

    it('matches scalar reference values within 1e-6 for all 12 feature kinds and drops internal columns', () => {
      const raw = buildMultiSecurityRaw([
        {
          code: '510300.SH',
          days: [
            {
              dayOffset: 0,
              open: 10,
              high: 12,
              low: 10,
              close: 11,
              volume: 100,
              amount: 1100,
            },
            {
              dayOffset: 1,
              open: 11,
              high: 15,
              low: 11,
              close: 14,
              volume: 200,
              amount: 2800,
            },
            {
              dayOffset: 2,
              open: 14,
              high: 14,
              low: 12,
              close: 13,
              volume: 0,
              amount: 0,
            },
          ],
        },
        {
          code: '159915.SZ',
          days: [
            {
              dayOffset: 0,
              open: 20,
              high: 22,
              low: 20,
              close: 21,
              volume: 0,
              amount: 0,
            },
            {
              dayOffset: 1,
              open: 21,
              high: 25,
              low: 21,
              close: 24,
              volume: 100,
              amount: 2400,
            },
            {
              dayOffset: 2,
              open: 24,
              high: 24,
              low: 22,
              close: 23,
              volume: 100,
              amount: 2300,
            },
          ],
        },
      ]);

      const features: PanelFeatureSpec[] = [
        { kind: 'ema', alias: 'ema3', sourceCol: 'close', period: 3 },
        { kind: 'atr', alias: 'atr2', period: 2 },
        { kind: 'cyc', alias: 'cyc3', period: 3 },
        {
          kind: 'rolling_mean',
          alias: 'rm2',
          sourceCol: 'close',
          windowSize: 2,
        },
        {
          kind: 'rolling_std',
          alias: 'rstd2',
          sourceCol: 'close',
          windowSize: 2,
        },
        {
          kind: 'rolling_max',
          alias: 'rmax2',
          sourceCol: 'high',
          windowSize: 2,
        },
        {
          kind: 'rolling_min',
          alias: 'rmin2',
          sourceCol: 'low',
          windowSize: 2,
        },
        {
          kind: 'rolling_sum',
          alias: 'rsum2',
          sourceCol: 'volume',
          windowSize: 2,
        },
        {
          kind: 'rolling_mean',
          alias: 'ema3Mean2',
          sourceCol: 'ema3',
          windowSize: 2,
        },
        { kind: 'return_n', alias: 'ret1', period: 1 },
        { kind: 'listed_days', alias: 'ld' },
        {
          kind: 'cs_rank',
          alias: 'rkCloseDesc',
          sourceCol: 'close',
          descending: true,
        },
        { kind: 'cs_zscore', alias: 'zClose', sourceCol: 'close' },
      ];

      const df = computePanelFeatures(buildPanelDataFrame(raw), features);
      expect(df.columns.some((col) => col.startsWith('_'))).toBe(false);
      expect(df.columns).toContain('securityCode');

      const records = df.toRecords() as Array<Record<string, unknown>>;
      // Security 0 (510300.SH): closes [11, 14, 13]
      // ema3 (alpha=0.5): 11, 12.5, 12.75
      expect(records[0].ema3 as number).toBeCloseTo(11, 6);
      expect(records[1].ema3 as number).toBeCloseTo(12.5, 6);
      expect(records[2].ema3 as number).toBeCloseTo(12.75, 6);
      // atr2 (Wilder alpha=0.5): TR=[2, 4, 2] -> atr=[2, 3, 2.5]
      expect(records[0].atr2 as number).toBeCloseTo(2, 6);
      expect(records[1].atr2 as number).toBeCloseTo(3, 6);
      expect(records[2].atr2 as number).toBeCloseTo(2.5, 6);
      // cyc3 for sec 1 day 0 (volume=0, amount=0) falls back to close=21 without NaN/Infinity
      expect(records[3].cyc3 as number).toBeCloseTo(21, 6);
      // cyc3 for sec 0 day 1: emaAmt=0.5*2800+0.5*1100=1950, emaVol=0.5*200+0.5*100=150 -> 13
      expect(records[1].cyc3 as number).toBeCloseTo(1950 / 150, 6);
      // rolling stats on sec 0 day 1 (closes [11, 14])
      expect(records[1].rm2 as number).toBeCloseTo(12.5, 6);
      expect(records[1].rstd2 as number).toBeCloseTo(Math.sqrt(4.5), 6);
      expect(records[1].rmax2 as number).toBeCloseTo(15, 6);
      expect(records[1].rmin2 as number).toBeCloseTo(10, 6);
      expect(records[1].rsum2 as number).toBeCloseTo(300, 6);
      expect(records[1].ema3Mean2 as number).toBeCloseTo((11 + 12.5) / 2, 6);
      // return_n
      expect(records[0].ret1).toBeNull();
      expect(records[1].ret1 as number).toBeCloseTo((14 - 11) / 11, 6);
      // listed_days
      expect(records[0].ld).toBe(1);
      expect(records[2].ld).toBe(3);
      // cs_rank descending on day 0: 21 (#1) vs 11 (#2)
      expect(records[0].rkCloseDesc).toBe(2);
      expect(records[3].rkCloseDesc).toBe(1);
      // cs_zscore on day 0: mean=16, sample std = sqrt(((11-16)^2 + (21-16)^2)/1) = sqrt(50)
      const expectedStd = Math.sqrt(50);
      expect(records[0].zClose as number).toBeCloseTo(-5 / expectedStd, 6);
      expect(records[3].zClose as number).toBeCloseTo(5 / expectedStd, 6);
    });

    it('guards zero denominators in return_n and cs_zscore without NaN or Infinity', () => {
      const raw = buildMultiSecurityRaw([
        {
          code: '510300.SH',
          days: [
            {
              dayOffset: 0,
              open: 0,
              high: 0,
              low: 0,
              close: 0,
              volume: 0,
              amount: 0,
            },
            {
              dayOffset: 1,
              open: 10,
              high: 10,
              low: 10,
              close: 10,
              volume: 10,
              amount: 100,
            },
          ],
        },
        {
          code: '510500.SH',
          days: [
            {
              dayOffset: 0,
              open: 0,
              high: 0,
              low: 0,
              close: 0,
              volume: 0,
              amount: 0,
            },
            {
              dayOffset: 1,
              open: 10,
              high: 10,
              low: 10,
              close: 10,
              volume: 10,
              amount: 100,
            },
          ],
        },
      ]);

      const df = computePanelFeatures(buildPanelDataFrame(raw), [
        { kind: 'return_n', alias: 'ret1', period: 1 },
        { kind: 'cs_zscore', alias: 'zClose', sourceCol: 'close' },
        { kind: 'cs_rank', alias: 'rkAsc', sourceCol: 'close' },
      ]);
      const records = df.toRecords() as Array<Record<string, unknown>>;
      expect(records[1].ret1).toBeNull();
      expect(records[0].zClose).toBeNull();
      expect(records[1].zClose).toBeNull();
      expect(records[0].rkAsc).toBe(1);
    });

    it('validates feature specifications strictly', () => {
      const df = buildPanelDataFrame(createEmptyRawColumnarData());
      expect(() =>
        computePanelFeatures(df, [
          { kind: 'ema', alias: 'close', sourceCol: 'close', period: 5 },
        ]),
      ).toThrow(TypeError);
      expect(() =>
        computePanelFeatures(df, [
          { kind: 'ema', alias: '_bad', sourceCol: 'close', period: 5 },
        ]),
      ).toThrow(TypeError);
      expect(() =>
        computePanelFeatures(df, [
          { kind: 'ema', alias: 'ema5', sourceCol: 'close', period: 0 },
        ]),
      ).toThrow(RangeError);
      expect(() =>
        computePanelFeatures(df, [
          {
            kind: 'rolling_mean',
            alias: 'rm',
            sourceCol: 'close',
            windowSize: 5,
            minPeriods: 6,
          },
        ]),
      ).toThrow(RangeError);
      expect(() =>
        computePanelFeatures(df, [
          {
            kind: 'cs_rank',
            alias: 'rk',
            sourceCol: 'nonExistent',
          },
        ]),
      ).toThrow(TypeError);
      expect(() =>
        computePanelFeatures(df, [
          {
            kind: 'ema',
            alias: 'emaBadMin',
            sourceCol: 'close',
            period: 5,
            minPeriods: 0,
          },
        ]),
      ).toThrow(RangeError);
      expect(() =>
        computePanelFeatures(df, [
          { kind: 'ema', alias: 'emaBase', sourceCol: 'close', period: 5 },
          {
            kind: 'ema',
            alias: 'emaFromStage1',
            sourceCol: 'emaBase' as never,
            period: 3,
          },
        ]),
      ).toThrow(TypeError);
      expect(() =>
        computePanelFeatures(df, [
          {
            kind: 'atr',
            alias: 'atrBadMode',
            period: 14,
            initMode: 'sma' as never,
          },
        ]),
      ).toThrow(TypeError);
      expect(() =>
        computePanelFeatures(df, [
          {
            kind: 'atr',
            alias: 'atrWilderMin',
            period: 14,
            initMode: 'wilder_sma',
            minPeriods: 14,
          },
        ]),
      ).toThrow(RangeError);
      expect(() =>
        computePanelFeatures(df, [
          {
            kind: 'atr',
            alias: 'atrEwmBadMin',
            period: 14,
            initMode: 'ewm',
            minPeriods: 0,
          },
        ]),
      ).toThrow(RangeError);
      expect(() =>
        computePanelFeatures(df, [
          {
            kind: 'rolling_std',
            alias: 'stdBadDdof',
            sourceCol: 'close',
            windowSize: 5,
            ddof: 2 as never,
          },
        ]),
      ).toThrow(RangeError);
      expect(() =>
        computePanelFeatures(df, [
          {
            kind: 'rolling_std',
            alias: 'stdPopPartial',
            sourceCol: 'close',
            windowSize: 5,
            minPeriods: 3,
            ddof: 0,
          },
        ]),
      ).toThrow(RangeError);
      expect(() =>
        computePanelFeatures(df, [
          {
            kind: 'down_bar_max_volume',
            alias: 'dbmvZero',
            windowSize: 0,
          },
        ]),
      ).toThrow(RangeError);
      expect(() =>
        computePanelFeatures(df, [
          {
            kind: 'down_bar_max_volume',
            alias: 'dbmvOverflow',
            windowSize: 5,
            minPeriods: 6,
          },
        ]),
      ).toThrow(RangeError);
      expect(() =>
        computePanelFeatures(df, [
          {
            kind: 'shift',
            alias: 'futureClose',
            sourceCol: 'close',
            periods: 0,
          },
        ]),
      ).toThrow(RangeError);
      expect(() =>
        computePanelFeatures(df, [
          {
            kind: 'shift',
            alias: 'negShift',
            sourceCol: 'close',
            periods: -1,
          },
        ]),
      ).toThrow(RangeError);
      expect(() =>
        computePanelFeatures(df, [
          {
            kind: 'shift',
            alias: 'unknownShift',
            sourceCol: 'missingCol',
            periods: 1,
          },
        ]),
      ).toThrow(TypeError);
      // Forward reference rejected
      expect(() =>
        computePanelFeatures(df, [
          {
            kind: 'rolling_max',
            alias: 'prevCloseMax',
            sourceCol: 'prevClose',
            windowSize: 3,
          },
          {
            kind: 'shift',
            alias: 'prevClose',
            sourceCol: 'close',
            periods: 1,
          },
        ]),
      ).toThrow(TypeError);
      // Stage 2 -> Stage 2 rejected
      expect(() =>
        computePanelFeatures(df, [
          { kind: 'atr', alias: 'atr14', period: 14 },
          {
            kind: 'rolling_mean',
            alias: 'atrMean',
            sourceCol: 'atr14',
            windowSize: 5,
          },
        ]),
      ).toThrow(TypeError);
      // Stage 3 -> Stage 2 rejected
      expect(() =>
        computePanelFeatures(df, [
          { kind: 'cs_rank', alias: 'rkClose', sourceCol: 'close' },
          {
            kind: 'rolling_mean',
            alias: 'rkMean',
            sourceCol: 'rkClose',
            windowSize: 5,
          },
        ]),
      ).toThrow(TypeError);
      // Stage 3 -> Stage 3 rejected
      expect(() =>
        computePanelFeatures(df, [
          { kind: 'cs_zscore', alias: 'zClose', sourceCol: 'close' },
          { kind: 'cs_rank', alias: 'rkZ', sourceCol: 'zClose' },
        ]),
      ).toThrow(TypeError);
      // Unsupported kind rejected
      expect(() =>
        computePanelFeatures(df, [
          { kind: 'unsupported_op' as never, alias: 'badKind' },
        ]),
      ).toThrow(TypeError);
    });
  });

  describe('computeTradableMask', () => {
    it('filters pre-listing, insufficient listing history, suspension, zero turnover, and low liquidity', () => {
      const days = Array.from({ length: 65 }, (_, dayOffset) => ({
        dayOffset,
        open: 1,
        high: 1,
        low: 1,
        close: 1,
        volume: dayOffset === 61 ? 0 : 1_000_000,
        amount: dayOffset === 61 ? 0 : dayOffset < 63 ? 60_000_000 : 10_000_000,
        isSuspended: dayOffset === 62,
      }));
      const raw = buildMultiSecurityRaw([{ code: '510300.SH', days }]);

      const securityMetaByCode = new Map<string, PanelSecurityMetadata>([
        ['510300.SH', { listDate: '2024-01-05' }], // dayOffset 3
      ]);

      // Remove listDate conflict by testing with explicit low minListedTradingDays on another run too
      const df = computeTradableMask(
        buildPanelDataFrame(raw),
        undefined,
        securityMetaByCode,
      );
      expect(df.columns.some((col) => col.startsWith('_'))).toBe(false);
      const masks = df.getColumn('tradableMask').toArray() as boolean[];
      // Days 0..58 have listedTradingDays < 60 => false
      expect(masks[58]).toBe(false);
      // Day 59: listedTradingDays=60, avgAmount20=60M >= 50M, not suspended, vol>0 => true
      expect(masks[59]).toBe(true);
      // Day 60: true
      expect(masks[60]).toBe(true);
      // Day 61: volume=0, amount=0 => false
      expect(masks[61]).toBe(false);
      // Day 62: isSuspended=true => false
      expect(masks[62]).toBe(false);

      // Test listDate filter directly with relaxed listedTradingDays and window
      const dfListed = computeTradableMask(
        buildPanelDataFrame(raw),
        {
          minListedTradingDays: 1,
          avgAmountWindow: 1,
          minAvgAmount: 1,
          requirePositiveTurnover: false,
        },
        securityMetaByCode,
      );
      const listedMasks = dfListed
        .getColumn('tradableMask')
        .toArray() as boolean[];
      expect(listedMasks[0]).toBe(false); // 2024-01-02 < 2024-01-05
      expect(listedMasks[2]).toBe(false); // 2024-01-04 < 2024-01-05
      expect(listedMasks[3]).toBe(true); // 2024-01-05 >= 2024-01-05
    });

    it('ensures a suspended track leader does not displace an eligible runner-up in the same track', () => {
      const raw = buildMultiSecurityRaw([
        {
          code: '512480.SH',
          days: [
            {
              dayOffset: 0,
              open: 1,
              high: 1,
              low: 1,
              close: 1,
              volume: 1000,
              amount: 500_000_000,
            },
            {
              dayOffset: 1,
              open: 1,
              high: 1,
              low: 1,
              close: 1,
              volume: 0,
              amount: 0,
              isSuspended: true,
            },
          ],
        },
        {
          code: '159995.SZ',
          days: [
            {
              dayOffset: 0,
              open: 1,
              high: 1,
              low: 1,
              close: 1,
              volume: 1000,
              amount: 100_000_000,
            },
            {
              dayOffset: 1,
              open: 1,
              high: 1,
              low: 1,
              close: 1,
              volume: 1000,
              amount: 100_000_000,
            },
          ],
        },
        {
          code: '510300.SH', // unmapped singleton ETF stays independent
          days: [
            {
              dayOffset: 0,
              open: 1,
              high: 1,
              low: 1,
              close: 1,
              volume: 1000,
              amount: 80_000_000,
            },
            {
              dayOffset: 1,
              open: 1,
              high: 1,
              low: 1,
              close: 1,
              volume: 1000,
              amount: 80_000_000,
            },
          ],
        },
        {
          code: '510500.SH', // second unmapped singleton ETF never collides with 510300.SH
          days: [
            {
              dayOffset: 0,
              open: 1,
              high: 1,
              low: 1,
              close: 1,
              volume: 1000,
              amount: 70_000_000,
            },
            {
              dayOffset: 1,
              open: 1,
              high: 1,
              low: 1,
              close: 1,
              volume: 1000,
              amount: 70_000_000,
            },
          ],
        },
      ]);

      // Call computeTradableMask on a DataFrame already stripped of _secIdx (via computePanelFeatures)
      const featured = computePanelFeatures(buildPanelDataFrame(raw), []);
      const masked = computeTradableMask(
        featured,
        {
          minListedTradingDays: 1,
          avgAmountWindow: 1,
          minAvgAmount: 50_000_000,
          trackGroupBySecurity: new Map([
            ['512480.SH', 'CSI_SEMI'],
            ['159995.SZ', 'CSI_SEMI'],
          ]),
          maxSecuritiesPerTrack: 1,
        },
        new Map([['512480.SH', { trackGroup: 'OTHER_OVERRIDDEN' }]]),
      );

      const rows = masked.toRecords() as Array<{
        securityCode: string;
        timestampMs: number;
        tradableMask: boolean;
      }>;
      const day0 = rows.filter((r) => r.timestampMs === Number(makeDayMs(0)));
      const day1 = rows.filter((r) => r.timestampMs === Number(makeDayMs(1)));

      // Day 0: 512480.SH wins CSI_SEMI (500M > 100M); unmapped ETFs both true
      expect(
        day0.find((r) => r.securityCode === '512480.SH')?.tradableMask,
      ).toBe(true);
      expect(
        day0.find((r) => r.securityCode === '159995.SZ')?.tradableMask,
      ).toBe(false);
      expect(
        day0.find((r) => r.securityCode === '510300.SH')?.tradableMask,
      ).toBe(true);
      expect(
        day0.find((r) => r.securityCode === '510500.SH')?.tradableMask,
      ).toBe(true);

      // Day 1: 512480.SH is suspended -> 159995.SZ wins CSI_SEMI!
      expect(
        day1.find((r) => r.securityCode === '512480.SH')?.tradableMask,
      ).toBe(false);
      expect(
        day1.find((r) => r.securityCode === '159995.SZ')?.tradableMask,
      ).toBe(true);
      expect(
        day1.find((r) => r.securityCode === '510300.SH')?.tradableMask,
      ).toBe(true);
      expect(
        day1.find((r) => r.securityCode === '510500.SH')?.tradableMask,
      ).toBe(true);
    });

    it('fails closed with RangeError when distinct track count reaches 65_536 or options are invalid', () => {
      const raw = buildMultiSecurityRaw([
        {
          code: '510300.SH',
          days: [
            {
              dayOffset: 0,
              open: 1,
              high: 1,
              low: 1,
              close: 1,
              volume: 10,
              amount: 100,
            },
          ],
        },
      ]);
      const df = buildPanelDataFrame(raw);

      const overflowTracks = new Map<string, string>();
      for (let i = 0; i < 65_536; i += 1) {
        overflowTracks.set(`SEC_${i}`, `TRACK_${i}`);
      }

      expect(() =>
        computeTradableMask(df, { trackGroupBySecurity: overflowTracks }),
      ).toThrow(RangeError);
      expect(() =>
        computeTradableMask(df, { minListedTradingDays: -1 }),
      ).toThrow(RangeError);
      expect(() => computeTradableMask(df, { avgAmountWindow: 0 })).toThrow(
        RangeError,
      );
      expect(() => computeTradableMask(df, { minAvgAmount: -1 })).toThrow(
        RangeError,
      );
      expect(() =>
        computeTradableMask(df, { maxSecuritiesPerTrack: 0 }),
      ).toThrow(RangeError);
      expect(() =>
        computeTradableMask(df, { allowedAssetClasses: [] }),
      ).toThrow(RangeError);
      expect(() =>
        materializePanelFrame({
          raw: createEmptyRawColumnarData([]),
          tradableMask: { allowedAssetClasses: [] },
        }),
      ).toThrow(RangeError);
    });

    it('filters allowedAssetClasses before same-track ranking and accepts both literals and EtfAssetClass', () => {
      const raw = buildMultiSecurityRaw([
        {
          code: '510300.SH',
          days: [
            {
              dayOffset: 0,
              open: 1,
              high: 1,
              low: 1,
              close: 1,
              volume: 1000,
              amount: 900_000_000,
            },
          ],
        },
        {
          code: '512880.SH',
          days: [
            {
              dayOffset: 0,
              open: 1,
              high: 1,
              low: 1,
              close: 1,
              volume: 1000,
              amount: 100_000_000,
            },
          ],
        },
        {
          code: '511010.SH',
          days: [
            {
              dayOffset: 0,
              open: 1,
              high: 1,
              low: 1,
              close: 1,
              volume: 1000,
              amount: 200_000_000,
            },
          ],
        },
      ]);

      const meta = new Map<string, PanelSecurityMetadata>([
        ['510300.SH', { assetClass: 'BROAD_ETF', trackGroup: 'SHARED_TRACK' }],
        ['512880.SH', { assetClass: 'SECTOR_ETF', trackGroup: 'SHARED_TRACK' }],
        ['511010.SH', { assetClass: 'BOND_ETF', trackGroup: 'OTHER_TRACK' }],
      ]);

      const masked = computeTradableMask(
        buildPanelDataFrame(raw),
        {
          minListedTradingDays: 1,
          avgAmountWindow: 1,
          minAvgAmount: 50_000_000,
          maxSecuritiesPerTrack: 1,
          allowedAssetClasses: [EtfAssetClass.SECTOR_ETF],
        },
        meta,
      );

      const rows = masked.toRecords() as Array<{
        securityCode: string;
        tradableMask: boolean;
      }>;
      expect(
        rows.find((r) => r.securityCode === '510300.SH')?.tradableMask,
      ).toBe(false);
      expect(
        rows.find((r) => r.securityCode === '512880.SH')?.tradableMask,
      ).toBe(true);
      expect(
        rows.find((r) => r.securityCode === '511010.SH')?.tradableMask,
      ).toBe(false);
    });
  });

  describe('materializePanelFrame and toColumns', () => {
    it('provides memoized column view separating core columns and extra computed columns', () => {
      const raw = buildMultiSecurityRaw([
        {
          code: '510300.SH',
          days: [
            {
              dayOffset: 0,
              open: 1,
              high: 1.1,
              low: 0.9,
              close: 1.05,
              volume: 100,
              amount: 105,
            },
          ],
        },
      ]);

      const frame = materializePanelFrame({
        raw,
        features: [
          { kind: 'ema', alias: 'ema3', sourceCol: 'close', period: 3 },
        ],
        tradableMask: {
          minListedTradingDays: 1,
          avgAmountWindow: 1,
          minAvgAmount: 10,
        },
        dataWatermark: '1:100:100:1',
      });

      const cols1 = frame.toColumns();
      const cols2 = frame.toColumns();
      expect(cols1).toBe(cols2);
      expect(cols1.securityCode).toEqual(['510300.SH']);
      expect(cols1.tradableMask).toEqual([true]);
      expect(cols1.extra.ema3).toHaveLength(1);
      expect(cols1.extra.listedTradingDays).toEqual([1]);
      expect(cols1.extra.avgAmount20).toEqual([105]);
    });

    it('projects TypedArray columns via toTypedColumns, maps null warmup to NaN, reconstructs RLE, and matches toColumns bit-for-bit across cache miss and hit', () => {
      const raw = buildMultiSecurityRaw([
        {
          code: '510300.SH',
          days: [
            {
              dayOffset: 0,
              open: 10,
              high: 11,
              low: 9.8,
              close: 10.5,
              volume: 1000,
              amount: 60_000_000,
            },
            {
              dayOffset: 1,
              open: 10.5,
              high: 11.2,
              low: 10.2,
              close: 11.0,
              volume: 1200,
              amount: 70_000_000,
              isSuspended: true,
            },
          ],
        },
        {
          code: '159915.SZ',
          days: [
            {
              dayOffset: 0,
              open: 2.0,
              high: 2.1,
              low: 1.9,
              close: 2.05,
              volume: 500,
              amount: 55_000_000,
            },
            {
              dayOffset: 1,
              open: 2.05,
              high: 2.2,
              low: 2.0,
              close: 2.15,
              volume: 600,
              amount: 65_000_000,
            },
          ],
        },
      ]);

      const missFrame = materializePanelFrame({
        raw,
        features: [
          {
            kind: 'ema',
            alias: 'ema2',
            sourceCol: 'close',
            period: 2,
            minPeriods: 2,
          },
          { kind: 'shift', alias: 'prevClose', sourceCol: 'close', periods: 1 },
        ],
        tradableMask: {
          minListedTradingDays: 1,
          avgAmountWindow: 1,
          minAvgAmount: 50_000_000,
        },
        dataWatermark: '4:100:200:1',
      });

      const hitFrame = createPanelFrame({
        dataFrame: missFrame.dataFrame,
        securityCodes: missFrame.securityCodes,
        cacheHit: true,
        cacheKey: 'cache-hit-key',
        dataWatermark: missFrame.dataWatermark,
      });

      const boxed = missFrame.toColumns();
      const missProjected = missFrame.toTypedColumns({
        extraColumns: ['ema2', 'prevClose'],
        includeAdjFactor: false,
      });
      const hitProjected = hitFrame.toTypedColumns({
        extraColumns: ['ema2', 'prevClose'],
        includeAdjFactor: false,
      });

      expect(missProjected.adjFactor).toBeUndefined();
      expect(hitProjected.adjFactor).toBeUndefined();
      expect(Object.keys(missProjected.extra)).toEqual(['ema2', 'prevClose']);
      expect(Object.keys(hitProjected.extra)).toEqual(['ema2', 'prevClose']);
      expect(missProjected.extra.listedTradingDays).toBeUndefined();
      expect(missProjected.extra.avgAmount20).toBeUndefined();

      expect(missProjected.rowCount).toBe(4);
      expect(missProjected.open).toBe(raw.open);
      expect(missProjected.secIdx).toBe(raw.secIdx);
      expect(Array.from(missProjected.securityRunStarts)).toEqual([0, 2]);
      expect(Array.from(missProjected.securityRunLengths)).toEqual([2, 2]);
      expect(Array.from(missProjected.securityRunSecIdx)).toEqual([0, 1]);
      expectTypedViewsEqual(hitProjected, missProjected);

      // Reconstruct securityCode from RLE and verify element-wise parity with toColumns()
      for (let r = 0; r < missProjected.securityRunStarts.length; r += 1) {
        const start = missProjected.securityRunStarts[r];
        const len = missProjected.securityRunLengths[r];
        const code =
          missProjected.securityCodes[missProjected.securityRunSecIdx[r]];
        for (let k = start; k < start + len; k += 1) {
          expect(code).toBe(boxed.securityCode[k]);
        }
      }

      for (let i = 0; i < boxed.close.length; i += 1) {
        expect(missProjected.timestampMs[i]).toBe(boxed.timestampMs[i]);
        expect(missProjected.securityCodes[missProjected.secIdx[i]]).toBe(
          boxed.securityCode[i],
        );
        expect(missProjected.open[i]).toBe(boxed.open[i]);
        expect(missProjected.high[i]).toBe(boxed.high[i]);
        expect(missProjected.low[i]).toBe(boxed.low[i]);
        expect(missProjected.close[i]).toBe(boxed.close[i]);
        expect(missProjected.volume[i]).toBe(boxed.volume[i]);
        expect(missProjected.amount[i]).toBe(boxed.amount[i]);
        expect(missProjected.isSuspended[i]).toBe(boxed.isSuspended[i] ? 1 : 0);
        expect(missProjected.tradableMask[i]).toBe(
          boxed.tradableMask[i] ? 1 : 0,
        );

        for (const alias of ['ema2', 'prevClose'] as const) {
          const boxedVal = boxed.extra[alias][i];
          const typedVal = missProjected.extra[alias][i];
          if (boxedVal === null) {
            expect(Number.isNaN(typedVal)).toBe(true);
          } else {
            expect(typedVal).toBe(boxedVal);
          }
        }
      }

      // Default options include adjFactor and all extra columns
      const missAll = missFrame.toTypedColumns();
      const hitAll = hitFrame.toTypedColumns();
      expect(missAll.adjFactor).toBe(raw.adjFactor);
      expectTypedViewsEqual(hitAll, missAll);
      expect(Array.from(missAll.extra.listedTradingDays)).toEqual([1, 2, 1, 2]);

      // Unknown extraColumn fails closed with TypeError
      expect(() =>
        missFrame.toTypedColumns({ extraColumns: ['doesNotExist'] }),
      ).toThrow(TypeError);

      // Empty frame returns zero-length TypedArrays cleanly
      const emptyFrame = materializePanelFrame({
        raw: createEmptyRawColumnarData([]),
        features: [
          { kind: 'ema', alias: 'ema2', sourceCol: 'close', period: 2 },
        ],
      });
      const emptyTyped = emptyFrame.toTypedColumns({
        extraColumns: ['ema2'],
        includeAdjFactor: false,
      });
      expect(emptyTyped.rowCount).toBe(0);
      expect(emptyTyped.timestampMs).toHaveLength(0);
      expect(emptyTyped.extra.ema2).toHaveLength(0);
      expect(emptyTyped.adjFactor).toBeUndefined();
    });
  });

  describe('150 ETF x 10 years performance benchmark', () => {
    it('computes full features and same-track TradableMask over 360,000 rows within budget', () => {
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
        { kind: 'ema', alias: 'ema12', sourceCol: 'close', period: 12 },
        { kind: 'ema', alias: 'ema26', sourceCol: 'close', period: 26 },
        { kind: 'atr', alias: 'atr14', period: 14 },
        { kind: 'cyc', alias: 'cyc13', period: 13 },
        { kind: 'return_n', alias: 'ret20', period: 20 },
        {
          kind: 'rolling_mean',
          alias: 'volMean20',
          sourceCol: 'volume',
          windowSize: 20,
        },
        {
          kind: 'cs_rank',
          alias: 'csRankRet20',
          sourceCol: 'ret20',
          descending: true,
        },
        { kind: 'cs_zscore', alias: 'csZscoreRet20', sourceCol: 'ret20' },
      ];

      const startedNs = process.hrtime.bigint();
      const frame = materializePanelFrame({
        raw,
        features,
        tradableMask: { trackGroupBySecurity },
      });
      const elapsedMs = Number(process.hrtime.bigint() - startedNs) / 1_000_000;

      expect(frame.rowCount).toBe(rowCount);
      expect(frame.columns).toContain('securityCode');
      expect(frame.columns).toContain('tradableMask');
      expect(frame.columns.some((col) => col.startsWith('_'))).toBe(false);

      const budgetMs =
        process.env.PANEL_STRICT_PERF_GATE === 'true' ? 500 : 1_500;
      expect(elapsedMs).toBeLessThan(budgetMs);
    });
  });
});
