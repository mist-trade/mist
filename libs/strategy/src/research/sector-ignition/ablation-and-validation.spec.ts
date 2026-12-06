import { yuanToLi } from '../../trading-shared/money';
import {
  aggregateBacktestRuns,
  evaluateGoNoGoGate,
  PORTFOLIO_REFERENCE_SLOTS,
  runPhase3ExitAblation,
} from './ablation-and-validation';
import { partitionTrackGroups } from './panel-series-builder';
import { runSingleAssetBacktest } from './single-asset-backtester';
import {
  EXIT_BASELINE_CONFIG,
  PHASE2_STUDY_GRID,
  PHASE3_EXIT_ABLATION_GRID,
} from './sector-ignition.constants';
import type {
  BacktestPerformanceMetrics,
  BacktestRunResult,
  BacktestTradeRecord,
  DailySecuritySeries,
  Phase3VariantResult,
} from './sector-ignition.types';

function makeSyntheticSeries(params: {
  readonly securityCode: string;
  readonly trackGroup: string;
  readonly themeGroup: string;
  readonly dates: readonly string[];
  readonly crashAfter?: string;
}): DailySecuritySeries {
  const { securityCode, trackGroup, themeGroup, dates, crashAfter } = params;
  const len = dates.length;
  const open = new Array<number>(len);
  const high = new Array<number>(len);
  const low = new Array<number>(len);
  const close = new Array<number>(len);
  const volume = new Array<number>(len);
  const ema10 = new Array<number>(len);
  const ema12 = new Array<number>(len);
  const ema20 = new Array<number>(len);
  const clv = new Array<number>(len);
  const prevClose = new Array<number>(len);
  const prevHigh = new Array<number>(len);
  const prevLow = new Array<number>(len);
  const prevVol = new Array<number>(len);
  const closeLag3 = new Array<number | null>(len);
  const closeLag5 = new Array<number | null>(len);
  const atr20 = new Array<number>(len);
  const downBarMaxVol10 = new Array<number>(len);
  const prevAvgVol20 = new Array<number>(len);
  const prevMaxVol20 = new Array<number>(len);
  const prevEma10 = new Array<number>(len);

  for (let i = 0; i < len; i += 1) {
    const isCrash = crashAfter !== undefined && dates[i] >= crashAfter;
    const isSignal = !isCrash && i % 6 === 2;
    const base = isCrash ? 0.5 : 1.0 + (i % 6) * 0.02;
    open[i] = isSignal ? base * 0.96 : base;
    close[i] = isCrash ? base * 0.92 : isSignal ? base * 1.01 : base * 1.015;
    high[i] = Math.max(open[i], close[i]) * 1.005;
    low[i] = Math.min(open[i], close[i]) * 0.995;
    volume[i] = isSignal ? 2_000_000 : 800_000;
    atr20[i] = 0.04;
    clv[i] =
      high[i] === low[i] ? 0.5 : (close[i] - low[i]) / (high[i] - low[i]);
    ema10[i] = base * 0.99;
    ema12[i] = base * 0.985;
    ema20[i] = base * 0.97;
    prevClose[i] = i > 0 ? close[i - 1] : close[0];
    prevHigh[i] = i > 0 ? high[i - 1] : high[0];
    prevLow[i] = i > 0 ? low[i - 1] : low[0];
    prevVol[i] = i > 0 ? volume[i - 1] : volume[0];
    closeLag3[i] = i >= 3 ? close[i - 3] : null;
    closeLag5[i] = i >= 5 ? close[i - 5] : null;
    downBarMaxVol10[i] = 1_000_000;
    prevAvgVol20[i] = 800_000;
    prevMaxVol20[i] = 1_500_000;
    prevEma10[i] = i > 0 ? ema10[i - 1] : ema10[0];
  }

  return {
    securityCode,
    meta: {
      securityCode,
      cname: '行业ETF',
      trackGroup,
      themeGroup,
      listDate: '2018-01-01',
    },
    length: len,
    timestampMs: dates.map((d) => Date.parse(`${d}T15:00:00+08:00`)),
    tradingDays: dates,
    open,
    high,
    low,
    close,
    volume,
    amount: close.map((c, idx) => c * volume[idx]),
    adjFactor: dates.map(() => 1),
    isSuspended: dates.map(() => false),
    tradableMask: dates.map(() => true),
    ema10,
    ema12,
    ema20,
    sma10: [...ema10],
    sma12: [...ema12],
    sma20: [...ema20],
    clv,
    prevClose,
    prevHigh,
    prevLow,
    prevVol,
    closeLag3,
    closeLag5,
    atr20,
    downBarMaxVol10,
    prevAvgVol20,
    prevMaxVol20,
    prevMaxClose15: close.map(() => 1.0),
    prevMinClose15: close.map(() => 0.94),
    prevMinLow10: low.map(() => 0.93),
    prevMinLow20: low.map(() => 0.9),
    prevEma10,
    prevSma10: [...prevEma10],
  };
}

