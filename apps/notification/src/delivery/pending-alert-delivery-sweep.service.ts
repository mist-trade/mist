import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Interval } from '@nestjs/schedule';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  StrategyAlertDelivery,
  StrategyAlertEvent,
  StrategyAlertStatus,
  StrategySignal,
} from '@app/shared-data';
import { groupKeyOf } from '@app/strategy';
import { formatShanghaiDateString } from '@app/timezone';
import { toErrorMessage } from '@app/utils';
import type { AlertDeliveryGroupDescriptor } from '@app/contracts';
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
 * promptly after it ends.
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

/**
 * Outbox-style recovery relay (remediate-alert-delivery-integrity M2): the
 * strategy producer commits the AlertEvents and then best-effort enqueues the
 * group fanout job — if the enqueue fails (Redis unavailable), the events stay
 * PENDING forever with no delivery rows. This sweep finds exactly those
 * stranded events (PENDING + older than the staleness threshold + NO
 * per-channel delivery rows at all), re-derives the (securityId, effectiveTime)
 * groups in memory from their signals (V2: grouping is never persisted), and
 * re-enqueues one group fanout per group. The group-scoped deterministic fanout
 * job id collapses duplicate sweeps onto one job.
 *
 * Deliberately a process timer (@nestjs/schedule), NOT a BullMQ repeatable
 * job: the sweep must keep running while Redis is down (it reads MySQL, a
 * different failure domain) so the event is picked up on the first pass after
 * Redis recovers.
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
  ) {}

  @Interval(PENDING_SWEEP_INTERVAL_MS)
  async sweep(): Promise<void> {
    if (this.running) return; // @Interval does not await async runs
    this.running = true;
    try {
      const candidates = await this.findStranded();
      const recovered = await this.enqueueGrouped(candidates);
      this.recoveredTotal += recovered;
      if (recovered > 0) {
        this.logger.log(`sweep pass recovered ${recovered} stranded event(s)`);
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
      { descriptor: AlertDeliveryGroupDescriptor; ids: number[] }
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
      const { key, effectiveTime } = groupKeyOf(signal);
      let group = groups.get(key);
      if (!group) {
        group = {
          descriptor: {
            securityId: signal.securityId,
            effectiveTime: effectiveTime.toISOString(),
            tradingDay: formatShanghaiDateString(effectiveTime),
          },
          ids: [],
        };
        groups.set(key, group);
      }
      group.ids.push(event.id);
      recovered += 1;
    }

    for (const { descriptor, ids } of groups.values()) {
      await this.queue.enqueueSweepFanout(descriptor, ids);
      this.logger.log(
        `sweep re-enqueued group fanout securityId=${descriptor.securityId} ` +
          `effectiveTime=${descriptor.effectiveTime} events=[${ids.join(',')}]`,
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
}
