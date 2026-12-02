# Design: Stage 0 Suspension Propagation, Backtest Capacity Scaling & Vectorized Panel Data Layer (P0-2 & P0-3)

> 本设计文档对应 `../_specs/v1.6-portfolio-engine.md` 第二章 P0-2 / P0-3、§4.1 及附录 A.4（`S0-09`、`S0-10`、`S0-11`）。全部文件路径、常量命名、类型签名、裸 SQL 模板、Polars 列式物化策略、守卫白名单与性能门禁均唯一锁定，零歧义，直接作为实施阶段唯一蓝图。动机背景见 [proposal.md](./proposal.md)，行为契约见 `specs/` 下五份规范增量。

---

## 1. 全局锁定决策与高危核查结论

### 1.1 高危核查 1：`K` ↔ `KExtensionQmt` TypeORM 双向关系修复

经 TypeORM 元数据与 SQL 生成实测核验：

1. `libs/shared-data/src/entities/k-extension-qmt.entity.ts:17-48` 对应物理表 `k_extensions_qmt`，外键列 `k_id` 建有唯一索引 `uq_k_extensions_qmt_k_id`，停牌列 `suspend_flag` 为 `int NULL`（非 `boolean`）。
2. 当前 `libs/shared-data/src/entities/k.entity.ts:114-115` 声明 `@OneToOne(() => KExtensionQmt, { eager: false })` 且 `k-extension-qmt.entity.ts:25` 声明 `@OneToOne(() => K, { onDelete: 'CASCADE' })`，双方均缺少反向侧 lambda，导致 TypeORM 解析 `K.kExtensionQmt` 时得到 `isOwning: false, inverseRelation: null`，执行 `createQueryBuilder('k').leftJoinAndSelect('k.kExtensionQmt', 'kExtQmt')` 直接抛出 `TypeError: Cannot read properties of undefined (reading 'joinColumns')`。
3. **唯一锁定解法**：
   - 在 `k.entity.ts:114-115` 补齐反向回调 `@OneToOne(() => KExtensionQmt, (ext) => ext.k, { eager: false })` 与属性声明 `kExtensionQmt?: KExtensionQmt | null;`；
   - 在 `k-extension-qmt.entity.ts:25` 补齐反向回调 `@OneToOne(() => K, (k) => k.kExtensionQmt, { onDelete: 'CASCADE' })`；
   - 在全部 TypeORM `QueryBuilder` 历史读取点补选 `'k.id'` 并追加 `.leftJoin('k.kExtensionQmt', 'kExtQmt').addSelect(['kExtQmt.id', 'kExtQmt.suspendFlag'])`；在 `BacktestMarketDataAdapter.loadReplayWindow` 补传 `relations: { kExtensionQmt: true }`。

### 1.2 高危核查 2：`libs/market-data/src/panel/` 子路径落位与依赖隔离

1. 封版私有仓 `mist-alpha-private/build.mjs:30-42` 将 `@app/market-data` 别名硬指向 `../mist/libs/market-data/src/index.ts`，且 `external` 仅含 `['nodejs-polars']`（私有仓未安装 `mysql2`）。
2. `libs/strategy/src/strategy-boundary.guard.spec.ts:32-39` 使用 `Set.has(source)` 字面量精确匹配，放行 `'@app/market-data'` 与 `'@app/market-data/*'` 而不放行 `'@app/market-data/panel'`。
3. **唯一锁定落位**：
   - 全部面板数据层代码唯一落位于 `libs/market-data/src/panel/`，入口桶为 `libs/market-data/src/panel/index.ts`；
   - 仅在 `tsconfig.json` 注册 `"@app/market-data/panel": ["libs/market-data/src/panel/index.ts"]`、在 `package.json` 的 `jest.moduleNameMapper` 注册 `"^@app/market-data/panel$": "<rootDir>/libs/market-data/src/panel/index.ts"`（均置于通配符映射之前，对齐 `@app/transport/http` 既定写法）；
   - `nest-cli.json` 保持零修改；`libs/market-data/src/index.ts` 严禁导入与重导 `./panel`、`mysql2`、`nodejs-polars`、`node:fs`，并由新增守卫 `panel-boundary.guard.spec.ts` 刚性锁死。

### 1.3 高危核查 3：`PanelFrame.dataFrame` 的 `securityCode` 物化策略（实测唯一锁定）

在 `nodejs-polars@0.26.0` 上针对 150 只 ETF × 2,400 个交易日（`360,000` 行、`19` 列，含 50 个赛道分组、全套时序特征、截面 Rank 及同赛道去重 `TradableMask`）实测三种方案：

| 方案 | 建表耗时 | 计算耗时 | 总耗时 | 结论 |
| :--- | :---: | :---: | :---: | :--- |
| 方案 A：仅 `secIdx` 列 + 外部字典 | `21.7–26.5 ms` | `299.1–302.3 ms` | `320.7–328.8 ms` | `dataFrame` 缺 `securityCode` 列，缓存不自描述 |
| **方案 B（锁定）**：直接写入 `securityCode` (`Utf8`) 列 + 内部临时 `_secIdx` (`Int32`) 窗口键并在返回前 `.drop` | `88.3–96.4 ms` | `224.5–317.7 ms` | **`321.0–408.2 ms`**（Parquet 回读 `7.5 ms`） | **直接符合 v1.6 §4.1 统一长表列契约，稳定低于 500 ms，Parquet 缓存 100% 自描述** |
| 方案 C：`secIdx` + 150 行 Rust `left join` 拼接 `securityCode` | `23.7–28.2 ms` | `334.6–383.8 ms` | `362.8–407.5 ms` | 比方案 B 更慢且增加查询计划复杂度 |

