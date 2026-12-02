# Tasks: Stage 1 Panel & Sector-Ignition Research Pipeline Performance Optimization (Package A: P0-1, P0-2, P1-4)

> 执行前提与红线：所有命令均在 `/Users/moyui/sean/mist/mist` 目录下执行；**进入第 1 组编码前务必先冻结黄金基线 `/tmp/baseline-before/`**；严禁触碰封版中的 `mist-alpha-private/`；严禁修改 `PanelFrame.toColumns()` 返回契约与记忆化语义、`libs/strategy/src/index.ts` 及既有数据库迁移；`libs/strategy/src/**`（非 spec）零导入 `@app/market-data/panel` 与 `nodejs-polars`；`@app/indicators` 公开签名零泄漏 Polars 类型；全部新增字面量收口至 `*.constants.ts` 或模块顶层 `UPPER_SNAKE_CASE` 常量以满足 `pnpm run check:magic`，源码与注释零出现已退役评分词项。

## 1. P0-1：面板 TypedArray（`toTypedColumns`）+ 零拷贝切片（`buildDailySecuritySeries`）

- [ ] 1.1 在 `libs/market-data/src/panel/panel-data.port.ts` 与 `libs/market-data/src/panel/panel.constants.ts` 定义 `PanelTypedColumnsOptions`、`PanelTypedColumnsView`、`PanelFrame.toTypedColumns(options?)` 及内部列名常量（`ROW_IDX`、`RUN_START`），保持 `PanelColumnsView` 与 `PanelFrame.toColumns()` 签名 100% 不变；通过 `pnpm run typecheck` 验证接口编译通过。
- [ ] 1.2 在 `libs/market-data/src/panel/panel-feature.engine.ts` 实现 `toTypedColumns(options?)`：在 `materializePanelFrame` 缓存未命中路径透传 `rawSource` 零拷贝复用基础列 TypedArray 并单次 Lazy `select` 提取 `tradableMask` 与投影后的 `extraColumns`（`fillNull(NaN)` + `toTypedArray()`）；在 Parquet 缓存命中路径以单次 Polars RLE 表达式提取 `securityRunStarts`/`securityRunLengths`/`securityRunSecIdx`/`securityCodes` 及投影列；保持 `toColumns()` 原实现与记忆化不变；补充 `panel-feature.engine.spec.ts` 与 `local-fixture-panel-data.adapter.spec.ts` 单测（含列投影、未知列 fail-closed、`includeAdjFactor: false`、`NaN`/`null` 逐元素对账、Parquet 缓存命中/未命中 bit-exact 一致性及 `toColumns()` 非回归）并跑通 `pnpm exec jest --runInBand --watchman=false libs/market-data/src/panel/`。
- [ ] 1.3 在 `libs/strategy/src/research/sector-ignition/sector-ignition.types.ts`、`sector-ignition.constants.ts`、`panel-series-builder.ts` 与 `entry-mfe-evaluator.ts` 扩展结构兼容契约 `ResearchTypedPanelColumns` 与 `ResearchPanelColumnsInput`（零 `@app/market-data/panel` / `nodejs-polars` 导入）：对连续严格升序标的块采用 `Float64Array.subarray()` / `Uint8Array.subarray()` 零拷贝切片，保留非连续/乱序回退及旧 `ResearchPanelColumns` 普通数组切片分支；在 `sector-ignition.e2e.spec.ts` 增加 `toTypedColumns()` 与 `toColumns()` 端到端一致性断言并跑通 `pnpm exec jest --runInBand --watchman=false libs/strategy/src/research/sector-ignition/entry-rules.spec.ts libs/strategy/src/research/sector-ignition/sector-ignition.e2e.spec.ts libs/strategy/src/strategy-boundary.guard.spec.ts`。
- [ ] 1.4 更新 `tools/research/sector-ignition/run-sector-ignition.ts` 调用 `frame.toTypedColumns({ extraColumns: SECTOR_IGNITION_REQUIRED_FEATURE_ALIASES, includeAdjFactor: false })` 并记录 `toTypedColumns` 分阶段耗时，同时更新 `package.json` 的 `research:sector-ignition` 脚本默认注入 `POLARS_MAX_THREADS=4`；使用离线 `--fixture-dir` 冒烟执行验证产物结构与退出码为 0。

