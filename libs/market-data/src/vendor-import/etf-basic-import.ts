import { EtfAssetClass } from '@app/shared-data';
import { ETF_TS_CODE_KINDS, classifyEtfTsCode } from './etf-daily-import';
import {
  ETF_BASIC_FIELD_LIMITS,
  ETF_BASIC_FIELD_NAMES,
  ETF_BASIC_IMPORT_ERROR_NAME,
  ETF_BASIC_NAT_LITERALS,
  ETF_BROAD_INDEX_PATTERN,
  ETF_CNAME_INLINE_NOISE_PATTERN,
  ETF_CNAME_TRAILING_SUFFIX_PATTERN,
  ETF_CROSS_BORDER_PATTERN,
  ETF_DATE_FORMATS,
  ETF_EXCHANGES,
  ETF_EXCHANGE_SUFFIXES,
  ETF_MANAGER_SHORT_PREFIXES,
  ETF_MGR_ALIAS_MAP,
  ETF_MGR_CORPORATE_SUFFIX_PATTERN,
  ETF_MULTI_WHITESPACE_PATTERN,
  ETF_NON_SECTOR_THEME_BY_ASSET_CLASS,
  ETF_RAW_TYPES,
  ETF_SECTOR_QUALIFIER_PATTERN,
  ETF_SECTOR_THEME_RULES,
  ETF_THEME_GROUPS,
  ETF_TRACKING_INDEX_NAME_PREFIX,
  type EtfThemeGroup,
} from './etf-basic-import.constants';

export interface EtfBasicRawRow {
  readonly ts_code: unknown;
  readonly cname: unknown;
  readonly etf_type: unknown;
  readonly list_date: unknown;
  readonly setup_date: unknown;
  readonly csname?: unknown;
  readonly extname?: unknown;
  readonly index_code?: unknown;
  readonly index_name?: unknown;
  readonly list_status?: unknown;
  readonly exchange?: unknown;
  readonly mgr_name?: unknown;
  readonly custod_name?: unknown;
  readonly mgt_fee?: unknown;
}

export interface NormalizedEtfMetadataRow {
  readonly securityId: number;
  readonly canonicalCode: string;
  readonly tsCode: string;
  readonly csname: string | null;
  readonly cname: string;
  readonly etfType: string;
  readonly assetClass: EtfAssetClass;
  readonly trackingIndexCode: string | null;
  readonly trackingIndexName: string | null;
  readonly themeGroup: EtfThemeGroup;
  readonly setupDate: string | null;
  readonly listDate: string | null;
  readonly listStatus: string | null;
  readonly exchange: string;
  readonly mgrName: string | null;
  readonly custodName: string | null;
  readonly mgtFee: string | null;
}

export interface MissingEtfBasicSecurity {
  readonly canonicalCode: string;
  readonly tsCode: string;
  readonly displayName: string;
}

export interface EtfBasicTransformSummary {
  readonly inputRows: number;
  readonly validEtfRows: number;
  readonly skippedInvalidCodeRows: number;
  readonly skippedNonEtfRows: number;
  readonly nullListDateRows: number;
  readonly fallbackTrackingIndexRows: number;
  readonly byAssetClass: Readonly<Record<EtfAssetClass, number>>;
  readonly byThemeGroup: Readonly<Record<EtfThemeGroup, number>>;
}

export interface EtfBasicTransformResult {
  readonly rows: readonly NormalizedEtfMetadataRow[];
  readonly missingSecurities: readonly MissingEtfBasicSecurity[];
  readonly summary: EtfBasicTransformSummary;
}

export class EtfBasicImportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = ETF_BASIC_IMPORT_ERROR_NAME;
  }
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
    throw new EtfBasicImportError(
      `Invalid calendar date: ${year}-${month}-${day}`,
    );
  }
  const yyyy = String(year).padStart(
    ETF_DATE_FORMATS.YEAR_PAD_WIDTH,
    ETF_DATE_FORMATS.PAD_ZERO,
  );
  const mm = String(month).padStart(
    ETF_DATE_FORMATS.TWO_DIGIT_PAD_WIDTH,
    ETF_DATE_FORMATS.PAD_ZERO,
  );
  const dd = String(day).padStart(
    ETF_DATE_FORMATS.TWO_DIGIT_PAD_WIDTH,
    ETF_DATE_FORMATS.PAD_ZERO,
  );
  return `${yyyy}-${mm}-${dd}`;
}

function isNatLiteral(text: string): boolean {
  return ETF_BASIC_NAT_LITERALS.has(text.trim().toUpperCase());
}