**唯一锁定结论**：采用 **方案 B**。`PanelFrame.dataFrame` 永久保留 `securityCode`（`Utf8`）列，完整对齐 v1.6 §4.1 长表模型 `[timestampMs, securityCode, open, high, low, close, volume, amount, adjFactor, isSuspended, ...computedFeatures, tradableMask]`；全部时序窗口算子在 `LazyDataFrame` 内统一按内部临时 `Int32` 列 `_secIdx` 执行 `.over('_secIdx')`，并于 `.collectSync()` 前经 `.drop(...)` 清除全部 `_` 前缀内部列；`PanelFrame.toColumns()` 直接基于 `dataFrame.getColumn(...)` 提供列数组只读视图。

### 1.4 高危核查 4：全局 CI 与架构守卫硬约束

1. **`pnpm run check:magic`**（`tools/audit/scan-magic-literals.mjs`）：数字白名单仅 `[-1, 0, 1, 2, 100]`，自动豁免 `*.constants.ts`、`*.spec.ts`、`validation.schema.ts`、`*.entity.ts` 与顶层全大写 `const` 声明。本变更全部 SQL 模板、列名、数值阈值、分片大小、缓存路径、位打包常量与环境变量键必须收口至 `libs/market-data/src/panel/panel.constants.ts` 及各文件顶层全大写常量，保证新增硬编码数为 `0`。
2. **`pnpm run typecheck`**：严格通过 `strictNullChecks`、`noImplicitAny`、`noUnusedLocals`、`noUnusedParameters`。
3. **`libs/decimal/src/decimal-boundary.guard.spec.ts:104`**：要求 `strategy-series-imputer.ts` 持续经 `@app/decimal` 的 `Decimal8.parseCanonical` 校验量额，严禁手写 `BigInt(` 与正则解析。
4. **私有仓与数据库迁移冻结**：零修改 `mist-alpha-private/`；零新增 SQL 迁移；零新增 npm 依赖。

---

## 2. S0-09 详细设计：`StrategyBar.isSuspended` 全链路透传与 `StrategySeriesImputer` 停牌旁路

### 2.1 `libs/shared-data/src/entities/k.entity.ts` 与 `k-extension-qmt.entity.ts`

- `k.entity.ts:114-115`：
  ```ts
  @OneToOne(() => KExtensionQmt, (ext) => ext.k, { eager: false })
  kExtensionQmt?: KExtensionQmt | null;
  ```
- `k-extension-qmt.entity.ts:24-27`：
  ```ts
  @Index({ unique: true })
  @OneToOne(() => K, (k) => k.kExtensionQmt, { onDelete: 'CASCADE' })
  @JoinColumn({ name: 'k_id' })
  k!: K;
  ```

### 2.2 `libs/market-data/src/strategy-bar.ts`、`k-strategy-bar-mapper.ts`、`market-data-pipeline.ts`、`index.ts`

1. `strategy-bar.ts:23-36`：在 `StrategyBar` 接口末尾新增：
   ```ts
   readonly isSuspended?: boolean;
   ```
2. `k-strategy-bar-mapper.ts`：
   - 新增导出纯函数 `resolveSuspendFlag(flag: number | string | null | undefined): boolean | undefined`：
     - `flag === null || flag === undefined` → 返回 `undefined`；
     - `const numeric = typeof flag === 'number' ? flag : Number(String(flag).trim());`
     - 若 `!Number.isFinite(numeric)`（含空串转为非数字检查：字符串时先断言 `trimmed.length > 0`），直接抛出 `new TypeError('historical strategy K suspendFlag must be a finite number')`（fail-closed）；
     - `numeric === 0` → 返回 `false`；`numeric !== 0` → 返回 `true`。
   - `CanonicalStrategyBarInput` 与 `MapKToStrategyBarOptions` 均新增 `readonly isSuspended?: boolean;`。
   - `createCanonicalStrategyBar(input)` 返回对象中仅在 `input.isSuspended !== undefined` 时通过条件展开写入 `...(input.isSuspended !== undefined ? { isSuspended: input.isSuspended } : {})`，确保未携带停牌信息时不新增 `isSuspended` 键，100% 兼容 `signal-strategy-market-data.adapter.spec.ts:41-56` 的严格 `toEqual` 断言。
   - `mapKToStrategyBar(k, options)` 提取 `explicitIsSuspended = typeof options === 'object' && options !== null ? options.isSuspended : undefined`，计算 `const isSuspended = explicitIsSuspended ?? resolveSuspendFlag(k.kExtensionQmt?.suspendFlag)` 并透传给 `createCanonicalStrategyBar`。
3. `market-data-pipeline.ts:44-120`：`mapKToStrategyBarInternal(k)` 调用 `resolveSuspendFlag(k.kExtensionQmt?.suspendFlag)`，并以同一条件展开 `...(isSuspended !== undefined ? { isSuspended } : {})` 透传至冻结的 `StrategyBar`。
4. `libs/market-data/src/index.ts:69-77`：追加导出 `resolveSuspendFlag`。

### 2.3 三处 TypeORM 历史 K 线读取适配器补齐 `LEFT JOIN k_extensions_qmt`

1. `apps/backtest/src/backtest-market-data.adapter.ts`：
   - 顶层常量补齐：`REPLAY_BAR_COLUMNS` 头部加入 `'k.id'`；新增 `REPLAY_QMT_EXT_RELATION = 'k.kExtensionQmt'`、`REPLAY_QMT_EXT_ALIAS = 'kExtQmt'`、`REPLAY_QMT_EXT_COLUMNS = ['kExtQmt.id', 'kExtQmt.suspendFlag'] as const`；
   - `loadReplayWindow`（L89-98）：`this.repository.find({...})` 新增 `relations: { kExtensionQmt: true }`；
   - `readReplayPage`（L127-154）与 `readSegment`（L164-198）：链式追加 `.leftJoin(REPLAY_QMT_EXT_RELATION, REPLAY_QMT_EXT_ALIAS).addSelect([...REPLAY_QMT_EXT_COLUMNS])`。
