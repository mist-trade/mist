import {
  ChanBspType,
  ChanDivergenceType,
  ChannelLevel,
  TrendDirection,
} from '../contracts';
import type {
  ChanBi,
  ChanBiChannel,
  ChanBspInput,
  ChanBspUnit,
  ChanBuySellPoint,
  ChanDivergenceInput,
  ChanDivergenceZhongshu,
  ChanDuan,
  ChanDuanChannel,
} from '../contracts';
import { DivergenceDetector } from './divergence';
import { locateSpans } from './channel-span';

/**
 * 将笔或段转换为 ChanBspUnit 最小结构单元
 */
export function chanUnitToBspUnit(unit: ChanBi | ChanDuan): ChanBspUnit {
  return {
    startTime: unit.startTime,
    endTime: unit.endTime,
    high: unit.high,
    low: unit.low,
    trend: unit.trend,
  };
}

/**
 * 将笔中枢或段中枢转换为 ChanDivergenceZhongshu 最小定位中枢。
 *
 * 构件纯化契约（Master Whitepaper v11.0）：
 * - bis 与 duans 纯净化为仅存放中枢内部振荡构件！
 * - 彻底拔除历史切片补丁（units[1] 与 units.length - 2 彻底作废），
 *   直接取 units[0] 至 units[units.length - 1]。
 */
export function chanChannelToZhongshu(
  channel: ChanBiChannel | ChanDuanChannel,
  difRetracedToZero?: boolean | unknown,
): ChanDivergenceZhongshu {
  const isBi = 'bis' in channel;
  const units = isBi ? channel.bis : channel.duans;
  if (!units || units.length === 0) {
    throw new RangeError('chan channel must contain at least one unit');
  }

  const first = units[0];
  const last = units[units.length - 1];

  return Object.freeze({
    firstUnitTime: first.startTime,
    lastUnitTime: last.endTime,
    zg: channel.zg,
    zd: channel.zd,
    gg: channel.gg,
    dd: channel.dd,
    level: channel.level,
    absorbed: channel.absorbed,
    difRetracedToZero:
      typeof difRetracedToZero === 'boolean' ? difRetracedToZero : undefined,
  });
}

const SIDE_ORDER: Record<ChanBspType, number> = {
  [ChanBspType.FirstBuy]: 0,
  [ChanBspType.FirstSell]: 1,
  [ChanBspType.SecondBuy]: 2,
  [ChanBspType.SecondSell]: 3,
  [ChanBspType.ThirdBuy]: 4,
  [ChanBspType.ThirdSell]: 5,
};

/**
 * 买卖点判定（缠论第20/21课）—— 无状态、无 I/O 共享纯函数，笔级/段级复用。
 * 一类 = 趋势背驰点（内部消费 DivergenceDetector 的 Trend 结果，盘整背驰过滤）；
 * 二类 = 一买/一卖后的次级别回抽确认（相邻三元组 + 前置一类点，纯结构，不查背驰）；
 * 三类 = 离开中枢后回抽不回中枢区间（几何，严格口径：贴边触及 = 回到中枢，不算）。
 */
export class BuySellPointDetector {
  /**
   * 入参 = 最小结构接口（units 笔/段序列含 high/low、zhongshus 中枢序列、forces 力度）。
   * forces 为空数组 → 一类不输出；二三类照常。返回按 unitIndex → type → zhongshuIndex 排序。
   */
  detectBuySellPoints(input: ChanBspInput): ChanBuySellPoint[] {
    if (input.units.length === 0) {
      return [];
    }
    const points: ChanBuySellPoint[] = [];
    const divInput: ChanDivergenceInput = {
      units: input.units,
      zhongshus: input.zhongshus,
      forces: input.forces,
      level: input.level,
      requireBreakChannelExtreme: input.requireBreakChannelExtreme,
    };
    const divergences = new DivergenceDetector().detectDivergences(divInput);

    this.detectFirst(input, divergences, points);
    this.detectSecond(input, points);
    this.detectThird(input, points);
    points.sort((a, b) => this.comparePoints(a, b));
    this.fillFirstTypeIndex(points);
    return points;
  }

