import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import pl from 'nodejs-polars';
import {
  computePanelCacheKey,
  PanelFeatureCache,
  type PanelCacheKeyInput,
} from './panel-feature-cache';
import {
  buildPanelDataFrame,
  computeTradableMask,
  type PanelRawColumnarData,
} from './panel-feature.engine';

function sampleRaw(): PanelRawColumnarData {
  return {
    rowCount: 2,
    securityCodes: ['510300.SH', '159915.SZ'],
    timestampMs: BigInt64Array.from([
      BigInt(Date.UTC(2024, 0, 2, 0, 0, 0)),
      BigInt(Date.UTC(2024, 0, 2, 0, 0, 0)),
    ]),
    securityCode: ['510300.SH', '159915.SZ'],
    secIdx: Int32Array.from([0, 1]),
    open: Float64Array.from([3.5, 2.1]),
    high: Float64Array.from([3.6, 2.2]),
    low: Float64Array.from([3.4, 2.0]),
    close: Float64Array.from([3.55, 2.15]),
    volume: Float64Array.from([1_000_000, 800_000]),
    amount: Float64Array.from([100_000_000, 80_000_000]),
    adjFactor: Float64Array.from([1.0, 1.0]),
    isSuspended: Uint8Array.from([0, 0]),
  };
}

function baseKeyInput(): PanelCacheKeyInput {
  return {
    adapterKind: 'mysql',
    securityCodes: ['510300.SH', '159915.SZ'],
    period: 1440,
    startMs: Date.UTC(2024, 0, 1),
    endMs: Date.UTC(2024, 0, 31),
    sourceSelection: { kind: 'priority', sources: ['qmt', 'vendor_a', 'tdx'] },
    features: [{ kind: 'ema', alias: 'ema12', sourceCol: 'close', period: 12 }],
    tradableMask: {
      minAvgAmount: 50_000_000,
      trackGroupBySecurity: new Map([['510300.SH', 'BROAD']]),
    },
    securityMetaByCode: new Map([
      [
        '510300.SH',
        {
          listDate: '2012-05-28',
          trackGroup: 'BROAD',
          assetClass: 'BROAD_ETF',
          themeGroup: 'BROAD_INDEX',
        },
      ],
    ]),
    dataWatermark: '2:1704153600000:1704153600000:1704153600000',
  };
}

