import type { FeeConfigLi, Li } from '@app/strategy';
import type {
  CashShortfallPolicy,
  OrderRequest,
  PlanBuyOrdersInput,
  PlanSellOrdersInput,
  PortfolioRebalancer,
  SecurityLotSizeMap,
} from '../contracts/types';
import { InvalidRebalancerConfigError } from '../portfolio-engine.errors';
import {
  DEFAULT_REBALANCER_LOT_SIZE,
  REBALANCER_WEIGHT_EPSILON,
  assertValidCashShortfallPolicy,
  assertValidLotSize,
  assertValidRatioInRange,
  normalizeLotSizeBySecurity,
  planBucketedBuyOrders,
  planConsolidatedSellOrders,
  resolveEffectiveRebalanceToleranceWeight,
  type EquityWeightBase,
} from './rebalancer-shared';

export interface TargetWeightDiffRebalancerOptions {
  /** 现金不足时的默认处理策略，默认 `PRO_RATA_SCALE`（等比缩容全部买单，不足 100 股跳过留现金）。 */
  readonly cashShortfallPolicy?: CashShortfallPolicy;
  /** 最小整手单位，默认 `100`。 */
  readonly lotSize?: number;
  /** 按标的覆写最小整手单位（例如 `000001.SH` 配 `1`，ETF 配 `100`）。 */
  readonly lotSizeBySecurity?:
    | SecurityLotSizeMap
    | Readonly<Record<string, number>>;
  /** 是否允许不足 100 股的单位份额，默认 `false`。 */
  readonly allowFractionalShares?: boolean;
  /** 再平衡权重缓冲容忍带 `[0, 1]`（例如 `0.02` 表示权重差 `<= 2%` 不调仓；清仓与 `RISK_EXIT` 始终绕过容忍带）。 */
  readonly rebalanceToleranceWeight?: number;
  /** 可选相对容忍比例 `(0, 1]`；当同时存在持仓（`currentShares > 0`）与正目标权重（`targetWeight > 0`）时，有效容忍带取 `Math.min(rebalanceToleranceWeight, rebalanceToleranceRelativeRatio * targetWeight)`。 */
  readonly rebalanceToleranceRelativeRatio?: number;
  /** 可选最小调仓金额阈值（整数厘）；清仓与 `RISK_EXIT` 始终绕过。 */
  readonly rebalanceToleranceLi?: Li;
  /** 是否在空仓建仓（`currentShares === 0 && targetWeight > 0`）时绕过容忍带，默认 `false`。 */
  readonly bypassToleranceOnEntry?: boolean;
  /** 可用现金预留比例 `(0, 1]`，默认 `1.0`。 */
  readonly cashBufferRatio?: number;
  /** 预估买入成本时计入的滑点比例，默认 `0`。 */
  readonly slippageRatio?: number;
  /** 预估买入成本时是否计提交易规费，默认 `true`。 */
  readonly feeEnabled?: boolean;
  readonly feeConfig?: FeeConfigLi;
  /** 权重基准口径：`AUTO`（共享池按总净值、独立池按策略净值）/ `PORTFOLIO_EQUITY` / `STRATEGY_EQUITY`。 */
  readonly weightBase?: EquityWeightBase;
}

/**
 * `[5/7]` 纯截面 / 目标权重差值调仓器（`TargetWeightDiffRebalancer`）：
 *
 * - 严格两阶段真现金：`planSellOrders()` 仅算卖单/减仓单，严禁提前按预计回款算买单；
 * - 支持权重/金额再平衡缓冲容忍带（清仓与风控出场始终无条件执行）与 100 股/手向下取整；
 * - 现金不足时默认按 `PRO_RATA_SCALE` 基于 `ledgerAfterSells` 真实可用现金等比缩容全部买单，
 *   缩容后不足 100 股自动跳过留现金。
 */
export class TargetWeightDiffRebalancer implements PortfolioRebalancer {
  readonly cashShortfallPolicy: CashShortfallPolicy;
  private readonly lotSize: number;
  private readonly lotSizeBySecurity: SecurityLotSizeMap;
  private readonly allowFractionalShares: boolean;
  private readonly rebalanceToleranceWeight: number;
  private readonly rebalanceToleranceRelativeRatio?: number;
  private readonly rebalanceToleranceLi: Li;
  private readonly bypassToleranceOnEntry: boolean;
  private readonly cashBufferRatio: number;
  private readonly slippageRatio: number;
  private readonly feeEnabled: boolean;
  private readonly feeConfig?: FeeConfigLi;
  private readonly weightBase: EquityWeightBase;

