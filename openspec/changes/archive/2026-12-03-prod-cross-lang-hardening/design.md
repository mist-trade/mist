# Design: Production Cross-Language & Realtime Pipeline Hardening (Package B)

## Context

See `proposal.md` for full motivation and scope. Package B hardens six production/realtime cross-language paths on branch `fix/cross-lang-prod-hardening` without touching frozen `mist-alpha-private/`, Package A research code, or database schemas.

### Pre-Design Codebase Verification Findings (Mandatory Invariants)

Before locking the technical decisions below, four existing implementation and test contracts were verified read-only:

1. **QMT `/v1/bars/query` Multi-Symbol Contract (`apps/mist/src/sources/qmt/qmt-source.service.ts`, `types.ts`, `qmt-source.service.spec.ts`)**:
   - Request body sends `stock_list: string[]`, `period: '1d'`, `start_time`/`end_time` (`yyyyMMdd` for `Period.DAY`), `count: -1`, `dividend_type: 'front_ratio'`, `fill_data: false`, `include_raw: false`, `fields: QMT_DEFAULT_FIELDS`.
   - Response is `QmtEnvelope<QmtBarsResponseData>` where `envelope.data.marketData` is `Record<string, QmtSymbolMarketData>` keyed by each provider `formatCode` in `stock_list`. `mapSymbolMarketData` parses each symbol's columnar dictionary (`open`, `high`, `low`, `close`, `volume`, `amount`, `stime`/`time`, `preClose`, `openInterest`, `suspendFlag`, `settle`).
   - Existing `qmt-source.service.spec.ts` currently asserts `90`-day (`Period.ONE_MIN`) and `365`-day (`Period.FIVE_MIN`) chunk windows in `refreshHistoricalFrontRatio`; tightening windows to `30` days (`1m`) and `180` days (other intraday) requires updating those two window-count test expectations in lockstep.
2. **Docker Runtime & CI Contract Assertions (`apps/mist/src/docker-runtime-config.spec.ts`, `Dockerfile`, `docker-compose.yml`, `.env.example`, `tools/test-ci-contracts.mjs`)**:
   - `docker-runtime-config.spec.ts` asserts non-root `app` user before `ENTRYPOINT`, single builder `node_modules` copy, configurable `NPM_REGISTRY`, `docker-entrypoint.sh` strict shell, and zero references to retired `mcp-server` or port `8009`.
   - `docker-compose.yml` currently defines only the `mist` (`mist-backend`) service. Adding `signal`, `notification`, and an `offline`-profiled `backtest` service with explicit thread/heap/CPU/memory settings preserves all existing assertions while encoding production governance in version control.
   - `tools/test-ci-contracts.mjs` (`assertBackendHttpConfigHygiene`) enforces exact regexes on `libs/utils/src/utils.service.ts`:
     - `import axios, { AxiosInstance } from 'axios'` MUST remain verbatim on its own line (any extra Axios types MUST be imported on a separate `import type { ... } from 'axios';` line).
     - `createAxiosInstance(...): AxiosInstance {` MUST retain single-line/non-nested-paren parameter syntax.
3. **Backend Bootstrap, Swagger & Body Limit (`apps/mist/src/main.ts`, `realtime-subscription.generated-openapi.spec.ts`)**:
   - `realtime-subscription.generated-openapi.spec.ts` invokes `SwaggerModule.createDocument` directly on an isolated test module and does NOT import `main.ts`. Gating Swagger initialization in `apps/mist/src/main.ts` on `process.env.NODE_ENV !== 'production'` has zero impact on OpenAPI contract tests.
   - NestJS 10 `@nestjs/platform-express` exposes `NestExpressApplication.useBodyParser('json', { limit: EXPRESS_JSON_BODY_LIMIT })`, which configures the underlying `express.json({ limit: '5mb' })` middleware cleanly without double-registering JSON parsers.
