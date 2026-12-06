import {
  computeBatchDualPortfolioRiskMetrics,
  computeOverfittingRatio,
  type BatchDualPortfolioRiskResult,
} from '@app/indicators';
import type { FeeConfigLi } from '../../trading-shared/fees';
import { liToYuan, type Li } from '../../trading-shared/money';
import { partitionTrackGroups } from './panel-series-builder';
import {
  GATE_G1_MIN_IS_CLOSED_TRADES,
  GATE_G1_MIN_OOS_CLOSED_TRADES,
  GATE_G1_MIN_SECURITIES_WITH_15_TRADES,
  GATE_G1_MIN_TRADES_PER_SECURITY,
  GATE_G2_MIN_IS_PROFIT_FACTOR,
  GATE_G2_MIN_OOS_PROFIT_FACTOR,
  GATE_G3_MIN_IS_CALMAR,
  GATE_G3_MIN_IS_SORTINO,
  GATE_G3_MIN_OOS_CALMAR,
  GATE_G3_MIN_OOS_SORTINO,
  GATE_G3_MIN_OVERFITTING_RATIO,
  GATE_G4_MIN_POSITIVE_IS_YEARS,
  GATE_G4_MIN_THEME_IS_TRADES,
  GATE_G4_MIN_THEME_PASS_RATIO,
  GATE_G4_MIN_THEME_PROFIT_FACTOR,
  PHASE3_EXIT_ABLATION_GRID,
  PHASE3_MIN_CLOSED_TRADES,
  PHASE3_MIN_PROFIT_FACTOR,
  SECTOR_IGNITION_DEFAULT_END,
  SECTOR_IGNITION_DEFAULT_IN_SAMPLE_END,
  SECTOR_IGNITION_DEFAULT_IN_SAMPLE_START,
  SECTOR_IGNITION_DEFAULT_OOS_START,
  SECTOR_IGNITION_DEFAULT_SLIPPAGE_RATIO,
  SECTOR_IGNITION_EXECUTION_MODE,
  SECTOR_IGNITION_SEED_CASH_LI,
  SECTOR_IGNITION_SEED_CASH_YUAN,
  V1_DAILY_DEGRADATIONS,
  type Phase3AblationMatrixEntry,
} from './sector-ignition.constants';
import type {
  BacktestPerformanceMetrics,
  BacktestRunResult,
  BacktestTradeRecord,
  DailySecuritySeries,
  EntryRuleConfig,
  ExitConfig,
  GateCheckResult,
  GoNoGoGateResult,
  MarketRegimeByDate,
  Phase3AblationAndValidationResult,
  Phase3VariantResult,
  PrecomputedSecurityContext,
  S3NetAlphaAttribution,
} from './sector-ignition.types';
import {
  assembleBacktestPerformanceMetrics,
  buildBacktestPerformanceMetrics,
  buildPrecomputedSecurityContext,
  computeSimpleProfitFactorFromTrades,
  runSingleAssetBacktest,
} from './single-asset-backtester';

export const PORTFOLIO_REFERENCE_SLOTS = 10;

export const PORTFOLIO_ANNUAL_RISK_FREE_RATE = 0;
const PHASE3_POSITIVE_PROFIT_FACTOR_FLOOR = 1.0;
const VARIANT_ID_V00_BASELINE = 'V00_BASELINE';
const VARIANT_ID_V10_S3_OFF = 'V10_S3_OFF';
const GATE_CODE_G1 = 'G1' as const;
const GATE_CODE_G2 = 'G2' as const;
const GATE_CODE_G3 = 'G3' as const;
const GATE_CODE_G4 = 'G4' as const;
const VERDICT_GO = 'GO' as const;
const VERDICT_NO_GO = 'NO_GO' as const;
const YEAR_PREFIX_LEN = 4;
const RATIO_PRECISION = 4;

export interface Phase3AblationOptions {
  readonly inSampleStartDate?: string;
  readonly inSampleEndDate?: string;
  readonly oosStartDate?: string;
  readonly endDate?: string;
  readonly slippageRatio?: number;
  readonly seedCashLi?: Li;
  readonly feeConfig?: FeeConfigLi;
  readonly ablationGrid?: readonly Phase3AblationMatrixEntry[];
  readonly allowFallbackWhenBelowThreshold?: boolean;
}

export interface AggregatedBacktestPortfolio {
  readonly aggregateMetrics: BacktestPerformanceMetrics;
  readonly coveredSecurityCount: number;
  readonly securitiesWithMin15Trades: number;
  readonly tradingDays: readonly string[];
  readonly compoundDailyReturns: readonly number[];
  readonly simpleDailyReturns: readonly number[];
}

export interface GoNoGoEvaluationInput {
  readonly inSampleStartDate: string;
  readonly inSampleEndDate: string;
  readonly inSampleRuns: readonly BacktestRunResult[];
  readonly inSampleAggregate: BacktestPerformanceMetrics;
  readonly inSampleSimpleDailyReturns: readonly number[];
  readonly inSampleTradingDays: readonly string[];
  readonly temporalOosAggregate: BacktestPerformanceMetrics;
  readonly holdoutOosAggregate: BacktestPerformanceMetrics;
  readonly ablationVariants: readonly Phase3VariantResult[];
}

