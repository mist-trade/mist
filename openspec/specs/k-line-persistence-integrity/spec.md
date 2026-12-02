# k-line-persistence-integrity Specification

## Purpose
Define fail-closed K-line normalization and persistence rules so missing or
non-finite required prices cannot be mistaken for valid market zero values.

## Requirements

### Requirement: Required K-line prices have an invalid uninitialized state

The backend `K` entity SHALL initialize `open`, `high`, `low`, and `close` to a process-local non-finite sentinel rather than numeric zero.

#### Scenario: K entity is constructed without price assignments

- **WHEN** backend code constructs a new `K` entity without assigning required prices
- **THEN** each OHLC property is non-finite
- **AND** no property is indistinguishable from an explicit provider zero

### Requirement: Base K-line persistence fails closed on invalid prices

The backend MUST reject a nonempty base K-line save batch before issuing a database insert when any row has a missing, non-number, `NaN`, or infinite `open`, `high`, `low`, or `close` value.

#### Scenario: A required price is non-finite

- **WHEN** a TDX, QMT, EastMoney, or other caller submits a base K-line row with any non-finite required price
- **THEN** the shared persistence boundary rejects the batch
- **AND** it does not issue a K-line insert
- **AND** the error identifies the invalid row and fields

#### Scenario: All required prices are finite

- **WHEN** every required price in the batch is a finite number
- **THEN** the shared persistence boundary permits normal K-line upsert processing

#### Scenario: Provider explicitly returns numeric zero

- **WHEN** a required price is the finite numeric value `0`
- **THEN** the shared persistence boundary accepts that value

### Requirement: Database price schema remains required and numeric

The change SHALL keep MySQL OHLC columns non-null `DECIMAL(20,2)` values and MUST NOT attempt to store the process-local non-finite sentinel.

#### Scenario: Change is deployed

- **WHEN** this backend change is applied
- **THEN** no database schema migration or existing-row repair is required

### Requirement: QMT historical mapping preserves result completeness

The backend QMT historical mapper MUST reject a nonempty provider result when any candidate row has a missing, blank, non-numeric, `NaN`, or infinite `open`, `high`, `low`, or `close` value. It MUST NOT silently remove the malformed row and return a partial result.

#### Scenario: QMT row has invalid required prices

- **WHEN** a QMT historical response contains a candidate row with one or more invalid required OHLC values
- **THEN** the complete fetch fails before persistence
- **AND** the error identifies the provider symbol, row key, and invalid fields
- **AND** no partial row collection is returned

#### Scenario: QMT row contains explicit numeric zero

- **WHEN** a QMT historical response contains finite numeric zero for one or more required OHLC values
- **THEN** the mapper preserves the zero and returns the row normally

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
