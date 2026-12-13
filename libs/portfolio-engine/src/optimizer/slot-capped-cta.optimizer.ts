import type { ContextKey } from '../blackboard/tick-blackboard';
import {
  DEFAULT_SLOT_PREEMPTION_POLICY,
  type PortfolioOptimizer,
  type PortfolioOptimizerInput,
  type SecurityCode,
  type SlotPreemptionPolicy,
  type TargetAllocation,
  type TargetIntent,
  type TargetIntentMode,
} from '../contracts/types';
import { InvalidOptimizerInputError } from '../portfolio-engine.errors';
import {
  WEIGHT_EPSILON,
  isBuyOrPositiveIntent,
  isSellOrExitIntent,
  normalizeAssetWeightCaps,
  resolveAssetScore,
  resolveOriginPluginId,
  solveConstrainedWeights,
  sortTargetAllocationsDeterministic,
  validateOptimizerInput,
  type ConstrainedWeightItem,
  type ThemeResolver,
  type VolatilityResolver,
  type WeightingScheme,
} from './optimizer-shared';

export interface ReplacementCandidateSelectionInput {
  readonly optimizerInput: PortfolioOptimizerInput;
  readonly buyCandidates: readonly TargetIntent[];
  readonly themeCounts: ReadonlyMap<string, number>;
  readonly maxSlots: number;
  readonly maxSlotsPerTheme?: number;
}

/**
 * 预留 `REPLACE_WEAKEST` 满槽抢占扩展点：
 * 由调用方注入可替换的弱势非锁定老持仓代码列表（必须非锁定且物理可卖）。
 */
export type ReplacementCandidateSelector = (
  ctx: ReplacementCandidateSelectionInput,
) => readonly SecurityCode[];

export interface SlotCappedCtaOptimizerOptions {
  /** 最大总持仓槽位数（正整数）。 */
  readonly maxSlots: number;
  /** 同赛道/主题最大槽位数（可选，需配合 `themeResolver`）。 */
  readonly maxSlotsPerTheme?: number;
  readonly themeResolver?: ThemeResolver;
  /** 新开仓槽位加权方式：等权（默认）或波动率倒数。 */
  readonly weightingScheme?: WeightingScheme;
  readonly volatilityResolver?: VolatilityResolver;
  readonly volatilityKey?: ContextKey<number>;
  /** 全局单资产权重上限 `(0, 1]`（可选）。 */
  readonly maxWeightPerAsset?: number;
  /** 分资产权重硬顶（如国债硬顶）。 */
  readonly assetWeightCaps?:
    | ReadonlyMap<SecurityCode, number>
    | Readonly<Record<SecurityCode, number>>;
  /** 满槽抢占策略：默认 `NO_PREEMPTION`；预留 `REPLACE_WEAKEST` 扩展点。 */
  readonly slotPreemptionPolicy?: SlotPreemptionPolicy;
  readonly replacementCandidateSelector?: ReplacementCandidateSelector;
  /** 输出模式：默认 `EVENT`（未列出已持仓保持 `HOLD`）。 */
  readonly outputMode?: TargetIntentMode;
}

function pickStrongerBuyIntent(
  existing: TargetIntent | undefined,
  candidate: TargetIntent,
): TargetIntent {
  if (!existing) {
    return candidate;
  }
  const scoreDiff =
    (candidate.priorityScore ?? 0) - (existing.priorityScore ?? 0);
  if (scoreDiff > 0) {
    return candidate;
  }
  if (scoreDiff < 0) {
    return existing;
  }
  return (resolveOriginPluginId(candidate) ?? '').localeCompare(
    resolveOriginPluginId(existing) ?? '',
  ) < 0
    ? candidate
    : existing;
}

/**
 * `[3B]` 形态 C（多标的并发 CTA / 板块+宏观混合漏斗）内置优化器：
 *
 * - 过滤不可买标的（`buyableMask`），扣减 `currentHeldCodes` 已占槽位与同赛道限额 `maxSlotsPerTheme`；
 * - 剩余空槽按 `priorityScore` 降序（同分按 `securityCode` 升序）截断分配；
 * - 支持等权与波动率倒数加权，并叠加单资产硬顶（如国债硬顶）；
 * - 默认 `NO_PREEMPTION`（满槽拒新单），预留 `REPLACE_WEAKEST` 策略扩展点；
 * - `EVENT` 语义下未列出已持仓保持 `HOLD`。
 */
export class SlotCappedCtaOptimizer implements PortfolioOptimizer {
  private readonly maxSlots: number;
  private readonly maxSlotsPerTheme?: number;
  private readonly themeResolver?: ThemeResolver;
  private readonly weightingScheme: WeightingScheme;
  private readonly volatilityResolver?: VolatilityResolver;
  private readonly volatilityKey?: ContextKey<number>;
  private readonly maxWeightPerAsset?: number;
  private readonly assetWeightCaps: ReadonlyMap<SecurityCode, number>;
  private readonly slotPreemptionPolicy: SlotPreemptionPolicy;
  private readonly replacementCandidateSelector?: ReplacementCandidateSelector;
  private readonly outputMode: TargetIntentMode;

