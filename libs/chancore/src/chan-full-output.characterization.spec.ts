import { createHash } from 'node:crypto';
import { BiStatus, BiType, ChanCore } from './index';
import type {
  ChanBi,
  ChanBiChannel,
  ChanDuan,
  ChanDuanChannel,
  ChanFenxing,
  ChanK,
  ChanMergedK,
} from './index';
import {
  ChanCharacterizationK,
  createChanFullOutputFixture,
} from './chan-full-output.characterization.fixture';
import { createChanDuanAnchorFixture } from './chan-duan-anchor.characterization.fixture';
import {
  ChannelLevel,
  DuanStatus,
  DuanType,
  TrendDirection,
} from './contracts';
import type { ChanBiOptions } from './contracts';

const EXPECTED_FULL_OUTPUT_SHA256 =
  '900306a1f49e33ac2741f305df261281212002450430dc7653d926fca6fac372';
const EXPECTED_FILTERED_CONTAINMENT_SHA256 =
  '73ffd59b08954d83919c91d2e87a7995a1917ed5a75b995450935db1dfdffeae';

function toContractK(source: ChanK): ChanCharacterizationK {
  return {
    id: source.id,
    symbol: source.symbol,
    time: new Date(source.time.getTime()),
    open: source.open,
    high: source.high,
    low: source.low,
    close: source.close,
    volume: source.volume,
    amount: source.amount,
  };
}

function toContractFenxing(fenxing: ChanFenxing | null) {
  if (!fenxing) return null;
  return {
    leftIds: [...fenxing.leftIds],
    middleIds: [...fenxing.middleIds],
    rightIds: [...fenxing.rightIds],
    middleIndex: fenxing.middleIndex,
    middleOriginId: fenxing.middleOriginId,
    type: fenxing.type,
    high: fenxing.high,
    low: fenxing.low,
  };
}

function toContractMergedK(mergedK: ChanMergedK) {
  return {
    startTime: new Date(mergedK.startTime.getTime()),
    endTime: new Date(mergedK.endTime.getTime()),
    high: mergedK.high,
    low: mergedK.low,
    trend: mergedK.trend,
    mergedCount: mergedK.mergedCount,
    mergedIds: [...mergedK.mergedIds],
    mergedData: mergedK.mergedData.map(toContractK),
  };
}

function toContractBi(bi: ChanBi) {
  return {
    startTime: new Date(bi.startTime.getTime()),
    endTime: new Date(bi.endTime.getTime()),
    high: bi.high,
    low: bi.low,
    trend: bi.trend,
    type: bi.type,
    status: bi.status,
    independentCount: bi.independentCount,
    originIds: [...bi.originIds],
    originData: bi.originData.map(toContractK),
    startFenxing: toContractFenxing(bi.startFenxing),
    endFenxing: toContractFenxing(bi.endFenxing),
  };
}

function toContractChannel(channel: ChanBiChannel) {
  return {
    bis: channel.bis.map(toContractBi),
    zg: channel.zg,
    zd: channel.zd,
    gg: channel.gg,
    dd: channel.dd,
    level: channel.level,
    type: channel.type,
    status: channel.status,
    trend: channel.trend,
    expanded: channel.expanded,
    startId: channel.startId,
    endId: channel.endId,
  };
}

function runCoreFullPipeline(options?: ChanBiOptions) {
  const input = createChanFullOutputFixture();
  const merged = ChanCore.mergeK(input);
  const fenxings = ChanCore.findFenxings(input);
  const bis = ChanCore.createBi(input, options);
  const channels = ChanCore.createBiChannels(input);

  return {
    input,
    merged,
    fenxings,
    bis,
    channels,
    fingerprintPayload: {
      // 5：add-duan-first-bi-break-rule 起（历次算法版本 bump 同步）；主管道仅锁定
      // mergedK/fenxings/bis/channels，duan 输出由 chan-duan-anchor fingerprint 单独锁定
      algorithmVersion: 6,
      input,
      output: {
        mergedK: merged.map(toContractMergedK),
        fenxings: fenxings.map((fenxing) => toContractFenxing(fenxing)),
        bis: {
          phaseA: bis.phaseA.map(toContractBi),
          phaseB: bis.phaseB.map(toContractBi),
        },
        channels: {
          phaseA: channels.phaseA.map(toContractChannel),
          phaseB: channels.phaseB.map(toContractChannel),
        },
      },
    },
  };
}

