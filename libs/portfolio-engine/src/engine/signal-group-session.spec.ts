import type { StrategyBar } from '@app/market-data';
import {
  MarketRiskRegime,
  type AttributedSignal,
  type KernelSignal,
  type MacroRegimeSnapshot,
} from '@app/strategy';
import {
  MACRO_REGIME_CONTEXT_KEY,
  TickBlackboard,
} from '../blackboard/tick-blackboard';
import { MultiAssetBroker } from '../broker/multi-asset-broker';
import { createEntryAnchorEnvelope } from '../envelope/entry-anchor-envelope';
import { MacroRegimeRiskExitPlugin } from '../exit/price-level-position-exit.plugin';
import { PortfolioLedger } from '../ledger/portfolio-ledger';
import { AllInSingleAssetSizer } from '../rebalancer/all-in-single-asset.sizer';
import { PortfolioSignalGroupSession } from './signal-group-session';

function makeAttributed(params: {
  key: string;
  signalKind: 'entry' | 'exit';
  signalType: string;
  triggerPrice: number;
  signalTime: Date;
}): AttributedSignal {
  const signal: KernelSignal = {
    definitionId: 1,
    versionId: 1,
    signalKind: params.signalKind,
    signalTime: params.signalTime,
    triggerPrice: params.triggerPrice,
    pivotTime: null,
    pivotPrice: null,
    signalType: params.signalType,
    decisionTrace: {},
    contextSnapshot: {},
    ruleSnapshot: {},
  };
  return {
    idempotencyKey: params.key,
    signal,
    attribution: {
      strategyName: 'unit-test',
      periodLabel: '30m',
      traceChain: null,
    },
  };
}

function makeFlatBar(
  securityCode: string,
  price: number,
  timestamp: Date,
): StrategyBar {
  return {
    securityCode,
    source: 'synthetic',
    period: 0,
    timestamp,
    open: price,
    high: price,
    low: price,
    close: price,
    volume: null,
    amount: null,
    type: 'complete',
  };
}

