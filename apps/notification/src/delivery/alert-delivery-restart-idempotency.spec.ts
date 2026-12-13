import { ConfigService } from '@nestjs/config';
import {
  alertDeliveryChannelJobId,
  alertDeliveryChannelRetryJobId,
  alertDeliveryFanoutJobId,
  alertDeliverySweepFanoutJobId,
  PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
  PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
  PORTFOLIO_ALERT_CONTRACT_VERSION,
  type AlertDeliveryChannel,
  type AlertDeliveryChannelJobV2,
  type AlertDeliveryFanoutJobV2,
  type AlertDeliveryGroupDescriptor,
  type PortfolioAlertPayloadV1,
} from '@app/contracts';
import {
  NotificationChannel,
  Period,
  Security,
  StrategyAlertDelivery,
  StrategyAlertDeliveryStatus,
  StrategyAlertEvent,
  StrategyAlertStatus,
  StrategyDefinition,
  StrategySignal,
  StrategySignalKind,
  VirtualFillEventEntity,
} from '@app/shared-data';
import { FindOperator, QueryFailedError } from 'typeorm';
import { BarkChannelAdapter } from '../channels/bark.channel-adapter';
import { FeishuChannelAdapter } from '../channels/feishu.channel-adapter';
import type { NotificationHttpTransport } from '../channels/notification-http-transport';
import { VirtualFillLogService } from '../trading/virtual-fill-log.service';
import { AlertChannelDeliveryService } from './alert-channel-delivery.service';
import { AlertFanoutService } from './alert-fanout.service';
import type { NotificationClock } from './notification-clock';
import { NotificationDeliveryCounters } from './notification-delivery-counters';
import {
  PENDING_SWEEP_INTERVAL_MS,
  PENDING_SWEEP_STALENESS_MS,
  PendingAlertDeliverySweepService,
} from './pending-alert-delivery-sweep.service';

const FEISHU_WEBHOOK =
  'https://open.feishu.stress.test/open-apis/bot/v2/hook/trade';
const FEISHU_SECRET = 'stress-feishu-secret';
const BARK_SERVER_URL = 'https://bark.stress.test';
const BARK_DEVICE_KEY = 'stress-bark-device-key';

function dupError(constraint: string): QueryFailedError {
  const driver = Object.assign(
    new Error(`Duplicate entry for key '${constraint}'`),
    {
      code: 'ER_DUP_ENTRY',
      errno: 1062,
      sqlMessage: `Duplicate entry for key '${constraint}'`,
    },
  );
  return new QueryFailedError('INSERT', [], driver);
}

function matchesCond(actual: unknown, expected: unknown): boolean {
  if (expected instanceof FindOperator) {
    if (expected.type === 'in' && Array.isArray(expected.value)) {
      return (expected.value as unknown[]).includes(actual);
    }
    return actual === expected.value;
  }
  return actual === expected;
}

function matchesWhere<T extends object>(
  row: T,
  where?: Record<string, unknown> | readonly Record<string, unknown>[],
): boolean {
  if (!where) return true;
  if (Array.isArray(where)) {
    return where.some((clause) => matchesWhere(row, clause));
  }
  for (const [k, v] of Object.entries(where)) {
    if (!matchesCond((row as Record<string, unknown>)[k], v)) return false;
  }
  return true;
}

interface HttpCallRecord {
  readonly channel: 'feishu' | 'bark';
  readonly status: number;
  readonly body: Record<string, unknown>;
}

/**
 * Full-stack notification delivery test bench with real Feishu/Bark adapters,
 * controllable HTTP fault injection, injectable clock, in-memory TypeORM repos
 * (including QueryBuilder for sweep), and deterministic BullMQ jobId dedupe.
 */