4. **Unit Test & Guard Contracts**:
   - `libs/indicators/src/classic/macd.spec.ts`: pins golden values (`begIndex: 33`, `macd[0] ≈ 4.010272`, `signal[0] ≈ 5.290475`, `histogram[0] ≈ -1.280203`), `out[i] === in[i + begIndex]`, input immutability, and `1e-12` observation parity.
   - `libs/strategy/src/strategy-pipeline-homogeneity.guard.spec.ts`: enforces zero legacy imports/dispatches and bit-identical signals across `HistoricalBarSource`, `RealtimeKernelPool`, and `StrategySimulationSession`.
   - `apps/mist/src/sources/{qmt,tdx}/realtime/realtime.client.spec.ts`: asserts `candle ingest start` debug log containing `nativeKeys=`, `asOf=`, `volume=`, `amount=`. Gating the `Object.keys().sort()` work behind `Logger.isLevelEnabled('debug')` eliminates per-tick allocations in production (`info` level) while keeping debug-enabled unit tests green.
   - `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.spec.ts`: line 33 currently asserts `expect(snapshot.native).not.toBe(native)`. Removing redundant `structuredClone` intentionally changes this to zero-copy passthrough (`expect(snapshot.native).toBe(native)` + `toEqual(native)`), because callers pass freshly `JSON.parse()`d per-frame objects and downstream aggregators never mutate `snapshot.native`.
   - `apps/mist/src/collector/helpers/sync-checkpoint.manager.spec.ts`: currently reads back from disk synchronously right after `updateCheckpoint()`. Preserving synchronous `updateCheckpoint(): void` while exposing `async flush(): Promise<void>` (and calling `await this.flush()` in `onModuleDestroy()` and in persistence tests) maintains full compatibility with synchronous callers (`collector.controller.ts`, `reconciliation-collector.service.ts`).
   - `libs/timezone/src/timezone.service.spec.ts`: mocks SZSE `/monthList` response with multiple days in `2024-01` and `2024-02`, asserts cache hits, weekend fallback on error, and `clearTradingDayCache()`. Full-month caching and single-flight deduplication satisfy all existing tests and reduce same-month lookups to 1 call.
   - `apps/notification/src/channels/{wechat,feishu,qq}.channel-adapter.spec.ts`: mock helper `jsonResponse(body)` currently omits `ok: true, status: 200`. Adding `if (!res.ok)` guards requires updating `jsonResponse` in those 3 specs to `{ ok: true, status: 200, json: async () => body } as Response` and adding non-2xx HTML gateway tests.
   - `apps/notification/src/oo-alert/oo-alert-delivery.worker.spec.ts`: asserts `rejects.toThrow('boom')` on transient failure. `Promise.allSettled` dispatch must rethrow the first rejected error after all enabled channels settle so single-channel and multi-channel BullMQ retries behave identically.

## Goals / Non-Goals

**Goals:**
- Reduce Chan BSP and visualization MACD FFI invocations to 1 per bar / 1 per request and remove full-column SMA rolling materialization from `computePolarsEma`.
- Enforce deterministic container thread/memory governance (`POLARS_MAX_THREADS`, `RAYON_NUM_THREADS`, `UV_THREADPOOL_SIZE`, CPU/memory quotas, `--max-old-space-size`) and disable production Swagger overhead.
- Eliminate QMT multi-symbol WS frame dropping, wire `QMT_WS_HEARTBEAT_INTERVAL_MS`, cap WS payload size, and eliminate per-tick `structuredClone` / unconditional debug key sorting.
- Eliminate N+1 HTTP and SQL loops in 09:00 ex-dividend inspection and 09:05 pre-market health inspection; harden shared Axios transport (keep-alive pool, 20 MB caps, 1-shot safe retry), Express JSON body limit (`5mb`), and TDX/EastMoney 500-row chunked extension upserts.
- Fuse redundant Polars calls in `validateBarSeriesWithPolars` (4 → 1) and `computeComprehensiveRiskPerformance` (8+ → 2 + `dailyReturns` reuse) with `< 1e-12` numerical parity.
- Eliminate repeated SZSE month fetches, blocking sync checkpoint disk I/O, repeated synchronous plugin directory scans, and head-of-line OO alert channel blocking.

**Non-Goals:**
- No modifications to `mist-alpha-private/`, Package A modules, database schema, or existing `*.guard.spec.ts` relaxations.
- No Polars type exposure in `@app/indicators` public TypeScript signatures.
- No change to `check:magic` baseline (all new numeric/string literals placed in named constants).

## Decisions

### Decision 1 (P0-3): Eager-Seed Polars MACD + Precomputed MACD Context Sharing + Visual Rate Limiting

- **`libs/indicators/src/classic/macd.ts`**:
  - Add internal constants `EMA_ALPHA_NUMERATOR = 2`, `MACD_SERIES_NAME_VALUES = 'v'`, `MACD_SERIES_NAME_TAIL = 'tail'`, `FLOAT64_ARRAY_TAG = 'Float64Array'`.
  - Add internal helper `toFloat64Array(values: readonly number[] | Float64Array): Float64Array` avoiding redundant copies when already a `Float64Array`.
  - Refactor `computePolarsEma(values: Float64Array, period: number): number[]`:
    1. Construct `const s = pl.Series(MACD_SERIES_NAME_VALUES, values as unknown as number[]);` (zero `.cast(pl.Float64)`).
    2. Compute initial SMA seed via Polars native eager head slice: `const seed = s.slice(0, period).mean() as number;`.
    3. Pack `tail = new Float64Array(values.length - period + 1); tail[0] = seed; tail.set(values.subarray(period), 1);`.
    4. Evaluate `pl.Series(MACD_SERIES_NAME_TAIL, tail as unknown as number[]).ewmMean(EMA_ALPHA_NUMERATOR / (period + 1), false).toArray() as number[]`.
  - In `computeMacdSeries`, convert `closes` once via `toFloat64Array(closes)` for both `fastTail` and `slowTail`, compute `dif` via Polars `Float64Array` subtraction (`pl.Series(Float64Array.from(fastForSlow)).sub(pl.Series(Float64Array.from(slowTail)))`), compute `signalTail = computePolarsEma(Float64Array.from(dif), signalPeriod)`, and compute `histogram` via Polars subtraction.
  - Public signatures `computeMacdSeries` and `computeMacdObservation` remain 100% unchanged and free of Polars types.
