import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  K,
  RealtimeSubscriptionAssignment,
  Security,
  SecuritySourceConfig,
} from '@app/shared-data';
import { TimezoneModule } from '@app/timezone';

import { HistoricalCollectorModule } from '../collector/historical-collector.module';
import { PreMarketInspectionController } from './pre-market-inspection.controller';
import { PreMarketInspectionService } from './pre-market-inspection.service';

@Module({
  imports: [
    TimezoneModule,
    HistoricalCollectorModule,
    TypeOrmModule.forFeature([
      K,
      Security,
      SecuritySourceConfig,
      RealtimeSubscriptionAssignment,
    ]),
  ],
  controllers: [PreMarketInspectionController],
  providers: [PreMarketInspectionService],
  exports: [PreMarketInspectionService],
})
export class InspectionModule {}
