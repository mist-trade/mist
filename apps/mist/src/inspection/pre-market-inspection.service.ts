import { createHmac } from 'node:crypto';
import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, Between, Not } from 'typeorm';
import {
  DataSource,
  K,
  Period,
  RealtimeSubscriptionAssignment,
  Security,
  SecuritySourceConfig,
  SecurityStatus,
  SecurityType,
} from '@app/shared-data';
import { isValidSecuritySourceFormatCode, toErrorMessage } from '@app/utils';
import { TimezoneService } from '@app/timezone';

import { QmtSource } from '../sources/qmt/qmt-source.service';
import {
  BEIJING_DATE_SUFFIX,
  DIVIDEND_FEISHU_TITLES,
  DIVIDEND_INSPECTION_CONFIG,
  DIVIDEND_INSPECTION_STATUS,
  DIVIDEND_SKIP_REASONS,
  INSPECTION_STATUS,
  PRE_MARKET_INSPECTION_CONFIG,
} from './pre-market-inspection.constants';

export interface DimensionCheckResult {
  readonly passed: boolean;
  readonly summary: string;
  readonly details?: string[];
  readonly remediation?: string[];
}

export interface PreMarketInspectionReport {
  readonly targetDate: string;
  readonly overallStatus:
    | typeof INSPECTION_STATUS.PASSED
    | typeof INSPECTION_STATUS.FAILED;
  readonly dimensions: {
    readonly datasource: DimensionCheckResult;
    readonly klines: DimensionCheckResult;
    readonly subscription: DimensionCheckResult;
    readonly realtime: DimensionCheckResult;
    readonly infrastructure: DimensionCheckResult;
    readonly pipelineSwitches: DimensionCheckResult;
  };
  readonly sentToFeishu: boolean;
}

export type DividendInspectionStatus =
  (typeof DIVIDEND_INSPECTION_STATUS)[keyof typeof DIVIDEND_INSPECTION_STATUS];

export interface DividendRefreshItem {
  readonly code: string;
  readonly formatCode: string;
  readonly mysqlPrevClose: number;
  readonly providerPreClose: number;
  readonly relativeDeviation: number;
  readonly refreshedPeriods: readonly Period[];
  readonly refreshedBars: number;
}

export interface DividendSkippedItem {
  readonly code: string;
  readonly reason: string;
}

export interface DividendFailureItem {
  readonly code: string;
  readonly formatCode: string;
  readonly error: string;
}

export interface DividendInspectionReport {
  readonly targetDate: string;
  readonly previousTradingDay: string | null;
  readonly status: DividendInspectionStatus;
  readonly checkedCount: number;
  readonly refreshed: readonly DividendRefreshItem[];
  readonly skipped: readonly DividendSkippedItem[];
  readonly failed: readonly DividendFailureItem[];
  readonly sentToFeishu: boolean;
}

const REQUIRED_INTRADAY_PERIODS: Period[] = [
  Period.DAY,
  Period.ONE_MIN,
  Period.FIVE_MIN,
  Period.THIRTY_MIN,
];

const DIVIDEND_ENV_KEYS = Object.freeze({
  QMT_BASE_URL: 'QMT_BASE_URL',
  OO_ALERT_FEISHU_WEBHOOK: 'OO_ALERT_FEISHU_WEBHOOK',
  NOTIFICATION_FEISHU_WEBHOOK: 'NOTIFICATION_FEISHU_WEBHOOK',
  OO_ALERT_FEISHU_SECRET: 'OO_ALERT_FEISHU_SECRET',
  NOTIFICATION_FEISHU_SECRET: 'NOTIFICATION_FEISHU_SECRET',
} as const);

const DIVIDEND_QUERY_CONSTANTS = Object.freeze({
  SECURITY_RELATION: 'security',
  BRIDGE_FIELD: 'bridge',
  READY_FIELD: 'ready',
  K_ALIAS: 'k',
  SELECT_SECURITY_ID: 'k.securityId',
  SECURITY_ID_ALIAS: 'securityId',
  SELECT_CLOSE: 'k.close',
  CLOSE_ALIAS: 'close',
  SELECT_TIMESTAMP: 'k.timestamp',
  SELECT_PERIOD: 'k.period',
  PERIOD_ALIAS: 'period',
  SELECT_MIN_TS: 'MIN(k.timestamp)',
  MIN_TS_ALIAS: 'minTimestamp',
  WHERE_SECURITY_ID: 'k.securityId = :securityId',
  WHERE_SECURITY_ID_IN: 'k.securityId IN (:...securityIds)',
  WHERE_SOURCE: 'k.source = :source',
  WHERE_PERIOD: 'k.period = :period',
  WHERE_TIMESTAMP_BETWEEN: 'k.timestamp BETWEEN :start AND :end',
  ORDER_ASC: 'ASC',
  ORDER_DESC: 'DESC',
  SQL_DATETIME_PATTERN: /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}(?:\.\d+)?$/,
  ISO_TIME_SEPARATOR: 'T',
  BEIJING_OFFSET: '+08:00',
  FEISHU_TEXT_TAG: 'text',
  BRIDGE_NOT_READY_REASON: 'bridge.ready=false',
  UNKNOWN_REASON: 'unknown',
  EMPTY_PERIODS_LABEL: '无',
  PERIOD_JOIN_SEPARATOR: ', ',
} as const);

type HealthProbeSnapshot =
  | {
      readonly ok: true;
      readonly status: number;
      readonly body: Record<string, unknown>;
    }
  | {
      readonly ok: false;
      readonly status?: number;
      readonly error: string;
    };

type HealthProbeCache = Map<string, Promise<HealthProbeSnapshot>>;

interface DividendCandidate {
  readonly security: Security;
  readonly code: string;
  readonly formatCode: string;
}

interface DividendRefreshTarget extends DividendCandidate {
  readonly mysqlPrevClose: number;
  readonly providerPreClose: number;
  readonly relativeDeviation: number;
}

async function runWithConcurrencyLimit<T>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T) => Promise<void>,
): Promise<void> {
  if (items.length === 0) {
    return;
  }
  const workerCount = Math.min(Math.max(1, concurrency), items.length);
  let nextIndex = 0;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIndex < items.length) {
        const current = items[nextIndex];
        nextIndex += 1;
        await worker(current);
      }
    }),
  );
}

@Injectable()
export class PreMarketInspectionService {
  private readonly logger = new Logger(PreMarketInspectionService.name);

