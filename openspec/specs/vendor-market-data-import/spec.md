# vendor-market-data-import Specification

## Purpose
TBD - created by archiving change add-vendor-market-data-import. Update Purpose after archive.

## Requirements

### Requirement: Each Vendor Provider SHALL Be A Distinct Source Value

Every third-party provider SHALL be stored under its own `k.source` value following the
`vendor_<slug>` convention (the first provider being `vendor_a`). Bars from different vendors
SHALL coexist without conflict under the `(security_id, source, period, timestamp)` unique key.
Registering an additional provider SHALL require only one `DataSource` enum value and one
migration; the replay, indicator and visualisation read paths MUST NOT require per-provider
changes.

Vendor sources SHALL NOT be collectable: the collector registry, post-close sync and the
realtime subscription allowlist MUST continue to recognise only `ef`, `tdx` and `qmt`.

#### Scenario: A vendor dataset is imported
- **WHEN** a vendor dataset is imported for a security and period
- **THEN** every inserted row MUST carry the provider's own `vendor_<slug>` source value
- **AND** no row MAY be written under `ef`, `tdx` or `qmt`

#### Scenario: Two providers cover the same bar
- **WHEN** `vendor_a` and `vendor_b` both contain a bar for the same security, period and timestamp
- **THEN** both rows MUST be persisted under their own source values
- **AND** neither MAY overwrite the other

#### Scenario: A collection run scans sources
- **WHEN** the post-close sync or realtime subscription paths enumerate data sources
- **THEN** they MUST NOT include any `vendor_*` source
- **AND** no collection job MAY be created for a vendor source

### Requirement: Vendor Import SHALL Preserve Bar-End Semantics And Be Idempotent

Vendor timestamps SHALL be stored unchanged as Beijing wall-clock bar-end timestamps matching the
existing `k` convention (`09:35` denotes `09:30-09:35`, `15:00` denotes `14:55-15:00`). The import
MUST NOT shift, localize or timezone-convert timestamps, and MUST NOT fabricate missing bars.

Re-running the same import MUST converge to the same rows: inserts SHALL be upserts over the
unique key.

#### Scenario: A vendor CSV row is imported
- **WHEN** a row has vendor timestamp `2026-09-30 15:00:00`
- **THEN** `k.timestamp` MUST be `2026-09-30 15:00:00`
- **AND** no ±5 minute offset or timezone conversion MAY be applied

#### Scenario: The same dataset is imported twice
- **WHEN** the same dataset is imported a second time
- **THEN** the row count under that vendor source MUST remain unchanged
- **AND** price, quantity and quality values MUST reflect the latest import

#### Scenario: A trading day is missing bars in the source
- **WHEN** a vendor dataset omits bars for part of a trading day
- **THEN** only the bars present in the source MUST be stored
- **AND** no bar MAY be synthesized or forward-filled

### Requirement: Quality SHALL Be Numeric And Directly Computable

Quality SHALL be expressed as numeric per-field flags rather than descriptive labels. Each bar
SHALL persist `open_valid`, `high_valid`, `low_valid`, `close_valid`, `volume_valid` and
`amount_valid` as `0|1`, plus `volume_scale` and `amount_scale` (default `1`) and
`caliber_epoch` (segment number: comparable within an epoch, not across epochs). No
free-text or growing reason vocabulary SHALL be stored per bar; the numeric flags are the
contract.

The quality row SHALL be stored in `k_quality`, a one-to-one extension of `k` keyed by `k_id`
with `ON DELETE CASCADE`, applicable to every source rather than only vendor sources. Bars
flagged invalid SHALL still be imported and MUST NOT create date gaps.

#### Scenario: A field is known to be wrong
- **WHEN** a bar's high and low are known to be wrong while open and close are correct
- **THEN** the quality row MUST have `high_valid = 0` and `low_valid = 0`
- **AND** `open_valid` and `close_valid` MUST remain `1`
- **AND** the bar MUST still be inserted into `k`

#### Scenario: A quantity caliber is unusable
- **WHEN** a provider's volume or amount is materially wrong and cannot be corrected by a known
  constant factor
- **THEN** the corresponding `volume_valid` or `amount_valid` MUST be `0`
- **AND** the raw `k.volume` / `k.amount` values MUST still be written unchanged

#### Scenario: A caliber changes without invalidating the values
- **WHEN** a provider changes its aggregation basis at a known date but the values remain correct
  within each basis
- **THEN** `caliber_epoch` MUST change at that date
- **AND** the validity flags MUST remain `1`

#### Scenario: An operator computes with quality
- **WHEN** an operator or calculation needs usable values
- **THEN** it MUST be able to obtain them arithmetically, for example
  `volume * volume_valid * volume_scale`