2. `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:122-156`：`readCanonicalSegment` 使用顶层常量 `CANONICAL_K_COLUMNS`（含 `'k.id'`）、`CANONICAL_QMT_EXT_RELATION = 'k.kExtensionQmt'`、`CANONICAL_QMT_EXT_ALIAS = 'kExtQmt'`、`CANONICAL_QMT_EXT_COLUMNS = ['kExtQmt.id', 'kExtQmt.suspendFlag'] as const`，追加同一 `leftJoin` 与 `addSelect`。
3. `apps/mist/src/indicator/indicator.service.ts:173-215`：`readCanonicalSegment` 同上补入 `'k.id'` 并追加同一 `leftJoin` 与 `addSelect`。

### 2.4 `libs/market-data/src/projection/strategy-series-imputer.ts` 停牌掩码旁路逻辑

新增内部纯函数（复用 `Decimal8.parseCanonical`，满足 `decimal-boundary.guard.spec.ts`）：

```ts
function projectSuspendedQuantity(
  raw: string | null,
): ProjectedStrategyQuantity {
  if (raw === null) {
    return Object.freeze({ raw: null, effective: null, resolution: 'unavailable' });
  }
  Decimal8.parseCanonical(raw);
  return Object.freeze({ raw, effective: raw, resolution: 'observed' });
}
```

四处调用点唯一确定行为：
1. `imputeDay`（L197-240）：对 `bar.isSuspended === true` 的索引强制置 `volumeAnchors[offset] = false`、`amountAnchors[offset] = false`（停牌 Bar 永不作为同日正常 Bar 的补齐锚点），并向 `imputeQuantity` 传入 `bar.isSuspended === true`。
2. `imputeQuantity`（L290-318）：函数首行执行 `if (isSuspended) return projectSuspendedQuantity(raw);`，彻底旁路 `backfilled` 与 `forwardFilled`。
3. `StrategySeriesImputer.hydrate`（L112-127）：逆序扫描末日量额锚点时仅处理 `!projected.rawBar.isSuspended` 的 Bar，防止停牌 Bar 的 `'0'` 污染 `this.lastVolume` / `this.lastAmount`。
4. `StrategySeriesImputer.append`（L130-167）与 `projectQuantityAppend`（L344-359）：计算 `const isSuspended = bar.isSuspended === true`，传给 `projectQuantityAppend(raw, lastAnchor, isSuspended)`（首行 `if (isSuspended) return projectSuspendedQuantity(raw);`）；仅在 `!isSuspended` 时才以非空 `effective` 更新 `this.lastVolume` / `this.lastAmount`。

---

## 3. S0-10 详细设计：`nodejs-polars` 精准白名单与 `BACKTEST_MAX_BARS_PER_RUN` 分模式放开

### 3.1 `libs/indicators/src/indicators-boundary.guard.spec.ts`

1. 在顶部（L5-9）定义显式双根目录白名单：
   ```ts
   const panelDataRoot = join(repositoryRoot, 'libs', 'market-data', 'src', 'panel');
   const polarsAllowedRoots = [libraryRoot, panelDataRoot] as const;
   ```
2. 定义精确判定函数：
   ```ts
   function isAllowedPolarsFile(file: string): boolean {
     return polarsAllowedRoots.some((root) => file.startsWith(`${root}${sep}`));
   }

   function isPolarsImport(source: string): boolean {
     return source === 'nodejs-polars' || source.startsWith('nodejs-polars/');
   }
   ```
3. 将 L81-91 守卫用例更新为 `confines the nodejs-polars dependency to indicators and the panel data layer`：过滤 `!isAllowedPolarsFile(file)` 与 `isPolarsImport(source)` 断言 `violations === []`，并追加自检断言确认 `polarsAllowedRoots` 严格仅含 `libs/indicators/src` 与 `libs/market-data/src/panel`（排除 `apps/` 与 `libs/strategy/`）。

### 3.2 `libs/config/src/validation.schema.ts`

新增导出常量与类型（经 `libs/config/src/index.ts` 自动重导）：

```ts
export const BACKTEST_EXECUTION_MODES = Object.freeze({
  STANDARD: 'standard',
  PORTFOLIO: 'portfolio',
  UNLIMITED: 'unlimited',
} as const);

export type BacktestExecutionMode =
  (typeof BACKTEST_EXECUTION_MODES)[keyof typeof BACKTEST_EXECUTION_MODES];

export const BACKTEST_BAR_LIMITS = Object.freeze({
  MIN: 10_000,
  STANDARD_DEFAULT: 10_000_000,
  STANDARD_MAX: 50_000_000,
  PORTFOLIO_DEFAULT: 50_000_000,
  PORTFOLIO_MAX: 200_000_000,
  UNLIMITED_SENTINEL: 0,
} as const);
```

在 `backtestEnvSchema`（L311-335）中精确声明：
- `BACKTEST_EXECUTION_MODE`: `Joi.string().valid(BACKTEST_EXECUTION_MODES.STANDARD, BACKTEST_EXECUTION_MODES.PORTFOLIO, BACKTEST_EXECUTION_MODES.UNLIMITED).default(BACKTEST_EXECUTION_MODES.STANDARD)`；
- `BACKTEST_MAX_BARS_PER_RUN`: `Joi.when('BACKTEST_EXECUTION_MODE', { switch: [...] })`：
  - `is: 'portfolio'` → `Joi.number().integer().min(10_000).max(200_000_000).default(50_000_000)`；
  - `is: 'unlimited'` → `Joi.alternatives().try(Joi.number().valid(0), Joi.number().integer().min(10_000).max(200_000_000)).default(0)`；
  - `otherwise`（`standard`）→ `Joi.number().integer().min(10_000).max(50_000_000).default(10_000_000)`；
- `.custom(...)` 追加生产安全门禁：当 `value.NODE_ENV === 'production' && value.BACKTEST_EXECUTION_MODE === BACKTEST_EXECUTION_MODES.UNLIMITED` 时返回校验错误 `'BACKTEST_EXECUTION_MODE=unlimited is forbidden when NODE_ENV=production'`。

