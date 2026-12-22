import {
  PORTFOLIO_ALERT_SIDE_BUY,
  PORTFOLIO_ALERT_SIDE_SELL,
  type PortfolioAlertSide,
} from '@app/contracts';
import {
  computeTotalPortfolioEquityLi,
  encodeStrategySecurityKey,
  resolveMarkPriceLi,
  SHARED_CASH_POOL_KEY,
  TickBlackboard,
  type BrokerExecutionMode,
  type DecisionFlowCapturedSignal,
  type OrderRequest,
  type PanelSlice,
  type PendingNextBarBatchSnapshot,
  type PlanBuyOrdersInput,
  type PlanSellOrdersInput,
  type PortfolioExitSignalEvent,
  type PortfolioLedgerSnapshot,
  type PortfolioRebalancer,
  type PortfolioStepResult,
  type SecurityCode,
  type SecurityLotSizeMap,
  type StrategyId,
  type TargetIntent,
} from '@app/portfolio-engine';
import type { StrategyBar } from '@app/market-data';
import { liToYuan } from '@app/strategy';
import {
  INTENT_SOURCE_RISK_EXIT,
  TICK_KIND_MARKET_CLOSE_1500,
} from './realtime-portfolio.constants';
import type {
  PendingBatchDiagnosticSnapshot,
  PendingIntentPreviewDiagnostic,
} from './realtime-portfolio-host.types';

const EMPTY_FROZEN_BLACKBOARD = new TickBlackboard().freeze();

export interface CapturedSellPlan {
  readonly effectiveMs: number;
  readonly rebalancer: PortfolioRebalancer;
  readonly input: PlanSellOrdersInput;
  readonly sellOrders: readonly OrderRequest[];
}

export interface StepCaptureState {
  readonly alphaSignals: DecisionFlowCapturedSignal[];
  readonly exitSignals: PortfolioExitSignalEvent[];
  readonly barCloseByKey: Map<string, number>;
  readonly sellPlans: CapturedSellPlan[];
  readonly directPlannedBuyKeys: Set<string>;
}

export interface PlannedOrderPreview {
  readonly side: PortfolioAlertSide;
  readonly estimatedShares?: number;
  readonly estimatedAmountLi?: bigint;
  readonly estimatedCapitalRatio?: number;
}

export function createStepCaptureState(): StepCaptureState {
  return {
    alphaSignals: [],
    exitSignals: [],
    barCloseByKey: new Map(),
    sellPlans: [],
    directPlannedBuyKeys: new Set(),
  };
}

