# Design: Stage 1 Panel & Sector-Ignition Research Pipeline Performance Optimization (Package A: P0-1, P0-2, P1-4)

## Context

See `proposal.md` for motivation and empirical baseline (`11.31s` total on local `13306` test MySQL across `951` `SECTOR_ETF`s / `764,937` daily rows: `loadDailyPanel` `1.52s`, `toColumns` `4.40s`, `buildDailySecuritySeries` `0.47s`, `Phase 2` `0.34s`, `Phase 3` `4.57s`).

This document locks the single deterministic implementation design for **Package A (`P0-1` + `P0-2` + `P1-4` + CLI `POLARS_MAX_THREADS=4`)** inside `mist/`. Production/realtime hardening (**Package B**: `P0-3`, `P0-4` Docker/Compose, `P0-5`, `P1-1`, `P1-2`, `P1-3`) is strictly out of scope and deferred to a dedicated subsequent branch.

### Repository Boundary & Compliance Invariants (Zero Relaxation)

1. **`libs/indicators/src/indicators-boundary.guard.spec.ts`**: Confines `nodejs-polars` strictly to `libs/indicators/src/` and `libs/market-data/src/panel/`; `@app/indicators` public signatures MUST NOT expose any `nodejs-polars` types.
2. **`libs/market-data/src/panel/panel-boundary.guard.spec.ts`**: Root `libs/market-data/src/index.ts` MUST NOT import/export `./panel`, `mysql2`, `nodejs-polars`, or `node:fs`.
3. **`libs/strategy/src/strategy-boundary.guard.spec.ts`**: Non-spec files under `libs/strategy/src/**` MUST NOT import `@app/market-data/panel` or `nodejs-polars`. Columnar handoff from `PanelFrame.toTypedColumns()` to `buildDailySecuritySeries()` relies strictly on structural TypeScript compatibility (`ArrayLike<number>` / `Float64Array` / `Uint8Array`).
4. **`PanelFrame.toColumns()` backward compatibility**: Existing specs (`panel-feature.engine.spec.ts`, `local-fixture-panel-data.adapter.spec.ts`, `mysql-panel-data.adapter.spec.ts`) assert memoized identity (`expect(cols1).toBe(cols2)`) and plain-array `.toEqual([...])` equality. `toColumns()` MUST remain 100% unchanged in signature, return shape, and memoization.
5. **Magic-literal ratchet (`pnpm run check:magic`) & retired-term guard**: Every new numeric/string literal in non-spec/non-constants `.ts` files MUST be hoisted to `*.constants.ts` or top-level `UPPER_SNAKE_CASE` constants; every modified or new source/comment line MUST contain zero occurrences of the retired score word.
6. **Frozen private repo**: Zero reads or edits under `mist-alpha-private/`.

---

## Goals / Non-Goals

**Goals:**
- Reduce `toColumns` / `toTypedColumns` on 764,937 rows × 36 columns from `4.40s` to `<= 0.25s` (cache miss) / `<= 0.35s` (Parquet cache hit).
- Reduce `buildDailySecuritySeries` from `0.47s` to `<= 0.08s` via zero-copy `TypedArray.subarray()`.
- Reduce `Phase 3` from `4.57s` to `<= 0.75s` via stacked single-DataFrame Polars batch risk metrics, exit-invariant `PrecomputedSecurityContext`, allocation-free raw one-word limit predicates, and flat-day zero-`BigInt` mark-to-market fast path.
- Reduce `loadDailyPanel` from `1.52s` to `<= 1.10s` via `O(1)` adjacent dedup + two-pass direct TypedArray packing on single-query `PROVIDER`/`PRIORITY` SQL loads.
- Compress end-to-end `pnpm research:sector-ignition` wall time on `13306` from `11.31s` to **`<= 2.50s`** (cold) / **`<= 1.80s`** (`--cache`) with **zero numerical drift** (`< 1e-12` on floats; exact equality on 4-decimal metrics, trade counts, and `GO / NO_GO` verdicts).

**Non-Goals:**
- Any Package B live-service/datasource/WS/Docker changes.
- Replacing any OpenSpec-mandated Polars indicator or risk metric with imperative JS math loops.
- Changing any mathematical formula, fee/slippage rounding, T+1 freeze rule, IS/OOS partition boundary, or G1–G4 gate threshold.

---

## Complete File Manifest (Implementation Targets)

