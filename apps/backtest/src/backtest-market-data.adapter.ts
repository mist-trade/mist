import { Injectable, Optional } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, isBacktestSource, K } from '@app/shared-data';
import { isValidDate, normalizeSecurityCode } from '@app/utils';
import {
  loadCanonicalWindow,
  mapKToStrategyBar,
  readCanonicalPage,
  resolveSegments,
  SecurityIdentityMap,
  type CanonicalSegmentRead,
  type CanonicalSegmentReader,
  type ReplayDataSelection,
  type ReplaySecurityTarget,
  type ResolvedSegment,
  type StrategyBar,
  type StrategyHistorySource,
  type StrategyReplayMarketDataPort,
  type StrategyReplayPage,
  type StrategyReplayPageCriteria,
  type StrategyReplayWindow,
  type StrategyReplayWindowCriteria,
} from '@app/market-data';
import { CanonicalPolicyLoader } from '@app/strategy';
import { LessThan } from 'typeorm';
import type { Repository } from 'typeorm';

export const BACKTEST_REPLAY_PAGE_SIZE = 1_000;

const CANONICAL_SELECTION_KIND = 'canonical';
const REPLAY_ALIAS = 'k';
const REPLAY_ORDER = { ASC: 'ASC', DESC: 'DESC' } as const;
const REPLAY_PREDICATE = {
  SECURITY_ID: 'k.securityId = :securityId',
  SOURCE: 'k.source = :source',
  PERIOD: 'k.period = :period',
  START_AT: 'k.timestamp >= :startAt',
  END_AT: 'k.timestamp <= :endAt',
  AFTER_TIMESTAMP: 'k.timestamp > :afterTimestamp',
  FROM: 'k.timestamp >= :from',
  BEFORE: 'k.timestamp < :before',
  AFTER: 'k.timestamp > :after',
} as const;
const REPLAY_COLUMN = { TIMESTAMP: 'k.timestamp' } as const;
const REPLAY_QMT_EXT_RELATION = 'k.kExtensionQmt';
const REPLAY_QMT_EXT_ALIAS = 'kExtQmt';
const REPLAY_QMT_EXT_COLUMNS = ['kExtQmt.id', 'kExtQmt.suspendFlag'] as const;

const REPLAY_BAR_COLUMNS = [
  'k.id',
  'k.source',
  'k.period',
  'k.timestamp',
  'k.open',
  'k.high',
  'k.low',
  'k.close',
  'k.volume',
  'k.amount',
] as const;

/**
 * Replay market data for backtests.
 *
 * Canonical runs are assembled from the external splice policy: the caller never
 * picks a provider, and segments are read straight from `k`. The provider
 * variant only exists to replay runs created before the canonical contract.
 */
@Injectable()
export class BacktestMarketDataAdapter implements StrategyReplayMarketDataPort {
  private readonly identityMap: SecurityIdentityMap;

  private readonly segmentReader: CanonicalSegmentReader = {
    read: (params) => this.readSegment(params),
  };

  constructor(
    @InjectRepository(K) private readonly repository: Repository<K>,
    @Optional() identityMap?: SecurityIdentityMap,
  ) {
    this.identityMap = identityMap ?? new SecurityIdentityMap();
  }

  public getIdentityMap(): SecurityIdentityMap {
    return this.identityMap;
  }

  async loadReplayWindow(
    criteria: StrategyReplayWindowCriteria,
  ): Promise<StrategyReplayWindow> {
    assertWindowCriteria(criteria);
    const { securityId, securityCode } = await this.resolveIdentity(criteria);

    if (criteria.selection.kind === CANONICAL_SELECTION_KIND) {
      const segments = resolveCanonicalSegments(criteria, securityCode);
      const bars = await loadCanonicalWindow(this.segmentReader, segments, {
        securityId,
        ...(securityCode ? { securityCode } : {}),
        period: criteria.period,
        endAt: criteria.endAt,
        requiredBars: criteria.requiredBars,
      });
      return { bars };
    }

    const rows = await this.repository.find({
      where: {
        securityId,
        source: toDataSource(criteria.selection.source),
        period: criteria.period,
        timestamp: LessThan(criteria.endAt),
      },
      relations: { kExtensionQmt: true },
      order: { timestamp: 'DESC' },
      take: criteria.requiredBars,
    });
    return {
      bars: rows
        .reverse()
        .map((row) => mapKToStrategyBar(row, { securityCode })),
    };
  }

