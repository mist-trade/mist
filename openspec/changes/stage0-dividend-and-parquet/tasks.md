# Tasks: Stage 0 Pre-Market Ex-Dividend Inspection & ETF Daily Parquet Import (P0-1)

> 所有命令均在 `/Users/moyui/sean/mist/mist` 目录下执行；严禁修改 `mist-alpha-private/`；严禁新增数据库迁移。

## 1. S0-07：盘前 09:00 除权巡检与 QMT `front_ratio` 全量历史重刷

- [ ] 1.1 在 `libs/timezone/src/cron-schedules.constants.ts` 新增导出常量 `CRON_PRE_MARKET_DIVIDEND_CHECK_0900 = '0 0 9 * * 1-5'`，并在 `libs/timezone/src/trading-session.util.spec.ts` 补齐正则与字面量断言，确保单测通过。
- [ ] 1.2 在 `apps/mist/src/sources/k-save.helper.ts` 新增 `K_SAVE_BATCH_SIZE = 500` 并将 `saveBaseK` 改造为全量前置校验 + 500 行分批 `insert().orUpdate(...)` 与 `find` 合并返回（空数组提前返回空 `Map`），在 `apps/mist/src/sources/k-save.helper.spec.ts` 新增 501 行分批与空数组用例并验证通过。
- [ ] 1.3 在 `apps/mist/src/sources/qmt/qmt-source.service.ts` 导出 `QMT_CANONICAL_DIVIDEND_TYPE`，为 `saveK` 的 `KExtensionQmt` upsert 增加 500 行分批，并新增 `fetchPreClose(params)`（优先取当日 `extensions.preClose`、次选前交易日 `front_ratio` `close`、否则 `null`）与 `refreshHistoricalFrontRatio(params)`（`Period.ONE_MIN` 按 90 天分片、其余分钟线按 365 天分片、日线及以上单窗拉取，强制传 `front_ratio` 原地覆写）；在 `apps/mist/src/sources/qmt/qmt-source.service.spec.ts` 补齐全部覆盖用例并验证通过。
- [ ] 1.4 在 `apps/mist/src/collector/historical-collector.module.ts` 的 `exports` 追加 `QmtSource`；在 `apps/mist/src/inspection/inspection.module.ts` 导入 `HistoricalCollectorModule` 并将 `SecuritySourceConfig` 加入 `TypeOrmModule.forFeature([...])`，确认模块装配无循环依赖。
- [ ] 1.5 在 `apps/mist/src/inspection/pre-market-inspection.constants.ts` 新增 `DIVIDEND_INSPECTION_CONFIG`（`DEVIATION_THRESHOLD: 0.005`）、`DIVIDEND_INSPECTION_STATUS` 与 `DIVIDEND_FEISHU_TITLES`；在 `apps/mist/src/inspection/pre-market-inspection.service.ts` 注入 `securitySourceConfigRepo` 与 `qmtSource` 并实现 `runDividendCheck(now?)`（5s QMT `/health` 熔断、ACTIVE 非指数 QMT 池扫描、`> 0.5%` 触发该标的全部已存 QMT 周期全历史重刷、单标的 `try/catch` 失败隔离、仅在 `DEGRADED_QMT_UNAVAILABLE`/`PARTIAL_FAILED`/`refreshed.length > 0` 时发送飞书通知、全池正常零重刷静默记日志），保持既有 `09:05` `runInspection` 行为不变。
- [ ] 1.6 在 `apps/mist/src/inspection/pre-market-inspection.controller.ts` 新增 `@Cron(CRON_PRE_MARKET_DIVIDEND_CHECK_0900, { name: 'schedule-pre-market-dividend-check-0900', timeZone: ASIA_SHANGHAI_TIMEZONE })` 处理器 `handlePreMarketDividendCheck()`（先判 `isTradingDay(now)`）与 `POST dividend-check` 手动触发接口 `triggerDividendCheck()`。
- [ ] 1.7 更新 `apps/mist/src/inspection/pre-market-inspection.service.spec.ts`、`apps/mist/src/inspection/pre-market-inspection.integration.spec.ts` 与 `apps/mist/src/inspection/pre-market-inspection.controller.spec.ts` 构造注入，并新增 S0-07 全场景测试（除权 >0.5% 触发多周期重刷且不二次复权、`<=0.5%` 不重刷、QMT 离线 5s 熔断降级、单标的失败隔离、全池正常静默不推飞书、触发重刷/失败推飞书、非交易日 09:00 跳过与手动触发）。
- [ ] 1.8 运行 S0-07 定向单元测试并确认全绿：
  ```bash
  pnpm test -- --runInBand --watchman=false \
    libs/timezone/src/trading-session.util.spec.ts \
    apps/mist/src/sources/k-save.helper.spec.ts \
    apps/mist/src/sources/qmt/qmt-source.service.spec.ts \
    apps/mist/src/inspection/pre-market-inspection.service.spec.ts \
    apps/mist/src/inspection/pre-market-inspection.controller.spec.ts \
    apps/mist/src/inspection/pre-market-inspection.integration.spec.ts
  ```

