## ADDED Requirements

### Requirement: Chan Visual Adapter Shall Compute MACD At Most Once Per Conversion Request
`ChanVisualAdapter.convert` SHALL compute `computeMacdSeries` and extract K-line timestamps at most once per conversion when buy/sell points are requested, passing the shared result into bi force calculation, duan force calculation, and every duan-channel zero-retracement check.

#### Scenario: Multi-channel K-line window is converted with BSP enabled
- **WHEN** `ChanVisualAdapter.convert` runs with `includeBsp: true` over a window containing multiple duan channels
- **THEN** `computeMacdSeries` is invoked at most once for the entire request and emitted visual commands remain identical to baseline output

#### Scenario: BSP rendering is disabled
- **WHEN** `ChanVisualAdapter.convert` runs with `includeBsp: false`
- **THEN** `computeMacdSeries` is not invoked

### Requirement: Visual Commands Endpoint Shall Enforce Request Rate Limiting
`GET /v1/visual/commands` SHALL declare an explicit `@Throttle` rate-limit policy aligned with compute-intensive Chan HTTP endpoints to prevent burst visualization requests from exhausting the backend event loop.

#### Scenario: Visual commands endpoint metadata is inspected
- **WHEN** the NestJS throttler guard evaluates `GET /v1/visual/commands`
- **THEN** requests are bounded by the endpoint-specific throttle limit and TTL window
