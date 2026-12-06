import { yuanToLi } from '../../trading-shared/money';
import {
  createInitialExitState,
  evaluateDailyEodExit,
  evaluateDailyStopTrigger,
  evaluateIntraday5mBar,
  type DailyEodBarInput,
} from './exit-state-machine';
import { EXIT_BASELINE_CONFIG } from './sector-ignition.constants';
import type {
  ExitConfig,
  Intraday5mObservationState,
  SectorIgnitionEntryAnchor,
} from './sector-ignition.types';

function makeAnchor(
  overrides?: Partial<SectorIgnitionEntryAnchor>,
): SectorIgnitionEntryAnchor {
  return {
    securityCode: '512480.SH',
    signalDate: '2024-03-01',
    signalTimestampMs: Date.parse('2024-03-01T15:00:00+08:00'),
    ruleKind: 'POCKET_PIVOT',
    variantId: 'P2_01_POCKET_PIVOT_EMA',
    signalAnchorPriceLi: yuanToLi(1.0).toString(),
    initialDefensePriceLi: yuanToLi(0.95).toString(),
    atr0Li: yuanToLi(0.04).toString(),
    entryLowLi: yuanToLi(0.954).toString(),
    priorityScore: 0.85,
    custom: {
      schema: 'sector_ignition_v1',
      entryOpenLi: yuanToLi(0.96).toString(),
      bodyMidLi: yuanToLi(0.98).toString(),
      ignitionType: 'NORMAL',
    },
    ...overrides,
  };
}

function makeBar(overrides?: Partial<DailyEodBarInput>): DailyEodBarInput {
  return {
    open: 1.0,
    high: 1.02,
    low: 0.99,
    close: 1.01,
    volume: 1_000_000,
    atr20: 0.04,
    clv: 0.7,
    ema10: 0.99,
    ema12: 0.985,
    prevLow: 0.98,
    closeLag3: 0.97,
    closeLag5: 0.96,
    prevAvgVol20: 800_000,
    prevMaxVol20: 1_200_000,
    ...overrides,
  };
}

