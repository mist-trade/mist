## MODIFIED Requirements

### Requirement: Position State Machine Full-Liquidation Alignment And Broker Execution Guards
- `PositionStateMachine` SHALL omit retired partial-exit APIs, keeping liquidation quantity owned by the TradingEngine / Broker boundary.
- `SimulatedBroker.onBar` SHALL reject non-finite/non-positive `bar.open`, enforce `bar.open < order.limitPrice` for `LIMIT` `SELL`, and unlock T+1 frozen shares idempotently across day transitions.
- `ETF_SECURITY_PATTERN` SHALL include established and newer SH/SZ ETF families including `52xxxx`.

#### Scenario: LIMIT SELL waits when bar opens below limitPrice and invalid open skips fills
- **WHEN** a `LIMIT` `SELL` order with `limitPrice = 12.0` encounters `bar.open = 11.8` or an invalid bar with `bar.open <= 0`
- **THEN** `SimulatedBroker.onBar` MUST NOT fill the order and MUST keep `PENDING` limits queued while returning `[]` on invalid non-positive bar opens

#### Scenario: Day transition auto-unlocks T+1 frozen shares idempotently
- **WHEN** a position bought on Day 1 advances to a Day 2 bar in `SimulatedBroker.onBar` without prior `settleDayClose(Day 1)`
- **THEN** frozen shares MUST unlock cleanly on Day 2 transition without double-unlocking if `settleDayClose(Day 1)` was already invoked

#### Scenario: 52-segment Hong Kong Connect ETF is recognized as ETF and exempt from sell stamp duty
- **WHEN** `isEtfSecurity('520500.SH')` (matching `/^(51\d|52\d|56\d|58[89]|159)\d{3}$/`) and `calculateExecutionFeesLi('SELL', yuanToLi(0.565), 10000, '520500.SH')` are evaluated
- **THEN** `isEtfSecurity` MUST return `true`
- **AND** `stampDutyLi` MUST equal `0n`

## ADDED Requirements

### Requirement: ETF Price Limits Shall Use 3-Decimal BigInt Half-Up Arithmetic
`calculatePriceLimits(prevClose, securityCode?, securityName?)` SHALL compute statutory daily limit-up and limit-down prices using exact `BigInt` half-up integer arithmetic without IEEE-754 intermediate rounding error, preserving 3 decimal places when `securityCode` matches `isEtfSecurity(securityCode)` and 2 decimal places otherwise. `getPriceLimitRatio()` SHALL remain unchanged.

#### Scenario: Low-priced ETF limit boundaries avoid float truncation and preserve 3 decimals
- **WHEN** `calculatePriceLimits(0.565, '520500.SH')` is evaluated
- **THEN** `limitUp` MUST equal `0.622` and `limitDown` MUST equal `0.509`
- **AND** `isOneWordLimitUp` on a four-price-equal `520500.SH` bar at `0.621` MUST return `false` while `0.622` MUST return `true`
