import {
  buildDailySecuritySeries,
  partitionTrackGroups,
} from './panel-series-builder';
import {
  buildInitialDefensePriceLi,
  computePriorityScore,
  evaluateEntryAtBar,
} from './entry-rules';
import {
  PHASE2_STUDY_GRID,
  SECTOR_IGNITION_FEATURE_SPECS,
  SECTOR_IGNITION_SCHEMA_VERSION,
} from './sector-ignition.constants';
import type {
  DailySecuritySeries,
  EntryRuleConfig,
  ResearchPanelColumns,
  ResearchTypedPanelColumns,
  SectorSecurityMeta,
} from './sector-ignition.types';

function createSyntheticSeries(
  length = 10,
  overrides: Partial<{
    securityCode: string;
    trackGroup: string;
    themeGroup: string;
    open: number[];
    high: number[];
    low: number[];
    close: number[];
    volume: number[];
    tradableMask: boolean[];
    isSuspended: boolean[];
    atr20: (number | null)[];
    clv: (number | null)[];
    prevClose: (number | null)[];
    prevHigh: (number | null)[];
    ema10: (number | null)[];
    prevEma10: (number | null)[];
    ema20: (number | null)[];
    sma10: (number | null)[];
    prevSma10: (number | null)[];
    sma20: (number | null)[];
    downBarMaxVol10: (number | null)[];
    prevAvgVol20: (number | null)[];
    prevMaxClose15: (number | null)[];
    prevMinClose15: (number | null)[];
    prevMinLow20: (number | null)[];
  }> = {},
): DailySecuritySeries {
  const securityCode = overrides.securityCode ?? '512480.SH';
  const baseTs = Date.parse('2024-03-01T15:00:00+08:00');
  const dayMs = 86_400_000;
  const timestampMs = Array.from({ length }, (_, i) => baseTs + i * dayMs);
  const tradingDays = Array.from({ length }, (_, i) => {
    const d = new Date(timestampMs[i]);
    return d.toISOString().slice(0, 10);
  });

  const fill = <T>(val: T): T[] => Array.from({ length }, () => val);

  return {
    securityCode,
    meta: {
      securityCode,
      cname: '半导体ETF',
      trackGroup: overrides.trackGroup ?? 'TRACK_A',
      themeGroup: overrides.themeGroup ?? 'TECH',
    },
    length,
    timestampMs,
    tradingDays,
    open: overrides.open ?? fill(1.0),
    high: overrides.high ?? fill(1.05),
    low: overrides.low ?? fill(0.99),
    close: overrides.close ?? fill(1.04),
    volume: overrides.volume ?? fill(2_000_000),
    amount: fill(100_000_000),
    adjFactor: fill(1.0),
    isSuspended: overrides.isSuspended ?? fill(false),
    tradableMask: overrides.tradableMask ?? fill(true),
    ema10: overrides.ema10 ?? fill(1.01),
    ema12: fill(1.005),
    ema20: overrides.ema20 ?? fill(1.0),
    sma10: overrides.sma10 ?? fill(1.01),
    sma12: fill(1.005),
    sma20: overrides.sma20 ?? fill(1.0),
    clv: overrides.clv ?? fill(0.8),
    prevClose: overrides.prevClose ?? fill(1.0),
    prevHigh: overrides.prevHigh ?? fill(1.02),
    prevLow: fill(0.98),
    prevVol: fill(1_000_000),
    closeLag3: fill(0.99),
    closeLag5: fill(0.98),
    atr20: overrides.atr20 ?? fill(0.03),
    downBarMaxVol10: overrides.downBarMaxVol10 ?? fill(1_200_000),
    prevAvgVol20: overrides.prevAvgVol20 ?? fill(1_000_000),
    prevMaxVol20: fill(1_800_000),
    prevMaxClose15: overrides.prevMaxClose15 ?? fill(1.02),
    prevMinClose15: overrides.prevMinClose15 ?? fill(0.96),
    prevMinLow10: fill(0.95),
    prevMinLow20: overrides.prevMinLow20 ?? fill(0.94),
    prevEma10: overrides.prevEma10 ?? fill(1.0),
    prevSma10: overrides.prevSma10 ?? fill(1.0),
  };
}