- **`libs/indicators/src/force/force.ts` & `libs/indicators/src/force/index.ts`**:
  - Export pure interface (zero Polars types):
    ```ts
    export interface ChanForcePrecomputedContext {
      readonly macd: MacdSeriesResult;
      readonly kTimes?: readonly Date[];
    }
    ```
  - Extend signatures with optional third argument:
    - `computeChanUnitForces(klines: readonly { close: number; time: Date }[], units: readonly UnitForceTrendInput[], precomputed?: ChanForcePrecomputedContext): readonly UnitForceItem[]`
    - `checkZhongshuZeroRetracement(klines: readonly { close: number; time: Date }[], zhongshu: { firstUnitTime: Date; lastUnitTime: Date }, precomputed?: ChanForcePrecomputedContext): boolean`
  - When `precomputed` is supplied, reuse `precomputed.macd` and `precomputed.kTimes ?? klines.map((k) => k.time)` directly; when omitted, preserve existing internal `computeMacdSeries` fallback.
- **`libs/strategy/src/factor/plugins/chan-bsp.plugin.ts`**:
  - Import `computeMacdSeries` and `type ChanForcePrecomputedContext` from `@app/indicators`.
  - In `analyzeChanStructure(klines, units)`, construct `const kTimes = klines.map((k) => k.time); const precomputed: ChanForcePrecomputedContext = { macd: computeMacdSeries(klines.map((k) => k.close)), kTimes };` once per bar evaluation.
  - Pass `precomputed` into `computeStructurePrimitives(klines, units, precomputed)` (used by every `checkZhongshuZeroRetracement(klines, zs, precomputed)` in `duan` mode) and `detectEvents(klines, units, { bspUnits, zhongshus }, precomputed)` (used by `computeChanUnitForces(klines, bspUnits, precomputed)`).
- **`libs/visual-command/src/adapters/chan-visual.adapter.ts`**:
  - Import `computeMacdSeries` and `type ChanForcePrecomputedContext` from `@app/indicators`.
  - Inside `if (includeBsp && bis.length >= 3)`, compute `precomputed` once and pass it into bi `computeChanUnitForces`, every duan `checkZhongshuZeroRetracement`, and duan `computeChanUnitForces`.
- **`apps/mist/src/visual/visual.controller.ts`**:
  - Import `Throttle` from `@nestjs/throttler` and declare module constants `VISUAL_COMMANDS_THROTTLE_LIMIT = 20` and `VISUAL_COMMANDS_THROTTLE_TTL_MS = 60_000` (matching `ChanController` bi-channel/duan-channel limits).
  - Decorate `getCommands` with `@Throttle({ default: { limit: VISUAL_COMMANDS_THROTTLE_LIMIT, ttl: VISUAL_COMMANDS_THROTTLE_TTL_MS } })`.

*Alternative considered*: Passing Polars `Series` directly across `@app/indicators` → `@app/strategy`. Rejected because `indicators-boundary.guard.spec.ts` strictly confines `nodejs-polars` to `libs/indicators/src` and `libs/market-data/src/panel`.

### Decision 2 (P0-4): Container Thread/Memory Governance & Non-Production Swagger Gate

- **`Dockerfile` (Stage 2 Production, prior to `USER app`)**:
  ```dockerfile
  ENV POLARS_MAX_THREADS=1 \
      RAYON_NUM_THREADS=1 \
      UV_THREADPOOL_SIZE=8 \
      NODE_OPTIONS=--max-old-space-size=1536
  ```
  `NODE_OPTIONS` applies consistently across every entrypoint (`mist`, `signal`, `notification`, `backtest`) invoked by `docker-entrypoint.sh` without duplicating flags in `CMD`, while remaining overridable per Compose service.
- **`docker-compose.yml`**:
  - Retain `mist` (`container_name: mist-backend`) with explicit thread/heap env and `deploy.resources.limits: { cpus: '2.0', memory: '2G' }`.
  - Add online `signal` (`container_name: mist-signal`, internal-only no published ports, `POLARS_MAX_THREADS=1`, `RAYON_NUM_THREADS=1`, `UV_THREADPOOL_SIZE=8`, `NODE_OPTIONS=--max-old-space-size=1536`, `cpus: '2.0'`, `memory: '2G'`) and `notification` (`container_name: mist-notification`, `POLARS_MAX_THREADS=1`, `RAYON_NUM_THREADS=1`, `UV_THREADPOOL_SIZE=8`, `NODE_OPTIONS=--max-old-space-size=1024`, `cpus: '1.0'`, `memory: '1G'`).
  - Add offline `backtest` (`container_name: mist-backtest`, `profiles: ["offline"]`, `POLARS_MAX_THREADS=4`, `RAYON_NUM_THREADS=4`, `UV_THREADPOOL_SIZE=8`, `NODE_OPTIONS=--max-old-space-size=3072`, `cpus: '4.0'`, `memory: '4G'`).
