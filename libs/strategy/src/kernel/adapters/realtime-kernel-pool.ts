import type {
  StrategyBar,
  StrategyRealtimeMarketDataPort,
  StrategyRealtimeSource,
} from '@app/market-data';
import { availabilityKey } from '../availability';
import { formatShanghaiDateString } from '@app/timezone';
import type { FactorPluginRegistry } from '../../factor/factor-plugin-registry';
import { ExternalFactorPluginLoader } from '../../factor/external-plugin-loader';
import type { DecisionFlowNode } from '../../decision-flow/decision-flow.types';
import type { ExternalContextRequirement, KernelSignal } from '../kernel.types';
import { StrategyEvaluationKernel } from '../strategy-evaluation-kernel';
import { HistoricalBarSource } from '../historical-bar-source';
import { validateBarSeriesWithPolars } from '@app/indicators';

const REALTIME_VIRTUAL_EXIT_MODE = 'assumed_close';
const DEFAULT_SURVEILLANCE_HYDRATION_BARS = 48;

export type RealtimeLastOutcome =
  | 'evaluated_matched'
  | 'evaluated_not_matched'
  | 'unavailable'
  | null;

export type RealtimeStrategyExecutionPlan = {
  readonly definitionId: number;
  readonly versionId: number;
  readonly source: StrategyRealtimeSource;
  /** 求值周期：该 plan 只在此周期的 bar 收盘时求值 */
  readonly period: number;
  readonly ruleSnapshot: Readonly<Record<string, unknown>>;
  /** 统一求值计划：编译边界已把全部来源 kind 透明编译为决策流树 */
  readonly kind: 'decision_flow';
  readonly flow: DecisionFlowNode;
  readonly signalKind?: 'entry' | 'exit';
  readonly requiredBarCount: number;
  /** context 周期 → 最少保留根数（编译产物） */
  readonly contextRequirements: Readonly<Record<number, number>>;
  /** 跨标的上下文依赖（编译产物；内核为其维护独立外部窗口） */
  readonly externalContextRequirements?: readonly ExternalContextRequirement[];
  /** 轻量监控周期集合（如 [5]，直通虚拟出场策略而不触发主决策流） */
  readonly surveillancePeriods?: readonly number[];
};

export type RealtimeWindowGroupIdentity = {
  readonly securityId: number;
  readonly source: StrategyRealtimeSource;
};

export type PreMarketWarmupFailureReason =
  | 'insufficient_bars'
  | 'timestamp_reversed'
  | 'invalid_price'
  | 'price_boundary_violation'
  | 'contains_null_or_nan'
  | 'query_failed';

export interface PreMarketWarmupTarget {
  readonly securityId: number;
  readonly securityCode?: string;
  readonly source: StrategyRealtimeSource;
  readonly plans: readonly RealtimeStrategyExecutionPlan[];
}

export interface PreMarketWarmupReport {
  readonly total: number;
  readonly succeeded: number;
  readonly skipped: number;
  readonly failed: number;
  readonly failedTargets: readonly {
    readonly securityId: number;
    readonly source: StrategyRealtimeSource;
    readonly reason: PreMarketWarmupFailureReason;
    readonly message: string;
  }[];
}

interface KernelGroup {
  readonly kernel: StrategyEvaluationKernel;
  readonly planSignature: string;
  readonly source: StrategyRealtimeSource;
  /** 本组计划声明的外部标的（跨组扇出路由用） */
  readonly externalById: ReadonlySet<number>;
  readonly externalByCode: ReadonlySet<string>;
  readonly externalDemand: ReadonlyMap<string, ExternalContextRequirement>;
}

/**
 * 实时链路的组级内核实例池：每 `(securityId, source)` 组一个统一内核，
 * 组内全部声明周期（求值周期 ∪ context 周期，含 1440 日线）各持一个滑窗。
 *
 * R2 数据接缝：hydration 的历史段（触发日之前）走 canonical 拼接源
 * （与回测同源），当日段只来自触发源（Redis 封存 1m + 派生），一天内不换源。
 * 组首根 Bar 触发懒加载 hydration；`warmup` 支持盘前主动预构建（09:20 屏障），
 * 预构建组在首根封存 Bar 到达时零历史 I/O。
 */