function makePanelColumnsFromRows(
  rows: Array<{
    securityCode: string;
    timestampMs: number;
    open: number;
    high: number;
    low: number;
    close: number;
    volume: number;
    tradableMask?: boolean;
    isSuspended?: boolean;
  }>,
): ResearchPanelColumns {
  const n = rows.length;
  const extra: Record<string, (number | null)[]> = {};
  for (const spec of SECTOR_IGNITION_FEATURE_SPECS) {
    extra[spec.alias] = Array.from({ length: n }, () => 1.0);
  }
  return {
    timestampMs: rows.map((r) => r.timestampMs),
    securityCode: rows.map((r) => r.securityCode),
    open: rows.map((r) => r.open),
    high: rows.map((r) => r.high),
    low: rows.map((r) => r.low),
    close: rows.map((r) => r.close),
    volume: rows.map((r) => r.volume),
    amount: rows.map(() => 80_000_000),
    adjFactor: rows.map(() => 1.0),
    isSuspended: rows.map((r) => r.isSuspended ?? false),
    tradableMask: rows.map((r) => r.tradableMask ?? true),
    extra,
  };
}

describe('panel-series-builder', () => {
  it('builds ascending series with Asia/Shanghai tradingDays and handles unsorted rows', () => {
    const t1 = Date.parse('2024-01-02T15:00:00+08:00');
    const t2 = Date.parse('2024-01-03T15:00:00+08:00');
    const cols = makePanelColumnsFromRows([
      {
        securityCode: '512480.SH',
        timestampMs: t2,
        open: 1,
        high: 1.1,
        low: 0.99,
        close: 1.05,
        volume: 100,
      },
      {
        securityCode: '159995.SZ',
        timestampMs: t1,
        open: 2,
        high: 2.1,
        low: 1.99,
        close: 2.05,
        volume: 200,
      },
      {
        securityCode: '512480.SH',
        timestampMs: t1,
        open: 1,
        high: 1.02,
        low: 0.98,
        close: 1.0,
        volume: 90,
      },
    ]);
    const metaByCode = new Map<string, SectorSecurityMeta>([
      [
        '512480.SH',
        {
          securityCode: '512480.SH',
          cname: '半导体ETF',
          trackGroup: 'IDX_SEMI',
          themeGroup: 'TECH',
        },
      ],
      [
        '159995.SZ',
        {
          securityCode: '159995.SZ',
          cname: '芯片ETF',
          trackGroup: 'IDX_SEMI',
          themeGroup: 'TECH',
        },
      ],
    ]);

    const series = buildDailySecuritySeries(cols, metaByCode);
    expect(series.map((s) => s.securityCode)).toEqual([
      '159995.SZ',
      '512480.SH',
    ]);
    expect(series[1].timestampMs).toEqual([t1, t2]);
    expect(series[1].tradingDays).toEqual(['2024-01-02', '2024-01-03']);
    expect(series[1].close).toEqual([1.0, 1.05]);
  });

  it('partitions tracks deterministically in ASCII order with trackIndex % 5 === 0 as 20% holdout', () => {
    const tracks = ['TRK_D', 'TRK_A', 'TRK_F', 'TRK_B', 'TRK_E', 'TRK_C'];
    const seriesList = tracks.map((trackGroup, idx) =>
      createSyntheticSeries(3, {
        securityCode: `51000${idx}.SH`,
        trackGroup,
      }),
    );

    const partitioned = partitionTrackGroups(seriesList);
    // ASCII sorted: TRK_A(0, holdout), TRK_B(1), TRK_C(2), TRK_D(3), TRK_E(4), TRK_F(5, holdout)
    expect(partitioned.trackIndexByGroup).toEqual({
      TRK_A: 0,
      TRK_B: 1,
      TRK_C: 2,
      TRK_D: 3,
      TRK_E: 4,
      TRK_F: 5,
    });
    expect(partitioned.holdoutTrackGroups).toEqual(['TRK_A', 'TRK_F']);
    expect(partitioned.inSampleTrackGroups).toEqual([
      'TRK_B',
      'TRK_C',
      'TRK_D',
      'TRK_E',
    ]);
    expect(partitioned.holdoutSeries.map((s) => s.meta.trackGroup)).toEqual([
      'TRK_A',
      'TRK_F',
    ]);
    expect(partitioned.inSampleSeries).toHaveLength(4);
  });

  it('throws on missing feature column or duplicate timestamps', () => {
    const t1 = Date.parse('2024-01-02T15:00:00+08:00');
    const cols = makePanelColumnsFromRows([
      {
        securityCode: '512480.SH',
        timestampMs: t1,
        open: 1,
        high: 1.1,
        low: 0.99,
        close: 1.05,
        volume: 100,
      },
      {
        securityCode: '512480.SH',
        timestampMs: t1,
        open: 1,
        high: 1.1,
        low: 0.99,
        close: 1.05,
        volume: 100,
      },
    ]);
    expect(() => buildDailySecuritySeries(cols, new Map())).toThrow(
      /Duplicate timestampMs/,
    );
    const brokenCols: ResearchPanelColumns = {
      ...cols,
      extra: {},
    };
    expect(() => buildDailySecuritySeries(brokenCols, new Map())).toThrow(
      /Missing required panel feature column/,
    );
  });

  it('slices contiguous ascending typed columns via zero-copy subarray and handles non-contiguous fallback', () => {
    const t1 = Date.parse('2024-01-02T15:00:00+08:00');
    const t2 = Date.parse('2024-01-03T15:00:00+08:00');
    const t3 = Date.parse('2024-01-04T15:00:00+08:00');

    const buildExtra = (n: number): Record<string, Float64Array> => {
      const out: Record<string, Float64Array> = {};
      for (const spec of SECTOR_IGNITION_FEATURE_SPECS) {
        const arr = new Float64Array(n);
        arr.fill(1.0);
        arr[0] = Number.NaN;
        out[spec.alias] = arr;
      }
      return out;
    };

    // Contiguous strictly ascending runs (512480.SH followed by 159995.SZ; output sorted ASCII)
    const contiguous: ResearchTypedPanelColumns = {
      rowCount: 4,
      timestampMs: Float64Array.from([t1, t2, t1, t2]),
      securityCodes: ['512480.SH', '159995.SZ'],
      secIdx: Int32Array.from([0, 0, 1, 1]),
      securityRunStarts: Int32Array.from([0, 2]),
      securityRunLengths: Int32Array.from([2, 2]),
      securityRunSecIdx: Int32Array.from([0, 1]),
      open: Float64Array.from([1.0, 1.05, 2.0, 2.05]),
      high: Float64Array.from([1.02, 1.1, 2.05, 2.1]),
      low: Float64Array.from([0.98, 1.01, 1.98, 2.0]),
      close: Float64Array.from([1.01, 1.08, 2.02, 2.08]),
      volume: Float64Array.from([100, 120, 200, 220]),
      amount: Float64Array.from([101, 130, 404, 450]),
      isSuspended: Uint8Array.from([0, 1, 0, 0]),
      tradableMask: Uint8Array.from([1, 1, 1, 0]),
      extra: buildExtra(4),
    };

    const zeroCopySeries = buildDailySecuritySeries(contiguous, new Map());
    expect(zeroCopySeries.map((s) => s.securityCode)).toEqual([
      '159995.SZ',
      '512480.SH',
    ]);
    expect(zeroCopySeries[0].adjFactor).toBeUndefined();
    expect(zeroCopySeries[1].adjFactor).toBeUndefined();
    // Zero-copy subarray shares underlying ArrayBuffer
    expect((zeroCopySeries[0].close as Float64Array).buffer).toBe(
      contiguous.close.buffer,
    );
    expect((zeroCopySeries[1].close as Float64Array).buffer).toBe(
      contiguous.close.buffer,
    );
    expect((zeroCopySeries[1].ema10 as Float64Array).buffer).toBe(
      contiguous.extra.ema10.buffer,
    );
    expect(Array.from(zeroCopySeries[0].close)).toEqual([2.02, 2.08]);
    expect(Array.from(zeroCopySeries[1].close)).toEqual([1.01, 1.08]);
    expect(Number.isNaN(zeroCopySeries[1].ema10[0] as number)).toBe(true);

    // Non-contiguous & unsorted fallback (512480.SH split across 2 runs with t3 before t1)
    const nonContiguous: ResearchTypedPanelColumns = {
      rowCount: 3,
      timestampMs: Float64Array.from([t3, t1, t2]),
      securityCodes: ['512480.SH', '159995.SZ'],
      secIdx: Int32Array.from([0, 1, 0]),
      securityRunStarts: Int32Array.from([0, 1, 2]),
      securityRunLengths: Int32Array.from([1, 1, 1]),
      securityRunSecIdx: Int32Array.from([0, 1, 0]),
      open: Float64Array.from([1.2, 2.0, 1.1]),
      high: Float64Array.from([1.3, 2.1, 1.2]),
      low: Float64Array.from([1.1, 1.9, 1.0]),
      close: Float64Array.from([1.25, 2.05, 1.15]),
      volume: Float64Array.from([300, 200, 150]),
      amount: Float64Array.from([375, 410, 172]),
      adjFactor: Float64Array.from([1.0, 1.5, 1.0]),
      isSuspended: Uint8Array.from([0, 0, 1]),
      tradableMask: Uint8Array.from([1, 1, 0]),
      extra: buildExtra(3),
    };

    const fallbackSeries = buildDailySecuritySeries(nonContiguous, new Map());
    expect(fallbackSeries.map((s) => s.securityCode)).toEqual([
      '159995.SZ',
      '512480.SH',
    ]);
    expect(Array.from(fallbackSeries[1].timestampMs)).toEqual([t2, t3]);
    expect(Array.from(fallbackSeries[1].close)).toEqual([1.15, 1.25]);
    expect(Array.from(fallbackSeries[1].isSuspended as Uint8Array)).toEqual([
      1, 0,
    ]);
    expect(Array.from(fallbackSeries[1].adjFactor!)).toEqual([1.0, 1.0]);
    // Fallback allocates new TypedArrays rather than aliasing unsorted buffer
    expect((fallbackSeries[1].close as Float64Array).buffer).not.toBe(
      nonContiguous.close.buffer,
    );
  });
});