- **`.env.example`**:
  - Add `# ===== Runtime Thread & Memory Governance =====` with `POLARS_MAX_THREADS=1`, `RAYON_NUM_THREADS=1`, `UV_THREADPOOL_SIZE=8` (commenting offline `backtest` uses `4`), plus `QMT_WS_HEARTBEAT_INTERVAL_MS=30000` under QMT realtime settings.
- **`apps/mist/src/docker-runtime-config.spec.ts`**:
  - Append tests verifying Stage 2 `Dockerfile` defaults (`POLARS_MAX_THREADS=1`, `RAYON_NUM_THREADS=1`, `UV_THREADPOOL_SIZE=8`, `NODE_OPTIONS=--max-old-space-size=1536`), Compose per-service thread/heap/resource limits (online `=1`, offline backtest `=4`), and `.env.example` keys.
- **`apps/mist/src/main.ts`**:
  - Create typed Express app `NestFactory.create<NestExpressApplication>(AppModule)` and call `app.useBodyParser('json', { limit: EXPRESS_JSON_BODY_LIMIT })` (`EXPRESS_JSON_BODY_LIMIT = '5mb'`).
  - Wrap Swagger `DocumentBuilder` / `SwaggerModule.createDocument` / `SwaggerModule.setup` inside `if (process.env.NODE_ENV !== PRODUCTION_NODE_ENV)` (`PRODUCTION_NODE_ENV = 'production'`).

### Decision 3 (P0-5): QMT Multi-Symbol WS Loop Isolation, Bounded Sockets & Zero-Clone Converters

- **`apps/mist/src/sources/constants.ts`**:
  - Export `WS_MAX_PAYLOAD_BYTES = 1_048_576`, `WS_PER_MESSAGE_DEFLATE = false`, `REALTIME_DEBUG_NATIVE_KEYS_LIMIT = 20`.
- **`apps/mist/src/sources/qmt/realtime/realtime.client.ts`**:
  - Add `private readonly heartbeatIntervalMs: number;` initialized via `config.get<number>('QMT_WS_HEARTBEAT_INTERVAL_MS', DEFAULT_WS_HEARTBEAT_INTERVAL_MS)` and use it in `setInterval(..., this.heartbeatIntervalMs)`.
  - Instantiate `new WebSocket(this.wsUrl, { maxPayload: WS_MAX_PAYLOAD_BYTES, perMessageDeflate: WS_PER_MESSAGE_DEFLATE })`.
  - In `handleSnapshot`, replace the three `return;` statements inside `for (const [providerSymbol, value] of Object.entries(decoded.data.native))` (invalid symbol/value, unauthorized allowlist entry, converter catch block) with `continue;`. Track `acceptedCount` / `rejectedCount` so `span.setStatus` is `OK` if `rejectedCount === 0` (and stays `ERROR` when any symbol failed) without aborting subsequent symbols.
  - Gate `Object.keys(nativeRecord).sort().slice(0, REALTIME_DEBUG_NATIVE_KEYS_LIMIT).join(',')` behind `if (Logger.isLevelEnabled('debug'))`.
- **`apps/mist/src/sources/tdx/realtime/realtime.client.ts`**:
  - Instantiate `new WebSocket(this.wsUrl, { maxPayload: WS_MAX_PAYLOAD_BYTES, perMessageDeflate: WS_PER_MESSAGE_DEFLATE })`.
  - Gate `Object.keys(nativeRecord).sort().slice(0, REALTIME_DEBUG_NATIVE_KEYS_LIMIT).join(',')` behind `if (Logger.isLevelEnabled('debug'))`.
- **`apps/mist/src/sources/{qmt,tdx}/realtime/native-snapshot.converter.ts`**:
  - Replace `native: structuredClone(input.native)` with `native: input.native`.
  - Update `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.spec.ts` to verify zero-copy passthrough (`toBe(native)` + `toEqual(native)`), and add multi-symbol QMT regression tests in `apps/mist/src/sources/qmt/realtime/realtime.client.spec.ts` covering invalid symbol, unauthorized symbol, and converter error followed by a valid symbol in the same frame, plus `QMT_WS_HEARTBEAT_INTERVAL_MS` & `WebSocket` options assertions.

### Decision 4 (P1-1): Batched Pre-Close, Health Probe Dedup, Pooled Axios & Chunked Upserts

- **`apps/mist/src/sources/constants.ts`**:
  - Export `EXTENSION_SAVE_BATCH_SIZE = 500` (shared by `QmtSource`, `TdxSource`, `EastMoneySource`).