/**
 * Normalizes an optional vendor date (`Date`, `YYYYMMDD`, `YYYY-MM-DD`,
 * `YYYY-MM-DD HH:mm:ss`, or `'NaT'`/`null`/`undefined`) to `YYYY-MM-DD | null`.
 */
export function normalizeOptionalEtfDate(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }

  if (raw instanceof Date) {
    if (!Number.isFinite(raw.getTime())) {
      throw new EtfBasicImportError('Invalid Date value in ETF metadata');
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
      raw < ETF_DATE_FORMATS.MIN_COMPACT_DATE_INT ||
      raw > ETF_DATE_FORMATS.MAX_COMPACT_DATE_INT
    ) {
      throw new EtfBasicImportError(
        `Invalid numeric ETF metadata date: ${String(raw)}`,
      );
    }
    const text = String(raw);
    const match = ETF_DATE_FORMATS.COMPACT_DATE_PATTERN.exec(text);
    if (!match) {
      throw new EtfBasicImportError(
        `Invalid numeric ETF metadata date format: ${text}`,
      );
    }
    const [, yearText, monthText, dayText] = match;
    return validateCalendarDate(
      Number.parseInt(yearText, ETF_DATE_FORMATS.DECIMAL_RADIX),
      Number.parseInt(monthText, ETF_DATE_FORMATS.DECIMAL_RADIX),
      Number.parseInt(dayText, ETF_DATE_FORMATS.DECIMAL_RADIX),
    );
  }

  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (isNatLiteral(trimmed)) {
      return null;
    }
    const compactMatch = ETF_DATE_FORMATS.COMPACT_DATE_PATTERN.exec(trimmed);
    if (compactMatch) {
      const [, yearText, monthText, dayText] = compactMatch;
      return validateCalendarDate(
        Number.parseInt(yearText, ETF_DATE_FORMATS.DECIMAL_RADIX),
        Number.parseInt(monthText, ETF_DATE_FORMATS.DECIMAL_RADIX),
        Number.parseInt(dayText, ETF_DATE_FORMATS.DECIMAL_RADIX),
      );
    }
    const isoMatch = ETF_DATE_FORMATS.ISO_OR_DATETIME_PATTERN.exec(trimmed);
    if (isoMatch) {
      const [, yearText, monthText, dayText] = isoMatch;
      return validateCalendarDate(
        Number.parseInt(yearText, ETF_DATE_FORMATS.DECIMAL_RADIX),
        Number.parseInt(monthText, ETF_DATE_FORMATS.DECIMAL_RADIX),
        Number.parseInt(dayText, ETF_DATE_FORMATS.DECIMAL_RADIX),
      );
    }
    throw new EtfBasicImportError(
      `Invalid string ETF metadata date: ${trimmed}`,
    );
  }

  throw new EtfBasicImportError(
    `Unsupported ETF metadata date type: ${typeof raw}`,
  );
}

function buildManagerPrefixes(mgrName: string | null): readonly string[] {
  const candidates: string[] = [];
  if (mgrName) {
    const stripped = mgrName
      .trim()
      .replace(ETF_MGR_CORPORATE_SUFFIX_PATTERN, '')
      .trim();
    if (stripped.length > 0) {
      const aliases = ETF_MGR_ALIAS_MAP.get(stripped);
      if (aliases) {
        candidates.push(...aliases);
      }
      candidates.push(stripped);
    }
  }
  candidates.push(...ETF_MANAGER_SHORT_PREFIXES);
  return candidates;
}

function stripFundLegalSuffix(cname: string): string {
  let stem = cname.trim().replace(ETF_CNAME_INLINE_NOISE_PATTERN, '').trim();
  let previous = '';
  while (stem !== previous) {
    previous = stem;
    stem = stem.replace(ETF_CNAME_TRAILING_SUFFIX_PATTERN, '').trim();
  }
  return stem.replace(ETF_MULTI_WHITESPACE_PATTERN, ' ').trim();
}

/**
 * Derives a canonical tracking-index stem from fund `cname` by stripping the
 * leading manager name (once) and trailing ETF/QDII/share-class markers.
 */
export function extractTrackingIndexFromCname(
  cname: string,
  mgrName: string | null,
): string | null {
  let stem = cname.trim();
  if (!stem) {
    return null;
  }

  for (const prefix of buildManagerPrefixes(mgrName)) {
    if (stem.startsWith(prefix) && stem.length > prefix.length) {
      stem = stem.slice(prefix.length).trim();
      break;
    }
  }

  stem = stripFundLegalSuffix(stem);
  if (!stem) {
    return null;
  }
  return stem.slice(0, ETF_BASIC_FIELD_LIMITS.TRACKING_INDEX_NAME_MAX_LEN);
}

