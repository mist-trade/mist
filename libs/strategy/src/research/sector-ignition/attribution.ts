import { computeBatchDualPortfolioRiskMetrics } from '@app/indicators';
import type { FeeConfigLi } from '../../trading-shared/fees';
import { liToYuan, type Li } from '../../trading-shared/money';
import {
  buildPartitionCalendarIndex,
  buildPortfolioNavAndReturnSeries,
  executePartitionRaw,
  PORTFOLIO_ANNUAL_RISK_FREE_RATE,
  PORTFOLIO_REFERENCE_SLOTS,
  type PartitionExecutionRaw,
} from './ablation-and-validation';
import { partitionTrackGroups } from './panel-series-builder';
import {
  ATTRIBUTION_PARTITION_LABELS,
  ATTRIBUTION_SCHEMA_VERSION,
  ATTRIBUTION_SEGMENT_BOUNDS,
  ATTRIBUTION_SEGMENT_IDS,
  ATTRIBUTION_SEGMENT_ORDER,
  BINARY_MARKET_REGIMES,
  CANONICAL_EXIT_REASON_BUCKETS,
  EXIT_REASON_BUCKETS,
  EXIT_REASON_TO_BUCKET_MAP,
  REGIME_COMPARISON_CONFIG_BY_ID,
  REGIME_COMPARISON_CONFIG_ORDER,
  REGIME_SLICE_KINDS,
  REGIME_SLICE_ORDER,
  S3_REGIME_GATE_MODES,
  SECTOR_IGNITION_DEFAULT_SLIPPAGE_RATIO,
  SECTOR_IGNITION_SEED_CASH_LI,
  SYMMETRY_CHECK_IDS,
  SYMMETRY_MIN_TRADES_PER_SLICE,
  SYMMETRY_VERDICTS,
} from './sector-ignition.constants';
import type {
  AnnualPerformanceRow,
  BacktestTradeRecord,
  DailySecuritySeries,
  EntryRuleConfig,
  ExitReasonBucket,
  ExitReasonBucketRow,
  ExitReasonPartitionSummary,
  MarketRegimeByDate,
  MarketRegimeLoadMeta,
  Phase3AblationAndValidationResult,
  Phase3AttributionReport,
  RegimeComparisonConfigId,
  RegimeSegmentId,
  RegimeSliceComparisonRow,
  RegimeSliceKind,
  SymmetryCheckDetail,
  SymmetryCheckId,
  SymmetryFalsificationSummary,
  SymmetryFalsificationVerdict,
  TrackPartitionResult,
} from './sector-ignition.types';
import {
  buildPrecomputedSecurityContext,
  computeSimpleProfitFactorFromTrades,
} from './single-asset-backtester';

const KEY_SEP = '|';
const SLASH_SEP = '/';
const YEAR_PREFIX_LEN = 4;
const RATIO_DECIMALS = 2;
const OP_GE = '>=';
const OP_GT = '>';

export interface ExitReasonPartitionInput {
  readonly partition: string;
  readonly trades: readonly BacktestTradeRecord[];
}

export interface AnnualPerformanceBuildInput {
  readonly portfolioSeedCashYuan: number;
  readonly inSampleTradingDays: readonly string[];
  readonly inSampleDailyCompoundPnl: ArrayLike<number>;
  readonly inSampleDailySimplePnl: ArrayLike<number>;
  readonly inSampleTrades: readonly BacktestTradeRecord[];
  readonly temporalOosTradingDays: readonly string[];
  readonly temporalOosDailyCompoundPnl: ArrayLike<number>;
  readonly temporalOosDailySimplePnl: ArrayLike<number>;
  readonly temporalOosTrades: readonly BacktestTradeRecord[];
  readonly marketRegimeByDate?: MarketRegimeByDate;
}

export interface RegimeSymmetricSlicingInput {
  readonly partitioned: TrackPartitionResult;
  readonly lockedEntryConfig: EntryRuleConfig;
  readonly inSampleStartDate: string;
  readonly inSampleEndDate: string;
  readonly oosStartDate: string;
  readonly endDate: string;
  readonly slippageRatio: number;
  readonly seedCashLi: Li;
  readonly feeConfig?: FeeConfigLi;
  readonly marketRegimeByDate: MarketRegimeByDate;
}

export interface Phase3ReadOnlyAttributionOptions {
  readonly slippageRatio?: number;
  readonly seedCashLi?: Li;
  readonly feeConfig?: FeeConfigLi;
  readonly marketRegimeByDate?: MarketRegimeByDate;
  readonly regimeMeta?: MarketRegimeLoadMeta;
}

