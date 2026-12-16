import { Injectable, NotFoundException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { prepareMarketData } from '@app/market-data';
import { decodeEntryAnchorEnvelopeJson } from '@app/portfolio-engine';
import {
  DEFAULT_VIRTUAL_FILL_PORTFOLIO_ID,
  Period,
  Security,
  StrategyAlertEvent,
  StrategyAlertStatus,
  StrategyDefinition,
  StrategyStatus,
  StrategyVersion,
  VirtualFillEventEntity,
  extractSixDigitCode,
  isEtfSecurity,
} from '@app/shared-data';
import { liToYuan } from '@app/strategy';
import { TimezoneService, formatShanghaiDateString } from '@app/timezone';
import { In, Repository } from 'typeorm';
import { IndicatorService } from '../../indicator/indicator.service';
import { StrategyFillReviewQueryDto } from '../dto/strategy-fill-review-query.dto';

const DEFAULT_1D_DAYS = 180;
const DEFAULT_5M_DAYS = 15;
const DAY_MS = 24 * 60 * 60 * 1000;
const DEF_PREFIX_RE = /^def-\d+$/;
const round3 = (n: number): number => Number(n.toFixed(3));
const isRec = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** 将 `entryAnchors`（整数厘字符串）解码为元（保留 3 位小数）；缺失或畸形返回 `null`。 */
export function decodeEntryAnchorsToYuan(rawAnchors: unknown) {
  if (rawAnchors == null) return null;
  try {
    const d = decodeEntryAnchorEnvelopeJson(rawAnchors);
    const toYuan = (li?: bigint) =>
      li !== undefined ? round3(liToYuan(li)) : null;
    return {
      entryPrice: round3(liToYuan(d.signalAnchorPriceLi)),
      defensePrice: toYuan(d.initialDefensePriceLi),
      entryLowPrice: toYuan(d.entryLowLi),
      atr0: toYuan(d.atr0Li),
      originPluginId: d.originPluginId,
    };
  } catch {
    return null;
  }
}

function extractPortfolioMeta(rule?: Record<string, unknown>) {
  const opts = isRec(rule?.options) ? rule.options : undefined;
  const rawPid = opts?.portfolioId ?? rule?.portfolioId;
  const portfolioId =
    typeof rawPid === 'string' && rawPid.trim()
      ? rawPid.trim()
      : DEFAULT_VIRTUAL_FILL_PORTFOLIO_ID;
  const assemblyId =
    typeof rule?.portfolioAssemblyId === 'string' &&
    rule.portfolioAssemblyId.trim()
      ? rule.portfolioAssemblyId.trim()
      : null;
  const srcMap: Record<string, string> = {};
  if (isRec(opts?.sourcesBySecurity)) {
    for (const [k, v] of Object.entries(opts.sourcesBySecurity)) {
      const first = Array.isArray(v) ? v[0] : v;
      if (typeof first === 'string' && first)
        srcMap[extractSixDigitCode(k)] = first;
    }
  }
  return { portfolioId, assemblyId, srcMap };
}

@Injectable()
export class StrategyFillReviewService {
  constructor(
    @InjectRepository(StrategyDefinition)
    private readonly definitionRepo: Repository<StrategyDefinition>,
    @InjectRepository(StrategyVersion)
    private readonly versionRepo: Repository<StrategyVersion>,
    @InjectRepository(Security)
    private readonly securityRepo: Repository<Security>,
    @InjectRepository(VirtualFillEventEntity)
    private readonly virtualFillRepo: Repository<VirtualFillEventEntity>,
    @InjectRepository(StrategyAlertEvent)
    private readonly alertEventRepo: Repository<StrategyAlertEvent>,
    private readonly indicatorService: IndicatorService,
    private readonly timezoneService: TimezoneService,
  ) {}

  async listActivePortfolioStrategies() {
    const defs = await this.definitionRepo.find({
      where: { status: StrategyStatus.ENABLED },
      order: { id: 'DESC' },
    });
    if (defs.length === 0) return [];

    const verIds = defs
      .map((d) => d.currentVersionId)
      .filter((id): id is number => id != null);
    const versions = verIds.length
      ? await this.versionRepo.find({ where: { id: In(verIds) } })
      : [];
    const verMap = new Map(versions.map((v) => [v.id, v]));

    const allCodes = [
      ...new Set(
        defs.flatMap((d) => (d.targetUniverse ?? []).map(extractSixDigitCode)),
      ),
    ];
    const securities = allCodes.length
      ? await this.securityRepo.find({
          where: { code: In(allCodes) },
          relations: ['sourceConfigs'],
        })
      : [];
    const secMap = new Map(securities.map((s) => [s.code, s]));

    return defs.map((def) => {
      const ver =
        def.currentVersionId != null
          ? verMap.get(def.currentVersionId)
          : undefined;
      const meta = extractPortfolioMeta(ver?.rule);
      const codes = [
        ...new Set(
          (def.targetUniverse ?? []).map(extractSixDigitCode).filter(Boolean),
        ),
      ];
      return {
        definitionId: def.id,
        strategyId: meta.assemblyId ?? `def-${def.id}`,
        portfolioId: meta.portfolioId,
        isPortfolioAssembly: meta.assemblyId !== null,
        name: def.name,
        periods: def.periods ?? [],
        sources: (def.sources ?? []).map(String),
        securities: codes.map((code) => {
          const sec = secMap.get(code);
          const isEtf = isEtfSecurity(code);
          const cfgSrc = sec?.sourceConfigs
            ?.filter((c) => c.enabled)
            .sort((a, b) => b.priority - a.priority)[0]?.source;
          return {
            code,
            name: sec?.name || code,
            source: String(
              meta.srcMap[code] ?? cfgSrc ?? def.sources?.[0] ?? 'qmt',
            ),
            isEtf,
            pricePrecision: isEtf ? 3 : 2,
          };
        }),
      };
    });
  }

  async getFillReview(query: StrategyFillReviewQueryDto) {
    const sixDigit = extractSixDigitCode(query.securityCode);
    const security =
      (await this.securityRepo.findOneBy({ code: sixDigit })) ??
      (await this.securityRepo.findOneBy({ code: query.securityCode }));
    if (!security)
      throw new NotFoundException(`Security ${query.securityCode} not found`);

    const periodEnum = query.period === '5m' ? Period.FIVE_MIN : Period.DAY;
    const now = new Date();
    const startAt = query.startDate
      ? this.timezoneService.parseDateString(query.startDate)
      : new Date(
          now.getTime() -
            (query.period === '5m' ? DEFAULT_5M_DAYS : DEFAULT_1D_DAYS) *
              DAY_MS,
        );
    const endBase = query.endDate
      ? this.timezoneService.parseDateString(query.endDate)
      : now;
    const endAt = new Date(
      endBase.getTime() +
        (query.endDate && !query.endDate.includes(' ') ? DAY_MS : 1000),
    );

    const rawBars = await this.indicatorService.findKData({
      code: security.code,
      period: periodEnum,
      startDate: startAt,
      endDate: endAt,
    });
    const pipeline = prepareMarketData({
      rawBars,
      period: periodEnum,
      requiredBars: rawBars.length || 1,
      windowStartAt: startAt,
      windowEndAt: endAt,
    });
    const bars = pipeline.projected.flatMap((bar) => {
      const eff = bar.ohlc.effective;
      if (!eff) return [];
      return [
        {
          time: bar.rawBar.timestamp.toISOString(),
          open: eff.open,
          high: eff.high,
          low: eff.low,
          close: eff.close,
          volume:
            bar.volume.effective != null ? Number(bar.volume.effective) : null,
          amount:
            bar.amount.effective != null ? Number(bar.amount.effective) : null,
        },
      ];
    });

    const qb = this.virtualFillRepo
      .createQueryBuilder('vfe')
      .where(
        '(vfe.securityId = :securityId OR vfe.securityCode IN (:...codes))',
        {
          securityId: security.id,
          codes: [...new Set([query.securityCode, security.code, sixDigit])],
        },
      );
    if (query.portfolioId)
      qb.andWhere('vfe.portfolioId = :pid', { pid: query.portfolioId });
    if (query.strategyId) {
      qb.andWhere(
        DEF_PREFIX_RE.test(query.strategyId)
          ? '(vfe.strategyId = :sid OR vfe.strategyId LIKE :sp)'
          : 'vfe.strategyId = :sid',
        { sid: query.strategyId, sp: `${query.strategyId}-%` },
      );
    }
    if (query.startDate)
      qb.andWhere('vfe.tradingDay >= :sd', {
        sd: formatShanghaiDateString(startAt),
      });
    if (query.endDate)
      qb.andWhere('vfe.tradingDay <= :ed', {
        ed: formatShanghaiDateString(endBase),
      });

    const rows = await qb
      .orderBy('vfe.tradingDay', 'ASC')
      .addOrderBy('vfe.id', 'ASC')
      .getMany();
    const alertIds = [
      ...new Set(
        rows
          .map((r) => Number(r.alertEventId))
          .filter((id) => Number.isInteger(id) && id > 0),
      ),
    ];
    const alerts = alertIds.length
      ? await this.alertEventRepo.find({
          where: { id: In(alertIds) },
          relations: ['strategySignal'],
        })
      : [];
    const alertMap = new Map(alerts.map((a) => [String(a.id), a]));
    const isEtf = isEtfSecurity(security.code);
    return {
      schemaVersion: 1 as const,
      source: 'live' as const,
      securityCode: security.code,
      securityName: security.name,
      isEtf,
      pricePrecision: isEtf ? 3 : 2,
      period: query.period,
      bars,
      decisions: [],
      fills: rows.map((row) => {
        const inst = isRec(row.instruction) ? row.instruction : {};
        const fillTime =
          typeof inst.fillTime === 'string' && inst.fillTime
            ? inst.fillTime
            : row.createdAt.toISOString();
        const alert = alertMap.get(String(row.alertEventId));
        const signalTime = alert?.strategySignal?.signalTime?.toISOString();
        const alertSentAt =
          alert?.status === StrategyAlertStatus.DELIVERED && alert.updatedAt
            ? alert.updatedAt.toISOString()
            : undefined;
        return {
          id: row.id,
          tradingDay: row.tradingDay,
          fillTime,
          side: row.side,
          price: round3(Number(row.price)),
          shares: row.quantity,
          reason:
            typeof inst.reason === 'string' && inst.reason
              ? inst.reason
              : row.side,
          strategyId: row.strategyId,
          portfolioId: row.portfolioId,
          entryAnchors: decodeEntryAnchorsToYuan(inst.entryAnchors),
          ...(signalTime || alertSentAt
            ? {
                pipeline: {
                  ...(signalTime ? { signalTime } : {}),
                  fillTime,
                  ...(alertSentAt ? { alertSentAt } : {}),
                },
              }
            : {}),
        };
      }),
    };
  }
}
