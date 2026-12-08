import { readFileSync } from 'node:fs';
import { ConfigService } from '@nestjs/config';
import type { CandleFinalizedTriggerV1 } from '@app/contracts';
import type { StrategyBar } from '@app/market-data';
import { DataSource, type SecurityType } from '@app/shared-data';
import { formatTradingDayString } from '@app/timezone';
import { CandleFinalizer } from '../../apps/mist/src/realtime/candle/candle-finalizer';
import { resolveCandleBucket } from '../../apps/mist/src/realtime/candle/candle-bucket.util';
import { OpenCandleAggregator } from '../../apps/mist/src/realtime/candle/open-candle-aggregator';
import { RealtimeMarketDataProductService } from '../../apps/mist/src/realtime/candle/realtime-market-data-product.service';
import {
  REALTIME_MARKET_REDIS_NAMESPACE,
  closedCandleKey,
  dueKey,
} from '../../apps/mist/src/realtime/realtime-redis.constants';
import {
  RealtimeSecurityAllowlistService,
  type RealtimeAllowlistEntry,
} from '../../apps/mist/src/realtime/realtime-security-allowlist.service';
import { RealtimeSnapshotIngressService } from '../../apps/mist/src/realtime/realtime-snapshot-ingress.service';
import type {
  CanonicalRealtimeSnapshot,
  RealtimeSource,
} from '../../apps/mist/src/realtime/realtime.types';
import type { CandleFinalizationHandoffPort } from '../../apps/mist/src/realtime/strategy-trigger/candle-finalization-handoff.port';
import { convertQmtNativeSnapshot } from '../../apps/mist/src/sources/qmt/realtime/native-snapshot.converter';
import { convertTdxNativeSnapshot } from '../../apps/mist/src/sources/tdx/realtime/native-snapshot.converter';

const DEFAULT_REPLAY_GRACE_MS = 5_000;
const DEFAULT_REPLAY_TERMINAL_GRACE_MS = 5_000;
const DUE_KEY_PREFIX = `${REALTIME_MARKET_REDIS_NAMESPACE}:day:`;
const DUE_KEY_SUFFIX = ':candle:1m:due';
const TDX_PRICE_KEYS = ['Now', 'now', 'Price', 'price'] as const;

function isDueZsetKey(key: string): boolean {
  return key.startsWith(DUE_KEY_PREFIX) && key.endsWith(DUE_KEY_SUFFIX);
}

/**
 * Single JSONL line schema emitted by `mist-datasource` `RealtimeFrameRecorder`
 * (`snapshots-{source}-{YYYYMMDD}.jsonl`).
 */
export interface ShadowRecordingJsonlRecord {
  readonly receivedAtMs: number;
  readonly source: RealtimeSource;
  readonly symbol?: string;
  readonly capturedAt: string;
  readonly native: Readonly<Record<string, unknown>>;
}

export interface ShadowRecordingExpandedFrame {
  readonly source: RealtimeSource;
  readonly providerSymbol: string;
  readonly capturedAt: string;
  readonly capturedAtMs: number;
  readonly receivedAtMs: number;
  readonly native: Record<string, unknown>;
}

export interface ShadowRecordingSymbolEntry {
  readonly source: RealtimeSource;
  readonly securityId: number;
  readonly formatCode: string;
  readonly securityType?: SecurityType;
}

export interface ShadowRecordingReplaySummary {
  readonly recordsParsed: number;
  readonly framesDispatched: number;
  readonly framesSkippedUnknownSymbol: number;
  readonly triggersEmitted: readonly CandleFinalizedTriggerV1[];
}

export interface ShadowRecordingReaderOptions {
  readonly allowlist?: RealtimeSecurityAllowlistService;
  readonly symbols?: readonly ShadowRecordingSymbolEntry[];
  readonly graceMs?: number;
  readonly terminalGraceMs?: number;
  /**
   * When true, `RealtimeMarketDataProductService.syncExpectedBuckets()` reads
   * the active allowlist to synthesize `no_snapshot` discarded triggers for
   * silent minutes. Default false for sparse multi-day replay.
   */
  readonly enableExpectedNoSnapshotSynthesis?: boolean;
  readonly onFinalizedTrigger?: (
    trigger: CandleFinalizedTriggerV1,
    sealedBar: StrategyBar | null,
  ) => void | Promise<void>;
}

