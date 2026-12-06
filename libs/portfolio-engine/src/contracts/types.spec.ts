import type { FactorContext, FactorOpinion } from '@app/strategy';
import {
  DEFAULT_NETTING_MODE,
  DEFAULT_PREEMPTION_MODE,
  DEFAULT_SLOT_PREEMPTION_POLICY,
  ENGINE_TICK_KINDS,
  InvalidStrategySecurityKeyError,
  STRATEGY_SECURITY_KEY_SEPARATOR,
  TickBlackboard,
  assertValidSecurityCode,
  assertValidStrategyId,
  createEntryAnchorEnvelope,
  createStrategySecurityKey,
  decodeStrategySecurityKey,
  encodeStrategySecurityKey,
  isSameStrategySecurityKey,
  type ExitStateStore,
  type OrderRequest,
  type PanelSlice,
  type PortfolioLedgerSnapshot,
  type PortfolioOptimizer,
  type PortfolioRebalancer,
  type PositionExitPlugin,
  type PositionExitState,
  type RiskLockoutRegistry,
  type StrategyBudgetArbiter,
  type StrategySchedulePolicy,
  type TargetIntent,
  type TimeSeriesPluginAdapter,
} from '@app/portfolio-engine';

describe('PortfolioEngine frozen contracts & StrategySecurityKey codec', () => {
  describe('StrategySecurityKey codec', () => {
    it('round-trips valid strategyId and securityCode deterministically', () => {
      const cases = [
        { strategyId: 'cys-cyc-dual-core', securityCode: '000001.SH' },
        { strategyId: 'def_12_v3', securityCode: '510300.SH' },
        { strategyId: 'sector:ignition', securityCode: '520500.SH' },
        { strategyId: 'broad-cta', securityCode: '880003' },
      ];

      for (const item of cases) {
        const key = createStrategySecurityKey(
          item.strategyId,
          item.securityCode,
        );
        expect(Object.isFrozen(key)).toBe(true);
        const encoded = encodeStrategySecurityKey(key);
        expect(encoded).toBe(
          `${item.strategyId}${STRATEGY_SECURITY_KEY_SEPARATOR}${item.securityCode}`,
        );
        const decoded = decodeStrategySecurityKey(encoded);
        expect(decoded).toEqual(item);
        expect(isSameStrategySecurityKey(key, decoded)).toBe(true);
      }
    });

    it('rejects empty strings, whitespace padding, control chars, and illegal separators (fail-closed)', () => {
      const badStrategyIds = [
        '',
        '   ',
        ' lead',
        'trail ',
        'bad::id',
        'bad:',
        'bad\0id',
        'bad\nid',
      ];
      for (const bad of badStrategyIds) {
        expect(() => assertValidStrategyId(bad)).toThrow(
          InvalidStrategySecurityKeyError,
        );
        expect(() =>
          encodeStrategySecurityKey({
            strategyId: bad,
            securityCode: '510300.SH',
          }),
        ).toThrow(InvalidStrategySecurityKeyError);
      }

      const badSecurityCodes = [
        '',
        ' ',
        ' 510300.SH',
        '510300.SH ',
        '510300::SH',
        ':510300.SH',
        '510300\0.SH',
        '510300\t.SH',
      ];
      for (const bad of badSecurityCodes) {
        expect(() => assertValidSecurityCode(bad)).toThrow(
          InvalidStrategySecurityKeyError,
        );
        expect(() =>
          encodeStrategySecurityKey({
            strategyId: 'broad-cta',
            securityCode: bad,
          }),
        ).toThrow(InvalidStrategySecurityKeyError);
      }

      const badEncodedKeys = [
        '',
        'broad-cta',
        '::510300.SH',
        'broad-cta::',
        'a::b::c',
        'a:::b',
        'a::::b',
        'a::b\0c',
        ' a::510300.SH',
        'a::510300.SH ',
      ];
      for (const bad of badEncodedKeys) {
        expect(() => decodeStrategySecurityKey(bad)).toThrow(
          InvalidStrategySecurityKeyError,
        );
      }
    });

    it('distinguishes different StrategySecurityKeys accurately', () => {
      const a = createStrategySecurityKey('strat-a', '510300.SH');
      const b = createStrategySecurityKey('strat-b', '510300.SH');
      const c = createStrategySecurityKey('strat-a', '510500.SH');
      expect(isSameStrategySecurityKey(a, b)).toBe(false);
      expect(isSameStrategySecurityKey(a, c)).toBe(false);
    });
  });

  describe('Frozen contract defaults & interface signatures', () => {
    it('freezes all EngineTickKind values and architectural default policies', () => {
      expect(ENGINE_TICK_KINDS).toEqual([
        'MARKET_OPEN_0930',
        'BAR_CLOSE_5M',
        'BAR_CLOSE_30M',
        'EOD_SENTINEL_1430',
        'EOD_SENTINEL_1450',
        'MARKET_CLOSE_1500',
      ]);
      expect(DEFAULT_PREEMPTION_MODE).toBe('FREEZE_NEW_ONLY');
      expect(DEFAULT_SLOT_PREEMPTION_POLICY).toBe('NO_PREEMPTION');
      expect(DEFAULT_NETTING_MODE).toBe('DISABLED');
    });

    it('supports full downstream S2-D contract shapes with strict TimeSeriesPluginAdapter signature', () => {
      const effectiveTime = new Date('2026-06-01T06:50:00.000Z');
      const blackboard = new TickBlackboard().freeze();

      const slice: PanelSlice = {
        effectiveTime,
        tickKind: 'EOD_SENTINEL_1450',
        barsBySecurity: new Map(),
        tradableMask: new Map([['510300.SH', true]]),
        blackboard,
      };

      const schedule: StrategySchedulePolicy = {
        strategyId: 'broad-cta',
        decisionTicks: ['EOD_SENTINEL_1450'],
        exitTicks: ['BAR_CLOSE_5M', 'EOD_SENTINEL_1450'],
        exposureCapByTick: { BAR_CLOSE_30M: 0.4, EOD_SENTINEL_1450: 1.0 },
      };

      const envelope = createEntryAnchorEnvelope({
        signalAnchorPriceLi: 4250n,
        initialDefensePriceLi: 4050n,
        entryLowLi: 4180n,
        atr0Li: 65n,
        originPluginId: 'plugin.tactical.cyc-breakthrough',
        custom: { schema: 'cyc_v2', level: 1 },
      });

      const intent: TargetIntent = {
        strategyId: schedule.strategyId,
        securityCode: '510300.SH',
        effectiveTime,
        source: 'ALPHA',
        mode: 'EVENT',
        targetWeight: 1.0,
        priorityScore: 100,
        entryAnchors: envelope,
      };

      const mergedExitState: PositionExitState = {
        mode: 'MERGED',
        highestCloseSinceEntryLi: 4500n,
        currentStage: 'RALLY',
        unifiedStopPriceLi: 4200n,
        meta: { trailBars: 5 },
      };
      const multiLotExitState: PositionExitState = {
        mode: 'MULTI_LOT',
        lots: [
          {
            lotId: 'lot-1',
            openedAtIso: effectiveTime.toISOString(),
            remainingShares: 1000,
            entryAnchors: envelope,
            trailingStopPriceLi: 4100n,
          },
        ],
      };

      const lockoutRegistry: RiskLockoutRegistry = {
        lock: () => undefined,
        isBuyBlocked: () => false,
        onTick: () => undefined,
      };

      const arbiter: StrategyBudgetArbiter = {
        preemptionMode: DEFAULT_PREEMPTION_MODE,
        arbitrate: () =>
          new Map([
            [
              'broad-cta',
              {
                strategyId: 'broad-cta',
                maxBudgetRatio: 1,
                allowNewEntries: true,
                forceLiquidateNonLocked: false,
                preemptionMode: DEFAULT_PREEMPTION_MODE,
                reason: 'normal',
              },
            ],
          ]),
      };

      const optimizer: PortfolioOptimizer = {
        optimize: () => [
          {
            strategyId: 'broad-cta',
            securityCode: '510300.SH',
            mode: 'EVENT',
            targetWeight: 1,
            priorityScore: 100,
            entryAnchors: envelope,
          },
        ],
      };

      const exitPlugin: PositionExitPlugin = {
        id: 'plugin.exit.sample',
        evaluateExit: () => ({
          nextState: mergedExitState,
          lockoutRule: { kind: 'SAME_DAY_ONLY', reason: 'stop_hit' },
        }),
      };

      const exitStore: ExitStateStore = {
        get: () => multiLotExitState,
        set: () => undefined,
        delete: () => true,
        scaleLotsProRata: () => undefined,
      };

      const orderReq: OrderRequest = {
        strategyId: 'broad-cta',
        securityCode: '510300.SH',
        side: 'BUY',
        sizing: {
          kind: 'CASH_BUFFER_RATIO',
          bufferRatio: 0.95,
          requestedQuantity: 1000,
        },
        priorityScore: 100,
        entryAnchors: envelope,
      };

      const rebalancer: PortfolioRebalancer = {
        cashShortfallPolicy: 'PRIORITY_TRUNCATE',
        planSellOrders: () => [],
        planBuyOrders: () => [orderReq],
      };

      const adapter: TimeSeriesPluginAdapter = {
        adaptSliceToFactorContext: (
          panelSlice: PanelSlice,
          securityCode: string,
        ): FactorContext => ({
          securityCode,
          timestamp: panelSlice.effectiveTime,
          period: 1440,
          attributes: new Map<string, unknown>(),
        }),
        mapOpinionToTargetIntent: (
          strategyId: string,
          securityCode: string,
          opinion: FactorOpinion,
        ): TargetIntent => ({
          strategyId,
          securityCode,
          effectiveTime,
          source: 'ALPHA',
          mode: 'EVENT',
          targetWeight: opinion.action === 'BUY' ? 1 : 0,
        }),
      };

      const emptyLedgerSnap: PortfolioLedgerSnapshot = {
        effectiveTime,
        totalPhysicalCashLi: 1_000_000_000n,
        availableCashByStrategyLi: new Map([['broad-cta', 1_000_000_000n]]),
        logicalPositions: new Map(),
        physicalPositions: new Map(),
      };

      expect(adapter.adaptSliceToFactorContext.length).toBe(2);
      expect(
        lockoutRegistry.isBuyBlocked(
          { strategyId: 'broad-cta', securityCode: '510300.SH' },
          effectiveTime,
        ),
      ).toBe(false);
      expect(
        arbiter.arbitrate({
          slice,
          tickKind: slice.tickKind,
          alphaIntentsByStrategy: new Map([['broad-cta', [intent]]]),
          ledger: emptyLedgerSnap,
        }).size,
      ).toBe(1);
      expect(
        optimizer.optimize({
          strategyId: 'broad-cta',
          slice,
          tickKind: slice.tickKind,
          alphaIntents: [intent],
          buyableMask: slice.tradableMask,
          currentHeldCodes: new Set(),
          lockedMinWeights: new Map(),
          grossExposureCap: 1,
        }),
      ).toHaveLength(1);
      expect(
        exitPlugin.evaluateExit({
          slice,
          position: {
            strategyId: 'broad-cta',
            securityCode: '510300.SH',
            lifecycleState: 'OPENED',
            logicalShares: 1000,
            entryAnchors: envelope,
            openedAt: effectiveTime,
          },
          prevState: mergedExitState,
        }).nextState?.mode,
      ).toBe('MERGED');
      expect(
        exitStore.get({ strategyId: 'broad-cta', securityCode: '510300.SH' })
          ?.mode,
      ).toBe('MULTI_LOT');
      expect(
        rebalancer.planBuyOrders({
          slice,
          finalIntents: [intent],
          ledgerAfterSells: emptyLedgerSnap,
        }),
      ).toHaveLength(1);
    });
  });
});
