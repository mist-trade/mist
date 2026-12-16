import { ConfigService } from '@nestjs/config';
import { DataSource } from '@app/shared-data';
import { Clock } from '../clock.service';
import * as tracer from '../observability/tracer';
import { OpenCandleAggregator } from './open-candle-aggregator';
import { RealtimeMarketDataProductService } from './realtime-market-data-product.service';
import type { CanonicalRealtimeSnapshot } from '../realtime.types';

function makeConfig(
  mode: string,
  overrides: Record<string, number> = {},
): ConfigService {
  return {
    get: (key: string) =>
      overrides[key] ??
      (key === 'REALTIME_PRODUCTIZATION_MODE'
        ? mode
        : key === 'REALTIME_CANDLE_GRACE_MS'
          ? 5000
          : undefined),
  } as any;
}

function makeSnapshot(opts: {
  eventTime: string;
  cumulativeVolume?: string;
  cumulativeAmount?: string;
}): CanonicalRealtimeSnapshot {
  return {
    source: 'tdx',
    securityId: 1,
    providerSymbol: '600030.SH',
    eventTime: opts.eventTime,
    capturedAt: opts.eventTime,
    prices: { last: 10, open: 10, high: 10, low: 10, lastClose: null },
    cumulativeVolume: opts.cumulativeVolume ?? '100',
    cumulativeAmount: opts.cumulativeAmount ?? '1000',
    quality: {
      level: 'latest-state',
      eventTimeAvailable: true,
      aggregationEligible: true,
      partialPrices: false,
    },
    native: {},
  };
}

const emptyAllowlist = {
  list: jest.fn().mockReturnValue([]),
} as any;

function makeRedisHarness() {
  const chain = {
    zadd: jest.fn().mockReturnThis(),
    hset: jest.fn().mockReturnThis(),
    expire: jest.fn().mockReturnThis(),
    exec: jest.fn().mockResolvedValue([]),
  };
  const client = {
    multi: jest.fn().mockReturnValue(chain),
    zrangebyscore: jest.fn().mockResolvedValue([]),
    hgetall: jest.fn().mockResolvedValue({}),
    zrem: jest.fn().mockResolvedValue(1),
  };
  return {
    chain,
    client,
    redis: { isAvailable: jest.fn().mockReturnValue(true), client } as any,
  };
}

async function scanAndDrain(service: RealtimeMarketDataProductService) {
  await (service as unknown as { scanDue: () => Promise<void> }).scanDue();
  await (
    service as unknown as { queue: { drain: () => Promise<void> } }
  ).queue.drain();
}

const sh = (h: number, m: number, s = 0): string => {
  const pad = (n: number) => n.toString().padStart(2, '0');
  return `2026-07-28T${pad(h)}:${pad(m)}:${pad(s)}+08:00`;
};

