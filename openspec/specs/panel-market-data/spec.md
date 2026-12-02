# panel-market-data Specification

## Purpose

Provide the unified multi-security panel data and vectorized feature layer (`@app/market-data/panel`) supporting raw `mysql2` batch loading, zero-DB local fixtures, whole-table `nodejs-polars` time-series and cross-sectional computation, dynamic `TradableMask` filtering, holding-interval 5m lazy loading, and deletable local Parquet feature caching.

## Requirements

### Requirement: Panel Data Layer Shall Expose Unified Port Behind Subpath Boundary

The panel data layer SHALL live under `libs/market-data/src/panel/` and be imported exclusively via `@app/market-data/panel`, without re-exporting panel runtime adapters (`mysql2`, `nodejs-polars`, `node:fs`) from root `@app/market-data`. `PanelDataPort` SHALL expose `loadDailyPanel` and `loadIntradayBars` while preserving caller-supplied `securityCode` formatting across both adapters.

#### Scenario: Root barrel stays isolated from panel runtime dependencies
- **WHEN** `libs/market-data/src/panel/panel-boundary.guard.spec.ts` scans `libs/market-data/src/index.ts`, `tsconfig.json`, and `package.json`
- **THEN** `libs/market-data/src/index.ts` MUST NOT import or export `./panel`, `mysql2`, or `nodejs-polars`
- **AND** `tsconfig.json` and `package.json` MUST map `@app/market-data/panel` to `libs/market-data/src/panel/index.ts`

#### Scenario: Both adapters preserve caller securityCode format identically
- **WHEN** a caller queries `['510300.SH', '159915']` through `MySqlPanelDataAdapter` or `LocalFixturePanelDataAdapter`
- **THEN** `PanelFrame.securityCodes`, the `securityCode` column in `PanelFrame.dataFrame`, `securityMetaByCode` lookups, and keys returned by `loadIntradayBars` MUST preserve `'510300.SH'` and `'159915'` verbatim

### Requirement: MySQL Panel Adapter Shall Read Daily Bars Via Safe Raw SQL With Source Priority

`MySqlPanelDataAdapter` SHALL bypass TypeORM entity hydration and execute parameterized `mysql2` queries with `rowsAsArray: true`, explicit `?, ?, ...` `IN` placeholders, Asia/Shanghai `SET time_zone = '+08:00'`, and Shanghai wall-clock `YYYY-MM-DD HH:mm:ss` boundaries. It SHALL match `securities.code` via `normalizeSecurityCode`, left-join `k_extensions_qmt` for `qmt` rows, and support `priority`, `provider`, and `policy` source selection.

#### Scenario: Default priority mode deduplicates overlapping qmt and vendor_a dates
- **WHEN** `loadDailyPanel` executes with default `sourceSelection` (`{ kind: 'priority', sources: ['qmt', 'vendor_a', 'tdx'] }`) over overlapping `qmt` and `vendor_a` rows
- **THEN** the SQL MUST use `LEFT JOIN k_extensions_qmt q ON q.k_id = k.id AND k.source = 'qmt'` and `ORDER BY k.security_id ASC, k.timestamp ASC, FIELD(k.source, ?, ?, ?) ASC`
- **AND** each `(securityId, timestampMs)` MUST retain only the highest-priority source row (`qmt` over `vendor_a`), preserving `q.suspend_flag` while keeping historical `vendor_a` rows with `isSuspended = false`
- **AND** every MySQL row MUST populate `adjFactor` as `1.0` without re-adjusting stored `front_ratio` prices

#### Scenario: SQL placeholders and Shanghai wall-clock date bounds are strictly safe and timezone-independent
- **WHEN** `loadDailyPanel` receives `securityCodes` (`['510300.SH', '510500']`) and UTC `Date` bounds
- **THEN** every `IN (...)` predicate MUST expand exact `?` placeholders equal to list length with flattened bindings (never passing raw arrays or interpolating user strings)
- **AND** `securities.code` matching MUST normalize inputs via `normalizeSecurityCode` (`'510300'`, `'510500'`) while mapping `securityId` back to caller strings (`'510300.SH'`, `'510500'`)
- **AND** `k.timestamp` bounds MUST be formatted as Asia/Shanghai `YYYY-MM-DD HH:mm:ss` wall-clock strings regardless of host OS timezone

