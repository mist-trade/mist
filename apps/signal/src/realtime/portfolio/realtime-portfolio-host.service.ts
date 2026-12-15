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
  buildPortfolioAlertDedupeKeyV1,
  DEFAULT_PORTFOLIO_ID,
  PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
  PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
  PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
  PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
  PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
  PORTFOLIO_ALERT_CONTRACT_VERSION,
  PORTFOLIO_ALERT_SETTLEMENT_INTRADAY_ENTRY,
  PORTFOLIO_ALERT_SETTLEMENT_INTRADAY_EXIT,
  PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION,
  PORTFOLIO_ALERT_SIDE_BUY,
  PORTFOLIO_ALERT_SIDE_SELL,
  portfolioSignalTypeForCategory,
  type PortfolioAlertAccountSnapshotV1,
  type PortfolioAlertEventCategory,
  type PortfolioAlertExecutionMode,
  type PortfolioAlertPayloadV1,
  type PortfolioAlertSettlementSource,
  type PortfolioAlertSide,
} from '@app/contracts';
import {
  resolveRealtimeStrategyMode,
  type RealtimeStrategyMode,
} from '@app/config';
import {
  CanonicalDataError,
  resolveSegments,
  SecurityIdentityMap,
  type SplicePolicy,
  type StrategyBar,
  type StrategyMarketSource,
  type StrategyRealtimeSource,
} from '@app/market-data';
import {
  CompositePortfolioExitPlugin,
  CrossSectionalWeightOptimizer,
  DecisionFlowAlphaPlugin,
  encodeEntryAnchorEnvelopeJson,
  encodeStrategySecurityKey,
  InMemoryExitStateStore,
  InMemoryRiskLockoutRegistry,
  MultiAssetBroker,
  PassThroughEventOptimizer,
  PortfolioLedger,
  PriceLevelPositionExitPlugin,
  PriorityCappedAllocator,
  PriorityStrategyBudgetArbiter,
  RealtimePortfolioRuntime,
  seriesLookupKey,
  SHARED_CASH_POOL_KEY,
  SlotCappedCtaOptimizer,
  TargetWeightDiffRebalancer,
  type BrokerFillRecord,
  type BrokerRejectionRecord,
  type BrokerSecurityMetadata,
  type ContextBlackboardEvaluator,
  type DecisionFlowCapturedSignal,
  type EngineTickKind,
  type LogicalPositionState,
  type OrderRequest,
  type PlanSellOrdersInput,
  type PortfolioEngineOptions,
  type PortfolioExitSignalEvent,
  type PortfolioLedgerSnapshot,
  type PortfolioRebalancer,
  type PortfolioStepResult,
  type PositionExitEvaluationInput,
  type PositionExitEvaluationResult,
  type PositionExitPlugin,
  type RealtimeExternalContextTarget,
  type RealtimeHydrationInput,
  type RealtimeHydrationSummary,
  type RealtimeMinuteBarEvent,
  type RealtimeRuntimeStats,
  type RegisteredStrategyConfig,
  type RiskLockoutRule,
  type SecurityCode,
  type SecurityLotSizeMap,
  type StrategyId,
  type TargetIntent,
} from '@app/portfolio-engine';
import { Security } from '@app/shared-data';
import type { ShadowStrategyCandidate } from '@app/signal';
import {
  availabilityKey,
  CanonicalPolicyLoader,
  collectVirtualExitBindings,
  ensureStandardPluginsRegistered,
  ExternalFactorPluginLoader,
  InMemoryFactorPluginRegistry,
  liToYuan,
  REALTIME_STRATEGY_PERIODS,
  TRADING_LAYER_DEFAULTS,
  yuanToLi,
} from '@app/strategy';
import { normalizeSecurityCode } from '@app/utils';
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
  ACTION_BUY,
  ACTION_SELL,
  CONFIG_KEY_FLUSH_GRACE_MS,
  CONFIG_KEY_SEED_CAPITAL_YUAN,
  CONFIG_KEY_STRATEGY_MODE,
  CONFIG_KEY_T0_SECURITY_CODES,
  DAILY_PERIOD,
  DECISION_STATUS_EMITTED,
  DEFAULT_BROKER_EXECUTION_MODE,
  DEFAULT_BROKER_SLIPPAGE_RATIO,
  DEFAULT_EXIT_EXECUTION_MODE,
  DEFAULT_EXIT_LOCKOUT_KIND,
  DEFAULT_EXIT_LOCKOUT_REASON,
  DEFAULT_PORTFOLIO_WINDOW_BUDGET,
  DEFAULT_REALTIME_PORTFOLIO_FLUSH_GRACE_MS,
  DEFAULT_REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN,
  DEFAULT_REALTIME_SOURCE,
  DEFERRED_SELL_KEY_SEP,
  FALLBACK_RISK_EXIT_KIND,
  FALLBACK_RISK_EXIT_REASON,
  FIVE_MIN_PERIOD,
  INTENT_SOURCE_RISK_EXIT,
  MINUTE_PERIOD,
  MS_PER_MINUTE,
  PORTFOLIO_MODE_OFF,
  PORTFOLIO_MODE_ON,
  PORTFOLIO_MODE_SHADOW,
  PORTFOLIO_PLAN_SCOPE_SEP,
  PORTFOLIO_STRATEGY_ID_PERIOD_SEP,
  PORTFOLIO_STRATEGY_ID_PREFIX,
  PORTFOLIO_STRATEGY_ID_VERSION_SEP,
  REALTIME_BAR_STATUS_CLOSED,
  REALTIME_BAR_STATUS_DISCARDED,
  REALTIME_SOURCE_QMT,
  REALTIME_SOURCE_TDX,
  SHANGHAI_MIDNIGHT_OFFSET_SUFFIX,
  SIGNAL_KIND_ENTRY,
  SIGNAL_KIND_EXIT,
  STRATEGY_BAR_TYPE_COMPLETE,
  STRATEGY_BAR_TYPE_INCOMPLETE,
  THIRTY_MIN_PERIOD,
  TICK_KIND_BAR_CLOSE_30M,
  TICK_KIND_BAR_CLOSE_5M,
  TICK_KIND_MARKET_CLOSE_1500,
  TRIGGER_OUTCOME_SEALED,
  ZERO_QUANTITY_TEXT,
} from './realtime-portfolio.constants';
import {
  SIGNAL_PORTFOLIO_DECISION_SINK,
  type PortfolioHydrationStreamSpec,
  type RealtimePortfolioDecisionOutput,
  type RealtimePortfolioDecisionSink,
  type RealtimePortfolioFlushOutput,
  type RealtimePortfolioTriggerInput,
  type RealtimePortfolioTriggerPort,
} from './realtime-portfolio-host.types';
import {
  SIGNAL_CLOCK,
  SYSTEM_SIGNAL_CLOCK,
  type SignalClock,
} from './signal-clock';

const SUPPORTED_PERIOD_SET: ReadonlySet<number> = new Set<number>(
  REALTIME_STRATEGY_PERIODS,
);
const LEDGER_CASH_POOL_SHARED = 'SHARED_POOL' as const;
const AUDIT_LOG_CODE_SHADOW_STEP = 'portfolio_shadow_step';
const AUDIT_LOG_CODE_LIVE_STEP = 'portfolio_live_step';
const A_SHARE_QUALIFIED_CODE_PATTERN = /^\d{6}\.(?:SH|SZ|BJ)$/;
const BROAD_INDEX_PROXY_CODES: ReadonlySet<string> = new Set(['000001.SH']);
const CAPITAL_RATIO_MIN = 0;
const CAPITAL_RATIO_MAX = 1;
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

interface RegisteredStrategyMetadata {
  readonly strategyId: StrategyId;
  readonly definitionId: number;
  readonly versionId: number;
  readonly period: number;
  readonly universeCodes: readonly SecurityCode[];
  readonly sources: readonly StrategyMarketSource[];
  readonly realtimeSources: readonly StrategyRealtimeSource[];
  readonly ruleSnapshot: Readonly<Record<string, unknown>>;
}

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

interface CapturedSellPlan {
  readonly effectiveMs: number;
  readonly rebalancer: PortfolioRebalancer;
  readonly input: PlanSellOrdersInput;
  readonly sellOrders: readonly OrderRequest[];
}

interface StepCaptureState {
  readonly alphaSignals: DecisionFlowCapturedSignal[];
  readonly exitSignals: PortfolioExitSignalEvent[];
  readonly barCloseByKey: Map<string, number>;
  readonly sellPlans: CapturedSellPlan[];
  readonly directPlannedBuyKeys: Set<string>;
}

interface PlannedOrderPreview {
  readonly side: PortfolioAlertSide;
  readonly estimatedShares?: number;
  readonly estimatedAmountLi?: bigint;
  readonly estimatedCapitalRatio?: number;
}

