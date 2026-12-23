import {
  buildOpeningAuctionRedisKey,
  isOpeningAuctionBatchV1,
  OPENING_AUCTION_OPEN_JOB_NAME,
  OPENING_AUCTION_PREVIEW_JOB_NAME,
  OPENING_AUCTION_REDIS_TTL_SECONDS,
  openingAuctionJobId,
  type OpeningAuctionBatchV1,
} from './index';

describe('opening-auction-snapshot.contract', () => {
  const validBatch: OpeningAuctionBatchV1 = {
    schemaVersion: 1,
    phase: 'OPEN_0925',
    tradingDay: '2026-12-22',
    batchId: '2026-12-22:OPEN_0925',
    emittedAtMs: Date.parse('2026-12-22T09:25:02.000+08:00'),
    complete: true,
    quotes: [
      {
        securityId: 1,
        securityCode: '518880.SH',
        source: 'qmt',
        assetClass: 'ETF',
        auctionStatus: 'MATCHED',
        eventTimeMs: Date.parse('2026-12-22T09:25:00.000+08:00'),
        capturedAtMs: Date.parse('2026-12-22T09:25:01.000+08:00'),
        preCloseLi: '7400',
        openPriceLi: '7407',
        indicativePriceLi: '7407',
        auctionVolumeLots: 1200,
        bidVol1Lots: 500,
        askVol1Lots: 300,
        unmatchedSide: 'BUY',
        unmatchedLots: 200,
        limitUpLi: '8140',
        limitDownLi: '6660',
        iopvLi: '7406',
        stockStatus: 11,
      },
      {
        securityId: 2,
        securityCode: '000001.SH',
        source: 'qmt',
        assetClass: 'INDEX',
        auctionStatus: 'MATCHED',
        eventTimeMs: Date.parse('2026-12-22T09:25:00.000+08:00'),
        capturedAtMs: Date.parse('2026-12-22T09:25:01.000+08:00'),
        preCloseLi: '3618000',
        openPriceLi: '3620391',
        indicativePriceLi: '3618000',
        auctionVolumeLots: 0,
        bidVol1Lots: 0,
        askVol1Lots: 0,
        unmatchedSide: 'NONE',
        unmatchedLots: 0,
        limitUpLi: null,
        limitDownLi: null,
      },
    ],
  };

  it('exports expected constants and Redis key format', () => {
    expect(OPENING_AUCTION_PREVIEW_JOB_NAME).toBe('opening-auction.preview.v1');
    expect(OPENING_AUCTION_OPEN_JOB_NAME).toBe('opening-auction.open.v1');
    expect(OPENING_AUCTION_REDIS_TTL_SECONDS).toBe(48 * 3600);
    expect(buildOpeningAuctionRedisKey('2026-12-22', 'qmt', 101)).toBe(
      'mist:auction-open:v1:2026-12-22:qmt:101',
    );
    expect(buildOpeningAuctionRedisKey('2026-12-22', 'tdx', 202)).toBe(
      'mist:auction-open:v1:2026-12-22:tdx:202',
    );
    const openJobId = openingAuctionJobId(validBatch);
    expect(openJobId).toBe('opening-auction-v1-2026-12-22-OPEN_0925');
    expect(openJobId).not.toContain(':');
    expect(
      openingAuctionJobId({
        tradingDay: '2026-12-22',
        phase: 'PREVIEW_0922',
      }),
    ).toBe('opening-auction-v1-2026-12-22-PREVIEW_0922');
  });

  it('validates valid OpeningAuctionBatchV1 and rejects malformed payloads', () => {
    expect(isOpeningAuctionBatchV1(validBatch)).toBe(true);
    expect(
      isOpeningAuctionBatchV1({ ...validBatch, phase: 'PREVIEW_0922' }),
    ).toBe(true);
    expect(isOpeningAuctionBatchV1(null)).toBe(false);
    expect(isOpeningAuctionBatchV1({ ...validBatch, schemaVersion: 2 })).toBe(
      false,
    );
    expect(isOpeningAuctionBatchV1({ ...validBatch, phase: 'CLOSE' })).toBe(
      false,
    );
    expect(
      isOpeningAuctionBatchV1({ ...validBatch, tradingDay: '20261222' }),
    ).toBe(false);
    expect(
      isOpeningAuctionBatchV1({
        ...validBatch,
        quotes: [{ ...validBatch.quotes[0], preCloseLi: '7.407' }],
      }),
    ).toBe(false);
    expect(
      isOpeningAuctionBatchV1({
        ...validBatch,
        quotes: [{ ...validBatch.quotes[0], askVol1Lots: -1 }],
      }),
    ).toBe(false);
    expect(
      isOpeningAuctionBatchV1({
        ...validBatch,
        quotes: [{ ...validBatch.quotes[0], assetClass: 'FUTURE' }],
      }),
    ).toBe(false);
  });
});
