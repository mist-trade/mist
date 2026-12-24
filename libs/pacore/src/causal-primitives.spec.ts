import { PaK } from './contracts';
import { CausalPaEngine } from './causal-engine';
import { PaCore } from './pa-core';
import { yuanToLi } from './internal/money-li';
import { formatShanghaiDate } from './internal/shanghai-time';

/**
 * 构造 Asia/Shanghai 本地时间的 K 线（UTC+8 减去 8h 存入 UTC Date）。
 */
function shBar(
  id: number,
  dateStr: string,
  hhmm: string,
  open: number,
  high: number,
  low: number,
  close: number,
): PaK {
  const [y, m, d] = dateStr.split('-').map(Number);
  const [hh, mm] = hhmm.split(':').map(Number);
  return {
    id,
    time: new Date(Date.UTC(y, m - 1, d, hh - 8, mm, 0)),
    open,
    high,
    low,
    close,
  };
}

function assertNoForbiddenObjects(value: unknown, path = 'root'): void {
  if (value === null || value === undefined) return;
  if (value instanceof Date) {
    throw new Error(`Forbidden Date instance at ${path}`);
  }
  if (value instanceof Map) {
    throw new Error(`Forbidden Map instance at ${path}`);
  }
  if (value instanceof Set) {
    throw new Error(`Forbidden Set instance at ${path}`);
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) =>
      assertNoForbiddenObjects(item, `${path}[${idx}]`),
    );
    return;
  }
  if (typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      assertNoForbiddenObjects(v, `${path}.${k}`);
    }
  }
}

