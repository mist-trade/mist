import { calculatePriceLimits, type StrategyBar } from '@app/market-data';
import {
  ORDER_SIDES,
  applySlippageLi,
  calculateExecutionFeesLi,
  recomputeNextBarOpenBuyQuantity,
  yuanToLi,
} from '@app/strategy';
import {
  InvalidBrokerOrderError,
  MultiAssetBroker,
  PortfolioLedger,
  TickBlackboard,
  compareOrderRequestsDeterministic,
  createEntryAnchorEnvelope,
  type OrderRequest,
  type PanelSlice,
} from '@app/portfolio-engine';

function makeBar(
  securityCode: string,
  ohlc: { open: number; high: number; low: number; close: number },
  timestamp: Date,
  isSuspended?: boolean,
): StrategyBar {
  return {
    securityCode,
    source: 'qmt',
    period: 1440,
    timestamp,
    type: 'complete',
    open: ohlc.open,
    high: ohlc.high,
    low: ohlc.low,
    close: ohlc.close,
    volume: isSuspended ? '0' : '1000000',
    amount: isSuspended ? '0' : '10000000',
    ...(isSuspended !== undefined ? { isSuspended } : {}),
  };
}

function makeSlice(
  bars: readonly StrategyBar[],
  effectiveTime: Date,
): PanelSlice {
  const barsBySecurity = new Map<string, StrategyBar>();
  const tradableMask = new Map<string, boolean>();
  for (const b of bars) {
    barsBySecurity.set(b.securityCode, b);
    tradableMask.set(b.securityCode, b.isSuspended !== true);
  }
  return {
    effectiveTime,
    tickKind: 'EOD_SENTINEL_1450',
    barsBySecurity,
    tradableMask,
    blackboard: new TickBlackboard().freeze(),
  };
}

