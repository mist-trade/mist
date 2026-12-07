import type { ProjectedStrategyBar, StrategyBar } from '@app/market-data';
import {
  collectContextPrefetchSpecs,
  contextSeriesKey,
  DecisionFlowEvaluator,
  ExternalFactorPluginLoader,
  extractPivotEvidence,
  factorPluginRegistry,
  findBadgeTextFromTrace,
  isMissingContextSeriesError,
  selectPassingGuardTraceItems,
  yuanToLi,
  type ContextPrefetchSpec,
  type DecisionFlowNode,
  type DecisionResult,
  type ExternalContextRequirement,
  type FactorContext,
  type FactorOpinion,
  type FactorPlugin,
  type FactorPluginRegistry,
  type SignalIntent,
} from '@app/strategy';
import type {
  EntryAnchorEnvelope,
  SecurityCode,
  StrategyId,
} from '../contracts/types';
import { createEntryAnchorEnvelope } from '../envelope/entry-anchor-envelope';

export interface DecisionFlowCapturedSignal {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly signalKind: 'entry' | 'exit';
  readonly triggerPeriod: number;
  readonly intent: SignalIntent;
  readonly originPluginId?: string;
  readonly signalTime: Date;
  readonly effectiveTime: Date;
  readonly triggerPrice: number;
  readonly pivotTime: string | null;
  readonly pivotPrice: number | null;
  readonly signalType: string;
  readonly badgeText?: string;
  readonly displayTag?: string;
  readonly styleMeta?: Readonly<{
    color?: string;
    position?: 'above' | 'below';
  }>;
  readonly decisionTrace: Readonly<Record<string, unknown>>;
  readonly contextSnapshot: Readonly<Record<string, unknown>>;
  readonly ruleSnapshot: Readonly<Record<string, unknown>>;
}

export type DecisionFlowAlphaSkipReason =
  | 'insufficient_history'
  | 'missing_context';

export interface DecisionFlowAlphaPluginOptions {
  readonly id?: string;
  readonly strategyId: StrategyId;
  readonly flow: DecisionFlowNode;
  readonly registry?: FactorPluginRegistry;
  readonly evaluationPeriod: number;
  readonly requiredBarCount?: number;
  readonly contextRequirements?: Readonly<Record<number, number>>;
  readonly externalContextRequirements?: readonly ExternalContextRequirement[];
  readonly signalKind?: 'entry' | 'exit';
  readonly ruleSnapshot?: Readonly<Record<string, unknown>>;
  readonly planScope?: string;
  readonly wrapExternalEntryAnchors?: (plugin: FactorPlugin) => FactorPlugin;
  readonly onSignal?: (signal: DecisionFlowCapturedSignal) => void;
  readonly onSkip?: (
    reason: DecisionFlowAlphaSkipReason,
    securityCode: SecurityCode,
  ) => void;
}

interface SeriesTailSnapshot {
  readonly timestamp: Date;
  readonly close: number;
  readonly low: number;
}

function isProjectedBarLike(value: unknown): value is ProjectedStrategyBar {
  return (
    Boolean(value) &&
    typeof value === 'object' &&
    'rawBar' in (value as Record<string, unknown>) &&
    'ohlc' in (value as Record<string, unknown>)
  );
}

function extractSeriesTail(series: unknown): SeriesTailSnapshot | undefined {
  if (!Array.isArray(series) || series.length === 0) {
    return undefined;
  }
  const tail = series[series.length - 1];
  if (isProjectedBarLike(tail)) {
    const close = tail.ohlc.effective?.close ?? tail.rawBar.close;
    const low = tail.ohlc.effective?.low ?? tail.rawBar.low;
    return {
      timestamp: tail.rawBar.timestamp,
      close,
      low,
    };
  }
  const raw = tail as Partial<StrategyBar>;
  if (
    raw.timestamp instanceof Date &&
    typeof raw.close === 'number' &&
    typeof raw.low === 'number'
  ) {
    return {
      timestamp: raw.timestamp,
      close: raw.close,
      low: raw.low,
    };
  }
  return undefined;
}

function findOriginPluginId(decision: DecisionResult): string | undefined {
  const items = selectPassingGuardTraceItems(decision.trace);
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (!item.pluginId) continue;
    if (item.action === undefined || item.action === decision.action) {
      return item.pluginId;
    }
  }
  return undefined;
}

