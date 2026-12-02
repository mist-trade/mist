# Design: Stage 1 Sector ETF Ignition Read-Only Attribution & Frozen Market Regime Switch Diagnostics

## Context

See [proposal.md](./proposal.md) for empirical motivation (`V14_COOLDOWN_5D` achieved `IS SimplePF = 1.62` and `Holdout OOS SimplePF = 1.49`, while `Temporal OOS 2025–2026` dropped to `SimplePF = 1.04`, causing `NO_GO` on `G2`/`G3`).

### Empirical Data & Plugin Audit Findings

1. **Frozen External Regime Plugin (`plugin.regime.shanghai-index`)**:
   - The open-source `mist/` repository contains zero `REGIME` plugins (`libs/strategy/src/factor/standard-plugins.ts`).
   - The sole bull/bear regime classifier lives in the frozen sibling plugin repository (`plugin.regime.shanghai-index`, `category: 'REGIME'`, `role: 'context'`), discoverable at runtime via `ExternalFactorPluginLoader.loadPlugins()` (`libs/strategy/src/factor/external-plugin-loader.ts`) with **zero static imports**.
   - Under frozen default parameters (`mode: 'dual_speed'`, `fastMaPeriod: 20`, `slowMaPeriod: 60`, `annualMaPeriod: 250`, `schmittThreshold: 0.02`, `schmittConfirmBars: 5`, `indexRegimeBars: 2500`, `halfLifeBars: 750`, `enableChanPivot: true`, `enableOscillationSubtype: true`), the plugin emits four states (`BULL`, `POST_BULL_OSCILLATION`, `BEAR`, `POST_BEAR_OSCILLATION`) plus `schmittState` (`'BULL' | 'BEAR'`).
   - Empirical distribution audit (`2019-01-01 ~ 2026-11-06`, `1,902` trading days): strict `regime === 'BULL'` occurs on only `10.2%` of days (`14.4%` in 2021, `23.9%` in 2025), whereas the plugin's native frozen bull-base predicate `isBullBaseRegime(regime, schmittState)` (`{BULL, POST_BULL_OSCILLATION}` vs `{BEAR, POST_BEAR_OSCILLATION}`) cleanly separates macro cycles (`2019–2021`: `81.2%` `BULL`, `2022–2024`: `28.0%` `BULL`, `2025–2026`: `85.2%` `BULL`).
   - **Causality & runtime profile**: `evaluate(context, params)` on a truncated prefix `bars[max(0, t+1-2500) .. t]` uses strictly `<= t` data (zero lookahead, zero historical repainting). Cold bar-by-bar evaluation over ~`1,900` days takes ~`45–60s` due to per-call Polars DataFrame construction inside the frozen plugin, making watermark-keyed disk caching mandatory so warm CLI runs stay within the `<= 2.50s` / `<= 1.80s` verification budget.
2. **Local Test MySQL (`127.0.0.1:13306`) Data Reality**:
   - The `k` table on `13306` holds `1,639,734` rows across `1,793` ETFs (`100%` `period = 1440, source = 'vendor_a'`, `2009-01-05 ~ 2026-11-06`, including `414` `BROAD_ETF`s) and contains **zero index rows** (`000001.SH` / `000300.SH` are not present).
   - `510300.SH` (`BROAD_ETF`, CSI 300 ETF, `list_date = 2012-05-28`) provides ~`1,605` daily bars before `2019-01-01` (`> 255` MA250+Schmitt warmup and `> 2×` decay constant `tau = 750`), is classified as `'INDEX'` by the plugin's asset classifier, and is therefore locked as the default `13306` macro proxy.

### Repository Boundary Invariants (Zero Relaxations)

