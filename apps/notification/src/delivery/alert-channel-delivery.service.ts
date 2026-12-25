import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  NotificationChannel,
  Security,
  StrategyAlertDelivery,
  StrategyAlertDeliveryStatus,
  StrategyAlertEvent,
  StrategyAlertStatus,
  StrategyDefinition,
  StrategySignal,
} from '@app/shared-data';
import { PERIOD_MINUTES } from '@app/constants';
import { toErrorMessage } from '@app/utils';
import {
  decodePortfolioAlertPayloadV1,
  isInternalNettingFillPayload,
  isOvernightAuctionSettlementFillPayload,
  PORTFOLIO_ALERT_CONTEXT_KEY,
  PORTFOLIO_ALERT_TICK_MARKET_CLOSE_1500,
  type AlertDeliveryChannel,
  type AlertDeliveryChannelJobV2,
  type PortfolioAlertPayloadV1,
} from '@app/contracts';

import {
  CHANNEL_ADAPTERS,
  type ChannelAdapter,
  type ChannelMessage,
  type ChannelSendResult,
} from '../channels/channel-adapter.port';
import {
  recordDeliveryDurationMs,
  type DeliveryDurationOutcome,
} from '../observability/delivery-metrics';
import {
  renderPortfolioBarkMessage,
  renderPortfolioFeishuMessage,
  type PortfolioAlertRenderItem,
} from '../trading/portfolio-alert-renderer';
import {
  buildPreSendDiagnostics,
  formatDiagnosticsFooter,
  formatDiagnosticsLogFields,
  type DeliveryLatencyDiagnostics,
  type DeliveryTimingContext,
} from './delivery-diagnostics';
import {
  NOTIFICATION_CLOCK,
  SYSTEM_NOTIFICATION_CLOCK,
  type NotificationClock,
} from './notification-clock';
import { NotificationDeliveryCounters } from './notification-delivery-counters';

const MAX_LAST_ERROR = 1024;
const SEND_STATUS_SENT = 'sent' as const;
const SEND_STATUS_TRANSIENT_FAILURE = 'transient_failure' as const;
const SEND_STATUS_PERMANENT_FAILURE = 'permanent_failure' as const;
const FALLBACK_ERROR_UNKNOWN = 'unknown';
const FALLBACK_ERROR_EXHAUSTED = 'exhausted retries';
const CHANNEL_QQ = 'qq';
const CHANNEL_WECHAT = 'wechat';
const CHANNEL_FEISHU = 'feishu';
const CHANNEL_BARK = 'bark';
const SEVERITY_P2_OPS = 'P2_OPS';
const ERROR_CODE_FEISHU_WEBHOOK_MISSING = 'FEISHU_WEBHOOK_MISSING';
const ERROR_CODE_HTTP_TIMEOUT = 'HTTP_TIMEOUT';
const ERROR_CODE_FEISHU_RATE_LIMITED = 'FEISHU_RATE_LIMITED';
const ERROR_CODE_BARK_CIRCUIT_OPEN = 'BARK_CIRCUIT_OPEN';
const PROVIDER_ID_SUPPRESSED_OVERNIGHT_BARK = 'suppressed:overnight_settlement';
const PROVIDER_ID_SUPPRESSED_FEISHU_OPS_UNCONFIGURED =
  'suppressed:feishu_ops_unconfigured';

/**
 * 组合告警载荷缺失或非法时的永久性契约错误码（fail-closed，严禁回退重算或伪造写成交）。
 */
export const INVALID_PORTFOLIO_ALERT_PAYLOAD =
  'INVALID_PORTFOLIO_ALERT_PAYLOAD';

interface AlertEvidenceItem {
  readonly alertEvent: StrategyAlertEvent;
  readonly signal: StrategySignal | null;
  readonly security: Security | null;
  readonly strategyDefinition: StrategyDefinition | null;
}

interface PreparedPortfolioDelivery {
  readonly channelMessage?: ChannelMessage;
  readonly suppressedProviderId?: string;
  readonly diagnostics: Omit<DeliveryLatencyDiagnostics, 'httpMs'>;
}

