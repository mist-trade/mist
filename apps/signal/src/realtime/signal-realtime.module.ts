import { Module, type Provider } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  K,
  PortfolioStateCheckpointEntity,
  Security,
  VirtualFillEventEntity,
} from '@app/shared-data';
import {
  parseRedisConnectionUrl,
  STRATEGY_TRIGGER_BULLMQ_PREFIX,
  STRATEGY_TRIGGER_QUEUE_NAME,
} from '@app/contracts';
import {
  resolveRealtimeStrategyMode,
  type RealtimeStrategyMode,
} from '@app/config';
import { TimezoneModule } from '@app/timezone';
import { CandleFinalizedBullMqWorker } from './candle-finalized-bullmq.worker';
import { CandleFinalizedJobProcessor } from './candle-finalized-job.processor';
import { SignalRealtimeRedisService } from './signal-realtime-redis.service';
import { SignalStrategyMarketDataAdapter } from './signal-strategy-market-data.adapter';
import { SignalRegistryModule } from '../signal-registry.module';
import { SignalRealtimeStartupService } from './signal-realtime-startup.service';
import { LiveStrategyPersistenceService } from './live-strategy-persistence.service';
import { StrategyAlertDeliveryHandoffModule } from './notification/strategy-alert-delivery-handoff.module';
import { RuntimeObservabilityService } from '../observability/runtime-observability.service';
import {
  OPENING_AUCTION_PREVIEW_NOTIFIER,
  OpeningAuctionJobProcessor,
  OpeningAuctionPreviewNotifierService,
  PORTFOLIO_MODE_OFF,
  PortfolioHydrationService,
  RealtimePortfolioHostService,
  SIGNAL_CLOCK,
  SYSTEM_SIGNAL_CLOCK,
  type SignalClock,
} from './portfolio';

const DEFAULT_STRATEGY_JOB_TIMEOUT_MS = 30_000;
const ENV_KEY_REDIS_URL = 'MIST_REALTIME_REDIS_URL';
const ENV_KEY_JOB_TIMEOUT_MS = 'REALTIME_STRATEGY_JOB_TIMEOUT_MS';
const ENV_KEY_STRATEGY_MODE = 'REALTIME_STRATEGY_MODE';

/** 按 `REALTIME_STRATEGY_MODE` 条件注册组合运行时宿主与水合服务（`off` 模式零注册）。 */
export function signalPortfolioProvidersForMode(
  mode: RealtimeStrategyMode,
): Provider[] {
  if (mode === PORTFOLIO_MODE_OFF) {
    return [];
  }
  return [
    RealtimePortfolioHostService,
    PortfolioHydrationService,
    OpeningAuctionPreviewNotifierService,
    {
      provide: OPENING_AUCTION_PREVIEW_NOTIFIER,
      useExisting: OpeningAuctionPreviewNotifierService,
    },
    OpeningAuctionJobProcessor,
  ];
}

@Module({
  imports: [
    SignalRegistryModule,
    TimezoneModule,
    TypeOrmModule.forFeature([
      K,
      Security,
      VirtualFillEventEntity,
      PortfolioStateCheckpointEntity,
    ]),
    BullModule.forRootAsync({
      inject: [ConfigService],
      extraOptions: { manualRegistration: true },
      useFactory(config: ConfigService) {
        return {
          prefix: STRATEGY_TRIGGER_BULLMQ_PREFIX,
          connection: redisConnectionOptions(
            config.get<string>(ENV_KEY_REDIS_URL) ?? '',
          ),
        };
      },
    }),
    BullModule.registerQueue({ name: STRATEGY_TRIGGER_QUEUE_NAME }),
    StrategyAlertDeliveryHandoffModule,
  ],
  providers: [
    {
      provide: SIGNAL_CLOCK,
      useValue: SYSTEM_SIGNAL_CLOCK,
    },
    SignalRealtimeRedisService,
    SignalStrategyMarketDataAdapter,
    LiveStrategyPersistenceService,
    ...signalPortfolioProvidersForMode(
      resolveRealtimeStrategyMode(process.env.REALTIME_STRATEGY_MODE),
    ),
    {
      provide: CandleFinalizedJobProcessor,
      inject: [
        SignalStrategyMarketDataAdapter,
        RealtimePortfolioHostService,
        ConfigService,
        LiveStrategyPersistenceService,
        RuntimeObservabilityService,
        SIGNAL_CLOCK,
      ],
      useFactory(
        marketData: SignalStrategyMarketDataAdapter,
        portfolioHost: RealtimePortfolioHostService,
        config: ConfigService,
        persistence: LiveStrategyPersistenceService,
        runtimeObservability: RuntimeObservabilityService,
        clock: SignalClock,
      ) {
        return new CandleFinalizedJobProcessor(
          marketData,
          portfolioHost,
          () => clock.now(),
          config.get<number>(ENV_KEY_JOB_TIMEOUT_MS) ??
            DEFAULT_STRATEGY_JOB_TIMEOUT_MS,
          resolveRealtimeStrategyMode(
            config.get<string>(ENV_KEY_STRATEGY_MODE),
          ) as 'shadow' | 'on',
          persistence,
          runtimeObservability,
        );
      },
    },
    CandleFinalizedBullMqWorker,
    SignalRealtimeStartupService,
  ],
  exports: [
    ...signalPortfolioProvidersForMode(
      resolveRealtimeStrategyMode(process.env.REALTIME_STRATEGY_MODE),
    ),
  ],
})
export class SignalRealtimeModule {}

export function redisConnectionOptions(value: string): {
  host: string;
  port: number;
  username?: string;
  password?: string;
  db: number;
  maxRetriesPerRequest: null;
  tls?: Record<string, never>;
} {
  const parsed = parseRedisConnectionUrl(value);
  return {
    ...parsed,
    maxRetriesPerRequest: null,
  };
}
