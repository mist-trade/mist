export {
  LI_PER_YUAN,
  divHalfUp,
  liToYuan,
  applyRatioLi,
  yuanToLi,
} from './money';
export type { Li } from './money';
export { applySlippageLi, calculateExecutionFeesLi } from './fees';
export type { FeeConfigLi, FeeDetailsLi } from './fees';
export { MarketRiskRegime } from './domain.types';
export type {
  AccountSnapshot,
  AttributedSignal,
  MacroRegimeSnapshot,
  Rule,
  RuleContext,
  SignalAttribution,
  SignalContributor,
  SizingContext,
  SizingResult,
  SizingStrategy,
  SignalGroupInput,
  TradeAction,
  TradeInstruction,
  TradeRejection,
  TradeRejectionReason,
  TradingDecision,
  TradingPositionState,
  Verdict,
} from './domain.types';
export {
  buildOfflineSignalIdempotencyKey,
  compareContributorOrder,
  consolidateGroupByDirection,
  isPositiveBase10IntegerKey,
  toSignalContributor,
} from './consolidation';
export type { ConsolidatedDirectionBuckets } from './consolidation';
export {
  createAllInWithBuffer,
  recomputeNextBarOpenBuyQuantity,
} from './sizing';
export type { RecomputeNextBarBuyParams } from './sizing';
export { resolveIntent } from './intent';
export { groupKeyOf, groupSignals } from './grouping';
export type {
  GroupableSignal,
  SignalGroup,
  SignalGroupDescriptor,
} from './grouping';
export { renderTraceChainOf } from './trace-chain';
