import type { EngineTickKind } from '../contracts/types';

/** 日线周期（分钟表示）。 */
export const DAILY_PERIOD_MINUTES = 1440;

/** 5 分钟巡检周期。 */
export const FIVE_MINUTE_PERIOD_MINUTES = 5;

/** 30 分钟决策周期。 */
export const THIRTY_MINUTE_PERIOD_MINUTES = 30;

/** 默认滑窗最大保留根数。 */
export const DEFAULT_SERIES_WINDOW_BUDGET = 120;

/** `(securityCode, period)` 组合查表键分隔符。 */
export const SERIES_LOOKUP_SEPARATOR = '\u0000';

/** 背景窗口 Bar（非引擎步进 Tick）的同刻释放优先级（最高，先于所有引擎 Tick）。 */
export const BACKGROUND_TICK_PRIORITY = 0;

export const TICK_KIND_MARKET_OPEN_0930: EngineTickKind = 'MARKET_OPEN_0930';
export const TICK_KIND_BAR_CLOSE_5M: EngineTickKind = 'BAR_CLOSE_5M';
export const TICK_KIND_BAR_CLOSE_30M: EngineTickKind = 'BAR_CLOSE_30M';
export const TICK_KIND_EOD_SENTINEL_1430: EngineTickKind = 'EOD_SENTINEL_1430';
export const TICK_KIND_EOD_SENTINEL_1450: EngineTickKind = 'EOD_SENTINEL_1450';
export const TICK_KIND_MARKET_CLOSE_1500: EngineTickKind = 'MARKET_CLOSE_1500';

/**
 * 同 `effectiveMs` 严格释放优先级：
 * `背景窗口 Bar (0) -> MARKET_OPEN_0930 (1) -> BAR_CLOSE_5M (2) -> BAR_CLOSE_30M (3) -> EOD_SENTINEL_1430 (4) -> EOD_SENTINEL_1450 (5) -> MARKET_CLOSE_1500 (6)`。
 */
export const TICK_KIND_PRIORITY: Readonly<Record<EngineTickKind, number>> =
  Object.freeze({
    MARKET_OPEN_0930: 1,
    BAR_CLOSE_5M: 2,
    BAR_CLOSE_30M: 3,
    EOD_SENTINEL_1430: 4,
    EOD_SENTINEL_1450: 5,
    MARKET_CLOSE_1500: 6,
  });
