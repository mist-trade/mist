import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import {
  DEFAULT_PORTFOLIO_ID,
  PORTFOLIO_ALERT_CATEGORY_AUCTION_PREVIEW_0922,
  PORTFOLIO_ALERT_CONTRACT_VERSION,
  PORTFOLIO_SIGNAL_TYPE_AUCTION_PREVIEW_0922,
  type PortfolioAlertPayloadV1,
} from '@app/contracts';
import type { ShadowStrategyCandidate } from '@app/signal';
import { LiveStrategyPersistenceService } from '../live-strategy-persistence.service';
import type { OpeningAuctionPreviewNotifier } from './opening-auction-job.processor';
import type {
  OpeningAuctionPreviewAlert,
  OpeningAuctionPreviewAnomaly,
} from './opening-auction-preview';
import { RealtimePortfolioHostService } from './realtime-portfolio-host.service';

const TICK_KIND_MARKET_OPEN_0930 = 'MARKET_OPEN_0930';
const PREVIEW_EFFECTIVE_OFFSET_SUFFIX = 'T09:22:30.000+08:00';
const PREVIEW_DEDUPE_PREFIX = 'opening-auction-preview-v1';
const PREVIEW_PERIOD_MINUTES = 1;

/**
 * 将 `09:22` 竞价纠偏预警正式接通唯一交易通知主干道：
 * `strategy_alert_events` → BullMQ → `apps/notification` → 飞书 + Bark。
 * 严格红线：
 * - 仅 `mode === 'on'` 且存在异常时持久化投递；`shadow` / `off` 仅打结构化日志；
 * - 调用 `persistBatch(candidates)` 时严禁传 `checkpoint` 参数；
 * - 绝不写 `virtual_fill_events`、绝不修改 `runtime` / `ledger` / `broker` / `priorDeferredSellKeys`。
 */
