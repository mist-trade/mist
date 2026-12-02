# Design: Stage 1 ETF Static Metadata Table, SSE 530/551 Coverage & Panel Polars Operator Parity (SI-01 & SI-02)

## Context

See [proposal.md](./proposal.md) for motivation and scope. Stage 0 (`S0-01 ~ S0-11`) established 4-decimal `k` price storage, `etf_daily.parquet` front-ratio ingestion, `StrategyBar.isSuspended` propagation, and the `@app/market-data/panel` Polars foundation. This design freezes the single deterministic implementation blueprint for **SI-01** and **SI-02** inside `mist/` while leaving frozen `mist-alpha-private/` completely untouched.

Repository invariants that constrain this design:
- **Forward-only MySQL migrations**: `deploy/database/migrations/` currently ends at `040_expand_k_price_decimal4.sql`; migrations `001`–`015` have SHA-256 locks in `apps/mist/src/database-schema-safety.spec.ts`, and `securities.id` is signed `int NOT NULL AUTO_INCREMENT` (`001_init_core_tables.sql`).
- **Unified TypeORM entity graph**: `libs/shared-data/src/entity-graph.ts` (`MIST_ENTITIES`) is spread by `apps/mist`, `apps/signal`, `apps/backtest`, `apps/notification`, and `realtime-subscription-hil`, and validated without a database by `entity-graph.spec.ts`.
- **Subpath and Polars confinement guards**:
  - `libs/market-data/src/index.ts` MUST NOT import `./panel`, `mysql2`, `nodejs-polars`, nor `node:fs` (`panel-boundary.guard.spec.ts`).
  - Runtime files under `libs/market-data/src/panel/` MUST NOT import `@nestjs`, `typeorm`, nor `apps/` (`panel-boundary.guard.spec.ts`).
  - `nodejs-polars` imports in `apps/` and `libs/` are confined strictly to `libs/indicators/src/` and `libs/market-data/src/panel/` (`indicators-boundary.guard.spec.ts`); `tools/` CLI scripts remain outside the `apps`/`libs` scan.
- **AST magic-literal zero-regression gate**: `tools/audit/scan-magic-literals.mjs --check` (`pnpm run check:magic`) scans `apps/`, `libs/`, and `tools/` (exempting `*.spec.ts`, `*.constants.ts`, `*.entity.ts`, and `migrations/`). Every non-whitelisted number (outside `-1, 0, 1, 2, 100`) and every business string in comparisons, function arguments, property assignments, and switch cases MUST reside in `*.constants.ts` and top-level `UPPER_SNAKE_CASE` constants.
- **Real `etf_basic_data.parquet` facts** (3,014 rows × 14 columns): `csname`, `extname`, `index_code`, `index_name`, and `list_status` are 100% NULL; `exchange` is constant `'E'`; `list_date` and `setup_date` use `'YYYY-MM-DD 00:00:00'` with `'NaT'` for unlisted funds; 1,826 rows match `ETF_DAILY_TS_CODE_PATTERN` (1,793 listed and 100% present in `etf_daily.parquet`, 33 unlisted with `list_date = 'NaT'`, including 14 `530xxx.SH` equity ETFs and 12 `551xxx.SH` bond ETFs).

## Goals / Non-Goals

**Goals:**
- Deliver migration `041_create_etf_metadata.sql`, `EtfAssetClass`, and `EtfMetadata` aligned with every TypeORM and schema-safety guard.
- Align `ETF_SECURITY_PATTERN` with `ETF_DAILY_TS_CODE_PATTERN` to cover `53\d` and `55\d` (`530xxx.SH`, `551xxx.SH`).
- Deliver pure `etf_basic` cleaning/classification (`libs/market-data/src/vendor-import/etf-basic-import.ts`) plus idempotent CLI (`tools/market-data-import/etf-basic-import.ts`), and repair `etf-daily-import.ts` `readEtfBasicNameMap` to read `cname`.
- Auto-hydrate `listDate`, `trackGroup`, `assetClass`, and `themeGroup` in `MySqlPanelDataAdapter.loadDailyPanel` via a single `LEFT JOIN etf_metadata` query, wire `PanelAssetClass` and `TradableMaskOptions.allowedAssetClasses`, and upgrade `PanelFeatureCache` to `v2`.
- Close every SI-02 Polars operator gap (`ema.minPeriods`, dual-mode Wilder `atr` with `initMode: 'ewm' | 'wilder_sma'`, `rolling_std.ddof` with fail-closed partial-window guard, `down_bar_max_volume`, `clv`, `shift`), enforce deterministic Stage 1 / Stage 2 / Stage 3 dependency validation, and verify `< 1e-8` parity plus `< 500ms` 360k-row runtime.

**Non-Goals:**
- Zero changes in `mist-alpha-private/`.
- Zero modifications to existing migrations `001`–`040` and `securities` DDL.
- Excluding `158xxx.SZ` and `581xxx.SH` from `ETF_DAILY_TS_CODE_PATTERN` in this change to preserve frozen S0-08 unit contracts.
- Deferring `EtfSentinelSnapshot` (`SI-07`) and `libs/portfolio-engine` (`Stage 2`) to subsequent changes.

## Decisions

### Decision 1: Independent 1:1 Table `etf_metadata` via Migration `041`