export class RealtimeKernelPool {
  private readonly groups = new Map<string, KernelGroup>();
  private readonly warmedTradingDays = new Map<string, string>();
  private lastOutcome: RealtimeLastOutcome = null;

  constructor(
    private readonly marketData: StrategyRealtimeMarketDataPort,
    private readonly registry?: FactorPluginRegistry,
  ) {}

  /** 声明依赖该标的（securityId 或 securityCode）的同源组所需派生周期 */
  externalPeriodsFor(
    securityId: number,
    source: StrategyRealtimeSource,
  ): readonly number[] {
    const periods = new Set<number>();
    for (const group of this.groups.values()) {
      if (group.source !== source) continue;
      for (const req of group.externalDemand.values()) {
        const matches =
          req.securityId === securityId ||
          req.securityCode === String(securityId);
        if (matches) periods.add(req.period);
      }
    }
    return [...periods];
  }

  async push(
    bar: StrategyBar,
    plans: readonly RealtimeStrategyExecutionPlan[],
  ): Promise<readonly KernelSignal[]> {
    // 跨组扇出先行：与本 bar 自身的计划无关（依赖的是其它组的声明）。
    // 空计划的 bar 也要扇出——这正是外部标的（自身无策略）进入内核的唯一通路。
    for (const otherGroup of this.groups.values()) {
      if (otherGroup.source !== bar.source) continue;
      const matches =
        (bar.securityId !== undefined &&
          otherGroup.externalById.has(bar.securityId)) ||
        (bar.securityCode !== undefined &&
          otherGroup.externalByCode.has(bar.securityCode));
      if (!matches) continue;
      await otherGroup.kernel.push(bar);
    }
    if (plans.length === 0) return [];

    const key = groupKey(bar.securityId ?? bar.securityCode, bar.source);
    const planSignature = planSignatureOf(plans);
    let group = this.groups.get(key);
    if (!group || planSignature !== group.planSignature) {
      group = await this.buildGroup(bar, plans, planSignature);
      this.groups.set(key, group);
    }

    const signals = await group.kernel.push(bar);
    this.lastOutcome =
      signals.length > 0 ? 'evaluated_matched' : 'evaluated_not_matched';
    return signals;
  }

  retainGroups(groups: readonly RealtimeWindowGroupIdentity[]): void {
    const retained = new Set(
      groups.map((group) => groupKey(group.securityId, group.source)),
    );
    for (const key of [...this.groups.keys()]) {
      if (!retained.has(key)) {
        this.groups.delete(key);
        this.warmedTradingDays.delete(key);
      }
    }
  }

  reset(): void {
    this.groups.clear();
    this.warmedTradingDays.clear();
    this.lastOutcome = null;
  }

