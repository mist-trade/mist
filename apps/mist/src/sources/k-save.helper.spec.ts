import { DataSource, K, Period, Security } from '@app/shared-data';
import {
  K_CONFLICT_COLUMNS,
  K_SAVE_BATCH_SIZE,
  K_UPSERT_COLUMNS,
  saveBaseK,
} from './k-save.helper';

const insertBuilder = {
  insert: jest.fn().mockReturnThis(),
  into: jest.fn().mockReturnThis(),
  values: jest.fn().mockReturnThis(),
  orUpdate: jest.fn().mockReturnThis(),
  updateEntity: jest.fn().mockReturnThis(),
  execute: jest.fn().mockResolvedValue(undefined),
};

describe('saveBaseK', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('upserts base K rows once and returns saved rows by timestamp', async () => {
    const timestamp = new Date('2026-07-04T09:30:00.000Z');
    const savedK = Object.assign(new K(), { id: 7, timestamp });
    const manager = {
      create: jest.fn((entity, payload) =>
        Object.assign(new entity(), payload),
      ),
      createQueryBuilder: jest.fn(() => insertBuilder),
      find: jest.fn().mockResolvedValue([savedK]),
    } as any;
    const security = { id: 42 } as Security;

    const saved = await saveBaseK(
      manager,
      [
        {
          timestamp,
          open: 10,
          high: 11,
          low: 9,
          close: 10.5,
          volume: '1234.2',
          amount: null,
        },
      ],
      security,
      DataSource.TDX,
      Period.ONE_MIN,
    );

    expect(insertBuilder.into).toHaveBeenCalledWith(K);
    expect(insertBuilder.values).toHaveBeenCalledWith([
      expect.objectContaining({
        securityId: 42,
        source: DataSource.TDX,
        period: Period.ONE_MIN,
        timestamp,
        volume: '1234.2',
        amount: null,
      }),
    ]);
    expect(insertBuilder.orUpdate).toHaveBeenCalledWith(
      K_UPSERT_COLUMNS,
      K_CONFLICT_COLUMNS,
    );
    expect(manager.find).toHaveBeenCalledWith(K, {
      where: {
        security: { id: 42 },
        source: DataSource.TDX,
        period: Period.ONE_MIN,
        timestamp: expect.any(Object),
      },
    });
    expect(saved.get(timestamp.getTime())).toBe(savedK);
  });

  it.each([
    ['NaN', { open: Number.NaN }],
    ['positive infinity', { high: Number.POSITIVE_INFINITY }],
    ['negative infinity', { low: Number.NEGATIVE_INFINITY }],
    ['missing value', { close: undefined }],
    ['non-number value', { open: '10.5' }],
  ])(
    'rejects a %s required price before creating or inserting K rows',
    async (_caseName, invalidPrice) => {
      const timestamp = new Date('2026-07-04T09:30:00.000Z');
      const manager = {
        create: jest.fn(),
        createQueryBuilder: jest.fn(() => insertBuilder),
        find: jest.fn(),
      } as any;

      await expect(
        saveBaseK(
          manager,
          [
            {
              timestamp,
              open: 10,
              high: 11,
              low: 9,
              close: 10.5,
              volume: null,
              amount: null,
              ...invalidPrice,
            } as any,
          ],
          { id: 42 } as Security,
          DataSource.TDX,
          Period.ONE_MIN,
        ),
      ).rejects.toThrow(
        /Invalid required K prices at row 0 \(timestamp=2026-07-04T09:30:00.000Z\): .* must be finite numbers/,
      );

      expect(manager.create).not.toHaveBeenCalled();
      expect(manager.createQueryBuilder).not.toHaveBeenCalled();
      expect(insertBuilder.execute).not.toHaveBeenCalled();
    },
  );

  it('accepts explicit numeric zero for every required price', async () => {
    const timestamp = new Date('2026-07-04T09:30:00.000Z');
    const savedK = Object.assign(new K(), { id: 8, timestamp });
    const manager = {
      create: jest.fn((entity, payload) =>
        Object.assign(new entity(), payload),
      ),
      createQueryBuilder: jest.fn(() => insertBuilder),
      find: jest.fn().mockResolvedValue([savedK]),
    } as any;

    await expect(
      saveBaseK(
        manager,
        [
          {
            timestamp,
            open: 0,
            high: 0,
            low: 0,
            close: 0,
            volume: null,
            amount: null,
          },
        ],
        { id: 42 } as Security,
        DataSource.QMT,
        Period.DAY,
      ),
    ).resolves.toEqual(new Map([[timestamp.getTime(), savedK]]));

    expect(insertBuilder.execute).toHaveBeenCalledTimes(1);
  });

  it.each(['01', '1.0', '+1', '-0', '1.000000000'])(
    'rejects non-canonical quantity %s before persistence',
    async (volume) => {
      const manager = {
        create: jest.fn(),
        createQueryBuilder: jest.fn(() => insertBuilder),
        find: jest.fn(),
      } as any;

      await expect(
        saveBaseK(
          manager,
          [
            {
              timestamp: new Date('2026-07-04T09:30:00.000Z'),
              open: 10,
              high: 11,
              low: 9,
              close: 10.5,
              volume,
              amount: null,
            },
          ],
          { id: 42 } as Security,
          DataSource.TDX,
          Period.ONE_MIN,
        ),
      ).rejects.toThrow('canonical unsigned Decimal8 string');
      expect(manager.create).not.toHaveBeenCalled();
    },
  );

  it('returns an empty Map without executing any database query for empty input', async () => {
    const manager = {
      create: jest.fn(),
      createQueryBuilder: jest.fn(() => insertBuilder),
      find: jest.fn(),
    } as any;

    const saved = await saveBaseK(
      manager,
      [],
      { id: 42 } as Security,
      DataSource.QMT,
      Period.DAY,
    );

    expect(saved.size).toBe(0);
    expect(manager.create).not.toHaveBeenCalled();
    expect(manager.createQueryBuilder).not.toHaveBeenCalled();
    expect(manager.find).not.toHaveBeenCalled();
    expect(insertBuilder.execute).not.toHaveBeenCalled();
  });

  it('validates all rows upfront and chunks upsert and readback queries into 500-row batches', async () => {
    const totalRows = K_SAVE_BATCH_SIZE + 1;
    const baseMs = Date.parse('2026-07-04T09:30:00.000Z');
    const rows = Array.from({ length: totalRows }, (_, idx) => ({
      timestamp: new Date(baseMs + idx * 60_000),
      open: 10,
      high: 11,
      low: 9,
      close: 10.5,
      volume: '100',
      amount: '1050',
    }));
    const savedRows = rows.map((row, idx) =>
      Object.assign(new K(), { id: idx + 1, timestamp: row.timestamp }),
    );
    const manager = {
      create: jest.fn((entity, payload) =>
        Object.assign(new entity(), payload),
      ),
      createQueryBuilder: jest.fn(() => insertBuilder),
      find: jest
        .fn()
        .mockResolvedValueOnce(savedRows.slice(0, K_SAVE_BATCH_SIZE))
        .mockResolvedValueOnce(savedRows.slice(K_SAVE_BATCH_SIZE)),
    } as any;

    const saved = await saveBaseK(
      manager,
      rows,
      { id: 42 } as Security,
      DataSource.QMT,
      Period.ONE_MIN,
    );

    expect(insertBuilder.values).toHaveBeenCalledTimes(2);
    expect(insertBuilder.values.mock.calls[0][0]).toHaveLength(
      K_SAVE_BATCH_SIZE,
    );
    expect(insertBuilder.values.mock.calls[1][0]).toHaveLength(1);
    expect(insertBuilder.execute).toHaveBeenCalledTimes(2);
    expect(manager.find).toHaveBeenCalledTimes(2);
    expect(saved.size).toBe(totalRows);
    expect(saved.get(rows[0].timestamp.getTime())).toBe(savedRows[0]);
    expect(saved.get(rows[totalRows - 1].timestamp.getTime())).toBe(
      savedRows[totalRows - 1],
    );
  });

  it('fails closed on invalid final row in multi-batch input with zero DB writes', async () => {
    const totalRows = K_SAVE_BATCH_SIZE + 1;
    const baseMs = Date.parse('2026-07-04T09:30:00.000Z');
    const rows = Array.from({ length: totalRows }, (_, idx) => ({
      timestamp: new Date(baseMs + idx * 60_000),
      open: 10,
      high: 11,
      low: 9,
      close: idx === totalRows - 1 ? Number.NaN : 10.5,
      volume: '100',
      amount: '1050',
    }));
    const manager = {
      create: jest.fn(),
      createQueryBuilder: jest.fn(() => insertBuilder),
      find: jest.fn(),
    } as any;

    await expect(
      saveBaseK(
        manager,
        rows,
        { id: 42 } as Security,
        DataSource.QMT,
        Period.ONE_MIN,
      ),
    ).rejects.toThrow(/Invalid required K prices at row 500/);

    expect(manager.create).not.toHaveBeenCalled();
    expect(manager.createQueryBuilder).not.toHaveBeenCalled();
    expect(insertBuilder.execute).not.toHaveBeenCalled();
  });
});