describe('RealtimeMarketDataProductService', () => {
  it('is a no-op when mode=off', () => {
    const redis = { isAvailable: jest.fn(), client: null } as any;
    const aggregator = {
      applySnapshot: jest.fn(),
      markInvalid: jest.fn(),
    } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('off'),
      new Clock(),
      redis,
      aggregator,
      {} as any,
      emptyAllowlist,
    );

    service.handleSnapshot(makeSnapshot({ eventTime: sh(9, 30) }));
    expect(aggregator.applySnapshot).not.toHaveBeenCalled();
  });

  it('does not count the owned Redis connecting phase as a due-scan failure', async () => {
    const client = {
      status: 'connecting',
      zrangebyscore: jest.fn().mockRejectedValue(new Error('not ready')),
    };
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      new Clock(),
      { isAvailable: jest.fn().mockReturnValue(true), client } as any,
      {} as any,
      {} as any,
      emptyAllowlist,
    );

    await scanAndDrain(service);

    expect(client.zrangebyscore).not.toHaveBeenCalled();
    expect(
      (service as unknown as { dueScanFailureCount: number })
        .dueScanFailureCount,
    ).toBe(0);
  });

  it('enqueues a snapshot when mode=shadow', async () => {
    const fakeMulti = {
      zadd: jest.fn().mockReturnThis(),
      hset: jest.fn().mockReturnThis(),
      expire: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([]),
    };
    const fakeClient = { multi: jest.fn().mockReturnValue(fakeMulti) };
    const redis = {
      isAvailable: jest.fn().mockReturnValue(true),
      client: fakeClient,
    } as any;
    const aggregator = new OpenCandleAggregator();
    const finalizer = { seal: jest.fn().mockResolvedValue(true) } as any;
    const fixedNow = Date.parse('2026-07-28T01:30:30.000Z');
    const fakeClock = { now: () => fixedNow } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      fakeClock,
      redis,
      aggregator,
      finalizer,
      emptyAllowlist,
    );

    service.handleSnapshot(makeSnapshot({ eventTime: sh(9, 30, 0) }));
    await new Promise((r) => setTimeout(r, 50));

    expect(aggregator.peekOpen(1, 'tdx')).not.toBeNull();
    expect(fakeMulti.exec).toHaveBeenCalled();
  });

  it('keeps a rolled-over bucket pending for its due finalizer', async () => {
    const fakeMulti = {
      zadd: jest.fn().mockReturnThis(),
      hset: jest.fn().mockReturnThis(),
      expire: jest.fn().mockReturnThis(),
      exec: jest.fn().mockResolvedValue([]),
    };
    const fakeClient = { multi: jest.fn().mockReturnValue(fakeMulti) };
    const redis = {
      isAvailable: jest.fn().mockReturnValue(true),
      client: fakeClient,
    } as any;
    const aggregator = new OpenCandleAggregator();
    const finalizer = { seal: jest.fn().mockResolvedValue(true) } as any;
    let clockMs = Date.parse('2026-07-28T01:30:30.000Z');
    const fakeClock = { now: () => clockMs } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      fakeClock,
      redis,
      aggregator,
      finalizer,
      emptyAllowlist,
    );

    service.handleSnapshot(
      makeSnapshot({
        eventTime: sh(9, 30, 0),
        cumulativeVolume: '100',
        cumulativeAmount: '1000',
      }),
    );
    await new Promise((r) => setTimeout(r, 30));
    clockMs = Date.parse('2026-07-28T01:31:10.000Z');
    service.handleSnapshot(
      makeSnapshot({
        eventTime: sh(9, 31, 0),
        cumulativeVolume: '200',
        cumulativeAmount: '2000',
      }),
    );
    await new Promise((r) => setTimeout(r, 30));

    expect(finalizer.seal).not.toHaveBeenCalled();
    expect(aggregator.candidateBuckets(1, 'tdx')).toHaveLength(2);
  });

  it('retries a failed due registration on the next accepted snapshot', async () => {
    const harness = makeRedisHarness();
    harness.chain.exec
      .mockRejectedValueOnce(new Error('ECONNRESET'))
      .mockResolvedValueOnce([]);
    const aggregator = new OpenCandleAggregator();
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      { now: () => Date.parse('2026-07-28T01:30:30.000Z') } as any,
      harness.redis,
      aggregator,
      { seal: jest.fn(), discardDue: jest.fn() } as any,
      emptyAllowlist,
    );

    service.handleSnapshot(makeSnapshot({ eventTime: sh(9, 30) }));
    await (
      service as unknown as { queue: { drain: () => Promise<void> } }
    ).queue.drain();
    expect(aggregator.peekOpen(1, 'tdx')).toMatchObject({
      validity: 'invalid',
      invalidReason: 'redis_due_registration_failed',
    });

    service.handleSnapshot(makeSnapshot({ eventTime: sh(9, 30, 10) }));
    await (
      service as unknown as { queue: { drain: () => Promise<void> } }
    ).queue.drain();
    expect(harness.chain.exec).toHaveBeenCalledTimes(2);
  });

  it('marks queue_overflow when the queue rejects', () => {
    const redis = {
      isAvailable: jest.fn().mockReturnValue(true),
      client: { multi: jest.fn() },
    } as any;
    const aggregator = {
      applySnapshot: jest.fn(),
      markInvalid: jest.fn(),
    } as any;
    const finalizer = { seal: jest.fn() } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      new Clock(),
      redis,
      aggregator,
      finalizer,
      emptyAllowlist,
    );
    (service as unknown as { queue: { enqueue: jest.Mock } }).queue = {
      enqueue: jest.fn().mockReturnValue(false),
    };

    service.handleSnapshot(makeSnapshot({ eventTime: sh(9, 30) }));
    expect(
      (service as unknown as { queue: { enqueue: jest.Mock } }).queue.enqueue,
    ).toHaveBeenCalledWith('1:tdx', expect.any(Function));
    expect(aggregator.markInvalid).toHaveBeenCalledWith(
      1,
      'tdx',
      'queue_overflow',
      Date.parse('2026-07-28T01:30:00.000Z'),
    );
  });

  it('loads queue limits from config and rejects contradictory values', () => {
    const clock = new Clock();
    const redis = { isAvailable: () => false } as any;
    const aggregator = {} as any;
    const finalizer = {} as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('off', {
        REALTIME_CANDLE_QUEUE_MAX_PENDING_PER_SERIES: 4,
        REALTIME_CANDLE_QUEUE_MAX_PENDING_GLOBAL: 16,
      }),
      clock,
      redis,
      aggregator,
      finalizer,
      emptyAllowlist,
    );
    expect(
      (
        service as unknown as {
          queue: { options: Record<string, number> };
        }
      ).queue.options,
    ).toEqual({ maxPendingPerSeries: 4, maxPendingGlobal: 16 });

    expect(
      () =>
        new RealtimeMarketDataProductService(
          makeConfig('off', {
            REALTIME_CANDLE_QUEUE_MAX_PENDING_PER_SERIES: 32,
            REALTIME_CANDLE_QUEUE_MAX_PENDING_GLOBAL: 16,
          }),
          clock,
          redis,
          aggregator,
          finalizer,
          emptyAllowlist,
        ),
    ).toThrow('maxPendingGlobal must be greater than or equal');
  });

  it('registers an active listener at the next complete bucket and scans at most 64 due members', async () => {
    const harness = makeRedisHarness();
    let clockMs = Date.parse('2026-07-28T01:29:59.000Z');
    const allowlist = {
      list: jest.fn((source: DataSource) =>
        source === DataSource.TDX
          ? [{ securityId: 1, formatCode: '600030.SH' }]
          : [],
      ),
    } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      { now: () => clockMs } as any,
      harness.redis,
      new OpenCandleAggregator(),
      { seal: jest.fn(), discardDue: jest.fn() } as any,
      allowlist,
    );

    await scanAndDrain(service);
    expect(harness.chain.zadd).not.toHaveBeenCalled();

    clockMs = Date.parse('2026-07-28T01:30:00.000Z');
    await scanAndDrain(service);
    expect(harness.chain.zadd).toHaveBeenCalledWith(
      expect.stringContaining('20260728:candle:1m:due'),
      Date.parse('2026-07-28T01:31:05.000Z'),
      `1:tdx:${clockMs}`,
    );
    expect(harness.client.zrangebyscore).toHaveBeenLastCalledWith(
      expect.stringContaining('20260728:candle:1m:due'),
      0,
      clockMs,
      'LIMIT',
      0,
      64,
    );
    const expectedTtl =
      Date.parse('2026-07-29T00:00:00+08:00') / 1_000 -
      Math.floor(Date.parse('2026-07-28T01:30:00.000Z') / 1_000);
    expect(harness.chain.expire).toHaveBeenCalledWith(
      expect.stringContaining('20260728'),
      expectedTtl,
    );
    for (const [key] of harness.chain.expire.mock.calls) {
      expect(String(key).startsWith('bull:')).toBe(false);
    }
  });

  it('does not register a listener added mid-bucket until the next full minute', async () => {
    const harness = makeRedisHarness();
    let entries: Array<{ securityId: number; formatCode: string }> = [];
    let clockMs = Date.parse('2026-07-28T01:30:10.000Z');
    const allowlist = {
      list: jest.fn((source: DataSource) =>
        source === DataSource.TDX ? entries : [],
      ),
    } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      { now: () => clockMs } as any,
      harness.redis,
      new OpenCandleAggregator(),
      { seal: jest.fn(), discardDue: jest.fn() } as any,
      allowlist,
    );

    await scanAndDrain(service);
    entries = [{ securityId: 1, formatCode: '600030.SH' }];
    await scanAndDrain(service);
    expect(harness.chain.zadd).not.toHaveBeenCalled();

    clockMs = Date.parse('2026-07-28T01:31:00.000Z');
    await scanAndDrain(service);
    expect(harness.chain.zadd).toHaveBeenCalledWith(
      expect.any(String),
      Date.parse('2026-07-28T01:32:05.000Z'),
      `1:tdx:${clockMs}`,
    );
  });

  it('does not cancel an already registered due when a listener is removed mid-bucket', async () => {
    const harness = makeRedisHarness();
    let entries = [{ securityId: 1, formatCode: '600030.SH' }];
    let clockMs = Date.parse('2026-07-28T01:29:59.000Z');
    const allowlist = {
      list: jest.fn((source: DataSource) =>
        source === DataSource.TDX ? entries : [],
      ),
    } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      { now: () => clockMs } as any,
      harness.redis,
      new OpenCandleAggregator(),
      { seal: jest.fn(), discardDue: jest.fn() } as any,
      allowlist,
    );

    await scanAndDrain(service);
    clockMs = Date.parse('2026-07-28T01:30:00.000Z');
    await scanAndDrain(service);
    expect(harness.chain.zadd).toHaveBeenCalledTimes(1);

    entries = [];
    clockMs = Date.parse('2026-07-28T01:30:30.000Z');
    await scanAndDrain(service);
    expect(harness.client.zrem).not.toHaveBeenCalled();
    expect(harness.chain.zadd).toHaveBeenCalledTimes(1);
  });

  it('discards an expected bucket with no snapshot without inventing a candle', async () => {
    const harness = makeRedisHarness();
    let clockMs = Date.parse('2026-07-28T01:29:59.000Z');
    const allowlist = {
      list: jest.fn((source: DataSource) =>
        source === DataSource.TDX
          ? [{ securityId: 1, formatCode: '600030.SH' }]
          : [],
      ),
    } as any;
    const finalizer = {
      seal: jest.fn(),
      discardDue: jest.fn().mockResolvedValue(true),
    } as any;
    const aggregator = new OpenCandleAggregator();
    const handoff = { publish: jest.fn().mockResolvedValue(undefined) };
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      { now: () => clockMs } as any,
      harness.redis,
      aggregator,
      finalizer,
      allowlist,
      handoff,
    );

    await scanAndDrain(service);
    clockMs = Date.parse('2026-07-28T01:30:00.000Z');
    await scanAndDrain(service);
    const member = `1:tdx:${clockMs}`;
    harness.client.zrangebyscore.mockResolvedValue([member]);
    clockMs = Date.parse('2026-07-28T01:31:05.000Z');
    await scanAndDrain(service);

    expect(finalizer.seal).not.toHaveBeenCalled();
    expect(finalizer.discardDue).toHaveBeenCalledWith(
      harness.client,
      {
        securityId: 1,
        source: 'tdx',
        bucketStartMs: Date.parse('2026-07-28T01:30:00.000Z'),
      },
      'no_snapshot',
      clockMs,
    );
    expect(aggregator.peekCandidate(1, 'tdx', clockMs - 65_000)).toBeNull();
    expect(handoff.publish).toHaveBeenCalledWith({
      contractVersion: 1,
      securityId: 1,
      source: 'tdx',
      period: '1m',
      triggerTime: new Date(
        Date.parse('2026-07-28T01:30:00.000Z'),
      ).toISOString(),
      outcome: 'discarded',
      triggerPrice: null,
    });
  });

  it('publishes sealed only after the candle commit succeeds', async () => {
    const harness = makeRedisHarness();
    const aggregator = new OpenCandleAggregator();
    const bucketStartMs = Date.parse('2026-07-28T01:30:00.000Z');
    aggregator.applySnapshot(
      makeSnapshot({ eventTime: sh(9, 30), cumulativeVolume: '100' }),
    );
    const finalizer = {
      seal: jest.fn().mockResolvedValue(true),
      discardDue: jest.fn(),
    } as any;
    const handoff = { publish: jest.fn().mockResolvedValue(undefined) };
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      { now: () => bucketStartMs + 65_000 } as any,
      harness.redis,
      aggregator,
      finalizer,
      emptyAllowlist,
      handoff,
    );
    const member = `1:tdx:${bucketStartMs}`;
    const process = (
      service as unknown as {
        processDueMember: (
          client: unknown,
          tradingDay: string,
          member: string,
          decoded: {
            securityId: number;
            source: 'tdx';
            bucketStartMs: number;
          },
          now: number,
        ) => Promise<void>;
      }
    ).processDueMember.bind(service);

    await process(
      harness.client,
      '20260728',
      member,
      { securityId: 1, source: 'tdx', bucketStartMs },
      bucketStartMs + 65_000,
    );

    expect(finalizer.seal).toHaveBeenCalledTimes(1);
    expect(handoff.publish).toHaveBeenCalledWith({
      contractVersion: 1,
      securityId: 1,
      source: 'tdx',
      period: '1m',
      triggerTime: new Date(bucketStartMs).toISOString(),
      outcome: 'sealed',
      triggerPrice: 10,
    });
  });

  it('retries the same immutable candidate after finalizer failure', async () => {
    const harness = makeRedisHarness();
    const aggregator = new OpenCandleAggregator();
    const bucketStartMs = Date.parse('2026-07-28T01:30:00.000Z');
    aggregator.applySnapshot(
      makeSnapshot({ eventTime: sh(9, 30), cumulativeVolume: '100' }),
    );
    const finalizer = {
      seal: jest.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true),
      discardDue: jest.fn(),
    } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      { now: () => bucketStartMs + 65_000 } as any,
      harness.redis,
      aggregator,
      finalizer,
      emptyAllowlist,
    );
    const member = `1:tdx:${bucketStartMs}`;
    const decoded = {
      securityId: 1,
      source: 'tdx' as const,
      bucketStartMs,
    };
    const process = (
      service as unknown as {
        processDueMember: (
          client: unknown,
          tradingDay: string,
          member: string,
          decoded: {
            securityId: number;
            source: 'tdx';
            bucketStartMs: number;
          },
          now: number,
        ) => Promise<void>;
      }
    ).processDueMember.bind(service);

    await process(
      harness.client,
      '20260728',
      member,
      decoded,
      bucketStartMs + 65_000,
    );
    expect(aggregator.peekCandidate(1, 'tdx', bucketStartMs)).not.toBeNull();
    await process(
      harness.client,
      '20260728',
      member,
      decoded,
      bucketStartMs + 66_000,
    );

    expect(finalizer.seal).toHaveBeenCalledTimes(2);
    expect(finalizer.seal.mock.calls[0][1]).toBe(
      finalizer.seal.mock.calls[1][1],
    );
    expect(aggregator.peekCandidate(1, 'tdx', bucketStartMs)).toBeNull();
  });

  it('classifies a due without local expected state as restart open-state loss', async () => {
    const harness = makeRedisHarness();
    const bucketStartMs = Date.parse('2026-07-28T01:30:00.000Z');
    const member = `1:tdx:${bucketStartMs}`;
    harness.client.zrangebyscore.mockResolvedValue([member]);
    const finalizer = {
      seal: jest.fn(),
      discardDue: jest.fn().mockResolvedValue(true),
    } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      { now: () => bucketStartMs + 65_000 } as any,
      harness.redis,
      new OpenCandleAggregator(),
      finalizer,
      emptyAllowlist,
    );

    await scanAndDrain(service);
    expect(finalizer.discardDue).toHaveBeenCalledWith(
      harness.client,
      expect.objectContaining({ bucketStartMs }),
      'backend_restart_open_state_lost',
      bucketStartMs + 65_000,
    );
  });

  it('removes a stale due when its exact terminal watermark already exists', async () => {
    const harness = makeRedisHarness();
    const bucketStartMs = Date.parse('2026-07-28T01:30:00.000Z');
    const member = `1:tdx:${bucketStartMs}`;
    harness.client.zrangebyscore.mockResolvedValue([member]);
    harness.client.hgetall.mockImplementation((key: string) =>
      key.includes(':manifest')
        ? Promise.resolve({})
        : Promise.resolve({ sealedThroughBucket: String(bucketStartMs) }),
    );
    const finalizer = { seal: jest.fn(), discardDue: jest.fn() } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      { now: () => bucketStartMs + 65_000 } as any,
      harness.redis,
      new OpenCandleAggregator(),
      finalizer,
      emptyAllowlist,
    );

    await scanAndDrain(service);
    expect(harness.client.zrem).toHaveBeenCalledWith(
      expect.stringContaining('20260728:candle:1m:due'),
      member,
    );
    expect(finalizer.seal).not.toHaveBeenCalled();
    expect(finalizer.discardDue).not.toHaveBeenCalled();
  });

  it('replays only bounded current-day manifests derived from exact due identities', async () => {
    const harness = makeRedisHarness();
    const bucketStartMs = Date.parse('2026-07-28T05:00:00.000Z');
    const member = `7:qmt:${bucketStartMs}`;
    harness.client.zrangebyscore
      .mockResolvedValueOnce([member])
      .mockResolvedValueOnce([]);
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      { now: () => Date.parse('2026-07-28T01:29:00.000Z') } as any,
      harness.redis,
      new OpenCandleAggregator(),
      { seal: jest.fn(), discardDue: jest.fn() } as any,
      emptyAllowlist,
    );

    await scanAndDrain(service);
    expect(harness.client.zrangebyscore).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining('20260728:candle:1m:due'),
      0,
      '+inf',
      'LIMIT',
      0,
      64,
    );
    expect(harness.client.hgetall).toHaveBeenCalledWith(
      expect.stringContaining(':day:20260728:qmt:7:manifest'),
    );
    expect(harness.client.hgetall).not.toHaveBeenCalledWith(
      expect.stringContaining(':tdx:'),
    );
  });

  it('keeps a mid-bucket restart out of valid aggregation until the next complete minute', async () => {
    const harness = makeRedisHarness();
    const aggregator = new OpenCandleAggregator();
    let clockMs = Date.parse('2026-07-28T01:30:30.000Z');
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      { now: () => clockMs } as any,
      harness.redis,
      aggregator,
      { seal: jest.fn(), discardDue: jest.fn() } as any,
      emptyAllowlist,
    );
    (
      service as unknown as { initializeStartupBoundary: () => void }
    ).initializeStartupBoundary();

    service.handleSnapshot(makeSnapshot({ eventTime: sh(9, 30, 30) }));
    await (
      service as unknown as { queue: { drain: () => Promise<void> } }
    ).queue.drain();
    expect(aggregator.peekOpen(1, 'tdx')).toBeNull();
    expect(service.diagnostics()).toEqual({
      recoveryGapCount: 1,
      startupEligibleBucketStartMs: Date.parse('2026-07-28T01:31:00.000Z'),
    });

    clockMs = Date.parse('2026-07-28T01:31:00.000Z');
    service.handleSnapshot(makeSnapshot({ eventTime: sh(9, 31) }));
    await (
      service as unknown as { queue: { drain: () => Promise<void> } }
    ).queue.drain();
    expect(aggregator.peekOpen(1, 'tdx')?.bucketStartMs).toBe(clockMs);
  });

  it('leaves a due untouched when due queue admission overflows', async () => {
    const harness = makeRedisHarness();
    const bucketStartMs = Date.parse('2026-07-28T01:30:00.000Z');
    harness.client.zrangebyscore.mockResolvedValue([`1:tdx:${bucketStartMs}`]);
    const finalizer = { seal: jest.fn(), discardDue: jest.fn() } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      { now: () => bucketStartMs + 65_000 } as any,
      harness.redis,
      new OpenCandleAggregator(),
      finalizer,
      emptyAllowlist,
    );
    (
      service as unknown as {
        queue: { enqueue: jest.Mock; drain: () => Promise<void> };
      }
    ).queue = {
      enqueue: jest.fn().mockReturnValue(false),
      drain: jest.fn().mockResolvedValue(undefined),
    };

    await scanAndDrain(service);
    expect(finalizer.seal).not.toHaveBeenCalled();
    expect(finalizer.discardDue).not.toHaveBeenCalled();
    expect(harness.client.zrem).not.toHaveBeenCalled();
  });

  it('releases a candidate at hard horizon without writing a discard', async () => {
    const harness = makeRedisHarness();
    const aggregator = new OpenCandleAggregator();
    const bucketStartMs = Date.parse('2026-07-28T01:30:00.000Z');
    aggregator.applySnapshot(makeSnapshot({ eventTime: sh(9, 30) }));
    const finalizer = { seal: jest.fn(), discardDue: jest.fn() } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      { now: () => bucketStartMs + 120_000 } as any,
      harness.redis,
      aggregator,
      finalizer,
      emptyAllowlist,
    );
    const member = `1:tdx:${bucketStartMs}`;
    await (
      service as unknown as {
        processDueMember: (
          client: unknown,
          tradingDay: string,
          member: string,
          decoded: {
            securityId: number;
            source: 'tdx';
            bucketStartMs: number;
          },
          now: number,
        ) => Promise<void>;
      }
    ).processDueMember(
      harness.client,
      '20260728',
      member,
      {
        securityId: 1,
        source: 'tdx',
        bucketStartMs,
      },
      bucketStartMs + 120_000,
    );

    expect(harness.client.zrem).toHaveBeenCalledWith(
      expect.stringContaining('20260728:candle:1m:due'),
      member,
    );
    expect(finalizer.seal).not.toHaveBeenCalled();
    expect(finalizer.discardDue).not.toHaveBeenCalled();
    expect(aggregator.peekCandidate(1, 'tdx', bucketStartMs)).toBeNull();
  });

  it('stops admission, drains admitted work, then disconnects owned Redis without finalizing', async () => {
    const order: string[] = [];
    const redis = {
      isAvailable: jest.fn().mockReturnValue(true),
      client: {},
      disconnectOwned: jest.fn(() => order.push('disconnect')),
    } as any;
    const aggregator = { markInvalid: jest.fn() } as any;
    const finalizer = { seal: jest.fn(), discardDue: jest.fn() } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      new Clock(),
      redis,
      aggregator,
      finalizer,
      emptyAllowlist,
    );
    const enqueue = jest.fn().mockReturnValue(false);
    (
      service as unknown as {
        queue: {
          enqueue: jest.Mock;
          stopAccepting: () => void;
          drain: () => Promise<void>;
        };
      }
    ).queue = {
      enqueue,
      stopAccepting: () => order.push('stop'),
      drain: async () => {
        order.push('drain-start');
        await Promise.resolve();
        order.push('drain-end');
      },
    };

    await service.onModuleDestroy();
    service.handleSnapshot(makeSnapshot({ eventTime: sh(9, 30) }));

    expect(order).toEqual(['stop', 'drain-start', 'drain-end', 'disconnect']);
    expect(enqueue).not.toHaveBeenCalled();
    expect(aggregator.markInvalid).not.toHaveBeenCalled();
    expect(finalizer.seal).not.toHaveBeenCalled();
    expect(finalizer.discardDue).not.toHaveBeenCalled();
  });

  it('extends the due score of the 15:00 terminal bucket by the auction grace', async () => {
    const harness = makeRedisHarness();
    let clockMs = Date.parse('2026-07-28T06:59:59.000Z'); // 14:59:59Z = 14:59:59+08? no: 14:59 CST
    const allowlist = {
      list: jest.fn((source: DataSource) =>
        source === DataSource.TDX
          ? [{ securityId: 1, formatCode: '600030.SH' }]
          : [],
      ),
    } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow', { REALTIME_CANDLE_TERMINAL_GRACE_MS: 60000 }),
      { now: () => clockMs } as any,
      harness.redis,
      new OpenCandleAggregator(),
      { seal: jest.fn(), discardDue: jest.fn() } as any,
      allowlist,
    );

    // Advance into the 15:00 terminal minute (15:00:00 CST = 07:00:00Z).
    clockMs = Date.parse('2026-07-28T07:00:00.000Z');
    await scanAndDrain(service);
    // Due score = bucketEnd(15:01 CST = 07:01:00Z) + grace(5s) + terminalGrace(60s)
    //            = 07:02:05Z.
    expect(harness.chain.zadd).toHaveBeenCalledWith(
      expect.stringContaining('20260728:candle:1m:due'),
      Date.parse('2026-07-28T07:02:05.000Z'),
      expect.stringContaining('1:tdx:'),
    );
  });

  it('extends the due score of the 11:30 terminal bucket by the auction grace', async () => {
    const harness = makeRedisHarness();
    let clockMs = Date.parse('2026-07-28T03:29:59.000Z'); // 11:29:59 CST
    const allowlist = {
      list: jest.fn((source: DataSource) =>
        source === DataSource.TDX
          ? [{ securityId: 1, formatCode: '600030.SH' }]
          : [],
      ),
    } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow', { REALTIME_CANDLE_TERMINAL_GRACE_MS: 60000 }),
      { now: () => clockMs } as any,
      harness.redis,
      new OpenCandleAggregator(),
      { seal: jest.fn(), discardDue: jest.fn() } as any,
      allowlist,
    );

    // Advance into the 11:30 terminal minute (11:30:00 CST = 03:30:00Z).
    clockMs = Date.parse('2026-07-28T03:30:00.000Z');
    await scanAndDrain(service);
    // Due score = bucketEnd(11:31 CST = 03:31:00Z) + grace(5s) + terminalGrace(60s)
    //            = 03:32:05Z.
    expect(harness.chain.zadd).toHaveBeenCalledWith(
      expect.stringContaining('20260728:candle:1m:due'),
      Date.parse('2026-07-28T03:32:05.000Z'),
      expect.stringContaining('1:tdx:'),
    );
  });

  it('keeps a normal bucket at the plain grace without terminal extension', async () => {
    const harness = makeRedisHarness();
    const clockMs = Date.parse('2026-07-28T01:30:00.000Z'); // 09:30:00 CST
    const allowlist = {
      list: jest.fn((source: DataSource) =>
        source === DataSource.TDX
          ? [{ securityId: 1, formatCode: '600030.SH' }]
          : [],
      ),
    } as any;
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow', { REALTIME_CANDLE_TERMINAL_GRACE_MS: 60000 }),
      { now: () => clockMs } as any,
      harness.redis,
      new OpenCandleAggregator(),
      { seal: jest.fn(), discardDue: jest.fn() } as any,
      allowlist,
    );

    await scanAndDrain(service);
    // Due score = bucketEnd(09:31 CST = 01:31:00Z) + grace(5s) = 01:31:05Z.
    expect(harness.chain.zadd).toHaveBeenCalledWith(
      expect.stringContaining('20260728:candle:1m:due'),
      Date.parse('2026-07-28T01:31:05.000Z'),
      expect.stringContaining('1:tdx:'),
    );
  });

  it('scales dueScanner interval with clock speed (1x=1000ms, 5x=200ms)', async () => {
    const setIntervalSpy = jest.spyOn(global, 'setInterval');
    try {
      for (const [speed, expectedMs] of [
        [1, 1000],
        [5, 200],
      ] as const) {
        setIntervalSpy.mockClear();
        const harness = makeRedisHarness();
        harness.redis.disconnectOwned = jest.fn();
        const service = new RealtimeMarketDataProductService(
          makeConfig('shadow'),
          {
            now: () => Date.parse('2026-07-28T01:30:00.000Z'),
            getSpeed: () => speed,
          } as any,
          harness.redis,
          new OpenCandleAggregator(),
          { seal: jest.fn(), discardDue: jest.fn() } as any,
          emptyAllowlist,
        );

        service.onModuleInit();
        expect(setIntervalSpy).toHaveBeenCalledWith(
          expect.any(Function),
          expectedMs,
        );
        await service.onModuleDestroy();
      }
    } finally {
      setIntervalSpy.mockRestore();
    }
  });

  describe('quantity_missing_frame logging policy', () => {
    function makeQuantityMissingSnapshot(
      eventTime: string,
      securityId = 1,
      source: 'tdx' | 'qmt' = 'tdx',
    ): CanonicalRealtimeSnapshot {
      return {
        ...makeSnapshot({ eventTime }),
        securityId,
        source,
        cumulativeVolume: null,
        cumulativeAmount: null,
      };
    }

    it('logs DEBUG (not WARN) during pre-market non-continuous session (e.g. 08:43–09:29 BJT)', async () => {
      const harness = makeRedisHarness();
      let clockMs = Date.parse(sh(9, 18, 0));
      const service = new RealtimeMarketDataProductService(
        makeConfig('shadow'),
        { now: () => clockMs } as any,
        harness.redis,
        new OpenCandleAggregator(),
        { seal: jest.fn(), discardDue: jest.fn() } as any,
        emptyAllowlist,
      );
      const logger = (service as unknown as { logger: any }).logger;
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});
      const debugSpy = jest.spyOn(logger, 'debug').mockImplementation(() => {});

      service.handleSnapshot(makeQuantityMissingSnapshot(sh(8, 45, 0)));
      clockMs = Date.parse(sh(9, 25, 0));
      service.handleSnapshot(makeQuantityMissingSnapshot(sh(9, 25, 0)));
      await (
        service as unknown as { queue: { drain: () => Promise<void> } }
      ).queue.drain();

      expect(warnSpy).not.toHaveBeenCalledWith(
        expect.stringContaining('quantity_missing_frame'),
      );
      const missingDebugs = debugSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((msg) => msg.includes('quantity_missing_frame'));
      expect(missingDebugs).toHaveLength(2);
    });

    it('logs WARN on first frame in continuous trading session and throttles duplicates per (securityId, source) within 60s', async () => {
      const harness = makeRedisHarness();
      let clockMs = Date.parse(sh(9, 31, 0));
      const service = new RealtimeMarketDataProductService(
        makeConfig('shadow'),
        { now: () => clockMs } as any,
        harness.redis,
        new OpenCandleAggregator(),
        { seal: jest.fn(), discardDue: jest.fn() } as any,
        emptyAllowlist,
      );
      const logger = (service as unknown as { logger: any }).logger;
      const warnSpy = jest.spyOn(logger, 'warn').mockImplementation(() => {});

      // t = 09:31:00 -> first WARN for (1, tdx)
      service.handleSnapshot(
        makeQuantityMissingSnapshot(sh(9, 31, 0), 1, 'tdx'),
      );
      // t = 09:31:10 -> within 60s, throttled for (1, tdx)
      clockMs += 10_000;
      service.handleSnapshot(
        makeQuantityMissingSnapshot(sh(9, 31, 10), 1, 'tdx'),
      );
      // t = 09:31:10 -> different securityId (2, tdx) is NOT throttled
      service.handleSnapshot(
        makeQuantityMissingSnapshot(sh(9, 31, 10), 2, 'tdx'),
      );
      // t = 09:32:01 -> >= 60s later, emits WARN again for (1, tdx)
      clockMs = Date.parse(sh(9, 32, 1));
      service.handleSnapshot(
        makeQuantityMissingSnapshot(sh(9, 32, 1), 1, 'tdx'),
      );

      await (
        service as unknown as { queue: { drain: () => Promise<void> } }
      ).queue.drain();

      const missingWarns = warnSpy.mock.calls
        .map((c) => String(c[0]))
        .filter((msg) => msg.includes('quantity_missing_frame'));
      expect(missingWarns).toEqual([
        'candle quantity_missing_frame securityId=1 source=tdx',
        'candle quantity_missing_frame securityId=2 source=tdx',
        'candle quantity_missing_frame securityId=1 source=tdx',
      ]);
    });
  });

  describe('P0-2, P0-3, P0-5: MULTI/EXEC guard, trading-day scan guard, and exact isAlreadySealed', () => {
    it('P0-2: registerDueIfFirst rejects when MULTI/EXEC returns per-command Error and seal failure does not publish sealed trigger', async () => {
      const harness = makeRedisHarness();
      harness.chain.exec.mockResolvedValue([
        [null, 1],
        [new Error('OOM command not allowed'), null],
      ]);
      const aggregator = new OpenCandleAggregator();
      const finalizer = {
        seal: jest.fn().mockResolvedValue(false),
        discardDue: jest.fn().mockResolvedValue(false),
      } as any;
      const handoff = {
        publish: jest.fn().mockResolvedValue(undefined),
      } as any;
      const t0 = Date.parse('2026-07-28T01:30:00.000Z');
      let clockMs = t0 + 10_000;
      const service = new RealtimeMarketDataProductService(
        makeConfig('shadow'),
        { now: () => clockMs } as any,
        harness.redis,
        aggregator,
        finalizer,
        emptyAllowlist,
        handoff,
      );

      service.handleSnapshot(makeSnapshot({ eventTime: sh(9, 30, 5) }));
      await (
        service as unknown as { queue: { drain: () => Promise<void> } }
      ).queue.drain();

      expect(
        (service as unknown as { dueRegistrationFailureCount: number })
          .dueRegistrationFailureCount,
      ).toBe(1);

      // Simulate due scan with candidate in memory and seal returning false (OOM)
      harness.client.zrangebyscore.mockResolvedValue([`1:tdx:${t0}`]);
      clockMs = t0 + 70_000;
      await scanAndDrain(service);

      expect(finalizer.seal).toHaveBeenCalledTimes(1);
      expect(handoff.publish).not.toHaveBeenCalled();
    });

    it('P0-3: scanDue is silent on weekends and statutory holidays without Redis writes or BullMQ dispatches', async () => {
      const harness = makeRedisHarness();
      const allowlist = {
        list: jest.fn((source: DataSource) =>
          source === DataSource.TDX
            ? [{ securityId: 1, formatCode: '600030.SH' }]
            : [],
        ),
      } as any;
      const handoff = {
        publish: jest.fn().mockResolvedValue(undefined),
      } as any;
      const timezoneService = {
        isTradingDay: jest.fn().mockResolvedValue(false),
      } as any;

      // Saturday 10:00 Asia/Shanghai (2026-08-01 02:00Z)
      let clockMs = Date.parse('2026-08-01T02:00:00.000Z');
      const service = new RealtimeMarketDataProductService(
        makeConfig('on'),
        { now: () => clockMs } as any,
        harness.redis,
        new OpenCandleAggregator(),
        { seal: jest.fn(), discardDue: jest.fn() } as any,
        allowlist,
        handoff,
        undefined,
        timezoneService,
      );

      await scanAndDrain(service);
      expect(timezoneService.isTradingDay).not.toHaveBeenCalled();
      expect(harness.client.multi).not.toHaveBeenCalled();
      expect(harness.client.zrangebyscore).not.toHaveBeenCalled();
      expect(handoff.publish).not.toHaveBeenCalled();

      // Sunday 10:00 Asia/Shanghai (2026-08-02 02:00Z)
      clockMs = Date.parse('2026-08-02T02:00:00.000Z');
      await scanAndDrain(service);
      expect(timezoneService.isTradingDay).not.toHaveBeenCalled();
      expect(harness.client.multi).not.toHaveBeenCalled();
      expect(harness.client.zrangebyscore).not.toHaveBeenCalled();

      // Statutory holiday weekday 10:00 Asia/Shanghai (2026-10-01 Thursday)
      clockMs = Date.parse('2026-10-01T02:00:00.000Z');
      await scanAndDrain(service);
      clockMs += 1_000;
      await scanAndDrain(service);
      expect(timezoneService.isTradingDay).toHaveBeenCalledTimes(2);
      expect(harness.client.multi).not.toHaveBeenCalled();
      expect(harness.client.zrangebyscore).not.toHaveBeenCalled();
      expect(handoff.publish).not.toHaveBeenCalled();
    });

    it('P0-5: does not swallow due bucket T when T+1 already updated sealedThroughBucket if T is not in closedK', async () => {
      const harness = makeRedisHarness();
      const t0 = Date.parse('2026-07-28T01:30:00.000Z');
      const t1 = t0 + 60_000;
      const memberT0 = `1:tdx:${t0}`;
      harness.client.zrangebyscore.mockResolvedValue([memberT0]);
      (harness.client as any).hexists = jest.fn().mockResolvedValue(0);
      harness.client.hgetall.mockImplementation((key: string) =>
        key.includes(':manifest')
          ? Promise.resolve({})
          : Promise.resolve({ sealedThroughBucket: String(t1) }),
      );
      const finalizer = {
        seal: jest.fn(),
        discardDue: jest.fn().mockResolvedValue(true),
      } as any;
      const service = new RealtimeMarketDataProductService(
        makeConfig('shadow'),
        { now: () => t0 + 70_000 } as any,
        harness.redis,
        new OpenCandleAggregator(),
        finalizer,
        emptyAllowlist,
      );

      await scanAndDrain(service);

      expect((harness.client as any).hexists).toHaveBeenCalledWith(
        expect.stringContaining(':candle:1m:closed'),
        String(t0),
      );
      expect(harness.client.zrem).not.toHaveBeenCalled();
      expect(finalizer.discardDue).toHaveBeenCalledWith(
        harness.client,
        expect.objectContaining({ bucketStartMs: t0 }),
        'backend_restart_open_state_lost',
        t0 + 70_000,
      );
    });

    it('P0-7 follow-up: handleSnapshot keeps aggregating in memory during connecting/reconnecting when Redis is configured', async () => {
      const harness = makeRedisHarness();
      (harness.client as any).status = 'reconnecting';
      harness.redis.isConfigured = jest.fn().mockReturnValue(true);
      harness.redis.isAvailable = jest.fn().mockReturnValue(false);

      const aggregator = new OpenCandleAggregator();
      const applySpy = jest.spyOn(aggregator, 'applySnapshot');
      const fixedNow = Date.parse('2026-07-28T01:30:30.000Z');
      const service = new RealtimeMarketDataProductService(
        makeConfig('shadow'),
        { now: () => fixedNow } as any,
        harness.redis,
        aggregator,
        { seal: jest.fn(), discardDue: jest.fn() } as any,
        emptyAllowlist,
      );

      service.handleSnapshot(makeSnapshot({ eventTime: sh(9, 30, 5) }));
      await (
        service as unknown as { queue: { drain: () => Promise<void> } }
      ).queue.drain();

      expect(applySpy).toHaveBeenCalledTimes(1);
    });
  });
});

