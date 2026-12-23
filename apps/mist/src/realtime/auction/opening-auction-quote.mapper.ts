import {
  type OpeningAuctionAssetClass,
  type OpeningAuctionQuoteV1,
  type OpeningAuctionUnmatchedSide,
} from '@app/contracts';
import { calculatePriceLimits, isEtfSecurity } from '@app/market-data';
import { SecurityType } from '@app/shared-data';
import { yuanToLi } from '@app/strategy';
import { formatShanghaiDateString } from '@app/timezone';
import type { RealtimeAllowlistEntry } from '../realtime-security-allowlist.service';
import type { CanonicalRealtimeSnapshot } from '../realtime.types';

const MS_PER_MINUTE = 60_000;
const MS_PER_SECOND = 1_000;
const SHANGHAI_MIDNIGHT_SUFFIX = 'T00:00:00.000+08:00';

export const PREVIEW_FRAME_START_MS = (9 * 60 + 20) * MS_PER_MINUTE;
export const PREVIEW_WINDOW_START_MS =
  (9 * 60 + 22) * MS_PER_MINUTE + 30 * MS_PER_SECOND;
export const OPEN_CAPTURE_START_MS =
  (9 * 60 + 24) * MS_PER_MINUTE + 50 * MS_PER_SECOND;
export const OPEN_EXCHANGE_CUTOFF_MS = (9 * 60 + 25) * MS_PER_MINUTE;
export const OPEN_FALLBACK_FLUSH_MS =
  (9 * 60 + 25) * MS_PER_MINUTE + 15 * MS_PER_SECOND;
export const OPEN_WINDOW_END_MS =
  (9 * 60 + 29) * MS_PER_MINUTE + 55 * MS_PER_SECOND;
export const MARKET_CONTINUOUS_OPEN_MS = (9 * 60 + 30) * MS_PER_MINUTE;

export interface ShanghaiDayInfo {
  readonly tradingDay: string;
  readonly dayStartMs: number;
  readonly wallOffsetMs: number;
}

export function resolveShanghaiDayInfo(epochMs: number): ShanghaiDayInfo {
  const tradingDay = formatShanghaiDateString(new Date(epochMs));
  const dayStartMs = Date.parse(`${tradingDay}${SHANGHAI_MIDNIGHT_SUFFIX}`);
  return { tradingDay, dayStartMs, wallOffsetMs: epochMs - dayStartMs };
}

export function resolveAuctionAssetClass(
  securityCode: string,
  securityType?: SecurityType,
): OpeningAuctionAssetClass {
  if (securityType === SecurityType.INDEX) return 'INDEX';
  if (isEtfSecurity(securityCode)) return 'ETF';
  return 'STOCK';
}

