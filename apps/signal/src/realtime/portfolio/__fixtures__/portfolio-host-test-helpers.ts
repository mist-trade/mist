import type {
  CandleFinalizedTriggerV1,
  RealtimeClosedCandleRecordV1,
} from '@app/contracts';
import type { StrategyBar } from '@app/market-data';
import {
  DataSource,
  K,
  Period,
  StrategyAlertEvent,
  StrategySignal,
  StrategySignalKind,
  VirtualFillEventEntity,
} from '@app/shared-data';
import { LegacyStrategyCompiler } from '@app/strategy';
import { QueryFailedError } from 'typeorm';
import type {
  SignalRegistryDefinition,
  SignalRegistrySnapshot,
} from '../../../signal-registry.types';

export function createInMemorySignalDb() {
  const signals: StrategySignal[] = [];
  const alerts: StrategyAlertEvent[] = [];
  const virtualFills: VirtualFillEventEntity[] = [];
  let nextSignalId = 1;
  let nextAlertId = 1;

  const makeDupError = () => {
    const driver = Object.assign(
      new Error(
        "Duplicate entry for key 'strategy_alert_events.uq_strategy_alert_events_dedupe_key'",
      ),
      {
        code: 'ER_DUP_ENTRY',
        errno: 1062,
        sqlMessage:
          "Duplicate entry for key 'strategy_alert_events.uq_strategy_alert_events_dedupe_key'",
      },
    );
    return new QueryFailedError('INSERT', [], driver);
  };

  const dataSource = {
    transaction: async <T>(
      op: (manager: unknown) => Promise<T>,
    ): Promise<T> => {
      const snapSignals = [...signals];
      const snapAlerts = [...alerts];
      const snapVirtualFills = [...virtualFills];
      const savepoints = new Map<
        string,
        {
          readonly sLen: number;
          readonly aLen: number;
          readonly vLen: number;
        }
      >();
      const manager = {
        query: async (sql: string) => {
          const trimmed = sql.trim();
          if (trimmed.startsWith('SAVEPOINT ')) {
            savepoints.set(trimmed.slice('SAVEPOINT '.length), {
              sLen: signals.length,
              aLen: alerts.length,
              vLen: virtualFills.length,
            });
          } else if (trimmed.startsWith('ROLLBACK TO SAVEPOINT ')) {
            const sp = savepoints.get(
              trimmed.slice('ROLLBACK TO SAVEPOINT '.length),
            );
            if (sp) {
              signals.length = sp.sLen;
              alerts.length = sp.aLen;
              virtualFills.length = sp.vLen;
            }
          } else if (trimmed.startsWith('RELEASE SAVEPOINT ')) {
            savepoints.delete(trimmed.slice('RELEASE SAVEPOINT '.length));
          }
          return [];
        },
        create: <E extends object>(Cls: new () => E, plain: Partial<E>): E =>
          Object.assign(new Cls(), plain),
        save: async <E extends object>(
          Cls: new () => E,
          entity: E,
        ): Promise<E> => {
          if (Cls === (StrategySignal as unknown)) {
            const sig = entity as unknown as StrategySignal;
            sig.id = nextSignalId++;
            signals.push(sig);
            return entity;
          }
          if (Cls === (StrategyAlertEvent as unknown)) {
            const alert = entity as unknown as StrategyAlertEvent;
            if (alerts.some((a) => a.dedupeKey === alert.dedupeKey)) {
              throw makeDupError();
            }
            alert.id = nextAlertId++;
            alerts.push(alert);
            return entity;
          }
          if (Cls === (VirtualFillEventEntity as unknown)) {
            const vfe = entity as unknown as VirtualFillEventEntity;
            vfe.id = String(virtualFills.length + 1);
            virtualFills.push(vfe);
            return entity;
          }
          throw new Error('unsupported entity');
        },
      };
      try {
        return await op(manager);
      } catch (error) {
        signals.length = 0;
        signals.push(...snapSignals);
        alerts.length = 0;
        alerts.push(...snapAlerts);
        virtualFills.length = 0;
        virtualFills.push(...snapVirtualFills);
        throw error;
      }
    },
  };

  return { signals, alerts, virtualFills, dataSource };
}

