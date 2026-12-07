import type { ContextKey } from '../blackboard/tick-blackboard';
import {
  type PortfolioOptimizer,
  type PortfolioOptimizerInput,
  type SecurityCode,
  type TargetAllocation,
  type TargetIntent,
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

export interface CrossSectionalWeightOptimizerOptions {
  /** 目标持仓标的数量 Top-K（正整数）。 */
  readonly topK: number;
  /** 排名滞后缓冲带：已持仓标的排名 `<= topK + rankBuffer` 时保留，默认 `0`。 */
  readonly rankBuffer?: number;
  /** 单次调仓最大换出数（可选；不传则不限制换出数量）。 */
  readonly nDrop?: number;
  /** 同赛道最多持有标的数量（可选，需配合 `themeResolver`）。 */
  readonly maxPerTheme?: number;
  /** 同赛道总权重上限 `(0, 1]`（可选，需配合 `themeResolver`）。 */
  readonly maxWeightPerTheme?: number;
  readonly themeResolver?: ThemeResolver;
  /** 加权方式：等权（默认）或波动率倒数（风险平价近似）。 */
  readonly weightingScheme?: WeightingScheme;
  readonly volatilityResolver?: VolatilityResolver;
  readonly volatilityKey?: ContextKey<number>;
  /** 全局单票权重上限 `(0, 1]`（可选）。 */
  readonly maxWeightPerAsset?: number;
  /** 分资产权重硬顶（可选）。 */
  readonly assetWeightCaps?:
    | ReadonlyMap<SecurityCode, number>
    | Readonly<Record<SecurityCode, number>>;
}

interface RankedCandidate {
  readonly code: SecurityCode;
  readonly rank: number;
  readonly intent: TargetIntent;
}

/**
 * `[3B]` 形态 B（纯截面轮动 / 风险平价）内置优化器：
 *
 * - 过滤不可买标的，按 Top-K + 排名缓冲（滞后带）+ 单次最大换出数 `nDrop` 选股；
 * - 支持等权或波动率倒数加权，叠加单票/同赛道数量与权重上限、`lockedMinWeights`
 *   （T+1/停牌不可卖底仓下界）与 `grossExposureCap`；
 * - `WEIGHT` 语义下未出现在目标组合的已持仓标的一律显式输出 `targetWeight: 0`（清仓）
 *   或缩减至其 `lockedMinWeights` 下界。
 */
export class CrossSectionalWeightOptimizer implements PortfolioOptimizer {
  private readonly topK: number;
  private readonly rankBuffer: number;
  private readonly nDrop?: number;
  private readonly maxPerTheme?: number;
  private readonly maxWeightPerTheme?: number;
  private readonly themeResolver?: ThemeResolver;
  private readonly weightingScheme: WeightingScheme;
  private readonly volatilityResolver?: VolatilityResolver;
  private readonly volatilityKey?: ContextKey<number>;
  private readonly maxWeightPerAsset?: number;
  private readonly assetWeightCaps: ReadonlyMap<SecurityCode, number>;

  constructor(options: CrossSectionalWeightOptimizerOptions) {
    if (!options || typeof options !== 'object') {
      throw new InvalidOptimizerInputError(
        'CrossSectionalWeightOptimizer options must be an object',
      );
    }
    if (!Number.isSafeInteger(options.topK) || options.topK <= 0) {
      throw new InvalidOptimizerInputError(
        `topK must be a positive safe integer, got ${String(options.topK)}`,
      );
    }
    this.topK = options.topK;

    const rankBuffer = options.rankBuffer ?? 0;
    if (!Number.isSafeInteger(rankBuffer) || rankBuffer < 0) {
      throw new InvalidOptimizerInputError(
        `rankBuffer must be a non-negative safe integer, got ${String(rankBuffer)}`,
      );
    }
    this.rankBuffer = rankBuffer;

    if (options.nDrop !== undefined) {
      if (!Number.isSafeInteger(options.nDrop) || options.nDrop < 0) {
        throw new InvalidOptimizerInputError(
          `nDrop must be a non-negative safe integer, got ${String(options.nDrop)}`,
        );
      }
      this.nDrop = options.nDrop;
    }

    if (options.maxPerTheme !== undefined) {
      if (
        !Number.isSafeInteger(options.maxPerTheme) ||
        options.maxPerTheme <= 0
      ) {
        throw new InvalidOptimizerInputError(
          `maxPerTheme must be a positive safe integer, got ${String(options.maxPerTheme)}`,
        );
      }
      this.maxPerTheme = options.maxPerTheme;
    }

    if (options.maxWeightPerTheme !== undefined) {
      if (
        !Number.isFinite(options.maxWeightPerTheme) ||
        options.maxWeightPerTheme <= 0 ||
        options.maxWeightPerTheme > 1
      ) {
        throw new InvalidOptimizerInputError(
          `maxWeightPerTheme must be in (0, 1], got ${String(options.maxWeightPerTheme)}`,
        );
      }
      this.maxWeightPerTheme = options.maxWeightPerTheme;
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
  }

  optimize(input: PortfolioOptimizerInput): readonly TargetAllocation[] {
    validateOptimizerInput(input);

    const bestIntentByCode = new Map<SecurityCode, TargetIntent>();
    const explicitExitCodes = new Set<SecurityCode>();

    for (const intent of input.alphaIntents) {
      if (isSellOrExitIntent(intent)) {
        explicitExitCodes.add(intent.securityCode);
        continue;
      }
      if (
        !isBuyOrPositiveIntent(intent) &&
        intent.priorityScore === undefined
      ) {
        continue;
      }
      const prev = bestIntentByCode.get(intent.securityCode);
      if (!prev || (intent.priorityScore ?? 0) > (prev.priorityScore ?? 0)) {
        bestIntentByCode.set(intent.securityCode, intent);
      }
    }

    // 过滤不可买标的：非持仓且 buyableMask !== true 的标的不得参与打分排序
    const eligibleIntents: TargetIntent[] = [];
    for (const [code, intent] of bestIntentByCode) {
      if (explicitExitCodes.has(code)) {
        continue;
      }
      const isHeld = input.currentHeldCodes.has(code);
      if (!isHeld && input.buyableMask.get(code) !== true) {
        continue;
      }
      eligibleIntents.push(intent);
    }

    eligibleIntents.sort((a, b) => {
      const scoreDiff = (b.priorityScore ?? 0) - (a.priorityScore ?? 0);
      if (scoreDiff !== 0) {
        return scoreDiff;
      }
      return a.securityCode.localeCompare(b.securityCode);
    });

    const rankedList: RankedCandidate[] = eligibleIntents.map(
      (intent, idx) => ({
        code: intent.securityCode,
        rank: idx + 1,
        intent,
      }),
    );
    const rankByCode = new Map<SecurityCode, RankedCandidate>(
      rankedList.map((item) => [item.code, item]),
    );

    const retainCutoff = this.topK + this.rankBuffer;
    const bufferRetained: RankedCandidate[] = [];
    const dropCandidates: { code: SecurityCode; rank: number }[] = [];

    for (const heldCode of input.currentHeldCodes) {
      const ranked = rankByCode.get(heldCode);
      if (
        ranked &&
        !explicitExitCodes.has(heldCode) &&
        ranked.rank <= retainCutoff
      ) {
        bufferRetained.push(ranked);
      } else {
        dropCandidates.push({
          code: heldCode,
          rank: ranked ? ranked.rank : Number.MAX_SAFE_INTEGER,
        });
      }
    }

    bufferRetained.sort((a, b) => a.rank - b.rank);

    // 若配置了 nDrop，从最差排名开始最多换出 nDrop 只非锁定老持仓
    const forcedKeepByNDrop = new Set<SecurityCode>();
    if (this.nDrop !== undefined && dropCandidates.length > this.nDrop) {
      const droppable = dropCandidates.filter(
        (c) =>
          !explicitExitCodes.has(c.code) &&
          (input.lockedMinWeights.get(c.code) ?? 0) <= WEIGHT_EPSILON,
      );
      if (droppable.length > this.nDrop) {
        // 最差排名的在前（待剔除）；保留排名相对靠前的超额部分
        droppable.sort((a, b) => {
          if (b.rank !== a.rank) {
            return b.rank - a.rank;
          }
          return b.code.localeCompare(a.code);
        });
        const keepFromIdx = this.nDrop;
        for (let i = keepFromIdx; i < droppable.length; i += 1) {
          forcedKeepByNDrop.add(droppable[i].code);
        }
      }
    }

    const selectedCodes = new Set<SecurityCode>();
    const themeCounts = new Map<string, number>();

    const tryAddSelected = (
      code: SecurityCode,
      enforceThemeCap: boolean,
    ): boolean => {
      if (selectedCodes.has(code)) {
        return true;
      }
      const theme = this.themeResolver?.(code, input.slice);
      if (
        enforceThemeCap &&
        theme !== undefined &&
        this.maxPerTheme !== undefined
      ) {
        const count = themeCounts.get(theme) ?? 0;
        if (count >= this.maxPerTheme) {
          return false;
        }
      }
      selectedCodes.add(code);
      if (theme !== undefined) {
        themeCounts.set(theme, (themeCounts.get(theme) ?? 0) + 1);
      }
      return true;
    };

    // 1) nDrop 限制导致不能换出的老持仓必须保留
    for (const code of forcedKeepByNDrop) {
      if (input.grossExposureCap > WEIGHT_EPSILON) {
        tryAddSelected(code, false);
      }
    }

    // 2) 排名落在 Top-K + rankBuffer 内的老持仓优先保留（不超过 topK）
    if (input.grossExposureCap > WEIGHT_EPSILON) {
      for (const candidate of bufferRetained) {
        if (selectedCodes.size >= this.topK) {
          break;
        }
        tryAddSelected(candidate.code, true);
      }
    }

    // 3) 用最高排名的可买新候选补齐至 Top-K（受同赛道个数 maxPerTheme 约束）
    if (input.grossExposureCap > WEIGHT_EPSILON) {
      for (const candidate of rankedList) {
        if (selectedCodes.size >= this.topK) {
          break;
        }
        if (selectedCodes.has(candidate.code)) {
          continue;
        }
        if (input.buyableMask.get(candidate.code) !== true) {
          continue;
        }
        tryAddSelected(candidate.code, true);
      }
    }

    // 4) 构造完整目标集合：选中标的 + 未选中但存在不可卖底仓下界的标的
    const universeCodes = new Set<SecurityCode>(selectedCodes);
    for (const [code, minW] of input.lockedMinWeights) {
      if (minW > WEIGHT_EPSILON) {
        universeCodes.add(code);
      }
    }

    const weightItems: ConstrainedWeightItem[] = [];
    for (const code of universeCodes) {
      const lowerBound = input.lockedMinWeights.get(code) ?? 0;
      const isSelected = selectedCodes.has(code);
      if (!isSelected) {
        // 落选但有不可卖底仓：下界与上界均锁死为 lockedMinWeights，释放全部可卖超额
        weightItems.push({
          code,
          score: 0,
          lowerBound,
          upperBound: lowerBound,
          theme: this.themeResolver?.(code, input.slice),
        });
        continue;
      }

      const explicitCap = this.assetWeightCaps.get(code) ?? 1;
      const rawUpper = Math.min(this.maxWeightPerAsset ?? 1, explicitCap);
      const upperBound = Math.max(lowerBound, rawUpper);
      const score = resolveAssetScore(
        code,
        input.slice,
        this.weightingScheme,
        this.volatilityResolver,
        this.volatilityKey,
      );
      weightItems.push({
        code,
        score,
        lowerBound,
        upperBound,
        theme: this.themeResolver?.(code, input.slice),
      });
    }

    const solvedWeights = solveConstrainedWeights(
      weightItems,
      input.grossExposureCap,
      this.maxWeightPerTheme,
    );

    const allocations: TargetAllocation[] = [];
    const emittedCodes = new Set<SecurityCode>();

    for (const code of universeCodes) {
      const targetWeight = solvedWeights.get(code) ?? 0;
      const ranked = rankByCode.get(code);
      const intent = ranked?.intent;
      emittedCodes.add(code);
      allocations.push(
        Object.freeze({
          strategyId: input.strategyId,
          securityCode: code,
          mode: 'WEIGHT',
          targetWeight,
          priorityScore: intent?.priorityScore ?? 0,
          ...(intent?.entryAnchors !== undefined
            ? { entryAnchors: intent.entryAnchors }
            : {}),
          ...(intent && resolveOriginPluginId(intent) !== undefined
            ? { originPluginId: resolveOriginPluginId(intent) }
            : {}),
          ...(intent?.reason !== undefined
            ? { reason: intent.reason }
            : !selectedCodes.has(code)
              ? { reason: 'locked_min_floor_only' }
              : {}),
        }),
      );
    }

    // WEIGHT 语义：未出现在目标列表中的已持仓标的显式输出 targetWeight: 0
    for (const heldCode of input.currentHeldCodes) {
      if (emittedCodes.has(heldCode)) {
        continue;
      }
      allocations.push(
        Object.freeze({
          strategyId: input.strategyId,
          securityCode: heldCode,
          mode: 'WEIGHT',
          targetWeight: 0,
          priorityScore: 0,
          reason: 'not_in_target_portfolio',
        }),
      );
    }

    return sortTargetAllocationsDeterministic(allocations);
  }
}