### 3.3 `apps/backtest/src/backtest-run.executor.ts`

1. 顶部新增全大写常量：`ENV_BACKTEST_RUN_TIMEOUT_MS = 'BACKTEST_RUN_TIMEOUT_MS'`、`ENV_BACKTEST_MAX_BARS_PER_RUN = 'BACKTEST_MAX_BARS_PER_RUN'`、`ENV_BACKTEST_EXECUTION_MODE = 'BACKTEST_EXECUTION_MODE'`、`DEFAULT_BACKTEST_RUN_TIMEOUT_MS = 1_800_000`。
2. 新增导出纯函数：
   ```ts
   export function resolveBacktestMaxBarsPerRun(
     mode: BacktestExecutionMode | undefined,
     configuredMaxBars: number | undefined,
   ): number {
     if (configuredMaxBars !== undefined) {
       if (
         mode === BACKTEST_EXECUTION_MODES.UNLIMITED &&
         configuredMaxBars === BACKTEST_BAR_LIMITS.UNLIMITED_SENTINEL
       ) {
         return Number.POSITIVE_INFINITY;
       }
       return configuredMaxBars;
     }
     if (mode === BACKTEST_EXECUTION_MODES.UNLIMITED) {
       return Number.POSITIVE_INFINITY;
     }
     if (mode === BACKTEST_EXECUTION_MODES.PORTFOLIO) {
       return BACKTEST_BAR_LIMITS.PORTFOLIO_DEFAULT;
     }
     return BACKTEST_BAR_LIMITS.STANDARD_DEFAULT;
   }
   ```
3. `ReplayBudget.consume()`（L95-103）：将条数熔断改为 `if (Number.isFinite(this.maxBars) && this.consumed > this.maxBars) { throw new BacktestRunFailure('BACKTEST_BAR_LIMIT_EXCEEDED'); }`，超时熔断 `Date.now() >= this.deadlineAt` 保持对所有模式恒定生效。
4. `replay()`（L250-254）：从 `this.config` 读取 `ENV_BACKTEST_EXECUTION_MODE` 与 `ENV_BACKTEST_MAX_BARS_PER_RUN`，经 `resolveBacktestMaxBarsPerRun` 注入 `new ReplayBudget(maxBars, Date.now() + timeoutMs)`。

---

## 4. S0-11 详细设计：面板数据适配层（`libs/market-data/src/panel/` → `@app/market-data/panel`）

### 4.1 目录结构与工程路径映射

- `tsconfig.json`：在 `@app/market-data` 与 `@app/market-data/*` 之间新增 `"@app/market-data/panel": ["libs/market-data/src/panel/index.ts"]`。
- `package.json`：在 `^@app/market-data$` 与 `^@app/market-data/(.*)$` 之间新增 `"^@app/market-data/panel$": "<rootDir>/libs/market-data/src/panel/index.ts"`。
- `libs/market-data/src/panel/` 文件清单：
  1. `panel.constants.ts`（零魔法值常量集中定义）
  2. `panel-data.port.ts`（统一契约接口与类型定义）
  3. `panel-feature.engine.ts`（`nodejs-polars` 整表向量化特征与动态 `TradableMask` 计算引擎）
  4. `panel-feature-cache.ts`（本地可删 `.data/panel-cache` Parquet 临时特征缓存）
  5. `mysql-panel-data.adapter.ts`（`mysql2` 裸 SQL `rowsAsArray: true` 批量读日线 + 5m 按持仓区间懒加载适配器）
  6. `local-fixture-panel-data.adapter.ts`（零 DB 内存/JSON/Parquet 快照适配器）
  7. `index.ts`（子路径统一桶出口）
  8. 5 份配套单测与守卫：`panel-feature.engine.spec.ts`、`panel-feature-cache.spec.ts`、`mysql-panel-data.adapter.spec.ts`、`local-fixture-panel-data.adapter.spec.ts`、`panel-boundary.guard.spec.ts`。

### 4.2 `panel.constants.ts` 常量锁定（确保 `check:magic` 0 新增）

```ts
export const PANEL_COLUMNS = Object.freeze({
  TIMESTAMP_MS: 'timestampMs',
  SECURITY_CODE: 'securityCode',
  OPEN: 'open',
  HIGH: 'high',
  LOW: 'low',
  CLOSE: 'close',
  VOLUME: 'volume',
  AMOUNT: 'amount',
  ADJ_FACTOR: 'adjFactor',
  IS_SUSPENDED: 'isSuspended',
  TRADABLE_MASK: 'tradableMask',
  LISTED_TRADING_DAYS: 'listedTradingDays',
  AVG_AMOUNT_20: 'avgAmount20',
} as const);

export const PANEL_INTERNAL_COLUMNS = Object.freeze({
  SEC_IDX: '_secIdx',
  TS_TRACK_KEY: '_tsTrackKey',
  LIST_DATE_MS: '_listDateMs',
  BASE_TRADABLE: '_baseTradable',
  ELIGIBLE_AMOUNT: '_eligibleAmount',
  TRACK_RANK: '_trackRank',
  PREV_CLOSE: '_prevClose',
  TR_12: '_tr12',
  TR_3: '_tr3',
  TRUE_RANGE: '_tr',
  EMA_AMOUNT: '_emaAmount',
  EMA_VOLUME: '_emaVolume',
  SHIFTED_CLOSE: '_shiftedClose',
  CS_MEAN: '_csMean',
  CS_STD: '_csStd',
} as const);

export const PANEL_PERIODS = Object.freeze({
  DAILY: 1440,
  FIVE_MIN: 5,
} as const);

export const PANEL_DEFAULT_SOURCE_PRIORITY = Object.freeze([
  'qmt',
  'vendor_a',
  'tdx',
] as const);

export const PANEL_TRADABLE_DEFAULTS = Object.freeze({
  MIN_LISTED_TRADING_DAYS: 60,
  AVG_AMOUNT_WINDOW: 20,
  MIN_AVG_AMOUNT_CNY: 50_000_000,
  MAX_SECURITIES_PER_TRACK: 1,
  REQUIRE_POSITIVE_TURNOVER: true,
} as const);

export const PANEL_BIT_PACKING = Object.freeze({
  MS_PER_MINUTE: 60_000n,
  MAX_TRACK_GROUP_COUNT: 65_536,
  TRACK_KEY_MULTIPLIER: 65_536n,
} as const);

export const PANEL_CACHE_DEFAULTS = Object.freeze({
  SCHEMA_VERSION: 'v1',
  RELATIVE_DIR: '.data/panel-cache',
  PARQUET_EXT: '.parquet',
  META_EXT: '.meta.json',
  TMP_INFIX: '.tmp.',
  HASH_HEX_LENGTH: 32,
  ADAPTER_MYSQL: 'mysql',
  ADAPTER_LOCAL_FIXTURE: 'local_fixture',
} as const);

export const PANEL_MYSQL_DEFAULTS = Object.freeze({
  TIME_ZONE_OFFSET: '+08:00',
  SQL_SET_TIME_ZONE: "SET time_zone = '+08:00'",
  WALL_CLOCK_FORMAT: 'yyyy-MM-dd HH:mm:ss',
  HOLDING_BATCH_SIZE: 64,
  IDENTITY_ADJ_FACTOR: 1.0,
  DEFAULT_PORT: 3306,
  DEFAULT_POOL_LIMIT: 4,
} as const);
```

