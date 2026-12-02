# Design: Stage 1 Sector ETF Ignition Verification, Exit Ablation & OOS Go/No-Go Validation (SI-03, SI-04, SI-05)

## Context

Stage 0 (`S0-01 ~ S0-11`) and Stage 1 Package 1 (`SI-01`, `SI-02`) established 4-decimal `k` price storage, `etf_metadata`, `etf_daily.parquet` front-ratio ingestion, suspension propagation, and `< 1e-8` Polars operator parity inside `mist/`. This document locks the single deterministic implementation design for prerequisite shared-library fixes, **`SI-03`**, **`SI-04`**, **`SI-05`**, and the verification CLI strictly inside `mist/` while leaving frozen `mist-alpha-private/` completely untouched.

### Empirical Baseline From Local Test MySQL (`127.0.0.1:13306`, Database `mist`)

Read-only verification against `mist-test-mysql` (`127.0.0.1:13306`) established the following production-equivalent data facts:
- **`etf_metadata`**: `1,826` ETFs total (`SECTOR_ETF`: `985` across `355` distinct `tracking_index_code` values and `13` `theme_group` buckets, `list_date` spanning `2006-09-05 ~ 2026-10-16`; `BROAD_ETF`: `414`; `CROSS_BORDER_ETF`: `316`; `BOND_ETF`: `62`; `MONEY_ETF`: `30`; `COMMODITY_ETF`: `19`).
- **`k` table**: `1,639,734` rows total, 100% `period = 1440, source = 'vendor_a'`, covering `1,793` ETFs (`2009-01-05 ~ 2026-11-06`). For `SECTOR_ETF`, `959` ETFs carry `851,424` daily rows (`26` have `list_date IS NULL` and zero rows); `90.1%` of all rows carry 3–4 decimal places; `volume <= 0` row count is `0`; `k_extensions_qmt` row count is `0`.
- **5m data availability**: `k` contains **`0` rows of `period = 5`**. Raw 5m files exist on local disk (`~/股票数据/etf_5min/`, `2,791` per-ETF Parquet files with `49` bars/day including `09:30` auction) but are not yet ingested into MySQL. Stage 1 `SI-05` therefore executes v1 pure-daily validation on MySQL with explicit v1 degradations documented below, deferring MySQL 5m ingestion and v2 5m calibration to Stage 2 (`SI-13`).
- **20% STAR/ChiNext ETF empirical recall audit**: Across all `985` `SECTOR_ETF`s (`2009-01-05 ~ 2026-11-06`), `65` ETFs posted `|daily_ret| > 10.5%` after `2020-08-24` (`49` in `588/589`, `16` in `159xxx` with `科创`/`创业板` in `cname`, including all `61` ETFs exceeding `11%`; `1` pre-reform main-board ETF `159986.SZ` had a `10.67%` bar on `2020-02-26`). Testing `STAR_ETF_SECURITY_PATTERN = /^58[89]\d{3}$/` plus `CHINEXT_STAR_ETF_NAME_PATTERN = /(科创|创业板|双创)/` across all `1,826` ETFs yields **100% recall (`65/65` post-reform `SECTOR_ETF`s)** and **0 false positives** (`0` hits in `BOND_ETF`, `MONEY_ETF`, `COMMODITY_ETF`, `CROSS_BORDER_ETF`, non-`588/589/159` codes, and 10% main-board `创新药` ETFs). Three ChiNext `SECTOR_ETF`s (`159956.SZ`, `159958.SZ`, `159966.SZ`) listed in `2018–2019`, confirming mandatory `2020-08-24` date segmentation.
- **Mature liquidity universe (`listedTradingDays >= 60 && avgAmount20 >= 50_000_000`)**: `2016–2018` holds only `2 ~ 5` active `SECTOR_ETF`s; `2019–2026` spans `1,898` trading days with `388` distinct qualifying `SECTOR_ETF`s, growing from `19` distinct active tracks (`2019`) to `155` (`2026`) under `maxSecuritiesPerTrack = 1`.

### Repository Boundary Invariants

- **`libs/strategy/src/strategy-boundary.guard.spec.ts`**: scans non-spec runtime files (`!file.endsWith('.spec.ts')`) under `libs/strategy/src/` and restricts `@app/*` imports strictly to `@app/market-data`, `@app/constants`, `@app/timezone`, `@app/decimal`, `@app/indicators`, `@app/chancore`, `@app/pacore` (disallowing `@app/market-data/panel`, `mysql2`, `node:fs`, `process.env`).
- **`libs/indicators/src/indicators-boundary.guard.spec.ts`**: scans non-spec runtime files under `apps/` and `libs/` and confines `nodejs-polars` strictly to `libs/indicators/src/` and `libs/market-data/src/panel/`.
- **`libs/market-data/src/panel/panel-boundary.guard.spec.ts`**: keeps `libs/market-data/src/index.ts` free of `./panel`, `mysql2`, `nodejs-polars`, and `node:fs`.
- **`libs/strategy/src/factor/external-isolation.guard.spec.ts`**: forbids static `import`/`export` referencing `mist-alpha-private` across `libs/`, `apps/`, and `tools/`.
- **`libs/strategy/src/confidence-retirement.guard.spec.ts`**: scans all non-spec `.ts` under `libs/` (outside `libs/indicators/src/risk-performance/`), `apps/`, and `tools/strategy-dev/` for retired terms; every new file in this change MUST contain zero occurrences of the retired word.
- **`tools/audit/scan-magic-literals.mjs --check`**: scans `apps/`, `libs/`, and `tools/` (exempting `*.spec.ts` and `*.constants.ts`) with a zero-increase ratchet (`<= 2509`).

---

## Complete File Manifest

