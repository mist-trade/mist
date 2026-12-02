# sector-etf-ignition-verification Specification

## Purpose

TBD - created by archiving change stage1-sector-etf-verification. Update Purpose after archive.

## Requirements

### Requirement: Pure Sector Ignition Contracts And Four Stateless Entry Rules (SI-03)
The research kernel under `libs/strategy/src/research/sector-ignition/` SHALL define pure-JSON contracts, a 23-feature Polars spec table, policy gap grading, an anti-deep-V lower-shadow filter, `priorityScore`, `EntryAnchorEnvelope`, and four stateless entry rules (`POCKET_PIVOT`, `LOOSE_IGNITION`, `MINI_BOX_BREAKOUT`, `ABSORPTION_IGNITION`) without importing `@app/market-data/panel`, `nodejs-polars`, or `mist-alpha-private`.

#### Scenario: Four entry rules evaluate normal ignition, offensive gap, distribution gap, deep-V, and flat limit bars deterministically
- **WHEN** `evaluateEntryAtBar` evaluates synthetic bars under `POCKET_PIVOT`, `LOOSE_IGNITION`, `MINI_BOX_BREAKOUT`, and `ABSORPTION_IGNITION`
- **THEN** valid `NORMAL` ignitions MUST anchor `SL_init = max(entryLow - 0.1 * atr0, close - 1.8 * atr0)` and `OFFENSIVE_GAP` ignitions (`gap >= 0.5 * atr`, `close > open`, `clv >= minClv`, `totalGain <= 3.0 * atr`) MUST tighten `SL_init` to `entryOpen`
- **AND** bearish/distribution gaps (`close <= open` or high-gap with `clv < 0.60`), deep-V lower-shadow bars (`lowerShadow / range > 0.45`), suspended/untradable bars, and flat one-word limit bars (`high === low`) MUST be rejected deterministically
- **AND** `priorityScore` MUST lie in `[0, 1]` and `EntryAnchorEnvelope.custom` MUST round-trip losslessly via `JSON.stringify` / `JSON.parse`

### Requirement: Phase 2 Entry MFE/MAE Evaluator Strictly Isolates 80 Percent IS Tracks (SI-04)
`runPhase2EntryStudy` and `selectWinningEntryVariant` SHALL evaluate 12 controlled variants (4 rules × EMA/SMA, `POCKET_PIVOT` CLV sweep, and gap-grading control) strictly on the 80% non-holdout IS tracks (`trackIndex % 5 !== 0`). Forward returns and MFE/MAE over `[3, 5, 10]` trading days SHALL anchor on `open[T+1]`, excluding suspended or front-ratio limit-up bars.

#### Scenario: Causal next-bar open forward evaluation and IS-only winner selection prevent lookahead and holdout leakage
- **WHEN** `runPhase2EntryStudy` runs across a multi-track panel partitioned by `partitionTrackGroups` (`trackIndex % 5 === 0` holdout vs `trackIndex % 5 !== 0` IS)
- **THEN** every forward return, `MFE_h`, `MAE_h`, and `overnightGapPct` MUST anchor on `open[T+1]`, rejecting entries where bar `T+1` is suspended or triggers `isOneWordLimitUp(..., { toleranceRatio: 0.005 })`
- **AND** mutating bars on holdout tracks (`trackIndex % 5 === 0`) or timestamps `>= 2025-01-01` MUST NOT change the selected winning entry variant
- **AND** mutating bars strictly after index `T` on an IS security MUST NOT alter the set of signals triggered at or before index `T`

### Requirement: Pure S1/S2/S3 Exit State Machine With Anti-Optimism Priority And Exact Track A Math (SI-05)
`exit-state-machine.ts` SHALL implement immutable S1/S2/S3 transitions with strict daily execution order: pre-committed `prevUnifiedStopPriceLi` intraday trigger runs before any same-day high update, stage promotion (`S1 -> S2`, `S1 -> S3`, `S2 -> S3` one-way, monotonic stop line), S1 time stop, or S3 Track A exit. `EXIT_HALF` SHALL floor to 100-share lots and auto-upgrade to `EXIT_FULL` whenever either resulting side is below 100 shares.

#### Scenario: Same-day stop-before-high anti-optimism rule and monotonic stop line hold
- **WHEN** a T+1 unlocked position has `prevUnifiedStopPriceLi = 1.000` and day `d` prints `open = 1.020`, `high = 1.150`, `low = 0.995`, `close = 1.120` under `INTRADAY_TOUCH`
- **THEN** `evaluateDailyStopTrigger` MUST fire first and exit at `1.000` minus slippage without promoting the stage or raising the stop line from `high = 1.150`
- **AND** when `low > prevUnifiedStopPriceLi`, EOD stage promotion MUST evaluate `S3` before `S2`, MUST NOT downgrade `S3`, and MUST enforce `nextUnifiedStopPriceLi >= prevUnifiedStopPriceLi`

#### Scenario: S3 Track A climax math and EXIT_HALF 100-share round-lot upgrade execute exactly
- **WHEN** an `S3` position with `s3TrackAPartialTaken === false` observes climax volume (`volume >= 1.8 * prevAvgVol20` or `volume > prevMaxVol20`) combined with stalling distribution (`clv <= 0.40` or `abs(close - open) <= 0.25 * atr20 && close <= open + 0.10 * atr20`) under `PARTIAL_HALF`
- **THEN** with `sellableShares = 500`, it MUST queue `200` shares (`floor(floor(500 / 2) / 100) * 100`), retain `300` shares, and set `s3TrackAPartialTaken = true` so subsequent Track A bars do not repeat partial sells
- **AND** with `sellableShares = 100` (where `halfShares < 100` or `remainingShares < 100`), it MUST automatically upgrade to `EXIT_FULL` (`100` shares) with zero odd-lot residue

