import { yuanToLi } from '../../trading-shared/money';
import {
  PORTFOLIO_REFERENCE_SLOTS,
  runPhase3ExitAblation,
} from './ablation-and-validation';
import {
  buildAnnualPerformanceTable,
  buildExitReasonAttribution,
  buildRegimeSymmetricSlicing,
  classifyExitReasonBucket,
  evaluateSymmetryFalsification,
  runPhase3ReadOnlyAttribution,
} from './attribution';
import { partitionTrackGroups } from './panel-series-builder';
import {
  ATTRIBUTION_PARTITION_LABELS,
  ATTRIBUTION_SEGMENT_IDS,
  CANONICAL_EXIT_REASON_BUCKETS,
  PHASE2_STUDY_GRID,
  PHASE3_EXIT_ABLATION_GRID,
  REGIME_COMPARISON_CONFIG_IDS,
  REGIME_SLICE_KINDS,
  SECTOR_IGNITION_SEED_CASH_LI,
  SECTOR_IGNITION_SEED_CASH_YUAN,
  SYMMETRY_MIN_TRADES_PER_SLICE,
} from './sector-ignition.constants';
import type {
  BacktestTradeRecord,
  DailyMarketRegimeEntry,
  DailySecuritySeries,
  MarketRegimeByDate,
  RegimeComparisonConfigId,
  RegimeSegmentId,
  RegimeSliceComparisonRow,
  RegimeSliceKind,
} from './sector-ignition.types';

function makeTrade(
  overrides: Partial<BacktestTradeRecord> & {
    readonly tradeId: number;
    readonly exitReason: string;
  },
): BacktestTradeRecord {
  const { tradeId, exitReason, ...rest } = overrides;
  return {
    tradeId,
    securityCode: '512480.SH',
    themeGroup: 'TECH',
    entrySignalDate: '2024-03-01',
    entryDate: '2024-03-04',
    exitDate: '2024-03-08',
    entryPriceLi: yuanToLi(1.0).toString(),
    exitPriceLi: yuanToLi(1.05).toString(),
    quantity: 10_000,
    holdingTradingDays: 4,
    grossPnlLi: yuanToLi(500).toString(),
    netPnlLi: yuanToLi(480).toString(),
    netReturn: 0.048,
    exitReason,
    peakStage: 'S2',
    isPartialLeg: false,
    ...rest,
  };
}

function makeSliceRow(params: {
  readonly segmentId: RegimeSegmentId;
  readonly slice: RegimeSliceKind;
  readonly configId: RegimeComparisonConfigId;
  readonly closedTrades: number;
  readonly simpleProfitFactor: number;
}): RegimeSliceComparisonRow {
  return {
    segmentId: params.segmentId,
    segmentLabel: params.segmentId,
    slice: params.slice,
    configId: params.configId,
    closedTrades: params.closedTrades,
    winRate: 0.5,
    simpleProfitFactor: params.simpleProfitFactor,
    simpleMeanTradeReturn: 0.01,
    simplePnlContribPct: 0.1,
    dailySimpleRetContribPct: 0.05,
    compoundTotalReturn: params.slice === 'ALL' ? 0.1 : null,
    compoundMaxDrawdown: params.slice === 'ALL' ? 0.05 : null,
    compoundSortino: params.slice === 'ALL' ? 1.2 : null,
  };
}

