import { ConfigService } from '@nestjs/config';
import {
  CANDLE_FINALIZED_JOB_NAME,
  decodePortfolioAlertPayloadV1,
  PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
  PORTFOLIO_ALERT_CONTEXT_KEY,
} from '@app/contracts';
import type { ShadowStrategyCandidate } from '@app/signal';
import type { StrategyBar } from '@app/market-data';
import { DataSource, Period, StrategySignalKind } from '@app/shared-data';
import {
  compileStoredStrategyRule,
  ExternalFactorPluginLoader,
} from '@app/strategy';
import { normalizeSecurityCode } from '@app/utils';
import { QmtRealtimeClient } from '../../../mist/src/sources/qmt/realtime/realtime.client';
import { QmtRealtimeStore } from '../../../mist/src/sources/qmt/realtime/realtime.store';
import { TdxRealtimeClient } from '../../../mist/src/sources/tdx/realtime/realtime.client';
import { TdxRealtimeStore } from '../../../mist/src/sources/tdx/realtime/realtime.store';
import {
  REALTIME_LIVE_SNAPSHOT_FIXTURES,
  type RealtimeLiveSnapshotFixture,
} from '../../../mist/src/realtime/fixtures/realtime-live-snapshot.fixtures';
import { RealtimeSnapshotIngressService } from '../../../mist/src/realtime/realtime-snapshot-ingress.service';
import type { CanonicalRealtimeSnapshot } from '../../../mist/src/realtime/realtime.types';
import { resolveCandleBucket } from '../../../mist/src/realtime/candle/candle-bucket.util';
import { CandleFinalizer } from '../../../mist/src/realtime/candle/candle-finalizer';
import { OpenCandleAggregator } from '../../../mist/src/realtime/candle/open-candle-aggregator';
import { RealtimeMarketDataProductService } from '../../../mist/src/realtime/candle/realtime-market-data-product.service';
import { BullMqCandleFinalizationHandoffService } from '../../../mist/src/realtime/strategy-trigger/bullmq-candle-finalization-handoff.service';
import { HealthStateService } from '../health/health-state.service';
import type { SignalRegistrySnapshot } from '../signal-registry.types';
import { SignalRuntimeMutex } from '../signal-runtime-mutex.service';
import { CandleFinalizedJobProcessor } from './candle-finalized-job.processor';
import { RealtimePortfolioHostService, type SignalClock } from './portfolio';

interface RecordedCommand {
  readonly command: string;
  readonly arguments: unknown[];
}

