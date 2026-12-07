import type { ContextKey } from '../blackboard/tick-blackboard';
import {
  assertValidSecurityCode,
  assertValidStrategyId,
  type PanelSlice,
  type PortfolioOptimizerInput,
  type SecurityCode,
  type TargetAllocation,
  type TargetIntent,
} from '../contracts/types';
import { InvalidOptimizerInputError } from '../portfolio-engine.errors';

export const WEIGHT_EPSILON = 1e-12;

export type WeightingScheme = 'EQUAL_WEIGHT' | 'INVERSE_VOLATILITY';

export type ThemeResolver = (
  securityCode: SecurityCode,
  slice: PanelSlice,
) => string | undefined;

export type VolatilityResolver = (
  securityCode: SecurityCode,
  slice: PanelSlice,
) => number | undefined;

export function resolveOriginPluginId(
  intent: TargetIntent,
): string | undefined {
  return (
    intent.originPluginId ?? intent.entryAnchors?.originPluginId ?? intent.stage
  );
}

export function normalizeAssetWeightCaps(
  caps:
    | ReadonlyMap<SecurityCode, number>
    | Readonly<Record<SecurityCode, number>>
    | undefined,
): ReadonlyMap<SecurityCode, number> {
  const result = new Map<SecurityCode, number>();
  if (!caps) {
    return result;
  }
  const entries: Iterable<[SecurityCode, number]> =
    caps instanceof Map ? caps.entries() : Object.entries(caps);
  for (const [code, cap] of entries) {
    assertValidSecurityCode(code);
    if (
      typeof cap !== 'number' ||
      !Number.isFinite(cap) ||
      cap < 0 ||
      cap > 1
    ) {
      throw new InvalidOptimizerInputError(
        `assetWeightCaps[${code}] must be a finite ratio in [0, 1], got ${String(cap)}`,
      );
    }
    result.set(code, cap);
  }
  return result;
}

export function validateOptimizerInput(input: PortfolioOptimizerInput): void {
  if (!input || typeof input !== 'object') {
    throw new InvalidOptimizerInputError(
      'PortfolioOptimizerInput must be a non-null object',
    );
  }
  assertValidStrategyId(input.strategyId);
  if (!input.slice || !input.slice.blackboard) {
    throw new InvalidOptimizerInputError(
      'PortfolioOptimizerInput.slice must contain a valid blackboard',
    );
  }
  if (
    typeof input.grossExposureCap !== 'number' ||
    !Number.isFinite(input.grossExposureCap) ||
    input.grossExposureCap < 0
  ) {
    throw new InvalidOptimizerInputError(
      `grossExposureCap must be a non-negative finite number, got ${String(input.grossExposureCap)}`,
    );
  }
  if (!Array.isArray(input.alphaIntents)) {
    throw new InvalidOptimizerInputError('alphaIntents must be an array');
  }
  for (let i = 0; i < input.alphaIntents.length; i += 1) {
    const intent = input.alphaIntents[i];
    if (!intent || typeof intent !== 'object') {
      throw new InvalidOptimizerInputError(
        `alphaIntents[${i}] must be a non-null object`,
      );
    }
    if (intent.strategyId !== input.strategyId) {
      throw new InvalidOptimizerInputError(
        `alphaIntents[${i}].strategyId mismatch: expected ${input.strategyId}, got ${intent.strategyId}`,
      );
    }
    assertValidSecurityCode(intent.securityCode);
    if (
      intent.priorityScore !== undefined &&
      !Number.isFinite(intent.priorityScore)
    ) {
      throw new InvalidOptimizerInputError(
        `alphaIntents[${i}].priorityScore must be finite, got ${String(intent.priorityScore)}`,
      );
    }
    if (
      intent.targetWeight !== undefined &&
      (!Number.isFinite(intent.targetWeight) || intent.targetWeight < 0)
    ) {
      throw new InvalidOptimizerInputError(
        `alphaIntents[${i}].targetWeight must be non-negative finite, got ${String(intent.targetWeight)}`,
      );
    }
  }
  for (const code of input.currentHeldCodes) {
    assertValidSecurityCode(code);
  }
  for (const [code, minW] of input.lockedMinWeights) {
    assertValidSecurityCode(code);
    if (typeof minW !== 'number' || !Number.isFinite(minW) || minW < 0) {
      throw new InvalidOptimizerInputError(
        `lockedMinWeights[${code}] must be a non-negative finite number, got ${String(minW)}`,
      );
    }
  }
}

