import { ConfigService } from '@nestjs/config';
import {
  CANDLE_FINALIZED_JOB_NAME,
  type AlertDeliveryChannel,
  type AlertDeliveryChannelJobV2,
  type AlertDeliveryFanoutJobV2,
  type AlertDeliveryGroupDescriptor,
  type CandleFinalizedTriggerV1,
} from '@app/contracts';
import type {
  StrategyBar,
  StrategyRealtimeMarketDataPort,
  StrategyTrigger,
} from '@app/market-data';
import {
  PassThroughEventOptimizer,
  PriorityCappedAllocator,
  SlotCappedCtaOptimizer,
  runDecisionFlowPortfolioBacktest,
  seriesLookupKey,
  type BrokerFillRecord,
  type BrokerRejectionRecord,
  type BrokerSecurityMetadata,
  type ContextBlackboardEvaluator,
  type DailyNavPointLi,
  type PortfolioLedgerSnapshot,
  type RealtimeRuntimeStats,
  type RiskLockoutRule,
  type StrategyPanelPlanConfig,
  type StrategyPanelRunOutput,
} from '@app/portfolio-engine';
import {
  Security,
  StrategyAlertDelivery,
  StrategyAlertEvent,
  StrategyAlertStatus,
  StrategyDefinition,
  StrategySignal,
  VirtualFillEventEntity,
  type SecurityType,
} from '@app/shared-data';
import { formatShanghaiDateString } from '@app/timezone';
import {
  InMemoryFactorPluginRegistry,
  RealtimePeriodBuilder,
  TRADING_LAYER_DEFAULTS,
  availabilityKey,
  ensureStandardPluginsRegistered,
  yuanToLi,
} from '@app/strategy';
import { FindOperator } from 'typeorm';
import type { RealtimeSource } from '../../apps/mist/src/realtime/realtime.types';
import type { RealtimeSecurityAllowlistService } from '../../apps/mist/src/realtime/realtime-security-allowlist.service';
import { BarkChannelAdapter } from '../../apps/notification/src/channels/bark.channel-adapter';
import { FeishuChannelAdapter } from '../../apps/notification/src/channels/feishu.channel-adapter';
import type { NotificationHttpTransport } from '../../apps/notification/src/channels/notification-http-transport';
import { AlertChannelDeliveryService } from '../../apps/notification/src/delivery/alert-channel-delivery.service';
import { AlertFanoutService } from '../../apps/notification/src/delivery/alert-fanout.service';
import type { NotificationClock } from '../../apps/notification/src/delivery/notification-clock';
import { NotificationDeliveryCounters } from '../../apps/notification/src/delivery/notification-delivery-counters';
import { PendingAlertDeliverySweepService } from '../../apps/notification/src/delivery/pending-alert-delivery-sweep.service';
import { VirtualFillLogService } from '../../apps/notification/src/trading/virtual-fill-log.service';
import { HealthStateService } from '../../apps/signal/src/health/health-state.service';
import { CandleFinalizedJobProcessor } from '../../apps/signal/src/realtime/candle-finalized-job.processor';
import { LiveStrategyPersistenceService } from '../../apps/signal/src/realtime/live-strategy-persistence.service';
import type { StrategyAlertDeliveryHandoffPort } from '../../apps/signal/src/realtime/notification/strategy-alert-delivery-handoff.port';
import {
  RealtimePortfolioHostService,
  buildPortfolioStrategyId,
} from '../../apps/signal/src/realtime/portfolio/realtime-portfolio-host.service';
import type { SignalClock } from '../../apps/signal/src/realtime/portfolio/signal-clock';
import type {
  SignalRegistryDefinition,
  SignalRegistrySnapshot,
} from '../../apps/signal/src/signal-registry.types';
import { SignalRuntimeMutex } from '../../apps/signal/src/signal-runtime-mutex.service';
import {
  ShadowRecordingJsonlReader,
  type ShadowRecordingJsonlRecord,
  type ShadowRecordingReplaySummary,
  type ShadowRecordingSymbolEntry,
} from './shadow-recording-jsonl-reader';
import {
  synthesizeShadowRecordingRecords,
  type DaySeriesCumulativeState,
  type MinuteOhlcSpec,
} from './shadow-recording-e2e.fixtures';

const DEFAULT_SEED_CAPITAL_YUAN = 1_000_000;
const DEFAULT_SLIPPAGE_RATIO = 0.0005;
const DEFAULT_MAX_DELIVERY_ATTEMPTS = 5;
const DEFAULT_LOCKOUT_RULE: RiskLockoutRule = Object.freeze({
  kind: 'SAME_DAY_ONLY',
  reason: 'same_day_exit_lockout',
});
const FEISHU_REPLAY_WEBHOOK =
  'https://open.feishu.replay.test/open-apis/bot/v2/hook/trade';
const FEISHU_REPLAY_SECRET = 'replay-feishu-trade-secret';
const BARK_REPLAY_SERVER_URL = 'https://bark.replay.test';
const BARK_REPLAY_DEVICE_KEY = 'replay-bark-device-key';

export interface ReplaySecuritySpec {
  readonly id: number;
  readonly code: string;
  readonly name: string;
  readonly source: RealtimeSource;
  readonly securityType?: SecurityType;
}

export interface ReplayStrategyDefinitionMeta {
  readonly id: number;
  readonly name: string;
}

export interface CapturedNotificationHttpRequest {
  readonly channel: 'feishu' | 'bark' | 'unknown';
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly rawBody: string;
  readonly parsedBody: Readonly<Record<string, unknown>>;
  readonly responseStatus: number;
  readonly timestampMs: number;
}

/**
 * Zero-network Spy `NotificationHttpTransport` wired into both
 * `FeishuChannelAdapter` and `BarkChannelAdapter`.
 */
export class SpyNotificationHttpTransport implements NotificationHttpTransport {
  readonly requests: CapturedNotificationHttpRequest[] = [];
  private readonly faultStatusByChannel = new Map<'feishu' | 'bark', number>();

  constructor(private readonly clock: NotificationClock) {}

  /** Inject an HTTP error status (e.g. 503) for a channel, or pass null to restore HTTP 200. */
  setChannelFaultStatus(
    channel: 'feishu' | 'bark',
    status: number | null,
  ): void {
    if (status === null) {
      this.faultStatusByChannel.delete(channel);
    } else {
      this.faultStatusByChannel.set(channel, status);
    }
  }

