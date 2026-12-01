# Design: Stage 0 ETF Precision & 52-Segment Coverage (P0-4)

> 本设计文档对应 `v1.6-portfolio-engine.md` 第二章 P0-4 与附录 A.4（S0-01 ~ S0-04）。所有实现方案均已唯一确定，零歧义、零备选分支，可直接作为编码唯一蓝图执行。

---

## 1. 全局锁定决策与执行顺序

1. **严格执行顺序**：`S0-04 → S0-01 → S0-02 → S0-03`。
   - `S0-04` 最先落地，因为 `S0-02`（`KPriceProjector`）与 `S0-03`（`OpenCandleAggregator.toSealed`）均直接依赖 `price-limit.util.ts` 的 `isEtfSecurity()` 来识别 `520xxx.SH` 等全部 ETF 号段。
2. **证券类型识别依据**：
   - `libs/shared-data/src/enums/security-type.enum.ts` 仅有 `STOCK` 与 `INDEX`，本变更不改表结构与枚举，全链路统一使用 `isEtfSecurity(codeOrProviderSymbol)` 判定 ETF。
3. **TDX 与 QMT 实时 `providerSymbol` 格式核验结论**：
   - TDX 入口（`apps/mist/src/sources/tdx/realtime/realtime.client.ts:382-410`）与 QMT 入口（`apps/mist/src/sources/qmt/realtime/realtime.client.ts:369-399`）均执行双重门控：
     1. 帧级校验 `isProviderSymbol(providerSymbol)`（`libs/utils/src/security-code.ts:15-19`）；
     2. 白名单映射 `this.allowlist.resolveEffective(providerSymbol)`，其底层受 `isValidSecuritySourceFormatCode(DataSource.TDX | DataSource.QMT, formatCode)`（`libs/utils/src/security-code.ts:13,49-51`）硬限制为 `^\d{6}\.(SH|SZ|BJ)$`（例如 `'510300.SH'`、`'520500.SH'`、`'159915.SZ'`）。
   - `convertTdxNativeSnapshot`（`apps/mist/src/sources/tdx/realtime/native-snapshot.converter.ts:30`）与 `convertQmtNativeSnapshot`（`apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:25`）原样透传 `providerSymbol` 至 `CanonicalRealtimeSnapshot.providerSymbol`，随后 `OpenCandleAggregator.openCandidate()`（`apps/mist/src/realtime/candle/open-candle-aggregator.ts:400`）原样写入 `OpenCandleState.providerSymbol`。
   - `isEtfSecurity(code)` 内部 `extractSixDigitCode`（`libs/market-data/src/price-limit.util.ts:14-18`）正则 `/^(\d{6})/` 提取前 6 位数字，与 `^\d{6}\.(SH|SZ|BJ)$` 100% 兼容，不会漏判任何 TDX/QMT 实时 ETF。
4. **全局 CI 与架构守卫硬约束**：
   - **`pnpm run check:magic`**（`tools/audit/scan-magic-literals.mjs:36`）：数字白名单仅有 `[-1, 0, 1, 2, 100]`。本变更引入的所有精度位数、乘数、BigInt 除数、最大文本长度等数值字面量（如 `3`、`4`、`23`、`1_000`、`10_000`、`1_000_000`、`10_000n`、`100_000_000n`、`2n`）**必须声明为模块顶层全大写 `const`**。
   - **`tsconfig.json` 严格检查**：开启了 `noUnusedLocals: true` 与 `noUnusedParameters: true`，所有声明的顶层常量与参数必须被实际使用。
   - **`realtime-candle-sink-boundary.guard.spec.ts`**：`apps/mist/src/realtime/candle/open-candle-aggregator.ts` 必须通过精准子路径 `import { isEtfSecurity } from '@app/market-data/price-limit.util';` 导入（`tsconfig.json:96-98` 与 `package.json:196` 均已原生配置 `@app/market-data/*` 映射），避免经过 `@app/market-data` 桶文件传递拉入 `@app/shared-data` / TypeORM。
   - **Stage 0 私有仓冻结**：严禁修改 `mist-alpha-private/` 内任何文件。

---

## 2. S0-04：`price-limit.util.ts` 补齐 52 段与 BigInt Half-Up ETF 3 位涨跌停

### 2.1 改动文件：`libs/market-data/src/price-limit.util.ts`

