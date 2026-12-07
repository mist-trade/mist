import {
  type PortfolioOptimizer,
  type PortfolioOptimizerInput,
  type SecurityCode,
  type TargetAllocation,
  type TargetIntent,
} from '../contracts/types';
import {
  isBuyOrPositiveIntent,
  isSellOrExitIntent,
  resolveOriginPluginId,
  sortTargetAllocationsDeterministic,
  validateOptimizerInput,
} from './optimizer-shared';

export interface PassThroughEventOptimizerOptions {
  /**
   * 同日同标的多插件撞车时的显式优先级顺序（数组越靠前优先级越高）。
   * 典型配置：`['plugin.tactical.cyc-breakthrough', 'plugin.tactical.cys-rapid-swing']`
   * （替代原脚本 `canCyc ? CYC : CYS` 硬编码）。
   */
  readonly pluginPriority?: readonly string[];
}

/**
 * `[3B]` 形态 A（单标的纯时序 CTA，如 `cys-cyc-dual-core v2.0`）内置优化器：
 *
 * - 零权重换算直通 `mode: 'EVENT'`；
 * - 买入意图强校验 `buyableMask.get(securityCode) === true`；
 * - 同日同标的多插件撞车时：优先安全方向（`urgentRiskCut > SELL/EXIT > BUY`），
 *   同向按配置的 `pluginPriority`（未配置则按 `priorityScore DESC`、`originPluginId ASC`）确定性裁决；
 * - `EVENT` 语义下未出现在输出列表中的已持仓标的保持不动（`HOLD`），绝不因无新信号误清仓。
 */
export class PassThroughEventOptimizer implements PortfolioOptimizer {
  private readonly pluginRankMap = new Map<string, number>();

  constructor(options: PassThroughEventOptimizerOptions = {}) {
    if (options.pluginPriority) {
      options.pluginPriority.forEach((pluginId, idx) => {
        if (!this.pluginRankMap.has(pluginId)) {
          this.pluginRankMap.set(pluginId, idx);
        }
      });
    }
  }

  optimize(input: PortfolioOptimizerInput): readonly TargetAllocation[] {
    validateOptimizerInput(input);

    const grouped = new Map<SecurityCode, TargetIntent[]>();
    for (const intent of input.alphaIntents) {
      if (!isSellOrExitIntent(intent) && !isBuyOrPositiveIntent(intent)) {
        continue;
      }
      const list = grouped.get(intent.securityCode) ?? [];
      list.push(intent);
      grouped.set(intent.securityCode, list);
    }

    const allocations: TargetAllocation[] = [];
    for (const [securityCode, intents] of grouped) {
      const winner = this.pickWinningIntent(intents);
      if (isSellOrExitIntent(winner)) {
        allocations.push(
          Object.freeze({
            strategyId: input.strategyId,
            securityCode,
            mode: 'EVENT',
            targetWeight: 0,
            priorityScore:
              winner.priorityScore ?? (winner.urgentRiskCut ? 1_000_000 : 0),
            ...(winner.entryAnchors !== undefined
              ? { entryAnchors: winner.entryAnchors }
              : {}),
            ...(resolveOriginPluginId(winner) !== undefined
              ? { originPluginId: resolveOriginPluginId(winner) }
              : {}),
            ...(winner.reason !== undefined ? { reason: winner.reason } : {}),
          }),
        );
        continue;
      }

      if (input.buyableMask.get(securityCode) !== true) {
        continue;
      }
      if (
        input.grossExposureCap <= 0 &&
        !input.currentHeldCodes.has(securityCode)
      ) {
        continue;
      }

      const rawWeight = winner.targetWeight ?? 1.0;
      const targetWeight =
        input.grossExposureCap < 1
          ? Math.min(rawWeight, input.grossExposureCap)
          : rawWeight;
      if (targetWeight <= 0) {
        continue;
      }

      allocations.push(
        Object.freeze({
          strategyId: input.strategyId,
          securityCode,
          mode: 'EVENT',
          targetWeight,
          priorityScore: winner.priorityScore ?? 0,
          ...(winner.entryAnchors !== undefined
            ? { entryAnchors: winner.entryAnchors }
            : {}),
          ...(resolveOriginPluginId(winner) !== undefined
            ? { originPluginId: resolveOriginPluginId(winner) }
            : {}),
          ...(winner.reason !== undefined ? { reason: winner.reason } : {}),
        }),
      );
    }

    return sortTargetAllocationsDeterministic(allocations);
  }

  private pickWinningIntent(intents: readonly TargetIntent[]): TargetIntent {
    const sorted = [...intents].sort((a, b) => {
      const urgentDiff = (b.urgentRiskCut ? 1 : 0) - (a.urgentRiskCut ? 1 : 0);
      if (urgentDiff !== 0) {
        return urgentDiff;
      }

      const sellDiff =
        (isSellOrExitIntent(b) ? 1 : 0) - (isSellOrExitIntent(a) ? 1 : 0);
      if (sellDiff !== 0) {
        return sellDiff;
      }

      const pluginA = resolveOriginPluginId(a);
      const pluginB = resolveOriginPluginId(b);
      const rankA =
        pluginA !== undefined && this.pluginRankMap.has(pluginA)
          ? this.pluginRankMap.get(pluginA)!
          : Number.MAX_SAFE_INTEGER;
      const rankB =
        pluginB !== undefined && this.pluginRankMap.has(pluginB)
          ? this.pluginRankMap.get(pluginB)!
          : Number.MAX_SAFE_INTEGER;
      if (rankA !== rankB) {
        return rankA - rankB;
      }

      const scoreDiff = (b.priorityScore ?? 0) - (a.priorityScore ?? 0);
      if (scoreDiff !== 0) {
        return scoreDiff;
      }

      return (pluginA ?? '').localeCompare(pluginB ?? '');
    });

    return sorted[0];
  }
}
