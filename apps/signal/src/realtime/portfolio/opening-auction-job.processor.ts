import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  isOpeningAuctionBatchV1,
  OPENING_AUCTION_OPEN_JOB_NAME,
  OPENING_AUCTION_PREVIEW_JOB_NAME,
  type OpeningAuctionBatchV1,
} from '@app/contracts';
import type { CandleFinalizedJobResult } from '../candle-finalized-job.processor';
import {
  evaluateOpeningAuctionPreview,
  type OpeningAuctionPreviewAlert,
} from './opening-auction-preview';
import { RealtimePortfolioHostService } from './realtime-portfolio-host.service';

export const OPENING_AUCTION_PREVIEW_NOTIFIER = Symbol(
  'OPENING_AUCTION_PREVIEW_NOTIFIER',
);

export interface OpeningAuctionPreviewNotifier {
  notify(alert: OpeningAuctionPreviewAlert): Promise<void> | void;
}

@Injectable()
export class OpeningAuctionJobProcessor {
  private readonly logger = new Logger(OpeningAuctionJobProcessor.name);
  private readonly previewAlertedDays = new Set<string>();

  constructor(
    private readonly portfolioHost: RealtimePortfolioHostService,
    @Optional()
    @Inject(OPENING_AUCTION_PREVIEW_NOTIFIER)
    private readonly previewNotifier?: OpeningAuctionPreviewNotifier,
  ) {}

  async process(
    jobName: string,
    rawData: unknown,
  ): Promise<CandleFinalizedJobResult> {
    if (jobName === OPENING_AUCTION_OPEN_JOB_NAME) {
      if (!isOpeningAuctionBatchV1(rawData) || rawData.phase !== 'OPEN_0925') {
        throw new TypeError(
          `invalid payload for ${OPENING_AUCTION_OPEN_JOB_NAME}`,
        );
      }
      return this.handleOpen(rawData);
    }

    if (jobName === OPENING_AUCTION_PREVIEW_JOB_NAME) {
      if (
        !isOpeningAuctionBatchV1(rawData) ||
        rawData.phase !== 'PREVIEW_0922'
      ) {
        throw new TypeError(
          `invalid payload for ${OPENING_AUCTION_PREVIEW_JOB_NAME}`,
        );
      }
      return this.handlePreview(rawData);
    }

    throw new TypeError(`unsupported opening auction job name: ${jobName}`);
  }

  private async handleOpen(
    batch: OpeningAuctionBatchV1,
  ): Promise<CandleFinalizedJobResult> {
    const result = await this.portfolioHost.onOpeningAuctionOpen(batch);
    if (!result) {
      return { outcome: 'skipped', reason: 'disabled', candidates: [] };
    }
    if (result.skippedReason === 'SELLER_UNMATCHED_DEFERRED_TO_0935') {
      this.logger.warn(
        {
          code: 'opening_auction_seller_unmatched_deferred',
          tradingDay: batch.tradingDay,
          batchId: batch.batchId,
          blockedSellCodes: result.blockedSellCodes ?? [],
        },
        'opening auction batch skipped atomically; deferred to 09:35 5m bar',
      );
      return {
        outcome: 'skipped',
        reason: 'auction_deferred_to_0935',
        candidates: [],
      };
    }
    if (result.skippedReason === 'ALREADY_COMMITTED') {
      return {
        outcome: 'skipped',
        reason: 'auction_already_committed',
        candidates: [],
      };
    }
    return {
      outcome: 'completed',
      reason: 'auction_open_settled',
      candidates: result.candidates,
    };
  }

  private async handlePreview(
    batch: OpeningAuctionBatchV1,
  ): Promise<CandleFinalizedJobResult> {
    if (this.previewAlertedDays.has(batch.tradingDay)) {
      return {
        outcome: 'skipped',
        reason: 'auction_preview_deduped',
        candidates: [],
      };
    }
    const runtime = this.portfolioHost.getRuntime();
    if (!runtime) {
      return {
        outcome: 'skipped',
        reason: 'auction_preview_short_circuit',
        candidates: [],
      };
    }
    const pendingBatch = runtime.getPendingNextBarBatchSnapshot();
    const deferredSells = runtime.getDeferredSellOrders();
    if (!pendingBatch && deferredSells.length === 0) {
      return {
        outcome: 'skipped',
        reason: 'auction_preview_short_circuit',
        candidates: [],
      };
    }

    // 绝对只读：绝不修改 runtime / ledger / broker / checkpoint / priorDeferredSellKeys
    const alert = evaluateOpeningAuctionPreview({
      batch,
      pendingBatch,
      hasDeferredSells: deferredSells.length > 0,
      deferredSellCodes: deferredSells.map((d) => d.order.securityCode),
      ledger: runtime.getLedgerSnapshot(),
      latestBars: runtime.getLatestSliceBars(),
      lotSizeBySecurity: runtime.getLotSizeBySecurity(),
      getRebalancer: (strategyId) =>
        runtime.getRebalancerForStrategy(strategyId),
    });

    if (!alert.shouldAlert) {
      return {
        outcome: 'skipped',
        reason: 'auction_preview_silent',
        candidates: [],
      };
    }

    this.previewAlertedDays.add(batch.tradingDay);
    this.logger.warn(
      {
        code: 'opening_auction_preview_alert',
        tradingDay: alert.tradingDay,
        batchId: alert.batchId,
        anomalies: alert.anomalies,
        message: alert.message,
      },
      alert.message,
    );
    await this.previewNotifier?.notify(alert);
    return {
      outcome: 'completed',
      reason: 'auction_preview_alerted',
      candidates: [],
    };
  }
}
