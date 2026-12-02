import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DataSource } from '@app/shared-data';
import type { SplicePolicy } from '../canonical/splice-policy.types';
import {
  buildInPlaceholders,
  createMysqlPoolExecutor,
  formatShanghaiWallClock,
  MySqlPanelDataAdapter,
  type MysqlPoolConnectionLike,
  type MysqlPoolLike,
  type PanelMysqlQueryExecutor,
  type PanelMysqlQueryOptions,
} from './mysql-panel-data.adapter';
import { PanelFeatureCache } from './panel-feature-cache';

class MockQueryExecutor implements PanelMysqlQueryExecutor {
  readonly calls: PanelMysqlQueryOptions[] = [];
  closed = false;

  constructor(
    private readonly handler: (
      options: PanelMysqlQueryOptions,
      index: number,
    ) => readonly (readonly unknown[])[],
  ) {}

  async queryRows(
    options: PanelMysqlQueryOptions,
  ): Promise<readonly (readonly unknown[])[]> {
    this.calls.push(options);
    return this.handler(options, this.calls.length - 1);
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

describe('mysql-panel-data.adapter', () => {
  describe('buildInPlaceholders and formatShanghaiWallClock', () => {
    it('generates explicit placeholders and rejects non-positive counts', () => {
      expect(buildInPlaceholders(1)).toBe('?');
      expect(buildInPlaceholders(3)).toBe('?, ?, ?');
      expect(() => buildInPlaceholders(0)).toThrow(RangeError);
      expect(() => buildInPlaceholders(-2)).toThrow(RangeError);
      expect(() => buildInPlaceholders(1.5)).toThrow(RangeError);
    });

    it('formats UTC Dates into Asia/Shanghai wall-clock strings and rejects invalid Dates', () => {
      const utcDate = new Date(Date.UTC(2024, 0, 1, 16, 0, 0));
      expect(formatShanghaiWallClock(utcDate)).toBe('2024-01-02 00:00:00');
      expect(() => formatShanghaiWallClock(new Date('invalid'))).toThrow(
        TypeError,
      );
    });
  });

  describe('createMysqlPoolExecutor', () => {
    it('executes SET time_zone once per physical connection via WeakSet and releases on error', async () => {
      const executedQueries: Array<string | PanelMysqlQueryOptions> = [];
      let releaseCount = 0;
      let shouldThrow = false;

      const connA: MysqlPoolConnectionLike = {
        async query(options) {
          executedQueries.push(options);
          if (shouldThrow && typeof options !== 'string') {
            throw new Error('simulated query failure');
          }
          return [[[1, '510300']], undefined];
        },
        release() {
          releaseCount += 1;
        },
      };

      let endCalled = false;
      const pool: MysqlPoolLike = {
        async getConnection() {
          return connA;
        },
        async end() {
          endCalled = true;
        },
      };

      const executor = createMysqlPoolExecutor(pool);
      const rows1 = await executor.queryRows({
        sql: 'SELECT 1',
        values: ['a'],
        rowsAsArray: true,
      });
      const rows2 = await executor.queryRows({
        sql: 'SELECT 2',
        values: ['b'],
        rowsAsArray: true,
      });

      expect(rows1).toEqual([[1, '510300']]);
      expect(rows2).toEqual([[1, '510300']]);
      expect(executedQueries[0]).toBe("SET time_zone = '+08:00'");
      expect(executedQueries).toHaveLength(3); // SET time_zone once + 2 queries
      expect(releaseCount).toBe(2);

      shouldThrow = true;
      await expect(
        executor.queryRows({ sql: 'SELECT 3', values: [], rowsAsArray: true }),
      ).rejects.toThrow('simulated query failure');
      expect(releaseCount).toBe(3);

      await executor.close?.();
      expect(endCalled).toBe(true);
    });
  });

  describe('MySqlPanelDataAdapter.loadDailyPanel', () => {
    let tmpDir: string;

    beforeEach(() => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mist-mysql-panel-'));
    });

    afterEach(() => {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    });

    it('returns empty PanelFrame with zero SQL on empty securityCodes and rejects conflicting aliases', async () => {
      const executor = new MockQueryExecutor(() => []);
      const adapter = new MySqlPanelDataAdapter({ executor });

      const emptyFrame = await adapter.loadDailyPanel({
        securityCodes: [],
        startDate: new Date(Date.UTC(2024, 0, 1)),
        endDate: new Date(Date.UTC(2024, 0, 31)),
      });
      expect(emptyFrame.rowCount).toBe(0);
      expect(executor.calls).toHaveLength(0);

      await expect(
        adapter.loadDailyPanel({
          securityCodes: ['510300.SH', '510300'],
          startDate: new Date(Date.UTC(2024, 0, 1)),
          endDate: new Date(Date.UTC(2024, 0, 31)),
        }),
      ).rejects.toThrow(TypeError);

      await expect(
        adapter.loadDailyPanel({
          securityCodes: [''],
          startDate: new Date(Date.UTC(2024, 0, 1)),
          endDate: new Date(Date.UTC(2024, 0, 31)),
        }),
      ).rejects.toThrow(TypeError);

      await expect(
        adapter.loadDailyPanel({
          securityCodes: ['510300.SH'],
          startDate: new Date(Date.UTC(2024, 1, 1)),
          endDate: new Date(Date.UTC(2024, 0, 1)),
        }),
      ).rejects.toThrow(RangeError);

      await adapter.close();
      expect(executor.closed).toBe(true);
    });

    it('returns empty PanelFrame when securities table matches zero rows', async () => {
      const executor = new MockQueryExecutor(() => []);
      const adapter = new MySqlPanelDataAdapter({ executor });

      const frame = await adapter.loadDailyPanel({
        securityCodes: ['510300.SH'],
        startDate: new Date(Date.UTC(2024, 0, 1)),
        endDate: new Date(Date.UTC(2024, 0, 31)),
      });
      expect(frame.rowCount).toBe(0);
      expect(frame.securityCodes).toEqual([]);
      expect(executor.calls).toHaveLength(1);
    });

    it('uses safe IN placeholders, priority deduplication, adjFactor=1.0, and preserves caller securityCode order', async () => {
      const d1Ms = Date.UTC(2024, 0, 1, 16, 0, 0);
      const d2Ms = Date.UTC(2024, 0, 2, 16, 0, 0);

      const executor = new MockQueryExecutor((opts) => {
        if (opts.sql.includes('FROM `securities`')) {
          // Intentionally reverse DB security_id order vs caller order ['510500.SH', '159915']
          return [
            [20, '510500'],
            [10, '159915'],
          ];
        }
        // Return DB rows sorted by security_id ASC (10 before 20), with overlapping qmt/vendor_a on d2Ms
        return [
          [10, 'qmt', d1Ms, 2.0, 2.1, 1.9, 2.05, 1_000_000, 100_000_000, 0],
          [10, 'vendor_a', d2Ms, 2.05, 2.05, 2.05, 2.05, 999, 999, null],
          [20, 'qmt', d2Ms, 5.0, 5.0, 5.0, 5.0, 0, 0, 1],
          [
            20,
            'vendor_a',
            d2Ms,
            5.1,
            5.2,
            5.0,
            5.15,
            500_000,
            60_000_000,
            null,
          ],
          [
            20,
            'vendor_a',
            d1Ms,
            4.9,
            5.0,
            4.8,
            4.95,
            500_000,
            60_000_000,
            null,
          ],
        ];
      });

      const adapter = new MySqlPanelDataAdapter({ executor });
      const frame = await adapter.loadDailyPanel({
        securityCodes: ['510500.SH', '159915', '510500.SH'],
        startDate: new Date(d1Ms),
        endDate: new Date(d2Ms),
        tradableMask: {
          minListedTradingDays: 1,
          avgAmountWindow: 1,
          minAvgAmount: 50_000_000,
        },
      });

      expect(executor.calls).toHaveLength(2);
      // Securities query normalized codes and flattened bindings
      expect(executor.calls[0].sql).toContain('WHERE s.`code` IN (?, ?)');
      expect(executor.calls[0].values).toEqual(['510500', '159915']);
      // Daily query checks LEFT JOIN and FIELD priority ordering
      const dailyCall = executor.calls[1];
      expect(dailyCall.rowsAsArray).toBe(true);
      expect(dailyCall.sql).toContain(
        "LEFT JOIN k_extensions_qmt q ON q.k_id = k.id AND k.source = 'qmt'",
      );
      expect(dailyCall.sql).toContain('FIELD(k.source, ?, ?, ?) ASC');
      expect(dailyCall.values).toEqual([
        20,
        10,
        'qmt',
        'vendor_a',
        'tdx',
        1440,
        '2024-01-02 00:00:00',
        '2024-01-03 00:00:00',
        'qmt',
        'vendor_a',
        'tdx',
      ]);

      expect(frame.securityCodes).toEqual(['510500.SH', '159915']);
      expect(frame.rowCount).toBe(4);

      const cols = frame.toColumns();
      // Caller order: '510500.SH' (2 rows) before '159915' (2 rows)
      expect(cols.securityCode).toEqual([
        '510500.SH',
        '510500.SH',
        '159915',
        '159915',
      ]);
      expect(cols.adjFactor).toEqual([1, 1, 1, 1]);
      // On d2Ms for 510500.SH: qmt row (suspend_flag=1, vol=0) beats vendor_a row!
      expect(cols.isSuspended).toEqual([false, true, false, false]);
      expect(cols.tradableMask).toEqual([true, false, true, false]);
    });

    it('supports provider mode, policy mode, and Parquet cache hit/miss', async () => {
      const d1Ms = Date.UTC(2024, 0, 1, 16, 0, 0);
      const d2Ms = Date.UTC(2024, 0, 14, 16, 0, 0);
      const d3Ms = Date.UTC(2024, 0, 31, 16, 0, 0);
      const cache = new PanelFeatureCache(tmpDir);

      // 1. Provider mode + cache miss then cache hit
      const providerExecutor = new MockQueryExecutor((opts) => {
        if (opts.sql.includes('FROM `securities`')) {
          return [[1, '510300']];
        }
        if (opts.sql.includes('SELECT COUNT(*)')) {
          return [[1, d1Ms, d1Ms, d2Ms]];
        }
        return [[1, 'qmt', d1Ms, 3.5, 3.6, 3.4, 3.55, 1000, 60_000_000, 0]];
      });
      const adapter = new MySqlPanelDataAdapter({
        executor: providerExecutor,
        cache,
      });

      const query = {
        securityCodes: ['510300.SH'],
        startDate: new Date(d1Ms),
        endDate: new Date(d3Ms),
        sourceSelection: { kind: 'provider' as const, source: 'qmt' as const },
        tradableMask: { minListedTradingDays: 1, avgAmountWindow: 1 },
        cache: { enabled: true },
      };

      const missFrame = await adapter.loadDailyPanel(query);
      expect(missFrame.cacheHit).toBe(false);
      expect(missFrame.cacheKey).toHaveLength(32);
      expect(missFrame.dataWatermark).toBe(`1:${d1Ms}:${d1Ms}:${d2Ms}`);
      expect(providerExecutor.calls).toHaveLength(3); // securities + watermark + daily

      const hitFrame = await adapter.loadDailyPanel(query);
      expect(hitFrame.cacheHit).toBe(true);
      expect(hitFrame.cacheKey).toBe(missFrame.cacheKey);
      expect(hitFrame.rowCount).toBe(1);
      expect(providerExecutor.calls).toHaveLength(5); // securities + watermark only (no daily scan!)

      // 2. Policy mode
      const policy: SplicePolicy = {
        version: 'v1',
        defaults: {
          '1440': [
            { source: DataSource.VENDOR_A, before: '2024-01-15' },
            { source: DataSource.QMT, from: '2024-01-15' },
          ],
        },
      };
      const policyExecutor = new MockQueryExecutor((opts) => {
        if (opts.sql.includes('FROM `securities`')) {
          return [[1, '510300']];
        }
        if (opts.values.includes('vendor_a')) {
          return [
            [1, 'vendor_a', d1Ms, 3.5, 3.6, 3.4, 3.55, 1000, 60_000_000, null],
          ];
        }
        return [[1, 'qmt', d2Ms, 3.6, 3.7, 3.5, 3.65, 1000, 60_000_000, 0]];
      });
      const policyAdapter = new MySqlPanelDataAdapter({
        executor: policyExecutor,
      });
      const policyFrame = await policyAdapter.loadDailyPanel({
        securityCodes: ['510300.SH'],
        startDate: new Date(d1Ms),
        endDate: new Date(d3Ms),
        sourceSelection: { kind: 'policy', policy },
        tradableMask: { minListedTradingDays: 1, avgAmountWindow: 1 },
      });
      expect(policyFrame.rowCount).toBe(2);
      expect(policyExecutor.calls[1].sql).toContain('k.timestamp < ?');
      expect(policyExecutor.calls[2].sql).toContain('k.timestamp <= ?');
    });

    it('auto-hydrates listDate, trackGroup, assetClass, themeGroup via LEFT JOIN etf_metadata, merges caller overrides, and invalidates cache', async () => {
      const d1Ms = Date.UTC(2024, 0, 1, 16, 0, 0);
      const d2Ms = Date.UTC(2024, 0, 2, 16, 0, 0);
      const d3Ms = Date.UTC(2024, 0, 3, 16, 0, 0);
      let dbTrackGroup = 'NAME:中证全指证券公司';
      const cache = new PanelFeatureCache(tmpDir);

      const executor = new MockQueryExecutor((opts) => {
        if (opts.sql.includes('LEFT JOIN `etf_metadata`')) {
          return [
            [
              10,
              '512880',
              '2024-01-04',
              dbTrackGroup,
              'SECTOR_ETF',
              'BROKER_FIN',
            ],
            [20, '510300', '2012-05-28', 'CSI300', 'BROAD_ETF', 'BROAD_INDEX'],
            [30, '000001', null, null, null, null],
          ];
        }
        if (opts.sql.includes('SELECT COUNT(*)')) {
          return [[6, d1Ms, d3Ms, d3Ms]];
        }
        return [
          [10, 'qmt', d1Ms, 1, 1.1, 0.9, 1.0, 1000, 100_000_000, 0],
          [10, 'qmt', d2Ms, 1, 1.1, 0.9, 1.0, 1000, 100_000_000, 0],
          [10, 'qmt', d3Ms, 1, 1.1, 0.9, 1.0, 1000, 100_000_000, 0],
          [20, 'qmt', d1Ms, 3.5, 3.6, 3.4, 3.5, 1000, 200_000_000, 0],
          [20, 'qmt', d2Ms, 3.5, 3.6, 3.4, 3.5, 1000, 200_000_000, 0],
          [20, 'qmt', d3Ms, 3.5, 3.6, 3.4, 3.5, 1000, 200_000_000, 0],
          [30, 'qmt', d1Ms, 3000, 3010, 2990, 3005, 1000, 300_000_000, 0],
          [30, 'qmt', d2Ms, 3000, 3010, 2990, 3005, 1000, 300_000_000, 0],
          [30, 'qmt', d3Ms, 3000, 3010, 2990, 3005, 1000, 300_000_000, 0],
        ];
      });

      const adapter = new MySqlPanelDataAdapter({ executor, cache });
      const frame = await adapter.loadDailyPanel({
        securityCodes: ['512880.SH', '510300.SH', '000001.SH'],
        startDate: new Date(d1Ms),
        endDate: new Date(d3Ms),
        tradableMask: {
          minListedTradingDays: 1,
          avgAmountWindow: 1,
          minAvgAmount: 50_000_000,
          allowedAssetClasses: ['SECTOR_ETF'],
        },
        cache: { enabled: true },
      });

      expect(executor.calls[0].sql).toContain('LEFT JOIN `etf_metadata`');
      const cols = frame.toColumns();
      // 512880.SH (SECTOR_ETF, listDate 2024-01-04): false on d1(01-02)/d2(01-03), true on d3(01-04)
      // 510300.SH (BROAD_ETF) & 000001.SH (null metadata): filtered out by allowedAssetClasses=['SECTOR_ETF']
      expect(cols.tradableMask).toEqual([
        false,
        false,
        true,
        false,
        false,
        false,
        false,
        false,
        false,
      ]);

      // DB metadata change invalidates cache key cleanly
      dbTrackGroup = '399975.SZ';
      const frameAfterMetaUpdate = await adapter.loadDailyPanel({
        securityCodes: ['512880.SH', '510300.SH', '000001.SH'],
        startDate: new Date(d1Ms),
        endDate: new Date(d3Ms),
        tradableMask: {
          minListedTradingDays: 1,
          avgAmountWindow: 1,
          minAvgAmount: 50_000_000,
          allowedAssetClasses: ['SECTOR_ETF'],
        },
        cache: { enabled: true },
      });
      expect(frameAfterMetaUpdate.cacheHit).toBe(false);
      expect(frameAfterMetaUpdate.cacheKey).not.toBe(frame.cacheKey);

      // Caller override wins per-field while preserving unprovided DB fields
      const overriddenFrame = await adapter.loadDailyPanel({
        securityCodes: ['512880.SH', '510300.SH', '000001.SH'],
        startDate: new Date(d1Ms),
        endDate: new Date(d3Ms),
        tradableMask: {
          minListedTradingDays: 1,
          avgAmountWindow: 1,
          minAvgAmount: 50_000_000,
          allowedAssetClasses: ['SECTOR_ETF'],
        },
        securityMetaByCode: new Map([
          ['512880.SH', { listDate: '2024-01-01' }],
        ]),
      });
      expect(overriddenFrame.toColumns().tradableMask.slice(0, 3)).toEqual([
        true,
        true,
        true,
      ]);
    });

    it('rejects unknown asset_class values returned by etf_metadata fail-closed', async () => {
      const executor = new MockQueryExecutor(() => [
        [10, '512880', '2024-01-01', 'CSI', 'UNKNOWN_BUCKET', 'OTHER'],
      ]);
      const adapter = new MySqlPanelDataAdapter({ executor });

      await expect(
        adapter.loadDailyPanel({
          securityCodes: ['512880.SH'],
          startDate: new Date(Date.UTC(2024, 0, 1)),
          endDate: new Date(Date.UTC(2024, 0, 5)),
        }),
      ).rejects.toThrow(TypeError);
    });

    it('handles single-batch 150,000 daily rows in fetchDailyRows without call stack overflow', async () => {
      const securityCount = 100;
      const daysPerSecurity = 1_500;
      const expectedTotalRows = securityCount * daysPerSecurity;
      const baseTsMs = Date.UTC(2019, 0, 1, 16, 0, 0);
      const dayMs = 86_400_000;

      const secRows: Array<readonly [number, string]> = [];
      const securityCodes: string[] = [];
      for (let s = 0; s < securityCount; s += 1) {
        const code = String(510000 + s);
        secRows.push([s + 1, code]);
        securityCodes.push(`${code}.SH`);
      }

      const executor = new MockQueryExecutor((opts) => {
        if (opts.sql.includes('FROM `securities`')) {
          return secRows;
        }
        const batch: Array<readonly unknown[]> = new Array(expectedTotalRows);
        let idx = 0;
        for (let s = 0; s < securityCount; s += 1) {
          const secId = s + 1;
          for (let d = 0; d < daysPerSecurity; d += 1) {
            batch[idx] = [
              secId,
              'qmt',
              baseTsMs + d * dayMs,
              1.0,
              1.05,
              0.95,
              1.02,
              1_000_000,
              100_000_000,
              0,
            ];
            idx += 1;
          }
        }
        return batch;
      });

      const adapter = new MySqlPanelDataAdapter({ executor });
      const frame = await adapter.loadDailyPanel({
        securityCodes,
        startDate: new Date(baseTsMs),
        endDate: new Date(baseTsMs + (daysPerSecurity - 1) * dayMs),
      });

      expect(frame.securityCodes).toHaveLength(securityCount);
      expect(frame.rowCount).toBe(expectedTotalRows);
    });

    it('packs ordered single-query rows directly with reverse security_id mapping, adjacent overlap dedup, watermark parity, and unordered mock fallback', async () => {
      const d1Ms = Date.UTC(2024, 0, 1, 16, 0, 0);
      const d2Ms = Date.UTC(2024, 0, 2, 16, 0, 0);
      const d3Ms = Date.UTC(2024, 0, 3, 16, 0, 0);

      // DB security_id 30 ('510300') > 10 ('159915'), while caller requests ['510300.SH', '159915.SZ']
      // Rows are strictly ordered by (security_id ASC, timestamp ASC, source priority)
      const orderedRows: Array<readonly unknown[]> = [
        [10, 'qmt', d1Ms, 2.0, 2.1, 1.9, 2.05, 1000, 60_000_000, 0],
        [10, 'vendor_a', d1Ms, 1.9, 2.0, 1.8, 1.95, 999, 50_000_000, null],
        [10, 'vendor_a', d2Ms, 2.05, 2.15, 2.0, 2.1, 1200, 70_000_000, null],
        [30, 'qmt', d1Ms, 3.5, 3.6, 3.4, 3.55, 2000, 80_000_000, 0],
        [30, 'qmt', d2Ms, 3.55, 3.7, 3.5, 3.65, 2100, 85_000_000, 1],
        [30, 'vendor_a', d2Ms, 3.4, 3.5, 3.3, 3.45, 500, 20_000_000, null],
        [30, 'tdx', d3Ms, 3.65, 3.8, 3.6, 3.75, 2200, 90_000_000, null],
      ];

      // Interleaved / unsorted mock rows containing identical logical dataset
      const unorderedRows: Array<readonly unknown[]> = [
        orderedRows[6],
        orderedRows[2],
        orderedRows[4],
        orderedRows[5],
        orderedRows[0],
        orderedRows[1],
        orderedRows[3],
      ];

      const makeExecutor = (rows: readonly (readonly unknown[])[]) =>
        new MockQueryExecutor((opts) => {
          if (opts.sql.includes('FROM `securities`')) {
            return [
              [30, '510300'],
              [10, '159915'],
            ];
          }
          return rows;
        });

      const directAdapter = new MySqlPanelDataAdapter({
        executor: makeExecutor(orderedRows),
      });
      const fallbackAdapter = new MySqlPanelDataAdapter({
        executor: makeExecutor(unorderedRows),
      });

      const query = {
        securityCodes: ['510300.SH', '159915.SZ'],
        startDate: new Date(d1Ms),
        endDate: new Date(d3Ms),
        tradableMask: { minListedTradingDays: 1, avgAmountWindow: 1 },
      };

      const directFrame = await directAdapter.loadDailyPanel(query);
      const fallbackFrame = await fallbackAdapter.loadDailyPanel(query);

      expect(directFrame.rowCount).toBe(5);
      expect(directFrame.dataWatermark).toBe(`5:${d1Ms}:${d3Ms}:1`);
      expect(fallbackFrame.dataWatermark).toBe(directFrame.dataWatermark);

      const directCols = directFrame.toColumns();
      const fallbackCols = fallbackFrame.toColumns();
      expect(directCols).toEqual(fallbackCols);
      // Caller order preserved: '510300.SH' (3 rows: d1, d2, d3) before '159915.SZ' (2 rows: d1, d2)
      expect(directCols.securityCode).toEqual([
        '510300.SH',
        '510300.SH',
        '510300.SH',
        '159915.SZ',
        '159915.SZ',
      ]);
      expect(directCols.timestampMs).toEqual([d1Ms, d2Ms, d3Ms, d1Ms, d2Ms]);
      // qmt won overlap on (30, d2Ms) with suspend_flag=1 and (10, d1Ms) with close=2.05
      expect(directCols.isSuspended).toEqual([
        false,
        true,
        false,
        false,
        false,
      ]);
      expect(directCols.close).toEqual([3.55, 3.65, 3.75, 2.05, 2.1]);

      // Provider mode with 0 rows for matched securities yields clean empty watermark
      const emptyProviderAdapter = new MySqlPanelDataAdapter({
        executor: makeExecutor([]),
      });
      const emptyFrame = await emptyProviderAdapter.loadDailyPanel({
        ...query,
        sourceSelection: { kind: 'provider', source: 'qmt' },
      });
      expect(emptyFrame.rowCount).toBe(0);
      expect(emptyFrame.dataWatermark).toBe('0:0:0:1');
    });
  });

  describe('MySqlPanelDataAdapter.loadIntradayBars', () => {
    it('returns empty Map for empty holdings and validates holding intervals', async () => {
      const executor = new MockQueryExecutor(() => []);
      const adapter = new MySqlPanelDataAdapter({ executor });

      const empty = await adapter.loadIntradayBars({ holdings: [] });
      expect(empty.size).toBe(0);
      expect(executor.calls).toHaveLength(0);

      await expect(
        adapter.loadIntradayBars({
          holdings: [
            {
              securityCode: '510300.SH',
              startAt: new Date(Date.UTC(2024, 0, 10)),
              endAt: new Date(Date.UTC(2024, 0, 5)),
            },
          ],
        }),
      ).rejects.toThrow(RangeError);
    });

    it('coalesces overlapping holding intervals, batches > 64 predicates, and projects canonical ETF StrategyBars', async () => {
      const d1 = new Date(Date.UTC(2024, 0, 2, 1, 35, 0));
      const d4 = new Date(Date.UTC(2024, 0, 4, 1, 35, 0));
      const d5 = new Date(Date.UTC(2024, 0, 5, 7, 0, 0));
      const d8 = new Date(Date.UTC(2024, 0, 8, 7, 0, 0));

      const executor = new MockQueryExecutor((opts) => {
        if (opts.sql.includes('FROM `securities`')) {
          return [[7, '510300']];
        }
        return [
          [
            7,
            'qmt',
            d1.getTime(),
            '3.5123',
            '3.5234',
            '3.5012',
            '3.5201',
            '1000.00000000',
            '3520.10000000',
            1,
          ],
          [
            7,
            'vendor_a',
            d1.getTime(),
            '3.5000',
            '3.5000',
            '3.5000',
            '3.5000',
            '999.00000000',
            '3496.50000000',
            null,
          ],
          [
            7,
            'qmt',
            d8.getTime(),
            '3.6100',
            '3.6200',
            '3.6000',
            '3.6150',
            null,
            null,
            null,
          ],
        ];
      });

      const adapter = new MySqlPanelDataAdapter({ executor });
      const res = await adapter.loadIntradayBars({
        holdings: [
          { securityCode: '510300.SH', startAt: d1, endAt: d5 },
          { securityCode: '510300.SH', startAt: d4, endAt: d8 },
        ],
      });

      expect(executor.calls).toHaveLength(2);
      expect(executor.calls[0].sql).not.toContain('etf_metadata');
      const sqlCall = executor.calls[1];
      // Overlapping [D1, D5] and [D4, D8] merged into single predicate [D1, D8]
      expect(sqlCall.sql.match(/k\.security_id = \?/g)).toHaveLength(1);
      expect(sqlCall.values).toEqual([
        5,
        'qmt',
        'vendor_a',
        'tdx',
        7,
        formatShanghaiWallClock(d1),
        formatShanghaiWallClock(d8),
        'qmt',
        'vendor_a',
        'tdx',
      ]);

      const bars = res.get('510300.SH') ?? [];
      expect(bars).toHaveLength(2);
      expect(bars[0].securityCode).toBe('510300.SH');
      expect(bars[0].open).toBe(3.5123);
      expect(bars[0].volume).toBe('1000');
      expect(bars[0].amount).toBe('3520.1');
      expect(bars[0].isSuspended).toBe(true);
      expect('isSuspended' in bars[1]).toBe(false);
      expect(bars[1].volume).toBeNull();

      // Batch > 64 disjoint predicates splits cleanly into 2 SQL queries
      const batchExecutor = new MockQueryExecutor((opts) => {
        if (opts.sql.includes('FROM `securities`')) {
          return [[7, '510300']];
        }
        return [];
      });
      const batchAdapter = new MySqlPanelDataAdapter({
        executor: batchExecutor,
      });
      const manyDisjoint = Array.from({ length: 65 }, (_, i) => ({
        securityCode: '510300.SH',
        startAt: new Date(Date.UTC(2024, 0, 1) + i * 2 * 86_400_000),
        endAt: new Date(Date.UTC(2024, 0, 1) + i * 2 * 86_400_000 + 3_600_000),
      }));
      await batchAdapter.loadIntradayBars({
        holdings: manyDisjoint,
        sourceSelection: { kind: 'provider', source: 'qmt' },
      });
      expect(batchExecutor.calls).toHaveLength(3); // 1 securities + 2 intraday batches (64 + 1)
    });

    it('supports policy mode in loadIntradayBars', async () => {
      const d1 = new Date(Date.UTC(2024, 0, 2, 1, 35, 0));
      const d2 = new Date(Date.UTC(2024, 0, 20, 7, 0, 0));
      const policy: SplicePolicy = {
        version: 'v1',
        defaults: {
          '5': [
            { source: DataSource.VENDOR_A, before: '2024-01-15' },
            { source: DataSource.QMT, from: '2024-01-15' },
          ],
        },
      };

      const executor = new MockQueryExecutor((opts) => {
        if (opts.sql.includes('FROM `securities`')) {
          return [[7, '510300']];
        }
        return [
          [
            7,
            String(opts.values[1]),
            d1.getTime(),
            '3.5',
            '3.6',
            '3.4',
            '3.55',
            '100',
            '355',
            0,
          ],
        ];
      });
      const adapter = new MySqlPanelDataAdapter({ executor });
      const res = await adapter.loadIntradayBars({
        holdings: [{ securityCode: '510300.SH', startAt: d1, endAt: d2 }],
        sourceSelection: { kind: 'policy', policy },
      });
      expect(res.get('510300.SH')).toHaveLength(1);
      expect(executor.calls).toHaveLength(3); // securities + vendor_a segment + qmt segment
    });
  });
});
