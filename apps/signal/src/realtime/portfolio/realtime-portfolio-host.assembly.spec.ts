import { ConfigService } from '@nestjs/config';
import {
  decodePortfolioAlertPayloadV1,
  PORTFOLIO_SIGNAL_TYPE_BUY_FILL,
  PORTFOLIO_SIGNAL_TYPE_BUY_INTENT,
  PORTFOLIO_SIGNAL_TYPE_RISK_EXIT,
  PORTFOLIO_SIGNAL_TYPE_SELL_FILL,
} from '@app/contracts';
import type { StrategyBar } from '@app/market-data';
import {
  CrossSectionalWeightOptimizer,
  InMemoryExitStateStore,
  InMemoryRiskLockoutRegistry,
  MultiAssetBroker,
  PassThroughEventOptimizer,
  PortfolioLedger,
  PriorityCappedAllocator,
  PriorityStrategyBudgetArbiter,
  TargetWeightDiffRebalancer,
  type PanelSlice,
  type PortfolioOptimizerInput,
  type PositionExitEvaluationInput,
  type StrategyBudgetArbiter,
  type StrategyBudgetDirective,
} from '@app/portfolio-engine';
import { DataSource } from '@app/shared-data';
import { ExternalFactorPluginLoader } from '@app/strategy';
import { HealthStateService } from '../../health/health-state.service';
import type { SignalRegistryDefinition } from '../../signal-registry.types';
import { SignalRuntimeMutex } from '../../signal-runtime-mutex.service';
import { LiveStrategyPersistenceService } from '../live-strategy-persistence.service';
import { RealtimePortfolioHostService } from './realtime-portfolio-host.service';
import {
  createInMemorySignalDb,
  makeMinuteBarWithSecurityId,
  makeMockSecurityRepo,
  makePortfolioAssemblyDefinition,
  makeRegistrySnapshot,
  makeRuleDefinition,
} from './__fixtures__/portfolio-host-test-helpers';

