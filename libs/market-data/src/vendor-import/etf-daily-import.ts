import {
  DataSource,
  ETF_SECURITY_PATTERN,
  isEtfSecurity,
  Period,
} from '@app/shared-data';

export const ETF_DAILY_REQUIRED_COLUMNS = [
  'ts_code',
  'trade_date',
  'open',
  'high',
  'low',
  'close',
  'vol',
  'amount',
  'adj_factor',
] as const;

export const ETF_DAILY_KNOWN_MISSING_DATES: ReadonlySet<string> = new Set([
  '2026-08-25',
  '2026-08-27',
  '2026-08-28',
  '2026-09-14',
]);

export const ETF_VOLUME_LOT_TO_SHARE_MULTIPLIER = 100;
export const ETF_AMOUNT_THOUSAND_YUAN_TO_YUAN_MULTIPLIER = 1_000;
export const ETF_PRICE_DECIMALS = 4;
export const ETF_QUANTITY_DECIMALS = 8;
export const ETF_DAILY_SOURCE = DataSource.VENDOR_A;
export const ETF_DAILY_PERIOD = Period.DAY;
export const ETF_DAILY_TS_CODE_PATTERN = new RegExp(
  `${ETF_SECURITY_PATTERN.source.slice(0, -1)}\\.(SH|SZ)$`,
);
export const ETF_RECONCILE_DEFAULT_PRICE_TOLERANCE = 0.005;
export const ETF_RECONCILE_DEFAULT_VOLUME_TOLERANCE = 0.02;
export const ETF_RECONCILE_RATIO_DRIFT_FLOOR = 0.005;
export const ETF_RECONCILE_RATIO_SPREAD_CAP = 0.002;

const ETF_DAILY_IMPORT_ERROR_NAME = 'EtfDailyImportError';
const ETF_TS_CODE_PATTERN = /^(\d{6})\.(SH|SZ)$/;
const INITIAL_UNADJUSTED_ADJ_FACTOR = 1;
const COMPACT_DATE_PATTERN = /^(\d{4})(\d{2})(\d{2})$/;
const ISO_DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MIN_TRADE_DATE_INT = 19_900_101;
const MAX_TRADE_DATE_INT = 29_991_231;
const DAILY_WALL_CLOCK_SUFFIX = ' 00:00:00';
const PRICE_ROUND_FACTOR = 10_000;
const QUANTITY_ROUND_FACTOR = 100_000_000;
const TOP_MISMATCH_LIMIT = 20;
const DECIMAL_RADIX = 10;
const YEAR_PAD_WIDTH = 4;
const TWO_DIGIT_PAD_WIDTH = 2;
const PAD_ZERO = '0';
const TRAILING_ZEROS_PATTERN = /0+$/;
const TRAILING_DOT_PATTERN = /\.$/;
const CSV_DELIMITER = ',';

const RAW_FIELD_NAMES = {
  OPEN: 'open',
  HIGH: 'high',
  LOW: 'low',
  CLOSE: 'close',
  VOL: 'vol',
  AMOUNT: 'amount',
  ADJ_FACTOR: 'adj_factor',
  OHLC_TOPOLOGY: 'ohlc_topology',
} as const;

const RECONCILE_MISMATCH_KINDS = {
  PRICE_DIFF: 'PRICE_DIFF',
  RETURN_DIFF: 'RETURN_DIFF',
  VOLUME_DIFF: 'VOLUME_DIFF',
  AMOUNT_DIFF: 'AMOUNT_DIFF',
} as const;

export const ETF_TS_CODE_KINDS = {
  INVALID: 'INVALID',
  NON_ETF: 'NON_ETF',
  ETF: 'ETF',
} as const;

export type EtfTsCodeClassification =
  | { readonly kind: typeof ETF_TS_CODE_KINDS.INVALID }
  | {
      readonly kind: typeof ETF_TS_CODE_KINDS.NON_ETF;
      readonly tsCode: string;
      readonly canonicalCode: string;
    }
  | {
      readonly kind: typeof ETF_TS_CODE_KINDS.ETF;
      readonly tsCode: string;
      readonly canonicalCode: string;
    };

export interface EtfDailyRawRow {
  readonly ts_code: unknown;
  readonly trade_date: unknown;
  readonly open: unknown;
  readonly high: unknown;
  readonly low: unknown;
  readonly close: unknown;
  readonly vol: unknown;
  readonly amount: unknown;
  readonly adj_factor: unknown;
}

export interface NormalizedEtfTsCode {
  readonly tsCode: string;
  readonly canonicalCode: string;
}

