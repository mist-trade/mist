## ADDED Requirements

### Requirement: Runtime Image And Compose Stack Shall Enforce Thread And Memory Governance
The production `Dockerfile`, `docker-compose.yml`, and `.env.example` SHALL configure default thread caps (`POLARS_MAX_THREADS=1`, `RAYON_NUM_THREADS=1`, `UV_THREADPOOL_SIZE=8`) for online services (`mist-backend`, `signal`, `notification`), `POLARS_MAX_THREADS=4` for offline `backtest`, and explicit CPU/memory quotas plus V8 `--max-old-space-size` ceilings.

#### Scenario: Online service container starts with default image configuration
- **WHEN** `mist-backend`, `signal`, or `notification` starts under the production image or Compose definition
- **THEN** Polars and Rayon thread pools are capped at 1 thread, `UV_THREADPOOL_SIZE` is 8, and container CPU, memory, and V8 heap limits are enforced

#### Scenario: Offline backtest service runs via Compose offline profile
- **WHEN** the `backtest` service is started for offline runs
- **THEN** `POLARS_MAX_THREADS` is set to 4 with dedicated offline CPU, memory, and heap limits

### Requirement: Production Backend Bootstrap Shall Gate Swagger And Set JSON Body Limit
`apps/mist/src/main.ts` SHALL skip Swagger OpenAPI document generation and `/api-docs` mounting when `NODE_ENV === 'production'`, and SHALL configure `express.json({ limit: '5mb' })` to accept full 30-day 5m `push-bars` batches without HTTP 413 rejections.

#### Scenario: Backend boots in production mode
- **WHEN** `apps/mist/src/main.ts` bootstraps with `NODE_ENV=production`
- **THEN** Swagger is not initialized or mounted at `/api-docs`, while non-production environments continue exposing `/api-docs`

#### Scenario: Multi-day 5m push-bars payload arrives
- **WHEN** a client posts a JSON payload up to `5mb` to `/v1/collector/push-bars`
- **THEN** the Express JSON parser accepts the body instead of rejecting with HTTP 413
