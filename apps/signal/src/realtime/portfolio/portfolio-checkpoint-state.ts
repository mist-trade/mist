import { DEFAULT_PORTFOLIO_ID } from '@app/contracts';
import {
  serializeEngineStateCheckpoint,
  type ContextBlackboardEvaluator,
  type EngineStateCheckpointV1,
  type JsonValue,
  type NettingMode,
  type RegisteredStrategyConfig,
  type SecurityCode,
  type StrategyId,
} from '@app/portfolio-engine';
import type { SignalRegistrySnapshot } from '../../signal-registry.types';
import type { PortfolioCheckpointWriteInput } from '../live-strategy-persistence.service';

export interface ExitPrewarmBinding {
  readonly strategyId: StrategyId;
  readonly universeCodeSet: ReadonlySet<SecurityCode>;
  readonly plugin: {
    onPrewarmBar?(
      strategyId: StrategyId,
      securityCode: SecurityCode,
      bar: unknown,
      period: number,
    ): void;
  };
}

export interface StatefulPluginInstance {
  readonly id?: string;
  readonly stateKey?: string;
  exportState?(): JsonValue;
  restoreState?(state: JsonValue): void;
}

export interface StatefulPluginBinding {
  readonly key: string;
  readonly instance: StatefulPluginInstance;
}

export function computeRegistryManifestSignature(
  snapshot: SignalRegistrySnapshot,
): string {
  const active = [...snapshot.definitions.values()].sort(
    (a, b) => a.definitionId - b.definitionId,
  );
  return JSON.stringify(
    active.map((def) => ({
      definitionId: def.definitionId,
      versionId: def.versionId,
      periods: [...def.periods].sort((a, b) => a - b),
      securityIds: [...def.securityIds].sort((a, b) => a - b),
      targetUniverse: [...def.targetUniverse].sort(),
      assemblyId: def.executionPlan.portfolioAssembly?.assemblyId ?? null,
      nettingMode:
        (def.executionPlan.portfolioAssembly?.options?.nettingMode as
          | string
          | undefined) ?? null,
    })),
  );
}

export function resolveNettingMode(raw: unknown): NettingMode | undefined {
  if (raw === 'INTERNAL_NETTING' || raw === 'DISABLED') {
    return raw;
  }
  return undefined;
}

export function collectStatefulPluginBindings(
  strategies: readonly RegisteredStrategyConfig[],
  exitPrewarmBindings: readonly ExitPrewarmBinding[],
  contextEvaluators: readonly ContextBlackboardEvaluator[],
): readonly StatefulPluginBinding[] {
  const seen = new Set<object>();
  const seenStateKeys = new Set<string>();
  const bindings: StatefulPluginBinding[] = [];

  const register = (keyPrefix: string, raw: unknown): void => {
    if (raw === null || typeof raw !== 'object') {
      return;
    }
    const candidate = raw as StatefulPluginInstance;
    if (
      typeof candidate.exportState !== 'function' &&
      typeof candidate.restoreState !== 'function'
    ) {
      return;
    }
    if (seen.has(candidate)) {
      return;
    }
    const explicitStateKey =
      typeof candidate.stateKey === 'string' && candidate.stateKey.trim()
        ? candidate.stateKey.trim()
        : null;
    if (explicitStateKey !== null && seenStateKeys.has(explicitStateKey)) {
      return;
    }
    seen.add(candidate);
    if (explicitStateKey !== null) {
      seenStateKeys.add(explicitStateKey);
    }
    const key =
      explicitStateKey !== null
        ? explicitStateKey
        : typeof candidate.id === 'string' && candidate.id.trim()
          ? candidate.id.trim()
          : keyPrefix;
    bindings.push(Object.freeze({ key, instance: candidate }));
  };

  for (const cfg of strategies) {
    if (cfg.crossSectionalPlugin) {
      register(`cs:${cfg.strategyId}`, cfg.crossSectionalPlugin);
    }
    (cfg.timeSeriesPlugins ?? []).forEach((entry, idx) =>
      register(`ts:${cfg.strategyId}:${idx}`, entry.plugin),
    );
    (cfg.exitPlugins ?? []).forEach((plugin, idx) =>
      register(`exit:${cfg.strategyId}:${idx}`, plugin),
    );
  }
  exitPrewarmBindings.forEach((binding, idx) =>
    register(`exit-prewarm:${binding.strategyId}:${idx}`, binding.plugin),
  );
  contextEvaluators.forEach((ev, idx) => register(`ctx:${ev.id ?? idx}`, ev));

  bindings.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  return Object.freeze(bindings);
}

export function exportPluginStates(
  bindings: readonly StatefulPluginBinding[],
): Record<string, JsonValue> {
  const states: Record<string, JsonValue> = {};
  for (const binding of bindings) {
    if (typeof binding.instance.exportState === 'function') {
      const value = binding.instance.exportState();
      if (value !== undefined) {
        states[binding.key] = value;
      }
    }
  }
  return states;
}

export function restorePluginStates(
  bindings: readonly StatefulPluginBinding[],
  pluginStates: Readonly<Record<string, JsonValue>> | undefined,
): void {
  if (!pluginStates) {
    return;
  }
  for (const binding of bindings) {
    if (
      Object.prototype.hasOwnProperty.call(pluginStates, binding.key) &&
      typeof binding.instance.restoreState === 'function'
    ) {
      binding.instance.restoreState(pluginStates[binding.key]);
    }
  }
}

export function buildCheckpointWriteInput(
  checkpoint: EngineStateCheckpointV1,
  tradingDayHint?: string | null,
): PortfolioCheckpointWriteInput {
  return Object.freeze({
    portfolioId: DEFAULT_PORTFOLIO_ID,
    schemaVersion: checkpoint.schemaVersion,
    manifestHash: checkpoint.manifestHash,
    lastCommittedEffectiveMs:
      checkpoint.runtime?.lastCommittedEffectiveMs ?? null,
    tradingDay:
      checkpoint.engine.currentTradingDay ??
      checkpoint.engine.lastSettledTradingDay ??
      tradingDayHint ??
      null,
    checkpointJson: serializeEngineStateCheckpoint(checkpoint),
  });
}
