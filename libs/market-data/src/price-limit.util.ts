import { TRADING_RULES } from '@app/constants';
import type { StrategyBar } from './strategy-bar';

export interface PriceLimits {
  readonly limitUp: number;
  readonly limitDown: number;
}

export interface OneWordLimitOptions {
  readonly toleranceRatio?: number;
  readonly effectiveTimestampMs?: number;
}

export const ETF_SECURITY_PATTERN =
  /^(51\d|52\d|53\d|55\d|56\d|58[89]|159)\d{3}$/;
export const CHINEXT_STAR_SECURITY_PATTERN = /^(30[01]|68[89])\d{3}$/;
export const STAR_ETF_SECURITY_PATTERN = /^58[89]\d{3}$/;
export const CHINEXT_STAR_ETF_NAME_PATTERN = /(科创|创业板|双创)/;
export const CHINEXT_20PCT_EFFECTIVE_MS = Date.parse(
  '2020-08-24T00:00:00+08:00',
);
export const FRONT_RATIO_ONE_WORD_LIMIT_TOLERANCE = 0.005;
export const BSE_SECURITY_PATTERN = /^(43|83|87|92)\d{4}$/;
export const ST_SECURITY_PATTERN = /ST/i;

const DEFAULT_PRICE_LIMIT_FACTOR = 100;
const ETF_PRICE_LIMIT_FACTOR = 1_000;
const PRICE_LIMIT_INPUT_SCALE = 1_000_000;
const PRICE_LIMIT_RATIO_SCALE = 10_000;
const DEFAULT_PRICE_LIMIT_DIVISOR = 100_000_000n; // 10^(6 + 4 - 2)
const ETF_PRICE_LIMIT_DIVISOR = 10_000_000n; // 10^(6 + 4 - 3)
const HALF_UP_DIVISOR = 2n;

function extractSixDigitCode(code: string): string {
  const trimmed = code.trim().toUpperCase();
  const match = trimmed.match(/^(\d{6})/);
  return match ? match[1] : trimmed;
}

/**
 * 判定标的是否为 ETF 基金 (上交所 51x/52x/53x/55x/56x/588-589, 深交所 159)
 */
export function isEtfSecurity(code: string): boolean {
  return ETF_SECURITY_PATTERN.test(extractSixDigitCode(code));
}

/**
 * 判定标的是否为创业板或科创板 (创业板 300/301, 科创板 688/689 CDR，涨跌幅 20%)
 */
export function isChiNextOrStarMarket(code: string): boolean {
  return CHINEXT_STAR_SECURITY_PATTERN.test(extractSixDigitCode(code));
}

/**
 * 判定标的是否为北交所股票 (43/83/87/92，涨跌幅 30%)
 */
export function isBseMarket(code: string): boolean {
  return BSE_SECURITY_PATTERN.test(extractSixDigitCode(code));
}

/**
 * 判定标的是否为风险警示股票 (ST / *ST，涨跌幅 5%)
 */
export function isStSecurity(codeOrName: string): boolean {
  return ST_SECURITY_PATTERN.test(codeOrName.trim());
}

/**
 * 判定标的是否为适用 20% 涨跌幅的科创板 / 创业板 ETF。
 * - 上交所 588/589 科创板 ETF 均在 2020-08-24 后上市，恒为 20%；
 * - 其余 ETF 若名称匹配 /(科创|创业板|双创)/，自 2020-08-24（含）起为 20%，此前为 10%；
 * - 未传 effectiveTimestampMs 时默认按现行 20% 口径。
 */
export function isChiNextOrStarEtf(
  securityCode: string,
  securityName?: string,
  effectiveTimestampMs?: number,
): boolean {
  if (!isEtfSecurity(securityCode)) {
    return false;
  }
  const sixDigitCode = extractSixDigitCode(securityCode);
  if (STAR_ETF_SECURITY_PATTERN.test(sixDigitCode)) {
    return true;
  }
  if (
    securityName !== undefined &&
    CHINEXT_STAR_ETF_NAME_PATTERN.test(securityName.trim())
  ) {
    return (
      effectiveTimestampMs === undefined ||
      effectiveTimestampMs >= CHINEXT_20PCT_EFFECTIVE_MS
    );
  }
  return false;
}

/**
 * 获取标的法定涨跌幅限制比例（ST 5%，主板 10%，双创板/双创ETF 20%，北交所 30%）
 */
export function getPriceLimitRatio(
  securityCode?: string,
  securityName?: string,
  effectiveTimestampMs?: number,
): number {
  if (securityName && isStSecurity(securityName)) {
    return TRADING_RULES.ST_LIMIT_RATIO;
  }
  if (securityCode) {
    if (isStSecurity(securityCode)) {
      return TRADING_RULES.ST_LIMIT_RATIO;
    }
    if (isBseMarket(securityCode)) {
      return TRADING_RULES.BSE_LIMIT_RATIO;
    }
    if (
      isChiNextOrStarMarket(securityCode) ||
      isChiNextOrStarEtf(securityCode, securityName, effectiveTimestampMs)
    ) {
      return TRADING_RULES.CHINEXT_STAR_LIMIT_RATIO;
    }
  }
  return TRADING_RULES.MAIN_BOARD_LIMIT_RATIO;
}

