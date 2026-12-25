import { Test } from '@nestjs/testing';
import { LiveStrategyPersistenceService } from '../live-strategy-persistence.service';
import { evaluateOpeningAuctionPreview } from './opening-auction-preview';
import { OpeningAuctionPreviewNotifierService } from './opening-auction-preview-notifier.service';
import { RealtimePortfolioHostService } from './realtime-portfolio-host.service';

describe('OpeningAuctionPreviewNotifierService DI wiring', () => {
  it('injects LiveStrategyPersistenceService via Nest DI instead of erasing union type to Object', async () => {
    const persistBatch = jest.fn().mockResolvedValue([
      {
        alertEventId: 101,
        strategyId: 'def-26-v27-p1440',
        dedupeKey: 'opening-auction-preview-v1:2026-12-24:default:159981.SZ',
      },
    ]);
    const publishGroupedDeliveries = jest.fn().mockResolvedValue(undefined);
    const mockPersistence = {
      persistBatch,
      publishGroupedDeliveries,
    };
    const mockPortfolioHost = {
      mode: 'on',
      getPrimaryStrategyMeta: () => ({
        definitionId: 26,
        versionId: 27,
        strategyId: 'def-26-v27-p1440',
        realtimeSources: ['qmt'],
        ruleSnapshot: {},
      }),
      getIdentityMap: () => ({
        findId: (code: string) => (code === '159981.SZ' ? 17 : undefined),
      }),
    };

    const moduleRef = await Test.createTestingModule({
      providers: [
        OpeningAuctionPreviewNotifierService,
        { provide: RealtimePortfolioHostService, useValue: mockPortfolioHost },
        { provide: LiveStrategyPersistenceService, useValue: mockPersistence },
      ],
    }).compile();

    const notifier = moduleRef.get(OpeningAuctionPreviewNotifierService);
    await notifier.notify({
      shouldAlert: true,
      tradingDay: '2026-12-24',
      batchId: '2026-12-24:PREVIEW_0922',
      message: '【09:22 竞价纠偏】2026-12-24',
      baselineDiagnostic: null,
      previewDiagnostic: null,
      anomalies: [
        {
          securityCode: '159981.SZ',
          kind: 'UNMATCHED_PRESSURE',
          detail: '159981.SZ 盘口未匹配卖盘 2271 手 (42%)',
        },
      ],
    });

    expect(persistBatch).toHaveBeenCalledTimes(1);
    expect(publishGroupedDeliveries).toHaveBeenCalledTimes(1);
  });

  it('resolves true sub-strategyId per securityCode (and deduplicates multi-strategy matches) instead of primary', async () => {
    const persistBatch = jest
      .fn()
      .mockImplementation(async (candidates: any[]) =>
        candidates.map((_, i) => ({ alertEventId: 200 + i })),
      );
    const publishGroupedDeliveries = jest.fn().mockResolvedValue(undefined);
    const metaById = new Map<string, any>([
      [
        'BullTrend_512100',
        {
          definitionId: 26,
          versionId: 27,
          strategyId: 'BullTrend_512100',
          realtimeSources: ['qmt'],
          ruleSnapshot: { role: 'bull' },
        },
      ],
      [
        'PureBear5_Bond',
        {
          definitionId: 26,
          versionId: 27,
          strategyId: 'PureBear5_Bond',
          realtimeSources: ['qmt'],
          ruleSnapshot: { role: 'bond' },
        },
      ],
    ]);
    const notifier = new OpeningAuctionPreviewNotifierService(
      {
        mode: 'on',
        getPrimaryStrategyMeta: () => metaById.get('BullTrend_512100'),
        getStrategyMeta: (id: string) => metaById.get(id) ?? null,
        getIdentityMap: () => ({
          findId: (code: string) =>
            code === '511260.SH' ? 19 : code === '159985.SZ' ? 16 : undefined,
        }),
      } as any,
      { persistBatch, publishGroupedDeliveries } as any,
    );

    await notifier.notify({
      shouldAlert: true,
      tradingDay: '2026-12-25',
      batchId: '2026-12-25:PREVIEW_0922',
      message: 'preview',
      baselineDiagnostic: {
        signalTime: '2026-12-24T07:01:00.000Z',
        sellOrders: [],
        presizedCashBufferBuys: [],
        finalIntents: [],
        intentPreviews: [
          {
            strategyId: 'PureBear5_Bond',
            securityCode: '511260.SH',
            previewDirection: 'BUY',
            estimatedShares: 100,
            estimatedAmountLi: '100000',
            estimatedAmountYuan: 100,
            referencePriceYuan: 138.2,
            skipReason: null,
          },
          {
            strategyId: 'PureBear5_Comm4',
            securityCode: '159985.SZ',
            previewDirection: 'BUY',
            estimatedShares: 15800,
            estimatedAmountLi: '34681000',
            estimatedAmountYuan: 34681,
            referencePriceYuan: 2.195,
            skipReason: null,
          },
        ],
      },
      previewDiagnostic: {
        signalTime: '2026-12-24T07:01:00.000Z',
        sellOrders: [],
        presizedCashBufferBuys: [],
        finalIntents: [
          { strategyId: 'PureBear5_Bond', securityCode: '511260.SH' },
          { strategyId: 'PureBear5_Comm4', securityCode: '159985.SZ' },
          { strategyId: 'cys-cyc-dual-core', securityCode: '159985.SZ' },
        ],
        intentPreviews: [],
      },
      anomalies: [
        {
          securityCode: '511260.SH',
          kind: 'UNMATCHED_PRESSURE',
          detail: '511260.SH 盘口未匹配卖盘 132 手 (52%)',
        },
        {
          securityCode: '159985.SZ',
          kind: 'UNMATCHED_PRESSURE',
          detail: '159985.SZ 盘口未匹配买盘 500 手 (30%)',
        },
      ],
    });

    const saved = persistBatch.mock.calls[0][0];
    const bondCandidate = saved.find(
      (c: any) => c.contextSnapshot.portfolioAlert.securityCode === '511260.SH',
    );
    const commCandidate = saved.find(
      (c: any) => c.contextSnapshot.portfolioAlert.securityCode === '159985.SZ',
    );
    expect(bondCandidate.contextSnapshot.portfolioAlert.strategyId).toBe(
      'PureBear5_Bond',
    );
    expect(bondCandidate.contextSnapshot.portfolioAlert.strategyId).not.toBe(
      'BullTrend_512100',
    );
    expect(commCandidate.contextSnapshot.portfolioAlert.strategyId).toBe(
      'PureBear5_Comm4, cys-cyc-dual-core',
    );
  });

  it('silences UNMATCHED_PRESSURE for pure SKIP securities while keeping TOLERANCE_BAND_FLIP alerts and Chinese unmatched labels', () => {
    const makeRebalancer = (mode: 'skip_always' | 'flip_on_gap'): any => ({
      planSellOrders: () => [],
      planBuyOrders: ({ slice }: any) => {
        const px = slice.barsBySecurity.get('511260.SH')?.close ?? 100;
        if (mode === 'skip_always' || px < 105) {
          return [];
        }
        return [
          {
            orderId: 'ord-1',
            strategyId: 'PureBear5_Bond',
            securityCode: '511260.SH',
            side: 'BUY',
            sizing: { kind: 'EXACT_SHARES', shares: 100 },
          },
        ];
      },
    });
    const baseInput = {
      hasDeferredSells: false,
      deferredSellCodes: [],
      pendingBatch: {
        signalTime: new Date('2026-12-24T07:01:00.000Z'),
        sellOrders: [],
        presizedCashBufferBuys: [],
        finalIntents: [
          {
            strategyId: 'PureBear5_Bond',
            securityCode: '511260.SH',
            mode: 'WEIGHT' as const,
            targetWeight: 0.2,
            effectiveTime: new Date('2026-12-24T07:01:00.000Z'),
            source: 'ALPHA' as const,
          },
        ],
      } as any,
      ledger: {
        cashPoolMode: 'SHARED_POOL' as const,
        totalPhysicalCashLi: 500_000_000n,
        availableCashByStrategyLi: new Map([['SHARED_POOL', 500_000_000n]]),
        logicalPositions: new Map(),
        physicalPositions: new Map(),
      } as any,
      latestBars: new Map([
        [
          '511260.SH',
          {
            securityCode: '511260.SH',
            source: 'qmt' as const,
            period: 1440,
            timestamp: new Date('2026-12-24T00:00:00.000Z'),
            open: 100,
            high: 100,
            low: 100,
            close: 100,
            volume: '1000',
            amount: '100000',
            type: 'complete' as const,
          },
        ],
      ]),
      lotSizeBySecurity: new Map([['511260.SH', 100]]),
    };
    const quote = {
      securityCode: '511260.SH',
      source: 'qmt' as const,
      assetClass: 'ETF' as const,
      auctionStatus: 'MATCHED' as const,
      eventTimeMs: Date.parse('2026-12-25T01:22:30.000Z'),
      preCloseLi: '100000',
      openPriceLi: null,
      indicativePriceLi: '100000',
      auctionVolumeLots: 120,
      bidVol1Lots: 120,
      askVol1Lots: 120,
      unmatchedSide: 'SELL' as const,
      unmatchedLots: 132,
      limitUpLi: '110000',
      limitDownLi: '90000',
      iopvLi: '105000',
    };

    const silentAlert = evaluateOpeningAuctionPreview({
      ...baseInput,
      batch: {
        tradingDay: '2026-12-25',
        phase: 'PREVIEW_0922',
        batchId: '2026-12-25:PREVIEW_0922',
        quotes: [quote],
      } as any,
      getRebalancer: () => makeRebalancer('skip_always'),
    });
    expect(silentAlert.shouldAlert).toBe(false);
    expect(silentAlert.anomalies).toHaveLength(0);

    const flipAlert = evaluateOpeningAuctionPreview({
      ...baseInput,
      batch: {
        tradingDay: '2026-12-25',
        phase: 'PREVIEW_0922',
        batchId: '2026-12-25:PREVIEW_0922',
        quotes: [{ ...quote, indicativePriceLi: '106000' }],
      } as any,
      getRebalancer: () => makeRebalancer('flip_on_gap'),
    });
    expect(flipAlert.shouldAlert).toBe(true);
    expect(flipAlert.anomalies.map((a) => a.kind)).toContain(
      'TOLERANCE_BAND_FLIP',
    );
    const unmatched = flipAlert.anomalies.find(
      (a) => a.kind === 'UNMATCHED_PRESSURE',
    );
    expect(unmatched?.detail).toContain('盘口未匹配卖盘');
    expect(unmatched?.detail).not.toContain(' SELL ');
  });
});
