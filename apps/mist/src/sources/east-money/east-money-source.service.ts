import { Injectable, Logger } from '@nestjs/common';
import { normalizeExternalDecimalText } from '@app/decimal';
import { ConfigService } from '@nestjs/config';
import {
  ISourceFetcher,
  KFetchParams,
  KData,
} from '../source-fetcher.interface';
import { EfExtension, EfMinuteVo, EfDailyVo } from './types';
import { AxiosInstance } from 'axios';
import { UtilsService } from '@app/utils';
import { PeriodMappingService } from '../services';
import {
  DataSource,
  Period,
  K,
  KExtensionEf,
  Security,
} from '@app/shared-data';
import { DataSource as TypeOrmDataSource } from 'typeorm';
import { parseISO } from 'date-fns';
import { formatInTimeZone } from 'date-fns-tz';
import { ASIA_SHANGHAI_TIMEZONE } from '@app/timezone';
import { DATASOURCE_HTTP_TIMEOUT_MS } from '../constants';
import { saveBaseK, upsertExtensionInBatches } from '../k-save.helper';

const MARKET_TIME_ZONE = ASIA_SHANGHAI_TIMEZONE;

// TypeORM .orUpdate() expects DATABASE column names, not entity property names.
// amplitude keeps its property name (no DB rename); the rest map to snake_case.
const EF_EXTENSION_CONFLICT_COLUMNS = ['k_id'];
const EF_EXTENSION_UPSERT_COLUMNS = [
  'amplitude',
  'change_pct',
  'change_amt',
  'turnover_rate',
  'volume_count',
  'inner_volume',
  'outer_volume',
  'prev_close',
  'prev_open',
];

@Injectable()
export class EastMoneySource implements ISourceFetcher {
  private readonly axios: AxiosInstance;
  private readonly logger = new Logger(EastMoneySource.name);

  constructor(
    private readonly utilsService: UtilsService,
    private readonly periodMappingService: PeriodMappingService,
    private readonly typeOrmDataSource: TypeOrmDataSource,
    private readonly configService: ConfigService,
  ) {
    this.axios = this.utilsService.createAxiosInstance({
      baseURL:
        this.configService.get<string>('AKTOOLS_BASE_URL') ||
        'http://127.0.0.1:8080',
      timeout: DATASOURCE_HTTP_TIMEOUT_MS,
    });
  }

  async fetchK(params: KFetchParams): Promise<KData[]> {
    const { code, formatCode, period, startDate, endDate } = params;

    if (period === Period.DAY) {
      return this.fetchDaily(formatCode, startDate, endDate, period);
    }

    return this.fetchPeriod(code, period, startDate, endDate);
  }

  /**
   * 分钟级K线数据 - 使用 index_zh_a_hist_min_em 接口
   */
  private async fetchPeriod(
    code: string,
    period: Period,
    startDate: Date,
    endDate: Date,
  ): Promise<KData[]> {
    const periodFormat = this.periodMappingService.toSourceFormat(
      period,
      DataSource.EAST_MONEY,
    );

    const response = await this.axios.get<EfMinuteVo[]>(
      '/api/public/index_zh_a_hist_min_em',
      {
        params: {
          symbol: code,
          period: periodFormat,
          start_date: formatInTimeZone(
            startDate,
            MARKET_TIME_ZONE,
            'yyyy-MM-dd HH:mm:ss',
          ),
          end_date: formatInTimeZone(
            endDate,
            MARKET_TIME_ZONE,
            'yyyy-MM-dd HH:mm:ss',
          ),
        },
      },
    );

    if (!response.data || !Array.isArray(response.data)) {
      this.logger.error(
        `Invalid response from East Money period API: ${JSON.stringify(response.data)}`,
      );
      throw new Error(
        `Invalid response from East Money period API: ${JSON.stringify(response.data)}`,
      );
    }

    return response.data.map((item): KData => {
      const timestamp = parseISO(item['时间']);
      const open = Number(item['开盘']);
      const high = Number(item['最高']);
      const low = Number(item['最低']);
      const close = Number(item['收盘']);
      const volume = normalizeEastMoneyQuantity(item['成交量'], 'volume');
      // EastMoney missing-value semantics are outside this change; preserve
      // its existing zero-filled persistence behavior while adapting the type.
      const amount =
        normalizeEastMoneyQuantity(item['成交额'] ?? null, 'amount') ?? '0';

      // Only create extensions when at least one field is present
      const extAmplitude = item['振幅'] ?? undefined;
      const extChangePct = item['涨跌幅'] ?? undefined;
      const extChangeAmt = item['涨跌额'] ?? undefined;
      const extTurnoverRate = item['换手率'] ?? undefined;

      const extensions =
        extAmplitude != null ||
        extChangePct != null ||
        extChangeAmt != null ||
        extTurnoverRate != null
          ? {
              amplitude: extAmplitude,
              changePct: extChangePct,
              changeAmt: extChangeAmt,
              turnoverRate: extTurnoverRate,
            }
          : undefined;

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
    });
  }

