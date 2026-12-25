import type {
  OpeningAuctionBatchV1,
  OpeningAuctionQuoteV1,
} from '@app/contracts';
import type { StrategyBar } from '@app/market-data';
import type {
  PendingNextBarBatchSnapshot,
  PortfolioLedgerSnapshot,
  PortfolioRebalancer,
  SecurityCode,
  SecurityLotSizeMap,
  StrategyId,
} from '@app/portfolio-engine';
import { liToYuan } from '@app/strategy';
import { buildPendingBatchDiagnostic } from './portfolio-order-preview';
import type { PendingBatchDiagnosticSnapshot } from './realtime-portfolio-host.types';

const GAP_THRESHOLD = 0.02;
const SHARES_DELTA_RATIO_THRESHOLD = 0.1;
const UNMATCHED_PRESSURE_THRESHOLD = 0.2;
const IOPV_DEVIATION_THRESHOLD = 0.015;
const DEFAULT_LOT_SIZE = 100;

export type OpeningAuctionAnomalyKind =
  | 'GAP_AND_SHARES_SHIFT'
  | 'TOLERANCE_BAND_FLIP'
  | 'LIMIT_LOCKED_OR_TOUCHED'
  | 'SUSPENDED'
  | 'UNMATCHED_PRESSURE'
  | 'IOPV_DEVIATION';

export interface OpeningAuctionPreviewAnomaly {
  readonly securityCode: SecurityCode;
  readonly kind: OpeningAuctionAnomalyKind;
  readonly detail: string;
}

export interface OpeningAuctionPreviewAlert {
  readonly shouldAlert: boolean;
  readonly tradingDay: string;
  readonly batchId: string;
  readonly anomalies: readonly OpeningAuctionPreviewAnomaly[];
  readonly baselineDiagnostic: PendingBatchDiagnosticSnapshot | null;
  readonly previewDiagnostic: PendingBatchDiagnosticSnapshot | null;
  readonly message: string;
}

export interface EvaluateOpeningAuctionPreviewInput {
  readonly batch: OpeningAuctionBatchV1;
  readonly pendingBatch: PendingNextBarBatchSnapshot | null;
  readonly hasDeferredSells: boolean;
  readonly deferredSellCodes?: readonly SecurityCode[];
  readonly ledger: PortfolioLedgerSnapshot;
  readonly latestBars: ReadonlyMap<SecurityCode, StrategyBar>;
  readonly lotSizeBySecurity: SecurityLotSizeMap;
  readonly getRebalancer: (strategyId: StrategyId) => PortfolioRebalancer;
}

function buildBarsWithPriceMap(
  baseBars: ReadonlyMap<SecurityCode, StrategyBar>,
  quotes: readonly OpeningAuctionQuoteV1[],
  pickPriceLi: (quote: OpeningAuctionQuoteV1) => bigint,
): ReadonlyMap<SecurityCode, StrategyBar> {
  const out = new Map<SecurityCode, StrategyBar>(baseBars);
  for (const q of quotes) {
    const priceLi = pickPriceLi(q);
    if (priceLi <= 0n) continue;
    const price = liToYuan(priceLi);
    const existing = out.get(q.securityCode);
    if (existing) {
      out.set(q.securityCode, {
        ...existing,
        open: price,
        high: price,
        low: price,
        close: price,
      });
    } else {
      out.set(q.securityCode, {
        securityCode: q.securityCode,
        source: q.source,
        period: 1,
        timestamp: new Date(q.eventTimeMs),
        open: price,
        high: price,
        low: price,
        close: price,
        volume: String(q.auctionVolumeLots * DEFAULT_LOT_SIZE),
        amount: '0',
        type: 'complete',
      });
    }
  }
  return out;
}

function parsePositiveLi(raw: string | null | undefined): bigint {
  if (!raw) return 0n;
  try {
    const v = BigInt(raw);
    return v > 0n ? v : 0n;
  } catch {
    return 0n;
  }
}

/**
 * 纯只读 `09:22` 竞价纠偏评估（零副作用：绝不修改 runtime / ledger / broker / checkpoint）。
 * 无 `pendingNextBarBatch` 且无 `deferredSells` 时直接短路返回静默结果。
 */
