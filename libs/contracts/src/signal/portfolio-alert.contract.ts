/**
 * Versioned portfolio alert contract (V1, S3-C) and deterministic dedupe key builder.
 *
 * Zero-schema-change design: `PortfolioAlertPayloadV1` is embedded inside the existing
 * `strategy_signals.context_snapshot.portfolioAlert` JSON column, and its `signal_type`
 * uses fixed named constants strictly `<= 32` characters (`strategy_signals.signal_type`
 * VARCHAR(32)). Every integer `Li` monetary amount is encoded as a base-10 string so
 * BigInt precision is preserved across JSON serialization without floating-point drift.
 *
 * Pure TypeScript domain contract: zero NestJS/TypeORM/Redis/I/O dependencies.
 */
import { createHash } from 'node:crypto';
import { isRecord, isRfc3339 } from '@app/utils';
import type { AlertDeliveryGroupDescriptor } from './strategy-alert-delivery.contract';

export const PORTFOLIO_ALERT_CONTRACT_VERSION = 1 as const;
export const PORTFOLIO_ALERT_CONTEXT_KEY = 'portfolioAlert' as const;
export const PORTFOLIO_ALERT_DEDUPE_PREFIX = 'portfolio-v1' as const;
export const PORTFOLIO_ALERT_DEDUPE_V2_PREFIX = 'portfolio-v2' as const;
export const PORTFOLIO_ALERT_DEDUPE_MAX_LENGTH = 255;
export const PORTFOLIO_ALERT_SIGNAL_TYPE_MAX_LENGTH = 32;
export const DEFAULT_PORTFOLIO_ID = 'default' as const;
export const PORTFOLIO_ID_MAX_LENGTH = 64;

export const PORTFOLIO_ALERT_CATEGORY_BUY_INTENT = 'BUY_INTENT' as const;
export const PORTFOLIO_ALERT_CATEGORY_SELL_INTENT = 'SELL_INTENT' as const;
export const PORTFOLIO_ALERT_CATEGORY_RISK_EXIT = 'RISK_EXIT' as const;
export const PORTFOLIO_ALERT_CATEGORY_BUY_FILL = 'BUY_FILL' as const;
export const PORTFOLIO_ALERT_CATEGORY_SELL_FILL = 'SELL_FILL' as const;
export const PORTFOLIO_ALERT_CATEGORY_AUCTION_PREVIEW_0922 =
  'AUCTION_PREVIEW_0922' as const;

export const PORTFOLIO_ALERT_EVENT_CATEGORIES = Object.freeze([
  PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
  PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
  PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
  PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
  PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
  PORTFOLIO_ALERT_CATEGORY_AUCTION_PREVIEW_0922,
] as const);

export type PortfolioAlertEventCategory =
  (typeof PORTFOLIO_ALERT_EVENT_CATEGORIES)[number];

export const PORTFOLIO_ALERT_SIDE_BUY = 'BUY' as const;
export const PORTFOLIO_ALERT_SIDE_SELL = 'SELL' as const;
export type PortfolioAlertSide =
  | typeof PORTFOLIO_ALERT_SIDE_BUY
  | typeof PORTFOLIO_ALERT_SIDE_SELL;

export const PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN =
  'next_bar_open' as const;
export const PORTFOLIO_ALERT_EXECUTION_MODE_SAME_BAR_CLOSE =
  'same_bar_close' as const;
export const PORTFOLIO_ALERT_EXECUTION_MODES = Object.freeze([
  PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
  PORTFOLIO_ALERT_EXECUTION_MODE_SAME_BAR_CLOSE,
] as const);
export type PortfolioAlertExecutionMode =
  (typeof PORTFOLIO_ALERT_EXECUTION_MODES)[number];

export const PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION =
  'overnight_auction' as const;
export const PORTFOLIO_ALERT_SETTLEMENT_INTRADAY_EXIT =
  'intraday_exit' as const;
export const PORTFOLIO_ALERT_SETTLEMENT_INTRADAY_ENTRY =
  'intraday_entry' as const;
export const PORTFOLIO_ALERT_SETTLEMENT_INTERNAL_NETTING =
  'internal_netting' as const;
export const PORTFOLIO_ALERT_SETTLEMENT_SOURCES = Object.freeze([
  PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION,
  PORTFOLIO_ALERT_SETTLEMENT_INTRADAY_EXIT,
  PORTFOLIO_ALERT_SETTLEMENT_INTRADAY_ENTRY,
  PORTFOLIO_ALERT_SETTLEMENT_INTERNAL_NETTING,
] as const);
export type PortfolioAlertSettlementSource =
  (typeof PORTFOLIO_ALERT_SETTLEMENT_SOURCES)[number];

export const PORTFOLIO_ALERT_TICK_MARKET_CLOSE_1500 =
  'MARKET_CLOSE_1500' as const;
export const PORTFOLIO_ALERT_OVERNIGHT_GROUP_PREFIX =
  'overnight-auction' as const;

/** `strategy_signals.signal_type` named constants (each strictly `<= 32` chars). */
export const PORTFOLIO_SIGNAL_TYPE_BUY_INTENT = 'PORTFOLIO_BUY_INTENT' as const;
export const PORTFOLIO_SIGNAL_TYPE_SELL_INTENT =
  'PORTFOLIO_SELL_INTENT' as const;
export const PORTFOLIO_SIGNAL_TYPE_RISK_EXIT = 'PORTFOLIO_RISK_EXIT' as const;
export const PORTFOLIO_SIGNAL_TYPE_BUY_FILL = 'PORTFOLIO_BUY_FILL' as const;
export const PORTFOLIO_SIGNAL_TYPE_SELL_FILL = 'PORTFOLIO_SELL_FILL' as const;
export const PORTFOLIO_SIGNAL_TYPE_AUCTION_PREVIEW_0922 =
  'PORTFOLIO_AUCTION_PREVIEW_0922' as const;

