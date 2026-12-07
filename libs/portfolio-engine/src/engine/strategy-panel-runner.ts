import {
  securityCodesMatch,
  StrategySeriesImputer,
  type StrategyBar,
} from '@app/market-data';
import {
  availabilityKey,
  collectVirtualExitBindings,
  contextSeriesKey,
  DEFAULT_BROKER_INITIAL_CASH,
  ExternalFactorPluginLoader,
  factorPluginRegistry,
  liToYuan,
  MarketRiskRegime,
  TRADING_LAYER_DEFAULTS,
  yuanToLi,
  type DecisionFlowNode,
  type ExternalContextRequirement,
  type FactorPlugin,
  type FactorPluginRegistry,
  type Li,
  type MacroRegimeSnapshot,
  type VirtualExitRule,
} from '@app/strategy';
import {
  DecisionFlowAlphaPlugin,
  type DecisionFlowCapturedSignal,
} from '../adapter/decision-flow-alpha.plugin';
import { PriorityStrategyBudgetArbiter } from '../arbiter/strategy-budget-arbiter';
import { TickBlackboard } from '../blackboard/tick-blackboard';
import type {
  BrokerFillRecord,
  BrokerRejectionRecord,
  BrokerSecurityMetadata,
} from '../broker/broker.types';
import { MultiAssetBroker } from '../broker/multi-asset-broker';
import type {
  EngineTickKind,
  PanelSlice,
  PortfolioLedgerSnapshot,
  PositionExitPlugin,
  RiskLockoutRule,
  SecurityCode,
  StrategyBudgetArbiter,
  StrategyBudgetDirective,
  StrategyId,
  StrategySchedulePolicy,
} from '../contracts/types';
import { InMemoryExitStateStore } from '../exit/exit-state-store';
import {
  CompositePortfolioExitPlugin,
  MacroRegimeRiskExitPlugin,
  PriceLevelPositionExitPlugin,
  type PortfolioExitSignalEvent,
} from '../exit/price-level-position-exit.plugin';
import { InMemoryRiskLockoutRegistry } from '../lockout/risk-lockout-registry';
import { PassThroughEventOptimizer } from '../optimizer/pass-through-event.optimizer';
import { AllInSingleAssetSizer } from '../rebalancer/all-in-single-asset.sizer';
import { formatShanghaiTradingDay } from '../rebalancer/rebalancer-shared';
import type {
  ContextBlackboardEvaluator,
  DailyNavPointLi,
  PortfolioStepResult,
  RegisteredStrategyConfig,
} from './engine.types';
import { PortfolioEngine } from './portfolio-engine';

const DAILY_PERIOD = 1440;

export function seriesLookupKey(securityCode: string, period: number): string {
  return `${securityCode}\u0000${period}`;
}

export type PrewarmStatusKind = 'full' | 'partial' | 'empty';

export interface StrategyPanelPlanConfig {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly flow: DecisionFlowNode;
  readonly registry?: FactorPluginRegistry;
  readonly evaluationPeriod: number;
  readonly requiredBarCount: number;
  readonly contextRequirements?: Readonly<Record<number, number>>;
  readonly externalContextRequirements?: readonly ExternalContextRequirement[];
  readonly surveillancePeriods?: readonly number[];
  readonly signalKind?: 'entry' | 'exit';
  readonly ruleSnapshot?: Readonly<Record<string, unknown>>;
  readonly planScope?: string;
  readonly exitRules?: readonly VirtualExitRule[];
  readonly enableVirtualExit?: boolean;
  readonly enableExternalExit?: boolean;
  readonly definitionId?: number;
  readonly versionId?: number;
  readonly wrapExternalEntryAnchors?: (plugin: FactorPlugin) => FactorPlugin;
}

export interface StrategyPanelRunInput {
  readonly plans: readonly StrategyPanelPlanConfig[];
  readonly barsBySecurityAndPeriod: ReadonlyMap<string, readonly StrategyBar[]>;
  readonly publicFrom: Date;
  readonly endAt?: Date;
  readonly executionMode?: 'same_bar_close' | 'next_bar_open' | 'assumed_close';
  readonly initialCashPerStrategyLi?: Li;
  readonly cashPoolMode?: 'ISOLATED' | 'SHARED_POOL';
  readonly lotSize?: number;
  readonly allowFractionalShares?: boolean;
  readonly feeEnabled?: boolean;
  readonly slippageRatio?: number;
  readonly cashAllocationRatio?: number;
  readonly macroRegime?: MacroRegimeSnapshot;
  readonly lockoutRule?: RiskLockoutRule;
  readonly securityMetadata?: Readonly<Record<string, BrokerSecurityMetadata>>;
  readonly enableExternalContext?: boolean;
  readonly contextEvaluators?: readonly ContextBlackboardEvaluator[];
  readonly onProgress?: (processedTicks: number) => void | Promise<void>;
}

export interface PortfolioClosedTradeRecord {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly entryTime: Date;
  readonly exitTime: Date;
  readonly holdingBars: number;
  readonly entryPrice: number;
  readonly exitPrice: number;
  readonly quantity: number;
  readonly realizedPnl: number;
  readonly returnRatio: number;
  readonly exitReason: string;
  readonly entryReason?: string;
}

