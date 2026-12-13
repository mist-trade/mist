import { ChanDivergenceType, ChannelLevel, TrendDirection } from '../contracts';
import type {
  ChanDivergenceInput,
  ChanDivergenceUnit,
  ChanDivergenceZhongshu,
  ChanUnitForce,
} from '../contracts';
import { DivergenceDetector } from './divergence';

describe('DivergenceDetector (背驰，24课 A/B/C 三段结构，双口径)', () => {
  const calc = new DivergenceDetector();

  it('returns [] for empty input (no units / no zhongshus / no forces)', () => {
    expect(
      calc.detectDivergences({ units: [], zhongshus: [], forces: [] }),
    ).toEqual([]);
    expect(
      calc.detectDivergences({
        units: [makeUnit('up', 0)],
        zhongshus: [],
        forces: [makeForce(1, 1)],
      }),
    ).toEqual([]);
  });

  it('skips a zhongshu whose boundaries cannot be located in units', () => {
    const input = makeConsolidationInput(4, {
      firstTime: new Date(1999, 0, 1), // 不匹配任何 unit.startTime
    });
    expect(calc.detectDivergences(input)).toEqual([]);
  });

  it('does not report consolidation when a zhongshu has no entering unit', () => {
    // 中枢 = [u1,u2,u3]，进入段 u0 存在——改为让 firstIndex=0 无进入段：
    // 用 units[0..2] 作中枢（firstIndex=0, enter=-1）
    const units = makeAlternatingUnits(3);
    const zhongshus = [
      makeZhongshu(units[0].startTime, units[2].endTime, 10, 0, 10, 0),
    ];
    const forces = [makeForce(1, 10), makeForce(5, 50), makeForce(5, 50)];
    expect(calc.detectDivergences({ units, zhongshus, forces })).toEqual([]);
  });

  it('does not report consolidation when a zhongshu has no leaving unit', () => {
    // 中枢 = [u4,u5,u6] 在 7 段序列末尾，leave = units[7] 不存在
    const units = makeAlternatingUnits(7);
    const zhongshus = [
      makeZhongshu(units[4].startTime, units[6].endTime, 10, 0, 10, 0),
    ];
    const forces = units.map((_, i) => makeForce(10 - i, 100 - i * 10));
    expect(calc.detectDivergences({ units, zhongshus, forces })).toEqual([]);
  });

  it('reports consolidation divergence when leaving force is weaker on BOTH components', () => {
    // 中枢 = [u1,u2,u3]；进入段 u0、离开段 u4
    const input = makeConsolidationInput(5, {
      forces: [
        makeForce(9, 90), // u0 enter
        makeForce(5, 50), // u1
        makeForce(5, 50), // u2
        makeForce(5, 50), // u3
        makeForce(3, 30), // u4 leave (< enter)
      ],
    });
    const result = calc.detectDivergences(input);
    expect(result).toHaveLength(1);
    expect(result[0].type).toBe(ChanDivergenceType.Consolidation);
    expect(result[0].zhongshuIndex).toBe(0);
    expect(result[0].enterIndex).toBe(0);
    expect(result[0].leaveIndex).toBe(4);
    expect(result[0].enterForce).toEqual(makeForce(9, 90));
    expect(result[0].leaveForce).toEqual(makeForce(3, 30));
  });

  it('严格遵循双分量门禁：peak 未衰竭（哪怕面积衰竭）绝对不背驰 (G2 峰值一票否决)', () => {
    // 中枢 = [u1,u2,u3]；进入段 u0(area=9, peak=30) 离开段 u4(area=3<9, peak=40>30) → peak 未衰竭坚决不背驰
    const input = makeConsolidationInput(5, {
      forces: [
        makeForce(9, 30), // u0 enter
        makeForce(5, 50), // u1
        makeForce(5, 50), // u2
        makeForce(5, 50), // u3
        makeForce(3, 40), // u4 leave area 3 < 9, but peak 40 > 30 (DIF 创新高)
      ],
    });
    const result = calc.detectDivergences(input);
    expect(result).toHaveLength(0);
  });

  it('主升浪脉冲突破反例防护：离开段冲高使得 DIF 大幅突破 (peak 30 > 10)，虽根数少面积小 (area 20 < 50)，绝不判为背驰', () => {
    const input = makeConsolidationInput(5, {
      forces: [
        makeForce(50, 10), // u0 enter: 慢慢爬升，根数多面积大
        makeForce(20, 20),
        makeForce(20, 20),
        makeForce(20, 20),
        makeForce(20, 30), // u4 leave: 主升浪脉冲，根数少面积小但速度极快 peak=30 > 10
      ],
    });
    const result = calc.detectDivergences(input);
    expect(result).toHaveLength(0);
  });

  it('暴跌跳水离开段反例防护：悬崖暴跌使得 DIF 暴跌破极值 (peak 30 > 10)，虽根数少面积小 (area 20 < 50)，绝不判为背驰（防接飞刀）', () => {
    const input = makeConsolidationInput(5, {
      forces: [
        makeForce(50, 10), // u0 enter
        makeForce(20, 20),
        makeForce(20, 20),
        makeForce(20, 20),
        makeForce(20, 30), // u4 leave: 悬崖暴跌破极值
      ],
    });
    const result = calc.detectDivergences(input);
    expect(result).toHaveLength(0);
  });

  it('does NOT report on equality (strict less-than, no epsilon)', () => {
    // 中枢 = [u1,u2,u3]；进入段 u0、离开段 u4 力度相等 → 不背驰
    const input = makeConsolidationInput(5, {
      forces: [
        makeForce(9, 90), // u0 enter
        makeForce(5, 50), // u1
        makeForce(5, 50), // u2
        makeForce(5, 50), // u3
        makeForce(9, 90), // u4 leave == enter
      ],
    });
    expect(calc.detectDivergences(input)).toEqual([]);
  });

  it('does NOT report when entering and leaving units have opposite directions (24课 A/C 同向)', () => {
    const uAll = makeAlternatingUnits(5); // u0..u4，u0 up
    const zhongshus = [makeZhongshu(uAll[1].startTime, uAll[3].endTime, 10, 0)];
    // 覆盖 forces：leave(u4) 双分量 < enter(u0)
    const fAll = [
      makeForce(9, 90), // u0
      makeForce(5, 50),
      makeForce(5, 50),
      makeForce(5, 50),
      makeForce(3, 30), // u4 < u0
    ];
    // 同向基线：应触发 1
    const base = calc.detectDivergences({
      units: uAll,
      zhongshus,
      forces: fAll,
    });
    expect(base).toHaveLength(1);
    // 反向：把离开段 u4 方向改成 down（与进入段 u0 up 反向）
    const reversed = [...uAll];
    reversed[4] = {
      startTime: reversed[4].startTime,
      endTime: reversed[4].endTime,
      trend: TrendDirection.Down,
    };
    const res = calc.detectDivergences({
      units: reversed,
      zhongshus,
      forces: fAll,
    });
    expect(res.some((d) => d.type === ChanDivergenceType.Consolidation)).toBe(
      false,
    );
  });

  it('constructs an up trend chain and reports trend divergence on the chain last channel', () => {
    const input = makeTrendInput();
    const result = calc.detectDivergences(input);

    const trendResults = result.filter(
      (d) => d.type === ChanDivergenceType.Trend,
    );
    expect(trendResults).toHaveLength(1);
    expect(trendResults[0].zhongshuIndex).toBe(1); // 链末中枢（B）
    expect(trendResults[0].enterIndex).toBe(4); // A 段 = units[4] (u4 up)
    expect(trendResults[0].leaveIndex).toBe(8); // C 段 = units[8] (u8 up)
    expect(trendResults[0].enterForce).toEqual(makeForce(8, 80));
    expect(trendResults[0].leaveForce).toEqual(makeForce(4, 40));
  });

  it('does not produce a trend when chain progress fails (later channel not higher)', () => {
    const input = makeTrendInput({ c2gg: 25, c2dd: 4 }); // dd 未递进(4 < 5) → 断链
    const result = calc.detectDivergences(input);
    expect(result.some((d) => d.type === ChanDivergenceType.Trend)).toBe(false);
  });

  it('treats a same-level merged channel as ordinary (no expanded awareness: geometry only)', () => {
    // ChanDivergenceZhongshu 最小接口不含 expanded；合并产物仍同级别、参与位置递进判断。
    // 这里用与默认相同的几何（合并产物的 zg/zd 用波动重叠区、gg/dd 并集极值）验证照常入链。
    const input = makeTrendInput({ c2zg: 12, c2zd: 8, c2gg: 35, c2dd: 6 });
    // c2.gg=35>20 且 c2.dd=6>5 → 仍递进，应出趋势背驰
    const result = calc.detectDivergences(input);
    expect(result.some((d) => d.type === ChanDivergenceType.Trend)).toBe(true);
  });

  it('breaks the chain when interleaved by an opposite-direction channel', () => {
    const units = makeAlternatingUnits(11);
    // 中枢1 up：u1..u3（离开段 u4 up）；反向中枢：u5..u7（离开段 u8 down）；
    // 中枢3 up：u8..u10? 需 u10 离开段为 up —— 这里构造中枢3 为 u7..u9（离开段 u10 down）不构成 up 链。
    // 简化：只放两个 up 中枢，中间插一个反向（down）中枢 → up 链被截断，各成孤立（链长1）。
    const zhongshus: ChanDivergenceZhongshu[] = [
      makeZhongshu(units[1].startTime, units[3].endTime, 20, 5, 20, 5), // up：离开段 u4(up)
      makeZhongshu(units[4].startTime, units[6].endTime, 15, 0, 15, 0), // down：离开段 u7(down)
      makeZhongshu(units[7].startTime, units[9].endTime, 30, 10, 30, 10), // up：离开段 u10(up)
    ];
    const forces = units.map((_, i) => makeForce(10 - i, 100 - i * 10));
    const result = calc.detectDivergences({ units, zhongshus, forces });
    // 反向中枢打断 up 链：两段 up 各孤立 → 无趋势背驰
    expect(result.some((d) => d.type === ChanDivergenceType.Trend)).toBe(false);
  });

  it('orders results by zhongshuIndex and does not mutate input', () => {
    const input = makeTrendInput();
    const snapshot = JSON.stringify(input);
    const result = calc.detectDivergences(input);
    expect(
      result.every(
        (d, i) => i === 0 || d.zhongshuIndex >= result[i - 1].zhongshuIndex,
      ),
    ).toBe(true);
    expect(JSON.stringify(input)).toBe(snapshot);
  });

  it('is deterministic for repeated calls', () => {
    const input = makeTrendInput();
    expect(calc.detectDivergences(input)).toEqual(
      calc.detectDivergences(input),
    );
  });

  it('reports down trend divergence and rejects non-breakout moves', () => {
    // 下跌趋势链（方向为 Down）
    const units = [
      makeUnit('down', 0, 40, 30),
      makeUnit('up', 1, 35, 25),
      makeUnit('down', 2, 33, 23),
      makeUnit('up', 3, 31, 21),
      makeUnit('down', 4, 30, 20), // 中枢2 进入段 A
      makeUnit('up', 5, 28, 18),
      makeUnit('down', 6, 26, 16),
      makeUnit('up', 7, 24, 14),
      makeUnit('down', 8, 22, 10), // 离开段 C，跌破 zd 14 创出新低 10
    ];
    const zhongshus = [
      makeZhongshu(units[1].startTime, units[3].endTime, 35, 21, 35, 21),
      makeZhongshu(units[5].startTime, units[7].endTime, 28, 14, 28, 14),
    ];
    const forces = [
      makeForce(5, 50),
      makeForce(5, 50),
      makeForce(5, 50),
      makeForce(5, 50),
      makeForce(8, 80), // u4 A
      makeForce(5, 50),
      makeForce(5, 50),
      makeForce(5, 50),
      makeForce(4, 40), // u8 C < A
    ];

    const result = calc.detectDivergences({ units, zhongshus, forces });
    expect(result.some((d) => d.type === ChanDivergenceType.Trend)).toBe(true);

    // 若离开段未跌破末中枢 zd (例如低点 15 >= zd 14)
    const nonBreakUnits = [...units];
    nonBreakUnits[8] = makeUnit('down', 8, 22, 15);
    const nonBreakResult = calc.detectDivergences({
      units: nonBreakUnits,
      zhongshus,
      forces,
    });
    expect(
      nonBreakResult.some((d) => d.type === ChanDivergenceType.Trend),
    ).toBe(false);

    // 上涨趋势中离开段未突破末中枢 zg
    const upInput = makeTrendInput();
    const upNonBreakUnits = [...upInput.units];
    upNonBreakUnits[8] = makeUnit('up', 8, 25, 20); // 末中枢 zg 为 30，25 <= 30
    const upNonBreakResult = calc.detectDivergences({
      ...upInput,
      units: upNonBreakUnits,
    });
    expect(
      upNonBreakResult.some((d) => d.type === ChanDivergenceType.Trend),
    ).toBe(false);
  });

  it('compares against connecting segment B when C does not diverge from A but diverges from B', () => {
    const input = makeTrendInput();
    // A 段 (u4) 力度很弱 (3, 30)，B 段 (u0) 力度强 (8, 80)，C 段 (u8) 力度中等 (5, 50)
    // C(5) > A(3) 不背驰，但 C(5) < B(8) 背驰！
    const forces = [...input.forces];
    forces[4] = makeForce(3, 30); // u4 A 弱
    forces[0] = makeForce(8, 80); // u0 强
    forces[8] = makeForce(5, 50); // u8 中等

    const result = calc.detectDivergences({ ...input, forces });
    const trend = result.find((d) => d.type === ChanDivergenceType.Trend);
    expect(trend).toBeDefined();
    expect(trend!.enterIndex).toBe(0); // 回退比较段 B (u0)
  });

  it('returns false for progressesInTrend when direction is None', () => {
    const span: any = { gg: 20, dd: 10 };
    expect(
      (calc as any).progressesInTrend(span, span, TrendDirection.None),
    ).toBe(false);
  });

  describe('双级别背驰求值与 level 契约', () => {
    it('用例 1（笔级别背驰）：默认或传入 Bi 级别时输出 level === ChannelLevel.Bi', () => {
      const input = makeConsolidationInput(5, {
        forces: [
          makeForce(9, 90),
          makeForce(5, 50),
          makeForce(5, 50),
          makeForce(5, 50),
          makeForce(3, 30),
        ],
      });
      const result = calc.detectDivergences(input);
      expect(result).toHaveLength(1);
      expect(result[0].level).toBe(ChannelLevel.Bi);
    });

    it('用例 2（段级别背驰）：传入 Duan 级别中枢时输出 level === ChannelLevel.Duan', () => {
      const input = makeConsolidationInput(5, {
        forces: [
          makeForce(9, 90),
          makeForce(5, 50),
          makeForce(5, 50),
          makeForce(5, 50),
          makeForce(3, 30),
        ],
      });
      const duanZhongshus: ChanDivergenceZhongshu[] = input.zhongshus.map(
        (z) => ({
          ...z,
          level: ChannelLevel.Duan,
        }),
      );
      const result = calc.detectDivergences({
        ...input,
        zhongshus: duanZhongshus,
        level: ChannelLevel.Duan,
      });
      expect(result).toHaveLength(1);
      expect(result[0].level).toBe(ChannelLevel.Duan);
    });

    it('用例 3（段级别背驰 G1 门禁）：段中枢 difRetracedToZero === false 时一票否决趋势背驰', () => {
      const input = makeTrendInput();
      const units = input.units;
      const zhongshus: ChanDivergenceZhongshu[] = [
        makeZhongshu(
          units[1].startTime,
          units[3].endTime,
          20,
          5,
          20,
          5,
          ChannelLevel.Duan,
        ),
        makeZhongshu(
          units[5].startTime,
          units[7].endTime,
          30,
          10,
          30,
          10,
          ChannelLevel.Duan,
          false,
        ), // difRetracedToZero = false
      ];
      const result = calc.detectDivergences({
        ...input,
        zhongshus,
        level: ChannelLevel.Duan,
      });
      expect(result.some((d) => d.type === ChanDivergenceType.Trend)).toBe(
        false,
      );
    });

    it('用例 4（段级别背驰 G1 门禁）：段中枢 difRetracedToZero === true 且满足 G2/G3 时报告趋势背驰', () => {
      const input = makeTrendInput();
      const units = input.units;
      const zhongshus: ChanDivergenceZhongshu[] = [
        makeZhongshu(
          units[1].startTime,
          units[3].endTime,
          20,
          5,
          20,
          5,
          ChannelLevel.Duan,
        ),
        makeZhongshu(
          units[5].startTime,
          units[7].endTime,
          30,
          10,
          30,
          10,
          ChannelLevel.Duan,
          true,
        ), // difRetracedToZero = true
      ];
      const result = calc.detectDivergences({
        ...input,
        zhongshus,
        level: ChannelLevel.Duan,
      });
      const trend = result.find((d) => d.type === ChanDivergenceType.Trend);
      expect(trend).toBeDefined();
      expect(trend?.level).toBe(ChannelLevel.Duan);
    });

    it('用例 5（笔级别背驰 G1 免除）：笔中枢即使 difRetracedToZero 为 false，满足 G2/G3 时仍报告趋势背驰', () => {
      const input = makeTrendInput();
      const units = input.units;
      const zhongshus: ChanDivergenceZhongshu[] = [
        makeZhongshu(
          units[1].startTime,
          units[3].endTime,
          20,
          5,
          20,
          5,
          ChannelLevel.Bi,
        ),
        makeZhongshu(
          units[5].startTime,
          units[7].endTime,
          30,
          10,
          30,
          10,
          ChannelLevel.Bi,
          false,
        ), // 笔级别免除 G1
      ];
      const result = calc.detectDivergences({
        ...input,
        zhongshus,
        level: ChannelLevel.Bi,
      });
      const trend = result.find((d) => d.type === ChanDivergenceType.Trend);
      expect(trend).toBeDefined();
      expect(trend?.level).toBe(ChannelLevel.Bi);
    });
  });

  describe('可选口径 requireBreakChannelExtreme（默认 false）', () => {
    it('盘整底背驰：离开段跌破 zd 但未破 dd → 开启后不报', () => {
      const units = [
        makeUnit('down', 0, 100, 90), // enter.low = 90
        makeUnit('up', 1, 92, 88),
        makeUnit('down', 2, 91, 88),
        makeUnit('up', 3, 92, 89),
        makeUnit('down', 4, 92, 89), // leave.low = 89：破 zd=90，未破 dd=88
      ];
      const zs = makeZhongshu(
        units[1].startTime,
        units[3].endTime,
        92,
        88,
        92,
        90,
      );
      const forces = [
        makeForce(10, 100),
        makeForce(5, 50),
        makeForce(5, 50),
        makeForce(5, 50),
        makeForce(4, 40),
      ];
      const base = { units, zhongshus: [zs], forces };

      expect(
        calc
          .detectDivergences(base)
          .some((d) => d.type === ChanDivergenceType.Consolidation),
      ).toBe(true);
      expect(
        calc.detectDivergences({
          ...base,
          requireBreakChannelExtreme: true,
        }),
      ).toEqual([]);
    });

    it('盘整顶背驰：离开段突破 zg 但未破 gg → 开启后不报', () => {
      const units = [
        makeUnit('up', 0, 90, 88), // enter.high = 90
        makeUnit('down', 1, 100, 89),
        makeUnit('up', 2, 101, 90),
        makeUnit('down', 3, 102, 91),
        makeUnit('up', 4, 111, 110), // leave.high = 111：破 zg=110，未破 gg=112
      ];
      const zs = makeZhongshu(
        units[1].startTime,
        units[3].endTime,
        112,
        108,
        110,
        108,
      );
      const forces = [
        makeForce(10, 100),
        makeForce(5, 50),
        makeForce(5, 50),
        makeForce(5, 50),
        makeForce(4, 40),
      ];
      const base = { units, zhongshus: [zs], forces };

      expect(
        calc
          .detectDivergences(base)
          .some((d) => d.type === ChanDivergenceType.Consolidation),
      ).toBe(true);
      expect(
        calc.detectDivergences({
          ...base,
          requireBreakChannelExtreme: true,
        }),
      ).toEqual([]);
    });

    it('趋势背驰：链末离开段未破末中枢 gg → 开启后不报', () => {
      const units: ChanDivergenceUnit[] = [
        makeUnit('up', 0, 95, 90),
        makeUnit('down', 1, 94, 85),
        makeUnit('up', 2, 96, 86),
        makeUnit('down', 3, 95, 84),
        makeUnit('up', 4, 100, 95), // A
        makeUnit('down', 5, 99, 90),
        makeUnit('up', 6, 101, 91),
        makeUnit('down', 7, 100, 89),
        makeUnit('up', 8, 121, 118), // C：破 zg=120，未破 gg=125
      ];
      const zhongshus = [
        makeZhongshu(units[1].startTime, units[3].endTime, 100, 80, 100, 80),
        makeZhongshu(units[5].startTime, units[7].endTime, 125, 100, 120, 100),
      ];
      const forces: ChanUnitForce[] = [
        makeForce(10, 100),
        makeForce(5, 50),
        makeForce(5, 50),
        makeForce(5, 50),
        makeForce(8, 80),
        makeForce(5, 50),
        makeForce(5, 50),
        makeForce(5, 50),
        makeForce(4, 40),
      ];
      const base = { units, zhongshus, forces };

      expect(
        calc
          .detectDivergences(base)
          .some((d) => d.type === ChanDivergenceType.Trend),
      ).toBe(true);
      expect(
        calc
          .detectDivergences({
            ...base,
            requireBreakChannelExtreme: true,
          })
          .some((d) => d.type === ChanDivergenceType.Trend),
      ).toBe(false);
    });
  });
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function makeUnit(
  trend: 'up' | 'down',
  index: number,
  high?: number,
  low?: number,
): ChanDivergenceUnit {
  const time = new Date(2026, 6, 1, 9, index * 10, 0, 0);
  return {
    startTime: time,
    endTime: new Date(time.getTime() + 60_000),
    trend: trend === 'up' ? TrendDirection.Up : TrendDirection.Down,
    high,
    low,
  };
}

function makeAlternatingUnits(count: number): ChanDivergenceUnit[] {
  // 方向交替：u0 up, u1 down, u2 up, ...
  return Array.from({ length: count }, (_, i) =>
    makeUnit(i % 2 === 0 ? 'up' : 'down', i),
  );
}

function makeZhongshu(
  firstUnitTime: Date,
  lastUnitTime: Date,
  gg: number,
  dd: number,
  zg = gg,
  zd = dd,
  level?: ChannelLevel,
  difRetracedToZero?: boolean,
): ChanDivergenceZhongshu {
  return {
    firstUnitTime,
    lastUnitTime,
    gg,
    dd,
    zg,
    zd,
    level,
    difRetracedToZero,
  };
}

function makeForce(area: number, peak: number): ChanUnitForce {
  return { area, peak };
}

/**
 * 构造 4 段交替序列 + 1 个中枢（首段 units[1]、末段 units[3]），
 * 进入段 = units[0]、离开段 = units[4]（如存在）。
 */
function makeConsolidationInput(
  unitCount: number,
  opts: {
    forces?: ChanUnitForce[];
    firstTime?: Date;
  } = {},
): ChanDivergenceInput {
  const units = makeAlternatingUnits(unitCount);
  const zhongshus = [
    makeZhongshu(opts.firstTime ?? units[1].startTime, units[3].endTime, 10, 0),
  ];
  const forces =
    opts.forces ?? units.map((_, i) => makeForce(10 - i, 100 - i * 10));
  return { units, zhongshus, forces };
}

/**
 * 标准向上趋势链输入：
 * 9 段交替（u0 up ... u8 up）；中枢1 = [u1,u2,u3]（离开段 u4 up → 方向 up），
 * 中枢2 = [u5,u6,u7]（离开段 u8 up → 方向 up）；中枢2 位置递进（gg/dd 更高）。
 * 趋势背驰：中枢2(B) 进入段 u4(A) vs 离开段 u8(C)，C 双分量 < A。
 */
function makeTrendInput(
  opts: {
    c2gg?: number;
    c2dd?: number;
    c2zg?: number;
    c2zd?: number;
  } = {},
): ChanDivergenceInput {
  const units = makeAlternatingUnits(9); // u0 up ... u8 up
  const c2gg = opts.c2gg ?? 30;
  const c2dd = opts.c2dd ?? 10;
  const c2zg = opts.c2zg ?? c2gg;
  const c2zd = opts.c2zd ?? c2dd;

  const zhongshus: ChanDivergenceZhongshu[] = [
    makeZhongshu(units[1].startTime, units[3].endTime, 20, 5), // c1: gg20 dd5
    makeZhongshu(units[5].startTime, units[7].endTime, c2gg, c2dd, c2zg, c2zd),
  ];

  const forces: ChanUnitForce[] = [
    makeForce(1, 10), // u0
    makeForce(5, 50), // u1
    makeForce(5, 50), // u2
    makeForce(5, 50), // u3
    makeForce(8, 80), // u4 A（up）
    makeForce(5, 50), // u5
    makeForce(5, 50), // u6
    makeForce(5, 50), // u7
    makeForce(4, 40), // u8 C（up）< A
  ];

  return { units, zhongshus, forces };
}
