import {
  buildOpeningAuctionRedisKey,
  OPENING_AUCTION_REDIS_TTL_SECONDS,
  type OpeningAuctionBatchV1,
} from '@app/contracts';
import { DataSource, SecurityType } from '@app/shared-data';
import type { CanonicalRealtimeSnapshot } from '../realtime.types';
import { RealtimeSnapshotIngressService } from '../realtime-snapshot-ingress.service';
import type { RealtimeAllowlistEntry } from '../realtime-security-allowlist.service';
import { OpeningAuctionCaptureService } from './opening-auction-capture.service';

const DAY = '2026-12-22';
const PREV_DAY = '2026-12-21';

const NINE_SYMBOLS: readonly RealtimeAllowlistEntry[] = [
  { securityId: 1, formatCode: '000001.SH', securityType: SecurityType.INDEX },
  { securityId: 2, formatCode: '510300.SH', securityType: SecurityType.STOCK },
  { securityId: 3, formatCode: '518880.SH', securityType: SecurityType.STOCK },
  { securityId: 4, formatCode: '159985.SZ', securityType: SecurityType.STOCK },
  { securityId: 5, formatCode: '511010.SH', securityType: SecurityType.STOCK },
  { securityId: 6, formatCode: '513100.SH', securityType: SecurityType.STOCK },
  { securityId: 7, formatCode: '159915.SZ', securityType: SecurityType.STOCK },
  { securityId: 8, formatCode: '588000.SH', securityType: SecurityType.STOCK },
  { securityId: 9, formatCode: '600519.SH', securityType: SecurityType.STOCK },
];

function makeSnapshot(params: {
  entry: RealtimeAllowlistEntry;
  source?: 'qmt' | 'tdx';
  eventTime: string;
  capturedAt: string;
  last: number;
  open: number | null;
  lastClose: number;
  volumeLots?: number;
  bidVol?: number[];
  askVol?: number[];
  iopv?: number;
  stockStatus?: number;
  isSuspended?: boolean;
}): CanonicalRealtimeSnapshot {
  return {
    source: params.source ?? 'qmt',
    securityId: params.entry.securityId,
    providerSymbol: params.entry.formatCode,
    securityType: params.entry.securityType,
    eventTime: params.eventTime,
    capturedAt: params.capturedAt,
    prices: {
      last: params.last,
      open: params.open,
      high: params.open,
      low: params.open,
      lastClose: params.lastClose,
    },
    cumulativeVolume: String(params.volumeLots ?? 100),
    cumulativeAmount: '100000',
    quality: {
      level: 'latest-state',
      eventTimeAvailable: true,
      aggregationEligible: true,
      partialPrices: false,
    },
    native: {
      volume: params.volumeLots ?? 100,
      pvolume: (params.volumeLots ?? 100) * 100,
      bidVol: params.bidVol ?? [200, 0],
      askVol: params.askVol ?? [150, 0],
      ...(params.iopv !== undefined ? { iopv: params.iopv } : {}),
      ...(params.stockStatus !== undefined
        ? { stockStatus: params.stockStatus }
        : {}),
      ...(params.isSuspended !== undefined
        ? { isSuspended: params.isSuspended }
        : {}),
    },
  };
}

function createHarness(initialIso: string) {
  let nowMs = Date.parse(initialIso);
  const events: string[] = [];
  const redisStore = new Map<string, { val: string; ttl: number }>();
  const published: OpeningAuctionBatchV1[] = [];

  const clock = {
    getSpeed: () => 1,
    now: () => nowMs,
    nowDate: () => new Date(nowMs),
  };
  const allowlist = {
    list: (source: DataSource) =>
      source === DataSource.QMT ? NINE_SYMBOLS : [],
  };
  const redis = {
    isAvailable: () => true,
    client: {
      set: jest.fn(
        async (key: string, val: string, _ex: string, ttl: number) => {
          events.push(`redis:${key}`);
          redisStore.set(key, { val, ttl });
          return 'OK';
        },
      ),
    },
  };
  const handoff = {
    publish: jest.fn(async () => undefined),
    publishOpeningAuction: jest.fn(async (batch: OpeningAuctionBatchV1) => {
      events.push(`bullmq:${batch.batchId}`);
      published.push(batch);
    }),
  };

  const service = new OpeningAuctionCaptureService(
    clock as any,
    allowlist as any,
    redis as any,
    handoff as any,
  );
  const warnSpy = jest
    .spyOn((service as any).logger, 'warn')
    .mockImplementation(() => undefined);

  return {
    service,
    setNow: (iso: string) => {
      nowMs = Date.parse(iso);
    },
    events,
    redisStore,
    redisSet: redis.client.set,
    published,
    warnSpy,
  };
}