### 4.3 `panel-data.port.ts` 核心接口契约

```ts
export type PanelSourceSelection =
  | { readonly kind: 'priority'; readonly sources: readonly StrategyHistorySource[] }
  | { readonly kind: 'provider'; readonly source: StrategyHistorySource }
  | { readonly kind: 'policy'; readonly policy: SplicePolicy };

export type PanelFeatureSpec =
  | { readonly kind: 'ema'; readonly alias: string; readonly sourceCol: 'open' | 'high' | 'low' | 'close' | 'volume' | 'amount'; readonly period: number }
  | { readonly kind: 'atr'; readonly alias: string; readonly period: number }
  | { readonly kind: 'cyc'; readonly alias: string; readonly period: number }
  | { readonly kind: 'rolling_mean'; readonly alias: string; readonly sourceCol: string; readonly windowSize: number; readonly minPeriods?: number }
  | { readonly kind: 'rolling_std'; readonly alias: string; readonly sourceCol: string; readonly windowSize: number; readonly minPeriods?: number }
  | { readonly kind: 'rolling_max'; readonly alias: string; readonly sourceCol: string; readonly windowSize: number; readonly minPeriods?: number }
  | { readonly kind: 'rolling_min'; readonly alias: string; readonly sourceCol: string; readonly windowSize: number; readonly minPeriods?: number }
  | { readonly kind: 'rolling_sum'; readonly alias: string; readonly sourceCol: string; readonly windowSize: number; readonly minPeriods?: number }
  | { readonly kind: 'return_n'; readonly alias: string; readonly period: number }
  | { readonly kind: 'listed_days'; readonly alias: string }
  | { readonly kind: 'cs_rank'; readonly alias: string; readonly sourceCol: string; readonly descending?: boolean }
  | { readonly kind: 'cs_zscore'; readonly alias: string; readonly sourceCol: string };

export interface PanelSecurityMetadata {
  readonly listDate?: string; // YYYY-MM-DD (Asia/Shanghai)
  readonly trackGroup?: string;
}

export interface TradableMaskOptions {
  readonly minListedTradingDays?: number;
  readonly avgAmountWindow?: number;
  readonly minAvgAmount?: number;
  readonly requirePositiveTurnover?: boolean;
  readonly trackGroupBySecurity?: ReadonlyMap<string, string>;
  readonly maxSecuritiesPerTrack?: number;
}

export interface PanelCacheOptions {
  readonly enabled: boolean;
  readonly cacheDir?: string;
}

export interface DailyPanelQuery {
  readonly securityCodes: readonly string[];
  readonly startDate: Date;
  readonly endDate: Date;
  readonly period?: number;
  readonly sourceSelection?: PanelSourceSelection;
  readonly features?: readonly PanelFeatureSpec[];
  readonly tradableMask?: TradableMaskOptions;
  readonly securityMetaByCode?: ReadonlyMap<string, PanelSecurityMetadata>;
  readonly cache?: PanelCacheOptions;
}

export interface IntradayHoldingRange {
  readonly securityCode: string;
  readonly startAt: Date;
  readonly endAt: Date;
}

export interface IntradayBarsQuery {
  readonly holdings: readonly IntradayHoldingRange[];
  readonly period?: number;
  readonly sourceSelection?: PanelSourceSelection;
}

export interface PanelColumnsView {
  readonly timestampMs: readonly number[];
  readonly securityCode: readonly string[];
  readonly open: readonly number[];
  readonly high: readonly number[];
  readonly low: readonly number[];
  readonly close: readonly number[];
  readonly volume: readonly number[];
  readonly amount: readonly number[];
  readonly adjFactor: readonly number[];
  readonly isSuspended: readonly boolean[];
  readonly tradableMask: readonly boolean[];
  readonly extra: Readonly<Record<string, readonly (number | boolean | string | null)[]>>;
}

export interface PanelFrame {
  readonly dataFrame: pl.DataFrame;
  readonly rowCount: number;
  readonly securityCodes: readonly string[];
  readonly columns: readonly string[];
  readonly cacheHit: boolean;
  readonly cacheKey: string | null;
  readonly dataWatermark: string;
  toColumns(): PanelColumnsView;
}

export interface PanelDataPort {
  loadDailyPanel(query: DailyPanelQuery): Promise<PanelFrame>;
  loadIntradayBars(query: IntradayBarsQuery): Promise<ReadonlyMap<string, readonly StrategyBar[]>>;
  close?(): Promise<void>;
}
```

