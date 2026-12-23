export const OPENING_AUCTION_PREVIEW_JOB_NAME =
  'opening-auction.preview.v1' as const;
export const OPENING_AUCTION_OPEN_JOB_NAME = 'opening-auction.open.v1' as const;
export const OPENING_AUCTION_REDIS_TTL_SECONDS = 48 * 3600;

export type OpeningAuctionPhase = 'PREVIEW_0922' | 'OPEN_0925';
export type OpeningAuctionAssetClass = 'ETF' | 'STOCK' | 'INDEX';
export type OpeningAuctionStatus = 'MATCHED' | 'UNMATCHED' | 'SUSPENDED';
export type OpeningAuctionUnmatchedSide = 'BUY' | 'SELL' | 'NONE';
export type OpeningAuctionSource = 'qmt' | 'tdx';

export interface OpeningAuctionQuoteV1 {
  readonly securityId: number;
  readonly securityCode: string;
  readonly source: OpeningAuctionSource;
  readonly assetClass: OpeningAuctionAssetClass;
  readonly auctionStatus: OpeningAuctionStatus;
  /** 交易所 stime 毫秒时间戳（绝非宿主机墙钟） */
  readonly eventTimeMs: number;
  readonly capturedAtMs: number;
  /** 交易所权威昨收 / 除权参考价 lastClose（字符串序列化整型厘 Li） */
  readonly preCloseLi: string;
  /** OPEN_0925 匹配后的官方开盘价；UNMATCHED/SUSPENDED 为 null */
  readonly openPriceLi: string | null;
  /** PREVIEW_0922 虚拟撮合价 lastPrice；指数无 09:22 帧时回退 preCloseLi */
  readonly indicativePriceLi: string | null;
  /** 匹配手数（1 手 = 100 股） */
  readonly auctionVolumeLots: number;
  /** 买一档手数 bidVol[0] */
  readonly bidVol1Lots: number;
  /** 卖一档手数 askVol[0] */
  readonly askVol1Lots: number;
  readonly unmatchedSide: OpeningAuctionUnmatchedSide;
  readonly unmatchedLots: number;
  readonly limitUpLi: string | null;
  readonly limitDownLi: string | null;
  /** 可选 ETF 实时参考净值（09:22 拿不到时自动降级为 null） */
  readonly iopvLi?: string | null;
  /** 诊断字段（仅记录不硬编码单一值） */
  readonly stockStatus?: number | null;
}

export interface OpeningAuctionBatchV1 {
  readonly schemaVersion: 1;
  readonly phase: OpeningAuctionPhase;
  /** YYYY-MM-DD */
  readonly tradingDay: string;
  /** 幂等键，如 `${tradingDay}:${phase}` */
  readonly batchId: string;
  readonly emittedAtMs: number;
  /** 全池齐套提前封箱为 true，09:25:15 兜底封箱为 false */
  readonly complete: boolean;
  readonly quotes: readonly OpeningAuctionQuoteV1[];
}

const TRADING_DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const LI_STRING_RE = /^-?\d+$/;
const PHASES = new Set<string>(['PREVIEW_0922', 'OPEN_0925']);
const ASSET_CLASSES = new Set<string>(['ETF', 'STOCK', 'INDEX']);
const AUCTION_STATUSES = new Set<string>(['MATCHED', 'UNMATCHED', 'SUSPENDED']);
const UNMATCHED_SIDES = new Set<string>(['BUY', 'SELL', 'NONE']);
const SOURCES = new Set<string>(['qmt', 'tdx']);

export function buildOpeningAuctionRedisKey(
  tradingDay: string,
  source: OpeningAuctionSource,
  securityId: number,
): string {
  return `mist:auction-open:v1:${tradingDay}:${source}:${securityId}`;
}

/** BullMQ 自定义 jobId（严禁含冒号 `:`，参照 `candleFinalizedJobId` 全程短横线）。 */
export function openingAuctionJobId(
  batch: Pick<OpeningAuctionBatchV1, 'tradingDay' | 'phase'>,
): string {
  return `opening-auction-v1-${batch.tradingDay}-${batch.phase}`;
}

function isLiString(value: unknown): value is string {
  return typeof value === 'string' && LI_STRING_RE.test(value);
}

function isNullableLiString(value: unknown): boolean {
  return value === null || isLiString(value);
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isOpeningAuctionQuoteV1(
  value: unknown,
): value is OpeningAuctionQuoteV1 {
  if (!value || typeof value !== 'object') return false;
  const q = value as Record<string, unknown>;
  return (
    typeof q.securityId === 'number' &&
    Number.isSafeInteger(q.securityId) &&
    q.securityId > 0 &&
    typeof q.securityCode === 'string' &&
    q.securityCode.length > 0 &&
    typeof q.source === 'string' &&
    SOURCES.has(q.source) &&
    typeof q.assetClass === 'string' &&
    ASSET_CLASSES.has(q.assetClass) &&
    typeof q.auctionStatus === 'string' &&
    AUCTION_STATUSES.has(q.auctionStatus) &&
    typeof q.eventTimeMs === 'number' &&
    Number.isFinite(q.eventTimeMs) &&
    typeof q.capturedAtMs === 'number' &&
    Number.isFinite(q.capturedAtMs) &&
    isLiString(q.preCloseLi) &&
    isNullableLiString(q.openPriceLi) &&
    isNullableLiString(q.indicativePriceLi) &&
    isFiniteNonNegative(q.auctionVolumeLots) &&
    isFiniteNonNegative(q.bidVol1Lots) &&
    isFiniteNonNegative(q.askVol1Lots) &&
    typeof q.unmatchedSide === 'string' &&
    UNMATCHED_SIDES.has(q.unmatchedSide) &&
    isFiniteNonNegative(q.unmatchedLots) &&
    isNullableLiString(q.limitUpLi) &&
    isNullableLiString(q.limitDownLi) &&
    (q.iopvLi === undefined || isNullableLiString(q.iopvLi)) &&
    (q.stockStatus === undefined ||
      q.stockStatus === null ||
      (typeof q.stockStatus === 'number' && Number.isFinite(q.stockStatus)))
  );
}

export function isOpeningAuctionBatchV1(
  value: unknown,
): value is OpeningAuctionBatchV1 {
  if (!value || typeof value !== 'object') return false;
  const b = value as Record<string, unknown>;
  return (
    b.schemaVersion === 1 &&
    typeof b.phase === 'string' &&
    PHASES.has(b.phase) &&
    typeof b.tradingDay === 'string' &&
    TRADING_DAY_RE.test(b.tradingDay) &&
    typeof b.batchId === 'string' &&
    b.batchId.length > 0 &&
    typeof b.emittedAtMs === 'number' &&
    Number.isFinite(b.emittedAtMs) &&
    typeof b.complete === 'boolean' &&
    Array.isArray(b.quotes) &&
    b.quotes.every(isOpeningAuctionQuoteV1)
  );
}
