import { yuanToLi, type Li } from '@app/strategy';
import {
  DEFAULT_PREEMPTION_MODE,
  assertValidSecurityCode,
  assertValidStrategyId,
  type PanelSlice,
  type PortfolioLedgerSnapshot,
  type PreemptionMode,
  type ReadonlyTickBlackboard,
  type SecurityCode,
  type StrategyBudgetArbiter,
  type StrategyBudgetArbiterInput,
  type StrategyBudgetDirective,
  type StrategyId,
  type TargetIntent,
} from '../contracts/types';
import { InvalidArbiterConfigError } from '../portfolio-engine.errors';

const RATIO_EPSILON = 1e-12;
const SCALE = 1_000_000_000_000;
const SCALE_BI = 1_000_000_000_000n;

const toUnits = (r: number): bigint =>
  r <= 0 ? 0n : r >= 1 ? SCALE_BI : BigInt(Math.round(r * SCALE));
const toRatio = (u: bigint): number =>
  u <= 0n ? 0 : u >= SCALE_BI ? 1 : Number(u) / SCALE;
const liRatio = (val: Li, total: Li): number =>
  total > 0n ? Math.min(1, Math.max(0, Number(val) / Number(total))) : 0;
const fail = (msg: string): never => {
  throw new InvalidArbiterConfigError(msg);
};

export interface StrategyArbiterRule {
  readonly strategyId: StrategyId;
  /** 优先级数值（越大优先级越高）；同分按配置数组先后顺序确定性裁决。 */
  readonly priority?: number;
  /** 该策略在正常体制下允许占用的最大资金配额比例 `[0, 1]`，默认 `1.0`。 */
  readonly maxBudgetRatio?: number;
  /** 可选体制黑板门控 predicate：返回 `false` 时冻结该策略新开仓。 */
  readonly regimePredicate?: (
    blackboard: ReadonlyTickBlackboard,
    slice: PanelSlice,
  ) => boolean;
  /** 可选动态配额解析器：依 `[0]` 体制黑板实时计算本时点上限。 */
  readonly resolveBudgetRatio?: (
    blackboard: ReadonlyTickBlackboard,
    slice: PanelSlice,
  ) => number;
  /** 活跃时是否独占并阻塞更低优先级策略；默认有效上限 `>= 1.0` 时为 `true`。 */
  readonly exclusiveOnActive?: boolean;
}

export interface PriorityStrategyBudgetArbiterOptions {
  readonly rules: readonly StrategyArbiterRule[];
  /** 跨策略抢占模式：默认 `FREEZE_NEW_ONLY`；可选 `PREEMPT_LIQUIDATE`。 */
  readonly preemptionMode?: PreemptionMode;
  /** 组合总预算比例上限 `[0, 1]`，默认 `1.0`。 */
  readonly totalBudgetRatio?: number;
}

interface NormalizedRule extends StrategyArbiterRule {
  readonly orderIndex: number;
  readonly resolvedPriority: number;
}

interface ExposureStats {
  readonly active: boolean;
  readonly held: number;
  readonly locked: number;
  readonly heldBySec: ReadonlyMap<SecurityCode, number>;
  readonly lockedMinWeights: ReadonlyMap<SecurityCode, number>;
}

interface ActiveCandidate {
  readonly rule: NormalizedRule;
  readonly stats: ExposureStats;
  readonly capUnits: bigint;
  readonly demandUnits: bigint;
  readonly isExclusive: boolean;
  allocUnits: bigint;
}

function clampRatio(v: number, label: string): number {
  if (!Number.isFinite(v) || v < 0 || v > 1) {
    fail(`${label} must be a finite ratio in [0, 1], got ${String(v)}`);
  }
  return v;
}

function markPriceLi(
  code: SecurityCode,
  slice: PanelSlice,
  ledger: PortfolioLedgerSnapshot,
): Li {
  const bar = slice.barsBySecurity.get(code);
  if (bar && Number.isFinite(bar.close) && bar.close > 0)
    return yuanToLi(bar.close);
  const lp = ledger.physicalPositions.get(code)?.lastPriceLi ?? 0n;
  return lp > 0n ? lp : 0n;
}