### 4.4 `panel-feature.engine.ts` 整表向量化引擎与动态 `TradableMask` 规则

1. **列式输入与建表（方案 B 唯一锁定）**：
   - `buildPanelDataFrame(raw: PanelRawColumnarData)` 接收已按 `(secIdx ASC, timestampMs ASC)` 排好序的列式数组：
     - `timestampMs: BigInt64Array`
     - `securityCode: readonly string[]`（与每行对齐的调用方格式代码字符串，直接写入 `DataFrame` 永久保留）
     - `secIdx: Int32Array`（写入内部临时列 `_secIdx`，专供全部时序 `.over('_secIdx')` 分区计算）
     - `open / high / low / close / volume / amount / adjFactor: Float64Array`
     - `isSuspended: Uint8Array`（经 `.cast(pl.Bool)` 转为非空 `Bool`）
   - 空数据（`rowCount === 0`）直接返回具全套规范列名的空 `pl.DataFrame`。
2. **时序与截面算子求值**：
   - 全部 `PanelFeatureSpec` 先做参数合法性前置校验（`period >= 1`、`windowSize >= 1`、别名非空且不与保留列冲突），随后在单一 `LazyDataFrame` 管线中按依赖阶段分批 `.withColumns(...)`：
     - 阶段 1（时序基础算子，`.over('_secIdx')`）：`ema`（`alpha = 2 / (period + 1), adjust: false`）、`rolling_*`、`listed_days`（`cumCount().over('_secIdx')`）、`return_n`（先算 `close.shift(period).over('_secIdx')` 再算比值并做除零保护）、`atr` 中间项 `_prevClose`、`cyc` 中间项 `_emaAmount` / `_emaVolume`；
     - 阶段 2（二阶时序算子）：`atr`（True Range 经 Wilder `ewmMean({ alpha: 1 / period, adjust: false }).over('_secIdx')`）、`cyc`（`emaVolume > 0 && emaAmount > 0 ? emaAmount / emaVolume : close`）；
     - 阶段 3（截面算子，`.over('timestampMs')`）：`cs_rank`（`rank({ method: 'ordinal', descending }).over('timestampMs')`）、`cs_zscore`（先算 `_csMean` / `_csStd`，`_csStd > 0 ? (col - _csMean) / _csStd : null`）。
3. **动态 `TradableMask` 五步唯一流水线**：
   - **Step 1（合并元数据与上市日期界）**：从 `securityMetaByCode` 解析可选 `listDate`（以 `parseShanghaiMidnightMs(listDate)` 转为东八区 00:00 毫秒整型并写入临时列 `_listDateMs`，无 `listDate` 记为 `Number.MIN_SAFE_INTEGER` 对应 `-1n` 哨兵跳过检查）；
   - **Step 2（基础时序统计）**：计算 `listedTradingDays = pl.col('close').cumCount().over('_secIdx')` 与 `avgAmount20 = pl.col('amount').rollingMean({ windowSize: avgAmountWindow, minPeriods: avgAmountWindow }).over('_secIdx')`（默认窗口 `20`）；
   - **Step 3（基础可交易掩码 `_baseTradable`）**：
     `isListed && !isSuspended && (listedTradingDays >= minListedTradingDays) && (avgAmount20 >= minAvgAmount) && (!requirePositiveTurnover || (volume > 0 && amount > 0))`（默认 `minListedTradingDays = 60`、`minAvgAmount = 50_000_000`、`requirePositiveTurnover = true`）；
   - **Step 4（可选同赛道流动性龙头去重）**：合并 `tradableMask.trackGroupBySecurity` 与 `securityMetaByCode[*].trackGroup`（显式 `trackGroupBySecurity` 优先）。若合并后存在至少一条赛道映射：
     - 为全部出现赛道分配连续整数 `trackIdx`（未配置赛道映射的标的分配各自独占的唯一 `trackIdx`，确保绝不相互碰撞）；
     - **Fail-closed 溢出断言**：统计总分组数 `trackCount`，强制断言 `if (trackCount >= PANEL_BIT_PACKING.MAX_TRACK_GROUP_COUNT)`（`65_536`）立即抛出 `RangeError`；
     - 构造 `BigInt64Array` 复合键 `_tsTrackKey[i] = (timestampMs[i] / 60_000n) * 65_536n + BigInt(trackIdxOfSec[secIdx[i]])`；
     - 仅对 `_baseTradable === true` 的行赋予 `_eligibleAmount = avgAmount20`（不满足基础条件含停牌的行置 `null`，杜绝停牌龙头挤占同赛道次席）；
     - 执行 `pl.col('_eligibleAmount').rank({ method: 'ordinal', descending: true }).over('_tsTrackKey')`，过滤 `_trackRank <= maxSecuritiesPerTrack`（默认 `1`），生成 `tradableMask = (_baseTradable && _trackRank <= maxSecuritiesPerTrack).fillNull(false)`；
     - 若合并后无任何赛道映射，直接生成 `tradableMask = _baseTradable.fillNull(false)`；
   - **Step 5（清理收尾）**：统一 `.drop(...)` 移除全部 `_` 前缀内部临时列（含 `_secIdx`、`_tsTrackKey` 等），执行 `.collectSync()` 产出最终 `pl.DataFrame`。

### 4.5 `mysql-panel-data.adapter.ts` 裸 SQL、双向代码映射与 5m 懒加载规范

1. **`securityCode` 双向映射（唯一确定）**：
   - 新增辅助函数 `resolveRequestedCodeMap(securityCodes: readonly string[])`：
     - 对每个调用方传入代码执行 `trimmed = code.trim()`（空串抛 `TypeError`）与 `canonical = normalizeSecurityCode(trimmed)`（来自 `@app/utils`，将 `'510300.SH'`、`'510300'`、`'SH510300'` 统一转为 `'510300'`）；
     - 若输入中出现完全相同字符串则去重保留首次顺序；若两个**不同**原始字符串归一到同一 6 位 `canonical` 代码（如同时传 `'510300.SH'` 与 `'510300'`），fail-closed 抛出 `TypeError` 拒绝歧义别名冲突；
     - 查库 SQL：`SELECT `id`, `code` FROM `securities` WHERE `code` IN (${buildInPlaceholders(canonicalCodes.length)})`，参数为展平后的 `canonicalCodes`；
     - 回建 `securityId -> { secIdx, requestedCode }` 映射，`secIdx` 严格按调用方请求序单调分配；未在 `securities` 中命中的代码静默跳过（全部未命中返回空 `PanelFrame` / 空 `Map`）。
