# trading-engine Specification

## Purpose

Define the **Unified Trading Engine** (`Signal Layer → Unified Trading Engine` two-layer unidirectional architecture, consolidated 2026-11-26).

There is no separate standalone "Aggregation Layer → Trading Layer" split. The **Unified Trading Engine** encompasses the full downstream lifecycle after `StrategyEvaluationKernel` emits raw `KernelSignal`s:

1. **Aggregation**: signal persistence (`StrategySignal` / `StrategyAlertEvent`), pure deterministic grouping by `(securityId, effectiveTime)` (`groupSignals`), attribution trace assembly, and V2 fanout/channel delivery.
2. **Decision & Ledger**: deterministic rule-pipeline arbitration (`TradingEngine.decide` / `surveilBar`), pluggable position sizing (`SizingStrategy`, default `AllInWithBuffer(0.95)`), event-sourced integer-li virtual ledger (`virtual_fill_events` + `foldVirtualFills`), and pure-accounting state machines (`PositionStateMachine` + `CapitalLedger`).
3. **Matching**: `SimulatedBroker` (Next-Bar / Next-5m-Bar Open causal execution, A-share T+1, limit-up/limit-down queues, fees/slippage) for backtest/dev/research, or assumed-fill projection for realtime virtual ledger.
4. **Formal Instruction Output**: structured `TradeInstruction[]`, auditable `TradeRejection[]`, and unified **Trading Manual** rendering (`buildTradingManual`).

## Requirements

### Requirement: Two-Layer Unidirectional Architecture And Ledger Closure
The system SHALL operate as a strict two-layer unidirectional pipeline: **Signal Layer → Unified Trading Engine**.

- **Signal-Layer Virtual State Machine Boundary**: Strategy or plugin-owned virtual position state machines (e.g. `VirtualExitPolicyPort` implementations such as `PriceLevelExitPolicy` or external strategy exit policies) exist **solely to enable plugins to emit `KernelSignal`s (especially exit signals)**. They SHALL be self-maintained inside the signal layer with zero dependency on trading-engine cash balances, broker fills, or `virtual_fill_events`.
- **Real-Ledger Closure Inside Trading Engine**: Any risk exit, forced liquidation, or account-driven closure originating from the trading engine's real/virtual execution ledger (such as `systemicCrunch` surveillance or account-level risk checks) SHALL close strictly inside the trading engine and directly emit formal `TradeInstruction`s.
- **No Reverse Signal Or Ledger Injection**: The trading engine MUST NEVER emit signals back into the signal layer, and MUST NEVER inject `virtual_fill_events` or `AccountSnapshot` back into `VirtualExitPolicyPort` or signal-layer plugins.

#### Scenario: Trading engine rejects entry due to insufficient cash and later receives exit signal
- **WHEN** the signal layer emits an `ENTRY` signal (recorded by its strategy-scoped virtual state machine), the trading engine rejects that entry with `INSUFFICIENT_CASH`, and the signal layer subsequently emits a `VIRTUAL_EXIT` signal
- **THEN** the trading engine MUST reject the exit signal with structured reason `NO_POSITION` and render it visibly in the Trading Manual
- **AND** the trading engine MUST NOT mutate or feed account state back into the signal layer

#### Scenario: Trading engine triggers market-level risk exit
- **WHEN** `TradingEngine.surveilBar` detects a market-level risk condition (e.g. `SYSTEMIC_CRUNCH`) while the execution ledger holds an active position
- **THEN** the trading engine MUST produce the exit `TradeInstruction` and update its own execution ledger internally
- **AND** it MUST NOT emit any reverse signal or callback into `StrategyEvaluationKernel`

---

### Requirement: Unified Signal Grouping Inside Trading Engine
Signal grouping by `(securityId, effectiveTime)` SHALL be implemented as a single pure domain function `groupSignals` shared across realtime fanout (`apps/signal` / `apps/notification`) and offline pipeline execution (`runTradingPipeline`). Grouping SHALL NOT use timers or persist separate group tables; message time SHALL equal `effectiveTime`.