function createNotificationBench(initialNowIso: string) {
  let currentNow = new Date(initialNowIso);
  const clock: NotificationClock = {
    now: () => new Date(currentNow.getTime()),
  };
  const advanceClockMs = (ms: number): void => {
    currentNow = new Date(currentNow.getTime() + ms);
  };

  const signals: StrategySignal[] = [];
  const alertEvents: StrategyAlertEvent[] = [];
  const deliveries: StrategyAlertDelivery[] = [];
  const virtualFills: VirtualFillEventEntity[] = [];
  const securities: Security[] = [
    Object.assign(new Security(), {
      id: 101,
      code: '600519.SH',
      name: 'StressEquity',
    }),
  ];
  const definitions: StrategyDefinition[] = [
    Object.assign(new StrategyDefinition(), {
      id: 10,
      name: 'PortfolioStressStrat',
    }),
  ];

  let nextDeliveryId = 1;
  let nextVirtualFillId = 1;

  // Fault injection controls
  let barkHttpStatus = 200;
  let feishuHttpStatus = 200;
  const httpCalls: HttpCallRecord[] = [];

  const transport: NotificationHttpTransport = {
    fetch: async (url, init) => {
      const channel: 'feishu' | 'bark' = url.includes('feishu')
        ? 'feishu'
        : 'bark';
      const status = channel === 'feishu' ? feishuHttpStatus : barkHttpStatus;
      const body =
        typeof init?.body === 'string'
          ? (JSON.parse(init.body) as Record<string, unknown>)
          : {};
      httpCalls.push({ channel, status, body });

      if (status !== 200) {
        return {
          ok: false,
          status,
          body: { cancel: async () => undefined },
          json: async () => ({ message: `HTTP ${status}` }),
        } as unknown as Response;
      }
      return {
        ok: true,
        status: 200,
        body: { cancel: async () => undefined },
        json: async () =>
          channel === 'feishu'
            ? { StatusCode: 0, StatusMessage: 'ok' }
            : { code: 200, message: 'success' },
      } as unknown as Response;
    },
  };

  const config = new ConfigService({
    FEISHU_TRADE_WEBHOOK_URL: FEISHU_WEBHOOK,
    FEISHU_TRADE_SECRET: FEISHU_SECRET,
    BARK_ENABLED: true,
    BARK_SERVER_URL: BARK_SERVER_URL,
    BARK_DEVICE_KEY: BARK_DEVICE_KEY,
  });

  const feishuAdapter = new FeishuChannelAdapter(
    config,
    'NOTIFICATION_FEISHU_WEBHOOK',
    'NOTIFICATION_FEISHU_SECRET',
    { nowSeconds: () => Math.floor(clock.now().getTime() / 1_000) },
    transport,
  );
  const barkAdapter = new BarkChannelAdapter(config, transport);
  const adapters = [feishuAdapter, barkAdapter] as const;

  const alertEventsRepo = {
    find: async (opts?: { where?: Record<string, unknown> }) =>
      alertEvents.filter((row) => matchesWhere(row, opts?.where)),
    update: async (
      criteria: number | Record<string, unknown>,
      patch: Partial<StrategyAlertEvent>,
    ) => {
      for (const row of alertEvents) {
        const hit =
          typeof criteria === 'number'
            ? row.id === criteria
            : matchesWhere(row, criteria);
        if (hit) Object.assign(row, patch);
      }
    },
    createQueryBuilder: () => {
      let joinMissingDelivery = false;
      let statusFilter: StrategyAlertStatus | undefined;
      let cutoffFilter: Date | undefined;
      let limitVal = 100;
      const qb = {
        leftJoin: () => qb,
        where: (_expr: string, params?: Record<string, unknown>) => {
          if (params?.status) {
            statusFilter = params.status as StrategyAlertStatus;
          }
          return qb;
        },
        andWhere: (expr: string, params?: Record<string, unknown>) => {
          if (expr.includes('IS NULL')) {
            joinMissingDelivery = true;
          }
          if (params?.cutoff instanceof Date) {
            cutoffFilter = params.cutoff;
          }
          return qb;
        },
        orderBy: () => qb,
        limit: (n: number) => {
          limitVal = n;
          return qb;
        },
        getMany: async () =>
          alertEvents
            .filter((ev) => {
              if (statusFilter && ev.status !== statusFilter) return false;
              if (
                cutoffFilter &&
                ev.createdAt.getTime() > cutoffFilter.getTime()
              ) {
                return false;
              }
              if (joinMissingDelivery) {
                const hasAnyDelivery = deliveries.some(
                  (d) => d.strategyAlertEventId === ev.id,
                );
                if (hasAnyDelivery) return false;
              }
              return true;
            })
            .sort((a, b) => a.id - b.id)
            .slice(0, limitVal),
      };
      return qb;
    },
  };

  const signalsRepo = {
    find: async (opts?: { where?: Record<string, unknown> }) =>
      signals.filter((row) => matchesWhere(row, opts?.where)),
  };
  const securitiesRepo = {
    find: async (opts?: { where?: Record<string, unknown> }) =>
      securities.filter((row) => matchesWhere(row, opts?.where)),
  };
  const definitionsRepo = {
    find: async (opts?: { where?: Record<string, unknown> }) =>
      definitions.filter((row) => matchesWhere(row, opts?.where)),
  };
  const deliveriesRepo = {
    find: async (opts?: { where?: Record<string, unknown> }) =>
      deliveries.filter((row) => matchesWhere(row, opts?.where)),
    save: async (
      payload:
        | Partial<StrategyAlertDelivery>
        | readonly Partial<StrategyAlertDelivery>[],
    ) => {
      const items = Array.isArray(payload) ? payload : [payload];
      const saved: StrategyAlertDelivery[] = [];
      for (const item of items) {
        const dup = deliveries.some(
          (existing) =>
            existing.strategyAlertEventId === item.strategyAlertEventId &&
            existing.channel === item.channel,
        );
        if (dup) {
          throw dupError('uq_strategy_alert_deliveries_event_channel');
        }
        const row = Object.assign(new StrategyAlertDelivery(), item, {
          id: nextDeliveryId++,
        });
        deliveries.push(row);
        saved.push(row);
      }
      return Array.isArray(payload) ? saved : saved[0];
    },
    update: async (
      criteria: number | Record<string, unknown>,
      patch: Partial<StrategyAlertDelivery>,
    ) => {
      for (const row of deliveries) {
        const hit =
          typeof criteria === 'number'
            ? row.id === criteria
            : matchesWhere(row, criteria);
        if (hit) Object.assign(row, patch);
      }
    },
  };
  const virtualFillsRepo = {
    insert: async (payload: Partial<VirtualFillEventEntity>) => {
      if (
        virtualFills.some(
          (existing) => existing.alertEventId === payload.alertEventId,
        )
      ) {
        throw dupError('uq_virtual_fill_events_alert_event_id');
      }
      virtualFills.push(
        Object.assign(new VirtualFillEventEntity(), payload, {
          id: String(nextVirtualFillId++),
        }),
      );
    },
    find: async () =>
      [...virtualFills].sort((a, b) => Number(a.id) - Number(b.id)),
  };

  // Simulated BullMQ queue enforcing deterministic jobId deduplication
  const seenJobIds = new Set<string>();
  const pendingFanoutJobs: AlertDeliveryFanoutJobV2[] = [];
  const pendingChannelJobs: AlertDeliveryChannelJobV2[] = [];

  const queue = {
    enqueueFanout: async (
      group: AlertDeliveryGroupDescriptor,
      alertEventIds: readonly number[],
    ) => {
      const job: AlertDeliveryFanoutJobV2 = {
        contractVersion: 2,
        group,
        alertEventIds: [...alertEventIds],
      };
      const jobId = alertDeliveryFanoutJobId(job);
      if (seenJobIds.has(jobId)) return;
      seenJobIds.add(jobId);
      pendingFanoutJobs.push(job);
    },
    enqueueSweepFanout: async (
      group: AlertDeliveryGroupDescriptor,
      alertEventIds: readonly number[],
      sweepSlot?: number,
    ) => {
      const job: AlertDeliveryFanoutJobV2 = {
        contractVersion: 2,
        group,
        alertEventIds: [...alertEventIds],
      };
      const jobId = alertDeliverySweepFanoutJobId(job, sweepSlot);
      if (seenJobIds.has(jobId)) return;
      seenJobIds.add(jobId);
      pendingFanoutJobs.push(job);
    },
    enqueueChannel: async (
      group: AlertDeliveryGroupDescriptor,
      alertEventIds: readonly number[],
      channel: AlertDeliveryChannel,
    ) => {
      const job: AlertDeliveryChannelJobV2 = {
        contractVersion: 2,
        group,
        channel,
        alertEventIds: [...alertEventIds],
      };
      const jobId = alertDeliveryChannelJobId(job);
      if (seenJobIds.has(jobId)) return;
      seenJobIds.add(jobId);
      pendingChannelJobs.push(job);
    },
    enqueueChannelRetry: async (
      group: AlertDeliveryGroupDescriptor,
      alertEventIds: readonly number[],
      channel: AlertDeliveryChannel,
      retryGeneration: number,
    ) => {
      const job: AlertDeliveryChannelJobV2 = {
        contractVersion: 2,
        group,
        channel,
        alertEventIds: [...alertEventIds],
      };
      const jobId = alertDeliveryChannelRetryJobId(job, retryGeneration);
      if (seenJobIds.has(jobId)) return;
      seenJobIds.add(jobId);
      pendingChannelJobs.push(job);
    },
  };

  const fanoutService = new AlertFanoutService(
    alertEventsRepo as never,
    deliveriesRepo as never,
    adapters,
    queue as never,
  );
  const fillLogService = new VirtualFillLogService(virtualFillsRepo as never);
  const channelDeliveryService = new AlertChannelDeliveryService(
    alertEventsRepo as never,
    signalsRepo as never,
    securitiesRepo as never,
    deliveriesRepo as never,
    definitionsRepo as never,
    adapters,
    new NotificationDeliveryCounters(),
    fillLogService,
    clock,
  );
  const sweepService = new PendingAlertDeliverySweepService(
    alertEventsRepo as never,
    signalsRepo as never,
    queue as never,
    clock,
    deliveriesRepo as never,
    adapters,
  );

  const drainQueuedJobs = async (swallowTransient = false): Promise<void> => {
    while (pendingFanoutJobs.length > 0 || pendingChannelJobs.length > 0) {
      while (pendingFanoutJobs.length > 0) {
        const job = pendingFanoutJobs.shift()!;
        await fanoutService.run(job);
      }
      while (pendingChannelJobs.length > 0) {
        const job = pendingChannelJobs.shift()!;
        try {
          await channelDeliveryService.run(job, 0, 5);
        } catch (error) {
          if (!swallowTransient) throw error;
        }
      }
    }
  };

  const seedPortfolioEvent = (params: {
    readonly eventId: number;
    readonly signalId: number;
    readonly payload: PortfolioAlertPayloadV1;
  }) => {
    const sig = Object.assign(new StrategySignal(), {
      id: params.signalId,
      strategyDefinitionId: 10,
      strategyVersionId: 1,
      securityId: 101,
      period: params.payload.period as Period,
      signalTime: new Date(params.payload.effectiveTime),
      signalKind:
        params.payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_BUY_FILL
          ? StrategySignalKind.ENTRY
          : StrategySignalKind.EXIT,
      signalType:
        params.payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_BUY_FILL
          ? 'PORTFOLIO_BUY_FILL'
          : 'PORTFOLIO_RISK_EXIT',
      contextSnapshot: { portfolioAlert: params.payload },
      decisionTrace: { eventCategory: params.payload.eventCategory },
      ruleSnapshot: {},
      createdAt: clock.now(),
    });
    const ev = Object.assign(new StrategyAlertEvent(), {
      id: params.eventId,
      strategySignalId: params.signalId,
      status: StrategyAlertStatus.PENDING,
      dedupeKey: `portfolio-v1:10:1:101:${params.payload.period}:${params.payload.tickKind}:${params.payload.eventCategory}:BUY:${Date.parse(params.payload.effectiveTime)}:0`,
      createdAt: clock.now(),
    });
    signals.push(sig);
    alertEvents.push(ev);
    return { sig, ev };
  };

  return {
    clock,
    advanceClockMs,
    signals,
    alertEvents,
    deliveries,
    virtualFills,
    httpCalls,
    setBarkHttpStatus: (status: number) => {
      barkHttpStatus = status;
    },
    setFeishuHttpStatus: (status: number) => {
      feishuHttpStatus = status;
    },
    queue,
    fanoutService,
    channelDeliveryService,
    sweepService,
    drainQueuedJobs,
    seedPortfolioEvent,
  };
}

