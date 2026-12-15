import { Controller, Get, Inject, Optional } from '@nestjs/common';
import { HealthStateService } from './health-state.service';
import type { SignalHealthVo } from './health.vo';
import { RealtimePortfolioHostService } from '../realtime/portfolio/realtime-portfolio-host.service';
import type { SignalPortfolioDiagnosticVo } from '../realtime/portfolio/realtime-portfolio-host.types';

@Controller()
export class HealthController {
  constructor(
    private readonly healthState: HealthStateService,
    @Optional()
    @Inject(RealtimePortfolioHostService)
    private readonly portfolioHost?: RealtimePortfolioHostService,
  ) {}

  @Get('health')
  getHealth(): SignalHealthVo {
    return this.healthState.snapshot();
  }

  /**
   * G-05 挂单黑盒只读诊断端点：直接返回当前挂起的 `pendingNextBarBatch`
   * 结构化明细与过完真实再平衡容忍带后的预演方向/估算股数/金额/跳过原因。
   */
  @Get('health/portfolio')
  getPortfolioDiagnostics(): SignalPortfolioDiagnosticVo {
    if (this.portfolioHost) {
      return this.portfolioHost.getPortfolioDiagnostics();
    }
    return {
      mode: this.healthState.snapshot().realtimeMode,
      hydrated: false,
      executionMode: null,
      hasPendingNextBarBatch: false,
      incompleteSliceCount: 0,
      lastIncompleteSlice: null,
      pendingBatch: null,
    };
  }
}