type PrepareDeliveryOutcome =
  | {
      readonly ok: true;
      readonly delivery: PreparedPortfolioDelivery;
    }
  | {
      readonly ok: false;
      readonly status: typeof SEND_STATUS_PERMANENT_FAILURE;
      readonly errorCode: typeof INVALID_PORTFOLIO_ALERT_PAYLOAD;
      readonly error: string;
    };

/**
 * Handles deliver.channel for one (group, channel) job (V2): loads the whole
 * group's evidence, strictly validates `PortfolioAlertPayloadV1` (fail-closed on
 * missing/malformed payloads), builds ONE channel-specific grouped message, calls
 * the channel adapter once, writes per-channel delivery status, and reconciles
 * each AlertEvent aggregate status.
 *
 * 通知层为纯哑消息投递层：只负责解码、渲染与投递状态收敛，零 `virtual_fill_events`
 * 写库副作用。成交账本已在 `apps/signal` 的持久化阶段由
 * `LiveStrategyPersistenceService` 与 Signal/AlertEvent 同事务原子写入。
 */
@Injectable()
export class AlertChannelDeliveryService {
  private readonly logger = new Logger(AlertChannelDeliveryService.name);
  /**
   * 按 `(channel, securityId)` 隔离串行锁（N-09）：
   * 同渠道防并发重复推送，跨渠道彻底零阻塞（例如 Bark 3s Tailscale 超时绝不阻塞飞书交易群送达）。
   */
  private readonly channelSecurityMutexTails = new Map<string, Promise<void>>();

  constructor(
    @InjectRepository(StrategyAlertEvent)
    private readonly alertEvents: Repository<StrategyAlertEvent>,
    @InjectRepository(StrategySignal)
    private readonly signals: Repository<StrategySignal>,
    @InjectRepository(Security)
    private readonly securities: Repository<Security>,
    @InjectRepository(StrategyAlertDelivery)
    private readonly deliveries: Repository<StrategyAlertDelivery>,
    @InjectRepository(StrategyDefinition)
    private readonly strategyDefinitions: Repository<StrategyDefinition>,
    @Inject(CHANNEL_ADAPTERS)
    private readonly adapters: readonly ChannelAdapter[],
    private readonly counters: NotificationDeliveryCounters,
    @Optional()
    @Inject(NOTIFICATION_CLOCK)
    private readonly clock: NotificationClock = SYSTEM_NOTIFICATION_CLOCK,
  ) {}

