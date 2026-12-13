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
const RATIO_SCALE = 1_000_000_000_000;
const RATIO_SCALE_BI = 1_000_000_000_000n;

function toScaledUnits(ratio: number): bigint {
  if (ratio <= 0) {
    return 0n;
  }
  if (ratio >= 1) {
    return RATIO_SCALE_BI;
  }
  return BigInt(Math.round(ratio * RATIO_SCALE));
}

function fromScaledUnits(units: bigint): number {
  if (units <= 0n) {
    return 0;
  }
  if (units >= RATIO_SCALE_BI) {
    return 1;
  }
  return Number(units) / RATIO_SCALE;
}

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
  /**
   * 活跃（有正开仓意图或现有持仓）时是否独占并阻塞更低优先级策略。
   * 默认：当有效上限 `>= 1.0` 时为 `true`，部分配额（`< 1.0`）时仅扣减其占用额度。
   */
  readonly exclusiveOnActive?: boolean;
}

export interface PriorityStrategyBudgetArbiterOptions {
  readonly rules: readonly StrategyArbiterRule[];
  /** 跨策略抢占模式：默认 `FREEZE_NEW_ONLY`；可选 `PREEMPT_LIQUIDATE` 供消融对比。 */
  readonly preemptionMode?: PreemptionMode;
  /** 组合总预算比例上限 `[0, 1]`，默认 `1.0`。 */
  readonly totalBudgetRatio?: number;
}

interface NormalizedRule extends StrategyArbiterRule {
  readonly orderIndex: number;
  readonly resolvedPriority: number;
}

interface StrategyExposureStats {
  readonly hasActiveHoldings: boolean;
  readonly heldRatio: number;
  readonly lockedRatio: number;
  readonly heldRatioBySecurity: ReadonlyMap<SecurityCode, number>;
  readonly lockedMinWeights: ReadonlyMap<SecurityCode, number>;
}

function clampRatio(value: number, label: string): number {
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new InvalidArbiterConfigError(
      `${label} must be a finite ratio in [0, 1], got ${String(value)}`,
    );
  }
  return value;
}

function resolveMarkPriceLi(
  securityCode: SecurityCode,
  slice: PanelSlice,
  ledger: PortfolioLedgerSnapshot,
): Li {
  const bar = slice.barsBySecurity.get(securityCode);
  if (bar !== undefined && Number.isFinite(bar.close) && bar.close > 0) {
    return yuanToLi(bar.close);
  }
  const phys = ledger.physicalPositions.get(securityCode);
  if (phys !== undefined && phys.lastPriceLi > 0n) {
    return phys.lastPriceLi;
  }
  return 0n;
}

function computeTotalPortfolioEquityLi(
  slice: PanelSlice,
  ledger: PortfolioLedgerSnapshot,
): Li {
  let equityLi = ledger.totalPhysicalCashLi;
  for (const [code, phys] of ledger.physicalPositions) {
    if (phys.totalShares <= 0) {
      continue;
    }
    const priceLi = resolveMarkPriceLi(code, slice, ledger);
    equityLi += priceLi * BigInt(phys.totalShares);
  }
  return equityLi;
}

