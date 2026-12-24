import {
  ORDER_SIDES,
  TRADING_LAYER_DEFAULTS,
  applyRatioLi,
  applySlippageLi,
  calculateExecutionFeesLi,
  consolidateGroupByDirection,
  liToYuan,
  yuanToLi,
  type AttributedSignal,
  type FeeConfigLi,
  type KernelSignal,
  type Li,
} from '@app/strategy';
import {
  assertValidSecurityCode,
  assertValidStrategyId,
  encodeStrategySecurityKey,
  type CashShortfallPolicy,
  type EngineTickKind,
  type EntryAnchorEnvelope,
  type OrderRequest,
  type PanelSlice,
  type PlanBuyOrdersInput,
  type PlanSellOrdersInput,
  type PortfolioLedgerSnapshot,
  type SecurityCode,
  type SecurityLotSizeMap,
  type StrategyId,
  type TargetIntent,
  type TargetIntentMode,
  type TargetIntentSource,
} from '../contracts/types';
import { SHARED_CASH_POOL_KEY } from '../ledger/ledger.types';
import { InvalidRebalancerConfigError } from '../portfolio-engine.errors';
import {
  ALLOCATION_POLICY,
  DECISION_KIND,
  INTENT_MODE,
  INTENT_SOURCE,
  ORDER_PRIORITY_RANK,
  ORDER_SIDE,
  POSITION_LIFECYCLE,
  REASON_SEPARATOR,
  TICK_KIND,
  TICK_PERIOD_MINUTES,
  WEIGHT_BASE,
} from '../contracts/domain.constants';

export const REBALANCER_WEIGHT_EPSILON = 1e-12;
export const DEFAULT_REBALANCER_LOT_SIZE =
  TRADING_LAYER_DEFAULTS.DEFAULT_LOT_SIZE;

const SHANGHAI_UTC_OFFSET_MS = 8 * 60 * 60 * 1000;
const MS_PER_DAY = 86_400_000;
const SHANGHAI_1500_OFFSET_MS = 15 * 60 * 60 * 1000;
const SHANGHAI_DAY_CACHE_LIMIT = 4096;
const SHANGHAI_DAY_BY_INDEX = new Map<number, string>();

/**
 * 判断时间戳在上海时区（UTC+8）是否已到达或超过 15:00 收盘时刻。
 */
export function isAtOrAfterShanghai1500(date: Date): boolean {
  const shiftedMs = date.getTime() + SHANGHAI_UTC_OFFSET_MS;
  const msOfDay = ((shiftedMs % MS_PER_DAY) + MS_PER_DAY) % MS_PER_DAY;
  return msOfDay >= SHANGHAI_1500_OFFSET_MS;
}

/**
 * 将时间戳格式化为上海交易日 `YYYY-MM-DD`（UTC+8 固定偏移，零外部时区依赖，按日序号 O(1) 复用）。
 */
export function formatShanghaiTradingDay(date: Date): string {
  const shiftedMs = date.getTime() + SHANGHAI_UTC_OFFSET_MS;
  const dayIndex = Math.floor(shiftedMs / MS_PER_DAY);
  const cached = SHANGHAI_DAY_BY_INDEX.get(dayIndex);
  if (cached !== undefined) {
    return cached;
  }
  const shifted = new Date(shiftedMs);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  const formatted = `${year}-${month}-${day}`;
  if (Number.isFinite(dayIndex)) {
    if (SHANGHAI_DAY_BY_INDEX.size >= SHANGHAI_DAY_CACHE_LIMIT) {
      SHANGHAI_DAY_BY_INDEX.clear();
    }
    SHANGHAI_DAY_BY_INDEX.set(dayIndex, formatted);
  }
  return formatted;
}

export type EquityWeightBase = 'AUTO' | 'PORTFOLIO_EQUITY' | 'STRATEGY_EQUITY';

export interface ConsolidatedIntentDecision {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly encodedKey: string;
  readonly kind: 'EXIT' | 'POSITIVE';
  readonly source: TargetIntentSource;
  readonly mode: TargetIntentMode;
  readonly targetWeight?: number;
  readonly scaleCurrentPosition?: number;
  readonly priorityScore: number;
  readonly urgentRiskCut: boolean;
  readonly entryAnchors?: EntryAnchorEnvelope;
  readonly reason?: string;
}

export interface BuySizingCandidate {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly lotSize: number;
  readonly cashBucketKey: StrategyId;
  readonly desiredShares: number;
  readonly fillPriceLi: Li;
  readonly requiredCostLi: Li;
  readonly priorityScore: number;
  readonly entryAnchors?: EntryAnchorEnvelope;
  readonly reason?: string;
}

export interface BuyFeeResolutionOptions {
  readonly lotSize: number;
  readonly allowFractionalShares: boolean;
  readonly feeEnabled: boolean;
  readonly feeConfig?: FeeConfigLi;
}

function defaultPeriodForTick(tickKind: EngineTickKind): number {
  switch (tickKind) {
    case TICK_KIND.BAR_CLOSE_5M:
      return TICK_PERIOD_MINUTES.FIVE_MIN;
    case TICK_KIND.BAR_CLOSE_30M:
      return TICK_PERIOD_MINUTES.THIRTY_MIN;
    case TICK_KIND.MARKET_OPEN_0930:
    case TICK_KIND.EOD_SENTINEL_1430:
    case TICK_KIND.EOD_SENTINEL_1450:
    case TICK_KIND.MARKET_CLOSE_1500:
      return TICK_PERIOD_MINUTES.DAILY;
  }
}

