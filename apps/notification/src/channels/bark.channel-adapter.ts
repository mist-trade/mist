import { createCipheriv } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NotificationChannel } from '@app/shared-data';
import { toErrorMessage } from '@app/utils';

import type {
  BarkNotificationLevel,
  ChannelAdapter,
  ChannelMessage,
  ChannelSendResult,
  NotificationSeverity,
} from './channel-adapter.port';
import {
  DEFAULT_NOTIFICATION_HTTP_TRANSPORT,
  NOTIFICATION_HTTP_TRANSPORT,
  isHttpTimeoutError,
  type NotificationHttpTransport,
} from './notification-http-transport';
import {
  NOTIFICATION_CLOCK,
  SYSTEM_NOTIFICATION_CLOCK,
  type NotificationClock,
} from '../delivery/notification-clock';

export const DEFAULT_BARK_TIMEOUT_MS = 3_000;
export const DEFAULT_BARK_CIRCUIT_FAILURE_THRESHOLD = 2;
export const DEFAULT_BARK_CIRCUIT_COOLDOWN_MS = 60_000;
const DEFAULT_BARK_TITLE = 'Mist 交易通知';
const DEFAULT_BARK_LEVEL: BarkNotificationLevel = 'timeSensitive';
const MAX_CONCISE_BODY_LINES = 4;
const BARK_AES_KEY_BYTES = 32;
const BARK_AES_IV_BYTES = 12;

interface BarkPushResponse {
  code?: number;
  message?: string;
}

interface BarkPushPayload {
  readonly title: string;
  readonly body: string;
  readonly level: BarkNotificationLevel;
  readonly sound: 'silence';
  readonly group: string;
}

/**
 * Extract up to 4 concise core action/price lines for iOS push banner,
 * dropping deeply-indented trace chains produced by trading manuals.
 */
function buildConciseBody(text: string): string {
  const nonEmpty = text
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter((line) => line.trim().length > 0);
  const coreLines = nonEmpty.filter((line) => !/^\s{2,}/.test(line));
  const selected = (coreLines.length > 0 ? coreLines : nonEmpty).slice(
    0,
    MAX_CONCISE_BODY_LINES,
  );
  return selected.map((line) => line.trim()).join('\n');
}

function resolveGroup(message: ChannelMessage): string {
  if (message.group) {
    return message.group;
  }
  return message.severity === 'P1_PREVIEW' ? 'mist-preview' : 'mist-trade';
}

/**
 * Muted Bark iOS push adapter (`POST {BARK_SERVER_URL}/push`).
 * Supports P0_URGENT / P1_PREVIEW only (P2_OPS is excluded), always enforces
 * `level: 'timeSensitive'` + `sound: 'silence'` (never rings/alarms), and
 * optionally encrypts the push payload with AES-256-GCM.
 */
@Injectable()
export class BarkChannelAdapter implements ChannelAdapter {
  readonly channel = NotificationChannel.BARK;
  private consecutiveTimeouts = 0;
  private circuitOpenUntilMs = 0;

  constructor(
    private readonly config: ConfigService,
    @Optional()
    @Inject(NOTIFICATION_HTTP_TRANSPORT)
    private readonly httpTransport: NotificationHttpTransport | null = null,
    @Optional()
    @Inject(NOTIFICATION_CLOCK)
    private readonly clock: NotificationClock = SYSTEM_NOTIFICATION_CLOCK,
  ) {}

  getCircuitState() {
    return {
      isOpen: this.circuitOpenUntilMs > this.clock.now().getTime(),
      consecutiveTimeouts: this.consecutiveTimeouts,
      openUntilMs: this.circuitOpenUntilMs,
    };
  }

  isEnabled(): boolean {
    const rawEnabled = this.config.get<boolean | string>('BARK_ENABLED');
    const enabled = rawEnabled === true || rawEnabled === 'true';
    const serverUrl = (this.config.get<string>('BARK_SERVER_URL') ?? '').trim();
    const deviceKey = (this.config.get<string>('BARK_DEVICE_KEY') ?? '').trim();
    return enabled && serverUrl.length > 0 && deviceKey.length > 0;
  }

  supportsSeverity(severity: NotificationSeverity): boolean {
    return severity === 'P0_URGENT' || severity === 'P1_PREVIEW';
  }

