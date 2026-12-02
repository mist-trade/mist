# indicators-core Specification

## Purpose
Define the pure `@app/indicators` computation core: stateless series calculations and anchor
observations for MACD/KDJ/RSI/ADX/ATR/DualMA, unit-force aggregation from the MACD histogram, public
endpoint delegation and confinement of the `technicalindicators` dependency.

## Requirements

### Requirement: Indicator Computation Core Shall Provide Stateless Series Calculations

`@app/indicators` SHALL expose stateless pure functions `computeMacdSeries`, `computeKdjSeries`,
`computeRsiSeries`, `computeAdxSeries`, `computeAtrSeries` and `computeDualMaSeries` implemented strictly via
`nodejs-polars` native vectorized expressions without JavaScript imperative calculation loops. Each series function
SHALL accept `readonly number[]` inputs, SHALL NOT mutate them, SHALL have no I/O, no
Nest/TypeORM/environment dependency, and SHALL produce deterministic output with `{begIndex, ...arrays}`
TA-Lib-style alignment where `out[i] === in[i + begIndex]`. The fixed default parameters SHALL remain
MACD(12,26,9 EMA), KDJ(9,3,3), RSI(14), ADX(14), ATR(14) and DualMA(13,60). An empty or insufficient input
SHALL return empty output arrays with `begIndex` equal to the input length (no error).

#### Scenario: A caller computes a full indicator series
- **WHEN** a caller supplies an ordered OHLC or close series
- **THEN** the corresponding `compute*Series` function MUST return `{ begIndex, ...series arrays }`
- **AND** each series array MUST contain only valid values aligned to the input by `begIndex`
- **AND** the calculation MUST evaluate using Polars vectorized expressions (`ewmMean`, `rollingMean`, `rollingMin`, `rollingMax`, `diff`, `shift`) without JavaScript imperative calculation loops
- **AND** the output MUST be deterministic and the inputs MUST NOT be mutated

#### Scenario: A caller passes a read-only array
- **WHEN** a caller passes a `readonly number[]` (including a derived or frozen view) to a series
  function
- **THEN** the function MUST accept it without mutation of the caller's array

#### Scenario: A caller uses the fixed default parameters
- **WHEN** a caller invokes a series function without parameter overrides
- **THEN** the calculation MUST use MACD(12,26,9 EMA), KDJ(9,3,3), RSI(14), ADX(14), ATR(14) and
  DualMA(13,60) respectively

### Requirement: Indicator Computation Core Shall Provide Anchor Observations

`@app/indicators` SHALL expose stateless pure functions `computeMacdObservation(closes, opts?)` and
`computeKdjObservation(high, low, close, opts?)` where `opts.windowSize` is optional. Each returns the
trailing scalar observation (`{line, signal, histogram}` / `{k, d, j}`) of the exact-catalog-window
calculation over the supplied input. When `opts.windowSize` is provided the input length SHALL equal it,
otherwise the function SHALL throw `IndicatorInputError`. A non-finite trailing value SHALL throw
`IndicatorValueError`. For identical input and parameters the observation SHALL equal the trailing value
of the corresponding series result, and each function SHALL have no I/O, no Nest/TypeORM/environment
dependency, SHALL NOT mutate its inputs and SHALL be deterministic.

#### Scenario: A caller obtains an anchor observation
- **WHEN** a caller supplies an ordered window of closes (or OHLC triples) ending at the anchor of
  interest
- **THEN** `computeMacdObservation` / `computeKdjObservation` MUST return the trailing scalar observation
- **AND** the observation MUST equal the trailing value of the corresponding `compute*Series` result for
  the same input and parameters

#### Scenario: A caller enforces an exact window
- **WHEN** a caller supplies `opts.windowSize` and the input length differs from it
- **THEN** the function MUST throw `IndicatorInputError`

#### Scenario: The trailing observation is not finite
- **WHEN** the input window is too short to produce a finite trailing value
- **THEN** the function MUST throw `IndicatorValueError`

### Requirement: Public Indicator Endpoints Shall Delegate To The Pure Core

The public Indicator HTTP endpoints (`POST /v1/indicators/macd|kdj|rsi`) SHALL compute their output by
delegating to the `@app/indicators` series functions through the existing `IndicatorService` methods
(thin conversion only: DTO validation, numeric coercion, delegation, assembly), and the HTTP response
contract (series arrays, `begIndex` semantics, `nbElement`) MUST NOT change. The `IndicatorService`
methods `runADX`, `runDualMA` and `runATR` SHALL also delegate to the pure core while preserving their
existing signatures and behavior.