export function isExplicitExitIntent(intent: TargetIntent): boolean {
  if (
    intent.source === INTENT_SOURCE.RISK_EXIT ||
    intent.urgentRiskCut === true
  ) {
    return true;
  }
  if (intent.scaleCurrentPosition !== undefined) {
    return true;
  }
  return intent.targetWeight !== undefined && intent.targetWeight <= 0;
}

export function isPositiveBuyOrWeightIntent(intent: TargetIntent): boolean {
  return (
    !isExplicitExitIntent(intent) &&
    intent.targetWeight !== undefined &&
    Number.isFinite(intent.targetWeight) &&
    intent.targetWeight > 0
  );
}

export function assertValidLotSize(lotSize: number): number {
  if (!Number.isSafeInteger(lotSize) || lotSize <= 0) {
    throw new InvalidRebalancerConfigError(
      `lotSize must be a positive safe integer, got ${String(lotSize)}`,
    );
  }
  return lotSize;
}

/**
 * 归一化按标的配置的 `lotSize` 映射（兼容 Map 与 Plain Object，并严格校验标的代码与正整数手数）。
 */
export function normalizeLotSizeBySecurity(
  lotSizeBySecurity?:
    | ReadonlyMap<SecurityCode, number>
    | Readonly<Record<string, number>>,
): ReadonlyMap<SecurityCode, number> {
  if (lotSizeBySecurity === undefined) {
    return new Map();
  }
  const normalized = new Map<SecurityCode, number>();
  const entries =
    lotSizeBySecurity instanceof Map
      ? lotSizeBySecurity.entries()
      : Object.entries(lotSizeBySecurity);
  for (const [rawCode, rawLotSize] of entries) {
    assertValidSecurityCode(rawCode);
    normalized.set(rawCode, assertValidLotSize(rawLotSize));
  }
  return normalized;
}

/**
 * 解析单标的生效 `lotSize`：按优先级依次查找覆写映射，未命中则回落默认 `lotSize`。
 */
export function resolveSecurityLotSize(
  securityCode: SecurityCode,
  defaultLotSize: number,
  ...overrides: ReadonlyArray<SecurityLotSizeMap | undefined>
): number {
  for (const map of overrides) {
    if (map === undefined) {
      continue;
    }
    const matched = map.get(securityCode);
    if (matched !== undefined) {
      return assertValidLotSize(matched);
    }
  }
  return defaultLotSize;
}

export function assertValidRatioInRange(
  value: number,
  label: string,
  minInclusive: number,
  maxInclusive: number,
): number {
  if (
    typeof value !== 'number' ||
    !Number.isFinite(value) ||
    value < minInclusive ||
    value > maxInclusive
  ) {
    throw new InvalidRebalancerConfigError(
      `${label} must be finite in [${minInclusive}, ${maxInclusive}], got ${String(value)}`,
    );
  }
  return value;
}

export function assertValidCashShortfallPolicy(
  policy: CashShortfallPolicy,
): CashShortfallPolicy {
  if (
    policy !== ALLOCATION_POLICY.PRO_RATA_SCALE &&
    policy !== ALLOCATION_POLICY.PRIORITY_TRUNCATE
  ) {
    throw new InvalidRebalancerConfigError(
      `Invalid cashShortfallPolicy: ${String(policy)}`,
    );
  }
  return policy;
}

export function resolveEffectiveLotSize(
  lotSize: number,
  allowFractionalShares: boolean,
): number {
  return allowFractionalShares ? 1 : lotSize;
}

export function floorSharesToLot(
  rawShares: number,
  lotSize: number,
  allowFractionalShares: boolean,
): number {
  if (!Number.isFinite(rawShares) || rawShares <= 0) {
    return 0;
  }
  const effectiveLot = resolveEffectiveLotSize(lotSize, allowFractionalShares);
  return Math.floor(rawShares / effectiveLot) * effectiveLot;
}

export function resolveMarkPriceLi(
  securityCode: SecurityCode,
  slice: PanelSlice,
  ledger: PortfolioLedgerSnapshot,
  useOpenPrice = false,
): Li {
  const bar = slice.barsBySecurity.get(securityCode);
  if (bar !== undefined) {
    const px = useOpenPrice ? bar.open : bar.close;
    if (Number.isFinite(px) && px > 0) {
      return yuanToLi(px);
    }
    if (Number.isFinite(bar.close) && bar.close > 0) {
      return yuanToLi(bar.close);
    }
  }
  const phys = ledger.physicalPositions.get(securityCode);
  if (phys !== undefined && phys.lastPriceLi > 0n) {
    return phys.lastPriceLi;
  }
  return 0n;
}

export function computeTotalPortfolioEquityLi(
  slice: PanelSlice,
  ledger: PortfolioLedgerSnapshot,
  useOpenPrice = false,
): Li {
  let equityLi = ledger.totalPhysicalCashLi;
  for (const [code, phys] of ledger.physicalPositions) {
    if (phys.totalShares <= 0) {
      continue;
    }
    const markLi = resolveMarkPriceLi(code, slice, ledger, useOpenPrice);
    equityLi += markLi * BigInt(phys.totalShares);
  }
  return equityLi;
}

export function resolveCashBucketKeyForSnapshot(
  strategyId: StrategyId,
  ledger: PortfolioLedgerSnapshot,
): { readonly bucketKey: StrategyId; readonly availableCashLi: Li } {
  assertValidStrategyId(strategyId);
  if (ledger.availableCashByStrategyLi.has(strategyId)) {
    return {
      bucketKey: strategyId,
      availableCashLi: ledger.availableCashByStrategyLi.get(strategyId)!,
    };
  }
  if (ledger.availableCashByStrategyLi.has(SHARED_CASH_POOL_KEY)) {
    return {
      bucketKey: SHARED_CASH_POOL_KEY,
      availableCashLi:
        ledger.availableCashByStrategyLi.get(SHARED_CASH_POOL_KEY)!,
    };
  }
  return {
    bucketKey: SHARED_CASH_POOL_KEY,
    availableCashLi: ledger.totalPhysicalCashLi,
  };
}