  async send(message: ChannelMessage): Promise<ChannelSendResult> {
    if (message.severity === 'P2_OPS') {
      return {
        status: 'permanent_failure',
        error: 'Bark channel does not deliver P2_OPS notifications',
      };
    }

    if (!this.isEnabled()) {
      return {
        status: 'permanent_failure',
        errorCode: 'BARK_NOT_CONFIGURED',
        error:
          'Bark adapter not configured (BARK_ENABLED/BARK_SERVER_URL/BARK_DEVICE_KEY)',
      };
    }

    const serverUrl = (this.config.get<string>('BARK_SERVER_URL') ?? '').trim();
    const deviceKey = (this.config.get<string>('BARK_DEVICE_KEY') ?? '').trim();

    const aesKey = (this.config.get<string>('BARK_AES_KEY') ?? '').trim();
    const aesIv = (this.config.get<string>('BARK_AES_IV') ?? '').trim();
    const timeoutMs = this.readPositiveInt(
      'BARK_TIMEOUT_MS',
      DEFAULT_BARK_TIMEOUT_MS,
    );

    if (this.circuitOpenUntilMs > this.clock.now().getTime()) {
      return {
        status: 'transient_failure',
        errorCode: 'BARK_CIRCUIT_OPEN',
        error: `Bark circuit breaker open (until ${new Date(this.circuitOpenUntilMs).toISOString()})`,
      };
    }

    const payload: BarkPushPayload = {
      title: message.title ?? DEFAULT_BARK_TITLE,
      body: buildConciseBody(message.text),
      level: message.level ?? DEFAULT_BARK_LEVEL,
      sound: 'silence',
      group: resolveGroup(message),
    };

    let requestBody: Record<string, unknown>;
    if (aesKey || aesIv) {
      if (
        !aesKey ||
        !aesIv ||
        Buffer.byteLength(aesKey, 'utf8') !== BARK_AES_KEY_BYTES ||
        Buffer.byteLength(aesIv, 'utf8') !== BARK_AES_IV_BYTES
      ) {
        return {
          status: 'permanent_failure',
          errorCode: 'BARK_ENCRYPTION_ERROR',
          error:
            'Invalid Bark AES-256-GCM configuration (requires 32-byte BARK_AES_KEY and 12-byte BARK_AES_IV)',
        };
      }
      try {
        const cipher = createCipheriv(
          'aes-256-gcm',
          Buffer.from(aesKey, 'utf8'),
          Buffer.from(aesIv, 'utf8'),
        );
        const encrypted = Buffer.concat([
          cipher.update(JSON.stringify(payload), 'utf8'),
          cipher.final(),
        ]);
        const ciphertext = Buffer.concat([
          encrypted,
          cipher.getAuthTag(),
        ]).toString('base64');
        requestBody = {
          device_key: deviceKey,
          ciphertext,
          iv: aesIv,
        };
      } catch (error) {
        return {
          status: 'permanent_failure',
          errorCode: 'BARK_ENCRYPTION_ERROR',
          error: toErrorMessage(error),
        };
      }
    } else {
      requestBody = {
        device_key: deviceKey,
        ...payload,
      };
    }

    const endpoint = `${serverUrl.replace(/\/+$/, '')}/push`;

    try {
      const transport =
        this.httpTransport ?? DEFAULT_NOTIFICATION_HTTP_TRANSPORT;
      const res = await transport.fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(requestBody),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        const isClientError = res.status >= 400 && res.status < 500;
        return {
          status: isClientError ? 'permanent_failure' : 'transient_failure',
          error: `Bark HTTP ${res.status}`,
        };
      }
      const json = (await res.json()) as BarkPushResponse;
      if (json.code === 200) {
        this.consecutiveTimeouts = 0;
        this.circuitOpenUntilMs = 0;
        return { status: 'sent' };
      }
      const isClientCode =
        typeof json.code === 'number' && json.code >= 400 && json.code < 500;
      return {
        status: isClientCode ? 'permanent_failure' : 'transient_failure',
        error: `Bark code=${json.code ?? '?'} msg=${json.message ?? ''}`,
      };
    } catch (error) {
      const timedOut = isHttpTimeoutError(error);
      if (timedOut) {
        this.recordTimeoutFailure();
      }
      return {
        status: 'transient_failure',
        ...(timedOut ? { errorCode: 'HTTP_TIMEOUT' as const } : {}),
        error: toErrorMessage(error),
      };
    }
  }

  private recordTimeoutFailure(): void {
    const threshold = this.readPositiveInt(
      'BARK_CIRCUIT_FAILURE_THRESHOLD',
      DEFAULT_BARK_CIRCUIT_FAILURE_THRESHOLD,
    );
    const cooldownMs = this.readPositiveInt(
      'BARK_CIRCUIT_COOLDOWN_MS',
      DEFAULT_BARK_CIRCUIT_COOLDOWN_MS,
    );
    this.consecutiveTimeouts += 1;
    if (this.consecutiveTimeouts >= threshold) {
      this.circuitOpenUntilMs = this.clock.now().getTime() + cooldownMs;
    }
  }

  private readPositiveInt(key: string, fallback: number): number {
    const parsed = Number(this.config.get<number | string>(key));
    return Number.isFinite(parsed) && parsed >= 1
      ? Math.floor(parsed)
      : fallback;
  }
}