function computeStrategyExposureStats(
  strategyId: StrategyId,
  slice: PanelSlice,
  ledger: PortfolioLedgerSnapshot,
  totalEquityLi: Li,
): StrategyExposureStats {
  let hasActiveHoldings = false;
  let heldValueLi = 0n;
  let lockedValueLi = 0n;
  const heldRatioBySecurity = new Map<SecurityCode, number>();
  const lockedMinWeights = new Map<SecurityCode, number>();

  for (const logical of ledger.logicalPositions.values()) {
    if (
      logical.strategyId !== strategyId ||
      logical.lifecycleState !== 'OPENED' ||
      logical.shares <= 0
    ) {
      continue;
    }

    hasActiveHoldings = true;
    const priceLi = resolveMarkPriceLi(logical.securityCode, slice, ledger);
    const posValueLi = priceLi * BigInt(logical.shares);
    heldValueLi += posValueLi;
    if (totalEquityLi > 0n && posValueLi > 0n) {
      heldRatioBySecurity.set(
        logical.securityCode,
        Math.min(1, Number(posValueLi) / Number(totalEquityLi)),
      );
    }

    const bar = slice.barsBySecurity.get(logical.securityCode);
    const phys = ledger.physicalPositions.get(logical.securityCode);
    const isSuspended = bar?.isSuspended === true;

    let lockedShares: number;
    if (isSuspended) {
      lockedShares = logical.shares;
    } else {
      const logicalNonFrozen = Math.max(
        0,
        logical.shares - logical.virtualT1FrozenShares,
      );
      const physicalSellable = phys?.sellableShares ?? 0;
      const effectiveSellable = Math.min(logicalNonFrozen, physicalSellable);
      lockedShares = Math.max(0, logical.shares - effectiveSellable);
    }

    if (lockedShares > 0) {
      const secLockedLi = priceLi * BigInt(lockedShares);
      lockedValueLi += secLockedLi;
      if (totalEquityLi > 0n) {
        const minWeight = Math.min(
          1,
          Number(secLockedLi) / Number(totalEquityLi),
        );
        if (minWeight > 0) {
          lockedMinWeights.set(logical.securityCode, minWeight);
        }
      }
    }
  }

  const heldRatio =
    totalEquityLi > 0n
      ? Math.min(1, Math.max(0, Number(heldValueLi) / Number(totalEquityLi)))
      : 0;
  const lockedRatio =
    totalEquityLi > 0n
      ? Math.min(1, Math.max(0, Number(lockedValueLi) / Number(totalEquityLi)))
      : 0;

  return {
    hasActiveHoldings,
    heldRatio,
    lockedRatio,
    heldRatioBySecurity,
    lockedMinWeights,
  };
}

function computeActiveDemandUnits(
  intents: readonly TargetIntent[] | undefined,
  stats: StrategyExposureStats,
  capUnits: bigint,
): bigint {
  if (capUnits <= 0n) {
    return 0n;
  }

  let hasPositiveAlpha = false;
  let hasEventMode = false;
  let alphaDemandRatio = 0;
  const intentCodes = new Set<SecurityCode>();

  if (intents && intents.length > 0) {
    for (const intent of intents) {
      if (
        intent.source === 'ALPHA' &&
        !intent.urgentRiskCut &&
        intent.targetWeight !== undefined &&
        Number.isFinite(intent.targetWeight) &&
        intent.targetWeight > 0
      ) {
        hasPositiveAlpha = true;
        if (intent.mode === 'EVENT') {
          hasEventMode = true;
        }
        intentCodes.add(intent.securityCode);
        alphaDemandRatio += intent.targetWeight;
      }
    }
  }

  let desiredExposureRatio: number;
  if (!hasPositiveAlpha) {
    desiredExposureRatio = stats.heldRatio;
  } else if (hasEventMode) {
    let retainedHeldRatio = 0;
    for (const [code, ratio] of stats.heldRatioBySecurity) {
      if (!intentCodes.has(code)) {
        retainedHeldRatio += ratio;
      }
    }
    desiredExposureRatio = Math.min(
      1,
      Math.max(stats.lockedRatio, retainedHeldRatio + alphaDemandRatio),
    );
  } else {
    desiredExposureRatio = Math.min(
      1,
      Math.max(stats.lockedRatio, alphaDemandRatio),
    );
  }

  const demandUnits = toScaledUnits(desiredExposureRatio);
  return demandUnits < capUnits ? demandUnits : capUnits;
}

function hasPositiveAlphaIntent(
  intents: readonly TargetIntent[] | undefined,
): boolean {
  if (!intents || intents.length === 0) {
    return false;
  }
  return intents.some(
    (intent) =>
      intent.source === 'ALPHA' &&
      !intent.urgentRiskCut &&
      intent.targetWeight !== undefined &&
      intent.targetWeight > 0,
  );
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
  const totalEquityLi = computeTotalPortfolioEquityLi(slice, ledger);
  return computeStrategyExposureStats(strategyId, slice, ledger, totalEquityLi)
    .lockedMinWeights;
}

/**
 * `[3A]` 跨策略资金仲裁器默认优先级实现：
 *
 * - 依配置的策略优先级链（如 `宽基大底 CTA > 行业量价点火 CTA > 行业纯截面轮动`）、
 *   `[0]` 体制黑板 predicate 与各策略当前活跃信号/持仓生成 `StrategyBudgetDirective`；
 * - 默认 `FREEZE_NEW_ONLY`：高优策略触发或持仓占满配额时，仅置低优策略 `allowNewEntries = false`，
 *   保留其老持仓交由 `[4]` 自然离场；
 * - 支持切换 `PREEMPT_LIQUIDATE`（置 `forceLiquidateNonLocked = true`），且下界严格受不可卖冻结底仓约束。
 */
