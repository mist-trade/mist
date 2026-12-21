/**
 * `libs/portfolio-engine` 领域异常体系（全链路 fail-closed）。
 */

export class PortfolioEngineError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
    this.name = this.constructor.name;
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class InvalidStrategySecurityKeyError extends PortfolioEngineError {
  constructor(message: string) {
    super('INVALID_STRATEGY_SECURITY_KEY', message);
  }
}

export class BlackboardFrozenError extends PortfolioEngineError {
  constructor(message: string) {
    super('BLACKBOARD_FROZEN', message);
  }
}

export class InvalidBlackboardKeyError extends PortfolioEngineError {
  constructor(message: string) {
    super('INVALID_BLACKBOARD_KEY', message);
  }
}

export class InvalidEntryAnchorEnvelopeError extends PortfolioEngineError {
  constructor(message: string) {
    super('INVALID_ENTRY_ANCHOR_ENVELOPE', message);
  }
}

export type PortfolioLedgerErrorCode =
  | 'INVALID_LEDGER_CONFIG'
  | 'INVALID_TIMESTAMP'
  | 'INVALID_QUANTITY'
  | 'INVALID_PRICE'
  | 'INVALID_FEES'
  | 'UNKNOWN_STRATEGY'
  | 'MISSING_ENTRY_ANCHORS'
  | 'INSUFFICIENT_CASH'
  | 'POSITION_NOT_FOUND'
  | 'INSUFFICIENT_LOGICAL_SHARES'
  | 'INSUFFICIENT_LOGICAL_SELLABLE'
  | 'INSUFFICIENT_PHYSICAL_SELLABLE'
  | 'NETTING_DISABLED'
  | 'NETTING_SAME_STRATEGY'
  | 'CASH_TRANSFER_UNSUPPORTED'
  | 'LEDGER_INVARIANT_VIOLATION';

export class PortfolioLedgerError extends PortfolioEngineError {
  override readonly code: PortfolioLedgerErrorCode;

  constructor(code: PortfolioLedgerErrorCode, message: string) {
    super(code, message);
    this.code = code;
  }
}

export class LedgerInvariantViolationError extends PortfolioLedgerError {
  constructor(message: string) {
    super('LEDGER_INVARIANT_VIOLATION', message);
  }
}

export class InvalidPluginAdapterInputError extends PortfolioEngineError {
  constructor(message: string) {
    super('INVALID_PLUGIN_ADAPTER_INPUT', message);
  }
}

export class InvalidRiskLockoutRuleError extends PortfolioEngineError {
  constructor(message: string) {
    super('INVALID_RISK_LOCKOUT_RULE', message);
  }
}

export class InvalidArbiterConfigError extends PortfolioEngineError {
  constructor(message: string) {
    super('INVALID_ARBITER_CONFIG', message);
  }
}

export class InvalidOptimizerInputError extends PortfolioEngineError {
  constructor(message: string) {
    super('INVALID_OPTIMIZER_INPUT', message);
  }
}

export class InvalidExitStateError extends PortfolioEngineError {
  constructor(message: string) {
    super('INVALID_EXIT_STATE', message);
  }
}

export class InvalidRebalancerConfigError extends PortfolioEngineError {
  constructor(message: string) {
    super('INVALID_REBALANCER_CONFIG', message);
  }
}

export class InvalidBrokerOrderError extends PortfolioEngineError {
  constructor(message: string) {
    super('INVALID_BROKER_ORDER', message);
  }
}

export class InvalidPortfolioEngineConfigError extends PortfolioEngineError {
  constructor(message: string) {
    super('INVALID_PORTFOLIO_ENGINE_CONFIG', message);
  }
}

export class InvalidEngineCheckpointError extends PortfolioEngineError {
  constructor(message: string) {
    super('INVALID_ENGINE_CHECKPOINT', message);
  }
}