export function computeStrategyEquityLi(
  strategyId: StrategyId,
  slice: PanelSlice,
  ledger: PortfolioLedgerSnapshot,
  useOpenPrice = false,
): Li {
  const { availableCashLi } = resolveCashBucketKeyForSnapshot(
    strategyId,
    ledger,
  );
  let equityLi = availableCashLi;
  for (const logical of ledger.logicalPositions.values()) {
    if (
      logical.strategyId !== strategyId ||
      logical.lifecycleState !== POSITION_LIFECYCLE.OPENED ||
      logical.shares <= 0
    ) {
      continue;
    }
    const markLi = resolveMarkPriceLi(
      logical.securityCode,
      slice,
      ledger,
      useOpenPrice,
    );
    equityLi += markLi * BigInt(logical.shares);
  }
  return equityLi;
}

export function resolveEquityBaseLi(
  strategyId: StrategyId,
  slice: PanelSlice,
  ledger: PortfolioLedgerSnapshot,
  weightBase: EquityWeightBase,
  useOpenPrice = false,
): Li {
  if (weightBase === WEIGHT_BASE.PORTFOLIO_EQUITY) {
    return computeTotalPortfolioEquityLi(slice, ledger, useOpenPrice);
  }
  if (weightBase === WEIGHT_BASE.STRATEGY_EQUITY) {
    return computeStrategyEquityLi(strategyId, slice, ledger, useOpenPrice);
  }
  // AUTO: SHARED_POOL uses total portfolio equity; ISOLATED uses strategy equity
  const isSharedPool =
    ledger.availableCashByStrategyLi.has(SHARED_CASH_POOL_KEY);
  return isSharedPool
    ? computeTotalPortfolioEquityLi(slice, ledger, useOpenPrice)
    : computeStrategyEquityLi(strategyId, slice, ledger, useOpenPrice);
}

/**
 * 确定性订单排序键（对齐《PortfolioEngine v1.6》4.4）：
 * `(URGENT_RISK_CUT > EXIT > SELL > BUY, priorityScore DESC, securityCode ASC, strategyId ASC)`。
 */
export function orderActionPriorityRank(order: OrderRequest): number {
  if (order.side === ORDER_SIDE.SELL) {
    if (order.urgentRiskCut === true) {
      return 0;
    }
    if (order.intentSource === INTENT_SOURCE.RISK_EXIT) {
      return 1;
    }
    return 2;
  }
  return ORDER_PRIORITY_RANK.RISK_EXIT_ORDER;
}

export function compareOrderRequestsDeterministic(
  a: OrderRequest,
  b: OrderRequest,
): number {
  const rankDiff = orderActionPriorityRank(a) - orderActionPriorityRank(b);
  if (rankDiff !== 0) {
    return rankDiff;
  }

  const scoreA = Number.isFinite(a.priorityScore) ? a.priorityScore : 0;
  const scoreB = Number.isFinite(b.priorityScore) ? b.priorityScore : 0;
  if (scoreB !== scoreA) {
    return scoreB - scoreA;
  }

  if (a.securityCode !== b.securityCode) {
    return a.securityCode < b.securityCode ? -1 : 1;
  }

  if (a.strategyId !== b.strategyId) {
    return a.strategyId < b.strategyId ? -1 : 1;
  }

  return 0;
}

function resolveIntentReferencePriceYuan(
  intent: TargetIntent,
  slice: PanelSlice,
  ledger: PortfolioLedgerSnapshot,
): number {
  const markLi = resolveMarkPriceLi(intent.securityCode, slice, ledger);
  if (markLi > 0n) {
    return liToYuan(markLi);
  }
  if (
    intent.entryAnchors !== undefined &&
    intent.entryAnchors.signalAnchorPriceLi > 0n
  ) {
    return liToYuan(intent.entryAnchors.signalAnchorPriceLi);
  }
  return 0;
}

function buildAttributedSignalForIntent(
  intent: TargetIntent,
  index: number,
  slice: PanelSlice,
  ledger: PortfolioLedgerSnapshot,
): AttributedSignal {
  const isExit = isExplicitExitIntent(intent);
  const period =
    slice.barsBySecurity.get(intent.securityCode)?.period ??
    defaultPeriodForTick(slice.tickKind);
  const triggerPrice = resolveIntentReferencePriceYuan(intent, slice, ledger);

  const signal: KernelSignal = {
    definitionId: 0,
    versionId: 0,
    signalKind: isExit ? 'exit' : 'entry',
    intent: intent.urgentRiskCut ? 'RISK_CUT' : isExit ? 'EXIT' : 'ENTRY',
    triggerPeriod: period,
    originPluginId:
      intent.originPluginId ?? intent.entryAnchors?.originPluginId,
    signalTime: new Date(intent.effectiveTime.getTime()),
    triggerPrice,
    pivotTime: null,
    pivotPrice: null,
    signalType: `${intent.source}:${intent.mode}:${intent.urgentRiskCut ? 'risk_cut' : isExit ? 'exit' : 'entry'}`,
    decisionTrace: {},
    contextSnapshot: {},
    ruleSnapshot: {},
  };

  return {
    idempotencyKey: `${intent.strategyId}:${intent.securityCode}:${intent.effectiveTime.getTime()}:${index}`,
    signal,
    attribution: {
      strategyName: intent.strategyId,
      periodLabel: `${period}m`,
      traceChain: intent.reason ?? '',
    },
  };
}

