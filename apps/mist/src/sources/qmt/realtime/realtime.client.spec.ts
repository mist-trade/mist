import { ConfigService } from '@nestjs/config';
import { Logger } from '@nestjs/common';
import { QmtRealtimeClient } from './realtime.client';
import { QmtRealtimeStore } from './realtime.store';
import { QmtRealtimeAllowlistResolver } from './realtime-allowlist.resolver';
import { RealtimeSnapshotIngressService } from '../../../realtime/realtime-snapshot-ingress.service';

/**
 * In-process WebSocket mock. The client instantiates `new WebSocket(url, options)`, so
 * the mock captures every instance for the test to emit lifecycle events.
 */
const mockInstances: Array<{
  url: unknown;
  options: unknown;
  emit: (event: string, ...args: unknown[]) => void;
  send: jest.Mock;
  close: jest.Mock;
  terminate: jest.Mock;
}> = [];
jest.mock('ws', () => {
  class MockWebSocket {
    static readonly OPEN = 1;
    readyState = 1;
    readonly url: unknown;
    readonly options: unknown;
    private readonly handlers: Record<
      string,
      Array<(...args: unknown[]) => void>
    > = {};
    send = jest.fn();
    close = jest.fn();
    terminate = jest.fn();
    constructor(url: unknown, options?: unknown) {
      this.url = url;
      this.options = options;
      mockInstances.push(this);
    }
    on(event: string, cb: (...args: unknown[]) => void): void {
      (this.handlers[event] ??= []).push(cb);
    }
    emit(event: string, ...args: unknown[]): void {
      this.handlers[event]?.forEach((h) => h(...args));
    }
  }
  return { __esModule: true, default: MockWebSocket };
});

const TS = '2026-07-22T10:00:00+08:00';

function buildReady() {
  return {
    type: 'realtime.ready',
    provider: 'qmt',
    data: {
      mode: 'builtin',
      schemaVersion: 2,
      source: 'QMT',
      quality: 'latest-state',
      leaderClientId: 'test-client',
      active: true,
    },
  };
}

function buildFrame(native: Record<string, unknown>) {
  return {
    type: 'realtime.native_snapshot',
    provider: 'qmt',
    timestamp: TS,
    data: { schemaVersion: 2, capturedAt: TS, native },
  };
}

function createClient(
  values: Record<string, unknown> = {},
  allowlistOverride?: Partial<QmtRealtimeAllowlistResolver>,
) {
  const config = {
    get: (key: string, fallback?: unknown) => values[key] ?? fallback,
  } as unknown as ConfigService;
  const store = {
    markConnected: jest.fn(),
    markDisconnected: jest.fn(),
    setError: jest.fn(),
    clearError: jest.fn(),
    recordAccepted: jest.fn(),
    recordReject: jest.fn(),
  } as unknown as QmtRealtimeStore;
  const allowlist = {
    resolve: jest.fn(() => ({ securityId: 1, formatCode: '300502.SZ' })),
    resolveEffective: jest.fn(() => ({
      securityId: 1,
      formatCode: '300502.SZ',
    })),
    entriesList: [],
    ...allowlistOverride,
  } as unknown as QmtRealtimeAllowlistResolver;
  const ingress = {
    handleSnapshot: jest.fn(),
  } as unknown as RealtimeSnapshotIngressService;
  const client = new QmtRealtimeClient(
    config,
    store,
    allowlist,
    Date.now,
    ingress,
  );
  return { client, store, ingress, allowlist };
}

function message(buf: unknown): Buffer {
  return Buffer.from(JSON.stringify(buf));
}

