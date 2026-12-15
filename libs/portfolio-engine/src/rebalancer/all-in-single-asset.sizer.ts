import {
  TRADING_LAYER_DEFAULTS,
  createAllInWithBuffer,
  type MacroRegimeSnapshot,
} from '@app/strategy';
import { MACRO_REGIME_CONTEXT_KEY } from '../blackboard/tick-blackboard';
import type {
  CashShortfallPolicy,
  OrderRequest,
  PlanBuyOrdersInput,
  PlanSellOrdersInput,
  PortfolioRebalancer,
  SecurityLotSizeMap,
} from '../contracts/types';
import {
  DEFAULT_REBALANCER_LOT_SIZE,
  assertValidLotSize,
  assertValidRatioInRange,
  buildSellOrderFromDecision,
  compareOrderRequestsDeterministic,
  consolidateIntentsByKey,
  normalizeLotSizeBySecurity,
  resolveCashBucketKeyForSnapshot,
  resolveEffectiveLotSize,
  resolveMarkPriceLi,
  resolveSecurityLotSize,
} from './rebalancer-shared';

export interface AllInSingleAssetSizerOptions {
  /** 可用现金缓冲比例，默认 `0.95`（对齐 `createAllInWithBuffer(0.95)`）。 */
  readonly bufferRatio?: number;
  /** 最小整手单位，默认 `100`。 */
  readonly lotSize?: number;
  /** 按标的覆写最小整手单位（例如 `000001.SH` 配 `1`，ETF 配 `100`）。 */
  readonly lotSizeBySecurity?:
    | SecurityLotSizeMap
    | Readonly<Record<string, number>>;
  /** 是否允许不足 100 股的单位份额（指数净值对账场景），默认 `false`。 */
  readonly allowFractionalShares?: boolean;
  /** 可选宏观体制快照（透传至 `createAllInWithBuffer` 保留 `ELEVATED_RISK` 减半语义）。 */
  readonly macroRegime?: MacroRegimeSnapshot;
  /** 已持仓标的收到重复正向信号时是否允许加仓，默认 `false`（对齐单仓 CTA）。 */
  readonly allowPyramiding?: boolean;
}

/**
 * `[5/7]` 单标的黄金回归全仓缓冲调仓器（`AllInSingleAssetSizer`）：
 *
 * - 专为 `cys-cyc-dual-core v2.0` 等离散事件 CTA 黄金回归设计；
 * - 严禁将离散 `BUY` 强转为 `totalEquity * targetWeight` 反算股数；
 * - 买入输出 `{ kind: 'CASH_BUFFER_RATIO', bufferRatio, requestedQuantity }`
 *   （直接复用 `@app/strategy` 的 `createAllInWithBuffer(bufferRatio)`），
 *   供 `MultiAssetBroker` 在次根开盘直通 `recomputeNextBarOpenBuyQuantity()` 实现逐笔到“厘”零误差对齐。
 */
export class AllInSingleAssetSizer implements PortfolioRebalancer {
  readonly cashShortfallPolicy: CashShortfallPolicy = 'PRIORITY_TRUNCATE';
  readonly bufferRatio: number;
  private readonly lotSize: number;
  private readonly lotSizeBySecurity: SecurityLotSizeMap;
  private readonly allowFractionalShares: boolean;
  private readonly macroRegime?: MacroRegimeSnapshot;
  private readonly allowPyramiding: boolean;

  constructor(
    bufferRatioOrOptions:
      | number
      | AllInSingleAssetSizerOptions = TRADING_LAYER_DEFAULTS.DEFAULT_CASH_ALLOCATION_RATIO,
  ) {
    const options: AllInSingleAssetSizerOptions =
      typeof bufferRatioOrOptions === 'number'
        ? { bufferRatio: bufferRatioOrOptions }
        : (bufferRatioOrOptions ?? {});

    this.bufferRatio = assertValidRatioInRange(
      options.bufferRatio ??
        TRADING_LAYER_DEFAULTS.DEFAULT_CASH_ALLOCATION_RATIO,
      'bufferRatio',
      1e-9,
      1,
    );
    this.lotSize = assertValidLotSize(
      options.lotSize ?? DEFAULT_REBALANCER_LOT_SIZE,
    );
    this.lotSizeBySecurity = normalizeLotSizeBySecurity(
      options.lotSizeBySecurity,
    );
    this.allowFractionalShares = options.allowFractionalShares === true;
    this.macroRegime = options.macroRegime;
    this.allowPyramiding = options.allowPyramiding === true;
  }

