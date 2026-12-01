# Design: Stage 0 Pre-Market Ex-Dividend Inspection & ETF Daily Parquet Import (P0-1)

> 本设计文档对应 `../_specs/v1.6-portfolio-engine.md` 第二章 P0-1 及附录 A.4（S0-07、S0-08）。全部路径、常量名、类型契约、时区规则、异常处理路径与守卫约束均唯一锁定，零歧义，直接作为实现唯一蓝图。动机背景见 [proposal.md](./proposal.md)，行为契约见 `specs/` 下三份增量规范。

---

## 1. 全局锁定决策与高危核查结论

### 1.1 高危核查 1：`k.timestamp` 物理类型、时区与存储格式 100% 对齐

经源码与 `mysql2` / `TypeORM` 运行时实测核验：

1. **MySQL 物理列定义**：`deploy/database/migrations/001_init_core_tables.sql:36` 定义 `` `timestamp` datetime NOT NULL ``，物理类型为无时区墙钟 `DATETIME`（非 `TIMESTAMP`），MySQL 服务端对 `DATETIME` 字面量与 `LOAD DATA` 文本不执行任何隐式时区偏移。
2. **TypeORM 连接时区配置**：全仓 4 个 NestJS 应用（`apps/mist/src/app.module.ts:125`、`apps/signal/src/signal-app.module.ts:56`、`apps/backtest/src/backtest-app.module.ts:52`、`apps/notification/src/notification-app.module.ts:46`）统一配置 `timezone: '+08:00'`，并由 `apps/mist/src/database-schema-safety.spec.ts:92-97` 刚性守门（`interprets MySQL DATETIME as the market wall clock`）。
3. **`QmtSource.saveK` 日线真实落库值实测**：
   - `QmtSource.parseQmtTimestamp('20260824')`（`apps/mist/src/sources/qmt/qmt-source.service.ts:377-381`）调用 `parseISO('2026-08-24T00:00:00+08:00')`，构造 UTC 瞬时 `2026-08-23T16:00:00.000Z` 的 `Date` 对象；
   - TypeORM `MysqlDriver.createConnectionOptions` 将 `timezone: '+08:00'` 透传给 `mysql2`；
   - `mysql2` 底层 `SqlString.dateToString(d, '+08:00')` 将其序列化为上海墙钟 **`'2026-08-24 00:00:00'`**（绝非 UTC `'2026-08-23 16:00:00'`）写入 `k.timestamp`；读取时再按 `+08:00` 还原为 `2026-08-24T00:00:00+08:00`。
4. **既有 `tools/market-data-import/vendor-import.ts` 对比与纠偏**：
   - 既有 `vendor-import.ts:146-154` 同样向 TSV 写入上海墙钟字面量 `YYYY-MM-DD HH:MM:SS`，但其调用 `Date.prototype.getFullYear()` 依赖运行宿主本地时区，在 UTC 容器中运行会发生偏移；
   - **S0-08 永久锁死规则**：
     - CSV 第 4 列 `timestamp` 由归一化后的纯文本交易日 `tradeDate` 直接拼接模板 `` `${row.tradeDate} 00:00:00` ``（例如 `'2026-08-24 00:00:00'`），彻底脱离 Node 进程本地时区，在任意宿主时区下产出逐字节一致的上海墙钟午夜字面量；
     - `tools/market-data-import/etf-daily-import.ts` 中 `import` 与 `reconcile` 全部 `mysql2/promise` 连接必须显式传入 `timezone: '+08:00'` 与 `dateStrings: true`，并在建连后的第一条语句显式执行 `SET time_zone = '+08:00'`，确保审计列 `created_at` / `updated_at`、`CURDATE()`、`NOW()` 与日期区间查询均固定于东八区；
     - `reconcile` 联查采用物理 `DATETIME` 精确等值连接 `v.security_id = q.security_id AND v.period = q.period AND v.timestamp = q.timestamp`（`v.source = 'vendor_a'`、`q.source = 'qmt'`、`v.period = 1440`），与 `QmtSource.saveK` 写入的 `YYYY-MM-DD 00:00:00` 100% 精确相等，零错位。
5. **S0-07 查询 MySQL 昨日日线对齐**：
   - `PreMarketInspectionService` 通过 TypeORM（`timezone: '+08:00'`）按 `Between(new Date(\`${prevDateStr}${BEIJING_DATE_SUFFIX.START_OF_DAY}\`), new Date(\`${prevDateStr}${BEIJING_DATE_SUFFIX.END_OF_DAY}\`))` 查询 `source = DataSource.QMT`、`period = Period.DAY` 的昨日收盘价，与既有 `checkHistoricalKLines`（`apps/mist/src/inspection/pre-market-inspection.service.ts:235-240`）完全同构。

### 1.2 高危核查 2：模块依赖图无环证明

完整追踪 `InspectionModule` 变更后的传递依赖图：

```mermaid
flowchart LR
  AppModule --> InspectionModule
  AppModule --> RealtimeSubscriptionModule["RealtimeSubscriptionModule (ScheduleModule.forRoot)"]
  InspectionModule --> TimezoneModule
  InspectionModule --> HistoricalCollectorModule
  HistoricalCollectorModule --> SourcesModule
  HistoricalCollectorModule --> UtilsModule
  HistoricalCollectorModule --> SecurityModule
  HistoricalCollectorModule --> TimezoneModule
```