function toFiniteNonNegative(value: unknown): number {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

function parseQmtVolArray(value: unknown): readonly number[] {
  if (!Array.isArray(value)) return [];
  return value.map(toFiniteNonNegative);
}

function readOptionalPositiveNumber(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function readStockStatus(
  native: Readonly<Record<string, unknown>>,
): number | null {
  const raw = native.stockStatus;
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
  return null;
}

function readIopvLi(native: Readonly<Record<string, unknown>>): string | null {
  const raw =
    readOptionalPositiveNumber(native.iopv) ??
    readOptionalPositiveNumber(native.IOPV);
  return raw !== null ? yuanToLi(raw).toString() : null;
}

function resolvePriceLimitsLi(
  preClose: number,
  securityCode: string,
  assetClass: OpeningAuctionAssetClass,
  eventTimeMs: number,
): { readonly limitUpLi: string | null; readonly limitDownLi: string | null } {
  if (assetClass === 'INDEX' || !(preClose > 0)) {
    return { limitUpLi: null, limitDownLi: null };
  }
  const limits = calculatePriceLimits(
    preClose,
    securityCode,
    undefined,
    eventTimeMs,
  );
  return {
    limitUpLi: limits.limitUp > 0 ? yuanToLi(limits.limitUp).toString() : null,
    limitDownLi:
      limits.limitDown > 0 ? yuanToLi(limits.limitDown).toString() : null,
  };
}

function resolveUnmatched(
  bidVol: readonly number[],
  askVol: readonly number[],
): {
  readonly unmatchedSide: OpeningAuctionUnmatchedSide;
  readonly unmatchedLots: number;
} {
  const buyUnmatched = bidVol[1] ?? 0;
  const sellUnmatched = askVol[1] ?? 0;
  if (buyUnmatched <= 0 && sellUnmatched <= 0) {
    return { unmatchedSide: 'NONE', unmatchedLots: 0 };
  }
  return buyUnmatched >= sellUnmatched
    ? { unmatchedSide: 'BUY', unmatchedLots: buyUnmatched }
    : { unmatchedSide: 'SELL', unmatchedLots: sellUnmatched };
}

function parsePreClose(snapshot: CanonicalRealtimeSnapshot): number {
  const lastClose = snapshot.prices.lastClose;
  if (
    typeof lastClose === 'number' &&
    Number.isFinite(lastClose) &&
    lastClose > 0
  ) {
    return lastClose;
  }
  const nativeLastClose = readOptionalPositiveNumber(snapshot.native.lastClose);
  return nativeLastClose ?? 0;
}

function isExplicitlySuspended(
  native: Readonly<Record<string, unknown>>,
): boolean {
  return native.isSuspended === true || native.suspended === true;
}

/** 构造 `PREVIEW_0922` 虚拟撮合快照（仅接受 09:20:00 <= eventTime < 09:25:00 的 QMT 帧）。 */
export function buildPreviewQuoteFromSnapshot(
  snapshot: CanonicalRealtimeSnapshot,
  eventTimeMs: number,
  capturedAtMs: number,
): OpeningAuctionQuoteV1 {
  const assetClass = resolveAuctionAssetClass(
    snapshot.providerSymbol,
    snapshot.securityType,
  );
  const preClose = parsePreClose(snapshot);
  const preCloseLi = preClose > 0 ? yuanToLi(preClose).toString() : '0';
  const lastPrice =
    readOptionalPositiveNumber(snapshot.prices.last) ??
    readOptionalPositiveNumber(snapshot.native.lastPrice);
  const indicativePriceLi =
    lastPrice !== null ? yuanToLi(lastPrice).toString() : preCloseLi;
  const bidVol = parseQmtVolArray(snapshot.native.bidVol);
  const askVol = parseQmtVolArray(snapshot.native.askVol);
  const bidVol1Lots = bidVol[0] ?? 0;
  const askVol1Lots = askVol[0] ?? 0;
  const auctionVolumeLots = Math.min(bidVol1Lots, askVol1Lots);
  const { unmatchedSide, unmatchedLots } = resolveUnmatched(bidVol, askVol);
  const { limitUpLi, limitDownLi } = resolvePriceLimitsLi(
    preClose,
    snapshot.providerSymbol,
    assetClass,
    eventTimeMs,
  );
  return {
    securityId: snapshot.securityId,
    securityCode: snapshot.providerSymbol,
    source: 'qmt',
    assetClass,
    auctionStatus: isExplicitlySuspended(snapshot.native)
      ? 'SUSPENDED'
      : indicativePriceLi !== '0'
        ? 'MATCHED'
        : 'UNMATCHED',
    eventTimeMs,
    capturedAtMs,
    preCloseLi,
    openPriceLi: null,
    indicativePriceLi,
    auctionVolumeLots,
    bidVol1Lots,
    askVol1Lots,
    unmatchedSide,
    unmatchedLots,
    limitUpLi,
    limitDownLi,
    iopvLi: assetClass === 'ETF' ? readIopvLi(snapshot.native) : null,
    stockStatus: readStockStatus(snapshot.native),
  };
}

/** 构造 `OPEN_0925` 官方开盘快照（仅接受 `eventTime >= 09:25:00` 且 `open > 0` 的 QMT 帧）。 */
export function buildOpenQuoteFromSnapshot(
  snapshot: CanonicalRealtimeSnapshot,
  eventTimeMs: number,
  capturedAtMs: number,
): OpeningAuctionQuoteV1 | null {
  const openPrice =
    readOptionalPositiveNumber(snapshot.prices.open) ??
    readOptionalPositiveNumber(snapshot.native.open);
  if (openPrice === null) return null;

  const assetClass = resolveAuctionAssetClass(
    snapshot.providerSymbol,
    snapshot.securityType,
  );
  const preClose = parsePreClose(snapshot);
  const preCloseLi = preClose > 0 ? yuanToLi(preClose).toString() : '0';
  const openPriceLi = yuanToLi(openPrice).toString();
  const bidVol = parseQmtVolArray(snapshot.native.bidVol);
  const askVol = parseQmtVolArray(snapshot.native.askVol);
  // QMT 原生 volume 单位为「手」（100 股），仅 pvolume 为股
  const auctionVolumeLots = toFiniteNonNegative(
    snapshot.native.volume ?? snapshot.cumulativeVolume,
  );
  const { unmatchedSide, unmatchedLots } = resolveUnmatched(bidVol, askVol);
  const { limitUpLi, limitDownLi } = resolvePriceLimitsLi(
    preClose,
    snapshot.providerSymbol,
    assetClass,
    eventTimeMs,
  );
  return {
    securityId: snapshot.securityId,
    securityCode: snapshot.providerSymbol,
    source: 'qmt',
    assetClass,
    auctionStatus: 'MATCHED',
    eventTimeMs,
    capturedAtMs,
    preCloseLi,
    openPriceLi,
    indicativePriceLi: openPriceLi,
    auctionVolumeLots,
    bidVol1Lots: bidVol[0] ?? 0,
    askVol1Lots: askVol[0] ?? 0,
    unmatchedSide,
    unmatchedLots,
    limitUpLi,
    limitDownLi,
    iopvLi: assetClass === 'ETF' ? readIopvLi(snapshot.native) : null,
    stockStatus: readStockStatus(snapshot.native),
  };
}

/** `09:25:15` 兜底封箱：未落定标的标 `UNMATCHED`（明确停牌标 `SUSPENDED`），严禁用 `preCloseLi` 伪造开盘价。 */
export function buildFallbackOpenQuote(
  entry: RealtimeAllowlistEntry,
  lastSnapshot: CanonicalRealtimeSnapshot | undefined,
  dayStartMs: number,
  capturedAtMs: number,
): OpeningAuctionQuoteV1 {
  const assetClass = resolveAuctionAssetClass(
    entry.formatCode,
    lastSnapshot?.securityType ?? entry.securityType,
  );
  const preClose = lastSnapshot ? parsePreClose(lastSnapshot) : 0;
  const preCloseLi = preClose > 0 ? yuanToLi(preClose).toString() : '0';
  const suspended = lastSnapshot
    ? isExplicitlySuspended(lastSnapshot.native)
    : false;
  const { limitUpLi, limitDownLi } = resolvePriceLimitsLi(
    preClose,
    entry.formatCode,
    assetClass,
    dayStartMs + OPEN_EXCHANGE_CUTOFF_MS,
  );
  return {
    securityId: entry.securityId,
    securityCode: entry.formatCode,
    source: 'qmt',
    assetClass,
    auctionStatus: suspended ? 'SUSPENDED' : 'UNMATCHED',
    eventTimeMs: dayStartMs + OPEN_EXCHANGE_CUTOFF_MS,
    capturedAtMs,
    preCloseLi,
    openPriceLi: null,
    indicativePriceLi: null,
    auctionVolumeLots: 0,
    bidVol1Lots: 0,
    askVol1Lots: 0,
    unmatchedSide: 'NONE',
    unmatchedLots: 0,
    limitUpLi,
    limitDownLi,
    iopvLi: null,
    stockStatus: lastSnapshot ? readStockStatus(lastSnapshot.native) : null,
  };
}

/** `09:22:30` 预览：对无 09:22 帧的 `INDEX` 标的自动回退 `indicativePriceLi = preCloseLi`。 */
export function buildFallbackIndexPreviewQuote(
  entry: RealtimeAllowlistEntry,
  lastSnapshot: CanonicalRealtimeSnapshot | undefined,
  dayStartMs: number,
  capturedAtMs: number,
): OpeningAuctionQuoteV1 {
  const preClose = lastSnapshot ? parsePreClose(lastSnapshot) : 0;
  const preCloseLi = preClose > 0 ? yuanToLi(preClose).toString() : '0';
  return {
    securityId: entry.securityId,
    securityCode: entry.formatCode,
    source: 'qmt',
    assetClass: 'INDEX',
    auctionStatus: preClose > 0 ? 'MATCHED' : 'UNMATCHED',
    eventTimeMs: dayStartMs + PREVIEW_WINDOW_START_MS,
    capturedAtMs,
    preCloseLi,
    openPriceLi: null,
    indicativePriceLi: preCloseLi,
    auctionVolumeLots: 0,
    bidVol1Lots: 0,
    askVol1Lots: 0,
    unmatchedSide: 'NONE',
    unmatchedLots: 0,
    limitUpLi: null,
    limitDownLi: null,
    iopvLi: null,
    stockStatus: lastSnapshot ? readStockStatus(lastSnapshot.native) : null,
  };
}