- `libs/strategy/src/strategy-boundary.guard.spec.ts`: runtime files under `libs/strategy/src/` MUST NOT import `@app/market-data/panel`, `nodejs-polars`, `mysql2`, `node:fs`, or read `process.env`.
- `libs/strategy/src/factor/external-isolation.guard.spec.ts`: zero static `import`/`export` referencing private plugin repositories across `libs/`, `apps/`, and `tools/`.
- `libs/strategy/src/confidence-retirement.guard.spec.ts`: zero occurrences of retired terms in any new or modified file.
- `tools/audit/scan-magic-literals.mjs --check`: zero new magic literals (all business thresholds, strings, table headers, and defaults consolidated into `sector-ignition.constants.ts` or top-level `UPPER_SNAKE_CASE` constants).
- `mist-alpha-private/`, `libs/strategy/src/index.ts`, `PanelDataPort`, `package.json`, and `deploy/database/migrations/` remain 100% untouched.

---

## Goals / Non-Goals

### Goals
- Provide a pure JSON `MarketRegimeByDate` injection contract and a single-axis, zero-tuning causal EOD S3 gate (`s3RegimeGateMode: 'NON_BULL_ONLY'`) in `libs/strategy/src/research/sector-ignition/`.
- Compute three strictly read-only attribution tables (`2019–2026` annual breakdown, exhaustive 5-bucket exit reason distribution, and 4-config × 4-segment `BULL`/`NON_BULL` symmetric slicing) plus a deterministic symmetry falsification verdict.
- Load `plugin.regime.shanghai-index` dynamically via `ExternalFactorPluginLoader` in `tools/research/sector-ignition/regime-loader.ts`, enforce bar-by-bar truncated-prefix causality, cache by `(proxyCode, pluginVersion, barsWatermark)` (`< 5ms` warm hit), and degrade cleanly when external plugins are unavailable.

### Non-Goals
- Modifying frozen `mist-alpha-private/` source code or parameters.
- Changing Phase 2 entry selection, Phase 3 15-variant IS ablation selection, or G1–G4 `GO / NO_GO` verdicts.
- Introducing any new numeric thresholds, multi-axis regime grids, or post-hoc optimization.
- Modifying `apps/`, `package.json`, or database schemas.

---

## Complete File Manifest