Create an independent 1:1 association table `etf_metadata` linked to `securities(id)` instead of altering `securities`. This prevents DDL table locks on `securities`, avoids NULL columns for stocks and indices, matches `KQuality` / `RealtimeSubscriptionAssignment` conventions, and uses `varchar(128) NULL` on both `tracking_index_code` and `tracking_index_name` so long derived `NAME:<index_name>` keys never overflow.

Exact DDL in `deploy/database/migrations/041_create_etf_metadata.sql`:

```sql
SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `etf_metadata` (
  `id` int NOT NULL AUTO_INCREMENT,
  `security_id` int NOT NULL COMMENT '关联 securities.id（1:1 唯一）',
  `ts_code` varchar(20) NOT NULL COMMENT '带交易所后缀代码，如 512880.SH / 159915.SZ',
  `csname` varchar(64) NULL COMMENT '场内简称（若上游提供）',
  `cname` varchar(128) NOT NULL COMMENT '基金中文全称',
  `etf_type` varchar(32) NOT NULL COMMENT '上游原始分类（股票型/债券型/货币型/其他等）',
  `asset_class` enum('SECTOR_ETF','BROAD_ETF','BOND_ETF','MONEY_ETF','COMMODITY_ETF','CROSS_BORDER_ETF','OTHER_ETF') NOT NULL COMMENT '归一化资产大类',
  `tracking_index_code` varchar(128) NULL COMMENT '底层跟踪指数代码（上游缺失时按规范化指数名生成 NAME:<index_name>）',
  `tracking_index_name` varchar(128) NULL COMMENT '底层跟踪指数名称',
  `theme_group` varchar(64) NULL COMMENT '申万一级/主题大类分组',
  `setup_date` date NULL COMMENT '成立日期（YYYY-MM-DD）',
  `list_date` date NULL COMMENT '上市日期（YYYY-MM-DD，供 TradableMask 过滤未上市标的）',
  `list_status` varchar(16) NULL COMMENT '上市状态（L/D/P，可空）',
  `exchange` varchar(16) NOT NULL COMMENT '交易所代码（SH/SZ，按 ts_code 后缀归一化）',
  `mgr_name` varchar(128) NULL COMMENT '基金管理人',
  `custod_name` varchar(128) NULL COMMENT '基金托管人',
  `mgt_fee` decimal(8,4) NULL COMMENT '年管理费率（%）',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_etf_metadata_security_id` (`security_id`),
  UNIQUE KEY `uq_etf_metadata_ts_code` (`ts_code`),
  KEY `idx_etf_metadata_asset_class` (`asset_class`),
  KEY `idx_etf_metadata_tracking_index` (`tracking_index_code`),
  KEY `idx_etf_metadata_theme_group` (`theme_group`),
  KEY `idx_etf_metadata_list_date` (`list_date`),
  CONSTRAINT `fk_etf_metadata_security`
    FOREIGN KEY (`security_id`) REFERENCES `securities` (`id`)
    ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
```

Entity and enum contract:
- `libs/shared-data/src/enums/etf-asset-class.enum.ts`: exports `enum EtfAssetClass` with the exact 7 string values (`SECTOR_ETF`, `BROAD_ETF`, `BOND_ETF`, `MONEY_ETF`, `COMMODITY_ETF`, `CROSS_BORDER_ETF`, `OTHER_ETF`), re-exported from `libs/shared-data/src/index.ts`.
- `libs/shared-data/src/entities/etf-metadata.entity.ts`: exports `@Entity({ name: 'etf_metadata' }) export class EtfMetadata` with unidirectional `@OneToOne(() => Security, { onDelete: 'CASCADE', onUpdate: 'RESTRICT' })` + `@JoinColumn({ name: 'security_id', referencedColumnName: 'id', foreignKeyConstraintName: 'fk_etf_metadata_security' })` (leaving `security.entity.ts` unchanged so isolated tests never hit missing inverse metadata), all 6 named `@Index(...)` decorators matching DDL, `trackingIndexCode` mapped to `varchar(128) NULL`, all nullable properties explicitly defaulted to `null`, `mgtFee` typed `string | null = null` (`decimal(8,4)`), and `@CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 6 })` / `@UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 6 })`.
- Registered in `libs/shared-data/src/entities/index.ts` and `libs/shared-data/src/entity-graph.ts` (`MIST_ENTITIES`).

### Decision 2: `PanelAssetClass` Template-Literal Type Bridge (Zero Runtime TypeORM Dependency)

In `libs/market-data/src/panel/panel-data.port.ts`, import only the type from `@app/shared-data` and widen to a template-literal union:

```ts
import type { EtfAssetClass } from '@app/shared-data';

export type PanelAssetClass = `${EtfAssetClass}`;

export interface PanelSecurityMetadata {
  readonly listDate?: string; // YYYY-MM-DD (Asia/Shanghai)
  readonly trackGroup?: string;
  readonly assetClass?: PanelAssetClass;
  readonly themeGroup?: string;
}

