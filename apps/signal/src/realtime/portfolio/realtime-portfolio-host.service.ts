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
  PORTFOLIO_ALERT_SIDE_BUY,
  PORTFOLIO_ALERT_SIDE_SELL,
  portfolioSignalTypeForCategory,
  type PortfolioAlertAccountSnapshotV1,
  type PortfolioAlertEventCategory,
  type PortfolioAlertPayloadV1,
  type PortfolioAlertSide,
} from '@app/contracts';
import {
  resolveRealtimeStrategyMode,
  type RealtimeStrategyMode,
} from '@app/config';
import {
  SecurityIdentityMap,
  type StrategyBar,
  type StrategyMarketSource,
  type StrategyRealtimeSource,
} from '@app/market-data';
import {
  CompositePortfolioExitPlugin,
  DecisionFlowAlphaPlugin,
  encodeEntryAnchorEnvelopeJson,
  encodeStrategySecurityKey,
  InMemoryRiskLockoutRegistry,
  MultiAssetBroker,
  PassThroughEventOptimizer,
  PortfolioLedger,
  PriceLevelPositionExitPlugin,
  PriorityCappedAllocator,
  PriorityStrategyBudgetArbiter,
  RealtimePortfolioRuntime,
  seriesLookupKey,
  SlotCappedCtaOptimizer,
  type BrokerFillRecord,
  type BrokerRejectionRecord,
  type BrokerSecurityMetadata,
  type ContextBlackboardEvaluator,
  type DecisionFlowCapturedSignal,
  type EngineTickKind,
  type LogicalPositionState,
  type PortfolioExitSignalEvent,
  type PortfolioStepResult,
  type PositionExitPlugin,
  type RealtimeExternalContextTarget,
  type RealtimeHydrationInput,
  type RealtimeHydrationSummary,
  type RealtimeMinuteBarEvent,
  type RealtimeRuntimeStats,
  type RegisteredStrategyConfig,
  type RiskLockoutRule,
  type SecurityCode,
  type StrategyId,
  type TargetIntent,
} from '@app/portfolio-engine';
import { Security } from '@app/shared-data';
import type { ShadowStrategyCandidate } from '@app/signal';
import {
  availabilityKey,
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
  readonly plugin: CompositePortfolioExitPlugin;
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

  private runtime: RealtimePortfolioRuntime | null = null;
  private lockoutRegistry: InMemoryRiskLockoutRegistry | null = null;
  private priorDeferredSellKeys = new Set<string>();
  private hydrationStreamSpecs: readonly PortfolioHydrationStreamSpec[] =
    Object.freeze([]);
  private lastSnapshotGeneration = 0;

  private capturingStepEvents = false;
  private stepAlphaSignals: DecisionFlowCapturedSignal[] = [];
  private stepExitSignals: PortfolioExitSignalEvent[] = [];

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
    const externalCodesSet = new Set<SecurityCode>();
    const externalTargetBudgets = new Map<string, number>();
    const externalTargetMeta = new Map<
      string,
      {
        readonly securityCode: SecurityCode;
        readonly period: number;
        readonly sources: Set<StrategyMarketSource>;
        readonly realtimeSources: Set<StrategyRealtimeSource>;
      }
    >();

    const decisionPeriodSet = new Set<number>();
    const exitSurveillancePeriodSet = new Set<number>();
    const contextPeriodSet = new Set<number>();
    const windowBudgetByStream = new Map<string, number>();
    const sourcesBySecurity = new Map<
      SecurityCode,
      Set<StrategyMarketSource>
    >();
    const realtimeSourcesBySecurity = new Map<
      SecurityCode,
      Set<StrategyRealtimeSource>
    >();

    const strategyConfigs: RegisteredStrategyConfig[] = [];
    const exitPrewarmBindings: ExitPrewarmBinding[] = [];

    const recordBudget = (
      code: SecurityCode,
      period: number,
      budget: number,
    ): void => {
      const key = seriesLookupKey(code, period);
      const normalized = Math.max(
        DEFAULT_PORTFOLIO_WINDOW_BUDGET,
        Math.trunc(budget),
      );
      const prev = windowBudgetByStream.get(key) ?? 0;
      if (normalized > prev) {
        windowBudgetByStream.set(key, normalized);
      }
    };

    const recordSecuritySources = (
      code: SecurityCode,
      sources: readonly StrategyMarketSource[],
    ): void => {
      let allSet = sourcesBySecurity.get(code);
      if (!allSet) {
        allSet = new Set<StrategyMarketSource>();
        sourcesBySecurity.set(code, allSet);
      }
      let rtSet = realtimeSourcesBySecurity.get(code);
      if (!rtSet) {
        rtSet = new Set<StrategyRealtimeSource>();
        realtimeSourcesBySecurity.set(code, rtSet);
      }
      for (const src of sources) {
        allSet.add(src);
        if (src === REALTIME_SOURCE_TDX || src === REALTIME_SOURCE_QMT) {
          rtSet.add(src);
        }
      }
    };

    for (const definition of activeDefinitions) {
      const universeCodes = this.resolveDefinitionUniverseCodes(definition);
      if (universeCodes.length === 0) {
        continue;
      }

      const defSources = definition.sources.map(
        (s) => String(s) as StrategyMarketSource,
      );
      const defRealtimeSources = defSources.filter(
        (s): s is StrategyRealtimeSource =>
          s === REALTIME_SOURCE_TDX || s === REALTIME_SOURCE_QMT,
      );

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
          externalCodesSet.add(extCode);
          const targetKey = seriesLookupKey(extCode, extReq.period);
          const prevBudget = externalTargetBudgets.get(targetKey) ?? 0;
          const nextBudget = Math.max(
            prevBudget,
            DEFAULT_PORTFOLIO_WINDOW_BUDGET,
            Math.trunc(extReq.minBars),
          );
          externalTargetBudgets.set(targetKey, nextBudget);
          recordBudget(extCode, extReq.period, nextBudget);

          let meta = externalTargetMeta.get(targetKey);
          if (!meta) {
            meta = {
              securityCode: extCode,
              period: extReq.period,
              sources: new Set<StrategyMarketSource>(),
              realtimeSources: new Set<StrategyRealtimeSource>(),
            };
            externalTargetMeta.set(targetKey, meta);
          }
          for (const src of defSources) {
            meta.sources.add(src);
          }
          for (const rtSrc of defRealtimeSources) {
            meta.realtimeSources.add(rtSrc);
          }
          recordSecuritySources(extCode, defSources);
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
            if (this.capturingStepEvents) {
              this.stepAlphaSignals.push(signal);
            }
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
            if (this.capturingStepEvents) {
              this.stepExitSignals.push(event);
            }
          },
        });

        const exitPlugins: PositionExitPlugin[] = [];
        if (externalExitPlugin) {
          const composite = new CompositePortfolioExitPlugin({
            externalPlugin: externalExitPlugin,
            ...(exitRules.length > 0 ? { priceLevelPlugin } : {}),
            onExitSignal: (event) => {
              if (this.capturingStepEvents) {
                this.stepExitSignals.push(event);
              }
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

        const optimizer =
          universeCodes.length > 1
            ? new SlotCappedCtaOptimizer({ maxSlots: universeCodes.length })
            : new PassThroughEventOptimizer();

        strategyConfigs.push({
          strategyId,
          schedule: {
            strategyId,
            decisionTicks: [evalTickKind],
            exitTicks: [...exitTicksSet],
          },
          universeCodes,
          timeSeriesPlugins: [{ plugin: alphaPlugin }],
          optimizer,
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
          realtimeSources:
            defRealtimeSources.length > 0
              ? defRealtimeSources
              : [DEFAULT_REALTIME_SOURCE],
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

    if (contextEvaluators.length > 0 && !decisionPeriodSet.has(DAILY_PERIOD)) {
      contextPeriodSet.add(DAILY_PERIOD);
      for (const code of tradableSecurityCodes) {
        recordBudget(code, DAILY_PERIOD, DEFAULT_PORTFOLIO_WINDOW_BUDGET);
      }
    }

    const externalContextTargets: RealtimeExternalContextTarget[] = [];
    for (const [targetKey, meta] of externalTargetMeta.entries()) {
      externalContextTargets.push({
        securityCode: meta.securityCode,
        period: meta.period,
        windowBudget:
          externalTargetBudgets.get(targetKey) ??
          DEFAULT_PORTFOLIO_WINDOW_BUDGET,
      });
    }

    const contextSecurityCodes = [...externalCodesSet]
      .filter((code) => !tradableCodesSet.has(code))
      .sort();

    const decisionPeriods = [...decisionPeriodSet].sort((a, b) => a - b);
    const exitSurveillancePeriods = [...exitSurveillancePeriodSet]
      .filter((period) => !decisionPeriodSet.has(period))
      .sort((a, b) => a - b);
    const contextPeriods = [...contextPeriodSet]
      .filter(
        (period) =>
          !decisionPeriodSet.has(period) &&
          !exitSurveillancePeriodSet.has(period),
      )
      .sort((a, b) => a - b);

    const strategyIds = strategyConfigs.map((cfg) => cfg.strategyId);
    const lockoutRegistry = new InMemoryRiskLockoutRegistry();
    this.lockoutRegistry = lockoutRegistry;
    const arbiter = new PriorityStrategyBudgetArbiter({
      rules: strategyConfigs.map((cfg, idx) => ({
        strategyId: cfg.strategyId,
        priority: strategyConfigs.length - idx,
        maxBudgetRatio: 1,
      })),
    });
    const rebalancer = new PriorityCappedAllocator({
      lotSize: TRADING_LAYER_DEFAULTS.DEFAULT_LOT_SIZE,
      feeEnabled: true,
      slippageRatio: DEFAULT_BROKER_SLIPPAGE_RATIO,
    });
    const broker = new MultiAssetBroker({
      executionMode: DEFAULT_BROKER_EXECUTION_MODE,
      slippageRatio: DEFAULT_BROKER_SLIPPAGE_RATIO,
      lotSize: TRADING_LAYER_DEFAULTS.DEFAULT_LOT_SIZE,
      feeEnabled: true,
      securityMetadata,
    });
    const t0Opt =
      this.t0SecurityCodes.length > 0
        ? { t0SecurityCodes: this.t0SecurityCodes }
        : {};
    const ledger = new PortfolioLedger({
      cashPoolMode: LEDGER_CASH_POOL_SHARED,
      initialCashLi: yuanToLi(this.seedCapitalYuan),
      strategyIds,
      ...t0Opt,
    });

    this.runtime = new RealtimePortfolioRuntime({
      strategies: strategyConfigs,
      ledger,
      ...t0Opt,
      contextEvaluators,
      lockoutRegistry,
      arbiter,
      rebalancer,
      broker,
      executionMode: DEFAULT_BROKER_EXECUTION_MODE,
      enableSkipTickFastPath: true,
      batchFastMode: false,
      tradableSecurityCodes,
      ...(contextSecurityCodes.length > 0 ? { contextSecurityCodes } : {}),
      ...(externalContextTargets.length > 0 ? { externalContextTargets } : {}),
      decisionPeriods,
      ...(exitSurveillancePeriods.length > 0
        ? { exitSurveillancePeriods }
        : {}),
      ...(contextPeriods.length > 0 ? { contextPeriods } : {}),
      windowBudgetBySecurityAndPeriod: windowBudgetByStream,
      onPrewarmBar:
        exitPrewarmBindings.length > 0
          ? (event) => {
              for (const binding of exitPrewarmBindings) {
                if (binding.universeCodeSet.has(event.securityCode)) {
                  binding.plugin.onPrewarmBar(
                    binding.strategyId,
                    event.securityCode,
                    event.bar,
                    event.period,
                  );
                }
              }
            }
          : undefined,
    });

    this.hydrationStreamSpecs = Object.freeze(
      this.buildHydrationStreamSpecs(
        tradableSecurityCodes,
        decisionPeriods,
        exitSurveillancePeriods,
        contextPeriods,
        externalContextTargets,
        windowBudgetByStream,
        sourcesBySecurity,
        realtimeSourcesBySecurity,
      ),
    );

    this.syncHealthState();
    return this.runtime;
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

    const prevCapturing = this.capturingStepEvents;
    this.capturingStepEvents = false;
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
      this.capturingStepEvents = prevCapturing;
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
    this.stepAlphaSignals = [];
    this.stepExitSignals = [];
    this.capturingStepEvents = true;

    let ingestResult: Awaited<
      ReturnType<RealtimePortfolioRuntime['ingestMinuteBar']>
    >;
    let capturedAlphas: readonly DecisionFlowCapturedSignal[];
    let capturedExits: readonly PortfolioExitSignalEvent[];

    try {
      ingestResult = await this.runtime.ingestMinuteBar(minuteEvent);
      capturedAlphas = Object.freeze([...this.stepAlphaSignals]);
      capturedExits = Object.freeze([...this.stepExitSignals]);
    } finally {
      this.capturingStepEvents = false;
      this.stepAlphaSignals = [];
      this.stepExitSignals = [];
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
            capturedAlphas,
            capturedExits,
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
      alphaSignals: capturedAlphas,
      exitSignals: capturedExits,
      fills,
      rejections,
      candidates,
    });

    if (this.mode === PORTFOLIO_MODE_SHADOW) {
      if (
        ingestResult.steps.length > 0 ||
        capturedAlphas.length > 0 ||
        capturedExits.length > 0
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

      this.stepAlphaSignals = [];
      this.stepExitSignals = [];
      this.capturingStepEvents = true;

      let flushResult: Awaited<
        ReturnType<RealtimePortfolioRuntime['flushUpTo']>
      >;
      let capturedAlphas: readonly DecisionFlowCapturedSignal[];
      let capturedExits: readonly PortfolioExitSignalEvent[];

      try {
        flushResult = await this.runtime.flushUpTo(targetEffectiveMs);
        capturedAlphas = Object.freeze([...this.stepAlphaSignals]);
        capturedExits = Object.freeze([...this.stepExitSignals]);
      } finally {
        this.capturingStepEvents = false;
        this.stepAlphaSignals = [];
        this.stepExitSignals = [];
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
          ? this.mapStepsToCandidates(
              flushResult.steps,
              capturedAlphas,
              capturedExits,
              undefined,
            )
          : Object.freeze([]);

      const output: RealtimePortfolioFlushOutput = Object.freeze({
        mode: this.mode,
        targetEffectiveMs,
        flushedBucketCount: flushResult.flushedBucketCount,
        steps: flushResult.steps,
        alphaSignals: capturedAlphas,
        exitSignals: capturedExits,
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
          exitEventCount: capturedExits.length,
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
  ): Promise<Record<SecurityCode, BrokerSecurityMetadata>> {
    const metadata: Record<SecurityCode, BrokerSecurityMetadata> = {};
    const allIds = new Set<number>();
    const allNormalizedCodes = new Set<string>();

    for (const def of definitions) {
      for (const id of def.securityIds) {
        allIds.add(id);
      }
      for (const code of def.targetUniverse) {
        allNormalizedCodes.add(normalizeSecurityCode(code));
      }
      for (const plan of collectDefinitionPlans(def)) {
        for (const req of plan.externalContextRequirements ?? []) {
          if (req.securityId !== undefined) {
            allIds.add(req.securityId);
          }
          if (req.securityCode) {
            allNormalizedCodes.add(normalizeSecurityCode(req.securityCode));
          }
        }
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

  private mapStepsToCandidates(
    steps: readonly PortfolioStepResult[],
    alphaSignals: readonly DecisionFlowCapturedSignal[],
    exitSignals: readonly PortfolioExitSignalEvent[],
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

      // 1. 先映射本步实际撮合成交（next_bar_open / 停牌或跌停顺延复牌成交）
      for (const fill of step.fills) {
        const candidate = this.mapFillToCandidate(
          step,
          fill,
          triggerSource,
          nextOrdinal,
        );
        if (candidate !== null) {
          candidates.push(candidate);
        }
      }

      // 2. 再映射本步终态意图（风控止损出场 RISK_EXIT / 常规买卖意图 BUY_INTENT & SELL_INTENT）
      for (const intent of step.finalIntents) {
        const candidate = this.mapIntentToCandidate(
          step,
          intent,
          alphaSignals,
          exitSignals,
          triggerSource,
          nextOrdinal,
        );
        if (candidate !== null) {
          candidates.push(candidate);
        }
      }

      // 3. 同步本步结束后的顺延卖单集合，供后续步进识别 deferred 复牌/开板成交
      this.priorDeferredSellKeys = new Set(
        step.deferredSells.map((deferred) =>
          buildDeferredSellKey(
            deferred.order.strategyId,
            deferred.order.securityCode,
          ),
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

    const isRiskExit =
      intent.source === INTENT_SOURCE_RISK_EXIT ||
      intent.urgentRiskCut === true;
    const isSellIntent =
      !isRiskExit &&
      ((intent.targetWeight !== undefined && intent.targetWeight <= 0) ||
        (intent.scaleCurrentPosition !== undefined &&
          intent.scaleCurrentPosition < 1) ||
        matchedAlpha?.signalKind === SIGNAL_KIND_EXIT);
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
    const triggerPrice =
      matchedAlpha?.triggerPrice ??
      matchedExit?.triggerPrice ??
      (intent.entryAnchors?.signalAnchorPriceLi !== undefined
        ? liToYuan(intent.entryAnchors.signalAnchorPriceLi)
        : 0);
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