/**
 * 在同一 `(strategyId, securityCode)` 内直接复用 `@app/strategy` 的
 * `consolidateGroupByDirection()` 完成确定性方向拆分、损坏价格隔离与主锚点归并。
 */
export function consolidateIntentsByKey(
  slice: PanelSlice,
  finalIntents: readonly TargetIntent[],
  ledger: PortfolioLedgerSnapshot,
): readonly ConsolidatedIntentDecision[] {
  if (!slice || typeof slice !== 'object') {
    throw new InvalidRebalancerConfigError(
      'PanelSlice must be a non-null object',
    );
  }
  if (!Array.isArray(finalIntents)) {
    throw new InvalidRebalancerConfigError('finalIntents must be an array');
  }
  if (!ledger || typeof ledger !== 'object') {
    throw new InvalidRebalancerConfigError(
      'PortfolioLedgerSnapshot must be a non-null object',
    );
  }

  const grouped = new Map<
    string,
    {
      readonly strategyId: StrategyId;
      readonly securityCode: SecurityCode;
      readonly items: { readonly intent: TargetIntent; readonly idx: number }[];
    }
  >();

  for (let i = 0; i < finalIntents.length; i += 1) {
    const intent = finalIntents[i];
    if (!intent || typeof intent !== 'object') {
      throw new InvalidRebalancerConfigError(
        `finalIntents[${i}] must be a non-null object`,
      );
    }
    assertValidStrategyId(intent.strategyId);
    assertValidSecurityCode(intent.securityCode);

    const encodedKey = encodeStrategySecurityKey({
      strategyId: intent.strategyId,
      securityCode: intent.securityCode,
    });
    let bucket = grouped.get(encodedKey);
    if (!bucket) {
      bucket = {
        strategyId: intent.strategyId,
        securityCode: intent.securityCode,
        items: [],
      };
      grouped.set(encodedKey, bucket);
    }
    bucket.items.push({ intent, idx: i });
  }

  const sortedKeys = [...grouped.keys()].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const decisions: ConsolidatedIntentDecision[] = [];

  for (const encodedKey of sortedKeys) {
    const group = grouped.get(encodedKey)!;
    const intentByIdempotencyKey = new Map<string, TargetIntent>();
    const attributedList: AttributedSignal[] = [];

    for (const { intent, idx } of group.items) {
      if (
        !isExplicitExitIntent(intent) &&
        !isPositiveBuyOrWeightIntent(intent)
      ) {
        continue;
      }
      const attributed = buildAttributedSignalForIntent(
        intent,
        idx,
        slice,
        ledger,
      );
      intentByIdempotencyKey.set(attributed.idempotencyKey, intent);
      attributedList.push(attributed);
    }

    if (attributedList.length === 0) {
      continue;
    }

    const consolidated = consolidateGroupByDirection(attributedList);

    // 同一 (strategyId, securityCode) 内退出/风控否决永远优先于正向买入
    if (consolidated.validExits.length > 0) {
      const exitIntents = consolidated.validExits.map(
        (item) => intentByIdempotencyKey.get(item.idempotencyKey)!,
      );
      let fullLiquidation = false;
      let minScale = 1;
      let hasScale = false;
      let urgentRiskCut = false;
      let isRiskExitSource = false;
      let maxPriority = -Infinity;
      let primary = exitIntents[0];
      const reasons: string[] = [];

      for (const intent of exitIntents) {
        if (intent.targetWeight === 0 || intent.scaleCurrentPosition === 0) {
          fullLiquidation = true;
        } else if (intent.scaleCurrentPosition !== undefined) {
          hasScale = true;
          if (intent.scaleCurrentPosition < minScale) {
            minScale = intent.scaleCurrentPosition;
          }
        }
        if (intent.urgentRiskCut === true) {
          urgentRiskCut = true;
        }
        if (intent.source === INTENT_SOURCE.RISK_EXIT) {
          isRiskExitSource = true;
        }
        const score =
          intent.priorityScore ??
          (intent.urgentRiskCut
            ? ORDER_PRIORITY_RANK.URGENT_RISK_CUT_BONUS
            : 0);
        if (
          score > maxPriority ||
          (intent.urgentRiskCut && !primary.urgentRiskCut)
        ) {
          maxPriority = score;
          primary = intent;
        }
        if (intent.reason && !reasons.includes(intent.reason)) {
          reasons.push(intent.reason);
        }
      }

      decisions.push(
        Object.freeze({
          strategyId: group.strategyId,
          securityCode: group.securityCode,
          encodedKey,
          kind: DECISION_KIND.EXIT,
          source: isRiskExitSource ? 'RISK_EXIT' : primary.source,
          mode: primary.mode,
          ...(fullLiquidation
            ? { targetWeight: 0 }
            : hasScale
              ? { scaleCurrentPosition: minScale }
              : { targetWeight: 0 }),
          priorityScore: Number.isFinite(maxPriority) ? maxPriority : 0,
          urgentRiskCut,
          ...(reasons.length > 0
            ? { reason: reasons.join(REASON_SEPARATOR) }
            : {}),
        }),
      );
      continue;
    }

    if (consolidated.validEntries.length > 0) {
      const entryIntents = consolidated.validEntries.map(
        (item) => intentByIdempotencyKey.get(item.idempotencyKey)!,
      );
      let winner = entryIntents[0];
      let bestScore = winner.priorityScore ?? 0;
      const reasons: string[] = [];

      for (const intent of entryIntents) {
        const score = intent.priorityScore ?? 0;
        if (score > bestScore) {
          bestScore = score;
          winner = intent;
        }
        if (intent.reason && !reasons.includes(intent.reason)) {
          reasons.push(intent.reason);
        }
      }

      decisions.push(
        Object.freeze({
          strategyId: group.strategyId,
          securityCode: group.securityCode,
          encodedKey,
          kind: DECISION_KIND.POSITIVE,
          source: winner.source,
          mode: winner.mode,
          targetWeight: winner.targetWeight,
          priorityScore: bestScore,
          urgentRiskCut: false,
          ...(winner.entryAnchors !== undefined
            ? { entryAnchors: winner.entryAnchors }
            : {}),
          ...(reasons.length > 0
            ? { reason: reasons.join(REASON_SEPARATOR) }
            : {}),
        }),
      );
    }
  }

  return Object.freeze(decisions);
}

