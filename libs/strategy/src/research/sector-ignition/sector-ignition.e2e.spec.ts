import { MARKET_SOURCES, PERIOD_MINUTES } from '@app/constants';
import {
  LocalFixturePanelDataAdapter,
  type LocalFixtureDailyRecord,
  type LocalFixtureIntradayRecord,
  type PanelFeatureSpec,
  type PanelSecurityMetadata,
} from '@app/market-data/panel';
import { formatShanghaiDateString } from '@app/timezone';
import { yuanToLi } from '../../trading-shared/money';
import {
  buildDailySecuritySeries,
  evaluateEntryAtBar,
  evaluateIntraday5mBar,
  PHASE2_STUDY_GRID,
  PHASE3_EXIT_ABLATION_GRID,
  runPhase2EntryStudy,
  runPhase3ExitAblation,
  SECTOR_IGNITION_FEATURE_SPECS,
  SECTOR_IGNITION_REQUIRED_FEATURE_ALIASES,
  type Intraday5mObservationState,
  type SectorSecurityMeta,
} from './index';

function generateWeekdays(startDate: string, endDate: string): string[] {
  const days: string[] = [];
  let cursorMs = Date.parse(`${startDate}T15:00:00+08:00`);
  const endMs = Date.parse(`${endDate}T15:00:00+08:00`);
  const oneDayMs = 24 * 60 * 60 * 1000;

  while (cursorMs <= endMs) {
    const dt = new Date(cursorMs);
    const utcDay = dt.getUTCDay();
    if (utcDay !== 0 && utcDay !== 6) {
      days.push(formatShanghaiDateString(cursorMs));
    }
    cursorMs += oneDayMs;
  }
  return days;
}