/**
 * `apps/signal` 实时组合运行时宿主服务：
 * - 严格在 `apps/signal` 边界持有 `SecurityIdentityMap`，执行 `securityId <-> securityCode` 翻译；
 * - 装配 `[0]..[7]` 全栈 `RealtimePortfolioRuntime`（锁定 `batchFastMode: false`、`enableSkipTickFastPath: true`）；
 * - 接收 `1m`（`sealed` / `discarded`）触发流，维护有界横截面超时 `flushUpTo` 守卫并在销毁时清理句柄；
 * - 按 `REALTIME_STRATEGY_MODE`（`off` / `shadow` / `on`）隔离审计日志、决策输出端口与健康观测。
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

  private stepCapture: StepCaptureState | null = null;

  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private destroyed = false;
  private lastHydratedAt: string | null = null;
  private reconciliationMismatchCount = 0;
  private lastFailureCode: string | null = null;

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

  getFlushGraceMs(): number {
    return this.flushGraceMs;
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
      const universeCodes = this.resolveDefinitionUniverseCodes(definition);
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
          (survPeriod) =>
            Number.isSafeInteger(survPeriod) &&
            survPeriod > 0 &&
            survPeriod < period &&
            SUPPORTED_PERIOD_SET.has(survPeriod),
        );
        for (const survPeriod of filteredSurveillance) {
          exitSurveillancePeriodSet.add(survPeriod);
        }

        for (const code of universeCodes) {
          recordBudget(code, period, periodPlan.requiredBarCount);
          for (const survPeriod of filteredSurveillance) {
            recordBudget(code, survPeriod, DEFAULT_PORTFOLIO_WINDOW_BUDGET);
          }
          for (const [rawCtxPeriod, minBars] of Object.entries(
            periodPlan.contextRequirements ?? {},
          )) {
            const ctxPeriod = Number(rawCtxPeriod);
            if (Number.isSafeInteger(ctxPeriod) && ctxPeriod > 0) {
              contextPeriodSet.add(ctxPeriod);
              recordBudget(code, ctxPeriod, minBars);
            }
          }
        }

        for (const extReq of periodPlan.externalContextRequirements ?? []) {
          const extCode = this.resolveExternalRequirementCode(
            extReq.securityId,
            extReq.securityCode,
          );
          recordExternalTarget(
            extCode,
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

        const priceLevelPlugin = new PriceLevelPositionExitPlugin({
          rules: exitRules,
          executionMode: DEFAULT_EXIT_EXECUTION_MODE,
          enforceT1: true,
          lockoutRule: defaultLockoutRule,
          evaluationPeriod: period,
          onExitSignal: (event) => {
            this.stepCapture?.exitSignals.push(event);
          },
        });

        const exitPlugins: PositionExitPlugin[] = [];
        if (externalExitPlugin) {
          const composite = new CompositePortfolioExitPlugin({
            externalPlugin: externalExitPlugin,
            ...(exitRules.length > 0 ? { priceLevelPlugin } : {}),
            onExitSignal: (event) => {
              this.stepCapture?.exitSignals.push(event);
            },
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
    const { assemblyId, options: assemblyOptions } =
      definition.executionPlan.portfolioAssembly!;
    const securityMetadata = await this.hydrateSecurityIdentityMap([
      definition,
    ]);
    const universeCodes = this.resolveDefinitionUniverseCodes(definition);
    const initialCashLi = yuanToLi(this.seedCapitalYuan);
    const configuredLotSizeBySecurity = parseLotSizeBySecurityOption(
      assemblyOptions?.lotSizeBySecurity,
    );
    if (
      assemblyOptions?.offenseSecurityCode !== undefined &&
      (typeof assemblyOptions.offenseSecurityCode !== 'string' ||
        assemblyOptions.offenseSecurityCode.trim().length === 0)
    ) {
      throw new Error(
        `External portfolio assembly '${assemblyId}' has invalid options.offenseSecurityCode: ${JSON.stringify(assemblyOptions.offenseSecurityCode)}`,
      );
    }
    const configuredOffenseSecurityCode =
      typeof assemblyOptions?.offenseSecurityCode === 'string'
        ? assemblyOptions.offenseSecurityCode.trim()
        : undefined;
    const effectiveAssemblyOptions =
      configuredOffenseSecurityCode !== undefined &&
      assemblyOptions !== undefined
        ? Object.freeze({
            ...assemblyOptions,
            offenseSecurityCode: configuredOffenseSecurityCode,
          })
        : assemblyOptions;
    const configuredSourcesBySecurity = parseSourcesBySecurityOption(
      assemblyOptions?.sourcesBySecurity,
    );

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
    const effectiveLotSizeBySecurity = mergeLotSizeMaps(
      parseLotSizeBySecurityOption(assemblyResult.lotSizeBySecurity),
      parseLotSizeBySecurityOption(rawEngineOptions.lotSizeBySecurity),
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
    const strategies: readonly RegisteredStrategyConfig[] = rawStrategies;

    const extraCodes = [
      ...(assemblyResult.externalContextTargets ?? []).map(
        (t) => t.securityCode,
      ),
      ...strategies.flatMap((cfg) => cfg.universeCodes ?? []),
    ];
    if (extraCodes.length > 0)
      await this.hydrateSecurityIdentityMap([], extraCodes);

    const { sources: defSources, realtimeSources: defRealtimeSources } =
      resolveDefinitionSources(definition);
    const tradableCodesSet = new Set<SecurityCode>(universeCodes);
    const decisionPeriodSet = new Set<number>();
    const exitSurveillancePeriodSet = new Set<number>();
    const contextPeriodSet = new Set<number>();

    const wrappedStrategies = strategies.map(
      (cfg): RegisteredStrategyConfig => {
        for (const code of cfg.universeCodes ?? []) tradableCodesSet.add(code);
        const decPeriods = cfg.schedule.decisionTicks
          .map(mapPortfolioTickKindToPeriod)
          .filter((p): p is number => p !== null);
        decPeriods.forEach((p) => decisionPeriodSet.add(p));
        cfg.schedule.exitTicks
          .map(mapPortfolioTickKindToPeriod)
          .filter((p): p is number => p !== null)
          .forEach((p) => exitSurveillancePeriodSet.add(p));
        this.strategyMetaById.set(cfg.strategyId, {
          strategyId: cfg.strategyId,
          definitionId: definition.definitionId,
          versionId: definition.versionId,
          period: decPeriods.length
            ? Math.max(...decPeriods)
            : (definition.periods.find((p) => SUPPORTED_PERIOD_SET.has(p)) ??
              DAILY_PERIOD),
          universeCodes: cfg.universeCodes?.length
            ? Object.freeze([...cfg.universeCodes])
            : universeCodes,
          sources: defSources,
          realtimeSources: defRealtimeSources,
          ruleSnapshot: definition.ruleSnapshot,
        });
        return cfg.exitPlugins?.length
          ? {
              ...cfg,
              exitPlugins: cfg.exitPlugins.map((p) =>
                this.wrapExitPluginForSignalCapture(p),
              ),
            }
          : cfg;
      },
    );

    if (tradableCodesSet.size === 0) {
      throw new Error(
        `External portfolio assembly '${assemblyId}' has empty tradable security universe`,
      );
    }
    (definition.executionPlan.surveillancePeriods ?? [])
      .filter(
        (p) => Number.isSafeInteger(p) && p > 0 && SUPPORTED_PERIOD_SET.has(p),
      )
      .forEach((p) => exitSurveillancePeriodSet.add(p));
    if (decisionPeriodSet.size === 0) {
      definition.periods
        .filter((p) => SUPPORTED_PERIOD_SET.has(p))
        .forEach((p) => decisionPeriodSet.add(p));
      if (decisionPeriodSet.size === 0) decisionPeriodSet.add(DAILY_PERIOD);
    }

    for (const rawPeriod of Object.keys(
      assemblyResult.tradableWindowBudgets ?? {},
    )) {
      const p = Number(rawPeriod);
      if (
        Number.isSafeInteger(p) &&
        p > 0 &&
        SUPPORTED_PERIOD_SET.has(p) &&
        !decisionPeriodSet.has(p) &&
        !exitSurveillancePeriodSet.has(p)
      ) {
        contextPeriodSet.add(p);
      }
    }

    const collector = createStreamMetaCollector();
    const allPeriods = new Set<number>([
      ...decisionPeriodSet,
      ...exitSurveillancePeriodSet,
      ...contextPeriodSet,
    ]);
    const canonicalPolicy =
      defSources.length > 1 || configuredSourcesBySecurity.size > 0
        ? tryLoadCanonicalPolicySafe()
        : null;
    for (const code of tradableCodesSet) {
      const authoritativeSources = resolveAuthoritativeSecuritySources(
        code,
        defSources,
        configuredSourcesBySecurity,
        canonicalPolicy,
      );
      collector.recordSecuritySources(code, authoritativeSources.allSources);
      if (authoritativeSources.pinnedRealtimeSources !== null) {
        this.authoritativeRealtimeSourcesBySecurity.set(
          code,
          authoritativeSources.pinnedRealtimeSources,
        );
      }
      for (const period of allPeriods) {
        const explicit = assemblyResult.tradableWindowBudgets?.[period];
        const budget =
          explicit !== undefined && Number.isFinite(explicit) && explicit >= 1
            ? explicit
            : decisionPeriodSet.has(period)
              ? definition.executionPlan.requiredBarCount
              : DEFAULT_PORTFOLIO_WINDOW_BUDGET;
        collector.recordBudget(code, period, budget);
      }
    }
    for (const t of assemblyResult.externalContextTargets ?? []) {
      const code =
        typeof t?.securityCode === 'string' ? t.securityCode.trim() : '';
      if (code && Number.isSafeInteger(t.period) && t.period > 0) {
        const authoritativeSources = resolveAuthoritativeSecuritySources(
          code,
          defSources,
          configuredSourcesBySecurity,
          canonicalPolicy,
        );
        if (authoritativeSources.pinnedRealtimeSources !== null) {
          this.authoritativeRealtimeSourcesBySecurity.set(
            code,
            authoritativeSources.pinnedRealtimeSources,
          );
        }
        collector.recordExternalTarget(
          code,
          t.period,
          t.windowBudget,
          authoritativeSources.allSources,
        );
      }
    }

    const expectedTradableCodesByPeriod: Record<
      number,
      readonly SecurityCode[]
    > = {};
    const sortedTradableCodes = Object.freeze([...tradableCodesSet].sort());
    for (const rawPeriod of Object.keys(
      assemblyResult.tradableWindowBudgets ?? {},
    )) {
      const p = Number(rawPeriod);
      const budget = assemblyResult.tradableWindowBudgets?.[p];
      if (
        Number.isSafeInteger(p) &&
        p > 0 &&
        p !== DAILY_PERIOD &&
        SUPPORTED_PERIOD_SET.has(p) &&
        exitSurveillancePeriodSet.has(p) &&
        budget !== undefined &&
        Number.isFinite(budget) &&
        budget >= 1
      ) {
        expectedTradableCodesByPeriod[p] = sortedTradableCodes;
      }
    }

    return this.finalizeRuntimeAssembly({
      strategies: wrappedStrategies,
      engineOptions: {
        ...rawEngineOptions,
        ...(!rawEngineOptions.ledger && !rawEngineOptions.ledgerOptions
          ? {
              ledgerOptions: {
                cashPoolMode: LEDGER_CASH_POOL_SHARED,
                initialCashLi,
                strategyIds: wrappedStrategies.map((c) => c.strategyId),
              },
            }
          : {}),
        contextEvaluators,
      },
      t0SecurityCodes: [
        ...new Set([
          ...this.t0SecurityCodes,
          ...(assemblyResult.t0SecurityCodes ?? [])
            .map((c) => c.trim())
            .filter(Boolean),
        ]),
      ],
      tradableCodesSet,
      decisionPeriodSet,
      exitSurveillancePeriodSet,
      contextPeriodSet,
      ...(Object.keys(expectedTradableCodesByPeriod).length > 0
        ? {
            expectedTradableCodesByPeriod: Object.freeze(
              expectedTradableCodesByPeriod,
            ),
          }
        : {}),
      ...(effectiveLotSizeBySecurity.size > 0
        ? { lotSizeBySecurity: effectiveLotSizeBySecurity }
        : {}),
      collector,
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
      for (const code of tradableSecurityCodes)
        collector.recordBudget(
          code,
          DAILY_PERIOD,
          DEFAULT_PORTFOLIO_WINDOW_BUDGET,
        );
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
              rebalancer: this.wrapRebalancerForOrderCapture(cfg.rebalancer),
            }
          : cfg,
      ),
      ...(eo.ledger
        ? { ledger: eo.ledger }
        : eo.ledgerOptions
          ? { ledgerOptions: eo.ledgerOptions }
          : {}),
      ...(params.t0SecurityCodes.length
        ? { t0SecurityCodes: params.t0SecurityCodes }
        : {}),
      ...(eo.contextEvaluators?.length
        ? { contextEvaluators: eo.contextEvaluators }
        : {}),
      lockoutRegistry: this.lockoutRegistry,
      ...(eo.arbiter ? { arbiter: eo.arbiter } : {}),
      ...(eo.arbiterOptions ? { arbiterOptions: eo.arbiterOptions } : {}),
      ...(eo.exitStateStore ? { exitStateStore: eo.exitStateStore } : {}),
      rebalancer: this.wrapRebalancerForOrderCapture(
        eo.rebalancer ?? new TargetWeightDiffRebalancer(),
      ),
      ...(eo.broker
        ? { broker: eo.broker }
        : eo.brokerOptions
          ? { brokerOptions: eo.brokerOptions }
          : {}),
      ...(params.lotSizeBySecurity && params.lotSizeBySecurity.size > 0
        ? { lotSizeBySecurity: params.lotSizeBySecurity }
        : {}),
      executionMode: eo.executionMode ?? DEFAULT_BROKER_EXECUTION_MODE,
      enableSkipTickFastPath: true,
      batchFastMode: false,
      tradableSecurityCodes,
      ...(contextSecurityCodes.length ? { contextSecurityCodes } : {}),
      ...(externalContextTargets.length ? { externalContextTargets } : {}),
      decisionPeriods,
      ...(exitSurveillancePeriods.length ? { exitSurveillancePeriods } : {}),
      ...(contextPeriods.length ? { contextPeriods } : {}),
      ...(params.expectedTradableCodesByPeriod
        ? {
            expectedTradableCodesByPeriod: params.expectedTradableCodesByPeriod,
          }
        : {}),
      windowBudgetBySecurityAndPeriod: collector.windowBudgetByStream,
      onPrewarmBar: exitPrewarmBindings.length
        ? (ev) =>
            exitPrewarmBindings.forEach((b) => {
              if (b.universeCodeSet.has(ev.securityCode))
                b.plugin.onPrewarmBar?.(
                  b.strategyId,
                  ev.securityCode,
                  ev.bar,
                  ev.period,
                );
            })
        : undefined,
    });
    this.hydrationStreamSpecs = Object.freeze(
      this.buildHydrationStreamSpecs(
        tradableSecurityCodes,
        decisionPeriods,
        exitSurveillancePeriods,
        contextPeriods,
        externalContextTargets,
        collector.windowBudgetByStream,
        collector.sourcesBySecurity,
        collector.realtimeSourcesBySecurity,
      ),
    );
    this.syncHealthState();
    return this.runtime;
  }

  private wrapRebalancerForOrderCapture(
    rebalancer: PortfolioRebalancer,
  ): PortfolioRebalancer {
    return new Proxy(rebalancer, {
      get: (target, prop, receiver) => {
        if (prop === 'planSellOrders') {
          return (input: PlanSellOrdersInput): readonly OrderRequest[] => {
            const orders = target.planSellOrders(input);
            const cap = this.stepCapture;
            if (cap) {
              const ms = input.slice.effectiveTime.getTime();
              for (const [code, bar] of input.slice.barsBySecurity) {
                if (Number.isFinite(bar.close) && bar.close > 0)
                  cap.barCloseByKey.set(`${ms}:${code}`, bar.close);
              }
              if (
                input.finalIntents.some((i) => i.effectiveTime.getTime() === ms)
              ) {
                cap.sellPlans.push({
                  effectiveMs: ms,
                  rebalancer: target,
                  input,
                  sellOrders: orders,
                });
              }
            }
            return orders;
          };
        }
        if (prop === 'planBuyOrders') {
          return (
            input: Parameters<PortfolioRebalancer['planBuyOrders']>[0],
          ): readonly OrderRequest[] => {
            const orders = target.planBuyOrders(input);
            const cap = this.stepCapture;
            if (
              cap &&
              input.finalIntents.some(
                (i) =>
                  i.effectiveTime.getTime() ===
                  input.slice.effectiveTime.getTime(),
              )
            ) {
              const ms = input.slice.effectiveTime.getTime();
              for (const o of orders)
                cap.directPlannedBuyKeys.add(
                  `${ms}:${o.strategyId}:${o.securityCode}`,
                );
            }
            return orders;
          };
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }

  private wrapExitPluginForSignalCapture(
    plugin: PositionExitPlugin,
  ): PositionExitPlugin {
    const capture = (
      input: PositionExitEvaluationInput,
      res: PositionExitEvaluationResult | undefined,
    ): void => {
      const cap = this.stepCapture;
      if (!cap || !res?.overrideIntent) return;
      const bar = input.slice.barsBySecurity.get(input.position.securityCode);
      const intent = res.overrideIntent;
      const exitKind = intent.reason ?? FALLBACK_RISK_EXIT_KIND;
      cap.exitSignals.push({
        strategyId: intent.strategyId,
        securityCode: intent.securityCode,
        signalTime: bar?.timestamp ?? input.slice.effectiveTime,
        effectiveTime: input.slice.effectiveTime,
        triggerPrice:
          bar && Number.isFinite(bar.close) && bar.close > 0 ? bar.close : 0,
        originPluginId: intent.originPluginId ?? plugin.id,
        ruleId: `${plugin.id}:${exitKind}`,
        exitKind,
        reason: intent.reason ?? FALLBACK_RISK_EXIT_REASON,
        badgeText: `防守出场·${exitKind}`,
      });
    };
    return {
      id: plugin.id,
      evaluateExit: (input) => {
        const res = plugin.evaluateExit(input) as
          | PositionExitEvaluationResult
          | PromiseLike<PositionExitEvaluationResult>;
        if (
          res &&
          typeof res === 'object' &&
          'then' in res &&
          typeof res.then === 'function'
        ) {
          return res.then((resolved) => {
            capture(input, resolved);
            return resolved;
          }) as unknown as PositionExitEvaluationResult;
        }
        capture(input, res as PositionExitEvaluationResult | undefined);
        return res as PositionExitEvaluationResult;
      },
    };
  }

  /**
   * 仅更新边界元数据（如热刷新时记录最新代数）；正在运行的组合实例保持单调状态机不轻易重置。
   */
  onRegistryUpdated(snapshot: SignalRegistrySnapshot): void {
    this.lastSnapshotGeneration = snapshot.generation;
    if (this.runtime === null && snapshot.definitions.size > 0) {
      void this.assembleFromRegistry(snapshot);
    }
  }

  /**
   * 由 `PortfolioHydrationService` 调用，静默执行两段式无损水合并同步健康指标。
   */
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
        const lastEffective = this.extractMaxIntradayEffectiveMs(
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

  /**
   * 同步记录对账偏差或水合失败至健康观测面（fail-visible）。
   */
  recordHydrationDiagnostics(input: {
    readonly reconciliationMismatchCount: number;
    readonly lastFailureCode: string | null;
  }): void {
    this.reconciliationMismatchCount = input.reconciliationMismatchCount;
    this.lastFailureCode = input.lastFailureCode;
    this.syncHealthState();
  }

  /**
   * 单向实时 `1m` 触发入口（必须在 `SignalRuntimeMutex` 内调用）。
   */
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

    const fills = collectStepFills(ingestResult.steps);
    const rejections = collectStepRejections(ingestResult.steps);
    const candidates =
      this.mode === PORTFOLIO_MODE_ON
        ? this.mapStepsToCandidates(
            ingestResult.steps,
            captured,
            input.trigger.source,
          )
        : Object.freeze([]);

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
      steps: ingestResult.steps,
      alphaSignals: captured.alphaSignals,
      exitSignals: captured.exitSignals,
      fills,
      rejections,
      candidates,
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

  /**
   * 在 `SignalRuntimeMutex` 内强制推进至 `targetEffectiveMs`（供超时守卫与 S3-B 确定性回放复用）。
   */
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

      const fills = collectStepFills(flushResult.steps);
      const rejections = collectStepRejections(flushResult.steps);
      const candidates =
        this.mode === PORTFOLIO_MODE_ON
          ? this.mapStepsToCandidates(flushResult.steps, captured, undefined)
          : Object.freeze([]);

      const output: RealtimePortfolioFlushOutput = Object.freeze({
        mode: this.mode,
        targetEffectiveMs,
        flushedBucketCount: flushResult.flushedBucketCount,
        steps: flushResult.steps,
        alphaSignals: captured.alphaSignals,
        exitSignals: captured.exitSignals,
        fills,
        rejections,
        candidates,
      });

      this.logger.warn(
        {
          code: 'portfolio_cross_section_flushed',
          mode: this.mode,
          targetEffectiveMs,
          flushedBucketCount: flushResult.flushedBucketCount,
          stepCount: flushResult.steps.length,
          intentCount: countStepIntents(flushResult.steps),
          fillCount: fills.length,
          rejectionCount: rejections.length,
          exitEventCount: captured.exitSignals.length,
        },
        'forced cross-section flushUpTo executed after grace timeout',
      );

      if (this.mode === PORTFOLIO_MODE_ON) {
        if (this.decisionSink) {
          await this.decisionSink.onDecision(output);
        }
        await this.persistFlushCandidatesIfLive(candidates);
      }

      return output;
    });
  }

  onModuleDestroy(): void {
    this.destroyed = true;
    this.clearFlushTimer();
    this.pendingEffectiveMsQueue.clear();
  }

  private async persistFlushCandidatesIfLive(
    candidates: readonly ShadowStrategyCandidate[],
  ): Promise<void> {
    if (
      this.mode !== PORTFOLIO_MODE_ON ||
      candidates.length === 0 ||
      !this.persistence
    ) {
      return;
    }

    const results =
      candidates.length > 1 &&
      typeof this.persistence.persistBatch === 'function'
        ? await this.persistence.persistBatch(candidates)
        : await Promise.all(
            candidates.map((candidate) => this.persistence!.persist(candidate)),
          );
    const createdResults = results.filter(
      (result) => result.alertEventId !== null,
    );
    if (createdResults.length > 0) {
      await this.persistence.publishGroupedDeliveries(createdResults);
    }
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

    if (afterStats.pendingEventCount > prevStats.pendingEventCount) {
      this.pendingEffectiveMsQueue.add(observedEffectiveMs);
    } else if (this.pendingEffectiveMsQueue.size === 0) {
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
      if (this.destroyed) {
        return;
      }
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
      lastHydratedAt: this.lastHydratedAt,
      lastFailureCode: this.lastFailureCode,
    });
  }

  private async hydrateSecurityIdentityMap(
    definitions: readonly SignalRegistryDefinition[],
    extraCodes: readonly SecurityCode[] = [],
  ): Promise<Record<SecurityCode, BrokerSecurityMetadata>> {
    const metadata: Record<SecurityCode, BrokerSecurityMetadata> = {};
    const allIds = new Set<number>();
    const allNormalizedCodes = new Set<string>();

    for (const def of definitions) {
      for (const id of def.securityIds) allIds.add(id);
      for (const code of def.targetUniverse) {
        allNormalizedCodes.add(normalizeSecurityCode(code));
      }
      for (const plan of collectDefinitionPlans(def)) {
        for (const req of plan.externalContextRequirements ?? []) {
          if (req.securityId !== undefined) allIds.add(req.securityId);
          if (req.securityCode) {
            allNormalizedCodes.add(normalizeSecurityCode(req.securityCode));
          }
        }
      }
    }
    for (const raw of extraCodes) {
      const code = raw?.trim();
      if (code && this.identityMap.findId(code) === undefined) {
        allNormalizedCodes.add(code);
        allNormalizedCodes.add(normalizeSecurityCode(code));
      }
    }

    if (this.securityRepository) {
      const idList = [...allIds];
      const codeList = [...allNormalizedCodes];
      const whereClauses: Array<Record<string, unknown>> = [];
      if (idList.length > 0) {
        whereClauses.push({ id: In(idList) });
      }
      if (codeList.length > 0) {
        whereClauses.push({ code: In(codeList) });
      }
      if (whereClauses.length > 0) {
        const rows = await this.securityRepository.find({
          where: whereClauses,
        });
        for (const row of rows) {
          this.identityMap.register(row.id, row.code);
          this.marketDataAdapter?.getIdentityMap().register(row.id, row.code);
          if (row.name) {
            metadata[row.code] = { name: row.name };
          }
        }
      }
    }

    // 与策略声明的显式代码格式（如带交易所后缀代码）对齐，保证 BlackBoard key 精确一致
    for (const def of definitions) {
      const idList = [...def.securityIds];
      for (let i = 0; i < def.targetUniverse.length; i += 1) {
        const rawCode = def.targetUniverse[i];
        const existingId =
          this.identityMap.findId(rawCode) ??
          this.marketDataAdapter?.getIdentityMap().findId(rawCode) ??
          (def.targetUniverse.length === idList.length ? idList[i] : undefined);
        if (existingId !== undefined) {
          this.identityMap.register(existingId, rawCode);
          const resolvedCode = this.identityMap.requireCode(existingId);
          if (metadata[rawCode] === undefined) {
            const norm = normalizeSecurityCode(rawCode);
            if (metadata[norm] !== undefined) {
              metadata[resolvedCode] = metadata[norm];
            }
          }
        }
      }
      for (const plan of collectDefinitionPlans(def)) {
        for (const req of plan.externalContextRequirements ?? []) {
          const reqId =
            req.securityId ??
            this.identityMap.findId(req.securityCode) ??
            this.marketDataAdapter?.getIdentityMap().findId(req.securityCode);
          if (reqId !== undefined && req.securityCode) {
            this.identityMap.register(reqId, req.securityCode);
          }
        }
      }
    }
    for (const raw of extraCodes) {
      const code = raw?.trim();
      if (!code) continue;
      const id =
        this.identityMap.findId(code) ??
        this.marketDataAdapter?.getIdentityMap().findId(code) ??
        this.identityMap.findId(normalizeSecurityCode(code)) ??
        this.marketDataAdapter
          ?.getIdentityMap()
          .findId(normalizeSecurityCode(code));
      if (id !== undefined) {
        this.identityMap.register(id, code);
        this.marketDataAdapter?.getIdentityMap().register(id, code);
      }
    }

    return metadata;
  }

  private resolveDefinitionUniverseCodes(
    definition: SignalRegistryDefinition,
  ): readonly SecurityCode[] {
    const codes: SecurityCode[] = [];
    const seen = new Set<SecurityCode>();

    for (const securityId of definition.securityIds) {
      const code =
        this.identityMap.findCode(securityId) ??
        this.marketDataAdapter?.getIdentityMap().findCode(securityId);
      if (code && !seen.has(code)) {
        seen.add(code);
        codes.push(code);
      }
    }
    if (codes.length === 0) {
      for (const rawCode of definition.targetUniverse) {
        const trimmed = rawCode.trim();
        if (trimmed && !seen.has(trimmed)) {
          seen.add(trimmed);
          codes.push(trimmed);
        }
      }
    }
    return Object.freeze(codes.sort());
  }

  private resolveExternalRequirementCode(
    securityId: number | undefined,
    securityCode: string,
  ): SecurityCode {
    if (securityId !== undefined) {
      const mapped = this.identityMap.findCode(securityId);
      if (mapped) {
        return mapped;
      }
    }
    return securityCode.trim();
  }

  private resolveBoundarySecurityCode(
    securityId: number,
    sealedBar: StrategyBar | null,
  ): SecurityCode | null {
    const fromSelf = this.identityMap.findCode(securityId);
    if (fromSelf) {
      return fromSelf;
    }
    const fromAdapter = this.marketDataAdapter
      ?.getIdentityMap()
      .findCode(securityId);
    if (fromAdapter) {
      this.identityMap.register(securityId, fromAdapter);
      return this.identityMap.requireCode(securityId);
    }
    if (sealedBar?.securityCode) {
      this.identityMap.register(securityId, sealedBar.securityCode);
      return this.identityMap.requireCode(securityId);
    }
    return null;
  }

  private buildHydrationStreamSpecs(
    tradableCodes: readonly SecurityCode[],
    decisionPeriods: readonly number[],
    exitSurveillancePeriods: readonly number[],
    contextPeriods: readonly number[],
    externalContextTargets: readonly RealtimeExternalContextTarget[],
    windowBudgetByStream: ReadonlyMap<string, number>,
    sourcesBySecurity: ReadonlyMap<
      SecurityCode,
      ReadonlySet<StrategyMarketSource>
    >,
    realtimeSourcesBySecurity: ReadonlyMap<
      SecurityCode,
      ReadonlySet<StrategyRealtimeSource>
    >,
  ): PortfolioHydrationStreamSpec[] {
    const specMap = new Map<string, PortfolioHydrationStreamSpec>();

    const addStream = (
      securityCode: SecurityCode,
      period: number,
      explicitBudget?: number,
    ): void => {
      const securityId = this.identityMap.findId(securityCode);
      if (securityId === undefined) {
        return;
      }
      const key = seriesLookupKey(securityCode, period);
      const budget = Math.max(
        explicitBudget ?? DEFAULT_PORTFOLIO_WINDOW_BUDGET,
        windowBudgetByStream.get(key) ?? DEFAULT_PORTFOLIO_WINDOW_BUDGET,
      );
      const existing = specMap.get(key);
      if (existing && existing.windowBudget >= budget) {
        return;
      }
      const sources = [...(sourcesBySecurity.get(securityCode) ?? [])];
      const rtSources = [
        ...(realtimeSourcesBySecurity.get(securityCode) ?? []),
      ];
      specMap.set(
        key,
        Object.freeze({
          securityId,
          securityCode,
          period,
          windowBudget: budget,
          sources: Object.freeze(
            sources.length > 0 ? sources : [DEFAULT_REALTIME_SOURCE],
          ),
          realtimeSources: Object.freeze(
            rtSources.length > 0 ? rtSources : [DEFAULT_REALTIME_SOURCE],
          ),
        }),
      );
    };

    const tradablePeriods = new Set<number>([
      ...decisionPeriods,
      ...exitSurveillancePeriods,
      ...contextPeriods,
    ]);
    for (const code of tradableCodes) {
      for (const period of tradablePeriods) {
        addStream(code, period);
      }
    }
    for (const target of externalContextTargets) {
      addStream(target.securityCode, target.period, target.windowBudget);
    }

    return [...specMap.values()].sort((a, b) =>
      a.securityCode !== b.securityCode
        ? a.securityCode.localeCompare(b.securityCode)
        : a.period - b.period,
    );
  }

  private resolvePlannedOrderPreviewsForStep(
    step: PortfolioStepResult,
    captured: StepCaptureState,
  ): ReadonlyMap<string, PlannedOrderPreview> {
    const ms = step.effectiveTime.getTime();
    const previewByKey = new Map<string, PlannedOrderPreview>();
    const addPreview = (
      o: OrderRequest,
      side: PortfolioAlertSide,
      slice?: PlanSellOrdersInput['slice'],
      ledger?: PortfolioLedgerSnapshot,
      totalEquityLi?: bigint,
    ): void => {
      const k = `${o.strategyId}:${o.securityCode}`;
      if (side === PORTFOLIO_ALERT_SIDE_BUY && previewByKey.has(k)) {
        return;
      }
      const rawShares =
        o.sizing.kind === 'EXACT_SHARES'
          ? o.sizing.shares
          : o.sizing.requestedQuantity;
      const estimatedShares =
        Number.isSafeInteger(rawShares) && rawShares > 0
          ? rawShares
          : undefined;
      let estimatedAmountLi: bigint | undefined;
      let estimatedCapitalRatio: number | undefined;
      if (
        estimatedShares !== undefined &&
        slice !== undefined &&
        ledger !== undefined
      ) {
        const refPriceLi = resolveSliceMarkPriceLi(
          o.securityCode,
          slice,
          ledger,
        );
        if (refPriceLi > 0n) {
          estimatedAmountLi = refPriceLi * BigInt(estimatedShares);
          if (totalEquityLi !== undefined && totalEquityLi > 0n) {
            estimatedCapitalRatio = Math.min(
              CAPITAL_RATIO_MAX,
              Math.max(
                CAPITAL_RATIO_MIN,
                Number(estimatedAmountLi) / Number(totalEquityLi),
              ),
            );
          }
        }
      }
      previewByKey.set(k, {
        side,
        ...(estimatedShares !== undefined ? { estimatedShares } : {}),
        ...(estimatedAmountLi !== undefined ? { estimatedAmountLi } : {}),
        ...(estimatedCapitalRatio !== undefined
          ? { estimatedCapitalRatio }
          : {}),
      });
    };

    const stepCaptures = captured.sellPlans.filter((c) => c.effectiveMs === ms);
    const baseSlice = stepCaptures[0]?.input.slice;
    const baseLedger = stepCaptures[0]?.input.ledger;
    const baseEquityLi =
      baseSlice !== undefined && baseLedger !== undefined
        ? computePreviewTotalEquityLi(baseSlice, baseLedger)
        : undefined;
    const allSells = stepCaptures.flatMap((c) => c.sellOrders);
    allSells.forEach((o) =>
      addPreview(
        o,
        PORTFOLIO_ALERT_SIDE_SELL,
        baseSlice,
        baseLedger,
        baseEquityLi,
      ),
    );

    if (
      this.runtime?.executionMode === 'next_bar_open' &&
      stepCaptures.length > 0 &&
      baseSlice !== undefined &&
      baseLedger !== undefined
    ) {
      const previewLedger = buildPreviewLedgerAfterSells(
        baseLedger,
        baseSlice,
        allSells,
      );
      const lotSizeBySecurity = this.runtime.getLotSizeBySecurity();
      for (const c of stepCaptures) {
        const hasPendingPositiveIntent = c.input.finalIntents.some(
          (i) =>
            i.source !== INTENT_SOURCE_RISK_EXIT &&
            !i.urgentRiskCut &&
            i.effectiveTime.getTime() === ms &&
            !previewByKey.has(`${i.strategyId}:${i.securityCode}`) &&
            ((i.targetWeight !== undefined && i.targetWeight > 0) ||
              i.priorityScore !== undefined),
        );
        if (!hasPendingPositiveIntent) {
          continue;
        }
        const plannedBuys = c.rebalancer.planBuyOrders({
          slice: c.input.slice,
          finalIntents: c.input.finalIntents,
          ledgerAfterSells: previewLedger,
          ...(lotSizeBySecurity.size > 0 ? { lotSizeBySecurity } : {}),
        });
        for (const o of plannedBuys) {
          addPreview(
            o,
            PORTFOLIO_ALERT_SIDE_BUY,
            c.input.slice,
            previewLedger,
            baseEquityLi,
          );
        }
      }
    } else if (this.runtime?.executionMode === 'same_bar_close') {
      step.sellOrders.forEach((o) =>
        addPreview(
          o,
          PORTFOLIO_ALERT_SIDE_SELL,
          baseSlice,
          baseLedger,
          baseEquityLi,
        ),
      );
      step.buyOrders.forEach((o) =>
        addPreview(
          o,
          PORTFOLIO_ALERT_SIDE_BUY,
          baseSlice,
          baseLedger,
          baseEquityLi,
        ),
      );
    }

    const prefix = `${ms}:`;
    for (const fullKey of captured.directPlannedBuyKeys) {
      if (fullKey.startsWith(prefix)) {
        const pairKey = fullKey.slice(prefix.length);
        if (!previewByKey.has(pairKey)) {
          previewByKey.set(pairKey, { side: PORTFOLIO_ALERT_SIDE_BUY });
        }
      }
    }
    return previewByKey;
  }

  private mapStepsToCandidates(
    steps: readonly PortfolioStepResult[],
    captured: StepCaptureState,
    triggerSource: StrategyRealtimeSource | undefined,
  ): readonly ShadowStrategyCandidate[] {
    const candidates: ShadowStrategyCandidate[] = [];
    for (const step of steps) {
      const ordinalByTuple = new Map<string, number>();
      const nextOrdinal = (tupleKey: string): number => {
        const current = ordinalByTuple.get(tupleKey) ?? 0;
        ordinalByTuple.set(tupleKey, current + 1);
        return current;
      };
      for (const fill of step.fills) {
        const c = this.mapFillToCandidate(
          step,
          fill,
          triggerSource,
          nextOrdinal,
        );
        if (c !== null) candidates.push(c);
      }
      const plannedPreviews =
        step.finalIntents.length > 0
          ? this.resolvePlannedOrderPreviewsForStep(step, captured)
          : undefined;
      for (const intent of step.finalIntents) {
        const c = this.mapIntentToCandidate(
          step,
          intent,
          captured.alphaSignals,
          captured.exitSignals,
          captured.barCloseByKey,
          plannedPreviews,
          triggerSource,
          nextOrdinal,
        );
        if (c !== null) candidates.push(c);
      }
      this.priorDeferredSellKeys = new Set(
        step.deferredSells.map((d) =>
          buildDeferredSellKey(d.order.strategyId, d.order.securityCode),
        ),
      );
    }
    return Object.freeze(candidates);
  }

  private mapFillToCandidate(
    step: PortfolioStepResult,
    fill: BrokerFillRecord,
    triggerSource: StrategyRealtimeSource | undefined,
    nextOrdinal: (tupleKey: string) => number,
  ): ShadowStrategyCandidate | null {
    const meta = this.strategyMetaById.get(fill.strategyId);
    if (!meta) {
      return null;
    }
    const securityId = this.identityMap.findId(fill.securityCode);
    if (securityId === undefined) {
      return null;
    }

    const isBuy = fill.side === ACTION_BUY;
    const side: PortfolioAlertSide = isBuy
      ? PORTFOLIO_ALERT_SIDE_BUY
      : PORTFOLIO_ALERT_SIDE_SELL;
    const eventCategory: PortfolioAlertEventCategory = isBuy
      ? PORTFOLIO_ALERT_CATEGORY_BUY_FILL
      : PORTFOLIO_ALERT_CATEGORY_SELL_FILL;
    const signalKind = isBuy ? SIGNAL_KIND_ENTRY : SIGNAL_KIND_EXIT;
    const signalType = portfolioSignalTypeForCategory(eventCategory);
    const source = resolveCandidateSource(meta.realtimeSources, triggerSource);
    const period = resolveStepPeriod(step.tickKind, meta.period);
    const effectiveMs = fill.effectiveTime.getTime();
    const signalTime = resolveCanonicalSignalTime(
      period,
      fill.effectiveTime,
      step.tradingDay,
    );
    const triggerPrice = liToYuan(fill.priceLi);
    const deferredKey = buildDeferredSellKey(
      fill.strategyId,
      fill.securityCode,
    );
    const wasDeferred = !isBuy && this.priorDeferredSellKeys.has(deferredKey);
    const executionMode: PortfolioAlertExecutionMode | undefined =
      this.runtime?.executionMode;
    const isOvernightSettlement =
      step.overnightSettlementOrderIds?.has(fill.orderId) === true;
    const settlementSource: PortfolioAlertSettlementSource =
      isOvernightSettlement
        ? PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION
        : !isBuy
          ? PORTFOLIO_ALERT_SETTLEMENT_INTRADAY_EXIT
          : PORTFOLIO_ALERT_SETTLEMENT_INTRADAY_ENTRY;

    const accountSnapshot = buildPortfolioAccountSnapshot(
      step,
      fill.securityCode,
    );

    // BUY_FILL 承载建仓锚点：从账本快照按 (strategyId, securityCode) 复合键取回，
    // 复用 envelope 既有序列化函数将 Li = bigint 编码为纯 JSON 十进制字符串。
    let entryAnchors: Readonly<Record<string, unknown>> | undefined;
    if (isBuy) {
      const logicalKey = encodeStrategySecurityKey({
        strategyId: fill.strategyId,
        securityCode: fill.securityCode,
      });
      const logicalPosition: LogicalPositionState | undefined =
        step.ledgerSnapshot.logicalPositions.get(logicalKey);
      if (logicalPosition?.entryAnchors !== undefined) {
        entryAnchors = {
          ...encodeEntryAnchorEnvelopeJson(logicalPosition.entryAnchors),
        };
      }
    }

    const portfolioAlert: PortfolioAlertPayloadV1 = Object.freeze({
      contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
      eventCategory,
      securityCode: fill.securityCode,
      period,
      tickKind: step.tickKind,
      effectiveTime: fill.effectiveTime.toISOString(),
      tradingDay: step.tradingDay,
      strategyId: fill.strategyId,
      portfolioId: DEFAULT_PORTFOLIO_ID,
      fill: Object.freeze({
        side,
        quantity: fill.shares,
        priceLi: fill.priceLi.toString(),
        grossAmountLi: fill.turnoverLi.toString(),
        feesLi: fill.fees.totalFeesLi.toString(),
        netAmountLi: fill.netCashDeltaLi.toString(),
        fillTime: fill.effectiveTime.toISOString(),
        ...(wasDeferred ? { deferred: true } : {}),
        ...(fill.reason !== undefined ? { originReason: fill.reason } : {}),
        ...(executionMode !== undefined ? { executionMode } : {}),
        settlementSource,
        ...(entryAnchors !== undefined ? { entryAnchors } : {}),
      }),
      accountSnapshot,
    });

    const tupleKey = `${meta.definitionId}:${meta.versionId}:${securityId}:${period}:${step.tickKind}:${eventCategory}:${side}:${effectiveMs}`;
    const dedupeKey = buildPortfolioAlertDedupeKeyV1({
      definitionId: meta.definitionId,
      versionId: meta.versionId,
      securityId,
      period,
      tickKind: step.tickKind,
      eventCategory,
      side,
      effectiveMs,
      ordinal: nextOrdinal(tupleKey),
    });

    const decisionTrace: Record<string, unknown> = {
      status: DECISION_STATUS_EMITTED,
      eventCategory,
      action: side,
      orderId: fill.orderId,
      portfolioStrategyId: fill.strategyId,
      shares: fill.shares,
      priceLi: fill.priceLi.toString(),
      grossAmountLi: fill.turnoverLi.toString(),
      feesLi: fill.fees.totalFeesLi.toString(),
      netAmountLi: fill.netCashDeltaLi.toString(),
      ...(wasDeferred ? { deferred: true } : {}),
      ...(fill.reason !== undefined ? { reason: fill.reason } : {}),
    };

    const contextSnapshot: Record<string, unknown> = {
      portfolioMode: this.mode,
      portfolioStrategyId: fill.strategyId,
      portfolioAlert,
    };

    return Object.freeze({
      definitionId: meta.definitionId,
      versionId: meta.versionId,
      securityId,
      source,
      period,
      signalKind,
      signalTime,
      triggerPrice,
      pivotTime: null,
      pivotPrice: null,
      signalType,
      barType: STRATEGY_BAR_TYPE_COMPLETE,
      decisionTrace,
      contextSnapshot: Object.freeze(contextSnapshot),
      ruleSnapshot: meta.ruleSnapshot,
      dedupeKey,
    });
  }

  private mapIntentToCandidate(
    step: PortfolioStepResult,
    intent: TargetIntent,
    alphaSignals: readonly DecisionFlowCapturedSignal[],
    exitSignals: readonly PortfolioExitSignalEvent[],
    barCloseByKey: ReadonlyMap<string, number>,
    plannedPreviewByKey: ReadonlyMap<string, PlannedOrderPreview> | undefined,
    triggerSource: StrategyRealtimeSource | undefined,
    nextOrdinal: (tupleKey: string) => number,
  ): ShadowStrategyCandidate | null {
    const meta = this.strategyMetaById.get(intent.strategyId);
    if (!meta) {
      return null;
    }
    const securityId = this.identityMap.findId(intent.securityCode);
    if (securityId === undefined) {
      return null;
    }

    const stepEffectiveMs = step.effectiveTime.getTime();
    const matchedAlpha = alphaSignals.find(
      (sig) =>
        sig.strategyId === intent.strategyId &&
        sig.securityCode === intent.securityCode &&
        sig.effectiveTime.getTime() === stepEffectiveMs,
    );
    const matchedExit = exitSignals.find(
      (ev) =>
        ev.strategyId === intent.strategyId &&
        ev.securityCode === intent.securityCode &&
        ev.effectiveTime.getTime() === stepEffectiveMs,
    );

    const preview = plannedPreviewByKey?.get(
      `${intent.strategyId}:${intent.securityCode}`,
    );
    const isRiskExit =
      intent.source === INTENT_SOURCE_RISK_EXIT ||
      intent.urgentRiskCut === true;
    let isSellIntent: boolean;
    if (!isRiskExit && intent.mode === 'WEIGHT') {
      if (preview === undefined) {
        return null;
      }
      isSellIntent = preview.side === PORTFOLIO_ALERT_SIDE_SELL;
    } else {
      isSellIntent =
        !isRiskExit &&
        ((intent.targetWeight !== undefined && intent.targetWeight <= 0) ||
          (intent.scaleCurrentPosition !== undefined &&
            intent.scaleCurrentPosition < 1) ||
          matchedAlpha?.signalKind === SIGNAL_KIND_EXIT);
    }
    const isExit = isRiskExit || isSellIntent;

    const eventCategory: PortfolioAlertEventCategory = isRiskExit
      ? PORTFOLIO_ALERT_CATEGORY_RISK_EXIT
      : isSellIntent
        ? PORTFOLIO_ALERT_CATEGORY_SELL_INTENT
        : PORTFOLIO_ALERT_CATEGORY_BUY_INTENT;
    const side: PortfolioAlertSide = isExit
      ? PORTFOLIO_ALERT_SIDE_SELL
      : PORTFOLIO_ALERT_SIDE_BUY;

    const source = resolveCandidateSource(meta.realtimeSources, triggerSource);
    const period = isExit
      ? resolveStepPeriod(step.tickKind, meta.period)
      : (matchedAlpha?.triggerPeriod ?? meta.period);
    const signalTime =
      matchedAlpha?.signalTime ??
      matchedExit?.signalTime ??
      resolveCanonicalSignalTime(period, step.effectiveTime, step.tradingDay);
    const fallbackLastPriceLi = step.ledgerSnapshot.physicalPositions.get(
      intent.securityCode,
    )?.lastPriceLi;
    const triggerPrice =
      (matchedAlpha?.triggerPrice && matchedAlpha.triggerPrice > 0
        ? matchedAlpha.triggerPrice
        : undefined) ??
      (matchedExit?.triggerPrice && matchedExit.triggerPrice > 0
        ? matchedExit.triggerPrice
        : undefined) ??
      (intent.entryAnchors?.signalAnchorPriceLi !== undefined &&
      intent.entryAnchors.signalAnchorPriceLi > 0n
        ? liToYuan(intent.entryAnchors.signalAnchorPriceLi)
        : undefined) ??
      (fallbackLastPriceLi !== undefined && fallbackLastPriceLi > 0n
        ? liToYuan(fallbackLastPriceLi)
        : undefined) ??
      barCloseByKey.get(`${stepEffectiveMs}:${intent.securityCode}`) ??
      0;
    const signalKind = isExit
      ? SIGNAL_KIND_EXIT
      : (matchedAlpha?.signalKind ?? SIGNAL_KIND_ENTRY);
    const signalType = portfolioSignalTypeForCategory(eventCategory);

    const activeLocks = isRiskExit
      ? this.lockoutRegistry?.getActiveLocks({
          strategyId: intent.strategyId,
          securityCode: intent.securityCode,
        })
      : undefined;
    const lockoutReason = isRiskExit
      ? (activeLocks?.[0]?.rule.reason ??
        activeLocks?.[0]?.rule.kind ??
        DEFAULT_EXIT_LOCKOUT_REASON)
      : undefined;

    const resolvedExitKind =
      matchedExit?.exitKind ?? intent.reason ?? FALLBACK_RISK_EXIT_KIND;
    const resolvedRiskReason =
      matchedExit?.reason ?? intent.reason ?? FALLBACK_RISK_EXIT_REASON;
    const resolvedIntentReason =
      matchedExit?.reason ?? intent.reason ?? matchedAlpha?.signalType;
    const resolvedOriginPluginId =
      intent.originPluginId ??
      matchedExit?.originPluginId ??
      matchedAlpha?.originPluginId;
    const accountSnapshot = buildPortfolioAccountSnapshot(
      step,
      intent.securityCode,
    );
    const executionMode: PortfolioAlertExecutionMode | undefined =
      this.runtime?.executionMode;
    const isSignalIndexProxy = BROAD_INDEX_PROXY_CODES.has(intent.securityCode);

    const portfolioAlert: PortfolioAlertPayloadV1 = Object.freeze({
      contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
      eventCategory,
      securityCode: intent.securityCode,
      period,
      tickKind: step.tickKind,
      effectiveTime: step.effectiveTime.toISOString(),
      tradingDay: step.tradingDay,
      strategyId: intent.strategyId,
      portfolioId: DEFAULT_PORTFOLIO_ID,
      intent: Object.freeze({
        side,
        ...(intent.targetWeight !== undefined
          ? { targetWeight: intent.targetWeight }
          : {}),
        ...(intent.scaleCurrentPosition !== undefined
          ? { scaleCurrentPosition: intent.scaleCurrentPosition }
          : {}),
        ...(triggerPrice > 0 ? { referencePrice: triggerPrice } : {}),
        ...(resolvedIntentReason !== undefined
          ? { reason: resolvedIntentReason }
          : {}),
        ...(intent.stage !== undefined ? { stage: intent.stage } : {}),
        ...(isRiskExit || intent.urgentRiskCut !== undefined
          ? { urgentRiskCut: intent.urgentRiskCut ?? true }
          : {}),
        ...(resolvedOriginPluginId !== undefined
          ? { originPluginId: resolvedOriginPluginId }
          : {}),
        ...(isRiskExit ? { exitKind: resolvedExitKind } : {}),
        ...(executionMode !== undefined ? { executionMode } : {}),
        ...(preview?.estimatedShares !== undefined
          ? { estimatedShares: preview.estimatedShares }
          : {}),
        ...(preview?.estimatedCapitalRatio !== undefined
          ? { estimatedCapitalRatio: preview.estimatedCapitalRatio }
          : {}),
        ...(preview?.estimatedAmountLi !== undefined
          ? { estimatedAmountLi: preview.estimatedAmountLi.toString() }
          : {}),
        ...(isSignalIndexProxy ? { signalIndexProxy: true } : {}),
      }),
      ...(isRiskExit
        ? {
            riskExit: Object.freeze({
              exitKind: resolvedExitKind,
              reason: resolvedRiskReason,
              urgentRiskCut: intent.urgentRiskCut ?? true,
              ...(triggerPrice > 0 ? { triggerPrice } : {}),
              ...(lockoutReason !== undefined ? { lockoutReason } : {}),
            }),
          }
        : {}),
      accountSnapshot,
    });

    const tupleKey = `${meta.definitionId}:${meta.versionId}:${securityId}:${period}:${step.tickKind}:${eventCategory}:${side}:${stepEffectiveMs}`;
    const dedupeKey = buildPortfolioAlertDedupeKeyV1({
      definitionId: meta.definitionId,
      versionId: meta.versionId,
      securityId,
      period,
      tickKind: step.tickKind,
      eventCategory,
      side,
      effectiveMs: stepEffectiveMs,
      ordinal: nextOrdinal(tupleKey),
    });

    const decisionTrace: Record<string, unknown> = matchedAlpha
      ? {
          ...matchedAlpha.decisionTrace,
          eventCategory,
          portfolioStrategyId: intent.strategyId,
          intentSource: intent.source,
        }
      : matchedExit
        ? {
            status: DECISION_STATUS_EMITTED,
            eventCategory,
            action: ACTION_SELL,
            reason: matchedExit.reason,
            ruleId: matchedExit.ruleId,
            exitKind: matchedExit.exitKind,
            badgeText: matchedExit.badgeText,
            portfolioStrategyId: intent.strategyId,
            ...(lockoutReason !== undefined ? { lockoutReason } : {}),
            ...(matchedExit.evidence ? { evidence: matchedExit.evidence } : {}),
          }
        : {
            status: DECISION_STATUS_EMITTED,
            eventCategory,
            action: side,
            reason: resolvedIntentReason ?? signalType,
            portfolioStrategyId: intent.strategyId,
            ...(isRiskExit && lockoutReason !== undefined
              ? { lockoutReason }
              : {}),
          };

    const contextSnapshot: Record<string, unknown> = {
      ...(matchedAlpha?.contextSnapshot ?? {}),
      portfolioMode: this.mode,
      portfolioStrategyId: intent.strategyId,
      intentSource: intent.source,
      portfolioAlert,
      ...(intent.targetWeight !== undefined
        ? { targetWeight: intent.targetWeight }
        : {}),
      ...(matchedExit?.badgeText ? { badgeText: matchedExit.badgeText } : {}),
    };

    return Object.freeze({
      definitionId: meta.definitionId,
      versionId: meta.versionId,
      securityId,
      source,
      period,
      signalKind,
      signalTime,
      triggerPrice,
      pivotTime: matchedAlpha?.pivotTime ?? null,
      pivotPrice: matchedAlpha?.pivotPrice ?? null,
      signalType,
      barType: STRATEGY_BAR_TYPE_COMPLETE,
      decisionTrace,
      contextSnapshot: Object.freeze(contextSnapshot),
      ruleSnapshot: matchedAlpha?.ruleSnapshot ?? meta.ruleSnapshot,
      dedupeKey,
    });
  }

  private extractMaxIntradayEffectiveMs(
    events: Iterable<RealtimeMinuteBarEvent> | undefined,
  ): number | null {
    if (!events) {
      return null;
    }
    let maxMs: number | null = null;
    for (const ev of events) {
      if (maxMs === null || ev.effectiveMs > maxMs) {
        maxMs = ev.effectiveMs;
      }
    }
    return maxMs;
  }

  private logPortfolioStepAudit(
    code: string,
    output: RealtimePortfolioDecisionOutput,
  ): void {
    this.logger.log(
      {
        code,
        mode: output.mode,
        generation: this.lastSnapshotGeneration,
        securityCode: output.trigger.securityCode,
        barTimestampMs: output.trigger.barTimestampMs,
        effectiveMs: output.trigger.effectiveMs,
        ingestStatus: output.ingestStatus,
        stepCount: output.steps.length,
        intentCount: countStepIntents(output.steps),
        intents: output.steps.flatMap((step) =>
          step.finalIntents.map((intent) => ({
            strategyId: intent.strategyId,
            securityCode: intent.securityCode,
            source: intent.source,
            targetWeight: intent.targetWeight,
            reason: intent.reason,
          })),
        ),
        fillCount: output.fills.length,
        fills: output.fills.map((fill) => ({
          orderId: fill.orderId,
          strategyId: fill.strategyId,
          securityCode: fill.securityCode,
          side: fill.side,
          shares: fill.shares,
          priceLi: fill.priceLi.toString(),
          netCashDeltaLi: fill.netCashDeltaLi.toString(),
        })),
        rejectionCount: output.rejections.length,
        rejections: output.rejections.map((rej) => ({
          strategyId: rej.strategyId,
          securityCode: rej.securityCode,
          side: rej.side,
          reason: rej.reason,
        })),
        exitEventCount: output.exitSignals.length,
        exitEvents: output.exitSignals.map((ev) => ({
          strategyId: ev.strategyId,
          securityCode: ev.securityCode,
          exitKind: ev.exitKind,
          ruleId: ev.ruleId,
        })),
      },
      'portfolio runtime step audited',
    );
  }
}