describe.each(REALTIME_LIVE_SNAPSHOT_FIXTURES)(
  '$source captured snapshot vertical replay (apps/mist -> CandleFinalizedJobProcessor -> RealtimePortfolioHostService)',
  (fixture) => {
    beforeEach(() => {
      ExternalFactorPluginLoader.setDisabled(true);
    });

    afterEach(() => {
      ExternalFactorPluginLoader.resetConfiguration();
    });

    function runMistSealedStage() {
      const aggregator = new OpenCandleAggregator();
      const ingress = new RealtimeSnapshotIngressService({
        handleSnapshot(snapshot: CanonicalRealtimeSnapshot) {
          aggregator.applySnapshot(snapshot);
        },
      } as never);
      const client = makeClient(fixture, ingress);
      emit(client, readyFrame(fixture));
      emit(client, snapshotFrame(fixture));

      const bucket = resolveCandleBucket(fixture.expectedEventTime);
      expect(bucket).not.toBeNull();
      const redis = makeFakeRedis();
      const bullQueue = { add: jest.fn().mockResolvedValue(undefined) };
      const product = new RealtimeMarketDataProductService(
        new ConfigService({ REALTIME_PRODUCTIZATION_MODE: 'shadow' }),
        { now: () => bucket!.bucketEndMs } as never,
        { isAvailable: () => true } as never,
        aggregator,
        new CandleFinalizer(),
        { list: () => [] } as never,
        new BullMqCandleFinalizationHandoffService(bullQueue as never),
      );

      return { bucket: bucket!, redis, bullQueue, product };
    }

    function buildRegistrySnapshot(): SignalRegistrySnapshot {
      const rule = {
        field: 'k.close',
        operator: 'gt',
        value: fixture.expectedPrices.last - 0.01,
      };
      const flow = {
        id: 'guard_legacy_rule',
        type: 'GUARD' as const,
        name: '存量规则门禁',
        pluginId: 'plugin.legacy.rule-dsl',
        params: {
          plan: compileStoredStrategyRule(rule, 'entry'),
        },
        requiredAction: 'BUY' as const,
        onPass: {
          id: 'term_pass',
          type: 'TERMINAL' as const,
          action: 'BUY' as const,
          signalTag: 'LEGACY_DSL',
          reason: 'matched',
        },
        onFail: {
          id: 'term_fail',
          type: 'TERMINAL' as const,
          action: 'ABORT' as const,
          reason: 'unmatched',
        },
      };
      return Object.freeze({
        generation: 1,
        definitions: new Map([
          [
            101,
            Object.freeze({
              definitionId: 101,
              versionId: 201,
              signalKind: StrategySignalKind.ENTRY,
              targetUniverse: Object.freeze([fixture.providerSymbol]),
              securityIds: new Set([fixture.securityId]),
              periods: Object.freeze([Period.ONE_MIN]),
              sources: Object.freeze([
                fixture.source === 'tdx' ? DataSource.TDX : DataSource.QMT,
              ]),
              executionPlan: Object.freeze({
                kind: 'decision_flow' as const,
                flow,
                signalKind: StrategySignalKind.ENTRY,
                requiredBarCount: 1,
                contextRequirements: Object.freeze({}),
                sourceKind: 'rule_dsl' as const,
              }),
              ruleSnapshot: Object.freeze(rule),
            }),
          ],
        ]),
      });
    }

    function makeSecurityRepo() {
      const code = normalizeSecurityCode(fixture.providerSymbol);
      return {
        find: jest.fn().mockResolvedValue([
          {
            id: fixture.securityId,
            code,
            name: `Fixture-${fixture.source}`,
          },
        ]),
      };
    }

    it('runs snapshot -> sealed 1m -> CandleFinalizedJobProcessor -> RealtimePortfolioHostService in shadow mode with audit log and 0 DB writes', async () => {
      const { bucket, redis, bullQueue, product } = runMistSealedStage();
      await processDue(
        product,
        redis,
        bucket.tradingDay,
        fixture.securityId,
        fixture.source,
        bucket.bucketStartMs,
        bucket.bucketEndMs,
      );
      await Promise.resolve();

      expect(bullQueue.add).toHaveBeenCalledTimes(1);
      const [jobName, payload] = bullQueue.add.mock.calls[0] as [
        string,
        Record<string, unknown>,
      ];
      expect(jobName).toBe(CANDLE_FINALIZED_JOB_NAME);

      const bar = closedRecordToBar(
        redis.commands,
        fixture,
        bucket.bucketStartMs,
      );
      const clock: SignalClock = {
        now: () => new Date(fixture.expectedEventTime),
      };
      const host = new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'shadow',
          REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 1_000_000,
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        }),
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeSecurityRepo() as never,
        undefined,
        undefined,
        clock,
      );
      const auditSpy = jest
        .spyOn(
          (host as unknown as { logger: { log: jest.Mock } }).logger,
          'log',
        )
        .mockImplementation(() => undefined);
      await host.assembleFromRegistry(buildRegistrySnapshot());

      const persistence = {
        persist: jest.fn(),
        publishGroupedDeliveries: jest.fn(),
      };
      const processor = new CandleFinalizedJobProcessor(
        {
          resolveRealtimeObservation: jest
            .fn()
            .mockResolvedValue({ outcome: 'sealed', bar }),
        },
        host,
        () => clock.now(),
        30_000,
        'shadow',
        persistence,
      );

      const result = await processor.process(jobName, payload);

      expect(result.outcome).toBe('completed');
      expect(result.candidates).toEqual([]);
      expect(persistence.persist).not.toHaveBeenCalled();
      expect(persistence.publishGroupedDeliveries).not.toHaveBeenCalled();
      expect(host.getStats()?.stepCount).toBe(1);
      expect(auditSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'portfolio_shadow_step',
          mode: 'shadow',
          stepCount: 1,
        }),
        expect.any(String),
      );
    });

    it('runs snapshot -> sealed 1m -> CandleFinalizedJobProcessor -> RealtimePortfolioHostService in on mode and emits PortfolioAlertPayloadV1 candidate', async () => {
      const { bucket, redis, bullQueue, product } = runMistSealedStage();
      await processDue(
        product,
        redis,
        bucket.tradingDay,
        fixture.securityId,
        fixture.source,
        bucket.bucketStartMs,
        bucket.bucketEndMs,
      );
      await Promise.resolve();

      const [jobName, payload] = bullQueue.add.mock.calls[0] as [
        string,
        Record<string, unknown>,
      ];
      const bar = closedRecordToBar(
        redis.commands,
        fixture,
        bucket.bucketStartMs,
      );
      const clock: SignalClock = {
        now: () => new Date(fixture.expectedEventTime),
      };
      const persistence = {
        persist: jest.fn(async (candidate) => ({
          outcome: 'created' as const,
          alertEventId: 901,
          candidate,
        })),
        persistBatch: jest.fn(
          async (candidates: readonly ShadowStrategyCandidate[]) =>
            candidates.map((candidate, idx) => ({
              outcome: 'created' as const,
              alertEventId: 901 + idx,
              candidate,
            })),
        ),
        publishGroupedDeliveries: jest.fn(async () => undefined),
      };
      const host = new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'on',
          REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 1_000_000,
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        }),
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeSecurityRepo() as never,
        undefined,
        persistence,
        clock,
      );
      await host.assembleFromRegistry(buildRegistrySnapshot());

      const processor = new CandleFinalizedJobProcessor(
        {
          resolveRealtimeObservation: jest
            .fn()
            .mockResolvedValue({ outcome: 'sealed', bar }),
        },
        host,
        () => clock.now(),
        30_000,
        'on',
        persistence,
      );

      const result = await processor.process(jobName, payload);

      expect(result.outcome).toBe('completed');
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0]).toMatchObject({
        definitionId: 101,
        versionId: 201,
        securityId: fixture.securityId,
        source: fixture.source,
        period: 1,
        signalKind: 'entry',
        signalTime: new Date(bucket.bucketStartMs),
        triggerPrice: fixture.expectedPrices.last,
        barType: 'complete',
      });
      const decoded = decodePortfolioAlertPayloadV1(
        result.candidates[0].contextSnapshot[PORTFOLIO_ALERT_CONTEXT_KEY],
      );
      expect(decoded).not.toBeNull();
      expect(decoded!.eventCategory).toBe(PORTFOLIO_ALERT_CATEGORY_BUY_INTENT);
      expect(persistence.persist).toHaveBeenCalledTimes(1);
      expect(persistence.publishGroupedDeliveries).toHaveBeenCalledTimes(1);
    });
  },
);

