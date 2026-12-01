## MODIFIED Requirements

### Requirement: Market Data Pipeline Shall Unify Precision Gate Then Imputation For History And Realtime

统一行情管线平台 SHALL 对历史（MySQL `k`）与实时（Redis `candle` / Realtime Snapshot）共用同一份 `先单根精度门控 → 再 StrategySeriesImputer 补齐` 原子化管线，不得分散为各 controller / adapter 自行 `KPriceProjector` / `Decimal8` / `StrategySeriesImputer` 调用。

#### Scenario: 历史与实时共用同一管线

- **WHEN** 调用方为回测 `BacktestMarketDataAdapter`、实盘 `SignalStrategyMarketDataAdapter`、或展示 `VisualController` / `IndicatorController`
- **THEN** 必须经同一平台 `MarketDataPipeline` / `mapKToStrategyBar` 进入
- **AND** 实时与历史的 `KPriceProjector` / `Decimal8.parseCanonical` 精度门控与 `imputeSeries` / `hydrate + append` 补齐逻辑必须同码

#### Scenario: 先精度后补齐的次序不可打散

- **WHEN** 平台处理一批 `rawBars`
- **THEN** 必须先对每根 `open/high/low/close/volume/amount` 做单根精度门控（`KPriceProjector(DECIMAL 20,4)` / `Decimal8.parseCanonical(36,8)` / `normalizeExternalDecimalText`），非法该 bar/字段 `fail closed` 并计 `dropped`，不得将其作为补齐锚点
- **AND** 再以合法锚点经 `StrategySeriesImputer`（`isOhlcAnchor` / `isQuantityAnchor` 含精度校验、`nearestAnchor` 复制为 `backfilled` / `forwardFilled`、`unavailable` 不虚构、跨日不补、`hydrate` 后冻结、`append` 仅 `forwardFill`）生成 `effective` 视图
- **AND** 调用方不得绕过平台自行先补齐后判精度

#### Scenario: 展示侧复用同一管线且同序列同窗

- **WHEN** `IndicatorController.k` 或 `VisualController.getCommands` 提供 `KVo` / `ChanK` 给前端或 `ChanCore`
- **THEN** 必须复用平台的 `requestedKlines / droppedKlines / effectiveKlines` 与 `resolutionCounts` 可观测字段，且两端点同窗口的 `effective` 长度必须一致
- **AND** 视觉侧 `visualReplayStartFor` 必须镜像回测 `BacktestRunExecutor.replayStartFor`（`period < 1440 → Asia/Shanghai 当日 01:30Z`，`period >= 1440 → startDate`），历史加载 `timestamp < visualReplayStart order DESC take requiredBars reverse mapKToStrategyBar` 后与窗口一起喂平台

## ADDED Requirements

### Requirement: KPriceProjector And K-To-StrategyBar Mappers Shall Preserve ETF 3-4 Decimal Precision
`KPriceProjector(value, options?)` SHALL accept 2–4 fractional-digit MySQL decimal strings (`/^(?:0|[1-9][0-9]{0,17})\.[0-9]{2,4}$/`), preserve the frozen upper clamp `MAX_DECIMAL_PRICE = 999999999999999999.99`, default to lossless 4-decimal projection when `options.securityCode` and `options.maxScale` are omitted, and apply security-aware precision gating (4 decimals for `isEtfSecurity(securityCode)`, 2 decimals for non-ETF securities) when `securityCode` is explicitly provided. `mapKToStrategyBar(k, options?)` SHALL guard `typeof options === 'object' && options !== null` so `Array.prototype.map(mapKToStrategyBar)` safely ignores numeric array indices.

#### Scenario: ETF 3-4 decimal prices pass losslessly while non-ETF explicit projection normalizes to 2 decimals
- **WHEN** `KPriceProjector` projects `'0.501'`, `'0.5010'`, and `'1.2345'` with no options or `{ securityCode: '520500.SH' }`
- **THEN** it MUST return `0.501`, `0.501`, and `1.2345` without truncation
- **AND** `KPriceProjector('10.556', { securityCode: '600519.SH' })` MUST return `10.56`
- **AND** `KPriceProjector('999999999999999999.99')` MUST continue clamping to `999999999999999999.99`

#### Scenario: Array map callback safely invokes mapKToStrategyBar without index collision
- **WHEN** `rows.map(mapKToStrategyBar)` runs over `K` entities without a joined `security` relation
- **THEN** numeric array indices passed as the second callback argument MUST be ignored cleanly
- **AND** explicit `mapKToStrategyBar(row, { securityCode: '520500.SH' })` MUST set `bar.securityCode = '520500.SH'` and preserve 4-decimal OHLC values
