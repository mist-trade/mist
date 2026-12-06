import type { Li } from '../../trading-shared/money';

export type NumericSeriesView = readonly number[] | Float64Array;
export type NullableNumericSeriesView =
  | readonly (number | null)[]
  | Float64Array;
export type BooleanMaskSeriesView = readonly boolean[] | Uint8Array;

export interface ResearchPanelColumns {
  readonly timestampMs: readonly number[];
  readonly securityCode: readonly string[];
  readonly open: readonly number[];
  readonly high: readonly number[];
  readonly low: readonly number[];
  readonly close: readonly number[];
  readonly volume: readonly number[];
  readonly amount: readonly number[];
  readonly adjFactor: readonly number[];
  readonly isSuspended: readonly boolean[];
  readonly tradableMask: readonly boolean[];
  readonly extra: Readonly<
    Record<string, readonly (number | boolean | string | null)[]>
  >;
}

export interface ResearchTypedPanelColumns {
  readonly rowCount: number;
  readonly timestampMs: Float64Array;
  readonly securityCodes: readonly string[];
  readonly secIdx: Int32Array;
  readonly securityRunStarts: Int32Array;
  readonly securityRunLengths: Int32Array;
  readonly securityRunSecIdx: Int32Array;
  readonly open: Float64Array;
  readonly high: Float64Array;
  readonly low: Float64Array;
  readonly close: Float64Array;
  readonly volume: Float64Array;
  readonly amount: Float64Array;
  readonly adjFactor?: Float64Array;
  readonly isSuspended: Uint8Array;
  readonly tradableMask: Uint8Array;
  readonly extra: Readonly<Record<string, Float64Array>>;
}

export type ResearchPanelColumnsInput =
  | ResearchPanelColumns
  | ResearchTypedPanelColumns;

export type ResearchPanelSourceCol =
  | 'open'
  | 'high'
  | 'low'
  | 'close'
  | 'volume'
  | 'amount';

export type ResearchPanelFeatureSpec =
  | {
      readonly kind: 'ema';
      readonly alias: string;
      readonly sourceCol: ResearchPanelSourceCol;
      readonly period: number;
      readonly minPeriods?: number;
    }
  | {
      readonly kind: 'atr';
      readonly alias: string;
      readonly period: number;
      readonly initMode?: 'ewm' | 'wilder_sma';
      readonly minPeriods?: number;
    }
  | {
      readonly kind: 'rolling_mean';
      readonly alias: string;
      readonly sourceCol: string;
      readonly windowSize: number;
      readonly minPeriods?: number;
    }
  | {
      readonly kind: 'rolling_max';
      readonly alias: string;
      readonly sourceCol: string;
      readonly windowSize: number;
      readonly minPeriods?: number;
    }
  | {
      readonly kind: 'rolling_min';
      readonly alias: string;
      readonly sourceCol: string;
      readonly windowSize: number;
      readonly minPeriods?: number;
    }
  | {
      readonly kind: 'down_bar_max_volume';
      readonly alias: string;
      readonly windowSize: number;
      readonly minPeriods?: number;
    }
  | {
      readonly kind: 'clv';
      readonly alias: string;
    }
  | {
      readonly kind: 'shift';
      readonly alias: string;
      readonly sourceCol: string;
      readonly periods: number;
    };

export interface SectorSecurityMeta {
  readonly securityCode: string;
  readonly cname: string;
  readonly trackGroup: string;
  readonly themeGroup: string;
  readonly listDate?: string;
}

