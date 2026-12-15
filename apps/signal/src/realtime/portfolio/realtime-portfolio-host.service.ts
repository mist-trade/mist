import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  Optional,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import {
  resolveRealtimeStrategyMode,
  type RealtimeStrategyMode,
} from '@app/config';
import {
  SecurityIdentityMap,
  type StrategyBar,
  type StrategyRealtimeSource,
} from '@app/market-data';
import {
  CompositePortfolioExitPlugin,
  CrossSectionalWeightOptimizer,
  DecisionFlowAlphaPlugin,
  InMemoryExitStateStore,
  InMemoryRiskLockoutRegistry,
  MultiAssetBroker,
  PassThroughEventOptimizer,
  PortfolioLedger,
  PriceLevelPositionExitPlugin,
  PriorityCappedAllocator,
  PriorityStrategyBudgetArbiter,
  RealtimePortfolioRuntime,
  SlotCappedCtaOptimizer,
  TargetWeightDiffRebalancer,
  type BrokerFillRecord,
  type BrokerSecurityMetadata,
  type ContextBlackboardEvaluator,
  type EngineTickKind,
  type PortfolioEngineOptions,
  type PositionExitPlugin,
  type RealtimeBeforeStepInfo,
  type RealtimeHydrationInput,
  type RealtimeHydrationSummary,
  type RealtimeMinuteBarEvent,
  type RealtimeRuntimeStats,
  type RegisteredStrategyConfig,
  type RiskLockoutRule,
  type SecurityCode,
  type SecurityLotSizeMap,
  type StrategyId,
} from '@app/portfolio-engine';
import { Security } from '@app/shared-data';
import type { ShadowStrategyCandidate } from '@app/signal';
import {
  availabilityKey,
  collectVirtualExitBindings,
  ensureStandardPluginsRegistered,
  ExternalFactorPluginLoader,
  InMemoryFactorPluginRegistry,
  REALTIME_STRATEGY_PERIODS,
  TRADING_LAYER_DEFAULTS,
  yuanToLi,
} from '@app/strategy';
import { In, type Repository } from 'typeorm';
import { HealthStateService } from '../../health/health-state.service';
import type {
  SignalRegistryDefinition,
  SignalRegistryExecutionPlan,
  SignalRegistrySnapshot,
} from '../../signal-registry.types';
import { SignalRuntimeMutex } from '../../signal-runtime-mutex.service';
import { LiveStrategyPersistenceService } from '../live-strategy-persistence.service';
import { SignalStrategyMarketDataAdapter } from '../signal-strategy-market-data.adapter';
import {
  buildPortfolioStepAuditPayload,
  countStepIntents,
  mapStepsToCandidates,
  wrapExitPluginForSignalCapture,
  type RegisteredStrategyMetadata,
} from './portfolio-alert-mapper';
import {
  assertAssemblyIncludesOffenseSecurity,
  buildDeferredSellKey,
  buildHydrationStreamSpecs,
  buildPortfolioAssemblySetup,
  buildPortfolioStrategyId,
  collectIdentityLookupTargets,
  createDiscardedMinuteBar,
  createStreamMetaCollector,
  extractMaxIntradayEffectiveMs,
  mapPeriodToPortfolioTickKind,
  mergeValidatedLotSizeMaps,
  parseNonNegativeInteger,
  parsePositiveNumber,
  parseT0SecurityCodes,
  resolveActiveLedgerEpoch,
  resolveDefinitionSources,
  resolveDefinitionUniverseCodes,
  resolveExternalRequirementCode,
  resolvePortfolioAssemblyOptions,
  stripSecurityIdFromBar,
  syncIdentityMapFromDefinitions,
} from './portfolio-host-options';
import {
  buildPendingBatchDiagnostic,
  createStepCaptureState,
  wrapRebalancerForOrderCapture,
  type StepCaptureState,
} from './portfolio-order-preview';
import {
  CONFIG_KEY_FLUSH_GRACE_MS,
  CONFIG_KEY_SEED_CAPITAL_YUAN,
  CONFIG_KEY_STRATEGY_MODE,
  CONFIG_KEY_T0_SECURITY_CODES,
  DAILY_PERIOD,
  DEFAULT_BROKER_EXECUTION_MODE,
  DEFAULT_BROKER_SLIPPAGE_RATIO,
  DEFAULT_EXIT_EXECUTION_MODE,
  DEFAULT_EXIT_LOCKOUT_KIND,
  DEFAULT_EXIT_LOCKOUT_REASON,
  DEFAULT_PORTFOLIO_WINDOW_BUDGET,
  DEFAULT_REALTIME_PORTFOLIO_FLUSH_GRACE_MS,
  DEFAULT_REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN,
  MINUTE_PERIOD,
  PORTFOLIO_MODE_OFF,
  PORTFOLIO_MODE_ON,
  PORTFOLIO_MODE_SHADOW,
  PORTFOLIO_PLAN_SCOPE_SEP,
  REALTIME_BAR_STATUS_CLOSED,
  REALTIME_BAR_STATUS_DISCARDED,
  TRIGGER_OUTCOME_SEALED,
} from './realtime-portfolio.constants';
import {
  SIGNAL_PORTFOLIO_DECISION_SINK,
  type PortfolioHydrationStreamSpec,
  type PortfolioIncompleteSliceRecord,
  type RealtimePortfolioDecisionOutput,
  type RealtimePortfolioDecisionSink,
  type RealtimePortfolioFlushOutput,
  type RealtimePortfolioTriggerInput,
  type RealtimePortfolioTriggerPort,
  type SignalPortfolioDiagnosticVo,
} from './realtime-portfolio-host.types';
import {
  SIGNAL_CLOCK,
  SYSTEM_SIGNAL_CLOCK,
  type SignalClock,
} from './signal-clock';

export { buildPortfolioStrategyId } from './portfolio-host-options';

const SUPPORTED_PERIOD_SET: ReadonlySet<number> = new Set<number>(
  REALTIME_STRATEGY_PERIODS,
);
const LEDGER_CASH_POOL_SHARED = 'SHARED_POOL' as const;
const AUDIT_LOG_CODE_SHADOW_STEP = 'portfolio_shadow_step';
const AUDIT_LOG_CODE_LIVE_STEP = 'portfolio_live_step';
const PORTFOLIO_ASSEMBLY_PRIMITIVES = Object.freeze({
  PortfolioLedger,
  MultiAssetBroker,
  InMemoryRiskLockoutRegistry,
  InMemoryExitStateStore,
  PassThroughEventOptimizer,
  CrossSectionalWeightOptimizer,
  TargetWeightDiffRebalancer,
  PriorityCappedAllocator,
});

