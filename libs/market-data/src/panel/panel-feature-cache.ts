import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import pl from 'nodejs-polars';
import { PANEL_CACHE_DEFAULTS } from './panel.constants';
import type {
  PanelFeatureSpec,
  PanelSecurityMetadata,
  PanelSourceSelection,
  TradableMaskOptions,
} from './panel-data.port';

export type PanelAdapterKind =
  | typeof PANEL_CACHE_DEFAULTS.ADAPTER_MYSQL
  | typeof PANEL_CACHE_DEFAULTS.ADAPTER_LOCAL_FIXTURE;

export interface PanelCacheKeyInput {
  readonly adapterKind: PanelAdapterKind;
  readonly securityCodes: readonly string[];
  readonly period: number;
  readonly startMs: number;
  readonly endMs: number;
  readonly sourceSelection: PanelSourceSelection;
  readonly features: readonly PanelFeatureSpec[];
  readonly tradableMask?: TradableMaskOptions;
  readonly securityMetaByCode?: ReadonlyMap<string, PanelSecurityMetadata>;
  readonly dataWatermark: string;
}

export interface PanelCacheHit {
  readonly dataFrame: pl.DataFrame;
  readonly securityCodes: readonly string[];
}

interface PanelCacheMetaRecord {
  readonly schemaVersion: string;
  readonly cacheKey: string;
  readonly dataWatermark: string;
  readonly securityCodes: readonly string[];
  readonly rowCount: number;
  readonly createdAt: string;
}

function normalizeTrackMap(
  map: ReadonlyMap<string, string> | undefined,
): Array<readonly [string, string]> {
  if (!map) {
    return [];
  }
  return [...map.entries()].sort((a, b) => a[0].localeCompare(b[0]));
}

function normalizeSecurityMeta(
  map: ReadonlyMap<string, PanelSecurityMetadata> | undefined,
): Array<
  readonly [
    string,
    {
      listDate: string | null;
      trackGroup: string | null;
      assetClass: string | null;
      themeGroup: string | null;
    },
  ]
> {
  if (!map) {
    return [];
  }
  return [...map.entries()]
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([code, meta]) => [
      code,
      {
        listDate: meta.listDate ?? null,
        trackGroup: meta.trackGroup ?? null,
        assetClass: meta.assetClass ?? null,
        themeGroup: meta.themeGroup ?? null,
      },
    ]);
}

function normalizeTradableMask(
  options: TradableMaskOptions | undefined,
): Record<string, unknown> | null {
  if (!options) {
    return null;
  }
  return {
    minListedTradingDays: options.minListedTradingDays ?? null,
    avgAmountWindow: options.avgAmountWindow ?? null,
    minAvgAmount: options.minAvgAmount ?? null,
    requirePositiveTurnover: options.requirePositiveTurnover ?? null,
    maxSecuritiesPerTrack: options.maxSecuritiesPerTrack ?? null,
    trackGroupBySecurity: normalizeTrackMap(options.trackGroupBySecurity),
    allowedAssetClasses: options.allowedAssetClasses
      ? [...options.allowedAssetClasses].sort((a, b) => a.localeCompare(b))
      : null,
  };
}

/**
 * Computes a deterministic 32-char SHA-256 cache key across all 10 invalidation dimensions.
 */
export function computePanelCacheKey(input: PanelCacheKeyInput): string {
  const canonicalPayload = {
    schemaVersion: PANEL_CACHE_DEFAULTS.SCHEMA_VERSION,
    adapterKind: input.adapterKind,
    securityCodes: [...input.securityCodes].sort((a, b) => a.localeCompare(b)),
    period: input.period,
    startMs: input.startMs,
    endMs: input.endMs,
    sourceSelection: input.sourceSelection,
    features: input.features,
    tradableMask: normalizeTradableMask(input.tradableMask),
    securityMetaDigest: normalizeSecurityMeta(input.securityMetaByCode),
    dataWatermark: input.dataWatermark,
  };

  return createHash(PANEL_CACHE_DEFAULTS.HASH_ALGORITHM)
    .update(JSON.stringify(canonicalPayload))
    .digest(PANEL_CACHE_DEFAULTS.HEX_ENCODING)
    .slice(0, PANEL_CACHE_DEFAULTS.HASH_HEX_LENGTH);
}

function removeFileIfExists(filePath: string): void {
  try {
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  } catch {
    // Ignore cleanup errors during self-healing
  }
}

export class PanelFeatureCache {
  private readonly defaultCacheDir: string;

