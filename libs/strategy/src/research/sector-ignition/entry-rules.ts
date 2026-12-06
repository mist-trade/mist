import { applyRatioLi, yuanToLi, type Li } from '../../trading-shared/money';
import {
  ENTRY_ABSORPTION_ENGULF_OPEN_ATR,
  ENTRY_ABSORPTION_MA10_BUFFER,
  ENTRY_ABSORPTION_MIN_INDEX,
  ENTRY_ABSORPTION_VOL_MULT,
  ENTRY_FALLBACK_VOLUME_MULT,
  ENTRY_GAP_MIN_BODY_ATR,
  ENTRY_GAP_MIN_CLV,
  ENTRY_MA_KINDS,
  ENTRY_MAX_LOWER_SHADOW_RATIO,
  ENTRY_MINI_BOX_MAX_WIDTH_ATR,
  ENTRY_MINI_BOX_VOL_MULT,
  ENTRY_OFFENSIVE_GAP_ATR_THRESHOLD,
  ENTRY_POCKET_PIVOT_MAX_MA20_ATR,
  ENTRY_REJECT_REASONS,
  ENTRY_RULE_KINDS,
  ENTRY_SCORE_THRUST_ATR_CAP,
  ENTRY_SCORE_VOLUME_RATIO_CAP,
  ENTRY_SCORE_WEIGHT_CLV,
  ENTRY_SCORE_WEIGHT_THRUST,
  ENTRY_SCORE_WEIGHT_VOLUME,
  ENTRY_SL_INIT_ATR_MARGIN,
  ENTRY_SL_MAX_STOP_ATR,
  GAP_GRADING_MODES,
  IGNITION_TYPES,
  S1_SL_INIT_MODES,
  SECTOR_IGNITION_HALF_DIVISOR_BIGINT,
  SECTOR_IGNITION_SCHEMA_VERSION,
} from './sector-ignition.constants';
import type {
  DailySecuritySeries,
  EntryEvaluationResult,
  EntryRejectReason,
  EntryRuleConfig,
  IgnitionType,
  S1SlInitMode,
  SectorIgnitionAnchorCustom,
  SectorIgnitionEntryAnchor,
} from './sector-ignition.types';

export interface PriorityScoreInput {
  readonly body: number;
  readonly totalGain: number;
  readonly atr: number;
  readonly volume: number;
  readonly downBarMaxVol10: number;
  readonly clv: number;
}

export interface InitialDefenseInput {
  readonly ignitionType: IgnitionType;
  readonly s1SlInitMode: S1SlInitMode;
  readonly signalAnchorPriceLi: Li;
  readonly entryOpenLi: Li;
  readonly entryLowLi: Li;
  readonly bodyMidLi: Li;
  readonly atr0Li: Li;
}