function createStepCaptureState(): StepCaptureState {
  return {
    alphaSignals: [],
    exitSignals: [],
    barCloseByKey: new Map(),
    sellPlans: [],
    directPlannedBuyKeys: new Set(),
  };
}

function resolveDefinitionSources(definition: SignalRegistryDefinition) {
  const sources = definition.sources.map(
    (s) => String(s) as StrategyMarketSource,
  );
  const rt = sources.filter(
    (s): s is StrategyRealtimeSource =>
      s === REALTIME_SOURCE_TDX || s === REALTIME_SOURCE_QMT,
  );
  return {
    sources,
    realtimeSources: rt.length > 0 ? rt : [DEFAULT_REALTIME_SOURCE],
  };
}

function createStreamMetaCollector() {
  const windowBudgetByStream = new Map<string, number>();
  const sourcesBySecurity = new Map<SecurityCode, Set<StrategyMarketSource>>();
  const realtimeSourcesBySecurity = new Map<
    SecurityCode,
    Set<StrategyRealtimeSource>
  >();
  const externalCodes = new Set<SecurityCode>();
  const externalTargets = new Map<string, RealtimeExternalContextTarget>();
  const recordBudget = (
    code: SecurityCode,
    period: number,
    budget: number,
  ): void => {
    const key = seriesLookupKey(code, period);
    const norm = Math.max(DEFAULT_PORTFOLIO_WINDOW_BUDGET, Math.trunc(budget));
    if (norm > (windowBudgetByStream.get(key) ?? 0))
      windowBudgetByStream.set(key, norm);
  };
  const recordSecuritySources = (
    code: SecurityCode,
    sources: readonly StrategyMarketSource[],
  ): void => {
    const allSet =
      sourcesBySecurity.get(code) ?? new Set<StrategyMarketSource>();
    const rtSet =
      realtimeSourcesBySecurity.get(code) ?? new Set<StrategyRealtimeSource>();
    sourcesBySecurity.set(code, allSet);
    realtimeSourcesBySecurity.set(code, rtSet);
    for (const src of sources) {
      allSet.add(src);
      if (src === REALTIME_SOURCE_TDX || src === REALTIME_SOURCE_QMT)
        rtSet.add(src);
    }
  };
  return {
    windowBudgetByStream,
    sourcesBySecurity,
    realtimeSourcesBySecurity,
    recordBudget,
    recordSecuritySources,
    recordExternalTarget(
      code: SecurityCode,
      period: number,
      minBars: number,
      sources: readonly StrategyMarketSource[],
    ): void {
      externalCodes.add(code);
      recordSecuritySources(code, sources);
      const budget = Math.max(
        DEFAULT_PORTFOLIO_WINDOW_BUDGET,
        Number.isFinite(minBars) && minBars >= 1
          ? Math.trunc(minBars)
          : DEFAULT_PORTFOLIO_WINDOW_BUDGET,
      );
      recordBudget(code, period, budget);
      const key = seriesLookupKey(code, period);
      if ((externalTargets.get(key)?.windowBudget ?? 0) < budget)
        externalTargets.set(key, {
          securityCode: code,
          period,
          windowBudget: budget,
        });
    },
    getExternalContextTargets: (): RealtimeExternalContextTarget[] => [
      ...externalTargets.values(),
    ],
    resolveContextSecurityCodes: (
      tradable: ReadonlySet<SecurityCode>,
    ): SecurityCode[] =>
      [...externalCodes].filter((c) => !tradable.has(c)).sort(),
  };
}

