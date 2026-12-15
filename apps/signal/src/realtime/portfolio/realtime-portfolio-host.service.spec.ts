import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { resolveRealtimeStrategyMode, signalEnvSchema } from '@app/config';
import {
  buildPortfolioAlertDedupeKeyV1,
  CANDLE_FINALIZED_JOB_NAME,
  closedCandleKey,
  decodePortfolioAlertPayloadV1,
  PORTFOLIO_SIGNAL_TYPE_BUY_FILL,
  PORTFOLIO_SIGNAL_TYPE_BUY_INTENT,
  PORTFOLIO_SIGNAL_TYPE_RISK_EXIT,
  PORTFOLIO_SIGNAL_TYPE_SELL_FILL,
  type CandleFinalizedTriggerV1,
  type RealtimeClosedCandleRecordV1,
} from '@app/contracts';
import type { StrategyBar } from '@app/market-data';
import {
  CrossSectionalWeightOptimizer,
  InMemoryExitStateStore,
  InMemoryRiskLockoutRegistry,
  MultiAssetBroker,
  PassThroughEventOptimizer,
  PortfolioLedger,
  PriorityCappedAllocator,
  PriorityStrategyBudgetArbiter,
  TargetWeightDiffRebalancer,
  type BrokerFillRecord,
  type ContextBlackboardEvaluator,
  type PanelSlice,
  type PortfolioOptimizerInput,
  type PositionExitEvaluationInput,
  type StrategyBudgetArbiter,
  type StrategyBudgetDirective,
} from '@app/portfolio-engine';
import {
  DataSource,
  K,
  Period,
  StrategyAlertEvent,
  StrategySignal,
  StrategySignalKind,
  VirtualFillEventEntity,
} from '@app/shared-data';
import {
  CanonicalPolicyLoader,
  ExternalFactorPluginLoader,
  LegacyStrategyCompiler,
  liToYuan,
} from '@app/strategy';
import { HealthStateService } from '../../health/health-state.service';
import type {
  SignalRegistryDefinition,
  SignalRegistrySnapshot,
} from '../../signal-registry.types';
import { SignalRuntimeMutex } from '../../signal-runtime-mutex.service';
import { QueryFailedError } from 'typeorm';
import { LiveStrategyPersistenceService } from '../live-strategy-persistence.service';
import { CandleFinalizedJobProcessor } from '../candle-finalized-job.processor';
import { signalPortfolioProvidersForMode } from '../signal-realtime.module';
import { SignalRealtimeStartupService } from '../signal-realtime-startup.service';
import {
  compareVirtualFillsAgainstRuntime,
  PortfolioHydrationService,
  resolveActiveFromWindow,
} from './portfolio-hydration.service';
import { RealtimePortfolioHostService } from './realtime-portfolio-host.service';
import type {
  RealtimePortfolioDecisionOutput,
  RealtimePortfolioDecisionSink,
  RealtimePortfolioFlushOutput,
} from './realtime-portfolio-host.types';
import { SIGNAL_CLOCK, type SignalClock } from './signal-clock';