function findPrimaryGuardEvidence(
  decision: DecisionResult,
): Readonly<Record<string, unknown>> | undefined {
  const items = selectPassingGuardTraceItems(decision.trace);
  for (let i = items.length - 1; i >= 0; i--) {
    const item = items[i];
    if (
      item.evidence &&
      typeof item.evidence === 'object' &&
      (item.action === undefined || item.action === decision.action)
    ) {
      return item.evidence as Readonly<Record<string, unknown>>;
    }
  }
  return undefined;
}

function readPositiveNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : undefined;
}

function readNonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/**
 * `[1. 纯 Alpha 层]` 决策流树因子插件适配器：
 *
 * - 将 `DecisionFlowNode` + `FactorPluginRegistry` 编译树包装为 `FactorPlugin`，
 *   运行于 `DefaultTimeSeriesPluginAdapter`（严格隔离 `StrategyPositionView` 与现金）；
 * - 内置 `context` 角色插件预求值（按 `contextOpinionKey` 去重缓存）与足额窗口检查；
 * - 为每次 `evaluate` 克隆可写 `attributes` 副本，确保不触发 `BlackboardFrozenError`；
 * - 在 `BUY` 意见上自动挂载 `EntryAnchorEnvelope`（优先委派外部锚点包装器，缺省回退至公共构造器）。
 */
export class DecisionFlowAlphaPlugin implements FactorPlugin {
  readonly id: string;
  readonly name: string;
  readonly category = 'TECHNICAL' as const;
  readonly version = '1.0.0';
  readonly description = 'PortfolioEngine DecisionFlow Alpha adapter';

  private readonly strategyId: StrategyId;
  private readonly flow: DecisionFlowNode;
  private readonly registry: FactorPluginRegistry;
  private readonly evaluator: DecisionFlowEvaluator;
  private readonly prefetchSpecs: readonly ContextPrefetchSpec[];
  private readonly prefetchPeriodsByCacheKey: ReadonlyMap<
    string,
    ReadonlySet<number>
  >;
  private readonly evaluationPeriod: number;
  private readonly requiredBarCount: number;
  private readonly contextRequirements: Readonly<Record<number, number>>;
  private readonly externalContextRequirements: readonly ExternalContextRequirement[];
  private readonly signalKindOverride?: 'entry' | 'exit';
  private readonly ruleSnapshot: Readonly<Record<string, unknown>>;
  private readonly planScope: string;
  private readonly wrapExternalEntryAnchors: (
    plugin: FactorPlugin,
  ) => FactorPlugin;
  private readonly onSignal?: (signal: DecisionFlowCapturedSignal) => void;
  private readonly onSkip?: (
    reason: DecisionFlowAlphaSkipReason,
    securityCode: SecurityCode,
  ) => void;

  constructor(options: DecisionFlowAlphaPluginOptions) {
    this.strategyId = options.strategyId;
    this.id = options.id ?? `decision-flow:${options.strategyId}`;
    this.name = `DecisionFlow(${options.strategyId})`;
    this.flow = options.flow;
    this.registry = options.registry ?? factorPluginRegistry;
    this.evaluator = new DecisionFlowEvaluator({ registry: this.registry });
    this.evaluationPeriod = options.evaluationPeriod;
    this.requiredBarCount = Math.max(1, options.requiredBarCount ?? 1);
    this.contextRequirements = options.contextRequirements ?? {};
    this.externalContextRequirements =
      options.externalContextRequirements ?? [];
    this.signalKindOverride = options.signalKind;
    this.ruleSnapshot = Object.freeze({ ...(options.ruleSnapshot ?? {}) });
    this.planScope =
      options.planScope ?? `${options.strategyId}:${options.evaluationPeriod}`;
    this.wrapExternalEntryAnchors =
      options.wrapExternalEntryAnchors ??
      ((plugin) =>
        ExternalFactorPluginLoader.wrapAlphaPluginForPortfolio(plugin));
    this.onSignal = options.onSignal;
    this.onSkip = options.onSkip;

    this.prefetchSpecs = collectContextPrefetchSpecs(this.flow, this.registry);
    const periodMap = new Map<string, Set<number>>();
    for (const spec of this.prefetchSpecs) {
      let periods = periodMap.get(spec.cacheKey);
      if (!periods) {
        periods = new Set<number>();
        periodMap.set(spec.cacheKey, periods);
      }
      const plugin = this.registry.get(spec.pluginId);
      const decl = plugin?.resolveContextRequirements?.(spec.params, {
        evaluationPeriod: this.evaluationPeriod,
      });
      const evalPeriods = decl
        ? Object.keys(decl).map(Number)
        : [this.evaluationPeriod];
      const activeEvalPeriods =
        evalPeriods.length > 0 ? evalPeriods : [this.evaluationPeriod];
      if (activeEvalPeriods.includes(this.evaluationPeriod)) {
        periods.add(this.evaluationPeriod);
      }
    }
    this.prefetchPeriodsByCacheKey = periodMap;
  }

