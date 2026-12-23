import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import {
  buildOpeningAuctionRedisKey,
  closedCandleKey,
  decodeRealtimeClosedCandleRecordV1,
  DEFAULT_PORTFOLIO_ID,
  isOpeningAuctionBatchV1,
  type OpeningAuctionBatchV1,
  type OpeningAuctionQuoteV1,
  type RealtimeClosedCandleRecordV1,
} from '@app/contracts';
import {
  CanonicalDataError,
  loadCanonicalWindow,
  mapKToStrategyBar,
  resolveSegments,
  securityCodesMatch,
  type CanonicalSegmentRead,
  type CanonicalSegmentReader,
  type StrategyBar,
  type StrategyRealtimeSource,
} from '@app/market-data';
import {
  buildRealtimeBarIdempotencyKey,
  deserializeEngineStateCheckpoint,
  type BrokerFillRecord,
  type EngineStateCheckpointV1,
  type RealtimeBarEvent,
  type RealtimeMinuteBarEvent,
  type SecurityCode,
} from '@app/portfolio-engine';
import {
  K,
  normalizeVirtualFillTradingDay,
  PortfolioStateCheckpointEntity,
  VirtualFillEventEntity,
} from '@app/shared-data';
import {
  availabilityKey,
  CanonicalPolicyLoader,
  yuanToLi,
  type Li,
} from '@app/strategy';
import {
  ASIA_SHANGHAI_TIMEZONE,
  formatShanghaiDateString,
  formatTradingDayString,
} from '@app/timezone';
import { fromZonedTime, toZonedTime } from 'date-fns-tz';
import type { Repository } from 'typeorm';
import type { SignalRegistrySnapshot } from '../../signal-registry.types';
import { SignalRealtimeRedisService } from '../signal-realtime-redis.service';
import {
  BARS_PER_TRADING_DAY_BY_PERIOD,
  CANONICAL_ERROR_POLICY_UNAVAILABLE,
  CONFIG_KEY_HYDRATION_LOOKBACK_DAYS,
  DEFAULT_REALTIME_PORTFOLIO_HYDRATION_LOOKBACK_DAYS,
  FAILURE_CODE_HYDRATION_FAILED,
  FAILURE_CODE_RECONCILIATION_MISMATCH,
  HYDRATION_K_ALIAS,
  HYDRATION_K_COLUMNS,
  HYDRATION_K_SECURITY_ID_COLUMN,
  HYDRATION_QMT_EXT_ALIAS,
  HYDRATION_QMT_EXT_COLUMNS,
  HYDRATION_QMT_EXT_RELATION,
  HYDRATION_VFE_ALIAS,
  MINUTE_PERIOD,
  MS_PER_DAY,
  REALTIME_BAR_STATUS_CLOSED,
  RECONCILE_REASON_EXTRA_IN_RUNTIME,
  RECONCILE_REASON_FIELD_MISMATCH,
  RECONCILE_REASON_MISSING_IN_RUNTIME,
  SATURDAY_DAY_INDEX,
  SHANGHAI_MIDNIGHT_SUFFIX,
  STRATEGY_BAR_TYPE_COMPLETE,
  SUNDAY_DAY_INDEX,
} from './realtime-portfolio.constants';
import { stripSecurityIdFromBar } from './portfolio-host-options';
import { RealtimePortfolioHostService } from './realtime-portfolio-host.service';
import type {
  PortfolioFillReconciliationMismatch,
  PortfolioFillReconciliationReport,
  PortfolioHydrationResult,
  PortfolioHydrationStreamSpec,
} from './realtime-portfolio-host.types';
import {
  SIGNAL_CLOCK,
  SYSTEM_SIGNAL_CLOCK,
  type SignalClock,
} from './signal-clock';

const WHERE_K_SECURITY_ID = 'k.securityId = :securityId';
const WHERE_K_SOURCE = 'k.source = :source';
const WHERE_K_PERIOD = 'k.period = :period';
const WHERE_K_FROM = 'k.timestamp >= :from';
const WHERE_K_BEFORE = 'k.timestamp < :before';
const WHERE_K_AFTER = 'k.timestamp > :after';
const ORDER_K_TIMESTAMP = 'k.timestamp';
const WHERE_VFE_PORTFOLIO_ID = 'vfe.portfolioId = :portfolioId';
const WHERE_VFE_FROM_DAY = 'vfe.tradingDay >= :activeFromTradingDay';
const WHERE_VFE_TO_DAY = 'vfe.tradingDay <= :currentTradingDay';
const ORDER_VFE_TRADING_DAY = 'vfe.tradingDay';
const ORDER_VFE_ID = 'vfe.id';
const SQL_ORDER_ASC = 'ASC' as const;
const SQL_ORDER_DESC = 'DESC' as const;
const SEGMENT_ORDER_ASC = 'asc' as const;
const MAX_WEEKDAY_LOOKBACK_ITERATIONS = 3_650;