  async fetch(input: string, init?: RequestInit): Promise<Response> {
    const channel: 'feishu' | 'bark' | 'unknown' = input.includes('feishu')
      ? 'feishu'
      : input.includes('bark')
        ? 'bark'
        : 'unknown';
    const rawBody = typeof init?.body === 'string' ? init.body : '';
    let parsedBody: Record<string, unknown> = {};
    try {
      parsedBody = rawBody
        ? (JSON.parse(rawBody) as Record<string, unknown>)
        : {};
    } catch {
      parsedBody = {};
    }
    const headers: Record<string, string> = {};
    if (init?.headers && !Array.isArray(init.headers)) {
      for (const [k, v] of Object.entries(
        init.headers as Record<string, string>,
      )) {
        headers[k] = String(v);
      }
    }

    const injectedFault =
      channel === 'feishu' || channel === 'bark'
        ? this.faultStatusByChannel.get(channel)
        : undefined;
    const responseStatus = injectedFault ?? 200;
    const responseBody =
      responseStatus !== 200
        ? { message: `Injected HTTP ${responseStatus}` }
        : channel === 'feishu'
          ? { StatusCode: 0, StatusMessage: 'ok' }
          : { code: 200, message: 'success' };

    this.requests.push(
      Object.freeze({
        channel,
        url: input,
        method: init?.method ?? 'GET',
        headers: Object.freeze(headers),
        rawBody,
        parsedBody: Object.freeze(parsedBody),
        responseStatus,
        timestampMs: this.clock.now().getTime(),
      }),
    );

    return {
      ok: responseStatus >= 200 && responseStatus < 300,
      status: responseStatus,
      json: async () => responseBody,
      body: { cancel: async () => undefined },
    } as unknown as Response;
  }

  getFeishuRequests(): readonly CapturedNotificationHttpRequest[] {
    return this.requests.filter((r) => r.channel === 'feishu');
  }

  getBarkRequests(): readonly CapturedNotificationHttpRequest[] {
    return this.requests.filter((r) => r.channel === 'bark');
  }
}

function makeUniqueError(constraintName: string): Error {
  const err = new Error(
    `Duplicate entry for key '${constraintName}'`,
  ) as Error & {
    code: string;
    errno: number;
    driverError: { code: string; errno: number; sqlMessage: string };
  };
  err.code = 'ER_DUP_ENTRY';
  err.errno = 1062;
  err.driverError = {
    code: 'ER_DUP_ENTRY',
    errno: 1062,
    sqlMessage: `Duplicate entry for key '${constraintName}'`,
  };
  return err;
}

function matchesCondition(actual: unknown, expected: unknown): boolean {
  if (expected instanceof FindOperator) {
    if (expected.type === 'in' && Array.isArray(expected.value)) {
      return (expected.value as unknown[]).includes(actual);
    }
    return actual === expected.value;
  }
  if (
    expected !== null &&
    typeof expected === 'object' &&
    '_type' in (expected as Record<string, unknown>) &&
    (expected as { _type: string })._type === 'in'
  ) {
    const vals = (expected as { _value: unknown[] })._value;
    return Array.isArray(vals) && vals.includes(actual);
  }
  return actual === expected;
}

function matchesWhere<T extends object>(
  row: T,
  where?: Record<string, unknown> | readonly Record<string, unknown>[],
): boolean {
  if (!where) return true;
  if (Array.isArray(where)) {
    return where.some((clause) => matchesWhere(row, clause));
  }
  for (const [key, expected] of Object.entries(where)) {
    const actual = (row as Record<string, unknown>)[key];
    if (!matchesCondition(actual, expected)) {
      return false;
    }
  }
  return true;
}

/**
 * Shared in-memory repository double bridging `apps/signal`
 * (`LiveStrategyPersistenceService`) and `apps/notification`
 * (`AlertFanoutService`, `AlertChannelDeliveryService`, `VirtualFillLogService`).
 */
export class InMemoryAlertDatabase {
  signals: StrategySignal[] = [];
  alertEvents: StrategyAlertEvent[] = [];
  deliveries: StrategyAlertDelivery[] = [];
  virtualFills: VirtualFillEventEntity[] = [];
  securities: Security[] = [];
  strategyDefinitions: StrategyDefinition[] = [];

  private nextSignalId = 1;
  private nextAlertEventId = 1;
  private nextDeliveryId = 1;
  private nextVirtualFillId = 1;

  constructor(
    private readonly clock: NotificationClock,
    securities: readonly ReplaySecuritySpec[],
    definitions: readonly ReplayStrategyDefinitionMeta[],
  ) {
    for (const sec of securities) {
      const entity = new Security();
      entity.id = sec.id;
      entity.code = sec.code;
      entity.name = sec.name;
      this.securities.push(entity);
    }
    for (const def of definitions) {
      const entity = new StrategyDefinition();
      entity.id = def.id;
      entity.name = def.name;
      this.strategyDefinitions.push(entity);
    }
  }

