import { Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { In, Repository } from 'typeorm';
import {
  NotificationChannel,
  Security,
  StrategyAlertDelivery,
  StrategyAlertDeliveryStatus,
  StrategyAlertEvent,
  StrategyAlertStatus,
  StrategyDefinition,
  StrategySignal,
} from '@app/shared-data';
import { PERIOD_MINUTES } from '@app/constants';
import { toErrorMessage } from '@app/utils';
import {
  decodePortfolioAlertPayloadV1,
  isPortfolioFillCategory,
  PORTFOLIO_ALERT_CONTEXT_KEY,
  type AlertDeliveryChannel,
  type AlertDeliveryChannelJobV2,
  type PortfolioAlertPayloadV1,
} from '@app/contracts';
import {
  calculateExecutionFeesLi,
  yuanToLi,
  type AttributedSignal,
  type KernelSignal,
  type SignalContributor,
  type SignalGroupInput,
  type TradeInstruction,
  type TradingDecision,
} from '@app/strategy';
import { formatShanghaiDateString } from '@app/timezone';
import { foldVirtualFills } from '../trading/account-fold';
import type { VirtualFillEvent } from '../trading/fill-log.port';

import {
  CHANNEL_ADAPTERS,
  type ChannelAdapter,
  type ChannelMessage,
  type ChannelSendResult,
} from '../channels/channel-adapter.port';
import {
  renderPortfolioBarkMessage,
  renderPortfolioFeishuMessage,
  type PortfolioAlertRenderItem,
} from '../trading/portfolio-alert-renderer';
import {
  buildTradingManual,
  formatPeriod,
  renderTraceChain,
} from '../trading/trading-manual';
import {
  NOTIFICATION_VIRTUAL_SEED_CAPITAL_LI,
  NotificationTradingEngine,
  TRADING_ENGINE,
} from '../trading/trading-engine.provider';
import { VirtualFillLogService } from '../trading/virtual-fill-log.service';
import {
  buildPreSendDiagnostics,
  formatDiagnosticsFooter,
  formatDiagnosticsLogFields,
  type DeliveryLatencyDiagnostics,
  type DeliveryTimingContext,
} from './delivery-diagnostics';
import {
  NOTIFICATION_CLOCK,
  SYSTEM_NOTIFICATION_CLOCK,
  type NotificationClock,
} from './notification-clock';
import { NotificationDeliveryCounters } from './notification-delivery-counters';

const MAX_LAST_ERROR = 1024;
const RESONANCE_CONTRIBUTOR_SEPARATOR = ' + ';
const PORTFOLIO_FILL_INSTRUCTION_PREFIX = 'portfolio-fill-';
const PREPARED_KIND_PORTFOLIO = 'portfolio' as const;
const PREPARED_KIND_LEGACY = 'legacy' as const;
const SEND_STATUS_SENT = 'sent' as const;
const SEND_STATUS_TRANSIENT_FAILURE = 'transient_failure' as const;
const SEND_STATUS_PERMANENT_FAILURE = 'permanent_failure' as const;
const FALLBACK_ERROR_UNKNOWN = 'unknown';
const FALLBACK_ERROR_EXHAUSTED = 'exhausted retries';

interface AlertEvidenceItem {
  readonly alertEvent: StrategyAlertEvent;
  readonly signal: StrategySignal | null;
  readonly security: Security | null;
  readonly strategyDefinition: StrategyDefinition | null;
}

type PreparedDelivery =
  | {
      readonly kind: typeof PREPARED_KIND_PORTFOLIO;
      readonly channelMessage: ChannelMessage;
      readonly virtualFills: readonly VirtualFillEvent[];
      readonly diagnostics: Omit<DeliveryLatencyDiagnostics, 'httpMs'>;
    }
  | {
      readonly kind: typeof PREPARED_KIND_LEGACY;
      readonly channelMessage: ChannelMessage;
      readonly decision: TradingDecision;
      readonly securityId: number;
      readonly securityCode: string;
      readonly tradingDay: string;
      readonly diagnostics: Omit<DeliveryLatencyDiagnostics, 'httpMs'>;
    };

/**
 * Handles deliver.channel for one (group, channel) job (V2): loads the whole
 * group's evidence, builds ONE channel-neutral grouped message, calls the channel
 * adapter once, writes the per-channel delivery result for every delivered row
 * (same providerMessageId), records metrics, and reconciles each AlertEvent
 * aggregate status. Transient failures throw so BullMQ retries; permanent
 * failures and exhausted retries dead-letter without throwing (job completes;
 * the DB rows are the source of truth).
 */
@Injectable()
export class AlertChannelDeliveryService {
  private readonly logger = new Logger(AlertChannelDeliveryService.name);
  private readonly securityMutexTails = new Map<number, Promise<void>>();

  constructor(
    @InjectRepository(StrategyAlertEvent)
    private readonly alertEvents: Repository<StrategyAlertEvent>,
    @InjectRepository(StrategySignal)
    private readonly signals: Repository<StrategySignal>,
    @InjectRepository(Security)
    private readonly securities: Repository<Security>,
    @InjectRepository(StrategyAlertDelivery)
    private readonly deliveries: Repository<StrategyAlertDelivery>,
    @InjectRepository(StrategyDefinition)
    private readonly strategyDefinitions: Repository<StrategyDefinition>,
    @Inject(CHANNEL_ADAPTERS)
    private readonly adapters: readonly ChannelAdapter[],
    private readonly counters: NotificationDeliveryCounters,
    @Inject(TRADING_ENGINE)
    private readonly engine: NotificationTradingEngine,
    @Inject(NOTIFICATION_VIRTUAL_SEED_CAPITAL_LI)
    private readonly seedCapitalLi: bigint,
    private readonly fillLog: VirtualFillLogService,
    @Optional()
    @Inject(NOTIFICATION_CLOCK)
    private readonly clock: NotificationClock = SYSTEM_NOTIFICATION_CLOCK,
  ) {}

  async run(
    job: AlertDeliveryChannelJobV2,
    attemptsMade: number,
    maxAttempts: number,
    timing?: DeliveryTimingContext,
  ): Promise<void> {
    // Bridge the contract's pure literal union to the NotificationChannel enum
    // (used by the entity column + adapters). Values are guaranteed equal by decode.
    const channel = toNotificationChannel(job.channel);
    const rows = await this.deliveries.find({
      where: {
        strategyAlertEventId: In(job.alertEventIds),
        channel,
      },
    });
    if (rows.length === 0) return;
    const work = rows.filter(
      (row) =>
        row.status !== StrategyAlertDeliveryStatus.SENT &&
        row.status !== StrategyAlertDeliveryStatus.DEAD_LETTERED,
    );
    if (work.length === 0) {
      for (const row of rows) {
        await this.reconcile(row.strategyAlertEventId);
      }
      return; // idempotent skip: every row terminal (0 external HTTP calls)
    }

    const adapter = this.adapters.find((a) => a.channel === channel);
    if (!adapter) {
      // Short-circuit before loading evidence: no adapter for this channel.
      this.counters.recordDeadLetter(channel);
      for (const row of work) {
        await this.updateDeliveryStatus(
          row.id,
          StrategyAlertDeliveryStatus.DEAD_LETTERED,
          row.attemptCount,
          `no adapter configured for channel ${channel}`,
        );
        await this.reconcile(row.strategyAlertEventId);
      }
      return;
    }

    const initialAlertEventIds = work.map((row) => row.strategyAlertEventId);
    const alertEvents = await this.alertEvents.find({
      where: { id: In(initialAlertEventIds) },
    });
    if (alertEvents.length === 0) return;
    const signals = await this.signals.find({
      where: { id: In(alertEvents.map((event) => event.strategySignalId)) },
    });
    const signalsById = new Map(signals.map((signal) => [signal.id, signal]));
    const securityIds = [
      ...new Set(signals.map((signal) => signal.securityId)),
    ];
    const definitionIds = [
      ...new Set(signals.map((signal) => signal.strategyDefinitionId)),
    ];
    const lockSecurityIds = [
      ...new Set([job.group.securityId, ...securityIds]),
    ].sort((a, b) => a - b);

    await this.withSecurityLocks(lockSecurityIds, async () => {
      // 发送前锁内强状态门禁：防止并发 deliver.channel 在锁外同时读到 PENDING 造成双重外部推送
      const freshRows = await this.deliveries.find({
        where: {
          strategyAlertEventId: In(initialAlertEventIds),
          channel,
        },
      });
      const activeWork = freshRows.filter(
        (row) =>
          row.status !== StrategyAlertDeliveryStatus.SENT &&
          row.status !== StrategyAlertDeliveryStatus.DEAD_LETTERED,
      );
      if (activeWork.length === 0) {
        for (const row of freshRows) {
          await this.reconcile(row.strategyAlertEventId);
        }
        return;
      }

      const activeEventIdSet = new Set(
        activeWork.map((row) => row.strategyAlertEventId),
      );
      const alertEventIds = activeWork.map((row) => row.strategyAlertEventId);
      const activeAlertEvents = alertEvents.filter((event) =>
        activeEventIdSet.has(event.id),
      );
      if (activeAlertEvents.length === 0) return;

      const securities = await this.securities.find({
        where: { id: In(securityIds) },
      });
      const securitiesById = new Map(securities.map((s) => [s.id, s]));
      const definitions = await this.strategyDefinitions.find({
        where: { id: In(definitionIds) },
      });
      const definitionsById = new Map(definitions.map((d) => [d.id, d]));

      const items: AlertEvidenceItem[] = [];
      for (const event of activeAlertEvents) {
        const signal = signalsById.get(event.strategySignalId) ?? null;
        items.push({
          alertEvent: event,
          signal,
          security: signal
            ? (securitiesById.get(signal.securityId) ?? null)
            : null,
          strategyDefinition: signal
            ? (definitionsById.get(signal.strategyDefinitionId) ?? null)
            : null,
        });
      }

      const prepared = await this.prepareDelivery(
        job.group,
        channel,
        items,
        timing,
      );
      const sendStartedAtMs = this.clock.now().getTime();
      let result: ChannelSendResult;
      try {
        result = await adapter.send(prepared.channelMessage);
      } catch (error) {
        result = {
          status: SEND_STATUS_TRANSIENT_FAILURE,
          error: toErrorMessage(error),
        };
      }
      const httpMs = Math.max(0, this.clock.now().getTime() - sendStartedAtMs);
      const diagLogFields = formatDiagnosticsLogFields({
        ...prepared.diagnostics,
        httpMs,
      });
      this.counters.recordAttempt(channel);

      if (result.status === SEND_STATUS_SENT) {
        // 先原子落库 SENT（防写 sent 后崩溃重跑导致二次外部推送），再幂等落盘虚拟成交与父事件收敛
        const sentAt = this.clock.now();
        for (const row of activeWork) {
          await this.deliveries.update(row.id, {
            status: StrategyAlertDeliveryStatus.SENT,
            attemptCount: row.attemptCount + 1,
            providerMessageId: result.providerMessageId ?? null,
            sentAt,
            lastError: null,
          });
        }
        this.counters.recordSent(channel);

        if (prepared.kind === PREPARED_KIND_PORTFOLIO) {
          for (const fill of prepared.virtualFills) {
            await this.fillLog.append(fill);
          }
        } else {
          // 兼容旧单标路径（REQ-LEDGER-04）：仅在渠道投递成功后写入虚拟成交回填
          for (const instruction of prepared.decision.instructions) {
            await this.appendAssumedFill(
              instruction,
              prepared.securityId,
              prepared.securityCode,
              prepared.tradingDay,
            );
          }
        }

        for (const row of activeWork) {
          await this.reconcile(row.strategyAlertEventId);
        }
        this.logger.log(
          `delivered group channel=${channel} status=${result.status} events=[${alertEventIds.join(',')}] attempt=${attemptsMade + 1} ${diagLogFields}`,
        );
        return;
      }

      const isLastAttempt = attemptsMade + 1 >= maxAttempts;
      const terminal =
        result.status === SEND_STATUS_PERMANENT_FAILURE || isLastAttempt;
      const newStatus = terminal
        ? StrategyAlertDeliveryStatus.DEAD_LETTERED
        : StrategyAlertDeliveryStatus.FAILED;
      this.counters.recordFailure(channel);
      for (const row of activeWork) {
        await this.updateDeliveryStatus(
          row.id,
          newStatus,
          row.attemptCount + 1,
          result.error,
        );
        await this.reconcile(row.strategyAlertEventId);
      }

      if (result.status === SEND_STATUS_TRANSIENT_FAILURE && !terminal) {
        this.logger.warn(
          `transient delivery failure channel=${channel} status=${result.status} events=[${alertEventIds.join(',')}] attempt=${attemptsMade + 1} ${diagLogFields}: ${result.error ?? FALLBACK_ERROR_UNKNOWN}`,
        );
        throw new Error(
          `transient delivery failure channel=${channel} status=${result.status} events=[${alertEventIds.join(',')}] ${diagLogFields}: ${result.error ?? FALLBACK_ERROR_UNKNOWN}`,
        );
      }
      this.counters.recordDeadLetter(channel);
      this.logger.warn(
        `delivery dead-lettered channel=${channel} status=${result.status} events=[${alertEventIds.join(',')}] ${diagLogFields}: ${result.error ?? FALLBACK_ERROR_EXHAUSTED}`,
      );
    });
  }

  private async withSecurityLocks<T>(
    sortedSecurityIds: readonly number[],
    operation: () => Promise<T>,
  ): Promise<T> {
    const acquireNext = (index: number): Promise<T> => {
      if (index >= sortedSecurityIds.length) {
        return operation();
      }
      const securityId = sortedSecurityIds[index];
      const prior =
        this.securityMutexTails.get(securityId) ?? Promise.resolve();
      let release!: () => void;
      const current = new Promise<void>((resolve) => {
        release = resolve;
      });
      const tail = prior.then(() => current);
      this.securityMutexTails.set(securityId, tail);
      return prior.then(async () => {
        try {
          return await acquireNext(index + 1);
        } finally {
          release();
          if (this.securityMutexTails.get(securityId) === tail) {
            this.securityMutexTails.delete(securityId);
          }
        }
      });
    };
    return acquireNext(0);
  }

  /**
   * 投递内容与账本计划路由（S3-C）：
   * - 优先经 `decodePortfolioAlertPayloadV1` 识别组合权威事件：严禁调用 `engine.decide()`，
   *   直接渲染飞书/Bark 专属结构化消息，并仅对 `BUY_FILL`/`SELL_FILL` 生成精确整数厘成交写入计划；
   * - 非组合事件回退旧单标路径（采用 `fillLog.loadAll()` 修复共享资金池现金失真）。
   */
  private async prepareDelivery(
    group: {
      readonly securityId: number;
      readonly effectiveTime: string;
      readonly tradingDay?: string;
    },
    channel: NotificationChannel,
    items: readonly AlertEvidenceItem[],
    timing?: DeliveryTimingContext,
  ): Promise<PreparedDelivery> {
    const portfolioDecoded: Array<{
      readonly item: AlertEvidenceItem;
      readonly payload: PortfolioAlertPayloadV1;
    }> = [];
    for (const item of items) {
      const snapshot = item.signal?.contextSnapshot;
      const rawPortfolio =
        snapshot && typeof snapshot === 'object'
          ? (snapshot as Record<string, unknown>)[PORTFOLIO_ALERT_CONTEXT_KEY]
          : undefined;
      const payload = decodePortfolioAlertPayloadV1(rawPortfolio);
      if (payload !== null) {
        portfolioDecoded.push({ item, payload });
      }
    }

    if (portfolioDecoded.length > 0) {
      return this.preparePortfolioDelivery(
        group,
        channel,
        items,
        portfolioDecoded,
        timing,
      );
    }

    return this.decideAndRenderLegacy(group, items, timing);
  }

  private preparePortfolioDelivery(
    group: {
      readonly securityId: number;
      readonly effectiveTime: string;
      readonly tradingDay?: string;
    },
    channel: NotificationChannel,
    items: readonly AlertEvidenceItem[],
    portfolioDecoded: readonly {
      readonly item: AlertEvidenceItem;
      readonly payload: PortfolioAlertPayloadV1;
    }[],
    timing?: DeliveryTimingContext,
  ): PreparedDelivery {
    const effectiveTime = new Date(group.effectiveTime);
    const isDailyClose = portfolioDecoded.every(
      (entry) => entry.payload.period === PERIOD_MINUTES['1d'],
    );
    const signalAt = resolveLatestSignalAt(items, effectiveTime);
    const diagnostics = buildPreSendDiagnostics({
      effectiveTime,
      isDailyClose,
      signalAt,
      timing,
      nowMs: this.clock.now().getTime(),
    });

    const renderItems: PortfolioAlertRenderItem[] = portfolioDecoded.map(
      ({ item, payload }) => ({
        payload,
        securityName: item.security?.name,
        strategyName: item.strategyDefinition?.name,
      }),
    );

    let channelMessage: ChannelMessage;
    if (channel === NotificationChannel.BARK) {
      const rendered = renderPortfolioBarkMessage(renderItems);
      channelMessage = {
        title: rendered.title,
        text: rendered.text,
        group: rendered.group,
        level: rendered.level,
        severity: rendered.severity,
      };
    } else {
      const rendered = renderPortfolioFeishuMessage(renderItems);
      channelMessage = {
        title: rendered.title,
        text: `${rendered.text}\n${formatDiagnosticsFooter(diagnostics)}`,
        group: rendered.group,
        severity: rendered.severity,
      };
    }

    // 仅 BUY_FILL / SELL_FILL 允许写入 virtual_fill_events；
    // BUY_INTENT / SELL_INTENT / RISK_EXIT 绝不伪造 assumed_close 成交。
    const virtualFills: VirtualFillEvent[] = [];
    for (const { item, payload } of portfolioDecoded) {
      if (
        !isPortfolioFillCategory(payload.eventCategory) ||
        payload.fill === undefined
      ) {
        continue;
      }
      virtualFills.push({
        idempotencyKey: String(item.alertEvent.id),
        securityId: item.signal?.securityId ?? group.securityId,
        securityCode: payload.securityCode,
        side: payload.fill.side,
        quantity: payload.fill.quantity,
        priceLi: BigInt(payload.fill.priceLi),
        feesLi: BigInt(payload.fill.feesLi),
        netAmountLi: BigInt(payload.fill.netAmountLi),
        tradingDay: payload.tradingDay,
        fillTime: new Date(payload.fill.fillTime),
        instruction: {
          instructionId: `${PORTFOLIO_FILL_INSTRUCTION_PREFIX}${item.alertEvent.id}`,
          action: payload.fill.side,
          reason: payload.fill.originReason ?? payload.eventCategory,
          strategyName: item.strategyDefinition?.name ?? payload.strategyId,
          periodLabel: formatPeriod(payload.period),
        },
      });
    }

    return {
      kind: PREPARED_KIND_PORTFOLIO,
      channelMessage,
      virtualFills,
      diagnostics,
    };
  }

  /**
   * 旧单标兼容路径（REQ-ADAPT-02）：证据 → 归因信号组 → 全账户共享资金池 fold 快照 →
   * engine.decide → 交易手册渲染（只读无副作用；虚拟成交回填严格延后至 send 成功）。
   */
  private async decideAndRenderLegacy(
    group: {
      readonly securityId: number;
      readonly effectiveTime: string;
      readonly tradingDay?: string;
    },
    items: readonly AlertEvidenceItem[],
    timing?: DeliveryTimingContext,
  ): Promise<PreparedDelivery> {
    const effectiveTime = new Date(group.effectiveTime);
    const tradingDay =
      group.tradingDay ?? formatShanghaiDateString(effectiveTime);
    const securityId = group.securityId;
    const first = items.find((item) => item.signal !== null) ?? items[0];
    const securityCode = first?.security?.code ?? String(securityId);
    const securityName = first?.security?.name ?? '';

    const attributed: AttributedSignal[] = items.map((item) =>
      this.toAttributed(item, effectiveTime),
    );
    const signalGroup: SignalGroupInput = {
      securityId,
      securityCode,
      effectiveTime,
      tradingDay,
      signals: attributed,
    };

    const fillEvents =
      typeof this.fillLog.loadAll === 'function'
        ? await this.fillLog.loadAll()
        : await this.fillLog.loadBySecurity(securityId);
    // 排除属于当前批次自身的成交记录（应对多渠道扇出与重试）：
    // 若兄弟渠道已抢先回填或此前 attempt 曾写入成交，fold 快照必须排除当前组，
    // 确保 engine.decide 始终基于组前历史状态求值，杜绝 ALREADY_HOLDING 自拒绝（REQ-LEDGER-03）。
    const currentAlertEventIds = new Set(
      items.map((item) => String(item.alertEvent.id)),
    );
    const priorFills = fillEvents.filter(
      (fill) => !currentAlertEventIds.has(fill.idempotencyKey),
    );
    const snapshot = foldVirtualFills(
      priorFills,
      this.seedCapitalLi,
      tradingDay,
    );
    const decision = await this.engine.decide(signalGroup, snapshot);

    const nonNullSignals = items.filter((i) => i.signal !== null);
    const isDailyClose =
      nonNullSignals.length > 0 &&
      nonNullSignals.every((i) => i.signal!.period === PERIOD_MINUTES['1d']);
    const signalAt = resolveLatestSignalAt(items, effectiveTime);
    const diagnostics = buildPreSendDiagnostics({
      effectiveTime,
      isDailyClose,
      signalAt,
      timing,
      nowMs: this.clock.now().getTime(),
    });

    const manualText = buildTradingManual({
      securityId,
      securityCode,
      securityName,
      effectiveTime,
      isDailyClose,
      decision,
    });
    const message = `${manualText}\n${formatDiagnosticsFooter(diagnostics)}`;
    return {
      kind: PREPARED_KIND_LEGACY,
      channelMessage: { text: message },
      decision,
      securityId,
      securityCode,
      tradingDay,
      diagnostics,
    };
  }

  private toAttributed(
    item: {
      readonly alertEvent: StrategyAlertEvent;
      readonly signal: StrategySignal | null;
      readonly security: Security | null;
      readonly strategyDefinition: StrategyDefinition | null;
    },
    effectiveTime: Date,
  ): AttributedSignal {
    const signal = item.signal;
    const ctx = (signal?.contextSnapshot ?? {}) as Record<string, unknown>;
    const ctxTriggerPrice = ctx.triggerPrice;
    const triggerPrice =
      typeof ctxTriggerPrice === 'number' && ctxTriggerPrice > 0
        ? ctxTriggerPrice
        : 0; // 缺失 → 引擎 priceGate 显式 INVALID_PRICE 拒绝（可审计）
    const ctxPivotPrice = ctx.pivotPrice;
    const pivotPrice =
      typeof ctxPivotPrice === 'number' && Number.isFinite(ctxPivotPrice)
        ? ctxPivotPrice
        : null;
    const pivotTime = signal?.pivotTime
      ? signal.pivotTime instanceof Date
        ? signal.pivotTime.toISOString()
        : String(signal.pivotTime)
      : null;
    const kernelLike: KernelSignal = {
      definitionId: signal?.strategyDefinitionId ?? 0,
      versionId: signal?.strategyVersionId ?? 0,
      signalKind: signal?.signalKind ?? 'entry',
      signalTime: signal?.signalTime ?? effectiveTime,
      triggerPrice,
      pivotTime,
      pivotPrice,
      signalType: signal?.signalType ?? 'signal',
      decisionTrace: (signal?.decisionTrace ?? {}) as Record<string, unknown>,
      contextSnapshot: signal?.contextSnapshot ?? {},
      ruleSnapshot: signal?.ruleSnapshot ?? {},
    };
    return {
      idempotencyKey: String(item.alertEvent.id),
      signal: kernelLike,
      attribution: {
        strategyName: item.strategyDefinition?.name ?? '',
        periodLabel: formatPeriod(signal?.period),
        traceChain: renderTraceChain(signal),
      },
    };
  }

  /**
   * 线上实时投递估算记账（assumed_close 口径）：按指令参考价 instruction.referencePrice
   *（触发 Bar close）写入 virtual_fill_events；离线回测另由 SimulatedBroker 按 Next-Bar Open 撮合。
   */
  private async appendAssumedFill(
    instruction: TradeInstruction,
    securityId: number,
    securityCode: string,
    tradingDay: string,
  ): Promise<void> {
    const priceLi = yuanToLi(instruction.referencePrice);
    const fees = calculateExecutionFeesLi(
      instruction.action,
      priceLi,
      instruction.quantity,
      securityCode,
    );
    const turnoverLi = priceLi * BigInt(instruction.quantity);
    const netAmountLi =
      instruction.action === 'BUY'
        ? -(turnoverLi + fees.totalFeesLi)
        : turnoverLi - fees.totalFeesLi;
    const contributors = instruction.contributors;
    const instructionSnapshot: NonNullable<VirtualFillEvent['instruction']> = {
      instructionId: instruction.instructionId,
      action: instruction.action,
      reason: instruction.reason,
      strategyName: instruction.attribution.strategyName,
      periodLabel: instruction.attribution.periodLabel,
      ...(contributors && contributors.length > 1
        ? {
            contributorKeys: contributors.map((c) => c.idempotencyKey),
            contributorsSummary: formatContributorsSummary(contributors),
          }
        : {}),
    };
    await this.fillLog.append({
      idempotencyKey: instruction.idempotencyKey,
      securityId,
      securityCode,
      side: instruction.action,
      quantity: instruction.quantity,
      priceLi,
      feesLi: fees.totalFeesLi,
      netAmountLi,
      tradingDay,
      instruction: instructionSnapshot,
    });
  }

  private async updateDeliveryStatus(
    id: number,
    status: StrategyAlertDeliveryStatus,
    attemptCount: number,
    error?: string,
  ): Promise<void> {
    await this.deliveries.update(id, {
      status,
      attemptCount,
      lastError: truncate(error),
    });
  }

  private async reconcile(alertEventId: number): Promise<void> {
    const all = await this.deliveries.find({
      where: { strategyAlertEventId: alertEventId },
    });
    if (all.length === 0) return;
    const anyDeadLetter = all.some(
      (d) => d.status === StrategyAlertDeliveryStatus.DEAD_LETTERED,
    );
    const expectedChannels =
      this.adapters.length > 0 ? this.adapters.length : 1;
    const allSent =
      all.length >= expectedChannels &&
      all.every((d) => d.status === StrategyAlertDeliveryStatus.SENT);
    let next: StrategyAlertStatus | null = null;
    if (anyDeadLetter) next = StrategyAlertStatus.FAILED;
    else if (allSent) next = StrategyAlertStatus.DELIVERED;
    if (next) await this.alertEvents.update(alertEventId, { status: next });
  }
}

function resolveLatestSignalAt(
  items: readonly {
    readonly alertEvent: StrategyAlertEvent;
    readonly signal: StrategySignal | null;
  }[],
  fallback: Date,
): Date {
  const toValidDate = (value: unknown): Date | null =>
    value instanceof Date && Number.isFinite(value.getTime()) ? value : null;

  let latestEventAt: Date | null = null;
  let latestSignalAt: Date | null = null;
  for (const item of items) {
    const eventAt = toValidDate(item.alertEvent?.createdAt);
    if (
      eventAt &&
      (!latestEventAt || eventAt.getTime() > latestEventAt.getTime())
    ) {
      latestEventAt = eventAt;
    }
    const signalAt = toValidDate(item.signal?.createdAt);
    if (
      signalAt &&
      (!latestSignalAt || signalAt.getTime() > latestSignalAt.getTime())
    ) {
      latestSignalAt = signalAt;
    }
  }
  return latestEventAt ?? latestSignalAt ?? fallback;
}

function truncate(error?: string): string | null {
  if (!error) return null;
  return error.length > MAX_LAST_ERROR ? error.slice(0, MAX_LAST_ERROR) : error;
}

function toNotificationChannel(
  channel: AlertDeliveryChannel,
): NotificationChannel {
  switch (channel) {
    case 'qq':
      return NotificationChannel.QQ;
    case 'wechat':
      return NotificationChannel.WECHAT;
    case 'feishu':
      return NotificationChannel.FEISHU;
    case 'bark':
      return NotificationChannel.BARK;
  }
}

function formatContributorsSummary(
  contributors: readonly SignalContributor[],
): string {
  const details = contributors
    .map((contributor) =>
      [
        contributor.attribution.strategyName,
        contributor.attribution.periodLabel,
        contributor.signalType,
      ]
        .filter(Boolean)
        .join(' '),
    )
    .join(RESONANCE_CONTRIBUTOR_SEPARATOR);
  return `共振(${contributors.length}): ${details}`;
}