function totalEquityLi(slice: PanelSlice, ledger: PortfolioLedgerSnapshot): Li {
  let eq = ledger.totalPhysicalCashLi;
  for (const [code, phys] of ledger.physicalPositions) {
    if (phys.totalShares > 0) {
      eq += markPriceLi(code, slice, ledger) * BigInt(phys.totalShares);
    }
  }
  return eq;
}

function computeExposure(
  strategyId: StrategyId,
  slice: PanelSlice,
  ledger: PortfolioLedgerSnapshot,
  eqLi: Li,
): ExposureStats {
  let active = false;
  let heldLi = 0n;
  let lockedLi = 0n;
  const heldBySec = new Map<SecurityCode, number>();
  const lockedMinWeights = new Map<SecurityCode, number>();

  for (const pos of ledger.logicalPositions.values()) {
    const skip =
      pos.strategyId !== strategyId ||
      pos.lifecycleState !== 'OPENED' ||
      pos.shares <= 0;
    if (skip) continue;
    active = true;
    const px = markPriceLi(pos.securityCode, slice, ledger);
    const posLi = px * BigInt(pos.shares);
    heldLi += posLi;
    const w = liRatio(posLi, eqLi);
    if (w > 0) heldBySec.set(pos.securityCode, w);

    const bar = slice.barsBySecurity.get(pos.securityCode);
    const phys = ledger.physicalPositions.get(pos.securityCode);
    const nonFrozen = Math.max(0, pos.shares - pos.virtualT1FrozenShares);
    const sellable = bar?.isSuspended
      ? 0
      : Math.min(nonFrozen, phys?.sellableShares ?? 0);
    const locked = Math.max(0, pos.shares - sellable);
    if (locked > 0) {
      const secLockedLi = px * BigInt(locked);
      lockedLi += secLockedLi;
      const minW = liRatio(secLockedLi, eqLi);
      if (minW > 0) lockedMinWeights.set(pos.securityCode, minW);
    }
  }
  return {
    active,
    held: liRatio(heldLi, eqLi),
    locked: liRatio(lockedLi, eqLi),
    heldBySec,
    lockedMinWeights,
  };
}

function analyzeIntents(
  intents: readonly TargetIntent[] | undefined,
  stats: ExposureStats,
  capUnits: bigint,
): { readonly triggering: boolean; readonly demandUnits: bigint } {
  let triggering = false;
  let hasEvent = false;
  let alphaSum = 0;
  const codes = new Set<SecurityCode>();

  for (const it of intents ?? []) {
    const w = it.targetWeight;
    if (
      it.source === 'ALPHA' &&
      !it.urgentRiskCut &&
      w !== undefined &&
      Number.isFinite(w) &&
      w > 0
    ) {
      triggering = true;
      if (it.mode === 'EVENT') hasEvent = true;
      codes.add(it.securityCode);
      alphaSum += w;
    }
  }
  if (capUnits <= 0n) return { triggering, demandUnits: 0n };

  let retained = 0;
  if (hasEvent) {
    for (const [c, r] of stats.heldBySec) {
      if (!codes.has(c)) retained += r;
    }
  }
  const desired = triggering
    ? Math.min(1, Math.max(stats.locked, retained + alphaSum))
    : stats.held;
  const dU = toUnits(desired);
  return { triggering, demandUnits: dU < capUnits ? dU : capUnits };
}

/** 确定性水桶再分配：均分可用预算并将因需求不足或触达单策略上限产生的余量按配置序回填。 */
function distributeWaterFilling(
  group: readonly ActiveCandidate[],
  availableUnits: bigint,
): void {
  let avail = availableUnits;
  while (avail > 0n) {
    const needers = group.filter((c) => c.demandUnits > c.allocUnits);
    if (needers.length === 0) break;
    const share = avail / BigInt(needers.length);
    if (share === 0n) {
      for (const c of needers) {
        if (avail <= 0n) break;
        c.allocUnits += 1n;
        avail -= 1n;
      }
      break;
    }
    for (const c of needers) {
      const gap = c.demandUnits - c.allocUnits;
      const add = gap < share ? gap : share;
      c.allocUnits += add;
      avail -= add;
    }
  }
}

/**
 * 计算指定策略在当前切片与账本下的不可卖冻结底仓下界权重（T+1 冻结 / 物理可卖受限 / 停牌）。
 */
