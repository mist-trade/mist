# Tasks: Production Cross-Language & Realtime Pipeline Hardening (Package B)

> 执行前提与红线：所有命令均在 `/Users/moyui/sean/mist/mist` 目录下的 `fix/cross-lang-prod-hardening` 分支执行；严禁触碰封版中的 `mist-alpha-private/`；严禁放宽任何 `*.guard.spec.ts`；`@app/indicators` 公开签名零泄漏 Polars 类型；全部新增字面量收口至命名常量以满足 `pnpm run check:magic`；`libs/utils/src/utils.service.ts` 保持 `import axios, { AxiosInstance } from 'axios';` 独占行以满足 `pnpm run ci:contracts`；源码与注释零出现已退役评分词项。
>
> **双批次独立交付结构**：
> - **Batch 1（Polars 核心链路 + 实盘 WS + 容器治理）**：第 1–5 节（`P0-3` + `P1-2` + `P0-5` + `P0-4` + Batch 1 局部验真与微基准）；
> - **Batch 2（跨进程 HTTP/SQL + 异步 I/O + 缓存 + 告警隔离）**：第 6–8 节（`P1-1` + `P1-3` + 全仓最终门禁与回归验真）。

---

## 1. [Batch 1] P0-3：消除重复 MACD FFI、Eager Seed 提速与可视化限流

- [ ] 1.1 在 `libs/indicators/src/classic/macd.ts` 将 `computePolarsEma` 改为 `Float64Array` 直传（去 `.cast(pl.Float64)`）并以 Polars 原生 Eager `s.slice(0, period).mean()` 计算初值 seed，100% 保持 Polars 向量化与公开签名零 Polars 类型泄漏；在 `libs/indicators/src/classic/macd.spec.ts` 补齐 80/2000 根序列误差 `< 1e-12` 与既有黄金基线断言并跑通 `pnpm exec jest --runInBand --watchman=false libs/indicators/src/classic/macd.spec.ts libs/indicators/src/indicators-boundary.guard.spec.ts`。
- [ ] 1.2 在 `libs/indicators/src/force/force.ts` 与 `libs/indicators/src/force/index.ts` 新增纯接口 `ChanForcePrecomputedContext`（`{ macd: MacdSeriesResult; kTimes?: readonly Date[] }`）并为 `computeChanUnitForces`、`checkZhongshuZeroRetracement` 增加可选 `precomputed?: ChanForcePrecomputedContext` 参数（向后兼容）；在 `libs/indicators/src/force/force.spec.ts` 补齐预计算透传与默认路径 bit-exact 对账单测并跑通 `pnpm exec jest --runInBand --watchman=false libs/indicators/src/force/force.spec.ts`。
- [ ] 1.3 在 `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts` 与 `libs/visual-command/src/adapters/chan-visual.adapter.ts` 收口每根 Bar / 每次转换仅执行 1 次 `computeMacdSeries` 与 `kTimes` 提取并透传共享至笔/段力度与中枢零回抽校验；在 `apps/mist/src/visual/visual.controller.ts` 为 `GET /v1/visual/commands` 补齐命名常量驱动的 `@Throttle({ default: { limit: 20, ttl: 60_000 } })`；补齐单测断言 `computeMacdSeries` 调用次数 `<= 1` 及限流元数据，并跑通 `pnpm exec jest --runInBand --watchman=false libs/strategy/src/factor/plugins/chan-bsp.plugin.spec.ts libs/visual-command/src/ apps/mist/src/visual/visual.controller.spec.ts libs/strategy/src/strategy-pipeline-homogeneity.guard.spec.ts`。

## 2. [Batch 1] P1-2：融合 `validateBarSeriesWithPolars` 与 `computeComprehensiveRiskPerformance` 冗余 Polars 往返

