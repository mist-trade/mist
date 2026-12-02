## ADDED Requirements

### Requirement: PanelFrame Shall Expose Opt-In Projected TypedArray View While Keeping toColumns Unchanged
`PanelFrame` SHALL expose an opt-in `toTypedColumns(options?)` method supporting `extraColumns` projection and `includeAdjFactor`, returning `Float64Array` (`NaN` for nulls), `Uint8Array` boolean masks, and RLE-indexed security runs while reusing `raw` TypedArrays on cache miss. Existing `toColumns()` SHALL retain its exact plain-array contract and memoization.

#### Scenario: Projected TypedArray extraction skips unused columns and matches toColumns values
- **WHEN** `frame.toTypedColumns({ extraColumns: ['ema10', 'atr20'], includeAdjFactor: false })` runs on a multi-security `PanelFrame` (both cache miss and Parquet cache hit)
- **THEN** it MUST omit `adjFactor`, `listedTradingDays`, and `avgAmount20` from deserialization
- **AND** every finite value MUST equal `frame.toColumns()` bit-for-bit, every warmup `null` MUST map to `NaN`, boolean masks MUST map to `Uint8Array` (`1`/`0`), and `securityRunStarts`/`securityRunLengths` MUST reconstruct `securityCode` identically

#### Scenario: Existing toColumns contract and memoization remain strictly unchanged
- **WHEN** a caller invokes `frame.toColumns()` twice on any `PanelFrame`
- **THEN** both calls MUST return the identical memoized `PanelColumnsView` instance with plain JS `number[]`, `boolean[]`, and `string[]` arrays preserving `null` warmup values

### Requirement: MySQL Panel Adapter Shall Pack Single-Query Daily Rows Directly Into TypedArrays
For single-query `PROVIDER` and `PRIORITY` daily panel loads ordered by `security_id ASC, timestamp ASC[, FIELD(source)]`, `MySqlPanelDataAdapter` SHALL deduplicate adjacent `(securityId, timestampMs)` rows in `O(1)` memory and pack `PanelRawColumnarData` TypedArrays directly in `(secIdx, timestampMs)` order without intermediate row-object sorting.

#### Scenario: Single-query priority load deduplicates overlaps and preserves caller secIdx ordering
- **WHEN** `MySqlPanelDataAdapter.loadDailyPanel` runs in `priority` or `provider` mode with overlapping `qmt`/`vendor_a` rows where DB `security_id` order differs from caller `securityCodes` order
- **THEN** each `(securityId, timestampMs)` MUST retain only the highest-priority source row in `O(1)` dedup memory
- **AND** the resulting `PanelFrame` MUST be bit-for-bit identical in row order, watermark, and column values to `LocalFixturePanelDataAdapter` and the legacy sort path