export function computeStrategyLockedMinWeights(
  strategyId: StrategyId,
  slice: PanelSlice,
  ledger: PortfolioLedgerSnapshot,
): ReadonlyMap<SecurityCode, number> {
  assertValidStrategyId(strategyId);
  const eqLi = totalEquityLi(slice, ledger);
  return computeExposure(strategyId, slice, ledger, eqLi).lockedMinWeights;
}

/**
 * `[3A]` 跨策略资金仲裁器默认优先级实现：
 * 依优先级链、`[0]` 体制黑板与持仓/正意图生成 `StrategyBudgetDirective`，非独占层采用 `bigint` 水桶再分配。
 */
export class PriorityStrategyBudgetArbiter implements StrategyBudgetArbiter {
  readonly preemptionMode: PreemptionMode;
  private readonly totalBudgetRatio: number;
  private readonly orderedRules: readonly NormalizedRule[];
  private readonly knownStrategies = new Set<StrategyId>();

  constructor(options: PriorityStrategyBudgetArbiterOptions) {
    if (!options || typeof options !== 'object')
      fail('PriorityStrategyBudgetArbiter options must be an object');
    if (!Array.isArray(options.rules) || options.rules.length === 0) {
      fail('PriorityStrategyBudgetArbiter requires at least one strategy rule');
    }
    const mode = options.preemptionMode ?? DEFAULT_PREEMPTION_MODE;
    if (mode !== 'FREEZE_NEW_ONLY' && mode !== 'PREEMPT_LIQUIDATE')
      fail(`Invalid preemptionMode: ${String(mode)}`);
    this.preemptionMode = mode;
    this.totalBudgetRatio = clampRatio(
      options.totalBudgetRatio ?? 1.0,
      'totalBudgetRatio',
    );

    const normalized = options.rules.map((rule, i) => {
      if (!rule || typeof rule !== 'object')
        fail(`rules[${i}] must be a non-null object`);
      assertValidStrategyId(rule.strategyId);
      if (this.knownStrategies.has(rule.strategyId))
        fail(`Duplicate strategyId in arbiter rules: ${rule.strategyId}`);
      this.knownStrategies.add(rule.strategyId);
      if (rule.maxBudgetRatio !== undefined)
        clampRatio(rule.maxBudgetRatio, `rules[${i}].maxBudgetRatio`);
      if (rule.priority !== undefined && !Number.isFinite(rule.priority)) {
        fail(
          `rules[${i}].priority must be finite, got ${String(rule.priority)}`,
        );
      }
      return {
        ...rule,
        orderIndex: i,
        resolvedPriority: rule.priority ?? options.rules.length - i,
      };
    });

    normalized.sort(
      (a, b) =>
        b.resolvedPriority - a.resolvedPriority || a.orderIndex - b.orderIndex,
    );
    this.orderedRules = Object.freeze(normalized);
  }