  /**
   * 预热相静默求值：推进有状态子插件（如 ChanBsp）游标但不发射信号。
   */
  async evaluateSilent(context: FactorContext): Promise<void> {
    await this.runFlow(context, true);
  }

  async evaluate(context: FactorContext): Promise<FactorOpinion> {
    return this.runFlow(context, false);
  }

  private async runFlow(
    context: FactorContext,
    silent: boolean,
  ): Promise<FactorOpinion> {
    const securityCode = context.securityCode;
    const primarySeries = context.attributes.get(
      contextSeriesKey(securityCode, this.evaluationPeriod),
    );
    if (
      !Array.isArray(primarySeries) ||
      primarySeries.length < this.requiredBarCount
    ) {
      if (!silent) {
        this.onSkip?.('insufficient_history', securityCode);
      }
      return { action: 'NEUTRAL', reason: 'insufficient_history' };
    }

    if (!this.isContextReady(context)) {
      if (!silent) {
        this.onSkip?.('insufficient_history', securityCode);
      }
      return { action: 'NEUTRAL', reason: 'insufficient_history' };
    }

    const tail = extractSeriesTail(primarySeries);
    const signalTime = tail?.timestamp ?? context.timestamp;
    const effectiveTime = context.timestamp;

    const callContext: FactorContext = {
      securityCode,
      timestamp: signalTime,
      period: this.evaluationPeriod,
      attributes: new Map(context.attributes),
    };

    const missingContextErrors = new Map<string, Error>();
    await this.prefetchContextOpinions(callContext, missingContextErrors);

    let decision: DecisionResult;
    try {
      decision = await this.evaluator.evaluate(this.flow, callContext, {
        planScope: this.planScope,
        missingContextErrors,
      });
    } catch (error) {
      if (isMissingContextSeriesError(error)) {
        if (!silent) {
          this.onSkip?.('missing_context', securityCode);
        }
        return { action: 'NEUTRAL', reason: 'missing_context' };
      }
      throw error;
    }

    if (
      silent ||
      decision.status !== 'SIGNAL_EMITTED' ||
      (decision.action !== 'BUY' && decision.action !== 'SELL')
    ) {
      return {
        action: 'NEUTRAL',
        reason: decision.reason ?? 'neutral',
      };
    }

    const isBuy = decision.action === 'BUY';
    const triggerPrice = tail?.close ?? 0;
    const pivot = extractPivotEvidence(decision);
    const badgeText =
      decision.badgeText ?? findBadgeTextFromTrace(decision.trace);
    const originPluginId = findOriginPluginId(decision);
    const primaryEvidence = findPrimaryGuardEvidence(decision);
    const mergedEvidence: Record<string, unknown> = {
      ...(primaryEvidence ?? {}),
      ...(decision.evidence ?? {}),
      triggerPrice,
      effectiveTime,
      ...(originPluginId ? { originPluginId } : {}),
      ...(pivot?.pivotPrice !== undefined
        ? { pivotPrice: pivot.pivotPrice }
        : {}),
      ...(pivot?.pivotTime !== undefined ? { pivotTime: pivot.pivotTime } : {}),
    };

    const intent: SignalIntent = isBuy ? 'ENTRY' : 'EXIT';
    const signalKind = this.signalKindOverride ?? (isBuy ? 'entry' : 'exit');
    const signalType = decision.signalTag ?? decision.action ?? 'decision_flow';

    const decisionTrace: Record<string, unknown> = {
      status: decision.status,
      action: decision.action,
      signalTag: decision.signalTag,
      badgeText,
      reason: decision.reason,
      trace: decision.trace,
      ...(decision.evidence ? { evidence: decision.evidence } : {}),
    };
    const contextSnapshot: Record<string, unknown> = {
      action: decision.action,
      signalTag: decision.signalTag,
      badgeText,
      reason: decision.reason,
    };

    this.onSignal?.({
      strategyId: this.strategyId,
      securityCode,
      signalKind,
      triggerPeriod: this.evaluationPeriod,
      intent,
      ...(originPluginId ? { originPluginId } : {}),
      signalTime,
      effectiveTime,
      triggerPrice,
      pivotTime: pivot?.pivotTime ?? null,
      pivotPrice: pivot?.pivotPrice ?? null,
      signalType,
      badgeText,
      displayTag: decision.displayTag,
      styleMeta: decision.styleMeta,
      decisionTrace,
      contextSnapshot,
      ruleSnapshot: this.ruleSnapshot,
    });

    let entryAnchors: EntryAnchorEnvelope | undefined;
    if (isBuy && triggerPrice > 0) {
      entryAnchors = await this.buildEntryAnchors(
        callContext,
        originPluginId ?? this.id,
        {
          action: 'BUY',
          reason: decision.reason,
          badgeText,
          displayTag: decision.displayTag,
          styleMeta: decision.styleMeta,
          evidence: mergedEvidence,
        },
        triggerPrice,
        tail?.low ?? triggerPrice,
        pivot?.pivotPrice,
      );
    }

    return {
      action: decision.action,
      reason:
        decision.reason ??
        (decision.action === 'BUY' ? 'signal_buy' : 'signal_sell'),
      ...(badgeText !== undefined ? { badgeText } : {}),
      ...(decision.displayTag !== undefined
        ? { displayTag: decision.displayTag }
        : {}),
      ...(decision.styleMeta !== undefined
        ? { styleMeta: decision.styleMeta }
        : {}),
      evidence: {
        ...mergedEvidence,
        ...(entryAnchors !== undefined ? { entryAnchors } : {}),
      },
    };
  }