  /**
   * 日线K线数据 - 使用 stock_zh_index_daily_em 接口
   */
  private async fetchDaily(
    code: string,
    startDate: Date,
    endDate: Date,
    period: Period,
  ): Promise<KData[]> {
    const response = await this.axios.get<EfDailyVo[]>(
      '/api/public/stock_zh_index_daily_em',
      {
        params: {
          symbol: code,
          start_date: formatInTimeZone(startDate, MARKET_TIME_ZONE, 'yyyyMMdd'),
          end_date: formatInTimeZone(endDate, MARKET_TIME_ZONE, 'yyyyMMdd'),
        },
      },
    );

    if (!response.data || !Array.isArray(response.data)) {
      this.logger.error(
        `Invalid response from East Money daily API: ${JSON.stringify(response.data)}`,
      );
      throw new Error(
        `Invalid response from East Money daily API: ${JSON.stringify(response.data)}`,
      );
    }

    return response.data.map(
      (item): KData => ({
        timestamp: parseISO(item.date + 'T00:00:00Z'),
        open: Number(item.open),
        high: Number(item.high),
        low: Number(item.low),
        close: Number(item.close),
        volume: normalizeEastMoneyQuantity(item.volume, 'volume'),
        amount:
          normalizeEastMoneyQuantity(item.amount ?? null, 'amount') ?? '0',
        period,
      }),
    );
  }

  async saveK(
    data: KData[],
    security: Security,
    period: Period,
  ): Promise<void> {
    if (data.length === 0) return;

    await this.typeOrmDataSource.transaction(async (manager) => {
      const savedKByTimestamp = await saveBaseK(
        manager,
        data,
        security,
        DataSource.EAST_MONEY,
        period,
      );

      // Only save extensions for items that have them (minute-level data)
      const extensions = data
        .map((d) => ({
          k: savedKByTimestamp.get(d.timestamp.getTime()),
          ext: d.extensions as EfExtension | undefined,
        }))
        .filter(
          (item): item is { k: K; ext: EfExtension } =>
            item.k != null && item.ext != null,
        )
        .map(({ k, ext }) =>
          manager.create(KExtensionEf, {
            k,
            kId: k.id,
            amplitude: ext.amplitude ?? 0,
            changePct: ext.changePct ?? 0,
            changeAmt: ext.changeAmt ?? 0,
            turnoverRate: ext.turnoverRate ?? 0,
            volumeCount: this.toNullableBigInt(ext.volumeCount),
            innerVolume: this.toNullableBigInt(ext.innerVolume),
            outerVolume: this.toNullableBigInt(ext.outerVolume),
          }),
        );

      if (extensions.length > 0) {
        const extensionValues = extensions.map((extension) => ({
          kId: extension.kId,
          amplitude: extension.amplitude,
          changePct: extension.changePct,
          changeAmt: extension.changeAmt,
          turnoverRate: extension.turnoverRate,
          volumeCount: extension.volumeCount,
          innerVolume: extension.innerVolume,
          outerVolume: extension.outerVolume,
          prevClose: extension.prevClose,
          prevOpen: extension.prevOpen,
        }));

        await upsertExtensionInBatches(
          manager,
          KExtensionEf,
          extensionValues,
          EF_EXTENSION_UPSERT_COLUMNS,
          EF_EXTENSION_CONFLICT_COLUMNS,
        );
      }
    });
  }

  isSupportedPeriod(period: Period): boolean {
    return this.periodMappingService.isSupported(period, DataSource.EAST_MONEY);
  }

  private toNullableBigInt(value: number | undefined): bigint | null {
    return value == null ? null : BigInt(Math.round(value));
  }
}

function normalizeEastMoneyQuantity(
  value: number | string | null,
  fieldName: 'volume' | 'amount',
): string | null {
  if (value === null) return null;
  if (typeof value === 'string') {
    return normalizeExternalDecimalText(value);
  }
  if (!Number.isFinite(value)) return null;
  if (value < 0 || Object.is(value, -0)) {
    throw new TypeError(`EastMoney ${fieldName} must be non-negative`);
  }

  // EastMoney exposes JSON numbers. This provider-owned adapter preserves the
  // observable value only; it does not claim to recover pre-JSON precision.
  return normalizeExternalDecimalText(value.toString());
}