  constructor(defaultCacheDir?: string) {
    this.defaultCacheDir = defaultCacheDir
      ? path.resolve(defaultCacheDir)
      : path.resolve(process.cwd(), PANEL_CACHE_DEFAULTS.RELATIVE_DIR);
  }

  resolveCacheDir(overrideDir?: string): string {
    return overrideDir ? path.resolve(overrideDir) : this.defaultCacheDir;
  }

  get(
    expectedKey: string,
    expectedWatermark: string,
    overrideDir?: string,
  ): PanelCacheHit | null {
    const dir = this.resolveCacheDir(overrideDir);
    const parquetPath = path.join(
      dir,
      `${expectedKey}${PANEL_CACHE_DEFAULTS.PARQUET_EXT}`,
    );
    const metaPath = path.join(
      dir,
      `${expectedKey}${PANEL_CACHE_DEFAULTS.META_EXT}`,
    );

    if (!fs.existsSync(parquetPath) || !fs.existsSync(metaPath)) {
      if (fs.existsSync(parquetPath)) removeFileIfExists(parquetPath);
      if (fs.existsSync(metaPath)) removeFileIfExists(metaPath);
      return null;
    }

    try {
      const metaRaw = fs.readFileSync(
        metaPath,
        PANEL_CACHE_DEFAULTS.UTF8_ENCODING,
      );
      const meta = JSON.parse(metaRaw) as Partial<PanelCacheMetaRecord>;
      if (
        meta.schemaVersion !== PANEL_CACHE_DEFAULTS.SCHEMA_VERSION ||
        meta.cacheKey !== expectedKey ||
        meta.dataWatermark !== expectedWatermark ||
        !Array.isArray(meta.securityCodes) ||
        typeof meta.rowCount !== 'number'
      ) {
        removeFileIfExists(parquetPath);
        removeFileIfExists(metaPath);
        return null;
      }

      const dataFrame = pl.readParquet(parquetPath);
      if (dataFrame.height !== meta.rowCount) {
        removeFileIfExists(parquetPath);
        removeFileIfExists(metaPath);
        return null;
      }

      return {
        dataFrame,
        securityCodes: [...meta.securityCodes],
      };
    } catch {
      removeFileIfExists(parquetPath);
      removeFileIfExists(metaPath);
      return null;
    }
  }

  set(params: {
    readonly cacheKey: string;
    readonly dataWatermark: string;
    readonly securityCodes: readonly string[];
    readonly dataFrame: pl.DataFrame;
    readonly cacheDir?: string;
  }): void {
    const dir = this.resolveCacheDir(params.cacheDir);
    fs.mkdirSync(dir, { recursive: true });

    const parquetPath = path.join(
      dir,
      `${params.cacheKey}${PANEL_CACHE_DEFAULTS.PARQUET_EXT}`,
    );
    const metaPath = path.join(
      dir,
      `${params.cacheKey}${PANEL_CACHE_DEFAULTS.META_EXT}`,
    );
    const nonce = Math.random()
      .toString(PANEL_CACHE_DEFAULTS.NONCE_RADIX)
      .slice(PANEL_CACHE_DEFAULTS.NONCE_SLICE_START);
    const tmpParquet = `${parquetPath}${PANEL_CACHE_DEFAULTS.TMP_INFIX}${process.pid}.${nonce}`;
    const tmpMeta = `${metaPath}${PANEL_CACHE_DEFAULTS.TMP_INFIX}${process.pid}.${nonce}`;

    const metaRecord: PanelCacheMetaRecord = {
      schemaVersion: PANEL_CACHE_DEFAULTS.SCHEMA_VERSION,
      cacheKey: params.cacheKey,
      dataWatermark: params.dataWatermark,
      securityCodes: [...params.securityCodes],
      rowCount: params.dataFrame.height,
      createdAt: new Date().toISOString(),
    };

    try {
      params.dataFrame.writeParquet(tmpParquet);
      fs.renameSync(tmpParquet, parquetPath);
      fs.writeFileSync(
        tmpMeta,
        JSON.stringify(metaRecord),
        PANEL_CACHE_DEFAULTS.UTF8_ENCODING,
      );
      fs.renameSync(tmpMeta, metaPath);
    } catch (error) {
      removeFileIfExists(tmpParquet);
      removeFileIfExists(tmpMeta);
      throw error;
    }
  }

  clear(overrideDir?: string): void {
    const dir = this.resolveCacheDir(overrideDir);
    if (fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
}
