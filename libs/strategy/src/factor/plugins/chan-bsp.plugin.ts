import {
  BiStatus,
  BiType,
  ChanCore,
  ChanBspType,
  DuanStatus,
  DuanType,
  FenxingType,
  TrendDirection,
  type ChanBi,
  type ChanBspUnit,
  type ChanDivergenceZhongshu,
  type ChanK,
} from '@app/chancore';
import {
  computeChanUnitForces,
  checkZhongshuZeroRetracement,
  computeMacdSeries,
  type ChanForcePrecomputedContext,
} from '@app/indicators';
import {
  detectLatestConfirmedFenxing,
  type ConfirmedFenxingResult,
} from '../../analysis/chan-fenxing-trigger';
import { readContextSeries } from '../../kernel/availability';
import { toChanKSeries } from '../../analysis/pure-bar-mapper';
import type {
  FactorContext,
  FactorOpinion,
  FactorPlugin,
} from '../factor.types';
import {
  DECISION_ACTIONS,
  CHAN_BSP_UNITS,
  CHAN_BSP_DIRECTIONS,
  DEFAULT_REQUIRED_BARS_DUAN,
  DEFAULT_REQUIRED_BARS_BI,
  CANDIDATE_BSP_TYPES,
  FACTOR_EVALUATION_SCOPE_SYMBOL,
} from '../../strategy.constants';

export type ChanBspUnitLevel = 'bi' | 'duan';

export type ChanBspDirection = 'buy' | 'sell' | 'both';

export interface ChanBspPluginParams {
  readonly units?: ChanBspUnitLevel;
  readonly direction?: ChanBspDirection;
  readonly points?: {
    readonly first?: boolean;
    readonly second?: boolean;
    readonly third?: boolean;
  };
  readonly requiredBarCount?: number;
  readonly deduplicate?: boolean;
  readonly requireConfirmedFenxing?: boolean;
}

export interface ChanBspDetectedEvent {
  readonly type: ChanBspType;
  readonly units: ChanBspUnitLevel;
  readonly time: Date;
  readonly price: number;
  readonly zhongshuIndex: number | null;
  readonly zg: number | null;
  readonly zd: number | null;
  readonly unitIndex: number;
}

export interface ChanZhongshuGeometry {
  readonly index: number;
  readonly zg: number;
  readonly zd: number;
  readonly gg: number;
  readonly dd: number;
  readonly startTime?: string;
  readonly endTime?: string;
  readonly trend?: string;
  readonly direction?: 'UP' | 'DOWN' | 'NONE';
  readonly expanded?: boolean;
  readonly extended?: boolean;
}

export interface ChanBiGeometry {
  readonly index: number;
  readonly type?: string;
  readonly status?: number;
  readonly high: number;
  readonly low: number;
  readonly startPrice: number;
  readonly endPrice: number;
  readonly startTime: string;
  readonly endTime: string;
  readonly trend?: string;
}

export interface ChanMergedKGeometry {
  readonly index: number;
  readonly high: number;
  readonly low: number;
  readonly startTime: string;
  readonly endTime: string;
  readonly trend: string;
  readonly mergedCount: number;
}

export interface ChanGeometryPayload {
  readonly channels: readonly ChanZhongshuGeometry[];
  readonly bis: readonly ChanBiGeometry[];
  readonly fenxings?: readonly unknown[];
  readonly latestChannel?: ChanZhongshuGeometry;
  readonly latestBi?: ChanBiGeometry;
  readonly mergedKs?: readonly ChanMergedKGeometry[];
  readonly latestMergedIndex?: number;
  readonly isLatestContained?: boolean;
}

interface ScopeCursorRecord {
  lastEmittedPivotTime: number;
  emittedTypesAtLastPivotTime: Set<string>;
}

/**
 * 缠论买卖点因子插件
 * 封装 ChanCore 算法与增量游标，领域中立地输出 FactorOpinion
 */
export class ChanBspFactorPlugin implements FactorPlugin {
  public readonly id = 'plugin.chan.bsp';
  public readonly name = '缠论买卖点因子插件';
  public readonly category = 'CHAN' as const;
  public readonly version = '1.0.0';
  public readonly description =
    '基于形态几何、特征序列与中枢背驰动力学计算缠论一/二/三类买卖点';

  public readonly paramSchema = {
    units: { type: 'string', enum: ['bi', 'duan'], default: 'bi' },
    direction: {
      type: 'string',
      enum: ['buy', 'sell', 'both'],
      default: 'buy',
    },
    points: {
      type: 'object',
      properties: {
        first: { type: 'boolean', default: true },
        second: { type: 'boolean', default: true },
        third: { type: 'boolean', default: true },
      },
    },
    requiredBarCount: { type: 'number', default: 50 },
    deduplicate: { type: 'boolean', default: true },
    requireConfirmedFenxing: { type: 'boolean', default: false },
  };

