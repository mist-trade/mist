import { Injectable } from '@nestjs/common';
import { isMockMode } from '@app/config';

/**
 * Injectable wall-clock service abstraction.
 *
 * B1 design mandates a single replaceable `Clock` so that candle bucketing,
 * finalizer cutoff, relative TTL and due-scanner all derive time from one
 * source. Tests inject a fake; production uses {@link Date.now}.
 *
 * Provider `eventTime` and datasource `capturedAt` are NOT read through this
 * clock — those are transport/business timestamps. This clock only produces
 * backend-internal moments (`acceptedAt`, `closedAt`, due scores, TTL
 * durations).
 *
 * Mock mode MAY shift the clock (`MIST_MOCK_CLOCK_OFFSET_MS`) and/or accelerate
 * elapsed wall-clock time (`MIST_MOCK_CLOCK_SPEED` in `[1, 5]`, optionally
 * anchored at `MIST_MOCK_CLOCK_ANCHOR_REAL_MS`) so wall-clock-driven stages
 * (due admission, finalization, vwap consistency checks) advance naturally
 * outside trading hours; unset/default or non-mock keeps real wall-clock time.
 */
@Injectable()
export class Clock {
  private readonly mockOffsetMs: number;
  private readonly speedValue: number;
  private readonly anchorRealMs: number;

  constructor() {
    const rawMockMode = process.env.MIST_MOCK_MODE?.trim().toLowerCase() ?? '';
    const mockModeTruthy =
      isMockMode() ||
      rawMockMode === 'true' ||
      rawMockMode === '1' ||
      rawMockMode === 'yes';

    const rawOffset = process.env.MIST_MOCK_CLOCK_OFFSET_MS?.trim() ?? '';
    const parsedOffset = rawOffset === '' ? 0 : Number(rawOffset);

    const rawSpeed = process.env.MIST_MOCK_CLOCK_SPEED?.trim() ?? '';
    const parsedSpeed = rawSpeed === '' ? 1 : Number(rawSpeed);

    const rawAnchor = process.env.MIST_MOCK_CLOCK_ANCHOR_REAL_MS?.trim() ?? '';
    const parsedAnchor = rawAnchor === '' ? undefined : Number(rawAnchor);

    if (process.env.NODE_ENV === 'production') {
      if (
        mockModeTruthy ||
        (Number.isFinite(parsedOffset)
          ? parsedOffset !== 0
          : rawOffset !== '') ||
        (Number.isFinite(parsedSpeed) ? parsedSpeed !== 1 : rawSpeed !== '') ||
        rawAnchor !== ''
      ) {
        throw new Error(
          'MIST_MOCK_MODE, non-zero MIST_MOCK_CLOCK_OFFSET_MS, MIST_MOCK_CLOCK_SPEED != 1, and MIST_MOCK_CLOCK_ANCHOR_REAL_MS are forbidden when NODE_ENV=production',
        );
      }
    }

    if (!Number.isFinite(parsedSpeed) || parsedSpeed < 1 || parsedSpeed > 5) {
      throw new Error(
        `Invalid MIST_MOCK_CLOCK_SPEED=${JSON.stringify(rawSpeed)}; expected a finite number in [1, 5]`,
      );
    }

    if (!isMockMode() && parsedSpeed !== 1) {
      throw new Error(
        'MIST_MOCK_CLOCK_SPEED != 1 requires MIST_MOCK_MODE=true',
      );
    }

    if (
      parsedAnchor !== undefined &&
      (!Number.isSafeInteger(parsedAnchor) || parsedAnchor < 0)
    ) {
      throw new Error(
        `Invalid MIST_MOCK_CLOCK_ANCHOR_REAL_MS=${JSON.stringify(rawAnchor)}; expected a non-negative integer epoch ms`,
      );
    }

    this.mockOffsetMs = isMockMode()
      ? (Number.isFinite(parsedOffset) ? parsedOffset : 0) || 0
      : 0;
    this.speedValue = isMockMode() ? parsedSpeed : 1;
    this.anchorRealMs = parsedAnchor ?? Date.now();
  }

  /** Mock clock speed multiplier (1 for real-time / default system clock). */
  getSpeed(): number {
    return this.speedValue;
  }

  /** Current wall-clock time as epoch milliseconds. */
  now(): number {
    const realNow = Date.now();
    if (this.speedValue === 1) {
      return realNow + this.mockOffsetMs;
    }
    return (
      this.anchorRealMs +
      this.mockOffsetMs +
      Math.floor((realNow - this.anchorRealMs) * this.speedValue)
    );
  }

  /** Current wall-clock time as a JS Date. Convenience for `new Date(now())`. */
  nowDate(): Date {
    return new Date(this.now());
  }
}
