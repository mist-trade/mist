import {
  runPhase2EntryStudy,
  selectWinningEntryVariant,
} from './entry-mfe-evaluator';
import { PHASE2_STUDY_GRID } from './sector-ignition.constants';
import type {
  DailySecuritySeries,
  Phase2VariantReport,
} from './sector-ignition.types';

function makeStudySeries(params: {
  securityCode: string;
  cname?: string;
  trackGroup: string;
  themeGroup?: string;
  tradingDays: string[];
  open: number[];
  high: number[];
  low: number[];
  close: number[];
  volume?: number[];
  isSuspended?: boolean[];
  tradableMask?: boolean[];
  atr20?: (number | null)[];
  clv?: (number | null)[];
}): DailySecuritySeries {
  const n = params.tradingDays.length;
  const fill = <T>(v: T): T[] => Array.from({ length: n }, () => v);
  const timestampMs = params.tradingDays.map((day) =>
    Date.parse(`${day}T15:00:00+08:00`),
  );
  const prevClose = params.close.map((_, idx) =>
    idx === 0 ? params.close[0] : params.close[idx - 1],
  );
  const prevHigh = params.high.map((_, idx) =>
    idx === 0 ? params.high[0] : params.high[idx - 1],
  );
  const prevLow = params.low.map((_, idx) =>
    idx === 0 ? params.low[0] : params.low[idx - 1],
  );

  return {
    securityCode: params.securityCode,
    meta: {
      securityCode: params.securityCode,
      cname: params.cname ?? '半导体ETF',
      trackGroup: params.trackGroup,
      themeGroup: params.themeGroup ?? 'TECH',
    },
    length: n,
    timestampMs,
    tradingDays: params.tradingDays,
    open: params.open,
    high: params.high,
    low: params.low,
    close: params.close,
    volume: params.volume ?? fill(2_000_000),
    amount: fill(100_000_000),
    adjFactor: fill(1.0),
    isSuspended: params.isSuspended ?? fill(false),
    tradableMask: params.tradableMask ?? fill(true),
    ema10: fill(1.01),
    ema12: fill(1.005),
    ema20: fill(1.0),
    sma10: fill(1.01),
    sma12: fill(1.005),
    sma20: fill(1.0),
    clv: params.clv ?? fill(0.85),
    prevClose,
    prevHigh,
    prevLow,
    prevVol: fill(1_000_000),
    closeLag3: fill(0.95),
    closeLag5: fill(0.94),
    atr20: params.atr20 ?? fill(0.03),
    downBarMaxVol10: fill(1_000_000),
    prevAvgVol20: fill(1_000_000),
    prevMaxVol20: fill(1_500_000),
    prevMaxClose15: fill(1.01),
    prevMinClose15: fill(0.95),
    prevMinLow10: fill(0.94),
    prevMinLow20: fill(0.93),
    prevEma10: fill(1.0),
    prevSma10: fill(1.0),
  };
}

function makeTradingDays(startIso: string, count: number): string[] {
  const startMs = Date.parse(`${startIso}T00:00:00Z`);
  return Array.from({ length: count }, (_, i) => {
    const d = new Date(startMs + i * 86_400_000);
    return d.toISOString().slice(0, 10);
  });
}