/**
 * 将具体成交的 `exitReason` 穷尽映射至 5 个规范离场桶（未匹配项归入 `OTHER`）。
 */
export function classifyExitReasonBucket(exitReason: string): ExitReasonBucket {
  return EXIT_REASON_TO_BUCKET_MAP[exitReason] ?? EXIT_REASON_BUCKETS.OTHER;
}

function buildTotalQtyByEntryMap(
  trades: readonly BacktestTradeRecord[],
): Map<string, number> {
  const map = new Map<string, number>();
  for (const t of trades) {
    const key = `${t.securityCode}${KEY_SEP}${t.entryDate}`;
    map.set(key, (map.get(key) ?? 0) + t.quantity);
  }
  return map;
}

function summarizeTradeList(trades: readonly BacktestTradeRecord[]): {
  readonly closedTrades: number;
  readonly winRate: number;
  readonly simpleProfitFactor: number;
  readonly simpleMeanTradeReturn: number;
  readonly simplePnlContribPct: number;
} {
  const closedTrades = trades.length;
  if (closedTrades === 0) {
    return {
      closedTrades: 0,
      winRate: 0,
      simpleProfitFactor: 0,
      simpleMeanTradeReturn: 0,
      simplePnlContribPct: 0,
    };
  }

  const totalQtyByEntry = buildTotalQtyByEntryMap(trades);
  let winCount = 0;
  let returnSum = 0;
  let simplePnlContribPct = 0;

  for (const t of trades) {
    if (BigInt(t.netPnlLi) > 0n) {
      winCount += 1;
    }
    returnSum += t.netReturn;
    const key = `${t.securityCode}${KEY_SEP}${t.entryDate}`;
    const totalQty = totalQtyByEntry.get(key) ?? t.quantity;
    const weight = totalQty > 0 ? t.quantity / totalQty : 1;
    simplePnlContribPct += weight * t.netReturn;
  }

  return {
    closedTrades,
    winRate: winCount / closedTrades,
    simpleProfitFactor: computeSimpleProfitFactorFromTrades(trades),
    simpleMeanTradeReturn: returnSum / closedTrades,
    simplePnlContribPct,
  };
}

/**
 * 计算各分区（IS / Temporal OOS / Holdout OOS）的 5 桶离场原因分布与股数归一单利贡献。
 */
export function buildExitReasonAttribution(
  partitions: readonly ExitReasonPartitionInput[],
): readonly ExitReasonPartitionSummary[] {
  return partitions.map(({ partition, trades }) => {
    const totalQtyByEntry = buildTotalQtyByEntryMap(trades);
    const totalTrades = trades.length;

    interface MutableBucketAcc {
      closedTrades: number;
      winCount: number;
      returnSum: number;
      holdingDaysSum: number;
      totalNetPnlYuan: number;
      simplePnlContribPct: number;
    }

    const createAcc = (): MutableBucketAcc => ({
      closedTrades: 0,
      winCount: 0,
      returnSum: 0,
      holdingDaysSum: 0,
      totalNetPnlYuan: 0,
      simplePnlContribPct: 0,
    });

    const accByBucket = new Map<ExitReasonBucket, MutableBucketAcc>();
    for (const bucket of CANONICAL_EXIT_REASON_BUCKETS) {
      accByBucket.set(bucket, createAcc());
    }
    accByBucket.set(EXIT_REASON_BUCKETS.OTHER, createAcc());

    let totalNetPnlYuan = 0;
    let totalSimplePnlContribPct = 0;

    for (const t of trades) {
      const bucket = classifyExitReasonBucket(t.exitReason);
      const acc = accByBucket.get(bucket)!;
      const netPnlLi = BigInt(t.netPnlLi);
      const netPnlYuan = liToYuan(netPnlLi);
      const key = `${t.securityCode}${KEY_SEP}${t.entryDate}`;
      const totalQty = totalQtyByEntry.get(key) ?? t.quantity;
      const weight = totalQty > 0 ? t.quantity / totalQty : 1;
      const weightedRet = weight * t.netReturn;

      acc.closedTrades += 1;
      if (netPnlLi > 0n) {
        acc.winCount += 1;
      }
      acc.returnSum += t.netReturn;
      acc.holdingDaysSum += t.holdingTradingDays;
      acc.totalNetPnlYuan += netPnlYuan;
      acc.simplePnlContribPct += weightedRet;

      totalNetPnlYuan += netPnlYuan;
      totalSimplePnlContribPct += weightedRet;
    }

    const otherAcc = accByBucket.get(EXIT_REASON_BUCKETS.OTHER)!;
    const orderedBuckets: ExitReasonBucket[] = [
      ...CANONICAL_EXIT_REASON_BUCKETS,
    ];
    if (otherAcc.closedTrades > 0) {
      orderedBuckets.push(EXIT_REASON_BUCKETS.OTHER);
    }

    const buckets: ExitReasonBucketRow[] = orderedBuckets.map((bucket) => {
      const acc = accByBucket.get(bucket)!;
      const n = acc.closedTrades;
      return {
        partition,
        bucket,
        closedTrades: n,
        tradeShare: totalTrades > 0 ? n / totalTrades : 0,
        winRate: n > 0 ? acc.winCount / n : 0,
        simpleMeanTradeReturn: n > 0 ? acc.returnSum / n : 0,
        averageHoldingDays: n > 0 ? acc.holdingDaysSum / n : 0,
        totalNetPnlYuan: acc.totalNetPnlYuan,
        simplePnlContribPct: acc.simplePnlContribPct,
      };
    });

    return {
      partition,
      totalTrades,
      otherBucketCount: otherAcc.closedTrades,
      totalNetPnlYuan,
      totalSimplePnlContribPct,
      buckets,
    };
  });
}

