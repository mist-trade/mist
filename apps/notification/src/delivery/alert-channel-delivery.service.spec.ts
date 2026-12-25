import {
  PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
  PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
  PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
  PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
  PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
  PORTFOLIO_ALERT_CONTRACT_VERSION,
  PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
  PORTFOLIO_ALERT_SETTLEMENT_INTRADAY_EXIT,
  PORTFOLIO_ALERT_SETTLEMENT_INTERNAL_NETTING,
  PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION,
  type AlertDeliveryChannel,
  type PortfolioAlertPayloadV1,
} from '@app/contracts';
import {
  NotificationChannel,
  StrategyAlertDeliveryStatus,
  StrategyAlertStatus,
} from '@app/shared-data';
import type { ChannelAdapter } from '../channels/channel-adapter.port';
import {
  AlertChannelDeliveryService,
  INVALID_PORTFOLIO_ALERT_PAYLOAD,
} from './alert-channel-delivery.service';
import { NotificationDeliveryCounters } from './notification-delivery-counters';

type Repo = {
  findOne: jest.Mock;
  find: jest.Mock;
  update: jest.Mock;
  save: jest.Mock;
};

function mockRepo(): Repo {
  return {
    findOne: jest.fn(),
    find: jest.fn(),
    update: jest.fn().mockResolvedValue(undefined),
    save: jest.fn().mockResolvedValue(undefined),
  };
}

const GROUP = Object.freeze({
  securityId: 9,
  effectiveTime: '2026-08-12T01:35:00.000Z',
});

function groupJob(channel: AlertDeliveryChannel, ids: number[]) {
  return {
    contractVersion: 2 as const,
    group: { ...GROUP },
    channel,
    alertEventIds: ids,
  };
}

function delivery(
  overrides: Partial<{
    id: number;
    strategyAlertEventId: number;
    channel: NotificationChannel;
    status: StrategyAlertDeliveryStatus;
    attemptCount: number;
  }> = {},
) {
  return {
    id: 7,
    strategyAlertEventId: 1,
    channel: NotificationChannel.FEISHU,
    status: StrategyAlertDeliveryStatus.PENDING,
    attemptCount: 0,
    ...overrides,
  };
}

function makeBuyIntentPayload(
  overrides: Partial<PortfolioAlertPayloadV1> = {},
): PortfolioAlertPayloadV1 {
  return {
    contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
    eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
    securityCode: '000001.SZ',
    period: 30,
    tickKind: 'BAR_CLOSE_30M',
    effectiveTime: '2026-08-12T01:35:00.000Z',
    tradingDay: '2026-08-12',
    strategyId: 'def-3-v1-p30',
    intent: {
      side: 'BUY',
      targetWeight: 1,
      referencePrice: 12.5,
      reason: 'rule_buy_matched',
    },
    accountSnapshot: {
      totalPhysicalCashLi: '200000000',
      positionShares: 0,
      totalNavLi: '200000000',
      tradingDay: '2026-08-12',
    },
    ...overrides,
  };
}

function makeSignal(
  overrides: Record<string, unknown> = {},
  payload: PortfolioAlertPayloadV1 = makeBuyIntentPayload(),
) {
  return {
    id: 5,
    securityId: 9,
    strategyDefinitionId: 3,
    signalKind: 'entry',
    period: payload.period,
    signalTime: new Date('2026-08-12T01:35:00.000Z'),
    signalType: 'PORTFOLIO_BUY_INTENT',
    contextSnapshot: {
      triggerPrice: 12.5,
      portfolioAlert: payload,
    },
    decisionTrace: { eventCategory: payload.eventCategory },
    ...overrides,
  };
}