function createInMemorySignalDb() {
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

function makeClosedRecord(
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

function makeMinuteBarWithSecurityId(params: {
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

function makeKEntity(params: {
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

function makeRuleDefinition(params: {
  readonly definitionId: number;
  readonly versionId: number;
  readonly universe: ReadonlyArray<{
    readonly id: number;
    readonly code: string;
  }>;
  readonly periods: readonly Period[];
  readonly closeGt: number;
  readonly sources?: readonly DataSource[];
  readonly contextRequirements?: Readonly<Record<number, number>>;
  readonly surveillancePeriods?: readonly number[];
  readonly externalContextRequirements?: ReadonlyArray<{
    readonly securityCode: string;
    readonly securityId?: number;
    readonly period: number;
    readonly minBars: number;
  }>;
}): SignalRegistryDefinition {
  const rule = { field: 'k.close', operator: 'gt', value: params.closeGt };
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
    }),
    ruleSnapshot: Object.freeze(rule),
  });
}

function makeRegistrySnapshot(
  definitions: readonly SignalRegistryDefinition[],
  generation = 1,
): SignalRegistrySnapshot {
  return Object.freeze({
    generation,
    definitions: new Map(definitions.map((d) => [d.definitionId, d])),
  });
}

function makeMockSecurityRepo(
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

function makeMockKRepo(rows: readonly K[]) {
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

function makeMockVirtualFillRepo(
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

function sealedTriggerPayload(bar: StrategyBar): CandleFinalizedTriggerV1 {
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

function discardedTriggerPayload(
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

describe('PortfolioHydrationService reconciliation tradingDay normalization', () => {
  function makeDbFill(tradingDay: string | Date): VirtualFillEventEntity {
    const fill = new VirtualFillEventEntity();
    fill.id = '1';
    fill.alertEventId = '42';
    fill.securityId = 9;
    fill.securityCode = '000001.SZ';
    fill.side = 'BUY';
    fill.quantity = 100;
    fill.price = '12.500';
    fill.fees = '5000';
    fill.netAmount = '-1255000';
    fill.tradingDay = tradingDay as string;
    return fill;
  }

  it('summarizeDbFill 将 MySQL 读出的 Date（16:00Z = 北京次日 00:00）归一化为上海交易日', () => {
    const report = compareVirtualFillsAgainstRuntime(
      '2026-12-01',
      [makeDbFill(new Date('2026-12-08T16:00:00.000Z'))],
      [],
    );

    expect(report.mismatches).toHaveLength(1);
    expect(report.mismatches[0].dbFill?.tradingDay).toBe('2026-12-09');
  });

  it('summarizeDbFill 将 ISO 时间戳字符串归一化，并原样保留 YYYY-MM-DD', () => {
    const isoReport = compareVirtualFillsAgainstRuntime(
      '2026-12-01',
      [makeDbFill('2026-12-08T16:00:00.000Z')],
      [],
    );
    const ymdReport = compareVirtualFillsAgainstRuntime(
      '2026-12-01',
      [makeDbFill('2026-12-09')],
      [],
    );

    expect(isoReport.mismatches[0].dbFill?.tradingDay).toBe('2026-12-09');
    expect(ymdReport.mismatches[0].dbFill?.tradingDay).toBe('2026-12-09');
  });
});

describe('PortfolioHydrationService reconciliation portfolioId/strategyId (S3-B2)', () => {
  function makeDbFill(strategyId: string): VirtualFillEventEntity {
    const fill = new VirtualFillEventEntity();
    fill.id = '1';
    fill.alertEventId = '42';
    fill.portfolioId = 'default';
    fill.strategyId = strategyId;
    fill.securityId = 9;
    fill.securityCode = '000001.SZ';
    fill.side = 'BUY';
    fill.quantity = 100;
    fill.price = '12.500';
    fill.fees = '5000';
    fill.netAmount = '-1255000';
    fill.tradingDay = '2026-12-09';
    fill.instruction = {};
    return fill;
  }

  function makeRuntimeFill(strategyId: string): BrokerFillRecord {
    return {
      orderId: 'order-1',
      strategyId,
      securityCode: '000001.SZ',
      side: 'BUY',
      shares: 100,
      priceLi: 12500n,
      turnoverLi: 1250000n,
      fees: {} as BrokerFillRecord['fees'],
      netCashDeltaLi: -1255000n,
      effectiveTime: new Date('2026-12-09T01:30:00.000Z'),
    };
  }

  it('reconcileFills 查询固定带 portfolioId = default 过滤并保留 tradingDay 上下界', async () => {
    const capturedParams: Array<Record<string, unknown>> = [];
    const service = new PortfolioHydrationService(
      new ConfigService({}),
      {} as never,
      {} as never,
      makeMockVirtualFillRepo([], capturedParams) as never,
      {} as never,
    );

    const report = await service.reconcileFills(
      '2026-12-01',
      '2026-12-09',
      0,
      [],
    );

    expect(report.mismatchCount).toBe(0);
    expect(capturedParams).toHaveLength(1);
    expect(capturedParams[0]).toMatchObject({
      portfolioId: 'default',
      activeFromTradingDay: '2026-12-01',
      currentTradingDay: '2026-12-09',
    });
  });

  it('兼容 strategy_id = 空串 的存量行，不误报跨策略不一致', () => {
    const report = compareVirtualFillsAgainstRuntime(
      '2026-12-01',
      [makeDbFill('')],
      [makeRuntimeFill('PF_77v3p5')],
    );

    expect(report.matchedCount).toBe(1);
    expect(report.mismatchCount).toBe(0);
  });

  it('dbFill.strategyId 非空且与 runtime 不一致时拦截为 field_mismatch', () => {
    const report = compareVirtualFillsAgainstRuntime(
      '2026-12-01',
      [makeDbFill('PF_OTHER')],
      [makeRuntimeFill('PF_77v3p5')],
    );

    expect(report.matchedCount).toBe(0);
    expect(report.mismatchCount).toBe(1);
    expect(report.mismatches[0].reason).toBe('field_mismatch');
    expect(report.mismatches[0].dbFill).toMatchObject({
      portfolioId: 'default',
      strategyId: 'PF_OTHER',
    });
  });

  it('dbFill.strategyId 非空且与 runtime 一致时匹配', () => {
    const report = compareVirtualFillsAgainstRuntime(
      '2026-12-01',
      [makeDbFill('PF_77v3p5')],
      [makeRuntimeFill('PF_77v3p5')],
    );

    expect(report.matchedCount).toBe(1);
    expect(report.mismatchCount).toBe(0);
  });
});

describe('Stage 3 S3-A2 RealtimePortfolioHostService & PortfolioHydrationService', () => {
  const prevStrategyMode = process.env.REALTIME_STRATEGY_MODE;

  beforeEach(() => {
    ExternalFactorPluginLoader.setDisabled(true);
    CanonicalPolicyLoader.setCustomPaths(['/non/existent/canonical-policy']);
    delete process.env.REALTIME_STRATEGY_MODE;
  });

  afterEach(() => {
    jest.useRealTimers();
    ExternalFactorPluginLoader.resetConfiguration();
    CanonicalPolicyLoader.resetConfiguration();
    if (prevStrategyMode === undefined) {
      delete process.env.REALTIME_STRATEGY_MODE;
    } else {
      process.env.REALTIME_STRATEGY_MODE = prevStrategyMode;
    }
  });

  /* ─── 0. 配置校验（signalEnvSchema + resolveRealtimeStrategyMode） ─── */
  describe('Config schema & mode resolver', () => {
    it('validates REALTIME_STRATEGY_MODE & REALTIME_PORTFOLIO_* defaults and rejects invalid mode', () => {
      const { error, value } = signalEnvSchema.validate({
        mysql_server_host: 'localhost',
        mysql_server_username: 'root',
        mysql_server_password: 'secret',
        mysql_server_database: 'mist',
      });
      expect(error).toBeUndefined();
      expect(value.REALTIME_STRATEGY_MODE).toBe('off');
      expect(value.REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN).toBe(1_000_000);
      expect(value.REALTIME_PORTFOLIO_HYDRATION_LOOKBACK_DAYS).toBe(30);
      expect(value.REALTIME_PORTFOLIO_FLUSH_GRACE_MS).toBe(3_000);
      expect(value.REALTIME_PORTFOLIO_T0_SECURITY_CODES).toBe('');

      expect(resolveRealtimeStrategyMode(undefined)).toBe('off');
      expect(resolveRealtimeStrategyMode('SHADOW')).toBe('shadow');
      expect(resolveRealtimeStrategyMode('on')).toBe('on');
      expect(() => resolveRealtimeStrategyMode('invalid')).toThrow(
        'Unsupported REALTIME_STRATEGY_MODE',
      );
    });

    it('parses comma-separated REALTIME_PORTFOLIO_T0_SECURITY_CODES, defaults to empty, and fails fast on invalid codes', async () => {
      const health = new HealthStateService();
      const mutex = new SignalRuntimeMutex();
      const securityRepo = makeMockSecurityRepo([
        { id: 101, code: '518880.SH', name: 'GoldETF' },
        { id: 102, code: '600000.SH', name: 'BankA' },
      ]);

      // 1. 合法逗号分隔（含空白与小写）标准化并透传至 RealtimePortfolioRuntime 与 PortfolioLedger
      const configuredHost = new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'shadow',
          REALTIME_PORTFOLIO_T0_SECURITY_CODES:
            ' 518880.sh , 159985.SZ , , 511990.sh , 518880.SH ',
        }),
        mutex,
        health,
        securityRepo as never,
      );
      const runtime = await configuredHost.assembleFromRegistry(
        makeRegistrySnapshot([
          makeRuleDefinition({
            definitionId: 90,
            versionId: 1,
            universe: [
              { id: 101, code: '518880.SH' },
              { id: 102, code: '600000.SH' },
            ],
            periods: [Period.FIVE_MIN],
            closeGt: 10,
          }),
        ]),
      );
      expect(runtime).not.toBeNull();
      const ledger = (
        runtime as unknown as {
          engine: {
            ledger: { isT0Security(code: string): boolean };
          };
        }
      ).engine.ledger;
      expect(ledger.isT0Security('518880.SH')).toBe(true);
      expect(ledger.isT0Security('159985.SZ')).toBe(true);
      expect(ledger.isT0Security('511990.SH')).toBe(true);
      expect(ledger.isT0Security('600000.SH')).toBe(false);

      // 2. 未配置时默认空集，既有标的均按 T+1 处理
      const defaultHost = new RealtimePortfolioHostService(
        new ConfigService({ REALTIME_STRATEGY_MODE: 'shadow' }),
        mutex,
        health,
        securityRepo as never,
      );
      const defaultRuntime = await defaultHost.assembleFromRegistry(
        makeRegistrySnapshot([
          makeRuleDefinition({
            definitionId: 92,
            versionId: 1,
            universe: [{ id: 101, code: '518880.SH' }],
            periods: [Period.FIVE_MIN],
            closeGt: 10,
          }),
        ]),
      );
      const defaultLedger = (
        defaultRuntime as unknown as {
          engine: {
            ledger: { isT0Security(code: string): boolean };
          };
        }
      ).engine.ledger;
      expect(defaultLedger.isT0Security('518880.SH')).toBe(false);

      // 3. 缺后缀纯 6 位代码或非法格式启动期 fail-fast 拒绝
      expect(
        () =>
          new RealtimePortfolioHostService(
            new ConfigService({
              REALTIME_STRATEGY_MODE: 'shadow',
              REALTIME_PORTFOLIO_T0_SECURITY_CODES: '518880',
            }),
            mutex,
            health,
            securityRepo as never,
          ),
      ).toThrow('Invalid REALTIME_PORTFOLIO_T0_SECURITY_CODES');

      expect(
        () =>
          new RealtimePortfolioHostService(
            new ConfigService({
              REALTIME_STRATEGY_MODE: 'shadow',
              REALTIME_PORTFOLIO_T0_SECURITY_CODES: '518880.SH,SH159985',
            }),
            mutex,
            health,
            securityRepo as never,
          ),
      ).toThrow('Invalid REALTIME_PORTFOLIO_T0_SECURITY_CODES');
    });
  });

  /* ─── 1. 宿主 1m 触发流与 SecurityIdentityMap 边界翻译测试 ─── */
  describe('1. 1m trigger boundary translation & zero .securityId leakage', () => {
    it('translates numeric securityId -> securityCode for sealed & discarded 1m triggers without leaking .securityId into engine', async () => {
      const clock: SignalClock = {
        now: () => new Date('2026-09-08T09:40:00.000+08:00'),
      };
      const health = new HealthStateService();
      const mutex = new SignalRuntimeMutex();
      const config = new ConfigService({
        REALTIME_STRATEGY_MODE: 'shadow',
        REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 500_000,
        REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
      });

      const securityRepo = makeMockSecurityRepo([
        { id: 101, code: '600000.SH', name: 'BankA' },
        { id: 102, code: '000001.SZ', name: 'BankB' },
      ]);
      const host = new RealtimePortfolioHostService(
        config,
        mutex,
        health,
        securityRepo as never,
        undefined,
        undefined,
        clock,
      );

      const inspectedSliceBars: StrategyBar[] = [];
      const inspectorEvaluator: ContextBlackboardEvaluator = {
        id: 'test.boundary.inspector',
        evaluate(_bb, slice) {
          for (const bar of slice.barsBySecurity.values()) {
            inspectedSliceBars.push(bar);
          }
        },
      };

      const snapshot = makeRegistrySnapshot([
        makeRuleDefinition({
          definitionId: 10,
          versionId: 1,
          universe: [
            { id: 101, code: '600000.SH' },
            { id: 102, code: '000001.SZ' },
          ],
          periods: [Period.FIVE_MIN],
          closeGt: 10.2,
        }),
      ]);

      const runtime = await host.assembleFromRegistry(snapshot, {
        contextEvaluatorsOverride: [inspectorEvaluator],
      });
      expect(runtime).not.toBeNull();
      expect(runtime!.batchFastMode).toBe(false);
      expect(runtime!.enableSkipTickFastPath).toBe(true);

      const ingestSpy = jest.spyOn(runtime!, 'ingestMinuteBar');

      const barsByKey = new Map<string, StrategyBar>();
      for (const [hhmm, close] of [
        ['09:30', 10.0],
        ['09:31', 10.1],
        ['09:32', 10.2],
        ['09:33', 10.3],
        ['09:34', 10.5],
      ] as const) {
        const bar = makeMinuteBarWithSecurityId({
          securityId: 101,
          securityCode: '600000.SH',
          shanghaiIso: `2026-09-08T${hhmm}:00.000+08:00`,
          open: close - 0.05,
          close,
        });
        barsByKey.set(`${bar.securityId}:${bar.timestamp.getTime()}`, bar);
      }

      const marketData = {
        loadRealtimeWindow: jest.fn().mockResolvedValue({ bars: [] }),
        resolveRealtimeObservation: jest.fn(async (trigger) => {
          const bar = barsByKey.get(
            `${trigger.securityId}:${trigger.timestamp.getTime()}`,
          );
          if (!bar) {
            return {
              outcome: 'discarded' as const,
              securityId: trigger.securityId,
              source: trigger.source,
              period: 1 as const,
              timestamp: trigger.timestamp,
            };
          }
          return { outcome: 'sealed' as const, bar };
        }),
      };

      const processor = new CandleFinalizedJobProcessor(
        marketData,
        host,
        () => clock.now(),
        30_000,
        'shadow',
      );

      // Feed 5 sealed 1m bars for securityId=101 (600000.SH) -> closes 09:35 5m bar, buffered waiting for 102
      for (const hhmm of ['09:30', '09:31', '09:32', '09:33', '09:34']) {
        const bar = barsByKey.get(
          `101:${new Date(`2026-09-08T${hhmm}:00.000+08:00`).getTime()}`,
        )!;
        const res = await processor.process(
          CANDLE_FINALIZED_JOB_NAME,
          sealedTriggerPayload(bar),
        );
        expect(res.outcome).toBe('completed');
      }
      expect(runtime!.getRuntimeStats().pendingBucketCount).toBe(1);

      // Feed boundary discarded 1m trigger for securityId=102 (000001.SZ) at 09:34 -> advances cross-section!
      const discardedRes = await processor.process(
        CANDLE_FINALIZED_JOB_NAME,
        discardedTriggerPayload(102, '2026-09-08T09:34:00.000+08:00'),
      );
      expect(discardedRes.outcome).toBe('completed');
      expect(runtime!.getRuntimeStats().pendingBucketCount).toBe(0);
      expect(runtime!.getRuntimeStats().stepCount).toBe(1);

      // Verify every event handed to RealtimePortfolioRuntime used securityCode & stripped .securityId
      expect(ingestSpy).toHaveBeenCalledTimes(6);
      for (const [minuteEv] of ingestSpy.mock.calls) {
        expect(['600000.SH', '000001.SZ']).toContain(minuteEv.securityCode);
        expect(
          Object.prototype.hasOwnProperty.call(minuteEv, 'securityId'),
        ).toBe(false);
        expect(
          Object.prototype.hasOwnProperty.call(minuteEv.bar, 'securityId'),
        ).toBe(false);
      }

      // Verify [0] ContextBlackboardEvaluator observed pure StrategyBar without securityId
      expect(inspectedSliceBars).toHaveLength(1);
      expect(inspectedSliceBars[0].securityCode).toBe('600000.SH');
      expect(
        Object.prototype.hasOwnProperty.call(
          inspectedSliceBars[0],
          'securityId',
        ),
      ).toBe(false);
    });

    it('wires externalContextRequirements into externalContextTargets/contextSecurityCodes and forwards onPrewarmBar to external [4] exit plugin', async () => {
      const prewarmCalls: Array<{
        readonly strategyId: string;
        readonly securityCode: string;
        readonly period: number;
      }> = [];
      const extCtxEvalSpy = jest.fn();
      const ctxSpy = jest
        .spyOn(ExternalFactorPluginLoader, 'createPortfolioContextEvaluators')
        .mockReturnValue([
          {
            id: 'test.mock.ext_ctx',
            evaluate: extCtxEvalSpy,
          },
        ]);
      const exitSpy = jest
        .spyOn(ExternalFactorPluginLoader, 'createPortfolioExitPlugin')
        .mockReturnValue({
          id: 'test.mock.ext_exit',
          onPrewarmBar(strategyId, securityCode, _bar, period) {
            prewarmCalls.push({ strategyId, securityCode, period });
          },
          evaluateExit() {
            return {};
          },
        });

      try {
        const host = new RealtimePortfolioHostService(
          new ConfigService({
            REALTIME_STRATEGY_MODE: 'shadow',
            REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
          }),
          new SignalRuntimeMutex(),
          new HealthStateService(),
          makeMockSecurityRepo([
            { id: 101, code: '600000.SH' },
            { id: 300, code: '000300.SH' },
          ]) as never,
        );

        const snapshot = makeRegistrySnapshot([
          makeRuleDefinition({
            definitionId: 15,
            versionId: 1,
            universe: [{ id: 101, code: '600000.SH' }],
            periods: [Period.FIVE_MIN],
            closeGt: 10.0,
            externalContextRequirements: [
              {
                securityCode: '000300.SH',
                securityId: 300,
                period: 1440,
                minBars: 60,
              },
            ],
          }),
        ]);

        const runtime = await host.assembleFromRegistry(snapshot);
        expect(runtime).not.toBeNull();
        expect(runtime!.tradableSecurityCodes).toEqual(['600000.SH']);
        expect(runtime!.contextSecurityCodes).toEqual(['000300.SH']);
        expect(
          host
            .getHydrationStreamSpecs()
            .some(
              (spec) =>
                spec.securityCode === '000300.SH' && spec.period === 1440,
            ),
        ).toBe(true);

        const prewarmBar: StrategyBar = {
          securityCode: '600000.SH',
          source: 'tdx',
          period: 5,
          timestamp: new Date('2026-09-04T09:35:00.000+08:00'),
          open: 10,
          high: 10.1,
          low: 9.9,
          close: 10.05,
          volume: '1000',
          amount: '10050',
          type: 'complete',
        };
        await host.hydrateRuntime({
          historicalEvents: [
            {
              securityCode: '600000.SH',
              period: 5,
              bar: prewarmBar,
              barTimestampMs: prewarmBar.timestamp.getTime(),
              effectiveMs: prewarmBar.timestamp.getTime(),
              status: 'closed',
            },
          ],
          activeFromEffectiveMs: new Date(
            '2026-09-07T00:00:00.000+08:00',
          ).getTime(),
        });

        expect(prewarmCalls).toHaveLength(1);
        expect(prewarmCalls[0]).toEqual({
          strategyId: 'def-15-v1-p5',
          securityCode: '600000.SH',
          period: 5,
        });
      } finally {
        ctxSpy.mockRestore();
        exitSpy.mockRestore();
      }
    });
  });

  /* ─── 2. 启动无损水合（MySQL 多周期 + Redis 当日 1m + virtual_fill_events 对账） ─── */
  describe('2. Startup lossless hydration (MySQL multi-period + Redis 1m + virtual_fill_events reconciliation)', () => {
    function buildHydrationFixture(
      virtualFills: readonly VirtualFillEventEntity[],
    ) {
      const clock: SignalClock = {
        now: () => new Date('2026-09-08T09:37:00.000+08:00'),
      };
      const health = new HealthStateService();
      const mutex = new SignalRuntimeMutex();
      const config = new ConfigService({
        REALTIME_STRATEGY_MODE: 'shadow',
        REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 100_000,
        REALTIME_PORTFOLIO_HYDRATION_LOOKBACK_DAYS: 2,
        REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
      });

      const securityRepo = makeMockSecurityRepo([
        { id: 101, code: '600000.SH', name: 'BankA' },
      ]);
      const host = new RealtimePortfolioHostService(
        config,
        mutex,
        health,
        securityRepo as never,
        undefined,
        undefined,
        clock,
      );

      // Historical MySQL k rows:
      // D0 = 2026-09-04 (prewarm: close > 10.5 triggers rule, MUST produce 0 fills!)
      // D1 = 2026-09-07 (active: 09:35 close=10.6 triggers BUY -> fills on 09:40 next_bar_open=10.8)
      const kRows: K[] = [
        // Daily 1440m history
        makeKEntity({
          id: 1,
          securityId: 101,
          source: DataSource.TDX,
          period: Period.DAY,
          shanghaiIso: '2026-09-04T00:00:00.000+08:00',
          open: 10.2,
          close: 10.7,
        }),
        makeKEntity({
          id: 2,
          securityId: 101,
          source: DataSource.TDX,
          period: Period.DAY,
          shanghaiIso: '2026-09-07T00:00:00.000+08:00',
          open: 10.5,
          close: 10.9,
        }),
        // 5m history on D0 (prewarm)
        makeKEntity({
          id: 3,
          securityId: 101,
          source: DataSource.TDX,
          period: Period.FIVE_MIN,
          shanghaiIso: '2026-09-04T09:35:00.000+08:00',
          open: 10.6,
          close: 10.8,
        }),
        makeKEntity({
          id: 4,
          securityId: 101,
          source: DataSource.TDX,
          period: Period.FIVE_MIN,
          shanghaiIso: '2026-09-04T09:40:00.000+08:00',
          open: 10.8,
          close: 10.9,
        }),
        // 5m history on D1 (active)
        makeKEntity({
          id: 5,
          securityId: 101,
          source: DataSource.TDX,
          period: Period.FIVE_MIN,
          shanghaiIso: '2026-09-07T09:35:00.000+08:00',
          open: 10.5,
          close: 10.6,
        }),
        makeKEntity({
          id: 6,
          securityId: 101,
          source: DataSource.TDX,
          period: Period.FIVE_MIN,
          shanghaiIso: '2026-09-07T09:40:00.000+08:00',
          open: 10.8,
          close: 10.85,
        }),
      ];

      // Redis intraday 1m for D2 = 2026-09-08:
      // 09:30..09:34 closes 09:35 5m bar; 09:35..09:36 stays as unclosed half-bucket for 09:40!
      const redisHash: Record<string, string> = {};
      const intradayMinutes: ReadonlyArray<
        readonly [string, number, number, string]
      > = [
        ['09:30', 10.8, 10.82, '100'],
        ['09:31', 10.82, 10.84, '100'],
        ['09:32', 10.84, 10.85, '100'],
        ['09:33', 10.85, 10.86, '100'],
        ['09:34', 10.86, 10.88, '100'],
        ['09:35', 11.15, 11.18, '250'], // Half-bucket open=11.15
        ['09:36', 11.18, 11.2, '250'],
      ];
      for (const [hhmm, open, close, vol] of intradayMinutes) {
        const tsMs = new Date(`2026-09-08T${hhmm}:00.000+08:00`).getTime();
        redisHash[String(tsMs)] = makeClosedRecord(
          open,
          close + 0.02,
          open - 0.02,
          close,
          vol,
          String(Math.round(close * Number(vol))),
          new Date(tsMs).toISOString(),
        );
      }

      const expectedRedisKey = closedCandleKey('20260908', 'tdx', 101);
      const redisService = {
        client: {
          hgetall: jest.fn(async (key: string) =>
            key === expectedRedisKey ? redisHash : {},
          ),
        },
      };

      const kRepo = makeMockKRepo(kRows);
      const vfeRepo = makeMockVirtualFillRepo(virtualFills);

      const hydration = new PortfolioHydrationService(
        config,
        host,
        kRepo as never,
        vfeRepo as never,
        redisService as never,
        clock,
      );

      const snapshot = makeRegistrySnapshot([
        makeRuleDefinition({
          definitionId: 20,
          versionId: 1,
          universe: [{ id: 101, code: '600000.SH' }],
          periods: [Period.FIVE_MIN],
          contextRequirements: { [Period.DAY]: 1 },
          closeGt: 10.55,
        }),
      ]);

      return {
        host,
        hydration,
        health,
        mutex,
        snapshot,
        redisService,
        expectedRedisKey,
      };
    }

    it('hydrates prewarm (0 entries) + active MySQL & Redis 1m (preserving unclosed 5m bucket) and reconciles cleanly against virtual_fill_events', async () => {
      // First discover the exact fill produced by hydration to construct matching DB fixture
      const probe = buildHydrationFixture([]);
      const probeRes = await probe.hydration.hydrateOnStartup(probe.snapshot);
      expect(probeRes.hydrated).toBe(true);
      expect(probeRes.activeFromTradingDay).toBe('2026-09-07');
      expect(probeRes.summary?.prewarmEventCount).toBeGreaterThanOrEqual(2);
      expect(probeRes.summary?.fillCount).toBe(1);

      const actualFill = probe.host.getAllFills()[0];
      expect(actualFill.securityCode).toBe('600000.SH');
      expect(actualFill.side).toBe('BUY');
      // Entry MUST occur on active day D1 (2026-09-07), NEVER on prewarm day D0 (2026-09-04)
      expect(actualFill.effectiveTime.toISOString()).toBe(
        new Date('2026-09-07T09:40:00.000+08:00').toISOString(),
      );

      const matchingDbRow = new VirtualFillEventEntity();
      matchingDbRow.id = '1';
      matchingDbRow.alertEventId = '9001';
      matchingDbRow.securityId = 101;
      matchingDbRow.securityCode = '600000.SH';
      matchingDbRow.side = actualFill.side;
      matchingDbRow.quantity = actualFill.shares;
      matchingDbRow.price = liToYuan(actualFill.priceLi).toFixed(3);
      matchingDbRow.fees = actualFill.fees.totalFeesLi.toString();
      matchingDbRow.netAmount = actualFill.netCashDeltaLi.toString();
      matchingDbRow.tradingDay = '2026-09-07';

      const fixture = buildHydrationFixture([matchingDbRow]);
      const result = await fixture.hydration.hydrateOnStartup(fixture.snapshot);

      expect(result.hydrated).toBe(true);
      expect(result.intradayMinuteEventCount).toBe(7);
      expect(result.reconciliation).toEqual(
        expect.objectContaining({
          dbFillCount: 1,
          runtimeFillCount: 1,
          matchedCount: 1,
          mismatchCount: 0,
        }),
      );
      expect(fixture.redisService.client.hgetall).toHaveBeenCalledWith(
        fixture.expectedRedisKey,
      );

      // Verify HealthStateService exposes portfolio observability fields cleanly
      expect(fixture.health.snapshot().portfolio).toEqual(
        expect.objectContaining({
          mode: 'shadow',
          hydrated: true,
          stepCount: result.summary?.stepCount,
          fillCount: 1,
          duplicateCount: 0,
          outOfOrderCount: 0,
          activeLockoutCount: 0,
          hasPendingNextBarBatch: result.summary?.hasPendingNextBarBatch,
          reconciliationMismatchCount: 0,
          lastFailureCode: null,
        }),
      );

      // Verify unclosed 5m half-bucket (09:35..09:36) survived hydration:
      // feed 09:37..09:39 live and verify stepCount increments at 09:40!
      const stepCountBefore = fixture.host.getStats()!.stepCount;
      for (const [hhmm, price] of [
        ['09:37', 11.22],
        ['09:38', 11.25],
        ['09:39', 11.3],
      ] as const) {
        const bar = makeMinuteBarWithSecurityId({
          securityId: 101,
          securityCode: '600000.SH',
          shanghaiIso: `2026-09-08T${hhmm}:00.000+08:00`,
          open: price - 0.01,
          close: price,
          volume: '250',
        });
        await fixture.host.onMinuteCandleTrigger({
          trigger: {
            securityId: 101,
            source: 'tdx',
            period: 1,
            timestamp: bar.timestamp,
            outcome: 'sealed',
          },
          sealedBar: bar,
        });
      }
      expect(fixture.host.getStats()!.stepCount).toBe(stepCountBefore + 1);
    });

    it('emits structured ERROR log and increments health reconciliationMismatchCount when virtual_fill_events diverges', async () => {
      const mismatchedRow = new VirtualFillEventEntity();
      mismatchedRow.id = '77';
      mismatchedRow.alertEventId = '9077';
      mismatchedRow.securityId = 101;
      mismatchedRow.securityCode = '600000.SH';
      mismatchedRow.side = 'BUY';
      mismatchedRow.quantity = 999_900; // Deliberately inconsistent quantity
      mismatchedRow.price = '10.805';
      mismatchedRow.fees = '5000';
      mismatchedRow.netAmount = '-999999999';
      mismatchedRow.tradingDay = '2026-09-07';

      const fixture = buildHydrationFixture([mismatchedRow]);
      const errorSpy = jest
        .spyOn(
          (fixture.hydration as unknown as { logger: { error: jest.Mock } })
            .logger,
          'error',
        )
        .mockImplementation(() => undefined);

      const result = await fixture.hydration.hydrateOnStartup(fixture.snapshot);
      expect(result.reconciliation?.mismatchCount).toBe(1);
      expect(result.reconciliation?.mismatches[0]?.reason).toBe(
        'field_mismatch',
      );
      expect(errorSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'portfolio_hydration_reconciliation_mismatch',
          mismatchCount: 1,
        }),
        expect.any(String),
      );
      expect(fixture.health.snapshot().portfolio).toEqual(
        expect.objectContaining({
          reconciliationMismatchCount: 1,
          lastFailureCode: 'PORTFOLIO_RECONCILIATION_MISMATCH',
        }),
      );
    });

    it('executes portfolio hydration inside SignalRuntimeMutex before BullRegistrar starts queue consumption', async () => {
      const order: string[] = [];
      const mutex = new SignalRuntimeMutex();
      const origRun = mutex.run.bind(mutex);
      jest.spyOn(mutex, 'run').mockImplementation(async (op) =>
        origRun(async () => {
          order.push('mutex:enter');
          try {
            return await op();
          } finally {
            order.push('mutex:exit');
          }
        }),
      );

      const registry = {
        initialize: jest.fn(async () => {
          order.push('registry:init');
        }),
        capture: jest.fn(() => makeRegistrySnapshot([])),
        subscribe: jest.fn(() => jest.fn()),
      };
      const registrar = {
        register: jest.fn(() => {
          order.push('bull:register');
        }),
      };
      const processor = { reconcileRegistry: jest.fn() };
      const health = { recordWorkerRunning: jest.fn() };
      const portfolioHydration = {
        hydrateOnStartup: jest.fn(async () => {
          order.push('portfolio:hydrate');
        }),
      };
      const portfolioHost = {
        mode: 'on' as const,
        onRegistryUpdated: jest.fn(),
      };

      const startup = new SignalRealtimeStartupService(
        registry as never,
        registrar as never,
        processor as never,
        health as never,
        mutex,
        portfolioHydration as never,
        portfolioHost as never,
      );

      await startup.onApplicationBootstrap();

      expect(order).toEqual([
        'registry:init',
        'mutex:enter',
        'portfolio:hydrate',
        'mutex:exit',
        'bull:register',
      ]);
    });
  });

  /* ─── 3. 跨标的横截面超时 flushUpTo 定时器与清理测试 ─── */
  describe('3. Cross-section timeout flushUpTo guard & onModuleDestroy timer cleanup', () => {
    it('automatically flushes incomplete cross-section inside SignalRuntimeMutex after REALTIME_PORTFOLIO_FLUSH_GRACE_MS and cleans up on destroy', async () => {
      jest.useFakeTimers();

      const clock: SignalClock = {
        now: () => new Date('2026-09-08T09:40:00.000+08:00'),
      };
      const mutex = new SignalRuntimeMutex();
      const mutexSpy = jest.spyOn(mutex, 'run');
      const health = new HealthStateService();
      const config = new ConfigService({
        REALTIME_STRATEGY_MODE: 'shadow',
        REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 200_000,
        REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 3_000,
      });

      const host = new RealtimePortfolioHostService(
        config,
        mutex,
        health,
        makeMockSecurityRepo([
          { id: 101, code: '600000.SH' },
          { id: 102, code: '000001.SZ' },
        ]) as never,
        undefined,
        undefined,
        clock,
      );

      const snapshot = makeRegistrySnapshot([
        makeRuleDefinition({
          definitionId: 30,
          versionId: 1,
          universe: [
            { id: 101, code: '600000.SH' },
            { id: 102, code: '000001.SZ' },
          ],
          periods: [Period.FIVE_MIN],
          closeGt: 10.0,
        }),
      ]);
      const runtime = await host.assembleFromRegistry(snapshot);
      expect(runtime).not.toBeNull();
      const flushSpy = jest.spyOn(runtime!, 'flushUpTo');

      // Only 600000.SH sends 09:30..09:34; 000001.SZ stalls without even sending discarded
      for (const hhmm of ['09:30', '09:31', '09:32', '09:33', '09:34']) {
        const bar = makeMinuteBarWithSecurityId({
          securityId: 101,
          securityCode: '600000.SH',
          shanghaiIso: `2026-09-08T${hhmm}:00.000+08:00`,
          open: 10.4,
          close: 10.5,
        });
        await host.onMinuteCandleTrigger({
          trigger: {
            securityId: 101,
            source: 'tdx',
            period: 1,
            timestamp: bar.timestamp,
            outcome: 'sealed',
          },
          sealedBar: bar,
        });
      }

      expect(runtime!.getRuntimeStats().pendingBucketCount).toBe(1);
      expect(runtime!.getRuntimeStats().stepCount).toBe(0);
      expect(jest.getTimerCount()).toBe(1);

      // Before grace expiry: must NOT flush early
      await jest.advanceTimersByTimeAsync(2_999);
      expect(flushSpy).not.toHaveBeenCalled();
      expect(runtime!.getRuntimeStats().pendingBucketCount).toBe(1);

      // At 3000ms: timer fires, acquires SignalRuntimeMutex, and calls runtime.flushUpTo(09:35)
      await jest.advanceTimersByTimeAsync(1);
      expect(mutexSpy).toHaveBeenCalledTimes(1);
      expect(flushSpy).toHaveBeenCalledTimes(1);
      expect(flushSpy).toHaveBeenCalledWith(
        new Date('2026-09-08T09:35:00.000+08:00').getTime(),
      );
      expect(runtime!.getRuntimeStats().pendingBucketCount).toBe(0);
      expect(runtime!.getRuntimeStats().stepCount).toBe(1);

      // Stall next 5m bucket (09:35..09:39) -> arm timer -> call onModuleDestroy() -> verify zero leaks
      for (const hhmm of ['09:35', '09:36', '09:37', '09:38', '09:39']) {
        const bar = makeMinuteBarWithSecurityId({
          securityId: 101,
          securityCode: '600000.SH',
          shanghaiIso: `2026-09-08T${hhmm}:00.000+08:00`,
          open: 10.5,
          close: 10.6,
        });
        await host.onMinuteCandleTrigger({
          trigger: {
            securityId: 101,
            source: 'tdx',
            period: 1,
            timestamp: bar.timestamp,
            outcome: 'sealed',
          },
          sealedBar: bar,
        });
      }
      expect(runtime!.getRuntimeStats().pendingBucketCount).toBe(1);
      expect(jest.getTimerCount()).toBe(1);

      host.onModuleDestroy();
      expect(jest.getTimerCount()).toBe(0);

      await jest.advanceTimersByTimeAsync(10_000);
      expect(flushSpy).toHaveBeenCalledTimes(1);
    });

    it('disables automatic timer when REALTIME_PORTFOLIO_FLUSH_GRACE_MS=0 for deterministic replay', async () => {
      jest.useFakeTimers();

      const host = new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'shadow',
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        }),
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([
          { id: 101, code: '600000.SH' },
          { id: 102, code: '000001.SZ' },
        ]) as never,
      );

      await host.assembleFromRegistry(
        makeRegistrySnapshot([
          makeRuleDefinition({
            definitionId: 31,
            versionId: 1,
            universe: [
              { id: 101, code: '600000.SH' },
              { id: 102, code: '000001.SZ' },
            ],
            periods: [Period.FIVE_MIN],
            closeGt: 10.0,
          }),
        ]),
      );

      for (const hhmm of ['09:30', '09:31', '09:32', '09:33', '09:34']) {
        const bar = makeMinuteBarWithSecurityId({
          securityId: 101,
          securityCode: '600000.SH',
          shanghaiIso: `2026-09-08T${hhmm}:00.000+08:00`,
          open: 10.4,
          close: 10.5,
        });
        await host.onMinuteCandleTrigger({
          trigger: {
            securityId: 101,
            source: 'tdx',
            period: 1,
            timestamp: bar.timestamp,
            outcome: 'sealed',
          },
          sealedBar: bar,
        });
      }

      expect(jest.getTimerCount()).toBe(0);
      expect(host.getStats()!.pendingBucketCount).toBe(1);

      const flushed = await host.flushUpTo(
        new Date('2026-09-08T09:35:00.000+08:00').getTime(),
      );
      expect(flushed?.flushedBucketCount).toBe(1);
      expect(host.getStats()!.pendingBucketCount).toBe(0);
    });
  });

  /* ─── 4. REALTIME_STRATEGY_MODE 三模式 (off / shadow / on) 隔离测试 ─── */
  describe('4. REALTIME_STRATEGY_MODE (off / shadow / on) isolation', () => {
    it('off mode omits portfolio providers, does not initialize runtime, and keeps health.portfolio undefined', async () => {
      expect(signalPortfolioProvidersForMode('off')).toEqual([]);
      expect(signalPortfolioProvidersForMode('shadow')).toHaveLength(2);
      expect(signalPortfolioProvidersForMode('on')).toHaveLength(2);

      const health = new HealthStateService();
      expect(health.snapshot().portfolio).toBeUndefined();

      const host = new RealtimePortfolioHostService(
        new ConfigService({ REALTIME_STRATEGY_MODE: 'off' }),
        new SignalRuntimeMutex(),
        health,
      );
      const runtime = await host.assembleFromRegistry(
        makeRegistrySnapshot([
          makeRuleDefinition({
            definitionId: 40,
            versionId: 1,
            universe: [{ id: 101, code: '600000.SH' }],
            periods: [Period.ONE_MIN],
            closeGt: 10,
          }),
        ]),
      );
      expect(runtime).toBeNull();
      expect(host.getRuntime()).toBeNull();
      expect(health.snapshot().portfolio).toBeUndefined();
    });

    it('shadow mode runs RealtimePortfolioRuntime with portfolio_shadow_step audit log and 0 DB writes / 0 alert dispatches', async () => {
      process.env.REALTIME_STRATEGY_MODE = 'shadow';
      const clock: SignalClock = {
        now: () => new Date('2026-09-08T09:35:00.000+08:00'),
      };
      const health = new HealthStateService();
      const decisionSink = { onDecision: jest.fn() };
      const host = new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'shadow',
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        }),
        new SignalRuntimeMutex(),
        health,
        makeMockSecurityRepo([{ id: 101, code: '600000.SH' }]) as never,
        undefined,
        undefined,
        clock,
        decisionSink,
      );

      const auditLogSpy = jest
        .spyOn(
          (host as unknown as { logger: { log: jest.Mock } }).logger,
          'log',
        )
        .mockImplementation(() => undefined);

      const def = makeRuleDefinition({
        definitionId: 41,
        versionId: 1,
        universe: [{ id: 101, code: '600000.SH' }],
        periods: [Period.ONE_MIN],
        closeGt: 10.0,
      });
      await host.assembleFromRegistry(makeRegistrySnapshot([def]));

      const bar = makeMinuteBarWithSecurityId({
        securityId: 101,
        securityCode: '600000.SH',
        shanghaiIso: '2026-09-08T09:30:00.000+08:00',
        open: 10.4,
        close: 10.5,
      });
      const marketData = {
        resolveRealtimeObservation: jest
          .fn()
          .mockResolvedValue({ outcome: 'sealed', bar }),
      };
      const persistence = {
        persist: jest.fn(),
        publishGroupedDeliveries: jest.fn(),
      };

      const processor = new CandleFinalizedJobProcessor(
        marketData,
        host,
        () => clock.now(),
        30_000,
        'shadow',
        persistence,
      );

      const result = await processor.process(
        CANDLE_FINALIZED_JOB_NAME,
        sealedTriggerPayload(bar),
      );

      expect(result.outcome).toBe('completed');
      // Shadow mode emits 0 DB writes, 0 alert deliveries, 0 decision sink calls
      expect(result.candidates).toEqual([]);
      expect(persistence.persist).not.toHaveBeenCalled();
      expect(persistence.publishGroupedDeliveries).not.toHaveBeenCalled();
      expect(decisionSink.onDecision).not.toHaveBeenCalled();
      // Portfolio shadow runtime stepped, updated health.portfolio, and emitted structured audit log
      expect(host.getStats()!.stepCount).toBe(1);
      expect(health.snapshot().portfolio).toMatchObject({
        mode: 'shadow',
        stepCount: 1,
      });
      expect(auditLogSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'portfolio_shadow_step',
          mode: 'shadow',
          securityCode: '600000.SH',
          stepCount: 1,
        }),
        expect.any(String),
      );
    });

    it('on mode drives RealtimePortfolioRuntime and routes portfolio-approved decisions cleanly to persistence and sink', async () => {
      process.env.REALTIME_STRATEGY_MODE = 'on';
      const clock: SignalClock = {
        now: () => new Date('2026-09-08T09:35:00.000+08:00'),
      };
      const sinkOutputs: Array<
        RealtimePortfolioDecisionOutput | RealtimePortfolioFlushOutput
      > = [];
      const decisionSink: RealtimePortfolioDecisionSink = {
        onDecision: (output) => {
          sinkOutputs.push(output);
        },
      };

      const health = new HealthStateService();
      const host = new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'on',
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        }),
        new SignalRuntimeMutex(),
        health,
        makeMockSecurityRepo([{ id: 101, code: '600000.SH' }]) as never,
        undefined,
        undefined,
        clock,
        decisionSink,
      );

      const def = makeRuleDefinition({
        definitionId: 42,
        versionId: 2,
        universe: [{ id: 101, code: '600000.SH' }],
        periods: [Period.ONE_MIN],
        closeGt: 10.0,
      });
      await host.assembleFromRegistry(makeRegistrySnapshot([def]));

      const bar = makeMinuteBarWithSecurityId({
        securityId: 101,
        securityCode: '600000.SH',
        shanghaiIso: '2026-09-08T09:30:00.000+08:00',
        open: 10.4,
        close: 10.5,
      });
      const marketData = {
        resolveRealtimeObservation: jest
          .fn()
          .mockResolvedValue({ outcome: 'sealed', bar }),
      };
      const persistence = {
        persist: jest.fn(async (candidate) => ({
          outcome: 'created' as const,
          alertEventId: 601,
          candidate,
        })),
        publishGroupedDeliveries: jest.fn().mockResolvedValue(undefined),
      };

      const processor = new CandleFinalizedJobProcessor(
        marketData,
        host,
        () => clock.now(),
        30_000,
        'on',
        persistence,
      );

      const result = await processor.process(
        CANDLE_FINALIZED_JOB_NAME,
        sealedTriggerPayload(bar),
      );

      expect(result.outcome).toBe('completed');
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0]).toMatchObject({
        definitionId: 42,
        versionId: 2,
        securityId: 101,
        signalKind: 'entry',
      });
      expect(persistence.persist).toHaveBeenCalledTimes(1);
      expect(persistence.publishGroupedDeliveries).toHaveBeenCalledTimes(1);
      expect(sinkOutputs).toHaveLength(1);
      expect(sinkOutputs[0].mode).toBe('on');
      expect(health.snapshot().portfolio).toMatchObject({
        mode: 'on',
        stepCount: 1,
      });
      expect(processor.diagnostics().lastOutcome).toBe('evaluated_matched');
    });
  });

  /* ─── 6. 注入式 SignalClock 确定性测试 ─── */
  describe('6. Injectable SignalClock determinism', () => {
    it('strictly derives trading day, Redis key, activeFromEffectiveMs, and health timestamps from injected SignalClock instead of host wall clock', async () => {
      // Fixed historical Tuesday far away from host wall clock
      const fixedNow = new Date('2025-03-11T10:05:00.000+08:00');
      const customClock: SignalClock = { now: () => fixedNow };

      const redisKeysQueried: string[] = [];
      const vfeFilterCalls: Array<Record<string, unknown>> = [];

      const moduleRef = await Test.createTestingModule({
        providers: [
          {
            provide: ConfigService,
            useValue: new ConfigService({
              REALTIME_STRATEGY_MODE: 'shadow',
              REALTIME_PORTFOLIO_HYDRATION_LOOKBACK_DAYS: 3,
              REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
            }),
          },
          { provide: SIGNAL_CLOCK, useValue: customClock },
          SignalRuntimeMutex,
          HealthStateService,
          {
            provide: 'SecurityRepository',
            useValue: makeMockSecurityRepo([
              { id: 201, code: '510300.SH', name: 'ETF300' },
            ]),
          },
          {
            provide: 'KRepository',
            useValue: makeMockKRepo([]),
          },
          {
            provide: 'VirtualFillEventEntityRepository',
            useValue: makeMockVirtualFillRepo([], vfeFilterCalls),
          },
          {
            provide: 'SignalRealtimeRedisService',
            useValue: {
              client: {
                hgetall: jest.fn(async (key: string) => {
                  redisKeysQueried.push(key);
                  return {};
                }),
              },
            },
          },
          {
            provide: RealtimePortfolioHostService,
            inject: [
              ConfigService,
              SignalRuntimeMutex,
              HealthStateService,
              'SecurityRepository',
              SIGNAL_CLOCK,
            ],
            useFactory: (
              cfg: ConfigService,
              mutex: SignalRuntimeMutex,
              health: HealthStateService,
              secRepo: unknown,
              clock: SignalClock,
            ) =>
              new RealtimePortfolioHostService(
                cfg,
                mutex,
                health,
                secRepo as never,
                undefined,
                undefined,
                clock,
              ),
          },
          {
            provide: PortfolioHydrationService,
            inject: [
              ConfigService,
              RealtimePortfolioHostService,
              'KRepository',
              'VirtualFillEventEntityRepository',
              'SignalRealtimeRedisService',
              SIGNAL_CLOCK,
            ],
            useFactory: (
              cfg: ConfigService,
              host: RealtimePortfolioHostService,
              kRepo: unknown,
              vfeRepo: unknown,
              redis: unknown,
              clock: SignalClock,
            ) =>
              new PortfolioHydrationService(
                cfg,
                host,
                kRepo as never,
                vfeRepo as never,
                redis as never,
                clock,
              ),
          },
        ],
      }).compile();

      const hydration = moduleRef.get(PortfolioHydrationService);
      const health = moduleRef.get(HealthStateService);

      const snapshot = makeRegistrySnapshot([
        makeRuleDefinition({
          definitionId: 60,
          versionId: 1,
          universe: [{ id: 201, code: '510300.SH' }],
          periods: [Period.DAY],
          closeGt: 3.5,
        }),
      ]);

      const result = await hydration.hydrateOnStartup(snapshot);

      // Tuesday 2025-03-11 with lookback=3 trading days -> Fri 2025-03-07, Mon 2025-03-10, Tue 2025-03-11
      expect(result.tradingDay).toBe('2025-03-11');
      expect(result.activeFromTradingDay).toBe('2025-03-07');
      expect(result.activeFromEffectiveMs).toBe(
        new Date('2025-03-07T00:00:00.000+08:00').getTime(),
      );
      expect(redisKeysQueried).toEqual([
        closedCandleKey('20250311', 'tdx', 201),
      ]);
      expect(vfeFilterCalls).toEqual([
        {
          portfolioId: 'default',
          activeFromTradingDay: '2025-03-07',
          currentTradingDay: '2025-03-11',
        },
      ]);
      expect(health.snapshot().portfolio?.lastHydratedAt).toBe(
        fixedNow.toISOString(),
      );

      // Direct unit check: weekend clock (Sat 2025-03-08) skips weekend cleanly
      const weekendWindow = resolveActiveFromWindow(
        new Date('2025-03-08T12:00:00.000+08:00'),
        2,
        [],
        [],
      );
      expect(weekendWindow.activeFromTradingDay).toBe('2025-03-06');

      await moduleRef.close();
    });
  });

  /* ─── 7. S3-C 组合结构化告警落库、确定性幂等键与防重复派发 ─── */
  describe('7. S3-C structured PortfolioAlertPayloadV1 persistence, deterministic dedupe_key, and restart dedup', () => {
    it('persists BUY_INTENT, BUY_FILL, RISK_EXIT, and SELL_FILL with PortfolioAlertPayloadV1 & deterministic dedupe_key and skips deliver.fanout on ER_DUP_ENTRY', async () => {
      const db = createInMemorySignalDb();
      const publishGroup = jest.fn().mockResolvedValue(undefined);
      const persistence = new LiveStrategyPersistenceService(
        db.dataSource as never,
        { publishGroup },
      );

      let now = new Date('2026-09-08T09:45:00.000+08:00');
      const clock: SignalClock = { now: () => new Date(now.getTime()) };
      const host = new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'on',
          REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 200_000,
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        }),
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([
          { id: 101, code: '600000.SH', name: 'BankA' },
        ]) as never,
        undefined,
        persistence,
        clock,
      );

      const flow = {
        id: 'ext_price_defense',
        name: 'open_price_defense',
        type: 'EXTRACTOR' as const,
        pluginId: 'plugin.exit.price-defense',
        params: { stopLossRatio: -0.05 },
        exportAttributeKey: 'test.priceDefenseMeta',
        next: {
          id: 'guard_buy',
          name: 'buy_guard',
          type: 'GUARD' as const,
          pluginId: 'plugin.legacy.rule-dsl',
          params: {
            rule: { field: 'k.close', operator: 'gt', value: 10.4 },
            signalKind: 'entry',
          },
          requiredAction: 'BUY' as const,
          onPass: {
            id: 'term_buy',
            type: 'TERMINAL' as const,
            action: 'BUY' as const,
            signalTag: 'TEST_BUY',
            reason: 'rule_buy_matched',
          },
          onFail: {
            id: 'term_abort',
            type: 'TERMINAL' as const,
            action: 'ABORT' as const,
            reason: 'no_signal',
          },
        },
      };

      const def: SignalRegistryDefinition = Object.freeze({
        definitionId: 77,
        versionId: 3,
        signalKind: StrategySignalKind.ENTRY,
        targetUniverse: Object.freeze(['600000.SH']),
        securityIds: new Set([101]),
        periods: Object.freeze([Period.FIVE_MIN]),
        sources: Object.freeze([DataSource.TDX]),
        executionPlan: Object.freeze({
          kind: 'decision_flow' as const,
          flow,
          signalKind: StrategySignalKind.ENTRY,
          requiredBarCount: 1,
          contextRequirements: Object.freeze({}),
          sourceKind: 'decision_flow' as const,
        }),
        ruleSnapshot: Object.freeze({ kind: 's3c_test' }),
      });

      await host.assembleFromRegistry(makeRegistrySnapshot([def]));

      const feed5mSlot = async (
        day: string,
        minutes: readonly string[],
        open: number,
        close: number,
      ) => {
        const barsByKey = new Map<string, StrategyBar>();
        for (let i = 0; i < minutes.length; i += 1) {
          const hhmm = minutes[i];
          const barOpen = i === 0 ? open : close;
          const barClose = close;
          const bar = makeMinuteBarWithSecurityId({
            securityId: 101,
            securityCode: '600000.SH',
            shanghaiIso: `${day}T${hhmm}:00.000+08:00`,
            open: barOpen,
            close: barClose,
          });
          barsByKey.set(`${bar.securityId}:${bar.timestamp.getTime()}`, bar);
          now = new Date(bar.timestamp.getTime() + 60_000);
          const output = await host.onMinuteCandleTrigger({
            trigger: {
              securityId: 101,
              source: 'tdx',
              period: 1,
              timestamp: bar.timestamp,
              outcome: 'sealed',
            },
            sealedBar: bar,
          });
          if (output && output.candidates.length > 0) {
            const results = await persistence.persistBatch(output.candidates);
            const created = results.filter((r) => r.alertEventId !== null);
            if (created.length > 0) {
              await persistence.publishGroupedDeliveries(created);
            }
          }
        }
      };

      // Day 1: 09:35 BUY_INTENT (close=10.50 > 10.40) -> 09:40 BUY_FILL (open=10.20, close=10.20) -> 15:00 close
      await feed5mSlot(
        '2026-09-08',
        ['09:30', '09:31', '09:32', '09:33', '09:34'],
        10.45,
        10.5,
      );
      await feed5mSlot(
        '2026-09-08',
        ['09:35', '09:36', '09:37', '09:38', '09:39'],
        10.2,
        10.2,
      );
      await feed5mSlot(
        '2026-09-08',
        ['14:55', '14:56', '14:57', '14:58', '14:59'],
        10.2,
        10.2,
      );

      // Day 2: 09:35 drops to 9.50 (< -5% stop) -> RISK_EXIT -> 09:40 SELL_FILL (open=9.45)
      await feed5mSlot(
        '2026-09-09',
        ['09:30', '09:31', '09:32', '09:33', '09:34'],
        9.6,
        9.5,
      );
      await feed5mSlot(
        '2026-09-09',
        ['09:35', '09:36', '09:37', '09:38', '09:39'],
        9.45,
        9.6,
      );

      expect(db.signals.map((s) => s.signalType)).toEqual([
        PORTFOLIO_SIGNAL_TYPE_BUY_INTENT,
        PORTFOLIO_SIGNAL_TYPE_BUY_FILL,
        PORTFOLIO_SIGNAL_TYPE_RISK_EXIT,
        PORTFOLIO_SIGNAL_TYPE_SELL_FILL,
      ]);

      // Every signal must embed a valid PortfolioAlertPayloadV1 and deterministic dedupe_key
      const decodedPayloads = db.signals.map((sig) =>
        decodePortfolioAlertPayloadV1(sig.contextSnapshot?.portfolioAlert),
      );
      expect(decodedPayloads.every((p) => p !== null)).toBe(true);
      expect(decodedPayloads.map((p) => p!.eventCategory)).toEqual([
        'BUY_INTENT',
        'BUY_FILL',
        'RISK_EXIT',
        'SELL_FILL',
      ]);

      // Verify exact deterministic dedupe_key format & values
      const expectedKeys = decodedPayloads.map((p) =>
        buildPortfolioAlertDedupeKeyV1({
          definitionId: 77,
          versionId: 3,
          securityId: 101,
          period: p!.period,
          tickKind: p!.tickKind,
          eventCategory: p!.eventCategory,
          side: p!.fill?.side ?? p!.intent?.side ?? 'SELL',
          effectiveMs: Date.parse(p!.effectiveTime),
          ordinal: 0,
        }),
      );
      expect(db.alerts.map((a) => a.dedupeKey)).toEqual(expectedKeys);

      // Verify BUY_FILL & SELL_FILL carry exact integer-li fill amounts & account snapshots
      const buyFillPayload = decodedPayloads[1]!;
      expect(buyFillPayload.portfolioId).toBe('default');
      expect(BigInt(buyFillPayload.fill!.netAmountLi)).toBeLessThan(0n);
      expect(buyFillPayload.accountSnapshot!.positionShares).toBe(
        buyFillPayload.fill!.quantity,
      );
      // BUY_FILL 携带账本快照中的入场锚点，且经 decodePortfolioAlertPayloadV1 通过（上方断言）
      expect(buyFillPayload.fill!.entryAnchors).toBeDefined();
      expect(buyFillPayload.fill!.entryAnchors).toMatchObject({
        schemaVersion: 1,
        signalAnchorPriceLi: expect.any(String),
        originPluginId: expect.any(String),
      });
      const riskExitPayload = decodedPayloads[2]!;
      expect(riskExitPayload.riskExit?.urgentRiskCut).toBe(true);
      expect(riskExitPayload.riskExit?.lockoutReason).toBe(
        'same_day_exit_lockout',
      );
      const sellFillPayload = decodedPayloads[3]!;
      expect(BigInt(sellFillPayload.fill!.netAmountLi)).toBeGreaterThan(0n);
      expect(sellFillPayload.accountSnapshot!.positionShares).toBe(0);

      // Simulate restart replay re-persisting the exact same structured candidates ->
      // ER_DUP_ENTRY must skip silently and trigger ZERO extra deliver.fanout dispatches!
      const publishCallsBeforeDup = publishGroup.mock.calls.length;
      const duplicateResults = await persistence.persistBatch(
        db.signals.map((sig, idx) => ({
          definitionId: sig.strategyDefinitionId,
          versionId: sig.strategyVersionId,
          securityId: sig.securityId,
          source: 'tdx' as const,
          period: sig.period,
          signalKind: sig.signalKind,
          signalTime: sig.signalTime,
          triggerPrice: Number(sig.contextSnapshot.triggerPrice ?? 10),
          pivotTime: null,
          pivotPrice: null,
          signalType: sig.signalType,
          barType: 'complete' as const,
          decisionTrace: sig.decisionTrace ?? null,
          contextSnapshot: sig.contextSnapshot,
          ruleSnapshot: sig.ruleSnapshot,
          dedupeKey: db.alerts[idx].dedupeKey,
        })),
      );
      expect(
        duplicateResults.every(
          (r) => r.outcome === 'duplicate_skipped' && r.alertEventId === null,
        ),
      ).toBe(true);
      await persistence.publishGroupedDeliveries(duplicateResults);
      expect(publishGroup).toHaveBeenCalledTimes(publishCallsBeforeDup);
    });

    it('never persists signals or dispatches alerts during PortfolioHydrationService startup hydration even in mode=on', async () => {
      const persistence = {
        persist: jest.fn(),
        persistBatch: jest.fn(),
        publishGroupedDeliveries: jest.fn(),
      };
      const decisionSink = { onDecision: jest.fn() };
      const clock: SignalClock = {
        now: () => new Date('2026-09-08T09:37:00.000+08:00'),
      };
      const config = new ConfigService({
        REALTIME_STRATEGY_MODE: 'on',
        REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 100_000,
        REALTIME_PORTFOLIO_HYDRATION_LOOKBACK_DAYS: 2,
        REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
      });
      const host = new RealtimePortfolioHostService(
        config,
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([{ id: 101, code: '600000.SH' }]) as never,
        undefined,
        persistence,
        clock,
        decisionSink,
      );
      const kRows: K[] = [
        makeKEntity({
          id: 1,
          securityId: 101,
          source: DataSource.TDX,
          period: Period.FIVE_MIN,
          shanghaiIso: '2026-09-07T09:35:00.000+08:00',
          open: 10.5,
          close: 10.7,
        }),
        makeKEntity({
          id: 2,
          securityId: 101,
          source: DataSource.TDX,
          period: Period.FIVE_MIN,
          shanghaiIso: '2026-09-07T09:40:00.000+08:00',
          open: 10.8,
          close: 10.85,
        }),
      ];
      const hydration = new PortfolioHydrationService(
        config,
        host,
        makeMockKRepo(kRows) as never,
        makeMockVirtualFillRepo([]) as never,
        { client: { hgetall: jest.fn().mockResolvedValue({}) } } as never,
        clock,
      );

      const result = await hydration.hydrateOnStartup(
        makeRegistrySnapshot([
          makeRuleDefinition({
            definitionId: 88,
            versionId: 1,
            universe: [{ id: 101, code: '600000.SH' }],
            periods: [Period.FIVE_MIN],
            closeGt: 10.5,
          }),
        ]),
      );

      expect(result.hydrated).toBe(true);
      expect(result.summary?.fillCount).toBe(1);
      // Hydration must NEVER persist signals/alerts or call decision sink
      expect(persistence.persist).not.toHaveBeenCalled();
      expect(persistence.persistBatch).not.toHaveBeenCalled();
      expect(persistence.publishGroupedDeliveries).not.toHaveBeenCalled();
      expect(decisionSink.onDecision).not.toHaveBeenCalled();
    });
  });

  describe('Generic external portfolio assembly (S3-04A)', () => {
    function makePortfolioAssemblyDefinition(params: {
      readonly definitionId: number;
      readonly versionId: number;
      readonly assemblyId: string;
      readonly options?: Readonly<Record<string, unknown>>;
      readonly universe: ReadonlyArray<{
        readonly id: number;
        readonly code: string;
      }>;
      readonly periods?: readonly Period[];
    }): SignalRegistryDefinition {
      const rule: Record<string, unknown> = {
        portfolioAssemblyId: params.assemblyId,
        ...(params.options ? { options: params.options } : {}),
      };
      return Object.freeze({
        definitionId: params.definitionId,
        versionId: params.versionId,
        signalKind: StrategySignalKind.ENTRY,
        targetUniverse: Object.freeze(params.universe.map((u) => u.code)),
        securityIds: new Set(params.universe.map((u) => u.id)),
        periods: Object.freeze([...(params.periods ?? [Period.DAY])]),
        sources: Object.freeze([DataSource.TDX]),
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
          portfolioAssembly: Object.freeze({
            assemblyId: params.assemblyId,
            ...(params.options ? { options: params.options } : {}),
          }),
        }),
        ruleSnapshot: Object.freeze(rule),
      });
    }

    it('assembles multi-leg portfolio (timeSeries + prewarmed crossSectional + custom arbiter + strategy rebalancer), hydrates prewarm, and emits live candidates', async () => {
      const codeA = '510300.SH';
      const codeB = '511010.SH';
      const ctxCode = '000001.SH';

      const prewarmedSlices: number[] = [];
      const exitPrewarmedEvents: string[] = [];
      let capturedRequestPrimitives: readonly string[] = [];
      let capturedInitialCashLi: bigint | undefined;
      let capturedT0Codes: readonly string[] = [];

      const assemblySpy = jest
        .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
        .mockImplementation((req) => {
          capturedRequestPrimitives = Object.keys(req.primitives).sort();
          capturedInitialCashLi = req.runtimeOptions?.initialCashLi as
            | bigint
            | undefined;
          capturedT0Codes = (req.runtimeOptions?.t0SecurityCodes ??
            []) as readonly string[];

          const LedgerCtor = req.primitives
            .PortfolioLedger as typeof PortfolioLedger;
          const BrokerCtor = req.primitives
            .MultiAssetBroker as typeof MultiAssetBroker;
          const LockoutCtor = req.primitives
            .InMemoryRiskLockoutRegistry as typeof InMemoryRiskLockoutRegistry;
          const ExitStoreCtor = req.primitives
            .InMemoryExitStateStore as typeof InMemoryExitStateStore;
          const EventOptCtor = req.primitives
            .PassThroughEventOptimizer as typeof PassThroughEventOptimizer;
          const CsOptCtor = req.primitives
            .CrossSectionalWeightOptimizer as typeof CrossSectionalWeightOptimizer;
          const DiffRebalCtor = req.primitives
            .TargetWeightDiffRebalancer as typeof TargetWeightDiffRebalancer;
          const AllocatorCtor = req.primitives
            .PriorityCappedAllocator as typeof PriorityCappedAllocator;

          const ledger = new LedgerCtor({
            cashPoolMode: 'SHARED_POOL',
            initialCashLi: capturedInitialCashLi!,
            strategyIds: ['leg_ts', 'leg_cs'],
            t0SecurityCodes: [codeB, ...capturedT0Codes],
          });
          const broker = new BrokerCtor({
            executionMode: 'next_bar_open',
            slippageRatio: 0,
            lotSize: 100,
            feeEnabled: false,
          });
          const customArbiter: StrategyBudgetArbiter = {
            preemptionMode: 'FREEZE_NEW_ONLY',
            arbitrate(input) {
              const out = new Map<string, StrategyBudgetDirective>();
              for (const strategyId of input.alphaIntentsByStrategy.keys()) {
                out.set(strategyId, {
                  strategyId,
                  maxBudgetRatio: strategyId === 'leg_ts' ? 0.5 : 0.4,
                  allowNewEntries: true,
                  forceLiquidateNonLocked: false,
                  preemptionMode: 'FREEZE_NEW_ONLY',
                  reason: 'synthetic_custom_arbiter',
                });
              }
              return out;
            },
          };

          const legTsExitPlugin = {
            id: 'plugin.test.leg_ts.exit',
            onPrewarmBar(
              strategyId: string,
              securityCode: string,
              _bar: unknown,
              period: number,
            ) {
              exitPrewarmedEvents.push(
                `${strategyId}:${securityCode}:${period}`,
              );
            },
            evaluateExit({
              slice,
              position,
            }: {
              slice: {
                effectiveTime: Date;
                barsBySecurity: ReadonlyMap<string, StrategyBar>;
              };
              position: {
                strategyId: string;
                securityCode: string;
                lifecycleState: string;
                logicalShares: number;
              };
            }) {
              if (
                position.lifecycleState !== 'OPENED' ||
                position.logicalShares <= 0
              ) {
                return {};
              }
              const bar = slice.barsBySecurity.get(position.securityCode);
              if (!bar || bar.close >= 3.8) {
                return {};
              }
              return {
                overrideIntent: Object.freeze({
                  strategyId: position.strategyId,
                  securityCode: position.securityCode,
                  effectiveTime: new Date(slice.effectiveTime.getTime()),
                  source: 'RISK_EXIT' as const,
                  mode: 'EVENT' as const,
                  targetWeight: 0,
                  priorityScore: 1_000_000,
                  urgentRiskCut: true,
                  originPluginId: 'plugin.test.leg_ts.exit',
                  reason: 'HARD_STOP_5M',
                }),
              };
            },
          };

          return {
            engineOptions: {
              strategies: [
                {
                  strategyId: 'leg_ts',
                  schedule: {
                    strategyId: 'leg_ts',
                    decisionTicks: ['MARKET_CLOSE_1500'],
                    exitTicks: ['BAR_CLOSE_5M', 'MARKET_CLOSE_1500'],
                  },
                  universeCodes: [codeA],
                  timeSeriesPlugins: [
                    {
                      plugin: {
                        id: 'plugin.test.leg_ts.alpha',
                        name: 'Synthetic TS Alpha',
                        category: 'TECHNICAL',
                        version: '1.0.0',
                        description: 'Buy on close >= 4.0',
                        evaluate: async () => ({
                          action: 'BUY',
                          reason: 'ts_breakout',
                        }),
                      },
                    },
                  ],
                  optimizer: new EventOptCtor(),
                  rebalancer: new AllocatorCtor({
                    lotSize: 100,
                    feeEnabled: false,
                    slippageRatio: 0,
                  }),
                  exitPlugins: [legTsExitPlugin],
                },
                {
                  strategyId: 'leg_cs',
                  schedule: {
                    strategyId: 'leg_cs',
                    decisionTicks: ['MARKET_CLOSE_1500'],
                    exitTicks: ['MARKET_CLOSE_1500'],
                  },
                  universeCodes: [codeB],
                  crossSectionalPlugin: {
                    id: 'plugin.test.leg_cs.alpha',
                    prewarmSlice: (slice: PanelSlice) => {
                      prewarmedSlices.push(slice.effectiveTime.getTime());
                    },
                    evaluate: ({ slice }: { slice: PanelSlice }) => {
                      const barB = slice.barsBySecurity.get(codeB);
                      if (!barB || prewarmedSlices.length === 0) {
                        return [];
                      }
                      // Weight=0 sell intent on day 3 (without entryAnchors) tests lastPriceLi fallback
                      const targetWeight = barB.close < 100 ? 0 : 0.3;
                      return [
                        {
                          strategyId: 'leg_cs',
                          securityCode: codeB,
                          effectiveTime: slice.effectiveTime,
                          source: 'ALPHA',
                          mode: 'WEIGHT',
                          targetWeight,
                          priorityScore: 80,
                          reason:
                            targetWeight > 0 ? 'cs_rotate_in' : 'cs_rotate_out',
                        },
                      ];
                    },
                  },
                  optimizer: new CsOptCtor({ topK: 1 }),
                  rebalancer: new DiffRebalCtor({
                    lotSize: 100,
                    feeEnabled: false,
                    slippageRatio: 0,
                  }),
                },
              ],
              ledger,
              broker,
              arbiter: customArbiter,
              lockoutRegistry: new LockoutCtor(),
              exitStateStore: new ExitStoreCtor(),
              executionMode: 'next_bar_open',
            },
            t0SecurityCodes: [codeB],
            externalContextTargets: [
              { securityCode: ctxCode, period: 1440, windowBudget: 240 },
            ],
            tradableWindowBudgets: { 1440: 180, 5: 130 },
            exitPrewarmBindings: [
              {
                strategyId: 'leg_ts',
                universeCodes: [codeA],
                plugin: legTsExitPlugin,
              },
            ],
          };
        });

      try {
        const config = new ConfigService({
          REALTIME_STRATEGY_MODE: 'on',
          REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 200_000,
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
          REALTIME_PORTFOLIO_T0_SECURITY_CODES: '518880.SH',
        });
        const host = new RealtimePortfolioHostService(
          config,
          new SignalRuntimeMutex(),
          new HealthStateService(),
          makeMockSecurityRepo([
            { id: 201, code: codeA },
            { id: 202, code: codeB },
            { id: 203, code: ctxCode },
          ]) as never,
          undefined,
          undefined,
          { now: () => new Date('2026-09-03T15:02:00.000+08:00') },
        );

        const def = makePortfolioAssemblyDefinition({
          definitionId: 91,
          versionId: 3,
          assemblyId: 'synthetic.multi_leg.v1',
          options: { versionTag: 'test' },
          universe: [
            { id: 201, code: codeA },
            { id: 202, code: codeB },
          ],
        });

        const runtime = await host.assembleFromRegistry(
          makeRegistrySnapshot([def]),
        );
        expect(runtime).not.toBeNull();
        expect(assemblySpy).toHaveBeenCalledTimes(1);
        expect(capturedRequestPrimitives).toEqual([
          'CrossSectionalWeightOptimizer',
          'InMemoryExitStateStore',
          'InMemoryRiskLockoutRegistry',
          'MultiAssetBroker',
          'PassThroughEventOptimizer',
          'PortfolioLedger',
          'PriorityCappedAllocator',
          'TargetWeightDiffRebalancer',
        ]);
        expect(capturedInitialCashLi).toBe(200_000_000n);
        expect(capturedT0Codes).toEqual(['518880.SH']);

        const streamSpecs = host.getHydrationStreamSpecs();
        expect(
          streamSpecs.find((s) => s.securityCode === codeA && s.period === 1440)
            ?.windowBudget,
        ).toBe(180);
        expect(
          streamSpecs.find((s) => s.securityCode === codeA && s.period === 5)
            ?.windowBudget,
        ).toBe(130);
        expect(
          streamSpecs.find(
            (s) => s.securityCode === ctxCode && s.period === 1440,
          )?.windowBudget,
        ).toBe(240);

        const makeDailyEv = (
          code: string,
          day: string,
          open: number,
          close: number,
        ) => {
          const ts = new Date(`${day}T00:00:00.000+08:00`);
          const eff = new Date(`${day}T15:01:00.000+08:00`).getTime();
          return {
            securityCode: code,
            period: 1440,
            barTimestampMs: ts.getTime(),
            effectiveMs: eff,
            bar: {
              securityCode: code,
              source: 'tdx' as const,
              period: 1440,
              timestamp: ts,
              open,
              high: Math.max(open, close),
              low: Math.min(open, close),
              close,
              volume: '10000',
              amount: String(Math.round(close * 10_000)),
              type: 'complete' as const,
            },
          };
        };

        // Hydrate: day 1 prewarm (< activeFrom), day 2 active (triggers buys queued for day 3 open)
        const d1A = makeDailyEv(codeA, '2026-09-01', 4.0, 4.0);
        const d1B = makeDailyEv(codeB, '2026-09-01', 100.0, 100.5);
        const d1Ctx = makeDailyEv(ctxCode, '2026-09-01', 3000, 3010);

        const d2A = makeDailyEv(codeA, '2026-09-02', 4.05, 4.1);
        const d2B = makeDailyEv(codeB, '2026-09-02', 100.5, 101.0);
        const d2Ctx = makeDailyEv(ctxCode, '2026-09-02', 3010, 3020);

        const hydrateSummary = await host.hydrateRuntime({
          activeFromEffectiveMs: d2A.effectiveMs,
          historicalEvents: [d1Ctx, d1A, d1B, d2Ctx, d2A, d2B],
        });

        expect(prewarmedSlices).toEqual([d1A.effectiveMs]);
        expect(exitPrewarmedEvents).toEqual([`leg_ts:${codeA}:1440`]);
        expect(hydrateSummary?.stepCount).toBe(1);
        expect(hydrateSummary?.fillCount).toBe(0);
        expect(hydrateSummary?.hasPendingNextBarBatch).toBe(true);

        // Live day 3 15:00 terminal 1m bars close 5m + 1440m:
        // - pending day 2 buys fill at day 3 open (BUY_FILL for both legs)
        // - codeA drops to 3.70 -> leg_ts exitPlugin triggers RISK_EXIT with exitKind='HARD_STOP_5M' & triggerPrice=3.70
        // - codeB drops to 99.0 -> leg_cs emits weight=0 SELL_INTENT (no entryAnchors) -> triggerPrice falls back to lastPriceLi (99.0)
        const d3MinCtx = makeMinuteBarWithSecurityId({
          securityId: 203,
          securityCode: ctxCode,
          shanghaiIso: '2026-09-03T15:00:00.000+08:00',
          open: 3020,
          close: 3000,
        });
        const d3MinA = makeMinuteBarWithSecurityId({
          securityId: 201,
          securityCode: codeA,
          shanghaiIso: '2026-09-03T15:00:00.000+08:00',
          open: 4.1,
          close: 3.7,
        });
        const d3MinB = makeMinuteBarWithSecurityId({
          securityId: 202,
          securityCode: codeB,
          shanghaiIso: '2026-09-03T15:00:00.000+08:00',
          open: 101.0,
          close: 99.0,
        });

        await host.onMinuteCandleTrigger({
          trigger: {
            securityId: 203,
            source: 'tdx',
            period: 1,
            timestamp: d3MinCtx.timestamp,
            outcome: 'sealed',
          },
          sealedBar: d3MinCtx,
        });
        const outA = await host.onMinuteCandleTrigger({
          trigger: {
            securityId: 201,
            source: 'tdx',
            period: 1,
            timestamp: d3MinA.timestamp,
            outcome: 'sealed',
          },
          sealedBar: d3MinA,
        });
        const outB = await host.onMinuteCandleTrigger({
          trigger: {
            securityId: 202,
            source: 'tdx',
            period: 1,
            timestamp: d3MinB.timestamp,
            outcome: 'sealed',
          },
          sealedBar: d3MinB,
        });

        const liveFills = [...(outA?.fills ?? []), ...(outB?.fills ?? [])];
        const liveCandidates = [
          ...(outA?.candidates ?? []),
          ...(outB?.candidates ?? []),
        ];

        expect(liveFills.filter((f) => f.side === 'BUY')).toHaveLength(2);
        expect(host.getAllFills().filter((f) => f.side === 'BUY')).toHaveLength(
          2,
        );

        const buyFillCandidates = liveCandidates.filter(
          (c) => c.signalType === PORTFOLIO_SIGNAL_TYPE_BUY_FILL,
        );
        expect(buyFillCandidates).toHaveLength(2);
        expect(
          buyFillCandidates.every(
            (c) => c.definitionId === 91 && c.versionId === 3,
          ),
        ).toBe(true);

        const riskExitCandidate = liveCandidates.find(
          (c) => c.signalType === PORTFOLIO_SIGNAL_TYPE_RISK_EXIT,
        );
        expect(riskExitCandidate).toBeDefined();
        expect(riskExitCandidate?.triggerPrice).toBeCloseTo(3.7, 4);
        const riskAlert = decodePortfolioAlertPayloadV1(
          riskExitCandidate?.contextSnapshot.portfolioAlert,
        );
        expect(riskAlert?.riskExit?.exitKind).toBe('HARD_STOP_5M');

        const sellIntentCandidate = liveCandidates.find(
          (c) =>
            c.securityId === 202 && c.signalType === 'PORTFOLIO_SELL_INTENT',
        );
        expect(sellIntentCandidate).toBeDefined();
        // Falls back to ledgerSnapshot.physicalPositions.get(codeB).lastPriceLi (101.0) instead of 0
        expect(sellIntentCandidate?.triggerPrice).toBeGreaterThan(0);
        expect(sellIntentCandidate?.triggerPrice).toBeCloseTo(101.0, 4);
      } finally {
        assemblySpy.mockRestore();
      }
    });

    it('fails fast when external portfolio assembly cannot be resolved or conflicts with other active definitions', async () => {
      const config = new ConfigService({
        REALTIME_STRATEGY_MODE: 'on',
        REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 100_000,
        REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
      });
      const host = new RealtimePortfolioHostService(
        config,
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([{ id: 301, code: '510300.SH' }]) as never,
      );

      const assemblyDef = makePortfolioAssemblyDefinition({
        definitionId: 92,
        versionId: 1,
        assemblyId: 'synthetic.missing.v1',
        universe: [{ id: 301, code: '510300.SH' }],
      });

      const nullSpy = jest
        .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
        .mockReturnValue(null);
      try {
        await expect(
          host.assembleFromRegistry(makeRegistrySnapshot([assemblyDef])),
        ).rejects.toThrow(/synthetic\.missing\.v1/);
      } finally {
        nullSpy.mockRestore();
      }

      const regularDef = makeRuleDefinition({
        definitionId: 93,
        versionId: 1,
        universe: [{ id: 301, code: '510300.SH' }],
        periods: [Period.DAY],
        closeGt: 10,
      });
      await expect(
        host.assembleFromRegistry(
          makeRegistrySnapshot([assemblyDef, regularDef]),
        ),
      ).rejects.toThrow(/single exclusive enabled strategy definition/);
    });

    it('filters zero-order WEIGHT intents, classifies positive-weight trims as SELL_INTENT, and resolves bar-close triggerPrice on empty-position entry', async () => {
      const code = '510300.SH';
      const targetWeightsByDay: Record<string, number> = {
        '2026-09-01': 0, // empty position, targetWeight=0 -> 0 planned orders -> 0 intents
        '2026-09-02': 0.4, // empty position, new entry -> BUY_INTENT (triggerPrice=10.0)
        '2026-09-03': 0.41, // fills 0.40 at open; +1% within 5% tolerance -> 0 planned orders -> 0 intents
        '2026-09-04': 0.2, // trims 0.40 -> 0.20 (positive targetWeight!) -> SELL_INTENT (NOT BUY_INTENT)
      };

      const assemblySpy = jest
        .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
        .mockImplementation((req) => {
          const LedgerCtor = req.primitives
            .PortfolioLedger as typeof PortfolioLedger;
          const BrokerCtor = req.primitives
            .MultiAssetBroker as typeof MultiAssetBroker;
          const DiffRebalCtor = req.primitives
            .TargetWeightDiffRebalancer as typeof TargetWeightDiffRebalancer;

          return {
            engineOptions: {
              strategies: [
                {
                  strategyId: 'leg_weight',
                  schedule: {
                    strategyId: 'leg_weight',
                    decisionTicks: ['MARKET_CLOSE_1500'],
                    exitTicks: ['MARKET_CLOSE_1500'],
                  },
                  universeCodes: [code],
                  crossSectionalPlugin: {
                    id: 'plugin.test.weight_only',
                    evaluate: ({ slice }: { slice: PanelSlice }) => {
                      const day = slice.effectiveTime
                        .toISOString()
                        .slice(0, 10);
                      const weight = targetWeightsByDay[day];
                      if (weight === undefined) return [];
                      return [
                        {
                          strategyId: 'leg_weight',
                          securityCode: code,
                          effectiveTime: slice.effectiveTime,
                          source: 'ALPHA',
                          mode: 'WEIGHT',
                          targetWeight: weight,
                          priorityScore: 100,
                          reason: `weight_${weight}`,
                        },
                      ];
                    },
                  },
                  optimizer: {
                    optimize: (input: PortfolioOptimizerInput) =>
                      input.alphaIntents.map((i) => ({
                        strategyId: input.strategyId,
                        securityCode: i.securityCode,
                        mode: 'WEIGHT' as const,
                        targetWeight: i.targetWeight ?? 0,
                        priorityScore: i.priorityScore ?? 100,
                        reason: i.reason,
                      })),
                  },
                  rebalancer: new DiffRebalCtor({
                    lotSize: 100,
                    feeEnabled: false,
                    slippageRatio: 0,
                    rebalanceToleranceWeight: 0.05,
                  }),
                },
              ],
              ledger: new LedgerCtor({
                cashPoolMode: 'SHARED_POOL',
                initialCashLi: req.runtimeOptions?.initialCashLi as bigint,
                strategyIds: ['leg_weight'],
              }),
              broker: new BrokerCtor({
                executionMode: 'next_bar_open',
                slippageRatio: 0,
                lotSize: 100,
                feeEnabled: false,
              }),
              executionMode: 'next_bar_open',
            },
          };
        });

      try {
        const config = new ConfigService({
          REALTIME_STRATEGY_MODE: 'on',
          REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 100_000,
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        });
        const host = new RealtimePortfolioHostService(
          config,
          new SignalRuntimeMutex(),
          new HealthStateService(),
          makeMockSecurityRepo([{ id: 401, code }]) as never,
        );

        await host.assembleFromRegistry(
          makeRegistrySnapshot([
            makePortfolioAssemblyDefinition({
              definitionId: 94,
              versionId: 1,
              assemblyId: 'synthetic.weight_filter.v1',
              universe: [{ id: 401, code }],
            }),
          ]),
        );

        const pushCloseDay = async (
          day: string,
          open: number,
          close: number,
        ) => {
          const bar = makeMinuteBarWithSecurityId({
            securityId: 401,
            securityCode: code,
            shanghaiIso: `${day}T15:00:00.000+08:00`,
            open,
            close,
          });
          return host.onMinuteCandleTrigger({
            trigger: {
              securityId: 401,
              source: 'tdx',
              period: 1,
              timestamp: bar.timestamp,
              outcome: 'sealed',
            },
            sealedBar: bar,
          });
        };

        // Day 1: empty position with targetWeight=0 -> 0 intent candidates
        const d1 = await pushCloseDay('2026-09-01', 10.0, 10.0);
        expect(d1?.candidates).toHaveLength(0);

        // Day 2: empty position opening 40% -> BUY_INTENT with non-zero reference price (10.0)
        const d2 = await pushCloseDay('2026-09-02', 10.0, 10.0);
        expect(d2?.candidates).toHaveLength(1);
        expect(d2?.candidates[0]?.signalType).toBe(
          PORTFOLIO_SIGNAL_TYPE_BUY_INTENT,
        );
        expect(d2?.candidates[0]?.triggerPrice).toBeCloseTo(10.0, 4);

        // Day 3: fills Day 2 buy at open; Day 3 targetWeight=0.41 within 5% tolerance -> BUY_FILL only, 0 BUY/SELL_INTENT
        const d3 = await pushCloseDay('2026-09-03', 10.0, 10.0);
        expect(d3?.candidates.map((c) => c.signalType)).toEqual([
          PORTFOLIO_SIGNAL_TYPE_BUY_FILL,
        ]);

        // Day 4: trims 40% -> positive 20% -> SELL_INTENT (NOT BUY_INTENT!)
        const d4 = await pushCloseDay('2026-09-04', 10.0, 10.0);
        expect(d4?.candidates.map((c) => c.signalType)).toEqual([
          'PORTFOLIO_SELL_INTENT',
        ]);
      } finally {
        assemblySpy.mockRestore();
      }
    });

    it('registers all tradable codes on BAR_CLOSE_5M for portfolioAssembly with non-daily tradableWindowBudgets so 09:35 preemption sells defense ETF before buying offense ETF', async () => {
      const offenseCode = '510300.SH';
      const defenseCode = '511260.SH';
      const defenseEvaluatedTicks: string[] = [];

      const assemblySpy = jest
        .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
        .mockImplementation((req) => {
          const LedgerCtor = req.primitives
            .PortfolioLedger as typeof PortfolioLedger;
          const BrokerCtor = req.primitives
            .MultiAssetBroker as typeof MultiAssetBroker;
          const DiffRebalCtor = req.primitives
            .TargetWeightDiffRebalancer as typeof TargetWeightDiffRebalancer;
          const CappedAllocCtor = req.primitives
            .PriorityCappedAllocator as typeof PriorityCappedAllocator;

          const feeConfig = {
            commissionRate: 0.0001,
            minCommissionLi: 0n,
            transferFeeRate: 0,
          };

          return {
            t0SecurityCodes: [defenseCode],
            tradableWindowBudgets: { 1440: 50, 5: 20 },
            engineOptions: {
              strategies: [
                {
                  strategyId: 'cys-cyc-dual-core',
                  schedule: {
                    strategyId: 'cys-cyc-dual-core',
                    decisionTicks: ['MARKET_CLOSE_1500'],
                    exitTicks: ['BAR_CLOSE_5M', 'MARKET_CLOSE_1500'],
                  },
                  universeCodes: [offenseCode],
                  crossSectionalPlugin: {
                    id: 'plugin.test.offense_preempt',
                    evaluate: ({ slice }: { slice: PanelSlice }) => {
                      const day = slice.effectiveTime
                        .toISOString()
                        .slice(0, 10);
                      // Day 2 close triggers PreemptAll-95 BUY on 510300.SH
                      if (day !== '2026-11-27') return [];
                      return [
                        {
                          strategyId: 'cys-cyc-dual-core',
                          securityCode: offenseCode,
                          effectiveTime: slice.effectiveTime,
                          source: 'ALPHA',
                          mode: 'EVENT',
                          targetWeight: 0.95,
                          priorityScore: 100,
                          reason: 'offense_preempt_entry',
                        },
                      ];
                    },
                  },
                  optimizer: {
                    optimize: (input: PortfolioOptimizerInput) =>
                      input.alphaIntents.map((i) => ({
                        strategyId: input.strategyId,
                        securityCode: i.securityCode,
                        mode: 'EVENT' as const,
                        targetWeight: i.targetWeight ?? 0.95,
                        priorityScore: i.priorityScore ?? 100,
                        reason: i.reason,
                      })),
                  },
                  rebalancer: new CappedAllocCtor({
                    cashShortfallPolicy: 'PRO_RATA_SCALE',
                    lotSize: 100,
                    allowFractionalShares: false,
                    cashBufferRatio: 1.0,
                    slippageRatio: 0.0005,
                    feeEnabled: true,
                    feeConfig,
                    allowPyramiding: false,
                  }),
                },
                {
                  strategyId: 'BearShield_PureBear5',
                  schedule: {
                    strategyId: 'BearShield_PureBear5',
                    decisionTicks: ['MARKET_CLOSE_1500'],
                    exitTicks: [],
                  },
                  universeCodes: [defenseCode],
                  crossSectionalPlugin: {
                    id: 'plugin.test.defense_daily_only',
                    evaluate: ({ slice }: { slice: PanelSlice }) => {
                      defenseEvaluatedTicks.push(slice.tickKind);
                      return [
                        {
                          strategyId: 'BearShield_PureBear5',
                          securityCode: defenseCode,
                          effectiveTime: slice.effectiveTime,
                          source: 'ALPHA',
                          mode: 'WEIGHT',
                          targetWeight: 0.25,
                          priorityScore: 50,
                          reason: 'defense_hold',
                        },
                      ];
                    },
                  },
                  optimizer: {
                    optimize: (input: PortfolioOptimizerInput) =>
                      input.alphaIntents.map((i) => ({
                        strategyId: input.strategyId,
                        securityCode: i.securityCode,
                        mode: 'WEIGHT' as const,
                        targetWeight: i.targetWeight ?? 0.25,
                        priorityScore: i.priorityScore ?? 50,
                        reason: i.reason,
                      })),
                  },
                  rebalancer: new DiffRebalCtor({
                    cashShortfallPolicy: 'PRO_RATA_SCALE',
                    lotSize: 100,
                    rebalanceToleranceWeight: 0.05,
                    bypassToleranceOnEntry: true,
                    slippageRatio: 0.0005,
                    feeEnabled: true,
                    feeConfig,
                  }),
                },
              ],
              arbiter: new PriorityStrategyBudgetArbiter({
                preemptionMode: 'PREEMPT_LIQUIDATE',
                rules: [
                  {
                    strategyId: 'cys-cyc-dual-core',
                    priority: 100,
                    maxBudgetRatio: 0.95,
                    exclusiveOnActive: true,
                  },
                  {
                    strategyId: 'BearShield_PureBear5',
                    priority: 50,
                    maxBudgetRatio: 1.0,
                  },
                ],
              }),
              ledger: new LedgerCtor({
                cashPoolMode: 'SHARED_POOL',
                initialCashLi: req.runtimeOptions?.initialCashLi as bigint,
                strategyIds: ['cys-cyc-dual-core', 'BearShield_PureBear5'],
                t0SecurityCodes: [defenseCode],
              }),
              broker: new BrokerCtor({
                executionMode: 'next_bar_open',
                slippageRatio: 0.0005,
                minSlippageLi: 1n,
                lotSize: 100,
                feeEnabled: true,
                feeConfig,
              }),
              executionMode: 'next_bar_open',
            },
          };
        });

      try {
        const config = new ConfigService({
          REALTIME_STRATEGY_MODE: 'on',
          REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 1_000_000,
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        });
        const host = new RealtimePortfolioHostService(
          config,
          new SignalRuntimeMutex(),
          new HealthStateService(),
          makeMockSecurityRepo([
            { id: 501, code: offenseCode },
            { id: 502, code: defenseCode },
          ]) as never,
        );

        const runtime = await host.assembleFromRegistry(
          makeRegistrySnapshot([
            makePortfolioAssemblyDefinition({
              definitionId: 95,
              versionId: 1,
              assemblyId: 'synthetic.bear_shield_preempt.v1',
              universe: [
                { id: 501, code: offenseCode },
                { id: 502, code: defenseCode },
              ],
            }),
          ]),
        );

        const makeDailyEv = (
          code: string,
          day: string,
          open: number,
          close: number,
        ) => {
          const ts = new Date(`${day}T00:00:00.000+08:00`);
          const eff = new Date(`${day}T15:01:00.000+08:00`).getTime();
          return {
            securityCode: code,
            period: 1440,
            barTimestampMs: ts.getTime(),
            effectiveMs: eff,
            bar: {
              securityCode: code,
              source: 'qmt' as const,
              period: 1440,
              timestamp: ts,
              open,
              high: Math.max(open, close),
              low: Math.min(open, close),
              close,
              volume: '1000000',
              amount: String(Math.round(close * 1_000_000)),
              type: 'complete' as const,
            },
          };
        };

        const make5mEv = (
          code: string,
          shanghaiIso: string,
          open: number,
          close: number,
        ) => {
          const ts = new Date(shanghaiIso);
          return {
            securityCode: code,
            period: 5,
            barTimestampMs: ts.getTime(),
            effectiveMs: ts.getTime(),
            bar: {
              securityCode: code,
              source: 'qmt' as const,
              period: 5,
              timestamp: ts,
              open,
              high: Math.max(open, close),
              low: Math.min(open, close),
              close,
              volume: '500000',
              amount: String(Math.round(close * 500_000)),
              type: 'complete' as const,
            },
          };
        };

        // Day 1 (11-26) close: defense buys 511260.SH (25%)
        const d1Off = makeDailyEv(offenseCode, '2026-11-26', 4.1, 4.11);
        const d1Def = makeDailyEv(defenseCode, '2026-11-26', 135.7, 135.8);
        // Day 2 (11-27) 09:35 5m: defense BUY 511260.SH fills on 09:35 5m slice
        const d2Off5m = make5mEv(
          offenseCode,
          '2026-11-27T09:35:00.000+08:00',
          4.11,
          4.12,
        );
        const d2Def5m = make5mEv(
          defenseCode,
          '2026-11-27T09:35:00.000+08:00',
          135.8,
          135.85,
        );
        // Day 2 (11-27) close: offense triggers PreemptAll-95 BUY 510300.SH, preempting defense 511260.SH
        const d2Off = makeDailyEv(offenseCode, '2026-11-27', 4.11, 4.13);
        const d2Def = makeDailyEv(defenseCode, '2026-11-27', 135.8, 135.82);
        // Day 3 (11-30) 09:35 5m: both 510300.SH (open 4.145 > close 4.136) and 511260.SH arrive together
        const d3Off5m = make5mEv(
          offenseCode,
          '2026-11-30T09:35:00.000+08:00',
          4.145,
          4.136,
        );
        const d3Def5m = make5mEv(
          defenseCode,
          '2026-11-30T09:35:00.000+08:00',
          135.808,
          135.931,
        );

        await host.hydrateRuntime({
          activeFromEffectiveMs: d1Off.effectiveMs,
          historicalEvents: [
            d1Off,
            d1Def,
            d2Off5m,
            d2Def5m,
            d2Off,
            d2Def,
            d3Off5m,
            d3Def5m,
          ],
        });

        const fills = host.getAllFills();
        const nov30OpenIso = new Date(
          '2026-11-30T09:35:00.000+08:00',
        ).toISOString();
        const nov30Fills = fills.filter(
          (f) => f.effectiveTime.toISOString() === nov30OpenIso,
        );

        // Both SELL 511260.SH and BUY 510300.SH execute atomically in the 11-30 09:35 5m slice (SELL first, then BUY)
        expect(nov30Fills).toHaveLength(2);
        expect(nov30Fills[0]).toMatchObject({
          strategyId: 'BearShield_PureBear5',
          securityCode: defenseCode,
          side: 'SELL',
        });
        expect(nov30Fills[1]).toMatchObject({
          strategyId: 'cys-cyc-dual-core',
          securityCode: offenseCode,
          side: 'BUY',
        });
        expect(nov30Fills[1].shares).toBeGreaterThan(200_000);
        // Zero rejections (no INSUFFICIENT_CASH rejection)
        expect(runtime?.getAllRejections()).toHaveLength(0);
        // Defense leg stays asleep on BAR_CLOSE_5M (only evaluates on MARKET_CLOSE_1500)
        expect(
          defenseEvaluatedTicks.every((t) => t === 'MARKET_CLOSE_1500'),
        ).toBe(true);
      } finally {
        assemblySpy.mockRestore();
      }
    });

    it('S3-06 timeline replay: routes B1 sources (000001.SH=qmt lotSize=1, 880003=tdx), emits grouped 15:01 auction preview without virtual_fill_events, tags 09:35 overnight_auction settlement, and preserves P0 intraday 5m exit', async () => {
      const offenseCode = '000001.SH';
      const defenseCode = '518880.SH';
      const macroCode = '880003';
      let dayPhase: 'DEFENSE' | 'OFFENSE' = 'DEFENSE';

      const assemblySpy = jest
        .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
        .mockImplementation((req) => {
          const LedgerCtor = req.primitives
            .PortfolioLedger as typeof PortfolioLedger;
          const BrokerCtor = req.primitives
            .MultiAssetBroker as typeof MultiAssetBroker;
          const DiffRebalCtor = req.primitives
            .TargetWeightDiffRebalancer as typeof TargetWeightDiffRebalancer;
          const CappedAllocCtor = req.primitives
            .PriorityCappedAllocator as typeof PriorityCappedAllocator;

          return {
            t0SecurityCodes: [defenseCode],
            tradableWindowBudgets: { 1440: 50, 5: 20 },
            externalContextTargets: [
              { securityCode: macroCode, period: 1440, windowBudget: 50 },
            ],
            engineOptions: {
              strategies: [
                {
                  strategyId: 'cys-cyc-dual-core',
                  schedule: {
                    strategyId: 'cys-cyc-dual-core',
                    decisionTicks: ['MARKET_CLOSE_1500'],
                    exitTicks: ['BAR_CLOSE_5M', 'MARKET_CLOSE_1500'],
                  },
                  universeCodes: [offenseCode],
                  timeSeriesPlugins: [
                    {
                      plugin: {
                        id: 'plugin.cyc.breakthrough',
                        name: 'CYC Breakthrough',
                        category: 'TECHNICAL',
                        version: '1.0.0',
                        description: 'S3-06 offense timeline test',
                        evaluate: async () =>
                          dayPhase === 'OFFENSE'
                            ? { action: 'BUY', reason: 'cyc_breakthrough' }
                            : { action: 'NEUTRAL', reason: 'hold' },
                      },
                    },
                  ],
                  optimizer: new PassThroughEventOptimizer(),
                  rebalancer: new CappedAllocCtor({
                    cashShortfallPolicy: 'PRO_RATA_SCALE',
                    lotSize: 100,
                    allowFractionalShares: false,
                    cashBufferRatio: 1.0,
                    feeEnabled: false,
                    allowPyramiding: false,
                  }),
                  exitPlugins: [
                    {
                      id: 'plugin.exit.l0',
                      evaluateExit: ({
                        slice,
                        position,
                      }: PositionExitEvaluationInput) => {
                        if (
                          slice.tickKind === 'BAR_CLOSE_5M' &&
                          slice.effectiveTime
                            .toISOString()
                            .startsWith('2026-12-17T02:') &&
                          position.logicalShares > 0
                        ) {
                          return {
                            overrideIntent: {
                              strategyId: position.strategyId,
                              securityCode: position.securityCode,
                              effectiveTime: slice.effectiveTime,
                              source: 'RISK_EXIT',
                              mode: 'EVENT',
                              targetWeight: 0,
                              urgentRiskCut: true,
                              reason: 'INTRADAY_5M_L0_STOP',
                            },
                          };
                        }
                        return {};
                      },
                    },
                  ],
                },
                {
                  strategyId: 'BearShield_PureBear5',
                  schedule: {
                    strategyId: 'BearShield_PureBear5',
                    decisionTicks: ['MARKET_CLOSE_1500'],
                    exitTicks: [],
                  },
                  crossSectionalPlugin: {
                    id: 'plugin.cs.defense',
                    evaluate: ({
                      strategyId,
                      slice,
                    }: {
                      readonly strategyId: string;
                      readonly slice: PanelSlice;
                    }) =>
                      dayPhase === 'DEFENSE'
                        ? [
                            {
                              strategyId,
                              securityCode: defenseCode,
                              effectiveTime: slice.effectiveTime,
                              source: 'ALPHA' as const,
                              mode: 'WEIGHT' as const,
                              targetWeight: 0.9,
                              priorityScore: 50,
                              reason: 'defense_sma30',
                            },
                          ]
                        : [],
                  },
                  optimizer: new CrossSectionalWeightOptimizer({
                    topK: 1,
                  }),
                  rebalancer: new DiffRebalCtor({
                    lotSize: 100,
                    feeEnabled: false,
                  }),
                },
              ],
              ledger: new LedgerCtor({
                cashPoolMode: 'SHARED_POOL',
                initialCashLi: 1_000_000_000n,
                strategyIds: ['cys-cyc-dual-core', 'BearShield_PureBear5'],
                t0SecurityCodes: [defenseCode],
              }),
              arbiter: new PriorityStrategyBudgetArbiter({
                preemptionMode: 'PREEMPT_LIQUIDATE',
                rules: [
                  {
                    strategyId: 'cys-cyc-dual-core',
                    priority: 100,
                    maxBudgetRatio: 0.95,
                  },
                  {
                    strategyId: 'BearShield_PureBear5',
                    priority: 10,
                    maxBudgetRatio: 0.9,
                  },
                ],
              }),
              broker: new BrokerCtor({
                executionMode: 'next_bar_open',
                slippageRatio: 0,
                lotSize: 100,
                feeEnabled: false,
                enforcePriceLimits: false,
              }),
            },
          };
        });

      const db = createInMemorySignalDb();
      const publishGroup = jest.fn().mockResolvedValue(undefined);
      const persistence = new LiveStrategyPersistenceService(
        db.dataSource as never,
        { publishGroup } as never,
      );

      try {
        const config = new ConfigService({
          REALTIME_STRATEGY_MODE: 'on',
          REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 1_000_000,
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        });
        const host = new RealtimePortfolioHostService(
          config,
          new SignalRuntimeMutex(),
          new HealthStateService(),
          makeMockSecurityRepo([
            { id: 401, code: offenseCode },
            { id: 402, code: defenseCode },
            { id: 403, code: macroCode },
          ]) as never,
          undefined,
          persistence,
        );

        const baseDef = makePortfolioAssemblyDefinition({
          definitionId: 26,
          versionId: 2,
          assemblyId: 'bear-shield-dual-engine-v1',
          universe: [
            { id: 401, code: offenseCode },
            { id: 402, code: defenseCode },
          ],
          options: {
            phaseAnchorTradingDay: '2019-01-02',
            offenseSecurityCode: offenseCode,
            lotSizeBySecurity: {
              [offenseCode]: 1,
              [defenseCode]: 100,
            },
            sourcesBySecurity: {
              [offenseCode]: ['qmt'],
              [defenseCode]: ['qmt'],
              [macroCode]: ['tdx'],
            },
          },
        });
        const def: SignalRegistryDefinition = {
          ...baseDef,
          sources: Object.freeze([DataSource.QMT, DataSource.TDX]),
        };
        const runtime = await host.assembleFromRegistry(
          makeRegistrySnapshot([def]),
        );
        expect(runtime?.getLotSizeBySecurity().get(offenseCode)).toBe(1);
        expect(runtime?.getLotSizeBySecurity().get(defenseCode)).toBe(100);

        const specs = host.getHydrationStreamSpecs();
        const offenseDailySpec = specs.find(
          (s) => s.securityCode === offenseCode && s.period === 1440,
        );
        const macroDailySpec = specs.find(
          (s) => s.securityCode === macroCode && s.period === 1440,
        );
        expect(offenseDailySpec?.sources).toEqual(['qmt']);
        expect(offenseDailySpec?.realtimeSources).toEqual(['qmt']);
        expect(macroDailySpec?.sources).toEqual(['tdx']);
        expect(macroDailySpec?.realtimeSources).toEqual(['tdx']);

        const make1m = (
          securityId: number,
          code: string,
          source: 'qmt' | 'tdx',
          shanghaiIso: string,
          open: number,
          close: number,
        ) => {
          const ts = new Date(shanghaiIso);
          return {
            trigger: {
              securityId,
              source,
              period: 1 as const,
              timestamp: ts,
              outcome: 'sealed' as const,
            },
            sealedBar: makeMinuteBarWithSecurityId({
              securityId,
              securityCode: code,
              shanghaiIso,
              open,
              close,
              source,
            }),
          };
        };

        const pushAndPersist = async (
          securityId: number,
          code: string,
          source: 'qmt' | 'tdx',
          shanghaiIso: string,
          open: number,
          close: number,
        ) => {
          const out = await host.onMinuteCandleTrigger(
            make1m(securityId, code, source, shanghaiIso, open, close),
          );
          if (out && out.candidates.length > 0) {
            const persisted = await persistence.persistBatch(out.candidates);
            const created = persisted.filter((r) => r.alertEventId !== null);
            if (created.length > 0) {
              await persistence.publishGroupedDeliveries(created);
            }
          }
          return out;
        };

        // Non-authoritative tdx minute bar for 000001.SH must be dropped
        const wrongSourceOut = await pushAndPersist(
          401,
          offenseCode,
          'tdx',
          '2026-12-14T14:59:00.000+08:00',
          3590,
          3592,
        );
        expect(wrongSourceOut).toBeNull();

        // Day 1 (12-14) 15:00 close -> defense buys 518880.SH
        await pushAndPersist(
          401,
          offenseCode,
          'qmt',
          '2026-12-14T15:00:00.000+08:00',
          3590,
          3595,
        );
        await pushAndPersist(
          402,
          defenseCode,
          'qmt',
          '2026-12-14T15:00:00.000+08:00',
          6.0,
          6.0,
        );
        await pushAndPersist(
          403,
          macroCode,
          'tdx',
          '2026-12-14T15:00:00.000+08:00',
          100,
          100,
        );

        // Day 2 (12-15) 09:35 5m -> fills defense 518880.SH (150,000 shares @ 6.00 = 900,000)
        await pushAndPersist(
          401,
          offenseCode,
          'qmt',
          '2026-12-15T09:34:00.000+08:00',
          3595,
          3598,
        );
        await pushAndPersist(
          402,
          defenseCode,
          'qmt',
          '2026-12-15T09:34:00.000+08:00',
          6.0,
          6.0,
        );
        const fillsBeforePreview = db.virtualFills.length;
        expect(fillsBeforePreview).toBe(1);

        // Day 2 (12-15) 15:00 close (~15:01) -> Offense switches ON: preempts defense 518880.SH + buys 000001.SH!
        dayPhase = 'OFFENSE';
        publishGroup.mockClear();
        await pushAndPersist(
          401,
          offenseCode,
          'qmt',
          '2026-12-15T15:00:00.000+08:00',
          3598,
          3600,
        );
        await pushAndPersist(
          402,
          defenseCode,
          'qmt',
          '2026-12-15T15:00:00.000+08:00',
          6.0,
          6.0,
        );
        const closeOut = await pushAndPersist(
          403,
          macroCode,
          'tdx',
          '2026-12-15T15:00:00.000+08:00',
          100,
          101,
        );

        expect(
          closeOut?.steps.some((s) => s.tickKind === 'MARKET_CLOSE_1500'),
        ).toBe(true);
        // Zero new VirtualFillEventEntity written at T 15:01 preview!
        expect(db.virtualFills.length).toBe(fillsBeforePreview);
        // Exactly 2 overnight auction intent signals grouped into ONE delivery call (SELL 518880.SH + BUY 000001.SH)
        expect(publishGroup).toHaveBeenCalledTimes(1);
        expect(publishGroup.mock.calls[0]?.[0]?.securityId).toBe(401);
        expect(publishGroup.mock.calls[0]?.[1]).toHaveLength(2);
        const buyPreviewPayload = decodePortfolioAlertPayloadV1(
          closeOut?.candidates.find((c) => c.securityId === 401)
            ?.contextSnapshot.portfolioAlert,
        );
        expect(buyPreviewPayload?.intent?.executionMode).toBe('next_bar_open');
        expect(buyPreviewPayload?.intent?.signalIndexProxy).toBe(true);
        // floor(950,000 / 3,600) = 263 odd lots (lotSize=1)
        expect(buyPreviewPayload?.intent?.estimatedShares).toBe(263);

        // Day 3 (12-16) 09:35 5m open settlement -> fills SELL 518880.SH + BUY 000001.SH (263 units @ 3600)
        await pushAndPersist(
          401,
          offenseCode,
          'qmt',
          '2026-12-16T09:34:00.000+08:00',
          3600,
          3602,
        );
        const settleOut = await pushAndPersist(
          402,
          defenseCode,
          'qmt',
          '2026-12-16T09:34:00.000+08:00',
          6.0,
          6.01,
        );
        // Writes virtual_fill_events for both overnight settlement fills
        expect(db.virtualFills.length).toBe(fillsBeforePreview + 2);
        const openFillPayloads = (settleOut?.candidates ?? [])
          .filter(
            (c) =>
              c.signalType === PORTFOLIO_SIGNAL_TYPE_SELL_FILL ||
              c.signalType === PORTFOLIO_SIGNAL_TYPE_BUY_FILL,
          )
          .map((c) =>
            decodePortfolioAlertPayloadV1(c.contextSnapshot.portfolioAlert),
          );
        expect(openFillPayloads).toHaveLength(2);
        for (const p of openFillPayloads) {
          expect(p?.fill?.settlementSource).toBe('overnight_auction');
        }
        expect(
          openFillPayloads.find((p) => p?.securityCode === offenseCode)?.fill
            ?.quantity,
        ).toBe(263);

        // Day 3 (12-16) 15:00 close settles Day 3 T+1 lock
        await pushAndPersist(
          401,
          offenseCode,
          'qmt',
          '2026-12-16T15:00:00.000+08:00',
          3602,
          3605,
        );
        await pushAndPersist(
          402,
          defenseCode,
          'qmt',
          '2026-12-16T15:00:00.000+08:00',
          6.01,
          6.01,
        );
        await pushAndPersist(
          403,
          macroCode,
          'tdx',
          '2026-12-16T15:00:00.000+08:00',
          101,
          101,
        );

        // Day 4 (12-17) 10:00 (UTC 02:00) intraday 5m stop-loss -> RISK_EXIT + 10:05 intraday_exit fill
        dayPhase = 'DEFENSE';
        await pushAndPersist(
          401,
          offenseCode,
          'qmt',
          '2026-12-17T09:59:00.000+08:00',
          3590,
          3540,
        );
        const stopTriggerOut = await pushAndPersist(
          402,
          defenseCode,
          'qmt',
          '2026-12-17T09:59:00.000+08:00',
          6.01,
          6.01,
        );
        expect(
          stopTriggerOut?.candidates.some(
            (c) => c.signalType === PORTFOLIO_SIGNAL_TYPE_RISK_EXIT,
          ),
        ).toBe(true);

        await pushAndPersist(
          401,
          offenseCode,
          'qmt',
          '2026-12-17T10:04:00.000+08:00',
          3542,
          3538,
        );
        const stopFillOut = await pushAndPersist(
          402,
          defenseCode,
          'qmt',
          '2026-12-17T10:04:00.000+08:00',
          6.01,
          6.01,
        );
        const stopFillPayload = decodePortfolioAlertPayloadV1(
          stopFillOut?.candidates.find(
            (c) => c.signalType === PORTFOLIO_SIGNAL_TYPE_SELL_FILL,
          )?.contextSnapshot.portfolioAlert,
        );
        expect(stopFillPayload?.fill?.quantity).toBe(263);
        expect(stopFillPayload?.fill?.settlementSource).toBe('intraday_exit');
      } finally {
        assemblySpy.mockRestore();
      }
    });

    it('forwards offenseSecurityCode directly to external assembly and fails fast when assembled strategy, exitPrewarmBindings, or contextEvaluators mismatch', async () => {
      const offenseCode = '000001.SH';
      const legacyCode = '510300.SH';
      const capturedOptions: Array<
        Readonly<Record<string, unknown>> | undefined
      > = [];

      const createMinimalAssemblyPayload = (params: {
        readonly req: Parameters<
          typeof ExternalFactorPluginLoader.createPortfolioAssembly
        >[0];
        readonly strategyUniverse: readonly string[];
        readonly prewarmUniverse?: readonly string[];
        readonly evaluatorCodes?: readonly string[];
      }) => {
        const LedgerCtor = params.req.primitives
          .PortfolioLedger as typeof PortfolioLedger;
        const BrokerCtor = params.req.primitives
          .MultiAssetBroker as typeof MultiAssetBroker;
        const AllocCtor = params.req.primitives
          .PriorityCappedAllocator as typeof PriorityCappedAllocator;
        return {
          ...(params.prewarmUniverse !== undefined
            ? {
                exitPrewarmBindings: [
                  {
                    strategyId: 'cys-cyc-dual-core',
                    universeCodes: params.prewarmUniverse,
                    plugin: {
                      id: 'plugin.exit.mock',
                      onPrewarmBar: jest.fn(),
                      evaluateExit: () => ({}),
                    },
                  },
                ],
              }
            : {}),
          engineOptions: {
            strategies: [
              {
                strategyId: 'cys-cyc-dual-core',
                schedule: {
                  strategyId: 'cys-cyc-dual-core',
                  decisionTicks: ['MARKET_CLOSE_1500'],
                  exitTicks: ['BAR_CLOSE_5M', 'MARKET_CLOSE_1500'],
                },
                universeCodes: params.strategyUniverse,
                timeSeriesPlugins: [],
                optimizer: new PassThroughEventOptimizer(),
                rebalancer: new AllocCtor({ lotSize: 100, feeEnabled: false }),
              },
            ],
            ...(params.evaluatorCodes !== undefined
              ? {
                  contextEvaluators: [
                    {
                      id: 'plugin.regime.volatility',
                      securityCodes: params.evaluatorCodes,
                      evaluate: jest.fn(),
                    },
                  ],
                }
              : {}),
            ledger: new LedgerCtor({
              cashPoolMode: 'SHARED_POOL',
              initialCashLi: 1_000_000_000n,
              strategyIds: ['cys-cyc-dual-core'],
            }),
            broker: new BrokerCtor({
              executionMode: 'next_bar_open',
              feeEnabled: false,
            }),
          },
        };
      };

      const makeHost = () =>
        new RealtimePortfolioHostService(
          new ConfigService({
            REALTIME_STRATEGY_MODE: 'on',
            REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 1_000_000,
            REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
          }),
          new SignalRuntimeMutex(),
          new HealthStateService(),
          makeMockSecurityRepo([
            { id: 401, code: offenseCode },
            { id: 402, code: legacyCode },
          ]) as never,
        );

      const makeDef = (offenseOpt: unknown) =>
        makePortfolioAssemblyDefinition({
          definitionId: 26,
          versionId: 3,
          assemblyId: 'bear-shield-dual-engine-v1',
          universe: [{ id: 401, code: offenseCode }],
          options: {
            phaseAnchorTradingDay: '2019-01-02',
            offenseSecurityCode: offenseOpt,
          },
        });

      // 1) Happy path: forwards trimmed offenseSecurityCode and passes all checks
      const okSpy = jest
        .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
        .mockImplementation((req) => {
          capturedOptions.push(req.options);
          return createMinimalAssemblyPayload({
            req,
            strategyUniverse: [offenseCode],
            prewarmUniverse: [offenseCode],
            evaluatorCodes: [offenseCode],
          }) as never;
        });
      try {
        const runtime = await makeHost().assembleFromRegistry(
          makeRegistrySnapshot([makeDef(`  ${offenseCode}  `)]),
        );
        expect(runtime).not.toBeNull();
        expect(capturedOptions).toEqual([
          {
            phaseAnchorTradingDay: '2019-01-02',
            offenseSecurityCode: offenseCode,
          },
        ]);
      } finally {
        okSpy.mockRestore();
      }

      // 2) Stale plugin returning 510300.SH in strategies -> fails fast
      const staleStrategySpy = jest
        .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
        .mockImplementation(
          (req) =>
            createMinimalAssemblyPayload({
              req,
              strategyUniverse: [legacyCode],
              prewarmUniverse: [legacyCode],
              evaluatorCodes: [legacyCode],
            }) as never,
        );
      try {
        await expect(
          makeHost().assembleFromRegistry(
            makeRegistrySnapshot([makeDef(offenseCode)]),
          ),
        ).rejects.toThrow(
          /offenseSecurityCode '000001\.SH' mismatch.*strategies/,
        );
      } finally {
        staleStrategySpy.mockRestore();
      }

      // 3) exitPrewarmBindings mismatch -> fails fast
      const prewarmMismatchSpy = jest
        .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
        .mockImplementation(
          (req) =>
            createMinimalAssemblyPayload({
              req,
              strategyUniverse: [offenseCode],
              prewarmUniverse: [legacyCode],
              evaluatorCodes: [offenseCode],
            }) as never,
        );
      try {
        await expect(
          makeHost().assembleFromRegistry(
            makeRegistrySnapshot([makeDef(offenseCode)]),
          ),
        ).rejects.toThrow(
          /offenseSecurityCode '000001\.SH' mismatch.*exitPrewarmBindings/,
        );
      } finally {
        prewarmMismatchSpy.mockRestore();
      }

      // 4) contextEvaluators mismatch -> fails fast
      const contextMismatchSpy = jest
        .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
        .mockImplementation(
          (req) =>
            createMinimalAssemblyPayload({
              req,
              strategyUniverse: [offenseCode],
              prewarmUniverse: [offenseCode],
              evaluatorCodes: [legacyCode],
            }) as never,
        );
      try {
        await expect(
          makeHost().assembleFromRegistry(
            makeRegistrySnapshot([makeDef(offenseCode)]),
          ),
        ).rejects.toThrow(
          /offenseSecurityCode '000001\.SH' mismatch.*contextEvaluators/,
        );
      } finally {
        contextMismatchSpy.mockRestore();
      }

      // 5) Empty offenseSecurityCode option -> fails fast
      await expect(
        makeHost().assembleFromRegistry(makeRegistrySnapshot([makeDef('   ')])),
      ).rejects.toThrow(/invalid options\.offenseSecurityCode/);
    });
  });
});