  planSellOrders(input: PlanSellOrdersInput): readonly OrderRequest[] {
    const decisions = consolidateIntentsByKey(
      input.slice,
      input.finalIntents,
      input.ledger,
    );

    const sellOrders: OrderRequest[] = [];
    for (const decision of decisions) {
      if (decision.kind !== 'EXIT') {
        continue;
      }
      const securityLotSize = resolveSecurityLotSize(
        decision.securityCode,
        this.lotSize,
        input.lotSizeBySecurity,
        this.lotSizeBySecurity,
      );
      const order = buildSellOrderFromDecision({
        decision,
        slice: input.slice,
        ledger: input.ledger,
        lotSize: securityLotSize,
        allowFractionalShares: this.allowFractionalShares,
        weightBase: 'AUTO',
        rebalanceToleranceWeight: 0,
        rebalanceToleranceLi: 0n,
        allowWeightTrim: false,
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

    const positiveDecisions = decisions
      .filter((d) => d.kind === 'POSITIVE')
      .sort((a, b) => {
        const scoreDiff = b.priorityScore - a.priorityScore;
        if (scoreDiff !== 0) {
          return scoreDiff;
        }
        if (a.securityCode !== b.securityCode) {
          return a.securityCode < b.securityCode ? -1 : 1;
        }
        return a.strategyId < b.strategyId
          ? -1
          : a.strategyId > b.strategyId
            ? 1
            : 0;
      });

    const sizer = createAllInWithBuffer(this.bufferRatio);
    const remainingCashByBucket = new Map<string, bigint>();
    const buyOrders: OrderRequest[] = [];

    for (const decision of positiveDecisions) {
      const effectiveLot = resolveEffectiveLotSize(
        resolveSecurityLotSize(
          decision.securityCode,
          this.lotSize,
          input.lotSizeBySecurity,
          this.lotSizeBySecurity,
        ),
        this.allowFractionalShares,
      );
      const existingLogical = input.ledgerAfterSells.logicalPositions.get(
        decision.encodedKey,
      );
      if (
        !this.allowPyramiding &&
        existingLogical !== undefined &&
        existingLogical.lifecycleState === 'OPENED' &&
        existingLogical.shares > 0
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

      const { bucketKey, availableCashLi } = resolveCashBucketKeyForSnapshot(
        decision.strategyId,
        input.ledgerAfterSells,
      );
      const bucketCashLi = remainingCashByBucket.has(bucketKey)
        ? remainingCashByBucket.get(bucketKey)!
        : availableCashLi;
      if (bucketCashLi <= 0n) {
        continue;
      }

      const effectiveMacroRegime =
        input.slice.blackboard.get(MACRO_REGIME_CONTEXT_KEY) ??
        this.macroRegime;

      const { quantity: requestedQuantity } = sizer({
        cashLi: bucketCashLi,
        priceLi: refPriceLi,
        macroRegime: effectiveMacroRegime,
        lotSize: effectiveLot,
      });

      if (requestedQuantity <= 0) {
        continue;
      }

      const reservedNotionalLi = refPriceLi * BigInt(requestedQuantity);
      remainingCashByBucket.set(
        bucketKey,
        bucketCashLi > reservedNotionalLi
          ? bucketCashLi - reservedNotionalLi
          : 0n,
      );

      buyOrders.push(
        Object.freeze({
          strategyId: decision.strategyId,
          securityCode: decision.securityCode,
          side: 'BUY',
          sizing: Object.freeze({
            kind: 'CASH_BUFFER_RATIO' as const,
            bufferRatio: this.bufferRatio,
            requestedQuantity,
          }),
          priorityScore: decision.priorityScore,
          intentSource: decision.source,
          ...(decision.entryAnchors !== undefined
            ? { entryAnchors: decision.entryAnchors }
            : {}),
          ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
        }),
      );
    }

    buyOrders.sort(compareOrderRequestsDeterministic);
    return Object.freeze(buyOrders);
  }
}
