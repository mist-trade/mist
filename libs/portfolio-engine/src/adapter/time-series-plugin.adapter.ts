import { imputeSeries, type ProjectedStrategyBar } from '@app/market-data';
import {
  contextSeriesKey,
  type FactorContext,
  type FactorOpinion,
  type SignalIntent,
} from '@app/strategy';
import {
  createContextKey,
  type ReadonlyTickBlackboard,
} from '../blackboard/tick-blackboard';
import {
  assertValidSecurityCode,
  assertValidStrategyId,
  type EngineTickKind,
  type EntryAnchorEnvelope,
  type PanelSlice,
  type SecurityCode,
  type StrategyId,
  type TargetIntent,
  type TargetIntentMode,
  type TargetIntentSource,
  type TimeSeriesPluginAdapter,
} from '../contracts/types';
import { createEntryAnchorEnvelope } from '../envelope/entry-anchor-envelope';
import {
  BlackboardFrozenError,
  InvalidPluginAdapterInputError,
} from '../portfolio-engine.errors';

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

function isValidKeyId(key: string): boolean {
  return (
    typeof key === 'string' &&
    key.length > 0 &&
    key.trim() === key &&
    !CONTROL_CHAR_PATTERN.test(key)
  );
}

function assertValidDate(value: unknown, field: string): asserts value is Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new InvalidPluginAdapterInputError(`${field} must be a valid Date`);
  }
}

function defaultPeriodForTickKind(tickKind: EngineTickKind): number {
  switch (tickKind) {
    case 'BAR_CLOSE_5M':
      return 5;
    case 'BAR_CLOSE_30M':
      return 30;
    case 'MARKET_OPEN_0930':
    case 'EOD_SENTINEL_1430':
    case 'EOD_SENTINEL_1450':
    case 'MARKET_CLOSE_1500':
      return 1440;
  }
}

/**
 * 将 `ReadonlyTickBlackboard` 代理为只读 `Map<string, unknown>` 视图（供旧 `FactorContext.attributes` 消费）。
 *
 * - 读取优先级：当前 `securityCode` 作用域键 → 全局作用域键 → 单标的单 Bar 回退窗口 `series.<securityCode>.<period>`；
 * - 严格只读：任何 `set` / `delete` / `clear` 调用均 fail-closed 抛出 `BlackboardFrozenError`；
 * - 绝不暴露其他兄弟标的私有作用域键，绝不注入持仓或现金状态。
 */
class ReadonlyBlackboardAttributesMap extends Map<string, unknown> {
  private readonly blackboard: ReadonlyTickBlackboard;
  private readonly securityCode: SecurityCode;
  private readonly fallbackSeriesKey?: string;
  private readonly fallbackBar?: PanelSlice['barsBySecurity'] extends ReadonlyMap<
    SecurityCode,
    infer B
  >
    ? B
    : never;
  private cachedFallbackSeries?: readonly ProjectedStrategyBar[];

  constructor(
    blackboard: ReadonlyTickBlackboard,
    securityCode: SecurityCode,
    slice: PanelSlice,
  ) {
    super();
    this.blackboard = blackboard;
    this.securityCode = securityCode;

    const bar = slice.barsBySecurity.get(securityCode);
    if (bar !== undefined) {
      if (bar.securityCode !== securityCode) {
        throw new InvalidPluginAdapterInputError(
          `PanelSlice bar securityCode mismatch: expected ${securityCode}, got ${bar.securityCode}`,
        );
      }
      this.fallbackBar = bar;
      this.fallbackSeriesKey = contextSeriesKey(securityCode, bar.period);
    }
  }

  private getFallbackSeries(): readonly ProjectedStrategyBar[] | undefined {
    if (!this.fallbackBar) {
      return undefined;
    }
    if (!this.cachedFallbackSeries) {
      this.cachedFallbackSeries = Object.freeze(
        imputeSeries([this.fallbackBar]),
      );
    }
    return this.cachedFallbackSeries;
  }

  private hasBlackboardKey(keyId: string): boolean {
    if (!isValidKeyId(keyId)) {
      return false;
    }
    const ctxKey = createContextKey<unknown>(keyId);
    return (
      this.blackboard.has(ctxKey, this.securityCode) ||
      this.blackboard.has(ctxKey)
    );
  }

  private collectKeys(): string[] {
    const ordered: string[] = [];
    const seen = new Set<string>();
    const appendAll = (keys: readonly string[] | undefined): void => {
      if (!keys) {
        return;
      }
      for (const k of keys) {
        if (!seen.has(k)) {
          seen.add(k);
          ordered.push(k);
        }
      }
    };

    appendAll(this.blackboard.keys?.(this.securityCode));
    appendAll(this.blackboard.keys?.());
    if (
      this.fallbackSeriesKey !== undefined &&
      !seen.has(this.fallbackSeriesKey)
    ) {
      seen.add(this.fallbackSeriesKey);
      ordered.push(this.fallbackSeriesKey);
    }
    return ordered;
  }

