## ADDED Requirements

### Requirement: Sealed Candle Fixed-Point Precision Shall Differentiate ETF And Non-ETF Securities
`OpenCandleAggregator.toSealed(state)` SHALL determine sealed output precision from `isEtfSecurity(state.providerSymbol)` (imported from `@app/market-data/price-limit.util` without violating sink boundaries) and SHALL compute OHLC rounding and VWAP band clamping using exact half-up fixed-point arithmetic: 3 decimals for ETF securities and 2 decimals for stock/index securities.

#### Scenario: ETF realtime frames seal with 3-decimal OHLC and 3-decimal VWAP clamping
- **WHEN** TDX or QMT realtime frames for `'520500.SH'` or `'159915.SZ'` (canonical `^\d{6}\.(SH|SZ|BJ)$` format) with 3-decimal prices (`0.501`, `1.234`) and out-of-band VWAP (`amountDelta / volumeDelta = 1.2386`) are sealed by `OpenCandleAggregator`
- **THEN** sealed `open`, `high`, `low`, and `close` MUST use `BigInt` half-up rounding to 0.001 CNY (`roundToScale(3)` for VWAP, `high === 1.239`) and satisfy `abs(v * 1000 - round(v * 1000)) < 1e-9`

#### Scenario: Stock and index realtime frames retain 2-decimal fixed-point sealing
- **WHEN** realtime frames for `'600030.SH'`, `'300502.SZ'`, or `'000001.SH'` are sealed by `OpenCandleAggregator`
- **THEN** sealed `open`, `high`, `low`, and `close` MUST use `BigInt` half-up rounding to 0.01 CNY (`roundToScale(2)` for VWAP) and satisfy `abs(v * 100 - round(v * 100)) < 1e-9`

### Requirement: RealtimeClosedCandleRecordV1 Wire Serialization Shall Preserve 3-4 Decimal Prices
`decodeRealtimeClosedCandleRecordV1` in `libs/contracts/src/realtime/realtime-candle-redis.contract.ts` SHALL preserve finite 3-decimal and 4-decimal numeric OHLC values losslessly across JSON serialization and deserialization without introducing 2-decimal truncation.

#### Scenario: ETF 3-4 decimal closed candle survives Redis JSON round-trip
- **WHEN** a `RealtimeClosedCandleRecordV1` with `{ o: 0.501, h: 0.525, l: 0.498, c: 1.2345 }` is serialized via `JSON.stringify`, parsed via `JSON.parse`, and validated via `decodeRealtimeClosedCandleRecordV1`
- **THEN** all four price fields MUST decode back to exact `0.501`, `0.525`, `0.498`, and `1.2345`