export class PriorityStrategyBudgetArbiter implements StrategyBudgetArbiter {
  readonly preemptionMode: PreemptionMode;
  private readonly totalBudgetRatio: number;
  private readonly orderedRules: readonly NormalizedRule[];
  private readonly knownStrategies = new Set<StrategyId>();

  constructor(options: PriorityStrategyBudgetArbiterOptions) {
    if (!options || typeof options !== 'object') {
      throw new InvalidArbiterConfigError(
        'PriorityStrategyBudgetArbiter options must be an object',
      );
    }
    if (!Array.isArray(options.rules) || options.rules.length === 0) {
      throw new InvalidArbiterConfigError(
        'PriorityStrategyBudgetArbiter requires at least one strategy rule',
      );
    }

    const mode = options.preemptionMode ?? DEFAULT_PREEMPTION_MODE;
    if (mode !== 'FREEZE_NEW_ONLY' && mode !== 'PREEMPT_LIQUIDATE') {
      throw new InvalidArbiterConfigError(
        `Invalid preemptionMode: ${String(mode)}`,
      );
    }
    this.preemptionMode = mode;

    this.totalBudgetRatio = clampRatio(
      options.totalBudgetRatio ?? 1.0,
      'totalBudgetRatio',
    );

    const normalized: NormalizedRule[] = [];
    for (let i = 0; i < options.rules.length; i += 1) {
      const rule = options.rules[i];
      if (!rule || typeof rule !== 'object') {
        throw new InvalidArbiterConfigError(
          `rules[${i}] must be a non-null object`,
        );
      }
      assertValidStrategyId(rule.strategyId);
      if (this.knownStrategies.has(rule.strategyId)) {
        throw new InvalidArbiterConfigError(
          `Duplicate strategyId in arbiter rules: ${rule.strategyId}`,
        );
      }
      this.knownStrategies.add(rule.strategyId);

      if (rule.maxBudgetRatio !== undefined) {
        clampRatio(rule.maxBudgetRatio, `rules[${i}].maxBudgetRatio`);
      }
      if (rule.priority !== undefined && !Number.isFinite(rule.priority)) {
        throw new InvalidArbiterConfigError(
          `rules[${i}].priority must be finite, got ${String(rule.priority)}`,
        );
      }

      normalized.push({
        ...rule,
        orderIndex: i,
        resolvedPriority:
          rule.priority !== undefined
            ? rule.priority
            : options.rules.length - i,
      });
    }

    normalized.sort((a, b) => {
      if (b.resolvedPriority !== a.resolvedPriority) {
        return b.resolvedPriority - a.resolvedPriority;
      }
      return a.orderIndex - b.orderIndex;
    });

    this.orderedRules = Object.freeze(normalized);
  }