| Action | File Path | Package | Responsibility |
| :--- | :--- | :---: | :--- |
| `[MODIFY]` | `libs/market-data/src/panel/panel-data.port.ts` | P0-1 | Add `PanelTypedColumnsOptions`, `PanelTypedColumnsView`, and `PanelFrame.toTypedColumns(options?)`. |
| `[MODIFY]` | `libs/market-data/src/panel/panel.constants.ts` | P0-1 / P1-4 | Add internal column constants (`ROW_IDX`, `RUN_START`) and dedup sentinel constants (`check:magic` compliant). |
| `[MODIFY]` | `libs/market-data/src/panel/panel-feature.engine.ts` | P0-1 | Implement `toTypedColumns(options?)` with cache-miss `rawSource` reuse, single-pass batched Polars `fillNull(NaN)` + `toTypedArray()`, and Parquet cache-hit RLE boundary extraction; keep `toColumns()` untouched. |
| `[MODIFY]` | `libs/market-data/src/panel/panel-feature.engine.spec.ts` | P0-1 | Add unit & parity tests for `toTypedColumns()` (cache miss, column projection, `includeAdjFactor: false`, `NaN` vs `null` parity, RLE reconstruction, `toColumns()` non-regression). |
| `[MODIFY]` | `libs/market-data/src/panel/local-fixture-panel-data.adapter.spec.ts` | P0-1 | Verify `toTypedColumns()` bit-exact parity across Parquet cache hit vs miss and `LocalFixture` vs `MySql` adapters. |
| `[MODIFY]` | `libs/market-data/src/price-limit.util.ts` | P0-2 | Add allocation-free `isOneWordLimitUpRaw` / `isOneWordLimitDownRaw` and route `isOneWordLimitUp` / `isOneWordLimitDown` through them. |
| `[MODIFY]` | `libs/market-data/src/index.ts` | P0-2 | Re-export `isOneWordLimitUpRaw` and `isOneWordLimitDownRaw`. |
| `[MODIFY]` | `libs/market-data/src/price-limit.util.spec.ts` | P0-2 | Parity tests verifying `isOneWordLimitUpRaw` / `isOneWordLimitDownRaw` match `StrategyBar` wrappers identically across 10%/20%/tolerance/error cases. |
| `[MODIFY]` | `libs/indicators/src/risk-performance/risk-performance.types.ts` | P0-2 | Add pure TS interfaces `BatchDualPortfolioRiskInput` and `BatchDualPortfolioRiskResult`. |
| `[MODIFY]` | `libs/indicators/src/risk-performance/risk-performance.ts` | P0-2 | Add Polars stacked `computeBatchDualPortfolioRiskMetrics(items, options?)`, optimize scalar `computeMaxDrawdown` (no discarded array `.toArray()`), and pass `Float64Array` into `pl.Series` without redundant `.cast(pl.Float64)`. |
| `[MODIFY]` | `libs/indicators/src/index.ts` | P0-2 | Re-export `computeBatchDualPortfolioRiskMetrics` and its TS input/result types (zero Polars type leakage). |
| `[MODIFY]` | `libs/indicators/src/risk-performance/risk-performance.spec.ts` | P0-2 | Parity tests comparing `computeBatchDualPortfolioRiskMetrics` against `computeMaxDrawdown`/`computeSharpeRatio`/`computeSortinoRatio` on 1,450-day series and all edge cases (`empty`, `len < 2`, `std === 0`, `zeroPeak`, `downsideDev < 1e-12`, `rf = 0` & `0.02`). |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/sector-ignition.types.ts` | P0-1 / P0-2 | Widen `ResearchPanelColumns` / `DailySecuritySeries` with structural `ArrayLike` + `ResearchTypedPanelColumns`; add exit-invariant `PrecomputedEntrySignal` and `PrecomputedSecurityContext` (strictly omitting `s1SlInitMode` and `initialDefensePriceLi`). |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/sector-ignition.constants.ts` | P0-1 / P0-2 | Centralize new numeric/index constants (`check:magic` compliant). |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/panel-series-builder.ts` | P0-1 | Support both legacy `ResearchPanelColumns` (plain arrays preserved) and `ResearchTypedPanelColumns` (zero-copy `Float64Array.subarray()` / `Uint8Array.subarray()` on contiguous strictly ascending runs with unsorted fallback). |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/entry-mfe-evaluator.ts` | P0-1 / P0-2 | Switch next-day limit-up check to `isOneWordLimitUpRaw` and use `Boolean(series.isSuspended[...])` for `Uint8Array` compatibility. |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/exit-state-machine.ts` | P0-2 | Allow `createInitialExitState` and `evaluateDailyEodExit` to consume pre-parsed `Li` (`bigint`) fields without repeated `BigInt(string)` parsing while always computing `unifiedStopPriceLi` from `config.s1SlInitMode`. |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/single-asset-backtester.ts` | P0-2 | Add `buildPrecomputedSecurityContext`, optional `precomputed` & direct PnL accumulator hook in `runSingleAssetBacktest`, flat-day zero-`BigInt` MTM fast path, and `isOneWordLimitUpRaw`/`DownRaw`. |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/ablation-and-validation.ts` | P0-2 | Precompute `PrecomputedSecurityContext` once per IS security across all 15 ablation variants, accumulate directly into shared `Float64Array` daily PnL buffers, and score all 15 IS variants via one `computeBatchDualPortfolioRiskMetrics` call (and OOS via fused batch call). |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/single-asset-backtester.spec.ts` | P0-2 | Verify exact parity between precomputed + flat-day fast path and legacy unoptimized path, including `V02_S1_ENTRY_OPEN` and `V03_S1_BODY_MID` stop derivation. |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/ablation-and-validation.spec.ts` | P0-2 | Verify Axis 1 (`V00` vs `V02_S1_ENTRY_OPEN` vs `V03_S1_BODY_MID`) anti-leakage (distinct initial stops & distinct exit outcomes when `entryLow` vs `entryOpen` vs `bodyMid` diverge) and bit-exact parity vs unoptimized reference. |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/sector-ignition.e2e.spec.ts` | P0-1 / P0-2 | Add E2E parity assertion confirming `frame.toTypedColumns(...)` and `frame.toColumns()` produce identical Phase 2 and Phase 3 outputs. |
| `[MODIFY]` | `libs/market-data/src/panel/mysql-panel-data.adapter.ts` | P1-4 | Replace `Set<string>` + `NormalizedDailyRowInput[]` + `Array.sort()` on single-query `PROVIDER`/`PRIORITY` paths with `O(1)` adjacent dedup + two-pass direct `PanelRawColumnarData` TypedArray packing; retain existing multi-segment path for `POLICY`. |
| `[MODIFY]` | `libs/market-data/src/panel/mysql-panel-data.adapter.spec.ts` | P1-4 | Verify single-query `PROVIDER`/`PRIORITY` direct packing against non-monotonic `security_id` vs `requestedCodes` ordering, duplicate source overlaps, and watermark parity. |
| `[MODIFY]` | `tools/research/sector-ignition/run-sector-ignition.ts` | P0-1 | Call `frame.toTypedColumns({ extraColumns: SECTOR_IGNITION_REQUIRED_FEATURE_ALIASES, includeAdjFactor: false })` and log `toTypedColumns` timing. |
| `[MODIFY]` | `package.json` | CLI | Update `"research:sector-ignition"` script to `"POLARS_MAX_THREADS=4 node -r ts-node/register -r tsconfig-paths/register tools/research/sector-ignition/run-sector-ignition.ts"`. |

