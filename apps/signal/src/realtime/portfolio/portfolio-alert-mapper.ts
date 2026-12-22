import {
  buildPortfolioAlertDedupeKeyV2,
  DEFAULT_PORTFOLIO_ID,
  PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
  PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
  PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
  PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
  PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
  PORTFOLIO_ALERT_CONTRACT_VERSION,
  PORTFOLIO_ALERT_SETTLEMENT_INTERNAL_NETTING,
  PORTFOLIO_ALERT_SETTLEMENT_INTRADAY_ENTRY,
  PORTFOLIO_ALERT_SETTLEMENT_INTRADAY_EXIT,
  PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION,
  PORTFOLIO_ALERT_SIDE_BUY,
  PORTFOLIO_ALERT_SIDE_SELL,
  portfolioSignalTypeForCategory,
  type PortfolioAlertAccountSnapshotV1,
  type PortfolioAlertEventCategory,
  type PortfolioAlertExecutionMode,
  type PortfolioAlertPayloadV1,
  type PortfolioAlertSettlementSource,
  type PortfolioAlertSide,
} from '@app/contracts';
import type { RealtimeStrategyMode } from '@app/config';
import type {
  SecurityIdentityMap,
  StrategyMarketSource,
  StrategyRealtimeSource,
} from '@app/market-data';
import {
  encodeEntryAnchorEnvelopeJson,
  encodeStrategySecurityKey,
  type BrokerExecutionMode,
  type BrokerFillRecord,
  type DecisionFlowCapturedSignal,
  type InMemoryRiskLockoutRegistry,
  type InternalNettingReceipt,
  type PortfolioExitSignalEvent,
  type PortfolioStepResult,
  type PositionExitEvaluationInput,
  type PositionExitEvaluationResult,
  type PositionExitPlugin,
  type SecurityCode,
  type SecurityLotSizeMap,
  type StrategyId,
  type TargetIntent,
} from '@app/portfolio-engine';
import type { ShadowStrategyCandidate } from '@app/signal';
import { liToYuan } from '@app/strategy';
import {
  buildDeferredSellKey,
  resolveCanonicalSignalTime,
  resolveStepPeriod,
} from './portfolio-host-options';
import {
  resolvePlannedOrderPreviewsForStep,
  type PlannedOrderPreview,
  type StepCaptureState,
} from './portfolio-order-preview';
import {
  ACTION_BUY,
  ACTION_SELL,
  DECISION_STATUS_EMITTED,
  DEFAULT_EXIT_LOCKOUT_REASON,
  DEFAULT_REALTIME_SOURCE,
  FALLBACK_RISK_EXIT_KIND,
  FALLBACK_RISK_EXIT_REASON,
  INTENT_SOURCE_RISK_EXIT,
  SIGNAL_KIND_ENTRY,
  SIGNAL_KIND_EXIT,
  STRATEGY_BAR_TYPE_COMPLETE,
} from './realtime-portfolio.constants';
import type { RealtimePortfolioDecisionOutput } from './realtime-portfolio-host.types';

const BROAD_INDEX_PROXY_CODES: ReadonlySet<string> = new Set(['000001.SH']);

export interface RegisteredStrategyMetadata {
  readonly strategyId: StrategyId;
  readonly definitionId: number;
  readonly versionId: number;
  readonly period: number;
  readonly universeCodes: readonly SecurityCode[];
  readonly sources: readonly StrategyMarketSource[];
  readonly realtimeSources: readonly StrategyRealtimeSource[];
  readonly ruleSnapshot: Readonly<Record<string, unknown>>;
}

export interface PortfolioAlertMapperContext {
  readonly mode: RealtimeStrategyMode;
  readonly executionMode: BrokerExecutionMode | undefined;
  readonly lotSizeBySecurity: SecurityLotSizeMap;
  readonly identityMap: SecurityIdentityMap;
  readonly strategyMetaById: ReadonlyMap<
    StrategyId,
    RegisteredStrategyMetadata
  >;
  readonly lockoutRegistry: InMemoryRiskLockoutRegistry | null;
  readonly priorDeferredSellKeys: ReadonlySet<string>;
}