interface YearSliceSpec {
  readonly year: string;
  readonly pool: string;
  readonly dayCount: number;
  readonly bullDaysRatio: number | null;
  readonly lastCompoundNav: number;
  readonly compoundNavSeries: Float64Array;
  readonly simpleNavSeries: Float64Array;
  readonly compoundDailyReturns: Float64Array;
  readonly simpleDailyReturns: Float64Array;
  readonly yearTrades: readonly BacktestTradeRecord[];
}

function collectPoolYearSpecs(params: {
  readonly pool: string;
  readonly portfolioSeedCashYuan: number;
  readonly tradingDays: readonly string[];
  readonly dailyCompoundPnl: ArrayLike<number>;
  readonly dailySimplePnl: ArrayLike<number>;
  readonly trades: readonly BacktestTradeRecord[];
  readonly marketRegimeByDate?: MarketRegimeByDate;
}): YearSliceSpec[] {
  const {
    pool,
    portfolioSeedCashYuan,
    tradingDays,
    dailyCompoundPnl,
    dailySimplePnl,
    trades,
    marketRegimeByDate,
  } = params;

  if (tradingDays.length === 0) {
    return [];
  }

  const tradesByYear = new Map<string, BacktestTradeRecord[]>();
  for (const t of trades) {
    const year = t.exitDate.slice(0, YEAR_PREFIX_LEN);
    let list = tradesByYear.get(year);
    if (!list) {
      list = [];
      tradesByYear.set(year, list);
    }
    list.push(t);
  }

  const specs: YearSliceSpec[] = [];
  let start = 0;
  while (start < tradingDays.length) {
    const year = tradingDays[start].slice(0, YEAR_PREFIX_LEN);
    let end = start + 1;
    while (
      end < tradingDays.length &&
      tradingDays[end].slice(0, YEAR_PREFIX_LEN) === year
    ) {
      end += 1;
    }

    const dayCount = end - start;
    const yearCompPnl = new Float64Array(dayCount);
    const yearSimpPnl = new Float64Array(dayCount);
    let bullDays = 0;

    for (let i = 0; i < dayCount; i += 1) {
      const idx = start + i;
      yearCompPnl[i] = dailyCompoundPnl[idx] ?? 0;
      yearSimpPnl[i] = dailySimplePnl[idx] ?? 0;
      if (
        marketRegimeByDate !== undefined &&
        marketRegimeByDate[tradingDays[idx]]?.regime ===
          BINARY_MARKET_REGIMES.BULL
      ) {
        bullDays += 1;
      }
    }

    const nav = buildPortfolioNavAndReturnSeries(
      portfolioSeedCashYuan,
      dayCount,
      yearCompPnl,
      yearSimpPnl,
    );

    specs.push({
      year,
      pool,
      dayCount,
      bullDaysRatio:
        marketRegimeByDate !== undefined && dayCount > 0
          ? bullDays / dayCount
          : null,
      lastCompoundNav: nav.lastCompoundNav,
      compoundNavSeries: nav.compoundNavWithSeed,
      simpleNavSeries: nav.simpleNavWithSeed,
      compoundDailyReturns: nav.compoundDailyReturns,
      simpleDailyReturns: nav.simpleDailyReturns,
      yearTrades: tradesByYear.get(year) ?? [],
    });

    start = end;
  }

  return specs;
}