  /** 已发射信号单调游标：scopeKey -> ScopeCursorRecord */
  private readonly cursorMap = new Map<string, ScopeCursorRecord>();

  public resetCursors(): void {
    this.cursorMap.clear();
  }

  public async evaluate(
    context: FactorContext,
    rawParams?: Record<string, unknown>,
  ): Promise<FactorOpinion> {
    const params = this.resolveParams(rawParams);
    const minBars =
      params.requiredBarCount ??
      (params.units === CHAN_BSP_UNITS.DUAN
        ? DEFAULT_REQUIRED_BARS_DUAN
        : DEFAULT_REQUIRED_BARS_BI);

    const series = readContextSeries(context, context.period) ?? [];
    if (series.length < minBars) {
      return {
        action: DECISION_ACTIONS.NEUTRAL,
        reason: `K线不足${minBars}根(当前${series.length}根)，无法确立缠论结构`,
      };
    }

    const klines = toChanKSeries(series);
    if (klines.length === 0) {
      return {
        action: DECISION_ACTIONS.NEUTRAL,
        reason: '有效行情数据为空，未形成缠论K线',
      };
    }

    const units = params.units ?? CHAN_BSP_UNITS.BI;
    const { geometry, events: allEvents } = this.analyzeChanStructure(
      klines,
      units,
    );

    // 将客观几何形态全量注入黑板上下文，供后续决策流节点（例如私有战术插件）全量读取
    if (
      context.attributes &&
      typeof (context.attributes as any).set === 'function'
    ) {
      context.attributes.set('chan.geometry', geometry);
      context.attributes.set('chan.channels', geometry.channels);
    }

    const matchedEvents = allEvents.filter((event) =>
      this.matchesFilter(event, params),
    );

    if (matchedEvents.length === 0) {
      return {
        action: DECISION_ACTIONS.NEUTRAL,
        reason: '未检测到满足条件的缠论买卖点',
        evidence: {
          geometry,
        },
      };
    }

    // 处理去重游标（单调极值时间游标守护，严禁回溯发射早于已发射极值时间的事件）
    let candidateEvents = matchedEvents;
    const scopeKey = params.deduplicate
      ? this.buildCursorScopeKey(context, params)
      : null;
    if (scopeKey !== null) {
      let record = this.cursorMap.get(scopeKey);
      if (!record) {
        record = {
          lastEmittedPivotTime: -1,
          emittedTypesAtLastPivotTime: new Set<string>(),
        };
        this.cursorMap.set(scopeKey, record);
      }

      const seenInBatch = new Set<string>();
      candidateEvents = matchedEvents.filter((e) => {
        const t = e.time.getTime();
        // 严格单调门禁：禁止发射早于上次已发射极值时间的事件
        if (t < record!.lastEmittedPivotTime) {
          return false;
        }
        if (t === record!.lastEmittedPivotTime) {
          if (
            record!.emittedTypesAtLastPivotTime.has(e.type) ||
            seenInBatch.has(`${t}:${e.type}`)
          ) {
            return false;
          }
        } else {
          if (seenInBatch.has(`${t}:${e.type}`)) {
            return false;
          }
        }
        seenInBatch.add(`${t}:${e.type}`);
        return true;
      });

      if (candidateEvents.length === 0) {
        return {
          action: DECISION_ACTIONS.NEUTRAL,
          reason: '缠论买卖点已在先前批次发射，无需重复触发',
        };
      }
    }

    // 取最新一个买卖点作为主要触发决策
    const latestEvent = candidateEvents[candidateEvents.length - 1];
    const isBuy = latestEvent.type.endsWith('_buy');

    // 方向一致性保护：本轮放行的候选事件必须与主要触发决策同向，严禁在同一决策帧混杂反向形态
    const finalCandidates = candidateEvents.filter((e) =>
      isBuy ? e.type.endsWith('_buy') : !e.type.endsWith('_buy'),
    );

    // 若开启当根分型确认门禁，必须满足最新 K 线刚刚确立底/顶分型
    let confirmedFenxing: ConfirmedFenxingResult | null = null;
    if (params.requireConfirmedFenxing) {
      confirmedFenxing = detectLatestConfirmedFenxing(klines);
      if (!confirmedFenxing) {
        return {
          action: DECISION_ACTIONS.NEUTRAL,
          reason: '当前最新K线未确立有效分型扳机(笔内延伸或包含)',
        };
      }
      if (isBuy && confirmedFenxing.type !== FenxingType.Bottom) {
        return {
          action: DECISION_ACTIONS.NEUTRAL,
          reason: '检测到买点结构，但最新确立分型为顶分型而非底分型',
        };
      }
      if (!isBuy && confirmedFenxing.type !== FenxingType.Top) {
        return {
          action: DECISION_ACTIONS.NEUTRAL,
          reason: '检测到卖点结构，但最新确立分型为底分型而非顶分型',
        };
      }
    }

    // 确认放行后，将本轮候选事件更新至单调游标
    if (scopeKey !== null) {
      const record = this.cursorMap.get(scopeKey);
      if (record) {
        const maxTime = Math.max(
          ...finalCandidates.map((e) => e.time.getTime()),
        );
        if (maxTime > record.lastEmittedPivotTime) {
          record.lastEmittedPivotTime = maxTime;
          record.emittedTypesAtLastPivotTime = new Set(
            finalCandidates
              .filter((e) => e.time.getTime() === maxTime)
              .map((e) => e.type),
          );
        } else if (maxTime === record.lastEmittedPivotTime) {
          for (const e of finalCandidates) {
            if (e.time.getTime() === record.lastEmittedPivotTime) {
              record.emittedTypesAtLastPivotTime.add(e.type);
            }
          }
        }
      }
    }

    const action = isBuy ? DECISION_ACTIONS.BUY : DECISION_ACTIONS.SELL;
    const unitLabel = params.units === CHAN_BSP_UNITS.DUAN ? '线段' : '笔';
    const pointLabel = this.formatPointName(latestEvent.type);
    const badgeText = this.formatBadgeText(latestEvent.type);

    const lastBar = series.length > 0 ? series[series.length - 1] : undefined;
    const currentBarClose =
      lastBar?.ohlc?.effective?.close ??
      lastBar?.rawBar?.close ??
      latestEvent.price;

    return {
      action,
      reason: `缠论${unitLabel}级${pointLabel}确认 (价格: ${latestEvent.price.toFixed(2)})`,
      badgeText,
      evidence: {
        eventType: latestEvent.type,
        badgeText,
        units: latestEvent.units,
        price: latestEvent.price,
        time: latestEvent.time.toISOString(),
        signalTime: context.timestamp.toISOString(),
        pivotTime: latestEvent.time.toISOString(),
        pivotPrice: latestEvent.price,
        triggerPrice: currentBarClose,
        zg: latestEvent.zg,
        zd: latestEvent.zd,
        zhongshuIndex: latestEvent.zhongshuIndex,
        unitIndex: latestEvent.unitIndex,
        allCandidatesCount: finalCandidates.length,
        geometry,
        candidateEvents: finalCandidates.map((e) => ({
          eventType: e.type,
          units: e.units,
          price: e.price,
          time: e.time.toISOString(),
          pivotTime: e.time.toISOString(),
          pivotPrice: e.price,
          triggerPrice: currentBarClose,
          zg: e.zg,
          zd: e.zd,
          zhongshuIndex: e.zhongshuIndex,
          unitIndex: e.unitIndex,
        })),
        fenxing: confirmedFenxing
          ? {
              type: confirmedFenxing.type,
              extremumPrice: confirmedFenxing.extremumPrice,
              stopLossPrice: confirmedFenxing.stopLossPrice,
              confirmedTime: confirmedFenxing.confirmedTime.toISOString(),
            }
          : undefined,
      },
    };
  }

