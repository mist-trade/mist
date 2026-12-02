# Proposal: Stage 1 Sector ETF Ignition Read-Only Attribution & Frozen Market Regime Switch Diagnostics

## Why

Empirical verification of Stage 1 Sector ETF Ignition (`SI-05`) on local test MySQL (`13306`, `951` `SECTOR_ETF`s across `2019-01-01 ~ 2026-11-06`) showed strong in-sample (`80% IS`: `SimplePF = 1.62`, `Sortino = 1.93`) and security-holdout (`20% Holdout OOS`: `SimplePF = 1.49`, `Sortino = 1.11`) performance under `V14_COOLDOWN_5D`, yet `Temporal OOS` (`2025-01-01 ~ 2026-11-06`) degraded to `SimplePF = 1.04`, `Sortino = 0.37`, causing deterministic `NO_GO` on `G2` and `G3`.

Without calendar-year breakdown, exhaustive exit-reason PnL attribution, and cross-cycle bull/non-bull regime slicing, it is impossible to tell whether `2025–2026` degradation stems from S3 climax harvesting cutting strong bull trends prematurely (falsifiable via symmetry against `2019–2021` IS bull vs `2022–2024` IS bear/choppy markets) or from structural alpha decay. Adding strictly read-only attribution tables and a single-axis, zero-tuning prior regime switch diagnostic powered by the frozen external `REGIME` plugin (`plugin.regime.shanghai-index`) answers this question rigorously without mutating frozen private plugins, Phase 2/3 selection, or G1–G4 Go/No-Go verdicts.

## What Changes

Deliver a strictly additive, read-only attribution and regime-switch diagnostic extension entirely inside `mist/` (zero modifications to frozen `mist-alpha-private/`, zero changes to Phase 2/3 winner selection or G1–G4 gate verdicts, zero guard relaxations):

- **Pure Regime Injection Contract & Single-Axis EOD S3 Gate (`libs/strategy/src/research/sector-ignition/`)**:
  - Define pure JSON contracts (`BinaryMarketRegime`, `RawMarketRegimeLabel`, `DailyMarketRegimeEntry`, `MarketRegimeByDate`, `S3RegimeGateMode`) and exhaustive 5-bucket exit attribution, annual breakdown, and 4-segment × regime comparison report types in `sector-ignition.types.ts` and `sector-ignition.constants.ts` (zero imports of `@app/market-data/panel`, `nodejs-polars`, or external plugins).
  - Add optional `s3RegimeGateMode?: 'ALWAYS' | 'NON_BULL_ONLY'` (default `'ALWAYS'`) on `ExitConfig`, optional `marketRegime?: BinaryMarketRegime` on `DailyEodExitInput`, and optional `marketRegimeByDate?: MarketRegimeByDate` on `SingleAssetBacktestOptions`.
  - Enforce strict causal mid-trade regime switching: intraday stops (`evaluateDailyStopTrigger`) MUST NOT inspect day-`T` regime; day-`T` EOD (`evaluateDailyEodExit`) gates **only** new S3 promotion (`evaluateS3Promotion`) when `s3RegimeGateMode === 'NON_BULL_ONLY'` (`BULL` disables S3 promotion and keeps S2 wide chandelier trail; `NON_BULL` enables S3); positions already in `S3` remain one-way locked without downgrade and preserve monotonic `unifiedStopPriceLi`.
- **Pure Read-Only Attribution Engine (`libs/strategy/src/research/sector-ignition/attribution.ts`)**:
  - Compute three read-only diagnostic tables over existing `DailySecuritySeries`, `lockedEntryConfig`, and `winningExitConfig`:
    1. **Annual Performance Table (`2019–2026`)**: calendar-year metrics (`Pool`, `BullDays%`, `Trades`, `WinRate`, `SimplePF`, `MeanTradeRet`, `CompRet`, `MaxDD`, `Sharpe`, `Sortino`) clearly disclosing `IS (80% Tracks)` vs `Temporal OOS (All Tracks)` pools.
    2. **Exhaustive 5-Bucket Exit Reason Attribution Table**: maps every concrete `exitReason` into `S1_STOP`, `S1_TIME_STOP`, `S2_TRAIL`, `S3_TRACK_A`, `S3_TRACK_B` (with `OTHER === 0` invariant) reporting trades, share, win rate, mean return, average holding days, total net PnL, and normalized simple PnL contribution across `IS`, `Temporal OOS`, and `Holdout OOS`.
    3. **Cross-Cycle `BULL` vs `NON_BULL` Symmetric Slicing Table**: compares four locked configs—`V14_COOLDOWN_5D` (S3 ON, cooldown=5), `V10_S3_OFF` (S3 OFF, cooldown=0), `V14_S3_OFF` (S3 OFF, cooldown=5, matched-cooldown control), and `V14_REGIME_SWITCH` (S3 `NON_BULL_ONLY`, cooldown=5)—across four segments (`2019–2021` IS Bull, `2022–2024` IS Bear/Range, `20% Holdout OOS`, `2025–2026` Temporal OOS) and three slices (`ALL`, `BULL`, `NON_BULL`) classified strictly by `entrySignalDate` regime, together with a deterministic symmetry falsification summary.
