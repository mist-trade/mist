import type {
  EntryRuleConfig,
  ExitConfig,
  ExitReasonBucket,
  ForwardHorizonDays,
  RegimeComparisonConfigId,
  RegimeSegmentId,
  RegimeSliceKind,
  ResearchPanelFeatureSpec,
} from './sector-ignition.types';

export const SECTOR_IGNITION_SCHEMA_VERSION = 'sector_ignition_v1' as const;
export const SECTOR_IGNITION_EXECUTION_MODE = 'V1_DAILY_NEXT_BAR_OPEN' as const;
export const SECTOR_IGNITION_DEFAULT_THEME_GROUP = 'UNKNOWN' as const;

export const ENTRY_RULE_KINDS = Object.freeze({
  POCKET_PIVOT: 'POCKET_PIVOT',
  LOOSE_IGNITION: 'LOOSE_IGNITION',
  MINI_BOX_BREAKOUT: 'MINI_BOX_BREAKOUT',
  ABSORPTION_IGNITION: 'ABSORPTION_IGNITION',
} as const);

export const ENTRY_MA_KINDS = Object.freeze({
  EMA: 'EMA',
  SMA: 'SMA',
} as const);

export const GAP_GRADING_MODES = Object.freeze({
  ALLOW_OFFENSIVE_GAP: 'ALLOW_OFFENSIVE_GAP',
  REJECT_ALL_GAPS: 'REJECT_ALL_GAPS',
} as const);

export const S1_SL_INIT_MODES = Object.freeze({
  ENTRY_LOW_MINUS_01_ATR: 'ENTRY_LOW_MINUS_01_ATR',
  ENTRY_OPEN: 'ENTRY_OPEN',
  BODY_MID: 'BODY_MID',
} as const);

export const IGNITION_TYPES = Object.freeze({
  NORMAL: 'NORMAL',
  OFFENSIVE_GAP: 'OFFENSIVE_GAP',
} as const);

export const ENTRY_REJECT_REASONS = Object.freeze({
  NOT_TRADABLE: 'NOT_TRADABLE',
  SUSPENDED: 'SUSPENDED',
  INVALID_PREREQUISITE_FEATURES: 'INVALID_PREREQUISITE_FEATURES',
  BEARISH_OR_DOJI_BAR: 'BEARISH_OR_DOJI_BAR',
  ZERO_RANGE_FLAT_BAR: 'ZERO_RANGE_FLAT_BAR',
  DEEP_V_LOWER_SHADOW: 'DEEP_V_LOWER_SHADOW',
  GAP_REJECTED_BY_CONFIG: 'GAP_REJECTED_BY_CONFIG',
  DISTRIBUTION_GAP_LONG_UPPER_SHADOW: 'DISTRIBUTION_GAP_LONG_UPPER_SHADOW',
  OVEREXTENDED_GAP: 'OVEREXTENDED_GAP',
  WEAK_GAP_THRUST: 'WEAK_GAP_THRUST',
  INSUFFICIENT_BODY_OR_CLV: 'INSUFFICIENT_BODY_OR_CLV',
  OVEREXTENDED_FROM_MA20: 'OVEREXTENDED_FROM_MA20',
  BELOW_MA10: 'BELOW_MA10',
  MA10_SLOPE_AND_HIGH_FAILED: 'MA10_SLOPE_AND_HIGH_FAILED',
  INSUFFICIENT_VOLUME: 'INSUFFICIENT_VOLUME',
  BOX_NOT_COMPACT_OR_NO_BREAKOUT: 'BOX_NOT_COMPACT_OR_NO_BREAKOUT',
  BELOW_20D_LOW_OR_MA10_BUFFER: 'BELOW_20D_LOW_OR_MA10_BUFFER',
  NO_ENGULFING_OVER_PRIOR_3_BARS: 'NO_ENGULFING_OVER_PRIOR_3_BARS',
} as const);

export const PHASE2_DIAGNOSTIC_CODES = Object.freeze({
  PASSED: 'PASSED',
  NO_ELIGIBLE_ENTRY_VARIANT: 'NO_ELIGIBLE_ENTRY_VARIANT',
} as const);

export const SECTOR_IGNITION_DEFAULT_IN_SAMPLE_START = '2019-01-01';
export const SECTOR_IGNITION_DEFAULT_IN_SAMPLE_END = '2024-12-31';
export const SECTOR_IGNITION_DEFAULT_OOS_START = '2025-01-01';
export const SECTOR_IGNITION_DEFAULT_END = '2026-11-06';
export const SECTOR_IGNITION_WARMUP_CALENDAR_DAYS = 150;

export const SECTOR_IGNITION_HOLDOUT_MODULO = 5;
export const SECTOR_IGNITION_LOT_SIZE = 100;
export const SECTOR_IGNITION_SEED_CASH_YUAN = 1_000_000;
export const SECTOR_IGNITION_SEED_CASH_LI = 1_000_000_000n;
export const SECTOR_IGNITION_CASH_ALLOCATION_RATIO = 0.95;
export const SECTOR_IGNITION_DEFAULT_SLIPPAGE_RATIO = 0.00025;
export const SECTOR_IGNITION_ONE_WORD_LIMIT_TOLERANCE = 0.005;

