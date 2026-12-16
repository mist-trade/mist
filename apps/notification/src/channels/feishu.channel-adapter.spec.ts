import { createHmac } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { FeishuChannelAdapter } from './feishu.channel-adapter';

type FetchMock = jest.Mock;

function configStub(values: Record<string, unknown>): ConfigService {
  return { get: jest.fn((k: string) => values[k]) } as unknown as ConfigService;
}

function jsonResponse(body: unknown): Response {
  return { ok: true, status: 200, json: async () => body } as Response;
}

describe('FeishuChannelAdapter', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
  });
  afterEach(() => {
    global.fetch = originalFetch;
  });

  it('returns permanent_failure when webhook is unconfigured', async () => {
    const adapter = new FeishuChannelAdapter(configStub({}));
    const res = await adapter.send({ text: 'hi' });
    expect(res.status).toBe('permanent_failure');
    expect(res.errorCode).toBe('FEISHU_WEBHOOK_MISSING');
  });

  it('sent when StatusCode 0 (Feishu success)', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(jsonResponse({ StatusCode: 0 })) as FetchMock;
    global.fetch = fetchMock as unknown as typeof fetch;
    const adapter = new FeishuChannelAdapter(
      configStub({
        NOTIFICATION_FEISHU_WEBHOOK:
          'https://open.feishu.cn/open-apis/bot/v2/hook/token',
      }),
    );
    const res = await adapter.send({ text: 'hi' });
    expect(res.status).toBe('sent');
    expect(fetchMock).toHaveBeenCalledWith(
      'https://open.feishu.cn/open-apis/bot/v2/hook/token',
      expect.objectContaining({ method: 'POST' }),
    );
    const body = JSON.parse(
      (fetchMock.mock.calls[0][1] as RequestInit).body as string,
    );
    expect(body.msg_type).toBe('text');
    expect(body.content.text).toBe('hi');
  });

  it('sent when code 0 (alternative field)', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(jsonResponse({ code: 0 })) as unknown as typeof fetch;
    const adapter = new FeishuChannelAdapter(
      configStub({
        NOTIFICATION_FEISHU_WEBHOOK:
          'https://open.feishu.cn/open-apis/bot/v2/hook/token',
      }),
    );
    const res = await adapter.send({ text: 'hi' });
    expect(res.status).toBe('sent');
  });

  it('includes timestamp and sign when secret is configured (deterministic clock)', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(jsonResponse({ StatusCode: 0 })) as FetchMock;
    global.fetch = fetchMock as unknown as typeof fetch;
    const clock = { nowSeconds: () => 1700000000 };
    const adapter = new FeishuChannelAdapter(
      configStub({
        NOTIFICATION_FEISHU_WEBHOOK:
          'https://open.feishu.cn/open-apis/bot/v2/hook/token',
        NOTIFICATION_FEISHU_SECRET: 's3cret',
      }),
      'NOTIFICATION_FEISHU_WEBHOOK',
      'NOTIFICATION_FEISHU_SECRET',
      clock as never,
    );
    const res = await adapter.send({ text: 'hi' });
    expect(res.status).toBe('sent');
    const body = JSON.parse(
      (fetchMock.mock.calls[0][1] as RequestInit).body as string,
    );
    expect(body.timestamp).toBe('1700000000');
    // Feishu official algorithm: HMAC key = `${timestamp}\n${secret}`, empty message.
    const expectedSign = createHmac('sha256', '1700000000\ns3cret').digest(
      'base64',
    );
    expect(body.sign).toBe(expectedSign);
  });

  it('permanent_failure for invalid token code 19024', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        jsonResponse({ code: 19024, msg: 'invalid token' }),
      ) as unknown as typeof fetch;
    const adapter = new FeishuChannelAdapter(
      configStub({
        NOTIFICATION_FEISHU_WEBHOOK:
          'https://open.feishu.cn/open-apis/bot/v2/hook/token',
      }),
    );
    const res = await adapter.send({ text: 'hi' });
    expect(res.status).toBe('permanent_failure');
  });

  it('transient_failure for rate-limit code 19030', async () => {
    global.fetch = jest
      .fn()
      .mockResolvedValue(
        jsonResponse({ code: 19030, msg: 'rate limit' }),
      ) as unknown as typeof fetch;
    const adapter = new FeishuChannelAdapter(
      configStub({
        NOTIFICATION_FEISHU_WEBHOOK:
          'https://open.feishu.cn/open-apis/bot/v2/hook/token',
      }),
    );
    const res = await adapter.send({ text: 'hi' });
    expect(res.status).toBe('transient_failure');
  });

  it('transient_failure when fetch throws', async () => {
    global.fetch = jest
      .fn()
      .mockRejectedValue(new Error('timeout')) as unknown as typeof fetch;
    const adapter = new FeishuChannelAdapter(
      configStub({
        NOTIFICATION_FEISHU_WEBHOOK:
          'https://open.feishu.cn/open-apis/bot/v2/hook/token',
      }),
    );
    const res = await adapter.send({ text: 'hi' });
    expect(res.status).toBe('transient_failure');
    expect(res.error).toContain('timeout');
  });

  it('transient_failure on HTTP 502 with HTML error body without calling res.json()', async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const json = jest.fn().mockRejectedValue(new Error('invalid json'));
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 502,
      body: { cancel },
      json,
    }) as unknown as typeof fetch;
    const adapter = new FeishuChannelAdapter(
      configStub({
        NOTIFICATION_FEISHU_WEBHOOK:
          'https://open.feishu.cn/open-apis/bot/v2/hook/token',
      }),
    );
    const res = await adapter.send({ text: 'hi' });
    expect(res).toEqual({
      status: 'transient_failure',
      error: 'Feishu HTTP 502',
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(json).not.toHaveBeenCalled();
  });

  describe('dual-group severity routing & legacy env fallback', () => {
    it('prefers FEISHU_TRADE_WEBHOOK_URL / FEISHU_TRADE_SECRET for P0_URGENT, P1_PREVIEW, and unspecified severity', async () => {
      const fetchMock = jest
        .fn()
        .mockResolvedValue(jsonResponse({ StatusCode: 0 })) as FetchMock;
      global.fetch = fetchMock as unknown as typeof fetch;
      const clock = { nowSeconds: () => 1700000000 };
      const adapter = new FeishuChannelAdapter(
        configStub({
          FEISHU_TRADE_WEBHOOK_URL: 'https://open.feishu.cn/hook/trade',
          FEISHU_TRADE_SECRET: 'trade-secret',
          FEISHU_OPS_WEBHOOK_URL: 'https://open.feishu.cn/hook/ops',
          FEISHU_OPS_SECRET: 'ops-secret',
          NOTIFICATION_FEISHU_WEBHOOK: 'https://open.feishu.cn/hook/legacy',
          NOTIFICATION_FEISHU_SECRET: 'legacy-secret',
        }),
        'NOTIFICATION_FEISHU_WEBHOOK',
        'NOTIFICATION_FEISHU_SECRET',
        clock as never,
      );

      for (const severity of ['P0_URGENT', 'P1_PREVIEW', undefined] as const) {
        await adapter.send({ text: 'trade msg', severity });
      }

      expect(fetchMock).toHaveBeenCalledTimes(3);
      for (const call of fetchMock.mock.calls) {
        expect(call[0]).toBe('https://open.feishu.cn/hook/trade');
        const body = JSON.parse((call[1] as RequestInit).body as string);
        expect(body.sign).toBe(
          createHmac('sha256', '1700000000\ntrade-secret').digest('base64'),
        );
      }
    });

    it('falls back to NOTIFICATION_FEISHU_WEBHOOK / NOTIFICATION_FEISHU_SECRET when FEISHU_TRADE_WEBHOOK_URL is empty', async () => {
      const fetchMock = jest
        .fn()
        .mockResolvedValue(jsonResponse({ StatusCode: 0 })) as FetchMock;
      global.fetch = fetchMock as unknown as typeof fetch;
      const clock = { nowSeconds: () => 1700000000 };
      const adapter = new FeishuChannelAdapter(
        configStub({
          FEISHU_TRADE_WEBHOOK_URL: '',
          FEISHU_TRADE_SECRET: '',
          NOTIFICATION_FEISHU_WEBHOOK: 'https://open.feishu.cn/hook/legacy',
          NOTIFICATION_FEISHU_SECRET: 'legacy-secret',
        }),
        'NOTIFICATION_FEISHU_WEBHOOK',
        'NOTIFICATION_FEISHU_SECRET',
        clock as never,
      );

      const res = await adapter.send({ text: 'trade', severity: 'P0_URGENT' });
      expect(res.status).toBe('sent');
      expect(fetchMock).toHaveBeenCalledWith(
        'https://open.feishu.cn/hook/legacy',
        expect.anything(),
      );
      const body = JSON.parse(
        (fetchMock.mock.calls[0][1] as RequestInit).body as string,
      );
      expect(body.sign).toBe(
        createHmac('sha256', '1700000000\nlegacy-secret').digest('base64'),
      );
    });

    it('prefers FEISHU_OPS_WEBHOOK_URL / FEISHU_OPS_SECRET for P2_OPS, falling back to OO_ALERT_FEISHU_WEBHOOK then constructor default', async () => {
      const fetchMock = jest
        .fn()
        .mockResolvedValue(jsonResponse({ StatusCode: 0 })) as FetchMock;
      global.fetch = fetchMock as unknown as typeof fetch;
      const clock = { nowSeconds: () => 1700000000 };

      // 1. Primary FEISHU_OPS_*
      const opsAdapter = new FeishuChannelAdapter(
        configStub({
          FEISHU_OPS_WEBHOOK_URL: 'https://open.feishu.cn/hook/ops',
          FEISHU_OPS_SECRET: 'ops-secret',
          OO_ALERT_FEISHU_WEBHOOK: 'https://open.feishu.cn/hook/oo-legacy',
          OO_ALERT_FEISHU_SECRET: 'oo-secret',
          FEISHU_TRADE_WEBHOOK_URL: 'https://open.feishu.cn/hook/trade',
        }),
        'NOTIFICATION_FEISHU_WEBHOOK',
        'NOTIFICATION_FEISHU_SECRET',
        clock as never,
      );
      await opsAdapter.send({ text: 'ops 1', severity: 'P2_OPS' });
      expect(fetchMock.mock.calls[0][0]).toBe(
        'https://open.feishu.cn/hook/ops',
      );
      expect(
        JSON.parse((fetchMock.mock.calls[0][1] as RequestInit).body as string)
          .sign,
      ).toBe(createHmac('sha256', '1700000000\nops-secret').digest('base64'));

      // 2. Fallback to OO_ALERT_FEISHU_*
      const ooFallbackAdapter = new FeishuChannelAdapter(
        configStub({
          FEISHU_OPS_WEBHOOK_URL: '',
          OO_ALERT_FEISHU_WEBHOOK: 'https://open.feishu.cn/hook/oo-legacy',
          OO_ALERT_FEISHU_SECRET: 'oo-secret',
          NOTIFICATION_FEISHU_WEBHOOK: 'https://open.feishu.cn/hook/default',
        }),
        'NOTIFICATION_FEISHU_WEBHOOK',
        'NOTIFICATION_FEISHU_SECRET',
        clock as never,
      );
      await ooFallbackAdapter.send({ text: 'ops 2', severity: 'P2_OPS' });
      expect(fetchMock.mock.calls[1][0]).toBe(
        'https://open.feishu.cn/hook/oo-legacy',
      );
      expect(
        JSON.parse((fetchMock.mock.calls[1][1] as RequestInit).body as string)
          .sign,
      ).toBe(createHmac('sha256', '1700000000\noo-secret').digest('base64'));

      // 3. Fallback to constructor default webhookEnvName / secretEnvName
      const ctorFallbackAdapter = new FeishuChannelAdapter(
        configStub({
          FEISHU_OPS_WEBHOOK_URL: '',
          OO_ALERT_FEISHU_WEBHOOK: '',
          NOTIFICATION_FEISHU_WEBHOOK: 'https://open.feishu.cn/hook/default',
          NOTIFICATION_FEISHU_SECRET: 'default-secret',
        }),
        'NOTIFICATION_FEISHU_WEBHOOK',
        'NOTIFICATION_FEISHU_SECRET',
        clock as never,
      );
      await ctorFallbackAdapter.send({ text: 'ops 3', severity: 'P2_OPS' });
      expect(fetchMock.mock.calls[2][0]).toBe(
        'https://open.feishu.cn/hook/default',
      );
      expect(
        JSON.parse((fetchMock.mock.calls[2][1] as RequestInit).body as string)
          .sign,
      ).toBe(
        createHmac('sha256', '1700000000\ndefault-secret').digest('base64'),
      );
    });
  });

  it('uses injected NotificationHttpTransport without touching global fetch', async () => {
    const globalFetchSpy = jest.fn() as FetchMock;
    global.fetch = globalFetchSpy as unknown as typeof fetch;
    const transportFetch = jest
      .fn()
      .mockResolvedValue(jsonResponse({ StatusCode: 0 }));
    const adapter = new FeishuChannelAdapter(
      configStub({
        FEISHU_TRADE_WEBHOOK_URL: 'https://open.feishu.cn/hook/injected',
      }),
      'NOTIFICATION_FEISHU_WEBHOOK',
      'NOTIFICATION_FEISHU_SECRET',
      null,
      { fetch: transportFetch },
    );

    const res = await adapter.send({ text: 'injected transport test' });

    expect(res).toEqual({ status: 'sent' });
    expect(transportFetch).toHaveBeenCalledTimes(1);
    expect(transportFetch).toHaveBeenCalledWith(
      'https://open.feishu.cn/hook/injected',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it('N-09: classifies HTTP 429 and frequency-limit codes (19030/11232) as FEISHU_RATE_LIMITED and timeout errors as HTTP_TIMEOUT', async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const transportFetch = jest
      .fn()
      .mockResolvedValueOnce({ ok: false, status: 429, body: { cancel } })
      .mockResolvedValueOnce(
        jsonResponse({ code: 11232, msg: 'frequency limited' }),
      )
      .mockRejectedValueOnce(
        Object.assign(new Error('The operation was aborted due to timeout'), {
          name: 'TimeoutError',
        }),
      );
    const adapter = new FeishuChannelAdapter(
      configStub({
        FEISHU_TRADE_WEBHOOK_URL: 'https://open.feishu.cn/hook/trade',
      }),
      'NOTIFICATION_FEISHU_WEBHOOK',
      'NOTIFICATION_FEISHU_SECRET',
      null,
      { fetch: transportFetch },
    );

    const r429 = await adapter.send({ text: 'rate limit 429' });
    expect(r429).toEqual({
      status: 'transient_failure',
      errorCode: 'FEISHU_RATE_LIMITED',
      error: 'Feishu HTTP 429',
    });

    const rCode = await adapter.send({ text: 'rate limit code' });
    expect(rCode).toEqual(
      expect.objectContaining({
        status: 'transient_failure',
        errorCode: 'FEISHU_RATE_LIMITED',
      }),
    );

    const rTimeout = await adapter.send({ text: 'timeout' });
    expect(rTimeout).toEqual(
      expect.objectContaining({
        status: 'transient_failure',
        errorCode: 'HTTP_TIMEOUT',
      }),
    );
  });
});
