import { getShanghaiHourAndMinute } from '@app/timezone';
import { ORDER_SIDES } from '../../strategy.constants';
import { applySlippageLi } from '../../trading-shared/fees';
import { applyRatioLi, yuanToLi, type Li } from '../../trading-shared/money';
import { buildInitialDefensePriceLi } from './entry-rules';
import {
  BINARY_MARKET_REGIMES,
  EXIT_INTRADAY_5M_GAP_WINDOW_END_MIN,
  EXIT_INTRADAY_5M_GAP_WINDOW_START_MIN,
  EXIT_S2_FLOOR_ATR_OFFSET,
  EXIT_S3_ANCHOR_ATR_MULT,
  EXIT_S3_EMA12_BIAS_ATR_MULT,
  EXIT_S3_LAG3_ATR_MULT,
  EXIT_S3_LAG5_ATR_MULT,
  EXIT_S3_TRACK_A_MAX_BODY_ATR,
  EXIT_S3_TRACK_A_MAX_CLOSE_ABOVE_OPEN_ATR,
  EXIT_S3_TRACK_A_MAX_CLV,
  S3_REGIME_GATE_MODES,
  SECTOR_IGNITION_DEFAULT_SLIPPAGE_RATIO,
} from './sector-ignition.constants';
import type {
  BinaryMarketRegime,
  DailyEodExitResult,
  DailyStopTriggerResult,
  ExitConfig,
  ExitStage,
  IgnitionType,
  Intraday5mDecision,
  Intraday5mObservationState,
  PrecomputedEntrySignal,
  SectorIgnitionEntryAnchor,
  SectorIgnitionExitState,
  StopExecutionMode,
} from './sector-ignition.types';

const STAGE_S1 = 'S1' as const;
const STAGE_S2 = 'S2' as const;
const STAGE_S3 = 'S3' as const;

const STOP_MODE_INTRADAY_TOUCH = 'INTRADAY_TOUCH' as const;
const STOP_MODE_CLOSE_CONFIRM = 'CLOSE_CONFIRM' as const;

const S2_TRAIL_ATR_CHANDELIER = 'ATR_CHANDELIER';
const S2_TRAIL_EMA_LINE = 'EMA_LINE';
const S2_EMA_PERIOD_10 = 10;

const S3_TRACK_A_OFF = 'OFF';
const S3_TRACK_A_FULL_EXIT = 'FULL_EXIT';
const S3_TRACK_A_PARTIAL_HALF = 'PARTIAL_HALF';

const ORDER_ACTION_NONE = 'NONE';
const ORDER_ACTION_EXIT_FULL = 'EXIT_FULL';
const ORDER_ACTION_EXIT_HALF = 'EXIT_HALF';

const REASON_INTRADAY_GAP_SUFFIX = '_INTRADAY_GAP_STOP';
const REASON_INTRADAY_TOUCH_SUFFIX = '_INTRADAY_TOUCH_STOP';
const REASON_CLOSE_STOP_SUFFIX = '_CLOSE_STOP';
const REASON_S1_TIME_STOP = 'S1_TIME_STOP';
const REASON_S2_EMA_BREAK = 'S2_EMA_BREAK';
const REASON_S3_TRACK_A_FULL = 'S3_TRACK_A_FULL';
const REASON_S3_TRACK_A_HALF = 'S3_TRACK_A_HALF';
const REASON_5M_GAP_WINDOW_BREAK = 'INTRADAY_5M_GAP_WINDOW_BREAK';
const REASON_5M_STOP_CONFIRM = 'INTRADAY_5M_STOP_CONFIRM';

const DEFAULT_INTRADAY_5M_CONFIRM_BARS = 2;

export interface InitialExitStateOptions {
  readonly fillOpenLi?: Li;
  readonly fillHighLi?: Li;
  readonly fillCloseLi?: Li;
}

