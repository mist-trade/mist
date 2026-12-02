# Tasks: Stage 1 Sector ETF Ignition Read-Only Attribution & Frozen Market Regime Switch Diagnostics

> 所有命令均在 `/Users/moyui/sean/mist/mist` 目录下执行；严禁修改封版中的 `mist-alpha-private/`；严禁修改 `libs/strategy/src/index.ts`、`PanelDataPort`、`package.json` 及既有数据库迁移文件；严禁改动 Phase 2 选优、Phase 3 15 组消融网格与 G1–G4 裁决逻辑；全部新增字面量必须收口至 `sector-ignition.constants.ts` 或顶层 `UPPER_SNAKE_CASE` 常量，确保 `pnpm run check:magic` 零新增违规且全量文件零出现已退役词项。

## 1. 纯类型契约、常量表与单轴因果 EOD S3 体制门控

- [ ] 1.1 扩展 `libs/strategy/src/research/sector-ignition/sector-ignition.types.ts` 与 `libs/strategy/src/research/sector-ignition/sector-ignition.constants.ts`：新增纯 JSON 体制与归因契约（`BinaryMarketRegime`、`RawMarketRegimeLabel`、`S3RegimeGateMode`、`DailyMarketRegimeEntry`、`MarketRegimeByDate`、`MarketRegimeLoadStatus`、`MarketRegimeLoadMeta`、`ExitReasonBucket`、`AnnualPerformanceRow`、`ExitReasonBucketRow`、`ExitReasonPartitionSummary`、`RegimeSegmentId`、`RegimeSliceKind`、`RegimeComparisonConfigId`、`RegimeSliceComparisonRow`、`SymmetryCheckDetail`、`SymmetryFalsificationVerdict`、`SymmetryFalsificationSummary`、`Phase3AttributionReport`），在 `ExitConfig` 新增可选 `s3RegimeGateMode?: S3RegimeGateMode`，并在常量表集中收口 5 桶 `EXIT_REASON_TO_BUCKET_MAP`、`V14_S3_OFF_CONFIG`、`V14_REGIME_SWITCH_CONFIG`、4 段日期边界与 `SYMMETRY_MIN_TRADES_PER_SLICE = 20`，通过 `pnpm run typecheck` 验证零类型错误。
- [ ] 1.2 更新 `libs/strategy/src/research/sector-ignition/exit-state-machine.ts` 与 `exit-state-machine.spec.ts`：在 `DailyEodExitInput` 增加可选 `marketRegime?: BinaryMarketRegime`，仅当 `s3RegimeGateMode === 'NON_BULL_ONLY'` 时在 T 日 EOD 门控 `evaluateS3Promotion`（`BULL` 禁止新晋级 S3、保持 S2 宽吊灯；`NON_BULL` 及缺失体制 fail-closed 允许 S3；已入 `S3` 仓位保持单向锁死不降级且 `unifiedStopPriceLi` 单调不降），严禁改动 `evaluateDailyStopTrigger`；补齐中途 `BULL <-> NON_BULL` 切换、已入 S3 不降级与缺失兜底单测并执行 `pnpm exec jest --runInBand --watchman=false libs/strategy/src/research/sector-ignition/exit-state-machine.spec.ts` 确认全绿。
- [ ] 1.3 更新 `libs/strategy/src/research/sector-ignition/single-asset-backtester.ts` 与 `single-asset-backtester.spec.ts`：在 `SingleAssetBacktestOptions` 新增可选 `marketRegimeByDate?: MarketRegimeByDate`，仅在 Step 3（EOD）按 `dayStr` 查表透传给 `evaluateDailyEodExit`（Step 2 盘中止损严禁读当日体制）；补齐持仓中途切换、`s3RegimeGateMode: 'ALWAYS'` 逐位等价与 T 日盘中体制无关性单测，执行 `pnpm exec jest --runInBand --watchman=false libs/strategy/src/research/sector-ignition/single-asset-backtester.spec.ts` 确认全绿。

## 2. 纯函数只读归因引擎（分年度、5 桶出场与四段对称切片）

