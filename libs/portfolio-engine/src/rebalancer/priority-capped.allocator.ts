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
  assertValidCashShortfallPolicy,
  assertValidLotSize,
  assertValidRatioInRange,
  normalizeLotSizeBySecurity,
  planBucketedBuyOrders,
  planConsolidatedSellOrders,
  type EquityWeightBase,
} from './rebalancer-shared';

export interface PriorityCappedAllocatorOptions {
  /** 现金不足时的默认处理策略，默认 `PRIORITY_TRUNCATE`（按 `priorityScore` 降序买满高优标的，放弃尾部弱信号）。 */
  readonly cashShortfallPolicy?: CashShortfallPolicy;
  /** 最小整手单位，默认 `100`。 */
  readonly lotSize?: number;
  /** 按标的覆写最小整手单位（例如 `000001.SH` 配 `1`，ETF 配 `100`）。 */
  readonly lotSizeBySecurity?:
    | SecurityLotSizeMap
    | Readonly<Record<string, number>>;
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
  private readonly lotSizeBySecurity: SecurityLotSizeMap;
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
    this.lotSizeBySecurity = normalizeLotSizeBySecurity(
      options.lotSizeBySecurity,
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
    return planConsolidatedSellOrders({
      input,
      lotSize: this.lotSize,
      lotSizeBySecurity: this.lotSizeBySecurity,
      allowFractionalShares: this.allowFractionalShares,
      weightBase: this.weightBase,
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
        decision,
        currentShares,
        targetValueLi,
        currentValueLi,
      }) => {
        if (
          decision.mode === 'EVENT' &&
          !this.allowPyramiding &&
          currentShares > 0
        ) {
          return null;
        }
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
        return rawBudgetLi;
      },
    });
  }
}
