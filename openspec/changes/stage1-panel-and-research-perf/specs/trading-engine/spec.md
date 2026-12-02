## ADDED Requirements

### Requirement: Price Limit Utilities Shall Expose Allocation-Free Raw One-Word Limit Predicates
`@app/market-data` SHALL export `isOneWordLimitUpRaw` and `isOneWordLimitDownRaw` accepting primitive OHLC numbers, `prevClose`, `securityCode`, `effectiveTimestampMs`, optional `securityName`, and optional `OneWordLimitOptions` without constructing `StrategyBar` or `Date` objects. `isOneWordLimitUp` and `isOneWordLimitDown` SHALL delegate to the same predicate logic.

#### Scenario: Raw one-word limit predicates match StrategyBar wrappers identically across tick-exact and tolerance modes
- **WHEN** `isOneWordLimitUpRaw` and `isOneWordLimitDownRaw` evaluate main-board 10% ETFs, `588/589` STAR ETFs, and `2020-08-24` segmented ChiNext ETFs under both default `toleranceRatio = 0` and `front_ratio` `toleranceRatio = 0.005`
- **THEN** every boolean result and invalid-tolerance `RangeError` MUST match `isOneWordLimitUp` and `isOneWordLimitDown` identically with zero `StrategyBar` or `Date` allocation