---

## Decisions

### Decision 1 (P0-1): Opt-In `PanelFrame.toTypedColumns(options?)` & Zero-Copy `buildDailySecuritySeries`

#### 1.1 Panel Data Contracts (`libs/market-data/src/panel/panel-data.port.ts`)

Keep `PanelColumnsView` and `PanelFrame.toColumns(): PanelColumnsView` **100% untouched**. Add:

```ts
export interface PanelTypedColumnsOptions {
  /** Subset of non-core feature columns to materialize. Omit to include all non-core columns. */
  readonly extraColumns?: readonly string[];
  /** Whether to materialize `adjFactor`. Defaults to `true`. */
  readonly includeAdjFactor?: boolean;
}

export interface PanelTypedColumnsView {
  readonly rowCount: number;
  readonly timestampMs: Float64Array;
  /** Unique security codes referenced by `secIdx` and `securityRunSecIdx`. */
  readonly securityCodes: readonly string[];
  /** Per-row security dictionary index into `securityCodes`. */
  readonly secIdx: Int32Array;
  /** Contiguous run-length encoding of `securityCode` across rows. */
  readonly securityRunStarts: Int32Array;
  readonly securityRunLengths: Int32Array;
  readonly securityRunSecIdx: Int32Array;
  readonly open: Float64Array;
  readonly high: Float64Array;
  readonly low: Float64Array;
  readonly close: Float64Array;
  readonly volume: Float64Array;
  readonly amount: Float64Array;
  readonly adjFactor?: Float64Array;
  /** 1 = suspended, 0 = normal. */
  readonly isSuspended: Uint8Array;
  /** 1 = tradable, 0 = filtered out. */
  readonly tradableMask: Uint8Array;
  /** Projected feature columns; Polars `null` is encoded strictly as `NaN`. */
  readonly extra: Readonly<Record<string, Float64Array>>;
}
```

#### 1.2 Extraction Paths in `panel-feature.engine.ts`

`createPanelFrame` accepts an optional internal `rawSource?: PanelRawColumnarData` supplied by `materializePanelFrame` on cache miss (`cacheHit === false`):

1. **Column projection resolution**:
   - Determine `requestedExtras`: if `options?.extraColumns` is provided, validate every requested column exists in `columns` (throw `TypeError` on unknown column); otherwise select all `columns` not in `CORE_COLUMNS_VIEW_SET`.
   - Resolve `includeAdjFactor = options?.includeAdjFactor !== false`.
2. **Cache-miss fast path (`rawSource !== undefined && rawSource.rowCount === rowCount`)**:
   - Zero-copy reuse `rawSource.open`, `rawSource.high`, `rawSource.low`, `rawSource.close`, `rawSource.volume`, `rawSource.amount`, `rawSource.isSuspended`, `rawSource.secIdx`, and (if `includeAdjFactor`) `rawSource.adjFactor`.
   - Convert `rawSource.timestampMs` (`BigInt64Array`) into `Float64Array` via one tight V8 loop (`out[i] = Number(rawSource.timestampMs[i])`; exact for all epoch ms up to year 287,396, `<= 2^53 - 1`).
   - Build RLE arrays (`securityRunStarts`, `securityRunLengths`, `securityRunSecIdx`) in one linear scan over `rawSource.secIdx` (`~1ms` for 765k rows).
   - Extract ONLY `tradableMask` + `requestedExtras` from Rust Polars in **one single Lazy `select()`**:
     ```ts
     const selectExprs: pl.Expr[] = [
       pl.col(PANEL_COLUMNS.TRADABLE_MASK).cast(pl.UInt8),
       ...requestedExtras.map((colName) =>
         pl.col(colName).cast(pl.Float64).fillNull(pl.lit(Number.NaN)).alias(colName),
       ),
     ];
     const extracted = dataFrame.lazy().select(...selectExprs).collectSync();
     ```
     Then call `.toTypedArray()` once per column (`Uint8Array` for `tradableMask`, `Float64Array` for each feature).
3. **Parquet cache-hit path (`rawSource === undefined`)**:
   - Extract RLE boundaries in Rust Polars via a single Lazy query:
     ```ts
     const runFrame = dataFrame
       .lazy()
       .select(
         pl.col(PANEL_COLUMNS.SECURITY_CODE),
         pl.col(PANEL_COLUMNS.SECURITY_CODE)
           .neq(pl.col(PANEL_COLUMNS.SECURITY_CODE).shift(1))
           .fillNull(true)
           .alias(PANEL_INTERNAL_COLUMNS.RUN_START),
       )
       .withRowIndex(PANEL_INTERNAL_COLUMNS.ROW_IDX)
       .filter(pl.col(PANEL_INTERNAL_COLUMNS.RUN_START))
       .select(PANEL_INTERNAL_COLUMNS.ROW_IDX, PANEL_COLUMNS.SECURITY_CODE)
       .collectSync();
     ```
     Extract `securityRunStarts` (`Int32Array`, length `R = 951`) and `runCodes` (`string[]`, length `R = 951`), derive `securityRunLengths`, assign dictionary `securityCodes` + `securityRunSecIdx`, and fill `secIdx` in one linear loop (`~32ms` total vs `154ms` for 765k string allocations).
   - Extract all requested numeric/boolean columns (`timestampMs.cast(pl.Float64)`, `open..amount`, optional `adjFactor`, `isSuspended.cast(pl.UInt8)`, `tradableMask.cast(pl.UInt8)`, and `requestedExtras.map(c => pl.col(c).cast(pl.Float64).fillNull(pl.lit(Number.NaN)))`) in **one single Lazy `select()`** followed by `.toTypedArray()` per column.