export function wrapExitPluginForSignalCapture(
  plugin: PositionExitPlugin,
  getCapture: () => StepCaptureState | null,
): PositionExitPlugin {
  const capture = (
    input: PositionExitEvaluationInput,
    res: PositionExitEvaluationResult | undefined,
  ): void => {
    const cap = getCapture();
    const intent = res?.overrideIntent;
    if (!cap || !intent) return;
    const bar = input.slice.barsBySecurity.get(input.position.securityCode);
    const exitKind = intent.reason ?? FALLBACK_RISK_EXIT_KIND;
    cap.exitSignals.push({
      strategyId: intent.strategyId,
      securityCode: intent.securityCode,
      signalTime: bar?.timestamp ?? input.slice.effectiveTime,
      effectiveTime: input.slice.effectiveTime,
      triggerPrice:
        bar && Number.isFinite(bar.close) && bar.close > 0 ? bar.close : 0,
      originPluginId: intent.originPluginId ?? plugin.id,
      ruleId: `${plugin.id}:${exitKind}`,
      exitKind,
      reason: intent.reason ?? FALLBACK_RISK_EXIT_REASON,
      badgeText: `防守出场·${exitKind}`,
    });
  };
  return {
    id: plugin.id,
    evaluateExit: (input) => {
      const res = plugin.evaluateExit(input) as
        | PositionExitEvaluationResult
        | PromiseLike<PositionExitEvaluationResult>;
      if (
        res &&
        typeof (res as PromiseLike<PositionExitEvaluationResult>).then ===
          'function'
      ) {
        return (res as PromiseLike<PositionExitEvaluationResult>).then((r) => {
          capture(input, r);
          return r;
        }) as unknown as PositionExitEvaluationResult;
      }
      capture(input, res as PositionExitEvaluationResult);
      return res as PositionExitEvaluationResult;
    },
  };
}

const omitUndefined = <T extends Record<string, unknown>>(obj: T): T =>
  Object.fromEntries(
    Object.entries(obj).filter(([, v]) => v !== undefined),
  ) as T;

function makePortfolioAlertBase(
  step: PortfolioStepResult,
  strategyId: StrategyId,
  securityCode: SecurityCode,
  period: number,
  eventCategory: PortfolioAlertEventCategory,
  effectiveTime: Date,
) {
  return {
    contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
    eventCategory,
    securityCode,
    period,
    tickKind: step.tickKind,
    effectiveTime: effectiveTime.toISOString(),
    tradingDay: step.tradingDay,
    strategyId,
    portfolioId: DEFAULT_PORTFOLIO_ID,
    accountSnapshot: buildPortfolioAccountSnapshot(step, securityCode),
  } as const;
}

function makeCandidateDedupeKey(
  meta: RegisteredStrategyMetadata,
  securityId: number,
  period: number,
  tickKind: PortfolioStepResult['tickKind'],
  eventCategory: PortfolioAlertEventCategory,
  side: PortfolioAlertSide,
  effectiveMs: number,
  nextOrdinal: (tupleKey: string) => number,
): string {
  const tupleKey = `${meta.definitionId}:${meta.versionId}:${securityId}:${period}:${tickKind}:${meta.strategyId}:${eventCategory}:${side}:${effectiveMs}`;
  return buildPortfolioAlertDedupeKeyV2({
    definitionId: meta.definitionId,
    versionId: meta.versionId,
    securityId,
    period,
    tickKind,
    strategyId: meta.strategyId,
    eventCategory,
    side,
    effectiveMs,
    ordinal: nextOrdinal(tupleKey),
  });
}