async function processDue(
  product: RealtimeMarketDataProductService,
  redis: ReturnType<typeof makeFakeRedis>,
  tradingDay: string,
  securityId: number,
  source: 'tdx' | 'qmt',
  bucketStartMs: number,
  now: number,
): Promise<void> {
  const member = `${securityId}:${source}:${bucketStartMs}`;
  const process = (
    product as unknown as {
      processDueMember(
        client: unknown,
        day: string,
        dueMember: string,
        decoded: {
          securityId: number;
          source: 'tdx' | 'qmt';
          bucketStartMs: number;
        },
        nowMs: number,
      ): Promise<void>;
    }
  ).processDueMember.bind(product);
  await process(
    redis as never,
    tradingDay,
    member,
    { securityId, source, bucketStartMs },
    now,
  );
}

function closedRecordToBar(
  commands: readonly RecordedCommand[],
  fixture: RealtimeLiveSnapshotFixture,
  bucketStartMs: number,
): StrategyBar {
  const write = commands.find(
    ({ command, arguments: args }) =>
      command === 'hset' && args[1] === String(bucketStartMs),
  );
  if (!write || typeof write.arguments[2] !== 'string') {
    throw new Error('sealed Redis record was not written');
  }
  const record = JSON.parse(write.arguments[2]) as Record<string, unknown>;
  return {
    securityId: fixture.securityId,
    securityCode: fixture.providerSymbol,
    source: fixture.source,
    period: 1,
    timestamp: new Date(bucketStartMs),
    open: requireNumber(record.o),
    high: requireNumber(record.h),
    low: requireNumber(record.l),
    close: requireNumber(record.c),
    volume: requireQuantity(record.v),
    amount: requireQuantity(record.a),
    type: 'complete',
  };
}

