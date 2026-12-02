## MODIFIED Requirements

### Requirement: The Indicator Dependency Shall Be Confined To The Core

The legacy `technicalindicators` package SHALL remain uninstalled. Direct `nodejs-polars` imports (including subpaths) SHALL be confined exclusively to two authorized directories: `libs/indicators/src/` and `libs/market-data/src/panel/`. All other libraries and applications SHALL consume indicator math through `@app/indicators` pure functions without depending on Indicator HTTP APIs.

#### Scenario: The repository is scanned for the indicator dependency
- **WHEN** all `libs/**` and `apps/**` non-spec TypeScript sources are scanned for math library imports
- **THEN** no source file MUST import `technicalindicators`
- **AND** only files under `libs/indicators/src/` or `libs/market-data/src/panel/` MUST contain imports of `nodejs-polars` or `nodejs-polars/*`
- **AND** files under `apps/**`, `libs/strategy/**`, and non-panel `libs/market-data/src/` MUST remain forbidden from importing `nodejs-polars`

#### Scenario: A runtime consumes indicator values without the public Indicator HTTP API
- **WHEN** a backtest or realtime consumer needs indicator values
- **THEN** it MAY import `@app/indicators` directly
- **AND** it MUST NOT depend on the public Indicator HTTP API for indicator computation

### Requirement: Indicator Computation Core Shall Confine Polars Dependency and Prevent Type Leakage

`@app/indicators` SHALL encapsulate `nodejs-polars` internally without exporting Polars classes, types, or instances in its public signatures; inputs and outputs SHALL remain standard TypeScript primitives and Mist structures. Cross-repository `nodejs-polars` confinement SHALL be enforced by `indicators-boundary.guard.spec.ts` using an explicit two-root allowlist (`libs/indicators/src/` and `libs/market-data/src/panel/`).

#### Scenario: An external consumer imports time-series primitives from @app/indicators
- **WHEN** any external module imports from `@app/indicators`
- **THEN** it MUST access only standard TypeScript types (`TimeSeriesResult`, option interfaces, `IndicatorInputError`)
- **AND** no `nodejs-polars` classes, types, or instances MUST be accessible or required

#### Scenario: Boundary guard verifies nodejs-polars confinement
- **WHEN** `libs/indicators/src/indicators-boundary.guard.spec.ts` executes
- **THEN** it MUST permit `nodejs-polars` imports only inside `libs/indicators/src/` and `libs/market-data/src/panel/`
- **AND** it MUST fail on any `nodejs-polars` or `nodejs-polars/*` import outside those two directories (including `apps/` and `libs/strategy/`)
