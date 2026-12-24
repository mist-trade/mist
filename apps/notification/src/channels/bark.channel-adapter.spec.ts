import { createDecipheriv } from 'node:crypto';
import { ConfigService } from '@nestjs/config';
import { NotificationChannel } from '@app/shared-data';
import { BarkChannelAdapter } from './bark.channel-adapter';

type FetchMock = jest.Mock;

function configStub(values: Record<string, unknown>): ConfigService {
  return { get: jest.fn((k: string) => values[k]) } as unknown as ConfigService;
}

function jsonResponse(body: unknown, status = 200): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as Response;
}

const VALID_AES_KEY = '0123456789abcdef0123456789abcdef'; // 32 bytes
const VALID_AES_IV = '123456789012'; // 12 bytes

describe('BarkChannelAdapter', () => {
  let originalFetch: typeof fetch;

  beforeEach(() => {
    originalFetch = global.fetch;
  });

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  it('has BARK channel and supports only P0_URGENT and P1_PREVIEW severities', () => {
    const adapter = new BarkChannelAdapter(configStub({}));
    expect(adapter.channel).toBe(NotificationChannel.BARK);
    expect(adapter.supportsSeverity('P0_URGENT')).toBe(true);
    expect(adapter.supportsSeverity('P1_PREVIEW')).toBe(true);
    expect(adapter.supportsSeverity('P2_OPS')).toBe(false);
  });

  it('reports isEnabled() accurately based on BARK_ENABLED, BARK_SERVER_URL, and BARK_DEVICE_KEY', () => {
    expect(new BarkChannelAdapter(configStub({})).isEnabled()).toBe(false);
    expect(
      new BarkChannelAdapter(
        configStub({
          BARK_ENABLED: false,
          BARK_SERVER_URL: 'http://100.69.134.7:8080',
          BARK_DEVICE_KEY: 'dk-1',
        }),
      ).isEnabled(),
    ).toBe(false);
    expect(
      new BarkChannelAdapter(
        configStub({
          BARK_ENABLED: 'true',
          BARK_SERVER_URL: '   ',
          BARK_DEVICE_KEY: 'dk-1',
        }),
      ).isEnabled(),
    ).toBe(false);
    expect(
      new BarkChannelAdapter(
        configStub({
          BARK_ENABLED: true,
          BARK_SERVER_URL: 'http://100.69.134.7:8080',
          BARK_DEVICE_KEY: 'dk-1',
        }),
      ).isEnabled(),
    ).toBe(true);
  });

  it('returns permanent_failure with BARK_NOT_CONFIGURED when disabled or missing credentials', async () => {
    const fetchMock = jest.fn() as FetchMock;
    global.fetch = fetchMock as unknown as typeof fetch;

    const disabled = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: false,
        BARK_SERVER_URL: 'http://100.69.134.7:8080',
        BARK_DEVICE_KEY: 'dk-1',
      }),
    );
    expect(await disabled.send({ text: 'hi' })).toEqual(
      expect.objectContaining({
        status: 'permanent_failure',
        errorCode: 'BARK_NOT_CONFIGURED',
      }),
    );

    const missingUrl = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: true,
        BARK_DEVICE_KEY: 'dk-1',
      }),
    );
    expect(await missingUrl.send({ text: 'hi' })).toEqual(
      expect.objectContaining({
        status: 'permanent_failure',
        errorCode: 'BARK_NOT_CONFIGURED',
      }),
    );

    const missingKey = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: true,
        BARK_SERVER_URL: 'http://100.69.134.7:8080',
      }),
    );
    expect(await missingKey.send({ text: 'hi' })).toEqual(
      expect.objectContaining({
        status: 'permanent_failure',
        errorCode: 'BARK_NOT_CONFIGURED',
      }),
    );

    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('defensively skips P2_OPS without issuing an HTTP request', async () => {
    const fetchMock = jest.fn() as FetchMock;
    global.fetch = fetchMock as unknown as typeof fetch;
    const adapter = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: true,
        BARK_SERVER_URL: 'http://100.69.134.7:8080',
        BARK_DEVICE_KEY: 'dk-1',
      }),
    );

    const res = await adapter.send({ text: 'ops alert', severity: 'P2_OPS' });
    expect(res.status).toBe('permanent_failure');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('sends plaintext silent timeSensitive push and trims body to 4 concise non-trace lines', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(
        jsonResponse({ code: 200, message: 'success' }),
      ) as FetchMock;
    global.fetch = fetchMock as unknown as typeof fetch;

    const adapter = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: true,
        BARK_SERVER_URL: 'http://100.69.134.7:8080///',
        BARK_DEVICE_KEY: 'device-key-01',
      }),
    );

    const text = [
      '[Mist 交易手册] 600519 贵州茅台 | 2026-12-03 14:30',
      '▶ 买入 100股 @ 1500.00 ≈ ¥150,000.00 ｜ 缠论1买',
      '    [1] plugin.chan.bsp -> 1买确认',
      '    [2] plugin.volume -> 放量确认',
      '▶ 止损参考 1460.00',
      '⏱ 诊断 | 闭合 2026-12-03 14:30:00 | 信号 14:30:01',
      'extra line 5 should be dropped',
    ].join('\n');

    const res = await adapter.send({ text });
    expect(res).toEqual({ status: 'sent' });
    expect(fetchMock).toHaveBeenCalledWith(
      'http://100.69.134.7:8080/push',
      expect.objectContaining({
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      }),
    );

    const sentBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as RequestInit).body as string,
    );
    expect(sentBody).toEqual({
      device_key: 'device-key-01',
      title: 'Mist 交易通知',
      body: [
        '[Mist 交易手册] 600519 贵州茅台 | 2026-12-03 14:30',
        '▶ 买入 100股 @ 1500.00 ≈ ¥150,000.00 ｜ 缠论1买',
        '▶ 止损参考 1460.00',
        '⏱ 诊断 | 闭合 2026-12-03 14:30:00 | 信号 14:30:01',
      ].join('\n'),
      level: 'timeSensitive',
      sound: 'silence',
      group: 'mist-trade',
    });
    expect(sentBody).not.toHaveProperty('call');
    expect(sentBody).not.toHaveProperty('volume');
    expect(sentBody).not.toHaveProperty('alarm');
  });

  it('routes P1_PREVIEW to mist-preview group and honors custom title/group', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(jsonResponse({ code: 200 })) as FetchMock;
    global.fetch = fetchMock as unknown as typeof fetch;
    const adapter = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: true,
        BARK_SERVER_URL: 'https://bark.example',
        BARK_DEVICE_KEY: 'dk-1',
      }),
    );

    await adapter.send({ text: 'preview', severity: 'P1_PREVIEW' });
    const firstBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as RequestInit).body as string,
    );
    expect(firstBody.group).toBe('mist-preview');
    expect(firstBody.level).toBe('timeSensitive');
    expect(firstBody.sound).toBe('silence');

    await adapter.send({
      text: 'custom',
      title: '自定义标题',
      group: 'custom-group',
    });
    const secondBody = JSON.parse(
      (fetchMock.mock.calls[1][1] as RequestInit).body as string,
    );
    expect(secondBody.title).toBe('自定义标题');
    expect(secondBody.group).toBe('custom-group');
  });

  it('encrypts payload with AES-256-GCM when BARK_AES_KEY and BARK_AES_IV are set and decrypts cleanly', async () => {
    const fetchMock = jest
      .fn()
      .mockResolvedValue(jsonResponse({ code: 200 })) as FetchMock;
    global.fetch = fetchMock as unknown as typeof fetch;

    const adapter = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: true,
        BARK_SERVER_URL: 'http://100.69.134.7:8080',
        BARK_DEVICE_KEY: 'device-key-01',
        BARK_AES_KEY: VALID_AES_KEY,
        BARK_AES_IV: VALID_AES_IV,
      }),
    );

    const res = await adapter.send({
      title: '买点触发',
      text: '▶ 买入 500股 @ 12.50',
      severity: 'P0_URGENT',
    });
    expect(res).toEqual({ status: 'sent' });

    const sentBody = JSON.parse(
      (fetchMock.mock.calls[0][1] as RequestInit).body as string,
    );
    expect(Object.keys(sentBody).sort()).toEqual([
      'ciphertext',
      'device_key',
      'iv',
    ]);
    expect(sentBody.device_key).toBe('device-key-01');
    expect(sentBody.iv).toBe(VALID_AES_IV);
    expect(sentBody.sound).toBeUndefined();
    expect(sentBody.body).toBeUndefined();

    const rawCipher = Buffer.from(sentBody.ciphertext as string, 'base64');
    const authTag = rawCipher.subarray(rawCipher.length - 16);
    const encrypted = rawCipher.subarray(0, rawCipher.length - 16);
    const decipher = createDecipheriv(
      'aes-256-gcm',
      Buffer.from(VALID_AES_KEY, 'utf8'),
      Buffer.from(VALID_AES_IV, 'utf8'),
    );
    decipher.setAuthTag(authTag);
    const decrypted = Buffer.concat([
      decipher.update(encrypted),
      decipher.final(),
    ]).toString('utf8');

    expect(JSON.parse(decrypted)).toEqual({
      title: '买点触发',
      body: '▶ 买入 500股 @ 12.50',
      level: 'timeSensitive',
      sound: 'silence',
      group: 'mist-trade',
    });
  });

  it('returns permanent_failure with BARK_ENCRYPTION_ERROR when AES key/iv length is invalid', async () => {
    const fetchMock = jest.fn() as FetchMock;
    global.fetch = fetchMock as unknown as typeof fetch;

    const adapter = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: true,
        BARK_SERVER_URL: 'http://100.69.134.7:8080',
        BARK_DEVICE_KEY: 'device-key-01',
        BARK_AES_KEY: 'too-short',
        BARK_AES_IV: VALID_AES_IV,
      }),
    );

    const res = await adapter.send({ text: 'hi' });
    expect(res).toEqual(
      expect.objectContaining({
        status: 'permanent_failure',
        errorCode: 'BARK_ENCRYPTION_ERROR',
      }),
    );
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns transient_failure on 3s timeout (AbortSignal.timeout default 3000ms)', async () => {
    const timeoutSpy = jest.spyOn(AbortSignal, 'timeout');
    const timeoutErr = Object.assign(
      new Error('The operation was aborted due to timeout'),
      { name: 'TimeoutError' },
    );
    global.fetch = jest
      .fn()
      .mockRejectedValue(timeoutErr) as unknown as typeof fetch;

    const adapter = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: true,
        BARK_SERVER_URL: 'http://100.69.134.7:8080',
        BARK_DEVICE_KEY: 'device-key-01',
      }),
    );

    const res = await adapter.send({ text: 'hi' });
    expect(timeoutSpy).toHaveBeenCalledWith(3000);
    expect(res.status).toBe('transient_failure');
    expect(res.error).toContain('timeout');
  });

  it('returns permanent_failure on HTTP 400 and cancels response body without parsing json', async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    const json = jest.fn().mockRejectedValue(new Error('should not parse'));
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 400,
      body: { cancel },
      json,
    }) as unknown as typeof fetch;

    const adapter = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: true,
        BARK_SERVER_URL: 'http://100.69.134.7:8080',
        BARK_DEVICE_KEY: 'device-key-01',
      }),
    );

    const res = await adapter.send({ text: 'hi' });
    expect(res).toEqual({
      status: 'permanent_failure',
      error: 'Bark HTTP 400',
    });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(json).not.toHaveBeenCalled();
  });

  it('returns transient_failure on HTTP 500', async () => {
    const cancel = jest.fn().mockResolvedValue(undefined);
    global.fetch = jest.fn().mockResolvedValue({
      ok: false,
      status: 500,
      body: { cancel },
    }) as unknown as typeof fetch;

    const adapter = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: true,
        BARK_SERVER_URL: 'http://100.69.134.7:8080',
        BARK_DEVICE_KEY: 'device-key-01',
      }),
    );

    const res = await adapter.send({ text: 'hi' });
    expect(res).toEqual({
      status: 'transient_failure',
      error: 'Bark HTTP 500',
    });
  });

  it('uses injected NotificationHttpTransport without touching global fetch', async () => {
    const globalFetchSpy = jest.fn() as FetchMock;
    global.fetch = globalFetchSpy as unknown as typeof fetch;
    const transportFetch = jest
      .fn()
      .mockResolvedValue(jsonResponse({ code: 200, message: 'success' }));

    const adapter = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: true,
        BARK_SERVER_URL: 'https://bark.injected.test',
        BARK_DEVICE_KEY: 'dk-injected',
      }),
      { fetch: transportFetch },
    );

    const res = await adapter.send({ text: 'injected bark push' });

    expect(res).toEqual({ status: 'sent' });
    expect(transportFetch).toHaveBeenCalledTimes(1);
    expect(transportFetch).toHaveBeenCalledWith(
      'https://bark.injected.test/push',
      expect.objectContaining({ method: 'POST' }),
    );
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });

  it('forwards explicit level=timeSensitive and group=mist-risk for risk exit alerts', async () => {
    const transportFetch = jest
      .fn()
      .mockResolvedValue(jsonResponse({ code: 200, message: 'success' }));
    const adapter = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: true,
        BARK_SERVER_URL: 'https://bark.injected.test',
        BARK_DEVICE_KEY: 'dk-risk',
      }),
      { fetch: transportFetch },
    );

    const res = await adapter.send({
      title: '【风控止损出场】 600519.SH',
      text: '600519.SH 5m 2026-08-05 10:05\n卖出 trailing_stop INTRADAY_5M_TRAILING_STOP',
      level: 'timeSensitive',
      group: 'mist-risk',
      severity: 'P0_URGENT',
    });

    expect(res).toEqual({ status: 'sent' });
    const sentBody = JSON.parse(
      (transportFetch.mock.calls[0][1] as RequestInit).body as string,
    );
    expect(sentBody).toEqual(
      expect.objectContaining({
        title: '【风控止损出场】 600519.SH',
        level: 'timeSensitive',
        sound: 'silence',
        group: 'mist-risk',
      }),
    );
  });

  it('N-09: classifies timeout as HTTP_TIMEOUT, trips fast circuit breaker after consecutive timeouts, and recovers after cooldown via controllable clock', async () => {
    let nowMs = 1_700_000_000_000;
    const clock = { now: () => new Date(nowMs) };
    const timeoutErr = Object.assign(
      new Error('The operation was aborted due to timeout'),
      { name: 'TimeoutError' },
    );
    const transportFetch = jest
      .fn()
      .mockRejectedValueOnce(timeoutErr)
      .mockRejectedValueOnce(timeoutErr)
      .mockResolvedValueOnce(jsonResponse({ code: 200, message: 'ok' }));

    const adapter = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: true,
        BARK_SERVER_URL: 'http://100.69.134.7:8080',
        BARK_DEVICE_KEY: 'dk-cb',
        BARK_CIRCUIT_FAILURE_THRESHOLD: 2,
        BARK_CIRCUIT_COOLDOWN_MS: 30_000,
      }),
      { fetch: transportFetch },
      clock,
    );

    // 1st timeout -> HTTP_TIMEOUT, circuit still closed
    const r1 = await adapter.send({ text: 'alert 1' });
    expect(r1).toEqual(
      expect.objectContaining({
        status: 'transient_failure',
        errorCode: 'HTTP_TIMEOUT',
      }),
    );
    expect(adapter.getCircuitState().isOpen).toBe(false);

    // 2nd consecutive timeout -> trips circuit breaker for 30s
    const r2 = await adapter.send({ text: 'alert 2' });
    expect(r2).toEqual(
      expect.objectContaining({
        status: 'transient_failure',
        errorCode: 'HTTP_TIMEOUT',
      }),
    );
    expect(adapter.getCircuitState().isOpen).toBe(true);
    expect(transportFetch).toHaveBeenCalledTimes(2);

    // During cooldown -> fast-degraded immediately with 0 HTTP calls
    nowMs += 10_000;
    const r3 = await adapter.send({ text: 'alert 3' });
    expect(r3).toEqual(
      expect.objectContaining({
        status: 'transient_failure',
        errorCode: 'BARK_CIRCUIT_OPEN',
      }),
    );
    expect(transportFetch).toHaveBeenCalledTimes(2);

    // Cooldown expires -> half-open probe succeeds and resets circuit
    nowMs += 20_000;
    const r4 = await adapter.send({ text: 'alert 4' });
    expect(r4).toEqual({ status: 'sent' });
    expect(transportFetch).toHaveBeenCalledTimes(3);
    expect(adapter.getCircuitState()).toEqual({
      isOpen: false,
      consecutiveTimeouts: 0,
      openUntilMs: 0,
    });
  });
});