  async run(
    job: AlertDeliveryChannelJobV2,
    attemptsMade: number,
    maxAttempts: number,
    timing?: DeliveryTimingContext,
  ): Promise<void> {
    const channel = toNotificationChannel(job.channel);
    const group = job.group;
    const rows = await this.deliveries.find({
      where: {
        strategyAlertEventId: In(job.alertEventIds),
        channel,
      },
    });
    if (rows.length === 0) return;
    const work = rows.filter(
      (row) =>
        row.status !== StrategyAlertDeliveryStatus.SENT &&
        row.status !== StrategyAlertDeliveryStatus.DEAD_LETTERED,
    );
    if (work.length === 0) {
      for (const row of rows) {
        await this.reconcile(row.strategyAlertEventId);
      }
      return; // idempotent skip: every row terminal (0 external HTTP calls)
    }

    const adapter = this.adapters.find((a) => a.channel === channel);
    if (!adapter) {
      this.counters.recordDeadLetter(channel);
      for (const row of work) {
        await this.updateDeliveryStatus(
          row.id,
          StrategyAlertDeliveryStatus.DEAD_LETTERED,
          row.attemptCount,
          `no adapter configured for channel ${channel}`,
        );
        await this.reconcile(row.strategyAlertEventId);
      }
      return;
    }

    const initialAlertEventIds = work.map((row) => row.strategyAlertEventId);
    const alertEvents = await this.alertEvents.find({
      where: { id: In(initialAlertEventIds) },
    });
    if (alertEvents.length === 0) return;
    const signals = await this.signals.find({
      where: { id: In(alertEvents.map((event) => event.strategySignalId)) },
    });
    const signalsById = new Map(signals.map((signal) => [signal.id, signal]));
    const securityIds = [
      ...new Set(signals.map((signal) => signal.securityId)),
    ];
    const definitionIds = [
      ...new Set(signals.map((signal) => signal.strategyDefinitionId)),
    ];
    const lockSecurityIds = [
      ...new Set([group.securityId, ...securityIds]),
    ].sort((a, b) => a - b);

    await this.withChannelSecurityLocks(channel, lockSecurityIds, async () => {
      // 发送前锁内强状态门禁：防止并发 deliver.channel 在锁外同时读到 PENDING 造成双重外部推送
      const freshRows = await this.deliveries.find({
        where: {
          strategyAlertEventId: In(initialAlertEventIds),
          channel,
        },
      });
      const activeWork = freshRows.filter(
        (row) =>
          row.status !== StrategyAlertDeliveryStatus.SENT &&
          row.status !== StrategyAlertDeliveryStatus.DEAD_LETTERED,
      );
      if (activeWork.length === 0) {
        for (const row of freshRows) {
          await this.reconcile(row.strategyAlertEventId);
        }
        return;
      }

      const activeEventIdSet = new Set(
        activeWork.map((row) => row.strategyAlertEventId),
      );
      const alertEventIds = activeWork.map((row) => row.strategyAlertEventId);
      const activeAlertEvents = alertEvents.filter((event) =>
        activeEventIdSet.has(event.id),
      );
      if (activeAlertEvents.length === 0) return;

      const securities = await this.securities.find({
        where: { id: In(securityIds) },
      });
      const securitiesById = new Map(securities.map((s) => [s.id, s]));
      const definitions = await this.strategyDefinitions.find({
        where: { id: In(definitionIds) },
      });
      const definitionsById = new Map(definitions.map((d) => [d.id, d]));

      const items: AlertEvidenceItem[] = [];
      for (const event of activeAlertEvents) {
        const signal = signalsById.get(event.strategySignalId) ?? null;
        items.push({
          alertEvent: event,
          signal,
          security: signal
            ? (securitiesById.get(signal.securityId) ?? null)
            : null,
          strategyDefinition: signal
            ? (definitionsById.get(signal.strategyDefinitionId) ?? null)
            : null,
        });
      }

      const preparedOutcome = this.preparePortfolioDelivery(
        group,
        channel,
        items,
        timing,
        attemptsMade > 0,
      );
      if (!preparedOutcome.ok) {
        // Fail-closed：缺失或非法 PortfolioAlertPayloadV1 判为永久性契约错误，
        // 严禁调用飞书/Bark HTTP，直接落库 dead_lettered；通知层全程零账本写库。
        this.counters.recordAttempt(channel);
        this.counters.recordFailure(channel);
        this.counters.recordDeadLetter(channel);
        for (const row of activeWork) {
          await this.updateDeliveryStatus(
            row.id,
            StrategyAlertDeliveryStatus.DEAD_LETTERED,
            row.attemptCount + 1,
            preparedOutcome.error,
          );
          await this.reconcile(row.strategyAlertEventId);
        }
        this.logger.warn(
          `delivery dead-lettered channel=${channel} status=${preparedOutcome.status} errorCode=${preparedOutcome.errorCode} events=[${alertEventIds.join(',')}]: ${preparedOutcome.error}`,
        );
        return;
      }

      const prepared = preparedOutcome.delivery;
      if (prepared.suppressedProviderId !== undefined) {
        const sentAt = this.clock.now();
        for (const row of activeWork) {
          await this.deliveries.update(row.id, {
            status: StrategyAlertDeliveryStatus.SENT,
            attemptCount: row.attemptCount + 1,
            providerMessageId: prepared.suppressedProviderId,
            sentAt,
            lastError: null,
          });
        }
        this.counters.recordAttempt(channel);
        this.counters.recordSent(channel);
        for (const row of activeWork) {
          await this.reconcile(row.strategyAlertEventId);
        }
        this.logger.log(
          `suppressed group channel=${channel} reason=${prepared.suppressedProviderId} events=[${alertEventIds.join(',')}]`,
        );
        return;
      }

      const channelMessage = prepared.channelMessage!;
      const sendStartedAtMs = this.clock.now().getTime();
      let result: ChannelSendResult;
      try {
        result = await adapter.send(channelMessage);
      } catch (error) {
        result = {
          status: SEND_STATUS_TRANSIENT_FAILURE,
          error: toErrorMessage(error),
        };
      }
      if (
        channel === NotificationChannel.FEISHU &&
        channelMessage.severity === SEVERITY_P2_OPS &&
        result.status === SEND_STATUS_PERMANENT_FAILURE &&
        result.errorCode === ERROR_CODE_FEISHU_WEBHOOK_MISSING
      ) {
        const sentAt = this.clock.now();
        for (const row of activeWork) {
          await this.deliveries.update(row.id, {
            status: StrategyAlertDeliveryStatus.SENT,
            attemptCount: row.attemptCount + 1,
            providerMessageId: PROVIDER_ID_SUPPRESSED_FEISHU_OPS_UNCONFIGURED,
            sentAt,
            lastError: null,
          });
        }
        this.counters.recordAttempt(channel);
        this.counters.recordSent(channel);
        for (const row of activeWork) {
          await this.reconcile(row.strategyAlertEventId);
        }
        return;
      }
      const httpMs = Math.max(0, this.clock.now().getTime() - sendStartedAtMs);
      const diagLogFields = formatDiagnosticsLogFields({
        ...prepared.diagnostics,
        httpMs,
      });
      this.counters.recordAttempt(channel);
      const durationOutcome = classifyDeliveryDurationOutcome(result);
      recordDeliveryDurationMs(channel, httpMs, durationOutcome);
      if (result.errorCode === ERROR_CODE_HTTP_TIMEOUT) {
        this.counters.recordTimeout(channel);
      } else if (result.errorCode === ERROR_CODE_FEISHU_RATE_LIMITED) {
        this.counters.recordRateLimited(channel);
      } else if (result.errorCode === ERROR_CODE_BARK_CIRCUIT_OPEN) {
        this.counters.recordCircuitOpen(channel);
      }

      if (result.status === SEND_STATUS_SENT) {
        // 原子落库 SENT（防写 sent 后崩溃重跑导致二次外部推送），再收敛父事件状态。
        // 虚拟成交账本不在此处写入：apps/signal 持久化阶段已同事务落盘。
        const sentAt = this.clock.now();
        for (const row of activeWork) {
          await this.deliveries.update(row.id, {
            status: StrategyAlertDeliveryStatus.SENT,
            attemptCount: row.attemptCount + 1,
            providerMessageId: result.providerMessageId ?? null,
            sentAt,
            lastError: null,
          });
        }
        this.counters.recordSent(channel);

        for (const row of activeWork) {
          await this.reconcile(row.strategyAlertEventId);
        }
        this.logger.log(
          `delivered group channel=${channel} status=${result.status} events=[${alertEventIds.join(',')}] attempt=${attemptsMade + 1} ${diagLogFields}`,
        );
        return;
      }

      const isLastAttempt = attemptsMade + 1 >= maxAttempts;
      const terminal =
        result.status === SEND_STATUS_PERMANENT_FAILURE || isLastAttempt;
      const newStatus = terminal
        ? StrategyAlertDeliveryStatus.DEAD_LETTERED
        : StrategyAlertDeliveryStatus.FAILED;
      this.counters.recordFailure(channel);
      for (const row of activeWork) {
        await this.updateDeliveryStatus(
          row.id,
          newStatus,
          row.attemptCount + 1,
          result.error,
        );
        await this.reconcile(row.strategyAlertEventId);
      }

      if (result.status === SEND_STATUS_TRANSIENT_FAILURE && !terminal) {
        this.logger.warn(
          `transient delivery failure channel=${channel} status=${result.status} events=[${alertEventIds.join(',')}] attempt=${attemptsMade + 1} ${diagLogFields}: ${result.error ?? FALLBACK_ERROR_UNKNOWN}`,
        );
        throw new Error(
          `transient delivery failure channel=${channel} status=${result.status} events=[${alertEventIds.join(',')}] ${diagLogFields}: ${result.error ?? FALLBACK_ERROR_UNKNOWN}`,
        );
      }
      this.counters.recordDeadLetter(channel);
      this.logger.warn(
        `delivery dead-lettered channel=${channel} status=${result.status} events=[${alertEventIds.join(',')}] ${diagLogFields}: ${result.error ?? FALLBACK_ERROR_EXHAUSTED}`,
      );
    });
  }