#### Scenario: Realtime and offline pipeline produce identical groups
- **WHEN** the same set of `KernelSignal`s with identical `securityId` and `effectiveTime` are processed by realtime fanout and `runTradingPipeline`
- **THEN** both paths MUST produce identical `SignalGroupInput` groupings with deterministic ordering

---

### Requirement: Deterministic Rule-Pipeline Arbitration And Integer-Li Arithmetic
`TradingEngine.decide(group, snapshot)` SHALL be a pure deterministic function with zero I/O, wall-clock calls, or randomness.

- **Two-Phase Exit-First Consolidation**: Within a `(securityId, effectiveTime)` signal group, the engine SHALL NOT rank or arbitrate signals by `confidence`. Instead, it SHALL partition signals strictly via `resolveIntent(signal)` (`EXIT` / `RISK_CUT` vs `ENTRY`) and evaluate in two strict phases:
  1. **Phase 1 (`EXIT` Consolidation)**: Exclude any signal with `triggerPrice <= 0` as an individual `INVALID_PRICE` rejection; consolidate all remaining valid `EXIT` / `RISK_CUT` signals into **at most one full-exit `SELL` instruction** (carrying all contributing signals in `contributors` and electing a deterministic primary `idempotencyKey` anchor via numeric-aware anchor ordering without confidence). Cash released and position cleared by Phase 1 SHALL be immediately visible to Phase 2.
  2. **Phase 2 (`ENTRY` Consolidation)**: Exclude any signal with `triggerPrice <= 0` as an individual `INVALID_PRICE` rejection; consolidate all remaining valid `ENTRY` signals into **at most one `BUY` instruction** sized once via `SizingStrategy` (carrying all contributing signals in `contributors` and electing a deterministic primary `idempotencyKey` anchor).
- **Fee & Cumulative Realized PnL Parity**: `TradingPositionState` and `TradingEngine` SHALL allocate proportional buy fees across partial exits and preserve prior cumulative `realizedPnlLi` across entry/re-entry cycles matching `foldVirtualFills`.
- **Incremental Ledger Folding**: `account-fold.ts` SHALL provide an incremental `createVirtualFillAccumulator` backing `foldVirtualFills` so multi-group pipelines advance in linear time $O(G + F)$ while yielding bit-for-bit identical `AccountSnapshot`s.
- **Offline Idempotency Uniqueness**: Offline synthetic `idempotencyKey` generation across `runTradingPipeline`, `apps/backtest`, and `tools/strategy-dev` SHALL include `period` and `signalType` (`offline-${definitionId}-${period}-${signalTimeMs}-${signalKind}-${signalType}`) so multi-period alignment and virtual-exit co-occurrence on the same bar never collide.
- **Limit-Down Paired-Order Protection**: In `next_bar_open` matching (`SimulatedBroker`), if a `SELL` order for a security is marked `BLOCKED` due to one-word limit-down liquidity freeze on bar $t+1$, any paired `BUY` order for the same security scheduled in the same bar pass MUST be cancelled (`PAIRED_SELL_BLOCKED_LIMIT_DOWN`) rather than filling against residual cash.
- **Rule Pipeline**: Consolidated entry and exit intents SHALL flow through the unified `Rule = (ctx) => Verdict` pipeline with an explicit fallback rejection rule; silent signal dropping is forbidden (`TradeRejection` MUST carry a structured reason: `ALREADY_HOLDING`, `NO_POSITION`, `INSUFFICIENT_CASH`, `T1_FROZEN`, `SYSTEMIC_CRUNCH`, `LIQUIDITY_FREEZE`, `BELOW_LOT`, `INVALID_PRICE`, and attach `contributors` when a consolidated bucket is rejected).
- **Strategy-Owned Stop Loss**: Strategy-specific price stops and profit targets SHALL be evaluated in the signal layer via factor/virtual-exit plugins (`PriceDefenseExitPlugin` / `PriceLevelExitPolicy`), NOT hardcoded in trading-engine risk rules; engine-level bar surveillance retains only market-wide protection (`systemicCrunch`).
- **Integer-Li Arithmetic**: All monetary amounts inside the trading-engine core SHALL use integer li (`bigint`, 1 CNY = 1000 li), with a single half-up rounding boundary for fee calculation (`divHalfUp` / `applyRatioLi`).
- **Business-Key Derived IDs**: `instructionId` (`ti-{idempotencyKey}`), `orderId` (`ord-{idempotencyKey}`), and `eventId` (`fill-{idempotencyKey}`) SHALL derive deterministically from the primary contributor's idempotency anchor; `Date.now()`, RNG, and mutable auto-increment counters are forbidden.