| Action | File Path | Responsibility |
| :--- | :--- | :--- |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/sector-ignition.types.ts` | Add pure JSON types: `BinaryMarketRegime`, `RawMarketRegimeLabel`, `S3RegimeGateMode`, `DailyMarketRegimeEntry`, `MarketRegimeByDate`, `MarketRegimeLoadStatus`, `MarketRegimeLoadMeta`, `ExitReasonBucket`, `AnnualPerformanceRow`, `ExitReasonBucketRow`, `ExitReasonPartitionSummary`, `RegimeSegmentId`, `RegimeSliceKind`, `RegimeComparisonConfigId`, `RegimeSliceComparisonRow`, `SymmetryCheckDetail`, `SymmetryFalsificationVerdict`, `SymmetryFalsificationSummary`, `Phase3AttributionReport`; add optional `s3RegimeGateMode?: S3RegimeGateMode` on `ExitConfig`. |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/sector-ignition.constants.ts` | Add all regime/attribution constants: `S3_REGIME_GATE_MODES`, `BINARY_MARKET_REGIMES`, `RAW_MARKET_REGIME_LABELS`, `EXIT_REASON_BUCKETS`, `EXIT_REASON_TO_BUCKET_MAP`, `ATTRIBUTION_SEGMENT_IDS`, `ATTRIBUTION_SEGMENT_BOUNDS`, `REGIME_SLICE_KINDS`, `REGIME_COMPARISON_CONFIG_IDS`, `V14_S3_OFF_CONFIG`, `V14_REGIME_SWITCH_CONFIG`, `SYMMETRY_MIN_TRADES_PER_SLICE`, `SYMMETRY_VERDICTS`. |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/exit-state-machine.ts` | Extend `DailyEodExitInput` with optional `marketRegime?: BinaryMarketRegime`; gate `evaluateS3Promotion` when `config.s3RegimeGateMode === 'NON_BULL_ONLY'`; keep already-`S3` positions one-way locked without downgrade; never touch `evaluateDailyStopTrigger`. |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/exit-state-machine.spec.ts` | Unit tests covering `BULL` blocking new S3 promotion, `NON_BULL` allowing S3 promotion, mid-trade `BULL -> NON_BULL` promotion, mid-trade `NON_BULL -> BULL` keeping existing `S3` locked without downgrade, missing regime fail-closed to `NON_BULL`, and `evaluateDailyStopTrigger` ignoring day-`T` regime. |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/single-asset-backtester.ts` | Extend `SingleAssetBacktestOptions` with optional `marketRegimeByDate?: MarketRegimeByDate`; look up `marketRegimeByDate?.[dayStr]?.regime` strictly at Step 3 (EOD), never at Step 2 (intraday stop). |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/single-asset-backtester.spec.ts` | Unit tests covering end-to-end mid-trade `BULL <-> NON_BULL` transitions, Step 2 intraday stop invariance against day-`T` regime, and bit-identity when `marketRegimeByDate` is omitted or `s3RegimeGateMode === 'ALWAYS'`. |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/attribution.ts` | Pure read-only attribution engine: `classifyExitReasonBucket`, `buildExitReasonAttribution`, `buildAnnualPerformanceTable`, `buildRegimeSymmetricSlicing`, `evaluateSymmetryFalsification`, and top-level `runPhase3ReadOnlyAttribution`. |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/attribution.spec.ts` | Comprehensive unit tests covering 5-bucket exhaustive mapping (`OTHER === 0`), `EXIT_HALF` normalized PnL contribution math, annual pool separation & year-reset metrics, 4-config × 4-segment `entrySignalDate` slicing, anti-lookahead regime perturbation, and all 3 symmetry falsification verdicts. |
| `[MODIFY]` | `libs/strategy/src/research/sector-ignition/index.ts` | Re-export `./attribution` (still intentionally NOT re-exported from `libs/strategy/src/index.ts`). |
| `[NEW]` | `tools/research/sector-ignition/regime-loader.ts` | Runtime dynamic loader via `ExternalFactorPluginLoader.loadPlugins()` for `plugin.regime.shanghai-index`, MySQL proxy loader (`510300.SH` from `2009-01-01`), JSON file loader (`--regime-json`), strict bar-by-bar truncated-prefix evaluation (`max 2500` bars), `isBullBaseRegime`-equivalent binary mapping, causal `T-1` carry-forward alignment, atomic watermark-keyed JSON disk cache (`< 5ms` warm hit), and graceful degradation. |
| `[MODIFY]` | `tools/research/sector-ignition/run-sector-ignition.ts` | Parse `--regime-proxy`, `--regime-json`, `--no-regime`, `--regime-cache-dir`; invoke `loadMarketRegimeByDate` (only when Phase 3 runs and not `--no-regime`); invoke `runPhase3ReadOnlyAttribution`; emit `phase3-attribution.json`; pass attribution to `renderSectorIgnitionReport`. |
| `[MODIFY]` | `tools/research/sector-ignition/report-renderer.ts` | Add Section 1 regime disclosure lines and Section 6 (`### 6.1 Annual Performance (2019–2026)`, `### 6.2 Exit Reason Distribution`, `### 6.3 Cross-Cycle BULL vs NON_BULL Symmetric Slicing & Falsification Verdict`), degrading Section 6.3 cleanly with an explicit note when regime data is skipped/unavailable. |

---

## Decisions

### Decision 1: Pure JSON Regime Injection Contract & Zero-Leakage Architecture

All regime contracts live as pure value types in `sector-ignition.types.ts`:

```ts
export type BinaryMarketRegime = 'BULL' | 'NON_BULL';

export type RawMarketRegimeLabel =
  | 'BULL'
  | 'POST_BULL_OSCILLATION'
  | 'BEAR'
  | 'POST_BEAR_OSCILLATION'
  | 'NEUTRAL';

export type S3RegimeGateMode = 'ALWAYS' | 'NON_BULL_ONLY';

export interface DailyMarketRegimeEntry {
  readonly regime: BinaryMarketRegime;
  readonly rawRegime: RawMarketRegimeLabel;
  readonly schmittState: 'BULL' | 'BEAR';
  readonly carriedForward?: boolean;
}

export type MarketRegimeByDate = Readonly<
  Record<string, DailyMarketRegimeEntry>
>;
```

- **Rationale**: Keeps `libs/strategy/src/research/sector-ignition/` 100% pure, deterministic, and offline-testable with synthetic `MarketRegimeByDate` fixtures, passing `strategy-boundary.guard.spec.ts` and `external-isolation.guard.spec.ts` with zero exceptions.
- **Alternative Rejected**: Calling `ShanghaiRegimePlugin` inside `libs/strategy/src/research/sector-ignition/` — violates both `external-isolation.guard.spec.ts` (private plugin dependency) and `strategy-boundary.guard.spec.ts` (indirect I/O & Polars coupling).

### Decision 2: Single-Axis Prior Regime Switch & Mid-Trade EOD Causal Contract

1. **Exact EOD Gate Formula** (`exit-state-machine.ts`):
   - `ExitConfig.s3RegimeGateMode` defaults to `'ALWAYS'` when omitted.
   - Inside `evaluateDailyEodExit`:
     ```ts
     const s3GateMode = config.s3RegimeGateMode ?? S3_REGIME_GATE_MODES.ALWAYS;
     const effectiveEnableS3 =
       config.enableS3 &&
       (s3GateMode === S3_REGIME_GATE_MODES.ALWAYS ||
         input.marketRegime !== BINARY_MARKET_REGIMES.BULL);
     ```
   - `evaluateS3Promotion` receives `effectiveEnableS3` (instead of raw `config.enableS3`).
2. **Deterministic Mid-Trade Transition Semantics**:
   - **Step 2 Intraday Stop (`evaluateDailyStopTrigger`)**: NEVER reads day-`T` regime; uses strictly T-1 EOD frozen `state.currentStage` and `state.unifiedStopPriceLi`.
   - **`S1`/`S2` holding + `BULL -> NON_BULL` at T EOD**: `effectiveEnableS3` becomes `true`; if day `T` meets any S3 promotion trigger, promotes one-way to `S3`, tightens `unifiedStopPriceLi`, and evaluates Track A (queuing T+1 open sell if triggered).
   - **`S1`/`S2` holding + `NON_BULL -> BULL` at T EOD**: `effectiveEnableS3` becomes `false`; blocks new S3 promotion while preserving normal `S1 -> S2` promotion and S2 wide chandelier trail (`2.2 × ATR20` + `SL_floor`).
   - **Already-`S3` holding + `NON_BULL -> BULL` at T EOD**: **One-way lock preserved** (`state.currentStage === 'S3'` stays `'S3'`, never downgraded back to `'S2'`, `unifiedStopPriceLi` remains strictly monotonic non-decreasing, and existing S3 closeout rules finish cleanly).
   - **Missing day-`T` regime under `'NON_BULL_ONLY'`**: `input.marketRegime === undefined` evaluates `!== 'BULL'` → `true` (**fail-closed** to conservative `'NON_BULL'` S3 ON), and `missingRegimeDaysCount` is surfaced in report metadata.