- **行号与目标位置**：L9（`ETF_SECURITY_PATTERN`）、L20-25（`isEtfSecurity` 注释）、L72-84（`calculatePriceLimits`）。
- **顶层常量定义（全部被函数体直接引用，满足 `check:magic` 与 `noUnusedLocals`）**：

```ts
export const ETF_SECURITY_PATTERN = /^(51\d|52\d|56\d|58[89]|159)\d{3}$/;

const DEFAULT_PRICE_LIMIT_FACTOR = 100;
const ETF_PRICE_LIMIT_FACTOR = 1_000;
const PRICE_LIMIT_INPUT_SCALE = 1_000_000;
const PRICE_LIMIT_RATIO_SCALE = 10_000;
const DEFAULT_PRICE_LIMIT_DIVISOR = 100_000_000n; // 10^(6 + 4 - 2)
const ETF_PRICE_LIMIT_DIVISOR = 10_000_000n; // 10^(6 + 4 - 3)
const HALF_UP_DIVISOR = 2n;
```

- **精确实现逻辑**：
  1. 更新 L21 JSDoc 为：`判定标的是否为 ETF 基金 (上交所 51x/52x/56x/588-589, 深交所 159)`。
  2. 新增内部函数 `roundPriceLimitHalfUp(prevClose: number, multiplier: number, isEtf: boolean): number`：

```ts
function roundPriceLimitHalfUp(
  prevClose: number,
  multiplier: number,
  isEtf: boolean,
): number {
  if (!Number.isFinite(prevClose) || prevClose <= 0) {
    return 0;
  }
  const prevScaled = BigInt(Math.round(prevClose * PRICE_LIMIT_INPUT_SCALE));
  const multiplierScaled = BigInt(
    Math.round(multiplier * PRICE_LIMIT_RATIO_SCALE),
  );
  const divisor = isEtf
    ? ETF_PRICE_LIMIT_DIVISOR
    : DEFAULT_PRICE_LIMIT_DIVISOR;
  const factor = isEtf ? ETF_PRICE_LIMIT_FACTOR : DEFAULT_PRICE_LIMIT_FACTOR;
  const roundedUnits =
    (prevScaled * multiplierScaled + divisor / HALF_UP_DIVISOR) / divisor;
  return Number(roundedUnits) / factor;
}
```

  3. 改造 `calculatePriceLimits`（L75-84）：

```ts
/**
 * 计算 A 股标的当日法定涨跌停价格（股票/指数四舍五入保留两位小数，ETF 保留三位小数）
 */
export function calculatePriceLimits(
  prevClose: number,
  securityCode?: string,
  securityName?: string,
): PriceLimits {
  const ratio = getPriceLimitRatio(securityCode, securityName);
  const isEtf = Boolean(securityCode && isEtfSecurity(securityCode));
  const limitUp = roundPriceLimitHalfUp(prevClose, 1 + ratio, isEtf);
  const limitDown = roundPriceLimitHalfUp(prevClose, 1 - ratio, isEtf);
  return { limitUp, limitDown };
}
```

  4. `getPriceLimitRatio()`（L51-70）保持完全不变（不越界修改 20% 科创/创业 ETF 比例）。

### 2.2 配套测试文件

- **`libs/market-data/src/price-limit.util.spec.ts`**：
  - `describe('isEtfSecurity')`（L36-52）：新增 `'520000'`、`'520500.SH'`、`'520880.SH'`、`'529000'` 为 `true`；新增邻近非 ETF 负例 `'500001'`、`'530001'` 为 `false`。
  - `describe('calculatePriceLimits')`（L111-137）：新增 ETF 3 位小数边界用例：
    - `calculatePriceLimits(0.501, '510300.SH')` → `{ limitUp: 0.551, limitDown: 0.451 }`
    - `calculatePriceLimits(0.565, '520500.SH')` → `{ limitUp: 0.622, limitDown: 0.509 }`（锁定 IEEE-754 浮点回归：原生 float 会误算为 `0.621 / 0.508`）
    - `calculatePriceLimits(1.234, '159915.SZ')` → `{ limitUp: 1.357, limitDown: 1.111 }`
    - `calculatePriceLimits(1.5, '520880.SH')` → `{ limitUp: 1.65, limitDown: 1.35 }`
  - `describe('isOneWordLimitUp')`（L139-169）与 `describe('isOneWordLimitDown')`（L171-191）：新增 `prevClose = 0.565, securityCode = '520500.SH'` 用例，验证四价合一 `0.622` 判涨停 / `0.621` 不判涨停；四价合一 `0.509` 判跌停 / `0.510` 不判跌停。