/**
 * Deterministic virtual wall clock satisfying the `apps/mist` `Clock` contract
 * with zero system wall-clock calls.
 */
export class VirtualMistClock {
  private currentMs: number;

  constructor(initialMs = 0) {
    this.currentMs = initialMs;
  }

  getSpeed(): number {
    return 1;
  }

  now(): number {
    return this.currentMs;
  }

  nowDate(): Date {
    return new Date(this.currentMs);
  }

  setNow(epochMs: number): void {
    this.currentMs = epochMs;
  }

  advanceBy(deltaMs: number): void {
    this.currentMs += deltaMs;
  }
}

type RedisMutation = () => unknown;

/**
 * In-memory Redis test double implementing the exact HASH + ZSET + MULTI/EXEC
 * surface used by `RealtimeMarketDataProductService` and `CandleFinalizer`.
 */
export class FakeRealtimeRedis {
  readonly status = 'ready';
  private readonly hashes = new Map<string, Map<string, string>>();
  private readonly zsets = new Map<string, Map<string, number>>();
  private readonly expiries = new Map<string, number>();

  private getOrCreateHash(key: string): Map<string, string> {
    let map = this.hashes.get(key);
    if (!map) {
      map = new Map<string, string>();
      this.hashes.set(key, map);
    }
    return map;
  }

  private getOrCreateZset(key: string): Map<string, number> {
    let map = this.zsets.get(key);
    if (!map) {
      map = new Map<string, number>();
      this.zsets.set(key, map);
    }
    return map;
  }

  private applyHset(key: string, args: unknown[]): number {
    const hash = this.getOrCreateHash(key);
    let added = 0;
    if (args.length === 1 && typeof args[0] === 'object' && args[0] !== null) {
      for (const [field, val] of Object.entries(
        args[0] as Record<string, unknown>,
      )) {
        if (!hash.has(field)) added += 1;
        hash.set(field, String(val));
      }
      return added;
    }
    for (let i = 0; i + 1 < args.length; i += 2) {
      const field = String(args[i]);
      const val = String(args[i + 1]);
      if (!hash.has(field)) added += 1;
      hash.set(field, val);
    }
    return added;
  }

  private applyHdel(key: string, fields: unknown[]): number {
    const hash = this.hashes.get(key);
    if (!hash) return 0;
    let removed = 0;
    for (const field of fields) {
      if (hash.delete(String(field))) removed += 1;
    }
    return removed;
  }

  private applyZadd(key: string, score: number, member: string): number {
    const zset = this.getOrCreateZset(key);
    const isNew = !zset.has(member);
    zset.set(member, Number(score));
    return isNew ? 1 : 0;
  }

  private applyZrem(key: string, members: unknown[]): number {
    const zset = this.zsets.get(key);
    if (!zset) return 0;
    let removed = 0;
    for (const member of members) {
      if (zset.delete(String(member))) removed += 1;
    }
    return removed;
  }

