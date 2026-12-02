import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DataSource } from '@app/shared-data';
import type { SplicePolicy } from '../canonical/splice-policy.types';
import pl from 'nodejs-polars';
import {
  LocalFixturePanelDataAdapter,
  type LocalFixtureDailyRecord,
  type LocalFixtureIntradayRecord,
} from './local-fixture-panel-data.adapter';
import {
  MySqlPanelDataAdapter,
  type PanelMysqlQueryExecutor,
} from './mysql-panel-data.adapter';
import { PanelFeatureCache } from './panel-feature-cache';

describe('local-fixture-panel-data.adapter', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mist-local-panel-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('achieves exact parity with MySqlPanelDataAdapter on daily panel and 5m holding intervals', async () => {
    const d1Ms = Date.UTC(2024, 0, 1, 16, 0, 0);
    const d2Ms = Date.UTC(2024, 0, 2, 16, 0, 0);
    const m1Ms = Date.UTC(2024, 0, 2, 1, 35, 0);
    const m2Ms = Date.UTC(2024, 0, 8, 7, 0, 0);

    const dailyBars: LocalFixtureDailyRecord[] = [
      {
        securityCode: '510300',
        timestampMs: d1Ms,
        source: 'qmt',
        open: 3.5,
        high: 3.6,
        low: 3.4,
        close: 3.55,
        volume: 1_000_000,
        amount: 60_000_000,
        isSuspended: false,
      },
      {
        securityCode: '510300',
        timestampMs: d2Ms,
        source: 'qmt',
        open: 3.55,
        high: 3.55,
        low: 3.55,
        close: 3.55,
        volume: 0,
        amount: 0,
        isSuspended: true,
      },
      {
        securityCode: '510300',
        timestampMs: d2Ms,
        source: 'vendor_a',
        open: 3.56,
        high: 3.6,
        low: 3.5,
        close: 3.58,
        volume: 500_000,
        amount: 55_000_000,
      },
      {
        securityCode: '159915',
        timestampMs: d1Ms,
        source: 'vendor_a',
        open: 2.0,
        high: 2.1,
        low: 1.9,
        close: 2.05,
        volume: 800_000,
        amount: 80_000_000,
      },
    ];

    const intradayBars: LocalFixtureIntradayRecord[] = [
      {
        securityCode: '510300',
        securityId: 10,
        source: 'qmt',
        period: 5,
        timestampMs: m1Ms,
        open: '3.5123',
        high: '3.5234',
        low: '3.5012',
        close: '3.5201',
        volume: '1000.00000000',
        amount: '3520.10000000',
        isSuspended: true,
      },
      {
        securityCode: '510300',
        securityId: 10,
        source: 'vendor_a',
        period: 5,
        timestampMs: m1Ms,
        open: '3.5000',
        high: '3.5000',
        low: '3.5000',
        close: '3.5000',
        volume: '999.00000000',
        amount: '3496.50000000',
      },
      {
        securityCode: '510300',
        securityId: 10,
        source: 'qmt',
        period: 5,
        timestampMs: m2Ms,
        open: '3.6100',
        high: '3.6200',
        low: '3.6000',
        close: '3.6150',
        volume: null,
        amount: null,
      },
    ];

    const mockExecutor: PanelMysqlQueryExecutor = {
      async queryRows(opts) {
        if (opts.sql.includes('FROM `securities`')) {
          return [
            [10, '510300'],
            [20, '159915'],
          ];
        }
        if (opts.sql.includes('k.period = ? AND k.source IN')) {
          return [
            [
              10,
              'qmt',
              m1Ms,
              '3.5123',
              '3.5234',
              '3.5012',
              '3.5201',
              '1000.00000000',
              '3520.10000000',
              1,
            ],
            [
              10,
              'vendor_a',
              m1Ms,
              '3.5000',
              '3.5000',
              '3.5000',
              '3.5000',
              '999.00000000',
              '3496.50000000',
              null,
            ],
            [
              10,
              'qmt',
              m2Ms,
              '3.6100',
              '3.6200',
              '3.6000',
              '3.6150',
              null,
              null,
              null,
            ],
          ];
        }
        return [
          [10, 'qmt', d1Ms, 3.5, 3.6, 3.4, 3.55, 1_000_000, 60_000_000, 0],
          [10, 'qmt', d2Ms, 3.55, 3.55, 3.55, 3.55, 0, 0, 1],
          [
            10,
            'vendor_a',
            d2Ms,
            3.56,
            3.6,
            3.5,
            3.58,
            500_000,
            55_000_000,
            null,
          ],
          [
            20,
            'vendor_a',
            d1Ms,
            2.0,
            2.1,
            1.9,
            2.05,
            800_000,
            80_000_000,
            null,
          ],
        ];
      },
    };

    const localAdapter = LocalFixturePanelDataAdapter.fromRecords({
      dailyBars,
      intradayBars,
    });
    const mysqlAdapter = new MySqlPanelDataAdapter({ executor: mockExecutor });

    const dailyQuery = {
      securityCodes: ['510300.SH', '159915'],
      startDate: new Date(d1Ms),
      endDate: new Date(d2Ms),
      features: [
        {
          kind: 'ema' as const,
          alias: 'ema2',
          sourceCol: 'close' as const,
          period: 2,
        },
      ],
      tradableMask: { minListedTradingDays: 1, avgAmountWindow: 1 },
    };

    const localFrame = await localAdapter.loadDailyPanel(dailyQuery);
    const mysqlFrame = await mysqlAdapter.loadDailyPanel(dailyQuery);

    expect(localFrame.columns).toEqual(mysqlFrame.columns);
    expect(localFrame.securityCodes).toEqual(['510300.SH', '159915']);
    expect(localFrame.toColumns()).toEqual(mysqlFrame.toColumns());
    expect(localFrame.toTypedColumns()).toEqual(mysqlFrame.toTypedColumns());

    const intradayQuery = {
      holdings: [
        {
          securityCode: '510300.SH',
          startAt: new Date(m1Ms),
          endAt: new Date(m2Ms),
        },
      ],
    };
    const localIntraday = await localAdapter.loadIntradayBars(intradayQuery);
    const mysqlIntraday = await mysqlAdapter.loadIntradayBars(intradayQuery);
    expect(localIntraday.get('510300.SH')).toEqual(
      mysqlIntraday.get('510300.SH'),
    );
  });

  it('loads from JSON and Parquet fixture directories, preserves adjFactor, and supports Parquet cache + policy', async () => {
    const jsonDir = path.join(tmpDir, 'json-fixture');
    const parquetDir = path.join(tmpDir, 'parquet-fixture');
    const cacheDir = path.join(tmpDir, 'cache');
    fs.mkdirSync(jsonDir, { recursive: true });
    fs.mkdirSync(parquetDir, { recursive: true });

    const d1Ms = Date.UTC(2024, 0, 1, 16, 0, 0);
    const d2Ms = Date.UTC(2024, 0, 19, 16, 0, 0);

    const dailyRecords = [
      {
        securityCode: '510300',
        timestampMs: d1Ms,
        source: 'vendor_a',
        open: 3.5,
        high: 3.6,
        low: 3.4,
        close: 3.55,
        volume: 1000,
        amount: 60_000_000,
        adjFactor: 1.25,
        isSuspended: false,
      },
      {
        securityCode: '510300',
        timestampMs: d2Ms,
        source: 'qmt',
        open: 3.6,
        high: 3.7,
        low: 3.5,
        close: 3.65,
        volume: 1200,
        amount: 70_000_000,
        adjFactor: 1.25,
        isSuspended: false,
      },
    ];
    const intradayRecords = [
      {
        securityCode: '510300',
        source: 'vendor_a',
        period: 5,
        timestampMs: d1Ms,
        open: '3.5000',
        high: '3.5100',
        low: '3.4900',
        close: '3.5050',
        volume: '500.00000000',
        amount: '1752.50000000',
      },
    ];

    fs.writeFileSync(
      path.join(jsonDir, 'daily.json'),
      JSON.stringify(dailyRecords),
    );
    fs.writeFileSync(
      path.join(jsonDir, 'intraday_5m.json'),
      JSON.stringify(intradayRecords),
    );

    pl.DataFrame(dailyRecords).writeParquet(
      path.join(parquetDir, 'daily.parquet'),
    );
    pl.DataFrame(intradayRecords).writeParquet(
      path.join(parquetDir, 'intraday_5m.parquet'),
    );

    const cache = new PanelFeatureCache(cacheDir);
    const jsonAdapter = LocalFixturePanelDataAdapter.fromDirectory(jsonDir, {
      cache,
    });
    const parquetAdapter = LocalFixturePanelDataAdapter.fromDirectory(
      parquetDir,
      { cache },
    );

    const policy: SplicePolicy = {
      version: 'v1',
      defaults: {
        '1440': [
          { source: DataSource.VENDOR_A, before: '2024-01-15' },
          { source: DataSource.QMT, from: '2024-01-15' },
        ],
        '5': [{ source: DataSource.VENDOR_A }],
      },
    };

    const query = {
      securityCodes: ['510300.SH'],
      startDate: new Date(d1Ms),
      endDate: new Date(d2Ms),
      sourceSelection: { kind: 'policy' as const, policy },
      tradableMask: { minListedTradingDays: 1, avgAmountWindow: 1 },
      cache: { enabled: true },
    };

    const miss = await jsonAdapter.loadDailyPanel(query);
    expect(miss.cacheHit).toBe(false);
    expect(miss.toColumns().adjFactor).toEqual([1.25, 1.25]);

    const hit = await jsonAdapter.loadDailyPanel(query);
    expect(hit.cacheHit).toBe(true);
    expect(hit.toColumns()).toEqual(miss.toColumns());
    const hitTyped = hit.toTypedColumns();
    const missTyped = miss.toTypedColumns();
    expect(hitTyped.rowCount).toBe(missTyped.rowCount);
    expect(hitTyped.securityCodes).toEqual(missTyped.securityCodes);
    expect(Array.from(hitTyped.timestampMs)).toEqual(
      Array.from(missTyped.timestampMs),
    );
    expect(Array.from(hitTyped.open)).toEqual(Array.from(missTyped.open));
    expect(Array.from(hitTyped.close)).toEqual(Array.from(missTyped.close));
    expect(Array.from(hitTyped.adjFactor!)).toEqual(
      Array.from(missTyped.adjFactor!),
    );
    expect(Array.from(hitTyped.tradableMask)).toEqual(
      Array.from(missTyped.tradableMask),
    );
    expect(Array.from(hitTyped.securityRunStarts)).toEqual(
      Array.from(missTyped.securityRunStarts),
    );
    expect(Array.from(hitTyped.securityRunLengths)).toEqual(
      Array.from(missTyped.securityRunLengths),
    );
    expect(Array.from(hitTyped.extra.avgAmount20)).toEqual(
      Array.from(missTyped.extra.avgAmount20),
    );

    const pqFrame = await parquetAdapter.loadDailyPanel({
      ...query,
      cache: { enabled: false },
    });
    expect(pqFrame.rowCount).toBe(2);

    const pqIntraday = await parquetAdapter.loadIntradayBars({
      holdings: [
        {
          securityCode: '510300.SH',
          startAt: new Date(d1Ms),
          endAt: new Date(d2Ms),
        },
      ],
      sourceSelection: { kind: 'policy', policy },
    });
    expect(pqIntraday.get('510300.SH')).toHaveLength(1);

    // Rejects conflicting aliases & missing directory
    await expect(
      jsonAdapter.loadDailyPanel({
        ...query,
        securityCodes: ['510300.SH', '510300'],
      }),
    ).rejects.toThrow(TypeError);

    expect(() =>
      LocalFixturePanelDataAdapter.fromDirectory(path.join(tmpDir, 'missing')),
    ).toThrow(/missing daily\.parquet or daily\.json/i);
  });
});
