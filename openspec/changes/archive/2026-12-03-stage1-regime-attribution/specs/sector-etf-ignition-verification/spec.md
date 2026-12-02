## ADDED Requirements

### Requirement: Pure Market Regime Injection And Single-Axis Causal EOD S3 Gate
The `sector-ignition` research kernel SHALL accept optional pure JSON `MarketRegimeByDate` (`'BULL' | 'NON_BULL'`) and `ExitConfig.s3RegimeGateMode` (`'ALWAYS' | 'NON_BULL_ONLY'`). Intraday stops SHALL ignore day-`T` regime. Under `'NON_BULL_ONLY'`, day-`T` EOD SHALL disable new S3 promotion on `'BULL'` days while keeping existing `S3` positions one-way locked with monotonic stops and zero private-repo imports.

#### Scenario: Intraday stop ignores day-T regime while EOD gates only new S3 promotion without downgrading S3
- **WHEN** `runSingleAssetBacktest` runs with `s3RegimeGateMode: 'NON_BULL_ONLY'` across holdings that experience `BULL -> NON_BULL` and `NON_BULL -> BULL` transitions
- **THEN** `evaluateDailyStopTrigger` MUST rely strictly on T-1 frozen `currentStage` and `unifiedStopPriceLi` without inspecting day-`T` regime
- **AND** on a `'BULL'` EOD bar, `S1`/`S2` positions MUST NOT promote to `S3`, whereas an already-`S3` position MUST stay locked in `S3` with non-decreasing `unifiedStopPriceLi`
- **AND** when `marketRegimeByDate` is omitted or missing a date under `'NON_BULL_ONLY'`, EOD MUST fail closed to `'NON_BULL'` (S3 enabled) while preserving bit-identity under `'ALWAYS'`

### Requirement: Pure Read-Only Annual And Five-Bucket Exit Attribution
The research kernel SHALL compute read-only calendar-year performance (`2019–2026`, preserving `IS` vs `Temporal OOS` pools) and an exhaustive 5-bucket exit distribution (`S1_STOP`, `S1_TIME_STOP`, `S2_TRAIL`, `S3_TRACK_A`, `S3_TRACK_B`, `OTHER === 0`) reporting trades, win rate, mean return, and normalized PnL contribution without altering Phase 2/3 winners or G1–G4 verdicts.

#### Scenario: Annual breakdown and exhaustive five-bucket exit attribution match ledger totals exactly
- **WHEN** `runPhase3ReadOnlyAttribution` evaluates locked `winningExitConfig` across `IS (80% Tracks)`, `Temporal OOS (All Tracks)`, and `Holdout OOS (20% Tracks)`
- **THEN** the annual table MUST separate `2019–2024` (`IS`) from `2025–2026` (`Temporal OOS`), reset annual reference capital per year, and align trade counts by `exitDate` year
- **AND** every closed leg MUST map into `S1_STOP`, `S1_TIME_STOP`, `S2_TRAIL`, `S3_TRACK_A`, or `S3_TRACK_B` with `OTHER === 0` and exact `EXIT_HALF` quantity-normalized PnL contribution sums

### Requirement: Cross-Cycle Bull Versus Non-Bull Symmetric Regime Slicing
The research kernel SHALL compare `V14_COOLDOWN_5D`, `V10_S3_OFF`, `V14_S3_OFF` (`cooldown=5`), and `V14_REGIME_SWITCH` across `2019–2021` IS, `2022–2024` IS, `20% Holdout OOS`, and `2025–2026` Temporal OOS over `ALL`, `BULL`, and `NON_BULL` slices classified strictly by `entrySignalDate` regime, emitting a deterministic symmetry falsification verdict without post-hoc parameter tuning.

#### Scenario: Symmetric slicing classifies trades causally by entrySignalDate and emits deterministic falsification verdicts
- **WHEN** `buildRegimeSymmetricSlicing` evaluates all four locked configs across the four segments with a synthetic `MarketRegimeByDate`
- **THEN** each trade MUST be bucketed into `BULL` or `NON_BULL` strictly by `entrySignalDate` regime (mutating regimes after `entrySignalDate` MUST NOT alter its slice assignment)
- **AND** `evaluateSymmetryFalsification` MUST return `'SYMMETRIC_SUPPORTED'` only when `BULL` slices in `2019–2021`, `Temporal OOS`, and `Holdout OOS` favor `V14_REGIME_SWITCH` over `V14_COOLDOWN_5D` and `2022–2024 NON_BULL` retains S3 advantage over `V14_S3_OFF` (returning `'INCONCLUSIVE_INSUFFICIENT_SAMPLES'` below `20` trades/slice or `'FALSIFIED_IS_OOS_DIVERGENCE'` otherwise)

### Requirement: Causal Cached Macro Regime Loader And Report Rendering
The verification CLI SHALL load `plugin.regime.shanghai-index` via `ExternalFactorPluginLoader`, evaluate causal truncated daily prefixes (`510300.SH` default from `2009-01-01`, with `--regime-proxy`, `--regime-json`, `--no-regime`) under frozen `isBullBaseRegime` semantics, cache results by bars watermark (`< 5ms` warm hit), degrade cleanly when plugins are absent, and render Section 6 in `sector-ignition-report.md`.

#### Scenario: CLI regime loader caches truncated-prefix evaluations and degrades cleanly without private plugins
- **WHEN** `tools/research/sector-ignition/run-sector-ignition.ts` runs against `13306` MySQL, `--regime-json`, `--no-regime`, or an environment with external plugins disabled
- **THEN** each trading day `T` MUST be evaluated strictly on `bars[max(0, t+1-2500) .. t]` with frozen `dual_speed` + `enableOscillationSubtype: true` parameters, caching results atomically by `(proxyCode, pluginVersion, barsWatermark)` so warm cache hits finish in `< 5ms`
- **AND** missing external plugins or `--no-regime` MUST degrade cleanly (skipping Table 6.3 while still writing `phase3-attribution.json` and Section 6.1–6.2 in `sector-ignition-report.md`) with zero static private imports and zero guard regressions