  private buildCursorScopeKey(
    context: FactorContext,
    params: ChanBspPluginParams,
  ): string {
    const units = params.units ?? CHAN_BSP_UNITS.BI;
    const direction = params.direction ?? CHAN_BSP_DIRECTIONS.BUY;
    const pointsObj = (params.points ?? {}) as Record<string, unknown>;
    const pointsKey = Object.keys(pointsObj)
      .sort()
      .map((key) => `${key}=${pointsObj[key] !== false ? '1' : '0'}`)
      .join(',');
    const evalScope = (
      context as FactorContext & {
        readonly [FACTOR_EVALUATION_SCOPE_SYMBOL]?: string;
      }
    )[FACTOR_EVALUATION_SCOPE_SYMBOL];
    const baseKey = `${context.securityCode}:${context.period}:${units}:${direction}:${pointsKey}`;
    return evalScope ? `${evalScope}|${baseKey}` : baseKey;
  }

  private resolveParams(params?: Record<string, unknown>): ChanBspPluginParams {
    return {
      units: (params?.units as ChanBspUnitLevel) ?? CHAN_BSP_UNITS.BI,
      direction:
        (params?.direction as ChanBspDirection) ?? CHAN_BSP_DIRECTIONS.BUY,
      points: {
        first: params?.points ? (params.points as any).first !== false : true,
        second: params?.points ? (params.points as any).second !== false : true,
        third: params?.points ? (params.points as any).third !== false : true,
      },
      requiredBarCount:
        typeof params?.requiredBarCount === 'number'
          ? params.requiredBarCount
          : undefined,
      deduplicate: params?.deduplicate !== false,
      requireConfirmedFenxing: params?.requireConfirmedFenxing === true,
    };
  }

