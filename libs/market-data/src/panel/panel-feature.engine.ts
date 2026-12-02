import { ASIA_SHANGHAI_TIMEZONE } from '@app/timezone';
import { formatInTimeZone } from 'date-fns-tz';
import pl from 'nodejs-polars';
import {
  PANEL_ATR_INIT_MODES,
  PANEL_BIT_PACKING,
  PANEL_COLUMNS,
  PANEL_FEATURE_KINDS,
  PANEL_INTERNAL_COLUMNS,
  PANEL_MASK_SENTINELS,
  PANEL_MYSQL_DEFAULTS,
  PANEL_TRADABLE_DEFAULTS,
} from './panel.constants';
import type {
  PanelColumnsView,
  PanelFeatureSpec,
  PanelFrame,
  PanelSecurityMetadata,
  PanelTypedColumnsOptions,
  PanelTypedColumnsView,
  TradableMaskOptions,
} from './panel-data.port';

const SHANGHAI_DATE_FORMAT = 'yyyy-MM-dd';
const FEATURE_EMA_NUMERATOR = 2;
const RESERVED_FEATURE_COLUMNS: ReadonlySet<string> = new Set([
  PANEL_COLUMNS.TIMESTAMP_MS,
  PANEL_COLUMNS.SECURITY_CODE,
  PANEL_COLUMNS.OPEN,
  PANEL_COLUMNS.HIGH,
  PANEL_COLUMNS.LOW,
  PANEL_COLUMNS.CLOSE,
  PANEL_COLUMNS.VOLUME,
  PANEL_COLUMNS.AMOUNT,
  PANEL_COLUMNS.ADJ_FACTOR,
  PANEL_COLUMNS.IS_SUSPENDED,
  PANEL_COLUMNS.TRADABLE_MASK,
  PANEL_COLUMNS.LISTED_TRADING_DAYS,
  PANEL_COLUMNS.AVG_AMOUNT_20,
]);

const BASE_NUMERIC_COLUMNS: ReadonlySet<string> = new Set([
  PANEL_COLUMNS.OPEN,
  PANEL_COLUMNS.HIGH,
  PANEL_COLUMNS.LOW,
  PANEL_COLUMNS.CLOSE,
  PANEL_COLUMNS.VOLUME,
  PANEL_COLUMNS.AMOUNT,
  PANEL_COLUMNS.ADJ_FACTOR,
]);

const CORE_COLUMNS_VIEW_SET: ReadonlySet<string> = new Set([
  PANEL_COLUMNS.TIMESTAMP_MS,
  PANEL_COLUMNS.SECURITY_CODE,
  PANEL_COLUMNS.OPEN,
  PANEL_COLUMNS.HIGH,
  PANEL_COLUMNS.LOW,
  PANEL_COLUMNS.CLOSE,
  PANEL_COLUMNS.VOLUME,
  PANEL_COLUMNS.AMOUNT,
  PANEL_COLUMNS.ADJ_FACTOR,
  PANEL_COLUMNS.IS_SUSPENDED,
  PANEL_COLUMNS.TRADABLE_MASK,
]);

export interface PanelRawColumnarData {
  readonly rowCount: number;
  readonly securityCodes: readonly string[];
  readonly timestampMs: BigInt64Array;
  readonly securityCode: readonly string[];
  readonly secIdx: Int32Array;
  readonly open: Float64Array;
  readonly high: Float64Array;
  readonly low: Float64Array;
  readonly close: Float64Array;
  readonly volume: Float64Array;
  readonly amount: Float64Array;
  readonly adjFactor: Float64Array;
  readonly isSuspended: Uint8Array;
}

export interface MaterializePanelFrameOptions {
  readonly raw: PanelRawColumnarData;
  readonly features?: readonly PanelFeatureSpec[];
  readonly tradableMask?: TradableMaskOptions;
  readonly securityMetaByCode?: ReadonlyMap<string, PanelSecurityMetadata>;
  readonly cacheHit?: boolean;
  readonly cacheKey?: string | null;
  readonly dataWatermark?: string;
}

interface ResolvedTrackPlan {
  readonly hasExplicitTracks: boolean;
  readonly trackIdxBySecIdx: Int32Array;
}

export function createEmptyRawColumnarData(
  securityCodes: readonly string[] = [],
): PanelRawColumnarData {
  return {
    rowCount: 0,
    securityCodes: [...securityCodes],
    timestampMs: new BigInt64Array(0),
    securityCode: [],
    secIdx: new Int32Array(0),
    open: new Float64Array(0),
    high: new Float64Array(0),
    low: new Float64Array(0),
    close: new Float64Array(0),
    volume: new Float64Array(0),
    amount: new Float64Array(0),
    adjFactor: new Float64Array(0),
    isSuspended: new Uint8Array(0),
  };
}

/**
 * Parses a YYYY-MM-DD calendar string as Asia/Shanghai midnight epoch ms (bigint).
 */
export function parseShanghaiMidnightMs(listDate: string): bigint {
  const trimmed = listDate.trim();
  if (!PANEL_MASK_SENTINELS.LIST_DATE_PATTERN.test(trimmed)) {
    throw new TypeError(
      `Invalid Asia/Shanghai listDate "${listDate}"; expected YYYY-MM-DD`,
    );
  }
  const parsed = new Date(
    `${trimmed}${PANEL_MASK_SENTINELS.SHANGHAI_MIDNIGHT_SUFFIX}`,
  );
  if (
    !Number.isFinite(parsed.getTime()) ||
    formatInTimeZone(parsed, ASIA_SHANGHAI_TIMEZONE, SHANGHAI_DATE_FORMAT) !==
      trimmed
  ) {
    throw new TypeError(`Invalid Asia/Shanghai calendar date "${listDate}"`);
  }
  return BigInt(parsed.getTime());
}

function buildEmptyPanelDataFrame(): pl.DataFrame {
  return pl.DataFrame({
    [PANEL_COLUMNS.TIMESTAMP_MS]: pl.Series(
      PANEL_COLUMNS.TIMESTAMP_MS,
      [],
      pl.Int64,
    ),
    [PANEL_COLUMNS.SECURITY_CODE]: pl.Series(
      PANEL_COLUMNS.SECURITY_CODE,
      [],
      pl.Utf8,
    ),
    [PANEL_INTERNAL_COLUMNS.SEC_IDX]: pl.Series(
      PANEL_INTERNAL_COLUMNS.SEC_IDX,
      [],
      pl.Int32,
    ),
    [PANEL_COLUMNS.OPEN]: pl.Series(PANEL_COLUMNS.OPEN, [], pl.Float64),
    [PANEL_COLUMNS.HIGH]: pl.Series(PANEL_COLUMNS.HIGH, [], pl.Float64),
    [PANEL_COLUMNS.LOW]: pl.Series(PANEL_COLUMNS.LOW, [], pl.Float64),
    [PANEL_COLUMNS.CLOSE]: pl.Series(PANEL_COLUMNS.CLOSE, [], pl.Float64),
    [PANEL_COLUMNS.VOLUME]: pl.Series(PANEL_COLUMNS.VOLUME, [], pl.Float64),
    [PANEL_COLUMNS.AMOUNT]: pl.Series(PANEL_COLUMNS.AMOUNT, [], pl.Float64),
    [PANEL_COLUMNS.ADJ_FACTOR]: pl.Series(
      PANEL_COLUMNS.ADJ_FACTOR,
      [],
      pl.Float64,
    ),
    [PANEL_COLUMNS.IS_SUSPENDED]: pl.Series(
      PANEL_COLUMNS.IS_SUSPENDED,
      [],
      pl.Bool,
    ),
  });
}

function typedSeries(
  name: string,
  values: BigInt64Array | Int32Array | Float64Array | Uint8Array,
): pl.Series {
  return pl.Series(name, values as unknown as number[]);
}

/**
 * Constructs the canonical Polars DataFrame retaining `securityCode` (Utf8) and
 * adding internal `_secIdx` (Int32) for `.over('_secIdx')` window partitioning.
 */