  constructor(
    @InjectRepository(K)
    private readonly kRepo: Repository<K>,
    @InjectRepository(Security)
    private readonly securityRepo: Repository<Security>,
    @InjectRepository(RealtimeSubscriptionAssignment)
    private readonly assignmentRepo: Repository<RealtimeSubscriptionAssignment>,
    private readonly timezoneService: TimezoneService,
    private readonly configService: ConfigService,
    @InjectRepository(SecuritySourceConfig)
    private readonly securitySourceConfigRepo: Repository<SecuritySourceConfig>,
    private readonly qmtSource: QmtSource,
  ) {}

  /**
   * Main entrypoint for 09:00 pre-market ex-dividend inspection & front_ratio refresh.
   */
  async runDividendCheck(now?: Date): Promise<DividendInspectionReport> {
    const checkTime = now ?? this.timezoneService.getCurrentBeijingTime();
    const targetDate = this.timezoneService.formatDate(checkTime);
    const previousTradingDay =
      await this.timezoneService.resolvePreviousTradingDay(checkTime);

    if (!previousTradingDay) {
      this.logger.log(
        `[DividendInspection] event=skipped_no_prev_trading_day targetDate=${targetDate}`,
      );
      return {
        targetDate,
        previousTradingDay: null,
        status: DIVIDEND_INSPECTION_STATUS.SKIPPED_NO_PREVIOUS_TRADING_DAY,
        checkedCount: 0,
        refreshed: [],
        skipped: [],
        failed: [],
        sentToFeishu: false,
      };
    }

    const prevDateStr = this.timezoneService.formatDate(previousTradingDay);
    const qmtHealth = await this.probeQmtHealthReady();
    if (!qmtHealth.ready) {
      const degradedReport: DividendInspectionReport = {
        targetDate,
        previousTradingDay: prevDateStr,
        status: DIVIDEND_INSPECTION_STATUS.DEGRADED_QMT_UNAVAILABLE,
        checkedCount: 0,
        refreshed: [],
        skipped: [],
        failed: [],
        sentToFeishu: false,
      };
      const sentToFeishu = await this.deliverDividendFeishuAlert(
        degradedReport,
        qmtHealth.reason,
      );
      this.logger.warn(
        `[DividendInspection] event=degraded_qmt_unavailable targetDate=${targetDate} reason="${qmtHealth.reason ?? DIVIDEND_QUERY_CONSTANTS.UNKNOWN_REASON}" sentToFeishu=${sentToFeishu}`,
      );
      return { ...degradedReport, sentToFeishu };
    }

    const qmtConfigs = await this.securitySourceConfigRepo.find({
      relations: [DIVIDEND_QUERY_CONSTANTS.SECURITY_RELATION],
      where: {
        source: DataSource.QMT,
        enabled: true,
        security: {
          status: SecurityStatus.ACTIVE,
          type: Not(SecurityType.INDEX),
        },
      },
    });

    const startOfPrevDay = new Date(
      `${prevDateStr}${BEIJING_DATE_SUFFIX.START_OF_DAY}`,
    );
    const endOfPrevDay = new Date(
      `${prevDateStr}${BEIJING_DATE_SUFFIX.END_OF_DAY}`,
    );

    const refreshed: DividendRefreshItem[] = [];
    const skipped: DividendSkippedItem[] = [];
    const failed: DividendFailureItem[] = [];
    const candidates: DividendCandidate[] = [];

    for (const config of qmtConfigs) {
      const security = config.security;
      if (
        !security ||
        security.status !== SecurityStatus.ACTIVE ||
        !config.enabled
      ) {
        continue;
      }

      const code = security.code;
      const formatCode = (config.formatCode ?? '').trim();

      if (security.type === SecurityType.INDEX) {
        skipped.push({ code, reason: DIVIDEND_SKIP_REASONS.INDEX_SECURITY });
        continue;
      }

      if (!isValidSecuritySourceFormatCode(DataSource.QMT, formatCode)) {
        skipped.push({
          code,
          reason: DIVIDEND_SKIP_REASONS.INVALID_FORMAT_CODE,
        });
        continue;
      }

      candidates.push({ security, code, formatCode });
    }

    let checkedCount = 0;

    if (candidates.length > 0) {
      const prevCloseMap = await this.loadPreviousCloseMap(
        candidates.map((candidate) => candidate.security.id),
        startOfPrevDay,
        endOfPrevDay,
      );

      const withMysqlPrevClose: Array<
        DividendCandidate & { readonly mysqlPrevClose: number }
      > = [];
      for (const candidate of candidates) {
        const mysqlPrevClose = prevCloseMap.get(candidate.security.id);
        if (
          mysqlPrevClose == null ||
          !Number.isFinite(mysqlPrevClose) ||
          mysqlPrevClose <= 0
        ) {
          skipped.push({
            code: candidate.code,
            reason: DIVIDEND_SKIP_REASONS.MISSING_MYSQL_PREV_CLOSE,
          });
          continue;
        }
        withMysqlPrevClose.push({ ...candidate, mysqlPrevClose });
      }

      if (withMysqlPrevClose.length > 0) {
        const preCloseMap = await this.qmtSource.fetchPreCloseBatch({
          formatCodes: withMysqlPrevClose.map(
            (candidate) => candidate.formatCode,
          ),
          previousTradingDay,
          targetDate: checkTime,
          batchSize: DIVIDEND_INSPECTION_CONFIG.PRE_CLOSE_BATCH_SIZE,
        });

        const refreshTargets: DividendRefreshTarget[] = [];

        for (const candidate of withMysqlPrevClose) {
          const entry = preCloseMap.get(candidate.formatCode);
          if (!entry || !entry.ok) {
            const error =
              entry?.error ?? DIVIDEND_QUERY_CONSTANTS.UNKNOWN_REASON;
            this.logger.error(
              `[DividendInspection] Security failed code=${candidate.code} formatCode=${candidate.formatCode} error="${error}"`,
            );
            failed.push({
              code: candidate.code,
              formatCode: candidate.formatCode,
              error,
            });
            continue;
          }

          const providerPreClose = entry.preClose;
          if (
            providerPreClose == null ||
            !Number.isFinite(providerPreClose) ||
            providerPreClose <= 0
          ) {
            skipped.push({
              code: candidate.code,
              reason: DIVIDEND_SKIP_REASONS.MISSING_PROVIDER_PRE_CLOSE,
            });
            continue;
          }

          const relativeDeviation =
            Math.abs(providerPreClose - candidate.mysqlPrevClose) /
            candidate.mysqlPrevClose;
          checkedCount += 1;

          if (
            relativeDeviation > DIVIDEND_INSPECTION_CONFIG.DEVIATION_THRESHOLD
          ) {
            refreshTargets.push({
              ...candidate,
              providerPreClose,
              relativeDeviation,
            });
          }
        }

        await runWithConcurrencyLimit(
          refreshTargets,
          DIVIDEND_INSPECTION_CONFIG.REFRESH_CONCURRENCY,
          async (target) => {
            try {
              const storedPeriods = await this.loadStoredQmtPeriodBoundaries(
                target.security.id,
              );
              const refreshedPeriods: Period[] = [];
              let refreshedBars = 0;

              for (const { period, minTimestamp } of storedPeriods) {
                if (!this.qmtSource.isSupportedPeriod(period)) {
                  continue;
                }
                const savedCount =
                  await this.qmtSource.refreshHistoricalFrontRatio({
                    security: target.security,
                    formatCode: target.formatCode,
                    period,
                    startDate: minTimestamp,
                    endDate: endOfPrevDay,
                  });
                refreshedPeriods.push(period);
                refreshedBars += savedCount;
              }

              refreshed.push({
                code: target.code,
                formatCode: target.formatCode,
                mysqlPrevClose: target.mysqlPrevClose,
                providerPreClose: target.providerPreClose,
                relativeDeviation: target.relativeDeviation,
                refreshedPeriods,
                refreshedBars,
              });
            } catch (error) {
              const message = toErrorMessage(error);
              this.logger.error(
                `[DividendInspection] Security failed code=${target.code} formatCode=${target.formatCode} error="${message}"`,
              );
              failed.push({
                code: target.code,
                formatCode: target.formatCode,
                error: message,
              });
            }
          },
        );
      }
    }

    const status =
      failed.length > 0
        ? DIVIDEND_INSPECTION_STATUS.PARTIAL_FAILED
        : DIVIDEND_INSPECTION_STATUS.PASSED;

    const baseReport: DividendInspectionReport = {
      targetDate,
      previousTradingDay: prevDateStr,
      status,
      checkedCount,
      refreshed,
      skipped,
      failed,
      sentToFeishu: false,
    };

    const shouldNotifyFeishu =
      status === DIVIDEND_INSPECTION_STATUS.PARTIAL_FAILED ||
      refreshed.length > 0;

    if (!shouldNotifyFeishu) {
      this.logger.log(
        `[DividendInspection] event=completed_silent targetDate=${targetDate} previousTradingDay=${prevDateStr} status=${status} checked=${checkedCount} skipped=${skipped.length}`,
      );
      return baseReport;
    }

    const sentToFeishu = await this.deliverDividendFeishuAlert(baseReport);
    this.logger.log(
      `[DividendInspection] event=completed_notified targetDate=${targetDate} previousTradingDay=${prevDateStr} status=${status} checked=${checkedCount} refreshed=${refreshed.length} failed=${failed.length} sentToFeishu=${sentToFeishu}`,
    );
    return { ...baseReport, sentToFeishu };
  }

