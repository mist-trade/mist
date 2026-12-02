# Proposal: Production Cross-Language & Realtime Pipeline Hardening (Package B: P0-3, P0-4, P0-5, P1-1, P1-2, P1-3)

## Why

The full-repository cross-language performance audit surfaced six production-path bottlenecks and reliability defects across the Node.js ↔ Rust (`nodejs-polars`) N-API boundary, Node.js ↔ Python (`mist-datasource`) HTTP/WebSocket bridge, MySQL persistence, synchronous filesystem I/O, and multi-channel alert fan-out: redundant per-channel MACD FFI recomputation in Chan BSP / visualization, unthrottled Rayon thread pools risking CPU oversubscription and OOM inside containers, multi-symbol QMT WebSocket frame dropping caused by `return;` inside the symbol loop, N+1 HTTP/SQL loops during 09:00 ex-dividend inspection and 09:05 pre-market health checks, redundant Polars round-trips in bar-series integrity and comprehensive risk evaluation, and blocking sync disk writes / non-isolated alert fan-out.

With Package A (`stage1-panel-and-research-perf`) merged to `master`, Package B (`prod-cross-lang-hardening`) isolates and resolves all six production/realtime hardening items on branch `fix/cross-lang-prod-hardening` with strict numerical parity (`< 1e-12` on floats, zero signal drift across realtime/backtest/simulation), zero modifications to frozen `mist-alpha-private/`, and zero relaxation of any architecture boundary guard.

## What Changes

Deliver six strictly scoped, zero-drift production hardening workstreams inside `mist/`:

- **P0-3 (Eliminate Redundant MACD FFI & Eager Seed Acceleration + Visual Rate Limiting)**:
  - Optimize `computePolarsEma` in `libs/indicators/src/classic/macd.ts` to compute the initial SMA seed via Polars native eager `s.slice(0, period).mean()` instead of full-column `rollingMean(period).toArray()[period - 1]` and pass `Float64Array` directly to eliminate `.cast(pl.Float64)` while staying 100% Polars-backed (`< 1e-12` error).
  - Add optional backward-compatible `precomputedMacd?: MacdSeriesResult` and pre-extracted `kTimes?: readonly Date[]` parameters to `computeChanUnitForces` and `checkZhongshuZeroRetracement` in `libs/indicators/src/force/force.ts` (zero Polars type leakage).
  - Compute `computeMacdSeries` once per bar in `ChanBspFactorPlugin` (`libs/strategy/src/factor/plugins/chan-bsp.plugin.ts`) and once per request in `ChanVisualAdapter.convert` (`libs/visual-command/src/adapters/chan-visual.adapter.ts`), sharing the result across bi/duan force and zero-retracement checks.
  - Add `@Throttle` rate limiting to `GET /v1/visual/commands` in `apps/mist/src/visual/visual.controller.ts`.
- **P0-4 (Container & Runtime Thread/Memory Governance + Production Swagger Guard)**:
  - Standardize runtime thread and heap limits across `Dockerfile`, `docker-compose.yml`, and `.env.example`: online services (`mist-backend`, `signal`, `notification`) default to `POLARS_MAX_THREADS=1`, `RAYON_NUM_THREADS=1`, `UV_THREADPOOL_SIZE=8`; offline `backtest` overrides `POLARS_MAX_THREADS=4`; declare explicit container CPU/memory quotas and `--max-old-space-size`; extend `apps/mist/src/docker-runtime-config.spec.ts` to pin these invariants.
  - Guard Swagger OpenAPI document generation and `/api-docs` mounting in `apps/mist/src/main.ts` so it initializes only when `NODE_ENV !== 'production'`.
- **P0-5 (Fix QMT Multi-Symbol WS Frame Drop Defect & Tick Allocation Hygiene)**:
  - Replace three `return;` statements inside the per-symbol loop of `QmtRealtimeClient.handleSnapshot` (`apps/mist/src/sources/qmt/realtime/realtime.client.ts`) with `continue;` so an invalid, unauthorized, or converter-failing symbol never drops subsequent valid symbols in the same frame; wire `QMT_WS_HEARTBEAT_INTERVAL_MS` from `ConfigService` (matching `TdxRealtimeClient`).
  - Tighten WebSocket client options in both QMT and TDX realtime clients to `{ maxPayload: 1_048_576, perMessageDeflate: false }` and guard `Object.keys().sort()` debug formatting behind debug-level checks.
  - Remove redundant deep `structuredClone(input.native)` on freshly `JSON.parse()`d objects in `convertTdxNativeSnapshot` and `convertQmtNativeSnapshot`, and add regression tests for multi-symbol error isolation.
