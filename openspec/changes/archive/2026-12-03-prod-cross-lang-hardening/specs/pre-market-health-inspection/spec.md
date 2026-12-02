## ADDED Requirements

### Requirement: Ex-Dividend Inspection Shall Batch Baseline Queries And Cap Refresh Concurrency
`PreMarketInspectionService.runDividendCheck` SHALL batch-query MySQL previous-day closes and batch-fetch QMT pre-closes in 50-symbol chunks via `fetchPreCloseBatch`, executing triggered ex-dividend historical refreshes with a maximum concurrency of 2 while preserving per-security failure isolation.

#### Scenario: Ex-dividend inspection runs across a multi-security QMT pool
- **WHEN** `runDividendCheck` evaluates an active non-index QMT security pool
- **THEN** MySQL baseline closes are fetched in one batched query, QMT pre-closes are fetched in 50-symbol batches, and at most 2 triggered securities refresh concurrently

### Requirement: Pre-Market Inspection Shall Deduplicate Health Probes And Bound Feishu Webhooks
Within a single `runInspection` execution, `PreMarketInspectionService` SHALL probe each of TDX, QMT, and Signal `/health` endpoints at most once and share the result across dimensions; `postFeishuPost` SHALL apply `AbortSignal.timeout(10_000)` and drain or cancel `res.body` on non-2xx responses.

#### Scenario: Full 6-dimensional pre-market inspection runs
- **WHEN** `runInspection` evaluates all six dimensions in parallel
- **THEN** TDX `/health`, QMT `/health`, and Signal `/health` are each requested exactly once

#### Scenario: Feishu webhook returns non-2xx or stalls
- **WHEN** `postFeishuPost` encounters a non-2xx response or exceeds 10 seconds
- **THEN** the request aborts after 10 seconds or cancels/drains the error response stream cleanly before returning `false`

### Requirement: Trading-Day Calendar Service Shall Cache Full SZSE Months With Single-Flight Dedup
`TimezoneService.isTradingDay` SHALL cache every day entry returned by an SZSE month response with a 24-hour TTL and deduplicate concurrent in-flight requests for the same `yearMonth` via an in-flight promise map.

#### Scenario: Multiple dates in the same month are queried sequentially or concurrently
- **WHEN** callers query distinct dates within the same `YYYY-MM` month sequentially or concurrently
- **THEN** `TimezoneService` issues at most one SZSE HTTP request for that `yearMonth` during the 24-hour TTL window

### Requirement: Sync Checkpoint Persistence Shall Use Serialized Async Atomic Writes
`SyncCheckpointManager` SHALL persist checkpoint updates asynchronously using `fs.promises.writeFile` to a unique temporary file `.tmp.${process.pid}.${nonce}` followed by atomic `fs.promises.rename`, ordered through a serialized write queue with an awaitable `flush()` hook for shutdown and tests.

#### Scenario: Concurrent checkpoint updates occur during collection
- **WHEN** multiple `updateCheckpoint` calls execute in rapid succession
- **THEN** disk writes execute asynchronously without blocking the event loop, never collide on temporary filenames, and persist the latest monotonic state in order