| Action | File Path | Responsibility |
| :--- | :--- | :--- |
| `[MODIFY]` | `libs/market-data/src/price-limit.util.ts` | Add `STAR_ETF_SECURITY_PATTERN`, `CHINEXT_STAR_ETF_NAME_PATTERN`, `CHINEXT_20PCT_EFFECTIVE_MS`, `FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE`, `OneWordLimitOptions`, `isChiNextOrStarEtf`, `effectiveTimestampMs`-aware `getPriceLimitRatio`/`calculatePriceLimits`, and `toleranceRatio` mode in `isOneWordLimitUp`/`isOneWordLimitDown`. |
| `[MODIFY]` | `libs/market-data/src/index.ts` | Export `STAR_ETF_SECURITY_PATTERN`, `CHINEXT_STAR_ETF_NAME_PATTERN`, `CHINEXT_20PCT_EFFECTIVE_MS`, `FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE`, `isChiNextOrStarEtf`, and type `OneWordLimitOptions`. |
| `[MODIFY]` | `libs/market-data/src/price-limit.util.spec.ts` | Unit tests for 20% STAR/ChiNext ETFs, `2020-08-24` segmentation, `创新药` non-match, and `toleranceRatio = 0.005` vs default tick-exact mode. |
| `[MODIFY]` | `libs/indicators/src/risk-performance/risk-performance.ts` | Add Polars-vectorized `computeSortinoRatio(dailyReturns, options?)`. |
| `[MODIFY]` | `libs/indicators/src/risk-performance/risk-performance.spec.ts` | Unit tests for `computeSortinoRatio` (positive excess, zero downside, short series, immutability, numerical parity against JS reference). |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/sector-ignition.types.ts` | Pure JSON contracts, structural `ResearchPanelColumns`, entry/exit configs, backtest ledger, Phase 2/3 & Go/No-Go report types. |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/sector-ignition.constants.ts` | Single source of truth for all thresholds, 23 `SECTOR_IGNITION_FEATURE_SPECS`, 12 Phase 2 variants, 15 Phase 3 ablation configs (1 baseline + 14 variants), cost defaults, IS/OOS splits, and G1–G4 thresholds (`check:magic` exempt). |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/panel-series-builder.ts` | Pure columnar slicer `buildDailySecuritySeries` and deterministic 80/20 track partitioner `partitionTrackGroups`. |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/entry-rules.ts` | `SI-03` 4 stateless entry rules, policy gap grading, anti-deep-V filter, `SL_init` anchoring, `priorityScore`. |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/entry-rules.spec.ts` | `SI-03` unit tests covering all 4 rules, gap grading, deep-V, flat limit bar, JSON round-trip, and `priorityScore`. |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/entry-mfe-evaluator.ts` | `SI-04` Phase 2 evaluator `runPhase2EntryStudy` and IS-only winner selector `selectWinningEntryVariant` (strictly 80% non-holdout IS tracks). |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/entry-mfe-evaluator.spec.ts` | `SI-04` unit tests verifying `open[T+1]` fill, limit-up exclusion, MFE/MAE exactness, anti-lookahead, and holdout isolation. |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/exit-state-machine.ts` | `SI-05` immutable S1/S2/S3 state machine (`createInitialExitState`, `evaluateDailyStopTrigger`, `evaluateDailyEodExit`, `evaluateIntraday5mBar`) with anti-optimism stop-first order and exact Track A + `EXIT_HALF` 100-share upgrade. |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/exit-state-machine.spec.ts` | `SI-05` state-machine unit tests covering S1->S2, S1->S3 direct jump, no S3 downgrade, monotonic stop, stop-before-high conflict, Track A math, `EXIT_HALF` 100-share upgrade, and 5m 09:30–09:45 window. |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/single-asset-backtester.ts` | `SI-05` 1M CNY integer-`Li` single-asset backtester (T+1 lock, front-ratio limit guards, holding `tradableMask` invariance, compound + fixed-1M simple dual metrics). |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/single-asset-backtester.spec.ts` | Backtester unit tests covering T+1 lock, limit-up reject, limit-down defer, `tradableMask` drop non-liquidation, cooldown, ETF zero stamp duty, and dual accounting. |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/ablation-and-validation.ts` | `SI-05` 7-axis / 15-config IS-only ablation runner (`runPhase3ExitAblation`) and deterministic G1–G4 Go/No-Go gate (`evaluateGoNoGoGate`). |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/ablation-and-validation.spec.ts` | Ablation and Go/No-Go gate unit tests verifying strict 80% IS isolation, blind Temporal/Holdout OOS scoring, and G1–G4 pass/fail branches. |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/index.ts` | Internal sub-barrel for `tools/research/sector-ignition/` (intentionally NOT re-exported from `libs/strategy/src/index.ts`). |
| `[NEW]` | `libs/strategy/src/research/sector-ignition/sector-ignition.e2e.spec.ts` | Offline E2E test wiring `LocalFixturePanelDataAdapter` (`@app/market-data/panel`) into `SI-03 -> SI-04 -> SI-05` plus `loadIntradayBars` 5m verification. |
| `[NEW]` | `tools/research/sector-ignition/report-renderer.ts` | Deterministic Markdown report formatter (all literals in top-level `UPPER_SNAKE_CASE` constants). |
| `[NEW]` | `tools/research/sector-ignition/run-sector-ignition.ts` | CLI runner reading `etf_metadata` + `MySqlPanelDataAdapter` (150-day warmup) and emitting JSON + Markdown artifacts to `--out-dir` (default `/tmp/mist-sector-ignition-report`); also supports `--fixture-dir` offline execution. |
| `[MODIFY]` | `package.json` | Register script `"research:sector-ignition": "node -r ts-node/register -r tsconfig-paths/register tools/research/sector-ignition/run-sector-ignition.ts"`. |

---

## Decisions

### Decision 1: 20% STAR/ChiNext ETF Price Limits & `front_ratio` One-Word Tolerance (`price-limit.util.ts`)

1. Export constants:
   - `STAR_ETF_SECURITY_PATTERN = /^58[89]\d{3}$/`
   - `CHINEXT_STAR_ETF_NAME_PATTERN = /(科创|创业板|双创)/`
   - `CHINEXT_20PCT_EFFECTIVE_MS = Date.parse('2020-08-24T00:00:00+08:00')` (`1598198400000`)
   - `FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE = 0.005`
2. Export `OneWordLimitOptions`:
   ```ts
   export interface OneWordLimitOptions {
     readonly toleranceRatio?: number;
     readonly effectiveTimestampMs?: number;
   }
   ```