export interface MissingEtfSecurity {
  readonly canonicalCode: string;
  readonly tsCode: string;
}

export interface EtfDailyNormalizedKRow {
  readonly securityId: number;
  readonly canonicalCode: string;
  readonly tsCode: string;
  readonly source: DataSource;
  readonly period: Period;
  readonly tradeDate: string;
  readonly timestampText: string;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: string;
  readonly amount: string;
}

export interface EtfDailySecuritySummary {
  readonly canonicalCode: string;
  readonly tsCode: string;
  readonly rowCount: number;
  readonly firstTradeDate: string;
  readonly lastTradeDate: string;
  readonly latestAdjFactor: number;
}

export interface UnrepairableAdjFactorDetail {
  readonly canonicalCode: string;
  readonly tsCode: string;
  readonly skippedRows: number;
}

export interface SkippedEmptyEtfSecurity {
  readonly canonicalCode: string;
  readonly tsCode: string;
}

export interface EtfDailyTransformSummary {
  readonly inputRows: number;
  readonly validRows: number;
  readonly skippedInvalidCodeRows: number;
  readonly skippedNonEtfRows: number;
  readonly skippedKnownMissingTotal: number;
  readonly skippedKnownMissingByDate: Readonly<Record<string, number>>;
  readonly skippedZeroOhlcRows: number;
  readonly repairedAdjFactorRows: number;
  readonly skippedUnrepairableAdjFactorRows: number;
  readonly unrepairableAdjFactorDetails: readonly UnrepairableAdjFactorDetail[];
  readonly skippedEmptySecurities: readonly SkippedEmptyEtfSecurity[];
  readonly securityCount: number;
  readonly missingSecurityCount: number;
  readonly minTradeDate: string | null;
  readonly maxTradeDate: string | null;
  readonly securities: readonly EtfDailySecuritySummary[];
}

export interface EtfDailyTransformResult {
  readonly rows: readonly EtfDailyNormalizedKRow[];
  readonly missingSecurities: readonly MissingEtfSecurity[];
  readonly summary: EtfDailyTransformSummary;
}

export interface EtfReconcileBarInput {
  readonly canonicalCode: string;
  readonly tradeDate: string;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly volume: number;
  readonly amount: number;
}

export interface EtfReconcileOptions {
  readonly priceTolerance?: number;
  readonly volumeTolerance?: number;
  readonly ratioDriftFloor?: number;
  readonly ratioSpreadCap?: number;
  readonly mismatchLimit?: number;
}

export type EtfReconcileMismatchKind =
  (typeof RECONCILE_MISMATCH_KINDS)[keyof typeof RECONCILE_MISMATCH_KINDS];

export interface EtfReconcileMismatch {
  readonly canonicalCode: string;
  readonly tradeDate: string;
  readonly kind: EtfReconcileMismatchKind;
  readonly vendorValue: number;
  readonly qmtValue: number;
  readonly diffRatio: number;
  readonly tolerance: number;
  readonly detail: string;
}

export interface EtfRatioShiftHint {
  readonly canonicalCode: string;
  readonly overlapDays: number;
  readonly meanRatio: number;
  readonly ratioSpread: number;
  readonly constantRatioShiftDetected: boolean;
  readonly message: string;
}

export interface EtfReconcileReport {
  readonly passed: boolean;
  readonly securitiesChecked: number;
  readonly overlapBarsChecked: number;
  readonly maxPriceDiffRatio: number;
  readonly maxReturnDiff: number;
  readonly maxVolumeDiffRatio: number;
  readonly maxAmountDiffRatio: number;
  readonly ratioShiftHints: readonly EtfRatioShiftHint[];
  readonly mismatches: readonly EtfReconcileMismatch[];
  readonly totalMismatches: number;
}

export class EtfDailyImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = ETF_DAILY_IMPORT_ERROR_NAME;
  }
}

interface ValidatedEtfRow {
  readonly rowIndex: number;
  readonly tsCode: string;
  readonly canonicalCode: string;
  readonly tradeDate: string;
  readonly open: number;
  readonly high: number;
  readonly low: number;
  readonly close: number;
  readonly vol: number;
  readonly amount: number;
  readonly adjFactor: number | null;
}

interface ResolvedEtfRow extends ValidatedEtfRow {
  readonly adjFactor: number;
}