#### Scenario: Multiple same-timestamp EXIT and ENTRY signals consolidate without false rejections
- **WHEN** a `(securityId, effectiveTime)` group contains 2 valid `EXIT` signals and 2 valid `ENTRY` signals while holding a T+1 unlocked position
- **THEN** `TradingEngine.decide` MUST emit exactly 1 consolidated `SELL` instruction carrying both exit signals in `contributors`
- **AND** using the released cash, it MUST emit exactly 1 consolidated `BUY` instruction carrying both entry signals in `contributors`
- **AND** `decision.rejections` MUST be empty (zero false `NO_POSITION` or `ALREADY_HOLDING` rejections)

#### Scenario: Corrupted zero-price signal does not poison valid resonant peers
- **WHEN** a group contains 2 `ENTRY` signals where Signal A has `triggerPrice = 12.5` and Signal B has `triggerPrice = 0`
- **THEN** Signal B MUST be emitted as an individual `INVALID_PRICE` rejection
- **AND** Signal A MUST proceed normally to produce a `BUY` instruction

#### Scenario: Primary anchor selection is numeric-aware and confidence-free
- **WHEN** realtime delivery consolidates `alertEventId` `"10"` and `"2"` of the same direction
- **THEN** the engine MUST select `"2"` (numerically smallest positive integer) as the primary `idempotencyKey` anchor written to `virtual_fill_events`
- **AND** both signals MUST appear in deterministic order inside `contributors`

#### Scenario: Limit-down blocked sell cancels paired buy on next-bar open
- **WHEN** a group emits a paired `SELL` and `BUY` instruction for the same security and bar $t+1$ opens at one-word limit-down
- **THEN** `SimulatedBroker` MUST defer the `SELL` order as `BLOCKED`
- **AND** MUST cancel the paired `BUY` order with reason `PAIRED_SELL_BLOCKED_LIMIT_DOWN` without consuming residual cash

#### Scenario: Deterministic replay and golden verification
- **WHEN** `TradingEngine.decide` is replayed N times with the same `SignalGroupInput` and `AccountSnapshot`
- **THEN** every run MUST return a deep-equal `TradingDecision`
- **AND** any behavioral change MUST be explicitly reviewed against versioned golden fixtures (`libs/strategy/src/trading/__fixtures__/`)

#### Scenario: Incremental accumulator matches batch foldVirtualFills
- **WHEN** a sequence of virtual fill events is processed both incrementally via `createVirtualFillAccumulator` and via full `foldVirtualFills`
- **THEN** every intermediate and final `AccountSnapshot` MUST be field-for-field equal

### Requirement: Event-Sourced Virtual Fill Ledger
Realtime execution SHALL persist accepted instructions as append-only fill facts in `virtual_fill_events` (migration 037: monetary columns `BIGINT` li, price `DECIMAL(10,3)`, unique index on `alert_event_id`).

- Account snapshots SHALL be reconstructed deterministically via `foldVirtualFills` using the same integer-li formulas as `PositionStateMachine` and `CapitalLedger`.
- Rejected signals SHALL NOT write rows to `virtual_fill_events`.
- Backtest, dev server, and offline research (`runTradingPipeline`) SHALL inject an ephemeral in-memory `VirtualFillLogPort` without touching TypeORM or MySQL.

#### Scenario: Delivery retry is idempotent
- **WHEN** the same `alert_event_id` is delivered more than once due to queue retry or process restart
- **THEN** `virtual_fill_events` MUST enforce uniqueness on `alert_event_id` and MUST NOT double-apply the fill to cash or positions

---

### Requirement: Four-Path Isomorphism And Formal Trading Manual Output
All four execution paths — backtest (`apps/backtest`), realtime (`apps/notification`), local dev gateway (`tools/strategy-dev`), and offline research (`runTradingPipeline`) — SHALL share the identical `TradingEngine`, `groupSignals`, consolidation module, shared Next-Bar open buy recompute helper, and Trading Manual renderer (`buildTradingManual`).