export function mapStepsToCandidates(params: {
  readonly steps: readonly PortfolioStepResult[];
  readonly captured: StepCaptureState;
  readonly triggerSource: StrategyRealtimeSource | undefined;
  readonly context: PortfolioAlertMapperContext;
}): {
  readonly candidates: readonly ShadowStrategyCandidate[];
  readonly nextDeferredSellKeys: Set<string>;
} {
  const { steps, captured, triggerSource, context } = params;
  const candidates: ShadowStrategyCandidate[] = [];
  let currentDeferredSellKeys = context.priorDeferredSellKeys;

  for (const step of steps) {
    const ordinalByTuple = new Map<string, number>();
    const nextOrdinal = (tupleKey: string): number => {
      const current = ordinalByTuple.get(tupleKey) ?? 0;
      ordinalByTuple.set(tupleKey, current + 1);
      return current;
    };
    const stepCtx: PortfolioAlertMapperContext = {
      ...context,
      priorDeferredSellKeys: currentDeferredSellKeys,
    };

    for (const fill of step.fills) {
      const c = mapFillToCandidate(
        step,
        fill,
        triggerSource,
        nextOrdinal,
        stepCtx,
      );
      if (c !== null) candidates.push(c);
    }

    for (const receipt of step.nettingFills ?? []) {
      const netted = mapInternalNettingToCandidates(
        step,
        receipt,
        triggerSource,
        nextOrdinal,
        stepCtx,
      );
      candidates.push(...netted);
    }

    const plannedPreviews =
      step.finalIntents.length > 0
        ? resolvePlannedOrderPreviewsForStep({
            step,
            captured,
            executionMode: context.executionMode,
            lotSizeBySecurity: context.lotSizeBySecurity,
          })
        : undefined;
    for (const intent of step.finalIntents) {
      const c = mapIntentToCandidate({
        step,
        intent,
        alphaSignals: captured.alphaSignals,
        exitSignals: captured.exitSignals,
        barCloseByKey: captured.barCloseByKey,
        plannedPreviewByKey: plannedPreviews,
        triggerSource,
        nextOrdinal,
        context: stepCtx,
      });
      if (c !== null) candidates.push(c);
    }

    currentDeferredSellKeys = new Set(
      step.deferredSells.map((d) =>
        buildDeferredSellKey(d.order.strategyId, d.order.securityCode),
      ),
    );
  }

  return {
    candidates: Object.freeze(candidates),
    nextDeferredSellKeys: new Set(currentDeferredSellKeys),
  };
}