  async readReplayPage(
    criteria: StrategyReplayPageCriteria,
  ): Promise<StrategyReplayPage> {
    assertCriteria(criteria);
    const { securityId, securityCode } = await this.resolveIdentity(criteria);

    if (criteria.selection.kind === CANONICAL_SELECTION_KIND) {
      const segments = resolveCanonicalSegments(criteria, securityCode);
      return readCanonicalPage(this.segmentReader, segments, {
        securityId,
        ...(securityCode ? { securityCode } : {}),
        period: criteria.period,
        startAt: criteria.startAt,
        endAt: criteria.endAt,
        ...(criteria.afterTimestamp
          ? { afterTimestamp: criteria.afterTimestamp }
          : {}),
        limit: BACKTEST_REPLAY_PAGE_SIZE,
      });
    }

    const query = this.repository
      .createQueryBuilder(REPLAY_ALIAS)
      .select([...REPLAY_BAR_COLUMNS])
      .addSelect('k.securityId')
      .leftJoin(REPLAY_QMT_EXT_RELATION, REPLAY_QMT_EXT_ALIAS)
      .addSelect([...REPLAY_QMT_EXT_COLUMNS])
      .where(REPLAY_PREDICATE.SECURITY_ID, {
        securityId,
      })
      .andWhere(REPLAY_PREDICATE.SOURCE, {
        source: criteria.selection.source,
      })
      .andWhere(REPLAY_PREDICATE.PERIOD, { period: criteria.period })
      .andWhere(REPLAY_PREDICATE.START_AT, { startAt: criteria.startAt })
      .andWhere(REPLAY_PREDICATE.END_AT, { endAt: criteria.endAt });

    if (criteria.afterTimestamp) {
      query.andWhere(REPLAY_PREDICATE.AFTER_TIMESTAMP, {
        afterTimestamp: criteria.afterTimestamp,
      });
    }

    query
      .orderBy(REPLAY_COLUMN.TIMESTAMP, REPLAY_ORDER.ASC)
      .limit(BACKTEST_REPLAY_PAGE_SIZE);

    const rows = await query.getMany();
    const bars = rows.map((row) => mapKToStrategyBar(row, { securityCode }));
    return {
      bars,
      nextAfterTimestamp:
        bars.length === BACKTEST_REPLAY_PAGE_SIZE
          ? new Date(bars[bars.length - 1].timestamp.getTime())
          : null,
    };
  }

  private async resolveIdentity(criteria: ReplaySecurityTarget): Promise<{
    readonly securityId: number;
    readonly securityCode?: string;
  }> {
    if ('securityCode' in criteria && criteria.securityCode !== undefined) {
      const securityCode = criteria.securityCode.trim();
      const securityId =
        this.identityMap.findId(securityCode) ??
        (await this.resolveSecurityId(securityCode));
      return { securityId, securityCode };
    }
    const securityId = criteria.securityId!;
    return {
      securityId,
      securityCode: this.identityMap.findCode(securityId),
    };
  }

  private async resolveSecurityId(securityCode: string): Promise<number> {
    const trimmed = securityCode.trim();
    const canonical = normalizeSecurityCode(trimmed);
    const candidates =
      canonical && canonical !== trimmed ? [trimmed, canonical] : [trimmed];
    const row = await this.repository
      .createQueryBuilder(REPLAY_ALIAS)
      .leftJoin('k.security', 'security')
      .select('k.securityId', 'securityId')
      .addSelect('security.code', 'code')
      .where('security.code IN (:...codes)', { codes: candidates })
      .limit(1)
      .getRawOne<{ securityId: number; code?: string }>();
    if (
      !row ||
      typeof row.securityId !== 'number' ||
      !Number.isSafeInteger(row.securityId) ||
      row.securityId <= 0
    ) {
      throw new Error(
        `security "${securityCode}" not found for replay market-data query`,
      );
    }
    this.identityMap.register(row.securityId, row.code ?? trimmed);
    return this.identityMap.requireId(securityCode);
  }

