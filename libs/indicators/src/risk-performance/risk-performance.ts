import pl from 'nodejs-polars';
import { IndicatorInputError } from '../errors';
import type {
  BatchDualPortfolioRiskInput,
  BatchDualPortfolioRiskResult,
  ClosedTradeInput,
  ComprehensiveRiskPerformanceResult,
  DailyReturnsSeriesResult,
  DrawdownSeriesResult,
  LiquidityDelayTradeInput,
  PerformanceSummaryOptions,
  PerformanceSummaryResult,
  PortfolioSharpeInput,
  SharpeRatioOptions,
} from './risk-performance.types';

export const DEFAULT_ANNUAL_RISK_FREE_RATE = 0.02;
export const DEFAULT_TRADING_DAYS_PER_YEAR = 250;
export const MAX_PROFIT_LOSS_RATIO_CAP = 999.0;
export const RATIO_ROUNDING_SCALE = 10000;
export const CALMAR_MIN_DRAWDOWN_EPSILON = 1e-4;
export const MAX_CALMAR_RATIO_CAP = 999.0;
export const DEFAULT_VAR_CONFIDENCE = 0.95;
export const MAX_OVERFITTING_RATIO_CAP = 999.0;
export const SORTINO_MIN_DOWNSIDE_EPSILON = 1e-12;
const SHARPE_MIN_STD_EPSILON = 1e-15;
const MIN_RETURN_SAMPLES_FOR_RATIO = 2;
const FLOAT64_ARRAY_TAG = 'Float64Array';
const VAR_95_QUANTILE = 0.05;
const VAR_99_QUANTILE = 0.01;

const COL_NAV = 'nav';
const COL_RET = 'ret';
const COL_PEAK = 'peak';
const COL_DD = 'dd';
const COL_MAX_DD = 'maxDd';
const COL_MEAN = 'mean';
const COL_STD = 'std';
const COL_DOWNSIDE_SQ_MEAN = 'downsideSqMean';
const COL_VID = 'vid';
const COL_C_NAV = 'cNav';
const COL_S_NAV = 'sNav';
const COL_C_RET = 'cRet';
const COL_S_RET = 'sRet';
const COL_HAS_C_NAV = 'hasCNav';
const COL_HAS_S_NAV = 'hasSNav';
const COL_HAS_C_RET = 'hasCRet';
const COL_HAS_S_RET = 'hasSRet';
const COL_C_DD = 'cDd';
const COL_S_DD = 'sDd';
const COL_C_MAX_DD = 'cMaxDd';
const COL_S_MAX_DD = 'sMaxDd';
const COL_C_MEAN = 'cMean';
const COL_C_STD = 'cStd';
const COL_C_DOWN = 'cDown';
const COL_S_MEAN = 'sMean';
const COL_S_STD = 'sStd';
const COL_S_DOWN = 'sDown';
const COL_PNL = 'pnl';
const COL_WIN_COUNT = 'winCount';
const COL_WIN_TOTAL = 'winTotal';
const COL_LOSS_TOTAL = 'lossTotal';
const COL_CVAR = 'cvar';
const COL_CVAR_95 = 'cvar95';
const COL_CVAR_99 = 'cvar99';
const COL_Q05 = 'q05';
const COL_Q01 = 'q01';
const COL_IS_UNDERWATER = 'is_underwater';
const COL_RUN_GROUP = 'run_group';
const COL_RUN_LEN = 'run_len';
const COL_MAX_LEN = 'max_len';
const COL_SLIPPAGE = 'slippage';
const COL_TOTAL = 'total';
const COL_VAR = 'var';
const COL_PORTFOLIO_RET = 'portfolio_ret';

/**
 * 基于 Rust nodejs-polars 向量化计算每日收益率时序。
 * 遵循 double-track / series 规范：begIndex = 1，对齐 out[i] === in[i + 1]。
 */
export function computeDailyReturns(
  navSeries: readonly number[],
): DailyReturnsSeriesResult {
  const len = navSeries.length;
  if (len < 2) {
    return {
      begIndex: len,
      returns: [],
    };
  }

  const s = pl.Series(COL_NAV, navSeries as any).cast(pl.Float64);
  const df = pl.DataFrame({ [COL_NAV]: s });
  const prevExpr = pl.col(COL_NAV).shift(1);
  const retExpr = pl
    .when(prevExpr.gt(0))
    .then(pl.col(COL_NAV).sub(prevExpr).div(prevExpr))
    .otherwise(pl.lit(0.0));

  const res = df.select(retExpr.alias(COL_RET));
  const returns = (res.getColumn(COL_RET).toArray() as (number | null)[]).slice(
    1,
  ) as number[];

  return {
    begIndex: 1,
    returns,
  };
}

/**
 * 计算动态回撤时序与历史最大回撤（Max Drawdown）。
 * 严格使用 Rust Polars cumMax 向量化计算，严禁 JS 循环。
 */
export function computeDrawdownSeries(
  navSeries: readonly number[],
): DrawdownSeriesResult {
  const len = navSeries.length;
  if (len === 0) {
    return {
      maxDrawdown: 0,
      peakSeries: [],
      drawdownSeries: [],
    };
  }

  const s = pl.Series(COL_NAV, navSeries as any).cast(pl.Float64);
  const df = pl.DataFrame({ [COL_NAV]: s });
  const peakExpr = pl.col(COL_NAV).cumMax();
  const ddExpr = pl
    .when(peakExpr.gt(0))
    .then(peakExpr.sub(pl.col(COL_NAV)).div(peakExpr))
    .otherwise(pl.lit(0.0));

  const res = df.select(
    peakExpr.alias(COL_PEAK),
    ddExpr.alias(COL_DD),
    ddExpr.max().alias(COL_MAX_DD),
  );

  const peaks = res.getColumn(COL_PEAK).toArray() as number[];
  const dds = res.getColumn(COL_DD).toArray() as number[];
  const maxDd = (res.getColumn(COL_MAX_DD).get(0) as number) ?? 0;

  return {
    maxDrawdown: Math.max(0, maxDd),
    peakSeries: peaks,
    drawdownSeries: dds,
  };
}

