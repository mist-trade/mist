import { createHmac } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { toErrorMessage } from '@app/utils';

export interface FeishuRichTextPost {
  readonly title: string;
  readonly content: ReadonlyArray<readonly { tag: 'text'; text: string }[]>;
}

export function buildFeishuPostFromLines(
  title: string,
  lines: readonly string[],
): FeishuRichTextPost {
  return {
    title,
    content: lines.flatMap((text, i) => {
      const p = [{ tag: 'text', text }] as const;
      return i === lines.length - 1
        ? [p]
        : [p, [{ tag: 'text', text: '' }] as const];
    }),
  };
}

export function resolveFeishuOpsWebhook(
  config: ConfigService,
): { webhook: string; secret: string } | null {
  const ops = (config.get<string>('FEISHU_OPS_WEBHOOK_URL') ?? '').trim();
  if (ops) {
    return {
      webhook: ops,
      secret: (config.get<string>('FEISHU_OPS_SECRET') ?? '').trim(),
    };
  }
  const webhook =
    (config.get<string>('OO_ALERT_FEISHU_WEBHOOK') ?? '').trim() ||
    (config.get<string>('NOTIFICATION_FEISHU_WEBHOOK') ?? '').trim();
  if (!webhook) return null;
  const secret =
    (config.get<string>('OO_ALERT_FEISHU_SECRET') ?? '').trim() ||
    (config.get<string>('NOTIFICATION_FEISHU_SECRET') ?? '').trim();
  return { webhook, secret };
}

export async function deliverFeishuOpsPost(
  config: ConfigService,
  post: FeishuRichTextPost,
  logger: Logger,
  logTag: string,
  timeoutMs = 10_000,
): Promise<boolean> {
  const creds = resolveFeishuOpsWebhook(config);
  if (!creds) {
    logger.warn(
      `[${logTag}] Skipping Feishu delivery: no webhook configured (FEISHU_OPS_WEBHOOK_URL / OO_ALERT_FEISHU_WEBHOOK / NOTIFICATION_FEISHU_WEBHOOK)`,
    );
    return false;
  }
  try {
    const payload: Record<string, unknown> = {
      msg_type: 'post',
      content: { post: { zh_cn: post } },
    };
    if (creds.secret) {
      const ts = String(Math.floor(Date.now() / 1000));
      payload.timestamp = ts;
      payload.sign = createHmac('sha256', `${ts}\n${creds.secret}`).digest(
        'base64',
      );
    }
    const res = await fetch(creds.webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      logger.error(`[${logTag}] Feishu webhook returned HTTP ${res.status}`);
      return false;
    }
    const json = (await res.json().catch(() => ({}))) as Record<
      string,
      unknown
    >;
    const code =
      typeof json.StatusCode === 'number'
        ? json.StatusCode
        : typeof json.code === 'number'
          ? json.code
          : undefined;
    if (code !== undefined && code !== 0) {
      logger.error(
        `[${logTag}] Feishu webhook returned code=${code} msg=${String(json.msg ?? json.StatusMessage ?? '')}`,
      );
      return false;
    }
    logger.log(`[${logTag}] Successfully delivered report to Feishu`);
    return true;
  } catch (err) {
    logger.error(
      `[${logTag}] Failed to send report to Feishu: ${toErrorMessage(err)}`,
    );
    return false;
  }
}
