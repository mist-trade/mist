import { StrategyAlertDelivery } from '@app/shared-data';
import {
  PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
  PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
  PORTFOLIO_ALERT_CONTEXT_KEY,
  PORTFOLIO_ALERT_CONTRACT_VERSION,
  PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
} from '@app/contracts';
import {
  PendingAlertDeliverySweepService,
  PENDING_SWEEP_INTERVAL_MS,
  PENDING_SWEEP_STALENESS_MS,
  PENDING_SWEEP_MAX_PER_PASS,
} from './pending-alert-delivery-sweep.service';

function createQueryBuilder(rows: unknown[] = []) {
  const qb = {
    leftJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(rows),
  };
  return qb;
}

function createService(strandedRows: unknown[] = []) {
  const qb = createQueryBuilder(strandedRows);
  const alertEvents = {
    createQueryBuilder: jest.fn().mockReturnValue(qb),
    find: jest.fn().mockResolvedValue(strandedRows),
  };
  const deliveries = {
    find: jest.fn().mockResolvedValue([]),
  };
  const signals = {
    find: jest.fn(),
  };
  const queue = {
    enqueueFanout: jest.fn().mockResolvedValue(undefined),
    enqueueSweepFanout: jest.fn().mockResolvedValue(undefined),
  };
  const service = new PendingAlertDeliverySweepService(
    alertEvents as never,
    signals as never,
    queue as never,
  );
  return { service, alertEvents, qb, deliveries, signals, queue };
}

function pendingEvent(id: number, createdAt: Date, strategySignalId: number) {
  return { id, status: 'pending', createdAt, strategySignalId };
}

function signal(id: number, securityId = 9) {
  return {
    id,
    securityId,
    period: 30,
    signalTime: new Date('2026-08-12T01:35:00.000Z'), // 09:35 CST → eff 09:35 CST
  };
}