interface ExitPrewarmBinding {
  readonly strategyId: StrategyId;
  readonly universeCodeSet: ReadonlySet<SecurityCode>;
  readonly plugin: {
    onPrewarmBar?(
      strategyId: StrategyId,
      securityCode: SecurityCode,
      bar: unknown,
      period: number,
    ): void;
  };
}

/**
 * `apps/signal` 实时组合运行时宿主协调器：
 * - 在 `apps/signal` 边界维护 `SecurityIdentityMap`（`securityId <-> securityCode`）；
 * - 装配 `[0]..[7]` `RealtimePortfolioRuntime` 并协调配置校验、预演、告警映射与只读诊断；
 * - 接收 `1m` 触发流、维护横截面超时 `flushUpTo` 守卫与跨标的切片齐套性门禁（G-03）。
 */
@Injectable()
export class RealtimePortfolioHostService
  implements RealtimePortfolioTriggerPort, OnModuleDestroy
{
  private readonly logger = new Logger(RealtimePortfolioHostService.name);
  readonly mode: RealtimeStrategyMode;
  private readonly seedCapitalYuan: number;
  private readonly flushGraceMs: number;
  private readonly t0SecurityCodes: readonly SecurityCode[];
  private readonly clock: SignalClock;

  private readonly identityMap = new SecurityIdentityMap();
  private readonly strategyMetaById = new Map<
    StrategyId,
    RegisteredStrategyMetadata
  >();
  private readonly pendingEffectiveMsQueue = new Set<number>();
  private readonly authoritativeRealtimeSourcesBySecurity = new Map<
    SecurityCode,
    ReadonlySet<StrategyRealtimeSource>
  >();

  private runtime: RealtimePortfolioRuntime | null = null;
  private lockoutRegistry: InMemoryRiskLockoutRegistry | null = null;
  private priorDeferredSellKeys = new Set<string>();
  private hydrationStreamSpecs: readonly PortfolioHydrationStreamSpec[] =
    Object.freeze([]);
  private lastSnapshotGeneration = 0;
  private activeLedgerEpoch: {
    readonly raw: string;
    readonly epochMs: number;
    readonly isDateOnly: boolean;
  } | null = null;

  private stepCapture: StepCaptureState | null = null;

  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private lastHydratedAt: string | null = null;
  private reconciliationMismatchCount = 0;
  private lastFailureCode: string | null = null;
  private incompleteSliceCount = 0;
  private lastIncompleteSlice: PortfolioIncompleteSliceRecord | null = null;

  constructor(
    private readonly config: ConfigService,
    private readonly runtimeMutex: SignalRuntimeMutex,
    private readonly healthState: HealthStateService,
    @Optional()
    @InjectRepository(Security)
    private readonly securityRepository?: Repository<Security>,
    @Optional()
    @Inject(SignalStrategyMarketDataAdapter)
    private readonly marketDataAdapter?: Pick<
      SignalStrategyMarketDataAdapter,
      'getIdentityMap'
    >,
    @Optional()
    @Inject(LiveStrategyPersistenceService)
    private readonly persistence?: Pick<
      LiveStrategyPersistenceService,
      'persist' | 'persistBatch' | 'publishGroupedDeliveries'
    >,
    @Optional()
    @Inject(SIGNAL_CLOCK)
    clock?: SignalClock,
    @Optional()
    @Inject(SIGNAL_PORTFOLIO_DECISION_SINK)
    private readonly decisionSink?: RealtimePortfolioDecisionSink,
  ) {
    this.mode = resolveRealtimeStrategyMode(
      this.config.get<string>(CONFIG_KEY_STRATEGY_MODE) ??
        process.env.REALTIME_STRATEGY_MODE,
    );
    this.seedCapitalYuan = parsePositiveNumber(
      this.config.get<number | string>(CONFIG_KEY_SEED_CAPITAL_YUAN),
      DEFAULT_REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN,
    );
    this.flushGraceMs = parseNonNegativeInteger(
      this.config.get<number | string>(CONFIG_KEY_FLUSH_GRACE_MS),
      DEFAULT_REALTIME_PORTFOLIO_FLUSH_GRACE_MS,
    );
    this.t0SecurityCodes = parseT0SecurityCodes(
      this.config.get<string>(CONFIG_KEY_T0_SECURITY_CODES),
    );
    this.clock = clock ?? SYSTEM_SIGNAL_CLOCK;
  }

  getIdentityMap(): SecurityIdentityMap {
    return this.identityMap;
  }

  getRuntime(): RealtimePortfolioRuntime | null {
    return this.runtime;
  }

  getStats(): RealtimeRuntimeStats | null {
    return this.runtime?.getRuntimeStats() ?? null;
  }

  getAllFills(): readonly BrokerFillRecord[] {
    return this.runtime?.getAllFills() ?? [];
  }

  getHydrationStreamSpecs(): readonly PortfolioHydrationStreamSpec[] {
    return this.hydrationStreamSpecs;
  }

  getActiveLedgerEpoch(): {
    readonly raw: string;
    readonly epochMs: number;
    readonly isDateOnly: boolean;
  } | null {
    return this.activeLedgerEpoch;
  }

  /**
   * G-05 挂单黑盒只读诊断快照（供 `GET /health/portfolio` 调用，全程零副作用）。
   */
  getPortfolioDiagnostics(): SignalPortfolioDiagnosticVo {
    const stats = this.runtime?.getRuntimeStats() ?? null;
    const batch = this.runtime?.getPendingNextBarBatchSnapshot() ?? null;
    const pendingBatch =
      this.runtime !== null && batch !== null
        ? buildPendingBatchDiagnostic({
            batch,
            ledger: this.runtime.getLedgerSnapshot(),
            latestBars: this.runtime.getLatestSliceBars(),
            lotSizeBySecurity: this.runtime.getLotSizeBySecurity(),
            getRebalancer: (strategyId) =>
              this.runtime!.getRebalancerForStrategy(strategyId),
          })
        : null;

    return {
      mode: this.mode,
      hydrated: stats?.hydrated ?? false,
      executionMode: this.runtime?.executionMode ?? null,
      hasPendingNextBarBatch: stats?.hasPendingNextBarBatch ?? false,
      incompleteSliceCount: this.incompleteSliceCount,
      lastIncompleteSlice: this.lastIncompleteSlice,
      pendingBatch,
    };
  }

  /**
   * 根据 `SignalRegistrySnapshot` 刷新边界映射并装配全新 `RealtimePortfolioRuntime`。
   * 无活跃策略定义时保持 `runtime = null` 安全待机。
   */
  async assembleFromRegistry(
    snapshot: SignalRegistrySnapshot,
    options?: {
      readonly contextEvaluatorsOverride?: readonly ContextBlackboardEvaluator[];
    },
  ): Promise<RealtimePortfolioRuntime | null> {
    this.clearFlushTimer();
    this.pendingEffectiveMsQueue.clear();
    this.authoritativeRealtimeSourcesBySecurity.clear();
    this.strategyMetaById.clear();
    this.lockoutRegistry = null;
    this.priorDeferredSellKeys.clear();
    this.activeLedgerEpoch = null;
    this.incompleteSliceCount = 0;
    this.lastIncompleteSlice = null;
    this.lastSnapshotGeneration = snapshot.generation;

    if (this.mode === PORTFOLIO_MODE_OFF) {
      this.runtime = null;
      this.hydrationStreamSpecs = Object.freeze([]);
      return null;
    }

    const activeDefinitions = [...snapshot.definitions.values()].sort(
      (a, b) => a.definitionId - b.definitionId,
    );
    if (activeDefinitions.length === 0) {
      this.runtime = null;
      this.hydrationStreamSpecs = Object.freeze([]);
      this.syncHealthState();
      this.logger.log(
        {
          code: 'portfolio_runtime_standby',
          mode: this.mode,
          generation: snapshot.generation,
        },
        'no enabled strategy definitions; portfolio runtime standing by',
      );
      return null;
    }

    this.activeLedgerEpoch = resolveActiveLedgerEpoch(activeDefinitions);

    const portfolioAssemblyDefinitions = activeDefinitions.filter(
      (def) => def.executionPlan.portfolioAssembly !== undefined,
    );
    if (portfolioAssemblyDefinitions.length > 0) {
      if (
        portfolioAssemblyDefinitions.length > 1 ||
        activeDefinitions.length > 1
      ) {
        throw new Error(
          `Portfolio assembly requires a single exclusive enabled strategy definition (found ${portfolioAssemblyDefinitions.length} portfolioAssembly definitions out of ${activeDefinitions.length} active definitions)`,
        );
      }
      return this.assemblePortfolioAssemblyDefinition(
        portfolioAssemblyDefinitions[0],
        options,
      );
    }

    const securityMetadata =
      await this.hydrateSecurityIdentityMap(activeDefinitions);

    const pluginRegistry = new InMemoryFactorPluginRegistry();
    ensureStandardPluginsRegistered(pluginRegistry);
    ExternalFactorPluginLoader.registerExternalPlugins(pluginRegistry);

    const defaultLockoutRule: RiskLockoutRule = Object.freeze({
      kind: DEFAULT_EXIT_LOCKOUT_KIND,
      reason: DEFAULT_EXIT_LOCKOUT_REASON,
    });

    const tradableCodesSet = new Set<SecurityCode>();
    const decisionPeriodSet = new Set<number>();
    const exitSurveillancePeriodSet = new Set<number>();
    const contextPeriodSet = new Set<number>();
    const collector = createStreamMetaCollector();
    const { recordBudget, recordSecuritySources, recordExternalTarget } =
      collector;

    const strategyConfigs: RegisteredStrategyConfig[] = [];
    const exitPrewarmBindings: ExitPrewarmBinding[] = [];

    for (const definition of activeDefinitions) {
      const universeCodes = resolveDefinitionUniverseCodes(
        definition,
        this.identityMap,
        this.marketDataAdapter?.getIdentityMap(),
      );
      if (universeCodes.length === 0) {
        continue;
      }
      const { sources: defSources, realtimeSources: defRealtimeSources } =
        resolveDefinitionSources(definition);

      const supportedPeriods = definition.periods
        .filter((period) => SUPPORTED_PERIOD_SET.has(period))
        .sort((a, b) => a - b);

      for (const code of universeCodes) {
        tradableCodesSet.add(code);
        recordSecuritySources(code, defSources);
      }

      for (const period of supportedPeriods) {
        const periodPlan: SignalRegistryExecutionPlan =
          definition.plansByPeriod?.[period] ?? definition.executionPlan;
        const strategyId = buildPortfolioStrategyId(
          definition.definitionId,
          definition.versionId,
          period,
        );
        decisionPeriodSet.add(period);
        const filteredSurveillance = (
          periodPlan.surveillancePeriods ?? []
        ).filter(
          (p) =>
            Number.isSafeInteger(p) &&
            p > 0 &&
            p < period &&
            SUPPORTED_PERIOD_SET.has(p),
        );
        filteredSurveillance.forEach((p) => exitSurveillancePeriodSet.add(p));
        for (const code of universeCodes) {
          recordBudget(code, period, periodPlan.requiredBarCount);
          filteredSurveillance.forEach((p) =>
            recordBudget(code, p, DEFAULT_PORTFOLIO_WINDOW_BUDGET),
          );
          for (const [rawCtx, minBars] of Object.entries(
            periodPlan.contextRequirements ?? {},
          )) {
            const ctxPeriod = Number(rawCtx);
            if (Number.isSafeInteger(ctxPeriod) && ctxPeriod > 0) {
              contextPeriodSet.add(ctxPeriod);
              recordBudget(code, ctxPeriod, minBars);
            }
          }
        }
        for (const extReq of periodPlan.externalContextRequirements ?? []) {
          recordExternalTarget(
            resolveExternalRequirementCode(
              this.identityMap,
              extReq.securityId,
              extReq.securityCode,
            ),
            extReq.period,
            extReq.minBars,
            defSources,
          );
        }

        const alphaPlugin = new DecisionFlowAlphaPlugin({
          strategyId,
          flow: periodPlan.flow,
          registry: pluginRegistry,
          evaluationPeriod: period,
          requiredBarCount: periodPlan.requiredBarCount,
          contextRequirements: periodPlan.contextRequirements,
          externalContextRequirements: periodPlan.externalContextRequirements,
          signalKind: periodPlan.signalKind ?? definition.signalKind,
          ruleSnapshot: definition.ruleSnapshot,
          planScope: `${strategyId}${PORTFOLIO_PLAN_SCOPE_SEP}${period}`,
          onSignal: (signal) => {
            this.stepCapture?.alphaSignals.push(signal);
          },
        });

        const flowExitBindings = collectVirtualExitBindings(
          periodPlan.flow,
          pluginRegistry,
        );
        const exitRules = flowExitBindings.map((binding) => binding.rule);
        const externalExitPlugin =
          ExternalFactorPluginLoader.createPortfolioExitPlugin({
            executionMode: DEFAULT_EXIT_EXECUTION_MODE,
            enforceT1: true,
            evaluationPeriod: period,
            surveillancePeriods: filteredSurveillance,
            definitionId: definition.definitionId,
            versionId: definition.versionId,
            rules: exitRules,
            bindings: flowExitBindings,
          });

        const onExitSignal = (
          event: StepCaptureState['exitSignals'][number],
        ) => {
          this.stepCapture?.exitSignals.push(event);
        };
        const priceLevelPlugin = new PriceLevelPositionExitPlugin({
          rules: exitRules,
          executionMode: DEFAULT_EXIT_EXECUTION_MODE,
          enforceT1: true,
          lockoutRule: defaultLockoutRule,
          evaluationPeriod: period,
          onExitSignal,
        });
        const exitPlugins: PositionExitPlugin[] = [];
        if (externalExitPlugin) {
          const composite = new CompositePortfolioExitPlugin({
            externalPlugin: externalExitPlugin,
            ...(exitRules.length > 0 ? { priceLevelPlugin } : {}),
            onExitSignal,
          });
          exitPlugins.push(composite);
          exitPrewarmBindings.push({
            strategyId,
            universeCodeSet: new Set(universeCodes),
            plugin: composite,
          });
        } else {
          exitPlugins.push(priceLevelPlugin);
        }

        const evalTickKind = mapPeriodToPortfolioTickKind(period);
        const exitTicksSet = new Set<EngineTickKind>([evalTickKind]);
        for (const survPeriod of filteredSurveillance) {
          exitTicksSet.add(mapPeriodToPortfolioTickKind(survPeriod));
        }

        strategyConfigs.push({
          strategyId,
          schedule: {
            strategyId,
            decisionTicks: [evalTickKind],
            exitTicks: [...exitTicksSet],
          },
          universeCodes,
          timeSeriesPlugins: [{ plugin: alphaPlugin }],
          optimizer:
            universeCodes.length > 1
              ? new SlotCappedCtaOptimizer({ maxSlots: universeCodes.length })
              : new PassThroughEventOptimizer(),
          exitPlugins,
          exitLockoutRule: defaultLockoutRule,
        });

        this.strategyMetaById.set(strategyId, {
          strategyId,
          definitionId: definition.definitionId,
          versionId: definition.versionId,
          period,
          universeCodes,
          sources: defSources,
          realtimeSources: defRealtimeSources,
          ruleSnapshot: definition.ruleSnapshot,
        });
      }
    }

    const tradableSecurityCodes = [...tradableCodesSet].sort();
    if (tradableSecurityCodes.length === 0 || strategyConfigs.length === 0) {
      this.runtime = null;
      this.hydrationStreamSpecs = Object.freeze([]);
      this.syncHealthState();
      return null;
    }

    const contextEvaluators: readonly ContextBlackboardEvaluator[] =
      options?.contextEvaluatorsOverride !== undefined
        ? options.contextEvaluatorsOverride
        : (ExternalFactorPluginLoader.createPortfolioContextEvaluators({
            securityCodes: tradableSecurityCodes,
          }) as readonly ContextBlackboardEvaluator[]);

    const strategyIds = strategyConfigs.map((cfg) => cfg.strategyId);
    return this.finalizeRuntimeAssembly({
      strategies: strategyConfigs,
      engineOptions: {
        ledger: new PortfolioLedger({
          cashPoolMode: LEDGER_CASH_POOL_SHARED,
          initialCashLi: yuanToLi(this.seedCapitalYuan),
          strategyIds,
          ...(this.t0SecurityCodes.length
            ? { t0SecurityCodes: this.t0SecurityCodes }
            : {}),
        }),
        contextEvaluators,
        lockoutRegistry: new InMemoryRiskLockoutRegistry(),
        arbiter: new PriorityStrategyBudgetArbiter({
          rules: strategyConfigs.map((cfg, idx) => ({
            strategyId: cfg.strategyId,
            priority: strategyConfigs.length - idx,
            maxBudgetRatio: 1,
          })),
        }),
        rebalancer: new PriorityCappedAllocator({
          lotSize: TRADING_LAYER_DEFAULTS.DEFAULT_LOT_SIZE,
          feeEnabled: true,
          slippageRatio: DEFAULT_BROKER_SLIPPAGE_RATIO,
        }),
        broker: new MultiAssetBroker({
          executionMode: DEFAULT_BROKER_EXECUTION_MODE,
          slippageRatio: DEFAULT_BROKER_SLIPPAGE_RATIO,
          lotSize: TRADING_LAYER_DEFAULTS.DEFAULT_LOT_SIZE,
          feeEnabled: true,
          securityMetadata,
        }),
        executionMode: DEFAULT_BROKER_EXECUTION_MODE,
      },
      t0SecurityCodes: this.t0SecurityCodes,
      tradableCodesSet,
      decisionPeriodSet,
      exitSurveillancePeriodSet,
      contextPeriodSet,
      collector,
      exitPrewarmBindings,
    });
  }

  private async assemblePortfolioAssemblyDefinition(
    definition: SignalRegistryDefinition,
    options?: {
      readonly contextEvaluatorsOverride?: readonly ContextBlackboardEvaluator[];
    },
  ): Promise<RealtimePortfolioRuntime> {
    const assemblySpec = definition.executionPlan.portfolioAssembly!;
    const { assemblyId } = assemblySpec;
    const securityMetadata = await this.hydrateSecurityIdentityMap([
      definition,
    ]);
    const universeCodes = resolveDefinitionUniverseCodes(
      definition,
      this.identityMap,
      this.marketDataAdapter?.getIdentityMap(),
    );
    const initialCashLi = yuanToLi(this.seedCapitalYuan);
    const {
      lotSizeBySecurity: configuredLotSizeBySecurity,
      sourcesBySecurity: configuredSourcesBySecurity,
      offenseSecurityCode: configuredOffenseSecurityCode,
      effectiveOptions: effectiveAssemblyOptions,
    } = resolvePortfolioAssemblyOptions(assemblySpec);

    const runtimeSecurityMetadata: Record<
      SecurityCode,
      BrokerSecurityMetadata
    > = {};
    for (const [code, meta] of Object.entries(securityMetadata)) {
      const lotSize = configuredLotSizeBySecurity.get(code);
      runtimeSecurityMetadata[code] =
        lotSize !== undefined ? { ...meta, lotSize } : meta;
    }
    for (const [code, lotSize] of configuredLotSizeBySecurity) {
      if (runtimeSecurityMetadata[code] === undefined) {
        runtimeSecurityMetadata[code] = { lotSize };
      }
    }

    const assemblyResult = ExternalFactorPluginLoader.createPortfolioAssembly({
      assemblyId,
      ...(effectiveAssemblyOptions !== undefined
        ? { options: effectiveAssemblyOptions }
        : {}),
      primitives: PORTFOLIO_ASSEMBLY_PRIMITIVES,
      runtimeOptions: Object.freeze({
        initialCashLi,
        enableSkipTickFastPath: true,
        batchFastMode: false,
        securityMetadata: runtimeSecurityMetadata,
        ...(configuredLotSizeBySecurity.size > 0
          ? {
              lotSizeBySecurity: Object.fromEntries(
                configuredLotSizeBySecurity,
              ),
            }
          : {}),
        t0SecurityCodes: this.t0SecurityCodes,
        universeCodes,
        executionMode: DEFAULT_BROKER_EXECUTION_MODE,
        slippageRatio: DEFAULT_BROKER_SLIPPAGE_RATIO,
        lotSize: TRADING_LAYER_DEFAULTS.DEFAULT_LOT_SIZE,
        feeEnabled: true,
      }),
    });
    if (!assemblyResult) {
      throw new Error(
        `External portfolio assembly '${assemblyId}' could not be resolved`,
      );
    }

    const rawEngineOptions =
      assemblyResult.engineOptions as Partial<PortfolioEngineOptions>;
    const rawStrategies = rawEngineOptions.strategies;
    if (!Array.isArray(rawStrategies) || rawStrategies.length === 0) {
      throw new Error(
        `External portfolio assembly '${assemblyId}' returned empty or invalid engineOptions.strategies`,
      );
    }
    const effectiveLotSizeBySecurity = mergeValidatedLotSizeMaps(
      assemblyResult.lotSizeBySecurity as
        | SecurityLotSizeMap
        | Readonly<Record<string, number>>
        | undefined,
      rawEngineOptions.lotSizeBySecurity,
      configuredLotSizeBySecurity,
    );

    const exitPrewarmBindings = assemblyResult.exitPrewarmBindings ?? [];
    const contextEvaluators: readonly ContextBlackboardEvaluator[] =
      options?.contextEvaluatorsOverride ??
      rawEngineOptions.contextEvaluators ??
      [];
    if (configuredOffenseSecurityCode !== undefined) {
      assertAssemblyIncludesOffenseSecurity({
        assemblyId,
        offenseSecurityCode: configuredOffenseSecurityCode,
        strategies: rawStrategies,
        exitPrewarmBindings,
        contextEvaluators:
          options?.contextEvaluatorsOverride === undefined
            ? contextEvaluators
            : [],
      });
    }
    const extraCodes = [
      ...(assemblyResult.externalContextTargets ?? []).map(
        (t) => t.securityCode,
      ),
      ...rawStrategies.flatMap((cfg) => cfg.universeCodes ?? []),
    ];
    if (extraCodes.length > 0)
      await this.hydrateSecurityIdentityMap([], extraCodes);

    const setup = buildPortfolioAssemblySetup(
      {
        assemblyId,
        definition,
        universeCodes,
        initialCashLi,
        hostT0SecurityCodes: this.t0SecurityCodes,
        configuredSourcesBySecurity,
        strategyMetaById: this.strategyMetaById,
        authoritativeRealtimeSourcesBySecurity:
          this.authoritativeRealtimeSourcesBySecurity,
      },
      {
        rawStrategies,
        rawEngineOptions,
        tradableWindowBudgets: assemblyResult.tradableWindowBudgets,
        externalContextTargets: assemblyResult.externalContextTargets,
        assemblyT0SecurityCodes: assemblyResult.t0SecurityCodes,
        contextEvaluators,
        wrapExitPlugin: (p) =>
          wrapExitPluginForSignalCapture(p, () => this.stepCapture),
      },
    );

    return this.finalizeRuntimeAssembly({
      ...setup,
      ...(effectiveLotSizeBySecurity.size > 0
        ? { lotSizeBySecurity: effectiveLotSizeBySecurity }
        : {}),
      exitPrewarmBindings: exitPrewarmBindings
        .filter((b) => typeof b.plugin?.onPrewarmBar === 'function')
        .map((b) => ({
          strategyId: b.strategyId,
          universeCodeSet: new Set<SecurityCode>(b.universeCodes),
          plugin: b.plugin,
        })),
    });
  }

  private finalizeRuntimeAssembly(params: {
    readonly strategies: readonly RegisteredStrategyConfig[];
    readonly engineOptions: Partial<PortfolioEngineOptions>;
    readonly t0SecurityCodes: readonly SecurityCode[];
    readonly lotSizeBySecurity?: SecurityLotSizeMap;
    readonly tradableCodesSet: ReadonlySet<SecurityCode>;
    readonly decisionPeriodSet: ReadonlySet<number>;
    readonly exitSurveillancePeriodSet: ReadonlySet<number>;
    readonly contextPeriodSet: Set<number>;
    readonly expectedTradableCodesByPeriod?: Readonly<
      Record<number, readonly SecurityCode[]>
    >;
    readonly collector: ReturnType<typeof createStreamMetaCollector>;
    readonly exitPrewarmBindings: readonly ExitPrewarmBinding[];
  }): RealtimePortfolioRuntime {
    const tradableSecurityCodes = [...params.tradableCodesSet].sort();
    const { engineOptions: eo, exitPrewarmBindings, collector } = params;
    if (
      eo.contextEvaluators?.length &&
      !params.decisionPeriodSet.has(DAILY_PERIOD)
    ) {
      params.contextPeriodSet.add(DAILY_PERIOD);
      for (const code of tradableSecurityCodes) {
        collector.recordBudget(
          code,
          DAILY_PERIOD,
          DEFAULT_PORTFOLIO_WINDOW_BUDGET,
        );
      }
    }
    const contextSecurityCodes = collector.resolveContextSecurityCodes(
      params.tradableCodesSet,
    );
    const externalContextTargets = collector.getExternalContextTargets();
    const decisionPeriods = [...params.decisionPeriodSet].sort((a, b) => a - b);
    const exitSurveillancePeriods = [...params.exitSurveillancePeriodSet]
      .filter((p) => !params.decisionPeriodSet.has(p))
      .sort((a, b) => a - b);
    const contextPeriods = [...params.contextPeriodSet]
      .filter(
        (p) =>
          !params.decisionPeriodSet.has(p) &&
          !params.exitSurveillancePeriodSet.has(p),
      )
      .sort((a, b) => a - b);

    this.lockoutRegistry =
      eo.lockoutRegistry ?? new InMemoryRiskLockoutRegistry();
    this.runtime = new RealtimePortfolioRuntime({
      strategies: params.strategies.map((cfg) =>
        cfg.rebalancer
          ? {
              ...cfg,
              rebalancer: wrapRebalancerForOrderCapture(
                cfg.rebalancer,
                () => this.stepCapture,
              ),
            }
          : cfg,
      ),
      ledger: eo.ledger,
      ledgerOptions: eo.ledger ? undefined : eo.ledgerOptions,
      t0SecurityCodes: params.t0SecurityCodes.length
        ? params.t0SecurityCodes
        : undefined,
      contextEvaluators: eo.contextEvaluators?.length
        ? eo.contextEvaluators
        : undefined,
      lockoutRegistry: this.lockoutRegistry,
      arbiter: eo.arbiter,
      arbiterOptions: eo.arbiterOptions,
      exitStateStore: eo.exitStateStore,
      rebalancer: wrapRebalancerForOrderCapture(
        eo.rebalancer ?? new TargetWeightDiffRebalancer(),
        () => this.stepCapture,
      ),
      broker: eo.broker,
      brokerOptions: eo.brokerOptions,
      lotSizeBySecurity:
        params.lotSizeBySecurity && params.lotSizeBySecurity.size > 0
          ? params.lotSizeBySecurity
          : undefined,
      executionMode: eo.executionMode ?? DEFAULT_BROKER_EXECUTION_MODE,
      enableSkipTickFastPath: true,
      batchFastMode: false,
      tradableSecurityCodes,
      contextSecurityCodes: contextSecurityCodes.length
        ? contextSecurityCodes
        : undefined,
      externalContextTargets: externalContextTargets.length
        ? externalContextTargets
        : undefined,
      decisionPeriods,
      exitSurveillancePeriods: exitSurveillancePeriods.length
        ? exitSurveillancePeriods
        : undefined,
      contextPeriods: contextPeriods.length ? contextPeriods : undefined,
      expectedTradableCodesByPeriod: params.expectedTradableCodesByPeriod,
      windowBudgetBySecurityAndPeriod: collector.windowBudgetByStream,
      onBeforeStep: (info) => this.handleBeforeStepCompletenessCheck(info),
      onPrewarmBar: exitPrewarmBindings.length
        ? (ev) =>
            exitPrewarmBindings.forEach((b) => {
              if (b.universeCodeSet.has(ev.securityCode)) {
                b.plugin.onPrewarmBar?.(
                  b.strategyId,
                  ev.securityCode,
                  ev.bar,
                  ev.period,
                );
              }
            })
        : undefined,
    });
    this.hydrationStreamSpecs = Object.freeze(
      buildHydrationStreamSpecs(
        this.identityMap,
        tradableSecurityCodes,
        decisionPeriods,
        exitSurveillancePeriods,
        contextPeriods,
        externalContextTargets,
        collector,
      ),
    );
    this.syncHealthState();
    return this.runtime;
  }

  /**
   * G-03 跨标的切片齐套性门禁：进入结算步前校验当前步活跃标的池（universeCodes）是否齐套；
   * 存在未到齐标的时显式记录告警日志并更新诊断状态（绝不无声顺延），不阻断既有合法跳过场景。
   */
  private handleBeforeStepCompletenessCheck(
    info: RealtimeBeforeStepInfo,
  ): void {
    if (info.missingCodes.length === 0) {
      return;
    }
    const record: PortfolioIncompleteSliceRecord = Object.freeze({
      effectiveTime: info.effectiveTime.toISOString(),
      tickKind: info.tickKind,
      expectedCodes: Object.freeze([...info.expectedCodes]),
      arrivedCodes: Object.freeze([...info.arrivedCodes]),
      missingCodes: Object.freeze([...info.missingCodes]),
    });
    this.incompleteSliceCount += 1;
    this.lastIncompleteSlice = record;
    this.logger.warn(
      {
        code: 'portfolio_slice_incomplete_bars',
        mode: this.mode,
        ...record,
        incompleteSliceCount: this.incompleteSliceCount,
      },
      `portfolio step entering with missing universe bars: [${record.missingCodes.join(', ')}]`,
    );
  }

  onRegistryUpdated(snapshot: SignalRegistrySnapshot): void {
    this.lastSnapshotGeneration = snapshot.generation;
    if (this.runtime === null && snapshot.definitions.size > 0) {
      void this.assembleFromRegistry(snapshot);
    }
  }

  async hydrateRuntime(
    input: RealtimeHydrationInput,
  ): Promise<RealtimeHydrationSummary | null> {
    if (!this.runtime) {
      return null;
    }

    const prevCapture = this.stepCapture;
    this.stepCapture = null;
    try {
      const summary = await this.runtime.hydrate(input);
      this.priorDeferredSellKeys = new Set(
        this.runtime
          .getDeferredSellOrders()
          .map((d) =>
            buildDeferredSellKey(d.order.strategyId, d.order.securityCode),
          ),
      );
      this.lastHydratedAt = this.clock.now().toISOString();
      this.lastFailureCode = null;
      const stats = this.runtime.getRuntimeStats();
      if (stats.pendingBucketCount > 0 && this.flushGraceMs > 0) {
        const lastEffective = extractMaxIntradayEffectiveMs(
          input.intradayMinuteEvents,
        );
        if (lastEffective !== null) {
          this.pendingEffectiveMsQueue.add(lastEffective);
          this.scheduleFlushTimerIfNeeded();
        }
      }
      this.syncHealthState();
      return summary;
    } finally {
      this.stepCapture = prevCapture;
    }
  }

  recordHydrationDiagnostics(input: {
    readonly reconciliationMismatchCount: number;
    readonly lastFailureCode: string | null;
  }): void {
    this.reconciliationMismatchCount = input.reconciliationMismatchCount;
    this.lastFailureCode = input.lastFailureCode;
    this.syncHealthState();
  }

  async onMinuteCandleTrigger(
    input: RealtimePortfolioTriggerInput,
  ): Promise<RealtimePortfolioDecisionOutput | null> {
    if (this.mode === PORTFOLIO_MODE_OFF || this.runtime === null) {
      return null;
    }

    const securityCode = this.resolveBoundarySecurityCode(
      input.trigger.securityId,
      input.sealedBar,
    );
    if (!securityCode) {
      return null;
    }

    const allowedSources =
      this.authoritativeRealtimeSourcesBySecurity.get(securityCode);
    if (
      allowedSources !== undefined &&
      !allowedSources.has(input.trigger.source)
    ) {
      return null;
    }

    const barTimestampMs = input.trigger.timestamp.getTime();
    const effectiveMs = availabilityKey({
      period: MINUTE_PERIOD,
      timestamp: input.trigger.timestamp,
    }).getTime();
    const hasValidSealedBar =
      input.sealedBar != null &&
      typeof input.sealedBar.open === 'number' &&
      Number.isFinite(input.sealedBar.open);
    if (
      input.trigger.outcome === TRIGGER_OUTCOME_SEALED &&
      !hasValidSealedBar
    ) {
      this.logger.warn(
        `skipping sealed minute trigger with missing/invalid bar securityId=${input.trigger.securityId} source=${input.trigger.source}`,
      );
      return null;
    }

    const isSealed =
      input.trigger.outcome === TRIGGER_OUTCOME_SEALED && hasValidSealedBar;

    const cleanBar: StrategyBar = isSealed
      ? stripSecurityIdFromBar(input.sealedBar!, securityCode)
      : createDiscardedMinuteBar(
          securityCode,
          input.trigger.source,
          input.trigger.timestamp,
        );

    const minuteEvent: RealtimeMinuteBarEvent = {
      securityCode,
      bar: cleanBar,
      barTimestampMs,
      effectiveMs,
      status: isSealed
        ? REALTIME_BAR_STATUS_CLOSED
        : REALTIME_BAR_STATUS_DISCARDED,
    };

    const prevStats = this.runtime.getRuntimeStats();
    const captured = createStepCaptureState();
    this.stepCapture = captured;
    let ingestResult: Awaited<
      ReturnType<RealtimePortfolioRuntime['ingestMinuteBar']>
    >;
    try {
      ingestResult = await this.runtime.ingestMinuteBar(minuteEvent);
    } finally {
      this.stepCapture = null;
    }

    const afterStats = this.runtime.getRuntimeStats();
    this.syncFlushGuard(prevStats, afterStats, effectiveMs);
    this.syncHealthState();

    const output: RealtimePortfolioDecisionOutput = Object.freeze({
      mode: this.mode,
      trigger: Object.freeze({
        securityId: input.trigger.securityId,
        securityCode,
        source: input.trigger.source,
        barTimestampMs,
        effectiveMs,
        outcome: input.trigger.outcome,
      }),
      ingestStatus: ingestResult.status,
      ...this.buildStepPayload(
        ingestResult.steps,
        captured,
        input.trigger.source,
      ),
    });

    if (this.mode === PORTFOLIO_MODE_SHADOW) {
      if (
        ingestResult.steps.length > 0 ||
        captured.alphaSignals.length > 0 ||
        captured.exitSignals.length > 0
      ) {
        this.logPortfolioStepAudit(AUDIT_LOG_CODE_SHADOW_STEP, output);
      }
      return output;
    }

    if (ingestResult.steps.length > 0) {
      this.logPortfolioStepAudit(AUDIT_LOG_CODE_LIVE_STEP, output);
    }
    if (this.decisionSink) {
      await this.decisionSink.onDecision(output);
    }
    return output;
  }

  async flushUpTo(
    targetEffectiveMs: number,
  ): Promise<RealtimePortfolioFlushOutput | null> {
    if (this.mode === PORTFOLIO_MODE_OFF || this.destroyed) {
      return null;
    }

    return this.runtimeMutex.run(async () => {
      if (this.destroyed || this.runtime === null) {
        return null;
      }

      const beforeStats = this.runtime.getRuntimeStats();
      if (beforeStats.pendingBucketCount === 0) {
        this.pendingEffectiveMsQueue.clear();
        this.clearFlushTimer();
        return null;
      }

      const captured = createStepCaptureState();
      this.stepCapture = captured;
      let flushResult: Awaited<
        ReturnType<RealtimePortfolioRuntime['flushUpTo']>
      >;
      try {
        flushResult = await this.runtime.flushUpTo(targetEffectiveMs);
      } finally {
        this.stepCapture = null;
      }

      const afterStats = this.runtime.getRuntimeStats();
      this.prunePendingEffectiveQueue(
        afterStats.lastCommittedEffectiveMs,
        targetEffectiveMs,
      );
      if (afterStats.pendingBucketCount === 0) {
        this.pendingEffectiveMsQueue.clear();
        this.clearFlushTimer();
      } else {
        this.scheduleFlushTimerIfNeeded();
      }
      this.syncHealthState();

      const payload = this.buildStepPayload(
        flushResult.steps,
        captured,
        undefined,
      );
      const output: RealtimePortfolioFlushOutput = Object.freeze({
        mode: this.mode,
        targetEffectiveMs,
        flushedBucketCount: flushResult.flushedBucketCount,
        ...payload,
      });

      this.logger.warn(
        {
          code: 'portfolio_cross_section_flushed',
          mode: this.mode,
          targetEffectiveMs,
          flushedBucketCount: flushResult.flushedBucketCount,
          stepCount: flushResult.steps.length,
          intentCount: countStepIntents(flushResult.steps),
          fillCount: payload.fills.length,
          rejectionCount: payload.rejections.length,
          exitEventCount: captured.exitSignals.length,
        },
        'forced cross-section flushUpTo executed after grace timeout',
      );

      if (this.mode === PORTFOLIO_MODE_ON) {
        if (this.decisionSink) await this.decisionSink.onDecision(output);
        await this.persistFlushCandidatesIfLive(payload.candidates);
      }

      return output;
    });
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    this.clearFlushTimer();
    this.pendingEffectiveMsQueue.clear();
  }

  private buildStepPayload(
    steps: readonly Parameters<
      typeof mapStepsToCandidates
    >[0]['steps'][number][],
    captured: StepCaptureState,
    triggerSource: StrategyRealtimeSource | undefined,
  ) {
    return {
      steps,
      alphaSignals: captured.alphaSignals,
      exitSignals: captured.exitSignals,
      fills: Object.freeze(steps.flatMap((s) => s.fills)),
      rejections: Object.freeze(steps.flatMap((s) => s.rejections)),
      candidates: this.mapLiveStepCandidates(steps, captured, triggerSource),
    };
  }

  private mapLiveStepCandidates(
    steps: readonly Parameters<
      typeof mapStepsToCandidates
    >[0]['steps'][number][],
    captured: StepCaptureState,
    triggerSource: StrategyRealtimeSource | undefined,
  ): readonly ShadowStrategyCandidate[] {
    if (this.mode !== PORTFOLIO_MODE_ON) return Object.freeze([]);
    const mapped = mapStepsToCandidates({
      steps,
      captured,
      triggerSource,
      context: {
        mode: this.mode,
        executionMode: this.runtime?.executionMode,
        lotSizeBySecurity:
          this.runtime?.getLotSizeBySecurity() ??
          new Map<SecurityCode, number>(),
        identityMap: this.identityMap,
        strategyMetaById: this.strategyMetaById,
        lockoutRegistry: this.lockoutRegistry,
        priorDeferredSellKeys: this.priorDeferredSellKeys,
      },
    });
    this.priorDeferredSellKeys = mapped.nextDeferredSellKeys;
    return mapped.candidates;
  }

  private async persistFlushCandidatesIfLive(
    candidates: readonly ShadowStrategyCandidate[],
  ): Promise<void> {
    if (
      this.mode !== PORTFOLIO_MODE_ON ||
      candidates.length === 0 ||
      !this.persistence
    )
      return;
    const results =
      candidates.length > 1 &&
      typeof this.persistence.persistBatch === 'function'
        ? await this.persistence.persistBatch(candidates)
        : await Promise.all(
            candidates.map((c) => this.persistence!.persist(c)),
          );
    const created = results.filter((r) => r.alertEventId !== null);
    if (created.length > 0)
      await this.persistence.publishGroupedDeliveries(created);
  }

  private syncFlushGuard(
    prevStats: RealtimeRuntimeStats,
    afterStats: RealtimeRuntimeStats,
    observedEffectiveMs: number,
  ): void {
    if (this.destroyed) {
      this.clearFlushTimer();
      return;
    }
    this.prunePendingEffectiveQueue(afterStats.lastCommittedEffectiveMs, null);
    if (afterStats.pendingBucketCount === 0) {
      this.pendingEffectiveMsQueue.clear();
      this.clearFlushTimer();
      return;
    }
    if (
      afterStats.pendingEventCount > prevStats.pendingEventCount ||
      this.pendingEffectiveMsQueue.size === 0
    ) {
      this.pendingEffectiveMsQueue.add(observedEffectiveMs);
    }
    this.scheduleFlushTimerIfNeeded();
  }

  private scheduleFlushTimerIfNeeded(): void {
    if (
      this.destroyed ||
      this.flushGraceMs <= 0 ||
      this.flushTimer !== null ||
      this.pendingEffectiveMsQueue.size === 0
    ) {
      return;
    }
    const targetEffectiveMs = Math.min(...this.pendingEffectiveMsQueue);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (this.destroyed) return;
      void this.flushUpTo(targetEffectiveMs).catch((error) => {
        this.logger.error(
          {
            code: 'portfolio_cross_section_flush_failed',
            targetEffectiveMs,
            error: error instanceof Error ? error.message : String(error),
          },
          'forced cross-section flushUpTo failed',
        );
      });
    }, this.flushGraceMs);
  }

  private clearFlushTimer(): void {
    if (this.flushTimer !== null) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
  }

  private prunePendingEffectiveQueue(
    lastCommittedEffectiveMs: number | null,
    flushedUpToMs: number | null,
  ): void {
    for (const ms of this.pendingEffectiveMsQueue) {
      if (
        (lastCommittedEffectiveMs !== null && ms <= lastCommittedEffectiveMs) ||
        (flushedUpToMs !== null && ms <= flushedUpToMs)
      ) {
        this.pendingEffectiveMsQueue.delete(ms);
      }
    }
  }

  private syncHealthState(): void {
    if (this.mode === PORTFOLIO_MODE_OFF) {
      return;
    }
    const stats = this.runtime?.getRuntimeStats() ?? null;
    const fillCount = this.runtime?.getAllFills().length ?? 0;
    this.healthState.recordPortfolioState({
      mode: this.mode,
      hydrated: stats?.hydrated ?? false,
      stepCount: stats?.stepCount ?? 0,
      fillCount,
      duplicateCount: stats?.duplicateCount ?? 0,
      outOfOrderCount: stats?.outOfOrderCount ?? 0,
      activeLockoutCount: stats?.activeLockoutCount ?? 0,
      hasPendingNextBarBatch: stats?.hasPendingNextBarBatch ?? false,
      reconciliationMismatchCount: this.reconciliationMismatchCount,
      incompleteSliceCount: this.incompleteSliceCount,
      lastIncompleteSlice: this.lastIncompleteSlice,
      lastHydratedAt: this.lastHydratedAt,
      lastFailureCode: this.lastFailureCode,
    });
  }

  private async hydrateSecurityIdentityMap(
    definitions: readonly SignalRegistryDefinition[],
    extraCodes: readonly SecurityCode[] = [],
  ): Promise<Record<SecurityCode, BrokerSecurityMetadata>> {
    const metadata: Record<SecurityCode, BrokerSecurityMetadata> = {};
    const { idList, codeList } = collectIdentityLookupTargets(
      definitions,
      extraCodes,
      this.identityMap,
    );
    const where = [
      ...(idList.length > 0 ? [{ id: In(idList) }] : []),
      ...(codeList.length > 0 ? [{ code: In(codeList) }] : []),
    ];
    if (this.securityRepository && where.length > 0) {
      for (const row of await this.securityRepository.find({ where })) {
        this.identityMap.register(row.id, row.code);
        this.marketDataAdapter?.getIdentityMap().register(row.id, row.code);
        if (row.name) metadata[row.code] = { name: row.name };
      }
    }
    syncIdentityMapFromDefinitions(
      definitions,
      extraCodes,
      this.identityMap,
      this.marketDataAdapter?.getIdentityMap(),
      metadata,
    );
    return metadata;
  }

  private resolveBoundarySecurityCode(
    securityId: number,
    sealedBar: StrategyBar | null,
  ): SecurityCode | null {
    const fromSelf = this.identityMap.findCode(securityId);
    if (fromSelf) return fromSelf;
    const candidate =
      this.marketDataAdapter?.getIdentityMap().findCode(securityId) ??
      sealedBar?.securityCode;
    if (!candidate) return null;
    this.identityMap.register(securityId, candidate);
    return this.identityMap.requireCode(securityId);
  }

  private logPortfolioStepAudit(
    code: string,
    output: RealtimePortfolioDecisionOutput,
  ): void {
    this.logger.log(
      buildPortfolioStepAuditPayload(code, this.lastSnapshotGeneration, output),
      'portfolio runtime step audited',
    );
  }
}
