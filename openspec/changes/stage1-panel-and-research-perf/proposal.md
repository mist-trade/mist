# Proposal: Stage 1 Panel & Sector-Ignition Research Pipeline Performance Optimization (Package A: P0-1, P0-2, P1-4)

## Why

On the local `13306` test database (`951` `SECTOR_ETF`s, `764,937` daily rows across `2018-07-01 ~ 2026-11-06`), eliminating per-security Polars FFI in Phase 3 reduced `pnpm research:sector-ignition` runtime from `10m23s` to `11.31s`, yet **79%** of remaining wall time is concentrated in two avoidable bottlenecks: `PanelFrame.toColumns()` (`4.40s`, 39% — eager N-API `.toArray()` boxing of 27.54M cells including unused columns and 765k duplicate strings) and `Phase 3` (`4.57s`, 40% — ~9.15M bar iterations allocating `StrategyBar` + `Date` + `String(num)` on flat bars, 102 redundant small-vector Polars `df.select()` plans across 17 portfolio aggregations, flat-day `BigInt` mark-to-market, and 15× repeated evaluation of the locked entry rule), alongside `loadDailyPanel` (`1.52s`, allocating 765k dedup string keys and sorting already-ordered MySQL rows) and `buildDailySecuritySeries` (`0.47s`, copying 24.5M cells across 30k JS arrays).

Executing Package A (`P0-1`, `P0-2`, `P1-4`, plus CLI `POLARS_MAX_THREADS=4`) on the current research branch compresses full 10-year real-DB verification from `11.31s` to **`<= 2.50s`** with **strict zero numerical drift** (`< 1e-12` on floats, exact equality on 4-decimal rounded metrics, trade counts, and `GO / NO_GO` verdicts), while keeping production/realtime hardening (Package B: `P0-3`, `P0-4` Docker/Compose, `P0-5`, `P1-1`, `P1-2`, `P1-3`) cleanly isolated to a subsequent branch.

## What Changes

Deliver four strictly scoped, zero-drift optimizations inside `mist/` (zero modifications to frozen `mist-alpha-private/` and zero guard relaxations):

- **P0-1 (`PanelFrame.toTypedColumns` + Zero-Copy Series Slicing)**:
  - Add opt-in `PanelFrame.toTypedColumns(options?: PanelTypedColumnsOptions): PanelTypedColumnsView` in `@app/market-data/panel` supporting `extraColumns` projection and `includeAdjFactor`, returning `Float64Array` (`NaN` sentinel for nulls), `Uint8Array` boolean masks, and RLE-indexed `securityCode` (`secIdx`, `securityCodes`, `securityRunStarts`, `securityRunLengths`). Reuse `raw` TypedArrays directly on cache miss and extract RLE boundaries via Polars on Parquet cache hit. Keep existing `PanelFrame.toColumns()` return shape and memoization **100% unchanged**.
  - Extend `ResearchPanelColumns` and `buildDailySecuritySeries` under `libs/strategy/src/research/sector-ignition/` to accept both legacy `PanelColumnsView` and structural `PanelTypedColumnsView` (via `ArrayLike<number>`, zero `@app/market-data/panel` or `nodejs-polars` imports), slicing contiguous security blocks via zero-copy `TypedArray.subarray()`.
  - Update `tools/research/sector-ignition/run-sector-ignition.ts` to call `frame.toTypedColumns({ extraColumns: SECTOR_IGNITION_REQUIRED_FEATURE_ALIASES, includeAdjFactor: false })`.
- **P0-2 (Stacked Batch Polars Risk Metrics + Phase 3 Inner-Loop De-Duplication)**:
  - Add Polars-vectorized `computeBatchDualPortfolioRiskMetrics(items, options?)` in `@app/indicators` (`libs/indicators/src/risk-performance/risk-performance.ts`) stacking multiple portfolios into one `Float64Array` + `Int32Array(vid)` DataFrame evaluated via a single `groupBy('vid').agg(...)`, strictly aligned with `computeMaxDrawdown`, `computeSharpeRatio`, and `computeSortinoRatio` (`ddof`, zero-volatility fallbacks, 4-decimal rounding) and zero Polars type leakage. Optimize `computeMaxDrawdown` to extract the scalar max directly without materializing discarded series arrays, and pass `Float64Array` inputs to avoid redundant `.cast(pl.Float64)`.
  - Add allocation-free `isOneWordLimitUpRaw` and `isOneWordLimitDownRaw` in `libs/market-data/src/price-limit.util.ts` (reused internally by `isOneWordLimitUp` / `isOneWordLimitDown`).
  - Add exit-invariant `PrecomputedSecurityContext` in `libs/strategy/src/research/sector-ignition/` precomputing per-security `[evalStartIdx, evalEndIdx]`, one-word limit flags (`Uint8Array`), and entry-only trigger data (`PrecomputedEntrySignal` strictly excluding `s1SlInitMode` and `initialDefensePriceLi`, so Axis 1 `V02_S1_ENTRY_OPEN` and `V03_S1_BODY_MID` always derive initial stops exclusively from `exitConfig.s1SlInitMode`). Add flat-day zero-`BigInt` mark-to-market fast path and direct shared `Float64Array` PnL accumulation in `runSingleAssetBacktest` / `executeAndAggregatePartition`, then score all 15 IS ablation variants in one `computeBatchDualPortfolioRiskMetrics` call.