describe('PendingAlertDeliverySweepService', () => {
  it('exports bounded constants', () => {
    expect(PENDING_SWEEP_INTERVAL_MS).toBe(60_000);
    expect(PENDING_SWEEP_STALENESS_MS).toBe(5 * 60_000);
    expect(PENDING_SWEEP_MAX_PER_PASS).toBe(100);
  });

  it('re-enqueues stranded events grouped by (securityId, effectiveTime) using enqueueSweepFanout', async () => {
    const stale = new Date(Date.now() - PENDING_SWEEP_STALENESS_MS - 1000);
    const { service, alertEvents, qb, signals, queue } = createService([
      pendingEvent(1, stale, 5),
      pendingEvent(2, stale, 6), // same signal seal moment → same group
    ]);
    signals.find.mockResolvedValue([signal(5), signal(6)]);

    await service.sweep();

    expect(alertEvents.createQueryBuilder).toHaveBeenCalledWith('e');
    expect(qb.leftJoin).toHaveBeenCalledWith(
      StrategyAlertDelivery,
      'd',
      'd.strategyAlertEventId = e.id',
    );
    expect(qb.andWhere).toHaveBeenCalledWith('d.id IS NULL');
    expect(qb.orderBy).toHaveBeenCalledWith('e.id', 'ASC');
    expect(qb.limit).toHaveBeenCalledWith(PENDING_SWEEP_MAX_PER_PASS);

    // both events share one (securityId, effectiveTime) group → ONE sweep fanout job
    expect(queue.enqueueSweepFanout).toHaveBeenCalledTimes(1);
    expect(queue.enqueueSweepFanout).toHaveBeenCalledWith(
      {
        securityId: 9,
        effectiveTime: '2026-08-12T01:35:00.000Z',
        tradingDay: '2026-08-12',
      },
      [1, 2],
      expect.any(Number),
    );
    expect(queue.enqueueFanout).not.toHaveBeenCalled();
    expect(service.getRecoveredTotal()).toBe(2);
  });

  it('discovers a stranded event behind >100 in-flight PENDING rows via SQL LEFT JOIN', async () => {
    const stale = new Date(Date.now() - PENDING_SWEEP_STALENESS_MS - 1000);
    const strandedId = 150;
    const { service, alertEvents, qb, deliveries, signals, queue } =
      createService([pendingEvent(strandedId, stale, 500)]);
    signals.find.mockResolvedValue([signal(500)]);

    await service.sweep();

    // Must filter via SQL LEFT JOIN rather than fetching alertEvents.find({ take: 100 }) first
    expect(alertEvents.find).not.toHaveBeenCalled();
    expect(deliveries.find).not.toHaveBeenCalled();
    expect(qb.leftJoin).toHaveBeenCalledWith(
      StrategyAlertDelivery,
      'd',
      'd.strategyAlertEventId = e.id',
    );
    expect(qb.andWhere).toHaveBeenCalledWith('d.id IS NULL');
    expect(queue.enqueueSweepFanout).toHaveBeenCalledTimes(1);
    expect(queue.enqueueSweepFanout).toHaveBeenCalledWith(
      {
        securityId: 9,
        effectiveTime: '2026-08-12T01:35:00.000Z',
        tradingDay: '2026-08-12',
      },
      [strandedId],
      expect.any(Number),
    );
  });

  it('separates groups across different effective moments', async () => {
    const stale = new Date(Date.now() - PENDING_SWEEP_STALENESS_MS - 1000);
    const { service, signals, queue } = createService([
      pendingEvent(1, stale, 5),
      pendingEvent(2, stale, 6),
    ]);
    signals.find.mockResolvedValue([
      signal(5),
      { ...signal(6), signalTime: new Date('2026-08-12T01:30:00.000Z') }, // 09:30 CST → different slot
    ]);

    await service.sweep();

    expect(queue.enqueueSweepFanout).toHaveBeenCalledTimes(2);
    expect(service.getRecoveredTotal()).toBe(2);
  });

  it('skips events whose signal row is missing (cannot derive the group)', async () => {
    const stale = new Date(Date.now() - PENDING_SWEEP_STALENESS_MS - 1000);
    const { service, signals, queue } = createService([
      pendingEvent(1, stale, 999),
    ]);
    signals.find.mockResolvedValue([]);

    await service.sweep();

    expect(queue.enqueueSweepFanout).not.toHaveBeenCalled();
    expect(service.getRecoveredTotal()).toBe(0);
  });

  it('bounds query with staleness cutoff and PENDING_SWEEP_MAX_PER_PASS limit', async () => {
    const { service, qb, queue } = createService([]);

    await service.sweep();

    expect(qb.where).toHaveBeenCalledWith('e.status = :status', {
      status: 'pending',
    });
    expect(qb.andWhere).toHaveBeenCalledWith('e.createdAt <= :cutoff', {
      cutoff: expect.any(Date),
    });
    expect(qb.limit).toHaveBeenCalledWith(PENDING_SWEEP_MAX_PER_PASS);
    expect(queue.enqueueSweepFanout).not.toHaveBeenCalled();
  });

  it('does not run overlapping passes (async re-entrancy guard)', async () => {
    const { service, qb, signals, queue } = createService();
    let release: () => void = () => undefined;
    qb.getMany.mockReturnValue(
      new Promise((resolve) => {
        release = () => resolve([pendingEvent(1, new Date(), 5)]);
      }),
    );
    signals.find.mockResolvedValue([signal(5)]);

    const first = service.sweep();
    // Second pass while the first is still awaiting must be a no-op.
    await service.sweep();
    release();
    await first;

    expect(queue.enqueueSweepFanout).toHaveBeenCalledTimes(1);
  });

  it('derives staleness cutoff deterministically from injected NotificationClock', async () => {
    const fixedNow = new Date('2026-10-15T02:10:00.000Z');
    const qb = createQueryBuilder([]);
    const alertEvents = {
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    };
    const signals = { find: jest.fn() };
    const queue = {
      enqueueSweepFanout: jest.fn().mockResolvedValue(undefined),
    };
    const service = new PendingAlertDeliverySweepService(
      alertEvents as never,
      signals as never,
      queue as never,
      { now: () => new Date(fixedNow.getTime()) },
    );

    await service.sweep();

    expect(qb.andWhere).toHaveBeenCalledWith('e.createdAt <= :cutoff', {
      cutoff: new Date(fixedNow.getTime() - PENDING_SWEEP_STALENESS_MS),
    });
  });

  it('P0-8: increments sweepSlot across consecutive sweep intervals so Pass 2 never deadlocks on Pass 1 jobId', async () => {
    let nowMs = Date.parse('2026-10-15T02:10:00.000Z');
    const stale = new Date(nowMs - PENDING_SWEEP_STALENESS_MS - 1_000);
    const qb = createQueryBuilder([pendingEvent(102, stale, 5)]);
    const alertEvents = {
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    };
    const signals = {
      find: jest.fn().mockResolvedValue([signal(5)]),
    };
    const queue = {
      enqueueSweepFanout: jest.fn().mockResolvedValue(undefined),
    };
    const service = new PendingAlertDeliverySweepService(
      alertEvents as never,
      signals as never,
      queue as never,
      { now: () => new Date(nowMs) },
    );

    await service.sweep();
    nowMs += PENDING_SWEEP_INTERVAL_MS;
    await service.sweep();

    expect(queue.enqueueSweepFanout).toHaveBeenCalledTimes(2);
    const slot1 = queue.enqueueSweepFanout.mock.calls[0][2] as number;
    const slot2 = queue.enqueueSweepFanout.mock.calls[1][2] as number;
    expect(slot2).toBe(slot1 + 1);
  });

  it('S3-06: re-enqueues stranded MARKET_CLOSE_1500 overnight auction intents as a single cross-security group', async () => {
    const stale = new Date(Date.now() - PENDING_SWEEP_STALENESS_MS - 10_000);
    const qb = createQueryBuilder([
      pendingEvent(301, stale, 51),
      pendingEvent(302, stale, 52),
    ]);
    const alertEvents = {
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    };
    const dailySignalTime = new Date('2026-12-15T00:00:00.000+08:00');
    const signals = {
      find: jest.fn().mockResolvedValue([
        {
          id: 51,
          strategyDefinitionId: 26,
          securityId: 502,
          period: 1440,
          signalTime: dailySignalTime,
          contextSnapshot: {
            [PORTFOLIO_ALERT_CONTEXT_KEY]: {
              contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
              eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
              securityCode: '518880.SH',
              period: 1440,
              tickKind: 'MARKET_CLOSE_1500',
              effectiveTime: '2026-12-15T15:01:00.000+08:00',
              tradingDay: '2026-12-15',
              strategyId: 'BearShield_PureBear5',
              intent: {
                side: 'SELL',
                targetWeight: 0,
                executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
              },
            },
          },
        },
        {
          id: 52,
          strategyDefinitionId: 26,
          securityId: 401,
          period: 1440,
          signalTime: dailySignalTime,
          contextSnapshot: {
            [PORTFOLIO_ALERT_CONTEXT_KEY]: {
              contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
              eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
              securityCode: '000001.SH',
              period: 1440,
              tickKind: 'MARKET_CLOSE_1500',
              effectiveTime: '2026-12-15T15:01:00.000+08:00',
              tradingDay: '2026-12-15',
              strategyId: 'cys-cyc-dual-core',
              intent: {
                side: 'BUY',
                targetWeight: 0.95,
                executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
                signalIndexProxy: true,
              },
            },
          },
        },
      ]),
    };
    const queue = {
      enqueueSweepFanout: jest.fn().mockResolvedValue(undefined),
    };
    const service = new PendingAlertDeliverySweepService(
      alertEvents as never,
      signals as never,
      queue as never,
    );

    await service.sweep();
    expect(queue.enqueueSweepFanout).toHaveBeenCalledTimes(1);
    expect(queue.enqueueSweepFanout).toHaveBeenCalledWith(
      {
        securityId: 401,
        effectiveTime: '2026-12-15T07:01:00.000Z',
        tradingDay: '2026-12-15',
      },
      [301, 302],
      expect.any(Number),
    );
  });
});
