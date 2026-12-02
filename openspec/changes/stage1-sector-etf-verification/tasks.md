# Tasks: Stage 1 Sector ETF Ignition Verification, Exit Ablation & OOS Go/No-Go Validation (SI-03, SI-04, SI-05)

> 所有命令均在 `/Users/moyui/sean/mist/mist` 目录下执行；严禁修改封版中的 `mist-alpha-private/`；严禁修改 `PanelDataPort`、`libs/strategy/src/index.ts` 及既有数据库迁移文件；所有业务字面量统一收口至 `*.constants.ts` 与顶层 `UPPER_SNAKE_CASE` 常量，确保 `pnpm run check:magic` 零新增违规；全量新增文件零出现已退役词项。

## 1. 前置底座：20% 科创/创业板 ETF 涨跌停分段规则、`front_ratio` 一字板容差与 Polars 索提诺比率

- [x] 1.1 扩展 `libs/market-data/src/price-limit.util.ts` 并同步导出至 `libs/market-data/src/index.ts`：新增常量 `STAR_ETF_SECURITY_PATTERN`（`/^58[89]\d{3}$/`）、`CHINEXT_STAR_ETF_NAME_PATTERN`（`/(科创|创业板|双创)/`）、`CHINEXT_20PCT_EFFECTIVE_MS`（`2020-08-24T00:00:00+08:00`）、`FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE`（`0.005`）、接口 `OneWordLimitOptions` 与纯函数 `isChiNextOrStarEtf`；扩展 `getPriceLimitRatio` / `calculatePriceLimits` 支持可选 `effectiveTimestampMs` 分段执行创业板 ETF 10%/20%；扩展 `isOneWordLimitUp` / `isOneWordLimitDown` 支持可选 `{ toleranceRatio, effectiveTimestampMs }`（默认 `0` 保持既有精确档位零回归，传 `0.005` 按 `limitRatio - 0.005` / `-(limitRatio - 0.005)` 判定前复权一字涨跌停）。
- [x] 1.2 更新 `libs/market-data/src/price-limit.util.spec.ts`：补齐 `588200.SH` / `589xxx.SH` 20%、`159958.SZ` 按 `2020-08-24` 前 10% / 后 20% 分段、不传名 `159915.SZ` 兼容 10%、`创新药ETF` 不误命中、以及 `toleranceRatio = 0.005` 对 `+9.6%` / `-19.6%` 前复权一字板与非一字板对照断言。
- [x] 1.3 在 `libs/indicators/src/risk-performance/risk-performance.ts` 新增基于 `nodejs-polars` 向量化下行标准差的 `computeSortinoRatio(dailyReturns, options?)`（复用 `SharpeRatioOptions`、`DEFAULT_ANNUAL_RISK_FREE_RATE`、`MAX_CALMAR_RATIO_CAP` 与 `RATIO_ROUNDING_SCALE`），并在 `libs/indicators/src/risk-performance/risk-performance.spec.ts` 补齐数值对齐、零下行保护、短序列与输入不可变单测。
- [x] 1.4 运行前置底座定向 Jest 套件并确认全绿：
  ```bash
  pnpm exec jest --runInBand --watchman=false \
    libs/market-data/src/price-limit.util.spec.ts \
    libs/indicators/src/risk-performance/risk-performance.spec.ts \
    libs/indicators/src/indicators-boundary.guard.spec.ts \
    libs/strategy/src/execution/simulated-broker.spec.ts
  ```

## 2. SI-03：纯 JSON 契约、23 项面板特征表、序列构建与四套无状态候选入场规则