export const PORTFOLIO_SIGNAL_TYPES = Object.freeze({
  [PORTFOLIO_ALERT_CATEGORY_BUY_INTENT]: PORTFOLIO_SIGNAL_TYPE_BUY_INTENT,
  [PORTFOLIO_ALERT_CATEGORY_SELL_INTENT]: PORTFOLIO_SIGNAL_TYPE_SELL_INTENT,
  [PORTFOLIO_ALERT_CATEGORY_RISK_EXIT]: PORTFOLIO_SIGNAL_TYPE_RISK_EXIT,
  [PORTFOLIO_ALERT_CATEGORY_BUY_FILL]: PORTFOLIO_SIGNAL_TYPE_BUY_FILL,
  [PORTFOLIO_ALERT_CATEGORY_SELL_FILL]: PORTFOLIO_SIGNAL_TYPE_SELL_FILL,
  [PORTFOLIO_ALERT_CATEGORY_AUCTION_PREVIEW_0922]:
    PORTFOLIO_SIGNAL_TYPE_AUCTION_PREVIEW_0922,
} as const);

export type PortfolioAlertSignalType =
  (typeof PORTFOLIO_SIGNAL_TYPES)[PortfolioAlertEventCategory];

export interface PortfolioAlertIntentPayloadV1 {
  readonly side: PortfolioAlertSide;
  readonly targetWeight?: number;
  readonly scaleCurrentPosition?: number;
  readonly referencePrice?: number;
  readonly reason?: string;
  readonly stage?: string;
  readonly urgentRiskCut?: boolean;
  readonly originPluginId?: string;
  readonly exitKind?: string;
  readonly executionMode?: PortfolioAlertExecutionMode;
  readonly estimatedShares?: number;
  readonly estimatedCapitalRatio?: number;
  readonly estimatedAmountLi?: string;
  readonly signalIndexProxy?: boolean;
}

export interface PortfolioAlertFillPayloadV1 {
  readonly side: PortfolioAlertSide;
  readonly quantity: number;
  readonly priceLi: string;
  readonly grossAmountLi: string;
  readonly feesLi: string;
  readonly netAmountLi: string;
  readonly fillTime: string;
  readonly deferred?: boolean;
  readonly originReason?: string;
  readonly executionMode?: PortfolioAlertExecutionMode;
  readonly settlementSource?: PortfolioAlertSettlementSource;
  /** 入场锚点包（EntryAnchorEnvelope）；仅 BUY_FILL/SELL_FILL 落账本 instruction 列。 */
  readonly entryAnchors?: Readonly<Record<string, unknown>>;
}

export interface PortfolioAlertRiskExitPayloadV1 {
  readonly exitKind: string;
  readonly reason: string;
  readonly urgentRiskCut: boolean;
  readonly triggerPrice?: number;
  readonly lockoutReason?: string;
}

export interface PortfolioAlertAccountSnapshotV1 {
  readonly totalPhysicalCashLi: string;
  readonly positionShares: number;
  readonly totalNavLi?: string;
  readonly tradingDay: string;
}

export interface PortfolioAlertAuctionPreviewPayloadV1 {
  readonly summary: string;
  readonly details: readonly string[];
  readonly anomalyKinds: readonly string[];
  readonly baselineShares?: number;
  readonly previewShares?: number;
  readonly baselineDirection?: string;
  readonly previewDirection?: string;
}

export interface PortfolioAlertPayloadV1 {
  readonly contractVersion: typeof PORTFOLIO_ALERT_CONTRACT_VERSION;
  readonly eventCategory: PortfolioAlertEventCategory;
  readonly securityCode: string;
  readonly period: number;
  readonly tickKind: string;
  readonly effectiveTime: string;
  readonly tradingDay: string;
  readonly strategyId: string;
  /** 组合账本归属；缺省沿用 legacy 语义（等价于 'default'）。 */
  readonly portfolioId?: string;
  readonly intent?: PortfolioAlertIntentPayloadV1;
  readonly fill?: PortfolioAlertFillPayloadV1;
  readonly riskExit?: PortfolioAlertRiskExitPayloadV1;
  readonly auctionPreview?: PortfolioAlertAuctionPreviewPayloadV1;
  readonly accountSnapshot?: PortfolioAlertAccountSnapshotV1;
}

export interface PortfolioAlertDedupeKeyInputV1 {
  readonly definitionId: number;
  readonly versionId: number;
  readonly securityId: number;
  readonly period: number;
  readonly tickKind: string;
  readonly eventCategory: PortfolioAlertEventCategory;
  readonly side: PortfolioAlertSide;
  readonly effectiveMs: number;
  /**
   * Deterministic zero-based sequence index for events sharing the same tuple
   * within one step (usually 0). MUST NOT depend on auto-increment DB IDs,
   * memory addresses, or wall-clock timestamps.
   */
  readonly ordinal?: number;
}

export interface PortfolioAlertDedupeKeyInputV2
  extends PortfolioAlertDedupeKeyInputV1 {
  readonly strategyId: string;
}

const VALID_CATEGORIES: ReadonlySet<string> = new Set(
  PORTFOLIO_ALERT_EVENT_CATEGORIES,
);
const VALID_EXECUTION_MODES: ReadonlySet<string> = new Set(
  PORTFOLIO_ALERT_EXECUTION_MODES,
);
const VALID_SETTLEMENT_SOURCES: ReadonlySet<string> = new Set(
  PORTFOLIO_ALERT_SETTLEMENT_SOURCES,
);
const GROUP_KEY_SEPARATOR = ':';
const TRADING_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const NON_NEGATIVE_INT_STRING_PATTERN = /^\d+$/;
const SIGNED_INT_STRING_PATTERN = /^-?\d+$/;
const CONTROL_OR_WHITESPACE_PATTERN = /[\u0000-\u001f\u007f\s:]/;
const CONTROL_OR_WHITESPACE_NO_COLON_PATTERN = /[\u0000-\u001f\u007f\s]/;
const HASH_ALGORITHM = 'sha256';
const HASH_HEX_LENGTH = 16;
const HASH_PREFIX = 'h_';
const DEFAULT_ORDINAL = 0;

function isPositiveSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function isNonNegativeSafeInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isNonNegativeFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonEmptyTrimmedString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isValidRfc3339(value: unknown): value is string {
  return isRfc3339(value);
}

function isValidTradingDay(value: unknown): value is string {
  return typeof value === 'string' && TRADING_DAY_PATTERN.test(value);
}

function isValidSide(value: unknown): value is PortfolioAlertSide {
  return (
    value === PORTFOLIO_ALERT_SIDE_BUY || value === PORTFOLIO_ALERT_SIDE_SELL
  );
}

function isValidCategory(value: unknown): value is PortfolioAlertEventCategory {
  return typeof value === 'string' && VALID_CATEGORIES.has(value);
}

function isValidExecutionMode(
  value: unknown,
): value is PortfolioAlertExecutionMode {
  return typeof value === 'string' && VALID_EXECUTION_MODES.has(value);
}

function isValidSettlementSource(
  value: unknown,
): value is PortfolioAlertSettlementSource {
  return typeof value === 'string' && VALID_SETTLEMENT_SOURCES.has(value);
}

function isValidNonNegativeLiString(value: unknown): value is string {
  return (
    typeof value === 'string' && NON_NEGATIVE_INT_STRING_PATTERN.test(value)
  );
}

function isValidPositiveLiString(value: unknown): value is string {
  return isValidNonNegativeLiString(value) && BigInt(value) > 0n;
}

function isValidSignedLiString(value: unknown): value is string {
  return typeof value === 'string' && SIGNED_INT_STRING_PATTERN.test(value);
}

const PLAIN_JSON_MAX_DEPTH = 16;

/**
 * 严格纯 JSON 校验：拒绝 Date/Map/Set/RegExp/类实例、undefined、NaN/±Infinity
 * 及超深嵌套。`fill.entryAnchors` 跨进程落 JSON 列，必须是可无损 round-trip 的值。
 */
function isPlainJsonValue(value: unknown, depth = 0): boolean {
  if (depth > PLAIN_JSON_MAX_DEPTH) {
    return false;
  }
  if (
    value === null ||
    typeof value === 'string' ||
    typeof value === 'boolean'
  ) {
    return true;
  }
  if (typeof value === 'number') {
    return Number.isFinite(value);
  }
  if (Array.isArray(value)) {
    return value.every((item) => isPlainJsonValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      return false;
    }
    return Object.values(value as Record<string, unknown>).every((item) =>
      isPlainJsonValue(item, depth + 1),
    );
  }
  return false;
}

function decodeIntent(raw: unknown): PortfolioAlertIntentPayloadV1 | null {
  if (!isRecord(raw) || !isValidSide(raw.side)) {
    return null;
  }
  if (
    raw.targetWeight !== undefined &&
    !isNonNegativeFiniteNumber(raw.targetWeight)
  ) {
    return null;
  }
  if (
    raw.scaleCurrentPosition !== undefined &&
    !isNonNegativeFiniteNumber(raw.scaleCurrentPosition)
  ) {
    return null;
  }
  if (
    raw.referencePrice !== undefined &&
    !isNonNegativeFiniteNumber(raw.referencePrice)
  ) {
    return null;
  }
  if (raw.reason !== undefined && typeof raw.reason !== 'string') {
    return null;
  }
  if (raw.stage !== undefined && typeof raw.stage !== 'string') {
    return null;
  }
  if (
    raw.urgentRiskCut !== undefined &&
    typeof raw.urgentRiskCut !== 'boolean'
  ) {
    return null;
  }
  if (
    raw.originPluginId !== undefined &&
    typeof raw.originPluginId !== 'string'
  ) {
    return null;
  }
  if (raw.exitKind !== undefined && typeof raw.exitKind !== 'string') {
    return null;
  }
  if (
    raw.executionMode !== undefined &&
    !isValidExecutionMode(raw.executionMode)
  ) {
    return null;
  }
  if (
    raw.estimatedShares !== undefined &&
    !isNonNegativeSafeInt(raw.estimatedShares)
  ) {
    return null;
  }
  if (
    raw.estimatedCapitalRatio !== undefined &&
    !isNonNegativeFiniteNumber(raw.estimatedCapitalRatio)
  ) {
    return null;
  }
  if (
    raw.estimatedAmountLi !== undefined &&
    !isValidNonNegativeLiString(raw.estimatedAmountLi)
  ) {
    return null;
  }
  if (
    raw.signalIndexProxy !== undefined &&
    typeof raw.signalIndexProxy !== 'boolean'
  ) {
    return null;
  }

  return Object.freeze({
    side: raw.side,
    ...(raw.targetWeight !== undefined
      ? { targetWeight: raw.targetWeight }
      : {}),
    ...(raw.scaleCurrentPosition !== undefined
      ? { scaleCurrentPosition: raw.scaleCurrentPosition }
      : {}),
    ...(raw.referencePrice !== undefined
      ? { referencePrice: raw.referencePrice }
      : {}),
    ...(raw.reason !== undefined ? { reason: raw.reason } : {}),
    ...(raw.stage !== undefined ? { stage: raw.stage } : {}),
    ...(raw.urgentRiskCut !== undefined
      ? { urgentRiskCut: raw.urgentRiskCut }
      : {}),
    ...(raw.originPluginId !== undefined
      ? { originPluginId: raw.originPluginId }
      : {}),
    ...(raw.exitKind !== undefined ? { exitKind: raw.exitKind } : {}),
    ...(raw.executionMode !== undefined
      ? { executionMode: raw.executionMode }
      : {}),
    ...(raw.estimatedShares !== undefined
      ? { estimatedShares: raw.estimatedShares }
      : {}),
    ...(raw.estimatedCapitalRatio !== undefined
      ? { estimatedCapitalRatio: raw.estimatedCapitalRatio }
      : {}),
    ...(raw.estimatedAmountLi !== undefined
      ? { estimatedAmountLi: raw.estimatedAmountLi }
      : {}),
    ...(raw.signalIndexProxy !== undefined
      ? { signalIndexProxy: raw.signalIndexProxy }
      : {}),
  });
}