3. `isChiNextOrStarEtf(securityCode: string, securityName?: string, effectiveTimestampMs?: number): boolean`:
   - Returns `false` if `!isEtfSecurity(securityCode)`.
   - Returns `true` if `STAR_ETF_SECURITY_PATTERN.test(extractSixDigitCode(securityCode))` (SSE STAR ETFs listed post-`2020-08-24`, always 20%).
   - Otherwise, if `securityName !== undefined && CHINEXT_STAR_ETF_NAME_PATTERN.test(securityName.trim())`, returns `effectiveTimestampMs === undefined || effectiveTimestampMs >= CHINEXT_20PCT_EFFECTIVE_MS`.
   - Otherwise returns `false`.
4. `getPriceLimitRatio(securityCode?: string, securityName?: string, effectiveTimestampMs?: number): number`:
   - Preserves ST (`0.05`) and BSE (`0.30`) precedence; returns `0.20` when `isChiNextOrStarMarket(securityCode) || isChiNextOrStarEtf(securityCode, securityName, effectiveTimestampMs)`; returns `0.10` otherwise.
   - `calculatePriceLimits(prevClose, securityCode?, securityName?, effectiveTimestampMs?)` passes `effectiveTimestampMs` directly to `getPriceLimitRatio`.
   - Existing calls omitting `securityName` (such as `calculatePriceLimits(1.234, '159915.SZ')`) stay `0.10`, guaranteeing 100% regression safety.
5. `isOneWordLimitUp(bar, prevClose, securityName?, options?)` and `isOneWordLimitDown(bar, prevClose, securityName?, options?)`:
   - Require `prevClose > 0` and four-price equality `bar.open === bar.close && bar.high === bar.low && bar.open === bar.high`.
   - Resolve `effectiveTs = options?.effectiveTimestampMs ?? bar.timestamp.getTime()`.
   - Resolve `tolerance = options?.toleranceRatio ?? 0`. Validate `tolerance >= 0 && Number.isFinite(tolerance)` (throw `RangeError` if negative/non-finite).
   - When `tolerance === 0`: compare exact `bar.open >= limitUp` (limit-up) and `bar.open <= limitDown` (limit-down), preserving 100% `SimulatedBroker` and `price-limit.util.spec.ts` behavior (`0.621 -> false`, `0.622 -> true`).
   - When `tolerance > 0`: resolve `limitRatio = getPriceLimitRatio(bar.securityCode, securityName, effectiveTs)`; return `(bar.open - prevClose) / prevClose >= limitRatio - tolerance` (limit-up) and `(bar.open - prevClose) / prevClose <= -(limitRatio - tolerance)` (limit-down).
   - `SI-04` (`entry-mfe-evaluator.ts`) and `SI-05` (`single-asset-backtester.ts`) ALWAYS invoke `isOneWordLimitUp` and `isOneWordLimitDown` with `{ toleranceRatio: FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE }` (`0.005`), eliminating `front_ratio` 0.001 truncation misses.

### Decision 2: Polars-Vectorized Sortino Ratio (`libs/indicators/src/risk-performance/risk-performance.ts`)

Add `computeSortinoRatio(dailyReturns: readonly number[], options?: SharpeRatioOptions): number`:
- Returns `0` when `dailyReturns.length < 2`.
- Computes `dailyRf = (options?.annualRiskFreeRate ?? DEFAULT_ANNUAL_RISK_FREE_RATE) / (options?.tradingDaysPerYear ?? DEFAULT_TRADING_DAYS_PER_YEAR)`.
- Evaluates strictly in `nodejs-polars`:
  - `meanRet = pl.col(COL_RET).mean()`
  - `downsideSqMean = pl.when(pl.col(COL_RET).lt(dailyRf)).then(pl.col(COL_RET).sub(dailyRf).pow(2)).otherwise(pl.lit(0.0)).mean()`
  - `downsideDev = Math.sqrt(Math.max(0, downsideSqMean))`
- When `downsideDev < SORTINO_MIN_DOWNSIDE_EPSILON` (`1e-12`): returns `meanRet > dailyRf ? MAX_CALMAR_RATIO_CAP : 0`.
- Otherwise computes `raw = ((meanRet - dailyRf) / downsideDev) * Math.sqrt(tradingDaysPerYear)`, clamps to `[-MAX_CALMAR_RATIO_CAP, MAX_CALMAR_RATIO_CAP]`, and rounds via `Math.round(clamped * RATIO_ROUNDING_SCALE) / RATIO_ROUNDING_SCALE`.

### Decision 3: Pure Kernel Placement, Structural Duck-Typing & `sector-ignition.e2e.spec.ts` Physical Path

1. **Pure kernel root**: `libs/strategy/src/research/sector-ignition/`.
   - Intentionally NOT re-exported from `libs/strategy/src/index.ts`; `tools/research/sector-ignition/` imports from `../../../libs/strategy/src/research/sector-ignition` (exact same pattern used by `tools/strategy-dev/{runner,server}.ts`).
   - Zero imports of `@app/market-data/panel`, `nodejs-polars`, `mysql2`, `node:fs`, `process.env`, and `mist-alpha-private`.
   - Defines pure structural interface `ResearchPanelColumns` matching `PanelColumnsView` field-for-field, enabling zero-copy pass-through of `PanelFrame.toColumns()`.
2. **Locked physical path for E2E test**: `libs/strategy/src/research/sector-ignition/sector-ignition.e2e.spec.ts`.
   - Source-verified guard exemption: `strategy-boundary.guard.spec.ts:19`, `indicators-boundary.guard.spec.ts:208`, and `confidence-retirement.guard.spec.ts:46` all filter `!file.endsWith('.spec.ts')`; `libs/strategy/tsconfig.lib.json:8` excludes `**/*spec.ts`; Jest `roots` (`apps/`, `libs/`) automatically runs it in `pnpm test:ci` and `pnpm test:coverage` with zero guard modifications.

### Decision 4: Exact 23-Feature Polars Pipeline Table (`SECTOR_IGNITION_FEATURE_SPECS`)

All 23 specs reside in `sector-ignition.constants.ts` and are structurally assignable to `readonly PanelFeatureSpec[]`, verified against `validateFeatureSpecs` (`panel-feature.engine.ts`) with zero forward references and zero lookahead:

| Stage | Alias | Spec `kind` | Exact Parameters | Downstream Consumer |
| :--- | :--- | :--- | :--- | :--- |
| Stage 1 | `ema10` | `ema` | `sourceCol: 'close', period: 10, minPeriods: 10` | SI-03 base/direction, SI-05 S2-B |
| Stage 1 | `ema12` | `ema` | `sourceCol: 'close', period: 12, minPeriods: 12` | SI-05 S2-B & S3 bias `(close - ema12)/atr20` |
| Stage 1 | `ema20` | `ema` | `sourceCol: 'close', period: 20, minPeriods: 20` | SI-03 `POCKET_PIVOT` overextension check |
| Stage 1 | `sma10` | `rolling_mean` | `sourceCol: 'close', windowSize: 10, minPeriods: 10` | SI-04 EXPMA vs SMA ablation |
| Stage 1 | `sma12` | `rolling_mean` | `sourceCol: 'close', windowSize: 12, minPeriods: 12` | SI-04 EXPMA vs SMA ablation |
| Stage 1 | `sma20` | `rolling_mean` | `sourceCol: 'close', windowSize: 20, minPeriods: 20` | SI-04 EXPMA vs SMA ablation |
| Stage 1 | `clv` | `clv` | Built-in (`high === low -> 0.5`) | SI-03 texture/gap, SI-05 S3 Track A |
| Stage 1 | `prevClose` | `shift` | `sourceCol: 'close', periods: 1` | Gap, totalGain, limit check, Stage 2 box |
| Stage 1 | `prevHigh` | `shift` | `sourceCol: 'high', periods: 1` | SI-03 `POCKET_PIVOT` direction |
| Stage 1 | `prevLow` | `shift` | `sourceCol: 'low', periods: 1` | SI-05 S3 `SL_climax`, Stage 2 lows |
| Stage 1 | `prevVol` | `shift` | `sourceCol: 'volume', periods: 1` | Stage 2 prior-bar volume baselines |
| Stage 1 | `closeLag3` | `shift` | `sourceCol: 'close', periods: 3` | SI-05 S3 3-day surge trigger |
| Stage 1 | `closeLag5` | `shift` | `sourceCol: 'close', periods: 5` | SI-05 S3 5-day surge trigger |
| Stage 2 | `atr20` | `atr` | `period: 20, initMode: 'wilder_sma'` | ATR(20) normalization across SI-03/04/05 |
| Stage 2 | `downBarMaxVol10` | `down_bar_max_volume` | `windowSize: 10, minPeriods: 10` | Strict prior `[t-10..t-1]` down-bar max vol |
| Stage 2 | `prevAvgVol20` | `rolling_mean` | `sourceCol: 'prevVol', windowSize: 20, minPeriods: 20` | Strict prior `[t-20..t-1]` avg volume |
| Stage 2 | `prevMaxVol20` | `rolling_max` | `sourceCol: 'prevVol', windowSize: 20, minPeriods: 20` | Strict prior `[t-20..t-1]` peak volume |
| Stage 2 | `prevMaxClose15` | `rolling_max` | `sourceCol: 'prevClose', windowSize: 15, minPeriods: 15` | SI-03 `MINI_BOX_BREAKOUT` upper rail |
| Stage 2 | `prevMinClose15` | `rolling_min` | `sourceCol: 'prevClose', windowSize: 15, minPeriods: 15` | SI-03 `MINI_BOX_BREAKOUT` lower rail |
| Stage 2 | `prevMinLow10` | `rolling_min` | `sourceCol: 'prevLow', windowSize: 10, minPeriods: 10` | SI-03 pullback structure check |
| Stage 2 | `prevMinLow20` | `rolling_min` | `sourceCol: 'prevLow', windowSize: 20, minPeriods: 20` | SI-03 `ABSORPTION_IGNITION` non-new-low gate |
| Stage 2 | `prevEma10` | `shift` | `sourceCol: 'ema10', periods: 1` | SI-03 EMA10 non-falling slope gate |
| Stage 2 | `prevSma10` | `shift` | `sourceCol: 'sma10', periods: 1` | SI-04 SMA10 non-falling slope gate |

Note: `listedTradingDays`, `avgAmount20`, and `tradableMask` are emitted natively by `materializePanelFrame`.

### Decision 5: SI-03 Four Stateless Entry Rules, Gap Grading & Anchor Contract (`entry-rules.ts`)

Let `atr = atr20[i]`, `body = close - open`, `totalGain = close - prevClose`, `gap = open - prevClose`, `range = high - low`, `lowerShadow = Math.min(open, close) - low`, `clvVal = clv[i]`, `ma10 = maKind === 'EMA' ? ema10 : sma10`, `prevMa10 = maKind === 'EMA' ? prevEma10 : prevSma10`, `ma20 = maKind === 'EMA' ? ema20 : sma20`.

1. **Universal Prerequisite Gates (fail-closed order)**:
   - `tradableMask[i] === true && !isSuspended[i]`
   - Finite non-null `atr > 0 && prevClose > 0 && ma10 !== null && prevMa10 !== null && ma20 !== null && downBarMaxVol10 !== null && prevAvgVol20 !== null && prevAvgVol20 > 0`
   - Reject bearish / flat close: `close <= open` -> reject `BEARISH_OR_DOJI_BAR`
   - Reject flat one-word limit bar: `high <= low` -> reject `ZERO_RANGE_FLAT_BAR`
   - Reject anti-deep-V lower shadow: `lowerShadow / range > 0.45` -> reject `DEEP_V_LOWER_SHADOW`
2. **Policy Gap Grading (`gap >= 0.50 * atr`)**:
   - When `gap >= 0.50 * atr`:
     - If `config.gapGradingMode === 'REJECT_ALL_GAPS'` -> reject `GAP_REJECTED_BY_CONFIG`.
     - If `clvVal < 0.60` -> reject `DISTRIBUTION_GAP_LONG_UPPER_SHADOW`.
     - If `totalGain > config.maxTotalGainAtr * atr` (default `3.0`) -> reject `OVEREXTENDED_GAP`.
     - If `body < 0.30 * atr || totalGain < config.minBodyAtr * atr || clvVal < config.minClv` -> reject `WEAK_GAP_THRUST`.
     - Otherwise classify `ignitionType = 'OFFENSIVE_GAP'`.
   - When `gap < 0.50 * atr`:
     - Require `body >= config.minBodyAtr * atr && clvVal >= config.minClv`.
     - Classify `ignitionType = 'NORMAL'`.