4. **Empty frame (`rowCount === 0`)**: Return empty TypedArrays with zero Polars calls.

#### 1.3 Structural Typing & Zero-Copy Slicing (`panel-series-builder.ts` & `sector-ignition.types.ts`)

To obey `strategy-boundary.guard.spec.ts` (zero `@app/market-data/panel` import in `libs/strategy/src/**`), define a pure structural union in `sector-ignition.types.ts`:

```ts
export type NumericSeriesView = readonly number[] | Float64Array;
export type NullableNumericSeriesView = readonly (number | null)[] | Float64Array;
export type BooleanMaskSeriesView = readonly boolean[] | Uint8Array;

export interface ResearchTypedPanelColumns {
  readonly rowCount: number;
  readonly timestampMs: Float64Array;
  readonly securityCodes: readonly string[];
  readonly secIdx: Int32Array;
  readonly securityRunStarts: Int32Array;
  readonly securityRunLengths: Int32Array;
  readonly securityRunSecIdx: Int32Array;
  readonly open: Float64Array;
  readonly high: Float64Array;
  readonly low: Float64Array;
  readonly close: Float64Array;
  readonly volume: Float64Array;
  readonly amount: Float64Array;
  readonly adjFactor?: Float64Array;
  readonly isSuspended: Uint8Array;
  readonly tradableMask: Uint8Array;
  readonly extra: Readonly<Record<string, Float64Array>>;
}

export type ResearchPanelColumnsInput =
  | ResearchPanelColumns
  | ResearchTypedPanelColumns;
```

`DailySecuritySeries` widens its numeric/feature/mask fields to `NumericSeriesView` / `NullableNumericSeriesView` / `BooleanMaskSeriesView` (with `adjFactor?: NumericSeriesView`). Every downstream read site (`entry-rules.ts`, `entry-mfe-evaluator.ts`, `exit-state-machine.ts`, `single-asset-backtester.ts`) uses `Number.isFinite(v)` (treating `NaN` identically to `null`) and `Boolean(series.isSuspended[i])` / `!series.tradableMask[i]` (treating `0`/`1` identically to `false`/`true`).

**Zero-copy fast path inside `buildDailySecuritySeries(columns, metaByCode)`**:
- Detect typed input via `'securityRunStarts' in columns && columns.timestampMs instanceof Float64Array`.
- If legacy `ResearchPanelColumns`: execute the existing plain-array path **unchanged**, preserving `expect(series[1].close).toEqual([1.0, 1.05])` in `entry-rules.spec.ts`.
- If `ResearchTypedPanelColumns`:
  1. Validate all base arrays and all 23 required `extra` columns exist and match `totalRows = columns.rowCount`.
  2. Count runs per `secIdx` from `securityRunSecIdx`. Build `uniqueSecIndices` sorted by `compareAscii(columns.securityCodes[a], columns.securityCodes[b])`.
  3. For each security in ASCII order:
     - **Contiguous single-run check**: if the security has exactly 1 run `[start, start + len)` and `timestampMs` is strictly ascending (`timestampMs[i] > timestampMs[i - 1]` for all `i in [start+1, start+len)`):
       - Slice `timestampMs`, `open..amount`, optional `adjFactor`, `isSuspended`, `tradableMask`, and all 23 feature columns via **zero-copy `.subarray(start, end)`**!
       - Populate `tradingDays` via the shared `dateStringCache` (`Map<number, string>`, ~1,900 unique trading days across 765k rows).
     - **Non-contiguous / unsorted fallback**: gather indices across all runs for that `secIdx`, sort by `timestampMs`, throw `Duplicate timestampMs` on equality, and copy into fresh `Float64Array` / `Uint8Array` views.

---

### Decision 2 (P0-2): Stacked Polars Batch Risk Metrics + Exit-Invariant Phase 3 Inner-Loop Acceleration

#### 2.1 Stacked Polars `computeBatchDualPortfolioRiskMetrics` (`libs/indicators/src/risk-performance/risk-performance.ts`)

**Public TypeScript Contract (zero Polars type leakage)**:

```ts
export interface BatchDualPortfolioRiskInput {
  readonly compoundNavSeries: readonly number[] | Float64Array;
  readonly simpleNavSeries: readonly number[] | Float64Array;
  readonly compoundDailyReturns: readonly number[] | Float64Array;
  readonly simpleDailyReturns: readonly number[] | Float64Array;
}

export interface BatchDualPortfolioRiskResult {
  readonly compoundMaxDrawdown: number;
  readonly compoundSharpe: number;
  readonly compoundSortino: number;
  readonly simpleMaxDrawdown: number;
  readonly simpleSharpe: number;
  readonly simpleSortino: number;
}
```