### Requirement: Local Fixture Panel Adapter Shall Provide Zero-DB Parity

`LocalFixturePanelDataAdapter` SHALL implement `PanelDataPort` with zero MySQL or network dependencies from either in-memory bar arrays or local JSON/Parquet fixture directories, sharing the identical Polars feature engine, `TradableMask` pipeline, optional Parquet cache, and holding-interval 5m slicing logic as `MySqlPanelDataAdapter`.

#### Scenario: Local fixture directory loads daily panel and 5m holding intervals offline
- **WHEN** `LocalFixturePanelDataAdapter.fromDirectory(dir)` or `fromRecords(...)` executes `loadDailyPanel` and `loadIntradayBars`
- **THEN** it MUST produce the exact same `PanelFrame` column schema, feature values, `tradableMask`, and `StrategyBar[]` intraday output as `MySqlPanelDataAdapter` on identical bar inputs with zero database connections

### Requirement: Panel Feature Engine Shall Vectorize Whole-Table Operations Within 500ms

The panel engine SHALL build a Polars `DataFrame` carrying the `securityCode` string column plus canonical numeric/boolean columns and an internal `_secIdx` integer partition key dropped before returning. Time-series operators SHALL evaluate via `.over('_secIdx')` and cross-sectional operators via `.over('timestampMs')`, meeting the sub-500ms 150-ETF 10-year benchmark.

#### Scenario: Time-series and cross-sectional operators match reference calculations
- **WHEN** `computePanelFeatures` evaluates `ema`, `atr` (Wilder), `cyc`, `rolling_mean`, `rolling_std`, `rolling_max`, `rolling_min`, `rolling_sum`, `return_n`, `listed_days`, `cs_rank`, and `cs_zscore`
- **THEN** output values MUST match scalar reference formulas within `1e-6`, zero denominators (`std === 0` or zero smoothed volume) MUST be safely guarded without `NaN`/`Infinity`, and internal `_`-prefixed columns MUST be removed from `PanelFrame.dataFrame`

#### Scenario: 150 ETFs by 10 years daily panel meets strict sub-500ms performance gate
- **WHEN** the benchmark constructs and evaluates 150 ETFs × 2,400 trading days (360,000 rows) with full time-series indicators, cross-sectional rank, and same-track `TradableMask` under `PANEL_STRICT_PERF_GATE=true`
- **THEN** `PanelFrame.dataFrame` MUST retain the `securityCode` column (`360_000` rows)
- **AND** end-to-end build plus vectorized computation MUST finish strictly under `500ms`

### Requirement: Dynamic TradableMask Shall Filter Unlisted, Suspended, Illiquid, And Duplicate-Track Securities

`computeTradableMask` SHALL produce a non-null boolean `tradableMask` filtering pre-listing rows, insufficient listing history, suspended rows, non-positive turnover, rolling average turnover below threshold, and optional `allowedAssetClasses` mismatches. When track groups are provided, it SHALL rank only eligible candidates within each timestamp-track group and enforce a strict track-count bound.

#### Scenario: Base listing, suspension, turnover, and liquidity gates filter ineligible bars
- **WHEN** `computeTradableMask` runs with default thresholds (`minListedTradingDays = 60`, `avgAmountWindow = 20`, `minAvgAmount = 50_000_000` CNY, `requirePositiveTurnover = true`) and optional `listDate` metadata
- **THEN** any row with `tradeDate < listDate`, `listedTradingDays < 60`, `isSuspended === true`, `volume <= 0`, `amount <= 0`, or `avgAmount20 < 50_000_000` MUST receive `tradableMask = false`

#### Scenario: Suspended track leader does not displace an eligible runner-up in the same track
- **WHEN** two ETFs share `trackGroup = 'CSI_SEMI'` on date `T`, where ETF A has higher `avgAmount20` but `isSuspended = true` and ETF B passes all base liquidity and listing checks with `maxSecuritiesPerTrack = 1`
- **THEN** ETF A MUST receive `tradableMask = false`
- **AND** ETF B MUST rank #1 among eligible candidates in `'CSI_SEMI'` and receive `tradableMask = true`