function roundPriceLimitHalfUp(
  prevClose: number,
  multiplier: number,
  isEtf: boolean,
): number {
  if (!Number.isFinite(prevClose) || prevClose <= 0) {
    return 0;
  }
  const prevScaled = BigInt(Math.round(prevClose * PRICE_LIMIT_INPUT_SCALE));
  const multiplierScaled = BigInt(
    Math.round(multiplier * PRICE_LIMIT_RATIO_SCALE),
  );
  const divisor = isEtf ? ETF_PRICE_LIMIT_DIVISOR : DEFAULT_PRICE_LIMIT_DIVISOR;
  const factor = isEtf ? ETF_PRICE_LIMIT_FACTOR : DEFAULT_PRICE_LIMIT_FACTOR;
  const roundedUnits =
    (prevScaled * multiplierScaled + divisor / HALF_UP_DIVISOR) / divisor;
  return Number(roundedUnits) / factor;
}

/**
 * 计算 A 股标的当日法定涨跌停价格（股票/指数四舍五入保留两位小数，ETF 保留三位小数）
 */
export function calculatePriceLimits(
  prevClose: number,
  securityCode?: string,
  securityName?: string,
  effectiveTimestampMs?: number,
): PriceLimits {
  const ratio = getPriceLimitRatio(
    securityCode,
    securityName,
    effectiveTimestampMs,
  );
  const isEtf = Boolean(securityCode && isEtfSecurity(securityCode));
  const limitUp = roundPriceLimitHalfUp(prevClose, 1 + ratio, isEtf);
  const limitDown = roundPriceLimitHalfUp(prevClose, 1 - ratio, isEtf);
  return { limitUp, limitDown };
}

function isOneWordLimitDirectionRaw(
  open: number,
  high: number,
  low: number,
  close: number,
  prevClose: number,
  isLimitUp: boolean,
  securityCode: string | undefined,
  effectiveTimestampMs: number,
  securityName?: string,
  options?: OneWordLimitOptions,
): boolean {
  const tolerance = options?.toleranceRatio ?? 0;
  if (!Number.isFinite(tolerance) || tolerance < 0) {
    throw new RangeError(
      `OneWordLimitOptions.toleranceRatio must be finite and >= 0, got ${String(options?.toleranceRatio)}`,
    );
  }
  if (!Number.isFinite(prevClose) || prevClose <= 0) return false;
  const isFourPricesEqual = open === close && high === low && open === high;
  if (!isFourPricesEqual) return false;

  const effectiveTs = options?.effectiveTimestampMs ?? effectiveTimestampMs;
  if (tolerance > 0) {
    const limitRatio = getPriceLimitRatio(
      securityCode,
      securityName,
      effectiveTs,
    );
    const barRet = (open - prevClose) / prevClose;
    return isLimitUp
      ? barRet >= limitRatio - tolerance
      : barRet <= -(limitRatio - tolerance);
  }

  const { limitUp, limitDown } = calculatePriceLimits(
    prevClose,
    securityCode,
    securityName,
    effectiveTs,
  );
  return isLimitUp ? open >= limitUp : open <= limitDown;
}

/**
 * 无对象分配判定原始 OHLC 价格是否为一字涨停板（四价合一封死涨停，流动性为 0）
 */
export function isOneWordLimitUpRaw(
  open: number,
  high: number,
  low: number,
  close: number,
  prevClose: number,
  securityCode: string | undefined,
  effectiveTimestampMs: number,
  securityName?: string,
  options?: OneWordLimitOptions,
): boolean {
  return isOneWordLimitDirectionRaw(
    open,
    high,
    low,
    close,
    prevClose,
    true,
    securityCode,
    effectiveTimestampMs,
    securityName,
    options,
  );
}

/**
 * 无对象分配判定原始 OHLC 价格是否为一字跌停板（四价合一封死跌停，流动性为 0）
 */
export function isOneWordLimitDownRaw(
  open: number,
  high: number,
  low: number,
  close: number,
  prevClose: number,
  securityCode: string | undefined,
  effectiveTimestampMs: number,
  securityName?: string,
  options?: OneWordLimitOptions,
): boolean {
  return isOneWordLimitDirectionRaw(
    open,
    high,
    low,
    close,
    prevClose,
    false,
    securityCode,
    effectiveTimestampMs,
    securityName,
    options,
  );
}

/**
 * 判定当前 Bar 是否为一字涨停板（四价合一封死涨停，流动性为 0）
 */
export function isOneWordLimitUp(
  bar: StrategyBar,
  prevClose: number,
  securityName?: string,
  options?: OneWordLimitOptions,
): boolean {
  return isOneWordLimitUpRaw(
    bar.open,
    bar.high,
    bar.low,
    bar.close,
    prevClose,
    bar.securityCode,
    options?.effectiveTimestampMs ?? bar.timestamp.getTime(),
    securityName,
    options,
  );
}

/**
 * 判定当前 Bar 是否为一字跌停板（四价合一封死跌停，流动性为 0，卖单无法脱身）
 */
export function isOneWordLimitDown(
  bar: StrategyBar,
  prevClose: number,
  securityName?: string,
  options?: OneWordLimitOptions,
): boolean {
  return isOneWordLimitDownRaw(
    bar.open,
    bar.high,
    bar.low,
    bar.close,
    prevClose,
    bar.securityCode,
    options?.effectiveTimestampMs ?? bar.timestamp.getTime(),
    securityName,
    options,
  );
}