function toFloat64Series(
  name: string,
  values: readonly number[] | Float64Array,
): pl.Series {
  if (
    ArrayBuffer.isView(values) &&
    values.constructor.name === FLOAT64_ARRAY_TAG
  ) {
    return pl.Series(name, values as unknown as number[]);
  }
  return pl.Series(name, Float64Array.from(values) as unknown as number[]);
}

function finalizeSharpeRatio(
  mean: number | null,
  std: number | null,
  dailyRf: number,
  sqrtTradingDays: number,
): number {
  if (
    mean === null ||
    std === null ||
    !Number.isFinite(mean) ||
    !Number.isFinite(std) ||
    std <= SHARPE_MIN_STD_EPSILON
  ) {
    return 0;
  }
  const sharpe = ((mean - dailyRf) / std) * sqrtTradingDays;
  return Math.round(sharpe * RATIO_ROUNDING_SCALE) / RATIO_ROUNDING_SCALE;
}

function finalizeSortinoRatio(
  meanRet: number | null,
  downsideSqMean: number | null,
  dailyRf: number,
  sqrtTradingDays: number,
): number {
  if (meanRet === null || downsideSqMean === null) {
    return 0;
  }
  const downsideDev = Math.sqrt(Math.max(0, downsideSqMean));
  if (!Number.isFinite(meanRet) || !Number.isFinite(downsideDev)) {
    return 0;
  }
  if (downsideDev < SORTINO_MIN_DOWNSIDE_EPSILON) {
    return meanRet > dailyRf ? MAX_CALMAR_RATIO_CAP : 0;
  }
  const raw = ((meanRet - dailyRf) / downsideDev) * sqrtTradingDays;
  const clamped = Math.max(
    -MAX_CALMAR_RATIO_CAP,
    Math.min(MAX_CALMAR_RATIO_CAP, raw),
  );
  return Math.round(clamped * RATIO_ROUNDING_SCALE) / RATIO_ROUNDING_SCALE;
}

function createZeroBatchRiskResult(): BatchDualPortfolioRiskResult {
  return {
    compoundMaxDrawdown: 0,
    compoundSharpe: 0,
    compoundSortino: 0,
    simpleMaxDrawdown: 0,
    simpleSharpe: 0,
    simpleSortino: 0,
  };
}

/**
 * 计算历史最大回撤（Max Drawdown 标量）。
 * 直接在 Polars 标量聚合提取，不反序列化中间 peak/drawdown 数组。
 */
export function computeMaxDrawdown(
  navSeries: readonly number[] | Float64Array,
): number {
  const len = navSeries.length;
  if (len === 0) {
    return 0;
  }

  const s = toFloat64Series(COL_NAV, navSeries);
  const df = pl.DataFrame({ [COL_NAV]: s });
  const peakExpr = pl.col(COL_NAV).cumMax();
  const ddExpr = pl
    .when(peakExpr.gt(0))
    .then(peakExpr.sub(pl.col(COL_NAV)).div(peakExpr))
    .otherwise(pl.lit(0.0));

  const res = df.select(ddExpr.max().alias(COL_MAX_DD));
  const maxDd = (res.getColumn(COL_MAX_DD).get(0) as number) ?? 0;
  return Math.max(0, maxDd);
}

/**
 * 基于 Rust nodejs-polars 统计矩计算年化夏普比率（Annualized Sharpe Ratio）。
 */
export function computeSharpeRatio(
  dailyReturns: readonly number[] | Float64Array,
  options?: SharpeRatioOptions,
): number {
  const len = dailyReturns.length;
  if (len < MIN_RETURN_SAMPLES_FOR_RATIO) return 0;

  const annualRiskFreeRate =
    options?.annualRiskFreeRate ?? DEFAULT_ANNUAL_RISK_FREE_RATE;
  const tradingDaysPerYear =
    options?.tradingDaysPerYear ?? DEFAULT_TRADING_DAYS_PER_YEAR;

  const dailyRf = annualRiskFreeRate / tradingDaysPerYear;

  const s = toFloat64Series(COL_RET, dailyReturns);
  const df = pl.DataFrame({ [COL_RET]: s });

  const agg = df.select(
    pl.col(COL_RET).mean().alias(COL_MEAN),
    pl.col(COL_RET).std().alias(COL_STD),
  );

  const mean = agg.getColumn(COL_MEAN).get(0) as number | null;
  const std = agg.getColumn(COL_STD).get(0) as number | null;
  return finalizeSharpeRatio(mean, std, dailyRf, Math.sqrt(tradingDaysPerYear));
}

/**
 * 基于 Rust nodejs-polars 向量化计算年化索提诺比率（Annualized Sortino Ratio）。
 * 使用全样本长度 N 下的目标下行半方差均值 mean(max(0, rf - r)^2) 开方。
 */