  private async probeQmtHealthReady(): Promise<{
    ready: boolean;
    reason?: string;
  }> {
    const qmtBase =
      this.configService.get<string>(DIVIDEND_ENV_KEYS.QMT_BASE_URL) ??
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_QMT_BASE_URL;
    const snap = await this.probeJsonHealth(
      `${qmtBase}${DIVIDEND_INSPECTION_CONFIG.HEALTH_PROBE_PATH}`,
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_PROBE_TIMEOUT_MS,
    );
    if (!snap.ok) {
      return { ready: false, reason: snap.error };
    }
    const bridge = (snap.body[DIVIDEND_QUERY_CONSTANTS.BRIDGE_FIELD] ??
      {}) as Record<string, unknown>;
    if (bridge[DIVIDEND_QUERY_CONSTANTS.READY_FIELD] === false) {
      return {
        ready: false,
        reason: DIVIDEND_QUERY_CONSTANTS.BRIDGE_NOT_READY_REASON,
      };
    }
    return { ready: true };
  }

  private async loadPreviousCloseMap(
    securityIds: readonly number[],
    startOfPrevDay: Date,
    endOfPrevDay: Date,
  ): Promise<Map<number, number>> {
    const result = new Map<number, number>();
    if (securityIds.length === 0) {
      return result;
    }

    const rows = await this.kRepo
      .createQueryBuilder(DIVIDEND_QUERY_CONSTANTS.K_ALIAS)
      .select(
        DIVIDEND_QUERY_CONSTANTS.SELECT_SECURITY_ID,
        DIVIDEND_QUERY_CONSTANTS.SECURITY_ID_ALIAS,
      )
      .addSelect(
        DIVIDEND_QUERY_CONSTANTS.SELECT_CLOSE,
        DIVIDEND_QUERY_CONSTANTS.CLOSE_ALIAS,
      )
      .where(DIVIDEND_QUERY_CONSTANTS.WHERE_SECURITY_ID_IN, { securityIds })
      .andWhere(DIVIDEND_QUERY_CONSTANTS.WHERE_SOURCE, {
        source: DataSource.QMT,
      })
      .andWhere(DIVIDEND_QUERY_CONSTANTS.WHERE_PERIOD, {
        period: Period.DAY,
      })
      .andWhere(DIVIDEND_QUERY_CONSTANTS.WHERE_TIMESTAMP_BETWEEN, {
        start: startOfPrevDay,
        end: endOfPrevDay,
      })
      .orderBy(
        DIVIDEND_QUERY_CONSTANTS.SELECT_SECURITY_ID,
        DIVIDEND_QUERY_CONSTANTS.ORDER_ASC,
      )
      .addOrderBy(
        DIVIDEND_QUERY_CONSTANTS.SELECT_TIMESTAMP,
        DIVIDEND_QUERY_CONSTANTS.ORDER_DESC,
      )
      .getRawMany<{
        securityId: number | string;
        close: number | string | null;
      }>();

    for (const row of rows) {
      const securityId = Number(row.securityId);
      const close = Number(row.close);
      if (
        Number.isInteger(securityId) &&
        Number.isFinite(close) &&
        close > 0 &&
        !result.has(securityId)
      ) {
        result.set(securityId, close);
      }
    }

    return result;
  }

  private probeJsonHealth(
    url: string,
    timeoutMs: number,
    cache?: HealthProbeCache,
  ): Promise<HealthProbeSnapshot> {
    const cached = cache?.get(url);
    if (cached) {
      return cached;
    }

    const probePromise = (async (): Promise<HealthProbeSnapshot> => {
      try {
        const res = await fetch(url, {
          signal: AbortSignal.timeout(timeoutMs),
        });
        if (!res.ok) {
          await res.body?.cancel().catch(() => undefined);
          return {
            ok: false,
            status: res.status,
            error: `HTTP ${res.status}`,
          };
        }
        const body = (await res.json()) as Record<string, unknown>;
        return { ok: true, status: res.status, body };
      } catch (error) {
        return {
          ok: false,
          error: toErrorMessage(error),
        };
      }
    })();

    cache?.set(url, probePromise);
    return probePromise;
  }

