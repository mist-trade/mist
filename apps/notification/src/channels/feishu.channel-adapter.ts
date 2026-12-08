import { createHmac } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { NotificationChannel } from '@app/shared-data';
import { toErrorMessage } from '@app/utils';

import type {
  ChannelAdapter,
  ChannelMessage,
  ChannelSendResult,
  NotificationSeverity,
} from './channel-adapter.port';
import {
  DEFAULT_NOTIFICATION_HTTP_TRANSPORT,
  NOTIFICATION_HTTP_TRANSPORT,
  type NotificationHttpTransport,
} from './notification-http-transport';

const DEFAULT_HTTP_TIMEOUT_MS = 10_000;

interface FeishuWebhookResponse {
  StatusCode?: number;
  code?: number;
  StatusMessage?: string;
  msg?: string;
}

// Feishu webhook codes that indicate a permanent config/auth error (do not retry).
// 19024 = invalid webhook token, 19021 = invalid timestamp, 230002 = signature mismatch.
// Others (e.g. 19030 rate-limit) are transient (BullMQ retries -> dead-letter).
const PERMANENT_CODES = new Set<number>([19021, 19024, 230002]);

/**
 * Feishu (group custom-bot) channel adapter via the official webhook.
 * POST <webhook> { msg_type:'text', content:{ text } } plus optional
 * timestamp/sign when a secret is configured. StatusCode/code 0 = sent;
 * permanent auth errors => permanent_failure; others/timeouts => transient.
 * Webhook URL/secret never logged.
 */
export const FEISHU_CLOCK = Symbol('FEISHU_CLOCK');

export interface FeishuClock {
  nowSeconds(): number;
}

@Injectable()
export class FeishuChannelAdapter implements ChannelAdapter {
  readonly channel = NotificationChannel.FEISHU;

  constructor(
    private readonly config: ConfigService,
    @Optional() private readonly webhookEnvName = 'NOTIFICATION_FEISHU_WEBHOOK',
    @Optional() private readonly secretEnvName = 'NOTIFICATION_FEISHU_SECRET',
    @Optional()
    @Inject(FEISHU_CLOCK)
    private readonly clock: FeishuClock | null = null,
    @Optional()
    @Inject(NOTIFICATION_HTTP_TRANSPORT)
    private readonly httpTransport: NotificationHttpTransport | null = null,
  ) {}

  async send(message: ChannelMessage): Promise<ChannelSendResult> {
    const { webhook, secret, missingHint } = this.resolveWebhookAndSecret(
      message.severity,
    );
    const timeoutMs =
      this.config.get<number>('NOTIFICATION_HTTP_TIMEOUT_MS') ??
      DEFAULT_HTTP_TIMEOUT_MS;

    if (!webhook) {
      return {
        status: 'permanent_failure',
        error: `Feishu webhook not configured (${missingHint} missing)`,
        errorCode: 'FEISHU_WEBHOOK_MISSING',
      };
    }

    const payload: Record<string, unknown> = {
      msg_type: 'text',
      content: { text: message.text },
    };
    if (secret) {
      const timestamp = String(
        this.clock?.nowSeconds() ?? Math.floor(Date.now() / 1000),
      );
      // Feishu official signing: HMAC key = `${timestamp}\n${secret}` with
      // EMPTY message (not secret-as-key with timestamp\nsecret as payload).
      const stringToSign = `${timestamp}\n${secret}`;
      const sign = createHmac('sha256', stringToSign).digest('base64');
      payload.timestamp = timestamp;
      payload.sign = sign;
    }

    try {
      const transport =
        this.httpTransport ?? DEFAULT_NOTIFICATION_HTTP_TRANSPORT;
      const res = await transport.fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        return {
          status: 'transient_failure',
          error: `Feishu HTTP ${res.status}`,
        };
      }
      const json = (await res.json()) as FeishuWebhookResponse;
      const code =
        typeof json.StatusCode === 'number'
          ? json.StatusCode
          : typeof json.code === 'number'
            ? json.code
            : undefined;
      if (code === 0) {
        return { status: 'sent' };
      }
      const permanent = code !== undefined && PERMANENT_CODES.has(code);
      return {
        status: permanent ? 'permanent_failure' : 'transient_failure',
        error: `Feishu code=${code ?? '?'} msg=${json.msg ?? json.StatusMessage ?? ''}`,
      };
    } catch (error) {
      return {
        status: 'transient_failure',
        error: toErrorMessage(error),
      };
    }
  }

  private resolveWebhookAndSecret(severity?: NotificationSeverity): {
    webhook: string;
    secret: string;
    missingHint: string;
  } {
    const tiers: readonly [string, string][] =
      severity === 'P2_OPS'
        ? [
            ['FEISHU_OPS_WEBHOOK_URL', 'FEISHU_OPS_SECRET'],
            ['OO_ALERT_FEISHU_WEBHOOK', 'OO_ALERT_FEISHU_SECRET'],
            [this.webhookEnvName, this.secretEnvName],
          ]
        : [
            ['FEISHU_TRADE_WEBHOOK_URL', 'FEISHU_TRADE_SECRET'],
            [this.webhookEnvName, this.secretEnvName],
          ];

    for (const [webhookKey, secretKey] of tiers) {
      const webhook = (this.config.get<string>(webhookKey) ?? '').trim();
      if (webhook) {
        const secret = (this.config.get<string>(secretKey) ?? '').trim();
        return { webhook, secret, missingHint: webhookKey };
      }
    }

    return {
      webhook: '',
      secret: '',
      missingHint: tiers.map(([w]) => w).join('/'),
    };
  }
}
