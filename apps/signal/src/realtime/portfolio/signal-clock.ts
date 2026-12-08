/**
 * 确定性可注入时钟端口（为 S3-B 回放与确定性单元测试预埋）。
 */
export const SIGNAL_CLOCK = Symbol('SIGNAL_CLOCK');

export interface SignalClock {
  now(): Date;
}

export const SYSTEM_SIGNAL_CLOCK: SignalClock = Object.freeze({
  now: () => new Date(),
});
