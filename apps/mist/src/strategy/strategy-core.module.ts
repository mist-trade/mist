import { Module } from '@nestjs/common';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  BacktestRun,
  BacktestSignalResult,
  BacktestTradeResult,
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
import { BacktestRunCommandService } from './services/backtest-run-command.service';
import { BacktestRunQueryService } from './services/backtest-run-query.service';
import { StrategyDefinitionService } from './services/strategy-definition.service';
import { StrategyFillReviewService } from './services/strategy-fill-review.service';
import { StrategySignalService } from './services/strategy-signal.service';
import { SignalRegistryRpcModule } from './runtime/signal-registry-rpc.module';
import { BacktestRpcModule } from './runtime/backtest-rpc.module';
import { BacktestStartupCompensationService } from './runtime/backtest-startup-compensation.service';

const strategyEntities = [
  StrategyDefinition,
  StrategyVersion,
  StrategySignal,
  StrategyAlertEvent,
  BacktestRun,
  BacktestSignalResult,
  BacktestTradeResult,
  Security,
  VirtualFillEventEntity,
];

const strategyProviders = [
  StrategyExecutionPlanService,
  StrategyDefinitionService,
  StrategyFillReviewService,
  StrategySignalService,
  StrategyAlertEventService,
  BacktestRunCommandService,
  BacktestRunQueryService,
  BacktestStartupCompensationService,
];

@Module({
  imports: [
    TypeOrmModule.forFeature(strategyEntities),
    IndicatorModule,
    TimezoneModule,
    SignalRegistryRpcModule,
    BacktestRpcModule,
  ],
  providers: strategyProviders,
  exports: strategyProviders,
})
export class StrategyCoreModule {}
