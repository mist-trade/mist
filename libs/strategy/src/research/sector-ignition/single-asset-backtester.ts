import { MARKET_SOURCES, PERIOD_MINUTES } from '@app/constants';
import {
  computeCalmarRatio,
  computeMaxDrawdown,
  computeSharpeRatio,
  computeSortinoRatio,
  DEFAULT_TRADING_DAYS_PER_YEAR,
  MAX_PROFIT_LOSS_RATIO_CAP,
  RATIO_ROUNDING_SCALE,
} from '@app/indicators';
import {
  FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE,
  isOneWordLimitDown,
  isOneWordLimitUp,
  type StrategyBar,
} from '@app/market-data';
import { ORDER_SIDES } from '../../strategy.constants';
import {
  applySlippageLi,
  calculateExecutionFeesLi,
  type FeeConfigLi,
} from '../../trading/fees';
import { liToYuan, yuanToLi, type Li } from '../../trading/money';
import {
  createAllInWithBuffer,
  recomputeNextBarOpenBuyQuantity,
} from '../../trading/sizing';
import { evaluateEntryAtBar } from './entry-rules';
import {
  createInitialExitState,
  evaluateDailyEodExit,
  evaluateDailyStopTrigger,
} from './exit-state-machine';
import {
  SECTOR_IGNITION_CASH_ALLOCATION_RATIO,
  SECTOR_IGNITION_DEFAULT_END,
  SECTOR_IGNITION_DEFAULT_IN_SAMPLE_START,
  SECTOR_IGNITION_DEFAULT_SLIPPAGE_RATIO,
  SECTOR_IGNITION_HALF_DIVISOR,
  SECTOR_IGNITION_LOT_SIZE,
  SECTOR_IGNITION_SEED_CASH_LI,
} from './sector-ignition.constants';
import type {
  BacktestPerformanceMetrics,
  BacktestRunResult,
  BacktestTradeRecord,
  DailySecuritySeries,
  EntryRuleConfig,
  ExitConfig,
  ExitOrderAction,
  ExitStage,
  SectorIgnitionEntryAnchor,
  SectorIgnitionExitState,
} from './sector-ignition.types';

const BAR_TYPE_COMPLETE = 'complete' as const;
const REASON_S3_TRACK_A_FULL_LOT_UPGRADE = 'S3_TRACK_A_FULL_LOT_UPGRADE';
const REASON_INTRADAY_STOP_LIMIT_DOWN_DEFERRED =
  'INTRADAY_STOP_LIMIT_DOWN_DEFERRED';
const REASON_EOD_EXIT_FALLBACK = 'EOD_EXIT';
const KEY_SEP = '|';

export interface SingleAssetBacktestOptions {
  readonly evalStartDate?: string;
  readonly evalEndDate?: string;
  readonly slippageRatio?: number;
  readonly seedCashLi?: Li;
  readonly feeConfig?: FeeConfigLi;
  readonly computeRiskMetrics?: boolean;
  readonly annualRiskFreeRate?: number;
}

interface PendingSellOrder {
  readonly action: Exclude<ExitOrderAction, 'NONE'>;
  readonly reason: string;
}

interface PendingBuyOrder {
  readonly anchor: SectorIgnitionEntryAnchor;
  readonly requestedQuantity: number;
}

interface OpenPosition {
  readonly anchor: SectorIgnitionEntryAnchor;
  readonly entryDayIndex: number;
  readonly entrySignalDate: string;
  readonly entryDate: string;
  readonly entryFillPriceLi: Li;
  readonly entryEquityLi: Li;
  remainingBuyFeesLi: Li;
  peakStage: ExitStage;
  exitState: SectorIgnitionExitState;
}

const STAGE_ORDER: Readonly<Record<ExitStage, number>> = {
  S1: 1,
  S2: 2,
  S3: 3,
};

function maxStage(a: ExitStage, b: ExitStage): ExitStage {
  return STAGE_ORDER[a] >= STAGE_ORDER[b] ? a : b;
}