function compareAscii(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function comparePhase3Variants(
  a: Phase3VariantResult,
  b: Phase3VariantResult,
): number {
  if (
    b.aggregateMetrics.compoundSortino !== a.aggregateMetrics.compoundSortino
  ) {
    return (
      b.aggregateMetrics.compoundSortino - a.aggregateMetrics.compoundSortino
    );
  }
  if (b.aggregateMetrics.compoundCalmar !== a.aggregateMetrics.compoundCalmar) {
    return (
      b.aggregateMetrics.compoundCalmar - a.aggregateMetrics.compoundCalmar
    );
  }
  if (
    b.aggregateMetrics.simpleProfitFactor !==
    a.aggregateMetrics.simpleProfitFactor
  ) {
    return (
      b.aggregateMetrics.simpleProfitFactor -
      a.aggregateMetrics.simpleProfitFactor
    );
  }
  return a.variantIndex - b.variantIndex;
}

function finalizeAggregatedPortfolio(params: {
  readonly portfolioSeedCashYuan: number;
  readonly tradingDays: readonly string[];
  readonly dailyCompoundPnl: ArrayLike<number>;
  readonly dailySimplePnl: ArrayLike<number>;
  readonly trades: readonly BacktestTradeRecord[];
  readonly coveredSecurityCount: number;
  readonly securitiesWithMin15Trades: number;
  readonly limitUpRejectedCount: number;
  readonly limitDownDelayedCount: number;
}): AggregatedBacktestPortfolio {
  const {
    portfolioSeedCashYuan,
    tradingDays,
    dailyCompoundPnl,
    dailySimplePnl,
    trades,
    coveredSecurityCount,
    securitiesWithMin15Trades,
    limitUpRejectedCount,
    limitDownDelayedCount,
  } = params;

  const dayCount = tradingDays.length;
  const compoundDailyReturns = new Array<number>(dayCount);
  const simpleDailyReturns = new Array<number>(dayCount);
  const compoundNavSeries = new Array<number>(dayCount);
  const simpleNavSeries = new Array<number>(dayCount);

  let currentCompoundNav = portfolioSeedCashYuan;
  let currentSimpleNav = portfolioSeedCashYuan;

  for (let t = 0; t < dayCount; t += 1) {
    const compPnl = dailyCompoundPnl[t] ?? 0;
    const simpPnl = dailySimplePnl[t] ?? 0;
    const compRet = currentCompoundNav > 0 ? compPnl / currentCompoundNav : 0;
    const simpRet =
      portfolioSeedCashYuan > 0 ? simpPnl / portfolioSeedCashYuan : 0;

    compoundDailyReturns[t] = compRet;
    simpleDailyReturns[t] = simpRet;

    currentCompoundNav += compPnl;
    currentSimpleNav += simpPnl;
    compoundNavSeries[t] = currentCompoundNav;
    simpleNavSeries[t] = currentSimpleNav;
  }

  const aggregateMetrics = buildBacktestPerformanceMetrics({
    seedCashYuan: portfolioSeedCashYuan,
    compoundNavSeries,
    simpleNavSeries,
    compoundDailyReturns,
    simpleDailyReturns,
    trades,
    limitUpRejectedCount,
    limitDownDelayedCount,
    annualRiskFreeRate: PORTFOLIO_ANNUAL_RISK_FREE_RATE,
  });

  return {
    aggregateMetrics,
    coveredSecurityCount,
    securitiesWithMin15Trades,
    tradingDays,
    compoundDailyReturns,
    simpleDailyReturns,
  };
}

function accumulateRunDailyPnl(params: {
  readonly run: BacktestRunResult;
  readonly seedCashYuan: number;
  readonly dayToIndex: ReadonlyMap<string, number>;
  readonly dailyCompoundPnl: Float64Array;
  readonly dailySimplePnl: Float64Array;
}): void {
  const { run, seedCashYuan, dayToIndex, dailyCompoundPnl, dailySimplePnl } =
    params;
  let secCompoundNav = seedCashYuan;
  const len = run.tradingDays.length;
  for (let i = 0; i < len; i += 1) {
    const compRet = run.compoundDailyReturns[i] ?? 0;
    const simpRet = run.simpleDailyReturns[i] ?? 0;
    if (compRet === 0 && simpRet === 0) {
      continue;
    }
    const dayIdx = dayToIndex.get(run.tradingDays[i]);
    if (dayIdx === undefined) {
      continue;
    }
    const compPnl = secCompoundNav * compRet;
    secCompoundNav += compPnl;
    dailyCompoundPnl[dayIdx] += compPnl;
    dailySimplePnl[dayIdx] += seedCashYuan * simpRet;
  }
}

/**
 * 基于固定参考槽位资金池（PORTFOLIO_REFERENCE_SLOTS × 单标的初始本金）
 * 汇总多标的每日绝对盈亏，合成日度组合净值与零无风险利率口径绩效指标。
 */
export function aggregateBacktestRuns(
  runs: readonly BacktestRunResult[],
  seedCashYuan: number = SECTOR_IGNITION_SEED_CASH_YUAN,
): AggregatedBacktestPortfolio {
  const portfolioSeedCashYuan = PORTFOLIO_REFERENCE_SLOTS * seedCashYuan;
  if (runs.length === 0) {
    return finalizeAggregatedPortfolio({
      portfolioSeedCashYuan,
      tradingDays: [],
      dailyCompoundPnl: [],
      dailySimplePnl: [],
      trades: [],
      coveredSecurityCount: 0,
      securitiesWithMin15Trades: 0,
      limitUpRejectedCount: 0,
      limitDownDelayedCount: 0,
    });
  }

  const daySet = new Set<string>();
  for (const run of runs) {
    for (const day of run.tradingDays) {
      daySet.add(day);
    }
  }

  const tradingDays = Array.from(daySet).sort(compareAscii);
  const dayToIndex = new Map<string, number>();
  for (let t = 0; t < tradingDays.length; t += 1) {
    dayToIndex.set(tradingDays[t], t);
  }

  const dailyCompoundPnl = new Float64Array(tradingDays.length);
  const dailySimplePnl = new Float64Array(tradingDays.length);
  const allTrades: BacktestTradeRecord[] = [];
  let coveredSecurityCount = 0;
  let securitiesWithMin15Trades = 0;
  let limitUpRejectedCount = 0;
  let limitDownDelayedCount = 0;

  for (const run of runs) {
    accumulateRunDailyPnl({
      run,
      seedCashYuan,
      dayToIndex,
      dailyCompoundPnl,
      dailySimplePnl,
    });
    if (run.trades.length > 0) {
      coveredSecurityCount += 1;
    }
    if (run.metrics.closedTrades >= GATE_G1_MIN_TRADES_PER_SECURITY) {
      securitiesWithMin15Trades += 1;
    }
    limitUpRejectedCount += run.metrics.limitUpRejectedCount;
    limitDownDelayedCount += run.metrics.limitDownDelayedCount;
    for (const trade of run.trades) {
      allTrades.push(trade);
    }
  }

  return finalizeAggregatedPortfolio({
    portfolioSeedCashYuan,
    tradingDays,
    dailyCompoundPnl,
    dailySimplePnl,
    trades: allTrades,
    coveredSecurityCount,
    securitiesWithMin15Trades,
    limitUpRejectedCount,
    limitDownDelayedCount,
  });
}

function buildS3Attribution(
  ablationVariants: readonly Phase3VariantResult[],
): S3NetAlphaAttribution {
  const baseline = ablationVariants.find(
    (v) => v.config.variantId === VARIANT_ID_V00_BASELINE,
  );
  const s3Off = ablationVariants.find(
    (v) => v.config.variantId === VARIANT_ID_V10_S3_OFF,
  );

  const baselineSortino = baseline?.aggregateMetrics.compoundSortino ?? 0;
  const s3OffSortino = s3Off?.aggregateMetrics.compoundSortino ?? 0;
  const baselineSimpleProfitFactor =
    baseline?.aggregateMetrics.simpleProfitFactor ?? 0;
  const s3OffSimpleProfitFactor =
    s3Off?.aggregateMetrics.simpleProfitFactor ?? 0;
  const baselineMaxDrawdown =
    baseline?.aggregateMetrics.compoundMaxDrawdown ?? 0;
  const s3OffMaxDrawdown = s3Off?.aggregateMetrics.compoundMaxDrawdown ?? 0;

  return {
    baselineSortino,
    s3OffSortino,
    deltaSortino: baselineSortino - s3OffSortino,
    baselineSimpleProfitFactor,
    s3OffSimpleProfitFactor,
    deltaProfitFactor: baselineSimpleProfitFactor - s3OffSimpleProfitFactor,
    baselineMaxDrawdown,
    s3OffMaxDrawdown,
    deltaMaxDrawdown: baselineMaxDrawdown - s3OffMaxDrawdown,
  };
}

/**
 * 确定性 G1–G4 Go/No-Go 门禁评估及 G5 S3 净 Alpha 归因。
 */
export function evaluateGoNoGoGate(
  input: GoNoGoEvaluationInput,
): GoNoGoGateResult {
  const {
    inSampleStartDate,
    inSampleEndDate,
    inSampleRuns,
    inSampleAggregate,
    inSampleSimpleDailyReturns,
    inSampleTradingDays,
    temporalOosAggregate,
    holdoutOosAggregate,
    ablationVariants,
  } = input;

  const isSecuritiesWithMin15Trades = inSampleRuns.filter(
    (r) => r.metrics.closedTrades >= GATE_G1_MIN_TRADES_PER_SECURITY,
  ).length;

  const g1Passed =
    isSecuritiesWithMin15Trades >= GATE_G1_MIN_SECURITIES_WITH_15_TRADES &&
    inSampleAggregate.closedTrades >= GATE_G1_MIN_IS_CLOSED_TRADES &&
    temporalOosAggregate.closedTrades >= GATE_G1_MIN_OOS_CLOSED_TRADES;

  const g1Gate: GateCheckResult = {
    code: GATE_CODE_G1,
    passed: g1Passed,
    detail: `isSec>=15=${isSecuritiesWithMin15Trades}/${GATE_G1_MIN_SECURITIES_WITH_15_TRADES}, isTrades=${inSampleAggregate.closedTrades}/${GATE_G1_MIN_IS_CLOSED_TRADES}, oosTrades=${temporalOosAggregate.closedTrades}/${GATE_G1_MIN_OOS_CLOSED_TRADES}`,
  };

  const g2Passed =
    inSampleAggregate.simpleProfitFactor >= GATE_G2_MIN_IS_PROFIT_FACTOR &&
    temporalOosAggregate.simpleProfitFactor >= GATE_G2_MIN_OOS_PROFIT_FACTOR &&
    holdoutOosAggregate.simpleProfitFactor >= GATE_G2_MIN_OOS_PROFIT_FACTOR &&
    inSampleAggregate.simpleMeanTradeReturn > 0 &&
    temporalOosAggregate.simpleMeanTradeReturn > 0 &&
    holdoutOosAggregate.simpleMeanTradeReturn > 0;

  const g2Gate: GateCheckResult = {
    code: GATE_CODE_G2,
    passed: g2Passed,
    detail: `pf(IS/Temporal/Holdout)=${inSampleAggregate.simpleProfitFactor.toFixed(RATIO_PRECISION)}/${temporalOosAggregate.simpleProfitFactor.toFixed(RATIO_PRECISION)}/${holdoutOosAggregate.simpleProfitFactor.toFixed(RATIO_PRECISION)}`,
  };

  const overfittingRatio = computeOverfittingRatio(
    inSampleAggregate.compoundSharpe,
    temporalOosAggregate.compoundSharpe,
  );
  const g3Passed =
    inSampleAggregate.compoundSortino >= GATE_G3_MIN_IS_SORTINO &&
    temporalOosAggregate.compoundSortino >= GATE_G3_MIN_OOS_SORTINO &&
    inSampleAggregate.compoundCalmar >= GATE_G3_MIN_IS_CALMAR &&
    temporalOosAggregate.compoundCalmar >= GATE_G3_MIN_OOS_CALMAR &&
    overfittingRatio >= GATE_G3_MIN_OVERFITTING_RATIO;

  const g3Gate: GateCheckResult = {
    code: GATE_CODE_G3,
    passed: g3Passed,
    detail: `sortino(IS/OOS)=${inSampleAggregate.compoundSortino.toFixed(RATIO_PRECISION)}/${temporalOosAggregate.compoundSortino.toFixed(RATIO_PRECISION)}, calmar(IS/OOS)=${inSampleAggregate.compoundCalmar.toFixed(RATIO_PRECISION)}/${temporalOosAggregate.compoundCalmar.toFixed(RATIO_PRECISION)}, overfit=${overfittingRatio.toFixed(RATIO_PRECISION)}`,
  };

  const startYear = Number(inSampleStartDate.slice(0, YEAR_PREFIX_LEN));
  const endYear = Number(inSampleEndDate.slice(0, YEAR_PREFIX_LEN));
  const totalIsCalendarYears =
    Number.isFinite(startYear) &&
    Number.isFinite(endYear) &&
    endYear >= startYear
      ? endYear - startYear + 1
      : 0;

  const simpleRetByYear = new Map<number, number>();
  for (let i = 0; i < inSampleTradingDays.length; i += 1) {
    const year = Number(inSampleTradingDays[i].slice(0, YEAR_PREFIX_LEN));
    simpleRetByYear.set(
      year,
      (simpleRetByYear.get(year) ?? 0) + (inSampleSimpleDailyReturns[i] ?? 0),
    );
  }

  let positiveIsCalendarYears = 0;
  for (let y = startYear; y <= endYear; y += 1) {
    if ((simpleRetByYear.get(y) ?? 0) > 0) {
      positiveIsCalendarYears += 1;
    }
  }

  const tradesByTheme = new Map<string, BacktestTradeRecord[]>();
  for (const run of inSampleRuns) {
    for (const trade of run.trades) {
      let list = tradesByTheme.get(trade.themeGroup);
      if (!list) {
        list = [];
        tradesByTheme.set(trade.themeGroup, list);
      }
      list.push(trade);
    }
  }

  let activeThemeCount = 0;
  let passingThemeCount = 0;
  for (const themeTrades of tradesByTheme.values()) {
    if (themeTrades.length >= GATE_G4_MIN_THEME_IS_TRADES) {
      activeThemeCount += 1;
      const themePf = computeSimpleProfitFactorFromTrades(themeTrades);
      if (themePf > GATE_G4_MIN_THEME_PROFIT_FACTOR) {
        passingThemeCount += 1;
      }
    }
  }

  const themePassRatio =
    activeThemeCount > 0 ? passingThemeCount / activeThemeCount : 0;
  const g4Passed =
    positiveIsCalendarYears >= GATE_G4_MIN_POSITIVE_IS_YEARS &&
    activeThemeCount > 0 &&
    themePassRatio >= GATE_G4_MIN_THEME_PASS_RATIO;

  const g4Gate: GateCheckResult = {
    code: GATE_CODE_G4,
    passed: g4Passed,
    detail: `positiveYears=${positiveIsCalendarYears}/${totalIsCalendarYears}, themes=${passingThemeCount}/${activeThemeCount}`,
  };

  const gates = [g1Gate, g2Gate, g3Gate, g4Gate] as const;
  const failedGateCodes = gates.filter((g) => !g.passed).map((g) => g.code);
  const verdict = failedGateCodes.length === 0 ? VERDICT_GO : VERDICT_NO_GO;

  return {
    verdict,
    gates,
    failedGateCodes,
    overfittingRatio,
    positiveIsCalendarYears,
    totalIsCalendarYears,
    activeThemeCount,
    passingThemeCount,
    s3Attribution: buildS3Attribution(ablationVariants),
  };
}

function pickBestVariant(
  candidates: readonly Phase3VariantResult[],
): Phase3VariantResult {
  const positivePool = candidates.filter(
    (v) =>
      v.aggregateMetrics.simpleProfitFactor >
        PHASE3_POSITIVE_PROFIT_FACTOR_FLOOR &&
      v.aggregateMetrics.compoundSortino > 0,
  );
  const pool = positivePool.length > 0 ? positivePool : candidates;
  const sorted = [...pool].sort(comparePhase3Variants);
  return sorted[0];
}

function selectWinningExitVariant(
  variants: readonly Phase3VariantResult[],
  allowFallbackWhenBelowThreshold?: boolean,
): {
  readonly winner: Phase3VariantResult;
  readonly isRunsCacheIndex: number;
} {
  if (variants.length === 0) {
    throw new Error('Phase 3 ablation grid must contain at least one config');
  }
  const eligible = variants.filter((v) => v.eligibleForSelection);
  if (eligible.length > 0) {
    const winner = pickBestVariant(eligible);
    return { winner, isRunsCacheIndex: winner.variantIndex };
  }
  if (allowFallbackWhenBelowThreshold === false) {
    throw new Error(
      `NO_ELIGIBLE_EXIT_VARIANT: 0 of ${variants.length} configs met Phase 3 selection gate`,
    );
  }
  const winner = pickBestVariant(variants);
  return {
    winner,
    isRunsCacheIndex: winner.variantIndex,
  };
}

export interface PartitionCalendarIndex {
  readonly tradingDays: readonly string[];
  readonly dayToIndex: ReadonlyMap<string, number>;
}

export interface PartitionExecutionRaw {
  readonly portfolioSeedCashYuan: number;
  readonly tradingDays: readonly string[];
  readonly dailyCompoundPnl: Float64Array;
  readonly dailySimplePnl: Float64Array;
  readonly compoundNavWithSeed: Float64Array;
  readonly simpleNavWithSeed: Float64Array;
  readonly compoundDailyReturns: Float64Array;
  readonly simpleDailyReturns: Float64Array;
  readonly lastCompoundNav: number;
  readonly lastSimpleNav: number;
  readonly trades: readonly BacktestTradeRecord[];
  readonly tradeRuns: BacktestRunResult[];
  readonly coveredSecurityCount: number;
  readonly securitiesWithMin15Trades: number;
  readonly limitUpRejectedCount: number;
  readonly limitDownDelayedCount: number;
}

export function buildPartitionCalendarIndex(
  seriesList: readonly DailySecuritySeries[],
  evalStartDate: string,
  evalEndDate: string,
): PartitionCalendarIndex {
  const daySet = new Set<string>();
  for (const series of seriesList) {
    for (let i = 0; i < series.tradingDays.length; i += 1) {
      const day = series.tradingDays[i];
      if (day >= evalStartDate && day <= evalEndDate) {
        daySet.add(day);
      }
    }
  }
  const tradingDays = Array.from(daySet).sort(compareAscii);
  const dayToIndex = new Map<string, number>();
  for (let t = 0; t < tradingDays.length; t += 1) {
    dayToIndex.set(tradingDays[t], t);
  }
  return { tradingDays, dayToIndex };
}

export function buildPortfolioNavAndReturnSeries(
  portfolioSeedCashYuan: number,
  dayCount: number,
  dailyCompoundPnl: ArrayLike<number>,
  dailySimplePnl: ArrayLike<number>,
): {
  readonly compoundNavWithSeed: Float64Array;
  readonly simpleNavWithSeed: Float64Array;
  readonly compoundDailyReturns: Float64Array;
  readonly simpleDailyReturns: Float64Array;
  readonly lastCompoundNav: number;
  readonly lastSimpleNav: number;
} {
  const compoundDailyReturns = new Float64Array(dayCount);
  const simpleDailyReturns = new Float64Array(dayCount);
  const compoundNavWithSeed = new Float64Array(dayCount > 0 ? dayCount + 1 : 0);
  const simpleNavWithSeed = new Float64Array(dayCount > 0 ? dayCount + 1 : 0);

  let currentCompoundNav = portfolioSeedCashYuan;
  let currentSimpleNav = portfolioSeedCashYuan;
  if (dayCount > 0) {
    compoundNavWithSeed[0] = portfolioSeedCashYuan;
    simpleNavWithSeed[0] = portfolioSeedCashYuan;
  }

  for (let t = 0; t < dayCount; t += 1) {
    const compPnl = dailyCompoundPnl[t] ?? 0;
    const simpPnl = dailySimplePnl[t] ?? 0;
    const compRet = currentCompoundNav > 0 ? compPnl / currentCompoundNav : 0;
    const simpRet =
      portfolioSeedCashYuan > 0 ? simpPnl / portfolioSeedCashYuan : 0;

    compoundDailyReturns[t] = compRet;
    simpleDailyReturns[t] = simpRet;

    currentCompoundNav += compPnl;
    currentSimpleNav += simpPnl;
    compoundNavWithSeed[t + 1] = currentCompoundNav;
    simpleNavWithSeed[t + 1] = currentSimpleNav;
  }

  return {
    compoundNavWithSeed,
    simpleNavWithSeed,
    compoundDailyReturns,
    simpleDailyReturns,
    lastCompoundNav: currentCompoundNav,
    lastSimpleNav: currentSimpleNav,
  };
}

export function executePartitionRaw(params: {
  readonly seriesList: readonly DailySecuritySeries[];
  readonly precomputedContexts: readonly PrecomputedSecurityContext[];
  readonly entryConfig: EntryRuleConfig;
  readonly exitConfig: ExitConfig;
  readonly evalStartDate: string;
  readonly evalEndDate: string;
  readonly slippageRatio: number;
  readonly seedCashLi: Li;
  readonly feeConfig: FeeConfigLi | undefined;
  readonly calendar: PartitionCalendarIndex;
  readonly retainTradeRuns: boolean;
  readonly marketRegimeByDate?: MarketRegimeByDate;
}): PartitionExecutionRaw {
  const {
    seriesList,
    precomputedContexts,
    entryConfig,
    exitConfig,
    evalStartDate,
    evalEndDate,
    slippageRatio,
    seedCashLi,
    feeConfig,
    calendar,
    retainTradeRuns,
    marketRegimeByDate,
  } = params;

  const seedCashYuan = liToYuan(seedCashLi);
  const portfolioSeedCashYuan = PORTFOLIO_REFERENCE_SLOTS * seedCashYuan;
  const dayCount = calendar.tradingDays.length;
  const dailyCompoundPnl = new Float64Array(dayCount);
  const dailySimplePnl = new Float64Array(dayCount);
  const allTrades: BacktestTradeRecord[] = [];
  const tradeRuns: BacktestRunResult[] = [];
  let coveredSecurityCount = 0;
  let securitiesWithMin15Trades = 0;
  let limitUpRejectedCount = 0;
  let limitDownDelayedCount = 0;

  for (let i = 0; i < seriesList.length; i += 1) {
    const series = seriesList[i];
    const precomputed = precomputedContexts[i];
    const run = runSingleAssetBacktest(series, entryConfig, exitConfig, {
      evalStartDate,
      evalEndDate,
      slippageRatio,
      seedCashLi,
      feeConfig,
      computeRiskMetrics: false,
      precomputed,
      ...(marketRegimeByDate !== undefined ? { marketRegimeByDate } : {}),
      pnlSink: {
        dailyCompoundPnl,
        dailySimplePnl,
        calendarDayIndices: precomputed.calendarDayIndices!,
      },
    });
    if (run.trades.length > 0) {
      coveredSecurityCount += 1;
      for (const trade of run.trades) {
        allTrades.push(trade);
      }
      if (retainTradeRuns) {
        tradeRuns.push({
          securityCode: run.securityCode,
          themeGroup: run.themeGroup,
          evalStartDate: run.evalStartDate,
          evalEndDate: run.evalEndDate,
          trades: run.trades,
          tradingDays: [],
          compoundDailyReturns: [],
          simpleDailyReturns: [],
          metrics: run.metrics,
        });
      }
    }
    if (run.metrics.closedTrades >= GATE_G1_MIN_TRADES_PER_SECURITY) {
      securitiesWithMin15Trades += 1;
    }
    limitUpRejectedCount += run.metrics.limitUpRejectedCount;
    limitDownDelayedCount += run.metrics.limitDownDelayedCount;
  }

  const navAndReturns = buildPortfolioNavAndReturnSeries(
    portfolioSeedCashYuan,
    dayCount,
    dailyCompoundPnl,
    dailySimplePnl,
  );

  return {
    portfolioSeedCashYuan,
    tradingDays: calendar.tradingDays,
    dailyCompoundPnl,
    dailySimplePnl,
    compoundNavWithSeed: navAndReturns.compoundNavWithSeed,
    simpleNavWithSeed: navAndReturns.simpleNavWithSeed,
    compoundDailyReturns: navAndReturns.compoundDailyReturns,
    simpleDailyReturns: navAndReturns.simpleDailyReturns,
    lastCompoundNav: navAndReturns.lastCompoundNav,
    lastSimpleNav: navAndReturns.lastSimpleNav,
    trades: allTrades,
    tradeRuns,
    coveredSecurityCount,
    securitiesWithMin15Trades,
    limitUpRejectedCount,
    limitDownDelayedCount,
  };
}

export function materializePortfolioFromBatchRisk(
  raw: PartitionExecutionRaw,
  risk: BatchDualPortfolioRiskResult,
): AggregatedBacktestPortfolio {
  const aggregateMetrics = assembleBacktestPerformanceMetrics({
    seedCashYuan: raw.portfolioSeedCashYuan,
    dayCount: raw.tradingDays.length,
    lastCompoundNav: raw.lastCompoundNav,
    lastSimpleNav: raw.lastSimpleNav,
    compoundMaxDrawdown: risk.compoundMaxDrawdown,
    compoundSharpe: risk.compoundSharpe,
    compoundSortino: risk.compoundSortino,
    simpleMaxDrawdown: risk.simpleMaxDrawdown,
    simpleSharpe: risk.simpleSharpe,
    simpleSortino: risk.simpleSortino,
    trades: raw.trades,
    limitUpRejectedCount: raw.limitUpRejectedCount,
    limitDownDelayedCount: raw.limitDownDelayedCount,
  });

  return {
    aggregateMetrics,
    coveredSecurityCount: raw.coveredSecurityCount,
    securitiesWithMin15Trades: raw.securitiesWithMin15Trades,
    tradingDays: raw.tradingDays,
    compoundDailyReturns: Array.from(raw.compoundDailyReturns),
    simpleDailyReturns: Array.from(raw.simpleDailyReturns),
  };
}

/**
 * SI-05 Phase 3 7 轴 15 组 IS-Only 出场消融 + 一次性双维盲测（Temporal OOS / Holdout OOS）+ G1–G4 Go/No-Go 门禁。
 * 严格反泄漏：7 轴消融仅消耗 80% 非留出 IS 赛道（2019-01-01 ~ 2024-12-31），
 * 参数锁定后才在 Temporal OOS 与 20% Holdout OOS 上各执行一次。
 */
export function runPhase3ExitAblation(
  seriesList: readonly DailySecuritySeries[],
  lockedEntryConfig: EntryRuleConfig,
  options?: Phase3AblationOptions,
): Phase3AblationAndValidationResult {
  const inSampleStartDate =
    options?.inSampleStartDate ?? SECTOR_IGNITION_DEFAULT_IN_SAMPLE_START;
  const inSampleEndDate =
    options?.inSampleEndDate ?? SECTOR_IGNITION_DEFAULT_IN_SAMPLE_END;
  const oosStartDate =
    options?.oosStartDate ?? SECTOR_IGNITION_DEFAULT_OOS_START;
  const endDate = options?.endDate ?? SECTOR_IGNITION_DEFAULT_END;
  const slippageRatio =
    options?.slippageRatio ?? SECTOR_IGNITION_DEFAULT_SLIPPAGE_RATIO;
  const seedCashLi = options?.seedCashLi ?? SECTOR_IGNITION_SEED_CASH_LI;
  const feeConfig = options?.feeConfig;
  const ablationGrid = options?.ablationGrid ?? PHASE3_EXIT_ABLATION_GRID;

  const partitioned = partitionTrackGroups(seriesList);
  const inSampleCalendar = buildPartitionCalendarIndex(
    partitioned.inSampleSeries,
    inSampleStartDate,
    inSampleEndDate,
  );
  const precomputedIsContexts = partitioned.inSampleSeries.map((series) =>
    buildPrecomputedSecurityContext(
      series,
      lockedEntryConfig,
      inSampleStartDate,
      inSampleEndDate,
      inSampleCalendar.dayToIndex,
    ),
  );

  const rawIsExecutions: PartitionExecutionRaw[] = [];
  for (
    let variantIndex = 0;
    variantIndex < ablationGrid.length;
    variantIndex += 1
  ) {
    const entry = ablationGrid[variantIndex];
    rawIsExecutions.push(
      executePartitionRaw({
        seriesList: partitioned.inSampleSeries,
        precomputedContexts: precomputedIsContexts,
        entryConfig: lockedEntryConfig,
        exitConfig: entry.config,
        evalStartDate: inSampleStartDate,
        evalEndDate: inSampleEndDate,
        slippageRatio,
        seedCashLi,
        feeConfig,
        calendar: inSampleCalendar,
        retainTradeRuns: true,
      }),
    );
  }

  const isRiskBatch = computeBatchDualPortfolioRiskMetrics(
    rawIsExecutions.map((raw) => ({
      compoundNavSeries: raw.compoundNavWithSeed,
      simpleNavSeries: raw.simpleNavWithSeed,
      compoundDailyReturns: raw.compoundDailyReturns,
      simpleDailyReturns: raw.simpleDailyReturns,
    })),
    { annualRiskFreeRate: PORTFOLIO_ANNUAL_RISK_FREE_RATE },
  );

  const inSamplePortfoliosByVariant: AggregatedBacktestPortfolio[] = [];
  const ablationVariants: Phase3VariantResult[] = [];
  for (
    let variantIndex = 0;
    variantIndex < ablationGrid.length;
    variantIndex += 1
  ) {
    const entry = ablationGrid[variantIndex];
    const portfolio = materializePortfolioFromBatchRisk(
      rawIsExecutions[variantIndex],
      isRiskBatch[variantIndex],
    );
    const eligibleForSelection =
      portfolio.aggregateMetrics.simpleProfitFactor >=
        PHASE3_MIN_PROFIT_FACTOR &&
      portfolio.aggregateMetrics.closedTrades >= PHASE3_MIN_CLOSED_TRADES;

    inSamplePortfoliosByVariant.push(portfolio);
    ablationVariants.push({
      variantIndex,
      axisName: entry.axisName,
      config: entry.config,
      aggregateMetrics: portfolio.aggregateMetrics,
      coveredSecurityCount: portfolio.coveredSecurityCount,
      securitiesWithMin15Trades: portfolio.securitiesWithMin15Trades,
      eligibleForSelection,
    });
  }

  const { winner, isRunsCacheIndex } = selectWinningExitVariant(
    ablationVariants,
    options?.allowFallbackWhenBelowThreshold,
  );
  const winningExitConfig: ExitConfig = winner.config;
  const winningIsRuns = rawIsExecutions[isRunsCacheIndex].tradeRuns;
  const winningIsPortfolio = inSamplePortfoliosByVariant[isRunsCacheIndex];

  // Blind Temporal OOS (all tracks, oosStartDate ~ endDate)
  const temporalOosCalendar = buildPartitionCalendarIndex(
    partitioned.allSeries,
    oosStartDate,
    endDate,
  );
  const precomputedTemporalOos = partitioned.allSeries.map((series) =>
    buildPrecomputedSecurityContext(
      series,
      lockedEntryConfig,
      oosStartDate,
      endDate,
      temporalOosCalendar.dayToIndex,
    ),
  );
  const temporalOosRaw = executePartitionRaw({
    seriesList: partitioned.allSeries,
    precomputedContexts: precomputedTemporalOos,
    entryConfig: lockedEntryConfig,
    exitConfig: winningExitConfig,
    evalStartDate: oosStartDate,
    evalEndDate: endDate,
    slippageRatio,
    seedCashLi,
    feeConfig,
    calendar: temporalOosCalendar,
    retainTradeRuns: false,
  });

  // Blind Security-Holdout OOS (20% trackIndex % 5 === 0 tracks, full span)
  const holdoutOosCalendar = buildPartitionCalendarIndex(
    partitioned.holdoutSeries,
    inSampleStartDate,
    endDate,
  );
  const precomputedHoldoutOos = partitioned.holdoutSeries.map((series) =>
    buildPrecomputedSecurityContext(
      series,
      lockedEntryConfig,
      inSampleStartDate,
      endDate,
      holdoutOosCalendar.dayToIndex,
    ),
  );
  const holdoutOosRaw = executePartitionRaw({
    seriesList: partitioned.holdoutSeries,
    precomputedContexts: precomputedHoldoutOos,
    entryConfig: lockedEntryConfig,
    exitConfig: winningExitConfig,
    evalStartDate: inSampleStartDate,
    evalEndDate: endDate,
    slippageRatio,
    seedCashLi,
    feeConfig,
    calendar: holdoutOosCalendar,
    retainTradeRuns: false,
  });

  const oosRiskBatch = computeBatchDualPortfolioRiskMetrics(
    [
      {
        compoundNavSeries: temporalOosRaw.compoundNavWithSeed,
        simpleNavSeries: temporalOosRaw.simpleNavWithSeed,
        compoundDailyReturns: temporalOosRaw.compoundDailyReturns,
        simpleDailyReturns: temporalOosRaw.simpleDailyReturns,
      },
      {
        compoundNavSeries: holdoutOosRaw.compoundNavWithSeed,
        simpleNavSeries: holdoutOosRaw.simpleNavWithSeed,
        compoundDailyReturns: holdoutOosRaw.compoundDailyReturns,
        simpleDailyReturns: holdoutOosRaw.simpleDailyReturns,
      },
    ],
    { annualRiskFreeRate: PORTFOLIO_ANNUAL_RISK_FREE_RATE },
  );
  const temporalOosPortfolio = materializePortfolioFromBatchRisk(
    temporalOosRaw,
    oosRiskBatch[0],
  );
  const holdoutOosPortfolio = materializePortfolioFromBatchRisk(
    holdoutOosRaw,
    oosRiskBatch[1],
  );

  const goNoGo = evaluateGoNoGoGate({
    inSampleStartDate,
    inSampleEndDate,
    inSampleRuns: winningIsRuns,
    inSampleAggregate: winningIsPortfolio.aggregateMetrics,
    inSampleSimpleDailyReturns: winningIsPortfolio.simpleDailyReturns,
    inSampleTradingDays: winningIsPortfolio.tradingDays,
    temporalOosAggregate: temporalOosPortfolio.aggregateMetrics,
    holdoutOosAggregate: holdoutOosPortfolio.aggregateMetrics,
    ablationVariants,
  });

  return {
    executionMode: SECTOR_IGNITION_EXECUTION_MODE,
    degradations: [...V1_DAILY_DEGRADATIONS],
    inSampleStartDate,
    inSampleEndDate,
    oosStartDate,
    endDate,
    lockedEntryConfig,
    ablationVariants,
    winningExitConfig,
    inSampleAggregate: winningIsPortfolio.aggregateMetrics,
    temporalOosAggregate: temporalOosPortfolio.aggregateMetrics,
    holdoutOosAggregate: holdoutOosPortfolio.aggregateMetrics,
    goNoGo,
  };
}