function buildPreviewLedgerAfterSells(
  base: PortfolioLedgerSnapshot,
  slice: PlanSellOrdersInput['slice'],
  sellOrders: readonly OrderRequest[],
): PortfolioLedgerSnapshot {
  if (sellOrders.length === 0) return base;
  const availableCashByStrategyLi = new Map(base.availableCashByStrategyLi);
  const logicalPositions = new Map(base.logicalPositions);
  const physicalPositions = new Map(base.physicalPositions);
  let totalPhysicalCashLi = base.totalPhysicalCashLi;

  for (const o of sellOrders) {
    const shares = Math.max(
      0,
      Math.trunc(
        o.sizing.kind === 'EXACT_SHARES'
          ? o.sizing.shares
          : o.sizing.requestedQuantity,
      ),
    );
    if (shares <= 0) continue;
    const bar = slice.barsBySecurity.get(o.securityCode);
    const phys = physicalPositions.get(o.securityCode);
    const markLi =
      bar && Number.isFinite(bar.close) && bar.close > 0
        ? yuanToLi(bar.close)
        : (phys?.lastPriceLi ?? 0n);
    const proceedsLi = markLi * BigInt(shares);
    totalPhysicalCashLi += proceedsLi;
    const cashKey = availableCashByStrategyLi.has(o.strategyId)
      ? o.strategyId
      : availableCashByStrategyLi.has(SHARED_CASH_POOL_KEY)
        ? SHARED_CASH_POOL_KEY
        : null;
    if (cashKey !== null)
      availableCashByStrategyLi.set(
        cashKey,
        availableCashByStrategyLi.get(cashKey)! + proceedsLi,
      );
    const lk = encodeStrategySecurityKey({
      strategyId: o.strategyId,
      securityCode: o.securityCode,
    });
    const logical = logicalPositions.get(lk);
    if (logical) {
      const rem = Math.max(0, logical.shares - shares);
      logicalPositions.set(lk, {
        ...logical,
        shares: rem,
        lifecycleState: rem > 0 ? logical.lifecycleState : 'CLOSED',
      });
    }
    if (phys) {
      physicalPositions.set(o.securityCode, {
        ...phys,
        totalShares: Math.max(0, phys.totalShares - shares),
        sellableShares: Math.max(0, phys.sellableShares - shares),
      });
    }
  }
  return {
    effectiveTime: base.effectiveTime,
    totalPhysicalCashLi,
    availableCashByStrategyLi,
    logicalPositions,
    physicalPositions,
  };
}

