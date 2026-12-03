import {
  STRATEGY_ALERT_DELIVERY_CHANNEL_JOB,
  STRATEGY_ALERT_DELIVERY_FANOUT_JOB,
} from '@app/contracts';
import { StrategyAlertDeliveryWorker } from './strategy-alert-delivery.worker';

describe('StrategyAlertDeliveryWorker', () => {
  const GROUP = {
    securityId: 9,
    effectiveTime: '2026-08-12T01:35:00.000Z',
  };

  function createWorker() {
    const fanout = { run: jest.fn().mockResolvedValue(undefined) };
    const channelDelivery = { run: jest.fn().mockResolvedValue(undefined) };
    const worker = new StrategyAlertDeliveryWorker(
      fanout as never,
      channelDelivery as never,
    );
    return { worker, fanout, channelDelivery };
  }

  it('dispatches fanout jobs to AlertFanoutService.run', async () => {
    const { worker, fanout, channelDelivery } = createWorker();
    const job = {
      name: STRATEGY_ALERT_DELIVERY_FANOUT_JOB,
      data: {
        contractVersion: 2,
        group: GROUP,
        alertEventIds: [1, 2],
      },
      opts: {},
      attemptsMade: 0,
    };

    await worker.process(job as never);

    expect(fanout.run).toHaveBeenCalledTimes(1);
    expect(fanout.run).toHaveBeenCalledWith({
      contractVersion: 2,
      group: GROUP,
      alertEventIds: [1, 2],
    });
    expect(channelDelivery.run).not.toHaveBeenCalled();
  });

  it('dispatches channel jobs with job.timestamp and job.processedOn as timing context', async () => {
    const { worker, fanout, channelDelivery } = createWorker();
    const job = {
      name: STRATEGY_ALERT_DELIVERY_CHANNEL_JOB,
      data: {
        contractVersion: 2,
        group: GROUP,
        channel: 'feishu',
        alertEventIds: [10],
      },
      opts: { attempts: 5 },
      attemptsMade: 2,
      timestamp: 1_700_000_000_000,
      processedOn: 1_700_000_000_321,
    };

    await worker.process(job as never);

    expect(fanout.run).not.toHaveBeenCalled();
    expect(channelDelivery.run).toHaveBeenCalledTimes(1);
    expect(channelDelivery.run).toHaveBeenCalledWith(
      {
        contractVersion: 2,
        group: GROUP,
        channel: 'feishu',
        alertEventIds: [10],
      },
      2,
      5,
      {
        enqueuedAtMs: 1_700_000_000_000,
        dequeuedAtMs: 1_700_000_000_321,
      },
    );
  });

  it('falls back dequeuedAtMs to Date.now() and maxAttempts to 1 when processedOn/attempts are omitted', async () => {
    const { worker, channelDelivery } = createWorker();
    const before = Date.now();
    const job = {
      name: STRATEGY_ALERT_DELIVERY_CHANNEL_JOB,
      data: {
        contractVersion: 2,
        group: GROUP,
        channel: 'wechat',
        alertEventIds: [5],
      },
      opts: {},
      attemptsMade: 0,
      timestamp: before - 50,
    };

    await worker.process(job as never);
    const after = Date.now();

    expect(channelDelivery.run).toHaveBeenCalledWith(
      expect.objectContaining({ channel: 'wechat', alertEventIds: [5] }),
      0,
      1,
      {
        enqueuedAtMs: before - 50,
        dequeuedAtMs: expect.any(Number),
      },
    );
    const timing = channelDelivery.run.mock.calls[0][3] as {
      enqueuedAtMs: number;
      dequeuedAtMs: number;
    };
    expect(timing.dequeuedAtMs).toBeGreaterThanOrEqual(before);
    expect(timing.dequeuedAtMs).toBeLessThanOrEqual(after);
  });

  it('throws on unknown job name', async () => {
    const { worker, fanout, channelDelivery } = createWorker();
    const job = {
      name: 'deliver.unknown',
      data: {},
      opts: {},
      attemptsMade: 0,
    };

    await expect(worker.process(job as never)).rejects.toThrow(
      'Unknown strategy-alert-delivery job name: deliver.unknown',
    );
    expect(fanout.run).not.toHaveBeenCalled();
    expect(channelDelivery.run).not.toHaveBeenCalled();
  });
});