  /**
   * 一类买卖点：消费背驰（趋势背驰 Trend 或 中枢离开段盘整背驰 Consolidation）。
   * 缠论第 24 课原典：背驰是最重要的转折点；第 29 课原典：中枢离开段发生背驰（盘整背驰），
   * 同样构成该级别的转折买卖点。单中枢离开段底背驰即为一买，顶背驰即为一卖。
   */
  private detectFirst(
    input: ChanBspInput,
    divergences: readonly import('../contracts').ChanDivergence[],
    out: ChanBuySellPoint[],
  ): void {
    const { units } = input;
    const seenLeaves = new Set<number>();

    // 默认严格遵循 Live Spec 与原典第 24/29/108 课：一类仅由趋势背驰（Trend）产生；
    // 可选口径 includeConsolidationFirstBsp=true 时额外消费盘整背驰（Consolidation）。
    const includeConsolidation = input.includeConsolidationFirstBsp === true;
    const typeOrder: Record<ChanDivergenceType, number> = {
      [ChanDivergenceType.Trend]: 0,
      [ChanDivergenceType.Consolidation]: 1,
    };
    const candidateDivs = divergences
      .filter(
        (d) =>
          d.type === ChanDivergenceType.Trend ||
          (includeConsolidation && d.type === ChanDivergenceType.Consolidation),
      )
      .slice()
      .sort((a, b) => {
        const byType = typeOrder[a.type] - typeOrder[b.type];
        return byType !== 0 ? byType : a.zhongshuIndex - b.zhongshuIndex;
      });

    for (const div of candidateDivs) {
      if (seenLeaves.has(div.leaveIndex)) {
        continue;
      }
      const leaveTrend = units[div.leaveIndex].trend;
      if (leaveTrend === TrendDirection.None) {
        continue;
      }
      const isBuy = leaveTrend === TrendDirection.Down;

      const leaveUnit = units[div.leaveIndex];
      const enterUnit = units[div.enterIndex];
      const zhongshu = input.zhongshus[div.zhongshuIndex];

      // 核心形态学门禁：背驰必须切实创出新极值（价格创新极值与动能衰竭相背离）
      if (isBuy) {
        // 底背驰（一买）：离开段最低价必须跌破进入段最低价，且跌破中枢下轨
        if (leaveUnit.low >= enterUnit.low) {
          continue;
        }
        if (zhongshu && leaveUnit.low >= zhongshu.zd) {
          continue;
        }
      } else {
        // 顶背驰（一卖）：离开段最高价必须突破进入段最高价，且突破中枢上轨
        if (leaveUnit.high <= enterUnit.high) {
          continue;
        }
        if (zhongshu && leaveUnit.high <= zhongshu.zg) {
          continue;
        }
      }

      // 可选严格口径：一类点必须切实突破中枢内部极值（一买破 DD / 一卖破 GG）
      if (input.requireBreakChannelExtreme && zhongshu) {
        if (isBuy && leaveUnit.low >= zhongshu.dd) {
          continue;
        }
        if (!isBuy && leaveUnit.high <= zhongshu.gg) {
          continue;
        }
      }

      seenLeaves.add(div.leaveIndex);
      out.push({
        type: isBuy ? ChanBspType.FirstBuy : ChanBspType.FirstSell,
        level: div.level ?? input.level ?? ChannelLevel.Bi,
        zhongshuIndex: div.zhongshuIndex,
        unitIndex: div.leaveIndex,
        price: isBuy ? leaveUnit.low : leaveUnit.high,
        firstTypeIndex: null,
      });
    }
  }

