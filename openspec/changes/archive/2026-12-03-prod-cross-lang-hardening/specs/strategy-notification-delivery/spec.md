## ADDED Requirements

### Requirement: OO Alert Worker Shall Isolate Channel Failures With Parallel All-Settled Dispatch
`OoAlertDeliveryWorker.dispatch` SHALL fan out to all enabled channels concurrently via `Promise.allSettled` so a transient failure or exception on one channel never blocks delivery to the remaining enabled channels, rethrowing only after all enabled channels settle if any channel experienced a transient failure.

#### Scenario: Primary channel fails transiently while secondary channels are enabled
- **WHEN** WeCom returns a transient failure or throws while Feishu and QQ are enabled
- **THEN** Feishu and QQ still attempt delivery and record their outcomes before the job rejects for BullMQ retry

### Requirement: Notification Channel Adapters Shall Verify HTTP OK Before JSON Parsing
`WeComChannelAdapter`, `FeishuChannelAdapter`, and `QqChannelAdapter` SHALL check `res.ok` before calling `res.json()`, cancelling or draining non-2xx response bodies and returning a `transient_failure` containing the HTTP status code instead of crashing on HTML/non-JSON gateway error bodies.

#### Scenario: Webhook gateway returns HTTP 502 with HTML error body
- **WHEN** WeCom, Feishu, or QQ webhook responds with HTTP 502 and a non-JSON body
- **THEN** the adapter drains or cancels the response body and returns `{ status: 'transient_failure' }` reporting HTTP 502 without invoking `res.json()`
