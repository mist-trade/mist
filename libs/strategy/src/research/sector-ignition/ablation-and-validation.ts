import { computeOverfittingRatio } from '@app/indicators';
import type { FeeConfigLi } from '../../trading/fees';
import type { Li } from '../../trading/money';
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
  Phase3AblationAndValidationResult,
  Phase3VariantResult,
  S3NetAlphaAttribution,
} from './sector-ignition.types';
import {
  buildBacktestPerformanceMetrics,
  computeSimpleProfitFactorFromTrades,
  runSingleAssetBacktest,
} from './single-asset-backtester';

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

/**
 * 将同区间多标的回测结果合成等权日度组合净值与汇总指标。
 */
export function aggregateBacktestRuns(
  runs: readonly BacktestRunResult[],
  seedCashYuan: number = SECTOR_IGNITION_SEED_CASH_YUAN,
): AggregatedBacktestPortfolio {
  if (runs.length === 0) {
    return {
      aggregateMetrics: buildBacktestPerformanceMetrics({
        seedCashYuan,
        compoundNavSeries: [],
        simpleNavSeries: [],
        compoundDailyReturns: [],
        simpleDailyReturns: [],
        trades: [],
        limitUpRejectedCount: 0,
        limitDownDelayedCount: 0,
      }),
      coveredSecurityCount: 0,
      securitiesWithMin15Trades: 0,
      tradingDays: [],
      compoundDailyReturns: [],
      simpleDailyReturns: [],
    };
  }

  const daySet = new Set<string>();
  const dayIndexMaps = runs.map((run) => {
    const map = new Map<string, number>();
    for (let i = 0; i < run.tradingDays.length; i += 1) {
      const day = run.tradingDays[i];
      daySet.add(day);
      map.set(day, i);
    }
    return map;
  });

  const tradingDays = Array.from(daySet).sort(compareAscii);
  const dayCount = tradingDays.length;
  const compoundDailyReturns = new Array<number>(dayCount);
  const simpleDailyReturns = new Array<number>(dayCount);
  const compoundNavSeries = new Array<number>(dayCount);
  const simpleNavSeries = new Array<number>(dayCount);

  let currentCompoundNav = seedCashYuan;
  let currentSimpleNav = seedCashYuan;

  for (let t = 0; t < dayCount; t += 1) {
    const day = tradingDays[t];
    let sumComp = 0;
    let sumSimp = 0;
    let activeCount = 0;

    for (let r = 0; r < runs.length; r += 1) {
      const idx = dayIndexMaps[r].get(day);
      if (idx !== undefined) {
        sumComp += runs[r].compoundDailyReturns[idx] ?? 0;
        sumSimp += runs[r].simpleDailyReturns[idx] ?? 0;
        activeCount += 1;
      }
    }

    const avgComp = activeCount > 0 ? sumComp / activeCount : 0;
    const avgSimp = activeCount > 0 ? sumSimp / activeCount : 0;
    compoundDailyReturns[t] = avgComp;
    simpleDailyReturns[t] = avgSimp;

    currentCompoundNav = currentCompoundNav * (1 + avgComp);
    currentSimpleNav = currentSimpleNav + seedCashYuan * avgSimp;
    compoundNavSeries[t] = currentCompoundNav;
    simpleNavSeries[t] = currentSimpleNav;
  }

  const allTrades: BacktestTradeRecord[] = [];
  let coveredSecurityCount = 0;
  let securitiesWithMin15Trades = 0;
  let limitUpRejectedCount = 0;
  let limitDownDelayedCount = 0;

  for (const run of runs) {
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

  const aggregateMetrics = buildBacktestPerformanceMetrics({
    seedCashYuan,
    compoundNavSeries,
    simpleNavSeries,
    compoundDailyReturns,
    simpleDailyReturns,
    trades: allTrades,
    limitUpRejectedCount,
    limitDownDelayedCount,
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
    const sorted = [...eligible].sort(comparePhase3Variants);
    return { winner: sorted[0], isRunsCacheIndex: sorted[0].variantIndex };
  }
  if (allowFallbackWhenBelowThreshold === false) {
    throw new Error(
      `NO_ELIGIBLE_EXIT_VARIANT: 0 of ${variants.length} configs met Phase 3 selection gate`,
    );
  }
  const fallbackSorted = [...variants].sort(comparePhase3Variants);
  return {
    winner: fallbackSorted[0],
    isRunsCacheIndex: fallbackSorted[0].variantIndex,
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

  const inSampleRunsByVariant: BacktestRunResult[][] = [];
  const inSamplePortfoliosByVariant: AggregatedBacktestPortfolio[] = [];
  const ablationVariants: Phase3VariantResult[] = [];

  for (
    let variantIndex = 0;
    variantIndex < ablationGrid.length;
    variantIndex += 1
  ) {
    const entry = ablationGrid[variantIndex];
    const runs = partitioned.inSampleSeries.map((series) =>
      runSingleAssetBacktest(series, lockedEntryConfig, entry.config, {
        evalStartDate: inSampleStartDate,
        evalEndDate: inSampleEndDate,
        slippageRatio,
        seedCashLi,
        feeConfig,
      }),
    );
    const portfolio = aggregateBacktestRuns(runs);
    const eligibleForSelection =
      portfolio.aggregateMetrics.simpleProfitFactor >=
        PHASE3_MIN_PROFIT_FACTOR &&
      portfolio.aggregateMetrics.closedTrades >= PHASE3_MIN_CLOSED_TRADES;

    inSampleRunsByVariant.push(runs);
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
  const winningIsRuns = inSampleRunsByVariant[isRunsCacheIndex];
  const winningIsPortfolio = inSamplePortfoliosByVariant[isRunsCacheIndex];

  // Blind Temporal OOS (all tracks, oosStartDate ~ endDate)
  const temporalOosRuns = partitioned.allSeries.map((series) =>
    runSingleAssetBacktest(series, lockedEntryConfig, winningExitConfig, {
      evalStartDate: oosStartDate,
      evalEndDate: endDate,
      slippageRatio,
      seedCashLi,
      feeConfig,
    }),
  );
  const temporalOosPortfolio = aggregateBacktestRuns(temporalOosRuns);

  // Blind Security-Holdout OOS (20% trackIndex % 5 === 0 tracks, full span)
  const holdoutOosRuns = partitioned.holdoutSeries.map((series) =>
    runSingleAssetBacktest(series, lockedEntryConfig, winningExitConfig, {
      evalStartDate: inSampleStartDate,
      evalEndDate: endDate,
      slippageRatio,
      seedCashLi,
      feeConfig,
    }),
  );
  const holdoutOosPortfolio = aggregateBacktestRuns(holdoutOosRuns);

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
