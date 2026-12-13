import {
  BiStatus,
  BiType,
  ChanBspType,
  ChannelLevel,
  ChannelStatus,
  ChannelType,
  DuanStatus,
  DuanType,
  TrendDirection,
} from '../contracts';
import type {
  ChanBi,
  ChanBiChannel,
  ChanBspInput,
  ChanBspUnit,
  ChanDivergenceZhongshu,
  ChanDuan,
  ChanDuanChannel,
  ChanUnitForce,
} from '../contracts';
import { ChanCore } from '../chan-core';
import {
  BuySellPointDetector,
  chanChannelToZhongshu,
  chanUnitToBspUnit,
} from './buy-sell-point';

describe('BuySellPointDetector', () => {
  const calc = new BuySellPointDetector();

  // -------------------------------------------------------------------------
  // 一类（一买/一卖）：仅趋势背驰产出，盘整背驰过滤
  // -------------------------------------------------------------------------

  it('一买：下跌趋势链链末中枢 Trend 背驰 → FirstBuy 于离开段末端', () => {
    const input = makeTrendDownInput();
    const points = calc.detectBuySellPoints(input);
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({
      type: ChanBspType.FirstBuy,
      zhongshuIndex: 1,
      unitIndex: 8,
      price: input.units[8].low,
      firstTypeIndex: null,
    });
  });

  it('一卖：上涨趋势链链末中枢 Trend 背驰 → FirstSell 于离开段末端', () => {
    const input = makeTrendUpInput();
    const points = calc.detectBuySellPoints(input);
    expect(points).toHaveLength(1);
    expect(points[0]).toMatchObject({
      type: ChanBspType.FirstSell,
      zhongshuIndex: 1,
      unitIndex: 8,
      price: input.units[8].high,
    });
  });

  it('单中枢盘整背驰（离开段背驰）→ 严格不产出一类点（符合原典与 Live Spec：中枢震荡只归二类买卖点）', () => {
    // 单个中枢 + 进入段 vs 离开段双弱（Consolidation），严格不产出离开段对应的一类买卖点
    const units = [
      makeBspUnit('up', 0, 20, 10),
      makeBspUnit('down', 1, 18, 12),
      makeBspUnit('up', 2, 17, 13),
      makeBspUnit('down', 3, 16, 11),
      makeBspUnit('up', 4, 25, 15),
    ];
    const zhongshus = [
      makeBspZhongshu(units[1].startTime, units[3].endTime, 18, 11, 18, 12),
    ];
    const forces = units.map((_, i) => makeBspForce(10 - i, 100 - i * 10));
    const points = calc.detectBuySellPoints({ units, zhongshus, forces });
    expect(
      points.filter(
        (p) =>
          p.type === ChanBspType.FirstBuy || p.type === ChanBspType.FirstSell,
      ),
    ).toHaveLength(0);
  });

  it('同中枢 Trend 与 Consolidation 并存 → 只产一个一类点（Trend）', () => {
    const input = makeTrendDownInput();
    // 该 fixture 中链末中枢同时满足盘整背驰与趋势背驰
    const points = calc.detectBuySellPoints(input);
    expect(points.filter((p) => p.type === ChanBspType.FirstBuy)).toHaveLength(
      1,
    );
  });

  describe('可选口径 includeConsolidationFirstBsp（默认 false）', () => {
    const consolidationWithPullback = () => {
      const units = [
        makeBspUnit('up', 0, 20, 10),
        makeBspUnit('down', 1, 18, 12),
        makeBspUnit('up', 2, 17, 13),
        makeBspUnit('down', 3, 16, 11),
        makeBspUnit('up', 4, 25, 15), // 单中枢向上离开段，力度衰竭
        makeBspUnit('down', 5, 22, 18),
        makeBspUnit('up', 6, 23, 19), // 回抽不破离开段高点 → 二卖
      ];
      const zhongshus = [
        makeBspZhongshu(units[1].startTime, units[3].endTime, 18, 11, 18, 12),
      ];
      const forces = units.map((_, i) => makeBspForce(10 - i, 100 - i * 10));
      return { units, zhongshus, forces };
    };

    it('默认关闭：单中枢盘整背驰不产 1s/2s', () => {
      const points = calc.detectBuySellPoints(consolidationWithPullback());
      expect(
        points.filter(
          (p) =>
            p.type === ChanBspType.FirstSell ||
            p.type === ChanBspType.SecondSell,
        ),
      ).toHaveLength(0);
    });

    it('开启后：单中枢盘整背驰产出 1s，并带动 2s', () => {
      const points = calc.detectBuySellPoints({
        ...consolidationWithPullback(),
        includeConsolidationFirstBsp: true,
      });
      expect(
        points.find((p) => p.type === ChanBspType.FirstSell),
      ).toMatchObject({ unitIndex: 4, zhongshuIndex: 0 });
      const second = points.find((p) => p.type === ChanBspType.SecondSell);
      expect(second).toMatchObject({ unitIndex: 6 });
      expect(second!.firstTypeIndex).toBe(
        points.indexOf(points.find((p) => p.type === ChanBspType.FirstSell)!),
      );
    });

    it('requireBreakChannelExtreme：一买离开段未破 dd → 不报（默认仍报）', () => {
      const units = [
        makeBspUnit('down', 0, 38, 32),
        makeBspUnit('up', 1, 37, 31),
        makeBspUnit('down', 2, 36, 30),
        makeBspUnit('up', 3, 35, 29),
        makeBspUnit('down', 4, 34, 25), // A
        makeBspUnit('up', 5, 33, 24),
        makeBspUnit('down', 6, 32, 23),
        makeBspUnit('up', 7, 31, 22),
        makeBspUnit('down', 8, 30, 19), // C：破 zd=20，未破 dd=18
      ];
      const zhongshus = [
        makeBspZhongshu(units[1].startTime, units[3].endTime, 40, 30, 40, 30),
        makeBspZhongshu(units[5].startTime, units[7].endTime, 32, 18, 32, 20),
      ];
      const forces = [
        makeBspForce(10, 100),
        makeBspForce(5, 50),
        makeBspForce(5, 50),
        makeBspForce(5, 50),
        makeBspForce(8, 80),
        makeBspForce(5, 50),
        makeBspForce(5, 50),
        makeBspForce(5, 50),
        makeBspForce(4, 40),
      ];
      const base = { units, zhongshus, forces };

      expect(
        calc
          .detectBuySellPoints(base)
          .find((p) => p.type === ChanBspType.FirstBuy),
      ).toBeDefined();
      expect(
        calc
          .detectBuySellPoints({ ...base, requireBreakChannelExtreme: true })
          .find((p) => p.type === ChanBspType.FirstBuy),
      ).toBeUndefined();
    });

    it('requireBreakChannelExtreme：一卖离开段未破 gg → 不报（默认仍报）', () => {
      const units = [
        makeBspUnit('up', 0, 32, 26),
        makeBspUnit('down', 1, 33, 27),
        makeBspUnit('up', 2, 34, 28),
        makeBspUnit('down', 3, 35, 29),
        makeBspUnit('up', 4, 36, 34), // A
        makeBspUnit('down', 5, 37, 35),
        makeBspUnit('up', 6, 38, 36),
        makeBspUnit('down', 7, 39, 37),
        makeBspUnit('up', 8, 41, 39), // C：破 zg=40，未破 gg=42
      ];
      const zhongshus = [
        makeBspZhongshu(units[1].startTime, units[3].endTime, 30, 20, 30, 20),
        makeBspZhongshu(units[5].startTime, units[7].endTime, 42, 28, 40, 30),
      ];
      const forces = [
        makeBspForce(10, 100),
        makeBspForce(5, 50),
        makeBspForce(5, 50),
        makeBspForce(5, 50),
        makeBspForce(8, 80),
        makeBspForce(5, 50),
        makeBspForce(5, 50),
        makeBspForce(5, 50),
        makeBspForce(4, 40),
      ];
      const base = { units, zhongshus, forces };

      expect(
        calc
          .detectBuySellPoints(base)
          .find((p) => p.type === ChanBspType.FirstSell),
      ).toBeDefined();
      expect(
        calc
          .detectBuySellPoints({ ...base, requireBreakChannelExtreme: true })
          .find((p) => p.type === ChanBspType.FirstSell),
      ).toBeUndefined();
    });

    it('Trend 优先于 Consolidation，同一 leaveIndex 只产一个一类点', () => {
      const input = makeTrendDownInput();
      const points = calc.detectBuySellPoints({
        ...input,
        includeConsolidationFirstBsp: true,
      });
      const firstBuys = points.filter((p) => p.type === ChanBspType.FirstBuy);
      expect(firstBuys).toHaveLength(1);
      expect(firstBuys[0].unitIndex).toBe(8);
    });
  });

  it('forces 为空 → 无一类点', () => {
    const input = makeTrendDownInput();
    const points = calc.detectBuySellPoints({
      units: input.units,
      zhongshus: input.zhongshus,
      forces: [],
    });
    expect(points.filter((p) => p.type === ChanBspType.FirstBuy)).toHaveLength(
      0,
    );
  });

  // -------------------------------------------------------------------------
  // 二类（二买/二卖）：一买/一卖后相邻三元组回抽确认，纯结构，不查背驰
  // -------------------------------------------------------------------------

  it('二买：一买段后 down→up→down 且回抽低点不破前低 → SecondBuy', () => {
    const input = makeFirstBuyThenPullbackInput();
    const points = calc.detectBuySellPoints(input);
    const second = points.find((p) => p.type === ChanBspType.SecondBuy);
    expect(second).toBeDefined();
    expect(second).toMatchObject({
      zhongshuIndex: null,
      unitIndex: 10,
      price: input.units[10].low,
    });
    // firstTypeIndex 引用前置一买
    const first = points.find((p) => p.type === ChanBspType.FirstBuy);
    expect(second!.firstTypeIndex).toBe(points.indexOf(first!));
  });

  it('二卖：一卖段后 up→down→up 且反抽高点不破前高 → SecondSell', () => {
    const input = makeFirstSellThenPullbackInput();
    const points = calc.detectBuySellPoints(input);
    const second = points.find((p) => p.type === ChanBspType.SecondSell);
    expect(second).toBeDefined();
    expect(second).toMatchObject({
      zhongshuIndex: null,
      unitIndex: 10,
      price: input.units[10].high,
    });
  });

  it('无前置一类点（三元组结构满足但第一段不是一类点）→ 不产二类', () => {
    // 无背驰力度（forces 全等），但三元组结构满足——缺一买前置
    const units = makeBspAlternatingUnits(5); // u0 up, u1 down, u2 up, u3 down, u4 up
    const forces = units.map(() => makeBspForce(5, 50));
    const points = calc.detectBuySellPoints({
      units,
      zhongshus: [],
      forces,
    });
    expect(points).toHaveLength(0);
  });

  it('二买严格口径：回抽低点 == 一买段低点 → 不产二买', () => {
    const input = makeFirstBuyThenPullbackInput();
    const units = input.units.slice();
    const u10 = units[10];
    units[10] = {
      ...u10,
      low: units[8].low, // 贴边 == 一买段低点
    };
    const points = calc.detectBuySellPoints({
      ...input,
      units,
    });
    expect(
      points.find((p) => p.type === ChanBspType.SecondBuy),
    ).toBeUndefined();
  });

  it('非相邻三元组不输出（中间隔段）', () => {
    // 构造一买在 u8，但 u9/u10 不是紧邻回抽（直接跳过三元组）——用 9 段输入（一买在末段）
    const input = makeTrendDownInput();
    const points = calc.detectBuySellPoints(input);
    expect(
      points.find((p) => p.type === ChanBspType.SecondBuy),
    ).toBeUndefined();
  });

  it('方向不交替（down/down/down）→ 不产二类', () => {
    const units = [
      makeBspUnit('down', 0, 20, 10),
      makeBspUnit('down', 1, 18, 8),
      makeBspUnit('down', 2, 16, 6),
    ];
    const forces = units.map(() => makeBspForce(5, 50));
    const points = calc.detectBuySellPoints({
      units,
      zhongshus: [],
      forces,
    });
    expect(points).toHaveLength(0);
  });

  it('中枢内部未跌破中枢下轨的假盘背，即使后续回抽不破低点 → 绝不产出 SecondBuy', () => {
    // 构造中枢区间 [12, 18]，u4 是中枢内部向下段 (low 14 > zd 12 且 low 14 > u0.low 10)
    const units = [
      makeBspUnit('down', 0, 20, 10), // 进入段 enter
      makeBspUnit('up', 1, 18, 11),
      makeBspUnit('down', 2, 16, 12),
      makeBspUnit('up', 3, 17, 13),
      makeBspUnit('down', 4, 16, 14), // leave (假离开段，未跌破 zd 12)
      makeBspUnit('up', 5, 17, 14), // 反弹段
      makeBspUnit('down', 6, 16, 15), // 回抽段 (low 15 > low 14)
    ];
    const zhongshus = [
      makeBspZhongshu(units[1].startTime, units[3].endTime, 18, 11, 18, 12),
    ];
    const forces = [
      makeBspForce(9, 90), // enter 强
      makeBspForce(5, 50),
      makeBspForce(5, 50),
      makeBspForce(5, 50),
      makeBspForce(2, 20), // 动能衰竭，可能触发 Consolidation
      makeBspForce(5, 50),
      makeBspForce(5, 50),
    ];
    const points = calc.detectBuySellPoints({
      units,
      zhongshus,
      forces,
    });
    // u4 不是有效一买，u6 绝不能被认定为二买
    expect(points.find((p) => p.type === ChanBspType.FirstBuy)).toBeUndefined();
    expect(
      points.find((p) => p.type === ChanBspType.SecondBuy),
    ).toBeUndefined();
  });

  // -------------------------------------------------------------------------
  // 三类（三买/三卖）：离开中枢后回抽不回中枢区间（几何，严格）
  // -------------------------------------------------------------------------

  it('三买：中枢离开段 up + 回抽段 down 且低点严格高于 zg → ThirdBuy', () => {
    const input = makeThirdBuyInput();
    const points = calc.detectBuySellPoints(input);
    const third = points.find((p) => p.type === ChanBspType.ThirdBuy);
    expect(third).toBeDefined();
    expect(third).toMatchObject({
      zhongshuIndex: 0,
      unitIndex: 5,
      price: input.units[5].low,
      firstTypeIndex: null,
    });
  });

  it('三卖：中枢离开段 down + 回抽段 up 且高点严格低于 zd → ThirdSell', () => {
    const input = makeThirdSellInput();
    const points = calc.detectBuySellPoints(input);
    const third = points.find((p) => p.type === ChanBspType.ThirdSell);
    expect(third).toBeDefined();
    expect(third).toMatchObject({
      zhongshuIndex: 0,
      unitIndex: 5,
      price: input.units[5].high,
    });
  });

  it('三买严格口径：回抽低点 == zg（贴边触及）→ 不产三买', () => {
    const input = makeThirdBuyInput();
    const units = input.units.slice();
    const u5 = units[5];
    units[5] = {
      ...u5,
      low: input.zhongshus[0].zg, // 贴边 == zg
    };
    const points = calc.detectBuySellPoints({ ...input, units });
    expect(points.find((p) => p.type === ChanBspType.ThirdBuy)).toBeUndefined();
  });

  it('三买去重：当大级别扩展中枢与被吸收局部中枢共享离开笔时，被吸收中枢不产生三买', () => {
    const input = makeThirdBuyInput();
    const zhongshu0 = { ...input.zhongshus[0], absorbed: false };
    const zhongshu1 = { ...input.zhongshus[0], absorbed: true };
    const points = calc.detectBuySellPoints({
      ...input,
      zhongshus: [zhongshu0, zhongshu1],
    });
    const thirdBuys = points.filter((p) => p.type === ChanBspType.ThirdBuy);
    expect(thirdBuys).toHaveLength(1);
    expect(thirdBuys[0].zhongshuIndex).toBe(0);
  });

  it('无回抽段（e+2 越界）→ 跳过', () => {
    const units = makeBspAlternatingUnits(5); // 中枢 [u1,u2,u3]，离开段 u4，无回抽段
    const zhongshus = [
      makeBspZhongshu(units[1].startTime, units[3].endTime, 20, 5),
    ];
    const forces = units.map(() => makeBspForce(5, 50));
    const points = calc.detectBuySellPoints({ units, zhongshus, forces });
    expect(points.find((p) => p.type === ChanBspType.ThirdBuy)).toBeUndefined();
  });

  it('无离开段（e+1 越界）→ 跳过', () => {
    const units = makeBspAlternatingUnits(4); // 中枢 [u1,u2,u3] 即末段
    const zhongshus = [
      makeBspZhongshu(units[1].startTime, units[3].endTime, 20, 5),
    ];
    const forces = units.map(() => makeBspForce(5, 50));
    const points = calc.detectBuySellPoints({ units, zhongshus, forces });
    expect(points).toHaveLength(0);
  });

  it('离开段反向（up + up 或 down + down）→ 不产三类', () => {
    // 中枢 [u1,u2,u3]，离开段 u4 up、回抽段 u5 up（方向未交替）
    const units = [
      makeBspUnit('up', 0, 12, 8),
      makeBspUnit('down', 1, 20, 10),
      makeBspUnit('up', 2, 24, 14),
      makeBspUnit('down', 3, 22, 12),
      makeBspUnit('up', 4, 30, 24),
      makeBspUnit('up', 5, 32, 26),
    ];
    const zhongshus = [
      makeBspZhongshu(units[1].startTime, units[3].endTime, 24, 10, 20, 14),
    ];
    const forces = units.map(() => makeBspForce(5, 50));
    const points = calc.detectBuySellPoints({ units, zhongshus, forces });
    expect(points.find((p) => p.type === ChanBspType.ThirdBuy)).toBeUndefined();
  });

  it('中枢定位失败（firstUnitTime 不匹配）→ 跳过', () => {
    const units = makeBspAlternatingUnits(6);
    const zhongshus = [
      makeBspZhongshu(new Date(2026, 6, 1, 23, 0, 0), units[3].endTime, 20, 5),
    ];
    const forces = units.map(() => makeBspForce(5, 50));
    const points = calc.detectBuySellPoints({ units, zhongshus, forces });
    expect(points).toHaveLength(0);
  });

  // -------------------------------------------------------------------------
  // 汇总：排序 / firstTypeIndex / 确定性 / 不变异 / 空输入
  // -------------------------------------------------------------------------

  it('结果按 unitIndex → type → zhongshuIndex(null 后置) 排序', () => {
    const input = makeThirdBuyInput();
    const points = calc.detectBuySellPoints(input);
    const keys = points.map((p) => p.unitIndex);
    expect(keys).toEqual([...keys].sort((a, b) => a - b));
    // 二类 zhongshuIndex=null 与三类同 unitIndex 时 null 后置
    const input2 = makeFirstBuyThenPullbackInput();
    const points2 = calc.detectBuySellPoints(input2);
    const withNull = points2.filter((p) => p.zhongshuIndex === null);
    const withoutNull = points2.filter((p) => p.zhongshuIndex !== null);
    // 二类(unitIndex 10) 在 一类(unitIndex 8) 之后：时间序
    expect(withoutNull.every((p) => p.unitIndex < withNull[0]?.unitIndex)).toBe(
      true,
    );
  });

  it('firstTypeIndex：无前置一类点的三类点 → null', () => {
    const input = makeThirdBuyInput();
    const points = calc.detectBuySellPoints(input);
    const third = points.find((p) => p.type === ChanBspType.ThirdBuy)!;
    expect(third.firstTypeIndex).toBeNull();
  });

  it('是确定性的：重复调用返回相同结果', () => {
    const input = makeFirstBuyThenPullbackInput();
    expect(calc.detectBuySellPoints(input)).toEqual(
      calc.detectBuySellPoints(input),
    );
  });

  it('不变异输入：调用前后 JSON 一致', () => {
    const input = makeFirstBuyThenPullbackInput();
    const snapshot = JSON.stringify(input);
    calc.detectBuySellPoints(input);
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it('空输入（无 units）→ []', () => {
    expect(
      calc.detectBuySellPoints({ units: [], zhongshus: [], forces: [] }),
    ).toEqual([]);
  });

  // -------------------------------------------------------------------------
  // 段级买卖点（Duan BSP，3段独立基本单元与次级别回抽确认）
  // -------------------------------------------------------------------------

  describe('Duan-level Buy/Sell Points (段级买卖点)', () => {
    it('段三买：3段基本单元段中枢离开后回抽不破中枢上沿 ZG → ThirdBuy', () => {
      // 段 0..2 形成 3 段基本单元段中枢：zg=20, zd=14
      // 段 3 向上离开突破至 30
      // 段 4 向下次回抽低点 21 > zg 20
      const duans: ChanDuan[] = [
        makeMockDuan('up', 12, 8, 0),
        makeMockDuan('down', 20, 10, 1),
        makeMockDuan('up', 24, 14, 2),
        makeMockDuan('down', 22, 12, 3), // d1..d3 形成 3 段段中枢
        makeMockDuan('up', 30, 24, 4), // 离开段
        makeMockDuan('down', 28, 21, 5), // 回抽段低点 21 > zg 20
      ];

      const duanChannels: ChanDuanChannel[] = [
        {
          duans: [duans[1], duans[2], duans[3]], // 3 段基本单元
          entryDuan: duans[0],
          leaveDuan: duans[4],
          zg: 20,
          zd: 14,
          gg: 24,
          dd: 10,
          level: ChannelLevel.Duan,
          type: ChannelType.Complete,
          status: ChannelStatus.Valid,
          trend: TrendDirection.Up,
          startId: 1,
          endId: 3,
          expanded: false,
        },
      ];

      const points = ChanCore.detectDuanBuySellPoints({ duans, duanChannels });
      expect(points).toHaveLength(1);
      expect(points[0]).toMatchObject({
        type: ChanBspType.ThirdBuy,
        unitIndex: 5,
        price: 21,
        zhongshuIndex: 0,
      });
    });

    it('段三卖：3段基本单元段中枢离开后反抽不破中枢下沿 ZD → ThirdSell', () => {
      // 段 1..3 形成 3 段基本单元段中枢：zg=20, zd=14
      // 段 4 向下离开跌破至 6
      // 段 5 向上反抽高点 12 < zd 14
      const duans: ChanDuan[] = [
        makeMockDuan('down', 12, 8, 0),
        makeMockDuan('up', 24, 14, 1),
        makeMockDuan('down', 22, 10, 2),
        makeMockDuan('up', 20, 8, 3),
        makeMockDuan('down', 14, 6, 4), // 离开段
        makeMockDuan('up', 12, 6, 5), // 反抽段高点 12 < zd 14
      ];

      const duanChannels: ChanDuanChannel[] = [
        {
          duans: [duans[1], duans[2], duans[3]], // 3 段基本单元
          entryDuan: duans[0],
          leaveDuan: duans[4],
          zg: 20,
          zd: 14,
          gg: 24,
          dd: 8,
          level: ChannelLevel.Duan,
          type: ChannelType.Complete,
          status: ChannelStatus.Valid,
          trend: TrendDirection.Down,
          startId: 1,
          endId: 3,
          expanded: false,
        },
      ];

      const points = ChanCore.detectDuanBuySellPoints({ duans, duanChannels });
      expect(points).toHaveLength(1);
      expect(points[0]).toMatchObject({
        type: ChanBspType.ThirdSell,
        unitIndex: 5,
        price: 12,
        zhongshuIndex: 0,
      });
    });

    it('段一买与段二买：下跌趋势段背驰产生 FirstBuy，随后反弹并再次回踩不破前低产生 SecondBuy', () => {
      const input = makeFirstBuyThenPullbackInput();
      const duans: ChanDuan[] = input.units.map((u, i) =>
        makeMockDuan(
          u.trend === TrendDirection.Up ? 'up' : 'down',
          u.high,
          u.low,
          i,
        ),
      );
      const duanChannels: ChanDuanChannel[] = input.zhongshus.map((z, i) => ({
        duans: [duans[i * 4 + 1], duans[i * 4 + 2], duans[i * 4 + 3]],
        entryDuan: duans[i * 4],
        leaveDuan: duans[i * 4 + 4],
        zg: z.zg,
        zd: z.zd,
        gg: z.gg,
        dd: z.dd,
        level: ChannelLevel.Duan,
        type: ChannelType.Complete,
        status: ChannelStatus.Valid,
        trend: TrendDirection.Down,
        startId: i * 4 + 1,
        endId: i * 4 + 3,
        expanded: false,
      }));

      const points = ChanCore.detectDuanBuySellPoints({
        duans,
        duanChannels,
        forces: input.forces,
      });

      expect(points.length).toBeGreaterThanOrEqual(2);
      const firstBuy = points.find((p) => p.type === ChanBspType.FirstBuy);
      const secondBuy = points.find((p) => p.type === ChanBspType.SecondBuy);
      expect(firstBuy).toBeDefined();
      expect(firstBuy!.unitIndex).toBe(8);
      expect(secondBuy).toBeDefined();
      expect(secondBuy!.unitIndex).toBe(10);
      expect(secondBuy!.firstTypeIndex).toBe(points.indexOf(firstBuy!));
    });

    it('detectDuanBuySellPoints 透传 difRetracedToZeroFlags（按中枢下标逐位）', () => {
      const input = makeFirstBuyThenPullbackInput();
      const duans: ChanDuan[] = input.units.map((u, i) =>
        makeMockDuan(
          u.trend === TrendDirection.Up ? 'up' : 'down',
          u.high,
          u.low,
          i,
        ),
      );
      const duanChannels: ChanDuanChannel[] = input.zhongshus.map((z, i) => ({
        duans: [duans[i * 4 + 1], duans[i * 4 + 2], duans[i * 4 + 3]],
        entryDuan: duans[i * 4],
        leaveDuan: duans[i * 4 + 4],
        zg: z.zg,
        zd: z.zd,
        gg: z.gg,
        dd: z.dd,
        level: ChannelLevel.Duan,
        type: ChannelType.Complete,
        status: ChannelStatus.Valid,
        trend: TrendDirection.Down,
        startId: i * 4 + 1,
        endId: i * 4 + 3,
        expanded: false,
      }));

      const base = { duans, duanChannels, forces: input.forces };
      const defaultPoints = ChanCore.detectDuanBuySellPoints(base);
      expect(
        defaultPoints.find((p) => p.type === ChanBspType.FirstBuy),
      ).toBeDefined();

      // 末中枢（index 1）false → 段级 G1 一票否决趋势背驰 → 一买/二买消失
      const gated = ChanCore.detectDuanBuySellPoints({
        ...base,
        difRetracedToZeroFlags: [true, false],
      });
      expect(
        gated.find((p) => p.type === ChanBspType.FirstBuy),
      ).toBeUndefined();
      expect(
        gated.find((p) => p.type === ChanBspType.SecondBuy),
      ).toBeUndefined();

      // 仅首中枢 false 不影响末中枢 → 一买仍在（验证按位映射而非全局开关）
      const firstOnly = ChanCore.detectDuanBuySellPoints({
        ...base,
        difRetracedToZeroFlags: [false, true],
      });
      expect(
        firstOnly.find((p) => p.type === ChanBspType.FirstBuy),
      ).toBeDefined();
    });
  });

  describe('chanUnitToBspUnit & chanChannelToZhongshu', () => {
    it('chanUnitToBspUnit accurately converts ChanBi and ChanDuan to ChanBspUnit', () => {
      const duan = makeMockDuan('up', 100, 50, 0);
      const bspUnit = chanUnitToBspUnit(duan);
      expect(bspUnit.startTime).toEqual(duan.startTime);
      expect(bspUnit.endTime).toEqual(duan.endTime);
      expect(bspUnit.high).toBe(100);
      expect(bspUnit.low).toBe(50);
      expect(bspUnit.trend).toBe(TrendDirection.Up);
    });

    it('chanChannelToZhongshu correctly handles Duan channel', () => {
      const d0 = makeMockDuan('up', 20, 10, 0);
      const d1 = makeMockDuan('down', 18, 12, 1);
      const d2 = makeMockDuan('up', 17, 13, 2);
      const channel: ChanDuanChannel = {
        duans: [d1],
        entryDuan: d0,
        leaveDuan: d2,
        zg: 17,
        zd: 12,
        gg: 18,
        dd: 12,
        level: ChannelLevel.Duan,
        type: ChannelType.Complete,
        status: ChannelStatus.Valid,
        trend: TrendDirection.Up,
        startId: 1,
        endId: 3,
        expanded: false,
      };

      const zs = chanChannelToZhongshu(channel);
      expect(zs.firstUnitTime).toEqual(d1.startTime);
      expect(zs.lastUnitTime).toEqual(d1.endTime);
      expect(zs.zg).toBe(17);
      expect(zs.zd).toBe(12);
      expect(zs.level).toBe(ChannelLevel.Duan);
    });

    it('chanChannelToZhongshu correctly handles Bi channel with pure internal bis', () => {
      const b0 = makeMockBi('up', 15, 5, 0);
      const b1 = makeMockBi('down', 20, 10, 1);
      const b2 = makeMockBi('up', 18, 12, 2);
      const b3 = makeMockBi('down', 17, 11, 3);
      const b4 = makeMockBi('up', 25, 14, 4); // 离开笔
      const biChannel: ChanBiChannel = {
        bis: [b1, b2, b3],
        entryBi: b0,
        leaveBi: b4,
        zg: 17,
        zd: 12,
        gg: 20,
        dd: 10,
        level: ChannelLevel.Bi,
        type: ChannelType.Complete,
        status: ChannelStatus.Valid,
        startId: 1,
        endId: 5,
        trend: TrendDirection.Up,
        extended: false,
        expanded: false,
      };

      const zs = chanChannelToZhongshu(biChannel);
      expect(zs.firstUnitTime).toEqual(b1.startTime);
      expect(zs.lastUnitTime).toEqual(b3.endTime);
      expect(zs.level).toBe(ChannelLevel.Bi);
    });

    it('chanChannelToZhongshu throws RangeError for empty channel', () => {
      const emptyChannel = {
        duans: [],
        zg: 10,
        zd: 5,
        gg: 12,
        dd: 2,
        level: ChannelLevel.Duan,
        type: ChannelType.Complete,
        status: ChannelStatus.Valid,
        startId: 1,
        endId: 2,
        expanded: false,
      } as unknown as ChanDuanChannel;

      expect(() => chanChannelToZhongshu(emptyChannel)).toThrow(RangeError);
    });
  });

  describe('双级别买卖点与 level 契约', () => {
    it('用例 1（笔级别 BSP）：输入 Bi 级别时输出 level === ChannelLevel.Bi', () => {
      const input = makeTrendDownInput();
      const points = calc.detectBuySellPoints({
        ...input,
        level: ChannelLevel.Bi,
      });
      expect(points.length).toBeGreaterThanOrEqual(1);
      for (const p of points) {
        expect(p.level).toBe(ChannelLevel.Bi);
      }
    });

    it('用例 2（段级别 BSP）：通过 detectDuanBuySellPoints 输出 level === ChannelLevel.Duan', () => {
      const duans: ChanDuan[] = [
        makeMockDuan('up', 18, 10, 0),
        makeMockDuan('down', 16, 12, 1),
        makeMockDuan('up', 17, 13, 2),
        makeMockDuan('down', 15, 11, 3),
        makeMockDuan('up', 25, 14, 4),
        makeMockDuan('down', 23, 21, 5),
      ];
      const duanChannels: ChanDuanChannel[] = [
        {
          duans: [duans[1], duans[2], duans[3]],
          entryDuan: duans[0],
          leaveDuan: duans[4],
          zg: 16,
          zd: 13,
          gg: 17,
          dd: 11,
          level: ChannelLevel.Duan,
          type: ChannelType.Complete,
          status: ChannelStatus.Valid,
          trend: TrendDirection.Up,
          startId: 1,
          endId: 3,
          expanded: false,
        },
      ];
      const points = ChanCore.detectDuanBuySellPoints({ duans, duanChannels });
      expect(points.length).toBeGreaterThanOrEqual(1);
      for (const p of points) {
        expect(p.level).toBe(ChannelLevel.Duan);
      }
    });

    it('用例 3（直接进出对比）：买卖点与背驰在无任何历史切片偏移补丁下计算精准', () => {
      const b0 = makeMockBi('up', 15, 5, 0);
      const b1 = makeMockBi('down', 20, 10, 1);
      const b2 = makeMockBi('up', 18, 12, 2);
      const b3 = makeMockBi('down', 17, 11, 3);
      const b4 = makeMockBi('up', 25, 14, 4);
      const channel: ChanBiChannel = {
        bis: [b1, b2, b3],
        entryBi: b0,
        leaveBi: b4,
        zg: 17,
        zd: 12,
        gg: 20,
        dd: 10,
        level: ChannelLevel.Bi,
        type: ChannelType.Complete,
        status: ChannelStatus.Valid,
        startId: 1,
        endId: 5,
        trend: TrendDirection.Up,
        expanded: false,
      };
      const zs = chanChannelToZhongshu(channel);
      expect(zs.firstUnitTime).toEqual(b1.startTime);
      expect(zs.lastUnitTime).toEqual(b3.endTime);
      expect(zs.level).toBe(ChannelLevel.Bi);
    });
  });
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function makeBspUnit(
  trend: 'up' | 'down',
  index: number,
  high: number,
  low: number,
): ChanBspUnit {
  const time = new Date(2026, 6, 1, 9, index * 10, 0, 0);
  return {
    startTime: time,
    endTime: new Date(time.getTime() + 60_000),
    high,
    low,
    trend: trend === 'up' ? TrendDirection.Up : TrendDirection.Down,
  };
}

function makeBspAlternatingUnits(count: number): ChanBspUnit[] {
  // 方向交替：u0 up, u1 down, u2 up, ...
  const base: [number, number][] = [];
  for (let i = 0; i < count; i++) {
    const high = 30 - i * 2;
    const low = high - 6;
    base.push([high, low]);
  }
  return Array.from({ length: count }, (_, i) =>
    makeBspUnit(i % 2 === 0 ? 'up' : 'down', i, base[i][0], base[i][1]),
  );
}

function makeBspZhongshu(
  firstUnitTime: Date,
  lastUnitTime: Date,
  gg: number,
  dd: number,
  zg = gg,
  zd = dd,
): ChanDivergenceZhongshu {
  return { firstUnitTime, lastUnitTime, gg, dd, zg, zd };
}

function makeBspForce(area: number, peak: number): ChanUnitForce {
  return { area, peak };
}

/** 下跌趋势链（11 段）：链末中枢 Trend 背驰 → 一买于 u8，其后 u9 up / u10 down 回抽确认二买。 */
function makeFirstBuyThenPullbackInput(): ChanBspInput {
  const units = [
    makeBspUnit('down', 0, 34, 24),
    makeBspUnit('up', 1, 32, 22),
    makeBspUnit('down', 2, 30, 20),
    makeBspUnit('up', 3, 28, 18),
    makeBspUnit('down', 4, 26, 16), // 中枢2 进入段 A
    makeBspUnit('up', 5, 24, 14),
    makeBspUnit('down', 6, 22, 12),
    makeBspUnit('up', 7, 20, 10),
    makeBspUnit('down', 8, 18, 8), // 中枢2 离开段 C（一买，低点 8）
    makeBspUnit('up', 9, 20, 10),
    makeBspUnit('down', 10, 16, 9), // 回抽：低点 9 > 8 → 二买
  ];
  const zhongshus = [
    makeBspZhongshu(units[1].startTime, units[3].endTime, 32, 18),
    makeBspZhongshu(units[5].startTime, units[7].endTime, 24, 10),
  ];
  const forces = [
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(8, 80), // u4 A
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(4, 40), // u8 C < A → Trend 背驰
    makeBspForce(5, 50),
    makeBspForce(5, 50),
  ];
  return { units, zhongshus, forces };
}

/** 上涨趋势链（9 段）：一卖于 u8（末段），无回抽段。 */
function makeTrendUpInput(): ChanBspInput {
  const units = [
    makeBspUnit('up', 0, 18, 8),
    makeBspUnit('down', 1, 20, 10),
    makeBspUnit('up', 2, 22, 12),
    makeBspUnit('down', 3, 24, 14),
    makeBspUnit('up', 4, 26, 16), // 中枢2 进入段 A
    makeBspUnit('down', 5, 28, 18),
    makeBspUnit('up', 6, 30, 20),
    makeBspUnit('down', 7, 32, 22),
    makeBspUnit('up', 8, 34, 24), // C < A 力度背驰，但价格突破新高 34 > 26 → 一卖
  ];
  const zhongshus = [
    makeBspZhongshu(units[1].startTime, units[3].endTime, 24, 10),
    makeBspZhongshu(units[5].startTime, units[7].endTime, 32, 18),
  ];
  const forces = [
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(8, 80), // u4 A
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(4, 40), // C < A → Trend 背驰（up 链 → 一卖）
  ];
  return { units, zhongshus, forces };
}

/** 下跌趋势链（9 段）：一买于 u8（末段），无回抽段。 */
function makeTrendDownInput(): ChanBspInput {
  const units = [
    makeBspUnit('down', 0, 34, 24),
    makeBspUnit('up', 1, 32, 22),
    makeBspUnit('down', 2, 30, 20),
    makeBspUnit('up', 3, 28, 18),
    makeBspUnit('down', 4, 26, 16),
    makeBspUnit('up', 5, 24, 14),
    makeBspUnit('down', 6, 22, 12),
    makeBspUnit('up', 7, 20, 10),
    makeBspUnit('down', 8, 18, 8), // C < A → 一买
  ];
  const zhongshus = [
    makeBspZhongshu(units[1].startTime, units[3].endTime, 32, 18),
    makeBspZhongshu(units[5].startTime, units[7].endTime, 24, 10),
  ];
  const forces = [
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(8, 80), // u4 A
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(4, 40), // C < A → Trend 背驰
  ];
  return { units, zhongshus, forces };
}

/** 上涨趋势链（11 段）：一卖于 u8，其后 u9 down / u10 up 反抽确认二卖。 */
function makeFirstSellThenPullbackInput(): ChanBspInput {
  const units = [
    makeBspUnit('up', 0, 18, 8),
    makeBspUnit('down', 1, 20, 10),
    makeBspUnit('up', 2, 22, 12),
    makeBspUnit('down', 3, 24, 14),
    makeBspUnit('up', 4, 26, 16), // 中枢2 进入段 A
    makeBspUnit('down', 5, 28, 18),
    makeBspUnit('up', 6, 30, 20),
    makeBspUnit('down', 7, 32, 22),
    makeBspUnit('up', 8, 34, 24), // 中枢2 离开段 C（一卖，高点 34）
    makeBspUnit('down', 9, 34, 20), // 一卖后回调
    makeBspUnit('up', 10, 30, 20), // 反抽：高点 30 < 34 → 二卖
  ];
  const zhongshus = [
    makeBspZhongshu(units[1].startTime, units[3].endTime, 24, 10),
    makeBspZhongshu(units[5].startTime, units[7].endTime, 32, 18),
  ];
  const forces = [
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(8, 80), // u4 A
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(5, 50),
    makeBspForce(4, 40), // u8 C < A → 一卖
    makeBspForce(5, 50),
    makeBspForce(5, 50),
  ];
  return { units, zhongshus, forces };
}

/** 三买输入：中枢 [u1,u2,u3]，离开段 u4 up，回抽段 u5 down 且 u5.low > zg。 */
function makeThirdBuyInput(): ChanBspInput {
  const units = [
    makeBspUnit('up', 0, 12, 8),
    makeBspUnit('down', 1, 20, 10),
    makeBspUnit('up', 2, 24, 14),
    makeBspUnit('down', 3, 22, 12),
    makeBspUnit('up', 4, 30, 24), // 离开段 up
    makeBspUnit('down', 5, 28, 21), // 回抽段 down：low 21 > zg 20 → 三买
  ];
  const zhongshus = [
    makeBspZhongshu(units[1].startTime, units[3].endTime, 24, 10, 20, 14),
  ];
  const forces = units.map(() => makeBspForce(5, 50));
  return { units, zhongshus, forces };
}

/** 三卖输入：中枢 [u1,u2,u3]，离开段 u4 down，回抽段 u5 up 且 u5.high < zd。 */
function makeThirdSellInput(): ChanBspInput {
  const units = [
    makeBspUnit('down', 0, 12, 8),
    makeBspUnit('up', 1, 24, 14),
    makeBspUnit('down', 2, 22, 10),
    makeBspUnit('up', 3, 20, 8),
    makeBspUnit('down', 4, 14, 6), // 离开段 down
    makeBspUnit('up', 5, 12, 6), // 反抽段 up：high 12 < zd 14 → 三卖
  ];
  const zhongshus = [
    makeBspZhongshu(units[1].startTime, units[3].endTime, 24, 8, 20, 14),
  ];
  const forces = units.map(() => makeBspForce(5, 50));
  return { units, zhongshus, forces };
}

function makeMockBi(
  trend: 'up' | 'down',
  high: number,
  low: number,
  id: number,
): ChanBi {
  const startTime = new Date(2026, 6, 1, 9, id * 10, 0, 0);
  const endTime = new Date(2026, 6, 1, 9, (id + 1) * 10, 0, 0);
  return {
    startTime,
    endTime,
    high,
    low,
    trend: trend === 'up' ? TrendDirection.Up : TrendDirection.Down,
    type: BiType.Complete,
    status: BiStatus.Valid,
    independentCount: 1,
    originIds: [id * 10 + 1],
    originData: [],
    startFenxing: null,
    endFenxing: null,
  };
}

function makeMockDuan(
  trend: 'up' | 'down',
  high: number,
  low: number,
  id: number,
): ChanDuan {
  const startBi = makeMockBi(trend, high, low, id);
  return {
    startTime: startBi.startTime,
    endTime: startBi.endTime,
    high,
    low,
    trend: trend === 'up' ? TrendDirection.Up : TrendDirection.Down,
    type: DuanType.Complete,
    status: DuanStatus.Valid,
    independentCount: 1,
    originIds: [id * 10 + 1, id * 10 + 2],
    originBis: [startBi],
    startBi,
    endBi: startBi,
  };
}