function buildSyntheticPanelFixture(): {
  readonly securityCodes: readonly string[];
  readonly securityMetaByCode: ReadonlyMap<string, PanelSecurityMetadata>;
  readonly researchMetaByCode: ReadonlyMap<string, SectorSecurityMeta>;
  readonly dailyBars: readonly LocalFixtureDailyRecord[];
  readonly intradayBars: readonly LocalFixtureIntradayRecord[];
} {
  const specs: readonly {
    readonly code: string;
    readonly cname: string;
    readonly trackGroup: string;
    readonly themeGroup: string;
  }[] = [
    {
      code: '588000.SH',
      cname: '科创50ETF',
      trackGroup: 'TRACK_A',
      themeGroup: 'TECH',
    },
    {
      code: '159915.SZ',
      cname: '创业板ETF',
      trackGroup: 'TRACK_B',
      themeGroup: 'TECH',
    },
    {
      code: '512480.SH',
      cname: '半导体ETF',
      trackGroup: 'TRACK_C',
      themeGroup: 'CHIP',
    },
    {
      code: '512010.SH',
      cname: '医药ETF',
      trackGroup: 'TRACK_D',
      themeGroup: 'HEALTH',
    },
    {
      code: '512880.SH',
      cname: '证券ETF',
      trackGroup: 'TRACK_E',
      themeGroup: 'FINANCE',
    },
    {
      code: '512660.SH',
      cname: '军工ETF',
      trackGroup: 'TRACK_C',
      themeGroup: 'DEFENSE',
    },
  ];

  const tradingDates = generateWeekdays('2023-08-01', '2025-04-30');
  const dailyBars: LocalFixtureDailyRecord[] = [];
  const securityMetaByCode = new Map<string, PanelSecurityMetadata>();
  const researchMetaByCode = new Map<string, SectorSecurityMeta>();

  for (let sIdx = 0; sIdx < specs.length; sIdx += 1) {
    const spec = specs[sIdx];
    securityMetaByCode.set(spec.code, {
      listDate: '2020-01-01',
      trackGroup: spec.trackGroup,
      assetClass: 'SECTOR_ETF',
      themeGroup: spec.themeGroup,
    });
    researchMetaByCode.set(spec.code, {
      securityCode: spec.code,
      cname: spec.cname,
      trackGroup: spec.trackGroup,
      themeGroup: spec.themeGroup,
      listDate: '2020-01-01',
    });

    let prevClose = 1.0 + sIdx * 0.05;
    for (let i = 0; i < tradingDates.length; i += 1) {
      const dateStr = tradingDates[i];
      const timestampMs = Date.parse(`${dateStr}T15:00:00+08:00`);
      const cycle = i % 10;

      let open = prevClose;
      let close = prevClose;
      let high = prevClose;
      let low = prevClose;
      let volume = 80_000_000;

      if (cycle === 0 || cycle === 1 || cycle === 2) {
        // Controlled pullback bars to reset EMA20 distance and keep downBarMaxVol10 modest
        open = Number((prevClose * 1.002).toFixed(4));
        close = Number((prevClose * 0.979).toFixed(4));
        high = Number((open * 1.003).toFixed(4));
        low = Number((close * 0.996).toFixed(4));
        volume = 60_000_000;
      } else if (cycle === 3) {
        open = Number((prevClose * 1.0).toFixed(4));
        close = Number((prevClose * 1.002).toFixed(4));
        high = Number((close * 1.004).toFixed(4));
        low = Number((open * 0.996).toFixed(4));
        volume = 70_000_000;
      } else if (cycle === 4) {
        // Strong ignition bar (Pocket Pivot / Loose Ignition candidate)
        open = Number((prevClose * 0.998).toFixed(4));
        close = Number((prevClose * 1.042).toFixed(4));
        high = Number((close * 1.002).toFixed(4));
        low = Number((open * 0.996).toFixed(4));
        volume = 220_000_000;
      } else if (cycle === 5 || cycle === 6) {
        // Follow-through rally into S2/S3
        open = Number((prevClose * 1.002).toFixed(4));
        close = Number((prevClose * 1.022).toFixed(4));
        high = Number((close * 1.004).toFixed(4));
        low = Number((open * 0.995).toFixed(4));
        volume = 130_000_000;
      } else if (cycle === 7) {
        // Climax / upper shadow bar
        open = Number((prevClose * 1.002).toFixed(4));
        close = Number((prevClose * 1.015).toFixed(4));
        high = Number((prevClose * 1.04).toFixed(4));
        low = Number((prevClose * 0.998).toFixed(4));
        volume = 190_000_000;
      } else {
        open = Number((prevClose * 1.002).toFixed(4));
        close = Number((prevClose * 0.991).toFixed(4));
        high = Number((open * 1.004).toFixed(4));
        low = Number((close * 0.996).toFixed(4));
        volume = 80_000_000;
      }

      // Lower volume for secondary ETF on TRACK_C so maxSecuritiesPerTrack=1 selects 512480.SH
      if (spec.code === '512660.SH') {
        volume = Math.floor(volume * 0.6);
      }

      dailyBars.push({
        securityCode: spec.code,
        timestampMs,
        source: MARKET_SOURCES.VENDOR_A,
        period: PERIOD_MINUTES['1d'],
        open,
        high,
        low,
        close,
        volume,
        amount: Number((close * volume).toFixed(2)),
        adjFactor: 1,
        isSuspended: false,
      });
      prevClose = close;
    }
  }

  const intradayBars: LocalFixtureIntradayRecord[] = [
    {
      securityCode: '512480.SH',
      source: MARKET_SOURCES.VENDOR_A,
      period: PERIOD_MINUTES['5m'],
      timestampMs: Date.parse('2024-03-04T09:35:00+08:00'),
      open: 0.945,
      high: 0.948,
      low: 0.935,
      close: 0.94,
      volume: '1000000',
      amount: '940000',
    },
    {
      securityCode: '512480.SH',
      source: MARKET_SOURCES.VENDOR_A,
      period: PERIOD_MINUTES['5m'],
      timestampMs: Date.parse('2024-03-04T09:40:00+08:00'),
      open: 0.94,
      high: 0.954,
      low: 0.938,
      close: 0.952,
      volume: '1100000',
      amount: '1047200',
    },
    {
      securityCode: '512480.SH',
      source: MARKET_SOURCES.VENDOR_A,
      period: PERIOD_MINUTES['5m'],
      timestampMs: Date.parse('2024-03-04T09:45:00+08:00'),
      open: 0.952,
      high: 0.958,
      low: 0.95,
      close: 0.956,
      volume: '1200000',
      amount: '1147200',
    },
    {
      securityCode: '512480.SH',
      source: MARKET_SOURCES.VENDOR_A,
      period: PERIOD_MINUTES['5m'],
      timestampMs: Date.parse('2024-03-04T10:00:00+08:00'),
      open: 0.956,
      high: 0.956,
      low: 0.942,
      close: 0.944,
      volume: '1300000',
      amount: '1227200',
    },
    {
      securityCode: '512480.SH',
      source: MARKET_SOURCES.VENDOR_A,
      period: PERIOD_MINUTES['5m'],
      timestampMs: Date.parse('2024-03-04T10:05:00+08:00'),
      open: 0.944,
      high: 0.946,
      low: 0.938,
      close: 0.941,
      volume: '1400000',
      amount: '1317400',
    },
  ];

  return {
    securityCodes: specs.map((s) => s.code),
    securityMetaByCode,
    researchMetaByCode,
    dailyBars,
    intradayBars,
  };
}