#### Scenario: Unmapped tracks stay independent and track count overflow fails closed
- **WHEN** `trackGroupBySecurity` omits an ETF or distinct track count reaches `65_536`
- **THEN** every unmapped ETF MUST be assigned its own singleton track key so it never collides with other unmapped ETFs
- **AND** a distinct track count greater than or equal to `65_536` MUST throw a `RangeError` fail-closed before bit-packing `_tsTrackKey`

#### Scenario: allowedAssetClasses filters non-target ETF classes before track ranking and rejects empty arrays
- **WHEN** `computeTradableMask` runs with `allowedAssetClasses: ['SECTOR_ETF']` over `BROAD_ETF`, `BOND_ETF`, and `SECTOR_ETF` securities
- **THEN** non-matching classes MUST receive `tradableMask = false` before same-track ranking so they never displace eligible `SECTOR_ETF` leaders
- **AND** passing an empty `allowedAssetClasses: []` array MUST throw a `RangeError` fail-closed

### Requirement: Intraday 5m Loading Shall Lazy-Load Only Merged Holding Intervals

`loadIntradayBars` SHALL accept per-security holding date intervals, merge overlapping or contiguous intervals per security before querying, batch predicates safely, and return `StrategyBar[]` projected via `createCanonicalStrategyBar` with `KPriceProjector` ETF precision and `isSuspended` metadata. An empty holdings list SHALL return an empty map with zero SQL queries.

#### Scenario: Overlapping holding intervals are coalesced into minimal lazy-load queries
- **WHEN** `loadIntradayBars` is called with overlapping holding ranges for `'510300.SH'` (`[D1, D5]` and `[D4, D8]`) and no intervals for 149 unheld ETFs
- **THEN** the adapter MUST coalesce `'510300.SH'` into one `[D1, D8]` interval predicate, issue zero queries for unheld ETFs, and return canonical `StrategyBar[]` preserving 3–4 decimal ETF prices, canonical decimal quantity strings, and `isSuspended`

### Requirement: Local Panel Feature Cache Shall Persist Deletable Parquet With Deterministic Invalidation

`PanelFeatureCache` SHALL store computed `PanelFrame.dataFrame` tables as `.parquet` files paired with `.meta.json` under `.data/panel-cache` (schema version `v2`, deletable at any time). Cache keys SHALL be deterministic SHA-256 digests covering schema version, adapter kind, sorted codes, period, time bounds, source selection, feature specs, mask options (including `allowedAssetClasses`), full security metadata digest, and data watermark.

#### Scenario: Cache hit skips recomputation while watermark or option change invalidates cleanly
- **WHEN** `loadDailyPanel` runs twice with identical query and unchanged data watermark
- **THEN** the first call MUST write the Parquet and metadata atomically via temporary file rename (`cacheHit = false`) and the second call MUST return directly from Parquet (`cacheHit = true`)
- **AND** when the data watermark, `minAvgAmount`, feature list, or `trackGroupBySecurity` changes, a distinct cache key MUST be generated and recomputed

#### Scenario: Corrupt or deleted cache files self-heal transparently
- **WHEN** a cached `.parquet` or `.meta.json` file is corrupted, truncated, or deleted externally
- **THEN** `PanelFeatureCache` MUST remove the corrupt pair if present and fall back to full panel computation without throwing

#### Scenario: Metadata assetClass, themeGroup, or allowedAssetClasses changes invalidate cache keys
- **WHEN** `securityMetaByCode` updates `assetClass` or `themeGroup`, or `tradableMask.allowedAssetClasses` changes
- **THEN** `computePanelCacheKey` MUST emit a distinct 32-char SHA-256 digest and bypass stale `v1`/`v2` cache entries

### Requirement: MySQL Panel Adapter Shall Auto-Hydrate ETF Metadata In One Query

`MySqlPanelDataAdapter.loadDailyPanel` SHALL auto-load `list_date`, `tracking_index_code`, `asset_class`, and `theme_group` via a single `LEFT JOIN etf_metadata` inside security resolution without extra round trips, merging caller `securityMetaByCode` overrides with caller-wins precedence. Panel contracts SHALL expose `PanelAssetClass = \`${EtfAssetClass}\`` via `import type` with zero runtime TypeORM dependency.

