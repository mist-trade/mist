## ADDED Requirements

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
