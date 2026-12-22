import type { ProjectedStrategyBar, StrategyBar } from '@app/market-data';
import {
  availabilityKey,
  contextSeriesKey,
  InMemoryFactorPluginRegistry,
  PRICE_LEVEL_RULE_KINDS,
  RealtimePeriodBuilder,
  yuanToLi,
  type DecisionFlowNode,
  type FactorPlugin,
  type Li,
} from '@app/strategy';
import {
  AllInSingleAssetSizer,
  createContextKey,
  createEntryAnchorEnvelope,
  DecisionFlowAlphaPlugin,
  InMemoryExitStateStore,
  InvalidPortfolioEngineConfigError,
  MultiAssetBroker,
  PassThroughEventOptimizer,
  PriceLevelPositionExitPlugin,
  RealtimePortfolioRuntime,
  runDecisionFlowPortfolioBacktest,
  seriesLookupKey,
  TargetWeightDiffRebalancer,
  type BrokerFillRecord,
  type BrokerRejectionRecord,
  type ContextBlackboardEvaluator,
  type DailyNavPointLi,
  type PortfolioLedgerSnapshot,
  type PositionExitPlugin,
  type RealtimeBarEvent,
  type RealtimeBarStatus,
  type RealtimeMinuteBarEvent,
  type RegisteredStrategyConfig,
  type RiskLockoutRule,
  type StrategyBudgetArbiter,
  type StrategyBudgetDirective,
  type StrategyId,
} from '@app/portfolio-engine';

/* ───────────────────────── 测试辅助构造工具 ───────────────────────── */

function makeBar(
  securityCode: string,
  period: number,
  shanghaiIso: string,
  ohlc: {
    readonly open: number;
    readonly high?: number;
    readonly low?: number;
    readonly close: number;
  },
  options?: { readonly isSuspended?: boolean },
): StrategyBar {
  const high = ohlc.high ?? Math.max(ohlc.open, ohlc.close) * 1.005;
  const low = ohlc.low ?? Math.min(ohlc.open, ohlc.close) * 0.995;
  return {
    securityCode,
    source: 'tdx',
    period,
    timestamp: new Date(shanghaiIso),
    type: 'complete',
    open: ohlc.open,
    high,
    low,
    close: ohlc.close,
    volume: options?.isSuspended ? '0' : '100000',
    amount: options?.isSuspended
      ? '0'
      : String(Math.round(ohlc.close * 100_000)),
    ...(options?.isSuspended !== undefined
      ? { isSuspended: options.isSuspended }
      : {}),
  };
}

function makeDailyBar(
  code: string,
  day: string,
  open: number,
  close: number,
  options?: { readonly isSuspended?: boolean },
): StrategyBar {
  return makeBar(
    code,
    1440,
    `${day}T00:00:00.000+08:00`,
    { open, close },
    options,
  );
}

function makeIntradayBar(
  code: string,
  period: number,
  day: string,
  hhmm: string,
  open: number,
  close: number,
  options?: { readonly isSuspended?: boolean },
): StrategyBar {
  return makeBar(
    code,
    period,
    `${day}T${hhmm}:00.000+08:00`,
    { open, close },
    options,
  );
}

function toEvent(
  bar: StrategyBar,
  status?: RealtimeBarStatus,
): RealtimeBarEvent {
  const barTimestampMs = bar.timestamp.getTime();
  const effectiveMs = availabilityKey({
    period: bar.period,
    timestamp: bar.timestamp,
  }).getTime();
  return {
    securityCode: bar.securityCode,
    period: bar.period,
    bar,
    barTimestampMs,
    effectiveMs,
    ...(status !== undefined ? { status } : {}),
  };
}

function createIsolatedArbiter(): StrategyBudgetArbiter {
  return {
    preemptionMode: 'FREEZE_NEW_ONLY',
    arbitrate(input): ReadonlyMap<StrategyId, StrategyBudgetDirective> {
      const directives = new Map<StrategyId, StrategyBudgetDirective>();
      for (const strategyId of input.alphaIntentsByStrategy.keys()) {
        directives.set(strategyId, {
          strategyId,
          maxBudgetRatio: 1,
          allowNewEntries: true,
          forceLiquidateNonLocked: false,
          preemptionMode: 'FREEZE_NEW_ONLY',
          reason: 'isolated_cash_pool',
        });
      }
      return directives;
    },
  };
}

function normalizeFillsForParity(fills: readonly BrokerFillRecord[]) {
  return fills.map((f) => ({
    effectiveMs: f.effectiveTime.getTime(),
    strategyId: f.strategyId,
    securityCode: f.securityCode,
    side: f.side,
    shares: f.shares,
    priceLi: f.priceLi,
    turnoverLi: f.turnoverLi,
    totalFeesLi: f.fees.totalFeesLi,
    netCashDeltaLi: f.netCashDeltaLi,
    realizedPnlLi: f.realizedPnlLi,
    reason: f.reason,
  }));
}

function normalizeRejectionsForParity(
  rejections: readonly BrokerRejectionRecord[],
) {
  return rejections.map((r) => ({
    effectiveMs: r.effectiveTime.getTime(),
    strategyId: r.order.strategyId,
    securityCode: r.order.securityCode,
    side: r.order.side,
    reason: r.reason,
  }));
}

function normalizeDailyNavForParity(nav: readonly DailyNavPointLi[]) {
  return nav.map((n) => ({
    tradingDay: n.tradingDay,
    cashLi: n.cashLi,
    marketValueLi: n.marketValueLi,
    totalEquityLi: n.totalEquityLi,
    realizedPnlLi: n.realizedPnlLi,
  }));
}

function normalizeLedgerForParity(snap: PortfolioLedgerSnapshot) {
  return {
    totalPhysicalCashLi: snap.totalPhysicalCashLi,
    availableCashByStrategyLi: [
      ...snap.availableCashByStrategyLi.entries(),
    ].sort((a, b) => a[0].localeCompare(b[0])),
    logicalPositions: [...snap.logicalPositions.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([k, pos]) => [
        k,
        {
          lifecycleState: pos.lifecycleState,
          shares: pos.shares,
          virtualT1FrozenShares: pos.virtualT1FrozenShares,
        },
      ]),
    physicalPositions: [...snap.physicalPositions.entries()]
      .sort((a, b) => a[0].localeCompare(b[0]))
      .map(([code, pos]) => [
        code,
        {
          totalShares: pos.totalShares,
          sellableShares: pos.sellableShares,
          actualAvgCostLi: pos.actualAvgCostLi,
          accumulatedBuyFeesLi: pos.accumulatedBuyFeesLi,
          realizedPnlLi: pos.realizedPnlLi,
          lastPriceLi: pos.lastPriceLi,
        },
      ]),
  };
}

/** 构造带外部基准过滤的纯测试因子插件（零私有符号）。 */
function createBenchmarkGatedRegistry(params: {
  readonly benchmarkCode: string;
  readonly benchmarkPeriod: number;
  readonly minBenchmarkClose: number;
  readonly buyThresholdsByCode: Readonly<Record<string, number>>;
  readonly evalPeriodByCode: Readonly<Record<string, number>>;
}): InMemoryFactorPluginRegistry {
  const registry = new InMemoryFactorPluginRegistry();
  const plugin: FactorPlugin = {
    id: 'test.realtime.benchmark_breakout',
    name: 'Test Benchmark Breakout',
    category: 'TECHNICAL',
    version: '1.0.0',
    description: 'Buy when benchmark >= floor and target close >= threshold',
    evaluate: async (ctx) => {
      const benchSeries = ctx.attributes.get(
        contextSeriesKey(params.benchmarkCode, params.benchmarkPeriod),
      ) as readonly ProjectedStrategyBar[] | undefined;
      const benchClose =
        benchSeries?.[benchSeries.length - 1]?.ohlc.effective?.close ?? 0;
      if (benchClose < params.minBenchmarkClose) {
        return { action: 'NEUTRAL', reason: 'benchmark_below_floor' };
      }

      const evalPeriod =
        params.evalPeriodByCode[ctx.securityCode] ?? ctx.period;
      const ownSeries = ctx.attributes.get(
        contextSeriesKey(ctx.securityCode, evalPeriod),
      ) as readonly ProjectedStrategyBar[] | undefined;
      const close =
        ownSeries?.[ownSeries.length - 1]?.ohlc.effective?.close ?? 0;
      const threshold = params.buyThresholdsByCode[ctx.securityCode];
      if (threshold !== undefined && close >= threshold) {
        return { action: 'BUY', reason: 'benchmark_breakout_entry' };
      }
      return { action: 'NEUTRAL', reason: 'hold' };
    },
  };
  registry.register(plugin);
  return registry;
}

const BENCHMARK_GUARD_FLOW: DecisionFlowNode = {
  id: 'g_bench',
  name: 'benchmark breakout guard',
  type: 'GUARD',
  pluginId: 'test.realtime.benchmark_breakout',
  requiredAction: 'BUY',
  onPass: {
    id: 't_buy',
    type: 'TERMINAL',
    action: 'INHERIT',
    signalTag: 'BENCH_BUY',
  },
  onFail: {
    id: 't_abort',
    type: 'TERMINAL',
    action: 'ABORT',
  },
};

/** 通用 5m 高水位移动止损出场插件（用于双跑重启与乱序守卫测试）。 */
function createTrailing5mExitPlugin(options: {
  readonly id: string;
  readonly activationGain: number;
  readonly drawdownRatio: number;
  readonly lockoutRule?: RiskLockoutRule;
  readonly onEvaluated?: (info: {
    readonly securityCode: string;
    readonly effectiveMs: number;
    readonly peakLi: Li;
    readonly triggered: boolean;
  }) => void;
}): PositionExitPlugin {
  return {
    id: options.id,
    evaluateExit({ slice, position, prevState }) {
      if (position.lifecycleState !== 'OPENED' || position.logicalShares <= 0) {
        return {};
      }
      const bar = slice.barsBySecurity.get(position.securityCode);
      if (!bar || bar.period !== 5 || bar.isSuspended === true) {
        return prevState !== undefined ? { nextState: prevState } : {};
      }
      const anchorLi = position.entryAnchors?.signalAnchorPriceLi;
      if (anchorLi === undefined || anchorLi <= 0n) {
        return prevState !== undefined ? { nextState: prevState } : {};
      }
      const prevMerged = prevState?.mode === 'MERGED' ? prevState : undefined;
      const closeLi = yuanToLi(bar.close);
      const prevPeakLi = prevMerged?.highestCloseSinceEntryLi;
      const peakLi =
        prevPeakLi !== undefined && prevPeakLi > closeLi ? prevPeakLi : closeLi;

      // 简化 T+1 护栏：建仓自然日仅抬升峰值，不触发卖出
      const openedDay = position.openedAt?.toISOString().slice(0, 10);
      const curDay = slice.effectiveTime.toISOString().slice(0, 10);
      const nextState = {
        mode: 'MERGED' as const,
        highestCloseSinceEntryLi: peakLi,
      };
      if (openedDay !== undefined && curDay <= openedDay) {
        options.onEvaluated?.({
          securityCode: position.securityCode,
          effectiveMs: slice.effectiveTime.getTime(),
          peakLi,
          triggered: false,
        });
        return { nextState };
      }

      const peakGain = Number(peakLi - anchorLi) / Number(anchorLi);
      const drawdown = Number(peakLi - closeLi) / Number(peakLi);
      const triggered =
        peakGain >= options.activationGain && drawdown > options.drawdownRatio;

      options.onEvaluated?.({
        securityCode: position.securityCode,
        effectiveMs: slice.effectiveTime.getTime(),
        peakLi,
        triggered,
      });

      if (!triggered) {
        return { nextState };
      }

      return {
        nextState,
        overrideIntent: Object.freeze({
          strategyId: position.strategyId,
          securityCode: position.securityCode,
          effectiveTime: new Date(slice.effectiveTime.getTime()),
          source: 'RISK_EXIT',
          mode: 'EVENT',
          targetWeight: 0,
          priorityScore: 1_000_000,
          urgentRiskCut: true,
          originPluginId: options.id,
          reason: 'TRAILING_5M_EXIT',
        }),
        ...(options.lockoutRule !== undefined
          ? { lockoutRule: options.lockoutRule }
          : {}),
      };
    },
  };
}

/* ───────────────────────── 7 组硬验收测试套件 ───────────────────────── */