  private async loadStoredQmtPeriodBoundaries(
    securityId: number,
  ): Promise<Array<{ period: Period; minTimestamp: Date }>> {
    const rows = await this.kRepo
      .createQueryBuilder(DIVIDEND_QUERY_CONSTANTS.K_ALIAS)
      .select(
        DIVIDEND_QUERY_CONSTANTS.SELECT_PERIOD,
        DIVIDEND_QUERY_CONSTANTS.PERIOD_ALIAS,
      )
      .addSelect(
        DIVIDEND_QUERY_CONSTANTS.SELECT_MIN_TS,
        DIVIDEND_QUERY_CONSTANTS.MIN_TS_ALIAS,
      )
      .where(DIVIDEND_QUERY_CONSTANTS.WHERE_SECURITY_ID, { securityId })
      .andWhere(DIVIDEND_QUERY_CONSTANTS.WHERE_SOURCE, {
        source: DataSource.QMT,
      })
      .groupBy(DIVIDEND_QUERY_CONSTANTS.SELECT_PERIOD)
      .orderBy(
        DIVIDEND_QUERY_CONSTANTS.SELECT_PERIOD,
        DIVIDEND_QUERY_CONSTANTS.ORDER_ASC,
      )
      .getRawMany<{
        period: Period | string | number;
        minTimestamp: Date | string | null;
      }>();

    const boundaries: Array<{ period: Period; minTimestamp: Date }> = [];
    for (const row of rows) {
      const period = Number(row.period) as Period;
      const minTimestamp = this.parseRawTimestamp(row.minTimestamp);
      if (Number.isInteger(period) && minTimestamp != null) {
        boundaries.push({ period, minTimestamp });
      }
    }
    return boundaries;
  }

  private parseRawTimestamp(
    raw: Date | string | null | undefined,
  ): Date | null {
    if (raw instanceof Date) {
      return Number.isNaN(raw.getTime()) ? null : raw;
    }
    if (typeof raw !== 'string') {
      return null;
    }
    const text = raw.trim();
    if (!text) {
      return null;
    }
    if (DIVIDEND_QUERY_CONSTANTS.SQL_DATETIME_PATTERN.test(text)) {
      const normalized = `${text.replace(' ', DIVIDEND_QUERY_CONSTANTS.ISO_TIME_SEPARATOR)}${DIVIDEND_QUERY_CONSTANTS.BEIJING_OFFSET}`;
      const parsed = new Date(normalized);
      return Number.isNaN(parsed.getTime()) ? null : parsed;
    }
    const parsed = new Date(text);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }

  private async deliverDividendFeishuAlert(
    report: DividendInspectionReport,
    degradedReason?: string,
  ): Promise<boolean> {
    const webhook =
      this.configService.get<string>(
        DIVIDEND_ENV_KEYS.OO_ALERT_FEISHU_WEBHOOK,
      ) ||
      this.configService.get<string>(
        DIVIDEND_ENV_KEYS.NOTIFICATION_FEISHU_WEBHOOK,
      );
    if (!webhook) {
      return false;
    }
    const secret =
      this.configService.get<string>(
        DIVIDEND_ENV_KEYS.OO_ALERT_FEISHU_SECRET,
      ) ||
      this.configService.get<string>(
        DIVIDEND_ENV_KEYS.NOTIFICATION_FEISHU_SECRET,
      ) ||
      '';
    return this.postFeishuPost(
      webhook,
      secret,
      this.buildDividendFeishuPost(report, degradedReason),
    );
  }

  private buildDividendFeishuPost(
    report: DividendInspectionReport,
    degradedReason?: string,
  ): {
    title: string;
    content: ReadonlyArray<readonly { tag: 'text'; text: string }[]>;
  } {
    const title =
      report.status === DIVIDEND_INSPECTION_STATUS.DEGRADED_QMT_UNAVAILABLE
        ? DIVIDEND_FEISHU_TITLES.DEGRADED
        : report.status === DIVIDEND_INSPECTION_STATUS.PARTIAL_FAILED
          ? DIVIDEND_FEISHU_TITLES.PARTIAL_FAILED
          : DIVIDEND_FEISHU_TITLES.REFRESHED;

    const rows: string[] = [
      `巡检日期：${report.targetDate} | 前交易日：${report.previousTradingDay ?? DIVIDEND_QUERY_CONSTANTS.EMPTY_PERIODS_LABEL} | 状态：${report.status}`,
      `校验标的：${report.checkedCount} | 重刷标的：${report.refreshed.length} | 跳过：${report.skipped.length} | 失败：${report.failed.length}`,
    ];

    if (report.status === DIVIDEND_INSPECTION_STATUS.DEGRADED_QMT_UNAVAILABLE) {
      rows.push(
        `⚠️ QMT /health 探测未就绪或超时 (${degradedReason ?? DIVIDEND_QUERY_CONSTANTS.UNKNOWN_REASON})，已熔断跳过全池除权对比，请检查 QMT 终端后手动触发 POST /v1/inspection/dividend-check。`,
      );
    }

    for (const item of report.refreshed) {
      const deviationPct = (
        item.relativeDeviation * DIVIDEND_INSPECTION_CONFIG.PERCENT_MULTIPLIER
      ).toFixed(DIVIDEND_INSPECTION_CONFIG.PERCENT_DECIMALS);
      const mysqlPrice = item.mysqlPrevClose.toFixed(
        DIVIDEND_INSPECTION_CONFIG.PRICE_DECIMALS,
      );
      const providerPrice = item.providerPreClose.toFixed(
        DIVIDEND_INSPECTION_CONFIG.PRICE_DECIMALS,
      );
      const periodsLabel =
        item.refreshedPeriods.length > 0
          ? item.refreshedPeriods.join(
              DIVIDEND_QUERY_CONSTANTS.PERIOD_JOIN_SEPARATOR,
            )
          : DIVIDEND_QUERY_CONSTANTS.EMPTY_PERIODS_LABEL;
      rows.push(
        `🔄 ${item.code} (${item.formatCode})：偏差 ${deviationPct}% (MySQL ${mysqlPrice} vs QMT ${providerPrice})，重刷周期 [${periodsLabel}]，共 ${item.refreshedBars} 根`,
      );
    }

    for (const failure of report.failed) {
      rows.push(`❌ ${failure.code} (${failure.formatCode})：${failure.error}`);
    }

    return {
      title,
      content: rows.flatMap((text, index) => {
        const paragraph = [
          { tag: DIVIDEND_QUERY_CONSTANTS.FEISHU_TEXT_TAG, text },
        ] as const;
        return index === rows.length - 1
          ? [paragraph]
          : [
              paragraph,
              [
                { tag: DIVIDEND_QUERY_CONSTANTS.FEISHU_TEXT_TAG, text: '' },
              ] as const,
            ];
      }),
    };
  }

