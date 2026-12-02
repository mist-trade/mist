# pre-market-health-inspection Specification

## Purpose
Govern the automated 09:05 pre-market health inspection workflow across all operational dimensions (datasource/journal, K-lines, active subscriptions, realtime stream connectivity, infrastructure liveness, and pipeline switches) on A-share trading days, producing intelligent WeChat diagnostic briefs before market open.

## Requirements

### Requirement: Pre-market automated health inspection executes at 09:05 on A-share trading days

The schedule application SHALL execute an end-to-end pre-market health inspection at `09:05:00` Shanghai time on every confirmed A-share trading day, probe six distinct operational dimensions, and deliver a structured intelligence diagnostic card to the operations WeChat channel.

#### Scenario: Inspection executes on a trading day
- **WHEN** the clock reaches `09:05` on an exchange trading day
- **THEN** the schedule service MUST evaluate datasource/journal health, historical K-line completeness, subscription assignment compliance, realtime stream connectivity, infrastructure liveness, and pipeline switches
- **AND** it MUST complete all probes before the `09:15` subscription reset barrier

#### Scenario: All systems are green
- **WHEN** all six inspection dimensions pass validation
- **THEN** the service MUST generate an "All Green" diagnostic summary listing active assigned securities, switch states (`backend=on`, `signal=on`, `tdx=builtin`, `qmt=builtin`, `redis=ok`, `wechat=ok`), and module readiness
- **AND** it MUST deliver the card to the enterprise WeChat operations webhook

#### Scenario: Pipeline switches are gated or disabled
- **WHEN** any core pipeline switch is disabled (`REALTIME_PRODUCTIZATION_MODE=off`, `REALTIME_STRATEGY_MODE=off`, `TDX_REALTIME_MODE=off`, `QMT_REALTIME_MODE=off`, `redisAvailable=false`, or missing `NOTIFICATION_WECHAT_WEBHOOK`)
- **THEN** the inspection MUST classify the `pipelineSwitches` dimension as `FAILED`
- **AND** the diagnostic card MUST prominently display the exact gated switches, root causes, and explicit remediation commands

#### Scenario: Datasource journal reconciliation is degraded
- **WHEN** the QMT or TDX probe detects `reconciliationRequired=true` or `phase="degraded"`
- **THEN** the inspection MUST classify the journal dimension as `FAILED`
- **AND** the diagnostic card MUST prominently display the root cause, affected securities, and exact recovery instructions (including `context-rebuild-observation.json` format and path)

#### Scenario: Historical K-lines are missing for the previous trading day
- **WHEN** query of `k_lines` reveals missing required K-line periods (`DAY`, `1m`, `5m`, `30m`) for active securities on the prior trading day
- **THEN** the inspection MUST list the exact missing securities and periods
- **AND** the diagnostic card MUST include the command to trigger manual post-close sync

#### Scenario: Execution is skipped on non-trading days
- **WHEN** the clock reaches `09:05` on a weekend or exchange public holiday
- **THEN** the schedule service MUST skip the inspection and MUST NOT dispatch any notification

### Requirement: Pre-market ex-dividend inspection executes at 09:00 on A-share trading days

The inspection service SHALL run an automated ex-dividend check at `09:00:00` Asia/Shanghai on every confirmed A-share trading day before the `09:05` health check and SHALL expose a manual HTTP trigger endpoint.

#### Scenario: Scheduled 09:00 check runs on a trading day
- **WHEN** the `09:00` Asia/Shanghai cron fires (`0 0 9 * * 1-5`) and the trading calendar confirms an A-share trading day
- **THEN** the controller MUST invoke `runDividendCheck` with the current Beijing timestamp
- **AND** it MUST NOT alter or replace the separate `09:05` six-dimension health inspection

#### Scenario: Scheduled 09:00 check skips non-trading days
- **WHEN** the `09:00` cron fires on a weekend or exchange holiday where `isTradingDay` returns `false`
- **THEN** the controller MUST skip `runDividendCheck`
- **AND** it MUST NOT probe QMT, write to MySQL, or send any Feishu notification

#### Scenario: Operator manually triggers ex-dividend inspection
- **WHEN** an operator sends `POST /v1/inspection/dividend-check` or `POST /schedule/dividend-check`
- **THEN** the controller MUST invoke `runDividendCheck` and return the structured inspection report

### Requirement: Ex-dividend inspection detects price cliffs exceeding 0.5 percent and refreshes QMT front-ratio history

For each active non-index security with an enabled QMT source configuration, the inspection service SHALL compare the QMT reference `preClose` against the stored MySQL previous-trading-day QMT daily `close` and refresh all stored QMT periods when relative deviation exceeds `0.5%`.

#### Scenario: Relative deviation exceeds 0.5 percent on an ex-dividend day
- **WHEN** `|providerPreClose - mysqlPrevClose| / mysqlPrevClose > 0.005` for an active QMT security
- **THEN** the service MUST query all stored `source='qmt'` periods and earliest timestamps for that security in MySQL `k`
- **AND** it MUST trigger full-history `front_ratio` re-fetch and idempotent upsert covering `[minTimestamp, endOfDay(previousTradingDay)]` for every supported stored period
- **AND** it MUST NOT multiply previously stored `k` prices by any adjustment factor

#### Scenario: Relative deviation is at or below 0.5 percent
- **WHEN** `|providerPreClose - mysqlPrevClose| / mysqlPrevClose <= 0.005`
- **THEN** the service MUST record the security as verified without triggering any historical refresh

#### Scenario: Index securities and missing baseline rows are skipped safely
- **WHEN** an active QMT security has `type = 'INDEX'`, lacks a valid QMT `formatCode`, lacks a positive previous-day MySQL daily `close`, or QMT returns no positive reference `preClose`
- **THEN** the service MUST skip historical refresh for that security without throwing an error

### Requirement: Ex-dividend inspection enforces QMT preflight degradation, per-security failure isolation, and event-driven Feishu alerts

The inspection service SHALL probe QMT health before iterating over securities, isolate single-security errors so remaining securities continue processing, and dispatch Feishu notifications only on degradation, partial failure, or completed refreshes.

#### Scenario: QMT datasource is unreachable or bridge is not ready at 09:00
- **WHEN** the 5-second `GET ${QMT_BASE_URL}/health` preflight fails or reports `bridge.ready === false`
- **THEN** `runDividendCheck` MUST immediately return status `DEGRADED_QMT_UNAVAILABLE` without issuing per-security QMT queries
- **AND** it MUST dispatch a Feishu alert when a Feishu webhook is configured

#### Scenario: Single security fetch or refresh fails mid-pool
- **WHEN** querying `preClose` or refreshing history throws an error for one security in a multi-security pool
- **THEN** the service MUST record that security in `failed`, log the error, and continue checking and refreshing all remaining securities
- **AND** the final report status MUST be `PARTIAL_FAILED` and trigger a Feishu alert

#### Scenario: Entire pool passes with zero refreshes
- **WHEN** all inspected securities are within the `0.5%` threshold and zero failures occur
- **THEN** the report status MUST be `PASSED` with `refreshed.length === 0` and `failed.length === 0`
- **AND** the service MUST record structured logs silently and MUST NOT dispatch a Feishu notification

#### Scenario: One or more securities complete ex-dividend refresh
- **WHEN** `refreshed.length > 0` with zero failures
- **THEN** the report status MUST be `PASSED`
- **AND** the service MUST dispatch a Feishu summary listing each refreshed security code, deviation ratio, refreshed periods, and bar count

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