- **`libs/strategy/src/trading/fees.spec.ts`**（L43-51）：
  - 新增 `520500.SH` 港股通 ETF 卖出免征印花税回归用例（`calculateExecutionFeesLi(ORDER_SIDES.SELL, yuanToLi(0.565), 10000, '520500.SH').stampDutyLi === 0n`）。

---

## 3. S0-01：MySQL `k` 表价格列扩容为 `DECIMAL(20,4)`

### 3.1 新增迁移：`deploy/database/migrations/040_expand_k_price_decimal4.sql`

- 当前 `deploy/database/migrations/` 最大编号为 `039_add_strategy_alert_event_status_created_index.sql`，`040` 未占用。
- 严格遵循 `007_k_volume_amount_exact_decimal.sql` 风格的前向单语句 DDL：

```sql
SET NAMES utf8mb4;

ALTER TABLE `k`
  MODIFY COLUMN `open` decimal(20,4) NOT NULL COMMENT '开盘价',
  MODIFY COLUMN `high` decimal(20,4) NOT NULL COMMENT '最高价',
  MODIFY COLUMN `low` decimal(20,4) NOT NULL COMMENT '最低价',
  MODIFY COLUMN `close` decimal(20,4) NOT NULL COMMENT '收盘价';
```

### 3.2 实体同步：`libs/shared-data/src/entities/k.entity.ts`

- 将 `open`（L58）、`high`（L66）、`low`（L74）、`close`（L82）四个 `@Column` 的 `scale: 2` 统一修改为 `scale: 4`；`type: 'decimal'`、`precision: 20`、`comment` 与 `Number.NaN` 默认值保持不变。

### 3.3 迁移说明：`deploy/database/migrations/README.md`

- 在文件末尾（L398 后）新增 `## 040 — expand_k_price_decimal4` 小节，说明本迁移将 `k.(open, high, low, close)` 前向扩容为 `DECIMAL(20,4) NOT NULL` 以支持 ETF 3 位报价与 4 位等比前复权价，同时注明大表 `ALTER TABLE` 需在非交易时段执行并预留至少 1 倍 `k` 表磁盘空间，普通回滚保留扩容后列宽不执行缩容。

### 3.4 门禁单测更新

- **`apps/mist/src/database-schema-safety.spec.ts`**（在 L138 `007` 用例后新增测试）：
  - 读取 `deploy/database/migrations/040_expand_k_price_decimal4.sql` 与 `libs/shared-data/src/entities/k.entity.ts`。
  - 断言迁移包含 `ALTER TABLE \`k\`` 以及 `open`/`high`/`low`/`close` 四条 `MODIFY COLUMN \`<col>\` decimal(20,4) NOT NULL`。
  - 断言 `k.entity.ts` 精确包含 4 处 `precision: 20` 与 `scale: 4` 的列定义，且不再包含 `scale: 2`。
- **`apps/mist/src/k-decimal.mysql.spec.ts`**（L18-88 `describeWithTestMySQL` 内新增 2 个测试）：
  1. 查询 `information_schema.COLUMNS` 断言 `k` 表的 `open`/`high`/`low`/`close` 均为 `COLUMN_TYPE: 'decimal(20,4)'`、`IS_NULLABLE: 'NO'`（按 `COLUMN_NAME` 排序：`close`, `high`, `low`, `open`）。
  2. 创建临时表 `mist_k_price_decimal4_roundtrip (id, open, high, low, close)`（均为 `decimal(20,4) NOT NULL`），写入 `'0.5010'`、`'1.2345'`、`'3900.0000'`、`'0.0000'`，读回逐字段断言零截断。

---

## 4. S0-02：`KPriceProjector`、`k-strategy-bar-mapper` 与全链路透传 + Redis 契约回归

### 4.1 改动文件：`libs/market-data/src/k-price-projector.ts`

- **行号与目标位置**：L1-62 全文件重构为确定性实现。
- **唯一确定实现**：