- `HistoricalCollectorModule`、`SourcesModule`、`UtilsModule`、`SecurityModule`、`TimezoneModule` 均零引用 `InspectionModule`；
- 全仓仅 `AppModule`（`apps/mist/src/app.module.ts:145`）导入 `InspectionModule`；
- 在 `HistoricalCollectorModule` 的 `exports` 追加 `QmtSource` 并由 `InspectionModule` 直接导入 `HistoricalCollectorModule`，依赖图为严格有向无环图（DAG），无需 `forwardRef`。

### 1.3 全局 CI 与架构守卫硬约束

1. **`pnpm run check:magic`**（`tools/audit/scan-magic-literals.mjs:36,607`）：扫描 `apps/`、`libs/`、`tools/` 全部非 `.spec.ts` / 非 `.constants.ts` 的 TypeScript 源码；数字白名单仅有 `[-1, 0, 1, 2, 100]`。本变更引入的全部数值阈值、批次大小、分片天数、乘数、小数位数、列名、日期黑名单、SQL 片段、CLI 标志与环境变量键，**必须全部声明为顶层全大写 `const` 常量**（并集中在各模块顶部，保证新增硬编码数为 `0`）。
2. **`pnpm run typecheck`**：`tsconfig.json:101-105` 包含 `apps/**/*`、`libs/**/*`、`tools/**/*`，启用 `strictNullChecks`、`noImplicitAny`、`noUnusedLocals`、`noUnusedParameters`。
3. **`libs/indicators/src/indicators-boundary.guard.spec.ts:81-91,163-168`**：禁止 `apps/` 与 `libs/`（除 `libs/indicators/src/` 外）导入 `nodejs-polars`，不扫描 `tools/`；`package.json:173-176` 配置 `jest.roots = ["<rootDir>/apps/", "<rootDir>/libs/"]`。因此：
   - S0-08 纯转换/校验/对账算法置于 `libs/market-data/src/vendor-import/etf-daily-import.ts`（零 `nodejs-polars`、零 FS/DB IO），单测置于 `libs/market-data/src/vendor-import/etf-daily-import.spec.ts`（自动纳入 Jest 与覆盖率门禁）；
   - `pl.readParquet` 与 `mysql2/promise` 置于 `tools/market-data-import/etf-daily-import.ts`（位于 `tools/` 下，零触发 Polars 边界守卫，无需提前改动 S0-10 白名单）。
4. **私有仓与存量契约冻结**：严禁修改 `mist-alpha-private/`；严禁新增 DB 迁移；严禁修改 `09:05` `PreMarketInspectionService.runInspection()` 的六维报告结构。

---

## 2. S0-07 详细设计：盘前 `09:00` 除权巡检与 QMT `front_ratio` 全量历史重刷

### 2.1 `libs/timezone/src/cron-schedules.constants.ts`

在 L18 末尾追加常量：

```ts
/** 09:00 Asia/Shanghai on exchange trading days (Monday - Friday). Pre-market ex-dividend detection & front_ratio refresh. */
export const CRON_PRE_MARKET_DIVIDEND_CHECK_0900 = '0 0 9 * * 1-5';
```

同步更新 `libs/timezone/src/trading-session.util.spec.ts`（L12-17、L69-82）增加导入及正则与字面量 `'0 0 9 * * 1-5'` 断言。

### 2.2 `apps/mist/src/sources/k-save.helper.ts`

- 顶层常量：`export const K_SAVE_BATCH_SIZE = 500;`（单批最多 `500 × 10 = 5,000` 占位符，远低于 MySQL 65,535 参数上限）。
- 修改 `saveBaseK(manager, data, security, source, period)`（L52-108）：
  1. 若 `data.length === 0`，立即返回 `new Map<number, K>()`；
  2. 先对全量 `data` 执行 `assertFiniteRequiredPrices(data)` 与 `assertCanonicalQuantity` 校验（保持 fail-closed 原子性，任意单行非法时零数据库写入）；
  3. 按步长 `K_SAVE_BATCH_SIZE` 切片循环执行：
     - `manager.createQueryBuilder().insert().into(K).values(batchValues).orUpdate(K_UPSERT_COLUMNS, K_CONFLICT_COLUMNS).updateEntity(false).execute()`；
     - `manager.find(K, { where: { security: { id: security.id }, source, period, timestamp: In(batchTimestamps) } })`；
     - 将每批查回的 `K` 写入统一结果 `savedMap.set(k.timestamp.getTime(), k)`；
  4. `data.length <= 500` 时仅循环 1 次，与既有单测调用次数严格一致。

### 2.3 `apps/mist/src/sources/qmt/qmt-source.service.ts`

1. **顶层常量定义**：
   - 将 L35 `QMT_CANONICAL_DIVIDEND_TYPE = 'front_ratio'` 改为 `export const QMT_CANONICAL_DIVIDEND_TYPE = 'front_ratio';`；
   - 新增常量：
     ```ts
     const QMT_EXTENSION_SAVE_BATCH_SIZE = 500;
     const QMT_ONE_MIN_REFRESH_CHUNK_DAYS = 90;
     const QMT_INTRADAY_REFRESH_CHUNK_DAYS = 365;
     const QMT_DAY_DATE_PATTERN = 'yyyy-MM-dd';
     const MILLISECONDS_PER_DAY = 86_400_000;
     ```
2. **新增导出接口**：
   ```ts
   export interface QmtPreCloseQueryParams {
     readonly code: string;
     readonly formatCode: string;
     readonly previousTradingDay: Date;
     readonly targetDate: Date;
   }

   export interface QmtRefreshFrontRatioParams {
     readonly security: Security;
     readonly formatCode: string;
     readonly period: Period;
     readonly startDate: Date;
     readonly endDate: Date;
   }
   ```
