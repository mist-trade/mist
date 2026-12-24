import { Logger, Module } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { BullModule } from '@nestjs/bullmq';
import { TypeOrmModule } from '@nestjs/typeorm';
import {
  parseRedisConnectionUrl,
  STRATEGY_ALERT_DELIVERY_BULLMQ_PREFIX,
  STRATEGY_ALERT_DELIVERY_QUEUE_NAME,
} from '@app/contracts';
import {
  Security,
  StrategyAlertDelivery,
  StrategyAlertEvent,
  StrategyDefinition,
  StrategySignal,
} from '@app/shared-data';
import { OoAlertModule } from '../oo-alert/oo-alert.module';
import { BarkChannelAdapter } from '../channels/bark.channel-adapter';
import {
  CHANNEL_ADAPTERS,
  type ChannelAdapter,
} from '../channels/channel-adapter.port';
import { FeishuChannelAdapter } from '../channels/feishu.channel-adapter';
import {
  DEFAULT_NOTIFICATION_HTTP_TRANSPORT,
  NOTIFICATION_HTTP_TRANSPORT,
} from '../channels/notification-http-transport';
import { QqChannelAdapter } from '../channels/qq.channel-adapter';
import { WeComChannelAdapter } from '../channels/wechat.channel-adapter';
import { AlertChannelDeliveryService } from './alert-channel-delivery.service';
import { AlertDeliveryQueueService } from './alert-delivery-queue.service';
import { AlertFanoutService } from './alert-fanout.service';
import { AlertReplayService } from './alert-replay.service';
import {
  NOTIFICATION_CLOCK,
  SYSTEM_NOTIFICATION_CLOCK,
} from './notification-clock';
import { NotificationDeliveryCounters } from './notification-delivery-counters';
import { NotificationMetricsBootstrap } from './notification-metrics-bootstrap';
import { PendingAlertDeliverySweepService } from './pending-alert-delivery-sweep.service';
import { StrategyAlertDeliveryWorker } from './strategy-alert-delivery.worker';

const notificationDeliveryLogger = new Logger('NotificationDeliveryModule');

/**
 * Only adapters listed in NOTIFICATION_CHANNELS AND reporting isEnabled() !== false
 * are registered. Prevents unconfigured/disabled channels (e.g. bark without BARK_*)
 * from creating delivery rows and emitting permanent_failure dead-letters.
 */
export function resolveEnabledChannelAdapters(
  adapters: readonly ChannelAdapter[],
  config: ConfigService,
  logger: Pick<Logger, 'warn'> = notificationDeliveryLogger,
): ChannelAdapter[] {
  const enabled = new Set(
    (config.get<string>('NOTIFICATION_CHANNELS') ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean),
  );
  return adapters.filter((adapter) => {
    if (!enabled.has(adapter.channel)) {
      return false;
    }
    if (adapter.isEnabled && !adapter.isEnabled()) {
      logger.warn(
        `Channel '${adapter.channel}' listed in NOTIFICATION_CHANNELS but disabled or missing credentials; skipping registration to avoid dead-letters`,
      );
      return false;
    }
    return true;
  });
}

@Module({
  imports: [
    TypeOrmModule.forFeature([
      StrategyAlertEvent,
      StrategySignal,
      Security,
      StrategyDefinition,
      StrategyAlertDelivery,
    ]),
    BullModule.forRootAsync({
      inject: [ConfigService],
      useFactory(config: ConfigService) {
        return {
          prefix: STRATEGY_ALERT_DELIVERY_BULLMQ_PREFIX,
          connection: {
            ...parseRedisConnectionUrl(
              config.get<string>('MIST_REALTIME_REDIS_URL') ?? '',
            ),
            maxRetriesPerRequest: null,
          },
        };
      },
    }),
    BullModule.registerQueue({ name: STRATEGY_ALERT_DELIVERY_QUEUE_NAME }),
    OoAlertModule,
  ],
  providers: [
    AlertDeliveryQueueService,
    AlertFanoutService,
    AlertChannelDeliveryService,
    AlertReplayService,
    StrategyAlertDeliveryWorker,
    NotificationDeliveryCounters,
    NotificationMetricsBootstrap,
    PendingAlertDeliverySweepService,
    {
      provide: NOTIFICATION_HTTP_TRANSPORT,
      useValue: DEFAULT_NOTIFICATION_HTTP_TRANSPORT,
    },
    {
      provide: NOTIFICATION_CLOCK,
      useValue: SYSTEM_NOTIFICATION_CLOCK,
    },
    QqChannelAdapter,
    WeComChannelAdapter,
    FeishuChannelAdapter,
    BarkChannelAdapter,
    {
      provide: CHANNEL_ADAPTERS,
      inject: [
        QqChannelAdapter,
        WeComChannelAdapter,
        FeishuChannelAdapter,
        BarkChannelAdapter,
        ConfigService,
      ],
      useFactory: (
        qq: QqChannelAdapter,
        wecom: WeComChannelAdapter,
        feishu: FeishuChannelAdapter,
        bark: BarkChannelAdapter,
        config: ConfigService,
      ) => resolveEnabledChannelAdapters([qq, wecom, feishu, bark], config),
    },
  ],
  exports: [AlertReplayService],
})
export class NotificationDeliveryModule {}
