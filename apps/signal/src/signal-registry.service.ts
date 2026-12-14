import { Injectable, Logger, OnApplicationBootstrap } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import {
  DataSource,
  Security,
  StrategyDefinition,
  StrategyRuleSchemaVersion,
  StrategyStatus,
} from '@app/shared-data';
import { normalizeSecurityCode } from '@app/utils';
import {
  compileStoredDefinitionVersion,
  StoredDefinitionCompileError,
} from '@app/strategy';
import type { StrategyRealtimeSource } from '@app/market-data';
import { In, Repository } from 'typeorm';
import type { SignalRegistryRefreshV1 } from '@app/contracts';
import { HealthStateService } from './health/health-state.service';
import type {
  RealtimeStrategyExecutionPlan,
  SignalRegistryDefinition,
  SignalRegistryExecutionPlan,
  SignalRegistrySnapshot,
} from './signal-registry.types';
import { SignalRuntimeMutex } from './signal-runtime-mutex.service';

const REGISTRY_REFRESH_FAILED = 'REGISTRY_REFRESH_FAILED';

@Injectable()
export class SignalRegistryService implements OnApplicationBootstrap {
  private readonly logger = new Logger(SignalRegistryService.name);
  private current: SignalRegistrySnapshot = Object.freeze({
    generation: 0,
    definitions: toImmutableMap<number, SignalRegistryDefinition>([]),
  });
  private cutoverTail: Promise<void> = Promise.resolve();
  private initialization: Promise<void> | null = null;
  private readonly listeners = new Set<
    (snapshot: SignalRegistrySnapshot) => void
  >();

  constructor(
    @InjectRepository(StrategyDefinition)
    private readonly definitions: Repository<StrategyDefinition>,
    @InjectRepository(Security)
    private readonly securities: Repository<Security>,
    private readonly healthState: HealthStateService,
    private readonly runtimeMutex: SignalRuntimeMutex,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    await this.initialize();
  }

  initialize(): Promise<void> {
    this.initialization ??= this.loadInitialRegistry();
    return this.initialization;
  }

  /**
   * Compile with source-kind judgment-point logging: rejected configs warn
   * with a bounded reason (operator-facing), successful legacy-kind compiles
   * log an info lifecycle line with definition/sourceKind. Other compile
   * failures keep the existing registry failure semantics.
   */
  private safeCompile(
    definition: StrategyDefinition,
    securityIdsByCode: ReadonlyMap<string, number>,
  ): SignalRegistryDefinition {
    try {
      const compiled = compileRegistryDefinition(definition, securityIdsByCode);
      if (compiled.executionPlan.sourceKind === 'chan_bsp') {
        this.logger.log(
          {
            code: 'strategy_plan_compiled',
            definitionId: compiled.definitionId,
            sourceKind: 'chan_bsp',
            level: definition.periods[0],
          },
          'legacy chan_bsp plan transparently compiled to decision flow',
        );
      }
      return compiled;
    } catch (error) {
      if (error instanceof StoredDefinitionCompileError) {
        this.logger.warn(
          {
            code: 'strategy_config_invalid',
            definitionId: definition.id,
            sourceKind: definition.kind,
            reason: error.code,
          },
          'strategy config rejected at compile boundary',
        );
      }
      throw error;
    }
  }

  private async loadInitialRegistry(): Promise<void> {
    const definitions = await this.definitions.find({
      where: { status: StrategyStatus.ENABLED },
      relations: { currentVersion: true },
      order: { id: 'ASC' },
    });
    const securityIds = await this.resolveSecurityIds(
      definitions.flatMap((definition) => definition.targetUniverse),
    );
    const compiled = definitions.map((definition) =>
      this.safeCompile(definition, securityIds),
    );
    const externalSecurityIds = await this.resolveExternalSecurityIds(
      collectExternalCodes(compiled),
    );
    this.publish(
      new Map(
        compiled.map((item) => [
          item.definitionId,
          attachExternalSecurityIds(item, externalSecurityIds),
        ]),
      ),
    );
  }

  capture(): SignalRegistrySnapshot {
    return this.current;
  }

