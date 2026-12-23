import {
  CANDLE_FINALIZED_JOB_NAME,
  OPENING_AUCTION_OPEN_JOB_NAME,
  openingAuctionJobId,
} from '@app/contracts';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { OpeningAuctionCaptureService } from '../auction/opening-auction-capture.service';
import { RealtimeIngressModule } from '../realtime-ingress.module';
import { BullMqCandleFinalizationHandoffService } from './bullmq-candle-finalization-handoff.service';

describe('BullMqCandleFinalizationHandoffService', () => {
  it('adds one deterministic retained job', async () => {
    const queue = { add: jest.fn().mockResolvedValue(undefined) };
    const service = new BullMqCandleFinalizationHandoffService(queue as never);
    const trigger = {
      contractVersion: 1,
      securityId: 9,
      source: 'tdx',
      period: '1m',
      triggerTime: '2026-08-04T06:44:00.000Z',
      outcome: 'sealed',
      triggerPrice: 28,
    } as const;

    await service.publish(trigger);

    expect(queue.add).toHaveBeenCalledWith(CANDLE_FINALIZED_JOB_NAME, trigger, {
      attempts: 1,
      jobId: `candlefinal-v1-tdx-9-1m-${Date.parse(trigger.triggerTime)}`,
      removeOnComplete: { age: 86_400 },
      removeOnFail: { age: 86_400 },
    });
  });

  it('propagates a disconnected queue without retrying', async () => {
    const queue = { add: jest.fn().mockRejectedValue(new Error('disconnect')) };
    const service = new BullMqCandleFinalizationHandoffService(queue as never);

    await expect(
      service.publish({
        contractVersion: 1,
        securityId: 9,
        source: 'tdx',
        period: '1m',
        triggerTime: '2026-08-04T06:44:00.000Z',
        outcome: 'discarded',
        triggerPrice: null,
      }),
    ).rejects.toThrow('disconnect');
    expect(queue.add).toHaveBeenCalledTimes(1);
  });

  it('publishes opening auction batches with colon-free openingAuctionJobId and registers OpeningAuctionCaptureService once', async () => {
    const queue = { add: jest.fn().mockResolvedValue(undefined) };
    const service = new BullMqCandleFinalizationHandoffService(queue as never);
    const batch = {
      schemaVersion: 1 as const,
      phase: 'OPEN_0925' as const,
      tradingDay: '2026-12-22',
      batchId: '2026-12-22:OPEN_0925',
      emittedAtMs: Date.parse('2026-12-22T09:25:01.000+08:00'),
      complete: true,
      quotes: [],
    };

    await service.publishOpeningAuction(batch);

    const expectedJobId = openingAuctionJobId(batch);
    expect(expectedJobId).not.toContain(':');
    expect(queue.add).toHaveBeenCalledWith(
      OPENING_AUCTION_OPEN_JOB_NAME,
      batch,
      expect.objectContaining({ jobId: expectedJobId }),
    );

    const providers = Reflect.getMetadata(
      MODULE_METADATA.PROVIDERS,
      RealtimeIngressModule,
    ) as unknown[];
    const occurrences = providers.filter(
      (p) => p === OpeningAuctionCaptureService,
    );
    expect(occurrences).toHaveLength(1);
  });
});
