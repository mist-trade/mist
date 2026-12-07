import type { StrategyBar } from '@app/market-data';
import { contextSeriesKey, type FactorOpinion } from '@app/strategy';
import {
  BlackboardFrozenError,
  DefaultTimeSeriesPluginAdapter,
  InvalidPluginAdapterInputError,
  TickBlackboard,
  createContextKey,
  createEntryAnchorEnvelope,
  validateCrossSectionalIntents,
  type CrossSectionalPlugin,
  type PanelSlice,
} from '@app/portfolio-engine';

function makeBar(
  securityCode: string,
  period = 1440,
  close = 4.25,
): StrategyBar {
  return {
    securityCode,
    source: 'qmt',
    period,
    timestamp: new Date('2026-06-01T00:00:00.000Z'),
    open: 4.1,
    high: 4.3,
    low: 4.05,
    close,
    volume: '1000000',
    amount: '4200000',
    type: 'complete',
  };
}

describe('Adapter Layer ([1] TimeSeriesPluginAdapter & CrossSectionalPlugin)', () => {
  const effectiveTime = new Date('2026-06-01T06:50:00.000Z');
  const REGIME_KEY = createContextKey<string>('regime.self');
  const CYC13_KEY = createContextKey<number>('indicator.cyc13');

  describe('DefaultTimeSeriesPluginAdapter.adaptSliceToFactorContext', () => {
    it('isolates single-security scope, proxies global & scoped blackboard entries read-only, and never exposes position/cash', () => {
      const bb = new TickBlackboard();
      bb.set(REGIME_KEY, 'BULL');
      bb.set(CYC13_KEY, 4.18, '510300.SH');
      bb.set(CYC13_KEY, 6.95, '510500.SH');
      const frozenBb = bb.freeze();

      const slice: PanelSlice = {
        effectiveTime,
        tickKind: 'EOD_SENTINEL_1450',
        barsBySecurity: new Map([
          ['510300.SH', makeBar('510300.SH', 1440, 4.25)],
          ['510500.SH', makeBar('510500.SH', 1440, 7.02)],
        ]),
        tradableMask: new Map([
          ['510300.SH', true],
          ['510500.SH', true],
        ]),
        blackboard: frozenBb,
      };

      const adapter = new DefaultTimeSeriesPluginAdapter();
      expect(adapter.adaptSliceToFactorContext.length).toBe(2);

      const ctx = adapter.adaptSliceToFactorContext(slice, '510300.SH');
      expect(ctx.securityCode).toBe('510300.SH');
      expect(ctx.timestamp).toEqual(effectiveTime);
      expect(ctx.period).toBe(1440);
      expect(ctx.attributes).toBeInstanceOf(Map);

      expect(ctx.attributes.get('regime.self')).toBe('BULL');
      expect(ctx.attributes.get('indicator.cyc13')).toBe(4.18);
      expect(ctx.attributes.has('indicator.cyc13')).toBe(true);

      // Single-bar fallback window injected under series.<securityCode>.<period>
      const seriesKey = contextSeriesKey('510300.SH', 1440);
      expect(ctx.attributes.has(seriesKey)).toBe(true);
      const projectedSeries = ctx.attributes.get(seriesKey) as readonly {
        rawBar: StrategyBar;
      }[];
      expect(projectedSeries).toHaveLength(1);
      expect(projectedSeries[0].rawBar.close).toBe(4.25);

      // Sibling security series & position/cash fields must NOT bleed into 510300.SH context
      expect(ctx.attributes.has(contextSeriesKey('510500.SH', 1440))).toBe(
        false,
      );
      expect(Object.keys(ctx)).toEqual([
        'securityCode',
        'timestamp',
        'period',
        'attributes',
      ]);

      // Iteration helpers reflect merged keys deterministically
      expect([...ctx.attributes.keys()]).toEqual([
        'indicator.cyc13',
        'regime.self',
        seriesKey,
      ]);
      expect(ctx.attributes.size).toBe(3);

      const collected: [string, unknown][] = [];
      ctx.attributes.forEach((v, k) => collected.push([k, v]));
      expect(collected.map(([k]) => k)).toEqual([
        'indicator.cyc13',
        'regime.self',
        seriesKey,
      ]);
      expect([...ctx.attributes.entries()].map(([k]) => k)).toEqual([
        'indicator.cyc13',
        'regime.self',
        seriesKey,
      ]);
      expect([...ctx.attributes.values()]).toHaveLength(3);

      // Read-only proxy fails closed on all Map mutating operations
      expect(() => ctx.attributes.set('regime.self', 'BEAR')).toThrow(
        BlackboardFrozenError,
      );
      expect(() => ctx.attributes.delete('regime.self')).toThrow(
        BlackboardFrozenError,
      );
      expect(() => ctx.attributes.clear()).toThrow(BlackboardFrozenError);
    });

    it('prefers pre-populated series in blackboard over fallback and infers period from tickKind when bar is missing', () => {
      const customSeries = Object.freeze([
        { rawBar: makeBar('510300.SH', 5, 4.1) },
        { rawBar: makeBar('510300.SH', 5, 4.2) },
      ]);
      const seriesKey = contextSeriesKey('510300.SH', 5);
      const bb = new TickBlackboard()
        .set(createContextKey(seriesKey), customSeries, '510300.SH')
        .freeze();

      const slice: PanelSlice = {
        effectiveTime,
        tickKind: 'BAR_CLOSE_5M',
        barsBySecurity: new Map(),
        tradableMask: new Map([['510300.SH', true]]),
        blackboard: bb,
      };

      const adapter = new DefaultTimeSeriesPluginAdapter();
      const ctx = adapter.adaptSliceToFactorContext(slice, '510300.SH');
      expect(ctx.period).toBe(5);
      expect(ctx.attributes.get(seriesKey)).toBe(customSeries);
      expect(ctx.attributes.get('')).toBeUndefined();
      expect(ctx.attributes.has('')).toBe(false);
    });
  });

  describe('DefaultTimeSeriesPluginAdapter.mapOpinionToTargetIntent', () => {
    const adapter = new DefaultTimeSeriesPluginAdapter({
      defaultEffectiveTime: effectiveTime,
      defaultPriorityScore: 50,
    });

    const anchors = createEntryAnchorEnvelope({
      signalAnchorPriceLi: 4250n,
      initialDefensePriceLi: 4050n,
      entryLowLi: 4180n,
      atr0Li: 65n,
      originPluginId: 'plugin.tactical.cyc-breakthrough',
      custom: { schema: 'cyc_v2' },
    });

    it('maps BUY, SELL, NEUTRAL, and RISK_CUT deterministically while preserving EntryAnchorEnvelope', () => {
      const buyOpinion: FactorOpinion = {
        action: 'BUY',
        reason: 'cyc13 breakthrough',
        evidence: {
          entryAnchors: anchors,
          priorityScore: 88,
          stage: 'IGNITION',
        },
      };
      const buyIntent = adapter.mapOpinionToTargetIntent(
        'sector-ignition',
        '510300.SH',
        buyOpinion,
        'ENTRY',
      );
      expect(buyIntent).toEqual({
        strategyId: 'sector-ignition',
        securityCode: '510300.SH',
        effectiveTime,
        source: 'ALPHA',
        mode: 'EVENT',
        targetWeight: 1.0,
        priorityScore: 88,
        stage: 'IGNITION',
        reason: 'cyc13 breakthrough',
        originPluginId: 'plugin.tactical.cyc-breakthrough',
        entryAnchors: anchors,
      });

      const sellOpinion: FactorOpinion = {
        action: 'SELL',
        reason: 'take_profit',
      };
      const sellIntent = adapter.mapOpinionToTargetIntent(
        'sector-ignition',
        '510300.SH',
        sellOpinion,
        'EXIT',
      );
      expect(sellIntent.mode).toBe('EVENT');
      expect(sellIntent.targetWeight).toBe(0.0);
      expect(sellIntent.source).toBe('ALPHA');
      expect(sellIntent.urgentRiskCut).toBeUndefined();

      const neutralOpinion: FactorOpinion = {
        action: 'NEUTRAL',
        reason: 'wait',
      };
      const neutralIntent = adapter.mapOpinionToTargetIntent(
        'sector-ignition',
        '510300.SH',
        neutralOpinion,
      );
      expect(neutralIntent.mode).toBe('EVENT');
      expect(neutralIntent.targetWeight).toBeUndefined();

      const riskCutOpinion: FactorOpinion = {
        action: 'SELL',
        reason: 'hard_stop_5m',
      };
      const riskCutIntent = adapter.mapOpinionToTargetIntent(
        'sector-ignition',
        '510300.SH',
        riskCutOpinion,
        'RISK_CUT',
      );
      expect(riskCutIntent.mode).toBe('EVENT');
      expect(riskCutIntent.source).toBe('RISK_EXIT');
      expect(riskCutIntent.targetWeight).toBe(0.0);
      expect(riskCutIntent.urgentRiskCut).toBe(true);
      expect(riskCutIntent.priorityScore).toBe(1_000_000);
    });

    it('rejects contradictory signalIntent and invalid inputs (fail-closed)', () => {
      expect(() =>
        adapter.mapOpinionToTargetIntent(
          'broad-cta',
          '510300.SH',
          { action: 'BUY', reason: 'buy' },
          'EXIT',
        ),
      ).toThrow(InvalidPluginAdapterInputError);

      expect(() =>
        adapter.mapOpinionToTargetIntent(
          'broad-cta',
          '510300.SH',
          { action: 'SELL', reason: 'sell' },
          'ENTRY',
        ),
      ).toThrow(InvalidPluginAdapterInputError);
    });
  });

  describe('CrossSectionalPlugin contract & intent validation', () => {
    it('evaluates full PanelSlice cleanly and validates emitted TargetIntents', async () => {
      const bb = new TickBlackboard().freeze();
      const slice: PanelSlice = {
        effectiveTime,
        tickKind: 'EOD_SENTINEL_1450',
        barsBySecurity: new Map([
          ['510300.SH', makeBar('510300.SH')],
          ['510500.SH', makeBar('510500.SH')],
        ]),
        tradableMask: new Map([
          ['510300.SH', true],
          ['510500.SH', true],
        ]),
        blackboard: bb,
      };

      const plugin: CrossSectionalPlugin = {
        id: 'plugin.cs.momentum',
        evaluate: ({ strategyId, slice: s }) => [
          {
            strategyId,
            securityCode: '510300.SH',
            effectiveTime: s.effectiveTime,
            source: 'ALPHA',
            mode: 'WEIGHT',
            priorityScore: 95,
          },
          {
            strategyId,
            securityCode: '510500.SH',
            effectiveTime: s.effectiveTime,
            source: 'ALPHA',
            mode: 'WEIGHT',
            priorityScore: 60,
          },
        ],
      };

      const rawIntents = await plugin.evaluate({
        strategyId: 'sector-rotation',
        slice,
      });
      const validated = validateCrossSectionalIntents(
        'sector-rotation',
        slice,
        rawIntents,
      );
      expect(validated).toHaveLength(2);
      expect(Object.isFrozen(validated)).toBe(true);
      expect(Object.isFrozen(validated[0])).toBe(true);

      expect(() =>
        validateCrossSectionalIntents('other-strategy', slice, rawIntents),
      ).toThrow(InvalidPluginAdapterInputError);
    });
  });
});