describe('ChanCore full-output differential characterization', () => {
  describe('模式一：原典基准模式（默认：关闭分型包含过滤）', () => {
    it('locks one raw K through merged K, Fenxing, Bi and Channel fingerprint', () => {
      const result = runCoreFullPipeline();
      const inputIds = result.input.map((k) => k.id);

      expect(result.input).toHaveLength(45);
      expect(new Set(inputIds).size).toBe(inputIds.length);
      expect(
        inputIds.some((id, index) => index > 0 && id < inputIds[index - 1]),
      ).toBe(true);
      expect(result.merged).toHaveLength(38);
      expect(result.fenxings).toHaveLength(15);
      expect(result.bis.phaseA).toHaveLength(9);
      expect(result.bis.phaseB).toHaveLength(9);

      // 原典规则下，Bi #5 满足 81 课条件为有效笔（3 根有效，5 根无效，1 根末端未完成）
      const validBis = result.bis.phaseB.filter(
        (b) => b.type === BiType.Complete && b.status === BiStatus.Valid,
      );
      const invalidBis = result.bis.phaseB.filter(
        (b) => b.status === BiStatus.Invalid,
      );
      expect(validBis).toHaveLength(3);
      expect(invalidBis).toHaveLength(5);

      // 笔中枢只消费确认且有效笔，有效笔数量不足以构成中枢
      expect(result.channels.phaseA).toHaveLength(0);
      expect(result.channels.phaseB).toHaveLength(0);

      const fingerprint = createHash('sha256')
        .update(JSON.stringify(result.fingerprintPayload))
        .digest('hex');
      expect(fingerprint).toBe(EXPECTED_FULL_OUTPUT_SHA256);
    });

    it('locks unique wide-Bi endpoints and position distance with sparse IDs', () => {
      const { bis } = runCoreFullPipeline();
      const validCompleteBis = bis.phaseB.filter(
        (bi) => bi.type === BiType.Complete && bi.status === BiStatus.Valid,
      );

      expect(validCompleteBis.length).toBeGreaterThan(0);
      for (const bi of validCompleteBis) {
        const ids = bi.originData.map((k) => k.id);
        const startPositions = ids.flatMap((id, index) =>
          id === bi.startFenxing?.middleOriginId ? [index] : [],
        );
        const endPositions = ids.flatMap((id, index) =>
          id === bi.endFenxing?.middleOriginId ? [index] : [],
        );

        expect(startPositions).toHaveLength(1);
        expect(endPositions).toHaveLength(1);
        expect(endPositions[0] - startPositions[0]).toBeGreaterThanOrEqual(4);
        expect(
          Math.abs(
            bi.endFenxing!.middleOriginId - bi.startFenxing!.middleOriginId,
          ),
        ).not.toBe(endPositions[0] - startPositions[0]);
      }
    });
  });

  describe('模式二：工程防噪模式（开启配置：filterFenxingContainment = true）', () => {
    it('locks full pipeline output and legacy SHA256 fingerprint when containment filter is active', () => {
      const result = runCoreFullPipeline({ filterFenxingContainment: true });
      const inputIds = result.input.map((k) => k.id);

      expect(result.input).toHaveLength(45);
      expect(new Set(inputIds).size).toBe(inputIds.length);
      expect(result.merged).toHaveLength(38);
      expect(result.fenxings).toHaveLength(15);
      expect(result.bis.phaseA).toHaveLength(9);
      expect(result.bis.phaseB).toHaveLength(9);

      // 开启分型包含过滤时，Bi #5 被判定为 invalid（2 根有效，6 根无效，1 根末端未完成）
      const validBis = result.bis.phaseB.filter(
        (b) => b.type === BiType.Complete && b.status === BiStatus.Valid,
      );
      const invalidBis = result.bis.phaseB.filter(
        (b) => b.status === BiStatus.Invalid,
      );
      expect(validBis).toHaveLength(2);
      expect(invalidBis).toHaveLength(6);

      expect(result.channels.phaseA).toHaveLength(0);
      expect(result.channels.phaseB).toHaveLength(0);

      const fingerprint = createHash('sha256')
        .update(JSON.stringify(result.fingerprintPayload))
        .digest('hex');
      expect(fingerprint).toBe(EXPECTED_FILTERED_CONTAINMENT_SHA256);
    });
  });

  it('locks Duan-level sequential resolution (adjacent wave overlap retains separate sequential units in phaseB)', () => {
    const duans = createDuanExpansionFixture();
    const { phaseA, phaseB } = ChanCore.createDuanChannels(duans);

    expect(phaseA.length).toBeGreaterThan(0);
    expect(phaseB).toHaveLength(3);
    const nonExpanded = phaseB.filter((c) => !c.expanded);
    expect(nonExpanded).toHaveLength(2);
    expect(nonExpanded[0].zd).toBe(6);
    expect(nonExpanded[0].zg).toBe(8);
    expect(nonExpanded[1].zd).toBe(11);
    expect(nonExpanded[1].zg).toBe(14);
    const expandedBox = phaseB.find((c) => c.expanded);
    expect(expandedBox).toBeDefined();
    expect(expandedBox!.expanded).toBe(true);
    expect(expandedBox!.upgradedLevel).toBe(ChannelLevel.Macro);

    const payload = {
      algorithmVersion: 8,
      duans: duans.map(toContractDuan),
      output: {
        phaseA: phaseA.map(toContractDuanChannel),
        phaseB: phaseB.map(toContractDuanChannel),
      },
    };
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(payload))
      .digest('hex');
    expect(fingerprint).toBe(EXPECTED_DUAN_EXPANSION_SHA256);
  });

  it('locks the lesson-71 first-Bi-break Duan outcomes on the 5m 000001 anchor window', () => {
    // 真实 5m/qmt/000001 窗口（2026-06-17 ~ 2026-06-30 上海）：覆盖锚点 A 全链
    // （06-18 10:05 顶 4117.45 → Dn → 单笔 Up 段至 06-23 10:40 顶 4175.35 → 新 Dn 段）。
    // 锁定的正是 71 课第一笔破坏判据引入后的段输出形态。
    const k = createChanDuanAnchorFixture();
    const { phaseB: bis } = ChanCore.createBi(k);
    const duans = ChanCore.createDuan(bis);

    // 语义断言（防 SHA 失效时无法定位）：
    // 1) 存在单笔 Complete Up 段，其终点 = 2026-06-23 10:40 上海（02:40Z，4175.35 顶）
    expect(duans.length).toBeGreaterThan(0);
    const anchorTime = new Date('2026-06-23T02:40:00.000Z');
    const singleIdx = duans.findIndex(
      (d) =>
        d.type === DuanType.Complete &&
        d.trend === TrendDirection.Up &&
        d.originBis.length === 1 &&
        d.endBi?.endTime.getTime() === anchorTime.getTime() &&
        d.high === 4175.35,
    );
    expect(singleIdx).toBeGreaterThanOrEqual(0);
    // 2) 该单笔段的后一段从同一时刻起（10:40 顶是段边界）
    expect(duans[singleIdx + 1].startBi!.startTime.getTime()).toBe(
      anchorTime.getTime(),
    );
    // 3) 没有任何段跨过 4175.35 极值（该极值只作为段端点出现）
    for (const d of duans) {
      if (d.high !== 4175.35) continue;
      const endAtAnchor = d.endBi?.endTime.getTime() === anchorTime.getTime();
      const startAtAnchor =
        d.startBi!.startTime.getTime() === anchorTime.getTime();
      expect(endAtAnchor || startAtAnchor).toBe(true);
    }

    const payload = {
      algorithmVersion: 8,
      bis: bis.map(toContractBi),
      duans: duans.map(toContractDuan),
    };
    const fingerprint = createHash('sha256')
      .update(JSON.stringify(payload))
      .digest('hex');
    expect(fingerprint).toBe(EXPECTED_DUAN_71_SHA256);
  });
});

