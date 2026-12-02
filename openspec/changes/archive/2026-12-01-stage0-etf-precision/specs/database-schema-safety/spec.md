## ADDED Requirements

### Requirement: K OHLC Price Columns Use DECIMAL(20,4)
The canonical `k` table SHALL store `open`, `high`, `low`, and `close` as `DECIMAL(20,4) NOT NULL` through forward-only migration `040_expand_k_price_decimal4.sql`, mirrored by `precision: 20, scale: 4` on `libs/shared-data/src/entities/k.entity.ts`, so 3-decimal ETF quotes and 4-decimal forward-ratio adjusted historical prices persist without truncation. Previously applied migrations SHALL remain byte-identical.

#### Scenario: Migration 040 and K entity metadata remain aligned
- **WHEN** `deploy/database/migrations/040_expand_k_price_decimal4.sql` and `libs/shared-data/src/entities/k.entity.ts` are inspected by `database-schema-safety.spec.ts`
- **THEN** the migration MUST alter `k` with `MODIFY COLUMN` to `decimal(20,4) NOT NULL` for all four OHLC columns
- **AND** `K` entity metadata MUST declare `precision: 20` and `scale: 4` for `open`, `high`, `low`, and `close`

#### Scenario: Real MySQL schema and 4-decimal price values round-trip without truncation
- **WHEN** `k-decimal.mysql.spec.ts` runs against a migrated MySQL instance
- **THEN** `information_schema.COLUMNS` MUST report `decimal(20,4)` and `IS_NULLABLE = 'NO'` for `open`, `high`, `low`, and `close`
- **AND** writing and reading `'0.5010'`, `'1.2345'`, `'3900.0000'`, and `'0.0000'` MUST preserve all 4 fractional digits exactly
