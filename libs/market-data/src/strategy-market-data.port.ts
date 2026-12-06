import type {
  StrategyBar,
  StrategyHistorySource,
  StrategyRealtimeSource,
} from './strategy-bar';

/**
 * Canonical runs resolve their series from the external splice policy.
 * The provider variant exists only to replay runs created before that policy.
 */
export type ReplayDataSelection =
  | { readonly kind: 'canonical' }
  | { readonly kind: 'provider'; readonly source: StrategyHistorySource };

/**
 * Mutually exclusive security selector for historical replay queries:
 * - `securityCode`: canonical and code-keyed replay paths (mapped at DB adapter boundary);
 * - `securityId`: legacy numeric-ID persistence edge (`provider` replay only).
 */
export type ReplaySecurityTarget =
  | { readonly securityCode: string; readonly securityId?: never }
  | { readonly securityId: number; readonly securityCode?: never };

export type StrategyReplayPageCriteria = ReplaySecurityTarget & {
  readonly selection: ReplayDataSelection;
  readonly period: number;
  readonly startAt: Date;
  readonly endAt: Date;
  readonly afterTimestamp?: Date;
};

export interface StrategyReplayPage {
  readonly bars: readonly StrategyBar[];
  readonly nextAfterTimestamp: Date | null;
}

export interface StrategyRealtimeWindowCriteria {
  readonly securityId: number;
  readonly source: StrategyRealtimeSource;
  /** Required for canonical policy resolution (overrides are keyed by code). */
  readonly securityCode?: string;
  readonly period: number;
  readonly anchorAt: Date;
  /** 锚 bar 的可用时刻（availabilityKey）：hydration 因果过滤基准。 */
  readonly anchorAvailabilityMs: number;
  readonly requiredBars: number;
}

export interface StrategyRealtimeWindow {
  readonly bars: readonly StrategyBar[];
}

/**
 * Decoded internal wake-up reference. Queue serialization/versioning belongs
 * to the realtime runtime boundary, not this domain interface.
 */
export interface StrategyTrigger {
  readonly securityId: number;
  readonly source: StrategyRealtimeSource;
  readonly period: 1;
  readonly timestamp: Date;
  readonly outcome: 'sealed' | 'discarded';
}

export type StrategyMarketObservation =
  | {
      readonly outcome: 'sealed';
      readonly bar: StrategyBar;
    }
  | {
      readonly outcome: 'discarded';
      readonly securityId: number;
      readonly source: StrategyRealtimeSource;
      readonly period: 1;
      readonly timestamp: Date;
    };

export type StrategyReplayWindowCriteria = ReplaySecurityTarget & {
  readonly selection: ReplayDataSelection;
  readonly period: number;
  /** Exclusive upper bound: only bars strictly before this timestamp are returned. */
  readonly endAt: Date;
  readonly requiredBars: number;
};

export interface StrategyReplayWindow {
  readonly bars: readonly StrategyBar[];
}

export interface StrategyReplayMarketDataPort {
  readReplayPage(
    criteria: StrategyReplayPageCriteria,
  ): Promise<StrategyReplayPage>;

  loadReplayWindow(
    criteria: StrategyReplayWindowCriteria,
  ): Promise<StrategyReplayWindow>;
}

export interface StrategyRealtimeMarketDataPort {
  loadRealtimeWindow(
    criteria: StrategyRealtimeWindowCriteria,
  ): Promise<StrategyRealtimeWindow>;

  resolveRealtimeObservation(
    trigger: StrategyTrigger,
  ): Promise<StrategyMarketObservation>;
}

/**
 * Complete strategy market-data capability. Runtime applications depend only
 * on the replay or realtime sub-port they actually implement.
 */
export interface StrategyMarketDataPort
  extends StrategyReplayMarketDataPort,
    StrategyRealtimeMarketDataPort {}