/**
 * 组合运行时启动无损水合与只读账本对账服务：
 * 1. 从 MySQL `k` 表按各标的权威数据源拼装预热段 + 活跃重放段历史多周期 Bar；
 * 2. 从 Redis `closedCandleKey` 读取当前上海交易日已封存 `1m` K 线；
 * 3. 严格依据注入式 `SignalClock` 推导交易日与 `activeFromEffectiveMs`，驱动 `RealtimePortfolioRuntime.hydrate()`；
 * 4. 只读查询 `virtual_fill_events` 与 `runtime.getAllFills()` 逐笔核对，发现偏差立即记录结构化告警与健康计数。
 */
@Injectable()
export class PortfolioHydrationService {
  private readonly logger = new Logger(PortfolioHydrationService.name);
  private readonly lookbackDays: number;
  private readonly clock: SignalClock;

  constructor(
    private readonly config: ConfigService,
    private readonly host: RealtimePortfolioHostService,
    @InjectRepository(K)
    private readonly kRepository: Repository<K>,
    @InjectRepository(VirtualFillEventEntity)
    private readonly virtualFillRepository: Repository<VirtualFillEventEntity>,
    private readonly redis: SignalRealtimeRedisService,
    @Optional()
    @Inject(SIGNAL_CLOCK)
    clock?: SignalClock,
    @Optional()
    @InjectRepository(PortfolioStateCheckpointEntity)
    private readonly checkpointRepository?: Repository<PortfolioStateCheckpointEntity>,
  ) {
    this.lookbackDays = parsePositiveInteger(
      this.config.get<number | string>(CONFIG_KEY_HYDRATION_LOOKBACK_DAYS),
      DEFAULT_REALTIME_PORTFOLIO_HYDRATION_LOOKBACK_DAYS,
    );
    this.clock = clock ?? SYSTEM_SIGNAL_CLOCK;
  }