function makeStrategyBar(
  series: DailySecuritySeries,
  index: number,
): StrategyBar {
  return {
    securityId: 0,
    securityCode: series.securityCode,
    source: MARKET_SOURCES.VENDOR_A,
    period: PERIOD_MINUTES['1d'],
    timestamp: new Date(series.timestampMs[index]),
    open: series.open[index],
    high: series.high[index],
    low: series.low[index],
    close: series.close[index],
    volume: String(series.volume[index]),
    amount: String(series.amount[index]),
    type: BAR_TYPE_COMPLETE,
    isSuspended: series.isSuspended[index],
  };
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

/**
 * 基于闭环台账计算无复利加权简单盈亏比（按同一入场回合的总成交股数归一化半仓分段）。
 */
export function computeSimpleProfitFactorFromTrades(
  trades: readonly BacktestTradeRecord[],
): number {
  if (trades.length === 0) {
    return 0;
  }

  const totalQtyByEntry = new Map<string, number>();
  for (const t of trades) {
    const key = `${t.securityCode}${KEY_SEP}${t.entryDate}`;
    totalQtyByEntry.set(key, (totalQtyByEntry.get(key) ?? 0) + t.quantity);
  }

  let winSum = 0;
  let lossAbsSum = 0;
  for (const t of trades) {
    const key = `${t.securityCode}${KEY_SEP}${t.entryDate}`;
    const totalQty = totalQtyByEntry.get(key) ?? t.quantity;
    const weight = totalQty > 0 ? t.quantity / totalQty : 1;
    const weightedRet = weight * t.netReturn;
    if (weightedRet > 0) {
      winSum += weightedRet;
    } else if (weightedRet < 0) {
      lossAbsSum += Math.abs(weightedRet);
    }
  }

  if (lossAbsSum > 0) {
    const ratio = Math.min(MAX_PROFIT_LOSS_RATIO_CAP, winSum / lossAbsSum);
    return Math.round(ratio * RATIO_ROUNDING_SCALE) / RATIO_ROUNDING_SCALE;
  }
  return winSum > 0 ? MAX_PROFIT_LOSS_RATIO_CAP : 0;
}

function computeCompoundAnnualizedReturn(
  totalReturn: number,
  tradingDayCount: number,
): number {
  if (tradingDayCount <= 0 || totalReturn <= -1) {
    return 0;
  }
  const years = tradingDayCount / DEFAULT_TRADING_DAYS_PER_YEAR;
  if (years <= 0) {
    return 0;
  }
  return Math.pow(1 + totalReturn, 1 / years) - 1;
}

function computeSimpleAnnualizedReturn(
  totalReturn: number,
  tradingDayCount: number,
): number {
  if (tradingDayCount <= 0) {
    return 0;
  }
  const years = tradingDayCount / DEFAULT_TRADING_DAYS_PER_YEAR;
  if (years <= 0) {
    return 0;
  }
  return totalReturn / years;
}

function buildZeroRiskMetrics(
  closedTrades: number,
  limitUpRejectedCount: number,
  limitDownDelayedCount: number,
): BacktestPerformanceMetrics {
  return {
    closedTrades,
    winRate: 0,
    compoundTotalReturn: 0,
    compoundAnnualizedReturn: 0,
    compoundMaxDrawdown: 0,
    compoundSharpe: 0,
    compoundSortino: 0,
    compoundCalmar: 0,
    simpleTotalReturn: 0,
    simpleProfitFactor: 0,
    simpleMeanTradeReturn: 0,
    simpleMedianTradeReturn: 0,
    simpleSharpe: 0,
    simpleSortino: 0,
    simpleCalmar: 0,
    averageHoldingDays: 0,
    limitUpRejectedCount,
    limitDownDelayedCount,
  };
}

/**
 * 汇总单条或聚合净值序列与闭环台账的复利 + 固定1M单利双口径绩效指标。
 */
export function buildBacktestPerformanceMetrics(params: {
  readonly seedCashYuan: number;
  readonly compoundNavSeries: readonly number[];
  readonly simpleNavSeries: readonly number[];
  readonly compoundDailyReturns: readonly number[];
  readonly simpleDailyReturns: readonly number[];
  readonly trades: readonly BacktestTradeRecord[];
  readonly limitUpRejectedCount: number;
  readonly limitDownDelayedCount: number;
  readonly annualRiskFreeRate?: number;
}): BacktestPerformanceMetrics {
  const {
    seedCashYuan,
    compoundNavSeries,
    simpleNavSeries,
    compoundDailyReturns,
    simpleDailyReturns,
    trades,
    limitUpRejectedCount,
    limitDownDelayedCount,
    annualRiskFreeRate,
  } = params;

  const riskOptions =
    annualRiskFreeRate !== undefined ? { annualRiskFreeRate } : undefined;

  const dayCount = compoundNavSeries.length;
  const lastCompoundNav =
    dayCount > 0 ? compoundNavSeries[dayCount - 1] : seedCashYuan;
  const lastSimpleNav =
    simpleNavSeries.length > 0
      ? simpleNavSeries[simpleNavSeries.length - 1]
      : seedCashYuan;

  const compoundTotalReturn =
    seedCashYuan > 0 ? (lastCompoundNav - seedCashYuan) / seedCashYuan : 0;
  const compoundAnnualizedReturn = computeCompoundAnnualizedReturn(
    compoundTotalReturn,
    dayCount,
  );
  const compoundMaxDrawdown =
    dayCount > 0 ? computeMaxDrawdown([seedCashYuan, ...compoundNavSeries]) : 0;
  const compoundSharpe = computeSharpeRatio(compoundDailyReturns, riskOptions);
  const compoundSortino = computeSortinoRatio(
    compoundDailyReturns,
    riskOptions,
  );
  const compoundCalmar = computeCalmarRatio(
    compoundAnnualizedReturn,
    compoundMaxDrawdown,
  );

  const simpleTotalReturn =
    seedCashYuan > 0 ? (lastSimpleNav - seedCashYuan) / seedCashYuan : 0;
  const simpleAnnualizedReturn = computeSimpleAnnualizedReturn(
    simpleTotalReturn,
    dayCount,
  );
  const simpleMaxDrawdown =
    simpleNavSeries.length > 0
      ? computeMaxDrawdown([seedCashYuan, ...simpleNavSeries])
      : 0;
  const simpleSharpe = computeSharpeRatio(simpleDailyReturns, riskOptions);
  const simpleSortino = computeSortinoRatio(simpleDailyReturns, riskOptions);
  const simpleCalmar = computeCalmarRatio(
    simpleAnnualizedReturn,
    simpleMaxDrawdown,
  );

  const closedTrades = trades.length;
  let winCount = 0;
  let totalHoldingDays = 0;
  const tradeReturns = new Array<number>(closedTrades);

  for (let i = 0; i < closedTrades; i += 1) {
    const t = trades[i];
    if (BigInt(t.netPnlLi) > 0n) {
      winCount += 1;
    }
    totalHoldingDays += t.holdingTradingDays;
    tradeReturns[i] = t.netReturn;
  }

  return {
    closedTrades,
    winRate: closedTrades > 0 ? winCount / closedTrades : 0,
    compoundTotalReturn,
    compoundAnnualizedReturn,
    compoundMaxDrawdown,
    compoundSharpe,
    compoundSortino,
    compoundCalmar,
    simpleTotalReturn,
    simpleProfitFactor: computeSimpleProfitFactorFromTrades(trades),
    simpleMeanTradeReturn:
      closedTrades > 0
        ? tradeReturns.reduce((acc, val) => acc + val, 0) / closedTrades
        : 0,
    simpleMedianTradeReturn: computeMedian(tradeReturns),
    simpleSharpe,
    simpleSortino,
    simpleCalmar,
    averageHoldingDays: closedTrades > 0 ? totalHoldingDays / closedTrades : 0,
    limitUpRejectedCount,
    limitDownDelayedCount,
  };
}

/**
 * 单标的 100 万元整数厘（Li）双口径因果回测器：
 * - 次日开盘撮合（T+1 锁定、前复权 0.005 容差一字涨停拒买 / 一字跌停顺延）；
 * - 盘中止损（仅读昨日冻结 unifiedStopPriceLi）严格先于当日新高/阶段跃迁；
 * - EXIT_HALF 严格按 100 股整手取整，任一侧不足 100 股自动升级为 EXIT_FULL；
 * - 持仓期绝不因 tradableMask 退位而强制平仓。
 */
export function runSingleAssetBacktest(
  series: DailySecuritySeries,
  entryConfig: EntryRuleConfig,
  exitConfig: ExitConfig,
  options?: SingleAssetBacktestOptions,
): BacktestRunResult {
  const evalStartDate =
    options?.evalStartDate ?? SECTOR_IGNITION_DEFAULT_IN_SAMPLE_START;
  const evalEndDate = options?.evalEndDate ?? SECTOR_IGNITION_DEFAULT_END;
  const slippageRatio =
    options?.slippageRatio ?? SECTOR_IGNITION_DEFAULT_SLIPPAGE_RATIO;
  const seedCashLi = options?.seedCashLi ?? SECTOR_IGNITION_SEED_CASH_LI;
  const seedCashYuan = liToYuan(seedCashLi);
  const feeConfig = options?.feeConfig;
  const computeRiskMetrics = options?.computeRiskMetrics !== false;

  let cashLi: Li = seedCashLi;
  let totalShares = 0;
  let sellableShares = 0;
  let frozenShares = 0;
  let cooldownRemainingDays = 0;
  let pendingBuy: PendingBuyOrder | null = null;
  let pendingSell: PendingSellOrder | null = null;
  let position: OpenPosition | null = null;
  let hadPosition = false;

  let cumulativeClosedSimpleReturn = 0;
  let nextTradeId = 1;
  let limitUpRejectedCount = 0;
  let limitDownDelayedCount = 0;
  let lastValidClose = 0;

  const trades: BacktestTradeRecord[] = [];
  const tradingDays: string[] = [];
  const compoundNavSeries: number[] = [];
  const simpleNavSeries: number[] = [];
  const compoundDailyReturns: number[] = [];
  const simpleDailyReturns: number[] = [];
  let prevCompoundNav = seedCashYuan;
  let prevSimpleNav = seedCashYuan;

  const recordSellExecution = (params: {
    readonly sellQty: number;
    readonly fillPriceLi: Li;
    readonly exitDate: string;
    readonly dayIndex: number;
    readonly exitReason: string;
    readonly isPartialLeg: boolean;
  }): void => {
    const activePos = position!;
    const {
      sellQty,
      fillPriceLi,
      exitDate,
      dayIndex,
      exitReason,
      isPartialLeg,
    } = params;

    const turnoverLi = fillPriceLi * BigInt(sellQty);
    const sellFees = calculateExecutionFeesLi(
      ORDER_SIDES.SELL,
      fillPriceLi,
      sellQty,
      series.securityCode,
      feeConfig,
    );
    const netProceedsLi = turnoverLi - sellFees.totalFeesLi;
    cashLi += netProceedsLi;

    const buyCostBasisLi = activePos.entryFillPriceLi * BigInt(sellQty);
    const allocatedBuyFeesLi =
      totalShares > 0
        ? (activePos.remainingBuyFeesLi * BigInt(sellQty)) / BigInt(totalShares)
        : 0n;
    activePos.remainingBuyFeesLi -= allocatedBuyFeesLi;
    if (activePos.remainingBuyFeesLi < 0n) {
      activePos.remainingBuyFeesLi = 0n;
    }

    const grossPnlLi = turnoverLi - buyCostBasisLi;
    const netPnlLi = netProceedsLi - buyCostBasisLi - allocatedBuyFeesLi;
    const allocatedEntryOutlayLi = buyCostBasisLi + allocatedBuyFeesLi;
    const netReturn =
      allocatedEntryOutlayLi > 0n
        ? Number(netPnlLi) / Number(allocatedEntryOutlayLi)
        : 0;

    cumulativeClosedSimpleReturn +=
      activePos.entryEquityLi > 0n
        ? Number(netPnlLi) / Number(activePos.entryEquityLi)
        : 0;

    totalShares -= sellQty;
    sellableShares = Math.max(0, sellableShares - sellQty);

    trades.push({
      tradeId: nextTradeId,
      securityCode: series.securityCode,
      themeGroup: series.meta.themeGroup,
      entrySignalDate: activePos.entrySignalDate,
      entryDate: activePos.entryDate,
      exitDate,
      entryPriceLi: activePos.entryFillPriceLi.toString(),
      exitPriceLi: fillPriceLi.toString(),
      quantity: sellQty,
      holdingTradingDays: Math.max(1, dayIndex - activePos.entryDayIndex),
      grossPnlLi: grossPnlLi.toString(),
      netPnlLi: netPnlLi.toString(),
      netReturn,
      exitReason,
      peakStage: activePos.peakStage,
      isPartialLeg,
    });
    nextTradeId += 1;
  };

  for (let d = 0; d < series.length; d += 1) {
    const dayStr = series.tradingDays[d];
    if (dayStr < evalStartDate || dayStr > evalEndDate) {
      continue;
    }

    const closeVal = series.close[d];
    if (Number.isFinite(closeVal) && closeVal > 0) {
      lastValidClose = closeVal;
    }

    // Step 0: Day Start — unlock T+1 frozen shares, tick cooldown when flat, check limits
    if (frozenShares > 0) {
      sellableShares = totalShares;
      frozenShares = 0;
    }
    if (
      totalShares === 0 &&
      pendingBuy === null &&
      pendingSell === null &&
      cooldownRemainingDays > 0
    ) {
      cooldownRemainingDays -= 1;
    }

    const isSuspended = series.isSuspended[d];
    const hasValidOhlc =
      !isSuspended &&
      Number.isFinite(series.open[d]) &&
      series.open[d] > 0 &&
      Number.isFinite(series.high[d]) &&
      series.high[d] > 0 &&
      Number.isFinite(series.low[d]) &&
      series.low[d] > 0 &&
      Number.isFinite(closeVal) &&
      closeVal > 0;

    const prevCloseVal =
      d > 0 && Number.isFinite(series.close[d - 1]) && series.close[d - 1] > 0
        ? series.close[d - 1]
        : series.prevClose[d];

    let limitUpBlocked = !hasValidOhlc;
    let limitDownBlocked = !hasValidOhlc;
    if (
      hasValidOhlc &&
      typeof prevCloseVal === 'number' &&
      Number.isFinite(prevCloseVal) &&
      prevCloseVal > 0
    ) {
      const barObj = makeStrategyBar(series, d);
      limitUpBlocked = isOneWordLimitUp(
        barObj,
        prevCloseVal,
        series.meta.cname,
        { toleranceRatio: FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE },
      );
      limitDownBlocked = isOneWordLimitDown(
        barObj,
        prevCloseVal,
        series.meta.cname,
        { toleranceRatio: FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE },
      );
    }

    let isFillDay = false;
    let exitedToday = false;

    // Step 1: Execute pending d-1 orders at day d open (sell first, then buy)
    if (pendingSell !== null && position !== null && sellableShares > 0) {
      if (limitDownBlocked) {
        limitDownDelayedCount += 1;
      } else {
        const rawOpenLi = yuanToLi(series.open[d]);
        const sellFillPriceLi = applySlippageLi(
          rawOpenLi,
          ORDER_SIDES.SELL,
          slippageRatio,
        );
        let effectiveSellQty = sellableShares;
        let effectiveReason = pendingSell.reason;
        let isPartialLeg = false;

        if (pendingSell.action === 'EXIT_HALF') {
          const rawHalfLots = Math.floor(
            Math.floor(sellableShares / SECTOR_IGNITION_HALF_DIVISOR) /
              SECTOR_IGNITION_LOT_SIZE,
          );
          const halfShares = rawHalfLots * SECTOR_IGNITION_LOT_SIZE;
          const remainingShares = sellableShares - halfShares;
          const upgradedToFull =
            halfShares < SECTOR_IGNITION_LOT_SIZE ||
            remainingShares < SECTOR_IGNITION_LOT_SIZE;
          effectiveSellQty = upgradedToFull ? sellableShares : halfShares;
          if (upgradedToFull) {
            effectiveReason = REASON_S3_TRACK_A_FULL_LOT_UPGRADE;
            isPartialLeg = false;
          } else {
            isPartialLeg = true;
          }
        }

        recordSellExecution({
          sellQty: effectiveSellQty,
          fillPriceLi: sellFillPriceLi,
          exitDate: dayStr,
          dayIndex: d,
          exitReason: effectiveReason,
          isPartialLeg,
        });

        pendingSell = null;
        if (totalShares === 0) {
          position = null;
          exitedToday = true;
          if (exitConfig.cooldownTradingDays > 0) {
            cooldownRemainingDays = exitConfig.cooldownTradingDays;
          }
        }
      }
    }

    if (
      pendingBuy !== null &&
      totalShares === 0 &&
      pendingSell === null &&
      !exitedToday
    ) {
      if (limitUpBlocked) {
        limitUpRejectedCount += 1;
        pendingBuy = null;
      } else {
        const rawOpenLi = yuanToLi(series.open[d]);
        const buyFillPriceLi = applySlippageLi(
          rawOpenLi,
          ORDER_SIDES.BUY,
          slippageRatio,
        );
        const buyQty = recomputeNextBarOpenBuyQuantity({
          cashLi,
          fillPriceLi: buyFillPriceLi,
          requestedQuantity: pendingBuy.requestedQuantity,
          cashAllocationRatio: SECTOR_IGNITION_CASH_ALLOCATION_RATIO,
          lotSize: SECTOR_IGNITION_LOT_SIZE,
          securityCode: series.securityCode,
          feeEnabled: true,
          feeConfig,
        });

        if (buyQty >= SECTOR_IGNITION_LOT_SIZE) {
          const buyTurnoverLi = buyFillPriceLi * BigInt(buyQty);
          const buyFees = calculateExecutionFeesLi(
            ORDER_SIDES.BUY,
            buyFillPriceLi,
            buyQty,
            series.securityCode,
            feeConfig,
          );
          const entryEquityLi = cashLi;
          cashLi -= buyTurnoverLi + buyFees.totalFeesLi;
          totalShares = buyQty;
          frozenShares = buyQty;
          sellableShares = 0;
          isFillDay = true;
          hadPosition = true;
          const initialExitState = createInitialExitState(
            pendingBuy.anchor,
            exitConfig,
            { fillOpenLi: rawOpenLi },
          );
          position = {
            anchor: pendingBuy.anchor,
            entryDayIndex: d,
            entrySignalDate: pendingBuy.anchor.signalDate,
            entryDate: dayStr,
            entryFillPriceLi: buyFillPriceLi,
            entryEquityLi,
            remainingBuyFeesLi: buyFees.totalFeesLi,
            peakStage: initialExitState.currentStage,
            exitState: initialExitState,
          };
        }
        pendingBuy = null;
      }
    }

    // Step 2: Pre-committed intraday stop (runs strictly before same-day high/upgrade)
    if (
      hasValidOhlc &&
      position !== null &&
      sellableShares > 0 &&
      pendingSell === null
    ) {
      const stopResult = evaluateDailyStopTrigger({
        state: position.exitState,
        config: exitConfig,
        openLi: yuanToLi(series.open[d]),
        lowLi: yuanToLi(series.low[d]),
        sellableShares,
        limitDownBlocked,
        slippageRatio,
      });

      if (stopResult.triggered) {
        if (stopResult.blockedByLimitDown) {
          limitDownDelayedCount += 1;
          pendingSell = {
            action: 'EXIT_FULL',
            reason:
              stopResult.reason ?? REASON_INTRADAY_STOP_LIMIT_DOWN_DEFERRED,
          };
        } else if (stopResult.exitPriceLi !== null) {
          recordSellExecution({
            sellQty: sellableShares,
            fillPriceLi: stopResult.exitPriceLi,
            exitDate: dayStr,
            dayIndex: d,
            exitReason:
              stopResult.reason ?? REASON_INTRADAY_STOP_LIMIT_DOWN_DEFERRED,
            isPartialLeg: false,
          });
          position = null;
          exitedToday = true;
          if (exitConfig.cooldownTradingDays > 0) {
            cooldownRemainingDays = exitConfig.cooldownTradingDays;
          }
        }
      }
    }

    // Step 3: EOD state update, promotion & exit queuing (never inspects tradableMask)
    if (
      hasValidOhlc &&
      position !== null &&
      totalShares > 0 &&
      pendingSell === null
    ) {
      const eodResult = evaluateDailyEodExit({
        state: position.exitState,
        anchor: position.anchor,
        config: exitConfig,
        isFillDay,
        bar: {
          open: series.open[d],
          high: series.high[d],
          low: series.low[d],
          close: closeVal,
          volume: series.volume[d],
          atr20: series.atr20[d],
          clv: series.clv[d],
          ema10: series.ema10[d],
          ema12: series.ema12[d],
          prevLow: series.prevLow[d],
          closeLag3: series.closeLag3[d],
          closeLag5: series.closeLag5[d],
          prevAvgVol20: series.prevAvgVol20[d],
          prevMaxVol20: series.prevMaxVol20[d],
        },
      });

      position.exitState = eodResult.nextState;
      position.peakStage = maxStage(
        position.peakStage,
        eodResult.nextState.currentStage,
      );

      if (eodResult.orderAction !== 'NONE') {
        pendingSell = {
          action: eodResult.orderAction,
          reason: eodResult.reason ?? REASON_EOD_EXIT_FALLBACK,
        };
      }
    }

    // Step 4: Flat entry signal
    if (
      totalShares === 0 &&
      pendingBuy === null &&
      pendingSell === null &&
      !exitedToday &&
      cooldownRemainingDays === 0
    ) {
      const entryResult = evaluateEntryAtBar(series, d, entryConfig);
      if (entryResult.matched) {
        const signalPriceLi = BigInt(entryResult.anchor.signalAnchorPriceLi);
        const requestedQuantity = createAllInWithBuffer(
          SECTOR_IGNITION_CASH_ALLOCATION_RATIO,
        )({
          cashLi,
          priceLi: signalPriceLi,
          lotSize: SECTOR_IGNITION_LOT_SIZE,
        }).quantity;
        if (requestedQuantity >= SECTOR_IGNITION_LOT_SIZE) {
          pendingBuy = {
            anchor: entryResult.anchor,
            requestedQuantity,
          };
        }
      }
    }

    // Step 5: Dual daily NAV mark-to-market
    const markClose =
      Number.isFinite(closeVal) && closeVal > 0 ? closeVal : lastValidClose;
    const markCloseLi = markClose > 0 ? yuanToLi(markClose) : 0n;
    const compoundNavLi = cashLi + BigInt(totalShares) * markCloseLi;
    const compoundNavYuan = liToYuan(compoundNavLi);

    let unrealizedSimpleReturn = 0;
    if (position !== null && totalShares > 0 && markCloseLi > 0n) {
      const unrealizedPnlLi =
        BigInt(totalShares) * (markCloseLi - position.entryFillPriceLi) -
        position.remainingBuyFeesLi;
      unrealizedSimpleReturn =
        position.entryEquityLi > 0n
          ? Number(unrealizedPnlLi) / Number(position.entryEquityLi)
          : 0;
    }

    const compoundDailyReturn =
      prevCompoundNav > 0
        ? (compoundNavYuan - prevCompoundNav) / prevCompoundNav
        : 0;
    prevCompoundNav = compoundNavYuan;

    const simpleNavYuan =
      seedCashYuan *
      (1 + cumulativeClosedSimpleReturn + unrealizedSimpleReturn);
    const simpleDailyReturn =
      seedCashYuan > 0 ? (simpleNavYuan - prevSimpleNav) / seedCashYuan : 0;
    prevSimpleNav = simpleNavYuan;

    tradingDays.push(dayStr);
    compoundDailyReturns.push(compoundDailyReturn);
    simpleDailyReturns.push(simpleDailyReturn);
    if (computeRiskMetrics) {
      compoundNavSeries.push(compoundNavYuan);
      simpleNavSeries.push(simpleNavYuan);
    }
  }

  if (!hadPosition && trades.length === 0) {
    return {
      securityCode: series.securityCode,
      themeGroup: series.meta.themeGroup,
      evalStartDate,
      evalEndDate,
      trades: [],
      tradingDays,
      compoundDailyReturns,
      simpleDailyReturns,
      metrics: buildZeroRiskMetrics(
        0,
        limitUpRejectedCount,
        limitDownDelayedCount,
      ),
    };
  }

  const metrics = computeRiskMetrics
    ? buildBacktestPerformanceMetrics({
        seedCashYuan,
        compoundNavSeries,
        simpleNavSeries,
        compoundDailyReturns,
        simpleDailyReturns,
        trades,
        limitUpRejectedCount,
        limitDownDelayedCount,
        annualRiskFreeRate: options?.annualRiskFreeRate,
      })
    : buildZeroRiskMetrics(
        trades.length,
        limitUpRejectedCount,
        limitDownDelayedCount,
      );

  return {
    securityCode: series.securityCode,
    themeGroup: series.meta.themeGroup,
    evalStartDate,
    evalEndDate,
    trades,
    tradingDays,
    compoundDailyReturns,
    simpleDailyReturns,
    metrics,
  };
}
