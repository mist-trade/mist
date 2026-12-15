import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  StrategyAlertDelivery,
  StrategyAlertDeliveryStatus,
  StrategyAlertEvent,
  StrategyAlertStatus,
  StrategySignal,
} from '@app/shared-data';
import { groupKeyOf } from '@app/strategy';
import { formatShanghaiDateString } from '@app/timezone';
import { toErrorMessage } from '@app/utils';
import {
  buildOvernightAuctionGroupKey,
  decodePortfolioAlertPayloadV1,
  isOvernightAuctionIntentPayload,
  pickRepresentativePortfolioSecurityId,
  PORTFOLIO_ALERT_CONTEXT_KEY,
  type AlertDeliveryGroupDescriptor,
  type PortfolioAlertEventCategory,
} from '@app/contracts';
import {
  CHANNEL_ADAPTERS,
  type ChannelAdapter,
  type NotificationSeverity,
} from '../channels/channel-adapter.port';
import { AlertDeliveryQueueService } from './alert-delivery-queue.service';
import {
  NOTIFICATION_CLOCK,
  SYSTEM_NOTIFICATION_CLOCK,
  type NotificationClock,
} from './notification-clock';

/** Sweep cadence: one pass per minute. */
export const PENDING_SWEEP_INTERVAL_MS = 60_000;
/**
 * An event is only considered stranded once it has been PENDING for this long —
 * normal in-flight delivery creates per-channel rows within seconds, so 5
 * minutes never touches a healthy event while still recovering a Redis outage
 * or process crash promptly after recovery.
 */
export const PENDING_SWEEP_STALENESS_MS = 5 * 60_000;
/** Per-pass cap: stranded events are rare; bound the sweep's work per pass. */
export const PENDING_SWEEP_MAX_PER_PASS = 100;

const ALERT_EVENT_ALIAS = 'e';
const ALERT_DELIVERY_ALIAS = 'd';
const DELIVERY_JOIN_CONDITION = 'd.strategyAlertEventId = e.id';
const FILTER_PENDING_STATUS = 'e.status = :status';
const FILTER_STALE_CREATED_AT = 'e.createdAt <= :cutoff';
const FILTER_MISSING_DELIVERY = 'd.id IS NULL';
const ORDER_BY_EVENT_ID = 'e.id';
const SWEEP_ALERT_SEVERITY: NotificationSeverity = 'P0_URGENT';

/**
 * Outbox-style recovery relay (remediate-alert-delivery-integrity M2 + S3-C hardening):
 * 1. Pass 1 finds stranded PENDING events older than the staleness threshold with ZERO
 *    per-channel delivery rows (via SQL LEFT JOIN so they are never starved behind >100
 *    in-flight rows);
 * 2. Pass 2 (when the delivery repository is injected) scans stale PENDING events that
 *    already have partial or stalled delivery rows (missing channel rows, rows stuck in
 *    PENDING/FAILED after crash, or all-SENT rows whose parent reconcile was interrupted):
 *    - Already-SENT channels are NEVER re-dispatched (AlertFanoutService skips terminal rows);
 *    - Events whose channels are all SENT directly converge to DELIVERED with 0 HTTP calls;
 *    - Events with any DEAD_LETTERED channel directly converge to FAILED;
 *    - Events with missing or non-terminal (PENDING/FAILED) channels re-enter sweep fanout.
 */
@Injectable()
export class PendingAlertDeliverySweepService {
  private readonly logger = new Logger(PendingAlertDeliverySweepService.name);
  private running = false;
  private recoveredTotal = 0;

  constructor(
    @InjectRepository(StrategyAlertEvent)
    private readonly alertEvents: Repository<StrategyAlertEvent>,
    @InjectRepository(StrategySignal)
    private readonly signals: Repository<StrategySignal>,
    private readonly queue: AlertDeliveryQueueService,
    @Optional()
    @Inject(NOTIFICATION_CLOCK)
    private readonly clock: NotificationClock = SYSTEM_NOTIFICATION_CLOCK,
    @Optional()
    @InjectRepository(StrategyAlertDelivery)
    private readonly deliveries?: Repository<StrategyAlertDelivery>,
    @Optional()
    @Inject(CHANNEL_ADAPTERS)
    private readonly adapters?: readonly ChannelAdapter[],
  ) {}

