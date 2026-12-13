import {
  DataSource,
  extractSixDigitCode,
  SecuritySourceConfig,
} from '@app/shared-data';

type SecurityFormatCodeSource = {
  code: string;
  sourceConfigs?: Array<
    Pick<SecuritySourceConfig, 'source' | 'enabled' | 'formatCode'>
  > | null;
};

const MARKET_QUALIFIED_PROVIDER_SYMBOL = /^\d{6}\.(SH|SZ|BJ)$/;

export const PROVIDER_SYMBOL_PATTERN = /^(?:\d{6}\.(?:SH|SZ|BJ)|\d{5,6}\.HK)$/;

export function isProviderSymbol(value: unknown): value is string {
  return typeof value === 'string' && PROVIDER_SYMBOL_PATTERN.test(value);
}

export function normalizeSecurityCode(code: string): string {
  return extractSixDigitCode(code);
}

export function isValidSecuritySourceFormatCode(
  source: DataSource,
  formatCode: string,
): boolean {
  const providerSymbol = formatCode.trim();
  if (!providerSymbol) {
    return false;
  }
  if (source === DataSource.TDX || source === DataSource.QMT) {
    return MARKET_QUALIFIED_PROVIDER_SYMBOL.test(providerSymbol);
  }
  return true;
}

export function getSecurityFormatCode(
  security: SecurityFormatCodeSource,
  dataSource: DataSource,
): string {
  const config = security.sourceConfigs?.find(
    (sourceConfig) =>
      sourceConfig.source === dataSource && sourceConfig.enabled,
  );
  if (!config) {
    throw new Error(
      `No enabled source config for ${dataSource}; provider symbol resolution failed`,
    );
  }

  const formatCode = config.formatCode.trim();
  if (!isValidSecuritySourceFormatCode(dataSource, formatCode)) {
    throw new Error(
      `Invalid enabled ${dataSource} formatCode '${formatCode}'; provider symbol resolution failed`,
    );
  }
  return formatCode;
}
