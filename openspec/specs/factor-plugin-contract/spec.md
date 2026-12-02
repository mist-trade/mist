# factor-plugin-contract Specification

## Purpose
Define the stateless, domain-neutral factor plugin contract, plugin metadata registry, opinion scoring protocol, and external HTTP plugin bridge.

## Requirements

### Requirement: Factor Plugin Standard Contract And Pure Function Evaluation
Every factor plugin SHALL implement the `FactorPlugin` interface. The `evaluate(context, params)` method MUST be an idempotent pure function without side effects, without modifying external state or writing to the database. All market data and historical bars MUST be injected via read-only `FactorContext`.

#### Scenario: Plugin evaluates context and outputs opinion
- **WHEN** `evaluate` is invoked with valid `FactorContext` and optional params
- **THEN** it MUST return a deterministic `FactorOpinion` (`action`, `reason`, and optional `badgeText`, `displayTag`, `styleMeta`, `evidence`) without a `confidence` property
- **AND** it MUST NOT mutate the input `FactorContext` or global application state

#### Scenario: Plugin consumes normalized strategy bars
- **WHEN** a plugin evaluates price action
- **THEN** it MUST consume pre-normalized `ProjectedStrategyBar[]` from `context.bars` without performing private imputation or price adjustment

### Requirement: Factor Opinion Output And Whitebox Evidence
Every plugin evaluation SHALL emit a `FactorOpinion` specifying action (`BUY`, `SELL`, or `NEUTRAL`), human-readable reason string, and optional structured evidence object for whitebox attribution. Heuristic numeric confidence scores are physically removed from the contract.

#### Scenario: Structured evidence is captured for trace inspection
- **WHEN** a plugin (such as Chan BSP or Capital Flow) determines an opinion
- **THEN** it MAY attach structured domain data into `evidence` (e.g. `{ zd, zg }` or `{ netInflow }`)
- **AND** the evidence MUST be serializable for persisted signal records and frontend drawer rendering

### Requirement: Factor Plugin Registry And Classification
The engine SHALL maintain a singleton `FactorPluginRegistry` allowing plugins to be registered, queried by unique identifier (`plugin.<category>.<name>`), and listed by `FactorCategory` (`REGIME`, `FUNDAMENTAL`, `CAPITAL`, `EVENT`, `TECHNICAL`, `CHAN`, `AI_SENTIMENT`).

#### Scenario: Plugin registration and lookup
- **WHEN** an application boots and registers factor plugins
- **THEN** each plugin MUST be accessible via `registry.get(pluginId)`
- **AND** duplicate registrations with the same identifier MUST be rejected or logged

### Requirement: External HTTP Factor Plugin Protocol
The engine SHALL support external AI/Python factor evaluation through a standard `HttpProxyFactorPlugin`. Calls MUST be bounded by a strict timeout (default 200ms).

#### Scenario: External HTTP factor evaluates within deadline
- **WHEN** an external HTTP plugin receives context attributes and responds with HTTP 200 within timeout
- **THEN** its parsed `action`, `reason`, and `evidence` MUST be returned to the decision flow

#### Scenario: External HTTP factor times out or errors
- **WHEN** an external HTTP plugin fails to respond within the configured timeout or returns a 5xx error
- **THEN** `HttpProxyFactorPlugin` MUST degrade safely to `{ action: 'NEUTRAL', reason: 'Timeout' }`
- **AND** it MUST NOT throw unhandled exceptions or block the primary evaluation pipeline

### Requirement: Chan BSP Factor Plugin Shall Share One MACD Computation Per Bar Evaluation
`ChanBspFactorPlugin` SHALL compute `computeMacdSeries` and extract K-line timestamps at most once per bar evaluation and pass them into all duan zero-retracement checks and `computeChanUnitForces`, preserving three-lane signal homogeneity across realtime, backtest, and simulation.

#### Scenario: Duan-level Chan BSP evaluates multiple channels on a bar
- **WHEN** `ChanBspFactorPlugin.evaluate` runs in `duan` mode over a bar window with multiple duan channels
- **THEN** `computeMacdSeries` executes once for the bar and emitted `FactorOpinion` and geometry payloads match baseline outputs exactly

### Requirement: External Plugin Loader Shall Cache Discovered Entry Files Per Process
`ExternalFactorPluginLoader.resolveEntryFiles` SHALL cache resolved filesystem entry lists keyed by candidate base path for the lifetime of the process to avoid repeated synchronous directory scans, and SHALL invalidate the cache whenever `setCustomPaths` or `resetConfiguration` is called.

#### Scenario: Repeated plugin or exit-policy creation reuses cached discovery
- **WHEN** `loadPlugins` or `createVirtualExitPolicy` is called repeatedly with unchanged paths
- **THEN** filesystem probing (`existsSync`, `statSync`, `readdirSync`) executes only on the first lookup for each candidate path

#### Scenario: Configuration reset invalidates entry-file cache
- **WHEN** `setCustomPaths` or `resetConfiguration` is invoked
- **THEN** the entry-file cache is cleared so subsequent calls re-scan the updated paths