  private async withChannelSecurityLocks<T>(
    channel: NotificationChannel,
    sortedSecurityIds: readonly number[],
    operation: () => Promise<T>,
  ): Promise<T> {
    const acquireNext = (index: number): Promise<T> => {
      if (index >= sortedSecurityIds.length) {
        return operation();
      }
      const lockKey = `${channel}:${sortedSecurityIds[index]}`;
      const prior =
        this.channelSecurityMutexTails.get(lockKey) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = prior.then(() => current);
      this.channelSecurityMutexTails.set(lockKey, tail);
      return prior.then(async () => {
        try {
          return await acquireNext(index + 1);
        } finally {
          release();
          if (this.channelSecurityMutexTails.get(lockKey) === tail) {
            this.channelSecurityMutexTails.delete(lockKey);
          }
        }
      });
    };
    return acquireNext(0);
  }

  /**
   * 组合权威载荷唯一解码与渲染入口（fail-closed）：
   * - 逐条经 `decodePortfolioAlertPayloadV1` 强校验；任一条缺失或非法即判永久契约错误；
   * - 直接渲染飞书/Bark 专属结构化消息，不做任何账本写入计划。
   */
  private preparePortfolioDelivery(
    group: {
      readonly securityId: number;
      readonly effectiveTime: string;
      readonly tradingDay?: string;
    },
    channel: NotificationChannel,
    items: readonly AlertEvidenceItem[],
    timing?: DeliveryTimingContext,
    isRetry = false,
  ): PrepareDeliveryOutcome {
    const portfolioDecoded: Array<{
      readonly item: AlertEvidenceItem;
      readonly payload: PortfolioAlertPayloadV1;
    }> = [];
    const invalidAlertEventIds: number[] = [];

    for (const item of items) {
      const snapshot = item.signal?.contextSnapshot;
      const rawPortfolio =
        snapshot && typeof snapshot === 'object'
          ? (snapshot as Record<string, unknown>)[PORTFOLIO_ALERT_CONTEXT_KEY]
          : undefined;
      const payload = decodePortfolioAlertPayloadV1(rawPortfolio);
      if (payload === null) {
        invalidAlertEventIds.push(item.alertEvent.id);
      } else {
        portfolioDecoded.push({ item, payload });
      }
    }

    if (invalidAlertEventIds.length > 0 || portfolioDecoded.length === 0) {
      return {
        ok: false,
        status: SEND_STATUS_PERMANENT_FAILURE,
        errorCode: INVALID_PORTFOLIO_ALERT_PAYLOAD,
        error: `${INVALID_PORTFOLIO_ALERT_PAYLOAD}: missing or invalid portfolioAlert payload for alertEvents=[${invalidAlertEventIds.join(',')}]`,
      };
    }

    const effectiveTime = new Date(group.effectiveTime);
    const isDailyClose = portfolioDecoded.every(
      (entry) =>
        entry.payload.period === PERIOD_MINUTES['1d'] &&
        entry.payload.tickKind === PORTFOLIO_ALERT_TICK_MARKET_CLOSE_1500,
    );
    const isOvernightFillBatch = portfolioDecoded.every((entry) =>
      isOvernightAuctionSettlementFillPayload(entry.payload),
    );
    const hasRetryOrDeferred =
      isRetry ||
      portfolioDecoded.some((entry) => entry.payload.fill?.deferred === true);
    const signalAt = resolveLatestSignalAt(items, effectiveTime);
    const diagnostics = buildPreSendDiagnostics({
      effectiveTime,
      isDailyClose,
      signalAt,
      timing,
      nowMs: this.clock.now().getTime(),
      includeSegments: true,
    });

    const renderItems: PortfolioAlertRenderItem[] = portfolioDecoded.map(
      ({ item, payload }) => ({
        payload,
        securityName: item.security?.name,
        strategyName: item.strategyDefinition?.name,
      }),
    );

    let channelMessage: ChannelMessage;
    if (channel === NotificationChannel.BARK) {
      const barkEligibleItems = portfolioDecoded
        .filter(
          ({ payload }) =>
            !isOvernightAuctionSettlementFillPayload(payload) &&
            !isInternalNettingFillPayload(payload),
        )
        .map(({ item, payload }) => ({
          payload,
          securityName: item.security?.name,
          strategyName: item.strategyDefinition?.name,
        }));
      if (barkEligibleItems.length === 0) {
        return {
          ok: true,
          delivery: {
            suppressedProviderId: PROVIDER_ID_SUPPRESSED_OVERNIGHT_BARK,
            diagnostics,
          },
        };
      }
      const rendered = renderPortfolioBarkMessage(barkEligibleItems);
      channelMessage = {
        title: rendered.title,
        text: rendered.text,
        group: rendered.group,
        level: rendered.level,
        severity: rendered.severity,
      };
    } else {
      const rendered = renderPortfolioFeishuMessage(renderItems);
      const omitNormalDiagnosticsFooter =
        isOvernightFillBatch && !hasRetryOrDeferred;
      channelMessage = {
        title: rendered.title,
        text: omitNormalDiagnosticsFooter
          ? rendered.text
          : `${rendered.text}\n${formatDiagnosticsFooter(diagnostics)}`,
        group: rendered.group,
        severity: rendered.severity,
      };
    }

    return {
      ok: true,
      delivery: {
        channelMessage,
        diagnostics,
      },
    };
  }