- [x] 2.1 新增 `libs/strategy/src/research/sector-ignition/sector-ignition.types.ts` 与 `libs/strategy/src/research/sector-ignition/sector-ignition.constants.ts`：定义零 `@app/market-data/panel` / 零 `nodejs-polars` 依赖的结构兼容接口 `ResearchPanelColumns`、纯 JSON `SectorIgnitionAnchorCustom` / `SectorIgnitionEntryAnchor`、全部入场/出场/消融/Go-No-Go 强类型契约，以及 23 项分层无环 `SECTOR_IGNITION_FEATURE_SPECS` 与全部常量配置。
- [x] 2.2 新增 `libs/strategy/src/research/sector-ignition/panel-series-builder.ts`：实现 `buildDailySecuritySeries`（按 `securityCode` 切分升序连续时序并附加上海交易日字符串）与确定性 80/20 赛道划分器 `partitionTrackGroups`（按 `trackGroup` ASCII 升序分配 `trackIndex`，`trackIndex % 5 === 0` 为 20% `Security-Holdout OOS`，`trackIndex % 5 !== 0` 为 80% IS 池）。
- [x] 2.3 新增 `libs/strategy/src/research/sector-ignition/entry-rules.ts`：实现 `evaluateEntryAtBar`、`computePriorityScore` 与 `buildInitialDefensePriceLi`，完整落地前置门控（`tradableMask`、停牌、非阴线、防平价一字板、防长下影深 V `> 0.45`）、政策跳空分级（`NORMAL` vs `OFFENSIVE_GAP`、`REJECT_ALL_GAPS` 对照）、4 套候选入场规则（`POCKET_PIVOT`、`LOOSE_IGNITION`、`MINI_BOX_BREAKOUT`、`ABSORPTION_IGNITION`）及 `Li` 锚点打包。
- [x] 2.4 新增 `libs/strategy/src/research/sector-ignition/entry-rules.spec.ts` 并运行 SI-03 定向 Jest 套件确认全绿：
  ```bash
  pnpm exec jest --runInBand --watchman=false \
    libs/strategy/src/research/sector-ignition/entry-rules.spec.ts
  ```

## 3. SI-04：Phase 2 入场前瞻 MFE/MAE 统计引擎与 80% IS 赛道优胜裁决

- [x] 3.1 新增 `libs/strategy/src/research/sector-ignition/entry-mfe-evaluator.ts`：实现 `runPhase2EntryStudy` 与 `selectWinningEntryVariant`，严格限定仅在 **80% 非留出 IS 赛道（`trackIndex % 5 !== 0`，`2019-01-01 ~ 2024-12-31`）** 上运行 12 组横向对比（4 规则 EMA + 4 规则 SMA + `POCKET_PIVOT` CLV `0.65/0.70/0.75` + `REJECT_ALL_GAPS`）；严格按 `open[T+1]` 入场并调用 `isOneWordLimitUp(..., { toleranceRatio: 0.005 })` 剔除一字涨停，统计 `[3, 5, 10]` 日前瞻收益、`MFE/MAE`、`tailHitRate2Atr`、`overnightGapPct`、分年度与分 `themeGroup` 分布，并确定性锁定唯一最优入场配置。
- [x] 3.2 新增 `libs/strategy/src/research/sector-ignition/entry-mfe-evaluator.spec.ts`（含反未来函数扰动测试、留出赛道隔离断言、`open[T+1]` 精确值及前复权一字涨停剔除断言）并运行 SI-04 定向 Jest 套件确认全绿：
  ```bash
  pnpm exec jest --runInBand --watchman=false \
    libs/strategy/src/research/sector-ignition/entry-mfe-evaluator.spec.ts
  ```

## 4. SI-05：纯函数 S1/S2/S3 出场状态机、单标的 100W 双口径回测、7 轴消融、Go/No-Go 门禁与离线端到端测试

