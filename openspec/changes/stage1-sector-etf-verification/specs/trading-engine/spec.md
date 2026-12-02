## MODIFIED Requirements

### Requirement: ETF Price Limits Shall Use 3-Decimal BigInt Half-Up Arithmetic
`calculatePriceLimits` SHALL compute 3-decimal ETF and 2-decimal stock limits via BigInt half-up arithmetic. `getPriceLimitRatio` SHALL return `0.20` for `588/589` STAR ETFs and for ETFs matching `/(科创|创业板|双创)/` on or after `2020-08-24`. `isOneWordLimitUp` and `isOneWordLimitDown` SHALL support optional `toleranceRatio` (`0.005` for `front_ratio` adjusted bars) while preserving tick-exact matching by default.

#### Scenario: Low-priced ETF limit boundaries avoid float truncation and preserve 3 decimals
- **WHEN** `calculatePriceLimits(0.565, '520500.SH')` is evaluated
- **THEN** `limitUp` MUST equal `0.622` and `limitDown` MUST equal `0.509`
- **AND** `isOneWordLimitUp` on a four-price-equal `520500.SH` bar at `0.621` without `toleranceRatio` MUST return `false` while `0.622` MUST return `true`

#### Scenario: STAR and post-reform ChiNext ETFs resolve 20 percent limits while pre-reform ChiNext stays 10 percent
- **WHEN** `getPriceLimitRatio` evaluates `'588200.SH'` unconditionally, `'159958.SZ'` with `'工银瑞信创业板ETF'` on `2020-08-24`, `'159958.SZ'` with `'工银瑞信创业板ETF'` on `2020-08-21`, and `'159915.SZ'` without `securityName`
- **THEN** `'588200.SH'` and post-reform `'159958.SZ'` MUST return `0.2`
- **AND** pre-reform `'159958.SZ'` (`< 2020-08-24T00:00:00+08:00`) and unnamed `'159915.SZ'` MUST return `0.1`
- **AND** main-board 10% ETF names such as `'创新药ETF'` MUST NOT match `CHINEXT_STAR_ETF_NAME_PATTERN` and MUST return `0.1`

#### Scenario: Front-ratio tolerance mode catches adjusted one-word limit bars without breaking tick-exact defaults
- **WHEN** `isOneWordLimitUp` evaluates a four-price-equal `'512880.SH'` bar with `prevClose = 1.000` and adjusted `open = high = low = close = 1.096` (ratio `+9.6%`, below exact `1.100` due to `front_ratio` scaling) with `{ toleranceRatio: 0.005 }`
- **THEN** `isOneWordLimitUp` MUST return `true` (`0.096 >= 0.10 - 0.005`)
- **AND** `isOneWordLimitDown` on a four-price-equal `'588200.SH'` bar at `-19.6%` with `{ toleranceRatio: 0.005 }` MUST return `true` (`-0.196 <= -(0.20 - 0.005)`)
- **AND** non-flat bars (`high > low`) MUST return `false` under both default and tolerance modes
