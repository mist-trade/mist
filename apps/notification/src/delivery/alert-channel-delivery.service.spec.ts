import {
  PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
  PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
  PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
  PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
  PORTFOLIO_ALERT_CONTRACT_VERSION,
  type AlertDeliveryChannel,
} from '@app/contracts';
import {
  NotificationChannel,
  StrategyAlertDeliveryStatus,
  StrategyAlertStatus,
} from '@app/shared-data';
import { NotificationTradingEngine } from '../trading/trading-engine.provider';
import type { ChannelAdapter } from '../channels/channel-adapter.port';
import { AlertChannelDeliveryService } from './alert-channel-delivery.service';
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
    channel: NotificationChannel.WECHAT,
    status: StrategyAlertDeliveryStatus.PENDING,
    attemptCount: 0,
    ...overrides,
  };
}

function makeSignal(overrides: Record<string, unknown> = {}) {
  return {
    id: 5,
    securityId: 9,
    strategyDefinitionId: 3,
    signalKind: 'entry',
    period: 30,
    signalTime: new Date('2026-08-12T09:35:00+08:00'),
    contextSnapshot: { triggerPrice: 12.5, badgeText: '二买' },
    decisionTrace: {
      trace: [
        { pluginId: 'plugin.regime.external', name: 'regime 门禁' },
        { pluginId: 'plugin.chan.bsp', name: 'chan 二买' },
      ],
    },
    ...overrides,
  };
}