export function mapInternalNettingToCandidates(
  step: PortfolioStepResult,
  receipt: InternalNettingReceipt,
  triggerSource: StrategyRealtimeSource | undefined,
  nextOrdinal: (tupleKey: string) => number,
  context: PortfolioAlertMapperContext,
): readonly ShadowStrategyCandidate[] {
  const securityId = context.identityMap.findId(receipt.securityCode);
  if (securityId === undefined) return [];

  const legs: Array<{
    readonly strategyId: StrategyId;
    readonly side: PortfolioAlertSide;
    readonly eventCategory: PortfolioAlertEventCategory;
    readonly signalKind: typeof SIGNAL_KIND_ENTRY | typeof SIGNAL_KIND_EXIT;
    readonly netAmountLi: bigint;
  }> = [
    {
      strategyId: receipt.sellerStrategyId,
      side: PORTFOLIO_ALERT_SIDE_SELL,
      eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
      signalKind: SIGNAL_KIND_EXIT,
      netAmountLi: receipt.notionalLi,
    },
    {
      strategyId: receipt.buyerStrategyId,
      side: PORTFOLIO_ALERT_SIDE_BUY,
      eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
      signalKind: SIGNAL_KIND_ENTRY,
      netAmountLi: -receipt.notionalLi,
    },
  ];

  const out: ShadowStrategyCandidate[] = [];
  for (const leg of legs) {
    const meta = context.strategyMetaById.get(leg.strategyId);
    if (!meta) continue;

    const period = resolveStepPeriod(step.tickKind, meta.period);
    const portfolioAlert: PortfolioAlertPayloadV1 = Object.freeze({
      ...makePortfolioAlertBase(
        step,
        leg.strategyId,
        receipt.securityCode,
        period,
        leg.eventCategory,
        receipt.effectiveTime,
      ),
      fill: Object.freeze(
        omitUndefined({
          side: leg.side,
          quantity: receipt.shares,
          priceLi: receipt.referencePriceLi.toString(),
          grossAmountLi: receipt.notionalLi.toString(),
          feesLi: '0',
          netAmountLi: leg.netAmountLi.toString(),
          fillTime: receipt.effectiveTime.toISOString(),
          originReason: PORTFOLIO_ALERT_SETTLEMENT_INTERNAL_NETTING,
          executionMode: context.executionMode,
          settlementSource: PORTFOLIO_ALERT_SETTLEMENT_INTERNAL_NETTING,
        }),
      ),
    });

    out.push(
      Object.freeze({
        definitionId: meta.definitionId,
        versionId: meta.versionId,
        securityId,
        source: resolveCandidateSource(meta.realtimeSources, triggerSource),
        period,
        signalKind: leg.signalKind,
        signalTime: resolveCanonicalSignalTime(
          period,
          receipt.effectiveTime,
          step.tradingDay,
        ),
        triggerPrice: liToYuan(receipt.referencePriceLi),
        pivotTime: null,
        pivotPrice: null,
        signalType: portfolioSignalTypeForCategory(leg.eventCategory),
        barType: STRATEGY_BAR_TYPE_COMPLETE,
        decisionTrace: {
          status: DECISION_STATUS_EMITTED,
          eventCategory: leg.eventCategory,
          action: leg.side,
          portfolioStrategyId: leg.strategyId,
          counterpartyStrategyId:
            leg.side === PORTFOLIO_ALERT_SIDE_SELL
              ? receipt.buyerStrategyId
              : receipt.sellerStrategyId,
          shares: receipt.shares,
          priceLi: receipt.referencePriceLi.toString(),
          grossAmountLi: receipt.notionalLi.toString(),
          feesLi: '0',
          netAmountLi: leg.netAmountLi.toString(),
          settlementSource: PORTFOLIO_ALERT_SETTLEMENT_INTERNAL_NETTING,
        },
        contextSnapshot: Object.freeze({
          portfolioMode: context.mode,
          portfolioStrategyId: leg.strategyId,
          portfolioAlert,
        }),
        ruleSnapshot: meta.ruleSnapshot,
        dedupeKey: makeCandidateDedupeKey(
          meta,
          securityId,
          period,
          step.tickKind,
          leg.eventCategory,
          leg.side,
          receipt.effectiveTime.getTime(),
          nextOrdinal,
        ),
      }),
    );
  }
  return out;
}

