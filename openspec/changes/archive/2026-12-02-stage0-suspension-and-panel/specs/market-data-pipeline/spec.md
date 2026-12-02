## ADDED Requirements

### Requirement: Historical Market Data Mapping Shall Propagate QMT Suspension Flag Onto StrategyBar

`StrategyBar` SHALL expose an optional `isSuspended?: boolean` property populated from `k_extensions_qmt.suspend_flag` across TypeORM and raw `mysql2` historical loaders. Mapping helpers SHALL resolve integer `suspend_flag` deterministically and SHALL omit `isSuspended` whenever no suspension metadata is present so existing strict equality contracts remain unbroken.

#### Scenario: QMT non-zero suspend_flag maps to isSuspended true
- **WHEN** a historical `K` row has a joined `kExtensionQmt` record with `suspendFlag` equal to a finite non-zero integer (such as `1`)
- **THEN** `mapKToStrategyBar` and `prepareMarketData` MUST produce a frozen `StrategyBar` with `isSuspended: true`
- **AND** `resolveSuspendFlag(1)` MUST return `true`

#### Scenario: QMT zero suspend_flag maps to isSuspended false
- **WHEN** a historical `K` row has a joined `kExtensionQmt` record with `suspendFlag` equal to `0`
- **THEN** `mapKToStrategyBar` and `prepareMarketData` MUST produce a frozen `StrategyBar` with `isSuspended: false`
- **AND** `resolveSuspendFlag(0)` MUST return `false`

#### Scenario: Missing extension or null suspend_flag omits isSuspended key
- **WHEN** a `K` row comes from `vendor_a`, `tdx`, `ef`, or a `qmt` row whose `suspend_flag` is `null` or unjoined
- **THEN** `resolveSuspendFlag` MUST return `undefined`
- **AND** `createCanonicalStrategyBar`, `mapKToStrategyBar`, and `prepareMarketData` MUST omit the `isSuspended` property from the returned object
- **AND** invalid non-numeric `suspendFlag` values MUST throw `TypeError` (fail-closed)

### Requirement: TypeORM Historical K Readers Shall Left-Join QMT Suspension Metadata

The bidirectional `OneToOne` relation between `K.kExtensionQmt` and `KExtensionQmt.k` (`k_id`) SHALL be validly declared so TypeORM generates exact `LEFT JOIN k_extensions_qmt ON k_id = k.id` queries. Historical K readers in `BacktestMarketDataAdapter`, `SignalStrategyMarketDataAdapter`, and `IndicatorService` SHALL left-join `k_extensions_qmt` and project `k.id` plus `suspendFlag`.

#### Scenario: Backtest, realtime hydration, and indicator readers hydrate kExtensionQmt
- **WHEN** `BacktestMarketDataAdapter.readReplayPage`, `BacktestMarketDataAdapter.readSegment`, `SignalStrategyMarketDataAdapter.readCanonicalSegment`, or `IndicatorService.readCanonicalSegment` queries `k`
- **THEN** each query builder MUST select `k.id`, left-join `k.kExtensionQmt`, and select `kExtQmt.id` and `kExtQmt.suspendFlag`
- **AND** `BacktestMarketDataAdapter.loadReplayWindow` provider queries MUST request `relations: { kExtensionQmt: true }`

#### Scenario: Non-QMT rows survive LEFT JOIN without dropping bars
- **WHEN** a TypeORM query reads `source='vendor_a'`, `source='tdx'`, or `source='ef'` bars that have no matching `k_extensions_qmt` row
- **THEN** all matching `k` rows MUST be returned intact with `kExtensionQmt` null/undefined
- **AND** resulting `StrategyBar` objects MUST omit `isSuspended` without throwing
