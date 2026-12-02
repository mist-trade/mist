import { Test, TestingModule } from '@nestjs/testing';
import { HttpStatus } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { AxiosInstance } from 'axios';
import { DataSource as TypeOrmDataSource } from 'typeorm';
import {
  DataSource,
  K,
  KExtensionQmt,
  Period,
  Security,
} from '@app/shared-data';
import { UtilsService } from '@app/utils';
import { PeriodMappingService } from '../services';
import { DATASOURCE_HTTP_TIMEOUT_MS } from '../constants';
import {
  QMT_CANONICAL_DIVIDEND_TYPE,
  QMT_PRE_CLOSE_BATCH_SIZE,
  QmtSource,
} from './qmt-source.service';
import { QmtResponse } from './types';
import { createInsertBuilderMock } from '../testing/typeorm-mock-helpers';

describe('QmtSource', () => {
  let service: QmtSource;
  let mockAxiosPost: jest.Mock;
  let mockTypeOrmDataSource: jest.Mocked<TypeOrmDataSource>;
  let createAxiosInstance: jest.Mock;

  beforeEach(async () => {
    mockAxiosPost = jest.fn();
    const mockAxiosInstance = {
      post: mockAxiosPost,
    } as unknown as jest.Mocked<AxiosInstance>;
    createAxiosInstance = jest.fn(() => mockAxiosInstance);
    mockTypeOrmDataSource = {
      transaction: jest.fn(),
    } as unknown as jest.Mocked<TypeOrmDataSource>;

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        QmtSource,
        {
          provide: ConfigService,
          useValue: {
            get: jest.fn((key: string) => {
              if (key === 'QMT_BASE_URL') return 'http://127.0.0.1:9002';
              return undefined;
            }),
          },
        },
        {
          provide: UtilsService,
          useValue: {
            createAxiosInstance,
          },
        },
        {
          provide: PeriodMappingService,
          useValue: {
            toSourceFormat: jest.fn((period: Period, source: DataSource) => {
              if (source !== DataSource.QMT) return null;
              return {
                [Period.ONE_MIN]: '1m',
                [Period.THREE_MIN]: '3m',
                [Period.FIVE_MIN]: '5m',
                [Period.FIFTEEN_MIN]: '15m',
                [Period.THIRTY_MIN]: '30m',
                [Period.SIXTY_MIN]: '1h',
                [Period.DAY]: '1d',
                [Period.WEEK]: '1w',
                [Period.MONTH]: '1mon',
                [Period.QUARTER]: '1q',
                [Period.HALF_YEAR]: '1hy',
                [Period.YEAR]: '1y',
              }[period];
            }),
            isSupported: jest.fn((period: Period, source: DataSource) => {
              return (
                source === DataSource.QMT &&
                [
                  Period.ONE_MIN,
                  Period.THREE_MIN,
                  Period.FIVE_MIN,
                  Period.FIFTEEN_MIN,
                  Period.THIRTY_MIN,
                  Period.SIXTY_MIN,
                  Period.DAY,
                  Period.WEEK,
                  Period.MONTH,
                  Period.QUARTER,
                  Period.HALF_YEAR,
                  Period.YEAR,
                ].includes(period)
              );
            }),
          },
        },
        {
          provide: TypeOrmDataSource,
          useValue: mockTypeOrmDataSource,
        },
      ],
    }).compile();

    service = module.get<QmtSource>(QmtSource);
  });

  it('uses QMT_BASE_URL with the shared datasource HTTP timeout', () => {
    expect(createAxiosInstance).toHaveBeenCalledWith({
      baseURL: 'http://127.0.0.1:9002',
      timeout: DATASOURCE_HTTP_TIMEOUT_MS,
    });
  });

  it('posts native get_market_data_ex payload and maps columnar minute data', async () => {
    mockAxiosPost.mockResolvedValueOnce({
      data: {
        ok: true,
        provider: 'qmt',
        data: {
          marketData: {
            '000001.SH': {
              open: { '20260703143000': 11.1 },
              high: { '20260703143000': 11.5 },
              low: { '20260703143000': 10.9 },
              close: { '20260703143000': 11.3 },
              volume: { '20260703143000': '1200.00000000' },
              amount: { '20260703143000': '13560.25000000' },
              stime: { '20260703143000': '20260703143000' },
              preClose: { '20260703143000': 10.8 },
              openInterest: { '20260703143000': 22 },
              suspendFlag: { '20260703143000': 0 },
              settelementPrice: { '20260703143000': 11.2 },
            },
          },
        },
        meta: null,
        error: null,
      },
    });

    const rows = await service.fetchK({
      code: '000001',
      formatCode: '000001.SH',
      period: Period.THREE_MIN,
      startDate: new Date('2026-07-03T09:30:00+08:00'),
      endDate: new Date('2026-07-03T15:00:00+08:00'),
    });

    expect(mockAxiosPost).toHaveBeenCalledWith('/v1/bars/query', {
      fields: expect.arrayContaining([
        'open',
        'high',
        'low',
        'close',
        'volume',
        'amount',
        'stime',
        'preClose',
        'openInterest',
        'suspendFlag',
      ]),
      stock_list: ['000001.SH'],
      period: '3m',
      start_time: '20260703093000',
      end_time: '20260703150000',
      count: -1,
      dividend_type: 'front_ratio',
      fill_data: false,
      include_raw: false,
    });
    expect(rows).toEqual([
      {
        timestamp: new Date('2026-07-03T14:30:00+08:00'),
        open: 11.1,
        high: 11.5,
        low: 10.9,
        close: 11.3,
        volume: '120000',
        amount: '13560.25',
        period: Period.THREE_MIN,
        extensions: {
          preClose: 10.8,
          openInterest: 22,
          suspendFlag: 0,
          settle: 11.2,
        },
      },
    ]);
  });

  it('fails closed for fractional QMT lots (volume must be integral)', async () => {
    mockAxiosPost.mockResolvedValueOnce({
      data: {
        ok: true,
        provider: 'qmt',
        data: {
          marketData: {
            '000001.SH': {
              open: { '20260703143000': 11.1 },
              high: { '20260703143000': 11.5 },
              low: { '20260703143000': 10.9 },
              close: { '20260703143000': 11.3 },
              volume: { '20260703143000': '1200.125' },
              amount: { '20260703143000': '13560.25' },
              stime: { '20260703143000': '20260703143000' },
            },
          },
        },
        meta: null,
        error: null,
      },
    });

    await expect(
      service.fetchK({
        code: '000001',
        formatCode: '000001.SH',
        period: Period.THREE_MIN,
        startDate: new Date('2026-07-03T09:30:00+08:00'),
        endDate: new Date('2026-07-03T15:00:00+08:00'),
      }),
    ).rejects.toThrow('QMT_INVALID_FRACTIONAL_VOLUME');
  });

  it('keeps an otherwise valid QMT row when volume and amount are null', async () => {
    const rowKey = '20260703143000';
    mockAxiosPost.mockResolvedValueOnce({
      data: {
        ok: true,
        provider: 'qmt',
        data: {
          marketData: {
            '000001.SH': {
              open: { [rowKey]: 11.1 },
              high: { [rowKey]: 11.5 },
              low: { [rowKey]: 10.9 },
              close: { [rowKey]: 11.3 },
              volume: { [rowKey]: null },
              amount: { [rowKey]: null },
              stime: { [rowKey]: rowKey },
            },
          },
        },
        meta: null,
        error: null,
      },
    });

    const rows = await service.fetchK({
      code: '000001',
      formatCode: '000001.SH',
      period: Period.ONE_MIN,
      startDate: new Date('2026-07-03T09:30:00+08:00'),
      endDate: new Date('2026-07-03T15:00:00+08:00'),
    });

    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual(
      expect.objectContaining({ volume: null, amount: null }),
    );
  });

  it.each([
    ['numeric volume', { volume: 1200, amount: '13560' }],
    ['signed amount', { volume: '1200', amount: '+13560' }],
    ['over-scale amount', { volume: '1200', amount: '1.000000000' }],
  ])('rejects %s at the QMT historical adapter', async (_, quantities) => {
    const rowKey = '20260703143000';
    mockAxiosPost.mockResolvedValueOnce({
      data: {
        ok: true,
        provider: 'qmt',
        data: {
          marketData: {
            '000001.SH': {
              open: { [rowKey]: 11.1 },
              high: { [rowKey]: 11.5 },
              low: { [rowKey]: 10.9 },
              close: { [rowKey]: 11.3 },
              volume: { [rowKey]: quantities.volume },
              amount: { [rowKey]: quantities.amount },
              stime: { [rowKey]: rowKey },
            },
          },
        },
        meta: null,
        error: null,
      },
    });

    await expect(
      service.fetchK({
        code: '000001',
        formatCode: '000001.SH',
        period: Period.ONE_MIN,
        startDate: new Date('2026-07-03T09:30:00+08:00'),
        endDate: new Date('2026-07-03T15:00:00+08:00'),
      }),
    ).rejects.toMatchObject({ status: HttpStatus.BAD_GATEWAY });
  });

  it.each([
    ['missing', undefined],
    ['blank', ''],
    ['non-numeric', 'not-a-price'],
    ['NaN', Number.NaN],
    ['positive infinity', Number.POSITIVE_INFINITY],
    ['negative infinity', Number.NEGATIVE_INFINITY],
  ])(
    'rejects the complete QMT result when required OHLC is %s',
    async (_caseName, invalidClose) => {
      const rowKey = '20260703143000';
      mockAxiosPost.mockResolvedValueOnce({
        data: {
          ok: true,
          provider: 'qmt',
          data: {
            marketData: {
              '000001.SH': {
                open: { [rowKey]: 11.1 },
                high: { [rowKey]: 11.5 },
                low: { [rowKey]: 10.9 },
                close: { [rowKey]: invalidClose },
                volume: { [rowKey]: '1200' },
                amount: { [rowKey]: '13560' },
                stime: { [rowKey]: rowKey },
              },
            },
          },
          meta: null,
          error: null,
        },
      });

      await expect(
        service.fetchK({
          code: '000001',
          formatCode: '000001.SH',
          period: Period.ONE_MIN,
          startDate: new Date('2026-07-03T09:30:00+08:00'),
          endDate: new Date('2026-07-03T15:00:00+08:00'),
        }),
      ).rejects.toThrow(
        `QMT_INVALID_REQUIRED_OHLC: symbol=000001.SH rowKey=${rowKey} invalidFields=close`,
      );
    },
  );

  it('preserves explicit numeric zero in QMT required OHLC', async () => {
    const rowKey = '20260703143000';
    mockAxiosPost.mockResolvedValueOnce({
      data: {
        ok: true,
        provider: 'qmt',
        data: {
          marketData: {
            '000001.SH': {
              open: { [rowKey]: 0 },
              high: { [rowKey]: 0 },
              low: { [rowKey]: 0 },
              close: { [rowKey]: 0 },
              volume: { [rowKey]: null },
              amount: { [rowKey]: null },
              stime: { [rowKey]: rowKey },
            },
          },
        },
        meta: null,
        error: null,
      },
    });

    await expect(
      service.fetchK({
        code: '000001',
        formatCode: '000001.SH',
        period: Period.ONE_MIN,
        startDate: new Date('2026-07-03T09:30:00+08:00'),
        endDate: new Date('2026-07-03T15:00:00+08:00'),
      }),
    ).resolves.toEqual([
      expect.objectContaining({
        open: 0,
        high: 0,
        low: 0,
        close: 0,
      }),
    ]);
  });

  it('parses QMT epoch-millisecond time when stime is absent', async () => {
    const barTime = new Date('2026-07-03T14:30:00+08:00');
    const rowKey = '20260703143000';
    mockAxiosPost.mockResolvedValueOnce({
      data: {
        ok: true,
        provider: 'qmt',
        data: {
          marketData: {
            '000001.SH': {
              open: { [rowKey]: 11.1 },
              high: { [rowKey]: 11.5 },
              low: { [rowKey]: 10.9 },
              close: { [rowKey]: 11.3 },
              volume: { [rowKey]: '1200' },
              amount: { [rowKey]: '13560' },
              time: { [rowKey]: barTime.getTime() },
            },
          },
        },
        meta: null,
        error: null,
      },
    });

    const rows = await service.fetchK({
      code: '000001',
      formatCode: '000001.SH',
      period: Period.ONE_MIN,
      startDate: new Date('2026-07-03T09:30:00+08:00'),
      endDate: new Date('2026-07-03T15:00:00+08:00'),
    });

    expect(rows).toHaveLength(1);
    expect(rows[0].timestamp).toEqual(barTime);
  });

  it('formats daily and above request dates as yyyymmdd', async () => {
    mockAxiosPost.mockResolvedValueOnce({
      data: {
        ok: true,
        provider: 'qmt',
        data: { marketData: { '000001.SH': {} } },
        meta: null,
        error: null,
      },
    });

    await service.fetchK({
      code: '000001',
      formatCode: '000001.SH',
      period: Period.DAY,
      startDate: new Date('2026-07-01T00:00:00+08:00'),
      endDate: new Date('2026-07-04T00:00:00+08:00'),
    });

    expect(mockAxiosPost).toHaveBeenCalledWith(
      '/v1/bars/query',
      expect.objectContaining({
        period: '1d',
        start_time: '20260701',
        end_time: '20260704',
        dividend_type: 'front_ratio',
      }),
    );
  });

  it('turns datasource failure envelopes into backend HttpException', async () => {
    mockAxiosPost.mockResolvedValueOnce({
      data: {
        ok: false,
        provider: 'qmt',
        data: null,
        meta: null,
        error: {
          code: 'QMT_OWNER_STALE',
          message: 'bridge owner stale',
          retryable: true,
          details: {},
        },
      },
    });

    await expect(
      service.fetchK({
        code: '000001',
        formatCode: '000001.SH',
        period: Period.ONE_MIN,
        startDate: new Date('2026-07-03T09:30:00+08:00'),
        endDate: new Date('2026-07-03T15:00:00+08:00'),
      }),
    ).rejects.toThrow(/QMT_OWNER_STALE: bridge owner stale/);
  });

  it('saves base K rows and structured QMT extensions', async () => {
    const kInsertBuilder = createInsertBuilderMock();
    const extensionInsertBuilder = createInsertBuilderMock();
    const data: QmtResponse[] = [
      {
        timestamp: new Date('2026-07-03T14:30:00+08:00'),
        open: 11.1,
        high: 11.5,
        low: 10.9,
        close: 11.3,
        volume: '1200',
        amount: '13560',
        period: Period.THREE_MIN,
        extensions: {
          preClose: 10.8,
          openInterest: 22,
          suspendFlag: 0,
          settle: 11.2,
        },
      },
    ];
    const security = {
      id: 1,
      code: '000001',
      sourceConfigs: [{ source: DataSource.QMT, formatCode: '000001.SH' }],
    } as Security;
    const manager = {
      create: jest.fn((entity, payload) => ({ entity, ...payload })),
      find: jest.fn((entity) => {
        if (entity === K) {
          return Promise.resolve([{ ...data[0], id: 9 }]);
        }
        return Promise.resolve([]);
      }),
      createQueryBuilder: jest
        .fn()
        .mockReturnValueOnce(kInsertBuilder)
        .mockReturnValueOnce(extensionInsertBuilder),
    };
    mockTypeOrmDataSource.transaction.mockImplementation(
      async (callback: any) => callback(manager as any),
    );

    await service.saveK(data, security, Period.THREE_MIN);

    expect(kInsertBuilder.into).toHaveBeenCalledWith(K);
    expect(kInsertBuilder.values).toHaveBeenCalledWith([
      expect.objectContaining({
        securityId: security.id,
        source: DataSource.QMT,
        period: Period.THREE_MIN,
      }),
    ]);
    expect(extensionInsertBuilder.into).toHaveBeenCalledWith(KExtensionQmt);
    expect(extensionInsertBuilder.values).toHaveBeenCalledWith([
      {
        kId: 9,
        preClose: 10.8,
        openInterest: 22,
        suspendFlag: 0,
        settle: 11.2,
      },
    ]);
    expect(extensionInsertBuilder.orUpdate).toHaveBeenCalledWith(
      ['pre_close', 'suspend_flag', 'open_interest', 'settle'],
      ['k_id'],
    );
  });

  it('exports canonical front_ratio dividend type and chunks KExtensionQmt upserts at 500 rows', async () => {
    expect(QMT_CANONICAL_DIVIDEND_TYPE).toBe('front_ratio');

    const totalRows = 501;
    const baseMs = Date.parse('2026-07-03T09:30:00+08:00');
    const data: QmtResponse[] = Array.from({ length: totalRows }, (_, idx) => ({
      timestamp: new Date(baseMs + idx * 60_000),
      open: 10,
      high: 11,
      low: 9,
      close: 10.5,
      volume: '100',
      amount: '1050',
      period: Period.ONE_MIN,
      extensions: {
        preClose: 10.2,
      },
    }));
    const security = { id: 1, code: '510300' } as Security;
    const kInsertBuilder = createInsertBuilderMock();
    const extensionInsertBuilder = createInsertBuilderMock();

    const manager = {
      create: jest.fn((entity, payload) => ({ entity, ...payload })),
      find: jest.fn((entity, options) => {
        if (entity === K) {
          const timestamps: Date[] = options?.where?.timestamp?.value ?? [];
          return Promise.resolve(
            timestamps.map((ts, idx) => ({ id: idx + 1, timestamp: ts })),
          );
        }
        return Promise.resolve([]);
      }),
      createQueryBuilder: jest.fn(() => {
        // saveBaseK runs 2 batches (2 createQueryBuilder calls), then KExtensionQmt runs 2 batches
        if (manager.createQueryBuilder.mock.calls.length <= 2) {
          return kInsertBuilder;
        }
        return extensionInsertBuilder;
      }),
    };
    mockTypeOrmDataSource.transaction.mockImplementation(
      async (callback: any) => callback(manager as any),
    );

    await service.saveK(data, security, Period.ONE_MIN);

    expect(kInsertBuilder.execute).toHaveBeenCalledTimes(2);
    expect(extensionInsertBuilder.execute).toHaveBeenCalledTimes(2);
    expect(extensionInsertBuilder.values.mock.calls[0][0]).toHaveLength(500);
    expect(extensionInsertBuilder.values.mock.calls[1][0]).toHaveLength(1);
  });

  describe('fetchPreClose', () => {
    const previousTradingDay = new Date('2026-08-24T00:00:00+08:00');
    const targetDate = new Date('2026-08-25T09:00:00+08:00');

    it('prefers todayBar.extensions.preClose when targetDate bar has finite positive preClose', async () => {
      mockAxiosPost.mockResolvedValueOnce({
        data: {
          ok: true,
          provider: 'qmt',
          data: {
            marketData: {
              '510300.SH': {
                open: { '20260824': 4.0, '20260825': 3.8 },
                high: { '20260824': 4.1, '20260825': 3.9 },
                low: { '20260824': 3.9, '20260825': 3.7 },
                close: { '20260824': 3.95, '20260825': 3.85 },
                volume: { '20260824': '1000', '20260825': '100' },
                amount: { '20260824': '4000', '20260825': '385' },
                stime: { '20260824': '20260824', '20260825': '20260825' },
                preClose: { '20260824': 4.0, '20260825': 3.82 },
              },
            },
          },
          meta: null,
          error: null,
        },
      });

      const result = await service.fetchPreClose({
        code: '510300',
        formatCode: '510300.SH',
        previousTradingDay,
        targetDate,
      });

      expect(result).toBe(3.82);
      expect(mockAxiosPost).toHaveBeenCalledWith(
        '/v1/bars/query',
        expect.objectContaining({
          period: '1d',
          start_time: '20260824',
          end_time: '20260825',
          dividend_type: 'front_ratio',
        }),
      );
    });

    it('falls back to previousTradingDay front_ratio close when todayBar is absent', async () => {
      mockAxiosPost.mockResolvedValueOnce({
        data: {
          ok: true,
          provider: 'qmt',
          data: {
            marketData: {
              '510300.SH': {
                open: { '20260824': 4.0 },
                high: { '20260824': 4.1 },
                low: { '20260824': 3.9 },
                close: { '20260824': 3.82 },
                volume: { '20260824': '1000' },
                amount: { '20260824': '4000' },
                stime: { '20260824': '20260824' },
              },
            },
          },
          meta: null,
          error: null,
        },
      });

      const result = await service.fetchPreClose({
        code: '510300',
        formatCode: '510300.SH',
        previousTradingDay,
        targetDate,
      });

      expect(result).toBe(3.82);
    });

    it('returns null when neither targetDate preClose nor previousTradingDay close is valid positive', async () => {
      mockAxiosPost.mockResolvedValueOnce({
        data: {
          ok: true,
          provider: 'qmt',
          data: {
            marketData: {
              '510300.SH': {},
            },
          },
          meta: null,
          error: null,
        },
      });

      const result = await service.fetchPreClose({
        code: '510300',
        formatCode: '510300.SH',
        previousTradingDay,
        targetDate,
      });

      expect(result).toBeNull();
    });
  });

  describe('fetchPreCloseBatch', () => {
    const previousTradingDay = new Date('2026-08-24T00:00:00+08:00');
    const targetDate = new Date('2026-08-25T09:00:00+08:00');

    it('chunks 120 unique symbols into 50-symbol batches (50, 50, 20) and maps preClose', async () => {
      expect(QMT_PRE_CLOSE_BATCH_SIZE).toBe(50);
      const formatCodes = Array.from(
        { length: 120 },
        (_, idx) => `${String(600000 + idx)}.SH`,
      );
      mockAxiosPost.mockImplementation(
        async (_path: string, body: { stock_list: string[] }) => {
          const marketData: Record<string, unknown> = {};
          for (const symbol of body.stock_list) {
            marketData[symbol] = {
              open: { '20260825': 10.0 },
              high: { '20260825': 10.5 },
              low: { '20260825': 9.8 },
              close: { '20260825': 10.2 },
              volume: { '20260825': '100' },
              amount: { '20260825': '1020' },
              stime: { '20260825': '20260825' },
              preClose: { '20260825': 9.9 },
            };
          }
          return {
            data: {
              ok: true,
              provider: 'qmt',
              data: { marketData },
              meta: null,
              error: null,
            },
          };
        },
      );

      const results = await service.fetchPreCloseBatch({
        formatCodes: [...formatCodes, formatCodes[0]],
        previousTradingDay,
        targetDate,
      });

      expect(mockAxiosPost).toHaveBeenCalledTimes(3);
      expect(mockAxiosPost.mock.calls[0][1].stock_list).toHaveLength(50);
      expect(mockAxiosPost.mock.calls[1][1].stock_list).toHaveLength(50);
      expect(mockAxiosPost.mock.calls[2][1].stock_list).toHaveLength(20);
      expect(results.size).toBe(120);
      expect(results.get('600000.SH')).toEqual({ ok: true, preClose: 9.9 });
      expect(results.get('600119.SH')).toEqual({ ok: true, preClose: 9.9 });
    });

    it('isolates per-symbol mapping failures without aborting remaining symbols in the batch', async () => {
      mockAxiosPost.mockResolvedValueOnce({
        data: {
          ok: true,
          provider: 'qmt',
          data: {
            marketData: {
              '510300.SH': {
                open: { '20260825': 3.8 },
                high: { '20260825': 3.9 },
                low: { '20260825': 3.7 },
                close: { '20260825': 3.85 },
                volume: { '20260825': '100' },
                amount: { '20260825': '385' },
                stime: { '20260825': '20260825' },
                preClose: { '20260825': 3.82 },
              },
              '000001.SZ': {
                open: { '20260825': 10.0 },
                high: { '20260825': 10.5 },
                low: { '20260825': 9.8 },
                close: { '20260825': 'bad-price' },
                volume: { '20260825': '100' },
                amount: { '20260825': '1000' },
                stime: { '20260825': '20260825' },
              },
            },
          },
          meta: null,
          error: null,
        },
      });

      const results = await service.fetchPreCloseBatch({
        formatCodes: ['510300.SH', '000001.SZ', '300750.SZ'],
        previousTradingDay,
        targetDate,
      });

      expect(results.get('510300.SH')).toEqual({ ok: true, preClose: 3.82 });
      expect(results.get('000001.SZ')).toEqual({
        ok: false,
        error: expect.stringContaining('QMT_INVALID_REQUIRED_OHLC'),
      });
      expect(results.get('300750.SZ')).toEqual({ ok: true, preClose: null });
    });

    it('isolates chunk transport failures so subsequent batches still execute', async () => {
      mockAxiosPost
        .mockRejectedValueOnce(new Error('chunk 1 timeout'))
        .mockResolvedValueOnce({
          data: {
            ok: true,
            provider: 'qmt',
            data: {
              marketData: {
                '000002.SZ': {
                  open: { '20260824': 8.0 },
                  high: { '20260824': 8.2 },
                  low: { '20260824': 7.9 },
                  close: { '20260824': 8.1 },
                  volume: { '20260824': '100' },
                  amount: { '20260824': '810' },
                  stime: { '20260824': '20260824' },
                },
              },
            },
            meta: null,
            error: null,
          },
        });

      const results = await service.fetchPreCloseBatch({
        formatCodes: ['000001.SZ', '000002.SZ'],
        previousTradingDay,
        targetDate,
        batchSize: 1,
      });

      expect(results.get('000001.SZ')).toEqual({
        ok: false,
        error: 'chunk 1 timeout',
      });
      expect(results.get('000002.SZ')).toEqual({ ok: true, preClose: 8.1 });
    });
  });

  describe('refreshHistoricalFrontRatio', () => {
    const security = { id: 10, code: '510300' } as Security;

    it('rejects unsupported periods with 400 HttpException', async () => {
      await expect(
        service.refreshHistoricalFrontRatio({
          security,
          formatCode: '510300.SH',
          period: 999 as Period,
          startDate: new Date('2025-01-01T00:00:00+08:00'),
          endDate: new Date('2025-01-10T23:59:59+08:00'),
        }),
      ).rejects.toMatchObject({ status: HttpStatus.BAD_REQUEST });
    });

    it('returns 0 for empty date window (startDate > endDate)', async () => {
      const fetchSpy = jest.spyOn(service, 'fetchK');
      const count = await service.refreshHistoricalFrontRatio({
        security,
        formatCode: '510300.SH',
        period: Period.DAY,
        startDate: new Date('2026-08-25T00:00:00+08:00'),
        endDate: new Date('2026-08-24T23:59:59+08:00'),
      });

      expect(count).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('chunks Period.ONE_MIN into 30-day sequential windows and overwrites via saveK with front_ratio', async () => {
      const fetchSpy = jest
        .spyOn(service, 'fetchK')
        .mockResolvedValueOnce([
          {
            timestamp: new Date('2025-01-02T09:31:00+08:00'),
            open: 3.5,
            high: 3.6,
            low: 3.4,
            close: 3.55,
            volume: '100',
            amount: '355',
            period: Period.ONE_MIN,
          },
        ])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          {
            timestamp: new Date('2025-03-10T10:00:00+08:00'),
            open: 3.7,
            high: 3.8,
            low: 3.6,
            close: 3.75,
            volume: '200',
            amount: '750',
            period: Period.ONE_MIN,
          },
        ]);
      const saveSpy = jest.spyOn(service, 'saveK').mockResolvedValue();

      // 70 days span -> 30 + 30 + 10 = 3 windows
      const total = await service.refreshHistoricalFrontRatio({
        security,
        formatCode: '510300.SH',
        period: Period.ONE_MIN,
        startDate: new Date('2025-01-01T00:00:00+08:00'),
        endDate: new Date('2025-03-11T00:00:00+08:00'),
      });

      expect(total).toBe(2);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(saveSpy).toHaveBeenCalledTimes(2);
      expect(saveSpy).toHaveBeenNthCalledWith(
        1,
        expect.any(Array),
        security,
        Period.ONE_MIN,
      );
      expect(saveSpy).toHaveBeenNthCalledWith(
        2,
        expect.any(Array),
        security,
        Period.ONE_MIN,
      );
    });

    it('chunks other intraday periods (e.g. FIVE_MIN) into 180-day windows', async () => {
      const fetchSpy = jest.spyOn(service, 'fetchK').mockResolvedValue([
        {
          timestamp: new Date('2025-01-02T09:35:00+08:00'),
          open: 3.5,
          high: 3.6,
          low: 3.4,
          close: 3.55,
          volume: '100',
          amount: '355',
          period: Period.FIVE_MIN,
        },
      ]);
      const saveSpy = jest.spyOn(service, 'saveK').mockResolvedValue();

      // ~400 days -> 3 windows (180 + 180 + 40)
      const total = await service.refreshHistoricalFrontRatio({
        security,
        formatCode: '510300.SH',
        period: Period.FIVE_MIN,
        startDate: new Date('2025-01-01T00:00:00+08:00'),
        endDate: new Date('2026-02-05T00:00:00+08:00'),
      });

      expect(total).toBe(3);
      expect(fetchSpy).toHaveBeenCalledTimes(3);
      expect(saveSpy).toHaveBeenCalledTimes(3);
    });

    it('fetches Period.DAY and longer periods in a single window with dividend_type=front_ratio', async () => {
      mockAxiosPost.mockResolvedValueOnce({
        data: {
          ok: true,
          provider: 'qmt',
          data: {
            marketData: {
              '510300.SH': {
                open: { '20200102': 3.2, '20260824': 3.8 },
                high: { '20200102': 3.3, '20260824': 3.9 },
                low: { '20200102': 3.1, '20260824': 3.7 },
                close: { '20200102': 3.25, '20260824': 3.85 },
                volume: { '20200102': '500', '20260824': '600' },
                amount: { '20200102': '1600', '20260824': '2300' },
                stime: { '20200102': '20200102', '20260824': '20260824' },
              },
            },
          },
          meta: null,
          error: null,
        },
      });
      const saveSpy = jest.spyOn(service, 'saveK').mockResolvedValue();

      const total = await service.refreshHistoricalFrontRatio({
        security,
        formatCode: '510300.SH',
        period: Period.DAY,
        startDate: new Date('2020-01-01T00:00:00+08:00'),
        endDate: new Date('2026-08-24T23:59:59+08:00'),
      });

      expect(total).toBe(2);
      expect(mockAxiosPost).toHaveBeenCalledTimes(1);
      expect(mockAxiosPost).toHaveBeenCalledWith(
        '/v1/bars/query',
        expect.objectContaining({
          period: '1d',
          start_time: '20200101',
          end_time: '20260824',
          dividend_type: 'front_ratio',
        }),
      );
      expect(saveSpy).toHaveBeenCalledTimes(1);
    });
  });
});
