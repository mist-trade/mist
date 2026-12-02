## ADDED Requirements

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