describe('PaCore v2 causal primitives', () => {
  describe('formatShanghaiDate', () => {
    it('correctly switches trading day at Asia/Shanghai midnight (UTC 16:00)', () => {
      const beforeMidnight = new Date(Date.UTC(2023, 4, 10, 15, 59, 0)); // 2023-05-10 23:59 CST
      const afterMidnight = new Date(Date.UTC(2023, 4, 10, 16, 0, 0)); // 2023-05-11 00:00 CST
      expect(formatShanghaiDate(beforeMidnight)).toBe('2023-05-10');
      expect(formatShanghaiDate(afterMidnight)).toBe('2023-05-11');
    });
  });

  describe('CausalLiquidityPool', () => {
    it('enforces hard causal confirmation gate confirmedAtIndex = pivotIndex + rightBars', () => {
      const klines: PaK[] = [
        shBar(0, '2023-01-03', '10:30', 4.0, 4.02, 3.98, 4.01),
        shBar(1, '2023-01-03', '11:30', 4.01, 4.05, 4.0, 4.04),
        shBar(2, '2023-01-03', '14:00', 4.04, 4.15, 4.02, 4.1), // swing high pivot=2
        shBar(3, '2023-01-03', '15:00', 4.1, 4.11, 4.03, 4.05),
        shBar(4, '2023-01-04', '10:30', 4.05, 4.08, 4.01, 4.03), // confirmedAtIndex = 2 + 2 = 4
      ];

      // At index 3, pivot 2 MUST NOT be visible yet
      const poolsAt3 = PaCore.findCausalLiquidityPools(
        klines,
        { leftBars: 2, rightBars: 2 },
        3,
      );
      expect(poolsAt3.some((p) => p.pivotIndex === 2)).toBe(false);

      // At index 4, pivot 2 becomes confirmed
      const poolsAt4 = PaCore.findCausalLiquidityPools(
        klines,
        { leftBars: 2, rightBars: 2 },
        4,
      );
      const bsl = poolsAt4.find((p) => p.side === 'BSL' && p.pivotIndex === 2);
      expect(bsl).toBeDefined();
      expect(bsl?.confirmedAtIndex).toBe(4);
      expect(bsl?.levelPriceLi).toBe(yuanToLi(4.15));
      expect(bsl?.zoneLowLi).toBe(yuanToLi(4.15));
      expect(bsl?.zoneHighLi).toBe(yuanToLi(4.15));
      expect(bsl?.touchCount).toBe(1);
      expect(bsl?.status).toBe('ACTIVE');
      expect(typeof bsl?.confirmedAtTime).toBe('string');
      assertNoForbiddenObjects(poolsAt4);
    });

    it('clusters EQH/EQL swings into a single pool with touchCount >= 2', () => {
      const klines: PaK[] = [
        shBar(0, '2023-01-03', '10:30', 4.0, 4.02, 3.98, 4.01),
        shBar(1, '2023-01-03', '11:30', 4.01, 4.03, 3.99, 4.02),
        shBar(2, '2023-01-03', '14:00', 4.02, 4.1, 4.0, 4.03), // BSL pivot 1 at 4.100
        shBar(3, '2023-01-03', '15:00', 4.03, 4.05, 3.98, 4.0),
        shBar(4, '2023-01-04', '10:30', 4.0, 4.03, 3.97, 3.99), // pivot 2 confirmed
        shBar(5, '2023-01-04', '11:30', 3.99, 4.098, 3.98, 4.02), // EQH pivot 2 at 4.098
        shBar(6, '2023-01-04', '14:00', 4.02, 4.04, 3.99, 4.01),
        shBar(7, '2023-01-04', '15:00', 4.01, 4.03, 3.98, 3.99), // pivot 5 confirmed -> clusters!
      ];

      const pools = PaCore.findCausalLiquidityPools(klines, {
        leftBars: 2,
        rightBars: 2,
        clusterToleranceBps: 0.002,
      });
      const bslPools = pools.filter((p) => p.side === 'BSL');
      expect(bslPools).toHaveLength(1);
      expect(bslPools[0].touchCount).toBe(2);
      expect(bslPools[0].zoneLowLi).toBe(yuanToLi(4.098));
      expect(bslPools[0].zoneHighLi).toBe(yuanToLi(4.1));
      expect(bslPools[0].levelPriceLi).toBe(yuanToLi(4.1));
    });

    it('transitions pool status monotonically: ACTIVE -> SWEPT -> BROKEN', () => {
      const klines: PaK[] = [
        shBar(0, '2023-01-03', '10:30', 4.1, 4.12, 4.08, 4.09),
        shBar(1, '2023-01-03', '11:30', 4.09, 4.1, 4.05, 4.06),
        shBar(2, '2023-01-03', '14:00', 4.06, 4.07, 4.0, 4.05), // SSL pivot 2 at 4.000
        shBar(3, '2023-01-03', '15:00', 4.05, 4.08, 4.03, 4.06),
        shBar(4, '2023-01-04', '10:30', 4.06, 4.09, 4.04, 4.07), // confirmed at 4 (ACTIVE)
        shBar(5, '2023-01-04', '11:30', 4.07, 4.08, 3.98, 4.04), // sweeps below 4.000, closes above -> SWEPT
        shBar(6, '2023-01-04', '14:00', 4.04, 4.05, 3.95, 3.96), // closes below 4.000 -> BROKEN
      ];

      const timeline = CausalPaEngine.buildSnapshotTimeline(klines, {
        poolOptions: { leftBars: 2, rightBars: 2 },
      });

      const at4 = timeline[4].pools.find((p) => p.side === 'SSL');
      const at5 = timeline[5].pools.find((p) => p.side === 'SSL');
      const at6 = timeline[6].pools.find((p) => p.side === 'SSL');
      expect(at4?.status).toBe('ACTIVE');
      expect(at5?.status).toBe('SWEPT');
      expect(at6?.status).toBe('BROKEN');

      // Sweep event emitted at bar 5
      expect(timeline[5].sweeps).toHaveLength(1);
      const sw = timeline[5].sweeps[0];
      expect(sw.poolId).toBe(at4?.id);
      expect(sw.side).toBe('BULLISH_SWEEP');
      expect(sw.levelPriceLi).toBe(yuanToLi(4.0));
      expect(sw.extremePriceLi).toBe(yuanToLi(3.98));
      expect(sw.reclaimBodyRatio).toBeCloseTo((4.04 - 3.98) / (4.08 - 3.98), 6);
      expect(sw.isOvernightGapInvolved).toBe(false);
    });
  });

  describe('NormalizedGapZone explicit bucketing (G0/G1/G2/G3) & fillRatio', () => {
    const klinesWithOvernightAndIntraday: PaK[] = [
      // Day 1: 3-bar bullish intraday FVG (k0.high=4.02 < k2.low=4.05)
      shBar(0, '2023-01-03', '10:30', 4.0, 4.02, 3.99, 4.01),
      shBar(1, '2023-01-03', '11:30', 4.01, 4.07, 4.01, 4.06),
      shBar(2, '2023-01-03', '14:00', 4.06, 4.09, 4.05, 4.08),
      shBar(3, '2023-01-03', '15:00', 4.08, 4.09, 4.06, 4.07),
      // Day 2: overnight bullish gap (prev.high=4.09 < cur.low=4.15)
      shBar(4, '2023-01-04', '10:30', 4.16, 4.19, 4.15, 4.18),
      // Day 2: partial fill of overnight gap (cur.low=4.12 -> penetration 0.03 / 0.06 = 0.5)
      shBar(5, '2023-01-04', '11:30', 4.18, 4.18, 4.12, 4.17),
      // Day 2: bounce away (fillRatio must stay >= 0.5 monotonically)
      shBar(6, '2023-01-04', '14:00', 4.17, 4.22, 4.16, 4.21),
    ];

    it('separates INTRADAY_FVG and OVERNIGHT_GAP under G2 mode and updates fillRatio monotonically', () => {
      const gapsG2 = PaCore.findNormalizedGapZones(
        klinesWithOvernightAndIntraday,
        {
          bucketMode: 'G2',
          atrPeriod: 2,
        },
      );
      const intraday = gapsG2.filter((g) => g.kind === 'INTRADAY_FVG');
      const overnight = gapsG2.filter((g) => g.kind === 'OVERNIGHT_GAP');

      expect(intraday).toHaveLength(1);
      expect(intraday[0].lowLi).toBe(yuanToLi(4.02));
      expect(intraday[0].highLi).toBe(yuanToLi(4.05));
      expect(intraday[0].midpointLi).toBe(yuanToLi(4.035));
      expect(intraday[0].formedDate).toBe('2023-01-03');
      expect(intraday[0].widthAtrMultiple).toBeGreaterThan(0);

      expect(overnight).toHaveLength(1);
      expect(overnight[0].lowLi).toBe(yuanToLi(4.09));
      expect(overnight[0].highLi).toBe(yuanToLi(4.15));
      expect(overnight[0].midpointLi).toBe(yuanToLi(4.12));
      expect(overnight[0].formedDate).toBe('2023-01-04');
      expect(overnight[0].fillRatio).toBeCloseTo(0.5, 6);

      assertNoForbiddenObjects(gapsG2);
    });

    it('supports G0 (mixed), G1 (intraday only), and G3 (overnight only) ablation modes', () => {
      const g0 = PaCore.findNormalizedGapZones(klinesWithOvernightAndIntraday, {
        bucketMode: 'G0',
        atrPeriod: 2,
      });
      const g1 = PaCore.findNormalizedGapZones(klinesWithOvernightAndIntraday, {
        bucketMode: 'G1',
        atrPeriod: 2,
      });
      const g3 = PaCore.findNormalizedGapZones(klinesWithOvernightAndIntraday, {
        bucketMode: 'G3',
        atrPeriod: 2,
      });

      // G0 mixes cross-day 3-bar gaps as INTRADAY_FVG with zero OVERNIGHT_GAP bucket
      expect(g0.every((g) => g.kind === 'INTRADAY_FVG')).toBe(true);
      expect(g0.length).toBeGreaterThan(g1.length);

      // G1 keeps only same-day INTRADAY_FVG
      expect(g1.every((g) => g.kind === 'INTRADAY_FVG')).toBe(true);
      expect(g1).toHaveLength(1);

      // G3 keeps only OVERNIGHT_GAP
      expect(g3.every((g) => g.kind === 'OVERNIGHT_GAP')).toBe(true);
      expect(g3).toHaveLength(1);
    });
  });

  describe('Future Perturbation Test (FPT) gate', () => {
    function buildBaseSeries(): PaK[] {
      const bars: PaK[] = [];
      let price = 4.0;
      const times = ['10:30', '11:30', '14:00', '15:00'];
      for (let i = 0; i < 40; i++) {
        const day = 2 + Math.floor(i / 4);
        const dateStr = `2023-01-${String(day).padStart(2, '0')}`;
        const hhmm = times[i % 4];
        // Deterministic wave with occasional jumps
        const delta = Math.sin(i * 0.7) * 0.04 + (i === 16 ? 0.08 : 0);
        const open = Number(price.toFixed(3));
        const close = Number((price + delta).toFixed(3));
        const high = Number((Math.max(open, close) + 0.025).toFixed(3));
        const low = Number((Math.min(open, close) - 0.025).toFixed(3));
        bars.push(shBar(i, dateStr, hhmm, open, high, low, close));
        price = close;
      }
      return bars;
    }

    it('guarantees zero lookahead: appending or tampering future bars after t leaves all outputs <= t identical', () => {
      const base = buildBaseSeries();
      const cutoff = 25;
      const opts = {
        atrPeriod: 5,
        poolOptions: { leftBars: 2, rightBars: 2, clusterAtrMultiple: 0.25 },
        gapOptions: { bucketMode: 'G2' as const, minWidthAtrMultiple: 0 },
        sweepOptions: { minPierceAtrMultiple: 0, minReclaimBodyRatio: 0 },
      };

      const truncated = base.slice(0, cutoff + 1);
      const tampered = base.map((b, idx) => {
        if (idx <= cutoff) return b;
        // Violently mutate future bars (crash + spike)
        return {
          ...b,
          open: idx % 2 === 0 ? 1.0 : 9.5,
          high: idx % 2 === 0 ? 1.2 : 9.9,
          low: idx % 2 === 0 ? 0.8 : 9.1,
          close: idx % 2 === 0 ? 0.9 : 9.8,
        };
      });

      // Extra appended future bars
      const extraTimes = ['10:30', '11:30', '14:00', '15:00'];
      for (let extra = 0; extra < 12; extra++) {
        const idx = base.length + extra;
        const day = 2 + Math.floor(idx / 4);
        tampered.push(
          shBar(
            idx,
            `2023-01-${String(day).padStart(2, '0')}`,
            extraTimes[idx % 4],
            12.0,
            12.5,
            11.5,
            12.2,
          ),
        );
      }

      const tlTruncated = PaCore.buildCausalSnapshotTimeline(truncated, opts);
      const tlTampered = PaCore.buildCausalSnapshotTimeline(tampered, opts);

      for (let t = 0; t <= cutoff; t++) {
        expect(tlTampered[t]).toEqual(tlTruncated[t]);
        assertNoForbiddenObjects(tlTampered[t]);
      }
    });
  });

  describe('overnight sweep flag', () => {
    it('sets isOvernightGapInvolved=true when a day-switch bar opens through/gaps a pool and reclaims', () => {
      const klines: PaK[] = [
        shBar(0, '2023-01-03', '10:30', 4.1, 4.12, 4.08, 4.09),
        shBar(1, '2023-01-03', '11:30', 4.09, 4.1, 4.05, 4.06),
        shBar(2, '2023-01-03', '14:00', 4.06, 4.07, 4.0, 4.05), // SSL pivot 2 at 4.000
        shBar(3, '2023-01-03', '15:00', 4.05, 4.08, 4.03, 4.06),
        shBar(4, '2023-01-04', '10:30', 4.06, 4.09, 4.04, 4.07), // confirmed at 4
        // Day 3 opens below 4.000 (gap down open) and reclaims above 4.000
        shBar(5, '2023-01-05', '10:30', 3.98, 4.05, 3.97, 4.02),
      ];

      const timeline = CausalPaEngine.buildSnapshotTimeline(klines, {
        atrPeriod: 3,
        poolOptions: { leftBars: 2, rightBars: 2 },
      });

      expect(timeline[5].sweeps).toHaveLength(1);
      expect(timeline[5].sweeps[0].isOvernightGapInvolved).toBe(true);
      expect(timeline[5].sweeps[0].pierceAtrMultiple).toBeGreaterThan(0);
    });
  });
});
