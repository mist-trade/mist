## ADDED Requirements

### Requirement: QMT Multi-Symbol Snapshot Loop Shall Isolate Per-Symbol Errors
`QmtRealtimeClient.handleSnapshot` SHALL continue iterating remaining symbols (`continue;`) whenever a single symbol fails validation, allowlist authorization, or native conversion, so a faulty symbol never drops subsequent valid symbols in the same WebSocket frame.

#### Scenario: Multi-symbol QMT frame contains one invalid or unauthorized symbol
- **WHEN** a `realtime.native_snapshot` frame carries an invalid, unauthorized, or converter-failing symbol followed by a valid authorized symbol
- **THEN** the client records the rejection for the faulty symbol and still converts and delivers the subsequent valid symbol to ingress

### Requirement: Realtime WebSocket Clients Shall Bind Heartbeat Config And Bounded Socket Options
`QmtRealtimeClient` SHALL read `QMT_WS_HEARTBEAT_INTERVAL_MS` with default fallback `30_000`, and both QMT and TDX realtime clients SHALL instantiate `WebSocket` with `{ maxPayload: 1_048_576, perMessageDeflate: false }` while avoiding unconditional `Object.keys().sort()` debug string assembly on every tick.

#### Scenario: QMT client configures custom heartbeat interval
- **WHEN** `QMT_WS_HEARTBEAT_INTERVAL_MS` is configured in `ConfigService`
- **THEN** the QMT WebSocket heartbeat timer schedules pings at the configured interval instead of a hard-coded constant

#### Scenario: Realtime clients open upstream WebSocket connections
- **WHEN** `QmtRealtimeClient` or `TdxRealtimeClient` connects to the datasource WebSocket endpoint
- **THEN** the socket is constructed with `maxPayload` capped at 1 MiB and `perMessageDeflate` disabled

### Requirement: Native Snapshot Converters Shall Avoid Redundant Deep Structured Cloning
`convertQmtNativeSnapshot` and `convertTdxNativeSnapshot` SHALL NOT invoke `structuredClone(input.native)` on freshly JSON-parsed frame payloads, eliminating per-tick deep cloning overhead while preserving canonical snapshot structure and native payload visibility.

#### Scenario: Freshly decoded tick frame is converted to canonical snapshot
- **WHEN** `convertQmtNativeSnapshot` or `convertTdxNativeSnapshot` transforms a decoded native snapshot entry
- **THEN** the converter returns the canonical snapshot without calling `structuredClone`, preserving all native fields for downstream consumers
