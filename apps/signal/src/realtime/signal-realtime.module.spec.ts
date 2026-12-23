import { Logger } from '@nestjs/common';
import { MODULE_METADATA } from '@nestjs/common/constants';
import { ConfigService } from '@nestjs/config';
import { getRepositoryToken } from '@nestjs/typeorm';
import { PortfolioStateCheckpointEntity } from '@app/shared-data';
import {
  redisConnectionOptions,
  SignalRealtimeModule,
} from './signal-realtime.module';
import { SignalRealtimeRedisService } from './signal-realtime-redis.service';

const mockSignalRedisClients: Array<{
  url: string;
  opts: { retryStrategy: (times: number) => number | null };
  status: string;
  handlers: Record<string, (...args: unknown[]) => void>;
  connect: jest.Mock;
  disconnect: jest.Mock;
}> = [];

jest.mock('ioredis', () => ({
  __esModule: true,
  default: jest.fn().mockImplementation((url: string, opts: any) => {
    const handlers: Record<string, (...args: unknown[]) => void> = {};
    const instance: (typeof mockSignalRedisClients)[number] & {
      on: jest.Mock;
    } = {
      url,
      opts,
      status: 'ready',
      handlers,
      on: jest.fn((event: string, cb: (...args: unknown[]) => void) => {
        handlers[event] = cb;
        return instance;
      }),
      connect: jest.fn().mockResolvedValue(undefined),
      disconnect: jest.fn(),
    };
    mockSignalRedisClients.push(instance);
    return instance;
  }),
}));

describe('Signal realtime module Redis connection', () => {
  it('parses the shared endpoint without leaking market client ownership', () => {
    expect(
      redisConnectionOptions('redis://worker:secret@redis:6380/2'),
    ).toEqual({
      host: 'redis',
      port: 6380,
      username: 'worker',
      password: 'secret',
      db: 2,
      maxRetriesPerRequest: null,
    });
  });

  it.each(['', 'http://redis:6379', 'redis://redis/not-a-db'])(
    'rejects invalid enabled-mode endpoint %s',
    (value) => {
      expect(() => redisConnectionOptions(value)).toThrow();
    },
  );

  it('registers getRepositoryToken(PortfolioStateCheckpointEntity) in TypeOrmModule.forFeature', () => {
    const imports = Reflect.getMetadata(
      MODULE_METADATA.IMPORTS,
      SignalRealtimeModule,
    ) as Array<{ providers?: Array<{ provide?: unknown }> }>;
    const expectedToken = getRepositoryToken(PortfolioStateCheckpointEntity);
    const hasCheckpointRepo = imports.some((mod) =>
      (mod?.providers ?? []).some((p) => p?.provide === expectedToken),
    );
    expect(hasCheckpointRepo).toBe(true);
  });
});

describe('SignalRealtimeRedisService (P0-7)', () => {
  beforeEach(() => {
    mockSignalRedisClients.length = 0;
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('uses bounded continuous retryStrategy after >10 retries, logs error events, and checks client status for isAvailable()', async () => {
    const errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
    const config = {
      get: (key: string) =>
        key === 'MIST_REALTIME_REDIS_URL'
          ? 'redis://localhost:6379'
          : undefined,
    } as unknown as ConfigService;

    const service = new SignalRealtimeRedisService(config);
    expect(service.isAvailable()).toBe(false);

    await service.onModuleInit();
    expect(mockSignalRedisClients).toHaveLength(1);
    const client = mockSignalRedisClients[0];

    expect(client.opts.retryStrategy(11)).toBe(5_000);
    expect(client.opts.retryStrategy(100)).toBe(5_000);
    expect(service.isAvailable()).toBe(true);

    client.status = 'reconnecting';
    expect(service.isAvailable()).toBe(false);

    client.handlers['error']?.(new Error('redis down'));
    expect(errorSpy).toHaveBeenCalledWith(
      expect.stringContaining('redis down'),
    );

    service.onModuleDestroy();
  });
});