- [x] 4.1 新增 `libs/strategy/src/research/sector-ignition/exit-state-machine.ts` 与 `exit-state-machine.spec.ts`：实现不可变纯函数 `createInitialExitState`、`evaluateDailyStopTrigger`（同日止损严格先于新高/跃迁/EOD 逻辑）、`evaluateDailyEodExit`（S3 优先于 S2 单向跃迁、S1 时间止损、单调不降 `unifiedStopPriceLi`、S2-A 吊灯 / S2-B EMA10/12、完整 S3 轨道 A 巨量 + 滞涨长上影精确公式及单次减半门控）与离线 5m 观察窗纯函数 `evaluateIntraday5mBar`。
- [x] 4.2 新增 `libs/strategy/src/research/sector-ignition/single-asset-backtester.ts` 与 `single-asset-backtester.spec.ts`：实现 100 万元整数 `Li` 单标的回测器（复用 `fees.ts`/`money.ts`/`sizing.ts`，默认单边滑点 `0.00025`、ETF 免印花税、A 股 T+1 锁定、前复权 `0.005` 容差一字涨停拒买与一字跌停顺延、`EXIT_HALF` 100 股向下取整且任一侧不足 100 股自动升级 `EXIT_FULL`、持仓期 `tradableMask` 退位绝不强平、冷却锁、以及复利 + 固定 100W 单利双口径绩效与闭环台账）。
- [x] 4.3 新增 `libs/strategy/src/research/sector-ignition/ablation-and-validation.ts`、`ablation-and-validation.spec.ts` 与内部出口桶 `libs/strategy/src/research/sector-ignition/index.ts`（不修改 `libs/strategy/src/index.ts`）：实现严格限定在 **80% IS 赛道（`2019-01-01 ~ 2024-12-31`）** 的 7 轴 15 组（1 基线 + 14 单轴变体）控制变量消融、一次性盲测 Temporal OOS（`2025-01-01 ~ 2026-11-06`）与 20% Holdout OOS（`2019-01-01 ~ 2026-11-06`），以及 G1–G4 确定性 `GO / NO_GO` 门禁与 G5 S3 净 Alpha 归因。
- [x] 4.4 新增离线端到端集成测试 `libs/strategy/src/research/sector-ignition/sector-ignition.e2e.spec.ts`：经 `LocalFixturePanelDataAdapter`（`@app/market-data/panel`）加载合成多赛道 `SECTOR_ETF` 日线与 5m 夹具，跑通 `SECTOR_IGNITION_FEATURE_SPECS` -> `frame.toColumns()` -> `SI-03 -> SI-04 -> SI-05` 及 `loadIntradayBars` 5m 观察窗完整闭环。
- [x] 4.5 运行 SI-05 纯逻辑 + 离线端到端定向 Jest 套件并确认全绿：
  ```bash
  pnpm exec jest --runInBand --watchman=false \
    libs/strategy/src/research/sector-ignition/exit-state-machine.spec.ts \
    libs/strategy/src/research/sector-ignition/single-asset-backtester.spec.ts \
    libs/strategy/src/research/sector-ignition/ablation-and-validation.spec.ts \
    libs/strategy/src/research/sector-ignition/sector-ignition.e2e.spec.ts
  ```

## 5. CLI 验真入口、本地测试库（`13306`）真实 10 年 `SECTOR_ETF` 验真与全量收口门禁

- [x] 5.1 新增 `tools/research/sector-ignition/report-renderer.ts` 与 `tools/research/sector-ignition/run-sector-ignition.ts`，在 `package.json` 注册 `research:sector-ignition` 脚本：支持环境变量连接 MySQL（零硬编码密码）、单连接池查 `etf_metadata` + 构造 `MySqlPanelDataAdapter`（自动前推 150 自然日预热，默认加载 `2018-07-01 ~ 2026-11-06`）、支持 `--phase` / `--start` / `--oos-start` / `--end` / `--min-avg-amount` / `--max-per-track` / `--slippage` / `--cache` / `--out-dir` / `--fixture-dir`，输出 `phase2-entry-mfe.json`、`phase3-exit-ablation.json` 与 `sector-ignition-report.md`（显式披露 v1 日线 5m 降级边界与 `GO / NO_GO` 裁决）。
- [ ] 5.2 连接本地测试库 `127.0.0.1:13306` 执行真实 10 年 `SECTOR_ETF` 全链路验真并核查输出文件（含默认万 2.5 滑点基线与千 1 滑点压力复测）：
  ```bash
  mysql_server_host=127.0.0.1 \
  mysql_server_port=13306 \
  mysql_server_username=mist \
  mysql_server_password="<TEST_MYSQL_PASSWORD>" \
  mysql_server_database=mist \
  pnpm research:sector-ignition -- \
    --phase full \
    --start 2019-01-01 \
    --oos-start 2025-01-01 \
    --end 2026-11-06 \
    --min-avg-amount 50000000 \
    --max-per-track 1 \
    --slippage 0.00025 \
    --cache \
    --out-dir /tmp/mist-sector-ignition-report
  ```
- [x] 5.3 顺序执行全部全量收口门禁命令，确认零错误、零新增魔法值、全部边界守卫无放宽直通、全局覆盖率达标且 `mist-alpha-private/` 零改动：
  ```bash
  pnpm run typecheck
  pnpm run lint:check
  pnpm run check:magic
  pnpm run ci:contracts
  pnpm exec jest --runInBand --watchman=false \
    libs/indicators/src/indicators-boundary.guard.spec.ts \
    libs/market-data/src/panel/panel-boundary.guard.spec.ts \
    libs/strategy/src/strategy-boundary.guard.spec.ts \
    libs/strategy/src/factor/external-isolation.guard.spec.ts \
    libs/strategy/src/confidence-retirement.guard.spec.ts \
    libs/strategy/src/strategy-pipeline-homogeneity.guard.spec.ts \
    libs/strategy/src/strategy-dual-timestamp.guard.spec.ts
  pnpm run test:ci
  pnpm run test:coverage
  ```