export const SECTOR_IGNITION_HALF_DIVISOR = 2;
export const SECTOR_IGNITION_HALF_DIVISOR_BIGINT = 2n;
export const SECTOR_IGNITION_MIN_DENOM_EPSILON = 1e-6;
export const SECTOR_IGNITION_ROUNDING_SCALE = 1_000_000;
export const SECTOR_IGNITION_SCORE_ROUNDING_SCALE = 10_000;

export const SECTOR_IGNITION_MIN_LISTED_TRADING_DAYS = 60;
export const SECTOR_IGNITION_AVG_AMOUNT_WINDOW = 20;
export const SECTOR_IGNITION_DEFAULT_MIN_AVG_AMOUNT = 50_000_000;
export const SECTOR_IGNITION_DEFAULT_MAX_PER_TRACK = 1;

export const ENTRY_MAX_LOWER_SHADOW_RATIO = 0.45;
export const ENTRY_OFFENSIVE_GAP_ATR_THRESHOLD = 0.5;
export const ENTRY_GAP_MIN_CLV = 0.6;
export const ENTRY_GAP_MIN_BODY_ATR = 0.3;
export const ENTRY_DEFAULT_MAX_TOTAL_GAIN_ATR = 3.0;
export const ENTRY_POCKET_PIVOT_MAX_MA20_ATR = 2.2;
export const ENTRY_FALLBACK_VOLUME_MULT = 1.5;
export const ENTRY_MINI_BOX_MAX_WIDTH_ATR = 3.5;
export const ENTRY_MINI_BOX_VOL_MULT = 1.3;
export const ENTRY_ABSORPTION_MIN_INDEX = 3;
export const ENTRY_ABSORPTION_MA10_BUFFER = 0.985;
export const ENTRY_ABSORPTION_ENGULF_OPEN_ATR = 0.3;
export const ENTRY_ABSORPTION_VOL_MULT = 1.2;

export const ENTRY_SL_INIT_ATR_MARGIN = 0.1;
export const ENTRY_SL_MAX_STOP_ATR = 1.8;

export const ENTRY_SCORE_WEIGHT_THRUST = 0.4;
export const ENTRY_SCORE_WEIGHT_VOLUME = 0.35;
export const ENTRY_SCORE_WEIGHT_CLV = 0.25;
export const ENTRY_SCORE_THRUST_ATR_CAP = 3.0;
export const ENTRY_SCORE_VOLUME_RATIO_CAP = 4.0;

export const PHASE2_SIGNAL_GAP_BARS = 3;
export const PHASE2_FORWARD_HORIZONS: readonly ForwardHorizonDays[] = [
  3, 5, 10,
];
export const PHASE2_PRIMARY_HORIZON: ForwardHorizonDays = 5;
export const PHASE2_TAIL_HORIZON: ForwardHorizonDays = 10;
export const PHASE2_TAIL_ATR_MULTIPLIER = 2.0;
export const PHASE2_MIN_EXECUTABLE_EVENTS = 300;
export const PHASE2_MIN_COVERED_SECURITIES = 30;
export const PHASE2_MIN_MFE_MAE_RATIO_5D = 1.2;

export const EXIT_S1_DEFAULT_TIME_STOP_DAYS = 2;
export const EXIT_S2_DEFAULT_PROMOTE_ATR = 1.2;
export const EXIT_S2_DEFAULT_CHANDELIER_MULT = 2.2;
export const EXIT_S2_FLOOR_ATR_OFFSET = 0.1;
export const EXIT_S3_LAG3_ATR_MULT = 3.0;
export const EXIT_S3_LAG5_ATR_MULT = 3.5;
export const EXIT_S3_ANCHOR_ATR_MULT = 3.5;
export const EXIT_S3_EMA12_BIAS_ATR_MULT = 2.5;
export const EXIT_S3_DEFAULT_VOLUME_MULT = 1.8;
export const EXIT_S3_DEFAULT_CLIMAX_TRAIL_MULT = 0.9;
export const EXIT_S3_TRACK_A_MAX_CLV = 0.4;
export const EXIT_S3_TRACK_A_MAX_BODY_ATR = 0.25;
export const EXIT_S3_TRACK_A_MAX_CLOSE_ABOVE_OPEN_ATR = 0.1;
export const EXIT_INTRADAY_5M_GAP_WINDOW_START_MIN = 9 * 60 + 30;
export const EXIT_INTRADAY_5M_GAP_WINDOW_END_MIN = 9 * 60 + 45;

export const PHASE3_MIN_PROFIT_FACTOR = 1.2;
export const PHASE3_MIN_CLOSED_TRADES = 500;

