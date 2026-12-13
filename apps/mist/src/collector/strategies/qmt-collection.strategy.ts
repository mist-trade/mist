import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { DataSource, Security } from '@app/shared-data';
import { TimezoneService } from '@app/timezone';
import { CollectorService } from '../collector.service';
import { BasePollingCollectionStrategy } from './base-polling-collection.strategy';

@Injectable()
export class QmtCollectionStrategy extends BasePollingCollectionStrategy {
  readonly source = DataSource.QMT;

  constructor(
    @InjectRepository(Security)
    securityRepository: Repository<Security>,
    collectorService: CollectorService,
    timezoneService: TimezoneService,
  ) {
    super(securityRepository, collectorService, timezoneService);
  }

  async start(): Promise<void> {
    this.logger.log('Starting QMT collection strategy');
  }

  async stop(): Promise<void> {
    this.logger.log('Stopping QMT collection strategy');
  }
}