export interface StrategyPeriodPrewarmSummary {
  readonly period: number;
  readonly status: PrewarmStatusKind;
  readonly actual: number;
  readonly expected: number;
}

export interface StrategyPrewarmSummary {
  readonly hasPublicBars: boolean;
  readonly prewarmStatus: PrewarmStatusKind;
  readonly prewarmActual: number;
  readonly prewarmExpected: number;
  readonly perPeriodPrewarm: readonly StrategyPeriodPrewarmSummary[];
}

export interface StrategyPanelRunOutput {
  readonly alphaSignals: readonly DecisionFlowCapturedSignal[];
  readonly exitSignals: readonly PortfolioExitSignalEvent[];
  readonly fills: readonly BrokerFillRecord[];
  readonly rejections: readonly BrokerRejectionRecord[];
  readonly closedTrades: readonly PortfolioClosedTradeRecord[];
  readonly dailyNav: readonly DailyNavPointLi[];
  readonly prewarmByStrategy: ReadonlyMap<StrategyId, StrategyPrewarmSummary>;
  readonly steps: readonly PortfolioStepResult[];
  readonly finalLedgerSnapshot: PortfolioLedgerSnapshot;
  readonly initialTotalCashLi: Li;
}

interface TimelineBarEvent {
  readonly bar: StrategyBar;
  readonly lookupKey: string;
  readonly period: number;
  readonly barTimeMs: number;
  readonly effectiveMs: number;
  readonly isEngineTick: boolean;
  readonly isEvaluationTick: boolean;
  readonly tickKind?: EngineTickKind;
  readonly targetSecurityCode?: SecurityCode;
}

function mapPeriodToTickKind(period: number): EngineTickKind {
  switch (period) {
    case DAILY_PERIOD:
      return 'MARKET_CLOSE_1500';
    case 5:
      return 'BAR_CLOSE_5M';
    case 30:
    default:
      return 'BAR_CLOSE_30M';
  }
}

function findMatchingSeriesEntries(
  barsBySecurityAndPeriod: ReadonlyMap<string, readonly StrategyBar[]>,
  code: string,
  period: number,
): readonly StrategyBar[] {
  const exact = barsBySecurityAndPeriod.get(seriesLookupKey(code, period));
  if (exact) {
    return exact;
  }
  const suffix = `\u0000${period}`;
  for (const [key, bars] of barsBySecurityAndPeriod) {
    if (!key.endsWith(suffix)) continue;
    const keyCode = key.slice(0, key.length - suffix.length);
    if (securityCodesMatch(keyCode, code)) {
      return bars;
    }
  }
  return [];
}

function computeCorePeriodBudgetsForPlan(
  plan: StrategyPanelPlanConfig,
): ReadonlyMap<number, number> {
  const budgets = new Map<number, number>();
  const add = (period: number, minBars: number): void => {
    const safeMin = Math.max(1, Math.trunc(minBars));
    const prev = budgets.get(period) ?? 0;
    if (safeMin > prev) {
      budgets.set(period, safeMin);
    }
  };
  add(plan.evaluationPeriod, plan.requiredBarCount);
  for (const [rawPeriod, minBars] of Object.entries(
    plan.contextRequirements ?? {},
  )) {
    const p = Number(rawPeriod);
    if (Number.isSafeInteger(p) && p > 0) {
      add(p, minBars);
    }
  }
  return budgets;
}

function computePeriodBudgetsForPlan(
  plan: StrategyPanelPlanConfig,
): ReadonlyMap<number, number> {
  const budgets = new Map<number, number>(
    computeCorePeriodBudgetsForPlan(plan),
  );
  for (const survPeriod of plan.surveillancePeriods ?? []) {
    if (Number.isSafeInteger(survPeriod) && survPeriod > 0) {
      if (!budgets.has(survPeriod)) {
        budgets.set(survPeriod, 1);
      }
    }
  }
  return budgets;
}

function createCrisisArbiter(reason: string): StrategyBudgetArbiter {
  return {
    preemptionMode: 'PREEMPT_LIQUIDATE',
    arbitrate(input): ReadonlyMap<StrategyId, StrategyBudgetDirective> {
      const directives = new Map<StrategyId, StrategyBudgetDirective>();
      for (const strategyId of input.alphaIntentsByStrategy.keys()) {
        directives.set(strategyId, {
          strategyId,
          maxBudgetRatio: 0,
          allowNewEntries: false,
          forceLiquidateNonLocked: true,
          preemptionMode: 'PREEMPT_LIQUIDATE',
          reason,
        });
      }
      return directives;
    },
  };
}

function createIsolatedPoolArbiter(): StrategyBudgetArbiter {
  return {
    preemptionMode: 'FREEZE_NEW_ONLY',
    arbitrate(input): ReadonlyMap<StrategyId, StrategyBudgetDirective> {
      const directives = new Map<StrategyId, StrategyBudgetDirective>();
      for (const strategyId of input.alphaIntentsByStrategy.keys()) {
        directives.set(strategyId, {
          strategyId,
          maxBudgetRatio: 1,
          allowNewEntries: true,
          forceLiquidateNonLocked: false,
          preemptionMode: 'FREEZE_NEW_ONLY',
          reason: 'isolated_cash_pool',
        });
      }
      return directives;
    },
  };
}