function decodeFill(raw: unknown): PortfolioAlertFillPayloadV1 | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    !isValidSide(raw.side) ||
    !isPositiveSafeInt(raw.quantity) ||
    !isValidPositiveLiString(raw.priceLi) ||
    !isValidNonNegativeLiString(raw.grossAmountLi) ||
    !isValidNonNegativeLiString(raw.feesLi) ||
    !isValidSignedLiString(raw.netAmountLi) ||
    !isValidRfc3339(raw.fillTime)
  ) {
    return null;
  }
  if (raw.deferred !== undefined && typeof raw.deferred !== 'boolean') {
    return null;
  }
  if (raw.originReason !== undefined && typeof raw.originReason !== 'string') {
    return null;
  }
  if (
    raw.executionMode !== undefined &&
    !isValidExecutionMode(raw.executionMode)
  ) {
    return null;
  }
  if (
    raw.settlementSource !== undefined &&
    !isValidSettlementSource(raw.settlementSource)
  ) {
    return null;
  }

  let entryAnchors: Readonly<Record<string, unknown>> | undefined;
  if (raw.entryAnchors !== undefined) {
    // isRecord 已排除 null/数组/原始值；isPlainJsonValue 内部校验原型链与递归值。
    if (!isRecord(raw.entryAnchors) || !isPlainJsonValue(raw.entryAnchors)) {
      return null;
    }
    entryAnchors = raw.entryAnchors;
  }

  return Object.freeze({
    side: raw.side,
    quantity: raw.quantity,
    priceLi: raw.priceLi,
    grossAmountLi: raw.grossAmountLi,
    feesLi: raw.feesLi,
    netAmountLi: raw.netAmountLi,
    fillTime: raw.fillTime,
    ...(raw.deferred !== undefined ? { deferred: raw.deferred } : {}),
    ...(raw.originReason !== undefined
      ? { originReason: raw.originReason }
      : {}),
    ...(raw.executionMode !== undefined
      ? { executionMode: raw.executionMode }
      : {}),
    ...(raw.settlementSource !== undefined
      ? { settlementSource: raw.settlementSource }
      : {}),
    ...(entryAnchors !== undefined ? { entryAnchors } : {}),
  });
}

function decodeRiskExit(raw: unknown): PortfolioAlertRiskExitPayloadV1 | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    !isNonEmptyTrimmedString(raw.exitKind) ||
    !isNonEmptyTrimmedString(raw.reason) ||
    typeof raw.urgentRiskCut !== 'boolean'
  ) {
    return null;
  }
  if (
    raw.triggerPrice !== undefined &&
    !isNonNegativeFiniteNumber(raw.triggerPrice)
  ) {
    return null;
  }
  if (
    raw.lockoutReason !== undefined &&
    typeof raw.lockoutReason !== 'string'
  ) {
    return null;
  }

  return Object.freeze({
    exitKind: raw.exitKind.trim(),
    reason: raw.reason.trim(),
    urgentRiskCut: raw.urgentRiskCut,
    ...(raw.triggerPrice !== undefined
      ? { triggerPrice: raw.triggerPrice }
      : {}),
    ...(raw.lockoutReason !== undefined
      ? { lockoutReason: raw.lockoutReason }
      : {}),
  });
}

function decodeAuctionPreview(
  raw: unknown,
): PortfolioAlertAuctionPreviewPayloadV1 | null {
  if (
    !isRecord(raw) ||
    !isNonEmptyTrimmedString(raw.summary) ||
    !Array.isArray(raw.details) ||
    !raw.details.every((d) => typeof d === 'string') ||
    !Array.isArray(raw.anomalyKinds) ||
    !raw.anomalyKinds.every((k) => typeof k === 'string')
  ) {
    return null;
  }
  if (
    raw.baselineShares !== undefined &&
    !isNonNegativeSafeInt(raw.baselineShares)
  ) {
    return null;
  }
  if (
    raw.previewShares !== undefined &&
    !isNonNegativeSafeInt(raw.previewShares)
  ) {
    return null;
  }
  if (
    raw.baselineDirection !== undefined &&
    typeof raw.baselineDirection !== 'string'
  ) {
    return null;
  }
  if (
    raw.previewDirection !== undefined &&
    typeof raw.previewDirection !== 'string'
  ) {
    return null;
  }
  return Object.freeze({
    summary: raw.summary.trim(),
    details: Object.freeze([...raw.details]),
    anomalyKinds: Object.freeze([...raw.anomalyKinds]),
    ...(raw.baselineShares !== undefined
      ? { baselineShares: raw.baselineShares }
      : {}),
    ...(raw.previewShares !== undefined
      ? { previewShares: raw.previewShares }
      : {}),
    ...(raw.baselineDirection !== undefined
      ? { baselineDirection: raw.baselineDirection }
      : {}),
    ...(raw.previewDirection !== undefined
      ? { previewDirection: raw.previewDirection }
      : {}),
  });
}

