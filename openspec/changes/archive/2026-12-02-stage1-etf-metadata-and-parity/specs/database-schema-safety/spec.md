## ADDED Requirements

### Requirement: ETF Static Metadata Uses Independent One-To-One Association Table (Migration 041)

The database SHALL store ETF classification metadata in an independent one-to-one `etf_metadata` table via forward-only migration `041_create_etf_metadata.sql`, linked to `securities(id)` by a unique signed-integer foreign key without altering `securities` or migrations `001`–`040`. `EtfMetadata` SHALL mirror every column, `varchar(128)` tracking-index width, index, and audit timestamp, and SHALL register in `MIST_ENTITIES`.

#### Scenario: Migration 041 DDL and EtfMetadata entity metadata remain aligned
- **WHEN** `database-schema-safety.spec.ts` inspects `deploy/database/migrations/041_create_etf_metadata.sql` and `libs/shared-data/src/entities/etf-metadata.entity.ts`
- **THEN** the migration MUST create `etf_metadata` with signed `security_id int NOT NULL`, `UNIQUE KEY uq_etf_metadata_security_id`, `UNIQUE KEY uq_etf_metadata_ts_code`, `CONSTRAINT fk_etf_metadata_security FOREIGN KEY (security_id) REFERENCES securities (id) ON DELETE CASCADE ON UPDATE RESTRICT`, `tracking_index_code varchar(128) NULL`, `tracking_index_name varchar(128) NULL`, all 7 `asset_class` enum values (`SECTOR_ETF`, `BROAD_ETF`, `BOND_ETF`, `MONEY_ETF`, `COMMODITY_ETF`, `CROSS_BORDER_ETF`, `OTHER_ETF`), and secondary indexes on `asset_class`, `tracking_index_code`, `theme_group`, and `list_date`
- **AND** `EtfMetadata` decorators MUST declare identical column names, lengths, indexes, foreign key constraint name, and nullable `null` defaults while migrations `001`–`040` remain unchanged

#### Scenario: Entity graph, snake_case naming, and audit timestamp guards pass
- **WHEN** `entity-graph.spec.ts`, `managed-column-naming.spec.ts`, `audit-timestamp-metadata.spec.ts`, and `notification-entities.spec.ts` execute without a database
- **THEN** `MIST_ENTITIES` MUST build metadata cleanly with unidirectional `EtfMetadata -> Security` without modifying `Security`
- **AND** every `EtfMetadata` camelCase property MUST map to a pure `snake_case` physical column and `createdAt`/`updatedAt` MUST map to `created_at`/`updated_at`