export function computeBuyOrderTotalCostLi(params: {
  readonly shares: number;
  readonly fillPriceLi: Li;
  readonly securityCode: SecurityCode;
  readonly feeEnabled: boolean;
  readonly feeConfig?: FeeConfigLi;
}): Li {
  if (params.shares <= 0 || params.fillPriceLi <= 0n) {
    return 0n;
  }
  const turnoverLi = params.fillPriceLi * BigInt(params.shares);
  const feesLi = params.feeEnabled
    ? calculateExecutionFeesLi(
        ORDER_SIDES.BUY,
        params.fillPriceLi,
        params.shares,
        params.securityCode,
        params.feeConfig,
      ).totalFeesLi
    : 0n;
  return turnoverLi + feesLi;
}

/**
 * 在给定整数厘现金预算内计算最大可买整手股数（严格满足 `turnoverLi + feesLi <= budgetLi`）。
 */
export function computeMaxAffordableBuySharesLi(params: {
  readonly budgetLi: Li;
  readonly fillPriceLi: Li;
  readonly maxShares: number;
  readonly securityCode: SecurityCode;
  readonly lotSize: number;
  readonly allowFractionalShares: boolean;
  readonly feeEnabled: boolean;
  readonly feeConfig?: FeeConfigLi;
}): number {
  const {
    budgetLi,
    fillPriceLi,
    maxShares,
    securityCode,
    lotSize,
    allowFractionalShares,
    feeEnabled,
    feeConfig,
  } = params;

  if (budgetLi <= 0n || fillPriceLi <= 0n || maxShares <= 0) {
    return 0;
  }

  const effectiveLot = resolveEffectiveLotSize(lotSize, allowFractionalShares);
  const perLotLi = fillPriceLi * BigInt(effectiveLot);
  const rawLotsByBudget = Number(budgetLi / perLotLi);
  const maxLots = Math.min(
    Math.floor(maxShares / effectiveLot),
    rawLotsByBudget,
  );
  if (maxLots <= 0) {
    return 0;
  }

  let qty = maxLots * effectiveLot;
  while (qty >= effectiveLot) {
    const totalCostLi = computeBuyOrderTotalCostLi({
      shares: qty,
      fillPriceLi,
      securityCode,
      feeEnabled,
      feeConfig,
    });
    if (totalCostLi <= budgetLi) {
      return qty;
    }
    qty -= effectiveLot;
  }

  return 0;
}

export function resolveEffectiveRebalanceToleranceWeight(params: {
  readonly absTol: number;
  readonly relativeRatio?: number;
  readonly targetWeight: number;
  readonly currentShares: number;
}): number {
  const { absTol, relativeRatio, targetWeight, currentShares } = params;
  if (relativeRatio !== undefined && currentShares > 0 && targetWeight > 0) {
    return Math.min(absTol, relativeRatio * targetWeight);
  }
  return absTol;
}

