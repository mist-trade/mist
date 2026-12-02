# Tasks: Stage 0 Suspension Propagation, Backtest Capacity Scaling & Vectorized Panel Data Layer (P0-2 & P0-3)

> 所有命令均在 `/Users/moyui/sean/mist/mist` 目录下执行；严禁修改 `mist-alpha-private/`；严禁新增数据库迁移；全部业务常量收口至 `*.constants.ts` 与顶层全大写 `const` 确保 `pnpm run check:magic` 零新增违规。

## 1. S0-09：`StrategyBar.isSuspended` 全链路透传与 `StrategySeriesImputer` 停牌掩码旁路

- [x] 1.1 修复 `K` ↔ `KExtensionQmt` TypeORM 双向 `@OneToOne` 反向回调：更新 `libs/shared-data/src/entities/k.entity.ts`（L114-115 为 `@OneToOne(() => KExtensionQmt, (ext) => ext.k, { eager: false })` 与 `kExtensionQmt?: KExtensionQmt | null;`）与 `libs/shared-data/src/entities/k-extension-qmt.entity.ts`（L25 为 `@OneToOne(() => K, (k) => k.kExtensionQmt, { onDelete: 'CASCADE' })`），在 `libs/shared-data/src/entity-graph.spec.ts` 新增 `createQueryBuilder('k').leftJoin('k.kExtensionQmt', 'kExtQmt').getSql()` 断言验证生成 `LEFT JOIN k_extensions_qmt ON k_id = k.id`。
- [x] 1.2 扩展 `StrategyBar` 与双映射链路：在 `libs/market-data/src/strategy-bar.ts` 新增 `readonly isSuspended?: boolean;`；在 `libs/market-data/src/k-strategy-bar-mapper.ts` 新增导出 `resolveSuspendFlag`（`null/undefined -> undefined`、`0 -> false`、有限非零 `-> true`、非法串/非有限数抛 `TypeError`）并更新 `CanonicalStrategyBarInput`、`MapKToStrategyBarOptions`、`createCanonicalStrategyBar`（仅 `isSuspended !== undefined` 时条件展开写入）、`mapKToStrategyBar`；在 `libs/market-data/src/market-data-pipeline.ts` 的 `mapKToStrategyBarInternal` 同步复用 `resolveSuspendFlag` 条件透传并在 `libs/market-data/src/index.ts` 导出 `resolveSuspendFlag`；在 `libs/market-data/src/source-mapping.guard.spec.ts` 与 `libs/market-data/src/market-data-pipeline.spec.ts` 补齐 `suspendFlag` 映射与缺键省略单测。
- [x] 1.3 改造 `libs/market-data/src/projection/strategy-series-imputer.ts` 停牌旁路：新增内部 `projectSuspendedQuantity`（复用 `Decimal8.parseCanonical` 校验非空字符串，`'0'` 产出 `{ raw: '0', effective: '0', resolution: 'observed' }`，`null` 产出 `{ raw: null, effective: null, resolution: 'unavailable' }`）；在 `imputeDay`、`imputeQuantity`、`hydrate`、`append`、`projectQuantityAppend` 中对 `bar.isSuspended === true` 旁路量额 `backfilled`/`forwardFilled` 且禁止停牌 Bar 充当同日 `anchors` 及更新 `lastVolume`/`lastAmount`；在 `libs/market-data/src/projection/strategy-series-imputer.spec.ts` 补齐停牌日不插值、不污染锚点、非法串 fail-closed 单测并确保 `strategy-series-imputer.freeze.spec.ts` 与 `decimal-boundary.guard.spec.ts` 全绿。
- [x] 1.4 补齐三处 TypeORM 历史 K 线读取适配器 `LEFT JOIN k_extensions_qmt`：在 `apps/backtest/src/backtest-market-data.adapter.ts`（`REPLAY_BAR_COLUMNS` 补 `'k.id'`、`loadReplayWindow` 补 `relations: { kExtensionQmt: true }`、`readReplayPage` 与 `readSegment` 补 `leftJoin` + `addSelect(['kExtQmt.id', 'kExtQmt.suspendFlag'])`）、`apps/signal/src/realtime/signal-strategy-market-data.adapter.ts`（`readCanonicalSegment`）与 `apps/mist/src/indicator/indicator.service.ts`（`readCanonicalSegment`）落地统一连接与顶层大写常量；同步更新 `apps/backtest/src/backtest-market-data.adapter.spec.ts`、`apps/signal/src/realtime/signal-strategy-market-data.adapter.spec.ts`、`apps/mist/src/indicator/indicator.service.spec.ts` 补齐 `leftJoin` mock 与 `isSuspended` 透传断言。
- [x] 1.5 运行 S0-09 定向单元测试并确认全绿：
  ```bash
  pnpm exec jest --runInBand --watchman=false \
    libs/shared-data/src/entity-graph.spec.ts \
    libs/shared-data/src/entities/extension-schema.spec.ts \
    apps/mist/src/database-schema-safety.spec.ts \
    apps/mist/src/realtime/hil/realtime-subscription-hil.spec.ts \
    libs/market-data/src/projection/strategy-series-imputer.spec.ts \
    libs/market-data/src/projection/strategy-series-imputer.freeze.spec.ts \
    libs/market-data/src/source-mapping.guard.spec.ts \
    libs/market-data/src/market-data-pipeline.spec.ts \
    libs/decimal/src/decimal-boundary.guard.spec.ts \
    apps/backtest/src/backtest-market-data.adapter.spec.ts \
    apps/signal/src/realtime/signal-strategy-market-data.adapter.spec.ts \
    apps/mist/src/indicator/indicator.service.spec.ts
  ```