export const GATE_G1_MIN_SECURITIES_WITH_15_TRADES = 15;
export const GATE_G1_MIN_TRADES_PER_SECURITY = 15;
export const GATE_G1_MIN_IS_CLOSED_TRADES = 500;
export const GATE_G1_MIN_OOS_CLOSED_TRADES = 150;
export const GATE_G2_MIN_IS_PROFIT_FACTOR = 1.25;
export const GATE_G2_MIN_OOS_PROFIT_FACTOR = 1.15;
export const GATE_G3_MIN_IS_SORTINO = 0.8;
export const GATE_G3_MIN_OOS_SORTINO = 0.6;
export const GATE_G3_MIN_IS_CALMAR = 0.5;
export const GATE_G3_MIN_OOS_CALMAR = 0.4;
export const GATE_G3_MIN_OVERFITTING_RATIO = 0.5;
export const GATE_G4_MIN_POSITIVE_IS_YEARS = 4;
export const GATE_G4_MIN_THEME_PASS_RATIO = 0.6;
export const GATE_G4_MIN_THEME_IS_TRADES = 20;
export const GATE_G4_MIN_THEME_PROFIT_FACTOR = 1.0;

export const FEATURE_ALIASES = Object.freeze({
  EMA10: 'ema10',
  EMA12: 'ema12',
  EMA20: 'ema20',
  SMA10: 'sma10',
  SMA12: 'sma12',
  SMA20: 'sma20',
  CLV: 'clv',
  PREV_CLOSE: 'prevClose',
  PREV_HIGH: 'prevHigh',
  PREV_LOW: 'prevLow',
  PREV_VOL: 'prevVol',
  CLOSE_LAG3: 'closeLag3',
  CLOSE_LAG5: 'closeLag5',
  ATR20: 'atr20',
  DOWN_BAR_MAX_VOL_10: 'downBarMaxVol10',
  PREV_AVG_VOL_20: 'prevAvgVol20',
  PREV_MAX_VOL_20: 'prevMaxVol20',
  PREV_MAX_CLOSE_15: 'prevMaxClose15',
  PREV_MIN_CLOSE_15: 'prevMinClose15',
  PREV_MIN_LOW_10: 'prevMinLow10',
  PREV_MIN_LOW_20: 'prevMinLow20',
  PREV_EMA10: 'prevEma10',
  PREV_SMA10: 'prevSma10',
} as const);

export const SECTOR_IGNITION_FEATURE_SPECS: readonly ResearchPanelFeatureSpec[] =
  [
    // Stage 1: direct OHLCV expressions
    {
      kind: 'ema',
      alias: FEATURE_ALIASES.EMA10,
      sourceCol: 'close',
      period: 10,
      minPeriods: 10,
    },
    {
      kind: 'ema',
      alias: FEATURE_ALIASES.EMA12,
      sourceCol: 'close',
      period: 12,
      minPeriods: 12,
    },
    {
      kind: 'ema',
      alias: FEATURE_ALIASES.EMA20,
      sourceCol: 'close',
      period: 20,
      minPeriods: 20,
    },
    {
      kind: 'rolling_mean',
      alias: FEATURE_ALIASES.SMA10,
      sourceCol: 'close',
      windowSize: 10,
      minPeriods: 10,
    },
    {
      kind: 'rolling_mean',
      alias: FEATURE_ALIASES.SMA12,
      sourceCol: 'close',
      windowSize: 12,
      minPeriods: 12,
    },
    {
      kind: 'rolling_mean',
      alias: FEATURE_ALIASES.SMA20,
      sourceCol: 'close',
      windowSize: 20,
      minPeriods: 20,
    },
    {
      kind: 'clv',
      alias: FEATURE_ALIASES.CLV,
    },
    {
      kind: 'shift',
      alias: FEATURE_ALIASES.PREV_CLOSE,
      sourceCol: 'close',
      periods: 1,
    },
    {
      kind: 'shift',
      alias: FEATURE_ALIASES.PREV_HIGH,
      sourceCol: 'high',
      periods: 1,
    },
    {
      kind: 'shift',
      alias: FEATURE_ALIASES.PREV_LOW,
      sourceCol: 'low',
      periods: 1,
    },
    {
      kind: 'shift',
      alias: FEATURE_ALIASES.PREV_VOL,
      sourceCol: 'volume',
      periods: 1,
    },
    {
      kind: 'shift',
      alias: FEATURE_ALIASES.CLOSE_LAG3,
      sourceCol: 'close',
      periods: 3,
    },
    {
      kind: 'shift',
      alias: FEATURE_ALIASES.CLOSE_LAG5,
      sourceCol: 'close',
      periods: 5,
    },
    // Stage 2: ATR / prior-bar rolling & Stage-1 shifts
    {
      kind: 'atr',
      alias: FEATURE_ALIASES.ATR20,
      period: 20,
      initMode: 'wilder_sma',
    },
    {
      kind: 'down_bar_max_volume',
      alias: FEATURE_ALIASES.DOWN_BAR_MAX_VOL_10,
      windowSize: 10,
      minPeriods: 10,
    },
    {
      kind: 'rolling_mean',
      alias: FEATURE_ALIASES.PREV_AVG_VOL_20,
      sourceCol: FEATURE_ALIASES.PREV_VOL,
      windowSize: 20,
      minPeriods: 20,
    },
    {
      kind: 'rolling_max',
      alias: FEATURE_ALIASES.PREV_MAX_VOL_20,
      sourceCol: FEATURE_ALIASES.PREV_VOL,
      windowSize: 20,
      minPeriods: 20,
    },
    {
      kind: 'rolling_max',
      alias: FEATURE_ALIASES.PREV_MAX_CLOSE_15,
      sourceCol: FEATURE_ALIASES.PREV_CLOSE,
      windowSize: 15,
      minPeriods: 15,
    },
    {
      kind: 'rolling_min',
      alias: FEATURE_ALIASES.PREV_MIN_CLOSE_15,
      sourceCol: FEATURE_ALIASES.PREV_CLOSE,
      windowSize: 15,
      minPeriods: 15,
    },
    {
      kind: 'rolling_min',
      alias: FEATURE_ALIASES.PREV_MIN_LOW_10,
      sourceCol: FEATURE_ALIASES.PREV_LOW,
      windowSize: 10,
      minPeriods: 10,
    },
    {
      kind: 'rolling_min',
      alias: FEATURE_ALIASES.PREV_MIN_LOW_20,
      sourceCol: FEATURE_ALIASES.PREV_LOW,
      windowSize: 20,
      minPeriods: 20,
    },
    {
      kind: 'shift',
      alias: FEATURE_ALIASES.PREV_EMA10,
      sourceCol: FEATURE_ALIASES.EMA10,
      periods: 1,
    },
    {
      kind: 'shift',
      alias: FEATURE_ALIASES.PREV_SMA10,
      sourceCol: FEATURE_ALIASES.SMA10,
      periods: 1,
    },
  ];