describe('SI-05 exit-state-machine', () => {
  describe('createInitialExitState', () => {
    it('recomputes initial defense price from ExitConfig.s1SlInitMode', () => {
      const anchor = makeAnchor();

      const sLow = createInitialExitState(anchor, EXIT_BASELINE_CONFIG);
      expect(sLow.currentStage).toBe('S1');
      expect(sLow.unifiedStopPriceLi).toBe(yuanToLi(0.95));

      const sOpen = createInitialExitState(anchor, {
        ...EXIT_BASELINE_CONFIG,
        s1SlInitMode: 'ENTRY_OPEN',
      });
      expect(sOpen.unifiedStopPriceLi).toBe(yuanToLi(0.96));

      const sMid = createInitialExitState(anchor, {
        ...EXIT_BASELINE_CONFIG,
        s1SlInitMode: 'BODY_MID',
      });
      expect(sMid.unifiedStopPriceLi).toBe(yuanToLi(0.98));
    });

    it('activates openGapObserveActive when fill open gaps below initial stop', () => {
      const anchor = makeAnchor();
      const state = createInitialExitState(anchor, EXIT_BASELINE_CONFIG, {
        fillOpenLi: yuanToLi(0.94),
      });
      expect(state.openGapObserveActive).toBe(true);
      expect(state.first15mLowLi).toBeNull();
    });
  });

  describe('evaluateDailyStopTrigger (anti-optimism stop-first ordering)', () => {
    it('ignores stop when sellableShares === 0 (T+1 locked) or CLOSE_CONFIRM stage', () => {
      const state = createInitialExitState(makeAnchor(), EXIT_BASELINE_CONFIG);

      const locked = evaluateDailyStopTrigger({
        state,
        config: EXIT_BASELINE_CONFIG,
        openLi: yuanToLi(0.9),
        lowLi: yuanToLi(0.89),
        sellableShares: 0,
        limitDownBlocked: false,
      });
      expect(locked.triggered).toBe(false);

      const closeConfirm = evaluateDailyStopTrigger({
        state,
        config: { ...EXIT_BASELINE_CONFIG, s1StopExecution: 'CLOSE_CONFIRM' },
        openLi: yuanToLi(0.9),
        lowLi: yuanToLi(0.89),
        sellableShares: 1000,
        limitDownBlocked: false,
      });
      expect(closeConfirm.triggered).toBe(false);
    });

    it('triggers gap-down priority at openLi before intraday touch even when bar later makes new high', () => {
      const state = createInitialExitState(makeAnchor(), EXIT_BASELINE_CONFIG);
      // open = 0.94 <= prevStop = 0.95 -> fills at slipped open, not prevStop
      const res = evaluateDailyStopTrigger({
        state,
        config: EXIT_BASELINE_CONFIG,
        openLi: yuanToLi(0.94),
        lowLi: yuanToLi(0.93),
        sellableShares: 1000,
        limitDownBlocked: false,
        slippageRatio: 0,
      });
      expect(res.triggered).toBe(true);
      expect(res.blockedByLimitDown).toBe(false);
      expect(res.exitPriceLi).toBe(yuanToLi(0.94));
      expect(res.reason).toBe('S1_INTRADAY_GAP_STOP');
    });

    it('triggers intraday low touch at prevStopLi when open > prevStop >= low', () => {
      const state = createInitialExitState(makeAnchor(), EXIT_BASELINE_CONFIG);
      const res = evaluateDailyStopTrigger({
        state,
        config: EXIT_BASELINE_CONFIG,
        openLi: yuanToLi(0.98),
        lowLi: yuanToLi(0.95),
        sellableShares: 1000,
        limitDownBlocked: false,
        slippageRatio: 0,
      });
      expect(res.triggered).toBe(true);
      expect(res.exitPriceLi).toBe(yuanToLi(0.95));
      expect(res.reason).toBe('S1_INTRADAY_TOUCH_STOP');
    });

    it('marks blockedByLimitDown when one-word limit down blocks execution', () => {
      const state = createInitialExitState(makeAnchor(), EXIT_BASELINE_CONFIG);
      const res = evaluateDailyStopTrigger({
        state,
        config: EXIT_BASELINE_CONFIG,
        openLi: yuanToLi(0.9),
        lowLi: yuanToLi(0.9),
        sellableShares: 1000,
        limitDownBlocked: true,
      });
      expect(res.triggered).toBe(true);
      expect(res.blockedByLimitDown).toBe(true);
      expect(res.exitPriceLi).toBeNull();
    });
  });

  describe('evaluateDailyEodExit (S1/S2/S3 transitions, monotonic stops & S3 Track A)', () => {
    it('promotes S1 -> S2 when close >= anchor + 1.2 * atr0 and raises stop monotonically', () => {
      const anchor = makeAnchor(); // anchor=1.00, atr0=0.04 => S2 threshold = 1.048
      const s1 = createInitialExitState(anchor, EXIT_BASELINE_CONFIG);

      const eod = evaluateDailyEodExit({
        state: s1,
        anchor,
        config: EXIT_BASELINE_CONFIG,
        isFillDay: true,
        bar: makeBar({
          open: 1.01,
          high: 1.07,
          low: 1.0,
          close: 1.05,
          atr20: 0.04,
        }),
      });

      expect(eod.orderAction).toBe('NONE');
      expect(eod.nextState.currentStage).toBe('S2');
      // slFloor = 1.00 + 0.1 * 0.04 = 1.004; chandelier = 1.07 - 2.2 * 0.04 = 0.982
      expect(eod.nextState.unifiedStopPriceLi).toBe(yuanToLi(1.004));
      expect(eod.nextState.holdingTradingDays).toBe(0);
    });

    it('supports direct S1 -> S3 jump when S3 climax predicate holds and never downgrades S3', () => {
      const anchor = makeAnchor(); // anchor=1.00, atr0=0.04 => 3.5*atr0 = 0.14 => 1.14
      const s1 = createInitialExitState(anchor, EXIT_BASELINE_CONFIG);

      const jump = evaluateDailyEodExit({
        state: s1,
        anchor,
        config: EXIT_BASELINE_CONFIG,
        isFillDay: false,
        bar: makeBar({
          open: 1.05,
          high: 1.16,
          low: 1.04,
          close: 1.15,
          atr20: 0.04,
          prevLow: 1.03,
          volume: 900_000,
          prevAvgVol20: 800_000,
          clv: 0.85,
        }),
      });

      expect(jump.nextState.currentStage).toBe('S3');
      // highestHigh=1.16, 1.16 - 0.9*0.04 = 1.124
      expect(jump.nextState.unifiedStopPriceLi).toBe(yuanToLi(1.124));

      // Subsequent pullback bar in S3 must NEVER downgrade to S2/S1 or lower stop
      const pullback = evaluateDailyEodExit({
        state: jump.nextState,
        anchor,
        config: EXIT_BASELINE_CONFIG,
        isFillDay: false,
        bar: makeBar({
          open: 1.13,
          high: 1.13,
          low: 1.11,
          close: 1.12,
          atr20: 0.05,
          prevLow: 1.04,
          closeLag3: 1.15,
          closeLag5: 1.15,
          ema12: 1.12,
          volume: 600_000,
        }),
      });
      expect(pullback.nextState.currentStage).toBe('S3');
      expect(pullback.nextState.unifiedStopPriceLi).toBeGreaterThanOrEqual(
        jump.nextState.unifiedStopPriceLi,
      );
    });

    it('triggers S1_TIME_STOP when still in S1 after s1TimeStopDays', () => {
      const anchor = makeAnchor();
      const s1 = createInitialExitState(anchor, EXIT_BASELINE_CONFIG);

      const day0 = evaluateDailyEodExit({
        state: s1,
        anchor,
        config: EXIT_BASELINE_CONFIG,
        isFillDay: true,
        bar: makeBar({ close: 1.01 }),
      });
      expect(day0.orderAction).toBe('NONE');

      const day1 = evaluateDailyEodExit({
        state: day0.nextState,
        anchor,
        config: EXIT_BASELINE_CONFIG,
        isFillDay: false,
        bar: makeBar({ close: 1.02 }),
      });
      expect(day1.orderAction).toBe('NONE');

      const day2 = evaluateDailyEodExit({
        state: day1.nextState,
        anchor,
        config: EXIT_BASELINE_CONFIG,
        isFillDay: false,
        bar: makeBar({ close: 1.02 }),
      });
      expect(day2.orderAction).toBe('EXIT_FULL');
      expect(day2.reason).toBe('S1_TIME_STOP');
      expect(day2.applyCooldown).toBe(true);
    });

    it('evaluates S2 EMA_LINE exit and S2 CLOSE_CONFIRM stop', () => {
      const anchor = makeAnchor();
      const s2Config: ExitConfig = {
        ...EXIT_BASELINE_CONFIG,
        s2TrailMode: 'EMA_LINE',
        s2EmaPeriod: 10,
      };
      const s2State = {
        ...createInitialExitState(anchor, s2Config),
        currentStage: 'S2' as const,
        unifiedStopPriceLi: yuanToLi(1.01),
      };

      const closeStop = evaluateDailyEodExit({
        state: s2State,
        anchor,
        config: s2Config,
        isFillDay: false,
        bar: makeBar({ close: 1.005, ema10: 1.01 }),
      });
      expect(closeStop.orderAction).toBe('EXIT_FULL');
      expect(closeStop.reason).toBe('S2_CLOSE_STOP');

      const emaBreak = evaluateDailyEodExit({
        state: s2State,
        anchor,
        config: s2Config,
        isFillDay: false,
        bar: makeBar({ close: 1.015, ema10: 1.02 }),
      });
      expect(emaBreak.orderAction).toBe('EXIT_FULL');
      expect(emaBreak.reason).toBe('S2_EMA_BREAK');
    });

    it('fires S3 Track A PARTIAL_HALF once when climax volume AND distribution candle both hold', () => {
      const anchor = makeAnchor();
      const s3State = {
        ...createInitialExitState(anchor, EXIT_BASELINE_CONFIG),
        currentStage: 'S3' as const,
        unifiedStopPriceLi: yuanToLi(1.1),
      };

      // Climax volume + long upper shadow (clv <= 0.40) -> triggers EXIT_HALF
      const hitUpperShadow = evaluateDailyEodExit({
        state: s3State,
        anchor,
        config: EXIT_BASELINE_CONFIG,
        isFillDay: false,
        bar: makeBar({
          open: 1.15,
          high: 1.21,
          low: 1.13,
          close: 1.16,
          atr20: 0.04,
          clv: 0.35,
          volume: 1_500_000,
          prevAvgVol20: 800_000, // 1.875 >= 1.80
        }),
      });
      expect(hitUpperShadow.orderAction).toBe('EXIT_HALF');
      expect(hitUpperShadow.reason).toBe('S3_TRACK_A_HALF');
      expect(hitUpperShadow.nextState.s3TrackAPartialTaken).toBe(true);
      expect(hitUpperShadow.applyCooldown).toBe(false);

      // Second S3 Track A bar must NOT fire again because s3TrackAPartialTaken === true
      const secondHit = evaluateDailyEodExit({
        state: hitUpperShadow.nextState,
        anchor,
        config: EXIT_BASELINE_CONFIG,
        isFillDay: false,
        bar: makeBar({
          open: 1.16,
          high: 1.22,
          low: 1.15,
          close: 1.16,
          atr20: 0.04,
          clv: 0.2,
          volume: 2_000_000,
          prevAvgVol20: 800_000,
        }),
      });
      expect(secondHit.orderAction).toBe('NONE');

      // Narrow stalling bar with prevMaxVol20 breakout also triggers Track A FULL_EXIT
      const fullRes = evaluateDailyEodExit({
        state: s3State,
        anchor,
        config: { ...EXIT_BASELINE_CONFIG, s3TrackAMode: 'FULL_EXIT' },
        isFillDay: false,
        bar: makeBar({
          open: 1.16,
          high: 1.17,
          low: 1.15,
          close: 1.163, // |body|=0.003 <= 0.25*0.04=0.01; close <= open + 0.1*0.04 = 1.164
          atr20: 0.04,
          clv: 0.65,
          volume: 1_250_000, // > prevMaxVol20 (1_200_000)
          prevAvgVol20: 1_000_000,
          prevMaxVol20: 1_200_000,
        }),
      });
      expect(fullRes.orderAction).toBe('EXIT_FULL');
      expect(fullRes.reason).toBe('S3_TRACK_A_FULL');
      expect(fullRes.applyCooldown).toBe(true);
    });
  });

  describe('evaluateIntraday5mBar (Day 1 09:30-09:45 window & consecutive break)', () => {
    it('holds through 09:30-09:40 observation window and decides at 09:45', () => {
      const stopLi = yuanToLi(0.95);
      const initObs: Intraday5mObservationState = {
        openGapObserveActive: true,
        first15mLowLi: null,
        consecutiveBreakCount: 0,
      };

      const d0935 = evaluateIntraday5mBar(
        initObs,
        { unifiedStopPriceLi: stopLi },
        {
          timestampMs: Date.parse('2024-03-04T09:35:00+08:00'),
          lowLi: yuanToLi(0.93),
          closeLi: yuanToLi(0.935),
        },
      );
      expect(d0935.triggeredExit).toBe(false);
      expect(d0935.nextState.openGapObserveActive).toBe(true);
      expect(d0935.nextState.first15mLowLi).toBe(yuanToLi(0.93));

      const d0940 = evaluateIntraday5mBar(
        d0935.nextState,
        { unifiedStopPriceLi: stopLi },
        {
          timestampMs: Date.parse('2024-03-04T09:40:00+08:00'),
          lowLi: yuanToLi(0.932),
          closeLi: yuanToLi(0.945),
        },
      );
      expect(d0940.triggeredExit).toBe(false);

      // Recovery at 09:45 closes the gap window cleanly without exit
      const d0945Pass = evaluateIntraday5mBar(
        d0940.nextState,
        { unifiedStopPriceLi: stopLi },
        {
          timestampMs: Date.parse('2024-03-04T09:45:00+08:00'),
          lowLi: yuanToLi(0.94),
          closeLi: yuanToLi(0.955),
        },
      );
      expect(d0945Pass.triggeredExit).toBe(false);
      expect(d0945Pass.nextState.openGapObserveActive).toBe(false);

      // Failure at 09:45 (below first15mLowLi or below stop) triggers exit
      const d0945Fail = evaluateIntraday5mBar(
        d0940.nextState,
        { unifiedStopPriceLi: stopLi },
        {
          timestampMs: Date.parse('2024-03-04T09:45:00+08:00'),
          lowLi: yuanToLi(0.925),
          closeLi: yuanToLi(0.94),
        },
      );
      expect(d0945Fail.triggeredExit).toBe(true);
      expect(d0945Fail.reason).toBe('INTRADAY_5M_GAP_WINDOW_BREAK');
    });

    it('requires consecutive confirmBars closes below stop in regular mode', () => {
      const stopLi = yuanToLi(1.0);
      const obs: Intraday5mObservationState = {
        openGapObserveActive: false,
        first15mLowLi: null,
        consecutiveBreakCount: 0,
      };

      const bar1 = evaluateIntraday5mBar(
        obs,
        { unifiedStopPriceLi: stopLi },
        {
          timestampMs: Date.parse('2024-03-05T10:15:00+08:00'),
          lowLi: yuanToLi(0.99),
          closeLi: yuanToLi(0.995),
        },
      );
      expect(bar1.triggeredExit).toBe(false);
      expect(bar1.nextState.consecutiveBreakCount).toBe(1);

      // Recovery resets streak
      const recovered = evaluateIntraday5mBar(
        bar1.nextState,
        { unifiedStopPriceLi: stopLi },
        {
          timestampMs: Date.parse('2024-03-05T10:20:00+08:00'),
          lowLi: yuanToLi(0.999),
          closeLi: yuanToLi(1.002),
        },
      );
      expect(recovered.triggeredExit).toBe(false);
      expect(recovered.nextState.consecutiveBreakCount).toBe(0);

      // Two consecutive breaks trigger exit
      const b1 = evaluateIntraday5mBar(
        recovered.nextState,
        { unifiedStopPriceLi: stopLi },
        {
          timestampMs: Date.parse('2024-03-05T10:25:00+08:00'),
          lowLi: yuanToLi(0.99),
          closeLi: yuanToLi(0.996),
        },
      );
      const b2 = evaluateIntraday5mBar(
        b1.nextState,
        { unifiedStopPriceLi: stopLi },
        {
          timestampMs: Date.parse('2024-03-05T10:30:00+08:00'),
          lowLi: yuanToLi(0.988),
          closeLi: yuanToLi(0.992),
        },
      );
      expect(b2.triggeredExit).toBe(true);
      expect(b2.reason).toBe('INTRADAY_5M_STOP_CONFIRM');
    });
  });

  describe('s3RegimeGateMode NON_BULL_ONLY causal EOD gating', () => {
    const regimeGatedConfig: ExitConfig = {
      ...EXIT_BASELINE_CONFIG,
      s3RegimeGateMode: 'NON_BULL_ONLY',
    };

    it('blocks new S3 promotion on BULL day (promoting S1 -> S2 with wide chandelier) and allows S3 on NON_BULL or missing regime (fail-closed)', () => {
      const anchor = makeAnchor(); // anchor=1.00, atr0=0.04 => S2=1.048, S3=1.14
      const s1 = createInitialExitState(anchor, regimeGatedConfig);

      const climaxBar = makeBar({
        open: 1.05,
        high: 1.16,
        low: 1.04,
        close: 1.15,
        atr20: 0.04,
        prevLow: 1.03,
        volume: 900_000,
        prevAvgVol20: 800_000,
        clv: 0.85,
      });

      // BULL day: S1 promotes to S2 (not S3) and uses wide S2 chandelier (1.16 - 2.2*0.04 = 1.072)
      const bullEod = evaluateDailyEodExit({
        state: s1,
        anchor,
        config: regimeGatedConfig,
        isFillDay: false,
        bar: climaxBar,
        marketRegime: 'BULL',
      });
      expect(bullEod.nextState.currentStage).toBe('S2');
      expect(bullEod.nextState.unifiedStopPriceLi).toBe(yuanToLi(1.072));

      // Next day still BULL: S2 remains S2 (does NOT jump to S3)
      const bullStayS2 = evaluateDailyEodExit({
        state: bullEod.nextState,
        anchor,
        config: regimeGatedConfig,
        isFillDay: false,
        bar: makeBar({
          open: 1.15,
          high: 1.18,
          low: 1.14,
          close: 1.17,
          atr20: 0.04,
          prevLow: 1.1,
          closeLag3: 0.99,
          closeLag5: 0.98,
        }),
        marketRegime: 'BULL',
      });
      expect(bullStayS2.nextState.currentStage).toBe('S2');

      // Mid-trade BULL -> NON_BULL transition: S2 promotes one-way to S3 and tightens stop
      const nonBullPromote = evaluateDailyEodExit({
        state: bullStayS2.nextState,
        anchor,
        config: regimeGatedConfig,
        isFillDay: false,
        bar: makeBar({
          open: 1.16,
          high: 1.18,
          low: 1.15,
          close: 1.17,
          atr20: 0.04,
          prevLow: 1.14,
          closeLag3: 0.99,
          closeLag5: 0.98,
        }),
        marketRegime: 'NON_BULL',
      });
      expect(nonBullPromote.nextState.currentStage).toBe('S3');
      // S3 trail: max(1.18 - 0.9*0.04 = 1.144, prevLow=1.14) = 1.144
      expect(nonBullPromote.nextState.unifiedStopPriceLi).toBe(yuanToLi(1.144));

      // Missing marketRegime under NON_BULL_ONLY fails closed to NON_BULL (S3 enabled)
      const missingRegimeEod = evaluateDailyEodExit({
        state: s1,
        anchor,
        config: regimeGatedConfig,
        isFillDay: false,
        bar: climaxBar,
      });
      expect(missingRegimeEod.nextState.currentStage).toBe('S3');
      expect(missingRegimeEod.nextState.unifiedStopPriceLi).toBe(
        yuanToLi(1.124),
      );
    });

    it('keeps already-S3 positions one-way locked without downgrade when regime switches NON_BULL -> BULL', () => {
      const anchor = makeAnchor();
      const s1 = createInitialExitState(anchor, regimeGatedConfig);

      // Day 1 (NON_BULL): enters S3
      const enteredS3 = evaluateDailyEodExit({
        state: s1,
        anchor,
        config: regimeGatedConfig,
        isFillDay: false,
        bar: makeBar({
          open: 1.05,
          high: 1.16,
          low: 1.04,
          close: 1.15,
          atr20: 0.04,
          prevLow: 1.03,
          volume: 900_000,
          prevAvgVol20: 800_000,
          clv: 0.85,
        }),
        marketRegime: 'NON_BULL',
      });
      expect(enteredS3.nextState.currentStage).toBe('S3');

      // Day 2 (BULL): MUST remain S3 (never downgrade to S2) and monotonic stop >= prior
      const bullAfterS3 = evaluateDailyEodExit({
        state: enteredS3.nextState,
        anchor,
        config: regimeGatedConfig,
        isFillDay: false,
        bar: makeBar({
          open: 1.15,
          high: 1.155,
          low: 1.13,
          close: 1.14,
          atr20: 0.05,
          prevLow: 1.04,
          closeLag3: 1.15,
          closeLag5: 1.15,
          ema12: 1.14,
        }),
        marketRegime: 'BULL',
      });
      expect(bullAfterS3.nextState.currentStage).toBe('S3');
      expect(bullAfterS3.nextState.unifiedStopPriceLi).toBeGreaterThanOrEqual(
        enteredS3.nextState.unifiedStopPriceLi,
      );

      // Intraday stop trigger strictly uses frozen S3 stage & stop regardless of regime
      const stopRes = evaluateDailyStopTrigger({
        state: bullAfterS3.nextState,
        config: regimeGatedConfig,
        openLi: yuanToLi(1.13),
        lowLi: yuanToLi(1.1),
        sellableShares: 1000,
        limitDownBlocked: false,
        slippageRatio: 0,
      });
      expect(stopRes.triggered).toBe(true);
      expect(stopRes.reason).toBe('S3_INTRADAY_TOUCH_STOP');
    });
  });
});
