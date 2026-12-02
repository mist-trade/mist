## ADDED Requirements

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