3. **Rule-Specific Gates**:
   - **`POCKET_PIVOT`** (defaults `minBodyAtr = 0.85, minClv = 0.72`):
     - Base gate: `(close - ma20) / atr <= 2.20` AND `close > ma10` AND `(ma10 >= prevMa10 || close > prevHigh)`.
     - Volume gate: `(downBarMaxVol10 > 0 && volume > downBarMaxVol10) || (downBarMaxVol10 === 0 && volume > 1.50 * prevAvgVol20)`.
   - **`LOOSE_IGNITION`** (defaults `minBodyAtr = 0.65, minClv = 0.60`):
     - Direction gate: `close > ma10`.
     - Volume gate: `(downBarMaxVol10 > 0 && volume > downBarMaxVol10) || (volume > 1.50 * prevAvgVol20)`.
   - **`MINI_BOX_BREAKOUT`** (defaults `minBodyAtr = 0.80, minClv = 0.75`):
     - Box gate: `prevMaxClose15 !== null && prevMinClose15 !== null && (prevMaxClose15 - prevMinClose15) <= 3.50 * atr && close > prevMaxClose15`.
     - Volume gate: `volume > Math.max(downBarMaxVol10, 1.30 * prevAvgVol20)`.
   - **`ABSORPTION_IGNITION`** (defaults `minBodyAtr = 0.80, minClv = 0.70`):
     - Non-crash gate: `index >= 3 && prevMinLow20 !== null && low >= prevMinLow20 && close > ma10 * 0.985`.
     - Engulfing gate over strictly prior indices `k ∈ {i - 3, i - 2, i - 1}`: at least one bar satisfies `close[k] < open[k]`; let `maxBearOpen = max(open[k])` and `minBearClose = min(close[k])` across those bearish bars; require `close >= maxBearOpen && open <= minBearClose + 0.30 * atr`.
     - Volume gate: `volume > Math.max(downBarMaxVol10, 1.20 * prevAvgVol20)`.
4. **Anchor & Priority Score**:
   - `signalAnchorPriceLi = yuanToLi(close)`, `entryOpenLi = yuanToLi(open)`, `entryLowLi = yuanToLi(low)`, `bodyMidLi = (entryOpenLi + signalAnchorPriceLi) / 2n`, `atr0Li = yuanToLi(atr)`.
   - `initialDefensePriceLi` by `s1SlInitMode` (default `'ENTRY_LOW_MINUS_01_ATR'`):
     - When `ignitionType === 'OFFENSIVE_GAP'`: locked to `config.s1SlInitMode === 'BODY_MID' ? bodyMidLi : entryOpenLi`.
     - When `ignitionType === 'NORMAL'`:
       - `'ENTRY_LOW_MINUS_01_ATR'`: `max(entryLowLi - applyRatioLi(atr0Li, 0.10), signalAnchorPriceLi - applyRatioLi(atr0Li, 1.80))`
       - `'ENTRY_OPEN'`: `entryOpenLi`
       - `'BODY_MID'`: `bodyMidLi`
   - `custom: SectorIgnitionAnchorCustom = { schema: 'sector_ignition_v1', entryOpenLi: entryOpenLi.toString(), bodyMidLi: bodyMidLi.toString(), ignitionType }` (100% pure JSON).
   - `priorityScore = 0.40 * clamp(Math.max(body, totalGain) / atr / 3.0, 0, 1) + 0.35 * clamp(volume / Math.max(downBarMaxVol10, 1) / 4.0, 0, 1) + 0.25 * clamp(clvVal, 0, 1)`.

### Decision 6: Strict 80/20 Track Partitioning & SI-04 IS-Only Entry Study (`panel-series-builder.ts`, `entry-mfe-evaluator.ts`)

1. **Deterministic Track Partition (`partitionTrackGroups`)**:
   - For every security in `seriesList`, take `key = meta.trackGroup.trim() || securityCode`.
   - Collect all unique `key` values, sort strictly by ASCII code-unit order (`a < b ? -1 : a > b ? 1 : 0`), and assign `trackIndex = 0, 1, 2, ...`.
   - Define `isHoldoutTrack = (trackIndex % 5 === 0)` (exact 20% `Security-Holdout OOS`) and `isInSampleTrack = !isHoldoutTrack` (exact 80% IS pool).
2. **Strict Anti-Leakage Boundary**:
   - **BOTH `SI-04` (`runPhase2EntryStudy` / `selectWinningEntryVariant`) AND `SI-05` (`runPhase3ExitAblation` 7-axis ablation)** consume **ONLY** securities with `isInSampleTrack === true` over `[2019-01-01, 2024-12-31]`!
   - The 20% `Security-Holdout OOS` (`isHoldoutTrack === true`, `2019-01-01 ~ 2026-11-06`) and `Temporal OOS` (`2025-01-01 ~ 2026-11-06`, all tracks) are NEVER read by any entry selection step AND NEVER read by any exit ablation step.
3. **12-Variant Phase 2 Matrix (`PHASE2_STUDY_GRID`)**:
   - 4 EMA baseline rules: `POCKET_PIVOT(EMA, clv=0.72)`, `LOOSE_IGNITION(EMA, clv=0.60)`, `MINI_BOX_BREAKOUT(EMA, clv=0.75)`, `ABSORPTION_IGNITION(EMA, clv=0.70)`.
   - 4 SMA controls: same 4 rules with `maKind = 'SMA'`.
   - 3 CLV sweep variants on `POCKET_PIVOT(EMA)`: `clv = 0.65`, `clv = 0.70`, `clv = 0.75`.
   - 1 policy gap control on `POCKET_PIVOT(EMA)`: `gapGradingMode = 'REJECT_ALL_GAPS'`.
