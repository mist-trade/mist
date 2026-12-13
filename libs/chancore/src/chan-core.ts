import { BiStatus, ChannelLevel, DuanStatus } from './contracts';
import type {
  ChanBi,
  ChanBiOptions,
  ChanBiTwoPhaseResult,
  ChanBspInput,
  ChanBspUnit,
  ChanBuySellPoint,
  ChanBiChannel,
  ChanBiChannelTwoPhaseResult,
  ChanDivergence,
  ChanDivergenceInput,
  ChanDivergenceZhongshu,
  ChanDuan,
  ChanDuanChannel,
  ChanDuanChannelTwoPhaseResult,
  ChanFenxing,
  ChanK,
  ChanMergedK,
  ChanUnitForce,
} from './contracts';
import { assertChanKSeries } from './internal/assert-chan-k-series';
import { BiCalculator } from './internal/bi';
import {
  BuySellPointDetector,
  chanChannelToZhongshu,
  chanUnitToBspUnit,
} from './internal/buy-sell-point';
import { BiChannelCalculator } from './internal/bi-channel';
import { DivergenceDetector } from './internal/divergence';
import { DuanCalculator } from './internal/duan';
import { DuanChannelCalculator } from './internal/duan-channel';
import { KMergeCalculator } from './internal/k-merge';

export class ChanCore {
  // 4：update-chan-central-extension-intersection 起，笔级中枢延伸升级为全量公共重叠交集
  // 语义（[zd, zg] 动态收敛为所有构成笔的公共重叠区间），扩张判定保持严格中心定理二。
  // 5：add-duan-first-bi-break-rule 起，duan 终止判定补充缠论 71 课「第一笔破坏」规则
  // （findSegmentEnd first===null 分支：转笔延伸三笔破点转笔终点 → 前线段结束，单笔 Complete
  // 段合法输出；先破转笔起点 → 旧段延续）。
  // 6：exclude-unconfirmed-chan-units-from-central-and-view 起，仅确认且有效的单元进入
  // 笔/段中枢统计（status === Valid 统一判据：Invalid 宽笔失败候选与 Unknown 未确认尾单元
  // 不参与中枢；可视化同口径），数据层 createBi/createDuan 输出不变。
  // 7：rework-chan-channel-lifecycle-and-expansion 起，中枢计算重构为顺序确认生命周期状态机，
  // 落实第 20 课触及延伸、第三类买卖点闭合与 9 单元扩展，相邻扩张严格判定。
  // 8：restore-chan-duan-three-bi-axiom 起，标准线段严格遵循第 65 课至少三笔公理，与笔中枢
  // 达成严格嵌套统一（一段内包含同向笔中枢）；但保留第 71 课单笔转折破坏特判
  // （findSegmentEnd first===null 分支：转笔独立成段破位时，单笔 Complete 段合法输出）。
  static readonly algorithmVersion = 8 as const;

  private constructor() {}

  static mergeK(orderedK: readonly ChanK[]): readonly ChanMergedK[] {
    assertChanKSeries(orderedK);
    return new KMergeCalculator().merge(orderedK);
  }

  static findFenxings(orderedK: readonly ChanK[]): readonly ChanFenxing[] {
    assertChanKSeries(orderedK);
    const mergedK = new KMergeCalculator().merge(orderedK);
    return new BiCalculator().getFenxings(mergedK);
  }

  static createBi(
    orderedK: readonly ChanK[],
    options?: ChanBiOptions,
  ): ChanBiTwoPhaseResult {
    assertChanKSeries(orderedK);
    const mergedK = new KMergeCalculator().merge(orderedK);
    return new BiCalculator(options).getBi(mergedK);
  }

  static createBiChannels(
    orderedK: readonly ChanK[],
    options?: {
      readonly allowUncomplete?: boolean;
    } & ChanBiOptions,
  ): ChanBiChannelTwoPhaseResult {
    assertChanKSeries(orderedK);
    const mergedK = new KMergeCalculator().merge(orderedK);
    const bis = new BiCalculator(options).getBi(mergedK);
    return new BiChannelCalculator().createBiChannels(bis.phaseB, {
      allowUncomplete: options?.allowUncomplete,
    });
  }

  /**
   * 入参 = `createBi` 返回值的 `phaseB`（`ChanBi[]` 最终笔数组，组合方式：
   * `createDuan(createBi(k).phaseB)`）。返回确认后的段序列（无 phaseA）。
   */
  static createDuan(bis: readonly ChanBi[]): readonly ChanDuan[] {
    return new DuanCalculator().createDuan(bis);
  }

