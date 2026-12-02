import type { EtfAssetClass } from '@app/shared-data';
import type pl from 'nodejs-polars';
import type { SplicePolicy } from '../canonical/splice-policy.types';
import type { StrategyBar, StrategyHistorySource } from '../strategy-bar';

export type PanelAssetClass = `${EtfAssetClass}`;

export type PanelSourceSelection =
  | {
      readonly kind: 'priority';
      readonly sources: readonly StrategyHistorySource[];
    }
  | { readonly kind: 'provider'; readonly source: StrategyHistorySource }
  | { readonly kind: 'policy'; readonly policy: SplicePolicy };

export type PanelFeatureSourceCol =
  | 'open'
  | 'high'
  | 'low'
  | 'close'
  | 'volume'
  | 'amount';

export type PanelAtrInitMode = 'ewm' | 'wilder_sma';

export type PanelFeatureSpec =
  | {
      readonly kind: 'ema';
      readonly alias: string;
      readonly sourceCol: PanelFeatureSourceCol;
      readonly period: number;
      readonly minPeriods?: number;
    }
  | {
      readonly kind: 'atr';
      readonly alias: string;
      readonly period: number;
      readonly initMode?: PanelAtrInitMode;
      readonly minPeriods?: number;
    }
  | { readonly kind: 'cyc'; readonly alias: string; readonly period: number }
  | {
      readonly kind: 'rolling_mean';
      readonly alias: string;
      readonly sourceCol: string;
      readonly windowSize: number;
      readonly minPeriods?: number;
    }
  | {
      readonly kind: 'rolling_std';
      readonly alias: string;
      readonly sourceCol: string;
      readonly windowSize: number;
      readonly minPeriods?: number;
      readonly ddof?: 0 | 1;
    }
  | {
      readonly kind: 'rolling_max';
      readonly alias: string;
      readonly sourceCol: string;
      readonly windowSize: number;
      readonly minPeriods?: number;
    }
  | {
      readonly kind: 'rolling_min';
      readonly alias: string;
      readonly sourceCol: string;
      readonly windowSize: number;
      readonly minPeriods?: number;
    }
  | {
      readonly kind: 'rolling_sum';
      readonly alias: string;
      readonly sourceCol: string;
      readonly windowSize: number;
      readonly minPeriods?: number;
    }
  | {
      readonly kind: 'down_bar_max_volume';
      readonly alias: string;
      readonly windowSize: number;
      readonly minPeriods?: number;
    }
  | {
      readonly kind: 'clv';
      readonly alias: string;
    }
  | {
      readonly kind: 'shift';
      readonly alias: string;
      readonly sourceCol: string;
      readonly periods: number;
    }
  | {
      readonly kind: 'return_n';
      readonly alias: string;
      readonly period: number;
    }
  | { readonly kind: 'listed_days'; readonly alias: string }
  | {
      readonly kind: 'cs_rank';
      readonly alias: string;
      readonly sourceCol: string;
      readonly descending?: boolean;
    }
  | {
      readonly kind: 'cs_zscore';
      readonly alias: string;
      readonly sourceCol: string;
    };

export interface PanelSecurityMetadata {
  readonly listDate?: string; // YYYY-MM-DD (Asia/Shanghai)
  readonly trackGroup?: string;
  readonly assetClass?: PanelAssetClass;
  readonly themeGroup?: string;
}

export interface TradableMaskOptions {
  readonly minListedTradingDays?: number;
  readonly avgAmountWindow?: number;
  readonly minAvgAmount?: number;
  readonly requirePositiveTurnover?: boolean;
  readonly trackGroupBySecurity?: ReadonlyMap<string, string>;
  readonly maxSecuritiesPerTrack?: number;
  readonly allowedAssetClasses?: readonly PanelAssetClass[];
}

export interface PanelCacheOptions {
  readonly enabled: boolean;
  readonly cacheDir?: string;
}

export interface DailyPanelQuery {
  readonly securityCodes: readonly string[];
  readonly startDate: Date;
  readonly endDate: Date;
  readonly period?: number;
  readonly sourceSelection?: PanelSourceSelection;
  readonly features?: readonly PanelFeatureSpec[];
  readonly tradableMask?: TradableMaskOptions;
  readonly securityMetaByCode?: ReadonlyMap<string, PanelSecurityMetadata>;
  readonly cache?: PanelCacheOptions;
}

export interface IntradayHoldingRange {
  readonly securityCode: string;
  readonly startAt: Date;
  readonly endAt: Date;
}

export interface IntradayBarsQuery {
  readonly holdings: readonly IntradayHoldingRange[];
  readonly period?: number;
  readonly sourceSelection?: PanelSourceSelection;
}

export interface PanelColumnsView {
  readonly timestampMs: readonly number[];
  readonly securityCode: readonly string[];
  readonly open: readonly number[];
  readonly high: readonly number[];
  readonly low: readonly number[];
  readonly close: readonly number[];
  readonly volume: readonly number[];
  readonly amount: readonly number[];
  readonly adjFactor: readonly number[];
  readonly isSuspended: readonly boolean[];
  readonly tradableMask: readonly boolean[];
  readonly extra: Readonly<
    Record<string, readonly (number | boolean | string | null)[]>
  >;
}

export interface PanelFrame {
  readonly dataFrame: pl.DataFrame;
  readonly rowCount: number;
  readonly securityCodes: readonly string[];
  readonly columns: readonly string[];
  readonly cacheHit: boolean;
  readonly cacheKey: string | null;
  readonly dataWatermark: string;
  toColumns(): PanelColumnsView;
}

export interface PanelDataPort {
  loadDailyPanel(query: DailyPanelQuery): Promise<PanelFrame>;
  loadIntradayBars(
    query: IntradayBarsQuery,
  ): Promise<ReadonlyMap<string, readonly StrategyBar[]>>;
  close?(): Promise<void>;
}