## 2. P0-2：批量 Polars 风险指标 + Phase 3 回测内循环优化（含 Axis 1 防泄漏）

- [ ] 2.1 在 `libs/market-data/src/price-limit.util.ts` 新增无对象分配纯函数 `isOneWordLimitUpRaw` 与 `isOneWordLimitDownRaw`（由 `isOneWordLimitUp`/`isOneWordLimitDown` 直接委托复用），同步导出至 `libs/market-data/src/index.ts`；在 `libs/market-data/src/price-limit.util.spec.ts` 补齐 10%/20% 分段、默认精确档与 `0.005` 容差模式及异常参数对照单测，并通过 `pnpm exec jest --runInBand --watchman=false libs/market-data/src/price-limit.util.spec.ts libs/strategy/src/execution/simulated-broker.spec.ts`。
- [ ] 2.2 在 `libs/indicators/src/risk-performance/risk-performance.types.ts`、`risk-performance.ts` 与 `libs/indicators/src/index.ts` 新增零 Polars 类型泄漏的堆叠批量接口 `computeBatchDualPortfolioRiskMetrics(items, options?)`（单 `Float64Array` + `Int32Array(vid)` DataFrame 经 `groupBy('vid').agg(...)` 计算复利+单利 MaxDD/Sharpe/Sortino，严格对齐 `ddof = 1`/`ddof = 0`、`1e-12` 零下行兜底、`±999` 截断与 4 位舍入并按 `vid` 映射回原序），同步优化 `computeMaxDrawdown` 标量直取与 `Float64Array` 直传；在 `risk-performance.spec.ts` 补齐 1,450 日序列与全边界用例（空批、`len < 2`、零波动、零峰值、全正收益、`rf = 0 / 0.02`）对账单测并跑通 `pnpm exec jest --runInBand --watchman=false libs/indicators/src/risk-performance/risk-performance.spec.ts libs/indicators/src/indicators-boundary.guard.spec.ts`。
- [ ] 2.3 在 `libs/strategy/src/research/sector-ignition/sector-ignition.types.ts`、`exit-state-machine.ts` 与 `single-asset-backtester.ts` 落地退出无关的 `PrecomputedEntrySignal`（**严格剔除 `s1SlInitMode` 与 `initialDefensePriceLi`**）与 `PrecomputedSecurityContext`（预计算 `[startIdx, endIdx]`、`hasValidOhlc`、`limitUpBlocked`/`limitDownBlocked` `Uint8Array` 及入场命中基础 `Li` 价格）、空仓日零 `BigInt` MTM 快路径（缓存 `cachedCashYuan`）、以及可选直写 PnL 累加器钩子；确保 `createInitialExitState` / `createInitialExitStateFromSignal` 永远按当前 `exitConfig.s1SlInitMode` 派生初始止损价；更新 `single-asset-backtester.spec.ts` 验证快路径与原路径 bit-exact 一致且 `V02_S1_ENTRY_OPEN`/`V03_S1_BODY_MID` 止损线零泄漏，并跑通 `pnpm exec jest --runInBand --watchman=false libs/strategy/src/research/sector-ignition/exit-state-machine.spec.ts libs/strategy/src/research/sector-ignition/single-asset-backtester.spec.ts`。
- [ ] 2.4 在 `libs/strategy/src/research/sector-ignition/ablation-and-validation.ts` 中对 80% IS 赛道一次预构建 `PrecomputedSecurityContext` 供 15 组消融共享、通过直写累加器跳过 915 万次零收益数组推扫，并在 15 变体循环后以 **1 次 `computeBatchDualPortfolioRiskMetrics`** 批量计算全部 IS 指标（Temporal/Holdout OOS 以另 1 次批量调用完成）；在 `ablation-and-validation.spec.ts` 增加 Axis 1（`V00` vs `V02_S1_ENTRY_OPEN` vs `V03_S1_BODY_MID`）防锚点泄漏专项单测与全量零漂移对账单测，并跑通 `pnpm exec jest --runInBand --watchman=false libs/strategy/src/research/sector-ignition/`。