3. **改造 `saveK(data, security, period)`（L133-182）**：
   - 在事务内先调分批版 `saveBaseK(...)`，再将 `extensionValues` 按 `QMT_EXTENSION_SAVE_BATCH_SIZE`（500）切片循环执行 `KExtensionQmt` upsert（冲突键 `['k_id']`）。
4. **新增 `fetchPreClose(params: QmtPreCloseQueryParams): Promise<number | null>`**：
   - 调用 `this.fetchK({ code: params.code, formatCode: params.formatCode, period: Period.DAY, startDate: params.previousTradingDay, endDate: params.targetDate })`（自动携带 `dividend_type: QMT_CANONICAL_DIVIDEND_TYPE` 与包含 `'preClose'`、`'close'` 的 `QMT_DEFAULT_FIELDS`）；
   - 将 `params.targetDate` 与 `params.previousTradingDay` 分别以 `formatInTimeZone(date, MARKET_TIME_ZONE, QMT_DAY_DATE_PATTERN)` 格式化为 `targetDateStr` 与 `prevDateStr`；
   - 确定性取值优先级：
     1. 查找北京日期等于 `targetDateStr` 的 Bar：若存在且 `bar.extensions?.preClose` 为有限正数（`Number.isFinite(v) && v > 0`），直接返回 `bar.extensions.preClose`；
     2. 否则查找北京日期等于 `prevDateStr` 的 Bar：若存在且 `bar.close` 为有限正数，返回 `bar.close`（QMT `front_ratio` 口径下按当日最新除权因子重算后的前交易日收盘价）；
     3. 否则返回 `null`。
5. **新增 `refreshHistoricalFrontRatio(params: QmtRefreshFrontRatioParams): Promise<number>`**：
   - 校验 `this.isSupportedPeriod(params.period)`，不支持时抛出 `HttpException(..., HttpStatus.BAD_REQUEST)`；
   - 校验 `params.startDate.getTime() <= params.endDate.getTime()`，空窗返回 `0`；
   - **唯一确定的时间分片策略**（防止单次请求超过 30 秒超时限制与 8 MiB 载荷限制）：
     - `params.period === Period.ONE_MIN`：按 **`QMT_ONE_MIN_REFRESH_CHUNK_DAYS = 90` 天** 顺序切分 `[startDate, endDate]`；
     - `params.period > Period.ONE_MIN && params.period < Period.DAY`（即 `5m / 15m / 30m / 60m`）：按 **`QMT_INTRADAY_REFRESH_CHUNK_DAYS = 365` 天** 顺序切分 `[startDate, endDate]`；
     - `params.period >= Period.DAY`（即 `1d / 1w / 1M` 等）：单窗 `[startDate, endDate]` 拉取；
   - 逐分片顺序执行 `const bars = await this.fetchK({ code: params.security.code, formatCode: params.formatCode, period: params.period, startDate: chunkStart, endDate: chunkEnd })`；
   - 若 `bars.length > 0`，立即执行 `await this.saveK(bars, params.security, params.period)`，按 `(security_id, 'qmt', period, timestamp)` 唯一索引原地覆写 `k` 及 `k_extensions_qmt`；
   - 累加并返回所有分片覆写总条数 `totalSavedBars`。全程严禁读取旧 `k` 表行乘复权因子，严禁二次复权。

### 2.4 `apps/mist/src/collector/historical-collector.module.ts` 与 `apps/mist/src/inspection/inspection.module.ts`

- `historical-collector.module.ts`（L92-101）：在 `exports` 追加 `QmtSource`。
- `inspection.module.ts`（L9-17）：
  - `imports` 变更为：`[TimezoneModule, HistoricalCollectorModule, TypeOrmModule.forFeature([K, Security, SecuritySourceConfig, RealtimeSubscriptionAssignment])]`。

### 2.5 `apps/mist/src/inspection/pre-market-inspection.constants.ts`

追加常量对象（零魔法数字/字符串）：

```ts
export const DIVIDEND_INSPECTION_CONFIG = Object.freeze({
  DEVIATION_THRESHOLD: 0.005,
  HEALTH_PROBE_PATH: '/health',
  PERCENT_MULTIPLIER: 100,
  PERCENT_DECIMALS: 2,
  PRICE_DECIMALS: 4,
} as const);

export const DIVIDEND_INSPECTION_STATUS = Object.freeze({
  PASSED: 'PASSED',
  PARTIAL_FAILED: 'PARTIAL_FAILED',
  DEGRADED_QMT_UNAVAILABLE: 'DEGRADED_QMT_UNAVAILABLE',
  SKIPPED_NO_PREVIOUS_TRADING_DAY: 'SKIPPED_NO_PREVIOUS_TRADING_DAY',
} as const);

export const DIVIDEND_FEISHU_TITLES = Object.freeze({
  DEGRADED: '⚠️ 09:00 盘前除权巡检降级 (QMT 不可用)',
  PARTIAL_FAILED: '🔴 09:00 盘前除权巡检部分失败 (需人工核查)',
  REFRESHED: '🔄 09:00 盘前除权巡检已自动重刷 front_ratio',
} as const);
```

### 2.6 `apps/mist/src/inspection/pre-market-inspection.service.ts`