export function buildPortfolioStrategyId(
  definitionId: number,
  versionId: number,
  period: number,
): StrategyId {
  return `${PORTFOLIO_STRATEGY_ID_PREFIX}${definitionId}${PORTFOLIO_STRATEGY_ID_VERSION_SEP}${versionId}${PORTFOLIO_STRATEGY_ID_PERIOD_SEP}${period}`;
}

function collectDefinitionPlans(
  definition: SignalRegistryDefinition,
): readonly SignalRegistryExecutionPlan[] {
  const plans: SignalRegistryExecutionPlan[] = [definition.executionPlan];
  if (definition.plansByPeriod) {
    for (const plan of Object.values(definition.plansByPeriod)) {
      plans.push(plan);
    }
  }
  return plans;
}

function stripSecurityIdFromBar(
  bar: StrategyBar,
  securityCode: SecurityCode,
): StrategyBar {
  return Object.freeze({
    securityCode,
    source: bar.source,
    period: bar.period,
    timestamp: bar.timestamp,
    open: bar.open,
    high: bar.high,
    low: bar.low,
    close: bar.close,
    volume: bar.volume,
    amount: bar.amount,
    type: bar.type,
    ...(bar.isSuspended !== undefined ? { isSuspended: bar.isSuspended } : {}),
  });
}

