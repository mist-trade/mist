## ADDED Requirements

### Requirement: Research Series Builder Shall Support Zero-Copy Subarray Slicing Over Structural Typed Columns
`buildDailySecuritySeries` SHALL structurally accept both legacy `ResearchPanelColumns` and TypedArray views carrying `ArrayLike<number>`, `Uint8Array` masks, and RLE run boundaries without importing `@app/market-data/panel` or `nodejs-polars`. When rows per security are contiguous and strictly ascending, it SHALL slice numeric columns via zero-copy `subarray()`.

#### Scenario: Zero-copy typed series matches legacy boxed series across Phase 2 and Phase 3
- **WHEN** `buildDailySecuritySeries` consumes `frame.toTypedColumns({ extraColumns: SECTOR_IGNITION_REQUIRED_FEATURE_ALIASES, includeAdjFactor: false })` and legacy `frame.toColumns()` on identical multi-security panels
- **THEN** both outputs MUST preserve identical `securityCode` ASCII ordering, `tradingDays`, and finite feature values (with `NaN` and `null` handled identically by `Number.isFinite` guards)
- **AND** contiguous runs MUST reuse underlying `Float64Array` buffers via `subarray()` without violating `strategy-boundary.guard.spec.ts`

### Requirement: Phase 3 Ablation Shall Precompute Entry-Only Context Without S1 Stop-Mode Leakage
`runPhase3ExitAblation` SHALL precompute per-security `[evalStartIdx, evalEndIdx]`, one-word limit flags, and entry-only trigger fields excluding `s1SlInitMode` and `initialDefensePriceLi`, use a flat-day zero-`BigInt` MTM fast path, and score all 15 IS variants via one batched Polars call. `pnpm research:sector-ignition` SHALL inject `POLARS_MAX_THREADS=4` and complete under `2.5s` with zero numerical drift.

#### Scenario: Axis 1 variants V02 and V03 derive initial S1 stops exclusively from their own exitConfig
- **WHEN** `runPhase3ExitAblation` executes all 15 variants using shared `PrecomputedSecurityContext` built from `lockedEntryConfig`
- **THEN** `V02_S1_ENTRY_OPEN` and `V03_S1_BODY_MID` MUST compute initial `unifiedStopPriceLi` from their own `exitConfig.s1SlInitMode` rather than any cached baseline stop price
- **AND** all 15 ablation variants, Temporal OOS, Holdout OOS, trade counts, and `GO / NO_GO` verdicts MUST match the unoptimized `/tmp/baseline-before/` golden baseline within `1e-12` (exact equality on 4-decimal metrics and counts)

#### Scenario: Full 10-year real-DB verification CLI finishes under 2.5 seconds with POLARS_MAX_THREADS capped
- **WHEN** `pnpm research:sector-ignition` runs against test MySQL (`13306`, 951 ETFs / 764,937 daily rows) with `toTypedColumns` projection and `POLARS_MAX_THREADS=4`
- **THEN** `toTypedColumns` MUST complete in `<= 0.35s`, `Phase 3` in `<= 0.75s`, and end-to-end wall time in `<= 2.50s` while preserving bit-identical JSON and Markdown verdicts