export interface TradableMaskOptions {
  readonly minListedTradingDays?: number;
  readonly avgAmountWindow?: number;
  readonly minAvgAmount?: number;
  readonly requirePositiveTurnover?: boolean;
  readonly trackGroupBySecurity?: ReadonlyMap<string, string>;
  readonly maxSecuritiesPerTrack?: number;
  readonly allowedAssetClasses?: readonly PanelAssetClass[];
}
```

Rationale:
- Pure `import type` is erased at compile time, keeping `libs/market-data/src/panel/` 100% free of runtime `@app/shared-data` and `typeorm` imports.
- Callers can pass both literal arrays (`allowedAssetClasses: ['SECTOR_ETF']`) and enum members (`allowedAssetClasses: [EtfAssetClass.SECTOR_ETF]`) with zero TypeScript errors under `pnpm run typecheck`.
- Runtime validation of MySQL `etf_metadata.asset_class` strings uses `PANEL_ASSET_CLASSES` and `PANEL_ASSET_CLASS_SET` defined locally in `libs/market-data/src/panel/panel.constants.ts`.

### Decision 3: SSE `530xxx.SH` / `551xxx.SH` Pattern Alignment

Update `libs/market-data/src/price-limit.util.ts` line 9 from `/^(51\d|52\d|56\d|58[89]|159)\d{3}$/` to:

```ts
export const ETF_SECURITY_PATTERN =
  /^(51\d|52\d|53\d|55\d|56\d|58[89]|159)\d{3}$/;