describe('SI-03 entry-rules', () => {
  const pocketPivotConfig = PHASE2_STUDY_GRID[0];
  const looseConfig = PHASE2_STUDY_GRID[1];
  const miniBoxConfig = PHASE2_STUDY_GRID[2];
  const absorptionConfig = PHASE2_STUDY_GRID[3];

  it('evaluates POCKET_PIVOT with pure JSON anchor round-trip and priorityScore', () => {
    const series = createSyntheticSeries(5);
    const res = evaluateEntryAtBar(series, 4, pocketPivotConfig);
    expect(res.matched).toBe(true);
    if (!res.matched) return;

    expect(res.ignitionType).toBe('NORMAL');
    expect(res.priorityScore).toBeGreaterThan(0);
    expect(res.priorityScore).toBeLessThanOrEqual(1);
    expect(res.anchor.custom.schema).toBe(SECTOR_IGNITION_SCHEMA_VERSION);
    expect(res.anchor.signalAnchorPriceLi).toBe('1040');
    expect(res.anchor.atr0Li).toBe('30');
    // entryLowLi (990) - 0.1 * 30 = 987; closeLi (1040) - 1.8 * 30 = 986 => 987
    expect(res.anchor.initialDefensePriceLi).toBe('987');

    const roundTripped = JSON.parse(JSON.stringify(res.anchor));
    expect(roundTripped).toEqual(res.anchor);
  });

  it('rejects universal prerequisite violations in fail-closed order', () => {
    const nonTradable = createSyntheticSeries(5, {
      tradableMask: [true, true, true, true, false],
    });
    expect(evaluateEntryAtBar(nonTradable, 4, pocketPivotConfig)).toEqual({
      matched: false,
      rejectReason: 'NOT_TRADABLE',
    });

    const suspended = createSyntheticSeries(5, {
      isSuspended: [false, false, false, false, true],
    });
    expect(evaluateEntryAtBar(suspended, 4, pocketPivotConfig)).toEqual({
      matched: false,
      rejectReason: 'SUSPENDED',
    });

    const bearish = createSyntheticSeries(5, {
      open: [1.0, 1.0, 1.0, 1.0, 1.04],
      close: [1.0, 1.0, 1.0, 1.0, 1.02],
    });
    expect(evaluateEntryAtBar(bearish, 4, pocketPivotConfig)).toEqual({
      matched: false,
      rejectReason: 'BEARISH_OR_DOJI_BAR',
    });

    const flatBar = createSyntheticSeries(5, {
      open: [1, 1, 1, 1, 1.0],
      high: [1.05, 1.05, 1.05, 1.05, 1.05],
      low: [0.99, 0.99, 0.99, 0.99, 1.05],
      close: [1.04, 1.04, 1.04, 1.04, 1.05],
    });
    expect(evaluateEntryAtBar(flatBar, 4, pocketPivotConfig)).toEqual({
      matched: false,
      rejectReason: 'ZERO_RANGE_FLAT_BAR',
    });

    const deepV = createSyntheticSeries(5, {
      open: [1, 1, 1, 1, 1.03],
      high: [1.05, 1.05, 1.05, 1.05, 1.06],
      low: [0.99, 0.99, 0.99, 0.99, 0.95],
      close: [1.04, 1.04, 1.04, 1.04, 1.055],
    });
    expect(evaluateEntryAtBar(deepV, 4, pocketPivotConfig)).toEqual({
      matched: false,
      rejectReason: 'DEEP_V_LOWER_SHADOW',
    });
  });

  it('classifies policy gaps (OFFENSIVE_GAP vs REJECT_ALL_GAPS vs distribution/overextended/weak)', () => {
    // prevClose = 1.0, atr = 0.03 => gap >= 0.015 triggers policy gap branch
    const offensiveGapSeries = createSyntheticSeries(5, {
      prevClose: [1, 1, 1, 1, 1.0],
      open: [1, 1, 1, 1, 1.02],
      high: [1.05, 1.05, 1.05, 1.05, 1.06],
      low: [0.99, 0.99, 0.99, 0.99, 1.015],
      close: [1.04, 1.04, 1.04, 1.04, 1.055],
      clv: [0.8, 0.8, 0.8, 0.8, 0.85],
    });
    const okRes = evaluateEntryAtBar(offensiveGapSeries, 4, pocketPivotConfig);
    expect(okRes.matched).toBe(true);
    if (okRes.matched) {
      expect(okRes.ignitionType).toBe('OFFENSIVE_GAP');
      // OFFENSIVE_GAP locks initialDefensePriceLi to entryOpenLi (1020) when mode is ENTRY_LOW_MINUS_01_ATR
      expect(okRes.anchor.initialDefensePriceLi).toBe('1020');
    }

    const rejectGapCfg = PHASE2_STUDY_GRID[11];
    expect(evaluateEntryAtBar(offensiveGapSeries, 4, rejectGapCfg)).toEqual({
      matched: false,
      rejectReason: 'GAP_REJECTED_BY_CONFIG',
    });

    const distributionGap = createSyntheticSeries(5, {
      prevClose: [1, 1, 1, 1, 1.0],
      open: [1, 1, 1, 1, 1.02],
      high: [1.05, 1.05, 1.05, 1.05, 1.08],
      low: [0.99, 0.99, 0.99, 0.99, 1.015],
      close: [1.04, 1.04, 1.04, 1.04, 1.04],
      clv: [0.8, 0.8, 0.8, 0.8, 0.38],
    });
    expect(evaluateEntryAtBar(distributionGap, 4, pocketPivotConfig)).toEqual({
      matched: false,
      rejectReason: 'DISTRIBUTION_GAP_LONG_UPPER_SHADOW',
    });

    const overextendedGap = createSyntheticSeries(5, {
      prevClose: [1, 1, 1, 1, 1.0],
      open: [1, 1, 1, 1, 1.06],
      high: [1.05, 1.05, 1.05, 1.05, 1.11],
      low: [0.99, 0.99, 0.99, 0.99, 1.055],
      close: [1.04, 1.04, 1.04, 1.04, 1.1],
      clv: [0.8, 0.8, 0.8, 0.8, 0.82],
    });
    expect(evaluateEntryAtBar(overextendedGap, 4, pocketPivotConfig)).toEqual({
      matched: false,
      rejectReason: 'OVEREXTENDED_GAP',
    });
  });

  it('evaluates LOOSE_IGNITION, MINI_BOX_BREAKOUT, and ABSORPTION_IGNITION rules and SMA control', () => {
    const looseSeries = createSyntheticSeries(5, {
      downBarMaxVol10: [0, 0, 0, 0, 0],
      volume: [1, 1, 1, 1, 1_600_000],
      prevAvgVol20: [1, 1, 1, 1, 1_000_000],
      close: [1, 1, 1, 1, 1.025],
      open: [1, 1, 1, 1, 1.003],
      high: [1.05, 1.05, 1.05, 1.05, 1.03],
      low: [0.99, 0.99, 0.99, 0.99, 1.0],
      clv: [0.8, 0.8, 0.8, 0.8, 0.7],
    });
    expect(evaluateEntryAtBar(looseSeries, 4, looseConfig).matched).toBe(true);

    const miniBoxSeries = createSyntheticSeries(5, {
      prevMaxClose15: [1, 1, 1, 1, 1.02],
      prevMinClose15: [1, 1, 1, 1, 0.95], // width = 0.07 <= 3.5 * 0.03 = 0.105
      close: [1, 1, 1, 1, 1.04], // > 1.02
      volume: [1, 1, 1, 1, 1_400_000], // > max(1.2M, 1.3 * 1.0M)
    });
    expect(evaluateEntryAtBar(miniBoxSeries, 4, miniBoxConfig).matched).toBe(
      true,
    );

    const wideBoxSeries = createSyntheticSeries(5, {
      prevMaxClose15: [1, 1, 1, 1, 1.02],
      prevMinClose15: [1, 1, 1, 1, 0.85], // width 0.17 > 0.105
    });
    expect(evaluateEntryAtBar(wideBoxSeries, 4, miniBoxConfig)).toEqual({
      matched: false,
      rejectReason: 'BOX_NOT_COMPACT_OR_NO_BREAKOUT',
    });

    const absorptionSeries = createSyntheticSeries(6, {
      open: [1.01, 1.01, 1.03, 1.01, 1.0, 0.995],
      close: [1.01, 1.01, 1.0, 0.995, 1.0, 1.035], // bar 2 & 3 bearish: maxBearOpen=1.03, minBearClose=0.995
      low: [0.99, 0.99, 0.99, 0.99, 0.99, 0.99],
      high: [1.04, 1.04, 1.04, 1.04, 1.04, 1.04],
      clv: [0.8, 0.8, 0.8, 0.8, 0.8, 0.85],
      prevMinLow20: [0.95, 0.95, 0.95, 0.95, 0.95, 0.98],
      volume: [1, 1, 1, 1, 1, 1_300_000],
    });
    expect(
      evaluateEntryAtBar(absorptionSeries, 5, absorptionConfig).matched,
    ).toBe(true);
    // Reject when no bearish bar in prior 3 bars
    const noBearPrior = createSyntheticSeries(6, {
      open: [1.0, 1.0, 1.0, 1.0, 1.0, 1.0],
      close: [1.02, 1.02, 1.02, 1.02, 1.02, 1.04],
    });
    expect(evaluateEntryAtBar(noBearPrior, 5, absorptionConfig)).toEqual({
      matched: false,
      rejectReason: 'NO_ENGULFING_OVER_PRIOR_3_BARS',
    });

    // SMA variant uses sma10 / prevSma10 / sma20 instead of ema
    const smaConfig: EntryRuleConfig = PHASE2_STUDY_GRID[4];
    const smaOnlySeries = createSyntheticSeries(5, {
      ema10: [1, 1, 1, 1, 1.2], // close=1.04 < ema10 would fail EMA
      sma10: [1, 1, 1, 1, 1.01], // close=1.04 > sma10 passes SMA
      sma20: [1, 1, 1, 1, 1.0],
    });
    expect(
      evaluateEntryAtBar(smaOnlySeries, 4, pocketPivotConfig).matched,
    ).toBe(false);
    expect(evaluateEntryAtBar(smaOnlySeries, 4, smaConfig).matched).toBe(true);
  });

  it('caps SL_init to 1.8 ATR below close and supports BODY_MID / ENTRY_OPEN modes', () => {
    expect(
      buildInitialDefensePriceLi({
        ignitionType: 'NORMAL',
        s1SlInitMode: 'ENTRY_LOW_MINUS_01_ATR',
        signalAnchorPriceLi: 1100n,
        entryOpenLi: 1000n,
        entryLowLi: 900n,
        bodyMidLi: 1050n,
        atr0Li: 50n,
      }),
    ).toBe(1010n); // max(900 - 5, 1100 - 90) = 1010

    expect(
      buildInitialDefensePriceLi({
        ignitionType: 'OFFENSIVE_GAP',
        s1SlInitMode: 'BODY_MID',
        signalAnchorPriceLi: 1100n,
        entryOpenLi: 1040n,
        entryLowLi: 1030n,
        bodyMidLi: 1070n,
        atr0Li: 30n,
      }),
    ).toBe(1070n);

    const score = computePriorityScore({
      body: 0.09,
      totalGain: 0.09,
      atr: 0.03,
      volume: 4_000_000,
      downBarMaxVol10: 1_000_000,
      clv: 1.0,
    });
    expect(score).toBeCloseTo(1.0, 12);
  });
});
