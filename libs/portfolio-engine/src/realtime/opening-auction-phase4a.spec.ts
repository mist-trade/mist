import type { OpeningAuctionBatchV1 } from '@app/contracts';
import type { StrategyBar } from '@app/market-data';
import { availabilityKey, yuanToLi } from '@app/strategy';
import {
  createEntryAnchorEnvelope,
  MultiAssetBroker,
  PassThroughEventOptimizer,
  PortfolioLedger,
  RealtimePortfolioRuntime,
  runPortfolioManifestBacktest,
  seriesLookupKey,
  type RegisteredStrategyConfig,
} from '../index';

function makeDailyBar(
  securityCode: string,
  dayIso: string,
  open: number,
  close = open,
): StrategyBar {
  return {
    securityCode,
    source: 'qmt',
    period: 1440,
    timestamp: new Date(`${dayIso}T00:00:00.000+08:00`),
    open,
    high: Math.max(open, close),
    low: Math.min(open, close),
    close,
    volume: '10000',
    amount: '100000',
    type: 'complete',
  };
}

function make5mBar(
  securityCode: string,
  shanghaiIso: string,
  open: number,
  close = open,
): StrategyBar {
  return {
    securityCode,
    source: 'qmt',
    period: 5,
    timestamp: new Date(shanghaiIso),
    open,
    high: Math.max(open, close),
    low: Math.min(open, close),
    close,
    volume: '5000',
    amount: '50000',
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

function makeAuctionQuote(
  securityId: number,
  securityCode: string,
  assetClass: 'ETF' | 'STOCK' | 'INDEX',
  auctionStatus: 'MATCHED' | 'UNMATCHED' | 'SUSPENDED',
  preCloseLi: string,
  openPriceLi: string | null,
  tradingDay: string,
) {
  return {
    securityId,
    securityCode,
    source: 'qmt' as const,
    assetClass,
    auctionStatus,
    eventTimeMs: Date.parse(`${tradingDay}T09:25:00.000+08:00`),
    capturedAtMs: Date.parse(`${tradingDay}T09:25:01.000+08:00`),
    preCloseLi,
    openPriceLi,
    indicativePriceLi: openPriceLi ?? preCloseLi,
    auctionVolumeLots: auctionStatus === 'MATCHED' ? 1000 : 0,
    bidVol1Lots: auctionStatus === 'MATCHED' ? 200 : 0,
    askVol1Lots: auctionStatus === 'MATCHED' ? 200 : 0,
    unmatchedSide: 'NONE' as const,
    unmatchedLots: 0,
    limitUpLi: null,
    limitDownLi: null,
  };
}

function makeTwoAssetStrategy(
  buyDay: string,
  sellCode?: string,
  sellDay?: string,
): RegisteredStrategyConfig {
  const seen = new Set<string>();
  return {
    strategyId: 'auction-e2e',
    schedule: {
      strategyId: 'auction-e2e',
      decisionTicks: ['MARKET_CLOSE_1500'],
      exitTicks: ['MARKET_CLOSE_1500'],
    },
    universeCodes: ['518880.SH', '159985.SZ'],
    timeSeriesPlugins: [],
    optimizer: new PassThroughEventOptimizer(),
    crossSectionalPlugin: {
      id: 'cs-auction-e2e',
      evaluate: ({ slice }) => {
        const day = new Date(slice.effectiveTime.getTime() + 8 * 3600_000)
          .toISOString()
          .slice(0, 10);
        const key = `${day}:${slice.tickKind}`;
        if (seen.has(key)) return [];
        seen.add(key);
        if (day === buyDay && slice.tickKind === 'MARKET_CLOSE_1500') {
          return [
            {
              strategyId: 'auction-e2e',
              securityCode: '518880.SH',
              effectiveTime: slice.effectiveTime,
              source: 'ALPHA',
              mode: 'WEIGHT',
              targetWeight: 0.4,
              reason: 'buy_gold',
              entryAnchors: createEntryAnchorEnvelope({
                signalAnchorPriceLi: 7400n,
                originPluginId: 'cs-auction-e2e',
              }),
            },
            {
              strategyId: 'auction-e2e',
              securityCode: '159985.SZ',
              effectiveTime: slice.effectiveTime,
              source: 'ALPHA',
              mode: 'WEIGHT',
              targetWeight: 0.4,
              reason: 'buy_soy',
              entryAnchors: createEntryAnchorEnvelope({
                signalAnchorPriceLi: 2240n,
                originPluginId: 'cs-auction-e2e',
              }),
            },
          ];
        }
        if (
          sellCode &&
          sellDay &&
          day === sellDay &&
          slice.tickKind === 'MARKET_CLOSE_1500'
        ) {
          return [
            {
              strategyId: 'auction-e2e',
              securityCode: sellCode,
              effectiveTime: slice.effectiveTime,
              source: 'ALPHA',
              mode: 'WEIGHT',
              targetWeight: 0,
              reason: 'rotate_out',
            },
            {
              strategyId: 'auction-e2e',
              securityCode: '518880.SH',
              effectiveTime: slice.effectiveTime,
              source: 'ALPHA',
              mode: 'WEIGHT',
              targetWeight: 0.8,
              reason: 'rotate_in',
              entryAnchors: createEntryAnchorEnvelope({
                signalAnchorPriceLi: 7400n,
                originPluginId: 'cs-auction-e2e',
              }),
            },
          ];
        }
        return [];
      },
    },
  };
}

function createRuntime(strategy: RegisteredStrategyConfig) {
  return new RealtimePortfolioRuntime({
    strategies: [strategy],
    ledger: new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: yuanToLi(100_000),
      strategyIds: ['auction-e2e'],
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
}

describe('Phase 4A: Opening Auction runtime, atomicity guard, checkpoint replay & manifest parity', () => {
  const day1 = '2026-12-21';
  const day2 = '2026-12-22';

  it('settles pendingNextBarBatch at 09:25 with zero windowStore pollution, idempotent replay, and 0 duplicate fills at 09:35', async () => {
    const rt = createRuntime(makeTwoAssetStrategy(day1));
    await rt.hydrate({
      historicalEvents: [],
      activeFromEffectiveMs: Date.parse(`${day1}T00:00:00.000+08:00`),
    });

    for (const [code, price] of [
      ['518880.SH', 7.38],
      ['159985.SZ', 2.24],
    ] as const) {
      const bar = makeDailyBar(code, day1, price, price);
      await rt.ingestBar({
        securityCode: code,
        period: 1440,
        bar,
        barTimestampMs: bar.timestamp.getTime(),
        effectiveMs: availabilityKey(bar).getTime(),
      });
    }
    await rt.flushUpTo(Date.parse(`${day1}T15:01:00.000+08:00`));
    expect(rt.getRuntimeStats().hasPendingNextBarBatch).toBe(true);

    const openBatch: OpeningAuctionBatchV1 = {
      schemaVersion: 1,
      phase: 'OPEN_0925',
      tradingDay: day2,
      batchId: `${day2}:OPEN_0925`,
      emittedAtMs: Date.parse(`${day2}T09:25:01.000+08:00`),
      complete: true,
      quotes: [
        makeAuctionQuote(
          1,
          '518880.SH',
          'ETF',
          'MATCHED',
          '7380',
          '7407',
          day2,
        ),
        makeAuctionQuote(
          2,
          '159985.SZ',
          'ETF',
          'MATCHED',
          '2240',
          '2252',
          day2,
        ),
      ],
    };

    const res1 = await rt.ingestOpeningAuctionOpen(openBatch);
    expect(res1.skippedReason).toBeUndefined();
    expect(res1.steps).toHaveLength(1);
    expect(rt.getRuntimeStats().hasPendingNextBarBatch).toBe(false);
    expect(rt.getAllFills()).toHaveLength(2);
    expect(
      rt.getAllFills().map((f) => [f.securityCode, f.priceLi.toString()]),
    ).toEqual([
      ['159985.SZ', '2252'],
      ['518880.SH', '7407'],
    ]);

    // 确认 windowStore 零污染（无 09:25 Bar 混入日线/5m 序列）
    expect(rt.getLatestSliceBars().get('518880.SH')?.timestamp.getTime()).toBe(
      Date.parse(`${day1}T00:00:00.000+08:00`),
    );

    // 重复投递同一批次 → 水位幂等跳过
    const resDup = await rt.ingestOpeningAuctionOpen(openBatch);
    expect(resDup.skippedReason).toBe('ALREADY_COMMITTED');
    expect(resDup.steps).toHaveLength(0);
    expect(rt.getAllFills()).toHaveLength(2);

    // 09:35 首根 5m 到达 → 0 重复成交
    for (const [code, price] of [
      ['518880.SH', 7.42],
      ['159985.SZ', 2.26],
    ] as const) {
      const bar5m = make5mBar(code, `${day2}T09:35:00.000+08:00`, price, price);
      await rt.ingestBar({
        securityCode: code,
        period: 5,
        bar: bar5m,
        barTimestampMs: bar5m.timestamp.getTime(),
        effectiveMs: availabilityKey(bar5m).getTime(),
      });
    }
    expect(rt.getAllFills()).toHaveLength(2);
  });

  it('skips entire 09:25 batch atomically when a pending seller is UNMATCHED, then falls back cleanly at 09:35', async () => {
    const day0 = '2026-12-18';
    const rt = createRuntime(makeTwoAssetStrategy(day0, '159985.SZ', day1));
    await rt.hydrate({
      historicalEvents: [],
      activeFromEffectiveMs: Date.parse(`${day0}T00:00:00.000+08:00`),
    });

    for (const [code, price] of [
      ['518880.SH', 7.4],
      ['159985.SZ', 2.24],
    ] as const) {
      const b0 = makeDailyBar(code, day0, price, price);
      await rt.ingestBar({
        securityCode: code,
        period: 1440,
        bar: b0,
        barTimestampMs: b0.timestamp.getTime(),
        effectiveMs: availabilityKey(b0).getTime(),
      });
    }
    await rt.flushUpTo(Date.parse(`${day0}T15:01:00.000+08:00`));
    // day1 09:25 完成初始建仓
    await rt.ingestOpeningAuctionOpen({
      schemaVersion: 1,
      phase: 'OPEN_0925',
      tradingDay: day1,
      batchId: `${day1}:OPEN_0925`,
      quotes: [
        makeAuctionQuote(
          1,
          '518880.SH',
          'ETF',
          'MATCHED',
          '7400',
          '7400',
          day1,
        ),
        makeAuctionQuote(
          2,
          '159985.SZ',
          'ETF',
          'MATCHED',
          '2240',
          '2240',
          day1,
        ),
      ],
    });
    // day1 收盘产生卖 159985.SZ + 买 518880.SH 的换仓批次
    for (const [code, price] of [
      ['518880.SH', 7.4],
      ['159985.SZ', 2.25],
    ] as const) {
      const b1 = makeDailyBar(code, day1, price, price);
      await rt.ingestBar({
        securityCode: code,
        period: 1440,
        bar: b1,
        barTimestampMs: b1.timestamp.getTime(),
        effectiveMs: availabilityKey(b1).getTime(),
      });
    }
    await rt.flushUpTo(Date.parse(`${day1}T15:01:00.000+08:00`));
    const fillsBefore = rt.getAllFills().length;
    const wmBefore = rt.getRuntimeStats().lastCommittedEffectiveMs;

    // day2 09:25 卖方 159985.SZ UNMATCHED → 整批跳过不买不卖
    const skippedRes = await rt.ingestOpeningAuctionOpen({
      schemaVersion: 1,
      phase: 'OPEN_0925',
      tradingDay: day2,
      batchId: `${day2}:OPEN_0925`,
      quotes: [
        makeAuctionQuote(
          1,
          '518880.SH',
          'ETF',
          'MATCHED',
          '7400',
          '7407',
          day2,
        ),
        makeAuctionQuote(
          2,
          '159985.SZ',
          'ETF',
          'UNMATCHED',
          '2250',
          null,
          day2,
        ),
      ],
    });
    expect(skippedRes.skippedReason).toBe('SELLER_UNMATCHED_DEFERRED_TO_0935');
    expect(skippedRes.blockedSellCodes).toEqual(['159985.SZ']);
    expect(rt.getAllFills()).toHaveLength(fillsBefore);
    expect(rt.getRuntimeStats().lastCommittedEffectiveMs).toBe(wmBefore);
    expect(rt.getRuntimeStats().hasPendingNextBarBatch).toBe(true);

    // 09:35 首根 5m 到达 → 兜底补结卖单与买单
    for (const [code, price] of [
      ['518880.SH', 7.407],
      ['159985.SZ', 2.252],
    ] as const) {
      const bar5m = make5mBar(code, `${day2}T09:35:00.000+08:00`, price, price);
      await rt.ingestBar({
        securityCode: code,
        period: 5,
        bar: bar5m,
        barTimestampMs: bar5m.timestamp.getTime(),
        effectiveMs: availabilityKey(bar5m).getTime(),
      });
    }
    expect(rt.getRuntimeStats().hasPendingNextBarBatch).toBe(false);
    expect(rt.getAllFills().length).toBeGreaterThan(fillsBefore);
  });

  it('replays OpeningAuctionBatchV1 in hydrateFromCheckpoint with 0-li parity and matches synthesizeOpeningAuctionFromDailyOpen', async () => {
    const day1Bars = [
      makeDailyBar('518880.SH', day1, 7.38, 7.38),
      makeDailyBar('159985.SZ', day1, 2.24, 2.24),
    ];
    const day2Bars = [
      makeDailyBar('518880.SH', day2, 7.407, 7.42),
      makeDailyBar('159985.SZ', day2, 2.252, 2.26),
    ];
    const auctionBatch: OpeningAuctionBatchV1 = {
      schemaVersion: 1,
      phase: 'OPEN_0925',
      tradingDay: day2,
      batchId: `${day2}:OPEN_0925`,
      emittedAtMs: Date.parse(`${day2}T09:25:01.000+08:00`),
      complete: true,
      quotes: [
        makeAuctionQuote(
          1,
          '518880.SH',
          'ETF',
          'MATCHED',
          '7380',
          '7407',
          day2,
        ),
        makeAuctionQuote(
          2,
          '159985.SZ',
          'ETF',
          'MATCHED',
          '2240',
          '2252',
          day2,
        ),
      ],
    };

    // 1) 实时路径：day1 落盘 checkpoint -> day2 09:25 集合竞价
    const rtLive = createRuntime(makeTwoAssetStrategy(day1));
    await rtLive.hydrate({
      historicalEvents: [],
      activeFromEffectiveMs: Date.parse(`${day1}T00:00:00.000+08:00`),
    });
    for (const bar of day1Bars) {
      await rtLive.ingestBar({
        securityCode: bar.securityCode,
        period: 1440,
        bar,
        barTimestampMs: bar.timestamp.getTime(),
        effectiveMs: availabilityKey(bar).getTime(),
      });
    }
    await rtLive.flushUpTo(Date.parse(`${day1}T15:01:00.000+08:00`));
    const ckpt = rtLive.exportStateCheckpoint();
    await rtLive.ingestOpeningAuctionOpen(auctionBatch);

    // 2) Checkpoint 恢复路径：重放 OpeningAuctionBatchV1
    const rtRecovered = createRuntime(makeTwoAssetStrategy(day1));
    await rtRecovered.hydrateFromCheckpoint({
      checkpoint: ckpt,
      historicalEvents: day1Bars.map((bar) => ({
        securityCode: bar.securityCode,
        period: 1440,
        bar,
        barTimestampMs: bar.timestamp.getTime(),
        effectiveMs: availabilityKey(bar).getTime(),
      })),
      openingAuctionEvents: [auctionBatch],
    });
    expect(rtRecovered.getLedgerSnapshot().totalPhysicalCashLi.toString()).toBe(
      rtLive.getLedgerSnapshot().totalPhysicalCashLi.toString(),
    );
    expect(
      rtRecovered
        .getAllFills()
        .map((f) => [f.securityCode, f.shares, f.priceLi.toString()]),
    ).toEqual(
      rtLive
        .getAllFills()
        .map((f) => [f.securityCode, f.shares, f.priceLi.toString()]),
    );

    // 3) 离线纯日线回测：synthesizeOpeningAuctionFromDailyOpen: true → 0 厘等价
    const offline = await runPortfolioManifestBacktest({
      strategies: [makeTwoAssetStrategy(day1)],
      ledger: new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
        strategyIds: ['auction-e2e'],
      }),
      broker: new MultiAssetBroker({
        executionMode: 'next_bar_open',
        feeEnabled: false,
        slippageRatio: 0,
      }),
      executionMode: 'next_bar_open',
      publicFrom: new Date(`${day1}T00:00:00.000+08:00`),
      synthesizeOpeningAuctionFromDailyOpen: true,
      barsBySecurityAndPeriod: new Map([
        [seriesLookupKey('518880.SH', 1440), [day1Bars[0], day2Bars[0]]],
        [seriesLookupKey('159985.SZ', 1440), [day1Bars[1], day2Bars[1]]],
      ]),
    });
    expect(
      offline.fills.map((f) => [
        f.securityCode,
        f.shares,
        f.priceLi.toString(),
      ]),
    ).toEqual(
      rtLive
        .getAllFills()
        .map((f) => [f.securityCode, f.shares, f.priceLi.toString()]),
    );
    expect(offline.finalLedgerSnapshot.totalPhysicalCashLi.toString()).toBe(
      rtLive.getLedgerSnapshot().totalPhysicalCashLi.toString(),
    );
  });

  it('merges T-1 15:00, T 09:25 auction batch, and T 09:35 5m strictly by (effectiveMs, tickPriority) after a T-1 14:55 checkpoint', async () => {
    const day1Bars5m1455 = [
      make5mBar('518880.SH', `${day1}T14:55:00.000+08:00`, 7.38, 7.38),
      make5mBar('159985.SZ', `${day1}T14:55:00.000+08:00`, 2.24, 2.24),
    ];
    const day1BarsDaily = [
      makeDailyBar('518880.SH', day1, 7.38, 7.38),
      makeDailyBar('159985.SZ', day1, 2.24, 2.24),
    ];
    const auctionBatch: OpeningAuctionBatchV1 = {
      schemaVersion: 1,
      phase: 'OPEN_0925',
      tradingDay: day2,
      batchId: `${day2}:OPEN_0925`,
      emittedAtMs: Date.parse(`${day2}T09:25:01.000+08:00`),
      complete: true,
      quotes: [
        makeAuctionQuote(
          1,
          '518880.SH',
          'ETF',
          'MATCHED',
          '7380',
          '7407',
          day2,
        ),
        makeAuctionQuote(
          2,
          '159985.SZ',
          'ETF',
          'MATCHED',
          '2240',
          '2252',
          day2,
        ),
      ],
    };
    const day2Minutes = ['09:30', '09:31', '09:32', '09:33', '09:34'].flatMap(
      (hhmm) => [
        {
          code: '518880.SH',
          price: 7.42,
          iso: `${day2}T${hhmm}:00.000+08:00`,
        },
        {
          code: '159985.SZ',
          price: 2.26,
          iso: `${day2}T${hhmm}:00.000+08:00`,
        },
      ],
    );

    // 1) 连续运行路径：停在 T-1 14:55 导出 checkpoint，再继续跑 T-1 15:00 → T 09:25 → T 09:35
    const rtLive = createRuntime(makeTwoAssetStrategy(day1));
    await rtLive.hydrate({
      historicalEvents: [],
      activeFromEffectiveMs: Date.parse(`${day1}T00:00:00.000+08:00`),
    });
    for (const bar of day1Bars5m1455) {
      await rtLive.ingestBar({
        securityCode: bar.securityCode,
        period: 5,
        bar,
        barTimestampMs: bar.timestamp.getTime(),
        effectiveMs: availabilityKey(bar).getTime(),
      });
    }
    expect(rtLive.getRuntimeStats().lastCommittedEffectiveMs).toBe(
      Date.parse(`${day1}T14:55:00.000+08:00`),
    );
    const ckpt1455 = rtLive.exportStateCheckpoint();

    for (const bar of day1BarsDaily) {
      await rtLive.ingestBar({
        securityCode: bar.securityCode,
        period: 1440,
        bar,
        barTimestampMs: bar.timestamp.getTime(),
        effectiveMs: availabilityKey(bar).getTime(),
      });
    }
    await rtLive.flushUpTo(Date.parse(`${day1}T15:01:00.000+08:00`));
    const liveAuctionRes = await rtLive.ingestOpeningAuctionOpen(auctionBatch);
    expect(liveAuctionRes.skippedReason).toBeUndefined();
    for (const m of day2Minutes) {
      const bar1m = make1mBar(m.code, m.iso, m.price);
      await rtLive.ingestMinuteBar({
        securityCode: m.code,
        bar: bar1m,
        barTimestampMs: bar1m.timestamp.getTime(),
        effectiveMs: availabilityKey(bar1m).getTime(),
      });
    }

    // 2) 重启恢复路径：从 T-1 14:55 checkpoint 归并重放 historicalEvents + openingAuctionEvents + intradayMinuteEvents
    const rtRecovered = createRuntime(makeTwoAssetStrategy(day1));
    const stepOrder: Array<{ ms: number; tickKind: string }> = [];
    const origStep = (rtRecovered as any).engine.step.bind(
      (rtRecovered as any).engine,
    );
    jest
      .spyOn((rtRecovered as any).engine, 'step')
      .mockImplementation(async (slice: any) => {
        stepOrder.push({
          ms: slice.effectiveTime.getTime(),
          tickKind: slice.tickKind,
        });
        return origStep(slice);
      });

    const summary = await rtRecovered.hydrateFromCheckpoint({
      checkpoint: ckpt1455,
      historicalEvents: [...day1Bars5m1455, ...day1BarsDaily].map((bar) => ({
        securityCode: bar.securityCode,
        period: bar.period,
        bar,
        barTimestampMs: bar.timestamp.getTime(),
        effectiveMs: availabilityKey(bar).getTime(),
      })),
      openingAuctionEvents: [auctionBatch],
      intradayMinuteEvents: day2Minutes.map((m) => {
        const bar1m = make1mBar(m.code, m.iso, m.price);
        return {
          securityCode: m.code,
          bar: bar1m,
          barTimestampMs: bar1m.timestamp.getTime(),
          effectiveMs: availabilityKey(bar1m).getTime(),
        };
      }),
    });

    expect(stepOrder).toEqual([
      {
        ms: Date.parse(`${day1}T15:01:00.000+08:00`),
        tickKind: 'MARKET_CLOSE_1500',
      },
      {
        ms: Date.parse(`${day2}T09:25:00.000+08:00`),
        tickKind: 'MARKET_OPEN_0930',
      },
      {
        ms: Date.parse(`${day2}T09:35:00.000+08:00`),
        tickKind: 'BAR_CLOSE_5M',
      },
    ]);
    expect(summary.stepCount).toBe(3);
    // 2 daily bars (T-1 15:00) + 1 auction batch (T 09:25) + 2 derived 5m bars (T 09:35)
    expect(summary.activeEventCount).toBe(5);
    expect(summary.fillCount).toBe(rtLive.getAllFills().length);
    expect(rtRecovered.getLedgerSnapshot().totalPhysicalCashLi.toString()).toBe(
      rtLive.getLedgerSnapshot().totalPhysicalCashLi.toString(),
    );
    expect(
      rtRecovered
        .getAllFills()
        .map((f) => [f.securityCode, f.shares, f.priceLi.toString()]),
    ).toEqual(
      rtLive
        .getAllFills()
        .map((f) => [f.securityCode, f.shares, f.priceLi.toString()]),
    );
  });

  it('blocks 09:25 batch atomically for WEIGHT-mode held positions with UNMATCHED status (even when sellOrders is empty) and allows SUSPENDED through', async () => {
    const day0 = '2026-12-18';
    const setupHeldRuntime = async () => {
      const rt = createRuntime(makeTwoAssetStrategy(day0, '159985.SZ', day1));
      await rt.hydrate({
        historicalEvents: [],
        activeFromEffectiveMs: Date.parse(`${day0}T00:00:00.000+08:00`),
      });
      for (const [code, price] of [
        ['518880.SH', 7.4],
        ['159985.SZ', 2.24],
      ] as const) {
        const b0 = makeDailyBar(code, day0, price, price);
        await rt.ingestBar({
          securityCode: code,
          period: 1440,
          bar: b0,
          barTimestampMs: b0.timestamp.getTime(),
          effectiveMs: availabilityKey(b0).getTime(),
        });
      }
      await rt.flushUpTo(Date.parse(`${day0}T15:01:00.000+08:00`));
      await rt.ingestOpeningAuctionOpen({
        schemaVersion: 1,
        phase: 'OPEN_0925',
        tradingDay: day1,
        batchId: `${day1}:OPEN_0925`,
        quotes: [
          makeAuctionQuote(
            1,
            '518880.SH',
            'ETF',
            'MATCHED',
            '7400',
            '7400',
            day1,
          ),
          makeAuctionQuote(
            2,
            '159985.SZ',
            'ETF',
            'MATCHED',
            '2240',
            '2240',
            day1,
          ),
        ],
      });
      for (const [code, price] of [
        ['518880.SH', 7.4],
        ['159985.SZ', 2.25],
      ] as const) {
        const b1 = makeDailyBar(code, day1, price, price);
        await rt.ingestBar({
          securityCode: code,
          period: 1440,
          bar: b1,
          barTimestampMs: b1.timestamp.getTime(),
          effectiveMs: availabilityKey(b1).getTime(),
        });
      }
      await rt.flushUpTo(Date.parse(`${day1}T15:01:00.000+08:00`));
      return rt;
    };

    // Case A: WEIGHT 模式 sellOrders 为空，且已持仓防御 ETF 159985.SZ 在 09:25 为 UNMATCHED → 整批跳过不买不卖
    const rtUnmatched = await setupHeldRuntime();
    const realPending = rtUnmatched.getPendingNextBarBatchSnapshot()!;
    const spy = jest
      .spyOn((rtUnmatched as any).engine, 'getPendingNextBarBatchSnapshot')
      .mockReturnValue({
        ...realPending,
        sellOrders: [],
        finalIntents: [
          {
            strategyId: 'auction-e2e',
            securityCode: '518880.SH',
            effectiveTime: realPending.signalTime,
            source: 'ALPHA',
            mode: 'WEIGHT',
            targetWeight: 0.8,
            reason: 'weight_rebalance_only',
          },
        ],
      });
    const fillsBeforeUnmatched = rtUnmatched.getAllFills().length;
    const wmBeforeUnmatched =
      rtUnmatched.getRuntimeStats().lastCommittedEffectiveMs;

    const skippedRes = await rtUnmatched.ingestOpeningAuctionOpen({
      schemaVersion: 1,
      phase: 'OPEN_0925',
      tradingDay: day2,
      batchId: `${day2}:OPEN_0925`,
      quotes: [
        makeAuctionQuote(
          1,
          '518880.SH',
          'ETF',
          'MATCHED',
          '7400',
          '7407',
          day2,
        ),
        makeAuctionQuote(
          2,
          '159985.SZ',
          'ETF',
          'UNMATCHED',
          '2250',
          null,
          day2,
        ),
      ],
    });
    expect(skippedRes.skippedReason).toBe('SELLER_UNMATCHED_DEFERRED_TO_0935');
    expect(skippedRes.blockedSellCodes).toContain('159985.SZ');
    expect(rtUnmatched.getAllFills()).toHaveLength(fillsBeforeUnmatched);
    expect(rtUnmatched.getRuntimeStats().lastCommittedEffectiveMs).toBe(
      wmBeforeUnmatched,
    );
    expect(rtUnmatched.getRuntimeStats().hasPendingNextBarBatch).toBe(true);

    // 恢复真实快照，09:35 首根 5m 兜底成交
    spy.mockRestore();
    for (const [code, price] of [
      ['518880.SH', 7.407],
      ['159985.SZ', 2.252],
    ] as const) {
      const bar5m = make5mBar(code, `${day2}T09:35:00.000+08:00`, price, price);
      await rtUnmatched.ingestBar({
        securityCode: code,
        period: 5,
        bar: bar5m,
        barTimestampMs: bar5m.timestamp.getTime(),
        effectiveMs: availabilityKey(bar5m).getTime(),
      });
    }
    expect(rtUnmatched.getRuntimeStats().hasPendingNextBarBatch).toBe(false);
    expect(rtUnmatched.getAllFills().length).toBeGreaterThan(
      fillsBeforeUnmatched,
    );

    // Case B: 同一已持仓防御 ETF 在 09:25 为 SUSPENDED（停牌）→ 正常放行交由 broker 停牌顺延逻辑处理
    const rtSuspended = await setupHeldRuntime();
    const realPendingSusp = rtSuspended.getPendingNextBarBatchSnapshot()!;
    jest
      .spyOn((rtSuspended as any).engine, 'getPendingNextBarBatchSnapshot')
      .mockReturnValue({
        ...realPendingSusp,
        sellOrders: [],
        finalIntents: [
          {
            strategyId: 'auction-e2e',
            securityCode: '518880.SH',
            effectiveTime: realPendingSusp.signalTime,
            source: 'ALPHA',
            mode: 'WEIGHT',
            targetWeight: 0.8,
            reason: 'weight_rebalance_only',
          },
        ],
      });
    const suspRes = await rtSuspended.ingestOpeningAuctionOpen({
      schemaVersion: 1,
      phase: 'OPEN_0925',
      tradingDay: day2,
      batchId: `${day2}:OPEN_0925`,
      quotes: [
        makeAuctionQuote(
          1,
          '518880.SH',
          'ETF',
          'MATCHED',
          '7400',
          '7407',
          day2,
        ),
        makeAuctionQuote(
          2,
          '159985.SZ',
          'ETF',
          'SUSPENDED',
          '2250',
          null,
          day2,
        ),
      ],
    });
    expect(suspRes.skippedReason).toBeUndefined();
    expect(suspRes.steps).toHaveLength(1);
    expect(
      rtSuspended
        .getAllFills()
        .some((f) => f.securityCode === '159985.SZ' && f.side === 'SELL'),
    ).toBe(false);
  });
});