  async hydrateOnStartup(
    snapshot: SignalRegistrySnapshot,
  ): Promise<PortfolioHydrationResult> {
    const now = this.clock.now();
    const currentTradingDayIso = formatShanghaiDateString(now);
    const currentTradingDayYmd = formatTradingDayString(now);
    const currentDayStart = shanghaiMidnightFromIso(currentTradingDayIso);

    try {
      const runtime = await this.host.assembleFromRegistry(snapshot);
      if (runtime === null) {
        return Object.freeze({
          hydrated: false,
          tradingDay: currentTradingDayIso,
          activeFromTradingDay: currentTradingDayIso,
          activeFromEffectiveMs: currentDayStart.getTime(),
          historicalEventCount: 0,
          intradayMinuteEventCount: 0,
          summary: null,
          reconciliation: null,
        });
      }

      const streamSpecs = this.host.getHydrationStreamSpecs();
      const currentManifestHash = this.host.getManifestHash?.() ?? null;
      const checkpoint = await this.loadValidMatchingCheckpoint(
        currentManifestHash,
        currentTradingDayIso,
      );
      const useCheckpoint =
        checkpoint !== null &&
        typeof this.host.hydrateRuntimeFromCheckpoint === 'function';

      const historicalEvents = await this.loadHistoricalEvents(
        streamSpecs,
        currentDayStart,
        !useCheckpoint,
      );
      const intradayMinuteEvents = await this.loadIntradayMinuteEvents(
        streamSpecs,
        currentTradingDayYmd,
      );
      const openingAuctionBatch = await this.loadOpeningAuctionOpenBatch(
        streamSpecs,
        currentTradingDayIso,
      );
      const openingAuctionEvents: readonly (
        | RealtimeBarEvent
        | OpeningAuctionBatchV1
      )[] = openingAuctionBatch ? [openingAuctionBatch] : [];

      let activeFromTradingDay: string;
      let activeFromEffectiveMs: number;
      let summary: Awaited<
        ReturnType<RealtimePortfolioHostService['hydrateRuntime']>
      >;
      let reconciliation: PortfolioFillReconciliationReport;

      if (useCheckpoint) {
        activeFromEffectiveMs =
          checkpoint.runtime?.lastCommittedEffectiveMs ??
          currentDayStart.getTime();
        activeFromTradingDay = formatShanghaiDateString(
          new Date(activeFromEffectiveMs),
        );
        summary = await this.host.hydrateRuntimeFromCheckpoint!({
          checkpoint,
          historicalEvents,
          intradayMinuteEvents,
          openingAuctionEvents,
          ...(currentManifestHash !== null
            ? { expectedManifestHash: currentManifestHash }
            : {}),
        });
        reconciliation = await this.reconcileIncrementalFromCheckpoint(
          checkpoint,
          activeFromTradingDay,
          currentTradingDayIso,
          activeFromEffectiveMs,
          this.host.getAllFills(),
        );
      } else {
        const window = resolveActiveFromWindow(
          now,
          this.lookbackDays,
          historicalEvents,
          intradayMinuteEvents,
        );
        activeFromTradingDay = window.activeFromTradingDay;
        activeFromEffectiveMs = window.activeFromEffectiveMs;
        summary = await this.host.hydrateRuntime({
          historicalEvents,
          intradayMinuteEvents,
          openingAuctionEvents,
          activeFromEffectiveMs,
        });
        reconciliation = await this.reconcileFills(
          activeFromTradingDay,
          currentTradingDayIso,
          activeFromEffectiveMs,
          this.host.getAllFills(),
          this.host.getActiveLedgerEpoch?.() ?? null,
        );
      }

      if (reconciliation.mismatchCount > 0) {
        this.host.recordHydrationDiagnostics({
          reconciliationMismatchCount: reconciliation.mismatchCount,
          lastFailureCode: FAILURE_CODE_RECONCILIATION_MISMATCH,
        });
        this.logger.error(
          {
            code: useCheckpoint
              ? 'portfolio_checkpoint_reconciliation_mismatch'
              : 'portfolio_hydration_reconciliation_mismatch',
            mode: this.host.mode,
            tradingDay: currentTradingDayIso,
            ...(useCheckpoint
              ? {
                  manifestHash: currentManifestHash,
                  watermarkMs: activeFromEffectiveMs,
                }
              : { activeFromTradingDay, activeFromEffectiveMs }),
            dbFillCount: reconciliation.dbFillCount,
            runtimeFillCount: reconciliation.runtimeFillCount,
            matchedCount: reconciliation.matchedCount,
            mismatchCount: reconciliation.mismatchCount,
            mismatches: reconciliation.mismatches,
          },
          useCheckpoint
            ? 'portfolio checkpoint hydration detected reconciliation mismatch'
            : 'portfolio startup hydration detected reconciliation mismatch against virtual_fill_events',
        );
      } else {
        this.host.recordHydrationDiagnostics({
          reconciliationMismatchCount: 0,
          lastFailureCode: null,
        });
        if (
          !useCheckpoint &&
          typeof this.host.saveBaselineCheckpointIfLive === 'function'
        ) {
          await this.host.saveBaselineCheckpointIfLive(currentTradingDayIso);
        }
        this.logger.log(
          {
            code: useCheckpoint
              ? 'portfolio_checkpoint_hydration_completed'
              : 'portfolio_hydration_completed',
            mode: this.host.mode,
            tradingDay: currentTradingDayIso,
            ...(useCheckpoint
              ? {
                  manifestHash: currentManifestHash,
                  watermarkMs: activeFromEffectiveMs,
                  openingAuctionEventCount: openingAuctionEvents.length,
                }
              : { activeFromTradingDay, activeFromEffectiveMs }),
            historicalEventCount: historicalEvents.length,
            intradayMinuteEventCount: intradayMinuteEvents.length,
            prewarmEventCount: summary?.prewarmEventCount ?? 0,
            activeEventCount: summary?.activeEventCount ?? 0,
            stepCount: summary?.stepCount ?? 0,
            fillCount: summary?.fillCount ?? 0,
            reconciliationMatchedCount: reconciliation.matchedCount,
          },
          useCheckpoint
            ? 'portfolio checkpoint hydration and incremental reconciliation completed'
            : 'portfolio startup hydration and reconciliation completed',
        );
      }

      return Object.freeze({
        hydrated: true,
        hydratedFromCheckpoint: useCheckpoint,
        manifestHash: currentManifestHash,
        tradingDay: currentTradingDayIso,
        activeFromTradingDay,
        activeFromEffectiveMs,
        historicalEventCount: historicalEvents.length,
        intradayMinuteEventCount: intradayMinuteEvents.length,
        summary,
        reconciliation,
      });
    } catch (error) {
      this.host.recordHydrationDiagnostics({
        reconciliationMismatchCount: 0,
        lastFailureCode: FAILURE_CODE_HYDRATION_FAILED,
      });
      this.logger.error(
        {
          code: 'portfolio_hydration_failed',
          mode: this.host.mode,
          tradingDay: currentTradingDayIso,
          error: error instanceof Error ? error.message : String(error),
        },
        'portfolio startup hydration failed',
      );
      throw error;
    }
  }

  async reconcileFills(
    activeFromTradingDay: string,
    currentTradingDayIso: string,
    activeFromEffectiveMs: number,
    runtimeFills: readonly BrokerFillRecord[],
    ledgerEpoch?: {
      readonly raw: string;
      readonly epochMs: number;
      readonly isDateOnly: boolean;
    } | null,
  ): Promise<PortfolioFillReconciliationReport> {
    const epoch =
      ledgerEpoch === undefined
        ? (this.host.getActiveLedgerEpoch?.() ?? null)
        : ledgerEpoch;
    const epochDay = epoch
      ? formatShanghaiDateString(new Date(epoch.epochMs))
      : null;
    const fromDay =
      epochDay && epochDay > activeFromTradingDay
        ? epochDay
        : activeFromTradingDay;
    const fromMs = epoch
      ? Math.max(activeFromEffectiveMs, epoch.epochMs)
      : activeFromEffectiveMs;

    const rawDbFills = await this.virtualFillRepository
      .createQueryBuilder(HYDRATION_VFE_ALIAS)
      .where(WHERE_VFE_PORTFOLIO_ID, { portfolioId: DEFAULT_PORTFOLIO_ID })
      .andWhere(WHERE_VFE_FROM_DAY, { activeFromTradingDay: fromDay })
      .andWhere(WHERE_VFE_TO_DAY, { currentTradingDay: currentTradingDayIso })
      .orderBy(ORDER_VFE_TRADING_DAY, SQL_ORDER_ASC)
      .addOrderBy(ORDER_VFE_ID, SQL_ORDER_ASC)
      .getMany();

    const dbFills =
      epoch && !epoch.isDateOnly && epochDay
        ? rawDbFills.filter((fill) =>
            isDbFillAtOrAfterLedgerEpoch(fill, epoch.epochMs, epochDay),
          )
        : rawDbFills;

    return compareVirtualFillsAgainstRuntime(
      fromDay,
      dbFills,
      runtimeFills.filter((fill) => fill.effectiveTime.getTime() >= fromMs),
    );
  }

