import {
  CrossSectionalWeightOptimizer,
  InvalidOptimizerInputError,
  PassThroughEventOptimizer,
  SlotCappedCtaOptimizer,
  TickBlackboard,
  createContextKey,
  createEntryAnchorEnvelope,
  type PanelSlice,
  type TargetIntent,
} from '@app/portfolio-engine';

describe('Optimizer Layer ([3B] PassThroughEvent / SlotCappedCta / CrossSectionalWeight)', () => {
  const effectiveTime = new Date('2026-06-01T06:50:00.000Z');
  const VOL_KEY = createContextKey<number>('volatility.atr20');
  const THEME_MAP = new Map<string, string>([
    ['512480.SH', 'semiconductor'],
    ['515000.SH', 'semiconductor'],
    ['512010.SH', 'pharma'],
    ['512800.SH', 'bank'],
    ['511010.SH', 'treasury'],
    ['510300.SH', 'broad'],
  ]);

  const themeResolver = (code: string) => THEME_MAP.get(code);

  function makeSlice(vols?: Record<string, number>): PanelSlice {
    const bb = new TickBlackboard();
    if (vols) {
      for (const [code, vol] of Object.entries(vols)) {
        bb.set(VOL_KEY, vol, code);
      }
    }
    return {
      effectiveTime,
      tickKind: 'EOD_SENTINEL_1450',
      barsBySecurity: new Map(),
      tradableMask: new Map(),
      blackboard: bb.freeze(),
    };
  }

  function makeAnchor(pluginId: string) {
    return createEntryAnchorEnvelope({
      signalAnchorPriceLi: 1000n,
      originPluginId: pluginId,
    });
  }

  function makeIntent(
    strategyId: string,
    securityCode: string,
    opts: Partial<TargetIntent> = {},
  ): TargetIntent {
    return {
      strategyId,
      securityCode,
      effectiveTime,
      source: opts.urgentRiskCut ? 'RISK_EXIT' : 'ALPHA',
      mode: opts.mode ?? 'EVENT',
      ...opts,
    };
  }

  describe('PassThroughEventOptimizer (Morphology A: single-security pure CTA)', () => {
    it('passes through EVENT intents, enforces buyableMask, resolves pluginPriority collisions, and keeps unlisted held codes as HOLD', () => {
      const optimizer = new PassThroughEventOptimizer({
        pluginPriority: [
          'plugin.tactical.cyc-breakthrough',
          'plugin.tactical.cys-rapid-swing',
        ],
      });
      const slice = makeSlice();

      // Same-bar collision between CYS and CYC on 000001.SH -> CYC wins by pluginPriority
      const cysAnchor = makeAnchor('plugin.tactical.cys-rapid-swing');
      const cycAnchor = makeAnchor('plugin.tactical.cyc-breakthrough');

      const out = optimizer.optimize({
        strategyId: 'cys-cyc-dual-core',
        slice,
        tickKind: 'EOD_SENTINEL_1450',
        alphaIntents: [
          makeIntent('cys-cyc-dual-core', '000001.SH', {
            targetWeight: 1,
            priorityScore: 80,
            entryAnchors: cysAnchor,
            originPluginId: 'plugin.tactical.cys-rapid-swing',
          }),
          makeIntent('cys-cyc-dual-core', '000001.SH', {
            targetWeight: 1,
            priorityScore: 70,
            entryAnchors: cycAnchor,
            originPluginId: 'plugin.tactical.cyc-breakthrough',
          }),
          // Blocked by buyableMask -> filtered out
          makeIntent('cys-cyc-dual-core', '510300.SH', {
            targetWeight: 1,
            priorityScore: 99,
          }),
          // Sell signal on blocked-to-buy security MUST still pass through
          makeIntent('cys-cyc-dual-core', '510500.SH', {
            targetWeight: 0,
            priorityScore: 50,
          }),
        ],
        buyableMask: new Map([
          ['000001.SH', true],
          ['510300.SH', false],
          ['510500.SH', false],
        ]),
        // 880003 is held with no intent today -> MUST remain HOLD (absent from output)
        currentHeldCodes: new Set(['510500.SH', '880003']),
        lockedMinWeights: new Map(),
        grossExposureCap: 1.0,
      });

      expect(out).toHaveLength(2);
      const buyAlloc = out.find((a) => a.securityCode === '000001.SH')!;
      expect(buyAlloc.mode).toBe('EVENT');
      expect(buyAlloc.targetWeight).toBe(1.0);
      expect(buyAlloc.originPluginId).toBe('plugin.tactical.cyc-breakthrough');
      expect(buyAlloc.entryAnchors).toBe(cycAnchor);

      const sellAlloc = out.find((a) => a.securityCode === '510500.SH')!;
      expect(sellAlloc.targetWeight).toBe(0);

      // 880003 is NOT in output (HOLD semantics in EVENT mode)
      expect(out.find((a) => a.securityCode === '880003')).toBeUndefined();
    });

    it('prioritizes urgentRiskCut and SELL over BUY on the same security', () => {
      const optimizer = new PassThroughEventOptimizer({
        pluginPriority: ['plugin.buy', 'plugin.sell'],
      });
      const out = optimizer.optimize({
        strategyId: 'cta',
        slice: makeSlice(),
        tickKind: 'EOD_SENTINEL_1450',
        alphaIntents: [
          makeIntent('cta', '000001.SH', {
            targetWeight: 1,
            originPluginId: 'plugin.buy',
          }),
          makeIntent('cta', '000001.SH', {
            targetWeight: 0,
            urgentRiskCut: true,
            originPluginId: 'plugin.sell',
          }),
        ],
        buyableMask: new Map([['000001.SH', true]]),
        currentHeldCodes: new Set(['000001.SH']),
        lockedMinWeights: new Map(),
        grossExposureCap: 1.0,
      });

      expect(out).toHaveLength(1);
      expect(out[0].targetWeight).toBe(0);
      expect(out[0].originPluginId).toBe('plugin.sell');
    });
  });

  describe('SlotCappedCtaOptimizer (Morphology C: slot-capped CTA / hybrid funnel)', () => {
    it('enforces maxSlots, maxSlotsPerTheme, priorityScore DESC + code ASC tie-breaking, and EVENT HOLD semantics', () => {
      const optimizer = new SlotCappedCtaOptimizer({
        maxSlots: 3,
        maxSlotsPerTheme: 1,
        themeResolver,
      });

      // Currently holding 1 semiconductor ETF ('512480.SH') -> 2 slots left, semiconductor theme full!
      const out = optimizer.optimize({
        strategyId: 'sector-ignition',
        slice: makeSlice(),
        tickKind: 'EOD_SENTINEL_1450',
        alphaIntents: [
          // Same theme as held 512480.SH -> skipped even with top score!
          makeIntent('sector-ignition', '515000.SH', { priorityScore: 99 }),
          // Non-buyable -> skipped
          makeIntent('sector-ignition', '510300.SH', { priorityScore: 95 }),
          // Tie score 80 between 512800.SH and 512010.SH -> 512010.SH wins ASC tie-break
          makeIntent('sector-ignition', '512800.SH', {
            targetWeight: 1,
            priorityScore: 80,
          }),
          makeIntent('sector-ignition', '512010.SH', {
            targetWeight: 1,
            priorityScore: 80,
          }),
          makeIntent('sector-ignition', '511010.SH', {
            targetWeight: 1,
            priorityScore: 70,
          }),
        ],
        buyableMask: new Map([
          ['515000.SH', true],
          ['510300.SH', false],
          ['512800.SH', true],
          ['512010.SH', true],
          ['511010.SH', true],
        ]),
        currentHeldCodes: new Set(['512480.SH']),
        lockedMinWeights: new Map(),
        grossExposureCap: 1.0,
      });

      // Only 2 slots open -> 512010.SH and 512800.SH admitted (each 1/3 weight); 511010.SH truncated; 512480.SH stays HOLD
      expect(out.map((a) => a.securityCode)).toEqual([
        '512010.SH',
        '512800.SH',
      ]);
      expect(out[0].mode).toBe('EVENT');
      expect(out[0].targetWeight).toBeCloseTo(1 / 3, 6);
      expect(out[1].targetWeight).toBeCloseTo(1 / 3, 6);
    });

    it('supports INVERSE_VOLATILITY weighting with per-asset hard caps and default NO_PREEMPTION', () => {
      const slice = makeSlice({
        '511010.SH': 0.005, // low vol treasury -> would dominate inverse-vol without hard cap
        '512010.SH': 0.02,
      });
      const optimizer = new SlotCappedCtaOptimizer({
        maxSlots: 2,
        weightingScheme: 'INVERSE_VOLATILITY',
        volatilityKey: VOL_KEY,
        assetWeightCaps: { '511010.SH': 0.3 },
      });

      const out = optimizer.optimize({
        strategyId: 'hybrid',
        slice,
        tickKind: 'EOD_SENTINEL_1450',
        alphaIntents: [
          makeIntent('hybrid', '511010.SH', {
            targetWeight: 1,
            priorityScore: 90,
          }),
          makeIntent('hybrid', '512010.SH', {
            targetWeight: 1,
            priorityScore: 80,
          }),
        ],
        buyableMask: new Map([
          ['511010.SH', true],
          ['512010.SH', true],
        ]),
        currentHeldCodes: new Set(),
        lockedMinWeights: new Map(),
        grossExposureCap: 1.0,
      });

      const treasury = out.find((a) => a.securityCode === '511010.SH')!;
      const pharma = out.find((a) => a.securityCode === '512010.SH')!;
      expect(treasury.targetWeight).toBeCloseTo(0.3, 6);
      expect(pharma.targetWeight).toBeCloseTo(0.7, 6);

      // Full-slot default NO_PREEMPTION rejects all new buys
      const fullOut = optimizer.optimize({
        strategyId: 'hybrid',
        slice,
        tickKind: 'EOD_SENTINEL_1450',
        alphaIntents: [
          makeIntent('hybrid', '512800.SH', {
            targetWeight: 1,
            priorityScore: 99,
          }),
        ],
        buyableMask: new Map([['512800.SH', true]]),
        currentHeldCodes: new Set(['511010.SH', '512010.SH']),
        lockedMinWeights: new Map(),
        grossExposureCap: 1.0,
      });
      expect(fullOut).toEqual([]);

      // REPLACE_WEAKEST extension point admits new entry when non-locked weakest is selected
      const preemptOpt = new SlotCappedCtaOptimizer({
        maxSlots: 2,
        slotPreemptionPolicy: 'REPLACE_WEAKEST',
        replacementCandidateSelector: () => ['512010.SH'],
      });
      const preemptOut = preemptOpt.optimize({
        strategyId: 'hybrid',
        slice,
        tickKind: 'EOD_SENTINEL_1450',
        alphaIntents: [
          makeIntent('hybrid', '512800.SH', {
            targetWeight: 1,
            priorityScore: 99,
          }),
        ],
        buyableMask: new Map([['512800.SH', true]]),
        currentHeldCodes: new Set(['511010.SH', '512010.SH']),
        lockedMinWeights: new Map([['511010.SH', 0.4]]),
        grossExposureCap: 1.0,
      });
      expect(
        preemptOut.find((a) => a.securityCode === '512010.SH')?.targetWeight,
      ).toBe(0);
      expect(
        preemptOut.find((a) => a.securityCode === '512800.SH')?.targetWeight,
      ).toBeCloseTo(0.5, 6);
    });
  });

  describe('CrossSectionalWeightOptimizer (Morphology B: pure cross-sectional rotation)', () => {
    it('applies Top-K, rankBuffer hysteresis, nDrop limit, theme caps, and emits targetWeight: 0 for dropped held codes', () => {
      const optimizer = new CrossSectionalWeightOptimizer({
        topK: 2,
        rankBuffer: 1, // retain cutoff rank = 3
        nDrop: 1,
        maxPerTheme: 1,
        themeResolver,
      });

      // Universe scores:
      // 1: 512480.SH (95, semiconductor) - new
      // 2: 515000.SH (90, semiconductor) - new (blocked by maxPerTheme=1)
      // 3: 512010.SH (80, pharma) - held, within rankBuffer (<=3) -> RETAINED
      // 4: 512800.SH (70, bank) - held, fell out of rankBuffer -> DROPPED (nDrop=1 allows 1 drop)
      // 5: 511010.SH (60, treasury) - held, fell out -> wait: if 2 held dropped and nDrop=1, keep better-ranked!
      const out = optimizer.optimize({
        strategyId: 'cs-rot',
        slice: makeSlice(),
        tickKind: 'EOD_SENTINEL_1450',
        alphaIntents: [
          makeIntent('cs-rot', '512480.SH', {
            mode: 'WEIGHT',
            priorityScore: 95,
          }),
          makeIntent('cs-rot', '515000.SH', {
            mode: 'WEIGHT',
            priorityScore: 90,
          }),
          makeIntent('cs-rot', '512010.SH', {
            mode: 'WEIGHT',
            priorityScore: 80,
          }),
          makeIntent('cs-rot', '512800.SH', {
            mode: 'WEIGHT',
            priorityScore: 70,
          }),
          makeIntent('cs-rot', '511010.SH', {
            mode: 'WEIGHT',
            priorityScore: 60,
          }),
        ],
        buyableMask: new Map([
          ['512480.SH', true],
          ['515000.SH', true],
          ['512010.SH', true],
          ['512800.SH', true],
          ['511010.SH', true],
        ]),
        currentHeldCodes: new Set(['512010.SH', '512800.SH', '511010.SH']),
        lockedMinWeights: new Map(),
        grossExposureCap: 1.0,
      });

      const byCode = new Map(out.map((a) => [a.securityCode, a]));
      // Only 1 drop allowed -> worst (511010.SH) dropped to 0; 512800.SH forced kept; 512010.SH buffer kept!
      expect(byCode.get('511010.SH')?.targetWeight).toBe(0);
      expect(byCode.get('512800.SH')?.targetWeight).toBeCloseTo(0.5, 6);
      expect(byCode.get('512010.SH')?.targetWeight).toBeCloseTo(0.5, 6);
    });

    it('strictly respects lockedMinWeights (T+1/suspended floor) even for dropped holdings & tight grossExposureCap', () => {
      const optimizer = new CrossSectionalWeightOptimizer({
        topK: 2,
        weightingScheme: 'INVERSE_VOLATILITY',
        volatilityKey: VOL_KEY,
        maxWeightPerAsset: 0.6,
        maxWeightPerTheme: 0.65,
        themeResolver,
      });

      const slice = makeSlice({
        '512480.SH': 0.02,
        '512010.SH': 0.02,
        '512800.SH': 0.04,
      });

      // 512800.SH is NOT in Top-2, but 0.30 is T+1 locked!
      // Remaining 0.70 split between 512480.SH & 512010.SH (equal vol -> 0.35 each)
      const out = optimizer.optimize({
        strategyId: 'cs-rot',
        slice,
        tickKind: 'EOD_SENTINEL_1450',
        alphaIntents: [
          makeIntent('cs-rot', '512480.SH', {
            mode: 'WEIGHT',
            priorityScore: 95,
          }),
          makeIntent('cs-rot', '512010.SH', {
            mode: 'WEIGHT',
            priorityScore: 90,
          }),
          makeIntent('cs-rot', '512800.SH', {
            mode: 'WEIGHT',
            priorityScore: 10,
          }),
          makeIntent('cs-rot', '511010.SH', {
            mode: 'WEIGHT',
            priorityScore: 5,
          }),
        ],
        buyableMask: new Map([
          ['512480.SH', true],
          ['512010.SH', true],
          ['512800.SH', true],
          ['511010.SH', true],
        ]),
        currentHeldCodes: new Set(['512800.SH', '511010.SH']),
        lockedMinWeights: new Map([['512800.SH', 0.3]]),
        grossExposureCap: 1.0,
      });

      const byCode = new Map(out.map((a) => [a.securityCode, a]));
      expect(byCode.get('512800.SH')?.targetWeight).toBeCloseTo(0.3, 6);
      expect(byCode.get('512480.SH')?.targetWeight).toBeCloseTo(0.35, 6);
      expect(byCode.get('512010.SH')?.targetWeight).toBeCloseTo(0.35, 6);
      expect(byCode.get('511010.SH')?.targetWeight).toBe(0);

      // Even when grossExposureCap < sum(lockedMinWeights), locked floor is NEVER violated!
      const capBelowLocked = optimizer.optimize({
        strategyId: 'cs-rot',
        slice,
        tickKind: 'EOD_SENTINEL_1450',
        alphaIntents: [
          makeIntent('cs-rot', '512480.SH', {
            mode: 'WEIGHT',
            priorityScore: 95,
          }),
        ],
        buyableMask: new Map([['512480.SH', true]]),
        currentHeldCodes: new Set(['512800.SH']),
        lockedMinWeights: new Map([['512800.SH', 0.45]]),
        grossExposureCap: 0.2,
      });
      expect(
        capBelowLocked.find((a) => a.securityCode === '512800.SH')
          ?.targetWeight,
      ).toBeCloseTo(0.45, 6);

      expect(() => new CrossSectionalWeightOptimizer({ topK: 0 })).toThrow(
        InvalidOptimizerInputError,
      );
    });
  });

  describe('Mod 6: targetWeight / weightMultiplier tilt propagation', () => {
    it('scales SlotCappedCtaOptimizer and PassThroughEventOptimizer weights by buyer multiplier (1.0x vs 0.6x)', () => {
      const slice = makeSlice();
      const pass = new PassThroughEventOptimizer();
      const slot = new SlotCappedCtaOptimizer({ maxSlots: 2 });

      const buyFull = makeIntent('chan-swing', '510300.SH', {
        targetWeight: 1.0,
        priorityScore: 90,
      });
      const buyTilted = makeIntent('chan-swing', '510050.SH', {
        targetWeight: 0.6,
        priorityScore: 80,
      });

      const passOut = pass.optimize({
        strategyId: 'chan-swing',
        slice,
        tickKind: 'BAR_CLOSE_30M',
        alphaIntents: [buyFull, buyTilted],
        buyableMask: new Map([
          ['510300.SH', true],
          ['510050.SH', true],
        ]),
        currentHeldCodes: new Set(),
        lockedMinWeights: new Map(),
        grossExposureCap: 1.0,
      });
      expect(
        passOut.find((a) => a.securityCode === '510300.SH')?.targetWeight,
      ).toBe(1.0);
      expect(
        passOut.find((a) => a.securityCode === '510050.SH')?.targetWeight,
      ).toBe(0.6);

      const slotOut = slot.optimize({
        strategyId: 'chan-swing',
        slice,
        tickKind: 'BAR_CLOSE_30M',
        alphaIntents: [buyFull, buyTilted],
        buyableMask: new Map([
          ['510300.SH', true],
          ['510050.SH', true],
        ]),
        currentHeldCodes: new Set(),
        lockedMinWeights: new Map(),
        grossExposureCap: 1.0,
      });
      expect(
        slotOut.find((a) => a.securityCode === '510300.SH')?.targetWeight,
      ).toBeCloseTo(0.5, 6);
      expect(
        slotOut.find((a) => a.securityCode === '510050.SH')?.targetWeight,
      ).toBeCloseTo(0.3, 6);
    });
  });
});