**Exact Algorithm & Redline 2 (Mathematical Equivalence)**:
1. Empty `items.length === 0` returns `[]`. Initialize `results` array of length `items.length` with all zeros.
2. Compute `dailyRf = annualRiskFreeRate / tradingDaysPerYear` and `sqrtTradingDays = Math.sqrt(tradingDaysPerYear)` using `DEFAULT_ANNUAL_RISK_FREE_RATE` (`0.02`) and `DEFAULT_TRADING_DAYS_PER_YEAR` (`250`).
3. For each item `v`, row budget `nLen = Math.max(cNav.length, sNav.length, cRet.length, sRet.length)`. Sum `totalRows = sum(nLen)`. If `totalRows === 0`, return `results`.
4. Pre-allocate flat columnar TypedArrays of length `totalRows`: `vid: Int32Array`, `cNav`, `sNav`, `cRet`, `sRet` (`Float64Array`), and validity masks `hasCNav`, `hasSNav`, `hasCRet`, `hasSRet` (`Uint8Array`). Pack each item contiguously into `[offset, offset + nLen)`.
5. Construct **1 single Polars `DataFrame`** directly from TypedArrays (zero `.cast(pl.Float64)`):
   - Masked NAV expressions: `cNavM = pl.when(pl.col('hasCNav')).then(pl.col('cNav')).otherwise(pl.lit(null).cast(pl.Float64))` (same for `sNavM`).
   - Running peaks per portfolio: `cPeak = cNavM.cumMax().over('vid')`, `sPeak = sNavM.cumMax().over('vid')`.
   - Drawdowns: `cDd = pl.when(pl.col('hasCNav').and(cPeak.gt(0))).then(cPeak.sub(pl.col('cNav')).div(cPeak)).otherwise(pl.lit(0.0))` (same for `sDd`).
   - Return slices: `cRetF = pl.col('cRet').filter(pl.col('hasCRet'))`, `sRetF = pl.col('sRet').filter(pl.col('hasSRet'))`.
   - Single `groupBy('vid').agg(...)`:
     - `pl.col('cDd').filter(pl.col('hasCNav')).max().alias('cMaxDd')` (and `sMaxDd`)
     - `cRetF.mean().alias('cMean')`, `cRetF.std().alias('cStd')` (**Polars default `ddof = 1`**, strictly aligned with `computeSharpeRatio`)
     - `pl.when(cRetF.lt(dailyRf)).then(cRetF.sub(dailyRf).pow(2)).otherwise(pl.lit(0.0)).mean().alias('cDown')` (**population mean `ddof = 0` over full sample `N`**, strictly aligned with `computeSortinoRatio`)
     - Symmetric expressions for `sMean`, `sStd`, `sDown`.
6. **Deterministic index mapping & exact scalar post-processing**:
   - Read `vid` column (`Int32Array`) and scatter each aggregated row to `results[vid[r]]` (immune to non-deterministic `groupBy` row order).
   - Apply the **exact shared scalar finalizers** extracted from `computeSharpeRatio` and `computeSortinoRatio`:
     - `maxDrawdown`: `navLen > 0 ? Math.max(0, rawMaxDd ?? 0) : 0` (unrounded, identical to `computeMaxDrawdown`).
     - `sharpe`: if `retLen < 2 || std === null || !Number.isFinite(std) || std <= 0 || !Number.isFinite(mean)` return `0`; else `Math.round((((mean - dailyRf) / std) * sqrtTradingDays) * RATIO_ROUNDING_SCALE) / RATIO_ROUNDING_SCALE`.
     - `sortino`: if `retLen < 2` return `0`; `downsideDev = Math.sqrt(Math.max(0, downSq ?? 0))`; if `!Number.isFinite(mean) || !Number.isFinite(downsideDev)` return `0`; if `downsideDev < SORTINO_MIN_DOWNSIDE_EPSILON` (`1e-12`) return `mean > dailyRf ? MAX_CALMAR_RATIO_CAP : 0`; else clamp `((mean - dailyRf) / downsideDev) * sqrtTradingDays` to `[-MAX_CALMAR_RATIO_CAP, MAX_CALMAR_RATIO_CAP]` and round via `Math.round(clamped * RATIO_ROUNDING_SCALE) / RATIO_ROUNDING_SCALE`.
7. **Scalar `computeMaxDrawdown` & `Float64Array` fast input**:
   - Refactor `computeMaxDrawdown(navSeries)` to run `df.select(ddExpr.max().alias(COL_MAX_DD))` directly instead of calling `computeDrawdownSeries` (which deserialized and discarded two full arrays).
   - Convert numeric inputs via `toFloat64Series(name, values)` (`values instanceof Float64Array ? pl.Series(name, values) : pl.Series(name, Float64Array.from(values))`) in `computeMaxDrawdown`, `computeSharpeRatio`, and `computeSortinoRatio` to remove redundant `.cast(pl.Float64)` FFI crossings.

#### 2.2 Allocation-Free Raw Price-Limit Predicates (`libs/market-data/src/price-limit.util.ts`)

Extract internal `isOneWordLimitDirectionRaw(open, high, low, close, prevClose, isLimitUp, securityCode, effectiveTimestampMs, securityName?, options?)` and export:
- `isOneWordLimitUpRaw(open, high, low, close, prevClose, securityCode, effectiveTimestampMs, securityName?, options?): boolean`
- `isOneWordLimitDownRaw(open, high, low, close, prevClose, securityCode, effectiveTimestampMs, securityName?, options?): boolean`

Both `isOneWordLimitUp` and `isOneWordLimitDown` delegate directly to the raw functions passing `bar.open, bar.high, bar.low, bar.close, prevClose, bar.securityCode, options?.effectiveTimestampMs ?? bar.timestamp.getTime(), securityName, options`. Zero logic duplication, zero `StrategyBar` / `Date` / `String(num)` allocation in research loops.

