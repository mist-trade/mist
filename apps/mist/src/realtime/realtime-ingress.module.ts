import { Global, Module, OnModuleInit } from '@nestjs/common';
import { getRepositoryToken, TypeOrmModule } from '@nestjs/typeorm';
import { TimezoneModule } from '@app/timezone';
import {
  RealtimeSubscriptionAssignment,
  SecuritySourceConfig,
} from '@app/shared-data';
import type { Repository } from 'typeorm';
import { RealtimeSnapshotIngressService } from './realtime-snapshot-ingress.service';
import { RealtimeSecurityAllowlistService } from './realtime-security-allowlist.service';
import { Clock } from './clock.service';
import { RealtimeRedisService } from './realtime-redis.service';
import { OpenCandleAggregator } from './candle/open-candle-aggregator';
import { CandleFinalizer } from './candle/candle-finalizer';
import { RealtimeMarketDataProductService } from './candle/realtime-market-data-product.service';
import { OpeningAuctionCaptureService } from './auction/opening-auction-capture.service';
import {
  isMockMode,
  resolveRealtimeStrategyMode,
  type RealtimeStrategyMode,
} from '@app/config';
import { RealtimeStrategyHandoffModule } from './strategy-trigger/realtime-strategy-handoff.module';
import { RealtimeStrategyStartupCompensationService } from './strategy-trigger/realtime-strategy-startup-compensation.service';
import { RealtimeStrategyHandoffObservabilityService } from './strategy-trigger/realtime-strategy-handoff-observability.service';
import { registerCandleMetrics } from './observability/candle-metrics';
import { registerStartupCompensationMetrics } from './observability/startup-compensation-metrics';

/**
 * Mock-mode in-memory SecuritySourceConfig repository. Mock mode keeps the
 * allowlist in env (mock-only) so this is never invoked; any unexpected query
 * fails fast rather than silently returning an empty result.
 *
 * Declared before the @Module decorator so the providers array can reference
 * it (decorators evaluate at module definition time).
 */
const mockSourceConfigRepository = {
  createQueryBuilder: () => {
    throw new Error(
      'mock mode: allowlist database resolution is unavailable; keep TDX/QMT_REALTIME_ALLOWLIST empty',
    );
  },
} as unknown as Repository<SecuritySourceConfig>;

const mockAssignmentRepository = {
  createQueryBuilder: () => {
    throw new Error(
      'mock mode: assignments repository is unavailable (coordinator not loaded)',
    );
  },
} as unknown as Repository<RealtimeSubscriptionAssignment>;

@Global()
@Module({
  imports: [
    TimezoneModule,
    ...realtimePersistenceModulesForMode(isMockMode()),
    ...realtimeStrategyHandoffModulesForMode(
      resolveRealtimeStrategyMode(process.env.REALTIME_STRATEGY_MODE),
    ),
  ],
  controllers: [],
  providers: [
    RealtimeSnapshotIngressService,
    RealtimeSecurityAllowlistService,
    OpeningAuctionCaptureService,
    Clock,
    RealtimeRedisService,
    OpenCandleAggregator,
    CandleFinalizer,
    RealtimeMarketDataProductService,
    RealtimeStrategyStartupCompensationService,
    RealtimeStrategyHandoffObservabilityService,
    ...(isMockMode()
      ? [
          {
            provide: getRepositoryToken(SecuritySourceConfig),
            useValue: mockSourceConfigRepository,
          },
          {
            provide: getRepositoryToken(RealtimeSubscriptionAssignment),
            useValue: mockAssignmentRepository,
          },
        ]
      : []),
  ],
  exports: [
    RealtimeSnapshotIngressService,
    RealtimeSecurityAllowlistService,
    OpeningAuctionCaptureService,
    Clock,
    RealtimeRedisService,
  ],
})
export class RealtimeIngressModule implements OnModuleInit {
  constructor(
    private readonly finalizer: CandleFinalizer,
    private readonly product: RealtimeMarketDataProductService,
    private readonly compensation: RealtimeStrategyStartupCompensationService,
  ) {}

  /**
   * Observability registration follows module lifecycle: gauges live with the
   * module that owns their data source. main.ts no longer resolves these
   * providers, so modules excluded by mock mode simply don't register (and the
   * bootstrap never crashes on missing providers).
   */
  onModuleInit() {
    registerCandleMetrics(this.finalizer, this.product);
    registerStartupCompensationMetrics(this.compensation);
  }
}

export function realtimeStrategyHandoffModulesForMode(
  mode: RealtimeStrategyMode,
) {
  return mode === 'off' ? [] : [RealtimeStrategyHandoffModule];
}

/**
 * Modules that require the realtime persistence repositories. Mock mode
 * (MIST_MOCK_MODE=true) swaps the TypeORM forFeature for in-memory stubs;
 * production keeps the real repositories.
 */
export function realtimePersistenceModulesForMode(isMock: boolean) {
  return isMock
    ? []
    : [
        TypeOrmModule.forFeature([
          SecuritySourceConfig,
          RealtimeSubscriptionAssignment,
        ]),
      ];
}
