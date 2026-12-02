import { Injectable, HttpException, HttpStatus } from '@nestjs/common';
import { normalizeExternalDecimalText } from '@app/decimal';
import { ConfigService } from '@nestjs/config';
import { AxiosInstance } from 'axios';
import { parseISO } from 'date-fns';
import { formatInTimeZone } from 'date-fns-tz';
import { DataSource as TypeOrmDataSource } from 'typeorm';
import { UtilsService, isRecord, toErrorMessage } from '@app/utils';
import { PeriodMappingService } from '../services';
import {
  DataSource,
  K,
  KExtensionQmt,
  Period,
  Security,
} from '@app/shared-data';
import { DATASOURCE_HTTP_TIMEOUT_MS } from '../constants';
import {
  ISourceFetcher,
  KFetchParams,
  QmtExtension,
} from '../source-fetcher.interface';
import { saveBaseK, upsertExtensionInBatches } from '../k-save.helper';
import { normalizeQmtVolume } from '../k-quantity-normalization';
import { ASIA_SHANGHAI_TIMEZONE } from '@app/timezone';
import {
  QmtBarsResponseData,
  QmtEnvelope,
  QmtFieldColumn,
  QmtResponse,
  QmtSymbolMarketData,
} from './types';

const MARKET_TIME_ZONE = ASIA_SHANGHAI_TIMEZONE;
export const QMT_CANONICAL_DIVIDEND_TYPE = 'front_ratio';
export const QMT_PRE_CLOSE_BATCH_SIZE = 50;
const QMT_BARS_QUERY_PATH = '/v1/bars/query';
const QMT_ONE_MIN_REFRESH_CHUNK_DAYS = 30;
const QMT_INTRADAY_REFRESH_CHUNK_DAYS = 180;
const QMT_DAY_DATE_PATTERN = 'yyyy-MM-dd';
const MILLISECONDS_PER_DAY = 86_400_000;
const QMT_EXTENSION_CONFLICT_COLUMNS = ['k_id'];

export interface QmtPreCloseQueryParams {
  readonly code: string;
  readonly formatCode: string;
  readonly previousTradingDay: Date;
  readonly targetDate: Date;
}

export interface QmtPreCloseBatchQueryParams {
  readonly formatCodes: readonly string[];
  readonly previousTradingDay: Date;
  readonly targetDate: Date;
  readonly batchSize?: number;
}

export type QmtBatchPreCloseEntry =
  | { readonly ok: true; readonly preClose: number | null }
  | { readonly ok: false; readonly error: string };

export interface QmtRefreshFrontRatioParams {
  readonly security: Security;
  readonly formatCode: string;
  readonly period: Period;
  readonly startDate: Date;
  readonly endDate: Date;
}

const QMT_DEFAULT_FIELDS = [
  'open',
  'high',
  'low',
  'close',
  'volume',
  'amount',
  'time',
  'stime',
  'preClose',
  'openInterest',
  'suspendFlag',
  'settle',
  'settlementPrice',
  'settelementPrice',
];

// TypeORM .orUpdate() expects DATABASE column names, not entity property names.
const QMT_EXTENSION_UPSERT_COLUMNS = [
  'pre_close',
  'suspend_flag',
  'open_interest',
  'settle',
];

@Injectable()
export class QmtSource implements ISourceFetcher<QmtResponse> {
  private readonly axios: AxiosInstance;
  private readonly baseUrl: string;

  constructor(
    private readonly configService: ConfigService,
    private readonly utilsService: UtilsService,
    private readonly periodMappingService: PeriodMappingService,
    private readonly typeOrmDataSource: TypeOrmDataSource,
  ) {
    this.baseUrl =
      this.configService.get<string>('QMT_BASE_URL') || 'http://127.0.0.1:9002';
    this.axios = this.utilsService.createAxiosInstance({
      baseURL: this.baseUrl,
      timeout: DATASOURCE_HTTP_TIMEOUT_MS,
    });
  }