function validateCalendarDate(
  year: number,
  month: number,
  day: number,
): string {
  const candidate = new Date(Date.UTC(year, month - 1, day));
  if (
    candidate.getUTCFullYear() !== year ||
    candidate.getUTCMonth() + 1 !== month ||
    candidate.getUTCDate() !== day
  ) {
    throw new EtfDailyImportError(
      `Invalid calendar date: ${year}-${month}-${day}`,
    );
  }
  const yyyy = String(year).padStart(YEAR_PAD_WIDTH, PAD_ZERO);
  const mm = String(month).padStart(TWO_DIGIT_PAD_WIDTH, PAD_ZERO);
  const dd = String(day).padStart(TWO_DIGIT_PAD_WIDTH, PAD_ZERO);
  return `${yyyy}-${mm}-${dd}`;
}

export function normalizeEtfTradeDate(raw: unknown): string {
  if (raw instanceof Date) {
    if (Number.isNaN(raw.getTime())) {
      throw new EtfDailyImportError('Invalid Date value for trade_date');
    }
    return validateCalendarDate(
      raw.getUTCFullYear(),
      raw.getUTCMonth() + 1,
      raw.getUTCDate(),
    );
  }

  if (typeof raw === 'number') {
    if (
      !Number.isSafeInteger(raw) ||
      raw < MIN_TRADE_DATE_INT ||
      raw > MAX_TRADE_DATE_INT
    ) {
      throw new EtfDailyImportError(
        `Invalid numeric trade_date: ${String(raw)}`,
      );
    }
    const text = String(raw);
    const match = COMPACT_DATE_PATTERN.exec(text);
    if (!match) {
      throw new EtfDailyImportError(
        `Invalid numeric trade_date format: ${text}`,
      );
    }
    return validateCalendarDate(
      Number.parseInt(match[1], DECIMAL_RADIX),
      Number.parseInt(match[2], DECIMAL_RADIX),
      Number.parseInt(match[1 + 2], DECIMAL_RADIX),
    );
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    const compactMatch = COMPACT_DATE_PATTERN.exec(trimmed);
    if (compactMatch) {
      return validateCalendarDate(
        Number.parseInt(compactMatch[1], DECIMAL_RADIX),
        Number.parseInt(compactMatch[2], DECIMAL_RADIX),
        Number.parseInt(compactMatch[1 + 2], DECIMAL_RADIX),
      );
    }
    const isoMatch = ISO_DATE_PATTERN.exec(trimmed);
    if (isoMatch) {
      return validateCalendarDate(
        Number.parseInt(isoMatch[1], DECIMAL_RADIX),
        Number.parseInt(isoMatch[2], DECIMAL_RADIX),
        Number.parseInt(isoMatch[1 + 2], DECIMAL_RADIX),
      );
    }
    throw new EtfDailyImportError(`Invalid string trade_date: ${trimmed}`);
  }

  throw new EtfDailyImportError(`Unsupported trade_date type: ${typeof raw}`);
}

export function classifyEtfTsCode(raw: unknown): EtfTsCodeClassification {
  if (typeof raw !== 'string') {
    return { kind: ETF_TS_CODE_KINDS.INVALID };
  }
  const normalized = raw.trim().toUpperCase();
  const codeMatch = ETF_TS_CODE_PATTERN.exec(normalized);
  if (!codeMatch) {
    return { kind: ETF_TS_CODE_KINDS.INVALID };
  }
  if (!isEtfSecurity(codeMatch[1])) {
    return {
      kind: ETF_TS_CODE_KINDS.NON_ETF,
      tsCode: normalized,
      canonicalCode: codeMatch[1],
    };
  }
  return {
    kind: ETF_TS_CODE_KINDS.ETF,
    tsCode: normalized,
    canonicalCode: codeMatch[1],
  };
}

export function normalizeEtfTsCode(raw: unknown): NormalizedEtfTsCode {
  if (typeof raw !== 'string') {
    throw new EtfDailyImportError(`Invalid ts_code type: ${typeof raw}`);
  }
  const normalized = raw.trim().toUpperCase();
  const match = ETF_TS_CODE_PATTERN.exec(normalized);
  if (!match) {
    throw new EtfDailyImportError(`Invalid ETF ts_code: ${raw}`);
  }
  return {
    tsCode: normalized,
    canonicalCode: match[1],
  };
}

function isFinitePositiveNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0;
}

function isFiniteNonNegativeNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isZeroOhlcPositiveCloseRow(row: EtfDailyRawRow): boolean {
  return (
    row.open === 0 &&
    row.high === 0 &&
    row.low === 0 &&
    isFinitePositiveNumber(row.close)
  );
}

function roundToFixed4(value: number): number {
  const rounded = Math.round(value * PRICE_ROUND_FACTOR) / PRICE_ROUND_FACTOR;
  return rounded === 0 ? 0 : rounded;
}