export function buildPanelDataFrame(raw: PanelRawColumnarData): pl.DataFrame {
  if (raw.rowCount === 0) {
    return buildEmptyPanelDataFrame();
  }

  return pl.DataFrame({
    [PANEL_COLUMNS.TIMESTAMP_MS]: typedSeries(
      PANEL_COLUMNS.TIMESTAMP_MS,
      raw.timestampMs,
    ),
    [PANEL_COLUMNS.SECURITY_CODE]: pl.Series(
      PANEL_COLUMNS.SECURITY_CODE,
      raw.securityCode as string[],
      pl.Utf8,
    ),
    [PANEL_INTERNAL_COLUMNS.SEC_IDX]: typedSeries(
      PANEL_INTERNAL_COLUMNS.SEC_IDX,
      raw.secIdx,
    ),
    [PANEL_COLUMNS.OPEN]: typedSeries(PANEL_COLUMNS.OPEN, raw.open),
    [PANEL_COLUMNS.HIGH]: typedSeries(PANEL_COLUMNS.HIGH, raw.high),
    [PANEL_COLUMNS.LOW]: typedSeries(PANEL_COLUMNS.LOW, raw.low),
    [PANEL_COLUMNS.CLOSE]: typedSeries(PANEL_COLUMNS.CLOSE, raw.close),
    [PANEL_COLUMNS.VOLUME]: typedSeries(PANEL_COLUMNS.VOLUME, raw.volume),
    [PANEL_COLUMNS.AMOUNT]: typedSeries(PANEL_COLUMNS.AMOUNT, raw.amount),
    [PANEL_COLUMNS.ADJ_FACTOR]: typedSeries(
      PANEL_COLUMNS.ADJ_FACTOR,
      raw.adjFactor,
    ),
    [PANEL_COLUMNS.IS_SUSPENDED]: typedSeries(
      PANEL_COLUMNS.IS_SUSPENDED,
      raw.isSuspended,
    ).cast(pl.Bool),
  });
}

function assertPositiveInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${label} must be an integer >= 1, got ${value}`);
  }
}

function assertNonNegativeNumber(value: number, label: string): void {
  if (!Number.isFinite(value) || value < 0) {
    throw new RangeError(`${label} must be a finite number >= 0, got ${value}`);
  }
}

function assertNonNegativeInt(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be an integer >= 0, got ${value}`);
  }
}

function validateRollingWindowArgs(
  kind: string,
  alias: string,
  windowSize: number,
  minPeriods: number | undefined,
): void {
  assertPositiveInt(windowSize, `${kind}(${alias}).windowSize`);
  if (minPeriods !== undefined) {
    assertPositiveInt(minPeriods, `${kind}(${alias}).minPeriods`);
    if (minPeriods > windowSize) {
      throw new RangeError(
        `${kind}(${alias}).minPeriods (${minPeriods}) exceeds windowSize (${windowSize})`,
      );
    }
  }
}

function validateFeatureSpecs(
  features: readonly PanelFeatureSpec[],
  existingColumns: ReadonlySet<string>,
): ReadonlySet<string> {
  const seenAliases = new Set<string>();
  const baseAvailableCols = new Set<string>([
    ...BASE_NUMERIC_COLUMNS,
    ...existingColumns,
  ]);
  const stage1Aliases = new Set<string>();
  const stage2Aliases = new Set<string>();

  for (const spec of features) {
    const alias = spec.alias.trim();
    if (
      alias.length === 0 ||
      alias !== spec.alias ||
      alias.startsWith(PANEL_MASK_SENTINELS.INTERNAL_COL_PREFIX) ||
      RESERVED_FEATURE_COLUMNS.has(alias) ||
      seenAliases.has(alias)
    ) {
      throw new TypeError(`Invalid or duplicate feature alias "${spec.alias}"`);
    }

    switch (spec.kind) {
      case PANEL_FEATURE_KINDS.EMA:
        assertPositiveInt(spec.period, `${spec.kind}(${alias}).period`);
        if (spec.minPeriods !== undefined) {
          assertPositiveInt(
            spec.minPeriods,
            `${spec.kind}(${alias}).minPeriods`,
          );
        }
        if (!baseAvailableCols.has(spec.sourceCol)) {
          throw new TypeError(
            `Feature "${alias}" (${spec.kind}) references unknown or non-base sourceCol "${spec.sourceCol}"`,
          );
        }
        stage1Aliases.add(alias);
        break;
      case PANEL_FEATURE_KINDS.LISTED_DAYS:
      case PANEL_FEATURE_KINDS.CLV:
        stage1Aliases.add(alias);
        break;
      case PANEL_FEATURE_KINDS.ATR: {
        assertPositiveInt(spec.period, `${spec.kind}(${alias}).period`);
        const initMode = spec.initMode ?? PANEL_ATR_INIT_MODES.EWM;
        if (
          initMode !== PANEL_ATR_INIT_MODES.EWM &&
          initMode !== PANEL_ATR_INIT_MODES.WILDER_SMA
        ) {
          throw new TypeError(
            `${spec.kind}(${alias}).initMode must be "${PANEL_ATR_INIT_MODES.EWM}" or "${PANEL_ATR_INIT_MODES.WILDER_SMA}", got "${String(spec.initMode)}"`,
          );
        }
        if (initMode === PANEL_ATR_INIT_MODES.WILDER_SMA) {
          if (spec.minPeriods !== undefined) {
            throw new RangeError(
              `${spec.kind}(${alias}).minPeriods is not supported when initMode="${PANEL_ATR_INIT_MODES.WILDER_SMA}"`,
            );
          }
        } else if (spec.minPeriods !== undefined) {
          assertPositiveInt(
            spec.minPeriods,
            `${spec.kind}(${alias}).minPeriods`,
          );
        }
        stage2Aliases.add(alias);
        break;
      }
      case PANEL_FEATURE_KINDS.CYC:
      case PANEL_FEATURE_KINDS.RETURN_N:
        assertPositiveInt(spec.period, `${spec.kind}(${alias}).period`);
        stage2Aliases.add(alias);
        break;
      case PANEL_FEATURE_KINDS.DOWN_BAR_MAX_VOLUME:
        validateRollingWindowArgs(
          spec.kind,
          alias,
          spec.windowSize,
          spec.minPeriods,
        );
        stage2Aliases.add(alias);
        break;
      case PANEL_FEATURE_KINDS.ROLLING_MEAN:
      case PANEL_FEATURE_KINDS.ROLLING_STD:
      case PANEL_FEATURE_KINDS.ROLLING_MAX:
      case PANEL_FEATURE_KINDS.ROLLING_MIN:
      case PANEL_FEATURE_KINDS.ROLLING_SUM: {
        validateRollingWindowArgs(
          spec.kind,
          alias,
          spec.windowSize,
          spec.minPeriods,
        );
        if (spec.kind === PANEL_FEATURE_KINDS.ROLLING_STD) {
          const ddof = spec.ddof ?? PANEL_MASK_SENTINELS.DEFAULT_STD_DDOF;
          if (
            ddof !== PANEL_MASK_SENTINELS.POPULATION_STD_DDOF &&
            ddof !== PANEL_MASK_SENTINELS.DEFAULT_STD_DDOF
          ) {
            throw new RangeError(
              `${spec.kind}(${alias}).ddof must be 0 or 1, got ${String(spec.ddof)}`,
            );
          }
          if (
            ddof === PANEL_MASK_SENTINELS.POPULATION_STD_DDOF &&
            spec.minPeriods !== undefined &&
            spec.minPeriods !== spec.windowSize
          ) {
            throw new RangeError(
              `${spec.kind}(${alias}) with ddof=0 requires minPeriods omitted or equal to windowSize (${spec.windowSize}), got ${spec.minPeriods}`,
            );
          }
        }
        if (baseAvailableCols.has(spec.sourceCol)) {
          stage1Aliases.add(alias);
        } else if (stage1Aliases.has(spec.sourceCol)) {
          stage2Aliases.add(alias);
        } else {
          throw new TypeError(
            `Feature "${alias}" (${spec.kind}) references unknown or non-Stage-1 sourceCol "${spec.sourceCol}"`,
          );
        }
        break;
      }
      case PANEL_FEATURE_KINDS.SHIFT:
        assertPositiveInt(spec.periods, `${spec.kind}(${alias}).periods`);
        if (baseAvailableCols.has(spec.sourceCol)) {
          stage1Aliases.add(alias);
        } else if (stage1Aliases.has(spec.sourceCol)) {
          stage2Aliases.add(alias);
        } else {
          throw new TypeError(
            `Feature "${alias}" (${spec.kind}) references unknown or non-Stage-1 sourceCol "${spec.sourceCol}"`,
          );
        }
        break;
      case PANEL_FEATURE_KINDS.CS_RANK:
      case PANEL_FEATURE_KINDS.CS_ZSCORE:
        if (
          !baseAvailableCols.has(spec.sourceCol) &&
          !stage1Aliases.has(spec.sourceCol) &&
          !stage2Aliases.has(spec.sourceCol)
        ) {
          throw new TypeError(
            `Feature "${alias}" (${spec.kind}) references unknown or same-stage sourceCol "${spec.sourceCol}"`,
          );
        }
        break;
      default:
        throw new TypeError(
          `Unsupported feature kind "${String((spec as { kind?: unknown }).kind)}"`,
        );
    }

    seenAliases.add(alias);
  }

  return baseAvailableCols;
}