export interface DailySecuritySeries {
  readonly securityCode: string;
  readonly meta: SectorSecurityMeta;
  readonly length: number;
  readonly timestampMs: NumericSeriesView;
  readonly tradingDays: readonly string[];
  readonly open: NumericSeriesView;
  readonly high: NumericSeriesView;
  readonly low: NumericSeriesView;
  readonly close: NumericSeriesView;
  readonly volume: NumericSeriesView;
  readonly amount: NumericSeriesView;
  readonly adjFactor?: NumericSeriesView;
  readonly isSuspended: BooleanMaskSeriesView;
  readonly tradableMask: BooleanMaskSeriesView;
  readonly ema10: NullableNumericSeriesView;
  readonly ema12: NullableNumericSeriesView;
  readonly ema20: NullableNumericSeriesView;
  readonly sma10: NullableNumericSeriesView;
  readonly sma12: NullableNumericSeriesView;
  readonly sma20: NullableNumericSeriesView;
  readonly clv: NullableNumericSeriesView;
  readonly prevClose: NullableNumericSeriesView;
  readonly prevHigh: NullableNumericSeriesView;
  readonly prevLow: NullableNumericSeriesView;
  readonly prevVol: NullableNumericSeriesView;
  readonly closeLag3: NullableNumericSeriesView;
  readonly closeLag5: NullableNumericSeriesView;
  readonly atr20: NullableNumericSeriesView;
  readonly downBarMaxVol10: NullableNumericSeriesView;
  readonly prevAvgVol20: NullableNumericSeriesView;
  readonly prevMaxVol20: NullableNumericSeriesView;
  readonly prevMaxClose15: NullableNumericSeriesView;
  readonly prevMinClose15: NullableNumericSeriesView;
  readonly prevMinLow10: NullableNumericSeriesView;
  readonly prevMinLow20: NullableNumericSeriesView;
  readonly prevEma10: NullableNumericSeriesView;
  readonly prevSma10: NullableNumericSeriesView;
}

export interface TrackPartitionEntry {
  readonly trackGroup: string;
  readonly trackIndex: number;
  readonly isHoldoutTrack: boolean;
  readonly isInSampleTrack: boolean;
  readonly securityCodes: readonly string[];
}

export interface TrackPartitionResult {
  readonly allSeries: readonly DailySecuritySeries[];
  readonly inSampleSeries: readonly DailySecuritySeries[];
  readonly holdoutSeries: readonly DailySecuritySeries[];
  readonly tracks: readonly TrackPartitionEntry[];
  readonly trackIndexByGroup: Readonly<Record<string, number>>;
  readonly holdoutTrackGroups: readonly string[];
  readonly inSampleTrackGroups: readonly string[];
}

export type EntryRuleKind =
  | 'POCKET_PIVOT'
  | 'LOOSE_IGNITION'
  | 'MINI_BOX_BREAKOUT'
  | 'ABSORPTION_IGNITION';

export type EntryMaKind = 'EMA' | 'SMA';
export type GapGradingMode = 'ALLOW_OFFENSIVE_GAP' | 'REJECT_ALL_GAPS';
export type S1SlInitMode = 'ENTRY_LOW_MINUS_01_ATR' | 'ENTRY_OPEN' | 'BODY_MID';
export type IgnitionType = 'NORMAL' | 'OFFENSIVE_GAP';

export type EntryRejectReason =
  | 'NOT_TRADABLE'
  | 'SUSPENDED'
  | 'INVALID_PREREQUISITE_FEATURES'
  | 'BEARISH_OR_DOJI_BAR'
  | 'ZERO_RANGE_FLAT_BAR'
  | 'DEEP_V_LOWER_SHADOW'
  | 'GAP_REJECTED_BY_CONFIG'
  | 'DISTRIBUTION_GAP_LONG_UPPER_SHADOW'
  | 'OVEREXTENDED_GAP'
  | 'WEAK_GAP_THRUST'
  | 'INSUFFICIENT_BODY_OR_CLV'
  | 'OVEREXTENDED_FROM_MA20'
  | 'BELOW_MA10'
  | 'MA10_SLOPE_AND_HIGH_FAILED'
  | 'INSUFFICIENT_VOLUME'
  | 'BOX_NOT_COMPACT_OR_NO_BREAKOUT'
  | 'BELOW_20D_LOW_OR_MA10_BUFFER'
  | 'NO_ENGULFING_OVER_PRIOR_3_BARS';

export interface EntryRuleConfig {
  readonly variantId: string;
  readonly ruleKind: EntryRuleKind;
  readonly maKind: EntryMaKind;
  readonly minBodyAtr: number;
  readonly minClv: number;
  readonly gapGradingMode: GapGradingMode;
  readonly maxTotalGainAtr: number;
  readonly s1SlInitMode: S1SlInitMode;
}

export interface SectorIgnitionAnchorCustom {
  readonly schema: 'sector_ignition_v1';
  readonly entryOpenLi: string;
  readonly bodyMidLi: string;
  readonly ignitionType: IgnitionType;
}

export interface SectorIgnitionEntryAnchor {
  readonly securityCode: string;
  readonly signalDate: string;
  readonly signalTimestampMs: number;
  readonly ruleKind: EntryRuleKind;
  readonly variantId: string;
  readonly signalAnchorPriceLi: string;
  readonly initialDefensePriceLi: string;
  readonly atr0Li: string;
  readonly entryLowLi: string;
  readonly priorityScore: number;
  readonly custom: SectorIgnitionAnchorCustom;
}