export function evaluateOpeningAuctionPreview(
  input: EvaluateOpeningAuctionPreviewInput,
): OpeningAuctionPreviewAlert {
  const { batch, pendingBatch, hasDeferredSells } = input;
  if (!pendingBatch && !hasDeferredSells) {
    return {
      shouldAlert: false,
      tradingDay: batch.tradingDay,
      batchId: batch.batchId,
      anomalies: [],
      baselineDiagnostic: null,
      previewDiagnostic: null,
      message: '',
    };
  }

  const quoteByCode = new Map<SecurityCode, OpeningAuctionQuoteV1>();
  for (const q of batch.quotes) quoteByCode.set(q.securityCode, q);

  const targetCodes = new Set<SecurityCode>();
  if (pendingBatch) {
    for (const o of pendingBatch.sellOrders) targetCodes.add(o.securityCode);
    for (const o of pendingBatch.presizedCashBufferBuys)
      targetCodes.add(o.securityCode);
    for (const i of pendingBatch.finalIntents) targetCodes.add(i.securityCode);
  }
  for (const code of input.deferredSellCodes ?? []) targetCodes.add(code);

  const baselineBars = buildBarsWithPriceMap(
    input.latestBars,
    batch.quotes,
    (q) => parsePositiveLi(q.preCloseLi),
  );
  const previewBars = buildBarsWithPriceMap(
    input.latestBars,
    batch.quotes,
    (q) => {
      const ind = parsePositiveLi(q.indicativePriceLi);
      return ind > 0n ? ind : parsePositiveLi(q.preCloseLi);
    },
  );

  const baselineDiagnostic = pendingBatch
    ? buildPendingBatchDiagnostic({
        batch: pendingBatch,
        ledger: input.ledger,
        latestBars: baselineBars,
        lotSizeBySecurity: input.lotSizeBySecurity,
        getRebalancer: input.getRebalancer,
      })
    : null;
  const previewDiagnostic = pendingBatch
    ? buildPendingBatchDiagnostic({
        batch: pendingBatch,
        ledger: input.ledger,
        latestBars: previewBars,
        lotSizeBySecurity: input.lotSizeBySecurity,
        getRebalancer: input.getRebalancer,
      })
    : null;

  const anomalies: OpeningAuctionPreviewAnomaly[] = [];
  const gapByCode = new Map<SecurityCode, number>();

  const deferredSellCodeSet = new Set<SecurityCode>(
    input.deferredSellCodes ?? [],
  );
  const tradableOrDeferredCodes = new Set<SecurityCode>(deferredSellCodeSet);
  const diagnosedCodes = new Set<SecurityCode>();
  for (const diag of [baselineDiagnostic, previewDiagnostic]) {
    if (!diag) continue;
    for (const p of diag.intentPreviews) {
      diagnosedCodes.add(p.securityCode);
      if (p.previewDirection !== 'SKIP') {
        tradableOrDeferredCodes.add(p.securityCode);
      }
    }
  }
  const formatUnmatchedSideLabel = (
    side: OpeningAuctionQuoteV1['unmatchedSide'],
  ): string => {
    if (side === 'SELL') return '盘口未匹配卖盘';
    if (side === 'BUY') return '盘口未匹配买盘';
    return '盘口未匹配';
  };

  for (const code of [...targetCodes].sort()) {
    const q = quoteByCode.get(code);
    if (!q) continue;
    const preCloseLi = parsePositiveLi(q.preCloseLi);
    const indicativeLi = parsePositiveLi(q.indicativePriceLi) || preCloseLi;
    if (preCloseLi > 0n && indicativeLi > 0n) {
      gapByCode.set(
        code,
        Math.abs(Number(indicativeLi - preCloseLi) / Number(preCloseLi)),
      );
    }

    if (q.auctionStatus === 'SUSPENDED') {
      anomalies.push({
        securityCode: code,
        kind: 'SUSPENDED',
        detail: `${code} 竞价停牌`,
      });
    }

    const limitUpLi = parsePositiveLi(q.limitUpLi);
    const limitDownLi = parsePositiveLi(q.limitDownLi);
    const atLimitUp = limitUpLi > 0n && indicativeLi >= limitUpLi;
    const atLimitDown = limitDownLi > 0n && indicativeLi <= limitDownLi;
    const oneSideSealed =
      (atLimitUp && q.askVol1Lots === 0 && q.bidVol1Lots > 0) ||
      (atLimitDown && q.bidVol1Lots === 0 && q.askVol1Lots > 0);
    if (atLimitUp || atLimitDown || oneSideSealed) {
      anomalies.push({
        securityCode: code,
        kind: 'LIMIT_LOCKED_OR_TOUCHED',
        detail: `${code} ${atLimitUp ? '触及涨停/封板' : '触及跌停/封板'}`,
      });
    }

    // 纯 SKIP（baseline/preview 均为 SKIP 且非 deferredSell）跳过盘口噪音预警；
    // 若击穿容忍带，下方 TOLERANCE_BAND_FLIP 仍会照常告警。
    const isPureSkip =
      diagnosedCodes.has(code) && !tradableOrDeferredCodes.has(code);
    if (!isPureSkip) {
      const denom = q.auctionVolumeLots + q.unmatchedLots;
      if (
        q.unmatchedLots > 0 &&
        denom > 0 &&
        q.unmatchedLots / denom >= UNMATCHED_PRESSURE_THRESHOLD
      ) {
        anomalies.push({
          securityCode: code,
          kind: 'UNMATCHED_PRESSURE',
          detail: `${code} ${formatUnmatchedSideLabel(q.unmatchedSide)} ${q.unmatchedLots} 手 (${Math.round((q.unmatchedLots / denom) * 100)}%)`,
        });
      }

      if (
        q.assetClass === 'ETF' &&
        q.iopvLi !== undefined &&
        q.iopvLi !== null
      ) {
        const iopvLi = parsePositiveLi(q.iopvLi);
        if (iopvLi > 0n && indicativeLi > 0n) {
          const dev = Number(indicativeLi - iopvLi) / Number(iopvLi);
          if (Math.abs(dev) >= IOPV_DEVIATION_THRESHOLD) {
            anomalies.push({
              securityCode: code,
              kind: 'IOPV_DEVIATION',
              detail: `${code} 相对 IOPV ${dev >= 0 ? '溢价' : '折价'} ${(Math.abs(dev) * 100).toFixed(2)}%`,
            });
          }
        }
      }
    }
  }

  if (baselineDiagnostic && previewDiagnostic) {
    const len = Math.min(
      baselineDiagnostic.intentPreviews.length,
      previewDiagnostic.intentPreviews.length,
    );
    for (let i = 0; i < len; i += 1) {
      const base = baselineDiagnostic.intentPreviews[i];
      const prev = previewDiagnostic.intentPreviews[i];
      const baseSkip = base.previewDirection === 'SKIP';
      const prevSkip = prev.previewDirection === 'SKIP';
      if (baseSkip !== prevSkip) {
        anomalies.push({
          securityCode: prev.securityCode,
          kind: 'TOLERANCE_BAND_FLIP',
          detail: `${prev.securityCode} 容忍带翻转: ${base.previewDirection} -> ${prev.previewDirection}`,
        });
        continue;
      }
      const gap = gapByCode.get(prev.securityCode) ?? 0;
      const lotSize =
        input.lotSizeBySecurity.get(prev.securityCode) ?? DEFAULT_LOT_SIZE;
      const shareDelta = Math.abs(prev.estimatedShares - base.estimatedShares);
      const ratioDelta =
        base.estimatedShares > 0
          ? shareDelta / base.estimatedShares
          : shareDelta > 0
            ? 1
            : 0;
      if (
        gap >= GAP_THRESHOLD &&
        (ratioDelta > SHARES_DELTA_RATIO_THRESHOLD || shareDelta >= lotSize)
      ) {
        anomalies.push({
          securityCode: prev.securityCode,
          kind: 'GAP_AND_SHARES_SHIFT',
          detail: `${prev.securityCode} 跳空 ${(gap * 100).toFixed(2)}% 股数变化 ${base.estimatedShares} -> ${prev.estimatedShares}`,
        });
      }
    }
  }

  const shouldAlert = anomalies.length > 0;
  const message = shouldAlert
    ? `【09:22 竞价纠偏】${batch.tradingDay}\n${anomalies.map((a) => `- ${a.detail}`).join('\n')}`
    : '';

  return {
    shouldAlert,
    tradingDay: batch.tradingDay,
    batchId: batch.batchId,
    anomalies,
    baselineDiagnostic,
    previewDiagnostic,
    message,
  };
}