  async fetchK(params: KFetchParams): Promise<QmtResponse[]> {
    const { formatCode, period, startDate, endDate } = params;
    const nativePeriod = this.periodMappingService.toSourceFormat(
      period,
      DataSource.QMT,
    );

    try {
      const response = await this.axios.post<QmtEnvelope<QmtBarsResponseData>>(
        QMT_BARS_QUERY_PATH,
        {
          fields: QMT_DEFAULT_FIELDS,
          stock_list: [formatCode],
          period: nativePeriod,
          start_time: this.formatRequestTime(startDate, period),
          end_time: this.formatRequestTime(endDate, period),
          count: -1,
          dividend_type: QMT_CANONICAL_DIVIDEND_TYPE,
          fill_data: false,
          include_raw: false,
        },
      );
      const envelope = response.data;

      if (!envelope?.ok) {
        this.throwEnvelopeError(envelope, 'QMT bars query failed');
      }
      if (!envelope.data?.marketData) {
        throw new HttpException(
          'Invalid normalized QMT bars response',
          HttpStatus.BAD_GATEWAY,
        );
      }

      const symbolData = envelope.data.marketData[formatCode];
      if (!symbolData) {
        return [];
      }

      return this.mapSymbolMarketData(formatCode, symbolData, period);
    } catch (error) {
      if (error instanceof HttpException) {
        throw error;
      }
      throw new HttpException(
        `Failed to fetch QMT data: ${toErrorMessage(error)}`,
        HttpStatus.BAD_GATEWAY,
        { cause: error },
      );
    }
  }

  async saveK(
    data: QmtResponse[],
    security: Security,
    period: Period,
  ): Promise<void> {
    if (data.length === 0) return;

    await this.typeOrmDataSource.transaction(async (manager) => {
      const savedKByTimestamp = await saveBaseK(
        manager,
        data,
        security,
        DataSource.QMT,
        period,
      );

      const extensions = data
        .map((d) => {
          const k = savedKByTimestamp.get(d.timestamp.getTime());
          if (!k) return null;

          return manager.create(KExtensionQmt, {
            ...this.buildExtensionPayload(k, d.extensions),
            kId: k.id,
          });
        })
        .filter((extension): extension is KExtensionQmt => extension != null);

      if (extensions.length === 0) {
        return;
      }

      const extensionValues = extensions.map((extension) => ({
        kId: extension.kId,
        preClose: extension.preClose,
        openInterest: extension.openInterest,
        suspendFlag: extension.suspendFlag,
        settle: extension.settle,
      }));

      await upsertExtensionInBatches(
        manager,
        KExtensionQmt,
        extensionValues,
        QMT_EXTENSION_UPSERT_COLUMNS,
        QMT_EXTENSION_CONFLICT_COLUMNS,
      );
    });
  }

  async fetchPreClose(params: QmtPreCloseQueryParams): Promise<number | null> {
    const bars = await this.fetchK({
      code: params.code,
      formatCode: params.formatCode,
      period: Period.DAY,
      startDate: params.previousTradingDay,
      endDate: params.targetDate,
    });

    const targetDateStr = formatInTimeZone(
      params.targetDate,
      MARKET_TIME_ZONE,
      QMT_DAY_DATE_PATTERN,
    );
    const prevDateStr = formatInTimeZone(
      params.previousTradingDay,
      MARKET_TIME_ZONE,
      QMT_DAY_DATE_PATTERN,
    );

    return this.resolvePreCloseFromBars(bars, targetDateStr, prevDateStr);
  }