  /** TypeORM DataSource double supporting transactions + SAVEPOINT rollback. */
  createDataSourceDouble() {
    return {
      transaction: async <T>(
        runInTransaction: (manager: unknown) => Promise<T>,
      ): Promise<T> => {
        const snapshotSignals = [...this.signals];
        const snapshotAlerts = [...this.alertEvents];
        const snapshotVirtualFills = [...this.virtualFills];
        const savepoints = new Map<
          string,
          { signalsLen: number; alertsLen: number; virtualFillsLen: number }
        >();

        const manager = {
          query: async (sql: string) => {
            const trimmed = sql.trim();
            if (trimmed.startsWith('SAVEPOINT ')) {
              const name = trimmed.slice('SAVEPOINT '.length).trim();
              savepoints.set(name, {
                signalsLen: this.signals.length,
                alertsLen: this.alertEvents.length,
                virtualFillsLen: this.virtualFills.length,
              });
            } else if (trimmed.startsWith('ROLLBACK TO SAVEPOINT ')) {
              const name = trimmed
                .slice('ROLLBACK TO SAVEPOINT '.length)
                .trim();
              const sp = savepoints.get(name);
              if (sp) {
                this.signals.length = sp.signalsLen;
                this.alertEvents.length = sp.alertsLen;
                this.virtualFills.length = sp.virtualFillsLen;
              }
            } else if (trimmed.startsWith('RELEASE SAVEPOINT ')) {
              const name = trimmed.slice('RELEASE SAVEPOINT '.length).trim();
              savepoints.delete(name);
            }
            return [];
          },
          create: <E extends object>(
            EntityClass: new () => E,
            plain: Partial<E>,
          ): E => Object.assign(new EntityClass(), plain),
          save: async <E extends object>(
            EntityClass: new () => E,
            entity: E,
          ): Promise<E> => {
            if (EntityClass === (StrategySignal as unknown)) {
              const sig = entity as unknown as StrategySignal;
              sig.id = this.nextSignalId++;
              sig.createdAt = this.clock.now();
              this.signals.push(sig);
              return entity;
            }
            if (EntityClass === (StrategyAlertEvent as unknown)) {
              const alert = entity as unknown as StrategyAlertEvent;
              if (
                this.alertEvents.some(
                  (existing) => existing.dedupeKey === alert.dedupeKey,
                )
              ) {
                throw makeUniqueError('uq_strategy_alert_events_dedupe_key');
              }
              alert.id = this.nextAlertEventId++;
              alert.createdAt = this.clock.now();
              this.alertEvents.push(alert);
              return entity;
            }
            if (EntityClass === (VirtualFillEventEntity as unknown)) {
              const vfe = entity as unknown as VirtualFillEventEntity;
              if (
                !this.virtualFills.some(
                  (existing) => existing.alertEventId === vfe.alertEventId,
                )
              ) {
                vfe.id = String(this.nextVirtualFillId++);
                vfe.createdAt = this.clock.now();
                this.virtualFills.push(vfe);
              }
              return entity;
            }
            throw new Error(`Unsupported entity class in replay DB double`);
          },
        };

        try {
          return await runInTransaction(manager);
        } catch (error) {
          this.signals = snapshotSignals;
          this.alertEvents = snapshotAlerts;
          this.virtualFills = snapshotVirtualFills;
          throw error;
        }
      },
    };
  }

  createSecurityRepository() {
    return {
      find: async (opts?: {
        where?: Record<string, unknown> | readonly Record<string, unknown>[];
      }) => this.securities.filter((row) => matchesWhere(row, opts?.where)),
    };
  }

  createStrategyDefinitionRepository() {
    return {
      find: async (opts?: {
        where?: Record<string, unknown> | readonly Record<string, unknown>[];
      }) =>
        this.strategyDefinitions.filter((row) =>
          matchesWhere(row, opts?.where),
        ),
    };
  }

  createStrategySignalRepository() {
    return {
      find: async (opts?: {
        where?: Record<string, unknown> | readonly Record<string, unknown>[];
      }) => this.signals.filter((row) => matchesWhere(row, opts?.where)),
    };
  }

  createAlertEventRepository() {
    return {
      find: async (opts?: {
        where?: Record<string, unknown> | readonly Record<string, unknown>[];
      }) => this.alertEvents.filter((row) => matchesWhere(row, opts?.where)),
      update: async (
        criteria: number | Record<string, unknown>,
        patch: Partial<StrategyAlertEvent>,
      ) => {
        for (const row of this.alertEvents) {
          const matched =
            typeof criteria === 'number'
              ? row.id === criteria
              : matchesWhere(row, criteria);
          if (matched) {
            Object.assign(row, patch);
          }
        }
      },
      createQueryBuilder: () => {
        let missingDeliveryOnly = false;
        let statusFilter: StrategyAlertStatus | undefined;
        let cutoffFilter: Date | undefined;
        let limitVal = 100;
        const qb = {
          leftJoin: () => qb,
          where: (_expr: string, params?: Record<string, unknown>) => {
            if (params?.status) {
              statusFilter = params.status as StrategyAlertStatus;
            }
            return qb;
          },
          andWhere: (expr: string, params?: Record<string, unknown>) => {
            if (expr.includes('IS NULL')) {
              missingDeliveryOnly = true;
            }
            if (params?.cutoff instanceof Date) {
              cutoffFilter = params.cutoff;
            }
            return qb;
          },
          orderBy: () => qb,
          limit: (n: number) => {
            limitVal = n;
            return qb;
          },
          getMany: async () =>
            this.alertEvents
              .filter((ev) => {
                if (statusFilter && ev.status !== statusFilter) return false;
                if (
                  cutoffFilter &&
                  ev.createdAt.getTime() > cutoffFilter.getTime()
                ) {
                  return false;
                }
                if (missingDeliveryOnly) {
                  const hasDelivery = this.deliveries.some(
                    (d) => d.strategyAlertEventId === ev.id,
                  );
                  if (hasDelivery) return false;
                }
                return true;
              })
              .sort((a, b) => a.id - b.id)
              .slice(0, limitVal),
        };
        return qb;
      },
    };
  }

  createAlertDeliveryRepository() {
    return {
      find: async (opts?: {
        where?: Record<string, unknown> | readonly Record<string, unknown>[];
      }) => this.deliveries.filter((row) => matchesWhere(row, opts?.where)),
      save: async (
        payload:
          | Partial<StrategyAlertDelivery>
          | readonly Partial<StrategyAlertDelivery>[],
      ) => {
        const items = Array.isArray(payload) ? payload : [payload];
        const saved: StrategyAlertDelivery[] = [];
        for (const item of items) {
          const duplicate = this.deliveries.some(
            (existing) =>
              existing.strategyAlertEventId === item.strategyAlertEventId &&
              existing.channel === item.channel,
          );
          if (duplicate) {
            throw makeUniqueError('uq_strategy_alert_deliveries_event_channel');
          }
          const entity = Object.assign(new StrategyAlertDelivery(), item, {
            id: this.nextDeliveryId++,
          });
          this.deliveries.push(entity);
          saved.push(entity);
        }
        return Array.isArray(payload) ? saved : saved[0];
      },
      update: async (
        criteria: number | Record<string, unknown>,
        patch: Partial<StrategyAlertDelivery>,
      ) => {
        for (const row of this.deliveries) {
          const matched =
            typeof criteria === 'number'
              ? row.id === criteria
              : matchesWhere(row, criteria);
          if (matched) {
            Object.assign(row, patch);
          }
        }
      },
    };
  }

