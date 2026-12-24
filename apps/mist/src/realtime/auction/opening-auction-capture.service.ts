import {
  Inject,
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import {
  buildOpeningAuctionRedisKey,
  OPENING_AUCTION_REDIS_TTL_SECONDS,
  type OpeningAuctionBatchV1,
  type OpeningAuctionQuoteV1,
} from '@app/contracts';
import { DataSource } from '@app/shared-data';
import { toErrorMessage } from '@app/utils';
import { Clock } from '../clock.service';
import { RealtimeRedisService } from '../realtime-redis.service';
import { RealtimeSecurityAllowlistService } from '../realtime-security-allowlist.service';
import type { CanonicalRealtimeSnapshot } from '../realtime.types';
import {
  CANDLE_FINALIZATION_HANDOFF_PORT,
  type CandleFinalizationHandoffPort,
} from '../strategy-trigger/candle-finalization-handoff.port';
import {
  buildFallbackIndexPreviewQuote,
  buildFallbackOpenQuote,
  buildOpenQuoteFromSnapshot,
  buildPreviewQuoteFromSnapshot,
  OPEN_CAPTURE_START_MS,
  OPEN_EXCHANGE_CUTOFF_MS,
  OPEN_FALLBACK_FLUSH_MS,
  OPEN_WINDOW_END_MS,
  PREVIEW_FRAME_START_MS,
  PREVIEW_WINDOW_START_MS,
  resolveAuctionAssetClass,
  resolveShanghaiDayInfo,
} from './opening-auction-quote.mapper';

const DEFAULT_SCAN_INTERVAL_MS = 1_000;

@Injectable()
export class OpeningAuctionCaptureService
  implements OnModuleInit, OnModuleDestroy
{
  private readonly logger = new Logger(OpeningAuctionCaptureService.name);
  private timer: NodeJS.Timeout | null = null;
  private activeTradingDay: string | null = null;
  private previewEmitted = false;
  private openEmitted = false;
  private emittingPreview = false;
  private emittingOpen = false;
  private readonly lastSnapshotBySecurityId = new Map<
    number,
    CanonicalRealtimeSnapshot
  >();
  private readonly previewQuotesBySecurityId = new Map<
    number,
    OpeningAuctionQuoteV1
  >();
  private readonly openQuotesBySecurityId = new Map<
    number,
    OpeningAuctionQuoteV1
  >();

  constructor(
    private readonly clock: Clock,
    private readonly allowlist: RealtimeSecurityAllowlistService,
    @Optional() private readonly redis?: RealtimeRedisService,
    @Optional()
    @Inject(CANDLE_FINALIZATION_HANDOFF_PORT)
    private readonly handoff?: CandleFinalizationHandoffPort,
  ) {}

  onModuleInit(): void {
    const speed = Math.max(1, this.clock.getSpeed());
    const intervalMs = Math.max(
      100,
      Math.floor(DEFAULT_SCAN_INTERVAL_MS / speed),
    );
    this.timer = setInterval(() => {
      void this.tick();
    }, intervalMs);
    this.timer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 同步旁路截帧入口（严禁抛错或阻塞 K 线主链；仅处理 QMT，忽略 TDX）。 */
  handleSnapshot(snapshot: CanonicalRealtimeSnapshot): void {
    if (snapshot.source !== 'qmt' || !snapshot.eventTime) return;
    const eventTimeMs = Date.parse(snapshot.eventTime);
    if (!Number.isFinite(eventTimeMs)) return;

    const nowMs = this.clock.now();
    const today = resolveShanghaiDayInfo(nowMs);
    this.ensureTradingDay(today.tradingDay);

    const frameDay = resolveShanghaiDayInfo(eventTimeMs);
    // 严格按交易所 eventTime 归属当日过滤（拦掉 07:00 昨收残留帧）
    if (frameDay.tradingDay !== today.tradingDay) return;

    const parsedCapturedMs = Date.parse(snapshot.capturedAt);
    const capturedAtMs = Number.isFinite(parsedCapturedMs)
      ? parsedCapturedMs
      : nowMs;

    this.lastSnapshotBySecurityId.set(snapshot.securityId, snapshot);

    if (
      frameDay.wallOffsetMs >= PREVIEW_FRAME_START_MS &&
      frameDay.wallOffsetMs < OPEN_EXCHANGE_CUTOFF_MS
    ) {
      const previewQuote = buildPreviewQuoteFromSnapshot(
        snapshot,
        eventTimeMs,
        capturedAtMs,
      );
      this.previewQuotesBySecurityId.set(snapshot.securityId, previewQuote);
      return;
    }

    if (frameDay.wallOffsetMs >= OPEN_EXCHANGE_CUTOFF_MS) {
      const openQuote = buildOpenQuoteFromSnapshot(
        snapshot,
        eventTimeMs,
        capturedAtMs,
      );
      if (openQuote !== null) {
        this.openQuotesBySecurityId.set(snapshot.securityId, openQuote);
        if (
          !this.openEmitted &&
          !this.emittingOpen &&
          this.isOpenEmitWindow(today.wallOffsetMs) &&
          this.isAllExpectedOpenMatched()
        ) {
          void this.emitOpenBatch(today.tradingDay, today.dayStartMs, true);
        }
      }
    }
  }

  /** 时钟驱动封箱检查（可被单测显式调用以实现零 flake 推进）。 */
  async tick(): Promise<void> {
    const nowMs = this.clock.now();
    const today = resolveShanghaiDayInfo(nowMs);
    this.ensureTradingDay(today.tradingDay);

    if (
      !this.previewEmitted &&
      !this.emittingPreview &&
      today.wallOffsetMs >= PREVIEW_WINDOW_START_MS &&
      today.wallOffsetMs < OPEN_EXCHANGE_CUTOFF_MS
    ) {
      await this.emitPreviewBatch(today.tradingDay, today.dayStartMs, nowMs);
    }

    if (
      !this.openEmitted &&
      !this.emittingOpen &&
      this.isOpenEmitWindow(today.wallOffsetMs)
    ) {
      if (this.isAllExpectedOpenMatched()) {
        await this.emitOpenBatch(today.tradingDay, today.dayStartMs, true);
      } else if (today.wallOffsetMs >= OPEN_FALLBACK_FLUSH_MS) {
        await this.emitOpenBatch(today.tradingDay, today.dayStartMs, false);
      }
    }
  }

  private isOpenEmitWindow(wallOffsetMs: number): boolean {
    return (
      wallOffsetMs >= OPEN_CAPTURE_START_MS &&
      wallOffsetMs <= OPEN_WINDOW_END_MS
    );
  }

  private ensureTradingDay(tradingDay: string): void {
    if (this.activeTradingDay === tradingDay) return;
    this.activeTradingDay = tradingDay;
    this.previewEmitted = false;
    this.openEmitted = false;
    this.lastSnapshotBySecurityId.clear();
    this.previewQuotesBySecurityId.clear();
    this.openQuotesBySecurityId.clear();
  }

  private isAllExpectedOpenMatched(): boolean {
    const expected = this.allowlist.list(DataSource.QMT);
    if (expected.length === 0) return false;
    return expected.every((entry) =>
      this.openQuotesBySecurityId.has(entry.securityId),
    );
  }

  private async emitPreviewBatch(
    tradingDay: string,
    dayStartMs: number,
    nowMs: number,
  ): Promise<void> {
    this.emittingPreview = true;
    try {
      const expected = this.allowlist.list(DataSource.QMT);
      const quotes: OpeningAuctionQuoteV1[] = [];
      for (const entry of expected) {
        const captured = this.previewQuotesBySecurityId.get(entry.securityId);
        if (captured) {
          quotes.push(captured);
          continue;
        }
        const lastSnap = this.lastSnapshotBySecurityId.get(entry.securityId);
        const assetClass = resolveAuctionAssetClass(
          entry.formatCode,
          lastSnap?.securityType ?? entry.securityType,
        );
        if (assetClass === 'INDEX') {
          quotes.push(
            buildFallbackIndexPreviewQuote(entry, lastSnap, dayStartMs, nowMs),
          );
        }
      }
      if (quotes.length === 0) {
        this.previewEmitted = true;
        return;
      }
      const batch: OpeningAuctionBatchV1 = {
        schemaVersion: 1,
        phase: 'PREVIEW_0922',
        tradingDay,
        batchId: `${tradingDay}:PREVIEW_0922`,
        emittedAtMs: nowMs,
        complete: quotes.length === expected.length,
        quotes,
      };
      // 不变量 #3：PREVIEW_0922 严禁写 Redis
      if (this.handoff?.publishOpeningAuction) {
        await this.handoff.publishOpeningAuction(batch);
      }
      this.logger.warn(`auction_snapshot ${JSON.stringify(batch)}`);
      this.previewEmitted = true;
    } catch (error) {
      this.logger.warn(
        `opening auction preview emit failed tradingDay=${tradingDay} error=${toErrorMessage(error)}`,
      );
    } finally {
      this.emittingPreview = false;
    }
  }

  private async emitOpenBatch(
    tradingDay: string,
    dayStartMs: number,
    complete: boolean,
  ): Promise<void> {
    this.emittingOpen = true;
    const nowMs = this.clock.now();
    try {
      const expected = this.allowlist.list(DataSource.QMT);
      if (expected.length === 0 && this.openQuotesBySecurityId.size === 0) {
        return;
      }
      const quotes: OpeningAuctionQuoteV1[] = [];
      for (const entry of expected) {
        const matched = this.openQuotesBySecurityId.get(entry.securityId);
        if (matched) {
          quotes.push(matched);
        } else {
          quotes.push(
            buildFallbackOpenQuote(
              entry,
              this.lastSnapshotBySecurityId.get(entry.securityId),
              dayStartMs,
              nowMs,
            ),
          );
        }
      }
      const batch: OpeningAuctionBatchV1 = {
        schemaVersion: 1,
        phase: 'OPEN_0925',
        tradingDay,
        batchId: `${tradingDay}:OPEN_0925`,
        emittedAtMs: nowMs,
        complete,
        quotes,
      };

      // 不变量 #3：先落 Redis 48h 存证，再投递 BullMQ
      if (this.redis?.isAvailable() && this.redis.client) {
        for (const quote of batch.quotes) {
          const key = buildOpeningAuctionRedisKey(
            tradingDay,
            'qmt',
            quote.securityId,
          );
          await this.redis.client.set(
            key,
            JSON.stringify(quote),
            'EX',
            OPENING_AUCTION_REDIS_TTL_SECONDS,
          );
        }
      }

      if (this.handoff?.publishOpeningAuction) {
        await this.handoff.publishOpeningAuction(batch);
      }
      this.logger.warn(`auction_snapshot ${JSON.stringify(batch)}`);
      this.openEmitted = true;
    } catch (error) {
      this.logger.warn(
        `opening auction open emit failed tradingDay=${tradingDay} complete=${complete} error=${toErrorMessage(error)}`,
      );
    } finally {
      this.emittingOpen = false;
    }
  }
}
