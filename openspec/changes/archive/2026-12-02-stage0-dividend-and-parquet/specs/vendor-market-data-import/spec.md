## ADDED Requirements

### Requirement: ETF Daily Parquet Transform Shall Enforce Schema, Known-Gap Skipping, Forward-Ratio Pricing, And Canonical Units

The ETF daily Parquet import pipeline SHALL validate the required 9-column schema, skip known incomplete trade dates, fail closed on unknown nulls or topology errors, compute 4-decimal `front_ratio` prices, and convert Tushare volume and amount into canonical shares and CNY.

#### Scenario: Required schema columns and multi-format trade dates are validated
- **WHEN** `etf_daily.parquet` is read via `nodejs-polars` `readParquet`
- **THEN** all 9 required columns (`ts_code`, `trade_date`, `open`, `high`, `low`, `close`, `vol`, `amount`, `adj_factor`) MUST be present or import MUST fail immediately
- **AND** `trade_date` values in `YYYYMMDD` (string or integer), `YYYY-MM-DD`, or `Date` format MUST normalize deterministically to Beijing `YYYY-MM-DD`

#### Scenario: Known missing trade dates are skipped while unknown corrupt rows fail closed
- **WHEN** a row falls on `2026-08-25`, `2026-08-27`, `2026-08-28`, or `2026-09-14`
- **THEN** the pipeline MUST skip the row and record per-date skip counts in the manifest
- **AND** any row outside those four dates with missing/non-finite/non-positive `open`/`high`/`low`/`close`/`adj_factor`, negative `vol`/`amount`, invalid `ts_code`, OHLC topology violation, or duplicate `(ts_code, trade_date)` MUST throw `EtfDailyImportError` and abort

#### Scenario: Forward-ratio prices and share/yuan quantities are computed per security
- **WHEN** valid rows for a security are ordered ascending by `trade_date`
- **THEN** each OHLC price MUST be computed as `round4(P_raw * (adj_factor / latest_adj_factor))` using that security's final valid row `adj_factor`
- **AND** `volume` MUST equal `vol * 100` (shares) and `amount` MUST equal `amount * 1000` (CNY), formatted as unsigned decimal text up to 8 fractional digits with trailing zeros stripped

### Requirement: ETF Daily CSV And MySQL Session Shall Align Wall-Clock DATETIME With QMT Daily Bars

ETF daily import CSV generation and `mysql2` database sessions SHALL preserve Asia/Shanghai wall-clock midnight `YYYY-MM-DD 00:00:00` in `k.timestamp` independent of host OS timezone so `vendor_a` and `qmt` daily timestamps match identically.

#### Scenario: CSV timestamp is emitted without host timezone shift
- **WHEN** a normalized ETF daily row with `tradeDate = '2026-08-24'` is formatted to CSV
- **THEN** `timestamp` MUST be emitted literally as `2026-08-24 00:00:00` with `source='vendor_a'` and `period=1440` regardless of Node process timezone
- **AND** it MUST match the physical MySQL `DATETIME` written by `QmtSource.saveK` under TypeORM `timezone: '+08:00'`

#### Scenario: MySQL session enforces +08:00 timezone on import and reconciliation
- **WHEN** the CLI opens a `mysql2` connection for `import` or `reconcile`
- **THEN** the connection MUST specify `timezone: '+08:00'` and `dateStrings: true`
- **AND** it MUST execute `SET time_zone = '+08:00'` before any staging, upsert, or reconciliation query

### Requirement: ETF Daily Import Shall Enforce Credential Hygiene, Missing-Security Guardrails, Dry-Run Mode, And Safe Idempotent LOAD DATA

The ETF daily import CLI SHALL load database credentials solely from environment variables, fail closed on unregistered ETFs unless explicit registration is requested, support zero-write `--dry-run`, and ingest via temporary table plus transactional upsert.

#### Scenario: Unregistered ETFs halt import by default or register idempotently when requested
- **WHEN** a Parquet `ts_code` normalized to 6-digit code does not exist in `securities`
- **THEN** without `--register-missing-securities` the CLI MUST print all missing ETFs and exit non-zero before writing
- **AND** with `--register-missing-securities` (and without `--dry-run`) it MUST execute `INSERT IGNORE INTO securities (code, name, type, status)` with `type='STOCK'` and `INSERT IGNORE INTO security_source_configs` with `source='qmt'` and `format_code=ts_code`

#### Scenario: Dry-run validates and writes artifacts without mutating MySQL
- **WHEN** `import --dry-run` is executed (with optional `--offline`)
- **THEN** the CLI MUST complete conversion, validation, and CSV plus manifest output under `--out-dir`
- **AND** it MUST execute zero database writes

#### Scenario: Safe LOAD DATA respects local_infile and secure_file_priv with idempotent upsert
- **WHEN** formal `import` runs against MySQL
- **THEN** it MUST read `mysql_server_*` environment variables with zero hardcoded password defaults and load CSV into temporary table `stg_etf_daily_k`
- **AND** when `@@GLOBAL.local_infile = 1` it MUST use `LOAD DATA LOCAL INFILE` with a single-file allowlisted `infileStreamFactory`, whereas when `local_infile = 0` it MUST require `--server-infile-path` inside `@@GLOBAL.secure_file_priv` or abort with copy instructions
- **AND** it MUST merge into `k` inside one transaction via `INSERT INTO k (...) SELECT ... FROM stg_etf_daily_k ON DUPLICATE KEY UPDATE` and verify zero OHLC topology violations

### Requirement: ETF Daily Import Shall Reconcile Overlapping Trading Days Against QMT Front-Ratio Series

The import CLI SHALL provide a `reconcile` subcommand that joins persisted `vendor_a` and `qmt` daily bars on exact `(security_id, period=1440, timestamp)` across recent overlapping trading days and fails non-zero when price cliffs or unit mismatches exceed tolerance.

#### Scenario: Overlapping vendor_a and QMT daily bars align within tolerance
- **WHEN** `reconcile` compares overlapping `(security_id, timestamp)` daily bars in MySQL `k`
- **THEN** it MUST verify OHLC relative deviation `<= 0.5%`, adjacent daily return difference `<= 0.5%`, and volume/amount relative deviation `<= 2%`
- **AND** when all checks pass it MUST output summary statistics and exit with code `0`

#### Scenario: Overlapping bars exhibit a price cliff, post-cutoff split shift, or unit error
- **WHEN** any overlapping bar exceeds price, return-continuity, or volume/amount tolerance (such as a `100x`/`1000x` unit mismatch or unrefreshed split cliff)
- **THEN** `reconcile` MUST report offending securities, dates, constant-ratio shift hints, and top mismatches
- **AND** it MUST exit with a non-zero status code