function buildSymmetryFixtureRows(overrides?: {
  readonly tradeCount?: number;
  readonly temporalBullSwitchPf?: number;
  readonly isNonBullSwitchPf?: number;
}): RegimeSliceComparisonRow[] {
  const n = overrides?.tradeCount ?? SYMMETRY_MIN_TRADES_PER_SLICE;
  const rows: RegimeSliceComparisonRow[] = [];
  const specs: Array<{
    segmentId: RegimeSegmentId;
    slice: RegimeSliceKind;
    pfByConfig: Record<RegimeComparisonConfigId, number>;
  }> = [
    {
      segmentId: 'IS_2019_2021',
      slice: 'BULL',
      pfByConfig: {
        V14_COOLDOWN_5D: 1.4,
        V10_S3_OFF: 1.45,
        V14_S3_OFF: 1.5,
        V14_REGIME_SWITCH: 1.55,
      },
    },
    {
      segmentId: 'TEMPORAL_OOS',
      slice: 'BULL',
      pfByConfig: {
        V14_COOLDOWN_5D: 1.05,
        V10_S3_OFF: 1.15,
        V14_S3_OFF: 1.2,
        V14_REGIME_SWITCH: overrides?.temporalBullSwitchPf ?? 1.25,
      },
    },
    {
      segmentId: 'HOLDOUT_OOS',
      slice: 'BULL',
      pfByConfig: {
        V14_COOLDOWN_5D: 1.4,
        V10_S3_OFF: 1.42,
        V14_S3_OFF: 1.45,
        V14_REGIME_SWITCH: 1.5,
      },
    },
    {
      segmentId: 'IS_2022_2024',
      slice: 'NON_BULL',
      pfByConfig: {
        V14_COOLDOWN_5D: 1.6,
        V10_S3_OFF: 1.2,
        V14_S3_OFF: 1.25,
        V14_REGIME_SWITCH: overrides?.isNonBullSwitchPf ?? 1.58,
      },
    },
  ];

  for (const s of specs) {
    for (const cfgId of Object.values(REGIME_COMPARISON_CONFIG_IDS)) {
      rows.push(
        makeSliceRow({
          segmentId: s.segmentId,
          slice: s.slice,
          configId: cfgId,
          closedTrades: n,
          simpleProfitFactor: s.pfByConfig[cfgId],
        }),
      );
    }
  }
  return rows;
}