#### Scenario: loadDailyPanel auto-populates listDate, trackGroup, assetClass, and themeGroup in one query
- **WHEN** `MySqlPanelDataAdapter.loadDailyPanel` queries ETF codes present in `securities` and `etf_metadata` without caller-supplied `securityMetaByCode`
- **THEN** it MUST execute a single `LEFT JOIN \`etf_metadata\`` query matching `s.\`code\` IN (?, ...)` while leaving `loadIntradayBars` untouched on `securities` only
- **AND** `TradableMask` MUST apply DB `list_date`, `asset_class`, and `tracking_index_code` automatically while non-ETF securities with NULL metadata rows remain unaffected

#### Scenario: Caller securityMetaByCode overrides DB metadata and participates in cache invalidation
- **WHEN** a caller supplies `securityMetaByCode` alongside DB `etf_metadata` rows
- **THEN** caller fields MUST override DB fields per security while unprovided fields inherit DB values
- **AND** the merged metadata map MUST feed both `computePanelCacheKey` and `materializePanelFrame` so DB metadata edits automatically invalidate cached panels

### Requirement: Panel Feature Engine Shall Enforce Deterministic Three-Stage Dependency Validation

`validateFeatureSpecs` and `appendFeaturePipeline` SHALL share an identical three-tier dependency graph: Stage 1 computes features reading only base columns, Stage 2 computes features reading Stage 1 derived aliases or internal intermediates (`atr`, `cyc`, `return_n`, `down_bar_max_volume`), and Stage 3 computes cross-sectional operators over base, Stage 1, and Stage 2 columns. Invalid column references SHALL fail closed with `TypeError`.

#### Scenario: Stage 2 operator safely consumes a Stage 1 derived alias
- **WHEN** `computePanelFeatures` evaluates `{ kind: 'shift', alias: 'prevClose', sourceCol: 'close', periods: 1 }` followed by `{ kind: 'rolling_max', alias: 'prevHighClose20', sourceCol: 'prevClose', windowSize: 20 }`
- **THEN** `prevClose` MUST execute in Stage 1 and `prevHighClose20` MUST execute in Stage 2 without a Polars `ColumnNotFoundError`

#### Scenario: Unknown columns, forward references, and invalid same-stage chains fail closed
- **WHEN** `validateFeatureSpecs` receives an unknown `sourceCol`, a forward reference to a later spec, a Stage 2 rolling operator referencing another Stage 2 alias (`atr`), or a `cs_rank` referencing a prior `cs_zscore`
- **THEN** it MUST throw `TypeError` before building any Polars lazy expression

### Requirement: Panel Feature Engine Shall Provide SI-02 Operators With Zero-Drift Parity And Strict Null Warmup

The panel engine SHALL support `ema.minPeriods`, dual-mode Wilder `atr` (`ewm` and `wilder_sma`), `rolling_std.ddof` (`0`/`1` with fail-closed partial-window guard), `down_bar_max_volume`, `clv`, and `shift` (`periods >= 1`). Outputs SHALL match `@app/indicators` and manual recursions within `1e-8`, emit strictly `null` during warmup, and complete 360,000 rows under `500ms`.

#### Scenario: Dual-mode Wilder ATR and EXPMA match canonical references within 1e-8
- **WHEN** `panel-feature-parity.spec.ts` compares `atr(initMode: 'wilder_sma')` against `@app/indicators` `computeAtrSeries`, `atr(initMode: 'ewm', minPeriods: 20)` against manual Wilder EWM, `ema(minPeriods: N)` against manual EXPMA, and `cyc` against `computeCycSeries`
- **THEN** every warmup index (`0..period-1` for `wilder_sma` and all indices when `len <= period`; `0..minPeriods-2` for `ewm`/`ema`) MUST be strictly `null` (never `NaN`)
- **AND** every post-warmup value MUST match its reference within `1e-8` across multi-security panels

#### Scenario: rolling_std aligns for ddof 0 and 1 and rejects partial population windows
- **WHEN** `computePanelFeatures` evaluates `rolling_std` with `ddof: 1`, `ddof: 0`, and `windowSize: 1`
- **THEN** outputs MUST match `@app/indicators` `computeRollingStdSeries` within `1e-8` (`windowSize: 1` returning `0.0`)
- **AND** passing `ddof: 0` with `minPeriods !== undefined && minPeriods !== windowSize` MUST throw `RangeError` fail-closed