  async fetchPreCloseBatch(
    params: QmtPreCloseBatchQueryParams,
  ): Promise<Map<string, QmtBatchPreCloseEntry>> {
    const results = new Map<string, QmtBatchPreCloseEntry>();
    const uniqueCodes = Array.from(new Set(params.formatCodes));
    if (uniqueCodes.length === 0) {
      return results;
    }

    const batchSize = Math.max(1, params.batchSize ?? QMT_PRE_CLOSE_BATCH_SIZE);
    const nativePeriod = this.periodMappingService.toSourceFormat(
      Period.DAY,
      DataSource.QMT,
    );
    const startTime = this.formatRequestTime(
      params.previousTradingDay,
      Period.DAY,
    );
    const endTime = this.formatRequestTime(params.targetDate, Period.DAY);
    const targetDateStr = formatInTimeZone(
      params.targetDate,
      MARKET_TIME_ZONE,
      QMT_DAY_DATE_PATTERN,
    );
    const prevDateStr = formatInTimeZone(
      params.previousTradingDay,
      MARKET_TIME_ZONE,
      QMT_DAY_DATE_PATTERN,
    );

    for (let offset = 0; offset < uniqueCodes.length; offset += batchSize) {
      const chunk = uniqueCodes.slice(offset, offset + batchSize);
      try {
        const response = await this.axios.post<
          QmtEnvelope<QmtBarsResponseData>
        >(QMT_BARS_QUERY_PATH, {
          fields: QMT_DEFAULT_FIELDS,
          stock_list: chunk,
          period: nativePeriod,
          start_time: startTime,
          end_time: endTime,
          count: -1,
          dividend_type: QMT_CANONICAL_DIVIDEND_TYPE,
          fill_data: false,
          include_raw: false,
        });
        const envelope = response.data;
        if (!envelope?.ok) {
          this.throwEnvelopeError(envelope, 'QMT batch pre-close query failed');
        }
        const marketData = envelope.data?.marketData;
        if (!marketData) {
          throw new HttpException(
            'Invalid normalized QMT bars response',
            HttpStatus.BAD_GATEWAY,
          );
        }

        for (const formatCode of chunk) {
          const symbolData = marketData[formatCode];
          if (!symbolData) {
            results.set(formatCode, { ok: true, preClose: null });
            continue;
          }
          try {
            const bars = this.mapSymbolMarketData(
              formatCode,
              symbolData,
              Period.DAY,
            );
            const preClose = this.resolvePreCloseFromBars(
              bars,
              targetDateStr,
              prevDateStr,
            );
            results.set(formatCode, { ok: true, preClose });
          } catch (symbolError) {
            results.set(formatCode, {
              ok: false,
              error: toErrorMessage(symbolError),
            });
          }
        }
      } catch (chunkError) {
        const message = toErrorMessage(chunkError);
        for (const formatCode of chunk) {
          results.set(formatCode, { ok: false, error: message });
        }
      }
    }

    return results;
  }

  private resolvePreCloseFromBars(
    bars: readonly QmtResponse[],
    targetDateStr: string,
    prevDateStr: string,
  ): number | null {
    const todayBar = bars.find(
      (bar) =>
        formatInTimeZone(
          bar.timestamp,
          MARKET_TIME_ZONE,
          QMT_DAY_DATE_PATTERN,
        ) === targetDateStr,
    );
    const todayPreClose = todayBar?.extensions?.preClose;
    if (
      todayPreClose != null &&
      Number.isFinite(todayPreClose) &&
      todayPreClose > 0
    ) {
      return todayPreClose;
    }

    const prevBar = bars.find(
      (bar) =>
        formatInTimeZone(
          bar.timestamp,
          MARKET_TIME_ZONE,
          QMT_DAY_DATE_PATTERN,
        ) === prevDateStr,
    );
    if (
      prevBar != null &&
      Number.isFinite(prevBar.close) &&
      prevBar.close > 0
    ) {
      return prevBar.close;
    }

    return null;
  }

  async refreshHistoricalFrontRatio(
    params: QmtRefreshFrontRatioParams,
  ): Promise<number> {
    if (!this.isSupportedPeriod(params.period)) {
      throw new HttpException(
        `Unsupported QMT period: ${params.period}`,
        HttpStatus.BAD_REQUEST,
      );
    }

    if (params.startDate.getTime() > params.endDate.getTime()) {
      return 0;
    }

    const windows = this.buildRefreshWindows(
      params.period,
      params.startDate,
      params.endDate,
    );
    let totalSavedBars = 0;

    for (const window of windows) {
      const bars = await this.fetchK({
        code: params.security.code,
        formatCode: params.formatCode,
        period: params.period,
        startDate: window.startDate,
        endDate: window.endDate,
      });
      if (bars.length > 0) {
        await this.saveK(bars, params.security, params.period);
        totalSavedBars += bars.length;
      }
    }

    return totalSavedBars;
  }