#### Scenario: The public MACD endpoint delegates to the pure function
- **WHEN** `IndicatorService.runMACD` computes MACD for `POST /v1/indicators/macd`
- **THEN** it MUST delegate to `computeMacdSeries`
- **AND** the HTTP response contract (macd/signal/histogram values and `begIndex` semantics) MUST NOT change

#### Scenario: The public KDJ and RSI endpoints delegate to the pure functions
- **WHEN** `IndicatorService.runKDJ` or `IndicatorService.runRSI` computes output for
  `POST /v1/indicators/kdj|rsi`
- **THEN** each MUST delegate to the corresponding `compute*Series` function
- **AND** the HTTP response contract MUST NOT change

#### Scenario: The endpoint response is aligned to the K series
- **WHEN** a public MACD/KDJ/RSI endpoint produces its response array
- **THEN** it MUST return one entry per input K bar with `formatIndicator` NaN alignment for warm-up
  positions
- **AND** the delegated series values MUST preserve the current HTTP contract identically

#### Scenario: The KDJ endpoint uses the catalog parameters
- **WHEN** `IndicatorService.runKDJ` computes KDJ for `POST /v1/indicators/kdj`
- **THEN** it MUST delegate with the core default parameters `(9,3,3)`
- **AND** the historical controller override `period: 14` MUST be removed as a deliberate API
  behaviour fix (the only public API output change of this change)

#### Scenario: A legacy no-route method delegates
- **WHEN** `IndicatorService.runADX`, `runDualMA` or `runATR` is invoked by any caller
- **THEN** it MUST delegate to the corresponding series function
- **AND** its method signature and returned shape MUST NOT change

### Requirement: The Indicator Dependency Shall Be Confined To The Core

The legacy `technicalindicators` package SHALL remain uninstalled. Direct `nodejs-polars` imports (including subpaths) SHALL be confined exclusively to two authorized directories: `libs/indicators/src/` and `libs/market-data/src/panel/`. All other libraries and applications SHALL consume indicator math through `@app/indicators` pure functions without depending on Indicator HTTP APIs.

#### Scenario: The repository is scanned for the indicator dependency
- **WHEN** all `libs/**` and `apps/**` non-spec TypeScript sources are scanned for math library imports
- **THEN** no source file MUST import `technicalindicators`
- **AND** only files under `libs/indicators/src/` or `libs/market-data/src/panel/` MUST contain imports of `nodejs-polars` or `nodejs-polars/*`
- **AND** files under `apps/**`, `libs/strategy/**`, and non-panel `libs/market-data/src/` MUST remain forbidden from importing `nodejs-polars`

#### Scenario: A runtime consumes indicator values without the public Indicator HTTP API
- **WHEN** a backtest or realtime consumer needs indicator values
- **THEN** it MAY import `@app/indicators` directly
- **AND** it MUST NOT depend on the public Indicator HTTP API for indicator computation

### Requirement: Indicator Computation Core Shall Aggregate Unit Force From MACD Histogram

`@app/indicators` SHALL expose a stateless `computeUnitForces(histogram, begIndex, kTimes, units)`
pure function that computes one force value per unit, where a unit's force is the sum of valid
histogram values over the K indices whose times fall inside the unit's `[startTime, endTime]` interval
(positions before `begIndex` are invalid and skipped). A unit with no valid in-interval histogram
value SHALL receive force 0. The function SHALL have no I/O, no Nest/TypeORM/environment dependency
and SHALL NOT mutate its inputs.

#### Scenario: A caller aggregates unit force over an interval
- **WHEN** a caller supplies a histogram aligned to K times and units with start/end times
- **THEN** `computeUnitForces` MUST return one force per unit in the same order
- **AND** each force MUST be the sum of valid histogram values over the unit's K interval
- **AND** units entirely inside the warm-up (before `begIndex`) MUST receive force 0
- **AND** the inputs MUST NOT be mutated

### Requirement: Indicator Computation Core Shall Provide Pure Mathematical Time-Series Alpha Primitives (Series and Observation Dual Views)