function makeBuyFillPayload(): PortfolioAlertPayloadV1 {
  return {
    contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
    eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
    securityCode: '600519.SH',
    period: 5,
    tickKind: 'BAR_CLOSE_5M',
    effectiveTime: '2026-08-04T02:05:00.000Z',
    tradingDay: '2026-08-04',
    strategyId: 'def-10-v1-p30',
    fill: {
      side: 'BUY',
      quantity: 10_000,
      priceLi: '10255',
      grossAmountLi: '102550000',
      feesLi: '30765',
      netAmountLi: '-102580765',
      fillTime: '2026-08-04T02:05:00.000Z',
      originReason: 'rule_buy_matched',
    },
    accountSnapshot: {
      totalPhysicalCashLi: '97419235',
      positionShares: 10_000,
      totalNavLi: '199969235',
      tradingDay: '2026-08-04',
    },
  };
}

function makeRiskExitPayload(): PortfolioAlertPayloadV1 {
  return {
    contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
    eventCategory: PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
    securityCode: '600519.SH',
    period: 5,
    tickKind: 'BAR_CLOSE_5M',
    effectiveTime: '2026-08-05T02:05:00.000Z',
    tradingDay: '2026-08-05',
    strategyId: 'def-10-v1-p30',
    riskExit: {
      exitKind: 'trailing_stop',
      reason: 'INTRADAY_5M_TRAILING_STOP',
      urgentRiskCut: true,
      triggerPrice: 10.5,
      lockoutReason: 'same_day_exit_lockout',
    },
  };
}

