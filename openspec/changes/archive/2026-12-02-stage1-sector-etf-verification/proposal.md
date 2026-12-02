# Change: Stage 1 Sector ETF Ignition Verification, Exit Ablation & OOS Go/No-Go Validation (SI-03, SI-04, SI-05)

## Why

Stage 0 (`S0-01 ~ S0-11`) and Stage 1 Package 1 (`SI-01`, `SI-02`) delivered 4-decimal ETF storage, `etf_metadata`, `etf_daily.parquet` front-ratio ingestion, and `< 1e-8` Polars panel operator parity inside `mist/`. Before committing Stage 2 engineering effort to `libs/portfolio-engine` (`S2-01 ~ S2-11`), `v1.6-portfolio-engine.md` (`S1-01`) and the Sector ETF strategy spec (`SI-03 ~ SI-05`) require rigorous single-asset cross-sector alpha validation on real 10-year `SECTOR_ETF` history.

Audit of `mist/` and live test MySQL (`127.0.0.1:13306`, 985 `SECTOR_ETF`s / 959 with 851,424 daily rows across `2009-01-05 ~ 2026-11-06`, 0 rows of 5m data) surfaced four concrete blockers:
1. **20% STAR/ChiNext ETF price-limit gap & front-ratio truncation risk**: `libs/market-data/src/price-limit.util.ts` treats all ETFs as 10% limit, yet 65 `SECTOR_ETF`s (`49` in `588/589`, `16` in `159xxx` ChiNext/Double-STAR) empirically exceeded `10.5%` post-`2020-08-24`, and `front_ratio` scaling can cause `0.001` truncation misses on exact limit-price comparisons.
2. **Missing vectorized Sortino ratio**: `libs/indicators/src/risk-performance/risk-performance.ts` provides Sharpe/Calmar/MaxDD/OverfittingRatio but lacks Polars-vectorized `computeSortinoRatio`, which is the primary risk-adjusted metric required by `SI-05`.
3. **Pure verification kernel & OOS hygiene**: `mist-alpha-private/` is frozen at v2.0; `SI-03 ~ SI-05` must land cleanly in `mist/` with zero private-repo coupling, strict pure/IO separation, zero lookahead (`T` close signal -> `T+1` open fill, intraday stop evaluated before same-day high/upgrade), and strict 80% IS / 20% Holdout OOS isolation across both entry selection (`SI-04`) and exit ablation (`SI-05`).
4. **5m data scope**: Because test MySQL contains daily bars only, `SI-05` executes v1 pure-daily validation with explicit documented degradations while unit-testing the pure 5m observation-window state transition helper offline via `LocalFixturePanelDataAdapter.loadIntradayBars`.

## What Changes

Execute prerequisite shared-library fixes plus atomic tasks **`SI-03`**, **`SI-04`**, **`SI-05`**, and the verification CLI strictly inside `mist/` (zero modifications to frozen `mist-alpha-private/`):

- **Prerequisite Shared Primitives**:
  - Extend `libs/market-data/src/price-limit.util.ts` with `STAR_ETF_SECURITY_PATTERN` (`/^58[89]\d{3}$/`), `CHINEXT_STAR_ETF_NAME_PATTERN` (`/(科创|创业板|双创)/`), `CHINEXT_20PCT_EFFECTIVE_MS` (`2020-08-24T00:00:00+08:00`), `isChiNextOrStarEtf`, `effectiveTimestampMs`-aware `getPriceLimitRatio` / `calculatePriceLimits`, and `OneWordLimitOptions.toleranceRatio` on `isOneWordLimitUp` / `isOneWordLimitDown` (`0.005` front-ratio tolerance mode while keeping default `0` tick-exact compatibility).
  - Add Polars-vectorized `computeSortinoRatio` in `libs/indicators/src/risk-performance/risk-performance.ts` and re-export from `@app/indicators`.
- **SI-03 (Contracts, 23-Feature Spec & 4 Stateless Entry Rules)**:
  - Add pure research kernel under `libs/strategy/src/research/sector-ignition/` (NOT re-exported from `libs/strategy/src/index.ts`, zero `@app/market-data/panel` and zero `nodejs-polars` runtime imports via structural `ResearchPanelColumns`), implementing pure-JSON contracts, 23-feature Polars spec definitions, policy gap grading, anti-deep-V guard, `priorityScore`, `EntryAnchorEnvelope`, and all 4 candidate entry rules (`POCKET_PIVOT`, `LOOSE_IGNITION`, `MINI_BOX_BREAKOUT`, `ABSORPTION_IGNITION`).