  constructor(options: TargetWeightDiffRebalancerOptions = {}) {
    this.cashShortfallPolicy = assertValidCashShortfallPolicy(
      options.cashShortfallPolicy ?? 'PRO_RATA_SCALE',
    );
    this.lotSize = assertValidLotSize(
      options.lotSize ?? DEFAULT_REBALANCER_LOT_SIZE,
    );
    this.lotSizeBySecurity = normalizeLotSizeBySecurity(
      options.lotSizeBySecurity,
    );
    this.allowFractionalShares = options.allowFractionalShares === true;
    this.rebalanceToleranceWeight = assertValidRatioInRange(
      options.rebalanceToleranceWeight ?? 0,
      'rebalanceToleranceWeight',
      0,
      1,
    );
    if (options.rebalanceToleranceRelativeRatio !== undefined) {
      const rel = options.rebalanceToleranceRelativeRatio;
      if (
        typeof rel !== 'number' ||
        !Number.isFinite(rel) ||
        rel <= 0 ||
        rel > 1
      ) {
        throw new InvalidRebalancerConfigError(
          `rebalanceToleranceRelativeRatio must be finite in (0, 1], got ${String(rel)}`,
        );
      }
      this.rebalanceToleranceRelativeRatio = rel;
    }
    const tolLi = options.rebalanceToleranceLi ?? 0n;
    if (typeof tolLi !== 'bigint' || tolLi < 0n) {
      throw new InvalidRebalancerConfigError(
        `rebalanceToleranceLi must be a non-negative bigint, got ${String(tolLi)}`,
      );
    }
    this.rebalanceToleranceLi = tolLi;
    this.bypassToleranceOnEntry = options.bypassToleranceOnEntry === true;
    this.cashBufferRatio = assertValidRatioInRange(
      options.cashBufferRatio ?? 1.0,
      'cashBufferRatio',
      1e-9,
      1,
    );
    this.slippageRatio = assertValidRatioInRange(
      options.slippageRatio ?? 0,
      'slippageRatio',
      0,
      0.5,
    );
    this.feeEnabled = options.feeEnabled !== false;
    this.feeConfig = options.feeConfig;
    this.weightBase = options.weightBase ?? 'AUTO';
  }

  planSellOrders(input: PlanSellOrdersInput): readonly OrderRequest[] {
    return planConsolidatedSellOrders({
      input,
      lotSize: this.lotSize,
      lotSizeBySecurity: this.lotSizeBySecurity,
      allowFractionalShares: this.allowFractionalShares,
      weightBase: this.weightBase,
      rebalanceToleranceWeight: this.rebalanceToleranceWeight,
      rebalanceToleranceRelativeRatio: this.rebalanceToleranceRelativeRatio,
      rebalanceToleranceLi: this.rebalanceToleranceLi,
    });
  }

  planBuyOrders(input: PlanBuyOrdersInput): readonly OrderRequest[] {
    return planBucketedBuyOrders({
      input,
      cashShortfallPolicy: this.cashShortfallPolicy,
      lotSize: this.lotSize,
      lotSizeBySecurity: this.lotSizeBySecurity,
      allowFractionalShares: this.allowFractionalShares,
      cashBufferRatio: this.cashBufferRatio,
      slippageRatio: this.slippageRatio,
      feeEnabled: this.feeEnabled,
      feeConfig: this.feeConfig,
      weightBase: this.weightBase,
      resolveRawBudgetLi: ({
        currentShares,
        equityBaseLi,
        targetWeight,
        targetValueLi,
        currentValueLi,
      }) => {
        if (targetValueLi <= currentValueLi) {
          return null;
        }
        const diffValueLi = targetValueLi - currentValueLi;
        const bypassTolerance =
          this.bypassToleranceOnEntry &&
          currentShares === 0 &&
          targetWeight > 0;
        if (!bypassTolerance) {
          const currentWeight = Number(currentValueLi) / Number(equityBaseLi);
          const effectiveToleranceWeight =
            resolveEffectiveRebalanceToleranceWeight({
              absTol: this.rebalanceToleranceWeight,
              relativeRatio: this.rebalanceToleranceRelativeRatio,
              targetWeight,
              currentShares,
            });
          if (
            effectiveToleranceWeight > 0 &&
            targetWeight - currentWeight <=
              effectiveToleranceWeight + REBALANCER_WEIGHT_EPSILON
          ) {
            return null;
          }
          if (
            this.rebalanceToleranceLi > 0n &&
            diffValueLi <= this.rebalanceToleranceLi
          ) {
            return null;
          }
        }
        return diffValueLi;
      },
    });
  }
}