3. **Matched-Cooldown Control Group**:
   - Because `V14_COOLDOWN_5D` carries `cooldownTradingDays: 5` while `V10_S3_OFF` carries `cooldownTradingDays: 0`, the read-only comparison matrix locks **four** configs:
     - `V14_COOLDOWN_5D`: `{ ...EXIT_BASELINE_CONFIG, variantId: 'V14_COOLDOWN_5D', cooldownTradingDays: 5 }`
     - `V10_S3_OFF`: `{ ...EXIT_BASELINE_CONFIG, variantId: 'V10_S3_OFF', enableS3: false, cooldownTradingDays: 0 }`
     - `V14_S3_OFF`: `{ ...EXIT_BASELINE_CONFIG, variantId: 'V14_S3_OFF', enableS3: false, cooldownTradingDays: 5 }`
     - `V14_REGIME_SWITCH`: `{ ...EXIT_BASELINE_CONFIG, variantId: 'V14_REGIME_SWITCH', cooldownTradingDays: 5, s3RegimeGateMode: 'NON_BULL_ONLY' }`
   - None of these alter `PHASE3_EXIT_ABLATION_GRID` or `runPhase3ExitAblation` winner selection.

### Decision 3: Exhaustive 5-Bucket Exit Reason Mapping & Normalized PnL Accounting

`classifyExitReasonBucket(exitReason: string): ExitReasonBucket` uses a frozen `Readonly<Record<string, ExitReasonBucket>>` map in `sector-ignition.constants.ts`:

| Canonical Bucket | Exact `BacktestTradeRecord.exitReason` Values Mapped |
| :--- | :--- |
| `S1_STOP` | `'S1_INTRADAY_GAP_STOP'`, `'S1_INTRADAY_TOUCH_STOP'`, `'S1_CLOSE_STOP'` |
| `S1_TIME_STOP` | `'S1_TIME_STOP'` |
| `S2_TRAIL` | `'S2_INTRADAY_GAP_STOP'`, `'S2_INTRADAY_TOUCH_STOP'`, `'S2_CLOSE_STOP'`, `'S2_EMA_BREAK'` |
| `S3_TRACK_A` | `'S3_TRACK_A_HALF'`, `'S3_TRACK_A_FULL'`, `'S3_TRACK_A_FULL_LOT_UPGRADE'` |
| `S3_TRACK_B` | `'S3_INTRADAY_GAP_STOP'`, `'S3_INTRADAY_TOUCH_STOP'`, `'S3_CLOSE_STOP'` |
| `OTHER` | Any unmapped string (e.g. `'INTRADAY_STOP_LIMIT_DOWN_DEFERRED'`, `'EOD_EXIT'`) — asserted `=== 0` in tests and explicitly flagged in the report if `> 0` |

- **Normalized PnL Contribution (`simplePnlContribPct`)**: For each partition, compute `totalQtyByEntry[securityCode + '|' + entryDate] = sum(t.quantity)` (matching `computeSimpleProfitFactorFromTrades`), then weight each closed leg by `w_t = t.quantity / totalQtyByEntry`. Bucket contribution is `sum(w_t * t.netReturn)` (expressed in single-slot simple return %) alongside raw `totalNetPnlYuan = sum(liToYuan(BigInt(t.netPnlLi)))`. This prevents `S3_TRACK_A_HALF` partial legs from being double-counted at 100% notional and avoids division-by-zero when net portfolio PnL approaches zero.

### Decision 4: Three Read-Only Attribution Tables & Symmetry Falsification Standard

All three tables are computed by pure functions in `libs/strategy/src/research/sector-ignition/attribution.ts` using `computeBatchDualPortfolioRiskMetrics(..., { annualRiskFreeRate: 0 })` for zero-drift vectorized risk scoring:

1. **Table 6.1 — Annual Performance (`2019–2026`, Locked Winning Exit Config)**:
   - Evaluates `2019–2024` strictly on `IS (80% Tracks)` and `2025–2026` strictly on `Temporal OOS (All Tracks)` (disclosing the exact `Pool` column per row to prevent silent pool mixing).
   - For each calendar year `Y`:
     - Slice daily PnL arrays (`dailyCompoundPnl`, `dailySimplePnl`) to `day.slice(0, 4) === Y`, reset starting capital to `PORTFOLIO_REFERENCE_SLOTS * seedCashYuan` at the start of year `Y`, and compute `CompRet`, `MaxDD`, `Sharpe`, `Sortino` via batched Polars scoring.
     - Assign closed trades to year `Y` by `exitDate.slice(0, 4) === Y` (realized-year accounting aligned with daily realized PnL; footnote discloses cross-year holdings).
     - `BullDays%`: ratio of year `Y` trading days with `marketRegimeByDate[day]?.regime === 'BULL'` (or `null` rendered as `N/A` when regime is absent).
   - Columns: `| Year | Pool | BullDays% | Trades | WinRate | SimplePF | MeanTradeRet | CompRet | MaxDD | Sharpe | Sortino |`.