  async hgetall(key: string): Promise<Record<string, string>> {
    const hash = this.hashes.get(key);
    if (!hash) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of hash) {
      out[k] = v;
    }
    return out;
  }

  async hget(key: string, field: string): Promise<string | null> {
    return this.hashes.get(key)?.get(field) ?? null;
  }

  async zrem(key: string, ...members: string[]): Promise<number> {
    return this.applyZrem(key, members);
  }

  async zrangebyscore(
    key: string,
    min: number | string,
    max: number | string,
    ...rest: unknown[]
  ): Promise<string[]> {
    const zset = this.zsets.get(key);
    if (!zset || zset.size === 0) return [];
    const minScore = min === '-inf' ? Number.NEGATIVE_INFINITY : Number(min);
    const maxScore = max === '+inf' ? Number.POSITIVE_INFINITY : Number(max);
    const matched = [...zset.entries()]
      .filter(([, score]) => score >= minScore && score <= maxScore)
      .sort((a, b) => (a[1] !== b[1] ? a[1] - b[1] : a[0].localeCompare(b[0])))
      .map(([member]) => member);

    if (
      rest.length >= 3 &&
      String(rest[0]).toUpperCase() === 'LIMIT' &&
      typeof rest[1] === 'number' &&
      typeof rest[2] === 'number'
    ) {
      const offset = Math.max(0, rest[1]);
      const count = Math.max(0, rest[2]);
      return matched.slice(offset, offset + count);
    }
    return matched;
  }

  multi() {
    const ops: RedisMutation[] = [];
    const pipeline = {
      hset: (key: string, ...args: unknown[]) => {
        ops.push(() => this.applyHset(key, args));
        return pipeline;
      },
      hdel: (key: string, ...fields: unknown[]) => {
        ops.push(() => this.applyHdel(key, fields));
        return pipeline;
      },
      zadd: (key: string, score: number, member: string) => {
        ops.push(() => this.applyZadd(key, score, member));
        return pipeline;
      },
      zrem: (key: string, ...members: unknown[]) => {
        ops.push(() => this.applyZrem(key, members));
        return pipeline;
      },
      expire: (key: string, ttlSeconds: number) => {
        ops.push(() => {
          this.expiries.set(key, ttlSeconds);
          return 1;
        });
        return pipeline;
      },
      expireat: (key: string, epochSeconds: number) => {
        ops.push(() => {
          this.expiries.set(key, epochSeconds);
          return 1;
        });
        return pipeline;
      },
      exec: async (): Promise<Array<[null, unknown]>> =>
        ops.map((op) => [null, op()]),
    };
    return pipeline;
  }

  /** Lowest pending due score across all trading days, or null when empty. */
  getNextDueScore(): number | null {
    let minScore: number | null = null;
    for (const [key, zset] of this.zsets) {
      if (!isDueZsetKey(key)) continue;
      for (const score of zset.values()) {
        if (minScore === null || score < minScore) {
          minScore = score;
        }
      }
    }
    return minScore;
  }

  countPendingDue(tradingDay?: string): number {
    if (tradingDay !== undefined) {
      return this.zsets.get(dueKey(tradingDay))?.size ?? 0;
    }
    let total = 0;
    for (const [key, zset] of this.zsets) {
      if (isDueZsetKey(key)) {
        total += zset.size;
      }
    }
    return total;
  }

  /**
   * Read a sealed 1m candle written by `CandleFinalizer` directly from the
   * canonical Redis hash key `mist:rt:candle:closed:{day}:{source}:{securityId}`.
   */
  readSealedBar(
    trigger: CandleFinalizedTriggerV1,
    securityCode: string,
  ): StrategyBar | null {
    if (trigger.outcome !== 'sealed') return null;
    const bucketStartMs = Date.parse(trigger.triggerTime);
    if (!Number.isFinite(bucketStartMs)) return null;
    const tradingDay = formatTradingDayString(bucketStartMs);
    const closedK = closedCandleKey(
      tradingDay,
      trigger.source,
      trigger.securityId,
    );
    const raw = this.hashes.get(closedK)?.get(String(bucketStartMs));
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    return {
      securityId: trigger.securityId,
      securityCode,
      source: trigger.source,
      period: 1,
      timestamp: new Date(bucketStartMs),
      open: requireFiniteNumber(parsed.o, 'o'),
      high: requireFiniteNumber(parsed.h, 'h'),
      low: requireFiniteNumber(parsed.l, 'l'),
      close: requireFiniteNumber(parsed.c, 'c'),
      volume: requireQuantityText(parsed.v),
      amount: requireQuantityText(parsed.a),
      type: 'complete',
    };
  }
}

function requireFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`sealed Redis candle field ${field} must be finite`);
  }
  return value;
}