function buildRollingExpr(
  spec: Extract<
    PanelFeatureSpec,
    {
      kind:
        | 'rolling_mean'
        | 'rolling_std'
        | 'rolling_max'
        | 'rolling_min'
        | 'rolling_sum';
    }
  >,
): pl.Expr {
  const minPeriods = spec.minPeriods ?? spec.windowSize;
  const colExpr = pl.col(spec.sourceCol);
  let rolled: pl.Expr;
  switch (spec.kind) {
    case PANEL_FEATURE_KINDS.ROLLING_MEAN:
      rolled = colExpr.rollingMean({ windowSize: spec.windowSize, minPeriods });
      break;
    case PANEL_FEATURE_KINDS.ROLLING_STD: {
      if (spec.windowSize === 1) {
        return pl
          .when(colExpr.isNotNull())
          .then(pl.lit(PANEL_MASK_SENTINELS.ZERO_FLOAT))
          .otherwise(pl.lit(null).cast(pl.Float64))
          .alias(spec.alias);
      }
      rolled = colExpr.rollingStd({ windowSize: spec.windowSize, minPeriods });
      const ddof = spec.ddof ?? PANEL_MASK_SENTINELS.DEFAULT_STD_DDOF;
      if (ddof === PANEL_MASK_SENTINELS.POPULATION_STD_DDOF) {
        const besselScale = Math.sqrt((spec.windowSize - 1) / spec.windowSize);
        rolled = rolled.mul(besselScale);
      }
      break;
    }
    case PANEL_FEATURE_KINDS.ROLLING_MAX:
      rolled = colExpr.rollingMax({ windowSize: spec.windowSize, minPeriods });
      break;
    case PANEL_FEATURE_KINDS.ROLLING_MIN:
      rolled = colExpr.rollingMin({ windowSize: spec.windowSize, minPeriods });
      break;
    case PANEL_FEATURE_KINDS.ROLLING_SUM:
      rolled = colExpr.rollingSum({ windowSize: spec.windowSize, minPeriods });
      break;
  }
  return rolled.over(PANEL_INTERNAL_COLUMNS.SEC_IDX).alias(spec.alias);
}