  private async loadValidMatchingCheckpoint(
    currentManifestHash: string | null,
    currentTradingDayIso: string,
  ): Promise<EngineStateCheckpointV1 | null> {
    if (!this.checkpointRepository || !currentManifestHash) {
      return null;
    }
    const row = await this.checkpointRepository.findOne({
      where: { portfolioId: DEFAULT_PORTFOLIO_ID },
    });
    if (!row) {
      return null;
    }

    let checkpoint: EngineStateCheckpointV1;
    try {
      checkpoint = deserializeEngineStateCheckpoint(row.checkpointJson);
    } catch (error) {
      this.logger.warn(
        {
          code: 'portfolio_checkpoint_deserialize_failed',
          portfolioId: DEFAULT_PORTFOLIO_ID,
          tradingDay: currentTradingDayIso,
          storedManifestHash: row.manifestHash,
          error: error instanceof Error ? error.message : String(error),
        },
        'stored portfolio checkpoint failed deserialization; falling back to cold start hydration',
      );
      return null;
    }

    if (checkpoint.manifestHash !== currentManifestHash) {
      this.logger.warn(
        {
          code: 'portfolio_checkpoint_manifest_mismatch',
          portfolioId: DEFAULT_PORTFOLIO_ID,
          tradingDay: currentTradingDayIso,
          storedManifestHash: checkpoint.manifestHash,
          currentManifestHash,
        },
        'stored portfolio checkpoint manifestHash mismatch; refusing stale snapshot and falling back to cold start hydration',
      );
      return null;
    }

    return checkpoint;
  }

  private async reconcileIncrementalFromCheckpoint(
    checkpoint: EngineStateCheckpointV1,
    activeFromTradingDay: string,
    currentTradingDayIso: string,
    watermarkMs: number,
    runtimeFills: readonly BrokerFillRecord[],
  ): Promise<PortfolioFillReconciliationReport> {
    const rawDbFills = await this.virtualFillRepository
      .createQueryBuilder(HYDRATION_VFE_ALIAS)
      .where(WHERE_VFE_PORTFOLIO_ID, { portfolioId: DEFAULT_PORTFOLIO_ID })
      .andWhere(WHERE_VFE_FROM_DAY, { activeFromTradingDay })
      .andWhere(WHERE_VFE_TO_DAY, { currentTradingDay: currentTradingDayIso })
      .orderBy(ORDER_VFE_TRADING_DAY, SQL_ORDER_ASC)
      .addOrderBy(ORDER_VFE_ID, SQL_ORDER_ASC)
      .getMany();

    const incrementalDbFills = rawDbFills.filter((fill) => {
      const fillMs = extractVirtualFillEffectiveMs(fill);
      if (fillMs === null) {
        return false;
      }
      return fillMs > watermarkMs;
    });

    const incrementalRuntimeFills = runtimeFills.filter(
      (fill) => fill.effectiveTime.getTime() > watermarkMs,
    );

    const fillReport = compareVirtualFillsAgainstRuntime(
      activeFromTradingDay,
      incrementalDbFills,
      incrementalRuntimeFills,
    );

    const ledgerCheckMismatches = verifyLedgerConservationAfterRestore(
      checkpoint,
      this.host.getRuntime()?.getLedgerSnapshot() ?? null,
    );
    if (ledgerCheckMismatches.length === 0) {
      return fillReport;
    }

    return Object.freeze({
      ...fillReport,
      mismatchCount: fillReport.mismatchCount + ledgerCheckMismatches.length,
      mismatches: Object.freeze([
        ...fillReport.mismatches,
        ...ledgerCheckMismatches,
      ]),
    });
  }

