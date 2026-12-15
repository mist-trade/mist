import { ConfigService } from '@nestjs/config';
import {
  TargetWeightDiffRebalancer,
  type PanelSlice,
  type PortfolioOptimizerInput,
} from '@app/portfolio-engine';
import { ExternalFactorPluginLoader } from '@app/strategy';
import { HealthController } from './health.controller';
import { HealthStateService } from './health-state.service';
import { RealtimePortfolioHostService } from '../realtime/portfolio/realtime-portfolio-host.service';
import {
  makeMinuteBarWithSecurityId,
  makeMockSecurityRepo,
  makePortfolioAssemblyDefinition,
  makeRegistrySnapshot,
} from '../realtime/portfolio/__fixtures__/portfolio-host-test-helpers';
import { SignalRuntimeMutex } from '../signal-runtime-mutex.service';

describe('HealthController (GET /health & GET /health/portfolio)', () => {
  const originalMode = process.env.REALTIME_STRATEGY_MODE;

  beforeEach(() => {
    ExternalFactorPluginLoader.setDisabled(true);
    process.env.REALTIME_STRATEGY_MODE = 'shadow';
  });

  afterEach(() => {
    ExternalFactorPluginLoader.resetConfiguration();
    if (originalMode === undefined) {
      delete process.env.REALTIME_STRATEGY_MODE;
    } else {
      process.env.REALTIME_STRATEGY_MODE = originalMode;
    }
  });

  it('returns safe standby portfolio diagnostic when portfolioHost is not injected (off mode)', () => {
    process.env.REALTIME_STRATEGY_MODE = 'off';
    const health = new HealthStateService();
    const controller = new HealthController(health);

    expect(controller.getPortfolioDiagnostics()).toEqual({
      mode: 'off',
      hydrated: false,
      executionMode: null,
      hasPendingNextBarBatch: false,
      incompleteSliceCount: 0,
      lastIncompleteSlice: null,
      pendingBatch: null,
    });
  });

  it('returns read-only pendingNextBarBatch tolerance-band preview on GET /health/portfolio without side effects', async () => {
    const code = '510300.SH';
    const assemblySpy = jest
      .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
      .mockImplementation((req) => {
        const LedgerCtor = req.primitives.PortfolioLedger as any;
        const BrokerCtor = req.primitives.MultiAssetBroker as any;
        const DiffRebalCtor = req.primitives
          .TargetWeightDiffRebalancer as typeof TargetWeightDiffRebalancer;

        return {
          engineOptions: {
            strategies: [
              {
                strategyId: 'leg_diag',
                schedule: {
                  strategyId: 'leg_diag',
                  decisionTicks: ['MARKET_CLOSE_1500'],
                  exitTicks: [],
                },
                universeCodes: [code],
                crossSectionalPlugin: {
                  id: 'plugin.test.diag',
                  evaluate: ({ slice }: { slice: PanelSlice }) => [
                    {
                      strategyId: 'leg_diag',
                      securityCode: code,
                      effectiveTime: slice.effectiveTime,
                      source: 'ALPHA',
                      mode: 'WEIGHT',
                      targetWeight: 0.4,
                      priorityScore: 100,
                      reason: 'diag_entry',
                    },
                  ],
                },
                optimizer: {
                  optimize: (input: PortfolioOptimizerInput) =>
                    input.alphaIntents.map((i) => ({
                      strategyId: input.strategyId,
                      securityCode: i.securityCode,
                      mode: 'WEIGHT' as const,
                      targetWeight: i.targetWeight ?? 0,
                      priorityScore: i.priorityScore ?? 100,
                      reason: i.reason,
                    })),
                },
                rebalancer: new DiffRebalCtor({
                  lotSize: 100,
                  feeEnabled: false,
                  slippageRatio: 0,
                  rebalanceToleranceWeight: 0.05,
                }),
              },
            ],
            ledger: new LedgerCtor({
              cashPoolMode: 'SHARED_POOL',
              initialCashLi: req.runtimeOptions?.initialCashLi as bigint,
              strategyIds: ['leg_diag'],
            }),
            broker: new BrokerCtor({
              executionMode: 'next_bar_open',
              slippageRatio: 0,
              lotSize: 100,
              feeEnabled: false,
            }),
            executionMode: 'next_bar_open',
          },
        };
      });

    try {
      const health = new HealthStateService();
      const host = new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'shadow',
          REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 100_000,
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        }),
        new SignalRuntimeMutex(),
        health,
        makeMockSecurityRepo([{ id: 401, code }]) as never,
      );
      await host.assembleFromRegistry(
        makeRegistrySnapshot([
          makePortfolioAssemblyDefinition({
            definitionId: 98,
            versionId: 1,
            assemblyId: 'synthetic.diag',
            universe: [{ id: 401, code }],
          }),
        ]),
      );

      const bar = makeMinuteBarWithSecurityId({
        securityId: 401,
        securityCode: code,
        shanghaiIso: '2026-12-15T15:00:00.000+08:00',
        open: 4.0,
        close: 4.0,
      });
      await host.onMinuteCandleTrigger({
        trigger: {
          securityId: 401,
          source: 'tdx',
          period: 1,
          timestamp: bar.timestamp,
          outcome: 'sealed',
        },
        sealedBar: bar,
      });

      const controller = new HealthController(health, host);
      const diag = controller.getPortfolioDiagnostics();
      expect(diag.hasPendingNextBarBatch).toBe(true);
      expect(diag.executionMode).toBe('next_bar_open');
      expect(diag.pendingBatch?.finalIntents).toHaveLength(1);
      expect(diag.pendingBatch?.intentPreviews).toEqual([
        {
          strategyId: 'leg_diag',
          securityCode: code,
          previewDirection: 'BUY',
          estimatedShares: 10_000,
          estimatedAmountLi: '40000000',
          estimatedAmountYuan: 40_000,
          referencePriceYuan: 4,
          skipReason: null,
        },
      ]);
      // Calling diagnostics again is 100% idempotent & read-only
      expect(controller.getPortfolioDiagnostics()).toEqual(diag);
    } finally {
      assemblySpy.mockRestore();
    }
  });
});