The `@app/indicators` library SHALL expose stateless pure functions for 8 time-series alpha primitives under both full-series (`compute*Series`) and trailing-observation (`compute*Observation`) contracts:
1. `computeTsRankSeries` and `computeTsRankObservation`
2. `computeTsArgMaxSeries` and `computeTsArgMaxObservation`
3. `computeTsArgMinSeries` and `computeTsArgMinObservation`
4. `computeDecayLinearSeries` and `computeDecayLinearObservation`
5. `computeRollingCorrSeries` and `computeRollingCorrObservation`
6. `computeRollingStdSeries` and `computeRollingStdObservation`
7. `computeTsDeltaSeries` and `computeTsDeltaObservation`
8. `computeTsDelaySeries` and `computeTsDelayObservation`

Each `compute*Series` function SHALL return `{ begIndex, values }` where `begIndex` marks the leading warm-up positions and each output value aligns to the input by `values[i] === input[i + begIndex]`. Each `compute*Observation` function SHALL return the scalar numerical result evaluated strictly at the trailing window ending at the input's last element. Each function SHALL accept `readonly number[]` inputs, SHALL NOT mutate caller arrays, SHALL produce deterministic output without I/O or environment dependencies, and SHALL throw `IndicatorInputError` on invalid parameters (such as non-positive or non-integer window sizes, or mismatched dual-series lengths). When the input length is strictly less than the required window, each series function SHALL return `{ begIndex: input.length, values: [] }` without error, and each observation function SHALL throw `IndicatorInputError`.

#### Scenario: A caller computes rolling percentile rank with computeTsRankSeries and computeTsRankObservation
- **WHEN** a caller supplies an ordered number array and a positive window size `W`
- **THEN** `computeTsRankSeries` MUST return `{ begIndex: W - 1, values }`
- **AND** for each sliding window of length `W`, the output value MUST reflect the percentile rank of the trailing element normalized to `[0.0, 1.0]` by default
- **AND** if all values within a sliding window are identical, the normalized percentile rank MUST evaluate to `0.5`
- **AND** `computeTsRankObservation` MUST return the scalar percentile rank of the final window strictly matching the last element of `computeTsRankSeries.values`

#### Scenario: A caller computes extreme value offset with computeTsArgMax and computeTsArgMin
- **WHEN** a caller supplies an ordered number array and a positive window size `W`
- **THEN** `computeTsArgMaxSeries` and `computeTsArgMinSeries` MUST return `{ begIndex: W - 1, values }`
- **AND** each value in `computeTsArgMaxSeries` MUST equal the distance (0 to `W - 1`) from the current bar to the maximum value in the window
- **AND** each value in `computeTsArgMinSeries` MUST equal the distance (0 to `W - 1`) from the current bar to the minimum value in the window
- **AND** when multiple identical extreme values exist in the window, the closest one to the current bar (minimum offset) MUST be selected
- **AND** the corresponding observation functions MUST return the scalar offset matching the last value of the series

#### Scenario: A caller computes linear decay moving average with computeDecayLinear
- **WHEN** a caller supplies an ordered number array and a positive window size `W`
- **THEN** `computeDecayLinearSeries` MUST return `{ begIndex: W - 1, values }`
- **AND** each value MUST equal $\sum_{k=1}^W (k \cdot x_{t - W + k}) / \sum_{k=1}^W k$
- **AND** `computeDecayLinearObservation` MUST return the trailing scalar value matching the last series entry

#### Scenario: A caller computes rolling Pearson correlation with computeRollingCorr
- **WHEN** a caller supplies two ordered number arrays of equal length and a positive window size `W`
- **THEN** `computeRollingCorrSeries` MUST return `{ begIndex: W - 1, values }`
- **AND** each value MUST represent the Pearson correlation coefficient between the two series over the sliding window
- **AND** if either series in a sliding window has zero variance (flat line), the correlation MUST safely evaluate to `0.0`
- **AND** all output correlation values MUST be clamped within `[-1.0, 1.0]`
- **AND** `computeRollingCorrObservation` MUST return the trailing scalar correlation matching the last series entry

#### Scenario: A caller computes rolling standard deviation with computeRollingStd
- **WHEN** a caller supplies an ordered number array and a positive window size `W`
- **THEN** `computeRollingStdSeries` MUST return `{ begIndex: W - 1, values }`
- **AND** each value MUST evaluate to the sample standard deviation with Bessel correction `ddof: 1` by default
- **AND** when `options.ddof` is specified as `0`, it MUST evaluate to the population standard deviation
- **AND** `computeRollingStdObservation` MUST return the trailing scalar standard deviation matching the last series entry