export function makeClosedRecord(
  open: number,
  high: number,
  low: number,
  close: number,
  volume = '100',
  amount = '1000',
  isoTime = '2026-09-08T01:30:00.000Z',
): string {
  const rec: RealtimeClosedCandleRecordV1 = {
    o: open,
    h: high,
    l: low,
    c: close,
    v: volume,
    a: amount,
    cv: null,
    ca: null,
    cs: null,
    fe: isoTime,
    le: isoTime,
    q: 'provisional',
  };
  return JSON.stringify(rec);
}

export function makeMinuteBarWithSecurityId(params: {
  readonly securityId: number;
  readonly securityCode: string;
  readonly shanghaiIso: string;
  readonly open: number;
  readonly high?: number;
  readonly low?: number;
  readonly close: number;
  readonly volume?: string;
  readonly amount?: string;
  readonly source?: 'tdx' | 'qmt';
}): StrategyBar {
  const high = params.high ?? Math.max(params.open, params.close);
  const low = params.low ?? Math.min(params.open, params.close);
  return {
    securityId: params.securityId,
    securityCode: params.securityCode,
    source: params.source ?? 'tdx',
    period: 1,
    timestamp: new Date(params.shanghaiIso),
    open: params.open,
    high,
    low,
    close: params.close,
    volume: params.volume ?? '1000',
    amount: params.amount ?? String(Math.round(params.close * 1000)),
    type: 'complete',
  };
}

export function makeKEntity(params: {
  readonly id: number;
  readonly securityId: number;
  readonly source: DataSource;
  readonly period: Period;
  readonly shanghaiIso: string;
  readonly open: number;
  readonly high?: number;
  readonly low?: number;
  readonly close: number;
  readonly volume?: string;
  readonly amount?: string;
}): K {
  const row = new K();
  row.id = params.id;
  row.securityId = params.securityId;
  row.source = params.source;
  row.period = params.period;
  row.timestamp = new Date(params.shanghaiIso);
  row.open = params.open;
  row.high = params.high ?? Math.max(params.open, params.close);
  row.low = params.low ?? Math.min(params.open, params.close);
  row.close = params.close;
  row.volume = params.volume ?? '10000';
  row.amount = params.amount ?? String(Math.round(params.close * 10_000));
  return row;
}

export function makeRuleDefinition(params: {
  readonly definitionId: number;
  readonly versionId: number;
  readonly universe: ReadonlyArray<{
    readonly id: number;
    readonly code: string;
  }>;
  readonly periods: readonly Period[];
  readonly closeGt: number;
  readonly sources?: readonly DataSource[];
  readonly ledgerEpoch?: string;
  readonly contextRequirements?: Readonly<Record<number, number>>;
  readonly surveillancePeriods?: readonly number[];
  readonly externalContextRequirements?: ReadonlyArray<{
    readonly securityCode: string;
    readonly securityId?: number;
    readonly period: number;
    readonly minBars: number;
  }>;
}): SignalRegistryDefinition {
  const rule = {
    field: 'k.close',
    operator: 'gt',
    value: params.closeGt,
  };
  const flow = LegacyStrategyCompiler.compileRuleToDecisionFlow(rule, 'entry');
  return Object.freeze({
    definitionId: params.definitionId,
    versionId: params.versionId,
    signalKind: StrategySignalKind.ENTRY,
    targetUniverse: Object.freeze(params.universe.map((u) => u.code)),
    securityIds: new Set(params.universe.map((u) => u.id)),
    periods: Object.freeze([...params.periods]),
    sources: Object.freeze([...(params.sources ?? [DataSource.TDX])]),
    executionPlan: Object.freeze({
      kind: 'decision_flow' as const,
      flow,
      signalKind: StrategySignalKind.ENTRY,
      requiredBarCount: 1,
      contextRequirements: Object.freeze({
        ...(params.contextRequirements ?? {}),
      }),
      ...(params.externalContextRequirements
        ? {
            externalContextRequirements: Object.freeze(
              params.externalContextRequirements,
            ),
          }
        : {}),
      ...(params.surveillancePeriods
        ? {
            surveillancePeriods: Object.freeze([...params.surveillancePeriods]),
          }
        : {}),
      sourceKind: 'rule_dsl' as const,
      ...(params.ledgerEpoch !== undefined
        ? { ledgerEpoch: params.ledgerEpoch }
        : {}),
    }),
    ruleSnapshot: Object.freeze(rule),
  });
}