  /**
   * 二类：相邻三元组 + 前置一类点确认，纯几何结构，不查背驰/力度。
   * 缠论第 20/21 课原典：一买/一卖之后的次级别回抽不破前低/前高构成二买/二卖。
   * 前置锚点严格依赖已通过形态与极值门禁验证的 FirstBuy / FirstSell。
   */
  private detectSecond(input: ChanBspInput, out: ChanBuySellPoint[]): void {
    const { units } = input;
    const firstBuyUnits = new Set<number>();
    const firstSellUnits = new Set<number>();

    // 前置一买/一卖确认
    for (const p of out) {
      if (p.type === ChanBspType.FirstBuy) {
        firstBuyUnits.add(p.unitIndex);
      } else if (p.type === ChanBspType.FirstSell) {
        firstSellUnits.add(p.unitIndex);
      }
    }

    for (let i = 0; i + 2 < units.length; i++) {
      const a = units[i];
      const b = units[i + 1];
      const c = units[i + 2];
      if (
        firstBuyUnits.has(i) &&
        a.trend === TrendDirection.Down &&
        b.trend === TrendDirection.Up &&
        c.trend === TrendDirection.Down &&
        c.low > a.low
      ) {
        out.push({
          type: ChanBspType.SecondBuy,
          level: input.level ?? ChannelLevel.Bi,
          zhongshuIndex: null,
          unitIndex: i + 2,
          price: c.low,
          firstTypeIndex: null,
        });
      } else if (
        firstSellUnits.has(i) &&
        a.trend === TrendDirection.Up &&
        b.trend === TrendDirection.Down &&
        c.trend === TrendDirection.Up &&
        c.high < a.high
      ) {
        out.push({
          type: ChanBspType.SecondSell,
          level: input.level ?? ChannelLevel.Bi,
          zhongshuIndex: null,
          unitIndex: i + 2,
          price: c.high,
          firstTypeIndex: null,
        });
      }
    }
  }

  /** 三类：中枢离开段（e+1）后相邻回抽段（e+2），回抽段不回中枢区间（严格）。 */
  private detectThird(input: ChanBspInput, out: ChanBuySellPoint[]): void {
    const { units, zhongshus } = input;
    for (const span of locateSpans(units, zhongshus)) {
      const leave = span.lastIndex + 1;
      const pull = leave + 1;
      if (leave >= units.length || pull >= units.length) {
        continue; // 无离开段或无回抽段，跳过
      }
      const L = units[leave];
      const P = units[pull];
      if (
        L.trend === TrendDirection.Up &&
        P.trend === TrendDirection.Down &&
        P.low > span.zg
      ) {
        out.push({
          type: ChanBspType.ThirdBuy,
          level: span.level ?? input.level ?? ChannelLevel.Bi,
          zhongshuIndex: span.zhongshuIndex,
          unitIndex: pull,
          price: P.low,
          firstTypeIndex: null,
        });
      } else if (
        L.trend === TrendDirection.Down &&
        P.trend === TrendDirection.Up &&
        P.high < span.zd
      ) {
        out.push({
          type: ChanBspType.ThirdSell,
          level: span.level ?? input.level ?? ChannelLevel.Bi,
          zhongshuIndex: span.zhongshuIndex,
          unitIndex: pull,
          price: P.high,
          firstTypeIndex: null,
        });
      }
    }
  }

  private comparePoints(a: ChanBuySellPoint, b: ChanBuySellPoint): number {
    if (a.unitIndex !== b.unitIndex) {
      return a.unitIndex - b.unitIndex;
    }
    const typeDiff = SIDE_ORDER[a.type] - SIDE_ORDER[b.type];
    if (typeDiff !== 0) {
      return typeDiff;
    }
    const ai =
      a.zhongshuIndex === null ? Number.MAX_SAFE_INTEGER : a.zhongshuIndex;
    const bi =
      b.zhongshuIndex === null ? Number.MAX_SAFE_INTEGER : b.zhongshuIndex;
    return ai - bi;
  }

  /** 排序后回填：每个二/三类点在同类（buy/sell）一类点中找 unitIndex 最大的前置者。 */
  private fillFirstTypeIndex(points: ChanBuySellPoint[]): void {
    for (let i = 0; i < points.length; i++) {
      const p = points[i];
      if (p.type === ChanBspType.FirstBuy || p.type === ChanBspType.FirstSell) {
        continue;
      }
      const wantBuy =
        p.type === ChanBspType.SecondBuy || p.type === ChanBspType.ThirdBuy;
      let best: ChanBuySellPoint | null = null;
      for (const q of points) {
        if (
          q.type !== ChanBspType.FirstBuy &&
          q.type !== ChanBspType.FirstSell
        ) {
          continue;
        }
        if ((q.type === ChanBspType.FirstBuy) !== wantBuy) {
          continue;
        }
        if (q.unitIndex >= p.unitIndex) {
          continue;
        }
        if (best === null || q.unitIndex > best.unitIndex) {
          best = q;
        }
      }
      points[i] = {
        ...p,
        firstTypeIndex: best === null ? null : points.indexOf(best),
      };
    }
  }
}
