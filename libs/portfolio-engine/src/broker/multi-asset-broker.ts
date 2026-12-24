import {
  calculatePriceLimits,
  isOneWordLimitDown,
  isOneWordLimitUp,
  type OneWordLimitOptions,
  type StrategyBar,
} from '@app/market-data';
import {
  ORDER_SIDES,
  TRADING_LAYER_DEFAULTS,
  applyRatioLi,
  applySlippageLi,
  calculateExecutionFeesLi,
  recomputeNextBarOpenBuyQuantity,
  yuanToLi,
  type FeeConfigLi,
  type FeeDetailsLi,
  type Li,
  type MacroRegimeSnapshot,
  type OrderSide,
} from '@app/strategy';
import { MACRO_REGIME_CONTEXT_KEY } from '../blackboard/tick-blackboard';
import {
  DEFAULT_NETTING_MODE,
  assertValidSecurityCode,
  assertValidStrategyId,
  encodeStrategySecurityKey,
  type AuctionExecutionHint,
  type NettingMode,
  type OrderRequest,
  type PanelSlice,
  type SecurityCode,
  type SecurityLotSizeMap,
} from '../contracts/types';
import type { InternalNettingReceipt } from '../ledger/ledger.types';
import type { PortfolioLedger } from '../ledger/portfolio-ledger';
import { InvalidBrokerOrderError } from '../portfolio-engine.errors';
import {
  compareOrderRequestsDeterministic,
  floorSharesToLot,
  formatShanghaiTradingDay,
  resolveEffectiveLotSize,
} from '../rebalancer/rebalancer-shared';
import type {
  BrokerDeferReason,
  BrokerExecutionMode,
  BrokerFillRecord,
  BrokerLimitCheckMode,
  BrokerRejectionReason,
  BrokerRejectionRecord,
  BrokerSecurityMetadata,
  DeferredSellOrder,
  ExecuteBrokerOrdersInput,
  ExecuteBuysResult,
  ExecuteInternalNettingInput,
  ExecuteInternalNettingResult,
  ExecuteSellsResult,
  MultiAssetBrokerCheckpoint,
  MultiAssetBrokerOptions,
} from './broker.types';
import {
  AUCTION_ASSET_CLASS,
  AUCTION_STATUS,
  BROKER_REASON,
  CASH_POOL_MODE,
  EXECUTION_MODE,
  INTENT_SOURCE,
  JS_TYPEOF,
  LIMIT_CHECK_MODE,
  LIMIT_SIDE,
  NETTING_MODE,
  ORDER_SIDE,
  ORDER_SIZING_KIND,
  ORDER_STATUS,
  ORDER_TYPE,
  POSITION_LIFECYCLE,
  TICK_KIND,
} from '../contracts/domain.constants';

const ZERO_FEES_LI: FeeDetailsLi = Object.freeze({
  commissionLi: 0n,
  transferFeeLi: 0n,
  stampDutyLi: 0n,
  totalFeesLi: 0n,
});
const EMPTY_DEFERRED_SELLS: readonly DeferredSellOrder[] = Object.freeze([]);

function assertValidSlice(slice: PanelSlice): void {
  if (!slice || typeof slice !== 'object') {
    throw new InvalidBrokerOrderError('PanelSlice must be a non-null object');
  }
  if (
    !(slice.effectiveTime instanceof Date) ||
    Number.isNaN(slice.effectiveTime.getTime())
  ) {
    throw new InvalidBrokerOrderError(
      'PanelSlice.effectiveTime must be a valid Date',
    );
  }
}

function mergeSellOrderPair(
  existing: OrderRequest,
  incoming: OrderRequest,
): OrderRequest {
  const existingShares =
    existing.sizing.kind === ORDER_SIZING_KIND.EXACT_SHARES
      ? existing.sizing.shares
      : 0;
  const incomingShares =
    incoming.sizing.kind === ORDER_SIZING_KIND.EXACT_SHARES
      ? incoming.sizing.shares
      : 0;
  const mergedShares = Math.max(existingShares, incomingShares);
  const urgentRiskCut =
    existing.urgentRiskCut === true || incoming.urgentRiskCut === true;
  const intentSource =
    existing.intentSource === INTENT_SOURCE.RISK_EXIT ||
    incoming.intentSource === INTENT_SOURCE.RISK_EXIT
      ? 'RISK_EXIT'
      : (incoming.intentSource ?? existing.intentSource);
  const priorityScore = Math.max(
    Number.isFinite(existing.priorityScore) ? existing.priorityScore : 0,
    Number.isFinite(incoming.priorityScore) ? incoming.priorityScore : 0,
  );
  // 若新单是市价清仓，升级原有未触发的 STOP/LIMIT 为市价卖单
  const incomingIsMarket =
    incoming.orderType === undefined ||
    incoming.orderType === ORDER_TYPE.MARKET;
  const orderType = incomingIsMarket ? undefined : existing.orderType;
  const stopPriceLi = incomingIsMarket ? undefined : existing.stopPriceLi;
  const limitPriceLi = incomingIsMarket ? undefined : existing.limitPriceLi;

  return Object.freeze({
    strategyId: incoming.strategyId,
    securityCode: incoming.securityCode,
    side: ORDER_SIDE.SELL,
    sizing: Object.freeze({
      kind: 'EXACT_SHARES' as const,
      shares: mergedShares,
    }),
    priorityScore,
    ...(urgentRiskCut ? { urgentRiskCut: true } : {}),
    ...(intentSource !== undefined ? { intentSource } : {}),
    ...(orderType !== undefined ? { orderType } : {}),
    ...(stopPriceLi !== undefined ? { stopPriceLi } : {}),
    ...(limitPriceLi !== undefined ? { limitPriceLi } : {}),
    ...((incoming.reason ?? existing.reason)
      ? { reason: incoming.reason ?? existing.reason }
      : {}),
  });
}

/**
 * `[6/7]` 多标的撮合执行层（`MultiAssetBroker`）：
 *
 * - 拆出 `executeSells()`、`executeBuys()` 与 `executeInternalNetting()`；
 * - 确定性排序键：`(URGENT_RISK_CUT > EXIT > SELL > BUY, priorityScore DESC, securityCode ASC, strategyId ASC)`；
 * - 严格执行 A 股硬约束：100 股/手向下取整（`CASH_BUFFER_RATIO` 直通 `recomputeNextBarOpenBuyQuantity()`）、
 *   停牌拒买/卖顺延、一字涨跌停（复用 `calculatePriceLimits` 含 ETF 3 位小数）、物理 + 虚拟 T+1 冻结校验、
 *   `same_bar_close` 与 `next_bar_open`（含跳空低开 `STOP` 成交价）滑点与规费整数厘口径；
 * - 支持可选 `INTERNAL_NETTING`：同刻同标的跨策略反向意图先内部划转（买方强制记 `virtualT1FrozenShares`），
 *   仅剩净额送外部撮合。
 */
export class MultiAssetBroker {
  readonly executionMode: BrokerExecutionMode;
  readonly nettingMode: NettingMode;
  readonly slippageRatio: number;
  readonly minSlippageLi: Li;
  readonly lotSize: number;
  readonly allowFractionalShares: boolean;
  readonly feeEnabled: boolean;
  readonly enforcePriceLimits: boolean;
  readonly limitCheckMode: BrokerLimitCheckMode;
  readonly deferT1LockedSells: boolean;

  private readonly feeConfig?: FeeConfigLi;
  private readonly macroRegime?: MacroRegimeSnapshot;
  private readonly priceLimitToleranceRatio: number;
  private readonly securityMetaMap = new Map<
    SecurityCode,
    BrokerSecurityMetadata
  >();
  private readonly dailyPreCloseMap = new Map<SecurityCode, number>();
  private readonly lastBarCloseMap = new Map<SecurityCode, number>();
  private readonly lastBarDayMap = new Map<SecurityCode, string>();
  private readonly lotSizeBySecurity = new Map<SecurityCode, number>();
  private readonly deferredSellByKey = new Map<string, DeferredSellOrder>();
  private orderSequence = 0;