2. **裸 SQL 安全与时区锁定（唯一确定）**：
   - `buildInPlaceholders(count: number): string`：校验 `count > 0` 并返回 `Array.from({ length: count }, () => '?').join(', ')`；所有 `IN (...)` 条件一律使用该函数并展平绑定数组，绝不传入嵌套数组，绝不拼接外部字符串；
   - `formatShanghaiWallClock(date: Date): string`：校验 `isValidDate(date)`，调用 `formatInTimeZone(date, ASIA_SHANGHAI_TIMEZONE, 'yyyy-MM-dd HH:mm:ss')`（来自 `date-fns-tz` + `@app/timezone`），所有 `k.timestamp >= ?` / `k.timestamp <= ?` / `k.timestamp < ?` 绑定参数均传该墙钟字符串；
   - 每条借出的 `mysql2` 物理连接经 `WeakSet<object>` 跟踪，首次使用时执行 `SET time_zone = '+08:00'`；全部数据查询传递 `{ sql, values, rowsAsArray: true }`；
   - 通过可注入接口 `PanelMysqlQueryExecutor`（生产默认封装 `mysql.Pool`，单测可直接注入轻桩）实现 100% 脱离真库的单测覆盖。
3. **日线读取与 `sourceSelection` 三态口径**：
   - 默认值：`{ kind: 'priority', sources: ['qmt', 'vendor_a', 'tdx'] }`；
   - `provider` 单源：`WHERE k.security_id IN (?,?,...) AND k.source = ? AND k.period = ? AND k.timestamp >= ? AND k.timestamp <= ? ORDER BY k.security_id ASC, k.timestamp ASC`，命中 `uq_k_security_source_period_timestamp` 顺序范围扫描；
   - `priority` 多源优先级：`WHERE k.security_id IN (?,?,...) AND k.source IN (?,?,...) AND k.period = ? AND k.timestamp >= ? AND k.timestamp <= ? ORDER BY k.security_id ASC, k.timestamp ASC, FIELD(k.source, ?,?,...) ASC`，遍历 `rowsAsArray` 元组按 `(securityId, timestampMs)` O(1) 去重保留首行（高优源胜出）；
   - `policy` 拼接策略：针对每只解析到的标的调用 `resolveSegments(policy, canonicalCode, period)` 收集有效分段 `(source, from, before)`，按分片参数化查询后合并排序去重；
   - 全部日线查询统一带 `LEFT JOIN k_extensions_qmt q ON q.k_id = k.id AND k.source = 'qmt'` 与 `CAST(UNIX_TIMESTAMP(k.timestamp) AS SIGNED) * 1000`；`adjFactor` 恒定填 `1.0`；`isSuspended` 为 `suspendFlag !== null && Number(suspendFlag) !== 0 ? 1 : 0`。
4. **缓存水位探测 SQL**：
   - 当 `query.cache?.enabled === true` 时，先执行单条聚合 SQL：
     `SELECT COUNT(*), COALESCE(CAST(UNIX_TIMESTAMP(MIN(k.timestamp)) AS SIGNED) * 1000, 0), COALESCE(CAST(UNIX_TIMESTAMP(MAX(k.timestamp)) AS SIGNED) * 1000, 0), COALESCE(CAST(UNIX_TIMESTAMP(MAX(k.updated_at)) AS SIGNED) * 1000, 0) FROM k WHERE k.security_id IN (?,?,...) AND k.source IN (?,?,...) AND k.period = ? AND k.timestamp >= ? AND k.timestamp <= ?`；
   - 拼装 `dataWatermark = `${count}:${minTsMs}:${maxTsMs}:${maxUpdatedAtMs}`` 查 `PanelFeatureCache`，命中直接返回 `cacheHit: true`，跳过 36 万行扫描与 Polars 计算。
5. **5m 按持仓区间懒加载 `loadIntradayBars(query)`**：
   - 空 `holdings` 直接返回空 `Map`（零 SQL）；
   - 校验每条区间 `startAt <= endAt`，经 `resolveRequestedCodeMap` 映射至 `securityId` 并按 `securityId` 排序合并重叠/相邻区间（`next.startAt.getTime() <= curr.endAt.getTime()` 即合并，消除重复扫描）；
   - 将合并后的 `(securityId, startWallClock, endWallClock)` 按 `HOLDING_BATCH_SIZE = 64` 分批构造展开式析取谓词：`WHERE k.period = ? AND k.source IN (?,?,...) AND ((k.security_id = ? AND k.timestamp >= ? AND k.timestamp <= ?) OR ...)`，连 `LEFT JOIN k_extensions_qmt q ON q.k_id = k.id AND k.source = 'qmt'` 与 `rowsAsArray: true` 读取；
   - 按 `sourceSelection` 去重后，每行调用 `createCanonicalStrategyBar({ securityId, securityCode: requestedCode, source, period, timestamp: new Date(timestampMs), open, high, low, close, volume, amount, type: 'complete', isSuspended: resolveSuspendFlag(suspendFlag) })` 投影，按调用方原始 `requestedCode` 归集返回 `ReadonlyMap<string, readonly StrategyBar[]>`。

### 4.6 `local-fixture-panel-data.adapter.ts` 零 DB 同构设计

