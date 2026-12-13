import type { StrategyBar } from '@app/market-data';
import {
  InMemoryFactorPluginRegistry,
  MarketRiskRegime,
  PRICE_LEVEL_RULE_KINDS,
  yuanToLi,
  type DecisionFlowNode,
  type FactorPlugin,
} from '@app/strategy';
import {
  runDecisionFlowPortfolioBacktest,
  seriesLookupKey,
} from './strategy-panel-runner';

function makeDailyBar(
  code: string,
  day: string,
  open: number,
  close: number,
  options?: { readonly isSuspended?: boolean },
): StrategyBar {
  return {
    securityId: 1,
    securityCode: code,
    source: 'tdx',
    period: 1440,
    timestamp: new Date(`${day}T00:00:00.000+08:00`),
    type: 'complete',
    open,
    high: Math.max(open, close) * 1.01,
    low: Math.min(open, close) * 0.99,
    close,
    volume: '100000',
    amount: String(Math.round(close * 100000)),
    ...(options?.isSuspended ? { isSuspended: true } : {}),
  };
}

function makeRegistryWithThresholdPlugin(): InMemoryFactorPluginRegistry {
  const registry = new InMemoryFactorPluginRegistry();
  const plugin: FactorPlugin = {
    id: 'test.threshold',
    name: 'Threshold',
    category: 'TECHNICAL',
    version: '1.0.0',
    description: 'Buy on close >= 10, Sell on close <= 9',
    evaluate: async (ctx) => {
      const series = ctx.attributes.get(`series.${ctx.securityCode}.1440`) as
        | readonly { ohlc: { effective: { close: number } } }[]
        | undefined;
      const close = series?.[series.length - 1]?.ohlc.effective.close ?? 0;
      if (close >= 11) {
        return { action: 'SELL', reason: 'take_profit' };
      }
      if (close >= 10) {
        return { action: 'BUY', reason: 'entry_breakout' };
      }
      return { action: 'NEUTRAL', reason: 'hold' };
    },
  };
  registry.register(plugin);
  return registry;
}

const SIMPLE_FLOW: DecisionFlowNode = {
  id: 'g1',
  name: 'threshold guard',
  type: 'GUARD',
  pluginId: 'test.threshold',
  requiredAction: 'BOTH',
  onPass: {
    id: 't1',
    type: 'TERMINAL',
    action: 'INHERIT',
    signalTag: 'THRESHOLD',
  },
  onFail: {
    id: 't0',
    type: 'TERMINAL',
    action: 'ABORT',
  },
};

