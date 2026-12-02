/** Every third-party provider is its own `vendor_<slug>` source. */
export type VendorSource = `vendor_${string}`;

export type StrategyMarketSource =
  | 'ef'
  | 'tdx'
  | 'qmt'
  | 'synthetic'
  | VendorSource;

/** Realtime evaluation is fed only by the two live providers. */
export type StrategyRealtimeSource = 'tdx' | 'qmt';

/** Historical replay additionally accepts third-party long-history sources. */
export type StrategyHistorySource = StrategyRealtimeSource | VendorSource;

export type StrategyBarType = 'complete' | 'incomplete';

/**
 * Runtime-neutral market fact consumed by shared strategy calculations.
 * Runtime adapters own source-unit normalization before constructing this type.
 */
export interface StrategyBar {
  readonly securityId: number;
  readonly securityCode?: string;
  readonly source: StrategyMarketSource;
  readonly period: number;
  readonly timestamp: Date;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: string | null;
  readonly amount: string | null;
  readonly type: StrategyBarType;
  readonly isSuspended?: boolean;
}