export function computeSortinoRatio(
  dailyReturns: readonly number[] | Float64Array,
  options?: SharpeRatioOptions,
): number {
  if (dailyReturns.length < MIN_RETURN_SAMPLES_FOR_RATIO) return 0;

  const annualRiskFreeRate =
    options?.annualRiskFreeRate ?? DEFAULT_ANNUAL_RISK_FREE_RATE;
  const tradingDaysPerYear =
    options?.tradingDaysPerYear ?? DEFAULT_TRADING_DAYS_PER_YEAR;
  const dailyRf = annualRiskFreeRate / tradingDaysPerYear;

  const s = toFloat64Series(COL_RET, dailyReturns);
  const df = pl.DataFrame({ [COL_RET]: s });

  const agg = df.select(
    pl.col(COL_RET).mean().alias(COL_MEAN),
    pl
      .when(pl.col(COL_RET).lt(dailyRf))
      .then(pl.col(COL_RET).sub(dailyRf).pow(2))
      .otherwise(pl.lit(0))
      .mean()
      .alias(COL_DOWNSIDE_SQ_MEAN),
  );

  const meanRet = agg.getColumn(COL_MEAN).get(0) as number | null;
  const downsideSqMean = agg.getColumn(COL_DOWNSIDE_SQ_MEAN).get(0) as
    | number
    | null;
  return finalizeSortinoRatio(
    meanRet,
    downsideSqMean,
    dailyRf,
    Math.sqrt(tradingDaysPerYear),
  );
}

/**
 * 批量堆叠计算多组组合的复利 + 单利 MaxDrawdown / Sharpe / Sortino。
 * 全部序列一次堆叠入单张 Polars DataFrame 经 `groupBy('vid').agg(...)` 求解，
 * 按 `vid` 映射回原入参顺序，并零泄漏 Polars 类型。
 */