1. **新增导出类型**：
   ```ts
   export type DividendInspectionStatus =
     (typeof DIVIDEND_INSPECTION_STATUS)[keyof typeof DIVIDEND_INSPECTION_STATUS];

   export interface DividendRefreshItem {
     readonly code: string;
     readonly formatCode: string;
     readonly mysqlPrevClose: number;
     readonly providerPreClose: number;
     readonly relativeDeviation: number;
     readonly refreshedPeriods: readonly Period[];
     readonly refreshedBars: number;
   }

   export interface DividendSkippedItem {
     readonly code: string;
     readonly reason: string;
   }

   export interface DividendFailureItem {
     readonly code: string;
     readonly formatCode: string;
     readonly error: string;
   }

   export interface DividendInspectionReport {
     readonly targetDate: string;
     readonly previousTradingDay: string | null;
     readonly status: DividendInspectionStatus;
     readonly checkedCount: number;
     readonly refreshed: readonly DividendRefreshItem[];
     readonly skipped: readonly DividendSkippedItem[];
     readonly failed: readonly DividendFailureItem[];
     readonly sentToFeishu: boolean;
   }
   ```
2. **构造函数更新（L56-65）**：末尾追加 2 项必需注入参数：
   - `@InjectRepository(SecuritySourceConfig) private readonly securitySourceConfigRepo: Repository<SecuritySourceConfig>`
   - `private readonly qmtSource: QmtSource`
3. **`runDividendCheck(now?: Date): Promise<DividendInspectionReport>` 完整确定流程**：
   ```mermaid
   flowchart TD
     Start["runDividendCheck(now)"] --> PrevDay["resolvePreviousTradingDay(checkTime)"]
     PrevDay -->|"null"| RetNoPrev["返回 SKIPPED_NO_PREVIOUS_TRADING_DAY (不发飞书)"]
     PrevDay -->|"有效 prevDay"| Probe["5s 探测 GET QMT_BASE_URL/health"]
     Probe -->|"HTTP非200 / 超时 / bridge.ready===false"| Degraded["status=DEGRADED_QMT_UNAVAILABLE → 推送飞书告警"]
     Probe -->|"健康就绪"| LoadPool["查 ACTIVE + 非INDEX + enabled QMT sourceConfigs"]
     LoadPool --> Loop["逐标的 try/catch 隔离循环"]
     Loop --> CheckCode{"formatCode 合法?"}
     CheckCode -->|"否"| Skip1["记入 skipped (invalid_format_code)"]
     CheckCode -->|"是"| LoadMysql["查 MySQL k (source='qmt', period=1440, prevDay) close"]
     LoadMysql -->|"缺失 / <=0"| Skip2["记入 skipped (missing_mysql_prev_close)"]
     LoadMysql -->|"有效 mysqlPrevClose"| FetchPre["调 qmtSource.fetchPreClose"]
     FetchPre -->|"null / <=0"| Skip3["记入 skipped (missing_provider_pre_close)"]
     FetchPre -->|"有效 providerPreClose"| Diff["relativeDeviation = |preClose - mysqlClose| / mysqlClose"]
     Diff -->|"<= 0.005"| Verified["计入 checkedCount (无需重刷)"]
     Diff -->|"> 0.005"| AggPeriods["聚合查 k 表该标的全部 source='qmt' 周期及 MIN(timestamp)"]
     AggPeriods --> Refresh["逐支持周期调 qmtSource.refreshHistoricalFrontRatio(minTs, endOfDay(prevDay))"]
     Refresh --> RecRefreshed["记入 refreshed 与 checkedCount"]
     Loop -->|"单标的抛异常"| CatchItem["记 logger.error 与 report.failed, 继续下一标的"]
     CatchItem --> Summary["汇总状态: failed>0 => PARTIAL_FAILED; 否则 PASSED"]
     Verified --> Summary
     RecRefreshed --> Summary
     Skip1 --> Summary
     Skip2 --> Summary
     Skip3 --> Summary
     Summary --> NotifyGate{"status===PARTIAL_FAILED / refreshed.length>0 ?"}
     NotifyGate -->|"是"| SendFeishu["复用 postFeishuPost 推送飞书通知"]
     NotifyGate -->|"否 (全池正常零重刷)"| SilentLog["仅打结构化 logger.log, 不发飞书"]
   ```
4. **飞书通知策略硬规则**：
   - 仅当满足以下三项条件之一时调用 `deliverDividendFeishuAlert(report)`（底层复用私有方法 `postFeishuPost`）：
     1. `report.status === DIVIDEND_INSPECTION_STATUS.DEGRADED_QMT_UNAVAILABLE`；
     2. `report.status === DIVIDEND_INSPECTION_STATUS.PARTIAL_FAILED`（即 `failed.length > 0`）；
     3. `report.refreshed.length > 0`；
   - 当全池无异常且 `refreshed.length === 0`（含 `SKIPPED_NO_PREVIOUS_TRADING_DAY` 与全池正常零重刷 `PASSED`）时，**严格静默仅记结构化日志，绝不发送飞书通知**，杜绝每日例行噪音。

### 2.7 `apps/mist/src/inspection/pre-market-inspection.controller.ts`

1. 新增 HTTP 运维手动触发入口（挂载在既有 `@Controller(['schedule', 'v1/inspection'])` 下，暴露 `/v1/inspection/dividend-check` 与 `/schedule/dividend-check`）：
   ```ts
   @Post('dividend-check')
   async triggerDividendCheck(): Promise<DividendInspectionReport> {
     const now = this.timezoneService.getCurrentBeijingTime();
     return this.preMarketInspectionService.runDividendCheck(now);
   }
   ```
