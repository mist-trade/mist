import type { StrategyBar } from '@app/market-data';
import {
  encodeStrategySecurityKey,
  SHARED_CASH_POOL_KEY,
  TargetWeightDiffRebalancer,
  type PendingNextBarBatchSnapshot,
  type PortfolioLedgerSnapshot,
  type TargetIntent,
} from '@app/portfolio-engine';
import { yuanToLi } from '@app/strategy';
import { buildPendingBatchDiagnostic } from './portfolio-order-preview';

function makeBar(code: string, close: number): StrategyBar {
  return {
    securityCode: code,
    source: 'qmt',
    period: 1440,
    timestamp: new Date('2026-12-15T00:00:00.000+08:00'),
    open: close,
    high: close,
    low: close,
    close,
    volume: '1000',
    amount: String(Math.round(close * 1000)),
    type: 'complete',
  };
}

describe('portfolio-order-preview (G-05 pendingNextBarBatch diagnostic)', () => {
  it('previews BUY/SELL directions and SKIP reasons through real TargetWeightDiffRebalancer tolerance band without mutating ledger', () => {
    const t0 = new Date('2026-12-15T15:01:00.000+08:00');
    const codeSell = '518880.SH';
    const codeHoldSkip = '510300.SH';
    const codeBuy = '000001.SH';
    const rebalancer = new TargetWeightDiffRebalancer({
      lotSize: 100,
      lotSizeBySecurity: { [codeBuy]: 1 },
      rebalanceToleranceWeight: 0.05,
      feeEnabled: false,
      slippageRatio: 0,
    });

    const ledger: PortfolioLedgerSnapshot = {
      effectiveTime: t0,
      totalPhysicalCashLi: yuanToLi(200_000),
      availableCashByStrategyLi: new Map([
        [SHARED_CASH_POOL_KEY, yuanToLi(200_000)],
      ]),
      logicalPositions: new Map([
        [
          encodeStrategySecurityKey({
            strategyId: 'def-hold',
            securityCode: codeHoldSkip,
          }),
          {
            strategyId: 'def-hold',
            securityCode: codeHoldSkip,
            shares: 10_000,
            avgCostLi: yuanToLi(4),
            totalCostBasisLi: yuanToLi(40_000),
            realizedPnlLi: 0n,
            virtualT1FrozenShares: 0,
            lifecycleState: 'OPENED',
            entryTime: new Date('2026-12-10T09:35:00.000+08:00'),
            peakMarkPriceLi: yuanToLi(4),
          },
        ],
        [
          encodeStrategySecurityKey({
            strategyId: 'def-sell',
            securityCode: codeSell,
          }),
          {
            strategyId: 'def-sell',
            securityCode: codeSell,
            shares: 5_000,
            avgCostLi: yuanToLi(6),
            totalCostBasisLi: yuanToLi(30_000),
            realizedPnlLi: 0n,
            virtualT1FrozenShares: 0,
            lifecycleState: 'OPENED',
            entryTime: new Date('2026-12-10T09:35:00.000+08:00'),
            peakMarkPriceLi: yuanToLi(6),
          },
        ],
      ]),
      physicalPositions: new Map([
        [
          codeHoldSkip,
          {
            securityCode: codeHoldSkip,
            totalShares: 10_000,
            sellableShares: 10_000,
            frozenT1Shares: 0,
            avgCostLi: yuanToLi(4),
            actualAvgCostLi: yuanToLi(4),
            accumulatedBuyFeesLi: 0n,
            realizedPnlLi: 0n,
            lastPriceLi: yuanToLi(4),
          },
        ],
        [
          codeSell,
          {
            securityCode: codeSell,
            totalShares: 5_000,
            sellableShares: 5_000,
            frozenT1Shares: 0,
            avgCostLi: yuanToLi(6),
            actualAvgCostLi: yuanToLi(6),
            accumulatedBuyFeesLi: 0n,
            realizedPnlLi: 0n,
            lastPriceLi: yuanToLi(6),
          },
        ],
      ]),
    };

    // Total equity = 200,000 + 40,000 + 30,000 = 270,000
    // codeHoldSkip current weight = 40,000 / 270,000 = 14.81%; targetWeight=0.16 (diff 1.19% <= 5% tolerance) -> SKIP!
    // codeSell targetWeight=0 -> SELL 5,000 shares (proceeds 30,000)
    // codeBuy targetWeight=0.80 -> BUY floor((270,000 * 0.80) / 3600) = 60 units (lotSize=1)
    const finalIntents: readonly TargetIntent[] = [
      {
        strategyId: 'def-sell',
        securityCode: codeSell,
        effectiveTime: t0,
        source: 'ALPHA',
        mode: 'WEIGHT',
        targetWeight: 0,
        priorityScore: 90,
        reason: 'exit_defense',
      },
      {
        strategyId: 'def-hold',
        securityCode: codeHoldSkip,
        effectiveTime: t0,
        source: 'ALPHA',
        mode: 'WEIGHT',
        targetWeight: 0.16,
        priorityScore: 60,
        reason: 'minor_drift',
      },
      {
        strategyId: 'def-buy',
        securityCode: codeBuy,
        effectiveTime: t0,
        source: 'ALPHA',
        mode: 'WEIGHT',
        targetWeight: 0.8,
        priorityScore: 100,
        reason: 'enter_offense',
      },
    ];

    const batch: PendingNextBarBatchSnapshot = {
      signalTime: t0,
      finalIntents,
      sellOrders: [
        {
          strategyId: 'def-sell',
          securityCode: codeSell,
          side: 'SELL',
          sizing: { kind: 'EXACT_SHARES', shares: 5_000 },
          priorityScore: 90,
          intentSource: 'ALPHA',
          reason: 'exit_defense',
        },
      ],
      presizedCashBufferBuys: [],
    };

    const diag = buildPendingBatchDiagnostic({
      batch,
      ledger,
      latestBars: new Map([
        [codeSell, makeBar(codeSell, 6)],
        [codeHoldSkip, makeBar(codeHoldSkip, 4)],
        [codeBuy, makeBar(codeBuy, 3600)],
      ]),
      lotSizeBySecurity: new Map([[codeBuy, 1]]),
      getRebalancer: () => rebalancer,
    });

    expect(diag.signalTime).toBe(t0.toISOString());
    expect(diag.sellOrders).toHaveLength(1);
    expect(diag.finalIntents).toHaveLength(3);
    expect(diag.intentPreviews).toEqual([
      {
        strategyId: 'def-sell',
        securityCode: codeSell,
        previewDirection: 'SELL',
        estimatedShares: 5_000,
        estimatedAmountLi: yuanToLi(30_000).toString(),
        estimatedAmountYuan: 30_000,
        referencePriceYuan: 6,
        skipReason: null,
      },
      {
        strategyId: 'def-hold',
        securityCode: codeHoldSkip,
        previewDirection: 'SKIP',
        estimatedShares: 0,
        estimatedAmountLi: '0',
        estimatedAmountYuan: 0,
        referencePriceYuan: 4,
        skipReason: 'within_rebalance_tolerance_or_below_lot',
      },
      {
        strategyId: 'def-buy',
        securityCode: codeBuy,
        previewDirection: 'BUY',
        estimatedShares: 60,
        estimatedAmountLi: yuanToLi(216_000).toString(),
        estimatedAmountYuan: 216_000,
        referencePriceYuan: 3600,
        skipReason: null,
      },
    ]);
    // Read-only invariant: base ledger snapshot untouched
    expect(ledger.totalPhysicalCashLi).toBe(yuanToLi(200_000));
  });

  it('decrements previewLedger available cash sequentially across distinct rebalancers sharing cash pool and keeps buildPendingBatchDiagnostic pure read-only with override gap prices', () => {
    const t0 = new Date('2026-12-15T15:01:00.000+08:00');
    const codeA = '510300.SH';
    const codeB = '518880.SH';
    const seenCashByRebalancer: bigint[] = [];

    const makeSpyRebalancer = (label: string) =>
      new (class {
        readonly id = label;
        planSellOrders() {
          return [];
        }
        planBuyOrders(input: {
          readonly slice: {
            readonly barsBySecurity: ReadonlyMap<string, StrategyBar>;
          };
          readonly finalIntents: readonly TargetIntent[];
          readonly ledgerAfterSells: PortfolioLedgerSnapshot;
        }) {
          seenCashByRebalancer.push(input.ledgerAfterSells.totalPhysicalCashLi);
          const intent = input.finalIntents[0];
          const bar = input.slice.barsBySecurity.get(intent.securityCode);
          const fallbackLastPriceLi =
            input.ledgerAfterSells.physicalPositions.get(
              intent.securityCode,
            )?.lastPriceLi;
          const priceYuan =
            bar?.close ??
            (fallbackLastPriceLi ? Number(fallbackLastPriceLi) / 1000 : 10);
          const availYuan =
            Number(input.ledgerAfterSells.totalPhysicalCashLi) / 1000;
          const shares =
            Math.floor(Math.min(availYuan, 60_000) / priceYuan / 100) * 100;
          if (shares <= 0) return [];
          return [
            {
              strategyId: intent.strategyId,
              securityCode: intent.securityCode,
              side: 'BUY' as const,
              orderType: 'MARKET' as const,
              sizing: { kind: 'EXACT_SHARES' as const, shares },
            },
          ];
        }
      })();

    const rebA = makeSpyRebalancer('reb-a');
    const rebB = makeSpyRebalancer('reb-b');

    const ledger: PortfolioLedgerSnapshot = {
      effectiveTime: t0,
      totalPhysicalCashLi: yuanToLi(100_000),
      availableCashByStrategyLi: new Map([
        [SHARED_CASH_POOL_KEY, yuanToLi(100_000)],
      ]),
      logicalPositions: new Map(),
      physicalPositions: new Map([
        [
          codeB,
          {
            securityCode: codeB,
            totalShares: 0,
            sellableShares: 0,
            frozenT1Shares: 0,
            avgCostLi: yuanToLi(5),
            actualAvgCostLi: yuanToLi(5),
            accumulatedBuyFeesLi: 0n,
            realizedPnlLi: 0n,
            lastPriceLi: yuanToLi(5),
          },
        ],
      ]),
    };

    const batch: PendingNextBarBatchSnapshot = {
      signalTime: t0,
      sellOrders: [],
      presizedCashBufferBuys: [],
      finalIntents: [
        {
          strategyId: 'strat-a',
          securityCode: codeA,
          effectiveTime: t0,
          source: 'ALPHA',
          mode: 'WEIGHT',
          targetWeight: 0.6,
        },
        {
          strategyId: 'strat-b',
          securityCode: codeB,
          effectiveTime: t0,
          source: 'ALPHA',
          mode: 'WEIGHT',
          targetWeight: 0.6,
        },
      ],
    };

    // codeA uses simulated 09:22 gap override price (4.0), codeB omitted -> falls back to ledger.physicalPositions lastPriceLi (5.0)
    const diag = buildPendingBatchDiagnostic({
      batch,
      ledger,
      latestBars: new Map([[codeA, makeBar(codeA, 4)]]),
      lotSizeBySecurity: new Map(),
      getRebalancer: (strategyId) =>
        (strategyId === 'strat-a' ? rebA : rebB) as never,
    });

    expect(seenCashByRebalancer).toEqual([yuanToLi(100_000), yuanToLi(40_000)]);
    expect(diag.intentPreviews[0].estimatedShares).toBe(15_000);
    expect(diag.intentPreviews[0].estimatedAmountYuan).toBe(60_000);
    expect(diag.intentPreviews[1].referencePriceYuan).toBe(5);
    expect(diag.intentPreviews[1].estimatedShares).toBe(8_000);
    expect(diag.intentPreviews[1].estimatedAmountYuan).toBe(40_000);
    // Pure read-only: ledger cash untouched
    expect(ledger.totalPhysicalCashLi).toBe(yuanToLi(100_000));
  });
});
