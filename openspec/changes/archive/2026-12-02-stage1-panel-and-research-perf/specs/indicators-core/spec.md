## ADDED Requirements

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