  private async loadHistoricalEvents(
    streamSpecs: readonly PortfolioHydrationStreamSpec[],
    currentDayStart: Date,
    includeLookbackReplay = true,
  ): Promise<readonly RealtimeBarEvent[]> {
    const events: RealtimeBarEvent[] = [];
    const seenKeys = new Set<string>();

    for (const spec of streamSpecs) {
      const barsPerDay = BARS_PER_TRADING_DAY_BY_PERIOD[spec.period] ?? 1;
      const requiredBars = includeLookbackReplay
        ? spec.windowBudget + this.lookbackDays * barsPerDay
        : spec.windowBudget;
      const bars = await this.loadHistoricalBarsForStream(
        spec,
        currentDayStart,
        requiredBars,
      );

      for (const bar of bars) {
        const cleanBar = stripSecurityIdFromBar(bar, spec.securityCode);
        const barTimestampMs = cleanBar.timestamp.getTime();
        const key = buildRealtimeBarIdempotencyKey(
          spec.securityCode,
          spec.period,
          barTimestampMs,
        );
        if (seenKeys.has(key)) {
          continue;
        }
        seenKeys.add(key);
        events.push({
          securityCode: spec.securityCode,
          period: spec.period,
          bar: cleanBar,
          barTimestampMs,
          effectiveMs: availabilityKey(cleanBar).getTime(),
          status: REALTIME_BAR_STATUS_CLOSED,
        });
      }
    }

    return Object.freeze(events);
  }

  private async loadHistoricalBarsForStream(
    spec: PortfolioHydrationStreamSpec,
    endBefore: Date,
    requiredBars: number,
  ): Promise<readonly StrategyBar[]> {
    const canonicalBars = await this.tryLoadCanonicalBars(
      spec,
      endBefore,
      requiredBars,
    );
    if (canonicalBars !== null && canonicalBars.length > 0) {
      return canonicalBars;
    }

    return this.loadFallbackSourceBars(spec, endBefore, requiredBars);
  }

  private async tryLoadCanonicalBars(
    spec: PortfolioHydrationStreamSpec,
    endBefore: Date,
    requiredBars: number,
  ): Promise<readonly StrategyBar[] | null> {
    try {
      const policy = CanonicalPolicyLoader.load();
      const segments = resolveSegments(policy, spec.securityCode, spec.period);
      return await loadCanonicalWindow(this.canonicalSegmentReader, segments, {
        securityId: spec.securityId,
        securityCode: spec.securityCode,
        period: spec.period,
        endAt: endBefore,
        requiredBars,
      });
    } catch (error) {
      if (
        error instanceof CanonicalDataError &&
        error.code === CANONICAL_ERROR_POLICY_UNAVAILABLE
      ) {
        return null;
      }
      if (error instanceof CanonicalDataError) {
        return null;
      }
      throw error;
    }
  }

  private readonly canonicalSegmentReader: CanonicalSegmentReader = {
    read: (params: CanonicalSegmentRead) => this.readSegmentFromMysql(params),
  };

  private async loadFallbackSourceBars(
    spec: PortfolioHydrationStreamSpec,
    endBefore: Date,
    requiredBars: number,
  ): Promise<readonly StrategyBar[]> {
    for (const source of spec.sources) {
      const rows = await this.readSegmentFromMysql({
        securityId: spec.securityId,
        securityCode: spec.securityCode,
        source: source as CanonicalSegmentRead['source'],
        period: spec.period,
        from: null,
        before: endBefore,
        afterTimestamp: null,
        order: 'desc',
        limit: requiredBars,
      });
      if (rows.length > 0) {
        return [...rows].sort(
          (a, b) => a.timestamp.getTime() - b.timestamp.getTime(),
        );
      }
    }
    return [];
  }

  private async readSegmentFromMysql(
    params: CanonicalSegmentRead,
  ): Promise<readonly StrategyBar[]> {
    const query = this.kRepository
      .createQueryBuilder(HYDRATION_K_ALIAS)
      .select([...HYDRATION_K_COLUMNS])
      .addSelect(HYDRATION_K_SECURITY_ID_COLUMN)
      .leftJoin(HYDRATION_QMT_EXT_RELATION, HYDRATION_QMT_EXT_ALIAS)
      .addSelect([...HYDRATION_QMT_EXT_COLUMNS])
      .where(WHERE_K_SECURITY_ID, { securityId: params.securityId })
      .andWhere(WHERE_K_SOURCE, { source: params.source })
      .andWhere(WHERE_K_PERIOD, { period: params.period });

    if (params.from) {
      query.andWhere(WHERE_K_FROM, { from: params.from });
    }
    if (params.before) {
      query.andWhere(WHERE_K_BEFORE, { before: params.before });
    }
    if (params.afterTimestamp) {
      query.andWhere(WHERE_K_AFTER, { after: params.afterTimestamp });
    }

    query
      .orderBy(
        ORDER_K_TIMESTAMP,
        params.order === SEGMENT_ORDER_ASC ? SQL_ORDER_ASC : SQL_ORDER_DESC,
      )
      .limit(params.limit);

    const rows = await query.getMany();
    return rows.map((row) =>
      mapKToStrategyBar(row, {
        ...(params.securityCode ? { securityCode: params.securityCode } : {}),
      }),
    );
  }