function createDiscardedMinuteBar(
  securityCode: SecurityCode,
  source: StrategyRealtimeSource,
  timestamp: Date,
): StrategyBar {
  return Object.freeze({
    securityCode,
    source,
    period: MINUTE_PERIOD,
    timestamp: new Date(timestamp.getTime()),
    open: 0,
    high: 0,
    low: 0,
    close: 0,
    volume: ZERO_QUANTITY_TEXT,
    amount: ZERO_QUANTITY_TEXT,
    type: STRATEGY_BAR_TYPE_INCOMPLETE,
    isSuspended: true,
  });
}

function mapPeriodToPortfolioTickKind(period: number): EngineTickKind {
  switch (period) {
    case DAILY_PERIOD:
      return TICK_KIND_MARKET_CLOSE_1500;
    case FIVE_MIN_PERIOD:
      return TICK_KIND_BAR_CLOSE_5M;
    case THIRTY_MIN_PERIOD:
    default:
      return TICK_KIND_BAR_CLOSE_30M;
  }
}

function mapPortfolioTickKindToPeriod(tickKind: EngineTickKind): number | null {
  switch (tickKind) {
    case TICK_KIND_MARKET_CLOSE_1500:
      return DAILY_PERIOD;
    case TICK_KIND_BAR_CLOSE_5M:
      return FIVE_MIN_PERIOD;
    case TICK_KIND_BAR_CLOSE_30M:
      return THIRTY_MIN_PERIOD;
    default:
      return null;
  }
}