4. **Causal Evaluation & Winner Selection**:
   - For each bar `i` in `[inSampleStartMs, inSampleEndMs]` on an IS-eligible security: evaluate `evaluateEntryAtBar`.
   - Increment `rawTriggerCount`. Enforce per-security event spacing `i - lastAcceptedIndex >= 3` (`signalGapBars = 3`).
   - Require `i + 1 < length`, `!isSuspended[i + 1]`, and `!isOneWordLimitUp(bar[i + 1], close[i], meta.cname, { toleranceRatio: 0.005 })`; failures increment `rejectedLimitUpCount` and are excluded.
   - Measure `overnightGapPct = (open[i+1] - close[i]) / close[i]`; for each `h ∈ [3, 5, 10]` with `i + h < length`, compute `forwardReturn[h] = (close[i+h] - open[i+1]) / open[i+1]`, `mfe[h] = (max_{k=i+1..i+h} high[k] - open[i+1]) / open[i+1]`, `mae[h] = (min_{k=i+1..i+h} low[k] - open[i+1]) / open[i+1]`, `mfeMaeRatio[h] = meanMfe[h] / Math.max(Math.abs(meanMae[h]), 1e-6)`, and `tailHitRate2Atr = P(mfe[10] >= 2.0 * atr[i] / open[i+1])`.
   - `selectWinningEntryVariant(reports)`: filter `executableEventCount >= 300 && coveredSecurityCount >= 30 && meanReturn5d > 0 && mfeMaeRatio5d >= 1.20`; maximize `score = meanReturn5d * mfeMaeRatio5d` (deterministic tie-break: `winRate5d` DESC -> canonical variant index ASC). If zero variants pass the filter (synthetic small test fallback flag `allowFallbackWhenBelowThreshold = false` in CLI, explicit diagnostic `NO_ELIGIBLE_ENTRY_VARIANT`), select highest `score` with `passedPhase2Gate = false`.

### Decision 7: SI-05 Pure S1/S2/S3 Exit State Machine, Exact Conflict Priority & S3 Track A Math (`exit-state-machine.ts`)

1. **Exact Daily Bar Processing Sequence (Anti-Optimism Guarantee)**:
   - **Step 0 (Day Start)**: Unlock prior-day T+1 frozen shares (`sellableShares = totalShares, frozenShares = 0`); decrement `cooldownRemainingDays` when flat; compute `limitUpBlocked = isSuspended[d] || isOneWordLimitUp(bar[d], close[d-1], meta.cname, { toleranceRatio: 0.005 })` and `limitDownBlocked = isSuspended[d] || isOneWordLimitDown(bar[d], close[d-1], meta.cname, { toleranceRatio: 0.005 })`.
   - **Step 1 (Execute Pending `d - 1` Orders at Day `d` Open — Sell First, Then Buy)**:
     - Pending `SELL`: if `limitDownBlocked`, keep `BLOCKED` and defer to `d + 1`; else fill at `applySlippageLi(yuanToLi(open[d]), 'SELL', slippageRatio)` with `calculateExecutionFeesLi`.
     - **`EXIT_HALF` 100-Share Round-Lot Floor & Auto-Upgrade Rule**:
       ```ts
       const rawHalfLots = Math.floor(Math.floor(sellableShares / 2) / LOT_SIZE);
       const halfShares = rawHalfLots * LOT_SIZE;
       const remainingShares = sellableShares - halfShares;
       const upgradedToFull = halfShares < LOT_SIZE || remainingShares < LOT_SIZE;
       const effectiveSellQty = upgradedToFull ? sellableShares : halfShares;
       ```
       When `upgradedToFull === true`, the order executes as `EXIT_FULL` (`reason = 'S3_TRACK_A_FULL_LOT_UPGRADE'`), closes the position completely, and applies cooldown; when `upgradedToFull === false`, it sells `halfShares`, allocates `accumulatedBuyFeesLi` proportionally via `BigInt(halfShares) / BigInt(totalShares)` (integer division matching `account-fold.ts`), retains `remainingShares` with `s3TrackAPartialTaken = true`, and continues to Step 2 on day `d`.
     - Pending `BUY` (only when flat and zero blocked sells): if `limitUpBlocked`, reject (`BUY_REJECTED_LIMIT_UP`); else fill at `applySlippageLi(yuanToLi(open[d]), 'BUY', slippageRatio)` with quantity from `recomputeNextBarOpenBuyQuantity({ cashLi, fillPriceLi, requestedQuantity, cashAllocationRatio: 0.95, lotSize: 100, securityCode, feeEnabled: true, feeConfig })`, set `frozenShares = qty, sellableShares = 0` (T+1 locked on day `d`), initialize `SectorIgnitionExitState` (`currentStage = 'S1'`, `unifiedStopPriceLi = anchor.initialDefensePriceLi`, `holdingTradingDays = 0`).
   - **Step 2 (Pre-Committed Intraday Stop — Runs Strictly BEFORE Any Same-Day High/Upgrade/EOD Logic)**:
     - Executes ONLY when `sellableShares > 0 && !pendingSell` and the current stage enables `INTRADAY_TOUCH`.
     - Reads strictly `prevStopLi = state.unifiedStopPriceLi` (frozen at `d - 1` EOD).
     - Priority 1 (Gap-Down): `openLi <= prevStopLi` -> if `limitDownBlocked`, defer as `BLOCKED` `pendingSell`; else immediate full exit at `applySlippageLi(openLi, 'SELL', slippageRatio)`.
     - Priority 2 (Intraday Low Touch): `openLi > prevStopLi && lowLi <= prevStopLi` -> if `limitDownBlocked`, defer as `BLOCKED` `pendingSell`; else immediate full exit at `applySlippageLi(prevStopLi, 'SELL', slippageRatio)`.
     - Even when `high[d]` sets a new peak on the same bar, Step 2 terminates the position first, preventing intra-bar optimistic bias.
   - **Step 3 (EOD State Update, One-Way Promotion & EOD Exit — Queues Order for Day `d + 1` Open)**:
     - Runs ONLY when `totalShares > 0` after Step 1 and Step 2. **NEVER inspects `tradableMask[d]`** (holding-period track-leader switch invariance).
     - Update `holdingTradingDays = isFillDay ? 0 : prevState.holdingTradingDays + 1`, `highestCloseSinceEntryLi = max(prev, closeLi)`, `highestHighSinceEntryLi = max(prev, highLi)`.
     - If current stage uses `CLOSE_CONFIRM` and `closeLi < prevState.unifiedStopPriceLi` -> queue `EXIT_FULL` (`${stage}_CLOSE_STOP`), stop Step 3.
     - **One-way stage promotion (S3 evaluated before S2, allowing `S1 -> S3` direct jump; `S3` never downgrades)**:
       - `s3Triggered = config.enableS3 && atr20 > 0 && ((closeLag3 !== null && close - closeLag3 >= 3.0 * atr20) || (closeLag5 !== null && close - closeLag5 >= 3.5 * atr20) || (closeLi - anchor.signalAnchorPriceLi >= applyRatioLi(anchor.atr0Li, 3.5)) || (ema12 !== null && close - ema12 >= 2.5 * atr20))`
       - `s2Triggered = (closeLi - anchor.signalAnchorPriceLi) >= applyRatioLi(anchor.atr0Li, 1.2)`
       - `nextStage = prevStage === 'S3' ? 'S3' : s3Triggered ? 'S3' : prevStage === 'S1' && s2Triggered ? 'S2' : prevStage`.
     - **S1 Time Stop**: if `nextStage === 'S1' && holdingTradingDays >= config.s1TimeStopDays` -> queue `EXIT_FULL('S1_TIME_STOP')`, stop Step 3.
     - **Monotonic Stop Line Update (`unifiedStopPriceLi` strictly non-decreasing)**:
       - `slFloorLi = anchor.signalAnchorPriceLi + applyRatioLi(anchor.atr0Li, 0.10)`
       - `S2`: `candidateStopLi = config.s2TrailMode === 'ATR_CHANDELIER' ? max(slFloorLi, highestHighSinceEntryLi - applyRatioLi(atr20Li, config.s2ChandelierMult)) : slFloorLi`
       - `S3`: `candidateStopLi = max(slFloorLi, prevLowLi, highestHighSinceEntryLi - applyRatioLi(atr20Li, config.s3ClimaxTrailMult))` (default `s3ClimaxTrailMult = 0.90`)
       - `S1`: `candidateStopLi = prevState.unifiedStopPriceLi`
       - `nextUnifiedStopPriceLi = max(prevState.unifiedStopPriceLi, candidateStopLi)`
     - **Stage EOD Exits (queued for `d + 1` open)**:
       - `S2` `EMA_LINE` mode: `emaRef = config.s2EmaPeriod === 10 ? ema10 : ema12`; if `emaRef !== null && close < emaRef` -> queue `EXIT_FULL('S2_EMA_BREAK')`.
       - **S3 Track A Exact Mathematical Condition**: fires ONLY when `nextStage === 'S3' && config.s3TrackAMode !== 'OFF' && !prevState.s3TrackAPartialTaken` AND BOTH predicates hold simultaneously:
         1. **Climax Volume Predicate**: `prevAvgVol20 !== null && prevAvgVol20 > 0 && ((volume >= config.s3VolumeMult * prevAvgVol20) || (prevMaxVol20 !== null && prevMaxVol20 > 0 && volume > prevMaxVol20))` (default `s3VolumeMult = 1.80`).
         2. **Stalling / Long-Upper-Shadow Distribution Candle Predicate**:
            ```ts
            const isLongUpperShadow = clv <= 0.40;
            const isNarrowStallingBar =
              atr20 > 0 &&
              Math.abs(close - open) <= 0.25 * atr20 &&
              close <= open + 0.10 * atr20;
            const isDistributionCandle = isLongUpperShadow || isNarrowStallingBar;
            ```
         - When `config.s3TrackAMode === 'FULL_EXIT'` -> queue `EXIT_FULL('S3_TRACK_A_FULL')` (`applyCooldown = true`).
         - When `config.s3TrackAMode === 'PARTIAL_HALF'` -> queue `EXIT_HALF('S3_TRACK_A_HALF')` and set `nextState.s3TrackAPartialTaken = true` (at most once per holding; 100-share upgrade handled in Step 1).
   - **Step 4 (Flat Entry Signal)**: Only when `totalShares === 0 && !pendingBuy && !pendingSell && !exitedToday && cooldownRemainingDays === 0` and `evalStartMs <= ts[d] <= evalEndMs`, evaluate locked winning entry rule and queue `pendingBuy` sized via `createAllInWithBuffer(0.95)` for `d + 1` open.
   - **Step 5 (Dual Daily NAV Mark-to-Market)**:
     - Compound NAV (`Li`): `cashLi + BigInt(totalShares) * yuanToLi(close[d])` (seed `1_000_000_000n` Li = `1_000_000` CNY).
     - Fixed-1M Simple NAV (`number` CNY): `1_000_000 * (1 + cumulativeClosedSimpleReturn + unrealizedSimpleReturn)`, preventing early-year compounding distortion.
