import { Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from '@app/shared-data';
import { isMockMode } from '@app/config';
import { isProviderSymbol, toErrorMessage } from '@app/utils';
import { SpanStatusCode } from '@opentelemetry/api';
import WebSocket from 'ws';
import {
  CONTROL_REQUEST_TYPES,
  CONTROL_RESPONSE_TYPES,
  DEFAULT_SUBSCRIPTION_CONTROL_TIMEOUT_MS,
  DEFAULT_WS_HEARTBEAT_INTERVAL_MS,
  DEFAULT_WS_RECONNECT_DELAY_MS,
  REALTIME_DEBUG_NATIVE_KEYS_LIMIT,
  WS_MAX_PAYLOAD_BYTES,
  WS_PER_MESSAGE_DEFLATE,
} from '../sources/constants';
import { RealtimeSubscriptionRuntimeRegistry } from '../realtime-subscriptions/realtime-subscription-runtime.registry';
import { withCandleSpan } from './observability/tracer';
import {
  decodeRealtimeNativeMapMessage,
  isRecord,
  parseRealtimeMessage,
  RealtimeNativeMapDecodeError,
} from './realtime-native-map.decoder';
import { RealtimeAllowlistEntry } from './realtime-security-allowlist.service';
import { RealtimeSnapshotIngressService } from './realtime-snapshot-ingress.service';
import { BaseRealtimeStore } from './realtime-state.store';
import {
  RealtimeSubscriptionControl,
  SubscriptionControlFailure,
  SubscriptionControlResult,
} from './realtime-subscription-control';
import { CanonicalRealtimeSnapshot, RealtimeSource } from './realtime.types';

type ControlRequest =
  | {
      type: typeof CONTROL_REQUEST_TYPES.SYNC_SUBSCRIPTIONS;
      symbols: string[];
    }
  | { type: typeof CONTROL_REQUEST_TYPES.SUBSCRIBE; symbol: string }
  | { type: typeof CONTROL_REQUEST_TYPES.UNSUBSCRIBE; symbol: string }
  | { type: typeof CONTROL_REQUEST_TYPES.GET_SUBSCRIPTIONS };
type ControlResponseType =
  (typeof CONTROL_RESPONSE_TYPES)[keyof typeof CONTROL_RESPONSE_TYPES];

interface PendingControl {
  expectedType: ControlResponseType;
  symbol: string | null;
  resolve: (value: SubscriptionControlResult) => void;
  timeout: ReturnType<typeof setTimeout>;
}

interface RealtimeAllowlistAccessor {
  resolve(formatCode: string): RealtimeAllowlistEntry | null;
  resolveEffective(formatCode: string): RealtimeAllowlistEntry | null;
  readonly entriesList: readonly RealtimeAllowlistEntry[];
}

interface RealtimeWsProviderSpec {
  readonly dataSource: DataSource.TDX | DataSource.QMT;
  readonly provider: RealtimeSource;
  readonly codePrefix: 'TDX' | 'QMT';
  readonly defaultBaseUrl: string;
  readonly defaultClientId: string;
  readonly readyDataKeys: readonly string[];
  readonly debugNativeFields: readonly [string, string, string];
  readonly convertSnapshot: (input: {
    securityId: number;
    providerSymbol: string;
    capturedAt: string;
    native: Record<string, unknown>;
  }) => CanonicalRealtimeSnapshot;
}

export abstract class BaseRealtimeWsClient
  implements OnModuleInit, OnModuleDestroy, RealtimeSubscriptionControl
{
  private readonly logger = new Logger(this.constructor.name);
  private readonly wsUrl: string;
  private readonly reconnectDelayMs: number;
  private readonly controlTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private ws: WebSocket | null = null;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private shuttingDown = false;
  private transportReady = false;
  private pendingControl: PendingControl | null = null;
  private connectionId = 0;
  private lastMessageAt: string | null = null;
  private lastActivityAtMs = 0;

  protected constructor(
    config: ConfigService,
    private readonly store: BaseRealtimeStore,
    private readonly allowlist: RealtimeAllowlistAccessor,
    private readonly providerSpec: RealtimeWsProviderSpec,
    private readonly ingress?: RealtimeSnapshotIngressService,
    private readonly subscriptionRuntime?: RealtimeSubscriptionRuntimeRegistry,
  ) {
    const prefix = providerSpec.codePrefix;
    const baseUrl =
      config.get<string>(`${prefix}_BASE_URL`) ?? providerSpec.defaultBaseUrl;
    const clientId =
      config.get<string>(`${prefix}_WS_CLIENT_ID`) ??
      providerSpec.defaultClientId;
    this.wsUrl = `${baseUrl.replace(/^http/, 'ws')}/ws/realtime/${providerSpec.provider}/${clientId}`;
    this.reconnectDelayMs = config.get<number>(
      `${prefix}_WS_RECONNECT_DELAY_MS`,
      DEFAULT_WS_RECONNECT_DELAY_MS,
    );
    this.controlTimeoutMs = config.get<number>(
      `${prefix}_SUBSCRIPTION_CONTROL_TIMEOUT_MS`,
      DEFAULT_SUBSCRIPTION_CONTROL_TIMEOUT_MS,
    );
    this.heartbeatIntervalMs = config.get<number>(
      `${prefix}_WS_HEARTBEAT_INTERVAL_MS`,
      DEFAULT_WS_HEARTBEAT_INTERVAL_MS,
    );
  }

  onModuleInit(): void {
    this.subscriptionRuntime?.registerControl(
      this.providerSpec.dataSource,
      this,
    );
    this.connect();
  }

  onModuleDestroy(): void {
    this.shuttingDown = true;
    this.transportReady = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    this.settleDisconnected();
    this.subscriptionRuntime?.unregisterControl(
      this.providerSpec.dataSource,
      this,
    );
    this.ws?.close();
  }

  syncSubscriptions(
    symbols: readonly string[],
  ): Promise<SubscriptionControlResult> {
    const normalized = [...new Set(symbols.map(normalizeSymbol))].sort();
    const unauthorized = normalized.find(
      (symbol) => this.allowlist.resolve(symbol) === null,
    );
    if (unauthorized) {
      return Promise.resolve(
        localFailure(
          unauthorized,
          `${this.providerSpec.codePrefix}_SUBSCRIPTION_SYMBOL_NOT_AUTHORIZED`,
        ),
      );
    }
    return this.executeSubscriptionControl(
      {
        type: CONTROL_REQUEST_TYPES.SYNC_SUBSCRIPTIONS,
        symbols: normalized,
      },
      CONTROL_RESPONSE_TYPES.SUBSCRIPTIONS_SYNCED,
      null,
    );
  }

  subscribe(symbol: string): Promise<SubscriptionControlResult> {
    const normalized = normalizeSymbol(symbol);
    if (this.allowlist.resolve(normalized) === null) {
      return Promise.resolve(
        localFailure(
          normalized,
          `${this.providerSpec.codePrefix}_SUBSCRIPTION_SYMBOL_NOT_AUTHORIZED`,
        ),
      );
    }
    return this.executeSubscriptionControl(
      { type: CONTROL_REQUEST_TYPES.SUBSCRIBE, symbol: normalized },
      CONTROL_RESPONSE_TYPES.SUBSCRIBED,
      normalized,
    );
  }

  unsubscribe(symbol: string): Promise<SubscriptionControlResult> {
    const normalized = normalizeSymbol(symbol);
    if (this.allowlist.resolve(normalized) === null) {
      return Promise.resolve(
        localFailure(
          normalized,
          `${this.providerSpec.codePrefix}_SUBSCRIPTION_SYMBOL_NOT_AUTHORIZED`,
        ),
      );
    }
    return this.executeSubscriptionControl(
      { type: CONTROL_REQUEST_TYPES.UNSUBSCRIBE, symbol: normalized },
      CONTROL_RESPONSE_TYPES.UNSUBSCRIBED,
      normalized,
    );
  }

  getSubscriptions(): Promise<SubscriptionControlResult> {
    return this.executeSubscriptionControl(
      { type: CONTROL_REQUEST_TYPES.GET_SUBSCRIPTIONS },
      CONTROL_RESPONSE_TYPES.SUBSCRIPTIONS,
      null,
    );
  }

  private executeSubscriptionControl(
    request: ControlRequest,
    expectedType: ControlResponseType,
    symbol: string | null,
  ): Promise<SubscriptionControlResult> {
    const prefix = this.providerSpec.codePrefix;
    if (!this.transportReady || this.ws?.readyState !== WebSocket.OPEN) {
      return Promise.resolve(
        localFailure(symbol, `${prefix}_SUBSCRIPTION_CONTROL_NOT_READY`),
      );
    }
    if (this.pendingControl) {
      return Promise.resolve(
        localFailure(symbol, `${prefix}_SUBSCRIPTION_CONTROL_BUSY`),
      );
    }
    return new Promise((resolve) => {
      const timeout = setTimeout(() => {
        if (this.pendingControl?.resolve !== resolve) return;
        this.pendingControl = null;
        resolve(localFailure(symbol, `${prefix}_SUBSCRIPTION_CONTROL_TIMEOUT`));
      }, this.controlTimeoutMs);
      this.pendingControl = { expectedType, symbol, resolve, timeout };
      try {
        this.ws?.send(JSON.stringify(request));
      } catch (error) {
        this.logger.warn(`ws send failed error=${toErrorMessage(error)}`);
        clearTimeout(timeout);
        this.pendingControl = null;
        resolve(
          localFailure(symbol, `${prefix}_SUBSCRIPTION_CONTROL_SEND_FAILED`),
        );
      }
    });
  }

  private connect(): void {
    if (this.shuttingDown) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    const previousWs = this.ws;
    this.transportReady = false;
    const connectionId = ++this.connectionId;
    const { provider, codePrefix, dataSource } = this.providerSpec;
    this.logger.log(
      `${provider} realtime ws event=connecting connectionId=${connectionId} wsUrl=${this.wsUrl}`,
    );
    const ws = new WebSocket(this.wsUrl, {
      maxPayload: WS_MAX_PAYLOAD_BYTES,
      perMessageDeflate: WS_PER_MESSAGE_DEFLATE,
    });
    this.ws = ws;
    if (previousWs) {
      try {
        if (typeof previousWs.terminate === 'function') {
          previousWs.terminate();
        } else {
          previousWs.close();
        }
      } catch {
        // Ignore cleanup errors on superseded socket.
      }
    }
    const isCurrent = (): boolean =>
      ws === this.ws && connectionId === this.connectionId;

    ws.on('open', () => {
      if (!isCurrent()) return;
      this.transportReady = false;
      this.lastActivityAtMs = Date.now();
      this.logger.log(
        `${provider} realtime ws event=connected connectionId=${connectionId}`,
      );
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
      }
      const heartbeatTimeoutMs = this.heartbeatIntervalMs * 2;
      this.heartbeatTimer = setInterval(() => {
        if (!isCurrent() || this.shuttingDown) return;
        const idleMs = Date.now() - this.lastActivityAtMs;
        if (idleMs >= heartbeatTimeoutMs) {
          this.logger.warn(
            `${provider} realtime ws event=heartbeat_timeout connectionId=${connectionId} idleMs=${idleMs} timeoutMs=${heartbeatTimeoutMs}`,
          );
          if (this.heartbeatTimer) {
            clearInterval(this.heartbeatTimer);
            this.heartbeatTimer = null;
          }
          try {
            if (typeof ws.terminate === 'function') {
              ws.terminate();
            } else {
              ws.close();
            }
          } catch (error) {
            this.logger.warn(
              `${provider} realtime ws event=heartbeat_terminate_failed connectionId=${connectionId} errorMessage=${toErrorMessage(error)}`,
            );
          }
          return;
        }
        if (ws.readyState === WebSocket.OPEN) {
          try {
            ws.send(JSON.stringify({ type: 'ping' }));
          } catch (error) {
            this.logger.warn(
              `${provider} realtime ws event=heartbeat_send_failed connectionId=${connectionId} errorMessage=${toErrorMessage(error)}`,
            );
          }
        }
      }, this.heartbeatIntervalMs);
    });
    ws.on('message', (data: WebSocket.RawData) => {
      if (!isCurrent()) return;
      this.lastActivityAtMs = Date.now();
      this.lastMessageAt = new Date().toISOString();
      this.handleMessage(data.toString());
    });
    ws.on('pong', () => {
      if (!isCurrent()) return;
      this.lastActivityAtMs = Date.now();
    });
    ws.on('error', (error) => {
      if (!isCurrent()) return;
      this.logger.error(
        `${provider} realtime ws event=error connectionId=${connectionId} errorMessage=${error.message} lastMessageAt=${this.lastMessageAt ?? '-'}`,
      );
      this.store.setError(`${codePrefix}_REALTIME_WS_ERROR`, error.message);
    });
    ws.on('close', () => {
      if (!isCurrent()) return;
      this.ws = null;
      this.transportReady = false;
      if (this.shuttingDown) {
        this.logger.log(
          `${provider} realtime ws event=disconnected connectionId=${connectionId} lastMessageAt=${this.lastMessageAt ?? '-'} willReconnect=false`,
        );
      } else {
        this.logger.warn(
          `${provider} realtime ws event=disconnected connectionId=${connectionId} lastMessageAt=${this.lastMessageAt ?? '-'} willReconnect=true`,
        );
      }
      this.subscriptionRuntime?.observeDisconnected(dataSource, connectionId);
      this.store.markDisconnected();
      this.settleDisconnected();
      if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
      if (!this.shuttingDown) {
        this.logger.log(
          `${provider} realtime ws event=reconnecting connectionId=${connectionId} reconnectDelayMs=${this.reconnectDelayMs}`,
        );
        this.reconnectTimer = setTimeout(() => {
          this.reconnectTimer = null;
          this.connect();
        }, this.reconnectDelayMs);
      }
    });
  }

  private handleMessage(raw: string): void {
    let message: Record<string, unknown>;
    try {
      message = parseRealtimeMessage(raw);
    } catch (error) {
      this.store.recordReject(
        'decodeError',
        null,
        error instanceof Error
          ? error.message
          : `${this.providerSpec.codePrefix}_REALTIME_WS_DECODE_ERROR`,
      );
      return;
    }
    if (message['type'] === 'realtime.ready') {
      this.handleReady(message);
      return;
    }
    if (isControlResponseType(message['type'])) {
      this.handleControlResponse(message);
      return;
    }
    if (message['type'] === 'realtime.native_snapshot') {
      this.handleSnapshot(message);
    }
  }

  private handleReady(message: Record<string, unknown>): void {
    const data = message['data'];
    const { provider, codePrefix, readyDataKeys, dataSource } =
      this.providerSpec;
    if (
      message['provider'] !== provider ||
      !isRecord(data) ||
      data['mode'] !== 'builtin' ||
      data['schemaVersion'] !== 2 ||
      data['source'] !== codePrefix ||
      data['quality'] !== 'latest-state' ||
      !hasExactKeys(data, readyDataKeys)
    ) {
      const reason = `${codePrefix}_REALTIME_READY_CONTRACT_MISMATCH`;
      this.logger.warn(
        `${provider} realtime ws event=ready_rejected connectionId=${this.connectionId} reason=${reason}`,
      );
      this.store.recordReject('contractMismatch', null, reason);
      return;
    }
    this.transportReady = true;
    this.logger.log(
      `${provider} realtime ws event=ready connectionId=${this.connectionId}`,
    );
    this.store.markConnected();
    this.store.clearError();
    this.subscriptionRuntime?.observeAcceptedReady(
      dataSource,
      this.connectionId,
    );
    if (isMockMode()) {
      // No coordinator module in mock mode; drive real subscriptions directly
      // from the env allowlist once the transport is ready.
      void this.syncSubscriptions(
        this.allowlist.entriesList.map((entry) => entry.formatCode),
      );
    }
  }

  private handleSnapshot(message: Record<string, unknown>): void {
    const { provider, codePrefix, debugNativeFields, convertSnapshot } =
      this.providerSpec;
    withCandleSpan('candle.snapshot.process', (span) => {
      span.setAttribute('source', provider);
      const reject = (reason: string, symbol: string | null) => {
        span.addEvent('rejected', { reason });
        span.setStatus({ code: SpanStatusCode.ERROR, message: reason });
        this.logger.warn(
          `candle reject reason=${reason} symbol=${symbol ?? '-'}`,
        );
      };
      if (!this.transportReady) {
        reject('transport_not_ready', null);
        this.store.recordReject(
          'validationError',
          null,
          `${codePrefix}_REALTIME_READY_REQUIRED`,
        );
        return;
      }
      let decoded;
      try {
        decoded = decodeRealtimeNativeMapMessage(message, provider);
      } catch (error) {
        const reason =
          error instanceof RealtimeNativeMapDecodeError
            ? 'contract_mismatch'
            : 'decode_error';
        reject(reason, null);
        this.store.recordReject(
          error instanceof RealtimeNativeMapDecodeError
            ? 'contractMismatch'
            : 'decodeError',
          null,
          error instanceof Error
            ? error.message
            : `${codePrefix}_REALTIME_FRAME_INVALID`,
        );
        return;
      }
      const [asOfKey, volumeKey, amountKey] = debugNativeFields;
      let rejectedCount = 0;
      for (const [providerSymbol, value] of Object.entries(
        decoded.data.native,
      )) {
        span.setAttribute('symbol', providerSymbol);
        span.setAttribute('capturedAt', decoded.data.capturedAt);
        if (!isProviderSymbol(providerSymbol) || !isRecord(value)) {
          rejectedCount += 1;
          reject('symbol_invalid', providerSymbol);
          this.store.recordReject(
            'validationError',
            providerSymbol,
            `${codePrefix}_REALTIME_NATIVE_INVALID`,
          );
          continue;
        }
        const allowlistEntry = this.allowlist.resolveEffective(providerSymbol);
        if (!allowlistEntry) {
          rejectedCount += 1;
          reject('not_authorized', providerSymbol);
          this.store.recordReject(
            'symbolNotAuthorized',
            providerSymbol,
            `${codePrefix}_REALTIME_SYMBOL_NOT_AUTHORIZED`,
          );
          continue;
        }
        try {
          const snapshot = convertSnapshot({
            securityId: allowlistEntry.securityId,
            providerSymbol,
            capturedAt: decoded.data.capturedAt,
            native: value,
          });
          if (Logger.isLevelEnabled('debug')) {
            const nativeRecord = isRecord(value) ? value : {};
            const nativeKeys = Object.keys(nativeRecord)
              .sort()
              .slice(0, REALTIME_DEBUG_NATIVE_KEYS_LIMIT)
              .join(',');
            this.logger.debug(
              `candle ingest start source=${provider} symbol=${providerSymbol} capturedAt=${decoded.data.capturedAt} nativeKeys=${nativeKeys} asOf=${nativeField(nativeRecord[asOfKey])} volume=${nativeField(nativeRecord[volumeKey])} amount=${nativeField(nativeRecord[amountKey])}`,
            );
          }
          this.ingress?.handleSnapshot(snapshot);
          this.store.recordAccepted(decoded.data.capturedAt);
        } catch (error) {
          rejectedCount += 1;
          this.logger.warn(
            `converter error source=${provider} symbol=${providerSymbol} error=${toErrorMessage(error)}`,
          );
          reject('converter_error', providerSymbol);
          this.store.recordReject(
            'converterError',
            providerSymbol,
            `${codePrefix}_REALTIME_CONVERTER_FAILED`,
          );
          continue;
        }
      }
      if (rejectedCount === 0) {
        span.setStatus({ code: SpanStatusCode.OK });
      }
    });
  }

  private handleControlResponse(message: Record<string, unknown>): void {
    const pending = this.pendingControl;
    const { provider, codePrefix } = this.providerSpec;
    if (
      !pending ||
      !hasExactKeys(message, CONTROL_RESPONSE_OUTER_KEYS) ||
      message['provider'] !== provider ||
      message['type'] !== pending.expectedType ||
      !isRfc3339(message['timestamp']) ||
      !isRecord(message['data'])
    ) {
      this.store.recordReject(
        'controlResponseRejected',
        null,
        `${codePrefix}_SUBSCRIPTION_CONTROL_RESPONSE_REJECTED`,
      );
      return;
    }
    const result = decodeControlResult(message['data']);
    if (!result) {
      this.store.recordReject(
        'controlResponseRejected',
        pending.symbol,
        `${codePrefix}_SUBSCRIPTION_CONTROL_RESPONSE_INVALID`,
      );
      return;
    }
    clearTimeout(pending.timeout);
    this.pendingControl = null;
    pending.resolve(result);
  }

  private settleDisconnected(): void {
    const pending = this.pendingControl;
    if (!pending) return;
    clearTimeout(pending.timeout);
    this.pendingControl = null;
    pending.resolve(
      localFailure(
        pending.symbol,
        `${this.providerSpec.codePrefix}_SUBSCRIPTION_CONTROL_DISCONNECTED`,
      ),
    );
  }
}

