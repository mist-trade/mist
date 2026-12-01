import { DataSource, Period } from '@app/shared-data';
import {
  ETF_DAILY_KNOWN_MISSING_DATES,
  ETF_DAILY_REQUIRED_COLUMNS,
  EtfDailyImportError,
  formatEtfDailyCsvLine,
  normalizeEtfTradeDate,
  normalizeEtfTsCode,
  reconcileVendorAgainstQmt,
  transformEtfDailyRows,
  type EtfDailyRawRow,
  type EtfReconcileBarInput,
} from './etf-daily-import';

describe('etf-daily-import pure domain module', () => {
  it('locks the 9 required Parquet columns and 4 known missing dates', () => {
    expect(ETF_DAILY_REQUIRED_COLUMNS).toEqual([
      'ts_code',
      'trade_date',
      'open',
      'high',
      'low',
      'close',
      'vol',
      'amount',
      'adj_factor',
    ]);
    expect([...ETF_DAILY_KNOWN_MISSING_DATES].sort()).toEqual([
      '2026-08-25',
      '2026-08-27',
      '2026-08-28',
      '2026-09-14',
    ]);
  });

  describe('normalizeEtfTradeDate', () => {
    it('normalizes YYYYMMDD string, YYYYMMDD integer, YYYY-MM-DD string, and Date UTC', () => {
      expect(normalizeEtfTradeDate('20260824')).toBe('2026-08-24');
      expect(normalizeEtfTradeDate(' 2026-08-24 ')).toBe('2026-08-24');
      expect(normalizeEtfTradeDate(20260824)).toBe('2026-08-24');
      expect(normalizeEtfTradeDate(new Date('2026-08-24T00:00:00.000Z'))).toBe(
        '2026-08-24',
      );
      // Even when UTC instant is late in day, UTC calendar date is deterministic
      expect(normalizeEtfTradeDate(new Date('2026-08-24T23:59:59.000Z'))).toBe(
        '2026-08-24',
      );
    });

    it('rejects invalid calendar dates, out-of-range integers, invalid Date, and unsupported types', () => {
      expect(() => normalizeEtfTradeDate('20260230')).toThrow(
        EtfDailyImportError,
      );
      expect(() => normalizeEtfTradeDate(20260230)).toThrow(
        EtfDailyImportError,
      );
      expect(() => normalizeEtfTradeDate('2026-13-01')).toThrow(
        EtfDailyImportError,
      );
      expect(() => normalizeEtfTradeDate(19891231)).toThrow(
        EtfDailyImportError,
      );
      expect(() => normalizeEtfTradeDate(new Date('invalid'))).toThrow(
        EtfDailyImportError,
      );
      expect(() => normalizeEtfTradeDate(null)).toThrow(EtfDailyImportError);
      expect(() => normalizeEtfTradeDate(true)).toThrow(EtfDailyImportError);
    });
  });

  describe('normalizeEtfTsCode', () => {
    it('normalizes SH/SZ codes to uppercase tsCode and 6-digit canonicalCode', () => {
      expect(normalizeEtfTsCode(' 520500.sh ')).toEqual({
        tsCode: '520500.SH',
        canonicalCode: '520500',
      });
      expect(normalizeEtfTsCode('159915.SZ')).toEqual({
        tsCode: '159915.SZ',
        canonicalCode: '159915',
      });
    });

    it('rejects non-string or invalid exchange suffix codes', () => {
      expect(() => normalizeEtfTsCode(510300)).toThrow(EtfDailyImportError);
      expect(() => normalizeEtfTsCode('510300')).toThrow(EtfDailyImportError);
      expect(() => normalizeEtfTsCode('510300.BJ')).toThrow(
        EtfDailyImportError,
      );
    });
  });

  describe('transformEtfDailyRows', () => {
    const securityMap = new Map<string, number>([
      ['510300', 101],
      ['520500', 102],
    ]);

    it('skips all 4 known missing dates even with null fields, computes front_ratio 4 decimals, converts lots/thousand-CNY to shares/CNY, and formats Beijing wall-clock CSV', () => {
      const rawRows: EtfDailyRawRow[] = [
        // Out-of-order rows to verify sorting by tradeDate
        {
          ts_code: '520500.SH',
          trade_date: 20260915,
          open: 0.5123,
          high: 0.5256,
          low: 0.5011,
          close: 0.52,
          vol: 123.45,
          amount: 64.12345,
          adj_factor: 1.5,
        },
        // Known missing dates with nulls must be skipped cleanly
        {
          ts_code: '520500.SH',
          trade_date: '2026-08-25',
          open: null,
          high: null,
          low: null,
          close: null,
          vol: null,
          amount: null,
          adj_factor: null,
        },
        {
          ts_code: '520500.SH',
          trade_date: '20260827',
          open: Number.NaN,
          high: null,
          low: null,
          close: null,
          vol: null,
          amount: null,
          adj_factor: null,
        },
        {
          ts_code: '520500.SH',
          trade_date: 20260828,
          open: null,
          high: null,
          low: null,
          close: null,
          vol: null,
          amount: null,
          adj_factor: null,
        },
        {
          ts_code: '520500.SH',
          trade_date: new Date('2026-09-14T00:00:00.000Z'),
          open: null,
          high: null,
          low: null,
          close: null,
          vol: null,
          amount: null,
          adj_factor: null,
        },
        // Earlier day before ex-dividend (adj_factor=1.2 vs latest 1.5 => ratio 0.8)
        {
          ts_code: '520500.SH',
          trade_date: '2026-08-24',
          open: 0.65,
          high: 0.6625,
          low: 0.64,
          close: 0.655,
          vol: 100,
          amount: 0,
          adj_factor: 1.2,
        },
      ];

      const result = transformEtfDailyRows(rawRows, securityMap);

      expect(result.missingSecurities).toEqual([]);
      expect(result.summary.inputRows).toBe(6);
      expect(result.summary.validRows).toBe(2);
      expect(result.summary.skippedKnownMissingTotal).toBe(4);
      expect(result.summary.skippedKnownMissingByDate).toEqual({
        '2026-08-25': 1,
        '2026-08-27': 1,
        '2026-08-28': 1,
        '2026-09-14': 1,
      });
      expect(result.summary.minTradeDate).toBe('2026-08-24');
      expect(result.summary.maxTradeDate).toBe('2026-09-15');
      expect(result.rows).toHaveLength(2);

      // 2026-08-24 scaled by 1.2 / 1.5 = 0.8
      expect(result.rows[0]).toEqual({
        securityId: 102,
        canonicalCode: '520500',
        tsCode: '520500.SH',
        source: DataSource.VENDOR_A,
        period: Period.DAY,
        tradeDate: '2026-08-24',
        timestampText: '2026-08-24 00:00:00',
        open: 0.52,
        high: 0.53,
        low: 0.512,
        close: 0.524,
        volume: '10000',
        amount: '0',
      });

      // 2026-09-15 scaled by 1.5 / 1.5 = 1.0, retaining 4 decimals and unit multipliers
      expect(result.rows[1]).toEqual({
        securityId: 102,
        canonicalCode: '520500',
        tsCode: '520500.SH',
        source: DataSource.VENDOR_A,
        period: Period.DAY,
        tradeDate: '2026-09-15',
        timestampText: '2026-09-15 00:00:00',
        open: 0.5123,
        high: 0.5256,
        low: 0.5011,
        close: 0.52,
        volume: '12345',
        amount: '64123.45',
      });

      expect(formatEtfDailyCsvLine(result.rows[0])).toBe(
        '102,vendor_a,1440,2026-08-24 00:00:00,0.5200,0.5300,0.5120,0.5240,10000,0',
      );
      expect(formatEtfDailyCsvLine(result.rows[1])).toBe(
        '102,vendor_a,1440,2026-09-15 00:00:00,0.5123,0.5256,0.5011,0.5200,12345,64123.45',
      );
    });

    it('fails closed on unknown missing values, non-positive prices, invalid topology, or duplicate dates', () => {
      const base: EtfDailyRawRow = {
        ts_code: '510300.SH',
        trade_date: '2026-08-26',
        open: 3.8,
        high: 3.9,
        low: 3.75,
        close: 3.85,
        vol: 10,
        amount: 20,
        adj_factor: 1.0,
      };

      expect(() =>
        transformEtfDailyRows([{ ...base, close: null }], securityMap),
      ).toThrow(EtfDailyImportError);

      expect(() =>
        transformEtfDailyRows([{ ...base, open: 0 }], securityMap),
      ).toThrow(EtfDailyImportError);

      expect(() =>
        transformEtfDailyRows([{ ...base, adj_factor: -1 }], securityMap),
      ).toThrow(EtfDailyImportError);

      expect(() =>
        transformEtfDailyRows([{ ...base, vol: -0.01 }], securityMap),
      ).toThrow(EtfDailyImportError);

      expect(() =>
        transformEtfDailyRows([{ ...base, high: 3.7 }], securityMap),
      ).toThrow(EtfDailyImportError);

      expect(() =>
        transformEtfDailyRows([{ ...base, low: 3.88 }], securityMap),
      ).toThrow(EtfDailyImportError);

      expect(() =>
        transformEtfDailyRows(
          [base, { ...base, trade_date: 20260826 }],
          securityMap,
        ),
      ).toThrow(EtfDailyImportError);
    });

    it('collects missingSecurities without emitting rows when security mapping is absent', () => {
      const result = transformEtfDailyRows(
        [
          {
            ts_code: '159915.SZ',
            trade_date: '2026-08-26',
            open: 2.1,
            high: 2.2,
            low: 2.05,
            close: 2.15,
            vol: 50,
            amount: 100,
            adj_factor: 1.0,
          },
        ],
        securityMap,
      );

      expect(result.rows).toEqual([]);
      expect(result.missingSecurities).toEqual([
        { canonicalCode: '159915', tsCode: '159915.SZ' },
      ]);
      expect(result.summary.missingSecurityCount).toBe(1);
      expect(result.summary.validRows).toBe(1);
    });
  });

  describe('reconcileVendorAgainstQmt', () => {
    const qmtBars: EtfReconcileBarInput[] = [
      {
        canonicalCode: '510300',
        tradeDate: '2026-08-24',
        open: 3.8,
        high: 3.85,
        low: 3.78,
        close: 3.84,
        volume: 1_000_000,
        amount: 3_820_000,
      },
      {
        canonicalCode: '510300',
        tradeDate: '2026-08-26',
        open: 3.85,
        high: 3.9,
        low: 3.82,
        close: 3.88,
        volume: 1_200_000,
        amount: 4_650_000,
      },
    ];

    it('passes when overlapping vendor_a and QMT bars match within tolerance', () => {
      const vendorBars: EtfReconcileBarInput[] = [
        {
          canonicalCode: '510300',
          tradeDate: '2026-08-24',
          open: 3.801,
          high: 3.851,
          low: 3.779,
          close: 3.841,
          volume: 1_005_000,
          amount: 3_830_000,
        },
        {
          canonicalCode: '510300',
          tradeDate: '2026-08-26',
          open: 3.85,
          high: 3.902,
          low: 3.818,
          close: 3.881,
          volume: 1_210_000,
          amount: 4_660_000,
        },
      ];

      const report = reconcileVendorAgainstQmt(vendorBars, qmtBars);
      expect(report.passed).toBe(true);
      expect(report.securitiesChecked).toBe(1);
      expect(report.overlapBarsChecked).toBe(2);
      expect(report.mismatches).toEqual([]);
      expect(report.ratioShiftHints).toEqual([]);
    });

    it('detects price cliffs, return discontinuities, and volume/amount unit mismatches', () => {
      const badVendorBars: EtfReconcileBarInput[] = [
        {
          ...qmtBars[0],
          volume: 10_000, // forgot *100
          amount: 3_820, // forgot *1000
        },
        {
          ...qmtBars[1],
          close: 4.2, // sudden price & return cliff
        },
      ];

      const report = reconcileVendorAgainstQmt(badVendorBars, qmtBars);
      expect(report.passed).toBe(false);
      expect(report.mismatches.map((m) => m.kind)).toEqual(
        expect.arrayContaining([
          'VOLUME_DIFF',
          'AMOUNT_DIFF',
          'PRICE_DIFF',
          'RETURN_DIFF',
        ]),
      );
    });

    it('flags constant ratio shift when QMT had a post-cutoff ex-dividend event', () => {
      const shiftedVendorBars = qmtBars.map((bar) => ({
        ...bar,
        open: Number((bar.open * 1.08).toFixed(4)),
        high: Number((bar.high * 1.08).toFixed(4)),
        low: Number((bar.low * 1.08).toFixed(4)),
        close: Number((bar.close * 1.08).toFixed(4)),
      }));

      const report = reconcileVendorAgainstQmt(shiftedVendorBars, qmtBars);
      expect(report.passed).toBe(false);
      expect(report.ratioShiftHints).toHaveLength(1);
      expect(report.ratioShiftHints[0].constantRatioShiftDetected).toBe(true);
      expect(report.ratioShiftHints[0].meanRatio).toBeCloseTo(1.08, 3);
    });

    it('returns passed=false when zero overlapping bars exist', () => {
      const report = reconcileVendorAgainstQmt([], qmtBars);
      expect(report.passed).toBe(false);
      expect(report.overlapBarsChecked).toBe(0);
    });
  });
});