2. **Table 6.2 — Exhaustive 5-Bucket Exit Reason Distribution (Locked Winning Exit Config)**:
   - Computed independently across three partitions: `IS (80% Tracks)`, `Temporal OOS (All Tracks)`, and `Holdout OOS (20% Tracks)`.
   - Columns: `| Partition | ExitBucket | Trades | TradeShare% | WinRate | MeanTradeRet | AvgHoldDays | TotalNetPnlYuan | SimplePnlContrib |`.
   - Always includes an audit summary line confirming `OTHER` bucket count (`0` expected).

3. **Table 6.3 — Cross-Cycle `BULL` vs `NON_BULL` Symmetric Slicing (4 Configs × 4 Segments × 3 Slices)**:
   - **Segments**:
     - `IS_2019_2021`: `partitioned.inSampleSeries`, `2019-01-01 ~ 2021-12-31`
     - `IS_2022_2024`: `partitioned.inSampleSeries`, `2022-01-01 ~ 2024-12-31`
     - `HOLDOUT_OOS`: `partitioned.holdoutSeries`, `inSampleStartDate ~ endDate`
     - `TEMPORAL_OOS`: `partitioned.allSeries`, `oosStartDate ~ endDate`
   - **Configs**: `V14_COOLDOWN_5D`, `V10_S3_OFF`, `V14_S3_OFF`, `V14_REGIME_SWITCH`.
   - **Slices**:
     - `ALL`: full segment portfolio (`Trades`, `WinRate`, `SimplePF`, `MeanTradeRet`, `SimplePnlContrib`, `CompRet`, `MaxDD`, `Sortino`).
     - `BULL`: trades where `marketRegimeByDate[t.entrySignalDate]?.regime === 'BULL'` (**strictly `entrySignalDate`**, eliminating endogeneity/survivorship bias from `exitDate` classification). Reports `Trades`, `WinRate`, `SimplePF`, `MeanTradeRet`, `SimplePnlContrib`, and `DailySimpleRetContrib` (sum of `simpleDailyReturns[d]` on `BULL` calendar days); non-contiguous `CompRet`/`MaxDD`/`Sortino` are `null` (rendered `'-'`).
     - `NON_BULL`: trades where `marketRegimeByDate[t.entrySignalDate]?.regime !== 'BULL'` (includes `'NON_BULL'` and fail-closed missing dates), identical column structure.
   - **Deterministic Symmetry Falsification Standard (`evaluateSymmetryFalsification`)**:
     - Minimum sample guard: `SYMMETRY_MIN_TRADES_PER_SLICE = 20` on each of the four evaluated slices (`IS_2019_2021/BULL`, `TEMPORAL_OOS/BULL`, `HOLDOUT_OOS/BULL`, `IS_2022_2024/NON_BULL`). If any slice has `< 20` trades → verdict `'INCONCLUSIVE_INSUFFICIENT_SAMPLES'`.
     - Four prior directional checks (zero parameter degrees of freedom):
       1. `IS_BULL_SYMMETRY`: `IS_2019_2021 / BULL`: `V14_REGIME_SWITCH.simpleProfitFactor >= V14_COOLDOWN_5D.simpleProfitFactor`
       2. `TEMPORAL_OOS_BULL_SYMMETRY`: `TEMPORAL_OOS / BULL`: `V14_REGIME_SWITCH.simpleProfitFactor >= V14_COOLDOWN_5D.simpleProfitFactor`
       3. `HOLDOUT_OOS_BULL_SYMMETRY`: `HOLDOUT_OOS / BULL`: `V14_REGIME_SWITCH.simpleProfitFactor >= V14_COOLDOWN_5D.simpleProfitFactor`
       4. `IS_NON_BULL_S3_RETENTION`: `IS_2022_2024 / NON_BULL`: `V14_REGIME_SWITCH.simpleProfitFactor > V14_S3_OFF.simpleProfitFactor`
     - Verdict: `'SYMMETRIC_SUPPORTED'` iff all 4 checks pass; otherwise `'FALSIFIED_IS_OOS_DIVERGENCE'` (explicitly rejects the macro-regime explanation as non-symmetric / overfit).