interface OpenTradeLot {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly entryTime: Date;
  readonly priceLi: Li;
  remainingShares: number;
  readonly initialShares: number;
  readonly buyFeeLi: Li;
  readonly entryReason?: string;
}

function countHoldingBars(
  evalTimestamps: readonly number[],
  entryTimeMs: number,
  exitTimeMs: number,
): number {
  if (evalTimestamps.length === 0) {
    return 1;
  }
  let count = 0;
  for (const ts of evalTimestamps) {
    if (ts > entryTimeMs && ts <= exitTimeMs) {
      count += 1;
    }
  }
  return Math.max(1, count);
}

function matchClosedTradesFromFills(
  fills: readonly BrokerFillRecord[],
  evalTimestampsByCode: ReadonlyMap<SecurityCode, readonly number[]>,
): readonly PortfolioClosedTradeRecord[] {
  const openLots = new Map<string, OpenTradeLot[]>();
  const closed: PortfolioClosedTradeRecord[] = [];

  for (const fill of fills) {
    const key = `${fill.strategyId}\u0000${fill.securityCode}`;
    if (fill.side === 'BUY') {
      const queue = openLots.get(key) ?? [];
      queue.push({
        strategyId: fill.strategyId,
        securityCode: fill.securityCode,
        entryTime: fill.effectiveTime,
        priceLi: fill.priceLi,
        remainingShares: fill.shares,
        initialShares: fill.shares,
        buyFeeLi: fill.fees.totalFeesLi,
        ...(fill.reason !== undefined ? { entryReason: fill.reason } : {}),
      });
      openLots.set(key, queue);
      continue;
    }

    const queue = openLots.get(key);
    if (!queue || queue.length === 0) {
      continue;
    }
    let remainingSell = fill.shares;
    const totalSellShares = BigInt(fill.shares);
    const evalTimestamps = evalTimestampsByCode.get(fill.securityCode) ?? [];

    while (remainingSell > 0 && queue.length > 0) {
      const lot = queue[0]!;
      const matched = Math.min(remainingSell, lot.remainingShares);
      const matchedBig = BigInt(matched);
      const lotInitialBig = BigInt(lot.initialShares);
      const propBuyFeeLi = (lot.buyFeeLi * matchedBig) / lotInitialBig;
      const propSellFeeLi =
        totalSellShares > 0n
          ? (fill.fees.totalFeesLi * matchedBig) / totalSellShares
          : 0n;
      const buyCostLi = lot.priceLi * matchedBig + propBuyFeeLi;
      const grossDiffLi = (fill.priceLi - lot.priceLi) * matchedBig;
      const netPnlLi = grossDiffLi - propBuyFeeLi - propSellFeeLi;

      const entryCostYuan = liToYuan(buyCostLi);
      const netPnlYuan = liToYuan(netPnlLi);
      const returnRatio = entryCostYuan > 0 ? netPnlYuan / entryCostYuan : 0;

      closed.push({
        strategyId: fill.strategyId,
        securityCode: fill.securityCode,
        entryTime: lot.entryTime,
        exitTime: fill.effectiveTime,
        holdingBars: countHoldingBars(
          evalTimestamps,
          lot.entryTime.getTime(),
          fill.effectiveTime.getTime(),
        ),
        entryPrice: liToYuan(lot.priceLi),
        exitPrice: liToYuan(fill.priceLi),
        quantity: matched,
        realizedPnl: netPnlYuan,
        returnRatio,
        exitReason: fill.reason ?? 'SIGNAL_EXIT',
        ...(lot.entryReason !== undefined
          ? { entryReason: lot.entryReason }
          : {}),
      });

      lot.remainingShares -= matched;
      remainingSell -= matched;
      if (lot.remainingShares === 0) {
        queue.shift();
      }
    }
  }

  return closed;
}

/**
 * 统一 `PanelSlice -> PortfolioEngine [0]→[7]` 策略执行编排器：
 *
 * - 同时服务 `apps/backtest`（MySQL PanelDataPort）与 `tools/strategy-dev`（LocalFixturePanelDataAdapter）；
 * - 完整处理预热窗口填充（不发射信号、推进 ChanBsp 游标与外部出场适配器预热状态）；
 * - 主/次多周期与外部跨标的窗口同步写入 `TickBlackboard`，`PortfolioEngine` 内核严格执行 `[0]→[7]`。
 */