2. 新增 `09:00` 定时任务入口：
   ```ts
   @Cron(CRON_PRE_MARKET_DIVIDEND_CHECK_0900, {
     name: 'schedule-pre-market-dividend-check-0900',
     timeZone: ASIA_SHANGHAI_TIMEZONE,
   })
   async handlePreMarketDividendCheck(): Promise<void> {
     const now = this.timezoneService.getCurrentBeijingTime();
     if (!(await this.timezoneService.isTradingDay(now))) {
       this.logger.debug(
         'Skipping pre-market dividend check: not an A-share trading day',
       );
       return;
     }

     try {
       const report = await this.preMarketInspectionService.runDividendCheck(now);
       this.logger.log(
         `[Schedule] event=pre_market_dividend_check_completed targetDate=${report.targetDate} ` +
           `status=${report.status} checked=${report.checkedCount} refreshed=${report.refreshed.length} ` +
           `skipped=${report.skipped.length} failed=${report.failed.length} sentToFeishu=${report.sentToFeishu}`,
       );
     } catch (error) {
       const message = toErrorMessage(error);
       this.logger.error(
         `[Schedule] event=pre_market_dividend_check_failed error="${message}"`,
       );
     }
   }
   ```

---

## 3. S0-08 详细设计：外购 `etf_daily.parquet` 转换、安全批量导入与 QMT 重叠日对账

### 3.1 纯算法层：`libs/market-data/src/vendor-import/etf-daily-import.ts`

本模块零 `nodejs-polars`、零文件系统、零网络、零数据库依赖，全部公共符号由 `libs/market-data/src/index.ts` 重新导出。

1. **顶层常量定义（全部大写，严格过 `check:magic`）**：
   ```ts
   export const ETF_DAILY_REQUIRED_COLUMNS = [
     'ts_code',
     'trade_date',
     'open',
     'high',
     'low',
     'close',
     'vol',
     'amount',
     'adj_factor',
   ] as const;

   export const ETF_DAILY_KNOWN_MISSING_DATES: ReadonlySet<string> = new Set([
     '2026-08-25',
     '2026-08-27',
     '2026-08-28',
     '2026-09-14',
   ]);

   export const ETF_VOLUME_LOT_TO_SHARE_MULTIPLIER = 100;
   export const ETF_AMOUNT_THOUSAND_YUAN_TO_YUAN_MULTIPLIER = 1_000;
   export const ETF_PRICE_DECIMALS = 4;
   export const ETF_QUANTITY_DECIMALS = 8;
   export const ETF_DAILY_SOURCE = DataSource.VENDOR_A;
   export const ETF_DAILY_PERIOD = Period.DAY;
   export const ETF_RECONCILE_DEFAULT_PRICE_TOLERANCE = 0.005;
   export const ETF_RECONCILE_DEFAULT_VOLUME_TOLERANCE = 0.02;
   export const ETF_RECONCILE_RATIO_DRIFT_FLOOR = 0.005;
   export const ETF_RECONCILE_RATIO_SPREAD_CAP = 0.002;
   ```
   内部辅助常量：`ETF_TS_CODE_PATTERN = /^(\d{6})\.(SH|SZ)$/`、`COMPACT_DATE_PATTERN = /^(\d{4})(\d{2})(\d{2})$/`、`ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/`、`MIN_TRADE_DATE_INT = 19_900_101`、`MAX_TRADE_DATE_INT = 29_991_231`、`DAILY_WALL_CLOCK_SUFFIX = ' 00:00:00'`、`PRICE_ROUND_FACTOR = 10_000`、`QUANTITY_ROUND_FACTOR = 100_000_000`、`TOP_MISMATCH_LIMIT = 20`。

2. **Parquet 9 个必需列精确契约**：
   - `ts_code`（带交易所后缀代码，如 `'510300.SH'`、`'520500.SH'`、`'159915.SZ'`）
   - `trade_date`（交易日，支持 `YYYYMMDD` 字符串/整数、`YYYY-MM-DD` 字符串、`Date` 对象）
   - `open`（原始未复权开盘价，CNY）
   - `high`（原始未复权最高价，CNY）
   - `low`（原始未复权最低价，CNY）
   - `close`（原始未复权收盘价，CNY）
   - `vol`（Tushare 成交量，单位：手）
   - `amount`（Tushare 成交额，单位：千元）
   - `adj_factor`（Tushare 复权因子，正浮点数）

3. **`normalizeEtfTradeDate(raw: unknown): string` 唯一确定转换规则**：
   - **分支 1（`raw instanceof Date`）**：
     - 若 `Number.isNaN(raw.getTime())`，抛出 `EtfDailyImportError`；
     - 严格使用 **UTC 日历分量**（`raw.getUTCFullYear()`、`raw.getUTCMonth() + 1`、`raw.getUTCDate()`，与 `nodejs-polars` 将 Parquet `Date` / `Datetime` 解码为 `YYYY-MM-DDT00:00:00.000Z` 完全匹配且脱离宿主时区）拼接为 `YYYY-MM-DD`。
   - **分支 2（`typeof raw === 'number'`）**：
     - 必须满足 `Number.isSafeInteger(raw) && raw >= MIN_TRADE_DATE_INT && raw <= MAX_TRADE_DATE_INT`，否则抛出 `EtfDailyImportError`；
     - 转为 8 位字符串，按 `YYYY`/`MM`/`DD` 拆解并通过 `validateCalendarDate(year, month, day)`（构造 `new Date(Date.UTC(year, month - 1, day))` 并回验 `getUTCFullYear() === year && getUTCMonth() + 1 === month && getUTCDate() === day`）杜绝 `20260230` 等非法日历日期，输出 `YYYY-MM-DD`。
   - **分支 3（`typeof raw === 'string'`）**：
     - 执行 `const trimmed = raw.trim()`；
     - 若匹配 `COMPACT_DATE_PATTERN`（`^\d{8}$`）：提取 `year/month/day` 经 `validateCalendarDate` 校验后输出 `YYYY-MM-DD`；
     - 若匹配 `ISO_DATE_PATTERN`（`^\d{4}-\d{2}-\d{2}$`）：提取 `year/month/day` 经 `validateCalendarDate` 校验后输出 `YYYY-MM-DD`；
     - 其他字符串一律抛出 `EtfDailyImportError`。
   - **分支 4（其他任意值：`null`、`undefined`、`boolean`、对象）**：直接抛出 `EtfDailyImportError`。