export interface DailyStopTriggerInput {
  readonly state: SectorIgnitionExitState;
  readonly config: ExitConfig;
  readonly openLi: Li;
  readonly lowLi: Li;
  readonly sellableShares: number;
  readonly limitDownBlocked: boolean;
  readonly slippageRatio?: number;
}

export interface DailyEodBarInput {
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly atr20: number | null;
  readonly clv: number | null;
  readonly ema10: number | null;
  readonly ema12: number | null;
  readonly prevLow: number | null;
  readonly closeLag3: number | null;
  readonly closeLag5: number | null;
  readonly prevAvgVol20: number | null;
  readonly prevMaxVol20: number | null;
}

export interface DailyEodExitInput {
  readonly state: SectorIgnitionExitState;
  readonly anchor:
    | SectorIgnitionEntryAnchor
    | Pick<PrecomputedEntrySignal, 'signalAnchorPriceLi' | 'atr0Li'>;
  readonly config: ExitConfig;
  readonly isFillDay: boolean;
  readonly bar: DailyEodBarInput;
  readonly marketRegime?: BinaryMarketRegime;
}

export interface Intraday5mBarInput {
  readonly timestampMs: number;
  readonly lowLi: Li;
  readonly closeLi: Li;
}

export interface Intraday5mEvalOptions {
  readonly confirmBars?: number;
}

function maxBigInt(a: Li, b: Li): Li {
  return a >= b ? a : b;
}

function isFinitePositiveNumber(
  value: number | null | undefined,
): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isFiniteOptionalNumber(
  value: number | null | undefined,
): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function resolveStageStopExecution(
  stage: ExitStage,
  config: ExitConfig,
): StopExecutionMode {
  switch (stage) {
    case STAGE_S1:
      return config.s1StopExecution;
    case STAGE_S2:
      return config.s2StopExecution;
    case STAGE_S3:
      return config.s3StopExecution;
  }
}

function deriveInitialExitState(params: {
  readonly ignitionType: IgnitionType;
  readonly signalAnchorPriceLi: Li;
  readonly entryOpenLi: Li;
  readonly entryLowLi: Li;
  readonly bodyMidLi: Li;
  readonly atr0Li: Li;
  readonly config: ExitConfig;
  readonly options?: InitialExitStateOptions;
}): SectorIgnitionExitState {
  const {
    ignitionType,
    signalAnchorPriceLi,
    entryOpenLi,
    entryLowLi,
    bodyMidLi,
    atr0Li,
    config,
    options,
  } = params;

  const unifiedStopPriceLi = buildInitialDefensePriceLi({
    ignitionType,
    s1SlInitMode: config.s1SlInitMode,
    signalAnchorPriceLi,
    entryOpenLi,
    entryLowLi,
    bodyMidLi,
    atr0Li,
  });

  const openGapObserveActive =
    options?.fillOpenLi !== undefined &&
    options.fillOpenLi < unifiedStopPriceLi;

  return {
    currentStage: STAGE_S1,
    unifiedStopPriceLi,
    holdingTradingDays: 0,
    highestCloseSinceEntryLi: options?.fillCloseLi ?? 0n,
    highestHighSinceEntryLi: options?.fillHighLi ?? 0n,
    s3TrackAPartialTaken: false,
    openGapObserveActive,
    first15mLowLi: null,
  };
}

/**
 * 初始化持仓开仓日（T+1 成交瞬间）的不可变 S1 出场状态。
 * 根据当前 `ExitConfig.s1SlInitMode` 与入场锚点重新派生 S1 初始硬止损价。
 */
export function createInitialExitState(
  anchor: SectorIgnitionEntryAnchor,
  config: ExitConfig,
  options?: InitialExitStateOptions,
): SectorIgnitionExitState {
  return deriveInitialExitState({
    ignitionType: anchor.custom.ignitionType,
    signalAnchorPriceLi: BigInt(anchor.signalAnchorPriceLi),
    entryOpenLi: BigInt(anchor.custom.entryOpenLi),
    entryLowLi: BigInt(anchor.entryLowLi),
    bodyMidLi: BigInt(anchor.custom.bodyMidLi),
    atr0Li: BigInt(anchor.atr0Li),
    config,
    options,
  });
}