  /**
   * 单遍缠论结构分析：统一执行一次成笔/分段/中枢构建与零回抽判定，
   * 同时产出几何载荷（geometry）与候选买卖点事件（events）。
   */
  private analyzeChanStructure(
    klines: readonly ChanK[],
    units: ChanBspUnitLevel,
  ): {
    readonly geometry: ChanGeometryPayload;
    readonly events: readonly ChanBspDetectedEvent[];
  } {
    const kTimes = klines.map((k) => k.time);
    const macd = computeMacdSeries(klines.map((k) => k.close));
    const precomputedMacd: ChanForcePrecomputedContext = { macd, kTimes };

    const { validBis, bspUnits, zhongshus } = this.computeStructurePrimitives(
      klines,
      units,
      precomputedMacd,
    );
    const geometry = this.buildGeometryPayload(klines, validBis, zhongshus);
    const events = this.detectEvents(
      klines,
      units,
      { bspUnits, zhongshus },
      precomputedMacd,
    );
    return { geometry, events };
  }

  private computeStructurePrimitives(
    klines: readonly ChanK[],
    units: ChanBspUnitLevel,
    precomputedMacd?: ChanForcePrecomputedContext,
  ): {
    readonly validBis: readonly ChanBi[];
    readonly bspUnits: readonly ChanBspUnit[];
    readonly zhongshus: readonly ChanDivergenceZhongshu[];
  } {
    const bis = ChanCore.createBi(klines);
    const phaseB = bis.phaseB;

    if (units === CHAN_BSP_UNITS.DUAN) {
      const duans = ChanCore.createDuan(phaseB);
      const validDuans = duans.filter(
        (d) => d.type === DuanType.Complete && d.status === DuanStatus.Valid,
      );
      const duanChannels = ChanCore.createDuanChannels(duans);
      const bspUnits = validDuans.map(ChanCore.toBspUnit);
      const zhongshus = duanChannels.phaseB.map((ch) => {
        const zs = ChanCore.toZhongshu(ch);
        const difRetracedToZero = checkZhongshuZeroRetracement(
          klines,
          zs,
          precomputedMacd,
        );
        return ChanCore.toZhongshu(ch, difRetracedToZero);
      });
      return { validBis: [], bspUnits, zhongshus };
    }

    const validBis = phaseB.filter(
      (b) => b.type === BiType.Complete && b.status === BiStatus.Valid,
    );
    const channels = ChanCore.createBiChannels(klines);
    return {
      validBis,
      bspUnits: validBis.map(ChanCore.toBspUnit),
      zhongshus: channels.phaseB.map(ChanCore.toZhongshu),
    };
  }

