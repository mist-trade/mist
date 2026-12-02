import { MARKET_SOURCES, PERIOD_MINUTES } from '@app/constants';
import {
  FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE,
  isOneWordLimitUp,
  type StrategyBar,
} from '@app/market-data';
import { evaluateEntryAtBar } from './entry-rules';
import { partitionTrackGroups } from './panel-series-builder';
import {
  IGNITION_TYPES,
  PHASE2_DIAGNOSTIC_CODES,
  PHASE2_FORWARD_HORIZONS,
  PHASE2_MIN_COVERED_SECURITIES,
  PHASE2_MIN_EXECUTABLE_EVENTS,
  PHASE2_MIN_MFE_MAE_RATIO_5D,
  PHASE2_PRIMARY_HORIZON,
  PHASE2_SIGNAL_GAP_BARS,
  PHASE2_STUDY_GRID,
  PHASE2_TAIL_ATR_MULTIPLIER,
  PHASE2_TAIL_HORIZON,
  SECTOR_IGNITION_DEFAULT_IN_SAMPLE_END,
  SECTOR_IGNITION_DEFAULT_IN_SAMPLE_START,
  SECTOR_IGNITION_HALF_DIVISOR,
  SECTOR_IGNITION_MIN_DENOM_EPSILON,
} from './sector-ignition.constants';
import type {
  DailySecuritySeries,
  EntryRuleConfig,
  ForwardHorizonDays,
  ForwardHorizonStats,
  Phase2BucketStats,
  Phase2EntryStudyResult,
  Phase2StudyOptions,
  Phase2VariantReport,
  Phase2WinnerSelection,
} from './sector-ignition.types';

const CALENDAR_YEAR_PREFIX_LEN = 4;
const BAR_TYPE_COMPLETE = 'complete' as const;

interface HorizonSample {
  readonly forwardReturn: number;
  readonly mfe: number;
  readonly mae: number;
}

interface BucketAccumulator {
  executableEventCount: number;
  readonly horizon5Samples: HorizonSample[];
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function computeMedian(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / SECTOR_IGNITION_HALF_DIVISOR);
  if (sorted.length % SECTOR_IGNITION_HALF_DIVISOR === 1) {
    return sorted[mid];
  }
  return (sorted[mid - 1] + sorted[mid]) / SECTOR_IGNITION_HALF_DIVISOR;
}

function computeHorizonStats(
  horizonDays: ForwardHorizonDays,
  samples: readonly HorizonSample[],
): ForwardHorizonStats {
  const sampleCount = samples.length;
  if (sampleCount === 0) {
    return {
      horizonDays,
      sampleCount: 0,
      meanReturn: 0,
      medianReturn: 0,
      winRate: 0,
      meanMfe: 0,
      meanMae: 0,
      mfeMaeRatio: 0,
    };
  }

  let sumReturn = 0;
  let winCount = 0;
  let sumMfe = 0;
  let sumMae = 0;
  const returns = new Array<number>(sampleCount);

  for (let i = 0; i < sampleCount; i += 1) {
    const sample = samples[i];
    returns[i] = sample.forwardReturn;
    sumReturn += sample.forwardReturn;
    if (sample.forwardReturn > 0) winCount += 1;
    sumMfe += sample.mfe;
    sumMae += sample.mae;
  }

  const meanReturn = sumReturn / sampleCount;
  const meanMfe = sumMfe / sampleCount;
  const meanMae = sumMae / sampleCount;
  const mfeMaeRatio =
    meanMfe / Math.max(Math.abs(meanMae), SECTOR_IGNITION_MIN_DENOM_EPSILON);

  return {
    horizonDays,
    sampleCount,
    meanReturn,
    medianReturn: computeMedian(returns),
    winRate: winCount / sampleCount,
    meanMfe,
    meanMae,
    mfeMaeRatio,
  };
}