- **AND** it MUST be able to restrict a computation to one caliber segment by `caliber_epoch`
- **AND** it MUST NOT need to parse a descriptive label to do so

### Requirement: Thirty-Minute Vendor Bars SHALL Be Derived By Session-Anchored Six-Bar Chunking

30-minute vendor bars SHALL be derived from the same vendor 5-minute series by chunking each
trading session into ordered groups of six 5-minute bars: a morning sequence ending at `11:30`
and an afternoon sequence ending at `15:00`. A group MAY contain fewer than six bars when the
session is truncated. The derived bar's `timestamp` SHALL equal the last consumed 5-minute bar
timestamp; `open` the first bar's open; `high` the maximum high; `low` the minimum low; `close`
the last bar's close; `volume`/`amount` the group sums. Clock-minute bucketing MUST NOT be used.

#### Scenario: A normal trading day is aggregated
- **WHEN** a day has 48 five-minute bars
- **THEN** exactly 8 thirty-minute bars MUST be emitted
- **AND** the timestamps MUST be `10:00, 10:30, 11:00, 11:30, 13:30, 14:00, 14:30, 15:00`

#### Scenario: A circuit-breaker day is aggregated
- **WHEN** a day ends early (for example 31 bars ending `13:35`, or 6 bars ending `10:00`)
- **THEN** only the truncated groups actually traded MUST be emitted
- **AND** no synthetic bar labelled outside the traded sequence MAY be emitted

#### Scenario: Quality is inherited by a derived bar
- **WHEN** a thirty-minute group is formed
- **THEN** each validity flag MUST be the logical AND of the source bars' flags
- **AND** `caliber_epoch` MUST equal the group's segment
- **AND** `derived_from_period` MUST be `5`
- **AND** `manual_fix` MUST be true if any source bar is manually fixed

### Requirement: Vendor Import SHALL Validate Before Commit And Be Reversible

The import pipeline SHALL validate a dataset before writing to production and SHALL provide a
single-statement rollback. Validation SHALL cover unique and strictly increasing timestamps, OHLC
envelope self-consistency, positive prices, per-day bar-count distribution, daily-close agreement
against an existing authoritative daily series, and a quality-distribution report.

Rollback SHALL be possible by deleting rows for the vendor source only, with quality rows removed
by cascade.

#### Scenario: A dataset fails pre-flight validation
- **WHEN** generated bars contain a duplicate timestamp, a non-positive price, or an OHLC envelope
  violation
- **THEN** the import MUST abort before any production write
- **AND** it MUST report the offending rows

#### Scenario: Post-import reconciliation is executed
- **WHEN** the import completes
- **THEN** row counts, per-day bar distribution, OHLC self-consistency, quality-row count and
  quality distribution MUST be verifiable by SQL against the manifest values

#### Scenario: The import is rolled back
- **WHEN** `DELETE FROM k WHERE source = '<vendor_source>'` is executed
- **THEN** all vendor bars and their `k_quality` rows MUST be removed
- **AND** rows of `ef`, `tdx`, `qmt` and other vendor sources MUST remain unchanged

### Requirement: Local Dev Data Layer SHALL Splice Sources With Explicit Precedence And Cache Parsed Series

The local development data layer (`tools/strategy-dev`) SHALL produce a single strictly
ascending series per `(code, period)` by merging all persisted sources and keeping exactly one
bar per timestamp, using the explicit precedence `qmt > tdx > vendor_* > ef`. Splicing MUST occur
only in the local file cache and MUST NOT write to the database or alter the single-source
backtest contract.

Parsed series SHALL be cached in-process keyed by absolute path with modification-time and size
invalidation.

#### Scenario: Local sync merges vendor and QMT
- **WHEN** the same symbol/period has both a `qmt` and a vendor bar for a timestamp
- **THEN** the emitted JSON MUST contain exactly one bar for that timestamp
- **AND** that bar MUST come from `qmt`

#### Scenario: Vendor extends beyond QMT coverage
- **WHEN** a timestamp exists only under a vendor source
- **THEN** the emitted JSON MUST contain the vendor bar
- **AND** the output sequence MUST remain strictly ascending with no duplicate timestamps

#### Scenario: A series is requested twice
- **WHEN** the same symbol/period is requested again and the backing file is unchanged
- **THEN** the parsed series MUST be served from the in-process cache
- **AND** a changed file MUST invalidate the entry by mtime and size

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

### Requirement: ETF Basic Metadata Transform Shall Clean Real Vendor Parquet Fields Deterministically