#### Scenario: down_bar_max_volume, clv, and shift enforce anti-lookahead and divide-by-zero safety
- **WHEN** `down_bar_max_volume(windowSize: 10)`, `clv`, and `shift(periods: 1)` evaluate across multiple securities including limit bars (`high === low`) and a mutated bar `t`
- **THEN** `down_bar_max_volume` MUST emit `null` on indices `0..9`, remain bit-identical at index `t` when bar `t`'s volume or direction changes, and isolate securities with zero cross-boundary bleed
- **AND** `clv` MUST return `0.5` whenever `high === low` with zero `NaN`/`Infinity`, and `shift` with `periods < 1` MUST throw `RangeError`

#### Scenario: Full SI-02 feature suite meets strict 500ms budget on 360,000 rows
- **WHEN** `panel-feature-parity.spec.ts` executes 150 ETFs × 2,400 days (360,000 rows) with `atr20(wilder_sma)`, `atr20(ewm, minPeriods: 20)`, `ema10/12/20(minPeriods: N)`, `cyc13`, `downBarMaxVol10`, `clv`, `prevLow`, `prevClose`, `avgVol20`, and `TradableMask` (`allowedAssetClasses: ['SECTOR_ETF']`) under `PANEL_STRICT_PERF_GATE=true`
- **THEN** end-to-end materialization MUST complete strictly under `500ms` with zero internal `_`-prefixed columns remaining

### Requirement: PanelFrame Shall Expose Opt-In Projected TypedArray View While Keeping toColumns Unchanged
`PanelFrame` SHALL expose an opt-in `toTypedColumns(options?)` method supporting `extraColumns` projection and `includeAdjFactor`, returning `Float64Array` (`NaN` for nulls), `Uint8Array` boolean masks, and RLE-indexed security runs while reusing `raw` TypedArrays on cache miss. Existing `toColumns()` SHALL retain its exact plain-array contract and memoization.

#### Scenario: Projected TypedArray extraction skips unused columns and matches toColumns values
- **WHEN** `frame.toTypedColumns({ extraColumns: ['ema10', 'atr20'], includeAdjFactor: false })` runs on a multi-security `PanelFrame` (both cache miss and Parquet cache hit)
- **THEN** it MUST omit `adjFactor`, `listedTradingDays`, and `avgAmount20` from deserialization
- **AND** every finite value MUST equal `frame.toColumns()` bit-for-bit, every warmup `null` MUST map to `NaN`, boolean masks MUST map to `Uint8Array` (`1`/`0`), and `securityRunStarts`/`securityRunLengths` MUST reconstruct `securityCode` identically

#### Scenario: Existing toColumns contract and memoization remain strictly unchanged
- **WHEN** a caller invokes `frame.toColumns()` twice on any `PanelFrame`
- **THEN** both calls MUST return the identical memoized `PanelColumnsView` instance with plain JS `number[]`, `boolean[]`, and `string[]` arrays preserving `null` warmup values

### Requirement: MySQL Panel Adapter Shall Pack Single-Query Daily Rows Directly Into TypedArrays
For single-query `PROVIDER` and `PRIORITY` daily panel loads ordered by `security_id ASC, timestamp ASC[, FIELD(source)]`, `MySqlPanelDataAdapter` SHALL deduplicate adjacent `(securityId, timestampMs)` rows in `O(1)` memory and pack `PanelRawColumnarData` TypedArrays directly in `(secIdx, timestampMs)` order without intermediate row-object sorting.

#### Scenario: Single-query priority load deduplicates overlaps and preserves caller secIdx ordering
- **WHEN** `MySqlPanelDataAdapter.loadDailyPanel` runs in `priority` or `provider` mode with overlapping `qmt`/`vendor_a` rows where DB `security_id` order differs from caller `securityCodes` order
- **THEN** each `(securityId, timestampMs)` MUST retain only the highest-priority source row in `O(1)` dedup memory
- **AND** the resulting `PanelFrame` MUST be bit-for-bit identical in row order, watermark, and column values to `LocalFixturePanelDataAdapter` and the legacy sort path