export interface PrecomputedEntrySignal {
  readonly signalDate: string;
  readonly signalTimestampMs: number;
  readonly ruleKind: EntryRuleKind;
  readonly variantId: string;
  readonly ignitionType: IgnitionType;
  readonly priorityScore: number;
  /** Raw integer Li prices (pre-converted once; never mutated). */
  readonly signalAnchorPriceLi: Li;
  readonly entryOpenLi: Li;
  readonly entryLowLi: Li;
  readonly bodyMidLi: Li;
  readonly atr0Li: Li;
}

export interface PrecomputedSecurityContext {
  readonly securityCode: string;
  readonly evalStartDate: string;
  readonly evalEndDate: string;
  /** Inclusive bar index slice `[startIdx, endIdx]` within `series` matching `[evalStartDate, evalEndDate]`. */
  readonly startIdx: number;
  readonly endIdx: number;
  /** Length = `series.length`; 1 = blocked (suspended/invalid OHLC/one-word limit-up), 0 = tradable. */
  readonly limitUpBlocked: Uint8Array;
  /** Length = `series.length`; 1 = blocked (suspended/invalid OHLC/one-word limit-down), 0 = tradable. */
  readonly limitDownBlocked: Uint8Array;
  /** Length = `series.length`; 1 = valid OHLC & not suspended, 0 = invalid/suspended. */
  readonly hasValidOhlc: Uint8Array;
  /**
   * Length = `series.length`; non-null iff `evaluateEntryAtBar(series, d, entryConfig)` matched.
   * Strictly omits `initialDefensePriceLi` and `s1SlInitMode` so every exit variant
   * (V00, V02_S1_ENTRY_OPEN, V03_S1_BODY_MID) computes its S1 initial stop solely from `exitConfig.s1SlInitMode`.
   */
  readonly entrySignals: readonly (PrecomputedEntrySignal | null)[];
  /** Pre-resolved `dayToIndex` mapping (`Int32Array`, length = `series.length`, `-1` if outside calendar). */
  readonly calendarDayIndices?: Int32Array;
}

export type EntryEvaluationResult =
  | {
      readonly matched: true;
      readonly ignitionType: IgnitionType;
      readonly priorityScore: number;
      readonly anchor: SectorIgnitionEntryAnchor;
    }
  | {
      readonly matched: false;
      readonly rejectReason: EntryRejectReason;
    };

export type ForwardHorizonDays = 3 | 5 | 10;

export interface ForwardHorizonStats {
  readonly horizonDays: ForwardHorizonDays;
  readonly sampleCount: number;
  readonly meanReturn: number;
  readonly medianReturn: number;
  readonly winRate: number;
  readonly meanMfe: number;
  readonly meanMae: number;
  readonly mfeMaeRatio: number;
}

export interface Phase2BucketStats {
  readonly key: string;
  readonly executableEventCount: number;
  readonly meanReturn5d: number;
  readonly winRate5d: number;
  readonly mfeMaeRatio5d: number;
}

export interface Phase2VariantReport {
  readonly variantIndex: number;
  readonly config: EntryRuleConfig;
  readonly rawTriggerCount: number;
  readonly spacedTriggerCount: number;
  readonly rejectedLimitUpCount: number;
  readonly rejectedNonTradableNextBarCount: number;
  readonly executableEventCount: number;
  readonly coveredSecurityCount: number;
  readonly offensiveGapCount: number;
  readonly normalIgnitionCount: number;
  readonly meanOvernightGapPct: number;
  readonly tailHitRate2Atr: number;
  readonly horizons: Readonly<Record<ForwardHorizonDays, ForwardHorizonStats>>;
  readonly byYear: readonly Phase2BucketStats[];
  readonly byThemeGroup: readonly Phase2BucketStats[];
  readonly selectionScore: number;
  readonly eligibleForGate: boolean;
}

export interface Phase2StudyOptions {
  readonly inSampleStartDate?: string;
  readonly inSampleEndDate?: string;
  readonly signalGapBars?: number;
  readonly variants?: readonly EntryRuleConfig[];
  readonly allowFallbackWhenBelowThreshold?: boolean;
}

export interface Phase2WinnerSelection {
  readonly winner: Phase2VariantReport;
  readonly passedPhase2Gate: boolean;
  readonly diagnosticCode: 'PASSED' | 'NO_ELIGIBLE_ENTRY_VARIANT';
  readonly eligibleCount: number;
}