  private buildGeometryPayload(
    klines: readonly ChanK[],
    validBis: readonly ChanBi[],
    zhongshus: readonly ChanDivergenceZhongshu[],
  ): ChanGeometryPayload {
    const channelsGeometry: ChanZhongshuGeometry[] = zhongshus.map(
      (zs, idx) => ({
        index: idx,
        zg: zs.zg,
        zd: zs.zd,
        gg: zs.gg,
        dd: zs.dd,
        startTime: zs.firstUnitTime
          ? zs.firstUnitTime.toISOString()
          : undefined,
        endTime: zs.lastUnitTime ? zs.lastUnitTime.toISOString() : undefined,
        direction: zs.gg >= zs.dd ? 'UP' : 'DOWN',
      }),
    );

    const bisGeometry: ChanBiGeometry[] = validBis.map((b, idx) => ({
      index: idx,
      type: b.type,
      status: b.status,
      high: b.high,
      low: b.low,
      startPrice: b.trend === TrendDirection.Up ? b.low : b.high,
      endPrice: b.trend === TrendDirection.Up ? b.high : b.low,
      startTime: b.startTime.toISOString(),
      endTime: b.endTime.toISOString(),
      trend: b.trend,
    }));

    const mergedKsRaw = ChanCore.mergeK(klines);
    const mergedKs: ChanMergedKGeometry[] = mergedKsRaw.map((mk, idx) => ({
      index: idx,
      high: mk.high,
      low: mk.low,
      startTime: mk.startTime.toISOString(),
      endTime: mk.endTime.toISOString(),
      trend: mk.trend,
      mergedCount: mk.mergedCount,
    }));
    const latestMergedIndex = mergedKs.length > 0 ? mergedKs.length - 1 : 0;
    const lastK = klines.length > 0 ? klines[klines.length - 1] : undefined;
    const lastMerged =
      mergedKsRaw.length > 0 ? mergedKsRaw[mergedKsRaw.length - 1] : undefined;
    const isLatestContained = Boolean(
      lastMerged &&
        lastK &&
        lastMerged.mergedIds.length > 1 &&
        lastMerged.mergedIds[lastMerged.mergedIds.length - 1] === lastK.id,
    );

    return {
      channels: channelsGeometry,
      bis: bisGeometry,
      latestChannel:
        channelsGeometry.length > 0
          ? channelsGeometry[channelsGeometry.length - 1]
          : undefined,
      latestBi:
        bisGeometry.length > 0
          ? bisGeometry[bisGeometry.length - 1]
          : undefined,
      mergedKs,
      latestMergedIndex,
      isLatestContained,
    };
  }

  private detectEvents(
    klines: readonly ChanK[],
    units: ChanBspUnitLevel,
    precomputed?: {
      readonly bspUnits: readonly ChanBspUnit[];
      readonly zhongshus: readonly ChanDivergenceZhongshu[];
    },
    precomputedMacd?: ChanForcePrecomputedContext,
  ): readonly ChanBspDetectedEvent[] {
    const { bspUnits, zhongshus } =
      precomputed ??
      this.computeStructurePrimitives(klines, units, precomputedMacd);

    const forces = computeChanUnitForces(klines, bspUnits, precomputedMacd);
    const rawPoints = ChanCore.detectBuySellPoints({
      units: bspUnits,
      zhongshus,
      forces,
    });

    return rawPoints.map((p) => {
      const unit = bspUnits[p.unitIndex];
      const zs =
        p.zhongshuIndex !== null ? (zhongshus[p.zhongshuIndex] ?? null) : null;
      return {
        type: p.type,
        units,
        time: unit.endTime,
        price: p.price,
        zhongshuIndex: p.zhongshuIndex,
        zg: zs ? zs.zg : null,
        zd: zs ? zs.zd : null,
        unitIndex: p.unitIndex,
      };
    });
  }

  private matchesFilter(
    event: ChanBspDetectedEvent,
    params: ChanBspPluginParams,
  ): boolean {
    const isBuy = event.type.endsWith('_buy');
    if (params.direction === CHAN_BSP_DIRECTIONS.BUY && !isBuy) return false;
    if (params.direction === CHAN_BSP_DIRECTIONS.SELL && isBuy) return false;

    const points = params.points ?? {};
    if (event.type.startsWith('first_') && points.first === false) return false;
    if (event.type.startsWith('second_') && points.second === false)
      return false;
    if (event.type.startsWith('third_') && points.third === false) return false;

    return true;
  }

  private formatPointName(type: ChanBspType): string {
    switch (type) {
      case CANDIDATE_BSP_TYPES.FIRST_BUY:
        return '一买';
      case CANDIDATE_BSP_TYPES.FIRST_SELL:
        return '一卖';
      case CANDIDATE_BSP_TYPES.SECOND_BUY:
        return '二买';
      case CANDIDATE_BSP_TYPES.SECOND_SELL:
        return '二卖';
      case CANDIDATE_BSP_TYPES.THIRD_BUY:
        return '三买';
      case CANDIDATE_BSP_TYPES.THIRD_SELL:
        return '三卖';
      default:
        return type;
    }
  }

  private formatBadgeText(type: ChanBspType): string {
    switch (type) {
      case CANDIDATE_BSP_TYPES.FIRST_BUY:
        return '1买';
      case CANDIDATE_BSP_TYPES.FIRST_SELL:
        return '1卖';
      case CANDIDATE_BSP_TYPES.SECOND_BUY:
        return '2买';
      case CANDIDATE_BSP_TYPES.SECOND_SELL:
        return '2卖';
      case CANDIDATE_BSP_TYPES.THIRD_BUY:
        return '3买';
      case CANDIDATE_BSP_TYPES.THIRD_SELL:
        return '3卖';
      default:
        return type;
    }
  }
}