- [ ] 2.1 新增 `libs/strategy/src/research/sector-ignition/attribution.ts` 并在 `libs/strategy/src/research/sector-ignition/index.ts` 重导出（不修改 `libs/strategy/src/index.ts`）：实现纯函数 `classifyExitReasonBucket`（穷尽 5 桶映射 + `OTHER` 异常兜底）、`buildExitReasonAttribution`（IS / Temporal OOS / Holdout OOS 逐分区 5 桶笔数、占比、胜率、均收益、均持有天数、总净盈亏与 `EXIT_HALF` 股数归一单利贡献）、`buildAnnualPerformanceTable`（2019–2024 `IS 80%` + 2025–2026 `Temporal OOS All` 分年度净值重归一化、批量 Polars 风险指标、`exitDate` 归年交易统计与 `BullDays%`）、`buildRegimeSymmetricSlicing`（`V14_COOLDOWN_5D` / `V10_S3_OFF` / `V14_S3_OFF` / `V14_REGIME_SWITCH` × 4 段 × `ALL / BULL / NON_BULL`，严格按 `entrySignalDate` 体制归类）与 `evaluateSymmetryFalsification`（4 项先验方向核验 + 20 笔样本下限），封装统一入口 `runPhase3ReadOnlyAttribution`。
- [ ] 2.2 新增 `libs/strategy/src/research/sector-ignition/attribution.spec.ts`：覆盖全部 12 种具体 `exitReason` 到 5 桶穷尽映射（`OTHER === 0`）、`EXIT_HALF` 股数归一 PnL 贡献精度、2019–2026 分年度池分离与重归一化、`entrySignalDate` 反未来函数扰动（修改入场日后体制不改变切片归属）、以及 `SYMMETRIC_SUPPORTED` / `FALSIFIED_IS_OOS_DIVERGENCE` / `INCONCLUSIVE_INSUFFICIENT_SAMPLES` 三种裁决分支；运行 `pnpm exec jest --runInBand --watchman=false libs/strategy/src/research/sector-ignition/attribution.spec.ts libs/strategy/src/strategy-boundary.guard.spec.ts` 确认全绿。

## 3. CLI 因果体制加载器、水印磁盘缓存与报告第 6 节渲染

- [ ] 3.1 新增 `tools/research/sector-ignition/regime-loader.ts`：通过 `ExternalFactorPluginLoader.loadPlugins()` 动态发现 `plugin.regime.shanghai-index`（零静态私有导入），支持 MySQL 宽基代理（默认 `510300.SH`，自 `2009-01-01` 拉取）与 `--regime-json <path>` 两种数据源；严格逐日传入截断前缀 `bars.slice(Math.max(0, i + 1 - 2500), i + 1)` 调用 `plugin.evaluate(context, { mode: 'dual_speed', macroIndexCode, useSelfSeries: false, enableOscillationSubtype: true })` 并按冻结 `isBullBaseRegime` 口径映射 `'BULL' | 'NON_BULL'`；实现 `T-1` 因果 carry-forward 对齐、基于 SHA-256 `barsWatermark` 的原子落盘缓存（默认 `/tmp/mist-regime-cache`，热命中 `< 5ms`）以及插件缺失/禁用或代理缺失时的优雅降级；确认通过 `pnpm exec jest --runInBand --watchman=false libs/strategy/src/factor/external-isolation.guard.spec.ts`。
- [ ] 3.2 更新 `tools/research/sector-ignition/run-sector-ignition.ts` 与 `tools/research/sector-ignition/report-renderer.ts`：新增 `--regime-proxy`（默认 `510300.SH`）、`--regime-json`、`--no-regime` 与 `--regime-cache-dir` 参数；在 Phase 3 完成后只读运行 `runPhase3ReadOnlyAttribution`（不改动 `phase2-entry-mfe.json`、`phase3-exit-ablation.json` 与第 1–5 节任何数值），落盘 `phase3-attribution.json` 并在 `sector-ignition-report.md` 第 1 节补充体制披露、末尾追加第 6 节（表 6.1 分年度绩效、表 6.2 出场原因 5 桶分布、表 6.3 四段×牛熊对称切片与证伪结论；降级或 `--no-regime` 时清晰披露并保留表 6.1–6.2）；通过离线 `--fixture-dir` 与 `--no-regime` 冒烟验证输出文件完整无报错。

## 4. 全量质量门禁与本地 `13306` 测试库实测核验

- [ ] 4.1 顺序执行全量仓库静态检查、魔法值门禁、架构守卫与单测套件，确认零错误、零新增魔法值、`mist-alpha-private/` 零改动且全绿：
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
  ```
- [ ] 4.2 连接本地 `13306` 测试库执行真实 10 年 `SECTOR_ETF` 只读归因验真（冷缓存与二次热缓存各跑一次），核查：① 第 1–5 节指标与既有 `/tmp/mist-sector-ignition-report` 基线逐位一致；② 二次运行体制缓存热命中 `< 5ms`；③ `--no-regime` 运行耗时维持既有基线性能；④ 审阅 `sector-ignition-report.md` 表 6.1–6.3 及对称性证伪结论，并可选使用 `--regime-json ../mist-alpha-private/market-data/kline/000001_1d.json` 完成 `510300.SH` vs `000001.SH` 一致性交叉核验。

## Workflow follow-up

- 待实测审阅 `sector-ignition-report.md` 表 6.1–6.3 及对称性证伪结论后，按 `openspec archive stage1-regime-attribution` 归档变更并决定是否在后续独立变更中正式纳入或否决体制开关。