  override get size(): number {
    return this.collectKeys().length;
  }

  override has(key: string): boolean {
    if (typeof key !== 'string') {
      return false;
    }
    if (this.hasBlackboardKey(key)) {
      return true;
    }
    return (
      this.fallbackSeriesKey !== undefined && key === this.fallbackSeriesKey
    );
  }

  override get(key: string): unknown {
    if (typeof key !== 'string' || !isValidKeyId(key)) {
      return undefined;
    }
    const ctxKey = createContextKey<unknown>(key);
    if (this.blackboard.has(ctxKey, this.securityCode)) {
      return this.blackboard.get(ctxKey, this.securityCode);
    }
    if (this.blackboard.has(ctxKey)) {
      return this.blackboard.get(ctxKey);
    }
    if (
      this.fallbackSeriesKey !== undefined &&
      key === this.fallbackSeriesKey
    ) {
      return this.getFallbackSeries();
    }
    return undefined;
  }

  override keys(): MapIterator<string> {
    return this.collectKeys().values();
  }

  override *values(): MapIterator<unknown> {
    for (const key of this.collectKeys()) {
      yield this.get(key);
    }
  }

  override *entries(): MapIterator<[string, unknown]> {
    for (const key of this.collectKeys()) {
      yield [key, this.get(key)];
    }
  }

  override [Symbol.iterator](): MapIterator<[string, unknown]> {
    return this.entries();
  }

  override forEach(
    callbackfn: (
      value: unknown,
      key: string,
      map: Map<string, unknown>,
    ) => void,
    thisArg?: unknown,
  ): void {
    for (const [key, value] of this.entries()) {
      callbackfn.call(thisArg, value, key, this);
    }
  }

  override set(key: string): this {
    throw new BlackboardFrozenError(
      `Cannot mutate readonly FactorContext.attributes key ${JSON.stringify(key)}`,
    );
  }

  override delete(key: string): boolean {
    throw new BlackboardFrozenError(
      `Cannot delete readonly FactorContext.attributes key ${JSON.stringify(key)}`,
    );
  }

  override clear(): void {
    throw new BlackboardFrozenError(
      'Cannot clear readonly FactorContext.attributes',
    );
  }
}

export interface TimeSeriesPluginAdapterOptions {
  /** 当 `PanelSlice.barsBySecurity` 缺失该标的 Bar 时的默认评估周期。 */
  readonly defaultPeriod?: number;
  /** 未在 `mapOpinionToTargetIntent` 显式传入时使用的默认时间（默认为 `new Date(0)`）。 */
  readonly defaultEffectiveTime?: Date;
  /** 未显式提供优先级分值时的默认值。 */
  readonly defaultPriorityScore?: number;
  /** `RISK_CUT` 默认优先级分值。 */
  readonly riskCutPriorityScore?: number;
  /** 当 `entryAnchors` 未携带 `originPluginId` 时的可选归因标识。 */
  readonly defaultOriginPluginId?: string;
}

export interface MapOpinionToTargetIntentOptions {
  readonly effectiveTime?: Date;
  readonly source?: TargetIntentSource;
  readonly mode?: TargetIntentMode;
  readonly targetWeight?: number;
  readonly priorityScore?: number;
  readonly stage?: string;
  readonly originPluginId?: string;
  readonly entryAnchors?: EntryAnchorEnvelope;
}

const DEFAULT_RISK_CUT_PRIORITY_SCORE = 1_000_000;

function extractEffectiveTimeFromEvidence(
  evidence: Readonly<Record<string, unknown>> | undefined,
): Date | undefined {
  if (!evidence) {
    return undefined;
  }
  const candidate = evidence.effectiveTime ?? evidence.timestamp;
  if (candidate instanceof Date && !Number.isNaN(candidate.getTime())) {
    return new Date(candidate.getTime());
  }
  if (typeof candidate === 'string') {
    const parsed = new Date(candidate);
    if (!Number.isNaN(parsed.getTime())) {
      return parsed;
    }
  }
  return undefined;
}

function extractEntryAnchors(
  opinion: FactorOpinion,
  explicitAnchors?: EntryAnchorEnvelope,
): EntryAnchorEnvelope | undefined {
  if (explicitAnchors !== undefined) {
    return createEntryAnchorEnvelope(explicitAnchors);
  }
  const candidate = opinion.evidence?.entryAnchors;
  if (candidate !== undefined) {
    return createEntryAnchorEnvelope(candidate as EntryAnchorEnvelope);
  }
  return undefined;
}

