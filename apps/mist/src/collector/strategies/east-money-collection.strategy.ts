import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DataSource, Security } from '@app/shared-data';
import { TimezoneService } from '@app/timezone';
import { CollectorService } from '../collector.service';
import { BasePollingCollectionStrategy } from './base-polling-collection.strategy';

@Injectable()
export class EastMoneyCollectionStrategy extends BasePollingCollectionStrategy {
  readonly source = DataSource.EAST_MONEY;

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
}