/**
 * 按日历年度（2019–2024 严格 IS 80%，2025–2026 严格 Temporal OOS 全赛道）
 * 重置年末初始参考资金并计算年化风控指标与平仓归年交易统计。
 */
export function buildAnnualPerformanceTable(
  input: AnnualPerformanceBuildInput,
): readonly AnnualPerformanceRow[] {
  const isSpecs = collectPoolYearSpecs({
    pool: ATTRIBUTION_PARTITION_LABELS.IS,
    portfolioSeedCashYuan: input.portfolioSeedCashYuan,
    tradingDays: input.inSampleTradingDays,
    dailyCompoundPnl: input.inSampleDailyCompoundPnl,
    dailySimplePnl: input.inSampleDailySimplePnl,
    trades: input.inSampleTrades,
    marketRegimeByDate: input.marketRegimeByDate,
  });
  const oosSpecs = collectPoolYearSpecs({
    pool: ATTRIBUTION_PARTITION_LABELS.TEMPORAL_OOS,
    portfolioSeedCashYuan: input.portfolioSeedCashYuan,
    tradingDays: input.temporalOosTradingDays,
    dailyCompoundPnl: input.temporalOosDailyCompoundPnl,
    dailySimplePnl: input.temporalOosDailySimplePnl,
    trades: input.temporalOosTrades,
    marketRegimeByDate: input.marketRegimeByDate,
  });

  const allSpecs = [...isSpecs, ...oosSpecs];
  if (allSpecs.length === 0) {
    return [];
  }

  const riskBatch = computeBatchDualPortfolioRiskMetrics(
    allSpecs.map((spec) => ({
      compoundNavSeries: spec.compoundNavSeries,
      simpleNavSeries: spec.simpleNavSeries,
      compoundDailyReturns: spec.compoundDailyReturns,
      simpleDailyReturns: spec.simpleDailyReturns,
    })),
    { annualRiskFreeRate: PORTFOLIO_ANNUAL_RISK_FREE_RATE },
  );

  return allSpecs.map((spec, idx) => {
    const risk = riskBatch[idx];
    const tradeSummary = summarizeTradeList(spec.yearTrades);
    const compoundTotalReturn =
      input.portfolioSeedCashYuan > 0
        ? (spec.lastCompoundNav - input.portfolioSeedCashYuan) /
          input.portfolioSeedCashYuan
        : 0;

    return {
      year: spec.year,
      pool: spec.pool,
      bullDaysRatio: spec.bullDaysRatio,
      closedTrades: tradeSummary.closedTrades,
      winRate: tradeSummary.winRate,
      simpleProfitFactor: tradeSummary.simpleProfitFactor,
      simpleMeanTradeReturn: tradeSummary.simpleMeanTradeReturn,
      compoundTotalReturn,
      compoundMaxDrawdown: risk.compoundMaxDrawdown,
      compoundSharpe: risk.compoundSharpe,
      compoundSortino: risk.compoundSortino,
    };
  });
}

