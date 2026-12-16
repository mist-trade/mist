import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  Security,
  StrategyAlertEvent,
  StrategyDefinition,
  StrategySignal,
  StrategyVersion,
  VirtualFillEventEntity,
} from '@app/shared-data';
import { TimezoneModule } from '@app/timezone';
import { IndicatorModule } from '../indicator/indicator.module';
import { StrategyExecutionPlanService } from './rules/strategy-execution-plan.service';
import { StrategyAlertEventService } from './services/strategy-alert-event.service';
import { StrategyDefinitionService } from './services/strategy-definition.service';
import { StrategyFillReviewService } from './services/strategy-fill-review.service';
import { StrategySignalService } from './services/strategy-signal.service';
import { SignalRegistryRpcModule } from './runtime/signal-registry-rpc.module';

const strategyEntities = [
  StrategyDefinition,
  StrategyVersion,
  StrategySignal,
  StrategyAlertEvent,
  Security,
  VirtualFillEventEntity,
];

const strategyProviders = [
  StrategyExecutionPlanService,
  StrategyDefinitionService,
  StrategyFillReviewService,
  StrategySignalService,
  StrategyAlertEventService,
];

@Module({
  imports: [
    TypeOrmModule.forFeature(strategyEntities),
    IndicatorModule,
    TimezoneModule,
    SignalRegistryRpcModule,
  ],
  providers: strategyProviders,
  exports: strategyProviders,
})
export class StrategyCoreModule {}
