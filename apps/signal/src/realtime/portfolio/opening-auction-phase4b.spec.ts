import {
  buildOpeningAuctionRedisKey,
  closedCandleKey,
  OPENING_AUCTION_OPEN_JOB_NAME,
  OPENING_AUCTION_PREVIEW_JOB_NAME,
  PORTFOLIO_ALERT_CATEGORY_AUCTION_PREVIEW_0922,
  type OpeningAuctionBatchV1,
} from '@app/contracts';
import type { StrategyBar } from '@app/market-data';
import {
  createEntryAnchorEnvelope,
  MultiAssetBroker,
  PassThroughEventOptimizer,
  PortfolioLedger,
  RealtimePortfolioRuntime,
  type RegisteredStrategyConfig,
} from '@app/portfolio-engine';
import { availabilityKey, yuanToLi } from '@app/strategy';
import { apply5mExitTickDecoupling } from './portfolio-host-options';
import { OpeningAuctionJobProcessor } from './opening-auction-job.processor';
import { OpeningAuctionPreviewNotifierService } from './opening-auction-preview-notifier.service';
import { evaluateOpeningAuctionPreview } from './opening-auction-preview';
import { PortfolioHydrationService } from './portfolio-hydration.service';
import { RealtimePortfolioHostService } from './realtime-portfolio-host.service';

const DAY1 = '2026-12-21';
const DAY2 = '2026-12-22';

function makeDailyBar(
  securityCode: string,
  dayIso: string,
  price: number,
): StrategyBar {
  return {
    securityCode,
    source: 'qmt',
    period: 1440,
    timestamp: new Date(`${dayIso}T00:00:00.000+08:00`),
    open: price,
    high: price,
    low: price,
    close: price,
    volume: '10000',
    amount: '100000',
    type: 'complete',
  };
}

function make1mBar(
  securityCode: string,
  shanghaiIso: string,
  price: number,
): StrategyBar {
  return {
    securityCode,
    source: 'qmt',
    period: 1,
    timestamp: new Date(shanghaiIso),
    open: price,
    high: price,
    low: price,
    close: price,
    volume: '1000',
    amount: '10000',
    type: 'complete',
  };
}

function makeOpenBatch(day: string): OpeningAuctionBatchV1 {
  return {
    schemaVersion: 1,
    phase: 'OPEN_0925',
    tradingDay: day,
    batchId: `${day}:OPEN_0925`,
    emittedAtMs: Date.parse(`${day}T09:25:01.000+08:00`),
    complete: true,
    quotes: [
      {
        securityId: 1,
        securityCode: '518880.SH',
        source: 'qmt',
        assetClass: 'ETF',
        auctionStatus: 'MATCHED',
        eventTimeMs: Date.parse(`${day}T09:25:00.000+08:00`),
        capturedAtMs: Date.parse(`${day}T09:24:57.500+08:00`),
        preCloseLi: '7380',
        openPriceLi: '7407',
        indicativePriceLi: '7407',
        auctionVolumeLots: 500,
        bidVol1Lots: 100,
        askVol1Lots: 100,
        unmatchedSide: 'NONE',
        unmatchedLots: 0,
        limitUpLi: '8118',
        limitDownLi: '6642',
      },
      {
        securityId: 2,
        securityCode: '159985.SZ',
        source: 'qmt',
        assetClass: 'ETF',
        auctionStatus: 'MATCHED',
        eventTimeMs: Date.parse(`${day}T09:25:00.000+08:00`),
        capturedAtMs: Date.parse(`${day}T09:24:57.500+08:00`),
        preCloseLi: '2240',
        openPriceLi: '2252',
        indicativePriceLi: '2252',
        auctionVolumeLots: 500,
        bidVol1Lots: 100,
        askVol1Lots: 100,
        unmatchedSide: 'NONE',
        unmatchedLots: 0,
        limitUpLi: '2464',
        limitDownLi: '2016',
      },
    ],
  };
}