/**
 * Classifies an ETF into one of the 7 canonical `EtfAssetClass` buckets.
 */
export function classifyEtfAssetClass(
  etfType: string,
  cname: string,
): EtfAssetClass {
  const normalizedType = etfType.trim();
  const normalizedName = cname.trim();
  const cleanedName = stripFundLegalSuffix(normalizedName);

  switch (normalizedType) {
    case ETF_RAW_TYPES.MONEY:
      return EtfAssetClass.MONEY_ETF;
    case ETF_RAW_TYPES.BOND:
      return EtfAssetClass.BOND_ETF;
    case ETF_RAW_TYPES.OTHER:
      return EtfAssetClass.COMMODITY_ETF;
    case ETF_RAW_TYPES.EQUITY:
      if (ETF_CROSS_BORDER_PATTERN.test(normalizedName)) {
        return EtfAssetClass.CROSS_BORDER_ETF;
      }
      if (
        ETF_BROAD_INDEX_PATTERN.test(cleanedName) &&
        !ETF_SECTOR_QUALIFIER_PATTERN.test(cleanedName)
      ) {
        return EtfAssetClass.BROAD_ETF;
      }
      return EtfAssetClass.SECTOR_ETF;
    default:
      return EtfAssetClass.OTHER_ETF;
  }
}

/**
 * Maps an ETF to its canonical `EtfThemeGroup` using deterministic priority rules.
 */
export function classifyEtfThemeGroup(
  assetClass: EtfAssetClass,
  trackingIndexName: string | null,
  cname: string,
): EtfThemeGroup {
  if (assetClass !== EtfAssetClass.SECTOR_ETF) {
    return ETF_NON_SECTOR_THEME_BY_ASSET_CLASS[assetClass];
  }
  const cleanedName = stripFundLegalSuffix(cname);
  const haystack = `${trackingIndexName ?? ''} ${cleanedName}`.trim();
  for (const [pattern, themeGroup] of ETF_SECTOR_THEME_RULES) {
    if (pattern.test(haystack)) {
      return themeGroup;
    }
  }
  return ETF_THEME_GROUPS.OTHER;
}

function normalizeOptionalText(
  raw: unknown,
  fieldName: string,
  maxLength: number,
): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== 'string') {
    throw new EtfBasicImportError(
      `Invalid ${fieldName} type: expected string or null, got ${typeof raw}`,
    );
  }
  const trimmed = raw.trim();
  if (isNatLiteral(trimmed)) {
    return null;
  }
  if (trimmed.length > maxLength) {
    return trimmed.slice(0, maxLength);
  }
  return trimmed;
}

function normalizeRequiredText(
  raw: unknown,
  fieldName: string,
  maxLength: number,
): string {
  if (typeof raw !== 'string') {
    throw new EtfBasicImportError(`Missing or invalid required ${fieldName}`);
  }
  const trimmed = raw.trim();
  if (!trimmed || isNatLiteral(trimmed)) {
    throw new EtfBasicImportError(`Required ${fieldName} must not be empty`);
  }
  if (trimmed.length > maxLength) {
    throw new EtfBasicImportError(
      `${fieldName} exceeds maximum length ${maxLength}: ${trimmed.length}`,
    );
  }
  return trimmed;
}

function normalizeOptionalMgtFee(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (isNatLiteral(trimmed)) {
      return null;
    }
    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0) {
      throw new EtfBasicImportError(`Invalid mgt_fee value: ${trimmed}`);
    }
    return parsed.toFixed(ETF_BASIC_FIELD_LIMITS.MGT_FEE_DECIMALS);
  }
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw < 0) {
      throw new EtfBasicImportError(`Invalid mgt_fee number: ${String(raw)}`);
    }
    return raw.toFixed(ETF_BASIC_FIELD_LIMITS.MGT_FEE_DECIMALS);
  }
  throw new EtfBasicImportError(`Unsupported mgt_fee type: ${typeof raw}`);
}

function deriveExchangeFromTsCode(tsCode: string): string {
  if (tsCode.endsWith(ETF_EXCHANGE_SUFFIXES.SH)) {
    return ETF_EXCHANGES.SH;
  }
  if (tsCode.endsWith(ETF_EXCHANGE_SUFFIXES.SZ)) {
    return ETF_EXCHANGES.SZ;
  }
  throw new EtfBasicImportError(
    `Cannot derive exchange from ts_code: ${tsCode}`,
  );
}