function resolvePositiveTargetWeight(
  opinion: FactorOpinion,
  explicitWeight: number | undefined,
): number {
  if (explicitWeight !== undefined) {
    if (
      typeof explicitWeight !== 'number' ||
      !Number.isFinite(explicitWeight) ||
      explicitWeight < 0 ||
      explicitWeight > 1
    ) {
      throw new InvalidPluginAdapterInputError(
        `targetWeight must be a finite ratio in [0, 1], got ${String(explicitWeight)}`,
      );
    }
    return explicitWeight;
  }
  const fromEvidenceTarget = opinion.evidence?.targetWeight;
  if (
    typeof fromEvidenceTarget === 'number' &&
    Number.isFinite(fromEvidenceTarget) &&
    fromEvidenceTarget > 0 &&
    fromEvidenceTarget <= 1
  ) {
    return fromEvidenceTarget;
  }
  const fromMultiplier = opinion.evidence?.weightMultiplier;
  if (
    typeof fromMultiplier === 'number' &&
    Number.isFinite(fromMultiplier) &&
    fromMultiplier > 0 &&
    fromMultiplier <= 1
  ) {
    return fromMultiplier;
  }
  return 1.0;
}

function extractPriorityScore(
  opinion: FactorOpinion,
  isRiskCut: boolean,
  explicitPriority: number | undefined,
  defaultPriority: number | undefined,
  riskCutPriority: number,
): number | undefined {
  if (explicitPriority !== undefined) {
    if (!Number.isFinite(explicitPriority)) {
      throw new InvalidPluginAdapterInputError(
        `priorityScore must be finite, got ${String(explicitPriority)}`,
      );
    }
    return explicitPriority;
  }
  const raw = opinion.evidence?.priorityScore;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw;
  }
  if (isRiskCut) {
    return riskCutPriority;
  }
  return defaultPriority;
}

/**
 * `[1]` 纯时序 Alpha 插件适配层默认实现：
 *
 * - 将 `PanelSlice` 按 `securityCode` 拆出单标的窗口并把 `slice.blackboard` 代理为只读 `FactorContext.attributes`；
 * - 严禁接收或注入 `StrategyPositionView` 与现金；
 * - 将旧 `FactorOpinion` (`BUY` / `SELL` / `NEUTRAL` / `RISK_CUT`) 确定性映射为 `TargetIntent` 并透传 `EntryAnchorEnvelope`。
 */
export class DefaultTimeSeriesPluginAdapter implements TimeSeriesPluginAdapter {
  private readonly defaultPeriod?: number;
  private readonly defaultEffectiveTime: Date;
  private readonly defaultPriorityScore?: number;
  private readonly riskCutPriorityScore: number;
  private readonly defaultOriginPluginId?: string;

  constructor(options: TimeSeriesPluginAdapterOptions = {}) {
    if (options.defaultPeriod !== undefined) {
      if (
        !Number.isSafeInteger(options.defaultPeriod) ||
        options.defaultPeriod <= 0
      ) {
        throw new InvalidPluginAdapterInputError(
          `defaultPeriod must be a positive integer, got ${String(options.defaultPeriod)}`,
        );
      }
      this.defaultPeriod = options.defaultPeriod;
    }

    if (options.defaultEffectiveTime !== undefined) {
      assertValidDate(options.defaultEffectiveTime, 'defaultEffectiveTime');
      this.defaultEffectiveTime = new Date(
        options.defaultEffectiveTime.getTime(),
      );
    } else {
      this.defaultEffectiveTime = new Date(0);
    }

    if (options.defaultPriorityScore !== undefined) {
      if (!Number.isFinite(options.defaultPriorityScore)) {
        throw new InvalidPluginAdapterInputError(
          `defaultPriorityScore must be finite, got ${String(options.defaultPriorityScore)}`,
        );
      }
      this.defaultPriorityScore = options.defaultPriorityScore;
    }

    if (options.riskCutPriorityScore !== undefined) {
      if (!Number.isFinite(options.riskCutPriorityScore)) {
        throw new InvalidPluginAdapterInputError(
          `riskCutPriorityScore must be finite, got ${String(options.riskCutPriorityScore)}`,
        );
      }
      this.riskCutPriorityScore = options.riskCutPriorityScore;
    } else {
      this.riskCutPriorityScore = DEFAULT_RISK_CUT_PRIORITY_SCORE;
    }

    if (options.defaultOriginPluginId !== undefined) {
      this.defaultOriginPluginId = options.defaultOriginPluginId;
    }
  }