### Decision 5: Causal Truncated-Prefix Regime Loader, Watermark Cache & Graceful Degradation (`tools/research/sector-ignition/regime-loader.ts`)

1. **Dynamic Discovery & Graceful Degradation**:
   - Invokes `ExternalFactorPluginLoader.loadPlugins()` and locates `plugin.id === 'plugin.regime.shanghai-index'`.
   - If `--no-regime` is set → returns `{ regimeByDate: undefined, meta: { status: 'SKIPPED_BY_FLAG', ... } }`.
   - If the plugin is not discovered (absent or unbuilt private bundle, or `ExternalFactorPluginLoader` disabled in CI) → logs one warning and returns `{ regimeByDate: undefined, meta: { status: 'DEGRADED_PLUGIN_UNAVAILABLE', ... } }` without throwing.
2. **Macro Proxy Bar Resolution**:
   - Priority 1 (`--regime-json <path>`): reads local JSON array (or `{ bars }` / `{ data }`), normalizes `{ timestamp, open, high, low, close, volume }` sorted strictly ascending by `timestampMs`, deduplicates identical timestamps, and validates non-empty array.
   - Priority 2 (MySQL default `--regime-proxy <code>`, default `'510300.SH'`): calls `adapter.loadDailyPanel({ securityCodes: [proxyCode], startDate: new Date('2009-01-01T00:00:00+08:00'), endDate: new Date(`${endDate}T23:59:59+08:00`), period: PERIOD_MINUTES['1d'] })` (no `tradableMask`, no extra features). If `frame.rowCount === 0`, degrades cleanly with `status: 'DEGRADED_PROXY_MISSING'`.
3. **Bar-by-Bar Truncated-Prefix Causal Evaluation (Zero Lookahead)**:
   - Frozen plugin parameters:
     ```ts
     const FROZEN_REGIME_PLUGIN_PARAMS = Object.freeze({
       mode: 'dual_speed',
       macroIndexCode: proxyCode,
       useSelfSeries: false,
       enableOscillationSubtype: true,
     });
     ```
   - For each proxy bar index `i` with `evalStartDate <= dayStr <= evalEndDate`:
     - Construct `prefix = bars.slice(Math.max(0, i + 1 - 2500), i + 1)` (strictly `<= bars[i]`, never accessing `i + 1`).
     - Construct `FactorContext` with `securityId: 0`, `securityCode: proxyCode`, `timestamp: bars[i].timestamp`, `period: 1440`, `attributes: new Map([['series.' + proxyCode + '.1440', prefix]])`.
     - Call `await plugin.evaluate(context, FROZEN_REGIME_PLUGIN_PARAMS)` exclusively through the public `FactorPlugin` contract.
     - Map `opinion.evidence` identically to the frozen `isBullBaseRegime(regime, schmittState)` function:
       - `rawRegime` ∈ `{'BULL', 'POST_BULL_OSCILLATION'}` → `'BULL'`
       - `rawRegime` ∈ `{'BEAR', 'POST_BEAR_OSCILLATION'}` → `'NON_BULL'`
       - fallback (`'NEUTRAL'` or missing) → `schmittState === 'BULL' ? 'BULL' : 'NON_BULL'`.
   - **Causal `T-1` Carry-Forward**: Align over the union ETF trading calendar `[evalStartDate, evalEndDate]`. Any trading day missing from the proxy bar list inherits the latest strictly earlier proxy day (`carriedForward: true`, counted in `carriedForwardDaysCount`); days preceding the first available proxy evaluation are omitted (`missingRegimeDaysCount`, fail-closed to `'NON_BULL'`).