- [ ] 2.1 在 `libs/indicators/src/integrity/bar-series-integrity.ts` 改为单遍循环构造 `BigInt64Array`/`Float64Array` 5 列，将 4 次 `df.select().rows()` 融合为单次 `df.select(...)` 并严格保持 `insufficient_bars → contains_null_or_nan → timestamp_reversed → invalid_price → price_boundary_violation` 错误码优先级；新增 `libs/indicators/src/integrity/bar-series-integrity.spec.ts` 覆盖全部 5 类错误码与复合异常优先级并跑通 `pnpm exec jest --runInBand --watchman=false libs/indicators/src/integrity/bar-series-integrity.spec.ts`。
- [ ] 2.2 在 `libs/indicators/src/risk-performance/risk-performance.types.ts` 为 `ComprehensiveRiskPerformanceResult` 增加可选 `dailyReturns?: readonly number[]`，在 `libs/indicators/src/risk-performance/risk-performance.ts` 将 `computeComprehensiveRiskPerformance` 融合为 2 个 Polars 计划（1 个 NAV/收益/尾部风险/水下期计划 + 1 个闭环成交/滑点计划），并在 `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts` 复用 `metrics.dailyReturns` 消除重复 `computeDailyReturns`；在 `risk-performance.spec.ts` 与 `stress-testing-suite.orchestrator.spec.ts` 补齐 `< 1e-12` 零漂移及零重复调用断言，跑通 `pnpm exec jest --runInBand --watchman=false libs/indicators/src/risk-performance/risk-performance.spec.ts libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.spec.ts libs/indicators/src/indicators-boundary.guard.spec.ts`。

## 3. [Batch 1] P0-5：修复 QMT 实时 WS 多标的丢帧缺陷与 Tick 分配清理

- [ ] 3.1 在 `apps/mist/src/sources/constants.ts` 新增 `WS_MAX_PAYLOAD_BYTES = 1_048_576`、`WS_PER_MESSAGE_DEFLATE = false`、`REALTIME_DEBUG_NATIVE_KEYS_LIMIT = 20`；在 `apps/mist/src/sources/qmt/realtime/realtime.client.ts` 将 `handleSnapshot` 多标的循环内 3 处 `return;` 改为 `continue;`，接入 `QMT_WS_HEARTBEAT_INTERVAL_MS` 配置，在 QMT 与 TDX `realtime.client.ts` 统一使用 `new WebSocket(this.wsUrl, { maxPayload: WS_MAX_PAYLOAD_BYTES, perMessageDeflate: WS_PER_MESSAGE_DEFLATE })` 并以 `Logger.isLevelEnabled('debug')` 守护键排序拼接；补齐多标的帧单只异常不丢其余标的、自定义心跳与 WS 选项单测。
- [ ] 3.2 在 `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts` 与 `apps/mist/src/sources/tdx/realtime/native-snapshot.converter.ts` 移除对刚 `JSON.parse` 对象的多余 `structuredClone(input.native)`，同步更新 `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.spec.ts` 引用透传断言；跑通 `pnpm exec jest --runInBand --watchman=false apps/mist/src/sources/qmt/realtime/ apps/mist/src/sources/tdx/realtime/ apps/mist/src/realtime/`。

## 4. [Batch 1] P0-4：容器线程/内存治理与生产 Swagger 门禁（含 JSON 载荷上限）

- [ ] 4.1 更新 `Dockerfile`（Stage 2 默认 `ENV POLARS_MAX_THREADS=1 RAYON_NUM_THREADS=1 UV_THREADPOOL_SIZE=8 NODE_OPTIONS=--max-old-space-size=1536`）、`docker-compose.yml`（补齐 `mist`/`signal`/`notification` 在线 `=1` 配额与 `backtest` 离线 `profiles: ["offline"]` `POLARS_MAX_THREADS=4` 及 CPU/Memory/V8 堆配额）与 `.env.example`（补充线程治理与 `QMT_WS_HEARTBEAT_INTERVAL_MS=30000`）；同步扩展 `apps/mist/src/docker-runtime-config.spec.ts` 断言并跑通 `pnpm exec jest --runInBand --watchman=false apps/mist/src/docker-runtime-config.spec.ts`。
- [ ] 4.2 更新 `apps/mist/src/main.ts`：仅在 `process.env.NODE_ENV !== 'production'` 时初始化 Swagger `/api-docs`，并通过 `app.useBodyParser('json', { limit: EXPRESS_JSON_BODY_LIMIT })`（`'5mb'`）消除 30d 5m `push-bars` 触发 HTTP 413 风险；跑通 `pnpm exec jest --runInBand --watchman=false apps/mist/src/realtime-subscriptions/realtime-subscription.generated-openapi.spec.ts` 与 `pnpm run build`。