describe('Restart & PendingAlertDeliverySweepService Zero-Duplicate Delivery Stress Suite (S3-C)', () => {
  it('Scenario A (half-failure + crash + 2 sweep rounds): Feishu sent=1, Bark success=1 (total 2 incl. 503), parent DELIVERED, virtual_fill_events=1', async () => {
    const bench = createNotificationBench('2026-08-04T02:05:01.000Z');
    const payload = makeBuyFillPayload();
    bench.seedPortfolioEvent({ eventId: 1, signalId: 1, payload });

    // Initial delivery: Feishu 200 (SENT), Bark 503 (FAILED) + simulated crash before reconciliation
    bench.setFeishuHttpStatus(200);
    bench.setBarkHttpStatus(503);

    const group: AlertDeliveryGroupDescriptor = {
      securityId: 101,
      effectiveTime: payload.effectiveTime,
      tradingDay: payload.tradingDay,
    };
    await bench.queue.enqueueFanout(group, [1]);
    await bench.drainQueuedJobs(true);

    // Mid-state after half-failure crash: Feishu SENT, Bark FAILED, parent still PENDING, 1 fill written
    expect(bench.alertEvents[0].status).toBe(StrategyAlertStatus.PENDING);
    expect(
      bench.deliveries.find((d) => d.channel === NotificationChannel.FEISHU)
        ?.status,
    ).toBe(StrategyAlertDeliveryStatus.SENT);
    expect(
      bench.deliveries.find((d) => d.channel === NotificationChannel.BARK)
        ?.status,
    ).toBe(StrategyAlertDeliveryStatus.FAILED);
    expect(bench.virtualFills).toHaveLength(1);

    // Simulate restart + advance NOTIFICATION_CLOCK past sweep staleness grace period; Bark recovers to 200
    bench.advanceClockMs(PENDING_SWEEP_STALENESS_MS + 10_000);
    bench.setBarkHttpStatus(200);

    // Execute 2 consecutive sweep rounds + drain
    await bench.sweepService.sweep();
    await bench.drainQueuedJobs(false);
    await bench.sweepService.sweep();
    await bench.drainQueuedJobs(false);

    const feishuCalls = bench.httpCalls.filter((c) => c.channel === 'feishu');
    const barkCalls = bench.httpCalls.filter((c) => c.channel === 'bark');
    const barkSuccessCalls = barkCalls.filter((c) => c.status === 200);

    // Hard assertions: ZERO duplicate pushes across restart & 2 sweep passes
    expect(feishuCalls).toHaveLength(1);
    expect(barkSuccessCalls).toHaveLength(1);
    expect(barkCalls).toHaveLength(2); // 1st 503 failure + 2nd 200 recovery
    expect(bench.alertEvents[0].status).toBe(StrategyAlertStatus.DELIVERED);
    expect(bench.virtualFills).toHaveLength(1);
    expect(bench.virtualFills[0].netAmount).toBe('-102580765');
  });

  it('Scenario B (both channels SENT but crashed before reconcile): sweep converges parent to DELIVERED with 0 new Feishu/Bark HTTP calls', async () => {
    const bench = createNotificationBench('2026-08-04T02:05:01.000Z');
    const payload = makeBuyFillPayload();
    bench.seedPortfolioEvent({ eventId: 2, signalId: 2, payload });

    // Pre-populate DB as if both channels wrote SENT right before a process crash skipped reconcile
    bench.deliveries.push(
      Object.assign(new StrategyAlertDelivery(), {
        id: 1,
        strategyAlertEventId: 2,
        channel: NotificationChannel.FEISHU,
        status: StrategyAlertDeliveryStatus.SENT,
        attemptCount: 1,
        sentAt: bench.clock.now(),
      }),
      Object.assign(new StrategyAlertDelivery(), {
        id: 2,
        strategyAlertEventId: 2,
        channel: NotificationChannel.BARK,
        status: StrategyAlertDeliveryStatus.SENT,
        attemptCount: 1,
        sentAt: bench.clock.now(),
      }),
    );
    expect(bench.alertEvents[0].status).toBe(StrategyAlertStatus.PENDING);

    // Advance clock past sweep staleness and run sweep compensation
    bench.advanceClockMs(PENDING_SWEEP_STALENESS_MS + 5_000);
    await bench.sweepService.sweep();
    await bench.drainQueuedJobs(false);

    expect(bench.httpCalls).toHaveLength(0);
    expect(bench.alertEvents[0].status).toBe(StrategyAlertStatus.DELIVERED);
    expect(bench.sweepService.getRecoveredTotal()).toBe(1);
  });

  it('Scenario C (3x concurrent deliver.fanout & 3x concurrent deliver.channel replay): Feishu=1, Bark=1, exact fill count', async () => {
    const bench = createNotificationBench('2026-08-04T02:05:01.000Z');
    const fillPayload = makeBuyFillPayload();
    bench.seedPortfolioEvent({ eventId: 3, signalId: 3, payload: fillPayload });

    const group: AlertDeliveryGroupDescriptor = {
      securityId: 101,
      effectiveTime: fillPayload.effectiveTime,
      tradingDay: fillPayload.tradingDay,
    };
    const fanoutJob: AlertDeliveryFanoutJobV2 = {
      contractVersion: 2,
      group,
      alertEventIds: [3],
    };

    // 3x concurrent deliver.fanout invocations directly against AlertFanoutService
    await Promise.all([
      bench.fanoutService.run(fanoutJob),
      bench.fanoutService.run(fanoutJob),
      bench.fanoutService.run(fanoutJob),
    ]);

    // 3x concurrent deliver.channel invocations per channel directly against AlertChannelDeliveryService
    const feishuJob: AlertDeliveryChannelJobV2 = {
      contractVersion: 2,
      group,
      channel: 'feishu',
      alertEventIds: [3],
    };
    const barkJob: AlertDeliveryChannelJobV2 = {
      contractVersion: 2,
      group,
      channel: 'bark',
      alertEventIds: [3],
    };
    await Promise.all([
      bench.channelDeliveryService.run(feishuJob, 0, 5),
      bench.channelDeliveryService.run(feishuJob, 0, 5),
      bench.channelDeliveryService.run(feishuJob, 0, 5),
      bench.channelDeliveryService.run(barkJob, 0, 5),
      bench.channelDeliveryService.run(barkJob, 0, 5),
      bench.channelDeliveryService.run(barkJob, 0, 5),
    ]);

    expect(bench.httpCalls.filter((c) => c.channel === 'feishu')).toHaveLength(
      1,
    );
    expect(bench.httpCalls.filter((c) => c.channel === 'bark')).toHaveLength(1);
    expect(bench.alertEvents[0].status).toBe(StrategyAlertStatus.DELIVERED);
    expect(bench.virtualFills).toHaveLength(1);

    // Also verify RISK_EXIT under 3x concurrent replay writes 0 virtual_fill_events
    const riskPayload = makeRiskExitPayload();
    bench.seedPortfolioEvent({ eventId: 4, signalId: 4, payload: riskPayload });
    const riskGroup: AlertDeliveryGroupDescriptor = {
      securityId: 101,
      effectiveTime: riskPayload.effectiveTime,
      tradingDay: riskPayload.tradingDay,
    };
    await Promise.all([
      bench.fanoutService.run({
        contractVersion: 2,
        group: riskGroup,
        alertEventIds: [4],
      }),
      bench.fanoutService.run({
        contractVersion: 2,
        group: riskGroup,
        alertEventIds: [4],
      }),
      bench.fanoutService.run({
        contractVersion: 2,
        group: riskGroup,
        alertEventIds: [4],
      }),
    ]);
    await Promise.all([
      bench.channelDeliveryService.run(
        {
          contractVersion: 2,
          group: riskGroup,
          channel: 'feishu',
          alertEventIds: [4],
        },
        0,
        5,
      ),
      bench.channelDeliveryService.run(
        {
          contractVersion: 2,
          group: riskGroup,
          channel: 'feishu',
          alertEventIds: [4],
        },
        0,
        5,
      ),
      bench.channelDeliveryService.run(
        {
          contractVersion: 2,
          group: riskGroup,
          channel: 'bark',
          alertEventIds: [4],
        },
        0,
        5,
      ),
      bench.channelDeliveryService.run(
        {
          contractVersion: 2,
          group: riskGroup,
          channel: 'bark',
          alertEventIds: [4],
        },
        0,
        5,
      ),
    ]);
    expect(bench.httpCalls.filter((c) => c.channel === 'feishu')).toHaveLength(
      2,
    );
    expect(bench.httpCalls.filter((c) => c.channel === 'bark')).toHaveLength(2);
    // Still strictly 1 virtual fill (RISK_EXIT wrote 0)
    expect(bench.virtualFills).toHaveLength(1);
  });

  it('P0-8: delivers same-day 15:00 signal after 09:30 fill sharing identical (securityId, effectiveTime) and recovers stranded batch via Sweep Pass 1 & 2 without jobId deadlock', async () => {
    const bench = createNotificationBench('2026-08-04T07:00:01.000Z');
    const sharedEffectiveTime = '2026-08-04T07:00:00.000Z'; // 15:00:00+08:00
    const group: AlertDeliveryGroupDescriptor = {
      securityId: 101,
      effectiveTime: sharedEffectiveTime,
      tradingDay: '2026-08-04',
    };

    // 1. 09:30 next_bar_open fill (event 101) completes primary delivery -> primary jobIds remain in BullMQ completed set
    const fillPayload = {
      ...makeBuyFillPayload(),
      effectiveTime: sharedEffectiveTime,
    };
    bench.seedPortfolioEvent({
      eventId: 101,
      signalId: 101,
      payload: fillPayload,
    });
    bench.setFeishuHttpStatus(200);
    bench.setBarkHttpStatus(200);
    await bench.queue.enqueueFanout(group, [101]);
    await bench.drainQueuedJobs(false);

    expect(bench.alertEvents[0].status).toBe(StrategyAlertStatus.DELIVERED);
    expect(bench.httpCalls).toHaveLength(2);

    // 2. Same-day 15:00 new signal (event 102) shares same (securityId, effectiveTime) -> MUST NOT collide with 101
    const exitPayload = {
      ...makeRiskExitPayload(),
      effectiveTime: sharedEffectiveTime,
      tradingDay: '2026-08-04',
    };
    bench.seedPortfolioEvent({
      eventId: 102,
      signalId: 102,
      payload: exitPayload,
    });
    await bench.queue.enqueueFanout(group, [102]);
    await bench.drainQueuedJobs(false);

    expect(bench.alertEvents[1].status).toBe(StrategyAlertStatus.DELIVERED);
    expect(bench.httpCalls).toHaveLength(4);

    // 3. Stranded event 103 (same securityId + effectiveTime) recovers in Sweep Pass 1 -> creates PENDING rows & dispatches channel without colliding with 101/102
    bench.seedPortfolioEvent({
      eventId: 103,
      signalId: 103,
      payload: exitPayload,
    });
    // Simulate Bark returning 503 during Sweep Pass 1 so event 103 remains PENDING for Pass 2
    bench.setBarkHttpStatus(503);
    bench.advanceClockMs(PENDING_SWEEP_STALENESS_MS + 10_000);
    await bench.sweepService.sweep();
    await bench.drainQueuedJobs(true);

    expect(bench.alertEvents[2].status).toBe(StrategyAlertStatus.PENDING);
    expect(
      bench.deliveries.find(
        (d) =>
          d.strategyAlertEventId === 103 &&
          d.channel === NotificationChannel.FEISHU,
      )?.status,
    ).toBe(StrategyAlertDeliveryStatus.SENT);

    // 4. Sweep Pass 2 (1 minute later) uses a new sweepSlot and recovers Bark without colliding with Pass 1
    bench.setBarkHttpStatus(200);
    bench.advanceClockMs(PENDING_SWEEP_INTERVAL_MS);
    await bench.sweepService.sweep();
    await bench.drainQueuedJobs(false);

    expect(bench.alertEvents[2].status).toBe(StrategyAlertStatus.DELIVERED);
  });
});