  private buildRefreshWindows(
    period: Period,
    startDate: Date,
    endDate: Date,
  ): Array<{ startDate: Date; endDate: Date }> {
    if (period >= Period.DAY) {
      return [{ startDate, endDate }];
    }

    const chunkDays =
      period === Period.ONE_MIN
        ? QMT_ONE_MIN_REFRESH_CHUNK_DAYS
        : QMT_INTRADAY_REFRESH_CHUNK_DAYS;
    const windowMs = chunkDays * MILLISECONDS_PER_DAY;
    const windows: Array<{ startDate: Date; endDate: Date }> = [];
    let cursorMs = startDate.getTime();
    const endMs = endDate.getTime();

    while (cursorMs <= endMs) {
      const chunkEndMs = Math.min(endMs, cursorMs + windowMs - 1);
      windows.push({
        startDate: new Date(cursorMs),
        endDate: new Date(chunkEndMs),
      });
      cursorMs = chunkEndMs + 1;
    }

    return windows;
  }

  isSupportedPeriod(period: Period): boolean {
    return this.periodMappingService.isSupported(period, DataSource.QMT);
  }

  private formatRequestTime(date: Date, period: Period): string {
    const pattern = period < Period.DAY ? 'yyyyMMddHHmmss' : 'yyyyMMdd';
    return formatInTimeZone(date, MARKET_TIME_ZONE, pattern);
  }

  private mapSymbolMarketData(
    providerSymbol: string,
    symbolData: QmtSymbolMarketData,
    period: Period,
  ): QmtResponse[] {
    return this.getRowKeys(symbolData)
      .map((rowKey) => this.mapRow(providerSymbol, symbolData, rowKey, period))
      .sort(
        (left, right) => left.timestamp.getTime() - right.timestamp.getTime(),
      );
  }

  private mapRow(
    providerSymbol: string,
    symbolData: QmtSymbolMarketData,
    rowKey: string,
    period: Period,
  ): QmtResponse {
    const open = this.readNumber(symbolData, ['open'], rowKey);
    const high = this.readNumber(symbolData, ['high'], rowKey);
    const low = this.readNumber(symbolData, ['low'], rowKey);
    const close = this.readNumber(symbolData, ['close'], rowKey);
    const volume = normalizeQmtVolume(
      this.readDecimal(symbolData, ['volume'], rowKey, 'volume'),
    );

    if (open == null || high == null || low == null || close == null) {
      const invalidFields = [
        ...(open == null ? ['open'] : []),
        ...(high == null ? ['high'] : []),
        ...(low == null ? ['low'] : []),
        ...(close == null ? ['close'] : []),
      ];
      throw new HttpException(
        `QMT_INVALID_REQUIRED_OHLC: symbol=${providerSymbol} rowKey=${rowKey} invalidFields=${invalidFields.join(',')}`,
        HttpStatus.BAD_GATEWAY,
      );
    }

    const rawTimestamp =
      this.readValue(symbolData, ['stime', 'time'], rowKey) ?? rowKey;
    const timestamp = this.parseQmtTimestamp(rawTimestamp);
    const amount = this.readDecimal(symbolData, ['amount'], rowKey, 'amount');
    const extensions = this.buildMappedExtension(symbolData, rowKey);

    return {
      timestamp,
      open,
      high,
      low,
      close,
      volume,
      amount,
      period,
      extensions,
    };
  }

  private buildMappedExtension(
    symbolData: QmtSymbolMarketData,
    rowKey: string,
  ): QmtExtension {
    const extension: QmtExtension = {};
    this.assignNumber(extension, 'preClose', symbolData, ['preClose'], rowKey);
    this.assignNumber(
      extension,
      'openInterest',
      symbolData,
      ['openInterest'],
      rowKey,
    );
    this.assignNumber(
      extension,
      'suspendFlag',
      symbolData,
      ['suspendFlag'],
      rowKey,
    );
    this.assignNumber(
      extension,
      'settle',
      symbolData,
      ['settle', 'settlementPrice', 'settelementPrice'],
      rowKey,
    );
    return extension;
  }

