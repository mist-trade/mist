## ADDED Requirements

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
