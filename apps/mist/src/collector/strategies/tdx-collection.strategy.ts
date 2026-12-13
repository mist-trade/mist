import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DataSource, Security } from '@app/shared-data';
import { TimezoneService } from '@app/timezone';
import { CollectorService } from '../collector.service';
import { BasePollingCollectionStrategy } from './base-polling-collection.strategy';

@Injectable()
export class TdxCollectionStrategy extends BasePollingCollectionStrategy {
  readonly source = DataSource.TDX;

  // Note: Both this class and CollectorService inject Security repository.
  // This is acceptable because TypeORM provides singleton repos within forFeature scope.

  constructor(
    @InjectRepository(Security)
    securityRepository: Repository<Security>,
    collectorService: CollectorService,
    timezoneService: TimezoneService,
  ) {
    super(securityRepository, collectorService, timezoneService);
  }

  /**
   * Start scheduled collection for all active securities.
   */
  async start(): Promise<void> {
    this.logger.log('Starting TDX collection strategy');
  }

  /**
   * Stop scheduled collection.
   */
  async stop(): Promise<void> {
    this.logger.log('Stopping TDX collection strategy');
  }
}
