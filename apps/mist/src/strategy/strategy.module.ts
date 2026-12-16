import { Module } from '@nestjs/common';
import { StrategyAlertEventController } from './controllers/strategy-alert-event.controller';
import { StrategyBacktestController } from './controllers/strategy-backtest.controller';
import { StrategySignalController } from './controllers/strategy-signal.controller';
import { StrategyController } from './controllers/strategy.controller';
import { StrategyFillReviewController } from './controllers/strategy-fill-review.controller';
import { FactorPluginController } from './controllers/factor-plugin.controller';
import { StrategyCoreModule } from './strategy-core.module';

@Module({
  imports: [StrategyCoreModule],
  controllers: [
    StrategyController,
    StrategyFillReviewController,
    FactorPluginController,
    StrategySignalController,
    StrategyAlertEventController,
    StrategyBacktestController,
  ],
  exports: [StrategyCoreModule],
})
export class StrategyModule {}
