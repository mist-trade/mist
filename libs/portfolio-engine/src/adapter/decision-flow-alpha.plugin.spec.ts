import type { StrategyBar } from '@app/market-data';
import {
  contextSeriesKey,
  InMemoryFactorPluginRegistry,
  type DecisionFlowNode,
  type FactorPlugin,
} from '@app/strategy';
import { TickBlackboard } from '../blackboard/tick-blackboard';
import type { PanelSlice } from '../contracts/types';
import {
  DecisionFlowAlphaPlugin,
  type DecisionFlowCapturedSignal,
} from './decision-flow-alpha.plugin';
import { DefaultTimeSeriesPluginAdapter } from './time-series-plugin.adapter';

function makeBar(
  code: string,
  iso: string,
  close: number,
  period = 1440,
): StrategyBar {
  return {
    securityId: 1,
    securityCode: code,
    source: 'tdx',
    period,
    timestamp: new Date(iso),
    type: 'complete',
    open: close,
    high: close + 0.2,
    low: close - 0.2,
    close,
    volume: '1000',
    amount: String(close * 1000),
  };
}

describe('DecisionFlowAlphaPlugin', () => {
  it('evaluates DecisionFlowNode over frozen blackboard, captures signalTime verbatim, and attaches EntryAnchorEnvelope', async () => {
    const code = '000001';
    const strategyId = 'def_1_v1';
    const registry = new InMemoryFactorPluginRegistry();

    const triggerPlugin: FactorPlugin = {
      id: 'test.signal',
      name: 'Test Signal',
      category: 'TECHNICAL',
      version: '1.0.0',
      description: 'Test signal plugin',
      evaluate: async (ctx) => {
        // DecisionFlowEvaluator 会在 context.attributes 中写入轨迹状态；外层必须克隆为可写副本
        ctx.attributes.set('mutated.by.plugin', true);
        return {
          action: 'BUY',
          reason: '突破前高',
          badgeText: '1买',
          evidence: {
            pivotTime: '2026-01-05T00:00:00.000Z',
            pivotPrice: 9.8,
            defensePrice: 9.5,
            signalType: 'TEST_BUY',
          },
        };
      },
    };
    registry.register(triggerPlugin);

    const flow: DecisionFlowNode = {
      id: 'root',
      name: 'test guard',
      type: 'GUARD',
      pluginId: 'test.signal',
      requiredAction: 'BUY',
      onPass: {
        id: 'term',
        type: 'TERMINAL',
        action: 'INHERIT',
        signalTag: 'TEST_BUY',
      },
      onFail: {
        id: 'abort',
        type: 'TERMINAL',
        action: 'ABORT',
      },
    };

    const captured: DecisionFlowCapturedSignal[] = [];
    const skips: string[] = [];
    const plugin = new DecisionFlowAlphaPlugin({
      strategyId,
      flow,
      registry,
      evaluationPeriod: 1440,
      requiredBarCount: 2,
      wrapExternalEntryAnchors: (p) => p,
      onSignal: (sig) => captured.push(sig),
      onSkip: (reason) => skips.push(reason),
    });

    const adapter = new DefaultTimeSeriesPluginAdapter();
    const b1 = makeBar('000001', '2026-01-05T00:00:00.000+08:00', 10.0, 1440);
    const b2 = makeBar('000001', '2026-01-06T00:00:00.000+08:00', 10.5, 1440);

    // 1. 历史窗口不足 2 根应返回 NEUTRAL 并记录 insufficient_history
    const bbShort = new TickBlackboard();
    bbShort.set({ id: contextSeriesKey('000001', 1440) }, [b1], code);
    const sliceShort: PanelSlice = {
      effectiveTime: new Date('2026-01-05T07:00:00.000Z'),
      tickKind: 'MARKET_CLOSE_1500',
      barsBySecurity: new Map([[code, b1]]),
      tradableMask: new Map([[code, true]]),
      blackboard: bbShort.freeze(),
    };
    const ctxShort = adapter.adaptSliceToFactorContext(sliceShort, code);
    const opShort = await plugin.evaluate(ctxShort);
    expect(opShort.action).toBe('NEUTRAL');
    expect(skips).toEqual(['insufficient_history']);

    // 2. 预热静默求值不发射公开信号
    const bbFull = new TickBlackboard();
    bbFull.set({ id: contextSeriesKey('000001', 1440) }, [b1, b2], code);
    const sliceFull: PanelSlice = {
      effectiveTime: new Date('2026-01-06T07:00:00.000Z'),
      tickKind: 'MARKET_CLOSE_1500',
      barsBySecurity: new Map([[code, b2]]),
      tradableMask: new Map([[code, true]]),
      blackboard: bbFull.freeze(),
    };
    const ctxFull = adapter.adaptSliceToFactorContext(sliceFull, code);
    await plugin.evaluateSilent(ctxFull);
    expect(captured).toHaveLength(0);

    // 3. 公开相求值发射信号且不触发 BlackboardFrozenError；signalTime 逐字等于 bar.timestamp
    const opFull = await plugin.evaluate(ctxFull);
    expect(opFull.action).toBe('BUY');
    expect(opFull.evidence?.originPluginId).toBe('test.signal');
    expect(opFull.evidence?.entryAnchors).toMatchObject({
      signalAnchorPriceLi: 10500n,
      initialDefensePriceLi: 9500n,
      originPluginId: 'test.signal',
    });
    expect(captured).toHaveLength(1);
    expect(captured[0].signalTime.getTime()).toBe(b2.timestamp.getTime());
    expect(captured[0].effectiveTime.getTime()).toBe(
      sliceFull.effectiveTime.getTime(),
    );
    expect(captured[0].pivotPrice).toBe(9.8);
    expect(captured[0].badgeText).toBe('1买');
  });
});
