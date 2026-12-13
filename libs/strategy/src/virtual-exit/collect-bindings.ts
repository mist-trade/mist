import type { DecisionFlowNode } from '../decision-flow/decision-flow.types';
import type { FactorPluginRegistry } from '../factor/factor-plugin-registry';
import type { VirtualExitRuleBinding } from './virtual-exit.port';

/**
 * 从决策流树收集各插件声明的虚拟出场规则（只做遍历，不求值）。
 * 同一通道内多个插件声明规则时按遍历顺序合并；
 * 若处于熊市分支（`requiredAction === 'SELL'` 或牛市 context 门禁 `onFail` 熊市子分支），
 * 严禁将熊市短线 `time_expired`（如 `maxHoldingBars: 16`）泄漏绑定到全局通道，以免误杀牛市持仓。
 */
export function collectVirtualExitBindings(
  flow: DecisionFlowNode,
  registry: FactorPluginRegistry,
): readonly VirtualExitRuleBinding[] {
  const bindings: VirtualExitRuleBinding[] = [];
  const seenBindingKeys = new Set<string>();
  const visitedNodes = new Set<string>();
  const nodeIds = new WeakMap<object, number>();
  let nextNodeSeq = 1;

  const nodeKey = (node: object, inBearSubtree: boolean): string => {
    let seq = nodeIds.get(node);
    if (seq === undefined) {
      seq = nextNodeSeq++;
      nodeIds.set(node, seq);
    }
    return `${seq}:${inBearSubtree ? 1 : 0}`;
  };

  const collect = (
    pluginId: string,
    params: Record<string, unknown> | undefined,
    inBearSubtree: boolean,
  ): void => {
    const plugin = registry.get(pluginId);
    const rules = plugin?.virtualExitRules?.(params);
    if (!rules || rules.length === 0) return;
    for (const rule of rules) {
      // 熊市子树绝不向共享通道绑定机械时间上限 time_expired，杜绝误平牛市主升持仓
      if (
        inBearSubtree &&
        rule.kind === 'time_expired' &&
        (rule as { readonly regimeFilter?: unknown }).regimeFilter !== 'ALL'
      ) {
        continue;
      }
      const key = `${pluginId}\u0000${JSON.stringify(rule)}`;
      if (seenBindingKeys.has(key)) continue;
      seenBindingKeys.add(key);
      bindings.push({ ownerPluginId: pluginId, rule });
    }
  };

  const visit = (
    node: DecisionFlowNode | undefined,
    inBearSubtree: boolean,
  ): void => {
    if (!node) return;
    const visitKey = nodeKey(node, inBearSubtree);
    if (visitedNodes.has(visitKey)) return;
    visitedNodes.add(visitKey);
    switch (node.type) {
      case 'GUARD': {
        const plugin = registry.get(node.pluginId);
        const isContextGate = plugin?.role === 'context';
        const passInBear = inBearSubtree || node.requiredAction === 'SELL';
        const failInBear =
          inBearSubtree || (isContextGate && node.requiredAction === 'BUY');
        collect(node.pluginId, node.params, passInBear);
        visit(node.onPass, passInBear);
        visit(node.onFail, failInBear);
        break;
      }
      case 'EXTRACTOR':
        collect(node.pluginId, node.params, inBearSubtree);
        visit(node.next, inBearSubtree);
        break;
      case 'BRANCH':
        if (node.condition.pluginId)
          collect(node.condition.pluginId, undefined, inBearSubtree);
        visit(node.branches.true, inBearSubtree);
        visit(node.branches.false, inBearSubtree);
        break;
      case 'TERMINAL':
        break;
    }
  };

  visit(flow, false);
  return bindings;
}