- **`apps/mist/src/sources/qmt/qmt-source.service.ts`**:
  - Export `QMT_PRE_CLOSE_BATCH_SIZE = 50`; tighten `QMT_ONE_MIN_REFRESH_CHUNK_DAYS = 30` and `QMT_INTRADAY_REFRESH_CHUNK_DAYS = 180` (keeping `Period.DAY` single-window).
  - Add interfaces:
    ```ts
    export interface QmtPreCloseBatchQueryParams {
      readonly formatCodes: readonly string[];
      readonly previousTradingDay: Date;
      readonly targetDate: Date;
      readonly batchSize?: number;
    }

    export type QmtBatchPreCloseEntry =
      | { readonly ok: true; readonly preClose: number | null }
      | { readonly ok: false; readonly error: string };
    ```
  - Implement `fetchPreCloseBatch(params: QmtPreCloseBatchQueryParams): Promise<Map<string, QmtBatchPreCloseEntry>>`:
    - Deduplicate and slice `formatCodes` into chunks of `params.batchSize ?? QMT_PRE_CLOSE_BATCH_SIZE` (default `50`).
    - For each chunk, POST `/v1/bars/query` with `stock_list: chunk`, `period: nativePeriod`, `start_time`/`end_time` (`yyyyMMdd`), `count: -1`, `dividend_type: QMT_CANONICAL_DIVIDEND_TYPE`, `fields: QMT_DEFAULT_FIELDS`, `fill_data: false`, `include_raw: false`.
    - On envelope/transport failure for a chunk, record `{ ok: false, error: message }` for every symbol in that chunk and continue remaining chunks.
    - On chunk success, iterate each `formatCode` in `chunk`: wrap `mapSymbolMarketData` + shared `resolvePreCloseFromBars(bars, targetDateStr, prevDateStr)` in per-symbol `try/catch` so a malformed symbol isolates to `{ ok: false, error }` without breaking the other 49 symbols; absent symbol maps to `{ ok: true, preClose: null }`.
  - Keep `fetchPreClose(params)` unchanged in signature, reusing `resolvePreCloseFromBars`.
- **`apps/mist/src/inspection/pre-market-inspection.service.ts` & `pre-market-inspection.constants.ts`**:
  - Add constants `DIVIDEND_REFRESH_CONCURRENCY = 2`, `FEISHU_WEBHOOK_TIMEOUT_MS = 10_000`, `DIVIDEND_PRE_CLOSE_BATCH_SIZE = 50`.
  - Refactor `runDividendCheck`:
    1. Filter `qmtConfigs` in original order: emit `INDEX_SECURITY` and `INVALID_FORMAT_CODE` into `skipped[]` immediately; collect valid candidates.
    2. If candidates non-empty, run ONE batched MySQL query (`kRepo.createQueryBuilder('k')` filtering `k.securityId IN (:...ids)`, `k.source = :source`, `k.period = :period`, `k.timestamp BETWEEN :start AND :end`, ordered by `k.securityId ASC, k.timestamp DESC`) to construct `Map<number, number>` of latest valid positive `close` per `securityId`. Candidates lacking valid close push `MISSING_MYSQL_PREV_CLOSE`.
    3. Invoke `this.qmtSource.fetchPreCloseBatch({ formatCodes, previousTradingDay, targetDate: checkTime, batchSize: DIVIDEND_INSPECTION_CONFIG.PRE_CLOSE_BATCH_SIZE })` for remaining candidates.
    4. For each candidate: if batch entry `!ok` → push `failed[]`; if `preClose == null || !Number.isFinite(preClose) || preClose <= 0` → push `MISSING_PROVIDER_PRE_CLOSE`; else increment `checkedCount` and queue for refresh if `relativeDeviation > DEVIATION_THRESHOLD`.
    5. Execute triggered refreshes with bounded concurrency pool (`DIVIDEND_REFRESH_CONCURRENCY = 2`), preserving per-security `try/catch` isolation into `refreshed[]` or `failed[]`.
  - Refactor `runInspection`:
    - Create a per-invocation `HealthProbeCache = Map<string, Promise<HealthProbeSnapshot>>` where `probeJsonHealth(url, timeoutMs, cache)` executes `fetch(url, { signal: AbortSignal.timeout(timeoutMs) })` once per distinct URL (parsing JSON once when `res.ok`, cancelling/draining `res.body` when `!res.ok`, and caching errors as `{ ok: false, error }`).
    - Pass optional `probeCache?: HealthProbeCache` into `checkDatasourceControlPlane`, `checkRealtimePipeline`, `checkInfrastructure`, and `checkPipelineSwitches` (when omitted by direct unit calls, each method falls back to an uncached single probe). Result: TDX `/health`, QMT `/health`, and Signal `/health` each execute **1 time** per `runInspection`.
  - Harden `postFeishuPost`:
    - Add `signal: AbortSignal.timeout(PRE_MARKET_INSPECTION_CONFIG.FEISHU_WEBHOOK_TIMEOUT_MS)` (`10_000`).
    - On `!res.ok`, execute `await res.body?.cancel().catch(() => undefined)` before returning `false`.