export function mapFillToCandidate(
  step: PortfolioStepResult,
  fill: BrokerFillRecord,
  triggerSource: StrategyRealtimeSource | undefined,
  nextOrdinal: (tupleKey: string) => number,
  context: PortfolioAlertMapperContext,
): ShadowStrategyCandidate | null {
  const meta = context.strategyMetaById.get(fill.strategyId);
  const securityId = context.identityMap.findId(fill.securityCode);
  if (!meta || securityId === undefined) return null;

  const isBuy = fill.side === ACTION_BUY;
  const side: PortfolioAlertSide = isBuy
    ? PORTFOLIO_ALERT_SIDE_BUY
    : PORTFOLIO_ALERT_SIDE_SELL;
  const eventCategory: PortfolioAlertEventCategory = isBuy
    ? PORTFOLIO_ALERT_CATEGORY_BUY_FILL
    : PORTFOLIO_ALERT_CATEGORY_SELL_FILL;
  const period = resolveStepPeriod(step.tickKind, meta.period);
  const executionMode: PortfolioAlertExecutionMode | undefined =
    context.executionMode;
  const wasDeferred =
    !isBuy &&
    context.priorDeferredSellKeys.has(
      buildDeferredSellKey(fill.strategyId, fill.securityCode),
    );
  const settlementSource: PortfolioAlertSettlementSource =
    step.overnightSettlementOrderIds?.has(fill.orderId) === true
      ? PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION
      : !isBuy
        ? PORTFOLIO_ALERT_SETTLEMENT_INTRADAY_EXIT
        : PORTFOLIO_ALERT_SETTLEMENT_INTRADAY_ENTRY;

  let entryAnchors: Readonly<Record<string, unknown>> | undefined;
  if (isBuy) {
    const pos = step.ledgerSnapshot.logicalPositions.get(
      encodeStrategySecurityKey({
        strategyId: fill.strategyId,
        securityCode: fill.securityCode,
      }),
    );
    if (pos?.entryAnchors !== undefined) {
      entryAnchors = { ...encodeEntryAnchorEnvelopeJson(pos.entryAnchors) };
    }
  }

  const portfolioAlert: PortfolioAlertPayloadV1 = Object.freeze({
    ...makePortfolioAlertBase(
      step,
      fill.strategyId,
      fill.securityCode,
      period,
      eventCategory,
      fill.effectiveTime,
    ),
    fill: Object.freeze(
      omitUndefined({
        side,
        quantity: fill.shares,
        priceLi: fill.priceLi.toString(),
        grossAmountLi: fill.turnoverLi.toString(),
        feesLi: fill.fees.totalFeesLi.toString(),
        netAmountLi: fill.netCashDeltaLi.toString(),
        fillTime: fill.effectiveTime.toISOString(),
        deferred: wasDeferred ? true : undefined,
        originReason: fill.reason,
        executionMode,
        settlementSource,
        entryAnchors,
      }),
    ),
  });

  return Object.freeze({
    definitionId: meta.definitionId,
    versionId: meta.versionId,
    securityId,
    source: resolveCandidateSource(meta.realtimeSources, triggerSource),
    period,
    signalKind: isBuy ? SIGNAL_KIND_ENTRY : SIGNAL_KIND_EXIT,
    signalTime: resolveCanonicalSignalTime(
      period,
      fill.effectiveTime,
      step.tradingDay,
    ),
    triggerPrice: liToYuan(fill.priceLi),
    pivotTime: null,
    pivotPrice: null,
    signalType: portfolioSignalTypeForCategory(eventCategory),
    barType: STRATEGY_BAR_TYPE_COMPLETE,
    decisionTrace: {
      status: DECISION_STATUS_EMITTED,
      eventCategory,
      action: side,
      orderId: fill.orderId,
      portfolioStrategyId: fill.strategyId,
      shares: fill.shares,
      priceLi: fill.priceLi.toString(),
      grossAmountLi: fill.turnoverLi.toString(),
      feesLi: fill.fees.totalFeesLi.toString(),
      netAmountLi: fill.netCashDeltaLi.toString(),
      ...(wasDeferred ? { deferred: true } : {}),
      ...(fill.reason !== undefined ? { reason: fill.reason } : {}),
    },
    contextSnapshot: Object.freeze({
      portfolioMode: context.mode,
      portfolioStrategyId: fill.strategyId,
      portfolioAlert,
    }),
    ruleSnapshot: meta.ruleSnapshot,
    dedupeKey: makeCandidateDedupeKey(
      meta,
      securityId,
      period,
      step.tickKind,
      eventCategory,
      side,
      fill.effectiveTime.getTime(),
      nextOrdinal,
    ),
  });
}

