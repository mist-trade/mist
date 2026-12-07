import { applyRatioLi, type FeeConfigLi, type Li } from '@app/strategy';
import type {
  CashShortfallPolicy,
  OrderRequest,
  PlanBuyOrdersInput,
  PlanSellOrdersInput,
  PortfolioRebalancer,
  StrategyId,
} from '../contracts/types';
import { InvalidRebalancerConfigError } from '../portfolio-engine.errors';
import {
  DEFAULT_REBALANCER_LOT_SIZE,
  REBALANCER_WEIGHT_EPSILON,
  allocateBuyCandidatesWithinRealCash,
  assertValidCashShortfallPolicy,
  assertValidLotSize,
  assertValidRatioInRange,
  buildSellOrderFromDecision,
  compareOrderRequestsDeterministic,
  computeBuyOrderTotalCostLi,
  consolidateIntentsByKey,
  estimateBuyFillPriceLi,
  floorSharesToLot,
  resolveCashBucketKeyForSnapshot,
  resolveEquityBaseLi,
  resolveMarkPriceLi,
  type BuySizingCandidate,
  type EquityWeightBase,
} from './rebalancer-shared';

export interface TargetWeightDiffRebalancerOptions {
  /** 现金不足时的默认处理策略，默认 `PRO_RATA_SCALE`（等比缩容全部买单，不足 100 股跳过留现金）。 */
  readonly cashShortfallPolicy?: CashShortfallPolicy;
  /** 最小整手单位，默认 `100`。 */
  readonly lotSize?: number;
  /** 是否允许不足 100 股的单位份额，默认 `false`。 */
  readonly allowFractionalShares?: boolean;
  /** 再平衡权重缓冲容忍带 `[0, 1]`（例如 `0.02` 表示权重差 `<= 2%` 不调仓；清仓与 `RISK_EXIT` 始终绕过容忍带）。 */
  readonly rebalanceToleranceWeight?: number;
  /** 可选最小调仓金额阈值（整数厘）；清仓与 `RISK_EXIT` 始终绕过。 */
  readonly rebalanceToleranceLi?: Li;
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
  private readonly allowFractionalShares: boolean;
  private readonly rebalanceToleranceWeight: number;
  private readonly rebalanceToleranceLi: Li;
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
    this.allowFractionalShares = options.allowFractionalShares === true;
    this.rebalanceToleranceWeight = assertValidRatioInRange(
      options.rebalanceToleranceWeight ?? 0,
      'rebalanceToleranceWeight',
      0,
      1,
    );
    const tolLi = options.rebalanceToleranceLi ?? 0n;
    if (typeof tolLi !== 'bigint' || tolLi < 0n) {
      throw new InvalidRebalancerConfigError(
        `rebalanceToleranceLi must be a non-negative bigint, got ${String(tolLi)}`,
      );
    }
    this.rebalanceToleranceLi = tolLi;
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
    const decisions = consolidateIntentsByKey(
      input.slice,
      input.finalIntents,
      input.ledger,
    );

    const sellOrders: OrderRequest[] = [];
    for (const decision of decisions) {
      const order = buildSellOrderFromDecision({
        decision,
        slice: input.slice,
        ledger: input.ledger,
        lotSize: this.lotSize,
        allowFractionalShares: this.allowFractionalShares,
        weightBase: this.weightBase,
        rebalanceToleranceWeight: this.rebalanceToleranceWeight,
        rebalanceToleranceLi: this.rebalanceToleranceLi,
        allowWeightTrim: true,
      });
      if (order !== null) {
        sellOrders.push(order);
      }
    }