4. **`normalizeEtfTsCode(raw: unknown): { readonly tsCode: string; readonly canonicalCode: string }`**：
   - 要求 `typeof raw === 'string'`，执行 `const normalized = raw.trim().toUpperCase()`，严格匹配 `ETF_TS_CODE_PATTERN`（`/^(\d{6})\.(SH|SZ)$/`），否则抛出 `EtfDailyImportError`；
   - 返回 `{ tsCode: normalized, canonicalCode: match[1] }`（6 位纯代码对齐 `securities.code` 与 `003_security_code_identity.sql`）。

5. **`transformEtfDailyRows(rows: readonly EtfDailyRawRow[], securityIdByCode: ReadonlyMap<string, number>): EtfDailyTransformResult`**：
   - **步骤 1（逐行预检与已知缺失日跳过）**：
     - 对每行先解析 `normalizeEtfTsCode(row.ts_code)` 与 `normalizeEtfTradeDate(row.trade_date)`；
     - 若 `ETF_DAILY_KNOWN_MISSING_DATES.has(tradeDate)`：跳过该行并累加 `skippedKnownMissingByDate[tradeDate]`（即使该行 OHLC/`adj_factor` 为 `null` 也不报错）；
     - 若不在已知缺失日集合中，执行 fail-closed 严格校验：
       - `open`、`high`、`low`、`close`、`adj_factor` 均为有限正数（`typeof v === 'number' && Number.isFinite(v) && v > 0`）；
       - `vol`、`amount` 均为有限非负数（`typeof v === 'number' && Number.isFinite(v) && v >= 0`）；
       - 拓扑约束：`high >= Math.max(open, close)`、`low <= Math.min(open, close)`、`high >= low`；
       - 任意违反即刻抛出包含 `rowIndex`、`tsCode`、`tradeDate` 与违规字段列表的 `EtfDailyImportError`。
   - **步骤 2（按标的分组、排序与重复日检测）**：
     - 按 `canonicalCode` 分组，组内按 `tradeDate` 字典升序排序；
     - 检测到任意相邻两行 `tradeDate` 相等时立即抛出 `EtfDailyImportError`。
   - **步骤 3（缺失 `securities` 映射汇总）**：
     - 收集所有 `securityIdByCode.has(canonicalCode) === false` 的 `{ canonicalCode, tsCode }` 形成 `missingSecurities` 列表（排序去重）；
     - 仅当 `missingSecurities.length === 0` 时生成带真实 `securityId` 的输出行；当 `missingSecurities.length > 0` 时直接返回 `{ rows: [], missingSecurities, summary }` 交由调用方按规则中止（默认）先建档再重跑（显式 `--register-missing-securities`）仅做干跑验证（`--dry-run`）。
   - **步骤 4（逐标的等比前复权与股/元换算）**：
     - 取该标的排序后最后一行 `latestAdjFactor = group[group.length - 1].adjFactor`（已验证 `> 0`）；
     - 对组内每行计算 `ratio = row.adjFactor / latestAdjFactor`：
       - `adjOpen = roundToFixed4(row.open * ratio)`
       - `adjHigh = roundToFixed4(row.high * ratio)`
       - `adjLow = roundToFixed4(row.low * ratio)`
       - `adjClose = roundToFixed4(row.close * ratio)`
       - 断言复权后拓扑仍然满足 `adjHigh >= Math.max(adjOpen, adjClose) && adjLow <= Math.min(adjOpen, adjClose)`；
     - 单位换算：
       - `volume = formatUnsignedQuantity(row.vol * ETF_VOLUME_LOT_TO_SHARE_MULTIPLIER)`（乘 `100`，手 → 股）；
       - `amount = formatUnsignedQuantity(row.amount * ETF_AMOUNT_THOUSAND_YUAN_TO_YUAN_MULTIPLIER)`（乘 `1000`，千元 → 元）；
     - 输出 `EtfDailyNormalizedKRow`：`{ securityId, canonicalCode, tsCode, source: DataSource.VENDOR_A, period: Period.DAY, tradeDate, timestampText: \`${tradeDate}${DAILY_WALL_CLOCK_SUFFIX}\`, open, high, low, close, volume, amount }`。

6. **`formatEtfDailyCsvLine(row: EtfDailyNormalizedKRow): string`**：
   - 严格输出 10 列无表头逗号分隔行：
     ```ts
     [
       String(row.securityId),
       row.source,
       String(row.period),
       row.timestampText,
       row.open.toFixed(ETF_PRICE_DECIMALS),
       row.high.toFixed(ETF_PRICE_DECIMALS),
       row.low.toFixed(ETF_PRICE_DECIMALS),
       row.close.toFixed(ETF_PRICE_DECIMALS),
       row.volume,
       row.amount,
     ].join(',')
     ```

