/**
 * 旧单标的交易/撮合/账本/流水线显式隔离入口 (@app/strategy/trading-legacy)。
 *
 * 供过渡期主仓 app（backtest / notification / strategy-dev）与私仓离线回归脚本
 * 显式引用；新模块（含 PortfolioEngine）禁止通过 @app/strategy 顶层入口依赖此处。
 */
export * from '../trading-shared';
export * from './position';
export * from './pipeline';
export {
  createDefaultEntryRules,
  createDefaultExitRules,
  createDefaultRiskRules,
  createEntrySizingRule,
  entryHoldingGate,
  entryPriceGate,
  entryRegimeGate,
  exitSignalRule,
  fallbackRejectionRule,
  firstRiskVerdict,
  firstVerdict,
  riskSystemicCrunchRule,
} from './rules';
export type { RiskRule, RiskRuleContext, RiskVerdict } from './rules';
export { TradingEngine } from './engine';
export type { TradingEngineDeps } from './engine';
export type {
  VirtualFillEvent,
  VirtualFillLogPort,
  VirtualFillSide,
} from './fill-log.port';
export { createVirtualFillAccumulator, foldVirtualFills } from './account-fold';
export type { VirtualFillAccumulator } from './account-fold';
export { groupSignals, groupKeyOf } from './grouping';
export type {
  GroupableSignal,
  SignalGroup,
  SignalGroupDescriptor,
} from './grouping';
export {
  buildTradingManual,
  formatPeriod,
  formatYuan,
  renderTraceChainOf,
} from './manual';
export type { TradingManualInput } from './manual';
export type {
  GoldenScenario,
  GoldenEvent,
  GoldenGroupEvent,
  GoldenSignalSpec,
  GoldenSurveilEvent,
  SerializedLogEntry,
} from './golden';
export { runGoldenScenario, serializeAccount } from './golden';
export {
  ORDER_SIDES,
  ORDER_TYPES,
  ORDER_STATUSES,
  TRADING_LAYER_DEFAULTS,
} from '../strategy.constants';
