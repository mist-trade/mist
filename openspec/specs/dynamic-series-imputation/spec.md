# dynamic-series-imputation Specification

## Purpose
Define the shared series imputer: one unified bidirectional rule for OHLC (four-tuple) and quantity fields, monotonic immutable effective values after hydration, and current-window operation without future look-ahead.

## Requirements

### Requirement: Series Imputation Shall Apply One Unified Bidirectional Rule To OHLC And Quantity Fields

The shared series imputer SHALL apply one unified rule to OHLC (open/high/low/close as a
four-tuple) and to quantity fields (volume/amount independently). A missing value inside the
sequence with a later valid anchor SHALL be back-filled from the nearest later anchor
(`backfilled`); a missing value at the end of the sequence SHALL be forward-filled from the
nearest earlier anchor (`forwardFilled`); a missing value with no anchor anywhere in the
sequence SHALL remain unavailable. An OHLC anchor SHALL require all four of open/high/low/close
to be present and finite; a quantity anchor SHALL require the field to be a valid canonical
decimal string. No interpolation, averaging or invented values SHALL be introduced.

#### Scenario: A leading missing value is imputed
- **WHEN** the sequence starts with a missing value and a later valid anchor exists
- **THEN** the leading value MUST be back-filled from the nearest later anchor
- **AND** its resolution MUST be `backfilled`

#### Scenario: A middle missing value is imputed
- **WHEN** a missing value sits between two anchors
- **THEN** it MUST be back-filled from the nearest later anchor (not the earlier one)
- **AND** its resolution MUST be `backfilled`

#### Scenario: A trailing missing value is imputed
- **WHEN** one or more trailing values are missing and an earlier anchor exists
- **THEN** each trailing value MUST be forward-filled from the nearest earlier anchor
- **AND** its resolution MUST be `forwardFilled`

#### Scenario: A sequence with no anchor remains unavailable
- **WHEN** no valid anchor exists anywhere in the sequence
- **THEN** every value MUST remain `unavailable`
- **AND** no empty or zero value MUST be invented

#### Scenario: An incomplete OHLC anchor is not an anchor
- **WHEN** only a subset of open/high/low/close is present and finite for a bar
- **THEN** that bar MUST NOT count as an OHLC anchor
- **AND** it MUST itself be imputed from the nearest complete anchor

### Requirement: Imputed Effective Values Shall Be Monotonic And Immutable Once Determined

The projection view SHALL guarantee that once a bar's effective value is determined it never
changes: a hydrated segment (history page, current-day sealed bars, backtest page) SHALL be
imputed deterministically in one pass and frozen; an incrementally appended bar SHALL be
forward-filled only from the last determined anchor and then frozen; a capacity trim SHALL drop
the oldest bars without recomputing the rest. The imputer SHALL NOT recompute the whole window
on each append, so a previously trailing missing value MUST NOT be rewritten when later bars
arrive. Trading-day boundaries SHALL reset the imputation group state, consistent with the
existing quantity projection.

#### Scenario: A hydrated segment is frozen
- **WHEN** a segment is hydrated and imputed
- **THEN** every bar's effective value MUST be final
- **AND** later appends MUST NOT rewrite any of those values

#### Scenario: An appended bar is forward-filled and frozen
- **WHEN** a new bar with a missing field is appended
- **THEN** it MUST be forward-filled from the last determined anchor
- **AND** its value MUST be final
- **AND** a bar that was trailing-missing at hydration MUST NOT be rewritten by the append

#### Scenario: A capacity trim keeps remaining values
- **WHEN** the window trims its oldest bars
- **THEN** the remaining bars MUST keep their previously determined effective values
- **AND** no recomputation of remaining bars MUST occur

### Requirement: Imputation Shall Operate On The Current Evaluation Window Without Look-Ahead

The imputer SHALL treat its input as the current evaluation window whose last bar is the current
evaluation point. Back-filling within the window MAY use only anchors not later than the current
point. Realtime and backtest consumption SHALL therefore observe the same imputation semantics
with no future information.

#### Scenario: Backtest consumes the same imputation semantics
- **WHEN** a backtest evaluates a point t over its current window
- **THEN** the imputation of that window MUST use only anchors at or before t
- **AND** the result MUST equal what the realtime path would produce at the same window

### Requirement: Append Quantity Imputation Shall Match Hydration Zero-Anomaly Semantics

For non-suspended bars (`isSuspended !== true`), `StrategySeriesImputer.append` SHALL evaluate quantity fields (`volume` and `amount`) using `isQuantityAnchor` identically to `imputeSeries` (`hydrate`): valid canonical `'0'` strings SHALL NOT be treated as `'observed'` anchors and SHALL forward-fill from the active same-day anchor or remain `'unavailable'` when none precedes them.

#### Scenario: Incremental append forward-fills canonical zero volume identically to hydrate
- **WHEN** a hydrated or live window contains a valid non-zero volume bar followed by a same-day non-suspended bar with `volume: '0'`
- **THEN** `append` MUST emit `resolution: 'forwardFilled'` and carry the prior anchor's `effective` volume, matching `imputeSeries`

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
