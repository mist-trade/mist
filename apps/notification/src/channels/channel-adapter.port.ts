import { NotificationChannel } from '@app/shared-data';

export type NotificationSeverity = 'P0_URGENT' | 'P1_PREVIEW' | 'P2_OPS';
export type BarkNotificationLevel = 'active' | 'timeSensitive' | 'passive';

/**
 * Channel-neutral message body sent by adapters. Adapters consume `text` and
 * optional metadata (`title`, `severity`, `group`, `level`) when supported by the channel.
 */
export interface ChannelMessage {
  readonly text: string;
  readonly title?: string;
  readonly severity?: NotificationSeverity;
  readonly group?: string;
  readonly level?: BarkNotificationLevel;
}

/**
 * Channel adapter contract (deliver-strategy-notifications + OO health alerts).
 * Each adapter sends a channel-neutral message to one provider protocol/SDK and
 * returns a bounded result. Adapters are direct (not via AstrBot/mist-skills)
 * and must redact credentials from logs.
 */
export const CHANNEL_ADAPTERS = Symbol('CHANNEL_ADAPTERS');

export interface ChannelAdapter {
  readonly channel: NotificationChannel;
  readonly supportsSeverity?: (severity: NotificationSeverity) => boolean;
  send(message: ChannelMessage): Promise<ChannelSendResult>;
}

/**
 * Stable per-channel error classification for `permanent_failure` outcomes.
 * Adapters SHOULD set this when the failure reason is a known stable branch
 * (e.g. missing env) so callers can gate without substring-matching error text.
 */
export type ChannelErrorCode =
  | 'FEISHU_WEBHOOK_MISSING'
  | 'WECOM_WEBHOOK_MISSING'
  | 'QQ_NOT_CONFIGURED'
  | 'BARK_NOT_CONFIGURED'
  | 'BARK_ENCRYPTION_ERROR';

export interface ChannelSendResult {
  /** sent = delivered; transient_failure = retry (BullMQ); permanent_failure = dead-letter now. */
  readonly status: 'sent' | 'transient_failure' | 'permanent_failure';
  readonly providerMessageId?: string;
  readonly error?: string;
  /** Stable machine-readable classification for `permanent_failure` (optional). */
  readonly errorCode?: ChannelErrorCode;
}