The pure ETF basic metadata transform module SHALL validate required Parquet columns, filter rows via `ETF_DAILY_TS_CODE_PATTERN`, normalize `YYYY-MM-DD HH:mm:ss` and `'NaT'` dates, derive exchange from `ts_code` suffix, classify `asset_class` and `theme_group` deterministically, and resolve `tracking_index_code` via official `index_code` with `NAME:<normalized_index_name>` fallback capped at 128 characters.

#### Scenario: Real Parquet quirks including all-null index_code, constant exchange 'E', and 'NaT' dates are normalized
- **WHEN** `transformEtfBasicRows` processes rows matching real `etf_basic_data.parquet` (`csname=null`, `index_code=null`, `index_name=null`, `exchange='E'`, `list_date='2026-03-30 00:00:00'` or `'NaT'`, including `530xxx.SH` and `551xxx.SH`)
- **THEN** `exchange` MUST derive strictly from the `ts_code` suffix (`'SH'` or `'SZ'`), `list_date` / `setup_date` MUST normalize to `'YYYY-MM-DD'` or `null` for `'NaT'`
- **AND** `trackingIndexCode` MUST fall back deterministically to `NAME:<normalized_index_name>` (grouping peer ETFs such as `512880.SH`, `512000.SH`, and `560400.SH` under identical `NAME:中证全指证券公司`) within 128 characters
- **AND** `assetClass` and `themeGroup` MUST classify `530060.SH` as `BROAD_ETF`/`BROAD_INDEX`, `551800.SH` as `BOND_ETF`/`FIXED_INCOME`, `512880.SH` as `SECTOR_ETF`/`BROKER_FIN`, and `520790.SH` as `CROSS_BORDER_ETF`/`CROSS_BORDER`

#### Scenario: Non-ETF funds and malformed codes are skipped while duplicates and corrupt fields fail closed
- **WHEN** `transformEtfBasicRows` encounters 7-digit delisted codes (`5012011.SH`), non-ETF funds (`150019.SZ`, `501018.SH`, `158001.SZ`), duplicate `ts_code`, invalid calendar dates, negative `mgt_fee`, or official `index_code` longer than 128 characters
- **THEN** malformed codes MUST increment `skippedInvalidCodeRows` and valid 6-digit non-ETF funds MUST increment `skippedNonEtfRows`
- **AND** duplicate ETF codes, empty `cname`/`etf_type`, invalid calendar dates, negative `mgt_fee`, or oversized official `index_code` MUST throw `EtfBasicImportError`

#### Scenario: Official index_code overrides derived NAME fallback when populated
- **WHEN** a vendor row provides non-empty `index_code = '399975.sz'` and `index_name = '中证全指证券公司指数'`
- **THEN** `trackingIndexCode` MUST equal `'399975.SZ'` and `trackingIndexName` MUST equal `'中证全指证券公司指数'` without incrementing `fallbackTrackingIndexRows`

### Requirement: ETF Basic Metadata CLI Shall Support Dry-Run, Offline Validation, And Idempotent Batched Upsert

The ETF basic metadata CLI (`data:etf-basic-import`) SHALL read database credentials solely from `mysql_server_*` environment variables, support zero-write `--dry-run` and `--dry-run --offline`, optionally register missing ETFs using `csname -> cname -> name` display names, and upsert `etf_metadata` in transactional 500-row batches. `etf-daily-import` SHALL apply the same `csname -> cname -> name` fallback.

#### Scenario: Offline dry-run validates Parquet and emits manifest with zero database connections
- **WHEN** `pnpm data:etf-basic-import -- --input ~/股票数据/etf_basic_data.parquet --dry-run --offline` executes
- **THEN** it MUST validate all rows with synthetic IDs, write `etf_basic_manifest.json` containing counts by `assetClass`, `themeGroup`, `nullListDateRows`, and `fallbackTrackingIndexRows`, and perform zero MySQL connections

#### Scenario: Formal import upserts idempotently in 500-row batches and registers missing securities when requested
- **WHEN** formal `data:etf-basic-import` runs against MySQL with `--register-missing-securities`
- **THEN** missing ETFs MUST be registered idempotently into `securities` (`type='STOCK'`, `status=1`, `name = csname ?? cname`) and `security_source_configs` (`source='qmt'`), followed by transactional 500-row `INSERT INTO etf_metadata (...) VALUES ... ON DUPLICATE KEY UPDATE ...`
- **AND** re-running the import MUST converge to identical row counts and updated metadata values without duplicate key errors

#### Scenario: etf-daily-import falls back to cname when csname is all-null
- **WHEN** `tools/market-data-import/etf-daily-import.ts` invokes `readEtfBasicNameMap` on a Parquet file whose `csname` column is all `null` and whose `cname` column is populated
- **THEN** it MUST resolve each ETF's display name from `cname` (using per-row precedence `csname -> cname -> name`) instead of returning an empty map