export const SECTOR_IGNITION_REQUIRED_FEATURE_ALIASES: readonly string[] =
  SECTOR_IGNITION_FEATURE_SPECS.map((spec) => spec.alias);

export const PHASE2_STUDY_GRID: readonly EntryRuleConfig[] = [
  {
    variantId: 'P2_01_POCKET_PIVOT_EMA',
    ruleKind: 'POCKET_PIVOT',
    maKind: 'EMA',
    minBodyAtr: 0.85,
    minClv: 0.72,
    gapGradingMode: 'ALLOW_OFFENSIVE_GAP',
    maxTotalGainAtr: ENTRY_DEFAULT_MAX_TOTAL_GAIN_ATR,
    s1SlInitMode: 'ENTRY_LOW_MINUS_01_ATR',
  },
  {
    variantId: 'P2_02_LOOSE_IGNITION_EMA',
    ruleKind: 'LOOSE_IGNITION',
    maKind: 'EMA',
    minBodyAtr: 0.65,
    minClv: 0.6,
    gapGradingMode: 'ALLOW_OFFENSIVE_GAP',
    maxTotalGainAtr: ENTRY_DEFAULT_MAX_TOTAL_GAIN_ATR,
    s1SlInitMode: 'ENTRY_LOW_MINUS_01_ATR',
  },
  {
    variantId: 'P2_03_MINI_BOX_BREAKOUT_EMA',
    ruleKind: 'MINI_BOX_BREAKOUT',
    maKind: 'EMA',
    minBodyAtr: 0.8,
    minClv: 0.75,
    gapGradingMode: 'ALLOW_OFFENSIVE_GAP',
    maxTotalGainAtr: ENTRY_DEFAULT_MAX_TOTAL_GAIN_ATR,
    s1SlInitMode: 'ENTRY_LOW_MINUS_01_ATR',
  },
  {
    variantId: 'P2_04_ABSORPTION_IGNITION_EMA',
    ruleKind: 'ABSORPTION_IGNITION',
    maKind: 'EMA',
    minBodyAtr: 0.8,
    minClv: 0.7,
    gapGradingMode: 'ALLOW_OFFENSIVE_GAP',
    maxTotalGainAtr: ENTRY_DEFAULT_MAX_TOTAL_GAIN_ATR,
    s1SlInitMode: 'ENTRY_LOW_MINUS_01_ATR',
  },
  {
    variantId: 'P2_05_POCKET_PIVOT_SMA',
    ruleKind: 'POCKET_PIVOT',
    maKind: 'SMA',
    minBodyAtr: 0.85,
    minClv: 0.72,
    gapGradingMode: 'ALLOW_OFFENSIVE_GAP',
    maxTotalGainAtr: ENTRY_DEFAULT_MAX_TOTAL_GAIN_ATR,
    s1SlInitMode: 'ENTRY_LOW_MINUS_01_ATR',
  },
  {
    variantId: 'P2_06_LOOSE_IGNITION_SMA',
    ruleKind: 'LOOSE_IGNITION',
    maKind: 'SMA',
    minBodyAtr: 0.65,
    minClv: 0.6,
    gapGradingMode: 'ALLOW_OFFENSIVE_GAP',
    maxTotalGainAtr: ENTRY_DEFAULT_MAX_TOTAL_GAIN_ATR,
    s1SlInitMode: 'ENTRY_LOW_MINUS_01_ATR',
  },
  {
    variantId: 'P2_07_MINI_BOX_BREAKOUT_SMA',
    ruleKind: 'MINI_BOX_BREAKOUT',
    maKind: 'SMA',
    minBodyAtr: 0.8,
    minClv: 0.75,
    gapGradingMode: 'ALLOW_OFFENSIVE_GAP',
    maxTotalGainAtr: ENTRY_DEFAULT_MAX_TOTAL_GAIN_ATR,
    s1SlInitMode: 'ENTRY_LOW_MINUS_01_ATR',
  },
  {
    variantId: 'P2_08_ABSORPTION_IGNITION_SMA',
    ruleKind: 'ABSORPTION_IGNITION',
    maKind: 'SMA',
    minBodyAtr: 0.8,
    minClv: 0.7,
    gapGradingMode: 'ALLOW_OFFENSIVE_GAP',
    maxTotalGainAtr: ENTRY_DEFAULT_MAX_TOTAL_GAIN_ATR,
    s1SlInitMode: 'ENTRY_LOW_MINUS_01_ATR',
  },
  {
    variantId: 'P2_09_POCKET_PIVOT_EMA_CLV65',
    ruleKind: 'POCKET_PIVOT',
    maKind: 'EMA',
    minBodyAtr: 0.85,
    minClv: 0.65,
    gapGradingMode: 'ALLOW_OFFENSIVE_GAP',
    maxTotalGainAtr: ENTRY_DEFAULT_MAX_TOTAL_GAIN_ATR,
    s1SlInitMode: 'ENTRY_LOW_MINUS_01_ATR',
  },
  {
    variantId: 'P2_10_POCKET_PIVOT_EMA_CLV70',
    ruleKind: 'POCKET_PIVOT',
    maKind: 'EMA',
    minBodyAtr: 0.85,
    minClv: 0.7,
    gapGradingMode: 'ALLOW_OFFENSIVE_GAP',
    maxTotalGainAtr: ENTRY_DEFAULT_MAX_TOTAL_GAIN_ATR,
    s1SlInitMode: 'ENTRY_LOW_MINUS_01_ATR',
  },
  {
    variantId: 'P2_11_POCKET_PIVOT_EMA_CLV75',
    ruleKind: 'POCKET_PIVOT',
    maKind: 'EMA',
    minBodyAtr: 0.85,
    minClv: 0.75,
    gapGradingMode: 'ALLOW_OFFENSIVE_GAP',
    maxTotalGainAtr: ENTRY_DEFAULT_MAX_TOTAL_GAIN_ATR,
    s1SlInitMode: 'ENTRY_LOW_MINUS_01_ATR',
  },
  {
    variantId: 'P2_12_POCKET_PIVOT_EMA_REJECT_GAPS',
    ruleKind: 'POCKET_PIVOT',
    maKind: 'EMA',
    minBodyAtr: 0.85,
    minClv: 0.72,
    gapGradingMode: 'REJECT_ALL_GAPS',
    maxTotalGainAtr: ENTRY_DEFAULT_MAX_TOTAL_GAIN_ATR,
    s1SlInitMode: 'ENTRY_LOW_MINUS_01_ATR',
  },
];