```

This single change propagates identically to `isEtfSecurity`, `calculatePriceLimits` (3-decimal BigInt half-up limits), `KPriceProjector` (4-decimal lossless ETF projection), `open-candle-aggregator.ts` (`toSealed()` 3-decimal scaling), and `libs/strategy/src/trading/fees.ts` (zero sell stamp duty), achieving 100% alignment with `ETF_DAILY_TS_CODE_PATTERN`.

### Decision 4: Pure `etf_basic` Transformation Module & Idempotent CLI

Split domain cleaning from Parquet/MySQL IO strictly along the `etf-daily-import` boundary:

1. **`libs/market-data/src/vendor-import/etf-basic-import.constants.ts`** (exempt from `check:magic`, single source of truth for all rules):
   - `ETF_BASIC_REQUIRED_COLUMNS`: `['ts_code', 'cname', 'etf_type', 'list_date', 'setup_date']`
   - `ETF_BASIC_OPTIONAL_COLUMNS`: `['csname', 'extname', 'index_code', 'index_name', 'list_status', 'exchange', 'mgr_name', 'custod_name', 'mgt_fee']`
   - `ETF_BASIC_NAT_LITERALS`: `ReadonlySet(['', 'NAT', 'NAN', 'NONE', 'NULL'])`
   - `ETF_BASIC_FIELD_LIMITS`: `{ TS_CODE_MAX_LEN: 20, CSNAME_MAX_LEN: 64, CNAME_MAX_LEN: 128, ETF_TYPE_MAX_LEN: 32, TRACKING_INDEX_CODE_MAX_LEN: 128, TRACKING_INDEX_NAME_MAX_LEN: 128, THEME_GROUP_MAX_LEN: 64, LIST_STATUS_MAX_LEN: 16, EXCHANGE_MAX_LEN: 16, MGR_NAME_MAX_LEN: 128, CUSTOD_NAME_MAX_LEN: 128, MGT_FEE_DECIMALS: 4 }`
   - `ETF_TRACKING_INDEX_NAME_PREFIX = 'NAME:'`
   - `ETF_RAW_TYPES`: `{ EQUITY: '股票型', BOND: '债券型', MONEY: '货币型', OTHER: '其他' }`
   - `ETF_THEME_GROUPS`: 18 canonical keys (`SEMI_TECH`, `AI_SOFTWARE`, `COMM_TELECOM`, `ROBOT_AUTO`, `NEW_ENERGY`, `BROKER_FIN`, `PHARMA_HEALTH`, `CONSUMER`, `DEFENSE_AERO`, `CYCLICAL_RESOURCE`, `INFRA_UTILITY`, `DIVIDEND_VALUE`, `BROAD_INDEX`, `CROSS_BORDER`, `FIXED_INCOME`, `MONEY_MARKET`, `COMMODITY`, `OTHER`)
   - `ETF_MANAGER_SHORT_PREFIXES` (ordered longest-first regex/list for stripping manager names from `cname`), `ETF_CNAME_TRAILING_SUFFIX_PATTERN`, `ETF_CROSS_BORDER_PATTERN`, `ETF_BROAD_INDEX_PATTERN`, `ETF_SECTOR_QUALIFIER_PATTERN`, and `ETF_SECTOR_THEME_RULES` (ordered deterministic `[RegExp, EtfThemeGroup]` table).

2. **`libs/market-data/src/vendor-import/etf-basic-import.ts`** (pure TS, zero `nodejs-polars`/`mysql2`/`node:fs`, re-exported from `libs/market-data/src/index.ts`):
   - `normalizeOptionalEtfDate(raw: unknown): string | null`: accepts `Date`, `YYYYMMDD` integer/string, `YYYY-MM-DD`, and `YYYY-MM-DD HH:mm:ss`; maps `null`, `undefined`, and `ETF_BASIC_NAT_LITERALS` (case-insensitive) to `null`; throws `EtfBasicImportError` on invalid calendar dates.
   - `extractTrackingIndexFromCname(cname: string, mgrName: string | null): string | null`: strips manager prefix derived from `mgrName` plus `ETF_MANAGER_SHORT_PREFIXES`, strips trailing `ETF`, `(QDII)`, `-A`, `-C`, `-E`, `(退市)` markers, trims whitespace, and returns the canonical index stem (capped at `128` chars).
   - `classifyEtfAssetClass(etfType: string, cname: string): EtfAssetClass`: deterministic priority chain (`货币型 -> MONEY_ETF`, `债券型 -> BOND_ETF`, `其他 -> COMMODITY_ETF`, `股票型` matching `ETF_CROSS_BORDER_PATTERN -> CROSS_BORDER_ETF`, `股票型` matching `ETF_BROAD_INDEX_PATTERN` without `ETF_SECTOR_QUALIFIER_PATTERN -> BROAD_ETF`, remaining `股票型 -> SECTOR_ETF`, any unseen type -> `OTHER_ETF`).
   - `classifyEtfThemeGroup(assetClass: EtfAssetClass, trackingIndexName: string | null, cname: string): EtfThemeGroup`: fixed mapping for non-sector classes (`BROAD_ETF -> BROAD_INDEX`, `CROSS_BORDER_ETF -> CROSS_BORDER`, `BOND_ETF -> FIXED_INCOME`, `MONEY_ETF -> MONEY_MARKET`, `COMMODITY_ETF -> COMMODITY`, `OTHER_ETF -> OTHER`); for `SECTOR_ETF`, evaluates `ETF_SECTOR_THEME_RULES` in strict order against `${trackingIndexName ?? ''} ${cname}`, defaulting to `OTHER`.
   - `transformEtfBasicRows(rows: readonly EtfBasicRawRow[], securityIdByCode: ReadonlyMap<string, number>): EtfBasicTransformResult`:
     - Classifies every row via `classifyEtfTsCode(row.ts_code)` (`INVALID` -> `skippedInvalidCodeRows`, `NON_ETF` -> `skippedNonEtfRows`).
     - Fails closed with `EtfBasicImportError` on duplicate `canonicalCode` / `tsCode`, missing/empty `cname` / `etf_type`, non-finite/negative `mgt_fee`, and official `index_code` exceeding `128` chars.
     - Derives `exchange` strictly from `tsCode` suffix (`SH` / `SZ`).
     - Resolves `trackingIndexCode` via two deterministic tiers:
       - Tier 1: trimmed uppercase `row.index_code` when non-empty.
       - Tier 2: `${ETF_TRACKING_INDEX_NAME_PREFIX}${trackingIndexName}` truncated to `128` chars when `row.index_code` is empty and `trackingIndexName` is non-empty (counted in `summary.fallbackTrackingIndexRows`).
     - Collects `missingSecurities` (carrying `canonicalCode`, `tsCode`, `displayName = csname ?? cname`) and returns sorted `rows` (empty when `missingSecurities.length > 0`).

3. **`tools/market-data-import/etf-basic-import.ts`** (CLI script registered in `package.json` as `data:etf-basic-import`):
   - Top-level constants: `CLI_FLAG_INPUT`, `CLI_FLAG_OUT_DIR`, `CLI_FLAG_DRY_RUN`, `CLI_FLAG_OFFLINE`, `CLI_FLAG_REGISTER_MISSING`, `DEFAULT_OUT_DIR = '/tmp/mist-etf-basic-import'`, `MANIFEST_FILENAME = 'etf_basic_manifest.json'`, `UPSERT_BATCH_SIZE = 500`, `ENV_MYSQL_*`, `SQL_SET_TIME_ZONE`, `SQL_SELECT_SECURITIES`, `SQL_INSERT_MISSING_SECURITY`, `SQL_INSERT_MISSING_QMT_CONFIG`, `SQL_UPSERT_ETF_METADATA_PREFIX`, `SQL_UPSERT_ETF_METADATA_SUFFIX`, `SQL_COUNT_ETF_METADATA`.
   - Reads `.parquet` via `pl.readParquet` (and `.csv` via `pl.readCSV`), validates `ETF_BASIC_REQUIRED_COLUMNS`, transforms via `transformEtfBasicRows`, writes `etf_basic_manifest.json`.
   - `--dry-run --offline`: validates Parquet with synthetic sequential IDs and zero DB connections.
   - `--dry-run`: checks `securities` in MySQL, reports missing ETFs, executes zero writes.
   - Formal run: requires all missing ETFs registered in `securities` (unless `--register-missing-securities` is passed, which atomically inserts missing `securities` with `name = displayName`, `type = 'STOCK'`, `status = 1` plus `qmt` `security_source_configs`), then executes batched 500-row multi-value `INSERT INTO etf_metadata (...) VALUES ... ON DUPLICATE KEY UPDATE ...` inside a single transaction.

4. **Repair `tools/market-data-import/etf-daily-import.ts`**:
   - Add `ETF_BASIC_CNAME_COL = 'cname'`.
   - Update `readEtfBasicNameMap` (L395–L446) to collect available name column arrays in strict per-row priority order `[csname, cname, name]` and select the first non-empty trimmed string per row.

### Decision 5: Single-SQL `LEFT JOIN etf_metadata` Auto-Hydration in `MySqlPanelDataAdapter`

Extend `libs/market-data/src/panel/panel.constants.ts` (`PANEL_SQL_FRAGMENTS`):
- Keep `SELECT_SECURITIES_PREFIX` (`SELECT \`id\`, \`code\` FROM \`securities\` WHERE \`code\` IN (`) for `loadIntradayBars`.
- Add `SELECT_SECURITIES_WITH_META_PREFIX`:
  ```sql
  SELECT s.`id`, s.`code`, DATE_FORMAT(m.`list_date`, '%Y-%m-%d'), m.`tracking_index_code`, m.`asset_class`, m.`theme_group` FROM `securities` s LEFT JOIN `etf_metadata` m ON m.`security_id` = s.`id` WHERE s.`code` IN (
  ```