2. **Pure 5m Observation Window Helper (`evaluateIntraday5mBar`)**:
   - Implements Day 1 gap-down `09:30–09:45` observation window (`openGapObserveActive`, updating `first15mLowLi`, deciding at `09:45` whether `closeLi < unifiedStopPriceLi || lowLi < first15mLowLi`) and regular intraday consecutive `confirmBars` 5m break counting, tested offline via `LocalFixturePanelDataAdapter.loadIntradayBars` in `sector-ignition.e2e.spec.ts`.

### Decision 8: SI-05 7-Axis Ablation Matrix & Deterministic Go/No-Go Gate (`ablation-and-validation.ts`)

1. **Baseline Exit Config (`EXIT_BASELINE`)**:
   - `s1SlInitMode = 'ENTRY_LOW_MINUS_01_ATR'`, `s1StopExecution = 'INTRADAY_TOUCH'`, `s1TimeStopDays = 2`, `s2PromoteAtr = 1.2`, `s2StopExecution = 'CLOSE_CONFIRM'`, `s2TrailMode = 'ATR_CHANDELIER'`, `s2ChandelierMult = 2.2`, `enableS3 = true`, `s3TrackAMode = 'PARTIAL_HALF'`, `s3VolumeMult = 1.8`, `s3ClimaxTrailMult = 0.9`, `s3StopExecution = 'INTRADAY_TOUCH'`, `cooldownTradingDays = 0`.
