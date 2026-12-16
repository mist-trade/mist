import { metrics } from '@opentelemetry/api';
import { NotificationDeliveryCounters } from '../delivery/notification-delivery-counters';
import {
  recordDeliveryDurationMs,
  registerDeliveryMetrics,
  resetDeliveryMetricsForTests,
} from './delivery-metrics';

describe('delivery-metrics (N-09 OTel gauges & histogram)', () => {
  afterEach(() => {
    resetDeliveryMetricsForTests();
    jest.restoreAllMocks();
  });

  it('registers delivery success/failure rate, timeout, Feishu rate-limit, circuit-open gauges, and duration histogram', () => {
    const gaugeCallbacks = new Map<
      string,
      (result: { observe: jest.Mock }) => void
    >();
    const histogramRecord = jest.fn();
    const createHistogram = jest.fn().mockReturnValue({
      record: histogramRecord,
    });
    const createObservableGauge = jest.fn((name: string) => ({
      addCallback: (cb: (result: { observe: jest.Mock }) => void) => {
        gaugeCallbacks.set(name, cb);
      },
    }));

    jest.spyOn(metrics, 'getMeter').mockReturnValue({
      createObservableGauge,
      createHistogram,
    } as never);

    const counters = new NotificationDeliveryCounters();
    counters.recordAttempt('feishu');
    counters.recordSent('feishu');
    counters.recordAttempt('feishu');
    counters.recordFailure('feishu');
    counters.recordRateLimited('feishu');

    counters.recordAttempt('bark');
    counters.recordFailure('bark');
    counters.recordTimeout('bark');
    counters.recordAttempt('bark');
    counters.recordFailure('bark');
    counters.recordCircuitOpen('bark');

    registerDeliveryMetrics(counters, () => ({
      strategy: { waiting: 1, active: 2, delayed: 3 },
      ooAlert: { waiting: 0, active: 0, delayed: 0 },
    }));

    expect(createHistogram).toHaveBeenCalledWith(
      'mist_notification_delivery_duration_ms',
      expect.objectContaining({ unit: 'ms' }),
    );

    const observeMetric = (name: string) => {
      const cb = gaugeCallbacks.get(name);
      expect(cb).toBeDefined();
      const observe = jest.fn();
      cb!({ observe });
      return observe.mock.calls;
    };

    expect(observeMetric('mist_notification_delivery_success_rate')).toEqual(
      expect.arrayContaining([
        [0.5, { channel: 'feishu' }],
        [0, { channel: 'bark' }],
      ]),
    );
    expect(observeMetric('mist_notification_delivery_failure_rate')).toEqual(
      expect.arrayContaining([
        [0.5, { channel: 'feishu' }],
        [1, { channel: 'bark' }],
      ]),
    );
    expect(observeMetric('mist_notification_timeout_total')).toEqual([
      [1, { channel: 'bark' }],
    ]);
    expect(observeMetric('mist_notification_feishu_ratelimit_total')).toEqual([
      [1, { channel: 'feishu' }],
    ]);
    expect(observeMetric('mist_notification_circuit_open_total')).toEqual([
      [1, { channel: 'bark' }],
    ]);

    recordDeliveryDurationMs('feishu', 142, 'sent');
    recordDeliveryDurationMs('bark', 3001, 'timeout');
    recordDeliveryDurationMs('bark', 0, 'circuit_open');
    recordDeliveryDurationMs('feishu', -5, 'failed'); // ignored

    expect(histogramRecord).toHaveBeenCalledTimes(3);
    expect(histogramRecord).toHaveBeenNthCalledWith(1, 142, {
      channel: 'feishu',
      outcome: 'sent',
    });
    expect(histogramRecord).toHaveBeenNthCalledWith(2, 3001, {
      channel: 'bark',
      outcome: 'timeout',
    });
    expect(histogramRecord).toHaveBeenNthCalledWith(3, 0, {
      channel: 'bark',
      outcome: 'circuit_open',
    });
  });
});