  createVirtualFillRepository() {
    return {
      insert: async (payload: Partial<VirtualFillEventEntity>) => {
        if (
          this.virtualFills.some(
            (existing) => existing.alertEventId === payload.alertEventId,
          )
        ) {
          throw makeUniqueError('uq_virtual_fill_events_alert_event_id');
        }
        const entity = Object.assign(new VirtualFillEventEntity(), payload, {
          id: String(this.nextVirtualFillId++),
        });
        this.virtualFills.push(entity);
      },
      find: async (opts?: {
        where?: Record<string, unknown> | readonly Record<string, unknown>[];
      }) =>
        this.virtualFills
          .filter((row) => matchesWhere(row, opts?.where))
          .sort((a, b) => Number(a.id) - Number(b.id)),
    };
  }
}

export interface EndToEndReplayHarnessOptions {
  readonly securities: readonly ReplaySecuritySpec[];
  readonly definitions: readonly SignalRegistryDefinition[];
  readonly definitionNames?: Readonly<Record<number, string>>;
  readonly seedCapitalYuan?: number;
  readonly allowlist?: RealtimeSecurityAllowlistService;
  readonly contextEvaluatorsOverride?: readonly ContextBlackboardEvaluator[];
  readonly graceMs?: number;
  readonly terminalGraceMs?: number;
}

export interface EndToEndReplayAssertionView {
  readonly ledgerSnapshot: PortfolioLedgerSnapshot;
  readonly fills: readonly BrokerFillRecord[];
  readonly rejections: readonly BrokerRejectionRecord[];
  readonly dailyNav: readonly DailyNavPointLi[];
  readonly stats: RealtimeRuntimeStats;
  readonly emittedTriggers: readonly CandleFinalizedTriggerV1[];
  readonly signals: readonly StrategySignal[];
  readonly alertEvents: readonly StrategyAlertEvent[];
  readonly alertDeliveries: readonly StrategyAlertDelivery[];
  readonly virtualFills: readonly VirtualFillEventEntity[];
  readonly feishuRequests: readonly CapturedNotificationHttpRequest[];
  readonly barkRequests: readonly CapturedNotificationHttpRequest[];
  readonly allHttpRequests: readonly CapturedNotificationHttpRequest[];
  readonly aggregatedBarsBySecurityAndPeriod: ReadonlyMap<
    string,
    readonly StrategyBar[]
  >;
}

/**
 * Full-stack cross-service in-process E2E replay harness:
 *
 * `Mock 1m / shadow-recordings JSONL`
 *  -> `apps/mist` (Converter + Ingress + OpenCandleAggregator + CandleFinalizer + FakeRedis)
 *  -> `apps/signal` (CandleFinalizedJobProcessor + RealtimePortfolioHostService [mode=on, flushGraceMs=0] + LiveStrategyPersistenceService)
 *  -> `apps/notification` (AlertFanoutService -> AlertChannelDeliveryService -> FeishuChannelAdapter + BarkChannelAdapter [SpyNotificationHttpTransport])
 */
export class EndToEndRealtimeReplayHarness {
  readonly reader: ShadowRecordingJsonlReader;
  readonly db: InMemoryAlertDatabase;
  readonly httpTransport: SpyNotificationHttpTransport;
  readonly portfolioHost: RealtimePortfolioHostService;
  readonly processor: CandleFinalizedJobProcessor;
  readonly persistence: LiveStrategyPersistenceService;
  readonly fanoutService: AlertFanoutService;
  readonly channelDeliveryService: AlertChannelDeliveryService;
  readonly feishuAdapter: FeishuChannelAdapter;
  readonly barkAdapter: BarkChannelAdapter;
  readonly sweepService: PendingAlertDeliverySweepService;
  readonly healthState: HealthStateService;
  readonly runtimeMutex: SignalRuntimeMutex;

  private readonly seedCapitalYuan: number;
  private readonly registrySnapshot: SignalRegistrySnapshot;
  private readonly securitiesById = new Map<number, ReplaySecuritySpec>();
  private readonly securityMetadata: Record<string, BrokerSecurityMetadata> =
    {};
  private readonly mirrorPeriodBuilders = new Map<
    string,
    RealtimePeriodBuilder
  >();
  private readonly collectedBars = new Map<string, StrategyBar[]>();
  private readonly collectedBarKeys = new Set<string>();
  private readonly cumulativeStateByDaySeries = new Map<
    string,
    DaySeriesCumulativeState
  >();
  private readonly externalContextEvaluators?: readonly ContextBlackboardEvaluator[];
  private signalClockNow: Date = new Date('2026-01-01T09:30:00.000+08:00');
  private notificationClockNow: Date = new Date(
    '2026-01-01T09:30:00.000+08:00',
  );