function resolveStepPeriod(
  tickKind: EngineTickKind,
  fallbackPeriod: number,
): number {
  switch (tickKind) {
    case TICK_KIND_BAR_CLOSE_5M:
      return FIVE_MIN_PERIOD;
    case TICK_KIND_BAR_CLOSE_30M:
      return fallbackPeriod === MINUTE_PERIOD
        ? MINUTE_PERIOD
        : THIRTY_MIN_PERIOD;
    case TICK_KIND_MARKET_CLOSE_1500:
      return DAILY_PERIOD;
    default:
      return fallbackPeriod;
  }
}

function resolveCanonicalSignalTime(
  period: number,
  effectiveTime: Date,
  tradingDay: string,
): Date {
  if (period === DAILY_PERIOD) {
    return new Date(`${tradingDay}${SHANGHAI_MIDNIGHT_OFFSET_SUFFIX}`);
  }
  if (period === MINUTE_PERIOD) {
    return new Date(effectiveTime.getTime() - MS_PER_MINUTE);
  }
  return new Date(effectiveTime.getTime());
}

function resolveCandidateSource(
  strategyRealtimeSources: readonly StrategyRealtimeSource[],
  triggerSource: StrategyRealtimeSource | undefined,
): StrategyRealtimeSource {
  if (
    triggerSource !== undefined &&
    strategyRealtimeSources.includes(triggerSource)
  ) {
    return triggerSource;
  }
  return strategyRealtimeSources[0] ?? triggerSource ?? DEFAULT_REALTIME_SOURCE;
}

