## ADDED Requirements

### Requirement: Base K-line and QMT extension persistence chunks large upsert batches safely

Shared base K-line persistence and QMT extension persistence SHALL split large writes into fixed-size batches so multi-year historical refreshes remain idempotent and never exceed MySQL parameter placeholder limits.

#### Scenario: Base K-line save receives more than 500 bars
- **WHEN** `saveBaseK` is invoked with more than `500` valid rows (for example `501` rows)
- **THEN** it MUST validate all rows fail-closed before writing
- **AND** it MUST execute `INSERT ... ON DUPLICATE KEY UPDATE` and readback queries in sequential chunks of at most `500` rows each
- **AND** it MUST return a merged `Map<number, K>` containing every persisted row keyed by timestamp milliseconds

#### Scenario: QMT extension save receives more than 500 rows
- **WHEN** `QmtSource.saveK` persists more than `500` bars with `k_extensions_qmt` payloads
- **THEN** it MUST upsert `k_extensions_qmt` in sequential chunks of at most `500` rows on conflict key `['k_id']`
- **AND** batches of `500` rows or fewer MUST preserve single-query behavior

#### Scenario: Empty base K-line batch is submitted
- **WHEN** `saveBaseK` receives an empty array
- **THEN** it MUST return an empty `Map` without executing any database query

### Requirement: QMT source provides canonical front-ratio preClose lookup and chunked full-history refresh

The QMT source service SHALL provide a canonical `front_ratio` reference `preClose` lookup and a chunked historical `front_ratio` refresh operation that overwrites stored rows idempotently without double-adjusting existing database prices.

#### Scenario: Reference preClose is resolved from today bar or previous trading day bar
- **WHEN** `QmtSource.fetchPreClose` queries `Period.DAY` across `[previousTradingDay, targetDate]` with `dividend_type='front_ratio'`
- **THEN** it MUST return `todayBar.extensions.preClose` if a `targetDate` bar exists with finite positive `preClose`
- **AND** otherwise it MUST return `prevBar.close` if a `previousTradingDay` bar exists with finite positive `close`
- **AND** otherwise it MUST return `null`

#### Scenario: Historical front-ratio refresh chunks intraday periods to prevent HTTP timeout
- **WHEN** `QmtSource.refreshHistoricalFrontRatio` refreshes `[startDate, endDate]` for a supported period
- **THEN** it MUST split `Period.ONE_MIN` into sequential `90`-day windows, split other intraday periods (`5m`/`15m`/`30m`/`60m`) into sequential `365`-day windows, and query `Period.DAY` and longer periods in a single window
- **AND** every fetch MUST send `dividend_type: 'front_ratio'` and overwrite `k` plus `k_extensions_qmt` via `saveK` upsert without multiplying previously persisted prices