  private constructor(options: EndToEndReplayHarnessOptions) {
    this.seedCapitalYuan = options.seedCapitalYuan ?? DEFAULT_SEED_CAPITAL_YUAN;
    this.externalContextEvaluators = options.contextEvaluatorsOverride;
    this.registrySnapshot = Object.freeze({
      generation: 1,
      definitions: new Map(
        options.definitions.map((def) => [def.definitionId, def]),
      ),
    });

    for (const sec of options.securities) {
      this.securitiesById.set(sec.id, sec);
      this.securityMetadata[sec.code] = { name: sec.name };
    }

    const signalClock: SignalClock = {
      now: () => new Date(this.signalClockNow.getTime()),
    };
    const notificationClock: NotificationClock = {
      now: () => new Date(this.notificationClockNow.getTime()),
    };

    const defMetaList: ReplayStrategyDefinitionMeta[] = options.definitions.map(
      (def) => ({
        id: def.definitionId,
        name:
          options.definitionNames?.[def.definitionId] ??
          `ReplayStrategy-${def.definitionId}`,
      }),
    );

    this.db = new InMemoryAlertDatabase(
      notificationClock,
      options.securities,
      defMetaList,
    );
    this.httpTransport = new SpyNotificationHttpTransport(notificationClock);

    // 1. apps/notification: real Feishu & Bark adapters + AlertFanout + AlertChannelDelivery
    const notifConfig = new ConfigService({
      FEISHU_TRADE_WEBHOOK_URL: FEISHU_REPLAY_WEBHOOK,
      FEISHU_TRADE_SECRET: FEISHU_REPLAY_SECRET,
      BARK_ENABLED: true,
      BARK_SERVER_URL: BARK_REPLAY_SERVER_URL,
      BARK_DEVICE_KEY: BARK_REPLAY_DEVICE_KEY,
    });
    this.feishuAdapter = new FeishuChannelAdapter(
      notifConfig,
      'NOTIFICATION_FEISHU_WEBHOOK',
      'NOTIFICATION_FEISHU_SECRET',
      {
        nowSeconds: () => Math.floor(notificationClock.now().getTime() / 1_000),
      },
      this.httpTransport,
    );
    this.barkAdapter = new BarkChannelAdapter(notifConfig, this.httpTransport);
    const adapters = [this.feishuAdapter, this.barkAdapter] as const;

    const pendingChannelJobs: AlertDeliveryChannelJobV2[] = [];
    const deliveryQueueDouble = {
      enqueueFanout: async (
        group: AlertDeliveryGroupDescriptor,
        alertEventIds: readonly number[],
      ) => {
        await this.dispatchFanoutAndChannels(
          { contractVersion: 2, group, alertEventIds: [...alertEventIds] },
          pendingChannelJobs,
        );
      },
      enqueueSweepFanout: async (
        group: AlertDeliveryGroupDescriptor,
        alertEventIds: readonly number[],
      ) => {
        await this.dispatchFanoutAndChannels(
          { contractVersion: 2, group, alertEventIds: [...alertEventIds] },
          pendingChannelJobs,
        );
      },
      enqueueChannel: async (
        group: AlertDeliveryGroupDescriptor,
        alertEventIds: readonly number[],
        channel: AlertDeliveryChannel,
      ) => {
        pendingChannelJobs.push({
          contractVersion: 2,
          group,
          channel,
          alertEventIds: [...alertEventIds],
        });
      },
      enqueueChannelRetry: async (
        group: AlertDeliveryGroupDescriptor,
        alertEventIds: readonly number[],
        channel: AlertDeliveryChannel,
      ) => {
        pendingChannelJobs.push({
          contractVersion: 2,
          group,
          channel,
          alertEventIds: [...alertEventIds],
        });
      },
    };

    const alertEventRepo = this.db.createAlertEventRepository();
    const signalRepo = this.db.createStrategySignalRepository();
    const securityRepo = this.db.createSecurityRepository();
    const deliveryRepo = this.db.createAlertDeliveryRepository();
    const definitionRepo = this.db.createStrategyDefinitionRepository();
    const virtualFillRepo = this.db.createVirtualFillRepository();

    this.fanoutService = new AlertFanoutService(
      alertEventRepo as never,
      deliveryRepo as never,
      adapters,
      deliveryQueueDouble as never,
    );
    const fillLogService = new VirtualFillLogService(virtualFillRepo as never);
    this.channelDeliveryService = new AlertChannelDeliveryService(
      alertEventRepo as never,
      signalRepo as never,
      securityRepo as never,
      deliveryRepo as never,
      definitionRepo as never,
      adapters,
      new NotificationDeliveryCounters(),
      fillLogService,
      notificationClock,
    );
    this.sweepService = new PendingAlertDeliverySweepService(
      alertEventRepo as never,
      signalRepo as never,
      deliveryQueueDouble as never,
      notificationClock,
      deliveryRepo as never,
      adapters,
    );

    // 2. apps/signal: LiveStrategyPersistenceService -> AlertFanoutService handoff
    const deliveryHandoff: StrategyAlertDeliveryHandoffPort = {
      publishGroup: async (group, alertEventIds) => {
        await this.dispatchFanoutAndChannels(
          { contractVersion: 2, group, alertEventIds: [...alertEventIds] },
          pendingChannelJobs,
        );
      },
    };
    this.persistence = new LiveStrategyPersistenceService(
      this.db.createDataSourceDouble() as never,
      deliveryHandoff,
    );

    this.runtimeMutex = new SignalRuntimeMutex();
    this.healthState = new HealthStateService();
    const signalConfig = new ConfigService({
      REALTIME_STRATEGY_MODE: 'on',
      REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: this.seedCapitalYuan,
      REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
    });
    this.portfolioHost = new RealtimePortfolioHostService(
      signalConfig,
      this.runtimeMutex,
      this.healthState,
      securityRepo as never,
      undefined,
      this.persistence,
      signalClock,
    );

    // 3. apps/mist: ShadowRecordingJsonlReader feeding CandleFinalizedJobProcessor
    const symbolEntries: ShadowRecordingSymbolEntry[] = options.securities.map(
      (sec) => ({
        source: sec.source,
        securityId: sec.id,
        formatCode: sec.code,
        ...(sec.securityType !== undefined
          ? { securityType: sec.securityType }
          : {}),
      }),
    );

    this.reader = new ShadowRecordingJsonlReader({
      allowlist: options.allowlist,
      symbols: options.allowlist ? undefined : symbolEntries,
      graceMs: options.graceMs,
      terminalGraceMs: options.terminalGraceMs,
      onFinalizedTrigger: async (trigger) => {
        await this.consumeFinalizedTrigger(trigger);
      },
    });

    const marketDataPort: StrategyRealtimeMarketDataPort = {
      loadRealtimeWindow: async () => ({ bars: [] }),
      resolveRealtimeObservation: async (trigger) => {
        const fakeTrigger: CandleFinalizedTriggerV1 = {
          contractVersion: 1,
          securityId: trigger.securityId,
          source: trigger.source as RealtimeSource,
          period: '1m',
          triggerTime: trigger.timestamp.toISOString(),
          outcome: 'sealed',
          triggerPrice: 0,
        };
        const sealedBar = this.reader.readSealedBarForTrigger(fakeTrigger);
        if (!sealedBar) {
          return {
            outcome: 'discarded',
            securityId: trigger.securityId,
            source: trigger.source,
            period: 1,
            timestamp: trigger.timestamp,
          };
        }
        return { outcome: 'sealed', bar: sealedBar };
      },
    };

    this.processor = new CandleFinalizedJobProcessor(
      marketDataPort,
      this.portfolioHost,
      () => signalClock.now(),
      30_000,
      'on',
      this.persistence,
    );
  }

  static async create(
    options: EndToEndReplayHarnessOptions,
  ): Promise<EndToEndRealtimeReplayHarness> {
    const harness = new EndToEndRealtimeReplayHarness(options);
    await harness.portfolioHost.assembleFromRegistry(harness.registrySnapshot, {
      ...(options.contextEvaluatorsOverride !== undefined
        ? { contextEvaluatorsOverride: options.contextEvaluatorsOverride }
        : {}),
    });
    return harness;
  }