  constructor(options: MultiAssetBrokerOptions = {}) {
    const mode = options.executionMode ?? 'same_bar_close';
    if (
      mode !== EXECUTION_MODE.SAME_BAR_CLOSE &&
      mode !== EXECUTION_MODE.NEXT_BAR_OPEN
    ) {
      throw new InvalidBrokerOrderError(
        `Invalid executionMode: ${String(mode)}`,
      );
    }
    this.executionMode = mode;

    const nettingMode = options.nettingMode ?? DEFAULT_NETTING_MODE;
    if (
      nettingMode !== NETTING_MODE.DISABLED &&
      nettingMode !== NETTING_MODE.INTERNAL_NETTING
    ) {
      throw new InvalidBrokerOrderError(
        `Invalid nettingMode: ${String(nettingMode)}`,
      );
    }
    this.nettingMode = nettingMode;

    const slippage = options.slippageRatio ?? 0;
    if (!Number.isFinite(slippage) || slippage < 0 || slippage >= 1) {
      throw new InvalidBrokerOrderError(
        `slippageRatio must be finite in [0, 1), got ${String(slippage)}`,
      );
    }
    this.slippageRatio = slippage;

    const minSlippageLi = options.minSlippageLi ?? 0n;
    if (typeof minSlippageLi !== JS_TYPEOF.BIGINT || minSlippageLi < 0n) {
      throw new InvalidBrokerOrderError(
        `minSlippageLi must be a non-negative bigint, got ${String(minSlippageLi)}`,
      );
    }
    this.minSlippageLi = minSlippageLi;

    const lotSize = options.lotSize ?? TRADING_LAYER_DEFAULTS.DEFAULT_LOT_SIZE;
    if (!Number.isSafeInteger(lotSize) || lotSize <= 0) {
      throw new InvalidBrokerOrderError(
        `lotSize must be a positive safe integer, got ${String(lotSize)}`,
      );
    }
    this.lotSize = lotSize;
    this.allowFractionalShares = options.allowFractionalShares === true;
    this.feeEnabled = options.feeEnabled !== false;
    this.enforcePriceLimits = options.enforcePriceLimits !== false;
    const limitCheckMode = options.limitCheckMode ?? 'ONE_WORD';
    if (
      limitCheckMode !== LIMIT_CHECK_MODE.ONE_WORD &&
      limitCheckMode !== LIMIT_CHECK_MODE.TOUCH
    ) {
      throw new InvalidBrokerOrderError(
        `Invalid limitCheckMode: ${String(limitCheckMode)}`,
      );
    }
    this.limitCheckMode = limitCheckMode;
    this.deferT1LockedSells = options.deferT1LockedSells === true;
    this.feeConfig = options.feeConfig
      ? Object.freeze({ ...options.feeConfig })
      : undefined;
    this.macroRegime = options.macroRegime;

    const tolerance = options.priceLimitToleranceRatio ?? 0;
    if (!Number.isFinite(tolerance) || tolerance < 0) {
      throw new InvalidBrokerOrderError(
        `priceLimitToleranceRatio must be finite and >= 0, got ${String(tolerance)}`,
      );
    }
    this.priceLimitToleranceRatio = tolerance;

    if (options.lotSizeBySecurity !== undefined) {
      this.setLotSizeBySecurity(options.lotSizeBySecurity);
    }

    if (options.securityMetadata !== undefined) {
      const entries: [SecurityCode, BrokerSecurityMetadata][] =
        options.securityMetadata instanceof Map
          ? [...options.securityMetadata.entries()]
          : Object.entries(options.securityMetadata);
      for (const [code, meta] of entries) {
        this.registerSecurity(code, meta);
      }
    }
  }

  getLotSizeForSecurity(securityCode: SecurityCode): number {
    return this.lotSizeBySecurity.get(securityCode) ?? this.lotSize;
  }

  getLotSizeBySecurity(): SecurityLotSizeMap {
    return new Map(this.lotSizeBySecurity);
  }

  getFeeConfig(): FeeConfigLi | undefined {
    return this.feeConfig;
  }

  /**
   * 导出撮合层内部运行态检查点（覆盖前收价、最新收盘价、交易日、顺延卖单与委托序号）。
   */
  createCheckpoint(): MultiAssetBrokerCheckpoint {
    const deferredCopy = new Map<string, DeferredSellOrder>();
    for (const [key, deferred] of this.deferredSellByKey) {
      deferredCopy.set(
        key,
        Object.freeze({
          status: 'DEFERRED' as const,
          order: Object.freeze({
            ...deferred.order,
            sizing: Object.freeze({ ...deferred.order.sizing }),
          }),
          reason: deferred.reason,
          submittedAt: new Date(deferred.submittedAt.getTime()),
          lastCheckedAt: new Date(deferred.lastCheckedAt.getTime()),
        }),
      );
    }

    return Object.freeze({
      dailyPreCloseMap: new Map(this.dailyPreCloseMap),
      lastBarCloseMap: new Map(this.lastBarCloseMap),
      lastBarDayMap: new Map(this.lastBarDayMap),
      deferredSellByKey: deferredCopy,
      orderSequence: this.orderSequence,
    });
  }

  /**
   * 从检查点原子恢复撮合层运行态（先全量 fail-closed 校验，出错不污染当前态）。
   */
  restoreCheckpoint(checkpoint: MultiAssetBrokerCheckpoint): void {
    if (!checkpoint || typeof checkpoint !== 'object') {
      throw new InvalidBrokerOrderError(
        'MultiAssetBrokerCheckpoint must be a non-null object',
      );
    }
    if (!(checkpoint.dailyPreCloseMap instanceof Map)) {
      throw new InvalidBrokerOrderError(
        'MultiAssetBrokerCheckpoint.dailyPreCloseMap must be a Map',
      );
    }
    if (!(checkpoint.lastBarCloseMap instanceof Map)) {
      throw new InvalidBrokerOrderError(
        'MultiAssetBrokerCheckpoint.lastBarCloseMap must be a Map',
      );
    }
    if (!(checkpoint.lastBarDayMap instanceof Map)) {
      throw new InvalidBrokerOrderError(
        'MultiAssetBrokerCheckpoint.lastBarDayMap must be a Map',
      );
    }
    if (!(checkpoint.deferredSellByKey instanceof Map)) {
      throw new InvalidBrokerOrderError(
        'MultiAssetBrokerCheckpoint.deferredSellByKey must be a Map',
      );
    }
    if (
      typeof checkpoint.orderSequence !== 'number' ||
      !Number.isSafeInteger(checkpoint.orderSequence) ||
      checkpoint.orderSequence < 0
    ) {
      throw new InvalidBrokerOrderError(
        `MultiAssetBrokerCheckpoint.orderSequence must be a non-negative safe integer, got ${String(checkpoint.orderSequence)}`,
      );
    }

    const tradingDayPattern = /^\d{4}-\d{2}-\d{2}$/;
    const nextPreClose = new Map<SecurityCode, number>();
    for (const [code, price] of checkpoint.dailyPreCloseMap) {
      assertValidSecurityCode(code);
      if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
        throw new InvalidBrokerOrderError(
          `dailyPreCloseMap[${code}] must be a finite positive number, got ${String(price)}`,
        );
      }
      nextPreClose.set(code, price);
    }