  private assignNumber(
    extension: QmtExtension,
    field: keyof Pick<
      QmtExtension,
      'preClose' | 'openInterest' | 'suspendFlag' | 'settle'
    >,
    symbolData: QmtSymbolMarketData,
    aliases: string[],
    rowKey: string,
  ): void {
    const value = this.readNumber(symbolData, aliases, rowKey);
    if (value != null) {
      extension[field] = value;
    }
  }

  private getRowKeys(symbolData: QmtSymbolMarketData): string[] {
    const keys = new Set<string>();
    for (const field of [
      'open',
      'high',
      'low',
      'close',
      'volume',
      'amount',
      'time',
      'stime',
    ]) {
      const column = symbolData[field];
      if (Array.isArray(column)) {
        column.forEach((_, index) => keys.add(String(index)));
      } else if (isRecord(column)) {
        Object.keys(column).forEach((key) => keys.add(key));
      }
    }
    return Array.from(keys);
  }

  private readNumber(
    symbolData: QmtSymbolMarketData,
    aliases: string[],
    rowKey: string,
  ): number | null {
    const value = this.readValue(symbolData, aliases, rowKey);
    if (value == null || value === '') {
      return null;
    }
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : null;
  }

  private readDecimal(
    symbolData: QmtSymbolMarketData,
    aliases: string[],
    rowKey: string,
    fieldName: 'volume' | 'amount',
  ): string | null {
    const value = this.readValue(symbolData, aliases, rowKey);
    if (value == null) {
      return null;
    }
    if (typeof value !== 'string') {
      throw new TypeError(
        `QMT historical ${fieldName} must be a decimal string`,
      );
    }
    return normalizeExternalDecimalText(value);
  }

  private readValue(
    symbolData: QmtSymbolMarketData,
    aliases: string[],
    rowKey: string,
  ): unknown {
    for (const alias of aliases) {
      const column = symbolData[alias];
      const value = this.readColumnValue(column, rowKey);
      if (value != null) {
        return value;
      }
    }
    return undefined;
  }

  private readColumnValue(column: QmtFieldColumn, rowKey: string): unknown {
    if (Array.isArray(column)) {
      return column[Number(rowKey)];
    }
    if (isRecord(column)) {
      return column[rowKey];
    }
    return undefined;
  }

  private parseQmtTimestamp(value: unknown): Date {
    const text = String(value ?? '').trim();
    if (/^\d{8}$/.test(text)) {
      return parseISO(
        `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}T00:00:00+08:00`,
      );
    }
    if (/^\d{14}$/.test(text)) {
      return parseISO(
        `${text.slice(0, 4)}-${text.slice(4, 6)}-${text.slice(6, 8)}T${text.slice(8, 10)}:${text.slice(10, 12)}:${text.slice(12, 14)}+08:00`,
      );
    }
    if (/^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(text)) {
      return parseISO(text.replace(' ', 'T') + '+08:00');
    }
    if (/^\d{13}$/.test(text)) {
      return new Date(Number(text));
    }
    return parseISO(text);
  }

  private buildExtensionPayload(
    k: K,
    ext: QmtExtension | undefined,
  ): Partial<KExtensionQmt> {
    return {
      k,
      preClose: ext?.preClose ?? null,
      suspendFlag: ext?.suspendFlag ?? null,
      openInterest: ext?.openInterest ?? null,
      settle: ext?.settle ?? null,
    };
  }

  private throwEnvelopeError(
    envelope: QmtEnvelope<unknown> | undefined,
    fallbackMessage: string,
  ): never {
    const code = envelope?.error?.code || 'QMT_HTTP_ERROR';
    const message = envelope?.error?.message || fallbackMessage;
    throw new HttpException(`${code}: ${message}`, HttpStatus.BAD_GATEWAY);
  }
}
