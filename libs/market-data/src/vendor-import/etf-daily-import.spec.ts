import { DataSource, Period } from '@app/shared-data';
import {
  ETF_DAILY_KNOWN_MISSING_DATES,
  ETF_DAILY_REQUIRED_COLUMNS,
  ETF_DAILY_TS_CODE_PATTERN,
  ETF_TS_CODE_KINDS,
  EtfDailyImportError,
  classifyEtfTsCode,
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

  describe('classifyEtfTsCode & ETF_DAILY_TS_CODE_PATTERN', () => {
    it('classifies standard ETFs, non-ETF 6-digit funds, and invalid codes', () => {
      expect(ETF_DAILY_TS_CODE_PATTERN).toEqual(
        /^(51\d|52\d|53\d|55\d|56\d|58[89]|159)\d{3}\.(SH|SZ)$/,
      );

      for (const etfCode of [
        '510300.SH',
        '520500.SH',
        '530000.SH',
        '551000.SH',
        '560000.SH',
        '588000.SH',
        '589000.SH',
        '159915.sz',
      ]) {
        expect(classifyEtfTsCode(etfCode).kind).toBe(ETF_TS_CODE_KINDS.ETF);
      }

      for (const nonEtfCode of [
        '150019.SZ',
        '161811.SZ',
        '184801.SZ',
        '501018.SH',
        '158001.SZ',
      ]) {
        expect(classifyEtfTsCode(nonEtfCode).kind).toBe(
          ETF_TS_CODE_KINDS.NON_ETF,
        );
      }

      for (const invalidCode of [
        '1618111.SZ',
        '161022A.SZ',
        '158008.OF',
        '510300.BJ',
        null,
        510300,
      ]) {
        expect(classifyEtfTsCode(invalidCode)).toEqual({
          kind: ETF_TS_CODE_KINDS.INVALID,
        });
      }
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

    it('filters invalid codes, non-ETF funds, and zero-OHLC positive-close rows without aborting', () => {
      const result = transformEtfDailyRows(
        [
          // Invalid codes -> skippedInvalidCodeRows
          {
            ts_code: '1618111.SZ',
            trade_date: '2026-08-24',
            open: 1,
            high: 1,
            low: 1,
            close: 1,
            vol: 1,
            amount: 1,
            adj_factor: 1,
          },
          {
            ts_code: '161022A.SZ',
            trade_date: '2026-08-24',
            open: 1,
            high: 1,
            low: 1,
            close: 1,
            vol: 1,
            amount: 1,
            adj_factor: 1,
          },
          {
            ts_code: '158008.OF',
            trade_date: '2026-08-24',
            open: 1,
            high: 1,
            low: 1,
            close: 1,
            vol: 1,
            amount: 1,
            adj_factor: 1,
          },
          // Valid 6-digit non-ETF funds -> skippedNonEtfRows
          {
            ts_code: '150019.SZ',
            trade_date: '2026-08-24',
            open: 1,
            high: 1,
            low: 1,
            close: 1,
            vol: 1,
            amount: 1,
            adj_factor: 1,
          },
          {
            ts_code: '161811.SZ',
            trade_date: '2026-08-24',
            open: 1,
            high: 1,
            low: 1,
            close: 1,
            vol: 1,
            amount: 1,
            adj_factor: 1,
          },
          {
            ts_code: '184801.SZ',
            trade_date: '2026-08-24',
            open: 1,
            high: 1,
            low: 1,
            close: 1,
            vol: 1,
            amount: 1,
            adj_factor: 1,
          },
          {
            ts_code: '501018.SH',
            trade_date: '2026-08-24',
            open: 1,
            high: 1,
            low: 1,
            close: 1,
            vol: 1,
            amount: 1,
            adj_factor: 1,
          },
          {
            ts_code: '158001.SZ',
            trade_date: '2026-08-24',
            open: 1,
            high: 1,
            low: 1,
            close: 1,
            vol: 1,
            amount: 1,
            adj_factor: 1,
          },
          // Zero OHLC with positive close -> skippedZeroOhlcRows
          {
            ts_code: '510300.SH',
            trade_date: '2026-08-24',
            open: 0,
            high: 0,
            low: 0,
            close: 3.85,
            vol: 0,
            amount: 0,
            adj_factor: 1.0,
          },
          // Valid ETF row
          {
            ts_code: '510300.SH',
            trade_date: '2026-08-26',
            open: 3.8,
            high: 3.9,
            low: 3.75,
            close: 3.85,
            vol: 100,
            amount: 200,
            adj_factor: 1.0,
          },
        ],
        securityMap,
      );

      expect(result.summary.inputRows).toBe(10);
      expect(result.summary.skippedInvalidCodeRows).toBe(3);
      expect(result.summary.skippedNonEtfRows).toBe(5);
      expect(result.summary.skippedZeroOhlcRows).toBe(1);
      expect(result.summary.validRows).toBe(1);
      expect(result.summary.securityCount).toBe(1);
      expect(result.rows).toHaveLength(1);
      expect(result.rows[0].tradeDate).toBe('2026-08-26');

      // Zero OHLC with close <= 0 or NaN must still fail closed
      expect(() =>
        transformEtfDailyRows(
          [
            {
              ts_code: '510300.SH',
              trade_date: '2026-08-26',
              open: 0,
              high: 0,
              low: 0,
              close: 0,
              vol: 0,
              amount: 0,
              adj_factor: 1.0,
            },
          ],
          securityMap,
        ),
      ).toThrow(EtfDailyImportError);

      expect(() =>
        transformEtfDailyRows(
          [
            {
              ts_code: '510300.SH',
              trade_date: '2026-08-26',
              open: 0,
              high: 0,
              low: 0,
              close: Number.NaN,
              vol: 0,
              amount: 0,
              adj_factor: 1.0,
            },
          ],
          securityMap,
        ),
      ).toThrow(EtfDailyImportError);
    });

    it('repairs provably lossless adj_factor holes and skips unrepairable holes with manifest details', () => {
      const extendedMap = new Map<string, number>([
        ['510300', 101],
        ['520500', 102],
        ['560000', 103],
        ['588000', 104],
      ]);

      const rawRows: EtfDailyRawRow[] = [
        // 510300: head hole with firstValidAdj === 1 (repaired to 1),
        //         mid hole with prev === next (repaired to 1),
        //         mid hole with prev (1) !== next (1.25) (skipped),
        //         tail hole (skipped)
        {
          ts_code: '510300.SH',
          trade_date: '2026-08-18',
          open: 1.0,
          high: 1.05,
          low: 0.98,
          close: 1.02,
          vol: 10,
          amount: 10,
          adj_factor: null,
        },
        {
          ts_code: '510300.SH',
          trade_date: '2026-08-19',
          open: 1.02,
          high: 1.06,
          low: 1.0,
          close: 1.04,
          vol: 10,
          amount: 10,
          adj_factor: 1,
        },
        {
          ts_code: '510300.SH',
          trade_date: '2026-08-20',
          open: 1.04,
          high: 1.08,
          low: 1.01,
          close: 1.05,
          vol: 10,
          amount: 10,
          adj_factor: null,
        },
        {
          ts_code: '510300.SH',
          trade_date: '2026-08-21',
          open: 1.05,
          high: 1.1,
          low: 1.03,
          close: 1.08,
          vol: 10,
          amount: 10,
          adj_factor: 1,
        },
        {
          ts_code: '510300.SH',
          trade_date: '2026-08-24',
          open: 1.08,
          high: 1.12,
          low: 1.06,
          close: 1.1,
          vol: 10,
          amount: 10,
          adj_factor: null, // between 1 and 1.25 -> unrepairable
        },
        {
          ts_code: '510300.SH',
          trade_date: '2026-08-26',
          open: 1.0,
          high: 1.05,
          low: 0.99,
          close: 1.02,
          vol: 10,
          amount: 10,
          adj_factor: 1.25,
        },
        {
          ts_code: '510300.SH',
          trade_date: '2026-08-31',
          open: 1.02,
          high: 1.06,
          low: 1.0,
          close: 1.04,
          vol: 10,
          amount: 10,
          adj_factor: null, // tail hole -> unrepairable
        },

        // 520500: head hole with firstValidAdj !== 1 (skipped)
        {
          ts_code: '520500.SH',
          trade_date: '2026-08-24',
          open: 2.0,
          high: 2.1,
          low: 1.95,
          close: 2.05,
          vol: 10,
          amount: 20,
          adj_factor: null,
        },
        {
          ts_code: '520500.SH',
          trade_date: '2026-08-26',
          open: 2.05,
          high: 2.15,
          low: 2.0,
          close: 2.1,
          vol: 10,
          amount: 20,
          adj_factor: 1.5,
        },

        // 560000: all rows have null adj_factor -> 0 valid rows, skipped & recorded in skippedEmptySecurities
        {
          ts_code: '560000.SH',
          trade_date: '2026-08-24',
          open: 1.0,
          high: 1.05,
          low: 0.95,
          close: 1.02,
          vol: 10,
          amount: 10,
          adj_factor: null,
        },

        // 588000: only zero-OHLC row -> 0 valid rows, skipped & recorded in skippedEmptySecurities
        {
          ts_code: '588000.SH',
          trade_date: '2026-08-24',
          open: 0,
          high: 0,
          low: 0,
          close: 1.1,
          vol: 0,
          amount: 0,
          adj_factor: 1.0,
        },
      ];

      const result = transformEtfDailyRows(rawRows, extendedMap);

      expect(result.summary.inputRows).toBe(11);
      expect(result.summary.skippedZeroOhlcRows).toBe(1);
      expect(result.summary.repairedAdjFactorRows).toBe(2); // 510300 head + mid equal
      expect(result.summary.skippedUnrepairableAdjFactorRows).toBe(4); // 510300 (2) + 520500 (1) + 560000 (1)
      expect(result.summary.unrepairableAdjFactorDetails).toEqual([
        { canonicalCode: '510300', tsCode: '510300.SH', skippedRows: 2 },
        { canonicalCode: '520500', tsCode: '520500.SH', skippedRows: 1 },
        { canonicalCode: '560000', tsCode: '560000.SH', skippedRows: 1 },
      ]);
      expect(result.summary.skippedEmptySecurities).toEqual([
        { canonicalCode: '560000', tsCode: '560000.SH' },
        { canonicalCode: '588000', tsCode: '588000.SH' },
      ]);
      expect(result.summary.securityCount).toBe(2);
      expect(result.summary.validRows).toBe(6);

      const rows510300 = result.rows.filter(
        (r) => r.canonicalCode === '510300',
      );
      expect(rows510300.map((r) => r.tradeDate)).toEqual([
        '2026-08-18',
        '2026-08-19',
        '2026-08-20',
        '2026-08-21',
        '2026-08-26',
      ]);
      // 2026-08-18 repaired to adjFactor=1, scaled by 1 / 1.25 = 0.8
      expect(rows510300[0].open).toBe(0.8);
      expect(rows510300[0].close).toBe(0.816);
      // 2026-08-20 repaired to adjFactor=1, scaled by 1 / 1.25 = 0.8
      expect(rows510300[2].open).toBe(0.832);
      expect(rows510300[2].close).toBe(0.84);

      const rows520500 = result.rows.filter(
        (r) => r.canonicalCode === '520500',
      );
      expect(rows520500.map((r) => r.tradeDate)).toEqual(['2026-08-26']);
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