export function mapIntentToCandidate(params: {
  readonly step: PortfolioStepResult;
  readonly intent: TargetIntent;
  readonly alphaSignals: readonly DecisionFlowCapturedSignal[];
  readonly exitSignals: readonly PortfolioExitSignalEvent[];
  readonly barCloseByKey: ReadonlyMap<string, number>;
  readonly plannedPreviewByKey:
    | ReadonlyMap<string, PlannedOrderPreview>
    | undefined;
  readonly triggerSource: StrategyRealtimeSource | undefined;
  readonly nextOrdinal: (tupleKey: string) => number;
  readonly context: PortfolioAlertMapperContext;
}): ShadowStrategyCandidate | null {
  const {
    step,
    intent,
    alphaSignals,
    exitSignals,
    barCloseByKey,
    plannedPreviewByKey,
    triggerSource,
    nextOrdinal,
    context,
  } = params;
  const meta = context.strategyMetaById.get(intent.strategyId);
  const securityId = context.identityMap.findId(intent.securityCode);
  if (!meta || securityId === undefined) return null;

  const stepEffectiveMs = step.effectiveTime.getTime();
  const matchedAlpha = alphaSignals.find(
    (s) =>
      s.strategyId === intent.strategyId &&
      s.securityCode === intent.securityCode &&
      s.effectiveTime.getTime() === stepEffectiveMs,
  );
  const matchedExit = exitSignals.find(
    (e) =>
      e.strategyId === intent.strategyId &&
      e.securityCode === intent.securityCode &&
      e.effectiveTime.getTime() === stepEffectiveMs,
  );
  const preview = plannedPreviewByKey?.get(
    `${intent.strategyId}:${intent.securityCode}`,
  );
  const isRiskExit =
    intent.source === INTENT_SOURCE_RISK_EXIT || intent.urgentRiskCut === true;

  let isSellIntent: boolean;
  if (!isRiskExit && intent.mode === 'WEIGHT') {
    if (preview === undefined) return null;
    isSellIntent = preview.side === PORTFOLIO_ALERT_SIDE_SELL;
  } else {
    isSellIntent =
      !isRiskExit &&
      ((intent.targetWeight !== undefined && intent.targetWeight <= 0) ||
        (intent.scaleCurrentPosition !== undefined &&
          intent.scaleCurrentPosition < 1) ||
        matchedAlpha?.signalKind === SIGNAL_KIND_EXIT);
  }
  const isExit = isRiskExit || isSellIntent;

  const eventCategory: PortfolioAlertEventCategory = isRiskExit
    ? PORTFOLIO_ALERT_CATEGORY_RISK_EXIT
    : isSellIntent
      ? PORTFOLIO_ALERT_CATEGORY_SELL_INTENT
      : PORTFOLIO_ALERT_CATEGORY_BUY_INTENT;
  const side: PortfolioAlertSide = isExit
    ? PORTFOLIO_ALERT_SIDE_SELL
    : PORTFOLIO_ALERT_SIDE_BUY;
  const period = isExit
    ? resolveStepPeriod(step.tickKind, meta.period)
    : (matchedAlpha?.triggerPeriod ?? meta.period);
  const fallbackLastPriceLi = step.ledgerSnapshot.physicalPositions.get(
    intent.securityCode,
  )?.lastPriceLi;
  const triggerPrice =
    [
      matchedAlpha?.triggerPrice,
      matchedExit?.triggerPrice,
      intent.entryAnchors?.signalAnchorPriceLi &&
      intent.entryAnchors.signalAnchorPriceLi > 0n
        ? liToYuan(intent.entryAnchors.signalAnchorPriceLi)
        : undefined,
      fallbackLastPriceLi && fallbackLastPriceLi > 0n
        ? liToYuan(fallbackLastPriceLi)
        : undefined,
      barCloseByKey.get(`${stepEffectiveMs}:${intent.securityCode}`),
    ].find((p): p is number => typeof p === 'number' && p > 0) ?? 0;
  const signalType = portfolioSignalTypeForCategory(eventCategory);

  const activeLocks = isRiskExit
    ? context.lockoutRegistry?.getActiveLocks({
        strategyId: intent.strategyId,
        securityCode: intent.securityCode,
      })
    : undefined;
  const lockoutReason = isRiskExit
    ? (activeLocks?.[0]?.rule.reason ??
      activeLocks?.[0]?.rule.kind ??
      DEFAULT_EXIT_LOCKOUT_REASON)
    : undefined;
  const resolvedExitKind =
    matchedExit?.exitKind ?? intent.reason ?? FALLBACK_RISK_EXIT_KIND;
  const resolvedIntentReason =
    matchedExit?.reason ?? intent.reason ?? matchedAlpha?.signalType;
  const resolvedOriginPluginId =
    intent.originPluginId ??
    matchedExit?.originPluginId ??
    matchedAlpha?.originPluginId;
  const executionMode: PortfolioAlertExecutionMode | undefined =
    context.executionMode;

  const decisionTrace: Record<string, unknown> = matchedAlpha
    ? {
        ...matchedAlpha.decisionTrace,
        eventCategory,
        portfolioStrategyId: intent.strategyId,
        intentSource: intent.source,
      }
    : matchedExit
      ? {
          status: DECISION_STATUS_EMITTED,
          eventCategory,
          action: ACTION_SELL,
          reason: matchedExit.reason,
          ruleId: matchedExit.ruleId,
          exitKind: matchedExit.exitKind,
          badgeText: matchedExit.badgeText,
          portfolioStrategyId: intent.strategyId,
          ...(lockoutReason !== undefined ? { lockoutReason } : {}),
          ...(matchedExit.evidence ? { evidence: matchedExit.evidence } : {}),
        }
      : {
          status: DECISION_STATUS_EMITTED,
          eventCategory,
          action: side,
          reason: resolvedIntentReason ?? signalType,
          portfolioStrategyId: intent.strategyId,
          ...(isRiskExit && lockoutReason !== undefined
            ? { lockoutReason }
            : {}),
        };

  const portfolioAlert = Object.freeze(
    omitUndefined({
      ...makePortfolioAlertBase(
        step,
        intent.strategyId,
        intent.securityCode,
        period,
        eventCategory,
        step.effectiveTime,
      ),
      intent: Object.freeze(
        omitUndefined({
          side,
          targetWeight: intent.targetWeight,
          scaleCurrentPosition: intent.scaleCurrentPosition,
          referencePrice: triggerPrice > 0 ? triggerPrice : undefined,
          reason: resolvedIntentReason,
          stage: intent.stage,
          urgentRiskCut:
            isRiskExit || intent.urgentRiskCut !== undefined
              ? (intent.urgentRiskCut ?? true)
              : undefined,
          originPluginId: resolvedOriginPluginId,
          exitKind: isRiskExit ? resolvedExitKind : undefined,
          executionMode,
          estimatedShares: preview?.estimatedShares,
          estimatedCapitalRatio: preview?.estimatedCapitalRatio,
          estimatedAmountLi: preview?.estimatedAmountLi?.toString(),
          signalIndexProxy: BROAD_INDEX_PROXY_CODES.has(intent.securityCode)
            ? true
            : undefined,
        }),
      ),
      riskExit: isRiskExit
        ? Object.freeze(
            omitUndefined({
              exitKind: resolvedExitKind,
              reason:
                matchedExit?.reason ??
                intent.reason ??
                FALLBACK_RISK_EXIT_REASON,
              urgentRiskCut: intent.urgentRiskCut ?? true,
              triggerPrice: triggerPrice > 0 ? triggerPrice : undefined,
              lockoutReason,
            }),
          )
        : undefined,
    }),
  ) as PortfolioAlertPayloadV1;

  return Object.freeze({
    definitionId: meta.definitionId,
    versionId: meta.versionId,
    securityId,
    source: resolveCandidateSource(meta.realtimeSources, triggerSource),
    period,
    signalKind: isExit
      ? SIGNAL_KIND_EXIT
      : (matchedAlpha?.signalKind ?? SIGNAL_KIND_ENTRY),
    signalTime:
      matchedAlpha?.signalTime ??
      matchedExit?.signalTime ??
      resolveCanonicalSignalTime(period, step.effectiveTime, step.tradingDay),
    triggerPrice,
    pivotTime: matchedAlpha?.pivotTime ?? null,
    pivotPrice: matchedAlpha?.pivotPrice ?? null,
    signalType,
    barType: STRATEGY_BAR_TYPE_COMPLETE,
    decisionTrace,
    contextSnapshot: Object.freeze(
      omitUndefined({
        ...(matchedAlpha?.contextSnapshot ?? {}),
        portfolioMode: context.mode,
        portfolioStrategyId: intent.strategyId,
        intentSource: intent.source,
        portfolioAlert,
        targetWeight: intent.targetWeight,
        badgeText: matchedExit?.badgeText,
      }),
    ),
    ruleSnapshot: matchedAlpha?.ruleSnapshot ?? meta.ruleSnapshot,
    dedupeKey: makeCandidateDedupeKey(
      meta,
      securityId,
      period,
      step.tickKind,
      eventCategory,
      side,
      stepEffectiveMs,
      nextOrdinal,
    ),
  });
}