export function buildSellOrderFromDecision(params: {
  readonly decision: ConsolidatedIntentDecision;
  readonly slice: PanelSlice;
  readonly ledger: PortfolioLedgerSnapshot;
  readonly lotSize: number;
  readonly allowFractionalShares: boolean;
  readonly weightBase: EquityWeightBase;
  readonly rebalanceToleranceWeight: number;
  readonly rebalanceToleranceRelativeRatio?: number;
  readonly rebalanceToleranceLi: Li;
  readonly allowWeightTrim: boolean;
  readonly assumePostDayCloseUnlocked?: boolean;
}): OrderRequest | null {
  const {
    decision,
    slice,
    ledger,
    lotSize,
    allowFractionalShares,
    weightBase,
    rebalanceToleranceWeight,
    rebalanceToleranceRelativeRatio,
    rebalanceToleranceLi,
    allowWeightTrim,
    assumePostDayCloseUnlocked = false,
  } = params;

  const logical = ledger.logicalPositions.get(decision.encodedKey);
  if (
    !logical ||
    logical.lifecycleState !== POSITION_LIFECYCLE.OPENED ||
    logical.shares <= 0
  ) {
    return null;
  }

  const currentShares = logical.shares;
  const logicalSellable = Math.max(
    0,
    logical.shares - logical.virtualT1FrozenShares,
  );
  const physicalSellable =
    ledger.physicalPositions.get(decision.securityCode)?.sellableShares ?? 0;
  const effectiveSellable = assumePostDayCloseUnlocked
    ? currentShares
    : Math.min(logicalSellable, physicalSellable);

  let sellShares = 0;

  if (decision.kind === DECISION_KIND.EXIT) {
    if (
      decision.targetWeight === 0 ||
      decision.scaleCurrentPosition === 0 ||
      decision.scaleCurrentPosition === undefined
    ) {
      // 清仓：若有部分可卖则卖出可卖份额；若全部冻结仍发出清仓指令交由撮合层显式记录 T+1 拒单
      sellShares =
        effectiveSellable > 0 && effectiveSellable < currentShares
          ? floorSharesToLot(effectiveSellable, lotSize, allowFractionalShares)
          : currentShares;
      if (sellShares <= 0) {
        sellShares = currentShares;
      }
    } else {
      const scale = Math.min(1, Math.max(0, decision.scaleCurrentPosition));
      if (scale >= 1 - REBALANCER_WEIGHT_EPSILON) {
        return null;
      }
      const targetRemaining = Math.floor(currentShares * scale);
      const rawSell = currentShares - targetRemaining;
      sellShares =
        rawSell >= currentShares
          ? currentShares
          : floorSharesToLot(rawSell, lotSize, allowFractionalShares);
      if (
        effectiveSellable > 0 &&
        sellShares > effectiveSellable &&
        sellShares < currentShares
      ) {
        sellShares = floorSharesToLot(
          effectiveSellable,
          lotSize,
          allowFractionalShares,
        );
      }
    }
  } else if (allowWeightTrim && decision.mode === INTENT_MODE.WEIGHT) {
    const targetWeight = decision.targetWeight ?? 0;
    const markLi = resolveMarkPriceLi(decision.securityCode, slice, ledger);
    const equityBaseLi = resolveEquityBaseLi(
      decision.strategyId,
      slice,
      ledger,
      weightBase,
    );
    if (markLi <= 0n || equityBaseLi <= 0n) {
      return null;
    }

    const currentValueLi = markLi * BigInt(currentShares);
    const targetValueLi = applyRatioLi(equityBaseLi, targetWeight);
    if (targetValueLi >= currentValueLi) {
      return null;
    }

    const currentWeight = Number(currentValueLi) / Number(equityBaseLi);
    const effectiveToleranceWeight = resolveEffectiveRebalanceToleranceWeight({
      absTol: rebalanceToleranceWeight,
      relativeRatio: rebalanceToleranceRelativeRatio,
      targetWeight,
      currentShares,
    });
    if (
      effectiveToleranceWeight > 0 &&
      currentWeight - targetWeight <=
        effectiveToleranceWeight + REBALANCER_WEIGHT_EPSILON
    ) {
      return null;
    }

    const diffValueLi = currentValueLi - targetValueLi;
    if (rebalanceToleranceLi > 0n && diffValueLi <= rebalanceToleranceLi) {
      return null;
    }

    const rawSell = Number(diffValueLi / markLi);
    sellShares = floorSharesToLot(rawSell, lotSize, allowFractionalShares);
    if (sellShares > currentShares) {
      sellShares = currentShares;
    }
    if (effectiveSellable <= 0) {
      return null;
    }
    if (sellShares > effectiveSellable) {
      sellShares = floorSharesToLot(
        effectiveSellable,
        lotSize,
        allowFractionalShares,
      );
    }
  }

  if (sellShares <= 0) {
    return null;
  }

  return Object.freeze({
    strategyId: decision.strategyId,
    securityCode: decision.securityCode,
    side: ORDER_SIDE.SELL,
    sizing: Object.freeze({
      kind: 'EXACT_SHARES' as const,
      shares: sellShares,
    }),
    priorityScore: decision.priorityScore,
    ...(decision.urgentRiskCut ? { urgentRiskCut: true } : {}),
    intentSource: decision.source,
    ...(decision.reason !== undefined ? { reason: decision.reason } : {}),
  });
}

/**
 * 在单一真实资金桶内，依据 `CashShortfallPolicy` 分配买单：
 * - `PRO_RATA_SCALE`：现金不足时按整数厘比例等比缩容全部买单，不足 1 手（100 股）跳过留现金；
 * - `PRIORITY_TRUNCATE`：按 `(priorityScore DESC, securityCode ASC, strategyId ASC)` 依次买满高优标的，
 *   现金不足以买满下一标的时截断放弃尾部弱信号。
 */