function requireQuantityText(value: unknown): string | null {
  if (value === null || typeof value === 'string') return value;
  throw new TypeError('sealed Redis candle quantity must be string or null');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Parse a `snapshots-{source}-{YYYYMMDD}.jsonl` string into validated records
 * sorted deterministically by `capturedAt` ASC, then `receivedAtMs` ASC.
 */
export function parseShadowRecordingJsonl(
  content: string,
): readonly ShadowRecordingJsonlRecord[] {
  const indexed: Array<{
    readonly record: ShadowRecordingJsonlRecord;
    readonly capturedAtMs: number;
    readonly lineIndex: number;
  }> = [];

  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    const parsed: unknown = JSON.parse(trimmed);
    if (!isPlainRecord(parsed)) {
      throw new TypeError(
        `shadow recording line ${i + 1} must be a JSON object`,
      );
    }
    const source = parsed['source'];
    if (source !== 'qmt' && source !== 'tdx') {
      throw new TypeError(
        `shadow recording line ${i + 1} has unsupported source: ${String(source)}`,
      );
    }
    const receivedAtMs = parsed['receivedAtMs'];
    if (typeof receivedAtMs !== 'number' || !Number.isFinite(receivedAtMs)) {
      throw new TypeError(
        `shadow recording line ${i + 1} requires finite receivedAtMs`,
      );
    }
    const capturedAt = parsed['capturedAt'];
    if (typeof capturedAt !== 'string') {
      throw new TypeError(
        `shadow recording line ${i + 1} requires string capturedAt`,
      );
    }
    const capturedAtMs = Date.parse(capturedAt);
    if (!Number.isFinite(capturedAtMs)) {
      throw new TypeError(
        `shadow recording line ${i + 1} has invalid capturedAt: ${capturedAt}`,
      );
    }
    const native = parsed['native'];
    if (!isPlainRecord(native)) {
      throw new TypeError(
        `shadow recording line ${i + 1} requires object native payload`,
      );
    }
    const symbol =
      typeof parsed['symbol'] === 'string' && parsed['symbol'].trim().length > 0
        ? parsed['symbol'].trim()
        : undefined;

    indexed.push({
      record: Object.freeze({
        receivedAtMs,
        source,
        ...(symbol !== undefined ? { symbol } : {}),
        capturedAt,
        native,
      }),
      capturedAtMs,
      lineIndex: i,
    });
  }

  indexed.sort((a, b) => {
    if (a.capturedAtMs !== b.capturedAtMs) {
      return a.capturedAtMs - b.capturedAtMs;
    }
    if (a.record.receivedAtMs !== b.record.receivedAtMs) {
      return a.record.receivedAtMs - b.record.receivedAtMs;
    }
    return a.lineIndex - b.lineIndex;
  });

  return Object.freeze(indexed.map((item) => item.record));
}

/**
 * Expand one JSONL recording line into one or more per-symbol native frames:
 * - QMT lines carry no top-level `symbol` and store `{ [providerSymbol]: fields }` in `native`;
 * - TDX lines carry top-level `symbol` (or `native.Code`) with a single-symbol `native` dict.
 */
export function expandShadowRecordingRecord(
  record: ShadowRecordingJsonlRecord,
): readonly ShadowRecordingExpandedFrame[] {
  const capturedAtMs = Date.parse(record.capturedAt);
  if (!Number.isFinite(capturedAtMs)) {
    throw new TypeError(`invalid capturedAt timestamp: ${record.capturedAt}`);
  }

  if (record.source === 'qmt') {
    if (
      record.symbol !== undefined &&
      typeof record.native['lastPrice'] === 'number'
    ) {
      return [
        {
          source: 'qmt',
          providerSymbol: record.symbol,
          capturedAt: record.capturedAt,
          capturedAtMs,
          receivedAtMs: record.receivedAtMs,
          native: { ...record.native },
        },
      ];
    }
    const frames: ShadowRecordingExpandedFrame[] = [];
    const sortedSymbols = Object.keys(record.native).sort();
    for (const providerSymbol of sortedSymbols) {
      const fields = record.native[providerSymbol];
      if (!isPlainRecord(fields)) continue;
      frames.push({
        source: 'qmt',
        providerSymbol,
        capturedAt: record.capturedAt,
        capturedAtMs,
        receivedAtMs: record.receivedAtMs,
        native: { ...fields },
      });
    }
    return frames;
  }

  // TDX single-symbol line (top-level symbol or native.Code)
  const hasDirectTdxPrice = TDX_PRICE_KEYS.some(
    (key) => record.native[key] !== undefined,
  );
  const directSymbol =
    record.symbol ??
    (typeof record.native['Code'] === 'string' &&
    record.native['Code'].trim().length > 0
      ? record.native['Code'].trim()
      : undefined);

  if (directSymbol !== undefined && hasDirectTdxPrice) {
    return [
      {
        source: 'tdx',
        providerSymbol: directSymbol,
        capturedAt: record.capturedAt,
        capturedAtMs,
        receivedAtMs: record.receivedAtMs,
        native: { ...record.native },
      },
    ];
  }

  // Fallback for multi-symbol map TDX native wrapper
  const frames: ShadowRecordingExpandedFrame[] = [];
  const sortedSymbols = Object.keys(record.native).sort();
  for (const providerSymbol of sortedSymbols) {
    const fields = record.native[providerSymbol];
    if (!isPlainRecord(fields)) continue;
    frames.push({
      source: 'tdx',
      providerSymbol,
      capturedAt: record.capturedAt,
      capturedAtMs,
      receivedAtMs: record.receivedAtMs,
      native: { ...fields },
    });
  }
  return frames;
}