@Injectable()
export class OpeningAuctionPreviewNotifierService
  implements OpeningAuctionPreviewNotifier
{
  private readonly logger = new Logger(
    OpeningAuctionPreviewNotifierService.name,
  );

  constructor(
    private readonly portfolioHost: RealtimePortfolioHostService,
    @Optional()
    @Inject(LiveStrategyPersistenceService)
    private readonly persistence?: LiveStrategyPersistenceService | null,
  ) {}

  async notify(alert: OpeningAuctionPreviewAlert): Promise<void> {
    if (!alert.shouldAlert || alert.anomalies.length === 0) {
      return;
    }
    if (this.portfolioHost.mode !== 'on' || !this.persistence) {
      this.logger.log({
        code: 'opening_auction_preview_log_only',
        mode: this.portfolioHost.mode,
        tradingDay: alert.tradingDay,
        anomalyCount: alert.anomalies.length,
      });
      return;
    }

    const primaryMeta = this.portfolioHost.getPrimaryStrategyMeta();
    if (!primaryMeta) {
      this.logger.warn({
        code: 'opening_auction_preview_missing_strategy_meta',
        tradingDay: alert.tradingDay,
      });
      return;
    }

    const strategyIdsByCode = new Map<string, Set<string>>();
    const recordStrategyId = (securityCode: string, rawId: unknown): void => {
      if (typeof rawId !== 'string' || rawId.trim().length === 0) return;
      const set = strategyIdsByCode.get(securityCode) ?? new Set<string>();
      set.add(rawId.trim());
      strategyIdsByCode.set(securityCode, set);
    };
    for (const diag of [alert.previewDiagnostic, alert.baselineDiagnostic]) {
      if (!diag) continue;
      for (const p of diag.intentPreviews) {
        recordStrategyId(p.securityCode, p.strategyId);
      }
      for (const row of [
        ...diag.sellOrders,
        ...diag.presizedCashBufferBuys,
        ...diag.finalIntents,
      ]) {
        if (typeof row.securityCode === 'string') {
          recordStrategyId(row.securityCode, row.strategyId);
        }
      }
    }

    const identityMap = this.portfolioHost.getIdentityMap();
    const bySecurity = new Map<string, OpeningAuctionPreviewAnomaly[]>();
    for (const anomaly of alert.anomalies) {
      const list = bySecurity.get(anomaly.securityCode) ?? [];
      list.push(anomaly);
      bySecurity.set(anomaly.securityCode, list);
    }

    const baseByCode = new Map(
      (alert.baselineDiagnostic?.intentPreviews ?? []).map((p) => [
        p.securityCode,
        p,
      ]),
    );
    const previewByCode = new Map(
      (alert.previewDiagnostic?.intentPreviews ?? []).map((p) => [
        p.securityCode,
        p,
      ]),
    );
    const effectiveTime = new Date(
      `${alert.tradingDay}${PREVIEW_EFFECTIVE_OFFSET_SUFFIX}`,
    );

    const candidates: ShadowStrategyCandidate[] = [];
    for (const [securityCode, items] of bySecurity) {
      const securityId = identityMap.findId(securityCode);
      if (securityId === undefined) {
        this.logger.warn({
          code: 'opening_auction_preview_missing_security_id',
          tradingDay: alert.tradingDay,
          securityCode,
        });
        continue;
      }
      const matchedStrategyIds = [
        ...(strategyIdsByCode.get(securityCode) ?? []),
      ].sort();
      const resolvedMeta =
        (matchedStrategyIds.length > 0 &&
        typeof this.portfolioHost.getStrategyMeta === 'function'
          ? this.portfolioHost.getStrategyMeta(matchedStrategyIds[0])
          : null) ?? primaryMeta;
      const resolvedStrategyId =
        matchedStrategyIds.length > 0
          ? matchedStrategyIds.join(', ')
          : primaryMeta.strategyId;

      const base = baseByCode.get(securityCode);
      const prev = previewByCode.get(securityCode);
      const summary = items.map((i) => i.detail).join('；');
      const portfolioAlert: PortfolioAlertPayloadV1 = {
        contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
        eventCategory: PORTFOLIO_ALERT_CATEGORY_AUCTION_PREVIEW_0922,
        securityCode,
        period: PREVIEW_PERIOD_MINUTES,
        tickKind: TICK_KIND_MARKET_OPEN_0930,
        effectiveTime: effectiveTime.toISOString(),
        tradingDay: alert.tradingDay,
        strategyId: resolvedStrategyId,
        portfolioId: DEFAULT_PORTFOLIO_ID,
        auctionPreview: {
          summary,
          details: items.map((i) => i.detail),
          anomalyKinds: items.map((i) => i.kind),
          ...(base !== undefined
            ? {
                baselineShares: base.estimatedShares,
                baselineDirection: base.previewDirection,
              }
            : {}),
          ...(prev !== undefined
            ? {
                previewShares: prev.estimatedShares,
                previewDirection: prev.previewDirection,
              }
            : {}),
        },
      };

      candidates.push(
        Object.freeze({
          definitionId: resolvedMeta.definitionId,
          versionId: resolvedMeta.versionId,
          securityId,
          source: resolvedMeta.realtimeSources[0] ?? 'qmt',
          period: PREVIEW_PERIOD_MINUTES,
          signalKind: 'entry',
          signalTime: effectiveTime,
          triggerPrice: prev?.referencePriceYuan ?? 0,
          pivotTime: null,
          pivotPrice: null,
          signalType: PORTFOLIO_SIGNAL_TYPE_AUCTION_PREVIEW_0922,
          barType: 'complete',
          decisionTrace: {
            status: 'emitted',
            eventCategory: PORTFOLIO_ALERT_CATEGORY_AUCTION_PREVIEW_0922,
            summary,
            anomalies: items,
            strategyIds: matchedStrategyIds,
          },
          contextSnapshot: Object.freeze({
            portfolioMode: this.portfolioHost.mode,
            portfolioStrategyId: resolvedStrategyId,
            portfolioAlert,
          }),
          ruleSnapshot: resolvedMeta.ruleSnapshot,
          dedupeKey: `${PREVIEW_DEDUPE_PREFIX}:${alert.tradingDay}:${DEFAULT_PORTFOLIO_ID}:${securityCode}`,
        }),
      );
    }

    if (candidates.length === 0) {
      return;
    }

    // 严禁传入 checkpoint 参数；绝不写入 virtual_fill_events
    const persisted = await this.persistence.persistBatch(candidates);
    const created = persisted.filter((r) => r.alertEventId !== null);
    if (created.length > 0) {
      await this.persistence.publishGroupedDeliveries(created);
    }
  }
}