export function computeBatchDualPortfolioRiskMetrics(
  items: readonly BatchDualPortfolioRiskInput[],
  options?: SharpeRatioOptions,
): BatchDualPortfolioRiskResult[] {
  if (items.length === 0) {
    return [];
  }

  const results: BatchDualPortfolioRiskResult[] = items.map(() =>
    createZeroBatchRiskResult(),
  );
  const annualRiskFreeRate =
    options?.annualRiskFreeRate ?? DEFAULT_ANNUAL_RISK_FREE_RATE;
  const tradingDaysPerYear =
    options?.tradingDaysPerYear ?? DEFAULT_TRADING_DAYS_PER_YEAR;
  const dailyRf = annualRiskFreeRate / tradingDaysPerYear;
  const sqrtTradingDays = Math.sqrt(tradingDaysPerYear);

  let totalRows = 0;
  for (const item of items) {
    totalRows += Math.max(
      item.compoundNavSeries.length,
      item.simpleNavSeries.length,
      item.compoundDailyReturns.length,
      item.simpleDailyReturns.length,
    );
  }
  if (totalRows === 0) {
    return results;
  }

  const vid = new Int32Array(totalRows);
  const cNav = new Float64Array(totalRows);
  const sNav = new Float64Array(totalRows);
  const cRet = new Float64Array(totalRows);
  const sRet = new Float64Array(totalRows);
  const hasCNav = new Uint8Array(totalRows);
  const hasSNav = new Uint8Array(totalRows);
  const hasCRet = new Uint8Array(totalRows);
  const hasSRet = new Uint8Array(totalRows);

  let offset = 0;
  for (let v = 0; v < items.length; v += 1) {
    const item = items[v];
    const nLen = Math.max(
      item.compoundNavSeries.length,
      item.simpleNavSeries.length,
      item.compoundDailyReturns.length,
      item.simpleDailyReturns.length,
    );
    if (nLen === 0) {
      continue;
    }
    vid.fill(v, offset, offset + nLen);
    cNav.set(item.compoundNavSeries, offset);
    sNav.set(item.simpleNavSeries, offset);
    cRet.set(item.compoundDailyReturns, offset);
    sRet.set(item.simpleDailyReturns, offset);
    hasCNav.fill(1, offset, offset + item.compoundNavSeries.length);
    hasSNav.fill(1, offset, offset + item.simpleNavSeries.length);
    hasCRet.fill(1, offset, offset + item.compoundDailyReturns.length);
    hasSRet.fill(1, offset, offset + item.simpleDailyReturns.length);
    offset += nLen;
  }

  const df = pl.DataFrame({
    [COL_VID]: pl.Series(COL_VID, vid as unknown as number[]),
    [COL_C_NAV]: pl.Series(COL_C_NAV, cNav as unknown as number[]),
    [COL_S_NAV]: pl.Series(COL_S_NAV, sNav as unknown as number[]),
    [COL_C_RET]: pl.Series(COL_C_RET, cRet as unknown as number[]),
    [COL_S_RET]: pl.Series(COL_S_RET, sRet as unknown as number[]),
    [COL_HAS_C_NAV]: pl.Series(COL_HAS_C_NAV, hasCNav as unknown as number[]),
    [COL_HAS_S_NAV]: pl.Series(COL_HAS_S_NAV, hasSNav as unknown as number[]),
    [COL_HAS_C_RET]: pl.Series(COL_HAS_C_RET, hasCRet as unknown as number[]),
    [COL_HAS_S_RET]: pl.Series(COL_HAS_S_RET, hasSRet as unknown as number[]),
  });

  const hasCNavBool = pl.col(COL_HAS_C_NAV).eq(1);
  const hasSNavBool = pl.col(COL_HAS_S_NAV).eq(1);
  const hasCRetBool = pl.col(COL_HAS_C_RET).eq(1);
  const hasSRetBool = pl.col(COL_HAS_S_RET).eq(1);

  const cNavMasked = pl
    .when(hasCNavBool)
    .then(pl.col(COL_C_NAV))
    .otherwise(pl.lit(null).cast(pl.Float64));
  const sNavMasked = pl
    .when(hasSNavBool)
    .then(pl.col(COL_S_NAV))
    .otherwise(pl.lit(null).cast(pl.Float64));

  const cPeak = cNavMasked.cumMax().over(COL_VID);
  const sPeak = sNavMasked.cumMax().over(COL_VID);

  const cDdExpr = pl
    .when(hasCNavBool.and(cPeak.gt(0)))
    .then(cPeak.sub(pl.col(COL_C_NAV)).div(cPeak))
    .otherwise(pl.lit(0.0));
  const sDdExpr = pl
    .when(hasSNavBool.and(sPeak.gt(0)))
    .then(sPeak.sub(pl.col(COL_S_NAV)).div(sPeak))
    .otherwise(pl.lit(0.0));

  const cRetFiltered = pl.col(COL_C_RET).filter(hasCRetBool);
  const sRetFiltered = pl.col(COL_S_RET).filter(hasSRetBool);

  const agg = df
    .withColumns(cDdExpr.alias(COL_C_DD), sDdExpr.alias(COL_S_DD))
    .groupBy(COL_VID)
    .agg(
      pl.col(COL_C_DD).filter(hasCNavBool).max().alias(COL_C_MAX_DD),
      pl.col(COL_S_DD).filter(hasSNavBool).max().alias(COL_S_MAX_DD),
      cRetFiltered.mean().alias(COL_C_MEAN),
      cRetFiltered.std().alias(COL_C_STD),
      pl
        .when(cRetFiltered.lt(dailyRf))
        .then(cRetFiltered.sub(dailyRf).pow(2))
        .otherwise(pl.lit(0.0))
        .mean()
        .alias(COL_C_DOWN),
      sRetFiltered.mean().alias(COL_S_MEAN),
      sRetFiltered.std().alias(COL_S_STD),
      pl
        .when(sRetFiltered.lt(dailyRf))
        .then(sRetFiltered.sub(dailyRf).pow(2))
        .otherwise(pl.lit(0.0))
        .mean()
        .alias(COL_S_DOWN),
    );

  const outVid = agg.getColumn(COL_VID).toArray() as number[];
  const outCMaxDd = agg.getColumn(COL_C_MAX_DD).toArray() as (number | null)[];
  const outSMaxDd = agg.getColumn(COL_S_MAX_DD).toArray() as (number | null)[];
  const outCMean = agg.getColumn(COL_C_MEAN).toArray() as (number | null)[];
  const outCStd = agg.getColumn(COL_C_STD).toArray() as (number | null)[];
  const outCDown = agg.getColumn(COL_C_DOWN).toArray() as (number | null)[];
  const outSMean = agg.getColumn(COL_S_MEAN).toArray() as (number | null)[];
  const outSStd = agg.getColumn(COL_S_STD).toArray() as (number | null)[];
  const outSDown = agg.getColumn(COL_S_DOWN).toArray() as (number | null)[];

  for (let r = 0; r < outVid.length; r += 1) {
    const idx = outVid[r];
    const item = items[idx];
    const hasCompRet =
      item.compoundDailyReturns.length >= MIN_RETURN_SAMPLES_FOR_RATIO;
    const hasSimpRet =
      item.simpleDailyReturns.length >= MIN_RETURN_SAMPLES_FOR_RATIO;

    results[idx] = {
      compoundMaxDrawdown:
        item.compoundNavSeries.length > 0 ? Math.max(0, outCMaxDd[r] ?? 0) : 0,
      compoundSharpe: hasCompRet
        ? finalizeSharpeRatio(outCMean[r], outCStd[r], dailyRf, sqrtTradingDays)
        : 0,
      compoundSortino: hasCompRet
        ? finalizeSortinoRatio(
            outCMean[r],
            outCDown[r],
            dailyRf,
            sqrtTradingDays,
          )
        : 0,
      simpleMaxDrawdown:
        item.simpleNavSeries.length > 0 ? Math.max(0, outSMaxDd[r] ?? 0) : 0,
      simpleSharpe: hasSimpRet
        ? finalizeSharpeRatio(outSMean[r], outSStd[r], dailyRf, sqrtTradingDays)
        : 0,
      simpleSortino: hasSimpRet
        ? finalizeSortinoRatio(
            outSMean[r],
            outSDown[r],
            dailyRf,
            sqrtTradingDays,
          )
        : 0,
    };
  }

  return results;
}

/**
 * 计算多品种等权组合的年化综合夏普比率（协方差口径）。
 *
 * 数学等价性：等权组合收益 r_p(t) = (1/N)·Σr_i(t) 的样本方差（ddof=1）
 * 恒等于 w'Σw（w = (1/N)·**1**，Σ 为日收益协方差矩阵），故对组合序列
 * 直接求 mean/std 与显式协方差矩阵合成严格等价，且规避 pairwise 协方差
 * 在日期错位下的非正定风险。
 *
 * 契约：所有序列等长、无 null（调用方保证按同一日期轴对齐且缺失日 0 填充）。
 * rf/年化/rounding 全部继承 computeSharpeRatio 约定；N=1 时退化为单序列夏普。
 */
export function computePortfolioSharpeRatio(
  series: readonly PortfolioSharpeInput[],
  options?: SharpeRatioOptions,
): number {
  const count = series.length;
  if (count === 0) return 0;

  const length = series[0].returns.length;
  if (length < 2) return 0;

  for (const item of series) {
    if (item.returns.length !== length) {
      throw new IndicatorInputError(
        `portfolio series "${item.securityCode}" length ${item.returns.length} != ${length}`,
      );
    }
  }

  const columns = series.map((item) =>
    pl
      .Series(item.securityCode, item.returns as unknown as number[])
      .cast(pl.Float64),
  );
  const df = pl.DataFrame(columns);
  const portfolioExpr = pl
    .sumHorizontal(columns.map((col) => pl.col(col.name)))
    .div(count)
    .alias(COL_PORTFOLIO_RET);

  const res = df.select(portfolioExpr);
  const portfolioReturns = res
    .getColumn(COL_PORTFOLIO_RET)
    .toArray() as number[];
  return computeSharpeRatio(portfolioReturns, options);
}