export interface Phase2EntryStudyResult {
  readonly inSampleStartDate: string;
  readonly inSampleEndDate: string;
  readonly totalSecurityCount: number;
  readonly inSampleSecurityCount: number;
  readonly holdoutSecurityCount: number;
  readonly inSampleTrackCount: number;
  readonly holdoutTrackCount: number;
  readonly variantReports: readonly Phase2VariantReport[];
  readonly selection: Phase2WinnerSelection;
}

export type ExitStage = 'S1' | 'S2' | 'S3';
export type StopExecutionMode = 'INTRADAY_TOUCH' | 'CLOSE_CONFIRM';
export type S2TrailMode = 'ATR_CHANDELIER' | 'EMA_LINE';
export type S3TrackAMode = 'OFF' | 'PARTIAL_HALF' | 'FULL_EXIT';
export type S3RegimeGateMode = 'ALWAYS' | 'NON_BULL_ONLY';
export type BinaryMarketRegime = 'BULL' | 'NON_BULL';
export type RawMarketRegimeLabel =
  | 'BULL'
  | 'POST_BULL_OSCILLATION'
  | 'BEAR'
  | 'POST_BEAR_OSCILLATION'
  | 'NEUTRAL';

export interface DailyMarketRegimeEntry {
  readonly regime: BinaryMarketRegime;
  readonly rawRegime: RawMarketRegimeLabel;
  readonly schmittState: 'BULL' | 'BEAR';
  readonly carriedForward?: boolean;
}

export type MarketRegimeByDate = Readonly<
  Record<string, DailyMarketRegimeEntry>
>;

export type MarketRegimeLoadStatus =
  | 'LOADED_LIVE'
  | 'LOADED_CACHE'
  | 'LOADED_JSON'
  | 'SKIPPED_BY_FLAG'
  | 'DEGRADED_PLUGIN_UNAVAILABLE'
  | 'DEGRADED_PROXY_MISSING'
  | 'DEGRADED_ERROR';

export interface MarketRegimeLoadMeta {
  readonly status: MarketRegimeLoadStatus;
  readonly proxyCode: string;
  readonly sourceKind: 'mysql' | 'json' | 'none';
  readonly pluginId?: string;
  readonly pluginVersion?: string;
  readonly watermark?: string;
  readonly cacheHit: boolean;
  readonly cacheLookupMs: number;
  readonly loadElapsedMs: number;
  readonly loadedBarsCount: number;
  readonly evaluatedDaysCount: number;
  readonly bullDaysCount: number;
  readonly nonBullDaysCount: number;
  readonly carriedForwardDaysCount: number;
  readonly missingRegimeDaysCount: number;
  readonly note?: string;
}

export interface ExitConfig {
  readonly variantId: string;
  readonly s1SlInitMode: S1SlInitMode;
  readonly s1StopExecution: StopExecutionMode;
  readonly s1TimeStopDays: number;
  readonly s2PromoteAtr: number;
  readonly s2StopExecution: StopExecutionMode;
  readonly s2TrailMode: S2TrailMode;
  readonly s2ChandelierMult: number;
  readonly s2EmaPeriod: 10 | 12;
  readonly enableS3: boolean;
  readonly s3TrackAMode: S3TrackAMode;
  readonly s3VolumeMult: number;
  readonly s3ClimaxTrailMult: number;
  readonly s3StopExecution: StopExecutionMode;
  readonly cooldownTradingDays: number;
  readonly s3RegimeGateMode?: S3RegimeGateMode;
}

export interface SectorIgnitionExitState {
  readonly currentStage: ExitStage;
  readonly unifiedStopPriceLi: Li;
  readonly holdingTradingDays: number;
  readonly highestCloseSinceEntryLi: Li;
  readonly highestHighSinceEntryLi: Li;
  readonly s3TrackAPartialTaken: boolean;
  readonly openGapObserveActive: boolean;
  readonly first15mLowLi: Li | null;
}

export interface DailyStopTriggerResult {
  readonly triggered: boolean;
  readonly blockedByLimitDown: boolean;
  readonly exitPriceLi: Li | null;
  readonly reason: string | null;
}

export type ExitOrderAction = 'NONE' | 'EXIT_FULL' | 'EXIT_HALF';

export interface DailyEodExitResult {
  readonly nextState: SectorIgnitionExitState;
  readonly orderAction: ExitOrderAction;
  readonly reason: string | null;
  readonly applyCooldown: boolean;
}