export const EXIT_BASELINE_CONFIG: ExitConfig = {
  variantId: 'V00_BASELINE',
  s1SlInitMode: 'ENTRY_LOW_MINUS_01_ATR',
  s1StopExecution: 'INTRADAY_TOUCH',
  s1TimeStopDays: EXIT_S1_DEFAULT_TIME_STOP_DAYS,
  s2PromoteAtr: EXIT_S2_DEFAULT_PROMOTE_ATR,
  s2StopExecution: 'CLOSE_CONFIRM',
  s2TrailMode: 'ATR_CHANDELIER',
  s2ChandelierMult: EXIT_S2_DEFAULT_CHANDELIER_MULT,
  s2EmaPeriod: 10,
  enableS3: true,
  s3TrackAMode: 'PARTIAL_HALF',
  s3VolumeMult: EXIT_S3_DEFAULT_VOLUME_MULT,
  s3ClimaxTrailMult: EXIT_S3_DEFAULT_CLIMAX_TRAIL_MULT,
  s3StopExecution: 'INTRADAY_TOUCH',
  cooldownTradingDays: 0,
};

export interface Phase3AblationMatrixEntry {
  readonly axisName: string;
  readonly config: ExitConfig;
}

export const PHASE3_EXIT_ABLATION_GRID: readonly Phase3AblationMatrixEntry[] = [
  {
    axisName: 'BASELINE',
    config: EXIT_BASELINE_CONFIG,
  },
  {
    axisName: 'AXIS1_S1_STOP',
    config: {
      ...EXIT_BASELINE_CONFIG,
      variantId: 'V01_S1_CLOSE_CONFIRM',
      s1StopExecution: 'CLOSE_CONFIRM',
    },
  },
  {
    axisName: 'AXIS1_S1_STOP',
    config: {
      ...EXIT_BASELINE_CONFIG,
      variantId: 'V02_S1_ENTRY_OPEN',
      s1SlInitMode: 'ENTRY_OPEN',
    },
  },
  {
    axisName: 'AXIS1_S1_STOP',
    config: {
      ...EXIT_BASELINE_CONFIG,
      variantId: 'V03_S1_BODY_MID',
      s1SlInitMode: 'BODY_MID',
    },
  },
  {
    axisName: 'AXIS2_S1_TIME_STOP',
    config: {
      ...EXIT_BASELINE_CONFIG,
      variantId: 'V04_S1_TIME_3D',
      s1TimeStopDays: 3,
    },
  },
  {
    axisName: 'AXIS3_S2_EXECUTION',
    config: {
      ...EXIT_BASELINE_CONFIG,
      variantId: 'V05_S2_INTRADAY_TOUCH',
      s2StopExecution: 'INTRADAY_TOUCH',
    },
  },
  {
    axisName: 'AXIS4_S2_TRAIL',
    config: {
      ...EXIT_BASELINE_CONFIG,
      variantId: 'V06_S2_ATR_20',
      s2ChandelierMult: 2.0,
    },
  },
  {
    axisName: 'AXIS4_S2_TRAIL',
    config: {
      ...EXIT_BASELINE_CONFIG,
      variantId: 'V07_S2_ATR_25',
      s2ChandelierMult: 2.5,
    },
  },
  {
    axisName: 'AXIS4_S2_TRAIL',
    config: {
      ...EXIT_BASELINE_CONFIG,
      variantId: 'V08_S2_EMA10',
      s2TrailMode: 'EMA_LINE',
      s2EmaPeriod: 10,
    },
  },
  {
    axisName: 'AXIS4_S2_TRAIL',
    config: {
      ...EXIT_BASELINE_CONFIG,
      variantId: 'V09_S2_EMA12',
      s2TrailMode: 'EMA_LINE',
      s2EmaPeriod: 12,
    },
  },
  {
    axisName: 'AXIS5_S3_SWITCH_AND_SIZING',
    config: {
      ...EXIT_BASELINE_CONFIG,
      variantId: 'V10_S3_OFF',
      enableS3: false,
    },
  },
  {
    axisName: 'AXIS5_S3_SWITCH_AND_SIZING',
    config: {
      ...EXIT_BASELINE_CONFIG,
      variantId: 'V11_S3_TRACK_A_FULL',
      s3TrackAMode: 'FULL_EXIT',
    },
  },
  {
    axisName: 'AXIS6_S3_TRACK_B_EXECUTION',
    config: {
      ...EXIT_BASELINE_CONFIG,
      variantId: 'V12_S3_CLOSE_CONFIRM',
      s3StopExecution: 'CLOSE_CONFIRM',
    },
  },
  {
    axisName: 'AXIS7_COOLDOWN',
    config: {
      ...EXIT_BASELINE_CONFIG,
      variantId: 'V13_COOLDOWN_3D',
      cooldownTradingDays: 3,
    },
  },
  {
    axisName: 'AXIS7_COOLDOWN',
    config: {
      ...EXIT_BASELINE_CONFIG,
      variantId: 'V14_COOLDOWN_5D',
      cooldownTradingDays: 5,
    },
  },
];

