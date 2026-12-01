# Change: Stage 0 Pre-Market Ex-Dividend Inspection & ETF Daily Parquet Import (P0-1)

## Why

Before launching multi-ETF backtesting and live portfolio trading under `v1.6-portfolio-engine.md` (P0-1), two canonical forward-ratio (`front_ratio`) gaps remain in the `mist` repository:

1. **Ex-dividend cliff on live QMT history (S0-07)**: MySQL `k` stores `front_ratio` adjusted prices from QMT, but on an ex-dividend morning the previously stored `source='qmt'` bars still reflect pre-dividend factors. Without a `09:00` pre-market check and full-history `front_ratio` refresh, the `09:30` open creates a false price cliff that triggers erroneous stop-loss exits.
2. **Unadjusted purchased ETF daily dataset (S0-08)**: The purchased `etf_daily.parquet` archive contains raw unadjusted OHLC prices, standalone `adj_factor`, Tushare volume/amount units (lots / thousand CNY), and four known missing trade dates (`2026-08-25`, `2026-08-27`, `2026-08-28`, `2026-09-14`). Without an auditable, idempotent conversion, safe `LOAD DATA` ingestion, and QMT overlap reconciliation pipeline, importing raw bars would corrupt prices by missing forward-ratio adjustment and distort 20-day turnover thresholds by 1,000x.

## What Changes

Execute P0-1主仓两项原子任务 **`S0-07`** 与 **`S0-08`**（前置 `S0-01 ~ S0-06` 已全部合入基线）：

- **S0-07（盘前 `09:00` 除权巡检与 QMT `front_ratio` 全量历史重刷）**:
  - 在 `libs/timezone` 新增 `CRON_PRE_MARKET_DIVIDEND_CHECK_0900 = '0 0 9 * * 1-5'`（Asia/Shanghai 交易日 `09:00`）。
  - 在 `apps/mist/src/sources/k-save.helper.ts` 与 `apps/mist/src/sources/qmt/qmt-source.service.ts` 补齐 500 行分批 upsert 保护，并新增 `QmtSource.fetchPreClose()` 与 `QmtSource.refreshHistoricalFrontRatio()`（`1m` 按 90 天分片、其余分钟线 `5m/15m/30m/60m` 按 365 天分片、日线及以上单窗拉取，强制传 `dividend_type: 'front_ratio'` 原地覆写，严禁对旧 `k` 行二次复权）。
  - 在 `HistoricalCollectorModule` 导出 `QmtSource`，由 `InspectionModule` 无环导入并注入 `PreMarketInspectionService` 与 `SecuritySourceConfig`。
  - 在 `PreMarketInspectionService` 新增 `runDividendCheck(now?)`（5 秒 QMT `/health` 熔断、ACTIVE 非指数 QMT 池扫描、`|preClose - mysqlPrevClose| / mysqlPrevClose > 0.005` 触发该标的全部已存 QMT 周期全历史重刷、单标的 `try/catch` 失败隔离、仅在降级/部分失败/发生重刷时推飞书通知），并在 `PreMarketInspectionController` 挂载 `09:00` `@Cron`（先判交易日）与 `POST /v1/inspection/dividend-check` 手动触发端点。
- **S0-08（`etf_daily.parquet` 等比前复权转换、安全 `LOAD DATA` 导入与 QMT 重叠日对账）**:
  - 在 `libs/market-data/src/vendor-import/etf-daily-import.ts` 实现零 IO、零 `nodejs-polars` 依赖的纯领域模块：严格校验 9 列契约、跳过 4 个已知缺失日、对其余日期执行 fail-closed 非空/拓扑/去重校验、按 `P_raw * (adj_factor / latest_adj_factor)` 算 4 位小数等比前复权、`vol * 100`（股）与 `amount * 1000`（元）单位换算、生成上海墙钟 `YYYY-MM-DD 00:00:00` 10 列 CSV 行、以及 `reconcileVendorAgainstQmt()` 重叠日价格/收益率/量额对账引擎。
  - 在 `tools/market-data-import/etf-daily-import.ts`（注册脚本 `pnpm data:etf-daily-import`）通过已安装 `nodejs-polars`（`pl.readParquet`）读取 Parquet、通过 `mysql2/promise`（配置 `timezone: '+08:00'`、`dateStrings: true` 且会话显式执行 `SET time_zone = '+08:00'`）实现 `import`（支持 `--dry-run`、`--offline`、`--register-missing-securities`、会话临时表 `stg_etf_daily_k` + 安全 `LOAD DATA [LOCAL] INFILE` + 单事务 `ON DUPLICATE KEY UPDATE` 幂等落库 `source='vendor_a'`）与 `reconcile`（近期重叠交易日与 `source='qmt'` 对账）两个子命令。

## Capabilities

### New Capabilities

（无新增顶层 capability，全部需求作为增量归入既有三份领域规范。）

### Modified Capabilities

- `pre-market-health-inspection`: 新增 `09:00` 交易日盘前除权巡检任务、5 秒 QMT 健康熔断、0.5% 偏差重刷、单标的失败隔离、按事件静默/告警飞书策略及手动触发端点。
- `k-line-persistence-integrity`: 新增 `saveBaseK` 与 `QmtSource.saveK` 500 行分批幂等 upsert 保护，以及 `QmtSource.fetchPreClose` / `refreshHistoricalFrontRatio` 无二次复权分片重刷契约。
- `vendor-market-data-import`: 新增外购 `etf_daily.parquet` 日线等比前复权转换、股/元换算、已知缺失日过滤、`DATETIME` 墙钟与会话 `+08:00` 对齐、缺失 ETF fail-closed / 显式建档、安全临时表 `LOAD DATA [LOCAL] INFILE` 导入及 QMT 重叠日对账规范。

## Non-goals

- 不修改冻结私有仓 `mist-alpha-private/` 内任何文件。
- 不新增 MySQL DDL 迁移文件（`k` 表已于 `030` 支持 `vendor_a`、已于 `040` 扩容为 `DECIMAL(20,4)`；`securities.type` 维持 `enum('STOCK','INDEX')` 不新增 `'ETF'` 枚举值）。
- 不修改现有 `09:05` 六维盘前体检 `PreMarketInspectionService.runInspection()` 的报告契约与行为。
- 不修改 `libs/indicators/src/indicators-boundary.guard.spec.ts` 白名单（留待 S0-10 放宽给面板层）。
- 不对已落库 `source='vendor_a'` 历史行做原地二次乘因子修改。

## Impact

- 涉及范围：`libs/timezone/`、`apps/mist/src/sources/`、`apps/mist/src/collector/`、`apps/mist/src/inspection/`、`libs/market-data/src/vendor-import/`、`tools/market-data-import/`、`package.json`。
- 零新增第三方 npm 依赖（直接复用仓库现有 `nodejs-polars@0.26.0` 与 `mysql2@^3.12.0`）。
- 既有 `09:05` 盘前体检、实时行情链路、回测及既有 `vendor-import` 5m CSV 工具零回归。