  /**
   * Main entrypoint for 09:05 pre-market inspection.
   */
  async runInspection(now?: Date): Promise<PreMarketInspectionReport> {
    const checkTime = now ?? this.timezoneService.getCurrentBeijingTime();
    const dateStr = this.timezoneService.formatDate(checkTime);

    this.logger.log(`[PreMarketInspection] Starting inspection for ${dateStr}`);

    const safeDimension = async (
      dimensionName: string,
      fn: () => Promise<DimensionCheckResult>,
    ): Promise<DimensionCheckResult> => {
      try {
        return await fn();
      } catch (err) {
        const errorMsg = toErrorMessage(err);
        this.logger.error(
          `[PreMarketInspection] ${dimensionName} check threw unhandled error: ${errorMsg}`,
        );
        return {
          passed: false,
          summary: `${dimensionName} 检查抛出未捕获异常: ${errorMsg}`,
          details: [`异常详情: ${errorMsg}`],
          remediation: ['检查底层数据库或网络服务连接，排查未捕获异常'],
        };
      }
    };

    const probeCache: HealthProbeCache = new Map();

    const [
      datasource,
      klines,
      subscription,
      realtime,
      infrastructure,
      pipelineSwitches,
    ] = await Promise.all([
      safeDimension('数据源控制面', () =>
        this.checkDatasourceControlPlane(probeCache),
      ),
      safeDimension('历史K线', () => this.checkHistoricalKLines(checkTime)),
      safeDimension('订阅生命周期', () => this.checkSubscriptionLifecycle()),
      safeDimension('实时行情链路', () =>
        this.checkRealtimePipeline(probeCache),
      ),
      safeDimension('基础设施', () => this.checkInfrastructure(probeCache)),
      safeDimension('运行时开关', () => this.checkPipelineSwitches(probeCache)),
    ]);

    const overallStatus =
      datasource.passed &&
      klines.passed &&
      subscription.passed &&
      realtime.passed &&
      infrastructure.passed &&
      pipelineSwitches.passed
        ? INSPECTION_STATUS.PASSED
        : INSPECTION_STATUS.FAILED;

    const report: PreMarketInspectionReport = {
      targetDate: dateStr,
      overallStatus,
      dimensions: {
        datasource,
        klines,
        subscription,
        realtime,
        infrastructure,
        pipelineSwitches,
      },
      sentToFeishu: false,
    };

    const sentFeishu = await this.deliverFeishuReport(report);
    this.logger.log(
      `[PreMarketInspection] delivery result feishu=${sentFeishu ? 'sent' : 'skipped/failed'} targetDate=${dateStr} status=${overallStatus}`,
    );
    return { ...report, sentToFeishu: sentFeishu };
  }

  /**
   * 维度 1: 数据源与 Journal 控制面对账检查
   */
  async checkDatasourceControlPlane(
    probeCache?: HealthProbeCache,
  ): Promise<DimensionCheckResult> {
    const tdxBase =
      this.configService.get<string>('TDX_BASE_URL') ??
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_TDX_BASE_URL;
    const qmtBase =
      this.configService.get<string>(DIVIDEND_ENV_KEYS.QMT_BASE_URL) ??
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_QMT_BASE_URL;

    const errors: string[] = [];
    const remediation: string[] = [];

    // Probe QMT health
    const qmtSnap = await this.probeJsonHealth(
      `${qmtBase}${DIVIDEND_INSPECTION_CONFIG.HEALTH_PROBE_PATH}`,
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_PROBE_TIMEOUT_MS,
      probeCache,
    );
    if (!qmtSnap.ok) {
      if (qmtSnap.status != null) {
        errors.push(`QMT health probe returned HTTP ${qmtSnap.status}`);
      } else {
        errors.push(`QMT datasource unreachable: ${qmtSnap.error}`);
      }
    } else {
      const sub = (qmtSnap.body['subscriptions'] ?? {}) as Record<
        string,
        unknown
      >;
      if (sub['reconciliationRequired'] === true) {
        errors.push(
          'QMT Journal reconciliation required (control plane locked)',
        );
        remediation.push(
          '1. 首选：重启 QMT 终端 (XtItClient.exe，需人工登录)——bridge 重注册携带新 startedAt 后自动解锁，无需手工文件',
          '2. 备选（终端无法重启）：手工生成 F:\\quant\\MistAPI\\datasource\\state\\context-rebuild-observation.json，字段必须严格为 schemaVersion=1 / observation=qmt_context_rebuilt / affectedJournalSequence=journal 当前 record_sequence / recoveryMode=terminal_process_restarted / operatorEvidenceDigest=64位小写hex / observationTime=RFC3339；格式错误会导致 qmt-datasource 启动 crash loop',
          '3. 验证：GET http://qmt-datasource:9002/health → subscriptions.reconciliationRequired=false',
        );
      }
      if (sub['journalHealthy'] === false) {
        errors.push('QMT Journal is corrupted or unreadable');
      }
      const startupRecon = (sub['startupReconciliation'] ?? {}) as Record<
        string,
        unknown
      >;
      if (startupRecon['phase'] === 'degraded') {
        errors.push(
          `QMT startup reconciliation is degraded (unknownCount=${startupRecon['unknownCount']})`,
        );
      }
    }

    // Probe TDX health
    const tdxSnap = await this.probeJsonHealth(
      `${tdxBase}${DIVIDEND_INSPECTION_CONFIG.HEALTH_PROBE_PATH}`,
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_PROBE_TIMEOUT_MS,
      probeCache,
    );
    if (!tdxSnap.ok) {
      if (tdxSnap.status != null) {
        errors.push(`TDX health probe returned HTTP ${tdxSnap.status}`);
      } else {
        errors.push(`TDX datasource unreachable: ${tdxSnap.error}`);
      }
    }

    if (errors.length > 0) {
      return {
        passed: false,
        summary: `数据源与 Journal 异常 (${errors.length} 项告警)`,
        details: errors,
        remediation: remediation.length > 0 ? remediation : undefined,
      };
    }

    return {
      passed: true,
      summary: 'TDX & QMT 数据源就绪，Journal 对账健康',
    };
  }