- **`libs/utils/src/utils.service.ts`**:
  - **Preserve CI contract verbatim**: keep `import axios, { AxiosInstance } from 'axios';` on its own line and add `import type { AxiosError, InternalAxiosRequestConfig } from 'axios';` separately, plus `import * as http from 'node:http';`.
  - Constants: `DEFAULT_AXIOS_TIMEOUT_MS = 10_000`, `HTTP_AGENT_MAX_SOCKETS = 16`, `HTTP_AGENT_MAX_FREE_SOCKETS = 8`, `HTTP_AGENT_KEEP_ALIVE_MSECS = 1_000`, `AXIOS_MAX_CONTENT_LENGTH_BYTES = 20 * 1024 * 1024`, `AXIOS_MAX_BODY_LENGTH_BYTES = 20 * 1024 * 1024`, `IDEMPOTENT_BARS_QUERY_SUFFIX = '/v1/bars/query'`, `RETRYABLE_SOCKET_ERROR_CODES = new Set(['ECONNRESET', 'EPIPE'])`.
  - Create a shared `http.Agent` (`keepAlive: true`, `maxSockets: 16`, `maxFreeSockets: 8`, `keepAliveMsecs: 1000`) passed as `httpAgent` alongside `maxContentLength` and `maxBodyLength` (20 MB).
  - Attach a response error interceptor on the returned `AxiosInstance` (only when `instance.interceptors?.response?.use` exists, protecting minimal unit-test mocks): if `RETRYABLE_SOCKET_ERROR_CODES.has(error.code)` AND request URL path ends with `'/v1/bars/query'` AND `!retryConfig.__mistSocketRetried`, set `retryConfig.__mistSocketRetried = true` and return `instance.request(retryConfig)`. Maximum retries: **1**.
- **`apps/mist/src/sources/tdx/tdx-source.service.ts` & `apps/mist/src/sources/east-money/east-money-source.service.ts`**:
  - Chunk `extensionValues` upserts in loops of `EXTENSION_SAVE_BATCH_SIZE` (`500`) rows, matching `QmtSource.saveK`.

### Decision 5 (P1-2): Fused Polars Bar-Series Integrity & 2-Plan Comprehensive Risk Performance

- **`libs/indicators/src/integrity/bar-series-integrity.ts`**:
  - Allocate `timestamps = new BigInt64Array(n)` and `opens/highs/lows/closes = new Float64Array(n)` in a single `for (let i = 0; i < n; i += 1)` loop (`timestamps[i] = BigInt(bars[i].timestamp.getTime())`, handling non-finite `getTime()` gracefully via `nullOrNan` or fallback check: if `!Number.isFinite(ts)` return `{ ok: false, reason: 'contains_null_or_nan' }` or let OHLC check run first? Note: previously `bars.map(b => b.timestamp.getTime())` with `.cast(pl.Int64)` turned `NaN` into `null` and `diff` ignored nulls, while `open/high/low/close` `null`/`undefined` cast to `NaN` in `Float64Array` — so packing `open/high/low/close` with `bar.open == null ? Number.NaN : bar.open` guarantees `null`, `undefined`, and `NaN` are ALL detected by `isNan().sum()`!).
  - Construct `pl.DataFrame` from those 5 TypedArray-backed Series (zero `.cast()`), and execute ONE `df.select(...)` returning 4 aliased scalar counts: `nullOrNanCount`, `reversedCount`, `negativeCount`, `boundaryCount`.
  - Extract `[nullOrNanCount, reversedCount, negativeCount, boundaryCount]` from `.rows()[0]` and evaluate in exact original priority order: `contains_null_or_nan` → `timestamp_reversed` → `invalid_price` → `price_boundary_violation` → `{ ok: true }`.
- **`libs/indicators/src/risk-performance/risk-performance.ts`, `risk-performance.types.ts` & `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts`**:
  - Add optional `readonly dailyReturns?: readonly number[];` to `ComprehensiveRiskPerformanceResult` (zero breaking impact on existing consumers).
  - Refactor `computeComprehensiveRiskPerformance(navSeries, closedTrades, options?)` into **2 fused Polars plans** (plus JS scalar finalization using shared helpers `finalizeSharpeRatio` & `computeCalmarRatio`):
    - **Plan 1 (NAV / Returns / Tail Risk / Underwater Plan, only when `navSeries.length > 0`)**:
      - Build one `Float64Array`-backed `navDf` (`COL_NAV`).
      - Compute derived columns in a single Polars graph (`withColumns` / `select`):
        - `ret` (`when(shift(1) > 0).then((nav - prev) / prev).otherwise(0.0)`), slicing index `1..len-1` for `dailyReturns` (if `len >= 2`).
        - `peak = nav.cumMax()`, `dd = when(peak > 0).then((peak - nav) / peak).otherwise(0.0)`, `is_underwater = nav < peak`, `run_group = is_underwater.neq(is_underwater.shift(1).fillNull(false)).cumSum()`.
      - From this single materialized intermediate frame (zero re-copying of `navSeries` across FFI), run scalar aggregations for `maxDrawdown`, `mean`, `std`, `q05 = ret.slice(1).quantile(0.05)`, `q01 = ret.slice(1).quantile(0.01)`, `cvar95` (`ret.slice(1).filter(ret <= var95Threshold).mean()`), `cvar99` (`ret.slice(1).filter(ret <= var99Threshold).mean()`), and `maxUnderwaterDuration` (filtered `groupBy(run_group).agg(count).max()`), and read `dailyReturns = retCol.slice(1).toArray()`.
      - **Rounding-boundary exactness**: compute `var95 = round4(Math.min(0, q05))` and `var99 = round4(Math.min(0, q01))` identically to `computeValueAtRisk`, and evaluate `cvar95`/`cvar99` filtering against those exact `var95`/`var99` thresholds on the already-resident Polars return column (skipping filter when threshold `>= 0`). This guarantees `< 1e-12` (and exact 4-decimal equality) with `computeConditionalVaR` on every distribution!
    - **Plan 2 (Closed Trades Plan, only when `closedTrades.length > 0`)**:
      - Single-pass TypedArray construction: `pnl = new Float64Array(tradeCount)` and `delayedSlippage = new Float64Array(tradeCount)` (populating `t.isBlockedDelayed === true ? Math.max(0, t.slippageLoss ?? 0) : 0`).
      - One `tradeDf.select(...)` computing `winCount`, `winTotal`, `lossTotal`, and `totalLiquidityDelayPenalty` simultaneously.
  - In `StressTestingSuiteOrchestrator.evaluateSurvivalAssessment`: read `const returns = metrics.dailyReturns ?? computeDailyReturns(navSeries).returns;` so the orchestrator never recomputes daily returns over Polars.