  /**
   * Hydrate historical multi-period prewarm bars into `RealtimePortfolioHostService`
   * AND mirror them into the offline parity dataset so both pipelines see the
   * exact same prewarm history.
   */
  async hydratePrewarmBars(
    prewarmBars: readonly StrategyBar[],
    activeFrom: Date,
  ): Promise<void> {
    this.signalClockNow = new Date(activeFrom.getTime());
    this.notificationClockNow = new Date(activeFrom.getTime());

    const historicalEvents = prewarmBars.map((bar) => {
      const cleanBar: StrategyBar = {
        securityCode: bar.securityCode,
        source: bar.source,
        period: bar.period,
        timestamp: bar.timestamp,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        amount: bar.amount,
        type: bar.type,
        ...(bar.isSuspended !== undefined
          ? { isSuspended: bar.isSuspended }
          : {}),
      };
      this.recordAggregatedBar(cleanBar);
      const effectiveMs = availabilityKey({
        period: cleanBar.period,
        timestamp: cleanBar.timestamp,
      }).getTime();
      return {
        securityCode: cleanBar.securityCode,
        period: cleanBar.period,
        bar: cleanBar,
        barTimestampMs: cleanBar.timestamp.getTime(),
        effectiveMs,
        status: 'closed' as const,
      };
    });

    await this.portfolioHost.hydrateRuntime({
      historicalEvents,
      activeFromEffectiveMs: activeFrom.getTime(),
    });
  }

  /** Replay raw JSONL strings through `apps/mist` -> `apps/signal` -> `apps/notification`. */
  async replayShadowRecordingJsonl(
    jsonlInputs: string | readonly string[],
  ): Promise<ShadowRecordingReplaySummary> {
    return this.reader.replayJsonl(jsonlInputs);
  }

  /** Replay parsed JSONL records through `apps/mist` -> `apps/signal` -> `apps/notification`. */
  async replayShadowRecordingRecords(
    records: readonly ShadowRecordingJsonlRecord[],
  ): Promise<ShadowRecordingReplaySummary> {
    return this.reader.replayRecords(records);
  }

  /**
   * Convenience helper: synthesize realistic QMT/TDX snapshots from exact 1m
   * OHLC specs and stream them through the full `apps/mist` -> `apps/signal` ->
   * `apps/notification` pipeline.
   */
  async replayMinuteSpecsThroughMist(
    minuteSpecs: readonly MinuteOhlcSpec[],
  ): Promise<ShadowRecordingReplaySummary> {
    const { allRecords } = synthesizeShadowRecordingRecords(
      minuteSpecs,
      this.cumulativeStateByDaySeries,
    );
    return this.reader.replayRecords(allRecords);
  }

  /**
   * Emit a `discarded` 1m trigger (e.g. suspended symbol with no ticks)
   * directly into `CandleFinalizedJobProcessor` -> `RealtimePortfolioHostService`.
   */
  async emitDiscardedMinuteTrigger(params: {
    readonly securityId: number;
    readonly source: RealtimeSource;
    readonly shanghaiMinuteIso: string;
  }): Promise<void> {
    const trigger: CandleFinalizedTriggerV1 = Object.freeze({
      contractVersion: 1,
      securityId: params.securityId,
      source: params.source,
      period: '1m',
      triggerTime: new Date(params.shanghaiMinuteIso).toISOString(),
      outcome: 'discarded',
      triggerPrice: null,
    });
    await this.consumeFinalizedTrigger(trigger);
  }

  /** Force cross-section advancement up to `targetEffectiveMs` (e.g. suspended symbol absence). */
  async flushPortfolioUpTo(targetEffectiveMs: number): Promise<void> {
    this.signalClockNow = new Date(targetEffectiveMs);
    this.notificationClockNow = new Date(targetEffectiveMs);
    await this.portfolioHost.flushUpTo(targetEffectiveMs);
  }

  /** Advance the injectable NotificationClock (e.g. past PENDING_SWEEP_STALENESS_MS for restart sweep tests). */
  advanceNotificationClockMs(deltaMs: number): void {
    this.notificationClockNow = new Date(
      this.notificationClockNow.getTime() + deltaMs,
    );
  }

  /** Execute one `PendingAlertDeliverySweepService.sweep()` pass (re-enqueued jobs drain synchronously via harness queue). */
  async runSweepPass(): Promise<void> {
    await this.sweepService.sweep();
  }

  /** Return unified assertion snapshot spanning `apps/signal` + `apps/notification`. */
  getAssertionView(): EndToEndReplayAssertionView {
    const runtime = this.portfolioHost.getRuntime();
    if (!runtime) {
      throw new Error(
        'RealtimePortfolioHostService runtime is not initialized',
      );
    }

    const copiedBars = new Map<string, readonly StrategyBar[]>();
    for (const [key, bars] of this.collectedBars) {
      const sorted = [...bars].sort(
        (a, b) => a.timestamp.getTime() - b.timestamp.getTime(),
      );
      copiedBars.set(key, Object.freeze(sorted));
    }

    return Object.freeze({
      ledgerSnapshot: runtime.getLedgerSnapshot(),
      fills: runtime.getAllFills(),
      rejections: runtime.getAllRejections(),
      dailyNav: runtime.getDailyNav(),
      stats: runtime.getRuntimeStats(),
      emittedTriggers: this.reader.getAllEmittedTriggers(),
      signals: Object.freeze([...this.db.signals]),
      alertEvents: Object.freeze([...this.db.alertEvents]),
      alertDeliveries: Object.freeze([...this.db.deliveries]),
      virtualFills: Object.freeze([...this.db.virtualFills]),
      feishuRequests: Object.freeze(this.httpTransport.getFeishuRequests()),
      barkRequests: Object.freeze(this.httpTransport.getBarkRequests()),
      allHttpRequests: Object.freeze([...this.httpTransport.requests]),
      aggregatedBarsBySecurityAndPeriod: copiedBars,
    });
  }