  constructor(options: SlotCappedCtaOptimizerOptions) {
    if (!options || typeof options !== 'object') {
      throw new InvalidOptimizerInputError(
        'SlotCappedCtaOptimizer options must be an object',
      );
    }
    if (!Number.isSafeInteger(options.maxSlots) || options.maxSlots <= 0) {
      throw new InvalidOptimizerInputError(
        `maxSlots must be a positive safe integer, got ${String(options.maxSlots)}`,
      );
    }
    this.maxSlots = options.maxSlots;

    if (options.maxSlotsPerTheme !== undefined) {
      if (
        !Number.isSafeInteger(options.maxSlotsPerTheme) ||
        options.maxSlotsPerTheme <= 0
      ) {
        throw new InvalidOptimizerInputError(
          `maxSlotsPerTheme must be a positive safe integer, got ${String(options.maxSlotsPerTheme)}`,
        );
      }
      this.maxSlotsPerTheme = options.maxSlotsPerTheme;
    }

    this.themeResolver = options.themeResolver;
    this.weightingScheme = options.weightingScheme ?? 'EQUAL_WEIGHT';
    this.volatilityResolver = options.volatilityResolver;
    this.volatilityKey = options.volatilityKey;

    if (options.maxWeightPerAsset !== undefined) {
      if (
        !Number.isFinite(options.maxWeightPerAsset) ||
        options.maxWeightPerAsset <= 0 ||
        options.maxWeightPerAsset > 1
      ) {
        throw new InvalidOptimizerInputError(
          `maxWeightPerAsset must be in (0, 1], got ${String(options.maxWeightPerAsset)}`,
        );
      }
      this.maxWeightPerAsset = options.maxWeightPerAsset;
    }

    this.assetWeightCaps = normalizeAssetWeightCaps(options.assetWeightCaps);

    const policy =
      options.slotPreemptionPolicy ?? DEFAULT_SLOT_PREEMPTION_POLICY;
    if (policy !== 'NO_PREEMPTION' && policy !== 'REPLACE_WEAKEST') {
      throw new InvalidOptimizerInputError(
        `Invalid slotPreemptionPolicy: ${String(policy)}`,
      );
    }
    this.slotPreemptionPolicy = policy;
    this.replacementCandidateSelector = options.replacementCandidateSelector;
    this.outputMode = options.outputMode ?? 'EVENT';
  }

