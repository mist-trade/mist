import {
  StrategySeriesImputer,
  type ProjectedStrategyBar,
  type StrategyBar,
} from '@app/market-data';
import { contextSeriesKey } from '@app/strategy';
import {
  createContextKey,
  TickBlackboard,
} from '../blackboard/tick-blackboard';
import {
  assertValidSecurityCode,
  type EngineTickKind,
  type PanelSlice,
  type SecurityCode,
} from '../contracts/types';
import { InvalidPortfolioEngineConfigError } from '../portfolio-engine.errors';
import {
  BACKGROUND_TICK_PRIORITY,
  DAILY_PERIOD_MINUTES,
  FIVE_MINUTE_PERIOD_MINUTES,
  SERIES_LOOKUP_SEPARATOR,
  THIRTY_MINUTE_PERIOD_MINUTES,
  TICK_KIND_BAR_CLOSE_30M,
  TICK_KIND_BAR_CLOSE_5M,
  TICK_KIND_MARKET_CLOSE_1500,
  TICK_KIND_PRIORITY,
} from './panel-slice.constants';

const EMPTY_PROJECTED_SERIES: readonly ProjectedStrategyBar[] = Object.freeze(
  [],
);

/**
 * 组合引擎内部 `(securityCode, period)` 查表键构造函数（离线回测与实时流同源共享）。
 */
export function seriesLookupKey(securityCode: string, period: number): string {
  return `${securityCode}${SERIES_LOOKUP_SEPARATOR}${period}`;
}

/**
 * 周期（分钟）到 `PortfolioEngine` 切片时钟 `EngineTickKind` 的统一映射。
 */
export function mapPeriodToTickKind(period: number): EngineTickKind {
  switch (period) {
    case DAILY_PERIOD_MINUTES:
      return TICK_KIND_MARKET_CLOSE_1500;
    case FIVE_MINUTE_PERIOD_MINUTES:
      return TICK_KIND_BAR_CLOSE_5M;
    case THIRTY_MINUTE_PERIOD_MINUTES:
    default:
      return TICK_KIND_BAR_CLOSE_30M;
  }
}

/**
 * 返回同 `effectiveMs` 事件释放优先级：
 * `背景窗口 Bar (0) -> BAR_CLOSE_5M (2) -> BAR_CLOSE_30M (3) -> MARKET_CLOSE_1500 (6)`。
 */
export function getTickPriority(tickKind: EngineTickKind | undefined): number {
  return tickKind === undefined
    ? BACKGROUND_TICK_PRIORITY
    : TICK_KIND_PRIORITY[tickKind];
}

export interface OrderablePanelBarEvent {
  readonly effectiveMs: number;
  readonly tickKind?: EngineTickKind;
  readonly period: number;
  readonly barTimeMs: number;
  readonly securityCode: SecurityCode;
}

/**
 * 同源确定性事件排序器（离线 `runDecisionFlowPortfolioBacktest` 与实时 `RealtimePortfolioRuntime` 共享）：
 * 1. `effectiveMs` 升序；
 * 2. 同刻优先级：`背景窗口 Bar -> BAR_CLOSE_5M -> BAR_CLOSE_30M -> MARKET_CLOSE_1500`；
 * 3. `period` 升序；
 * 4. `barTimeMs` 升序；
 * 5. `securityCode` 字典序升序。
 */
export function comparePanelBarEvents(
  a: OrderablePanelBarEvent,
  b: OrderablePanelBarEvent,
): number {
  if (a.effectiveMs !== b.effectiveMs) {
    return a.effectiveMs - b.effectiveMs;
  }
  const priorityDiff =
    getTickPriority(a.tickKind) - getTickPriority(b.tickKind);
  if (priorityDiff !== 0) {
    return priorityDiff;
  }
  if (a.period !== b.period) {
    return a.period - b.period;
  }
  if (a.barTimeMs !== b.barTimeMs) {
    return a.barTimeMs - b.barTimeMs;
  }
  return a.securityCode < b.securityCode
    ? -1
    : a.securityCode > b.securityCode
      ? 1
      : 0;
}

export interface SeriesWindowSpec {
  readonly securityCode: SecurityCode;
  readonly period: number;
  readonly budget: number;
  /** 是否同时发布到 `TickBlackboard` 全局作用域（用于跨标的外联上下文序列，如宏观基准指数）。 */
  readonly exposeGlobally?: boolean;
}

export interface RegisteredSeriesWindowInfo {
  readonly lookupKey: string;
  readonly securityCode: SecurityCode;
  readonly period: number;
  readonly budget: number;
  readonly exposeGlobally: boolean;
}

interface MutableSeriesWindow {
  readonly lookupKey: string;
  readonly securityCode: SecurityCode;
  readonly period: number;
  readonly imputer: StrategySeriesImputer;
  budget: number;
  exposeGlobally: boolean;
  lastBarMs?: number;
}

/**
 * 按 `(securityCode, period)` 维护的有界滚动滑窗仓库：
 *
 * - 统一封装 `StrategySeriesImputer` 的严格单调追加、容量裁剪与只读黑板发布；
 * - 支持纯外部上下文序列同时发布至 `TickBlackboard` 全局作用域与标的自身作用域，
 *   保障 `[0]` 背景板求值器与 `[1]` `DefaultTimeSeriesPluginAdapter` 跨标的只读读取。
 */