function buildBucketStats(
  buckets: ReadonlyMap<string, BucketAccumulator>,
): Phase2BucketStats[] {
  const keys = Array.from(buckets.keys()).sort(compareAscii);
  return keys.map((key) => {
    const acc = buckets.get(key)!;
    const stats5d = computeHorizonStats(
      PHASE2_PRIMARY_HORIZON,
      acc.horizon5Samples,
    );
    return {
      key,
      executableEventCount: acc.executableEventCount,
      meanReturn5d: stats5d.meanReturn,
      winRate5d: stats5d.winRate,
      mfeMaeRatio5d: stats5d.mfeMaeRatio,
    };
  });
}

function makeNextDayStrategyBar(
  series: DailySecuritySeries,
  nextIndex: number,
): StrategyBar {
  return {
    securityId: 0,
    securityCode: series.securityCode,
    source: MARKET_SOURCES.VENDOR_A,
    period: PERIOD_MINUTES['1d'],
    timestamp: new Date(series.timestampMs[nextIndex]),
    open: series.open[nextIndex],
    high: series.high[nextIndex],
    low: series.low[nextIndex],
    close: series.close[nextIndex],
    volume: String(series.volume[nextIndex]),
    amount: String(series.amount[nextIndex]),
    type: BAR_TYPE_COMPLETE,
    isSuspended: series.isSuspended[nextIndex],
  };
}