describe('QmtRealtimeClient WS lifecycle logging', () => {
  let logSpy: jest.SpyInstance;
  let debugSpy: jest.SpyInstance;
  let warnSpy: jest.SpyInstance;
  let errorSpy: jest.SpyInstance;

  beforeEach(() => {
    mockInstances.length = 0;
    jest.useFakeTimers();
    logSpy = jest
      .spyOn(Logger.prototype, 'log')
      .mockImplementation(() => undefined);
    debugSpy = (
      jest.spyOn as unknown as (t: unknown, m: string) => jest.SpyInstance
    )(Logger.prototype, 'debug').mockImplementation(() => undefined);
    warnSpy = jest
      .spyOn(Logger.prototype, 'warn')
      .mockImplementation(() => undefined);
    errorSpy = jest
      .spyOn(Logger.prototype, 'error')
      .mockImplementation(() => undefined);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  it('logs connecting, connected, ready on a successful lifecycle', () => {
    const { client } = createClient();
    client.onModuleInit();
    const ws = mockInstances[0] as {
      emit: (event: string, ...args: unknown[]) => void;
    };
    ws.emit('open');
    ws.emit('message', message(buildReady()));

    const logs = [...logSpy.mock.calls, ...debugSpy.mock.calls].map((c) =>
      String(c[0]),
    );
    const connecting = logs.find((s) => s.includes('event=connecting'));
    expect(connecting).toBeDefined();
    expect(connecting).toContain('wsUrl=');
    expect(logs.some((s) => s.includes('event=connected'))).toBe(true);
    expect(logs.some((s) => s.includes('event=ready'))).toBe(true);
  });

  it('logs error at error level with errorMessage and lastMessageAt', () => {
    const { client, store } = createClient();
    client.onModuleInit();
    const ws = mockInstances[0] as {
      emit: (event: string, ...args: unknown[]) => void;
    };
    ws.emit('open');
    ws.emit('message', Buffer.from('any-bytes')); // updates lastMessageAt
    ws.emit('error', new Error('boom'));

    const errors = errorSpy.mock.calls.map((c) => String(c[0]));
    const errLine = errors.find((s) => s.includes('event=error'));
    expect(errLine).toBeDefined();
    expect(errLine).toContain('errorMessage=boom');
    expect(errLine).toMatch(/lastMessageAt=20/);
    expect(store.setError).toHaveBeenCalledWith(
      'QMT_REALTIME_WS_ERROR',
      'boom',
    );
  });

  it('logs disconnected warn + reconnecting on unexpected close', () => {
    const { client } = createClient();
    client.onModuleInit();
    const ws = mockInstances[0] as {
      emit: (event: string, ...args: unknown[]) => void;
    };
    ws.emit('open');
    ws.emit('close');

    const warns = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(
      warns.some(
        (s) =>
          s.includes('event=disconnected') && s.includes('willReconnect=true'),
      ),
    ).toBe(true);
    const logs = [...logSpy.mock.calls, ...debugSpy.mock.calls].map((c) =>
      String(c[0]),
    );
    expect(logs.some((s) => s.includes('event=reconnecting'))).toBe(true);
  });

  it('logs disconnected at info level (not warn) when shutting down', () => {
    const { client } = createClient();
    client.onModuleInit();
    const ws = mockInstances[0] as {
      emit: (event: string, ...args: unknown[]) => void;
    };
    ws.emit('open');
    client.onModuleDestroy(); // sets shuttingDown = true
    ws.emit('close');

    const warns = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(warns.filter((s) => s.includes('event=disconnected'))).toHaveLength(
      0,
    );
    const logs = [...logSpy.mock.calls, ...debugSpy.mock.calls].map((c) =>
      String(c[0]),
    );
    expect(
      logs.some(
        (s) =>
          s.includes('event=disconnected') && s.includes('willReconnect=false'),
      ),
    ).toBe(true);
  });

  it('logs ready_rejected warn when the ready frame fails contract', () => {
    const { client } = createClient();
    client.onModuleInit();
    const ws = mockInstances[0] as {
      emit: (event: string, ...args: unknown[]) => void;
    };
    ws.emit('open');
    ws.emit(
      'message',
      message({
        type: 'realtime.ready',
        provider: 'qmt',
        data: {
          mode: 'builtin',
          schemaVersion: 2,
          source: 'WRONG',
          quality: 'latest-state',
        },
      }),
    );

    const warns = warnSpy.mock.calls.map((c) => String(c[0]));
    expect(
      warns.some(
        (s) =>
          s.includes('event=ready_rejected') &&
          s.includes('reason=QMT_REALTIME_READY_CONTRACT_MISMATCH'),
      ),
    ).toBe(true);
  });

  it('carries native summary fields on the snapshot ingest log when debug is enabled', () => {
    jest
      .spyOn(Logger, 'isLevelEnabled')
      .mockImplementation((level) => level === 'debug');
    const { client } = createClient();
    client.onModuleInit();
    const ws = mockInstances[0];
    ws.emit('open');
    ws.emit('message', message(buildReady())); // transportReady = true
    ws.emit(
      'message',
      message(
        buildFrame({
          '300502.SZ': {
            lastPrice: 541.2,
            open: 540,
            high: 542,
            low: 539,
            volume: 10,
            amount: 100,
          },
        }),
      ),
    );

    const logs = [...logSpy.mock.calls, ...debugSpy.mock.calls].map((c) =>
      String(c[0]),
    );
    const ingest = logs.find((s) => s.includes('candle ingest start'));
    expect(ingest).toBeDefined();
    expect(ingest).toContain('nativeKeys=');
    expect(ingest).toContain('asOf=-'); // QMT native has no AsOf
    expect(ingest).toContain('volume=10');
    expect(ingest).toContain('amount=100');
  });

  it('skips debug native key sorting when debug level is disabled', () => {
    jest.spyOn(Logger, 'isLevelEnabled').mockReturnValue(false);
    const { client, ingress } = createClient();
    client.onModuleInit();
    const ws = mockInstances[0];
    ws.emit('open');
    ws.emit('message', message(buildReady()));
    ws.emit(
      'message',
      message(
        buildFrame({
          '300502.SZ': {
            lastPrice: 541.2,
            open: 540,
            high: 542,
            low: 539,
            volume: 10,
            amount: 100,
          },
        }),
      ),
    );

    expect(debugSpy).not.toHaveBeenCalled();
    expect(ingress.handleSnapshot).toHaveBeenCalledTimes(1);
  });

  it('bounds WebSocket payload size, disables perMessageDeflate, and wires QMT_WS_HEARTBEAT_INTERVAL_MS', () => {
    const setIntervalSpy = jest.spyOn(global, 'setInterval');
    const { client } = createClient({ QMT_WS_HEARTBEAT_INTERVAL_MS: 12_345 });
    client.onModuleInit();
    const ws = mockInstances[0];
    expect(ws.options).toEqual({
      maxPayload: 1_048_576,
      perMessageDeflate: false,
    });
    ws.emit('open');
    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 12_345);
  });

  it('defaults QMT heartbeat interval to 30_000 when unconfigured', () => {
    const setIntervalSpy = jest.spyOn(global, 'setInterval');
    const { client } = createClient();
    client.onModuleInit();
    mockInstances[0].emit('open');

    expect(setIntervalSpy).toHaveBeenCalledWith(expect.any(Function), 30_000);
  });

  it('isolates per-symbol errors in multi-symbol frames without dropping subsequent valid symbols', () => {
    const { client, store, ingress } = createClient(
      {},
      {
        resolveEffective: jest.fn((symbol: string) => {
          if (symbol === '300502.SZ') {
            return { securityId: 1, formatCode: '300502.SZ' };
          }
          if (symbol === '000001.SZ') {
            return { securityId: 2, formatCode: '000001.SZ' };
          }
          return null;
        }),
      },
    );
    client.onModuleInit();
    const ws = mockInstances[0];
    ws.emit('open');
    ws.emit('message', message(buildReady()));

    ws.emit(
      'message',
      message(
        buildFrame({
          BAD_SYMBOL: 'not-an-object',
          '999999.SZ': { lastPrice: 12.3 }, // unauthorized
          '000001.SZ': { lastPrice: -1 }, // converter error (non-positive lastPrice)
          '300502.SZ': { lastPrice: 541.2, volume: 10, amount: 100 }, // valid!
        }),
      ),
    );

    expect(store.recordReject).toHaveBeenCalledTimes(3);
    expect(store.recordAccepted).toHaveBeenCalledTimes(1);
    expect(ingress.handleSnapshot).toHaveBeenCalledTimes(1);
    expect(ingress.handleSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({
        providerSymbol: '300502.SZ',
        securityId: 1,
      }),
    );
  });

  describe('P0-10: generation isolation and heartbeat protection', () => {
    it('ignores stale close/error/message events from a superseded socket without affecting the active connection', () => {
      const { client, store } = createClient({
        QMT_WS_RECONNECT_DELAY_MS: 1_000,
        QMT_WS_HEARTBEAT_INTERVAL_MS: 5_000,
      });
      client.onModuleInit();
      const ws1 = mockInstances[0];
      ws1.emit('open');
      ws1.emit('message', message(buildReady()));

      ws1.emit('close');
      jest.advanceTimersByTime(1_000);
      expect(mockInstances).toHaveLength(2);
      const ws2 = mockInstances[1];
      ws2.emit('open');
      ws2.emit('message', message(buildReady()));
      (store.markDisconnected as jest.Mock).mockClear();
      (store.setError as jest.Mock).mockClear();

      ws1.emit('error', new Error('stale qmt error'));
      ws1.emit('close');
      jest.advanceTimersByTime(1_000);

      expect(mockInstances).toHaveLength(2);
      expect(store.setError).not.toHaveBeenCalled();
      expect(store.markDisconnected).not.toHaveBeenCalled();

      jest.advanceTimersByTime(5_000);
      expect(ws2.send).toHaveBeenCalledWith(JSON.stringify({ type: 'ping' }));
      client.onModuleDestroy();
    });

    it('catches heartbeat ping send errors without throwing uncaught exceptions', () => {
      const { client } = createClient({ QMT_WS_HEARTBEAT_INTERVAL_MS: 1_000 });
      client.onModuleInit();
      const ws = mockInstances[0];
      ws.send.mockImplementation(() => {
        throw new Error('qmt socket closing');
      });
      ws.emit('open');

      expect(() => jest.advanceTimersByTime(1_000)).not.toThrow();
      expect(
        warnSpy.mock.calls.some((c) =>
          String(c[0]).includes('event=heartbeat_send_failed'),
        ),
      ).toBe(true);
      client.onModuleDestroy();
    });

    it('terminates zombie connection and reconnects after 2x heartbeat interval without pong/activity, but resets on pong', () => {
      const { client } = createClient({
        QMT_WS_HEARTBEAT_INTERVAL_MS: 1_000,
        QMT_WS_RECONNECT_DELAY_MS: 500,
      });
      client.onModuleInit();
      const ws1 = mockInstances[0];
      ws1.terminate.mockImplementation(() => {
        ws1.emit('close');
      });
      ws1.emit('open');

      jest.advanceTimersByTime(1_000);
      expect(ws1.send).toHaveBeenCalledTimes(1);
      jest.advanceTimersByTime(200);
      ws1.emit('pong');

      jest.advanceTimersByTime(800);
      expect(ws1.terminate).not.toHaveBeenCalled();
      expect(ws1.send).toHaveBeenCalledTimes(2);

      jest.advanceTimersByTime(2_000);
      expect(ws1.terminate).toHaveBeenCalledTimes(1);
      expect(
        warnSpy.mock.calls.some((c) =>
          String(c[0]).includes('event=heartbeat_timeout'),
        ),
      ).toBe(true);

      jest.advanceTimersByTime(500);
      expect(mockInstances).toHaveLength(2);
      client.onModuleDestroy();
    });
  });
});
