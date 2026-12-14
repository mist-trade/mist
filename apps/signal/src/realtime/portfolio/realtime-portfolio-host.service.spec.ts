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
import type {
  BrokerFillRecord,
  ContextBlackboardEvaluator,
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
            create: <E extends object>(
              Cls: new () => E,
              plain: Partial<E>,
            ): E => Object.assign(new Cls(), plain),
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
});