In `libs/market-data/src/panel/mysql-panel-data.adapter.ts`:
- `resolveMatchedSecurities(entries, canonicalCodes, includeMetadata: boolean)`:
  - `loadDailyPanel` passes `includeMetadata = true`, executing 1 SQL round trip (hitting `uq_securities_code` and `uq_etf_metadata_security_id` unique indexes).
  - `loadIntradayBars` passes `includeMetadata = false`, keeping intraday SQL unchanged.
  - Row extraction uses destructuring `const [rawId, rawCode, rawListDate, rawTrackGroup, rawAssetClass, rawThemeGroup] = row` (zero magic index literals and safe when unit mocks return 2-column rows).
  - Non-empty `rawAssetClass` is checked against `PANEL_ASSET_CLASS_SET`.
- `mergeSecurityMetadata(matched, callerMeta)`:
  - Builds `Map<string, PanelSecurityMetadata>` keyed by `requestedCode`.
  - For each matched security, merges DB `dbMeta` with `callerMeta?.get(requestedCode)` using strict caller-wins field precedence:
    `listDate = caller.listDate ?? db.listDate`, `trackGroup = caller.trackGroup ?? db.trackGroup`, `assetClass = caller.assetClass ?? db.assetClass`, `themeGroup = caller.themeGroup ?? db.themeGroup`.
  - Passes `resolvedSecurityMetaByCode` into both `computePanelCacheKey` and `materializePanelFrame` so any `etf_metadata` change automatically invalidates cached Parquet files.
- `PanelFeatureCache` (`panel-feature-cache.ts` & `panel.constants.ts`):
  - Bump `PANEL_CACHE_DEFAULTS.SCHEMA_VERSION` from `'v1'` to `'v2'`.
  - Include `assetClass` and `themeGroup` in `normalizeSecurityMeta`, and sorted `allowedAssetClasses` in `normalizeTradableMask`.
- `TradableMask` asset-class filter (`panel-feature.engine.ts`):
  - When `tradableMask.allowedAssetClasses` is `undefined`, apply zero asset-class filtering.
  - When `tradableMask.allowedAssetClasses` is `[]` (empty array), throw `RangeError('tradableMask.allowedAssetClasses must not be empty')` fail-closed.
  - When `tradableMask.allowedAssetClasses` is non-empty, `buildMaskAuxArrays` computes a `Uint8Array` `_assetClassAllowed` (`1` iff `securityMetaByCode?.get(code)?.assetClass` is in the allowed set) and `appendTradableMaskPipeline` attaches `.and(pl.col(PANEL_INTERNAL_COLUMNS.ASSET_CLASS_ALLOWED))` to `baseTradableExpr` before same-track ranking.

### Decision 6: SI-02 Panel Operators, Deterministic 3-Stage DAG Pipeline & Zero-Drift Parity

#### 6.1 Exact `PanelFeatureSpec` Extensions (`panel-data.port.ts`)

```ts
export type PanelAtrInitMode = 'ewm' | 'wilder_sma';

// Updated and added variants in PanelFeatureSpec:
| {
    readonly kind: 'ema';
    readonly alias: string;
    readonly sourceCol: PanelFeatureSourceCol;
    readonly period: number;
    readonly minPeriods?: number; // default 1; pass period for EXPMA warmup null on indices 0..period-2
  }
| {
    readonly kind: 'atr';
    readonly alias: string;
    readonly period: number;
    readonly initMode?: PanelAtrInitMode; // default 'ewm'; 'wilder_sma' matches @app/indicators computeAtrSeries
    readonly minPeriods?: number; // valid only in 'ewm' mode (default 1); 'wilder_sma' rejects explicit minPeriods
  }
| {
    readonly kind: 'rolling_std';
    readonly alias: string;
    readonly sourceCol: string;
    readonly windowSize: number;
    readonly minPeriods?: number;
    readonly ddof?: 0 | 1; // default 1; ddof=0 requires minPeriods omitted or equal to windowSize
  }
| {
    readonly kind: 'down_bar_max_volume';
    readonly alias: string;
    readonly windowSize: number;
    readonly minPeriods?: number; // default windowSize
  }
| {
    readonly kind: 'clv';
    readonly alias: string;
  }
| {
    readonly kind: 'shift';
    readonly alias: string;
    readonly sourceCol: string;
    readonly periods: number; // integer >= 1 (positive lag only; forbids lookahead)
  }
```