export function allocateBuyCandidatesWithinRealCash(params: {
  readonly candidates: readonly BuySizingCandidate[];
  readonly usableCashLi: Li;
  readonly policy: CashShortfallPolicy;
  readonly feeOptions: BuyFeeResolutionOptions;
}): readonly OrderRequest[] {
  const { candidates, usableCashLi, policy, feeOptions } = params;
  if (candidates.length === 0 || usableCashLi <= 0n) {
    return Object.freeze([]);
  }

  const ordered = [...candidates].sort((a, b) => {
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

  let totalRequiredLi = 0n;
  for (const item of ordered) {
    totalRequiredLi += item.requiredCostLi;
  }

  const orders: OrderRequest[] = [];
  let remainingCashLi = usableCashLi;

  if (totalRequiredLi <= usableCashLi) {
    for (const item of ordered) {
      if (item.desiredShares <= 0 || item.requiredCostLi > remainingCashLi) {
        continue;
      }
      remainingCashLi -= item.requiredCostLi;
      orders.push(
        Object.freeze({
          strategyId: item.strategyId,
          securityCode: item.securityCode,
          side: ORDER_SIDE.BUY,
          sizing: Object.freeze({
            kind: 'EXACT_SHARES' as const,
            shares: item.desiredShares,
          }),
          priorityScore: item.priorityScore,
          intentSource: INTENT_SOURCE.ALPHA,
          ...(item.entryAnchors !== undefined
            ? { entryAnchors: item.entryAnchors }
            : {}),
          ...(item.reason !== undefined ? { reason: item.reason } : {}),
        }),
      );
    }
    return Object.freeze(orders);
  }

  if (policy === ALLOCATION_POLICY.PRO_RATA_SCALE) {
    for (const item of ordered) {
      if (totalRequiredLi <= 0n || remainingCashLi <= 0n) {
        break;
      }
      const scaledBudgetLi =
        (usableCashLi * item.requiredCostLi) / totalRequiredLi;
      const effectiveBudgetLi =
        scaledBudgetLi < remainingCashLi ? scaledBudgetLi : remainingCashLi;
      const itemLotSize = item.lotSize ?? feeOptions.lotSize;
      const scaledShares = computeMaxAffordableBuySharesLi({
        budgetLi: effectiveBudgetLi,
        fillPriceLi: item.fillPriceLi,
        maxShares: item.desiredShares,
        securityCode: item.securityCode,
        lotSize: itemLotSize,
        allowFractionalShares: feeOptions.allowFractionalShares,
        feeEnabled: feeOptions.feeEnabled,
        feeConfig: feeOptions.feeConfig,
      });
      if (scaledShares <= 0) {
        // 缩容后不足 100 股/手 → 跳过留现金
        continue;
      }
      const actualCostLi = computeBuyOrderTotalCostLi({
        shares: scaledShares,
        fillPriceLi: item.fillPriceLi,
        securityCode: item.securityCode,
        feeEnabled: feeOptions.feeEnabled,
        feeConfig: feeOptions.feeConfig,
      });
      if (actualCostLi > remainingCashLi) {
        continue;
      }
      remainingCashLi -= actualCostLi;
      orders.push(
        Object.freeze({
          strategyId: item.strategyId,
          securityCode: item.securityCode,
          side: ORDER_SIDE.BUY,
          sizing: Object.freeze({
            kind: 'EXACT_SHARES' as const,
            shares: scaledShares,
          }),
          priorityScore: item.priorityScore,
          intentSource: INTENT_SOURCE.ALPHA,
          ...(item.entryAnchors !== undefined
            ? { entryAnchors: item.entryAnchors }
            : {}),
          ...(item.reason !== undefined ? { reason: item.reason } : {}),
        }),
      );
    }
    return Object.freeze(orders);
  }

  // PRIORITY_TRUNCATE：按 priorityScore 降序买满高优标的，遇现金不足以买满即截断放弃尾部弱信号
  for (const item of ordered) {
    if (item.requiredCostLi <= remainingCashLi) {
      remainingCashLi -= item.requiredCostLi;
      orders.push(
        Object.freeze({
          strategyId: item.strategyId,
          securityCode: item.securityCode,
          side: ORDER_SIDE.BUY,
          sizing: Object.freeze({
            kind: 'EXACT_SHARES' as const,
            shares: item.desiredShares,
          }),
          priorityScore: item.priorityScore,
          intentSource: INTENT_SOURCE.ALPHA,
          ...(item.entryAnchors !== undefined
            ? { entryAnchors: item.entryAnchors }
            : {}),
          ...(item.reason !== undefined ? { reason: item.reason } : {}),
        }),
      );
      continue;
    }

    // 名义成交额本身未超现金，仅因计提交易规费导致 requiredCostLi 略超现金（如全仓 targetWeight=1.0）：
    // 按 fee-inclusive 预算退让整手，避免因规费尾差整单误弃
    const rawTurnoverLi = item.fillPriceLi * BigInt(item.desiredShares);
    if (feeOptions.feeEnabled && rawTurnoverLi <= remainingCashLi) {
      const itemLotSize = item.lotSize ?? feeOptions.lotSize;
      const feeAdjustedShares = computeMaxAffordableBuySharesLi({
        budgetLi: remainingCashLi,
        fillPriceLi: item.fillPriceLi,
        maxShares: item.desiredShares,
        securityCode: item.securityCode,
        lotSize: itemLotSize,
        allowFractionalShares: feeOptions.allowFractionalShares,
        feeEnabled: feeOptions.feeEnabled,
        feeConfig: feeOptions.feeConfig,
      });
      if (feeAdjustedShares > 0) {
        const actualCostLi = computeBuyOrderTotalCostLi({
          shares: feeAdjustedShares,
          fillPriceLi: item.fillPriceLi,
          securityCode: item.securityCode,
          feeEnabled: feeOptions.feeEnabled,
          feeConfig: feeOptions.feeConfig,
        });
        if (actualCostLi <= remainingCashLi) {
          remainingCashLi -= actualCostLi;
          orders.push(
            Object.freeze({
              strategyId: item.strategyId,
              securityCode: item.securityCode,
              side: ORDER_SIDE.BUY,
              sizing: Object.freeze({
                kind: 'EXACT_SHARES' as const,
                shares: feeAdjustedShares,
              }),
              priorityScore: item.priorityScore,
              intentSource: INTENT_SOURCE.ALPHA,
              ...(item.entryAnchors !== undefined
                ? { entryAnchors: item.entryAnchors }
                : {}),
              ...(item.reason !== undefined ? { reason: item.reason } : {}),
            }),
          );
          continue;
        }
      }
    }

    break;
  }

  return Object.freeze(orders);
}

export function estimateBuyFillPriceLi(
  refPriceLi: Li,
  slippageRatio: number,
): Li {
  if (slippageRatio <= 0) {
    return refPriceLi;
  }
  return applySlippageLi(refPriceLi, ORDER_SIDES.BUY, slippageRatio);
}

/**
 * 统一汇总两阶段调仓的卖出/减仓指令（含 T+1 可卖约束与 `assumePostDayCloseUnlocked` 透传）。
 */
export function planConsolidatedSellOrders(params: {
  readonly input: PlanSellOrdersInput;
  readonly lotSize: number;
  readonly lotSizeBySecurity?: SecurityLotSizeMap;
  readonly allowFractionalShares: boolean;
  readonly weightBase: EquityWeightBase;
  readonly rebalanceToleranceWeight?: number;
  readonly rebalanceToleranceRelativeRatio?: number;
  readonly rebalanceToleranceLi?: Li;
}): readonly OrderRequest[] {
  const {
    input,
    lotSize,
    lotSizeBySecurity,
    allowFractionalShares,
    weightBase,
    rebalanceToleranceWeight = 0,
    rebalanceToleranceRelativeRatio,
    rebalanceToleranceLi = 0n,
  } = params;
  const decisions = consolidateIntentsByKey(
    input.slice,
    input.finalIntents,
    input.ledger,
  );

  const sellOrders: OrderRequest[] = [];
  for (const decision of decisions) {
    const securityLotSize = resolveSecurityLotSize(
      decision.securityCode,
      lotSize,
      input.lotSizeBySecurity,
      lotSizeBySecurity,
    );
    const order = buildSellOrderFromDecision({
      decision,
      slice: input.slice,
      ledger: input.ledger,
      lotSize: securityLotSize,
      allowFractionalShares,
      weightBase,
      rebalanceToleranceWeight,
      rebalanceToleranceRelativeRatio,
      rebalanceToleranceLi,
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

/**
 * 统一按资金桶生成并分配两阶段买单：公共执行标尺解析、整手取整、费率估算与桶内现金分配，
 * 仅由调用方注入单标的净买入预算计算 `resolveRawBudgetLi`。
 */
export function planBucketedBuyOrders(params: {
  readonly input: PlanBuyOrdersInput;
  readonly cashShortfallPolicy: CashShortfallPolicy;
  readonly lotSize: number;
  readonly lotSizeBySecurity?: SecurityLotSizeMap;
  readonly allowFractionalShares: boolean;
  readonly cashBufferRatio: number;
  readonly slippageRatio: number;
  readonly feeEnabled: boolean;
  readonly feeConfig?: FeeConfigLi;
  readonly weightBase: EquityWeightBase;
  readonly resolveRawBudgetLi: (ctx: {
    readonly decision: ConsolidatedIntentDecision;
    readonly currentShares: number;
    readonly refPriceLi: Li;
    readonly equityBaseLi: Li;
    readonly targetWeight: number;
    readonly targetValueLi: Li;
    readonly currentValueLi: Li;
  }) => Li | null;
}): readonly OrderRequest[] {
  const {
    input,
    cashShortfallPolicy,
    lotSize,
    lotSizeBySecurity,
    allowFractionalShares,
    cashBufferRatio,
    slippageRatio,
    feeEnabled,
    feeConfig,
    weightBase,
    resolveRawBudgetLi,
  } = params;
  const decisions = consolidateIntentsByKey(
    input.slice,
    input.finalIntents,
    input.ledgerAfterSells,
  );

  const candidatesByBucket = new Map<StrategyId, BuySizingCandidate[]>();
  const availableCashByBucket = new Map<StrategyId, Li>();

  for (const decision of decisions) {
    if (decision.kind !== DECISION_KIND.POSITIVE) {
      continue;
    }
    const targetWeight = decision.targetWeight ?? 0;
    if (targetWeight <= REBALANCER_WEIGHT_EPSILON) {
      continue;
    }

    const useOpenPrice = input.useOpenPrice === true;
    const refPriceLi = resolveMarkPriceLi(
      decision.securityCode,
      input.slice,
      input.ledgerAfterSells,
      useOpenPrice,
    );
    if (refPriceLi <= 0n) {
      continue;
    }

    const equityBaseLi = resolveEquityBaseLi(
      decision.strategyId,
      input.slice,
      input.ledgerAfterSells,
      weightBase,
      useOpenPrice,
    );
    if (equityBaseLi <= 0n) {
      continue;
    }

    const logical = input.ledgerAfterSells.logicalPositions.get(
      decision.encodedKey,
    );
    const currentShares =
      logical && logical.lifecycleState === POSITION_LIFECYCLE.OPENED
        ? logical.shares
        : 0;
    const targetValueLi = applyRatioLi(equityBaseLi, targetWeight);
    const currentValueLi = refPriceLi * BigInt(currentShares);

    const rawBudgetLi = resolveRawBudgetLi({
      decision,
      currentShares,
      refPriceLi,
      equityBaseLi,
      targetWeight,
      targetValueLi,
      currentValueLi,
    });
    if (rawBudgetLi === null || rawBudgetLi <= 0n) {
      continue;
    }

    const securityLotSize = resolveSecurityLotSize(
      decision.securityCode,
      lotSize,
      input.lotSizeBySecurity,
      lotSizeBySecurity,
    );
    const fillPriceLi = estimateBuyFillPriceLi(refPriceLi, slippageRatio);
    const desiredShares = floorSharesToLot(
      Number(rawBudgetLi / fillPriceLi),
      securityLotSize,
      allowFractionalShares,
    );
    if (desiredShares <= 0) {
      continue;
    }

    const requiredCostLi = computeBuyOrderTotalCostLi({
      shares: desiredShares,
      fillPriceLi,
      securityCode: decision.securityCode,
      feeEnabled,
      feeConfig,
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
      lotSize: securityLotSize,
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
      cashBufferRatio < 1
        ? applyRatioLi(rawCashLi, cashBufferRatio)
        : rawCashLi;
    const bucketOrders = allocateBuyCandidatesWithinRealCash({
      candidates: candidatesByBucket.get(bucketKey)!,
      usableCashLi,
      policy: cashShortfallPolicy,
      feeOptions: {
        lotSize,
        allowFractionalShares,
        feeEnabled,
        feeConfig,
      },
    });
    allOrders.push(...bucketOrders);
  }

  allOrders.sort(compareOrderRequestsDeterministic);
  return Object.freeze(allOrders);
}