  private async updateDeliveryStatus(
    id: number,
    status: StrategyAlertDeliveryStatus,
    attemptCount: number,
    error?: string,
  ): Promise<void> {
    await this.deliveries.update(id, {
      status,
      attemptCount,
      lastError: truncate(error),
    });
  }

  private async reconcile(alertEventId: number): Promise<void> {
    const all = await this.deliveries.find({
      where: { strategyAlertEventId: alertEventId },
    });
    if (all.length === 0) return;
    const anyDeadLetter = all.some(
      (d) => d.status === StrategyAlertDeliveryStatus.DEAD_LETTERED,
    );
    const expectedChannels =
      this.adapters.length > 0 ? this.adapters.length : 1;
    const allSent =
      all.length >= expectedChannels &&
      all.every((d) => d.status === StrategyAlertDeliveryStatus.SENT);
    let next: StrategyAlertStatus | null = null;
    if (anyDeadLetter) next = StrategyAlertStatus.FAILED;
    else if (allSent) next = StrategyAlertStatus.DELIVERED;
    if (next) await this.alertEvents.update(alertEventId, { status: next });
  }
}

function resolveLatestSignalAt(
  items: readonly {
    readonly alertEvent: StrategyAlertEvent;
    readonly signal: StrategySignal | null;
  }[],
  fallback: Date,
): Date {
  const toValidDate = (value: unknown): Date | null =>
    value instanceof Date && Number.isFinite(value.getTime()) ? value : null;

  let latestEventAt: Date | null = null;
  let latestSignalAt: Date | null = null;
  for (const item of items) {
    const eventAt = toValidDate(item.alertEvent?.createdAt);
    if (
      eventAt &&
      (!latestEventAt || eventAt.getTime() > latestEventAt.getTime())
    ) {
      latestEventAt = eventAt;
    }
    const signalAt = toValidDate(item.signal?.createdAt);
    if (
      signalAt &&
      (!latestSignalAt || signalAt.getTime() > latestSignalAt.getTime())
    ) {
      latestSignalAt = signalAt;
    }
  }
  return latestEventAt ?? latestSignalAt ?? fallback;
}

function truncate(error?: string): string | null {
  if (!error) return null;
  return error.length > MAX_LAST_ERROR ? error.slice(0, MAX_LAST_ERROR) : error;
}

function classifyDeliveryDurationOutcome(
  result: ChannelSendResult,
): DeliveryDurationOutcome {
  if (result.status === SEND_STATUS_SENT) {
    return 'sent';
  }
  if (result.errorCode === ERROR_CODE_HTTP_TIMEOUT) {
    return 'timeout';
  }
  if (result.errorCode === ERROR_CODE_FEISHU_RATE_LIMITED) {
    return 'rate_limited';
  }
  if (result.errorCode === ERROR_CODE_BARK_CIRCUIT_OPEN) {
    return 'circuit_open';
  }
  return 'failed';
}

function toNotificationChannel(
  channel: AlertDeliveryChannel,
): NotificationChannel {
  switch (channel) {
    case CHANNEL_QQ:
      return NotificationChannel.QQ;
    case CHANNEL_WECHAT:
      return NotificationChannel.WECHAT;
    case CHANNEL_FEISHU:
      return NotificationChannel.FEISHU;
    case CHANNEL_BARK:
      return NotificationChannel.BARK;
  }
}
