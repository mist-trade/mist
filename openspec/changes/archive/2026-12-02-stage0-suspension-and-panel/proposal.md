# Change: Stage 0 Suspension Propagation, Backtest Capacity Scaling & Vectorized Panel Data Layer (P0-2 & P0-3)

## Why

Before running 150-ETF × 10-year cross-sectional and multi-asset backtests under `../_specs/v1.6-portfolio-engine.md` (P0-2 and P0-3), three Stage 0 blockers remain in the `mist` repository:

1. **Missing suspension propagation and false quantity imputation (S0-09 / P0-3)**: `k_extensions_qmt.suspend_flag` is never joined or projected onto `StrategyBar` (and `K.kExtensionQmt` lacks a bidirectional `@OneToOne` inverse callback), while `StrategySeriesImputer` treats `volume === '0'` as an anomaly and forward-fills/back-fills fabricated quantities on suspended days.
2. **Hard 10M bar cap and Polars confinement blocking panel computation (S0-10 / P0-2)**: `BACKTEST_MAX_BARS_PER_RUN` defaults to `10_000_000` with no execution mode switch (whereas 150 ETFs × 10 years of 5m bars ≈ 17.6M raw bars / ~36M budget ticks), and `indicators-boundary.guard.spec.ts` confines `nodejs-polars` solely to `libs/indicators/src/`, blocking vectorized panel feature calculation.
3. **Slow TypeORM hydration and missing unified panel data layer (S0-11 / P0-2 & §4.1)**: Reading 150 ETFs × 10 years (~360k daily rows) via TypeORM `getMany()` is slow, lacks raw `mysql2` (`rowsAsArray: true`) batch extraction, lacks whole-table `nodejs-polars` time-series/cross-sectional feature operators, lacks holding-interval 5m lazy loading, lacks deletable local Parquet feature caching, and lacks dynamic `TradableMask` filtering.

## What Changes

Execute the final three Stage 0 atomic tasks (**`S0-09`**, **`S0-10`**, **`S0-11`**) on top of the completed `S0-01 ~ S0-08` baseline:

- **S0-09（停牌字段透传与 `StrategySeriesImputer` 停牌旁路）**:
  - 补齐 `K.kExtensionQmt` 与 `KExtensionQmt.k` 双向 `@OneToOne` 反向回调，修复 TypeORM `leftJoin('k.kExtensionQmt', ...)` 元数据缺陷。
  - 在 `StrategyBar` 新增可选字段 `readonly isSuspended?: boolean`；在 `k-strategy-bar-mapper.ts` 新增 `resolveSuspendFlag` 并同步透传至 `createCanonicalStrategyBar`、`mapKToStrategyBar` 与 `market-data-pipeline.ts` 的 `mapKToStrategyBarInternal`（`suspendFlag` 为 `null`/`undefined` 时条件省略 `isSuspended` 键，确保存量严格 `toEqual` 断言零破坏）。
  - 在 `BacktestMarketDataAdapter`、`SignalStrategyMarketDataAdapter` 与 `IndicatorService` 的 TypeORM 查询补选 `k.id` 并 `LEFT JOIN k.kExtensionQmt`（`loadReplayWindow` 补 `relations: { kExtensionQmt: true }`）。
  - 改造 `StrategySeriesImputer`（`hydrate`、`append`）与 `imputeSeries`（`imputeDay`、`imputeQuantity`），识别 `bar.isSuspended === true` 并旁路量额 `backfilled`/`forwardFilled`（保留非空字符串 `Decimal8.parseCanonical` 强校验、`'0'` 原样输出 `observed`、`null` 输出 `unavailable`，且停牌 Bar 永不成为同日正常 Bar 的补齐锚点）。
- **S0-10（`nodejs-polars` 面板层精准白名单与 `BACKTEST_MAX_BARS_PER_RUN` 分模式放开）**:
  - 在 `libs/indicators/src/indicators-boundary.guard.spec.ts` 引入精确目录白名单 `polarsAllowedRoots = [libs/indicators/src, libs/market-data/src/panel]`，同步收紧 `nodejs-polars` 及子路径导入检查，全仓其余 `apps/` 与 `libs/` 保持零放宽。
  - 在 `libs/config/src/validation.schema.ts` 新增 `BACKTEST_EXECUTION_MODE`（`standard` / `portfolio` / `unlimited`，默认 `standard`）及对应 `BACKTEST_MAX_BARS_PER_RUN` 条件校验（`standard` 维持默认 `10_000_000` / 上限 `50_000_000`；`portfolio` 默认 `50_000_000` / 上限 `200_000_000`；`unlimited` 默认 `0` 且 `NODE_ENV === 'production'` 时强拒）。
  - 在 `apps/backtest/src/backtest-run.executor.ts` 新增纯函数 `resolveBacktestMaxBarsPerRun` 并在 `ReplayBudget.consume()` 中对 `Number.isFinite(this.maxBars)` 实施上限判定（`unlimited` 跳过条数熔断但保留 `BACKTEST_RUN_TIMEOUT_MS` 超时熔断）。
