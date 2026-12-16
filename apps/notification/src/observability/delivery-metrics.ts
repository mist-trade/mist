import { metrics, type Histogram } from '@opentelemetry/api';
import type {
  DeliveryCountersSnapshot,
  NotificationDeliveryCounters,
} from '../delivery/notification-delivery-counters';

const METER_NAME = 'mist-notification';
const METER_VERSION = '0.1.0';

let registered = false;
let sweepRegistered = false;
let deliveryDurationHistogram: Histogram | null = null;

export type DeliveryDurationOutcome =
  | 'sent'
  | 'failed'
  | 'timeout'
  | 'rate_limited'
  | 'circuit_open';

export interface QueueDepthSnapshot {
  readonly strategy: Readonly<{
    waiting: number;
    active: number;
    delayed: number;
  }>;
  readonly ooAlert: Readonly<{
    waiting: number;
    active: number;
    delayed: number;
  }>;
}

function getOrCreateDurationHistogram(): Histogram {
  if (!deliveryDurationHistogram) {
    const meter = metrics.getMeter(METER_NAME, METER_VERSION);
    deliveryDurationHistogram = meter.createHistogram(
      'mist_notification_delivery_duration_ms',
      {
        description:
          'Notification channel delivery HTTP latency in milliseconds (N-09)',
        unit: 'ms',
      },
    );
  }
  return deliveryDurationHistogram;
}

/**
 * Records per-channel HTTP delivery latency into the OTel histogram (ms).
 * Low-cardinality attributes: `{ channel, outcome }`.
 */
export function recordDeliveryDurationMs(
  channel: string,
  durationMs: number,
  outcome: DeliveryDurationOutcome,
): void {
  if (!Number.isFinite(durationMs) || durationMs < 0) {
    return;
  }
  getOrCreateDurationHistogram().record(durationMs, { channel, outcome });
}

/**
 * Resets module-level OTel registration guards for unit tests.
 * @internal
 */
export function resetDeliveryMetricsForTests(): void {
  registered = false;
  sweepRegistered = false;
  deliveryDurationHistogram = null;
}

export function registerDeliveryMetrics(
  counters: NotificationDeliveryCounters,
  queueDepth: () => QueueDepthSnapshot,
): void {
  if (registered) return;
  const meter = metrics.getMeter(METER_NAME, METER_VERSION);
  const g = (n: string, f: keyof DeliveryCountersSnapshot, d: string) =>
    meter.createObservableGauge(n, { description: d }).addCallback((r) => {
      for (const [c, v] of Object.entries(counters.snapshot()[f]))
        r.observe(v, { channel: c });
    });
  g('mist_notification_delivered_total', 'delivered', 'Delivered count');
  g('mist_notification_failed_total', 'failed', 'Failed count');
  g('mist_notification_dead_letter_total', 'deadLettered', 'Dead-letter count');
  g('mist_notification_attempt_total', 'attempts', 'Attempt count');
  g('mist_notification_delivery_success_rate', 'successRate', 'Success rate');
  g('mist_notification_delivery_failure_rate', 'failureRate', 'Failure rate');
  g('mist_notification_timeout_total', 'timeouts', 'HTTP timeout count');
  g('mist_notification_feishu_ratelimit_total', 'rateLimited', 'Rate-limit');
  g('mist_notification_circuit_open_total', 'circuitOpen', 'Circuit-open');
  getOrCreateDurationHistogram();

  const queues: ReadonlyArray<{
    key: keyof QueueDepthSnapshot;
    label: 'strategy' | 'oo_alert';
  }> = [
    { key: 'strategy', label: 'strategy' },
    { key: 'ooAlert', label: 'oo_alert' },
  ];
  meter
    .createObservableGauge('mist_notification_queue_depth', {
      description:
        'Alert delivery BullMQ queue depth (waiting/active/delayed) by queue',
    })
    .addCallback((result) => {
      const snap = queueDepth();
      for (const { key, label } of queues) {
        const depth = snap[key];
        result.observe(depth.waiting, { state: 'waiting', queue: label });
        result.observe(depth.active, { state: 'active', queue: label });
        result.observe(depth.delayed, { state: 'delayed', queue: label });
      }
    });

  registered = true;
}

/** Registers the sweep-recovery gauge (M2); idempotent, one registration per process. */
export function registerSweepMetrics(recoveredTotal: () => number): void {
  if (sweepRegistered) return;
  const meter = metrics.getMeter(METER_NAME, METER_VERSION);
  meter
    .createObservableGauge('mist_notification_sweep_recovered_total', {
      description:
        'Stranded PENDING events re-enqueued by the delivery sweep (process-local)',
    })
    .addCallback((result) => {
      result.observe(recoveredTotal());
    });
  sweepRegistered = true;
}