function decodeAccountSnapshot(
  raw: unknown,
): PortfolioAlertAccountSnapshotV1 | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    !isValidSignedLiString(raw.totalPhysicalCashLi) ||
    !isNonNegativeSafeInt(raw.positionShares) ||
    !isValidTradingDay(raw.tradingDay)
  ) {
    return null;
  }
  if (raw.totalNavLi !== undefined && !isValidSignedLiString(raw.totalNavLi)) {
    return null;
  }

  return Object.freeze({
    totalPhysicalCashLi: raw.totalPhysicalCashLi,
    positionShares: raw.positionShares,
    ...(raw.totalNavLi !== undefined ? { totalNavLi: raw.totalNavLi } : {}),
    tradingDay: raw.tradingDay,
  });
}

export function portfolioSignalTypeForCategory(
  category: PortfolioAlertEventCategory,
): PortfolioAlertSignalType {
  return PORTFOLIO_SIGNAL_TYPES[category];
}

export function isPortfolioFillCategory(
  category: PortfolioAlertEventCategory,
): boolean {
  return (
    category === PORTFOLIO_ALERT_CATEGORY_BUY_FILL ||
    category === PORTFOLIO_ALERT_CATEGORY_SELL_FILL
  );
}

/**
 * 判断组合载荷是否为 T 日 15:00 收盘后生成的“次日 09:25 集合竞价预推指令”。
 */
export function isOvernightAuctionIntentPayload(
  payload: PortfolioAlertPayloadV1,
): boolean {
  return (
    payload.tickKind === PORTFOLIO_ALERT_TICK_MARKET_CLOSE_1500 &&
    (payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_BUY_INTENT ||
      payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_SELL_INTENT) &&
    payload.intent?.executionMode ===
      PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN
  );
}

/**
 * 判断组合载荷是否为次日 09:35 等隔夜批次结算成交回执（Bark 需降噪静默，仅飞书留痕/记账）。
 */
export function isOvernightAuctionSettlementFillPayload(
  payload: PortfolioAlertPayloadV1,
): boolean {
  return (
    isPortfolioFillCategory(payload.eventCategory) &&
    payload.fill?.settlementSource ===
      PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION
  );
}

/**
 * 判断组合载荷是否为内部净额轧差结算回执（零外部规费、跨策略内部划转）。
 */
export function isInternalNettingFillPayload(
  payload: PortfolioAlertPayloadV1,
): boolean {
  return (
    isPortfolioFillCategory(payload.eventCategory) &&
    payload.fill?.settlementSource ===
      PORTFOLIO_ALERT_SETTLEMENT_INTERNAL_NETTING
  );
}

/**
 * 构造 T 日 15:00 收盘隔夜调仓批次的跨标的统一投递分组键。
 */
export function buildOvernightAuctionGroupKey(
  definitionId: number,
  effectiveMs: number,
): string {
  return [
    PORTFOLIO_ALERT_OVERNIGHT_GROUP_PREFIX,
    definitionId,
    effectiveMs,
  ].join(GROUP_KEY_SEPARATOR);
}

/**
 * 按组合账本 `portfolioId` 构造隔夜调仓批次的跨 definitionId / 跨标的统一投递分组键。
 */
export function buildOvernightAuctionPortfolioGroupKey(
  portfolioId: string,
  effectiveMs: number,
): string {
  if (!isNonEmptyTrimmedString(portfolioId)) {
    throw new TypeError('portfolioId must be a non-empty string');
  }
  const normalizedPortfolioId = portfolioId.trim();
  if (CONTROL_OR_WHITESPACE_NO_COLON_PATTERN.test(normalizedPortfolioId)) {
    throw new TypeError(
      'portfolioId must not contain whitespace or control characters',
    );
  }
  return [
    PORTFOLIO_ALERT_OVERNIGHT_GROUP_PREFIX,
    'portfolio',
    normalizedPortfolioId,
    effectiveMs,
  ].join(GROUP_KEY_SEPARATOR);
}

/**
 * 为跨标的聚合分组挑选确定性代表 `securityId`：优先取 `BUY_INTENT`（按最小 securityId），
 * 无买单时取最小 `securityId`。
 */
export function pickRepresentativePortfolioSecurityId(
  members: readonly {
    readonly securityId: number;
    readonly eventCategory?: PortfolioAlertEventCategory;
  }[],
): number {
  let minBuySecurityId: number | null = null;
  let minAnySecurityId = members[0].securityId;
  for (const member of members) {
    if (member.securityId < minAnySecurityId) {
      minAnySecurityId = member.securityId;
    }
    if (
      member.eventCategory === PORTFOLIO_ALERT_CATEGORY_BUY_INTENT &&
      (minBuySecurityId === null || member.securityId < minBuySecurityId)
    ) {
      minBuySecurityId = member.securityId;
    }
  }
  return minBuySecurityId ?? minAnySecurityId;
}

export interface OvernightAuctionGroupableItem<T> {
  readonly item: T;
  readonly definitionId: number;
  readonly securityId: number;
  readonly regularGroupKey: string;
  readonly effectiveTime: Date;
  readonly tradingDay: string;
  readonly portfolioAlertRaw: unknown;
}

export interface AlertDeliveryBatchGroup<T> {
  readonly groupKey: string;
  readonly isOvernightAuction: boolean;
  readonly descriptor: AlertDeliveryGroupDescriptor;
  readonly members: readonly T[];
}

const DAILY_PERIOD_MINUTES = 1440;
const INTRADAY_EXIT_GROUP_PREFIX = 'intraday-exit' as const;
const INTRADAY_REBALANCE_GROUP_PREFIX = 'intraday-rebalance' as const;
const OVERNIGHT_FILL_GROUP_PREFIX = 'overnight-fill' as const;

/**
 * 构造次日 09:25 隔夜竞价结算回执的跨标的统一投递分组键（严格不与 `internal_netting` 混组）。
 */