function resolveSegmentInputs(
  input: RegimeSymmetricSlicingInput,
  segmentId: RegimeSegmentId,
): {
  readonly segmentLabel: string;
  readonly seriesList: readonly DailySecuritySeries[];
  readonly evalStartDate: string;
  readonly evalEndDate: string;
} {
  switch (segmentId) {
    case ATTRIBUTION_SEGMENT_IDS.IS_2019_2021: {
      const bounds = ATTRIBUTION_SEGMENT_BOUNDS.IS_2019_2021;
      const evalStartDate =
        input.inSampleStartDate > bounds.startDate
          ? input.inSampleStartDate
          : bounds.startDate;
      const evalEndDate =
        input.inSampleEndDate < bounds.endDate
          ? input.inSampleEndDate
          : bounds.endDate;
      return {
        segmentLabel: bounds.label,
        seriesList: input.partitioned.inSampleSeries,
        evalStartDate,
        evalEndDate,
      };
    }
    case ATTRIBUTION_SEGMENT_IDS.IS_2022_2024: {
      const bounds = ATTRIBUTION_SEGMENT_BOUNDS.IS_2022_2024;
      const evalStartDate =
        input.inSampleStartDate > bounds.startDate
          ? input.inSampleStartDate
          : bounds.startDate;
      const evalEndDate =
        input.inSampleEndDate < bounds.endDate
          ? input.inSampleEndDate
          : bounds.endDate;
      return {
        segmentLabel: bounds.label,
        seriesList: input.partitioned.inSampleSeries,
        evalStartDate,
        evalEndDate,
      };
    }
    case ATTRIBUTION_SEGMENT_IDS.HOLDOUT_OOS:
      return {
        segmentLabel: ATTRIBUTION_SEGMENT_BOUNDS.HOLDOUT_OOS.label,
        seriesList: input.partitioned.holdoutSeries,
        evalStartDate: input.inSampleStartDate,
        evalEndDate: input.endDate,
      };
    case ATTRIBUTION_SEGMENT_IDS.TEMPORAL_OOS:
      return {
        segmentLabel: ATTRIBUTION_SEGMENT_BOUNDS.TEMPORAL_OOS.label,
        seriesList: input.partitioned.allSeries,
        evalStartDate: input.oosStartDate,
        evalEndDate: input.endDate,
      };
  }
}

function sumDailySimpleReturnForSlice(
  tradingDays: readonly string[],
  simpleDailyReturns: ArrayLike<number>,
  slice: RegimeSliceKind,
  marketRegimeByDate: MarketRegimeByDate,
): number {
  let sum = 0;
  for (let i = 0; i < tradingDays.length; i += 1) {
    const ret = simpleDailyReturns[i] ?? 0;
    if (slice === REGIME_SLICE_KINDS.ALL) {
      sum += ret;
      continue;
    }
    const isBull =
      marketRegimeByDate[tradingDays[i]]?.regime === BINARY_MARKET_REGIMES.BULL;
    if (
      (slice === REGIME_SLICE_KINDS.BULL && isBull) ||
      (slice === REGIME_SLICE_KINDS.NON_BULL && !isBull)
    ) {
      sum += ret;
    }
  }
  return sum;
}

/**
 * 4 配置（V14_COOLDOWN_5D / V10_S3_OFF / V14_S3_OFF / V14_REGIME_SWITCH）
 * × 4 区间（2019–2021 IS / 2022–2024 IS / 20% Holdout OOS / 2025–2026 Temporal OOS）
 * × 3 切片（ALL / BULL / NON_BULL，严格按 `entrySignalDate` 体制归类）只读对称切片对比。
 */