New constants in `libs/market-data/src/panel/panel.constants.ts`:
- `PANEL_INTERNAL_COLUMNS`: `ASSET_CLASS_ALLOWED: '_assetClassAllowed'`, `ROW_NUM: '_rowNum'`, `TRUE_RANGE_TALIB: '_trTalib'`, `TR_SMA: '_trSma'`, `TR_SEED: '_trSeed'`, `SHIFTED_DOWN_VOL: '_shiftedDownVol'`.
- `PANEL_MASK_SENTINELS`: `NEUTRAL_CLV: 0.5`, `DEFAULT_EWM_MIN_PERIODS: 1`, `DEFAULT_STD_DDOF: 1`, `POPULATION_STD_DDOF: 0`.
- `PANEL_FEATURE_KINDS`: `DOWN_BAR_MAX_VOLUME: 'down_bar_max_volume'`, `CLV: 'clv'`, `SHIFT: 'shift'`.
- `PANEL_ATR_INIT_MODES`: `Object.freeze({ EWM: 'ewm', WILDER_SMA: 'wilder_sma' } as const)`.
- `PANEL_ASSET_CLASSES` & `PANEL_ASSET_CLASS_SET`.

#### 6.2 Strict Dependency-Layered Stage 1 / Stage 2 / Stage 3 Pipeline (`validateFeatureSpecs` & `appendFeaturePipeline`)

To guarantee Polars NEVER throws `ColumnNotFoundError`, `validateFeatureSpecs` and `appendFeaturePipeline` share an identical three-tier dependency graph over `baseAvailableCols = new Set([...BASE_NUMERIC_COLUMNS, ...existingColumns])`:

| Pipeline Stage | Polars Execution Pass | Exact Member Operators | Allowed `sourceCol` Set | Output Alias Tier |
|---|---|---|---|---|
| **Stage 1** | `withColumns(...stage1Exprs)` | `ema`, `listed_days`, `clv`, `rolling_*` on base column, `shift` on base column, plus deduplicated internal helpers (`_prevClose`, `_rowNum`, `_shiftedClose_<p>`, `_emaAmount_<p>`, `_emaVolume_<p>`, `_shiftedDownVol`) | `baseAvailableCols` | `stage1Aliases` |
| **TR Step** | `withColumns(...trExprs)` | Internal `_tr` (when `'ewm'` ATR requested) and `_trTalib` (when `'wilder_sma'` ATR requested) | `baseAvailableCols ∪ {_prevClose}` | internal only |
| **Stage 2a** | `withColumns(...stage2Exprs)` | `rolling_*` on Stage 1 alias (e.g. `prevClose` → `rolling_max`), `shift` on Stage 1 alias (e.g. `ema10` → `shift`), `return_n`, `atr(initMode='ewm')`, `cyc`, `down_bar_max_volume`, plus deduplicated `_trSma_<p>` | `stage1Aliases` + Stage 1/TR internal cols | `stage2Aliases` |
| **Stage 2b** | `withColumns(...wilderSeedExprs)` | Internal `_trSeed_<p>` (`_rowNum < p + 1 ? null : _rowNum === p + 1 ? _trSma_<p> : _trTalib`) | `{_rowNum, _trSma_<p>, _trTalib}` | internal only |
| **Stage 2c** | `withColumns(...wilderAtrExprs)` | `atr(initMode='wilder_sma')` (`_trSeed_<p>.ewmMean({ alpha: 1 / p, adjust: false, minPeriods: 1 }).over('_secIdx')`) | `{_trSeed_<p>}` | `stage2Aliases` |
| **Stage 3a/3b** | `withColumns(...stage3PrepExprs)` → `withColumns(...stage3FinalExprs)` | `cs_zscore` prep (`_csMean_*`, `_csStd_*`), then `cs_rank` and `cs_zscore` via `.over('timestampMs')` | `baseAvailableCols ∪ stage1Aliases ∪ stage2Aliases` | `stage3Aliases` |

Exact fail-closed rules in `validateFeatureSpecs`:
1. `alias` MUST be non-empty, trimmed, non-reserved, non-`_`-prefixed, and unique (`TypeError`).
2. `ema`: `period >= 1`; optional `minPeriods >= 1` (`RangeError`); `sourceCol ∈ baseAvailableCols` (`TypeError`).
3. `atr`: `period >= 1`; `initMode ∈ {undefined, 'ewm', 'wilder_sma'}` (`TypeError`); when `initMode === 'wilder_sma'` and `minPeriods !== undefined`, throw `RangeError`; when `initMode !== 'wilder_sma'` and `minPeriods !== undefined`, `minPeriods >= 1` (`RangeError`).
4. `rolling_std`: `1 <= minPeriods <= windowSize` (`RangeError`); `ddof ∈ {undefined, 0, 1}` (`RangeError`); **when `ddof === 0` and `minPeriods !== undefined && minPeriods !== windowSize`, throw `RangeError`** (ensuring Bessel rescaling `sqrt((windowSize - 1) / windowSize)` is mathematically exact on full windows).
5. `rolling_*` & `shift`: `sourceCol` MUST belong to `baseAvailableCols ∪ stage1Aliases` (rejecting unknown columns, forward references, Stage 2→Stage 2 chains, and Stage 3→Stage 2 chains with `TypeError`); `shift.periods >= 1` (`RangeError`).
6. `down_bar_max_volume`: `windowSize >= 1`; optional `1 <= minPeriods <= windowSize` (`RangeError`).
7. `cs_rank` & `cs_zscore`: `sourceCol` MUST belong to `baseAvailableCols ∪ stage1Aliases ∪ stage2Aliases` (rejecting unknown columns, forward references, and Stage 3→Stage 3 same-pass chains with `TypeError`).

