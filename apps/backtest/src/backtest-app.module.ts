import { Inject, Module, type OnModuleDestroy } from '@nestjs/common';
import { ConfigModule, ConfigService } from '@nestjs/config';
import type { PanelDataPort } from '@app/market-data/panel';
import { TypeOrmModule } from '@nestjs/typeorm';
import { backtestEnvSchema } from '@app/config';
import {
  BacktestRun,
  BacktestSignalResult,
  BacktestTradeResult,
  K,
  Security,
  StrategyDefinition,
  StrategyVersion,
} from '@app/shared-data';
import { MIST_ENTITIES } from '@app/shared-data';
import { RpcTransportModule } from '@app/transport/rpc';
import { LoggerModule } from 'nestjs-pino';

import { AppController } from './app.controller';
import { BacktestCommandController } from './backtest-command.controller';
import { HealthController } from './health/health.controller';
import { HealthStateService } from './health/health-state.service';
import { BacktestMarketDataAdapter } from './backtest-market-data.adapter';
import {
  BACKTEST_PANEL_DATA_PORT,
  createBacktestPanelDataPort,
} from './backtest-panel-data.provider';
import { BacktestAdmissionService } from './backtest-admission.service';
import { BacktestRunExecutor } from './backtest-run.executor';
import { BacktestSuiteExecutor } from './suite/backtest-suite.executor';
import { BacktestStartupService } from './backtest-startup.service';

@Module({
  imports: [
    LoggerModule.forRoot({
      pinoHttp: {
        level: process.env.LOG_LEVEL ?? 'info',
        autoLogging: false, // 不自动打 HTTP 请求日志（避免噪音），保留业务日志
      },
    }),
    RpcTransportModule,
    ConfigModule.forRoot({
      isGlobal: true,
      validationSchema: backtestEnvSchema,
      validationOptions: { allowUnknown: true, abortEarly: false },
    }),
    TypeOrmModule.forRootAsync({
      inject: [ConfigService],
      useFactory(config: ConfigService) {
        return {
          type: 'mysql' as const,
          host: config.get<string>('mysql_server_host'),
          port: config.get<number>('mysql_server_port'),
          username: config.get<string>('mysql_server_username'),
          password: config.get<string>('mysql_server_password'),
          database: config.get<string>('mysql_server_database'),
          timezone: '+08:00',
          dateStrings: ['DATE'],
          synchronize: false,
          logging: config.get<string>('NODE_ENV') !== 'production',
          entities: [...MIST_ENTITIES],
          poolSize: 10,
          connectorPackage: 'mysql2' as const,
        };
      },
    }),
    TypeOrmModule.forFeature([
      K,
      Security,
      StrategyVersion,
      StrategyDefinition,
      BacktestRun,
      BacktestSignalResult,
      BacktestTradeResult,
    ]),
  ],
  controllers: [AppController, HealthController, BacktestCommandController],
  providers: [
    HealthStateService,
    BacktestMarketDataAdapter,
    {
      provide: BACKTEST_PANEL_DATA_PORT,
      inject: [ConfigService],
      useFactory: (config: ConfigService): PanelDataPort =>
        createBacktestPanelDataPort(config),
    },
    BacktestRunExecutor,
    BacktestSuiteExecutor,
    BacktestAdmissionService,
    BacktestStartupService,
  ],
})
export class BacktestAppModule implements OnModuleDestroy {
  constructor(
    @Inject(BACKTEST_PANEL_DATA_PORT) private readonly panelPort: PanelDataPort,
  ) {}

  async onModuleDestroy(): Promise<void> {
    await this.panelPort.close?.();
  }
}
