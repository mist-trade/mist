/**
 * Injectable HTTP transport abstraction for notification channel adapters
 * (Feishu / Bark). Production binds {@link DEFAULT_NOTIFICATION_HTTP_TRANSPORT}
 * which delegates dynamically to `globalThis.fetch`; tests and E2E replay
 * harnesses inject a spy transport to capture every outbound request with zero
 * real network I/O.
 */
export const NOTIFICATION_HTTP_TRANSPORT = Symbol(
  'NOTIFICATION_HTTP_TRANSPORT',
);

export interface NotificationHttpTransport {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

export const DEFAULT_NOTIFICATION_HTTP_TRANSPORT: NotificationHttpTransport =
  Object.freeze({
    fetch: (input: string, init?: RequestInit): Promise<Response> =>
      globalThis.fetch(input, init),
  });

const TIMEOUT_ERROR_NAMES = new Set(['TimeoutError', 'AbortError']);
const TIMEOUT_ERROR_CODES = new Set([
  'ETIMEDOUT',
  'ESOCKETTIMEDOUT',
  'ECONNABORTED',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
]);
const TIMEOUT_MESSAGE_PATTERN =
  /timeout|timed out|aborted due to timeout|etimedout/i;

/** Classifies AbortSignal.timeout / undici / Tailscale / socket timeout errors. */
export function isHttpTimeoutError(error: unknown, depth = 0): boolean {
  if (depth > 3 || error == null) return false;
  if (typeof error === 'string') return TIMEOUT_MESSAGE_PATTERN.test(error);
  if (typeof error !== 'object') return false;
  const { name, code, message, cause } = error as {
    name?: unknown;
    code?: unknown;
    message?: unknown;
    cause?: unknown;
  };
  if (typeof name === 'string' && TIMEOUT_ERROR_NAMES.has(name)) return true;
  if (typeof code === 'string' && TIMEOUT_ERROR_CODES.has(code)) return true;
  if (typeof message === 'string' && TIMEOUT_MESSAGE_PATTERN.test(message))
    return true;
  return (
    cause !== undefined &&
    cause !== error &&
    isHttpTimeoutError(cause, depth + 1)
  );
}