function resolveOfficialTrackingIndexCode(raw: unknown): string | null {
  if (raw === null || raw === undefined) {
    return null;
  }
  if (typeof raw !== 'string') {
    throw new EtfBasicImportError(
      `Invalid index_code type: expected string or null, got ${typeof raw}`,
    );
  }
  const trimmed = raw.trim().toUpperCase();
  if (isNatLiteral(trimmed)) {
    return null;
  }
  if (trimmed.length > ETF_BASIC_FIELD_LIMITS.TRACKING_INDEX_CODE_MAX_LEN) {
    throw new EtfBasicImportError(
      `Official index_code exceeds ${ETF_BASIC_FIELD_LIMITS.TRACKING_INDEX_CODE_MAX_LEN} chars: ${trimmed}`,
    );
  }
  return trimmed;
}

function createInitialAssetClassCounts(): Record<EtfAssetClass, number> {
  return {
    [EtfAssetClass.SECTOR_ETF]: 0,
    [EtfAssetClass.BROAD_ETF]: 0,
    [EtfAssetClass.BOND_ETF]: 0,
    [EtfAssetClass.MONEY_ETF]: 0,
    [EtfAssetClass.COMMODITY_ETF]: 0,
    [EtfAssetClass.CROSS_BORDER_ETF]: 0,
    [EtfAssetClass.OTHER_ETF]: 0,
  };
}

function createInitialThemeGroupCounts(): Record<EtfThemeGroup, number> {
  return {
    [ETF_THEME_GROUPS.SEMI_TECH]: 0,
    [ETF_THEME_GROUPS.AI_SOFTWARE]: 0,
    [ETF_THEME_GROUPS.COMM_TELECOM]: 0,
    [ETF_THEME_GROUPS.ROBOT_AUTO]: 0,
    [ETF_THEME_GROUPS.NEW_ENERGY]: 0,
    [ETF_THEME_GROUPS.BROKER_FIN]: 0,
    [ETF_THEME_GROUPS.PHARMA_HEALTH]: 0,
    [ETF_THEME_GROUPS.CONSUMER]: 0,
    [ETF_THEME_GROUPS.DEFENSE_AERO]: 0,
    [ETF_THEME_GROUPS.CYCLICAL_RESOURCE]: 0,
    [ETF_THEME_GROUPS.INFRA_UTILITY]: 0,
    [ETF_THEME_GROUPS.DIVIDEND_VALUE]: 0,
    [ETF_THEME_GROUPS.BROAD_INDEX]: 0,
    [ETF_THEME_GROUPS.CROSS_BORDER]: 0,
    [ETF_THEME_GROUPS.FIXED_INCOME]: 0,
    [ETF_THEME_GROUPS.MONEY_MARKET]: 0,
    [ETF_THEME_GROUPS.COMMODITY]: 0,
    [ETF_THEME_GROUPS.OTHER]: 0,
  };
}

/**
 * Pure domain transformation for vendor `etf_basic_data` rows.
 * Filters non-ETF and malformed codes, fails closed on duplicates or corrupt fields,
 * normalizes exchange/dates/tracking-index fallback, and classifies asset & theme groups.
 */