function formatUnsignedQuantity(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    throw new EtfDailyImportError(
      `Invalid unsigned quantity: ${String(value)}`,
    );
  }
  const rounded =
    Math.round(value * QUANTITY_ROUND_FACTOR) / QUANTITY_ROUND_FACTOR;
  const normalized = rounded === 0 ? 0 : rounded;
  if (Number.isInteger(normalized)) {
    return String(normalized);
  }
  return normalized
    .toFixed(ETF_QUANTITY_DECIMALS)
    .replace(TRAILING_ZEROS_PATTERN, '')
    .replace(TRAILING_DOT_PATTERN, '');
}

function validateAndExtractRow(
  row: EtfDailyRawRow,
  rowIndex: number,
  tsCode: string,
  canonicalCode: string,
  tradeDate: string,
): ValidatedEtfRow {
  const violations: string[] = [];

  if (!isFinitePositiveNumber(row.open)) violations.push(RAW_FIELD_NAMES.OPEN);
  if (!isFinitePositiveNumber(row.high)) violations.push(RAW_FIELD_NAMES.HIGH);
  if (!isFinitePositiveNumber(row.low)) violations.push(RAW_FIELD_NAMES.LOW);
  if (!isFinitePositiveNumber(row.close))
    violations.push(RAW_FIELD_NAMES.CLOSE);
  if (
    row.adj_factor !== null &&
    row.adj_factor !== undefined &&
    !isFinitePositiveNumber(row.adj_factor)
  ) {
    violations.push(RAW_FIELD_NAMES.ADJ_FACTOR);
  }
  if (!isFiniteNonNegativeNumber(row.vol)) violations.push(RAW_FIELD_NAMES.VOL);
  if (!isFiniteNonNegativeNumber(row.amount)) {
    violations.push(RAW_FIELD_NAMES.AMOUNT);
  }

  if (violations.length === 0) {
    const open = row.open as number;
    const high = row.high as number;
    const low = row.low as number;
    const close = row.close as number;
    if (
      high < Math.max(open, close) ||
      low > Math.min(open, close) ||
      high < low
    ) {
      violations.push(RAW_FIELD_NAMES.OHLC_TOPOLOGY);
    }
  }

  if (violations.length > 0) {
    throw new EtfDailyImportError(
      `Invalid ETF row at rowIndex=${rowIndex} tsCode=${tsCode} tradeDate=${tradeDate} fields=[${violations.join(', ')}]`,
    );
  }

  return {
    rowIndex,
    tsCode,
    canonicalCode,
    tradeDate,
    open: row.open as number,
    high: row.high as number,
    low: row.low as number,
    close: row.close as number,
    vol: row.vol as number,
    amount: row.amount as number,
    adjFactor: row.adj_factor == null ? null : (row.adj_factor as number),
  };
}

function repairSecurityAdjFactors(group: readonly ValidatedEtfRow[]): {
  rows: ResolvedEtfRow[];
  repairedCount: number;
  unrepairableCount: number;
} {
  const nextValidAdj = new Array<number | null>(group.length).fill(null);
  let runningNext: number | null = null;
  for (let i = group.length - 1; i >= 0; i -= 1) {
    if (group[i].adjFactor !== null) {
      runningNext = group[i].adjFactor;
    }
    nextValidAdj[i] = runningNext;
  }

  const resolved: ResolvedEtfRow[] = [];
  let prevValidAdj: number | null = null;
  let repairedCount = 0;
  let unrepairableCount = 0;

  for (let i = 0; i < group.length; i += 1) {
    const item = group[i];
    if (item.adjFactor !== null) {
      prevValidAdj = item.adjFactor;
      resolved.push({ ...item, adjFactor: item.adjFactor });
      continue;
    }

    const nextValid = nextValidAdj[i];
    if (nextValid === null) {
      unrepairableCount += 1;
      continue;
    }

    if (prevValidAdj === null) {
      if (nextValid === INITIAL_UNADJUSTED_ADJ_FACTOR) {
        repairedCount += 1;
        resolved.push({
          ...item,
          adjFactor: INITIAL_UNADJUSTED_ADJ_FACTOR,
        });
      } else {
        unrepairableCount += 1;
      }
      continue;
    }

    if (prevValidAdj === nextValid) {
      repairedCount += 1;
      resolved.push({
        ...item,
        adjFactor: prevValidAdj,
      });
    } else {
      unrepairableCount += 1;
    }
  }

  return {
    rows: resolved,
    repairedCount,
    unrepairableCount,
  };
}