  /**
   * Run the authoritative offline `runDecisionFlowPortfolioBacktest` over the
   * exact same bar dataset & strategy definitions for 0-li parity verification.
   */
  async runOfflineBacktestForParity(options: {
    readonly publicFrom: Date;
    readonly endAt?: Date;
    readonly extraBarsBySecurityAndPeriod?: ReadonlyMap<
      string,
      readonly StrategyBar[]
    >;
  }): Promise<StrategyPanelRunOutput> {
    const view = this.getAssertionView();
    const barsMap = new Map<string, readonly StrategyBar[]>(
      view.aggregatedBarsBySecurityAndPeriod,
    );
    if (options.extraBarsBySecurityAndPeriod) {
      for (const [k, v] of options.extraBarsBySecurityAndPeriod) {
        const merged = [...(barsMap.get(k) ?? []), ...v].sort(
          (a, b) => a.timestamp.getTime() - b.timestamp.getTime(),
        );
        barsMap.set(k, merged);
      }
    }

    const offlineRegistry = new InMemoryFactorPluginRegistry();
    ensureStandardPluginsRegistered(offlineRegistry);

    const activeDefinitions = [
      ...this.registrySnapshot.definitions.values(),
    ].sort((a, b) => a.definitionId - b.definitionId);

    const plans: StrategyPanelPlanConfig[] = [];
    for (const def of activeDefinitions) {
      const universeCodes = [...def.targetUniverse].sort();
      const sortedPeriods = [...def.periods].sort((a, b) => a - b);
      for (const period of sortedPeriods) {
        const periodPlan = def.plansByPeriod?.[period] ?? def.executionPlan;
        const strategyId = buildPortfolioStrategyId(
          def.definitionId,
          def.versionId,
          period,
        );
        const filteredSurv = (periodPlan.surveillancePeriods ?? []).filter(
          (p) => Number.isSafeInteger(p) && p > 0 && p < period,
        );
        plans.push({
          strategyId,
          securityCode: universeCodes[0],
          universeCodes,
          optimizer:
            universeCodes.length > 1
              ? new SlotCappedCtaOptimizer({ maxSlots: universeCodes.length })
              : new PassThroughEventOptimizer(),
          flow: periodPlan.flow,
          registry: offlineRegistry,
          evaluationPeriod: period,
          requiredBarCount: periodPlan.requiredBarCount,
          contextRequirements: periodPlan.contextRequirements,
          externalContextRequirements: periodPlan.externalContextRequirements,
          surveillancePeriods: filteredSurv,
          signalKind: periodPlan.signalKind ?? def.signalKind,
          ruleSnapshot: def.ruleSnapshot,
          planScope: `${strategyId}:${period}`,
          definitionId: def.definitionId,
          versionId: def.versionId,
          enableVirtualExit: true,
          enableExternalExit: true,
        });
      }
    }

    return runDecisionFlowPortfolioBacktest({
      plans,
      barsBySecurityAndPeriod: barsMap,
      publicFrom: options.publicFrom,
      ...(options.endAt !== undefined ? { endAt: options.endAt } : {}),
      executionMode: 'next_bar_open',
      initialCashPerStrategyLi: yuanToLi(this.seedCapitalYuan),
      cashPoolMode: 'SHARED_POOL',
      lotSize: TRADING_LAYER_DEFAULTS.DEFAULT_LOT_SIZE,
      feeEnabled: true,
      slippageRatio: DEFAULT_SLIPPAGE_RATIO,
      lockoutRule: DEFAULT_LOCKOUT_RULE,
      securityMetadata: this.securityMetadata,
      enableExternalContext: this.externalContextEvaluators === undefined,
      ...(this.externalContextEvaluators !== undefined
        ? { contextEvaluators: this.externalContextEvaluators }
        : {}),
      rebalancer: new PriorityCappedAllocator({
        lotSize: TRADING_LAYER_DEFAULTS.DEFAULT_LOT_SIZE,
        feeEnabled: true,
        slippageRatio: DEFAULT_SLIPPAGE_RATIO,
      }),
    });
  }

  private async consumeFinalizedTrigger(
    trigger: CandleFinalizedTriggerV1,
  ): Promise<void> {
    const triggerMs = Date.parse(trigger.triggerTime);
    // Advance both signal & notification clocks to the sealed minute boundary
    // on the same Shanghai trading day so CandleFinalizedJobProcessor's
    // trading-day validation and NotificationClock diagnostics are deterministic.
    const clockMs = triggerMs + 60_000;
    this.signalClockNow = new Date(clockMs);
    this.notificationClockNow = new Date(clockMs);

    const sealedBar = this.reader.readSealedBarForTrigger(trigger);
    this.mirrorMinuteToOfflineBars(trigger, sealedBar);

    await this.runtimeMutex.run(async () => {
      await this.processor.process(CANDLE_FINALIZED_JOB_NAME, trigger);
    });
  }

  private mirrorMinuteToOfflineBars(
    trigger: CandleFinalizedTriggerV1,
    sealedBar: StrategyBar | null,
  ): void {
    const runtime = this.portfolioHost.getRuntime();
    if (!runtime) return;

    const spec = this.securitiesById.get(trigger.securityId);
    const securityCode = spec?.code ?? sealedBar?.securityCode;
    if (!securityCode) return;

    const periods = new Set<number>(runtime.aggregationPeriods);
    if (runtime.decisionPeriods.includes(1)) {
      periods.add(1);
    }

    const builderKey = `${trigger.securityId}\u0000${trigger.source}`;
    let builder = this.mirrorPeriodBuilders.get(builderKey);
    if (!builder) {
      builder = new RealtimePeriodBuilder();
      this.mirrorPeriodBuilders.set(builderKey, builder);
    }

    const strategyTrigger: StrategyTrigger = {
      securityId: trigger.securityId,
      source: trigger.source,
      period: 1,
      timestamp: new Date(trigger.triggerTime),
      outcome: trigger.outcome,
    };

    const derived = builder.accept(strategyTrigger, sealedBar, periods);
    for (const bar of derived) {
      const cleanBar: StrategyBar = {
        securityCode,
        source: bar.source,
        period: bar.period,
        timestamp: bar.timestamp,
        open: bar.open,
        high: bar.high,
        low: bar.low,
        close: bar.close,
        volume: bar.volume,
        amount: bar.amount,
        type: bar.type,
      };
      this.recordAggregatedBar(cleanBar);
    }
  }

