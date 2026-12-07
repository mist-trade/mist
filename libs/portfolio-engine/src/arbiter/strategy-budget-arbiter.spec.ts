import {
  InvalidArbiterConfigError,
  PortfolioLedger,
  PriorityStrategyBudgetArbiter,
  TickBlackboard,
  computeStrategyLockedMinWeights,
  createContextKey,
  createEntryAnchorEnvelope,
  type PanelSlice,
  type TargetIntent,
} from '@app/portfolio-engine';

describe('Arbiter Layer ([3A] PriorityStrategyBudgetArbiter)', () => {
  const day1 = new Date('2026-06-01T06:50:00.000Z');
  const day2 = new Date('2026-06-02T06:50:00.000Z');
  const REGIME_KEY = createContextKey<string>('regime.self');

  const anchors = createEntryAnchorEnvelope({
    signalAnchorPriceLi: 4000n,
    originPluginId: 'plugin.test',
  });

  function makeSlice(
    effectiveTime: Date,
    regime = 'BULL',
    suspendedCodes: readonly string[] = [],
  ): PanelSlice {
    const bb = new TickBlackboard().set(REGIME_KEY, regime).freeze();
    const suspendedSet = new Set(suspendedCodes);
    return {
      effectiveTime,
      tickKind: 'EOD_SENTINEL_1450',
      barsBySecurity: new Map([
        [
          '510300.SH',
          {
            securityCode: '510300.SH',
            source: 'qmt',
            period: 1440,
            timestamp: effectiveTime,
            open: 4,
            high: 4,
            low: 4,
            close: 4,
            volume: '1000',
            amount: '4000',
            type: 'complete',
            isSuspended: suspendedSet.has('510300.SH'),
          },
        ],
        [
          '510500.SH',
          {
            securityCode: '510500.SH',
            source: 'qmt',
            period: 1440,
            timestamp: effectiveTime,
            open: 5,
            high: 5,
            low: 5,
            close: 5,
            volume: '1000',
            amount: '5000',
            type: 'complete',
            isSuspended: suspendedSet.has('510500.SH'),
          },
        ],
      ]),
      tradableMask: new Map([
        ['510300.SH', !suspendedSet.has('510300.SH')],
        ['510500.SH', !suspendedSet.has('510500.SH')],
      ]),
      blackboard: bb,
    };
  }

  function makeBuyIntent(
    strategyId: string,
    securityCode: string,
    effectiveTime: Date,
  ): TargetIntent {
    return {
      strategyId,
      securityCode,
      effectiveTime,
      source: 'ALPHA',
      mode: 'EVENT',
      targetWeight: 1,
      priorityScore: 90,
      entryAnchors: anchors,
    };
  }

  it('defaults to FREEZE_NEW_ONLY: flows quota down when broad-cta is idle, freezes new entries without liquidating legacy holdings when active', () => {
    const arbiter = new PriorityStrategyBudgetArbiter({
      rules: [
        { strategyId: 'broad-cta', maxBudgetRatio: 1.0 },
        { strategyId: 'sector-ignition', maxBudgetRatio: 1.0 },
        { strategyId: 'sector-rotation', maxBudgetRatio: 1.0 },
      ],
    });
    expect(arbiter.preemptionMode).toBe('FREEZE_NEW_ONLY');

    const ledger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 100_000_000n,
      initialEffectiveTime: day1,
    });
    // Sector ignition already holds 10,000 shares of 510500.SH @ 5 yuan = 50,000,000 Li (50% of equity)
    ledger.recordBuyFill({
      strategyId: 'sector-ignition',
      securityCode: '510500.SH',
      shares: 10_000,
      priceLi: 5000n,
      effectiveTime: day1,
      entryAnchors: anchors,
      feesLi: 0n,
    });
    ledger.settleDayClose(day1);

    // Case 1: broad-cta idle -> sector-ignition gets remaining quota & allowNewEntries=true
    const idleDirectives = arbiter.arbitrate({
      slice: makeSlice(day2),
      tickKind: 'EOD_SENTINEL_1450',
      alphaIntentsByStrategy: new Map([
        ['broad-cta', []],
        [
          'sector-ignition',
          [makeBuyIntent('sector-ignition', '510300.SH', day2)],
        ],
      ]),
      ledger: ledger.snapshot(day2),
    });
    expect(idleDirectives.get('broad-cta')?.allowNewEntries).toBe(true);
    expect(idleDirectives.get('sector-ignition')?.allowNewEntries).toBe(true);
    expect(idleDirectives.get('sector-ignition')?.forceLiquidateNonLocked).toBe(
      false,
    );

    // Case 2: broad-cta triggers BUY -> lower strategies get allowNewEntries=false, forceLiquidateNonLocked=false
    const preemptDirectives = arbiter.arbitrate({
      slice: makeSlice(day2),
      tickKind: 'EOD_SENTINEL_1450',
      alphaIntentsByStrategy: new Map([
        ['broad-cta', [makeBuyIntent('broad-cta', '510300.SH', day2)]],
        [
          'sector-ignition',
          [makeBuyIntent('sector-ignition', '510300.SH', day2)],
        ],
        [
          'sector-rotation',
          [makeBuyIntent('sector-rotation', '510300.SH', day2)],
        ],
      ]),
      ledger: ledger.snapshot(day2),
    });

    expect(preemptDirectives.get('broad-cta')?.allowNewEntries).toBe(true);
    expect(preemptDirectives.get('broad-cta')?.maxBudgetRatio).toBe(1.0);

    const sectorDir = preemptDirectives.get('sector-ignition')!;
    expect(sectorDir.allowNewEntries).toBe(false);
    expect(sectorDir.forceLiquidateNonLocked).toBe(false);
    expect(sectorDir.maxBudgetRatio).toBeCloseTo(0.5, 6);

    const rotDir = preemptDirectives.get('sector-rotation')!;
    expect(rotDir.allowNewEntries).toBe(false);
    expect(rotDir.forceLiquidateNonLocked).toBe(false);
    expect(rotDir.maxBudgetRatio).toBe(0);
  });

  it('supports PREEMPT_LIQUIDATE while strictly preserving non-sellable T+1 / suspended floor', () => {
    const arbiter = new PriorityStrategyBudgetArbiter({
      preemptionMode: 'PREEMPT_LIQUIDATE',
      rules: [
        { strategyId: 'broad-cta', maxBudgetRatio: 1.0 },
        { strategyId: 'sector-ignition', maxBudgetRatio: 1.0 },
      ],
    });
    expect(arbiter.preemptionMode).toBe('PREEMPT_LIQUIDATE');

    const ledger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 100_000_000n,
      initialEffectiveTime: day1,
    });
    // Day 1 buy: 5,000 shares @ 5 yuan = 25,000,000 Li (settled on day 2)
    ledger.recordBuyFill({
      strategyId: 'sector-ignition',
      securityCode: '510500.SH',
      shares: 5_000,
      priceLi: 5000n,
      effectiveTime: day1,
      entryAnchors: anchors,
      feesLi: 0n,
    });
    ledger.settleDayClose(day1);

    // Day 2 buy (T+1 frozen): 5,000 shares @ 5 yuan = 25,000,000 Li
    ledger.recordBuyFill({
      strategyId: 'sector-ignition',
      securityCode: '510500.SH',
      shares: 5_000,
      priceLi: 5000n,
      effectiveTime: day2,
      entryAnchors: anchors,
      feesLi: 0n,
    });

    const sliceDay2 = makeSlice(day2);
    const snap = ledger.snapshot(day2);

    // Locked T+1 floor is 25% (5,000 frozen shares out of 100,000,000 Li equity)
    const lockedWeights = computeStrategyLockedMinWeights(
      'sector-ignition',
      sliceDay2,
      snap,
    );
    expect(lockedWeights.get('510500.SH')).toBeCloseTo(0.25, 6);

    const directives = arbiter.arbitrate({
      slice: sliceDay2,
      tickKind: 'EOD_SENTINEL_1450',
      alphaIntentsByStrategy: new Map([
        ['broad-cta', [makeBuyIntent('broad-cta', '510300.SH', day2)]],
      ]),
      ledger: snap,
    });

    const sectorDir = directives.get('sector-ignition')!;
    expect(sectorDir.allowNewEntries).toBe(false);
    expect(sectorDir.forceLiquidateNonLocked).toBe(true);
    expect(sectorDir.maxBudgetRatio).toBeCloseTo(0.25, 6);

    // If 510500.SH is suspended, ALL 50% becomes locked floor!
    const suspendedSlice = makeSlice(day2, 'BULL', ['510500.SH']);
    const suspendedDir = arbiter.arbitrate({
      slice: suspendedSlice,
      tickKind: 'EOD_SENTINEL_1450',
      alphaIntentsByStrategy: new Map([
        ['broad-cta', [makeBuyIntent('broad-cta', '510300.SH', day2)]],
      ]),
      ledger: snap,
    });
    expect(suspendedDir.get('sector-ignition')?.forceLiquidateNonLocked).toBe(
      true,
    );
    expect(suspendedDir.get('sector-ignition')?.maxBudgetRatio).toBeCloseTo(
      0.5,
      6,
    );
  });

  it('supports regime predicates, partial quota sharing, and fail-closed validation', () => {
    const arbiter = new PriorityStrategyBudgetArbiter({
      rules: [
        {
          strategyId: 'broad-cta',
          priority: 100,
          maxBudgetRatio: 0.4,
          exclusiveOnActive: false,
          regimePredicate: (bb) => bb.get(REGIME_KEY) === 'BEAR',
        },
        {
          strategyId: 'sector-rotation',
          priority: 50,
          resolveBudgetRatio: (bb) =>
            bb.get(REGIME_KEY) === 'BULL' ? 1.0 : 0.5,
        },
      ],
    });

    const ledger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 100_000_000n,
      initialEffectiveTime: day1,
    });

    // In BEAR regime, broad-cta activates with 0.4 -> sector-rotation gets min(0.5, 0.6) = 0.5
    const bearDirs = arbiter.arbitrate({
      slice: makeSlice(day1, 'BEAR'),
      tickKind: 'EOD_SENTINEL_1450',
      alphaIntentsByStrategy: new Map([
        ['broad-cta', [makeBuyIntent('broad-cta', '510300.SH', day1)]],
        ['unregistered', [makeBuyIntent('unregistered', '510300.SH', day1)]],
      ]),
      ledger: ledger.snapshot(day1),
    });
    expect(bearDirs.get('broad-cta')?.maxBudgetRatio).toBeCloseTo(0.4, 6);
    expect(bearDirs.get('sector-rotation')?.maxBudgetRatio).toBeCloseTo(0.5, 6);
    expect(bearDirs.get('sector-rotation')?.allowNewEntries).toBe(true);
    expect(bearDirs.get('unregistered')?.allowNewEntries).toBe(false);
    expect(bearDirs.get('unregistered')?.maxBudgetRatio).toBe(0);

    // In BULL regime, broad-cta regimePredicate returns false -> blocked
    const bullDirs = arbiter.arbitrate({
      slice: makeSlice(day1, 'BULL'),
      tickKind: 'EOD_SENTINEL_1450',
      alphaIntentsByStrategy: new Map([
        ['broad-cta', [makeBuyIntent('broad-cta', '510300.SH', day1)]],
      ]),
      ledger: ledger.snapshot(day1),
    });
    expect(bullDirs.get('broad-cta')?.allowNewEntries).toBe(false);
    expect(bullDirs.get('broad-cta')?.reason).toBe('regime_blocked');
    expect(bullDirs.get('sector-rotation')?.maxBudgetRatio).toBe(1.0);

    expect(() => new PriorityStrategyBudgetArbiter({ rules: [] })).toThrow(
      InvalidArbiterConfigError,
    );
  });
});
