import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Cron } from '@nestjs/schedule';
import { EntityManager } from 'typeorm';
import { DataSource, K, Period } from '@app/shared-data';
import {
  ASIA_SHANGHAI_TIMEZONE,
  CRON_POST_MARKET_RECONCILE_1515,
  TimezoneService,
} from '@app/timezone';
import { toErrorMessage } from '@app/utils';

import {
  buildFeishuPostFromLines,
  deliverFeishuOpsPost,
} from '../common/feishu-ops-webhook.helper';
import { DEFAULT_QMT_BASE_URL } from '../sources/constants';
import {
  SyncCheckpointManager,
  normalizeComparableDay,
} from './helpers/sync-checkpoint.manager';
import {
  CORE_EXPECTED_FIVE_MIN_BARS,
  ReconciliationCollectorService,
  ReconciliationSecurityTarget,
} from './reconciliation-collector.service';
import { CollectionStrategyRegistry } from './strategies/collection-strategy.registry';

export interface PostMarketGapItem {
  readonly code: string;
  readonly source: 'qmt' | 'tdx';
  readonly period: '1d' | '5m';
  readonly actualCount: number;
  readonly expectedCount: number;
}

export interface PostMarketReconcileReport {
  readonly targetTradingDay: string;
  readonly status:
    | 'SKIPPED_NON_TRADING_DAY'
    | 'PASSED'
    | 'PASSED_AFTER_RETRY'
    | 'FAILED';
  readonly checkedSecurities: number;
  readonly retried: boolean;
  readonly initialGaps: readonly PostMarketGapItem[];
  readonly finalGaps: readonly PostMarketGapItem[];
  readonly errors: readonly string[];
  readonly sentToFeishu: boolean;
}

export interface PostMarketReconcileOptions {
  readonly retryDelayMs?: number;
  readonly downloadPollIntervalMs?: number;
  readonly downloadTimeoutMs?: number;
  readonly sleepFn?: (ms: number) => Promise<void>;
}

const QMT_SYMBOL_RE = /^\d{6}\.(?:SH|SZ|BJ)$/;
export const CORE_PERIODS: readonly Period[] = [Period.DAY, Period.FIVE_MIN];
const defaultSleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));

@Injectable()
export class PostMarketReconcileService {
  private readonly logger = new Logger(PostMarketReconcileService.name);

  constructor(
    private readonly entityManager: EntityManager,
    private readonly reconciliationService: ReconciliationCollectorService,
    private readonly strategyRegistry: CollectionStrategyRegistry,
    private readonly checkpointManager: SyncCheckpointManager,
    private readonly timezoneService: TimezoneService,
    private readonly configService: ConfigService,
  ) {}

  @Cron(CRON_POST_MARKET_RECONCILE_1515, {
    name: 'collector-post-market-reconcile-1515',
    timeZone: ASIA_SHANGHAI_TIMEZONE,
  })
  async handlePostMarketReconcileCron(): Promise<void> {
    try {
      await this.runPostMarketReconcile();
    } catch (err) {
      this.logger.error(
        `[PostMarketReconcile] cron failed: ${toErrorMessage(err)}`,
      );
    }
  }