export function buildRegimeSymmetricSlicing(
  input: RegimeSymmetricSlicingInput,
): readonly RegimeSliceComparisonRow[] {
  const rows: RegimeSliceComparisonRow[] = [];

  for (const segmentId of ATTRIBUTION_SEGMENT_ORDER) {
    const seg = resolveSegmentInputs(input, segmentId);
    const calendar = buildPartitionCalendarIndex(
      seg.seriesList,
      seg.evalStartDate,
      seg.evalEndDate,
    );
    const precomputedContexts = seg.seriesList.map((series) =>
      buildPrecomputedSecurityContext(
        series,
        input.lockedEntryConfig,
        seg.evalStartDate,
        seg.evalEndDate,
        calendar.dayToIndex,
      ),
    );

    const rawByConfig: PartitionExecutionRaw[] =
      REGIME_COMPARISON_CONFIG_ORDER.map((configId) => {
        const exitConfig = REGIME_COMPARISON_CONFIG_BY_ID[configId];
        const useRegime =
          exitConfig.s3RegimeGateMode === S3_REGIME_GATE_MODES.NON_BULL_ONLY;
        return executePartitionRaw({
          seriesList: seg.seriesList,
          precomputedContexts,
          entryConfig: input.lockedEntryConfig,
          exitConfig,
          evalStartDate: seg.evalStartDate,
          evalEndDate: seg.evalEndDate,
          slippageRatio: input.slippageRatio,
          seedCashLi: input.seedCashLi,
          feeConfig: input.feeConfig,
          calendar,
          retainTradeRuns: false,
          ...(useRegime
            ? { marketRegimeByDate: input.marketRegimeByDate }
            : {}),
        });
      });

    const riskBatch = computeBatchDualPortfolioRiskMetrics(
      rawByConfig.map((raw) => ({
        compoundNavSeries: raw.compoundNavWithSeed,
        simpleNavSeries: raw.simpleNavWithSeed,
        compoundDailyReturns: raw.compoundDailyReturns,
        simpleDailyReturns: raw.simpleDailyReturns,
      })),
      { annualRiskFreeRate: PORTFOLIO_ANNUAL_RISK_FREE_RATE },
    );

    for (const slice of REGIME_SLICE_ORDER) {
      for (
        let cIdx = 0;
        cIdx < REGIME_COMPARISON_CONFIG_ORDER.length;
        cIdx += 1
      ) {
        const configId = REGIME_COMPARISON_CONFIG_ORDER[cIdx];
        const raw = rawByConfig[cIdx];
        const risk = riskBatch[cIdx];

        const sliceTrades =
          slice === REGIME_SLICE_KINDS.ALL
            ? raw.trades
            : raw.trades.filter((t) => {
                const isBull =
                  input.marketRegimeByDate[t.entrySignalDate]?.regime ===
                  BINARY_MARKET_REGIMES.BULL;
                return slice === REGIME_SLICE_KINDS.BULL ? isBull : !isBull;
              });

        const tradeSummary = summarizeTradeList(sliceTrades);
        const dailySimpleRetContribPct = sumDailySimpleReturnForSlice(
          raw.tradingDays,
          raw.simpleDailyReturns,
          slice,
          input.marketRegimeByDate,
        );
        const isAll = slice === REGIME_SLICE_KINDS.ALL;
        const compoundTotalReturn = isAll
          ? raw.portfolioSeedCashYuan > 0
            ? (raw.lastCompoundNav - raw.portfolioSeedCashYuan) /
              raw.portfolioSeedCashYuan
            : 0
          : null;

        rows.push({
          segmentId,
          segmentLabel: seg.segmentLabel,
          slice,
          configId,
          closedTrades: tradeSummary.closedTrades,
          winRate: tradeSummary.winRate,
          simpleProfitFactor: tradeSummary.simpleProfitFactor,
          simpleMeanTradeReturn: tradeSummary.simpleMeanTradeReturn,
          simplePnlContribPct: tradeSummary.simplePnlContribPct,
          dailySimpleRetContribPct,
          compoundTotalReturn,
          compoundMaxDrawdown: isAll ? risk.compoundMaxDrawdown : null,
          compoundSortino: isAll ? risk.compoundSortino : null,
        });
      }
    }
  }

  return rows;
}

function findComparisonRow(
  rows: readonly RegimeSliceComparisonRow[],
  segmentId: RegimeSegmentId,
  slice: RegimeSliceKind,
  configId: RegimeComparisonConfigId,
): RegimeSliceComparisonRow | undefined {
  return rows.find(
    (r) =>
      r.segmentId === segmentId && r.slice === slice && r.configId === configId,
  );
}

/**
 * 基于固定 4 项先验方向性检定与最小样本下限判定“体制切换假说”是否跨周期对称成立。
 */