export interface Intraday5mObservationState {
  readonly openGapObserveActive: boolean;
  readonly first15mLowLi: Li | null;
  readonly consecutiveBreakCount: number;
}

export interface Intraday5mDecision {
  readonly nextState: Intraday5mObservationState;
  readonly triggeredExit: boolean;
  readonly reason: string | null;
}

export interface BacktestTradeRecord {
  readonly tradeId: number;
  readonly securityCode: string;
  readonly themeGroup: string;
  readonly entrySignalDate: string;
  readonly entryDate: string;
  readonly exitDate: string;
  readonly entryPriceLi: string;
  readonly exitPriceLi: string;
  readonly quantity: number;
  readonly holdingTradingDays: number;
  readonly grossPnlLi: string;
  readonly netPnlLi: string;
  readonly netReturn: number;
  readonly exitReason: string;
  readonly peakStage: ExitStage;
  readonly isPartialLeg: boolean;
}

export interface BacktestPerformanceMetrics {
  readonly closedTrades: number;
  readonly winRate: number;
  readonly compoundTotalReturn: number;
  readonly compoundAnnualizedReturn: number;
  readonly compoundMaxDrawdown: number;
  readonly compoundSharpe: number;
  readonly compoundSortino: number;
  readonly compoundCalmar: number;
  readonly simpleTotalReturn: number;
  readonly simpleProfitFactor: number;
  readonly simpleMeanTradeReturn: number;
  readonly simpleMedianTradeReturn: number;
  readonly simpleSharpe: number;
  readonly simpleSortino: number;
  readonly simpleCalmar: number;
  readonly averageHoldingDays: number;
  readonly limitUpRejectedCount: number;
  readonly limitDownDelayedCount: number;
}

export interface BacktestRunResult {
  readonly securityCode: string;
  readonly themeGroup: string;
  readonly evalStartDate: string;
  readonly evalEndDate: string;
  readonly trades: readonly BacktestTradeRecord[];
  readonly tradingDays: readonly string[];
  readonly compoundDailyReturns: readonly number[];
  readonly simpleDailyReturns: readonly number[];
  readonly metrics: BacktestPerformanceMetrics;
}

export interface Phase3VariantResult {
  readonly variantIndex: number;
  readonly axisName: string;
  readonly config: ExitConfig;
  readonly aggregateMetrics: BacktestPerformanceMetrics;
  readonly coveredSecurityCount: number;
  readonly securitiesWithMin15Trades: number;
  readonly eligibleForSelection: boolean;
}

export interface S3NetAlphaAttribution {
  readonly baselineSortino: number;
  readonly s3OffSortino: number;
  readonly deltaSortino: number;
  readonly baselineSimpleProfitFactor: number;
  readonly s3OffSimpleProfitFactor: number;
  readonly deltaProfitFactor: number;
  readonly baselineMaxDrawdown: number;
  readonly s3OffMaxDrawdown: number;
  readonly deltaMaxDrawdown: number;
}

export interface GateCheckResult {
  readonly code: 'G1' | 'G2' | 'G3' | 'G4';
  readonly passed: boolean;
  readonly detail: string;
}

export interface GoNoGoGateResult {
  readonly verdict: 'GO' | 'NO_GO';
  readonly gates: readonly GateCheckResult[];
  readonly failedGateCodes: readonly ('G1' | 'G2' | 'G3' | 'G4')[];
  readonly overfittingRatio: number;
  readonly positiveIsCalendarYears: number;
  readonly totalIsCalendarYears: number;
  readonly activeThemeCount: number;
  readonly passingThemeCount: number;
  readonly s3Attribution: S3NetAlphaAttribution;
}

export interface Phase3AblationAndValidationResult {
  readonly executionMode: 'V1_DAILY_NEXT_BAR_OPEN';
  readonly degradations: readonly string[];
  readonly inSampleStartDate: string;
  readonly inSampleEndDate: string;
  readonly oosStartDate: string;
  readonly endDate: string;
  readonly lockedEntryConfig: EntryRuleConfig;
  readonly ablationVariants: readonly Phase3VariantResult[];
  readonly winningExitConfig: ExitConfig;
  readonly inSampleAggregate: BacktestPerformanceMetrics;
  readonly temporalOosAggregate: BacktestPerformanceMetrics;
  readonly holdoutOosAggregate: BacktestPerformanceMetrics;
  readonly goNoGo: GoNoGoGateResult;
}