  /**
   * 段级中枢：入参 = `createDuan` 的返回值 `ChanDuan[]`（组合方式
   * `createDuanChannels(createDuan(createBi(k).phaseB))`）。几何对称重叠无方向，接线 ChannelLevel.Duan。
   */
  static createDuanChannels(
    duans: readonly ChanDuan[],
  ): ChanDuanChannelTwoPhaseResult {
    return new DuanChannelCalculator().createDuanChannels(duans);
  }

  /**
   * 背驰：入参 = 最小结构接口（units 笔/段序列、zhongshus 中枢序列、forces 力度双分量，
   * 组合方式见 spec；中枢扩张由 chan-central-extension Phase C 先行解决）。共享纯函数，笔/段复用。
   */
  static detectDivergences(
    input: ChanDivergenceInput,
  ): readonly ChanDivergence[] {
    return new DivergenceDetector().detectDivergences(input);
  }

  /**
   * 买卖点（一/二/三类）：入参 = 最小结构接口（units 笔/段序列含 high/low、zhongshus 中枢序列、
   * forces 力度双分量；forces 为空数组 → 一类不输出）。一类=趋势背驰点、二类=一买/一卖后
   * 回抽确认（纯结构）、三类=离开中枢后回抽不回中枢区间（几何，严格）。共享纯函数，笔/段复用。
   */
  static detectBuySellPoints(input: ChanBspInput): readonly ChanBuySellPoint[] {
    return new BuySellPointDetector().detectBuySellPoints(input);
  }

  /**
   * 段级买卖点（Duan-level BSP）便捷门面纯函数：
   * 自动过滤有效确认段并转换为 units，将 duanChannels 转换为 zhongshus，支持可选 forces。
   */
  static detectDuanBuySellPoints(input: {
    readonly duans: readonly ChanDuan[];
    readonly duanChannels: readonly ChanDuanChannel[];
    readonly forces?: readonly ChanUnitForce[];
    readonly difRetracedToZeroFlags?: readonly (boolean | undefined)[];
    readonly includeConsolidationFirstBsp?: boolean;
    readonly requireBreakChannelExtreme?: boolean;
  }): readonly ChanBuySellPoint[] {
    const validDuans = input.duans.filter((d) => d.status === DuanStatus.Valid);
    const units = validDuans.map(chanUnitToBspUnit);
    const zhongshus = input.duanChannels.map((c, idx) =>
      chanChannelToZhongshu(c, input.difRetracedToZeroFlags?.[idx]),
    );
    return new BuySellPointDetector().detectBuySellPoints({
      units,
      zhongshus,
      forces: input.forces ?? [],
      level: ChannelLevel.Duan,
      includeConsolidationFirstBsp: input.includeConsolidationFirstBsp,
      requireBreakChannelExtreme: input.requireBreakChannelExtreme,
    });
  }

  /**
   * 笔级买卖点（Bi-level BSP）便捷门面纯函数：
   * 自动过滤有效确认笔并转换为 units，将 biChannels 转换为 zhongshus，支持可选 forces。
   */
  static detectBiBuySellPoints(input: {
    readonly bis: readonly ChanBi[];
    readonly biChannels: readonly ChanBiChannel[];
    readonly forces?: readonly ChanUnitForce[];
    readonly includeConsolidationFirstBsp?: boolean;
    readonly requireBreakChannelExtreme?: boolean;
  }): readonly ChanBuySellPoint[] {
    const validBis = input.bis.filter((b) => b.status === BiStatus.Valid);
    const units = validBis.map(chanUnitToBspUnit);
    const zhongshus = input.biChannels.map((c) => chanChannelToZhongshu(c));
    return new BuySellPointDetector().detectBuySellPoints({
      units,
      zhongshus,
      forces: input.forces ?? [],
      level: ChannelLevel.Bi,
      includeConsolidationFirstBsp: input.includeConsolidationFirstBsp,
      requireBreakChannelExtreme: input.requireBreakChannelExtreme,
    });
  }

  static toBspUnit(unit: ChanBi | ChanDuan): ChanBspUnit {
    return chanUnitToBspUnit(unit);
  }

  static toZhongshu(
    channel: ChanBiChannel | ChanDuanChannel,
    difRetracedToZero?: boolean | unknown,
  ): ChanDivergenceZhongshu {
    return chanChannelToZhongshu(channel, difRetracedToZero);
  }
}
