## MODIFIED Requirements

### Requirement: Append Quantity Imputation Shall Match Hydration Zero-Anomaly Semantics

For non-suspended bars (`isSuspended !== true`), `StrategySeriesImputer.append` SHALL evaluate quantity fields (`volume` and `amount`) using `isQuantityAnchor` identically to `imputeSeries` (`hydrate`): valid canonical `'0'` strings SHALL NOT be treated as `'observed'` anchors and SHALL forward-fill from the active same-day anchor or remain `'unavailable'` when none precedes them.

#### Scenario: Incremental append forward-fills canonical zero volume identically to hydrate
- **WHEN** a hydrated or live window contains a valid non-zero volume bar followed by a same-day non-suspended bar with `volume: '0'`
- **THEN** `append` MUST emit `resolution: 'forwardFilled'` and carry the prior anchor's `effective` volume, matching `imputeSeries`

## ADDED Requirements

### Requirement: Suspended Bars Shall Bypass Quantity Imputation And Never Serve As Anchors

When a bar has `isSuspended === true`, both `imputeSeries` (`hydrate`) and `StrategySeriesImputer.append` SHALL bypass `backfilled` and `forwardFilled` quantity imputation for `volume` and `amount`, SHALL retain fail-closed canonical decimal validation for non-null strings, and SHALL exclude the suspended bar from serving as a same-day quantity anchor for neighboring bars.

#### Scenario: Suspended bar with zero volume and amount is preserved without forward-fill or back-fill
- **WHEN** a trading day contains a normal bar (`volume: '100'`, `amount: '2000'`) followed by a suspended bar (`isSuspended: true`, `volume: '0'`, `amount: '0'`) and optionally a later normal bar (`volume: '300'`, `amount: '6000'`)
- **THEN** both `imputeSeries` and incremental `hydrate` plus `append` MUST project the suspended bar's `volume` and `amount` as `{ raw: '0', effective: '0', resolution: 'observed' }`
- **AND** neither `forwardFilled` nor `backfilled` MUST occur on the suspended bar

#### Scenario: Suspended bar with null quantities remains unavailable without fill
- **WHEN** a suspended bar (`isSuspended: true`) carries `volume: null` and `amount: null` alongside same-day non-zero anchors
- **THEN** both `imputeSeries` and `append` MUST project `volume` and `amount` as `{ raw: null, effective: null, resolution: 'unavailable' }`

#### Scenario: Suspended bar does not contaminate same-day anchors for subsequent non-suspended bars
- **WHEN** a trading day has bar 1 (`volume: '120'`, `amount: '2400'`), bar 2 (`isSuspended: true`, `volume: '0'`, `amount: '0'`), and bar 3 (`isSuspended: false`, `volume: '0'`, `amount: '0'`)
- **THEN** across `imputeSeries`, `hydrate([b1]) + append(b2) + append(b3)`, and `hydrate([b1, b2]) + append(b3)`, bar 3 MUST forward-fill from bar 1 (`effective: '120'` and `'2400'`) rather than from suspended bar 2

#### Scenario: Suspended bar still fails closed on malformed decimal strings
- **WHEN** a bar with `isSuspended: true` has non-canonical `volume: '0.00000000'` or `amount: 'bad'`
- **THEN** both `imputeSeries` and `append` MUST throw `TypeError` via `Decimal8.parseCanonical`