```ts
import { isEtfSecurity } from './price-limit.util';

export type StrategyPriceInput = string | number;
export type StrategyPriceScale = 2 | 3 | 4;

export interface KPriceProjectorOptions {
  readonly securityCode?: string;
  readonly maxScale?: StrategyPriceScale;
}

const STOCK_INDEX_PRICE_SCALE: StrategyPriceScale = 2;
const ETF_MAX_PRICE_SCALE: StrategyPriceScale = 4;
const DEFAULT_DB_MAX_PRICE_SCALE: StrategyPriceScale = 4;
const MAX_DECIMAL_PRICE = 999999999999999999.99;
const MAX_DECIMAL_TEXT_LENGTH = 23;
const MYSQL_FIXED_SCALE_PRICE = /^(?:0|[1-9][0-9]{0,17})\.[0-9]{2,4}$/;
const LENIENT_DECIMAL_TEXT = /^-?\d+\.\d+$/;

function resolvePriceScale(
  options?: KPriceProjectorOptions,
): StrategyPriceScale {
  if (options?.maxScale !== undefined) {
    return options.maxScale;
  }
  if (options?.securityCode) {
    return isEtfSecurity(options.securityCode)
      ? ETF_MAX_PRICE_SCALE
      : STOCK_INDEX_PRICE_SCALE;
  }
  return DEFAULT_DB_MAX_PRICE_SCALE;
}

/**
 * Project one approved MySQL or Redis price representation into the shared
 * finite-number strategy view. This function does not mutate storage.
 */
export function KPriceProjector(
  value: StrategyPriceInput,
  options?: KPriceProjectorOptions,
): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new TypeError(
        'strategy price number must be finite and non-negative',
      );
    }
    return value;
  }

  if (typeof value !== 'string') {
    throw new TypeError(
      'MySQL strategy price must be a non-negative DECIMAL(20,4) string',
    );
  }

  const targetScale = resolvePriceScale(options);

  if (!MYSQL_FIXED_SCALE_PRICE.test(value)) {
    // lenient: 多零不算脏 (1.2 / 1.200 / 01.20)，按目标精度归一
    const trimmed = value.trim();
    if (trimmed === value && LENIENT_DECIMAL_TEXT.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric) && numeric >= 0) {
        const clamped =
          numeric > MAX_DECIMAL_PRICE ||
          trimmed.length > MAX_DECIMAL_TEXT_LENGTH
            ? Math.min(numeric, MAX_DECIMAL_PRICE)
            : numeric;
        const normalized = Number(clamped.toFixed(targetScale));
        if (Number.isFinite(normalized)) {
          return normalized;
        }
      }
    }
    throw new TypeError(
      'MySQL strategy price must be a non-negative DECIMAL(20,4) string',
    );
  }

  const projected = Number(value);
  if (!Number.isFinite(projected)) {
    throw new RangeError('MySQL strategy price is outside finite number range');
  }
  if (projected > MAX_DECIMAL_PRICE) {
    return MAX_DECIMAL_PRICE;
  }
  if (targetScale < DEFAULT_DB_MAX_PRICE_SCALE) {
    return Number(projected.toFixed(targetScale));
  }
  return projected;
}
```

- **导出同步：`libs/market-data/src/index.ts`（L1-2、L25-29）**：
  - L2 追加导出 `KPriceProjectorOptions`、`StrategyPriceScale`。
  - L29 追加导出 `MapKToStrategyBarOptions`。

### 4.2 改动文件：`libs/market-data/src/k-strategy-bar-mapper.ts`

- **行号与目标位置**：L57-98（`createCanonicalStrategyBar` 与 `mapKToStrategyBar`）。
- **唯一确定实现**：
  1. `createCanonicalStrategyBar(input)`（L60-63）：
     ```ts
     const priceOptions = { securityCode: input.securityCode };
     const open = KPriceProjector(input.open, priceOptions);
     const high = KPriceProjector(input.high, priceOptions);
     const low = KPriceProjector(input.low, priceOptions);
     const close = KPriceProjector(input.close, priceOptions);
     ```
  2. 新增导出接口并改造 `mapKToStrategyBar`（L82-98），显式做 `typeof options === 'object' && options !== null` 兜底防御 `rows.map(mapKToStrategyBar)` 误传数组下标：
     ```ts
     export interface MapKToStrategyBarOptions {
       readonly securityCode?: string;
     }

     export function mapKToStrategyBar(
       k: K,
       options?: MapKToStrategyBarOptions,
     ): StrategyBar {
       const securityId = selectedSecurityId(k);
       const explicitSecurityCode =
         typeof options === 'object' && options !== null
           ? options.securityCode
           : undefined;
       return createCanonicalStrategyBar({
         securityId,
         securityCode: k.security?.code ?? explicitSecurityCode,
         source: mapSource(k.source),
         period: k.period,
         timestamp: k.timestamp,
         open: k.open as unknown as string | number,
         high: k.high as unknown as string | number,
         low: k.low as unknown as string | number,
         close: k.close as unknown as string | number,
         volume: k.volume,
         amount: k.amount,
         type: 'complete',
       });
     }
     ```

