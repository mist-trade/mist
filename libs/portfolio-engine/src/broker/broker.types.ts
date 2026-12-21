import type {
  FeeConfigLi,
  FeeDetailsLi,
  Li,
  MacroRegimeSnapshot,
} from '@app/strategy';
import type {
  NettingMode,
  OrderRequest,
  PanelSlice,
  PortfolioOrderSide,
  SecurityCode,
  SecurityLotSizeMap,
  StrategyId,
} from '../contracts/types';
import type { InternalNettingReceipt } from '../ledger/ledger.types';
import type { PortfolioLedger } from '../ledger/portfolio-ledger';

export type BrokerExecutionMode = 'same_bar_close' | 'next_bar_open';

export type BrokerLimitCheckMode = 'ONE_WORD' | 'TOUCH';

export type BrokerRejectionReason =
  | 'BUY_REJECTED_SUSPENDED'
  | 'BUY_REJECTED_LIMIT_UP'
  | 'BUY_REJECTED_LIMIT_PRICE'
  | 'INSUFFICIENT_CASH'
  | 'INSUFFICIENT_SHARES'
  | 'T1_LOCKED_SHARES'
  | 'INVALID_LOT_SIZE'
  | 'MISSING_ENTRY_ANCHORS'
  | 'INVALID_PRICE'
  | 'MISSING_BAR';

export type BrokerDeferReason =
  | 'SELL_DEFERRED_SUSPENDED'
  | 'SELL_BLOCKED_LIMIT_DOWN'
  | 'SELL_DEFERRED_T1_LOCKED'
  | 'STOP_NOT_TRIGGERED'
  | 'LIMIT_NOT_MET'
  | 'MISSING_BAR';

export interface BrokerSecurityMetadata {
  readonly name?: string;
  readonly preClose?: number;
  readonly lotSize?: number;
}

export interface MultiAssetBrokerOptions {
  /** 撮合价格口径：`same_bar_close`（收盘价，默认）或 `next_bar_open`（次根开盘价 + STOP 跳空低开撮合）。 */
  readonly executionMode?: BrokerExecutionMode;
  /** 内部净额轧差模式，默认 `DISABLED`。 */
  readonly nettingMode?: NettingMode;
  /** 冲击滑点比例，默认 `0`（显式配置，如 `0.001`）。 */
  readonly slippageRatio?: number;
  /** 单边最小滑点额（整数厘），默认 `0n`；当按比例算得滑点小于该下限时取该下限，卖出成交价保底 1 厘。 */
  readonly minSlippageLi?: Li;
  /** 最小整手股数，默认 `100`（ETF 与股票统一校验）。 */
  readonly lotSize?: number;
  /** 按标的覆写最小整手股数（例如 `000001.SH` 配 `1`，ETF 配 `100`）。 */
  readonly lotSizeBySecurity?:
    | SecurityLotSizeMap
    | Readonly<Record<string, number>>;
  /** 是否允许不足 100 股的单位份额（宽基指数回归对齐），默认 `false`。 */
  readonly allowFractionalShares?: boolean;
  /** 是否计提交易规费（佣金/过户费/印花税），默认 `true`。 */
  readonly feeEnabled?: boolean;
  readonly feeConfig?: FeeConfigLi;
  /** 可选宏观体制快照（透传至 `recomputeNextBarOpenBuyQuantity`）。 */
  readonly macroRegime?: MacroRegimeSnapshot;
  /** 一字涨跌停判定容差（前复权长周期可选），默认 `0`。 */
  readonly priceLimitToleranceRatio?: number;
  /** 是否启用涨跌停检查，默认 `true`；合成/假设收盘价单点回放可显式置 `false`。 */
  readonly enforcePriceLimits?: boolean;
  /** 涨跌停判定模式：`'ONE_WORD'`（默认，四价合一字板）或 `'TOUCH'`（拟成交基准价触及涨跌停价）。 */
  readonly limitCheckMode?: BrokerLimitCheckMode;
  /** 初始标的元数据（名称用于 ST/双创 ETF 涨跌幅识别，preClose 用于首日涨跌停计算）。 */
  readonly securityMetadata?:
    | ReadonlyMap<SecurityCode, BrokerSecurityMetadata>
    | Readonly<Record<SecurityCode, BrokerSecurityMetadata>>;
  /** 是否在卖出遇到 A 股 T+1 冻结时自动顺延至次一可卖 Bar（默认 `false` 保持既有拒单语义）。 */
  readonly deferT1LockedSells?: boolean;
}

export interface BrokerFillRecord {
  readonly orderId: string;
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly side: PortfolioOrderSide;
  readonly shares: number;
  readonly priceLi: Li;
  readonly turnoverLi: Li;
  readonly fees: FeeDetailsLi;
  readonly netCashDeltaLi: Li;
  readonly realizedPnlLi?: Li;
  readonly effectiveTime: Date;
  readonly reason?: string;
}

export interface BrokerRejectionRecord {
  readonly status: 'REJECTED';
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly side: PortfolioOrderSide;
  readonly reason: BrokerRejectionReason;
  readonly detail: string;
  readonly effectiveTime: Date;
  readonly order: OrderRequest;
}

export interface DeferredSellOrder {
  readonly status: 'DEFERRED';
  readonly order: OrderRequest;
  readonly reason: BrokerDeferReason;
  readonly submittedAt: Date;
  readonly lastCheckedAt: Date;
}

export interface ExecuteBrokerOrdersInput {
  readonly slice: PanelSlice;
  readonly orders: readonly OrderRequest[];
  readonly ledger: PortfolioLedger;
  /** 可选单次覆盖撮合口径（例如 next_bar_open 队列在次根执行时显式指定）。 */
  readonly executionModeOverride?: BrokerExecutionMode;
}

export interface ExecuteSellsResult {
  readonly fills: readonly BrokerFillRecord[];
  readonly rejections: readonly BrokerRejectionRecord[];
  readonly deferredSells: readonly DeferredSellOrder[];
}

export interface ExecuteBuysResult {
  readonly fills: readonly BrokerFillRecord[];
  readonly rejections: readonly BrokerRejectionRecord[];
}

export interface ExecuteInternalNettingInput {
  readonly slice: PanelSlice;
  readonly sellOrders: readonly OrderRequest[];
  readonly buyOrders: readonly OrderRequest[];
  readonly ledger: PortfolioLedger;
  readonly executionModeOverride?: BrokerExecutionMode;
}

export interface ExecuteInternalNettingResult {
  readonly nettingFills: readonly InternalNettingReceipt[];
  readonly remainingSellOrders: readonly OrderRequest[];
  readonly remainingBuyOrders: readonly OrderRequest[];
  readonly nettedSellSharesByKey: ReadonlyMap<string, number>;
  readonly nettedBuySharesByKey: ReadonlyMap<string, number>;
}

export interface MultiAssetBrokerCheckpoint {
  readonly dailyPreCloseMap: ReadonlyMap<SecurityCode, number>;
  readonly lastBarCloseMap: ReadonlyMap<SecurityCode, number>;
  readonly lastBarDayMap: ReadonlyMap<SecurityCode, string>;
  readonly deferredSellByKey: ReadonlyMap<string, DeferredSellOrder>;
  readonly orderSequence: number;
}