7. **`reconcileVendorAgainstQmt(vendorRows, qmtRows, options?)`**：
   - 输入按 `(canonicalCode, tradeDate)` 精确配对（仅统计双方同时存在的重叠日）；
   - 对每个配对日核验：
     1. 四价相对偏差：`max(|v.open - q.open|/q.open, |v.high - q.high|/q.high, |v.low - q.low|/q.low, |v.close - q.close|/q.close) <= priceTolerance`（默认 `0.005`）；
     2. 相邻重叠交易日收益率差：`|(v_t.close / v_{t-1}.close) - (q_t.close / q_{t-1}.close)| <= priceTolerance`（验证除权与非除权日零断崖）；
     3. 量额相对偏差：当 `q.volume > 0` 时 `|v.volume - q.volume| / q.volume <= volumeTolerance`（默认 `0.02`），当 `q.amount > 0` 时 `|v.amount - q.amount| / q.amount <= volumeTolerance`（立即抓出漏乘 `100` / `1000`）；
   - **除权基准日偏移诊断**：对每只标的统计所有重叠日 `ratio_i = v_i.close / q_i.close` 的极差 `max(ratio) - min(ratio)`；当 `|mean(ratio) - 1| > 0.005` 且极差 `<= 0.002` 时，标记 `constantRatioShiftDetected: true` 并附 `meanRatio`，明确提示 Parquet 截止日之后该标的发生了新除权；
   - 输出 `EtfReconcileReport`（含 `passed: boolean`、`securitiesChecked`、`overlapBarsChecked`、`maxPriceDiffRatio`、`maxReturnDiff`、`maxVolumeDiffRatio`、`maxAmountDiffRatio`、`ratioShiftHints`、`mismatches`）。

### 3.2 CLI 与 DB 执行层：`tools/market-data-import/etf-daily-import.ts`

注册脚本于 `package.json:48`：
```json
"data:etf-daily-import": "node -r ts-node/register -r tsconfig-paths/register tools/market-data-import/etf-daily-import.ts"
```

1. **环境变量凭据契约（零硬编码密码）**：
   - 复用 `tools/run-migrations.mjs:7-18` 的 5 个标准变量：`mysql_server_host`、`mysql_server_port`（默认 `3306`）、`mysql_server_username`、`mysql_server_password`、`mysql_server_database`；
   - 非 `--offline` 模式下缺少任一必填变量立即抛错退出；日志严禁打印密码；
   - 建连统一配置 `{ host, port, user, password, database, timezone: '+08:00', dateStrings: true }`，建连后立即执行 `await connection.query("SET time_zone = '+08:00'")`。
2. **Parquet 读取（`nodejs-polars`）**：
   - 调用 `pl.readParquet(inputPath)` 读入 DataFrame；
   - 校验 `ETF_DAILY_REQUIRED_COLUMNS` 全部 9 列均存在于 `df.columns`；
   - 通过 `df.getColumn(colName).toArray()` 一次性按列提取为 9 个定长数组并组装 `EtfDailyRawRow[]`（避免逐行 Polars 对象分配）。
3. **子命令 1：`import`**
   - CLI 参数：`--input <path>`（必填）、`--out-dir <dir>`（默认 `/tmp/mist-etf-daily-import`）、`--dry-run`（仅校验并写出 CSV + manifest，零 DB 写操作）、`--offline`（仅与 `--dry-run` 联用，跳过 MySQL 连接以连续虚拟 ID 校验文件）、`--register-missing-securities`（显式允许建档缺失 ETF）、`--etf-basic <path>`（可选，读取 `ts_code` + `csname`/`name` 补齐缺失 ETF 中文简称，缺省以 `ts_code` 填充 `securities.name`）、`--server-infile-path <path>`（当 MySQL `local_infile = OFF` 时指定已拷贝至 `secure_file_priv` 目录内的服务端路径）。
   - 执行步骤：
     1. 读 Parquet → 若非 `--offline` 连 MySQL 查 `SELECT id, code FROM securities`；
     2. 调 `transformEtfDailyRows`：
        - 若 `missingSecurities.length > 0`：
          - 未传 `--register-missing-securities` 时，打印全部缺失 ETF 清单并以退出码 `1` 中止；
          - 传了 `--register-missing-securities` 且带 `--dry-run` 时，将缺失清单写入 manifest，使用虚拟占位 ID 完成全量转换校验并写出 CSV 供人工复核，不执行任何 SQL 写入；
          - 传了 `--register-missing-securities` 且非 `--dry-run` 时，在事务内执行 `INSERT IGNORE INTO securities (code, name, type, status) VALUES (?, ?, 'STOCK', 1)`，回查 `id` 后执行 `INSERT IGNORE INTO security_source_configs (security_id, source, format_code, priority, enabled) VALUES (?, 'qmt', ?, 10, 1)`，再重查完整 `securityIdByCode` 并重新执行 `transformEtfDailyRows` 校验 `missingSecurities.length === 0`；
     3. 写出 `${outDir}/etf_daily_k_vendor_a.csv` 与 `${outDir}/etf_daily_manifest.json`；
     4. 若带 `--dry-run`，打印校验摘要并以退出码 `0` 退出；
     5. 正式导入执行：
        - 建会话级临时表 `CREATE TEMPORARY TABLE stg_etf_daily_k (...)`（列定义与 `k` 表 10 个目标列 100% 一致）；
        - 探测 `SELECT @@GLOBAL.local_infile AS localInfile, @@GLOBAL.secure_file_priv AS secureFilePriv`：
          - 若 `Number(localInfile) === 1`：以 `flags: ['+LOCAL_FILES']` 与单文件白名单 `infileStreamFactory`（校验 `reqPath === resolvedCsvPath`）执行 `LOAD DATA LOCAL INFILE ? INTO TABLE stg_etf_daily_k FIELDS TERMINATED BY ',' LINES TERMINATED BY '\n' (security_id, source, period, timestamp, open, high, low, close, volume, amount)`；
          - 若 `Number(localInfile) === 0` 且传入 `--server-infile-path`：校验路径位于 `secureFilePriv` 前缀内（当 `secureFilePriv` 非空串时），执行服务端 `LOAD DATA INFILE ? INTO TABLE stg_etf_daily_k ...`；
          - 若 `Number(localInfile) === 0` 且未传 `--server-infile-path`：立即以退出码 `1` 中止并打印将 `${resolvedCsvPath}` 拷入 `${secureFilePriv}` 后使用 `--server-infile-path` 重跑的精确指令；
        - 在单个事务内执行幂等合入：
          ```sql
          START TRANSACTION;
          INSERT INTO `k` (
            `security_id`, `source`, `period`, `timestamp`,
            `open`, `high`, `low`, `close`, `volume`, `amount`
          )
          SELECT
            `security_id`, `source`, `period`, `timestamp`,
            `open`, `high`, `low`, `close`, `volume`, `amount`
          FROM `stg_etf_daily_k`
          ON DUPLICATE KEY UPDATE
            `open` = VALUES(`open`),
            `high` = VALUES(`high`),
            `low` = VALUES(`low`),
            `close` = VALUES(`close`),
            `volume` = VALUES(`volume`),
            `amount` = VALUES(`amount`);
          COMMIT;
          ```
        - 执行 Postflight 审计 SQL：核对 `stg_etf_daily_k` 载入行数等于预期行数，且 `SELECT COUNT(*) FROM k WHERE source = 'vendor_a' AND period = 1440 AND (high < GREATEST(open, close) OR low > LEAST(open, close))` 严格等于 `0`。