#### 6.3 Exact Operator Semantics & Numerical Parity Contract

- **`ema` (EXPMA)**: `pl.col(sourceCol).ewmMean({ alpha: 2 / (period + 1), adjust: false, minPeriods: spec.minPeriods ?? 1 }).over('_secIdx')`. With `minPeriods = period`, indices `0..period-2` are strictly `null` and indices `>= period-1` match bar-0 recursion within `< 1e-8`.
- **`atr` (`initMode: 'ewm'`)**: `TR[0] = high[0] - low[0]`, `TR[t] = max(H-L, |H-prevC|, |L-prevC|)`; `ewmMean({ alpha: 1 / period, adjust: false, minPeriods: spec.minPeriods ?? 1 }).over('_secIdx')`. With `minPeriods = period`, indices `0..period-2` are strictly `null` and indices `>= period-1` match manual Wilder EWM within `< 1e-8`.
- **`atr` (`initMode: 'wilder_sma'`)**: `TR[0] = null`, `TR[t] = max(H-L, |H-prevC|, |L-prevC|)` for `t >= 1`; seeds `ATR[period] = mean(TR[1..period])` via rolling mean, recurses with `alpha = 1 / period, adjust = false`. Indices `0..period-1` are strictly `null` (securities with length `<= period` produce all `null`), and indices `>= period` match `@app/indicators` `computeAtrSeries` within `< 1e-8` (empirically `1.78e-15`).
- **`rolling_std`**: `windowSize === 1` emits constant `0.0` (matching `computeRollingStdSeries`); `windowSize >= 2` with `ddof = 1` uses Polars `rollingStd` directly, and with `ddof = 0` multiplies by `Math.sqrt((windowSize - 1) / windowSize)`.
- **`down_bar_max_volume`**: Stage 1 computes `downVol = when(close < open).then(volume).otherwise(0.0)` then `.shift(1).over('_secIdx')`; Stage 2 applies `.rollingMax({ windowSize, minPeriods }).over('_secIdx')`. Indices `0..windowSize-1` (default `minPeriods = windowSize`) are strictly `null`; index `t >= windowSize` covers strictly prior bars `[t - windowSize .. t - 1]` with zero lookahead and zero cross-security bleed.
- **`clv`**: `when(high > low).then((close - low) / (high - low)).otherwise(0.5)`. Flat/limit bars (`high === low`) return `0.5` with zero `NaN` / `Infinity`.
- **`shift`**: `pl.col(sourceCol).shift(periods).over('_secIdx')`; indices `0..periods-1` are strictly `null`.
- **Parity test suite**: new `libs/market-data/src/panel/panel-feature-parity.spec.ts` asserts `< 1e-8` max absolute error across all operators against `@app/indicators` (`computeAtrSeries`, `computeCycSeries`, `computeDualMaSeries`, `computeVolumeSeries`, `computeRollingStdSeries`, `computeBollingerBandsSeries`) and independent JS reference recursions, verifies zero `NaN`/`Infinity` and strict `null` warmup positions, tests bar-`t` mutation invariance for `down_bar_max_volume` anti-lookahead, and enforces `< 500ms` under `PANEL_STRICT_PERF_GATE=true` on 360,000 rows (benchmarked locally at 204–258ms).

## Complete File Manifest