- **P1-4 (MySQL Panel Adapter Single-Query Direct TypedArray Packing)**:
  - Upgrade `MySqlPanelDataAdapter` `PROVIDER` and `PRIORITY` single-query paths (SQL already ordered by `k.security_id ASC, k.timestamp ASC[, FIELD(k.source, ...)]`) to perform `O(1)`-memory adjacent `(securityId, timestampMs)` deduplication and two-pass prefix-offset direct packing into `PanelRawColumnarData` TypedArrays without building 765k string dedup keys, 765k intermediate objects, or running full-table `Array.sort()`, preserving exact `(secIdx, timestampMs)` order. Retain the existing multi-segment dedup/sort path for `POLICY` mode.
- **Research CLI Thread Cap**:
  - Inject `POLARS_MAX_THREADS=4` into `package.json` script `research:sector-ignition` to prevent Rayon oversubscription during local research runs while preserving parallel whole-table panel compute speed.

## Capabilities

### New Capabilities

<!-- None: Package A refines performance and additive API contracts within existing capabilities. -->

### Modified Capabilities

- `panel-market-data`: Add opt-in projected TypedArray export `PanelFrame.toTypedColumns(options?)` while preserving `toColumns()`, and specify `O(1)` adjacent dedup + two-pass direct TypedArray packing on MySQL `PROVIDER`/`PRIORITY` daily panel loads.
- `indicators-core`: Add stacked Polars batch risk metrics primitive `computeBatchDualPortfolioRiskMetrics(items, options?)` with strict scalar parity and zero Polars type leakage.
- `trading-engine`: Expose allocation-free raw one-word limit predicates `isOneWordLimitUpRaw` / `isOneWordLimitDownRaw` sharing exact arithmetic and tolerance semantics with `isOneWordLimitUp` / `isOneWordLimitDown`.
- `sector-etf-ignition-verification`: Support zero-copy `TypedArray.subarray()` series building over structural typed columns, exit-invariant `PrecomputedSecurityContext` (zero `s1SlInitMode` leakage across Axis 1 variants), flat-day zero-BigInt MTM fast path, batch Polars portfolio scoring, and `<= 2.50s` CLI verification target with `POLARS_MAX_THREADS=4`.

## Non-goals

- Zero inclusion of Package B production/realtime items (`P0-3` Chan/MACD dedup, `P0-4` Docker/Compose thread governance, `P0-5` WS client fixes, `P1-1` Python datasource N+1 batching, `P1-2` `validateBarSeriesWithPolars` / `computeComprehensiveRiskPerformance` fusion, `P1-3` `TimezoneService` / sync-FS / notification fixes).
- Zero modifications to frozen `mist-alpha-private/`.
- Zero breaking changes to `PanelFrame.toColumns()`, `libs/strategy/src/index.ts`, or database migrations.
- Zero relaxation of any architecture boundary guard (`indicators-boundary`, `panel-boundary`, `strategy-boundary`, `external-isolation`, retired-term guard, `check:magic`).

## Impact

- Planned implementation targets (deferred to `/opsx:apply`):
  - `libs/market-data/src/panel/{panel-data.port.ts,panel.constants.ts,panel-feature.engine.ts,panel-feature.engine.spec.ts,mysql-panel-data.adapter.ts,mysql-panel-data.adapter.spec.ts,local-fixture-panel-data.adapter.spec.ts}`
  - `libs/market-data/src/{price-limit.util.ts,price-limit.util.spec.ts,index.ts}`
  - `libs/indicators/src/risk-performance/{risk-performance.types.ts,risk-performance.ts,risk-performance.spec.ts}` and `libs/indicators/src/index.ts`
  - `libs/strategy/src/research/sector-ignition/{sector-ignition.types.ts,sector-ignition.constants.ts,panel-series-builder.ts,exit-state-machine.ts,single-asset-backtester.ts,single-asset-backtester.spec.ts,ablation-and-validation.ts,ablation-and-validation.spec.ts,sector-ignition.e2e.spec.ts}`
  - `tools/research/sector-ignition/run-sector-ignition.ts`, `package.json`
- All existing CI gates (`typecheck`, `lint:check`, `check:magic`, `ci:contracts`, all boundary guards, `test:ci`, `test:coverage`) and numerical parity against `/tmp/baseline-before/` remain 100% green.