  arbitrate(
    input: StrategyBudgetArbiterInput,
  ): ReadonlyMap<StrategyId, StrategyBudgetDirective> {
    if (!input || typeof input !== 'object') {
      throw new InvalidArbiterConfigError(
        'StrategyBudgetArbiterInput must be a non-null object',
      );
    }
    if (!input.slice || !input.slice.blackboard) {
      throw new InvalidArbiterConfigError(
        'StrategyBudgetArbiterInput.slice must contain a valid blackboard',
      );
    }
    if (!input.ledger) {
      throw new InvalidArbiterConfigError(
        'StrategyBudgetArbiterInput.ledger is required',
      );
    }
    for (const code of input.slice.barsBySecurity.keys()) {
      assertValidSecurityCode(code);
    }

    const totalEquityLi = computeTotalPortfolioEquityLi(
      input.slice,
      input.ledger,
    );

    const directives = new Map<StrategyId, StrategyBudgetDirective>();
    let remainingUnits = toScaledUnits(this.totalBudgetRatio);
    let preemptedBy: StrategyId | null = null;

    const freezePreemptedRule = (
      rule: NormalizedRule,
      stats: StrategyExposureStats,
    ): void => {
      const preemptReason =
        preemptedBy !== null
          ? `preempted_by:${preemptedBy}`
          : 'quota_exhausted';

      if (this.preemptionMode === 'PREEMPT_LIQUIDATE') {
        directives.set(
          rule.strategyId,
          Object.freeze({
            strategyId: rule.strategyId,
            maxBudgetRatio: stats.lockedRatio,
            allowNewEntries: false,
            forceLiquidateNonLocked: true,
            preemptionMode: this.preemptionMode,
            reason: `${preemptReason}:preempt_liquidate`,
          }),
        );
        const lockedUnits = toScaledUnits(stats.lockedRatio);
        if (lockedUnits > 0n) {
          remainingUnits =
            remainingUnits > lockedUnits ? remainingUnits - lockedUnits : 0n;
        }
      } else {
        directives.set(
          rule.strategyId,
          Object.freeze({
            strategyId: rule.strategyId,
            maxBudgetRatio: stats.heldRatio,
            allowNewEntries: false,
            forceLiquidateNonLocked: false,
            preemptionMode: this.preemptionMode,
            reason: `${preemptReason}:freeze_new_only`,
          }),
        );
        const heldUnits = toScaledUnits(stats.heldRatio);
        if (heldUnits > 0n) {
          remainingUnits =
            remainingUnits > heldUnits ? remainingUnits - heldUnits : 0n;
        }
      }
    };

    interface ActiveTierCandidate {
      readonly rule: NormalizedRule;
      readonly stats: StrategyExposureStats;
      readonly capUnits: bigint;
      readonly demandUnits: bigint;
      readonly isExclusive: boolean;
      allocUnits: bigint;
    }

    let ruleIdx = 0;
    while (ruleIdx < this.orderedRules.length) {
      const tierPriority = this.orderedRules[ruleIdx].resolvedPriority;
      const tierRules: NormalizedRule[] = [];
      while (
        ruleIdx < this.orderedRules.length &&
        this.orderedRules[ruleIdx].resolvedPriority === tierPriority
      ) {
        tierRules.push(this.orderedRules[ruleIdx]);
        ruleIdx += 1;
      }

      const activeCandidates: ActiveTierCandidate[] = [];
      const tierEntryRemainingUnits = remainingUnits;

      for (const rule of tierRules) {
        const intents = input.alphaIntentsByStrategy.get(rule.strategyId);
        const stats = computeStrategyExposureStats(
          rule.strategyId,
          input.slice,
          input.ledger,
          totalEquityLi,
        );
        const isTriggering = hasPositiveAlphaIntent(intents);
        const isActive = isTriggering || stats.hasActiveHoldings;

        if (preemptedBy !== null || remainingUnits <= 0n) {
          freezePreemptedRule(rule, stats);
          continue;
        }

        const regimePassed = rule.regimePredicate
          ? rule.regimePredicate(input.slice.blackboard, input.slice)
          : true;
        const desiredRatio = clampRatio(
          rule.resolveBudgetRatio
            ? rule.resolveBudgetRatio(input.slice.blackboard, input.slice)
            : (rule.maxBudgetRatio ?? 1.0),
          `rule(${rule.strategyId}).budgetRatio`,
        );
        const capUnits = toScaledUnits(desiredRatio);

        if (!regimePassed || capUnits <= 0n) {
          const freezeRatio = Math.min(
            1,
            Math.max(stats.heldRatio, stats.lockedRatio),
          );
          directives.set(
            rule.strategyId,
            Object.freeze({
              strategyId: rule.strategyId,
              maxBudgetRatio: freezeRatio,
              allowNewEntries: false,
              forceLiquidateNonLocked: false,
              preemptionMode: this.preemptionMode,
              reason: !regimePassed ? 'regime_blocked' : 'zero_budget_ratio',
            }),
          );
          const heldUnits = toScaledUnits(stats.heldRatio);
          if (heldUnits > 0n) {
            remainingUnits =
              remainingUnits > heldUnits ? remainingUnits - heldUnits : 0n;
          }
          continue;
        }

        if (!isActive) {
          const idleGrantedUnits =
            capUnits < tierEntryRemainingUnits
              ? capUnits
              : tierEntryRemainingUnits;
          const effectiveMaxBudget = Math.max(
            fromScaledUnits(idleGrantedUnits),
            stats.lockedRatio,
          );
          directives.set(
            rule.strategyId,
            Object.freeze({
              strategyId: rule.strategyId,
              maxBudgetRatio: effectiveMaxBudget,
              allowNewEntries: idleGrantedUnits > 0n,
              forceLiquidateNonLocked: false,
              preemptionMode: this.preemptionMode,
              reason: 'idle_ready',
            }),
          );
          continue;
        }

        const isExclusive =
          rule.exclusiveOnActive ?? desiredRatio >= 1.0 - RATIO_EPSILON;
        const demandUnits = isExclusive
          ? capUnits
          : computeActiveDemandUnits(intents, stats, capUnits);

        activeCandidates.push({
          rule,
          stats,
          capUnits,
          demandUnits,
          isExclusive,
          allocUnits: 0n,
        });
      }

      if (activeCandidates.length === 0) {
        continue;
      }

      // 分段处理：遇到独占策略前的非独占子组采用确定性两遍水桶再分配，独占策略随后接管剩余配额并阻塞后续
      let cursor = 0;
      while (cursor < activeCandidates.length) {
        if (preemptedBy !== null || remainingUnits <= 0n) {
          freezePreemptedRule(
            activeCandidates[cursor].rule,
            activeCandidates[cursor].stats,
          );
          cursor += 1;
          continue;
        }

        const current = activeCandidates[cursor];
        if (current.isExclusive) {
          const grantedUnits =
            current.capUnits < remainingUnits
              ? current.capUnits
              : remainingUnits;
          const effectiveMaxBudget = Math.max(
            fromScaledUnits(grantedUnits),
            current.stats.lockedRatio,
          );
          directives.set(
            current.rule.strategyId,
            Object.freeze({
              strategyId: current.rule.strategyId,
              maxBudgetRatio: effectiveMaxBudget,
              allowNewEntries: grantedUnits > 0n,
              forceLiquidateNonLocked: false,
              preemptionMode: this.preemptionMode,
              reason: 'active_granted',
            }),
          );
          remainingUnits = 0n;
          preemptedBy = current.rule.strategyId;
          cursor += 1;
          continue;
        }

        // 收集连续非独占活跃策略子组
        const group: ActiveTierCandidate[] = [];
        while (
          cursor < activeCandidates.length &&
          !activeCandidates[cursor].isExclusive
        ) {
          group.push(activeCandidates[cursor]);
          cursor += 1;
        }

        // Pass 1：等额初始配额上限（受单策略实际需求与单策略 capUnits 约束）
        let available = remainingUnits;
        const initialShare = available / BigInt(group.length);
        for (const item of group) {
          const alloc =
            item.demandUnits < initialShare ? item.demandUnits : initialShare;
          item.allocUnits = alloc;
          available -= alloc;
        }

        // Pass 2：水桶再分配剩余可用预算给未满足的策略（严格保持确定性配置序，零浮点漂移）
        while (available > 0n) {
          const needers = group.filter(
            (item) => item.demandUnits > item.allocUnits,
          );
          if (needers.length === 0) {
            break;
          }
          const share = available / BigInt(needers.length);
          if (share === 0n) {
            for (const item of needers) {
              if (available <= 0n) {
                break;
              }
              item.allocUnits += 1n;
              available -= 1n;
            }
            break;
          }
          for (const item of needers) {
            const gap = item.demandUnits - item.allocUnits;
            const add = gap < share ? gap : share;
            item.allocUnits += add;
            available -= add;
          }
        }

        let totalHeldUnits = 0n;
        let totalAllocUnits = 0n;
        for (const item of group) {
          totalAllocUnits += item.allocUnits;
          totalHeldUnits += toScaledUnits(item.stats.heldRatio);
          if (item.allocUnits <= 0n) {
            freezePreemptedRule(item.rule, item.stats);
            continue;
          }
          const effectiveMaxBudget = Math.max(
            fromScaledUnits(item.allocUnits),
            item.stats.lockedRatio,
          );
          directives.set(
            item.rule.strategyId,
            Object.freeze({
              strategyId: item.rule.strategyId,
              maxBudgetRatio: effectiveMaxBudget,
              allowNewEntries: true,
              forceLiquidateNonLocked: false,
              preemptionMode: this.preemptionMode,
              reason: 'active_granted',
            }),
          );
        }

        const consumedUnits =
          totalAllocUnits > totalHeldUnits ? totalAllocUnits : totalHeldUnits;
        remainingUnits =
          remainingUnits > consumedUnits ? remainingUnits - consumedUnits : 0n;
        if (remainingUnits <= 0n && cursor < activeCandidates.length) {
          preemptedBy = group[group.length - 1].rule.strategyId;
        }
      }
    }

    for (const strategyId of input.alphaIntentsByStrategy.keys()) {
      assertValidStrategyId(strategyId);
      if (!this.knownStrategies.has(strategyId)) {
        directives.set(
          strategyId,
          Object.freeze({
            strategyId,
            maxBudgetRatio: 0,
            allowNewEntries: false,
            forceLiquidateNonLocked: false,
            preemptionMode: this.preemptionMode,
            reason: 'unregistered_strategy',
          }),
        );
      }
    }

    return directives;
  }
}