#### 2.3 Exit-Invariant `PrecomputedSecurityContext` & Redline 1 (Axis 1 Anti-Leakage)

**Strict Redline 1 Enforcement (Structural Type-Level Isolation)**:

`PrecomputedEntrySignal` stores **ONLY** fields determined purely by `(series, barIndex, lockedEntryConfig)` and **structurally omits `s1SlInitMode` and `initialDefensePriceLi`**:

```ts
export interface PrecomputedEntrySignal {
  readonly signalDate: string;
  readonly signalTimestampMs: number;
  readonly ruleKind: EntryRuleKind;
  readonly variantId: string;
  readonly ignitionType: IgnitionType;
  readonly priorityScore: number;
  /** Raw integer Li prices (pre-converted once; never mutated). */
  readonly signalAnchorPriceLi: Li;
  readonly entryOpenLi: Li;
  readonly entryLowLi: Li;
  readonly bodyMidLi: Li;
  readonly atr0Li: Li;
}

export interface PrecomputedSecurityContext {
  readonly securityCode: string;
  readonly evalStartDate: string;
  readonly evalEndDate: string;
  /** Inclusive bar index slice `[startIdx, endIdx]` within `series` matching `[evalStartDate, evalEndDate]`. */
  readonly startIdx: number;
  readonly endIdx: number;
  /** Length = `series.length`; 1 = blocked (suspended/invalid OHLC/one-word limit-up), 0 = tradable. */
  readonly limitUpBlocked: Uint8Array;
  /** Length = `series.length`; 1 = blocked (suspended/invalid OHLC/one-word limit-down), 0 = tradable. */
  readonly limitDownBlocked: Uint8Array;
  /** Length = `series.length`; 1 = valid OHLC & not suspended, 0 = invalid/suspended. */
  readonly hasValidOhlc: Uint8Array;
  /**
   * Length = `series.length`; non-null iff `evaluateEntryAtBar(series, d, entryConfig)` matched.
   * Strictly omits `initialDefensePriceLi` and `s1SlInitMode` so every exit variant
   * (V00, V02_S1_ENTRY_OPEN, V03_S1_BODY_MID) computes its S1 initial stop solely from `exitConfig.s1SlInitMode`.
   */
  readonly entrySignals: readonly (PrecomputedEntrySignal | null)[];
  /** Pre-resolved `dayToIndex` mapping (`Int32Array`, length = `series.length`, `-1` if outside calendar). */
  readonly calendarDayIndices?: Int32Array;
}
```

**Verification of Axis 1 (`V02_S1_ENTRY_OPEN` & `V03_S1_BODY_MID`) Stop Derivation**:
1. Inside `buildPrecomputedSecurityContext(series, entryConfig, evalStartDate, evalEndDate, calendarDayToIndex?)`:
   - Binary search `series.tradingDays` (already strictly ascending) to compute `[startIdx, endIdx]`.
   - Single pass `d = startIdx..endIdx`: compute `hasValidOhlc[d]`, `limitUpBlocked[d]`, `limitDownBlocked[d]` via `isOneWordLimitUpRaw` / `isOneWordLimitDownRaw` with `{ toleranceRatio: FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE }`; invoke `evaluateEntryAtBar(series, d, entryConfig)` once and store ONLY the 11 exit-invariant fields in `PrecomputedEntrySignal` (discarding `anchor.initialDefensePriceLi`).
2. Inside `createInitialExitStateFromSignal(signal: PrecomputedEntrySignal, config: ExitConfig, options?: InitialExitStateOptions)` (shared with `createInitialExitState` via one internal helper `deriveInitialExitState`):
   - Always computes `unifiedStopPriceLi = buildInitialDefensePriceLi({ ignitionType: signal.ignitionType, s1SlInitMode: config.s1SlInitMode, signalAnchorPriceLi: signal.signalAnchorPriceLi, entryOpenLi: signal.entryOpenLi, entryLowLi: signal.entryLowLi, bodyMidLi: signal.bodyMidLi, atr0Li: signal.atr0Li })`.
   - Consequently:
     - `V00_BASELINE` (`ENTRY_LOW_MINUS_01_ATR`) uses `max(entryLowLi - 0.1*atr0Li, signalAnchorPriceLi - 1.8*atr0Li)` (or `entryOpenLi` on `OFFENSIVE_GAP`).
     - `V02_S1_ENTRY_OPEN` (`ENTRY_OPEN`) always locks to `entryOpenLi`.
     - `V03_S1_BODY_MID` (`BODY_MID`) always locks to `bodyMidLi`.
   - Zero leakage is enforced structurally at compile time (the forbidden fields do not exist on `PrecomputedEntrySignal`).

#### 2.4 Flat-Day Zero-`BigInt` Mark-to-Market Fast Path & Direct Shared PnL Accumulation

Inside `runSingleAssetBacktest(series, entryConfig, exitConfig, options)`:
1. **Loop range**: When `precomputed` is supplied, iterate `d = precomputed.startIdx; d <= precomputed.endIdx; d += 1` (eliminating warmup/OOS scanning and per-bar string comparisons). Hoist `const allInSizer = createAllInWithBuffer(SECTOR_IGNITION_CASH_ALLOCATION_RATIO)` once outside the loop.
2. **Flat-day zero-`BigInt` fast path**:
   - Track `let cachedCashYuan = seedCashYuan;` updated ONLY when `cashLi` mutates (on buy fill or sell fill).
   - When `totalShares === 0 && position === null`:
     - `compoundNavYuan = cachedCashYuan` (exact mathematical identity: `liToYuan(cashLi + 0n * markCloseLi) === liToYuan(cashLi)`), skipping `yuanToLi(markClose)`, `BigInt(0) * markCloseLi`, and `liToYuan(compoundNavLi)`.
     - `compoundDailyReturn = prevCompoundNav > 0 ? (compoundNavYuan - prevCompoundNav) / prevCompoundNav : 0;` (strictly `0` whenever `compoundNavYuan === prevCompoundNav`, i.e., every flat non-exit day).
     - `simpleNavYuan = seedCashYuan * (1 + cumulativeClosedSimpleReturn)` and `simpleDailyReturn = seedCashYuan > 0 ? (simpleNavYuan - prevSimpleNav) / seedCashYuan : 0;` (strictly `0` on every flat non-exit day).
