## MODIFIED Requirements

### Requirement: Each Backtest Run Shall Have One Total Consumed-Bar Limit

Every run SHALL enforce one mode-aware `BACKTEST_MAX_BARS_PER_RUN` limit governed by `BACKTEST_EXECUTION_MODE` (`standard`, `portfolio`, or `unlimited`, defaulting to `standard`), validated by `backtestEnvSchema` and injected via `ConfigService`. `standard` SHALL preserve legacy limits, `portfolio` SHALL scale for multi-ETF 5m runs, and `unlimited` SHALL be forbidden in `production`.

#### Scenario: Consumed-bar limit configuration is omitted or explicit
- **WHEN** `BACKTEST_EXECUTION_MODE` is omitted or set to `standard` and `BACKTEST_MAX_BARS_PER_RUN` is omitted
- **THEN** `backtestEnvSchema` MUST supply `BACKTEST_EXECUTION_MODE='standard'` and `BACKTEST_MAX_BARS_PER_RUN=10000000`
- **AND** explicit values in `standard` mode MUST be integers from `10000` through `50000000`
- **AND** invalid values MUST fail `apps/backtest` startup without a business-code fallback
- **AND** HTTP, RPC, strategy definitions, and callers MUST NOT supply or override the limit

#### Scenario: Portfolio mode supports 17.6M 5m bar scale without bar-limit tripping
- **WHEN** `BACKTEST_EXECUTION_MODE` is set to `portfolio`
- **THEN** `backtestEnvSchema` MUST default `BACKTEST_MAX_BARS_PER_RUN` to `50000000` and accept integers from `10000` through `200000000`
- **AND** `resolveBacktestMaxBarsPerRun('portfolio', undefined)` MUST return `50000000` so 150 ETFs × 10 years of 5m bars (~17.6M raw bars / ~36M consumed ticks) MUST NOT trigger `BACKTEST_BAR_LIMIT_EXCEEDED`
- **AND** values above `200000000` or below `10000` MUST fail schema validation

#### Scenario: Unlimited mode disables bar cap only outside production while keeping timeout guard
- **WHEN** `BACKTEST_EXECUTION_MODE` is set to `unlimited` with `NODE_ENV` equal to `development` or `test`
- **THEN** `backtestEnvSchema` MUST default `BACKTEST_MAX_BARS_PER_RUN` to `0` and accept `0` or integers from `10000` through `200000000`
- **AND** `resolveBacktestMaxBarsPerRun('unlimited', 0)` MUST return `Number.POSITIVE_INFINITY`
- **AND** `ReplayBudget.consume()` MUST bypass `BACKTEST_BAR_LIMIT_EXCEEDED` while continuing to enforce `BACKTEST_RUN_TIMEOUT_MS` (`BACKTEST_EXECUTION_TIMEOUT`)

#### Scenario: Unlimited mode is rejected in production
- **WHEN** `NODE_ENV` is `production` and `BACKTEST_EXECUTION_MODE` is `unlimited`
- **THEN** `backtestEnvSchema` validation MUST fail with an explicit error referencing `BACKTEST_EXECUTION_MODE=unlimited` and `NODE_ENV=production`

#### Scenario: A target universe is prepared for replay
- **WHEN** a Backtest request or persisted run provides `targetUniverse`
- **THEN** the public DTO MUST require at least one syntactically valid target item
- **AND** the runner MUST resolve canonical targets to securityId identities and deduplicate by securityId
- **AND** one security identity MUST NOT create duplicate replay groups or duplicate consumed-bar counts
- **AND** an anomalous persisted empty or syntactically invalid universe MUST fail before historical paging with stable class `BACKTEST_TARGET_UNIVERSE_EMPTY`
- **AND** a syntactically valid target missing from the Security registry MUST instead use the approved `SECURITY_NOT_FOUND` target-issue path
- **AND** it MUST NOT represent an invalid empty universe as a successful zero-signal run

#### Scenario: Historical bars are consumed across replay groups
- **WHEN** a canonical historical bar is about to enter quantity projection or strategy evaluation
- **THEN** the run MUST increment one total consumed-bar count
- **AND** the count MUST span every deduplicated securityId, source, and period replay group in the run
- **AND** bars before public `startAt` that are consumed to seed quantity forward-fill MUST also count
- **AND** seed bars MUST remain ineligible for result publication before `startAt`

#### Scenario: The consumed-bar count exactly reaches the configured limit
- **WHEN** processing one bar makes the total count equal the resolved finite `maxBars` limit
- **THEN** that bar MAY be evaluated and the run MAY complete if no further bar exists
- **AND** the limit MUST NOT cause an off-by-one failure at the exact boundary

#### Scenario: Another bar would exceed the configured limit
- **WHEN** the runner is about to consume bar `maxBars + 1` under any finite limit
- **THEN** it MUST stop subsequent page consumption, evaluation, and ordinary result persistence for that run
- **AND** it MUST invoke the existing single failure-cleanup transaction with stable class `BACKTEST_BAR_LIMIT_EXCEEDED`
- **AND** it MUST NOT publish partial success, shorten the requested range, or retain partial result rows after a successful conditional RUNNING-to-FAILED cleanup
- **AND** the run's execution slot MUST be released and other active runs MUST continue unaffected
- **AND** the failed run MUST NOT be retried, resumed, restored, or requeued automatically

#### Scenario: Other possible per-run caps are inspected
- **WHEN** V1 validates or executes a Backtest request
- **THEN** it MUST NOT add a period-specific date-range matrix, a separate target-count cap, a result-count cap, or another date-span cap
- **AND** it MUST NOT execute a preliminary `COUNT(*)` to estimate total historical bars
- **AND** fixed replay pages, the cooperative deadline, and total consumed-bar limit MUST retain separate I/O, time, and total-work responsibilities
