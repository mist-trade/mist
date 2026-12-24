import { Test } from '@nestjs/testing';
import { LiveStrategyPersistenceService } from '../live-strategy-persistence.service';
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
          detail: '159981.SZ SELL 未匹配压力 2271 手 (42%)',
        },
      ],
    });

    expect(persistBatch).toHaveBeenCalledTimes(1);
    expect(publishGroupedDeliveries).toHaveBeenCalledTimes(1);
  });
});