  arbitrate(
    input: StrategyBudgetArbiterInput,
  ): ReadonlyMap<StrategyId, StrategyBudgetDirective> {
    if (!input || typeof input !== 'object')
      fail('StrategyBudgetArbiterInput must be a non-null object');
    if (!input.slice || !input.slice.blackboard)
      fail('StrategyBudgetArbiterInput.slice must contain a valid blackboard');
    if (!input.ledger) fail('StrategyBudgetArbiterInput.ledger is required');
    const { slice, ledger, alphaIntentsByStrategy } = input;
    for (const code of slice.barsBySecurity.keys())
      assertValidSecurityCode(code);

    const eqLi = totalEquityLi(slice, ledger);
    const directives = new Map<StrategyId, StrategyBudgetDirective>();
    let remUnits = toUnits(this.totalBudgetRatio);
    let preemptedBy: StrategyId | null = null;

    const emit = (
      strategyId: StrategyId,
      maxBudgetRatio: number,
      allowNewEntries: boolean,
      reason: string,
      forceLiquidateNonLocked = false,
    ): void => {
      const preemptionMode = this.preemptionMode;
      const d = {
        strategyId,
        maxBudgetRatio,
        allowNewEntries,
        forceLiquidateNonLocked,
        preemptionMode,
        reason,
      };
      directives.set(strategyId, Object.freeze(d));
    };
    const grant = (id: StrategyId, u: bigint, lck: number, rsn: string) =>
      emit(id, Math.max(toRatio(u), lck), u > 0n, rsn);
    const deduct = (u: bigint): void => {
      remUnits = remUnits > u ? remUnits - u : 0n;
    };
    const freeze = (rule: NormalizedRule, stats: ExposureStats): void => {
      const base = preemptedBy
        ? `preempted_by:${preemptedBy}`
        : 'quota_exhausted';
      const liq = this.preemptionMode === 'PREEMPT_LIQUIDATE';
      const r = liq ? stats.locked : stats.held;
      const reason = `${base}:${liq ? 'preempt_liquidate' : 'freeze_new_only'}`;
      emit(rule.strategyId, r, false, reason, liq);
      deduct(toUnits(r));
    };

    const rules = this.orderedRules;
    let idx = 0;
    while (idx < rules.length) {
      const tierPrio = rules[idx].resolvedPriority;
      const tierEntryRem = remUnits;
      const active: ActiveCandidate[] = [];

      while (idx < rules.length && rules[idx].resolvedPriority === tierPrio) {
        const rule = rules[idx++];
        const sid = rule.strategyId;
        const intents = alphaIntentsByStrategy.get(sid);
        const stats = computeExposure(sid, slice, ledger, eqLi);
        if (preemptedBy !== null || remUnits <= 0n) {
          freeze(rule, stats);
          continue;
        }
        const ok = rule.regimePredicate
          ? rule.regimePredicate(slice.blackboard, slice)
          : true;
        const raw = rule.resolveBudgetRatio
          ? rule.resolveBudgetRatio(slice.blackboard, slice)
          : (rule.maxBudgetRatio ?? 1.0);
        const desired = clampRatio(raw, `rule(${sid}).budgetRatio`);
        const capUnits = toUnits(desired);

        if (!ok || capUnits <= 0n) {
          const r = Math.min(1, Math.max(stats.held, stats.locked));
          const rsn = ok ? 'zero_budget_ratio' : 'regime_blocked';
          emit(sid, r, false, rsn);
          deduct(toUnits(stats.held));
          continue;
        }
        const dem = analyzeIntents(intents, stats, capUnits);
        if (!dem.triggering && !stats.active) {
          const idleU = capUnits < tierEntryRem ? capUnits : tierEntryRem;
          grant(sid, idleU, stats.locked, 'idle_ready');
          continue;
        }
        const excl = rule.exclusiveOnActive ?? desired >= 1.0 - RATIO_EPSILON;
        const demandUnits = excl ? capUnits : dem.demandUnits;
        active.push({
          rule,
          stats,
          capUnits,
          demandUnits,
          isExclusive: excl,
          allocUnits: 0n,
        });
      }

      let cursor = 0;
      while (cursor < active.length) {
        const cur = active[cursor];
        if (preemptedBy !== null || remUnits <= 0n) {
          freeze(cur.rule, cur.stats);
          cursor += 1;
          continue;
        }
        if (cur.isExclusive) {
          const gU = cur.capUnits < remUnits ? cur.capUnits : remUnits;
          grant(cur.rule.strategyId, gU, cur.stats.locked, 'active_granted');
          remUnits = 0n;
          preemptedBy = cur.rule.strategyId;
          cursor += 1;
          continue;
        }
        const group: ActiveCandidate[] = [];
        while (cursor < active.length && !active[cursor].isExclusive)
          group.push(active[cursor++]);
        distributeWaterFilling(group, remUnits);

        let allocSum = 0n;
        let heldSum = 0n;
        for (const it of group) {
          allocSum += it.allocUnits;
          heldSum += toUnits(it.stats.held);
          if (it.allocUnits <= 0n) freeze(it.rule, it.stats);
          else
            grant(
              it.rule.strategyId,
              it.allocUnits,
              it.stats.locked,
              'active_granted',
            );
        }
        deduct(allocSum > heldSum ? allocSum : heldSum);
        if (remUnits <= 0n && cursor < active.length)
          preemptedBy = group[group.length - 1].rule.strategyId;
      }
    }

    for (const id of alphaIntentsByStrategy.keys()) {
      assertValidStrategyId(id);
      if (!this.knownStrategies.has(id))
        emit(id, 0, false, 'unregistered_strategy');
    }
    return directives;
  }
}
