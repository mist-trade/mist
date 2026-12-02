## MODIFIED Requirements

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

## ADDED Requirements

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