export function isSellOrExitIntent(intent: TargetIntent): boolean {
  if (intent.urgentRiskCut === true) {
    return true;
  }
  if (intent.targetWeight !== undefined && intent.targetWeight <= 0) {
    return true;
  }
  if (
    intent.scaleCurrentPosition !== undefined &&
    intent.scaleCurrentPosition < 1
  ) {
    return true;
  }
  return false;
}

export function isBuyOrPositiveIntent(intent: TargetIntent): boolean {
  if (intent.urgentRiskCut === true) {
    return false;
  }
  if (intent.targetWeight !== undefined) {
    return intent.targetWeight > 0;
  }
  return false;
}

export function resolveSecurityVolatility(
  securityCode: SecurityCode,
  slice: PanelSlice,
  volatilityResolver?: VolatilityResolver,
  volatilityKey?: ContextKey<number>,
): number {
  let vol: number | undefined;
  if (volatilityResolver) {
    vol = volatilityResolver(securityCode, slice);
  }
  if (vol === undefined && volatilityKey) {
    vol = slice.blackboard.get(volatilityKey, securityCode);
  }
  if (typeof vol !== 'number' || !Number.isFinite(vol) || vol <= 0) {
    throw new InvalidOptimizerInputError(
      `INVERSE_VOLATILITY requires positive finite volatility for ${securityCode}, got ${String(vol)}`,
    );
  }
  return vol;
}

export function resolveAssetScore(
  securityCode: SecurityCode,
  slice: PanelSlice,
  weightingScheme: WeightingScheme,
  volatilityResolver?: VolatilityResolver,
  volatilityKey?: ContextKey<number>,
): number {
  if (weightingScheme === 'EQUAL_WEIGHT') {
    return 1;
  }
  const vol = resolveSecurityVolatility(
    securityCode,
    slice,
    volatilityResolver,
    volatilityKey,
  );
  return 1 / vol;
}

export interface ConstrainedWeightItem {
  readonly code: SecurityCode;
  readonly score: number;
  readonly lowerBound: number;
  readonly upperBound: number;
  readonly theme?: string;
}

/**
 * 在下界 `lowerBound`、单票上限 `upperBound`、可选同赛道总权重上限 `maxWeightPerTheme`
 * 与总暴露目标 `targetTotal` 约束下，按 `score` 比例求解水池填充权重。
 *
 * - 当 `sum(lowerBound) >= targetTotal` 时，严格保住下界（不违背 T+1 / 停牌不可卖底仓）；
 * - 否则在剩余预算内最大化按 `score` 成比例分配，且永不突破任何单票或赛道上限。
 */