export function evaluateSymmetryFalsification(
  rows: readonly RegimeSliceComparisonRow[],
): SymmetryFalsificationSummary {
  const specs: ReadonlyArray<{
    readonly checkId: SymmetryCheckId;
    readonly segmentId: RegimeSegmentId;
    readonly slice: RegimeSliceKind;
    readonly leftConfigId: RegimeComparisonConfigId;
    readonly rightConfigId: RegimeComparisonConfigId;
    readonly strictGreater: boolean;
  }> = [
    {
      checkId: SYMMETRY_CHECK_IDS.IS_BULL_SYMMETRY,
      segmentId: ATTRIBUTION_SEGMENT_IDS.IS_2019_2021,
      slice: REGIME_SLICE_KINDS.BULL,
      leftConfigId: 'V14_REGIME_SWITCH',
      rightConfigId: 'V14_COOLDOWN_5D',
      strictGreater: false,
    },
    {
      checkId: SYMMETRY_CHECK_IDS.TEMPORAL_OOS_BULL_SYMMETRY,
      segmentId: ATTRIBUTION_SEGMENT_IDS.TEMPORAL_OOS,
      slice: REGIME_SLICE_KINDS.BULL,
      leftConfigId: 'V14_REGIME_SWITCH',
      rightConfigId: 'V14_COOLDOWN_5D',
      strictGreater: false,
    },
    {
      checkId: SYMMETRY_CHECK_IDS.HOLDOUT_OOS_BULL_SYMMETRY,
      segmentId: ATTRIBUTION_SEGMENT_IDS.HOLDOUT_OOS,
      slice: REGIME_SLICE_KINDS.BULL,
      leftConfigId: 'V14_REGIME_SWITCH',
      rightConfigId: 'V14_COOLDOWN_5D',
      strictGreater: false,
    },
    {
      checkId: SYMMETRY_CHECK_IDS.IS_NON_BULL_S3_RETENTION,
      segmentId: ATTRIBUTION_SEGMENT_IDS.IS_2022_2024,
      slice: REGIME_SLICE_KINDS.NON_BULL,
      leftConfigId: 'V14_REGIME_SWITCH',
      rightConfigId: 'V14_S3_OFF',
      strictGreater: true,
    },
  ];

  const sampleCounts: Record<string, number> = {};
  const checks: SymmetryCheckDetail[] = [];
  let insufficientSamples = false;

  for (const spec of specs) {
    const leftRow = findComparisonRow(
      rows,
      spec.segmentId,
      spec.slice,
      spec.leftConfigId,
    );
    const rightRow = findComparisonRow(
      rows,
      spec.segmentId,
      spec.slice,
      spec.rightConfigId,
    );
    const leftTrades = leftRow?.closedTrades ?? 0;
    const rightTrades = rightRow?.closedTrades ?? 0;
    const minTrades = Math.min(leftTrades, rightTrades);
    sampleCounts[`${spec.segmentId}${SLASH_SEP}${spec.slice}`] = minTrades;
    if (minTrades < SYMMETRY_MIN_TRADES_PER_SLICE) {
      insufficientSamples = true;
    }

    const leftPf = leftRow?.simpleProfitFactor ?? 0;
    const rightPf = rightRow?.simpleProfitFactor ?? 0;
    const passed = spec.strictGreater ? leftPf > rightPf : leftPf >= rightPf;
    const op = spec.strictGreater ? OP_GT : OP_GE;

    checks.push({
      checkId: spec.checkId,
      segmentId: spec.segmentId,
      slice: spec.slice,
      leftConfigId: spec.leftConfigId,
      rightConfigId: spec.rightConfigId,
      leftSimpleProfitFactor: leftPf,
      rightSimpleProfitFactor: rightPf,
      passed,
      detail: `${spec.segmentId}/${spec.slice}: ${spec.leftConfigId} SimplePF=${leftPf.toFixed(RATIO_DECIMALS)} (n=${leftTrades}) ${op} ${spec.rightConfigId} SimplePF=${rightPf.toFixed(RATIO_DECIMALS)} (n=${rightTrades}) => ${passed}`,
    });
  }

  let verdict: SymmetryFalsificationVerdict;
  let summary: string;
  if (insufficientSamples) {
    verdict = SYMMETRY_VERDICTS.INCONCLUSIVE_INSUFFICIENT_SAMPLES;
    summary = `Minimum slice sample < ${SYMMETRY_MIN_TRADES_PER_SLICE}; cannot confirm or falsify cross-cycle regime symmetry.`;
  } else if (checks.every((c) => c.passed)) {
    verdict = SYMMETRY_VERDICTS.SYMMETRIC_SUPPORTED;
    summary =
      'All 4 prior directional symmetry checks passed across IS Bull, Temporal OOS Bull, Holdout OOS Bull, and IS Non-Bull.';
  } else {
    verdict = SYMMETRY_VERDICTS.FALSIFIED_IS_OOS_DIVERGENCE;
    const failedIds = checks
      .filter((c) => !c.passed)
      .map((c) => c.checkId)
      .join(', ');
    summary = `Macro regime hypothesis falsified by prior symmetry check(s): ${failedIds}.`;
  }

  return {
    verdict,
    minTradesPerSlice: SYMMETRY_MIN_TRADES_PER_SLICE,
    sampleCounts,
    checks,
    summary,
  };
}

/**
 * 在 Phase 3 选优与 G1–G4 裁决完全冻结后，运行严格只读归因（表 6.1–6.3）。
 */
