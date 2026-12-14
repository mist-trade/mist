import { VirtualFillLogService } from './virtual-fill-log.service';

describe('VirtualFillLogService', () => {
  it('projects only ledger columns and omits instruction JSON in loadBySecurity', async () => {
    const repo = {
      find: jest.fn().mockResolvedValue([
        {
          id: '10',
          alertEventId: '42',
          securityId: 9,
          securityCode: '000001',
          side: 'BUY',
          quantity: 100,
          price: '12.500',
          fees: '5000',
          netAmount: '-1255000',
          tradingDay: '2026-08-12',
        },
      ]),
      insert: jest.fn(),
    };
    const service = new VirtualFillLogService(repo as never);

    const fills = await service.loadBySecurity(9);

    expect(repo.find).toHaveBeenCalledWith({
      select: {
        id: true,
        alertEventId: true,
        securityId: true,
        securityCode: true,
        side: true,
        quantity: true,
        price: true,
        fees: true,
        netAmount: true,
        tradingDay: true,
      },
      where: { securityId: 9 },
      order: { id: 'ASC' },
    });
    expect(fills).toEqual([
      {
        idempotencyKey: '42',
        securityId: 9,
        securityCode: '000001',
        side: 'BUY',
        quantity: 100,
        priceLi: 12_500n,
        feesLi: 5_000n,
        netAmountLi: -1_255_000n,
        tradingDay: '2026-08-12',
        instruction: undefined,
      },
    ]);
  });

  it('swallows duplicate entry error in append as an idempotent no-op', async () => {
    const repo = {
      find: jest.fn(),
      insert: jest
        .fn()
        .mockRejectedValueOnce({ code: 'ER_DUP_ENTRY', errno: 1062 }),
    };
    const service = new VirtualFillLogService(repo as never);

    await expect(
      service.append({
        idempotencyKey: '42',
        securityId: 9,
        securityCode: '000001',
        side: 'BUY',
        quantity: 100,
        priceLi: 12_500n,
        feesLi: 5_000n,
        netAmountLi: -1_255_000n,
        tradingDay: '2026-08-12',
      }),
    ).resolves.toBeUndefined();
  });

  it('registers securityId <-> securityCode in SecurityIdentityMap and supports loadBySecurityCode', async () => {
    const repo = {
      find: jest.fn().mockResolvedValue([]),
      insert: jest.fn().mockResolvedValue(undefined),
    };
    const service = new VirtualFillLogService(repo as never);

    await service.append({
      idempotencyKey: '77',
      securityId: 9,
      securityCode: '000001.SZ',
      side: 'BUY',
      quantity: 100,
      priceLi: 12_500n,
      feesLi: 5_000n,
      netAmountLi: -1_255_000n,
      tradingDay: '2026-08-12',
    });

    expect(service.getIdentityMap().requireId('000001.SZ')).toBe(9);
    expect(service.getIdentityMap().requireCode(9)).toBe('000001.SZ');

    await service.loadBySecurityCode('000001.SZ');
    expect(repo.find).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { securityId: 9 },
      }),
    );
  });

  it('loads all account fills ordered by id ASC in loadAll() for shared cash pool folding', async () => {
    const repo = {
      find: jest.fn().mockResolvedValue([
        {
          id: '1',
          alertEventId: '101',
          securityId: 9,
          securityCode: '000001.SZ',
          side: 'BUY',
          quantity: 100,
          price: '10.000',
          fees: '5000',
          netAmount: '-1005000',
          tradingDay: '2026-08-11',
        },
        {
          id: '2',
          alertEventId: '102',
          securityId: 10,
          securityCode: '600519.SH',
          side: 'BUY',
          quantity: 200,
          price: '20.500',
          fees: '5000',
          netAmount: '-4105000',
          tradingDay: '2026-08-12',
        },
      ]),
      insert: jest.fn(),
    };
    const service = new VirtualFillLogService(repo as never);

    const fills = await service.loadAll();

    expect(repo.find).toHaveBeenCalledWith({
      select: {
        id: true,
        alertEventId: true,
        securityId: true,
        securityCode: true,
        side: true,
        quantity: true,
        price: true,
        fees: true,
        netAmount: true,
        tradingDay: true,
      },
      order: { id: 'ASC' },
    });
    expect(fills).toHaveLength(2);
    expect(fills.map((f) => f.securityCode)).toEqual([
      '000001.SZ',
      '600519.SH',
    ]);
    expect(fills[0].netAmountLi).toBe(-1_005_000n);
    expect(fills[1].netAmountLi).toBe(-4_105_000n);
    expect(service.getIdentityMap().requireId('600519.SH')).toBe(10);
  });

  it('normalizes DB Date / ISO tradingDay into Shanghai YYYY-MM-DD and keeps plain YYYY-MM-DD', async () => {
    const baseRow = {
      securityId: 9,
      securityCode: '000001',
      side: 'BUY' as const,
      quantity: 100,
      price: '12.500',
      fees: '5000',
      netAmount: '-1255000',
    };
    const repo = {
      find: jest.fn().mockResolvedValue([
        {
          ...baseRow,
          id: '10',
          alertEventId: '42',
          tradingDay: new Date('2026-12-08T16:00:00.000Z'),
        },
        {
          ...baseRow,
          id: '11',
          alertEventId: '43',
          tradingDay: '2026-12-08T16:00:00.000Z',
        },
        {
          ...baseRow,
          id: '12',
          alertEventId: '44',
          tradingDay: '2026-12-09',
        },
      ]),
      insert: jest.fn(),
    };
    const service = new VirtualFillLogService(repo as never);

    const fills = await service.loadAll();

    expect(fills.map((fill) => fill.tradingDay)).toEqual([
      '2026-12-09',
      '2026-12-09',
      '2026-12-09',
    ]);
  });
});