function requireNumber(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError('sealed OHLC must be finite');
  }
  return value;
}

function requireQuantity(value: unknown): string | null {
  if (value === null || typeof value === 'string') return value;
  throw new TypeError('sealed quantity must be string or null');
}

function makeFakeRedis() {
  const commands: RecordedCommand[] = [];
  const chain: Record<string, jest.Mock> = {};
  for (const command of ['hset', 'hdel', 'zrem', 'expire', 'expireat']) {
    chain[command] = jest.fn((...arguments_: unknown[]) => {
      commands.push({ command, arguments: arguments_ });
      return chain;
    });
  }
  chain.exec = jest.fn(async () => []);
  return {
    commands,
    hgetall: jest.fn().mockResolvedValue({}),
    zrem: jest.fn().mockResolvedValue(1),
    multi: jest.fn(() => chain),
  };
}

function makeClient(
  fixture: RealtimeLiveSnapshotFixture,
  ingress: RealtimeSnapshotIngressService,
): TdxRealtimeClient | QmtRealtimeClient {
  const resolve = (candidate: string) =>
    candidate === fixture.providerSymbol
      ? {
          formatCode: fixture.providerSymbol,
          securityId: fixture.securityId,
        }
      : null;
  const allowlist = {
    resolve,
    resolveEffective: resolve,
    entriesList: [
      {
        formatCode: fixture.providerSymbol,
        securityId: fixture.securityId,
      },
    ],
  };
  return fixture.source === 'tdx'
    ? new TdxRealtimeClient(
        new ConfigService({ TDX_BASE_URL: 'http://127.0.0.1:9001' }),
        new TdxRealtimeStore(),
        allowlist as never,
        undefined,
        ingress,
      )
    : new QmtRealtimeClient(
        new ConfigService({ QMT_BASE_URL: 'http://127.0.0.1:9002' }),
        new QmtRealtimeStore(),
        allowlist as never,
        Date.now,
        ingress,
      );
}

function readyFrame(fixture: RealtimeLiveSnapshotFixture) {
  return {
    type: 'realtime.ready',
    provider: fixture.source,
    timestamp: fixture.capturedAt,
    data: {
      mode: 'builtin',
      schemaVersion: 2,
      source: fixture.source.toUpperCase(),
      quality: 'latest-state',
      ...(fixture.source === 'qmt'
        ? { leaderClientId: 'offline-shadow-replay', active: [] }
        : {}),
    },
  };
}

function snapshotFrame(fixture: RealtimeLiveSnapshotFixture) {
  return {
    type: 'realtime.native_snapshot',
    provider: fixture.source,
    timestamp: fixture.capturedAt,
    data: {
      schemaVersion: 2,
      capturedAt: fixture.capturedAt,
      native: { [fixture.providerSymbol]: fixture.native },
    },
  };
}

function emit(client: object, message: Record<string, unknown>): void {
  (client as { handleMessage(raw: string): void }).handleMessage(
    JSON.stringify(message),
  );
}