export function buildOvernightAuctionFillGroupKey(
  portfolioId: string,
  effectiveMs: number,
): string {
  if (!isNonEmptyTrimmedString(portfolioId)) {
    throw new TypeError('portfolioId must be a non-empty string');
  }
  const normalizedPortfolioId = portfolioId.trim();
  if (CONTROL_OR_WHITESPACE_NO_COLON_PATTERN.test(normalizedPortfolioId)) {
    throw new TypeError(
      'portfolioId must not contain whitespace or control characters',
    );
  }
  return [OVERNIGHT_FILL_GROUP_PREFIX, normalizedPortfolioId, effectiveMs].join(
    GROUP_KEY_SEPARATOR,
  );
}

/** 判断组合载荷是否为盘中紧急风控止损（5m/盘中 `URGENT_RISK_CUT`）。 */
export function isIntradayUrgentRiskCutPayload(
  payload: PortfolioAlertPayloadV1,
): boolean {
  return (
    payload.tickKind !== PORTFOLIO_ALERT_TICK_MARKET_CLOSE_1500 &&
    payload.period < DAILY_PERIOD_MINUTES &&
    (payload.riskExit?.urgentRiskCut === true ||
      payload.intent?.urgentRiskCut === true)
  );
}

/** 统一跨标的隔夜竞价 / 盘中组合调仓 / 盘中止损聚合同推分组纯函数（V2）。 */
export function groupAlertDeliveriesWithOvernightAuction<T>(
  items: readonly OvernightAuctionGroupableItem<T>[],
): readonly AlertDeliveryBatchGroup<T>[] {
  const buckets = new Map<
    string,
    {
      isOvernightAuction: boolean;
      minDistinct: number;
      effectiveTimeIso: string;
      tradingDay: string;
      entries: OvernightAuctionGroupableItem<T>[];
      pairs: Array<{
        securityId: number;
        eventCategory?: PortfolioAlertEventCategory;
      }>;
    }
  >();
  const regularMap = new Map<
    string,
    { descriptor: AlertDeliveryGroupDescriptor; members: T[] }
  >();
  const pushRegular = (e: OvernightAuctionGroupableItem<T>): void => {
    const g = regularMap.get(e.regularGroupKey) ?? {
      descriptor: {
        securityId: e.securityId,
        effectiveTime: e.effectiveTime.toISOString(),
        tradingDay: e.tradingDay,
      },
      members: [],
    };
    regularMap.set(e.regularGroupKey, g);
    g.members.push(e.item);
  };

  for (const e of items) {
    const decoded = decodePortfolioAlertPayloadV1(e.portfolioAlertRaw);
    const portfolioId = decoded?.portfolioId ?? DEFAULT_PORTFOLIO_ID;
    const isOvernight =
      decoded !== null && isOvernightAuctionIntentPayload(decoded);
    const isOvernightFill =
      decoded !== null &&
      !isOvernight &&
      isOvernightAuctionSettlementFillPayload(decoded);
    const isExit =
      decoded !== null &&
      !isOvernight &&
      !isOvernightFill &&
      isIntradayUrgentRiskCutPayload(decoded);
    const isRebalance =
      decoded !== null &&
      !isOvernight &&
      !isOvernightFill &&
      !isExit &&
      (decoded.eventCategory === PORTFOLIO_ALERT_CATEGORY_BUY_INTENT ||
        decoded.eventCategory === PORTFOLIO_ALERT_CATEGORY_SELL_INTENT);

    if (
      decoded === null ||
      (!isOvernight && !isOvernightFill && !isExit && !isRebalance)
    ) {
      pushRegular(e);
      continue;
    }
    const key = isOvernight
      ? decoded.portfolioId !== undefined
        ? buildOvernightAuctionPortfolioGroupKey(
            decoded.portfolioId,
            e.effectiveTime.getTime(),
          )
        : buildOvernightAuctionGroupKey(
            e.definitionId,
            e.effectiveTime.getTime(),
          )
      : isOvernightFill
        ? buildOvernightAuctionFillGroupKey(
            portfolioId,
            e.effectiveTime.getTime(),
          )
        : `${isExit ? INTRADAY_EXIT_GROUP_PREFIX : INTRADAY_REBALANCE_GROUP_PREFIX}:${portfolioId}:${e.effectiveTime.getTime()}`;
    const bucket = buckets.get(key) ?? {
      isOvernightAuction: isOvernight,
      minDistinct: isRebalance ? 2 : 1,
      effectiveTimeIso: e.effectiveTime.toISOString(),
      tradingDay: e.tradingDay,
      entries: [],
      pairs: [],
    };
    buckets.set(key, bucket);
    bucket.entries.push(e);
    bucket.pairs.push({
      securityId: e.securityId,
      eventCategory: decoded.eventCategory,
    });
  }

  const grouped: AlertDeliveryBatchGroup<T>[] = [];
  for (const [groupKey, b] of buckets) {
    if (
      b.minDistinct > 1 &&
      new Set(b.pairs.map((p) => p.securityId)).size < b.minDistinct
    ) {
      b.entries.forEach(pushRegular);
      continue;
    }
    grouped.push({
      groupKey,
      isOvernightAuction: b.isOvernightAuction,
      descriptor: {
        securityId: pickRepresentativePortfolioSecurityId(b.pairs),
        effectiveTime: b.effectiveTimeIso,
        tradingDay: b.tradingDay,
      },
      members: b.entries.map((entry) => entry.item),
    });
  }

  return [
    ...grouped,
    ...[...regularMap].map(([groupKey, g]) => ({
      groupKey,
      isOvernightAuction: false,
      descriptor: g.descriptor,
      members: g.members,
    })),
  ];
}