export const V1_DAILY_DEGRADATIONS: readonly string[] = [
  'Test MySQL contains 0 rows of period=5 bars; V1 validation executes purely on daily bars with next-day open fills (no intraday 5m stop penetration).',
  'Day-1 09:30-09:45 gap-down observation window and 5m confirmation bar rules are verified offline via unit tests and LocalFixturePanelDataAdapter.loadIntradayBars.',
];

export const ATTRIBUTION_SCHEMA_VERSION =
  'sector_ignition_attribution_v1' as const;

export const S3_REGIME_GATE_MODES = Object.freeze({
  ALWAYS: 'ALWAYS',
  NON_BULL_ONLY: 'NON_BULL_ONLY',
} as const);

export const BINARY_MARKET_REGIMES = Object.freeze({
  BULL: 'BULL',
  NON_BULL: 'NON_BULL',
} as const);

export const RAW_MARKET_REGIME_LABELS = Object.freeze({
  BULL: 'BULL',
  POST_BULL_OSCILLATION: 'POST_BULL_OSCILLATION',
  BEAR: 'BEAR',
  POST_BEAR_OSCILLATION: 'POST_BEAR_OSCILLATION',
  NEUTRAL: 'NEUTRAL',
} as const);

export const EXIT_REASON_BUCKETS = Object.freeze({
  S1_STOP: 'S1_STOP',
  S1_TIME_STOP: 'S1_TIME_STOP',
  S2_TRAIL: 'S2_TRAIL',
  S3_TRACK_A: 'S3_TRACK_A',
  S3_TRACK_B: 'S3_TRACK_B',
  OTHER: 'OTHER',
} as const);

