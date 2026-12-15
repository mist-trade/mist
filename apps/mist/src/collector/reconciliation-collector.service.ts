import {
  BadRequestException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { EntityManager, Repository } from 'typeorm';
import {
  CollectorSyncEvent,
  CollectorSyncStatus,
  CollectorVerificationStatus,
  DataSource,
  Period,
  RealtimeSubscriptionAssignment,
  Security,
  SecurityStatus,
} from '@app/shared-data';
import {
  ASIA_SHANGHAI_TIMEZONE,
  getShanghaiHourAndMinute,
  TimezoneService,
} from '@app/timezone';
import { normalizeSecurityCode } from '@app/utils';
import { BaseKInput, saveBaseK } from '../sources/k-save.helper';
import { normalizePushBarQuantities } from '../sources/k-quantity-normalization';
import { PushBarsDto } from './dto/reconciliation.dto';
import {
  KlineVerificationValidator,
  BarData,
} from './helpers/kline-verification.validator';
import {
  SyncCheckpointManager,
  normalizeComparableDay,
} from './helpers/sync-checkpoint.manager';
import { addDays, subDays } from 'date-fns';
import { toZonedTime } from 'date-fns-tz';

export const CORE_EXPECTED_FIVE_MIN_BARS = 48;

export interface ReconciliationSecurityTarget {
  security: Security;
  code: string;
  formatCode: string;
  source: 'tdx' | 'qmt';
}

export interface SyncManifestItem {
  securityId: number;
  symbol: string;
  code: string;
  periods: string[];
  startDate: string;
  endDate: string;
}

export interface SyncManifestResponse {
  source: 'tdx' | 'qmt';
  generatedAt: string;
  targetTradingDay: string;
  items: SyncManifestItem[];
}

export interface PushBarsResult {
  success: boolean;
  securityId: number;
  symbol: string;
  period: string;
  barsSaved: number;
  verification: {
    status: 'PASSED' | 'FAILED';
    reasons: string[];
  };
  checkpointAdvanced: boolean;
  verifiedUntil?: string;
}

@Injectable()
export class ReconciliationCollectorService {
  private readonly logger = new Logger(ReconciliationCollectorService.name);

  constructor(
    private readonly entityManager: EntityManager,
    @InjectRepository(RealtimeSubscriptionAssignment)
    private readonly assignmentRepo: Repository<RealtimeSubscriptionAssignment>,
    @InjectRepository(Security)
    private readonly securityRepo: Repository<Security>,
    @InjectRepository(CollectorSyncEvent)
    private readonly syncEventRepo: Repository<CollectorSyncEvent>,
    private readonly timezoneService: TimezoneService,
    private readonly checkpointManager: SyncCheckpointManager,
    private readonly validator: KlineVerificationValidator,
  ) {}

  /**
   * 解析指定 source 归属的所有活跃补水标的（含各源专属核心指数）
   */
  async resolveTargetSecurities(
    source: 'tdx' | 'qmt',
  ): Promise<Map<string, ReconciliationSecurityTarget>> {
    const dataSourceEnum = source === 'tdx' ? DataSource.TDX : DataSource.QMT;
    const assignments = await this.assignmentRepo.find({
      relations: ['sourceConfig', 'security'],
      where: {
        sourceConfig: {
          source: dataSourceEnum,
        },
      },
    });

    const securitiesMap = new Map<string, ReconciliationSecurityTarget>();
    for (const a of assignments) {
      if (
        a.security &&
        a.security.code &&
        (a.security.status == null ||
          a.security.status === SecurityStatus.ACTIVE)
      ) {
        const formatCode =
          a.sourceConfig?.formatCode?.trim() || a.security.code;
        securitiesMap.set(a.security.code, {
          security: a.security,
          code: a.security.code,
          formatCode,
          source,
        });
      }
    }

    const dedicatedIndices =
      source === 'tdx' ? ['880003'] : ['000001', '399006', '000688'];
    for (const idxCode of dedicatedIndices) {
      if (!securitiesMap.has(idxCode)) {
        const idxSec = await this.securityRepo.findOne({
          where: { code: idxCode },
          relations: ['sourceConfigs'],
        });
        if (
          idxSec &&
          (idxSec.status == null || idxSec.status === SecurityStatus.ACTIVE)
        ) {
          const config = idxSec.sourceConfigs?.find(
            (c) => c.source === dataSourceEnum && c.enabled,
          );
          const formatCode = config?.formatCode?.trim() || idxSec.code;
          securitiesMap.set(idxCode, {
            security: idxSec,
            code: idxCode,
            formatCode,
            source,
          });
        }
      }
    }

    return securitiesMap;
  }

  /**
   * 生成指定边缘数据源的增量补全清单 (Sync Manifest)
   */
  async generateManifest(sourceParam: string): Promise<SyncManifestResponse> {
    const sourceLower = sourceParam?.toLowerCase();
    if (sourceLower !== 'tdx' && sourceLower !== 'qmt') {
      throw new BadRequestException(
        `Invalid source parameter: '${sourceParam}'. Must be 'tdx' or 'qmt'.`,
      );
    }
    const source = sourceLower as 'tdx' | 'qmt';

    const now = this.timezoneService.getCurrentBeijingTime();
    const isTradingDay = await this.timezoneService.isTradingDay(now);

    let targetDate: Date;
    // 当日收盘后（>= 15:00）且为交易日，以当日为最新闭合日；否则取前一交易日
    const { hour } = getShanghaiHourAndMinute(now);
    if (isTradingDay && hour >= 15) {
      targetDate = now;
    } else {
      const prevTradingDay =
        await this.timezoneService.resolvePreviousTradingDay(now);
      targetDate = prevTradingDay ?? now;
    }

    const targetTradingDay = this.timezoneService.formatTradingDay(targetDate);
    const comparableTarget = normalizeComparableDay(targetTradingDay);

    // 1 & 2. 获取池子 B 活跃订阅标的及专属核心指数
    const securitiesMap = await this.resolveTargetSecurities(source);

    // 3. 周期定义（方案 A：收敛为 DAY, 5m, 30m，排除 1m）
    const periods = ['1d', '5m', '30m'];
    const zonedTarget = toZonedTime(targetDate, ASIA_SHANGHAI_TIMEZONE);
    if (zonedTarget.getDay() === 5) {
      periods.push('1w');
    }
    const tomorrow = addDays(zonedTarget, 1);
    if (tomorrow.getMonth() !== zonedTarget.getMonth()) {
      periods.push('1M');
    }

    // 4. 按 (source, code, period) 过滤缺口：避免 1d 已落库时误跳过缺帧的 5m
    const items: SyncManifestItem[] = [];
    for (const [code, entry] of securitiesMap.entries()) {
      const missingPeriods = periods.filter((p) => {
        const periodCp = this.checkpointManager.getCheckpoint(source, code, p);
        return (
          !periodCp ||
          normalizeComparableDay(periodCp.verifiedUntil) < comparableTarget
        );
      });
      if (missingPeriods.length === 0) {
        continue;
      }

      const earliestCp = missingPeriods
        .map(
          (p) =>
            this.checkpointManager.getCheckpoint(source, code, p)
              ?.verifiedUntil ??
            this.checkpointManager.getCheckpoint(source, code)?.verifiedUntil,
        )
        .filter((d): d is string => Boolean(d))
        .sort((a, b) =>
          normalizeComparableDay(a).localeCompare(normalizeComparableDay(b)),
        )[0];

      const startDate =
        earliestCp ??
        this.timezoneService.formatTradingDay(subDays(targetDate, 30));

      items.push({
        securityId: entry.security.id,
        symbol: entry.formatCode,
        code,
        periods: missingPeriods,
        startDate,
        endDate: targetTradingDay,
      });
    }

    return {
      source,
      generatedAt: now.toISOString(),
      targetTradingDay,
      items,
    };
  }

  /**
   * 接收边缘端分批推送的 K 线，执行 4 级校验与入库，并推进水位
   */
  async pushBars(dto: PushBarsDto): Promise<PushBarsResult> {
    const rawSymbol = dto.symbol.trim();
    // 兼容可能传入的带市场前缀/后缀 symbol（如 600000.SH / SH600000 -> 600000）
    const cleanCode = normalizeSecurityCode(rawSymbol);

    const security = await this.securityRepo.findOne({
      where: [{ code: cleanCode }, { code: rawSymbol }],
    });
    if (!security) {
      throw new NotFoundException(
        `Security not found for symbol '${dto.symbol}'`,
      );
    }

    const periodEnum = this.resolvePeriod(dto.period);
    const sourceEnum =
      dto.source.toLowerCase() === 'tdx' ? DataSource.TDX : DataSource.QMT;

    // 1. 停牌免死判定 (Level 4)
    if (dto.bars.length === 0) {
      if (this.validator.isSuspendedExempt(security, 0)) {
        return {
          success: true,
          securityId: security.id,
          symbol: security.code,
          period: dto.period,
          barsSaved: 0,
          verification: {
            status: 'PASSED',
            reasons: ['Suspension exempt: 0 bars on suspended security'],
          },
          checkpointAdvanced: false,
        };
      }
      throw new BadRequestException(
        'Empty bars payload received for non-suspended security',
      );
    }

    // 2. 单 Bar 几何因果律校验 (Level 1)
    const geomResult = this.validator.verifyGeometry(dto.bars as BarData[]);
    if (!geomResult.passed) {
      await this.recordSyncEvent(
        dto.source,
        security,
        dto.period,
        dto.bars.length,
        0,
        null,
        null,
        CollectorSyncStatus.FAILED,
        CollectorVerificationStatus.FAILED,
        `Level 1 Geometry Failed: ${geomResult.errors.join('; ')}`,
      );
      throw new BadRequestException(
        `Bar geometry validation failed: ${geomResult.errors.join('; ')}`,
      );
    }

    // 3. 条数单调性校验 (Level 2)
    const monoResult = this.validator.verifyMonotonicityAndCount(
      dto.bars as BarData[],
      periodEnum,
    );
    if (!monoResult.passed) {
      await this.recordSyncEvent(
        dto.source,
        security,
        dto.period,
        dto.bars.length,
        0,
        null,
        null,
        CollectorSyncStatus.FAILED,
        CollectorVerificationStatus.FAILED,
        `Level 2 Monotonicity Failed: ${monoResult.errors.join('; ')}`,
      );
      throw new BadRequestException(
        `Monotonicity validation failed: ${monoResult.errors.join('; ')}`,
      );
    }

    // 4. 转换标准入库实体并执行事务入库（复用 write-layer 量纲契约：QMT 手→股 ×100，TDX 万元→元 ×10000）
    const baseKInputs: BaseKInput[] = dto.bars.map((b) => {
      const rawTs = b.timestamp;
      const ms = rawTs < 1e11 ? rawTs * 1000 : rawTs;
      const { volume, amount } = normalizePushBarQuantities(
        sourceEnum,
        b.volume,
        b.amount,
      );
      return {
        timestamp: new Date(ms),
        open: b.open,
        high: b.high,
        low: b.low,
        close: b.close,
        volume,
        amount,
      };
    });

    const startTime = baseKInputs[0]?.timestamp.toISOString();
    const endTime =
      baseKInputs[baseKInputs.length - 1]?.timestamp.toISOString();

    let savedCount = 0;
    await this.entityManager.transaction(async (manager) => {
      const savedMap = await saveBaseK(
        manager,
        baseKInputs,
        security,
        sourceEnum,
        periodEnum,
      );
      savedCount = savedMap.size;

      const event = manager.create(CollectorSyncEvent, {
        source: dto.source.toLowerCase(),
        securityId: security.id,
        symbol: security.code,
        period: dto.period,
        barsReceived: dto.bars.length,
        barsSaved: savedCount,
        startTime,
        endTime,
        status: CollectorSyncStatus.SUCCESS,
        verificationStatus: CollectorVerificationStatus.PASSED,
        errorMessage: null,
      });
      await manager.save(CollectorSyncEvent, event);
    });

    // 5. 按周期推进检查点水位；仅当当日 1d 与 5m(48根) 均达标后才推进标的级水位
    let checkpointAdvanced = false;
    let verifiedUntil: string | undefined;
    if (baseKInputs.length > 0) {
      const latestDay = this.timezoneService.formatTradingDay(
        baseKInputs[baseKInputs.length - 1].timestamp,
      );
      const periodKey = this.toPeriodCheckpointKey(periodEnum);
      const eligible =
        periodKey !== null &&
        (periodEnum !== Period.FIVE_MIN ||
          baseKInputs.filter(
            (b) =>
              this.timezoneService.formatTradingDay(b.timestamp) === latestDay,
          ).length >= CORE_EXPECTED_FIVE_MIN_BARS);

      if (eligible) {
        checkpointAdvanced =
          this.checkpointManager.advancePeriodAndSecurityCheckpoint(
            security.id,
            security.code,
            dto.source.toLowerCase(),
            latestDay,
            periodKey,
          );
        if (checkpointAdvanced) {
          verifiedUntil = latestDay;
        }
      }
    }

    return {
      success: true,
      securityId: security.id,
      symbol: security.code,
      period: dto.period,
      barsSaved: savedCount,
      verification: {
        status: 'PASSED',
        reasons: [],
      },
      checkpointAdvanced,
      verifiedUntil,
    };
  }

  private toPeriodCheckpointKey(period: Period): string | null {
    switch (period) {
      case Period.DAY:
        return '1d';
      case Period.FIVE_MIN:
        return '5m';
      case Period.THIRTY_MIN:
        return '30m';
      case Period.WEEK:
        return '1w';
      case Period.MONTH:
        return '1M';
      default:
        return null;
    }
  }

  private resolvePeriod(p: string): Period {
    const trimmed = p.trim();
    if (trimmed === '1M') {
      return Period.MONTH;
    }
    if (trimmed === '1m' || trimmed.toLowerCase() === '1min') {
      throw new BadRequestException(
        `Unsupported period '${p}': 1m historical collection is prohibited under Plan A`,
      );
    }
    const normalized = trimmed.toLowerCase();
    if (normalized === '1d' || normalized === 'day' || normalized === 'd') {
      return Period.DAY;
    }
    if (normalized === '5m') {
      return Period.FIVE_MIN;
    }
    if (normalized === '30m') {
      return Period.THIRTY_MIN;
    }
    if (normalized === '1w' || normalized === 'week' || normalized === 'w') {
      return Period.WEEK;
    }
    if (normalized === 'month' || normalized === 'm') {
      return Period.MONTH;
    }
    throw new BadRequestException(`Unsupported period: '${p}'`);
  }

  private async recordSyncEvent(
    source: string,
    security: Security,
    period: string,
    barsReceived: number,
    barsSaved: number,
    startTime: string | null,
    endTime: string | null,
    status: CollectorSyncStatus,
    verificationStatus: CollectorVerificationStatus,
    errorMessage: string | null,
  ): Promise<void> {
    try {
      const event = this.syncEventRepo.create({
        source: source.toLowerCase(),
        securityId: security.id,
        symbol: security.code,
        period,
        barsReceived,
        barsSaved,
        startTime,
        endTime,
        status,
        verificationStatus,
        errorMessage,
      });
      await this.syncEventRepo.save(event);
    } catch (err) {
      this.logger.error(`Failed to record collector sync event: ${err}`);
    }
  }
}