describe('PortfolioSignalGroupSession & dynamic blackboard regime enhancements', () => {
  it('reads per-slice MACRO_REGIME_CONTEXT_KEY in AllInSingleAssetSizer, MultiAssetBroker, and MacroRegimeRiskExitPlugin', () => {
    const t = new Date('2026-01-07T07:35:00Z');
    const elevated: MacroRegimeSnapshot = {
      regime: MarketRiskRegime.ELEVATED_RISK,
      marketAtrPercentile: 0.9,
      isLiquidityFrozen: false,
    };
    const blackboard = new TickBlackboard();
    blackboard.set(MACRO_REGIME_CONTEXT_KEY, elevated);
    const frozenBoard = blackboard.freeze();

    const slice = {
      effectiveTime: t,
      tickKind: 'BAR_CLOSE_30M' as const,
      barsBySecurity: new Map([['000001', makeFlatBar('000001', 12.34, t)]]),
      tradableMask: new Map([['000001', true]]),
      blackboard: frozenBoard,
    };

    const ledger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 1_000_000_000n,
    });
    const sizer = new AllInSingleAssetSizer({ bufferRatio: 0.95 });
    const orders = sizer.planBuyOrders({
      slice,
      finalIntents: [
        {
          strategyId: 's1',
          securityCode: '000001',
          effectiveTime: t,
          source: 'ALPHA',
          mode: 'EVENT',
          targetWeight: 1,
          priorityScore: 1,
          entryAnchors: createEntryAnchorEnvelope({
            signalAnchorPriceLi: 12_340n,
            originPluginId: 's1',
          }),
        },
      ],
      ledgerAfterSells: ledger.snapshot(t),
    });

    expect(orders).toHaveLength(1);
    expect(orders[0].sizing).toEqual({
      kind: 'CASH_BUFFER_RATIO',
      bufferRatio: 0.95,
      requestedQuantity: 38_400,
    });

    const broker = new MultiAssetBroker({
      executionMode: 'same_bar_close',
      slippageRatio: 0,
      feeEnabled: true,
      enforcePriceLimits: false,
    });
    const buyRes = broker.executeBuys({ slice, orders, ledger });
    expect(buyRes.fills).toHaveLength(1);
    expect(buyRes.fills[0].shares).toBe(38_400);
    expect(ledger.getTotalPhysicalCashLi()).toBe(526_020_797n);

    // MacroRegimeRiskExitPlugin reads dynamic SYSTEMIC_CRUNCH from blackboard
    const crunchBoard = new TickBlackboard();
    crunchBoard.set(MACRO_REGIME_CONTEXT_KEY, {
      regime: MarketRiskRegime.SYSTEMIC_CRUNCH,
      marketAtrPercentile: 1,
      isLiquidityFrozen: false,
    });
    const crunchSlice = {
      ...slice,
      blackboard: crunchBoard.freeze(),
    };
    const exitPlugin = new MacroRegimeRiskExitPlugin({
      triggerOnLiquidityFreeze: false,
    });
    const view = ledger.getStrategyPositionView({
      strategyId: 's1',
      securityCode: '000001',
    });
    const exitRes = exitPlugin.evaluateExit({
      slice: crunchSlice,
      position: view,
    });
    expect(exitRes.overrideIntent?.reason).toBe('SYSTEMIC_CRUNCH');

    // With triggerOnLiquidityFreeze=false, liquidity freeze alone does not force exit
    const freezeBoard = new TickBlackboard();
    freezeBoard.set(MACRO_REGIME_CONTEXT_KEY, {
      regime: MarketRiskRegime.NORMAL,
      marketAtrPercentile: 0.5,
      isLiquidityFrozen: true,
    });
    const freezeRes = exitPlugin.evaluateExit({
      slice: { ...slice, blackboard: freezeBoard.freeze() },
      position: view,
    });
    expect(freezeRes.overrideIntent).toBeUndefined();
  });

  it('allows synthetic jumps > 10% when MultiAssetBroker enforcePriceLimits=false while blocking by default', () => {
    const day1 = new Date('2026-01-05T07:35:00Z');
    const day2 = new Date('2026-01-06T07:35:00Z');

    const slice1 = {
      effectiveTime: day1,
      tickKind: 'BAR_CLOSE_30M' as const,
      barsBySecurity: new Map([['000001', makeFlatBar('000001', 10, day1)]]),
      tradableMask: new Map([['000001', true]]),
      blackboard: new TickBlackboard().freeze(),
    };
    const slice2 = {
      effectiveTime: day2,
      tickKind: 'BAR_CLOSE_30M' as const,
      barsBySecurity: new Map([['000001', makeFlatBar('000001', 12, day2)]]),
      tradableMask: new Map([['000001', true]]),
      blackboard: new TickBlackboard().freeze(),
    };

    const buyOrder = {
      strategyId: 's1',
      securityCode: '000001',
      side: 'BUY' as const,
      sizing: { kind: 'EXACT_SHARES' as const, shares: 100 },
      priorityScore: 1,
      entryAnchors: createEntryAnchorEnvelope({
        signalAnchorPriceLi: 12_000n,
        originPluginId: 's1',
      }),
    };

    // Default enforcePriceLimits = true blocks +20% flat bar as one-word limit up
    const strictLedger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 10_000_000n,
    });
    const strictBroker = new MultiAssetBroker({
      executionMode: 'same_bar_close',
    });
    strictBroker.observeSliceBars(slice1);
    strictBroker.settleDayClose();
    const strictRes = strictBroker.executeBuys({
      slice: slice2,
      orders: [buyOrder],
      ledger: strictLedger,
    });
    expect(strictRes.fills).toHaveLength(0);
    expect(strictRes.rejections[0]?.reason).toBe('BUY_REJECTED_LIMIT_UP');

    // Synthetic mode enforcePriceLimits = false executes cleanly
    const syntheticLedger = new PortfolioLedger({
      cashPoolMode: 'SHARED_POOL',
      initialCashLi: 10_000_000n,
    });
    const syntheticBroker = new MultiAssetBroker({
      executionMode: 'same_bar_close',
      enforcePriceLimits: false,
    });
    syntheticBroker.observeSliceBars(slice1);
    syntheticBroker.settleDayClose();
    const syntheticRes = syntheticBroker.executeBuys({
      slice: slice2,
      orders: [buyOrder],
      ledger: syntheticLedger,
    });
    expect(syntheticRes.fills).toHaveLength(1);
    expect(syntheticRes.fills[0].priceLi).toBe(12_000n);
  });

  it('surveilBar emits SYSTEMIC_RISK_MELTDOWN sell instruction while holding without mutating ledger', async () => {
    const session = new PortfolioSignalGroupSession({
      seedCapitalLi: 1_000_000_000n,
    });
    const day1 = new Date('2026-01-05T07:35:00Z');
    await session.decideGroup({
      securityCode: '000001',
      effectiveTime: day1,
      tradingDay: '2026-01-05',
      signals: [
        makeAttributed({
          key: 'e1',
          signalKind: 'entry',
          signalType: 'CHAN_SECOND_BUY',
          triggerPrice: 10,
          signalTime: day1,
        }),
      ],
    });

    const cashBefore = session.ledger.getTotalPhysicalCashLi();
    const day2 = new Date('2026-01-06T06:00:00Z');
    const riskInstructions = session.surveilBar({
      securityCode: '000001',
      timestamp: day2,
      close: 9,
      macroRegime: {
        regime: MarketRiskRegime.SYSTEMIC_CRUNCH,
        marketAtrPercentile: 1,
        isLiquidityFrozen: false,
      },
    });

    expect(riskInstructions).toHaveLength(1);
    expect(riskInstructions[0]).toMatchObject({
      instructionId: `ti-risk-000001-${day2.getTime()}-systemic-crunch`,
      action: 'SELL',
      quantity: 95_000,
      referencePrice: 9,
      estimatedValueLi: 855_000_000n,
      reason: 'SYSTEMIC_RISK_MELTDOWN',
    });
    // Ledger must remain completely untouched by surveillance
    expect(session.ledger.getTotalPhysicalCashLi()).toBe(cashBefore);
    expect(session.ledger.getPhysicalPosition('000001')?.totalShares).toBe(
      95_000,
    );
  });

  it('emits INSUFFICIENT_CASH when bufferRatio=1.0 cannot cover execution fees', async () => {
    const session = new PortfolioSignalGroupSession({
      seedCapitalLi: 1_004_000n, // 1004 yuan: covers 100 shares @ 10 yuan (1000 yuan) but not +5.01 yuan fees
      bufferRatio: 1.0,
    });
    const day1 = new Date('2026-01-05T07:35:00Z');
    const decision = await session.decideGroup({
      securityCode: '000001',
      effectiveTime: day1,
      tradingDay: '2026-01-05',
      signals: [
        makeAttributed({
          key: 'tight-cash',
          signalKind: 'entry',
          signalType: 'CHAN_SECOND_BUY',
          triggerPrice: 10,
          signalTime: day1,
        }),
      ],
    });

    expect(decision.instructions).toHaveLength(0);
    expect(decision.rejections).toHaveLength(1);
    expect(decision.rejections[0].reason).toBe('INSUFFICIENT_CASH');
    expect(session.ledger.getTotalPhysicalCashLi()).toBe(1_004_000n);
  });

  it('advances tradingDay on invalid-only groups so T+1 unlocks properly next day', async () => {
    const session = new PortfolioSignalGroupSession({
      seedCapitalLi: 1_000_000_000n,
    });
    const day1 = new Date('2026-01-05T07:35:00Z');
    await session.decideGroup({
      securityCode: '000001',
      effectiveTime: day1,
      tradingDay: '2026-01-05',
      signals: [
        makeAttributed({
          key: 'b1',
          signalKind: 'entry',
          signalType: 'BUY',
          triggerPrice: 10,
          signalTime: day1,
        }),
      ],
    });

    const day2Invalid = new Date('2026-01-06T02:00:00Z');
    const badRes = await session.decideGroup({
      securityCode: '000001',
      effectiveTime: day2Invalid,
      tradingDay: '2026-01-06',
      signals: [
        makeAttributed({
          key: 'bad',
          signalKind: 'exit',
          signalType: 'BAD',
          triggerPrice: 0,
          signalTime: day2Invalid,
        }),
      ],
    });
    expect(badRes.rejections[0]?.reason).toBe('INVALID_PRICE');

    const day2Exit = new Date('2026-01-06T07:35:00Z');
    const sellRes = await session.decideGroup({
      securityCode: '000001',
      effectiveTime: day2Exit,
      tradingDay: '2026-01-06',
      signals: [
        makeAttributed({
          key: 's1',
          signalKind: 'exit',
          signalType: 'SELL',
          triggerPrice: 11,
          signalTime: day2Exit,
        }),
      ],
    });
    expect(sellRes.instructions).toHaveLength(1);
    expect(sellRes.instructions[0].action).toBe('SELL');
  });
});