    sellOrders.sort(compareOrderRequestsDeterministic);
    return Object.freeze(sellOrders);
  }

  planBuyOrders(input: PlanBuyOrdersInput): readonly OrderRequest[] {
    const decisions = consolidateIntentsByKey(
      input.slice,
      input.finalIntents,
      input.ledgerAfterSells,
    );

    const candidatesByBucket = new Map<StrategyId, BuySizingCandidate[]>();
    const availableCashByBucket = new Map<StrategyId, Li>();

    for (const decision of decisions) {
      if (decision.kind !== 'POSITIVE') {
        continue;
      }
      const targetWeight = decision.targetWeight ?? 0;
      if (targetWeight <= REBALANCER_WEIGHT_EPSILON) {
        continue;
      }

      const refPriceLi = resolveMarkPriceLi(
        decision.securityCode,
        input.slice,
        input.ledgerAfterSells,
      );
      if (refPriceLi <= 0n) {
        continue;
      }

      const equityBaseLi = resolveEquityBaseLi(
        decision.strategyId,
        input.slice,
        input.ledgerAfterSells,
        this.weightBase,
      );
      if (equityBaseLi <= 0n) {
        continue;
      }

      const logical = input.ledgerAfterSells.logicalPositions.get(
        decision.encodedKey,
      );
      const currentShares =
        logical && logical.lifecycleState === 'OPENED' ? logical.shares : 0;
      const currentValueLi = refPriceLi * BigInt(currentShares);
      const targetValueLi = applyRatioLi(equityBaseLi, targetWeight);

      if (targetValueLi <= currentValueLi) {
        continue;
      }

      const currentWeight = Number(currentValueLi) / Number(equityBaseLi);
      if (
        this.rebalanceToleranceWeight > 0 &&
        targetWeight - currentWeight <=
          this.rebalanceToleranceWeight + REBALANCER_WEIGHT_EPSILON
      ) {
        continue;
      }

      const diffValueLi = targetValueLi - currentValueLi;
      if (
        this.rebalanceToleranceLi > 0n &&
        diffValueLi <= this.rebalanceToleranceLi
      ) {
        continue;
      }

      const fillPriceLi = estimateBuyFillPriceLi(
        refPriceLi,
        this.slippageRatio,
      );
      const desiredShares = floorSharesToLot(
        Number(diffValueLi / fillPriceLi),
        this.lotSize,
        this.allowFractionalShares,
      );
      if (desiredShares <= 0) {
        continue;
      }

      const requiredCostLi = computeBuyOrderTotalCostLi({
        shares: desiredShares,
        fillPriceLi,
        securityCode: decision.securityCode,
        feeEnabled: this.feeEnabled,
        feeConfig: this.feeConfig,
      });

      const { bucketKey, availableCashLi } = resolveCashBucketKeyForSnapshot(
        decision.strategyId,
        input.ledgerAfterSells,
      );
      availableCashByBucket.set(bucketKey, availableCashLi);

      const list = candidatesByBucket.get(bucketKey) ?? [];
      list.push({
        strategyId: decision.strategyId,
        securityCode: decision.securityCode,
        cashBucketKey: bucketKey,
        desiredShares,
        fillPriceLi,
        requiredCostLi,
        priorityScore: decision.priorityScore,
        entryAnchors: decision.entryAnchors,
        reason: decision.reason,
      });
      candidatesByBucket.set(bucketKey, list);
    }

    const allOrders: OrderRequest[] = [];
    const sortedBuckets = [...candidatesByBucket.keys()].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );

    for (const bucketKey of sortedBuckets) {
      const rawCashLi = availableCashByBucket.get(bucketKey) ?? 0n;
      const usableCashLi =
        this.cashBufferRatio < 1
          ? applyRatioLi(rawCashLi, this.cashBufferRatio)
          : rawCashLi;
      const bucketOrders = allocateBuyCandidatesWithinRealCash({
        candidates: candidatesByBucket.get(bucketKey)!,
        usableCashLi,
        policy: this.cashShortfallPolicy,
        feeOptions: {
          lotSize: this.lotSize,
          allowFractionalShares: this.allowFractionalShares,
          feeEnabled: this.feeEnabled,
          feeConfig: this.feeConfig,
        },
      });
      allOrders.push(...bucketOrders);
    }

    allOrders.sort(compareOrderRequestsDeterministic);
    return Object.freeze(allOrders);
  }
}