  private async readSegment(
    params: CanonicalSegmentRead,
  ): Promise<readonly StrategyBar[]> {
    const query = this.repository
      .createQueryBuilder(REPLAY_ALIAS)
      .select([...REPLAY_BAR_COLUMNS])
      .addSelect('k.securityId')
      .leftJoin(REPLAY_QMT_EXT_RELATION, REPLAY_QMT_EXT_ALIAS)
      .addSelect([...REPLAY_QMT_EXT_COLUMNS])
      .where(REPLAY_PREDICATE.SECURITY_ID, {
        securityId: params.securityId,
      })
      .andWhere(REPLAY_PREDICATE.SOURCE, { source: params.source })
      .andWhere(REPLAY_PREDICATE.PERIOD, { period: params.period });

    if (params.from) {
      query.andWhere(REPLAY_PREDICATE.FROM, { from: params.from });
    }
    if (params.before) {
      query.andWhere(REPLAY_PREDICATE.BEFORE, { before: params.before });
    }
    if (params.afterTimestamp) {
      query.andWhere(REPLAY_PREDICATE.AFTER, {
        after: params.afterTimestamp,
      });
    }

    query
      .orderBy(
        REPLAY_COLUMN.TIMESTAMP,
        params.order === 'asc' ? REPLAY_ORDER.ASC : REPLAY_ORDER.DESC,
      )
      .limit(params.limit);

    const rows = await query.getMany();
    return rows.map((row) =>
      mapKToStrategyBar(row, { securityCode: params.securityCode }),
    );
  }
}

function resolveCanonicalSegments(
  criteria: StrategyReplayWindowCriteria | StrategyReplayPageCriteria,
  resolvedSecurityCode?: string,
): readonly ResolvedSegment[] {
  const code = resolvedSecurityCode ?? criteria.securityCode;
  if (!code) {
    throw new TypeError(
      'canonical replay requires securityCode to resolve the splice policy',
    );
  }
  const policy = CanonicalPolicyLoader.load();
  return resolveSegments(policy, code, criteria.period);
}

function assertReplayTarget(
  target: ReplaySecurityTarget,
  context: 'replay' | 'replay window',
): void {
  const hasCode = target.securityCode !== undefined;
  const hasId = target.securityId !== undefined;
  if (hasCode === hasId) {
    throw new TypeError(
      `${context} criteria must specify exactly one of securityCode or securityId`,
    );
  }
  if (hasCode) {
    if (
      typeof target.securityCode !== 'string' ||
      target.securityCode.trim().length === 0
    ) {
      throw new TypeError(`${context} securityCode must be a non-empty string`);
    }
    return;
  }
  if (
    typeof target.securityId !== 'number' ||
    !Number.isSafeInteger(target.securityId) ||
    target.securityId <= 0
  ) {
    throw new TypeError(
      `${context} securityId must be a positive safe integer`,
    );
  }
}

function assertCriteria(criteria: StrategyReplayPageCriteria): void {
  assertReplayTarget(criteria, 'replay');
  if (!Number.isSafeInteger(criteria.period) || criteria.period <= 0) {
    throw new TypeError('replay period must be a positive safe integer');
  }
  assertSelection(criteria.selection);
  if (!isValidDate(criteria.startAt) || !isValidDate(criteria.endAt)) {
    throw new TypeError('replay range requires valid dates');
  }
  if (criteria.startAt > criteria.endAt) {
    throw new RangeError('replay startAt must not be after endAt');
  }
  if (criteria.afterTimestamp && !isValidDate(criteria.afterTimestamp)) {
    throw new TypeError('replay cursor requires a valid date');
  }
}

function assertWindowCriteria(criteria: StrategyReplayWindowCriteria): void {
  assertReplayTarget(criteria, 'replay window');
  if (!Number.isSafeInteger(criteria.period) || criteria.period <= 0) {
    throw new TypeError('replay window period must be a positive safe integer');
  }
  assertSelection(criteria.selection);
  if (!isValidDate(criteria.endAt)) {
    throw new TypeError('replay window endAt must be a valid date');
  }
  if (
    !Number.isSafeInteger(criteria.requiredBars) ||
    criteria.requiredBars <= 0
  ) {
    throw new TypeError(
      'replay window requiredBars must be a positive safe integer',
    );
  }
}

function assertSelection(selection: ReplayDataSelection): void {
  if (selection.kind === CANONICAL_SELECTION_KIND) return;
  if (!isBacktestSource(selection.source)) {
    throw new TypeError(
      'legacy replay source must be tdx, qmt or a vendor source',
    );
  }
}

function toDataSource(source: StrategyHistorySource): DataSource {
  return source as DataSource;
}