| Action | File Path | Responsibility |
|---|---|---|
| `[NEW]` | `deploy/database/migrations/041_create_etf_metadata.sql` | Create `etf_metadata` 1:1 table (`tracking_index_code varchar(128) NULL`, FK `fk_etf_metadata_security`) |
| `[MODIFY]` | `deploy/database/migrations/README.md` | Document forward-only migration `041` |
| `[NEW]` | `libs/shared-data/src/enums/etf-asset-class.enum.ts` | 7-value `EtfAssetClass` enum |
| `[NEW]` | `libs/shared-data/src/entities/etf-metadata.entity.ts` | Unidirectional `@OneToOne` `EtfMetadata` entity |
| `[NEW]` | `libs/shared-data/src/entities/etf-metadata.entity.spec.ts` | Default-null & metadata coverage test |
| `[MODIFY]` | `libs/shared-data/src/entities/index.ts` | Export `EtfMetadata` |
| `[MODIFY]` | `libs/shared-data/src/index.ts` | Export `EtfAssetClass` |
| `[MODIFY]` | `libs/shared-data/src/entity-graph.ts` | Register `EtfMetadata` in `MIST_ENTITIES` |
| `[MODIFY]` | `libs/shared-data/src/entities/managed-column-naming.spec.ts` | Guard all `EtfMetadata` snake_case physical column names |
| `[MODIFY]` | `libs/shared-data/src/entities/audit-timestamp-metadata.spec.ts` | Guard `EtfMetadata` `created_at` / `updated_at` |
| `[MODIFY]` | `apps/mist/src/database-schema-safety.spec.ts` | Guard migration `041` DDL & `EtfMetadata` alignment |
| `[MODIFY]` | `libs/market-data/src/price-limit.util.ts` | Add `53\d\|55\d` to `ETF_SECURITY_PATTERN` |
| `[MODIFY]` | `libs/market-data/src/price-limit.util.spec.ts` | Cover `530xxx.SH` / `551xxx.SH` recognition & 3-decimal limits |
| `[MODIFY]` | `libs/market-data/src/k-price-projector.spec.ts` | Cover `530060.SH` / `551800.SH` 3–4 decimal lossless projection |
| `[NEW]` | `libs/market-data/src/vendor-import/etf-basic-import.constants.ts` | Constants, patterns, and theme classification rules |
| `[NEW]` | `libs/market-data/src/vendor-import/etf-basic-import.ts` | Pure `etf_basic` cleaning, classification, and validation logic |
| `[NEW]` | `libs/market-data/src/vendor-import/etf-basic-import.spec.ts` | Pure unit tests covering all branches and real-Parquet quirks |
| `[MODIFY]` | `libs/market-data/src/index.ts` | Re-export pure `etf-basic-import` module |
| `[NEW]` | `tools/market-data-import/etf-basic-import.ts` | `--dry-run` / `--offline` / `--register-missing-securities` batched upsert CLI |
| `[MODIFY]` | `tools/market-data-import/etf-daily-import.ts` | Fix `readEtfBasicNameMap` per-row fallback `csname -> cname -> name` |
| `[MODIFY]` | `tools/market-data-import/README.md` | Document `data:etf-basic-import` CLI workflow |
| `[MODIFY]` | `package.json` | Add `data:etf-basic-import` script |
| `[MODIFY]` | `libs/market-data/src/panel/panel-data.port.ts` | `PanelAssetClass`, metadata & `allowedAssetClasses`, SI-02 feature specs |
| `[MODIFY]` | `libs/market-data/src/panel/panel.constants.ts` | New SQL fragment, internal cols, sentinels, feature kinds, `SCHEMA_VERSION: 'v2'` |
| `[MODIFY]` | `libs/market-data/src/panel/index.ts` | Export `PanelAssetClass`, `PanelAtrInitMode`, `PANEL_ATR_INIT_MODES`, `PANEL_ASSET_CLASSES` |
| `[MODIFY]` | `libs/market-data/src/panel/mysql-panel-data.adapter.ts` | Single-SQL `LEFT JOIN etf_metadata` hydration & caller-wins merge |
| `[MODIFY]` | `libs/market-data/src/panel/panel-feature.engine.ts` | `allowedAssetClasses` mask, 3-stage validated pipeline, SI-02 operators |
| `[MODIFY]` | `libs/market-data/src/panel/panel-feature-cache.ts` | Hash `assetClass`, `themeGroup`, and sorted `allowedAssetClasses` |
| `[MODIFY]` | `libs/market-data/src/panel/mysql-panel-data.adapter.spec.ts` | Test `LEFT JOIN etf_metadata`, caller overrides, and cache invalidation |
| `[MODIFY]` | `libs/market-data/src/panel/panel-feature-cache.spec.ts` | Test cache key invalidation on metadata & `allowedAssetClasses` |
| `[MODIFY]` | `libs/market-data/src/panel/panel-feature.engine.spec.ts` | Test new fail-closed validation and stage-dependency rejection |
| `[NEW]` | `libs/market-data/src/panel/panel-feature-parity.spec.ts` | `< 1e-8` parity suite, anti-lookahead guard, and `< 500ms` 360k benchmark |

## Risks / Trade-offs

- **All-NULL `index_code` in current vendor Parquet** → Mitigated by deterministic Tier 2 `NAME:<tracking_index_name>` derivation (`varchar(128)` width prevents truncation), while preserving seamless Tier 1 overwrite whenever future vendor exports supply official `index_code`.
- **Two distinct Wilder ATR initializations (`wilder_sma` vs `ewm`)** → Mitigated by exposing explicit `initMode: 'ewm' | 'wilder_sma'` rather than silently breaking existing callers; both modes are covered by `< 1e-8` parity tests against their respective canonical references.
- **Magic-literal ratchet (`pnpm run check:magic`)** → Mitigated by isolating all rule tables in `etf-basic-import.constants.ts` and `panel.constants.ts`, using destructuring for `mysql2` array rows, and placing every CLI flag and SQL string in top-level `UPPER_SNAKE_CASE` constants.
- **Coverage ratchet (`lines 82.72% / statements 81.64% / functions 78.47% / branches 67.9%`)** → Mitigated by dedicated high-coverage specs for `EtfMetadata`, `etf-basic-import.ts`, and `panel-feature-parity.spec.ts` (`entity-graph.spec.ts` executes the `@OneToOne(() => Security)` callback).
- **360k-row sub-500ms latency budget** → Verified empirically at 204–258ms in `nodejs-polars@0.26.0` for all SI-02 operators combined; `MySqlPanelDataAdapter` adds zero extra SQL round trips via single-query `LEFT JOIN etf_metadata`.

## Migration Plan

1. Run `pnpm run db:migrate` (executes `041_create_etf_metadata.sql` forward-only with zero lock on `securities` and `k`).
2. Run `pnpm data:etf-basic-import -- --input ~/股票数据/etf_basic_data.parquet --dry-run` to inspect missing securities and classification counts, then execute formal import (`--register-missing-securities` if unregistered ETFs remain).
3. Rollback policy: application rollback leaves `etf_metadata` in place without destructive `DROP TABLE`; existing code ignoring `etf_metadata` continues operating unaffected.