  /**
   * 维度 2: 前一交易日收盘历史 K 线完整性检查
   */
  async checkHistoricalKLines(now: Date): Promise<DimensionCheckResult> {
    const previousTradingDay =
      await this.timezoneService.resolvePreviousTradingDay(now);
    if (!previousTradingDay) {
      return {
        passed: true,
        summary: '未获取到前一交易日（首日或日历初始化），跳过 K 线校验',
      };
    }

    const prevDateStr = this.timezoneService.formatDate(previousTradingDay);
    const startOfDay = new Date(
      `${prevDateStr}${BEIJING_DATE_SUFFIX.START_OF_DAY}`,
    );
    const endOfDay = new Date(
      `${prevDateStr}${BEIJING_DATE_SUFFIX.END_OF_DAY}`,
    );

    // Query active assigned securities
    const activeAssignments = await this.assignmentRepo.find({
      relations: ['security', 'sourceConfig'],
      where: {
        security: { status: SecurityStatus.ACTIVE },
      },
    });

    const securityIds = [
      ...new Set(activeAssignments.map((a) => a.securityId)),
    ];
    if (securityIds.length === 0) {
      return {
        passed: true,
        summary: '当前无 ACTIVE 订阅标的，K 线基线无需校验',
      };
    }

    // Check presence of required periods for each security on previousTradingDay
    const missingItems: string[] = [];
    const missingTargets = new Set<string>();
    for (const secId of securityIds) {
      const code =
        activeAssignments.find((a) => a.securityId === secId)?.security?.code ??
        `ID=${secId}`;
      for (const period of REQUIRED_INTRADAY_PERIODS) {
        const count = await this.kRepo.count({
          where: {
            security: { id: secId },
            period,
            timestamp: Between(startOfDay, endOfDay),
          },
        });
        if (count === 0) {
          missingItems.push(
            `标的 ${code} 缺失 ${prevDateStr} 周期 ${period} 数据`,
          );
          missingTargets.add(String(code));
        }
      }
    }

    if (missingItems.length > 0) {
      return {
        passed: false,
        summary: `前一交易日 (${prevDateStr}) 存在 ${missingItems.length} 条 K 线缺失`,
        details: missingItems.slice(0, 10), // Limit summary to first 10
        remediation: [
          `缺失标的: ${[...missingTargets].join(', ')}`,
          `手动补录：POST 后端 8001 /v1/collector/collect，body {"code":"<code>","period":<1|5|30>,"startDate":"${prevDateStr}","endDate":"${prevDateStr}"}（与收盘同步同走 collectKForSource；TDX 源 1m 历史可能无数据，返回 count=0 即 provider 无该数据）`,
        ],
      };
    }

    return {
      passed: true,
      summary: `前一交易日 (${prevDateStr}) 标的池各周期 K 线完整 (${securityIds.length} 标的)`,
    };
  }

  /**
   * 维度 3: 活跃订阅标的分配与统计
   */
  async checkSubscriptionLifecycle(): Promise<DimensionCheckResult> {
    const assignments = await this.assignmentRepo.find({
      relations: ['security', 'sourceConfig'],
      where: {
        security: { status: SecurityStatus.ACTIVE },
      },
    });

    const bySource: Record<string, number> = {};
    for (const a of assignments) {
      const src = a.sourceConfig?.source ?? 'unknown';
      bySource[src] = (bySource[src] ?? 0) + 1;
    }

    const summaryList = Object.entries(bySource)
      .map(([s, c]) => `${s}: ${c} 标的`)
      .join(', ');

    return {
      passed: true,
      summary: summaryList
        ? `活跃订阅池 (${summaryList})`
        : '当前无 ACTIVE 订阅标的',
    };
  }

  /**
   * 维度 4: 实时数据流与 Bridge 链路通畅度检查
   */
  async checkRealtimePipeline(
    probeCache?: HealthProbeCache,
  ): Promise<DimensionCheckResult> {
    const tdxBase =
      this.configService.get<string>('TDX_BASE_URL') ??
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_TDX_BASE_URL;
    const qmtBase =
      this.configService.get<string>(DIVIDEND_ENV_KEYS.QMT_BASE_URL) ??
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_QMT_BASE_URL;

    const errors: string[] = [];

    // Probe bridge and websocket readiness from datasources
    const tdxSnap = await this.probeJsonHealth(
      `${tdxBase}${DIVIDEND_INSPECTION_CONFIG.HEALTH_PROBE_PATH}`,
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_PROBE_TIMEOUT_MS,
      probeCache,
    );
    if (tdxSnap.ok) {
      const bridge = (tdxSnap.body['bridge'] ?? {}) as Record<string, unknown>;
      if (bridge['ready'] === false) {
        errors.push('TDX Bridge TCP 未就绪 (bridge_ready=0)');
      }
    } else if (tdxSnap.status == null) {
      errors.push(`TDX 实时链路状态探测失败: ${tdxSnap.error}`);
    }

    const qmtSnap = await this.probeJsonHealth(
      `${qmtBase}${DIVIDEND_INSPECTION_CONFIG.HEALTH_PROBE_PATH}`,
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_PROBE_TIMEOUT_MS,
      probeCache,
    );
    if (qmtSnap.ok) {
      const bridge = (qmtSnap.body['bridge'] ?? {}) as Record<string, unknown>;
      if (bridge['ready'] === false) {
        errors.push('QMT Bridge TCP 未就绪 (bridge_ready=0)');
      }
    } else if (qmtSnap.status == null) {
      errors.push(`QMT 实时链路状态探测失败: ${qmtSnap.error}`);
    }

    if (errors.length > 0) {
      return {
        passed: false,
        summary: '实时行情 Bridge / WS 链路异常',
        details: errors,
        remediation: [
          '检查 Windows 宿主 TDX / QMT 终端登录状态及 9003/9004 TCP 端口连接',
        ],
      };
    }

    return {
      passed: true,
      summary: 'TDX / QMT Bridge TCP 与 WebSocket 就绪',
    };
  }

  /**
   * 维度 5: 基础设施存活性探测
   */
  async checkInfrastructure(
    probeCache?: HealthProbeCache,
  ): Promise<DimensionCheckResult> {
    const errors: string[] = [];

    // MySQL probe
    try {
      await this.securityRepo.query('SELECT 1');
    } catch (err) {
      errors.push(`MySQL 连接探测失败: ${toErrorMessage(err)}`);
    }

    // Signal service probe
    const signalHealthUrl =
      this.configService.get<string>('SIGNAL_HEALTH_URL') ??
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_SIGNAL_HEALTH_URL;
    const signalSnap = await this.probeJsonHealth(
      signalHealthUrl,
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_PROBE_TIMEOUT_MS,
      probeCache,
    );
    if (!signalSnap.ok) {
      if (signalSnap.status != null) {
        errors.push(`Signal 服务健康端点返回 HTTP ${signalSnap.status}`);
      } else {
        errors.push(`Signal 服务无法访问: ${signalSnap.error}`);
      }
    } else if (signalSnap.body['status'] !== INSPECTION_STATUS.OK) {
      errors.push(`Signal 服务状态异常: status=${signalSnap.body['status']}`);
    }

    if (errors.length > 0) {
      return {
        passed: false,
        summary: '底层基础设施或服务异常',
        details: errors,
        remediation: [
          '使用 `docker ps` 排查异常容器 (mysql, signal) 并查看日志',
        ],
      };
    }

    return {
      passed: true,
      summary: 'MySQL 与 Signal 运行正常',
    };
  }

