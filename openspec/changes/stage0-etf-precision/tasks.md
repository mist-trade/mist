# Tasks: Stage 0 ETF Precision & 52-Segment Coverage (P0-4)

> 执行顺序严格锁定为 **`S0-04 → S0-01 → S0-02 → S0-03`**。所有命令均在 `/Users/moyui/sean/mist/mist` 目录下执行；严禁修改 `mist-alpha-private/`。

## 1. S0-04：`price-limit.util.ts` 52 段 ETF 正则与 3 位 BigInt Half-Up 涨跌停
- [ ] 1.1 在 `libs/market-data/src/price-limit.util.ts`（L9、L21）将 `ETF_SECURITY_PATTERN` 扩展为 `/^(51\d|52\d|56\d|58[89]|159)\d{3}$/` 并同步更新 `isEtfSecurity` JSDoc。
- [ ] 1.2 在 `libs/market-data/src/price-limit.util.ts`（L72-84）新增顶层大写常量（`DEFAULT_PRICE_LIMIT_FACTOR`、`ETF_PRICE_LIMIT_FACTOR`、`PRICE_LIMIT_INPUT_SCALE`、`PRICE_LIMIT_RATIO_SCALE`、`DEFAULT_PRICE_LIMIT_DIVISOR`、`ETF_PRICE_LIMIT_DIVISOR`、`HALF_UP_DIVISOR`）与 `roundPriceLimitHalfUp()`，改造 `calculatePriceLimits()` 对 ETF 按 3 位、对非 ETF 按 2 位精确 half-up 取整；保持 `getPriceLimitRatio()` 不变。
- [ ] 1.3 在 `libs/market-data/src/price-limit.util.spec.ts` 补充 `520000`/`520500.SH`/`520880.SH`/`529000` 正例与 `500001`/`530001` 负例，补充 `0.501` / `0.565`（IEEE-754 关键回归：`0.622 / 0.509`） / `1.234` / `1.500` 的 ETF 涨跌停边界及一字涨跌停精确判定用例。
- [ ] 1.4 在 `libs/strategy/src/trading/fees.spec.ts` 补充 `'520500.SH'` 卖出 `stampDutyLi === 0n` 回归用例。
- [ ] 1.5 运行 S0-04 验收门禁：
  ```bash
  pnpm exec jest --runInBand --watchman=false \
    libs/market-data/src/price-limit.util.spec.ts \
    libs/strategy/src/trading/fees.spec.ts \
    libs/strategy/src/execution/simulated-broker.spec.ts \
    libs/strategy/src/trading/golden.spec.ts
  ```

## 2. S0-01：MySQL `k` 表价格列扩容为 `DECIMAL(20,4)` 与安全门禁对齐
- [ ] 2.1 新增前向迁移文件 `deploy/database/migrations/040_expand_k_price_decimal4.sql`，将 `k.(open, high, low, close)` 扩容为 `decimal(20,4) NOT NULL` 并保留原有中文 `COMMENT`。
- [ ] 2.2 更新 `libs/shared-data/src/entities/k.entity.ts`（L58、L66、L74、L82），将 `open`/`high`/`low`/`close` 四个 `@Column` 的 `scale` 从 `2` 改为 `4`。
- [ ] 2.3 在 `deploy/database/migrations/README.md` 末尾补充 `## 040 — expand_k_price_decimal4` 迁移说明与维护窗口提示。
- [ ] 2.4 在 `apps/mist/src/database-schema-safety.spec.ts` 新增迁移 `040` 与 `k.entity.ts` 4 列 `DECIMAL(20,4)` 对齐校验用例。
- [ ] 2.5 在 `apps/mist/src/k-decimal.mysql.spec.ts` 新增 `k` 表 OHLC `decimal(20,4) NO` 列元数据断言及临时表 4 位小数往返测试（`'0.5010'`、`'1.2345'`、`'3900.0000'`、`'0.0000'`）。
- [ ] 2.6 运行 S0-01 验收门禁：
  ```bash
  pnpm exec jest --runInBand --watchman=false \
    apps/mist/src/database-schema-safety.spec.ts \
    libs/shared-data/src/entities/k.entity.spec.ts \
    libs/shared-data/src/entities/managed-column-naming.spec.ts

  # 有测试 MySQL 实例且已应用 040 迁移时执行：
  MIST_TEST_MYSQL_URL="mysql://<user>:<pass>@<host>:<port>/<db>" \
    pnpm exec jest --runInBand --watchman=false apps/mist/src/k-decimal.mysql.spec.ts
  ```