- **Causal Regime Loader, Disk Cache & Report Extension (`tools/research/sector-ignition/`)**:
  - Add `regime-loader.ts` using `ExternalFactorPluginLoader.loadPlugins()` to dynamically discover `plugin.regime.shanghai-index` (zero static private imports), evaluate strictly bar-by-bar truncated daily prefixes (`max 2500` bars ending at day `T`, zero lookahead) with frozen plugin parameters (`mode: 'dual_speed'`, `useSelfSeries: false`, `enableOscillationSubtype: true`), and map outputs via the frozen `isBullBaseRegime` equivalence (`{BULL, POST_BULL_OSCILLATION} -> 'BULL'`, `{BEAR, POST_BEAR_OSCILLATION} -> 'NON_BULL'`).
  - Default macro proxy for local `13306` MySQL (ETF-only `k` table) to `510300.SH` loaded from `2009-01-01`; support `--regime-proxy <code>`, `--regime-json <path>` (for offline `000001_1d.json` cross-verification), and `--no-regime`.
  - Persist deterministic `MarketRegimeByDate` JSON cache keyed by `(proxyCode, pluginVersion, barsWatermark)` (warm hit `< 5ms`) and degrade gracefully (skipping regime slicing while still emitting Tables 6.1 and 6.2) when external plugins are unavailable, unbuilt, or disabled.
  - Extend `run-sector-ignition.ts` and `report-renderer.ts` to emit `phase3-attribution.json` and append Section 6 (Tables 6.1–6.3) to `sector-ignition-report.md` without altering existing Sections 1–5 metrics or verdicts.

## Capabilities

### New Capabilities

<!-- None: this change extends the existing `sector-etf-ignition-verification` capability with read-only attribution and regime diagnostics. -->

### Modified Capabilities

- `sector-etf-ignition-verification`: Add pure `MarketRegimeByDate` injection and single-axis causal EOD S3 regime gate (`NON_BULL_ONLY` without S3 downgrade), pure read-only attribution computation (2019–2026 annual breakdown, exhaustive 5-bucket exit distribution, and 4-config × 4-segment `BULL`/`NON_BULL` symmetric slicing), and cached runtime-discovered macro regime loading (`510300.SH` default proxy, `--regime-proxy`, `--regime-json`, `--no-regime`) with graceful degradation when external plugins are absent.

## Non-goals

- Zero modifications to frozen `mist-alpha-private/` (all regime plugin parameters and logic remain 100% untouched).
- Zero changes to Phase 2 entry selection, Phase 3 15-variant IS ablation grid, or G1–G4 `GO / NO_GO` verdicts.
- Zero post-hoc parameter tuning of S1/S2/S3 thresholds or regime plugin thresholds.
- Zero modifications to `libs/strategy/src/index.ts`, `PanelDataPort`, or database schema/migrations.
- Zero relaxation of any repository guard (`external-isolation`, `strategy-boundary`, `indicators-boundary`, `panel-boundary`, `confidence-retirement`, `check:magic`).

## Impact

- Planned implementation targets (deferred to `/opsx:apply` in a subsequent coding session):
  - `libs/strategy/src/research/sector-ignition/{sector-ignition.types.ts,sector-ignition.constants.ts,exit-state-machine.ts,exit-state-machine.spec.ts,single-asset-backtester.ts,single-asset-backtester.spec.ts,attribution.ts,attribution.spec.ts,index.ts}`
  - `tools/research/sector-ignition/{regime-loader.ts,run-sector-ignition.ts,report-renderer.ts}`
- Performance impact: core Phase 2 + Phase 3 execution (`<= 2.50s` cold / `<= 1.80s` `--cache`) stays preserved; cached `MarketRegimeByDate` lookup adds `< 5ms` and `--no-regime` bypasses regime evaluation completely.
- CI safety: when external plugins are disabled or absent (e.g. public CI), `regime-loader.ts` degrades cleanly with zero errors while all unit/E2E/guard tests run strictly offline on synthetic `MarketRegimeByDate` fixtures.