export function transformEtfDailyRows(
  rows: readonly EtfDailyRawRow[],
  securityIdByCode: ReadonlyMap<string, number>,
): EtfDailyTransformResult {
  const skippedKnownMissingByDate: Record<string, number> = {};
  let skippedInvalidCodeRows = 0;
  let skippedNonEtfRows = 0;
  let skippedKnownMissingTotal = 0;
  let skippedZeroOhlcRows = 0;
  let repairedAdjFactorRows = 0;
  let skippedUnrepairableAdjFactorRows = 0;
  const unrepairableAdjFactorDetails: UnrepairableAdjFactorDetail[] = [];
  const skippedEmptySecurities: SkippedEmptyEtfSecurity[] = [];
  const seenEtfCodes = new Map<string, string>();
  const groupedByCode = new Map<string, ValidatedEtfRow[]>();

  for (let rowIndex = 0; rowIndex < rows.length; rowIndex += 1) {
    const row = rows[rowIndex];
    const classified = classifyEtfTsCode(row.ts_code);
    if (classified.kind === ETF_TS_CODE_KINDS.INVALID) {
      skippedInvalidCodeRows += 1;
      continue;
    }
    if (classified.kind === ETF_TS_CODE_KINDS.NON_ETF) {
      skippedNonEtfRows += 1;
      continue;
    }

    const { tsCode, canonicalCode } = classified;
    const existingTsCode = seenEtfCodes.get(canonicalCode);
    if (existingTsCode === undefined) {
      seenEtfCodes.set(canonicalCode, tsCode);
    } else if (existingTsCode !== tsCode) {
      throw new EtfDailyImportError(
        `Conflicting tsCode=${tsCode} vs ${existingTsCode} for canonicalCode=${canonicalCode}`,
      );
    }

    const tradeDate = normalizeEtfTradeDate(row.trade_date);

    if (ETF_DAILY_KNOWN_MISSING_DATES.has(tradeDate)) {
      skippedKnownMissingByDate[tradeDate] =
        (skippedKnownMissingByDate[tradeDate] ?? 0) + 1;
      skippedKnownMissingTotal += 1;
      continue;
    }

    if (isZeroOhlcPositiveCloseRow(row)) {
      skippedZeroOhlcRows += 1;
      continue;
    }

    const validated = validateAndExtractRow(
      row,
      rowIndex,
      tsCode,
      canonicalCode,
      tradeDate,
    );
    const group = groupedByCode.get(canonicalCode);
    if (group) {
      group.push(validated);
    } else {
      groupedByCode.set(canonicalCode, [validated]);
    }
  }

  const sortedSeenCodes = [...seenEtfCodes.keys()].sort((a, b) =>
    a.localeCompare(b),
  );
  const repairedByCode = new Map<string, ResolvedEtfRow[]>();
  const activeCodes: string[] = [];
  const securitySummaries: EtfDailySecuritySummary[] = [];
  const missingSecurities: MissingEtfSecurity[] = [];
  let validRows = 0;
  let minTradeDate: string | null = null;
  let maxTradeDate: string | null = null;

  for (const canonicalCode of sortedSeenCodes) {
    const group = groupedByCode.get(canonicalCode);
    if (!group || group.length === 0) {
      skippedEmptySecurities.push({
        canonicalCode,
        tsCode: seenEtfCodes.get(canonicalCode)!,
      });
      continue;
    }

    group.sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));

    for (let i = 1; i < group.length; i += 1) {
      if (group[i].tradeDate === group[i - 1].tradeDate) {
        throw new EtfDailyImportError(
          `Duplicate tradeDate=${group[i].tradeDate} for tsCode=${group[i].tsCode} (rowIndex=${group[i].rowIndex})`,
        );
      }
      if (group[i].tsCode !== group[0].tsCode) {
        throw new EtfDailyImportError(
          `Conflicting tsCode=${group[i].tsCode} vs ${group[0].tsCode} for canonicalCode=${canonicalCode}`,
        );
      }
    }

    const repairResult = repairSecurityAdjFactors(group);
    repairedAdjFactorRows += repairResult.repairedCount;
    if (repairResult.unrepairableCount > 0) {
      skippedUnrepairableAdjFactorRows += repairResult.unrepairableCount;
      unrepairableAdjFactorDetails.push({
        canonicalCode,
        tsCode: group[0].tsCode,
        skippedRows: repairResult.unrepairableCount,
      });
    }

    const resolvedGroup = repairResult.rows;
    if (resolvedGroup.length === 0) {
      skippedEmptySecurities.push({
        canonicalCode,
        tsCode: group[0].tsCode,
      });
      continue;
    }

    repairedByCode.set(canonicalCode, resolvedGroup);
    activeCodes.push(canonicalCode);

    const firstTradeDate = resolvedGroup[0].tradeDate;
    const lastTradeDate = resolvedGroup[resolvedGroup.length - 1].tradeDate;
    const latestAdjFactor = resolvedGroup[resolvedGroup.length - 1].adjFactor;

    validRows += resolvedGroup.length;
    if (minTradeDate === null || firstTradeDate < minTradeDate) {
      minTradeDate = firstTradeDate;
    }
    if (maxTradeDate === null || lastTradeDate > maxTradeDate) {
      maxTradeDate = lastTradeDate;
    }

    securitySummaries.push({
      canonicalCode,
      tsCode: resolvedGroup[0].tsCode,
      rowCount: resolvedGroup.length,
      firstTradeDate,
      lastTradeDate,
      latestAdjFactor,
    });

    if (!securityIdByCode.has(canonicalCode)) {
      missingSecurities.push({
        canonicalCode,
        tsCode: resolvedGroup[0].tsCode,
      });
    }
  }

  const summary: EtfDailyTransformSummary = {
    inputRows: rows.length,
    validRows,
    skippedInvalidCodeRows,
    skippedNonEtfRows,
    skippedKnownMissingTotal,
    skippedKnownMissingByDate,
    skippedZeroOhlcRows,
    repairedAdjFactorRows,
    skippedUnrepairableAdjFactorRows,
    unrepairableAdjFactorDetails,
    skippedEmptySecurities,
    securityCount: activeCodes.length,
    missingSecurityCount: missingSecurities.length,
    minTradeDate,
    maxTradeDate,
    securities: securitySummaries,
  };

  if (missingSecurities.length > 0) {
    return {
      rows: [],
      missingSecurities,
      summary,
    };
  }

  const outputRows: EtfDailyNormalizedKRow[] = [];

  for (const canonicalCode of activeCodes) {
    const securityId = securityIdByCode.get(canonicalCode);
    if (
      securityId === undefined ||
      !Number.isSafeInteger(securityId) ||
      securityId <= 0
    ) {
      throw new EtfDailyImportError(
        `Invalid mapped securityId=${String(securityId)} for canonicalCode=${canonicalCode}`,
      );
    }

    const group = repairedByCode.get(canonicalCode)!;
    const latestAdjFactor = group[group.length - 1].adjFactor;

    for (const item of group) {
      const ratio = item.adjFactor / latestAdjFactor;
      const open = roundToFixed4(item.open * ratio);
      const high = roundToFixed4(item.high * ratio);
      const low = roundToFixed4(item.low * ratio);
      const close = roundToFixed4(item.close * ratio);

      if (
        !isFinitePositiveNumber(open) ||
        !isFinitePositiveNumber(high) ||
        !isFinitePositiveNumber(low) ||
        !isFinitePositiveNumber(close) ||
        high < Math.max(open, close) ||
        low > Math.min(open, close) ||
        high < low
      ) {
        throw new EtfDailyImportError(
          `Post-adjustment OHLC topology violation at rowIndex=${item.rowIndex} tsCode=${item.tsCode} tradeDate=${item.tradeDate}`,
        );
      }

      outputRows.push({
        securityId,
        canonicalCode: item.canonicalCode,
        tsCode: item.tsCode,
        source: ETF_DAILY_SOURCE,
        period: ETF_DAILY_PERIOD,
        tradeDate: item.tradeDate,
        timestampText: `${item.tradeDate}${DAILY_WALL_CLOCK_SUFFIX}`,
        open,
        high,
        low,
        close,
        volume: formatUnsignedQuantity(
          item.vol * ETF_VOLUME_LOT_TO_SHARE_MULTIPLIER,
        ),
        amount: formatUnsignedQuantity(
          item.amount * ETF_AMOUNT_THOUSAND_YUAN_TO_YUAN_MULTIPLIER,
        ),
      });
    }
  }

  return {
    rows: outputRows,
    missingSecurities: [],
    summary,
  };
}