export function runPhase3ReadOnlyAttribution(
  seriesList: readonly DailySecuritySeries[],
  phase3Result: Phase3AblationAndValidationResult,
  options?: Phase3ReadOnlyAttributionOptions,
): Phase3AttributionReport {
  const slippageRatio =
    options?.slippageRatio ?? SECTOR_IGNITION_DEFAULT_SLIPPAGE_RATIO;
  const seedCashLi = options?.seedCashLi ?? SECTOR_IGNITION_SEED_CASH_LI;
  const feeConfig = options?.feeConfig;
  const marketRegimeByDate = options?.marketRegimeByDate;
  const portfolioSeedCashYuan =
    PORTFOLIO_REFERENCE_SLOTS * liToYuan(seedCashLi);

  const partitioned = partitionTrackGroups(seriesList);
  const runLockedPartition = (
    partitionSeries: readonly DailySecuritySeries[],
    evalStartDate: string,
    evalEndDate: string,
  ): PartitionExecutionRaw => {
    const calendar = buildPartitionCalendarIndex(
      partitionSeries,
      evalStartDate,
      evalEndDate,
    );
    const precomputedContexts = partitionSeries.map((series) =>
      buildPrecomputedSecurityContext(
        series,
        phase3Result.lockedEntryConfig,
        evalStartDate,
        evalEndDate,
        calendar.dayToIndex,
      ),
    );
    return executePartitionRaw({
      seriesList: partitionSeries,
      precomputedContexts,
      entryConfig: phase3Result.lockedEntryConfig,
      exitConfig: phase3Result.winningExitConfig,
      evalStartDate,
      evalEndDate,
      slippageRatio,
      seedCashLi,
      feeConfig,
      calendar,
      retainTradeRuns: false,
    });
  };

  const inSampleRaw = runLockedPartition(
    partitioned.inSampleSeries,
    phase3Result.inSampleStartDate,
    phase3Result.inSampleEndDate,
  );
  const temporalOosRaw = runLockedPartition(
    partitioned.allSeries,
    phase3Result.oosStartDate,
    phase3Result.endDate,
  );
  const holdoutOosRaw = runLockedPartition(
    partitioned.holdoutSeries,
    phase3Result.inSampleStartDate,
    phase3Result.endDate,
  );

  const annualPerformance = buildAnnualPerformanceTable({
    portfolioSeedCashYuan,
    inSampleTradingDays: inSampleRaw.tradingDays,
    inSampleDailyCompoundPnl: inSampleRaw.dailyCompoundPnl,
    inSampleDailySimplePnl: inSampleRaw.dailySimplePnl,
    inSampleTrades: inSampleRaw.trades,
    temporalOosTradingDays: temporalOosRaw.tradingDays,
    temporalOosDailyCompoundPnl: temporalOosRaw.dailyCompoundPnl,
    temporalOosDailySimplePnl: temporalOosRaw.dailySimplePnl,
    temporalOosTrades: temporalOosRaw.trades,
    marketRegimeByDate,
  });

  const exitReasonPartitions = buildExitReasonAttribution([
    {
      partition: ATTRIBUTION_PARTITION_LABELS.IS,
      trades: inSampleRaw.trades,
    },
    {
      partition: ATTRIBUTION_PARTITION_LABELS.TEMPORAL_OOS,
      trades: temporalOosRaw.trades,
    },
    {
      partition: ATTRIBUTION_PARTITION_LABELS.HOLDOUT_OOS,
      trades: holdoutOosRaw.trades,
    },
  ]);

  const otherBucketTotalCount = exitReasonPartitions.reduce(
    (sum, part) => sum + part.otherBucketCount,
    0,
  );

  let regimeComparisonRows: readonly RegimeSliceComparisonRow[] = [];
  let symmetryFalsification: SymmetryFalsificationSummary | undefined;
  if (marketRegimeByDate !== undefined) {
    regimeComparisonRows = buildRegimeSymmetricSlicing({
      partitioned,
      lockedEntryConfig: phase3Result.lockedEntryConfig,
      inSampleStartDate: phase3Result.inSampleStartDate,
      inSampleEndDate: phase3Result.inSampleEndDate,
      oosStartDate: phase3Result.oosStartDate,
      endDate: phase3Result.endDate,
      slippageRatio,
      seedCashLi,
      feeConfig,
      marketRegimeByDate,
    });
    symmetryFalsification = evaluateSymmetryFalsification(regimeComparisonRows);
  }

  return {
    schemaVersion: ATTRIBUTION_SCHEMA_VERSION,
    lockedEntryVariantId: phase3Result.lockedEntryConfig.variantId,
    winningExitVariantId: phase3Result.winningExitConfig.variantId,
    ...(options?.regimeMeta !== undefined
      ? { regimeMeta: options.regimeMeta }
      : {}),
    annualPerformance,
    exitReasonPartitions,
    otherBucketTotalCount,
    regimeComparisonRows,
    ...(symmetryFalsification !== undefined ? { symmetryFalsification } : {}),
  };
}