## 3. S0-02：`KPriceProjector` / `k-strategy-bar-mapper` 3–4 位精度放开与 Redis 契约回归
- [ ] 3.1 重构 `libs/market-data/src/k-price-projector.ts`（L1-62）：放宽 `MYSQL_FIXED_SCALE_PRICE` 为 `/^(?:0|[1-9][0-9]{0,17})\.[0-9]{2,4}$/`，保持 `MAX_DECIMAL_PRICE = 999999999999999999.99`，新增 `KPriceProjectorOptions`（缺省按 4 位无损，显式传 `securityCode` 时 ETF 4 位 / 非 ETF 2 位），使用顶层大写常量满足 `check:magic`。
- [ ] 3.2 更新 `libs/market-data/src/k-strategy-bar-mapper.ts`（L57-98）：`createCanonicalStrategyBar` 向 `KPriceProjector` 透传 `{ securityCode: input.securityCode }`；`mapKToStrategyBar(k, options?)` 新增 `MapKToStrategyBarOptions` 并以 `typeof options === 'object' && options !== null` 防御 `.map(mapKToStrategyBar)` 误传下标。
- [ ] 3.3 更新 `libs/market-data/src/index.ts`（L1-2、L25-29）导出 `KPriceProjectorOptions`、`StrategyPriceScale`、`MapKToStrategyBarOptions`。
- [ ] 3.4 更新 `libs/market-data/src/market-data-pipeline.ts`（L44-105、L67、L154）：`mapKToStrategyBarInternal` 提取 `k.security?.code` 透传给 `KPriceProjector` 并回填至返回的 `StrategyBar`。
- [ ] 3.5 更新 `apps/backtest/src/backtest-market-data.adapter.ts`（L100、L148），在 `loadReplayWindow` / `readReplayPage` 的 provider 分支调用 `mapKToStrategyBar(row, { securityCode: criteria.securityCode })`。
- [ ] 3.6 更新 `tools/strategy-dev/runner.ts`（L94-119 及 L184、L197、L217、L244）与 `tools/strategy-dev/server.ts`（L274-301），向 `KPriceProjector` 与 `StrategyBar` 透传 `securityCode`；同步更新 `libs/market-data/README.md`（L11、L49）。
- [ ] 3.7 补充单测：`libs/market-data/src/k-price-projector.spec.ts` 新增 `0.501` / `0.5010` / `1.2345` / `10.5000` 及分证券类型门控用例；`libs/market-data/src/source-mapping.guard.spec.ts` 新增 `.map(mapKToStrategyBar)` 防下标误传与 `520500.SH` 4 位透传用例；`libs/contracts/src/realtime/realtime-candle-redis.contract.spec.ts` 新增 3–4 位小数 JSON 往返解码用例（不改契约生产代码）。
- [ ] 3.8 运行 S0-02 验收门禁：
  ```bash
  pnpm exec jest --runInBand --watchman=false \
    libs/market-data/src/k-price-projector.spec.ts \
    libs/market-data/src/market-data-pipeline.spec.ts \
    libs/market-data/src/source-mapping.guard.spec.ts \
    libs/contracts/src/realtime/realtime-candle-redis.contract.spec.ts \
    apps/backtest/src/backtest-market-data.adapter.spec.ts \
    apps/signal/src/realtime/signal-strategy-market-data.adapter.spec.ts \
    apps/mist/src/indicator/indicator.service.spec.ts
  ```

## 4. S0-03：`OpenCandleAggregator.toSealed()` 按证券类型定点封存
- [ ] 4.1 在 `apps/mist/src/realtime/candle/open-candle-aggregator.ts` 从 `@app/market-data/price-limit.util` 精准导入 `isEtfSecurity`，定义顶层大写定点常量（`DEFAULT_SEALED_PRICE_SCALE`、`ETF_SEALED_PRICE_SCALE`、`DEFAULT_SEALED_PRICE_FACTOR`、`ETF_SEALED_PRICE_FACTOR`、`SEALED_PRICE_MICRO_SCALE`、`DEFAULT_SEALED_MICRO_DIVISOR`、`ETF_SEALED_MICRO_DIVISOR`、`HALF_UP_DIVISOR`）与 BigInt half-up `roundToPriceScale(value, isEtf)`。
- [ ] 4.2 改造 `toSealed(state)`（L607-666）：根据 `isEtfSecurity(state.providerSymbol)` 路由 VWAP `roundToScale(priceScale)`（ETF 为 `3`、非 ETF 为 `2`）并将 `open/high/low/close` 改为 `roundToPriceScale(..., isEtf)`，删除硬编码的 `vwapCents` / `toCents`。
- [ ] 4.3 更新 `apps/mist/src/realtime/candle/open-candle-aggregator.spec.ts`：`snap()` 增加可选 `providerSymbol`，新增 `520500.SH` 3 位 OHLC 封存与 `510300.SH` 3 位 VWAP 钳位用例（保持 `000001.SH` 2 位断言不动）。
- [ ] 4.4 更新 `apps/mist/src/realtime/candle/fixed-point-candle-contract.spec.ts`：引入 `assertScaleExact(sealed, 100 | 1_000)`，新增 TDX `520500.SH`（`0.501`）与 QMT `159915.SZ`（`1.234` + 3 位 VWAP 钳位）全链路契约用例。
- [ ] 4.5 运行 S0-03 验收门禁：
  ```bash
  pnpm exec jest --runInBand --watchman=false \
    apps/mist/src/realtime/candle/open-candle-aggregator.spec.ts \
    apps/mist/src/realtime/candle/fixed-point-candle-contract.spec.ts \
    apps/mist/src/realtime/candle/candle-finalizer.spec.ts \
    apps/mist/src/realtime/candle/realtime-live-sample-replay.spec.ts \
    apps/mist/src/realtime/realtime-candle-sink-boundary.guard.spec.ts \
    apps/signal/src/realtime/realtime-live-snapshot-shadow-replay.spec.ts
  ```

## 5. 全量交付收口门禁（S0-04 ~ S0-03 全部完成后执行）
- [ ] 5.1 执行全仓静态检查、魔法数字守卫、跨仓契约门禁与完整单测套件：
  ```bash
  pnpm run typecheck
  pnpm run lint:check
  pnpm run check:magic
  pnpm run ci:contracts
  pnpm run test:ci
  ```
