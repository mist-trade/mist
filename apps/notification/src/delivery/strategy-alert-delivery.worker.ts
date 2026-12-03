import { Processor, WorkerHost } from '@nestjs/bullmq';
import type { Job } from 'bullmq';
import {
  STRATEGY_ALERT_DELIVERY_BULLMQ_PREFIX,
  STRATEGY_ALERT_DELIVERY_CHANNEL_JOB,
  STRATEGY_ALERT_DELIVERY_FANOUT_JOB,
  STRATEGY_ALERT_DELIVERY_JOB_TIMEOUT_MS,
  STRATEGY_ALERT_DELIVERY_QUEUE_NAME,
  STRATEGY_ALERT_DELIVERY_WORKER_CONCURRENCY,
  decodeAlertDeliveryChannelJobV2,
  decodeAlertDeliveryFanoutJobV2,
  type AlertDeliveryChannelJobV2,
  type AlertDeliveryFanoutJobV2,
} from '@app/contracts';
import { AlertChannelDeliveryService } from './alert-channel-delivery.service';
import { AlertFanoutService } from './alert-fanout.service';

type AnyDeliveryJob = AlertDeliveryFanoutJobV2 | AlertDeliveryChannelJobV2;

@Processor(STRATEGY_ALERT_DELIVERY_QUEUE_NAME, {
  concurrency: STRATEGY_ALERT_DELIVERY_WORKER_CONCURRENCY,
  maxStalledCount: 0,
  prefix: STRATEGY_ALERT_DELIVERY_BULLMQ_PREFIX,
})
export class StrategyAlertDeliveryWorker extends WorkerHost {
  constructor(
    private readonly fanout: AlertFanoutService,
    private readonly channelDelivery: AlertChannelDeliveryService,
  ) {
    super();
  }

  async process(job: Job<AnyDeliveryJob, void, string>): Promise<void> {
    // Per-job hard deadline (governance §8): adapter calls are already bounded by
    // NOTIFICATION_HTTP_TIMEOUT_MS; this caps the whole job incl. DB writes + reconcile.
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        this.dispatch(job),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new Error(
                  `notification job ${job.name} exceeded ${STRATEGY_ALERT_DELIVERY_JOB_TIMEOUT_MS}ms deadline`,
                ),
              ),
            STRATEGY_ALERT_DELIVERY_JOB_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async dispatch(
    job: Job<AnyDeliveryJob, void, string>,
  ): Promise<void> {
    switch (job.name) {
      case STRATEGY_ALERT_DELIVERY_FANOUT_JOB:
        return await this.fanout.run(decodeAlertDeliveryFanoutJobV2(job.data));
      case STRATEGY_ALERT_DELIVERY_CHANNEL_JOB: {
        const decoded = decodeAlertDeliveryChannelJobV2(job.data);
        const maxAttempts = job.opts.attempts ?? 1;
        return await this.channelDelivery.run(
          decoded,
          job.attemptsMade,
          maxAttempts,
          {
            enqueuedAtMs: job.timestamp,
            dequeuedAtMs: job.processedOn ?? Date.now(),
          },
        );
      }
      default:
        throw new Error(
          `Unknown strategy-alert-delivery job name: ${job.name}`,
        );
    }
  }
}
