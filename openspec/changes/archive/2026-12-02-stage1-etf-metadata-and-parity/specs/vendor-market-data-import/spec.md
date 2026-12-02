## ADDED Requirements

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