function decodeControlResult(
  data: Record<string, unknown>,
): SubscriptionControlResult | null {
  const keys = Object.keys(data);
  if (keys.length !== 1) return null;
  if (keys[0] === 'success') return { success: data['success'] };
  if (keys[0] !== 'failure' || !isRecord(data['failure'])) return null;
  const failure = data['failure'];
  const failureKeys = Object.keys(failure);
  if (
    (failureKeys.length !== 2 && failureKeys.length !== 3) ||
    !failureKeys.every((key) =>
      ['symbol', 'reason', 'subscriptionState'].includes(key),
    ) ||
    (typeof failure['symbol'] !== 'string' && failure['symbol'] !== null) ||
    typeof failure['reason'] !== 'string' ||
    (failureKeys.length === 3 &&
      failure['subscriptionState'] !== 'subscribed' &&
      failure['subscriptionState'] !== 'unknown')
  ) {
    return null;
  }
  return { failure: failure as unknown as SubscriptionControlFailure };
}

function isControlResponseType(value: unknown): value is ControlResponseType {
  return (
    typeof value === 'string' &&
    Object.values(CONTROL_RESPONSE_TYPES).includes(value as ControlResponseType)
  );
}

function normalizeSymbol(value: string): string {
  return value.trim().toUpperCase();
}

function localFailure(
  symbol: string | null,
  reason: string,
): SubscriptionControlResult {
  return { failure: { symbol, reason } };
}

const CONTROL_RESPONSE_OUTER_KEYS = [
  'type',
  'provider',
  'data',
  'timestamp',
] as const;
const RFC3339_PATTERN =
  /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

function nativeField(value: unknown): string {
  return value === undefined || value === null ? '-' : String(value);
}

function hasExactKeys(
  value: Record<string, unknown>,
  expected: readonly string[],
): boolean {
  const keys = Object.keys(value);
  return (
    keys.length === expected.length &&
    keys.every((key) => expected.includes(key))
  );
}

function isRfc3339(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    RFC3339_PATTERN.test(value) &&
    Number.isFinite(Date.parse(value))
  );
}