/**
 * 基于已预转换整数厘价格的退出无关入场信号初始化 S1 出场状态。
 * 严格按当前 `config.s1SlInitMode` 动态计算初始止损线。
 */
export function createInitialExitStateFromSignal(
  signal: PrecomputedEntrySignal,
  config: ExitConfig,
  options?: InitialExitStateOptions,
): SectorIgnitionExitState {
  return deriveInitialExitState({
    ignitionType: signal.ignitionType,
    signalAnchorPriceLi: signal.signalAnchorPriceLi,
    entryOpenLi: signal.entryOpenLi,
    entryLowLi: signal.entryLowLi,
    bodyMidLi: signal.bodyMidLi,
    atr0Li: signal.atr0Li,
    config,
    options,
  });
}

/**
 * 日内盘中硬止损门控（反乐观偏置铁律：严格在同日新高更新、阶段跃迁与收盘logic之前执行）。
 * 仅读取昨日收盘冻结的 `state.unifiedStopPriceLi`，优先判定跳空低开，其次判定日内最低价触及。
 */
export function evaluateDailyStopTrigger(
  input: DailyStopTriggerInput,
): DailyStopTriggerResult {
  const {
    state,
    config,
    openLi,
    lowLi,
    sellableShares,
    limitDownBlocked,
    slippageRatio = SECTOR_IGNITION_DEFAULT_SLIPPAGE_RATIO,
  } = input;

  if (sellableShares <= 0) {
    return {
      triggered: false,
      blockedByLimitDown: false,
      exitPriceLi: null,
      reason: null,
    };
  }

  const execMode = resolveStageStopExecution(state.currentStage, config);
  if (execMode !== STOP_MODE_INTRADAY_TOUCH) {
    return {
      triggered: false,
      blockedByLimitDown: false,
      exitPriceLi: null,
      reason: null,
    };
  }

  const prevStopLi = state.unifiedStopPriceLi;
  if (openLi <= prevStopLi) {
    const reason = `${state.currentStage}${REASON_INTRADAY_GAP_SUFFIX}`;
    return {
      triggered: true,
      blockedByLimitDown: limitDownBlocked,
      exitPriceLi: limitDownBlocked
        ? null
        : applySlippageLi(openLi, ORDER_SIDES.SELL, slippageRatio),
      reason,
    };
  }

  if (lowLi <= prevStopLi) {
    const reason = `${state.currentStage}${REASON_INTRADAY_TOUCH_SUFFIX}`;
    return {
      triggered: true,
      blockedByLimitDown: limitDownBlocked,
      exitPriceLi: limitDownBlocked
        ? null
        : applySlippageLi(prevStopLi, ORDER_SIDES.SELL, slippageRatio),
      reason,
    };
  }

  return {
    triggered: false,
    blockedByLimitDown: false,
    exitPriceLi: null,
    reason: null,
  };
}

function evaluateS3Promotion(
  bar: DailyEodBarInput,
  closeLi: Li,
  signalAnchorPriceLi: Li,
  atr0Li: Li,
  atr20: number,
  effectiveEnableS3: boolean,
): boolean {
  if (!effectiveEnableS3 || atr20 <= 0) {
    return false;
  }
  const lag3Hit =
    isFiniteOptionalNumber(bar.closeLag3) &&
    bar.close - bar.closeLag3 >= EXIT_S3_LAG3_ATR_MULT * atr20;
  const lag5Hit =
    isFiniteOptionalNumber(bar.closeLag5) &&
    bar.close - bar.closeLag5 >= EXIT_S3_LAG5_ATR_MULT * atr20;
  const anchorGainHit =
    closeLi - signalAnchorPriceLi >=
    applyRatioLi(atr0Li, EXIT_S3_ANCHOR_ATR_MULT);
  const ema12BiasHit =
    isFiniteOptionalNumber(bar.ema12) &&
    bar.close - bar.ema12 >= EXIT_S3_EMA12_BIAS_ATR_MULT * atr20;

  return lag3Hit || lag5Hit || anchorGainHit || ema12BiasHit;
}