  private async loadIntradayMinuteEvents(
    streamSpecs: readonly PortfolioHydrationStreamSpec[],
    currentTradingDayYmd: string,
  ): Promise<readonly RealtimeMinuteBarEvent[]> {
    const uniqueSecurities = new Map<
      number,
      {
        readonly securityId: number;
        readonly securityCode: SecurityCode;
        readonly realtimeSources: readonly StrategyRealtimeSource[];
      }
    >();

    for (const spec of streamSpecs) {
      if (!uniqueSecurities.has(spec.securityId)) {
        uniqueSecurities.set(spec.securityId, {
          securityId: spec.securityId,
          securityCode: spec.securityCode,
          realtimeSources: spec.realtimeSources,
        });
      }
    }

    const minuteEvents: RealtimeMinuteBarEvent[] = [];
    const seenMinuteKeys = new Set<string>();

    for (const sec of uniqueSecurities.values()) {
      for (const source of sec.realtimeSources) {
        const key = closedCandleKey(
          currentTradingDayYmd,
          source,
          sec.securityId,
        );
        const rawMap = await this.redis.client.hgetall(key);
        const entries = Object.entries(rawMap);
        if (entries.length === 0) {
          continue;
        }

        for (const [timestampText, rawJson] of entries) {
          const timestampMs = Number(timestampText);
          if (!Number.isSafeInteger(timestampMs)) {
            throw new TypeError('closed-candle hash field must be epoch ms');
          }
          const timestamp = new Date(timestampMs);
          if (formatTradingDayString(timestamp) !== currentTradingDayYmd) {
            continue;
          }

          const dedupeKey = buildRealtimeBarIdempotencyKey(
            sec.securityCode,
            MINUTE_PERIOD,
            timestampMs,
          );
          if (seenMinuteKeys.has(dedupeKey)) {
            continue;
          }
          seenMinuteKeys.add(dedupeKey);

          const record = decodeRealtimeClosedCandleRecordV1(
            JSON.parse(rawJson) as unknown,
          );
          const bar = buildIntradayMinuteBar(
            sec.securityCode,
            source,
            timestamp,
            record,
          );
          minuteEvents.push({
            securityCode: sec.securityCode,
            bar,
            barTimestampMs: timestampMs,
            effectiveMs: availabilityKey(bar).getTime(),
            status: REALTIME_BAR_STATUS_CLOSED,
          });
        }
        break;
      }
    }

    minuteEvents.sort((a, b) =>
      a.barTimestampMs !== b.barTimestampMs
        ? a.barTimestampMs - b.barTimestampMs
        : a.securityCode.localeCompare(b.securityCode),
    );
    return Object.freeze(minuteEvents);
  }

  private async loadOpeningAuctionOpenBatch(
    streamSpecs: readonly PortfolioHydrationStreamSpec[],
    currentTradingDayIso: string,
  ): Promise<OpeningAuctionBatchV1 | null> {
    if (typeof this.redis.client?.get !== 'function') {
      return null;
    }
    const seenIds = new Set<number>();
    const quotes: OpeningAuctionQuoteV1[] = [];
    for (const spec of streamSpecs) {
      if (seenIds.has(spec.securityId)) continue;
      seenIds.add(spec.securityId);
      const key = buildOpeningAuctionRedisKey(
        currentTradingDayIso,
        'qmt',
        spec.securityId,
      );
      const rawJson = await this.redis.client.get(key);
      if (!rawJson) continue;
      try {
        const parsed = JSON.parse(rawJson) as OpeningAuctionQuoteV1;
        const candidate: OpeningAuctionBatchV1 = {
          schemaVersion: 1,
          phase: 'OPEN_0925',
          tradingDay: currentTradingDayIso,
          batchId: `${currentTradingDayIso}:OPEN_0925`,
          emittedAtMs: parsed.capturedAtMs,
          complete: false,
          quotes: [parsed],
        };
        if (isOpeningAuctionBatchV1(candidate)) {
          quotes.push(parsed);
        }
      } catch (error) {
        this.logger.warn(
          {
            code: 'portfolio_hydration_auction_redis_parse_failed',
            key,
            error: error instanceof Error ? error.message : String(error),
          },
          'failed to parse opening auction quote from Redis during hydration',
        );
      }
    }
    if (quotes.length === 0) return null;
    return {
      schemaVersion: 1,
      phase: 'OPEN_0925',
      tradingDay: currentTradingDayIso,
      batchId: `${currentTradingDayIso}:OPEN_0925`,
      emittedAtMs: Math.max(...quotes.map((q) => q.capturedAtMs)),
      complete: quotes.length === seenIds.size,
      quotes,
    };
  }
}

/**
 * 依据注入式时钟 `now`、`lookbackDays` 及已加载历史/盘中事件，确定性计算活跃重放起点交易日与毫秒时间戳。
 */