4. **子命令 2：`reconcile`**
   - CLI 参数：`--from <YYYY-MM-DD>`（可选）、`--to <YYYY-MM-DD>`（可选）、`--lookback-days <N>`（默认 `60`，在未传 `--from` 时以 MySQL 内两源最大重叠日回溯 `N` 天）、`--price-tolerance <float>`（默认 `0.005`）、`--volume-tolerance <float>`（默认 `0.02`）、`--codes <csv>`（可选，按 6 位代码过滤）。
   - 执行步骤：连接 MySQL（`timezone: '+08:00'`、`dateStrings: true`、`SET time_zone = '+08:00'`），通过精确等值连接查询 `k v INNER JOIN k q ON v.security_id = q.security_id AND v.period = q.period AND v.timestamp = q.timestamp INNER JOIN securities s ON s.id = v.security_id`（过滤 `v.source = 'vendor_a'`、`q.source = 'qmt'`、`v.period = 1440` 与日期窗），调用 `reconcileVendorAgainstQmt`，打印汇总指标与异常明细，若 `!report.passed` 以退出码 `1` 退出。

---

## 4. 风险与缓解矩阵

| 风险点 | 缓解措施 |
| :--- | :--- |
| **`09:00` 巡检遇到非交易日** | Controller 入口先调 `timezoneService.isTradingDay(now)` 短路跳过，零外部调用、零飞书通知。 |
| **`09:00` 巡检遇到 QMT 离线 / Bridge 未就绪** | 遍历前先做 5 秒 `GET ${QMT_BASE_URL}/health` 探测；不可达时直接返回 `DEGRADED_QMT_UNAVAILABLE` 并推飞书告警，避免 150 只标的 × 30s 超时风暴阻塞 09:05 / 09:15 链路。 |
| **10 年分钟线全历史重刷触发 HTTP 超时与 SQL 参数上限** | `refreshHistoricalFrontRatio` 对 `1m` 按 90 天切分、对其余分钟线按 365 天切分；`saveBaseK` 与 `QmtSource.saveK` 按 500 行分批 upsert。 |
| **单标的异常中断全池巡检** | `runDividendCheck` 逐标的独立 `try / catch`，单只失败记录 `report.failed` 并继续处理全池剩余标的，汇总后触发飞书告警并支持 `POST /v1/inspection/dividend-check` 幂等补跑。 |
| **CSV 时间戳与 QMT 日线错位 8 小时** | 物理列 `k.timestamp` 为 `DATETIME`；CSV 强制按 `${tradeDate} 00:00:00` 输出上海墙钟字面量，且 `mysql2` 强制配置 `timezone: '+08:00'`、`dateStrings: true` 与会话 `SET time_zone = '+08:00'`，与 TypeORM 写入的 `QmtSource` 日线逐字符相等。 |
| **MySQL `local_infile=OFF` 与 `secure_file_priv` 限制** | 启动自动探测 `@@GLOBAL.local_infile` 与 `@@GLOBAL.secure_file_priv`，`LOCAL` 模式绑定单文件白名单 `infileStreamFactory` 杜绝任意文件读取，`OFF` 模式严格要求 `--server-infile-path` 位于允许目录内并输出明确拷贝指令。 |
| **重复导入触发主键冲突与半截脏数据** | 经会话临时表 `stg_etf_daily_k` 载入后单事务执行 `INSERT ... ON DUPLICATE KEY UPDATE`，失败自动回滚，重复运行严格幂等，且物理 `source='vendor_a'` 与 `source='qmt'` 完全隔离。 |
| **Parquet 截止日后发生新除权导致 `vendor_a` 与 `qmt` 比例平移** | S0-07 严禁原地二次乘因子修改 `vendor_a`；`reconcile` 子命令自动检测恒定比例偏移（`constantRatioShiftDetected`）并给出重导 / QMT 补齐提示。 |