describe('AlertChannelDeliveryService (V2 grouped, authoritative PortfolioAlertPayloadV1 + fail-closed)', () => {
  let alertEvents: Repo;
  let signals: Repo;
  let securities: Repo;
  let deliveries: Repo;
  let strategyDefinitions: Repo;
  let adapter: jest.Mocked<ChannelAdapter>;
  let service: AlertChannelDeliveryService;
  let counters: NotificationDeliveryCounters;

  beforeEach(() => {
    alertEvents = mockRepo();
    signals = mockRepo();
    securities = mockRepo();
    deliveries = mockRepo();
    strategyDefinitions = mockRepo();
    adapter = { channel: NotificationChannel.FEISHU, send: jest.fn() };
    counters = new NotificationDeliveryCounters();
    service = new AlertChannelDeliveryService(
      alertEvents as never,
      signals as never,
      securities as never,
      deliveries as never,
      strategyDefinitions as never,
      [adapter],
      counters,
    );
  });

  function primeGroup(
    rows: ReturnType<typeof delivery>[],
    events: { id: number; strategySignalId: number; createdAt?: Date }[],
    signalsOut: Record<string, unknown>[],
    reconcileRows: unknown[],
  ): void {
    deliveries.find.mockImplementation(
      (opts: { where?: { channel?: unknown } }) => {
        if (opts?.where?.channel !== undefined) return rows;
        return reconcileRows;
      },
    );
    alertEvents.find.mockResolvedValue(events);
    signals.find.mockResolvedValue(signalsOut);
    securities.find.mockResolvedValue([
      { id: 9, code: '000001.SZ', name: '平安银行' },
    ]);
    strategyDefinitions.find.mockResolvedValue([{ id: 3, name: '组合主策略' }]);
  }

  it('sends ONE grouped Feishu message, marks every row SENT with the same providerMessageId, and reconciles DELIVERED', async () => {
    const buySig = makeSignal({ id: 5 });
    const sellSig = makeSignal(
      { id: 6, strategyDefinitionId: 4, signalKind: 'exit' },
      makeBuyIntentPayload({
        eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
        strategyId: 'def-4-v1-p30',
        intent: {
          side: 'SELL',
          targetWeight: 0,
          referencePrice: 12.1,
          reason: 'rule_sell_matched',
        },
      }),
    );
    primeGroup(
      [
        delivery({ id: 7, strategyAlertEventId: 1 }),
        delivery({ id: 8, strategyAlertEventId: 2 }),
      ],
      [
        { id: 1, strategySignalId: 5 },
        { id: 2, strategySignalId: 6 },
      ],
      [buySig, sellSig],
      [{ status: StrategyAlertDeliveryStatus.SENT }],
    );
    adapter.send.mockResolvedValue({
      status: 'sent',
      providerMessageId: 'mid-1',
    });

    await service.run(groupJob('feishu', [1, 2]), 0, 5);

    expect(adapter.send).toHaveBeenCalledTimes(1);
    const msg = adapter.send.mock.calls[0][0];
    expect(msg.text).toContain('【组合平仓意图】');
    expect(msg.text).toContain('【组合开仓意图】');
    expect(deliveries.update).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        status: StrategyAlertDeliveryStatus.SENT,
        attemptCount: 1,
        providerMessageId: 'mid-1',
        sentAt: expect.any(Date),
        lastError: null,
      }),
    );
    expect(deliveries.update).toHaveBeenCalledWith(
      8,
      expect.objectContaining({
        status: StrategyAlertDeliveryStatus.SENT,
        providerMessageId: 'mid-1',
      }),
    );
    expect(alertEvents.update).toHaveBeenCalledWith(1, {
      status: StrategyAlertStatus.DELIVERED,
    });
    expect(alertEvents.update).toHaveBeenCalledWith(2, {
      status: StrategyAlertStatus.DELIVERED,
    });
  });

  it('marks FAILED and throws on transient failure with retries remaining without writing fills', async () => {
    primeGroup(
      [delivery()],
      [{ id: 1, strategySignalId: 5 }],
      [makeSignal()],
      [{ status: StrategyAlertDeliveryStatus.FAILED }],
    );
    adapter.send.mockResolvedValue({
      status: 'transient_failure',
      error: 'timeout',
    });

    await expect(service.run(groupJob('feishu', [1]), 0, 5)).rejects.toThrow(
      /transient delivery failure/,
    );

    expect(deliveries.update).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        status: StrategyAlertDeliveryStatus.FAILED,
        attemptCount: 1,
        lastError: 'timeout',
      }),
    );
    expect(alertEvents.update).not.toHaveBeenCalled();
  });

  it('dead-letters (no throw) on the last attempt of a transient failure', async () => {
    primeGroup(
      [delivery()],
      [{ id: 1, strategySignalId: 5 }],
      [makeSignal()],
      [{ status: StrategyAlertDeliveryStatus.DEAD_LETTERED }],
    );
    adapter.send.mockResolvedValue({
      status: 'transient_failure',
      error: 'still down',
    });

    await service.run(groupJob('feishu', [1]), 4, 5);

    expect(deliveries.update).toHaveBeenLastCalledWith(
      7,
      expect.objectContaining({
        status: StrategyAlertDeliveryStatus.DEAD_LETTERED,
        attemptCount: 1,
        lastError: 'still down',
      }),
    );
    expect(alertEvents.update).toHaveBeenCalledWith(1, {
      status: StrategyAlertStatus.FAILED,
    });
  });

  it('dead-letters immediately on permanent failure (no retry, no throw)', async () => {
    primeGroup(
      [delivery()],
      [{ id: 1, strategySignalId: 5 }],
      [makeSignal()],
      [{ status: StrategyAlertDeliveryStatus.DEAD_LETTERED }],
    );
    adapter.send.mockResolvedValue({
      status: 'permanent_failure',
      error: 'not configured',
    });

    await service.run(groupJob('feishu', [1]), 0, 5);

    expect(deliveries.update).toHaveBeenLastCalledWith(
      7,
      expect.objectContaining({
        status: StrategyAlertDeliveryStatus.DEAD_LETTERED,
      }),
    );
    expect(alertEvents.update).toHaveBeenCalledWith(1, {
      status: StrategyAlertStatus.FAILED,
    });
  });

  it('treats a throwing adapter as a transient failure', async () => {
    primeGroup(
      [delivery()],
      [{ id: 1, strategySignalId: 5 }],
      [makeSignal()],
      [{ status: StrategyAlertDeliveryStatus.FAILED }],
    );
    adapter.send.mockRejectedValue(new Error('network reset'));

    await expect(service.run(groupJob('feishu', [1]), 0, 5)).rejects.toThrow(
      /transient delivery failure/,
    );

    expect(deliveries.update).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        status: StrategyAlertDeliveryStatus.FAILED,
        lastError: 'network reset',
      }),
    );
  });

  it('dead-letters every group row when no adapter is configured for the channel', async () => {
    service = new AlertChannelDeliveryService(
      alertEvents as never,
      signals as never,
      securities as never,
      deliveries as never,
      strategyDefinitions as never,
      [],
      counters,
    );
    const row = delivery({ channel: NotificationChannel.QQ });
    deliveries.find.mockImplementation(
      (opts: { where?: { channel?: unknown } }) => {
        if (opts?.where?.channel !== undefined) return [row];
        return [{ status: StrategyAlertDeliveryStatus.DEAD_LETTERED }];
      },
    );
    alertEvents.find.mockResolvedValue([{ id: 1, strategySignalId: 5 }]);

    await service.run(groupJob('qq', [1]), 0, 5);

    expect(deliveries.update).toHaveBeenLastCalledWith(
      7,
      expect.objectContaining({
        status: StrategyAlertDeliveryStatus.DEAD_LETTERED,
      }),
    );
    expect(signals.find).not.toHaveBeenCalled();
  });

  it('maps bark channel jobs to NotificationChannel.BARK and dead-letters when no adapter is registered', async () => {
    service = new AlertChannelDeliveryService(
      alertEvents as never,
      signals as never,
      securities as never,
      deliveries as never,
      strategyDefinitions as never,
      [],
      counters,
    );
    const row = delivery({ channel: NotificationChannel.BARK });
    deliveries.find.mockImplementation(
      (opts: { where?: { channel?: unknown } }) => {
        if (opts?.where?.channel !== undefined) return [row];
        return [{ status: StrategyAlertDeliveryStatus.DEAD_LETTERED }];
      },
    );
    alertEvents.find.mockResolvedValue([{ id: 1, strategySignalId: 5 }]);

    await service.run(groupJob('bark', [1]), 0, 5);

    expect(deliveries.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ channel: NotificationChannel.BARK }),
      }),
    );
    expect(deliveries.update).toHaveBeenLastCalledWith(
      7,
      expect.objectContaining({
        status: StrategyAlertDeliveryStatus.DEAD_LETTERED,
        lastError: 'no adapter configured for channel bark',
      }),
    );
  });

  it('is idempotent: skips when every delivery row is already terminal', async () => {
    deliveries.find.mockImplementation(
      (opts: { where?: { channel?: unknown } }) => {
        if (opts?.where?.channel !== undefined)
          return [delivery({ status: StrategyAlertDeliveryStatus.SENT })];
        return [];
      },
    );

    await service.run(groupJob('feishu', [1]), 0, 5);

    expect(adapter.send).not.toHaveBeenCalled();
    expect(deliveries.update).not.toHaveBeenCalled();
    expect(alertEvents.update).not.toHaveBeenCalled();
  });

  it('reconciles FAILED when one channel is dead-lettered even if another is sent', async () => {
    primeGroup(
      [delivery()],
      [{ id: 1, strategySignalId: 5 }],
      [makeSignal()],
      [
        { status: StrategyAlertDeliveryStatus.SENT },
        { status: StrategyAlertDeliveryStatus.DEAD_LETTERED },
      ],
    );
    adapter.send.mockResolvedValue({ status: 'sent' });

    await service.run(groupJob('feishu', [1]), 0, 5);

    expect(alertEvents.update).toHaveBeenCalledWith(1, {
      status: StrategyAlertStatus.FAILED,
    });
  });

  it('serializes concurrent runs for the same securityId so the second run re-checks fresh status inside the lock', async () => {
    let rowStatus = StrategyAlertDeliveryStatus.PENDING;
    let releaseFirstSend!: () => void;
    const firstSendGate = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });
    adapter.send.mockImplementation(async () => {
      await firstSendGate;
      return { status: 'sent', providerMessageId: 'm-1' };
    });
    deliveries.update.mockImplementation(
      async (_id: number, patch: { status?: StrategyAlertDeliveryStatus }) => {
        if (patch.status) {
          rowStatus = patch.status;
        }
      },
    );
    deliveries.find.mockImplementation(
      (opts: { where?: { channel?: unknown } }) => {
        if (opts?.where?.channel !== undefined) {
          return [
            delivery({ id: 7, strategyAlertEventId: 1, status: rowStatus }),
          ];
        }
        return [{ status: rowStatus }];
      },
    );
    alertEvents.find.mockResolvedValue([{ id: 1, strategySignalId: 5 }]);
    signals.find.mockResolvedValue([makeSignal({ id: 5 })]);
    securities.find.mockResolvedValue([
      { id: 9, code: '000001.SZ', name: '平安银行' },
    ]);
    strategyDefinitions.find.mockResolvedValue([{ id: 3, name: '组合主策略' }]);

    const run1 = service.run(groupJob('feishu', [1]), 0, 5);
    await new Promise((resolve) => setImmediate(resolve));
    const run2 = service.run(groupJob('feishu', [1]), 0, 5);
    await new Promise((resolve) => setImmediate(resolve));

    releaseFirstSend();
    await Promise.all([run1, run2]);

    // Second run waited on the security lock, re-read SENT, and skipped duplicate external push!
    expect(adapter.send).toHaveBeenCalledTimes(1);
  });

  it('renders daily close header and diagnostics footer with alertEvent.createdAt and timing', async () => {
    const dailyPayload = makeBuyIntentPayload({
      period: 1440,
      tickKind: 'MARKET_CLOSE_1500',
      effectiveTime: '2026-11-29T16:00:00.000Z',
      tradingDay: '2026-11-30',
    });
    const dailySig = makeSignal(
      {
        id: 5,
        createdAt: new Date('2026-11-30T07:01:01.000Z'),
      },
      dailyPayload,
    );
    primeGroup(
      [delivery({ id: 7, strategyAlertEventId: 1 })],
      [
        {
          id: 1,
          strategySignalId: 5,
          createdAt: new Date('2026-11-30T07:01:08.000Z'),
        },
      ],
      [dailySig],
      [{ status: StrategyAlertDeliveryStatus.SENT }],
    );
    adapter.send.mockResolvedValue({
      status: 'sent',
      providerMessageId: 'mid-daily',
    });

    const logSpy = jest.spyOn(
      (service as unknown as { logger: { log: jest.Mock } }).logger,
      'log',
    );
    await service.run(
      {
        contractVersion: 2 as const,
        group: {
          securityId: 9,
          effectiveTime: '2026-11-29T16:00:00.000Z',
        },
        channel: 'feishu',
        alertEventIds: [1],
      },
      0,
      5,
      {
        enqueuedAtMs: 1_700_000_000_000,
        dequeuedAtMs: 1_700_000_000_045,
      },
    );

    const text = adapter.send.mock.calls[0][0].text as string;
    expect(text).toContain('2026-11-30（日线收盘）');
    expect(text).toContain(
      '⏱ 诊断 | 闭合 2026-11-30（日线收盘） | 信号 2026-11-30 15:01:08 | 排队 45ms',
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /status=sent .*barCloseAt="2026-11-30（日线收盘）" signalAt="2026-11-30 15:01:08" queuedMs=45 httpMs=\d+/,
      ),
    );
    logSpy.mockRestore();
  });

  it('does not label 09:25 MARKET_OPEN_0930 overnight fill receipt as 日线收盘 and omits ms diagnostics footer on normal Feishu delivery', async () => {
    const overnightPayload: PortfolioAlertPayloadV1 = {
      contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
      eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
      securityCode: '159985.SZ',
      period: 1440,
      tickKind: 'MARKET_OPEN_0930',
      effectiveTime: '2026-12-25T01:25:00.000Z',
      tradingDay: '2026-12-25',
      strategyId: 'PureBear5_Comm4',
      portfolioId: 'default',
      fill: {
        side: 'BUY',
        quantity: 15800,
        priceLi: '2195',
        grossAmountLi: '34681000',
        feesLi: '3468',
        netAmountLi: '-34684468',
        fillTime: '2026-12-25T01:25:00.000Z',
        originReason: 'coexist_S3_WF_Comm_C60',
        settlementSource: PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION,
      },
      accountSnapshot: {
        totalPhysicalCashLi: '628899306',
        positionShares: 15800,
        totalNavLi: '1000000000',
        tradingDay: '2026-12-25',
      },
    };
    const sig = makeSignal(
      {
        id: 274,
        securityId: 16,
        createdAt: new Date('2026-12-25T01:25:06.000Z'),
      },
      overnightPayload,
    );
    primeGroup(
      [delivery({ id: 107, strategyAlertEventId: 174 })],
      [
        {
          id: 174,
          strategySignalId: 274,
          createdAt: new Date('2026-12-25T01:25:06.000Z'),
        },
      ],
      [sig],
      [{ status: StrategyAlertDeliveryStatus.SENT }],
    );
    adapter.send.mockResolvedValue({
      status: 'sent',
      providerMessageId: 'mid-overnight',
    });
    const logSpy = jest.spyOn(
      (service as unknown as { logger: { log: jest.Mock } }).logger,
      'log',
    );

    await service.run(
      {
        contractVersion: 2 as const,
        group: {
          securityId: 16,
          effectiveTime: '2026-12-25T01:25:00.000Z',
        },
        channel: 'feishu',
        alertEventIds: [174],
      },
      0,
      5,
    );

    const text = adapter.send.mock.calls[0][0].text as string;
    expect(text).not.toContain('日线收盘');
    expect(text).not.toContain('coexist_S3_WF_Comm_C60');
    expect(text).not.toContain('⏱ 诊断');
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('barCloseAt="2026-12-25 09:25:00"'),
    );
    logSpy.mockRestore();
  });

  it('uses injected NotificationClock deterministically for queuedMs, httpMs, and sentAt', async () => {
    const timestamps = [
      new Date('2026-08-12T01:35:10.000Z'),
      new Date('2026-08-12T01:35:10.010Z'),
      new Date('2026-08-12T01:35:10.065Z'),
      new Date('2026-08-12T01:35:10.070Z'),
    ];
    let idx = 0;
    const clock = {
      now: () => timestamps[Math.min(idx++, timestamps.length - 1)],
    };
    const clockedService = new AlertChannelDeliveryService(
      alertEvents as never,
      signals as never,
      securities as never,
      deliveries as never,
      strategyDefinitions as never,
      [adapter],
      counters,
      clock,
    );
    primeGroup(
      [delivery()],
      [{ id: 1, strategySignalId: 5 }],
      [makeSignal()],
      [{ status: StrategyAlertDeliveryStatus.SENT }],
    );
    adapter.send.mockResolvedValue({ status: 'sent', providerMessageId: 'm1' });
    const logSpy = jest.spyOn(
      (clockedService as unknown as { logger: { log: jest.Mock } }).logger,
      'log',
    );

    await clockedService.run(groupJob('feishu', [1]), 0, 5, {
      enqueuedAtMs: new Date('2026-08-12T01:35:09.900Z').getTime(),
    });

    expect(deliveries.update).toHaveBeenCalledWith(
      7,
      expect.objectContaining({
        status: StrategyAlertDeliveryStatus.SENT,
        sentAt: new Date('2026-08-12T01:35:10.070Z'),
      }),
    );
    expect(logSpy).toHaveBeenCalledWith(
      expect.stringContaining('queuedMs=100 httpMs=55'),
    );
    logSpy.mockRestore();
  });

  describe('Authoritative PortfolioAlertPayloadV1 consumption & fail-closed contract', () => {
    it('renders Feishu BUY_INTENT and Bark RISK_EXIT with 0 virtual_fill_events writes', async () => {
      const feishuAdapter: jest.Mocked<ChannelAdapter> = {
        channel: NotificationChannel.FEISHU,
        send: jest.fn().mockResolvedValue({ status: 'sent' }),
      };
      const barkAdapter: jest.Mocked<ChannelAdapter> = {
        channel: NotificationChannel.BARK,
        send: jest.fn().mockResolvedValue({ status: 'sent' }),
      };
      const portfolioService = new AlertChannelDeliveryService(
        alertEvents as never,
        signals as never,
        securities as never,
        deliveries as never,
        strategyDefinitions as never,
        [feishuAdapter, barkAdapter],
        counters,
      );

      primeGroup(
        [
          delivery({
            id: 21,
            strategyAlertEventId: 101,
            channel: NotificationChannel.FEISHU,
          }),
        ],
        [{ id: 101, strategySignalId: 501 }],
        [
          makeSignal(
            { id: 501 },
            makeBuyIntentPayload({ securityCode: '600519.SH' }),
          ),
        ],
        [
          { status: StrategyAlertDeliveryStatus.SENT },
          { status: StrategyAlertDeliveryStatus.SENT },
        ],
      );

      await portfolioService.run(groupJob('feishu', [101]), 0, 5);
      expect(feishuAdapter.send).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('【组合开仓意图】'),
        }),
      );

      primeGroup(
        [
          delivery({
            id: 22,
            strategyAlertEventId: 102,
            channel: NotificationChannel.BARK,
          }),
        ],
        [{ id: 102, strategySignalId: 502 }],
        [
          makeSignal(
            { id: 502, signalKind: 'exit', signalType: 'PORTFOLIO_RISK_EXIT' },
            {
              contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
              eventCategory: PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
              securityCode: '600519.SH',
              period: 5,
              tickKind: 'BAR_CLOSE_5M',
              effectiveTime: '2026-08-12T01:35:00.000Z',
              tradingDay: '2026-08-12',
              strategyId: 'def-3-v1-p30',
              riskExit: {
                exitKind: 'trailing_stop',
                reason: 'INTRADAY_5M_TRAILING_STOP',
                urgentRiskCut: true,
                triggerPrice: 10.5,
                lockoutReason: 'same_day_exit_lockout',
              },
            },
          ),
        ],
        [
          { status: StrategyAlertDeliveryStatus.SENT },
          { status: StrategyAlertDeliveryStatus.SENT },
        ],
      );

      await portfolioService.run(groupJob('bark', [102]), 0, 5);
      expect(barkAdapter.send).toHaveBeenCalledWith(
        expect.objectContaining({
          title: expect.stringContaining('【风控止损出场】'),
          level: 'timeSensitive',
          group: 'mist-risk',
          text: expect.stringContaining('INTRADAY_5M_TRAILING_STOP'),
        }),
      );
    });

    it('SENT delivery of BUY_FILL + SELL_FILL only renders, updates channel status and converges parents (zero virtual_fill_events write path)', async () => {
      primeGroup(
        [
          delivery({
            id: 31,
            strategyAlertEventId: 201,
            channel: NotificationChannel.FEISHU,
          }),
          delivery({
            id: 32,
            strategyAlertEventId: 202,
            channel: NotificationChannel.FEISHU,
          }),
        ],
        [
          { id: 201, strategySignalId: 601 },
          { id: 202, strategySignalId: 602 },
        ],
        [
          makeSignal(
            { id: 601, signalType: 'PORTFOLIO_BUY_FILL' },
            {
              contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
              eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
              securityCode: '000001.SZ',
              period: 5,
              tickKind: 'BAR_CLOSE_5M',
              effectiveTime: '2026-08-12T01:35:00.000Z',
              tradingDay: '2026-08-12',
              strategyId: 'def-3-v1-p30',
              fill: {
                side: 'BUY',
                quantity: 10_000,
                priceLi: '10255',
                grossAmountLi: '102550000',
                feesLi: '30765',
                netAmountLi: '-102580765',
                fillTime: '2026-08-12T01:35:00.000Z',
                originReason: 'rule_buy_matched',
              },
              accountSnapshot: {
                totalPhysicalCashLi: '97419235',
                positionShares: 10_000,
                totalNavLi: '199969235',
                tradingDay: '2026-08-12',
              },
            },
          ),
          makeSignal(
            { id: 602, signalKind: 'exit', signalType: 'PORTFOLIO_SELL_FILL' },
            {
              contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
              eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
              securityCode: '000001.SZ',
              period: 5,
              tickKind: 'BAR_CLOSE_5M',
              effectiveTime: '2026-08-12T01:35:00.000Z',
              tradingDay: '2026-08-12',
              strategyId: 'def-3-v1-p30',
              fill: {
                side: 'SELL',
                quantity: 10_000,
                priceLi: '10445',
                grossAmountLi: '104450000',
                feesLi: '135785',
                netAmountLi: '104314215',
                fillTime: '2026-08-12T01:35:00.000Z',
                originReason: 'INTRADAY_5M_TRAILING_STOP',
              },
              accountSnapshot: {
                totalPhysicalCashLi: '201733450',
                positionShares: 0,
                totalNavLi: '201733450',
                tradingDay: '2026-08-12',
              },
            },
          ),
        ],
        [{ status: StrategyAlertDeliveryStatus.SENT }],
      );
      adapter.send.mockResolvedValue({ status: 'sent' });

      await service.run(groupJob('feishu', [201, 202]), 0, 5);

      // 通道投递只发一次，成交账本由 apps/signal 落库阶段写入，通知层不触碰。
      expect(adapter.send).toHaveBeenCalledTimes(1);
      expect(deliveries.update).toHaveBeenCalledWith(
        31,
        expect.objectContaining({
          status: StrategyAlertDeliveryStatus.SENT,
        }),
      );
      expect(deliveries.update).toHaveBeenCalledWith(
        32,
        expect.objectContaining({
          status: StrategyAlertDeliveryStatus.SENT,
        }),
      );
      expect(alertEvents.update).toHaveBeenCalledWith(201, {
        status: StrategyAlertStatus.DELIVERED,
      });
      expect(alertEvents.update).toHaveBeenCalledWith(202, {
        status: StrategyAlertStatus.DELIVERED,
      });
      // 服务已彻底移除 fill-log 依赖：结构上不可能写 virtual_fill_events。
      expect(
        (service as unknown as Record<string, unknown>).fillLog,
      ).toBeUndefined();
    });

    it('fails closed (permanent_failure -> DEAD_LETTERED, 0 HTTP calls, 0 virtual fills) when portfolioAlert is missing', async () => {
      const legacySignalWithoutPortfolioAlert = {
        id: 701,
        securityId: 9,
        strategyDefinitionId: 3,
        signalKind: 'entry',
        period: 30,
        signalTime: new Date('2026-08-12T01:35:00.000Z'),
        contextSnapshot: { triggerPrice: 12.5, badgeText: '二买' },
        decisionTrace: {},
      };
      primeGroup(
        [
          delivery({
            id: 41,
            strategyAlertEventId: 301,
            channel: NotificationChannel.FEISHU,
          }),
        ],
        [{ id: 301, strategySignalId: 701 }],
        [legacySignalWithoutPortfolioAlert],
        [{ status: StrategyAlertDeliveryStatus.DEAD_LETTERED }],
      );

      await expect(
        service.run(groupJob('feishu', [301]), 0, 5),
      ).resolves.toBeUndefined();

      expect(adapter.send).not.toHaveBeenCalled();
      expect(deliveries.update).toHaveBeenCalledWith(
        41,
        expect.objectContaining({
          status: StrategyAlertDeliveryStatus.DEAD_LETTERED,
          attemptCount: 1,
          lastError: expect.stringContaining(INVALID_PORTFOLIO_ALERT_PAYLOAD),
        }),
      );
      expect(alertEvents.update).toHaveBeenCalledWith(301, {
        status: StrategyAlertStatus.FAILED,
      });
    });

    it('fails closed on malformed PortfolioAlertPayloadV1 and on mixed groups without sending or writing fills', async () => {
      const barkAdapter: jest.Mocked<ChannelAdapter> = {
        channel: NotificationChannel.BARK,
        send: jest.fn().mockResolvedValue({ status: 'sent' }),
      };
      const barkService = new AlertChannelDeliveryService(
        alertEvents as never,
        signals as never,
        securities as never,
        deliveries as never,
        strategyDefinitions as never,
        [barkAdapter],
        counters,
      );

      // Malformed payload: BUY_FILL missing required fill block + wrong version
      const malformedSignal = {
        id: 702,
        securityId: 9,
        strategyDefinitionId: 3,
        signalKind: 'entry',
        period: 5,
        signalTime: new Date('2026-08-12T01:35:00.000Z'),
        contextSnapshot: {
          portfolioAlert: {
            contractVersion: 99,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
            securityCode: '000001.SZ',
          },
        },
      };
      const validSignal = makeSignal({ id: 703 });
      primeGroup(
        [
          delivery({
            id: 42,
            strategyAlertEventId: 302,
            channel: NotificationChannel.BARK,
          }),
          delivery({
            id: 43,
            strategyAlertEventId: 303,
            channel: NotificationChannel.BARK,
          }),
        ],
        [
          { id: 302, strategySignalId: 702 },
          { id: 303, strategySignalId: 703 },
        ],
        [malformedSignal, validSignal],
        [{ status: StrategyAlertDeliveryStatus.DEAD_LETTERED }],
      );

      await expect(
        barkService.run(groupJob('bark', [302, 303]), 0, 5),
      ).resolves.toBeUndefined();

      expect(barkAdapter.send).not.toHaveBeenCalled();
      expect(deliveries.update).toHaveBeenCalledWith(
        42,
        expect.objectContaining({
          status: StrategyAlertDeliveryStatus.DEAD_LETTERED,
          lastError: expect.stringContaining(INVALID_PORTFOLIO_ALERT_PAYLOAD),
        }),
      );
      expect(deliveries.update).toHaveBeenCalledWith(
        43,
        expect.objectContaining({
          status: StrategyAlertDeliveryStatus.DEAD_LETTERED,
          lastError: expect.stringContaining(INVALID_PORTFOLIO_ALERT_PAYLOAD),
        }),
      );
      expect(alertEvents.update).toHaveBeenCalledWith(302, {
        status: StrategyAlertStatus.FAILED,
      });
      expect(alertEvents.update).toHaveBeenCalledWith(303, {
        status: StrategyAlertStatus.FAILED,
      });
    });

    it('S3-06: suppresses Bark HTTP push on overnight_auction 09:35 fills while keeping Feishu P2_OPS receipt and Bark P0_URGENT on intraday exit', async () => {
      const barkAdapter: ChannelAdapter = {
        channel: NotificationChannel.BARK,
        send: jest.fn().mockResolvedValue({
          status: 'sent',
          providerMessageId: 'bark-ok',
        }),
      };
      const feishuOpsAdapter: ChannelAdapter = {
        channel: NotificationChannel.FEISHU,
        send: jest.fn().mockResolvedValue({
          status: 'sent',
          providerMessageId: 'feishu-ops-ok',
        }),
      };
      const barkService = new AlertChannelDeliveryService(
        alertEvents as never,
        signals as never,
        securities as never,
        deliveries as never,
        strategyDefinitions as never,
        [barkAdapter, feishuOpsAdapter],
        counters,
      );

      const overnightFillPayload: PortfolioAlertPayloadV1 = {
        contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
        eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
        securityCode: '000001.SH',
        period: 5,
        tickKind: 'BAR_CLOSE_5M',
        effectiveTime: '2026-12-16T01:35:00.000Z',
        tradingDay: '2026-12-16',
        strategyId: 'cys-cyc-dual-core',
        fill: {
          side: 'BUY',
          quantity: 263,
          priceLi: '3600000',
          grossAmountLi: '946800000',
          feesLi: '0',
          netAmountLi: '-946800000',
          fillTime: '2026-12-16T01:35:00.000Z',
          executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
          settlementSource: PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION,
        },
      };
      const overnightSignal = makeSignal({ id: 801 }, overnightFillPayload);
      deliveries.find.mockImplementation(
        (opts: { where?: { channel?: NotificationChannel } }) => {
          if (opts?.where?.channel === NotificationChannel.BARK) {
            return Promise.resolve([
              delivery({
                id: 81,
                strategyAlertEventId: 401,
                channel: NotificationChannel.BARK,
                status: StrategyAlertDeliveryStatus.PENDING,
              }),
            ]);
          }
          if (opts?.where?.channel === NotificationChannel.FEISHU) {
            return Promise.resolve([
              delivery({
                id: 82,
                strategyAlertEventId: 401,
                channel: NotificationChannel.FEISHU,
                status: StrategyAlertDeliveryStatus.PENDING,
              }),
            ]);
          }
          return Promise.resolve([
            {
              channel: NotificationChannel.BARK,
              status: StrategyAlertDeliveryStatus.SENT,
            },
            {
              channel: NotificationChannel.FEISHU,
              status: StrategyAlertDeliveryStatus.SENT,
            },
          ]);
        },
      );
      alertEvents.find.mockResolvedValue([{ id: 401, strategySignalId: 801 }]);
      signals.find.mockResolvedValue([overnightSignal]);
      securities.find.mockResolvedValue([
        { id: 9, code: '000001.SH', name: '上证指数' },
      ]);
      strategyDefinitions.find.mockResolvedValue([
        { id: 3, name: 'Strategy 26' },
      ]);

      await barkService.run(groupJob('bark', [401]), 0, 5);
      // Bark HTTP send MUST be skipped completely!
      expect(barkAdapter.send).not.toHaveBeenCalled();
      expect(deliveries.update).toHaveBeenCalledWith(
        81,
        expect.objectContaining({
          status: StrategyAlertDeliveryStatus.SENT,
          providerMessageId: 'suppressed:overnight_settlement',
        }),
      );

      // Feishu receives low-priority P2_OPS accounting receipt
      await barkService.run(groupJob('feishu', [401]), 0, 5);
      expect(feishuOpsAdapter.send).toHaveBeenCalledTimes(1);
      expect(feishuOpsAdapter.send).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'P2_OPS' }),
      );
      expect(alertEvents.update).toHaveBeenCalledWith(401, {
        status: StrategyAlertStatus.DELIVERED,
      });

      // Intraday 5m stop-loss exit MUST still push immediately to Bark!
      const intradayExitFill: PortfolioAlertPayloadV1 = {
        contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
        eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
        securityCode: '000001.SH',
        period: 5,
        tickKind: 'BAR_CLOSE_5M',
        effectiveTime: '2026-12-16T02:15:00.000Z',
        tradingDay: '2026-12-16',
        strategyId: 'cys-cyc-dual-core',
        fill: {
          side: 'SELL',
          quantity: 263,
          priceLi: '3540000',
          grossAmountLi: '931020000',
          feesLi: '0',
          netAmountLi: '931020000',
          fillTime: '2026-12-16T02:15:00.000Z',
          originReason: 'INTRADAY_5M_L0_STOP',
          executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
          settlementSource: PORTFOLIO_ALERT_SETTLEMENT_INTRADAY_EXIT,
        },
      };
      const intradaySig = makeSignal({ id: 802 }, intradayExitFill);
      alertEvents.find.mockResolvedValue([{ id: 402, strategySignalId: 802 }]);
      signals.find.mockResolvedValue([intradaySig]);
      deliveries.find.mockResolvedValue([
        delivery({
          id: 83,
          strategyAlertEventId: 402,
          channel: NotificationChannel.BARK,
          status: StrategyAlertDeliveryStatus.PENDING,
        }),
      ]);

      await barkService.run(groupJob('bark', [402]), 0, 5);
      expect(barkAdapter.send).toHaveBeenCalledTimes(1);
      expect(barkAdapter.send).toHaveBeenCalledWith(
        expect.objectContaining({ severity: 'P0_URGENT' }),
      );
    });
  });

  describe('N-09 observability counters & Bark-to-Feishu non-blocking isolation', () => {
    it('records timeout, rate-limit, circuit-open counters and allows Feishu delivery to complete while Bark is blocked on the same securityId', async () => {
      let releaseBark!: () => void;
      const barkBlocker = new Promise<void>((resolve) => {
        releaseBark = resolve;
      });
      const eventsOrder: string[] = [];

      const barkAdapter = {
        channel: NotificationChannel.BARK,
        send: jest.fn(async () => {
          eventsOrder.push('bark:start');
          await barkBlocker;
          eventsOrder.push('bark:timeout');
          return {
            status: 'transient_failure' as const,
            errorCode: 'HTTP_TIMEOUT' as const,
            error: 'Bark timeout 3000ms',
          };
        }),
      };
      const feishuAdapter = {
        channel: NotificationChannel.FEISHU,
        send: jest.fn(async () => {
          eventsOrder.push('feishu:sent');
          return { status: 'sent' as const, providerMessageId: 'f-ok' };
        }),
      };

      const isolatedCounters = new NotificationDeliveryCounters();
      const isolatedService = new AlertChannelDeliveryService(
        alertEvents as never,
        signals as never,
        securities as never,
        deliveries as never,
        strategyDefinitions as never,
        [
          feishuAdapter as unknown as ChannelAdapter,
          barkAdapter as unknown as ChannelAdapter,
        ],
        isolatedCounters,
      );

      const sig = makeSignal();
      alertEvents.find.mockResolvedValue([{ id: 501, strategySignalId: 5 }]);
      signals.find.mockResolvedValue([sig]);
      securities.find.mockResolvedValue([{ id: 9, name: '沪深300ETF' }]);
      strategyDefinitions.find.mockResolvedValue([{ id: 3, name: 'Rot' }]);
      deliveries.find.mockImplementation(({ where }) => {
        if (where.channel === NotificationChannel.BARK) {
          return Promise.resolve([
            delivery({
              id: 91,
              strategyAlertEventId: 501,
              channel: NotificationChannel.BARK,
              status: StrategyAlertDeliveryStatus.PENDING,
            }),
          ]);
        }
        return Promise.resolve([
          delivery({
            id: 92,
            strategyAlertEventId: 501,
            channel: NotificationChannel.FEISHU,
            status: StrategyAlertDeliveryStatus.PENDING,
          }),
        ]);
      });

      const v2Group = {
        securityId: 9,
        effectiveTime: '2026-08-12T01:35:00.000Z',
        tradingDay: '2026-08-12',
      };

      // Start Bark first on securityId=9; it hangs waiting on barkBlocker
      const barkPromise = isolatedService.run(
        {
          contractVersion: 2,
          group: v2Group,
          channel: 'bark',
          alertEventIds: [501],
        },
        0,
        1,
      );
      await Promise.resolve();
      await Promise.resolve();

      // Run Feishu concurrently on the SAME securityId=9 — MUST finish immediately without waiting for Bark!
      await isolatedService.run(
        {
          contractVersion: 2,
          group: v2Group,
          channel: 'feishu',
          alertEventIds: [501],
        },
        0,
        1,
      );
      expect(eventsOrder).toEqual(['bark:start', 'feishu:sent']);

      // Now let Bark time out and verify OTel counters recorded both accurately
      releaseBark();
      await barkPromise;

      const snap = isolatedCounters.snapshot();
      expect(snap.delivered[NotificationChannel.FEISHU]).toBe(1);
      expect(snap.successRate[NotificationChannel.FEISHU]).toBe(1);
      expect(snap.timeouts[NotificationChannel.BARK]).toBe(1);
      expect(snap.failureRate[NotificationChannel.BARK]).toBe(1);

      // Verify Feishu rate-limit and Bark circuit-open counters too
      feishuAdapter.send.mockResolvedValueOnce({
        status: 'transient_failure',
        errorCode: 'FEISHU_RATE_LIMITED',
        error: 'Feishu HTTP 429',
      } as never);
      await isolatedService.run(
        {
          contractVersion: 2,
          group: v2Group,
          channel: 'feishu',
          alertEventIds: [501],
        },
        0,
        1,
      );
      barkAdapter.send.mockResolvedValueOnce({
        status: 'transient_failure',
        errorCode: 'BARK_CIRCUIT_OPEN',
        error: 'Bark circuit breaker open',
      } as never);
      await isolatedService.run(
        {
          contractVersion: 2,
          group: v2Group,
          channel: 'bark',
          alertEventIds: [501],
        },
        0,
        1,
      );

      const finalSnap = isolatedCounters.snapshot();
      expect(finalSnap.rateLimited[NotificationChannel.FEISHU]).toBe(1);
      expect(finalSnap.circuitOpen[NotificationChannel.BARK]).toBe(1);
      expect(finalSnap.successRate[NotificationChannel.FEISHU]).toBe(0.5);
      expect(finalSnap.failureRate[NotificationChannel.FEISHU]).toBe(0.5);
    });

    it('Phase 3: suppresses Bark HTTP push on internal_netting fills while keeping Feishu audit receipt', async () => {
      const barkAdapter: ChannelAdapter = {
        channel: NotificationChannel.BARK,
        send: jest.fn().mockResolvedValue({
          status: 'sent',
          providerMessageId: 'bark-ok',
        }),
      };
      const feishuAdapter: ChannelAdapter = {
        channel: NotificationChannel.FEISHU,
        send: jest.fn().mockResolvedValue({
          status: 'sent',
          providerMessageId: 'feishu-netting-ok',
        }),
      };
      const svc = new AlertChannelDeliveryService(
        alertEvents as never,
        signals as never,
        securities as never,
        deliveries as never,
        strategyDefinitions as never,
        [barkAdapter, feishuAdapter],
        counters,
      );

      const nettingPayload: PortfolioAlertPayloadV1 = {
        contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
        eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
        securityCode: '510300.SH',
        period: 1440,
        tickKind: 'MARKET_CLOSE_1500',
        effectiveTime: '2026-12-16T07:01:00.000Z',
        tradingDay: '2026-12-16',
        strategyId: 'buyer-strat',
        fill: {
          side: 'BUY',
          quantity: 1000,
          priceLi: '4000',
          grossAmountLi: '4000000',
          feesLi: '0',
          netAmountLi: '-4000000',
          fillTime: '2026-12-16T07:01:00.000Z',
          executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
          settlementSource: PORTFOLIO_ALERT_SETTLEMENT_INTERNAL_NETTING,
        },
      };
      const nettingSignal = makeSignal({ id: 901 }, nettingPayload);
      deliveries.find.mockImplementation(
        (opts: { where?: { channel?: NotificationChannel } }) => {
          if (opts?.where?.channel === NotificationChannel.BARK) {
            return Promise.resolve([
              delivery({
                id: 91,
                strategyAlertEventId: 501,
                channel: NotificationChannel.BARK,
                status: StrategyAlertDeliveryStatus.PENDING,
              }),
            ]);
          }
          if (opts?.where?.channel === NotificationChannel.FEISHU) {
            return Promise.resolve([
              delivery({
                id: 92,
                strategyAlertEventId: 501,
                channel: NotificationChannel.FEISHU,
                status: StrategyAlertDeliveryStatus.PENDING,
              }),
            ]);
          }
          return Promise.resolve([
            {
              channel: NotificationChannel.BARK,
              status: StrategyAlertDeliveryStatus.SENT,
            },
            {
              channel: NotificationChannel.FEISHU,
              status: StrategyAlertDeliveryStatus.SENT,
            },
          ]);
        },
      );
      alertEvents.find.mockResolvedValue([{ id: 501, strategySignalId: 901 }]);
      signals.find.mockResolvedValue([nettingSignal]);
      securities.find.mockResolvedValue([
        { id: 9, code: '510300.SH', name: '沪深300ETF' },
      ]);
      strategyDefinitions.find.mockResolvedValue([
        { id: 3, name: 'Portfolio Manifest' },
      ]);

      await svc.run(groupJob('bark', [501]), 0, 5);
      expect(barkAdapter.send).not.toHaveBeenCalled();

      await svc.run(groupJob('feishu', [501]), 0, 5);
      expect(feishuAdapter.send).toHaveBeenCalledTimes(1);
    });

    it('delivers AUCTION_PREVIEW_0922 on BOTH Feishu and Bark without suppression', async () => {
      const barkSend = jest.fn().mockResolvedValue({
        status: 'sent' as const,
        providerMessageId: 'bark-preview-ok',
      });
      const feishuSend = jest.fn().mockResolvedValue({
        status: 'sent' as const,
        providerMessageId: 'feishu-preview-ok',
      });
      const barkAdapter: ChannelAdapter = {
        channel: NotificationChannel.BARK,
        send: barkSend,
      };
      const feishuAdapter: ChannelAdapter = {
        channel: NotificationChannel.FEISHU,
        send: feishuSend,
      };
      const svc = new AlertChannelDeliveryService(
        alertEvents as never,
        signals as never,
        securities as never,
        deliveries as never,
        strategyDefinitions as never,
        [barkAdapter, feishuAdapter],
        counters,
      );
      const previewSignal = makeSignal({
        id: 902,
        securityId: 3,
        contextSnapshot: {
          portfolioAlert: {
            contractVersion: 1,
            eventCategory: 'AUCTION_PREVIEW_0922',
            securityCode: '518880.SH',
            period: 1,
            tickKind: 'MARKET_OPEN_0930',
            effectiveTime: '2026-12-22T01:22:30.000Z',
            tradingDay: '2026-12-22',
            strategyId: 'auc-p4b',
            portfolioId: 'default',
            auctionPreview: {
              summary: '518880.SH 触及涨停/封板',
              details: ['518880.SH 触及涨停/封板'],
              anomalyKinds: ['LIMIT_LOCKED_OR_TOUCHED'],
            },
          },
        },
      });
      deliveries.find.mockImplementation(
        ({ where }: { where: { channel?: NotificationChannel } }) => {
          if (where.channel === NotificationChannel.BARK) {
            return Promise.resolve([
              delivery({
                id: 1,
                strategyAlertEventId: 502,
                channel: NotificationChannel.BARK,
                status: StrategyAlertDeliveryStatus.PENDING,
              }),
            ]);
          }
          if (where.channel === NotificationChannel.FEISHU) {
            return Promise.resolve([
              delivery({
                id: 2,
                strategyAlertEventId: 502,
                channel: NotificationChannel.FEISHU,
                status: StrategyAlertDeliveryStatus.PENDING,
              }),
            ]);
          }
          return Promise.resolve([
            {
              channel: NotificationChannel.BARK,
              status: StrategyAlertDeliveryStatus.SENT,
            },
            {
              channel: NotificationChannel.FEISHU,
              status: StrategyAlertDeliveryStatus.SENT,
            },
          ]);
        },
      );
      alertEvents.find.mockResolvedValue([{ id: 502, strategySignalId: 902 }]);
      signals.find.mockResolvedValue([previewSignal]);
      securities.find.mockResolvedValue([
        { id: 3, code: '518880.SH', name: '黄金ETF' },
      ]);
      strategyDefinitions.find.mockResolvedValue([
        { id: 3, name: 'Portfolio Manifest' },
      ]);

      await svc.run(groupJob('bark', [502]), 0, 5);
      expect(barkSend).toHaveBeenCalledTimes(1);
      expect(barkSend.mock.calls[0][0].title).toContain('【09:22 竞价纠偏】');

      await svc.run(groupJob('feishu', [502]), 0, 5);
      expect(feishuSend).toHaveBeenCalledTimes(1);
      expect(feishuSend.mock.calls[0][0].title).toContain('【09:22 竞价纠偏】');
    });
  });
});