export async function runDecisionFlowPortfolioBacktest(
  input: StrategyPanelRunInput,
): Promise<StrategyPanelRunOutput> {
  const {
    plans,
    barsBySecurityAndPeriod,
    publicFrom,
    endAt,
    executionMode = 'next_bar_open',
    initialCashPerStrategyLi = yuanToLi(DEFAULT_BROKER_INITIAL_CASH),
    cashPoolMode = 'ISOLATED',
    lotSize = TRADING_LAYER_DEFAULTS.DEFAULT_LOT_SIZE,
    allowFractionalShares = false,
    feeEnabled = true,
    slippageRatio = 0.0005,
    cashAllocationRatio = TRADING_LAYER_DEFAULTS.DEFAULT_CASH_ALLOCATION_RATIO,
    macroRegime,
    lockoutRule = { kind: 'SAME_DAY_ONLY', reason: 'same_day_exit_lockout' },
    securityMetadata,
    enableExternalContext = true,
    contextEvaluators,
    onProgress,
  } = input;

  const brokerExecMode =
    executionMode === 'assumed_close' ? 'same_bar_close' : executionMode;
  const exitExecMode =
    executionMode === 'same_bar_close' ? 'assumed_close' : executionMode;
  const publicFromMs = publicFrom.getTime();
  const endAtMs = endAt?.getTime();

  const alphaSignals: DecisionFlowCapturedSignal[] = [];
  const exitSignals: PortfolioExitSignalEvent[] = [];

  // 1. 构建每 (securityCode, period) 统一滑窗与最大预算
  const windowBudgets = new Map<string, number>();
  const registerWindow = (
    code: string,
    period: number,
    budget: number,
  ): void => {
    const key = seriesLookupKey(code, period);
    const prev = windowBudgets.get(key) ?? 0;
    const normalized = Math.max(1, Math.trunc(budget));
    if (normalized > prev) {
      windowBudgets.set(key, normalized);
    }
  };

  const evalPeriodByCode = new Map<SecurityCode, number>();
  const survPeriodsByCode = new Map<SecurityCode, Set<number>>();
  const contextPeriodsByCode = new Map<SecurityCode, Set<number>>();
  const externalSpecs = new Map<
    string,
    { readonly securityCode: string; readonly period: number }
  >();

  for (const plan of plans) {
    evalPeriodByCode.set(plan.securityCode, plan.evaluationPeriod);
    const planBudgets = computePeriodBudgetsForPlan(plan);
    for (const [period, budget] of planBudgets) {
      registerWindow(plan.securityCode, period, budget);
      let ctxSet = contextPeriodsByCode.get(plan.securityCode);
      if (!ctxSet) {
        ctxSet = new Set<number>();
        contextPeriodsByCode.set(plan.securityCode, ctxSet);
      }
      ctxSet.add(period);
    }

    const survSet =
      survPeriodsByCode.get(plan.securityCode) ?? new Set<number>();
    for (const sp of plan.surveillancePeriods ?? []) {
      if (Number.isSafeInteger(sp) && sp > 0 && sp !== plan.evaluationPeriod) {
        survSet.add(sp);
        registerWindow(plan.securityCode, sp, 120);
      }
    }
    survPeriodsByCode.set(plan.securityCode, survSet);

    for (const extReq of plan.externalContextRequirements ?? []) {
      registerWindow(extReq.securityCode, extReq.period, extReq.minBars);
      externalSpecs.set(seriesLookupKey(extReq.securityCode, extReq.period), {
        securityCode: extReq.securityCode,
        period: extReq.period,
      });
    }
  }

  // 默认 [0] 背景板同样需要标的自有日线 (DAILY_PERIOD)
  for (const code of evalPeriodByCode.keys()) {
    if (!windowBudgets.has(seriesLookupKey(code, DAILY_PERIOD))) {
      const dailyCandidate = findMatchingSeriesEntries(
        barsBySecurityAndPeriod,
        code,
        DAILY_PERIOD,
      );
      if (dailyCandidate.length > 0) {
        registerWindow(code, DAILY_PERIOD, 120);
      }
    }
  }

  const windows = new Map<
    string,
    {
      readonly securityCode: string;
      readonly period: number;
      readonly imputer: StrategySeriesImputer;
      readonly budget: number;
      lastBarMs?: number;
    }
  >();
  for (const [key, budget] of windowBudgets) {
    const sep = key.indexOf('\u0000');
    const securityCode = key.slice(0, sep);
    const period = Number(key.slice(sep + 1));
    windows.set(key, {
      securityCode,
      period,
      imputer: new StrategySeriesImputer(),
      budget,
    });
  }

  // 2. 构建每个 plan 的 Alpha 插件 & Exit 插件，以及策略装配
  const alphaPluginByStrategy = new Map<StrategyId, DecisionFlowAlphaPlugin>();
  const compositeExitByStrategy = new Map<
    StrategyId,
    CompositePortfolioExitPlugin
  >();
  const registeredStrategies: RegisteredStrategyConfig[] = [];
  const initialCashByStrategyLi = new Map<StrategyId, Li>();
  const coreBudgetsByStrategy = new Map<
    StrategyId,
    ReadonlyMap<number, number>
  >();
  const perPeriodPrewarmCountByStrategy = new Map<
    StrategyId,
    Map<number, number>
  >();
  const prewarmCountByStrategy = new Map<StrategyId, number>();
  const publicCountByStrategy = new Map<StrategyId, number>();

  for (const plan of plans) {
    const registry = plan.registry ?? factorPluginRegistry;
    const alphaPlugin = new DecisionFlowAlphaPlugin({
      strategyId: plan.strategyId,
      flow: plan.flow,
      registry,
      evaluationPeriod: plan.evaluationPeriod,
      requiredBarCount: plan.requiredBarCount,
      contextRequirements: plan.contextRequirements,
      externalContextRequirements: plan.externalContextRequirements,
      signalKind: plan.signalKind,
      ruleSnapshot: plan.ruleSnapshot,
      planScope: plan.planScope,
      wrapExternalEntryAnchors: plan.wrapExternalEntryAnchors,
      onSignal: (sig) => alphaSignals.push(sig),
    });
    alphaPluginByStrategy.set(plan.strategyId, alphaPlugin);
    coreBudgetsByStrategy.set(
      plan.strategyId,
      computeCorePeriodBudgetsForPlan(plan),
    );
    perPeriodPrewarmCountByStrategy.set(plan.strategyId, new Map());
    prewarmCountByStrategy.set(plan.strategyId, 0);
    publicCountByStrategy.set(plan.strategyId, 0);

    const flowExitBindings = collectVirtualExitBindings(plan.flow, registry);
    const mergedExitRules: VirtualExitRule[] = [
      ...flowExitBindings.map((b) => b.rule),
      ...(plan.exitRules ?? []),
    ];

    const exitPlugins: PositionExitPlugin[] = [];
    if (plan.enableVirtualExit !== false) {
      const externalExitPlugin =
        plan.enableExternalExit !== false
          ? ExternalFactorPluginLoader.createPortfolioExitPlugin({
              executionMode: exitExecMode,
              enforceT1: brokerExecMode === 'next_bar_open',
              evaluationPeriod: plan.evaluationPeriod,
              surveillancePeriods: plan.surveillancePeriods,
              definitionId: plan.definitionId,
              versionId: plan.versionId,
              rules: mergedExitRules,
              bindings: flowExitBindings,
            })
          : null;

      const priceLevelPlugin =
        mergedExitRules.length > 0
          ? new PriceLevelPositionExitPlugin({
              rules: mergedExitRules,
              executionMode: exitExecMode,
              enforceT1: brokerExecMode === 'next_bar_open',
              lockoutRule,
              evaluationPeriod: plan.evaluationPeriod,
              onExitSignal: (ev) => exitSignals.push(ev),
            })
          : undefined;

      const macroPlugin =
        macroRegime !== undefined
          ? new MacroRegimeRiskExitPlugin({
              macroRegime,
              lockoutRule: {
                kind: 'UNTIL_SIGNAL_RESETS',
                reason: 'macro_regime_liquidation',
              },
              onExitSignal: (ev) => exitSignals.push(ev),
            })
          : undefined;

      if (externalExitPlugin || priceLevelPlugin || macroPlugin) {
        const composite = new CompositePortfolioExitPlugin({
          externalPlugin: externalExitPlugin,
          priceLevelPlugin,
          macroPlugin,
          onExitSignal: (ev) => exitSignals.push(ev),
        });
        compositeExitByStrategy.set(plan.strategyId, composite);
        exitPlugins.push(composite);
      }
    }

    const evalTickKind = mapPeriodToTickKind(plan.evaluationPeriod);
    const exitTicksSet = new Set<EngineTickKind>([evalTickKind]);
    for (const sp of plan.surveillancePeriods ?? []) {
      exitTicksSet.add(mapPeriodToTickKind(sp));
    }
    const schedule: StrategySchedulePolicy = {
      strategyId: plan.strategyId,
      decisionTicks: [evalTickKind],
      exitTicks: [...exitTicksSet],
    };

    registeredStrategies.push({
      strategyId: plan.strategyId,
      schedule,
      universeCodes: [plan.securityCode],
      timeSeriesPlugins: [{ plugin: alphaPlugin }],
      optimizer: new PassThroughEventOptimizer(),
      ...(exitPlugins.length > 0
        ? { exitPlugins, exitLockoutRule: lockoutRule }
        : {}),
    });

    initialCashByStrategyLi.set(plan.strategyId, initialCashPerStrategyLi);
  }

  // 3. 收集全部时间线事件并按 (effectiveMs, barTimeMs, roleOrder, period, code) 排序
  const allEvents: TimelineBarEvent[] = [];
  const emittedEventKeys = new Set<string>();
  const targetCodes = new Set(plans.map((p) => p.securityCode));

  for (const [winKey, winState] of windows) {
    const rawBars = findMatchingSeriesEntries(
      barsBySecurityAndPeriod,
      winState.securityCode,
      winState.period,
    );
    const isTarget = targetCodes.has(winState.securityCode);
    const evalPeriod = isTarget
      ? evalPeriodByCode.get(winState.securityCode)
      : undefined;
    const isEvaluationTick = isTarget && evalPeriod === winState.period;
    const isSurvTick =
      isTarget &&
      !isEvaluationTick &&
      (survPeriodsByCode.get(winState.securityCode)?.has(winState.period) ??
        false);
    const isEngineTick = isEvaluationTick || isSurvTick;
    const tickKind = isEngineTick
      ? mapPeriodToTickKind(winState.period)
      : undefined;

    for (const bar of rawBars) {
      const barTimeMs = bar.timestamp.getTime();
      if (!Number.isFinite(barTimeMs)) continue;
      if (endAtMs !== undefined && barTimeMs > endAtMs) continue;
      const dedupeId = `${winKey}\u0000${barTimeMs}`;
      if (emittedEventKeys.has(dedupeId)) continue;
      emittedEventKeys.add(dedupeId);
      const effectiveMs = availabilityKey({
        period: winState.period,
        timestamp: bar.timestamp,
      }).getTime();
      allEvents.push({
        bar,
        lookupKey: winKey,
        period: winState.period,
        barTimeMs,
        effectiveMs,
        isEngineTick,
        isEvaluationTick,
        tickKind,
        ...(isTarget ? { targetSecurityCode: winState.securityCode } : {}),
      });
    }
  }

  allEvents.sort((a, b) => {
    if (a.effectiveMs !== b.effectiveMs) {
      return a.effectiveMs - b.effectiveMs;
    }
    if (a.isEngineTick !== b.isEngineTick) {
      return a.isEngineTick ? 1 : -1;
    }
    if (a.isEvaluationTick !== b.isEvaluationTick) {
      return a.isEvaluationTick ? 1 : -1;
    }
    if (a.period !== b.period) {
      return a.period - b.period;
    }
    if (a.barTimeMs !== b.barTimeMs) {
      return a.barTimeMs - b.barTimeMs;
    }
    return a.bar.securityCode < b.bar.securityCode
      ? -1
      : a.bar.securityCode > b.bar.securityCode
        ? 1
        : 0;
  });

  // 4. 分离预热相 (barTimeMs < publicFromMs) 与公开相 (barTimeMs >= publicFromMs)
  const prewarmEvents: TimelineBarEvent[] = [];
  const publicEvents: TimelineBarEvent[] = [];
  for (const ev of allEvents) {
    if (ev.barTimeMs < publicFromMs) {
      prewarmEvents.push(ev);
    } else {
      publicEvents.push(ev);
    }
  }

  const pushWindowBar = (lookupKey: string, bar: StrategyBar): boolean => {
    const win = windows.get(lookupKey);
    if (!win) return false;
    const ts = bar.timestamp.getTime();
    if (win.lastBarMs !== undefined && ts <= win.lastBarMs) {
      return false;
    }
    win.imputer.append(bar);
    while (win.imputer.read().length > win.budget) {
      win.imputer.trim();
    }
    win.lastBarMs = ts;
    return true;
  };

  const populateBlackboard = (blackboard: TickBlackboard): void => {
    for (const win of windows.values()) {
      const series = win.imputer.read();
      if (series.length === 0) continue;
      blackboard.set(
        { id: contextSeriesKey(win.securityCode, win.period) },
        Object.freeze(series),
        win.securityCode,
      );
    }
  };

  const fallbackPreCloseByCode = new Map<SecurityCode, number>();
  for (const ev of prewarmEvents) {
    const pushed = pushWindowBar(ev.lookupKey, ev.bar);
    if (!pushed) continue;
    if (ev.targetSecurityCode !== undefined) {
      if (
        (ev.period === DAILY_PERIOD ||
          ev.period === evalPeriodByCode.get(ev.targetSecurityCode)) &&
        ev.bar.isSuspended !== true &&
        Number.isFinite(ev.bar.close) &&
        ev.bar.close > 0
      ) {
        fallbackPreCloseByCode.set(ev.targetSecurityCode, ev.bar.close);
      }
      for (const plan of plans) {
        if (plan.securityCode !== ev.targetSecurityCode) continue;
        const planCoreBudgets = coreBudgetsByStrategy.get(plan.strategyId);
        if (planCoreBudgets?.has(ev.period)) {
          const periodCounts = perPeriodPrewarmCountByStrategy.get(
            plan.strategyId,
          )!;
          periodCounts.set(ev.period, (periodCounts.get(ev.period) ?? 0) + 1);
        }
        if (plan.evaluationPeriod === ev.period) {
          prewarmCountByStrategy.set(
            plan.strategyId,
            (prewarmCountByStrategy.get(plan.strategyId) ?? 0) + 1,
          );
          compositeExitByStrategy
            .get(plan.strategyId)
            ?.onPrewarmBar(
              plan.strategyId,
              plan.securityCode,
              ev.bar,
              ev.period,
            );
        }
      }
    }
  }

  // 若预热阶段收到过评估周期 Bar，则先做一次静默预热求值推进 stateful 游标（如 ChanBsp）
  const prewarmBb = new TickBlackboard();
  populateBlackboard(prewarmBb);
  const frozenPrewarmBb = prewarmBb.freeze();
  for (const plan of plans) {
    const preCount = prewarmCountByStrategy.get(plan.strategyId) ?? 0;
    if (preCount <= 0) continue;
    const win = windows.get(
      seriesLookupKey(plan.securityCode, plan.evaluationPeriod),
    );
    const series = win?.imputer.read() ?? [];
    const lastBar = series[series.length - 1]?.rawBar;
    if (!lastBar) continue;
    const alphaPlugin = alphaPluginByStrategy.get(plan.strategyId)!;
    const fakeSlice: PanelSlice = {
      effectiveTime: availabilityKey({
        period: plan.evaluationPeriod,
        timestamp: lastBar.timestamp,
      }),
      tickKind: mapPeriodToTickKind(plan.evaluationPeriod),
      barsBySecurity: new Map([[plan.securityCode, lastBar]]),
      tradableMask: new Map([[plan.securityCode, true]]),
      blackboard: frozenPrewarmBb,
    };
    const tempMap = new Map<string, unknown>();
    for (const w of windows.values()) {
      const s = w.imputer.read();
      if (s.length > 0) {
        tempMap.set(
          contextSeriesKey(w.securityCode, w.period),
          Object.freeze(s),
        );
      }
    }
    await alphaPlugin.evaluateSilent({
      securityCode: plan.securityCode,
      timestamp: fakeSlice.effectiveTime,
      period: plan.evaluationPeriod,
      attributes: tempMap,
    });
  }

  // 5. 构建 PortfolioEngine 实例
  const mergedMetadata: Record<string, BrokerSecurityMetadata> = {};
  for (const code of targetCodes) {
    const provided = securityMetadata?.[code];
    const fallbackPreClose = fallbackPreCloseByCode.get(code);
    mergedMetadata[code] = {
      ...(provided ?? {}),
      ...(provided?.preClose === undefined && fallbackPreClose !== undefined
        ? { preClose: fallbackPreClose }
        : {}),
    };
  }

  const resolvedContextEvaluators: ContextBlackboardEvaluator[] =
    contextEvaluators !== undefined
      ? [...contextEvaluators]
      : enableExternalContext
        ? (ExternalFactorPluginLoader.createPortfolioContextEvaluators({
            securityCodes: [...targetCodes],
          }) as ContextBlackboardEvaluator[])
        : [];

  const totalInitialCashLi =
    cashPoolMode === 'ISOLATED'
      ? initialCashPerStrategyLi * BigInt(Math.max(1, plans.length))
      : initialCashPerStrategyLi;

  const isMacroCrisis =
    macroRegime?.regime === MarketRiskRegime.SYSTEMIC_CRUNCH ||
    macroRegime?.isLiquidityFrozen === true;
  const arbiter: StrategyBudgetArbiter = isMacroCrisis
    ? createCrisisArbiter(
        macroRegime?.regime === MarketRiskRegime.SYSTEMIC_CRUNCH
          ? 'SYSTEMIC_CRUNCH'
          : 'LIQUIDITY_FROZEN',
      )
    : cashPoolMode === 'ISOLATED'
      ? createIsolatedPoolArbiter()
      : new PriorityStrategyBudgetArbiter({
          rules: plans.map((p, idx) => ({
            strategyId: p.strategyId,
            priority: plans.length - idx,
            maxBudgetRatio: 1,
          })),
        });

  const broker = new MultiAssetBroker({
    executionMode: brokerExecMode,
    slippageRatio,
    lotSize,
    allowFractionalShares,
    feeEnabled,
    macroRegime,
    securityMetadata: mergedMetadata,
  });

  const engine = new PortfolioEngine({
    strategies: registeredStrategies,
    ledgerOptions:
      cashPoolMode === 'ISOLATED'
        ? {
            cashPoolMode: 'ISOLATED',
            initialCashByStrategyLi,
          }
        : {
            cashPoolMode: 'SHARED_POOL',
            initialCashLi: initialCashPerStrategyLi,
          },
    contextEvaluators: resolvedContextEvaluators,
    lockoutRegistry: new InMemoryRiskLockoutRegistry(),
    arbiter,
    exitStateStore: new InMemoryExitStateStore(),
    rebalancer: new AllInSingleAssetSizer({
      bufferRatio: cashAllocationRatio,
      lotSize,
      allowFractionalShares,
      macroRegime,
      allowPyramiding: false,
    }),
    broker,
    executionMode: brokerExecMode,
  });

  // 6. 步进公开相事件并驱动 PortfolioEngine
  const evalTimestampsByCode = new Map<SecurityCode, number[]>();
  const steps: PortfolioStepResult[] = [];
  let processedTicks = 0;

  let cursor = 0;
  while (cursor < publicEvents.length) {
    const cur = publicEvents[cursor]!;
    if (!cur.isEngineTick) {
      pushWindowBar(cur.lookupKey, cur.bar);
      cursor += 1;
      continue;
    }

    const tickEffectiveMs = cur.effectiveMs;
    const tickKind = cur.tickKind!;
    const tickBars = new Map<SecurityCode, StrategyBar>();

    while (
      cursor < publicEvents.length &&
      publicEvents[cursor]!.effectiveMs === tickEffectiveMs &&
      publicEvents[cursor]!.tickKind === tickKind
    ) {
      const item = publicEvents[cursor]!;
      cursor += 1;
      pushWindowBar(item.lookupKey, item.bar);
      if (item.targetSecurityCode !== undefined) {
        tickBars.set(item.targetSecurityCode, item.bar);
        if (item.isEvaluationTick) {
          const tsList =
            evalTimestampsByCode.get(item.targetSecurityCode) ?? [];
          tsList.push(item.effectiveMs);
          evalTimestampsByCode.set(item.targetSecurityCode, tsList);
          for (const plan of plans) {
            if (plan.securityCode === item.targetSecurityCode) {
              publicCountByStrategy.set(
                plan.strategyId,
                (publicCountByStrategy.get(plan.strategyId) ?? 0) + 1,
              );
            }
          }
        }
      }
    }

    if (tickBars.size === 0) {
      continue;
    }

    processedTicks += 1;
    if (onProgress) {
      await onProgress(processedTicks);
    }

    const blackboard = new TickBlackboard();
    populateBlackboard(blackboard);

    const tradableMask = new Map<SecurityCode, boolean>();
    for (const [code, bar] of tickBars) {
      tradableMask.set(code, bar.isSuspended !== true);
    }

    const slice: PanelSlice = {
      effectiveTime: new Date(tickEffectiveMs),
      tickKind,
      barsBySecurity: tickBars,
      tradableMask,
      blackboard,
    };

    const stepResult = await engine.step(slice);
    steps.push(stepResult);
  }

  const fills = engine.getFills();
  const rejections = engine.getRejections();
  const dailyNav = engine.getDailyNavSeries();
  const closedTrades = matchClosedTradesFromFills(fills, evalTimestampsByCode);
  const finalLedgerSnapshot: PortfolioLedgerSnapshot =
    steps.length > 0
      ? steps[steps.length - 1]!.ledgerSnapshot
      : Object.freeze({
          effectiveTime: new Date(publicFrom.getTime()),
          totalPhysicalCashLi: totalInitialCashLi,
          availableCashByStrategyLi:
            cashPoolMode === 'ISOLATED'
              ? new Map(initialCashByStrategyLi)
              : new Map<StrategyId, Li>([
                  ['__SHARED_POOL__', initialCashPerStrategyLi],
                ]),
          logicalPositions: new Map(),
          physicalPositions: new Map(),
        });

  const prewarmByStrategy = new Map<StrategyId, StrategyPrewarmSummary>();
  for (const plan of plans) {
    const actual = prewarmCountByStrategy.get(plan.strategyId) ?? 0;
    const expected = plan.requiredBarCount;
    const prewarmStatus: PrewarmStatusKind =
      actual === 0 ? 'empty' : actual >= expected ? 'full' : 'partial';
    const coreBudgets = coreBudgetsByStrategy.get(plan.strategyId)!;
    const periodCounts = perPeriodPrewarmCountByStrategy.get(plan.strategyId)!;
    const sortedPeriods = [...coreBudgets.keys()].sort((a, b) => a - b);
    const perPeriodPrewarm: StrategyPeriodPrewarmSummary[] = sortedPeriods.map(
      (period) => {
        const periodActual = periodCounts.get(period) ?? 0;
        const periodExpected = coreBudgets.get(period)!;
        const periodStatus: PrewarmStatusKind =
          periodActual === 0
            ? 'empty'
            : periodActual >= periodExpected
              ? 'full'
              : 'partial';
        return {
          period,
          status: periodStatus,
          actual: periodActual,
          expected: periodExpected,
        };
      },
    );
    prewarmByStrategy.set(plan.strategyId, {
      hasPublicBars: (publicCountByStrategy.get(plan.strategyId) ?? 0) > 0,
      prewarmStatus,
      prewarmActual: actual,
      prewarmExpected: expected,
      perPeriodPrewarm,
    });
  }

  return {
    alphaSignals,
    exitSignals,
    fills,
    rejections,
    closedTrades,
    dailyNav,
    prewarmByStrategy,
    steps,
    finalLedgerSnapshot,
    initialTotalCashLi: totalInitialCashLi,
  };
}