function makeSyntheticSeries(params: {
  readonly securityCode: string;
  readonly trackGroup: string;
  readonly dates: readonly string[];
}): DailySecuritySeries {
  const { securityCode, trackGroup, dates } = params;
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
    const step = i % 6;
    const isSignal = step === 1;
    const isSpike = step === 2 || step === 3;
    const base = 1.0 + step * 0.04;
    open[i] = isSignal ? 0.96 : base;
    close[i] = isSignal ? 1.0 : isSpike ? base + 0.08 : base + 0.01;
    high[i] = Math.max(open[i], close[i]) + (isSpike ? 0.04 : 0.005);
    low[i] = Math.min(open[i], close[i]) - 0.005;
    volume[i] = isSignal ? 1_800_000 : isSpike ? 1_900_000 : 800_000;
    atr20[i] = 0.04;
    clv[i] = isSpike
      ? 0.3
      : high[i] === low[i]
        ? 0.5
        : (close[i] - low[i]) / (high[i] - low[i]);
    ema10[i] = 0.99;
    ema12[i] = 0.985;
    ema20[i] = 0.97;
    prevClose[i] = i > 0 ? close[i - 1] : 0.96;
    prevHigh[i] = i > 0 ? high[i - 1] : 0.97;
    prevLow[i] = i > 0 ? low[i - 1] : 0.95;
    prevVol[i] = i > 0 ? volume[i - 1] : 700_000;
    closeLag3[i] = i >= 3 ? close[i - 3] : null;
    closeLag5[i] = i >= 5 ? close[i - 5] : null;
    downBarMaxVol10[i] = 1_000_000;
    prevAvgVol20[i] = 800_000;
    prevMaxVol20[i] = 1_500_000;
    prevEma10[i] = i > 0 ? ema10[i - 1] : 0.985;
  }

  return {
    securityCode,
    meta: {
      securityCode,
      cname: '合成行业ETF',
      trackGroup,
      themeGroup: 'TECH',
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

function generateTradingWeekdays(startDate: string, endDate: string): string[] {
  const days: string[] = [];
  let cursor = Date.parse(`${startDate}T15:00:00+08:00`);
  const end = Date.parse(`${endDate}T15:00:00+08:00`);
  const dayMs = 86_400_000;
  while (cursor <= end) {
    const dt = new Date(cursor);
    const dow = dt.getUTCDay();
    if (dow !== 0 && dow !== 6) {
      days.push(dt.toISOString().slice(0, 10));
    }
    cursor += dayMs;
  }
  return days;
}

describe('SI-05 read-only attribution & regime symmetric slicing', () => {
  it('maps every concrete exitReason exhaustively into 5 canonical buckets with OTHER === 0 and computes EXIT_HALF normalized PnL contribution', () => {
    const concreteReasons: Array<{
      readonly reason: string;
      readonly expectedBucket: string;
    }> = [
      { reason: 'S1_INTRADAY_GAP_STOP', expectedBucket: 'S1_STOP' },
      { reason: 'S1_INTRADAY_TOUCH_STOP', expectedBucket: 'S1_STOP' },
      { reason: 'S1_CLOSE_STOP', expectedBucket: 'S1_STOP' },
      { reason: 'S1_TIME_STOP', expectedBucket: 'S1_TIME_STOP' },
      { reason: 'S2_INTRADAY_GAP_STOP', expectedBucket: 'S2_TRAIL' },
      { reason: 'S2_INTRADAY_TOUCH_STOP', expectedBucket: 'S2_TRAIL' },
      { reason: 'S2_CLOSE_STOP', expectedBucket: 'S2_TRAIL' },
      { reason: 'S2_EMA_BREAK', expectedBucket: 'S2_TRAIL' },
      { reason: 'S3_TRACK_A_HALF', expectedBucket: 'S3_TRACK_A' },
      { reason: 'S3_TRACK_A_FULL', expectedBucket: 'S3_TRACK_A' },
      { reason: 'S3_TRACK_A_FULL_LOT_UPGRADE', expectedBucket: 'S3_TRACK_A' },
      { reason: 'S3_INTRADAY_GAP_STOP', expectedBucket: 'S3_TRACK_B' },
      { reason: 'S3_INTRADAY_TOUCH_STOP', expectedBucket: 'S3_TRACK_B' },
      { reason: 'S3_CLOSE_STOP', expectedBucket: 'S3_TRACK_B' },
    ];

    for (const item of concreteReasons) {
      expect(classifyExitReasonBucket(item.reason)).toBe(item.expectedBucket);
    }
    expect(classifyExitReasonBucket('UNKNOWN_FUTURE_REASON')).toBe('OTHER');

    // One split S3 trade: 4000 shares @ +20% (S3_TRACK_A_HALF) + 6000 shares @ +10% (S3_INTRADAY_TOUCH_STOP)
    // Plus one full S1 trade: 5000 shares @ -4% (S1_INTRADAY_TOUCH_STOP)
    const trades: BacktestTradeRecord[] = [
      makeTrade({
        tradeId: 1,
        securityCode: '512480.SH',
        entryDate: '2024-03-04',
        exitDate: '2024-03-08',
        quantity: 4000,
        holdingTradingDays: 4,
        netPnlLi: yuanToLi(800).toString(),
        netReturn: 0.2,
        exitReason: 'S3_TRACK_A_HALF',
        peakStage: 'S3',
        isPartialLeg: true,
      }),
      makeTrade({
        tradeId: 2,
        securityCode: '512480.SH',
        entryDate: '2024-03-04',
        exitDate: '2024-03-11',
        quantity: 6000,
        holdingTradingDays: 7,
        netPnlLi: yuanToLi(600).toString(),
        netReturn: 0.1,
        exitReason: 'S3_INTRADAY_TOUCH_STOP',
        peakStage: 'S3',
        isPartialLeg: false,
      }),
      makeTrade({
        tradeId: 3,
        securityCode: '512010.SH',
        entryDate: '2024-04-02',
        exitDate: '2024-04-03',
        quantity: 5000,
        holdingTradingDays: 1,
        netPnlLi: yuanToLi(-200).toString(),
        netReturn: -0.04,
        exitReason: 'S1_INTRADAY_TOUCH_STOP',
        peakStage: 'S1',
        isPartialLeg: false,
      }),
    ];

    // Also include every single concrete reason in a separate partition check for OTHER === 0
    const allConcreteTrades = concreteReasons.map((c, idx) =>
      makeTrade({
        tradeId: idx + 1,
        entryDate: `2024-01-${String((idx % 20) + 1).padStart(2, '0')}`,
        exitReason: c.reason,
      }),
    );

    const [splitSummary, allConcreteSummary] = buildExitReasonAttribution([
      { partition: ATTRIBUTION_PARTITION_LABELS.IS, trades },
      {
        partition: ATTRIBUTION_PARTITION_LABELS.TEMPORAL_OOS,
        trades: allConcreteTrades,
      },
    ]);

    expect(splitSummary.otherBucketCount).toBe(0);
    expect(splitSummary.totalTrades).toBe(3);
    expect(splitSummary.buckets).toHaveLength(
      CANONICAL_EXIT_REASON_BUCKETS.length,
    );
    expect(splitSummary.totalNetPnlYuan).toBeCloseTo(1200, 6);
    // 0.4 * 0.20 + 0.6 * 0.10 - 0.04 = 0.08 + 0.06 - 0.04 = 0.10
    expect(splitSummary.totalSimplePnlContribPct).toBeCloseTo(0.1, 8);

    const s3TrackABucket = splitSummary.buckets.find(
      (b) => b.bucket === 'S3_TRACK_A',
    )!;
    expect(s3TrackABucket.closedTrades).toBe(1);
    expect(s3TrackABucket.simplePnlContribPct).toBeCloseTo(0.08, 8);

    const s3TrackBBucket = splitSummary.buckets.find(
      (b) => b.bucket === 'S3_TRACK_B',
    )!;
    expect(s3TrackBBucket.closedTrades).toBe(1);
    expect(s3TrackBBucket.simplePnlContribPct).toBeCloseTo(0.06, 8);

    const s1StopBucket = splitSummary.buckets.find(
      (b) => b.bucket === 'S1_STOP',
    )!;
    expect(s1StopBucket.closedTrades).toBe(1);
    expect(s1StopBucket.simplePnlContribPct).toBeCloseTo(-0.04, 8);

    expect(allConcreteSummary.otherBucketCount).toBe(0);
    expect(allConcreteSummary.totalTrades).toBe(concreteReasons.length);

    // Unmapped reason gets surfaced explicitly in OTHER
    const [unmappedSummary] = buildExitReasonAttribution([
      {
        partition: ATTRIBUTION_PARTITION_LABELS.HOLDOUT_OOS,
        trades: [makeTrade({ tradeId: 99, exitReason: 'UNMAPPED_CUSTOM' })],
      },
    ]);
    expect(unmappedSummary.otherBucketCount).toBe(1);
    expect(unmappedSummary.buckets.some((b) => b.bucket === 'OTHER')).toBe(
      true,
    );
  });

  it('separates IS (2019-2024) from Temporal OOS (2025-2026) in annual table, resets annual capital, and assigns trades by exitDate', () => {
    const seedYuan = PORTFOLIO_REFERENCE_SLOTS * SECTOR_IGNITION_SEED_CASH_YUAN;
    const regimeByDate: MarketRegimeByDate = {
      '2023-12-28': {
        regime: 'NON_BULL',
        rawRegime: 'BEAR',
        schmittState: 'BEAR',
      },
      '2023-12-29': {
        regime: 'NON_BULL',
        rawRegime: 'BEAR',
        schmittState: 'BEAR',
      },
      '2024-01-02': {
        regime: 'BULL',
        rawRegime: 'BULL',
        schmittState: 'BULL',
      },
      '2024-01-03': {
        regime: 'NON_BULL',
        rawRegime: 'BEAR',
        schmittState: 'BEAR',
      },
      '2025-01-02': {
        regime: 'BULL',
        rawRegime: 'BULL',
        schmittState: 'BULL',
      },
      '2025-01-03': {
        regime: 'BULL',
        rawRegime: 'BULL',
        schmittState: 'BULL',
      },
    };

    const annual = buildAnnualPerformanceTable({
      portfolioSeedCashYuan: seedYuan,
      inSampleTradingDays: [
        '2023-12-28',
        '2023-12-29',
        '2024-01-02',
        '2024-01-03',
      ],
      inSampleDailyCompoundPnl: [500_000, 500_000, 1_000_000, -500_000],
      inSampleDailySimplePnl: [500_000, 500_000, 1_000_000, -500_000],
      // Cross-year trade entered in 2023-12-29 and exited in 2024-01-03 belongs to 2024
      inSampleTrades: [
        makeTrade({
          tradeId: 1,
          entrySignalDate: '2023-12-28',
          entryDate: '2023-12-29',
          exitDate: '2024-01-03',
          exitReason: 'S2_EMA_BREAK',
        }),
      ],
      temporalOosTradingDays: ['2025-01-02', '2025-01-03'],
      temporalOosDailyCompoundPnl: [200_000, 300_000],
      temporalOosDailySimplePnl: [200_000, 300_000],
      temporalOosTrades: [
        makeTrade({
          tradeId: 2,
          entrySignalDate: '2025-01-02',
          entryDate: '2025-01-03',
          exitDate: '2025-01-03',
          exitReason: 'S1_TIME_STOP',
          netPnlLi: yuanToLi(-100).toString(),
          netReturn: -0.01,
        }),
      ],
      marketRegimeByDate: regimeByDate,
    });

    expect(annual).toHaveLength(3);
    const y2023 = annual.find((r) => r.year === '2023')!;
    const y2024 = annual.find((r) => r.year === '2024')!;
    const y2025 = annual.find((r) => r.year === '2025')!;

    expect(y2023.pool).toBe(ATTRIBUTION_PARTITION_LABELS.IS);
    expect(y2023.bullDaysRatio).toBe(0);
    expect(y2023.closedTrades).toBe(0);
    expect(y2023.compoundTotalReturn).toBeCloseTo(0.1, 8);

    // 2024 resets capital to 10M (500k / 10M = +5%) rather than compounding onto 2023's 11M!
    expect(y2024.pool).toBe(ATTRIBUTION_PARTITION_LABELS.IS);
    expect(y2024.bullDaysRatio).toBeCloseTo(0.5, 8);
    expect(y2024.closedTrades).toBe(1);
    expect(y2024.compoundTotalReturn).toBeCloseTo(0.05, 8);

    expect(y2025.pool).toBe(ATTRIBUTION_PARTITION_LABELS.TEMPORAL_OOS);
    expect(y2025.bullDaysRatio).toBe(1);
    expect(y2025.closedTrades).toBe(1);
    expect(y2025.compoundTotalReturn).toBeCloseTo(0.05, 8);

    const annualNoRegime = buildAnnualPerformanceTable({
      portfolioSeedCashYuan: seedYuan,
      inSampleTradingDays: ['2024-01-02', '2024-01-03'],
      inSampleDailyCompoundPnl: [0, 0],
      inSampleDailySimplePnl: [0, 0],
      inSampleTrades: [],
      temporalOosTradingDays: [],
      temporalOosDailyCompoundPnl: [],
      temporalOosDailySimplePnl: [],
      temporalOosTrades: [],
    });
    expect(annualNoRegime[0].bullDaysRatio).toBeNull();
  });

  it('classifies regime slices strictly by entrySignalDate (immune to post-entry regime perturbation) and preserves Phase 3 baseline', () => {
    const dates = generateTradingWeekdays('2021-11-01', '2025-03-31');
    const seriesList: DailySecuritySeries[] = [
      makeSyntheticSeries({
        securityCode: '512480.SH',
        trackGroup: 'TRACK_00',
        dates,
      }),
      makeSyntheticSeries({
        securityCode: '512010.SH',
        trackGroup: 'TRACK_01',
        dates,
      }),
      makeSyntheticSeries({
        securityCode: '512660.SH',
        trackGroup: 'TRACK_02',
        dates,
      }),
    ];

    const lockedEntry = PHASE2_STUDY_GRID[0];
    const phase3 = runPhase3ExitAblation(seriesList, lockedEntry, {
      inSampleStartDate: '2021-11-01',
      inSampleEndDate: '2024-12-31',
      oosStartDate: '2025-01-01',
      endDate: '2025-03-31',
      ablationGrid: PHASE3_EXIT_ABLATION_GRID,
      allowFallbackWhenBelowThreshold: true,
    });
    const phase3Snapshot = JSON.stringify(phase3);

    const baseRegime: Record<string, DailyMarketRegimeEntry> = {};
    for (let i = 0; i < dates.length; i += 1) {
      const d = dates[i];
      const isBull = i % 2 === 0;
      baseRegime[d] = {
        regime: isBull ? 'BULL' : 'NON_BULL',
        rawRegime: isBull ? 'BULL' : 'BEAR',
        schmittState: isBull ? 'BULL' : 'BEAR',
      };
    }

    const reportWithRegime = runPhase3ReadOnlyAttribution(seriesList, phase3, {
      marketRegimeByDate: baseRegime,
    });
    expect(JSON.stringify(phase3)).toBe(phase3Snapshot);
    expect(reportWithRegime.otherBucketTotalCount).toBe(0);
    expect(reportWithRegime.regimeComparisonRows.length).toBe(4 * 4 * 3);

    // Anti-lookahead test on buildRegimeSymmetricSlicing:
    // Flip regimes strictly AFTER each signal's entrySignalDate on dates where V14_COOLDOWN_5D is unaffected
    // (or verify directly that for V14_COOLDOWN_5D, mutating post-entrySignalDate regimes on exit dates never changes BULL/NON_BULL trade counts).
    const partitioned = partitionTrackGroups(seriesList);
    const baselineRows = buildRegimeSymmetricSlicing({
      partitioned,
      lockedEntryConfig: lockedEntry,
      inSampleStartDate: '2021-11-01',
      inSampleEndDate: '2024-12-31',
      oosStartDate: '2025-01-01',
      endDate: '2025-03-31',
      slippageRatio: 0.00025,
      seedCashLi: SECTOR_IGNITION_SEED_CASH_LI,
      marketRegimeByDate: baseRegime,
    });

    // Mutate all days that are NOT signal days (signal days occur at i % 6 === 1)
    const perturbedAfterSignalRegime: Record<string, DailyMarketRegimeEntry> = {
      ...baseRegime,
    };
    for (let i = 0; i < dates.length; i += 1) {
      if (i % 6 !== 1) {
        const d = dates[i];
        perturbedAfterSignalRegime[d] = {
          regime: 'NON_BULL',
          rawRegime: 'BEAR',
          schmittState: 'BEAR',
        };
      }
    }

    const perturbedRows = buildRegimeSymmetricSlicing({
      partitioned,
      lockedEntryConfig: lockedEntry,
      inSampleStartDate: '2021-11-01',
      inSampleEndDate: '2024-12-31',
      oosStartDate: '2025-01-01',
      endDate: '2025-03-31',
      slippageRatio: 0.00025,
      seedCashLi: SECTOR_IGNITION_SEED_CASH_LI,
      marketRegimeByDate: perturbedAfterSignalRegime,
    });

    for (const segId of Object.values(ATTRIBUTION_SEGMENT_IDS)) {
      for (const slice of [
        REGIME_SLICE_KINDS.ALL,
        REGIME_SLICE_KINDS.BULL,
        REGIME_SLICE_KINDS.NON_BULL,
      ]) {
        const baseV14 = baselineRows.find(
          (r) =>
            r.segmentId === segId &&
            r.slice === slice &&
            r.configId === 'V14_COOLDOWN_5D',
        )!;
        const pertV14 = perturbedRows.find(
          (r) =>
            r.segmentId === segId &&
            r.slice === slice &&
            r.configId === 'V14_COOLDOWN_5D',
        )!;
        expect(pertV14.closedTrades).toBe(baseV14.closedTrades);
        expect(pertV14.simpleProfitFactor).toBe(baseV14.simpleProfitFactor);
      }
    }

    const reportWithoutRegime = runPhase3ReadOnlyAttribution(
      seriesList,
      phase3,
    );
    expect(reportWithoutRegime.regimeComparisonRows).toEqual([]);
    expect(reportWithoutRegime.symmetryFalsification).toBeUndefined();
    expect(reportWithoutRegime.annualPerformance.length).toBeGreaterThan(0);
    expect(reportWithoutRegime.exitReasonPartitions).toHaveLength(3);
  });

  it('emits SYMMETRIC_SUPPORTED, FALSIFIED_IS_OOS_DIVERGENCE, and INCONCLUSIVE_INSUFFICIENT_SAMPLES verdicts deterministically', () => {
    const supported = evaluateSymmetryFalsification(buildSymmetryFixtureRows());
    expect(supported.verdict).toBe('SYMMETRIC_SUPPORTED');
    expect(supported.checks.every((c) => c.passed)).toBe(true);

    const falsifiedTemporal = evaluateSymmetryFalsification(
      buildSymmetryFixtureRows({ temporalBullSwitchPf: 0.99 }),
    );
    expect(falsifiedTemporal.verdict).toBe('FALSIFIED_IS_OOS_DIVERGENCE');
    expect(
      falsifiedTemporal.checks.find(
        (c) => c.checkId === 'TEMPORAL_OOS_BULL_SYMMETRY',
      )?.passed,
    ).toBe(false);

    const falsifiedRetention = evaluateSymmetryFalsification(
      buildSymmetryFixtureRows({ isNonBullSwitchPf: 1.25 }),
    );
    expect(falsifiedRetention.verdict).toBe('FALSIFIED_IS_OOS_DIVERGENCE');
    expect(
      falsifiedRetention.checks.find(
        (c) => c.checkId === 'IS_NON_BULL_S3_RETENTION',
      )?.passed,
    ).toBe(false);

    const inconclusive = evaluateSymmetryFalsification(
      buildSymmetryFixtureRows({
        tradeCount: SYMMETRY_MIN_TRADES_PER_SLICE - 1,
      }),
    );
    expect(inconclusive.verdict).toBe('INCONCLUSIVE_INSUFFICIENT_SAMPLES');
  });
});