- **P1-1 (Eliminate Datasource N+1 HTTP/SQL Loops, Pool/Payload Hardening & Chunked Extension Upserts)**:
  - Add `QmtSource.fetchPreCloseBatch` (50 symbols/batch over existing `/v1/bars/query` `stock_list` contract) and refactor `PreMarketInspectionService.runDividendCheck` to batch-query MySQL previous closes, batch-fetch QMT pre-closes, tighten ex-dividend intraday refresh windows, and cap refresh concurrency at 2; deduplicate TDX/QMT/Signal `/health` probes to 1 request per service per `runInspection`; add `AbortSignal.timeout(10_000)` and non-2xx body drain/cancel to `postFeishuPost`.
  - Configure `UtilsService.createAxiosInstance` (`libs/utils/src/utils.service.ts`) with an explicit keep-alive `http.Agent` (`keepAlive: true, maxSockets: 16, maxFreeSockets: 8, keepAliveMsecs: 1000`), `maxContentLength`/`maxBodyLength` (20 MB), and a single retry on `ECONNRESET`/`EPIPE` for idempotent `/v1/bars/query` calls.
  - Configure `express.json({ limit: '5mb' })` in `apps/mist/src/main.ts` so 30-day 5m `push-bars` payloads never trigger HTTP 413.
  - Chunk `KExtensionTdx` and `KExtensionEf` upserts in `TdxSource.saveK` and `EastMoneySource.saveK` at 500 rows, matching `QmtSource.saveK`.
- **P1-2 (Fuse Redundant Polars Round-Trips in Integrity Validation & Comprehensive Risk Performance)**:
  - Refactor `validateBarSeriesWithPolars` (`libs/indicators/src/integrity/bar-series-integrity.ts`) to pack all 5 columns in a single TypedArray pass and fuse all 4 `df.select().rows()` calls into one `df.select(...)`, strictly preserving failure reason precedence.
  - Refactor `computeComprehensiveRiskPerformance` (`libs/indicators/src/risk-performance/risk-performance.ts`) into 2 fused Polars plans (1 NAV/returns plan + 1 closed-trades plan) and expose/pass `dailyReturns` to `StressTestingSuiteOrchestrator` (`libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts`) so daily returns are not recomputed, maintaining 100% Polars execution and `< 1e-12` numerical parity.
- **P1-3 (Full-Month Trading-Day Cache, Async Atomic Checkpoints, Plugin Scan Cache & Alert Channel Isolation)**:
  - Upgrade `TimezoneService` (`libs/timezone/src/timezone.service.ts`) to populate the full SZSE month into a 24h TTL cache on first fetch and deduplicate concurrent same-`yearMonth` lookups via an in-flight single-flight `Map`.
  - Convert `SyncCheckpointManager` (`apps/mist/src/collector/helpers/sync-checkpoint.manager.ts`) persistence to async `fs.promises.writeFile` + unique `.tmp.${process.pid}.${nonce}` atomic rename over a serialized write queue with graceful flush support.
  - Add process-level entry-file resolution caching to `ExternalFactorPluginLoader.resolveEntryFiles()` (`libs/strategy/src/factor/external-plugin-loader.ts`), invalidated on `setCustomPaths` and `resetConfiguration`.
  - Refactor `OoAlertDeliveryWorker.dispatch()` (`apps/notification/src/oo-alert/oo-alert-delivery.worker.ts`) to use `Promise.allSettled` for parallel channel isolation, and validate `res.ok` before `res.json()` across `WeComChannelAdapter`, `FeishuChannelAdapter`, and `QqChannelAdapter`.

## Capabilities

### New Capabilities

<!-- None: Package B refines reliability, performance, and runtime hardening contracts within existing capabilities. -->

### Modified Capabilities

