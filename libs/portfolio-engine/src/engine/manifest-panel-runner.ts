import type { StrategyBar } from '@app/market-data';
import { availabilityKey } from '@app/strategy';
import { DecisionFlowAlphaPlugin } from '../adapter/decision-flow-alpha.plugin';
import { TickBlackboard } from '../blackboard/tick-blackboard';
import type {
  BrokerFillRecord,
  BrokerRejectionRecord,
  DeferredSellOrder,
} from '../broker/broker.types';
import {
  assertValidSecurityCode,
  type EngineTickKind,
  type PanelSlice,
  type PortfolioLedgerSnapshot,
  type SecurityCode,
} from '../contracts/types';
import type { InternalNettingReceipt } from '../ledger/ledger.types';
import { InvalidPortfolioEngineConfigError } from '../portfolio-engine.errors';
import type {
  DailyNavPointLi,
  PortfolioEngineOptions,
  PortfolioStepResult,
  RegisteredStrategyConfig,
} from './engine.types';
import {
  DAILY_PERIOD_MINUTES,
  DEFAULT_SERIES_WINDOW_BUDGET,
  SERIES_LOOKUP_SEPARATOR,
  TICK_KIND_MARKET_OPEN_0930,
} from './panel-slice.constants';
import { formatShanghaiTradingDay } from '../rebalancer/rebalancer-shared';
import {
  assemblePanelSlice,
  BoundedSeriesWindowStore,
  comparePanelBarEvents,
  mapPeriodToTickKind,
  seriesLookupKey,
} from './panel-slice-shared';
import { PortfolioEngine } from './portfolio-engine';

const EMPTY_FROZEN_BLACKBOARD = new TickBlackboard().freeze();

export interface ManifestExternalContextTarget {
  readonly securityCode: SecurityCode;
  readonly period: number;
  readonly windowBudget?: number;
}

export interface ManifestPrewarmBarEvent {
  readonly securityCode: SecurityCode;
  readonly period: number;
  readonly bar: StrategyBar;
  readonly barTimestampMs: number;
  readonly effectiveMs: number;
}

export interface PortfolioManifestBacktestInput extends PortfolioEngineOptions {
  /** 按 `seriesLookupKey(securityCode, period)` 索引的历史 K 线序列。 */
  readonly barsBySecurityAndPeriod: ReadonlyMap<string, readonly StrategyBar[]>;
  /** 活跃起跑时刻：`< publicFrom` 为预热段，`>= publicFrom` 驱动 `engine.step()`。 */
  readonly publicFrom: Date;
  /** 可选结束时刻（含）。 */
  readonly endAt?: Date;
  /** 纯外部上下文目标流（与 `RealtimePortfolioRuntime.externalContextTargets` 同源）。 */
  readonly externalContextTargets?: readonly ManifestExternalContextTarget[];
  /** 可选按周期指定默认滑窗容量。 */
  readonly windowBudgets?: Readonly<Record<number, number>>;
  /** 可选按 `seriesLookupKey(securityCode, period)` 覆写单流滑窗容量。 */
  readonly windowBudgetBySecurityAndPeriod?: ReadonlyMap<string, number>;
  /** 预热段单 Bar 回调（严禁触发交易）。 */
  readonly onPrewarmBar?: (
    event: ManifestPrewarmBarEvent,
  ) => void | Promise<void>;
  /** 可选：对纯日线回测在每个交易日首事件前用日线 `bar.open` 合成 `MARKET_OPEN_0930` 切片（默认 `false`）。 */
  readonly synthesizeOpeningAuctionFromDailyOpen?: boolean;
  /** 可选步进进度回调。 */
  readonly onProgress?: (processedTicks: number) => void | Promise<void>;
}