- **S0-11（面板数据适配层 `@app/market-data/panel`）**:
  - 落位于 `libs/market-data/src/panel/`，仅经精确子路径 `@app/market-data/panel`（在 `tsconfig.json` 与 `package.json` 注册）暴露；`libs/market-data/src/index.ts` 绝不重导面板层运行时文件，彻底隔离 `mist-alpha-private/build.mjs` 与 `libs/strategy`。
  - 实现 `PanelDataPort`、`MySqlPanelDataAdapter`（`mysql2` 裸 SQL `rowsAsArray: true`、东八区会话锁定、安全展开式 `IN (?, ...)` 占位符、`normalizeSecurityCode` 6 位查库与调用方代码格式回映、`LEFT JOIN k_extensions_qmt q ON q.k_id = k.id AND k.source = 'qmt'`、`priority`/`provider`/`policy` 三态数据源、5m 按持仓区间懒加载）与 `LocalFixturePanelDataAdapter`（零 DB 内存/JSON/Parquet 快照适配器）。
  - 实现 `nodejs-polars` 整表向量化特征与动态 `TradableMask` 引擎（`DataFrame` 保留 `securityCode` 字符串列 + 内部 `_secIdx` Int32 窗口键 + `BigInt64` `_tsTrackKey` 含 `trackCount < 65_536` fail-closed 断言），150 ETF × 2,400 日（360,000 行）全套特征与掩码计算 `< 0.5s`。
  - 实现本地可删 Parquet 临时特征缓存（默认 `.data/panel-cache`，确定性 SHA-256 失效键、原子写、损坏自愈）。

## Capabilities

### New Capabilities

- `panel-market-data`: 统一长表多标的面板数据端口（`PanelDataPort`）、`mysql2` 裸读与本地快照双适配器、`nodejs-polars` 整表向量化时序/截面特征计算、动态 `TradableMask` 过滤、5m 持仓区间懒加载、本地可删 Parquet 临时特征缓存及 `@app/market-data/panel` 子路径边界隔离。

### Modified Capabilities

- `market-data-pipeline`: 新增 `StrategyBar.isSuspended?: boolean` 可选停牌字段、`resolveSuspendFlag` 映射契约、`K ↔ KExtensionQmt` 双向关联及历史读取适配器的 `LEFT JOIN k_extensions_qmt` 透传。
- `dynamic-series-imputation`: 扩展 `StrategySeriesImputer` 与 `imputeSeries`，识别 `isSuspended === true` 掩码并旁路停牌 Bar 的量额 `backfilled`/`forwardFilled` 插值，同时排除停牌 Bar 作为同日锚点。
- `indicators-core`: 将 `nodejs-polars` 导入边界从仅 `libs/indicators/src/` 精准扩展为显式白名单 `[libs/indicators/src/, libs/market-data/src/panel/]`，并覆盖子路径导入检查。
- `backtest-runtime`: 引入 `BACKTEST_EXECUTION_MODE`（`standard` / `portfolio` / `unlimited`）驱动的分模式 `BACKTEST_MAX_BARS_PER_RUN` 校验与解析规则，覆盖 1,760 万根 5m 规模且不破坏默认 `10_000_000` 存量契约。

## Non-goals

- 严禁修改冻结中的私有仓 `mist-alpha-private/` 内任何文件。
- 不新增任何 MySQL DDL 迁移文件（不新增 `securities.list_date` / `tracking_index_code` / `theme_group` 表列）。
- 不修改 `nest-cli.json` 工程列表，不创建新的顶层独立 Nest library。
- 不在本阶段改造 `SimulatedBroker` 停牌撮合拦截与 `PortfolioEngine` 主循环（归属 Stage 2 `S2-04 ~ S2-07`）。
- 不引入任何新的第三方 npm 依赖（直接复用现有 `mysql2@^3.12.0` 与 `nodejs-polars@0.26.0`）。

## Impact

- 涉及代码目录：`libs/shared-data/src/entities/`、`libs/market-data/src/`（含新增 `panel/` 子目录）、`libs/indicators/src/`、`libs/config/src/`、`apps/backtest/src/`、`apps/signal/src/realtime/`、`apps/mist/src/indicator/`、`tsconfig.json`、`package.json`。
- 封版私有仓 `mist-alpha-private/build.mjs`、既有 `StrategyBar` 严格断言单测、既有 `backtestEnvSchema` 10M 默认单测及既有 25 项架构边界守卫零回归。