function buildDeferredSellKey(
  strategyId: StrategyId,
  securityCode: SecurityCode,
): string {
  return `${strategyId}${DEFERRED_SELL_KEY_SEP}${securityCode}`;
}

function buildPortfolioAccountSnapshot(
  step: PortfolioStepResult,
  securityCode: SecurityCode,
): PortfolioAlertAccountSnapshotV1 {
  const physicalPos = step.ledgerSnapshot.physicalPositions.get(securityCode);
  return Object.freeze({
    totalPhysicalCashLi: step.ledgerSnapshot.totalPhysicalCashLi.toString(),
    positionShares: physicalPos?.totalShares ?? 0,
    totalNavLi: step.navPoint.totalEquityLi.toString(),
    tradingDay: step.tradingDay,
  });
}

function collectStepFills(
  steps: readonly PortfolioStepResult[],
): readonly BrokerFillRecord[] {
  const fills: BrokerFillRecord[] = [];
  for (const step of steps) {
    for (const fill of step.fills) {
      fills.push(fill);
    }
  }
  return Object.freeze(fills);
}

function collectStepRejections(
  steps: readonly PortfolioStepResult[],
): readonly BrokerRejectionRecord[] {
  const rejections: BrokerRejectionRecord[] = [];
  for (const step of steps) {
    for (const rejection of step.rejections) {
      rejections.push(rejection);
    }
  }
  return Object.freeze(rejections);
}

function countStepIntents(steps: readonly PortfolioStepResult[]): number {
  let total = 0;
  for (const step of steps) {
    total += step.finalIntents.length;
  }
  return total;
}

function parsePositiveNumber(
  raw: number | string | undefined,
  fallback: number,
): number {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const num = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

function parseNonNegativeInteger(
  raw: number | string | undefined,
  fallback: number,
): number {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const num = typeof raw === 'number' ? raw : Number(raw);
  return Number.isSafeInteger(num) && num >= 0 ? num : fallback;
}

function parseT0SecurityCodes(raw: unknown): readonly SecurityCode[] {
  if (raw === undefined || raw === null || raw === '') {
    return Object.freeze([]);
  }
  if (typeof raw !== 'string') {
    throw new Error(
      `Invalid ${CONFIG_KEY_T0_SECURITY_CODES}: expected comma-separated string`,
    );
  }
  const codes: SecurityCode[] = [];
  const seen = new Set<SecurityCode>();
  for (const token of raw.split(',')) {
    const normalized = token.trim().toUpperCase();
    if (!normalized) {
      continue;
    }
    if (!A_SHARE_QUALIFIED_CODE_PATTERN.test(normalized)) {
      throw new Error(
        `Invalid ${CONFIG_KEY_T0_SECURITY_CODES} entry '${token.trim()}': expected XXXXXX.SH, XXXXXX.SZ, or XXXXXX.BJ`,
      );
    }
    if (!seen.has(normalized)) {
      seen.add(normalized);
      codes.push(normalized);
    }
  }
  return Object.freeze(codes);
}

function parseLotSizeBySecurityOption(raw: unknown): Map<SecurityCode, number> {
  const result = new Map<SecurityCode, number>();
  if (raw === undefined || raw === null) {
    return result;
  }
  const entries: Iterable<[string, unknown]> =
    raw instanceof Map
      ? raw.entries()
      : typeof raw === 'object' && !Array.isArray(raw)
        ? Object.entries(raw as Record<string, unknown>)
        : [];
  for (const [rawCode, rawLot] of entries) {
    const code = rawCode.trim();
    if (!code) {
      continue;
    }
    if (
      typeof rawLot === 'number' &&
      Number.isSafeInteger(rawLot) &&
      rawLot > 0
    ) {
      result.set(code, rawLot);
    }
  }
  return result;
}

function mergeLotSizeMaps(
  ...maps: readonly Map<SecurityCode, number>[]
): SecurityLotSizeMap {
  const merged = new Map<SecurityCode, number>();
  for (const map of maps) {
    for (const [code, lotSize] of map) {
      merged.set(code, lotSize);
    }
  }
  return merged;
}

function parseSourcesBySecurityOption(
  raw: unknown,
): ReadonlyMap<SecurityCode, readonly StrategyMarketSource[]> {
  const result = new Map<SecurityCode, readonly StrategyMarketSource[]>();
  if (
    raw === undefined ||
    raw === null ||
    typeof raw !== 'object' ||
    Array.isArray(raw)
  ) {
    return result;
  }
  for (const [rawCode, rawSources] of Object.entries(
    raw as Record<string, unknown>,
  )) {
    const code = rawCode.trim();
    if (!code) {
      continue;
    }
    const list = Array.isArray(rawSources)
      ? rawSources
      : typeof rawSources === 'string'
        ? [rawSources]
        : [];
    const normalized = list
      .map((s) => (typeof s === 'string' ? s.trim() : ''))
      .filter(Boolean) as StrategyMarketSource[];
    if (normalized.length > 0) {
      result.set(code, Object.freeze(normalized));
    }
  }
  return result;
}

function tryLoadCanonicalPolicySafe(): SplicePolicy | null {
  try {
    if (typeof CanonicalPolicyLoader?.load !== 'function') {
      return null;
    }
    return CanonicalPolicyLoader.load();
  } catch (error) {
    if (error instanceof CanonicalDataError) {
      return null;
    }
    throw error;
  }
}

function resolveAuthoritativeSecuritySources(
  securityCode: SecurityCode,
  defSources: readonly StrategyMarketSource[],
  configuredBySecurity: ReadonlyMap<
    SecurityCode,
    readonly StrategyMarketSource[]
  >,
  canonicalPolicy: SplicePolicy | null,
): {
  readonly allSources: readonly StrategyMarketSource[];
  readonly pinnedRealtimeSources: ReadonlySet<StrategyRealtimeSource> | null;
} {
  const explicit = configuredBySecurity.get(securityCode);
  if (explicit !== undefined && explicit.length > 0) {
    const rt = explicit.filter(
      (s): s is StrategyRealtimeSource =>
        s === REALTIME_SOURCE_TDX || s === REALTIME_SOURCE_QMT,
    );
    return {
      allSources: explicit,
      pinnedRealtimeSources: rt.length > 0 ? new Set(rt) : null,
    };
  }

  if (canonicalPolicy !== null && defSources.length > 1) {
    try {
      const segments = resolveSegments(
        canonicalPolicy,
        securityCode,
        DAILY_PERIOD,
      );
      const rawTailSource = segments[segments.length - 1]?.source;
      const tailSource =
        rawTailSource !== undefined
          ? (String(rawTailSource) as StrategyMarketSource)
          : undefined;
      if (tailSource !== undefined && defSources.includes(tailSource)) {
        const pinnedRt =
          tailSource === REALTIME_SOURCE_TDX ||
          tailSource === REALTIME_SOURCE_QMT
            ? new Set<StrategyRealtimeSource>([tailSource])
            : null;
        return {
          allSources: [tailSource],
          pinnedRealtimeSources: pinnedRt,
        };
      }
    } catch (error) {
      if (!(error instanceof CanonicalDataError)) {
        throw error;
      }
    }
  }

  return {
    allSources: defSources,
    pinnedRealtimeSources: null,
  };
}

function assertAssemblyIncludesOffenseSecurity(params: {
  readonly assemblyId: string;
  readonly offenseSecurityCode: SecurityCode;
  readonly strategies: readonly RegisteredStrategyConfig[];
  readonly exitPrewarmBindings: readonly {
    readonly strategyId: string;
    readonly universeCodes: readonly string[];
  }[];
  readonly contextEvaluators: readonly ContextBlackboardEvaluator[];
}): void {
  const {
    assemblyId,
    offenseSecurityCode,
    strategies,
    exitPrewarmBindings,
    contextEvaluators,
  } = params;

  const strategyHasOffense = strategies.some((cfg) =>
    cfg.universeCodes?.includes(offenseSecurityCode),
  );
  if (!strategyHasOffense) {
    const resolvedUniverse = strategies.flatMap(
      (cfg) => cfg.universeCodes ?? [],
    );
    throw new Error(
      `External portfolio assembly '${assemblyId}' offenseSecurityCode '${offenseSecurityCode}' mismatch: engineOptions.strategies universeCodes=[${resolvedUniverse.join(', ')}] does not contain '${offenseSecurityCode}' (check private plugin sync)`,
    );
  }

  if (
    exitPrewarmBindings.length > 0 &&
    !exitPrewarmBindings.some((binding) =>
      binding.universeCodes.includes(offenseSecurityCode),
    )
  ) {
    const resolvedBindings = exitPrewarmBindings.flatMap(
      (b) => b.universeCodes,
    );
    throw new Error(
      `External portfolio assembly '${assemblyId}' offenseSecurityCode '${offenseSecurityCode}' mismatch: exitPrewarmBindings universeCodes=[${resolvedBindings.join(', ')}] does not contain '${offenseSecurityCode}' (check private plugin sync)`,
    );
  }

  const scopedEvaluators = contextEvaluators.filter((ev) => {
    const candidate = ev as ContextBlackboardEvaluator & {
      readonly securityCodes?: unknown;
    };
    return Array.isArray(candidate.securityCodes);
  });
  if (
    scopedEvaluators.length > 0 &&
    !scopedEvaluators.some((ev) => {
      const codes = (
        ev as ContextBlackboardEvaluator & {
          readonly securityCodes: readonly unknown[];
        }
      ).securityCodes;
      return codes.includes(offenseSecurityCode);
    })
  ) {
    throw new Error(
      `External portfolio assembly '${assemblyId}' offenseSecurityCode '${offenseSecurityCode}' mismatch: contextEvaluators securityCodes do not contain '${offenseSecurityCode}' (check private plugin sync)`,
    );
  }
}

function resolveSliceMarkPriceLi(
  securityCode: SecurityCode,
  slice: PlanSellOrdersInput['slice'],
  ledger: PortfolioLedgerSnapshot,
): bigint {
  const bar = slice.barsBySecurity.get(securityCode);
  if (bar !== undefined && Number.isFinite(bar.close) && bar.close > 0) {
    return yuanToLi(bar.close);
  }
  const phys = ledger.physicalPositions.get(securityCode);
  return phys !== undefined && phys.lastPriceLi > 0n ? phys.lastPriceLi : 0n;
}

function computePreviewTotalEquityLi(
  slice: PlanSellOrdersInput['slice'],
  ledger: PortfolioLedgerSnapshot,
): bigint {
  let equityLi = ledger.totalPhysicalCashLi;
  for (const [securityCode, pos] of ledger.physicalPositions) {
    if (pos.totalShares <= 0) {
      continue;
    }
    const markLi = resolveSliceMarkPriceLi(securityCode, slice, ledger);
    equityLi += markLi * BigInt(pos.totalShares);
  }
  return equityLi;
}
