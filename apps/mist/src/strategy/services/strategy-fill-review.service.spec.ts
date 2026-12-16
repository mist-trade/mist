import { NotFoundException } from '@nestjs/common';
import { encodeEntryAnchorEnvelopeJson } from '@app/portfolio-engine';
import {
  DataSource,
  Period,
  StrategyAlertStatus,
  StrategyKind,
  StrategyStatus,
} from '@app/shared-data';
import { TimezoneService } from '@app/timezone';
import {
  StrategyFillReviewService,
  decodeEntryAnchorsToYuan,
} from './strategy-fill-review.service';

function createQueryBuilderMock(rows: unknown[]) {
  const qb = {
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    addOrderBy: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue(rows),
  };
  return qb;
}

describe('StrategyFillReviewService', () => {
  describe('decodeEntryAnchorsToYuan', () => {
    it('decodes Li-string entryAnchors into 3-decimal Yuan values', () => {
      const encoded = encodeEntryAnchorEnvelopeJson({
        signalAnchorPriceLi: 3851n,
        initialDefensePriceLi: 3695n,
        entryLowLi: 3710n,
        atr0Li: 52n,
        originPluginId: 'chan-bsp-v1',
      });

      expect(decodeEntryAnchorsToYuan(encoded)).toEqual({
        entryPrice: 3.851,
        defensePrice: 3.695,
        entryLowPrice: 3.71,
        atr0: 0.052,
        originPluginId: 'chan-bsp-v1',
      });
    });

    it('handles optional defense/entryLow/atr0 fields and invalid payloads safely', () => {
      const minimal = encodeEntryAnchorEnvelopeJson({
        signalAnchorPriceLi: 12340n,
        originPluginId: 'plugin-a',
      });

      expect(decodeEntryAnchorsToYuan(minimal)).toEqual({
        entryPrice: 12.34,
        defensePrice: null,
        entryLowPrice: null,
        atr0: null,
        originPluginId: 'plugin-a',
      });
      expect(decodeEntryAnchorsToYuan(null)).toBeNull();
      expect(decodeEntryAnchorsToYuan(undefined)).toBeNull();
      expect(decodeEntryAnchorsToYuan({ bad: 'payload' })).toBeNull();
    });
  });

  function createServiceHarness(fillRows: unknown[] = []) {
    const qb = createQueryBuilderMock(fillRows);
    const definitionRepository = {
      find: jest.fn().mockResolvedValue([]),
    };
    const versionRepository = {
      find: jest.fn().mockResolvedValue([]),
    };
    const securityRepository = {
      find: jest.fn().mockResolvedValue([]),
      findOneBy: jest.fn().mockResolvedValue(null),
    };
    const virtualFillRepository = {
      createQueryBuilder: jest.fn().mockReturnValue(qb),
    };
    const alertEventRepository = {
      find: jest.fn().mockResolvedValue([]),
    };
    const indicatorService = {
      findKData: jest.fn().mockResolvedValue([]),
    };
    const timezoneService = new TimezoneService();

    const service = new StrategyFillReviewService(
      definitionRepository as never,
      versionRepository as never,
      securityRepository as never,
      virtualFillRepository as never,
      alertEventRepository as never,
      indicatorService as never,
      timezoneService,
    );

    return {
      service,
      qb,
      definitionRepository,
      versionRepository,
      securityRepository,
      alertEventRepository,
      indicatorService,
    };
  }

  it('lists active portfolio strategies with ETF precision metadata and sources', async () => {
    const h = createServiceHarness();
    h.definitionRepository.find.mockResolvedValue([
      {
        id: 7,
        name: 'ETF Core Portfolio',
        status: StrategyStatus.ENABLED,
        kind: StrategyKind.DECISION_FLOW,
        targetUniverse: ['510300.SH', '600519.SH'],
        periods: [Period.DAY, Period.FIVE_MIN],
        sources: [DataSource.QMT],
        currentVersionId: 12,
      },
    ]);
    h.versionRepository.find.mockResolvedValue([
      {
        id: 12,
        rule: {
          portfolioAssemblyId: 'etf_core_v1',
          options: {
            portfolioId: 'etf-main',
            sourcesBySecurity: { '510300.SH': ['qmt'] },
          },
        },
      },
    ]);
    h.securityRepository.find.mockResolvedValue([
      { id: 1, code: '510300', name: '沪深300ETF', sourceConfigs: [] },
      {
        id: 2,
        code: '600519',
        name: '贵州茅台',
        sourceConfigs: [
          { source: DataSource.TDX, enabled: true, priority: 10 },
        ],
      },
    ]);

    const result = await h.service.listActivePortfolioStrategies();

    expect(result).toEqual([
      {
        definitionId: 7,
        strategyId: 'etf_core_v1',
        portfolioId: 'etf-main',
        isPortfolioAssembly: true,
        name: 'ETF Core Portfolio',
        periods: [Period.DAY, Period.FIVE_MIN],
        sources: ['qmt'],
        securities: [
          {
            code: '510300',
            name: '沪深300ETF',
            source: 'qmt',
            isEtf: true,
            pricePrecision: 3,
          },
          {
            code: '600519',
            name: '贵州茅台',
            source: 'tdx',
            isEtf: false,
            pricePrecision: 2,
          },
        ],
      },
    ]);
  });

  it('returns K-lines and decoded virtual fills for a security and period', async () => {
    const anchors = encodeEntryAnchorEnvelopeJson({
      signalAnchorPriceLi: 3850n,
      initialDefensePriceLi: 3700n,
      originPluginId: 'chan-bsp-v1',
    });
    const h = createServiceHarness([
      {
        id: '101',
        alertEventId: '501',
        portfolioId: 'default',
        strategyId: 'def-3-v1-p1440',
        securityId: 1,
        securityCode: '510300.SH',
        side: 'BUY',
        quantity: 1000,
        price: '3.852',
        tradingDay: '2026-12-10',
        instruction: {
          fillTime: '2026-12-10T01:35:00.000Z',
          reason: '一买突破',
          entryAnchors: anchors,
        },
        createdAt: new Date('2026-12-10T01:35:00.000Z'),
      },
    ]);
    h.alertEventRepository.find.mockResolvedValue([
      {
        id: 501,
        status: StrategyAlertStatus.DELIVERED,
        updatedAt: new Date('2026-12-10T01:35:05.000Z'),
        strategySignal: {
          signalTime: new Date('2026-12-10T01:30:00.000Z'),
        },
      },
    ]);
    h.securityRepository.findOneBy.mockResolvedValue({
      id: 1,
      code: '510300',
      name: '沪深300ETF',
    });
    h.indicatorService.findKData.mockResolvedValue([
      {
        securityId: 1,
        securityCode: '510300',
        source: DataSource.QMT,
        period: Period.DAY,
        timestamp: new Date('2026-12-09T16:00:00.000Z'),
        type: 'complete',
        open: 3.84,
        high: 3.88,
        low: 3.82,
        close: 3.86,
        volume: '123456',
        amount: '476000',
      },
    ]);

    const res = await h.service.getFillReview({
      strategyId: 'def-3',
      portfolioId: 'default',
      securityCode: '510300.SH',
      period: '1d',
      startDate: '2026-12-01',
      endDate: '2026-12-16',
    });

    expect(res.schemaVersion).toBe(1);
    expect(res.source).toBe('live');
    expect(res.decisions).toEqual([]);
    expect(res.securityCode).toBe('510300');
    expect(res.isEtf).toBe(true);
    expect(res.pricePrecision).toBe(3);
    expect(res.bars).toHaveLength(1);
    expect(res.bars[0].close).toBe(3.86);
    expect(res.fills).toEqual([
      {
        id: '101',
        tradingDay: '2026-12-10',
        fillTime: '2026-12-10T01:35:00.000Z',
        side: 'BUY',
        price: 3.852,
        shares: 1000,
        reason: '一买突破',
        strategyId: 'def-3-v1-p1440',
        portfolioId: 'default',
        entryAnchors: {
          entryPrice: 3.85,
          defensePrice: 3.7,
          entryLowPrice: null,
          atr0: null,
          originPluginId: 'chan-bsp-v1',
        },
        pipeline: {
          signalTime: '2026-12-10T01:30:00.000Z',
          fillTime: '2026-12-10T01:35:00.000Z',
          alertSentAt: '2026-12-10T01:35:05.000Z',
        },
      },
    ]);
    expect(h.qb.andWhere).toHaveBeenCalledWith(
      '(vfe.strategyId = :sid OR vfe.strategyId LIKE :sp)',
      { sid: 'def-3', sp: 'def-3-%' },
    );
  });

  it('throws NotFoundException when security is missing', async () => {
    const h = createServiceHarness();
    await expect(
      h.service.getFillReview({
        securityCode: '999999',
        period: '1d',
      }),
    ).rejects.toThrow(NotFoundException);
  });
});