describe('panel-feature-cache', () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'mist-panel-cache-'));
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('computePanelCacheKey', () => {
    it('is deterministic and insensitive to securityCodes input order', () => {
      const k1 = computePanelCacheKey(baseKeyInput());
      const k2 = computePanelCacheKey({
        ...baseKeyInput(),
        securityCodes: ['159915.SZ', '510300.SH'],
      });
      expect(k1).toHaveLength(32);
      expect(k1).toBe(k2);
    });

    it('invalidates across every dimension (adapterKind, period, bounds, features, mask, tracks, meta, watermark)', () => {
      const base = computePanelCacheKey(baseKeyInput());
      expect(
        computePanelCacheKey({
          ...baseKeyInput(),
          adapterKind: 'local_fixture',
        }),
      ).not.toBe(base);
      expect(computePanelCacheKey({ ...baseKeyInput(), period: 5 })).not.toBe(
        base,
      );
      expect(
        computePanelCacheKey({
          ...baseKeyInput(),
          endMs: Date.UTC(2024, 1, 1),
        }),
      ).not.toBe(base);
      expect(
        computePanelCacheKey({
          ...baseKeyInput(),
          sourceSelection: { kind: 'provider', source: 'qmt' },
        }),
      ).not.toBe(base);
      expect(
        computePanelCacheKey({
          ...baseKeyInput(),
          features: [
            { kind: 'ema', alias: 'ema20', sourceCol: 'close', period: 20 },
          ],
        }),
      ).not.toBe(base);
      expect(
        computePanelCacheKey({
          ...baseKeyInput(),
          tradableMask: {
            minAvgAmount: 80_000_000,
            trackGroupBySecurity: new Map([['510300.SH', 'BROAD']]),
          },
        }),
      ).not.toBe(base);
      expect(
        computePanelCacheKey({
          ...baseKeyInput(),
          tradableMask: {
            minAvgAmount: 50_000_000,
            trackGroupBySecurity: new Map([['510300.SH', 'CORE']]),
          },
        }),
      ).not.toBe(base);
      expect(
        computePanelCacheKey({
          ...baseKeyInput(),
          securityMetaByCode: undefined,
          tradableMask: undefined,
        }),
      ).not.toBe(base);
      expect(
        computePanelCacheKey({
          ...baseKeyInput(),
          dataWatermark: '3:1704153600000:1704240000000:1704240000000',
        }),
      ).not.toBe(base);
      expect(
        computePanelCacheKey({
          ...baseKeyInput(),
          securityMetaByCode: new Map([
            [
              '510300.SH',
              {
                listDate: '2012-05-28',
                trackGroup: 'BROAD',
                assetClass: 'SECTOR_ETF',
                themeGroup: 'BROAD_INDEX',
              },
            ],
          ]),
        }),
      ).not.toBe(base);
      expect(
        computePanelCacheKey({
          ...baseKeyInput(),
          securityMetaByCode: new Map([
            [
              '510300.SH',
              {
                listDate: '2012-05-28',
                trackGroup: 'BROAD',
                assetClass: 'BROAD_ETF',
                themeGroup: 'SEMI_TECH',
              },
            ],
          ]),
        }),
      ).not.toBe(base);

      const withAllowedA = computePanelCacheKey({
        ...baseKeyInput(),
        tradableMask: {
          ...baseKeyInput().tradableMask,
          allowedAssetClasses: ['BROAD_ETF', 'SECTOR_ETF'],
        },
      });
      const withAllowedReordered = computePanelCacheKey({
        ...baseKeyInput(),
        tradableMask: {
          ...baseKeyInput().tradableMask,
          allowedAssetClasses: ['SECTOR_ETF', 'BROAD_ETF'],
        },
      });
      expect(withAllowedA).not.toBe(base);
      expect(withAllowedA).toBe(withAllowedReordered);
    });
  });

  describe('PanelFeatureCache', () => {
    it('writes atomically, hits on matching watermark, and supports clear() + rebuild', () => {
      const cache = new PanelFeatureCache(tmpDir);
      const key = computePanelCacheKey(baseKeyInput());
      const watermark = baseKeyInput().dataWatermark;
      const df = computeTradableMask(buildPanelDataFrame(sampleRaw()), {
        minListedTradingDays: 1,
        avgAmountWindow: 1,
      });

      expect(cache.get(key, watermark)).toBeNull();

      cache.set({
        cacheKey: key,
        dataWatermark: watermark,
        securityCodes: ['510300.SH', '159915.SZ'],
        dataFrame: df,
      });

      const entriesAfterSet = fs.readdirSync(tmpDir);
      expect(entriesAfterSet.some((name) => name.includes('.tmp.'))).toBe(
        false,
      );
      expect(entriesAfterSet).toContain(`${key}.parquet`);
      expect(entriesAfterSet).toContain(`${key}.meta.json`);

      const hit = cache.get(key, watermark);
      expect(hit).not.toBeNull();
      expect(hit?.securityCodes).toEqual(['510300.SH', '159915.SZ']);
      expect(hit?.dataFrame.height).toBe(2);
      expect(hit?.dataFrame.getColumn('securityCode').toArray()).toEqual([
        '510300.SH',
        '159915.SZ',
      ]);

      // Watermark mismatch removes stale pair and returns null
      expect(cache.get(key, 'changed-watermark')).toBeNull();
      expect(fs.existsSync(path.join(tmpDir, `${key}.parquet`))).toBe(false);

      // Re-populate and test clear()
      cache.set({
        cacheKey: key,
        dataWatermark: watermark,
        securityCodes: ['510300.SH', '159915.SZ'],
        dataFrame: df,
      });
      cache.clear();
      expect(fs.existsSync(tmpDir)).toBe(false);
      expect(cache.get(key, watermark)).toBeNull();
    });

    it('self-heals when parquet or meta files are corrupted or orphaned', () => {
      const subDir = path.join(tmpDir, 'custom-dir');
      const cache = new PanelFeatureCache();
      const key = computePanelCacheKey(baseKeyInput());
      const watermark = baseKeyInput().dataWatermark;
      const df = computeTradableMask(buildPanelDataFrame(sampleRaw()));

      cache.set({
        cacheKey: key,
        dataWatermark: watermark,
        securityCodes: ['510300.SH', '159915.SZ'],
        dataFrame: df,
        cacheDir: subDir,
      });

      // 1. Corrupt parquet file
      const parquetPath = path.join(subDir, `${key}.parquet`);
      const metaPath = path.join(subDir, `${key}.meta.json`);
      fs.writeFileSync(parquetPath, 'not-a-parquet-file');
      expect(cache.get(key, watermark, subDir)).toBeNull();
      expect(fs.existsSync(parquetPath)).toBe(false);
      expect(fs.existsSync(metaPath)).toBe(false);

      // 2. Orphan meta without parquet
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(metaPath, '{}');
      expect(cache.get(key, watermark, subDir)).toBeNull();
      expect(fs.existsSync(metaPath)).toBe(false);

      // 3. Orphan parquet without meta
      pl.DataFrame({ a: [1] }).writeParquet(parquetPath);
      expect(cache.get(key, watermark, subDir)).toBeNull();
      expect(fs.existsSync(parquetPath)).toBe(false);

      // 4. Row count mismatch in meta
      cache.set({
        cacheKey: key,
        dataWatermark: watermark,
        securityCodes: ['510300.SH', '159915.SZ'],
        dataFrame: df,
        cacheDir: subDir,
      });
      const parsed = JSON.parse(fs.readFileSync(metaPath, 'utf8')) as Record<
        string,
        unknown
      >;
      parsed.rowCount = 999;
      fs.writeFileSync(metaPath, JSON.stringify(parsed));
      expect(cache.get(key, watermark, subDir)).toBeNull();
      expect(fs.existsSync(parquetPath)).toBe(false);
    });
  });
});