  /**
   * 盘前主动预热：为每个目标预构建组内核（全部声明周期）。
   * - 幂等：planSignature 一致且已预热的组直接跳过（skipped）；
   * - publicFrom = anchorAt（历史段全部落预热相，首根真实公开 Bar 触发公开相）；
   * - 单目标失败隔离，绝不抛出。
   */
  async warmup(
    targets: readonly PreMarketWarmupTarget[],
    anchorAt: Date,
  ): Promise<Readonly<PreMarketWarmupReport>> {
    const failedTargets: {
      securityId: number;
      source: StrategyRealtimeSource;
      reason: PreMarketWarmupFailureReason;
      message: string;
    }[] = [];
    let succeeded = 0;
    let skipped = 0;

    for (const target of targets) {
      const key = groupKey(target.securityId, target.source);
      const planSignature = planSignatureOf(target.plans);
      const existing = this.groups.get(key);
      if (existing && existing.planSignature === planSignature) {
        skipped += 1;
        continue;
      }
      try {
        const group = await this.buildGroup(
          syntheticAnchorBar(target, anchorAt),
          target.plans,
          planSignature,
          {
            validateIntegrity: true,
            hasSyntheticSecurityCode: !target.securityCode,
          },
        );
        this.groups.set(key, group);
        this.warmedTradingDays.set(key, tradingDayOf(anchorAt));
        succeeded += 1;
      } catch (error) {
        const reason = classifyWarmupFailure(error);
        failedTargets.push({
          securityId: target.securityId,
          source: target.source,
          reason,
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return Object.freeze({
      total: targets.length,
      succeeded,
      skipped,
      failed: failedTargets.length,
      failedTargets: Object.freeze(failedTargets),
    });
  }

  /** 交易日翻转守卫查询：是否存在为该交易日预热的组（有则不得清空评估态）。 */
  hasGroupsWarmedFor(tradingDay: string): boolean {
    for (const warmedDay of this.warmedTradingDays.values()) {
      if (warmedDay === tradingDay) return true;
    }
    return false;
  }

  diagnostics(): Readonly<{
    groupCount: number;
    rawBarCount: number;
    derivedBarCount: number;
    lastOutcome: RealtimeLastOutcome;
  }> {
    let rawBarCount = 0;
    let derivedBarCount = 0;
    for (const group of this.groups.values()) {
      for (const period of group.kernel.periods) {
        for (const bar of group.kernel.readWindow(period)) {
          if (bar.rawBar.period === 1) rawBarCount += 1;
          else derivedBarCount += 1;
        }
      }
    }
    return Object.freeze({
      groupCount: this.groups.size,
      rawBarCount,
      derivedBarCount,
      lastOutcome: this.lastOutcome,
    });
  }

  private async buildGroup(
    bar: StrategyBar,
    plans: readonly RealtimeStrategyExecutionPlan[],
    planSignature: string,
    options?: {
      readonly validateIntegrity?: boolean;
      readonly hasSyntheticSecurityCode?: boolean;
    },
  ): Promise<KernelGroup> {
    if (plans.length === 0) {
      throw new TypeError('kernel group requires at least one plan');
    }
    // 声明周期集合 = ∪ plans 的求值周期 ∪ contextRequirements keys
    const periods = new Set<number>();
    const surveillanceSet = new Set<number>();
    for (const plan of plans) {
      assertCapacity(plan.requiredBarCount);
      periods.add(plan.period);
      for (const [rawPeriod, rawBars] of Object.entries(
        plan.contextRequirements ?? {},
      )) {
        const period = Number(rawPeriod);
        assertCapacity(period);
        assertCapacity(rawBars);
        periods.add(period);
      }
      for (const rawSurv of plan.surveillancePeriods ?? []) {
        assertCapacity(rawSurv);
        surveillanceSet.add(rawSurv);
      }
    }
    for (const period of periods) {
      surveillanceSet.delete(period);
    }

    // 跨标的依赖：收集计划声明（同 code|period 取 minBars 最大值）
    const externalById = new Set<number>();
    const externalByCode = new Set<string>();
    const externalDemand = new Map<string, ExternalContextRequirement>();
    for (const plan of plans) {
      for (const req of plan.externalContextRequirements ?? []) {
        if (typeof req.securityId === 'number')
          externalById.add(req.securityId);
        if (req.securityCode) externalByCode.add(req.securityCode);
        const key = `${req.securityCode}|${req.period}`;
        const existing = externalDemand.get(key);
        if (!existing || req.minBars > existing.minBars)
          externalDemand.set(key, req);
      }
    }

    // 逐周期 hydration：历史（触发日之前）canonical + 当日触发源
    const hydratedByPeriod = new Map<number, StrategyBar[]>();
    let securityCode: string | undefined = options?.hasSyntheticSecurityCode
      ? undefined
      : bar.securityCode;
    for (const period of [...periods].sort((left, right) => left - right)) {
      let budget = 0;
      for (const plan of plans) {
        if (plan.period === period) {
          budget = Math.max(budget, plan.requiredBarCount);
        }
        const contextDemand = plan.contextRequirements?.[period];
        if (typeof contextDemand === 'number') {
          budget = Math.max(budget, contextDemand);
        }
      }
      const hydrated = await this.marketData.loadRealtimeWindow({
        securityId: bar.securityId ?? 0,
        source: requireRealtimeSource(bar.source),
        ...(securityCode ? { securityCode } : {}),
        period,
        anchorAt: bar.timestamp,
        anchorAvailabilityMs: availabilityKey(bar).getTime(),
        requiredBars: Math.max(1, budget),
      });
      // 防御：响应必须只含请求周期的 bar（混周期响应会污染窗口/触发未声明周期异常）
      const ordered = dedupeHydration(
        hydrated.bars.filter((candidate) => candidate.period === period),
        bar,
      );
      if (options?.validateIntegrity) {
        const validation = validateBarSeriesWithPolars(
          ordered,
          Math.max(1, budget),
        );
        if (!validation.ok) {
          throw new WarmupDataIntegrityError(validation.reason);
        }
      }
      hydratedByPeriod.set(period, [...ordered]);
      if (!securityCode) {
        const foundCode = hydrated.bars.find(
          (b) => b.securityCode,
        )?.securityCode;
        if (foundCode) securityCode = foundCode;
      }
    }

    // 轻量监控周期预热：best-effort 补全近期 K 线，避免缺乏次级历史时阻断盘前主链路
    const groupSurveillancePeriods = [...surveillanceSet].sort(
      (left, right) => left - right,
    );
    for (const survPeriod of groupSurveillancePeriods) {
      try {
        const hydrated = await this.marketData.loadRealtimeWindow({
          securityId: bar.securityId ?? 0,
          source: requireRealtimeSource(bar.source),
          ...(securityCode ? { securityCode } : {}),
          period: survPeriod,
          anchorAt: bar.timestamp,
          anchorAvailabilityMs: availabilityKey(bar).getTime(),
          requiredBars: DEFAULT_SURVEILLANCE_HYDRATION_BARS,
        });
        const ordered = dedupeHydration(
          (hydrated?.bars ?? []).filter(
            (candidate) => candidate.period === survPeriod,
          ),
          bar,
        );
        if (ordered.length > 0) {
          hydratedByPeriod.set(survPeriod, [...ordered]);
        }
      } catch {
        // 监控周期缺少前置历史时不阻断主/context 周期预热
      }
    }

    // 外部标的预热：声明的跨标的历史先推入（外部 bar 只落窗不求值，同日宏观在前）
    const externalPreBars: StrategyBar[] = [];
    for (const req of externalDemand.values()) {
      if (typeof req.securityId !== 'number') continue;
      const hydrated = await this.marketData.loadRealtimeWindow({
        securityId: req.securityId,
        source: requireRealtimeSource(bar.source),
        securityCode: req.securityCode,
        period: req.period,
        anchorAt: bar.timestamp,
        anchorAvailabilityMs: availabilityKey(bar).getTime(),
        requiredBars: Math.max(1, req.minBars),
      });
      externalPreBars.push(
        ...dedupeHydration(
          hydrated.bars.filter((candidate) => candidate.period === req.period),
          bar,
        ),
      );
    }

    const kernel = new StrategyEvaluationKernel({
      securityCode: securityCode ?? bar.securityCode,
      publicFrom: bar.timestamp,
      registry: this.registry,
      virtualExitPolicy:
        ExternalFactorPluginLoader.createVirtualExitPolicy({
          executionMode: REALTIME_VIRTUAL_EXIT_MODE,
          enforceT1: true,
          ...(groupSurveillancePeriods.length > 0
            ? { surveillancePeriods: groupSurveillancePeriods }
            : {}),
        }) ?? undefined,
      plans: plans.map((plan) => ({
        definitionId: plan.definitionId,
        versionId: plan.versionId,
        flow: plan.flow,
        signalKind: plan.signalKind,
        ruleSnapshot: plan.ruleSnapshot,
        period: plan.period,
        requiredBarCount: plan.requiredBarCount,
        contextRequirements: plan.contextRequirements ?? {},
        externalContextRequirements: plan.externalContextRequirements ?? [],
        surveillancePeriods: (plan.surveillancePeriods ?? []).filter(
          (p) => p < plan.period,
        ),
      })),
    });
    const group: KernelGroup = {
      kernel,
      planSignature,
      source: requireRealtimeSource(bar.source),
      externalById,
      externalByCode,
      externalDemand,
    };
    // 预热段跨周期按可用时刻归并推进（预热相不评估，周期间顺序不影响内容）
    for (const externalBar of externalPreBars) {
      await kernel.push(externalBar);
    }
    for (const bar of HistoricalBarSource.mergeByAvailability(
      hydratedByPeriod,
    )) {
      await kernel.push(bar);
    }
    return group;
  }
}

/** 盘前预热的合成锚 Bar：仅作为 publicFrom 与 hydration anchor，永不进入窗口。 */
function syntheticAnchorBar(
  target: PreMarketWarmupTarget,
  anchorAt: Date,
): StrategyBar {
  return Object.freeze({
    securityId: target.securityId,
    securityCode: target.securityCode ?? String(target.securityId),
    source: target.source,
    period: 1,
    timestamp: anchorAt,
    open: 0,
    high: 0,
    low: 0,
    close: 0,
    volume: null,
    amount: null,
    type: 'complete' as const,
  });
}

function tradingDayOf(timestamp: Date): string {
  return formatShanghaiDateString(timestamp);
}

function classifyWarmupFailure(error: unknown): PreMarketWarmupFailureReason {
  if (error instanceof WarmupDataIntegrityError) return error.reason;
  const message = error instanceof Error ? error.message : String(error);
  if (message.includes('insufficient')) return 'insufficient_bars';
  if (message.includes('timestamp')) return 'timestamp_reversed';
  if (message.includes('price boundary')) return 'price_boundary_violation';
  if (message.includes('null') || message.includes('NaN')) {
    return 'contains_null_or_nan';
  }
  if (message.includes('invalid price')) return 'invalid_price';
  return 'query_failed';
}

function dedupeHydration(
  bars: readonly StrategyBar[],
  anchor: StrategyBar,
): readonly StrategyBar[] {
  const anchorAvailability = availabilityKey(anchor).getTime();
  const byPeriod = new Map<number, StrategyBar[]>();
  for (const bar of bars) {
    if (availabilityKey(bar).getTime() >= anchorAvailability) continue;
    const list = byPeriod.get(bar.period);
    if (list) list.push(bar);
    else byPeriod.set(bar.period, [bar]);
  }
  const result: StrategyBar[] = [];
  for (const [, list] of byPeriod) {
    list.sort(
      (left, right) => left.timestamp.getTime() - right.timestamp.getTime(),
    );
    for (let index = 1; index < list.length; index += 1) {
      const previous = list[index - 1];
      const current = list[index];
      if (previous.timestamp.getTime() === current.timestamp.getTime()) {
        if (sameBar(previous, current)) {
          list.splice(index, 1);
          index -= 1;
          continue;
        }
        throw new Error(
          'hydration contains conflicting StrategyBar identities',
        );
      }
    }
    result.push(...list);
  }
  return result;
}

export class WarmupDataIntegrityError extends Error {
  constructor(readonly reason: PreMarketWarmupFailureReason) {
    super(`pre-market warmup data integrity failure: ${reason}`);
    this.name = 'WarmupDataIntegrityError';
  }
}

function sameBar(left: StrategyBar, right: StrategyBar): boolean {
  return (
    left.securityCode === right.securityCode &&
    left.securityId === right.securityId &&
    left.source === right.source &&
    left.period === right.period &&
    left.timestamp.getTime() === right.timestamp.getTime() &&
    left.open === right.open &&
    left.high === right.high &&
    left.low === right.low &&
    left.close === right.close &&
    left.volume === right.volume &&
    left.amount === right.amount &&
    left.type === right.type
  );
}

function requireRealtimeSource(
  source: StrategyBar['source'],
): StrategyRealtimeSource {
  if (source !== 'tdx' && source !== 'qmt') {
    throw new TypeError('realtime window source must be tdx or qmt');
  }
  return source;
}

function assertCapacity(capacity: number): void {
  if (!Number.isSafeInteger(capacity) || capacity <= 0) {
    throw new TypeError(
      'strategy window capacity must be a positive safe integer',
    );
  }
}

function groupKey(identity: number | string, source: string): string {
  return `${identity}\u0000${source}`;
}

function planSignatureOf(
  plans: readonly RealtimeStrategyExecutionPlan[],
): string {
  return plans
    .map((plan) => {
      const ext = plan.externalContextRequirements?.length
        ? `:x${plan.externalContextRequirements
            .map((req) => `${req.securityCode}@${req.period}x${req.minBars}`)
            .join('+')}`
        : '';
      const surv = plan.surveillancePeriods?.length
        ? `:s${[...plan.surveillancePeriods].sort((a, b) => a - b).join('+')}`
        : '';
      return `${plan.definitionId}:${plan.versionId}:${plan.period}${ext}${surv}`;
    })
    .sort()
    .join(',');
}