### Decision 6 (P1-3): Full-Month Trading-Day Cache, Async Atomic Checkpoints, Plugin Scan Cache & Alert Isolation

- **`libs/timezone/src/timezone.service.ts`**:
  - Constant `TRADING_DAY_CACHE_TTL_MS = 24 * 60 * 60 * 1000` (24h).
  - Add `private readonly inFlightMonthQueries = new Map<string, Promise<Map<string, boolean>>>();`.
  - On cache miss for `dateKey` (`YYYY-MM-DD`), compute `yearMonth = format(date, 'yyyy-MM')`.
  - Reuse `this.inFlightMonthQueries.get(yearMonth)` if present; else create and store `this.fetchTradingMonthFromSZSE(yearMonth)` with `finally(() => this.inFlightMonthQueries.delete(yearMonth))`.
  - `fetchTradingMonthFromSZSE` parses `response.data?.data`: builds `monthMap = new Map<string, boolean>()` mapping every `day.jyrq -> day.jybz === '1'`, writes every entry into `tradingDayCache` + `cacheTimestamps` with shared `now = Date.now()`, and returns `monthMap`. For `dateKey` not in a valid non-empty `monthMap`, cache `dateKey -> false` (preserving existing `!!tradingDay` semantics). On Axios/network error, fallback to `!this.isWeekend(date)` and cache `dateKey` (preserving existing fallback tests).
  - `clearTradingDayCache()` clears `tradingDayCache`, `cacheTimestamps`, and `inFlightMonthQueries`.
- **`apps/mist/src/collector/helpers/sync-checkpoint.manager.ts`**:
  - Implement `OnModuleDestroy` (`async onModuleDestroy(): Promise<void> { await this.flush(); }`).
  - Keep `ensureLoaded()` lazy sync initialization on first read/write (1-time startup cost, zero breaking change to `getCheckpoint` / `getAllCheckpoints` / `updateCheckpoint` signatures).
  - Replace sync `persist()` / `writeToPath()` with serialized async queue:
    - `private writeQueue: Promise<void> = Promise.resolve();`
    - `private writeNonce = 0;`
    - In `updateCheckpoint`, after mutating in-memory `this.cache`, snapshot `const payload = JSON.stringify(this.cache, null, 2);` and enqueue `this.writeQueue = this.writeQueue.then(() => this.persistAsync(payload));`.
    - `persistAsync(payload)` writes to `${targetPath}.tmp.${process.pid}.${++this.writeNonce}` via `fs.promises.mkdir` + `fs.promises.writeFile(..., 'utf-8')` + `fs.promises.rename(tmpPath, targetPath)`, unlinking orphan tmp on error and falling back to `/tmp/sync-checkpoints.json` when primary path fails. Errors are logged and swallowed inside the queue so a single failure never poisons subsequent queued writes.
    - Expose `public async flush(): Promise<void> { await this.writeQueue; }`.
- **`libs/strategy/src/factor/external-plugin-loader.ts`**:
  - Add `private static readonly entryFilesCache = new Map<string, readonly string[]>();`.
  - In `resolveEntryFiles(basePath)`: check cache first and return `[...cached]`; otherwise run filesystem probe, store `Object.freeze(results)` in `entryFilesCache`, and return `[...results]`.
  - Call `this.entryFilesCache.clear()` in `setCustomPaths` and `resetConfiguration`.
- **`apps/notification/src/oo-alert/oo-alert-delivery.worker.ts`**:
  - Refactor `dispatch(envelope)` to build enabled adapter list `[this.wecom, ...(this.feishuConfigured ? [this.feishu] : []), ...(this.qqEnabled ? [this.qq] : [])]`, await `Promise.allSettled(targets.map((adapter) => this.sendChannel(adapter, envelope)))`, collect rejected entries, and if `rejected.length > 0`, throw `rejected[0].reason` (preserving single-channel error message while ensuring all other enabled channels ran to completion).
