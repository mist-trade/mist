import { Test, TestingModule } from '@nestjs/testing';
import { IndicatorService } from './indicator.service';
import { getRepositoryToken } from '@nestjs/typeorm';
import { DataSource, Period, Security, K } from '@app/shared-data';
import { DataSourceService } from '../sources/services';
import { CanonicalPolicyLoader } from '@app/strategy';

describe('IndicatorService', () => {
  let service: IndicatorService;

  const close = Array.from(
    { length: 80 },
    (_, index) => 100 + Math.sin(index / 3) * 5 + index * 0.7,
  );
  const high = close.map((value, index) => value + 2 + (index % 4) * 0.1);
  const low = close.map((value, index) => value - 2 - (index % 3) * 0.1);

  const mockSecurityRepository = {
    find: jest.fn(),
    findOneBy: jest.fn(),
  };

  const canonicalBuilder = {
    select: jest.fn().mockReturnThis(),
    addSelect: jest.fn().mockReturnThis(),
    leftJoin: jest.fn().mockReturnThis(),
    where: jest.fn().mockReturnThis(),
    andWhere: jest.fn().mockReturnThis(),
    orderBy: jest.fn().mockReturnThis(),
    limit: jest.fn().mockReturnThis(),
    getMany: jest.fn().mockResolvedValue([]),
  };

  const mockKRepository = {
    find: jest.fn(),
    createQueryBuilder: jest.fn().mockReturnValue(canonicalBuilder),
  };

  const mockDataSourceService = {
    select: jest.fn().mockReturnValue('ef'),
    getDefault: jest.fn().mockReturnValue(DataSource.EAST_MONEY),
  };

  beforeEach(async () => {
    const module: TestingModule = await Test.createTestingModule({
      providers: [
        IndicatorService,
        {
          provide: getRepositoryToken(Security),
          useValue: mockSecurityRepository,
        },
        {
          provide: getRepositoryToken(K),
          useValue: mockKRepository,
        },
        {
          provide: DataSourceService,
          useValue: mockDataSourceService,
        },
      ],
    }).compile();

    service = module.get<IndicatorService>(IndicatorService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('keeps the MACD response shape and aligned first complete value', async () => {
    const result = await service.runMACD(close);

    expect(result.begIndex).toBe(33);
    expect(result.nbElement).toBe(result.macd.length);
    expect(Array.isArray(result.macd)).toBe(true);
    expect(Array.isArray(result.signal)).toBe(true);
    expect(Array.isArray(result.histogram)).toBe(true);
    expect(result.macd).toHaveLength(47);
    expect(result.signal).toHaveLength(result.macd.length);
    expect(result.histogram).toHaveLength(result.macd.length);
    expect(result.macd[0]).toBeCloseTo(4.010272, 6);
    expect(result.signal[0]).toBeCloseTo(5.290475, 6);
    expect(result.histogram[0]).toBeCloseTo(-1.280203, 6);
  });

  it('calculates MACD from database decimal strings', async () => {
    const roundedClose = close.map((value) => Number(value.toFixed(2)));
    const result = await service.runMACD(
      roundedClose.map((value) => value.toFixed(2)) as unknown as number[],
    );
    const expected = await service.runMACD(roundedClose);

    expect(result.macd).toHaveLength(47);
    expect(result.macd[0]).toBeCloseTo(expected.macd[0], 10);
    expect(result.signal[0]).toBeCloseTo(expected.signal[0], 10);
    expect(result.histogram[0]).toBeCloseTo(expected.histogram[0], 10);
  });

  it('keeps KDJ fields aligned using the catalog default (9,3,3) after the fix', async () => {
    const result = await service.runKDJ({
      high,
      low,
      close,
    });

    expect(result.begIndex).toBe(12);
    expect(result.nbElement).toBe(result.K.length);
    expect(Array.isArray(result.K)).toBe(true);
    expect(Array.isArray(result.D)).toBe(true);
    expect(Array.isArray(result.J)).toBe(true);
    expect(result.K).toHaveLength(68);
    expect(result.D).toHaveLength(result.K.length);
    expect(result.J).toHaveLength(result.K.length);
    expect(result.K[0]).toBeCloseTo(41.904921, 6);
    expect(result.D[0]).toBeCloseTo(56.713644, 6);
    expect(result.J[0]).toBeCloseTo(12.287475, 6);
    expect(result.J[0]).toBeCloseTo(3 * result.K[0] - 2 * result.D[0], 10);
  });

  it('keeps direct indicator array outputs finite and aligned', async () => {
    const atr = await service.runATR({ high, low, close, period: 14 });
    const dualMA = await service.runDualMA({
      close,
      shortPeriod: 13,
      longPeriod: 60,
    });

    expect(atr).toHaveLength(66);
    expect(dualMA.shortMA).toHaveLength(68);
    expect(dualMA.longMA).toHaveLength(21);
    expect(atr[0]).toBeCloseTo(4.273998, 6);
    expect(dualMA.shortMA[0]).toBeCloseTo(105.944811, 6);
    expect(dualMA.longMA[0]).toBeCloseTo(120.758567, 6);
    expect(
      [...atr, ...dualMA.shortMA, ...dualMA.longMA].every(Number.isFinite),
    ).toBe(true);
  });

  it('reads canonical segments with the Period enum value', async () => {
    jest.spyOn(CanonicalPolicyLoader, 'load').mockReturnValue({
      version: 'test-policy',
      defaults: { '1': [{ source: DataSource.QMT }] },
    } as never);
    mockSecurityRepository.findOneBy.mockResolvedValue({
      id: 1,
      code: '000001',
    });

    await service.findKData({
      code: '000001',
      period: Period.ONE_MIN,
      startDate: new Date('2026-07-02T09:30:00+08:00'),
      endDate: new Date('2026-07-02T10:30:00+08:00'),
    });

    expect(mockKRepository.createQueryBuilder).toHaveBeenCalledWith('k');
    expect(canonicalBuilder.leftJoin).toHaveBeenCalledWith(
      'k.kExtensionQmt',
      'kExtQmt',
    );
    expect(canonicalBuilder.addSelect).toHaveBeenCalledWith([
      'kExtQmt.id',
      'kExtQmt.suspendFlag',
    ]);
    expect(canonicalBuilder.andWhere).toHaveBeenCalledWith(
      'k.period = :period',
      { period: Period.ONE_MIN },
    );
    expect(canonicalBuilder.andWhere).toHaveBeenCalledWith(
      'k.source = :source',
      { source: DataSource.QMT },
    );
  });

  it('propagates kExtensionQmt.suspendFlag and omits it when extension is absent', async () => {
    jest.spyOn(CanonicalPolicyLoader, 'load').mockReturnValue({
      version: 'test-policy',
      defaults: { '1': [{ source: DataSource.QMT }] },
    } as never);
    mockSecurityRepository.findOneBy.mockResolvedValue({
      id: 1,
      code: '000001',
    });
    canonicalBuilder.getMany.mockResolvedValueOnce([
      {
        id: 10,
        securityId: 1,
        source: DataSource.QMT,
        period: Period.ONE_MIN,
        timestamp: new Date('2026-07-02T09:30:00+08:00'),
        open: '10.00',
        high: '10.50',
        low: '9.80',
        close: '10.20',
        volume: '0',
        amount: '0',
        kExtensionQmt: { id: 99, suspendFlag: 1 },
      },
      {
        id: 11,
        securityId: 1,
        source: DataSource.QMT,
        period: Period.ONE_MIN,
        timestamp: new Date('2026-07-02T09:31:00+08:00'),
        open: '10.20',
        high: '10.60',
        low: '10.00',
        close: '10.40',
        volume: '100',
        amount: '1040',
        kExtensionQmt: null,
      },
    ]);

    const bars = await service.findKData({
      code: '000001',
      period: Period.ONE_MIN,
      startDate: new Date('2026-07-02T09:30:00+08:00'),
      endDate: new Date('2026-07-02T10:30:00+08:00'),
    });

    expect(bars).toHaveLength(2);
    expect(bars[0].isSuspended).toBe(true);
    expect('isSuspended' in bars[1]).toBe(false);
  });
});
