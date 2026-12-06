import { yuanToLi } from '../../trading-shared/money';
import {
  buildPrecomputedSecurityContext,
  runSingleAssetBacktest,
} from './single-asset-backtester';
import {
  EXIT_BASELINE_CONFIG,
  PHASE2_STUDY_GRID,
  PHASE3_EXIT_ABLATION_GRID,
} from './sector-ignition.constants';
import type {
  DailySecuritySeries,
  EntryRuleConfig,
  ExitConfig,
  MarketRegimeByDate,
} from './sector-ignition.types';

function makeDailySeries(params: {
  readonly securityCode?: string;
  readonly cname?: string;
  readonly bars: readonly {
    readonly date: string;
    readonly open: number;
    readonly high: number;
    readonly low: number;
    readonly close: number;
    readonly volume: number;
    readonly atr20?: number;
    readonly clv?: number;
    readonly ema10?: number;
    readonly ema12?: number;
    readonly ema20?: number;
    readonly downBarMaxVol10?: number;
    readonly prevAvgVol20?: number;
    readonly prevMaxVol20?: number;
    readonly isSuspended?: boolean;
    readonly tradable?: boolean;
  }[];
}): DailySecuritySeries {
  const securityCode = params.securityCode ?? '512480.SH';
  const cname = params.cname ?? '半导体ETF';
  const len = params.bars.length;

  const timestampMs = params.bars.map((b) =>
    Date.parse(`${b.date}T15:00:00+08:00`),
  );
  const tradingDays = params.bars.map((b) => b.date);
  const open = params.bars.map((b) => b.open);
  const high = params.bars.map((b) => b.high);
  const low = params.bars.map((b) => b.low);
  const close = params.bars.map((b) => b.close);
  const volume = params.bars.map((b) => b.volume);
  const amount = params.bars.map((b) => b.close * b.volume);
  const adjFactor = params.bars.map(() => 1);
  const isSuspended = params.bars.map((b) => b.isSuspended ?? false);
  const tradableMask = params.bars.map((b) => b.tradable ?? true);

  const ema10 = params.bars.map((b) => b.ema10 ?? 0.99);
  const ema12 = params.bars.map((b) => b.ema12 ?? 0.985);
  const ema20 = params.bars.map((b) => b.ema20 ?? 0.97);
  const sma10 = [...ema10];
  const sma12 = [...ema12];
  const sma20 = [...ema20];
  const clv = params.bars.map((b) => {
    if (b.clv !== undefined) return b.clv;
    return b.high === b.low ? 0.5 : (b.close - b.low) / (b.high - b.low);
  });
  const prevClose = params.bars.map((_, i) =>
    i > 0 ? params.bars[i - 1].close : params.bars[0].close,
  );
  const prevHigh = params.bars.map((_, i) =>
    i > 0 ? params.bars[i - 1].high : params.bars[0].high,
  );
  const prevLow = params.bars.map((_, i) =>
    i > 0 ? params.bars[i - 1].low : params.bars[0].low,
  );
  const prevVol = params.bars.map((_, i) =>
    i > 0 ? params.bars[i - 1].volume : params.bars[0].volume,
  );
  const closeLag3 = params.bars.map((_, i) =>
    i >= 3 ? params.bars[i - 3].close : null,
  );
  const closeLag5 = params.bars.map((_, i) =>
    i >= 5 ? params.bars[i - 5].close : null,
  );
  const atr20 = params.bars.map((b) => b.atr20 ?? 0.04);
  const downBarMaxVol10 = params.bars.map(
    (b) => b.downBarMaxVol10 ?? 1_000_000,
  );
  const prevAvgVol20 = params.bars.map((b) => b.prevAvgVol20 ?? 800_000);
  const prevMaxVol20 = params.bars.map((b) => b.prevMaxVol20 ?? 1_500_000);
  const prevMaxClose15 = params.bars.map(() => 1.0);
  const prevMinClose15 = params.bars.map(() => 0.94);
  const prevMinLow10 = params.bars.map(() => 0.93);
  const prevMinLow20 = params.bars.map(() => 0.9);
  const prevEma10 = params.bars.map((_, i) => (i > 0 ? ema10[i - 1] : 0.985));
  const prevSma10 = [...prevEma10];

  return {
    securityCode,
    meta: {
      securityCode,
      cname,
      trackGroup: 'CHIP_TRACK',
      themeGroup: 'TECH',
      listDate: '2018-01-01',
    },
    length: len,
    timestampMs,
    tradingDays,
    open,
    high,
    low,
    close,
    volume,
    amount,
    adjFactor,
    isSuspended,
    tradableMask,
    ema10,
    ema12,
    ema20,
    sma10,
    sma12,
    sma20,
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
    prevMaxClose15,
    prevMinClose15,
    prevMinLow10,
    prevMinLow20,
    prevEma10,
    prevSma10,
  };
}