describe('Generic external portfolio assembly (S3-04A / S3-06 / S3-08 G-03)', () => {
  beforeEach(() => {
    ExternalFactorPluginLoader.setDisabled(true);
  });

  afterEach(() => {
    ExternalFactorPluginLoader.resetConfiguration();
  });

  it('assembles multi-leg portfolio (timeSeries + prewarmed crossSectional + custom arbiter + strategy rebalancer), hydrates prewarm, and emits live candidates', async () => {
    const codeA = '510300.SH';
    const codeB = '511010.SH';
    const ctxCode = '000001.SH';

    const prewarmedSlices: number[] = [];
    const exitPrewarmedEvents: string[] = [];
    let capturedRequestPrimitives: readonly string[] = [];
    let capturedInitialCashLi: bigint | undefined;
    let capturedT0Codes: readonly string[] = [];

    const assemblySpy = jest
      .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
      .mockImplementation((req) => {
        capturedRequestPrimitives = Object.keys(req.primitives).sort();
        capturedInitialCashLi = req.runtimeOptions?.initialCashLi as
          | bigint
          | undefined;
        capturedT0Codes = (req.runtimeOptions?.t0SecurityCodes ??
          []) as readonly string[];

        const LedgerCtor = req.primitives
          .PortfolioLedger as typeof PortfolioLedger;
        const BrokerCtor = req.primitives
          .MultiAssetBroker as typeof MultiAssetBroker;
        const LockoutCtor = req.primitives
          .InMemoryRiskLockoutRegistry as typeof InMemoryRiskLockoutRegistry;
        const ExitStoreCtor = req.primitives
          .InMemoryExitStateStore as typeof InMemoryExitStateStore;
        const EventOptCtor = req.primitives
          .PassThroughEventOptimizer as typeof PassThroughEventOptimizer;
        const CsOptCtor = req.primitives
          .CrossSectionalWeightOptimizer as typeof CrossSectionalWeightOptimizer;
        const DiffRebalCtor = req.primitives
          .TargetWeightDiffRebalancer as typeof TargetWeightDiffRebalancer;
        const AllocatorCtor = req.primitives
          .PriorityCappedAllocator as typeof PriorityCappedAllocator;

        const ledger = new LedgerCtor({
          cashPoolMode: 'SHARED_POOL',
          initialCashLi: capturedInitialCashLi!,
          strategyIds: ['leg_ts', 'leg_cs'],
          t0SecurityCodes: [codeB, ...capturedT0Codes],
        });
        const broker = new BrokerCtor({
          executionMode: 'next_bar_open',
          slippageRatio: 0,
          lotSize: 100,
          feeEnabled: false,
        });
        const customArbiter: StrategyBudgetArbiter = {
          preemptionMode: 'FREEZE_NEW_ONLY',
          arbitrate(input) {
            const out = new Map<string, StrategyBudgetDirective>();
            for (const strategyId of input.alphaIntentsByStrategy.keys()) {
              out.set(strategyId, {
                strategyId,
                maxBudgetRatio: strategyId === 'leg_ts' ? 0.5 : 0.4,
                allowNewEntries: true,
                forceLiquidateNonLocked: false,
                preemptionMode: 'FREEZE_NEW_ONLY',
                reason: 'synthetic_custom_arbiter',
              });
            }
            return out;
          },
        };

        const legTsExitPlugin = {
          id: 'plugin.test.leg_ts.exit',
          onPrewarmBar(
            strategyId: string,
            securityCode: string,
            _bar: unknown,
            period: number,
          ) {
            exitPrewarmedEvents.push(`${strategyId}:${securityCode}:${period}`);
          },
          evaluateExit({
            slice,
            position,
          }: {
            slice: {
              effectiveTime: Date;
              barsBySecurity: ReadonlyMap<string, StrategyBar>;
            };
            position: {
              strategyId: string;
              securityCode: string;
              lifecycleState: string;
              logicalShares: number;
            };
          }) {
            if (
              position.lifecycleState !== 'OPENED' ||
              position.logicalShares <= 0
            ) {
              return {};
            }
            const bar = slice.barsBySecurity.get(position.securityCode);
            if (!bar || bar.close >= 3.8) {
              return {};
            }
            return {
              overrideIntent: Object.freeze({
                strategyId: position.strategyId,
                securityCode: position.securityCode,
                effectiveTime: new Date(slice.effectiveTime.getTime()),
                source: 'RISK_EXIT' as const,
                mode: 'EVENT' as const,
                targetWeight: 0,
                priorityScore: 1_000_000,
                urgentRiskCut: true,
                originPluginId: 'plugin.test.leg_ts.exit',
                reason: 'HARD_STOP_5M',
              }),
            };
          },
        };

        return {
          engineOptions: {
            strategies: [
              {
                strategyId: 'leg_ts',
                schedule: {
                  strategyId: 'leg_ts',
                  decisionTicks: ['MARKET_CLOSE_1500'],
                  exitTicks: ['BAR_CLOSE_5M', 'MARKET_CLOSE_1500'],
                },
                universeCodes: [codeA],
                timeSeriesPlugins: [
                  {
                    plugin: {
                      id: 'plugin.test.leg_ts.alpha',
                      name: 'Synthetic TS Alpha',
                      category: 'TECHNICAL',
                      version: '1.0.0',
                      description: 'Buy on close >= 4.0',
                      evaluate: async () => ({
                        action: 'BUY',
                        reason: 'ts_breakout',
                      }),
                    },
                  },
                ],
                optimizer: new EventOptCtor(),
                rebalancer: new AllocatorCtor({
                  lotSize: 100,
                  feeEnabled: false,
                  slippageRatio: 0,
                }),
                exitPlugins: [legTsExitPlugin],
              },
              {
                strategyId: 'leg_cs',
                schedule: {
                  strategyId: 'leg_cs',
                  decisionTicks: ['MARKET_CLOSE_1500'],
                  exitTicks: ['MARKET_CLOSE_1500'],
                },
                universeCodes: [codeB],
                crossSectionalPlugin: {
                  id: 'plugin.test.leg_cs.alpha',
                  prewarmSlice: (slice: PanelSlice) => {
                    prewarmedSlices.push(slice.effectiveTime.getTime());
                  },
                  evaluate: ({ slice }: { slice: PanelSlice }) => {
                    const barB = slice.barsBySecurity.get(codeB);
                    if (!barB || prewarmedSlices.length === 0) {
                      return [];
                    }
                    const targetWeight = barB.close < 100 ? 0 : 0.3;
                    return [
                      {
                        strategyId: 'leg_cs',
                        securityCode: codeB,
                        effectiveTime: slice.effectiveTime,
                        source: 'ALPHA',
                        mode: 'WEIGHT',
                        targetWeight,
                        priorityScore: 80,
                        reason:
                          targetWeight > 0 ? 'cs_rotate_in' : 'cs_rotate_out',
                      },
                    ];
                  },
                },
                optimizer: new CsOptCtor({ topK: 1 }),
                rebalancer: new DiffRebalCtor({
                  lotSize: 100,
                  feeEnabled: false,
                  slippageRatio: 0,
                }),
              },
            ],
            ledger,
            broker,
            arbiter: customArbiter,
            lockoutRegistry: new LockoutCtor(),
            exitStateStore: new ExitStoreCtor(),
            executionMode: 'next_bar_open',
          },
          t0SecurityCodes: [codeB],
          externalContextTargets: [
            { securityCode: ctxCode, period: 1440, windowBudget: 240 },
          ],
          tradableWindowBudgets: { 1440: 180, 5: 130 },
          exitPrewarmBindings: [
            {
              strategyId: 'leg_ts',
              universeCodes: [codeA],
              plugin: legTsExitPlugin,
            },
          ],
        };
      });

    try {
      const config = new ConfigService({
        REALTIME_STRATEGY_MODE: 'on',
        REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 200_000,
        REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        REALTIME_PORTFOLIO_T0_SECURITY_CODES: '518880.SH',
      });
      const host = new RealtimePortfolioHostService(
        config,
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([
          { id: 201, code: codeA },
          { id: 202, code: codeB },
          { id: 203, code: ctxCode },
        ]) as never,
        undefined,
        undefined,
        { now: () => new Date('2026-09-03T15:02:00.000+08:00') },
      );

      const def = makePortfolioAssemblyDefinition({
        definitionId: 91,
        versionId: 3,
        assemblyId: 'synthetic.multi_leg.v1',
        options: { versionTag: 'test' },
        universe: [
          { id: 201, code: codeA },
          { id: 202, code: codeB },
        ],
      });

      const runtime = await host.assembleFromRegistry(
        makeRegistrySnapshot([def]),
      );
      expect(runtime).not.toBeNull();
      expect(assemblySpy).toHaveBeenCalledTimes(1);
      expect(capturedRequestPrimitives).toEqual([
        'CrossSectionalWeightOptimizer',
        'InMemoryExitStateStore',
        'InMemoryRiskLockoutRegistry',
        'MultiAssetBroker',
        'PassThroughEventOptimizer',
        'PortfolioLedger',
        'PriorityCappedAllocator',
        'TargetWeightDiffRebalancer',
      ]);
      expect(capturedInitialCashLi).toBe(200_000_000n);
      expect(capturedT0Codes).toEqual(['518880.SH']);

      const streamSpecs = host.getHydrationStreamSpecs();
      expect(
        streamSpecs.find((s) => s.securityCode === codeA && s.period === 1440)
          ?.windowBudget,
      ).toBe(180);
      expect(
        streamSpecs.find((s) => s.securityCode === codeA && s.period === 5)
          ?.windowBudget,
      ).toBe(130);
      expect(
        streamSpecs.find((s) => s.securityCode === ctxCode && s.period === 1440)
          ?.windowBudget,
      ).toBe(240);

      const makeDailyEv = (
        code: string,
        day: string,
        open: number,
        close: number,
      ) => {
        const ts = new Date(`${day}T00:00:00.000+08:00`);
        const eff = new Date(`${day}T15:01:00.000+08:00`).getTime();
        return {
          securityCode: code,
          period: 1440,
          barTimestampMs: ts.getTime(),
          effectiveMs: eff,
          bar: {
            securityCode: code,
            source: 'tdx' as const,
            period: 1440,
            timestamp: ts,
            open,
            high: Math.max(open, close),
            low: Math.min(open, close),
            close,
            volume: '10000',
            amount: String(Math.round(close * 10_000)),
            type: 'complete' as const,
          },
        };
      };

      const d1A = makeDailyEv(codeA, '2026-09-01', 4.0, 4.0);
      const d1B = makeDailyEv(codeB, '2026-09-01', 100.0, 100.5);
      const d1Ctx = makeDailyEv(ctxCode, '2026-09-01', 3000, 3010);

      const d2A = makeDailyEv(codeA, '2026-09-02', 4.05, 4.1);
      const d2B = makeDailyEv(codeB, '2026-09-02', 100.5, 101.0);
      const d2Ctx = makeDailyEv(ctxCode, '2026-09-02', 3010, 3020);

      const hydrateSummary = await host.hydrateRuntime({
        activeFromEffectiveMs: d2A.effectiveMs,
        historicalEvents: [d1Ctx, d1A, d1B, d2Ctx, d2A, d2B],
      });

      expect(prewarmedSlices).toEqual([d1A.effectiveMs]);
      expect(exitPrewarmedEvents).toEqual([`leg_ts:${codeA}:1440`]);
      expect(hydrateSummary?.stepCount).toBe(1);
      expect(hydrateSummary?.fillCount).toBe(0);
      expect(hydrateSummary?.hasPendingNextBarBatch).toBe(true);

      const d3MinCtx = makeMinuteBarWithSecurityId({
        securityId: 203,
        securityCode: ctxCode,
        shanghaiIso: '2026-09-03T15:00:00.000+08:00',
        open: 3020,
        close: 3000,
      });
      const d3MinA = makeMinuteBarWithSecurityId({
        securityId: 201,
        securityCode: codeA,
        shanghaiIso: '2026-09-03T15:00:00.000+08:00',
        open: 4.1,
        close: 3.7,
      });
      const d3MinB = makeMinuteBarWithSecurityId({
        securityId: 202,
        securityCode: codeB,
        shanghaiIso: '2026-09-03T15:00:00.000+08:00',
        open: 101.0,
        close: 99.0,
      });

      await host.onMinuteCandleTrigger({
        trigger: {
          securityId: 203,
          source: 'tdx',
          period: 1,
          timestamp: d3MinCtx.timestamp,
          outcome: 'sealed',
        },
        sealedBar: d3MinCtx,
      });
      const outA = await host.onMinuteCandleTrigger({
        trigger: {
          securityId: 201,
          source: 'tdx',
          period: 1,
          timestamp: d3MinA.timestamp,
          outcome: 'sealed',
        },
        sealedBar: d3MinA,
      });
      const outB = await host.onMinuteCandleTrigger({
        trigger: {
          securityId: 202,
          source: 'tdx',
          period: 1,
          timestamp: d3MinB.timestamp,
          outcome: 'sealed',
        },
        sealedBar: d3MinB,
      });

      const liveFills = [...(outA?.fills ?? []), ...(outB?.fills ?? [])];
      const liveCandidates = [
        ...(outA?.candidates ?? []),
        ...(outB?.candidates ?? []),
      ];

      expect(liveFills.filter((f) => f.side === 'BUY')).toHaveLength(2);
      expect(host.getAllFills().filter((f) => f.side === 'BUY')).toHaveLength(
        2,
      );

      const buyFillCandidates = liveCandidates.filter(
        (c) => c.signalType === PORTFOLIO_SIGNAL_TYPE_BUY_FILL,
      );
      expect(buyFillCandidates).toHaveLength(2);
      expect(
        buyFillCandidates.every(
          (c) => c.definitionId === 91 && c.versionId === 3,
        ),
      ).toBe(true);

      const riskExitCandidate = liveCandidates.find(
        (c) => c.signalType === PORTFOLIO_SIGNAL_TYPE_RISK_EXIT,
      );
      expect(riskExitCandidate).toBeDefined();
      expect(riskExitCandidate?.triggerPrice).toBeCloseTo(3.7, 4);
      const riskAlert = decodePortfolioAlertPayloadV1(
        riskExitCandidate?.contextSnapshot.portfolioAlert,
      );
      expect(riskAlert?.riskExit?.exitKind).toBe('HARD_STOP_5M');

      const sellIntentCandidate = liveCandidates.find(
        (c) => c.securityId === 202 && c.signalType === 'PORTFOLIO_SELL_INTENT',
      );
      expect(sellIntentCandidate).toBeDefined();
      expect(sellIntentCandidate?.triggerPrice).toBeGreaterThan(0);
      expect(sellIntentCandidate?.triggerPrice).toBeCloseTo(101.0, 4);
    } finally {
      assemblySpy.mockRestore();
    }
  });

  it('fails fast when external portfolio assembly cannot be resolved or conflicts with other active definitions', async () => {
    const config = new ConfigService({
      REALTIME_STRATEGY_MODE: 'on',
      REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 100_000,
      REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
    });
    const host = new RealtimePortfolioHostService(
      config,
      new SignalRuntimeMutex(),
      new HealthStateService(),
      makeMockSecurityRepo([{ id: 301, code: '510300.SH' }]) as never,
    );

    const assemblyDef = makePortfolioAssemblyDefinition({
      definitionId: 92,
      versionId: 1,
      assemblyId: 'synthetic.missing.v1',
      universe: [{ id: 301, code: '510300.SH' }],
    });

    const nullSpy = jest
      .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
      .mockReturnValue(null);
    try {
      await expect(
        host.assembleFromRegistry(makeRegistrySnapshot([assemblyDef])),
      ).rejects.toThrow(/synthetic\.missing\.v1/);
    } finally {
      nullSpy.mockRestore();
    }

    const regularDef = makeRuleDefinition({
      definitionId: 93,
      versionId: 1,
      universe: [{ id: 301, code: '510300.SH' }],
      periods: [1440],
      closeGt: 10,
    });
    await expect(
      host.assembleFromRegistry(
        makeRegistrySnapshot([assemblyDef, regularDef]),
      ),
    ).rejects.toThrow(/single exclusive enabled strategy definition/);
  });

  it('fails fast on startup when multi-source portfolioAssembly omits sourcesBySecurity for any universe or external security', async () => {
    const codeA = '000001.SH';
    const codeB = '518880.SH';
    const assemblySpy = jest
      .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
      .mockImplementation((req) => {
        const LedgerCtor = req.primitives
          .PortfolioLedger as typeof PortfolioLedger;
        const BrokerCtor = req.primitives
          .MultiAssetBroker as typeof MultiAssetBroker;
        const AllocCtor = req.primitives
          .PriorityCappedAllocator as typeof PriorityCappedAllocator;
        return {
          engineOptions: {
            strategies: [
              {
                strategyId: 's1',
                schedule: {
                  strategyId: 's1',
                  decisionTicks: ['MARKET_CLOSE_1500'],
                  exitTicks: [],
                },
                universeCodes: [codeA, codeB],
                optimizer: new PassThroughEventOptimizer(),
                rebalancer: new AllocCtor({ lotSize: 100, feeEnabled: false }),
              },
            ],
            ledger: new LedgerCtor({
              cashPoolMode: 'SHARED_POOL',
              initialCashLi: 1_000_000_000n,
              strategyIds: ['s1'],
            }),
            broker: new BrokerCtor({
              executionMode: 'next_bar_open',
              feeEnabled: false,
            }),
          },
        };
      });

    try {
      const host = new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'on',
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        }),
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([
          { id: 401, code: codeA },
          { id: 402, code: codeB },
        ]) as never,
      );
      const def = makePortfolioAssemblyDefinition({
        definitionId: 96,
        versionId: 1,
        assemblyId: 'synthetic.multisource',
        sources: [DataSource.QMT, DataSource.TDX],
        universe: [
          { id: 401, code: codeA },
          { id: 402, code: codeB },
        ],
        options: {
          sourcesBySecurity: {
            [codeA]: ['qmt'],
            // codeB intentionally omitted
          },
        },
      });

      await expect(
        host.assembleFromRegistry(makeRegistrySnapshot([def])),
      ).rejects.toThrow(
        /requires explicit options\.sourcesBySecurity.*518880\.SH/,
      );
    } finally {
      assemblySpy.mockRestore();
    }
  });

  it('G-03: records explicit warning log and diagnostic state when a step commits with missing universe bars via flushUpTo', async () => {
    const codeA = '510300.SH';
    const codeB = '518880.SH';
    const assemblySpy = jest
      .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
      .mockImplementation((req) => {
        const LedgerCtor = req.primitives
          .PortfolioLedger as typeof PortfolioLedger;
        const BrokerCtor = req.primitives
          .MultiAssetBroker as typeof MultiAssetBroker;
        const AllocCtor = req.primitives
          .PriorityCappedAllocator as typeof PriorityCappedAllocator;
        return {
          engineOptions: {
            strategies: [
              {
                strategyId: 's-g03',
                schedule: {
                  strategyId: 's-g03',
                  decisionTicks: ['MARKET_CLOSE_1500'],
                  exitTicks: ['MARKET_CLOSE_1500'],
                },
                universeCodes: [codeA, codeB],
                optimizer: new PassThroughEventOptimizer(),
                rebalancer: new AllocCtor({ lotSize: 100, feeEnabled: false }),
              },
            ],
            ledger: new LedgerCtor({
              cashPoolMode: 'SHARED_POOL',
              initialCashLi: 1_000_000_000n,
              strategyIds: ['s-g03'],
            }),
            broker: new BrokerCtor({
              executionMode: 'next_bar_open',
              feeEnabled: false,
            }),
          },
        };
      });

    try {
      const health = new HealthStateService();
      const host = new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'shadow',
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        }),
        new SignalRuntimeMutex(),
        health,
        makeMockSecurityRepo([
          { id: 401, code: codeA },
          { id: 402, code: codeB },
        ]) as never,
      );
      const warnSpy = jest
        .spyOn(
          (host as unknown as { logger: { warn: jest.Mock } }).logger,
          'warn',
        )
        .mockImplementation(() => undefined);

      await host.assembleFromRegistry(
        makeRegistrySnapshot([
          makePortfolioAssemblyDefinition({
            definitionId: 97,
            versionId: 1,
            assemblyId: 'synthetic.g03',
            universe: [
              { id: 401, code: codeA },
              { id: 402, code: codeB },
            ],
          }),
        ]),
      );

      // Push only codeA at 15:00; codeB never arrives -> flushUpTo forces step with missing codeB
      const barA = makeMinuteBarWithSecurityId({
        securityId: 401,
        securityCode: codeA,
        shanghaiIso: '2026-12-15T15:00:00.000+08:00',
        open: 4.1,
        close: 4.12,
      });
      await host.onMinuteCandleTrigger({
        trigger: {
          securityId: 401,
          source: 'tdx',
          period: 1,
          timestamp: barA.timestamp,
          outcome: 'sealed',
        },
        sealedBar: barA,
      });

      const flushMs = new Date('2026-12-15T15:01:00.000+08:00').getTime();
      await host.flushUpTo(flushMs);

      expect(warnSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'portfolio_slice_incomplete_bars',
          missingCodes: [codeB],
          arrivedCodes: [codeA],
          incompleteSliceCount: 1,
        }),
        expect.stringContaining(codeB),
      );
      expect(health.snapshot().portfolio).toMatchObject({
        incompleteSliceCount: 1,
        lastIncompleteSlice: {
          tickKind: 'MARKET_CLOSE_1500',
          arrivedCodes: [codeA],
          missingCodes: [codeB],
        },
      });
      expect(host.getPortfolioDiagnostics()).toMatchObject({
        incompleteSliceCount: 1,
        lastIncompleteSlice: {
          missingCodes: [codeB],
        },
      });
    } finally {
      assemblySpy.mockRestore();
    }
  });

  it('filters zero-order WEIGHT intents, classifies positive-weight trims as SELL_INTENT, and resolves bar-close triggerPrice on empty-position entry', async () => {
    const code = '510300.SH';
    const targetWeightsByDay: Record<string, number> = {
      '2026-09-01': 0,
      '2026-09-02': 0.4,
      '2026-09-03': 0.41,
      '2026-09-04': 0.2,
    };

    const assemblySpy = jest
      .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
      .mockImplementation((req) => {
        const LedgerCtor = req.primitives
          .PortfolioLedger as typeof PortfolioLedger;
        const BrokerCtor = req.primitives
          .MultiAssetBroker as typeof MultiAssetBroker;
        const DiffRebalCtor = req.primitives
          .TargetWeightDiffRebalancer as typeof TargetWeightDiffRebalancer;

        return {
          engineOptions: {
            strategies: [
              {
                strategyId: 'leg_weight',
                schedule: {
                  strategyId: 'leg_weight',
                  decisionTicks: ['MARKET_CLOSE_1500'],
                  exitTicks: ['MARKET_CLOSE_1500'],
                },
                universeCodes: [code],
                crossSectionalPlugin: {
                  id: 'plugin.test.weight_only',
                  evaluate: ({ slice }: { slice: PanelSlice }) => {
                    const day = slice.effectiveTime.toISOString().slice(0, 10);
                    const weight = targetWeightsByDay[day];
                    if (weight === undefined) return [];
                    return [
                      {
                        strategyId: 'leg_weight',
                        securityCode: code,
                        effectiveTime: slice.effectiveTime,
                        source: 'ALPHA',
                        mode: 'WEIGHT',
                        targetWeight: weight,
                        priorityScore: 100,
                        reason: `weight_${weight}`,
                      },
                    ];
                  },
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
              strategyIds: ['leg_weight'],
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
      const config = new ConfigService({
        REALTIME_STRATEGY_MODE: 'on',
        REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 100_000,
        REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
      });
      const host = new RealtimePortfolioHostService(
        config,
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([{ id: 401, code }]) as never,
      );

      await host.assembleFromRegistry(
        makeRegistrySnapshot([
          makePortfolioAssemblyDefinition({
            definitionId: 94,
            versionId: 1,
            assemblyId: 'synthetic.weight_filter.v1',
            universe: [{ id: 401, code }],
          }),
        ]),
      );

      const pushCloseDay = async (day: string, open: number, close: number) => {
        const bar = makeMinuteBarWithSecurityId({
          securityId: 401,
          securityCode: code,
          shanghaiIso: `${day}T15:00:00.000+08:00`,
          open,
          close,
        });
        return host.onMinuteCandleTrigger({
          trigger: {
            securityId: 401,
            source: 'tdx',
            period: 1,
            timestamp: bar.timestamp,
            outcome: 'sealed',
          },
          sealedBar: bar,
        });
      };

      const d1 = await pushCloseDay('2026-09-01', 10.0, 10.0);
      expect(d1?.candidates).toHaveLength(0);

      const d2 = await pushCloseDay('2026-09-02', 10.0, 10.0);
      expect(d2?.candidates).toHaveLength(1);
      expect(d2?.candidates[0]?.signalType).toBe(
        PORTFOLIO_SIGNAL_TYPE_BUY_INTENT,
      );
      expect(d2?.candidates[0]?.triggerPrice).toBeCloseTo(10.0, 4);

      const d3 = await pushCloseDay('2026-09-03', 10.0, 10.0);
      expect(d3?.candidates.map((c) => c.signalType)).toEqual([
        PORTFOLIO_SIGNAL_TYPE_BUY_FILL,
      ]);

      const d4 = await pushCloseDay('2026-09-04', 10.0, 10.0);
      expect(d4?.candidates.map((c) => c.signalType)).toEqual([
        'PORTFOLIO_SELL_INTENT',
      ]);
    } finally {
      assemblySpy.mockRestore();
    }
  });

  it('registers all tradable codes on BAR_CLOSE_5M for portfolioAssembly with non-daily tradableWindowBudgets so 09:35 preemption sells defense ETF before buying offense ETF', async () => {
    const offenseCode = '510300.SH';
    const defenseCode = '511260.SH';
    const defenseEvaluatedTicks: string[] = [];

    const assemblySpy = jest
      .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
      .mockImplementation((req) => {
        const LedgerCtor = req.primitives
          .PortfolioLedger as typeof PortfolioLedger;
        const BrokerCtor = req.primitives
          .MultiAssetBroker as typeof MultiAssetBroker;
        const DiffRebalCtor = req.primitives
          .TargetWeightDiffRebalancer as typeof TargetWeightDiffRebalancer;
        const CappedAllocCtor = req.primitives
          .PriorityCappedAllocator as typeof PriorityCappedAllocator;

        const feeConfig = {
          commissionRate: 0.0001,
          minCommissionLi: 0n,
          transferFeeRate: 0,
        };

        return {
          t0SecurityCodes: [defenseCode],
          tradableWindowBudgets: { 1440: 50, 5: 20 },
          engineOptions: {
            strategies: [
              {
                strategyId: 'cys-cyc-dual-core',
                schedule: {
                  strategyId: 'cys-cyc-dual-core',
                  decisionTicks: ['MARKET_CLOSE_1500'],
                  exitTicks: ['BAR_CLOSE_5M', 'MARKET_CLOSE_1500'],
                },
                universeCodes: [offenseCode],
                crossSectionalPlugin: {
                  id: 'plugin.test.offense_preempt',
                  evaluate: ({ slice }: { slice: PanelSlice }) => {
                    const day = slice.effectiveTime.toISOString().slice(0, 10);
                    if (day !== '2026-11-27') return [];
                    return [
                      {
                        strategyId: 'cys-cyc-dual-core',
                        securityCode: offenseCode,
                        effectiveTime: slice.effectiveTime,
                        source: 'ALPHA',
                        mode: 'EVENT',
                        targetWeight: 0.95,
                        priorityScore: 100,
                        reason: 'offense_preempt_entry',
                      },
                    ];
                  },
                },
                optimizer: {
                  optimize: (input: PortfolioOptimizerInput) =>
                    input.alphaIntents.map((i) => ({
                      strategyId: input.strategyId,
                      securityCode: i.securityCode,
                      mode: 'EVENT' as const,
                      targetWeight: i.targetWeight ?? 0.95,
                      priorityScore: i.priorityScore ?? 100,
                      reason: i.reason,
                    })),
                },
                rebalancer: new CappedAllocCtor({
                  cashShortfallPolicy: 'PRO_RATA_SCALE',
                  lotSize: 100,
                  allowFractionalShares: false,
                  cashBufferRatio: 1.0,
                  slippageRatio: 0.0005,
                  feeEnabled: true,
                  feeConfig,
                  allowPyramiding: false,
                }),
              },
              {
                strategyId: 'BearShield_PureBear5',
                schedule: {
                  strategyId: 'BearShield_PureBear5',
                  decisionTicks: ['MARKET_CLOSE_1500'],
                  exitTicks: [],
                },
                universeCodes: [defenseCode],
                crossSectionalPlugin: {
                  id: 'plugin.test.defense_daily_only',
                  evaluate: ({ slice }: { slice: PanelSlice }) => {
                    defenseEvaluatedTicks.push(slice.tickKind);
                    return [
                      {
                        strategyId: 'BearShield_PureBear5',
                        securityCode: defenseCode,
                        effectiveTime: slice.effectiveTime,
                        source: 'ALPHA',
                        mode: 'WEIGHT',
                        targetWeight: 0.25,
                        priorityScore: 50,
                        reason: 'defense_hold',
                      },
                    ];
                  },
                },
                optimizer: {
                  optimize: (input: PortfolioOptimizerInput) =>
                    input.alphaIntents.map((i) => ({
                      strategyId: input.strategyId,
                      securityCode: i.securityCode,
                      mode: 'WEIGHT' as const,
                      targetWeight: i.targetWeight ?? 0.25,
                      priorityScore: i.priorityScore ?? 50,
                      reason: i.reason,
                    })),
                },
                rebalancer: new DiffRebalCtor({
                  cashShortfallPolicy: 'PRO_RATA_SCALE',
                  lotSize: 100,
                  rebalanceToleranceWeight: 0.05,
                  bypassToleranceOnEntry: true,
                  slippageRatio: 0.0005,
                  feeEnabled: true,
                  feeConfig,
                }),
              },
            ],
            arbiter: new PriorityStrategyBudgetArbiter({
              preemptionMode: 'PREEMPT_LIQUIDATE',
              rules: [
                {
                  strategyId: 'cys-cyc-dual-core',
                  priority: 100,
                  maxBudgetRatio: 0.95,
                  exclusiveOnActive: true,
                },
                {
                  strategyId: 'BearShield_PureBear5',
                  priority: 50,
                  maxBudgetRatio: 1.0,
                },
              ],
            }),
            ledger: new LedgerCtor({
              cashPoolMode: 'SHARED_POOL',
              initialCashLi: req.runtimeOptions?.initialCashLi as bigint,
              strategyIds: ['cys-cyc-dual-core', 'BearShield_PureBear5'],
              t0SecurityCodes: [defenseCode],
            }),
            broker: new BrokerCtor({
              executionMode: 'next_bar_open',
              slippageRatio: 0.0005,
              minSlippageLi: 1n,
              lotSize: 100,
              feeEnabled: true,
              feeConfig,
            }),
            executionMode: 'next_bar_open',
          },
        };
      });

    try {
      const config = new ConfigService({
        REALTIME_STRATEGY_MODE: 'on',
        REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 1_000_000,
        REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
      });
      const host = new RealtimePortfolioHostService(
        config,
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([
          { id: 501, code: offenseCode },
          { id: 502, code: defenseCode },
        ]) as never,
      );

      const runtime = await host.assembleFromRegistry(
        makeRegistrySnapshot([
          makePortfolioAssemblyDefinition({
            definitionId: 95,
            versionId: 1,
            assemblyId: 'synthetic.bear_shield_preempt.v1',
            universe: [
              { id: 501, code: offenseCode },
              { id: 502, code: defenseCode },
            ],
          }),
        ]),
      );

      const makeDailyEv = (
        code: string,
        day: string,
        open: number,
        close: number,
      ) => {
        const ts = new Date(`${day}T00:00:00.000+08:00`);
        const eff = new Date(`${day}T15:01:00.000+08:00`).getTime();
        return {
          securityCode: code,
          period: 1440,
          barTimestampMs: ts.getTime(),
          effectiveMs: eff,
          bar: {
            securityCode: code,
            source: 'qmt' as const,
            period: 1440,
            timestamp: ts,
            open,
            high: Math.max(open, close),
            low: Math.min(open, close),
            close,
            volume: '1000000',
            amount: String(Math.round(close * 1_000_000)),
            type: 'complete' as const,
          },
        };
      };

      const make5mEv = (
        code: string,
        shanghaiIso: string,
        open: number,
        close: number,
      ) => {
        const ts = new Date(shanghaiIso);
        return {
          securityCode: code,
          period: 5,
          barTimestampMs: ts.getTime(),
          effectiveMs: ts.getTime(),
          bar: {
            securityCode: code,
            source: 'qmt' as const,
            period: 5,
            timestamp: ts,
            open,
            high: Math.max(open, close),
            low: Math.min(open, close),
            close,
            volume: '500000',
            amount: String(Math.round(close * 500_000)),
            type: 'complete' as const,
          },
        };
      };

      const d1Off = makeDailyEv(offenseCode, '2026-11-26', 4.1, 4.11);
      const d1Def = makeDailyEv(defenseCode, '2026-11-26', 135.7, 135.8);
      const d2Off5m = make5mEv(
        offenseCode,
        '2026-11-27T09:35:00.000+08:00',
        4.11,
        4.12,
      );
      const d2Def5m = make5mEv(
        defenseCode,
        '2026-11-27T09:35:00.000+08:00',
        135.8,
        135.85,
      );
      const d2Off = makeDailyEv(offenseCode, '2026-11-27', 4.11, 4.13);
      const d2Def = makeDailyEv(defenseCode, '2026-11-27', 135.8, 135.82);
      const d3Off5m = make5mEv(
        offenseCode,
        '2026-11-30T09:35:00.000+08:00',
        4.145,
        4.136,
      );
      const d3Def5m = make5mEv(
        defenseCode,
        '2026-11-30T09:35:00.000+08:00',
        135.808,
        135.931,
      );

      await host.hydrateRuntime({
        activeFromEffectiveMs: d1Off.effectiveMs,
        historicalEvents: [
          d1Off,
          d1Def,
          d2Off5m,
          d2Def5m,
          d2Off,
          d2Def,
          d3Off5m,
          d3Def5m,
        ],
      });

      const fills = host.getAllFills();
      const nov30OpenIso = new Date(
        '2026-11-30T09:35:00.000+08:00',
      ).toISOString();
      const nov30Fills = fills.filter(
        (f) => f.effectiveTime.toISOString() === nov30OpenIso,
      );

      expect(nov30Fills).toHaveLength(2);
      expect(nov30Fills[0]).toMatchObject({
        strategyId: 'BearShield_PureBear5',
        securityCode: defenseCode,
        side: 'SELL',
      });
      expect(nov30Fills[1]).toMatchObject({
        strategyId: 'cys-cyc-dual-core',
        securityCode: offenseCode,
        side: 'BUY',
      });
      expect(nov30Fills[1].shares).toBeGreaterThan(200_000);
      expect(runtime?.getAllRejections()).toHaveLength(0);
      expect(
        defenseEvaluatedTicks.every((t) => t === 'MARKET_CLOSE_1500'),
      ).toBe(true);
    } finally {
      assemblySpy.mockRestore();
    }
  });

  it('S3-06 timeline replay: routes B1 sources (000001.SH=qmt lotSize=1, 880003=tdx), emits grouped 15:01 auction preview without virtual_fill_events, tags 09:35 overnight_auction settlement, and preserves P0 intraday 5m exit', async () => {
    const offenseCode = '000001.SH';
    const defenseCode = '518880.SH';
    const macroCode = '880003';
    let dayPhase: 'DEFENSE' | 'OFFENSE' = 'DEFENSE';

    const assemblySpy = jest
      .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
      .mockImplementation((req) => {
        const LedgerCtor = req.primitives
          .PortfolioLedger as typeof PortfolioLedger;
        const BrokerCtor = req.primitives
          .MultiAssetBroker as typeof MultiAssetBroker;
        const DiffRebalCtor = req.primitives
          .TargetWeightDiffRebalancer as typeof TargetWeightDiffRebalancer;
        const CappedAllocCtor = req.primitives
          .PriorityCappedAllocator as typeof PriorityCappedAllocator;

        return {
          t0SecurityCodes: [defenseCode],
          tradableWindowBudgets: { 1440: 50, 5: 20 },
          externalContextTargets: [
            { securityCode: macroCode, period: 1440, windowBudget: 50 },
          ],
          engineOptions: {
            strategies: [
              {
                strategyId: 'cys-cyc-dual-core',
                schedule: {
                  strategyId: 'cys-cyc-dual-core',
                  decisionTicks: ['MARKET_CLOSE_1500'],
                  exitTicks: ['BAR_CLOSE_5M', 'MARKET_CLOSE_1500'],
                },
                universeCodes: [offenseCode],
                timeSeriesPlugins: [
                  {
                    plugin: {
                      id: 'plugin.cyc.breakthrough',
                      name: 'CYC Breakthrough',
                      category: 'TECHNICAL',
                      version: '1.0.0',
                      description: 'S3-06 offense timeline test',
                      evaluate: async () =>
                        dayPhase === 'OFFENSE'
                          ? { action: 'BUY', reason: 'cyc_breakthrough' }
                          : { action: 'NEUTRAL', reason: 'hold' },
                    },
                  },
                ],
                optimizer: new PassThroughEventOptimizer(),
                rebalancer: new CappedAllocCtor({
                  cashShortfallPolicy: 'PRO_RATA_SCALE',
                  lotSize: 100,
                  allowFractionalShares: false,
                  cashBufferRatio: 1.0,
                  feeEnabled: false,
                  allowPyramiding: false,
                }),
                exitPlugins: [
                  {
                    id: 'plugin.exit.l0',
                    evaluateExit: ({
                      slice,
                      position,
                    }: PositionExitEvaluationInput) => {
                      if (
                        slice.tickKind === 'BAR_CLOSE_5M' &&
                        slice.effectiveTime
                          .toISOString()
                          .startsWith('2026-12-17T02:') &&
                        position.logicalShares > 0
                      ) {
                        return {
                          overrideIntent: {
                            strategyId: position.strategyId,
                            securityCode: position.securityCode,
                            effectiveTime: slice.effectiveTime,
                            source: 'RISK_EXIT',
                            mode: 'EVENT',
                            targetWeight: 0,
                            urgentRiskCut: true,
                            reason: 'INTRADAY_5M_L0_STOP',
                          },
                        };
                      }
                      return {};
                    },
                  },
                ],
              },
              {
                strategyId: 'BearShield_PureBear5',
                schedule: {
                  strategyId: 'BearShield_PureBear5',
                  decisionTicks: ['MARKET_CLOSE_1500'],
                  exitTicks: [],
                },
                crossSectionalPlugin: {
                  id: 'plugin.cs.defense',
                  evaluate: ({
                    strategyId,
                    slice,
                  }: {
                    readonly strategyId: string;
                    readonly slice: PanelSlice;
                  }) =>
                    dayPhase === 'DEFENSE'
                      ? [
                          {
                            strategyId,
                            securityCode: defenseCode,
                            effectiveTime: slice.effectiveTime,
                            source: 'ALPHA' as const,
                            mode: 'WEIGHT' as const,
                            targetWeight: 0.9,
                            priorityScore: 50,
                            reason: 'defense_sma30',
                          },
                        ]
                      : [],
                },
                optimizer: new CrossSectionalWeightOptimizer({
                  topK: 1,
                }),
                rebalancer: new DiffRebalCtor({
                  lotSize: 100,
                  feeEnabled: false,
                }),
              },
            ],
            ledger: new LedgerCtor({
              cashPoolMode: 'SHARED_POOL',
              initialCashLi: 1_000_000_000n,
              strategyIds: ['cys-cyc-dual-core', 'BearShield_PureBear5'],
              t0SecurityCodes: [defenseCode],
            }),
            arbiter: new PriorityStrategyBudgetArbiter({
              preemptionMode: 'PREEMPT_LIQUIDATE',
              rules: [
                {
                  strategyId: 'cys-cyc-dual-core',
                  priority: 100,
                  maxBudgetRatio: 0.95,
                },
                {
                  strategyId: 'BearShield_PureBear5',
                  priority: 10,
                  maxBudgetRatio: 0.9,
                },
              ],
            }),
            broker: new BrokerCtor({
              executionMode: 'next_bar_open',
              slippageRatio: 0,
              lotSize: 100,
              feeEnabled: false,
              enforcePriceLimits: false,
            }),
          },
        };
      });

    const db = createInMemorySignalDb();
    const publishGroup = jest.fn().mockResolvedValue(undefined);
    const persistence = new LiveStrategyPersistenceService(
      db.dataSource as never,
      { publishGroup } as never,
    );

    try {
      const config = new ConfigService({
        REALTIME_STRATEGY_MODE: 'on',
        REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 1_000_000,
        REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
      });
      const host = new RealtimePortfolioHostService(
        config,
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([
          { id: 401, code: offenseCode },
          { id: 402, code: defenseCode },
          { id: 403, code: macroCode },
        ]) as never,
        undefined,
        persistence,
      );

      const baseDef = makePortfolioAssemblyDefinition({
        definitionId: 26,
        versionId: 2,
        assemblyId: 'bear-shield-dual-engine-v1',
        universe: [
          { id: 401, code: offenseCode },
          { id: 402, code: defenseCode },
        ],
        options: {
          phaseAnchorTradingDay: '2019-01-02',
          offenseSecurityCode: offenseCode,
          lotSizeBySecurity: {
            [offenseCode]: 1,
            [defenseCode]: 100,
          },
          sourcesBySecurity: {
            [offenseCode]: ['qmt'],
            [defenseCode]: ['qmt'],
            [macroCode]: ['tdx'],
          },
        },
      });
      const def: SignalRegistryDefinition = {
        ...baseDef,
        sources: Object.freeze([DataSource.QMT, DataSource.TDX]),
      };
      const runtime = await host.assembleFromRegistry(
        makeRegistrySnapshot([def]),
      );
      expect(runtime?.getLotSizeBySecurity().get(offenseCode)).toBe(1);
      expect(runtime?.getLotSizeBySecurity().get(defenseCode)).toBe(100);

      const specs = host.getHydrationStreamSpecs();
      const offenseDailySpec = specs.find(
        (s) => s.securityCode === offenseCode && s.period === 1440,
      );
      const macroDailySpec = specs.find(
        (s) => s.securityCode === macroCode && s.period === 1440,
      );
      expect(offenseDailySpec?.sources).toEqual(['qmt']);
      expect(offenseDailySpec?.realtimeSources).toEqual(['qmt']);
      expect(macroDailySpec?.sources).toEqual(['tdx']);
      expect(macroDailySpec?.realtimeSources).toEqual(['tdx']);

      const make1m = (
        securityId: number,
        code: string,
        source: 'qmt' | 'tdx',
        shanghaiIso: string,
        open: number,
        close: number,
      ) => {
        const ts = new Date(shanghaiIso);
        return {
          trigger: {
            securityId,
            source,
            period: 1 as const,
            timestamp: ts,
            outcome: 'sealed' as const,
          },
          sealedBar: makeMinuteBarWithSecurityId({
            securityId,
            securityCode: code,
            shanghaiIso,
            open,
            close,
            source,
          }),
        };
      };

      const pushAndPersist = async (
        securityId: number,
        code: string,
        source: 'qmt' | 'tdx',
        shanghaiIso: string,
        open: number,
        close: number,
      ) => {
        const out = await host.onMinuteCandleTrigger(
          make1m(securityId, code, source, shanghaiIso, open, close),
        );
        if (out && out.candidates.length > 0) {
          const persisted = await persistence.persistBatch(out.candidates);
          const created = persisted.filter((r) => r.alertEventId !== null);
          if (created.length > 0) {
            await persistence.publishGroupedDeliveries(created);
          }
        }
        return out;
      };

      await pushAndPersist(
        401,
        offenseCode,
        'qmt',
        '2026-12-14T15:00:00.000+08:00',
        3550,
        3560,
      );
      await pushAndPersist(
        402,
        defenseCode,
        'qmt',
        '2026-12-14T15:00:00.000+08:00',
        6.0,
        6.0,
      );
      await pushAndPersist(
        403,
        macroCode,
        'tdx',
        '2026-12-14T15:00:00.000+08:00',
        100,
        100,
      );

      await pushAndPersist(
        401,
        offenseCode,
        'qmt',
        '2026-12-15T09:34:00.000+08:00',
        3560,
        3570,
      );
      await pushAndPersist(
        402,
        defenseCode,
        'qmt',
        '2026-12-15T09:34:00.000+08:00',
        6.0,
        6.0,
      );

      dayPhase = 'OFFENSE';
      const fillsBeforePreview = db.virtualFills.length;
      const publishCallsBeforePreview = publishGroup.mock.calls.length;
      await pushAndPersist(
        401,
        offenseCode,
        'qmt',
        '2026-12-15T15:00:00.000+08:00',
        3580,
        3600,
      );
      await pushAndPersist(
        402,
        defenseCode,
        'qmt',
        '2026-12-15T15:00:00.000+08:00',
        6.0,
        6.0,
      );
      const previewOut = await pushAndPersist(
        403,
        macroCode,
        'tdx',
        '2026-12-15T15:00:00.000+08:00',
        101,
        101,
      );
      expect(db.virtualFills.length).toBe(fillsBeforePreview);
      expect(publishGroup).toHaveBeenCalledTimes(publishCallsBeforePreview + 1);
      const previewPayloads = (previewOut?.candidates ?? []).map((c) =>
        decodePortfolioAlertPayloadV1(c.contextSnapshot.portfolioAlert),
      );
      expect(previewPayloads).toHaveLength(2);
      const buyPreviewPayload = previewPayloads.find(
        (p) => p?.securityCode === offenseCode,
      );
      expect(buyPreviewPayload?.intent?.executionMode).toBe('next_bar_open');
      expect(buyPreviewPayload?.intent?.signalIndexProxy).toBe(true);
      expect(buyPreviewPayload?.intent?.estimatedShares).toBe(263);

      await pushAndPersist(
        401,
        offenseCode,
        'qmt',
        '2026-12-16T09:34:00.000+08:00',
        3600,
        3602,
      );
      const settleOut = await pushAndPersist(
        402,
        defenseCode,
        'qmt',
        '2026-12-16T09:34:00.000+08:00',
        6.0,
        6.01,
      );
      expect(db.virtualFills.length).toBe(fillsBeforePreview + 2);
      const openFillPayloads = (settleOut?.candidates ?? [])
        .filter(
          (c) =>
            c.signalType === PORTFOLIO_SIGNAL_TYPE_SELL_FILL ||
            c.signalType === PORTFOLIO_SIGNAL_TYPE_BUY_FILL,
        )
        .map((c) =>
          decodePortfolioAlertPayloadV1(c.contextSnapshot.portfolioAlert),
        );
      expect(openFillPayloads).toHaveLength(2);
      for (const p of openFillPayloads) {
        expect(p?.fill?.settlementSource).toBe('overnight_auction');
      }
      expect(
        openFillPayloads.find((p) => p?.securityCode === offenseCode)?.fill
          ?.quantity,
      ).toBe(263);

      await pushAndPersist(
        401,
        offenseCode,
        'qmt',
        '2026-12-16T15:00:00.000+08:00',
        3602,
        3605,
      );
      await pushAndPersist(
        402,
        defenseCode,
        'qmt',
        '2026-12-16T15:00:00.000+08:00',
        6.01,
        6.01,
      );
      await pushAndPersist(
        403,
        macroCode,
        'tdx',
        '2026-12-16T15:00:00.000+08:00',
        101,
        101,
      );

      dayPhase = 'DEFENSE';
      await pushAndPersist(
        401,
        offenseCode,
        'qmt',
        '2026-12-17T09:59:00.000+08:00',
        3590,
        3540,
      );
      const stopTriggerOut = await pushAndPersist(
        402,
        defenseCode,
        'qmt',
        '2026-12-17T09:59:00.000+08:00',
        6.01,
        6.01,
      );
      expect(
        stopTriggerOut?.candidates.some(
          (c) => c.signalType === PORTFOLIO_SIGNAL_TYPE_RISK_EXIT,
        ),
      ).toBe(true);

      await pushAndPersist(
        401,
        offenseCode,
        'qmt',
        '2026-12-17T10:04:00.000+08:00',
        3542,
        3538,
      );
      const stopFillOut = await pushAndPersist(
        402,
        defenseCode,
        'qmt',
        '2026-12-17T10:04:00.000+08:00',
        6.01,
        6.01,
      );
      const stopFillPayload = decodePortfolioAlertPayloadV1(
        stopFillOut?.candidates.find(
          (c) => c.signalType === PORTFOLIO_SIGNAL_TYPE_SELL_FILL,
        )?.contextSnapshot.portfolioAlert,
      );
      expect(stopFillPayload?.fill?.quantity).toBe(263);
      expect(stopFillPayload?.fill?.settlementSource).toBe('intraday_exit');
    } finally {
      assemblySpy.mockRestore();
    }
  });

  it('forwards offenseSecurityCode directly to external assembly and fails fast when assembled strategy, exitPrewarmBindings, or contextEvaluators mismatch', async () => {
    const offenseCode = '000001.SH';
    const legacyCode = '510300.SH';
    const capturedOptions: Array<
      Readonly<Record<string, unknown>> | undefined
    > = [];

    const createMinimalAssemblyPayload = (params: {
      readonly req: Parameters<
        typeof ExternalFactorPluginLoader.createPortfolioAssembly
      >[0];
      readonly strategyUniverse: readonly string[];
      readonly prewarmUniverse?: readonly string[];
      readonly evaluatorCodes?: readonly string[];
    }) => {
      const LedgerCtor = params.req.primitives
        .PortfolioLedger as typeof PortfolioLedger;
      const BrokerCtor = params.req.primitives
        .MultiAssetBroker as typeof MultiAssetBroker;
      const AllocCtor = params.req.primitives
        .PriorityCappedAllocator as typeof PriorityCappedAllocator;
      return {
        ...(params.prewarmUniverse !== undefined
          ? {
              exitPrewarmBindings: [
                {
                  strategyId: 'cys-cyc-dual-core',
                  universeCodes: params.prewarmUniverse,
                  plugin: {
                    id: 'plugin.exit.mock',
                    onPrewarmBar: jest.fn(),
                    evaluateExit: () => ({}),
                  },
                },
              ],
            }
          : {}),
        engineOptions: {
          strategies: [
            {
              strategyId: 'cys-cyc-dual-core',
              schedule: {
                strategyId: 'cys-cyc-dual-core',
                decisionTicks: ['MARKET_CLOSE_1500'],
                exitTicks: ['BAR_CLOSE_5M', 'MARKET_CLOSE_1500'],
              },
              universeCodes: params.strategyUniverse,
              timeSeriesPlugins: [],
              optimizer: new PassThroughEventOptimizer(),
              rebalancer: new AllocCtor({ lotSize: 100, feeEnabled: false }),
            },
          ],
          ...(params.evaluatorCodes !== undefined
            ? {
                contextEvaluators: [
                  {
                    id: 'plugin.regime.volatility',
                    securityCodes: params.evaluatorCodes,
                    evaluate: jest.fn(),
                  },
                ],
              }
            : {}),
          ledger: new LedgerCtor({
            cashPoolMode: 'SHARED_POOL',
            initialCashLi: 1_000_000_000n,
            strategyIds: ['cys-cyc-dual-core'],
          }),
          broker: new BrokerCtor({
            executionMode: 'next_bar_open',
            feeEnabled: false,
          }),
        },
      };
    };

    const makeHost = () =>
      new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'on',
          REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 1_000_000,
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        }),
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([
          { id: 401, code: offenseCode },
          { id: 402, code: legacyCode },
        ]) as never,
      );

    const makeDef = (offenseOpt: unknown) =>
      makePortfolioAssemblyDefinition({
        definitionId: 26,
        versionId: 3,
        assemblyId: 'bear-shield-dual-engine-v1',
        universe: [{ id: 401, code: offenseCode }],
        options: {
          phaseAnchorTradingDay: '2019-01-02',
          offenseSecurityCode: offenseOpt,
        },
      });

    const okSpy = jest
      .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
      .mockImplementation((req) => {
        capturedOptions.push(req.options);
        return createMinimalAssemblyPayload({
          req,
          strategyUniverse: [offenseCode],
          prewarmUniverse: [offenseCode],
          evaluatorCodes: [offenseCode],
        }) as never;
      });
    try {
      const runtime = await makeHost().assembleFromRegistry(
        makeRegistrySnapshot([makeDef(`  ${offenseCode}  `)]),
      );
      expect(runtime).not.toBeNull();
      expect(capturedOptions).toEqual([
        {
          phaseAnchorTradingDay: '2019-01-02',
          offenseSecurityCode: offenseCode,
        },
      ]);
    } finally {
      okSpy.mockRestore();
    }

    const staleStrategySpy = jest
      .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
      .mockImplementation(
        (req) =>
          createMinimalAssemblyPayload({
            req,
            strategyUniverse: [legacyCode],
            prewarmUniverse: [legacyCode],
            evaluatorCodes: [legacyCode],
          }) as never,
      );
    try {
      await expect(
        makeHost().assembleFromRegistry(
          makeRegistrySnapshot([makeDef(offenseCode)]),
        ),
      ).rejects.toThrow(
        /offenseSecurityCode '000001\.SH' mismatch.*strategies/,
      );
    } finally {
      staleStrategySpy.mockRestore();
    }

    const prewarmMismatchSpy = jest
      .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
      .mockImplementation(
        (req) =>
          createMinimalAssemblyPayload({
            req,
            strategyUniverse: [offenseCode],
            prewarmUniverse: [legacyCode],
            evaluatorCodes: [offenseCode],
          }) as never,
      );
    try {
      await expect(
        makeHost().assembleFromRegistry(
          makeRegistrySnapshot([makeDef(offenseCode)]),
        ),
      ).rejects.toThrow(
        /offenseSecurityCode '000001\.SH' mismatch.*exitPrewarmBindings/,
      );
    } finally {
      prewarmMismatchSpy.mockRestore();
    }

    const contextMismatchSpy = jest
      .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
      .mockImplementation(
        (req) =>
          createMinimalAssemblyPayload({
            req,
            strategyUniverse: [offenseCode],
            prewarmUniverse: [offenseCode],
            evaluatorCodes: [legacyCode],
          }) as never,
      );
    try {
      await expect(
        makeHost().assembleFromRegistry(
          makeRegistrySnapshot([makeDef(offenseCode)]),
        ),
      ).rejects.toThrow(
        /offenseSecurityCode '000001\.SH' mismatch.*contextEvaluators/,
      );
    } finally {
      contextMismatchSpy.mockRestore();
    }

    await expect(
      makeHost().assembleFromRegistry(makeRegistrySnapshot([makeDef('   ')])),
    ).rejects.toThrow(/invalid options\.offenseSecurityCode/);
  });
});