describe('MultiAssetBroker ([6] & [7])', () => {
  const day1 = new Date('2026-06-01T06:50:00.000Z');
  const day2 = new Date('2026-06-02T06:50:00.000Z');
  const day3 = new Date('2026-06-03T06:50:00.000Z');
  const anchor = (priceLi: bigint) =>
    createEntryAnchorEnvelope({
      signalAnchorPriceLi: priceLi,
      originPluginId: 'plugin.test',
    });

  it('sorts orders deterministically by (URGENT_RISK_CUT > EXIT > SELL > BUY, priorityScore DESC, securityCode ASC, strategyId ASC)', () => {
    const orders: OrderRequest[] = [
      {
        strategyId: 'strat-b',
        securityCode: '510300.SH',
        side: 'BUY',
        sizing: { kind: 'EXACT_SHARES', shares: 100 },
        priorityScore: 50,
      },
      {
        strategyId: 'strat-a',
        securityCode: '510300.SH',
        side: 'BUY',
        sizing: { kind: 'EXACT_SHARES', shares: 100 },
        priorityScore: 50,
      },
      {
        strategyId: 'strat-a',
        securityCode: '510500.SH',
        side: 'SELL',
        intentSource: 'ALPHA',
        sizing: { kind: 'EXACT_SHARES', shares: 100 },
        priorityScore: 99,
      },
      {
        strategyId: 'strat-a',
        securityCode: '510300.SH',
        side: 'SELL',
        intentSource: 'RISK_EXIT',
        sizing: { kind: 'EXACT_SHARES', shares: 100 },
        priorityScore: 10,
      },
      {
        strategyId: 'strat-z',
        securityCode: '510900.SH',
        side: 'SELL',
        intentSource: 'RISK_EXIT',
        urgentRiskCut: true,
        sizing: { kind: 'EXACT_SHARES', shares: 100 },
        priorityScore: 1,
      },
      {
        strategyId: 'strat-a',
        securityCode: '510050.SH',
        side: 'BUY',
        sizing: { kind: 'EXACT_SHARES', shares: 100 },
        priorityScore: 100,
      },
    ];

    const sorted = [...orders].sort(compareOrderRequestsDeterministic);
    expect(
      sorted.map(
        (o) =>
          `${o.urgentRiskCut ? 'URGENT' : o.intentSource === 'RISK_EXIT' ? 'EXIT' : o.side}:${o.priorityScore}:${o.securityCode}:${o.strategyId}`,
      ),
    ).toEqual([
      'URGENT:1:510900.SH:strat-z',
      'EXIT:10:510300.SH:strat-a',
      'SELL:99:510500.SH:strat-a',
      'BUY:100:510050.SH:strat-a',
      'BUY:50:510300.SH:strat-a',
      'BUY:50:510300.SH:strat-b',
    ]);
  });

  it('rejects suspended buys (writes REJECTED) and defers suspended sells without releasing cash until resume', () => {
    const ledger = new PortfolioLedger({
      cashPoolMode: 'ISOLATED',
      initialCashByStrategyLi: { 'strat-a': 1_000_000_000n },
    });
    ledger.recordBuyFill({
      strategyId: 'strat-a',
      securityCode: '510300.SH',
      shares: 10_000,
      priceLi: 4000n,
      effectiveTime: day1,
      entryAnchors: anchor(4000n),
      feesLi: 0n,
    });
    ledger.settleDayClose(day1);

    const broker = new MultiAssetBroker({ feeEnabled: false });

    // Day 2: both 510300.SH and 510500.SH are suspended
    const suspendedSlice = makeSlice(
      [
        makeBar(
          '510300.SH',
          { open: 4.0, high: 4.0, low: 4.0, close: 4.0 },
          day2,
          true,
        ),
        makeBar(
          '510500.SH',
          { open: 5.0, high: 5.0, low: 5.0, close: 5.0 },
          day2,
          true,
        ),
      ],
      day2,
    );

    const cashBefore = ledger.getAvailableCashLi('strat-a');
    const sellRes = broker.executeSells({
      slice: suspendedSlice,
      orders: [
        {
          strategyId: 'strat-a',
          securityCode: '510300.SH',
          side: 'SELL',
          sizing: { kind: 'EXACT_SHARES', shares: 10_000 },
          priorityScore: 10,
          intentSource: 'RISK_EXIT',
        },
      ],
      ledger,
    });

    expect(sellRes.fills).toHaveLength(0);
    expect(sellRes.deferredSells).toHaveLength(1);
    expect(sellRes.deferredSells[0].reason).toBe('SELL_DEFERRED_SUSPENDED');
    expect(ledger.getAvailableCashLi('strat-a')).toBe(cashBefore); // cash NOT released

    const buyRes = broker.executeBuys({
      slice: suspendedSlice,
      orders: [
        {
          strategyId: 'strat-a',
          securityCode: '510500.SH',
          side: 'BUY',
          sizing: { kind: 'EXACT_SHARES', shares: 1000 },
          priorityScore: 10,
          entryAnchors: anchor(5000n),
        },
      ],
      ledger,
    });

    expect(buyRes.fills).toHaveLength(0);
    expect(buyRes.rejections).toHaveLength(1);
    expect(buyRes.rejections[0].reason).toBe('BUY_REJECTED_SUSPENDED');
    expect(
      ledger.getLogicalPosition({
        strategyId: 'strat-a',
        securityCode: '510500.SH',
      })?.lifecycleState,
    ).toBe('REJECTED');

    // Day 3: 510300.SH resumes trading -> deferred sell automatically settles & releases cash!
    const resumeSlice = makeSlice(
      [
        makeBar(
          '510300.SH',
          { open: 3.9, high: 4.1, low: 3.85, close: 4.05 },
          day3,
          false,
        ),
      ],
      day3,
    );
    const resumeRes = broker.executeSells({
      slice: resumeSlice,
      orders: [],
      ledger,
    });
    expect(resumeRes.fills).toHaveLength(1);
    expect(resumeRes.fills[0].shares).toBe(10_000);
    expect(resumeRes.fills[0].priceLi).toBe(4050n);
    expect(resumeRes.deferredSells).toHaveLength(0);
    expect(ledger.getAvailableCashLi('strat-a')).toBe(cashBefore + 40_500_000n);
  });

  it('enforces ETF 3-decimal calculatePriceLimits one-word limit up (reject buy) and limit down (defer sell) + 52x ETF zero stamp duty', () => {
    const ledger = new PortfolioLedger({
      cashPoolMode: 'ISOLATED',
      initialCashByStrategyLi: { 'strat-a': 1_000_000_000n },
    });
    // Hold 520500.SH (Hong Kong Stock Connect ETF, 52 prefix, 3-decimal limit, 0 stamp duty)
    ledger.recordBuyFill({
      strategyId: 'strat-a',
      securityCode: '520500.SH',
      shares: 10_000,
      priceLi: 1005n,
      effectiveTime: day1,
      entryAnchors: anchor(1005n),
      feesLi: 0n,
    });
    ledger.settleDayClose(day1);

    const limits520 = calculatePriceLimits(1.005, '520500.SH');
    expect(limits520.limitUp).toBe(1.106);
    expect(limits520.limitDown).toBe(0.905);

    const broker = new MultiAssetBroker({
      feeEnabled: true,
      securityMetadata: {
        '520500.SH': { preClose: 1.005 },
        '510300.SH': { preClose: 1.005 },
      },
    });

    // Day 2: 520500.SH one-word limit down at 0.905; 510300.SH one-word limit up at 1.106
    const limitSlice = makeSlice(
      [
        makeBar(
          '520500.SH',
          { open: 0.905, high: 0.905, low: 0.905, close: 0.905 },
          day2,
        ),
        makeBar(
          '510300.SH',
          { open: 1.106, high: 1.106, low: 1.106, close: 1.106 },
          day2,
        ),
      ],
      day2,
    );

    expect(broker.getSecurityPriceLimits('520500.SH', day2.getTime())).toEqual(
      limits520,
    );

    const sellRes = broker.executeSells({
      slice: limitSlice,
      orders: [
        {
          strategyId: 'strat-a',
          securityCode: '520500.SH',
          side: 'SELL',
          sizing: { kind: 'EXACT_SHARES', shares: 10_000 },
          priorityScore: 10,
        },
      ],
      ledger,
    });
    expect(sellRes.fills).toHaveLength(0);
    expect(sellRes.deferredSells).toHaveLength(1);
    expect(sellRes.deferredSells[0].reason).toBe('SELL_BLOCKED_LIMIT_DOWN');

    const buyRes = broker.executeBuys({
      slice: limitSlice,
      orders: [
        {
          strategyId: 'strat-a',
          securityCode: '510300.SH',
          side: 'BUY',
          sizing: { kind: 'EXACT_SHARES', shares: 1000 },
          priorityScore: 10,
          entryAnchors: anchor(1106n),
        },
      ],
      ledger,
    });
    expect(buyRes.fills).toHaveLength(0);
    expect(buyRes.rejections[0].reason).toBe('BUY_REJECTED_LIMIT_UP');

    // Day 3: 520500.SH opens off limit down -> fills with ZERO stamp duty (ETF 52x!)
    const day3Slice = makeSlice(
      [
        makeBar(
          '520500.SH',
          { open: 0.9, high: 0.95, low: 0.89, close: 0.92 },
          day3,
        ),
      ],
      day3,
    );
    const resumeSell = broker.executeSells({
      slice: day3Slice,
      orders: [],
      ledger,
    });
    expect(resumeSell.fills).toHaveLength(1);
    expect(resumeSell.fills[0].fees.stampDutyLi).toBe(0n);
  });

  it('recomputes CASH_BUFFER_RATIO buys via recomputeNextBarOpenBuyQuantity on next_bar_open gap-up and gap-down', () => {
    const runGapCase = (nextOpenYuan: number) => {
      const ledger = new PortfolioLedger({
        cashPoolMode: 'ISOLATED',
        initialCashByStrategyLi: { 'cys-cyc': 1_000_000_000n },
      });
      const broker = new MultiAssetBroker({
        executionMode: 'next_bar_open',
        slippageRatio: 0.001,
        feeEnabled: true,
        lotSize: 100,
      });

      const slice = makeSlice(
        [
          makeBar(
            '510300.SH',
            {
              open: nextOpenYuan,
              high: nextOpenYuan + 0.1,
              low: nextOpenYuan - 0.1,
              close: nextOpenYuan,
            },
            day2,
          ),
        ],
        day2,
      );

      const requestedQuantity = 237_500; // computed at signal close = 4.000
      const res = broker.executeBuys({
        slice,
        orders: [
          {
            strategyId: 'cys-cyc',
            securityCode: '510300.SH',
            side: 'BUY',
            sizing: {
              kind: 'CASH_BUFFER_RATIO',
              bufferRatio: 0.95,
              requestedQuantity,
            },
            priorityScore: 100,
            entryAnchors: anchor(4000n),
          },
        ],
        ledger,
      });

      const fillPriceLi = applySlippageLi(
        yuanToLi(nextOpenYuan),
        ORDER_SIDES.BUY,
        0.001,
      );
      const expectedQty = recomputeNextBarOpenBuyQuantity({
        cashLi: 1_000_000_000n,
        fillPriceLi,
        requestedQuantity,
        cashAllocationRatio: 0.95,
        lotSize: 100,
        securityCode: '510300.SH',
        feeEnabled: true,
      });
      const expectedFees = calculateExecutionFeesLi(
        ORDER_SIDES.BUY,
        fillPriceLi,
        expectedQty,
        '510300.SH',
      );

      expect(res.fills).toHaveLength(1);
      expect(res.fills[0].shares).toBe(expectedQty);
      expect(res.fills[0].priceLi).toBe(fillPriceLi);
      expect(res.fills[0].fees.totalFeesLi).toBe(expectedFees.totalFeesLi);
      return res.fills[0].shares;
    };

    // Gap UP: scales DOWN below requestedQuantity
    const gapUpShares = runGapCase(4.5);
    expect(gapUpShares).toBeLessThan(237_500);

    // Gap DOWN: capped at requestedQuantity (never silently inflates)
    const gapDownShares = runGapCase(3.5);
    expect(gapDownShares).toBe(237_500);
  });

  it('fills STOP sell orders at open on gap-down, at stopPriceLi on intraday touch, and defers when untouched', () => {
    const ledger = new PortfolioLedger({
      cashPoolMode: 'ISOLATED',
      initialCashByStrategyLi: { 'strat-a': 1_000_000_000n },
    });
    ledger.recordBuyFill({
      strategyId: 'strat-a',
      securityCode: '510300.SH',
      shares: 1000,
      priceLi: 4000n,
      effectiveTime: day1,
      entryAnchors: anchor(4000n),
      feesLi: 0n,
    });
    ledger.recordBuyFill({
      strategyId: 'strat-a',
      securityCode: '510500.SH',
      shares: 1000,
      priceLi: 5000n,
      effectiveTime: day1,
      entryAnchors: anchor(5000n),
      feesLi: 0n,
    });
    ledger.settleDayClose(day1);

    const broker = new MultiAssetBroker({
      executionMode: 'next_bar_open',
      slippageRatio: 0,
      feeEnabled: false,
    });

    // Bar opens at 3.700 <= stop 3.800 (gap-down -> fills at 3.700!)
    // Bar for 510500 opens at 4.950 > stop 4.800, low 4.750 <= 4.800 (intraday touch -> fills at 4.800!)
    const slice = makeSlice(
      [
        makeBar(
          '510300.SH',
          { open: 3.7, high: 3.85, low: 3.65, close: 3.8 },
          day2,
        ),
        makeBar(
          '510500.SH',
          { open: 4.95, high: 5.0, low: 4.75, close: 4.9 },
          day2,
        ),
      ],
      day2,
    );

    const res = broker.executeSells({
      slice,
      orders: [
        {
          strategyId: 'strat-a',
          securityCode: '510300.SH',
          side: 'SELL',
          orderType: 'STOP',
          stopPriceLi: 3800n,
          sizing: { kind: 'EXACT_SHARES', shares: 1000 },
          priorityScore: 100,
          intentSource: 'RISK_EXIT',
        },
        {
          strategyId: 'strat-a',
          securityCode: '510500.SH',
          side: 'SELL',
          orderType: 'STOP',
          stopPriceLi: 4800n,
          sizing: { kind: 'EXACT_SHARES', shares: 1000 },
          priorityScore: 90,
          intentSource: 'RISK_EXIT',
        },
      ],
      ledger,
    });

    expect(res.fills).toHaveLength(2);
    expect(res.fills[0].securityCode).toBe('510300.SH');
    expect(res.fills[0].priceLi).toBe(3700n); // gap-down fill at open
    expect(res.fills[1].securityCode).toBe('510500.SH');
    expect(res.fills[1].priceLi).toBe(4800n); // intraday touch fill at stopPriceLi
  });

  it('nets cross-strategy opposite orders in INTERNAL_NETTING mode and enforces buyer virtual T+1 freeze', () => {
    const ledger = new PortfolioLedger({
      cashPoolMode: 'ISOLATED',
      initialCashByStrategyLi: {
        'strat-sell': 500_000_000n,
        'strat-buy': 500_000_000n,
      },
      nettingMode: 'INTERNAL_NETTING',
    });
    ledger.recordBuyFill({
      strategyId: 'strat-sell',
      securityCode: '510300.SH',
      shares: 10_000,
      priceLi: 4000n,
      effectiveTime: day1,
      entryAnchors: anchor(4000n),
      feesLi: 0n,
    });
    ledger.settleDayClose(day1);

    const broker = new MultiAssetBroker({
      nettingMode: 'INTERNAL_NETTING',
      feeEnabled: true,
    });

    const slice = makeSlice(
      [
        makeBar(
          '510300.SH',
          { open: 4.2, high: 4.25, low: 4.15, close: 4.2 },
          day2,
        ),
      ],
      day2,
    );

    const sellOrder: OrderRequest = {
      strategyId: 'strat-sell',
      securityCode: '510300.SH',
      side: 'SELL',
      sizing: { kind: 'EXACT_SHARES', shares: 10_000 },
      priorityScore: 10,
    };
    const buyOrder: OrderRequest = {
      strategyId: 'strat-buy',
      securityCode: '510300.SH',
      side: 'BUY',
      sizing: { kind: 'EXACT_SHARES', shares: 6000 },
      priorityScore: 10,
      entryAnchors: anchor(4200n),
    };

    const netting = broker.executeInternalNetting({
      slice,
      sellOrders: [sellOrder],
      buyOrders: [buyOrder],
      ledger,
    });

    expect(netting.nettingFills).toHaveLength(1);
    expect(netting.nettingFills[0].shares).toBe(6000);
    expect(netting.nettingFills[0].externalFeesLi).toBe(0n);
    expect(netting.remainingSellOrders).toHaveLength(1);
    expect(netting.remainingSellOrders[0].sizing).toEqual({
      kind: 'EXACT_SHARES',
      shares: 4000,
    });
    expect(netting.remainingBuyOrders).toHaveLength(0);

    // Remaining 4000 sell goes to external market
    const extSells = broker.executeSells({
      slice,
      orders: netting.remainingSellOrders,
      ledger,
    });
    expect(extSells.fills).toHaveLength(1);
    expect(extSells.fills[0].shares).toBe(4000);

    // Buyer has 6000 shares with virtualT1FrozenShares = 6000 -> same-day sell MUST be rejected!
    const buyerLogical = ledger.getLogicalPosition({
      strategyId: 'strat-buy',
      securityCode: '510300.SH',
    });
    expect(buyerLogical?.shares).toBe(6000);
    expect(buyerLogical?.virtualT1FrozenShares).toBe(6000);

    const illegalT0Sell = broker.executeSells({
      slice,
      orders: [
        {
          strategyId: 'strat-buy',
          securityCode: '510300.SH',
          side: 'SELL',
          sizing: { kind: 'EXACT_SHARES', shares: 6000 },
          priorityScore: 100,
        },
      ],
      ledger,
    });
    expect(illegalT0Sell.fills).toHaveLength(0);
    expect(illegalT0Sell.rejections).toHaveLength(1);
    expect(illegalT0Sell.rejections[0].reason).toBe('T1_LOCKED_SHARES');
  });

  it('rejects fresh buy without entryAnchors and rejects invalid broker order sides/configs', () => {
    const ledger = new PortfolioLedger({
      cashPoolMode: 'ISOLATED',
      initialCashByStrategyLi: { 'strat-a': 1_000_000_000n },
    });
    const broker = new MultiAssetBroker();
    const slice = makeSlice(
      [
        makeBar(
          '510300.SH',
          { open: 4.0, high: 4.0, low: 4.0, close: 4.0 },
          day1,
        ),
      ],
      day1,
    );

    const buyRes = broker.executeBuys({
      slice,
      orders: [
        {
          strategyId: 'strat-a',
          securityCode: '510300.SH',
          side: 'BUY',
          sizing: { kind: 'EXACT_SHARES', shares: 1000 },
          priorityScore: 10,
        },
      ],
      ledger,
    });
    expect(buyRes.fills).toHaveLength(0);
    expect(buyRes.rejections[0].reason).toBe('MISSING_ENTRY_ANCHORS');

    expect(() =>
      broker.executeSells({
        slice,
        orders: [
          {
            strategyId: 'strat-a',
            securityCode: '510300.SH',
            side: 'BUY',
            sizing: { kind: 'EXACT_SHARES', shares: 100 },
            priorityScore: 1,
          },
        ],
        ledger,
      }),
    ).toThrow(InvalidBrokerOrderError);

    expect(() => new MultiAssetBroker({ lotSize: 0 })).toThrow(
      InvalidBrokerOrderError,
    );
    expect(() => new MultiAssetBroker({ slippageRatio: -0.1 })).toThrow(
      InvalidBrokerOrderError,
    );
  });

  it('handles LIMIT orders, untouched STOP deferral, lot-size floor rejections, and insufficient cash rejections', () => {
    const ledger = new PortfolioLedger({
      cashPoolMode: 'ISOLATED',
      initialCashByStrategyLi: { 'strat-a': 1_000_000n }, // 1,000 yuan
    });
    ledger.recordBuyFill({
      strategyId: 'strat-a',
      securityCode: '510300.SH',
      shares: 100,
      priceLi: 4000n,
      effectiveTime: day1,
      entryAnchors: anchor(4000n),
      feesLi: 0n,
    });
    ledger.settleDayClose(day1);

    const broker = new MultiAssetBroker({ feeEnabled: false });
    const slice = makeSlice(
      [
        makeBar(
          '510300.SH',
          { open: 4.1, high: 4.2, low: 4.05, close: 4.1 },
          day2,
        ),
      ],
      day2,
    );

    // Untouched STOP (stop 3.900 < low 4.05) -> deferred
    const stopRes = broker.executeSells({
      slice,
      orders: [
        {
          strategyId: 'strat-a',
          securityCode: '510300.SH',
          side: 'SELL',
          orderType: 'STOP',
          stopPriceLi: 3900n,
          sizing: { kind: 'EXACT_SHARES', shares: 100 },
          priorityScore: 10,
        },
      ],
      ledger,
    });
    expect(stopRes.fills).toHaveLength(0);
    expect(stopRes.deferredSells[0].reason).toBe('STOP_NOT_TRIGGERED');

    // LIMIT buy below market price (limit 4.000 < 4.100) -> rejected
    // Odd-lot buy (< 100) -> rejected INVALID_LOT_SIZE
    // Cash-exceeding buy -> rejected INSUFFICIENT_CASH
    const buyRes = broker.executeBuys({
      slice,
      orders: [
        {
          strategyId: 'strat-a',
          securityCode: '510300.SH',
          side: 'BUY',
          orderType: 'LIMIT',
          limitPriceLi: 4000n,
          sizing: { kind: 'EXACT_SHARES', shares: 100 },
          priorityScore: 30,
          entryAnchors: anchor(4100n),
        },
        {
          strategyId: 'strat-a',
          securityCode: '510300.SH',
          side: 'BUY',
          sizing: { kind: 'EXACT_SHARES', shares: 50 },
          priorityScore: 20,
          entryAnchors: anchor(4100n),
        },
        {
          strategyId: 'strat-a',
          securityCode: '510300.SH',
          side: 'BUY',
          sizing: { kind: 'EXACT_SHARES', shares: 10_000 },
          priorityScore: 10,
          entryAnchors: anchor(4100n),
        },
      ],
      ledger,
    });
    expect(buyRes.fills).toHaveLength(0);
    expect(buyRes.rejections.map((r) => r.reason)).toEqual([
      'BUY_REJECTED_LIMIT_PRICE',
      'INVALID_LOT_SIZE',
      'INSUFFICIENT_CASH',
    ]);
  });

  it('enforces minSlippageLi floor on low-price securities while keeping 0n identical to applySlippageLi', () => {
    expect(() => new MultiAssetBroker({ minSlippageLi: -1n })).toThrow(
      InvalidBrokerOrderError,
    );

    const ledgerFloor = new PortfolioLedger({
      cashPoolMode: 'ISOLATED',
      initialCashByStrategyLi: { 'strat-a': 10_000_000n },
    });
    const ledgerDefault = new PortfolioLedger({
      cashPoolMode: 'ISOLATED',
      initialCashByStrategyLi: { 'strat-a': 10_000_000n },
    });

    const brokerWithFloor = new MultiAssetBroker({
      slippageRatio: 0.0005, // 5 bps: on 0.800 yuan (800n), ratioSlip = 0n; on 5.000 yuan (5000n), ratioSlip = 3n
      minSlippageLi: 1n,
      feeEnabled: false,
      enforcePriceLimits: false,
    });
    const brokerDefault = new MultiAssetBroker({
      slippageRatio: 0.0005,
      feeEnabled: false,
      enforcePriceLimits: false,
    });

    const sliceDay1 = makeSlice(
      [
        makeBar(
          '510300.SH',
          { open: 0.8, high: 0.82, low: 0.79, close: 0.8 },
          day1,
        ),
        makeBar(
          '510500.SH',
          { open: 5.0, high: 5.1, low: 4.95, close: 5.0 },
          day1,
        ),
      ],
      day1,
    );

    const buyOrders: OrderRequest[] = [
      {
        strategyId: 'strat-a',
        securityCode: '510300.SH',
        side: 'BUY',
        sizing: { kind: 'EXACT_SHARES', shares: 100 },
        priorityScore: 20,
        entryAnchors: anchor(800n),
      },
      {
        strategyId: 'strat-a',
        securityCode: '510500.SH',
        side: 'BUY',
        sizing: { kind: 'EXACT_SHARES', shares: 100 },
        priorityScore: 10,
        entryAnchors: anchor(5000n),
      },
    ];

    const floorBuyRes = brokerWithFloor.executeBuys({
      slice: sliceDay1,
      orders: buyOrders,
      ledger: ledgerFloor,
    });
    const defaultBuyRes = brokerDefault.executeBuys({
      slice: sliceDay1,
      orders: buyOrders,
      ledger: ledgerDefault,
    });

    expect(floorBuyRes.fills[0].priceLi).toBe(801n); // max(0n, 1n) = 1n floor applied
    expect(floorBuyRes.fills[1].priceLi).toBe(5003n); // ratioSlip 3n > 1n floor
    expect(defaultBuyRes.fills[0].priceLi).toBe(
      applySlippageLi(800n, ORDER_SIDES.BUY, 0.0005),
    );
    expect(defaultBuyRes.fills[1].priceLi).toBe(
      applySlippageLi(5000n, ORDER_SIDES.BUY, 0.0005),
    );

    ledgerFloor.settleDayClose(day1);
    ledgerDefault.settleDayClose(day1);

    const sliceDay2 = makeSlice(
      [
        makeBar(
          '510300.SH',
          { open: 0.8, high: 0.82, low: 0.79, close: 0.8 },
          day2,
        ),
      ],
      day2,
    );
    const sellOrder: OrderRequest = {
      strategyId: 'strat-a',
      securityCode: '510300.SH',
      side: 'SELL',
      sizing: { kind: 'EXACT_SHARES', shares: 100 },
      priorityScore: 10,
    };

    const floorSellRes = brokerWithFloor.executeSells({
      slice: sliceDay2,
      orders: [sellOrder],
      ledger: ledgerFloor,
    });
    const defaultSellRes = brokerDefault.executeSells({
      slice: sliceDay2,
      orders: [sellOrder],
      ledger: ledgerDefault,
    });
    expect(floorSellRes.fills[0].priceLi).toBe(799n);
    expect(defaultSellRes.fills[0].priceLi).toBe(
      applySlippageLi(800n, ORDER_SIDES.SELL, 0.0005),
    );

    // Sell price never drops below 1n even when minSlippageLi exceeds basePriceLi
    const floorCapBroker = new MultiAssetBroker({
      minSlippageLi: 5000n,
      feeEnabled: false,
      enforcePriceLimits: false,
      allowFractionalShares: true,
      lotSize: 1,
    });
    const tinyLedger = new PortfolioLedger({
      cashPoolMode: 'ISOLATED',
      initialCashByStrategyLi: { 'strat-a': 100_000n },
    });
    tinyLedger.recordBuyFill({
      strategyId: 'strat-a',
      securityCode: '510300.SH',
      shares: 10,
      priceLi: 1000n,
      effectiveTime: day1,
      entryAnchors: anchor(1000n),
      feesLi: 0n,
    });
    tinyLedger.settleDayClose(day1);
    const tinySell = floorCapBroker.executeSells({
      slice: sliceDay2,
      orders: [sellOrder],
      ledger: tinyLedger,
    });
    expect(tinySell.fills[0].priceLi).toBe(1n);
  });

  it('supports limitCheckMode TOUCH vs ONE_WORD (rejects touch limit-up buy, defers touch limit-down sell to next day)', () => {
    expect(
      () =>
        new MultiAssetBroker({
          limitCheckMode: 'INVALID' as unknown as 'ONE_WORD',
        }),
    ).toThrow(InvalidBrokerOrderError);

    const limits510 = calculatePriceLimits(1.005, '510300.SH'); // ETF 3-decimal: 1.106 / 0.905
    const limits600 = calculatePriceLimits(10.0, '600519.SH'); // Stock 2-decimal: 11.00 / 9.00

    // Day 1: non-one-word bars (open != close) touching limitUp for 510300.SH and limitDown for 600519.SH
    const setupDay = makeSlice(
      [
        makeBar(
          '600519.SH',
          { open: 10.0, high: 10.2, low: 9.8, close: 10.0 },
          day1,
        ),
        makeBar(
          '510300.SH',
          { open: 1.005, high: 1.01, low: 1.0, close: 1.005 },
          day1,
        ),
      ],
      day1,
    );

    const oneWordBroker = new MultiAssetBroker({ feeEnabled: false });
    const touchBroker = new MultiAssetBroker({
      feeEnabled: false,
      limitCheckMode: 'TOUCH',
    });

    const ledgerOneWord = new PortfolioLedger({
      cashPoolMode: 'ISOLATED',
      initialCashByStrategyLi: { 'strat-a': 100_000_000n },
    });
    const ledgerTouch = new PortfolioLedger({
      cashPoolMode: 'ISOLATED',
      initialCashByStrategyLi: { 'strat-a': 100_000_000n },
    });

    // Seed 600519.SH on Day 1 for both ledgers so it can be sold on Day 2
    for (const l of [ledgerOneWord, ledgerTouch]) {
      l.recordBuyFill({
        strategyId: 'strat-a',
        securityCode: '600519.SH',
        shares: 100,
        priceLi: 10_000n,
        effectiveTime: day1,
        entryAnchors: anchor(10_000n),
        feesLi: 0n,
      });
      l.settleDayClose(day1);
    }

    oneWordBroker.observeSliceBars(setupDay);
    touchBroker.observeSliceBars(setupDay);
    oneWordBroker.settleDayClose();
    touchBroker.settleDayClose();

    // Day 2: 510300.SH opens at 1.02 and closes at limitUp (1.106) -> NOT one-word, IS touch limit-up
    // 600519.SH opens at 9.50 and closes at limitDown (9.00) -> NOT one-word, IS touch limit-down
    const day2TouchSlice = makeSlice(
      [
        makeBar(
          '510300.SH',
          {
            open: 1.02,
            high: limits510.limitUp,
            low: 1.02,
            close: limits510.limitUp,
          },
          day2,
        ),
        makeBar(
          '600519.SH',
          {
            open: 9.5,
            high: 9.6,
            low: limits600.limitDown,
            close: limits600.limitDown,
          },
          day2,
        ),
      ],
      day2,
    );

    const buy510: OrderRequest = {
      strategyId: 'strat-a',
      securityCode: '510300.SH',
      side: 'BUY',
      sizing: { kind: 'EXACT_SHARES', shares: 100 },
      priorityScore: 10,
      entryAnchors: anchor(yuanToLi(limits510.limitUp)),
    };
    const sell600: OrderRequest = {
      strategyId: 'strat-a',
      securityCode: '600519.SH',
      side: 'SELL',
      sizing: { kind: 'EXACT_SHARES', shares: 100 },
      priorityScore: 10,
    };

    // ONE_WORD allows both because open !== close
    const owSell = oneWordBroker.executeSells({
      slice: day2TouchSlice,
      orders: [sell600],
      ledger: ledgerOneWord,
    });
    const owBuy = oneWordBroker.executeBuys({
      slice: day2TouchSlice,
      orders: [buy510],
      ledger: ledgerOneWord,
    });
    expect(owSell.fills).toHaveLength(1);
    expect(owBuy.fills).toHaveLength(1);

    // TOUCH rejects buy on limit-up and defers sell on limit-down
    const touchSell = touchBroker.executeSells({
      slice: day2TouchSlice,
      orders: [sell600],
      ledger: ledgerTouch,
    });
    const touchBuy = touchBroker.executeBuys({
      slice: day2TouchSlice,
      orders: [buy510],
      ledger: ledgerTouch,
    });
    expect(touchBuy.fills).toHaveLength(0);
    expect(touchBuy.rejections[0].reason).toBe('BUY_REJECTED_LIMIT_UP');
    expect(touchSell.fills).toHaveLength(0);
    expect(touchSell.deferredSells).toHaveLength(1);
    expect(touchSell.deferredSells[0].reason).toBe('SELL_BLOCKED_LIMIT_DOWN');

    // Day 3: 600519.SH recovers above limitDown -> deferred sell fills automatically
    touchBroker.settleDayClose();
    ledgerTouch.settleDayClose(day2);
    const day3Slice = makeSlice(
      [
        makeBar(
          '600519.SH',
          { open: 9.1, high: 9.2, low: 9.05, close: 9.15 },
          day3,
        ),
      ],
      day3,
    );
    const day3Sell = touchBroker.executeSells({
      slice: day3Slice,
      orders: [],
      ledger: ledgerTouch,
    });
    expect(day3Sell.fills).toHaveLength(1);
    expect(day3Sell.fills[0].priceLi).toBe(9150n);
    expect(day3Sell.deferredSells).toHaveLength(0);
  });

  it('defers T+1 locked sells until next sellable bar only when deferT1LockedSells is enabled', () => {
    const buyOrder: OrderRequest = {
      strategyId: 'strat-a',
      securityCode: '000001.SH',
      side: 'BUY',
      sizing: { kind: 'EXACT_SHARES', shares: 1000 },
      priorityScore: 10,
      entryAnchors: createEntryAnchorEnvelope({
        originPluginId: 'plugin.test.t1',
        signalAnchorPriceLi: 10_000n,
        initialDefensePriceLi: 9_000n,
        atr0Li: 200n,
      }),
    };
    const sellOrder: OrderRequest = {
      strategyId: 'strat-a',
      securityCode: '000001.SH',
      side: 'SELL',
      sizing: { kind: 'EXACT_SHARES', shares: 1000 },
      priorityScore: 100,
    };

    const ledgerDefault = new PortfolioLedger({
      cashPoolMode: 'ISOLATED',
      initialCashByStrategyLi: { 'strat-a': 1_000_000_000n },
    });
    const brokerDefault = new MultiAssetBroker({ feeEnabled: false });

    const ledgerDeferred = new PortfolioLedger({
      cashPoolMode: 'ISOLATED',
      initialCashByStrategyLi: { 'strat-a': 1_000_000_000n },
    });
    const brokerDeferred = new MultiAssetBroker({
      feeEnabled: false,
      deferT1LockedSells: true,
    });

    const d1Slice = makeSlice(
      [
        makeBar(
          '000001.SH',
          { open: 10.0, high: 10.1, low: 9.9, close: 10.0 },
          day1,
        ),
      ],
      day1,
    );

    expect(
      brokerDefault.executeBuys({
        slice: d1Slice,
        orders: [buyOrder],
        ledger: ledgerDefault,
      }).fills,
    ).toHaveLength(1);
    expect(
      brokerDeferred.executeBuys({
        slice: d1Slice,
        orders: [buyOrder],
        ledger: ledgerDeferred,
      }).fills,
    ).toHaveLength(1);

    // Default rejects T+0 sell with T1_LOCKED_SHARES and drops the order
    const defaultSellD1 = brokerDefault.executeSells({
      slice: d1Slice,
      orders: [sellOrder],
      ledger: ledgerDefault,
    });
    expect(defaultSellD1.fills).toHaveLength(0);
    expect(defaultSellD1.rejections).toHaveLength(1);
    expect(defaultSellD1.rejections[0].reason).toBe('T1_LOCKED_SHARES');
    expect(defaultSellD1.deferredSells).toHaveLength(0);

    // Opt-in deferT1LockedSells defers T+0 sell without rejection
    const deferredSellD1 = brokerDeferred.executeSells({
      slice: d1Slice,
      orders: [sellOrder],
      ledger: ledgerDeferred,
    });
    expect(deferredSellD1.fills).toHaveLength(0);
    expect(deferredSellD1.rejections).toHaveLength(0);
    expect(deferredSellD1.deferredSells).toHaveLength(1);
    expect(deferredSellD1.deferredSells[0].reason).toBe(
      'SELL_DEFERRED_T1_LOCKED',
    );

    // Next trading day: settle T+1 lock and execute deferred sell cleanly
    ledgerDeferred.settleDayClose(day1);
    brokerDeferred.settleDayClose();
    const d2Slice = makeSlice(
      [
        makeBar(
          '000001.SH',
          { open: 10.2, high: 10.3, low: 10.1, close: 10.25 },
          day2,
        ),
      ],
      day2,
    );
    const deferredSellD2 = brokerDeferred.executeSells({
      slice: d2Slice,
      orders: [],
      ledger: ledgerDeferred,
    });
    expect(deferredSellD2.fills).toHaveLength(1);
    expect(deferredSellD2.fills[0].shares).toBe(1000);
    expect(deferredSellD2.fills[0].priceLi).toBe(10250n);
    expect(deferredSellD2.deferredSells).toHaveLength(0);
  });

  it('S3-06: enforces per-security lotSizeBySecurity (000001.SH lotSize=1 vs defense ETF lotSize=100)', () => {
    const ledger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 1_000_000_000n,
    });
    const broker = new MultiAssetBroker({
      executionMode: 'next_bar_open',
      lotSize: 100,
      lotSizeBySecurity: { '000001.SH': 1, '518880.SH': 100 },
      feeEnabled: false,
      enforcePriceLimits: false,
    });

    const slice = makeSlice(
      [
        makeBar(
          '000001.SH',
          { open: 3600, high: 3610, low: 3590, close: 3605 },
          day1,
        ),
        makeBar(
          '518880.SH',
          { open: 6.0, high: 6.1, low: 5.9, close: 6.05 },
          day1,
        ),
      ],
      day1,
    );

    const buyRes = broker.executeBuys({
      slice,
      orders: [
        {
          strategyId: 'offense',
          securityCode: '000001.SH',
          side: 'BUY',
          sizing: { kind: 'EXACT_SHARES', shares: 263 },
          priorityScore: 100,
          entryAnchors: anchor(3_600_000n),
        },
        {
          strategyId: 'defense',
          securityCode: '518880.SH',
          side: 'BUY',
          sizing: { kind: 'EXACT_SHARES', shares: 150 },
          priorityScore: 50,
          entryAnchors: anchor(6000n),
        },
        {
          strategyId: 'defense-under-lot',
          securityCode: '518880.SH',
          side: 'BUY',
          sizing: { kind: 'EXACT_SHARES', shares: 50 },
          priorityScore: 40,
          entryAnchors: anchor(6000n),
        },
      ],
      ledger,
    });

    expect(buyRes.fills).toHaveLength(2);
    expect(
      buyRes.fills.find((f) => f.securityCode === '000001.SH')?.shares,
    ).toBe(263);
    expect(
      buyRes.fills.find((f) => f.securityCode === '518880.SH')?.shares,
    ).toBe(100);
    expect(buyRes.rejections).toHaveLength(1);
    expect(buyRes.rejections[0].reason).toBe('INVALID_LOT_SIZE');
  });

  describe('Phase 4A: Opening Auction L1 broker rules & setDailyPreClose', () => {
    const openTime = new Date('2026-12-22T09:25:00.000+08:00');
    const makeAuctionSlice = (
      bars: readonly StrategyBar[],
      hints: NonNullable<PanelSlice['auctionExecutionHints']>,
    ): PanelSlice => ({
      ...makeSlice(bars, openTime),
      tickKind: 'MARKET_OPEN_0930',
      auctionExecutionHints: hints,
    });

    it('rejects buy at one-word limit up (askVol1Lots=0) and defers sell at one-word limit down (bidVol1Lots=0)', () => {
      const broker = new MultiAssetBroker({
        executionMode: 'next_bar_open',
        limitCheckMode: 'ONE_WORD',
        feeEnabled: false,
      });
      const ledger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(200_000),
        strategyIds: ['s1'],
      });
      // 先前日买入 511260.SH 100 股并结算解锁
      broker.executeBuys({
        slice: makeSlice(
          [
            makeBar(
              '511260.SH',
              { open: 134.859, high: 134.859, low: 134.859, close: 134.859 },
              new Date('2026-12-21T15:00:00.000+08:00'),
            ),
          ],
          new Date('2026-12-21T15:00:00.000+08:00'),
        ),
        orders: [
          {
            strategyId: 's1',
            securityCode: '511260.SH',
            side: 'BUY',
            sizing: { kind: 'EXACT_SHARES', shares: 100 },
            priorityScore: 10,
            entryAnchors: anchor(134_859n),
          },
        ],
        ledger,
      });
      ledger.settleDayClose();

      const slice = makeAuctionSlice(
        [
          makeBar(
            '518880.SH',
            { open: 7.407, high: 7.407, low: 7.407, close: 7.407 },
            openTime,
          ),
          makeBar(
            '511260.SH',
            { open: 121.373, high: 121.373, low: 121.373, close: 121.373 },
            openTime,
          ),
        ],
        new Map([
          [
            '518880.SH',
            {
              assetClass: 'ETF',
              auctionStatus: 'MATCHED',
              bidVol1Lots: 5000,
              askVol1Lots: 0,
              limitUpLi: 7407n,
              limitDownLi: 6060n,
            },
          ],
          [
            '511260.SH',
            {
              assetClass: 'ETF',
              auctionStatus: 'MATCHED',
              bidVol1Lots: 0,
              askVol1Lots: 3000,
              limitUpLi: 148345n,
              limitDownLi: 121373n,
            },
          ],
        ]),
      );

      const sellRes = broker.executeSells({
        slice,
        orders: [
          {
            strategyId: 's1',
            securityCode: '511260.SH',
            side: 'SELL',
            sizing: { kind: 'EXACT_SHARES', shares: 100 },
            priorityScore: 10,
          },
        ],
        ledger,
      });
      expect(sellRes.fills).toHaveLength(0);
      expect(sellRes.deferredSells[0].reason).toBe('SELL_BLOCKED_LIMIT_DOWN');

      const buyRes = broker.executeBuys({
        slice,
        orders: [
          {
            strategyId: 's1',
            securityCode: '518880.SH',
            side: 'BUY',
            sizing: { kind: 'EXACT_SHARES', shares: 100 },
            priorityScore: 10,
            entryAnchors: anchor(7407n),
          },
        ],
        ledger,
      });
      expect(buyRes.fills).toHaveLength(0);
      expect(buyRes.rejections[0].reason).toBe('BUY_REJECTED_LIMIT_UP');
    });

    it('allows touch limit-up with opposing book in ONE_WORD mode, rejects in TOUCH mode', () => {
      const slice = makeAuctionSlice(
        [
          makeBar(
            '510300.SH',
            { open: 4.06, high: 4.06, low: 4.06, close: 4.06 },
            openTime,
          ),
        ],
        new Map([
          [
            '510300.SH',
            {
              assetClass: 'ETF',
              auctionStatus: 'MATCHED',
              bidVol1Lots: 1000,
              askVol1Lots: 25,
              limitUpLi: 4060n,
              limitDownLi: 3322n,
            },
          ],
        ]),
      );
      const buyOrder: OrderRequest = {
        strategyId: 's1',
        securityCode: '510300.SH',
        side: 'BUY',
        sizing: { kind: 'EXACT_SHARES', shares: 100 },
        priorityScore: 10,
        entryAnchors: anchor(4060n),
      };

      const oneWordBroker = new MultiAssetBroker({
        executionMode: 'next_bar_open',
        limitCheckMode: 'ONE_WORD',
        feeEnabled: false,
      });
      const oneWordLedger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
        strategyIds: ['s1'],
      });
      expect(
        oneWordBroker.executeBuys({
          slice,
          orders: [buyOrder],
          ledger: oneWordLedger,
        }).fills,
      ).toHaveLength(1);

      const touchBroker = new MultiAssetBroker({
        executionMode: 'next_bar_open',
        limitCheckMode: 'TOUCH',
        feeEnabled: false,
      });
      const touchLedger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
        strategyIds: ['s1'],
      });
      const touchRes = touchBroker.executeBuys({
        slice,
        orders: [buyOrder],
        ledger: touchLedger,
      });
      expect(touchRes.fills).toHaveLength(0);
      expect(touchRes.rejections[0].reason).toBe('BUY_REJECTED_LIMIT_UP');
    });

    it('treats SUSPENDED hint as suspended, exempts INDEX (000001.SH) from book check, and refreshes ex-dividend preClose via setDailyPreClose', () => {
      const broker = new MultiAssetBroker({
        executionMode: 'next_bar_open',
        limitCheckMode: 'ONE_WORD',
        feeEnabled: false,
        lotSizeBySecurity: { '000001.SH': 1 },
      });
      broker.setDailyPreClose('159980.SZ', 1.865);
      expect(broker.getSecurityPriceLimits('159980.SZ')?.limitUp).toBe(2.052);
      broker.setDailyPreClose('159980.SZ', 1.8);
      expect(broker.getSecurityPriceLimits('159980.SZ')?.limitUp).toBe(1.98);
      expect(() => broker.setDailyPreClose('159980.SZ', 0)).toThrow(
        InvalidBrokerOrderError,
      );

      const ledger = new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
        strategyIds: ['s1'],
      });
      const slice = makeAuctionSlice(
        [
          makeBar(
            '000001.SH',
            { open: 3620.391, high: 3620.391, low: 3620.391, close: 3620.391 },
            openTime,
          ),
          makeBar(
            '159981.SZ',
            { open: 1.875, high: 1.875, low: 1.875, close: 1.875 },
            openTime,
          ),
        ],
        new Map([
          [
            '000001.SH',
            {
              assetClass: 'INDEX',
              auctionStatus: 'MATCHED',
              bidVol1Lots: 0,
              askVol1Lots: 0,
              limitUpLi: 3620391n,
              limitDownLi: 3620391n,
            },
          ],
          [
            '159981.SZ',
            {
              assetClass: 'ETF',
              auctionStatus: 'SUSPENDED',
              bidVol1Lots: 0,
              askVol1Lots: 0,
            },
          ],
        ]),
      );

      const buyRes = broker.executeBuys({
        slice,
        orders: [
          {
            strategyId: 's1',
            securityCode: '000001.SH',
            side: 'BUY',
            sizing: { kind: 'EXACT_SHARES', shares: 1 },
            priorityScore: 10,
            entryAnchors: anchor(3_620_391n),
          },
          {
            strategyId: 's1',
            securityCode: '159981.SZ',
            side: 'BUY',
            sizing: { kind: 'EXACT_SHARES', shares: 100 },
            priorityScore: 5,
            entryAnchors: anchor(1875n),
          },
        ],
        ledger,
      });

      expect(buyRes.fills).toHaveLength(1);
      expect(buyRes.fills[0].securityCode).toBe('000001.SH');
      expect(buyRes.rejections).toHaveLength(1);
      expect(buyRes.rejections[0].reason).toBe('BUY_REJECTED_SUSPENDED');
    });
  });
});