function appendFeaturePipeline(
  initialLazy: pl.LazyDataFrame,
  features: readonly PanelFeatureSpec[],
  existingColumns: ReadonlySet<string>,
): pl.LazyDataFrame {
  if (features.length === 0) {
    return initialLazy;
  }

  const baseAvailableCols = validateFeatureSpecs(features, existingColumns);
  const hasExistingRowNum = existingColumns.has(
    PANEL_COLUMNS.LISTED_TRADING_DAYS,
  );

  let ldf = initialLazy;
  const stage1Exprs: pl.Expr[] = [];
  const stage2Exprs: pl.Expr[] = [];
  const wilderAtrExprs: pl.Expr[] = [];
  const stage3PrepExprs: pl.Expr[] = [];
  const stage3FinalExprs: pl.Expr[] = [];

  let needsEwmAtr = false;
  let needsWilderSmaAtr = false;
  let needsShiftedDownVol = false;
  const cycPeriodsAdded = new Set<number>();
  const returnPeriodsAdded = new Set<number>();
  const wilderSmaPeriodsAdded = new Set<number>();
  const rowNumCol = hasExistingRowNum
    ? PANEL_COLUMNS.LISTED_TRADING_DAYS
    : PANEL_INTERNAL_COLUMNS.ROW_NUM;

  for (const spec of features) {
    switch (spec.kind) {
      case PANEL_FEATURE_KINDS.EMA: {
        const alpha = FEATURE_EMA_NUMERATOR / (spec.period + 1);
        const minPeriods =
          spec.minPeriods ?? PANEL_MASK_SENTINELS.DEFAULT_EWM_MIN_PERIODS;
        stage1Exprs.push(
          pl
            .col(spec.sourceCol)
            .ewmMean({ alpha, adjust: false, minPeriods })
            .over(PANEL_INTERNAL_COLUMNS.SEC_IDX)
            .alias(spec.alias),
        );
        break;
      }
      case PANEL_FEATURE_KINDS.LISTED_DAYS:
        stage1Exprs.push(
          (hasExistingRowNum
            ? pl.col(PANEL_COLUMNS.LISTED_TRADING_DAYS)
            : pl
                .col(PANEL_COLUMNS.CLOSE)
                .cumCount()
                .over(PANEL_INTERNAL_COLUMNS.SEC_IDX)
                .cast(pl.Int32)
          ).alias(spec.alias),
        );
        break;
      case PANEL_FEATURE_KINDS.CLV:
        stage1Exprs.push(
          pl
            .when(pl.col(PANEL_COLUMNS.HIGH).gt(pl.col(PANEL_COLUMNS.LOW)))
            .then(
              pl
                .col(PANEL_COLUMNS.CLOSE)
                .sub(pl.col(PANEL_COLUMNS.LOW))
                .div(pl.col(PANEL_COLUMNS.HIGH).sub(pl.col(PANEL_COLUMNS.LOW))),
            )
            .otherwise(pl.lit(PANEL_MASK_SENTINELS.NEUTRAL_CLV))
            .alias(spec.alias),
        );
        break;
      case PANEL_FEATURE_KINDS.SHIFT: {
        const shiftExpr = pl
          .col(spec.sourceCol)
          .shift(spec.periods)
          .over(PANEL_INTERNAL_COLUMNS.SEC_IDX)
          .alias(spec.alias);
        if (baseAvailableCols.has(spec.sourceCol)) {
          stage1Exprs.push(shiftExpr);
        } else {
          stage2Exprs.push(shiftExpr);
        }
        break;
      }
      case PANEL_FEATURE_KINDS.ROLLING_MEAN:
      case PANEL_FEATURE_KINDS.ROLLING_STD:
      case PANEL_FEATURE_KINDS.ROLLING_MAX:
      case PANEL_FEATURE_KINDS.ROLLING_MIN:
      case PANEL_FEATURE_KINDS.ROLLING_SUM:
        if (baseAvailableCols.has(spec.sourceCol)) {
          stage1Exprs.push(buildRollingExpr(spec));
        } else {
          stage2Exprs.push(buildRollingExpr(spec));
        }
        break;
      case PANEL_FEATURE_KINDS.DOWN_BAR_MAX_VOLUME: {
        if (!needsShiftedDownVol) {
          needsShiftedDownVol = true;
          stage1Exprs.push(
            pl
              .when(pl.col(PANEL_COLUMNS.CLOSE).lt(pl.col(PANEL_COLUMNS.OPEN)))
              .then(pl.col(PANEL_COLUMNS.VOLUME))
              .otherwise(pl.lit(PANEL_MASK_SENTINELS.ZERO_FLOAT))
              .shift(1)
              .over(PANEL_INTERNAL_COLUMNS.SEC_IDX)
              .alias(PANEL_INTERNAL_COLUMNS.SHIFTED_DOWN_VOL),
          );
        }
        const minPeriods = spec.minPeriods ?? spec.windowSize;
        stage2Exprs.push(
          pl
            .col(PANEL_INTERNAL_COLUMNS.SHIFTED_DOWN_VOL)
            .rollingMax({ windowSize: spec.windowSize, minPeriods })
            .over(PANEL_INTERNAL_COLUMNS.SEC_IDX)
            .alias(spec.alias),
        );
        break;
      }
      case PANEL_FEATURE_KINDS.RETURN_N: {
        const shiftedCol = `${PANEL_INTERNAL_COLUMNS.SHIFTED_CLOSE}_${spec.period}`;
        if (!returnPeriodsAdded.has(spec.period)) {
          returnPeriodsAdded.add(spec.period);
          stage1Exprs.push(
            pl
              .col(PANEL_COLUMNS.CLOSE)
              .shift(spec.period)
              .over(PANEL_INTERNAL_COLUMNS.SEC_IDX)
              .alias(shiftedCol),
          );
        }
        stage2Exprs.push(
          pl
            .when(pl.col(shiftedCol).gt(PANEL_MASK_SENTINELS.ZERO_FLOAT))
            .then(
              pl
                .col(PANEL_COLUMNS.CLOSE)
                .sub(pl.col(shiftedCol))
                .div(pl.col(shiftedCol)),
            )
            .otherwise(pl.lit(null).cast(pl.Float64))
            .alias(spec.alias),
        );
        break;
      }
      case PANEL_FEATURE_KINDS.ATR: {
        const initMode = spec.initMode ?? PANEL_ATR_INIT_MODES.EWM;
        if (initMode === PANEL_ATR_INIT_MODES.WILDER_SMA) {
          needsWilderSmaAtr = true;
          const trSmaCol = `${PANEL_INTERNAL_COLUMNS.TR_SMA}_${spec.period}`;
          if (!wilderSmaPeriodsAdded.has(spec.period)) {
            wilderSmaPeriodsAdded.add(spec.period);
            stage2Exprs.push(
              pl
                .col(PANEL_INTERNAL_COLUMNS.TRUE_RANGE_TALIB)
                .rollingMean({
                  windowSize: spec.period,
                  minPeriods: spec.period,
                })
                .over(PANEL_INTERNAL_COLUMNS.SEC_IDX)
                .alias(trSmaCol),
            );
          }
          const seedRowNum = spec.period + 1;
          wilderAtrExprs.push(
            pl
              .when(pl.col(rowNumCol).lt(seedRowNum))
              .then(pl.lit(null).cast(pl.Float64))
              .when(pl.col(rowNumCol).eq(seedRowNum))
              .then(pl.col(trSmaCol))
              .otherwise(pl.col(PANEL_INTERNAL_COLUMNS.TRUE_RANGE_TALIB))
              .ewmMean({
                alpha: 1 / spec.period,
                adjust: false,
                minPeriods: PANEL_MASK_SENTINELS.DEFAULT_EWM_MIN_PERIODS,
              })
              .over(PANEL_INTERNAL_COLUMNS.SEC_IDX)
              .alias(spec.alias),
          );
        } else {
          needsEwmAtr = true;
          const minPeriods =
            spec.minPeriods ?? PANEL_MASK_SENTINELS.DEFAULT_EWM_MIN_PERIODS;
          stage2Exprs.push(
            pl
              .col(PANEL_INTERNAL_COLUMNS.TRUE_RANGE)
              .ewmMean({ alpha: 1 / spec.period, adjust: false, minPeriods })
              .over(PANEL_INTERNAL_COLUMNS.SEC_IDX)
              .alias(spec.alias),
          );
        }
        break;
      }
      case PANEL_FEATURE_KINDS.CYC: {
        const emaAmtCol = `${PANEL_INTERNAL_COLUMNS.EMA_AMOUNT}_${spec.period}`;
        const emaVolCol = `${PANEL_INTERNAL_COLUMNS.EMA_VOLUME}_${spec.period}`;
        if (!cycPeriodsAdded.has(spec.period)) {
          cycPeriodsAdded.add(spec.period);
          const alpha = FEATURE_EMA_NUMERATOR / (spec.period + 1);
          stage1Exprs.push(
            pl
              .col(PANEL_COLUMNS.AMOUNT)
              .ewmMean({ alpha, adjust: false })
              .over(PANEL_INTERNAL_COLUMNS.SEC_IDX)
              .alias(emaAmtCol),
            pl
              .col(PANEL_COLUMNS.VOLUME)
              .ewmMean({ alpha, adjust: false })
              .over(PANEL_INTERNAL_COLUMNS.SEC_IDX)
              .alias(emaVolCol),
          );
        }
        stage2Exprs.push(
          pl
            .when(
              pl
                .col(emaVolCol)
                .gt(PANEL_MASK_SENTINELS.ZERO_FLOAT)
                .and(pl.col(emaAmtCol).gt(PANEL_MASK_SENTINELS.ZERO_FLOAT)),
            )
            .then(pl.col(emaAmtCol).div(pl.col(emaVolCol)))
            .otherwise(pl.col(PANEL_COLUMNS.CLOSE))
            .alias(spec.alias),
        );
        break;
      }
      case PANEL_FEATURE_KINDS.CS_RANK:
        stage3FinalExprs.push(
          pl
            .col(spec.sourceCol)
            .rank({
              method: PANEL_MASK_SENTINELS.ORDINAL_RANK_METHOD,
              descending: spec.descending === true,
            })
            .over(PANEL_COLUMNS.TIMESTAMP_MS)
            .alias(spec.alias),
        );
        break;
      case PANEL_FEATURE_KINDS.CS_ZSCORE: {
        const meanCol = `${PANEL_INTERNAL_COLUMNS.CS_MEAN}_${spec.alias}`;
        const stdCol = `${PANEL_INTERNAL_COLUMNS.CS_STD}_${spec.alias}`;
        stage3PrepExprs.push(
          pl
            .col(spec.sourceCol)
            .mean()
            .over(PANEL_COLUMNS.TIMESTAMP_MS)
            .alias(meanCol),
          pl
            .col(spec.sourceCol)
            .std()
            .over(PANEL_COLUMNS.TIMESTAMP_MS)
            .alias(stdCol),
        );
        stage3FinalExprs.push(
          pl
            .when(pl.col(stdCol).gt(PANEL_MASK_SENTINELS.ZERO_FLOAT))
            .then(
              pl.col(spec.sourceCol).sub(pl.col(meanCol)).div(pl.col(stdCol)),
            )
            .otherwise(pl.lit(null).cast(pl.Float64))
            .alias(spec.alias),
        );
        break;
      }
    }
  }

  const needsAtrBase = needsEwmAtr || needsWilderSmaAtr;
  if (needsAtrBase) {
    stage1Exprs.push(
      pl
        .col(PANEL_COLUMNS.CLOSE)
        .shift(1)
        .over(PANEL_INTERNAL_COLUMNS.SEC_IDX)
        .alias(PANEL_INTERNAL_COLUMNS.PREV_CLOSE),
    );
  }
  if (needsWilderSmaAtr && !hasExistingRowNum) {
    stage1Exprs.push(
      pl
        .col(PANEL_COLUMNS.CLOSE)
        .cumCount()
        .over(PANEL_INTERNAL_COLUMNS.SEC_IDX)
        .cast(pl.Int32)
        .alias(PANEL_INTERNAL_COLUMNS.ROW_NUM),
    );
  }

  if (stage1Exprs.length > 0) {
    ldf = ldf.withColumns(...stage1Exprs);
  }

  if (needsAtrBase) {
    const highMinusLow = pl
      .col(PANEL_COLUMNS.HIGH)
      .sub(pl.col(PANEL_COLUMNS.LOW));
    const trueRangeTail = pl.maxHorizontal([
      highMinusLow,
      pl
        .col(PANEL_COLUMNS.HIGH)
        .sub(pl.col(PANEL_INTERNAL_COLUMNS.PREV_CLOSE))
        .abs(),
      pl
        .col(PANEL_COLUMNS.LOW)
        .sub(pl.col(PANEL_INTERNAL_COLUMNS.PREV_CLOSE))
        .abs(),
    ]);
    const trExprs: pl.Expr[] = [];
    if (needsEwmAtr) {
      trExprs.push(
        pl
          .when(pl.col(PANEL_INTERNAL_COLUMNS.PREV_CLOSE).isNull())
          .then(highMinusLow)
          .otherwise(trueRangeTail)
          .alias(PANEL_INTERNAL_COLUMNS.TRUE_RANGE),
      );
    }
    if (needsWilderSmaAtr) {
      trExprs.push(
        pl
          .when(pl.col(PANEL_INTERNAL_COLUMNS.PREV_CLOSE).isNull())
          .then(pl.lit(null).cast(pl.Float64))
          .otherwise(trueRangeTail)
          .alias(PANEL_INTERNAL_COLUMNS.TRUE_RANGE_TALIB),
      );
    }
    ldf = ldf.withColumns(...trExprs);
  }

  if (stage2Exprs.length > 0) {
    ldf = ldf.withColumns(...stage2Exprs);
  }

  if (wilderAtrExprs.length > 0) {
    ldf = ldf.withColumns(...wilderAtrExprs);
  }

  if (stage3PrepExprs.length > 0) {
    ldf = ldf.withColumns(...stage3PrepExprs);
  }

  if (stage3FinalExprs.length > 0) {
    ldf = ldf.withColumns(...stage3FinalExprs);
  }

  return ldf;
}