export function isPortfolioRiskPriorityPayload(
  payload: PortfolioAlertPayloadV1,
): boolean {
  return (
    payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_RISK_EXIT ||
    payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_AUCTION_PREVIEW_0922 ||
    payload.riskExit?.urgentRiskCut === true ||
    payload.intent?.urgentRiskCut === true
  );
}

/**
 * Pure validator/decoder for `PortfolioAlertPayloadV1`.
 * Returns `null` (never throws) when missing or invalid so callers fail closed.
 */
export function decodePortfolioAlertPayloadV1(
  raw: unknown,
): PortfolioAlertPayloadV1 | null {
  if (!isRecord(raw)) {
    return null;
  }
  if (
    raw.contractVersion !== PORTFOLIO_ALERT_CONTRACT_VERSION ||
    !isValidCategory(raw.eventCategory) ||
    !isNonEmptyTrimmedString(raw.securityCode) ||
    !isPositiveSafeInt(raw.period) ||
    !isNonEmptyTrimmedString(raw.tickKind) ||
    !isValidRfc3339(raw.effectiveTime) ||
    !isValidTradingDay(raw.tradingDay) ||
    !isNonEmptyTrimmedString(raw.strategyId)
  ) {
    return null;
  }
  if (
    raw.portfolioId !== undefined &&
    (!isNonEmptyTrimmedString(raw.portfolioId) ||
      raw.portfolioId.trim().length > PORTFOLIO_ID_MAX_LENGTH)
  ) {
    return null;
  }

  let intent: PortfolioAlertIntentPayloadV1 | undefined;
  if (raw.intent !== undefined) {
    const decoded = decodeIntent(raw.intent);
    if (!decoded) {
      return null;
    }
    intent = decoded;
  }

  let fill: PortfolioAlertFillPayloadV1 | undefined;
  if (raw.fill !== undefined) {
    const decoded = decodeFill(raw.fill);
    if (!decoded) {
      return null;
    }
    fill = decoded;
  }

  let riskExit: PortfolioAlertRiskExitPayloadV1 | undefined;
  if (raw.riskExit !== undefined) {
    const decoded = decodeRiskExit(raw.riskExit);
    if (!decoded) {
      return null;
    }
    riskExit = decoded;
  }

  let auctionPreview: PortfolioAlertAuctionPreviewPayloadV1 | undefined;
  if (raw.auctionPreview !== undefined) {
    const decoded = decodeAuctionPreview(raw.auctionPreview);
    if (!decoded) {
      return null;
    }
    auctionPreview = decoded;
  }

  let accountSnapshot: PortfolioAlertAccountSnapshotV1 | undefined;
  if (raw.accountSnapshot !== undefined) {
    const decoded = decodeAccountSnapshot(raw.accountSnapshot);
    if (!decoded) {
      return null;
    }
    accountSnapshot = decoded;
  }

  switch (raw.eventCategory) {
    case PORTFOLIO_ALERT_CATEGORY_BUY_INTENT:
      if (!intent || intent.side !== PORTFOLIO_ALERT_SIDE_BUY) {
        return null;
      }
      break;
    case PORTFOLIO_ALERT_CATEGORY_SELL_INTENT:
      if (!intent || intent.side !== PORTFOLIO_ALERT_SIDE_SELL) {
        return null;
      }
      break;
    case PORTFOLIO_ALERT_CATEGORY_RISK_EXIT:
      if (!riskExit) {
        return null;
      }
      break;
    case PORTFOLIO_ALERT_CATEGORY_BUY_FILL:
      if (!fill || fill.side !== PORTFOLIO_ALERT_SIDE_BUY) {
        return null;
      }
      break;
    case PORTFOLIO_ALERT_CATEGORY_SELL_FILL:
      if (!fill || fill.side !== PORTFOLIO_ALERT_SIDE_SELL) {
        return null;
      }
      break;
    case PORTFOLIO_ALERT_CATEGORY_AUCTION_PREVIEW_0922:
      if (!auctionPreview) {
        return null;
      }
      break;
  }

  return Object.freeze({
    contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
    eventCategory: raw.eventCategory,
    securityCode: raw.securityCode.trim(),
    period: raw.period,
    tickKind: raw.tickKind.trim(),
    effectiveTime: raw.effectiveTime,
    tradingDay: raw.tradingDay,
    strategyId: raw.strategyId.trim(),
    ...(raw.portfolioId !== undefined
      ? { portfolioId: raw.portfolioId.trim() }
      : {}),
    ...(intent !== undefined ? { intent } : {}),
    ...(fill !== undefined ? { fill } : {}),
    ...(riskExit !== undefined ? { riskExit } : {}),
    ...(auctionPreview !== undefined ? { auctionPreview } : {}),
    ...(accountSnapshot !== undefined ? { accountSnapshot } : {}),
  });
}

/**
 * Deterministic, restart-invariant `strategy_alert_events.dedupe_key` builder
 * (strictly `<= 255` characters):
 * `portfolio-v1:{definitionId}:{versionId}:{securityId}:{period}:{tickKind}:{eventCategory}:{side}:{effectiveMs}:{ordinal}`
 *
 * `ordinal` MUST be a deterministic zero-based sequence index for same-tick,
 * same-security events (usually 0) and MUST NEVER derive from DB auto-increment
 * IDs, memory addresses, or wall-clock time.
 */
