## MODIFIED Requirements

### Requirement: Position State Machine Full-Liquidation Alignment And Broker Execution Guards
- `PositionStateMachine` SHALL omit retired partial-exit APIs, keeping liquidation quantity owned by the TradingEngine / Broker boundary.
- `SimulatedBroker.onBar` SHALL reject non-finite/non-positive `bar.open`, enforce `bar.open < order.limitPrice` for `LIMIT` `SELL`, and unlock T+1 shares idempotently across days.
- `ETF_SECURITY_PATTERN` SHALL include SH/SZ ETF families including `52xxxx`, `53xxxx`, and `55xxxx`.

#### Scenario: LIMIT SELL waits when bar opens below limitPrice and invalid open skips fills
- **WHEN** a `LIMIT` `SELL` order with `limitPrice = 12.0` encounters `bar.open = 11.8` or an invalid bar with `bar.open <= 0`
- **THEN** `SimulatedBroker.onBar` MUST NOT fill the order and MUST keep `PENDING` limits queued while returning `[]` on invalid non-positive bar opens

#### Scenario: Day transition auto-unlocks T+1 frozen shares idempotently
- **WHEN** a position bought on Day 1 advances to a Day 2 bar in `SimulatedBroker.onBar` without prior `settleDayClose(Day 1)`
- **THEN** frozen shares MUST unlock cleanly on Day 2 transition without double-unlocking if `settleDayClose(Day 1)` was already invoked

#### Scenario: 52-segment Hong Kong Connect ETF is recognized as ETF and exempt from sell stamp duty
- **WHEN** `isEtfSecurity('520500.SH')` (matching `/^(51\d|52\d|53\d|55\d|56\d|58[89]|159)\d{3}$/`) and `calculateExecutionFeesLi('SELL', yuanToLi(0.565), 10000, '520500.SH')` are evaluated
- **THEN** `isEtfSecurity` MUST return `true`
- **AND** `stampDutyLi` MUST equal `0n`

#### Scenario: 530 and 551 SSE ETF segments receive 3-decimal limits, 4-decimal projection, and zero sell stamp duty
- **WHEN** `isEtfSecurity`, `calculatePriceLimits`, `KPriceProjector`, and `calculateExecutionFeesLi('SELL', ...)` are evaluated for `'530060.SH'` and `'551800.SH'`
- **THEN** `isEtfSecurity` MUST return `true` for both codes (aligned with `ETF_DAILY_TS_CODE_PATTERN`)
- **AND** `calculatePriceLimits` MUST round to 3 decimals, `KPriceProjector` MUST retain 3–4 decimals without 2-decimal truncation, and `stampDutyLi` MUST equal `0n`