function resolveTrackPlan(
  securityCodes: readonly string[],
  options?: TradableMaskOptions,
  securityMetaByCode?: ReadonlyMap<string, PanelSecurityMetadata>,
): ResolvedTrackPlan {
  const mergedTracks = new Map<string, string>();
  if (securityMetaByCode) {
    for (const [code, meta] of securityMetaByCode.entries()) {
      if (meta.trackGroup && meta.trackGroup.trim().length > 0) {
        mergedTracks.set(code, meta.trackGroup.trim());
      }
    }
  }
  if (options?.trackGroupBySecurity) {
    for (const [code, trackGroup] of options.trackGroupBySecurity.entries()) {
      const trimmed = trackGroup.trim();
      if (trimmed.length > 0) {
        mergedTracks.set(code, trimmed);
      }
    }
  }

  const distinctExternalTracks = new Set<string>(mergedTracks.values());
  if (distinctExternalTracks.size >= PANEL_BIT_PACKING.MAX_TRACK_GROUP_COUNT) {
    throw new RangeError(
      `Track group count (${distinctExternalTracks.size}) exceeds 16-bit limit (${PANEL_BIT_PACKING.MAX_TRACK_GROUP_COUNT})`,
    );
  }

  const trackNameToIdx = new Map<string, number>();
  let nextTrackIdx = 0;
  let hasExplicitTracks = false;
  const trackIdxBySecIdx = new Int32Array(securityCodes.length);

  for (let i = 0; i < securityCodes.length; i += 1) {
    const code = securityCodes[i];
    const group = mergedTracks.get(code);
    if (group !== undefined) {
      hasExplicitTracks = true;
      let existingIdx = trackNameToIdx.get(group);
      if (existingIdx === undefined) {
        existingIdx = nextTrackIdx;
        nextTrackIdx += 1;
        trackNameToIdx.set(group, existingIdx);
      }
      trackIdxBySecIdx[i] = existingIdx;
    } else {
      trackIdxBySecIdx[i] = nextTrackIdx;
      nextTrackIdx += 1;
    }

    if (nextTrackIdx >= PANEL_BIT_PACKING.MAX_TRACK_GROUP_COUNT) {
      throw new RangeError(
        `Track group count (${nextTrackIdx}) exceeds 16-bit limit (${PANEL_BIT_PACKING.MAX_TRACK_GROUP_COUNT})`,
      );
    }
  }

  return { hasExplicitTracks, trackIdxBySecIdx };
}

function resolveAllowedAssetClassSet(
  options?: TradableMaskOptions,
): ReadonlySet<string> | null {
  if (options?.allowedAssetClasses === undefined) {
    return null;
  }
  if (options.allowedAssetClasses.length === 0) {
    throw new RangeError('tradableMask.allowedAssetClasses must not be empty');
  }
  return new Set<string>(options.allowedAssetClasses);
}

function buildMaskAuxArrays(
  securityCodes: readonly string[],
  secIdx: Int32Array,
  timestampMs: BigInt64Array,
  trackPlan: ResolvedTrackPlan,
  options?: TradableMaskOptions,
  securityMetaByCode?: ReadonlyMap<string, PanelSecurityMetadata>,
): {
  readonly listDateMs: BigInt64Array | null;
  readonly tsTrackKey: BigInt64Array | null;
  readonly assetClassAllowed: Uint8Array | null;
} {
  const allowedAssetClassSet = resolveAllowedAssetClassSet(options);
  const rowCount = secIdx.length;
  const listDateMsBySec = new BigInt64Array(securityCodes.length);
  let hasAnyListDate = false;
  const allowedBySec = allowedAssetClassSet
    ? new Uint8Array(securityCodes.length)
    : null;
  for (let i = 0; i < securityCodes.length; i += 1) {
    const meta = securityMetaByCode?.get(securityCodes[i]);
    if (meta?.listDate !== undefined) {
      hasAnyListDate = true;
      listDateMsBySec[i] = parseShanghaiMidnightMs(meta.listDate);
    } else {
      listDateMsBySec[i] = PANEL_MASK_SENTINELS.NO_LIST_DATE_MS;
    }
    if (allowedBySec && allowedAssetClassSet) {
      allowedBySec[i] =
        meta?.assetClass !== undefined &&
        allowedAssetClassSet.has(meta.assetClass)
          ? 1
          : 0;
    }
  }

  const listDateMs = hasAnyListDate ? new BigInt64Array(rowCount) : null;
  const assetClassAllowed = allowedBySec ? new Uint8Array(rowCount) : null;
  if (listDateMs || assetClassAllowed) {
    for (let i = 0; i < rowCount; i += 1) {
      const s = secIdx[i];
      if (listDateMs) {
        listDateMs[i] = listDateMsBySec[s];
      }
      if (assetClassAllowed && allowedBySec) {
        assetClassAllowed[i] = allowedBySec[s];
      }
    }
  }

  let tsTrackKey: BigInt64Array | null = null;
  if (trackPlan.hasExplicitTracks) {
    tsTrackKey = new BigInt64Array(rowCount);
    const { MS_PER_MINUTE, TRACK_KEY_MULTIPLIER } = PANEL_BIT_PACKING;
    const { trackIdxBySecIdx } = trackPlan;
    const trackBigInts = Array.from(trackIdxBySecIdx, (v) => BigInt(v));
    for (let i = 0; i < rowCount; i += 1) {
      tsTrackKey[i] =
        (timestampMs[i] / MS_PER_MINUTE) * TRACK_KEY_MULTIPLIER +
        trackBigInts[secIdx[i]];
    }
  }

  return { listDateMs, tsTrackKey, assetClassAllowed };
}