- Given an identical `SignalGroupInput` and `AccountSnapshot`, all adapters MUST produce field-for-field identical `TradingDecision` outputs (guarded by CI isomorphism tests).
- The formal Trading Manual SHALL render the account header (looking up positions by explicit `securityId` when supplied and distinguishing unambiguous single-position fallback), ordered instruction lines (`▶`, exits before entries, with compact `decisionTrace` attribution chain(s) and resonance contributor listing when `contributors.length > 1`), and explicit rejection lines (`✗`, resolving direction via `resolveIntent`, with structured rejection reason). It SHALL NOT render any confidence percentage or confidence level badge.
- `PositionStateMachine` SHALL refresh `entryTime` on scale-in `BUY` fills so holding and T+1 tracking reflect the latest active buy.
- Legacy `ExecutionRiskArbiter`, `PositionStateMachine.onSignal`, legacy `ExitPolicyPort`, `sellFirstByConfidence` (`GroupOrderingStrategy`), and legacy signal-list envelope rendering SHALL remain permanently retired with zero production references.

#### Scenario: Trading manual includes both accepted instructions and rejections
- **WHEN** a signal group yields one accepted exit instruction and one rejected entry signal
- **THEN** `buildTradingManual` MUST render the account summary header, the `▶` exit instruction line with its attribution trace, and the `✗` rejection line with its structured reason

#### Scenario: Trading manual renders consolidated resonance without confidence badges
- **WHEN** a signal group consolidates 2 `BUY` signals into 1 instruction and rejects 1 zero-price signal
- **THEN** `buildTradingManual` MUST render the account summary header, 1 `▶` buy instruction listing both resonant contributors and their attribution trace chains, and 1 `✗` rejection line for `INVALID_PRICE`
- **AND** the output MUST NOT contain any `[HIGH ...]`, `[MEDIUM ...]`, `[LOW ...]`, or `%` confidence badge

#### Scenario: Risk-cut rejection renders as exit direction in Trading Manual
- **WHEN** a `RISK_CUT` exit signal is rejected by `TradingEngine` and formatted via `buildTradingManual` with explicit `securityId`
- **THEN** `renderRejection` MUST classify the direction via `resolveIntent` as `卖出`
- **AND** `buildHeader` MUST read the holding corresponding to `securityId`

### Requirement: SimulatedBroker STOP Orders Shall Enforce Slippage Config, Limit-Down Liquidity, Side Validation, And Terminal Cleanup
`SimulatedBroker` STOP order matching SHALL enforce the exact execution realism and lifecycle invariants as market/limit `SELL` orders:
- STOP matching MUST apply the configured `this.slippageRatio` rather than falling back to hardcoded default slippage;
- STOP orders MUST validate `order.side === ORDER_SIDES.SELL`;
- STOP fills triggered on a one-word limit-down bar (`isOneWordLimitDown`) MUST be deferred as `BLOCKED` (`SELL_BLOCKED_LIMIT_DOWN`) and MUST trigger paired `BUY` cancellation (`PAIRED_SELL_BLOCKED_LIMIT_DOWN`) on that bar;
- When `executeFill` returns `null` for an eligible triggered STOP order (e.g. insufficient or T+1 locked shares), the order MUST transition to `REJECTED` with structured reason and be removed from `pendingOrders`.
- `deriveOrderId` SHALL check both `pendingOrders` and historical `orderLog` so distinct orders on the same key never overwrite closed order records.

#### Scenario: One-word limit-down blocks triggered STOP order and cancels paired BUY
- **WHEN** a pending STOP `SELL` order's `stopPrice` triggers on a bar opening at one-word limit-down while a paired `BUY` order exists for the same security
- **THEN** `SimulatedBroker` MUST mark the STOP order `BLOCKED` (`SELL_BLOCKED_LIMIT_DOWN`) and leave shares unsold
- **AND** MUST cancel the paired `BUY` order with reason `PAIRED_SELL_BLOCKED_LIMIT_DOWN`

