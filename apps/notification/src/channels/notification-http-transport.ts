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