  /**
   * 维度 6: 运行时开关与防断链闸门检查
   */
  async checkPipelineSwitches(
    probeCache?: HealthProbeCache,
  ): Promise<DimensionCheckResult> {
    const backendHealthUrl =
      this.configService.get<string>('BACKEND_HEALTH_URL') ??
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_BACKEND_HEALTH_URL;
    const signalHealthUrl =
      this.configService.get<string>('SIGNAL_HEALTH_URL') ??
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_SIGNAL_HEALTH_URL;
    const tdxBase =
      this.configService.get<string>('TDX_BASE_URL') ??
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_TDX_BASE_URL;
    const qmtBase =
      this.configService.get<string>(DIVIDEND_ENV_KEYS.QMT_BASE_URL) ??
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_QMT_BASE_URL;
    const feishuWebhook =
      this.configService.get<string>('OO_ALERT_FEISHU_WEBHOOK') ||
      this.configService.get<string>('NOTIFICATION_FEISHU_WEBHOOK');

    const errors: string[] = [];
    const remediation: string[] = [];
    const statusBadges: Record<string, string> = {
      backend: INSPECTION_STATUS.UNKNOWN,
      signal: INSPECTION_STATUS.UNKNOWN,
      tdx: INSPECTION_STATUS.UNKNOWN,
      qmt: INSPECTION_STATUS.UNKNOWN,
      redis: INSPECTION_STATUS.UNKNOWN,
      lifecycle: INSPECTION_STATUS.UNKNOWN,
      feishu: feishuWebhook ? INSPECTION_STATUS.OK : 'missing',
    };

    if (!feishuWebhook) {
      errors.push('飞书告警 Webhook 未配置 (NOTIFICATION_FEISHU_WEBHOOK 缺失)');
      remediation.push(
        '在 .env 中配置有效飞书群机器人 Webhook: NOTIFICATION_FEISHU_WEBHOOK',
      );
    }

    // 1. Probe Backend health & runtime switches
    const backendSnap = await this.probeJsonHealth(
      backendHealthUrl,
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_PROBE_TIMEOUT_MS,
      probeCache,
    );
    if (!backendSnap.ok) {
      if (backendSnap.status != null) {
        errors.push(`Backend 健康端点返回 HTTP ${backendSnap.status}`);
        statusBadges.backend = 'error';
      } else {
        errors.push(`Backend 健康端点无法访问: ${backendSnap.error}`);
        statusBadges.backend = 'unreachable';
      }
    } else {
      const data = (backendSnap.body['data'] ?? backendSnap.body) as Record<
        string,
        unknown
      >;
      const prodMode = data['productizationMode'];
      const stratMode = data['strategyMode'];
      const redisOk = data['redisAvailable'] === true;
      const autoReconcileOk = data['autoReconcile'] === true;

      statusBadges.backend = String(prodMode ?? 'unknown');
      statusBadges.redis = redisOk ? 'ok' : 'unavailable';
      statusBadges.lifecycle = autoReconcileOk ? 'ok' : 'disabled';

      if (prodMode !== 'on') {
        errors.push(`Backend Candle 产品化开关处于 ${prodMode} (必须为 on)`);
        remediation.push(
          '在 Windows 宿主机执行: Set-DockerEnvValue -Path F:\\MistDocker\\.env -Key REALTIME_PRODUCTIZATION_MODE -Value on; docker compose up -d --force-recreate mist-backend',
        );
      }
      if (stratMode !== 'on') {
        errors.push(`Backend 策略派发开关处于 ${stratMode} (必须为 on)`);
        remediation.push(
          '在 Windows 宿主机执行: Set-DockerEnvValue -Path F:\\MistDocker\\.env -Key REALTIME_STRATEGY_MODE -Value on; docker compose up -d --force-recreate mist-backend',
        );
      }
      if (!redisOk) {
        errors.push('Backend Realtime Redis 处于不可用状态');
        remediation.push(
          '检查 mist-realtime-redis 容器状态及 MIST_REALTIME_REDIS_URL 配置',
        );
      }
      if (!autoReconcileOk) {
        errors.push(
          'Backend 订阅生命周期自动对账处于禁用状态 (autoReconcile=false)',
        );
        remediation.push(
          "在 MySQL 中执行: INSERT INTO runtime_configs (config_key, config_value) VALUES ('realtime_subscription_auto_reconcile', 'true') ON DUPLICATE KEY UPDATE config_value='true';",
        );
      }
    }

    // 2. Probe Signal health & runtime switches
    const signalSnap = await this.probeJsonHealth(
      signalHealthUrl,
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_PROBE_TIMEOUT_MS,
      probeCache,
    );
    if (!signalSnap.ok) {
      if (signalSnap.status != null) {
        errors.push(`Signal 服务健康端点返回 HTTP ${signalSnap.status}`);
        statusBadges.signal = 'error';
      } else {
        errors.push(`Signal 服务无法访问: ${signalSnap.error}`);
        statusBadges.signal = 'unreachable';
      }
    } else {
      const data = (signalSnap.body['data'] ?? signalSnap.body) as Record<
        string,
        unknown
      >;
      const realtimeMode = data['realtimeMode'];
      statusBadges.signal = String(realtimeMode ?? 'unknown');

      if (realtimeMode !== 'on') {
        errors.push(`Signal 实时策略模式处于 ${realtimeMode} (必须为 on)`);
        remediation.push(
          '在 Windows 宿主机执行: Set-DockerEnvValue -Path F:\\MistDocker\\.env -Key REALTIME_STRATEGY_MODE -Value on; docker compose up -d --force-recreate mist-signal',
        );
      }
    }

    // 3. Probe TDX datasource realtime mode
    const tdxSnap = await this.probeJsonHealth(
      `${tdxBase}${DIVIDEND_INSPECTION_CONFIG.HEALTH_PROBE_PATH}`,
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_PROBE_TIMEOUT_MS,
      probeCache,
    );
    if (tdxSnap.ok) {
      const mode = tdxSnap.body['realtimeMode'];
      statusBadges.tdx = String(mode ?? 'unknown');
      if (mode !== 'builtin') {
        errors.push(`TDX 数据源实时模式处于 ${mode} (必须为 builtin)`);
      }
    } else if (tdxSnap.status == null) {
      statusBadges.tdx = 'unreachable';
    }

    // 4. Probe QMT datasource realtime mode
    const qmtSnap = await this.probeJsonHealth(
      `${qmtBase}${DIVIDEND_INSPECTION_CONFIG.HEALTH_PROBE_PATH}`,
      PRE_MARKET_INSPECTION_CONFIG.DEFAULT_PROBE_TIMEOUT_MS,
      probeCache,
    );
    if (qmtSnap.ok) {
      const mode = qmtSnap.body['realtimeMode'];
      statusBadges.qmt = String(mode ?? 'unknown');
      if (mode !== 'builtin') {
        errors.push(`QMT 数据源实时模式处于 ${mode} (必须为 builtin)`);
      }
    } else if (qmtSnap.status == null) {
      statusBadges.qmt = 'unreachable';
    }

    const badgeStr = `backend=${statusBadges.backend} | signal=${statusBadges.signal} | tdx=${statusBadges.tdx} | qmt=${statusBadges.qmt} | redis=${statusBadges.redis} | lifecycle=${statusBadges.lifecycle} | feishu=${statusBadges.feishu}`;

    if (errors.length > 0) {
      return {
        passed: false,
        summary: `关键链路开关异常 (${badgeStr})`,
        details: errors,
        remediation: [...new Set(remediation)],
      };
    }

    return {
      passed: true,
      summary: badgeStr,
    };
  }