  private recordAggregatedBar(bar: StrategyBar): void {
    const key = seriesLookupKey(bar.securityCode, bar.period);
    const dedupeKey = `${key}:${bar.timestamp.getTime()}`;
    if (this.collectedBarKeys.has(dedupeKey)) {
      return;
    }
    this.collectedBarKeys.add(dedupeKey);
    let list = this.collectedBars.get(key);
    if (!list) {
      list = [];
      this.collectedBars.set(key, list);
    }
    list.push(bar);
  }

  private async dispatchFanoutAndChannels(
    fanoutJob: AlertDeliveryFanoutJobV2,
    pendingChannelJobs: AlertDeliveryChannelJobV2[],
  ): Promise<void> {
    await this.fanoutService.run(fanoutJob);
    const batch = pendingChannelJobs.splice(0, pendingChannelJobs.length);
    const enqueuedAtMs = this.notificationClockNow.getTime();
    for (const channelJob of batch) {
      try {
        await this.channelDeliveryService.run(
          channelJob,
          0,
          DEFAULT_MAX_DELIVERY_ATTEMPTS,
          {
            enqueuedAtMs,
            dequeuedAtMs: enqueuedAtMs,
          },
        );
      } catch (error) {
        // In-process replay harness simulates BullMQ transient failure: row is
        // already persisted as FAILED for sweep recovery; swallow transient throw
        // so sibling channels and subsequent bars continue without aborting replay.
        if (
          !(error instanceof Error) ||
          !error.message.includes('transient delivery failure')
        ) {
          throw error;
        }
      }
    }
  }
}

/* ───────────────────── 0-Li Exact Parity Assertion Helpers ───────────────────── */

export function normalizeFillsForZeroLiParity(
  fills: readonly BrokerFillRecord[],
) {
  return fills.map((f) => ({
    effectiveMs: f.effectiveTime.getTime(),
    strategyId: f.strategyId,
    securityCode: f.securityCode,
    side: f.side,
    shares: f.shares,
    priceLi: f.priceLi,
    turnoverLi: f.turnoverLi,
    totalFeesLi: f.fees.totalFeesLi,
    netCashDeltaLi: f.netCashDeltaLi,
    realizedPnlLi: f.realizedPnlLi,
    reason: f.reason,
  }));
}

export function normalizeRejectionsForZeroLiParity(
  rejections: readonly BrokerRejectionRecord[],
) {
  return rejections.map((r) => ({
    effectiveMs: r.effectiveTime.getTime(),
    strategyId: r.order.strategyId,
    securityCode: r.order.securityCode,
    side: r.order.side,
    reason: r.reason,
  }));
}

export function normalizeDailyNavForZeroLiParity(
  nav: readonly DailyNavPointLi[],
) {
  return nav.map((n) => ({
    tradingDay: n.tradingDay,
    cashLi: n.cashLi,
    marketValueLi: n.marketValueLi,
    totalEquityLi: n.totalEquityLi,
    realizedPnlLi: n.realizedPnlLi,
  }));
}

export function normalizeLedgerForZeroLiParity(snap: PortfolioLedgerSnapshot) {
  return {
    totalPhysicalCashLi: snap.totalPhysicalCashLi,
    availableCashByStrategyLi: [
      ...snap.availableCashByStrategyLi.entries(),
    ].sort((a, b) => a[0].localeCompare(b[0])),
    logicalPositions: [...snap.logicalPositions.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([key, pos]) => [
        key,
        {
          lifecycleState: pos.lifecycleState,
          shares: pos.shares,
          virtualT1FrozenShares: pos.virtualT1FrozenShares,
        },
      ]),
    physicalPositions: [...snap.physicalPositions.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([code, pos]) => [
        code,
        {
          totalShares: pos.totalShares,
          sellableShares: pos.sellableShares,
          actualAvgCostLi: pos.actualAvgCostLi,
          accumulatedBuyFeesLi: pos.accumulatedBuyFeesLi,
          realizedPnlLi: pos.realizedPnlLi,
          lastPriceLi: pos.lastPriceLi,
        },
      ]),
  };
}

/**
 * Exact 0-Li parity assertion between the full live E2E replay pipeline and
 * offline `runDecisionFlowPortfolioBacktest`:
 * checks every fill, rejection, daily NAV point, and final dual-layer ledger.
 */
export function assertZeroLiParityWithOfflineBacktest(
  realtimeView: EndToEndReplayAssertionView,
  offlineResult: StrategyPanelRunOutput,
): void {
  expect(normalizeFillsForZeroLiParity(realtimeView.fills)).toEqual(
    normalizeFillsForZeroLiParity(offlineResult.fills),
  );
  expect(normalizeRejectionsForZeroLiParity(realtimeView.rejections)).toEqual(
    normalizeRejectionsForZeroLiParity(offlineResult.rejections),
  );
  expect(normalizeDailyNavForZeroLiParity(realtimeView.dailyNav)).toEqual(
    normalizeDailyNavForZeroLiParity(offlineResult.dailyNav),
  );
  expect(normalizeLedgerForZeroLiParity(realtimeView.ledgerSnapshot)).toEqual(
    normalizeLedgerForZeroLiParity(offlineResult.finalLedgerSnapshot),
  );
}

/**
 * Exact 0-Li parity assertion between `InMemoryAlertDatabase.virtualFills`
 * (written by `apps/notification` from authoritative `PortfolioAlertPayloadV1`
 * `BUY_FILL` / `SELL_FILL` events) and `PortfolioEngine.getAllFills()`.
 */
export function assertVirtualFillsZeroLiParityWithPortfolioFills(
  realtimeView: EndToEndReplayAssertionView,
): void {
  const actual = realtimeView.virtualFills.map((row) => ({
    securityCode: row.securityCode,
    side: row.side,
    quantity: row.quantity,
    priceLi: yuanToLi(Number(row.price)),
    feesLi: BigInt(row.fees),
    netAmountLi: BigInt(row.netAmount),
    tradingDay: row.tradingDay,
  }));
  const expected = realtimeView.fills.map((fill) => ({
    securityCode: fill.securityCode,
    side: fill.side,
    quantity: fill.shares,
    priceLi: fill.priceLi,
    feesLi: fill.fees.totalFeesLi,
    netAmountLi: fill.netCashDeltaLi,
    tradingDay: formatShanghaiDateString(fill.effectiveTime),
  }));
  expect(actual).toEqual(expected);
}