export function resolveActiveFromWindow(
  now: Date,
  lookbackDays: number,
  historicalEvents: readonly RealtimeBarEvent[],
  intradayMinuteEvents: readonly RealtimeMinuteBarEvent[],
): {
  readonly activeFromTradingDay: string;
  readonly activeFromEffectiveMs: number;
} {
  const currentTradingDayIso = formatShanghaiDateString(now);
  const currentDayStart = shanghaiMidnightFromIso(currentTradingDayIso);
  const safeLookback = Math.max(1, Math.trunc(lookbackDays));

  const historicalDaySet = new Set<string>();
  for (const ev of historicalEvents) {
    const dayIso = formatShanghaiDateString(ev.bar.timestamp);
    if (dayIso < currentTradingDayIso) {
      historicalDaySet.add(dayIso);
    }
  }
  const observedHistDays = [...historicalDaySet].sort();

  const includeToday =
    intradayMinuteEvents.length > 0 || isShanghaiWeekday(currentDayStart);
  const sessionDays = includeToday
    ? [...observedHistDays, currentTradingDayIso]
    : observedHistDays;

  const activeFromTradingDay =
    sessionDays.length >= safeLookback
      ? sessionDays[sessionDays.length - safeLookback]
      : computeWeekdayLookbackIso(
          currentTradingDayIso,
          safeLookback,
          includeToday,
        );

  return {
    activeFromTradingDay,
    activeFromEffectiveMs:
      shanghaiMidnightFromIso(activeFromTradingDay).getTime(),
  };
}

/**
 * 逐笔比对 `virtual_fill_events` 历史虚拟成交与 `RealtimePortfolioRuntime.getAllFills()`。
 */
export function compareVirtualFillsAgainstRuntime(
  activeFromTradingDay: string,
  dbFills: readonly VirtualFillEventEntity[],
  runtimeFills: readonly BrokerFillRecord[],
): PortfolioFillReconciliationReport {
  const mismatches: PortfolioFillReconciliationMismatch[] = [];
  let matchedCount = 0;
  const maxLen = Math.max(dbFills.length, runtimeFills.length);

  for (let i = 0; i < maxLen; i += 1) {
    const dbFill = dbFills[i];
    const rtFill = runtimeFills[i];

    if (dbFill && !rtFill) {
      mismatches.push({
        index: i,
        reason: RECONCILE_REASON_MISSING_IN_RUNTIME,
        dbFill: summarizeDbFill(dbFill),
      });
      continue;
    }

    if (!dbFill && rtFill) {
      mismatches.push({
        index: i,
        reason: RECONCILE_REASON_EXTRA_IN_RUNTIME,
        runtimeFill: summarizeRuntimeFill(rtFill),
      });
      continue;
    }

    if (!dbFill || !rtFill) {
      continue;
    }

    const dbPriceLi = parseYuanPriceToLi(dbFill.price);
    const dbNetAmountLi = parseBigIntString(dbFill.netAmount);
    const isMatch =
      securityCodesMatch(dbFill.securityCode, rtFill.securityCode) &&
      dbFill.side === rtFill.side &&
      dbFill.quantity === rtFill.shares &&
      dbPriceLi !== null &&
      dbPriceLi === rtFill.priceLi &&
      dbNetAmountLi !== null &&
      dbNetAmountLi === rtFill.netCashDeltaLi &&
      // 存量行 strategy_id = '' 视为未归属，不参与跨策略比对；仅非空时拦截不一致。
      (!dbFill.strategyId || dbFill.strategyId === rtFill.strategyId);

    if (isMatch) {
      matchedCount += 1;
    } else {
      mismatches.push({
        index: i,
        reason: RECONCILE_REASON_FIELD_MISMATCH,
        dbFill: summarizeDbFill(dbFill),
        runtimeFill: summarizeRuntimeFill(rtFill),
      });
    }
  }

  return Object.freeze({
    activeFromTradingDay,
    dbFillCount: dbFills.length,
    runtimeFillCount: runtimeFills.length,
    matchedCount,
    mismatchCount: mismatches.length,
    mismatches: Object.freeze(mismatches),
  });
}

function summarizeDbFill(
  fill: VirtualFillEventEntity,
): NonNullable<PortfolioFillReconciliationMismatch['dbFill']> {
  const priceLi = parseYuanPriceToLi(fill.price);
  return {
    id: fill.id,
    alertEventId: fill.alertEventId,
    portfolioId: fill.portfolioId,
    strategyId: fill.strategyId,
    securityCode: fill.securityCode,
    side: fill.side,
    quantity: fill.quantity,
    priceLi: priceLi !== null ? priceLi.toString() : fill.price,
    netAmountLi: fill.netAmount,
    tradingDay: normalizeVirtualFillTradingDay(fill.tradingDay),
  };
}

function summarizeRuntimeFill(
  fill: BrokerFillRecord,
): NonNullable<PortfolioFillReconciliationMismatch['runtimeFill']> {
  return {
    orderId: fill.orderId,
    strategyId: fill.strategyId,
    securityCode: fill.securityCode,
    side: fill.side,
    quantity: fill.shares,
    priceLi: fill.priceLi.toString(),
    netAmountLi: fill.netCashDeltaLi.toString(),
    effectiveTime: fill.effectiveTime.toISOString(),
  };
}