## 2. S0-10：`nodejs-polars` 面板层精准白名单与 `BACKTEST_MAX_BARS_PER_RUN` 分模式放开

- [x] 2.1 更新 `libs/indicators/src/indicators-boundary.guard.spec.ts`：引入显式双目录白名单 `polarsAllowedRoots = [libs/indicators/src, libs/market-data/src/panel]` 与 `isPolarsImport`（拦截 `nodejs-polars` 及 `nodejs-polars/*`），增加白名单自检断言（严格排除 `apps/` 与 `libs/strategy/`）并验证守卫通过。
- [x] 2.2 更新 `libs/config/src/validation.schema.ts`：新增导出 `BACKTEST_EXECUTION_MODES`、`BacktestExecutionMode` 与 `BACKTEST_BAR_LIMITS`；在 `backtestEnvSchema` 增加 `BACKTEST_EXECUTION_MODE`（默认 `'standard'`）与按模式 `Joi.when` 条件校验的 `BACKTEST_MAX_BARS_PER_RUN`（`standard`: `10_000..50_000_000` 默认 `10_000_000`；`portfolio`: `10_000..200_000_000` 默认 `50_000_000`；`unlimited`: `0` / `10_000..200_000_000` 默认 `0`）；在 `.custom` 追加 `NODE_ENV === 'production' && BACKTEST_EXECUTION_MODE === 'unlimited'` 拒绝门禁；在 `libs/config/src/validation.schema.spec.ts` 保留既有 10M 默认断言并补齐三模式及生产禁用用例。
- [x] 2.3 更新 `apps/backtest/src/backtest-run.executor.ts`：新增顶层大写常量与导出函数 `resolveBacktestMaxBarsPerRun(mode, configuredMaxBars)`，修改 `ReplayBudget.consume()` 为 `Number.isFinite(this.maxBars) && this.consumed > this.maxBars` 时抛出 `BACKTEST_BAR_LIMIT_EXCEEDED`（超时检查全模式生效），在 `replay()` 注入模式解析结果；在 `apps/backtest/src/backtest-run.executor.spec.ts` 补齐 `portfolio`（覆盖 1,760 万根 5m / 3,600 万次计数）、`unlimited`（`0 -> Infinity` 不触条数熔断仍触超时熔断）与显式有限覆盖用例。
- [x] 2.4 运行 S0-10 定向单元测试并确认全绿：
  ```bash
  pnpm exec jest --runInBand --watchman=false \
    libs/indicators/src/indicators-boundary.guard.spec.ts \
    libs/config/src/validation.schema.spec.ts \
    apps/backtest/src/backtest-run.executor.spec.ts \
    apps/mist/src/strategy/backtest-closed-loop.spec.ts
  ```

## 3. S0-11：面板数据适配层（`libs/market-data/src/panel/` → `@app/market-data/panel`）

