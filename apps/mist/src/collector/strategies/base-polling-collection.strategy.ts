import { Logger } from '@nestjs/common';
import { Repository } from 'typeorm';
import { DataSource, Period, Security, SecurityStatus } from '@app/shared-data';
import { TimezoneService } from '@app/timezone';
import { KBoundaryCalculator } from '../../sources/services';
import { CollectorService } from '../collector.service';
import {
  CollectionMode,
  IDataCollectionStrategy,
} from './data-collection.strategy.interface';

export abstract class BasePollingCollectionStrategy
  implements IDataCollectionStrategy
{
  abstract readonly source: DataSource;
  readonly mode: CollectionMode = 'polling';
  protected readonly logger = new Logger(this.constructor.name);
  private readonly calculator = new KBoundaryCalculator();

  protected constructor(
    protected readonly securityRepository: Repository<Security>,
    protected readonly collectorService: CollectorService,
    protected readonly timezoneService: TimezoneService,
  ) {}

  /**
   * Manual collection: collect data for a user-specified time range.
   * Passes startDate/endDate directly to CollectorService.
   */
  async collectForSecurity(
    security: Security,
    period: Period,
    startDate: Date,
    endDate: Date,
  ): Promise<number> {
    const count = await this.collectorService.collectKForSource(
      security.code,
      period,
      startDate,
      endDate,
      this.source,
    );
    this.logger.log(
      `Manual collection completed for ${security.code} ${period}: ${count} records`,
    );
    return count;
  }

  /**
   * Scheduled collection: collect the previous completed K candle.
   * Uses KBoundaryCalculator to determine the exact candle time boundaries.
   */
  async collectScheduledCandle(
    security: Security,
    period: Period,
    collectAt?: Date,
  ): Promise<void> {
    const time = collectAt || this.timezoneService.getCurrentBeijingTime();
    const boundary = this.calculator.calculate(period, time);

    if (!boundary) {
      this.logger.debug(
        `Skipping scheduled collection for ${security.code} ${period} at ${time.toISOString()} (outside trading session)`,
      );
      return;
    }

    try {
      await this.collectorService.collectKForSource(
        security.code,
        period,
        boundary.startTime,
        boundary.endTime,
        this.source,
      );
      this.logger.log(
        `Scheduled collection completed for ${security.code} ${period} from ${boundary.startTime.toISOString()} to ${boundary.endTime.toISOString()}`,
      );
    } catch (error) {
      const err = error instanceof Error ? error : new Error(String(error));
      this.logger.error(
        `Failed scheduled collection for ${security.code} ${period}: ${err.message}`,
        err.stack,
      );
      throw err;
    }
  }

  /**
   * Batch scheduled collection for all active securities.
   */
  async collectForAllSecurities(
    period: Period,
    collectAt?: Date,
  ): Promise<void> {
    const activeSecurities = await this.securityRepository.find({
      where: { status: SecurityStatus.ACTIVE },
    });

    if (activeSecurities.length === 0) {
      this.logger.debug('No active securities found for collection');
      return;
    }

    this.logger.log(
      `Scheduled collection for ${period}: ${activeSecurities.length} securities`,
    );

    const results = await Promise.allSettled(
      activeSecurities.map((security) =>
        this.collectScheduledCandle(security, period, collectAt),
      ),
    );

    const succeeded = results.filter((r) => r.status === 'fulfilled').length;
    const failed = results.filter((r) => r.status === 'rejected').length;

    this.logger.log(
      `Scheduled collection completed for ${period}: ${succeeded} succeeded, ${failed} failed`,
    );
  }
}