function evaluateVariantOnInSampleSeries(
  inSampleSeries: readonly DailySecuritySeries[],
  variantIndex: number,
  config: EntryRuleConfig,
  inSampleStartDate: string,
  inSampleEndDate: string,
  signalGapBars: number,
): Phase2VariantReport {
  let rawTriggerCount = 0;
  let spacedTriggerCount = 0;
  let rejectedLimitUpCount = 0;
  let rejectedNonTradableNextBarCount = 0;
  let executableEventCount = 0;
  let offensiveGapCount = 0;
  let normalIgnitionCount = 0;
  let sumOvernightGapPct = 0;
  let tailHitCount = 0;
  let tailEligibleCount = 0;

  const coveredSecurities = new Set<string>();
  const horizonSamples: Record<ForwardHorizonDays, HorizonSample[]> = {
    3: [],
    5: [],
    10: [],
  };
  const yearBuckets = new Map<string, BucketAccumulator>();
  const themeBuckets = new Map<string, BucketAccumulator>();

  for (const series of inSampleSeries) {
    let lastAcceptedIndex = -signalGapBars;

    for (let i = 0; i < series.length; i += 1) {
      const signalDay = series.tradingDays[i];
      if (signalDay < inSampleStartDate || signalDay > inSampleEndDate) {
        continue;
      }

      const evalResult = evaluateEntryAtBar(series, i, config);
      if (!evalResult.matched) {
        continue;
      }

      rawTriggerCount += 1;
      if (i - lastAcceptedIndex < signalGapBars) {
        continue;
      }
      spacedTriggerCount += 1;

      const entryIndex = i + 1;
      if (
        entryIndex >= series.length ||
        series.tradingDays[entryIndex] > inSampleEndDate
      ) {
        rejectedNonTradableNextBarCount += 1;
        continue;
      }

      const entryOpen = series.open[entryIndex];
      const signalClose = series.close[i];
      if (
        series.isSuspended[entryIndex] ||
        !Number.isFinite(entryOpen) ||
        entryOpen <= 0 ||
        !Number.isFinite(signalClose) ||
        signalClose <= 0
      ) {
        rejectedNonTradableNextBarCount += 1;
        continue;
      }

      const nextBar = makeNextDayStrategyBar(series, entryIndex);
      if (
        isOneWordLimitUp(nextBar, signalClose, series.meta.cname, {
          toleranceRatio: FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE,
        })
      ) {
        rejectedLimitUpCount += 1;
        continue;
      }

      lastAcceptedIndex = i;
      executableEventCount += 1;
      coveredSecurities.add(series.securityCode);
      if (evalResult.ignitionType === IGNITION_TYPES.OFFENSIVE_GAP) {
        offensiveGapCount += 1;
      } else {
        normalIgnitionCount += 1;
      }

      sumOvernightGapPct += (entryOpen - signalClose) / signalClose;

      const yearKey = signalDay.slice(0, CALENDAR_YEAR_PREFIX_LEN);
      let yearAcc = yearBuckets.get(yearKey);
      if (!yearAcc) {
        yearAcc = { executableEventCount: 0, horizon5Samples: [] };
        yearBuckets.set(yearKey, yearAcc);
      }
      yearAcc.executableEventCount += 1;

      const themeKey = series.meta.themeGroup;
      let themeAcc = themeBuckets.get(themeKey);
      if (!themeAcc) {
        themeAcc = { executableEventCount: 0, horizon5Samples: [] };
        themeBuckets.set(themeKey, themeAcc);
      }
      themeAcc.executableEventCount += 1;

      for (const horizon of PHASE2_FORWARD_HORIZONS) {
        const endIndex = i + horizon;
        if (
          endIndex >= series.length ||
          series.tradingDays[endIndex] > inSampleEndDate
        ) {
          continue;
        }
        let maxHigh = -Infinity;
        let minLow = Infinity;
        for (let k = entryIndex; k <= endIndex; k += 1) {
          if (series.high[k] > maxHigh) maxHigh = series.high[k];
          if (series.low[k] < minLow) minLow = series.low[k];
        }
        const forwardReturn = (series.close[endIndex] - entryOpen) / entryOpen;
        const mfe = (maxHigh - entryOpen) / entryOpen;
        const mae = (minLow - entryOpen) / entryOpen;
        const sample: HorizonSample = { forwardReturn, mfe, mae };
        horizonSamples[horizon].push(sample);

        if (horizon === PHASE2_PRIMARY_HORIZON) {
          yearAcc.horizon5Samples.push(sample);
          themeAcc.horizon5Samples.push(sample);
        }
        if (horizon === PHASE2_TAIL_HORIZON) {
          tailEligibleCount += 1;
          const atrVal = series.atr20[i] ?? 0;
          if (
            atrVal > 0 &&
            mfe >= (PHASE2_TAIL_ATR_MULTIPLIER * atrVal) / entryOpen
          ) {
            tailHitCount += 1;
          }
        }
      }
    }
  }

  const horizons: Record<ForwardHorizonDays, ForwardHorizonStats> = {
    3: computeHorizonStats(PHASE2_FORWARD_HORIZONS[0], horizonSamples[3]),
    5: computeHorizonStats(PHASE2_FORWARD_HORIZONS[1], horizonSamples[5]),
    10: computeHorizonStats(PHASE2_FORWARD_HORIZONS[2], horizonSamples[10]),
  };

  const coveredSecurityCount = coveredSecurities.size;
  const stats5d = horizons[PHASE2_PRIMARY_HORIZON];
  const selectionScore = stats5d.meanReturn * stats5d.mfeMaeRatio;
  const eligibleForGate =
    executableEventCount >= PHASE2_MIN_EXECUTABLE_EVENTS &&
    coveredSecurityCount >= PHASE2_MIN_COVERED_SECURITIES &&
    stats5d.meanReturn > 0 &&
    stats5d.mfeMaeRatio >= PHASE2_MIN_MFE_MAE_RATIO_5D;

  return {
    variantIndex,
    config,
    rawTriggerCount,
    spacedTriggerCount,
    rejectedLimitUpCount,
    rejectedNonTradableNextBarCount,
    executableEventCount,
    coveredSecurityCount,
    offensiveGapCount,
    normalIgnitionCount,
    meanOvernightGapPct:
      executableEventCount > 0 ? sumOvernightGapPct / executableEventCount : 0,
    tailHitRate2Atr:
      tailEligibleCount > 0 ? tailHitCount / tailEligibleCount : 0,
    horizons,
    byYear: buildBucketStats(yearBuckets),
    byThemeGroup: buildBucketStats(themeBuckets),
    selectionScore,
    eligibleForGate,
  };
}