/** 包装调仓器以捕获 `planSellOrders`/`planBuyOrders` 切片，供盘后预演与 G-05 诊断只读复用。 */
export function wrapRebalancerForOrderCapture(
  rebalancer: PortfolioRebalancer,
  getCapture: () => StepCaptureState | null,
): PortfolioRebalancer {
  return new Proxy(rebalancer, {
    get: (target, prop, receiver) => {
      if (prop === 'planSellOrders') {
        return (input: PlanSellOrdersInput): readonly OrderRequest[] => {
          const orders = target.planSellOrders(input);
          const cap = getCapture();
          if (cap) {
            const ms = input.slice.effectiveTime.getTime();
            for (const [code, bar] of input.slice.barsBySecurity) {
              if (Number.isFinite(bar.close) && bar.close > 0) {
                cap.barCloseByKey.set(`${ms}:${code}`, bar.close);
              }
            }
            if (
              input.finalIntents.some((i) => i.effectiveTime.getTime() === ms)
            ) {
              cap.sellPlans.push({
                effectiveMs: ms,
                rebalancer: target,
                input,
                sellOrders: orders,
              });
            }
          }
          return orders;
        };
      }
      if (prop === 'planBuyOrders') {
        return (input: PlanBuyOrdersInput): readonly OrderRequest[] => {
          const orders = target.planBuyOrders(input);
          const cap = getCapture();
          const ms = input.slice.effectiveTime.getTime();
          if (
            cap &&
            input.finalIntents.some((i) => i.effectiveTime.getTime() === ms)
          ) {
            for (const o of orders)
              cap.directPlannedBuyKeys.add(
                `${ms}:${o.strategyId}:${o.securityCode}`,
              );
          }
          return orders;
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function extractOrderShares(order: OrderRequest): number {
  const raw =
    order.sizing.kind === 'EXACT_SHARES'
      ? order.sizing.shares
      : order.sizing.requestedQuantity;
  return Number.isSafeInteger(raw) && raw > 0 ? raw : 0;
}

function indexOrders(
  orders: readonly OrderRequest[],
): Map<string, OrderRequest> {
  const map = new Map<string, OrderRequest>();
  for (const o of orders) {
    const key = `${o.strategyId}:${o.securityCode}`;
    if (!map.has(key)) map.set(key, o);
  }
  return map;
}

/** 基于已规划卖单与当前切片市值，构造只读预演用“卖后虚拟账本”（零真实账本副作用）。 */
export function buildPreviewLedgerAfterSells(
  base: PortfolioLedgerSnapshot,
  slice: PlanSellOrdersInput['slice'],
  sellOrders: readonly OrderRequest[],
): PortfolioLedgerSnapshot {
  if (sellOrders.length === 0) return base;
  const availableCashByStrategyLi = new Map(base.availableCashByStrategyLi);
  const logicalPositions = new Map(base.logicalPositions);
  const physicalPositions = new Map(base.physicalPositions);
  let totalPhysicalCashLi = base.totalPhysicalCashLi;

  for (const o of sellOrders) {
    const shares = extractOrderShares(o);
    if (shares <= 0) continue;
    const proceedsLi =
      resolveMarkPriceLi(o.securityCode, slice, base) * BigInt(shares);
    totalPhysicalCashLi += proceedsLi;
    const cashKey = availableCashByStrategyLi.has(o.strategyId)
      ? o.strategyId
      : availableCashByStrategyLi.has(SHARED_CASH_POOL_KEY)
        ? SHARED_CASH_POOL_KEY
        : null;
    if (cashKey !== null) {
      availableCashByStrategyLi.set(
        cashKey,
        availableCashByStrategyLi.get(cashKey)! + proceedsLi,
      );
    }
    const lk = encodeStrategySecurityKey({
      strategyId: o.strategyId,
      securityCode: o.securityCode,
    });
    const logical = logicalPositions.get(lk);
    if (logical) {
      const rem = Math.max(0, logical.shares - shares);
      logicalPositions.set(lk, {
        ...logical,
        shares: rem,
        lifecycleState: rem > 0 ? logical.lifecycleState : 'CLOSED',
      });
    }
    const phys = physicalPositions.get(o.securityCode);
    if (phys) {
      physicalPositions.set(o.securityCode, {
        ...phys,
        totalShares: Math.max(0, phys.totalShares - shares),
        sellableShares: Math.max(0, phys.sellableShares - shares),
      });
    }
  }
  return {
    effectiveTime: base.effectiveTime,
    totalPhysicalCashLi,
    availableCashByStrategyLi,
    logicalPositions,
    physicalPositions,
  };
}

/**
 * 只读预演辅助：在多个独立 `rebalancer` 同日共买时，按前序调仓器已规划买单的估算占用金额
 * 递减后续调仓器看到的 `previewLedger` 可用现金（零真实账本副作用）。
 */
function buildPreviewLedgerAfterBuys(
  base: PortfolioLedgerSnapshot,
  slice: PlanSellOrdersInput['slice'],
  buyOrders: readonly OrderRequest[],
): PortfolioLedgerSnapshot {
  if (buyOrders.length === 0) return base;
  const availableCashByStrategyLi = new Map(base.availableCashByStrategyLi);
  let totalPhysicalCashLi = base.totalPhysicalCashLi;

  for (const o of buyOrders) {
    const shares = extractOrderShares(o);
    if (shares <= 0) continue;
    const refPriceLi = resolveMarkPriceLi(o.securityCode, slice, base);
    if (refPriceLi <= 0n) continue;
    const costLi = refPriceLi * BigInt(shares);
    totalPhysicalCashLi =
      totalPhysicalCashLi > costLi ? totalPhysicalCashLi - costLi : 0n;
    const cashKey = availableCashByStrategyLi.has(o.strategyId)
      ? o.strategyId
      : availableCashByStrategyLi.has(SHARED_CASH_POOL_KEY)
        ? SHARED_CASH_POOL_KEY
        : null;
    if (cashKey !== null) {
      const prior = availableCashByStrategyLi.get(cashKey)!;
      availableCashByStrategyLi.set(
        cashKey,
        prior > costLi ? prior - costLi : 0n,
      );
    }
  }
  return {
    effectiveTime: base.effectiveTime,
    totalPhysicalCashLi,
    availableCashByStrategyLi,
    logicalPositions: base.logicalPositions,
    physicalPositions: base.physicalPositions,
  };
}

/** 收盘预演：基于当前步捕获的卖单计划、卖后模拟账本与各策略调仓器，计算每笔意向的估算方向/股数/金额。 */
export function resolvePlannedOrderPreviewsForStep(params: {
  readonly step: PortfolioStepResult;
  readonly captured: StepCaptureState;
  readonly executionMode: BrokerExecutionMode | undefined;
  readonly lotSizeBySecurity: SecurityLotSizeMap;
}): ReadonlyMap<string, PlannedOrderPreview> {
  const { step, captured, executionMode, lotSizeBySecurity } = params;
  const ms = step.effectiveTime.getTime();
  const previewByKey = new Map<string, PlannedOrderPreview>();

  const addPreview = (
    o: OrderRequest,
    side: PortfolioAlertSide,
    slice?: PlanSellOrdersInput['slice'],
    ledger?: PortfolioLedgerSnapshot,
    totalEquityLi?: bigint,
  ): void => {
    const k = `${o.strategyId}:${o.securityCode}`;
    if (side === PORTFOLIO_ALERT_SIDE_BUY && previewByKey.has(k)) return;
    const shares = extractOrderShares(o);
    const refPriceLi =
      shares > 0 && slice && ledger
        ? resolveMarkPriceLi(o.securityCode, slice, ledger)
        : 0n;
    const amountLi =
      shares > 0 && refPriceLi > 0n ? refPriceLi * BigInt(shares) : undefined;
    const capitalRatio =
      amountLi !== undefined && totalEquityLi && totalEquityLi > 0n
        ? Math.min(1, Math.max(0, Number(amountLi) / Number(totalEquityLi)))
        : undefined;
    previewByKey.set(k, {
      side,
      ...(shares > 0 && { estimatedShares: shares }),
      ...(amountLi !== undefined && { estimatedAmountLi: amountLi }),
      ...(capitalRatio !== undefined && {
        estimatedCapitalRatio: capitalRatio,
      }),
    });
  };

  const stepCaptures = captured.sellPlans.filter((c) => c.effectiveMs === ms);
  const baseSlice = stepCaptures[0]?.input.slice;
  const baseLedger = stepCaptures[0]?.input.ledger;
  const baseEquityLi =
    baseSlice && baseLedger
      ? computeTotalPortfolioEquityLi(baseSlice, baseLedger)
      : undefined;
  const allSells = stepCaptures.flatMap((c) => c.sellOrders);
  allSells.forEach((o) =>
    addPreview(
      o,
      PORTFOLIO_ALERT_SIDE_SELL,
      baseSlice,
      baseLedger,
      baseEquityLi,
    ),
  );

  if (
    executionMode === 'next_bar_open' &&
    stepCaptures.length > 0 &&
    baseSlice &&
    baseLedger
  ) {
    let previewLedger = buildPreviewLedgerAfterSells(
      baseLedger,
      baseSlice,
      allSells,
    );
    const lotOpt = lotSizeBySecurity.size > 0 ? { lotSizeBySecurity } : {};
    for (const c of stepCaptures) {
      const hasBuy = c.input.finalIntents.some(
        (i) =>
          i.source !== INTENT_SOURCE_RISK_EXIT &&
          !i.urgentRiskCut &&
          i.effectiveTime.getTime() === ms &&
          !previewByKey.has(`${i.strategyId}:${i.securityCode}`) &&
          ((i.targetWeight !== undefined && i.targetWeight > 0) ||
            i.priorityScore !== undefined),
      );
      if (!hasBuy) continue;
      const plannedBuys = c.rebalancer.planBuyOrders({
        slice: c.input.slice,
        finalIntents: c.input.finalIntents,
        ledgerAfterSells: previewLedger,
        ...lotOpt,
      });
      plannedBuys.forEach((o) =>
        addPreview(
          o,
          PORTFOLIO_ALERT_SIDE_BUY,
          c.input.slice,
          previewLedger,
          baseEquityLi,
        ),
      );
      previewLedger = buildPreviewLedgerAfterBuys(
        previewLedger,
        c.input.slice,
        plannedBuys,
      );
    }
  } else if (executionMode === 'same_bar_close') {
    step.sellOrders.forEach((o) =>
      addPreview(
        o,
        PORTFOLIO_ALERT_SIDE_SELL,
        baseSlice,
        baseLedger,
        baseEquityLi,
      ),
    );
    step.buyOrders.forEach((o) =>
      addPreview(
        o,
        PORTFOLIO_ALERT_SIDE_BUY,
        baseSlice,
        baseLedger,
        baseEquityLi,
      ),
    );
  }

  const prefix = `${ms}:`;
  for (const fullKey of captured.directPlannedBuyKeys) {
    if (fullKey.startsWith(prefix)) {
      const pairKey = fullKey.slice(prefix.length);
      if (!previewByKey.has(pairKey))
        previewByKey.set(pairKey, { side: PORTFOLIO_ALERT_SIDE_BUY });
    }
  }
  return previewByKey;
}

const serializeOrder = (o: OrderRequest): Record<string, unknown> => ({
  ...o,
  sizingKind: o.sizing.kind,
  shares: extractOrderShares(o),
});

const serializeIntent = (i: TargetIntent): Record<string, unknown> => ({
  ...i,
  effectiveTime: i.effectiveTime.toISOString(),
});

/** G-05 挂单黑盒只读诊断：基于最新切片价格、真实调仓器与卖后模拟账本零副作用预演 `pendingNextBarBatch`。 */
export function buildPendingBatchDiagnostic(params: {
  readonly batch: PendingNextBarBatchSnapshot;
  readonly ledger: PortfolioLedgerSnapshot;
  readonly latestBars: ReadonlyMap<SecurityCode, StrategyBar>;
  readonly lotSizeBySecurity: SecurityLotSizeMap;
  readonly getRebalancer: (strategyId: StrategyId) => PortfolioRebalancer;
}): PendingBatchDiagnosticSnapshot {
  const { batch, ledger, latestBars, lotSizeBySecurity, getRebalancer } =
    params;
  const tradableMask = new Map<SecurityCode, boolean>();
  for (const [code, bar] of latestBars)
    tradableMask.set(code, bar.isSuspended !== true);
  const slice: PanelSlice = {
    effectiveTime: new Date(batch.signalTime.getTime()),
    tickKind: TICK_KIND_MARKET_CLOSE_1500,
    barsBySecurity: latestBars,
    tradableMask,
    blackboard: EMPTY_FROZEN_BLACKBOARD,
  };

  const sellOrderByKey = indexOrders(batch.sellOrders);
  const buyOrderByKey = indexOrders(batch.presizedCashBufferBuys);
  const intentsByRebalancer = new Map<PortfolioRebalancer, TargetIntent[]>();
  for (const intent of batch.finalIntents) {
    const reb = getRebalancer(intent.strategyId);
    const list = intentsByRebalancer.get(reb) ?? [];
    list.push(intent);
    intentsByRebalancer.set(reb, list);
  }

  const lotOpt = lotSizeBySecurity.size > 0 ? { lotSizeBySecurity } : {};
  const collectOrders = (
    targetMap: Map<string, OrderRequest>,
    plan: (
      reb: PortfolioRebalancer,
      intents: TargetIntent[],
    ) => readonly OrderRequest[],
  ): OrderRequest[] => {
    const added: OrderRequest[] = [];
    for (const [reb, intents] of intentsByRebalancer) {
      const pending = intents.filter(
        (i) =>
          !sellOrderByKey.has(`${i.strategyId}:${i.securityCode}`) &&
          !targetMap.has(`${i.strategyId}:${i.securityCode}`),
      );
      if (pending.length === 0) continue;
      for (const o of plan(reb, pending)) {
        const k = `${o.strategyId}:${o.securityCode}`;
        if (!targetMap.has(k)) {
          targetMap.set(k, o);
          added.push(o);
        }
      }
    }
    return added;
  };

  const extraSells = collectOrders(sellOrderByKey, (reb, pending) =>
    reb.planSellOrders({
      slice,
      finalIntents: pending,
      ledger,
      assumePostDayCloseUnlocked: true,
      ...lotOpt,
    }),
  );
  const ledgerAfterSells = buildPreviewLedgerAfterSells(ledger, slice, [
    ...batch.sellOrders,
    ...extraSells,
  ]);
  const totalEquityLi = computeTotalPortfolioEquityLi(slice, ledger);
  let buyPreviewLedger = buildPreviewLedgerAfterBuys(
    ledgerAfterSells,
    slice,
    batch.presizedCashBufferBuys,
  );
  for (const [reb, intents] of intentsByRebalancer) {
    const pending = intents.filter(
      (i) =>
        !sellOrderByKey.has(`${i.strategyId}:${i.securityCode}`) &&
        !buyOrderByKey.has(`${i.strategyId}:${i.securityCode}`),
    );
    if (pending.length === 0) continue;
    const plannedBuys = reb.planBuyOrders({
      slice,
      finalIntents: pending,
      ledgerAfterSells: buyPreviewLedger,
      ...lotOpt,
    });
    const acceptedBuys: OrderRequest[] = [];
    for (const o of plannedBuys) {
      const k = `${o.strategyId}:${o.securityCode}`;
      if (!buyOrderByKey.has(k)) {
        buyOrderByKey.set(k, o);
        acceptedBuys.push(o);
      }
    }
    buyPreviewLedger = buildPreviewLedgerAfterBuys(
      buyPreviewLedger,
      slice,
      acceptedBuys,
    );
  }

  const intentPreviews: PendingIntentPreviewDiagnostic[] =
    batch.finalIntents.map((intent) => {
      const key = `${intent.strategyId}:${intent.securityCode}`;
      const refPriceLi = resolveMarkPriceLi(intent.securityCode, slice, ledger);
      const order = sellOrderByKey.get(key) ?? buyOrderByKey.get(key);
      const estimatedShares = order ? extractOrderShares(order) : 0;
      const amountLi =
        order && refPriceLi > 0n ? refPriceLi * BigInt(estimatedShares) : 0n;
      return {
        strategyId: intent.strategyId,
        securityCode: intent.securityCode,
        previewDirection: order
          ? sellOrderByKey.has(key)
            ? PORTFOLIO_ALERT_SIDE_SELL
            : PORTFOLIO_ALERT_SIDE_BUY
          : 'SKIP',
        estimatedShares,
        estimatedAmountLi: amountLi.toString(),
        estimatedAmountYuan: liToYuan(amountLi),
        referencePriceYuan: liToYuan(refPriceLi),
        skipReason: order
          ? null
          : diagnoseSkippedIntentReason(
              intent,
              refPriceLi,
              totalEquityLi,
              ledger,
              ledgerAfterSells,
            ),
      };
    });

  return {
    signalTime: batch.signalTime.toISOString(),
    sellOrders: batch.sellOrders.map(serializeOrder),
    presizedCashBufferBuys: batch.presizedCashBufferBuys.map(serializeOrder),
    finalIntents: batch.finalIntents.map(serializeIntent),
    intentPreviews,
  };
}

function diagnoseSkippedIntentReason(
  intent: TargetIntent,
  refPriceLi: bigint,
  totalEquityLi: bigint,
  ledger: PortfolioLedgerSnapshot,
  ledgerAfterSells: PortfolioLedgerSnapshot,
): string {
  if (refPriceLi <= 0n) return 'missing_reference_price';
  const logical = ledger.logicalPositions.get(
    encodeStrategySecurityKey({
      strategyId: intent.strategyId,
      securityCode: intent.securityCode,
    }),
  );
  const currentShares =
    logical?.lifecycleState === 'OPENED' ? logical.shares : 0;
  if (
    intent.source === INTENT_SOURCE_RISK_EXIT ||
    intent.urgentRiskCut === true ||
    intent.targetWeight === 0 ||
    intent.scaleCurrentPosition === 0
  ) {
    return currentShares <= 0 ? 'already_flat' : 'sell_not_planned';
  }
  const noCash = ledgerAfterSells.totalPhysicalCashLi <= 0n;
  if (intent.mode === 'WEIGHT' && intent.targetWeight !== undefined) {
    if (totalEquityLi <= 0n) return 'zero_portfolio_equity';
    const currentWeight =
      Number(refPriceLi * BigInt(currentShares)) / Number(totalEquityLi);
    if (Math.abs(intent.targetWeight - currentWeight) <= 0)
      return 'target_weight_already_met';
    return intent.targetWeight > currentWeight && noCash
      ? 'insufficient_cash'
      : 'within_rebalance_tolerance_or_below_lot';
  }
  return noCash ? 'insufficient_cash' : 'below_min_lot_or_filtered';
}
