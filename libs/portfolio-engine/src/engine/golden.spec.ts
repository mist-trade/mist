/**
 * PortfolioEngine 9 组黄金场景 0 厘回归门禁（REQ-ISO-04 / Batch S2-F）。
 *
 * 每个场景 fixture = 场景输入 + 期望决策日志（原封不动自历史黄金基线迁入）。
 * 回放完全由 `PortfolioEngine`（`PassThroughEventOptimizer` + `AllInSingleAssetSizer` +
 * `MultiAssetBroker` + 整数厘 `PortfolioLedger`）驱动，断言：
 * 1. 决策日志与原黄金基线逐字段 100% 一致；
 * 2. `PortfolioEngine` 逐笔真实成交的方向、时间、股数、成交价（厘）、手续费（厘）、
 *    拒单原因及最终持仓/现金与原 fixture 差值恒为 0 厘。
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import {
  calculateExecutionFeesLi,
  yuanToLi,
  type OrderSide,
} from '@app/strategy';
import {
  runGoldenScenarioDetailed,
  type GoldenScenario,
  type SerializedLogEntry,
} from './golden';

interface LegacyFixturePosition {
  readonly securityId: number;
  readonly holdingQuantity: number;
  readonly costPriceLi: string;
  readonly currentPriceLi: string;
  readonly realizedPnlLi: string;
  readonly entryTime: string | null;
}

interface LegacyFixtureAccount {
  readonly cashLi: string;
  readonly tradingDay: string;
  readonly positions: readonly LegacyFixturePosition[];
}

interface LegacyFixtureLogEntry {
  readonly event: string;
  readonly instructions: SerializedLogEntry['instructions'];
  readonly rejections: SerializedLogEntry['rejections'];
  readonly accountAfter?: LegacyFixtureAccount;
}

interface LegacyGoldenFixture {
  readonly name: string;
  readonly scenario: GoldenScenario & { readonly securityId: number };
  readonly expected: readonly LegacyFixtureLogEntry[];
}

const EXPECTED_FIXTURE_FILES = [
  'consolidate-multi-entry.json',
  'consolidate-multi-exit-then-entry.json',
  'consolidate-rejected-group.json',
  'regime-gates.json',
  'rejections.json',
  'round-trip.json',
  'sell-first-buy-same-group.json',
  'surveillance.json',
  't1-frozen.json',
] as const;

const fixtureDir = path.join(__dirname, '__fixtures__');

function projectLogToFixtureSchema(
  log: readonly SerializedLogEntry[],
  securityId: number,
): readonly LegacyFixtureLogEntry[] {
  return log.map((entry) => ({
    event: entry.event,
    instructions: entry.instructions,
    rejections: entry.rejections,
    ...(entry.accountAfter !== undefined
      ? {
          accountAfter: {
            cashLi: entry.accountAfter.cashLi,
            tradingDay: entry.accountAfter.tradingDay,
            positions: entry.accountAfter.positions.map((pos) => ({
              securityId,
              holdingQuantity: pos.holdingQuantity,
              costPriceLi: pos.costPriceLi,
              currentPriceLi: pos.currentPriceLi,
              realizedPnlLi: pos.realizedPnlLi,
              entryTime: pos.entryTime,
            })),
          },
        }
      : {}),
  }));
}

describe('PortfolioEngine 9 组黄金场景 0 厘回归 (REQ-ISO-04)', () => {
  const files = fs
    .readdirSync(fixtureDir)
    .filter((f) => f.endsWith('.json'))
    .sort();

  it('完整包含全部 9 组黄金场景基线 fixture', () => {
    expect(files).toEqual([...EXPECTED_FIXTURE_FILES]);
  });

  describe.each(files)('%s', (file) => {
    const fixturePath = path.join(fixtureDir, file);
    const fixture = JSON.parse(
      fs.readFileSync(fixturePath, 'utf8'),
    ) as LegacyGoldenFixture;

    it('PortfolioEngine 决策日志、逐笔成交（到厘）、规费（到厘）、拒单原因与最终账本 100% 0 厘对齐', async () => {
      const detailed = await runGoldenScenarioDetailed(fixture.scenario);
      const projectedLog = projectLogToFixtureSchema(
        detailed.log,
        fixture.scenario.securityId,
      );

      // 1. 决策日志（指令 / 拒绝 / 每步 accountAfter）与原始黄金基线逐字段一致
      expect(projectedLog).toEqual(fixture.expected);

      // 2. 逐笔校验 PortfolioEngine 真实 BrokerFillRecord（方向、时间、股数、成交价厘、成交额厘、规费厘、现金净变化厘）
      const expectedGroupFills: {
        readonly effectiveTimeMs: number;
        readonly action: OrderSide;
        readonly quantity: number;
        readonly priceLi: bigint;
        readonly turnoverLi: bigint;
        readonly expectedFeesLi: bigint;
      }[] = [];

      let prevCashLi = BigInt(fixture.scenario.seedCapitalLi);
      for (const expectedEntry of fixture.expected) {
        if (!expectedEntry.event.startsWith('group@')) {
          continue;
        }
        const effectiveTimeMs = Date.parse(
          expectedEntry.event.slice('group@'.length),
        );
        let groupNetCashDeltaLi = 0n;
        for (const instr of expectedEntry.instructions) {
          const action = instr.action as OrderSide;
          const priceLi = yuanToLi(instr.referencePrice);
          const turnoverLi = BigInt(instr.estimatedValueLi);
          const fees = calculateExecutionFeesLi(
            action,
            priceLi,
            instr.quantity,
            fixture.scenario.securityCode,
          );
          expectedGroupFills.push({
            effectiveTimeMs,
            action,
            quantity: instr.quantity,
            priceLi,
            turnoverLi,
            expectedFeesLi: fees.totalFeesLi,
          });
          groupNetCashDeltaLi +=
            action === 'BUY'
              ? -(turnoverLi + fees.totalFeesLi)
              : turnoverLi - fees.totalFeesLi;
        }
        if (expectedEntry.accountAfter !== undefined) {
          // 校验组前后现金差额与规费厘严格守恒（0 厘误差）
          expect(prevCashLi + groupNetCashDeltaLi).toBe(
            BigInt(expectedEntry.accountAfter.cashLi),
          );
          prevCashLi = BigInt(expectedEntry.accountAfter.cashLi);
        }
      }

      expect(detailed.fills).toHaveLength(expectedGroupFills.length);
      for (let i = 0; i < expectedGroupFills.length; i += 1) {
        const actual = detailed.fills[i];
        const expected = expectedGroupFills[i];
        expect(actual.side).toBe(expected.action);
        expect(actual.effectiveTime.getTime()).toBe(expected.effectiveTimeMs);
        expect(actual.shares).toBe(expected.quantity);
        expect(actual.priceLi).toBe(expected.priceLi);
        expect(actual.turnoverLi).toBe(expected.turnoverLi);
        expect(actual.fees.totalFeesLi).toBe(expected.expectedFeesLi);
        expect(actual.netCashDeltaLi).toBe(
          expected.action === 'BUY'
            ? -(expected.turnoverLi + expected.expectedFeesLi)
            : expected.turnoverLi - expected.expectedFeesLi,
        );
      }

      // 3. 校验最终整数厘 PortfolioLedgerSnapshot 与原 fixture 末态 0 厘一致
      const lastAccountEntry = [...fixture.expected]
        .reverse()
        .find((entry) => entry.accountAfter !== undefined);
      expect(lastAccountEntry?.accountAfter).toBeDefined();
      const expectedFinal = lastAccountEntry!.accountAfter!;

      expect(detailed.finalLedgerSnapshot.totalPhysicalCashLi).toBe(
        BigInt(expectedFinal.cashLi),
      );

      const finalPhysical = detailed.finalLedgerSnapshot.physicalPositions.get(
        fixture.scenario.securityCode,
      );
      if (expectedFinal.positions.length === 0) {
        expect(finalPhysical).toBeUndefined();
      } else {
        expect(expectedFinal.positions).toHaveLength(1);
        const expectedPos = expectedFinal.positions[0];
        expect(finalPhysical).toBeDefined();
        expect(finalPhysical!.totalShares).toBe(expectedPos.holdingQuantity);
        expect(finalPhysical!.actualAvgCostLi).toBe(
          BigInt(expectedPos.costPriceLi),
        );
        expect(finalPhysical!.lastPriceLi).toBe(
          BigInt(expectedPos.currentPriceLi),
        );
        expect(finalPhysical!.realizedPnlLi).toBe(
          BigInt(expectedPos.realizedPnlLi),
        );
      }
    });
  });
});