function clampUnit(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function isFinitePositive(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isFiniteNumber(value: number | null | undefined): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function reject(rejectReason: EntryRejectReason): EntryEvaluationResult {
  return { matched: false, rejectReason };
}

/**
 * 计算单根入场候选 Bar 的横截面排序优先级评分（区间 [0, 1]）。
 */
export function computePriorityScore(input: PriorityScoreInput): number {
  const thrustNorm =
    input.atr > 0
      ? clampUnit(
          Math.max(input.body, input.totalGain) /
            input.atr /
            ENTRY_SCORE_THRUST_ATR_CAP,
        )
      : 0;
  const volNorm = clampUnit(
    input.volume /
      Math.max(input.downBarMaxVol10, 1) /
      ENTRY_SCORE_VOLUME_RATIO_CAP,
  );
  const clvNorm = clampUnit(input.clv);
  return (
    ENTRY_SCORE_WEIGHT_THRUST * thrustNorm +
    ENTRY_SCORE_WEIGHT_VOLUME * volNorm +
    ENTRY_SCORE_WEIGHT_CLV * clvNorm
  );
}

/**
 * 计算 S1 初始硬防守止损价（整数厘）。
 * - 攻击性缺口（OFFENSIVE_GAP）：锁定至开盘价或实体中点；
 * - 常规启动（NORMAL）：支持 ENTRY_LOW_MINUS_01_ATR（含最大 1.8 ATR 兜底）、ENTRY_OPEN、BODY_MID。
 */
export function buildInitialDefensePriceLi(input: InitialDefenseInput): Li {
  if (input.ignitionType === IGNITION_TYPES.OFFENSIVE_GAP) {
    return input.s1SlInitMode === S1_SL_INIT_MODES.BODY_MID
      ? input.bodyMidLi
      : input.entryOpenLi;
  }

  switch (input.s1SlInitMode) {
    case S1_SL_INIT_MODES.ENTRY_OPEN:
      return input.entryOpenLi;
    case S1_SL_INIT_MODES.BODY_MID:
      return input.bodyMidLi;
    case S1_SL_INIT_MODES.ENTRY_LOW_MINUS_01_ATR: {
      const lowMarginStop =
        input.entryLowLi - applyRatioLi(input.atr0Li, ENTRY_SL_INIT_ATR_MARGIN);
      const maxDistStop =
        input.signalAnchorPriceLi -
        applyRatioLi(input.atr0Li, ENTRY_SL_MAX_STOP_ATR);
      return lowMarginStop >= maxDistStop ? lowMarginStop : maxDistStop;
    }
  }
}

function classifyPolicyGap(
  gap: number,
  body: number,
  totalGain: number,
  atr: number,
  clvVal: number,
  config: EntryRuleConfig,
):
  | { readonly ok: true; readonly ignitionType: IgnitionType }
  | { readonly ok: false; readonly rejectReason: EntryRejectReason } {
  if (gap >= ENTRY_OFFENSIVE_GAP_ATR_THRESHOLD * atr) {
    if (config.gapGradingMode === GAP_GRADING_MODES.REJECT_ALL_GAPS) {
      return {
        ok: false,
        rejectReason: ENTRY_REJECT_REASONS.GAP_REJECTED_BY_CONFIG,
      };
    }
    if (clvVal < ENTRY_GAP_MIN_CLV) {
      return {
        ok: false,
        rejectReason: ENTRY_REJECT_REASONS.DISTRIBUTION_GAP_LONG_UPPER_SHADOW,
      };
    }
    if (totalGain > config.maxTotalGainAtr * atr) {
      return { ok: false, rejectReason: ENTRY_REJECT_REASONS.OVEREXTENDED_GAP };
    }
    if (
      body < ENTRY_GAP_MIN_BODY_ATR * atr ||
      totalGain < config.minBodyAtr * atr ||
      clvVal < config.minClv
    ) {
      return { ok: false, rejectReason: ENTRY_REJECT_REASONS.WEAK_GAP_THRUST };
    }
    return { ok: true, ignitionType: IGNITION_TYPES.OFFENSIVE_GAP };
  }

  if (body < config.minBodyAtr * atr || clvVal < config.minClv) {
    return {
      ok: false,
      rejectReason: ENTRY_REJECT_REASONS.INSUFFICIENT_BODY_OR_CLV,
    };
  }
  return { ok: true, ignitionType: IGNITION_TYPES.NORMAL };
}

function evaluateRuleSpecificGate(
  series: DailySecuritySeries,
  index: number,
  config: EntryRuleConfig,
  params: {
    readonly open: number;
    readonly low: number;
    readonly close: number;
    readonly volume: number;
    readonly atr: number;
    readonly ma10: number;
    readonly prevMa10: number;
    readonly ma20: number;
    readonly prevHigh: number | null;
    readonly downBarMaxVol10: number;
    readonly prevAvgVol20: number;
  },
): EntryRejectReason | null {
  const {
    open,
    low,
    close,
    volume,
    atr,
    ma10,
    prevMa10,
    ma20,
    prevHigh,
    downBarMaxVol10,
    prevAvgVol20,
  } = params;

  switch (config.ruleKind) {
    case ENTRY_RULE_KINDS.POCKET_PIVOT: {
      if ((close - ma20) / atr > ENTRY_POCKET_PIVOT_MAX_MA20_ATR) {
        return ENTRY_REJECT_REASONS.OVEREXTENDED_FROM_MA20;
      }
      if (close <= ma10) {
        return ENTRY_REJECT_REASONS.BELOW_MA10;
      }
      const slopeOrHighOk =
        ma10 >= prevMa10 || (isFiniteNumber(prevHigh) && close > prevHigh);
      if (!slopeOrHighOk) {
        return ENTRY_REJECT_REASONS.MA10_SLOPE_AND_HIGH_FAILED;
      }
      const volOk =
        (downBarMaxVol10 > 0 && volume > downBarMaxVol10) ||
        (downBarMaxVol10 === 0 &&
          volume > ENTRY_FALLBACK_VOLUME_MULT * prevAvgVol20);
      return volOk ? null : ENTRY_REJECT_REASONS.INSUFFICIENT_VOLUME;
    }

    case ENTRY_RULE_KINDS.LOOSE_IGNITION: {
      if (close <= ma10) {
        return ENTRY_REJECT_REASONS.BELOW_MA10;
      }
      const volOk =
        (downBarMaxVol10 > 0 && volume > downBarMaxVol10) ||
        volume > ENTRY_FALLBACK_VOLUME_MULT * prevAvgVol20;
      return volOk ? null : ENTRY_REJECT_REASONS.INSUFFICIENT_VOLUME;
    }

    case ENTRY_RULE_KINDS.MINI_BOX_BREAKOUT: {
      const prevMaxClose15 = series.prevMaxClose15[index];
      const prevMinClose15 = series.prevMinClose15[index];
      if (!isFiniteNumber(prevMaxClose15) || !isFiniteNumber(prevMinClose15)) {
        return ENTRY_REJECT_REASONS.INVALID_PREREQUISITE_FEATURES;
      }
      if (
        prevMaxClose15 - prevMinClose15 > ENTRY_MINI_BOX_MAX_WIDTH_ATR * atr ||
        close <= prevMaxClose15
      ) {
        return ENTRY_REJECT_REASONS.BOX_NOT_COMPACT_OR_NO_BREAKOUT;
      }
      return volume >
        Math.max(downBarMaxVol10, ENTRY_MINI_BOX_VOL_MULT * prevAvgVol20)
        ? null
        : ENTRY_REJECT_REASONS.INSUFFICIENT_VOLUME;
    }

    case ENTRY_RULE_KINDS.ABSORPTION_IGNITION: {
      const prevMinLow20 = series.prevMinLow20[index];
      if (!isFiniteNumber(prevMinLow20)) {
        return ENTRY_REJECT_REASONS.INVALID_PREREQUISITE_FEATURES;
      }
      if (low < prevMinLow20 || close <= ma10 * ENTRY_ABSORPTION_MA10_BUFFER) {
        return ENTRY_REJECT_REASONS.BELOW_20D_LOW_OR_MA10_BUFFER;
      }
      if (index < ENTRY_ABSORPTION_MIN_INDEX) {
        return ENTRY_REJECT_REASONS.NO_ENGULFING_OVER_PRIOR_3_BARS;
      }
      let hasBearishBar = false;
      let maxBearOpen = -Infinity;
      let minBearClose = Infinity;
      for (let k = index - ENTRY_ABSORPTION_MIN_INDEX; k <= index - 1; k += 1) {
        const kOpen = series.open[k];
        const kClose = series.close[k];
        if (isFiniteNumber(kOpen) && isFiniteNumber(kClose) && kClose < kOpen) {
          hasBearishBar = true;
          if (kOpen > maxBearOpen) maxBearOpen = kOpen;
          if (kClose < minBearClose) minBearClose = kClose;
        }
      }
      if (
        !hasBearishBar ||
        close < maxBearOpen ||
        open > minBearClose + ENTRY_ABSORPTION_ENGULF_OPEN_ATR * atr
      ) {
        return ENTRY_REJECT_REASONS.NO_ENGULFING_OVER_PRIOR_3_BARS;
      }
      return volume >
        Math.max(downBarMaxVol10, ENTRY_ABSORPTION_VOL_MULT * prevAvgVol20)
        ? null
        : ENTRY_REJECT_REASONS.INSUFFICIENT_VOLUME;
    }
  }
}

/**
 * 无状态评估单标的在日线索引 `index` 处是否满足候选启动规则。
 * 严格无前瞻（仅使用 index 当日收盘及严格前序移位特征）。
 */
export function evaluateEntryAtBar(
  series: DailySecuritySeries,
  index: number,
  config: EntryRuleConfig,
): EntryEvaluationResult {
  if (index < 0 || index >= series.length) {
    return reject(ENTRY_REJECT_REASONS.INVALID_PREREQUISITE_FEATURES);
  }
  if (!series.tradableMask[index]) {
    return reject(ENTRY_REJECT_REASONS.NOT_TRADABLE);
  }
  if (series.isSuspended[index]) {
    return reject(ENTRY_REJECT_REASONS.SUSPENDED);
  }

  const open = series.open[index];
  const high = series.high[index];
  const low = series.low[index];
  const close = series.close[index];
  const volume = series.volume[index];
  const atr = series.atr20[index];
  const prevClose = series.prevClose[index];
  const prevHigh = series.prevHigh[index];
  const clvVal = series.clv[index];
  const downBarMaxVol10 = series.downBarMaxVol10[index];
  const prevAvgVol20 = series.prevAvgVol20[index];

  const isEma = config.maKind === ENTRY_MA_KINDS.EMA;
  const ma10 = isEma ? series.ema10[index] : series.sma10[index];
  const prevMa10 = isEma ? series.prevEma10[index] : series.prevSma10[index];
  const ma20 = isEma ? series.ema20[index] : series.sma20[index];

  if (
    !isFinitePositive(open) ||
    !isFiniteNumber(high) ||
    !isFiniteNumber(low) ||
    !isFinitePositive(close) ||
    !isFiniteNumber(volume) ||
    volume < 0 ||
    !isFinitePositive(atr) ||
    !isFinitePositive(prevClose) ||
    !isFiniteNumber(clvVal) ||
    !isFiniteNumber(ma10) ||
    !isFiniteNumber(prevMa10) ||
    !isFiniteNumber(ma20) ||
    !isFiniteNumber(downBarMaxVol10) ||
    !isFinitePositive(prevAvgVol20)
  ) {
    return reject(ENTRY_REJECT_REASONS.INVALID_PREREQUISITE_FEATURES);
  }

  if (close <= open) {
    return reject(ENTRY_REJECT_REASONS.BEARISH_OR_DOJI_BAR);
  }
  if (high <= low) {
    return reject(ENTRY_REJECT_REASONS.ZERO_RANGE_FLAT_BAR);
  }

  const range = high - low;
  const lowerShadow = Math.min(open, close) - low;
  if (lowerShadow / range > ENTRY_MAX_LOWER_SHADOW_RATIO) {
    return reject(ENTRY_REJECT_REASONS.DEEP_V_LOWER_SHADOW);
  }

  const body = close - open;
  const totalGain = close - prevClose;
  const gap = open - prevClose;

  const gapCheck = classifyPolicyGap(gap, body, totalGain, atr, clvVal, config);
  if (!gapCheck.ok) {
    return reject(gapCheck.rejectReason);
  }

  const ruleRejectReason = evaluateRuleSpecificGate(series, index, config, {
    open,
    low,
    close,
    volume,
    atr,
    ma10,
    prevMa10,
    ma20,
    prevHigh,
    downBarMaxVol10,
    prevAvgVol20,
  });
  if (ruleRejectReason !== null) {
    return reject(ruleRejectReason);
  }

  const signalAnchorPriceLi = yuanToLi(close);
  const entryOpenLi = yuanToLi(open);
  const entryLowLi = yuanToLi(low);
  const bodyMidLi =
    (entryOpenLi + signalAnchorPriceLi) / SECTOR_IGNITION_HALF_DIVISOR_BIGINT;
  const atr0Li = yuanToLi(atr);

  const initialDefensePriceLi = buildInitialDefensePriceLi({
    ignitionType: gapCheck.ignitionType,
    s1SlInitMode: config.s1SlInitMode,
    signalAnchorPriceLi,
    entryOpenLi,
    entryLowLi,
    bodyMidLi,
    atr0Li,
  });

  const priorityScore = computePriorityScore({
    body,
    totalGain,
    atr,
    volume,
    downBarMaxVol10,
    clv: clvVal,
  });

  const custom: SectorIgnitionAnchorCustom = {
    schema: SECTOR_IGNITION_SCHEMA_VERSION,
    entryOpenLi: entryOpenLi.toString(),
    bodyMidLi: bodyMidLi.toString(),
    ignitionType: gapCheck.ignitionType,
  };

  const anchor: SectorIgnitionEntryAnchor = {
    securityCode: series.securityCode,
    signalDate: series.tradingDays[index],
    signalTimestampMs: series.timestampMs[index],
    ruleKind: config.ruleKind,
    variantId: config.variantId,
    signalAnchorPriceLi: signalAnchorPriceLi.toString(),
    initialDefensePriceLi: initialDefensePriceLi.toString(),
    atr0Li: atr0Li.toString(),
    entryLowLi: entryLowLi.toString(),
    priorityScore,
    custom,
  };

  return {
    matched: true,
    ignitionType: gapCheck.ignitionType,
    priorityScore,
    anchor,
  };
}
