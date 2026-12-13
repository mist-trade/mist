import { SecurityType } from './enums/security-type.enum';

/**
 * A 股 ETF 基金代码 6 位前缀正则（上交所 51x/52x/53x/55x/56x/588-589，深交所 159）。
 */
export const ETF_SECURITY_PATTERN =
  /^(51\d|52\d|53\d|55\d|56\d|58[89]|159)\d{3}$/;

const SH_INDEX_SUFFIX_PATTERN = /^(?:000|880|881)\d{3}\.SH$/;
const SH_INDEX_PREFIX_PATTERN = /^SH(?:000|880|881)\d{3}$/;
const SZ_INDEX_SUFFIX_PATTERN = /^399\d{3}\.SZ$/;
const SZ_INDEX_PREFIX_PATTERN = /^SZ399\d{3}$/;
const BJ_INDEX_SUFFIX_PATTERN = /^899\d{3}\.BJ$/;
const BJ_INDEX_PREFIX_PATTERN = /^BJ899\d{3}$/;
const BARE_UNAMBIGUOUS_INDEX_PATTERN = /^(?:399|880|881|899)\d{3}$/;

const MARKET_CODE_PATTERN = 'SH|SZ|BJ';
const SUFFIXED_SECURITY_CODE_PATTERN = new RegExp(
  `^(\\d{6})\\.(${MARKET_CODE_PATTERN})$`,
);
const PREFIXED_SECURITY_CODE_PATTERN = new RegExp(
  `^(${MARKET_CODE_PATTERN})(\\d{6})$`,
);

/**
 * 提取 6 位标准证券代码（去除空白并转大写，剥离 SH/SZ/BJ 市场前缀或后缀）。
 */
export function extractSixDigitCode(code: string): string {
  const normalized = code.trim().toUpperCase();

  const suffixed = normalized.match(SUFFIXED_SECURITY_CODE_PATTERN);
  if (suffixed) {
    return suffixed[1];
  }

  const prefixed = normalized.match(PREFIXED_SECURITY_CODE_PATTERN);
  if (prefixed) {
    return prefixed[2];
  }

  return normalized;
}

/**
 * 判定标的是否为 ETF 基金 (上交所 51x/52x/53x/55x/56x/588-589, 深交所 159)。
 */
export function isEtfSecurity(code: string): boolean {
  return ETF_SECURITY_PATTERN.test(extractSixDigitCode(code));
}

/**
 * 判定标的是否为指数（唯一真源）：
 * 1. 若显式传入 `securityType === SecurityType.INDEX`，直接返回 `true`；
 * 2. 否则按严格交易所前缀/后缀及无歧义裸码判定，避免将 `000001.SZ`（平安银行）或
 *    `000688.SZ` 等深市主板股误判为指数。
 */
export function isIndexSecurity(
  symbol: string,
  securityType?: SecurityType,
): boolean {
  if (securityType === SecurityType.INDEX) {
    return true;
  }

  const normalized = symbol.trim().toUpperCase();
  if (!normalized) {
    return false;
  }

  return (
    SH_INDEX_SUFFIX_PATTERN.test(normalized) ||
    SH_INDEX_PREFIX_PATTERN.test(normalized) ||
    SZ_INDEX_SUFFIX_PATTERN.test(normalized) ||
    SZ_INDEX_PREFIX_PATTERN.test(normalized) ||
    BJ_INDEX_SUFFIX_PATTERN.test(normalized) ||
    BJ_INDEX_PREFIX_PATTERN.test(normalized) ||
    BARE_UNAMBIGUOUS_INDEX_PATTERN.test(normalized)
  );
}
