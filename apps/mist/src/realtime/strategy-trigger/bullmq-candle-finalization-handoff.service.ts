import { Injectable } from '@nestjs/common';
import { InjectQueue } from '@nestjs/bullmq';
import type { Queue } from 'bullmq';
import {
  CANDLE_FINALIZED_JOB_NAME,
  CANDLE_FINALIZED_JOB_OPTIONS,
  isOpeningAuctionBatchV1,
  OPENING_AUCTION_OPEN_JOB_NAME,
  OPENING_AUCTION_PREVIEW_JOB_NAME,
  openingAuctionJobId,
  STRATEGY_TRIGGER_QUEUE_NAME,
  candleFinalizedJobId,
  decodeCandleFinalizedTriggerV1,
  type CandleFinalizedTriggerV1,
  type OpeningAuctionBatchV1,
} from '@app/contracts';
import type { CandleFinalizationHandoffPort } from './candle-finalization-handoff.port';

@Injectable()
export class BullMqCandleFinalizationHandoffService
  implements CandleFinalizationHandoffPort
{
  constructor(
    @InjectQueue(STRATEGY_TRIGGER_QUEUE_NAME)
    private readonly queue: Queue<
      CandleFinalizedTriggerV1 | OpeningAuctionBatchV1
    >,
  ) {}

  async publish(trigger: CandleFinalizedTriggerV1): Promise<void> {
    const accepted = decodeCandleFinalizedTriggerV1(trigger);
    await this.queue.add(CANDLE_FINALIZED_JOB_NAME, accepted, {
      ...CANDLE_FINALIZED_JOB_OPTIONS,
      jobId: candleFinalizedJobId(accepted),
    });
  }

  async publishOpeningAuction(batch: OpeningAuctionBatchV1): Promise<void> {
    if (!isOpeningAuctionBatchV1(batch)) {
      throw new TypeError('invalid OpeningAuctionBatchV1 payload');
    }
    const jobName =
      batch.phase === 'PREVIEW_0922'
        ? OPENING_AUCTION_PREVIEW_JOB_NAME
        : OPENING_AUCTION_OPEN_JOB_NAME;
    await this.queue.add(jobName, batch, {
      ...CANDLE_FINALIZED_JOB_OPTIONS,
      jobId: openingAuctionJobId(batch),
    });
  }
}