describe('runDecisionFlowPortfolioBacktest', () => {
  it('executes prewarm silent phase + next_bar_open roundtrip with exact Li ledger & closed trade', async () => {
    const registry = makeRegistryWithThresholdPlugin();
    const bars: StrategyBar[] = [
      // 预热 1 根：满足 >= 10 但属于预热相，严禁发射信号
      makeDailyBar('600000.SH', '2026-01-05', 10.0, 10.0),
      // 公开相 Day1：触发 BUY 信号，next_bar_open 挂起至 Day2 开盘成交
      makeDailyBar('600000.SH', '2026-01-06', 10.0, 10.2),
      // 公开相 Day2：以 open=10.4 成交买入；收盘=11.2 触发 SELL（T+1 当日挂起至 Day3 开盘成交）
      makeDailyBar('600000.SH', '2026-01-07', 10.4, 11.2),
      // 公开相 Day3：以 open=11.5 成交卖出
      makeDailyBar('600000.SH', '2026-01-08', 11.5, 11.6),
    ];

    const result = await runDecisionFlowPortfolioBacktest({
      plans: [
        {
          strategyId: 'def_1_v1',
          securityCode: '600000.SH',
          flow: SIMPLE_FLOW,
          registry,
          evaluationPeriod: 1440,
          requiredBarCount: 1,
          enableExternalExit: false,
        },
      ],
      barsBySecurityAndPeriod: new Map([
        [seriesLookupKey('600000.SH', 1440), bars],
      ]),
      publicFrom: new Date('2026-01-06T00:00:00.000+08:00'),
      executionMode: 'next_bar_open',
      initialCashPerStrategyLi: yuanToLi(100_000),
      slippageRatio: 0,
      enableExternalContext: false,
    });

    expect(result.prewarmByStrategy.get('def_1_v1')).toMatchObject({
      hasPublicBars: true,
      prewarmStatus: 'full',
      prewarmActual: 1,
    });
    // Day1 BUY + Day2 SELL + Day3 SELL（预热相零发射）
    expect(result.alphaSignals).toHaveLength(3);
    expect(result.alphaSignals[0].intent).toBe('ENTRY');
    expect(result.alphaSignals[0].signalTime.toISOString()).toBe(
      bars[1].timestamp.toISOString(),
    );
    expect(result.alphaSignals[1].intent).toBe('EXIT');
    expect(result.alphaSignals[2].intent).toBe('EXIT');

    expect(result.fills).toHaveLength(2);
    expect(result.fills[0].side).toBe('BUY');
    expect(result.fills[0].priceLi).toBe(10400n);
    expect(result.fills[1].side).toBe('SELL');
    expect(result.fills[1].priceLi).toBe(11500n);

    expect(result.closedTrades).toHaveLength(1);
    expect(result.closedTrades[0].entryPrice).toBeCloseTo(10.4, 3);
    expect(result.closedTrades[0].exitPrice).toBeCloseTo(11.5, 3);
    expect(result.closedTrades[0].realizedPnl).toBeGreaterThan(0);
    expect(result.dailyNav).toHaveLength(3);
  });

  it('rejects next_bar_open buy on suspended bar and triggers virtual hard-stop exit via [4]', async () => {
    const registry = makeRegistryWithThresholdPlugin();
    const barsSuspended: StrategyBar[] = [
      makeDailyBar('600000.SH', '2026-01-06', 10.0, 10.2),
      makeDailyBar('600000.SH', '2026-01-07', 10.4, 10.4, {
        isSuspended: true,
      }),
    ];

    const suspendedRes = await runDecisionFlowPortfolioBacktest({
      plans: [
        {
          strategyId: 'def_1_v1',
          securityCode: '600000.SH',
          flow: SIMPLE_FLOW,
          registry,
          evaluationPeriod: 1440,
          requiredBarCount: 1,
          enableExternalExit: false,
        },
      ],
      barsBySecurityAndPeriod: new Map([
        [seriesLookupKey('600000.SH', 1440), barsSuspended],
      ]),
      publicFrom: new Date('2026-01-06T00:00:00.000+08:00'),
      executionMode: 'next_bar_open',
      enableExternalContext: false,
    });

    expect(suspendedRes.fills).toHaveLength(0);
    expect(suspendedRes.rejections).toHaveLength(1);
    expect(suspendedRes.rejections[0].reason).toBe('BUY_REJECTED_SUSPENDED');

    // 测试虚拟止损 [4]（无卖出信号时由 PriceLevelPositionExitPlugin 触发 RISK_EXIT）
    const barsStop: StrategyBar[] = [
      makeDailyBar('000001.SZ', '2026-01-06', 10.0, 10.2), // BUY
      makeDailyBar('000001.SZ', '2026-01-07', 10.2, 9.5), // 买入成交，T+1 当日冻结不卖出
      makeDailyBar('000001.SZ', '2026-01-08', 9.5, 9.0), // 次日跌破 -8% 止损线触发 VIRTUAL_EXIT
      makeDailyBar('000001.SZ', '2026-01-09', 8.9, 8.9), // next_bar_open 卖出成交
    ];

    const stopRes = await runDecisionFlowPortfolioBacktest({
      plans: [
        {
          strategyId: 'def_2_v1',
          securityCode: '000001.SZ',
          flow: SIMPLE_FLOW,
          registry,
          evaluationPeriod: 1440,
          requiredBarCount: 1,
          enableExternalExit: false,
          exitRules: [{ kind: PRICE_LEVEL_RULE_KINDS.STOP, lossRatio: -0.08 }],
        },
      ],
      barsBySecurityAndPeriod: new Map([
        [seriesLookupKey('000001.SZ', 1440), barsStop],
      ]),
      publicFrom: new Date('2026-01-06T00:00:00.000+08:00'),
      executionMode: 'next_bar_open',
      enableExternalContext: false,
    });

    expect(stopRes.exitSignals).toHaveLength(1);
    expect(stopRes.closedTrades).toHaveLength(1);
    expect(stopRes.closedTrades[0].exitReason).toBe('VIRTUAL_EXIT');
  });

  it('blocks new entries under SYSTEMIC_CRUNCH macroRegime', async () => {
    const registry = makeRegistryWithThresholdPlugin();
    const bars: StrategyBar[] = [
      makeDailyBar('600000.SH', '2026-01-06', 10.0, 10.2),
      makeDailyBar('600000.SH', '2026-01-07', 10.4, 10.5),
    ];

    const crunchRes = await runDecisionFlowPortfolioBacktest({
      plans: [
        {
          strategyId: 'def_crunch',
          securityCode: '600000.SH',
          flow: SIMPLE_FLOW,
          registry,
          evaluationPeriod: 1440,
          requiredBarCount: 1,
          enableExternalExit: false,
        },
      ],
      barsBySecurityAndPeriod: new Map([
        [seriesLookupKey('600000.SH', 1440), bars],
      ]),
      publicFrom: new Date('2026-01-06T00:00:00.000+08:00'),
      executionMode: 'next_bar_open',
      macroRegime: {
        regime: MarketRiskRegime.SYSTEMIC_CRUNCH,
        marketAtrPercentile: 0.99,
        isLiquidityFrozen: true,
      },
      enableExternalContext: false,
    });

    expect(crunchRes.fills).toHaveLength(0);
  });

  it('tracks perPeriodPrewarm for evaluation and contextRequirements periods without leaking surveillancePeriods', async () => {
    const registry = makeRegistryWithThresholdPlugin();
    const make30mBar = (
      day: string,
      slot: string,
      close: number,
    ): StrategyBar => ({
      securityId: 1,
      securityCode: '600000.SH',
      source: 'tdx',
      period: 30,
      timestamp: new Date(`${day}T${slot}:00.000+08:00`),
      type: 'complete',
      open: close,
      high: close * 1.01,
      low: close * 0.99,
      close,
      volume: '100000',
      amount: String(Math.round(close * 100000)),
    });
    const days = ['2026-01-05', '2026-01-06', '2026-01-07', '2026-01-08'];
    const bars1d = days.map((d) => makeDailyBar('600000.SH', d, 10, 10.2));
    const bars30m = days.flatMap((d) => [
      make30mBar(d, '10:00', 10.1),
      make30mBar(d, '15:00', 10.2),
    ]);

    const result = await runDecisionFlowPortfolioBacktest({
      plans: [
        {
          strategyId: 'multi_period_plan',
          securityCode: '600000.SH',
          flow: SIMPLE_FLOW,
          registry,
          evaluationPeriod: 30,
          requiredBarCount: 4,
          contextRequirements: { 1440: 2 },
          surveillancePeriods: [5],
          enableExternalExit: false,
        },
      ],
      barsBySecurityAndPeriod: new Map([
        [seriesLookupKey('600000.SH', 30), bars30m],
        [seriesLookupKey('600000.SH', 1440), bars1d],
      ]),
      publicFrom: new Date('2026-01-07T00:00:00.000+08:00'),
      executionMode: 'next_bar_open',
      enableExternalContext: false,
    });

    const summary = result.prewarmByStrategy.get('multi_period_plan');
    expect(summary).toBeDefined();
    expect(summary!.prewarmStatus).toBe('full');
    expect(summary!.perPeriodPrewarm).toEqual([
      { period: 30, status: 'full', actual: 4, expected: 4 },
      { period: 1440, status: 'full', actual: 2, expected: 2 },
    ]);
  });

  it('P0-13: splits prewarm/public and enforces endAt by causal effectiveMs without leaking same-day 1440m bar into 09:30 intraday window', async () => {
    const registry = makeRegistryWithThresholdPlugin();
    const make30mBar = (
      day: string,
      slot: string,
      close: number,
    ): StrategyBar => ({
      securityId: 1,
      securityCode: '600000.SH',
      source: 'tdx',
      period: 30,
      timestamp: new Date(`${day}T${slot}:00.000+08:00`),
      type: 'complete',
      open: close,
      high: close * 1.01,
      low: close * 0.99,
      close,
      volume: '100000',
      amount: String(Math.round(close * 100000)),
    });

    const bars1d = [
      makeDailyBar('600000.SH', '2026-01-06', 9.5, 9.5), // effectiveMs = 01-06 15:00 < 01-07 09:30 -> prewarm
      makeDailyBar('600000.SH', '2026-01-07', 10.5, 10.5), // effectiveMs = 01-07 15:00 > endAt(14:00) -> excluded!
    ];
    const bars30m = [
      make30mBar('2026-01-07', '10:00', 10.2),
      make30mBar('2026-01-07', '13:30', 10.3),
    ];

    const result = await runDecisionFlowPortfolioBacktest({
      plans: [
        {
          strategyId: 'intraday_causal',
          securityCode: '600000.SH',
          flow: SIMPLE_FLOW,
          registry,
          evaluationPeriod: 30,
          requiredBarCount: 2,
          contextRequirements: { 1440: 1 },
          enableExternalExit: false,
        },
      ],
      barsBySecurityAndPeriod: new Map([
        [seriesLookupKey('600000.SH', 30), bars30m],
        [seriesLookupKey('600000.SH', 1440), bars1d],
      ]),
      publicFrom: new Date('2026-01-07T09:30:00.000+08:00'),
      endAt: new Date('2026-01-07T14:00:00.000+08:00'),
      executionMode: 'next_bar_open',
      enableExternalContext: false,
    });

    const summary = result.prewarmByStrategy.get('intraday_causal');
    expect(summary?.perPeriodPrewarm).toEqual([
      { period: 30, status: 'empty', actual: 0, expected: 2 },
      { period: 1440, status: 'full', actual: 1, expected: 1 },
    ]);
    // 2026-01-07 15:00 daily bar must NOT leak into prewarm or execute after endAt=14:00
    expect(result.fills).toHaveLength(0);
    expect(
      result.steps.every(
        (s) =>
          s.effectiveTime.getTime() <=
          Date.parse('2026-01-07T14:00:00.000+08:00'),
      ),
    ).toBe(true);
  });
});