export function transformEtfBasicRows(
  rows: readonly EtfBasicRawRow[],
  securityIdByCode: ReadonlyMap<string, number>,
): EtfBasicTransformResult {
  let skippedInvalidCodeRows = 0;
  let skippedNonEtfRows = 0;
  let validEtfRows = 0;
  let nullListDateRows = 0;
  let fallbackTrackingIndexRows = 0;

  const seenCanonicalCodes = new Set<string>();
  const normalizedRows: NormalizedEtfMetadataRow[] = [];
  const missingSecurities: MissingEtfBasicSecurity[] = [];
  const byAssetClass = createInitialAssetClassCounts();
  const byThemeGroup = createInitialThemeGroupCounts();

  for (const row of rows) {
    const classified = classifyEtfTsCode(row.ts_code);
    if (classified.kind === ETF_TS_CODE_KINDS.INVALID) {
      skippedInvalidCodeRows += 1;
      continue;
    }
    if (classified.kind === ETF_TS_CODE_KINDS.NON_ETF) {
      skippedNonEtfRows += 1;
      continue;
    }

    if (seenCanonicalCodes.has(classified.canonicalCode)) {
      throw new EtfBasicImportError(
        `Duplicate ETF ts_code in input: ${classified.tsCode}`,
      );
    }
    seenCanonicalCodes.add(classified.canonicalCode);

    const cname = normalizeRequiredText(
      row.cname,
      ETF_BASIC_FIELD_NAMES.CNAME,
      ETF_BASIC_FIELD_LIMITS.CNAME_MAX_LEN,
    );
    const etfType = normalizeRequiredText(
      row.etf_type,
      ETF_BASIC_FIELD_NAMES.ETF_TYPE,
      ETF_BASIC_FIELD_LIMITS.ETF_TYPE_MAX_LEN,
    );
    const csname = normalizeOptionalText(
      row.csname,
      ETF_BASIC_FIELD_NAMES.CSNAME,
      ETF_BASIC_FIELD_LIMITS.CSNAME_MAX_LEN,
    );
    const setupDate = normalizeOptionalEtfDate(row.setup_date);
    const listDate = normalizeOptionalEtfDate(row.list_date);
    if (listDate === null) {
      nullListDateRows += 1;
    }

    const listStatus = normalizeOptionalText(
      row.list_status,
      ETF_BASIC_FIELD_NAMES.LIST_STATUS,
      ETF_BASIC_FIELD_LIMITS.LIST_STATUS_MAX_LEN,
    );
    const mgrName = normalizeOptionalText(
      row.mgr_name,
      ETF_BASIC_FIELD_NAMES.MGR_NAME,
      ETF_BASIC_FIELD_LIMITS.MGR_NAME_MAX_LEN,
    );
    const custodName = normalizeOptionalText(
      row.custod_name,
      ETF_BASIC_FIELD_NAMES.CUSTOD_NAME,
      ETF_BASIC_FIELD_LIMITS.CUSTOD_NAME_MAX_LEN,
    );
    const mgtFee = normalizeOptionalMgtFee(row.mgt_fee);
    const exchange = deriveExchangeFromTsCode(classified.tsCode);

    const officialIndexCode = resolveOfficialTrackingIndexCode(row.index_code);
    const officialIndexName = normalizeOptionalText(
      row.index_name,
      ETF_BASIC_FIELD_NAMES.INDEX_NAME,
      ETF_BASIC_FIELD_LIMITS.TRACKING_INDEX_NAME_MAX_LEN,
    );
    const trackingIndexName =
      officialIndexName ?? extractTrackingIndexFromCname(cname, mgrName);

    let trackingIndexCode: string | null = officialIndexCode;
    if (!trackingIndexCode && trackingIndexName) {
      trackingIndexCode =
        `${ETF_TRACKING_INDEX_NAME_PREFIX}${trackingIndexName}`.slice(
          0,
          ETF_BASIC_FIELD_LIMITS.TRACKING_INDEX_CODE_MAX_LEN,
        );
      fallbackTrackingIndexRows += 1;
    }

    const assetClass = classifyEtfAssetClass(etfType, cname);
    const themeGroup = classifyEtfThemeGroup(
      assetClass,
      trackingIndexName,
      cname,
    );

    validEtfRows += 1;
    byAssetClass[assetClass] += 1;
    byThemeGroup[themeGroup] += 1;

    const securityId = securityIdByCode.get(classified.canonicalCode);
    if (securityId === undefined) {
      missingSecurities.push({
        canonicalCode: classified.canonicalCode,
        tsCode: classified.tsCode,
        displayName: csname ?? cname,
      });
      continue;
    }

    normalizedRows.push({
      securityId,
      canonicalCode: classified.canonicalCode,
      tsCode: classified.tsCode,
      csname,
      cname,
      etfType,
      assetClass,
      trackingIndexCode,
      trackingIndexName,
      themeGroup,
      setupDate,
      listDate,
      listStatus,
      exchange,
      mgrName,
      custodName,
      mgtFee,
    });
  }

  missingSecurities.sort((a, b) =>
    a.canonicalCode.localeCompare(b.canonicalCode),
  );
  if (missingSecurities.length > 0) {
    return {
      rows: [],
      missingSecurities,
      summary: {
        inputRows: rows.length,
        validEtfRows,
        skippedInvalidCodeRows,
        skippedNonEtfRows,
        nullListDateRows,
        fallbackTrackingIndexRows,
        byAssetClass,
        byThemeGroup,
      },
    };
  }

  normalizedRows.sort((a, b) => a.canonicalCode.localeCompare(b.canonicalCode));

  return {
    rows: normalizedRows,
    missingSecurities,
    summary: {
      inputRows: rows.length,
      validEtfRows,
      skippedInvalidCodeRows,
      skippedNonEtfRows,
      nullListDateRows,
      fallbackTrackingIndexRows,
      byAssetClass,
      byThemeGroup,
    },
  };
}