/**
 * Streams `shadow-recordings` JSONL frames (QMT + TDX) through the REAL
 * `apps/mist` conversion, ingress, open-candle aggregation, Redis sealing, and
 * `CandleFinalizationHandoffPort` pipeline under a deterministic virtual clock.
 */
export class ShadowRecordingJsonlReader {
  readonly clock: VirtualMistClock;
  readonly redis: FakeRealtimeRedis;
  readonly aggregator: OpenCandleAggregator;
  readonly finalizer: CandleFinalizer;
  readonly allowlist: RealtimeSecurityAllowlistService;
  readonly product: RealtimeMarketDataProductService;
  readonly ingress: RealtimeSnapshotIngressService;

  private readonly securityCodeById = new Map<number, string>();
  private readonly pendingTriggers: CandleFinalizedTriggerV1[] = [];
  private readonly allTriggers: CandleFinalizedTriggerV1[] = [];
  private readonly onFinalizedTrigger?: (
    trigger: CandleFinalizedTriggerV1,
    sealedBar: StrategyBar | null,
  ) => void | Promise<void>;

  constructor(options: ShadowRecordingReaderOptions = {}) {
    this.clock = new VirtualMistClock(0);
    this.redis = new FakeRealtimeRedis();
    this.aggregator = new OpenCandleAggregator();
    this.finalizer = new CandleFinalizer();
    this.onFinalizedTrigger = options.onFinalizedTrigger;

    this.allowlist =
      options.allowlist ??
      new RealtimeSecurityAllowlistService(
        new ConfigService({}),
        undefined as never,
      );

    if (options.symbols && options.symbols.length > 0) {
      const bySource = new Map<
        DataSource.TDX | DataSource.QMT,
        RealtimeAllowlistEntry[]
      >();
      for (const entry of options.symbols) {
        const ds = entry.source === 'tdx' ? DataSource.TDX : DataSource.QMT;
        const list = bySource.get(ds) ?? [];
        list.push({
          formatCode: entry.formatCode,
          securityId: entry.securityId,
          ...(entry.securityType !== undefined
            ? { securityType: entry.securityType }
            : {}),
        });
        bySource.set(ds, list);
        this.securityCodeById.set(entry.securityId, entry.formatCode);
      }
      for (const [ds, entries] of bySource) {
        this.allowlist.replaceAssigned(ds, entries);
        this.allowlist.replaceEffective(
          ds,
          entries.map((e) => e.formatCode),
        );
      }
    }

    // Index any entries already loaded into an externally supplied allowlist
    for (const ds of [DataSource.TDX, DataSource.QMT] as const) {
      for (const entry of this.allowlist.list(ds)) {
        this.securityCodeById.set(entry.securityId, entry.formatCode);
      }
    }

    const enableExpected = options.enableExpectedNoSnapshotSynthesis === true;
    const productAllowlistProxy = {
      list: (source: DataSource.TDX | DataSource.QMT) =>
        enableExpected ? this.allowlist.list(source) : [],
      resolve: (source: DataSource.TDX | DataSource.QMT, formatCode: string) =>
        this.allowlist.resolve(source, formatCode),
      resolveEffective: (
        source: DataSource.TDX | DataSource.QMT,
        formatCode: string,
      ) => this.allowlist.resolveEffective(source, formatCode),
    };

    const handoff: CandleFinalizationHandoffPort = {
      publish: async (trigger: CandleFinalizedTriggerV1) => {
        this.pendingTriggers.push(trigger);
      },
    };

    const redisServiceStub = {
      isAvailable: () => true,
      client: this.redis,
      disconnectOwned: () => undefined,
    };

    this.product = new RealtimeMarketDataProductService(
      new ConfigService({
        REALTIME_PRODUCTIZATION_MODE: 'on',
        REALTIME_CANDLE_GRACE_MS: options.graceMs ?? DEFAULT_REPLAY_GRACE_MS,
        REALTIME_CANDLE_TERMINAL_GRACE_MS:
          options.terminalGraceMs ?? DEFAULT_REPLAY_TERMINAL_GRACE_MS,
      }),
      this.clock as never,
      redisServiceStub as never,
      this.aggregator,
      this.finalizer,
      productAllowlistProxy as never,
      handoff,
    );
    this.ingress = new RealtimeSnapshotIngressService(this.product);
  }