function evaluateS3TrackACondition(
  bar: DailyEodBarInput,
  atr20: number,
  config: ExitConfig,
): boolean {
  if (!isFinitePositiveNumber(bar.prevAvgVol20)) {
    return false;
  }
  const volumeRatioHit = bar.volume >= config.s3VolumeMult * bar.prevAvgVol20;
  const volumeBreakoutHit =
    isFinitePositiveNumber(bar.prevMaxVol20) && bar.volume > bar.prevMaxVol20;
  if (!volumeRatioHit && !volumeBreakoutHit) {
    return false;
  }

  const isLongUpperShadow =
    isFiniteOptionalNumber(bar.clv) && bar.clv <= EXIT_S3_TRACK_A_MAX_CLV;
  const isNarrowStallingBar =
    atr20 > 0 &&
    Math.abs(bar.close - bar.open) <= EXIT_S3_TRACK_A_MAX_BODY_ATR * atr20 &&
    bar.close <= bar.open + EXIT_S3_TRACK_A_MAX_CLOSE_ABOVE_OPEN_ATR * atr20;

  return isLongUpperShadow || isNarrowStallingBar;
}

/**
 * 日线收盘状态更新、单向阶段跃迁（S1->S2 / S1->S3 / S2->S3，永不降级）、
 * 单调不降止损线推进与次日开盘离场指令排队。
 */