describe('candle.due.finalize span verdict attribution', () => {
  const bucketStartMs = Date.parse('2026-07-28T01:30:00.000Z');
  const member = `1:tdx:${bucketStartMs}`;

  interface RecordedSpan {
    readonly setAttribute: jest.Mock;
    readonly addEvent: jest.Mock;
    readonly setStatus: jest.Mock;
    readonly end: jest.Mock;
  }

  let spans: RecordedSpan[];

  beforeEach(() => {
    spans = [];
    jest.spyOn(tracer, 'withCandleSpan').mockImplementation(((
      _name: string,
      fn: (span: RecordedSpan) => unknown,
    ) => {
      const span: RecordedSpan = {
        setAttribute: jest.fn(),
        addEvent: jest.fn(),
        setStatus: jest.fn(),
        end: jest.fn(),
      };
      spans.push(span);
      try {
        return fn(span);
      } finally {
        span.end();
      }
    }) as never);
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  function runProcessDueMember(params: {
    readonly redis: ReturnType<typeof makeRedisHarness>;
    readonly aggregator: OpenCandleAggregator;
    readonly seal: jest.Mock;
    readonly discardDue?: jest.Mock;
    readonly handoff?: any;
    readonly now: number;
  }): Promise<void> {
    const service = new RealtimeMarketDataProductService(
      makeConfig('shadow'),
      { now: () => params.now } as any,
      params.redis.redis,
      params.aggregator,
      {
        seal: params.seal,
        discardDue: params.discardDue ?? jest.fn().mockResolvedValue(true),
      } as any,
      emptyAllowlist,
      params.handoff,
    );
    return (
      service as unknown as {
        processDueMember: (
          client: unknown,
          tradingDay: string,
          member: string,
          decoded: {
            securityId: number;
            source: 'tdx';
            bucketStartMs: number;
          },
          now: number,
        ) => Promise<void>;
      }
    ).processDueMember.call(
      service,
      params.redis.client,
      '20260728',
      member,
      { securityId: 1, source: 'tdx', bucketStartMs },
      params.now,
    );
  }

  function verdictOf(span: RecordedSpan): unknown {
    return span.setAttribute.mock.calls.find(([key]) => key === 'verdict')?.[1];
  }

  it('sets verdict=already_sealed when the bucket is already in closedK', async () => {
    const redis = makeRedisHarness();
    (redis.client as any).hexists = jest.fn().mockResolvedValue(1);

    await runProcessDueMember({
      redis,
      aggregator: new OpenCandleAggregator(),
      seal: jest.fn(),
      now: bucketStartMs + 65_000,
    });

    expect(spans).toHaveLength(1);
    expect(verdictOf(spans[0])).toBe('already_sealed');
  });

  it('sets verdict=hard_horizon when the due is past the finalization horizon', async () => {
    const redis = makeRedisHarness();

    await runProcessDueMember({
      redis,
      aggregator: new OpenCandleAggregator(),
      seal: jest.fn(),
      now: bucketStartMs + 130_000,
    });

    expect(spans).toHaveLength(1);
    expect(verdictOf(spans[0])).toBe('hard_horizon');
  });

  it('sets verdict=sealed when a valid candle commits', async () => {
    const redis = makeRedisHarness();
    const aggregator = new OpenCandleAggregator();
    aggregator.applySnapshot(
      makeSnapshot({ eventTime: sh(9, 30), cumulativeVolume: '100' }),
    );
    const handoff = { publish: jest.fn().mockResolvedValue(undefined) } as any;

    await runProcessDueMember({
      redis,
      aggregator,
      seal: jest.fn().mockResolvedValue(true),
      handoff,
      now: bucketStartMs + 65_000,
    });

    expect(spans).toHaveLength(1);
    expect(verdictOf(spans[0])).toBe('sealed');
  });

  it('sets verdict=discarded when a frozen candle is invalid', async () => {
    const redis = makeRedisHarness();
    const aggregator = new OpenCandleAggregator();
    aggregator.applySnapshot(
      makeSnapshot({ eventTime: sh(9, 30), cumulativeVolume: '100' }),
    );
    aggregator.markInvalid(1, 'tdx', 'invalid_price', bucketStartMs);
    const handoff = { publish: jest.fn().mockResolvedValue(undefined) } as any;

    await runProcessDueMember({
      redis,
      aggregator,
      seal: jest.fn().mockResolvedValue(true),
      handoff,
      now: bucketStartMs + 65_000,
    });

    expect(spans).toHaveLength(1);
    expect(verdictOf(spans[0])).toBe('discarded');
    expect(spans[0].setAttribute).toHaveBeenCalledWith(
      'discardReason',
      'invalid_price',
    );
  });

  it('sets verdict=discarded when no local candidate exists', async () => {
    const redis = makeRedisHarness();

    await runProcessDueMember({
      redis,
      aggregator: new OpenCandleAggregator(),
      seal: jest.fn(),
      now: bucketStartMs + 65_000,
    });

    expect(spans).toHaveLength(1);
    expect(verdictOf(spans[0])).toBe('discarded');
  });

  it('sets verdict=seal_failed when the finalizer does not commit the frozen candle', async () => {
    const redis = makeRedisHarness();
    const aggregator = new OpenCandleAggregator();
    aggregator.applySnapshot(
      makeSnapshot({ eventTime: sh(9, 30), cumulativeVolume: '100' }),
    );

    await runProcessDueMember({
      redis,
      aggregator,
      seal: jest.fn().mockResolvedValue(false),
      now: bucketStartMs + 65_000,
    });

    expect(spans).toHaveLength(1);
    expect(verdictOf(spans[0])).toBe('seal_failed');
    expect(spans[0].addEvent).toHaveBeenCalledWith('seal_failed');
    // Failed commit keeps the frozen candidate for the next due retry.
    expect(aggregator.peekCandidate(1, 'tdx', bucketStartMs)).not.toBeNull();
  });
});