- 提供两个静态工厂：`LocalFixturePanelDataAdapter.fromRecords({ dailyBars, intradayBars, fixtureId })` 与 `LocalFixturePanelDataAdapter.fromDirectory(dirPath)`（支持 `daily.parquet` / `daily.json` 与可选 `intraday_5m.parquet` / `intraday_5m.json`）；
- 代码匹配复用 `resolveRequestedCodeMap` 与 `normalizeSecurityCode`：夹具内部按 6 位纯代码索引，返回 `PanelFrame.securityCodes`、`DataFrame.securityCode` 列与 `loadIntradayBars` 的 `Map` 键全部回映为调用方原始格式，与 `MySqlPanelDataAdapter` 100% 行为同构；
- 若夹具行未提供 `adjFactor` 则填充 `1.0`，若提供则透传原值；
- 日线求值复用同一 `materializePanelFrame`（含 `computePanelFeatures`、`computeTradableMask` 与可选 `PanelFeatureCache`）；`loadIntradayBars` 复用同一持仓区间合并器并经 `createCanonicalStrategyBar` 输出带 `isSuspended` 的 `StrategyBar[]`。

### 4.7 `panel-feature-cache.ts` 本地可删 Parquet 临时缓存规范

- **路径**：默认 `path.resolve(process.cwd(), '.data/panel-cache')`（已受 `.gitignore:91` 覆盖），支持通过 `cache.cacheDir` 覆盖；
- **失效键计算**：`computePanelCacheKey(input: PanelCacheKeyInput): string` 对以下规范化键有序 JSON 序列化后取 `SHA-256` 前 32 位十六进制字符：
  1. `schemaVersion`（`'v1'`）
  2. `adapterKind`（`'mysql'` / `'local_fixture'`）
  3. `securityCodes`（保持调用方格式并字典升序归一化）
  4. `period`
  5. `startMs`、`endMs`
  6. `sourceSelection`
  7. `features`（原序完整规格）
  8. `tradableMask`（含 `trackGroupBySecurity` 按键排序数组）
  9. `securityMetaDigest`（`securityMetaByCode` 按键排序序列）
  10. `dataWatermark`（数据变更水位指纹）
- **原子写入与损坏自愈**：写入 `${cacheDir}/${key}.parquet.tmp.${pid}.${nonce}` 成功后 `fs.renameSync` 至 `${cacheDir}/${key}.parquet`，再以同法原子写入 `${cacheDir}/${key}.meta.json`；读取时校验 `.meta.json` 中 `cacheKey === expectedKey`、`dataWatermark === expectedWatermark` 及 `pl.readParquet` 成功，任一校验失败则删除对应一对缓存文件并返回 `null`（透明回退全量重算）；提供 `clear(cacheDir?)` 方法供随时清空目录。

---

## 5. 性能基准与风险缓解矩阵

| 风险点 | 缓解措施与刚性门禁 |
| :--- | :--- |
| **`K.kExtensionQmt` 缺少反向回调导致 TypeORM `leftJoin` 崩溃** | S0-09 同步补齐 `k.entity.ts` 与 `k-extension-qmt.entity.ts` 双向 `@OneToOne` 回调，并在 `entity-graph.spec.ts`、`backtest-market-data.adapter.spec.ts` 实测 `getSql()` 验证。 |
| **`StrategyBar` 新增 `isSuspended` 击穿存量严格 `toEqual` 单测** | `createCanonicalStrategyBar` 与 `mapKToStrategyBarInternal` 仅在 `isSuspended !== undefined` 时条件展开写入该键，`null`/`undefined` 省略该键。 |
| **`k_extensions_qmt` 仅对 `source='qmt'` 有行而 `vendor_a`/`tdx` 无行** | 裸 SQL 使用 `LEFT JOIN k_extensions_qmt q ON q.k_id = k.id AND k.source = 'qmt'` 实现非 QMT 行索引短路；重叠交易日由 `priority = ['qmt', 'vendor_a', 'tdx']` 保证 `qmt` 优先保留 `suspend_flag`；早期纯 `vendor_a` 零成交行由 `TradableMask` 默认 `requirePositiveTurnover = true` 兜底拦截。 |
| **宿主时区差异导致 `k.timestamp` 边界漂移 8 小时** | `formatShanghaiWallClock` 强制以 `Asia/Shanghai` 输出 `'YYYY-MM-DD HH:mm:ss'` 墙钟字面量，叠加物理连接幂等执行 `SET time_zone = '+08:00'`，在任意 UTC/CST 容器下结果逐字节一致。 |
| **`IN (...)` 动态参数注入与 `mysql2` 占位符展开异常** | 全部 `IN` 列表强制经 `buildInPlaceholders(n)` 显式生成 `?, ?, ...` 并展平绑定数组；空集合前置短路零 SQL。 |
| **`_tsTrackKey` 位打包轨道数超 16 位产生哈希碰撞** | `computeTradableMask` 在位打包前执行 `trackCount < 65_536` 的 fail-closed `RangeError` 断言。 |
| **封版私有仓 `mist-alpha-private/build.mjs` 打包拉入 `mysql2`** | 面板层严格隔离于 `@app/market-data/panel`，`libs/market-data/src/index.ts` 零重导，并由 `panel-boundary.guard.spec.ts` 永久守门。 |
| **150 ETF × 10 年（360,000 行）性能退化** | 方案 B（`securityCode` 直写 + `_secIdx` 整型窗口键 + `BigInt64` `_tsTrackKey`）实测冷/热耗时 `321–408 ms`（缓存命中 `7.5 ms`）；在 `panel-feature.engine.spec.ts` 固化 360,000 行基准测试，CI 默认 `< 1_500 ms` 防抖、`PANEL_STRICT_PERF_GATE=true` 锁定 `< 500 ms` 刚性门禁。 |
| **`BACKTEST_EXECUTION_MODE=unlimited` 误用于生产导致 OOM** | `backtestEnvSchema` `.custom()` 在 `NODE_ENV === 'production'` 时强拒 `unlimited`；全模式下 `BACKTEST_RUN_TIMEOUT_MS` 超时熔断恒定生效。 |