export const CANONICAL_EXIT_REASON_BUCKETS: readonly ExitReasonBucket[] =
  Object.freeze([
    EXIT_REASON_BUCKETS.S1_STOP,
    EXIT_REASON_BUCKETS.S1_TIME_STOP,
    EXIT_REASON_BUCKETS.S2_TRAIL,
    EXIT_REASON_BUCKETS.S3_TRACK_A,
    EXIT_REASON_BUCKETS.S3_TRACK_B,
  ]);

export const EXIT_REASON_TO_BUCKET_MAP: Readonly<
  Record<string, ExitReasonBucket>
> = Object.freeze({
  S1_INTRADAY_GAP_STOP: EXIT_REASON_BUCKETS.S1_STOP,
  S1_INTRADAY_TOUCH_STOP: EXIT_REASON_BUCKETS.S1_STOP,
  S1_CLOSE_STOP: EXIT_REASON_BUCKETS.S1_STOP,
  S1_TIME_STOP: EXIT_REASON_BUCKETS.S1_TIME_STOP,
  S2_INTRADAY_GAP_STOP: EXIT_REASON_BUCKETS.S2_TRAIL,
  S2_INTRADAY_TOUCH_STOP: EXIT_REASON_BUCKETS.S2_TRAIL,
  S2_CLOSE_STOP: EXIT_REASON_BUCKETS.S2_TRAIL,
  S2_EMA_BREAK: EXIT_REASON_BUCKETS.S2_TRAIL,
  S3_TRACK_A_HALF: EXIT_REASON_BUCKETS.S3_TRACK_A,
  S3_TRACK_A_FULL: EXIT_REASON_BUCKETS.S3_TRACK_A,
  S3_TRACK_A_FULL_LOT_UPGRADE: EXIT_REASON_BUCKETS.S3_TRACK_A,
  S3_INTRADAY_GAP_STOP: EXIT_REASON_BUCKETS.S3_TRACK_B,
  S3_INTRADAY_TOUCH_STOP: EXIT_REASON_BUCKETS.S3_TRACK_B,
  S3_CLOSE_STOP: EXIT_REASON_BUCKETS.S3_TRACK_B,
});

export const ATTRIBUTION_PARTITION_LABELS = Object.freeze({
  IS: 'IS (80% Tracks)',
  TEMPORAL_OOS: 'Temporal OOS (All Tracks)',
  HOLDOUT_OOS: 'Holdout OOS (20% Tracks)',
} as const);

export const ATTRIBUTION_SEGMENT_IDS = Object.freeze({
  IS_2019_2021: 'IS_2019_2021',
  IS_2022_2024: 'IS_2022_2024',
  HOLDOUT_OOS: 'HOLDOUT_OOS',
  TEMPORAL_OOS: 'TEMPORAL_OOS',
} as const);

export const ATTRIBUTION_SEGMENT_ORDER: readonly RegimeSegmentId[] =
  Object.freeze([
    ATTRIBUTION_SEGMENT_IDS.IS_2019_2021,
    ATTRIBUTION_SEGMENT_IDS.IS_2022_2024,
    ATTRIBUTION_SEGMENT_IDS.HOLDOUT_OOS,
    ATTRIBUTION_SEGMENT_IDS.TEMPORAL_OOS,
  ]);

export const ATTRIBUTION_SEGMENT_BOUNDS = Object.freeze({
  IS_2019_2021: Object.freeze({
    startDate: '2019-01-01',
    endDate: '2021-12-31',
    label: 'IS 2019-2021 (Bull)',
  }),
  IS_2022_2024: Object.freeze({
    startDate: '2022-01-01',
    endDate: '2024-12-31',
    label: 'IS 2022-2024 (Bear/Range)',
  }),
  HOLDOUT_OOS: Object.freeze({
    label: 'Holdout OOS (20% Tracks)',
  }),
  TEMPORAL_OOS: Object.freeze({
    label: 'Temporal OOS (2025-2026)',
  }),
} as const);

export const REGIME_SLICE_KINDS = Object.freeze({
  ALL: 'ALL',
  BULL: 'BULL',
  NON_BULL: 'NON_BULL',
} as const);

export const REGIME_SLICE_ORDER: readonly RegimeSliceKind[] = Object.freeze([
  REGIME_SLICE_KINDS.ALL,
  REGIME_SLICE_KINDS.BULL,
  REGIME_SLICE_KINDS.NON_BULL,
]);