- `indicators-core`: Polars eager-seed EMA + `Float64Array` input in MACD, optional precomputed MACD/timestamp sharing in Chan force and zero-retracement helpers, single-select TypedArray bar-series integrity fusion, and 2-plan Polars fusion with `dailyReturns` reuse in comprehensive risk performance.
- `native-terminal-visualization`: Single-pass MACD sharing in `ChanVisualAdapter.convert` and `@Throttle` rate limiting on `GET /v1/visual/commands`.
- `factor-plugin-contract`: Single-pass MACD sharing per bar in `ChanBspFactorPlugin` and process-level cached entry-file discovery in `ExternalFactorPluginLoader` with deterministic invalidation.
- `backend-container-image`: Online/offline Polars/Rayon/libuv thread governance, container CPU/memory quotas and V8 `--max-old-space-size`, non-production-only Swagger bootstrap, and `5mb` Express JSON body limit.
- `realtime-market-data-ingress`: Multi-symbol QMT snapshot loop isolation (`continue;`), `QMT_WS_HEARTBEAT_INTERVAL_MS` wiring, bounded WS payload/compression options, debug-only key sorting, and elimination of redundant `structuredClone` in native snapshot converters.
- `backend-datasource-integration`: Batched 50-symbol QMT `fetchPreCloseBatch`, tightened intraday refresh chunking, pooled keep-alive Axios transport with 20 MB size guards and 1-shot idempotent `/v1/bars/query` `ECONNRESET`/`EPIPE` retry, and 500-row chunked extension upserts for TDX and EastMoney.
- `pre-market-health-inspection`: Batched MySQL/QMT ex-dividend inspection with concurrency-2 refresh, per-run `/health` probe deduplication, Feishu webhook 10s timeout + error body disposal, 24h full-month + single-flight SZSE trading-day caching, and async atomic serialized checkpoint persistence.
- `strategy-notification-delivery`: `Promise.allSettled` channel isolation in OO alert dispatch and `res.ok` HTTP status guards prior to JSON parsing in WeCom, Feishu, and QQ adapters.

## Non-goals

- Zero modifications to frozen `mist-alpha-private/` or Package A research modules (`libs/market-data/src/panel/**`, `libs/strategy/src/research/sector-ignition/**`).
- Zero database schema changes or new SQL migrations.
- Zero breaking changes to public REST routes, response envelopes, or existing single-symbol `QmtSource.fetchPreClose` / `computeChanUnitForces` / `checkZhongshuZeroRetracement` callers.
- Zero relaxation of any `*guard.spec.ts` boundary/homogeneity/retirement guard or `check:magic` rule.

## Impact

- Planned implementation targets (deferred to `/opsx:apply`, executed in two independent batches):
  - **Batch 1 (Polars Core + Realtime WS + Container Governance)**: `libs/indicators/src/classic/macd.ts`, `libs/indicators/src/force/force.ts`, `libs/indicators/src/integrity/bar-series-integrity.ts`, `libs/indicators/src/risk-performance/{risk-performance.types.ts,risk-performance.ts}`, `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts`, `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts`, `libs/visual-command/src/adapters/chan-visual.adapter.ts`, `apps/mist/src/visual/visual.controller.ts`, `apps/mist/src/sources/qmt/realtime/{realtime.client.ts,native-snapshot.converter.ts}`, `apps/mist/src/sources/tdx/realtime/{realtime.client.ts,native-snapshot.converter.ts}`, `apps/mist/src/sources/constants.ts`, `apps/mist/src/main.ts`, `Dockerfile`, `docker-compose.yml`, `.env.example`, and corresponding `*.spec.ts` files.
  - **Batch 2 (Cross-Process HTTP/SQL + Async I/O + Caching + Alert Isolation)**: `apps/mist/src/sources/qmt/qmt-source.service.ts`, `apps/mist/src/sources/tdx/tdx-source.service.ts`, `apps/mist/src/sources/east-money/east-money-source.service.ts`, `apps/mist/src/inspection/{pre-market-inspection.constants.ts,pre-market-inspection.service.ts}`, `libs/utils/src/utils.service.ts`, `libs/timezone/src/timezone.service.ts`, `apps/mist/src/collector/helpers/sync-checkpoint.manager.ts`, `libs/strategy/src/factor/external-plugin-loader.ts`, `apps/notification/src/oo-alert/oo-alert-delivery.worker.ts`, `apps/notification/src/channels/{wechat,feishu,qq}.channel-adapter.ts`, and corresponding `*.spec.ts` files.
- Verified via `pnpm run typecheck`, `pnpm run lint:check`, `pnpm run check:magic`, `pnpm run ci:contracts`, `pnpm run test:parity` (plus 3-lane homogeneity guard), `pnpm run test:ci`, `pnpm run test:coverage`, and Chan/indicator micro-benchmarks.