function parseYuanPriceToLi(rawPrice: string): Li | null {
  const numeric = Number(rawPrice);
  if (!Number.isFinite(numeric) || numeric < 0) {
    return null;
  }
  return yuanToLi(numeric);
}

function parseBigIntString(rawValue: string): bigint | null {
  try {
    return BigInt(rawValue);
  } catch {
    return null;
  }
}

function buildIntradayMinuteBar(
  securityCode: SecurityCode,
  source: StrategyRealtimeSource,
  timestamp: Date,
  record: RealtimeClosedCandleRecordV1,
): StrategyBar {
  return Object.freeze({
    securityCode,
    source,
    period: MINUTE_PERIOD,
    timestamp,
    open: record.o,
    high: record.h,
    low: record.l,
    close: record.c,
    volume: record.v,
    amount: record.a,
    type: STRATEGY_BAR_TYPE_COMPLETE,
  });
}

function shanghaiMidnightFromIso(dateIso: string): Date {
  return fromZonedTime(
    `${dateIso}${SHANGHAI_MIDNIGHT_SUFFIX}`,
    ASIA_SHANGHAI_TIMEZONE,
  );
}

function isShanghaiWeekday(date: Date): boolean {
  const day = toZonedTime(date, ASIA_SHANGHAI_TIMEZONE).getDay();
  return day !== SUNDAY_DAY_INDEX && day !== SATURDAY_DAY_INDEX;
}

function computeWeekdayLookbackIso(
  anchorIso: string,
  lookbackDays: number,
  includeAnchorIfWeekday: boolean,
): string {
  let cursorMs = shanghaiMidnightFromIso(anchorIso).getTime();
  let counted = 0;

  if (includeAnchorIfWeekday && isShanghaiWeekday(new Date(cursorMs))) {
    counted = 1;
    if (counted >= lookbackDays) {
      return anchorIso;
    }
  }

  for (let i = 0; i < MAX_WEEKDAY_LOOKBACK_ITERATIONS; i += 1) {
    cursorMs -= MS_PER_DAY;
    const candidate = new Date(cursorMs);
    if (isShanghaiWeekday(candidate)) {
      counted += 1;
      if (counted >= lookbackDays) {
        return formatShanghaiDateString(candidate);
      }
    }
  }

  return formatShanghaiDateString(new Date(cursorMs));
}

function parsePositiveInteger(
  raw: number | string | undefined,
  fallback: number,
): number {
  if (raw === undefined || raw === '') {
    return fallback;
  }
  const num = typeof raw === 'number' ? raw : Number(raw);
  return Number.isSafeInteger(num) && num > 0 ? num : fallback;
}

function extractVirtualFillEffectiveMs(
  fill: VirtualFillEventEntity,
): number | null {
  const rawFillTime =
    fill.instruction !== null &&
    typeof fill.instruction === 'object' &&
    'fillTime' in fill.instruction
      ? (fill.instruction as { readonly fillTime?: unknown }).fillTime
      : undefined;
  if (typeof rawFillTime === 'string') {
    const parsedMs = Date.parse(rawFillTime);
    if (!Number.isNaN(parsedMs)) {
      return parsedMs;
    }
  }
  return null;
}

function isDbFillAtOrAfterLedgerEpoch(
  fill: VirtualFillEventEntity,
  epochMs: number,
  epochDay: string,
): boolean {
  const day = normalizeVirtualFillTradingDay(fill.tradingDay);
  if (day > epochDay) {
    return true;
  }
  if (day < epochDay) {
    return false;
  }
  const parsedMs = extractVirtualFillEffectiveMs(fill);
  return parsedMs !== null && parsedMs >= epochMs;
}

function verifyLedgerConservationAfterRestore(
  _checkpoint: EngineStateCheckpointV1,
  snapshot: ReturnType<
    NonNullable<
      ReturnType<RealtimePortfolioHostService['getRuntime']>
    >['getLedgerSnapshot']
  > | null,
): PortfolioFillReconciliationMismatch[] {
  if (!snapshot) {
    return [];
  }
  const mismatches: PortfolioFillReconciliationMismatch[] = [];
  let sumAvailableCash = 0n;
  for (const value of snapshot.availableCashByStrategyLi.values()) {
    sumAvailableCash += value;
  }
  if (sumAvailableCash !== snapshot.totalPhysicalCashLi) {
    mismatches.push({
      index: 0,
      reason: RECONCILE_REASON_FIELD_MISMATCH,
    });
  }

  const logicalByCode = new Map<string, number>();
  for (const pos of snapshot.logicalPositions.values()) {
    logicalByCode.set(
      pos.securityCode,
      (logicalByCode.get(pos.securityCode) ?? 0) + pos.shares,
    );
  }
  for (const [code, phys] of snapshot.physicalPositions) {
    if ((logicalByCode.get(code) ?? 0) !== phys.totalShares) {
      mismatches.push({
        index: mismatches.length,
        reason: RECONCILE_REASON_FIELD_MISMATCH,
      });
    }
  }
  return mismatches;
}
