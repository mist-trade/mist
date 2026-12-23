import type {
  SecurityIdentityMap,
  StrategyBar,
  StrategyMarketSource,
  StrategyRealtimeSource,
} from '@app/market-data';
import {
  normalizeLotSizeBySecurity,
  seriesLookupKey,
  type BrokerSecurityMetadata,
  type ContextBlackboardEvaluator,
  type EngineTickKind,
  type PortfolioEngineOptions,
  type PositionExitPlugin,
  type RealtimeExternalContextTarget,
  type RealtimeMinuteBarEvent,
  type RegisteredStrategyConfig,
  type SecurityCode,
  type SecurityLotSizeMap,
  type StrategyId,
} from '@app/portfolio-engine';
import {
  normalizeLedgerEpoch,
  normalizePortfolioLotSizeBySecurity,
  normalizePortfolioSourcesBySecurity,
  parseLedgerEpochToMs,
  REALTIME_STRATEGY_PERIODS,
  type CompiledPortfolioAssemblySpec,
} from '@app/strategy';
import { normalizeSecurityCode } from '@app/utils';
import type {
  SignalRegistryDefinition,
  SignalRegistryExecutionPlan,
} from '../../signal-registry.types';
import type { RegisteredStrategyMetadata } from './portfolio-alert-mapper';
import type { PortfolioHydrationStreamSpec } from './realtime-portfolio-host.types';
import {
  CONFIG_KEY_T0_SECURITY_CODES,
  DAILY_PERIOD,
  DEFAULT_PORTFOLIO_WINDOW_BUDGET,
  DEFAULT_REALTIME_SOURCE,
  DEFERRED_SELL_KEY_SEP,
  FIVE_MIN_PERIOD,
  MINUTE_PERIOD,
  MS_PER_MINUTE,
  PORTFOLIO_STRATEGY_ID_PERIOD_SEP,
  PORTFOLIO_STRATEGY_ID_PREFIX,
  PORTFOLIO_STRATEGY_ID_VERSION_SEP,
  REALTIME_SOURCE_QMT,
  REALTIME_SOURCE_TDX,
  SHANGHAI_MIDNIGHT_OFFSET_SUFFIX,
  STRATEGY_BAR_TYPE_INCOMPLETE,
  THIRTY_MIN_PERIOD,
  TICK_KIND_BAR_CLOSE_30M,
  TICK_KIND_BAR_CLOSE_5M,
  TICK_KIND_MARKET_CLOSE_1500,
  ZERO_QUANTITY_TEXT,
} from './realtime-portfolio.constants';

const A_SHARE_QUALIFIED_CODE_PATTERN = /^\d{6}\.(?:SH|SZ|BJ)$/;
const SUPPORTED_PERIOD_SET: ReadonlySet<number> = new Set<number>(
  REALTIME_STRATEGY_PERIODS,
);
const LEDGER_CASH_POOL_SHARED = 'SHARED_POOL' as const;

export const buildPortfolioStrategyId = (
  definitionId: number,
  versionId: number,
  period: number,
): StrategyId =>
  `${PORTFOLIO_STRATEGY_ID_PREFIX}${definitionId}${PORTFOLIO_STRATEGY_ID_VERSION_SEP}${versionId}${PORTFOLIO_STRATEGY_ID_PERIOD_SEP}${period}`;

export const buildDeferredSellKey = (
  strategyId: StrategyId,
  securityCode: SecurityCode,
): string => `${strategyId}${DEFERRED_SELL_KEY_SEP}${securityCode}`;

export function collectDefinitionPlans(
  definition: SignalRegistryDefinition,
): readonly SignalRegistryExecutionPlan[] {
  return definition.plansByPeriod
    ? [definition.executionPlan, ...Object.values(definition.plansByPeriod)]
    : [definition.executionPlan];
}