#### Scenario: Unfillable STOP order transitions cleanly to REJECTED
- **WHEN** a triggered STOP `SELL` order fails `executeFill` due to insufficient unlocked shares
- **THEN** `SimulatedBroker` MUST mark the order `REJECTED` in `orderLog` and delete it from `pendingOrders` so it does not retry indefinitely

### Requirement: Next-Bar Open Recompute And Simulated Broker Fast-Path Parity
Next-Bar Open execution adapters (`runTradingPipeline`, `BacktestRunExecutor`, and `tools/strategy-dev`) SHALL recompute affordable buy quantity via the shared pure helper `recomputeNextBarOpenBuyQuantity`, propagating `macroRegime`, `feeConfig`, `feeEnabled`, `lotSize`, `cashAllocationRatio`, `allowFractionalShares`, and capping at `requestedQuantity`. `SimulatedBroker.onBar` SHALL short-circuit after recording bar close/date metadata when `pendingOrders.size === 0` without per-bar set/array allocations.

#### Scenario: Elevated macro regime constrains Next-Bar Open buy recompute
- **WHEN** `runTradingPipeline` executes in `next_bar_open` mode under `ELEVATED_RISK` or with custom `feeConfig` and the next-bar open price diverges from `referencePrice`
- **THEN** `recomputeNextBarOpenBuyQuantity` MUST apply both the `macroRegime` budget constraint and `feeConfig`, never exceeding `requestedQuantity` or `availableCash`

#### Scenario: SimulatedBroker skips matching allocations when queue is empty
- **WHEN** `SimulatedBroker.onBar` processes bars with zero pending orders
- **THEN** it MUST still update `prevCloseMap` and `lastBarCloseMap` cleanly and return `[]` on the fast path

### Requirement: Position State Machine Full-Liquidation Alignment And Broker Execution Guards
- `PositionStateMachine` SHALL omit retired partial-exit APIs, keeping liquidation quantity owned by the TradingEngine / Broker boundary.
- `SimulatedBroker.onBar` SHALL reject non-finite/non-positive `bar.open`, enforce `bar.open < order.limitPrice` for `LIMIT` `SELL`, and unlock T+1 shares idempotently across days.
- `ETF_SECURITY_PATTERN` SHALL include SH/SZ ETF families including `52xxxx`, `53xxxx`, and `55xxxx`.

#### Scenario: LIMIT SELL waits when bar opens below limitPrice and invalid open skips fills
- **WHEN** a `LIMIT` `SELL` order with `limitPrice = 12.0` encounters `bar.open = 11.8` or an invalid bar with `bar.open <= 0`
- **THEN** `SimulatedBroker.onBar` MUST NOT fill the order and MUST keep `PENDING` limits queued while returning `[]` on invalid non-positive bar opens

#### Scenario: Day transition auto-unlocks T+1 frozen shares idempotently
- **WHEN** a position bought on Day 1 advances to a Day 2 bar in `SimulatedBroker.onBar` without prior `settleDayClose(Day 1)`
- **THEN** frozen shares MUST unlock cleanly on Day 2 transition without double-unlocking if `settleDayClose(Day 1)` was already invoked

#### Scenario: 52-segment Hong Kong Connect ETF is recognized as ETF and exempt from sell stamp duty
- **WHEN** `isEtfSecurity('520500.SH')` (matching `/^(51\d|52\d|53\d|55\d|56\d|58[89]|159)\d{3}$/`) and `calculateExecutionFeesLi('SELL', yuanToLi(0.565), 10000, '520500.SH')` are evaluated
- **THEN** `isEtfSecurity` MUST return `true`
- **AND** `stampDutyLi` MUST equal `0n`

#### Scenario: 530 and 551 SSE ETF segments receive 3-decimal limits, 4-decimal projection, and zero sell stamp duty
- **WHEN** `isEtfSecurity`, `calculatePriceLimits`, `KPriceProjector`, and `calculateExecutionFeesLi('SELL', ...)` are evaluated for `'530060.SH'` and `'551800.SH'`
- **THEN** `isEtfSecurity` MUST return `true` for both codes (aligned with `ETF_DAILY_TS_CODE_PATTERN`)
- **AND** `calculatePriceLimits` MUST round to 3 decimals, `KPriceProjector` MUST retain 3–4 decimals without 2-decimal truncation, and `stampDutyLi` MUST equal `0n`