export class BoundedSeriesWindowStore {
  private readonly windows = new Map<string, MutableSeriesWindow>();

  registerWindow(spec: SeriesWindowSpec): string {
    assertValidSecurityCode(spec.securityCode);
    if (!Number.isSafeInteger(spec.period) || spec.period <= 0) {
      throw new InvalidPortfolioEngineConfigError(
        `Window period must be a positive safe integer, got ${String(spec.period)}`,
      );
    }
    const normalizedBudget = Math.max(1, Math.trunc(spec.budget));
    const lookupKey = seriesLookupKey(spec.securityCode, spec.period);
    const existing = this.windows.get(lookupKey);
    if (existing !== undefined) {
      if (normalizedBudget > existing.budget) {
        existing.budget = normalizedBudget;
      }
      if (spec.exposeGlobally === true) {
        existing.exposeGlobally = true;
      }
      return lookupKey;
    }

    this.windows.set(lookupKey, {
      lookupKey,
      securityCode: spec.securityCode,
      period: spec.period,
      imputer: new StrategySeriesImputer(),
      budget: normalizedBudget,
      exposeGlobally: spec.exposeGlobally === true,
    });
    return lookupKey;
  }

  hasWindow(securityCode: SecurityCode, period: number): boolean {
    return this.windows.has(seriesLookupKey(securityCode, period));
  }

  hasWindowByKey(lookupKey: string): boolean {
    return this.windows.has(lookupKey);
  }

  pushBar(
    securityCode: SecurityCode,
    period: number,
    bar: StrategyBar,
  ): boolean {
    return this.pushBarByKey(seriesLookupKey(securityCode, period), bar);
  }

  pushBarByKey(lookupKey: string, bar: StrategyBar): boolean {
    const win = this.windows.get(lookupKey);
    if (win === undefined) {
      return false;
    }
    const ts = bar.timestamp.getTime();
    if (!Number.isFinite(ts)) {
      return false;
    }
    if (win.lastBarMs !== undefined && ts <= win.lastBarMs) {
      return false;
    }
    win.imputer.append(bar);
    while (win.imputer.read().length > win.budget) {
      win.imputer.trim();
    }
    win.lastBarMs = ts;
    return true;
  }

  readSeries(
    securityCode: SecurityCode,
    period: number,
  ): readonly ProjectedStrategyBar[] {
    return this.readSeriesByKey(seriesLookupKey(securityCode, period));
  }

  readSeriesByKey(lookupKey: string): readonly ProjectedStrategyBar[] {
    const win = this.windows.get(lookupKey);
    return win !== undefined ? win.imputer.read() : EMPTY_PROJECTED_SERIES;
  }

  getRegisteredSpecs(): readonly RegisteredSeriesWindowInfo[] {
    const specs: RegisteredSeriesWindowInfo[] = [];
    for (const win of this.windows.values()) {
      specs.push(
        Object.freeze({
          lookupKey: win.lookupKey,
          securityCode: win.securityCode,
          period: win.period,
          budget: win.budget,
          exposeGlobally: win.exposeGlobally,
        }),
      );
    }
    return Object.freeze(specs);
  }

  populateBlackboard(blackboard: TickBlackboard): void {
    for (const win of this.windows.values()) {
      const series = win.imputer.read();
      if (series.length === 0) {
        continue;
      }
      const frozenSeries = Object.freeze(series);
      const ctxKey = createContextKey<readonly ProjectedStrategyBar[]>(
        contextSeriesKey(win.securityCode, win.period),
      );
      blackboard.set(ctxKey, frozenSeries, win.securityCode);
      if (win.exposeGlobally) {
        blackboard.set(ctxKey, frozenSeries);
      }
    }
  }

  buildAttributesSnapshot(): Map<string, unknown> {
    const snapshot = new Map<string, unknown>();
    for (const win of this.windows.values()) {
      const series = win.imputer.read();
      if (series.length === 0) {
        continue;
      }
      snapshot.set(
        contextSeriesKey(win.securityCode, win.period),
        Object.freeze(series),
      );
    }
    return snapshot;
  }
}

export interface AssemblePanelSliceInput {
  readonly effectiveMs: number;
  readonly tickKind: EngineTickKind;
  readonly barsBySecurity: ReadonlyMap<SecurityCode, StrategyBar>;
  readonly windowStore: BoundedSeriesWindowStore;
}

/**
 * 同源 `PanelSlice` 与 `TickBlackboard` 组装器：
 * - 将所有已注册滑窗快照写入可写 `TickBlackboard`（交由 `PortfolioEngine` `[0]` 阶段求值并冻结）；
 * - 依据 `barsBySecurity` 严格生成 `tradableMask`（`bar.isSuspended !== true`），纯上下文标的绝不进入其中。
 */
export function assemblePanelSlice(input: AssemblePanelSliceInput): PanelSlice {
  const blackboard = new TickBlackboard();
  input.windowStore.populateBlackboard(blackboard);

  const tradableMask = new Map<SecurityCode, boolean>();
  for (const [code, bar] of input.barsBySecurity) {
    tradableMask.set(code, bar.isSuspended !== true);
  }

  return {
    effectiveTime: new Date(input.effectiveMs),
    tickKind: input.tickKind,
    barsBySecurity: input.barsBySecurity,
    tradableMask,
    blackboard,
  };
}