4. **Watermark-Keyed Disk Cache Protocol (`< 5ms` Warm Hit)**:
   - Cache directory: `--regime-cache-dir` (default `path.join(os.tmpdir(), 'mist-regime-cache')`).
   - Watermark digest (`computeBarsWatermark`): SHA-256 hex over `proxyCode`, `plugin.version`, `evalStartDate`, `evalEndDate`, `FROZEN_REGIME_PLUGIN_PARAMS`, and every bar's `${tsMs}:${open}:${high}:${low}:${close}` in `bars` (any price/adjustment/row-count change immediately invalidates the cache).
   - Cache file: `regime-${sanitizedProxyCode}-${plugin.version}-${watermark.slice(0, 16)}.json` containing `{ schemaVersion: 'sector_ignition_regime_cache_v1', proxyCode, pluginId, pluginVersion, watermark, evalStartDate, evalEndDate, loadedBarsCount, rawEntriesByDate }`.
   - Atomic persistence (`writeFileSync(tmpPath)` + `renameSync(tmpPath, finalPath)`); corrupt or schema-mismatched files are ignored and recomputed cleanly.
   - Carry-forward alignment against the current ETF calendar runs in-memory on both cold and cached paths (`< 1ms`), so the cache key remains independent of ETF universe filters (`--min-avg-amount`, `--max-per-track`).

---

## Risks / Trade-offs

- **[Risk] Cold regime evaluation takes ~45–60s on first run (`1,900` Polars calls inside frozen plugin)** → **Mitigation**: Watermark-keyed JSON disk cache hits in `< 5ms` on all subsequent runs; `--no-regime` bypasses regime evaluation completely so core Phase 2 + Phase 3 benchmarks stay strictly `<= 2.50s` cold / `<= 1.80s` `--cache`.
- **[Risk] `510300.SH` (`2012-05-28` list date) has ~`1,605` bars on `2019-01-01` vs full `2,500`-bar `000001.SH` history** → **Mitigation**: `1,605` bars exceeds `MA250` warmup (`6.4×`) and decay constant `tau = 750` (`2.14×`, tail weight `< 12%`), AND `--regime-json <path>` allows zero-code cross-verification against `000001_1d.json` to audit proxy sensitivity.
- **[Risk] `V14_COOLDOWN_5D` (`cooldown=5`) vs `V10_S3_OFF` (`cooldown=0`) confounds S3 effect with cooldown** → **Mitigation**: Explicitly include `V14_S3_OFF` (`enableS3: false, cooldown=5`) as the matched-cooldown control in Table 6.3 and in `IS_NON_BULL_S3_RETENTION`.
- **[Risk] External private plugin unavailable in public CI** → **Mitigation**: Pure kernel unit tests use deterministic synthetic `MarketRegimeByDate` objects; `regime-loader.ts` degrades cleanly with `DEGRADED_PLUGIN_UNAVAILABLE` and zero exit errors when `ExternalFactorPluginLoader.loadPlugins()` yields no matching plugin.
- **[Risk] `check:magic` ratchet failure from new table headers, year bounds, or reason strings** → **Mitigation**: All numeric thresholds, date bounds, bucket maps, config IDs, and Markdown templates live exclusively in `sector-ignition.constants.ts` or top-level `UPPER_SNAKE_CASE` constants.

---

## Migration Plan

Purely additive research-tool and offline attribution change. Zero database migrations, zero production service restarts, and zero modifications to frozen `mist-alpha-private/` or existing JSON report fields (`phase2-entry-mfe.json`, `phase3-exit-ablation.json`). Rollback consists solely of reverting the change commit.
