/**
 * 确定性可注入时钟端口（与 apps/signal 的 SIGNAL_CLOCK 语义对齐，
 * 为 S3-B 回放与 S3-C 补偿重试压测消除壁钟依赖）。
 */
export const NOTIFICATION_CLOCK = Symbol('NOTIFICATION_CLOCK');

export interface NotificationClock {
  now(): Date;
}

export const SYSTEM_NOTIFICATION_CLOCK: NotificationClock = Object.freeze({
  now: (): Date => new Date(),
});
