import type { FeeConfigLi, Li } from '@app/strategy';
import type {
  EntryAnchorEnvelope,
  LogicalPositionState,
  NettingMode,
  PhysicalPositionState,
  SecurityCode,
  StrategyId,
} from '../contracts/types';

export type LedgerCashPoolMode = 'ISOLATED' | 'SHARED_POOL';

/**
 * 共享资金池模式下 `availableCashByStrategyLi` 的规范池键，确保
 * `sum(availableCashByStrategyLi.values()) === totalPhysicalCashLi` 恒成立。
 */
export const SHARED_CASH_POOL_KEY: StrategyId = '__SHARED_POOL__';

export interface IsolatedCashLedgerOptions {
  readonly cashPoolMode?: 'ISOLATED';
  readonly initialCashByStrategyLi:
    | ReadonlyMap<StrategyId, Li>
    | Readonly<Record<StrategyId, Li>>;
  readonly nettingMode?: NettingMode;
  readonly initialEffectiveTime?: Date;
  readonly feeConfig?: FeeConfigLi;
  /** 可选 T+0 结算白名单（按标的粒度；默认空集，所有标的沿用全池 T+1）。 */
  readonly t0SecurityCodes?:
    | readonly SecurityCode[]
    | ReadonlySet<SecurityCode>;
}

export interface SharedPoolCashLedgerOptions {
  readonly cashPoolMode: 'SHARED_POOL';
  readonly initialCashLi: Li;
  /** 可选策略白名单；省略时允许任意合法 `StrategyId` 共享该资金池。 */
  readonly strategyIds?: readonly StrategyId[];
  readonly nettingMode?: NettingMode;
  readonly initialEffectiveTime?: Date;
  readonly feeConfig?: FeeConfigLi;
  /** 可选 T+0 结算白名单（按标的粒度；默认空集，所有标的沿用全池 T+1）。 */
  readonly t0SecurityCodes?:
    | readonly SecurityCode[]
    | ReadonlySet<SecurityCode>;
}

export type PortfolioLedgerOptions =
  | IsolatedCashLedgerOptions
  | SharedPoolCashLedgerOptions;

export interface BuyFillInput {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly shares: number;
  readonly priceLi: Li;
  readonly effectiveTime: Date;
  /** 首次开仓必填；加仓时可选（提供则刷新固化锚点，省略则沿用原锚点）。 */
  readonly entryAnchors?: EntryAnchorEnvelope;
  /** 可选显式费用（厘）；省略时自动复用 `@app/strategy` 的 `calculateExecutionFeesLi`。 */
  readonly feesLi?: Li;
  readonly feeConfig?: FeeConfigLi;
}

export interface BuyFillReceipt {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly shares: number;
  readonly priceLi: Li;
  readonly turnoverLi: Li;
  readonly feesLi: Li;
  readonly totalCostLi: Li;
  readonly netCashDeltaLi: Li;
  readonly effectiveTime: Date;
}

export interface SellFillInput {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly shares: number;
  readonly priceLi: Li;
  readonly effectiveTime: Date;
  /** 可选显式费用（厘）；省略时自动复用 `@app/strategy` 的 `calculateExecutionFeesLi`。 */
  readonly feesLi?: Li;
  readonly feeConfig?: FeeConfigLi;
}

export interface SellFillReceipt {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly shares: number;
  readonly priceLi: Li;
  readonly turnoverLi: Li;
  readonly feesLi: Li;
  readonly netProceedsLi: Li;
  readonly allocatedBuyFeesLi: Li;
  readonly realizedPnlLi: Li;
  readonly effectiveTime: Date;
}

export interface OrderRejectionInput {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly effectiveTime: Date;
  readonly reason: string;
}

export interface InternalNettingTransferInput {
  readonly securityCode: SecurityCode;
  readonly sellerStrategyId: StrategyId;
  readonly buyerStrategyId: StrategyId;
  readonly shares: number;
  readonly referencePriceLi: Li;
  readonly effectiveTime: Date;
  /** 买方首次建仓必填；加仓时可选。 */
  readonly buyerEntryAnchors?: EntryAnchorEnvelope;
}

export interface InternalNettingReceipt {
  readonly securityCode: SecurityCode;
  readonly sellerStrategyId: StrategyId;
  readonly buyerStrategyId: StrategyId;
  readonly shares: number;
  readonly referencePriceLi: Li;
  readonly notionalLi: Li;
  readonly externalFeesLi: Li;
  readonly effectiveTime: Date;
}

export interface StrategyCashTransferInput {
  readonly fromStrategyId: StrategyId;
  readonly toStrategyId: StrategyId;
  readonly amountLi: Li;
  readonly effectiveTime?: Date;
}

/**
 * 完整账本检查点（用于回滚与快照克隆，包含已平仓标的的历史累计已实现盈亏）。
 */
export interface PortfolioLedgerCheckpoint {
  readonly effectiveTime: Date;
  readonly cashPoolMode: LedgerCashPoolMode;
  readonly nettingMode: NettingMode;
  readonly totalPhysicalCashLi: Li;
  readonly availableCashByStrategyLi: ReadonlyMap<StrategyId, Li>;
  readonly registeredStrategies: ReadonlySet<StrategyId> | null;
  readonly logicalPositions: ReadonlyMap<string, LogicalPositionState>;
  readonly physicalPositions: ReadonlyMap<SecurityCode, PhysicalPositionState>;
}

export interface PortfolioLedgerRestoreOptions {
  readonly t0SecurityCodes?:
    | readonly SecurityCode[]
    | ReadonlySet<SecurityCode>;
  readonly validateRegisteredStrategies?: boolean;
}