describe('AlertChannelDeliveryService (V2 grouped)', () => {
  let alertEvents: Repo;
  let signals: Repo;
  let securities: Repo;
  let deliveries: Repo;
  let strategyDefinitions: Repo;
  let adapter: jest.Mocked<ChannelAdapter>;
  let service: AlertChannelDeliveryService;
  let counters: NotificationDeliveryCounters;
  let fillLog: { loadBySecurity: jest.Mock; append: jest.Mock };

  beforeEach(() => {
    alertEvents = mockRepo();
    signals = mockRepo();
    securities = mockRepo();
    deliveries = mockRepo();
    strategyDefinitions = mockRepo();
    adapter = { channel: NotificationChannel.WECHAT, send: jest.fn() };
    counters = new NotificationDeliveryCounters();
    fillLog = {
      loadBySecurity: jest.fn().mockResolvedValue([]),
      append: jest.fn().mockResolvedValue(undefined),
    };
    service = new AlertChannelDeliveryService(
      alertEvents as any,
      signals as any,
      securities as any,
      deliveries as any,
      strategyDefinitions as any,
      [adapter],
      counters,
      new NotificationTradingEngine({
        enableSystemicCrunchSurveillance: false,
      }),
      1_000_000_000n,
      fillLog as any,
    );
  });

  /** Wire repo mocks for a group of events with their evidence. */
  function primeGroup(
    rows: ReturnType<typeof delivery>[],
    events: { id: number; strategySignalId: number }[],
    signalsOut: ReturnType<typeof makeSignal>[],
    reconcileRows: unknown[],
  ): void {
    deliveries.find.mockImplementation((opts: any) => {
      if (opts?.where?.channel !== undefined) return rows;
      return reconcileRows;
    });
    alertEvents.find.mockResolvedValue(events);
    signals.find.mockResolvedValue(signalsOut);
    securities.find.mockResolvedValue([
      { id: 9, code: '000001', name: '平安银行' },
    ]);
    strategyDefinitions.find.mockResolvedValue([{ id: 3, name: '全共振战术' }]);
  }

  it('sends ONE message for a multi-signal group, sells first, marks every row SENT with the same providerMessageId', async () => {
    const buySignal = makeSignal();
    const sellSignal = makeSignal({
      id: 6,
      strategyDefinitionId: 4,
      signalKind: 'exit',
      contextSnapshot: { triggerPrice: 12.1, badgeText: '顶背离' },
    });
    primeGroup(
      [
        delivery({ strategyAlertEventId: 1 }),
        delivery({ id: 8, strategyAlertEventId: 2 }),
      ],
      [
        { id: 1, strategySignalId: 5 },
        { id: 2, strategySignalId: 6 },
      ],
      [buySignal, sellSignal],
      [{ status: StrategyAlertDeliveryStatus.SENT }],
    );
    adapter.send.mockResolvedValue({
      status: 'sent',
      providerMessageId: 'mid-1',
    });

    await service.run(groupJob('wechat', [1, 2]), 0, 5);

    expect(adapter.send).toHaveBeenCalledTimes(1);
    const text = adapter.send.mock.calls[0][0].text as string;
    // 交易手册：买入指令产出（现金充足），同组卖出被显式拒绝（空仓）
    expect(text).toContain('[Mist 交易手册]');
    expect(text).toContain('▶ 买入');
    expect(text).toContain('✗ 卖出已拒绝：NO_POSITION');
    // 指令行携带紧凑 trace 链
    expect(text).toContain('regime 门禁 ✓ → chan 二买 ✓');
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

  it('appends the compact trace chain to a single-signal group message', async () => {
    primeGroup(
      [delivery()],
      [{ id: 1, strategySignalId: 5 }],
      [makeSignal()],
      [{ status: StrategyAlertDeliveryStatus.SENT }],
    );
    adapter.send.mockResolvedValue({
      status: 'sent',
      providerMessageId: 'mid-2',
    });

    await service.run(groupJob('wechat', [1]), 0, 5);

    const text = adapter.send.mock.calls[0][0].text as string;
    expect(text).toContain('[Mist 交易手册] 000001 平安银行');
    expect(text).toContain('▶ 买入');
    expect(text).toContain('@ 12.50');
    expect(text).toContain('regime 门禁 ✓ → chan 二买 ✓');
  });

  it('falls back to the no-chain format when the signal has no decisionTrace', async () => {
    primeGroup(
      [delivery()],
      [{ id: 1, strategySignalId: 5 }],
      [makeSignal({ decisionTrace: null })],
      [{ status: StrategyAlertDeliveryStatus.SENT }],
    );
    adapter.send.mockResolvedValue({ status: 'sent' });

    await service.run(groupJob('wechat', [1]), 0, 5);

    const text = adapter.send.mock.calls[0][0].text as string;
    expect(text).not.toContain('regime 门禁 ✓');
    expect(text).toContain('▶ 买入');
  });

  it('marks FAILED and throws on transient failure with retries remaining', async () => {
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

    await expect(service.run(groupJob('wechat', [1]), 0, 5)).rejects.toThrow(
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
    // not DELIVERED (still has a non-sent channel)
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

    // attemptsMade=4, maxAttempts=5 -> attempt 5 is the last
    await service.run(groupJob('wechat', [1]), 4, 5);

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

    await service.run(groupJob('wechat', [1]), 0, 5);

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

    await expect(service.run(groupJob('wechat', [1]), 0, 5)).rejects.toThrow(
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
      alertEvents as any,
      signals as any,
      securities as any,
      deliveries as any,
      strategyDefinitions as any,
      [], // no adapters configured
      counters,
      new NotificationTradingEngine({
        enableSystemicCrunchSurveillance: false,
      }),
      1_000_000_000n,
      fillLog as any,
    );
    const row = delivery({ channel: NotificationChannel.QQ });
    deliveries.find.mockImplementation(() => [row]);
    deliveries.update.mockResolvedValue(undefined);
    alertEvents.find.mockResolvedValue([{ id: 1, strategySignalId: 5 }]);
    deliveries.find.mockImplementation((opts: any) => {
      if (opts?.where?.channel !== undefined) return [row];
      return [{ status: StrategyAlertDeliveryStatus.DEAD_LETTERED }];
    });

    await service.run(groupJob('qq', [1]), 0, 5);

    expect(deliveries.update).toHaveBeenLastCalledWith(
      7,
      expect.objectContaining({
        status: StrategyAlertDeliveryStatus.DEAD_LETTERED,
      }),
    );
    // evidence never loaded (adapter check short-circuits before the batch load)
    expect(signals.find).not.toHaveBeenCalled();
  });

  it('maps bark channel jobs to NotificationChannel.BARK and dead-letters when no adapter is registered', async () => {
    service = new AlertChannelDeliveryService(
      alertEvents as any,
      signals as any,
      securities as any,
      deliveries as any,
      strategyDefinitions as any,
      [],
      counters,
      new NotificationTradingEngine({
        enableSystemicCrunchSurveillance: false,
      }),
      1_000_000_000n,
      fillLog as any,
    );
    const row = delivery({ channel: NotificationChannel.BARK });
    deliveries.find.mockImplementation((opts: any) => {
      if (opts?.where?.channel !== undefined) return [row];
      return [{ status: StrategyAlertDeliveryStatus.DEAD_LETTERED }];
    });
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
    deliveries.find.mockImplementation((opts: any) => {
      if (opts?.where?.channel !== undefined)
        return [delivery({ status: StrategyAlertDeliveryStatus.SENT })];
      return [];
    });

    await service.run(groupJob('wechat', [1]), 0, 5);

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

    await service.run(groupJob('wechat', [1]), 0, 5);

    expect(alertEvents.update).toHaveBeenCalledWith(1, {
      status: StrategyAlertStatus.FAILED,
    });
  });

  it('excludes current group fills from prior attempts or sibling channels to prevent self-rejection', async () => {
    // 模拟兄弟渠道已抢先执行并回填了当前 alertEvent 1 的 fill 事件
    fillLog.loadBySecurity.mockResolvedValue([
      {
        idempotencyKey: '1',
        securityId: 9,
        securityCode: '000001',
        side: 'BUY',
        quantity: 100,
        priceLi: 12500n,
        feesLi: 5000n,
        netAmountLi: -1255000n,
        tradingDay: '2026-08-12',
      },
    ]);
    primeGroup(
      [delivery({ strategyAlertEventId: 1 })],
      [{ id: 1, strategySignalId: 5 }],
      [makeSignal()],
      [{ status: StrategyAlertDeliveryStatus.SENT }],
    );
    adapter.send.mockResolvedValue({ status: 'sent' });

    await service.run(groupJob('wechat', [1]), 0, 5);

    // 排除自身的 fill 后，快照重现组前状态，正常产出买入指令而不是被判定 ALREADY_HOLDING
    expect(adapter.send).toHaveBeenCalledWith({
      text: expect.stringContaining('▶ 买入'),
    });
    expect(adapter.send).not.toHaveBeenCalledWith({
      text: expect.stringContaining('ALREADY_HOLDING'),
    });
  });

  it('consolidates resonant same-direction entries and records contributorKeys in virtual fill instruction JSON', async () => {
    const buyA = makeSignal({
      id: 5,
      strategyDefinitionId: 3,
      period: 30,
      signalType: 'first_buy',
    });
    const buyB = makeSignal({
      id: 6,
      strategyDefinitionId: 4,
      period: 1440,
      signalType: 'golden_pocket',
      decisionTrace: {
        trace: [{ pluginId: 'plugin.fib', name: '斐波那契' }],
      },
    });
    deliveries.find.mockImplementation((opts: any) => {
      if (opts?.where?.channel !== undefined) {
        return [
          delivery({ id: 7, strategyAlertEventId: 2 }),
          delivery({ id: 8, strategyAlertEventId: 10 }),
        ];
      }
      return [{ status: StrategyAlertDeliveryStatus.SENT }];
    });
    alertEvents.find.mockResolvedValue([
      { id: 10, strategySignalId: 6 },
      { id: 2, strategySignalId: 5 },
    ]);
    signals.find.mockResolvedValue([buyA, buyB]);
    securities.find.mockResolvedValue([
      { id: 9, code: '000001', name: '平安银行' },
    ]);
    strategyDefinitions.find.mockResolvedValue([
      { id: 3, name: '策略A' },
      { id: 4, name: '策略B' },
    ]);
    adapter.send.mockResolvedValue({
      status: 'sent',
      providerMessageId: 'mid-resonance',
    });

    await service.run(groupJob('wechat', [10, 2]), 0, 5);

    expect(fillLog.append).toHaveBeenCalledTimes(1);
    expect(fillLog.append).toHaveBeenCalledWith(
      expect.objectContaining({
        idempotencyKey: '2',
        instruction: expect.objectContaining({
          instructionId: 'ti-2',
          action: 'BUY',
          contributorKeys: ['2', '10'],
          contributorsSummary:
            '共振(2): 策略A 30m first_buy + 策略B 日线 golden_pocket',
        }),
      }),
    );
    const text = adapter.send.mock.calls[0][0].text as string;
    expect(text).toContain(
      '共振(2): 策略A 30m first_buy + 策略B 日线 golden_pocket',
    );
    expect(text).not.toContain('ALREADY_HOLDING');
  });

  it('writes zero virtual fills when adapter.send fails transiently or permanently', async () => {
    primeGroup(
      [delivery()],
      [{ id: 1, strategySignalId: 5 }],
      [makeSignal()],
      [{ status: StrategyAlertDeliveryStatus.FAILED }],
    );
    adapter.send.mockResolvedValueOnce({
      status: 'transient_failure',
      error: 'network timeout',
    });

    await expect(service.run(groupJob('wechat', [1]), 0, 5)).rejects.toThrow(
      /transient delivery failure/,
    );
    expect(fillLog.append).not.toHaveBeenCalled();

    deliveries.find.mockImplementation((opts: any) => {
      if (opts?.where?.channel !== undefined) return [delivery()];
      return [{ status: StrategyAlertDeliveryStatus.DEAD_LETTERED }];
    });
    adapter.send.mockResolvedValueOnce({
      status: 'permanent_failure',
      error: 'bad webhook',
    });

    await service.run(groupJob('wechat', [1]), 0, 5);
    expect(fillLog.append).not.toHaveBeenCalled();
  });

  it('serializes concurrent runs for the same securityId so the second run observes the first run virtual fill', async () => {
    const persistedFills: any[] = [];
    fillLog.loadBySecurity.mockImplementation(async () => [...persistedFills]);
    fillLog.append.mockImplementation(async (event) => {
      persistedFills.push(event);
    });

    let releaseFirstSend!: () => void;
    const firstSendGate = new Promise<void>((resolve) => {
      releaseFirstSend = resolve;
    });
    let sendCall = 0;
    adapter.send.mockImplementation(async () => {
      sendCall += 1;
      if (sendCall === 1) {
        await firstSendGate;
        return { status: 'sent', providerMessageId: 'm-1' };
      }
      return { status: 'sent', providerMessageId: 'm-2' };
    });

    deliveries.find.mockImplementation((opts: any) => {
      const ids = opts?.where?.strategyAlertEventId?._value;
      if (opts?.where?.channel !== undefined) {
        if (Array.isArray(ids) && ids.includes(1)) {
          return [delivery({ id: 7, strategyAlertEventId: 1 })];
        }
        return [delivery({ id: 8, strategyAlertEventId: 2 })];
      }
      return [{ status: StrategyAlertDeliveryStatus.SENT }];
    });
    alertEvents.find.mockImplementation(async (opts: any) => {
      const ids = opts?.where?.id?._value ?? [];
      if (ids.includes(1)) return [{ id: 1, strategySignalId: 5 }];
      return [{ id: 2, strategySignalId: 6 }];
    });
    signals.find.mockImplementation(async (opts: any) => {
      const ids = opts?.where?.id?._value ?? [];
      if (ids.includes(5)) return [makeSignal({ id: 5 })];
      return [makeSignal({ id: 6 })];
    });
    securities.find.mockResolvedValue([
      { id: 9, code: '000001', name: '平安银行' },
    ]);
    strategyDefinitions.find.mockResolvedValue([{ id: 3, name: '全共振战术' }]);

    const run1 = service.run(groupJob('wechat', [1]), 0, 5);
    await new Promise((resolve) => setImmediate(resolve));
    const run2 = service.run(groupJob('wechat', [2]), 0, 5);
    await new Promise((resolve) => setImmediate(resolve));

    // run2 must NOT read fillLog before run1 sends & writes its virtual fill
    expect(fillLog.loadBySecurity).toHaveBeenCalledTimes(1);

    releaseFirstSend();
    await Promise.all([run1, run2]);

    expect(fillLog.loadBySecurity).toHaveBeenCalledTimes(2);
    expect(fillLog.append).toHaveBeenCalledTimes(1);
    expect(adapter.send).toHaveBeenNthCalledWith(1, {
      text: expect.stringContaining('▶ 买入'),
    });
    expect(adapter.send).toHaveBeenNthCalledWith(2, {
      text: expect.stringContaining('ALREADY_HOLDING'),
    });
  });

  it('preserves real pivotTime and contextSnapshot.pivotPrice on KernelSignal passed into NotificationTradingEngine', async () => {
    const decideSpy = jest.spyOn(NotificationTradingEngine.prototype, 'decide');
    const pivotTime = new Date('2026-08-12T01:00:00.000Z');
    primeGroup(
      [delivery()],
      [{ id: 1, strategySignalId: 5 }],
      [
        makeSignal({
          pivotTime,
          contextSnapshot: {
            triggerPrice: 12.5,
            pivotPrice: 11.9,
            badgeText: '二买',
          },
        }),
      ],
      [{ status: StrategyAlertDeliveryStatus.SENT }],
    );
    adapter.send.mockResolvedValue({ status: 'sent' });

    await service.run(groupJob('wechat', [1]), 0, 5);

    expect(decideSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        signals: [
          expect.objectContaining({
            signal: expect.objectContaining({
              pivotTime: '2026-08-12T01:00:00.000Z',
              pivotPrice: 11.9,
            }),
          }),
        ],
      }),
      expect.anything(),
    );
    decideSpy.mockRestore();
  });

  it('passes securityId to buildTradingManual so unrelated positions in accountAfter do not pollute the header', async () => {
    // Inject a prior fill for securityId=99 (not securityId=9) so positions has an unrelated holding
    fillLog.loadBySecurity.mockResolvedValue([
      {
        idempotencyKey: '999',
        securityId: 99,
        securityCode: '600000',
        side: 'BUY',
        quantity: 200,
        priceLi: 10_000n,
        feesLi: 5_000n,
        netAmountLi: -2_005_000n,
        tradingDay: '2026-08-11',
      },
    ]);
    primeGroup(
      [delivery()],
      [{ id: 1, strategySignalId: 5 }],
      [makeSignal()],
      [{ status: StrategyAlertDeliveryStatus.SENT }],
    );
    adapter.send.mockResolvedValue({ status: 'sent' });

    await service.run(groupJob('wechat', [1]), 0, 5);

    const text = adapter.send.mock.calls[0][0].text as string;
    // securityId=9 holds the new buy from this run, NOT 200 shares from securityId=99
    expect(text).not.toContain('200股');
  });

  it('renders daily close header and diagnostics footer with alertEvent.createdAt and timing', async () => {
    const dailySignalA = makeSignal({
      id: 5,
      period: 1440,
      createdAt: new Date('2026-11-30T07:01:01.000Z'),
    });
    const dailySignalB = makeSignal({
      id: 6,
      strategyDefinitionId: 4,
      period: 1440,
      createdAt: new Date('2026-11-30T07:01:02.000Z'),
    });
    deliveries.find.mockImplementation((opts: any) => {
      if (opts?.where?.channel !== undefined) {
        return [
          delivery({ id: 7, strategyAlertEventId: 1 }),
          delivery({ id: 8, strategyAlertEventId: 2 }),
        ];
      }
      return [{ status: StrategyAlertDeliveryStatus.SENT }];
    });
    alertEvents.find.mockResolvedValue([
      {
        id: 1,
        strategySignalId: 5,
        createdAt: new Date('2026-11-30T07:01:03.000Z'),
      },
      {
        id: 2,
        strategySignalId: 6,
        createdAt: new Date('2026-11-30T07:01:08.000Z'),
      },
    ]);
    signals.find.mockResolvedValue([dailySignalA, dailySignalB]);
    securities.find.mockResolvedValue([
      { id: 9, code: '000001', name: '平安银行' },
    ]);
    strategyDefinitions.find.mockResolvedValue([
      { id: 3, name: '全共振战术' },
      { id: 4, name: '全共振战术2' },
    ]);
    adapter.send.mockResolvedValue({
      status: 'sent',
      providerMessageId: 'mid-daily',
    });

    const logSpy = jest.spyOn((service as any).logger, 'log');
    await service.run(
      {
        contractVersion: 2 as const,
        group: {
          securityId: 9,
          effectiveTime: '2026-11-29T16:00:00.000Z',
        },
        channel: 'wechat',
        alertEventIds: [1, 2],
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
    expect(text).not.toContain('2026-11-29');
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

  it('falls back signalAt to signal.createdAt when alertEvent.createdAt is missing and logs httpMs on failure', async () => {
    primeGroup(
      [delivery()],
      [{ id: 1, strategySignalId: 5 }],
      [
        makeSignal({
          period: 30,
          createdAt: new Date('2026-08-12T01:35:04.000Z'),
        }),
      ],
      [{ status: StrategyAlertDeliveryStatus.DEAD_LETTERED }],
    );
    adapter.send.mockRejectedValue(new Error('socket hang up'));
    const warnSpy = jest.spyOn((service as any).logger, 'warn');

    await service.run(groupJob('wechat', [1]), 4, 5);

    const text = adapter.send.mock.calls[0][0].text as string;
    expect(text).toContain(
      '⏱ 诊断 | 闭合 2026-08-12 09:35:00 | 信号 2026-08-12 09:35:04 | 排队 N/A',
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringMatching(
        /status=transient_failure .*barCloseAt="2026-08-12 09:35:00" signalAt="2026-08-12 09:35:04" queuedMs=na httpMs=\d+/,
      ),
    );
    warnSpy.mockRestore();
  });

  it('uses injected NotificationClock deterministically for queuedMs, httpMs, and sentAt', async () => {
    const timestamps = [
      new Date('2026-08-12T01:35:10.000Z'), // decideAndRender nowMs
      new Date('2026-08-12T01:35:10.010Z'), // sendStartedAtMs
      new Date('2026-08-12T01:35:10.065Z'), // after send -> httpMs = 55
      new Date('2026-08-12T01:35:10.070Z'), // sentAt
    ];
    let idx = 0;
    const clock = {
      now: () => timestamps[Math.min(idx++, timestamps.length - 1)],
    };
    const clockedService = new AlertChannelDeliveryService(
      alertEvents as any,
      signals as any,
      securities as any,
      deliveries as any,
      strategyDefinitions as any,
      [adapter],
      counters,
      new NotificationTradingEngine({
        enableSystemicCrunchSurveillance: false,
      }),
      1_000_000_000n,
      fillLog as any,
      clock,
    );
    primeGroup(
      [delivery()],
      [{ id: 1, strategySignalId: 5 }],
      [makeSignal()],
      [{ status: StrategyAlertDeliveryStatus.SENT }],
    );
    adapter.send.mockResolvedValue({ status: 'sent', providerMessageId: 'm1' });
    const logSpy = jest.spyOn((clockedService as any).logger, 'log');

    await clockedService.run(groupJob('wechat', [1]), 0, 5, {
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

  describe('S3-C authoritative PortfolioAlertPayloadV1 consumption & legacy loadAll()', () => {
    it('never invokes NotificationTradingEngine.decide() for PortfolioAlertPayloadV1 and writes 0 virtual_fill_events for BUY_INTENT and RISK_EXIT', async () => {
      const decideSpy = jest.spyOn(
        NotificationTradingEngine.prototype,
        'decide',
      );
      const feishuAdapter: jest.Mocked<ChannelAdapter> = {
        channel: NotificationChannel.FEISHU,
        send: jest.fn().mockResolvedValue({ status: 'sent' }),
      };
      const barkAdapter: jest.Mocked<ChannelAdapter> = {
        channel: NotificationChannel.BARK,
        send: jest.fn().mockResolvedValue({ status: 'sent' }),
      };
      const portfolioService = new AlertChannelDeliveryService(
        alertEvents as any,
        signals as any,
        securities as any,
        deliveries as any,
        strategyDefinitions as any,
        [feishuAdapter, barkAdapter],
        counters,
        new NotificationTradingEngine({
          enableSystemicCrunchSurveillance: false,
        }),
        1_000_000_000n,
        fillLog as any,
      );

      // 1. BUY_INTENT on Feishu -> 0 engine.decide calls, 0 virtual_fill_events writes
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
          makeSignal({
            id: 501,
            signalType: 'PORTFOLIO_BUY_INTENT',
            contextSnapshot: {
              triggerPrice: 10.2,
              portfolioAlert: {
                contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
                eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
                securityCode: '600519.SH',
                period: 30,
                tickKind: 'BAR_CLOSE_30M',
                effectiveTime: '2026-08-12T01:35:00.000Z',
                tradingDay: '2026-08-12',
                strategyId: 'def-3-v1-p30',
                intent: {
                  side: 'BUY',
                  targetWeight: 1,
                  referencePrice: 10.2,
                  reason: 'rule_buy_matched',
                },
              },
            },
          }),
        ],
        [
          { status: StrategyAlertDeliveryStatus.SENT },
          { status: StrategyAlertDeliveryStatus.SENT },
        ],
      );

      await portfolioService.run(groupJob('feishu', [101]), 0, 5);
      expect(decideSpy).not.toHaveBeenCalled();
      expect(fillLog.append).not.toHaveBeenCalled();
      expect(feishuAdapter.send).toHaveBeenCalledWith(
        expect.objectContaining({
          text: expect.stringContaining('【组合开仓意图】'),
        }),
      );

      // 2. RISK_EXIT on Bark -> 0 engine.decide calls, 0 virtual_fill_events writes, level=timeSensitive & group=mist-risk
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
          makeSignal({
            id: 502,
            signalKind: 'exit',
            period: 5,
            signalType: 'PORTFOLIO_RISK_EXIT',
            contextSnapshot: {
              triggerPrice: 10.5,
              portfolioAlert: {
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
            },
          }),
        ],
        [
          { status: StrategyAlertDeliveryStatus.SENT },
          { status: StrategyAlertDeliveryStatus.SENT },
        ],
      );

      await portfolioService.run(groupJob('bark', [102]), 0, 5);
      expect(decideSpy).not.toHaveBeenCalled();
      expect(fillLog.append).not.toHaveBeenCalled();
      expect(barkAdapter.send).toHaveBeenCalledWith(
        expect.objectContaining({
          title: expect.stringContaining('【风控止损出场】'),
          level: 'timeSensitive',
          group: 'mist-risk',
          text: expect.stringContaining('INTRADAY_5M_TRAILING_STOP'),
        }),
      );
      decideSpy.mockRestore();
    });

    it('writes exact integer-li BUY_FILL and SELL_FILL records to virtual_fill_events once without invoking engine.decide()', async () => {
      const decideSpy = jest.spyOn(
        NotificationTradingEngine.prototype,
        'decide',
      );
      primeGroup(
        [
          delivery({
            id: 31,
            strategyAlertEventId: 201,
            channel: NotificationChannel.WECHAT,
          }),
          delivery({
            id: 32,
            strategyAlertEventId: 202,
            channel: NotificationChannel.WECHAT,
          }),
        ],
        [
          { id: 201, strategySignalId: 601 },
          { id: 202, strategySignalId: 602 },
        ],
        [
          makeSignal({
            id: 601,
            signalType: 'PORTFOLIO_BUY_FILL',
            contextSnapshot: {
              triggerPrice: 10.255,
              portfolioAlert: {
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
            },
          }),
          makeSignal({
            id: 602,
            signalKind: 'exit',
            signalType: 'PORTFOLIO_SELL_FILL',
            contextSnapshot: {
              triggerPrice: 10.445,
              portfolioAlert: {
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
            },
          }),
        ],
        [{ status: StrategyAlertDeliveryStatus.SENT }],
      );
      adapter.send.mockResolvedValue({ status: 'sent' });

      await service.run(groupJob('wechat', [201, 202]), 0, 5);

      expect(decideSpy).not.toHaveBeenCalled();
      expect(fillLog.append).toHaveBeenCalledTimes(2);
      expect(fillLog.append).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          idempotencyKey: '201',
          securityId: 9,
          securityCode: '000001.SZ',
          side: 'BUY',
          quantity: 10_000,
          priceLi: 10_255n,
          feesLi: 30_765n,
          netAmountLi: -102_580_765n,
          tradingDay: '2026-08-12',
        }),
      );
      expect(fillLog.append).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          idempotencyKey: '202',
          securityId: 9,
          securityCode: '000001.SZ',
          side: 'SELL',
          quantity: 10_000,
          priceLi: 10_445n,
          feesLi: 135_785n,
          netAmountLi: 104_314_215n,
          tradingDay: '2026-08-12',
        }),
      );
      decideSpy.mockRestore();
    });

    it('uses fillLog.loadAll() on legacy fallback path to keep shared cash pool accurate across securities', async () => {
      const loadAll = jest.fn().mockResolvedValue([
        {
          idempotencyKey: '999',
          securityId: 99,
          securityCode: '600000.SH',
          side: 'BUY',
          quantity: 90_000,
          priceLi: 10_000n,
          feesLi: 5_000n,
          netAmountLi: -900_005_000n,
          tradingDay: '2026-08-11',
        },
      ]);
      const sharedFillLog = {
        loadAll,
        loadBySecurity: jest.fn(),
        append: jest.fn().mockResolvedValue(undefined),
      };
      const legacyService = new AlertChannelDeliveryService(
        alertEvents as any,
        signals as any,
        securities as any,
        deliveries as any,
        strategyDefinitions as any,
        [adapter],
        counters,
        new NotificationTradingEngine({
          enableSystemicCrunchSurveillance: false,
        }),
        1_000_000_000n,
        sharedFillLog as any,
      );
      primeGroup(
        [delivery()],
        [{ id: 1, strategySignalId: 5 }],
        [makeSignal()],
        [{ status: StrategyAlertDeliveryStatus.SENT }],
      );
      adapter.send.mockResolvedValue({ status: 'sent' });

      await legacyService.run(groupJob('wechat', [1]), 0, 5);

      expect(loadAll).toHaveBeenCalledTimes(1);
      expect(sharedFillLog.loadBySecurity).not.toHaveBeenCalled();
      // Shared cash pool only had ~99,995 yuan left after security 99 spent 900,005 yuan!
      const appended = sharedFillLog.append.mock.calls[0]?.[0] as {
        netAmountLi: bigint;
      };
      expect(-appended.netAmountLi).toBeLessThanOrEqual(99_995_000n);
    });
  });
});