#### Scenario: Offline 5m observation window and consecutive break helper verifies v2 contract
- **WHEN** `evaluateIntraday5mBar` receives Day 1 gap-down 5m bars (`09:35`, `09:40`, `09:45`) and regular intraday 5m break bars
- **THEN** it MUST defer liquidation during `09:30–09:45` while tracking `first15mLowLi`, trigger urgent exit at `09:45` if `closeLi < unifiedStopPriceLi` or `lowLi < first15mLowLi`, and require `confirmBars` consecutive closes below `unifiedStopPriceLi` thereafter

### Requirement: Single-Asset 100W Backtester, 7-Axis Ablation And Blind OOS Go/No-Go Gate (SI-05)
`single-asset-backtester.ts` and `ablation-and-validation.ts` SHALL simulate each ETF independently in integer `Li` (`fees.ts`/`sizing.ts`) with T+1 locks, front-ratio limit guards, holding `tradableMask` non-liquidation, and compound/simple dual metrics. The 7-axis ablation SHALL stay confined to 80% IS tracks, followed by blind Temporal/Holdout OOS evaluation and deterministic G1–G4 `GO / NO_GO` grading.

#### Scenario: Active holding is never force-liquidated on tradableMask track-leader switch and limit-down sells defer cleanly
- **WHEN** an ETF enters via `tradableMask[T] === true`, fills at `open[T+1]`, loses its #1 track rank (`tradableMask[d] === false`) on day `T+2`, and encounters one-word limit-down on an exit signal day
- **THEN** losing `tradableMask` MUST NOT trigger forced liquidation; the position MUST continue its S1/S2/S3 lifecycle normally
- **AND** one-word limit-down (`isOneWordLimitDown(..., { toleranceRatio: 0.005 })`) or suspension MUST defer the sell order as `BLOCKED` to the next tradable bar open

#### Scenario: 7-axis ablation stays confined to 80 percent IS tracks and evaluates blind OOS Go/No-Go gates
- **WHEN** `runPhase3ExitAblation` executes all 15 controlled ablation configs (1 baseline + 14 single-axis variants) and evaluates `evaluateGoNoGoGate`
- **THEN** ablation selection MUST consume only the 80% non-holdout tracks over `2019-01-01 ~ 2024-12-31`, then evaluate the frozen winner once on Temporal OOS (`2025-01-01 ~ 2026-11-06`) and once on 20% Holdout OOS (`2019-01-01 ~ 2026-11-06`)
- **AND** `verdict` MUST equal `'GO'` if and only if G1 (sample breadth), G2 (fixed-100W PF and positive expectancy across IS/Temporal OOS/Holdout OOS), G3 (Sortino, Calmar, `OverfittingRatio >= 0.50`), and G4 (IS annual positive rate `>= 4/6` and theme PF breadth `>= 60%`) all pass

### Requirement: Offline Fixture E2E And MySQL Verification CLI Runner
`sector-ignition.e2e.spec.ts` under `libs/strategy/src/research/sector-ignition/` SHALL verify the full `LocalFixturePanelDataAdapter` -> `SI-03` -> `SI-04` -> `SI-05` pipeline (including `loadIntradayBars`) without relaxing any boundary guard. `tools/research/sector-ignition/run-sector-ignition.ts` (`pnpm research:sector-ignition`) SHALL query `etf_metadata` and `MySqlPanelDataAdapter` with 150-day warmup and emit JSON + Markdown reports.

#### Scenario: Offline fixture end-to-end test runs through LocalFixturePanelDataAdapter with zero DB and zero guard relaxation
- **WHEN** `sector-ignition.e2e.spec.ts` loads synthetic multi-track `SECTOR_ETF` daily and 5m fixtures via `LocalFixturePanelDataAdapter` with `SECTOR_IGNITION_FEATURE_SPECS` and `allowedAssetClasses: ['SECTOR_ETF']`
- **THEN** `frame.toColumns()` MUST pass directly into `buildDailySecuritySeries`, `runPhase2EntryStudy`, and `runPhase3ExitAblation` without runtime adapters or type casts
- **AND** all repository boundary guards (`strategy-boundary`, `indicators-boundary`, `panel-boundary`, `external-isolation`, `confidence-retirement`) MUST pass unchanged

#### Scenario: CLI runner loads 150-day warmup from MySQL and writes structured JSON and Markdown artifacts
- **WHEN** `pnpm research:sector-ignition -- --phase full --start 2019-01-01 --oos-start 2025-01-01 --end 2026-11-06 --out-dir /tmp/mist-sector-ignition-report` executes against test MySQL (`13306`) using environment credentials
- **THEN** it MUST query `MySqlPanelDataAdapter.loadDailyPanel` starting at `2018-07-01` (150 calendar days prior to `2019-01-01`) so `listedTradingDays >= 60` and `ATR(20)` are warmed up on `2019-01-02`
- **AND** it MUST write `phase2-entry-mfe.json`, `phase3-exit-ablation.json`, and `sector-ignition-report.md` (explicitly documenting v1 daily 5m degradations and `GO / NO_GO` verdict) and close the MySQL pool in `finally`