- **SI-04 (Phase 2 Entry MFE/MAE Study & IS-Only Winner Selection)**:
  - Implement `runPhase2EntryStudy` and `selectWinningEntryVariant` evaluating 12 controlled variants (4 rules × EMA/SMA, `POCKET_PIVOT` CLV sweep `0.65/0.70/0.75`, gap-grading ablation) strictly on the 80% non-holdout IS tracks (`trackIndex % 5 !== 0`, `2019-01-01 ~ 2024-12-31`) using `open[T+1]` fills with front-ratio one-word limit-up exclusion.
- **SI-05 (S1/S2/S3 Pure Exit State Machine, 100W Single-Asset Backtester, 7-Axis Ablation & OOS Go/No-Go Gate)**:
  - Implement immutable `exit-state-machine.ts` (anti-optimism daily stop-first ordering, one-way S1/S2/S3 promotion, monotonic `unifiedStopPriceLi`, exact S3 Track A climax-volume + stalling-candle math, `EXIT_HALF` 100-share floor with automatic `EXIT_FULL` upgrade when either half `< 100`, plus pure `evaluateIntraday5mBar` for offline 5m verification).
  - Implement `single-asset-backtester.ts` (fixed 1M RMB seed, integer `Li` accounting reusing `fees.ts`/`money.ts`/`sizing.ts`, T+1 freeze, holding `tradableMask` non-liquidation invariant, compound + fixed-1M simple dual metrics) and `ablation-and-validation.ts` (7-axis IS-only ablation on 80% tracks, blind Temporal OOS `2025-01-01 ~ 2026-11-06` and blind 20% Holdout OOS `2019-01-01 ~ 2026-11-06`, deterministic G1–G4 `GO / NO_GO` gate).
  - Add offline end-to-end integration test `libs/strategy/src/research/sector-ignition/sector-ignition.e2e.spec.ts` wired to `LocalFixturePanelDataAdapter`.
- **CLI Verification Runner**:
  - Add `tools/research/sector-ignition/{run-sector-ignition,report-renderer}.ts` and `package.json` script `research:sector-ignition`, connecting `MySqlPanelDataAdapter` with 150-calendar-day warmup lead to test MySQL (`13306`) and outputting structured JSON + Markdown reports to a deletable temp directory.

## Capabilities

### New Capabilities

- `sector-etf-ignition-verification`: Stage 1 single-asset Sector ETF ignition research kernel (`SI-03` entry rules, `SI-04` IS-only MFE/MAE evaluator, `SI-05` S1/S2/S3 exit state machine, 100W dual-accounting backtester, 7-axis ablation, blind Temporal/Holdout OOS Go/No-Go gate, offline fixture E2E, and MySQL verification CLI).

### Modified Capabilities

- `trading-engine`: Extend `price-limit.util.ts` for 20% STAR/ChiNext ETF price limits segmented at `2020-08-24` and optional `toleranceRatio` front-ratio one-word limit-up/down detection while preserving tick-exact defaults.
- `indicators-core`: Add Polars-vectorized `computeSortinoRatio` to `@app/indicators` risk-performance primitives.

## Non-goals

- Zero modifications to frozen `mist-alpha-private/`.
- Zero changes to `PanelDataPort`, `MySqlPanelDataAdapter`, `LocalFixturePanelDataAdapter`, `libs/strategy/src/index.ts`, or database migrations.
- Zero relaxation of any existing boundary guard (`indicators-boundary`, `panel-boundary`, `strategy-boundary`, `external-isolation`, `confidence-retirement`, `check:magic`).
- Deferring MySQL 5m ingestion and v2 5m execution calibration (`SI-13`), QMT `runtime_etf` bridge (`SI-06`), `EtfSentinelSnapshot` (`SI-07`), and `libs/portfolio-engine` (`Stage 2`) to dedicated subsequent changes.

## Impact

- Modified files: `libs/market-data/src/{price-limit.util.ts,price-limit.util.spec.ts,index.ts}`, `libs/indicators/src/risk-performance/{risk-performance.ts,risk-performance.spec.ts}`, `package.json`.
- New files: `libs/strategy/src/research/sector-ignition/*` (pure kernel + unit tests + `sector-ignition.e2e.spec.ts`), `tools/research/sector-ignition/{run-sector-ignition.ts,report-renderer.ts}`.
- All existing CI gates (`typecheck`, `lint:check`, `check:magic`, all boundary guards, `test:ci`, `test:coverage`) remain green with zero regression.