- [ ] 3.1 注册精确子路径映射：在 `tsconfig.json` 的 `compilerOptions.paths` 新增 `"@app/market-data/panel": ["libs/market-data/src/panel/index.ts"]`（置于 `@app/market-data/*` 之前），在 `package.json` 的 `jest.moduleNameMapper` 新增 `"^@app/market-data/panel$": "<rootDir>/libs/market-data/src/panel/index.ts"`（置于 `^@app/market-data/(.*)$` 之前），保持 `nest-cli.json` 与 `libs/market-data/src/index.ts` 零改动。
- [ ] 3.2 创建 `libs/market-data/src/panel/panel.constants.ts` 与 `libs/market-data/src/panel/panel-data.port.ts`：定义全部常量（列名、内部临时列名、周期、`PANEL_DEFAULT_SOURCE_PRIORITY`、`PANEL_TRADABLE_DEFAULTS`、`PANEL_BIT_PACKING`、`PANEL_CACHE_DEFAULTS`、`PANEL_MYSQL_DEFAULTS`）与统一契约接口（`PanelDataPort`、`PanelSourceSelection`、`PanelFeatureSpec`、`DailyPanelQuery`、`IntradayHoldingRange`、`IntradayBarsQuery`、`TradableMaskOptions`、`PanelSecurityMetadata`、`PanelFrame`、`PanelColumnsView`）。
- [ ] 3.3 创建 `libs/market-data/src/panel/panel-feature.engine.ts` 与 `libs/market-data/src/panel/panel-feature.engine.spec.ts`：按方案 B 实现 `buildPanelDataFrame`（永久保留 `securityCode` 字符串列 + 内部 `_secIdx` Int32 窗口键并于返回前 `.drop`）、`computePanelFeatures`（单次 `LazyDataFrame` 批算 `ema`/`atr`/`cyc`/`rolling_*`/`return_n`/`listed_days`/`cs_rank`/`cs_zscore`）、`computeTradableMask`（未上市/上市不足 N 天/停牌/正量额/20 日均额/可选同赛道仅合法候选排名及 `trackCount < 65_536` `RangeError` fail-closed 断言）与 `materializePanelFrame`；在单测中覆盖手工数值对齐（误差 `< 1e-6`）、停牌龙头不挤占同赛道次席、轨道数超界抛错及 150 ETF × 2,400 日（360,000 行）性能基准用例（`PANEL_STRICT_PERF_GATE=true` 锁定 `< 500ms`）。
- [ ] 3.4 创建 `libs/market-data/src/panel/panel-feature-cache.ts` 与 `libs/market-data/src/panel/panel-feature-cache.spec.ts`：实现本地可删 `.data/panel-cache` Parquet + `.meta.json` 缓存、`computePanelCacheKey` 10 维确定性 SHA-256 失效键、临时文件原子 rename 写入、损坏/篡改自愈删除回退重算与 `clear()`；补齐命中、各维度失效、损坏自愈与删除重建单测。
- [ ] 3.5 创建 `libs/market-data/src/panel/mysql-panel-data.adapter.ts` 与 `libs/market-data/src/panel/mysql-panel-data.adapter.spec.ts`：实现 `resolveRequestedCodeMap`（经 `@app/utils` `normalizeSecurityCode` 6 位查库并回映调用方代码格式，冲突别名 fail-closed 抛 `TypeError`）、`buildInPlaceholders`（全部 `IN` 显式展开 `?, ?, ...` 展平绑定）、`formatShanghaiWallClock`（东八区墙钟 `'YYYY-MM-DD HH:mm:ss'`）、`WeakSet` 连接级 `SET time_zone = '+08:00'`、`rowsAsArray: true` 裸读 `k LEFT JOIN k_extensions_qmt q ON q.k_id = k.id AND k.source = 'qmt'`、`priority`/`provider`/`policy` 三态源读取、聚合水位探测联动 Parquet 缓存、以及 `loadIntradayBars` 持仓区间合并 + 64 区间分批懒加载与 `createCanonicalStrategyBar` 投影；用 Mock `PanelMysqlQueryExecutor` 完成全分支单测。
- [ ] 3.6 创建 `libs/market-data/src/panel/local-fixture-panel-data.adapter.ts`、`libs/market-data/src/panel/local-fixture-panel-data.adapter.spec.ts`、`libs/market-data/src/panel/index.ts` 与 `libs/market-data/src/panel/panel-boundary.guard.spec.ts`：实现零 DB 的 `fromRecords` / `fromDirectory`（JSON/Parquet）、调用方 `securityCode` 双向回映、复用意图一致的特征/掩码/缓存/5m 裁剪管线；守卫单测断言 `libs/market-data/src/index.ts` 零重导 `./panel` / `mysql2` / `nodejs-polars` 且 `@app/market-data/panel` 映射配置准确。
- [ ] 3.7 运行 S0-11 定向单元测试与边界守卫并确认全绿：
  ```bash
  pnpm exec jest --runInBand --watchman=false \
    libs/market-data/src/panel/panel-feature.engine.spec.ts \
    libs/market-data/src/panel/panel-feature-cache.spec.ts \
    libs/market-data/src/panel/mysql-panel-data.adapter.spec.ts \
    libs/market-data/src/panel/local-fixture-panel-data.adapter.spec.ts \
    libs/market-data/src/panel/panel-boundary.guard.spec.ts \
    libs/strategy/src/strategy-boundary.guard.spec.ts
  ```

## 4. 性能基线与全量收口门禁（S0-09、S0-10、S0-11 全部完成后执行）

- [ ] 4.1 运行 150 ETF × 10 年（360,000 行）`< 0.5 秒` 严格性能基线门禁并确认通过：
  ```bash
  PANEL_STRICT_PERF_GATE=true pnpm exec jest --runInBand --watchman=false \
    libs/market-data/src/panel/panel-feature.engine.spec.ts \
    -t "150 ETF"
  ```
- [ ] 4.2 顺序执行全部 7 条全量收口门禁命令，确认全部零错误零回归通过：
  ```bash
  pnpm run check:magic
  pnpm run typecheck
  pnpm run lint:check
  pnpm run ci:contracts
  pnpm run test:ci
  pnpm run test:coverage
  pnpm run build:docker
  ```

## Workflow follow-up

- 使用真实 MySQL 库中已导入的 150 ETF × 10 年日线与 5m 数据，对 `MySqlPanelDataAdapter` 执行冷读、Parquet 缓存热读与持仓区间 5m 懒加载端到端抽检。
- 代码评审与全量收口门禁通过后，执行 `openspec archive stage0-suspension-and-panel` 归档本变更并更新主干规范。