2. **15 Controlled Configs Across 7 Axes (`V00_BASELINE` + `V01..V14`, IS-Only on 80% Non-Holdout Tracks, `2019-01-01 ~ 2024-12-31`)**:
   - `V00_BASELINE`: baseline reference.
   - Axis 1 (S1 Stop): `V01_S1_CLOSE_CONFIRM`, `V02_S1_ENTRY_OPEN`, `V03_S1_BODY_MID`.
   - Axis 2 (S1 Time Stop): `V04_S1_TIME_3D` (`s1TimeStopDays = 3`).
   - Axis 3 (S2 Floor/Trail Execution): `V05_S2_INTRADAY_TOUCH`.
   - Axis 4 (S2 Trailing Method): `V06_S2_ATR_20` (`2.0`), `V07_S2_ATR_25` (`2.5`), `V08_S2_EMA10`, `V09_S2_EMA12`.
   - Axis 5 (S3 Switch & Track A Sizing): `V10_S3_OFF` (`enableS3 = false`), `V11_S3_TRACK_A_FULL`.
   - Axis 6 (S3 Track B Execution): `V12_S3_CLOSE_CONFIRM`.
   - Axis 7 (Cooldown): `V13_COOLDOWN_3D` (`3`), `V14_COOLDOWN_5D` (`5`).
   - Winner selection on 80% IS tracks: maximize equal-weight aggregate Sortino Ratio (requiring fixed-1M `profitFactor >= 1.20` and `closedTrades >= 500`; deterministic tie-break: Calmar DESC -> fixed-1M PF DESC -> variant index ASC).
3. **Blind Dual-Dimension OOS Validation**:
   - Freeze `(winningEntryConfig, winningExitConfig)` from 80% IS.
   - Run once on **Temporal OOS** (`2025-01-01 ~ 2026-11-06`, all tracks) and once on **Security-Holdout OOS** (`2019-01-01 ~ 2026-11-06`, 20% `trackIndex % 5 === 0` tracks).
4. **Deterministic Go/No-Go Gate (`evaluateGoNoGoGate`)**:
   - **G1 (Sample Breadth)**: IS securities with `>= 15` trades `>= 15`, IS total closed trades `>= 500`, Temporal OOS total closed trades `>= 150`.
   - **G2 (Positive Cross-Sector Expectancy & PF)**: Fixed-1M Simple PF `>= 1.25` (IS), `>= 1.15` (Temporal OOS), `>= 1.15` (Holdout OOS), AND mean single-trade net return `> 0` across all three partitions.
   - **G3 (Risk-Adjusted Return & Stability)**: Equal-weight aggregate daily NAV Sortino (`Rf = 2%`) `>= 0.80` (IS) and `>= 0.60` (Temporal OOS); Calmar `>= 0.50` (IS) and `>= 0.40` (Temporal OOS); `computeOverfittingRatio(isSharpe, temporalOosSharpe) >= 0.50`.
   - **G4 (Annual & Cross-Theme Breadth)**: At least `4` of `6` IS calendar years (`2019–2024`) yield positive fixed-1M net return; at least `60%` of active `themeGroup` buckets (`>= 20` IS trades) yield fixed-1M `PF > 1.0`.
   - **G5 (S3 Net Alpha Diagnostic)**: Records `V00_BASELINE` vs `V10_S3_OFF` (`deltaSortino`, `deltaProfitFactor`, `deltaMaxDrawdown`) as informational attribution.
   - Final verdict: `'GO'` iff `G1 && G2 && G3 && G4`; `'NO_GO'` otherwise with exact failed gate codes.

### Decision 9: CLI Runner, 150-Day Warmup & Magic-Literal Governance (`tools/research/sector-ignition/`)

- `tools/research/sector-ignition/run-sector-ignition.ts`:
  - Reads MySQL credentials strictly from `mysql_server_{host,port,username,password,database}` (zero hardcoded passwords).
  - Computes `warmupStartDate = subtractCalendarDays(startDate, 150)` (`2018-07-01` for `start = 2019-01-01`), guaranteeing `listedTradingDays >= 60`, `avgAmount20`, and `atr20` are warmed up on `2019-01-02`.
  - Queries `etf_metadata WHERE asset_class = 'SECTOR_ETF' ORDER BY ts_code ASC` on the shared `mysql2` pool, then loads the panel via `new MySqlPanelDataAdapter({ pool }).loadDailyPanel({ securityCodes, startDate: warmupStartDate, endDate, features: SECTOR_IGNITION_FEATURE_SPECS, tradableMask: { allowedAssetClasses: ['SECTOR_ETF'], minListedTradingDays: 60, avgAmountWindow: 20, minAvgAmount, maxSecuritiesPerTrack, requirePositiveTurnover: true }, cache: { enabled } })`.
  - Supports `--slippage` (default `0.00025`, e.g. `0.001` for stress comparison), `--phase phase2|phase3|full`, `--fixture-dir`, and `--out-dir` (default `/tmp/mist-sector-ignition-report`), writing `phase2-entry-mfe.json`, `phase3-exit-ablation.json`, and `sector-ignition-report.md`.
- **Magic-literal & hygiene plan**:
  - All numeric parameters, thresholds, string enums, and 23 feature specs live in `libs/strategy/src/research/sector-ignition/sector-ignition.constants.ts` (exempt from `scan-magic-literals.mjs`).
  - All CLI flags, default dates, SQL strings, filenames, and Markdown headings in `tools/research/sector-ignition/*.ts` live in top-level `UPPER_SNAKE_CASE` constants (exempted by `isTopLevelConstOrEnum`), guaranteeing `pnpm run check:magic` adds **0** violations.
  - Zero occurrences of the retired term across all new files, guaranteeing `confidence-retirement.guard.spec.ts` passes cleanly.

---

## Risks & Mitigations

- **Lookahead / Holdout Contamination** -> Blocked structurally: `partitionTrackGroups` splits `seriesList` before `runPhase2EntryStudy` and `runPhase3ExitAblation`; dedicated unit tests mutate holdout tracks and `>= 2025-01-01` bars and assert bit-identical IS winner outputs.
- **`front_ratio` Adjusted Limit-Price Drift** -> Blocked by `toleranceRatio = 0.005` on `isOneWordLimitUp`/`isOneWordLimitDown` while keeping default tick-exact `0` for `SimulatedBroker` regression parity.
- **V1 Pure-Daily 5m Degradation** -> Explicitly disclosed in both JSON metadata (`executionMode: 'V1_DAILY_NEXT_BAR_OPEN'`, `degradations: [...]`) and Markdown report header; pure `evaluateIntraday5mBar` stays unit-tested and ready for Stage 2 `SI-13`.
- **Coverage Ratchet (`82.72% lines / 67.9% branches`)** -> Dedicated unit specs for every module plus `sector-ignition.e2e.spec.ts` targeting `>= 90%` branch and line coverage on all new files.
