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

  it('redistributes surplus budget across same-tier and downstream strategies without exceeding total or per-strategy caps', () => {
    const ledger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 100_000_000n,
      initialEffectiveTime: day1,
    });

    // Case A: 高优非独占策略实际需求 (0.2) < 其单策略上限 (0.6)，剩余 0.8 顺延流向后续策略
    const crossTierArbiter = new PriorityStrategyBudgetArbiter({
      totalBudgetRatio: 0.9,
      rules: [
        {
          strategyId: 'strat-high',
          priority: 100,
          maxBudgetRatio: 0.6,
          exclusiveOnActive: false,
        },
        {
          strategyId: 'strat-mid',
          priority: 50,
          maxBudgetRatio: 0.5,
          exclusiveOnActive: false,
        },
        {
          strategyId: 'strat-low',
          priority: 10,
          maxBudgetRatio: 0.4,
          exclusiveOnActive: false,
        },
      ],
    });

    const crossDirs = crossTierArbiter.arbitrate({
      slice: makeSlice(day1),
      tickKind: 'EOD_SENTINEL_1450',
      alphaIntentsByStrategy: new Map([
        [
          'strat-high',
          [
            {
              ...makeBuyIntent('strat-high', '510300.SH', day1),
              targetWeight: 0.2,
            },
          ],
        ],
        [
          'strat-mid',
          [
            {
              ...makeBuyIntent('strat-mid', '510500.SH', day1),
              targetWeight: 0.8,
            },
          ],
        ],
        [
          'strat-low',
          [
            {
              ...makeBuyIntent('strat-low', '510300.SH', day1),
              targetWeight: 0.4,
            },
          ],
        ],
      ]),
      ledger: ledger.snapshot(day1),
    });

    expect(crossDirs.get('strat-high')?.maxBudgetRatio).toBeCloseTo(0.2, 12);
    // strat-mid 触达单策略上限 0.5，剩余 0.2 留给 strat-low
    expect(crossDirs.get('strat-mid')?.maxBudgetRatio).toBeCloseTo(0.5, 12);
    expect(crossDirs.get('strat-low')?.maxBudgetRatio).toBeCloseTo(0.2, 12);
    expect(crossDirs.get('strat-low')?.allowNewEntries).toBe(true);

    // Case B: 同层多策略（两遍水桶再分配），部分需求低于均分(0.1)且部分触达单策略上限(0.25)，余量精确流向第3条策略
    const sameTierArbiter = new PriorityStrategyBudgetArbiter({
      totalBudgetRatio: 0.9,
      rules: [
        {
          strategyId: 'peer-1',
          priority: 100,
          maxBudgetRatio: 0.6,
          exclusiveOnActive: false,
        },
        {
          strategyId: 'peer-2',
          priority: 100,
          maxBudgetRatio: 0.25,
          exclusiveOnActive: false,
        },
        {
          strategyId: 'peer-3',
          priority: 100,
          maxBudgetRatio: 0.7,
          exclusiveOnActive: false,
        },
      ],
    });

    const sameTierDirs = sameTierArbiter.arbitrate({
      slice: makeSlice(day1),
      tickKind: 'EOD_SENTINEL_1450',
      alphaIntentsByStrategy: new Map([
        [
          'peer-1',
          [
            {
              ...makeBuyIntent('peer-1', '510300.SH', day1),
              targetWeight: 0.1,
            },
          ],
        ],
        [
          'peer-2',
          [
            {
              ...makeBuyIntent('peer-2', '510500.SH', day1),
              targetWeight: 0.6,
            },
          ],
        ],
        [
          'peer-3',
          [
            {
              ...makeBuyIntent('peer-3', '510300.SH', day1),
              targetWeight: 0.8,
            },
          ],
        ],
      ]),
      ledger: ledger.snapshot(day1),
    });

    const p1 = sameTierDirs.get('peer-1')!.maxBudgetRatio;
    const p2 = sameTierDirs.get('peer-2')!.maxBudgetRatio;
    const p3 = sameTierDirs.get('peer-3')!.maxBudgetRatio;
    expect(p1).toBeCloseTo(0.1, 12);
    expect(p2).toBeCloseTo(0.25, 12);
    expect(p3).toBeCloseTo(0.55, 12);
    expect(p1 + p2 + p3).toBeLessThanOrEqual(0.9 + 1e-12);
  });

  it('v2 (a): Tier 100 exclusive preemptLowerMode PREEMPT_LIQUIDATE overrides arbiter FREEZE_NEW_ONLY, while Tier 50/40 stay FREEZE_NEW_ONLY', () => {
    const arbiter = new PriorityStrategyBudgetArbiter({
      preemptionMode: 'FREEZE_NEW_ONLY',
      rules: [
        {
          strategyId: 'tier100',
          priority: 100,
          maxBudgetRatio: 1.0,
          exclusiveOnActive: true,
          preemptLowerMode: 'PREEMPT_LIQUIDATE',
        },
        {
          strategyId: 'tier50',
          priority: 50,
          maxBudgetRatio: 0.6,
          exclusiveOnActive: false,
        },
        {
          strategyId: 'tier40',
          priority: 40,
          maxBudgetRatio: 0.5,
          exclusiveOnActive: false,
        },
      ],
    });

    const ledger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 100_000_000n,
      initialEffectiveTime: day1,
    });
    ledger.recordBuyFill({
      strategyId: 'tier40',
      securityCode: '510500.SH',
      shares: 4000,
      priceLi: 5000n,
      effectiveTime: day1,
      entryAnchors: anchors,
      feesLi: 0n,
    });
    ledger.settleDayClose(day1);

    const dirs = arbiter.arbitrate({
      slice: makeSlice(day2),
      tickKind: 'EOD_SENTINEL_1450',
      alphaIntentsByStrategy: new Map([
        ['tier100', [makeBuyIntent('tier100', '510300.SH', day2)]],
        ['tier50', [makeBuyIntent('tier50', '510300.SH', day2)]],
      ]),
      ledger: ledger.snapshot(day2),
    });

    expect(dirs.get('tier100')?.allowNewEntries).toBe(true);
    expect(dirs.get('tier50')?.forceLiquidateNonLocked).toBe(true);
    expect(dirs.get('tier50')?.preemptionMode).toBe('PREEMPT_LIQUIDATE');
    expect(dirs.get('tier40')?.forceLiquidateNonLocked).toBe(true);
    expect(dirs.get('tier40')?.maxBudgetRatio).toBe(0);
    expect(dirs.get('tier40')?.preemptionMode).toBe('PREEMPT_LIQUIDATE');

    // When Tier 100 is idle, Tier 50/40 use arbiter FREEZE_NEW_ONLY
    const dirsNoTier100 = arbiter.arbitrate({
      slice: makeSlice(day2),
      tickKind: 'EOD_SENTINEL_1450',
      alphaIntentsByStrategy: new Map([
        ['tier50', [makeBuyIntent('tier50', '510300.SH', day2)]],
      ]),
      ledger: ledger.snapshot(day2),
    });
    expect(dirsNoTier100.get('tier50')?.preemptionMode).toBe('FREEZE_NEW_ONLY');
    expect(dirsNoTier100.get('tier40')?.forceLiquidateNonLocked).toBe(false);
    expect(dirsNoTier100.get('tier40')?.preemptionMode).toBe('FREEZE_NEW_ONLY');
  });

  it('v2 (b): quotaExhaustedMode PREEMPT_LIQUIDATE lets Tier 30 bond liquidate when higher non-exclusive tier uses 100% quota while Tier 40 keeps FREEZE_NEW_ONLY', () => {
    const arbiter = new PriorityStrategyBudgetArbiter({
      preemptionMode: 'FREEZE_NEW_ONLY',
      rules: [
        {
          strategyId: 'tier60',
          priority: 60,
          maxBudgetRatio: 1.0,
          exclusiveOnActive: false,
        },
        {
          strategyId: 'tier40-dual',
          priority: 40,
          maxBudgetRatio: 1.0,
          exclusiveOnActive: false,
        },
        {
          strategyId: 'tier30-bond',
          priority: 30,
          maxBudgetRatio: 1.0,
          exclusiveOnActive: false,
          quotaExhaustedMode: 'PREEMPT_LIQUIDATE',
        },
      ],
    });

    const ledger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 100_000_000n,
      initialEffectiveTime: day1,
    });
    ledger.recordBuyFill({
      strategyId: 'tier40-dual',
      securityCode: '510300.SH',
      shares: 5000,
      priceLi: 4000n,
      effectiveTime: day1,
      entryAnchors: anchors,
      feesLi: 0n,
    });
    ledger.recordBuyFill({
      strategyId: 'tier30-bond',
      securityCode: '510500.SH',
      shares: 4000,
      priceLi: 5000n,
      effectiveTime: day1,
      entryAnchors: anchors,
      feesLi: 0n,
    });
    ledger.settleDayClose(day1);

    const dirs = arbiter.arbitrate({
      slice: makeSlice(day2),
      tickKind: 'EOD_SENTINEL_1450',
      alphaIntentsByStrategy: new Map([
        ['tier60', [makeBuyIntent('tier60', '510300.SH', day2)]],
      ]),
      ledger: ledger.snapshot(day2),
    });

    expect(dirs.get('tier60')?.allowNewEntries).toBe(true);
    expect(dirs.get('tier40-dual')?.allowNewEntries).toBe(false);
    expect(dirs.get('tier40-dual')?.forceLiquidateNonLocked).toBe(false);
    expect(dirs.get('tier40-dual')?.preemptionMode).toBe('FREEZE_NEW_ONLY');
    expect(dirs.get('tier30-bond')?.allowNewEntries).toBe(false);
    expect(dirs.get('tier30-bond')?.forceLiquidateNonLocked).toBe(true);
    expect(dirs.get('tier30-bond')?.maxBudgetRatio).toBe(0);
    expect(dirs.get('tier30-bond')?.preemptionMode).toBe('PREEMPT_LIQUIDATE');
  });

  it('v2 (c): regimePredicate false with regimeExitMode LIQUIDATE_NON_LOCKED forces liquidation and does not deduct held from lower tiers', () => {
    const arbiter = new PriorityStrategyBudgetArbiter({
      rules: [
        {
          strategyId: 'bull-only',
          priority: 100,
          maxBudgetRatio: 1.0,
          regimePredicate: (bb) => bb.get(REGIME_KEY) === 'BULL',
          regimeExitMode: 'LIQUIDATE_NON_LOCKED',
        },
        {
          strategyId: 'bear-bond',
          priority: 50,
          maxBudgetRatio: 1.0,
          exclusiveOnActive: false,
        },
      ],
    });

    const ledger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 100_000_000n,
      initialEffectiveTime: day1,
    });
    // bull-only holds 50% equity (unlocked)
    ledger.recordBuyFill({
      strategyId: 'bull-only',
      securityCode: '510500.SH',
      shares: 10_000,
      priceLi: 5000n,
      effectiveTime: day1,
      entryAnchors: anchors,
      feesLi: 0n,
    });
    ledger.settleDayClose(day1);

    const dirs = arbiter.arbitrate({
      slice: makeSlice(day2, 'BEAR'),
      tickKind: 'EOD_SENTINEL_1450',
      alphaIntentsByStrategy: new Map([
        ['bear-bond', [makeBuyIntent('bear-bond', '510300.SH', day2)]],
      ]),
      ledger: ledger.snapshot(day2),
    });

    expect(dirs.get('bull-only')?.allowNewEntries).toBe(false);
    expect(dirs.get('bull-only')?.forceLiquidateNonLocked).toBe(true);
    expect(dirs.get('bull-only')?.maxBudgetRatio).toBe(0);
    expect(dirs.get('bull-only')?.reason).toBe('regime_blocked');
    // Lower tier gets full 1.0 budget because unlocked held was NOT deducted
    expect(dirs.get('bear-bond')?.allowNewEntries).toBe(true);
    expect(dirs.get('bear-bond')?.maxBudgetRatio).toBeCloseTo(1.0, 12);
  });

  it('v2 (d): drainBeforeActivate freezes incoming strategy while blocker holds open T+1 shares, then unblocks once flat', () => {
    const arbiter = new PriorityStrategyBudgetArbiter({
      rules: [
        {
          strategyId: 'exiting',
          priority: 80,
          maxBudgetRatio: 0.5,
          exclusiveOnActive: false,
        },
        {
          strategyId: 'entering',
          priority: 50,
          maxBudgetRatio: 0.5,
          exclusiveOnActive: false,
          drainBeforeActivate: ['exiting'],
        },
      ],
    });

    const ledger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 100_000_000n,
      initialEffectiveTime: day1,
    });
    // Day 1: exiting holds open shares (T+1 locked)
    ledger.recordBuyFill({
      strategyId: 'exiting',
      securityCode: '510300.SH',
      shares: 5000,
      priceLi: 4000n,
      effectiveTime: day1,
      entryAnchors: anchors,
      feesLi: 0n,
    });

    const blockedDirs = arbiter.arbitrate({
      slice: makeSlice(day1),
      tickKind: 'EOD_SENTINEL_1450',
      alphaIntentsByStrategy: new Map([
        ['entering', [makeBuyIntent('entering', '510500.SH', day1)]],
      ]),
      ledger: ledger.snapshot(day1),
    });
    expect(blockedDirs.get('entering')?.allowNewEntries).toBe(false);
    expect(blockedDirs.get('entering')?.forceLiquidateNonLocked).toBe(false);
    expect(blockedDirs.get('entering')?.reason).toBe('draining:exiting');

    // Day 2: exiting sells everything -> entering activates
    ledger.settleDayClose(day1);
    ledger.recordSellFill({
      strategyId: 'exiting',
      securityCode: '510300.SH',
      shares: 5000,
      priceLi: 4000n,
      effectiveTime: day2,
      feesLi: 0n,
    });

    const unblockedDirs = arbiter.arbitrate({
      slice: makeSlice(day2),
      tickKind: 'EOD_SENTINEL_1450',
      alphaIntentsByStrategy: new Map([
        ['entering', [makeBuyIntent('entering', '510500.SH', day2)]],
      ]),
      ledger: ledger.snapshot(day2),
    });
    expect(unblockedDirs.get('entering')?.allowNewEntries).toBe(true);
    expect(unblockedDirs.get('entering')?.reason).toBe('active_granted');
  });

  it('v2 (e): reserveFullCapWhenActive reserves full capUnits instead of shrunken held value', () => {
    const arbiter = new PriorityStrategyBudgetArbiter({
      rules: [
        {
          strategyId: 'reserved-tier',
          priority: 80,
          maxBudgetRatio: 0.6,
          exclusiveOnActive: false,
          reserveFullCapWhenActive: true,
        },
        {
          strategyId: 'lower-tier',
          priority: 40,
          maxBudgetRatio: 1.0,
          exclusiveOnActive: false,
        },
      ],
    });

    const ledger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 100_000_000n,
      initialEffectiveTime: day1,
    });
    // reserved-tier holds only 20% of equity (e.g. after drawdown), with no new buy intent
    ledger.recordBuyFill({
      strategyId: 'reserved-tier',
      securityCode: '510500.SH',
      shares: 4000,
      priceLi: 5000n,
      effectiveTime: day1,
      entryAnchors: anchors,
      feesLi: 0n,
    });
    ledger.settleDayClose(day1);

    const dirs = arbiter.arbitrate({
      slice: makeSlice(day2),
      tickKind: 'EOD_SENTINEL_1450',
      alphaIntentsByStrategy: new Map([
        ['lower-tier', [makeBuyIntent('lower-tier', '510300.SH', day2)]],
      ]),
      ledger: ledger.snapshot(day2),
    });

    // reserved-tier reserves full 0.6, leaving only 0.4 for lower-tier
    expect(dirs.get('reserved-tier')?.maxBudgetRatio).toBeCloseTo(0.6, 12);
    expect(dirs.get('lower-tier')?.maxBudgetRatio).toBeCloseTo(0.4, 12);
  });
});
