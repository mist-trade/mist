# backend-container-image Specification

## Purpose
Define the production Docker image contract for the Mist backend: non-root runtime, single pnpm-built dependency tree, configurable npm registry, minimal build context and a strict singular entrypoint.

## Requirements

### Requirement: Backend runtime image runs as non-root

The backend Docker image SHALL run application processes as a dedicated
non-root user in the production stage.

#### Scenario: Runtime container starts application

- **WHEN** the backend Docker image starts the default Mist application command
- **THEN** the active Dockerfile stage MUST create an app user and group
- **AND** runtime files copied into `/app` MUST be owned by that app user
- **AND** the Dockerfile MUST switch to that app user before `ENTRYPOINT` and
  `CMD`

### Requirement: Backend dependencies have one runtime source

The backend Docker image SHALL install dependencies once through the builder
stage and SHALL NOT run a second production dependency install in the runtime
stage.

#### Scenario: Backend image is built

- **WHEN** the Dockerfile installs Node dependencies
- **THEN** pnpm cache mounts MUST target the pnpm store rather than the npm cache
- **AND** the runtime stage MUST copy the installed `node_modules` tree from the
  builder stage
- **AND** the runtime stage MUST NOT run `pnpm install --prod`
- **AND** the runtime stage MUST NOT copy only `node_modules/.pnpm`

### Requirement: Backend npm registry is configurable

The backend Docker build SHALL allow registry selection through a build
argument and SHALL default to the official npm registry.

#### Scenario: Builder installs dependencies

- **WHEN** no registry override is supplied to `docker build`
- **THEN** dependency installation MUST use `https://registry.npmjs.org`
- **AND** the Dockerfile MUST NOT hard-code `https://registry.npmmirror.com`
  as the only registry option

### Requirement: Backend Docker context excludes non-runtime artifacts

The backend Docker context SHALL exclude generated or non-runtime repository
artifacts while keeping migration files required by the production image.

#### Scenario: Docker build context is prepared

- **WHEN** Docker applies `.dockerignore`
- **THEN** generated `dist`, `coverage`, `test-results`, `test-data`, OpenSpec,
  local Codex/Claude metadata, docs, and unrelated deploy artifacts MUST be
  excluded
- **AND** `tools/run-migrations.mjs` MUST remain available to the image
- **AND** `deploy/database` migration files MUST remain available to the image

### Requirement: Backend entrypoint is strict and singular

The backend Docker image SHALL use one active entrypoint script with strict
shell failure behavior.

#### Scenario: Runtime command is launched

- **WHEN** the container starts
- **THEN** the active entrypoint MUST enable `set -euo pipefail`
- **AND** it MUST tolerate missing optional environment variables in log output
- **AND** there MUST NOT be an unused `docker-start.sh` wrapper in the image
  path

### Requirement: Local compose uses compiled production commands

The local backend Docker Compose file SHALL run supported production backend
services from the built image and SHALL NOT define an MCP server service.

#### Scenario: Local compose services are inspected

- **WHEN** the local Docker Compose file is inspected
- **THEN** it SHALL define the supported backend service entries only
- **AND** it SHALL NOT define an `mcp-server` service
- **AND** it SHALL NOT publish port `8009`
- **AND** it SHALL NOT run `dist/apps/mcp-server/main.js`

#### Scenario: Backend Docker build is inspected

- **WHEN** the backend package scripts are inspected
- **THEN** `build:docker` SHALL build the supported backend applications
- **AND** it SHALL NOT compile `mcp-server`
- **AND** it SHALL NOT reference `start:dev:mcp-server`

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