  async runPostMarketReconcile(
    now?: Date,
    opts?: PostMarketReconcileOptions,
  ): Promise<PostMarketReconcileReport> {
    const at = now ?? this.timezoneService.getCurrentBeijingTime();
    const day = this.timezoneService.formatTradingDay(at);
    const iso = this.timezoneService.formatDate(at);
    if (!(await this.timezoneService.isTradingDay(at))) {
      this.logger.debug(`[PostMarketReconcile] skip non-trading day=${day}`);
      return {
        targetTradingDay: day,
        status: 'SKIPPED_NON_TRADING_DAY',
        checkedSecurities: 0,
        retried: false,
        initialGaps: [],
        finalGaps: [],
        errors: [],
        sentToFeishu: false,
      };
    }

    const targets = await this.loadTargets();
    const initErrs = await this.syncTargets(targets, iso, day, undefined, opts);
    const initGaps = await this.findDbGaps(targets, iso);
    if (initGaps.length === 0 && initErrs.length === 0) {
      this.logger.log(
        `[PostMarketReconcile] passed_silent day=${day} n=${targets.length}`,
      );
      return {
        targetTradingDay: day,
        status: 'PASSED',
        checkedSecurities: targets.length,
        retried: false,
        initialGaps: [],
        finalGaps: [],
        errors: [],
        sentToFeishu: false,
      };
    }

    const delayMs = opts?.retryDelayMs ?? this.configuredRetryDelayMs();
    if (delayMs > 0) await (opts?.sleepFn ?? defaultSleep)(delayMs);

    const retryMap = this.groupGapPeriods(initGaps);
    const retryTargets =
      retryMap.size > 0
        ? targets.filter((t) => retryMap.has(`${t.source}:${t.code}`))
        : targets;
    const retryErrs = await this.syncTargets(
      retryTargets,
      iso,
      day,
      retryMap,
      opts,
    );
    const finalGaps = await this.findDbGaps(targets, iso);

    if (finalGaps.length === 0 && retryErrs.length === 0) {
      this.logger.log(
        `[PostMarketReconcile] passed_after_retry_silent day=${day}`,
      );
      return {
        targetTradingDay: day,
        status: 'PASSED_AFTER_RETRY',
        checkedSecurities: targets.length,
        retried: true,
        initialGaps: initGaps,
        finalGaps: [],
        errors: [],
        sentToFeishu: false,
      };
    }

    const sent = await this.alertFailure(
      day,
      targets.length,
      finalGaps,
      retryErrs,
    );
    this.logger.error(
      `[PostMarketReconcile] failed day=${day} gaps=${finalGaps.length} errs=${retryErrs.length} feishu=${sent}`,
    );
    return {
      targetTradingDay: day,
      status: 'FAILED',
      checkedSecurities: targets.length,
      retried: true,
      initialGaps: initGaps,
      finalGaps,
      errors: retryErrs,
      sentToFeishu: sent,
    };
  }

  /** 09:00 盘前链 Step 2：检查前一交易日缺口并直连兜底补水 */
  async reconcilePreviousTradingDayGapsIfNeeded(
    now?: Date,
    opts?: PostMarketReconcileOptions,
  ): Promise<{
    previousTradingDay: string | null;
    gapsFound: number;
    errors: string[];
  }> {
    const prev = await this.timezoneService.resolvePreviousTradingDay(
      now ?? this.timezoneService.getCurrentBeijingTime(),
    );
    if (!prev) return { previousTradingDay: null, gapsFound: 0, errors: [] };

    const day = this.timezoneService.formatTradingDay(prev);
    const iso = this.timezoneService.formatDate(prev);
    const targets = await this.loadTargets();
    const gaps = await this.findDbGaps(targets, iso);
    if (gaps.length === 0) {
      return { previousTradingDay: day, gapsFound: 0, errors: [] };
    }
    const gapMap = this.groupGapPeriods(gaps);
    const missing = targets.filter((t) => gapMap.has(`${t.source}:${t.code}`));
    const errors = await this.syncTargets(missing, iso, day, gapMap, opts);
    return { previousTradingDay: day, gapsFound: gaps.length, errors };
  }

  private async loadTargets(): Promise<ReconciliationSecurityTarget[]> {
    const [qmt, tdx] = await Promise.all([
      this.reconciliationService.resolveTargetSecurities('qmt'),
      this.reconciliationService.resolveTargetSecurities('tdx'),
    ]);
    return [...qmt.values(), ...tdx.values()];
  }

  private groupGapPeriods(
    gaps: readonly PostMarketGapItem[],
  ): Map<string, Period[]> {
    const map = new Map<string, Period[]>();
    for (const g of gaps) {
      const k = `${g.source}:${g.code}`;
      const p = g.period === '1d' ? Period.DAY : Period.FIVE_MIN;
      const list = map.get(k) ?? [];
      if (!list.includes(p)) list.push(p);
      map.set(k, list);
    }
    return map;
  }