  @Interval(PENDING_SWEEP_INTERVAL_MS)
  async sweep(): Promise<void> {
    if (this.running) return; // @Interval does not await async runs
    this.running = true;
    try {
      const stranded = await this.findStranded();
      const { toReenqueue, convergedCount } =
        await this.collectPartialOrStalledRecovery(stranded);
      const enqueuedCount = await this.enqueueGrouped([
        ...stranded,
        ...toReenqueue,
      ]);
      const recovered = enqueuedCount + convergedCount;
      this.recoveredTotal += recovered;
      if (recovered > 0) {
        this.logger.log(
          `sweep pass recovered ${recovered} event(s) (enqueued=${enqueuedCount}, converged=${convergedCount})`,
        );
      }
    } catch (error) {
      this.logger.error(`sweep pass failed: ${toErrorMessage(error)}`);
    } finally {
      this.running = false;
    }
  }

  /** Process-local recovered count for the sweep metric. */
  getRecoveredTotal(): number {
    return this.recoveredTotal;
  }

  private async collectPartialOrStalledRecovery(
    alreadyStranded: readonly StrategyAlertEvent[],
  ): Promise<{
    readonly toReenqueue: StrategyAlertEvent[];
    readonly convergedCount: number;
  }> {
    if (!this.deliveries) {
      return { toReenqueue: [], convergedCount: 0 };
    }

    const stalePending = await this.findStalePendingEvents();
    const strandedIds = new Set(alreadyStranded.map((event) => event.id));
    const candidates = stalePending.filter(
      (event) => !strandedIds.has(event.id),
    );
    if (candidates.length === 0) {
      return { toReenqueue: [], convergedCount: 0 };
    }

    const deliveryRows = await this.deliveries.find({
      where: {
        strategyAlertEventId: In(candidates.map((event) => event.id)),
      },
    });
    const rowsByEventId = new Map<number, StrategyAlertDelivery[]>();
    for (const row of deliveryRows) {
      let list = rowsByEventId.get(row.strategyAlertEventId);
      if (!list) {
        list = [];
        rowsByEventId.set(row.strategyAlertEventId, list);
      }
      list.push(row);
    }

    const expectedChannels = (this.adapters ?? [])
      .filter(
        (adapter) =>
          !adapter.supportsSeverity ||
          adapter.supportsSeverity(SWEEP_ALERT_SEVERITY),
      )
      .map((adapter) => adapter.channel);

    const toReenqueue: StrategyAlertEvent[] = [];
    let convergedCount = 0;

    for (const event of candidates) {
      const rows = rowsByEventId.get(event.id) ?? [];
      if (rows.length === 0) {
        toReenqueue.push(event);
        continue;
      }

      const anyDeadLetter = rows.some(
        (row) => row.status === StrategyAlertDeliveryStatus.DEAD_LETTERED,
      );
      if (anyDeadLetter) {
        await this.alertEvents.update(event.id, {
          status: StrategyAlertStatus.FAILED,
        });
        convergedCount += 1;
        continue;
      }

      const presentChannels = new Set(rows.map((row) => row.channel));
      const hasMissingChannel = expectedChannels.some(
        (channel) => !presentChannels.has(channel),
      );
      const hasNonTerminalRow = rows.some(
        (row) =>
          row.status !== StrategyAlertDeliveryStatus.SENT &&
          row.status !== StrategyAlertDeliveryStatus.DEAD_LETTERED,
      );

      if (hasMissingChannel || hasNonTerminalRow) {
        toReenqueue.push(event);
        continue;
      }

      // 全部预期渠道均已 SENT 但父事件仍停留在 PENDING（如写 sent 后、reconcile 前崩溃）：
      // 直接收敛父事件为 DELIVERED，0 次重新入队，0 次外部 HTTP 发送。
      await this.alertEvents.update(event.id, {
        status: StrategyAlertStatus.DELIVERED,
      });
      convergedCount += 1;
    }

    return { toReenqueue, convergedCount };
  }