- **`apps/notification/src/channels/{wechat,feishu,qq}.channel-adapter.ts`**:
  - Immediately after `const res = await fetch(...)`:
    ```ts
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      return {
        status: 'transient_failure',
        error: `<Provider> HTTP ${res.status}`,
      };
    }
    ```
  - Update `jsonResponse` in all 3 `*.channel-adapter.spec.ts` files to include `ok: true, status: 200` and add HTTP 502 HTML non-JSON error body tests.

## Risks / Trade-offs

- **[Risk] Tightening `QmtSource.refreshHistoricalFrontRatio` chunk windows (90d → 30d for 1m; 365d → 180d for other intraday) increases HTTP round-trip count on rare full-history ex-dividend rebuilds** → **Mitigation**: Ex-dividend refreshes only fire on symbols with `> 0.5%` cliff deviation (typically 0–3 symbols/day); smaller chunks prevent Python `mist-datasource` timeout and keep every response far under the 20 MB Axios cap; bounded concurrency `2` prevents SQLite lock contention on QMT Desktop.
- **[Risk] Removing `structuredClone(input.native)` means `snapshot.native` aliases the decoded frame entry object** → **Mitigation**: `parseRealtimeMessage` creates a fresh object per WebSocket frame via `JSON.parse`, and codebase grep confirms zero downstream mutations to `snapshot.native` (candle aggregators do not copy or mutate `native`).
- **[Risk] Async checkpoint queue in `SyncCheckpointManager` means disk write completes on a microtask/I/O tick after `updateCheckpoint()` returns** → **Mitigation**: In-memory cache is updated synchronously so same-process `getCheckpoint()` sees the update immediately; `onModuleDestroy()` awaits `flush()` on graceful shutdown; atomic `.tmp.${pid}.${nonce}` + `rename` prevents partial files on crash.
- **[Risk] `UtilsService` keep-alive `http.Agent` could hold idle sockets open in Jest tests (`--detectOpenHandles`)** → **Mitigation**: Keep `keepAliveMsecs: 1000`, `maxFreeSockets: 8`, and unref or destroy idle sockets cleanly (or instantiate per-service agent with `unref` / clean test teardown, verified under `pnpm run test:ci`).
- **[Risk] `tools/test-ci-contracts.mjs` strict regex on `libs/utils/src/utils.service.ts` imports** → **Mitigation**: Keep `import axios, { AxiosInstance } from 'axios';` intact on its own line and verify with `pnpm run ci:contracts` immediately after Batch 2 edits.

## Verification & Parity Strategy

1. **Numerical Parity (`< 1e-12`)**:
   - `libs/indicators/src/classic/macd.spec.ts`: verify golden values, `1e-12` eager-seed parity vs reference rolling-mean seed across 80-bar and 2,000-bar series, and observation parity.
   - `libs/indicators/src/force/force.spec.ts`: verify `precomputedMacd` + `kTimes` produces bit-exact equality with default path.
   - `libs/indicators/src/integrity/bar-series-integrity.spec.ts` (new): verify all 5 reason codes and multi-anomaly precedence order.
   - `libs/indicators/src/risk-performance/risk-performance.spec.ts`: verify fused `computeComprehensiveRiskPerformance` matches standalone `computePerformanceSummary`, `computeValueAtRisk`, `computeConditionalVaR`, `computeUnderwaterDuration`, `computeLiquidityDelayPenalty` within `< 1e-12` (exact equality on 4-decimal rounded fields) and exposes aligned `dailyReturns`.
2. **Three-Lane Signal Homogeneity & Parity**:
   - `pnpm exec jest --runInBand --watchman=false libs/strategy/src/strategy-pipeline-homogeneity.guard.spec.ts`
   - `pnpm run test:parity` (when local parity DB/API stack is configured; otherwise verified via homogeneity guard + full strategy/backtest Jest suite).
3. **Micro-Benchmark Verification (Batch 1 & Batch 2)**:
   - Run an in-memory Node/ts-node micro-benchmark (non-committed scratch check) comparing before/after wall time for: (a) 2,000-bar `computeMacdSeries` + `ChanBspFactorPlugin` duan evaluation + `ChanVisualAdapter.convert`, (b) `validateBarSeriesWithPolars` on 1,500 bars, and (c) `computeComprehensiveRiskPerformance` on 1,500 NAV points + 200 trades, recording throughput speedup in PR notes.
4. **Full CI & Guard Gates**:
   - `pnpm run typecheck`
   - `pnpm run lint:check`
   - `pnpm run check:magic`
   - `pnpm run ci:contracts`
   - `pnpm run test:ci` (covering all 26 `*guard.spec.ts`, `docker-runtime-config.spec.ts`, realtime WS, datasource, inspection, timezone, checkpoint, plugin loader, and notification suites)
   - `pnpm run test:coverage` (global ratchet thresholds green)