export function evaluateDailyEodExit(
  input: DailyEodExitInput,
): DailyEodExitResult {
  const { state, anchor, config, isFillDay, bar } = input;

  const highLi = yuanToLi(bar.high);
  const closeLi = yuanToLi(bar.close);
  const holdingTradingDays = isFillDay ? 0 : state.holdingTradingDays + 1;
  const highestCloseSinceEntryLi = maxBigInt(
    state.highestCloseSinceEntryLi,
    closeLi,
  );
  const highestHighSinceEntryLi = maxBigInt(
    state.highestHighSinceEntryLi,
    highLi,
  );

  const baseUpdatedState: SectorIgnitionExitState = {
    ...state,
    holdingTradingDays,
    highestCloseSinceEntryLi,
    highestHighSinceEntryLi,
  };

  const currentExecMode = resolveStageStopExecution(state.currentStage, config);
  if (
    currentExecMode === STOP_MODE_CLOSE_CONFIRM &&
    closeLi < state.unifiedStopPriceLi
  ) {
    return {
      nextState: baseUpdatedState,
      orderAction: ORDER_ACTION_EXIT_FULL,
      reason: `${state.currentStage}${REASON_CLOSE_STOP_SUFFIX}`,
      applyCooldown: true,
    };
  }

  const signalAnchorPriceLi =
    typeof anchor.signalAnchorPriceLi === 'bigint'
      ? anchor.signalAnchorPriceLi
      : BigInt(anchor.signalAnchorPriceLi);
  const atr0Li =
    typeof anchor.atr0Li === 'bigint' ? anchor.atr0Li : BigInt(anchor.atr0Li);
  const atr20 = isFinitePositiveNumber(bar.atr20) ? bar.atr20 : 0;

  const s3GateMode = config.s3RegimeGateMode ?? S3_REGIME_GATE_MODES.ALWAYS;
  const effectiveEnableS3 =
    config.enableS3 &&
    (s3GateMode === S3_REGIME_GATE_MODES.ALWAYS ||
      input.marketRegime !== BINARY_MARKET_REGIMES.BULL);

  const s3Triggered = evaluateS3Promotion(
    bar,
    closeLi,
    signalAnchorPriceLi,
    atr0Li,
    atr20,
    effectiveEnableS3,
  );
  const s2Triggered =
    closeLi - signalAnchorPriceLi >= applyRatioLi(atr0Li, config.s2PromoteAtr);

  const nextStage: ExitStage =
    state.currentStage === STAGE_S3
      ? STAGE_S3
      : s3Triggered
        ? STAGE_S3
        : state.currentStage === STAGE_S1 && s2Triggered
          ? STAGE_S2
          : state.currentStage;

  if (nextStage === STAGE_S1 && holdingTradingDays >= config.s1TimeStopDays) {
    return {
      nextState: {
        ...baseUpdatedState,
        currentStage: nextStage,
      },
      orderAction: ORDER_ACTION_EXIT_FULL,
      reason: REASON_S1_TIME_STOP,
      applyCooldown: true,
    };
  }

  const slFloorLi =
    signalAnchorPriceLi + applyRatioLi(atr0Li, EXIT_S2_FLOOR_ATR_OFFSET);
  const atr20Li = atr20 > 0 ? yuanToLi(atr20) : 0n;

  let candidateStopLi = state.unifiedStopPriceLi;
  if (nextStage === STAGE_S2) {
    if (config.s2TrailMode === S2_TRAIL_ATR_CHANDELIER && atr20Li > 0n) {
      const chandelierLi =
        highestHighSinceEntryLi -
        applyRatioLi(atr20Li, config.s2ChandelierMult);
      candidateStopLi = maxBigInt(slFloorLi, chandelierLi);
    } else {
      candidateStopLi = slFloorLi;
    }
  } else if (nextStage === STAGE_S3) {
    const prevLowLi = isFinitePositiveNumber(bar.prevLow)
      ? yuanToLi(bar.prevLow)
      : 0n;
    const climaxTrailLi =
      atr20Li > 0n
        ? highestHighSinceEntryLi -
          applyRatioLi(atr20Li, config.s3ClimaxTrailMult)
        : 0n;
    candidateStopLi = maxBigInt(slFloorLi, maxBigInt(prevLowLi, climaxTrailLi));
  }

  const nextUnifiedStopPriceLi = maxBigInt(
    state.unifiedStopPriceLi,
    candidateStopLi,
  );

  const promotedState: SectorIgnitionExitState = {
    ...baseUpdatedState,
    currentStage: nextStage,
    unifiedStopPriceLi: nextUnifiedStopPriceLi,
  };

  if (nextStage === STAGE_S2 && config.s2TrailMode === S2_TRAIL_EMA_LINE) {
    const emaRef =
      config.s2EmaPeriod === S2_EMA_PERIOD_10 ? bar.ema10 : bar.ema12;
    if (isFiniteOptionalNumber(emaRef) && bar.close < emaRef) {
      return {
        nextState: promotedState,
        orderAction: ORDER_ACTION_EXIT_FULL,
        reason: REASON_S2_EMA_BREAK,
        applyCooldown: true,
      };
    }
  }

  if (
    nextStage === STAGE_S3 &&
    config.s3TrackAMode !== S3_TRACK_A_OFF &&
    !state.s3TrackAPartialTaken &&
    evaluateS3TrackACondition(bar, atr20, config)
  ) {
    if (config.s3TrackAMode === S3_TRACK_A_FULL_EXIT) {
      return {
        nextState: promotedState,
        orderAction: ORDER_ACTION_EXIT_FULL,
        reason: REASON_S3_TRACK_A_FULL,
        applyCooldown: true,
      };
    }
    if (config.s3TrackAMode === S3_TRACK_A_PARTIAL_HALF) {
      return {
        nextState: {
          ...promotedState,
          s3TrackAPartialTaken: true,
        },
        orderAction: ORDER_ACTION_EXIT_HALF,
        reason: REASON_S3_TRACK_A_HALF,
        applyCooldown: false,
      };
    }
  }

  return {
    nextState: promotedState,
    orderAction: ORDER_ACTION_NONE,
    reason: null,
    applyCooldown: false,
  };
}