export function makePortfolioAssemblyDefinition(params: {
  readonly definitionId: number;
  readonly versionId: number;
  readonly assemblyId: string;
  readonly options?: Readonly<Record<string, unknown>>;
  readonly universe: ReadonlyArray<{
    readonly id: number;
    readonly code: string;
  }>;
  readonly periods?: readonly Period[];
  readonly sources?: readonly DataSource[];
  readonly ledgerEpoch?: string;
}): SignalRegistryDefinition {
  const rule: Record<string, unknown> = {
    portfolioAssemblyId: params.assemblyId,
    ...(params.options ? { options: params.options } : {}),
    ...(params.ledgerEpoch ? { ledgerEpoch: params.ledgerEpoch } : {}),
  };
  return Object.freeze({
    definitionId: params.definitionId,
    versionId: params.versionId,
    signalKind: StrategySignalKind.ENTRY,
    targetUniverse: Object.freeze(params.universe.map((u) => u.code)),
    securityIds: new Set(params.universe.map((u) => u.id)),
    periods: Object.freeze([...(params.periods ?? [Period.DAY])]),
    sources: Object.freeze([...(params.sources ?? [DataSource.TDX])]),
    executionPlan: Object.freeze({
      kind: 'decision_flow' as const,
      flow: Object.freeze({
        id: 'portfolio_assembly_managed',
        type: 'TERMINAL' as const,
        action: 'ABORT' as const,
        reason: 'Managed by external portfolio assembly',
      }),
      signalKind: StrategySignalKind.ENTRY,
      requiredBarCount: 50,
      contextRequirements: Object.freeze({}),
      externalContextRequirements: Object.freeze([]),
      surveillancePeriods: Object.freeze([]),
      sourceKind: 'decision_flow' as const,
      ...(params.ledgerEpoch ? { ledgerEpoch: params.ledgerEpoch } : {}),
      portfolioAssembly: Object.freeze({
        assemblyId: params.assemblyId,
        ...(params.options ? { options: params.options } : {}),
        ...(params.ledgerEpoch ? { ledgerEpoch: params.ledgerEpoch } : {}),
      }),
    }),
    ruleSnapshot: Object.freeze(rule),
  });
}

export function makeRegistrySnapshot(
  definitions: readonly SignalRegistryDefinition[],
  generation = 1,
): SignalRegistrySnapshot {
  return Object.freeze({
    generation,
    definitions: new Map(definitions.map((d) => [d.definitionId, d])),
  });
}

export function makeMockSecurityRepo(
  rows: ReadonlyArray<{
    readonly id: number;
    readonly code: string;
    readonly name?: string;
  }>,
) {
  return {
    find: jest.fn(async () =>
      rows.map((r) => ({
        id: r.id,
        code: r.code,
        name: r.name ?? `SEC-${r.code}`,
      })),
    ),
  };
}