function buildMetrics(
  overrides?: Partial<BacktestPerformanceMetrics>,
): BacktestPerformanceMetrics {
  return {
    closedTrades: 600,
    winRate: 0.55,
    compoundTotalReturn: 0.85,
    compoundAnnualizedReturn: 0.14,
    compoundMaxDrawdown: 0.12,
    compoundSharpe: 1.2,
    compoundSortino: 1.5,
    compoundCalmar: 1.1,
    simpleTotalReturn: 0.65,
    simpleProfitFactor: 1.45,
    simpleMeanTradeReturn: 0.015,
    simpleMedianTradeReturn: 0.01,
    simpleSharpe: 1.1,
    simpleSortino: 1.4,
    simpleCalmar: 1.0,
    averageHoldingDays: 4.5,
    limitUpRejectedCount: 0,
    limitDownDelayedCount: 0,
    ...overrides,
  };
}

function buildMockTrades(
  securityCode: string,
  themeGroup: string,
  count: number,
  winReturn: number,
  lossReturn: number,
): BacktestTradeRecord[] {
  const trades: BacktestTradeRecord[] = [];
  for (let i = 0; i < count; i += 1) {
    const isWin = i % 2 === 0;
    const netRet = isWin ? winReturn : lossReturn;
    const pnl = yuanToLi(netRet * 1_000_000).toString();
    trades.push({
      tradeId: i + 1,
      securityCode,
      themeGroup,
      entrySignalDate: '2023-01-03',
      entryDate: '2023-01-04',
      exitDate: '2023-01-09',
      entryPriceLi: yuanToLi(1.0).toString(),
      exitPriceLi: yuanToLi(1 + netRet).toString(),
      quantity: 10_000,
      holdingTradingDays: 3,
      grossPnlLi: pnl,
      netPnlLi: pnl,
      netReturn: netRet,
      exitReason: 'S2_CLOSE_STOP',
      peakStage: 'S2',
      isPartialLeg: false,
    });
  }
  return trades;
}