/**
 * 离线 5m 观察窗与连续击穿确认纯函数（供 Stage 1 离线单测与 E2E 校验，Stage 2 SI-13 直接复用）：
 * - 当 `openGapObserveActive === true` 且处于 `[09:30, 09:45)` 观察窗时，仅记录 `first15mLowLi` 不立即止损；
 * - 抵达 `09:45` 裁决点时，若 `closeLi < unifiedStopPriceLi` 或 `lowLi < first15mLowLi` 则触发离场，否则结束观察窗；
 * - 常规盘中模式按连续 `confirmBars` 根 5m 收盘跌破 `unifiedStopPriceLi` 触发离场。
 */
export function evaluateIntraday5mBar(
  obsState: Intraday5mObservationState,
  exitState: Pick<SectorIgnitionExitState, 'unifiedStopPriceLi'>,
  bar: Intraday5mBarInput,
  options?: Intraday5mEvalOptions,
): Intraday5mDecision {
  const { wallMinute } = getShanghaiHourAndMinute(bar.timestampMs);
  const stopLi = exitState.unifiedStopPriceLi;

  if (obsState.openGapObserveActive) {
    if (
      wallMinute >= EXIT_INTRADAY_5M_GAP_WINDOW_START_MIN &&
      wallMinute < EXIT_INTRADAY_5M_GAP_WINDOW_END_MIN
    ) {
      const updatedFirst15mLow =
        obsState.first15mLowLi === null || bar.lowLi < obsState.first15mLowLi
          ? bar.lowLi
          : obsState.first15mLowLi;
      return {
        nextState: {
          openGapObserveActive: true,
          first15mLowLi: updatedFirst15mLow,
          consecutiveBreakCount: 0,
        },
        triggeredExit: false,
        reason: null,
      };
    }

    if (wallMinute >= EXIT_INTRADAY_5M_GAP_WINDOW_END_MIN) {
      const priorWindowLow = obsState.first15mLowLi;
      const breachedStop = bar.closeLi < stopLi;
      const breachedWindowLow =
        priorWindowLow !== null && bar.lowLi < priorWindowLow;
      const finalWindowLow =
        priorWindowLow === null || bar.lowLi < priorWindowLow
          ? bar.lowLi
          : priorWindowLow;

      if (breachedStop || breachedWindowLow) {
        return {
          nextState: {
            openGapObserveActive: false,
            first15mLowLi: finalWindowLow,
            consecutiveBreakCount: 1,
          },
          triggeredExit: true,
          reason: REASON_5M_GAP_WINDOW_BREAK,
        };
      }

      return {
        nextState: {
          openGapObserveActive: false,
          first15mLowLi: finalWindowLow,
          consecutiveBreakCount: 0,
        },
        triggeredExit: false,
        reason: null,
      };
    }
  }

  const confirmBars = Math.max(
    1,
    options?.confirmBars ?? DEFAULT_INTRADAY_5M_CONFIRM_BARS,
  );
  if (bar.closeLi < stopLi) {
    const nextCount = obsState.consecutiveBreakCount + 1;
    if (nextCount >= confirmBars) {
      return {
        nextState: {
          ...obsState,
          consecutiveBreakCount: nextCount,
        },
        triggeredExit: true,
        reason: REASON_5M_STOP_CONFIRM,
      };
    }
    return {
      nextState: {
        ...obsState,
        consecutiveBreakCount: nextCount,
      },
      triggeredExit: false,
      reason: null,
    };
  }

  return {
    nextState: {
      ...obsState,
      consecutiveBreakCount: 0,
    },
    triggeredExit: false,
    reason: null,
  };
}