  private isContextReady(context: FactorContext): boolean {
    const securityCode = context.securityCode;
    for (const [rawPeriod, required] of Object.entries(
      this.contextRequirements,
    )) {
      const period = Number(rawPeriod);
      const series = context.attributes.get(
        contextSeriesKey(securityCode, period),
      );
      if (!Array.isArray(series) || series.length < required) {
        return false;
      }
    }
    for (const req of this.externalContextRequirements) {
      const series = context.attributes.get(
        contextSeriesKey(req.securityCode, req.period),
      );
      if (!Array.isArray(series) || series.length < req.minBars) {
        return false;
      }
    }
    return true;
  }

  private async prefetchContextOpinions(
    baseContext: FactorContext,
    missingContextErrors: Map<string, Error>,
  ): Promise<void> {
    for (const spec of this.prefetchSpecs) {
      if (
        !this.prefetchPeriodsByCacheKey
          .get(spec.cacheKey)
          ?.has(baseContext.period)
      ) {
        continue;
      }
      const plugin = this.registry.get(spec.pluginId);
      if (!plugin) continue;
      const callContext: FactorContext = {
        ...baseContext,
        attributes: new Map(baseContext.attributes),
      };
      try {
        const opinion = await plugin.evaluate(callContext, spec.params);
        baseContext.attributes.set(spec.cacheKey, opinion);
      } catch (error) {
        if (isMissingContextSeriesError(error)) {
          missingContextErrors.set(spec.cacheKey, error);
          continue;
        }
        throw error;
      }
    }
  }

  private async buildEntryAnchors(
    context: FactorContext,
    originPluginId: string,
    opinion: FactorOpinion,
    triggerPrice: number,
    entryLow: number,
    pivotPrice?: number,
  ): Promise<EntryAnchorEnvelope | undefined> {
    const innerPlugin: FactorPlugin = {
      id: originPluginId,
      name: originPluginId,
      category: 'TECHNICAL',
      version: '1.0.0',
      description: 'Internal entry anchor wrapper adapter',
      evaluate: async () => opinion,
    };
    const wrapped = this.wrapExternalEntryAnchors(innerPlugin);
    if (wrapped !== innerPlugin) {
      try {
        const wrappedOpinion = await wrapped.evaluate(context);
        const candidate = wrappedOpinion.evidence?.entryAnchors;
        if (candidate && typeof candidate === 'object') {
          return createEntryAnchorEnvelope(candidate as EntryAnchorEnvelope);
        }
      } catch {
        // 外部锚点构造失败时回退至公共锚点，保证永不中断主回测
      }
    }

    const ev = opinion.evidence;
    const defensePrice =
      readPositiveNumber(ev?.defensePrice) ??
      readPositiveNumber(ev?.targetDefensePrice) ??
      readPositiveNumber(pivotPrice);
    const atr14 = readNonNegativeNumber(ev?.atr14);

    return createEntryAnchorEnvelope({
      signalAnchorPriceLi: yuanToLi(triggerPrice),
      ...(defensePrice !== undefined
        ? { initialDefensePriceLi: yuanToLi(defensePrice) }
        : {}),
      ...(entryLow > 0 ? { entryLowLi: yuanToLi(entryLow) } : {}),
      ...(atr14 !== undefined ? { atr0Li: yuanToLi(atr14) } : {}),
      originPluginId,
    });
  }
}
