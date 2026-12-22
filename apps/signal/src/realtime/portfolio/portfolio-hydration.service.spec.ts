import { ConfigService } from '@nestjs/config';
import { closedCandleKey } from '@app/contracts';
import type { BrokerFillRecord } from '@app/portfolio-engine';
import {
  DataSource,
  K,
  Period,
  VirtualFillEventEntity,
} from '@app/shared-data';
import { ExternalFactorPluginLoader, liToYuan } from '@app/strategy';
import { HealthStateService } from '../../health/health-state.service';
import { SignalRuntimeMutex } from '../../signal-runtime-mutex.service';
import { SignalRealtimeStartupService } from '../signal-realtime-startup.service';
import {
  compareVirtualFillsAgainstRuntime,
  PortfolioHydrationService,
} from './portfolio-hydration.service';
import { RealtimePortfolioHostService } from './realtime-portfolio-host.service';
import type { SignalClock } from './signal-clock';
import {
  makeClosedRecord,
  makeKEntity,
  makeMockKRepo,
  makeMockSecurityRepo,
  makeMockVirtualFillRepo,
  makeRegistrySnapshot,
  makeRuleDefinition,
} from './__fixtures__/portfolio-host-test-helpers';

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

describe('PortfolioHydrationService reconciliation portfolioId/strategyId (S3-B2) & G-04 ledgerEpoch', () => {
  function makeDbFill(
    strategyId: string,
    overrides?: Partial<VirtualFillEventEntity>,
  ): VirtualFillEventEntity {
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
    return Object.assign(fill, overrides);
  }

  function makeRuntimeFill(
    strategyId: string,
    effectiveIso = '2026-12-09T01:30:00.000Z',
  ): BrokerFillRecord {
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
      effectiveTime: new Date(effectiveIso),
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

  it('G-04: ledgerEpoch filters both DB virtual_fill_events and runtime fills in reconcileFills (>= epoch) without mutating full hydration activeFromEffectiveMs', async () => {
    const capturedParams: Array<Record<string, unknown>> = [];
    const preEpochDbFill = makeDbFill('PF_OLD', {
      id: '1',
      alertEventId: '41',
      tradingDay: '2026-12-05',
      instruction: { fillTime: '2026-12-05T09:35:00.000+08:00' },
    });
    const sameDayPreEpochDbFill = makeDbFill('PF_OLD', {
      id: '2',
      alertEventId: '42',
      tradingDay: '2026-12-10',
      instruction: { fillTime: '2026-12-10T09:35:00.000+08:00' },
    });
    const postEpochDbFill = makeDbFill('PF_NEW', {
      id: '3',
      alertEventId: '43',
      tradingDay: '2026-12-10',
      instruction: { fillTime: '2026-12-10T14:00:00.000+08:00' },
    });

    const hostMock = {
      getActiveLedgerEpoch: () => ({
        raw: '2026-12-10T13:00:00+08:00',
        epochMs: Date.parse('2026-12-10T13:00:00+08:00'),
        isDateOnly: false,
      }),
    };
    const service = new PortfolioHydrationService(
      new ConfigService({}),
      hostMock as never,
      {} as never,
      makeMockVirtualFillRepo(
        [preEpochDbFill, sameDayPreEpochDbFill, postEpochDbFill],
        capturedParams,
      ) as never,
      {} as never,
    );

    const runtimeFills = [
      makeRuntimeFill('PF_OLD', '2026-12-05T09:35:00.000+08:00'),
      makeRuntimeFill('PF_OLD', '2026-12-10T09:35:00.000+08:00'),
      makeRuntimeFill('PF_NEW', '2026-12-10T14:00:00.000+08:00'),
    ];
    const report = await service.reconcileFills(
      '2026-12-01',
      '2026-12-11',
      Date.parse('2026-12-01T00:00:00.000+08:00'),
      runtimeFills,
    );

    expect(capturedParams[0]).toMatchObject({
      activeFromTradingDay: '2026-12-10',
      currentTradingDay: '2026-12-11',
    });
    expect(report).toMatchObject({
      activeFromTradingDay: '2026-12-10',
      dbFillCount: 1,
      runtimeFillCount: 1,
      matchedCount: 1,
      mismatchCount: 0,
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

describe('2. Startup lossless hydration (MySQL multi-period + Redis 1m + virtual_fill_events reconciliation)', () => {
  beforeEach(() => {
    ExternalFactorPluginLoader.setDisabled(true);
  });

  afterEach(() => {
    ExternalFactorPluginLoader.resetConfiguration();
  });

  function buildHydrationFixture(
    virtualFills: readonly VirtualFillEventEntity[],
    ledgerEpoch?: string,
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

    const kRows: K[] = [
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

    const redisHash: Record<string, string> = {};
    const intradayMinutes: ReadonlyArray<
      readonly [string, number, number, string]
    > = [
      ['09:30', 10.8, 10.82, '100'],
      ['09:31', 10.82, 10.84, '100'],
      ['09:32', 10.84, 10.85, '100'],
      ['09:33', 10.85, 10.86, '100'],
      ['09:34', 10.86, 10.88, '100'],
      ['09:35', 11.15, 11.18, '250'],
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
        ...(ledgerEpoch !== undefined ? { ledgerEpoch } : {}),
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
    const probe = buildHydrationFixture([]);
    const probeRes = await probe.hydration.hydrateOnStartup(probe.snapshot);
    expect(probeRes.hydrated).toBe(true);
    expect(probeRes.activeFromTradingDay).toBe('2026-09-07');
    expect(probeRes.summary?.prewarmEventCount).toBeGreaterThanOrEqual(2);
    expect(probeRes.summary?.fillCount).toBe(1);

    const actualFill = probe.host.getAllFills()[0];
    expect(actualFill.securityCode).toBe('600000.SH');
    expect(actualFill.side).toBe('BUY');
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
        incompleteSliceCount: 0,
        lastIncompleteSlice: null,
        lastFailureCode: null,
      }),
    );

    const stepCountBefore = fixture.host.getStats()!.stepCount;
    for (const [hhmm, price] of [
      ['09:37', 11.22],
      ['09:38', 11.25],
      ['09:39', 11.3],
    ] as const) {
      const bar = {
        securityId: 101,
        securityCode: '600000.SH',
        source: 'tdx' as const,
        period: 1 as const,
        timestamp: new Date(`2026-09-08T${hhmm}:00.000+08:00`),
        open: price - 0.01,
        high: price,
        low: price - 0.01,
        close: price,
        volume: '250',
        amount: String(Math.round(price * 250)),
        type: 'complete' as const,
      };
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

  it('G-04: ledgerEpoch clears pre-cutover reconciliation mismatch on /health while preserving full-lookback activeFromEffectiveMs and open positions', async () => {
    // 2026-09-07 fill exists in runtime replay (needed to preserve held position!),
    // while DB has NO row for 2026-09-07 (cutover epoch = 2026-09-08).
    const fixture = buildHydrationFixture([], '2026-09-08');
    const result = await fixture.hydration.hydrateOnStartup(fixture.snapshot);

    expect(result.hydrated).toBe(true);
    // activeFromEffectiveMs MUST NOT be clamped to ledgerEpoch!
    expect(result.activeFromTradingDay).toBe('2026-09-07');
    // Runtime replayed the 2026-09-07 fill so position continuity is preserved in memory:
    expect(result.summary?.fillCount).toBe(1);
    expect(
      fixture.host
        .getRuntime()
        ?.getLedgerSnapshot()
        .physicalPositions.get('600000.SH')?.totalShares,
    ).toBeGreaterThan(0);
    // Reconciliation filtered to >= 2026-09-08 -> 0 mismatches on /health!
    expect(result.reconciliation).toMatchObject({
      activeFromTradingDay: '2026-09-08',
      dbFillCount: 0,
      runtimeFillCount: 0,
      matchedCount: 0,
      mismatchCount: 0,
    });
    expect(fixture.health.snapshot().portfolio).toMatchObject({
      reconciliationMismatchCount: 0,
      lastFailureCode: null,
    });
  });

  it('emits structured ERROR log and increments health reconciliationMismatchCount when virtual_fill_events diverges', async () => {
    const mismatchedRow = new VirtualFillEventEntity();
    mismatchedRow.id = '77';
    mismatchedRow.alertEventId = '9077';
    mismatchedRow.securityId = 101;
    mismatchedRow.securityCode = '600000.SH';
    mismatchedRow.side = 'BUY';
    mismatchedRow.quantity = 999_900;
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
    expect(result.reconciliation?.mismatches[0]?.reason).toBe('field_mismatch');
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

  it('Phase 3: resumes from matching checkpoint with 0-li exact match and refuses mismatched manifestHash with cold start fallback', async () => {
    const config = new ConfigService({
      REALTIME_STRATEGY_MODE: 'on',
      REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 100_000,
      REALTIME_PORTFOLIO_HYDRATION_LOOKBACK_DAYS: 5,
    });
    const clock: SignalClock = {
      now: () => new Date('2026-09-08T09:30:00.000+08:00'),
    };
    const savePortfolioCheckpoint = jest.fn().mockResolvedValue(undefined);
    const makeHost = () =>
      new RealtimePortfolioHostService(
        config,
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([
          { id: 101, code: '600000.SH', name: '浦发银行' },
        ]) as never,
        undefined,
        {
          persist: jest.fn(),
          persistBatch: jest.fn(),
          publishGroupedDeliveries: jest.fn(),
          savePortfolioCheckpoint,
        },
        clock,
      );

    const kRows: K[] = [
      makeKEntity({
        id: 1,
        securityId: 101,
        source: DataSource.TDX,
        period: Period.FIVE_MIN,
        shanghaiIso: '2026-09-07T09:35:00.000+08:00',
        open: 10.6,
        close: 10.7,
      }),
    ];
    const snapshot = makeRegistrySnapshot([
      makeRuleDefinition({
        definitionId: 91,
        versionId: 1,
        universe: [{ id: 101, code: '600000.SH' }],
        periods: [Period.FIVE_MIN],
        closeGt: 10.5,
      }),
    ]);

    // 1) Seed cold start and capture valid checkpoint JSON
    const seedHost = makeHost();
    const seedHydration = new PortfolioHydrationService(
      config,
      seedHost,
      makeMockKRepo(kRows) as never,
      makeMockVirtualFillRepo([]) as never,
      { client: { hgetall: jest.fn().mockResolvedValue({}) } } as never,
      clock,
    );
    const coldResult = await seedHydration.hydrateOnStartup(snapshot);
    expect(coldResult.hydrated).toBe(true);
    expect(coldResult.hydratedFromCheckpoint).toBe(false);
    expect(savePortfolioCheckpoint).toHaveBeenCalledTimes(1);
    const savedCheckpoint = savePortfolioCheckpoint.mock.calls[0][0];

    // 2) Restart brand-new host from matching checkpoint
    const resumedHost = makeHost();
    const matchingCheckpointRepo = {
      findOne: jest.fn().mockResolvedValue({
        portfolioId: 'default',
        schemaVersion: savedCheckpoint.schemaVersion,
        manifestHash: savedCheckpoint.manifestHash,
        lastCommittedEffectiveMs:
          savedCheckpoint.lastCommittedEffectiveMs === null
            ? null
            : String(savedCheckpoint.lastCommittedEffectiveMs),
        tradingDay: savedCheckpoint.tradingDay,
        checkpointJson: savedCheckpoint.checkpointJson,
        updatedAt: new Date(),
      }),
    };
    const resumedHydration = new PortfolioHydrationService(
      config,
      resumedHost,
      makeMockKRepo(kRows) as never,
      makeMockVirtualFillRepo([]) as never,
      { client: { hgetall: jest.fn().mockResolvedValue({}) } } as never,
      clock,
      matchingCheckpointRepo as never,
    );
    const ckptResult = await resumedHydration.hydrateOnStartup(snapshot);
    expect(ckptResult.hydrated).toBe(true);
    expect(ckptResult.hydratedFromCheckpoint).toBe(true);
    expect(ckptResult.reconciliation?.mismatchCount).toBe(0);
    expect(
      resumedHost.getRuntime()!.getLedgerSnapshot().totalPhysicalCashLi,
    ).toBe(seedHost.getRuntime()!.getLedgerSnapshot().totalPhysicalCashLi);

    // 3) Restart with mismatched manifestHash -> fail-closed fallback to cold start
    const mismatchHost = makeHost();
    const mismatchCheckpointRepo = {
      findOne: jest.fn().mockResolvedValue({
        portfolioId: 'default',
        schemaVersion: 1,
        manifestHash: 'stale-hash-mismatch',
        lastCommittedEffectiveMs: null,
        tradingDay: '2026-09-07',
        checkpointJson: savedCheckpoint.checkpointJson.replace(
          savedCheckpoint.manifestHash,
          'stale-hash-mismatch',
        ),
        updatedAt: new Date(),
      }),
    };
    const mismatchHydration = new PortfolioHydrationService(
      config,
      mismatchHost,
      makeMockKRepo(kRows) as never,
      makeMockVirtualFillRepo([]) as never,
      { client: { hgetall: jest.fn().mockResolvedValue({}) } } as never,
      clock,
      mismatchCheckpointRepo as never,
    );
    const fallbackResult = await mismatchHydration.hydrateOnStartup(snapshot);
    expect(fallbackResult.hydrated).toBe(true);
    expect(fallbackResult.hydratedFromCheckpoint).toBe(false);
  });
});
