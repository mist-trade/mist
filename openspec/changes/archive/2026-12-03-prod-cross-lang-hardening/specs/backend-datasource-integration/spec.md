## ADDED Requirements

### Requirement: QMT Source Shall Provide Batched Multi-Symbol Pre-Close Lookup And Tightened Refresh Windows
`QmtSource` SHALL expose `fetchPreCloseBatch` querying `/v1/bars/query` with up to 50 symbols per `stock_list` batch and isolating per-symbol mapping failures, while keeping `fetchPreClose` backward compatible and tightening intraday `refreshHistoricalFrontRatio` chunk windows (30 days for 1m, 180 days for other intraday periods).

#### Scenario: Caller queries pre-close for more than 50 symbols
- **WHEN** `fetchPreCloseBatch` is invoked with 120 provider symbols
- **THEN** `QmtSource` issues 3 batched `/v1/bars/query` requests (50, 50, 20) using `front_ratio` daily bars and maps each symbol's pre-close with per-symbol error isolation

#### Scenario: Intraday front-ratio refresh spans multiple months
- **WHEN** `refreshHistoricalFrontRatio` refreshes `Period.ONE_MIN` or `Period.FIVE_MIN` history
- **THEN** requests are split into 30-day (`1m`) or 180-day (other intraday) windows to stay well within transport size and timeout bounds

### Requirement: Shared Datasource Axios Transport Shall Enforce Connection Pooling, Size Caps, And Safe Retry
`UtilsService.createAxiosInstance` SHALL attach an explicit keep-alive `http.Agent` (`keepAlive: true, maxSockets: 16, maxFreeSockets: 8, keepAliveMsecs: 1000`), cap `maxContentLength` and `maxBodyLength` at 20 MB, and retry idempotent `/v1/bars/query` requests once on stale-socket `ECONNRESET` or `EPIPE` errors.

#### Scenario: Stale keep-alive socket drops an idempotent bars query
- **WHEN** a `/v1/bars/query` POST fails with `ECONNRESET` or `EPIPE` on its first attempt
- **THEN** the Axios interceptor retries the request exactly once and never retries non-idempotent endpoints or repeated socket failures

#### Scenario: Upstream datasource returns a response exceeding 20 MB
- **WHEN** a datasource HTTP response body exceeds `20 * 1024 * 1024` bytes
- **THEN** Axios aborts and rejects the request before unbounded memory allocation occurs

### Requirement: TDX And EastMoney Extension Persistence Shall Chunk Upserts At 500 Rows
`TdxSource.saveK` and `EastMoneySource.saveK` SHALL chunk `KExtensionTdx` and `KExtensionEf` upsert statements into batches of at most 500 rows, matching `QmtSource.saveK` and preventing oversized SQL parameter packets.

#### Scenario: More than 500 TDX or EastMoney extension rows are saved
- **WHEN** `saveK` persists 501 or more bars containing extension records for TDX or EastMoney
- **THEN** extension upserts execute in sequential chunks of at most 500 rows within the transaction