export interface PortfolioManifestBacktestOutput {
  readonly steps: readonly PortfolioStepResult[];
  readonly fills: readonly BrokerFillRecord[];
  readonly nettingFills: readonly InternalNettingReceipt[];
  readonly rejections: readonly BrokerRejectionRecord[];
  readonly deferredSells: readonly DeferredSellOrder[];
  readonly dailyNav: readonly DailyNavPointLi[];
  readonly finalLedgerSnapshot: PortfolioLedgerSnapshot;
  readonly engine: PortfolioEngine;
  readonly prewarmEventCount: number;
  readonly activeEventCount: number;
}

interface ManifestBarEvent {
  readonly lookupKey: string;
  readonly securityCode: SecurityCode;
  readonly period: number;
  readonly bar: StrategyBar;
  readonly barTimeMs: number;
  readonly effectiveMs: number;
  readonly isEngineTick: boolean;
  readonly isExternalContext: boolean;
  readonly tickKind?: EngineTickKind;
}

function parseSeriesLookupKey(key: string): {
  readonly securityCode: SecurityCode;
  readonly period: number;
} | null {
  const sepIdx = key.lastIndexOf(SERIES_LOOKUP_SEPARATOR);
  if (sepIdx <= 0 || sepIdx >= key.length - 1) {
    return null;
  }
  const securityCode = key.slice(0, sepIdx);
  const period = Number(key.slice(sepIdx + SERIES_LOOKUP_SEPARATOR.length));
  if (!Number.isSafeInteger(period) || period <= 0) {
    return null;
  }
  return { securityCode, period };
}

function buildCrossSectionalPrewarmStrategiesByTick(
  strategies: readonly RegisteredStrategyConfig[],
): ReadonlyMap<EngineTickKind, readonly RegisteredStrategyConfig[]> {
  const byTick = new Map<EngineTickKind, RegisteredStrategyConfig[]>();
  for (const cfg of strategies) {
    if (typeof cfg.crossSectionalPlugin?.prewarmSlice !== 'function') {
      continue;
    }
    for (const tickKind of cfg.schedule.decisionTicks) {
      let list = byTick.get(tickKind);
      if (!list) {
        list = [];
        byTick.set(tickKind, list);
      }
      if (!list.includes(cfg)) {
        list.push(cfg);
      }
    }
  }
  return byTick;
}

function collectStrategySubscribedTicks(
  strategies: readonly RegisteredStrategyConfig[],
): ReadonlySet<EngineTickKind> {
  const ticks = new Set<EngineTickKind>();
  for (const cfg of strategies) {
    for (const t of cfg.schedule.decisionTicks) {
      ticks.add(t);
    }
    for (const t of cfg.schedule.exitTicks) {
      ticks.add(t);
    }
  }
  return ticks;
}

/**
 * 同源 `PortfolioManifest` 离线驱动器：
 *
 * - 直接接受 `PortfolioEngineOptions` 风格配置（多策略 `CrossSectionalPlugin` / `timeSeriesPlugins` /
 *   `contextEvaluators` / `arbiter` / `broker` / `ledger` / `t0SecurityCodes` / `lotSizeBySecurity` / `executionMode`）；
 * - 复用 `panel-slice-shared`（`BoundedSeriesWindowStore` / `assemblePanelSlice` / `comparePanelBarEvents` / `mapPeriodToTickKind`）；
 * - 预热段与 `RealtimePortfolioRuntime.hydrate()` 完全同源：填充滑窗、`broker.observeSliceBars`、
 *   按 `(effectiveMs, tickKind)` 分组调用 `crossSectionalPlugin.prewarmSlice(frozenSlice)`、触发可选 `onPrewarmBar`，严禁调用 `engine.step()`。
 */
