import type { RealtimeStrategyMode } from '@app/config';
import type {
  StrategyBar,
  StrategyMarketSource,
  StrategyRealtimeSource,
  StrategyTrigger,
} from '@app/market-data';
import type {
  BrokerFillRecord,
  BrokerRejectionRecord,
  DecisionFlowCapturedSignal,
  EngineStateCheckpointV1,
  EngineTickKind,
  PortfolioExitSignalEvent,
  PortfolioStepResult,
  RealtimeHydrationSummary,
  RealtimeIngestStatus,
  SecurityCode,
} from '@app/portfolio-engine';
import type { ShadowStrategyCandidate } from '@app/signal';
import type { PortfolioCheckpointWriteInput } from '../live-strategy-persistence.service';

export const SIGNAL_PORTFOLIO_DECISION_SINK = Symbol(
  'SIGNAL_PORTFOLIO_DECISION_SINK',
);

export interface RealtimePortfolioTriggerInput {
  readonly trigger: StrategyTrigger;
  readonly sealedBar: StrategyBar | null;
}

interface RealtimePortfolioStepPayload {
  readonly mode: RealtimeStrategyMode;
  readonly steps: readonly PortfolioStepResult[];
  readonly alphaSignals: readonly DecisionFlowCapturedSignal[];
  readonly exitSignals: readonly PortfolioExitSignalEvent[];
  readonly fills: readonly BrokerFillRecord[];
  readonly rejections: readonly BrokerRejectionRecord[];
  readonly candidates: readonly ShadowStrategyCandidate[];
}

export interface RealtimePortfolioDecisionOutput
  extends RealtimePortfolioStepPayload {
  readonly trigger: {
    readonly securityId: number;
    readonly securityCode: SecurityCode;
    readonly source: StrategyRealtimeSource;
    readonly barTimestampMs: number;
    readonly effectiveMs: number;
    readonly outcome: 'sealed' | 'discarded';
  };
  readonly ingestStatus: RealtimeIngestStatus;
  readonly hasStateChange?: boolean;
  readonly preStepCheckpoint?: EngineStateCheckpointV1 | null;
  readonly postStepCheckpoint?: EngineStateCheckpointV1 | null;
  readonly checkpointWriteInput?: PortfolioCheckpointWriteInput | null;
}

export interface RealtimePortfolioFlushOutput
  extends RealtimePortfolioStepPayload {
  readonly targetEffectiveMs: number;
  readonly flushedBucketCount: number;
  readonly hasStateChange?: boolean;
  readonly preStepCheckpoint?: EngineStateCheckpointV1 | null;
  readonly postStepCheckpoint?: EngineStateCheckpointV1 | null;
  readonly checkpointWriteInput?: PortfolioCheckpointWriteInput | null;
}

/**
 * 组合决策输出端口（为 S3-C 重构组合级通知载荷预留清晰边界）。
 */
export interface RealtimePortfolioDecisionSink {
  onDecision(
    output: RealtimePortfolioDecisionOutput | RealtimePortfolioFlushOutput,
  ): Promise<void> | void;
}

/**
 * 供 `CandleFinalizedJobProcessor` 消费的最小组合触发端口。
 */
export interface RealtimePortfolioTriggerPort {
  readonly mode: RealtimeStrategyMode;
  onMinuteCandleTrigger(
    input: RealtimePortfolioTriggerInput,
  ): Promise<RealtimePortfolioDecisionOutput | null>;
  rollbackToCheckpoint?(checkpoint: EngineStateCheckpointV1): void;
}

export interface PortfolioHydrationStreamSpec {
  readonly securityId: number;
  readonly securityCode: SecurityCode;
  readonly period: number;
  readonly windowBudget: number;
  readonly sources: readonly StrategyMarketSource[];
  readonly realtimeSources: readonly StrategyRealtimeSource[];
}

export type PortfolioFillReconciliationMismatchReason =
  | 'missing_in_runtime'
  | 'extra_in_runtime'
  | 'field_mismatch';

export interface PortfolioFillReconciliationMismatch {
  readonly index: number;
  readonly reason: PortfolioFillReconciliationMismatchReason;
  readonly dbFill?: {
    readonly id: string;
    readonly alertEventId: string;
    readonly portfolioId: string;
    readonly strategyId: string;
    readonly securityCode: string;
    readonly side: 'BUY' | 'SELL';
    readonly quantity: number;
    readonly priceLi: string;
    readonly netAmountLi: string;
    readonly tradingDay: string;
  };
  readonly runtimeFill?: {
    readonly orderId: string;
    readonly strategyId: string;
    readonly securityCode: string;
    readonly side: 'BUY' | 'SELL';
    readonly quantity: number;
    readonly priceLi: string;
    readonly netAmountLi: string;
    readonly effectiveTime: string;
  };
}

export interface PortfolioFillReconciliationReport {
  readonly activeFromTradingDay: string;
  readonly dbFillCount: number;
  readonly runtimeFillCount: number;
  readonly matchedCount: number;
  readonly mismatchCount: number;
  readonly mismatches: readonly PortfolioFillReconciliationMismatch[];
}

export interface PortfolioHydrationResult {
  readonly hydrated: boolean;
  readonly hydratedFromCheckpoint?: boolean;
  readonly manifestHash?: string | null;
  readonly tradingDay: string;
  readonly activeFromTradingDay: string;
  readonly activeFromEffectiveMs: number;
  readonly historicalEventCount: number;
  readonly intradayMinuteEventCount: number;
  readonly summary: RealtimeHydrationSummary | null;
  readonly reconciliation: PortfolioFillReconciliationReport | null;
}

export interface PortfolioIncompleteSliceRecord {
  readonly effectiveTime: string;
  readonly tickKind: EngineTickKind;
  readonly expectedCodes: readonly SecurityCode[];
  readonly arrivedCodes: readonly SecurityCode[];
  readonly missingCodes: readonly SecurityCode[];
}

export interface PendingIntentPreviewDiagnostic {
  readonly strategyId: string;
  readonly securityCode: SecurityCode;
  readonly previewDirection: 'BUY' | 'SELL' | 'SKIP';
  readonly estimatedShares: number;
  readonly estimatedAmountLi: string;
  readonly estimatedAmountYuan: number;
  readonly referencePriceYuan: number;
  readonly skipReason: string | null;
}

export interface PendingBatchDiagnosticSnapshot {
  readonly signalTime: string;
  readonly sellOrders: readonly Record<string, unknown>[];
  readonly presizedCashBufferBuys: readonly Record<string, unknown>[];
  readonly finalIntents: readonly Record<string, unknown>[];
  readonly intentPreviews: readonly PendingIntentPreviewDiagnostic[];
}

export interface SignalPortfolioDiagnosticVo {
  readonly mode: RealtimeStrategyMode;
  readonly hydrated: boolean;
  readonly executionMode: string | null;
  readonly hasPendingNextBarBatch: boolean;
  readonly incompleteSliceCount: number;
  readonly lastIncompleteSlice: PortfolioIncompleteSliceRecord | null;
  readonly pendingBatch: PendingBatchDiagnosticSnapshot | null;
}