describe('SI-05 ablation-and-validation', () => {
  it('isolates 7-axis exit ablation strictly to 80% IS tracks and IS date window', () => {
    const dates = [
      '2024-01-02',
      '2024-01-03',
      '2024-01-04',
      '2024-01-05',
      '2024-01-08',
      '2024-01-09',
      '2024-01-10',
      '2024-01-11',
      '2024-01-12',
      '2024-01-15',
      '2024-01-16',
      '2024-01-17',
      '2025-01-02',
      '2025-01-03',
      '2025-01-06',
      '2025-01-07',
      '2025-01-08',
      '2025-01-09',
    ];
    // 5 tracks sorted ASCII: T00 (index 0 => Holdout), T01..T04 (IS)
    const baselineSeries = [
      makeSyntheticSeries({
        securityCode: '512000.SH',
        trackGroup: 'T00',
        themeGroup: 'TECH',
        dates,
      }),
      makeSyntheticSeries({
        securityCode: '512001.SH',
        trackGroup: 'T01',
        themeGroup: 'TECH',
        dates,
      }),
      makeSyntheticSeries({
        securityCode: '512002.SH',
        trackGroup: 'T02',
        themeGroup: 'ENERGY',
        dates,
      }),
      makeSyntheticSeries({
        securityCode: '512003.SH',
        trackGroup: 'T03',
        themeGroup: 'FINANCE',
        dates,
      }),
      makeSyntheticSeries({
        securityCode: '512004.SH',
        trackGroup: 'T04',
        themeGroup: 'HEALTH',
        dates,
      }),
    ];

    const mutatedSeries = [
      // Mutate holdout T00 and >= 2025 OOS dates on all tracks: IS ablation must be 100% identical!
      makeSyntheticSeries({
        securityCode: '512000.SH',
        trackGroup: 'T00',
        themeGroup: 'TECH',
        dates,
        crashAfter: '2024-01-01',
      }),
      makeSyntheticSeries({
        securityCode: '512001.SH',
        trackGroup: 'T01',
        themeGroup: 'TECH',
        dates,
        crashAfter: '2025-01-01',
      }),
      makeSyntheticSeries({
        securityCode: '512002.SH',
        trackGroup: 'T02',
        themeGroup: 'ENERGY',
        dates,
        crashAfter: '2025-01-01',
      }),
      makeSyntheticSeries({
        securityCode: '512003.SH',
        trackGroup: 'T03',
        themeGroup: 'FINANCE',
        dates,
        crashAfter: '2025-01-01',
      }),
      makeSyntheticSeries({
        securityCode: '512004.SH',
        trackGroup: 'T04',
        themeGroup: 'HEALTH',
        dates,
        crashAfter: '2025-01-01',
      }),
    ];

    const resA = runPhase3ExitAblation(baselineSeries, PHASE2_STUDY_GRID[0]);
    const resB = runPhase3ExitAblation(mutatedSeries, PHASE2_STUDY_GRID[0]);

    expect(resA.ablationVariants).toHaveLength(
      PHASE3_EXIT_ABLATION_GRID.length,
    );
    expect(resA.ablationVariants).toEqual(resB.ablationVariants);
    expect(resA.winningExitConfig).toEqual(resB.winningExitConfig);
    expect(resA.inSampleAggregate).toEqual(resB.inSampleAggregate);
    // Blind OOS results DO reflect the mutated holdout/OOS data
    expect(resA.holdoutOosAggregate).not.toEqual(resB.holdoutOosAggregate);
  });

  it('evaluates G1-G4 Go/No-Go gate and G5 S3 net alpha attribution deterministically', () => {
    const isRuns: BacktestRunResult[] = Array.from({ length: 16 }, (_, idx) => {
      const theme = idx < 8 ? 'TECH' : idx < 12 ? 'ENERGY' : 'FINANCE';
      const trades = buildMockTrades(
        `512${String(idx).padStart(3, '0')}.SH`,
        theme,
        40,
        0.04,
        -0.02,
      );
      return {
        securityCode: `512${String(idx).padStart(3, '0')}.SH`,
        themeGroup: theme,
        evalStartDate: '2019-01-01',
        evalEndDate: '2024-12-31',
        trades,
        tradingDays: [
          '2019-06-03',
          '2020-06-03',
          '2021-06-03',
          '2022-06-03',
          '2023-06-03',
          '2024-06-03',
        ],
        compoundDailyReturns: [0.02, 0.02, 0.02, -0.01, 0.03, 0.02],
        simpleDailyReturns: [0.02, 0.02, 0.02, -0.01, 0.03, 0.02],
        metrics: buildMetrics({ closedTrades: 40 }),
      };
    });

    const variants: Phase3VariantResult[] = [
      {
        variantIndex: 0,
        axisName: 'BASELINE',
        config: EXIT_BASELINE_CONFIG,
        aggregateMetrics: buildMetrics({
          compoundSortino: 1.5,
          simpleProfitFactor: 1.45,
          compoundMaxDrawdown: 0.1,
        }),
        coveredSecurityCount: 16,
        securitiesWithMin15Trades: 16,
        eligibleForSelection: true,
      },
      {
        variantIndex: 10,
        axisName: 'AXIS5_S3_SWITCH_AND_SIZING',
        config: {
          ...EXIT_BASELINE_CONFIG,
          variantId: 'V10_S3_OFF',
          enableS3: false,
        },
        aggregateMetrics: buildMetrics({
          compoundSortino: 1.1,
          simpleProfitFactor: 1.25,
          compoundMaxDrawdown: 0.14,
        }),
        coveredSecurityCount: 16,
        securitiesWithMin15Trades: 16,
        eligibleForSelection: true,
      },
    ];

    const goResult = evaluateGoNoGoGate({
      inSampleStartDate: '2019-01-01',
      inSampleEndDate: '2024-12-31',
      inSampleRuns: isRuns,
      inSampleAggregate: buildMetrics({
        closedTrades: 640,
        simpleProfitFactor: 1.45,
        simpleMeanTradeReturn: 0.01,
        compoundSortino: 1.5,
        compoundCalmar: 1.1,
        compoundSharpe: 1.2,
      }),
      inSampleSimpleDailyReturns: [0.02, 0.02, 0.02, -0.01, 0.03, 0.02],
      inSampleTradingDays: [
        '2019-06-03',
        '2020-06-03',
        '2021-06-03',
        '2022-06-03',
        '2023-06-03',
        '2024-06-03',
      ],
      temporalOosAggregate: buildMetrics({
        closedTrades: 200,
        simpleProfitFactor: 1.25,
        simpleMeanTradeReturn: 0.008,
        compoundSortino: 0.9,
        compoundCalmar: 0.65,
        compoundSharpe: 0.9,
      }),
      holdoutOosAggregate: buildMetrics({
        closedTrades: 180,
        simpleProfitFactor: 1.22,
        simpleMeanTradeReturn: 0.007,
      }),
      ablationVariants: variants,
    });

    expect(goResult.verdict).toBe('GO');
    expect(goResult.failedGateCodes).toEqual([]);
    expect(goResult.positiveIsCalendarYears).toBe(5);
    expect(goResult.activeThemeCount).toBe(3);
    expect(goResult.passingThemeCount).toBe(3);
    expect(goResult.s3Attribution.deltaSortino).toBeCloseTo(0.4, 6);
    expect(goResult.s3Attribution.deltaProfitFactor).toBeCloseTo(0.2, 6);
    expect(goResult.s3Attribution.deltaMaxDrawdown).toBeCloseTo(-0.04, 6);

    // Fail G1/G2/G3/G4 simultaneously
    const noGoResult = evaluateGoNoGoGate({
      inSampleStartDate: '2019-01-01',
      inSampleEndDate: '2024-12-31',
      inSampleRuns: isRuns.slice(0, 2),
      inSampleAggregate: buildMetrics({
        closedTrades: 80,
        simpleProfitFactor: 1.1,
        simpleMeanTradeReturn: -0.002,
        compoundSortino: 0.5,
        compoundCalmar: 0.2,
        compoundSharpe: 1.0,
      }),
      inSampleSimpleDailyReturns: [-0.01, -0.01, 0.01, -0.01, -0.01, -0.01],
      inSampleTradingDays: [
        '2019-06-03',
        '2020-06-03',
        '2021-06-03',
        '2022-06-03',
        '2023-06-03',
        '2024-06-03',
      ],
      temporalOosAggregate: buildMetrics({
        closedTrades: 40,
        simpleProfitFactor: 0.9,
        simpleMeanTradeReturn: -0.005,
        compoundSortino: 0.2,
        compoundCalmar: 0.1,
        compoundSharpe: 0.2,
      }),
      holdoutOosAggregate: buildMetrics({
        closedTrades: 30,
        simpleProfitFactor: 0.95,
        simpleMeanTradeReturn: -0.001,
      }),
      ablationVariants: variants,
    });

    expect(noGoResult.verdict).toBe('NO_GO');
    expect(noGoResult.failedGateCodes).toEqual(['G1', 'G2', 'G3', 'G4']);
  });

  it('prevents Sortino sign inversion under low capital utilization with many idle securities', () => {
    const dayCount = 250;
    const tradingDays = Array.from({ length: dayCount }, (_, i) => {
      const d = new Date(Date.UTC(2024, 0, 1) + i * 86_400_000);
      return d.toISOString().slice(0, 10);
    });
    const zeroReturns = new Array<number>(dayCount).fill(0);

    const idleRuns: BacktestRunResult[] = Array.from(
      { length: 490 },
      (_, idx) => ({
        securityCode: `513${String(idx).padStart(3, '0')}.SH`,
        themeGroup: 'IDLE',
        evalStartDate: tradingDays[0],
        evalEndDate: tradingDays[dayCount - 1],
        trades: [],
        tradingDays,
        compoundDailyReturns: zeroReturns,
        simpleDailyReturns: zeroReturns,
        metrics: buildMetrics({
          closedTrades: 0,
          simpleProfitFactor: 0,
          compoundSortino: 0,
        }),
      }),
    );

    const buildActiveRuns = (params: {
      readonly winRet: number;
      readonly lossRet: number;
      readonly winDays: readonly number[];
      readonly lossDays: readonly number[];
      readonly pf: number;
    }): BacktestRunResult[] => {
      const runs: BacktestRunResult[] = [];
      for (let s = 0; s < PORTFOLIO_REFERENCE_SLOTS; s += 1) {
        const compRets = new Array<number>(dayCount).fill(0);
        const simpRets = new Array<number>(dayCount).fill(0);
        for (const d of params.winDays) {
          compRets[d] = params.winRet;
          simpRets[d] = params.winRet;
        }
        for (const d of params.lossDays) {
          compRets[d] = params.lossRet;
          simpRets[d] = params.lossRet;
        }
        const trades = buildMockTrades(
          `512${String(s).padStart(3, '0')}.SH`,
          'TECH',
          10,
          params.winRet,
          params.lossRet,
        );
        runs.push({
          securityCode: `512${String(s).padStart(3, '0')}.SH`,
          themeGroup: 'TECH',
          evalStartDate: tradingDays[0],
          evalEndDate: tradingDays[dayCount - 1],
          trades,
          tradingDays,
          compoundDailyReturns: compRets,
          simpleDailyReturns: simpRets,
          metrics: buildMetrics({
            closedTrades: trades.length,
            simpleProfitFactor: params.pf,
          }),
        });
      }
      return runs;
    };

    // High-PF / low-drawdown variant (5 wins of +2%, 2 losses of -1%) vs low-PF / high-drawdown variant (3 wins of +2%, 2 losses of -2.5%)
    const betterRuns = [
      ...idleRuns,
      ...buildActiveRuns({
        winRet: 0.02,
        lossRet: -0.01,
        winDays: [10, 40, 80, 120, 160],
        lossDays: [60, 140],
        pf: 5.0,
      }),
    ];
    const worseRuns = [
      ...idleRuns,
      ...buildActiveRuns({
        winRet: 0.02,
        lossRet: -0.025,
        winDays: [10, 40, 80],
        lossDays: [60, 140],
        pf: 1.2,
      }),
    ];

    const betterAgg = aggregateBacktestRuns(betterRuns);
    const worseAgg = aggregateBacktestRuns(worseRuns);

    expect(betterAgg.aggregateMetrics.simpleProfitFactor).toBeGreaterThan(
      worseAgg.aggregateMetrics.simpleProfitFactor,
    );
    expect(betterAgg.aggregateMetrics.compoundMaxDrawdown).toBeLessThan(
      worseAgg.aggregateMetrics.compoundMaxDrawdown,
    );
    // Must stay positive (no rf>return sign inversion) and strictly rank better variant above worse variant
    expect(betterAgg.aggregateMetrics.compoundSortino).toBeGreaterThan(0);
    expect(betterAgg.aggregateMetrics.compoundSortino).toBeGreaterThan(
      worseAgg.aggregateMetrics.compoundSortino,
    );
  });

  it('derives Axis 1 V02_S1_ENTRY_OPEN and V03_S1_BODY_MID stops independently without anchor leakage and matches unoptimized reference', () => {
    const dates = [
      '2024-01-02',
      '2024-01-03',
      '2024-01-04',
      '2024-01-05',
      '2024-01-08',
      '2024-01-09',
      '2024-01-10',
      '2025-01-02',
      '2025-01-03',
      '2025-01-06',
    ];
    const makeDivergentSeries = (
      securityCode: string,
      trackGroup: string,
      themeGroup: string,
    ): DailySecuritySeries => {
      const len = dates.length;
      // Bar 1 is POCKET_PIVOT signal: open=0.96, low=0.955, close=1.00, atr=0.04 => bodyMid=0.980
      // Bar 2 fills @ 1.00; Bar 3 dips low=0.974 (< 0.980 bodyMid); Bar 4 dips low=0.958 (< 0.960 open, > 0.951)
      const open = [0.96, 0.96, 1.0, 0.99, 0.99, 1.0, 1.01, 1.01, 1.02, 1.03];
      const high = [0.97, 1.005, 1.02, 1.01, 1.0, 1.03, 1.02, 1.02, 1.03, 1.04];
      const low = [
        0.95, 0.955, 0.995, 0.974, 0.958, 0.99, 1.0, 1.0, 1.01, 1.02,
      ];
      const close = [
        0.96, 1.0, 1.01, 1.0, 0.995, 1.02, 1.01, 1.015, 1.025, 1.035,
      ];
      const volume = [
        700_000, 1_500_000, 900_000, 900_000, 900_000, 900_000, 800_000,
        800_000, 800_000, 800_000,
      ];
      return {
        securityCode,
        meta: {
          securityCode,
          cname: '行业ETF',
          trackGroup,
          themeGroup,
          listDate: '2018-01-01',
        },
        length: len,
        timestampMs: dates.map((d) => Date.parse(`${d}T15:00:00+08:00`)),
        tradingDays: dates,
        open,
        high,
        low,
        close,
        volume,
        amount: close.map((c, idx) => c * volume[idx]),
        adjFactor: dates.map(() => 1),
        isSuspended: dates.map(() => false),
        tradableMask: dates.map(() => true),
        ema10: dates.map(() => 0.99),
        ema12: dates.map(() => 0.985),
        ema20: dates.map(() => 0.97),
        sma10: dates.map(() => 0.99),
        sma12: dates.map(() => 0.985),
        sma20: dates.map(() => 0.97),
        clv: dates.map((_, idx) => (idx === 1 ? 0.9 : 0.7)),
        prevClose: close.map((_, idx) => (idx > 0 ? close[idx - 1] : close[0])),
        prevHigh: high.map((_, idx) => (idx > 0 ? high[idx - 1] : high[0])),
        prevLow: low.map((_, idx) => (idx > 0 ? low[idx - 1] : low[0])),
        prevVol: volume.map((_, idx) =>
          idx > 0 ? volume[idx - 1] : volume[0],
        ),
        closeLag3: close.map((_, idx) => (idx >= 3 ? close[idx - 3] : null)),
        closeLag5: close.map((_, idx) => (idx >= 5 ? close[idx - 5] : null)),
        atr20: dates.map(() => 0.04),
        downBarMaxVol10: dates.map(() => 1_000_000),
        prevAvgVol20: dates.map(() => 800_000),
        prevMaxVol20: dates.map(() => 1_500_000),
        prevMaxClose15: dates.map(() => 1.0),
        prevMinClose15: dates.map(() => 0.94),
        prevMinLow10: dates.map(() => 0.93),
        prevMinLow20: dates.map(() => 0.9),
        prevEma10: dates.map(() => 0.985),
        prevSma10: dates.map(() => 0.985),
      };
    };

    const seriesList = [
      makeDivergentSeries('512000.SH', 'T00', 'TECH'),
      makeDivergentSeries('512001.SH', 'T01', 'TECH'),
      makeDivergentSeries('512002.SH', 'T02', 'CHIP'),
    ];
    const lockedEntry = PHASE2_STUDY_GRID[0];
    const fastResult = runPhase3ExitAblation(seriesList, lockedEntry, {
      inSampleStartDate: '2024-01-02',
      inSampleEndDate: '2024-12-31',
      oosStartDate: '2025-01-01',
      endDate: '2025-01-06',
      slippageRatio: 0,
      allowFallbackWhenBelowThreshold: true,
    });

    const v00 = fastResult.ablationVariants.find(
      (v) => v.config.variantId === 'V00_BASELINE',
    )!;
    const v02 = fastResult.ablationVariants.find(
      (v) => v.config.variantId === 'V02_S1_ENTRY_OPEN',
    )!;
    const v03 = fastResult.ablationVariants.find(
      (v) => v.config.variantId === 'V03_S1_BODY_MID',
    )!;

    // Distinct stop lines produce distinct returns across V00, V02, and V03
    expect(v03.aggregateMetrics.simpleTotalReturn).not.toBe(
      v00.aggregateMetrics.simpleTotalReturn,
    );
    expect(v02.aggregateMetrics.simpleTotalReturn).not.toBe(
      v00.aggregateMetrics.simpleTotalReturn,
    );
    expect(v03.aggregateMetrics.simpleTotalReturn).not.toBe(
      v02.aggregateMetrics.simpleTotalReturn,
    );

    // Bit-exact reconciliation against unoptimized runSingleAssetBacktest + aggregateBacktestRuns
    const partitioned = partitionTrackGroups(seriesList);
    for (const variant of fastResult.ablationVariants) {
      const legacyRuns = partitioned.inSampleSeries.map((s) =>
        runSingleAssetBacktest(s, lockedEntry, variant.config, {
          evalStartDate: '2024-01-02',
          evalEndDate: '2024-12-31',
          slippageRatio: 0,
          computeRiskMetrics: false,
        }),
      );
      const legacyPortfolio = aggregateBacktestRuns(legacyRuns);
      expect(variant.aggregateMetrics).toEqual(
        legacyPortfolio.aggregateMetrics,
      );
    }
  });
});
