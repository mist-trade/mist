import type { DecisionFlowNode } from '../decision-flow/decision-flow.types';
import { InMemoryFactorPluginRegistry } from '../factor/factor-plugin-registry';
import { collectVirtualExitBindings } from './collect-bindings';

describe('collectVirtualExitBindings', () => {
  it('blocks bear-branch maxHoldingBars time_expired from leaking onto shared bull/bear channel', () => {
    const registry = new InMemoryFactorPluginRegistry();
    registry.register({
      id: 'test.context.regime',
      name: 'regime',
      category: 'REGIME',
      role: 'context',
      version: '1.0.0',
      description: 'regime gate',
      evaluate: async () => ({ action: 'NEUTRAL', reason: 'noop' }),
    });
    registry.register({
      id: 'test.bull.bsp',
      name: 'bull',
      category: 'CHAN',
      version: '1.0.0',
      description: 'bull bsp',
      virtualExitRules: () => [
        { kind: 'structural_breakdown', id: 'rule.bull.struct' },
      ],
      evaluate: async () => ({ action: 'NEUTRAL', reason: 'noop' }),
    });
    registry.register({
      id: 'test.bear.bsp',
      name: 'bear',
      category: 'CHAN',
      version: '1.0.0',
      description: 'bear bsp',
      virtualExitRules: () => [
        { kind: 'bear_gap_down', gapThreshold: 0.001, id: 'rule.bear.gap' },
        { kind: 'bear_break_ma5', id: 'rule.bear.ma5' },
        { kind: 'time_expired', maxHoldingBars: 16, id: 'rule.bear.timeout' },
      ],
      evaluate: async () => ({ action: 'NEUTRAL', reason: 'noop' }),
    });

    const flow: DecisionFlowNode = {
      id: 'regime_bull_gate',
      type: 'GUARD',
      name: 'bull gate',
      pluginId: 'test.context.regime',
      requiredAction: 'BUY',
      onPass: {
        id: 'bull_node',
        type: 'GUARD',
        name: 'bull bsp',
        pluginId: 'test.bull.bsp',
        requiredAction: 'BOTH',
        onPass: {
          id: 't_bull',
          type: 'TERMINAL',
          action: 'INHERIT',
          reason: 'bull',
        },
      },
      onFail: {
        id: 'regime_bear_gate',
        type: 'GUARD',
        name: 'bear gate',
        pluginId: 'test.context.regime',
        requiredAction: 'SELL',
        onPass: {
          id: 'bear_node',
          type: 'GUARD',
          name: 'bear bsp',
          pluginId: 'test.bear.bsp',
          requiredAction: 'BOTH',
          onPass: {
            id: 't_bear',
            type: 'TERMINAL',
            action: 'INHERIT',
            reason: 'bear',
          },
        },
      },
    };

    const bindings = collectVirtualExitBindings(flow, registry);
    expect(bindings.map((b) => b.rule.kind)).toEqual([
      'structural_breakdown',
      'bear_gap_down',
      'bear_break_ma5',
    ]);
  });

  it('preserves explicit bull-branch time_expired bindings when declared in non-bear branch', () => {
    const registry = new InMemoryFactorPluginRegistry();
    registry.register({
      id: 'test.swing.alpha',
      name: 'swing',
      category: 'TACTICAL',
      version: '1.0.0',
      description: 'swing alpha',
      virtualExitRules: () => [
        { kind: 'structural_breakdown', id: 'rule.struct' },
        { kind: 'time_expired', maxHoldingBars: 25, id: 'rule.timeout' },
      ],
      evaluate: async () => ({ action: 'NEUTRAL', reason: 'noop' }),
    });

    const flow: DecisionFlowNode = {
      id: 'swing_guard',
      type: 'GUARD',
      name: 'swing',
      pluginId: 'test.swing.alpha',
      requiredAction: 'BUY',
      onPass: { id: 't_ok', type: 'TERMINAL', action: 'BUY', reason: 'ok' },
    };

    const bindings = collectVirtualExitBindings(flow, registry);
    expect(bindings.map((b) => b.rule.kind)).toEqual([
      'structural_breakdown',
      'time_expired',
    ]);
  });
});