function compareWinnerReports(
  a: Phase2VariantReport,
  b: Phase2VariantReport,
): number {
  if (b.selectionScore !== a.selectionScore) {
    return b.selectionScore - a.selectionScore;
  }
  const bWin = b.horizons[PHASE2_PRIMARY_HORIZON].winRate;
  const aWin = a.horizons[PHASE2_PRIMARY_HORIZON].winRate;
  if (bWin !== aWin) {
    return bWin - aWin;
  }
  return a.variantIndex - b.variantIndex;
}

/**
 * 从 Phase 2 候选入场变体报告中确定性选出唯一优胜变体。
 * 达标门槛：executableEventCount >= 300、coveredSecurityCount >= 30、meanReturn5d > 0、mfeMaeRatio5d >= 1.20。
 * 排序规则：selectionScore 降序 -> winRate5d 降序 -> variantIndex 升序。
 */
export function selectWinningEntryVariant(
  reports: readonly Phase2VariantReport[],
  options?: Pick<Phase2StudyOptions, 'allowFallbackWhenBelowThreshold'>,
): Phase2WinnerSelection {
  if (reports.length === 0) {
    throw new Error('selectWinningEntryVariant requires at least one report');
  }

  const eligible = reports.filter((r) => r.eligibleForGate);
  if (eligible.length > 0) {
    const sorted = [...eligible].sort(compareWinnerReports);
    return {
      winner: sorted[0],
      passedPhase2Gate: true,
      diagnosticCode: PHASE2_DIAGNOSTIC_CODES.PASSED,
      eligibleCount: eligible.length,
    };
  }

  if (options?.allowFallbackWhenBelowThreshold === false) {
    throw new Error(
      `${PHASE2_DIAGNOSTIC_CODES.NO_ELIGIBLE_ENTRY_VARIANT}: 0 of ${reports.length} variants met Phase 2 entry gate`,
    );
  }

  const fallbackSorted = [...reports].sort(compareWinnerReports);
  return {
    winner: fallbackSorted[0],
    passedPhase2Gate: false,
    diagnosticCode: PHASE2_DIAGNOSTIC_CODES.NO_ELIGIBLE_ENTRY_VARIANT,
    eligibleCount: 0,
  };
}

/**
 * Phase 2 入场前瞻 MFE/MAE 横向对比引擎。
 * 严格隔离：仅在 80% 非留出样本内赛道（trackIndex % 5 !== 0）的样本内日期区间执行。
 */
export function runPhase2EntryStudy(
  seriesList: readonly DailySecuritySeries[],
  options?: Phase2StudyOptions,
): Phase2EntryStudyResult {
  const inSampleStartDate =
    options?.inSampleStartDate ?? SECTOR_IGNITION_DEFAULT_IN_SAMPLE_START;
  const inSampleEndDate =
    options?.inSampleEndDate ?? SECTOR_IGNITION_DEFAULT_IN_SAMPLE_END;
  const signalGapBars = options?.signalGapBars ?? PHASE2_SIGNAL_GAP_BARS;
  const variants = options?.variants ?? PHASE2_STUDY_GRID;

  const partitioned = partitionTrackGroups(seriesList);
  const variantReports = variants.map((config, variantIndex) =>
    evaluateVariantOnInSampleSeries(
      partitioned.inSampleSeries,
      variantIndex,
      config,
      inSampleStartDate,
      inSampleEndDate,
      signalGapBars,
    ),
  );

  const selection = selectWinningEntryVariant(variantReports, {
    allowFallbackWhenBelowThreshold: options?.allowFallbackWhenBelowThreshold,
  });

  return {
    inSampleStartDate,
    inSampleEndDate,
    totalSecurityCount: seriesList.length,
    inSampleSecurityCount: partitioned.inSampleSeries.length,
    holdoutSecurityCount: partitioned.holdoutSeries.length,
    inSampleTrackCount: partitioned.inSampleTrackGroups.length,
    holdoutTrackCount: partitioned.holdoutTrackGroups.length,
    variantReports,
    selection,
  };
}
