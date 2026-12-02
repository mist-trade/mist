import * as pl from 'nodejs-polars';

const COL_TIMESTAMP = 'timestamp';
const COL_OPEN = 'open';
const COL_HIGH = 'high';
const COL_LOW = 'low';
const COL_CLOSE = 'close';
const OHLC_COLUMNS = [COL_OPEN, COL_HIGH, COL_LOW, COL_CLOSE] as const;

const ALIAS_NULL_OR_NAN = 'nullOrNanCount';
const ALIAS_REVERSED = 'reversedCount';
const ALIAS_NEGATIVE = 'negativeCount';
const ALIAS_BOUNDARY = 'boundaryCount';
const DIFF_NULL_BEHAVIOR_IGNORE = 'ignore' as const;

/**
 * 结构化最小入参（与 StrategyBar 结构兼容；本库零 @app 依赖）。
 */
export interface BarSeriesIntegrityInput {
  readonly period: number;
  readonly timestamp: Date;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
}

export type BarSeriesValidationReason =
  | 'insufficient_bars'
  | 'timestamp_reversed'
  | 'invalid_price'
  | 'price_boundary_violation'
  | 'contains_null_or_nan';

export type BarSeriesValidationOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: BarSeriesValidationReason };

/**
 * Polars 向量化行情序列质检（盘前预热用，纯函数、无 I/O）：
 * 单遍 TypedArray 打包 5 列并通过单次 Polars select 融合校验：
 * 时间戳严格递增、四价非负有限、high >= low、OHLC 无空值。
 * volume/amount 允许 null，不参与检查。
 */
export function validateBarSeriesWithPolars(
  bars: readonly BarSeriesIntegrityInput[],
  minRequiredBars: number,
): BarSeriesValidationOutcome {
  const len = bars.length;
  if (len < Math.max(1, minRequiredBars)) {
    return { ok: false, reason: 'insufficient_bars' };
  }

  const timestamps = new BigInt64Array(len);
  const opens = new Float64Array(len);
  const highs = new Float64Array(len);
  const lows = new Float64Array(len);
  const closes = new Float64Array(len);

  let invalidTimestampCount = 0;
  for (let i = 0; i < len; i += 1) {
    const bar = bars[i];
    const ts =
      bar.timestamp instanceof Date ? bar.timestamp.getTime() : Number.NaN;
    if (Number.isFinite(ts)) {
      timestamps[i] = BigInt(Math.trunc(ts));
    } else {
      invalidTimestampCount += 1;
      timestamps[i] = 0n;
    }
    opens[i] = bar.open == null ? Number.NaN : bar.open;
    highs[i] = bar.high == null ? Number.NaN : bar.high;
    lows[i] = bar.low == null ? Number.NaN : bar.low;
    closes[i] = bar.close == null ? Number.NaN : bar.close;
  }

  const df = pl.DataFrame({
    [COL_TIMESTAMP]: pl.Series(
      COL_TIMESTAMP,
      timestamps as unknown as number[],
    ),
    [COL_OPEN]: pl.Series(COL_OPEN, opens as unknown as number[]),
    [COL_HIGH]: pl.Series(COL_HIGH, highs as unknown as number[]),
    [COL_LOW]: pl.Series(COL_LOW, lows as unknown as number[]),
    [COL_CLOSE]: pl.Series(COL_CLOSE, closes as unknown as number[]),
  });

  const nullOrNanExpr = pl
    .anyHorizontal(OHLC_COLUMNS.map((field) => pl.col(field).isNan()))
    .sum()
    .alias(ALIAS_NULL_OR_NAN);

  const reversedExpr = pl
    .col(COL_TIMESTAMP)
    .diff({ n: 1, nullBehavior: DIFF_NULL_BEHAVIOR_IGNORE })
    .lt(0)
    .sum()
    .alias(ALIAS_REVERSED);

  const negativeExpr = pl
    .anyHorizontal(OHLC_COLUMNS.map((field) => pl.col(field).lt(0)))
    .sum()
    .alias(ALIAS_NEGATIVE);

  const boundaryExpr = pl
    .col(COL_HIGH)
    .lt(pl.col(COL_LOW))
    .sum()
    .alias(ALIAS_BOUNDARY);

  const row = df
    .select(nullOrNanExpr, reversedExpr, negativeExpr, boundaryExpr)
    .rows()[0];

  const nullOrNanCount = Number(row[0]) + invalidTimestampCount;
  if (nullOrNanCount > 0) {
    return { ok: false, reason: 'contains_null_or_nan' };
  }

  const reversedCount = Number(row[1]);
  if (reversedCount > 0) {
    return { ok: false, reason: 'timestamp_reversed' };
  }

  const negativeCount = Number(row[2]);
  if (negativeCount > 0) {
    return { ok: false, reason: 'invalid_price' };
  }

  const boundaryCount = Number(row[3]);
  if (boundaryCount > 0) {
    return { ok: false, reason: 'price_boundary_violation' };
  }

  return { ok: true };
}