export function solveConstrainedWeights(
  items: readonly ConstrainedWeightItem[],
  targetTotal: number,
  maxWeightPerTheme?: number,
): Map<SecurityCode, number> {
  const weights = new Map<SecurityCode, number>();
  if (items.length === 0) {
    return weights;
  }

  for (const item of items) {
    weights.set(item.code, item.lowerBound);
  }

  let lowerSum = 0;
  for (const item of items) {
    lowerSum += item.lowerBound;
  }
  if (targetTotal <= lowerSum + WEIGHT_EPSILON) {
    return weights;
  }

  const frozenThemes = new Set<string>();
  const activeItems = new Set<SecurityCode>(
    items
      .filter((item) => item.upperBound > item.lowerBound + WEIGHT_EPSILON)
      .map((item) => item.code),
  );

  // 至多按主题数量迭代收敛：每轮发现超限主题即冻结其权重并把余量释放给未超限主题
  const maxRounds = items.length + 2;
  for (let round = 0; round < maxRounds; round += 1) {
    let lockedAllocated = 0;
    const freeItems: ConstrainedWeightItem[] = [];
    for (const item of items) {
      if (
        !activeItems.has(item.code) ||
        (item.theme !== undefined && frozenThemes.has(item.theme))
      ) {
        lockedAllocated += weights.get(item.code)!;
      } else {
        freeItems.push(item);
      }
    }

    const remainingTarget = Math.max(0, targetTotal - lockedAllocated);
    if (freeItems.length === 0 || remainingTarget <= WEIGHT_EPSILON) {
      break;
    }

    const solvedFree = solveWaterFillingWithoutThemeCap(
      freeItems,
      remainingTarget,
    );
    for (const item of freeItems) {
      weights.set(item.code, solvedFree.get(item.code)!);
    }

    if (maxWeightPerTheme === undefined) {
      break;
    }

    const themeTotals = new Map<string, number>();
    const themeItems = new Map<string, ConstrainedWeightItem[]>();
    for (const item of freeItems) {
      if (item.theme === undefined) {
        continue;
      }
      const w = weights.get(item.code)!;
      themeTotals.set(item.theme, (themeTotals.get(item.theme) ?? 0) + w);
      const list = themeItems.get(item.theme) ?? [];
      list.push(item);
      themeItems.set(item.theme, list);
    }

    // Also include already-frozen items belonging to the same theme if any
    for (const item of items) {
      if (
        item.theme !== undefined &&
        !frozenThemes.has(item.theme) &&
        !activeItems.has(item.code)
      ) {
        themeTotals.set(
          item.theme,
          (themeTotals.get(item.theme) ?? 0) + weights.get(item.code)!,
        );
      }
    }

    let violatedTheme: string | undefined;
    let worstExcess = WEIGHT_EPSILON;
    for (const [theme, sum] of themeTotals) {
      if (sum - maxWeightPerTheme > worstExcess) {
        worstExcess = sum - maxWeightPerTheme;
        violatedTheme = theme;
      }
    }

    if (violatedTheme === undefined) {
      break;
    }

    frozenThemes.add(violatedTheme);
    const members = themeItems.get(violatedTheme) ?? [];
    let fixedThemeLower = 0;
    for (const item of items) {
      if (item.theme === violatedTheme && !activeItems.has(item.code)) {
        fixedThemeLower += weights.get(item.code)!;
      }
    }
    const membersTarget = Math.max(
      members.reduce((acc, m) => acc + m.lowerBound, 0),
      maxWeightPerTheme - fixedThemeLower,
    );
    const rescaled = solveWaterFillingWithoutThemeCap(members, membersTarget);
    for (const member of members) {
      weights.set(member.code, rescaled.get(member.code)!);
    }
  }

  return weights;
}

function solveWaterFillingWithoutThemeCap(
  items: readonly ConstrainedWeightItem[],
  targetTotal: number,
): Map<SecurityCode, number> {
  const result = new Map<SecurityCode, number>();
  let minSum = 0;
  let maxSum = 0;
  let maxRatioBound = 0;

  for (const item of items) {
    minSum += item.lowerBound;
    maxSum += item.upperBound;
    if (item.score > 0) {
      maxRatioBound = Math.max(maxRatioBound, item.upperBound / item.score);
    }
  }

  if (targetTotal <= minSum + WEIGHT_EPSILON) {
    for (const item of items) {
      result.set(item.code, item.lowerBound);
    }
    return result;
  }

  if (targetTotal >= maxSum - WEIGHT_EPSILON) {
    for (const item of items) {
      result.set(item.code, item.upperBound);
    }
    return result;
  }

  let lo = 0;
  let hi = maxRatioBound;
  for (let iter = 0; iter < 80; iter += 1) {
    const mid = (lo + hi) / 2;
    let sum = 0;
    for (const item of items) {
      const candidate = mid * item.score;
      const clamped = Math.min(
        item.upperBound,
        Math.max(item.lowerBound, candidate),
      );
      sum += clamped;
    }
    if (sum < targetTotal) {
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const lambda = (lo + hi) / 2;
  for (const item of items) {
    const clamped = Math.min(
      item.upperBound,
      Math.max(item.lowerBound, lambda * item.score),
    );
    result.set(item.code, clamped);
  }
  return result;
}

export function sortTargetAllocationsDeterministic(
  allocations: readonly TargetAllocation[],
): readonly TargetAllocation[] {
  return Object.freeze(
    [...allocations].sort((a, b) => {
      if (b.priorityScore !== a.priorityScore) {
        return b.priorityScore - a.priorityScore;
      }
      return a.securityCode.localeCompare(b.securityCode);
    }),
  );
}
