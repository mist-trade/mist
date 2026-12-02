import { isEtfSecurity } from './price-limit.util';

export type StrategyPriceInput = string | number;
export type StrategyPriceScale = 2 | 3 | 4;

export interface KPriceProjectorOptions {
  readonly securityCode?: string;
  readonly maxScale?: StrategyPriceScale;
}

const STOCK_INDEX_PRICE_SCALE: StrategyPriceScale = 2;
const ETF_MAX_PRICE_SCALE: StrategyPriceScale = 4;
const DEFAULT_DB_MAX_PRICE_SCALE: StrategyPriceScale = 4;
const MAX_DECIMAL_PRICE = 999999999999999999.99;
const MAX_DECIMAL_TEXT_LENGTH = 23;
const MYSQL_FIXED_SCALE_PRICE = /^(?:0|[1-9][0-9]{0,17})\.[0-9]{2,4}$/;
const LENIENT_DECIMAL_TEXT = /^-?\d+\.\d+$/;

function resolvePriceScale(
  options?: KPriceProjectorOptions,
): StrategyPriceScale {
  if (options?.maxScale !== undefined) {
    return options.maxScale;
  }
  if (options?.securityCode) {
    return isEtfSecurity(options.securityCode)
      ? ETF_MAX_PRICE_SCALE
      : STOCK_INDEX_PRICE_SCALE;
  }
  return DEFAULT_DB_MAX_PRICE_SCALE;
}

/**
 * Project one approved MySQL or Redis price representation into the shared
 * finite-number strategy view. This function does not mutate storage.
 */
export function KPriceProjector(
  value: StrategyPriceInput,
  options?: KPriceProjectorOptions,
): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new TypeError(
        'strategy price number must be finite and non-negative',
      );
    }
    return value;
  }

  if (typeof value !== 'string') {
    throw new TypeError(
      'MySQL strategy price must be a non-negative DECIMAL(20,4) string',
    );
  }

  const targetScale = resolvePriceScale(options);

  if (!MYSQL_FIXED_SCALE_PRICE.test(value)) {
    // lenient: 多零不算脏 (1.2 / 1.200 / 01.20)，按目标精度归一
    const trimmed = value.trim();
    if (trimmed === value && LENIENT_DECIMAL_TEXT.test(trimmed)) {
      const numeric = Number(trimmed);
      if (Number.isFinite(numeric) && numeric >= 0) {
        const clamped =
          numeric > MAX_DECIMAL_PRICE ||
          trimmed.length > MAX_DECIMAL_TEXT_LENGTH
            ? Math.min(numeric, MAX_DECIMAL_PRICE)
            : numeric;
        const normalized = Number(clamped.toFixed(targetScale));
        if (Number.isFinite(normalized)) {
          return normalized;
        }
      }
    }
    throw new TypeError(
      'MySQL strategy price must be a non-negative DECIMAL(20,4) string',
    );
  }

  const projected = Number(value);
  if (!Number.isFinite(projected)) {
    throw new RangeError('MySQL strategy price is outside finite number range');
  }
  if (projected > MAX_DECIMAL_PRICE) {
    return MAX_DECIMAL_PRICE;
  }
  if (targetScale < DEFAULT_DB_MAX_PRICE_SCALE) {
    return Number(projected.toFixed(targetScale));
  }
  return projected;
}