describe('Sector Ignition Offline E2E (LocalFixturePanelDataAdapter -> SI-03 -> SI-04 -> SI-05)', () => {
  it('completes full Polars panel -> entry study -> exit ablation -> Go/No-Go gate & 5m observation flow', async () => {
    const fixture = buildSyntheticPanelFixture();
    const adapter = LocalFixturePanelDataAdapter.fromRecords({
      dailyBars: fixture.dailyBars,
      intradayBars: fixture.intradayBars,
      fixtureId: 'sector-ignition-e2e',
    });

    const frame = await adapter.loadDailyPanel({
      securityCodes: fixture.securityCodes,
      startDate: new Date('2023-08-01T00:00:00+08:00'),
      endDate: new Date('2025-04-30T23:59:59+08:00'),
      period: PERIOD_MINUTES['1d'],
      features: SECTOR_IGNITION_FEATURE_SPECS as readonly PanelFeatureSpec[],
      tradableMask: {
        allowedAssetClasses: ['SECTOR_ETF'],
        minListedTradingDays: 60,
        avgAmountWindow: 20,
        minAvgAmount: 50_000_000,
        maxSecuritiesPerTrack: 1,
        requirePositiveTurnover: true,
      },
      securityMetaByCode: fixture.securityMetaByCode,
    });

    const columns = frame.toColumns();
    const seriesList = buildDailySecuritySeries(
      columns,
      fixture.researchMetaByCode,
    );
    expect(seriesList.length).toBe(fixture.securityCodes.length);

    // Verify SI-03 stateless evaluation matches across materialized panel features
    let si03SignalCount = 0;
    for (const s of seriesList) {
      for (let i = 0; i < s.length; i += 1) {
        if (evaluateEntryAtBar(s, i, PHASE2_STUDY_GRID[0]).matched) {
          si03SignalCount += 1;
        }
      }
    }
    expect(si03SignalCount).toBeGreaterThan(0);

    // Run SI-04 IS-only Phase 2 entry study (allow fallback since synthetic fixture < 30 securities)
    const phase2 = runPhase2EntryStudy(seriesList, {
      inSampleStartDate: '2024-01-01',
      inSampleEndDate: '2024-12-31',
      allowFallbackWhenBelowThreshold: true,
    });
    expect(phase2.variantReports).toHaveLength(PHASE2_STUDY_GRID.length);
    expect(phase2.inSampleTrackCount).toBe(4);
    expect(phase2.holdoutTrackCount).toBe(1);
    expect(phase2.selection.winner.executableEventCount).toBeGreaterThan(0);

    // Run SI-05 Phase 3 7-axis ablation + blind Temporal & Holdout OOS + Go/No-Go gate
    const phase3 = runPhase3ExitAblation(
      seriesList,
      phase2.selection.winner.config,
      {
        inSampleStartDate: '2024-01-01',
        inSampleEndDate: '2024-12-31',
        oosStartDate: '2025-01-01',
        endDate: '2025-04-30',
        allowFallbackWhenBelowThreshold: true,
      },
    );
    expect(phase3.executionMode).toBe('V1_DAILY_NEXT_BAR_OPEN');
    expect(phase3.ablationVariants).toHaveLength(
      PHASE3_EXIT_ABLATION_GRID.length,
    );
    expect(phase3.inSampleAggregate.closedTrades).toBeGreaterThan(0);
    expect(phase3.temporalOosAggregate.closedTrades).toBeGreaterThan(0);
    expect(phase3.holdoutOosAggregate.closedTrades).toBeGreaterThan(0);
    expect(phase3.goNoGo.gates).toHaveLength(4);

    // Verify frame.toTypedColumns() zero-copy path produces identical Phase 2 and Phase 3 outputs
    const typedColumns = frame.toTypedColumns({
      extraColumns: SECTOR_IGNITION_REQUIRED_FEATURE_ALIASES,
      includeAdjFactor: false,
    });
    const typedSeriesList = buildDailySecuritySeries(
      typedColumns,
      fixture.researchMetaByCode,
    );
    const typedPhase2 = runPhase2EntryStudy(typedSeriesList, {
      inSampleStartDate: '2024-01-01',
      inSampleEndDate: '2024-12-31',
      allowFallbackWhenBelowThreshold: true,
    });
    const typedPhase3 = runPhase3ExitAblation(
      typedSeriesList,
      typedPhase2.selection.winner.config,
      {
        inSampleStartDate: '2024-01-01',
        inSampleEndDate: '2024-12-31',
        oosStartDate: '2025-01-01',
        endDate: '2025-04-30',
        allowFallbackWhenBelowThreshold: true,
      },
    );
    expect(typedPhase2).toEqual(phase2);
    expect(typedPhase3).toEqual(phase3);

    // Verify 5m intraday observation path through LocalFixturePanelDataAdapter.loadIntradayBars
    const intradayMap = await adapter.loadIntradayBars({
      holdings: [
        {
          securityCode: '512480.SH',
          startAt: new Date('2024-03-04T09:30:00+08:00'),
          endAt: new Date('2024-03-04T10:10:00+08:00'),
        },
      ],
      period: PERIOD_MINUTES['5m'],
    });
    const fiveMinBars = intradayMap.get('512480.SH') ?? [];
    expect(fiveMinBars).toHaveLength(5);

    const stopLi = yuanToLi(0.95);
    let obsState: Intraday5mObservationState = {
      openGapObserveActive: true,
      first15mLowLi: null,
      consecutiveBreakCount: 0,
    };
    const triggers: string[] = [];
    for (const bar5m of fiveMinBars) {
      const decision = evaluateIntraday5mBar(
        obsState,
        { unifiedStopPriceLi: stopLi },
        {
          timestampMs: bar5m.timestamp.getTime(),
          lowLi: yuanToLi(bar5m.low),
          closeLi: yuanToLi(bar5m.close),
        },
      );
      obsState = decision.nextState;
      if (decision.triggeredExit && decision.reason) {
        triggers.push(decision.reason);
      }
    }
    // Survives 09:35-09:45 gap window, then triggers after 2 consecutive closes below 0.95 (10:00 & 10:05)
    expect(triggers).toEqual(['INTRADAY_5M_STOP_CONFIRM']);
  });
});