### 4.3 上游直接调用点同步改造（全部唯一确定）

| 文件路径 | 行号 / 函数名 | 精确修改动作 |
| :--- | :--- | :--- |
| `libs/market-data/src/market-data-pipeline.ts` | `mapKToStrategyBarInternal` (L44-105) & 注释 (L67, L154) | 提取 `const securityCode = (k.security as unknown as { code?: string } \| undefined)?.code;`；L74-77 改为 `KPriceProjector(k.open/high/low/close as unknown as string \| number, { securityCode })`；L89-101 返回对象补写 `...(securityCode ? { securityCode } : {})`；更新 L67/L154 注释中的 `DECIMAL(20,2)` 为 `DECIMAL(20,4)`。 |
| `apps/backtest/src/backtest-market-data.adapter.ts` | `loadReplayWindow` (L100) & `readReplayPage` (L148) | L100 改为 `rows.reverse().map((row) => mapKToStrategyBar(row, { securityCode: criteria.securityCode }))`；L148 改为 `rows.map((row) => mapKToStrategyBar(row, { securityCode: criteria.securityCode }))`。L191 `readSegment` 保持 `rows.map(mapKToStrategyBar)` 不变（由 `mapKToStrategyBar` 的 `typeof options === 'object' && options !== null` 兜底与 `KPriceProjector` 缺省 4 位无损读取覆盖）。 |
| `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts` | `readCanonicalSegment` (L155) & `mapClosedRecord` (L226) | **不做生产代码改动**：L155 走 `mapKToStrategyBar` 缺省 4 位无损读取；L226 传 Redis 有限 `number` 原样保留，且避免破坏 `signal-strategy-market-data.adapter.spec.ts:41-56` 对返回 `bar` 无 `securityCode` 键的严格 `.toEqual` 断言。 |
| `apps/mist/src/indicator/indicator.service.ts` | `readCanonicalSegment` (L214) | **不做生产代码改动**：`rows.map(mapKToStrategyBar)` 安全忽略下标并按 4 位无损读取 `DECIMAL(20,4)`。 |
| `tools/strategy-dev/runner.ts` | `toStrategyBar` (L94-119) 及全部 4 处调用点 (L184, L197, L217, L244) | ① `toStrategyBar` 新增第 5 可选参数 `securityCode?: string`；② 函数体内定义 `const resolvedSecurityCode = securityCode \|\| (typeof rawK.symbol === 'string' && rawK.symbol.trim() ? rawK.symbol : undefined);`，L100 返回对象补写 `...(resolvedSecurityCode ? { securityCode: resolvedSecurityCode } : {})`，L105-108 四处改为 `KPriceProjector(rawK.open/high/low/close, { securityCode: resolvedSecurityCode })`；③ 同步更新 4 处调用点：L184 `toStrategyBar(k, periodNum, undefined, undefined, securityCode)`、L197 `toStrategyBar(k, survPeriod, undefined, undefined, securityCode)`、L217 `toStrategyBar(k, req.period, extSecurityId, undefined, req.securityCode)`、L244 `toStrategyBar(k, ctxPeriod, undefined, undefined, securityCode)`。 |
| `tools/strategy-dev/server.ts` | `toStrategyBar` (L274-301) | 提升 `const resolvedSecurityCode = securityCode \|\| rawK.symbol \|\| DEFAULT_DEV_SECURITY_CODE;`；L283 使用 `securityCode: resolvedSecurityCode`；L287-290 四处改为 `KPriceProjector(rawK.open/high/low/close, { securityCode: resolvedSecurityCode })`。 |
| `libs/contracts/src/realtime/realtime-candle-redis.contract.ts` | `decodeRealtimeClosedCandleRecordV1` (L109-134) | **不做生产代码改动**：L115-119 对 `o/h/l/c` 仅校验 `typeof === 'number' && Number.isFinite(...)`，已原生支持 3–4 位小数。 |
| `libs/market-data/README.md` | L11, L49 | 更新文档中的 `DECIMAL(20,2)` / `toFixed(2)` 描述为 `DECIMAL(20,4)` 与按证券类型精度门控。 |