    const nextLastClose = new Map<SecurityCode, number>();
    for (const [code, price] of checkpoint.lastBarCloseMap) {
      assertValidSecurityCode(code);
      if (typeof price !== 'number' || !Number.isFinite(price) || price <= 0) {
        throw new InvalidBrokerOrderError(
          `lastBarCloseMap[${code}] must be a finite positive number, got ${String(price)}`,
        );
      }
      nextLastClose.set(code, price);
    }

    const nextLastDay = new Map<SecurityCode, string>();
    for (const [code, day] of checkpoint.lastBarDayMap) {
      assertValidSecurityCode(code);
      if (typeof day !== 'string' || !tradingDayPattern.test(day)) {
        throw new InvalidBrokerOrderError(
          `lastBarDayMap[${code}] must be a YYYY-MM-DD trading day string, got ${JSON.stringify(day)}`,
        );
      }
      nextLastDay.set(code, day);
    }

    const validDeferReasons = new Set<BrokerDeferReason>([
      'SELL_DEFERRED_SUSPENDED',
      'SELL_BLOCKED_LIMIT_DOWN',
      'SELL_DEFERRED_T1_LOCKED',
      'STOP_NOT_TRIGGERED',
      'LIMIT_NOT_MET',
      'MISSING_BAR',
    ]);
    const nextDeferred = new Map<string, DeferredSellOrder>();
    for (const [rawKey, deferred] of checkpoint.deferredSellByKey) {
      if (typeof rawKey !== 'string' || rawKey.length === 0) {
        throw new InvalidBrokerOrderError(
          `deferredSellByKey key must be a non-empty string`,
        );
      }
      if (!deferred || typeof deferred !== 'object') {
        throw new InvalidBrokerOrderError(
          `deferredSellByKey[${rawKey}] must be a non-null object`,
        );
      }
      if (deferred.status !== ORDER_STATUS.DEFERRED) {
        throw new InvalidBrokerOrderError(
          `deferredSellByKey[${rawKey}].status must be 'DEFERRED'`,
        );
      }
      if (!validDeferReasons.has(deferred.reason)) {
        throw new InvalidBrokerOrderError(
          `deferredSellByKey[${rawKey}].reason is invalid: ${String(deferred.reason)}`,
        );
      }
      if (
        !(deferred.submittedAt instanceof Date) ||
        Number.isNaN(deferred.submittedAt.getTime())
      ) {
        throw new InvalidBrokerOrderError(
          `deferredSellByKey[${rawKey}].submittedAt must be a valid Date`,
        );
      }
      if (
        !(deferred.lastCheckedAt instanceof Date) ||
        Number.isNaN(deferred.lastCheckedAt.getTime())
      ) {
        throw new InvalidBrokerOrderError(
          `deferredSellByKey[${rawKey}].lastCheckedAt must be a valid Date`,
        );
      }
      const order = deferred.order;
      if (
        !order ||
        typeof order !== 'object' ||
        order.side !== ORDER_SIDE.SELL
      ) {
        throw new InvalidBrokerOrderError(
          `deferredSellByKey[${rawKey}].order must be a SELL OrderRequest`,
        );
      }
      assertValidStrategyId(order.strategyId);
      assertValidSecurityCode(order.securityCode);
      if (
        order.stopPriceLi !== undefined &&
        (typeof order.stopPriceLi !== JS_TYPEOF.BIGINT ||
          order.stopPriceLi <= 0n)
      ) {
        throw new InvalidBrokerOrderError(
          `deferredSellByKey[${rawKey}].order.stopPriceLi must be a positive bigint`,
        );
      }
      if (
        order.limitPriceLi !== undefined &&
        (typeof order.limitPriceLi !== JS_TYPEOF.BIGINT ||
          order.limitPriceLi <= 0n)
      ) {
        throw new InvalidBrokerOrderError(
          `deferredSellByKey[${rawKey}].order.limitPriceLi must be a positive bigint`,
        );
      }
      const canonicalKey = encodeStrategySecurityKey({
        strategyId: order.strategyId,
        securityCode: order.securityCode,
      });
      nextDeferred.set(
        canonicalKey,
        Object.freeze({
          status: 'DEFERRED' as const,
          order: Object.freeze({
            ...order,
            sizing: Object.freeze({ ...order.sizing }),
          }),
          reason: deferred.reason,
          submittedAt: new Date(deferred.submittedAt.getTime()),
          lastCheckedAt: new Date(deferred.lastCheckedAt.getTime()),
        }),
      );
    }