/**
 * 将 `PortfolioStepResult` 提取为按策略独立切分的 `DailyNavSnapshot` 列表（供组合夏普对齐/多标的统计复用）。
 */
export function buildPerStrategyNavSnapshots(
  steps: readonly PortfolioStepResult[],
  plans: readonly StrategyPanelPlanConfig[],
): ReadonlyMap<
  SecurityCode,
  readonly {
    readonly date: string;
    readonly cash: number;
    readonly equity: number;
    readonly realizedPnl: number;
  }[]
> {
  const resultByCode = new Map<
    SecurityCode,
    Map<
      string,
      {
        readonly date: string;
        readonly cash: number;
        readonly equity: number;
        readonly realizedPnl: number;
      }
    >
  >();
  for (const plan of plans) {
    if (!resultByCode.has(plan.securityCode)) {
      resultByCode.set(plan.securityCode, new Map());
    }
  }

  for (const step of steps) {
    const tradingDay = formatShanghaiTradingDay(step.effectiveTime);
    const snap = step.ledgerSnapshot;
    for (const plan of plans) {
      const cashLi = snap.availableCashByStrategyLi.get(plan.strategyId) ?? 0n;
      let marketValueLi = 0n;
      const logical = snap.logicalPositions.get(
        `${plan.strategyId}::${plan.securityCode}`,
      );
      const physical = snap.physicalPositions.get(plan.securityCode);
      if (logical && logical.shares > 0 && physical) {
        marketValueLi = physical.lastPriceLi * BigInt(logical.shares);
      }
      const realizedPnlLi = physical?.realizedPnlLi ?? 0n;
      const byDay = resultByCode.get(plan.securityCode)!;
      byDay.set(tradingDay, {
        date: tradingDay,
        cash: liToYuan(cashLi),
        equity: liToYuan(cashLi + marketValueLi),
        realizedPnl: liToYuan(realizedPnlLi),
      });
    }
  }

  const out = new Map<
    SecurityCode,
    readonly {
      readonly date: string;
      readonly cash: number;
      readonly equity: number;
      readonly realizedPnl: number;
    }[]
  >();
  for (const [code, byDay] of resultByCode) {
    out.set(code, [...byDay.values()]);
  }
  return out;
}
