import type { StrategyBar } from '@app/market-data';
import {
  MarketRiskRegime,
  PRICE_LEVEL_RULE_KINDS,
  yuanToLi,
} from '@app/strategy';
import { TickBlackboard } from '../blackboard/tick-blackboard';
import type { PanelSlice, StrategyPositionView } from '../contracts/types';
import { createEntryAnchorEnvelope } from '../envelope/entry-anchor-envelope';
import {
  MacroRegimeRiskExitPlugin,
  PriceLevelPositionExitPlugin,
  type PortfolioExitSignalEvent,
} from './price-level-position-exit.plugin';

function makeBar(code: string, iso: string, close: number): StrategyBar {
  return {
    securityId: 1,
    securityCode: code,
    source: 'tdx',
    period: 1440,
    timestamp: new Date(iso),
    type: 'complete',
    open: close,
    high: close,
    low: close,
    close,
    volume: '1000',
    amount: String(close * 1000),
  };
}

function makeSlice(
  code: string,
  bar: StrategyBar,
  effectiveIso: string,
): PanelSlice {
  return {
    effectiveTime: new Date(effectiveIso),
    tickKind: 'MARKET_CLOSE_1500',
    barsBySecurity: new Map([[code, bar]]),
    tradableMask: new Map([[code, true]]),
    blackboard: new TickBlackboard().freeze(),
  };
}

describe('PriceLevelPositionExitPlugin & MacroRegimeRiskExitPlugin', () => {
  it('enforces T+1 on fill day and triggers hard stop on subsequent day', () => {
    const strategyId = 'def_1_v1';
    const code = '600000';
    const events: PortfolioExitSignalEvent[] = [];

    const plugin = new PriceLevelPositionExitPlugin({
      rules: [{ kind: PRICE_LEVEL_RULE_KINDS.STOP, lossRatio: -0.05 }],
      executionMode: 'next_bar_open',
      onExitSignal: (ev) => events.push(ev),
    });

    const position: StrategyPositionView = {
      strategyId,
      securityCode: code,
      lifecycleState: 'OPENED',
      logicalShares: 1000,
      openedAt: new Date('2026-01-06T01:30:00.000Z'), // 2026-01-06 上海开盘成交
      entryAnchors: createEntryAnchorEnvelope({
        signalAnchorPriceLi: yuanToLi(10.0),
        originPluginId: 'test',
      }),
    };

    // 建仓当日收盘暴跌 10%，受 T+1 冻结不应卖出，仅更新状态
    const day1Bar = makeBar('600000', '2026-01-06T00:00:00.000+08:00', 9.0);
    const res1 = plugin.evaluateExit({
      slice: makeSlice(code, day1Bar, '2026-01-06T07:00:00.000Z'),
      position,
    });
    expect(res1.overrideIntent).toBeUndefined();
    expect(events).toHaveLength(0);

    // 次日继续低于 -5% 止损线，解除 T+1 冻结并触发 RISK_EXIT
    const day2Bar = makeBar('600000', '2026-01-07T00:00:00.000+08:00', 9.2);
    const res2 = plugin.evaluateExit({
      slice: makeSlice(code, day2Bar, '2026-01-07T07:00:00.000Z'),
      position,
      prevState: res1.nextState,
    });
    expect(res2.overrideIntent?.source).toBe('RISK_EXIT');
    expect(res2.overrideIntent?.targetWeight).toBe(0);
    expect(res2.overrideIntent?.reason).toBe('VIRTUAL_EXIT');
    expect(events).toHaveLength(1);
    expect(events[0].signalTime.getTime()).toBe(day2Bar.timestamp.getTime());
  });

  it('triggers SYSTEMIC_CRUNCH liquidation while preserving prevState', () => {
    const strategyId = 'def_1_v1';
    const code = '600000';
    const events: PortfolioExitSignalEvent[] = [];
    const plugin = new MacroRegimeRiskExitPlugin({
      macroRegime: {
        regime: MarketRiskRegime.SYSTEMIC_CRUNCH,
        marketAtrPercentile: 0.99,
        isLiquidityFrozen: true,
      },
      onExitSignal: (ev) => events.push(ev),
    });

    const prevState = { mode: 'MERGED' as const, meta: { preserved: true } };
    const bar = makeBar('600000', '2026-01-07T00:00:00.000+08:00', 10.0);
    const res = plugin.evaluateExit({
      slice: makeSlice(code, bar, '2026-01-07T07:00:00.000Z'),
      position: {
        strategyId,
        securityCode: code,
        lifecycleState: 'OPENED',
        logicalShares: 500,
        openedAt: new Date('2026-01-06T01:30:00.000Z'),
      },
      prevState,
    });

    expect(res.nextState).toEqual(prevState);
    expect(res.overrideIntent?.reason).toBe('SYSTEMIC_CRUNCH');
    expect(res.overrideIntent?.urgentRiskCut).toBe(true);
    expect(events).toHaveLength(1);
  });
});