/**
 * 计算卡玛比率（Calmar Ratio = 年化收益率 / 最大回撤）。
 */
export function computeCalmarRatio(
  annualizedReturn: number,
  maxDrawdown: number,
): number {
  const safeDrawdown = Math.max(maxDrawdown, 0);
  if (safeDrawdown < CALMAR_MIN_DRAWDOWN_EPSILON) {
    return annualizedReturn > 0 ? MAX_CALMAR_RATIO_CAP : 0;
  }

  const calmar = annualizedReturn / safeDrawdown;
  const clamped = Math.max(
    -MAX_CALMAR_RATIO_CAP,
    Math.min(MAX_CALMAR_RATIO_CAP, calmar),
  );
  return Math.round(clamped * RATIO_ROUNDING_SCALE) / RATIO_ROUNDING_SCALE;
}

/**
 * 汇总计算常规量化回测绩效指标。
 */
export function computePerformanceSummary(
  navSeries: readonly number[],
  closedTrades: readonly ClosedTradeInput[],
  options?: PerformanceSummaryOptions,
): PerformanceSummaryResult {
  const len = navSeries.length;
  if (len === 0) {
    return {
      totalReturn: 0,
      annualizedReturn: 0,
      maxDrawdown: 0,
      sharpeRatio: 0,
      calmarRatio: 0,
      winRate: 0,
      profitLossRatio: 0,
      tradeCount: 0,
    };
  }

  const initialNav =
    options?.initialCash && options.initialCash > 0
      ? options.initialCash
      : navSeries[0];
  const finalNav = navSeries[len - 1];

  const totalReturn = initialNav > 0 ? (finalNav - initialNav) / initialNav : 0;

  const tradingDaysPerYear =
    options?.tradingDaysPerYear ?? DEFAULT_TRADING_DAYS_PER_YEAR;

  let annualizedReturn = 0;
  if (len > 1 && totalReturn > -1.0) {
    const years = (len - 1) / tradingDaysPerYear;
    if (years > 0) {
      annualizedReturn = Math.pow(1.0 + totalReturn, 1.0 / years) - 1.0;
    }
  }

  const { returns: dailyReturns } = computeDailyReturns(navSeries);
  const maxDrawdown = computeMaxDrawdown(navSeries);
  const sharpeRatio = computeSharpeRatio(dailyReturns, options);
  const calmarRatio = computeCalmarRatio(annualizedReturn, maxDrawdown);

  let winRate = 0;
  let profitLossRatio = 0;
  const tradeCount = closedTrades.length;

  if (tradeCount > 0) {
    const pnlSeries = pl
      .Series(
        COL_PNL,
        closedTrades.map((t) => t.realizedPnl),
      )
      .cast(pl.Float64);
    const tradeDf = pl.DataFrame({ [COL_PNL]: pnlSeries });

    const winTradesExpr = pl.col(COL_PNL).filter(pl.col(COL_PNL).gt(0)).count();
    const winSumExpr = pl.col(COL_PNL).filter(pl.col(COL_PNL).gt(0)).sum();
    const lossSumExpr = pl.col(COL_PNL).filter(pl.col(COL_PNL).lt(0)).sum();

    const stats = tradeDf.select(
      winTradesExpr.alias(COL_WIN_COUNT),
      winSumExpr.alias(COL_WIN_TOTAL),
      lossSumExpr.alias(COL_LOSS_TOTAL),
    );

    const winCount = (stats.getColumn(COL_WIN_COUNT).get(0) as number) ?? 0;
    const winTotal = (stats.getColumn(COL_WIN_TOTAL).get(0) as number) ?? 0;
    const lossTotal = (stats.getColumn(COL_LOSS_TOTAL).get(0) as number) ?? 0;

    winRate =
      Math.round((winCount / tradeCount) * RATIO_ROUNDING_SCALE) /
      RATIO_ROUNDING_SCALE;

    const absLoss = Math.abs(lossTotal);
    if (absLoss > 0) {
      const plRatio = winTotal / absLoss;
      profitLossRatio =
        Math.round(
          Math.min(MAX_PROFIT_LOSS_RATIO_CAP, plRatio) * RATIO_ROUNDING_SCALE,
        ) / RATIO_ROUNDING_SCALE;
    } else {
      profitLossRatio = winTotal > 0 ? MAX_PROFIT_LOSS_RATIO_CAP : 0;
    }
  }

  return {
    totalReturn:
      Math.round(totalReturn * RATIO_ROUNDING_SCALE) / RATIO_ROUNDING_SCALE,
    annualizedReturn:
      Math.round(annualizedReturn * RATIO_ROUNDING_SCALE) /
      RATIO_ROUNDING_SCALE,
    maxDrawdown:
      Math.round(maxDrawdown * RATIO_ROUNDING_SCALE) / RATIO_ROUNDING_SCALE,
    sharpeRatio,
    calmarRatio,
    winRate,
    profitLossRatio,
    tradeCount,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 极端事件压力与防过拟合风险算子 (Stress Testing & Tail Risk Metrics)
// ─────────────────────────────────────────────────────────────────────────────

/**
 * 基于 Rust nodejs-polars 向量化计算日度历史在险价值 (Value at Risk, VaR)。
 * 返回负数或 0（表示损失比例，例如 -0.035 代表 3.5% 损失）。
 *
 * @param dailyReturns 日度收益率时序
 * @param confidence 置信度，默认 0.95 (支持 0.90 ~ 0.999)
 */
export function computeValueAtRisk(
  dailyReturns: readonly number[],
  confidence: number = DEFAULT_VAR_CONFIDENCE,
): number {
  if (confidence <= 0 || confidence >= 1) {
    throw new IndicatorInputError(
      `confidence must be in (0, 1), got ${confidence}`,
    );
  }
  const len = dailyReturns.length;
  if (len === 0) return 0;

  const s = pl.Series(COL_RET, dailyReturns as any).cast(pl.Float64);
  const df = pl.DataFrame({ [COL_RET]: s });

  const q = 1 - confidence;
  const quantileRes = df.select(pl.col(COL_RET).quantile(q).alias(COL_VAR));
  const varValue = (quantileRes.getColumn(COL_VAR).get(0) as number) ?? 0;

  // 在险价值通常表达为损失下限分位数，若分位数为正（极佳单边市场），损失下限为 0
  const lossVaR = Math.min(0, varValue);
  return Math.round(lossVaR * RATIO_ROUNDING_SCALE) / RATIO_ROUNDING_SCALE;
}

/**
 * 计算条件在险价值 (Conditional VaR / Expected Shortfall, CVaR)。
 * 衡量低于或等于 VaR 阈值情况下的期望极端损失。
 */
export function computeConditionalVaR(
  dailyReturns: readonly number[],
  confidence: number = DEFAULT_VAR_CONFIDENCE,
): number {
  const len = dailyReturns.length;
  if (len === 0) return 0;

  const varThreshold = computeValueAtRisk(dailyReturns, confidence);
  if (varThreshold >= 0) return 0;

  const s = pl.Series(COL_RET, dailyReturns as any).cast(pl.Float64);
  const df = pl.DataFrame({ [COL_RET]: s });

  const cvarRes = df
    .filter(pl.col(COL_RET).ltEq(varThreshold))
    .select(pl.col(COL_RET).mean().alias(COL_CVAR));

  const cvarValue = (cvarRes.getColumn(COL_CVAR).get(0) as number) ?? 0;
  return (
    Math.round(Math.min(0, cvarValue) * RATIO_ROUNDING_SCALE) /
    RATIO_ROUNDING_SCALE
  );
}

/**
 * 计算策略处于历史回撤状态的最长连续交易日数 (Underwater Duration)。
 * 严格使用 Rust Polars cumMax + cumSum + groupBy 向量化统计连续回撤游程长度，严禁 JS 命令式循环。
 */
export function computeUnderwaterDuration(
  navSeries: readonly number[],
): number {
  const len = navSeries.length;
  if (len <= 1) return 0;

  const s = pl.Series(COL_NAV, navSeries as any).cast(pl.Float64);
  const df = pl.DataFrame({ [COL_NAV]: s });

  const peakExpr = pl.col(COL_NAV).cumMax();
  // is_underwater: 净值严格小于历史峰值
  const isUnderwaterExpr = pl.col(COL_NAV).lt(peakExpr);

  const annotatedDf = df.select(isUnderwaterExpr.alias(COL_IS_UNDERWATER));

  // shift(1) 对齐判断跳变点，使用 cumSum 向量化分配连续状态游程分组 ID
  const prevExpr = pl.col(COL_IS_UNDERWATER).shift(1).fillNull(pl.lit(false));
  const changeExpr = pl.col(COL_IS_UNDERWATER).neq(prevExpr);
  const runGroupExpr = changeExpr.cumSum().alias(COL_RUN_GROUP);

  const groupedDf = annotatedDf.withColumns(runGroupExpr);

  // 过滤出处于 underwater 状态的分组，统计各分组条目计数，取最大值
  const underwaterRuns = groupedDf
    .filter(pl.col(COL_IS_UNDERWATER).eq(true))
    .groupBy(COL_RUN_GROUP)
    .agg(pl.col(COL_IS_UNDERWATER).count().alias(COL_RUN_LEN));

  if (underwaterRuns.height === 0) {
    return 0;
  }

  const maxLenRes = underwaterRuns.select(
    pl.col(COL_RUN_LEN).max().alias(COL_MAX_LEN),
  );
  return (maxLenRes.getColumn(COL_MAX_LEN).get(0) as number) ?? 0;
}

/**
 * 计算挂单因跌停或流动性枯竭处于 BLOCKED 状态顺延执行而带来的额外滑点惩罚总额。
 */
export function computeLiquidityDelayPenalty(
  trades: readonly LiquidityDelayTradeInput[],
): number {
  if (trades.length === 0) return 0;

  const delayedTrades = trades.filter((t) => t.isBlockedDelayed === true);
  if (delayedTrades.length === 0) return 0;

  const s = pl
    .Series(
      COL_SLIPPAGE,
      delayedTrades.map((t) => Math.max(0, t.slippageLoss ?? 0)),
    )
    .cast(pl.Float64);
  const df = pl.DataFrame({ [COL_SLIPPAGE]: s });

  const totalLoss =
    (df
      .select(pl.col(COL_SLIPPAGE).sum().alias(COL_TOTAL))
      .getColumn(COL_TOTAL)
      .get(0) as number) ?? 0;

  return Math.round(totalLoss * 100) / 100;
}

/**
 * 计算样本外夏普衰减比率 (Overfitting Ratio = OOS Sharpe / IS Sharpe)。
 * 大于等于 1.0 表明样本外表现稳定；衰减低于 0.5 提示过拟合风险。
 */
export function computeOverfittingRatio(
  trainSharpe: number,
  testSharpe: number,
): number {
  if (
    trainSharpe <= 0 ||
    Number.isNaN(trainSharpe) ||
    !Number.isFinite(trainSharpe)
  ) {
    return 0;
  }
  if (testSharpe <= 0 || Number.isNaN(testSharpe)) {
    return 0;
  }

  const ratio = testSharpe / trainSharpe;
  const clamped = Math.min(MAX_OVERFITTING_RATIO_CAP, Math.max(0, ratio));
  return Math.round(clamped * RATIO_ROUNDING_SCALE) / RATIO_ROUNDING_SCALE;
}

/**
 * 汇总计算常规绩效与极端压力风险全景指标报告（一条龙输出）。
 * 融合为 2 个 Polars 计划（1 个 NAV/收益/尾部风险/水下期计划 + 1 个闭环交易/滑点计划），
 * 并透传可复用的日度收益率序列以消除下游重复计算。
 */
export function computeComprehensiveRiskPerformance(
  navSeries: readonly number[],
  closedTrades: readonly ClosedTradeInput[],
  options?: PerformanceSummaryOptions,
): ComprehensiveRiskPerformanceResult {
  const len = navSeries.length;
  if (len === 0) {
    return {
      totalReturn: 0,
      annualizedReturn: 0,
      maxDrawdown: 0,
      sharpeRatio: 0,
      calmarRatio: 0,
      winRate: 0,
      profitLossRatio: 0,
      tradeCount: 0,
      var95: 0,
      var99: 0,
      cvar95: 0,
      cvar99: 0,
      maxUnderwaterDuration: 0,
      totalLiquidityDelayPenalty:
        closedTrades.length > 0
          ? computeLiquidityDelayPenalty(closedTrades)
          : 0,
      dailyReturns: [],
    };
  }

  const initialNav =
    options?.initialCash && options.initialCash > 0
      ? options.initialCash
      : navSeries[0];
  const finalNav = navSeries[len - 1];
  const totalReturn = initialNav > 0 ? (finalNav - initialNav) / initialNav : 0;

  const tradingDaysPerYear =
    options?.tradingDaysPerYear ?? DEFAULT_TRADING_DAYS_PER_YEAR;
  const annualRiskFreeRate =
    options?.annualRiskFreeRate ?? DEFAULT_ANNUAL_RISK_FREE_RATE;
  const dailyRf = annualRiskFreeRate / tradingDaysPerYear;

  let annualizedReturn = 0;
  if (len > 1 && totalReturn > -1.0) {
    const years = (len - 1) / tradingDaysPerYear;
    if (years > 0) {
      annualizedReturn = Math.pow(1.0 + totalReturn, 1.0 / years) - 1.0;
    }
  }

  // Plan 1: NAV / Daily Returns / Drawdown / Sharpe / VaR / CVaR / Underwater Duration
  let rawMaxDrawdown = 0;
  let sharpeRatio = 0;
  let var95 = 0;
  let var99 = 0;
  let cvar95 = 0;
  let cvar99 = 0;
  let maxUnderwaterDuration = 0;
  let dailyReturns: number[] = [];

  if (len >= MIN_RETURN_SAMPLES_FOR_RATIO) {
    const retCount = len - 1;
    const navDf = pl.DataFrame({
      [COL_NAV]: toFloat64Series(COL_NAV, navSeries),
    });
    const prevExpr = pl.col(COL_NAV).shift(1);
    const retExpr = pl
      .when(prevExpr.gt(0))
      .then(pl.col(COL_NAV).sub(prevExpr).div(prevExpr))
      .otherwise(pl.lit(0.0));
    const peakExpr = pl.col(COL_NAV).cumMax();
    const ddExpr = pl
      .when(peakExpr.gt(0))
      .then(peakExpr.sub(pl.col(COL_NAV)).div(peakExpr))
      .otherwise(pl.lit(0.0));
    const isUnderwaterExpr = pl.col(COL_NAV).lt(peakExpr);

    const annotatedNavDf = navDf.withColumns(
      retExpr.alias(COL_RET),
      ddExpr.alias(COL_DD),
      isUnderwaterExpr.alias(COL_IS_UNDERWATER),
    );

    const retSlice = pl.col(COL_RET).slice(1, retCount);
    const agg = annotatedNavDf.select(
      pl.col(COL_DD).max().alias(COL_MAX_DD),
      retSlice.mean().alias(COL_MEAN),
      retSlice.std().alias(COL_STD),
      retSlice.quantile(VAR_95_QUANTILE).alias(COL_Q05),
      retSlice.quantile(VAR_99_QUANTILE).alias(COL_Q01),
    );

    rawMaxDrawdown = Math.max(
      0,
      (agg.getColumn(COL_MAX_DD).get(0) as number) ?? 0,
    );
    const mean = agg.getColumn(COL_MEAN).get(0) as number | null;
    const std = agg.getColumn(COL_STD).get(0) as number | null;
    const q05 = (agg.getColumn(COL_Q05).get(0) as number) ?? 0;
    const q01 = (agg.getColumn(COL_Q01).get(0) as number) ?? 0;

    var95 =
      Math.round(Math.min(0, q05) * RATIO_ROUNDING_SCALE) /
      RATIO_ROUNDING_SCALE;
    var99 =
      Math.round(Math.min(0, q01) * RATIO_ROUNDING_SCALE) /
      RATIO_ROUNDING_SCALE;

    dailyReturns = annotatedNavDf
      .getColumn(COL_RET)
      .slice(1, retCount)
      .toArray() as number[];

    if (dailyReturns.length >= MIN_RETURN_SAMPLES_FOR_RATIO) {
      sharpeRatio = finalizeSharpeRatio(
        mean,
        std,
        dailyRf,
        Math.sqrt(tradingDaysPerYear),
      );
    }

    if (var95 < 0 || var99 < 0) {
      const cvarRes = annotatedNavDf
        .slice(1, retCount)
        .select(
          pl
            .col(COL_RET)
            .filter(pl.col(COL_RET).ltEq(var95))
            .mean()
            .alias(COL_CVAR_95),
          pl
            .col(COL_RET)
            .filter(pl.col(COL_RET).ltEq(var99))
            .mean()
            .alias(COL_CVAR_99),
        );
      if (var95 < 0) {
        const rawCvar95 =
          (cvarRes.getColumn(COL_CVAR_95).get(0) as number) ?? 0;
        cvar95 =
          Math.round(Math.min(0, rawCvar95) * RATIO_ROUNDING_SCALE) /
          RATIO_ROUNDING_SCALE;
      }
      if (var99 < 0) {
        const rawCvar99 =
          (cvarRes.getColumn(COL_CVAR_99).get(0) as number) ?? 0;
        cvar99 =
          Math.round(Math.min(0, rawCvar99) * RATIO_ROUNDING_SCALE) /
          RATIO_ROUNDING_SCALE;
      }
    }

    const underwaterRuns = annotatedNavDf
      .withColumns(
        pl
          .col(COL_IS_UNDERWATER)
          .neq(pl.col(COL_IS_UNDERWATER).shift(1).fillNull(pl.lit(false)))
          .cumSum()
          .alias(COL_RUN_GROUP),
      )
      .filter(pl.col(COL_IS_UNDERWATER).eq(true))
      .groupBy(COL_RUN_GROUP)
      .agg(pl.col(COL_IS_UNDERWATER).count().alias(COL_RUN_LEN));

    if (underwaterRuns.height > 0) {
      maxUnderwaterDuration =
        (underwaterRuns
          .select(pl.col(COL_RUN_LEN).max().alias(COL_MAX_LEN))
          .getColumn(COL_MAX_LEN)
          .get(0) as number) ?? 0;
    }
  }

  const calmarRatio = computeCalmarRatio(annualizedReturn, rawMaxDrawdown);

  // Plan 2: Closed Trades (Win Rate, Profit/Loss Ratio, Liquidity Delay Penalty)
  let winRate = 0;
  let profitLossRatio = 0;
  let totalLiquidityDelayPenalty = 0;
  const tradeCount = closedTrades.length;

  if (tradeCount > 0) {
    const pnlArray = new Float64Array(tradeCount);
    const slippageArray = new Float64Array(tradeCount);
    for (let i = 0; i < tradeCount; i += 1) {
      const trade = closedTrades[i];
      pnlArray[i] = trade.realizedPnl;
      slippageArray[i] =
        trade.isBlockedDelayed === true
          ? Math.max(0, trade.slippageLoss ?? 0)
          : 0;
    }

    const tradeDf = pl.DataFrame({
      [COL_PNL]: pl.Series(COL_PNL, pnlArray as unknown as number[]),
      [COL_SLIPPAGE]: pl.Series(
        COL_SLIPPAGE,
        slippageArray as unknown as number[],
      ),
    });

    const stats = tradeDf.select(
      pl
        .col(COL_PNL)
        .filter(pl.col(COL_PNL).gt(0))
        .count()
        .alias(COL_WIN_COUNT),
      pl.col(COL_PNL).filter(pl.col(COL_PNL).gt(0)).sum().alias(COL_WIN_TOTAL),
      pl.col(COL_PNL).filter(pl.col(COL_PNL).lt(0)).sum().alias(COL_LOSS_TOTAL),
      pl.col(COL_SLIPPAGE).sum().alias(COL_TOTAL),
    );

    const winCount = (stats.getColumn(COL_WIN_COUNT).get(0) as number) ?? 0;
    const winTotal = (stats.getColumn(COL_WIN_TOTAL).get(0) as number) ?? 0;
    const lossTotal = (stats.getColumn(COL_LOSS_TOTAL).get(0) as number) ?? 0;
    const totalLoss = (stats.getColumn(COL_TOTAL).get(0) as number) ?? 0;

    winRate =
      Math.round((winCount / tradeCount) * RATIO_ROUNDING_SCALE) /
      RATIO_ROUNDING_SCALE;

    const absLoss = Math.abs(lossTotal);
    if (absLoss > 0) {
      const plRatio = winTotal / absLoss;
      profitLossRatio =
        Math.round(
          Math.min(MAX_PROFIT_LOSS_RATIO_CAP, plRatio) * RATIO_ROUNDING_SCALE,
        ) / RATIO_ROUNDING_SCALE;
    } else {
      profitLossRatio = winTotal > 0 ? MAX_PROFIT_LOSS_RATIO_CAP : 0;
    }

    totalLiquidityDelayPenalty = Math.round(totalLoss * 100) / 100;
  }

  return {
    totalReturn:
      Math.round(totalReturn * RATIO_ROUNDING_SCALE) / RATIO_ROUNDING_SCALE,
    annualizedReturn:
      Math.round(annualizedReturn * RATIO_ROUNDING_SCALE) /
      RATIO_ROUNDING_SCALE,
    maxDrawdown:
      Math.round(rawMaxDrawdown * RATIO_ROUNDING_SCALE) / RATIO_ROUNDING_SCALE,
    sharpeRatio,
    calmarRatio,
    winRate,
    profitLossRatio,
    tradeCount,
    var95,
    var99,
    cvar95,
    cvar99,
    maxUnderwaterDuration,
    totalLiquidityDelayPenalty,
    dailyReturns,
  };
}