export function formatEtfDailyCsvLine(row: EtfDailyNormalizedKRow): string {
  return [
    String(row.securityId),
    row.source,
    String(row.period),
    row.timestampText,
    row.open.toFixed(ETF_PRICE_DECIMALS),
    row.high.toFixed(ETF_PRICE_DECIMALS),
    row.low.toFixed(ETF_PRICE_DECIMALS),
    row.close.toFixed(ETF_PRICE_DECIMALS),
    row.volume,
    row.amount,
  ].join(CSV_DELIMITER);
}

interface PairedReconcileBar {
  readonly canonicalCode: string;
  readonly tradeDate: string;
  readonly vendor: EtfReconcileBarInput;
  readonly qmt: EtfReconcileBarInput;
}

function makeBarKey(canonicalCode: string, tradeDate: string): string {
  return `${canonicalCode}|${tradeDate}`;
}

export function reconcileVendorAgainstQmt(
  vendorRows: readonly EtfReconcileBarInput[],
  qmtRows: readonly EtfReconcileBarInput[],
  options: EtfReconcileOptions = {},
): EtfReconcileReport {
  const priceTolerance =
    options.priceTolerance ?? ETF_RECONCILE_DEFAULT_PRICE_TOLERANCE;
  const volumeTolerance =
    options.volumeTolerance ?? ETF_RECONCILE_DEFAULT_VOLUME_TOLERANCE;
  const ratioDriftFloor =
    options.ratioDriftFloor ?? ETF_RECONCILE_RATIO_DRIFT_FLOOR;
  const ratioSpreadCap =
    options.ratioSpreadCap ?? ETF_RECONCILE_RATIO_SPREAD_CAP;
  const mismatchLimit = options.mismatchLimit ?? TOP_MISMATCH_LIMIT;

  const vendorByKey = new Map<string, EtfReconcileBarInput>();
  for (const row of vendorRows) {
    vendorByKey.set(makeBarKey(row.canonicalCode, row.tradeDate), row);
  }

  const pairsByCode = new Map<string, PairedReconcileBar[]>();
  for (const qmt of qmtRows) {
    const key = makeBarKey(qmt.canonicalCode, qmt.tradeDate);
    const vendor = vendorByKey.get(key);
    if (!vendor) {
      continue;
    }
    const pair: PairedReconcileBar = {
      canonicalCode: qmt.canonicalCode,
      tradeDate: qmt.tradeDate,
      vendor,
      qmt,
    };
    const group = pairsByCode.get(qmt.canonicalCode);
    if (group) {
      group.push(pair);
    } else {
      pairsByCode.set(qmt.canonicalCode, [pair]);
    }
  }

  const sortedCodes = [...pairsByCode.keys()].sort((a, b) =>
    a.localeCompare(b),
  );
  const allMismatches: EtfReconcileMismatch[] = [];
  const ratioShiftHints: EtfRatioShiftHint[] = [];
  let overlapBarsChecked = 0;
  let maxPriceDiffRatio = 0;
  let maxReturnDiff = 0;
  let maxVolumeDiffRatio = 0;
  let maxAmountDiffRatio = 0;

  for (const canonicalCode of sortedCodes) {
    const pairs = pairsByCode.get(canonicalCode)!;
    pairs.sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));

    const ratios: number[] = [];

    for (let i = 0; i < pairs.length; i += 1) {
      const { vendor, qmt, tradeDate } = pairs[i];
      overlapBarsChecked += 1;

      const ohlcComparisons: Array<{
        readonly label: string;
        readonly vendorValue: number;
        readonly qmtValue: number;
      }> = [
        {
          label: RAW_FIELD_NAMES.OPEN,
          vendorValue: vendor.open,
          qmtValue: qmt.open,
        },
        {
          label: RAW_FIELD_NAMES.HIGH,
          vendorValue: vendor.high,
          qmtValue: qmt.high,
        },
        {
          label: RAW_FIELD_NAMES.LOW,
          vendorValue: vendor.low,
          qmtValue: qmt.low,
        },
        {
          label: RAW_FIELD_NAMES.CLOSE,
          vendorValue: vendor.close,
          qmtValue: qmt.close,
        },
      ];

      let worstPriceDiff = 0;
      let worstPriceField = RAW_FIELD_NAMES.CLOSE as string;
      let worstVendorPrice = vendor.close;
      let worstQmtPrice = qmt.close;

      for (const cmp of ohlcComparisons) {
        const diffRatio =
          cmp.qmtValue > 0 && Number.isFinite(cmp.vendorValue)
            ? Math.abs(cmp.vendorValue - cmp.qmtValue) / cmp.qmtValue
            : Number.POSITIVE_INFINITY;
        if (diffRatio >= worstPriceDiff) {
          worstPriceDiff = diffRatio;
          worstPriceField = cmp.label;
          worstVendorPrice = cmp.vendorValue;
          worstQmtPrice = cmp.qmtValue;
        }
      }

      if (Number.isFinite(worstPriceDiff)) {
        maxPriceDiffRatio = Math.max(maxPriceDiffRatio, worstPriceDiff);
      }
      if (worstPriceDiff > priceTolerance) {
        allMismatches.push({
          canonicalCode,
          tradeDate,
          kind: RECONCILE_MISMATCH_KINDS.PRICE_DIFF,
          vendorValue: worstVendorPrice,
          qmtValue: worstQmtPrice,
          diffRatio: worstPriceDiff,
          tolerance: priceTolerance,
          detail: `${worstPriceField} diffRatio=${worstPriceDiff.toFixed(ETF_PRICE_DECIMALS)}`,
        });
      }

      if (qmt.close > 0 && Number.isFinite(vendor.close)) {
        ratios.push(vendor.close / qmt.close);
      }

      if (i > 0) {
        const prev = pairs[i - 1];
        const vendorReturn =
          prev.vendor.close > 0
            ? vendor.close / prev.vendor.close
            : Number.POSITIVE_INFINITY;
        const qmtReturn =
          prev.qmt.close > 0
            ? qmt.close / prev.qmt.close
            : Number.POSITIVE_INFINITY;
        const returnDiff =
          Number.isFinite(vendorReturn) && Number.isFinite(qmtReturn)
            ? Math.abs(vendorReturn - qmtReturn)
            : Number.POSITIVE_INFINITY;
        if (Number.isFinite(returnDiff)) {
          maxReturnDiff = Math.max(maxReturnDiff, returnDiff);
        }
        if (returnDiff > priceTolerance) {
          allMismatches.push({
            canonicalCode,
            tradeDate,
            kind: RECONCILE_MISMATCH_KINDS.RETURN_DIFF,
            vendorValue: vendorReturn,
            qmtValue: qmtReturn,
            diffRatio: returnDiff,
            tolerance: priceTolerance,
            detail: `daily return diff=${returnDiff.toFixed(ETF_PRICE_DECIMALS)} from ${prev.tradeDate}`,
          });
        }
      }

      if (qmt.volume > 0) {
        const volumeDiff = Math.abs(vendor.volume - qmt.volume) / qmt.volume;
        maxVolumeDiffRatio = Math.max(maxVolumeDiffRatio, volumeDiff);
        if (volumeDiff > volumeTolerance) {
          allMismatches.push({
            canonicalCode,
            tradeDate,
            kind: RECONCILE_MISMATCH_KINDS.VOLUME_DIFF,
            vendorValue: vendor.volume,
            qmtValue: qmt.volume,
            diffRatio: volumeDiff,
            tolerance: volumeTolerance,
            detail: `volume diffRatio=${volumeDiff.toFixed(ETF_PRICE_DECIMALS)}`,
          });
        }
      }

      if (qmt.amount > 0) {
        const amountDiff = Math.abs(vendor.amount - qmt.amount) / qmt.amount;
        maxAmountDiffRatio = Math.max(maxAmountDiffRatio, amountDiff);
        if (amountDiff > volumeTolerance) {
          allMismatches.push({
            canonicalCode,
            tradeDate,
            kind: RECONCILE_MISMATCH_KINDS.AMOUNT_DIFF,
            vendorValue: vendor.amount,
            qmtValue: qmt.amount,
            diffRatio: amountDiff,
            tolerance: volumeTolerance,
            detail: `amount diffRatio=${amountDiff.toFixed(ETF_PRICE_DECIMALS)}`,
          });
        }
      }
    }

    if (ratios.length > 0) {
      const meanRatio =
        ratios.reduce((sum, ratio) => sum + ratio, 0) / ratios.length;
      const ratioSpread = Math.max(...ratios) - Math.min(...ratios);
      const constantRatioShiftDetected =
        Math.abs(meanRatio - 1) > ratioDriftFloor &&
        ratioSpread <= ratioSpreadCap;
      if (constantRatioShiftDetected) {
        ratioShiftHints.push({
          canonicalCode,
          overlapDays: ratios.length,
          meanRatio,
          ratioSpread,
          constantRatioShiftDetected: true,
          message:
            `Constant price ratio shift detected for ${canonicalCode} ` +
            `(meanRatio=${meanRatio.toFixed(ETF_PRICE_DECIMALS)}, spread=${ratioSpread.toFixed(ETF_PRICE_DECIMALS)}): ` +
            'likely post-cutoff ex-dividend in QMT front_ratio; refresh or re-export Parquet',
        });
      }
    }
  }

  return {
    passed: overlapBarsChecked > 0 && allMismatches.length === 0,
    securitiesChecked: sortedCodes.length,
    overlapBarsChecked,
    maxPriceDiffRatio,
    maxReturnDiff,
    maxVolumeDiffRatio,
    maxAmountDiffRatio,
    ratioShiftHints,
    mismatches: allMismatches.slice(0, mismatchLimit),
    totalMismatches: allMismatches.length,
  };
}
