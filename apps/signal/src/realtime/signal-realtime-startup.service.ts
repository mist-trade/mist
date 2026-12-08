import {
  Inject,
  Injectable,
  OnApplicationBootstrap,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { BullRegistrar } from '@nestjs/bullmq';
import { SignalRegistryService } from '../signal-registry.service';
import { CandleFinalizedJobProcessor } from './candle-finalized-job.processor';
import { HealthStateService } from '../health/health-state.service';
import { SignalRuntimeMutex } from '../signal-runtime-mutex.service';
import {
  PortfolioHydrationService,
  RealtimePortfolioHostService,
} from './portfolio';

@Injectable()
export class SignalRealtimeStartupService
  implements OnApplicationBootstrap, OnModuleDestroy
{
  private unsubscribe: (() => void) | null = null;

  constructor(
    private readonly registry: SignalRegistryService,
    private readonly registrar: BullRegistrar,
    private readonly processor: CandleFinalizedJobProcessor,
    private readonly healthState: HealthStateService,
    @Optional()
    @Inject(SignalRuntimeMutex)
    private readonly runtimeMutex?: SignalRuntimeMutex,
    @Optional()
    @Inject(PortfolioHydrationService)
    private readonly portfolioHydration?: PortfolioHydrationService,
    @Optional()
    @Inject(RealtimePortfolioHostService)
    private readonly portfolioHost?: RealtimePortfolioHostService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.registry.initialize();
    const prepareRuntime = async (): Promise<void> => {
      const snapshot = this.registry.capture();
      this.processor.reconcileRegistry(snapshot);
      if (this.portfolioHydration) {
        await this.portfolioHydration.hydrateOnStartup(snapshot);
      }
    };
    if (this.runtimeMutex) {
      await this.runtimeMutex.run(prepareRuntime);
    } else {
      await prepareRuntime();
    }
    this.unsubscribe = this.registry.subscribe((snapshot) => {
      this.processor.reconcileRegistry(snapshot);
      this.portfolioHost?.onRegistryUpdated(snapshot);
    });
    this.registrar.register();
    this.healthState.recordWorkerRunning(true);
  }

  onModuleDestroy(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
    this.healthState.recordWorkerRunning(false);
  }
}