    this.dailyPreCloseMap.clear();
    for (const [k, v] of nextPreClose) {
      this.dailyPreCloseMap.set(k, v);
    }
    this.lastBarCloseMap.clear();
    for (const [k, v] of nextLastClose) {
      this.lastBarCloseMap.set(k, v);
    }
    this.lastBarDayMap.clear();
    for (const [k, v] of nextLastDay) {
      this.lastBarDayMap.set(k, v);
    }
    this.deferredSellByKey.clear();
    for (const [k, v] of nextDeferred) {
      this.deferredSellByKey.set(k, v);
    }
    this.orderSequence = checkpoint.orderSequence;
  }

  setLotSizeBySecurity(
    lotSizeBySecurity: SecurityLotSizeMap | Readonly<Record<string, number>>,
  ): void {
    const entries: Iterable<[string, number]> =
      lotSizeBySecurity instanceof Map
        ? lotSizeBySecurity.entries()
        : Object.entries(lotSizeBySecurity);
    for (const [rawCode, rawLotSize] of entries) {
      assertValidSecurityCode(rawCode);
      if (!Number.isSafeInteger(rawLotSize) || rawLotSize <= 0) {
        throw new InvalidBrokerOrderError(
          `lotSize for ${rawCode} must be a positive safe integer, got ${String(rawLotSize)}`,
        );
      }
      this.lotSizeBySecurity.set(rawCode, rawLotSize);
    }
  }

  registerSecurity(
    securityCode: SecurityCode,
    metadata: BrokerSecurityMetadata,
  ): void {
    assertValidSecurityCode(securityCode);
    this.securityMetaMap.set(securityCode, Object.freeze({ ...metadata }));
    if (metadata.lotSize !== undefined) {
      if (!Number.isSafeInteger(metadata.lotSize) || metadata.lotSize <= 0) {
        throw new InvalidBrokerOrderError(
          `lotSize for ${securityCode} must be a positive safe integer, got ${String(metadata.lotSize)}`,
        );
      }
      this.lotSizeBySecurity.set(securityCode, metadata.lotSize);
    }
    if (
      metadata.preClose !== undefined &&
      Number.isFinite(metadata.preClose) &&
      metadata.preClose > 0
    ) {
      this.dailyPreCloseMap.set(securityCode, metadata.preClose);
    }
  }

  /**
   * 刷新指定标的当日权威昨收 / 除权参考价（用于涨跌停基准价计算，fail-closed 校验正有限数）。
   */
  setDailyPreClose(securityCode: SecurityCode, preClose: number): void {
    assertValidSecurityCode(securityCode);
    if (
      typeof preClose !== 'number' ||
      !Number.isFinite(preClose) ||
      preClose <= 0
    ) {
      throw new InvalidBrokerOrderError(
        `preClose for ${securityCode} must be a positive finite number, got ${String(preClose)}`,
      );
    }
    this.dailyPreCloseMap.set(securityCode, preClose);
  }

  /**
   * 同步观察当前切片行情，用于跨交易日滚动 `dailyPreClose`（涨跌停判定基准）。
   */
  observeSliceBars(slice: PanelSlice, preformattedTradingDay?: string): void {
    assertValidSlice(slice);
    const currentDay =
      preformattedTradingDay ?? formatShanghaiTradingDay(slice.effectiveTime);

    for (const [securityCode, bar] of slice.barsBySecurity) {
      assertValidSecurityCode(securityCode);
      const prevDay = this.lastBarDayMap.get(securityCode);
      if (prevDay !== undefined && prevDay !== currentDay) {
        const prevClose = this.lastBarCloseMap.get(securityCode);
        if (
          prevClose !== undefined &&
          Number.isFinite(prevClose) &&
          prevClose > 0
        ) {
          this.dailyPreCloseMap.set(securityCode, prevClose);
        }
      }
      this.lastBarDayMap.set(securityCode, currentDay);

      if (!this.dailyPreCloseMap.has(securityCode)) {
        const registeredPreClose =
          this.securityMetaMap.get(securityCode)?.preClose;
        if (
          registeredPreClose !== undefined &&
          Number.isFinite(registeredPreClose) &&
          registeredPreClose > 0
        ) {
          this.dailyPreCloseMap.set(securityCode, registeredPreClose);
        } else if (Number.isFinite(bar.open) && bar.open > 0) {
          this.dailyPreCloseMap.set(securityCode, bar.open);
        }
      }

      if (
        bar.isSuspended !== true &&
        Number.isFinite(bar.close) &&
        bar.close > 0
      ) {
        this.lastBarCloseMap.set(securityCode, bar.close);
      }
    }
  }

  /**
   * 日终收盘滚存各标的昨日收盘价，作为下一交易日法定涨跌停基准价。
   */
  settleDayClose(): void {
    for (const [code, close] of this.lastBarCloseMap) {
      if (Number.isFinite(close) && close > 0) {
        this.dailyPreCloseMap.set(code, close);
      }
    }
  }

  /**
   * O(1) 判定是否存在挂起顺延卖单（零数组拷贝与排序分配）。
   */
  hasDeferredSellOrders(): boolean {
    return this.deferredSellByKey.size > 0;
  }

  getDeferredSellOrders(): readonly DeferredSellOrder[] {
    if (this.deferredSellByKey.size === 0) {
      return EMPTY_DEFERRED_SELLS;
    }
    const list = [...this.deferredSellByKey.values()];
    list.sort((a, b) => compareOrderRequestsDeterministic(a.order, b.order));
    return Object.freeze(list);
  }

  /**
   * 内部净额轧差（仅当 `broker.nettingMode === 'INTERNAL_NETTING'` 且 `ledger.nettingMode === 'INTERNAL_NETTING'` 时生效）：
   * 同刻同 `securityCode` 的跨策略反向买卖意图按参考价直接内部划转相抵（零外部费用，
   * 买方强制记 `virtualT1FrozenShares`），仅将剩余净额交由外部 `executeSells` / `executeBuys` 撮合。
   */
  executeInternalNetting(
    input: ExecuteInternalNettingInput,
  ): ExecuteInternalNettingResult {
    assertValidSlice(input.slice);
    this.observeSliceBars(input.slice);

    const mode = input.executionModeOverride ?? this.executionMode;
    const nettingFills: InternalNettingReceipt[] = [];
    const nettedSellSharesByKey = new Map<string, number>();
    const nettedBuySharesByKey = new Map<string, number>();

    if (
      this.nettingMode !== NETTING_MODE.INTERNAL_NETTING ||
      input.ledger.nettingMode !== NETTING_MODE.INTERNAL_NETTING ||
      input.sellOrders.length === 0 ||
      input.buyOrders.length === 0
    ) {
      return Object.freeze({
        nettingFills: Object.freeze([]),
        remainingSellOrders: Object.freeze([...input.sellOrders]),
        remainingBuyOrders: Object.freeze([...input.buyOrders]),
        nettedSellSharesByKey,
        nettedBuySharesByKey,
      });
    }

    const sortedSells = [...input.sellOrders].sort(
      compareOrderRequestsDeterministic,
    );
    const sortedBuys = [...input.buyOrders].sort(
      compareOrderRequestsDeterministic,
    );

    const sellRemByIndex = sortedSells.map((order) =>
      order.sizing.kind === ORDER_SIZING_KIND.EXACT_SHARES
        ? Math.max(0, order.sizing.shares)
        : 0,
    );
    const buyRemByIndex = sortedBuys.map((order) => {
      if (order.sizing.kind === ORDER_SIZING_KIND.EXACT_SHARES) {
        return Math.max(0, order.sizing.shares);
      }
      return Math.max(0, order.sizing.requestedQuantity);
    });

    const candidateCodes = new Set<SecurityCode>();
    for (const s of sortedSells) {
      candidateCodes.add(s.securityCode);
    }

    const sortedCodes = [...candidateCodes].sort((a, b) =>
      a < b ? -1 : a > b ? 1 : 0,
    );

    for (const securityCode of sortedCodes) {
      const effectiveLot = resolveEffectiveLotSize(
        this.getLotSizeForSecurity(securityCode),
        this.allowFractionalShares,
      );
      const bar = input.slice.barsBySecurity.get(securityCode);
      const auctionHint = this.getAuctionHint(input.slice, securityCode);
      if (
        !bar ||
        bar.isSuspended === true ||
        auctionHint?.auctionStatus === AUCTION_STATUS.SUSPENDED
      ) {
        continue;
      }
      if (
        auctionHint === undefined &&
        this.limitCheckMode === LIMIT_CHECK_MODE.ONE_WORD &&
        (this.isBarOneWordLimitDown(securityCode, bar) ||
          this.isBarOneWordLimitUp(securityCode, bar))
      ) {
        continue;
      }
      const refYuan =
        mode === EXECUTION_MODE.NEXT_BAR_OPEN ? bar.open : bar.close;
      if (!Number.isFinite(refYuan) || refYuan <= 0) {
        continue;
      }
      const referencePriceLi = yuanToLi(refYuan);
      if (referencePriceLi <= 0n) {
        continue;
      }
      const limitBlocked =
        auctionHint !== undefined
          ? this.isAuctionLimitDownBlocked(
              securityCode,
              bar,
              referencePriceLi,
              auctionHint,
            ) ||
            this.isAuctionLimitUpBlocked(
              securityCode,
              bar,
              referencePriceLi,
              auctionHint,
            )
          : this.limitCheckMode === LIMIT_CHECK_MODE.TOUCH &&
            (this.isTouchLimitDown(securityCode, bar, referencePriceLi) ||
              this.isTouchLimitUp(securityCode, bar, referencePriceLi));
      if (limitBlocked) {
        continue;
      }

      for (let si = 0; si < sortedSells.length; si += 1) {
        const sellOrder = sortedSells[si];
        if (
          sellOrder.securityCode !== securityCode ||
          sellRemByIndex[si] <= 0
        ) {
          continue;
        }
        if (
          sellOrder.orderType === ORDER_TYPE.STOP ||
          sellOrder.orderType === ORDER_TYPE.LIMIT
        ) {
          continue;
        }

        for (let bi = 0; bi < sortedBuys.length; bi += 1) {
          if (sellRemByIndex[si] <= 0) {
            break;
          }
          const buyOrder = sortedBuys[bi];
          if (
            buyOrder.securityCode !== securityCode ||
            buyRemByIndex[bi] <= 0 ||
            buyOrder.strategyId === sellOrder.strategyId
          ) {
            continue;
          }
          if (buyOrder.orderType === ORDER_TYPE.LIMIT) {
            continue;
          }

          const buyerLogical = input.ledger.getLogicalPosition({
            strategyId: buyOrder.strategyId,
            securityCode,
          });
          const buyerIsFreshOpen =
            buyerLogical === undefined || buyerLogical.shares === 0;
          if (buyerIsFreshOpen && buyOrder.entryAnchors === undefined) {
            continue;
          }

          const sellerSellable = input.ledger.getLogicalSellableShares({
            strategyId: sellOrder.strategyId,
            securityCode,
          });
          const physSellable =
            input.ledger.getPhysicalPosition(securityCode)?.sellableShares ?? 0;
          const maxSellerCanTransfer = Math.min(
            sellRemByIndex[si],
            sellerSellable,
            physSellable,
          );
          if (maxSellerCanTransfer <= 0) {
            continue;
          }

          let maxBuyerCanReceive = buyRemByIndex[bi];
          if (input.ledger.cashPoolMode === CASH_POOL_MODE.ISOLATED) {
            const buyerCashLi = input.ledger.getAvailableCashLi(
              buyOrder.strategyId,
            );
            const affordable = Number(buyerCashLi / referencePriceLi);
            maxBuyerCanReceive = Math.min(maxBuyerCanReceive, affordable);
          }
          const rawMatch = Math.min(maxSellerCanTransfer, maxBuyerCanReceive);
          const matchedShares =
            Math.floor(rawMatch / effectiveLot) * effectiveLot;
          if (matchedShares <= 0) {
            continue;
          }

          const receipt = input.ledger.recordInternalNettingTransfer({
            securityCode,
            sellerStrategyId: sellOrder.strategyId,
            buyerStrategyId: buyOrder.strategyId,
            shares: matchedShares,
            referencePriceLi,
            effectiveTime: input.slice.effectiveTime,
            ...(buyOrder.entryAnchors !== undefined
              ? { buyerEntryAnchors: buyOrder.entryAnchors }
              : {}),
          });

          nettingFills.push(receipt);
          sellRemByIndex[si] -= matchedShares;
          buyRemByIndex[bi] -= matchedShares;

          const sellEncoded = encodeStrategySecurityKey({
            strategyId: sellOrder.strategyId,
            securityCode,
          });
          const buyEncoded = encodeStrategySecurityKey({
            strategyId: buyOrder.strategyId,
            securityCode,
          });
          nettedSellSharesByKey.set(
            sellEncoded,
            (nettedSellSharesByKey.get(sellEncoded) ?? 0) + matchedShares,
          );
          nettedBuySharesByKey.set(
            buyEncoded,
            (nettedBuySharesByKey.get(buyEncoded) ?? 0) + matchedShares,
          );
        }
      }
    }

    const remainingSellOrders: OrderRequest[] = [];
    for (let si = 0; si < sortedSells.length; si += 1) {
      if (sellRemByIndex[si] > 0) {
        const orig = sortedSells[si];
        remainingSellOrders.push(
          Object.freeze({
            ...orig,
            sizing: Object.freeze({
              kind: 'EXACT_SHARES' as const,
              shares: sellRemByIndex[si],
            }),
          }),
        );
      }
    }

    const remainingBuyOrders: OrderRequest[] = [];
    for (let bi = 0; bi < sortedBuys.length; bi += 1) {
      if (buyRemByIndex[bi] > 0) {
        const orig = sortedBuys[bi];
        const nextSizing =
          orig.sizing.kind === ORDER_SIZING_KIND.CASH_BUFFER_RATIO
            ? Object.freeze({
                kind: 'CASH_BUFFER_RATIO' as const,
                bufferRatio: orig.sizing.bufferRatio,
                requestedQuantity: buyRemByIndex[bi],
              })
            : Object.freeze({
                kind: 'EXACT_SHARES' as const,
                shares: buyRemByIndex[bi],
              });
        remainingBuyOrders.push(
          Object.freeze({
            ...orig,
            sizing: nextSizing,
          }),
        );
      }
    }

    return Object.freeze({
      nettingFills: Object.freeze(nettingFills),
      remainingSellOrders: Object.freeze(remainingSellOrders),
      remainingBuyOrders: Object.freeze(remainingBuyOrders),
      nettedSellSharesByKey,
      nettedBuySharesByKey,
    });
  }

  /**
   * `[6]` 卖单撮合结算：
   * - 合并历史顺延挂起卖单与本时点新卖单，按确定性排序键执行；
   * - 停牌 / 一字跌停卖单顺延挂起且不释放现金；
   * - 支持 `STOP` 跳空低开按开盘价成交 / 盘中触价按止损价成交；
   * - 校验 A 股物理与逻辑虚拟 T+1 冻结。
   */
  executeSells(input: ExecuteBrokerOrdersInput): ExecuteSellsResult {
    assertValidSlice(input.slice);
    this.observeSliceBars(input.slice);

    const mode = input.executionModeOverride ?? this.executionMode;
    const candidateByKey = new Map<
      string,
      {
        readonly order: OrderRequest;
        readonly submittedAt: Date;
        readonly isNew: boolean;
      }
    >();

    for (const [encodedKey, deferred] of this.deferredSellByKey) {
      candidateByKey.set(encodedKey, {
        order: deferred.order,
        submittedAt: deferred.submittedAt,
        isNew: false,
      });
    }

    for (let i = 0; i < input.orders.length; i += 1) {
      const order = input.orders[i];
      if (!order || order.side !== ORDER_SIDE.SELL) {
        throw new InvalidBrokerOrderError(
          `executeSells only accepts side='SELL' orders (index ${i})`,
        );
      }
      assertValidStrategyId(order.strategyId);
      assertValidSecurityCode(order.securityCode);

      const encodedKey = encodeStrategySecurityKey({
        strategyId: order.strategyId,
        securityCode: order.securityCode,
      });
      const existing = candidateByKey.get(encodedKey);
      if (existing) {
        candidateByKey.set(encodedKey, {
          order: mergeSellOrderPair(existing.order, order),
          submittedAt: existing.submittedAt,
          isNew: true,
        });
      } else {
        candidateByKey.set(encodedKey, {
          order,
          submittedAt: new Date(input.slice.effectiveTime.getTime()),
          isNew: true,
        });
      }
    }

    const sortedCandidates = [...candidateByKey.entries()].sort((a, b) =>
      compareOrderRequestsDeterministic(a[1].order, b[1].order),
    );

    const fills: BrokerFillRecord[] = [];
    const rejections: BrokerRejectionRecord[] = [];
    const nextDeferred = new Map<string, DeferredSellOrder>();

    for (const [encodedKey, entry] of sortedCandidates) {
      const { order, submittedAt, isNew } = entry;
      const key = {
        strategyId: order.strategyId,
        securityCode: order.securityCode,
      };
      const logical = input.ledger.getLogicalPosition(key);

      if (
        !logical ||
        logical.lifecycleState !== POSITION_LIFECYCLE.OPENED ||
        logical.shares <= 0
      ) {
        if (isNew) {
          rejections.push(
            this.recordRejection(
              input.ledger,
              order,
              BROKER_REASON.INSUFFICIENT_SHARES,
              `No open logical position to sell for ${encodedKey}`,
              input.slice.effectiveTime,
            ),
          );
        }
        continue;
      }

      const securityLotSize = this.getLotSizeForSecurity(order.securityCode);
      const rawShares =
        order.sizing.kind === ORDER_SIZING_KIND.EXACT_SHARES
          ? order.sizing.shares
          : logical.shares;
      const cappedShares = Math.min(rawShares, logical.shares);
      const isFullLiquidation = cappedShares === logical.shares;
      const sellShares = isFullLiquidation
        ? cappedShares
        : floorSharesToLot(
            cappedShares,
            securityLotSize,
            this.allowFractionalShares,
          );

      if (sellShares <= 0) {
        rejections.push(
          this.recordRejection(
            input.ledger,
            order,
            BROKER_REASON.INVALID_LOT_SIZE,
            `Sell quantity ${rawShares} floors below lotSize ${securityLotSize}`,
            input.slice.effectiveTime,
          ),
        );
        continue;
      }

      const bar = input.slice.barsBySecurity.get(order.securityCode);
      if (!bar) {
        nextDeferred.set(
          encodedKey,
          this.createDeferredSell(
            order,
            BROKER_REASON.MISSING_BAR,
            submittedAt,
            input.slice.effectiveTime,
          ),
        );
        continue;
      }

      const auctionHint = this.getAuctionHint(input.slice, order.securityCode);
      if (
        bar.isSuspended === true ||
        auctionHint?.auctionStatus === AUCTION_STATUS.SUSPENDED
      ) {
        nextDeferred.set(
          encodedKey,
          this.createDeferredSell(
            order,
            BROKER_REASON.SELL_DEFERRED_SUSPENDED,
            submittedAt,
            input.slice.effectiveTime,
          ),
        );
        continue;
      }

      // 判定基准成交价（支持 STOP 跳空低开成交价、LIMIT 限价与 MARKET）
      let basePriceLi: Li | null = null;
      if (
        order.orderType === ORDER_TYPE.STOP &&
        order.stopPriceLi !== undefined
      ) {
        const barOpenLi = yuanToLi(bar.open);
        const barLowLi = yuanToLi(bar.low);
        if (barOpenLi <= order.stopPriceLi) {
          // 跳空低开直接按开盘价成交
          basePriceLi = barOpenLi;
        } else if (barLowLi <= order.stopPriceLi) {
          // 盘中触及止损价按止损价成交
          basePriceLi = order.stopPriceLi;
        } else {
          nextDeferred.set(
            encodedKey,
            this.createDeferredSell(
              order,
              BROKER_REASON.STOP_NOT_TRIGGERED,
              submittedAt,
              input.slice.effectiveTime,
            ),
          );
          continue;
        }
      } else {
        const refYuan =
          mode === EXECUTION_MODE.NEXT_BAR_OPEN ? bar.open : bar.close;
        if (!Number.isFinite(refYuan) || refYuan <= 0) {
          rejections.push(
            this.recordRejection(
              input.ledger,
              order,
              BROKER_REASON.INVALID_PRICE,
              `Invalid bar price ${String(refYuan)} for ${order.securityCode}`,
              input.slice.effectiveTime,
            ),
          );
          continue;
        }
        basePriceLi = yuanToLi(refYuan);
      }

      const isLimitDownBlocked =
        auctionHint !== undefined
          ? this.isAuctionLimitDownBlocked(
              order.securityCode,
              bar,
              basePriceLi,
              auctionHint,
            )
          : this.limitCheckMode === LIMIT_CHECK_MODE.TOUCH
            ? this.isTouchLimitDown(order.securityCode, bar, basePriceLi)
            : this.isBarOneWordLimitDown(order.securityCode, bar);
      if (isLimitDownBlocked) {
        nextDeferred.set(
          encodedKey,
          this.createDeferredSell(
            order,
            BROKER_REASON.SELL_BLOCKED_LIMIT_DOWN,
            submittedAt,
            input.slice.effectiveTime,
          ),
        );
        continue;
      }

      if (
        order.orderType === ORDER_TYPE.LIMIT &&
        order.limitPriceLi !== undefined
      ) {
        if (basePriceLi < order.limitPriceLi) {
          nextDeferred.set(
            encodedKey,
            this.createDeferredSell(
              order,
              BROKER_REASON.LIMIT_NOT_MET,
              submittedAt,
              input.slice.effectiveTime,
            ),
          );
          continue;
        }
      }

      // A 股物理 + 虚拟 T+1 冻结校验
      const logicalSellable = input.ledger.getLogicalSellableShares(key);
      const physical = input.ledger.getPhysicalPosition(order.securityCode);
      const physicalSellable = physical?.sellableShares ?? 0;
      const effectiveSellable = Math.min(logicalSellable, physicalSellable);

      if (sellShares > effectiveSellable) {
        const isT1Locked =
          logical.virtualT1FrozenShares > 0 ||
          (physical !== undefined &&
            physical.totalShares > physical.sellableShares);
        if (this.deferT1LockedSells && isT1Locked) {
          nextDeferred.set(
            encodedKey,
            this.createDeferredSell(
              order,
              BROKER_REASON.SELL_DEFERRED_T1_LOCKED,
              submittedAt,
              input.slice.effectiveTime,
            ),
          );
          continue;
        }
        rejections.push(
          this.recordRejection(
            input.ledger,
            order,
            isT1Locked ? 'T1_LOCKED_SHARES' : 'INSUFFICIENT_SHARES',
            `Sellable shares insufficient for ${encodedKey}: requested=${sellShares}, logicalSellable=${logicalSellable}, physicalSellable=${physicalSellable}`,
            input.slice.effectiveTime,
          ),
        );
        continue;
      }

      const fillPriceLi = this.applyBrokerSlippageLi(
        basePriceLi,
        ORDER_SIDES.SELL,
      );
      if (fillPriceLi <= 0n) {
        rejections.push(
          this.recordRejection(
            input.ledger,
            order,
            BROKER_REASON.INVALID_PRICE,
            `Post-slippage sell price <= 0 for ${order.securityCode}`,
            input.slice.effectiveTime,
          ),
        );
        continue;
      }

      const fees = this.feeEnabled
        ? calculateExecutionFeesLi(
            ORDER_SIDES.SELL,
            fillPriceLi,
            sellShares,
            order.securityCode,
            this.feeConfig,
          )
        : ZERO_FEES_LI;

      const receipt = input.ledger.recordSellFill({
        strategyId: order.strategyId,
        securityCode: order.securityCode,
        shares: sellShares,
        priceLi: fillPriceLi,
        effectiveTime: input.slice.effectiveTime,
        feesLi: fees.totalFeesLi,
      });

      this.orderSequence += 1;
      fills.push(
        Object.freeze({
          orderId: `ord-${input.slice.effectiveTime.getTime()}-S-${this.orderSequence}`,
          strategyId: receipt.strategyId,
          securityCode: receipt.securityCode,
          side: ORDER_SIDE.SELL,
          shares: receipt.shares,
          priceLi: receipt.priceLi,
          turnoverLi: receipt.turnoverLi,
          fees: Object.freeze({ ...fees }),
          netCashDeltaLi: receipt.netProceedsLi,
          realizedPnlLi: receipt.realizedPnlLi,
          effectiveTime: new Date(receipt.effectiveTime.getTime()),
          ...(order.reason !== undefined ? { reason: order.reason } : {}),
        }),
      );
    }

    this.deferredSellByKey.clear();
    for (const [k, v] of nextDeferred) {
      this.deferredSellByKey.set(k, v);
    }

    const deferredList = this.getDeferredSellOrders();
    return Object.freeze({
      fills: Object.freeze(fills),
      rejections: Object.freeze(rejections),
      deferredSells: deferredList,
    });
  }

  /**
   * `[7]` 买单撮合结算：
   * - 按确定性排序键 `(priorityScore DESC, securityCode ASC, strategyId ASC)` 逐笔校验并成交；
   * - 停牌 / 一字涨停拒单并写入 `REJECTED` 生命周期态；
   * - `CASH_BUFFER_RATIO` 订单直通 `recomputeNextBarOpenBuyQuantity()` 逐笔到“厘”重算股数；
   * - 买入成交固化 `EntryAnchorEnvelope` 至逻辑子账本。
   */
  executeBuys(input: ExecuteBrokerOrdersInput): ExecuteBuysResult {
    assertValidSlice(input.slice);
    this.observeSliceBars(input.slice);

    const mode = input.executionModeOverride ?? this.executionMode;

    for (let i = 0; i < input.orders.length; i += 1) {
      const order = input.orders[i];
      if (!order || order.side !== ORDER_SIDE.BUY) {
        throw new InvalidBrokerOrderError(
          `executeBuys only accepts side='BUY' orders (index ${i})`,
        );
      }
      assertValidStrategyId(order.strategyId);
      assertValidSecurityCode(order.securityCode);
    }

    const sortedOrders = [...input.orders].sort(
      compareOrderRequestsDeterministic,
    );

    const fills: BrokerFillRecord[] = [];
    const rejections: BrokerRejectionRecord[] = [];

    for (const order of sortedOrders) {
      const bar = input.slice.barsBySecurity.get(order.securityCode);
      if (!bar) {
        rejections.push(
          this.recordRejection(
            input.ledger,
            order,
            BROKER_REASON.MISSING_BAR,
            `Missing bar for ${order.securityCode}`,
            input.slice.effectiveTime,
          ),
        );
        continue;
      }

      const auctionHint = this.getAuctionHint(input.slice, order.securityCode);
      if (
        bar.isSuspended === true ||
        auctionHint?.auctionStatus === AUCTION_STATUS.SUSPENDED
      ) {
        rejections.push(
          this.recordRejection(
            input.ledger,
            order,
            BROKER_REASON.BUY_REJECTED_SUSPENDED,
            `Security ${order.securityCode} is suspended`,
            input.slice.effectiveTime,
          ),
        );
        continue;
      }

      if (
        auctionHint === undefined &&
        this.limitCheckMode === LIMIT_CHECK_MODE.ONE_WORD &&
        this.isBarOneWordLimitUp(order.securityCode, bar)
      ) {
        rejections.push(
          this.recordRejection(
            input.ledger,
            order,
            BROKER_REASON.BUY_REJECTED_LIMIT_UP,
            `Security ${order.securityCode} hit one-word limit up`,
            input.slice.effectiveTime,
          ),
        );
        continue;
      }

      const refYuan =
        mode === EXECUTION_MODE.NEXT_BAR_OPEN ? bar.open : bar.close;
      if (!Number.isFinite(refYuan) || refYuan <= 0) {
        rejections.push(
          this.recordRejection(
            input.ledger,
            order,
            BROKER_REASON.INVALID_PRICE,
            `Invalid bar price ${String(refYuan)} for ${order.securityCode}`,
            input.slice.effectiveTime,
          ),
        );
        continue;
      }

      let basePriceLi = yuanToLi(refYuan);
      const isBuyLimitUpBlocked =
        auctionHint !== undefined
          ? this.isAuctionLimitUpBlocked(
              order.securityCode,
              bar,
              basePriceLi,
              auctionHint,
            )
          : this.limitCheckMode === LIMIT_CHECK_MODE.TOUCH &&
            this.isTouchLimitUp(order.securityCode, bar, basePriceLi);
      if (isBuyLimitUpBlocked) {
        rejections.push(
          this.recordRejection(
            input.ledger,
            order,
            BROKER_REASON.BUY_REJECTED_LIMIT_UP,
            auctionHint !== undefined
              ? `Security ${order.securityCode} blocked at auction limit up (askVol1Lots=${auctionHint.askVol1Lots})`
              : `Security ${order.securityCode} touched limit up`,
            input.slice.effectiveTime,
          ),
        );
        continue;
      }
      if (
        order.orderType === ORDER_TYPE.LIMIT &&
        order.limitPriceLi !== undefined
      ) {
        if (basePriceLi > order.limitPriceLi) {
          rejections.push(
            this.recordRejection(
              input.ledger,
              order,
              BROKER_REASON.BUY_REJECTED_LIMIT_PRICE,
              `Buy price ${basePriceLi}n exceeds limit ${order.limitPriceLi}n`,
              input.slice.effectiveTime,
            ),
          );
          continue;
        }
        basePriceLi =
          basePriceLi < order.limitPriceLi ? basePriceLi : order.limitPriceLi;
      }

      const fillPriceLi = this.applyBrokerSlippageLi(
        basePriceLi,
        ORDER_SIDES.BUY,
      );
      if (fillPriceLi <= 0n) {
        rejections.push(
          this.recordRejection(
            input.ledger,
            order,
            BROKER_REASON.INVALID_PRICE,
            `Post-slippage buy price <= 0 for ${order.securityCode}`,
            input.slice.effectiveTime,
          ),
        );
        continue;
      }

      const securityLotSize = this.getLotSizeForSecurity(order.securityCode);
      const availableCashLi = input.ledger.getAvailableCashLi(order.strategyId);
      let buyShares = 0;

      if (order.sizing.kind === ORDER_SIZING_KIND.CASH_BUFFER_RATIO) {
        const effectiveMacroRegime =
          input.slice.blackboard.get(MACRO_REGIME_CONTEXT_KEY) ??
          this.macroRegime;
        buyShares = recomputeNextBarOpenBuyQuantity({
          cashLi: availableCashLi,
          fillPriceLi,
          requestedQuantity: order.sizing.requestedQuantity,
          cashAllocationRatio: order.sizing.bufferRatio,
          lotSize: securityLotSize,
          securityCode: order.securityCode,
          feeEnabled: this.feeEnabled,
          feeConfig: this.feeConfig,
          macroRegime: effectiveMacroRegime,
          allowFractionalShares: this.allowFractionalShares,
        });
        if (buyShares <= 0) {
          rejections.push(
            this.recordRejection(
              input.ledger,
              order,
              BROKER_REASON.INSUFFICIENT_CASH,
              `recomputeNextBarOpenBuyQuantity returned 0 for ${order.securityCode} (cash=${availableCashLi}n, fillPrice=${fillPriceLi}n)`,
              input.slice.effectiveTime,
            ),
          );
          continue;
        }
      } else {
        buyShares = floorSharesToLot(
          order.sizing.shares,
          securityLotSize,
          this.allowFractionalShares,
        );
        if (buyShares <= 0) {
          rejections.push(
            this.recordRejection(
              input.ledger,
              order,
              BROKER_REASON.INVALID_LOT_SIZE,
              `Buy quantity ${order.sizing.shares} floors below lotSize ${securityLotSize}`,
              input.slice.effectiveTime,
            ),
          );
          continue;
        }
      }

      const existingLogical = input.ledger.getLogicalPosition({
        strategyId: order.strategyId,
        securityCode: order.securityCode,
      });
      const isFreshOpen =
        existingLogical === undefined || existingLogical.shares === 0;
      if (isFreshOpen && order.entryAnchors === undefined) {
        rejections.push(
          this.recordRejection(
            input.ledger,
            order,
            BROKER_REASON.MISSING_ENTRY_ANCHORS,
            `Opening buy order for ${order.strategyId}::${order.securityCode} requires entryAnchors`,
            input.slice.effectiveTime,
          ),
        );
        continue;
      }

      const fees = this.feeEnabled
        ? calculateExecutionFeesLi(
            ORDER_SIDES.BUY,
            fillPriceLi,
            buyShares,
            order.securityCode,
            this.feeConfig,
          )
        : ZERO_FEES_LI;
      const totalRequiredLi =
        fillPriceLi * BigInt(buyShares) + fees.totalFeesLi;

      if (availableCashLi < totalRequiredLi) {
        rejections.push(
          this.recordRejection(
            input.ledger,
            order,
            BROKER_REASON.INSUFFICIENT_CASH,
            `Insufficient cash for buy ${order.strategyId}::${order.securityCode}: required=${totalRequiredLi}n, available=${availableCashLi}n`,
            input.slice.effectiveTime,
          ),
        );
        continue;
      }

      const receipt = input.ledger.recordBuyFill({
        strategyId: order.strategyId,
        securityCode: order.securityCode,
        shares: buyShares,
        priceLi: fillPriceLi,
        effectiveTime: input.slice.effectiveTime,
        ...(order.entryAnchors !== undefined
          ? { entryAnchors: order.entryAnchors }
          : {}),
        feesLi: fees.totalFeesLi,
      });

      this.orderSequence += 1;
      fills.push(
        Object.freeze({
          orderId: `ord-${input.slice.effectiveTime.getTime()}-B-${this.orderSequence}`,
          strategyId: receipt.strategyId,
          securityCode: receipt.securityCode,
          side: ORDER_SIDE.BUY,
          shares: receipt.shares,
          priceLi: receipt.priceLi,
          turnoverLi: receipt.turnoverLi,
          fees: Object.freeze({ ...fees }),
          netCashDeltaLi: receipt.netCashDeltaLi,
          effectiveTime: new Date(receipt.effectiveTime.getTime()),
          ...(order.reason !== undefined ? { reason: order.reason } : {}),
        }),
      );
    }

    return Object.freeze({
      fills: Object.freeze(fills),
      rejections: Object.freeze(rejections),
    });
  }

  /**
   * 查询某标的当日法定涨跌停价格（直接复用 `@app/market-data` `calculatePriceLimits`，保留 ETF 3 位小数精度）。
   */
  getSecurityPriceLimits(
    securityCode: SecurityCode,
    effectiveTimestampMs?: number,
  ): { readonly limitUp: number; readonly limitDown: number } | undefined {
    const prevClose = this.dailyPreCloseMap.get(securityCode);
    if (prevClose === undefined || prevClose <= 0) {
      return undefined;
    }
    const meta = this.securityMetaMap.get(securityCode);
    return calculatePriceLimits(
      prevClose,
      securityCode,
      meta?.name,
      effectiveTimestampMs,
    );
  }

  private getLimitOptions(bar: StrategyBar): OneWordLimitOptions {
    return {
      toleranceRatio: this.priceLimitToleranceRatio,
      effectiveTimestampMs: bar.timestamp.getTime(),
    };
  }

  private isBarOneWordLimitUp(
    securityCode: SecurityCode,
    bar: StrategyBar,
  ): boolean {
    if (!this.enforcePriceLimits) {
      return false;
    }
    const prevClose = this.dailyPreCloseMap.get(securityCode);
    if (prevClose === undefined || prevClose <= 0) {
      return false;
    }
    const meta = this.securityMetaMap.get(securityCode);
    return isOneWordLimitUp(
      bar,
      prevClose,
      meta?.name,
      this.getLimitOptions(bar),
    );
  }

  private applyBrokerSlippageLi(basePriceLi: Li, side: OrderSide): Li {
    if (this.minSlippageLi === 0n) {
      return applySlippageLi(basePriceLi, side, this.slippageRatio);
    }
    const ratioSlipLi = applyRatioLi(basePriceLi, this.slippageRatio);
    const effectiveSlipLi =
      ratioSlipLi >= this.minSlippageLi ? ratioSlipLi : this.minSlippageLi;
    if (side === ORDER_SIDES.BUY) {
      return basePriceLi + effectiveSlipLi;
    }
    const rawSellLi = basePriceLi - effectiveSlipLi;
    return rawSellLi >= 1n ? rawSellLi : 1n;
  }

  private getLimitPricesLi(
    securityCode: SecurityCode,
    bar: StrategyBar,
  ): { readonly limitUpLi: Li; readonly limitDownLi: Li } | undefined {
    if (!this.enforcePriceLimits) {
      return undefined;
    }
    const limits = this.getSecurityPriceLimits(
      securityCode,
      bar.timestamp.getTime(),
    );
    if (limits === undefined) {
      return undefined;
    }
    return {
      limitUpLi: yuanToLi(limits.limitUp),
      limitDownLi: yuanToLi(limits.limitDown),
    };
  }

  private getAuctionHint(
    slice: PanelSlice,
    securityCode: SecurityCode,
  ): AuctionExecutionHint | undefined {
    return slice.tickKind === TICK_KIND.MARKET_OPEN_0930
      ? slice.auctionExecutionHints?.get(securityCode)
      : undefined;
  }

  private isAuctionLimitBlocked(
    side: 'UP' | 'DOWN',
    securityCode: SecurityCode,
    bar: StrategyBar,
    basePriceLi: Li,
    hint: AuctionExecutionHint,
  ): boolean {
    if (
      !this.enforcePriceLimits ||
      hint.assetClass === AUCTION_ASSET_CLASS.INDEX ||
      hint.auctionStatus !== AUCTION_STATUS.MATCHED
    ) {
      return false;
    }
    const fallback = this.getLimitPricesLi(securityCode, bar);
    const limitLi =
      side === LIMIT_SIDE.UP
        ? (hint.limitUpLi ?? fallback?.limitUpLi)
        : (hint.limitDownLi ?? fallback?.limitDownLi);
    if (limitLi === undefined || limitLi === null) {
      return false;
    }
    const hitLimit =
      side === LIMIT_SIDE.UP ? basePriceLi >= limitLi : basePriceLi <= limitLi;
    if (!hitLimit) {
      return false;
    }
    const opposingVol =
      side === LIMIT_SIDE.UP ? hint.askVol1Lots : hint.bidVol1Lots;
    return opposingVol === 0 || this.limitCheckMode === LIMIT_CHECK_MODE.TOUCH;
  }

  private isAuctionLimitUpBlocked(
    securityCode: SecurityCode,
    bar: StrategyBar,
    basePriceLi: Li,
    hint: AuctionExecutionHint,
  ): boolean {
    return this.isAuctionLimitBlocked(
      LIMIT_SIDE.UP,
      securityCode,
      bar,
      basePriceLi,
      hint,
    );
  }

  private isAuctionLimitDownBlocked(
    securityCode: SecurityCode,
    bar: StrategyBar,
    basePriceLi: Li,
    hint: AuctionExecutionHint,
  ): boolean {
    return this.isAuctionLimitBlocked(
      LIMIT_SIDE.DOWN,
      securityCode,
      bar,
      basePriceLi,
      hint,
    );
  }

  private isTouchLimitUp(
    securityCode: SecurityCode,
    bar: StrategyBar,
    basePriceLi: Li,
  ): boolean {
    const limitsLi = this.getLimitPricesLi(securityCode, bar);
    return limitsLi !== undefined && basePriceLi >= limitsLi.limitUpLi;
  }

  private isTouchLimitDown(
    securityCode: SecurityCode,
    bar: StrategyBar,
    basePriceLi: Li,
  ): boolean {
    const limitsLi = this.getLimitPricesLi(securityCode, bar);
    return limitsLi !== undefined && basePriceLi <= limitsLi.limitDownLi;
  }

  private isBarOneWordLimitDown(
    securityCode: SecurityCode,
    bar: StrategyBar,
  ): boolean {
    if (!this.enforcePriceLimits) {
      return false;
    }
    const prevClose = this.dailyPreCloseMap.get(securityCode);
    if (prevClose === undefined || prevClose <= 0) {
      return false;
    }
    const meta = this.securityMetaMap.get(securityCode);
    return isOneWordLimitDown(
      bar,
      prevClose,
      meta?.name,
      this.getLimitOptions(bar),
    );
  }

  private createDeferredSell(
    order: OrderRequest,
    reason: BrokerDeferReason,
    submittedAt: Date,
    lastCheckedAt: Date,
  ): DeferredSellOrder {
    return Object.freeze({
      status: 'DEFERRED' as const,
      order,
      reason,
      submittedAt: new Date(submittedAt.getTime()),
      lastCheckedAt: new Date(lastCheckedAt.getTime()),
    });
  }

  private recordRejection(
    ledger: PortfolioLedger,
    order: OrderRequest,
    reason: BrokerRejectionReason,
    detail: string,
    effectiveTime: Date,
  ): BrokerRejectionRecord {
    ledger.recordOrderRejection({
      strategyId: order.strategyId,
      securityCode: order.securityCode,
      effectiveTime,
      reason,
    });
    return Object.freeze({
      status: 'REJECTED' as const,
      strategyId: order.strategyId,
      securityCode: order.securityCode,
      side: order.side,
      reason,
      detail,
      effectiveTime: new Date(effectiveTime.getTime()),
      order,
    });
  }
}