function makeStrategy(buyDay: string): RegisteredStrategyConfig {
  const seen = new Set<string>();
  return {
    strategyId: 'auc-p4b',
    schedule: {
      strategyId: 'auc-p4b',
      decisionTicks: ['MARKET_CLOSE_1500'],
      exitTicks: ['MARKET_CLOSE_1500'],
    },
    universeCodes: ['518880.SH', '159985.SZ'],
    timeSeriesPlugins: [],
    optimizer: new PassThroughEventOptimizer(),
    crossSectionalPlugin: {
      id: 'cs-auc-p4b',
      evaluate: ({ slice }) => {
        const day = new Date(slice.effectiveTime.getTime() + 8 * 3600_000)
          .toISOString()
          .slice(0, 10);
        if (day !== buyDay || seen.has(day)) return [];
        seen.add(day);
        return [
          {
            strategyId: 'auc-p4b',
            securityCode: '518880.SH',
            effectiveTime: slice.effectiveTime,
            source: 'ALPHA',
            mode: 'WEIGHT',
            targetWeight: 0.4,
            reason: 'buy_gold',
            entryAnchors: createEntryAnchorEnvelope({
              signalAnchorPriceLi: 7400n,
              originPluginId: 'cs-auc-p4b',
            }),
          },
          {
            strategyId: 'auc-p4b',
            securityCode: '159985.SZ',
            effectiveTime: slice.effectiveTime,
            source: 'ALPHA',
            mode: 'WEIGHT',
            targetWeight: 0.4,
            reason: 'buy_soy',
            entryAnchors: createEntryAnchorEnvelope({
              signalAnchorPriceLi: 2240n,
              originPluginId: 'cs-auc-p4b',
            }),
          },
        ];
      },
    },
  };
}

async function makeReadyRuntime(buyDay = DAY1) {
  const rt = new RealtimePortfolioRuntime({
    strategies: [makeStrategy(buyDay)],
    ledger: new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: yuanToLi(100_000),
      strategyIds: ['auc-p4b'],
    }),
    broker: new MultiAssetBroker({
      executionMode: 'next_bar_open',
      feeEnabled: false,
      slippageRatio: 0,
    }),
    executionMode: 'next_bar_open',
    tradableSecurityCodes: ['518880.SH', '159985.SZ'],
    decisionPeriods: [1440],
    exitSurveillancePeriods: [5],
  });
  await rt.hydrate({
    historicalEvents: [],
    activeFromEffectiveMs: Date.parse(`${buyDay}T00:00:00.000+08:00`),
  });
  for (const [code, price] of [
    ['518880.SH', 7.38],
    ['159985.SZ', 2.24],
  ] as const) {
    const bar = makeDailyBar(code, buyDay, price);
    await rt.ingestBar({
      securityCode: code,
      period: 1440,
      bar,
      barTimestampMs: bar.timestamp.getTime(),
      effectiveMs: availabilityKey(bar).getTime(),
    });
  }
  await rt.flushUpTo(Date.parse(`${buyDay}T15:01:00.000+08:00`));
  return rt;
}