### 4.4 配套测试文件

- **`libs/market-data/src/k-price-projector.spec.ts`**：
  - 保留全部存量冻结用例（含 `MAX_DECIMAL_PRICE = 999999999999999999.99` clamp）。
  - 新增用例：
    1. 缺省 `options` 无损保留 3–4 位小数：`'0.501'` → `0.501`、`'0.5010'` → `0.501`、`'1.2345'` → `1.2345`、`'10.5000'` → `10.5`。
    2. 显式传入 ETF `securityCode`（`'510300.SH'`、`'520500.SH'`、`'159915.SZ'`）保留 `'0.501'` 与 `'1.2345'`。
    3. 显式传入股票/指数 `securityCode`（`'600519.SH'`、`'000001.SH'`）：`'10.5000'` → `10.5`、`'10.556'` → `10.56`。
- **`libs/market-data/src/source-mapping.guard.spec.ts`**：
  - 新增用例：验证 `[kRow(DataSource.QMT)].map(mapKToStrategyBar)` 不会因数组下标 `0` 报错，且显式调用 `mapKToStrategyBar(etfKRow, { securityCode: '520500.SH' })` 时透传 `securityCode` 并无损保留 4 位小数（`'1.2345'` → `1.2345`）。
- **`libs/contracts/src/realtime/realtime-candle-redis.contract.spec.ts`**：
  - 新增用例：构造 `{ ...record, o: 0.501, h: 0.525, l: 0.498, c: 1.2345 }`，验证经 `JSON.parse(JSON.stringify(etfRecord))` 后通过 `decodeRealtimeClosedCandleRecordV1` 无损返回原值。

---

## 5. S0-03：`OpenCandleAggregator.toSealed()` 按证券类型定点封存

### 5.1 改动文件：`apps/mist/src/realtime/candle/open-candle-aggregator.ts`

- **行号与目标位置**：顶层 import（L1-18）与 `toSealed(state: OpenCandleState)`（L607-666）。
- **精准导入（满足边界守卫）**：

```ts
import { isEtfSecurity } from '@app/market-data/price-limit.util';
```

- **顶层常量定义（全部使用，满足 `check:magic` 与 `noUnusedLocals`）**：

```ts
const DEFAULT_SEALED_PRICE_SCALE = 2;
const ETF_SEALED_PRICE_SCALE = 3;
const DEFAULT_SEALED_PRICE_FACTOR = 100;
const ETF_SEALED_PRICE_FACTOR = 1_000;
const SEALED_PRICE_MICRO_SCALE = 1_000_000;
const DEFAULT_SEALED_MICRO_DIVISOR = 10_000n;
const ETF_SEALED_MICRO_DIVISOR = 1_000n;
const HALF_UP_DIVISOR = 2n;
```

- **`roundToPriceScale` 唯一确定实现（BigInt half-up，与 `Decimal8.roundToScale` 舍入语义完全一致，无 IEEE-754 尾差）**：

```ts
function roundToPriceScale(value: number, isEtf: boolean): number {
  const scaledMicro = BigInt(Math.round(value * SEALED_PRICE_MICRO_SCALE));
  const divisor = isEtf
    ? ETF_SEALED_MICRO_DIVISOR
    : DEFAULT_SEALED_MICRO_DIVISOR;
  const factor = isEtf ? ETF_SEALED_PRICE_FACTOR : DEFAULT_SEALED_PRICE_FACTOR;
  const roundedUnits = (scaledMicro + divisor / HALF_UP_DIVISOR) / divisor;
  return Number(roundedUnits) / factor;
}
```