## 2. S0-08：外购 `etf_daily.parquet` 转换、安全批量导入与 QMT 重叠日对账

- [ ] 2.1 新建纯领域模块 `libs/market-data/src/vendor-import/etf-daily-import.ts` 并在 `libs/market-data/src/index.ts` 重新导出：定义 9 个必需列常量、4 个已知缺失日集合（`2026-08-25/27/28` 与 `2026-09-14`）、乘数/精度/容差顶层常量，实现 `normalizeEtfTradeDate`（`YYYYMMDD` string/number、`YYYY-MM-DD`、`Date` UTC 分量）、`normalizeEtfTsCode`、`transformEtfDailyRows`（跳过已知缺失日、fail-closed 非空/拓扑/去重校验、`P_raw * (adj_factor / latest_adj_factor)` 4 位小数等比前复权、`vol * 100` 与 `amount * 1000` 单位换算、生成上海墙钟 `YYYY-MM-DD 00:00:00`）、`formatEtfDailyCsvLine` 与 `reconcileVendorAgainstQmt`。
- [ ] 2.2 新建单元测试 `libs/market-data/src/vendor-import/etf-daily-import.spec.ts`，覆盖全部日期输入类型、4 个已知缺失日跳过、未知缺失/非正价格/非法拓扑/重复日期 fail-closed 报错、含除权因子的等比前复权与 4 位小数（含 `0.5xxx` 与 `520xxx.SH`）、股/元换算、墙钟 CSV 输出及 `reconcileVendorAgainstQmt` 零断崖/价格断崖/量纲错位/恒定比例平移检测。
- [ ] 2.3 新建 CLI 工具 `tools/market-data-import/etf-daily-import.ts` 并在 `package.json` 注册 `"data:etf-daily-import"`：使用 `nodejs-polars` `readParquet` 读取 9 列 Parquet、使用 `mysql2/promise`（强制 `timezone: '+08:00'`、`dateStrings: true`、`SET time_zone = '+08:00'`，凭据仅读 `mysql_server_*` 环境变量零硬编码），实现 `import`（支持 `--dry-run`、`--offline`、`--register-missing-securities`、`--etf-basic`、`--server-infile-path`、会话临时表 `stg_etf_daily_k` + 自适应安全 `LOAD DATA [LOCAL] INFILE` + 单事务 `ON DUPLICATE KEY UPDATE` + Postflight 拓扑审计）与 `reconcile`（近期重叠日与 QMT `front_ratio` 精确 `DATETIME` 联查对账）子命令。
- [ ] 2.4 在 `tools/market-data-import/README.md` 末尾补充 `data:etf-daily-import` 的 `import --dry-run`、`import`、`reconcile` 与 `local_infile=OFF` / `secure_file_priv` 运维指南。
- [ ] 2.5 运行 S0-08 定向单元测试与边界守卫并确认全绿：
  ```bash
  pnpm test -- --runInBand --watchman=false \
    libs/market-data/src/vendor-import/etf-daily-import.spec.ts \
    libs/market-data/src/source-mapping.guard.spec.ts \
    libs/indicators/src/indicators-boundary.guard.spec.ts \
    apps/mist/src/database-schema-safety.spec.ts
  ```

## 3. 全量收口门禁（S0-07 与 S0-08 全部完成后执行）

- [ ] 3.1 执行全仓静态校验、魔法值门禁、类型检查、完整单测与跨仓契约门禁，全部零报错通过：
  ```bash
  pnpm run check:magic
  pnpm run lint:check
  pnpm run typecheck
  pnpm run test:ci
  pnpm run ci:contracts
  ```

## Workflow follow-up

- 使用真实 `etf_daily.parquet` 在目标环境执行 `pnpm data:etf-daily-import -- import --dry-run`、`import` 与 `reconcile` 完成生产库实测对账。
- 代码评审与全量门禁通过后归档 OpenSpec 变更 `stage0-dividend-and-parquet`。