## 5. [Batch 1] 阶段检查点：局部门禁与微基准验真

- [ ] 5.1 执行 Batch 1 静态与契约门禁（`pnpm run typecheck && pnpm run lint:check && pnpm run check:magic && pnpm run ci:contracts`）及针对性微基准（2,000 根 `computeMacdSeries` / `ChanBspFactorPlugin` / `ChanVisualAdapter.convert`、1,500 根 `validateBarSeriesWithPolars`、1,500 日 `computeComprehensiveRiskPerformance`），记录对比数据确认无回退后进入 Batch 2。

---

## 6. [Batch 2] P1-1：消除 `mist-datasource` N+1 HTTP/SQL 循环、连接池/载荷防护与扩展表分批写入

- [ ] 6.1 在 `libs/utils/src/utils.service.ts` 保持 `import axios, { AxiosInstance } from 'axios';` 独占行不变（满足 `ci:contracts`），配置共享 `http.Agent({ keepAlive: true, maxSockets: 16, maxFreeSockets: 8, keepAliveMsecs: 1000 })`、`maxContentLength`/`maxBodyLength`（20 MB），并为幂等 `/v1/bars/query` 补齐最多 1 次 `ECONNRESET`/`EPIPE` 重试拦截器；更新 `libs/utils/src/utils.service.spec.ts` 覆盖连接池、载荷上限、1 次重试与非幂等路径不重试，跑通 `pnpm exec jest --runInBand --watchman=false libs/utils/src/utils.service.spec.ts && pnpm run ci:contracts`。
- [ ] 6.2 在 `apps/mist/src/sources/qmt/qmt-source.service.ts` 新增 `fetchPreCloseBatch`（50 标的/批、复用 `/v1/bars/query` `stock_list` 契约与单标的异常隔离）并收紧日内 `refreshHistoricalFrontRatio` 窗口（`1m` 为 30 天、其他日内周期为 180 天）；在 `apps/mist/src/sources/constants.ts` 抽出 `EXTENSION_SAVE_BATCH_SIZE = 500`，使 `tdx-source.service.ts` 与 `east-money-source.service.ts` 扩展表 upsert 按 500 行分批；更新 `qmt-source.service.spec.ts`、`tdx-source.service.spec.ts`、`east-money-source.service.spec.ts` 并跑通 `pnpm exec jest --runInBand --watchman=false apps/mist/src/sources/qmt/qmt-source.service.spec.ts apps/mist/src/sources/tdx/tdx-source.service.spec.ts apps/mist/src/sources/east-money/east-money-source.service.spec.ts`。
- [ ] 6.3 在 `apps/mist/src/inspection/pre-market-inspection.constants.ts` 与 `pre-market-inspection.service.ts` 重构 `runDividendCheck`（MySQL 批量查最新前收盘价 + `fetchPreCloseBatch` 50 标的/批 + 除权回补并发限流为 2 + 单标的失败隔离），在 `runInspection` 内将 TDX/QMT/Signal `/health` 探测去重为各 1 次，在 `postFeishuPost` 补齐 `AbortSignal.timeout(10_000)` 与非 2xx 分支 `res.body?.cancel()` 释放流；更新 `pre-market-inspection.service.spec.ts` 断言 `/health` 仅各调 1 次、批量查询与并发上限为 2，跑通 `pnpm exec jest --runInBand --watchman=false apps/mist/src/inspection/`。