  private async syncTargets(
    targets: readonly ReconciliationSecurityTarget[],
    iso: string,
    day: string,
    periodFilter?: Map<string, Period[]>,
    opts?: PostMarketReconcileOptions,
  ): Promise<string[]> {
    if (targets.length === 0) return [];
    const errors: string[] = [];
    const start = new Date(`${iso}T00:00:00+08:00`);
    const end = new Date(`${iso}T23:59:59.999+08:00`);

    const qmt = targets.filter((t) => t.source === 'qmt');
    const stocks = [
      ...new Set(
        qmt
          .map((t) => t.formatCode.trim().toUpperCase())
          .filter((s) => QMT_SYMBOL_RE.test(s)),
      ),
    ];
    const basePeriods = [
      ...new Set(
        qmt.flatMap((t) =>
          (periodFilter?.get(`${t.source}:${t.code}`) ?? CORE_PERIODS).map(
            (p) => (p === Period.DAY ? '1d' : '5m') as '1d' | '5m',
          ),
        ),
      ),
    ];
    if (stocks.length > 0 && basePeriods.length > 0) {
      const dlErr = await this.downloadQmtBatch(stocks, basePeriods, day, opts);
      if (dlErr) errors.push(dlErr);
    }

    for (const t of targets) {
      const strategy = this.strategyRegistry.resolve(
        t.source === 'qmt' ? DataSource.QMT : DataSource.TDX,
      );
      const periods =
        periodFilter?.get(`${t.source}:${t.code}`) ?? CORE_PERIODS;
      for (const p of periods) {
        try {
          const cnt = await strategy.collectForSecurity(
            t.security,
            p,
            start,
            end,
          );
          if (
            (p === Period.DAY && cnt >= 1) ||
            (p === Period.FIVE_MIN && cnt >= CORE_EXPECTED_FIVE_MIN_BARS)
          ) {
            this.checkpointManager.advancePeriodAndSecurityCheckpoint(
              t.security.id,
              t.code,
              t.source,
              day,
              p === Period.DAY ? '1d' : '5m',
            );
          }
        } catch (err) {
          errors.push(`${t.source}:${t.code}(${p}): ${toErrorMessage(err)}`);
        }
      }
    }
    return errors;
  }