  getAllEmittedTriggers(): readonly CandleFinalizedTriggerV1[] {
    return Object.freeze([...this.allTriggers]);
  }

  readSealedBarForTrigger(
    trigger: CandleFinalizedTriggerV1,
  ): StrategyBar | null {
    const code =
      this.securityCodeById.get(trigger.securityId) ??
      String(trigger.securityId);
    return this.redis.readSealedBar(trigger, code);
  }

  /** Replay one or more JSONL file paths (`snapshots-{source}-{YYYYMMDD}.jsonl`). */
  async replayFiles(
    filePaths: readonly string[],
  ): Promise<ShadowRecordingReplaySummary> {
    const texts = filePaths.map((p) => readFileSync(p, 'utf8'));
    return this.replayJsonl(texts);
  }

  /** Replay one or more raw JSONL strings (e.g. merged QMT + TDX recordings). */
  async replayJsonl(
    jsonlInputs: string | readonly string[],
  ): Promise<ShadowRecordingReplaySummary> {
    const list = Array.isArray(jsonlInputs) ? jsonlInputs : [jsonlInputs];
    const merged: ShadowRecordingJsonlRecord[] = [];
    for (const text of list) {
      merged.push(...parseShadowRecordingJsonl(text));
    }
    return this.replayRecords(merged);
  }

  /** Replay parsed records sorted strictly by `capturedAt` / `receivedAtMs`. */
  async replayRecords(
    records: readonly ShadowRecordingJsonlRecord[],
  ): Promise<ShadowRecordingReplaySummary> {
    const expanded: Array<{
      readonly frame: ShadowRecordingExpandedFrame;
      readonly order: number;
    }> = [];

    let order = 0;
    for (const record of records) {
      for (const frame of expandShadowRecordingRecord(record)) {
        expanded.push({ frame, order });
        order += 1;
      }
    }

    expanded.sort((a, b) => {
      if (a.frame.capturedAtMs !== b.frame.capturedAtMs) {
        return a.frame.capturedAtMs - b.frame.capturedAtMs;
      }
      if (a.frame.receivedAtMs !== b.frame.receivedAtMs) {
        return a.frame.receivedAtMs - b.frame.receivedAtMs;
      }
      return a.order - b.order;
    });

    let framesDispatched = 0;
    let framesSkippedUnknownSymbol = 0;
    const emittedThisRun: CandleFinalizedTriggerV1[] = [];

    for (const { frame } of expanded) {
      const ds = frame.source === 'tdx' ? DataSource.TDX : DataSource.QMT;
      const entry =
        this.allowlist.resolveEffective(ds, frame.providerSymbol) ??
        this.allowlist.resolve(ds, frame.providerSymbol);
      if (!entry) {
        framesSkippedUnknownSymbol += 1;
        continue;
      }
      this.securityCodeById.set(entry.securityId, entry.formatCode);

      const snapshot: CanonicalRealtimeSnapshot =
        frame.source === 'qmt'
          ? convertQmtNativeSnapshot({
              securityId: entry.securityId,
              providerSymbol: entry.formatCode,
              capturedAt: frame.capturedAt,
              native: frame.native,
            })
          : convertTdxNativeSnapshot({
              securityId: entry.securityId,
              providerSymbol: entry.formatCode,
              capturedAt: frame.capturedAt,
              native: frame.native,
            });

      const enriched: CanonicalRealtimeSnapshot =
        entry.securityType !== undefined
          ? { ...snapshot, securityType: entry.securityType }
          : snapshot;

      const eventTimeMs =
        enriched.eventTime !== null
          ? Date.parse(enriched.eventTime)
          : frame.capturedAtMs;
      const frameNowMs = Math.max(frame.capturedAtMs, eventTimeMs);

      // Flush any earlier due buckets whose grace deadline has already passed
      const sealedBefore = await this.flushDueUpTo(frameNowMs);
      emittedThisRun.push(...sealedBefore);

      // Position clock inside the frame's bucket so `acceptedAt` stays within grace
      const bucket =
        enriched.eventTime !== null
          ? resolveCandleBucket(enriched.eventTime)
          : null;
      const acceptedAtMs =
        bucket !== null ? Math.min(frameNowMs, bucket.bucketEndMs) : frameNowMs;
      this.clock.setNow(acceptedAtMs);

      this.ingress.handleSnapshot(enriched);
      await this.drainProductQueue();
      framesDispatched += 1;
    }

    const tailTriggers = await this.flushAllDueBuckets();
    emittedThisRun.push(...tailTriggers);

    return Object.freeze({
      recordsParsed: records.length,
      framesDispatched,
      framesSkippedUnknownSymbol,
      triggersEmitted: Object.freeze(emittedThisRun),
    });
  }