describe('SI-04 entry-mfe-evaluator', () => {
  const pocketPivot = PHASE2_STUDY_GRID[0];

  it('computes exact open[T+1] forward returns, MFE/MAE, tailHitRate2Atr, and enforces signalGapBars', () => {
    // 14 bars: signal fires at index 1 (and index 2 suppressed by gap=3)
    const days = makeTradingDays('2024-05-01', 14);
    const open = [
      1.0, 1.0, 1.0, 1.02, 1.03, 1.05, 1.04, 1.06, 1.08, 1.07, 1.09, 1.1, 1.11,
      1.12,
    ];
    const high = [
      1.01, 1.05, 1.04, 1.06, 1.07, 1.1, 1.08, 1.12, 1.14, 1.11, 1.13, 1.15,
      1.16, 1.17,
    ];
    const low = [
      0.99, 0.995, 0.995, 1.0, 1.01, 1.02, 1.01, 1.03, 1.04, 1.04, 1.05, 1.06,
      1.07, 1.08,
    ];
    const close = [
      1.0, 1.04, 1.03, 1.04, 1.05, 1.08, 1.06, 1.1, 1.12, 1.09, 1.11, 1.13,
      1.14, 1.15,
    ];

    // Holdout track (TRK_0 -> index 0) + IS track (TRK_1 -> index 1)
    const holdout = makeStudySeries({
      securityCode: '510000.SH',
      trackGroup: 'TRK_0',
      tradingDays: days,
      open,
      high,
      low,
      close,
    });
    const inSample = makeStudySeries({
      securityCode: '512480.SH',
      trackGroup: 'TRK_1',
      themeGroup: 'SEMI',
      tradingDays: days,
      open,
      high,
      low,
      close,
      // Only trigger at index 1 and 2 (bar 1 & 2 bullish, later bars bearish so no new triggers)
      tradableMask: days.map((_, idx) => idx === 1 || idx === 2),
    });

    const result = runPhase2EntryStudy([holdout, inSample], {
      variants: [pocketPivot],
      signalGapBars: 3,
    });

    expect(result.inSampleTrackCount).toBe(1);
    expect(result.holdoutTrackCount).toBe(1);
    const report = result.variantReports[0];
    expect(report.rawTriggerCount).toBe(2);
    expect(report.spacedTriggerCount).toBe(1);
    expect(report.executableEventCount).toBe(1);
    expect(report.coveredSecurityCount).toBe(1);

    // Signal at i=1 (close[1]=1.04), entry at i+1=2 (open[2]=1.0)
    //Wait: at i=2, open[2]=1.0 => overnightGapPct = (1.0 - 1.04)/1.04
    expect(report.meanOvernightGapPct).toBeCloseTo((1.0 - 1.04) / 1.04, 10);
    // 5-day forward: i=1 -> end=6 (k=2..6): open=1.0, close[6]=1.06, maxHigh=1.10, minLow=0.995
    expect(report.horizons[5].sampleCount).toBe(1);
    expect(report.horizons[5].meanReturn).toBeCloseTo(0.06, 10);
    expect(report.horizons[5].meanMfe).toBeCloseTo(0.1, 10);
    expect(report.horizons[5].meanMae).toBeCloseTo(-0.005, 10);
    expect(report.horizons[5].mfeMaeRatio).toBeCloseTo(0.1 / 0.005, 6);
    // 10-day forward: end=11 (k=2..11): maxHigh=1.15 => mfe=0.15 >= 2*0.03/1.0=0.06 => hit=1.0
    expect(report.tailHitRate2Atr).toBe(1);
    expect(report.byYear[0].key).toBe('2024');
    expect(report.byThemeGroup[0].key).toBe('SEMI');
    expect(result.selection.passedPhase2Gate).toBe(false);
    expect(result.selection.diagnosticCode).toBe('NO_ELIGIBLE_ENTRY_VARIANT');
  });

  it('excludes front-ratio one-word limit-up T+1 bars using toleranceRatio = 0.005', () => {
    const days = makeTradingDays('2024-06-01', 12);
    // Index 1 triggers signal; index 2 is +9.6% four-price flat bar (excluded as one-word limit-up)
    const open = [
      1.0, 1.0, 1.13984, 1.05, 1.06, 1.07, 1.08, 1.09, 1.1, 1.11, 1.12, 1.13,
    ];
    const high = [
      1.0, 1.05, 1.13984, 1.06, 1.07, 1.08, 1.09, 1.1, 1.11, 1.12, 1.13, 1.14,
    ];
    const low = [
      1.0, 0.995, 1.13984, 1.04, 1.05, 1.06, 1.07, 1.08, 1.09, 1.1, 1.11, 1.12,
    ];
    const close = [
      1.0, 1.04, 1.13984, 1.05, 1.06, 1.07, 1.08, 1.09, 1.1, 1.11, 1.12, 1.13,
    ];

    const holdout = makeStudySeries({
      securityCode: '510000.SH',
      trackGroup: 'TRK_0',
      tradingDays: days,
      open,
      high,
      low,
      close,
    });
    const isMainEtf = makeStudySeries({
      securityCode: '512480.SH',
      trackGroup: 'TRK_1',
      tradingDays: days,
      open,
      high,
      low,
      close,
      tradableMask: days.map((_, idx) => idx === 1),
    });

    const result = runPhase2EntryStudy([holdout, isMainEtf], {
      variants: [pocketPivot],
    });

    expect(result.variantReports[0].spacedTriggerCount).toBe(1);
    expect(result.variantReports[0].rejectedLimitUpCount).toBe(1);
    expect(result.variantReports[0].executableEventCount).toBe(0);
  });

  it('guarantees zero holdout-track contamination and zero >= 2025-01-01 lookahead leakage', () => {
    const isDays = makeTradingDays('2024-12-01', 15);
    const oosDays = makeTradingDays('2025-01-02', 12);
    const allDays = [...isDays, ...oosDays];
    const n = allDays.length;

    const makeValidPrices = (mult: number) => ({
      open: Array.from({ length: n }, () => 1.0 * mult),
      high: Array.from({ length: n }, () => 1.05 * mult),
      low: Array.from({ length: n }, () => 0.99 * mult),
      close: Array.from({ length: n }, () => 1.04 * mult),
    });

    const p1 = makeValidPrices(1.0);
    const p2 = makeValidPrices(1.0);
    const baseHoldout = makeStudySeries({
      securityCode: '510000.SH',
      trackGroup: 'TRK_0', // trackIndex 0 -> holdout
      tradingDays: allDays,
      ...p1,
    });
    const baseIs = makeStudySeries({
      securityCode: '512480.SH',
      trackGroup: 'TRK_1', // trackIndex 1 -> IS
      tradingDays: allDays,
      ...p2,
    });

    const baseline = runPhase2EntryStudy([baseHoldout, baseIs]);
    expect(baseline.variantReports[0].executableEventCount).toBeGreaterThan(0);

    // Perturb BOTH holdout track entirely AND >= 2025-01-01 bars on IS track
    const mutatedHoldout = makeStudySeries({
      securityCode: '510000.SH',
      trackGroup: 'TRK_0',
      tradingDays: allDays,
      ...makeValidPrices(5.0),
    });
    const mutatedIsOpen = [...p2.open];
    const mutatedIsHigh = [...p2.high];
    const mutatedIsLow = [...p2.low];
    const mutatedIsClose = [...p2.close];
    for (let i = isDays.length; i < n; i += 1) {
      mutatedIsOpen[i] = 9.9;
      mutatedIsHigh[i] = 12.0;
      mutatedIsLow[i] = 0.2;
      mutatedIsClose[i] = 0.3;
    }
    const mutatedIs = makeStudySeries({
      securityCode: '512480.SH',
      trackGroup: 'TRK_1',
      tradingDays: allDays,
      open: mutatedIsOpen,
      high: mutatedIsHigh,
      low: mutatedIsLow,
      close: mutatedIsClose,
    });

    const perturbed = runPhase2EntryStudy([mutatedHoldout, mutatedIs]);
    expect(perturbed.variantReports).toEqual(baseline.variantReports);
    expect(perturbed.selection).toEqual(baseline.selection);
  });

  it('selects winner deterministically by gate, selectionScore, winRate5d, and variantIndex', () => {
    const makeReport = (
      variantIndex: number,
      overrides: Partial<{
        executableEventCount: number;
        coveredSecurityCount: number;
        meanReturn5d: number;
        winRate5d: number;
        mfeMaeRatio5d: number;
      }>,
    ): Phase2VariantReport => {
      const meanReturn = overrides.meanReturn5d ?? 0.02;
      const mfeMaeRatio = overrides.mfeMaeRatio5d ?? 1.5;
      const winRate = overrides.winRate5d ?? 0.55;
      const execCount = overrides.executableEventCount ?? 350;
      const secCount = overrides.coveredSecurityCount ?? 40;
      const eligibleForGate =
        execCount >= 300 &&
        secCount >= 30 &&
        meanReturn > 0 &&
        mfeMaeRatio >= 1.2;

      return {
        variantIndex,
        config: PHASE2_STUDY_GRID[variantIndex],
        rawTriggerCount: execCount,
        spacedTriggerCount: execCount,
        rejectedLimitUpCount: 0,
        rejectedNonTradableNextBarCount: 0,
        executableEventCount: execCount,
        coveredSecurityCount: secCount,
        offensiveGapCount: 0,
        normalIgnitionCount: execCount,
        meanOvernightGapPct: 0.002,
        tailHitRate2Atr: 0.2,
        horizons: {
          3: {
            horizonDays: 3,
            sampleCount: execCount,
            meanReturn: 0.01,
            medianReturn: 0.01,
            winRate: 0.5,
            meanMfe: 0.02,
            meanMae: -0.01,
            mfeMaeRatio: 2.0,
          },
          5: {
            horizonDays: 5,
            sampleCount: execCount,
            meanReturn,
            medianReturn: meanReturn,
            winRate,
            meanMfe: 0.03,
            meanMae: -0.02,
            mfeMaeRatio,
          },
          10: {
            horizonDays: 10,
            sampleCount: execCount,
            meanReturn: 0.03,
            medianReturn: 0.02,
            winRate: 0.55,
            meanMfe: 0.04,
            meanMae: -0.02,
            mfeMaeRatio: 2.0,
          },
        },
        byYear: [],
        byThemeGroup: [],
        selectionScore: meanReturn * mfeMaeRatio,
        eligibleForGate,
      };
    };

    // Variant 0 has higher raw score but fails coveredSecurityCount (< 30)
    const r0 = makeReport(0, { coveredSecurityCount: 10, meanReturn5d: 0.05 });
    // Variant 1 & 2 tie on selectionScore (0.03), variant 2 wins by higher winRate5d
    const r1 = makeReport(1, {
      meanReturn5d: 0.02,
      mfeMaeRatio5d: 1.5,
      winRate5d: 0.52,
    });
    const r2 = makeReport(2, {
      meanReturn5d: 0.02,
      mfeMaeRatio5d: 1.5,
      winRate5d: 0.58,
    });

    const sel = selectWinningEntryVariant([r0, r1, r2]);
    expect(sel.passedPhase2Gate).toBe(true);
    expect(sel.diagnosticCode).toBe('PASSED');
    expect(sel.eligibleCount).toBe(2);
    expect(sel.winner.variantIndex).toBe(2);

    // Below-threshold strict mode throws NO_ELIGIBLE_ENTRY_VARIANT
    expect(() =>
      selectWinningEntryVariant([r0], {
        allowFallbackWhenBelowThreshold: false,
      }),
    ).toThrow(/NO_ELIGIBLE_ENTRY_VARIANT/);
  });
});