function appendTradableMaskPipeline(
  ldf: pl.LazyDataFrame,
  hasExplicitTracks: boolean,
  hasListDateCol: boolean,
  options?: TradableMaskOptions,
): pl.LazyDataFrame {
  const minListedTradingDays =
    options?.minListedTradingDays ??
    PANEL_TRADABLE_DEFAULTS.MIN_LISTED_TRADING_DAYS;
  const avgAmountWindow =
    options?.avgAmountWindow ?? PANEL_TRADABLE_DEFAULTS.AVG_AMOUNT_WINDOW;
  const minAvgAmount =
    options?.minAvgAmount ?? PANEL_TRADABLE_DEFAULTS.MIN_AVG_AMOUNT_CNY;
  const requirePositiveTurnover =
    options?.requirePositiveTurnover ??
    PANEL_TRADABLE_DEFAULTS.REQUIRE_POSITIVE_TURNOVER;
  const maxSecuritiesPerTrack =
    options?.maxSecuritiesPerTrack ??
    PANEL_TRADABLE_DEFAULTS.MAX_SECURITIES_PER_TRACK;

  assertNonNegativeInt(
    minListedTradingDays,
    'tradableMask.minListedTradingDays',
  );
  assertPositiveInt(avgAmountWindow, 'tradableMask.avgAmountWindow');
  assertNonNegativeNumber(minAvgAmount, 'tradableMask.minAvgAmount');
  assertPositiveInt(
    maxSecuritiesPerTrack,
    'tradableMask.maxSecuritiesPerTrack',
  );

  const withStats = ldf.withColumns(
    pl
      .col(PANEL_COLUMNS.CLOSE)
      .cumCount()
      .over(PANEL_INTERNAL_COLUMNS.SEC_IDX)
      .cast(pl.Int32)
      .alias(PANEL_COLUMNS.LISTED_TRADING_DAYS),
    pl
      .col(PANEL_COLUMNS.AMOUNT)
      .rollingMean({ windowSize: avgAmountWindow, minPeriods: avgAmountWindow })
      .over(PANEL_INTERNAL_COLUMNS.SEC_IDX)
      .alias(PANEL_COLUMNS.AVG_AMOUNT_20),
  );

  let baseTradableExpr = pl
    .col(PANEL_COLUMNS.IS_SUSPENDED)
    .not()
    .and(pl.col(PANEL_COLUMNS.LISTED_TRADING_DAYS).gtEq(minListedTradingDays))
    .and(pl.col(PANEL_COLUMNS.AVG_AMOUNT_20).gtEq(minAvgAmount));

  if (hasListDateCol) {
    const isListedExpr = pl
      .when(pl.col(PANEL_INTERNAL_COLUMNS.LIST_DATE_MS).lt(0))
      .then(pl.lit(true))
      .otherwise(
        pl
          .col(PANEL_COLUMNS.TIMESTAMP_MS)
          .gtEq(pl.col(PANEL_INTERNAL_COLUMNS.LIST_DATE_MS)),
      );
    baseTradableExpr = isListedExpr.and(baseTradableExpr);
  }

  if (requirePositiveTurnover) {
    baseTradableExpr = baseTradableExpr
      .and(pl.col(PANEL_COLUMNS.VOLUME).gt(PANEL_MASK_SENTINELS.ZERO_FLOAT))
      .and(pl.col(PANEL_COLUMNS.AMOUNT).gt(PANEL_MASK_SENTINELS.ZERO_FLOAT));
  }

  if (options?.allowedAssetClasses !== undefined) {
    baseTradableExpr = baseTradableExpr.and(
      pl.col(PANEL_INTERNAL_COLUMNS.ASSET_CLASS_ALLOWED),
    );
  }

  if (!hasExplicitTracks) {
    return withStats.withColumns(
      baseTradableExpr.fillNull(false).alias(PANEL_COLUMNS.TRADABLE_MASK),
    );
  }

  const withBase = withStats.withColumns(
    baseTradableExpr
      .fillNull(false)
      .alias(PANEL_INTERNAL_COLUMNS.BASE_TRADABLE),
  );

  return withBase
    .withColumns(
      pl
        .when(pl.col(PANEL_INTERNAL_COLUMNS.BASE_TRADABLE))
        .then(pl.col(PANEL_COLUMNS.AVG_AMOUNT_20))
        .otherwise(pl.lit(null).cast(pl.Float64))
        .rank({
          method: PANEL_MASK_SENTINELS.ORDINAL_RANK_METHOD,
          descending: true,
        })
        .over(PANEL_INTERNAL_COLUMNS.TS_TRACK_KEY)
        .alias(PANEL_INTERNAL_COLUMNS.TRACK_RANK),
    )
    .withColumns(
      pl
        .col(PANEL_INTERNAL_COLUMNS.BASE_TRADABLE)
        .and(
          pl.col(PANEL_INTERNAL_COLUMNS.TRACK_RANK).ltEq(maxSecuritiesPerTrack),
        )
        .fillNull(false)
        .alias(PANEL_COLUMNS.TRADABLE_MASK),
    );
}

function collectDroppingInternalColumns(ldf: pl.LazyDataFrame): pl.DataFrame {
  const internalCols = ldf.columns.filter((col) =>
    col.startsWith(PANEL_MASK_SENTINELS.INTERNAL_COL_PREFIX),
  );
  const cleaned = internalCols.length > 0 ? ldf.drop(internalCols) : ldf;
  return cleaned.collectSync();
}

function deriveSecIdxFromDataFrame(df: pl.DataFrame): {
  readonly dfWithSecIdx: pl.DataFrame;
  readonly securityCodes: readonly string[];
  readonly secIdx: Int32Array;
  readonly timestampMs: BigInt64Array;
} {
  const codes = df.getColumn(PANEL_COLUMNS.SECURITY_CODE).toArray() as string[];
  const timestamps = df
    .getColumn(PANEL_COLUMNS.TIMESTAMP_MS)
    .toArray() as number[];

  const secIdx = new Int32Array(codes.length);
  const timestampMs = new BigInt64Array(codes.length);
  const codeToIdx = new Map<string, number>();
  const securityCodes: string[] = [];

  for (let i = 0; i < codes.length; i += 1) {
    const code = codes[i];
    let idx = codeToIdx.get(code);
    if (idx === undefined) {
      idx = securityCodes.length;
      codeToIdx.set(code, idx);
      securityCodes.push(code);
    }
    secIdx[i] = idx;
    timestampMs[i] = BigInt(timestamps[i]);
  }

  const dfWithSecIdx = df.columns.includes(PANEL_INTERNAL_COLUMNS.SEC_IDX)
    ? df
    : df.withColumn(pl.Series(PANEL_INTERNAL_COLUMNS.SEC_IDX, secIdx));

  return { dfWithSecIdx, securityCodes, secIdx, timestampMs };
}

/**
 * Evaluates vectorized time-series & cross-sectional features on a panel DataFrame
 * and strips all internal `_`-prefixed columns prior to returning.
 */
export function computePanelFeatures(
  df: pl.DataFrame,
  features: readonly PanelFeatureSpec[],
): pl.DataFrame {
  const { dfWithSecIdx } = df.columns.includes(PANEL_INTERNAL_COLUMNS.SEC_IDX)
    ? { dfWithSecIdx: df }
    : deriveSecIdxFromDataFrame(df);

  const ldf = appendFeaturePipeline(
    dfWithSecIdx.lazy(),
    features,
    new Set(dfWithSecIdx.columns),
  );
  return collectDroppingInternalColumns(ldf);
}

function attachMaskAuxColumns(
  df: pl.DataFrame,
  aux: {
    readonly listDateMs: BigInt64Array | null;
    readonly tsTrackKey: BigInt64Array | null;
    readonly assetClassAllowed: Uint8Array | null;
  },
  rowCount: number,
): pl.DataFrame {
  const auxSeries: pl.Series[] = [];
  if (aux.listDateMs !== null) {
    auxSeries.push(
      pl.Series(
        PANEL_INTERNAL_COLUMNS.LIST_DATE_MS,
        rowCount === 0 ? [] : aux.listDateMs,
        pl.Int64,
      ),
    );
  }
  if (aux.tsTrackKey !== null) {
    auxSeries.push(
      pl.Series(
        PANEL_INTERNAL_COLUMNS.TS_TRACK_KEY,
        rowCount === 0 ? [] : aux.tsTrackKey,
        pl.Int64,
      ),
    );
  }
  if (aux.assetClassAllowed !== null) {
    auxSeries.push(
      rowCount === 0
        ? pl.Series(PANEL_INTERNAL_COLUMNS.ASSET_CLASS_ALLOWED, [], pl.Bool)
        : typedSeries(
            PANEL_INTERNAL_COLUMNS.ASSET_CLASS_ALLOWED,
            aux.assetClassAllowed,
          ).cast(pl.Bool),
    );
  }
  return auxSeries.length > 0 ? df.withColumns(...auxSeries) : df;
}

/**
 * Computes the dynamic boolean `tradableMask` (listing age, suspension, turnover,
 * liquidity, and optional track-group ranking) and strips all internal `_`-prefixed columns.
 */
export function computeTradableMask(
  df: pl.DataFrame,
  options?: TradableMaskOptions,
  securityMetaByCode?: ReadonlyMap<string, PanelSecurityMetadata>,
): pl.DataFrame {
  const { dfWithSecIdx, securityCodes, secIdx, timestampMs } =
    deriveSecIdxFromDataFrame(df);
  const trackPlan = resolveTrackPlan(
    securityCodes,
    options,
    securityMetaByCode,
  );
  const aux = buildMaskAuxArrays(
    securityCodes,
    secIdx,
    timestampMs,
    trackPlan,
    options,
    securityMetaByCode,
  );

  const dfPrepared = attachMaskAuxColumns(
    dfWithSecIdx,
    aux,
    timestampMs.length,
  );
  const ldf = appendTradableMaskPipeline(
    dfPrepared.lazy(),
    trackPlan.hasExplicitTracks,
    aux.listDateMs !== null,
    options,
  );
  return collectDroppingInternalColumns(ldf);
}