#### Scenario: A caller computes time-series difference and delay with computeTsDelta and computeTsDelay
- **WHEN** a caller supplies an ordered number array and a positive lag `period` (default `1`)
- **THEN** `computeTsDeltaSeries` MUST return `{ begIndex: period, values }` with `values[i] === input[i + period] - input[i]`
- **AND** `computeTsDelaySeries` MUST return `{ begIndex: period, values }` with `values[i] === input[i]`
- **AND** the corresponding observation functions MUST return the trailing scalar value

#### Scenario: Input immutability and deterministic pure computation
- **WHEN** any time-series primitive function is invoked with frozen or read-only input arrays
- **THEN** the inputs MUST NOT be mutated in-place
- **AND** calling the function repeatedly with the same inputs and parameters MUST produce identical results

#### Scenario: Invalid parameters throw IndicatorInputError
- **WHEN** a caller invokes any windowed time-series primitive with `window <= 0`, `NaN`, non-integer `window`, or mismatched series lengths
- **THEN** the function MUST throw an instance of `IndicatorInputError`

#### Scenario: Insufficient input length handling
- **WHEN** a caller passes an input array whose length is strictly less than the required `window` (or `period + 1`)
- **THEN** the series function MUST return `{ begIndex: input.length, values: [] }` without error
- **AND** the observation function MUST throw `IndicatorInputError`

### Requirement: Indicator Computation Core Shall Confine Polars Dependency and Prevent Type Leakage

`@app/indicators` SHALL encapsulate `nodejs-polars` internally without exporting Polars classes, types, or instances in its public signatures; inputs and outputs SHALL remain standard TypeScript primitives and Mist structures. Cross-repository `nodejs-polars` confinement SHALL be enforced by `indicators-boundary.guard.spec.ts` using an explicit two-root allowlist (`libs/indicators/src/` and `libs/market-data/src/panel/`).

#### Scenario: An external consumer imports time-series primitives from @app/indicators
- **WHEN** any external module imports from `@app/indicators`
- **THEN** it MUST access only standard TypeScript types (`TimeSeriesResult`, option interfaces, `IndicatorInputError`)
- **AND** no `nodejs-polars` classes, types, or instances MUST be accessible or required

#### Scenario: Boundary guard verifies nodejs-polars confinement
- **WHEN** `libs/indicators/src/indicators-boundary.guard.spec.ts` executes
- **THEN** it MUST permit `nodejs-polars` imports only inside `libs/indicators/src/` and `libs/market-data/src/panel/`
- **AND** it MUST fail on any `nodejs-polars` or `nodejs-polars/*` import outside those two directories (including `apps/` and `libs/strategy/`)

### Requirement: KDJ Indicator Shall Use The Classic SMA(X,3,1) Smoothing Convention