  adaptSliceToFactorContext(
    slice: PanelSlice,
    securityCode: SecurityCode,
  ): FactorContext {
    if (!slice || typeof slice !== 'object') {
      throw new InvalidPluginAdapterInputError(
        'PanelSlice must be a non-null object',
      );
    }
    assertValidDate(slice.effectiveTime, 'slice.effectiveTime');
    assertValidSecurityCode(securityCode);
    if (!slice.blackboard || typeof slice.blackboard.get !== 'function') {
      throw new InvalidPluginAdapterInputError(
        'PanelSlice.blackboard must implement ReadonlyTickBlackboard',
      );
    }

    const bar = slice.barsBySecurity.get(securityCode);
    const period =
      bar?.period ??
      this.defaultPeriod ??
      defaultPeriodForTickKind(slice.tickKind);

    const attributes = new ReadonlyBlackboardAttributesMap(
      slice.blackboard,
      securityCode,
      slice,
    );

    return Object.freeze({
      securityCode,
      timestamp: new Date(slice.effectiveTime.getTime()),
      period,
      attributes,
    });
  }

  mapOpinionToTargetIntent(
    strategyId: StrategyId,
    securityCode: SecurityCode,
    opinion: FactorOpinion,
    signalIntent?: SignalIntent,
    options?: MapOpinionToTargetIntentOptions,
  ): TargetIntent {
    assertValidStrategyId(strategyId);
    assertValidSecurityCode(securityCode);

    if (!opinion || typeof opinion !== 'object') {
      throw new InvalidPluginAdapterInputError(
        'FactorOpinion must be a non-null object',
      );
    }
    if (
      opinion.action !== 'BUY' &&
      opinion.action !== 'SELL' &&
      opinion.action !== 'NEUTRAL'
    ) {
      throw new InvalidPluginAdapterInputError(
        `Unsupported FactorOpinion.action: ${String((opinion as { action?: unknown }).action)}`,
      );
    }

    const isRiskCut = signalIntent === 'RISK_CUT';
    if (!isRiskCut) {
      if (signalIntent === 'ENTRY' && opinion.action === 'SELL') {
        throw new InvalidPluginAdapterInputError(
          'Contradictory signalIntent=ENTRY with opinion.action=SELL',
        );
      }
      if (signalIntent === 'EXIT' && opinion.action === 'BUY') {
        throw new InvalidPluginAdapterInputError(
          'Contradictory signalIntent=EXIT with opinion.action=BUY',
        );
      }
    }

    const effectiveTime =
      options?.effectiveTime !== undefined
        ? (() => {
            assertValidDate(options.effectiveTime, 'options.effectiveTime');
            return new Date(options.effectiveTime.getTime());
          })()
        : (extractEffectiveTimeFromEvidence(opinion.evidence) ??
          new Date(this.defaultEffectiveTime.getTime()));

    const entryAnchors = extractEntryAnchors(opinion, options?.entryAnchors);
    const priorityScore = extractPriorityScore(
      opinion,
      isRiskCut,
      options?.priorityScore,
      this.defaultPriorityScore,
      this.riskCutPriorityScore,
    );
    const stage =
      options?.stage ??
      (typeof opinion.evidence?.stage === 'string'
        ? opinion.evidence.stage
        : undefined);

    let targetWeight: number | undefined;
    if (isRiskCut || opinion.action === 'SELL') {
      targetWeight = 0.0;
    } else if (opinion.action === 'BUY') {
      targetWeight = resolvePositiveTargetWeight(
        opinion,
        options?.targetWeight,
      );
    } else {
      targetWeight = undefined;
    }

    const source: TargetIntentSource =
      options?.source ?? (isRiskCut ? 'RISK_EXIT' : 'ALPHA');
    const mode: TargetIntentMode = options?.mode ?? 'EVENT';

    const originPluginId =
      options?.originPluginId ??
      entryAnchors?.originPluginId ??
      (typeof opinion.evidence?.originPluginId === 'string'
        ? opinion.evidence.originPluginId
        : this.defaultOriginPluginId);

    return Object.freeze({
      strategyId,
      securityCode,
      effectiveTime,
      source,
      mode,
      ...(targetWeight !== undefined ? { targetWeight } : {}),
      ...(priorityScore !== undefined ? { priorityScore } : {}),
      ...(stage !== undefined ? { stage } : {}),
      ...(opinion.reason !== undefined ? { reason: opinion.reason } : {}),
      ...(isRiskCut ? { urgentRiskCut: true } : {}),
      ...(originPluginId !== undefined ? { originPluginId } : {}),
      ...(entryAnchors !== undefined ? { entryAnchors } : {}),
    });
  }
}