  optimize(input: PortfolioOptimizerInput): readonly TargetAllocation[] {
    validateOptimizerInput(input);

    const allocations: TargetAllocation[] = [];
    const sellCandidates = new Map<SecurityCode, TargetIntent>();
    const buyMap = new Map<SecurityCode, TargetIntent>();

    for (const intent of input.alphaIntents) {
      if (isSellOrExitIntent(intent)) {
        const existing = sellCandidates.get(intent.securityCode);
        if (
          !existing ||
          (intent.urgentRiskCut && !existing.urgentRiskCut) ||
          (intent.priorityScore ?? 0) > (existing.priorityScore ?? 0)
        ) {
          sellCandidates.set(intent.securityCode, intent);
        }
        continue;
      }

      if (isBuyOrPositiveIntent(intent)) {
        if (input.currentHeldCodes.has(intent.securityCode)) {
          continue;
        }
        if (input.buyableMask.get(intent.securityCode) !== true) {
          continue;
        }
        buyMap.set(
          intent.securityCode,
          pickStrongerBuyIntent(buyMap.get(intent.securityCode), intent),
        );
      }
    }

    for (const [securityCode, sellIntent] of sellCandidates) {
      if (
        sellIntent.urgentRiskCut ||
        input.currentHeldCodes.has(securityCode)
      ) {
        const lockedMin = input.lockedMinWeights.get(securityCode) ?? 0;
        allocations.push(
          Object.freeze({
            strategyId: input.strategyId,
            securityCode,
            mode: this.outputMode,
            targetWeight: lockedMin > 0 ? lockedMin : 0,
            priorityScore:
              sellIntent.priorityScore ??
              (sellIntent.urgentRiskCut ? 1_000_000 : 0),
            ...(sellIntent.entryAnchors !== undefined
              ? { entryAnchors: sellIntent.entryAnchors }
              : {}),
            ...(resolveOriginPluginId(sellIntent) !== undefined
              ? { originPluginId: resolveOriginPluginId(sellIntent) }
              : {}),
            ...(sellIntent.reason !== undefined
              ? { reason: sellIntent.reason }
              : {}),
          }),
        );
      }
    }

    const themeCounts = new Map<string, number>();
    for (const heldCode of input.currentHeldCodes) {
      const theme = this.themeResolver?.(heldCode, input.slice);
      if (theme !== undefined) {
        themeCounts.set(theme, (themeCounts.get(theme) ?? 0) + 1);
      }
    }

    const sortedBuyCandidates = [...buyMap.values()].sort((a, b) => {
      const scoreDiff = (b.priorityScore ?? 0) - (a.priorityScore ?? 0);
      if (scoreDiff !== 0) {
        return scoreDiff;
      }
      return a.securityCode.localeCompare(b.securityCode);
    });

    let availableSlots = Math.max(
      0,
      this.maxSlots - input.currentHeldCodes.size,
    );

    if (
      availableSlots === 0 &&
      this.slotPreemptionPolicy === 'REPLACE_WEAKEST' &&
      this.replacementCandidateSelector &&
      sortedBuyCandidates.length > 0 &&
      input.grossExposureCap > WEIGHT_EPSILON
    ) {
      const replacedCodes = this.replacementCandidateSelector({
        optimizerInput: input,
        buyCandidates: Object.freeze([...sortedBuyCandidates]),
        themeCounts: new Map(themeCounts),
        maxSlots: this.maxSlots,
        maxSlotsPerTheme: this.maxSlotsPerTheme,
      });
      for (const replacedCode of replacedCodes) {
        if (!input.currentHeldCodes.has(replacedCode)) {
          continue;
        }
        if ((input.lockedMinWeights.get(replacedCode) ?? 0) > WEIGHT_EPSILON) {
          continue;
        }
        if (sellCandidates.has(replacedCode)) {
          continue;
        }
        const replacedTheme = this.themeResolver?.(replacedCode, input.slice);
        if (replacedTheme !== undefined) {
          const prevCount = themeCounts.get(replacedTheme) ?? 0;
          if (prevCount > 0) {
            themeCounts.set(replacedTheme, prevCount - 1);
          }
        }
        availableSlots += 1;
        allocations.push(
          Object.freeze({
            strategyId: input.strategyId,
            securityCode: replacedCode,
            mode: this.outputMode,
            targetWeight: 0,
            priorityScore: 0,
            reason: 'replaced_by_stronger_cta',
          }),
        );
      }
    }

    if (availableSlots <= 0 || input.grossExposureCap <= WEIGHT_EPSILON) {
      return sortTargetAllocationsDeterministic(allocations);
    }

    const selected: TargetIntent[] = [];
    for (const candidate of sortedBuyCandidates) {
      if (selected.length >= availableSlots) {
        break;
      }
      const theme = this.themeResolver?.(candidate.securityCode, input.slice);
      if (theme !== undefined && this.maxSlotsPerTheme !== undefined) {
        const currentThemeCount = themeCounts.get(theme) ?? 0;
        if (currentThemeCount >= this.maxSlotsPerTheme) {
          continue;
        }
        themeCounts.set(theme, currentThemeCount + 1);
      }
      selected.push(candidate);
    }

    if (selected.length === 0) {
      return sortTargetAllocationsDeterministic(allocations);
    }

    const slotBudget =
      input.grossExposureCap * (selected.length / this.maxSlots);
    const weightItems: ConstrainedWeightItem[] = selected.map((candidate) => {
      const explicitCap = this.assetWeightCaps.get(candidate.securityCode) ?? 1;
      const upperBound = Math.min(this.maxWeightPerAsset ?? 1, explicitCap);
      const score = resolveAssetScore(
        candidate.securityCode,
        input.slice,
        this.weightingScheme,
        this.volatilityResolver,
        this.volatilityKey,
      );
      return {
        code: candidate.securityCode,
        score,
        lowerBound: 0,
        upperBound,
      };
    });

    const solvedWeights = solveConstrainedWeights(weightItems, slotBudget);

    for (const candidate of selected) {
      const baseWeight = solvedWeights.get(candidate.securityCode) ?? 0;
      const weightMultiplier =
        candidate.targetWeight !== undefined &&
        Number.isFinite(candidate.targetWeight) &&
        candidate.targetWeight > 0 &&
        candidate.targetWeight < 1
          ? candidate.targetWeight
          : 1;
      const weight = baseWeight * weightMultiplier;
      if (weight <= WEIGHT_EPSILON) {
        continue;
      }
      allocations.push(
        Object.freeze({
          strategyId: input.strategyId,
          securityCode: candidate.securityCode,
          mode: this.outputMode,
          targetWeight: weight,
          priorityScore: candidate.priorityScore ?? 0,
          ...(candidate.entryAnchors !== undefined
            ? { entryAnchors: candidate.entryAnchors }
            : {}),
          ...(resolveOriginPluginId(candidate) !== undefined
            ? { originPluginId: resolveOriginPluginId(candidate) }
            : {}),
          ...(candidate.reason !== undefined
            ? { reason: candidate.reason }
            : {}),
        }),
      );
    }

    return sortTargetAllocationsDeterministic(allocations);
  }
}
