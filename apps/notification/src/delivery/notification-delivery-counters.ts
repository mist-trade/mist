import { Injectable } from '@nestjs/common';

export interface DeliveryCountersSnapshot {
  readonly delivered: Readonly<Record<string, number>>;
  readonly failed: Readonly<Record<string, number>>;
  readonly deadLettered: Readonly<Record<string, number>>;
  readonly attempts: Readonly<Record<string, number>>;
  readonly timeouts: Readonly<Record<string, number>>;
  readonly rateLimited: Readonly<Record<string, number>>;
  readonly circuitOpen: Readonly<Record<string, number>>;
  readonly successRate: Readonly<Record<string, number>>;
  readonly failureRate: Readonly<Record<string, number>>;
}

/**
 * Process-local delivery counters, read by OTel observable gauges. Low-cardinality
 * by channel (feishu/bark/qq/wechat). Counters are per-process (not durable); they
 * reset on restart — sufficient for live delivery-rate, timeout, rate-limit, and
 * circuit-breaker observation, not for accounting.
 */
@Injectable()
export class NotificationDeliveryCounters {
  private delivered: Record<string, number> = {};
  private failed: Record<string, number> = {};
  private deadLettered: Record<string, number> = {};
  private attempts: Record<string, number> = {};
  private timeouts: Record<string, number> = {};
  private rateLimited: Record<string, number> = {};
  private circuitOpen: Record<string, number> = {};

  recordAttempt(channel: string): void {
    this.attempts[channel] = (this.attempts[channel] ?? 0) + 1;
  }

  recordSent(channel: string): void {
    this.delivered[channel] = (this.delivered[channel] ?? 0) + 1;
  }

  recordFailure(channel: string): void {
    this.failed[channel] = (this.failed[channel] ?? 0) + 1;
  }

  recordDeadLetter(channel: string): void {
    this.deadLettered[channel] = (this.deadLettered[channel] ?? 0) + 1;
  }

  recordTimeout(channel: string): void {
    this.timeouts[channel] = (this.timeouts[channel] ?? 0) + 1;
  }

  recordRateLimited(channel: string): void {
    this.rateLimited[channel] = (this.rateLimited[channel] ?? 0) + 1;
  }

  recordCircuitOpen(channel: string): void {
    this.circuitOpen[channel] = (this.circuitOpen[channel] ?? 0) + 1;
  }

  snapshot(): DeliveryCountersSnapshot {
    const successRate: Record<string, number> = {};
    const failureRate: Record<string, number> = {};
    for (const [channel, totalAttempts] of Object.entries(this.attempts)) {
      if (totalAttempts <= 0) {
        continue;
      }
      successRate[channel] = (this.delivered[channel] ?? 0) / totalAttempts;
      failureRate[channel] = (this.failed[channel] ?? 0) / totalAttempts;
    }

    return {
      delivered: { ...this.delivered },
      failed: { ...this.failed },
      deadLettered: { ...this.deadLettered },
      attempts: { ...this.attempts },
      timeouts: { ...this.timeouts },
      rateLimited: { ...this.rateLimited },
      circuitOpen: { ...this.circuitOpen },
      successRate,
      failureRate,
    };
  }
}