export const REGIME_COMPARISON_CONFIG_IDS = Object.freeze({
  V14_COOLDOWN_5D: 'V14_COOLDOWN_5D',
  V10_S3_OFF: 'V10_S3_OFF',
  V14_S3_OFF: 'V14_S3_OFF',
  V14_REGIME_SWITCH: 'V14_REGIME_SWITCH',
} as const);

export const REGIME_COMPARISON_CONFIG_ORDER: readonly RegimeComparisonConfigId[] =
  Object.freeze([
    REGIME_COMPARISON_CONFIG_IDS.V14_COOLDOWN_5D,
    REGIME_COMPARISON_CONFIG_IDS.V10_S3_OFF,
    REGIME_COMPARISON_CONFIG_IDS.V14_S3_OFF,
    REGIME_COMPARISON_CONFIG_IDS.V14_REGIME_SWITCH,
  ]);

export const ATTRIBUTION_COOLDOWN_5D = 5;

export const V14_COOLDOWN_5D_CONFIG: ExitConfig = Object.freeze({
  ...EXIT_BASELINE_CONFIG,
  variantId: REGIME_COMPARISON_CONFIG_IDS.V14_COOLDOWN_5D,
  cooldownTradingDays: ATTRIBUTION_COOLDOWN_5D,
});

export const V10_S3_OFF_CONFIG: ExitConfig = Object.freeze({
  ...EXIT_BASELINE_CONFIG,
  variantId: REGIME_COMPARISON_CONFIG_IDS.V10_S3_OFF,
  enableS3: false,
  cooldownTradingDays: 0,
});

export const V14_S3_OFF_CONFIG: ExitConfig = Object.freeze({
  ...EXIT_BASELINE_CONFIG,
  variantId: REGIME_COMPARISON_CONFIG_IDS.V14_S3_OFF,
  enableS3: false,
  cooldownTradingDays: ATTRIBUTION_COOLDOWN_5D,
});

export const V14_REGIME_SWITCH_CONFIG: ExitConfig = Object.freeze({
  ...EXIT_BASELINE_CONFIG,
  variantId: REGIME_COMPARISON_CONFIG_IDS.V14_REGIME_SWITCH,
  cooldownTradingDays: ATTRIBUTION_COOLDOWN_5D,
  s3RegimeGateMode: S3_REGIME_GATE_MODES.NON_BULL_ONLY,
});

export const REGIME_COMPARISON_CONFIG_BY_ID: Readonly<
  Record<RegimeComparisonConfigId, ExitConfig>
> = Object.freeze({
  V14_COOLDOWN_5D: V14_COOLDOWN_5D_CONFIG,
  V10_S3_OFF: V10_S3_OFF_CONFIG,
  V14_S3_OFF: V14_S3_OFF_CONFIG,
  V14_REGIME_SWITCH: V14_REGIME_SWITCH_CONFIG,
});

export const SYMMETRY_MIN_TRADES_PER_SLICE = 20;

export const SYMMETRY_VERDICTS = Object.freeze({
  SYMMETRIC_SUPPORTED: 'SYMMETRIC_SUPPORTED',
  FALSIFIED_IS_OOS_DIVERGENCE: 'FALSIFIED_IS_OOS_DIVERGENCE',
  INCONCLUSIVE_INSUFFICIENT_SAMPLES: 'INCONCLUSIVE_INSUFFICIENT_SAMPLES',
} as const);

export const SYMMETRY_CHECK_IDS = Object.freeze({
  IS_BULL_SYMMETRY: 'IS_BULL_SYMMETRY',
  TEMPORAL_OOS_BULL_SYMMETRY: 'TEMPORAL_OOS_BULL_SYMMETRY',
  HOLDOUT_OOS_BULL_SYMMETRY: 'HOLDOUT_OOS_BULL_SYMMETRY',
  IS_NON_BULL_S3_RETENTION: 'IS_NON_BULL_S3_RETENTION',
} as const);

export const REGIME_DEFAULT_PROXY_CODE = '510300.SH';
export const REGIME_DEFAULT_START_DATE = '2009-01-01';
export const REGIME_MAX_WINDOW_BARS = 2500;
export const REGIME_PLUGIN_ID = 'plugin.regime.shanghai-index';
export const REGIME_CACHE_SCHEMA_VERSION = 'sector_ignition_regime_cache_v1';
export const REGIME_DEFAULT_CACHE_SUBDIR = 'mist-regime-cache';
export const REGIME_LOAD_STATUSES = Object.freeze({
  LOADED_LIVE: 'LOADED_LIVE',
  LOADED_CACHE: 'LOADED_CACHE',
  LOADED_JSON: 'LOADED_JSON',
  SKIPPED_BY_FLAG: 'SKIPPED_BY_FLAG',
  DEGRADED_PLUGIN_UNAVAILABLE: 'DEGRADED_PLUGIN_UNAVAILABLE',
  DEGRADED_PROXY_MISSING: 'DEGRADED_PROXY_MISSING',
  DEGRADED_ERROR: 'DEGRADED_ERROR',
} as const);