  /**
   * 推送飞书群机器人 Webhook（可选加签，富文本 post）
   */
  async deliverFeishuReport(
    report: PreMarketInspectionReport,
  ): Promise<boolean> {
    const webhook =
      this.configService.get<string>('OO_ALERT_FEISHU_WEBHOOK') ||
      this.configService.get<string>('NOTIFICATION_FEISHU_WEBHOOK');
    if (!webhook) {
      return false;
    }
    const secret =
      this.configService.get<string>('OO_ALERT_FEISHU_SECRET') ||
      this.configService.get<string>('NOTIFICATION_FEISHU_SECRET') ||
      '';
    return this.postFeishuPost(webhook, secret, this.buildFeishuPost(report));
  }

  /**
   * 从结构化报告构建飞书富文本（post）——飞书 text 不渲染 markdown，
   * post 的每个段落（[]）是一行，text 标签不支持加粗，用 emoji+状态词呈现。
   */
  private buildFeishuPost(report: PreMarketInspectionReport): {
    title: string;
    content: ReadonlyArray<readonly { tag: 'text'; text: string }[]>;
  } {
    const isPassed = report.overallStatus === 'PASSED';
    const title = isPassed
      ? '🟢 09:05 盘前系统体检通过 (All Green)'
      : '🔴 09:05 盘前体检发现异常 (需立即介入)';
    const d = report.dimensions;
    const badge = (ok: boolean): string => (ok ? '🟢' : '🔴');
    const rows: string[] = [
      `${badge(d.pipelineSwitches.passed)}链路开关：${d.pipelineSwitches.passed ? '正常' : '异常'}（${d.pipelineSwitches.summary}）`,
      `${badge(d.datasource.passed)}数据源/Journal：${d.datasource.passed ? '正常' : '异常'}（${d.datasource.summary}）`,
      `${badge(d.klines.passed)}昨夜收盘K线：${d.klines.passed ? '完整' : '缺失'}（${d.klines.summary}）`,
      `${badge(d.subscription.passed)}活跃订阅分配：${d.subscription.passed ? '正常' : '异常'}（${d.subscription.summary}）`,
      `${badge(d.realtime.passed)}实时通信链路：${d.realtime.passed ? '通畅' : '异常'}（${d.realtime.summary}）`,
      `${badge(d.infrastructure.passed)}基础服务状态：${d.infrastructure.passed ? '正常' : '故障'}（${d.infrastructure.summary}）`,
    ];
    if (isPassed) {
      rows.push(
        '全系统就绪，距离 09:15 订阅重置还有 10 分钟，距离 09:30 开盘还有 25 分钟。',
      );
    } else {
      rows.push('————', '⚠️ 故障详情与排查指引：');
      for (const [dimKey, result] of Object.entries(d)) {
        if (!result.passed) {
          rows.push(`【${dimKey}】${result.summary}`);
          for (const detail of result.details ?? []) {
            rows.push(`❌ ${detail}`);
          }
          for (const remediation of result.remediation ?? []) {
            rows.push(`⚡ ${remediation}`);
          }
        }
      }
    }
    return {
      title,
      // 每行段落之间插入空文本段落，飞书 post 渲染为空行，方便区分各标题行。
      content: rows.flatMap((text, index) => {
        const paragraph = [{ tag: 'text', text }] as const;
        return index === rows.length - 1
          ? [paragraph]
          : [paragraph, [{ tag: 'text', text: '' }] as const];
      }),
    };
  }

  private async postFeishuPost(
    webhook: string,
    secret: string,
    post: {
      title: string;
      content: ReadonlyArray<readonly { tag: 'text'; text: string }[]>;
    },
  ): Promise<boolean> {
    try {
      const payload: Record<string, unknown> = {
        msg_type: 'post',
        content: { post: { zh_cn: post } },
      };
      const trimmed = secret.trim();
      if (trimmed) {
        // Keep signing clock injectable in tests via Date.now mock; production uses wall clock.
        // Feishu official signing: HMAC key = `${timestamp}\n${secret}`, EMPTY message.
        const timestamp = String(Math.floor(Date.now() / 1000));
        const stringToSign = `${timestamp}\n${trimmed}`;
        const sign = createHmac('sha256', stringToSign).digest('base64');
        payload.timestamp = timestamp;
        payload.sign = sign;
      }
      const res = await fetch(webhook, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(
          PRE_MARKET_INSPECTION_CONFIG.FEISHU_WEBHOOK_TIMEOUT_MS,
        ),
      });
      if (!res.ok) {
        await res.body?.cancel().catch(() => undefined);
        this.logger.error(
          `[PreMarketInspection] Feishu webhook returned HTTP ${res.status}`,
        );
        return false;
      }
      const json = (await res.json().catch(() => ({}))) as Record<
        string,
        unknown
      >;
      const code =
        typeof json.StatusCode === 'number'
          ? json.StatusCode
          : typeof json.code === 'number'
            ? json.code
            : undefined;
      if (code !== undefined && code !== 0) {
        this.logger.error(
          `[PreMarketInspection] Feishu webhook returned code=${code} msg=${String(json.msg ?? json.StatusMessage ?? '')}`,
        );
        return false;
      }
      this.logger.log(
        '[PreMarketInspection] Successfully delivered report to Feishu',
      );
      return true;
    } catch (err) {
      this.logger.error(
        `[PreMarketInspection] Failed to send report to Feishu: ${err}`,
      );
      return false;
    }
  }
}