  private async downloadQmtBatch(
    stocks: readonly string[],
    periods: readonly ('1d' | '5m')[],
    day: string,
    opts?: PostMarketReconcileOptions,
  ): Promise<string | null> {
    const base = (
      this.configService.get<string>('QMT_BASE_URL') || DEFAULT_QMT_BASE_URL
    )
      .trim()
      .replace(/\/+$/, '');
    const deadline = Date.now() + (opts?.downloadTimeoutMs ?? 120_000);
    const pollMs = opts?.downloadPollIntervalMs ?? 2_000;
    const sleep = opts?.sleepFn ?? defaultSleep;
    const digits = normalizeComparableDay(day);
    try {
      const subRes = await fetch(`${base}/v1/qmt/download/batch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stock_list: stocks,
          base_periods: periods,
          start_time: `${digits}000000`,
          end_time: `${digits}235959`,
        }),
        signal: AbortSignal.timeout(30_000),
      });
      if (!subRes.ok) return `qmt_download_http_${subRes.status}`;
      const body = (await subRes.json()) as {
        ok?: boolean;
        data?: { jobs?: Array<{ jobId?: string }> };
        error?: { code?: string };
      };
      if (!body?.ok)
        return `qmt_download_rejected:${body?.error?.code ?? 'unknown'}`;

      const pending = new Set(
        (body.data?.jobs ?? [])
          .map((j) => j.jobId)
          .filter((id): id is string => Boolean(id)),
      );
      while (pending.size > 0 && Date.now() < deadline) {
        for (const id of [...pending]) {
          const r = await fetch(`${base}/v1/qmt/download/${id}`, {
            signal: AbortSignal.timeout(15_000),
          });
          if (!r.ok) return `qmt_download_poll_http_${r.status}`;
          const j = (await r.json()) as { data?: { aggregate?: string } };
          if (j?.data?.aggregate && j.data.aggregate !== 'in_progress')
            pending.delete(id);
        }
        if (pending.size > 0 && pollMs > 0) await sleep(pollMs);
      }
      return pending.size > 0
        ? `qmt_download_timeout:${[...pending].join(',')}`
        : null;
    } catch (err) {
      return `qmt_download_error:${toErrorMessage(err)}`;
    }
  }

  private async findDbGaps(
    targets: readonly ReconciliationSecurityTarget[],
    iso: string,
  ): Promise<PostMarketGapItem[]> {
    if (targets.length === 0) return [];
    const rows = await this.entityManager
      .createQueryBuilder(K, 'k')
      .select('k.securityId', 'securityId')
      .addSelect('k.source', 'source')
      .addSelect('k.period', 'period')
      .addSelect('COUNT(*)', 'cnt')
      .where('k.securityId IN (:...ids)', {
        ids: [...new Set(targets.map((t) => t.security.id))],
      })
      .andWhere('k.period IN (:...periods)', { periods: CORE_PERIODS })
      .andWhere('k.timestamp BETWEEN :start AND :end', {
        start: new Date(`${iso}T00:00:00+08:00`),
        end: new Date(`${iso}T23:59:59.999+08:00`),
      })
      .groupBy('k.securityId')
      .addGroupBy('k.source')
      .addGroupBy('k.period')
      .getRawMany<{
        securityId: number | string;
        source: string;
        period: number | string;
        cnt: number | string;
      }>();

    const counts = new Map(
      rows.map((r) => [
        `${Number(r.securityId)}:${String(r.source).toLowerCase()}:${Number(r.period)}`,
        Number(r.cnt) || 0,
      ]),
    );
    const gaps: PostMarketGapItem[] = [];
    for (const t of targets) {
      const d = counts.get(`${t.security.id}:${t.source}:${Period.DAY}`) ?? 0;
      const m5 =
        counts.get(`${t.security.id}:${t.source}:${Period.FIVE_MIN}`) ?? 0;
      if (d < 1)
        gaps.push({
          code: t.code,
          source: t.source,
          period: '1d',
          actualCount: d,
          expectedCount: 1,
        });
      if (m5 !== CORE_EXPECTED_FIVE_MIN_BARS) {
        gaps.push({
          code: t.code,
          source: t.source,
          period: '5m',
          actualCount: m5,
          expectedCount: CORE_EXPECTED_FIVE_MIN_BARS,
        });
      }
    }
    return gaps;
  }

  private alertFailure(
    day: string,
    checked: number,
    gaps: readonly PostMarketGapItem[],
    errors: readonly string[],
  ): Promise<boolean> {
    const lines = [
      `交易日：${day} | 核验标的：${checked} | 剩余缺口：${gaps.length} | 异常：${errors.length}`,
      ...errors.slice(0, 10).map((e) => `⚠️ ${e}`),
      ...gaps
        .slice(0, 30)
        .map(
          (g) =>
            `❌ ${g.code} | ${g.source} | ${g.period} | ${g.actualCount}/${g.expectedCount}`,
        ),
      '⚡ 排查后可手动调用 POST /v1/collector/post-market-reconcile 重试。',
    ];
    return deliverFeishuOpsPost(
      this.configService,
      buildFeishuPostFromLines(`🔴 15:15 盘后补水复核失败 (${day})`, lines),
      this.logger,
      'PostMarketReconcile',
    );
  }

  private configuredRetryDelayMs(): number {
    const raw = this.configService.get<number | string>(
      'POST_MARKET_RECONCILE_RETRY_DELAY_MS',
    );
    const n =
      raw !== undefined && raw !== null && raw !== '' ? Number(raw) : NaN;
    return Number.isFinite(n) && n >= 0 ? n : 60_000;
  }
}