3. **Direct daily PnL accumulator hook (`onDailyReturn?: (dayIdx: number, compRet: number, simpRet: number) => void` or internal `pnlSink`)**:
   - When `options?.pnlAccumulator` is provided by `executeAndAggregatePartition` (where `computeRiskMetrics: false` and `tradingDays`/`compoundDailyReturns`/`simpleDailyReturns` arrays on `BacktestRunResult` are never retained):
     - Only when `compoundDailyReturn !== 0 || simpleDailyReturn !== 0`, resolve `dayIdx = precomputed.calendarDayIndices[d]` and directly update `secCompoundNav`, `dailyCompoundPnl[dayIdx]`, and `dailySimplePnl[dayIdx]`!
     - Skip allocating/pushing `tradingDays`, `compoundDailyReturns`, and `simpleDailyReturns` arrays entirely (eliminating 27M+ array pushes and 9.15M zero-check iterations in `accumulateRunDailyPnl`).
   - When `pnlAccumulator` is NOT provided (public callers and existing unit tests of `runSingleAssetBacktest`): populate `tradingDays`, `compoundDailyReturns`, `simpleDailyReturns` identically to before.
4. **Batched IS Ablation Scoring in `runPhase3ExitAblation`**:
   - Step A: Build `precomputedIsContexts` once for `partitioned.inSampleSeries` (1 pass over ~760 ETFs).
   - Step B: For all 15 IS variants, run `executePartitionPnl` (collecting `dailyCompoundPnl`, `dailySimplePnl`, `allTrades`, `tradeRuns`, and counters without calling Polars inside the loop).
   - Step C: Build `compoundNavSeries`, `simpleNavSeries`, `compoundDailyReturns`, `simpleDailyReturns` for each of the 15 variants in JS, then invoke **`computeBatchDualPortfolioRiskMetrics(batchInputs, { annualRiskFreeRate: PORTFOLIO_ANNUAL_RISK_FREE_RATE })` ONCE** for all 15 variants (`1` Polars DataFrame instead of `90`), assembling identical `BacktestPerformanceMetrics`.
   - Step D: Run Temporal OOS and Holdout OOS (each using its own `PrecomputedSecurityContext` + `pnlAccumulator`) and score both OOS portfolios in **1 single `computeBatchDualPortfolioRiskMetrics` call** (total **2 Polars DataFrames** across all of Phase 3 instead of **102**!).

---

### Decision 3 (P1-4): `MySqlPanelDataAdapter` Single-Query `O(1)` Adjacent Dedup & Two-Pass Direct TypedArray Packing

In `libs/market-data/src/panel/mysql-panel-data.adapter.ts`:

- **Applies to**: `PANEL_SOURCE_KINDS.PROVIDER` and `PANEL_SOURCE_KINDS.PRIORITY` (both execute **one** SQL query with `ORDER BY k.security_id ASC, k.timestamp ASC[, FIELD(k.source, ...)]`).
- **Unchanged**: `PANEL_SOURCE_KINDS.POLICY` (executes multiple disjoint segment queries; retains existing `deduped` + `buildRawColumnarData` path).

**Exact Two-Pass Direct Packing Algorithm**:
1. **Pass 1 (count per `secIdx` + watermark, zero heap allocations)**:
   - Maintain `countsBySec = new Int32Array(matched.length)`, `totalRows = 0`, `minTs = Infinity`, `maxTs = -Infinity`, `lastSecId = -1`, `lastTsMs = -1`.
   - Iterate `row` of `rawRows`:
     - `const securityId = Number(row[0]); const tsMs = Number(row[2]);`
     - If `securityId === lastSecId && tsMs === lastTsMs`, `continue` (duplicate lower-priority source row skipped in `O(1)` memory!).
     - Look up `sec = matchedById.get(securityId)`. If `!sec`, `continue`.
     - Update `lastSecId = securityId; lastTsMs = tsMs;`
     - `countsBySec[sec.secIdx] += 1; totalRows += 1;`
     - Update `minTs` / `maxTs`.
   - If `totalRows === 0`, return `createEmptyRawColumnarData(matchedCodes)` and empty watermark.
2. **Prefix-sum offsets (`O(S)`, preserves exact `secIdx` ascending order)**:
   - `const writePosBySec = new Int32Array(matched.length);`
   - `let cursor = 0; for (let s = 0; s < matched.length; s += 1) { writePosBySec[s] = cursor; cursor += countsBySec[s]; }`
   - Because SQL returns each `security_id`'s rows in strictly ascending `timestamp` order, placing each deduplicated row at `writePosBySec[sec.secIdx]++` yields the **exact same global `(secIdx ASC, timestampMs ASC)` order** as `rows.sort((a, b) => a.secIdx - b.secIdx || a.timestampMs - b.timestampMs)` even when DB `security_id` ordering differs from caller `securityCodes` ordering!