describe('Phase 4B: OpeningAuctionJobProcessor, cross-failure isolation, hydration & 5m decoupling', () => {
  it('Cross-failure #1: rolls back on DB persist failure and retries cleanly to exact 0-li post-step state', async () => {
    const runtime = await makeReadyRuntime(DAY1);
    const preCkpt = runtime.exportStateCheckpoint();
    const persistBatch = jest
      .fn()
      .mockRejectedValueOnce(new Error('mysql_deadlock'))
      .mockResolvedValueOnce([{ alertEventId: 101 }, { alertEventId: 102 }]);
    const savePortfolioCheckpoint = jest
      .fn()
      .mockRejectedValueOnce(new Error('mysql_deadlock'))
      .mockResolvedValueOnce(undefined);
    const publishGroupedDeliveries = jest.fn(async () => undefined);

    const host = Object.create(RealtimePortfolioHostService.prototype);
    Object.assign(host, {
      mode: 'on',
      runtime,
      persistence: {
        persistBatch,
        savePortfolioCheckpoint,
        publishGroupedDeliveries,
        persist: jest.fn(async () => ({ alertEventId: 101 })),
      },
      identityMap: {
        findId: (c: string) => (c === '518880.SH' ? 1 : 2),
        requireId: (c: string) => (c === '518880.SH' ? 1 : 2),
        requireCode: (id: number) => (id === 1 ? '518880.SH' : '159985.SZ'),
      },
      strategyMetaById: new Map(),
      lockoutRegistry: { getActiveLocks: () => [] },
      priorDeferredSellKeys: new Set(),
      syncHealthState: jest.fn(),
      exportRuntimeCheckpoint: () => runtime.exportStateCheckpoint(),
      rollbackToCheckpoint: (c: any) => runtime.restoreStateCheckpoint(c),
      buildCheckpointWriteInput: (c: any) => ({ checkpoint: c }),
      logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
    });

    const processor = new OpeningAuctionJobProcessor(host);
    const batch = makeOpenBatch(DAY2);

    // 1st attempt: DB throws → rollback to preStepCheckpoint, NO publish
    await expect(
      processor.process(OPENING_AUCTION_OPEN_JOB_NAME, batch),
    ).rejects.toThrow('mysql_deadlock');
    expect(runtime.getRuntimeStats().lastCommittedEffectiveMs).toBe(
      preCkpt.runtime!.lastCommittedEffectiveMs,
    );
    expect(runtime.getLedgerSnapshot().totalPhysicalCashLi.toString()).toBe(
      yuanToLi(100_000).toString(),
    );
    expect(runtime.getRuntimeStats().hasPendingNextBarBatch).toBe(true);
    expect(publishGroupedDeliveries).not.toHaveBeenCalled();

    // 2nd attempt: retry same batch → succeeds, memory & checkpoint committed
    const res = await processor.process(OPENING_AUCTION_OPEN_JOB_NAME, batch);
    expect(res.outcome).toBe('completed');
    expect(res.reason).toBe('auction_open_settled');
    expect(runtime.getRuntimeStats().hasPendingNextBarBatch).toBe(false);
    expect(
      persistBatch.mock.calls.length +
        savePortfolioCheckpoint.mock.calls.length,
    ).toBe(2);
    expect(runtime.getLedgerSnapshot().totalPhysicalCashLi.toString()).not.toBe(
      yuanToLi(100_000).toString(),
    );
  });

  it('Cross-failure #2: NEVER rolls back when publishGroupedDeliveries fails after DB commit', async () => {
    const runtime = await makeReadyRuntime(DAY1);
    const rollbackSpy = jest.fn((c: any) => runtime.restoreStateCheckpoint(c));
    const savePortfolioCheckpoint = jest.fn(async () => undefined);
    const publishGroupedDeliveries = jest
      .fn()
      .mockRejectedValueOnce(new Error('redis_notify_timeout'));

    const host = Object.create(RealtimePortfolioHostService.prototype);
    Object.assign(host, {
      mode: 'on',
      runtime,
      persistence: {
        persistBatch: jest.fn(async () => [{ alertEventId: 201 }]),
        savePortfolioCheckpoint,
        publishGroupedDeliveries,
        persist: jest.fn(async () => ({ alertEventId: 201 })),
      },
      identityMap: {
        findId: (c: string) => (c === '518880.SH' ? 1 : 2),
        requireId: (c: string) => (c === '518880.SH' ? 1 : 2),
        requireCode: (id: number) => (id === 1 ? '518880.SH' : '159985.SZ'),
      },
      strategyMetaById: new Map(),
      lockoutRegistry: { getActiveLocks: () => [] },
      priorDeferredSellKeys: new Set(),
      syncHealthState: jest.fn(),
      exportRuntimeCheckpoint: () => runtime.exportStateCheckpoint(),
      rollbackToCheckpoint: rollbackSpy,
      buildCheckpointWriteInput: (c: any) => ({ checkpoint: c }),
      logger: { warn: jest.fn(), log: jest.fn(), error: jest.fn() },
    });

    // Ensure at least one persisted alert result so publishGroupedDeliveries is called
    jest
      .spyOn(host as any, 'persistFlushCandidatesIfLive')
      .mockResolvedValue([{ alertEventId: 201 }]);

    const processor = new OpeningAuctionJobProcessor(host);
    await expect(
      processor.process(OPENING_AUCTION_OPEN_JOB_NAME, makeOpenBatch(DAY2)),
    ).rejects.toThrow('redis_notify_timeout');

    expect(publishGroupedDeliveries).toHaveBeenCalledTimes(1);
    expect(rollbackSpy).not.toHaveBeenCalled();
    expect(runtime.getAllFills()).toHaveLength(2);
    expect(runtime.getRuntimeStats().lastCommittedEffectiveMs).toBe(
      Date.parse(`${DAY2}T09:25:00.000+08:00`),
    );
  });

  it('replays Redis OPEN_0925 quotes + 09:31–09:35 1m candles during startup hydration with 0-li parity and 0 duplicate fills', async () => {
    const rtLive = await makeReadyRuntime(DAY1);
    const ckpt = rtLive.exportStateCheckpoint();
    const openBatch = makeOpenBatch(DAY2);
    await rtLive.ingestOpeningAuctionOpen(openBatch);
    const mins = ['09:30', '09:31', '09:32', '09:33', '09:34'].flatMap(
      (hhmm) => [
        {
          id: 1,
          code: '518880.SH',
          price: 7.42,
          iso: `${DAY2}T${hhmm}:00.000+08:00`,
        },
        {
          id: 2,
          code: '159985.SZ',
          price: 2.26,
          iso: `${DAY2}T${hhmm}:00.000+08:00`,
        },
      ],
    );
    for (const m of mins) {
      const b = make1mBar(m.code, m.iso, m.price);
      await rtLive.ingestMinuteBar({
        securityCode: m.code,
        bar: b,
        barTimestampMs: b.timestamp.getTime(),
        effectiveMs: availabilityKey(b).getTime(),
      });
    }

    const rtRecovered = new RealtimePortfolioRuntime({
      strategies: [makeStrategy(DAY1)],
      ledger: new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
        strategyIds: ['auc-p4b'],
      }),
      broker: new MultiAssetBroker({
        executionMode: 'next_bar_open',
        feeEnabled: false,
        slippageRatio: 0,
      }),
      executionMode: 'next_bar_open',
      tradableSecurityCodes: ['518880.SH', '159985.SZ'],
      decisionPeriods: [1440],
      exitSurveillancePeriods: [5],
    });

    const redisKv = new Map<string, string>();
    for (const q of openBatch.quotes) {
      redisKv.set(
        buildOpeningAuctionRedisKey(DAY2, 'qmt', q.securityId),
        JSON.stringify(q),
      );
    }
    const dayYmd = DAY2.replaceAll('-', '');
    const redisHashes = new Map<string, Record<string, string>>();
    for (const m of mins) {
      const k = closedCandleKey(dayYmd, 'qmt', m.id);
      const ts = Date.parse(m.iso);
      const bucket = redisHashes.get(k) ?? {};
      bucket[String(ts)] = JSON.stringify({
        v: '1000',
        a: '10000',
        o: m.price,
        h: m.price,
        l: m.price,
        c: m.price,
        schemaVersion: 1,
        quality: 'complete',
        source: 'qmt',
        securityId: m.id,
        bucketStartMs: ts,
      });
      redisHashes.set(k, bucket);
    }

    const hydration = new PortfolioHydrationService(
      { get: () => undefined } as any,
      {
        mode: 'on',
        assembleFromRegistry: async () => rtRecovered,
        getHydrationStreamSpecs: () => [
          {
            securityId: 1,
            securityCode: '518880.SH',
            period: 1440,
            sources: ['qmt'],
            realtimeSources: ['qmt'],
            windowBudget: 10,
          },
          {
            securityId: 2,
            securityCode: '159985.SZ',
            period: 1440,
            sources: ['qmt'],
            realtimeSources: ['qmt'],
            windowBudget: 10,
          },
        ],
        getManifestHash: () => ckpt.manifestHash,
        hydrateRuntimeFromCheckpoint: (input: any) =>
          rtRecovered.hydrateFromCheckpoint(input),
        getAllFills: () => rtRecovered.getAllFills(),
        getRuntime: () => rtRecovered,
        recordHydrationDiagnostics: jest.fn(),
        saveBaselineCheckpointIfLive: jest.fn(),
      } as any,
      {
        createQueryBuilder: () => ({
          select: function () {
            return this;
          },
          addSelect: function () {
            return this;
          },
          leftJoin: function () {
            return this;
          },
          where: function () {
            return this;
          },
          andWhere: function () {
            return this;
          },
          orderBy: function () {
            return this;
          },
          addOrderBy: function () {
            return this;
          },
          limit: function () {
            return this;
          },
          getMany: async () => [],
        }),
      } as any,
      {
        createQueryBuilder: () => ({
          where: function () {
            return this;
          },
          andWhere: function () {
            return this;
          },
          orderBy: function () {
            return this;
          },
          addOrderBy: function () {
            return this;
          },
          getMany: async () => [],
        }),
      } as any,
      {
        client: {
          get: async (k: string) => redisKv.get(k) ?? null,
          hgetall: async (k: string) => redisHashes.get(k) ?? {},
        },
      } as any,
      { now: () => Date.parse(`${DAY2}T09:36:00.000+08:00`) } as any,
      undefined,
    );

    const injected = await (hydration as any).loadOpeningAuctionOpenBatch(
      [
        { securityId: 1, securityCode: '518880.SH' },
        { securityId: 2, securityCode: '159985.SZ' },
      ],
      DAY2,
    );
    expect(injected?.quotes).toHaveLength(2);

    const summary = await rtRecovered.hydrateFromCheckpoint({
      checkpoint: ckpt,
      historicalEvents: [
        makeDailyBar('518880.SH', DAY1, 7.38),
        makeDailyBar('159985.SZ', DAY1, 2.24),
      ].map((bar) => ({
        securityCode: bar.securityCode,
        period: 1440,
        bar,
        barTimestampMs: bar.timestamp.getTime(),
        effectiveMs: availabilityKey(bar).getTime(),
      })),
      openingAuctionEvents: [injected],
      intradayMinuteEvents: mins.map((m) => {
        const b = make1mBar(m.code, m.iso, m.price);
        return {
          securityCode: m.code,
          bar: b,
          barTimestampMs: b.timestamp.getTime(),
          effectiveMs: availabilityKey(b).getTime(),
        };
      }),
    });

    expect(summary.fillCount).toBe(2);
    expect(rtRecovered.getLedgerSnapshot().totalPhysicalCashLi.toString()).toBe(
      rtLive.getLedgerSnapshot().totalPhysicalCashLi.toString(),
    );
  });

  it('evaluates PREVIEW_0922 purely read-only: short-circuit, flat silent, gap/limit anomalies, zero state mutation', async () => {
    const rt = await makeReadyRuntime(DAY1);
    const pendingBatch = rt.getPendingNextBarBatchSnapshot()!;
    const ledgerBefore = rt.getLedgerSnapshot().totalPhysicalCashLi.toString();

    // 1) 无挂单短路
    const shortRes = evaluateOpeningAuctionPreview({
      batch: { ...makeOpenBatch(DAY2), phase: 'PREVIEW_0922' },
      pendingBatch: null,
      hasDeferredSells: false,
      ledger: rt.getLedgerSnapshot(),
      latestBars: rt.getLatestSliceBars(),
      lotSizeBySecurity: rt.getLotSizeBySecurity(),
      getRebalancer: (id) => rt.getRebalancerForStrategy(id),
    });
    expect(shortRes.shouldAlert).toBe(false);

    // 2) 平开静默
    const flatBatch: OpeningAuctionBatchV1 = {
      ...makeOpenBatch(DAY2),
      phase: 'PREVIEW_0922',
      quotes: makeOpenBatch(DAY2).quotes.map((q) => ({
        ...q,
        openPriceLi: null,
        indicativePriceLi: q.preCloseLi,
      })),
    };
    const flatRes = evaluateOpeningAuctionPreview({
      batch: flatBatch,
      pendingBatch,
      hasDeferredSells: false,
      ledger: rt.getLedgerSnapshot(),
      latestBars: rt.getLatestSliceBars(),
      lotSizeBySecurity: rt.getLotSizeBySecurity(),
      getRebalancer: (id) => rt.getRebalancerForStrategy(id),
    });
    expect(flatRes.shouldAlert).toBe(false);

    // 3) 跳空 >= 2% + 涨停封板 + IOPV 溢价触发预警
    const alertBatch: OpeningAuctionBatchV1 = {
      ...makeOpenBatch(DAY2),
      phase: 'PREVIEW_0922',
      quotes: [
        {
          ...makeOpenBatch(DAY2).quotes[0],
          openPriceLi: null,
          indicativePriceLi: '8118', // +10% 触及涨停
          askVol1Lots: 0,
          bidVol1Lots: 5000,
          unmatchedSide: 'BUY',
          unmatchedLots: 2000,
          iopvLi: '7400',
        },
        {
          ...makeOpenBatch(DAY2).quotes[1],
          openPriceLi: null,
          indicativePriceLi: '2240',
        },
      ],
    };
    const notify = jest.fn();
    const processor = new OpeningAuctionJobProcessor(
      { getRuntime: () => rt } as any,
      { notify },
    );
    const previewRes = await processor.process(
      OPENING_AUCTION_PREVIEW_JOB_NAME,
      alertBatch,
    );
    expect(previewRes.outcome).toBe('completed');
    expect(previewRes.reason).toBe('auction_preview_alerted');
    expect(notify).toHaveBeenCalledTimes(1);
    const kinds = notify.mock.calls[0][0].anomalies.map((a: any) => a.kind);
    expect(kinds).toContain('LIMIT_LOCKED_OR_TOUCHED');
    expect(kinds).toContain('UNMATCHED_PRESSURE');
    expect(kinds).toContain('IOPV_DEVIATION');
    expect(kinds).toContain('GAP_AND_SHARES_SHIFT');

    // 同日重复推送幂等去重
    const dupRes = await processor.process(
      OPENING_AUCTION_PREVIEW_JOB_NAME,
      alertBatch,
    );
    expect(dupRes.reason).toBe('auction_preview_deduped');
    expect(notify).toHaveBeenCalledTimes(1);

    // 绝对只读：账本与挂单完全未变更
    expect(rt.getLedgerSnapshot().totalPhysicalCashLi.toString()).toBe(
      ledgerBefore,
    );
    expect(rt.getRuntimeStats().hasPendingNextBarBatch).toBe(true);
  });

  it('toggles 5m expectedTradableCodesByPeriod via REALTIME_PORTFOLIO_DECOUPLE_5M_TO_EXIT_TICKS_ONLY', () => {
    const strategies: RegisteredStrategyConfig[] = [
      {
        strategyId: 's-index-exit',
        schedule: {
          strategyId: 's-index-exit',
          decisionTicks: ['MARKET_CLOSE_1500'],
          exitTicks: ['BAR_CLOSE_5M'],
        },
        universeCodes: ['000001.SH'],
        optimizer: new PassThroughEventOptimizer(),
      },
      {
        strategyId: 's-etf',
        schedule: {
          strategyId: 's-etf',
          decisionTicks: ['MARKET_CLOSE_1500'],
          exitTicks: ['MARKET_CLOSE_1500'],
        },
        universeCodes: ['518880.SH', '159985.SZ'],
        optimizer: new PassThroughEventOptimizer(),
      },
    ];
    const base = {
      5: ['000001.SH', '159985.SZ', '518880.SH'],
      1440: ['000001.SH', '159985.SZ', '518880.SH'],
    };

    expect(apply5mExitTickDecoupling(base, strategies, 'false')[5]).toEqual([
      '000001.SH',
      '159985.SZ',
      '518880.SH',
    ]);
    expect(apply5mExitTickDecoupling(base, strategies, undefined)[5]).toEqual([
      '000001.SH',
      '159985.SZ',
      '518880.SH',
    ]);
    expect(apply5mExitTickDecoupling(base, strategies, 'true')[5]).toEqual([
      '000001.SH',
    ]);
    expect(apply5mExitTickDecoupling(base, strategies, 'true')[1440]).toEqual([
      '000001.SH',
      '159985.SZ',
      '518880.SH',
    ]);
  });

  it('OpeningAuctionPreviewNotifierService persists AUCTION_PREVIEW_0922 without checkpoint in on mode and stays silent in shadow mode', async () => {
    const rt = await makeReadyRuntime(DAY1);
    const ledgerBefore = rt.getLedgerSnapshot().totalPhysicalCashLi.toString();
    const alert = evaluateOpeningAuctionPreview({
      batch: {
        ...makeOpenBatch(DAY2),
        phase: 'PREVIEW_0922',
        quotes: [
          {
            ...makeOpenBatch(DAY2).quotes[0],
            openPriceLi: null,
            indicativePriceLi: '8118',
            askVol1Lots: 0,
            bidVol1Lots: 5000,
            unmatchedSide: 'BUY',
            unmatchedLots: 2000,
            iopvLi: '7400',
          },
          {
            ...makeOpenBatch(DAY2).quotes[1],
            openPriceLi: null,
            indicativePriceLi: '2240',
          },
        ],
      },
      pendingBatch: rt.getPendingNextBarBatchSnapshot()!,
      hasDeferredSells: false,
      ledger: rt.getLedgerSnapshot(),
      latestBars: rt.getLatestSliceBars(),
      lotSizeBySecurity: rt.getLotSizeBySecurity(),
      getRebalancer: (id) => rt.getRebalancerForStrategy(id),
    });
    expect(alert.shouldAlert).toBe(true);

    const persistBatch = jest.fn(async (candidates: any[]) =>
      candidates.map((_, idx) => ({ alertEventId: 900 + idx })),
    );
    const publishGroupedDeliveries = jest.fn(async () => undefined);
    const persistence = { persistBatch, publishGroupedDeliveries };

    const meta = {
      strategyId: 'auc-p4b',
      definitionId: 77,
      versionId: 5,
      realtimeSources: ['qmt'],
      ruleSnapshot: {},
    };
    const identityMap = {
      findId: (code: string) => (code === '518880.SH' ? 3 : 4),
    };

    // shadow mode: log only, zero DB writes, zero publish
    const shadowNotifier = new OpeningAuctionPreviewNotifierService(
      {
        mode: 'shadow',
        getPrimaryStrategyMeta: () => meta,
        getIdentityMap: () => identityMap,
      } as any,
      persistence as any,
    );
    await shadowNotifier.notify(alert);
    expect(persistBatch).not.toHaveBeenCalled();
    expect(publishGroupedDeliveries).not.toHaveBeenCalled();

    // on mode: persistBatch called WITHOUT checkpoint option, category=AUCTION_PREVIEW_0922
    const onNotifier = new OpeningAuctionPreviewNotifierService(
      {
        mode: 'on',
        getPrimaryStrategyMeta: () => meta,
        getIdentityMap: () => identityMap,
      } as any,
      persistence as any,
    );
    await onNotifier.notify(alert);
    expect(persistBatch).toHaveBeenCalledTimes(1);
    expect(persistBatch.mock.calls[0]).toHaveLength(1); // no options/checkpoint arg
    const savedCandidates = persistBatch.mock.calls[0][0];
    expect(savedCandidates).toHaveLength(1);
    expect(
      savedCandidates[0].contextSnapshot.portfolioAlert.eventCategory,
    ).toBe(PORTFOLIO_ALERT_CATEGORY_AUCTION_PREVIEW_0922);
    expect(savedCandidates[0].dedupeKey).toBe(
      `opening-auction-preview-v1:${DAY2}:default:518880.SH`,
    );
    expect(publishGroupedDeliveries).toHaveBeenCalledTimes(1);

    // Zero runtime/ledger mutation
    expect(rt.getLedgerSnapshot().totalPhysicalCashLi.toString()).toBe(
      ledgerBefore,
    );
    expect(rt.getRuntimeStats().hasPendingNextBarBatch).toBe(true);
  });
});