## 7. [Batch 2] P1-3：整月交易日缓存、异步原子 Checkpoint、插件扫描缓存与告警通道隔离

- [ ] 7.1 在 `libs/timezone/src/timezone.service.ts` 将 SZSE 月度响应全月一次写入 24h TTL 缓存，并按 `yearMonth` 增加 `inFlightMonthQueries` 单飞去重；在 `libs/timezone/src/timezone.service.spec.ts` 补齐同月多日单次请求、并发同月单飞去重与 `clearTradingDayCache` 清空断言并跑通 `pnpm exec jest --runInBand --watchman=false libs/timezone/src/`。
- [ ] 7.2 在 `apps/mist/src/collector/helpers/sync-checkpoint.manager.ts` 改为异步 `fs.promises.writeFile` + 唯一临时后缀 `.tmp.${process.pid}.${nonce}` + 原子 `fs.promises.rename` + 串行写队列，暴露 `flush(): Promise<void>` 并实现 `OnModuleDestroy`；更新 `sync-checkpoint.manager.spec.ts`（覆盖并发写入保序、`flush()` 落盘与 `/tmp` 回退）并跑通 `pnpm exec jest --runInBand --watchman=false apps/mist/src/collector/`。
- [ ] 7.3 在 `libs/strategy/src/factor/external-plugin-loader.ts` 为 `resolveEntryFiles()` 增加进程级 `entryFilesCache`（在 `setCustomPaths` 与 `resetConfiguration` 时失效）；在 `external-plugin-loader.spec.ts` 补齐重复调用零重复 `readdirSync` 与配置重置失效断言并跑通 `pnpm exec jest --runInBand --watchman=false libs/strategy/src/factor/external-plugin-loader.spec.ts libs/strategy/src/factor/external-isolation.guard.spec.ts`。
- [ ] 7.4 在 `apps/notification/src/oo-alert/oo-alert-delivery.worker.ts` 将 `dispatch()` 改为 `Promise.allSettled` 实现通道隔离（单通道瞬态失败不阻断其余通道，全部 settle 后再抛错触发 BullMQ 重试）；在 `apps/notification/src/channels/{wechat,feishu,qq}.channel-adapter.ts` 的 `res.json()` 前校验 `res.ok` 并在非 2xx 时取消响应体返回 `transient_failure`；同步更新 `oo-alert-delivery.worker.spec.ts` 与 3 个 `*.channel-adapter.spec.ts`（补齐 mock `ok: true, status: 200` 及 HTTP 502 非 JSON 回归用例），跑通 `pnpm exec jest --runInBand --watchman=false apps/notification/src/`。

## 8. [Batch 2] 全仓最终门禁、三链路同构与回归验真

- [ ] 8.1 顺序执行全仓静态类型、代码风格、魔数门禁、跨仓契约、三链路同构与完整单测覆盖率门禁，确认全部 26 个 `*.guard.spec.ts` 零放宽全绿、`mist-alpha-private/` 零变更，并在具备本地对账环境时执行 `pnpm run test:parity`：
  ```bash
  pnpm run typecheck
  pnpm run lint:check
  pnpm run check:magic
  pnpm run ci:contracts
  pnpm exec jest --runInBand --watchman=false libs/strategy/src/strategy-pipeline-homogeneity.guard.spec.ts
  pnpm run test:ci
  pnpm run test:coverage
  ```
- [ ] 8.2 执行最终微基准复核与 `git diff --stat` 审计，确认无多余变更、无已退役评分词项、全部 OpenSpec 验收条目勾选闭环。

## Workflow follow-up

- Batch 1 与 Batch 2 全部通过验收并合入 `master` 后，运行 `/opsx:archive` 归档 `prod-cross-lang-hardening` 并核验主规格同步结果。