## 3. P1-4：MySQL Panel Adapter 单查询 `O(1)` 相邻去重与双遍 TypedArray 直写

- [ ] 3.1 在 `libs/market-data/src/panel/mysql-panel-data.adapter.ts`（配合 `panel.constants.ts` 常量收口）为单查询 `PROVIDER` / `PRIORITY` 路径实现 `O(1)` 内存相邻 `(securityId, timestampMs)` 去重 + Pass 1 按 `secIdx` 计数/水位扫描 + 前缀和偏移 + Pass 2 直写 `PanelRawColumnarData` TypedArrays（遇非单调 mock 行时自动回退至原 `buildRawColumnarData` 排序路径，多段 `POLICY` 模式保持原路径不变）。
- [ ] 3.2 在 `libs/market-data/src/panel/mysql-panel-data.adapter.spec.ts` 补齐 `security_id` 与 `requestedCodes` 逆序映射、同 `(securityId, timestampMs)` 多源重叠去重、水位字符串一致性、以及无序 mock 行回退安全单测，并跑通 `PANEL_STRICT_PERF_GATE=true pnpm exec jest --runInBand --watchman=false libs/market-data/src/panel/` 验证 360k 行门禁 `< 500ms` 全绿。

## 4. 黄金基线 `/tmp/baseline-before/` 零漂移对账、实库性能达标与全量门禁

- [ ] 4.1 在开始第 1 组任何代码修改之前，基于当前未改造工作区连接本地 `13306` 测试库执行全量研究并冻结黄金基线至 `/tmp/baseline-before/`，确认生成 `phase2-entry-mfe.json`、`phase3-exit-ablation.json` 与 `sector-ignition-report.md`：
  ```bash
  mysql_server_host=127.0.0.1 mysql_server_port=13306 mysql_server_username=mist \
    mysql_server_password="<TEST_MYSQL_PASSWORD>" mysql_server_database=mist \
    pnpm research:sector-ignition -- --phase full --start 2019-01-01 \
    --oos-start 2025-01-01 --end 2026-11-06 --out-dir /tmp/baseline-before
  ```
- [ ] 4.2 完成第 1–3 组全部实现后，在 `13306` 测试库上分别以冷缓存与 `--cache` 热缓存各跑 3 次（使用 `/usr/bin/time -l` 采集 Wall Time、CPU%、Max RSS）输出至 `/tmp/baseline-after` 与 `/tmp/baseline-after-cache`，验证中位数达标：`toTypedColumns <= 0.35s`、`buildDailySecuritySeries <= 0.08s`、`Phase 3 <= 0.75s`、总耗时 `<= 2.50s`（冷缓存）/ `<= 1.80s`（热缓存）且 Max RSS 降幅 `>= 30%`。
- [ ] 4.3 执行只读对账校验对比 `/tmp/baseline-before/` 与 `/tmp/baseline-after/`（及 `/tmp/baseline-after-cache/`）的 `phase2-entry-mfe.json` 与 `phase3-exit-ablation.json`：断言所有交易笔数、覆盖标的数、涨跌停拒单/顺延计数、胜者 `variantId`、G1–G4 `gates` 与 `goNoGo.verdict` **100% bit-exact 一致**；全部 15 组消融变体与 Temporal/Holdout OOS 的 4 位舍入指标（`Sharpe`/`Sortino`/`Calmar`/`ProfitFactor`/`overfittingRatio`）严格相等；其余未舍入浮点字段最大绝对误差 **`< 1e-12`**。
- [ ] 4.4 顺序执行全量静态检查、魔数门禁、合约守卫与 Jest 全套测试（确认 22 个 `*guard.spec.ts` 零放宽全绿、全局覆盖率达标且 `mist-alpha-private/` 零变更）：
  ```bash
  pnpm run typecheck
  pnpm run lint:check
  pnpm run check:magic
  pnpm run ci:contracts
  pnpm run test:parity
  PANEL_STRICT_PERF_GATE=true pnpm exec jest --runInBand --watchman=false libs/market-data/src/panel/
  pnpm run test:ci
  pnpm run test:coverage
  ```