describe('RealtimePortfolioRuntime', () => {
  /* ─── 1. 实时流式 vs 离线回测 0 厘等价测试 ─── */
  it('1. achieves 0-li parity with runDecisionFlowPortfolioBacktest under shuffled cross-asset arrivals, external context, next_bar_open, T+1, trailing stop, and absent bar', async () => {
    const codeA = '600000.SH'; // 30m 决策 + 5m 巡检 + 移动止盈
    const codeB = '000001.SZ'; // 1440m 决策 + 5m 巡检 + 止损 + 缺席顺延
    const benchCode = '000300.SH'; // 纯外部上下文基准指数 (1440m)

    const initialCashLi = yuanToLi(100_000);
    const lockoutRule: RiskLockoutRule = {
      kind: 'SAME_DAY_ONLY',
      reason: 'same_day_exit_lockout',
    };

    // 构造 5 个交易日的多周期横截面数据集（Day0 预热，Day1..Day4 公开活跃）
    const bench1440: StrategyBar[] = [
      makeDailyBar(benchCode, '2026-01-05', 3550, 3600), // Day0 预热
      makeDailyBar(benchCode, '2026-01-06', 3600, 3620), // Day1 >= 3500
      makeDailyBar(benchCode, '2026-01-07', 3610, 3630), // Day2
      makeDailyBar(benchCode, '2026-01-08', 3620, 3400), // Day3 < 3500（阻断新开仓）
      makeDailyBar(benchCode, '2026-01-09', 3400, 3420), // Day4 < 3500
    ];

    const barsA30: StrategyBar[] = [
      // Day0 预热（close=10.5 虽高于阈值但处于预热期，严禁开仓）
      makeIntradayBar(codeA, 30, '2026-01-05', '15:00', 10.4, 10.5),
      // Day1: 10:00 触发 BUY -> next_bar_open 在 10:30 5m 开盘成交
      makeIntradayBar(codeA, 30, '2026-01-06', '10:00', 10.0, 10.2),
      makeIntradayBar(codeA, 30, '2026-01-06', '10:30', 10.3, 10.4),
      makeIntradayBar(codeA, 30, '2026-01-06', '14:00', 10.5, 11.0), // 抬升峰值 +7.8%
      makeIntradayBar(codeA, 30, '2026-01-06', '15:00', 10.6, 10.5), // Day1 T+1 冻结不出场
      // Day2: 10:00 回撤跌破移动止盈线（11.0 * 0.97 = 10.67）触发 VIRTUAL_EXIT，10:05 5m 开盘成交卖出
      makeIntradayBar(codeA, 30, '2026-01-07', '10:00', 10.5, 10.4),
      makeIntradayBar(codeA, 30, '2026-01-07', '15:00', 10.2, 10.1),
      // Day3 & Day4: 基准 < 3500 不再开仓
      makeIntradayBar(codeA, 30, '2026-01-08', '15:00', 10.1, 10.2),
      makeIntradayBar(codeA, 30, '2026-01-09', '10:00', 10.2, 10.2),
      makeIntradayBar(codeA, 30, '2026-01-09', '15:00', 10.2, 10.3),
    ];

    const barsA5: StrategyBar[] = [
      makeIntradayBar(codeA, 5, '2026-01-05', '15:00', 10.45, 10.5),
      makeIntradayBar(codeA, 5, '2026-01-06', '10:00', 10.1, 10.2),
      makeIntradayBar(codeA, 5, '2026-01-06', '10:30', 10.3, 10.35), // Strat A BUY 成交于 open=10.3
      makeIntradayBar(codeA, 5, '2026-01-06', '14:00', 10.9, 11.0),
      makeIntradayBar(codeA, 5, '2026-01-06', '15:00', 10.55, 10.5),
      makeIntradayBar(codeA, 5, '2026-01-07', '09:35', 10.5, 10.5),
      makeIntradayBar(codeA, 5, '2026-01-07', '10:00', 10.45, 10.4),
      makeIntradayBar(codeA, 5, '2026-01-07', '10:05', 10.35, 10.3), // Strat A SELL 成交于 open=10.35
      makeIntradayBar(codeA, 5, '2026-01-07', '15:00', 10.15, 10.1),
      makeIntradayBar(codeA, 5, '2026-01-08', '15:00', 10.15, 10.2),
      makeIntradayBar(codeA, 5, '2026-01-09', '09:35', 10.2, 10.2), // 此时 B 缺席，A 正常推进
      makeIntradayBar(codeA, 5, '2026-01-09', '10:00', 10.2, 10.2),
      makeIntradayBar(codeA, 5, '2026-01-09', '15:00', 10.25, 10.3),
    ];

    const barsB1440: StrategyBar[] = [
      makeDailyBar(codeB, '2026-01-05', 20.5, 20.6), // Day0 预热
      makeDailyBar(codeB, '2026-01-06', 20.0, 20.2), // Day1: >= 20.1 触发 BUY，挂起至 Day2 09:35 5m 成交
      makeDailyBar(codeB, '2026-01-07', 20.3, 19.0), // Day2: T+1 冻结不卖出
      makeDailyBar(codeB, '2026-01-08', 19.0, 18.7), // Day3: 跌破 -5% 止损线触发 VIRTUAL_EXIT，挂起至 Day4
      makeDailyBar(codeB, '2026-01-09', 18.6, 18.5), // Day4
    ];

    const barsB5: StrategyBar[] = [
      makeIntradayBar(codeB, 5, '2026-01-05', '15:00', 20.55, 20.6),
      makeIntradayBar(codeB, 5, '2026-01-06', '10:00', 20.0, 20.05),
      makeIntradayBar(codeB, 5, '2026-01-06', '10:30', 20.05, 20.1),
      makeIntradayBar(codeB, 5, '2026-01-06', '14:00', 20.1, 20.15),
      makeIntradayBar(codeB, 5, '2026-01-06', '15:00', 20.18, 20.2),
      makeIntradayBar(codeB, 5, '2026-01-07', '09:35', 20.3, 20.25), // Strat B BUY 成交于 open=20.3
      makeIntradayBar(codeB, 5, '2026-01-07', '10:00', 20.0, 19.8),
      makeIntradayBar(codeB, 5, '2026-01-07', '10:05', 19.7, 19.6),
      makeIntradayBar(codeB, 5, '2026-01-07', '15:00', 19.1, 19.0),
      makeIntradayBar(codeB, 5, '2026-01-08', '15:00', 18.8, 18.7),
      // 刻意缺失 Day4 09:35 的 B 5m Bar（模拟停牌/丢包缺席，卖单顺延至 10:00 复牌成交）
      makeIntradayBar(codeB, 5, '2026-01-09', '10:00', 18.6, 18.55), // Strat B 顺延卖单成交于 open=18.6
      makeIntradayBar(codeB, 5, '2026-01-09', '15:00', 18.52, 18.5),
    ];

    const barsBySecurityAndPeriod = new Map<string, readonly StrategyBar[]>([
      [seriesLookupKey(benchCode, 1440), bench1440],
      [seriesLookupKey(codeA, 30), barsA30],
      [seriesLookupKey(codeA, 5), barsA5],
      [seriesLookupKey(codeB, 1440), barsB1440],
      [seriesLookupKey(codeB, 5), barsB5],
    ]);

    const registryConfig = {
      benchmarkCode: benchCode,
      benchmarkPeriod: 1440,
      minBenchmarkClose: 3500,
      buyThresholdsByCode: { [codeA]: 10.15, [codeB]: 20.1 },
      evalPeriodByCode: { [codeA]: 30, [codeB]: 1440 },
    };

    const trailingRuleA = {
      kind: PRICE_LEVEL_RULE_KINDS.TRAILING,
      activationGain: 0.05,
      drawdownRatio: 0.03,
    } as const;
    const stopRuleB = {
      kind: PRICE_LEVEL_RULE_KINDS.STOP,
      lossRatio: -0.05,
    } as const;

    const publicFrom = new Date('2026-01-06T00:00:00.000+08:00');
    const offlineRegistry = createBenchmarkGatedRegistry(registryConfig);

    // 1A. 离线权威回测
    const offlineResult = await runDecisionFlowPortfolioBacktest({
      plans: [
        {
          strategyId: 'strat_a_30m',
          securityCode: codeA,
          flow: BENCHMARK_GUARD_FLOW,
          registry: offlineRegistry,
          evaluationPeriod: 30,
          requiredBarCount: 1,
          surveillancePeriods: [5],
          externalContextRequirements: [
            { securityCode: benchCode, period: 1440, minBars: 1 },
          ],
          exitRules: [trailingRuleA],
          enableExternalExit: false,
        },
        {
          strategyId: 'strat_b_1d',
          securityCode: codeB,
          flow: BENCHMARK_GUARD_FLOW,
          registry: offlineRegistry,
          evaluationPeriod: 1440,
          requiredBarCount: 1,
          surveillancePeriods: [5],
          externalContextRequirements: [
            { securityCode: benchCode, period: 1440, minBars: 1 },
          ],
          exitRules: [stopRuleB],
          enableExternalExit: false,
        },
      ],
      barsBySecurityAndPeriod,
      publicFrom,
      executionMode: 'next_bar_open',
      initialCashPerStrategyLi: initialCashLi,
      cashPoolMode: 'ISOLATED',
      slippageRatio: 0.0005,
      feeEnabled: true,
      lockoutRule,
      enableExternalContext: false,
    });

    // 确认离线回测覆盖了移动止盈、止损与顺延成交
    expect(offlineResult.fills).toHaveLength(4);
    expect(offlineResult.fills.some((f) => f.securityCode === benchCode)).toBe(
      false,
    );

    // 1B. 实时流式运行时（完全对等策略/券商/账本配置 + 乱序喂入 + 缺席 flushUpTo）
    const rtRegistry = createBenchmarkGatedRegistry(registryConfig);
    const alphaA = new DecisionFlowAlphaPlugin({
      strategyId: 'strat_a_30m',
      flow: BENCHMARK_GUARD_FLOW,
      registry: rtRegistry,
      evaluationPeriod: 30,
      requiredBarCount: 1,
      externalContextRequirements: [
        { securityCode: benchCode, period: 1440, minBars: 1 },
      ],
    });
    const alphaB = new DecisionFlowAlphaPlugin({
      strategyId: 'strat_b_1d',
      flow: BENCHMARK_GUARD_FLOW,
      registry: rtRegistry,
      evaluationPeriod: 1440,
      requiredBarCount: 1,
      externalContextRequirements: [
        { securityCode: benchCode, period: 1440, minBars: 1 },
      ],
    });
    const exitA = new PriceLevelPositionExitPlugin({
      rules: [trailingRuleA],
      executionMode: 'next_bar_open',
      enforceT1: true,
      lockoutRule,
      evaluationPeriod: 30,
    });
    const exitB = new PriceLevelPositionExitPlugin({
      rules: [stopRuleB],
      executionMode: 'next_bar_open',
      enforceT1: true,
      lockoutRule,
      evaluationPeriod: 1440,
    });

    const runtime = new RealtimePortfolioRuntime({
      tradableSecurityCodes: [codeA, codeB],
      externalContextTargets: [
        { securityCode: benchCode, period: 1440, windowBudget: 120 },
      ],
      decisionPeriods: [30, 1440],
      exitSurveillancePeriods: [5],
      strategies: [
        {
          strategyId: 'strat_a_30m',
          schedule: {
            strategyId: 'strat_a_30m',
            decisionTicks: ['BAR_CLOSE_30M'],
            exitTicks: ['BAR_CLOSE_30M', 'BAR_CLOSE_5M'],
          },
          universeCodes: [codeA],
          timeSeriesPlugins: [{ plugin: alphaA }],
          optimizer: new PassThroughEventOptimizer(),
          exitPlugins: [exitA],
          exitLockoutRule: lockoutRule,
        },
        {
          strategyId: 'strat_b_1d',
          schedule: {
            strategyId: 'strat_b_1d',
            decisionTicks: ['MARKET_CLOSE_1500'],
            exitTicks: ['MARKET_CLOSE_1500', 'BAR_CLOSE_5M'],
          },
          universeCodes: [codeB],
          timeSeriesPlugins: [{ plugin: alphaB }],
          optimizer: new PassThroughEventOptimizer(),
          exitPlugins: [exitB],
          exitLockoutRule: lockoutRule,
        },
      ],
      ledgerOptions: {
        cashPoolMode: 'ISOLATED',
        initialCashByStrategyLi: new Map<StrategyId, Li>([
          ['strat_a_30m', initialCashLi],
          ['strat_b_1d', initialCashLi],
        ]),
      },
      arbiter: createIsolatedArbiter(),
      rebalancer: new AllInSingleAssetSizer({
        bufferRatio: 0.95,
        lotSize: 100,
        allowPyramiding: false,
      }),
      broker: new MultiAssetBroker({
        executionMode: 'next_bar_open',
        slippageRatio: 0.0005,
        lotSize: 100,
        feeEnabled: true,
      }),
      executionMode: 'next_bar_open',
    });

    const allEvents = [
      ...bench1440,
      ...barsA30,
      ...barsA5,
      ...barsB1440,
      ...barsB5,
    ].map((bar) => toEvent(bar));

    const activeFromEffectiveMs = publicFrom.getTime();
    const prewarmEvents = allEvents.filter(
      (ev) => ev.effectiveMs < activeFromEffectiveMs,
    );
    const activeEvents = allEvents.filter(
      (ev) => ev.effectiveMs >= activeFromEffectiveMs,
    );

    // 预热段水合（严禁产生交易）
    const hydrationSummary = await runtime.hydrate({
      events: prewarmEvents,
      activeFromEffectiveMs,
    });
    expect(hydrationSummary.prewarmEventCount).toBe(prewarmEvents.length);
    expect(hydrationSummary.activeEventCount).toBe(0);
    expect(hydrationSummary.fillCount).toBe(0);

    // 按 effectiveMs 分组并在同刻内故意倒序/乱序喂入（1440m/30m 先于 5m，外部基准最后到达）
    const byEffectiveMs = new Map<number, RealtimeBarEvent[]>();
    for (const ev of activeEvents) {
      const list = byEffectiveMs.get(ev.effectiveMs) ?? [];
      list.push(ev);
      byEffectiveMs.set(ev.effectiveMs, list);
    }
    const sortedTimestamps = [...byEffectiveMs.keys()].sort((a, b) => a - b);

    for (const ts of sortedTimestamps) {
      const batch = [...byEffectiveMs.get(ts)!].sort((a, b) => {
        // 故意倒序：外部基准最后、大周期先于小周期、B 先于 A
        const aIsBench = a.securityCode === benchCode ? 1 : 0;
        const bIsBench = b.securityCode === benchCode ? 1 : 0;
        if (aIsBench !== bIsBench) return aIsBench - bIsBench;
        if (a.period !== b.period) return b.period - a.period;
        return b.securityCode.localeCompare(a.securityCode);
      });

      for (const ev of batch) {
        const res = await runtime.ingestBar(ev);
        expect(res.status).not.toBe('out_of_order');
        expect(res.status).not.toBe('duplicate');
      }

      // 若该刻有缺席标的（如 Day4 09:35 B 停牌缺席），通过超时 flushUpTo 推进
      if (runtime.getRuntimeStats().pendingBucketCount > 0) {
        await runtime.flushUpTo(ts);
      }
    }

    // 断言外部纯上下文标的零交易指令/成交/持仓
    const rtFills = runtime.getAllFills();
    const rtRejections = runtime.getAllRejections();
    const rtLedger = runtime.getLedgerSnapshot();
    expect(rtFills.some((f) => f.securityCode === benchCode)).toBe(false);
    expect(rtRejections.some((r) => r.order.securityCode === benchCode)).toBe(
      false,
    );
    expect(rtLedger.physicalPositions.has(benchCode)).toBe(false);

    // 核心断言：全部成交、拒单、逐日 NAV、最终账本 100% 0 厘等价
    expect(normalizeFillsForParity(rtFills)).toEqual(
      normalizeFillsForParity(offlineResult.fills),
    );
    expect(normalizeRejectionsForParity(rtRejections)).toEqual(
      normalizeRejectionsForParity(offlineResult.rejections),
    );
    expect(normalizeDailyNavForParity(runtime.getDailyNav())).toEqual(
      normalizeDailyNavForParity(offlineResult.dailyNav),
    );
    expect(normalizeLedgerForParity(rtLedger)).toEqual(
      normalizeLedgerForParity(offlineResult.finalLedgerSnapshot),
    );
  });

  /* ─── 2. 「连续跑 vs 盘中销毁重建水合」双跑 0 厘等价测试 ─── */
  it('2. achieves 0-li parity between continuous run and crash-destroy-hydrate rebuild at worst-case cutpoint with raised 5m trailing peak, pendingNextBarBatch, active lockout, and deferred sell', async () => {
    const codeTrail = '600000.SH'; // 持仓 + 5m 移动止损高水位已抬升至 12.00
    const codeLock = '000001.SZ'; // 触发风控出场并持有 COOLDOWN_TRADING_DAYS(2) 活跃冷却锁
    const codePending = '600519.SH'; // 切点当下触发 BUY，挂起在 pendingNextBarBatch
    const codeDefer = '300750.SZ'; // 切点前触发止损卖出后停牌缺席，挂起在 broker deferredSellByKey

    const allCodes = [codeTrail, codeLock, codePending, codeDefer] as const;
    const activeFromEffectiveMs = new Date(
      '2026-02-02T00:00:00.000+08:00',
    ).getTime();
    const cutpointEffectiveMs = availabilityKey({
      period: 30,
      timestamp: new Date('2026-02-03T10:30:00.000+08:00'),
    }).getTime();

    const buildRuntime = (): RealtimePortfolioRuntime => {
      const makeEntryPlugin = (
        id: string,
        predicate: (close: number, barTimeIso: string) => boolean,
      ): FactorPlugin => ({
        id,
        name: id,
        category: 'TECHNICAL',
        version: '1.0.0',
        description: 'Deterministic entry trigger for restart parity test',
        evaluate: async (ctx) => {
          const series = ctx.attributes.get(
            contextSeriesKey(ctx.securityCode, 30),
          ) as readonly ProjectedStrategyBar[] | undefined;
          const tail = series?.[series.length - 1];
          const close = tail?.ohlc.effective?.close ?? 0;
          const iso = tail?.rawBar.timestamp.toISOString() ?? '';
          if (predicate(close, iso)) {
            return { action: 'BUY', reason: 'test_signal_buy' };
          }
          return { action: 'NEUTRAL', reason: 'hold' };
        },
      });

      const trailingExitA = createTrailing5mExitPlugin({
        id: 'test.exit.trail_5m_a',
        activationGain: 0.1, // +10% 激活
        drawdownRatio: 0.03, // 从峰值回撤 > 3% 出场
      });
      const stopExitB = createTrailing5mExitPlugin({
        id: 'test.exit.lock_5m_b',
        activationGain: 0.01,
        drawdownRatio: 0.02,
        lockoutRule: {
          kind: 'COOLDOWN_TRADING_DAYS',
          tradingDays: 2,
          reason: 'post_exit_2d_cooldown',
        },
      });
      const stopExitD = createTrailing5mExitPlugin({
        id: 'test.exit.defer_5m_d',
        activationGain: 0.01,
        drawdownRatio: 0.02,
      });

      const initialCash = yuanToLi(100_000);
      const strategies: RegisteredStrategyConfig[] = [
        {
          strategyId: 'strat_trail',
          schedule: {
            strategyId: 'strat_trail',
            decisionTicks: ['BAR_CLOSE_30M'],
            exitTicks: ['BAR_CLOSE_5M'],
          },
          universeCodes: [codeTrail],
          timeSeriesPlugins: [
            {
              plugin: makeEntryPlugin(
                'p_trail',
                (close) => close >= 10.0 && close <= 10.2,
              ),
            },
          ],
          optimizer: new PassThroughEventOptimizer(),
          exitPlugins: [trailingExitA],
        },
        {
          strategyId: 'strat_lock',
          schedule: {
            strategyId: 'strat_lock',
            decisionTicks: ['BAR_CLOSE_30M'],
            exitTicks: ['BAR_CLOSE_5M'],
          },
          universeCodes: [codeLock],
          timeSeriesPlugins: [
            {
              // 持续发出买入信号：若冷却锁重建成功，Day2/Day3 买入必须被拦截，Day5 冷却满期才允许再买
              plugin: makeEntryPlugin('p_lock', (close) => close >= 19.0),
            },
          ],
          optimizer: new PassThroughEventOptimizer(),
          exitPlugins: [stopExitB],
          exitLockoutRule: {
            kind: 'COOLDOWN_TRADING_DAYS',
            tradingDays: 2,
            reason: 'post_exit_2d_cooldown',
          },
        },
        {
          strategyId: 'strat_pending',
          schedule: {
            strategyId: 'strat_pending',
            decisionTicks: ['BAR_CLOSE_30M'],
            exitTicks: ['BAR_CLOSE_5M'],
          },
          universeCodes: [codePending],
          timeSeriesPlugins: [
            {
              // 仅在切点 Day2 10:30 close=50.5 触发买入，落入 pendingNextBarBatch
              plugin: makeEntryPlugin(
                'p_pending',
                (close) => close >= 50.4 && close <= 50.6,
              ),
            },
          ],
          optimizer: new PassThroughEventOptimizer(),
        },
        {
          strategyId: 'strat_defer',
          schedule: {
            strategyId: 'strat_defer',
            decisionTicks: ['BAR_CLOSE_30M'],
            exitTicks: ['BAR_CLOSE_5M'],
          },
          universeCodes: [codeDefer],
          timeSeriesPlugins: [
            {
              plugin: makeEntryPlugin(
                'p_defer',
                (close) => close >= 30.0 && close <= 30.2,
              ),
            },
          ],
          optimizer: new PassThroughEventOptimizer(),
          exitPlugins: [stopExitD],
        },
      ];

      return new RealtimePortfolioRuntime({
        tradableSecurityCodes: allCodes,
        decisionPeriods: [30],
        exitSurveillancePeriods: [5],
        strategies,
        ledgerOptions: {
          cashPoolMode: 'ISOLATED',
          initialCashByStrategyLi: new Map<StrategyId, Li>([
            ['strat_trail', initialCash],
            ['strat_lock', initialCash],
            ['strat_pending', initialCash],
            ['strat_defer', initialCash],
          ]),
        },
        arbiter: createIsolatedArbiter(),
        rebalancer: new AllInSingleAssetSizer({
          bufferRatio: 0.95,
          lotSize: 100,
          allowPyramiding: false,
        }),
        broker: new MultiAssetBroker({
          executionMode: 'next_bar_open',
          slippageRatio: 0.0005,
          lotSize: 100,
          feeEnabled: true,
        }),
        executionMode: 'next_bar_open',
      });
    };

    // 构造全量事件流：Day0(2026-01-30 预热) + Day1(02-02) + Day2(02-03 含切点 10:30) + Day3(02-04) + Day4(02-05)
    const timelineEvents: RealtimeBarEvent[] = [];
    const pushSlot = (
      day: string,
      hhmm: string,
      period: number,
      prices: Partial<
        Record<
          (typeof allCodes)[number],
          {
            readonly open: number;
            readonly close: number;
            readonly suspended?: boolean;
          }
        >
      >,
    ) => {
      for (const code of allCodes) {
        const spec = prices[code];
        if (!spec) continue;
        timelineEvents.push(
          toEvent(
            makeIntradayBar(code, period, day, hhmm, spec.open, spec.close, {
              ...(spec.suspended ? { isSuspended: true } : {}),
            }),
          ),
        );
      }
    };

    // Day0 预热（极端价格会命中买入阈值，严禁产生预热成交）
    pushSlot('2026-01-30', '15:00', 5, {
      [codeTrail]: { open: 10.1, close: 10.1 },
      [codeLock]: { open: 20.0, close: 20.0 },
      [codePending]: { open: 50.5, close: 50.5 },
      [codeDefer]: { open: 30.1, close: 30.1 },
    });
    pushSlot('2026-01-30', '15:00', 30, {
      [codeTrail]: { open: 10.1, close: 10.1 },
      [codeLock]: { open: 20.0, close: 20.0 },
      [codePending]: { open: 50.5, close: 50.5 },
      [codeDefer]: { open: 30.1, close: 30.1 },
    });

    // Day1 (2026-02-02): 10:00 30m 触发 trail / lock / defer 买入，10:05 5m 成交；下午抬升 lock & defer 峰值
    pushSlot('2026-02-02', '10:00', 5, {
      [codeTrail]: { open: 10.0, close: 10.1 },
      [codeLock]: { open: 20.0, close: 20.0 },
      [codePending]: { open: 49.0, close: 49.0 },
      [codeDefer]: { open: 30.0, close: 30.1 },
    });
    pushSlot('2026-02-02', '10:00', 30, {
      [codeTrail]: { open: 10.0, close: 10.1 },
      [codeLock]: { open: 20.0, close: 20.0 },
      [codePending]: { open: 49.0, close: 49.0 },
      [codeDefer]: { open: 30.0, close: 30.1 },
    });
    pushSlot('2026-02-02', '10:05', 5, {
      [codeTrail]: { open: 10.0, close: 10.2 }, // BUY 成交 @ 10.0
      [codeLock]: { open: 20.0, close: 21.0 }, // BUY 成交 @ 20.0，同日抬高峰值至 21.0
      [codePending]: { open: 49.0, close: 49.0 },
      [codeDefer]: { open: 30.0, close: 31.5 }, // BUY 成交 @ 30.0，同日抬高峰值至 31.5
    });
    pushSlot('2026-02-02', '15:00', 5, {
      [codeTrail]: { open: 10.2, close: 10.4 },
      [codeLock]: { open: 21.0, close: 21.0 },
      [codePending]: { open: 49.0, close: 49.0 },
      [codeDefer]: { open: 31.5, close: 31.5 },
    });

    // Day2 (2026-02-03) 切点前：
    // 09:35 5m: trail 拉升至 12.00（+20%，抬升移动止损高水位至 12.00！）；lock & defer 回撤超 2% 触发止损！
    pushSlot('2026-02-03', '09:35', 5, {
      [codeTrail]: { open: 11.8, close: 12.0 },
      [codeLock]: { open: 20.2, close: 20.1 }, // 回撤 (21.0-20.1)/21.0 = 4.28% -> 出场 + 2日冷却锁
      [codePending]: { open: 49.5, close: 49.5 },
      [codeDefer]: { open: 30.6, close: 30.5 }, // 回撤 (31.5-30.5)/31.5 = 3.17% -> 出场挂起
    });
    // 09:40 5m: lock 卖出成交（并锁定冷却）；defer 停牌（isSuspended=true）导致卖单顺延至 broker.deferredSellByKey！
    pushSlot('2026-02-03', '09:40', 5, {
      [codeTrail]: { open: 11.9, close: 11.9 },
      [codeLock]: { open: 20.0, close: 20.0 }, // SELL 成交 @ 20.0
      [codePending]: { open: 49.8, close: 49.8 },
      [codeDefer]: { open: 30.5, close: 30.5, suspended: true }, // SELL_DEFERRED_SUSPENDED
    });
    // 10:30 5m + 30m（最恶劣切点！）：
    // - trail 持仓高水位 12.00（当前 11.80 尚未触发回撤 3%）
    // - lock 冷却锁仍生效（即使 30m 发出 BUY 也被拦截）
    // - pending 在 10:30 30m 发出 BUY（落入 pendingNextBarBatch！）
    // - defer 仍停牌，卖单滞留 deferredSellByKey
    pushSlot('2026-02-03', '10:30', 5, {
      [codeTrail]: { open: 11.85, close: 11.8 },
      [codeLock]: { open: 20.1, close: 20.1 },
      [codePending]: { open: 50.4, close: 50.5 },
      [codeDefer]: { open: 30.5, close: 30.5, suspended: true },
    });
    pushSlot('2026-02-03', '10:30', 30, {
      [codeTrail]: { open: 11.85, close: 11.8 },
      [codeLock]: { open: 20.1, close: 20.1 }, // 被 2 日冷却锁阻断
      [codePending]: { open: 50.4, close: 50.5 }, // 触发 BUY，挂入 pendingNextBarBatch！
      [codeDefer]: { open: 30.5, close: 30.5, suspended: true },
    });

    // ─── 切点之后（Day2 10:35 .. Day5）───
    // 10:35 5m:
    // - pending 的 pendingNextBarBatch 买入成交 @ 50.6
    // - trail 跌至 11.50（从重建的高水位 12.00 回撤 4.17% > 3%，若高水位丢失则不会触发！）-> 触发移动止损
    // - defer 复牌！滞留的 deferredSell 自动成交 @ 30.4！
    pushSlot('2026-02-03', '10:35', 5, {
      [codeTrail]: { open: 11.6, close: 11.5 }, // 依赖重启前 12.00 峰值才能触发！
      [codeLock]: { open: 20.2, close: 20.2 },
      [codePending]: { open: 50.6, close: 50.7 }, // pendingNextBarBatch BUY 成交 @ 50.6
      [codeDefer]: { open: 30.4, close: 30.3 }, // 复牌，deferredSell SELL 成交 @ 30.4
    });
    // 10:40 5m: trail 的移动止损卖单成交 @ 11.45
    pushSlot('2026-02-03', '10:40', 5, {
      [codeTrail]: { open: 11.45, close: 11.4 }, // SELL 成交 @ 11.45
      [codeLock]: { open: 20.2, close: 20.2 },
      [codePending]: { open: 50.7, close: 50.8 },
      [codeDefer]: { open: 30.3, close: 30.3 },
    });
    // Day3 (2026-02-04): lock 第 1 个冷却交易日，买入仍必须被阻断
    pushSlot('2026-02-04', '10:00', 5, {
      [codeTrail]: { open: 11.4, close: 11.4 },
      [codeLock]: { open: 20.5, close: 20.5 },
      [codePending]: { open: 51.0, close: 51.2 },
      [codeDefer]: { open: 30.3, close: 30.3 },
    });
    pushSlot('2026-02-04', '10:00', 30, {
      [codeTrail]: { open: 11.4, close: 11.4 },
      [codeLock]: { open: 20.5, close: 20.5 },
      [codePending]: { open: 51.0, close: 51.2 },
      [codeDefer]: { open: 30.3, close: 30.3 },
    });
    // Day4 (2026-02-05): lock 第 2 个冷却交易日，买入仍必须被阻断
    pushSlot('2026-02-05', '10:00', 5, {
      [codeTrail]: { open: 11.4, close: 11.4 },
      [codeLock]: { open: 20.6, close: 20.6 },
      [codePending]: { open: 51.2, close: 51.3 },
      [codeDefer]: { open: 30.3, close: 30.3 },
    });
    pushSlot('2026-02-05', '10:00', 30, {
      [codeTrail]: { open: 11.4, close: 11.4 },
      [codeLock]: { open: 20.6, close: 20.6 },
      [codePending]: { open: 51.2, close: 51.3 },
      [codeDefer]: { open: 30.3, close: 30.3 },
    });
    // Day5 (2026-02-06): 第 3 个新交易日冷却解锁，lock 重新买入并在 10:05 成交
    pushSlot('2026-02-06', '10:00', 5, {
      [codeTrail]: { open: 11.4, close: 11.4 },
      [codeLock]: { open: 20.8, close: 20.8 },
      [codePending]: { open: 51.3, close: 51.5 },
      [codeDefer]: { open: 30.3, close: 30.3 },
    });
    pushSlot('2026-02-06', '10:00', 30, {
      [codeTrail]: { open: 11.4, close: 11.4 },
      [codeLock]: { open: 20.8, close: 20.8 }, // 冷却期满，重新触发 BUY
      [codePending]: { open: 51.3, close: 51.5 },
      [codeDefer]: { open: 30.3, close: 30.3 },
    });
    pushSlot('2026-02-06', '10:05', 5, {
      [codeTrail]: { open: 11.4, close: 11.4 },
      [codeLock]: { open: 20.9, close: 20.95 }, // 重新 BUY 成交 @ 20.9
      [codePending]: { open: 51.5, close: 51.6 },
      [codeDefer]: { open: 30.3, close: 30.3 },
    });

    const prewarmOnly = timelineEvents.filter(
      (ev) => ev.effectiveMs < activeFromEffectiveMs,
    );
    const activeAll = timelineEvents.filter(
      (ev) => ev.effectiveMs >= activeFromEffectiveMs,
    );
    const historyUpToCutpoint = timelineEvents.filter(
      (ev) => ev.effectiveMs <= cutpointEffectiveMs,
    );
    const activeUpToCutpoint = activeAll.filter(
      (ev) => ev.effectiveMs <= cutpointEffectiveMs,
    );
    const activeAfterCutpoint = activeAll.filter(
      (ev) => ev.effectiveMs > cutpointEffectiveMs,
    );

    // 跑法 A：单实例从头连续跑到尾
    const runA = buildRuntime();
    const sumA = await runA.hydrate({
      events: prewarmOnly,
      activeFromEffectiveMs,
    });
    expect(sumA.fillCount).toBe(0);
    for (const ev of activeAll) {
      await runA.ingestBar(ev);
    }

    // 跑法 B：实例 1 跑到最恶劣切点验证全部活跃状态并销毁 -> 新建实例 2 无损水合 -> 边界重放 2 条重复 Bar -> 跑到尾
    const runB1 = buildRuntime();
    await runB1.hydrate({ events: prewarmOnly, activeFromEffectiveMs });
    for (const ev of activeUpToCutpoint) {
      await runB1.ingestBar(ev);
    }
    const statsAtCutpoint = runB1.getRuntimeStats();
    expect(statsAtCutpoint.hasPendingNextBarBatch).toBe(true);
    expect(statsAtCutpoint.activeLockoutCount).toBeGreaterThanOrEqual(1);
    expect(statsAtCutpoint.deferredSellCount).toBeGreaterThanOrEqual(1);
    expect(
      runB1.getLedgerSnapshot().physicalPositions.get(codeTrail)?.totalShares,
    ).toBeGreaterThan(0);

    // 销毁实例 1，重建全新实例 2，仅用切点前历史事件执行两段式水合
    const runB2 = buildRuntime();
    const hydrateB2 = await runB2.hydrate({
      events: historyUpToCutpoint,
      activeFromEffectiveMs,
    });
    expect(hydrateB2.prewarmEventCount).toBe(prewarmOnly.length);
    expect(hydrateB2.activeEventCount).toBe(activeUpToCutpoint.length);
    expect(hydrateB2.lastCommittedEffectiveMs).toBe(cutpointEffectiveMs);
    expect(hydrateB2.hasPendingNextBarBatch).toBe(true);
    expect(hydrateB2.activeLockoutCount).toBeGreaterThanOrEqual(1);
    expect(runB2.getRuntimeStats().deferredSellCount).toBeGreaterThanOrEqual(1);

    // 边界刻意重放 2 条重复 Bar 验证无缝幂等去重
    const boundaryDup1 = activeUpToCutpoint[activeUpToCutpoint.length - 1];
    const boundaryDup2 = activeUpToCutpoint[activeUpToCutpoint.length - 2];
    const dupRes1 = await runB2.ingestBar(boundaryDup1);
    const dupRes2 = await runB2.ingestBar(boundaryDup2);
    expect(dupRes1.status).toBe('duplicate');
    expect(dupRes1.steps).toHaveLength(0);
    expect(dupRes2.status).toBe('duplicate');
    expect(dupRes2.steps).toHaveLength(0);
    expect(runB2.getRuntimeStats().duplicateCount).toBe(2);

    // 切点后实时流继续喂入
    for (const ev of activeAfterCutpoint) {
      const res = await runB2.ingestBar(ev);
      expect(res.status).not.toBe('out_of_order');
      expect(res.status).not.toBe('duplicate');
    }

    // 确认切点后关键事件均真实发生（非空跑）：
    const fillsA = runA.getAllFills();
    const fillsB = runB2.getAllFills();
    // 1) pendingNextBarBatch 在切点后 10:35 买入成交
    expect(
      fillsB.some((f) => f.securityCode === codePending && f.side === 'BUY'),
    ).toBe(true);
    // 2) trail 依赖重建高水位 12.00 在切点后触发移动止损卖出成交
    expect(
      fillsB.some((f) => f.securityCode === codeTrail && f.side === 'SELL'),
    ).toBe(true);
    // 3) defer 顺延卖单在切点后复牌成交
    expect(
      fillsB.some((f) => f.securityCode === codeDefer && f.side === 'SELL'),
    ).toBe(true);
    // 4) lock 冷却锁在 Day2..Day4 阻断、Day5 解锁后重新成交（共 2 次 BUY + 1 次 SELL）
    expect(
      fillsB.filter((f) => f.securityCode === codeLock && f.side === 'BUY'),
    ).toHaveLength(2);

    // 终极 0 厘等价断言（含切点后每笔成交、拒单、逐日 NAV 与最终双层账本）
    expect(normalizeFillsForParity(fillsB)).toEqual(
      normalizeFillsForParity(fillsA),
    );
    expect(normalizeRejectionsForParity(runB2.getAllRejections())).toEqual(
      normalizeRejectionsForParity(runA.getAllRejections()),
    );
    expect(normalizeDailyNavForParity(runB2.getDailyNav())).toEqual(
      normalizeDailyNavForParity(runA.getDailyNav()),
    );
    expect(normalizeLedgerForParity(runB2.getLedgerSnapshot())).toEqual(
      normalizeLedgerForParity(runA.getLedgerSnapshot()),
    );
  });

  /* ─── 3. 两段式水合 activeFromEffectiveMs 预热隔离测试 ─── */
  it('3. isolates prewarm bars before activeFromEffectiveMs via onPrewarmBar with zero prewarm fills and full window readiness on first active bar', async () => {
    const code = '600000.SH';
    const registry = new InMemoryFactorPluginRegistry();
    const observedWindowLengths: number[] = [];

    const windowAwarePlugin: FactorPlugin = {
      id: 'test.prewarm.window_check',
      name: 'Prewarm Window Check',
      category: 'TECHNICAL',
      version: '1.0.0',
      description: 'Buys whenever close >= 50 and records window length',
      evaluate: async (ctx) => {
        const series = ctx.attributes.get(contextSeriesKey(code, 1440)) as
          | readonly ProjectedStrategyBar[]
          | undefined;
        observedWindowLengths.push(series?.length ?? 0);
        const close = series?.[series.length - 1]?.ohlc.effective?.close ?? 0;
        return close >= 50
          ? { action: 'BUY', reason: 'extreme_price_buy' }
          : { action: 'NEUTRAL', reason: 'hold' };
      },
    };
    registry.register(windowAwarePlugin);

    const flow: DecisionFlowNode = {
      id: 'g1',
      name: 'extreme buy',
      type: 'GUARD',
      pluginId: 'test.prewarm.window_check',
      requiredAction: 'BUY',
      onPass: {
        id: 't1',
        type: 'TERMINAL',
        action: 'INHERIT',
        signalTag: 'EXTREME_BUY',
      },
      onFail: { id: 't0', type: 'TERMINAL', action: 'ABORT' },
    };

    const capturedSignals: unknown[] = [];
    const alphaPlugin = new DecisionFlowAlphaPlugin({
      strategyId: 'strat_prewarm',
      flow,
      registry,
      evaluationPeriod: 1440,
      requiredBarCount: 3,
      onSignal: (sig) => capturedSignals.push(sig),
    });

    const prewarmHookEvents: RealtimeBarEvent[] = [];
    const runtime = new RealtimePortfolioRuntime({
      tradableSecurityCodes: [code],
      decisionPeriods: [1440],
      strategies: [
        {
          strategyId: 'strat_prewarm',
          schedule: {
            strategyId: 'strat_prewarm',
            decisionTicks: ['MARKET_CLOSE_1500'],
            exitTicks: [],
          },
          universeCodes: [code],
          timeSeriesPlugins: [{ plugin: alphaPlugin }],
          optimizer: new PassThroughEventOptimizer(),
        },
      ],
      ledgerOptions: {
        cashPoolMode: 'ISOLATED',
        initialCashByStrategyLi: new Map([
          ['strat_prewarm', yuanToLi(100_000)],
        ]),
      },
      rebalancer: new AllInSingleAssetSizer({
        bufferRatio: 0.95,
        lotSize: 100,
        allowPyramiding: false,
      }),
      broker: new MultiAssetBroker({
        executionMode: 'next_bar_open',
        slippageRatio: 0,
        lotSize: 100,
        feeEnabled: true,
      }),
      executionMode: 'next_bar_open',
      onPrewarmBar: (ev) => {
        prewarmHookEvents.push(ev);
      },
    });

    // 3 根极端高价（close=999）预热 Bar，倒序传入测试排序 + 预热隔离
    const p1 = toEvent(makeDailyBar(code, '2026-03-02', 990, 999));
    const p2 = toEvent(makeDailyBar(code, '2026-03-03', 990, 999));
    const p3 = toEvent(makeDailyBar(code, '2026-03-04', 990, 999));
    const activeFromEffectiveMs = new Date(
      '2026-03-05T00:00:00.000+08:00',
    ).getTime();

    const summary = await runtime.hydrate({
      events: [p3, p1, p2],
      activeFromEffectiveMs,
    });

    expect(summary.prewarmEventCount).toBe(3);
    expect(summary.activeEventCount).toBe(0);
    expect(summary.stepCount).toBe(0);
    expect(summary.fillCount).toBe(0);
    expect(summary.lastCommittedEffectiveMs).toBeNull();
    expect(summary.ledgerSnapshot.totalPhysicalCashLi).toBe(yuanToLi(100_000));
    expect(capturedSignals).toHaveLength(0);
    expect(prewarmHookEvents.map((e) => e.barTimestampMs)).toEqual([
      p1.barTimestampMs,
      p2.barTimestampMs,
      p3.barTimestampMs,
    ]);

    // 重复调用 hydrate() 必须 fail-fast 抛错
    await expect(
      runtime.hydrate({ events: [], activeFromEffectiveMs }),
    ).rejects.toThrow(InvalidPortfolioEngineConfigError);

    // 活跃段首根 Bar 即携带完整预热滑窗（长度 4 >= requiredBarCount 3），立即触发 BUY
    const a1 = toEvent(makeDailyBar(code, '2026-03-05', 55, 60));
    const a2 = toEvent(makeDailyBar(code, '2026-03-06', 61, 62));

    const res1 = await runtime.ingestBar(a1);
    expect(res1.status).toBe('committed');
    expect(res1.steps).toHaveLength(1);
    expect(capturedSignals).toHaveLength(1);
    expect(observedWindowLengths[observedWindowLengths.length - 1]).toBe(4);
    expect(runtime.getRuntimeStats().hasPendingNextBarBatch).toBe(true);

    const res2 = await runtime.ingestBar(a2);
    expect(res2.status).toBe('committed');
    expect(runtime.getAllFills()).toHaveLength(1);
    expect(runtime.getAllFills()[0].priceLi).toBe(yuanToLi(61));

    // 实时消费后再调用 hydrate() 也必须 fail-fast 抛错
    const runtimeAfterIngest = new RealtimePortfolioRuntime({
      tradableSecurityCodes: [code],
      decisionPeriods: [1440],
      strategies: [
        {
          strategyId: 's_late_hydrate',
          schedule: {
            strategyId: 's_late_hydrate',
            decisionTicks: ['MARKET_CLOSE_1500'],
            exitTicks: [],
          },
          universeCodes: [code],
          optimizer: new PassThroughEventOptimizer(),
        },
      ],
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
      },
    });
    await runtimeAfterIngest.ingestBar(a1);
    await expect(runtimeAfterIngest.hydrate({ events: [] })).rejects.toThrow(
      InvalidPortfolioEngineConfigError,
    );
  });

  /* ─── 4. 同时间戳 5m + 30m 与 5m + 1440m 释放顺序与 next_bar_open 语义测试 ─── */
  it('4. enforces BAR_CLOSE_5M before BAR_CLOSE_30M and MARKET_CLOSE_1500 at identical effectiveMs with exact next_bar_open semantics', async () => {
    const code = '600000.SH';

    const makeBuyOnceAnd5mStopRuntime = (
      decisionPeriod: 30 | 1440,
      stopCloseThreshold: number,
    ): {
      readonly runtime: RealtimePortfolioRuntime;
      readonly tickOrder: string[];
    } => {
      const tickOrder: string[] = [];
      const evalTickKind =
        decisionPeriod === 1440 ? 'MARKET_CLOSE_1500' : 'BAR_CLOSE_30M';

      const buyPlugin: FactorPlugin = {
        id: 'test.order.buy_once',
        name: 'Buy Once',
        category: 'TECHNICAL',
        version: '1.0.0',
        description: 'Buys on Day1 open price',
        evaluate: async (ctx) => {
          const series = ctx.attributes.get(
            contextSeriesKey(code, decisionPeriod),
          ) as readonly ProjectedStrategyBar[] | undefined;
          const tail = series?.[series.length - 1];
          if (tail && tail.tradingDay === '2026-04-01') {
            return { action: 'BUY', reason: 'day1_buy' };
          }
          return { action: 'NEUTRAL', reason: 'hold' };
        },
      };

      const stop5mPlugin: PositionExitPlugin = {
        id: 'test.order.stop_5m',
        evaluateExit({ slice, position }) {
          if (position.lifecycleState !== 'OPENED') return {};
          const bar = slice.barsBySecurity.get(code);
          if (!bar || bar.period !== 5) return {};
          if (bar.close <= stopCloseThreshold) {
            return {
              overrideIntent: Object.freeze({
                strategyId: position.strategyId,
                securityCode: code,
                effectiveTime: new Date(slice.effectiveTime.getTime()),
                source: 'RISK_EXIT',
                mode: 'EVENT',
                targetWeight: 0,
                priorityScore: 1_000_000,
                urgentRiskCut: true,
                originPluginId: 'test.order.stop_5m',
                reason: 'STOP_5M_HIT',
              }),
            };
          }
          return {};
        },
      };

      const orderObserver: ContextBlackboardEvaluator = {
        id: 'test.order.observer',
        evaluate(_bb, slice) {
          tickOrder.push(`${slice.effectiveTime.getTime()}:${slice.tickKind}`);
        },
      };

      const runtime = new RealtimePortfolioRuntime({
        tradableSecurityCodes: [code],
        decisionPeriods: [decisionPeriod],
        exitSurveillancePeriods: [5],
        contextEvaluators: [orderObserver],
        strategies: [
          {
            strategyId: 'strat_order',
            schedule: {
              strategyId: 'strat_order',
              decisionTicks: [evalTickKind],
              exitTicks: ['BAR_CLOSE_5M'],
            },
            universeCodes: [code],
            timeSeriesPlugins: [{ plugin: buyPlugin }],
            optimizer: new PassThroughEventOptimizer(),
            exitPlugins: [stop5mPlugin],
          },
        ],
        ledgerOptions: {
          cashPoolMode: 'ISOLATED',
          initialCashByStrategyLi: new Map([
            ['strat_order', yuanToLi(100_000)],
          ]),
        },
        rebalancer: new AllInSingleAssetSizer({
          bufferRatio: 0.95,
          lotSize: 100,
          allowPyramiding: false,
        }),
        broker: new MultiAssetBroker({
          executionMode: 'next_bar_open',
          slippageRatio: 0,
          lotSize: 100,
          feeEnabled: true,
        }),
        executionMode: 'next_bar_open',
        enableSkipTickFastPath: false,
      });

      return { runtime, tickOrder };
    };

    // 4A. 同刻先喂 30m 再喂 5m（Day2 10:30）：5m 触发止损挂单，随后同刻 30m 立即按 30m open 成交卖出
    const case30 = makeBuyOnceAnd5mStopRuntime(30, 9.5);
    await case30.runtime.ingestBar(
      toEvent(makeIntradayBar(code, 5, '2026-04-01', '10:00', 10.0, 10.0)),
    );
    await case30.runtime.ingestBar(
      toEvent(makeIntradayBar(code, 30, '2026-04-01', '10:00', 10.0, 10.0)),
    );
    await case30.runtime.ingestBar(
      toEvent(makeIntradayBar(code, 5, '2026-04-01', '10:05', 10.1, 10.1)),
    ); // Day1 买入成交 @ 10.1

    // Day2 10:30：刻意先喂 30m（open=9.45），再喂 5m（close=9.4 触发止损）
    const res30First = await case30.runtime.ingestBar(
      toEvent(makeIntradayBar(code, 30, '2026-04-02', '10:30', 9.45, 9.4)),
    );
    expect(res30First.status).toBe('buffered');
    expect(res30First.steps).toHaveLength(0);

    const res5Second = await case30.runtime.ingestBar(
      toEvent(makeIntradayBar(code, 5, '2026-04-02', '10:30', 9.5, 9.4)),
    );
    expect(res5Second.status).toBe('committed');
    expect(res5Second.steps).toHaveLength(2);
    expect(res5Second.steps[0].tickKind).toBe('BAR_CLOSE_5M');
    expect(res5Second.steps[1].tickKind).toBe('BAR_CLOSE_30M');
    expect(res5Second.steps[0].fills).toHaveLength(0);
    // 5m 触发的挂单在紧随的同刻 30m 切片以 30m open=9.45 成交（与离线 PortfolioEngine 完全一致）
    expect(res5Second.steps[1].sellFills).toHaveLength(1);
    expect(res5Second.steps[1].sellFills[0].priceLi).toBe(yuanToLi(9.45));

    // 4B. 同刻先喂 1440m 再喂 5m（Day2 15:01）：5m 触发止损挂单，同日 15:00 不得回溯开盘撮合，须顺延至 Day3 09:35 成交
    const case1440 = makeBuyOnceAnd5mStopRuntime(1440, 9.5);
    await case1440.runtime.ingestBar(
      toEvent(makeIntradayBar(code, 5, '2026-04-01', '15:00', 10.0, 10.0)),
    );
    await case1440.runtime.ingestBar(
      toEvent(makeDailyBar(code, '2026-04-01', 10.0, 10.0)),
    ); // Day1 发出 BUY
    await case1440.runtime.ingestBar(
      toEvent(makeIntradayBar(code, 5, '2026-04-02', '09:35', 10.1, 10.1)),
    ); // Day2 09:35 买入成交 @ 10.1

    // Day3 15:01（T+1 已解锁）：刻意先喂 1440m（open=9.99，如果误回溯就会错用 9.99 成交），再喂 5m（close=9.4 触发止损）
    const res1440First = await case1440.runtime.ingestBar(
      toEvent(makeDailyBar(code, '2026-04-03', 9.99, 9.4)),
    );
    expect(res1440First.status).toBe('buffered');
    expect(res1440First.steps).toHaveLength(0);

    const res5After1440 = await case1440.runtime.ingestBar(
      toEvent(makeIntradayBar(code, 5, '2026-04-03', '15:00', 9.5, 9.4)),
    );
    expect(res5After1440.status).toBe('committed');
    expect(res5After1440.steps).toHaveLength(2);
    expect(res5After1440.steps[0].tickKind).toBe('BAR_CLOSE_5M');
    expect(res5After1440.steps[1].tickKind).toBe('MARKET_CLOSE_1500');
    // 同日 15:00 日终切片严禁回溯当日 09:30 开盘撮合，卖单必须保留在 pendingNextBarBatch！
    expect(res5After1440.steps[1].sellFills).toHaveLength(0);
    expect(case1440.runtime.getRuntimeStats().hasPendingNextBarBatch).toBe(
      true,
    );

    // Day4 09:35 开盘（open=9.30）正式撮合成交
    const resDay4Open = await case1440.runtime.ingestBar(
      toEvent(makeIntradayBar(code, 5, '2026-04-04', '09:35', 9.3, 9.32)),
    );
    expect(resDay4Open.steps).toHaveLength(1);
    expect(resDay4Open.steps[0].sellFills).toHaveLength(1);
    expect(resDay4Open.steps[0].sellFills[0].priceLi).toBe(yuanToLi(9.3));
  });

  /* ─── 5. 幂等去重与乱序守卫测试 ─── */
  it('5. enforces exact idempotency deduplication and monotonic watermark out-of-order guard without polluting exit high-watermark', async () => {
    const codeA = '600000.SH';
    const codeB = '000001.SZ';
    const exitStore = new InMemoryExitStateStore();
    const trailingPlugin = createTrailing5mExitPlugin({
      id: 'test.guard.trailing_5m',
      activationGain: 0.05,
      drawdownRatio: 0.03,
    });

    const buyPlugin: FactorPlugin = {
      id: 'test.guard.buy',
      name: 'Buy A on Day1',
      category: 'TECHNICAL',
      version: '1.0.0',
      description: 'Buy codeA on first 30m bar',
      evaluate: async (ctx) =>
        ctx.securityCode === codeA
          ? { action: 'BUY', reason: 'entry_a' }
          : { action: 'NEUTRAL', reason: 'hold' },
    };

    const runtime = new RealtimePortfolioRuntime({
      tradableSecurityCodes: [codeA, codeB],
      decisionPeriods: [30],
      exitSurveillancePeriods: [5],
      exitStateStore: exitStore,
      strategies: [
        {
          strategyId: 's_guard',
          schedule: {
            strategyId: 's_guard',
            decisionTicks: ['BAR_CLOSE_30M'],
            exitTicks: ['BAR_CLOSE_5M'],
          },
          universeCodes: [codeA, codeB],
          timeSeriesPlugins: [{ plugin: buyPlugin }],
          optimizer: new PassThroughEventOptimizer(),
          exitPlugins: [trailingPlugin],
        },
      ],
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
      },
      rebalancer: new AllInSingleAssetSizer({
        bufferRatio: 0.95,
        lotSize: 100,
        allowPyramiding: false,
      }),
      broker: new MultiAssetBroker({
        executionMode: 'next_bar_open',
        slippageRatio: 0,
        lotSize: 100,
        feeEnabled: true,
      }),
      executionMode: 'next_bar_open',
    });

    // 正常并发乱序：B 先于 A，且测试缓冲区内重复去重
    const b1000_5 = toEvent(
      makeIntradayBar(codeB, 5, '2026-05-04', '10:00', 20, 20),
    );
    const a1000_5 = toEvent(
      makeIntradayBar(codeA, 5, '2026-05-04', '10:00', 10, 10),
    );
    const b1000_30 = toEvent(
      makeIntradayBar(codeB, 30, '2026-05-04', '10:00', 20, 20),
    );
    const a1000_30 = toEvent(
      makeIntradayBar(codeA, 30, '2026-05-04', '10:00', 10, 10),
    );

    expect((await runtime.ingestBar(b1000_30)).status).toBe('buffered');
    // 缓冲期内重复到达应直接判 duplicate
    const dupBuffered = await runtime.ingestBar(b1000_30);
    expect(dupBuffered.status).toBe('duplicate');
    expect(dupBuffered.steps).toHaveLength(0);

    expect((await runtime.ingestBar(a1000_30)).status).toBe('buffered');
    expect((await runtime.ingestBar(b1000_5)).status).toBe('buffered');
    const commit1000 = await runtime.ingestBar(a1000_5);
    expect(commit1000.status).toBe('committed');
    expect(commit1000.steps).toHaveLength(2);
    expect(runtime.getRuntimeStats().outOfOrderCount).toBe(0);

    // 10:05 5m 成交买入 A @ 10.0，高水位初始化为 10.50
    await runtime.ingestBar(
      toEvent(makeIntradayBar(codeA, 5, '2026-05-04', '10:05', 10.0, 10.5)),
    );
    await runtime.ingestBar(
      toEvent(makeIntradayBar(codeB, 5, '2026-05-04', '10:05', 20.0, 20.0)),
    );

    const exitStateBefore = exitStore.get({
      strategyId: 's_guard',
      securityCode: codeA,
    });
    expect(
      exitStateBefore?.mode === 'MERGED'
        ? exitStateBefore.highestCloseSinceEntryLi
        : undefined,
    ).toBe(yuanToLi(10.5));

    const statsBefore = runtime.getRuntimeStats();
    const ledgerBefore = runtime.getLedgerSnapshot();

    // 1) 已提交 Bar 重复喂入 -> duplicate，账本/高水位零变化
    const dupCommitted = await runtime.ingestBar(a1000_30);
    expect(dupCommitted.status).toBe('duplicate');
    expect(dupCommitted.steps).toHaveLength(0);
    expect(runtime.getRuntimeStats().duplicateCount).toBe(
      statsBefore.duplicateCount + 1,
    );
    expect(runtime.getRuntimeStats().lastCommittedEffectiveMs).toBe(
      statsBefore.lastCommittedEffectiveMs,
    );
    expect(runtime.getLedgerSnapshot().totalPhysicalCashLi).toBe(
      ledgerBefore.totalPhysicalCashLi,
    );

    // 2) 高水位已推进至 10:05，喂入迟到旧 Bar（09:55，含极端高价 999）-> out_of_order，严禁污染止损高水位！
    const staleOldBar = toEvent(
      makeIntradayBar(codeA, 5, '2026-05-04', '09:55', 990, 999),
    );
    const oooOld = await runtime.ingestBar(staleOldBar);
    expect(oooOld.status).toBe('out_of_order');
    expect(oooOld.steps).toHaveLength(0);
    expect(oooOld.reason).toBeDefined();

    // 3) 喂入同刻（10:05）已提交优先级的伪造新时间戳迟到 Bar -> out_of_order
    const staleSameTickBar: RealtimeBarEvent = {
      securityCode: codeA,
      period: 5,
      bar: makeIntradayBar(codeA, 5, '2026-05-04', '10:05', 990, 999),
      barTimestampMs: new Date('2026-05-04T10:05:01.000+08:00').getTime(),
      effectiveMs: new Date('2026-05-04T10:05:00.000+08:00').getTime(),
    };
    const oooSameTick = await runtime.ingestBar(staleSameTickBar);
    expect(oooSameTick.status).toBe('out_of_order');
    expect(oooSameTick.steps).toHaveLength(0);

    // 断言止损高水位完全未被 999 污染，stepCount 未增加
    const exitStateAfter = exitStore.get({
      strategyId: 's_guard',
      securityCode: codeA,
    });
    expect(
      exitStateAfter?.mode === 'MERGED'
        ? exitStateAfter.highestCloseSinceEntryLi
        : undefined,
    ).toBe(yuanToLi(10.5));
    expect(runtime.getRuntimeStats().stepCount).toBe(statsBefore.stepCount);
    expect(runtime.getRuntimeStats().outOfOrderCount).toBe(2);
  });

  /* ─── 6. batchFastMode: false 安全锁测试 ─── */
  it('6. locks batchFastMode to false by default, allows toggling enableSkipTickFastPath, and throws fail-fast when batchFastMode=true', () => {
    const baseOptions = {
      tradableSecurityCodes: ['600000.SH'],
      decisionPeriods: [30],
      strategies: [
        {
          strategyId: 's_lock',
          schedule: {
            strategyId: 's_lock',
            decisionTicks: ['BAR_CLOSE_30M' as const],
            exitTicks: [],
          },
          optimizer: new PassThroughEventOptimizer(),
        },
      ],
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL' as const,
        initialCashLi: yuanToLi(50_000),
      },
    };

    const defaultRuntime = new RealtimePortfolioRuntime(baseOptions);
    expect(defaultRuntime.batchFastMode).toBe(false);
    expect(defaultRuntime.enableSkipTickFastPath).toBe(true);

    const noSkipRuntime = new RealtimePortfolioRuntime({
      ...baseOptions,
      batchFastMode: false,
      enableSkipTickFastPath: false,
    });
    expect(noSkipRuntime.batchFastMode).toBe(false);
    expect(noSkipRuntime.enableSkipTickFastPath).toBe(false);

    expect(
      () =>
        new RealtimePortfolioRuntime({
          ...baseOptions,
          batchFastMode: true,
        }),
    ).toThrow(InvalidPortfolioEngineConfigError);
  });

  /* ─── 7. 停牌/缺席标的 flushUpTo 推进与自定义 [0]/[4] 插件透传测试 ─── */
  it('7. advances absent securities via flushUpTo and status=discarded with deferred sell resumption, while streaming and hydration execute custom [0]/[4] plugins identically', async () => {
    const codeA = '600000.SH';
    const codeB = '000001.SZ';
    const benchCode = '000300.SH';
    const CUSTOM_RISK_FLAG_KEY = createContextKey<boolean>(
      'test.custom.macro_exit_flag',
    );

    const createRuntimeWithCustomPlugins = () => {
      let ctxEvalCalls = 0;
      let customExitTriggers = 0;

      // 自定义 [0] 背景板求值器：读取纯外部上下文标的 000300.SH，跌破 3200 时写入全局风险标记
      const customContextEvaluator: ContextBlackboardEvaluator = {
        id: 'test.ctx.benchmark_risk',
        evaluate(blackboard) {
          ctxEvalCalls += 1;
          const benchSeries = blackboard.get(
            createContextKey<readonly ProjectedStrategyBar[]>(
              contextSeriesKey(benchCode, 1440),
            ),
          );
          const benchClose =
            benchSeries?.[benchSeries.length - 1]?.ohlc.effective?.close ??
            9999;
          blackboard.set(CUSTOM_RISK_FLAG_KEY, benchClose < 3200);
        },
      };

      // 自定义 [4] 出场插件（通过顶层 positionExitPlugin 插槽透传）：消费 [0] 写入的自定义黑板键
      const customExitPlugin: PositionExitPlugin = {
        id: 'test.exit.custom_blackboard_flag',
        evaluateExit({ slice, position }) {
          if (
            position.lifecycleState !== 'OPENED' ||
            position.logicalShares <= 0
          ) {
            return {};
          }
          const riskTriggered = slice.blackboard.get(CUSTOM_RISK_FLAG_KEY);
          if (riskTriggered !== true) {
            return {};
          }
          customExitTriggers += 1;
          return {
            overrideIntent: Object.freeze({
              strategyId: position.strategyId,
              securityCode: position.securityCode,
              effectiveTime: new Date(slice.effectiveTime.getTime()),
              source: 'RISK_EXIT',
              mode: 'EVENT',
              targetWeight: 0,
              priorityScore: 1_000_000,
              urgentRiskCut: true,
              originPluginId: 'test.exit.custom_blackboard_flag',
              reason: 'CUSTOM_CTX_RISK_EXIT',
            }),
          };
        },
      };

      const buyDay1Plugin: FactorPlugin = {
        id: 'test.buy_day1',
        name: 'Buy Day1',
        category: 'TECHNICAL',
        version: '1.0.0',
        description: 'Buys both stocks on Day1',
        evaluate: async (ctx) => {
          const series = ctx.attributes.get(
            contextSeriesKey(ctx.securityCode, 1440),
          ) as readonly ProjectedStrategyBar[] | undefined;
          const tail = series?.[series.length - 1];
          if (tail && tail.tradingDay === '2026-06-01') {
            return { action: 'BUY', reason: 'initial_alloc' };
          }
          return { action: 'NEUTRAL', reason: 'hold' };
        },
      };

      const runtime = new RealtimePortfolioRuntime({
        tradableSecurityCodes: [codeA, codeB],
        contextSecurityCodes: [benchCode],
        decisionPeriods: [1440],
        contextEvaluators: [customContextEvaluator],
        positionExitPlugin: customExitPlugin,
        strategies: [
          {
            strategyId: 'strat_a',
            schedule: {
              strategyId: 'strat_a',
              decisionTicks: ['MARKET_CLOSE_1500'],
              exitTicks: ['MARKET_CLOSE_1500'],
            },
            universeCodes: [codeA],
            timeSeriesPlugins: [{ plugin: buyDay1Plugin }],
            optimizer: new PassThroughEventOptimizer(),
          },
          {
            strategyId: 'strat_b',
            schedule: {
              strategyId: 'strat_b',
              decisionTicks: ['MARKET_CLOSE_1500'],
              exitTicks: ['MARKET_CLOSE_1500'],
            },
            universeCodes: [codeB],
            timeSeriesPlugins: [{ plugin: buyDay1Plugin }],
            optimizer: new PassThroughEventOptimizer(),
          },
        ],
        ledgerOptions: {
          cashPoolMode: 'ISOLATED',
          initialCashByStrategyLi: new Map([
            ['strat_a', yuanToLi(100_000)],
            ['strat_b', yuanToLi(100_000)],
          ]),
        },
        arbiter: createIsolatedArbiter(),
        rebalancer: new AllInSingleAssetSizer({
          bufferRatio: 0.95,
          lotSize: 100,
          allowPyramiding: false,
        }),
        broker: new MultiAssetBroker({
          executionMode: 'next_bar_open',
          slippageRatio: 0,
          lotSize: 100,
          feeEnabled: true,
        }),
        executionMode: 'next_bar_open',
      });

      return {
        runtime,
        getCounts: () => ({ ctxEvalCalls, customExitTriggers }),
      };
    };

    // Day1: 建仓信号；Day2: 开盘买入成交；Day3: 外部基准暴跌至 3100 触发自定义 [0]->[4] 联合清仓；
    // Day4: A 正常成交卖出，B 缺席（flushUpTo 推进并顺延 B 卖单）；Day5: B 复牌自动成交卖出！
    const day1 = [
      toEvent(makeDailyBar(benchCode, '2026-06-01', 3500, 3500)),
      toEvent(makeDailyBar(codeA, '2026-06-01', 10.0, 10.0)),
      toEvent(makeDailyBar(codeB, '2026-06-01', 20.0, 20.0)),
    ];
    const day2 = [
      toEvent(makeDailyBar(benchCode, '2026-06-02', 3500, 3500)),
      toEvent(makeDailyBar(codeA, '2026-06-02', 10.2, 10.3)),
      toEvent(makeDailyBar(codeB, '2026-06-02', 20.4, 20.5)),
    ];
    const day3 = [
      toEvent(makeDailyBar(benchCode, '2026-06-03', 3150, 3100)), // < 3200 触发 [0]->[4] 联合风控出场！
      toEvent(makeDailyBar(codeA, '2026-06-03', 10.3, 10.1)),
      toEvent(makeDailyBar(codeB, '2026-06-03', 20.5, 20.1)),
    ];
    const day4AbsentB = [
      toEvent(makeDailyBar(benchCode, '2026-06-04', 3120, 3150)),
      toEvent(makeDailyBar(codeA, '2026-06-04', 9.9, 9.8)),
      // B 缺席！
    ];
    const day5ResumeB = [
      toEvent(makeDailyBar(benchCode, '2026-06-05', 3250, 3300)),
      toEvent(makeDailyBar(codeA, '2026-06-05', 9.8, 9.9)),
      toEvent(makeDailyBar(codeB, '2026-06-05', 19.6, 19.7)), // B 复牌，顺延卖单成交于 open=19.6
    ];

    // 7A. 实时流式路径（Day4 通过 flushUpTo 推进缺席的 B）
    const streamCtx = createRuntimeWithCustomPlugins();
    for (const ev of [...day1, ...day2, ...day3]) {
      await streamCtx.runtime.ingestBar(ev);
    }
    // Day4：仅 A 和基准到达，B 缺席
    for (const ev of day4AbsentB) {
      await streamCtx.runtime.ingestBar(ev);
    }
    expect(streamCtx.runtime.getRuntimeStats().pendingBucketCount).toBe(1);
    const day4Ms = day4AbsentB[0].effectiveMs;
    const flushRes = await streamCtx.runtime.flushUpTo(day4Ms);
    expect(flushRes.flushedBucketCount).toBe(1);
    expect(flushRes.steps).toHaveLength(1);
    // A 已卖出，B 卖单顺延滞留
    expect(flushRes.steps[0].sellFills).toHaveLength(1);
    expect(flushRes.steps[0].sellFills[0].securityCode).toBe(codeA);
    expect(flushRes.steps[0].sellFills[0].priceLi).toBe(yuanToLi(9.9));
    expect(streamCtx.runtime.getRuntimeStats().deferredSellCount).toBe(1);

    // Day5：B 复牌，顺延卖单自动成交
    for (const ev of day5ResumeB) {
      await streamCtx.runtime.ingestBar(ev);
    }
    expect(streamCtx.runtime.getRuntimeStats().deferredSellCount).toBe(0);
    const resumeSellB = streamCtx.runtime
      .getAllFills()
      .find((f) => f.securityCode === codeB && f.side === 'SELL');
    expect(resumeSellB).toBeDefined();
    expect(resumeSellB!.priceLi).toBe(yuanToLi(19.6));

    // 7B. 水合重放路径（相同历史事件直接全量 hydrate）
    const hydrateCtx = createRuntimeWithCustomPlugins();
    const allHistorical = [
      ...day1,
      ...day2,
      ...day3,
      ...day4AbsentB,
      ...day5ResumeB,
    ];
    const hydrateSummary = await hydrateCtx.runtime.hydrate({
      events: allHistorical,
    });
    expect(hydrateSummary.fillCount).toBe(4);

    // 7C. 显式 status='discarded' 自动推进路径（无需 flushUpTo）
    const discardedCtx = createRuntimeWithCustomPlugins();
    const day4WithDiscardedB = [
      ...day4AbsentB,
      toEvent(makeDailyBar(codeB, '2026-06-04', 20.0, 20.0), 'discarded'),
    ];
    for (const ev of [
      ...day1,
      ...day2,
      ...day3,
      ...day4WithDiscardedB,
      ...day5ResumeB,
    ]) {
      await discardedCtx.runtime.ingestBar(ev);
    }
    expect(discardedCtx.runtime.getRuntimeStats().pendingBucketCount).toBe(0);

    // 断言三路径（流式 flushUpTo / 全量水合 / status='discarded'）完全 0 厘等价且自定义 [0]/[4] 行为一致
    expect(streamCtx.getCounts()).toEqual(hydrateCtx.getCounts());
    expect(streamCtx.getCounts().ctxEvalCalls).toBe(5);
    expect(streamCtx.getCounts().customExitTriggers).toBe(3); // Day3 A&B + Day4 B(未平仓仍持有时被再次复评)

    expect(normalizeFillsForParity(streamCtx.runtime.getAllFills())).toEqual(
      normalizeFillsForParity(hydrateCtx.runtime.getAllFills()),
    );
    expect(normalizeFillsForParity(discardedCtx.runtime.getAllFills())).toEqual(
      normalizeFillsForParity(hydrateCtx.runtime.getAllFills()),
    );
    expect(
      normalizeLedgerForParity(streamCtx.runtime.getLedgerSnapshot()),
    ).toEqual(normalizeLedgerForParity(hydrateCtx.runtime.getLedgerSnapshot()));
    expect(
      normalizeLedgerForParity(discardedCtx.runtime.getLedgerSnapshot()),
    ).toEqual(normalizeLedgerForParity(hydrateCtx.runtime.getLedgerSnapshot()));
  });

  /* ───────────────────────── S3-A1b: 1m 纵向聚合测试辅助工具 ───────────────────────── */

  const MINUTE_MS = 60_000;
  const SESSION_MINUTE_COUNT = 121; // 09:30..11:30 或 13:00..15:00

  function makeMinuteBar(
    code: string,
    day: string,
    hhmm: string,
    ohlc: {
      readonly open: number;
      readonly high?: number;
      readonly low?: number;
      readonly close: number;
    },
    options?: {
      readonly volume?: string;
      readonly amount?: string;
    },
  ): StrategyBar {
    const high = ohlc.high ?? Math.max(ohlc.open, ohlc.close) * 1.001;
    const low = ohlc.low ?? Math.min(ohlc.open, ohlc.close) * 0.999;
    const volume = options?.volume ?? '1000';
    const amount =
      options?.amount ?? String(Math.round(ohlc.close * Number(volume)));
    return {
      securityCode: code,
      source: 'tdx',
      period: 1,
      timestamp: new Date(`${day}T${hhmm}:00.000+08:00`),
      type: 'complete',
      open: ohlc.open,
      high,
      low,
      close: ohlc.close,
      volume,
      amount,
    };
  }

  function toMinuteEvent(
    bar: StrategyBar,
    status?: RealtimeBarStatus,
  ): RealtimeMinuteBarEvent {
    const barTimestampMs = bar.timestamp.getTime();
    const effectiveMs = availabilityKey({
      period: 1,
      timestamp: bar.timestamp,
    }).getTime();
    return {
      securityCode: bar.securityCode,
      bar,
      barTimestampMs,
      effectiveMs,
      ...(status !== undefined ? { status } : {}),
    };
  }

  function formatMinuteHhmm(
    session: 'morning' | 'afternoon',
    offset: number,
  ): string {
    const baseMinute = session === 'morning' ? 9 * 60 + 30 : 13 * 60;
    const total = baseMinute + offset;
    const hh = String(Math.floor(total / 60)).padStart(2, '0');
    const mm = String(total % 60).padStart(2, '0');
    return `${hh}:${mm}`;
  }

  /**
   * 生成单标的一整天（242 根：09:30..11:30 + 13:00..15:00）的 `1m` K 线。
   * 支持按 `HH:mm` 精确覆写关键分钟的 OHLC/成交量，其余分钟保持基准价平滑演进。
   */
  function generateFullTradingDay1mBars(params: {
    readonly code: string;
    readonly day: string;
    readonly defaultPrice: number;
    readonly overrides?: Readonly<
      Record<
        string,
        {
          readonly open: number;
          readonly high?: number;
          readonly low?: number;
          readonly close: number;
          readonly volume?: string;
        }
      >
    >;
    readonly priceByHhmm?: (
      hhmm: string,
      minuteIndex: number,
    ) => {
      readonly open: number;
      readonly high?: number;
      readonly low?: number;
      readonly close: number;
      readonly volume?: string;
    };
  }): StrategyBar[] {
    const bars: StrategyBar[] = [];
    let runningPrice = params.defaultPrice;
    let minuteIndex = 0;

    for (const session of ['morning', 'afternoon'] as const) {
      for (let offset = 0; offset < SESSION_MINUTE_COUNT; offset += 1) {
        const hhmm = formatMinuteHhmm(session, offset);
        const explicit = params.overrides?.[hhmm];
        const computed = explicit ??
          params.priceByHhmm?.(hhmm, minuteIndex) ?? {
            open: runningPrice,
            close: runningPrice,
          };
        bars.push(
          makeMinuteBar(params.code, params.day, hhmm, computed, {
            ...(computed.volume !== undefined
              ? { volume: computed.volume }
              : {}),
          }),
        );
        runningPrice = computed.close;
        minuteIndex += 1;
      }
    }

    return bars;
  }

  /** 使用独立参考 `RealtimePeriodBuilder` 将同一批 `1m` Bar 聚合为离线多周期 Bar 序列。 */
  function aggregate1mBarsOffline(
    minuteBars: readonly StrategyBar[],
    periods: readonly number[],
  ): ReadonlyMap<number, readonly StrategyBar[]> {
    const builder = new RealtimePeriodBuilder();
    const periodSet = new Set(periods);
    const out = new Map<number, StrategyBar[]>();
    for (const p of periods) {
      out.set(p, []);
    }
    const sorted = [...minuteBars].sort(
      (a, b) => a.timestamp.getTime() - b.timestamp.getTime(),
    );
    for (const bar of sorted) {
      const trigger = {
        source: bar.source,
        period: 1 as const,
        timestamp: bar.timestamp,
        outcome: 'sealed' as const,
      } as unknown as Parameters<RealtimePeriodBuilder['accept']>[0];
      const emitted = builder.accept(trigger, bar, periodSet);
      for (const derived of emitted) {
        out.get(derived.period)?.push(derived);
      }
    }
    return out;
  }

  /* ─── 8. 端到端 1m 实时聚合流式 vs 离线多周期回测 0 厘等价测试 ─── */
  it('8. achieves 0-li parity between end-to-end shuffled 1m ingestMinuteBar streaming and runDecisionFlowPortfolioBacktest across multiple trading days with external context', async () => {
    const codeA = '600000.SH'; // 30m 决策 + 5m 移动止盈
    const codeB = '000001.SZ'; // 1440m 决策 + 5m 止损
    const benchCode = '000300.SH'; // 纯外部上下文 1440m 基准指数

    const initialCashLi = yuanToLi(100_000);
    const lockoutRule: RiskLockoutRule = {
      kind: 'SAME_DAY_ONLY',
      reason: 'same_day_exit_lockout',
    };

    const days = [
      '2026-07-06', // Day0 预热
      '2026-07-07', // Day1 活跃：A 10:00 30m 触发 BUY 并抬高移动止盈峰值；B 1440m 触发 BUY
      '2026-07-08', // Day2 活跃：B 09:35 5m 成交 BUY；A 10:00 30m 触发移动止盈并在 10:05 成交 SELL
      '2026-07-09', // Day3 活跃：基准跌破 3500 阻断新开仓；B 1440m 触发 -5% 止损挂起至 Day4
      '2026-07-10', // Day4 活跃：B 09:35 5m 成交止损 SELL
    ] as const;

    const bench1m: StrategyBar[] = [
      ...generateFullTradingDay1mBars({
        code: benchCode,
        day: days[0],
        defaultPrice: 3600,
      }),
      ...generateFullTradingDay1mBars({
        code: benchCode,
        day: days[1],
        defaultPrice: 3620,
      }),
      ...generateFullTradingDay1mBars({
        code: benchCode,
        day: days[2],
        defaultPrice: 3630,
      }),
      ...generateFullTradingDay1mBars({
        code: benchCode,
        day: days[3],
        defaultPrice: 3600,
        overrides: {
          '15:00': { open: 3380, close: 3350 },
        },
      }),
      ...generateFullTradingDay1mBars({
        code: benchCode,
        day: days[4],
        defaultPrice: 3360,
      }),
    ];

    const codeA1m: StrategyBar[] = [
      // Day0 预热：高于买入阈值 10.15，预热期严禁开仓
      ...generateFullTradingDay1mBars({
        code: codeA,
        day: days[0],
        defaultPrice: 10.5,
      }),
      // Day1: 09:59 收 10.20（闭合 10:00 30m -> BUY）；10:00 开 10.30（10:05 5m 成交 BUY @ 10.30）；
      //       13:59 收 11.20（抬升峰值 +8.7%）；15:00 收 10.60（T+1 冻结不出场）
      ...generateFullTradingDay1mBars({
        code: codeA,
        day: days[1],
        defaultPrice: 10.0,
        overrides: {
          '09:59': { open: 10.15, close: 10.2 },
          '10:00': { open: 10.3, close: 10.35 },
          '13:59': { open: 11.1, close: 11.2 },
          '15:00': { open: 10.65, close: 10.6 },
        },
      }),
      // Day2: 09:59 收 10.65（较 11.20 回撤 4.91% > 3% -> 10:00 30m 触发移动止盈）；
      //       10:00 开 10.60（10:05 5m 成交 SELL @ 10.60），之后维持低于买入阈值
      ...generateFullTradingDay1mBars({
        code: codeA,
        day: days[2],
        defaultPrice: 10.95,
        overrides: {
          '09:59': { open: 10.7, close: 10.65 },
          '10:00': { open: 10.6, close: 10.05 },
          '10:05': { open: 10.05, close: 10.0 },
        },
      }),
      // Day3..Day4: 平稳低于阈值
      ...generateFullTradingDay1mBars({
        code: codeA,
        day: days[3],
        defaultPrice: 10.0,
      }),
      ...generateFullTradingDay1mBars({
        code: codeA,
        day: days[4],
        defaultPrice: 10.05,
      }),
    ];

    const codeB1m: StrategyBar[] = [
      // Day0 预热：高于 20.1 阈值，预热期严禁开仓
      ...generateFullTradingDay1mBars({
        code: codeB,
        day: days[0],
        defaultPrice: 20.6,
      }),
      // Day1: 15:00 收 20.30（闭合 1440m -> BUY，挂至 Day2 09:35 5m 成交）
      ...generateFullTradingDay1mBars({
        code: codeB,
        day: days[1],
        defaultPrice: 20.1,
        overrides: {
          '15:00': { open: 20.25, close: 20.3 },
        },
      }),
      // Day2: 09:30 开 20.40（09:35 5m 成交 BUY @ 20.40）；盘中回落但当日 T+1 冻结不出场
      ...generateFullTradingDay1mBars({
        code: codeB,
        day: days[2],
        defaultPrice: 20.4,
        overrides: {
          '09:30': { open: 20.4, close: 20.35 },
          '14:55': { open: 19.8, close: 19.7 },
        },
      }),
      // Day3: 15:00 收 18.90（较 20.30 跌破 -5% 止损线 -> 1440m 触发止损，挂至 Day4 09:35 5m 成交）
      ...generateFullTradingDay1mBars({
        code: codeB,
        day: days[3],
        defaultPrice: 19.65,
        overrides: {
          '09:59': { open: 19.1, close: 19.0 },
          '10:00': { open: 18.95, close: 18.9 },
        },
      }),
      // Day4: 09:30 开 18.80（09:35 5m 成交止损 SELL @ 18.80）
      ...generateFullTradingDay1mBars({
        code: codeB,
        day: days[4],
        defaultPrice: 18.8,
        overrides: {
          '09:30': { open: 18.8, close: 18.75 },
        },
      }),
    ];

    // 用同一批 1m 聚合成离线历史多周期数据
    const benchAgg = aggregate1mBarsOffline(bench1m, [1440]);
    const codeAAgg = aggregate1mBarsOffline(codeA1m, [5, 30]);
    const codeBAgg = aggregate1mBarsOffline(codeB1m, [5, 1440]);

    const barsBySecurityAndPeriod = new Map<string, readonly StrategyBar[]>([
      [seriesLookupKey(benchCode, 1440), benchAgg.get(1440)!],
      [seriesLookupKey(codeA, 5), codeAAgg.get(5)!],
      [seriesLookupKey(codeA, 30), codeAAgg.get(30)!],
      [seriesLookupKey(codeB, 5), codeBAgg.get(5)!],
      [seriesLookupKey(codeB, 1440), codeBAgg.get(1440)!],
    ]);

    const registryConfig = {
      benchmarkCode: benchCode,
      benchmarkPeriod: 1440,
      minBenchmarkClose: 3500,
      buyThresholdsByCode: { [codeA]: 10.15, [codeB]: 20.1 },
      evalPeriodByCode: { [codeA]: 30, [codeB]: 1440 },
    };

    const trailingRuleA = {
      kind: PRICE_LEVEL_RULE_KINDS.TRAILING,
      activationGain: 0.05,
      drawdownRatio: 0.03,
    } as const;
    const stopRuleB = {
      kind: PRICE_LEVEL_RULE_KINDS.STOP,
      lossRatio: -0.05,
    } as const;

    const publicFrom = new Date('2026-07-07T00:00:00.000+08:00');
    const offlineRegistry = createBenchmarkGatedRegistry(registryConfig);

    // 8A. 离线权威回测
    const offlineResult = await runDecisionFlowPortfolioBacktest({
      plans: [
        {
          strategyId: 'strat_1m_a_30m',
          securityCode: codeA,
          flow: BENCHMARK_GUARD_FLOW,
          registry: offlineRegistry,
          evaluationPeriod: 30,
          requiredBarCount: 1,
          surveillancePeriods: [5],
          externalContextRequirements: [
            { securityCode: benchCode, period: 1440, minBars: 1 },
          ],
          exitRules: [trailingRuleA],
          enableExternalExit: false,
        },
        {
          strategyId: 'strat_1m_b_1d',
          securityCode: codeB,
          flow: BENCHMARK_GUARD_FLOW,
          registry: offlineRegistry,
          evaluationPeriod: 1440,
          requiredBarCount: 1,
          surveillancePeriods: [5],
          externalContextRequirements: [
            { securityCode: benchCode, period: 1440, minBars: 1 },
          ],
          exitRules: [stopRuleB],
          enableExternalExit: false,
        },
      ],
      barsBySecurityAndPeriod,
      publicFrom,
      executionMode: 'next_bar_open',
      initialCashPerStrategyLi: initialCashLi,
      cashPoolMode: 'ISOLATED',
      slippageRatio: 0.0005,
      feeEnabled: true,
      lockoutRule,
      enableExternalContext: false,
    });

    expect(offlineResult.fills).toHaveLength(4);

    // 8B. 实时 1m 纵向聚合流式运行时
    const rtRegistry = createBenchmarkGatedRegistry(registryConfig);
    const alphaA = new DecisionFlowAlphaPlugin({
      strategyId: 'strat_1m_a_30m',
      flow: BENCHMARK_GUARD_FLOW,
      registry: rtRegistry,
      evaluationPeriod: 30,
      requiredBarCount: 1,
      externalContextRequirements: [
        { securityCode: benchCode, period: 1440, minBars: 1 },
      ],
    });
    const alphaB = new DecisionFlowAlphaPlugin({
      strategyId: 'strat_1m_b_1d',
      flow: BENCHMARK_GUARD_FLOW,
      registry: rtRegistry,
      evaluationPeriod: 1440,
      requiredBarCount: 1,
      externalContextRequirements: [
        { securityCode: benchCode, period: 1440, minBars: 1 },
      ],
    });
    const exitA = new PriceLevelPositionExitPlugin({
      rules: [trailingRuleA],
      executionMode: 'next_bar_open',
      enforceT1: true,
      lockoutRule,
      evaluationPeriod: 30,
    });
    const exitB = new PriceLevelPositionExitPlugin({
      rules: [stopRuleB],
      executionMode: 'next_bar_open',
      enforceT1: true,
      lockoutRule,
      evaluationPeriod: 1440,
    });

    const runtime = new RealtimePortfolioRuntime({
      tradableSecurityCodes: [codeA, codeB],
      externalContextTargets: [
        { securityCode: benchCode, period: 1440, windowBudget: 120 },
      ],
      decisionPeriods: [30, 1440],
      exitSurveillancePeriods: [5],
      strategies: [
        {
          strategyId: 'strat_1m_a_30m',
          schedule: {
            strategyId: 'strat_1m_a_30m',
            decisionTicks: ['BAR_CLOSE_30M'],
            exitTicks: ['BAR_CLOSE_30M', 'BAR_CLOSE_5M'],
          },
          universeCodes: [codeA],
          timeSeriesPlugins: [{ plugin: alphaA }],
          optimizer: new PassThroughEventOptimizer(),
          exitPlugins: [exitA],
          exitLockoutRule: lockoutRule,
        },
        {
          strategyId: 'strat_1m_b_1d',
          schedule: {
            strategyId: 'strat_1m_b_1d',
            decisionTicks: ['MARKET_CLOSE_1500'],
            exitTicks: ['MARKET_CLOSE_1500', 'BAR_CLOSE_5M'],
          },
          universeCodes: [codeB],
          timeSeriesPlugins: [{ plugin: alphaB }],
          optimizer: new PassThroughEventOptimizer(),
          exitPlugins: [exitB],
          exitLockoutRule: lockoutRule,
        },
      ],
      ledgerOptions: {
        cashPoolMode: 'ISOLATED',
        initialCashByStrategyLi: new Map<StrategyId, Li>([
          ['strat_1m_a_30m', initialCashLi],
          ['strat_1m_b_1d', initialCashLi],
        ]),
      },
      arbiter: createIsolatedArbiter(),
      rebalancer: new AllInSingleAssetSizer({
        bufferRatio: 0.95,
        lotSize: 100,
        allowPyramiding: false,
      }),
      broker: new MultiAssetBroker({
        executionMode: 'next_bar_open',
        slippageRatio: 0.0005,
        lotSize: 100,
        feeEnabled: true,
      }),
      executionMode: 'next_bar_open',
    });

    expect(runtime.aggregationPeriods).toEqual([5, 30, 1440]);

    const activeFromEffectiveMs = publicFrom.getTime();
    const allMinuteEvents = [...bench1m, ...codeA1m, ...codeB1m].map((bar) =>
      toMinuteEvent(bar),
    );
    const prewarmMinuteEvents = allMinuteEvents.filter(
      (ev) => ev.effectiveMs < activeFromEffectiveMs,
    );
    const activeMinuteEvents = allMinuteEvents.filter(
      (ev) => ev.effectiveMs >= activeFromEffectiveMs,
    );

    // Day0 通过 intradayMinuteEvents 预热（严禁产生交易）
    const prewarmSummary = await runtime.hydrate({
      intradayMinuteEvents: prewarmMinuteEvents,
      activeFromEffectiveMs,
    });
    expect(prewarmSummary.fillCount).toBe(0);
    expect(prewarmSummary.activeEventCount).toBe(0);
    expect(prewarmSummary.prewarmEventCount).toBeGreaterThan(0);

    // 将 Day1..Day3 的 1m 按分钟分组，并在每分钟及相邻分钟内打乱跨标的到达顺序
    const byMinuteMs = new Map<number, RealtimeMinuteBarEvent[]>();
    for (const ev of activeMinuteEvents) {
      const list = byMinuteMs.get(ev.barTimestampMs) ?? [];
      list.push(ev);
      byMinuteMs.set(ev.barTimestampMs, list);
    }
    const sortedMinuteMs = [...byMinuteMs.keys()].sort((a, b) => a - b);

    for (let idx = 0; idx < sortedMinuteMs.length; idx += 1) {
      const batch = [...byMinuteMs.get(sortedMinuteMs[idx])!];
      // 确定性旋转打乱跨标的到达次序（使 bench / codeA / codeB 交替最先或最后到达）
      const shift = idx % batch.length;
      const shuffled = [...batch.slice(shift), ...batch.slice(0, shift)];
      for (const ev of shuffled) {
        const res = await runtime.ingestMinuteBar(ev);
        expect(res.status).not.toBe('out_of_order');
        expect(res.status).not.toBe('duplicate');
        expect(res.status).not.toBe('ignored');
      }
    }

    expect(runtime.getRuntimeStats().pendingBucketCount).toBe(0);
    expect(runtime.getRuntimeStats().ignoredCount).toBe(0);

    const rtFills = runtime.getAllFills();
    const rtRejections = runtime.getAllRejections();
    const rtLedger = runtime.getLedgerSnapshot();
    expect(rtFills.some((f) => f.securityCode === benchCode)).toBe(false);
    expect(rtRejections.some((r) => r.order.securityCode === benchCode)).toBe(
      false,
    );
    expect(rtLedger.physicalPositions.has(benchCode)).toBe(false);

    // 核心断言：全量成交、拒单、逐日 NAV、最终双层账本 100% 0 厘等价
    expect(normalizeFillsForParity(rtFills)).toEqual(
      normalizeFillsForParity(offlineResult.fills),
    );
    expect(normalizeRejectionsForParity(rtRejections)).toEqual(
      normalizeRejectionsForParity(offlineResult.rejections),
    );
    expect(normalizeDailyNavForParity(runtime.getDailyNav())).toEqual(
      normalizeDailyNavForParity(offlineResult.dailyNav),
    );
    expect(normalizeLedgerForParity(rtLedger)).toEqual(
      normalizeLedgerForParity(offlineResult.finalLedgerSnapshot),
    );
  });

  /* ─── 9. 「连续跑 vs 盘中半截 5m 桶（10:03）销毁重建水合」双跑 0 厘等价测试 ─── */
  it('9. achieves 0-li parity between continuous 1m run and crash-destroy-hydrate rebuild mid-5m-bucket at 10:03 with raised trailing peak, pendingNextBarBatch, and active lockout', async () => {
    const codeTrail = '600000.SH'; // 活跃持仓 + 移动止损高水位已抬升至 12.00
    const codeLock = '000001.SZ'; // 触发止损并持有 COOLDOWN_TRADING_DAYS(2) 活跃冷却锁
    const codePending = '600519.SH'; // 10:00 30m 触发 BUY 落入 pendingNextBarBatch，10:05 按 10:00 1m open 成交

    const allCodes = [codeTrail, codeLock, codePending] as const;
    const day0 = '2026-08-03'; // 预热日
    const day1 = '2026-08-04'; // 建仓日
    const day2 = '2026-08-05'; // 盘中 10:03 崩毁切点日
    const day3 = '2026-08-06'; // 冷却日 1
    const day4 = '2026-08-07'; // 冷却日 2
    const day5 = '2026-08-10'; // 冷却满期解锁日

    const activeFromEffectiveMs = new Date(
      `${day1}T00:00:00.000+08:00`,
    ).getTime();
    // 切点：Day2 10:03（已完成 10:00、10:01、10:02 三根 1m，[10:00, 10:05) 5m 桶与 [10:00, 10:30) 30m 桶均在半截形成中）
    const cutpointLastMinuteMs = new Date(
      `${day2}T10:02:00.000+08:00`,
    ).getTime();

    const buildRuntime = (): RealtimePortfolioRuntime => {
      const makeEntryPlugin = (
        id: string,
        predicate: (close: number) => boolean,
      ): FactorPlugin => ({
        id,
        name: id,
        category: 'TECHNICAL',
        version: '1.0.0',
        description:
          'Deterministic 30m entry trigger for mid-bucket restart test',
        evaluate: async (ctx) => {
          const series = ctx.attributes.get(
            contextSeriesKey(ctx.securityCode, 30),
          ) as readonly ProjectedStrategyBar[] | undefined;
          const close = series?.[series.length - 1]?.ohlc.effective?.close ?? 0;
          return predicate(close)
            ? { action: 'BUY', reason: 'mid_bucket_entry' }
            : { action: 'NEUTRAL', reason: 'hold' };
        },
      });

      const trailingExitA = createTrailing5mExitPlugin({
        id: 'test.s3a1b.trail_5m_a',
        activationGain: 0.1,
        drawdownRatio: 0.03,
      });
      const stopExitB = createTrailing5mExitPlugin({
        id: 'test.s3a1b.lock_5m_b',
        activationGain: 0.01,
        drawdownRatio: 0.02,
        lockoutRule: {
          kind: 'COOLDOWN_TRADING_DAYS',
          tradingDays: 2,
          reason: 'post_exit_2d_cooldown',
        },
      });

      const initialCash = yuanToLi(100_000);
      return new RealtimePortfolioRuntime({
        tradableSecurityCodes: allCodes,
        decisionPeriods: [30],
        exitSurveillancePeriods: [5],
        strategies: [
          {
            strategyId: 'strat_mb_trail',
            schedule: {
              strategyId: 'strat_mb_trail',
              decisionTicks: ['BAR_CLOSE_30M'],
              exitTicks: ['BAR_CLOSE_5M'],
            },
            universeCodes: [codeTrail],
            timeSeriesPlugins: [
              {
                plugin: makeEntryPlugin(
                  'p_mb_trail',
                  (close) => close >= 10.0 && close <= 10.2,
                ),
              },
            ],
            optimizer: new PassThroughEventOptimizer(),
            exitPlugins: [trailingExitA],
          },
          {
            strategyId: 'strat_mb_lock',
            schedule: {
              strategyId: 'strat_mb_lock',
              decisionTicks: ['BAR_CLOSE_30M'],
              exitTicks: ['BAR_CLOSE_5M'],
            },
            universeCodes: [codeLock],
            timeSeriesPlugins: [
              {
                // 持续高于 19.0：检验重启后冷却锁在 Day2..Day4 严格拦截，Day5 解锁后重新成交
                plugin: makeEntryPlugin('p_mb_lock', (close) => close >= 19.0),
              },
            ],
            optimizer: new PassThroughEventOptimizer(),
            exitPlugins: [stopExitB],
            exitLockoutRule: {
              kind: 'COOLDOWN_TRADING_DAYS',
              tradingDays: 2,
              reason: 'post_exit_2d_cooldown',
            },
          },
          {
            strategyId: 'strat_mb_pending',
            schedule: {
              strategyId: 'strat_mb_pending',
              decisionTicks: ['BAR_CLOSE_30M'],
              exitTicks: ['BAR_CLOSE_5M'],
            },
            universeCodes: [codePending],
            timeSeriesPlugins: [
              {
                // 仅在 Day2 10:00 30m close=50.50 触发 BUY，挂入 pendingNextBarBatch
                plugin: makeEntryPlugin(
                  'p_mb_pending',
                  (close) => close >= 50.4 && close <= 50.6,
                ),
              },
            ],
            optimizer: new PassThroughEventOptimizer(),
          },
        ],
        ledgerOptions: {
          cashPoolMode: 'ISOLATED',
          initialCashByStrategyLi: new Map<StrategyId, Li>([
            ['strat_mb_trail', initialCash],
            ['strat_mb_lock', initialCash],
            ['strat_mb_pending', initialCash],
          ]),
        },
        arbiter: createIsolatedArbiter(),
        rebalancer: new AllInSingleAssetSizer({
          bufferRatio: 0.95,
          lotSize: 100,
          allowPyramiding: false,
        }),
        broker: new MultiAssetBroker({
          executionMode: 'next_bar_open',
          slippageRatio: 0.0005,
          lotSize: 100,
          feeEnabled: true,
        }),
        executionMode: 'next_bar_open',
      });
    };

    // 构造全 6 个交易日完整 1m 数据流
    const day0BarsByCode: Record<(typeof allCodes)[number], StrategyBar[]> = {
      [codeTrail]: generateFullTradingDay1mBars({
        code: codeTrail,
        day: day0,
        defaultPrice: 10.1,
      }),
      [codeLock]: generateFullTradingDay1mBars({
        code: codeLock,
        day: day0,
        defaultPrice: 20.0,
      }),
      [codePending]: generateFullTradingDay1mBars({
        code: codePending,
        day: day0,
        defaultPrice: 50.5,
      }),
    };

    const day1BarsByCode: Record<(typeof allCodes)[number], StrategyBar[]> = {
      // Day1: 10:00 30m 触发 trail / lock 买入，10:05 5m 成交；尾盘抬高 lock 峰值至 21.0
      [codeTrail]: generateFullTradingDay1mBars({
        code: codeTrail,
        day: day1,
        defaultPrice: 10.1,
        overrides: {
          '10:00': { open: 10.0, close: 10.15 },
          '10:05': { open: 10.2, close: 10.4 },
        },
      }),
      [codeLock]: generateFullTradingDay1mBars({
        code: codeLock,
        day: day1,
        defaultPrice: 20.0,
        overrides: {
          '10:00': { open: 20.0, close: 20.5 },
          '10:04': { open: 20.8, close: 21.0 },
        },
      }),
      [codePending]: generateFullTradingDay1mBars({
        code: codePending,
        day: day1,
        defaultPrice: 49.0,
      }),
    };

    const day2BarsByCode: Record<(typeof allCodes)[number], StrategyBar[]> = {
      // Day2:
      // - 09:34 收 12.00 -> 09:35 5m 将 trail 移动止损高水位抬升至 12.00（+20%）！
      // - 10:00..10:02 维持 11.85（切点 10:03 尚未回撤超 3%）；
      // - 10:03..10:04 跌至 11.50（回撤 4.17% > 3%，依赖重启前 12.00 高水位在 10:05 5m 触发移动止损！）
      // - 10:05 开 11.45 -> 10:10 5m 卖出成交 @ 11.45
      [codeTrail]: generateFullTradingDay1mBars({
        code: codeTrail,
        day: day2,
        defaultPrice: 11.85,
        overrides: {
          '09:34': { open: 11.9, close: 12.0 },
          '09:35': { open: 11.9, close: 11.85 },
          '10:00': {
            open: 11.85,
            high: 11.92,
            low: 11.82,
            close: 11.86,
            volume: '2500',
          },
          '10:01': {
            open: 11.86,
            high: 11.95,
            low: 11.83,
            close: 11.84,
            volume: '2600',
          },
          '10:02': {
            open: 11.84,
            high: 11.88,
            low: 11.8,
            close: 11.82,
            volume: '2700',
          },
          '10:03': {
            open: 11.7,
            high: 11.75,
            low: 11.58,
            close: 11.6,
            volume: '3000',
          },
          '10:04': {
            open: 11.6,
            high: 11.62,
            low: 11.48,
            close: 11.5,
            volume: '3200',
          },
          '10:05': { open: 11.45, close: 11.42 },
        },
      }),
      // Day2:
      // - 09:34 收 20.10 -> 09:35 5m 回撤 (21.0-20.1)/21.0 = 4.28% 触发止损 + 2 日冷却锁
      // - 09:35 开 20.00 -> 09:40 5m 卖出成交 @ 20.00
      // - 10:00 30m 及之后持续 20.20（若冷却锁有效，Day2 买入必被阻断）
      [codeLock]: generateFullTradingDay1mBars({
        code: codeLock,
        day: day2,
        defaultPrice: 20.2,
        overrides: {
          '09:34': { open: 20.2, close: 20.1 },
          '09:35': { open: 20.0, close: 20.1 },
          '09:40': { open: 20.15, close: 20.2 },
        },
      }),
      // Day2:
      // - 09:59 收 50.50 -> 10:00 30m 触发 BUY 落入 pendingNextBarBatch！
      // - 10:00 开 50.60（重启前已喂入半截 5m 桶！），10:03 故意跳价开 51.30（若半截桶丢失将错按 51.30 成交！）
      // - 10:04 闭合 [10:00, 10:05) 5m，必须严格按重启前 10:00 的 open=50.60 成交 BUY！
      [codePending]: generateFullTradingDay1mBars({
        code: codePending,
        day: day2,
        defaultPrice: 49.5,
        overrides: {
          '09:59': { open: 50.4, close: 50.5 },
          '10:00': { open: 50.6, close: 50.7, volume: '1500' },
          '10:01': { open: 50.7, close: 50.8, volume: '1600' },
          '10:02': { open: 50.8, close: 50.9, volume: '1700' },
          '10:03': { open: 51.3, close: 51.35, volume: '1800' },
          '10:04': { open: 51.35, close: 51.4, volume: '1900' },
          '10:05': { open: 51.4, close: 51.5 },
        },
      }),
    };

    const makeLaterDayBars = (day: string, lockPrice: number) => ({
      [codeTrail]: generateFullTradingDay1mBars({
        code: codeTrail,
        day,
        defaultPrice: 11.4,
      }),
      [codeLock]: generateFullTradingDay1mBars({
        code: codeLock,
        day,
        defaultPrice: lockPrice,
      }),
      [codePending]: generateFullTradingDay1mBars({
        code: codePending,
        day,
        defaultPrice: 51.5,
      }),
    });

    const day3BarsByCode = makeLaterDayBars(day3, 20.5);
    const day4BarsByCode = makeLaterDayBars(day4, 20.6);
    const day5BarsByCode = makeLaterDayBars(day5, 20.8);

    const mergeChronological1m = (
      groups: readonly Record<(typeof allCodes)[number], StrategyBar[]>[],
    ): RealtimeMinuteBarEvent[] => {
      const events: RealtimeMinuteBarEvent[] = [];
      for (const group of groups) {
        for (const code of allCodes) {
          for (const bar of group[code]) {
            events.push(toMinuteEvent(bar));
          }
        }
      }
      events.sort((a, b) =>
        a.barTimestampMs !== b.barTimestampMs
          ? a.barTimestampMs - b.barTimestampMs
          : a.securityCode.localeCompare(b.securityCode),
      );
      return events;
    };

    const day0MinuteEvents = mergeChronological1m([day0BarsByCode]);
    const day1MinuteEvents = mergeChronological1m([day1BarsByCode]);
    const day2MinuteEvents = mergeChronological1m([day2BarsByCode]);
    const day3To5MinuteEvents = mergeChronological1m([
      day3BarsByCode,
      day4BarsByCode,
      day5BarsByCode,
    ]);

    const day2UpTo1003 = day2MinuteEvents.filter(
      (ev) => ev.barTimestampMs <= cutpointLastMinuteMs,
    );
    const day2After1003 = day2MinuteEvents.filter(
      (ev) => ev.barTimestampMs > cutpointLastMinuteMs,
    );

    // 9A. 跑法 A：单实例从头连续喂 1m 跑到尾
    const runA = buildRuntime();
    const prewarmA = await runA.hydrate({
      intradayMinuteEvents: day0MinuteEvents,
      activeFromEffectiveMs,
    });
    expect(prewarmA.fillCount).toBe(0);

    for (const ev of [
      ...day1MinuteEvents,
      ...day2MinuteEvents,
      ...day3To5MinuteEvents,
    ]) {
      const res = await runA.ingestMinuteBar(ev);
      expect(res.status).not.toBe('out_of_order');
      expect(res.status).not.toBe('duplicate');
    }

    // 9B. 跑法 B：实例 1 跑到 Day2 10:03（半截 5m 桶）验证活跃态后销毁 -> 实例 2 混合水合（历史多周期 + 当日 09:30..10:02 1m）-> 边界重放 2 条重复 1m -> 继续跑到尾
    const runB1 = buildRuntime();
    await runB1.hydrate({
      intradayMinuteEvents: day0MinuteEvents,
      activeFromEffectiveMs,
    });
    for (const ev of [...day1MinuteEvents, ...day2UpTo1003]) {
      await runB1.ingestMinuteBar(ev);
    }

    // 验证切点 10:03 当下全部复杂盘中状态同时活跃
    const cutpointStats = runB1.getRuntimeStats();
    expect(cutpointStats.hasPendingNextBarBatch).toBe(true);
    expect(cutpointStats.activeLockoutCount).toBeGreaterThanOrEqual(1);
    expect(
      runB1.getLedgerSnapshot().physicalPositions.get(codeTrail)?.totalShares,
    ).toBeGreaterThan(0);
    // 10:00..10:02 尚未闭合 10:05，因此已提交高水位仍停留在 10:00
    expect(cutpointStats.lastCommittedEffectiveMs).toBe(
      new Date(`${day2}T10:00:00.000+08:00`).getTime(),
    );

    // 构造前序历史多周期事件（Day0 + Day1 的 5m 与 30m，模拟来自 MySQL 历史持久层）
    const historicalEvents: RealtimeBarEvent[] = [];
    for (const code of allCodes) {
      const hist1m = [...day0BarsByCode[code], ...day1BarsByCode[code]];
      const agg = aggregate1mBarsOffline(hist1m, [5, 30]);
      for (const bar of [...agg.get(5)!, ...agg.get(30)!]) {
        historicalEvents.push(toEvent(bar));
      }
    }

    // 销毁实例 1，重建全新实例 2 执行「历史多周期 + 当日截至 10:03 的 1m」混合水合
    const runB2 = buildRuntime();
    const hydrateB2 = await runB2.hydrate({
      historicalEvents,
      intradayMinuteEvents: day2UpTo1003,
      activeFromEffectiveMs,
    });
    expect(hydrateB2.lastCommittedEffectiveMs).toBe(
      new Date(`${day2}T10:00:00.000+08:00`).getTime(),
    );
    expect(hydrateB2.hasPendingNextBarBatch).toBe(true);
    expect(hydrateB2.activeLockoutCount).toBeGreaterThanOrEqual(1);
    expect(
      hydrateB2.ledgerSnapshot.physicalPositions.get(codeTrail)?.totalShares,
    ).toBe(
      runB1.getLedgerSnapshot().physicalPositions.get(codeTrail)?.totalShares,
    );

    // 边界刻意重放 2 条已水合的 1m（10:01 与 10:02）验证幂等去重且绝不污染半截桶
    const boundaryDup1 = day2UpTo1003[day2UpTo1003.length - 1];
    const boundaryDup2 = day2UpTo1003[day2UpTo1003.length - 4];
    const dupRes1 = await runB2.ingestMinuteBar(boundaryDup1);
    const dupRes2 = await runB2.ingestMinuteBar(boundaryDup2);
    expect(dupRes1.status).toBe('duplicate');
    expect(dupRes1.steps).toHaveLength(0);
    expect(dupRes2.status).toBe('duplicate');
    expect(dupRes2.steps).toHaveLength(0);
    expect(runB2.getRuntimeStats().duplicateCount).toBe(2);

    // 无缝接续喂入 Day2 10:03、10:04 及之后全部 1m Bar
    for (const ev of [...day2After1003, ...day3To5MinuteEvents]) {
      const res = await runB2.ingestMinuteBar(ev);
      expect(res.status).not.toBe('out_of_order');
      expect(res.status).not.toBe('duplicate');
    }

    const fillsA = runA.getAllFills();
    const fillsB = runB2.getAllFills();

    // 验证切点后关键成交全部真实发生且半截桶开盘价 50.60（含 0.05% 滑点）精确保真：
    const pendingFillB = fillsB.find(
      (f) => f.securityCode === codePending && f.side === 'BUY',
    );
    expect(pendingFillB).toBeDefined();
    expect(pendingFillB!.effectiveTime.getTime()).toBe(
      new Date(`${day2}T10:05:00.000+08:00`).getTime(),
    );
    // 若半截桶丢失则会误用 10:03 open=51.30；精确衔接后价格必接近 50.60*(1+0.0005)=50.6253
    expect(pendingFillB!.priceLi).toBeLessThan(yuanToLi(51.0));

    // trail 依赖重建的高水位 12.00 在 10:05 触发移动止损并在 10:10 成交 SELL
    expect(
      fillsB.some((f) => f.securityCode === codeTrail && f.side === 'SELL'),
    ).toBe(true);
    // lock 冷却锁在 Day2..Day4 阻断，Day5 解锁后重新买入（2 次 BUY + 1 次 SELL）
    expect(
      fillsB.filter((f) => f.securityCode === codeLock && f.side === 'BUY'),
    ).toHaveLength(2);

    // 终极 0 厘等价断言（含切点后每一笔成交、拒单、逐日 NAV 与最终双层账本）
    expect(normalizeFillsForParity(fillsB)).toEqual(
      normalizeFillsForParity(fillsA),
    );
    expect(normalizeRejectionsForParity(runB2.getAllRejections())).toEqual(
      normalizeRejectionsForParity(runA.getAllRejections()),
    );
    expect(normalizeDailyNavForParity(runB2.getDailyNav())).toEqual(
      normalizeDailyNavForParity(runA.getDailyNav()),
    );
    expect(normalizeLedgerForParity(runB2.getLedgerSnapshot())).toEqual(
      normalizeLedgerForParity(runA.getLedgerSnapshot()),
    );
  });

  /* ─── 10. 1m 层幂等去重、乱序拦截与 discarded 1m 停牌推进测试 ─── */
  it('10. enforces 1m idempotency without polluting open buckets, blocks out-of-order 1m bars, and advances cross-section on discarded boundary 1m events', async () => {
    const codeA = '600000.SH';
    const codeB = '000001.SZ';
    const day = '2026-09-01';
    const captured5mBars: StrategyBar[] = [];

    const barRecorder: ContextBlackboardEvaluator = {
      id: 'test.s3a1b.bar_recorder',
      evaluate(_bb, slice) {
        for (const bar of slice.barsBySecurity.values()) {
          if (bar.period === 5) {
            captured5mBars.push(bar);
          }
        }
      },
    };

    const runtime = new RealtimePortfolioRuntime({
      tradableSecurityCodes: [codeA, codeB],
      decisionPeriods: [5],
      contextEvaluators: [barRecorder],
      strategies: [
        {
          strategyId: 's_1m_guard',
          schedule: {
            strategyId: 's_1m_guard',
            decisionTicks: ['BAR_CLOSE_5M'],
            exitTicks: [],
          },
          universeCodes: [codeA, codeB],
          optimizer: new PassThroughEventOptimizer(),
        },
      ],
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
      },
      enableSkipTickFastPath: false,
    });

    // 10A. 未闭合 [09:30, 09:35) 桶内重复喂入同一 1m（带极端高价 999 与巨量 999999）不得污染高低点与成交量
    const a0930 = toMinuteEvent(
      makeMinuteBar(
        codeA,
        day,
        '09:30',
        { open: 10, high: 10.2, low: 9.9, close: 10.1 },
        { volume: '100', amount: '1010' },
      ),
    );
    const a0931 = toMinuteEvent(
      makeMinuteBar(
        codeA,
        day,
        '09:31',
        { open: 10.1, high: 10.3, low: 10.0, close: 10.2 },
        { volume: '200', amount: '2040' },
      ),
    );
    const a0931PollutedDup = toMinuteEvent(
      makeMinuteBar(
        codeA,
        day,
        '09:31',
        { open: 990, high: 999, low: 1, close: 995 },
        { volume: '999999', amount: '9999999' },
      ),
    );
    const a0932 = toMinuteEvent(
      makeMinuteBar(
        codeA,
        day,
        '09:32',
        { open: 10.2, high: 10.4, low: 10.1, close: 10.3 },
        { volume: '300', amount: '3090' },
      ),
    );
    const a0933 = toMinuteEvent(
      makeMinuteBar(
        codeA,
        day,
        '09:33',
        { open: 10.3, high: 10.5, low: 10.2, close: 10.4 },
        { volume: '400', amount: '4160' },
      ),
    );
    const a0934 = toMinuteEvent(
      makeMinuteBar(
        codeA,
        day,
        '09:34',
        { open: 10.4, high: 10.6, low: 10.3, close: 10.5 },
        { volume: '500', amount: '5250' },
      ),
    );

    expect((await runtime.ingestMinuteBar(a0930)).status).toBe('buffered');
    expect((await runtime.ingestMinuteBar(a0931)).status).toBe('buffered');

    const dupInSlot = await runtime.ingestMinuteBar(a0931PollutedDup);
    expect(dupInSlot.status).toBe('duplicate');
    expect(dupInSlot.steps).toHaveLength(0);
    expect(runtime.getRuntimeStats().duplicateCount).toBe(1);

    // 跳过 09:32 先喂 09:33，再喂迟到的 09:32 -> 触发标的 1m 高水位乱序拦截
    expect((await runtime.ingestMinuteBar(a0933)).status).toBe('buffered');
    const oooWithinSlot = await runtime.ingestMinuteBar(a0932);
    expect(oooWithinSlot.status).toBe('out_of_order');
    expect(oooWithinSlot.steps).toHaveLength(0);
    expect(oooWithinSlot.reason).toBeDefined();
    expect(runtime.getRuntimeStats().outOfOrderCount).toBe(1);

    // 喂入 codeA 09:34 闭合 [09:30, 09:35)（应仅含 09:30/09:31/09:33/09:34 四根，未被重复 09:31 或乱序 09:32 污染）
    expect((await runtime.ingestMinuteBar(a0934)).status).toBe('buffered');

    // codeB 正常喂入 09:30..09:34，促成 09:35 横截面提交
    for (const hhmm of ['09:30', '09:31', '09:32', '09:33', '09:34']) {
      await runtime.ingestMinuteBar(
        toMinuteEvent(
          makeMinuteBar(
            codeB,
            day,
            hhmm,
            { open: 20, high: 20.2, low: 19.9, close: 20.1 },
            { volume: '100' },
          ),
        ),
      );
    }

    const barA0935 = captured5mBars.find(
      (b) =>
        b.securityCode === codeA &&
        b.timestamp.getTime() ===
          new Date(`${day}T09:35:00.000+08:00`).getTime(),
    );
    expect(barA0935).toBeDefined();
    expect(barA0935!.open).toBe(10);
    expect(barA0935!.high).toBe(10.6); // 未被 999 污染
    expect(barA0935!.low).toBe(9.9); // 未被 1 污染
    expect(barA0935!.close).toBe(10.5);
    expect(barA0935!.volume).toBe('1200'); // 100 + 200 + 400 + 500（不含重复 999999 与乱序 300）
    expect(barA0935!.type).toBe('incomplete');

    // 10B. 引擎高水位已提交至 09:35，喂入早于已提交高水位的过期 1m Bar（如前一日 14:55）-> out_of_order
    const stalePrevDay = toMinuteEvent(
      makeMinuteBar(codeB, '2026-08-31', '14:55', { open: 99, close: 99 }),
    );
    const oooCommitted = await runtime.ingestMinuteBar(stalePrevDay);
    expect(oooCommitted.status).toBe('out_of_order');
    expect(oooCommitted.steps).toHaveLength(0);
    expect(runtime.getRuntimeStats().outOfOrderCount).toBe(2);

    // 10C. 停牌 discarded 1m 推进：在 [09:35, 09:40) 期间 codeA 正常成交，codeB 全程 discarded
    for (const hhmm of ['09:35', '09:36', '09:37', '09:38', '09:39']) {
      await runtime.ingestMinuteBar(
        toMinuteEvent(
          makeMinuteBar(
            codeA,
            day,
            hhmm,
            { open: 10.5, close: 10.6 },
            { volume: '100' },
          ),
        ),
      );
    }
    // 此时 codeA 09:40 5m 已挂起等待 codeB
    expect(runtime.getRuntimeStats().pendingBucketCount).toBe(1);

    // codeB 在非边界分钟（09:35..09:38）收到 discarded -> 不提前释放横截面
    for (const hhmm of ['09:35', '09:36', '09:37', '09:38']) {
      const midDiscarded = await runtime.ingestMinuteBar(
        toMinuteEvent(
          makeMinuteBar(
            codeB,
            day,
            hhmm,
            { open: 20, close: 20 },
            { volume: '0' },
          ),
          'discarded',
        ),
      );
      expect(midDiscarded.status).toBe('buffered');
      expect(midDiscarded.steps).toHaveLength(0);
    }
    expect(runtime.getRuntimeStats().pendingBucketCount).toBe(1);

    // codeB 在 5m 闭合边界分钟 09:39 收到 discarded -> 自动转投 09:40 5m 缺席通知，横截面立即推进！
    const boundaryDiscarded = await runtime.ingestMinuteBar(
      toMinuteEvent(
        makeMinuteBar(
          codeB,
          day,
          '09:39',
          { open: 20, close: 20 },
          { volume: '0' },
        ),
        'discarded',
      ),
    );
    expect(boundaryDiscarded.status).toBe('committed');
    expect(boundaryDiscarded.steps).toHaveLength(1);
    expect(boundaryDiscarded.steps[0].effectiveTime.getTime()).toBe(
      new Date(`${day}T09:40:00.000+08:00`).getTime(),
    );
    expect(runtime.getRuntimeStats().pendingBucketCount).toBe(0);
    // 仅 codeA 出现于 09:40 切片，停牌的 codeB 缺席
    expect(
      captured5mBars
        .filter(
          (b) =>
            b.timestamp.getTime() ===
            new Date(`${day}T09:40:00.000+08:00`).getTime(),
        )
        .map((b) => b.securityCode),
    ).toEqual([codeA]);

    // 10D. 仅配置 1m 周期时自动安全旁路 RealtimePeriodBuilder（aggregationPeriods 为空）
    const minuteOnlyRuntime = new RealtimePortfolioRuntime({
      tradableSecurityCodes: [codeA],
      decisionPeriods: [1],
      strategies: [
        {
          strategyId: 's_1m_only',
          schedule: {
            strategyId: 's_1m_only',
            decisionTicks: ['BAR_CLOSE_30M'],
            exitTicks: [],
          },
          universeCodes: [codeA],
          optimizer: new PassThroughEventOptimizer(),
        },
      ],
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(50_000),
      },
      enableSkipTickFastPath: false,
    });
    expect(minuteOnlyRuntime.aggregationPeriods).toEqual([]);
    const directRes = await minuteOnlyRuntime.ingestMinuteBar(a0930);
    expect(directRes.status).toBe('committed');
    expect(directRes.steps).toHaveLength(1);
  });

  /* ─── 11. RealtimePeriodBuilder 终端桶（11:30 / 15:00）与外部上下文标的协同闭合测试 ─── */
  it('11. coordinates 11:30 and 15:00 terminal bucket closures with external context security in strict priority order', async () => {
    const codeA = '600000.SH';
    const codeB = '000001.SZ';
    const benchCode = '000300.SH';
    const day = '2026-10-12';

    const tickTrace: Array<{
      readonly effectiveMs: number;
      readonly tickKind: string;
      readonly benchDailyClose: number | undefined;
      readonly barClosesByCode: Readonly<Record<string, number>>;
      readonly barTypesByCode: Readonly<Record<string, string>>;
      readonly barVolumesByCode: Readonly<Record<string, string | null>>;
    }> = [];

    const traceEvaluator: ContextBlackboardEvaluator = {
      id: 'test.s3a1b.terminal_trace',
      evaluate(blackboard, slice) {
        const benchSeries = blackboard.get(
          createContextKey<readonly ProjectedStrategyBar[]>(
            contextSeriesKey(benchCode, 1440),
          ),
        );
        const benchDailyClose =
          benchSeries?.[benchSeries.length - 1]?.ohlc.effective?.close;
        const barClosesByCode: Record<string, number> = {};
        const barTypesByCode: Record<string, string> = {};
        const barVolumesByCode: Record<string, string | null> = {};
        for (const [code, bar] of slice.barsBySecurity) {
          barClosesByCode[code] = bar.close;
          barTypesByCode[code] = bar.type;
          barVolumesByCode[code] = bar.volume;
        }
        tickTrace.push({
          effectiveMs: slice.effectiveTime.getTime(),
          tickKind: slice.tickKind,
          benchDailyClose,
          barClosesByCode,
          barTypesByCode,
          barVolumesByCode,
        });
      },
    };

    const runtime = new RealtimePortfolioRuntime({
      tradableSecurityCodes: [codeA, codeB],
      externalContextTargets: [
        { securityCode: benchCode, period: 1440, windowBudget: 60 },
      ],
      decisionPeriods: [30, 1440],
      exitSurveillancePeriods: [5],
      contextEvaluators: [traceEvaluator],
      strategies: [
        {
          strategyId: 's_terminal',
          schedule: {
            strategyId: 's_terminal',
            decisionTicks: ['BAR_CLOSE_30M', 'MARKET_CLOSE_1500'],
            exitTicks: ['BAR_CLOSE_5M'],
          },
          universeCodes: [codeA, codeB],
          optimizer: new PassThroughEventOptimizer(),
        },
      ],
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
      },
      enableSkipTickFastPath: false,
    });

    const morningA = generateFullTradingDay1mBars({
      code: codeA,
      day,
      defaultPrice: 10.0,
      overrides: {
        '11:30': {
          open: 10.4,
          high: 10.5,
          low: 10.3,
          close: 10.45,
          volume: '5000',
        },
        '15:00': {
          open: 10.8,
          high: 10.9,
          low: 10.75,
          close: 10.88,
          volume: '8000',
        },
      },
    });
    const morningB = generateFullTradingDay1mBars({
      code: codeB,
      day,
      defaultPrice: 20.0,
      overrides: {
        '15:00': {
          open: 20.6,
          high: 20.7,
          low: 20.5,
          close: 20.66,
          volume: '6000',
        },
      },
    });
    const fullBench = generateFullTradingDay1mBars({
      code: benchCode,
      day,
      defaultPrice: 3600,
      overrides: {
        '15:00': {
          open: 3650,
          high: 3660,
          low: 3640,
          close: 3655,
          volume: '9000',
        },
      },
    });

    const morning1130Ms = new Date(`${day}T11:30:00.000+08:00`).getTime();
    const morning1131Ms = morning1130Ms + MINUTE_MS;
    const afternoon1500Ms = new Date(`${day}T15:00:00.000+08:00`).getTime();
    const afternoon1501Ms = afternoon1500Ms + MINUTE_MS;

    // 11A. 喂入早盘 09:30..11:29（全部常规 120 分钟），验证 11:29 绝不提前闭合 11:30 末根 5m/30m
    for (let i = 0; i < 120; i += 1) {
      await runtime.ingestMinuteBar(toMinuteEvent(morningA[i]));
      await runtime.ingestMinuteBar(toMinuteEvent(morningB[i]));
      await runtime.ingestMinuteBar(toMinuteEvent(fullBench[i]));
    }
    expect(
      tickTrace.some(
        (t) =>
          t.effectiveMs === morning1130Ms || t.effectiveMs === morning1131Ms,
      ),
    ).toBe(false);
    expect(runtime.getRuntimeStats().pendingBucketCount).toBe(0);

    // 11B. 喂入 11:30 早盘终端桶：
    // - codeA 正常封存（竞价 close=10.45，volume=5000 被吸收进 11:30 5m & 30m）
    // - codeB 终端桶 discarded（模拟午休无竞价打印，但 11:25..11:29 常规成分齐，仍须闭合出 complete 的 11:30 5m & 30m！）
    const a1130Res = await runtime.ingestMinuteBar(
      toMinuteEvent(morningA[120]),
    );
    expect(a1130Res.status).toBe('buffered');
    expect(a1130Res.steps).toHaveLength(0);

    await runtime.ingestMinuteBar(toMinuteEvent(fullBench[120]));

    const b1130Res = await runtime.ingestMinuteBar(
      toMinuteEvent(morningB[120], 'discarded'),
    );
    expect(b1130Res.status).toBe('committed');
    expect(b1130Res.steps.map((s) => s.tickKind)).toEqual([
      'BAR_CLOSE_5M',
      'BAR_CLOSE_30M',
    ]);

    const morningTerminalTicks = tickTrace.filter(
      (t) => t.effectiveMs === morning1131Ms,
    );
    expect(morningTerminalTicks.map((t) => t.tickKind)).toEqual([
      'BAR_CLOSE_5M',
      'BAR_CLOSE_30M',
    ]);
    // codeA 吸收 11:30 终端价 10.45 与成交量（5 常规*1000 + 终端 5000 = 10000）
    expect(morningTerminalTicks[0].barClosesByCode[codeA]).toBe(10.45);
    expect(morningTerminalTicks[0].barVolumesByCode[codeA]).toBe('10000');
    expect(morningTerminalTicks[0].barTypesByCode[codeA]).toBe('complete');
    // codeB 11:30 discarded 仍闭合为 complete（常规 5 根齐全，volume=5000）
    expect(morningTerminalTicks[0].barTypesByCode[codeB]).toBe('complete');
    expect(morningTerminalTicks[0].barVolumesByCode[codeB]).toBe('5000');
    // 早盘收盘严禁闭合日线 1440m
    expect(morningTerminalTicks[0].benchDailyClose).toBeUndefined();

    // 11C. 喂入午盘 13:00..14:59（120 分钟），验证 14:59 不提前闭合 15:00 5m/30m/1440m
    for (let i = 121; i < 241; i += 1) {
      await runtime.ingestMinuteBar(toMinuteEvent(morningA[i]));
      await runtime.ingestMinuteBar(toMinuteEvent(morningB[i]));
      await runtime.ingestMinuteBar(toMinuteEvent(fullBench[i]));
    }
    expect(
      tickTrace.some(
        (t) =>
          t.effectiveMs === afternoon1500Ms ||
          t.effectiveMs === afternoon1501Ms,
      ),
    ).toBe(false);

    // 11D. 15:00 尾盘终端桶：刻意先喂 codeA 与 codeB，最后喂外部上下文标的 benchCode！
    // 由于 benchCode 1440m 属同刻 15:01 背景板（优先级 0），在 benchCode 到达前 5m/30m/1440m 必须严格挂起等待！
    const a1500Res = await runtime.ingestMinuteBar(
      toMinuteEvent(morningA[241]),
    );
    expect(a1500Res.status).toBe('buffered');
    expect(a1500Res.steps).toHaveLength(0);

    const b1500Res = await runtime.ingestMinuteBar(
      toMinuteEvent(morningB[241]),
    );
    expect(b1500Res.status).toBe('buffered');
    expect(b1500Res.steps).toHaveLength(0);
    expect(tickTrace.some((t) => t.effectiveMs === afternoon1501Ms)).toBe(
      false,
    );

    // 外部上下文标的 benchCode 到达 15:00 -> 瞬间按 背景板(bench 1440m) -> 5m -> 30m -> 1440m 严格顺序协同闭合！
    const bench1500Res = await runtime.ingestMinuteBar(
      toMinuteEvent(fullBench[241]),
    );
    expect(bench1500Res.status).toBe('committed');
    expect(bench1500Res.steps.map((s) => s.tickKind)).toEqual([
      'BAR_CLOSE_5M',
      'BAR_CLOSE_30M',
      'MARKET_CLOSE_1500',
    ]);
    expect(runtime.getRuntimeStats().pendingBucketCount).toBe(0);

    const closeTicks = tickTrace.filter(
      (t) => t.effectiveMs === afternoon1501Ms,
    );
    expect(closeTicks.map((t) => t.tickKind)).toEqual([
      'BAR_CLOSE_5M',
      'BAR_CLOSE_30M',
      'MARKET_CLOSE_1500',
    ]);
    // 在最早释放的 BAR_CLOSE_5M 时，外部基准 benchCode 的 1440m（含 15:00 收盘价 3655）已写入黑板！
    expect(closeTicks[0].benchDailyClose).toBe(3655);
    expect(closeTicks[1].benchDailyClose).toBe(3655);
    expect(closeTicks[2].benchDailyClose).toBe(3655);
    // 1440m 日线（MARKET_CLOSE_1500）吸收 15:00 尾盘价与全部 242 桶成交量
    expect(closeTicks[2].barClosesByCode[codeA]).toBe(10.88);
    expect(closeTicks[2].barTypesByCode[codeA]).toBe('complete');
    expect(closeTicks[2].barClosesByCode[codeB]).toBe(20.66);
    // codeB 因 11:30 终端桶 discarded 少 1 桶（241/242），日线精确标记 incomplete
    expect(closeTicks[2].barTypesByCode[codeB]).toBe('incomplete');
  });

  /* ─── 12. P0-15：短周期 flushUpTo 后延迟 1m 帧仍补全长周期 OHLCV，全周期过期才拒收 ─── */
  it('12. allows delayed 1m bars to feed unfinished longer periods (30m/1440m) after 5m flushUpTo while ignoring expired 5m and still rejecting fully stale 1m', async () => {
    const codeA = '600000.SH';
    const codeB = '000001.SZ';
    const day = '2026-10-13';
    const capturedBars: StrategyBar[] = [];

    const recorder: ContextBlackboardEvaluator = {
      id: 'test.p0_15.recorder',
      evaluate(_bb, slice) {
        for (const bar of slice.barsBySecurity.values()) {
          capturedBars.push(bar);
        }
      },
    };

    const runtime = new RealtimePortfolioRuntime({
      tradableSecurityCodes: [codeA, codeB],
      decisionPeriods: [5, 30, 1440],
      contextEvaluators: [recorder],
      strategies: [
        {
          strategyId: 's_p0_15',
          schedule: {
            strategyId: 's_p0_15',
            decisionTicks: [
              'BAR_CLOSE_5M',
              'BAR_CLOSE_30M',
              'MARKET_CLOSE_1500',
            ],
            exitTicks: [],
          },
          universeCodes: [codeA, codeB],
          optimizer: new PassThroughEventOptimizer(),
        },
      ],
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
      },
      enableSkipTickFastPath: false,
    });

    const fullA = generateFullTradingDay1mBars({
      code: codeA,
      day,
      defaultPrice: 10,
    });
    const fullB = generateFullTradingDay1mBars({
      code: codeB,
      day,
      defaultPrice: 20,
      overrides: {
        '09:30': {
          open: 21.0,
          high: 21.4,
          low: 20.8,
          close: 21.2,
          volume: '1000',
        },
        '09:31': {
          open: 21.2,
          high: 23.5,
          low: 19.2,
          close: 21.5,
          volume: '2500',
        },
      },
    });

    // 先喂完 codeA 09:30..09:34，并通过 flushUpTo(09:35) 提交残缺 5m@09:35（推进水位到 09:35）
    for (let i = 0; i < 5; i += 1) {
      await runtime.ingestMinuteBar(toMinuteEvent(fullA[i]));
    }
    const ms0935 = new Date(`${day}T09:35:00.000+08:00`).getTime();
    const flushRes = await runtime.flushUpTo(ms0935);
    expect(flushRes.flushedBucketCount).toBe(1);
    expect(runtime.getRuntimeStats().lastCommittedEffectiveMs).toBe(ms0935);

    // 延迟喂入 codeB 的 09:30..09:34：30m 与 1440m 仍在聚集中，不得整根判 OUT_OF_ORDER 丢弃
    for (let i = 0; i < 5; i += 1) {
      const delayedRes = await runtime.ingestMinuteBar(toMinuteEvent(fullB[i]));
      expect(delayedRes.status).toBe('buffered');
      expect(delayedRes.steps).toHaveLength(0);
    }

    // 过期 5m@09:35 未重放、未污染横截面
    expect(
      capturedBars.some(
        (b) =>
          b.securityCode === codeB &&
          b.period === 5 &&
          b.timestamp.getTime() === ms0935,
      ),
    ).toBe(false);

    // 继续喂入当日其余 1m（09:35..15:00）
    for (let i = 5; i < fullA.length; i += 1) {
      await runtime.ingestMinuteBar(toMinuteEvent(fullA[i]));
      await runtime.ingestMinuteBar(toMinuteEvent(fullB[i]));
    }

    const ms1000 = new Date(`${day}T10:00:00.000+08:00`).getTime();
    const b30m = capturedBars.find(
      (b) =>
        b.securityCode === codeB &&
        b.period === 30 &&
        b.timestamp.getTime() === ms1000,
    );
    expect(b30m).toBeDefined();
    expect(b30m!.open).toBe(21.0);
    expect(b30m!.high).toBe(23.5);
    expect(b30m!.low).toBe(19.2);
    expect(b30m!.type).toBe('complete');

    const bDaily = capturedBars.find(
      (b) => b.securityCode === codeB && b.period === 1440,
    );
    expect(bDaily).toBeDefined();
    expect(bDaily!.open).toBe(21.0);
    expect(bDaily!.high).toBe(23.5);
    expect(bDaily!.low).toBe(19.2);
    expect(bDaily!.type).toBe('complete');

    // 当全部周期均已越过水位（15:01 已提交）时，过期历史 1m 仍返回 out_of_order
    const stalePrevDay = toMinuteEvent(
      makeMinuteBar(codeB, '2026-10-12', '09:30', { open: 19, close: 19 }),
    );
    const staleRes = await runtime.ingestMinuteBar(stalePrevDay);
    expect(staleRes.status).toBe('out_of_order');
  });

  /* ─── 13. P0-16a：盘中水合零 Bar 标的不提前提交 5m 残桶并推进水位 ─── */
  it('13. defers incomplete intraday hydration slot when a tradable security has zero 1m bars and completes on realtime catch-up', async () => {
    const codeA = '600000.SH';
    const codeB = '000001.SZ';
    const day = '2026-10-14';
    const committedSlices: Array<{
      readonly effectiveMs: number;
      readonly codes: readonly string[];
    }> = [];

    const sliceRecorder: ContextBlackboardEvaluator = {
      id: 'test.p0_16a.recorder',
      evaluate(_bb, slice) {
        committedSlices.push({
          effectiveMs: slice.effectiveTime.getTime(),
          codes: [...slice.barsBySecurity.keys()].sort(),
        });
      },
    };

    const runtime = new RealtimePortfolioRuntime({
      tradableSecurityCodes: [codeA, codeB],
      decisionPeriods: [5],
      contextEvaluators: [sliceRecorder],
      strategies: [
        {
          strategyId: 's_p0_16a',
          schedule: {
            strategyId: 's_p0_16a',
            decisionTicks: ['BAR_CLOSE_5M'],
            exitTicks: [],
          },
          universeCodes: [codeA, codeB],
          optimizer: new PassThroughEventOptimizer(),
        },
      ],
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
      },
      enableSkipTickFastPath: false,
    });

    const fullA = generateFullTradingDay1mBars({
      code: codeA,
      day,
      defaultPrice: 10,
    });
    const fullB = generateFullTradingDay1mBars({
      code: codeB,
      day,
      defaultPrice: 20,
    });

    const summary = await runtime.hydrate({
      events: [],
      intradayMinuteEvents: fullA.slice(0, 5).map((b) => toMinuteEvent(b)),
    });

    expect(summary.activeEventCount).toBe(0);
    expect(summary.stepCount).toBe(0);
    expect(summary.lastCommittedEffectiveMs).toBeNull();
    expect(committedSlices).toHaveLength(0);
    expect(runtime.getRuntimeStats().pendingBucketCount).toBe(1);

    // 实时补齐 codeB 的 09:30..09:34 后完整合桶提交 09:35
    for (let i = 0; i < 4; i += 1) {
      const res = await runtime.ingestMinuteBar(toMinuteEvent(fullB[i]));
      expect(res.status).toBe('buffered');
    }
    const commitRes = await runtime.ingestMinuteBar(toMinuteEvent(fullB[4]));
    expect(commitRes.status).toBe('committed');
    expect(commitRes.steps).toHaveLength(1);
    expect(runtime.getRuntimeStats().outOfOrderCount).toBe(0);
    expect(committedSlices).toEqual([
      {
        effectiveMs: new Date(`${day}T09:35:00.000+08:00`).getTime(),
        codes: [codeB, codeA],
      },
    ]);
  });

  /* ─── 14. P0-16b：盘中水合跨闭合边界滞后整槽（A 到 10:04，B 停 09:59）不吞 B 的 10:00..10:04 ─── */
  it('14. commits complete earlier intraday slots while deferring trailing slot when lagging security stopped cleanly on previous boundary', async () => {
    const codeA = '600000.SH';
    const codeB = '000001.SZ';
    const day = '2026-10-15';
    const committedSlices: Array<{
      readonly effectiveMs: number;
      readonly codes: readonly string[];
    }> = [];

    const sliceRecorder: ContextBlackboardEvaluator = {
      id: 'test.p0_16b.recorder',
      evaluate(_bb, slice) {
        committedSlices.push({
          effectiveMs: slice.effectiveTime.getTime(),
          codes: [...slice.barsBySecurity.keys()].sort(),
        });
      },
    };

    const runtime = new RealtimePortfolioRuntime({
      tradableSecurityCodes: [codeA, codeB],
      decisionPeriods: [5],
      contextEvaluators: [sliceRecorder],
      strategies: [
        {
          strategyId: 's_p0_16b',
          schedule: {
            strategyId: 's_p0_16b',
            decisionTicks: ['BAR_CLOSE_5M'],
            exitTicks: [],
          },
          universeCodes: [codeA, codeB],
          optimizer: new PassThroughEventOptimizer(),
        },
      ],
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
      },
      enableSkipTickFastPath: false,
    });

    const fullA = generateFullTradingDay1mBars({
      code: codeA,
      day,
      defaultPrice: 10,
    });
    const fullB = generateFullTradingDay1mBars({
      code: codeB,
      day,
      defaultPrice: 20,
    });

    // A 到达 10:04（35 根：09:35..10:05 共 7 个 5m 桶），B 停在 09:59（30 根：09:35..10:00 共 6 个 5m 桶）
    const summary = await runtime.hydrate({
      events: [],
      intradayMinuteEvents: [
        ...fullA.slice(0, 35).map((b) => toMinuteEvent(b)),
        ...fullB.slice(0, 30).map((b) => toMinuteEvent(b)),
      ],
    });

    const ms1000 = new Date(`${day}T10:00:00.000+08:00`).getTime();
    const ms1005 = new Date(`${day}T10:05:00.000+08:00`).getTime();

    expect(summary.stepCount).toBe(6);
    expect(summary.lastCommittedEffectiveMs).toBe(ms1000);
    expect(runtime.getRuntimeStats().pendingBucketCount).toBe(1);
    expect(committedSlices).toHaveLength(6);

    // 实时补齐 B 的 10:00..10:04（数组下标 30..34）：不得被 OUT_OF_ORDER 拒收，并在 10:04 完整提交 10:05
    for (let i = 30; i < 34; i += 1) {
      const res = await runtime.ingestMinuteBar(toMinuteEvent(fullB[i]));
      expect(res.status).toBe('buffered');
    }
    const commit1005 = await runtime.ingestMinuteBar(toMinuteEvent(fullB[34]));
    expect(commit1005.status).toBe('committed');
    expect(commit1005.steps).toHaveLength(1);
    expect(runtime.getRuntimeStats().outOfOrderCount).toBe(0);
    expect(committedSlices[6]).toEqual({
      effectiveMs: ms1005,
      codes: [codeB, codeA],
    });
  });

  /* ─── 15. 11:30 / 15:00 午休与收盘混合周期（1m/5m/15m/30m/60m/1440m）预期键精准对齐 ─── */
  it('15. handles 11:30 and 15:00 boundary expectations across 1m/5m/15m/30m/60m/1440m without deadlock or waiting for 1440m at lunch', async () => {
    const codeA = '600000.SH';
    const day = '2026-10-16';
    const tickOrder: Array<{
      readonly effectiveMs: number;
      readonly tickKind: string;
      readonly periodsInSlice: readonly number[];
    }> = [];

    const runtime = new RealtimePortfolioRuntime({
      tradableSecurityCodes: [codeA],
      decisionPeriods: [15, 30, 60, 1440],
      exitSurveillancePeriods: [5],
      contextPeriods: [1],
      contextEvaluators: [
        {
          id: 'test.boundary.recorder',
          evaluate(_bb, slice) {
            tickOrder.push({
              effectiveMs: slice.effectiveTime.getTime(),
              tickKind: slice.tickKind,
              periodsInSlice: [...slice.barsBySecurity.values()].map(
                (b) => b.period,
              ),
            });
          },
        },
      ],
      strategies: [
        {
          strategyId: 's_boundary',
          schedule: {
            strategyId: 's_boundary',
            decisionTicks: ['BAR_CLOSE_30M', 'MARKET_CLOSE_1500'],
            exitTicks: ['BAR_CLOSE_5M'],
          },
          universeCodes: [codeA],
          optimizer: new PassThroughEventOptimizer(),
        },
      ],
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
      },
      enableSkipTickFastPath: false,
    });

    const fullDay = generateFullTradingDay1mBars({
      code: codeA,
      day,
      defaultPrice: 10.0,
    });

    // 1. 喂入 09:30..11:29（11:29 1m 的 effectiveMs 恰为 11:30）：严禁卡死等待 5m/15m/30m/60m
    for (let i = 0; i < 120; i += 1) {
      await runtime.ingestMinuteBar(toMinuteEvent(fullDay[i]));
    }
    const morning1130Ms = new Date(`${day}T11:30:00.000+08:00`).getTime();
    const morning1131Ms = morning1130Ms + MINUTE_MS;
    expect(runtime.getRuntimeStats().pendingBucketCount).toBe(0);
    expect(runtime.getRuntimeStats().lastCommittedEffectiveMs).toBe(
      morning1130Ms,
    );

    // 2. 喂入 11:30 午休终端 1m（effectiveMs=11:31）：5m/15m/30m/60m 立即闭合且不等待 1440m
    const lunchRes = await runtime.ingestMinuteBar(toMinuteEvent(fullDay[120]));
    expect(lunchRes.status).toBe('committed');
    expect(runtime.getRuntimeStats().pendingBucketCount).toBe(0);
    expect(runtime.getRuntimeStats().lastCommittedEffectiveMs).toBe(
      morning1131Ms,
    );
    const lunchTicks = tickOrder.filter((t) => t.effectiveMs === morning1131Ms);
    expect(lunchTicks.map((t) => t.tickKind)).toEqual([
      'BAR_CLOSE_5M',
      'BAR_CLOSE_30M',
    ]);

    // 3. 喂入 13:00..14:59（14:59 1m 的 effectiveMs 恰为 15:00）：15:00 背景 1m 立即提交不卡死
    for (let i = 121; i < 241; i += 1) {
      await runtime.ingestMinuteBar(toMinuteEvent(fullDay[i]));
    }
    const close1500Ms = new Date(`${day}T15:00:00.000+08:00`).getTime();
    const close1501Ms = close1500Ms + MINUTE_MS;
    expect(runtime.getRuntimeStats().pendingBucketCount).toBe(0);
    expect(runtime.getRuntimeStats().lastCommittedEffectiveMs).toBe(
      close1500Ms,
    );

    // 4. 喂入 15:00 收盘终端 1m（effectiveMs=15:01）：5m -> 30m(含15/30/60) -> MARKET_CLOSE_1500(1440m) 无重复/无遗漏收口
    const closeRes = await runtime.ingestMinuteBar(toMinuteEvent(fullDay[241]));
    expect(closeRes.status).toBe('committed');
    expect(runtime.getRuntimeStats().pendingBucketCount).toBe(0);
    expect(runtime.getRuntimeStats().lastCommittedEffectiveMs).toBe(
      close1501Ms,
    );
    const closeTicks = tickOrder.filter((t) => t.effectiveMs === close1501Ms);
    expect(closeTicks.map((t) => t.tickKind)).toEqual([
      'BAR_CLOSE_5M',
      'BAR_CLOSE_30M',
      'MARKET_CLOSE_1500',
    ]);
  });

  /* ─── 16. 跨多交易日有界幂等缓存裁剪 & 当日判重保真 ─── */
  it('16. prunes committed historical-day idempotency keys on cross-day rollovers while preserving same-day duplicate detection', async () => {
    const codeA = '600000.SH';
    const tradingDays = [
      '2026-10-12',
      '2026-10-13',
      '2026-10-14',
      '2026-10-15',
      '2026-10-16',
    ];

    const runtime = new RealtimePortfolioRuntime({
      tradableSecurityCodes: [codeA],
      decisionPeriods: [30, 1440],
      exitSurveillancePeriods: [5],
      strategies: [
        {
          strategyId: 's_dedup_bound',
          schedule: {
            strategyId: 's_dedup_bound',
            decisionTicks: ['BAR_CLOSE_30M', 'MARKET_CLOSE_1500'],
            exitTicks: ['BAR_CLOSE_5M'],
          },
          universeCodes: [codeA],
          optimizer: new PassThroughEventOptimizer(),
        },
      ],
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
      },
      enableSkipTickFastPath: true,
    });

    let lastDayBars: readonly StrategyBar[] = [];
    for (const day of tradingDays) {
      const bars = generateFullTradingDay1mBars({
        code: codeA,
        day,
        defaultPrice: 10.0,
      });
      for (const bar of bars) {
        const res = await runtime.ingestMinuteBar(toMinuteEvent(bar));
        expect(res.status).not.toBe('duplicate');
        expect(res.status).not.toBe('out_of_order');
      }
      lastDayBars = bars;
    }

    // 跨 5 个交易日（5 * 242 = 1210 根 1m）后，缓存仅保留当前交易日（<= 1 日容量，不再单调累积前 4 日）
    const cacheStats = runtime.getIdempotencyCacheStats();
    expect(cacheStats.minuteKeyCount).toBe(242);
    expect(cacheStats.barKeyCount).toBeLessThan(100);

    // 当日重复 1m Bar 仍准确判重为 duplicate
    const sameDayDup = await runtime.ingestMinuteBar(
      toMinuteEvent(lastDayBars[241]),
    );
    expect(sameDayDup.status).toBe('duplicate');
    expect(runtime.getRuntimeStats().duplicateCount).toBe(1);
  });

  /* ─── 17. RealtimePortfolioRuntime t0SecurityCodes 透传同日止损出场 ─── */
  it('17. forwards t0SecurityCodes in RealtimePortfolioRuntime for same-day 5m exit on T+0 ETFs', async () => {
    const t0Code = '518880.SH';
    const day = '2026-10-19';
    const entryTime = new Date(`${day}T10:00:00.000+08:00`);
    const entryFillTime = new Date(`${day}T10:05:00.000+08:00`);
    const stopTime = new Date(`${day}T10:10:00.000+08:00`);
    const fillTime = new Date(`${day}T10:15:00.000+08:00`);

    const runtime = new RealtimePortfolioRuntime({
      tradableSecurityCodes: [t0Code],
      t0SecurityCodes: [t0Code],
      decisionPeriods: [30],
      exitSurveillancePeriods: [5],
      executionMode: 'next_bar_open',
      rebalancer: new TargetWeightDiffRebalancer({
        allowFractionalShares: true,
        feeEnabled: false,
      }),
      brokerOptions: {
        executionMode: 'next_bar_open',
        feeEnabled: false,
      },
      strategies: [
        {
          strategyId: 's_rt_t0',
          schedule: {
            strategyId: 's_rt_t0',
            decisionTicks: ['BAR_CLOSE_30M'],
            exitTicks: ['BAR_CLOSE_5M'],
          },
          universeCodes: [t0Code],
          crossSectionalPlugin: {
            id: 'plugin.rt.t0.buy',
            evaluate: ({ slice }) => {
              if (slice.effectiveTime.getTime() !== entryTime.getTime()) {
                return [];
              }
              return [
                {
                  strategyId: 's_rt_t0',
                  securityCode: t0Code,
                  effectiveTime: entryTime,
                  source: 'ALPHA',
                  mode: 'EVENT',
                  targetWeight: 0.5,
                  priorityScore: 100,
                  entryAnchors: createEntryAnchorEnvelope({
                    signalAnchorPriceLi: yuanToLi(5.0),
                    originPluginId: 'plugin.rt.t0.buy',
                  }),
                },
              ];
            },
          },
          optimizer: new PassThroughEventOptimizer(),
          exitPlugins: [
            new PriceLevelPositionExitPlugin({
              rules: [{ kind: 'stop', lossRatio: 0.03 }],
              executionMode: 'next_bar_open',
              enforceT1: true,
            }),
          ],
        },
      ],
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
      },
      enableSkipTickFastPath: false,
    });

    await runtime.ingestBar({
      securityCode: t0Code,
      period: 5,
      barTimestampMs: entryTime.getTime(),
      effectiveMs: entryTime.getTime(),
      bar: makeIntradayBar(t0Code, 5, day, '10:00', 5.0, 5.0),
    });
    await runtime.ingestBar({
      securityCode: t0Code,
      period: 30,
      barTimestampMs: entryTime.getTime(),
      effectiveMs: entryTime.getTime(),
      bar: makeIntradayBar(t0Code, 30, day, '10:00', 5.0, 5.0),
    });
    await runtime.ingestBar({
      securityCode: t0Code,
      period: 5,
      barTimestampMs: entryFillTime.getTime(),
      effectiveMs: entryFillTime.getTime(),
      bar: makeIntradayBar(t0Code, 5, day, '10:05', 5.0, 5.0),
    });
    await runtime.ingestBar({
      securityCode: t0Code,
      period: 5,
      barTimestampMs: stopTime.getTime(),
      effectiveMs: stopTime.getTime(),
      bar: makeIntradayBar(t0Code, 5, day, '10:10', 5.0, 4.8),
    });
    await runtime.ingestBar({
      securityCode: t0Code,
      period: 5,
      barTimestampMs: fillTime.getTime(),
      effectiveMs: fillTime.getTime(),
      bar: makeIntradayBar(t0Code, 5, day, '10:15', 4.79, 4.79),
    });

    const fills = runtime.getAllFills();
    expect(fills.filter((f) => f.side === 'BUY')).toHaveLength(1);
    expect(fills.filter((f) => f.side === 'SELL')).toHaveLength(1);
    expect(runtime.getAllRejections()).toHaveLength(0);
  });

  it('prewarms CrossSectionalPlugin.prewarmSlice by (effectiveMs, tickKind) in order with 0 prewarm fills and seamless active evaluate', async () => {
    const codeA = '510300.SH';
    const codeB = '511010.SH';
    const ctxCode = '000001.SH';

    const prewarmCalls: Array<{
      readonly effectiveMs: number;
      readonly tickKind: string;
      readonly codes: readonly string[];
      readonly sliceFrozen: boolean;
      readonly blackboardFrozen: boolean;
      readonly ctxSeriesLen: number;
    }> = [];
    const evaluateCalls: Array<{
      readonly effectiveMs: number;
      readonly prewarmSeenCount: number;
    }> = [];

    const runtime = new RealtimePortfolioRuntime({
      tradableSecurityCodes: [codeA, codeB],
      externalContextTargets: [
        { securityCode: ctxCode, period: 1440, windowBudget: 20 },
      ],
      decisionPeriods: [1440],
      exitSurveillancePeriods: [5],
      executionMode: 'next_bar_open',
      rebalancer: new TargetWeightDiffRebalancer({
        allowFractionalShares: true,
        feeEnabled: false,
      }),
      brokerOptions: {
        executionMode: 'next_bar_open',
        feeEnabled: false,
      },
      ledgerOptions: {
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: yuanToLi(100_000),
      },
      strategies: [
        {
          strategyId: 's_cs_prewarm',
          schedule: {
            strategyId: 's_cs_prewarm',
            decisionTicks: ['MARKET_CLOSE_1500'],
            exitTicks: ['BAR_CLOSE_5M'],
          },
          universeCodes: [codeA, codeB],
          crossSectionalPlugin: {
            id: 'plugin.test.cs_prewarm',
            prewarmSlice: (slice) => {
              const ctxSeries = slice.blackboard.get(
                createContextKey<readonly ProjectedStrategyBar[]>(
                  contextSeriesKey(ctxCode, 1440),
                ),
              );
              prewarmCalls.push({
                effectiveMs: slice.effectiveTime.getTime(),
                tickKind: slice.tickKind,
                codes: [...slice.barsBySecurity.keys()].sort(),
                sliceFrozen: Object.isFrozen(slice),
                blackboardFrozen:
                  typeof (
                    slice.blackboard as unknown as { isFrozen?: () => boolean }
                  ).isFrozen === 'function'
                    ? (
                        slice.blackboard as unknown as {
                          isFrozen: () => boolean;
                        }
                      ).isFrozen()
                    : false,
                ctxSeriesLen: ctxSeries?.length ?? 0,
              });
            },
            evaluate: ({ slice }) => {
              evaluateCalls.push({
                effectiveMs: slice.effectiveTime.getTime(),
                prewarmSeenCount: prewarmCalls.length,
              });
              if (prewarmCalls.length < 2) {
                return [];
              }
              return [
                {
                  strategyId: 's_cs_prewarm',
                  securityCode: codeA,
                  effectiveTime: slice.effectiveTime,
                  source: 'ALPHA',
                  mode: 'WEIGHT',
                  targetWeight: 0.5,
                  priorityScore: 100,
                },
              ];
            },
          },
          optimizer: new PassThroughEventOptimizer(),
        },
      ],
    });

    const d1DailyA = makeDailyBar(codeA, '2026-09-01', 4.0, 4.05);
    const d1DailyB = makeDailyBar(codeB, '2026-09-01', 100.0, 100.1);
    const d1Ctx = makeDailyBar(ctxCode, '2026-09-01', 3000, 3010);
    const d1FiveMinA = makeIntradayBar(
      codeA,
      5,
      '2026-09-01',
      '14:55',
      4.04,
      4.05,
    );

    const d2DailyA = makeDailyBar(codeA, '2026-09-02', 4.05, 4.1);
    const d2DailyB = makeDailyBar(codeB, '2026-09-02', 100.1, 100.2);
    const d2Ctx = makeDailyBar(ctxCode, '2026-09-02', 3010, 3025);

    const d3DailyA = makeDailyBar(codeA, '2026-09-03', 4.1, 4.15);
    const d3DailyB = makeDailyBar(codeB, '2026-09-03', 100.2, 100.3);
    const d3Ctx = makeDailyBar(ctxCode, '2026-09-03', 3025, 3030);

    const d4DailyA = makeDailyBar(codeA, '2026-09-04', 4.2, 4.25);
    const d4DailyB = makeDailyBar(codeB, '2026-09-04', 100.3, 100.4);
    const d4Ctx = makeDailyBar(ctxCode, '2026-09-04', 3030, 3040);

    const activeFromEffectiveMs = toEvent(d3DailyA).effectiveMs;

    const summary = await runtime.hydrate({
      activeFromEffectiveMs,
      historicalEvents: [
        toEvent(d1FiveMinA),
        toEvent(d1Ctx),
        toEvent(d1DailyA),
        toEvent(d1DailyB, 'discarded'),
        toEvent(d2Ctx),
        toEvent(d2DailyA),
        toEvent(d2DailyB),
        toEvent(d3Ctx),
        toEvent(d3DailyA),
        toEvent(d3DailyB),
      ],
    });

    expect(prewarmCalls).toEqual([
      {
        effectiveMs: toEvent(d1DailyA).effectiveMs,
        tickKind: 'MARKET_CLOSE_1500',
        codes: [codeA],
        sliceFrozen: true,
        blackboardFrozen: true,
        ctxSeriesLen: 1,
      },
      {
        effectiveMs: toEvent(d2DailyA).effectiveMs,
        tickKind: 'MARKET_CLOSE_1500',
        codes: [codeA, codeB],
        sliceFrozen: true,
        blackboardFrozen: true,
        ctxSeriesLen: 2,
      },
    ]);
    expect(evaluateCalls).toEqual([
      {
        effectiveMs: toEvent(d3DailyA).effectiveMs,
        prewarmSeenCount: 2,
      },
    ]);
    expect(summary.stepCount).toBe(1);
    expect(summary.fillCount).toBe(0);
    expect(summary.hasPendingNextBarBatch).toBe(true);

    // Day 4 live bar (5m 15:00 terminal + daily 15:01) executes the pending next_bar_open buy order cleanly
    await runtime.ingestBar(toEvent(d4Ctx));
    await runtime.ingestBar(
      toEvent(makeIntradayBar(codeA, 5, '2026-09-04', '15:00', 4.2, 4.25)),
    );
    await runtime.ingestBar(
      toEvent(makeIntradayBar(codeB, 5, '2026-09-04', '15:00', 100.3, 100.4)),
    );
    await runtime.ingestBar(toEvent(d4DailyA));
    const ingestD4B = await runtime.ingestBar(toEvent(d4DailyB));
    expect(ingestD4B.status).toBe('committed');
    expect(runtime.getAllFills().filter((f) => f.side === 'BUY')).toHaveLength(
      1,
    );
  });

  it('Phase 4 seam #1 & #2: preserves MARKET_OPEN_0930 priority=1 and restores checkpoint with monotonic (effectiveMs, tickPriority) filtering and optional openingAuctionEvents', async () => {
    const { BACKGROUND_TICK_PRIORITY, TICK_KIND_PRIORITY } = await import(
      '../engine/panel-slice.constants'
    );
    expect(BACKGROUND_TICK_PRIORITY).toBe(0);
    expect(TICK_KIND_PRIORITY.MARKET_OPEN_0930).toBe(1);
    expect(TICK_KIND_PRIORITY.BAR_CLOSE_5M).toBe(2);

    const code = '510300.SH';
    const d1Bar = makeDailyBar(code, '2026-09-01', 4.0, 4.1);
    const d2Bar = makeDailyBar(code, '2026-09-02', 4.1, 4.2);

    const makeRuntime = () =>
      new RealtimePortfolioRuntime({
        tradableSecurityCodes: [code],
        decisionPeriods: [1440],
        executionMode: 'next_bar_open',
        strategies: [
          {
            strategyId: 's1',
            schedule: {
              strategyId: 's1',
              decisionTicks: ['MARKET_CLOSE_1500'],
              exitTicks: ['MARKET_CLOSE_1500'],
            },
            universeCodes: [code],
            timeSeriesPlugins: [],
            optimizer: new PassThroughEventOptimizer(),
          },
        ],
        ledgerOptions: {
          cashPoolMode: 'SHARED_POOL',
          initialCashLi: 100_000_000n,
          strategyIds: ['s1'],
        },
        brokerOptions: { executionMode: 'next_bar_open', feeEnabled: false },
      });

    const continuous = makeRuntime();
    await continuous.hydrate({
      historicalEvents: [toEvent(d1Bar)],
      activeFromEffectiveMs: toEvent(d1Bar).effectiveMs,
    });
    const ckpt = continuous.exportStateCheckpoint();
    const expectedHash = continuous.computeManifestHash();
    expect(ckpt.manifestHash).toBe(expectedHash);
    expect(ckpt.runtime?.lastCommittedEffectiveMs).toBe(
      toEvent(d1Bar).effectiveMs,
    );
    expect(ckpt.runtime?.lastCommittedTickPriority).toBe(
      TICK_KIND_PRIORITY.MARKET_CLOSE_1500,
    );

    const resumed = makeRuntime();
    const summary = await resumed.hydrateFromCheckpoint({
      checkpoint: ckpt,
      historicalEvents: [toEvent(d1Bar), toEvent(d2Bar)],
      // openingAuctionEvents intentionally omitted (defaults to [])
    });
    expect(summary.prewarmEventCount).toBe(1);
    expect(summary.activeEventCount).toBe(1);
    expect(summary.stepCount).toBe(1);
    expect(resumed.getRuntimeStats().lastCommittedEffectiveMs).toBe(
      toEvent(d2Bar).effectiveMs,
    );
    expect(resumed.getRuntimeStats().lastCommittedTickPriority).toBe(
      TICK_KIND_PRIORITY.MARKET_CLOSE_1500,
    );

    // Confirm Phase 4 seam: MARKET_OPEN_0930 at 09:25:00 precedes 09:31 1m and 09:35 5m strictly
    const open0925Ms = Date.parse('2026-09-03T09:25:00.000+08:00');
    const bar0935Ms = Date.parse('2026-09-03T09:35:00.000+08:00');
    expect(open0925Ms).toBeLessThan(bar0935Ms);
    expect(TICK_KIND_PRIORITY.MARKET_OPEN_0930).toBeLessThan(
      TICK_KIND_PRIORITY.BAR_CLOSE_5M,
    );
  });
});
