const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

/**
 * 将 Date / epoch ms 转为 Asia/Shanghai (UTC+8, 无夏令时) 交易日字符串 YYYY-MM-DD。
 */
export function formatShanghaiDate(time: Date | number | string): string {
  const ms =
    typeof time === 'number'
      ? time
      : time instanceof Date
        ? time.getTime()
        : Date.parse(time);
  const shifted = new Date(ms + SHANGHAI_OFFSET_MS);
  const year = shifted.getUTCFullYear();
  const month = String(shifted.getUTCMonth() + 1).padStart(2, '0');
  const day = String(shifted.getUTCDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

/**
 * 统一输出纯 JSON 安全的 ISO-8601 UTC 时间戳字符串。
 */
export function toIsoTimestamp(time: Date | number | string): string {
  if (time instanceof Date) {
    return time.toISOString();
  }
  return new Date(time).toISOString();
}