`computeKdjSeries` / `computeKdjObservation` SHALL smooth the raw stochastic value with the classic
Chinese charting convention `SMA(X, N, M)` where `N = 3`, `M = 1` — an exponential weighting with
`α = M / N = 1/3` and `adjust = false`, seeded at the first full-window RSV: `K_t = K_{t−1} + (RSV_t −
K_{t−1}) / 3` with `K_first = RSV_first`, and `D` applying the same recursion over `K`. `J = 3K − 2D`
SHALL remain unchanged. RSV SHALL remain `(close − rollingMin(low, 9)) / (rollingMax(high, 9) −
rollingMin(low, 9)) × 100` with a flat-window fallback of `50`. The simple rolling-mean ("slow
stochastic") smoothing SHALL NOT be used. The warm-up and alignment contract MUST NOT change:
`minRequired = 13`, the first output aligns to the 13th bar (index 12), and `computeKdjObservation`
returns the trailing value of `computeKdjSeries` for identical input. Known residual: warm-up bars are
discarded, so the earliest values intentionally diverge from charting software that evaluates partial
windows; convergence is expected after warm-up.

#### Scenario: KDJ classic smoothing on a reference series

- **WHEN** `computeKdjSeries` evaluates a fixed OHLC fixture
- **THEN** every `K` and `D` value MUST equal the value produced by the SMA(X,3,1) recurrence over the
  full-window RSV sequence as asserted by the in-test reference recurrence oracle
- **AND** `J` MUST equal `3K − 2D`

#### Scenario: KDJ warm-up and alignment contract is preserved

- **WHEN** the input has fewer than 13 bars
- **THEN** the function MUST return empty arrays with `begIndex` equal to the input length
- **AND** with at least 13 bars the first output MUST align to index 12 and
  `computeKdjObservation` MUST equal the trailing series value

#### Scenario: KDJ flat window guard remains

- **WHEN** a window has identical highs and lows (zero range)
- **THEN** RSV MUST evaluate to `50` and the output MUST remain finite

### Requirement: MACD Indicator Conventions Shall Remain TA-Lib Aligned

`computeMacdSeries` SHALL keep the following conventions as stable, declared behaviour: EMA seeded by
the initial period SMA (`computePolarsEma`), `DIF = EMA(12) − EMA(26)`, `signal = EMA(9)` over `DIF`,
and `histogram = DIF − signal` **without** the ×2 terminal scaling. These conventions are frozen by
this requirement: switching to first-value EMA seeding or ×2 histogram scaling is a breaking change to
`indicator.macd.*` strategy field values and requires an explicit spec change.

#### Scenario: MACD histogram convention

- **WHEN** `computeMacdSeries` evaluates any series
- **THEN** `histogram[i]` MUST equal `macd[i] − signal[i]` exactly

#### Scenario: MACD declared conventions are locked by golden values

- **WHEN** the golden fixture series is evaluated
- **THEN** `macd`, `signal` and `histogram` MUST match the recorded golden values produced by the
  SMA-seeded EMA recurrence with `histogram = DIF − DEA`

### Requirement: DMI/ADX Shall Guard Zero True Range Without NaN

`computeAdxSeries` SHALL use Wilder RMA smoothing for TR/DM/DX (consistent with ATR and RSI) and SHALL
guard all zero denominators: when the smoothed true range is `0`, `+DI` and `−DI` MUST evaluate to `0`
(never `NaN` or `Infinity`), and when `+DI + −DI = 0`, `DX` MUST evaluate to `0`. A flat (zero-range)
input window SHALL produce defined finite ADX values (`0`), never `NaN`. `NaN` MUST NOT propagate into
the returned series.

#### Scenario: Flat market produces zero ADX without NaN

- **WHEN** a constant-price input series (zero true range on every bar) is evaluated
- **THEN** every ADX value MUST be the finite number `0`
- **AND** no `NaN` MUST appear in the output

#### Scenario: Normal series unaffected by the guard

- **WHEN** a normal trending series is evaluated
- **THEN** the ADX values MUST match the Wilder RMA golden values (regression guard)

### Requirement: Indicator Computation Core Shall Provide Vectorized Sortino Ratio
`@app/indicators` SHALL expose a stateless pure function `computeSortinoRatio(dailyReturns, options?)` implemented via `nodejs-polars` vectorized expressions without JavaScript imperative math loops. It SHALL compute annualized excess return over `dailyRf = annualRiskFreeRate / tradingDaysPerYear` divided by root-mean-square downside deviation relative to `dailyRf`, preserving input immutability and deterministic rounding.

#### Scenario: Positive excess return with downside volatility yields exact annualized Sortino ratio
- **WHEN** `computeSortinoRatio` evaluates a daily return series containing both returns above and below `dailyRf` with `annualRiskFreeRate = 0.02` and `tradingDaysPerYear = 250`
- **THEN** downside deviation MUST equal `sqrt(mean(min(ret - dailyRf, 0)^2))` computed via Polars expressions
- **AND** the returned value MUST equal `((mean(ret) - dailyRf) / downsideDev) * sqrt(250)` rounded to 4 decimal places (`RATIO_ROUNDING_SCALE = 10000`)

#### Scenario: Short series and zero-downside edge cases degrade deterministically without NaN or Infinity
- **WHEN** `computeSortinoRatio` receives fewer than 2 returns or a series with zero downside deviation (`downsideDev < 1e-12`)
- **THEN** fewer than 2 returns MUST return `0`
- **AND** zero downside deviation MUST return `MAX_CALMAR_RATIO_CAP` (`999`) when `mean(ret) > dailyRf` and `0` otherwise
- **AND** caller input arrays MUST remain unmutated

### Requirement: Indicator Computation Core Shall Provide Stacked Batch Dual-Portfolio Risk Metrics
`@app/indicators` SHALL expose `computeBatchDualPortfolioRiskMetrics(items, options?)` evaluated via a single stacked `nodejs-polars` `groupBy('vid').agg(...)` pass without leaking Polars types. Each item's compound and simple `MaxDrawdown`, `Sharpe`, and `Sortino` SHALL strictly align with the single-series operators on `ddof`, zero-volatility fallbacks, and 4-decimal rounding.

#### Scenario: Batch dual-portfolio metrics match single-series operators across normal and edge cases
- **WHEN** `computeBatchDualPortfolioRiskMetrics` evaluates a batch combining 1,450-day mixed return portfolios, short series (`len < 2`), flat zero-volatility portfolios, zero-peak NAVs, and all-positive portfolios under both `annualRiskFreeRate = 0` and `0.02`
- **THEN** results MUST map back in exact caller index order regardless of Polars `groupBy` row ordering
- **AND** every `maxDrawdown` MUST match `computeMaxDrawdown` within `1e-12`, every 4-decimal `sharpe` and `sortino` MUST equal `computeSharpeRatio` (`ddof = 1`) and `computeSortinoRatio` (`ddof = 0`, `epsilon = 1e-12`, cap `±999`) exactly, and empty batches MUST return `[]`

#### Scenario: Scalar computeMaxDrawdown avoids unnecessary full-series deserialization while staying bit-identical
- **WHEN** `computeMaxDrawdown(navSeries)` executes on any valid or empty NAV series
- **THEN** it MUST compute and extract the scalar max drawdown directly in Polars without materializing intermediate `peakSeries` or `drawdownSeries` JS arrays
- **AND** its return value MUST match `computeDrawdownSeries(navSeries).maxDrawdown` bit-for-bit

### Requirement: MACD EMA Computation Shall Use Eager Polars Seed And Float64Array Input
The MACD calculation core SHALL compute each EMA initial SMA seed via Polars eager head-slice mean over `Float64Array` inputs without full-column rolling mean materialization or redundant Float64 casts, preserving numerical parity within `1e-12` against baseline series and observation outputs.

#### Scenario: MACD series uses eager seed with zero numerical drift
- **WHEN** `computeMacdSeries` or `computeMacdObservation` is called on a valid closing price series
- **THEN** the core executes strictly via Polars operators over `Float64Array` buffers without leaking Polars types and matches baseline values within `1e-12` absolute tolerance

### Requirement: Chan Momentum Force And Zero-Retracement Helpers Shall Accept Precomputed MACD
`computeChanUnitForces` and `checkZhongshuZeroRetracement` SHALL accept optional `precomputedMacd` and pre-extracted `kTimes` inputs so callers compute MACD once per K-line window while preserving backward compatibility when omitted.

#### Scenario: Caller supplies precomputed MACD and timestamps
- **WHEN** a caller invokes `computeChanUnitForces` or `checkZhongshuZeroRetracement` with a `precomputedMacd` result and aligned `kTimes`
- **THEN** the helper reuses the supplied MACD arrays without invoking `computeMacdSeries` again and produces bit-identical results

#### Scenario: Caller omits optional precomputed MACD
- **WHEN** a legacy caller invokes `computeChanUnitForces` or `checkZhongshuZeroRetracement` without optional precomputed inputs
- **THEN** the helper computes MACD internally and preserves existing return values

### Requirement: Bar-Series Integrity Validation Shall Fuse Polars Checks Into One Selection
`validateBarSeriesWithPolars` SHALL pack timestamp and OHLC columns in a single TypedArray pass and evaluate all integrity predicates in one Polars `select` call while preserving exact failure reason precedence (`insufficient_bars`, `contains_null_or_nan`, `timestamp_reversed`, `invalid_price`, `price_boundary_violation`).

#### Scenario: Multiple integrity anomalies coexist in one series
- **WHEN** a bar series contains both a `NaN` price and a reversed timestamp
- **THEN** the single fused Polars query returns `{ ok: false, reason: 'contains_null_or_nan' }` matching original precedence

#### Scenario: Valid bar series passes integrity validation
- **WHEN** a chronologically non-decreasing series with non-negative finite OHLC and `high >= low` meets `minRequiredBars`
- **THEN** the fused validation returns `{ ok: true }`

### Requirement: Comprehensive Risk Performance Shall Fuse Polars Plans And Expose Daily Returns Reuse
`computeComprehensiveRiskPerformance` SHALL evaluate all NAV/return metrics (daily returns, max drawdown, Sharpe, VaR 95%/99%, CVaR 95%/99%, underwater duration) in one Polars plan and all trade metrics (win rate, profit-loss ratio, liquidity delay penalty) in one Polars plan, exposing reusable daily returns without numerical drift beyond `1e-12`.

#### Scenario: Stress-testing orchestrator reuses daily returns
- **WHEN** `computeComprehensiveRiskPerformance` runs on a scenario NAV series and closed trades
- **THEN** all summary and tail-risk metrics match baseline values within `1e-12` and downstream survival assessment reuses the computed daily returns without re-running Polars return extraction