/** Duan-level central-extension fingerprint（a+3+b 架构下两相邻扩展段中枢指纹锁定）。 */
const EXPECTED_DUAN_EXPANSION_SHA256 =
  'a44c7cc7ae497931360bcbea9fb07d35dc3d8963681c937da7259759592d004e';

/** Duan lesson-71 first-Bi-break fingerprint（restore-chan-duan-first-bi-break 更新）。 */
// createDuan 统一过滤 BiStatus.Valid 后剔除 Invalid/Unknown 笔，指纹随之更新；单笔转折段断言不变。
const EXPECTED_DUAN_71_SHA256 =
  '67550e047fc52af46086472b3a8f50758e50b19593dd6af4a0e4afd287832092';

function toContractDuan(duan: ChanDuan) {
  return {
    startTime: new Date(duan.startTime.getTime()),
    endTime: new Date(duan.endTime.getTime()),
    high: duan.high,
    low: duan.low,
    trend: duan.trend,
    type: duan.type,
    status: duan.status,
    originIds: [...duan.originIds],
  };
}

function toContractDuanChannel(channel: ChanDuanChannel) {
  return {
    duans: channel.duans.map(toContractDuan),
    zg: channel.zg,
    zd: channel.zd,
    gg: channel.gg,
    dd: channel.dd,
    level: channel.level,
    type: channel.type,
    status: channel.status,
    expanded: channel.expanded,
    startId: channel.startId,
    endId: channel.endId,
  };
}

/** 段级扩张 fixture（与 duan-channel.spec 的 Phase B 扩展样例对齐）。 */
function createDuanExpansionFixture(): ChanDuan[] {
  return [
    makeDuan(0, 'up', 10, 0),
    makeDuan(1, 'down', 10, 2),
    makeDuan(2, 'up', 8, 2),
    makeDuan(3, 'down', 8, 6),
    makeDuan(4, 'up', 14, 6),
    makeDuan(5, 'down', 14, 9),
    makeDuan(6, 'up', 15, 9),
    makeDuan(7, 'down', 15, 11),
  ];
}

function makeDuan(
  id: number,
  trend: 'up' | 'down',
  high: number,
  low: number,
): ChanDuan {
  // Date.UTC 构造 → TZ 无关（CI 以 TZ=UTC 跑 test:ci，避免 SHA 漂移）
  const time = new Date(Date.UTC(2026, 6, 1, 9, id * 10, 0, 0));
  return {
    startTime: time,
    endTime: new Date(time.getTime() + 60_000),
    high,
    low,
    trend: trend === 'up' ? TrendDirection.Up : TrendDirection.Down,
    type: DuanType.Complete,
    status: DuanStatus.Valid,
    independentCount: 1,
    originIds: [id * 100 + 1, id * 100 + 2],
    originBis: [],
    startBi: null,
    endBi: null,
  };
}