  subscribe(listener: (snapshot: SignalRegistrySnapshot) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  executionPlansFor(
    securityId: number,
    source: StrategyRealtimeSource,
  ): readonly RealtimeStrategyExecutionPlan[] {
    const snapshot = this.current;
    const plans = [...snapshot.definitions.values()]
      .filter(
        (definition) =>
          definition.securityIds.has(securityId) &&
          definition.sources.includes(source as DataSource),
      )
      .flatMap((definition) =>
        definition.periods
          .filter(
            (period) =>
              period === 1 ||
              period === 5 ||
              period === 15 ||
              period === 30 ||
              period === 60 ||
              period === 1440,
          )
          .map((period) => {
            const periodPlan =
              definition.plansByPeriod?.[period] ?? definition.executionPlan;
            const filteredSurveillance = (
              periodPlan.surveillancePeriods ?? []
            ).filter((survPeriod) => survPeriod < period);
            return Object.freeze({
              definitionId: definition.definitionId,
              versionId: definition.versionId,
              source,
              period,
              ...periodPlan,
              surveillancePeriods: filteredSurveillance,
              ruleSnapshot: definition.ruleSnapshot,
            } as RealtimeStrategyExecutionPlan);
          }),
      )
      .sort(
        (left, right) =>
          left.definitionId - right.definitionId ||
          left.versionId - right.versionId ||
          left.period - right.period,
      );
    return Object.freeze(plans);
  }

  refreshDefinition(
    strategyDefinitionId: number,
  ): Promise<SignalRegistryRefreshV1> {
    return new Promise<SignalRegistryRefreshV1>((resolve, reject) => {
      const execute = async (): Promise<void> => {
        try {
          const definition = await this.definitions.findOne({
            where: { id: strategyDefinitionId },
            relations: { currentVersion: true },
          });
          const rawCompiled =
            definition?.status === StrategyStatus.ENABLED
              ? this.safeCompile(
                  definition,
                  await this.resolveSecurityIds(definition.targetUniverse),
                )
              : null;
          const externalSecurityIds = rawCompiled
            ? await this.resolveExternalSecurityIds(
                collectExternalCodes([rawCompiled]),
              )
            : new Map<string, number>();
          const compiled = rawCompiled
            ? attachExternalSecurityIds(rawCompiled, externalSecurityIds)
            : null;
          let action: SignalRegistryRefreshV1['action'] = 'removed';
          await this.runtimeMutex.run(() => {
            const next = new Map(this.current.definitions);
            if (compiled) {
              next.set(strategyDefinitionId, compiled);
              action = 'upserted';
            } else {
              next.delete(strategyDefinitionId);
            }
            this.publish(next);
          });
          resolve({
            strategyDefinitionId,
            registryGeneration: this.current.generation,
            action,
          });
        } catch (error) {
          this.healthState.recordRegistryFailure(
            REGISTRY_REFRESH_FAILED,
            new Date().toISOString(),
          );
          reject(error);
        }
      };
      this.cutoverTail = this.cutoverTail.then(execute, execute);
    });
  }

  private publish(
    definitions: ReadonlyMap<number, SignalRegistryDefinition>,
  ): void {
    const generation = this.current.generation + 1;
    if (!Number.isSafeInteger(generation) || generation <= 0) {
      throw new RangeError('Signal registry generation overflow');
    }
    const immutableDefinitions = toImmutableMap(definitions);
    this.current = Object.freeze({
      generation,
      definitions: immutableDefinitions,
    });
    for (const listener of this.listeners) listener(this.current);
    this.healthState.recordRegistrySuccess(
      generation,
      immutableDefinitions.size,
      immutableDefinitions.size,
      new Date().toISOString(),
    );
  }

  private async resolveSecurityIds(
    codes: readonly string[],
  ): Promise<ReadonlyMap<string, number>> {
    const unique = [
      ...new Set(codes.map((code) => normalizeSecurityCode(code))),
    ].sort();
    if (unique.length === 0) return new Map();
    const rows = await this.securities.find({
      where: { code: In(unique) },
      order: { code: 'ASC' },
    });
    const resolved = new Map(rows.map((row) => [row.code, row.id]));
    if (unique.some((code) => !resolved.has(code))) {
      throw new Error('Enabled strategy target universe is unresolved');
    }
    return resolved;
  }

  private async resolveExternalSecurityIds(
    codes: readonly string[],
  ): Promise<ReadonlyMap<string, number>> {
    const unique = [
      ...new Set(codes.map((code) => normalizeSecurityCode(code))),
    ].sort();
    if (unique.length === 0) return new Map();
    const rows = await this.securities.find({
      where: { code: In(unique) },
      order: { code: 'ASC' },
    });
    return new Map(rows.map((row) => [row.code, row.id]));
  }
}

function toImmutableMap<K, V>(
  entries: Iterable<readonly [K, V]>,
): ReadonlyMap<K, V> {
  const data = new Map(entries);
  return Object.freeze({
    get size() {
      return data.size;
    },
    get(key: K) {
      return data.get(key);
    },
    has(key: K) {
      return data.has(key);
    },
    entries() {
      return data.entries();
    },
    keys() {
      return data.keys();
    },
    values() {
      return data.values();
    },
    forEach(
      callback: (value: V, key: K, map: ReadonlyMap<K, V>) => void,
      thisArg?: unknown,
    ) {
      data.forEach((value, key) => callback.call(thisArg, value, key, this));
    },
    [Symbol.iterator]() {
      return data[Symbol.iterator]();
    },
  } satisfies ReadonlyMap<K, V>);
}

function compileRegistryDefinition(
  definition: StrategyDefinition,
  securityIdsByCode: ReadonlyMap<string, number>,
): SignalRegistryDefinition {
  const version = definition.currentVersion;
  if (!version || definition.currentVersionId !== version.id) {
    throw new Error(
      `Enabled strategy ${definition.id} has no valid current version`,
    );
  }
  if (version.ruleSchemaVersion !== StrategyRuleSchemaVersion.V1) {
    throw new Error(
      `Strategy version ${version.id} has unsupported rule schema`,
    );
  }
  const supportedPeriods = definition.periods.filter(
    (period) =>
      period === 1 ||
      period === 5 ||
      period === 15 ||
      period === 30 ||
      period === 60 ||
      period === 1440,
  );
  // 编译边界统一收口：三种来源 kind 全部透明编译为 decision_flow 求值计划。
  const baseEvalPeriod =
    supportedPeriods.length === 1 ? supportedPeriods[0] : undefined;
  const compiled = compileStoredDefinitionVersion({
    kind: definition.kind,
    rule: version.rule as Record<string, unknown>,
    signalKind: version.signalKind,
    ...(baseEvalPeriod !== undefined
      ? { evaluationPeriod: baseEvalPeriod }
      : {}),
  });
  const executionPlan: SignalRegistryExecutionPlan = {
    kind: 'decision_flow',
    flow: compiled.flow,
    signalKind: version.signalKind,
    requiredBarCount: compiled.requiredBarCount,
    contextRequirements: compiled.contextRequirements,
    externalContextRequirements: compiled.externalContextRequirements,
    surveillancePeriods: compiled.surveillancePeriods,
    sourceKind: compiled.sourceKind,
    ...(compiled.portfolioAssembly !== undefined
      ? { portfolioAssembly: compiled.portfolioAssembly }
      : {}),
  };
  let plansByPeriod: Record<number, SignalRegistryExecutionPlan> | undefined;
  if (supportedPeriods.length > 1) {
    plansByPeriod = {};
    for (const period of supportedPeriods) {
      const perPeriodCompiled = compileStoredDefinitionVersion({
        kind: definition.kind,
        rule: version.rule as Record<string, unknown>,
        signalKind: version.signalKind,
        evaluationPeriod: period,
      });
      plansByPeriod[period] = Object.freeze({
        kind: 'decision_flow',
        flow: perPeriodCompiled.flow,
        signalKind: version.signalKind,
        requiredBarCount: perPeriodCompiled.requiredBarCount,
        contextRequirements: perPeriodCompiled.contextRequirements,
        externalContextRequirements:
          perPeriodCompiled.externalContextRequirements,
        surveillancePeriods: perPeriodCompiled.surveillancePeriods,
        sourceKind: perPeriodCompiled.sourceKind,
        ...(perPeriodCompiled.portfolioAssembly !== undefined
          ? { portfolioAssembly: perPeriodCompiled.portfolioAssembly }
          : {}),
      });
    }
  }
  return Object.freeze({
    definitionId: definition.id,
    versionId: version.id,
    signalKind: version.signalKind,
    targetUniverse: Object.freeze([...definition.targetUniverse]),
    securityIds: toImmutableSet(
      definition.targetUniverse.map(
        (code) => securityIdsByCode.get(normalizeSecurityCode(code))!,
      ),
    ),
    periods: Object.freeze([...definition.periods]),
    sources: Object.freeze([...definition.sources]),
    executionPlan,
    ...(plansByPeriod ? { plansByPeriod: Object.freeze(plansByPeriod) } : {}),
    ruleSnapshot: compiled.ruleSnapshot,
  });
}

function collectExternalCodes(
  definitions: readonly SignalRegistryDefinition[],
): readonly string[] {
  const codes = new Set<string>();
  const addPlanCodes = (plan: SignalRegistryExecutionPlan): void => {
    for (const req of plan.externalContextRequirements ?? []) {
      if (req.securityId === undefined && req.securityCode) {
        codes.add(req.securityCode);
      }
    }
  };
  for (const def of definitions) {
    addPlanCodes(def.executionPlan);
    if (def.plansByPeriod) {
      for (const plan of Object.values(def.plansByPeriod)) {
        addPlanCodes(plan);
      }
    }
  }
  return [...codes];
}

function enrichPlanExternalSecurityIds(
  plan: SignalRegistryExecutionPlan,
  externalSecurityIds: ReadonlyMap<string, number>,
): SignalRegistryExecutionPlan {
  const reqs = plan.externalContextRequirements;
  if (!reqs || reqs.length === 0) return plan;
  return Object.freeze({
    ...plan,
    externalContextRequirements: Object.freeze(
      reqs.map((req) => {
        if (req.securityId !== undefined) return req;
        const resolvedId = externalSecurityIds.get(
          normalizeSecurityCode(req.securityCode),
        );
        return resolvedId !== undefined
          ? { ...req, securityId: resolvedId }
          : req;
      }),
    ),
  });
}

function attachExternalSecurityIds(
  definition: SignalRegistryDefinition,
  externalSecurityIds: ReadonlyMap<string, number>,
): SignalRegistryDefinition {
  if (externalSecurityIds.size === 0) return definition;
  const nextExecutionPlan = enrichPlanExternalSecurityIds(
    definition.executionPlan,
    externalSecurityIds,
  );
  let nextPlansByPeriod:
    | Readonly<Record<number, SignalRegistryExecutionPlan>>
    | undefined;
  if (definition.plansByPeriod) {
    const updated: Record<number, SignalRegistryExecutionPlan> = {};
    for (const [period, plan] of Object.entries(definition.plansByPeriod)) {
      updated[Number(period)] = enrichPlanExternalSecurityIds(
        plan,
        externalSecurityIds,
      );
    }
    nextPlansByPeriod = Object.freeze(updated);
  }
  return Object.freeze({
    ...definition,
    executionPlan: nextExecutionPlan,
    ...(nextPlansByPeriod ? { plansByPeriod: nextPlansByPeriod } : {}),
  });
}

function toImmutableSet<T>(values: Iterable<T>): ReadonlySet<T> {
  const data = new Set(values);
  return Object.freeze({
    get size() {
      return data.size;
    },
    has(value: T) {
      return data.has(value);
    },
    entries() {
      return data.entries();
    },
    keys() {
      return data.keys();
    },
    values() {
      return data.values();
    },
    forEach(
      callback: (value: T, valueAgain: T, set: ReadonlySet<T>) => void,
      thisArg?: unknown,
    ) {
      data.forEach((value) => callback.call(thisArg, value, value, this));
    },
    [Symbol.iterator]() {
      return data[Symbol.iterator]();
    },
  } satisfies ReadonlySet<T>);
}