export async function runPortfolioManifestBacktest(
  input: PortfolioManifestBacktestInput,
): Promise<PortfolioManifestBacktestOutput> {
  if (!input || typeof input !== 'object') {
    throw new InvalidPortfolioEngineConfigError(
      'PortfolioManifestBacktestInput must be a non-null object',
    );
  }
  if (
    !(input.publicFrom instanceof Date) ||
    Number.isNaN(input.publicFrom.getTime())
  ) {
    throw new InvalidPortfolioEngineConfigError(
      'publicFrom must be a valid Date',
    );
  }
  if (
    input.endAt !== undefined &&
    (!(input.endAt instanceof Date) || Number.isNaN(input.endAt.getTime()))
  ) {
    throw new InvalidPortfolioEngineConfigError(
      'endAt must be a valid Date when provided',
    );
  }

  const publicFromMs = input.publicFrom.getTime();
  const endAtMs = input.endAt?.getTime();

  const engine = new PortfolioEngine({
    strategies: input.strategies,
    ...(input.ledger !== undefined ? { ledger: input.ledger } : {}),
    ...(input.ledgerOptions !== undefined
      ? { ledgerOptions: input.ledgerOptions }
      : {}),
    ...(input.t0SecurityCodes !== undefined
      ? { t0SecurityCodes: input.t0SecurityCodes }
      : {}),
    ...(input.contextEvaluators !== undefined
      ? { contextEvaluators: input.contextEvaluators }
      : {}),
    ...(input.lockoutRegistry !== undefined
      ? { lockoutRegistry: input.lockoutRegistry }
      : {}),
    ...(input.arbiter !== undefined ? { arbiter: input.arbiter } : {}),
    ...(input.arbiterOptions !== undefined
      ? { arbiterOptions: input.arbiterOptions }
      : {}),
    ...(input.exitStateStore !== undefined
      ? { exitStateStore: input.exitStateStore }
      : {}),
    ...(input.rebalancer !== undefined ? { rebalancer: input.rebalancer } : {}),
    ...(input.broker !== undefined ? { broker: input.broker } : {}),
    ...(input.brokerOptions !== undefined
      ? { brokerOptions: input.brokerOptions }
      : {}),
    ...(input.lotSizeBySecurity !== undefined
      ? { lotSizeBySecurity: input.lotSizeBySecurity }
      : {}),
    ...(input.deferT1LockedSells !== undefined
      ? { deferT1LockedSells: input.deferT1LockedSells }
      : {}),
    ...(input.executionMode !== undefined
      ? { executionMode: input.executionMode }
      : {}),
    ...(input.enableSkipTickFastPath !== undefined
      ? { enableSkipTickFastPath: input.enableSkipTickFastPath }
      : {}),
    ...(input.batchFastMode !== undefined
      ? { batchFastMode: input.batchFastMode }
      : {}),
  });

  const windowStore = new BoundedSeriesWindowStore();
  const resolveBudget = (code: SecurityCode, period: number): number => {
    const exact = input.windowBudgetBySecurityAndPeriod?.get(
      seriesLookupKey(code, period),
    );
    if (exact !== undefined && Number.isFinite(exact) && exact >= 1) {
      return Math.trunc(exact);
    }
    const byPeriod = input.windowBudgets?.[period];
    if (byPeriod !== undefined && Number.isFinite(byPeriod) && byPeriod >= 1) {
      return Math.trunc(byPeriod);
    }
    return DEFAULT_SERIES_WINDOW_BUDGET;
  };

  const externalContextKeys = new Set<string>();
  for (const target of input.externalContextTargets ?? []) {
    assertValidSecurityCode(target.securityCode);
    if (!Number.isSafeInteger(target.period) || target.period <= 0) {
      throw new InvalidPortfolioEngineConfigError(
        `externalContextTargets period must be a positive safe integer, got ${String(target.period)}`,
      );
    }
    const budget =
      target.windowBudget !== undefined &&
      Number.isFinite(target.windowBudget) &&
      target.windowBudget >= 1
        ? Math.trunc(target.windowBudget)
        : resolveBudget(target.securityCode, target.period);
    const key = windowStore.registerWindow({
      securityCode: target.securityCode,
      period: target.period,
      budget,
      exposeGlobally: true,
    });
    externalContextKeys.add(key);
  }

  const subscribedTicks = collectStrategySubscribedTicks(input.strategies);
  const decisionTicks = new Set<EngineTickKind>();
  for (const cfg of input.strategies) {
    for (const t of cfg.schedule.decisionTicks) {
      decisionTicks.add(t);
    }
  }

  const events: ManifestBarEvent[] = [];
  for (const [rawKey, bars] of input.barsBySecurityAndPeriod) {
    const parsed = parseSeriesLookupKey(rawKey);
    if (parsed === null) {
      continue;
    }
    const { securityCode, period } = parsed;
    assertValidSecurityCode(securityCode);
    const canonicalKey = seriesLookupKey(securityCode, period);
    const isExternalContext = externalContextKeys.has(canonicalKey);
    const tickKind = mapPeriodToTickKind(period);
    const isEngineTick = !isExternalContext && subscribedTicks.has(tickKind);

    if (!windowStore.hasWindow(securityCode, period)) {
      windowStore.registerWindow({
        securityCode,
        period,
        budget: resolveBudget(securityCode, period),
        exposeGlobally: isExternalContext,
      });
    }

    for (const bar of bars) {
      if (
        !(bar.timestamp instanceof Date) ||
        Number.isNaN(bar.timestamp.getTime())
      ) {
        continue;
      }
      const barTimeMs = bar.timestamp.getTime();
      const effectiveMs = availabilityKey({
        period,
        timestamp: bar.timestamp,
      }).getTime();
      if (endAtMs !== undefined && effectiveMs > endAtMs) {
        continue;
      }
      events.push({
        lookupKey: canonicalKey,
        securityCode,
        period,
        bar,
        barTimeMs,
        effectiveMs,
        isEngineTick,
        isExternalContext,
        ...(isEngineTick ? { tickKind } : {}),
      });
    }
  }

  events.sort(comparePanelBarEvents);

  const prewarmEvents: ManifestBarEvent[] = [];
  const activeEvents: ManifestBarEvent[] = [];
  for (const ev of events) {
    if (ev.effectiveMs < publicFromMs) {
      prewarmEvents.push(ev);
    } else {
      activeEvents.push(ev);
    }
  }

  const crossSectionalPrewarmByTick =
    buildCrossSectionalPrewarmStrategiesByTick(input.strategies);
  const prewarmedDecisionKeys = new Map<
    string,
    {
      readonly securityCode: SecurityCode;
      readonly period: number;
      readonly tickKind: EngineTickKind;
    }
  >();

  const handlePrewarmEvent = async (ev: ManifestBarEvent): Promise<void> => {
    const pushed = windowStore.pushBarByKey(ev.lookupKey, ev.bar);
    if (
      pushed &&
      !ev.isExternalContext &&
      (ev.period === DAILY_PERIOD_MINUTES ||
        decisionTicks.has(mapPeriodToTickKind(ev.period)))
    ) {
      const evTickKind = mapPeriodToTickKind(ev.period);
      if (decisionTicks.has(evTickKind)) {
        prewarmedDecisionKeys.set(ev.lookupKey, {
          securityCode: ev.securityCode,
          period: ev.period,
          tickKind: evTickKind,
        });
      }
      const prewarmSlice: PanelSlice = {
        effectiveTime: new Date(ev.effectiveMs),
        tickKind: evTickKind,
        barsBySecurity: new Map([[ev.securityCode, ev.bar]]),
        tradableMask: new Map([[ev.securityCode, ev.bar.isSuspended !== true]]),
        blackboard: EMPTY_FROZEN_BLACKBOARD,
      };
      engine.broker.observeSliceBars(prewarmSlice);
    }
    if (input.onPrewarmBar !== undefined) {
      await input.onPrewarmBar({
        securityCode: ev.securityCode,
        period: ev.period,
        bar: ev.bar,
        barTimestampMs: ev.barTimeMs,
        effectiveMs: ev.effectiveMs,
      });
    }
  };

  // 预热段：严格与 RealtimePortfolioRuntime.hydrate() 同源，严禁调用 engine.step()
  if (crossSectionalPrewarmByTick.size === 0) {
    for (const ev of prewarmEvents) {
      await handlePrewarmEvent(ev);
    }
  } else {
    let prewarmCursor = 0;
    while (prewarmCursor < prewarmEvents.length) {
      const head = prewarmEvents[prewarmCursor];
      const groupEffectiveMs = head.effectiveMs;
      const groupTickKind = head.isEngineTick ? head.tickKind : undefined;
      const subscribedStrategies =
        groupTickKind !== undefined
          ? crossSectionalPrewarmByTick.get(groupTickKind)
          : undefined;
      const groupBars =
        subscribedStrategies !== undefined
          ? new Map<SecurityCode, StrategyBar>()
          : null;

      while (
        prewarmCursor < prewarmEvents.length &&
        prewarmEvents[prewarmCursor].effectiveMs === groupEffectiveMs &&
        (prewarmEvents[prewarmCursor].isEngineTick
          ? prewarmEvents[prewarmCursor].tickKind
          : undefined) === groupTickKind
      ) {
        const ev = prewarmEvents[prewarmCursor];
        prewarmCursor += 1;
        await handlePrewarmEvent(ev);
        if (groupBars !== null) {
          groupBars.set(ev.securityCode, ev.bar);
        }
      }

      if (
        subscribedStrategies !== undefined &&
        groupTickKind !== undefined &&
        groupBars !== null &&
        groupBars.size > 0
      ) {
        const rawSlice = assemblePanelSlice({
          effectiveMs: groupEffectiveMs,
          tickKind: groupTickKind,
          barsBySecurity: groupBars,
          windowStore,
        });
        if (
          rawSlice.blackboard instanceof TickBlackboard &&
          !rawSlice.blackboard.isFrozen()
        ) {
          rawSlice.blackboard.freeze();
        }
        const frozenSlice = Object.freeze(rawSlice);
        for (const cfg of subscribedStrategies) {
          await cfg.crossSectionalPlugin!.prewarmSlice!(frozenSlice);
        }
      }
    }
  }

  if (prewarmedDecisionKeys.size > 0) {
    const prewarmAttributes = windowStore.buildAttributesSnapshot();
    const sortedPrewarmEntries = [...prewarmedDecisionKeys.entries()].sort(
      (a, b) => {
        const codeDiff =
          a[1].securityCode < b[1].securityCode
            ? -1
            : a[1].securityCode > b[1].securityCode
              ? 1
              : 0;
        if (codeDiff !== 0) {
          return codeDiff;
        }
        return a[1].period - b[1].period;
      },
    );

    for (const cfg of input.strategies) {
      if (!cfg.timeSeriesPlugins || cfg.timeSeriesPlugins.length === 0) {
        continue;
      }
      const universeSet =
        cfg.universeCodes !== undefined ? new Set(cfg.universeCodes) : null;

      for (const entry of cfg.timeSeriesPlugins) {
        if (!(entry.plugin instanceof DecisionFlowAlphaPlugin)) {
          continue;
        }
        for (const [lookupKey, meta] of sortedPrewarmEntries) {
          if (universeSet !== null && !universeSet.has(meta.securityCode)) {
            continue;
          }
          if (!cfg.schedule.decisionTicks.includes(meta.tickKind)) {
            continue;
          }
          const series = windowStore.readSeriesByKey(lookupKey);
          const lastBar = series[series.length - 1]?.rawBar;
          if (!lastBar) {
            continue;
          }
          const effectiveTime = availabilityKey({
            period: meta.period,
            timestamp: lastBar.timestamp,
          });
          await entry.plugin.evaluateSilent({
            securityCode: meta.securityCode,
            timestamp: effectiveTime,
            period: meta.period,
            attributes: new Map(prewarmAttributes),
          });
        }
      }
    }
  }

  // 活跃段：按 comparePanelBarEvents 同源时序组装 PanelSlice 驱动 engine.step(slice)
  const steps: PortfolioStepResult[] = [];
  const synthesizeOpen = input.synthesizeOpeningAuctionFromDailyOpen === true;
  const dailyOpenBarsByDay = new Map<string, Map<SecurityCode, StrategyBar>>();
  const synthesizedOpenDays = new Set<string>();
  if (synthesizeOpen) {
    for (const ev of activeEvents) {
      if (
        ev.isExternalContext ||
        ev.period !== DAILY_PERIOD_MINUTES ||
        !Number.isFinite(ev.bar.open) ||
        ev.bar.open <= 0
      ) {
        continue;
      }
      const day = formatShanghaiTradingDay(ev.bar.timestamp);
      const openEffectiveMs = Date.parse(`${day}T09:25:00.000+08:00`);
      let byCode = dailyOpenBarsByDay.get(day);
      if (!byCode) {
        byCode = new Map<SecurityCode, StrategyBar>();
        dailyOpenBarsByDay.set(day, byCode);
      }
      byCode.set(ev.securityCode, {
        ...ev.bar,
        timestamp: new Date(openEffectiveMs),
        high: ev.bar.open,
        low: ev.bar.open,
        close: ev.bar.open,
        volume: '0',
        amount: '0',
        type: 'complete',
      });
    }
  }

  let cursor = 0;
  while (cursor < activeEvents.length) {
    const cur = activeEvents[cursor];
    if (synthesizeOpen) {
      const day = formatShanghaiTradingDay(new Date(cur.effectiveMs));
      const openBars = dailyOpenBarsByDay.get(day);
      if (openBars && openBars.size > 0 && !synthesizedOpenDays.has(day)) {
        synthesizedOpenDays.add(day);
        const openSlice = assemblePanelSlice({
          effectiveMs: Date.parse(`${day}T09:25:00.000+08:00`),
          tickKind: TICK_KIND_MARKET_OPEN_0930,
          barsBySecurity: openBars,
          windowStore,
        });
        const openStep = await engine.step(openSlice);
        steps.push(openStep);
        if (input.onProgress !== undefined) {
          await input.onProgress(steps.length);
        }
      }
    }
    if (!cur.isEngineTick) {
      const bgEffectiveMs = cur.effectiveMs;
      while (
        cursor < activeEvents.length &&
        activeEvents[cursor].effectiveMs === bgEffectiveMs &&
        !activeEvents[cursor].isEngineTick
      ) {
        const item = activeEvents[cursor];
        cursor += 1;
        windowStore.pushBarByKey(item.lookupKey, item.bar);
      }
      continue;
    }

    const tickEffectiveMs = cur.effectiveMs;
    const tickKind = cur.tickKind!;
    const tickBars = new Map<SecurityCode, StrategyBar>();

    while (
      cursor < activeEvents.length &&
      activeEvents[cursor].effectiveMs === tickEffectiveMs &&
      activeEvents[cursor].tickKind === tickKind
    ) {
      const item = activeEvents[cursor];
      cursor += 1;
      windowStore.pushBarByKey(item.lookupKey, item.bar);
      tickBars.set(item.securityCode, item.bar);
    }

    if (tickBars.size > 0) {
      const slice = assemblePanelSlice({
        effectiveMs: tickEffectiveMs,
        tickKind,
        barsBySecurity: tickBars,
        windowStore,
      });
      const stepResult = await engine.step(slice);
      steps.push(stepResult);
      if (input.onProgress !== undefined) {
        await input.onProgress(steps.length);
      }
    }
  }

  return Object.freeze({
    steps: Object.freeze(steps),
    fills: engine.getFills(),
    nettingFills: engine.getNettingFills(),
    rejections: engine.getRejections(),
    deferredSells: engine.broker.getDeferredSellOrders(),
    dailyNav: engine.getDailyNavSeries(),
    finalLedgerSnapshot: engine.ledger.snapshot(),
    engine,
    prewarmEventCount: prewarmEvents.length,
    activeEventCount: activeEvents.length,
  });
}