describe('OpeningAuctionCaptureService (Phase 4B)', () => {
  it('filters 07:00 prev-day residue and tdx frames, accepts stime=09:25:00 at local 09:24:57.2, writes Redis 48h before BullMQ', async () => {
    const h = createHarness(`${DAY}T07:00:05.000+08:00`);

    // 07:00 昨收残留帧（open > 0 但 eventTime 为前一日）→ 严禁接纳
    h.service.handleSnapshot(
      makeSnapshot({
        entry: NINE_SYMBOLS[2],
        eventTime: `${PREV_DAY}T15:00:00.000+08:00`,
        capturedAt: `${DAY}T07:00:05.000+08:00`,
        last: 7.38,
        open: 7.35,
        lastClose: 7.38,
      }),
    );

    // 宿主机慢 2.8s：本地 09:24:57.2，交易所 stime=09:25:00 → 必须接纳
    h.setNow(`${DAY}T09:24:57.200+08:00`);

    // tdx 帧 → 完全忽略
    h.service.handleSnapshot(
      makeSnapshot({
        entry: NINE_SYMBOLS[0],
        source: 'tdx',
        eventTime: `${DAY}T09:25:00.000+08:00`,
        capturedAt: `${DAY}T09:24:57.200+08:00`,
        last: 3300,
        open: 3300,
        lastClose: 3295,
      }),
    );
    await h.service.tick();
    expect(h.published.filter((b) => b.phase === 'OPEN_0925')).toHaveLength(0);

    // 全池 9 标的 QMT 09:25:00 帧到齐 → 立即封箱 complete=true
    for (const entry of NINE_SYMBOLS) {
      h.service.handleSnapshot(
        makeSnapshot({
          entry,
          eventTime: `${DAY}T09:25:00.000+08:00`,
          capturedAt: `${DAY}T09:24:57.200+08:00`,
          last: 10,
          open: 10.05,
          lastClose: 10,
          volumeLots: 123,
          bidVol: [50, 0],
          askVol: [60, 0],
        }),
      );
    }
    await new Promise((r) => setImmediate(r));

    const openBatches = h.published.filter((b) => b.phase === 'OPEN_0925');
    expect(openBatches).toHaveLength(1);
    const batch = openBatches[0];
    expect(batch.phase).toBe('OPEN_0925');
    expect(batch.complete).toBe(true);
    expect(batch.quotes).toHaveLength(9);
    // volume 单位为「手」(123)，非 pvolume(12300)
    expect(batch.quotes[2].auctionVolumeLots).toBe(123);
    // INDEX 的涨跌停价必须为 null，ETF/STOCK 由 calculatePriceLimits 实时推算
    expect(batch.quotes[0].limitUpLi).toBeNull();
    expect(batch.quotes[1].limitUpLi).toBe('11000');

    // 不变量 #3：全部 Redis 48h 存证写完后才投递 BullMQ
    expect(h.redisSet).toHaveBeenCalledTimes(9);
    const bullIdx = h.events.findIndex((e) => e === `bullmq:${DAY}:OPEN_0925`);
    const lastRedisIdx = h.events.reduce(
      (acc, e, idx) => (e.startsWith('redis:') ? idx : acc),
      -1,
    );
    expect(bullIdx).toBeGreaterThan(lastRedisIdx);
    const sampleKey = buildOpeningAuctionRedisKey(DAY, 'qmt', 3);
    expect(h.redisStore.get(sampleKey)?.ttl).toBe(
      OPENING_AUCTION_REDIS_TTL_SECONDS,
    );
    const auctionLogs = h.warnSpy.mock.calls
      .map((call) => call[0] as string)
      .filter((msg) => msg.startsWith('auction_snapshot '))
      .map(
        (msg) =>
          JSON.parse(
            msg.slice('auction_snapshot '.length),
          ) as OpeningAuctionBatchV1,
      );
    expect(auctionLogs.filter((b) => b.phase === 'OPEN_0925')).toEqual([batch]);
    expect(auctionLogs.filter((b) => b.phase === 'PREVIEW_0922')).toHaveLength(
      1,
    );
  });

  it('flushes incomplete OPEN_0925 at 09:25:15 marking missing symbols UNMATCHED without faking openPriceLi, and marks explicit suspension SUSPENDED', async () => {
    const h = createHarness(`${DAY}T09:24:55.000+08:00`);
    // 只有 518880.SH 有 09:25 开盘帧；159985.SZ 明确停牌；其余缺帧
    h.service.handleSnapshot(
      makeSnapshot({
        entry: NINE_SYMBOLS[2],
        eventTime: `${DAY}T09:25:00.000+08:00`,
        capturedAt: `${DAY}T09:24:58.000+08:00`,
        last: 7.4,
        open: 7.4,
        lastClose: 7.38,
      }),
    );
    h.service.handleSnapshot(
      makeSnapshot({
        entry: NINE_SYMBOLS[3],
        eventTime: `${DAY}T09:22:00.000+08:00`,
        capturedAt: `${DAY}T09:22:00.000+08:00`,
        last: 2.24,
        open: null,
        lastClose: 2.24,
        isSuspended: true,
      }),
    );

    h.setNow(`${DAY}T09:25:15.000+08:00`);
    await h.service.tick();

    expect(h.published).toHaveLength(1);
    const batch = h.published[0];
    expect(batch.complete).toBe(false);
    const qGold = batch.quotes.find((q) => q.securityCode === '518880.SH')!;
    const qSoy = batch.quotes.find((q) => q.securityCode === '159985.SZ')!;
    const qMissing = batch.quotes.find((q) => q.securityCode === '510300.SH')!;
    expect(qGold.auctionStatus).toBe('MATCHED');
    expect(qGold.openPriceLi).toBe('7400');
    expect(qSoy.auctionStatus).toBe('SUSPENDED');
    expect(qSoy.openPriceLi).toBeNull();
    expect(qMissing.auctionStatus).toBe('UNMATCHED');
    expect(qMissing.openPriceLi).toBeNull();
  });

  it('emits PREVIEW_0922 at 09:22:30 without writing Redis and falls back INDEX indicativePriceLi to preCloseLi', async () => {
    const h = createHarness(`${DAY}T09:21:00.000+08:00`);
    // INDEX 只有盘前昨收，无 09:22 帧
    h.service.handleSnapshot(
      makeSnapshot({
        entry: NINE_SYMBOLS[0],
        eventTime: `${DAY}T09:20:05.000+08:00`,
        capturedAt: `${DAY}T09:20:05.000+08:00`,
        last: 3300,
        open: null,
        lastClose: 3300,
      }),
    );
    // ETF 有 09:22 虚拟撮合帧
    h.service.handleSnapshot(
      makeSnapshot({
        entry: NINE_SYMBOLS[2],
        eventTime: `${DAY}T09:22:15.000+08:00`,
        capturedAt: `${DAY}T09:22:15.000+08:00`,
        last: 7.55,
        open: null,
        lastClose: 7.38,
        bidVol: [400, 120],
        askVol: [300, 0],
        iopv: 7.4,
      }),
    );

    h.setNow(`${DAY}T09:22:30.000+08:00`);
    await h.service.tick();

    expect(h.redisSet).not.toHaveBeenCalled();
    expect(h.published).toHaveLength(1);
    expect(h.published[0].phase).toBe('PREVIEW_0922');
    const idxQuote = h.published[0].quotes.find(
      (q) => q.securityCode === '000001.SH',
    )!;
    const goldQuote = h.published[0].quotes.find(
      (q) => q.securityCode === '518880.SH',
    )!;
    expect(idxQuote.indicativePriceLi).toBe('3300000');
    expect(goldQuote.indicativePriceLi).toBe('7550');
    expect(goldQuote.auctionVolumeLots).toBe(300);
    expect(goldQuote.unmatchedSide).toBe('BUY');
    expect(goldQuote.unmatchedLots).toBe(120);
    expect(goldQuote.iopvLi).toBe('7400');
    expect(h.warnSpy).toHaveBeenCalledTimes(1);
    const loggedPreview = h.warnSpy.mock.calls[0][0] as string;
    expect(loggedPreview.startsWith('auction_snapshot ')).toBe(true);
    expect(JSON.parse(loggedPreview.slice('auction_snapshot '.length))).toEqual(
      h.published[0],
    );
  });

  it('never emits empty OPEN_0925 when cold-started after 09:30 and isolates capture failures from product sink', async () => {
    const h = createHarness(`${DAY}T09:31:00.000+08:00`);
    await h.service.tick();
    expect(h.published).toHaveLength(0);
    expect(h.redisSet).not.toHaveBeenCalled();

    const product = { handleSnapshot: jest.fn() };
    const failingCapture = {
      handleSnapshot: jest.fn(() => {
        throw new Error('boom');
      }),
    };
    const ingress = new RealtimeSnapshotIngressService(
      product as any,
      failingCapture as any,
    );
    const snap = makeSnapshot({
      entry: NINE_SYMBOLS[2],
      eventTime: `${DAY}T09:31:00.000+08:00`,
      capturedAt: `${DAY}T09:31:00.000+08:00`,
      last: 7.4,
      open: 7.4,
      lastClose: 7.38,
    });
    expect(() => ingress.handleSnapshot(snap)).not.toThrow();
    expect(product.handleSnapshot).toHaveBeenCalledTimes(1);
    expect(failingCapture.handleSnapshot).toHaveBeenCalledTimes(1);
  });
});