export function buildPortfolioAlertDedupeKeyV1(
  input: PortfolioAlertDedupeKeyInputV1,
): string {
  if (!isPositiveSafeInt(input.definitionId)) {
    throw new TypeError('definitionId must be a positive safe integer');
  }
  if (!isPositiveSafeInt(input.versionId)) {
    throw new TypeError('versionId must be a positive safe integer');
  }
  if (!isPositiveSafeInt(input.securityId)) {
    throw new TypeError('securityId must be a positive safe integer');
  }
  if (!isPositiveSafeInt(input.period)) {
    throw new TypeError('period must be a positive safe integer');
  }
  if (!isNonEmptyTrimmedString(input.tickKind)) {
    throw new TypeError('tickKind must be a non-empty string');
  }
  const normalizedTickKind = input.tickKind.trim();
  if (CONTROL_OR_WHITESPACE_PATTERN.test(normalizedTickKind)) {
    throw new TypeError(
      'tickKind must not contain whitespace, colons, or control characters',
    );
  }
  if (!isValidCategory(input.eventCategory)) {
    throw new TypeError(
      'eventCategory must be a valid portfolio alert category',
    );
  }
  if (!isValidSide(input.side)) {
    throw new TypeError('side must be BUY or SELL');
  }
  if (
    typeof input.effectiveMs !== 'number' ||
    !Number.isSafeInteger(input.effectiveMs)
  ) {
    throw new TypeError('effectiveMs must be a safe integer epoch ms');
  }
  const ordinal = input.ordinal ?? DEFAULT_ORDINAL;
  if (!isNonNegativeSafeInt(ordinal)) {
    throw new TypeError('ordinal must be a non-negative safe integer');
  }

  const formatKey = (tickKindSegment: string): string =>
    [
      PORTFOLIO_ALERT_DEDUPE_PREFIX,
      input.definitionId,
      input.versionId,
      input.securityId,
      input.period,
      tickKindSegment,
      input.eventCategory,
      input.side,
      input.effectiveMs,
      ordinal,
    ].join(':');

  const rawKey = formatKey(normalizedTickKind);
  if (rawKey.length <= PORTFOLIO_ALERT_DEDUPE_MAX_LENGTH) {
    return rawKey;
  }

  const hashedTickKind = `${HASH_PREFIX}${createHash(HASH_ALGORITHM)
    .update(normalizedTickKind)
    .digest('hex')
    .slice(0, HASH_HEX_LENGTH)}`;
  return formatKey(hashedTickKind);
}

/**
 * Deterministic, restart-invariant V2 `strategy_alert_events.dedupe_key` builder
 * (strictly `<= 255` characters), adding `strategyId` to disambiguate multi-strategy
 * portfolios sharing one `definitionId`:
 * `portfolio-v2:{definitionId}:{versionId}:{securityId}:{period}:{tickKind}:{strategyId}:{eventCategory}:{side}:{effectiveMs}:{ordinal}`
 */
export function buildPortfolioAlertDedupeKeyV2(
  input: PortfolioAlertDedupeKeyInputV2,
): string {
  if (!isPositiveSafeInt(input.definitionId)) {
    throw new TypeError('definitionId must be a positive safe integer');
  }
  if (!isPositiveSafeInt(input.versionId)) {
    throw new TypeError('versionId must be a positive safe integer');
  }
  if (!isPositiveSafeInt(input.securityId)) {
    throw new TypeError('securityId must be a positive safe integer');
  }
  if (!isPositiveSafeInt(input.period)) {
    throw new TypeError('period must be a positive safe integer');
  }
  if (!isNonEmptyTrimmedString(input.tickKind)) {
    throw new TypeError('tickKind must be a non-empty string');
  }
  const normalizedTickKind = input.tickKind.trim();
  if (CONTROL_OR_WHITESPACE_PATTERN.test(normalizedTickKind)) {
    throw new TypeError(
      'tickKind must not contain whitespace, colons, or control characters',
    );
  }
  if (!isNonEmptyTrimmedString(input.strategyId)) {
    throw new TypeError('strategyId must be a non-empty string');
  }
  const normalizedStrategyId = input.strategyId.trim();
  if (CONTROL_OR_WHITESPACE_NO_COLON_PATTERN.test(normalizedStrategyId)) {
    throw new TypeError(
      'strategyId must not contain whitespace or control characters',
    );
  }
  if (!isValidCategory(input.eventCategory)) {
    throw new TypeError(
      'eventCategory must be a valid portfolio alert category',
    );
  }
  if (!isValidSide(input.side)) {
    throw new TypeError('side must be BUY or SELL');
  }
  if (
    typeof input.effectiveMs !== 'number' ||
    !Number.isSafeInteger(input.effectiveMs)
  ) {
    throw new TypeError('effectiveMs must be a safe integer epoch ms');
  }
  const ordinal = input.ordinal ?? DEFAULT_ORDINAL;
  if (!isNonNegativeSafeInt(ordinal)) {
    throw new TypeError('ordinal must be a non-negative safe integer');
  }

  const hashSegment = (value: string): string =>
    `${HASH_PREFIX}${createHash(HASH_ALGORITHM)
      .update(value)
      .digest('hex')
      .slice(0, HASH_HEX_LENGTH)}`;

  const escapedStrategyId = normalizedStrategyId
    .replaceAll('%', '%25')
    .replaceAll(':', '%3A');

  const formatKey = (
    tickKindSegment: string,
    strategyIdSegment: string,
  ): string =>
    [
      PORTFOLIO_ALERT_DEDUPE_V2_PREFIX,
      input.definitionId,
      input.versionId,
      input.securityId,
      input.period,
      tickKindSegment,
      strategyIdSegment,
      input.eventCategory,
      input.side,
      input.effectiveMs,
      ordinal,
    ].join(':');

  const rawKey = formatKey(normalizedTickKind, escapedStrategyId);
  if (rawKey.length <= PORTFOLIO_ALERT_DEDUPE_MAX_LENGTH) {
    return rawKey;
  }

  const hashedStrategyKey = formatKey(
    normalizedTickKind,
    hashSegment(normalizedStrategyId),
  );
  if (hashedStrategyKey.length <= PORTFOLIO_ALERT_DEDUPE_MAX_LENGTH) {
    return hashedStrategyKey;
  }

  return formatKey(
    hashSegment(normalizedTickKind),
    hashSegment(normalizedStrategyId),
  );
}