3. **Pass 2 (direct write into pre-allocated TypedArrays)**:
   - Allocate `timestampMs: BigInt64Array(totalRows)`, `securityCode: Array<string>(totalRows)`, `secIdx: Int32Array(totalRows)`, `open..adjFactor: Float64Array(totalRows)`, `isSuspended: Uint8Array(totalRows)`.
   - Reset `lastSecId = -1; lastTsMs = -1`. Iterate `row` of `rawRows`: repeat adjacent dedup check, write directly to `pos = writePosBySec[sec.secIdx]++`.
4. Compute watermark `${totalRows}:${minTs}:${maxTs}:1` directly from Pass 1 scalars (identical to `resolveSourceWatermark`).

---

### Decision 4 (CLI Thread Cap): `POLARS_MAX_THREADS=4`

Update `package.json`:
```json
"research:sector-ignition": "POLARS_MAX_THREADS=4 node -r ts-node/register -r tsconfig-paths/register tools/research/sector-ignition/run-sector-ignition.ts"
```
Allows callers to override via environment if desired, prevents Rayon thread oversubscription on high-core dev hosts while keeping 4-thread parallel whole-table panel compute well within budget.

---

## Risks / Trade-offs

- **[Risk] Constant non-zero return series floating-point cancellation between Polars `select().std()` and `groupBy().agg().std()`**: Empirical verification on `nodejs-polars@0.26.0` confirmed `[-0.05, -0.05, -0.05]` yields `8.5e-18` under `df.select(std)` vs exact `0` under `groupBy.agg(std)`, whereas realistic 1,450-day series match to `1.7e-18`. → **Mitigation**: Guard `std <= 1e-15` (or verify against `SORTINO_MIN_DOWNSIDE_EPSILON` / existing `risk-performance.spec.ts`) in `computeBatchDualPortfolioRiskMetrics` and cover both realistic 1,450-day series and constant-return series in `risk-performance.spec.ts`, documenting Welford exact-zero stability.
- **[Risk] `toTypedColumns()` `NaN` sentinel leaking to a caller expecting `null`**: → **Mitigation**: `toTypedColumns()` is opt-in and explicitly documented to encode missing floats as `NaN`; existing `toColumns()` remains 100% untouched emitting `null`; `sector-ignition` reads exclusively through `Number.isFinite(...)` guards, and `entry-rules.spec.ts` plain-array path remains unchanged.
- **[Risk] Unordered SQL rows in mock `PanelMysqlQueryExecutor` tests**: Some unit tests may inject mocked `queryRows` returning unsorted rows for `PROVIDER`/`PRIORITY`. → **Mitigation**: During Pass 1, assert monotonic `(securityId, timestampMs)` within each security (`if (tsMs < prevTsBySec[secIdx]) fallbackToSort = true`); if mocked input is out of order or non-contiguous per `securityId`, transparently fall back to the legacy `deduped` + `buildRawColumnarData` path so unit tests and production remain 100% safe!
- **[Risk] Magic literal check failure (`pnpm run check:magic`)**: → **Mitigation**: Hoist every numeric literal (`0`, `1`, `2`, `-1` where flagged, `1000`, `1e-12`, column names, sentinel indices) to `panel.constants.ts`, `sector-ignition.constants.ts`, or module-top `UPPER_SNAKE_CASE` constants, and gate on `pnpm run check:magic`.

---

## Zero-Drift Golden Baseline Reconciliation Protocol

Before modifying any code during `/opsx:apply`:
1. **Freeze baseline** on current workspace against local test MySQL (`13306`):
   ```bash
   mysql_server_host=127.0.0.1 mysql_server_port=13306 mysql_server_username=mist \
     mysql_server_password="<TEST_MYSQL_PASSWORD>" mysql_server_database=mist \
     pnpm research:sector-ignition -- --phase full --start 2019-01-01 \
     --oos-start 2025-01-01 --end 2026-11-06 --out-dir /tmp/baseline-before
   ```
2. **Run optimized implementation** (cold and `--cache`, 3 runs each wrapped with `/usr/bin/time -l`) into `/tmp/baseline-after` and `/tmp/baseline-after-cache`.
3. **Deterministic field-by-field diff** comparing `/tmp/baseline-before/{phase2-entry-mfe,phase3-exit-ablation}.json` against `/tmp/baseline-after/{phase2-entry-mfe,phase3-exit-ablation}.json`:
   - Integer/string/boolean fields (`closedTrades`, `coveredSecurityCount`, `securitiesWithMin15Trades`, `limitUpRejectedCount`, `limitDownDelayedCount`, `winner.config.variantId`, `winningExitConfig.variantId`, `goNoGo.verdict`, `goNoGo.gates`, `goNoGo.failedGateCodes`): **strict `===` bit-exact**.
   - 4-decimal rounded risk metrics (`compoundSharpe`, `compoundSortino`, `compoundCalmar`, `simpleSharpe`, `simpleSortino`, `simpleCalmar`, `simpleProfitFactor`, `overfittingRatio`) across all 15 ablation variants + Temporal OOS + Holdout OOS: **strict `===` (`0` diff)**.
   - Unrounded floating-point fields (`compoundTotalReturn`, `compoundAnnualizedReturn`, `compoundMaxDrawdown`, `simpleTotalReturn`, `simpleMeanTradeReturn`, `simpleMedianTradeReturn`, `averageHoldingDays`, Phase 2 MFE/MAE stats): **`Math.abs(before - after) < 1e-12`**.
   - Wall time & memory: `toTypedColumns <= 0.35s`, `Phase 3 <= 0.75s`, total wall time `<= 2.50s` (cold) / `<= 1.80s` (`--cache`), Max RSS reduced by `>= 30%`.
