# Change: Stage 0 ETF Precision & 52-Segment Coverage (P0-4)

## Why
A-share exchange-traded ETFs trade at a 0.001 CNY tick (3 decimals), and forward-ratio adjusted historical ETF bars require up to 4 decimals. In the current `mist` repository, four hardcoded 2-decimal / regex bottlenecks (v1.6 P0-4) corrupt ETF prices, stop-loss checks, one-word limit detection, and stamp-duty exemptions:
1. `libs/market-data/src/price-limit.util.ts` omits the `52xxxx` ETF prefix (causing Hong Kong Connect ETFs like `520xxx.SH` to be charged 0.05% stamp duty on sell) and rounds all `calculatePriceLimits()` outputs to 2 decimals with binary float multiplication.
2. `k` table (`libs/shared-data/src/entities/k.entity.ts`) stores `open/high/low/close` as `DECIMAL(20,2)`, truncating every 3rd/4th decimal at persistence.
3. `KPriceProjector` (`libs/market-data/src/k-price-projector.ts`) locks its canonical regex to `.[0-9]{2}$` and silently rounds lenient inputs via `toFixed(2)`; several mapping callers omit `securityCode`.
4. `OpenCandleAggregator.toSealed()` (`apps/mist/src/realtime/candle/open-candle-aggregator.ts`) hardcodes `roundToScale(2)` for VWAP and `Math.round(v * 100) / 100` for OHLC, truncating live ETF ticks before Redis commit.

## What Changes
Execute P0-4 atomically in strict dependency order **`S0-04 → S0-01 → S0-02 → S0-03`**:
- **S0-04 (Price Limit & ETF Pattern)**: Expand `ETF_SECURITY_PATTERN` to include `52\d`, upgrade `calculatePriceLimits()` to deterministic `BigInt` half-up rounding (3 decimals for ETFs, 2 decimals for stocks/indices), and add `520xxx.SH` stamp-duty exemption and 0.5–1.5 CNY ETF limit tests.
- **S0-01 (MySQL Schema & Entity)**: Add forward-only migration `deploy/database/migrations/040_expand_k_price_decimal4.sql` widening `k.(open, high, low, close)` to `DECIMAL(20,4) NOT NULL`, align `K` entity `@Column` metadata (`scale: 4`), and add static + real-MySQL schema gates.
- **S0-02 (Market Data Projection & Redis Contract Verification)**: Widen `MYSQL_FIXED_SCALE_PRICE` to 2–4 decimals, add security-aware `KPriceProjector(value, options?)` (preserving `MAX_DECIMAL_PRICE = 999999999999999999.99` and lossless 4-decimal default when `securityCode` is omitted), make `mapKToStrategyBar(k, options?)` safe against `Array.prototype.map` index passing, propagate `securityCode` across `k-strategy-bar-mapper.ts`, `market-data-pipeline.ts`, `backtest-market-data.adapter.ts`, `tools/strategy-dev/runner.ts`, and `tools/strategy-dev/server.ts`, and add 3–4 decimal regression tests on `RealtimeClosedCandleRecordV1`.
- **S0-03 (Realtime Candle Sealing)**: Refactor `OpenCandleAggregator.toSealed()` to resolve ETF precision via `isEtfSecurity(state.providerSymbol)` (imported cleanly from `@app/market-data/price-limit.util`), applying deterministic `BigInt` half-up rounding at scale 3 for ETFs and scale 2 for stocks/indices across OHLC and VWAP, with TDX/QMT ETF contract tests.

## Non-goals
- Do **not** modify the frozen proprietary repository `mist-alpha-private` (Stage 0 freeze rule).
- Do **not** alter `getPriceLimitRatio()` for 20% STAR/ChiNext ETFs (`588xxx` / selected `159xxx`); that requires per-security metadata and is deferred out of S0-04.
- Do **not** add an `ETF` member to `SecurityType` enum or alter the `securities` table schema.
- Do **not** modify `libs/contracts/src/realtime/realtime-candle-redis.contract.ts` runtime code (already preserves finite 3–4 decimal numbers); only add regression tests.
- Do **not** lower `KPriceProjector`'s `MAX_DECIMAL_PRICE` clamp constant below `999999999999999999.99` (preserves frozen boundary tests).

## Impact
- Affected specs: `trading-engine`, `database-schema-safety`, `market-data-pipeline`, `realtime-market-data-ingress`
- Existing stock/index unit tests, live snapshot fixtures (`600030.SH`, `000001.SH`, `300502.SZ`), and all 9 `libs/strategy/src/trading/__fixtures__/*.json` golden scenarios remain bit-identical.
- Production DDL deployment of migration `040` widens `k` decimal storage width (`ALGORITHM=COPY`) and must run in an off-hours maintenance window with >= 1x `k` table free disk headroom.