### Requirement: ETF Price Limits Shall Use 3-Decimal BigInt Half-Up Arithmetic
`calculatePriceLimits` SHALL compute 3-decimal ETF and 2-decimal stock limits via BigInt half-up arithmetic. `getPriceLimitRatio` SHALL return `0.20` for `588/589` STAR ETFs and for ETFs matching `/(科创|创业板|双创)/` on or after `2020-08-24`. `isOneWordLimitUp` and `isOneWordLimitDown` SHALL support optional `toleranceRatio` (`0.005` for `front_ratio` adjusted bars) while preserving tick-exact matching by default.

#### Scenario: Low-priced ETF limit boundaries avoid float truncation and preserve 3 decimals
- **WHEN** `calculatePriceLimits(0.565, '520500.SH')` is evaluated
- **THEN** `limitUp` MUST equal `0.622` and `limitDown` MUST equal `0.509`
- **AND** `isOneWordLimitUp` on a four-price-equal `520500.SH` bar at `0.621` without `toleranceRatio` MUST return `false` while `0.622` MUST return `true`

#### Scenario: STAR and post-reform ChiNext ETFs resolve 20 percent limits while pre-reform ChiNext stays 10 percent
- **WHEN** `getPriceLimitRatio` evaluates `'588200.SH'` unconditionally, `'159958.SZ'` with `'工银瑞信创业板ETF'` on `2020-08-24`, `'159958.SZ'` with `'工银瑞信创业板ETF'` on `2020-08-21`, and `'159915.SZ'` without `securityName`
- **THEN** `'588200.SH'` and post-reform `'159958.SZ'` MUST return `0.2`
- **AND** pre-reform `'159958.SZ'` (`< 2020-08-24T00:00:00+08:00`) and unnamed `'159915.SZ'` MUST return `0.1`
- **AND** main-board 10% ETF names such as `'创新药ETF'` MUST NOT match `CHINEXT_STAR_ETF_NAME_PATTERN` and MUST return `0.1`

#### Scenario: Front-ratio tolerance mode catches adjusted one-word limit bars without breaking tick-exact defaults
- **WHEN** `isOneWordLimitUp` evaluates a four-price-equal `'512880.SH'` bar with `prevClose = 1.000` and adjusted `open = high = low = close = 1.096` (ratio `+9.6%`, below exact `1.100` due to `front_ratio` scaling) with `{ toleranceRatio: 0.005 }`
- **THEN** `isOneWordLimitUp` MUST return `true` (`0.096 >= 0.10 - 0.005`)
- **AND** `isOneWordLimitDown` on a four-price-equal `'588200.SH'` bar at `-19.6%` with `{ toleranceRatio: 0.005 }` MUST return `true` (`-0.196 <= -(0.20 - 0.005)`)
- **AND** non-flat bars (`high > low`) MUST return `false` under both default and tolerance modes

### Requirement: Price Limit Utilities Shall Expose Allocation-Free Raw One-Word Limit Predicates
`@app/market-data` SHALL export `isOneWordLimitUpRaw` and `isOneWordLimitDownRaw` accepting primitive OHLC numbers, `prevClose`, `securityCode`, `effectiveTimestampMs`, optional `securityName`, and optional `OneWordLimitOptions` without constructing `StrategyBar` or `Date` objects. `isOneWordLimitUp` and `isOneWordLimitDown` SHALL delegate to the same predicate logic.

#### Scenario: Raw one-word limit predicates match StrategyBar wrappers identically across tick-exact and tolerance modes
- **WHEN** `isOneWordLimitUpRaw` and `isOneWordLimitDownRaw` evaluate main-board 10% ETFs, `588/589` STAR ETFs, and `2020-08-24` segmented ChiNext ETFs under both default `toleranceRatio = 0` and `front_ratio` `toleranceRatio = 0.005`
- **THEN** every boolean result and invalid-tolerance `RangeError` MUST match `isOneWordLimitUp` and `isOneWordLimitDown` identically with zero `StrategyBar` or `Date` allocation
