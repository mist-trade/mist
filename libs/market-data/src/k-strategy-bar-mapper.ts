import { normalizeExternalDecimalText } from '@app/decimal';
import { isValidDate } from '@app/utils';
import { KPriceProjector } from './k-price-projector';
import { securityCodesMatch } from './security-identity-map';

import type {
  StrategyBar,
  StrategyBarType,
  StrategyMarketSource,
} from './strategy-bar';
import { DataSource, isVendorSource } from '@app/shared-data';
import { K } from '@app/shared-data';

/**
 * Historical K → canonical StrategyBar mapping.
 *
 * Unit contract: the MySQL `k` table already carries canonical units for both
 * sources — volume in shares, amount in CNY yuan — because unit conversion
 * happens once at the write layer (TDX amount 万元→元 in `TdxSource`,
 * QMT volume 手→股 in `QmtSource`; see extract-backtest-runtime design §quantity
 * profile). This mapper therefore only normalizes the DECIMAL(36,8) text and
 * performs no source-specific scaling.
 */
export function assertOhlcTopology(
  open: number,
  high: number,
  low: number,
  close: number,
): void {
  if (
    !Number.isFinite(open) ||
    !Number.isFinite(high) ||
    !Number.isFinite(low) ||
    !Number.isFinite(close) ||
    low > high ||
    high < Math.max(open, close) ||
    low > Math.min(open, close)
  ) {
    throw new TypeError('OHLC relationship is invalid');
  }
}

export function resolveSuspendFlag(
  flag: number | string | null | undefined,
): boolean | undefined {
  if (flag === null || flag === undefined) {
    return undefined;
  }
  let numeric: number;
  if (typeof flag === 'number') {
    numeric = flag;
  } else {
    const trimmed = String(flag).trim();
    if (trimmed.length === 0) {
      throw new TypeError(
        'historical strategy K suspendFlag must be a finite number',
      );
    }
    numeric = Number(trimmed);
  }
  if (!Number.isFinite(numeric)) {
    throw new TypeError(
      'historical strategy K suspendFlag must be a finite number',
    );
  }
  return numeric !== 0;
}

export interface CanonicalStrategyBarInput {
  readonly securityCode: string;
  readonly securityId?: number;
  readonly source: StrategyMarketSource;
  readonly period: number;
  readonly timestamp: Date;
  readonly open: number | string;
  readonly high: number | string;
  readonly low: number | string;
  readonly close: number | string;
  readonly volume: string | null;
  readonly amount: string | null;
  readonly type?: StrategyBarType;
  readonly isSuspended?: boolean;
}

export function createCanonicalStrategyBar(
  input: CanonicalStrategyBarInput,
): StrategyBar {
  const securityCode =
    typeof input.securityCode === 'string' ? input.securityCode.trim() : '';
  if (!securityCode) {
    throw new TypeError('StrategyBar requires a non-empty securityCode');
  }
  const priceOptions = { securityCode };
  const open = KPriceProjector(input.open, priceOptions);
  const high = KPriceProjector(input.high, priceOptions);
  const low = KPriceProjector(input.low, priceOptions);
  const close = KPriceProjector(input.close, priceOptions);
  assertOhlcTopology(open, high, low, close);

  return Object.freeze({
    ...(input.securityId !== undefined ? { securityId: input.securityId } : {}),
    securityCode,
    source: input.source,
    period: requirePositivePeriod(input.period),
    timestamp: requireTimestamp(input.timestamp),
    open,
    high,
    low,
    close,
    volume: mapHistoricalQuantity(input.volume),
    amount: mapHistoricalQuantity(input.amount),
    type: input.type ?? 'complete',
    ...(input.isSuspended !== undefined
      ? { isSuspended: input.isSuspended }
      : {}),
  });
}

export interface MapKToStrategyBarOptions {
  readonly securityCode?: string;
  readonly isSuspended?: boolean;
}

export function mapKToStrategyBar(
  k: K,
  options?: MapKToStrategyBarOptions,
): StrategyBar;
export function mapKToStrategyBar(
  k: K,
  index: number,
  array?: readonly K[],
): StrategyBar;
export function mapKToStrategyBar(
  k: K,
  options?: MapKToStrategyBarOptions | number,
): StrategyBar {
  const securityId = selectedSecurityId(k);
  const explicitSecurityCode =
    typeof options === 'object' && options !== null
      ? options.securityCode
      : undefined;
  const explicitCode =
    typeof explicitSecurityCode === 'string' ? explicitSecurityCode.trim() : '';
  const hasSecurityRelation = k.security !== undefined && k.security !== null;
  const relationCode = hasSecurityRelation
    ? typeof k.security.code === 'string'
      ? k.security.code.trim()
      : ''
    : '';
  if (hasSecurityRelation && !relationCode) {
    throw new TypeError(
      'historical strategy K with security relation requires a non-empty security.code',
    );
  }
  if (
    relationCode &&
    explicitCode &&
    !securityCodesMatch(relationCode, explicitCode)
  ) {
    throw new TypeError(
      `historical strategy K securityCode mismatch: relation="${relationCode}" vs explicit="${explicitCode}"`,
    );
  }
  const securityCode = relationCode || explicitCode;
  if (!securityCode) {
    throw new TypeError(
      'historical strategy K requires a non-empty securityCode',
    );
  }
  const explicitIsSuspended =
    typeof options === 'object' && options !== null
      ? options.isSuspended
      : undefined;
  const isSuspended =
    explicitIsSuspended ?? resolveSuspendFlag(k.kExtensionQmt?.suspendFlag);
  return createCanonicalStrategyBar({
    ...(securityId !== undefined ? { securityId } : {}),
    securityCode,
    source: mapSource(k.source),
    period: k.period,
    timestamp: k.timestamp,
    open: k.open as unknown as string | number,
    high: k.high as unknown as string | number,
    low: k.low as unknown as string | number,
    close: k.close as unknown as string | number,
    volume: k.volume,
    amount: k.amount,
    type: 'complete',
    ...(isSuspended !== undefined ? { isSuspended } : {}),
  });
}

function selectedSecurityId(k: K): number | undefined {
  const securityId = k.security?.id ?? k.securityId;
  if (securityId === undefined || securityId === null) {
    return undefined;
  }
  if (!Number.isSafeInteger(securityId) || securityId <= 0) {
    throw new TypeError('historical strategy K requires a positive securityId');
  }
  return securityId;
}

function mapSource(source: DataSource): StrategyMarketSource {
  if (isVendorSource(source)) {
    return source as StrategyMarketSource;
  }
  switch (source) {
    case DataSource.EAST_MONEY:
      return 'ef';
    case DataSource.TDX:
      return 'tdx';
    case DataSource.QMT:
      return 'qmt';
  }
  throw new TypeError(
    `unsupported historical strategy source: ${String(source)}`,
  );
}

function mapHistoricalQuantity(value: string | null): string | null {
  if (value === null) return null;
  return normalizeExternalDecimalText(value);
}

function requireTimestamp(value: Date): Date {
  if (!isValidDate(value)) {
    throw new TypeError('historical strategy K requires a valid timestamp');
  }
  return new Date(value.getTime());
}

function requirePositivePeriod(period: number): number {
  if (!Number.isSafeInteger(period) || period <= 0) {
    throw new TypeError('historical strategy K requires a positive period');
  }
  return period;
}