  /** Advance virtual clock through every due bucket with score <= `targetMs`. */
  async flushDueUpTo(
    targetMs: number,
  ): Promise<readonly CandleFinalizedTriggerV1[]> {
    const emitted: CandleFinalizedTriggerV1[] = [];
    while (true) {
      const nextDue = this.redis.getNextDueScore();
      if (nextDue === null || nextDue > targetMs) {
        break;
      }
      const pendingBefore = this.redis.countPendingDue();
      this.clock.setNow(nextDue);
      await this.invokeScanDue();
      await this.drainProductQueue();
      const batch = await this.dispatchPendingTriggers();
      emitted.push(...batch);
      const pendingAfter = this.redis.countPendingDue();
      const nextAfter = this.redis.getNextDueScore();
      if (pendingAfter >= pendingBefore && nextAfter === nextDue) {
        throw new Error(
          `ShadowRecordingJsonlReader due scanner made no progress at dueScore=${nextDue} (pending=${pendingAfter})`,
        );
      }
    }
    return emitted;
  }

  /** Advance virtual clock until every registered due bucket is finalized. */
  async flushAllDueBuckets(): Promise<readonly CandleFinalizedTriggerV1[]> {
    return this.flushDueUpTo(Number.POSITIVE_INFINITY);
  }

  private async invokeScanDue(): Promise<void> {
    const scanner = this.product as unknown as {
      scanDue(): Promise<void>;
    };
    await scanner.scanDue();
  }

  private async drainProductQueue(): Promise<void> {
    const holder = this.product as unknown as {
      queue: { drain(): Promise<void> };
    };
    while (this.product.runtimeObservation().queue.pendingGlobal > 0) {
      await holder.queue.drain();
    }
    // Allow microtasks from fire-and-forget publishFinalization to enqueue
    await Promise.resolve();
    await Promise.resolve();
  }

  private async dispatchPendingTriggers(): Promise<
    readonly CandleFinalizedTriggerV1[]
  > {
    if (this.pendingTriggers.length === 0) {
      return [];
    }
    const batch = this.pendingTriggers.splice(0, this.pendingTriggers.length);
    batch.sort((a, b) => {
      const timeDiff = Date.parse(a.triggerTime) - Date.parse(b.triggerTime);
      if (timeDiff !== 0) return timeDiff;
      if (a.securityId !== b.securityId) return a.securityId - b.securityId;
      return a.source.localeCompare(b.source);
    });

    for (const trigger of batch) {
      this.allTriggers.push(trigger);
      const sealedBar = this.readSealedBarForTrigger(trigger);
      if (this.onFinalizedTrigger) {
        await this.onFinalizedTrigger(trigger, sealedBar);
      }
    }
    return batch;
  }
}