export type ExitReasonBucket =
  | 'S1_STOP'
  | 'S1_TIME_STOP'
  | 'S2_TRAIL'
  | 'S3_TRACK_A'
  | 'S3_TRACK_B'
  | 'OTHER';

export interface AnnualPerformanceRow {
  readonly year: string;
  readonly pool: string;
  readonly bullDaysRatio: number | null;
  readonly closedTrades: number;
  readonly winRate: number;
  readonly simpleProfitFactor: number;
  readonly simpleMeanTradeReturn: number;
  readonly compoundTotalReturn: number;
  readonly compoundMaxDrawdown: number;
  readonly compoundSharpe: number;
  readonly compoundSortino: number;
}

export interface ExitReasonBucketRow {
  readonly partition: string;
  readonly bucket: ExitReasonBucket;
  readonly closedTrades: number;
  readonly tradeShare: number;
  readonly winRate: number;
  readonly simpleMeanTradeReturn: number;
  readonly averageHoldingDays: number;
  readonly totalNetPnlYuan: number;
  readonly simplePnlContribPct: number;
}

export interface ExitReasonPartitionSummary {
  readonly partition: string;
  readonly totalTrades: number;
  readonly otherBucketCount: number;
  readonly totalNetPnlYuan: number;
  readonly totalSimplePnlContribPct: number;
  readonly buckets: readonly ExitReasonBucketRow[];
}

export type RegimeSegmentId =
  | 'IS_2019_2021'
  | 'IS_2022_2024'
  | 'HOLDOUT_OOS'
  | 'TEMPORAL_OOS';

export type RegimeSliceKind = 'ALL' | 'BULL' | 'NON_BULL';

export type RegimeComparisonConfigId =
  | 'V14_COOLDOWN_5D'
  | 'V10_S3_OFF'
  | 'V14_S3_OFF'
  | 'V14_REGIME_SWITCH';

export interface RegimeSliceComparisonRow {
  readonly segmentId: RegimeSegmentId;
  readonly segmentLabel: string;
  readonly slice: RegimeSliceKind;
  readonly configId: RegimeComparisonConfigId;
  readonly closedTrades: number;
  readonly winRate: number;
  readonly simpleProfitFactor: number;
  readonly simpleMeanTradeReturn: number;
  readonly simplePnlContribPct: number;
  readonly dailySimpleRetContribPct: number | null;
  readonly compoundTotalReturn: number | null;
  readonly compoundMaxDrawdown: number | null;
  readonly compoundSortino: number | null;
}

export type SymmetryCheckId =
  | 'IS_BULL_SYMMETRY'
  | 'TEMPORAL_OOS_BULL_SYMMETRY'
  | 'HOLDOUT_OOS_BULL_SYMMETRY'
  | 'IS_NON_BULL_S3_RETENTION';

export interface SymmetryCheckDetail {
  readonly checkId: SymmetryCheckId;
  readonly segmentId: RegimeSegmentId;
  readonly slice: RegimeSliceKind;
  readonly leftConfigId: RegimeComparisonConfigId;
  readonly rightConfigId: RegimeComparisonConfigId;
  readonly leftSimpleProfitFactor: number;
  readonly rightSimpleProfitFactor: number;
  readonly passed: boolean;
  readonly detail: string;
}

export type SymmetryFalsificationVerdict =
  | 'SYMMETRIC_SUPPORTED'
  | 'FALSIFIED_IS_OOS_DIVERGENCE'
  | 'INCONCLUSIVE_INSUFFICIENT_SAMPLES';

export interface SymmetryFalsificationSummary {
  readonly verdict: SymmetryFalsificationVerdict;
  readonly minTradesPerSlice: number;
  readonly sampleCounts: Readonly<Record<string, number>>;
  readonly checks: readonly SymmetryCheckDetail[];
  readonly summary: string;
}

export interface Phase3AttributionReport {
  readonly schemaVersion: 'sector_ignition_attribution_v1';
  readonly lockedEntryVariantId: string;
  readonly winningExitVariantId: string;
  readonly regimeMeta?: MarketRegimeLoadMeta;
  readonly annualPerformance: readonly AnnualPerformanceRow[];
  readonly exitReasonPartitions: readonly ExitReasonPartitionSummary[];
  readonly otherBucketTotalCount: number;
  readonly regimeComparisonRows: readonly RegimeSliceComparisonRow[];
  readonly symmetryFalsification?: SymmetryFalsificationSummary;
}