function resolveRequestedExtraColumns(
  columns: readonly string[],
  columnSet: ReadonlySet<string>,
  extraColumns?: readonly string[],
): string[] {
  if (extraColumns === undefined) {
    return columns.filter((colName) => !CORE_COLUMNS_VIEW_SET.has(colName));
  }
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const colName of extraColumns) {
    if (!columnSet.has(colName)) {
      throw new TypeError(
        `Unknown column "${colName}" requested in PanelFrame.toTypedColumns`,
      );
    }
    if (!CORE_COLUMNS_VIEW_SET.has(colName) && !seen.has(colName)) {
      seen.add(colName);
      resolved.push(colName);
    }
  }
  return resolved;
}

function buildEmptyTypedColumnsView(
  requestedExtras: readonly string[],
  includeAdjFactor: boolean,
): PanelTypedColumnsView {
  const extra: Record<string, Float64Array> = {};
  for (const colName of requestedExtras) {
    extra[colName] = new Float64Array(0);
  }
  return {
    rowCount: 0,
    timestampMs: new Float64Array(0),
    securityCodes: [],
    secIdx: new Int32Array(0),
    securityRunStarts: new Int32Array(0),
    securityRunLengths: new Int32Array(0),
    securityRunSecIdx: new Int32Array(0),
    open: new Float64Array(0),
    high: new Float64Array(0),
    low: new Float64Array(0),
    close: new Float64Array(0),
    volume: new Float64Array(0),
    amount: new Float64Array(0),
    ...(includeAdjFactor ? { adjFactor: new Float64Array(0) } : {}),
    isSuspended: new Uint8Array(0),
    tradableMask: new Uint8Array(0),
    extra,
  };
}

function buildRleRunsFromSecIdx(
  rawSecIdx: Int32Array,
  rowCount: number,
): {
  readonly securityRunStarts: Int32Array;
  readonly securityRunLengths: Int32Array;
  readonly securityRunSecIdx: Int32Array;
} {
  let runCount = 1;
  for (let i = 1; i < rowCount; i += 1) {
    if (rawSecIdx[i] !== rawSecIdx[i - 1]) {
      runCount += 1;
    }
  }
  const securityRunStarts = new Int32Array(runCount);
  const securityRunLengths = new Int32Array(runCount);
  const securityRunSecIdx = new Int32Array(runCount);

  let runIdx = 0;
  let runStart = 0;
  let prevSec = rawSecIdx[0];
  for (let i = 1; i < rowCount; i += 1) {
    const curSec = rawSecIdx[i];
    if (curSec !== prevSec) {
      securityRunStarts[runIdx] = runStart;
      securityRunLengths[runIdx] = i - runStart;
      securityRunSecIdx[runIdx] = prevSec;
      runIdx += 1;
      runStart = i;
      prevSec = curSec;
    }
  }
  securityRunStarts[runIdx] = runStart;
  securityRunLengths[runIdx] = rowCount - runStart;
  securityRunSecIdx[runIdx] = prevSec;

  return { securityRunStarts, securityRunLengths, securityRunSecIdx };
}

function extractTypedColumnsFromRawSource(
  dataFrame: pl.DataFrame,
  rawSource: PanelRawColumnarData,
  rowCount: number,
  requestedExtras: readonly string[],
  includeAdjFactor: boolean,
): PanelTypedColumnsView {
  const timestampMs = new Float64Array(rowCount);
  const rawTs = rawSource.timestampMs;
  for (let i = 0; i < rowCount; i += 1) {
    timestampMs[i] = Number(rawTs[i]);
  }

  const { securityRunStarts, securityRunLengths, securityRunSecIdx } =
    buildRleRunsFromSecIdx(rawSource.secIdx, rowCount);

  const selectExprs: pl.Expr[] = [
    pl.col(PANEL_COLUMNS.TRADABLE_MASK).fillNull(false).cast(pl.UInt8),
    ...requestedExtras.map((colName) =>
      pl
        .col(colName)
        .cast(pl.Float64)
        .fillNull(pl.lit(Number.NaN))
        .alias(colName),
    ),
  ];
  const extracted = dataFrame
    .lazy()
    .select(...selectExprs)
    .collectSync();
  const tradableMask = extracted
    .getColumn(PANEL_COLUMNS.TRADABLE_MASK)
    .toTypedArray() as Uint8Array;
  const extra: Record<string, Float64Array> = {};
  for (const colName of requestedExtras) {
    extra[colName] = extracted
      .getColumn(colName)
      .toTypedArray() as Float64Array;
  }

  return {
    rowCount,
    timestampMs,
    securityCodes: [...rawSource.securityCodes],
    secIdx: rawSource.secIdx,
    securityRunStarts,
    securityRunLengths,
    securityRunSecIdx,
    open: rawSource.open,
    high: rawSource.high,
    low: rawSource.low,
    close: rawSource.close,
    volume: rawSource.volume,
    amount: rawSource.amount,
    ...(includeAdjFactor ? { adjFactor: rawSource.adjFactor } : {}),
    isSuspended: rawSource.isSuspended,
    tradableMask,
    extra,
  };
}