- **`toSealed(state: OpenCandleState)` 精确改动（L607-666）**：
  1. 在函数开头计算 `const isEtf = isEtfSecurity(state.providerSymbol);` 与 `const priceScale = isEtf ? ETF_SEALED_PRICE_SCALE : DEFAULT_SEALED_PRICE_SCALE;`。
  2. L626 改为：
     ```ts
     const vwapScaled = amount.divideRoundHalfUp(volume).roundToScale(priceScale);
     const vwap = Number(vwapScaled.formatCanonical());
     ```
  3. 删除 L636 的 `toCents`，L646-649 改为：
     ```ts
     open: roundToPriceScale(state.open, isEtf),
     high: roundToPriceScale(high, isEtf),
     low: roundToPriceScale(low, isEtf),
     close: roundToPriceScale(state.close, isEtf),
     ```
  4. 更新 L616-618 与 L633-635 注释，写明：股票/指数按 2 位定点（分，`v * 100` 为整数），ETF 按 3 位定点（厘，`v * 1000` 为整数），均使用 half-up 舍入。

### 5.2 配套测试文件

- **`apps/mist/src/realtime/candle/open-candle-aggregator.spec.ts`**：
  - L5-16 `snap()` 辅助函数新增可选参数 `providerSymbol?: string`（默认保持 `'600030.SH'`）。
  - 保留 L699-720 对 `000001.SH` 的 2 位定点断言不动。
  - 在 `describe('toSealed VWAP bound correction')` 末尾新增 2 个 ETF 3 位定点用例：
    1. ETF OHLC 3 位保留与第 4 位 half-up 舍入：以 `providerSymbol: '520500.SH'` 传入 `open: 0.501, high: 0.518, low: 0.499, close: 0.5015`，断言封存结果为 `open: 0.501, high: 0.518, low: 0.499, close: 0.502`，且全部满足 `Math.abs(v * 1000 - Math.round(v * 1000)) < 1e-9`。
    2. ETF VWAP 3 位精确钳位：以 `providerSymbol: '510300.SH'`、`high: 0.515, low: 0.505, volumeDelta: '10000', amountDelta: '5186'`（VWAP = `0.5186` → half-up 3 位 `0.519`），断言 `sealed.high === 0.519`、`sealed.low === 0.505`。
- **`apps/mist/src/realtime/candle/fixed-point-candle-contract.spec.ts`**：
  - 将 L39-48 扩展为：
    ```ts
    function assertScaleExact(
      sealed: { open: number; high: number; low: number; close: number },
      factor: 100 | 1_000,
    ): void {
      for (const value of [sealed.open, sealed.high, sealed.low, sealed.close]) {
        expect(Math.abs(value * factor - Math.round(value * factor))).toBeLessThan(
          1e-9,
        );
      }
    }

    function assertCentsExact(sealed: {
      open: number;
      high: number;
      low: number;
      close: number;
    }): void {
      assertScaleExact(sealed, 100);
    }
    ```
  - 新增 2 个完整链路 ETF 契约用例：
    1. **TDX ETF 3 位精度封存**：使用 `520500.SH` 原始 TDX 帧（`Now: 0.501`）经 `convertTdxNativeSnapshot → OpenCandleAggregator → freezeCandidate`，断言 `assertScaleExact(sealed!, 1_000)` 且 `open/high/low/close === 0.501`。
    2. **QMT ETF 3 位精度与 VWAP 钳位**：使用 `159915.SZ` 两帧 QMT 快照（`lastPrice: 1.234`，区间 `volumeDelta = 1_000_000` 股、`amountDelta = '1238600'` 元 → VWAP = `1.2386` → `Decimal8.roundToScale(3)` 得 `1.239`），断言 `sealed!.high === 1.239`、`sealed!.open === 1.234`、`assertScaleExact(sealed!, 1_000)`。

---

## 6. 影响面与兼容性矩阵

| 模块 / 守卫 | 兼容性结论 |
| :--- | :--- |
| 9 组 `libs/strategy/src/trading/__fixtures__/*.json` 黄金回放 | 全为 `000001`（非 ETF），零变化。 |
| `realtime-live-snapshot.fixtures.ts` 实盘样本回放 | 全为 `600030.SH` 与 `000001.SH`（非 ETF），继续 2 位封存，零变化。 |
| `realtime-candle-sink-boundary.guard.spec.ts` | `open-candle-aggregator.ts` 精准引入 `@app/market-data/price-limit.util`，零 TypeORM/strategy 引用，直接通过。 |
| `pnpm run check:magic` | 所有新增数值均声明为顶层全大写 `const`，零违规。 |
| `mist-alpha-private` | Stage 0 冻结不修改；其内联 `dist/index.js` 待 Stage 2 解冻后统一升级。 |