export function makeMockKRepo(rows: readonly K[]) {
  return {
    createQueryBuilder: jest.fn(() => {
      const filters: {
        securityId?: number;
        source?: string;
        period?: number;
        from?: Date;
        before?: Date;
        after?: Date;
      } = {};
      let orderDir: 'ASC' | 'DESC' = 'ASC';
      let limitVal: number | undefined;
      const qb: Record<string, jest.Mock> = {};
      qb.select = jest.fn(() => qb);
      qb.addSelect = jest.fn(() => qb);
      qb.leftJoin = jest.fn(() => qb);
      qb.where = jest.fn((_expr: string, params: Record<string, unknown>) => {
        if (params.securityId !== undefined) {
          filters.securityId = Number(params.securityId);
        }
        return qb;
      });
      qb.andWhere = jest.fn(
        (_expr: string, params: Record<string, unknown>) => {
          if (params.source !== undefined)
            filters.source = String(params.source);
          if (params.period !== undefined)
            filters.period = Number(params.period);
          if (params.from instanceof Date) filters.from = params.from;
          if (params.before instanceof Date) filters.before = params.before;
          if (params.after instanceof Date) filters.after = params.after;
          return qb;
        },
      );
      qb.orderBy = jest.fn((_col: string, dir: 'ASC' | 'DESC') => {
        orderDir = dir;
        return qb;
      });
      qb.limit = jest.fn((n: number) => {
        limitVal = n;
        return qb;
      });
      qb.getMany = jest.fn(async () => {
        let filtered = rows.filter((r) => {
          if (
            filters.securityId !== undefined &&
            r.securityId !== filters.securityId
          ) {
            return false;
          }
          if (
            filters.source !== undefined &&
            String(r.source) !== filters.source
          ) {
            return false;
          }
          if (
            filters.period !== undefined &&
            Number(r.period) !== filters.period
          ) {
            return false;
          }
          if (filters.from && r.timestamp.getTime() < filters.from.getTime()) {
            return false;
          }
          if (
            filters.before &&
            r.timestamp.getTime() >= filters.before.getTime()
          ) {
            return false;
          }
          if (
            filters.after &&
            r.timestamp.getTime() <= filters.after.getTime()
          ) {
            return false;
          }
          return true;
        });
        filtered = [...filtered].sort((a, b) =>
          orderDir === 'ASC'
            ? a.timestamp.getTime() - b.timestamp.getTime()
            : b.timestamp.getTime() - a.timestamp.getTime(),
        );
        if (limitVal !== undefined) {
          filtered = filtered.slice(0, limitVal);
        }
        return filtered;
      });
      return qb;
    }),
  };
}

export function makeMockVirtualFillRepo(
  rows: readonly VirtualFillEventEntity[],
  capturedParams?: Array<Record<string, unknown>>,
) {
  return {
    createQueryBuilder: jest.fn(() => {
      const filters: {
        activeFromTradingDay?: string;
        currentTradingDay?: string;
      } = {};
      const qb: Record<string, jest.Mock> = {};
      qb.where = jest.fn((_expr: string, params: Record<string, unknown>) => {
        Object.assign(filters, params);
        return qb;
      });
      qb.andWhere = jest.fn(
        (_expr: string, params: Record<string, unknown>) => {
          Object.assign(filters, params);
          return qb;
        },
      );
      qb.orderBy = jest.fn(() => qb);
      qb.addOrderBy = jest.fn(() => qb);
      qb.getMany = jest.fn(async () => {
        capturedParams?.push({ ...filters });
        return rows
          .filter((row) => {
            if (
              filters.activeFromTradingDay &&
              row.tradingDay < filters.activeFromTradingDay
            ) {
              return false;
            }
            if (
              filters.currentTradingDay &&
              row.tradingDay > filters.currentTradingDay
            ) {
              return false;
            }
            return true;
          })
          .sort((a, b) =>
            a.tradingDay !== b.tradingDay
              ? a.tradingDay.localeCompare(b.tradingDay)
              : Number(a.id) - Number(b.id),
          );
      });
      return qb;
    }),
  };
}

export function sealedTriggerPayload(
  bar: StrategyBar,
): CandleFinalizedTriggerV1 {
  return {
    contractVersion: 1,
    securityId: bar.securityId!,
    source: bar.source as 'tdx' | 'qmt',
    period: '1m',
    triggerTime: bar.timestamp.toISOString(),
    outcome: 'sealed',
    triggerPrice: bar.close,
  };
}

export function discardedTriggerPayload(
  securityId: number,
  shanghaiIso: string,
  source: 'tdx' | 'qmt' = 'tdx',
): CandleFinalizedTriggerV1 {
  return {
    contractVersion: 1,
    securityId,
    source,
    period: '1m',
    triggerTime: new Date(shanghaiIso).toISOString(),
    outcome: 'discarded',
    triggerPrice: null,
  };
}