export function resolveCandidateSource(
  strategyRealtimeSources: readonly StrategyRealtimeSource[],
  triggerSource: StrategyRealtimeSource | undefined,
): StrategyRealtimeSource {
  if (
    triggerSource !== undefined &&
    strategyRealtimeSources.includes(triggerSource)
  ) {
    return triggerSource;
  }
  return strategyRealtimeSources[0] ?? triggerSource ?? DEFAULT_REALTIME_SOURCE;
}

export function buildPortfolioAccountSnapshot(
  step: PortfolioStepResult,
  securityCode: SecurityCode,
): PortfolioAlertAccountSnapshotV1 {
  const physicalPos = step.ledgerSnapshot.physicalPositions.get(securityCode);
  return Object.freeze({
    totalPhysicalCashLi: step.ledgerSnapshot.totalPhysicalCashLi.toString(),
    positionShares: physicalPos?.totalShares ?? 0,
    totalNavLi: step.navPoint.totalEquityLi.toString(),
    tradingDay: step.tradingDay,
  });
}

export const countStepIntents = (
  steps: readonly PortfolioStepResult[],
): number => steps.reduce((acc, s) => acc + s.finalIntents.length, 0);

export const buildPortfolioStepAuditPayload = (
  code: string,
  generation: number,
  o: RealtimePortfolioDecisionOutput,
): Record<string, unknown> => ({
  code,
  mode: o.mode,
  generation,
  securityCode: o.trigger.securityCode,
  barTimestampMs: o.trigger.barTimestampMs,
  effectiveMs: o.trigger.effectiveMs,
  ingestStatus: o.ingestStatus,
  stepCount: o.steps.length,
  intentCount: countStepIntents(o.steps),
  intents: o.steps.flatMap((s) =>
    s.finalIntents.map(
      ({ strategyId, securityCode, source, targetWeight, reason }) => ({
        strategyId,
        securityCode,
        source,
        targetWeight,
        reason,
      }),
    ),
  ),
  fillCount: o.fills.length,
  fills: o.fills.map(
    ({
      orderId,
      strategyId,
      securityCode,
      side,
      shares,
      priceLi,
      netCashDeltaLi,
    }) => ({
      orderId,
      strategyId,
      securityCode,
      side,
      shares,
      priceLi: priceLi.toString(),
      netCashDeltaLi: netCashDeltaLi.toString(),
    }),
  ),
  rejectionCount: o.rejections.length,
  rejections: o.rejections.map(
    ({ strategyId, securityCode, side, reason }) => ({
      strategyId,
      securityCode,
      side,
      reason,
    }),
  ),
  exitEventCount: o.exitSignals.length,
  exitEvents: o.exitSignals.map(
    ({ strategyId, securityCode, exitKind, ruleId }) => ({
      strategyId,
      securityCode,
      exitKind,
      ruleId,
    }),
  ),
});