  private async enqueueGrouped(
    candidates: StrategyAlertEvent[],
  ): Promise<number> {
    if (candidates.length === 0) return 0;
    const signals = await this.signals.find({
      where: { id: In(candidates.map((event) => event.strategySignalId)) },
    });
    const signalsById = new Map(signals.map((signal) => [signal.id, signal]));

    const groups = new Map<
      string,
      {
        descriptor: AlertDeliveryGroupDescriptor;
        ids: number[];
        overnightMembers?: Array<{
          readonly securityId: number;
          readonly eventCategory?: PortfolioAlertEventCategory;
        }>;
      }
    >();
    let recovered = 0;
    for (const event of candidates) {
      const signal = signalsById.get(event.strategySignalId);
      if (!signal) {
        this.logger.warn(
          `sweep: event ${event.id} has no signal row — cannot derive the V2 group descriptor; skipping`,
        );
        continue;
      }
      const { key: regularKey, effectiveTime } = groupKeyOf(signal);
      const decoded = decodePortfolioAlertPayloadV1(
        signal.contextSnapshot?.[PORTFOLIO_ALERT_CONTEXT_KEY],
      );
      const isOvernightIntent =
        decoded !== null && isOvernightAuctionIntentPayload(decoded);
      const key = isOvernightIntent
        ? buildOvernightAuctionGroupKey(
            signal.strategyDefinitionId,
            effectiveTime.getTime(),
          )
        : regularKey;
      let group = groups.get(key);
      if (!group) {
        group = {
          descriptor: {
            securityId: signal.securityId,
            effectiveTime: effectiveTime.toISOString(),
            tradingDay: formatShanghaiDateString(effectiveTime),
          },
          ids: [],
          ...(isOvernightIntent ? { overnightMembers: [] } : {}),
        };
        groups.set(key, group);
      }
      group.ids.push(event.id);
      if (isOvernightIntent && group.overnightMembers !== undefined) {
        group.overnightMembers.push({
          securityId: signal.securityId,
          eventCategory: decoded.eventCategory,
        });
      }
      recovered += 1;
    }

    const sweepSlot = Math.floor(
      this.clock.now().getTime() / PENDING_SWEEP_INTERVAL_MS,
    );
    for (const { descriptor, ids, overnightMembers } of groups.values()) {
      const resolvedDescriptor =
        overnightMembers && overnightMembers.length > 0
          ? {
              ...descriptor,
              securityId:
                pickRepresentativePortfolioSecurityId(overnightMembers),
            }
          : descriptor;
      await this.queue.enqueueSweepFanout(resolvedDescriptor, ids, sweepSlot);
      this.logger.log(
        `sweep re-enqueued group fanout securityId=${resolvedDescriptor.securityId} ` +
          `effectiveTime=${resolvedDescriptor.effectiveTime} events=[${ids.join(',')}]`,
      );
    }
    return recovered;
  }

  private async findStranded(): Promise<StrategyAlertEvent[]> {
    const cutoff = new Date(
      this.clock.now().getTime() - PENDING_SWEEP_STALENESS_MS,
    );
    return await this.alertEvents
      .createQueryBuilder(ALERT_EVENT_ALIAS)
      .leftJoin(
        StrategyAlertDelivery,
        ALERT_DELIVERY_ALIAS,
        DELIVERY_JOIN_CONDITION,
      )
      .where(FILTER_PENDING_STATUS, { status: StrategyAlertStatus.PENDING })
      .andWhere(FILTER_STALE_CREATED_AT, { cutoff })
      .andWhere(FILTER_MISSING_DELIVERY)
      .orderBy(ORDER_BY_EVENT_ID, 'ASC')
      .limit(PENDING_SWEEP_MAX_PER_PASS)
      .getMany();
  }

  private async findStalePendingEvents(): Promise<StrategyAlertEvent[]> {
    const cutoff = new Date(
      this.clock.now().getTime() - PENDING_SWEEP_STALENESS_MS,
    );
    return await this.alertEvents
      .createQueryBuilder(ALERT_EVENT_ALIAS)
      .where(FILTER_PENDING_STATUS, { status: StrategyAlertStatus.PENDING })
      .andWhere(FILTER_STALE_CREATED_AT, { cutoff })
      .orderBy(ORDER_BY_EVENT_ID, 'ASC')
      .limit(PENDING_SWEEP_MAX_PER_PASS)
      .getMany();
  }
}
