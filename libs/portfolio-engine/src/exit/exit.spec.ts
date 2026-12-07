import {
  InMemoryExitStateStore,
  InMemoryRiskLockoutRegistry,
  InvalidExitStateError,
  TickBlackboard,
  applyPositionExits,
  createEntryAnchorEnvelope,
  createStrategySecurityKey,
  evaluatePositionExits,
  scaleMultiLotStateProRata,
  type MultiLotPositionExitState,
  type PanelSlice,
  type PositionExitPlugin,
  type PositionExitState,
  type StrategyPositionView,
} from '@app/portfolio-engine';

describe('Exit Layer ([4] InMemoryExitStateStore & evaluatePositionExits)', () => {
  const effectiveTime = new Date('2026-06-01T06:50:00.000Z');
  const key = createStrategySecurityKey('sector-ignition', '512480.SH');
  const anchors = createEntryAnchorEnvelope({
    signalAnchorPriceLi: 1000n,
    initialDefensePriceLi: 950n,
    originPluginId: 'plugin.tactical.cyc-breakthrough',
    custom: { schema: 'cyc_v2', targets: [1100, 1200] },
  });

  function makeSlice(): PanelSlice {
    return {
      effectiveTime,
      tickKind: 'BAR_CLOSE_5M',
      barsBySecurity: new Map(),
      tradableMask: new Map([['512480.SH', true]]),
      blackboard: new TickBlackboard().freeze(),
    };
  }

  function makePosition(logicalShares = 1000): StrategyPositionView {
    return {
      strategyId: 'sector-ignition',
      securityCode: '512480.SH',
      lifecycleState: 'OPENED',
      logicalShares,
      entryAnchors: anchors,
      openedAt: new Date('2026-05-25T06:50:00.000Z'),
    };
  }

  describe('InMemoryExitStateStore & scaleLotsProRata', () => {
    it('deep-freezes MERGED and MULTI_LOT states and supports atomic checkpoint/restore', () => {
      const store = new InMemoryExitStateStore();
      const merged: PositionExitState = {
        mode: 'MERGED',
        highestCloseSinceEntryLi: 1120n,
        currentStage: 'STAGE_1',
        unifiedStopPriceLi: 990n,
        meta: { trailBars: 3, tags: ['a'] },
      };

      store.set(key, merged);
      const fetched = store.get(key)!;
      expect(Object.isFrozen(fetched)).toBe(true);
      if (fetched.mode === 'MERGED') {
        expect(Object.isFrozen(fetched.meta)).toBe(true);
      }

      const cp = store.createCheckpoint();
      expect(store.delete(key)).toBe(true);
      expect(store.get(key)).toBeUndefined();

      store.restoreCheckpoint(cp);
      expect(store.get(key)).toEqual(merged);

      // Fail-closed on non-JSON meta (e.g. Date instance inside meta)
      expect(() =>
        store.set(key, {
          mode: 'MERGED',
          meta: { bad: new Date() as unknown as string },
        }),
      ).toThrow(InvalidExitStateError);
    });

    it('scales MULTI_LOT remainingShares pro-rata purely with exact share conservation and deterministic remainder', () => {
      const initial: MultiLotPositionExitState = {
        mode: 'MULTI_LOT',
        lots: [
          {
            lotId: 'lot-1',
            openedAtIso: '2026-05-20T06:50:00.000Z',
            remainingShares: 101,
            entryAnchors: anchors,
            trailingStopPriceLi: 950n,
          },
          {
            lotId: 'lot-2',
            openedAtIso: '2026-05-21T06:50:00.000Z',
            remainingShares: 101,
            entryAnchors: anchors,
            trailingStopPriceLi: 980n,
          },
          {
            lotId: 'lot-3',
            openedAtIso: '2026-05-22T06:50:00.000Z',
            remainingShares: 98,
            entryAnchors: anchors,
            trailingStopPriceLi: 1010n,
          },
        ],
      };

      // Total = 300 shares, scale to 50% (target = 150)
      // Exact quotas: [50.5, 50.5, 49] -> floors [50, 50, 49] = 149, residual 1 goes deterministically to lot-1 (earlier openedAtIso)
      const scaled50 = scaleMultiLotStateProRata(initial, 0.5);
      expect(scaled50).not.toBe(initial);
      expect(scaled50.lots.map((l) => l.remainingShares)).toEqual([51, 50, 49]);
      expect(scaled50.lots.reduce((sum, l) => sum + l.remainingShares, 0)).toBe(
        150,
      );
      // Original input state must remain untouched
      expect(initial.lots.map((l) => l.remainingShares)).toEqual([
        101, 101, 98,
      ]);

      const store = new InMemoryExitStateStore();
      store.set(key, initial);
      store.scaleLotsProRata(key, 200 / 300);
      const afterTwoThirds = store.get(key) as MultiLotPositionExitState;
      expect(
        afterTwoThirds.lots.reduce((sum, l) => sum + l.remainingShares, 0),
      ).toBe(200);

      // Scaling to 0 clears active lots
      store.scaleLotsProRata(key, 0);
      const afterZero = store.get(key) as MultiLotPositionExitState;
      expect(afterZero.lots).toEqual([]);

      // Invalid ratios fail closed
      expect(() => store.scaleLotsProRata(key, -0.1)).toThrow(
        InvalidExitStateError,
      );
      expect(() => store.scaleLotsProRata(key, 1.1)).toThrow(
        InvalidExitStateError,
      );
    });
  });

  describe('evaluatePositionExits & applyPositionExits orchestration', () => {
    it('enforces pure-function freeze guard (throws if plugin mutates prevState or position in place)', () => {
      const mutatingPlugin: PositionExitPlugin = {
        id: 'plugin.exit.legacy-mutator',
        evaluateExit: ({ prevState }) => {
          if (prevState?.mode === 'MERGED') {
            (prevState as { currentStage?: string }).currentStage = 'MUTATED';
          }
          return {};
        },
      };

      expect(() =>
        evaluatePositionExits({
          slice: makeSlice(),
          position: makePosition(),
          plugins: [mutatingPlugin],
          prevState: { mode: 'MERGED', currentStage: 'INITIAL' },
        }),
      ).toThrow(TypeError);

      // Reject leaked cost/cash fields on position view
      expect(() =>
        evaluatePositionExits({
          slice: makeSlice(),
          position: {
            ...makePosition(),
            actualAvgCostLi: 999n,
          } as unknown as StrategyPositionView,
          plugins: [],
        }),
      ).toThrow(InvalidExitStateError);
    });

    it('chains immutable nextState, merges overrideIntent vetoes (targetWeight: 0 > min scale), and applies lockoutRules', () => {
      const store = new InMemoryExitStateStore();
      const lockoutRegistry = new InMemoryRiskLockoutRegistry();
      store.set(key, {
        mode: 'MERGED',
        highestCloseSinceEntryLi: 1100n,
        currentStage: 'STAGE_1',
      });

      const partialProfitPlugin: PositionExitPlugin = {
        id: 'plugin.exit.partial-profit',
        evaluateExit: ({ prevState, position, slice }) => ({
          nextState: {
            mode: 'MERGED',
            highestCloseSinceEntryLi:
              prevState?.mode === 'MERGED'
                ? prevState.highestCloseSinceEntryLi
                : 1100n,
            currentStage: 'STAGE_2_HALF_SOLD',
          },
          overrideIntent: {
            strategyId: position.strategyId,
            securityCode: position.securityCode,
            effectiveTime: slice.effectiveTime,
            source: 'RISK_EXIT',
            mode: 'EVENT',
            scaleCurrentPosition: 0.5,
            priorityScore: 200,
            reason: 'target_1_hit',
          },
        }),
      };

      const tighterScalePlugin: PositionExitPlugin = {
        id: 'plugin.exit.tighter-trim',
        evaluateExit: ({ position, slice }) => ({
          overrideIntent: {
            strategyId: position.strategyId,
            securityCode: position.securityCode,
            effectiveTime: slice.effectiveTime,
            source: 'RISK_EXIT',
            mode: 'EVENT',
            scaleCurrentPosition: 0.25,
            priorityScore: 300,
            reason: 'volatility_trim',
          },
          lockoutRule: { kind: 'SAME_DAY_ONLY', reason: 'trimmed_today' },
        }),
      };

      // Step 1: two relative scale plugins -> stricter scale (0.25) wins
      const partialRes = applyPositionExits({
        slice: makeSlice(),
        position: makePosition(),
        plugins: [partialProfitPlugin, tighterScalePlugin],
        exitStateStore: store,
        lockoutRegistry,
      });

      expect(partialRes.overrideIntent?.scaleCurrentPosition).toBe(0.25);
      expect(partialRes.overrideIntent?.targetWeight).toBeUndefined();
      expect(partialRes.overrideIntent?.reason).toBe(
        'target_1_hit; volatility_trim',
      );
      expect((store.get(key) as { currentStage?: string }).currentStage).toBe(
        'STAGE_2_HALF_SOLD',
      );
      expect(lockoutRegistry.isBuyBlocked(key, effectiveTime)).toBe(true);

      // Step 2: full liquidation veto (targetWeight: 0 + urgentRiskCut) dominates partial scale
      const hardStopPlugin: PositionExitPlugin = {
        id: 'plugin.exit.hard-stop',
        evaluateExit: ({ position, slice }) => ({
          overrideIntent: {
            strategyId: position.strategyId,
            securityCode: position.securityCode,
            effectiveTime: slice.effectiveTime,
            source: 'RISK_EXIT',
            mode: 'EVENT',
            targetWeight: 0,
            urgentRiskCut: true,
            priorityScore: 1_000_000,
            reason: 'atr_defense_breach',
          },
          lockoutRule: {
            kind: 'COOLDOWN_TRADING_DAYS',
            tradingDays: 3,
            reason: 'hard_stop_cooldown',
          },
        }),
      };

      const fullExitRes = applyPositionExits({
        slice: makeSlice(),
        position: makePosition(),
        plugins: [partialProfitPlugin, hardStopPlugin],
        exitStateStore: store,
        lockoutRegistry,
      });

      expect(fullExitRes.overrideIntent?.targetWeight).toBe(0);
      expect(fullExitRes.overrideIntent?.scaleCurrentPosition).toBeUndefined();
      expect(fullExitRes.overrideIntent?.urgentRiskCut).toBe(true);
      expect(fullExitRes.lockoutRule).toEqual({
        kind: 'COOLDOWN_TRADING_DAYS',
        tradingDays: 3,
        reason: 'hard_stop_cooldown',
      });
      expect(lockoutRegistry.getActiveLocks(key)).toHaveLength(2);
    });
  });
});
