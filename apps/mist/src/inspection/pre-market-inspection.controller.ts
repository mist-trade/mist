import { Controller, Logger, Post } from '@nestjs/common';
import { Cron } from '@nestjs/schedule';
import { toErrorMessage } from '@app/utils';

import {
  ASIA_SHANGHAI_TIMEZONE,
  CRON_PRE_MARKET_PIPELINE_0900,
  TimezoneService,
} from '@app/timezone';
import { PostMarketReconcileService } from '../collector/post-market-reconcile.service';
import {
  DividendInspectionReport,
  PreMarketInspectionReport,
  PreMarketInspectionService,
} from './pre-market-inspection.service';

/**
 * Pre-Market Automated Serial Pipeline & Inspection Controller.
 *
 * Converges pre-market scheduling into a single 09:00 CST @Cron on trading days:
 * Step 1: Ex-dividend refresh -> Step 2: Previous day gap direct backfill -> Step 3: 6-dim inspection.
 */
@Controller(['schedule', 'v1/inspection'])
export class PreMarketInspectionController {
  private readonly logger = new Logger(PreMarketInspectionController.name);

  constructor(
    private readonly timezoneService: TimezoneService,
    private readonly preMarketInspectionService: PreMarketInspectionService,
    private readonly postMarketReconcileService: PostMarketReconcileService,
  ) {}

  @Post('dividend-check')
  async triggerDividendCheck(): Promise<DividendInspectionReport> {
    const now = this.timezoneService.getCurrentBeijingTime();
    return this.preMarketInspectionService.runDividendCheck(now);
  }

  @Post('pre-market-inspection')
  async triggerPreMarketInspection(): Promise<PreMarketInspectionReport> {
    const now = this.timezoneService.getCurrentBeijingTime();
    return this.preMarketInspectionService.runInspection(now);
  }

  @Cron(CRON_PRE_MARKET_PIPELINE_0900, {
    name: 'schedule-pre-market-pipeline-0900',
    timeZone: ASIA_SHANGHAI_TIMEZONE,
  })
  async handlePreMarketPipeline(): Promise<void> {
    const now = this.timezoneService.getCurrentBeijingTime();
    if (!(await this.timezoneService.isTradingDay(now))) {
      this.logger.debug(
        'Skipping pre-market pipeline: not an A-share trading day',
      );
      return;
    }

    try {
      const report =
        await this.preMarketInspectionService.runDividendCheck(now);
      this.logger.log(
        `[Schedule] event=pre_market_dividend_check_completed targetDate=${report.targetDate} status=${report.status} refreshed=${report.refreshed.length} failed=${report.failed.length}`,
      );
    } catch (error) {
      this.logger.error(
        `[Schedule] event=pre_market_dividend_check_failed error="${toErrorMessage(error)}"`,
      );
    }

    try {
      const fallback =
        await this.postMarketReconcileService.reconcilePreviousTradingDayGapsIfNeeded(
          now,
        );
      this.logger.log(
        `[Schedule] event=pre_market_gap_fallback_completed previousTradingDay=${fallback.previousTradingDay ?? 'none'} gaps=${fallback.gapsFound} errors=${fallback.errors.length}`,
      );
    } catch (error) {
      this.logger.error(
        `[Schedule] event=pre_market_gap_fallback_failed error="${toErrorMessage(error)}"`,
      );
    }

    try {
      const report = await this.preMarketInspectionService.runInspection(now);
      this.logger.log(
        `[Schedule] event=pre_market_inspection_completed targetDate=${report.targetDate} status=${report.overallStatus} sentToFeishu=${report.sentToFeishu}`,
      );
    } catch (error) {
      this.logger.error(
        `[Schedule] event=pre_market_inspection_failed error="${toErrorMessage(error)}"`,
      );
    }
  }
}