function extractTypedColumnsFromDataFrame(
  dataFrame: pl.DataFrame,
  rowCount: number,
  requestedExtras: readonly string[],
  includeAdjFactor: boolean,
): PanelTypedColumnsView {
  const runFrame = dataFrame
    .lazy()
    .select(
      pl.col(PANEL_COLUMNS.SECURITY_CODE),
      pl
        .col(PANEL_COLUMNS.SECURITY_CODE)
        .neq(pl.col(PANEL_COLUMNS.SECURITY_CODE).shift(1))
        .fillNull(true)
        .alias(PANEL_INTERNAL_COLUMNS.RUN_START),
    )
    .withRowIndex(PANEL_INTERNAL_COLUMNS.ROW_IDX)
    .filter(pl.col(PANEL_INTERNAL_COLUMNS.RUN_START))
    .select(
      pl.col(PANEL_INTERNAL_COLUMNS.ROW_IDX).cast(pl.Int32),
      pl.col(PANEL_COLUMNS.SECURITY_CODE),
    )
    .collectSync();

  const securityRunStarts = runFrame
    .getColumn(PANEL_INTERNAL_COLUMNS.ROW_IDX)
    .toTypedArray() as Int32Array;
  const runCodes = runFrame
    .getColumn(PANEL_COLUMNS.SECURITY_CODE)
    .toArray() as string[];
  const runCount = securityRunStarts.length;
  const securityRunLengths = new Int32Array(runCount);
  const securityRunSecIdx = new Int32Array(runCount);
  const secIdx = new Int32Array(rowCount);
  const securityCodes: string[] = [];
  const codeToSecIdx = new Map<string, number>();

  for (let r = 0; r < runCount; r += 1) {
    const start = securityRunStarts[r];
    const nextStart = r + 1 < runCount ? securityRunStarts[r + 1] : rowCount;
    securityRunLengths[r] = nextStart - start;

    const code = runCodes[r];
    let sIdx = codeToSecIdx.get(code);
    if (sIdx === undefined) {
      sIdx = securityCodes.length;
      codeToSecIdx.set(code, sIdx);
      securityCodes.push(code);
    }
    securityRunSecIdx[r] = sIdx;
    secIdx.fill(sIdx, start, nextStart);
  }

  const selectExprs: pl.Expr[] = [
    pl.col(PANEL_COLUMNS.TIMESTAMP_MS).cast(pl.Float64),
    pl.col(PANEL_COLUMNS.OPEN).cast(pl.Float64),
    pl.col(PANEL_COLUMNS.HIGH).cast(pl.Float64),
    pl.col(PANEL_COLUMNS.LOW).cast(pl.Float64),
    pl.col(PANEL_COLUMNS.CLOSE).cast(pl.Float64),
    pl.col(PANEL_COLUMNS.VOLUME).cast(pl.Float64),
    pl.col(PANEL_COLUMNS.AMOUNT).cast(pl.Float64),
    pl.col(PANEL_COLUMNS.IS_SUSPENDED).fillNull(false).cast(pl.UInt8),
    pl.col(PANEL_COLUMNS.TRADABLE_MASK).fillNull(false).cast(pl.UInt8),
  ];
  if (includeAdjFactor) {
    selectExprs.push(pl.col(PANEL_COLUMNS.ADJ_FACTOR).cast(pl.Float64));
  }
  for (const colName of requestedExtras) {
    selectExprs.push(
      pl
        .col(colName)
        .cast(pl.Float64)
        .fillNull(pl.lit(Number.NaN))
        .alias(colName),
    );
  }

  const extracted = dataFrame
    .lazy()
    .select(...selectExprs)
    .collectSync();
  const extra: Record<string, Float64Array> = {};
  for (const colName of requestedExtras) {
    extra[colName] = extracted
      .getColumn(colName)
      .toTypedArray() as Float64Array;
  }

  return {
    rowCount,
    timestampMs: extracted
      .getColumn(PANEL_COLUMNS.TIMESTAMP_MS)
      .toTypedArray() as Float64Array,
    securityCodes,
    secIdx,
    securityRunStarts,
    securityRunLengths,
    securityRunSecIdx,
    open: extracted
      .getColumn(PANEL_COLUMNS.OPEN)
      .toTypedArray() as Float64Array,
    high: extracted
      .getColumn(PANEL_COLUMNS.HIGH)
      .toTypedArray() as Float64Array,
    low: extracted.getColumn(PANEL_COLUMNS.LOW).toTypedArray() as Float64Array,
    close: extracted
      .getColumn(PANEL_COLUMNS.CLOSE)
      .toTypedArray() as Float64Array,
    volume: extracted
      .getColumn(PANEL_COLUMNS.VOLUME)
      .toTypedArray() as Float64Array,
    amount: extracted
      .getColumn(PANEL_COLUMNS.AMOUNT)
      .toTypedArray() as Float64Array,
    ...(includeAdjFactor
      ? {
          adjFactor: extracted
            .getColumn(PANEL_COLUMNS.ADJ_FACTOR)
            .toTypedArray() as Float64Array,
        }
      : {}),
    isSuspended: extracted
      .getColumn(PANEL_COLUMNS.IS_SUSPENDED)
      .toTypedArray() as Uint8Array,
    tradableMask: extracted
      .getColumn(PANEL_COLUMNS.TRADABLE_MASK)
      .toTypedArray() as Uint8Array,
    extra,
  };
}

export function createPanelFrame(options: {
  readonly dataFrame: pl.DataFrame;
  readonly securityCodes: readonly string[];
  readonly cacheHit: boolean;
  readonly cacheKey: string | null;
  readonly dataWatermark: string;
  readonly rawSource?: PanelRawColumnarData;
}): PanelFrame {
  const {
    dataFrame,
    securityCodes,
    cacheHit,
    cacheKey,
    dataWatermark,
    rawSource,
  } = options;
  const columns = [...dataFrame.columns];
  const columnSet = new Set(columns);
  const rowCount = dataFrame.height;
  let cachedColumnsView: PanelColumnsView | null = null;

  return {
    dataFrame,
    rowCount,
    securityCodes: [...securityCodes],
    columns,
    cacheHit,
    cacheKey,
    dataWatermark,
    toColumns(): PanelColumnsView {
      if (cachedColumnsView) {
        return cachedColumnsView;
      }
      const extra: Record<
        string,
        readonly (number | boolean | string | null)[]
      > = {};
      for (const colName of columns) {
        if (!CORE_COLUMNS_VIEW_SET.has(colName)) {
          extra[colName] = dataFrame.getColumn(colName).toArray() as readonly (
            | number
            | boolean
            | string
            | null
          )[];
        }
      }
      cachedColumnsView = {
        timestampMs: dataFrame
          .getColumn(PANEL_COLUMNS.TIMESTAMP_MS)
          .toArray() as readonly number[],
        securityCode: dataFrame
          .getColumn(PANEL_COLUMNS.SECURITY_CODE)
          .toArray() as readonly string[],
        open: dataFrame
          .getColumn(PANEL_COLUMNS.OPEN)
          .toArray() as readonly number[],
        high: dataFrame
          .getColumn(PANEL_COLUMNS.HIGH)
          .toArray() as readonly number[],
        low: dataFrame
          .getColumn(PANEL_COLUMNS.LOW)
          .toArray() as readonly number[],
        close: dataFrame
          .getColumn(PANEL_COLUMNS.CLOSE)
          .toArray() as readonly number[],
        volume: dataFrame
          .getColumn(PANEL_COLUMNS.VOLUME)
          .toArray() as readonly number[],
        amount: dataFrame
          .getColumn(PANEL_COLUMNS.AMOUNT)
          .toArray() as readonly number[],
        adjFactor: dataFrame
          .getColumn(PANEL_COLUMNS.ADJ_FACTOR)
          .toArray() as readonly number[],
        isSuspended: dataFrame
          .getColumn(PANEL_COLUMNS.IS_SUSPENDED)
          .toArray() as readonly boolean[],
        tradableMask: dataFrame
          .getColumn(PANEL_COLUMNS.TRADABLE_MASK)
          .toArray() as readonly boolean[],
        extra,
      };
      return cachedColumnsView;
    },
    toTypedColumns(
      typedOptions?: PanelTypedColumnsOptions,
    ): PanelTypedColumnsView {
      const requestedExtras = resolveRequestedExtraColumns(
        columns,
        columnSet,
        typedOptions?.extraColumns,
      );
      const includeAdjFactor = typedOptions?.includeAdjFactor !== false;
      if (rowCount === 0) {
        return buildEmptyTypedColumnsView(requestedExtras, includeAdjFactor);
      }
      if (rawSource !== undefined && rawSource.rowCount === rowCount) {
        return extractTypedColumnsFromRawSource(
          dataFrame,
          rawSource,
          rowCount,
          requestedExtras,
          includeAdjFactor,
        );
      }
      return extractTypedColumnsFromDataFrame(
        dataFrame,
        rowCount,
        requestedExtras,
        includeAdjFactor,
      );
    },
  };
}

/**
 * Single-pass vectorized materialization of `PanelFrame` combining DataFrame construction,
 * feature engineering, dynamic `tradableMask`, and internal column stripping.
 */
export function materializePanelFrame(
  options: MaterializePanelFrameOptions,
): PanelFrame {
  const {
    raw,
    features = [],
    tradableMask,
    securityMetaByCode,
    cacheHit = false,
    cacheKey = null,
    dataWatermark = PANEL_MYSQL_DEFAULTS.IDENTITY_ADJ_FACTOR.toString(),
  } = options;

  const trackPlan = resolveTrackPlan(
    raw.securityCodes,
    tradableMask,
    securityMetaByCode,
  );
  const aux = buildMaskAuxArrays(
    raw.securityCodes,
    raw.secIdx,
    raw.timestampMs,
    trackPlan,
    tradableMask,
    securityMetaByCode,
  );

  const baseDf = buildPanelDataFrame(raw);
  const dfWithAux = attachMaskAuxColumns(baseDf, aux, raw.rowCount);

  let ldf = appendTradableMaskPipeline(
    dfWithAux.lazy(),
    trackPlan.hasExplicitTracks,
    aux.listDateMs !== null,
    tradableMask,
  );
  const featureBaseColumns = new Set<string>([
    ...dfWithAux.columns,
    PANEL_COLUMNS.LISTED_TRADING_DAYS,
    PANEL_COLUMNS.AVG_AMOUNT_20,
    PANEL_COLUMNS.TRADABLE_MASK,
  ]);
  ldf = appendFeaturePipeline(ldf, features, featureBaseColumns);
  const finalDf = collectDroppingInternalColumns(ldf);

  return createPanelFrame({
    dataFrame: finalDf,
    securityCodes: raw.securityCodes,
    cacheHit,
    cacheKey,
    dataWatermark,
    rawSource: raw,
  });
}