const POCKET_PIVOT_ENTRY: EntryRuleConfig = PHASE2_STUDY_GRID[0];

describe('SI-05 single-asset-backtester', () => {
  it('enforces T+1 freeze on fill day and executes pre-committed intraday stop on day+1', () => {
    // Day 0: prev baseline (non-entry)
    // Day 1: POCKET_PIVOT signal (open=0.96, low=0.955, close=1.00, atr=0.04 => stop=0.951)
    // Day 2 (Fill day): open=1.00, intraday low plunges to 0.93 < 0.951, closes at 1.005 (T+1 locked -> CANNOT sell on Day 2!)
    // Day 3 (T+1 unlocked): open=0.99, low=0.945 <= 0.951, high=1.08 -> Step 2 stops out at 0.951 BEFORE high=1.08!
    const series = makeDailySeries({
      bars: [
        {
          date: '2024-04-01',
          open: 0.96,
          high: 0.97,
          low: 0.95,
          close: 0.96,
          volume: 700_000,
        },
        {
          date: '2024-04-02',
          open: 0.96,
          high: 1.005,
          low: 0.955,
          close: 1.0,
          volume: 1_500_000,
          clv: 0.9,
        },
        {
          date: '2024-04-03',
          open: 1.0,
          high: 1.01,
          low: 0.93,
          close: 1.005,
          volume: 900_000,
          tradable: true,
        },
        {
          date: '2024-04-04',
          open: 0.99,
          high: 1.08,
          low: 0.945,
          close: 1.07,
          volume: 900_000,
          tradable: false,
        },
      ],
    });

    const result = runSingleAssetBacktest(
      series,
      POCKET_PIVOT_ENTRY,
      EXIT_BASELINE_CONFIG,
      {
        evalStartDate: '2024-04-01',
        evalEndDate: '2024-04-04',
        slippageRatio: 0,
      },
    );

    expect(result.trades).toHaveLength(1);
    const trade = result.trades[0];
    expect(trade.entrySignalDate).toBe('2024-04-02');
    expect(trade.entryDate).toBe('2024-04-03');
    // Must NOT sell on Day 2 (2024-04-03) due to T+1 lock; must stop on Day 3 at prevStop (0.951)
    expect(trade.exitDate).toBe('2024-04-04');
    expect(trade.exitPriceLi).toBe(yuanToLi(0.951).toString());
    expect(trade.exitReason).toBe('S1_INTRADAY_TOUCH_STOP');
  });

  it('rejects buy on front-ratio one-word limit-up and defers sell on one-word limit-down', () => {
    const series = makeDailySeries({
      bars: [
        {
          date: '2024-05-06',
          open: 0.96,
          high: 0.97,
          low: 0.95,
          close: 0.96,
          volume: 700_000,
        },
        // Signal 1 on 05-07 -> next day 05-08 is +9.7% one-word limit-up (front_ratio tolerance 0.005)
        {
          date: '2024-05-07',
          open: 0.96,
          high: 1.005,
          low: 0.955,
          close: 1.0,
          volume: 1_500_000,
          clv: 0.9,
        },
        {
          date: '2024-05-08',
          open: 1.097,
          high: 1.097,
          low: 1.097,
          close: 1.097,
          volume: 100_000,
          clv: 0.5,
        },
        // Signal 2 on 05-09 (normal bar) -> fills at 05-10 open=1.00
        {
          date: '2024-05-09',
          open: 0.96,
          high: 1.005,
          low: 0.955,
          close: 1.0,
          volume: 1_500_000,
          clv: 0.9,
          ema10: 0.99,
          ema20: 0.97,
        },
        {
          date: '2024-05-10',
          open: 1.0,
          high: 1.02,
          low: 0.99,
          close: 1.01,
          volume: 900_000,
        },
        // 05-13 gaps down to -9.7% one-word limit-down (0.912) -> blocked! Cannot sell on 05-13
        {
          date: '2024-05-13',
          open: 0.912,
          high: 0.912,
          low: 0.912,
          close: 0.912,
          volume: 50_000,
          clv: 0.5,
        },
        // 05-14 opens normally at 0.90 -> pending sell fills at 0.90
        {
          date: '2024-05-14',
          open: 0.9,
          high: 0.92,
          low: 0.89,
          close: 0.91,
          volume: 1_000_000,
        },
      ],
    });

    const result = runSingleAssetBacktest(
      series,
      POCKET_PIVOT_ENTRY,
      EXIT_BASELINE_CONFIG,
      {
        evalStartDate: '2024-05-06',
        evalEndDate: '2024-05-14',
        slippageRatio: 0,
      },
    );

    expect(result.metrics.limitUpRejectedCount).toBe(1);
    expect(result.metrics.limitDownDelayedCount).toBe(1);
    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].entryDate).toBe('2024-05-10');
    expect(result.trades[0].exitDate).toBe('2024-05-14');
    expect(result.trades[0].exitPriceLi).toBe(yuanToLi(0.9).toString());
  });

  it('never liquidates an open holding when tradableMask turns false and preserves ETF zero stamp duty', () => {
    // 05-15 signal -> 05-16 buy; then tradableMask=false on 05-17..05-20 while price climbs into S2
    const series = makeDailySeries({
      bars: [
        {
          date: '2024-06-03',
          open: 0.96,
          high: 0.97,
          low: 0.95,
          close: 0.96,
          volume: 700_000,
        },
        {
          date: '2024-06-04',
          open: 0.96,
          high: 1.005,
          low: 0.955,
          close: 1.0,
          volume: 1_500_000,
          clv: 0.9,
        },
        {
          date: '2024-06-05',
          open: 1.0,
          high: 1.06,
          low: 0.995,
          close: 1.055,
          volume: 900_000,
          tradable: true,
        },
        {
          date: '2024-06-06',
          open: 1.055,
          high: 1.08,
          low: 1.045,
          close: 1.07,
          volume: 900_000,
          tradable: false,
        },
        {
          date: '2024-06-07',
          open: 1.07,
          high: 1.09,
          low: 1.06,
          close: 1.08,
          volume: 900_000,
          tradable: false,
        },
      ],
    });

    const result = runSingleAssetBacktest(
      series,
      POCKET_PIVOT_ENTRY,
      EXIT_BASELINE_CONFIG,
      {
        evalStartDate: '2024-06-03',
        evalEndDate: '2024-06-07',
        slippageRatio: 0,
      },
    );

    // Should remain holding (0 closed trades), not liquidated by tradableMask=false!
    expect(result.trades).toHaveLength(0);
    expect(result.metrics.compoundTotalReturn).toBeGreaterThan(0.07);
    expect(result.metrics.simpleTotalReturn).toBeCloseTo(
      result.metrics.compoundTotalReturn,
      4,
    );
  });

  it('executes S3 Track A EXIT_HALF with 100-share rounding and upgrades <200 shares to EXIT_FULL', () => {
    // High price ETF (~9,400 CNY/share -> 100 shares = 940,000 CNY -> cannot split into two >=100 lots!)
    const expensiveBars = [
      {
        date: '2024-07-01',
        open: 8900,
        high: 9000,
        low: 8800,
        close: 8900,
        volume: 700_000,
        atr20: 400,
        ema10: 8800,
        ema12: 8750,
        ema20: 8700,
      },
      {
        date: '2024-07-02',
        open: 8900,
        high: 9450,
        low: 8850,
        close: 9400,
        volume: 1_500_000,
        atr20: 400,
        clv: 0.9,
        ema10: 8900,
        ema12: 8850,
        ema20: 8700,
      },
      // Fill at 9400 -> 100 shares (cannot split 100 into two >=100-share halves!)
      {
        date: '2024-07-03',
        open: 9400,
        high: 11200,
        low: 9350,
        close: 11100,
        volume: 1_600_000,
        atr20: 400,
        clv: 0.35,
        ema10: 9400,
        ema12: 9300,
        ema20: 8900,
        prevAvgVol20: 800_000,
      },
      {
        date: '2024-07-04',
        open: 11000,
        high: 11100,
        low: 10900,
        close: 11000,
        volume: 900_000,
        atr20: 400,
        ema10: 9600,
        ema12: 9500,
        ema20: 9100,
      },
    ];
    const series = makeDailySeries({
      bars: expensiveBars.map((b, i) => ({
        ...b,
        prevAvgVol20: b.prevAvgVol20 ?? 800_000,
        downBarMaxVol10: 1_000_000,
        ...(i === 0 ? {} : {}),
      })),
    });

    const result = runSingleAssetBacktest(
      series,
      POCKET_PIVOT_ENTRY,
      EXIT_BASELINE_CONFIG,
      {
        evalStartDate: '2024-07-01',
        evalEndDate: '2024-07-04',
        slippageRatio: 0,
      },
    );

    expect(result.trades).toHaveLength(1);
    expect(result.trades[0].quantity).toBe(100);
    expect(result.trades[0].exitReason).toBe('S3_TRACK_A_FULL_LOT_UPGRADE');
    expect(result.trades[0].isPartialLeg).toBe(false);
  });

  it('splits >=200 shares cleanly on S3 Track A EXIT_HALF and respects cooldownTradingDays', () => {
    const configWithCooldown: ExitConfig = {
      ...EXIT_BASELINE_CONFIG,
      cooldownTradingDays: 3,
    };
    const series = makeDailySeries({
      bars: [
        {
          date: '2024-08-01',
          open: 0.96,
          high: 0.97,
          low: 0.95,
          close: 0.96,
          volume: 700_000,
        },
        {
          date: '2024-08-02',
          open: 0.96,
          high: 1.005,
          low: 0.955,
          close: 1.0,
          volume: 1_500_000,
          clv: 0.9,
        },
        // Fill day 08-05: spikes to S3 + Track A climax volume + upper shadow -> queues EXIT_HALF for 08-06 open
        {
          date: '2024-08-05',
          open: 1.0,
          high: 1.22,
          low: 0.995,
          close: 1.15,
          volume: 1_800_000,
          clv: 0.3,
        },
        // 08-06: EXIT_HALF sells 50% at 1.15; remaining half stays open until intraday stop
        {
          date: '2024-08-06',
          open: 1.15,
          high: 1.18,
          low: 1.13,
          close: 1.16,
          volume: 900_000,
          clv: 0.6,
        },
        // 08-07: gaps down below stop -> closes remaining half
        {
          date: '2024-08-07',
          open: 1.05,
          high: 1.06,
          low: 1.04,
          close: 1.05,
          volume: 900_000,
        },
        // 08-08 & 08-09: entry pattern repeats, but cooldownTradingDays=3 blocks re-entry on 08-08 and 08-09!
        {
          date: '2024-08-08',
          open: 0.96,
          high: 1.005,
          low: 0.955,
          close: 1.0,
          volume: 1_500_000,
          clv: 0.9,
          ema10: 0.99,
          ema20: 0.97,
        },
        {
          date: '2024-08-09',
          open: 1.0,
          high: 1.02,
          low: 0.99,
          close: 1.01,
          volume: 900_000,
        },
      ],
    });

    const result = runSingleAssetBacktest(
      series,
      POCKET_PIVOT_ENTRY,
      configWithCooldown,
      {
        evalStartDate: '2024-08-01',
        evalEndDate: '2024-08-09',
        slippageRatio: 0,
      },
    );

    expect(result.trades).toHaveLength(2);
    expect(result.trades[0].isPartialLeg).toBe(true);
    expect(result.trades[0].exitReason).toBe('S3_TRACK_A_HALF');
    expect(result.trades[0].quantity % 100).toBe(0);
    expect(result.trades[1].isPartialLeg).toBe(false);
    expect(result.trades[1].quantity % 100).toBe(0);
    expect(result.trades[0].quantity + result.trades[1].quantity).toBe(950_000);
    // Cooldown prevented re-entry on 08-09
    expect(result.trades.every((t) => t.entryDate === '2024-08-05')).toBe(true);
  });

  it('keeps fixed-1M simple return distinct from compound return across multiple profitable trades', () => {
    const series = makeDailySeries({
      bars: [
        {
          date: '2024-09-02',
          open: 0.96,
          high: 0.97,
          low: 0.95,
          close: 0.96,
          volume: 700_000,
        },
        // Trade 1: signal 09-03 -> buy 09-04 @ 1.00 -> S3 jump 09-04 -> gap stop 09-05 @ 1.20 (+20%)
        {
          date: '2024-09-03',
          open: 0.96,
          high: 1.005,
          low: 0.955,
          close: 1.0,
          volume: 1_500_000,
          clv: 0.9,
        },
        {
          date: '2024-09-04',
          open: 1.0,
          high: 1.25,
          low: 0.995,
          close: 1.24,
          volume: 1_000_000,
          clv: 0.95,
        },
        {
          date: '2024-09-05',
          open: 1.2,
          high: 1.2,
          low: 1.19,
          close: 1.2,
          volume: 900_000,
        },
        // Trade 2: signal 09-06 -> buy 09-09 @ 1.00 -> S3 jump 09-09 -> gap stop 09-10 @ 1.20 (+20%)
        {
          date: '2024-09-06',
          open: 0.96,
          high: 1.005,
          low: 0.955,
          close: 1.0,
          volume: 1_500_000,
          clv: 0.9,
          ema10: 0.99,
          ema20: 0.97,
        },
        {
          date: '2024-09-09',
          open: 1.0,
          high: 1.25,
          low: 0.995,
          close: 1.24,
          volume: 1_000_000,
          clv: 0.95,
        },
        {
          date: '2024-09-10',
          open: 1.2,
          high: 1.2,
          low: 1.19,
          close: 1.2,
          volume: 900_000,
        },
      ],
    });

    const result = runSingleAssetBacktest(
      series,
      POCKET_PIVOT_ENTRY,
      EXIT_BASELINE_CONFIG,
      {
        evalStartDate: '2024-09-02',
        evalEndDate: '2024-09-10',
        slippageRatio: 0,
      },
    );

    expect(result.trades).toHaveLength(2);
    // Compound (~1.19 * 1.19 - 1 ≈ 0.416) > Simple (0.19 + 0.19 = 0.38)
    expect(result.metrics.compoundTotalReturn).toBeGreaterThan(
      result.metrics.simpleTotalReturn,
    );
  });

  it('matches legacy path bit-for-bit via PrecomputedSecurityContext + pnlSink and isolates S1 stop mode for V02/V03', () => {
    // Signal bar 2024-07-02: open=0.96, low=0.955, close=1.00, atr=0.04 => bodyMid=0.980
    // V00 stop = 0.951, V02 (ENTRY_OPEN) stop = 0.960, V03 (BODY_MID) stop = 0.980
    // Day+1 (07-03): fill @ 1.00; Day+2 (07-04): low=0.975 (triggers V03 @ 0.980, survives V02 & V00!)
    // Day+3 (07-05): low=0.958 (triggers V02 @ 0.960, survives V00!)
    const series = makeDailySeries({
      bars: [
        {
          date: '2024-07-01',
          open: 0.96,
          high: 0.97,
          low: 0.95,
          close: 0.96,
          volume: 700_000,
        },
        {
          date: '2024-07-02',
          open: 0.96,
          high: 1.005,
          low: 0.955,
          close: 1.0,
          volume: 1_500_000,
          clv: 0.9,
          ema10: 0.99,
          ema20: 0.97,
        },
        {
          date: '2024-07-03',
          open: 1.0,
          high: 1.02,
          low: 0.995,
          close: 1.01,
          volume: 900_000,
        },
        {
          date: '2024-07-04',
          open: 0.99,
          high: 1.01,
          low: 0.975,
          close: 1.0,
          volume: 900_000,
        },
        {
          date: '2024-07-05',
          open: 0.99,
          high: 1.0,
          low: 0.958,
          close: 0.995,
          volume: 900_000,
        },
        {
          date: '2024-07-08',
          open: 0.995,
          high: 1.03,
          low: 0.99,
          close: 1.02,
          volume: 900_000,
        },
        {
          date: '2024-07-09',
          open: 1.02,
          high: 1.02,
          low: 1.01,
          close: 1.02,
          volume: 800_000,
        },
      ],
    });

    const calendarDayToIndex = new Map<string, number>();
    series.tradingDays.forEach((day, idx) => calendarDayToIndex.set(day, idx));

    const evalStartDate = '2024-07-01';
    const evalEndDate = '2024-07-09';
    const precomputed = buildPrecomputedSecurityContext(
      series,
      POCKET_PIVOT_ENTRY,
      evalStartDate,
      evalEndDate,
      calendarDayToIndex,
    );

    const signalObj = precomputed.entrySignals[1];
    expect(signalObj).not.toBeNull();
    expect(
      Object.prototype.hasOwnProperty.call(signalObj, 's1SlInitMode'),
    ).toBe(false);
    expect(
      Object.prototype.hasOwnProperty.call(signalObj, 'initialDefensePriceLi'),
    ).toBe(false);

    const v00 = EXIT_BASELINE_CONFIG;
    const v02 = PHASE3_EXIT_ABLATION_GRID.find(
      (v) => v.config.variantId === 'V02_S1_ENTRY_OPEN',
    )!.config;
    const v03 = PHASE3_EXIT_ABLATION_GRID.find(
      (v) => v.config.variantId === 'V03_S1_BODY_MID',
    )!.config;

    for (const cfg of [v00, v02, v03]) {
      const legacyRun = runSingleAssetBacktest(
        series,
        POCKET_PIVOT_ENTRY,
        cfg,
        {
          evalStartDate,
          evalEndDate,
          slippageRatio: 0,
        },
      );
      const preRun = runSingleAssetBacktest(series, POCKET_PIVOT_ENTRY, cfg, {
        evalStartDate,
        evalEndDate,
        slippageRatio: 0,
        precomputed,
      });
      expect(preRun).toEqual(legacyRun);

      const sinkCompoundPnl = new Float64Array(series.length);
      const sinkSimplePnl = new Float64Array(series.length);
      const sinkRun = runSingleAssetBacktest(series, POCKET_PIVOT_ENTRY, cfg, {
        evalStartDate,
        evalEndDate,
        slippageRatio: 0,
        computeRiskMetrics: false,
        precomputed,
        pnlSink: {
          dailyCompoundPnl: sinkCompoundPnl,
          dailySimplePnl: sinkSimplePnl,
          calendarDayIndices: precomputed.calendarDayIndices!,
        },
      });
      expect(sinkRun.trades).toEqual(legacyRun.trades);
      expect(sinkRun.metrics.limitUpRejectedCount).toBe(
        legacyRun.metrics.limitUpRejectedCount,
      );
      expect(sinkRun.metrics.limitDownDelayedCount).toBe(
        legacyRun.metrics.limitDownDelayedCount,
      );
    }

    const r00 = runSingleAssetBacktest(series, POCKET_PIVOT_ENTRY, v00, {
      evalStartDate,
      evalEndDate,
      slippageRatio: 0,
      precomputed,
    });
    const r02 = runSingleAssetBacktest(series, POCKET_PIVOT_ENTRY, v02, {
      evalStartDate,
      evalEndDate,
      slippageRatio: 0,
      precomputed,
    });
    const r03 = runSingleAssetBacktest(series, POCKET_PIVOT_ENTRY, v03, {
      evalStartDate,
      evalEndDate,
      slippageRatio: 0,
      precomputed,
    });

    expect(r03.trades[0].exitDate).toBe('2024-07-04');
    expect(r03.trades[0].exitPriceLi).toBe(yuanToLi(0.98).toString());
    expect(r02.trades[0].exitDate).toBe('2024-07-05');
    expect(r02.trades[0].exitPriceLi).toBe(yuanToLi(0.96).toString());
    expect(r00.trades[0].exitDate).toBe('2024-07-08');
    expect(r00.trades[0].exitReason).toBe('S1_TIME_STOP');
  });

  it('enforces causal mid-trade regime switching (BULL->NON_BULL->BULL), Step 2 regime invariance, and ALWAYS bit-identity', () => {
    // 09-02: baseline
    // 09-03: POCKET_PIVOT signal (anchor=1.00, atr0=0.04 => S2>=1.048, S3>=1.14)
    // 09-04 (fill day, BULL): spikes to close=1.15, high=1.16 -> under NON_BULL_ONLY stays S2 (stop=1.16-2.2*0.04=1.072), whereas ALWAYS jumps to S3 (stop=1.124)
    // 09-05 (BULL): low=1.10 (S3 would stop at 1.124! S2 survives because stop=1.072!), closes=1.16 -> stays S2
    // 09-06 (NON_BULL): low=1.14, close=1.17, high=1.18 -> promotes S2 -> S3 (stop=1.18-0.9*0.04=1.144)
    // 09-09 (BULL): open=1.16, low=1.14 -> Step 2 hits S3 frozen stop 1.144 (even though 09-09 is BULL, S3 was NOT downgraded!)
    const series = makeDailySeries({
      bars: [
        {
          date: '2024-09-02',
          open: 0.96,
          high: 0.97,
          low: 0.95,
          close: 0.96,
          volume: 700_000,
        },
        {
          date: '2024-09-03',
          open: 0.96,
          high: 1.005,
          low: 0.955,
          close: 1.0,
          volume: 1_500_000,
          clv: 0.9,
        },
        {
          date: '2024-09-04',
          open: 1.0,
          high: 1.16,
          low: 0.995,
          close: 1.15,
          volume: 900_000,
          clv: 0.85,
        },
        {
          date: '2024-09-05',
          open: 1.15,
          high: 1.17,
          low: 1.1,
          close: 1.16,
          volume: 900_000,
          clv: 0.8,
        },
        {
          date: '2024-09-06',
          open: 1.16,
          high: 1.18,
          low: 1.14,
          close: 1.17,
          volume: 900_000,
          clv: 0.8,
        },
        {
          date: '2024-09-09',
          open: 1.16,
          high: 1.17,
          low: 1.14,
          close: 1.15,
          volume: 900_000,
          clv: 0.5,
        },
      ],
    });

    const regimeMap: MarketRegimeByDate = {
      '2024-09-02': {
        regime: 'BULL',
        rawRegime: 'BULL',
        schmittState: 'BULL',
      },
      '2024-09-03': {
        regime: 'BULL',
        rawRegime: 'BULL',
        schmittState: 'BULL',
      },
      '2024-09-04': {
        regime: 'BULL',
        rawRegime: 'BULL',
        schmittState: 'BULL',
      },
      '2024-09-05': {
        regime: 'BULL',
        rawRegime: 'BULL',
        schmittState: 'BULL',
      },
      '2024-09-06': {
        regime: 'NON_BULL',
        rawRegime: 'BEAR',
        schmittState: 'BEAR',
      },
      '2024-09-09': {
        regime: 'BULL',
        rawRegime: 'BULL',
        schmittState: 'BULL',
      },
    };

    const alwaysWithoutRegime = runSingleAssetBacktest(
      series,
      POCKET_PIVOT_ENTRY,
      EXIT_BASELINE_CONFIG,
      {
        evalStartDate: '2024-09-02',
        evalEndDate: '2024-09-09',
        slippageRatio: 0,
      },
    );
    const alwaysWithRegime = runSingleAssetBacktest(
      series,
      POCKET_PIVOT_ENTRY,
      { ...EXIT_BASELINE_CONFIG, s3RegimeGateMode: 'ALWAYS' },
      {
        evalStartDate: '2024-09-02',
        evalEndDate: '2024-09-09',
        slippageRatio: 0,
        marketRegimeByDate: regimeMap,
      },
    );
    expect(alwaysWithRegime).toEqual(alwaysWithoutRegime);
    // ALWAYS jumped to S3 on 09-04 and stopped out on 09-05 @ 1.124
    expect(alwaysWithoutRegime.trades[0].exitDate).toBe('2024-09-05');
    expect(alwaysWithoutRegime.trades[0].exitReason).toBe(
      'S3_INTRADAY_TOUCH_STOP',
    );

    const switchedConfig: ExitConfig = {
      ...EXIT_BASELINE_CONFIG,
      s3RegimeGateMode: 'NON_BULL_ONLY',
    };
    const switchedRun = runSingleAssetBacktest(
      series,
      POCKET_PIVOT_ENTRY,
      switchedConfig,
      {
        evalStartDate: '2024-09-02',
        evalEndDate: '2024-09-09',
        slippageRatio: 0,
        marketRegimeByDate: regimeMap,
      },
    );
    expect(switchedRun.trades).toHaveLength(1);
    expect(switchedRun.trades[0].exitDate).toBe('2024-09-09');
    expect(switchedRun.trades[0].exitPriceLi).toBe(yuanToLi(1.144).toString());
    expect(switchedRun.trades[0].exitReason).toBe('S3_INTRADAY_TOUCH_STOP');

    // Step 2 intraday stop invariance: mutating day-T (09-09) regime to NON_BULL MUST NOT alter Step 2 exit
    const perturbedDayTRegime: MarketRegimeByDate = {
      ...regimeMap,
      '2024-09-09': {
        regime: 'NON_BULL',
        rawRegime: 'BEAR',
        schmittState: 'BEAR',
      },
    };
    const switchedPerturbed = runSingleAssetBacktest(
      series,
      POCKET_PIVOT_ENTRY,
      switchedConfig,
      {
        evalStartDate: '2024-09-02',
        evalEndDate: '2024-09-09',
        slippageRatio: 0,
        marketRegimeByDate: perturbedDayTRegime,
      },
    );
    expect(switchedPerturbed).toEqual(switchedRun);
  });
});
