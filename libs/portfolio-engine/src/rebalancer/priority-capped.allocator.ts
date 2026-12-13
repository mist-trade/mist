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

export interface PriorityCappedAllocatorOptions {
  /** 现金不足时的默认处理策略，默认 `PRIORITY_TRUNCATE`（按 `priorityScore` 降序买满高优标的，放弃尾部弱信号）。 */
  readonly cashShortfallPolicy?: CashShortfallPolicy;
  /** 最小整手单位，默认 `100`。 */
  readonly lotSize?: number;
  /** 是否允许不足 100 股的单位份额，默认 `false`。 */
  readonly allowFractionalShares?: boolean;
  /** 可用现金预留比例 `(0, 1]`，默认 `1.0`。 */
  readonly cashBufferRatio?: number;
  /** 单笔订单可选最大名义金额上限（整数厘）。 */
  readonly maxNotionalPerOrderLi?: Li;
  /** 预估买入成本时计入的滑点比例，默认 `0`。 */
  readonly slippageRatio?: number;
  /** 预估买入成本时是否计提交易规费，默认 `true`。 */
  readonly feeEnabled?: boolean;
  readonly feeConfig?: FeeConfigLi;
  /** `EVENT` 模式下对已持仓标的再次收到正向信号时是否允许加仓，默认 `false`。 */
  readonly allowPyramiding?: boolean;
  /** 权重基准口径：`AUTO` / `PORTFOLIO_EQUITY` / `STRATEGY_EQUITY`。 */
  readonly weightBase?: EquityWeightBase;
}

/**
 * `[5/7]` 多 CTA 并发 / 行业+宏观混合漏斗优先级分配器（`PriorityCappedAllocator`）：
 *
 * - 严格两阶段真现金：先经 `planSellOrders()` 汇总卖单，在 `[6]` 结算后再基于 `ledgerAfterSells` 真实可用现金规划买单；
 * - 默认 `cashShortfallPolicy = 'PRIORITY_TRUNCATE'`：现金不足时按 `priorityScore` 降序依次买满高优标的，
 *   截断放弃尾部弱信号，保证单票仓位厚度。
 */
export class PriorityCappedAllocator implements PortfolioRebalancer {
  readonly cashShortfallPolicy: CashShortfallPolicy;
  private readonly lotSize: number;
  private readonly allowFractionalShares: boolean;
  private readonly cashBufferRatio: number;
  private readonly maxNotionalPerOrderLi?: Li;
  private readonly slippageRatio: number;
  private readonly feeEnabled: boolean;
  private readonly feeConfig?: FeeConfigLi;
  private readonly allowPyramiding: boolean;
  private readonly weightBase: EquityWeightBase;

  constructor(options: PriorityCappedAllocatorOptions = {}) {
    this.cashShortfallPolicy = assertValidCashShortfallPolicy(
      options.cashShortfallPolicy ?? 'PRIORITY_TRUNCATE',
    );
    this.lotSize = assertValidLotSize(
      options.lotSize ?? DEFAULT_REBALANCER_LOT_SIZE,
    );
    this.allowFractionalShares = options.allowFractionalShares === true;
    this.cashBufferRatio = assertValidRatioInRange(
      options.cashBufferRatio ?? 1.0,
      'cashBufferRatio',
      1e-9,
      1,
    );
    if (options.maxNotionalPerOrderLi !== undefined) {
      if (
        typeof options.maxNotionalPerOrderLi !== 'bigint' ||
        options.maxNotionalPerOrderLi <= 0n
      ) {
        throw new InvalidRebalancerConfigError(
          `maxNotionalPerOrderLi must be a positive bigint, got ${String(options.maxNotionalPerOrderLi)}`,
        );
      }
      this.maxNotionalPerOrderLi = options.maxNotionalPerOrderLi;
    }
    this.slippageRatio = assertValidRatioInRange(
      options.slippageRatio ?? 0,
      'slippageRatio',
      0,
      0.5,
    );
    this.feeEnabled = options.feeEnabled !== false;
    this.feeConfig = options.feeConfig;
    this.allowPyramiding = options.allowPyramiding === true;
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
        rebalanceToleranceWeight: 0,
        rebalanceToleranceLi: 0n,
        allowWeightTrim: true,
        assumePostDayCloseUnlocked: input.assumePostDayCloseUnlocked,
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

      const logical = input.ledgerAfterSells.logicalPositions.get(
        decision.encodedKey,
      );
      const currentShares =
        logical && logical.lifecycleState === 'OPENED' ? logical.shares : 0;

      if (
        decision.mode === 'EVENT' &&
        !this.allowPyramiding &&
        currentShares > 0
      ) {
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

      const targetValueLi = applyRatioLi(equityBaseLi, targetWeight);
      const currentValueLi = refPriceLi * BigInt(currentShares);
      let rawBudgetLi =
        decision.mode === 'EVENT'
          ? targetValueLi
          : targetValueLi > currentValueLi
            ? targetValueLi - currentValueLi
            : 0n;

      if (
        this.maxNotionalPerOrderLi !== undefined &&
        rawBudgetLi > this.maxNotionalPerOrderLi
      ) {
        rawBudgetLi = this.maxNotionalPerOrderLi;
      }
      if (rawBudgetLi <= 0n) {
        continue;
      }

      const fillPriceLi = estimateBuyFillPriceLi(
        refPriceLi,
        this.slippageRatio,
      );
      const desiredShares = floorSharesToLot(
        Number(rawBudgetLi / fillPriceLi),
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