export function resolveDefinitionSources(
  definition: SignalRegistryDefinition,
): {
  readonly sources: readonly StrategyMarketSource[];
  readonly realtimeSources: readonly StrategyRealtimeSource[];
} {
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

/** 解析并校验外部组合装配参数（统一复用 `@app/strategy` 编译期强校验，绝不静默丢弃非法项）。 */
export function resolvePortfolioAssemblyOptions(
  spec: CompiledPortfolioAssemblySpec,
): {
  readonly lotSizeBySecurity: Map<SecurityCode, number>;
  readonly sourcesBySecurity: ReadonlyMap<
    SecurityCode,
    readonly StrategyMarketSource[]
  >;
  readonly offenseSecurityCode: SecurityCode | undefined;
  readonly effectiveOptions: Readonly<Record<string, unknown>> | undefined;
} {
  const rawOptions = spec.options;
  const lotObj =
    spec.lotSizeBySecurity ??
    (rawOptions?.lotSizeBySecurity !== undefined
      ? normalizePortfolioLotSizeBySecurity(rawOptions.lotSizeBySecurity)
      : undefined);
  const sourcesObj =
    spec.sourcesBySecurity ??
    (rawOptions?.sourcesBySecurity !== undefined
      ? normalizePortfolioSourcesBySecurity(rawOptions.sourcesBySecurity)
      : undefined);
  if (
    rawOptions?.offenseSecurityCode !== undefined &&
    (typeof rawOptions.offenseSecurityCode !== 'string' ||
      rawOptions.offenseSecurityCode.trim().length === 0)
  ) {
    throw new Error(
      `External portfolio assembly '${spec.assemblyId}' has invalid options.offenseSecurityCode: ${JSON.stringify(rawOptions.offenseSecurityCode)}`,
    );
  }
  const offenseSecurityCode =
    typeof rawOptions?.offenseSecurityCode === 'string'
      ? rawOptions.offenseSecurityCode.trim()
      : undefined;
  return {
    lotSizeBySecurity: new Map<SecurityCode, number>(
      lotObj ? Object.entries(lotObj) : [],
    ),
    sourcesBySecurity: new Map<SecurityCode, readonly StrategyMarketSource[]>(
      sourcesObj ? Object.entries(sourcesObj) : [],
    ),
    offenseSecurityCode,
    effectiveOptions:
      offenseSecurityCode !== undefined && rawOptions !== undefined
        ? Object.freeze({ ...rawOptions, offenseSecurityCode })
        : rawOptions,
  };
}

/** 解析单标的权威数据源（Fail-Fast 明确契约：单源直接用；多源缺配直接启动期抛错）。 */
export function resolveAuthoritativeSecuritySources(
  securityCode: SecurityCode,
  defSources: readonly StrategyMarketSource[],
  configuredBySecurity: ReadonlyMap<
    SecurityCode,
    readonly StrategyMarketSource[]
  >,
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
  if (defSources.length > 1) {
    throw new Error(
      `Multi-source portfolio strategy (sources=[${defSources.join(', ')}]) requires explicit options.sourcesBySecurity entry for security '${securityCode}'`,
    );
  }
  return { allSources: defSources, pinnedRealtimeSources: null };
}

export function mergeValidatedLotSizeMaps(
  ...sources: ReadonlyArray<
    SecurityLotSizeMap | Readonly<Record<string, number>> | undefined
  >
): SecurityLotSizeMap {
  const merged = new Map<SecurityCode, number>();
  for (const src of sources) {
    if (!src) continue;
    for (const [code, lotSize] of normalizeLotSizeBySecurity(src))
      merged.set(code, lotSize);
  }
  return merged;
}

/** 启动期核验外部组合装配产物已完整承接 `offenseSecurityCode`（零类型强转）。 */
export function assertAssemblyIncludesOffenseSecurity(params: {
  readonly assemblyId: string;
  readonly offenseSecurityCode: SecurityCode;
  readonly strategies: readonly RegisteredStrategyConfig[];
  readonly exitPrewarmBindings: readonly {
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
  const scoped = contextEvaluators.filter((ev) =>
    Array.isArray(ev.securityCodes),
  );
  const check = (scope: string, ok: boolean, codes: readonly string[]) => {
    if (!ok) {
      throw new Error(
        `External portfolio assembly '${assemblyId}' offenseSecurityCode '${offenseSecurityCode}' mismatch: ${scope} [${codes.join(', ')}] does not contain '${offenseSecurityCode}' (check private plugin sync)`,
      );
    }
  };
  check(
    'engineOptions.strategies',
    strategies.some((c) => c.universeCodes?.includes(offenseSecurityCode)),
    strategies.flatMap((c) => c.universeCodes ?? []),
  );
  check(
    'exitPrewarmBindings',
    exitPrewarmBindings.length === 0 ||
      exitPrewarmBindings.some((b) =>
        b.universeCodes.includes(offenseSecurityCode),
      ),
    exitPrewarmBindings.flatMap((b) => b.universeCodes),
  );
  check(
    'contextEvaluators',
    scoped.length === 0 ||
      scoped.some((ev) => ev.securityCodes!.includes(offenseSecurityCode)),
    scoped.flatMap((ev) => ev.securityCodes!),
  );
}

/** 从活跃定义提取可选的切版对账起点 `ledgerEpoch`（兼容 `effectiveFrom` 别名）。 */
export function resolveActiveLedgerEpoch(
  definitions: readonly SignalRegistryDefinition[],
) {
  let latest: { raw: string; epochMs: number; isDateOnly: boolean } | null =
    null;
  for (const def of definitions) {
    const rawCandidate =
      def.executionPlan.ledgerEpoch ??
      def.executionPlan.portfolioAssembly?.ledgerEpoch ??
      def.executionPlan.portfolioAssembly?.options?.ledgerEpoch ??
      def.executionPlan.portfolioAssembly?.options?.effectiveFrom ??
      def.ruleSnapshot?.ledgerEpoch ??
      def.ruleSnapshot?.effectiveFrom;
    if (rawCandidate == null) continue;
    const raw = normalizeLedgerEpoch(rawCandidate);
    const parsed = parseLedgerEpochToMs(raw);
    if (!latest || parsed.epochMs > latest.epochMs) latest = { raw, ...parsed };
  }
  return latest;
}

export function createStreamMetaCollector() {
  const windowBudgetByStream = new Map<string, number>();
  const sourcesBySecurity = new Map<SecurityCode, Set<StrategyMarketSource>>();
  const realtimeSourcesBySecurity = new Map<
    SecurityCode,
    Set<StrategyRealtimeSource>
  >();
  const externalCodes = new Set<SecurityCode>();
  const externalTargets = new Map<string, RealtimeExternalContextTarget>();
  const recordBudget = (code: SecurityCode, period: number, budget: number) => {
    const key = seriesLookupKey(code, period);
    const norm = Math.max(DEFAULT_PORTFOLIO_WINDOW_BUDGET, Math.trunc(budget));
    if (norm > (windowBudgetByStream.get(key) ?? 0))
      windowBudgetByStream.set(key, norm);
  };
  const recordSecuritySources = (
    code: SecurityCode,
    sources: readonly StrategyMarketSource[],
  ) => {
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
    ) {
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
      if ((externalTargets.get(key)?.windowBudget ?? 0) < budget) {
        externalTargets.set(key, {
          securityCode: code,
          period,
          windowBudget: budget,
        });
      }
    },
    getExternalContextTargets: () => [...externalTargets.values()],
    resolveContextSecurityCodes: (tradable: ReadonlySet<SecurityCode>) =>
      [...externalCodes].filter((c) => !tradable.has(c)).sort(),
  };
}

export function resolveDefinitionUniverseCodes(
  definition: SignalRegistryDefinition,
  identityMap: SecurityIdentityMap,
  adapterIdentityMap?: SecurityIdentityMap,
): readonly SecurityCode[] {
  const seen = new Set<SecurityCode>();
  for (const securityId of definition.securityIds) {
    const code =
      identityMap.findCode(securityId) ??
      adapterIdentityMap?.findCode(securityId);
    if (code) seen.add(code);
  }
  if (seen.size === 0) {
    for (const rawCode of definition.targetUniverse) {
      const trimmed = rawCode.trim();
      if (trimmed) seen.add(trimmed);
    }
  }
  return Object.freeze([...seen].sort());
}

export function resolveExternalRequirementCode(
  identityMap: SecurityIdentityMap,
  securityId: number | undefined,
  securityCode: string,
): SecurityCode {
  return (
    (securityId !== undefined ? identityMap.findCode(securityId) : undefined) ??
    securityCode.trim()
  );
}

export function buildHydrationStreamSpecs(
  identityMap: SecurityIdentityMap,
  tradableCodes: readonly SecurityCode[],
  decisionPeriods: readonly number[],
  exitSurveillancePeriods: readonly number[],
  contextPeriods: readonly number[],
  externalContextTargets: readonly RealtimeExternalContextTarget[],
  collector: Pick<
    ReturnType<typeof createStreamMetaCollector>,
    'windowBudgetByStream' | 'sourcesBySecurity' | 'realtimeSourcesBySecurity'
  >,
): PortfolioHydrationStreamSpec[] {
  const { windowBudgetByStream, sourcesBySecurity, realtimeSourcesBySecurity } =
    collector;
  const specMap = new Map<string, PortfolioHydrationStreamSpec>();
  const freezeList = <S extends string>(s?: ReadonlySet<S>) =>
    Object.freeze(s?.size ? [...s] : ([DEFAULT_REALTIME_SOURCE] as S[]));
  const addStream = (
    securityCode: SecurityCode,
    period: number,
    explicitBudget?: number,
  ): void => {
    const securityId = identityMap.findId(securityCode);
    if (securityId === undefined) return;
    const key = seriesLookupKey(securityCode, period);
    const budget = Math.max(
      explicitBudget ?? DEFAULT_PORTFOLIO_WINDOW_BUDGET,
      windowBudgetByStream.get(key) ?? DEFAULT_PORTFOLIO_WINDOW_BUDGET,
    );
    const existing = specMap.get(key);
    if (existing && existing.windowBudget >= budget) return;
    specMap.set(
      key,
      Object.freeze({
        securityId,
        securityCode,
        period,
        windowBudget: budget,
        sources: freezeList(sourcesBySecurity.get(securityCode)),
        realtimeSources: freezeList(
          realtimeSourcesBySecurity.get(securityCode),
        ),
      }),
    );
  };
  const periods = new Set([
    ...decisionPeriods,
    ...exitSurveillancePeriods,
    ...contextPeriods,
  ]);
  for (const code of tradableCodes) {
    for (const period of periods) addStream(code, period);
  }
  for (const t of externalContextTargets)
    addStream(t.securityCode, t.period, t.windowBudget);
  return [...specMap.values()].sort(
    (a, b) =>
      a.securityCode.localeCompare(b.securityCode) || a.period - b.period,
  );
}

/** 构造外部组合装配运行时的策略封装、周期集合、权威数据源映射与预算收集器（纯无副作用）。 */
export function buildPortfolioAssemblySetup(
  ctx: {
    readonly assemblyId: string;
    readonly definition: SignalRegistryDefinition;
    readonly universeCodes: readonly SecurityCode[];
    readonly initialCashLi: bigint;
    readonly hostT0SecurityCodes: readonly SecurityCode[];
    readonly configuredSourcesBySecurity: ReadonlyMap<
      SecurityCode,
      readonly StrategyMarketSource[]
    >;
    readonly strategyMetaById: Map<StrategyId, RegisteredStrategyMetadata>;
    readonly authoritativeRealtimeSourcesBySecurity: Map<
      SecurityCode,
      ReadonlySet<StrategyRealtimeSource>
    >;
  },
  assembly: {
    readonly rawStrategies: readonly RegisteredStrategyConfig[];
    readonly rawEngineOptions: Partial<PortfolioEngineOptions>;
    readonly tradableWindowBudgets?: Readonly<Record<number, number>>;
    readonly externalContextTargets?: readonly RealtimeExternalContextTarget[];
    readonly assemblyT0SecurityCodes?: readonly SecurityCode[];
    readonly contextEvaluators: readonly ContextBlackboardEvaluator[];
    readonly wrapExitPlugin: (plugin: PositionExitPlugin) => PositionExitPlugin;
  },
) {
  const { definition, universeCodes } = ctx;
  const { sources: defSources, realtimeSources: defRealtimeSources } =
    resolveDefinitionSources(definition);
  const tradableCodesSet = new Set<SecurityCode>(universeCodes);
  const decisionPeriodSet = new Set<number>();
  const exitSurveillancePeriodSet = new Set<number>();
  const contextPeriodSet = new Set<number>();

  const wrappedStrategies = assembly.rawStrategies.map(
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
      ctx.strategyMetaById.set(cfg.strategyId, {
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
        ? { ...cfg, exitPlugins: cfg.exitPlugins.map(assembly.wrapExitPlugin) }
        : cfg;
    },
  );

  if (tradableCodesSet.size === 0) {
    throw new Error(
      `External portfolio assembly '${ctx.assemblyId}' has empty tradable security universe`,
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

  const expectedTradableCodesByPeriod: Record<number, readonly SecurityCode[]> =
    {};
  const sortedTradableCodes = Object.freeze([...tradableCodesSet].sort());
  for (const rawPeriod of Object.keys(assembly.tradableWindowBudgets ?? {})) {
    const p = Number(rawPeriod);
    if (!Number.isSafeInteger(p) || p <= 0 || !SUPPORTED_PERIOD_SET.has(p))
      continue;
    if (!decisionPeriodSet.has(p) && !exitSurveillancePeriodSet.has(p))
      contextPeriodSet.add(p);
    const budget = assembly.tradableWindowBudgets?.[p];
    if (
      p !== DAILY_PERIOD &&
      exitSurveillancePeriodSet.has(p) &&
      budget !== undefined &&
      Number.isFinite(budget) &&
      budget >= 1
    ) {
      expectedTradableCodesByPeriod[p] = sortedTradableCodes;
    }
  }

  const collector = createStreamMetaCollector();
  const allPeriods = new Set<number>([
    ...decisionPeriodSet,
    ...exitSurveillancePeriodSet,
    ...contextPeriodSet,
  ]);
  const pinSources = (code: SecurityCode): readonly StrategyMarketSource[] => {
    const auth = resolveAuthoritativeSecuritySources(
      code,
      defSources,
      ctx.configuredSourcesBySecurity,
    );
    if (auth.pinnedRealtimeSources !== null)
      ctx.authoritativeRealtimeSourcesBySecurity.set(
        code,
        auth.pinnedRealtimeSources,
      );
    return auth.allSources;
  };
  for (const code of tradableCodesSet) {
    collector.recordSecuritySources(code, pinSources(code));
    for (const period of allPeriods) {
      const explicit = assembly.tradableWindowBudgets?.[period];
      collector.recordBudget(
        code,
        period,
        explicit !== undefined && Number.isFinite(explicit) && explicit >= 1
          ? explicit
          : decisionPeriodSet.has(period)
            ? definition.executionPlan.requiredBarCount
            : DEFAULT_PORTFOLIO_WINDOW_BUDGET,
      );
    }
  }
  for (const t of assembly.externalContextTargets ?? []) {
    const code =
      typeof t?.securityCode === 'string' ? t.securityCode.trim() : '';
    if (code && Number.isSafeInteger(t.period) && t.period > 0) {
      collector.recordExternalTarget(
        code,
        t.period,
        t.windowBudget ?? DEFAULT_PORTFOLIO_WINDOW_BUDGET,
        pinSources(code),
      );
    }
  }

  return {
    strategies: wrappedStrategies,
    engineOptions: {
      ...assembly.rawEngineOptions,
      ...(!assembly.rawEngineOptions.ledger &&
      !assembly.rawEngineOptions.ledgerOptions
        ? {
            ledgerOptions: {
              cashPoolMode: LEDGER_CASH_POOL_SHARED,
              initialCashLi: ctx.initialCashLi,
              strategyIds: wrappedStrategies.map((c) => c.strategyId),
            },
          }
        : {}),
      contextEvaluators: assembly.contextEvaluators,
    } satisfies Partial<PortfolioEngineOptions>,
    t0SecurityCodes: [
      ...new Set([
        ...ctx.hostT0SecurityCodes,
        ...(assembly.assemblyT0SecurityCodes ?? [])
          .map((c) => c.trim())
          .filter(Boolean),
      ]),
    ],
    tradableCodesSet,
    decisionPeriodSet,
    exitSurveillancePeriodSet,
    contextPeriodSet,
    expectedTradableCodesByPeriod:
      Object.keys(expectedTradableCodesByPeriod).length > 0
        ? Object.freeze(expectedTradableCodesByPeriod)
        : undefined,
    collector,
  };
}

export function extractMaxIntradayEffectiveMs(
  events: Iterable<RealtimeMinuteBarEvent> | undefined,
): number | null {
  if (!events) return null;
  let maxMs: number | null = null;
  for (const ev of events) {
    if (maxMs === null || ev.effectiveMs > maxMs) maxMs = ev.effectiveMs;
  }
  return maxMs;
}

export function stripSecurityIdFromBar(
  bar: StrategyBar,
  securityCode: SecurityCode,
): StrategyBar {
  const clean = { ...bar, securityCode } as StrategyBar & {
    securityId?: unknown;
  };
  delete clean.securityId;
  return Object.freeze(clean);
}

export function createDiscardedMinuteBar(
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

const TICK_PERIOD_TABLE: Readonly<Record<string, number>> = {
  [TICK_KIND_MARKET_CLOSE_1500]: DAILY_PERIOD,
  [TICK_KIND_BAR_CLOSE_5M]: FIVE_MIN_PERIOD,
  [TICK_KIND_BAR_CLOSE_30M]: THIRTY_MIN_PERIOD,
};

export function mapPeriodToPortfolioTickKind(period: number): EngineTickKind {
  return period === DAILY_PERIOD
    ? TICK_KIND_MARKET_CLOSE_1500
    : period === FIVE_MIN_PERIOD
      ? TICK_KIND_BAR_CLOSE_5M
      : TICK_KIND_BAR_CLOSE_30M;
}

export const mapPortfolioTickKindToPeriod = (
  tickKind: EngineTickKind,
): number | null => TICK_PERIOD_TABLE[tickKind] ?? null;

export function resolveStepPeriod(
  tickKind: EngineTickKind,
  fallbackPeriod: number,
): number {
  if (
    tickKind === TICK_KIND_BAR_CLOSE_30M &&
    fallbackPeriod === MINUTE_PERIOD
  ) {
    return MINUTE_PERIOD;
  }
  return TICK_PERIOD_TABLE[tickKind] ?? fallbackPeriod;
}

export function collectIdentityLookupTargets(
  definitions: readonly SignalRegistryDefinition[],
  extraCodes: readonly SecurityCode[],
  identityMap: SecurityIdentityMap,
): { readonly idList: number[]; readonly codeList: string[] } {
  const allIds = new Set<number>();
  const allCodes = new Set<string>();
  for (const def of definitions) {
    def.securityIds.forEach((id) => allIds.add(id));
    def.targetUniverse.forEach((c) => allCodes.add(normalizeSecurityCode(c)));
    for (const plan of collectDefinitionPlans(def)) {
      for (const req of plan.externalContextRequirements ?? []) {
        if (req.securityId !== undefined) allIds.add(req.securityId);
        if (req.securityCode)
          allCodes.add(normalizeSecurityCode(req.securityCode));
      }
    }
  }
  for (const raw of extraCodes) {
    const code = raw?.trim();
    if (code && identityMap.findId(code) === undefined) {
      allCodes.add(code);
      allCodes.add(normalizeSecurityCode(code));
    }
  }
  return { idList: [...allIds], codeList: [...allCodes] };
}

export function syncIdentityMapFromDefinitions(
  definitions: readonly SignalRegistryDefinition[],
  extraCodes: readonly SecurityCode[],
  identityMap: SecurityIdentityMap,
  adapterIdentityMap: SecurityIdentityMap | undefined,
  metadata: Record<SecurityCode, BrokerSecurityMetadata>,
): void {
  const resolveId = (code: string): number | undefined =>
    identityMap.findId(code) ?? adapterIdentityMap?.findId(code);
  for (const def of definitions) {
    const idList = [...def.securityIds];
    def.targetUniverse.forEach((rawCode, i) => {
      const id =
        resolveId(rawCode) ??
        (def.targetUniverse.length === idList.length ? idList[i] : undefined);
      if (id === undefined) return;
      identityMap.register(id, rawCode);
      const resolved = identityMap.requireCode(id);
      if (metadata[rawCode] === undefined) {
        const norm = metadata[normalizeSecurityCode(rawCode)];
        if (norm !== undefined) metadata[resolved] = norm;
      }
    });
    for (const plan of collectDefinitionPlans(def)) {
      for (const req of plan.externalContextRequirements ?? []) {
        const reqId = req.securityId ?? resolveId(req.securityCode);
        if (reqId !== undefined && req.securityCode) {
          identityMap.register(reqId, req.securityCode);
        }
      }
    }
  }
  for (const raw of extraCodes) {
    const code = raw?.trim();
    if (!code) continue;
    const id = resolveId(code) ?? resolveId(normalizeSecurityCode(code));
    if (id !== undefined) {
      identityMap.register(id, code);
      adapterIdentityMap?.register(id, code);
    }
  }
}

export function resolveCanonicalSignalTime(
  period: number,
  effectiveTime: Date,
  tradingDay: string,
): Date {
  if (period === DAILY_PERIOD)
    return new Date(`${tradingDay}${SHANGHAI_MIDNIGHT_OFFSET_SUFFIX}`);
  if (period === MINUTE_PERIOD)
    return new Date(effectiveTime.getTime() - MS_PER_MINUTE);
  return new Date(effectiveTime.getTime());
}

const parseNumericOption = (
  raw: number | string | undefined,
  fallback: number,
  valid: (n: number) => boolean,
): number => {
  if (raw === undefined || raw === '') return fallback;
  const num = typeof raw === 'number' ? raw : Number(raw);
  return valid(num) ? num : fallback;
};

export const parsePositiveNumber = (
  raw: number | string | undefined,
  fallback: number,
): number =>
  parseNumericOption(raw, fallback, (n) => Number.isFinite(n) && n > 0);

export const parseNonNegativeInteger = (
  raw: number | string | undefined,
  fallback: number,
): number =>
  parseNumericOption(raw, fallback, (n) => Number.isSafeInteger(n) && n >= 0);

export const CONFIG_KEY_DECOUPLE_5M_TO_EXIT_TICKS_ONLY =
  'REALTIME_PORTFOLIO_DECOUPLE_5M_TO_EXIT_TICKS_ONLY';

/**
 * 5m 标的池解耦开关：
 * - 默认 `'false'`：100% 保持现行全池 `expectedTradableCodesByPeriod[5]` 不变；
 * - 显式 `'true'`：仅保留策略订阅了 `BAR_CLOSE_5M` `exitTicks` 的标的（如 `000001.SH`）。
 */
export function apply5mExitTickDecoupling(
  expectedByPeriod: Readonly<Record<number, readonly SecurityCode[]>>,
  strategies: readonly RegisteredStrategyConfig[],
  enabledRaw: unknown,
): Readonly<Record<number, readonly SecurityCode[]>> {
  const enabled =
    enabledRaw === true ||
    String(enabledRaw ?? 'false')
      .trim()
      .toLowerCase() === 'true';
  if (!enabled) {
    return expectedByPeriod;
  }
  const exitCodes = new Set<SecurityCode>();
  for (const cfg of strategies) {
    if (cfg.schedule.exitTicks.includes(TICK_KIND_BAR_CLOSE_5M)) {
      for (const code of cfg.universeCodes ?? []) {
        exitCodes.add(code);
      }
    }
  }
  const next: Record<number, readonly SecurityCode[]> = { ...expectedByPeriod };
  if (exitCodes.size > 0) {
    next[FIVE_MIN_PERIOD] = Object.freeze([...exitCodes].sort());
  }
  return Object.freeze(next);
}

export function parseT0SecurityCodes(raw: unknown): readonly SecurityCode[] {
  if (raw === undefined || raw === null || raw === '') return Object.freeze([]);
  if (typeof raw !== 'string') {
    throw new Error(
      `Invalid ${CONFIG_KEY_T0_SECURITY_CODES}: expected comma-separated string`,
    );
  }
  const seen = new Set<SecurityCode>();
  for (const token of raw.split(',')) {
    const normalized = token.trim().toUpperCase();
    if (!normalized) continue;
    if (!A_SHARE_QUALIFIED_CODE_PATTERN.test(normalized)) {
      throw new Error(
        `Invalid ${CONFIG_KEY_T0_SECURITY_CODES} entry '${token.trim()}': expected XXXXXX.SH, XXXXXX.SZ, or XXXXXX.BJ`,
      );
    }
    seen.add(normalized);
  }
  return Object.freeze([...seen]);
}
