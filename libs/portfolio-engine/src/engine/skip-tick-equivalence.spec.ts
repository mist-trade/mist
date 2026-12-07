import type { StrategyBar } from '@app/market-data';
import { yuanToLi, type FactorPlugin, type Li } from '@app/strategy';
import {
  AllInSingleAssetSizer,
  InMemoryRiskLockoutRegistry,
  MultiAssetBroker,
  PassThroughEventOptimizer,
  PortfolioEngine,
  PortfolioLedger,
  TickBlackboard,
  createContextKey,
  createEntryAnchorEnvelope,
  type ContextBlackboardEvaluator,
  type EngineTickKind,
  type PanelSlice,
  type PositionExitPlugin,
} from '@app/portfolio-engine';

function makeBar(
  securityCode: string,
  ohlc: { open: number; high: number; low: number; close: number },
  timestamp: Date,
  options: { period?: number; isSuspended?: boolean } = {},
): StrategyBar {
  return {
    securityCode,
    source: 'tdx',
    period: options.period ?? 1440,
    timestamp,
    type: 'complete',
    open: ohlc.open,
    high: ohlc.high,
    low: ohlc.low,
    close: ohlc.close,
    volume: options.isSuspended ? '0' : '1000000',
    amount: options.isSuspended ? '0' : String(ohlc.close * 1_000_000),
    ...(options.isSuspended !== undefined
      ? { isSuspended: options.isSuspended }
      : {}),
  };
}

interface RawSliceSpec {
  readonly effectiveTime: Date;
  readonly tickKind: EngineTickKind;
  readonly bars: readonly StrategyBar[];
}

function buildFreshSlice(spec: RawSliceSpec): PanelSlice {
  const barsBySecurity = new Map<string, StrategyBar>();
  const tradableMask = new Map<string, boolean>();
  for (const b of spec.bars) {
    barsBySecurity.set(b.securityCode, b);
    tradableMask.set(b.securityCode, b.isSuspended !== true);
  }
  return {
    effectiveTime: new Date(spec.effectiveTime.getTime()),
    tickKind: spec.tickKind,
    barsBySecurity,
    tradableMask,
    blackboard: new TickBlackboard(),
  };
}

function shanghaiTime(day: string, hhmm: string): Date {
  return new Date(`${day}T${hhmm}:00+08:00`);
}

/**
 * 构造覆盖 9 个交易日（含高频 5m 切片 + 日终 15:00 切片）的综合场景：
 * - Day 1..2: 全空仓多根 5m（高频触发 Skip-Tick Fast Path），Day 2 收盘策略 A 发出 BUY，跨日 next_bar_open 挂单；
 * - Day 3: 09:35 5m 成交买入（触发 T+1 冻结），10:00 5m 触发风控出场但被 T+1 阻断（拒单）；
 * - Day 4: 09:35 5m 一字跌停（-10%），风控出场卖单被顺延（SELL_BLOCKED_LIMIT_DOWN）；
 * - Day 5: 全天停牌，顺延卖单继续滞留（SELL_DEFERRED_SUSPENDED），策略 B 尝试在停牌标的买入被拒；
 * - Day 6: 复牌开板，09:35 5m 自动结算顺延卖单并恢复空仓，后续 5m 重新命中 Skip-Tick Fast Path；
 * - Day 7: 09:35 5m 标的 B 一字涨停（校验空仓快进期间 broker.observeSliceBars 未漏掉前收基准），买单被涨停拦截；
 * - Day 8..9: 策略 B 正常买入、持仓跨日、次日 5m 止盈清仓并触发 SAME_DAY_ONLY 冷却锁，随后空仓 5m 再次快进。
 */
function buildComplexScenarioSlices(): readonly RawSliceSpec[] {
  const slices: RawSliceSpec[] = [];
  const intradayTimes = [
    '09:35',
    '09:40',
    '10:00',
    '10:30',
    '11:30',
    '13:30',
    '14:30',
    '15:00',
  ];

  // Day 1 (2026-06-01): 全空仓平淡交易日（8 根 5m + 1 根日线）
  for (const t of intradayTimes) {
    slices.push({
      effectiveTime: shanghaiTime('2026-06-01', t),
      tickKind: 'BAR_CLOSE_5M',
      bars: [
        makeBar(
          '600001.SH',
          { open: 10.0, high: 10.05, low: 9.95, close: 10.0 },
          shanghaiTime('2026-06-01', t),
          { period: 5 },
        ),
        makeBar(
          '600002.SH',
          { open: 20.0, high: 20.1, low: 19.9, close: 20.0 },
          shanghaiTime('2026-06-01', t),
          { period: 5 },
        ),
      ],
    });
  }
  slices.push({
    effectiveTime: shanghaiTime('2026-06-01', '00:00'),
    tickKind: 'MARKET_CLOSE_1500',
    bars: [
      makeBar(
        '600001.SH',
        { open: 10.0, high: 10.1, low: 9.9, close: 10.0 },
        shanghaiTime('2026-06-01', '00:00'),
      ),
      makeBar(
        '600002.SH',
        { open: 20.0, high: 20.2, low: 19.8, close: 20.0 },
        shanghaiTime('2026-06-01', '00:00'),
      ),
    ],
  });

  // Day 2 (2026-06-02): 空仓 5m 后，15:00 策略 A 在 600001.SH 发出 BUY（挂起至 Day 3 开盘）
  for (const t of intradayTimes) {
    slices.push({
      effectiveTime: shanghaiTime('2026-06-02', t),
      tickKind: 'BAR_CLOSE_5M',
      bars: [
        makeBar(
          '600001.SH',
          { open: 10.0, high: 10.08, low: 9.96, close: 10.02 },
          shanghaiTime('2026-06-02', t),
          { period: 5 },
        ),
        makeBar(
          '600002.SH',
          { open: 20.0, high: 20.1, low: 19.95, close: 20.0 },
          shanghaiTime('2026-06-02', t),
          { period: 5 },
        ),
      ],
    });
  }
  slices.push({
    effectiveTime: shanghaiTime('2026-06-02', '00:00'),
    tickKind: 'MARKET_CLOSE_1500',
    bars: [
      makeBar(
        '600001.SH',
        { open: 10.0, high: 10.1, low: 9.95, close: 10.0 },
        shanghaiTime('2026-06-02', '00:00'),
      ),
      makeBar(
        '600002.SH',
        { open: 20.0, high: 20.1, low: 19.9, close: 20.0 },
        shanghaiTime('2026-06-02', '00:00'),
      ),
    ],
  });

  // Day 3 (2026-06-03): 09:35 5m 成交买入 600001.SH @ 10.10；10:00 5m 跌至 9.40 触发止损，但当日 T+1 冻结拒卖
  for (const t of intradayTimes) {
    const px = t === '09:35' ? 10.1 : t === '10:00' ? 9.4 : 10.0;
    slices.push({
      effectiveTime: shanghaiTime('2026-06-03', t),
      tickKind: 'BAR_CLOSE_5M',
      bars: [
        makeBar(
          '600001.SH',
          { open: px, high: px + 0.05, low: px - 0.05, close: px },
          shanghaiTime('2026-06-03', t),
          { period: 5 },
        ),
        makeBar(
          '600002.SH',
          { open: 20.0, high: 20.1, low: 19.9, close: 20.0 },
          shanghaiTime('2026-06-03', t),
          { period: 5 },
        ),
      ],
    });
  }
  slices.push({
    effectiveTime: shanghaiTime('2026-06-03', '00:00'),
    tickKind: 'MARKET_CLOSE_1500',
    bars: [
      makeBar(
        '600001.SH',
        { open: 10.1, high: 10.15, low: 9.35, close: 10.0 },
        shanghaiTime('2026-06-03', '00:00'),
      ),
      makeBar(
        '600002.SH',
        { open: 20.0, high: 20.1, low: 19.9, close: 20.0 },
        shanghaiTime('2026-06-03', '00:00'),
      ),
    ],
  });

  // Day 4 (2026-06-04): 600001.SH 全天一字跌停 9.00（前收 10.00）-> 09:35 触发风控止损，09:40 撮合被一字跌停顺延
  for (const t of intradayTimes) {
    slices.push({
      effectiveTime: shanghaiTime('2026-06-04', t),
      tickKind: 'BAR_CLOSE_5M',
      bars: [
        makeBar(
          '600001.SH',
          { open: 9.0, high: 9.0, low: 9.0, close: 9.0 },
          shanghaiTime('2026-06-04', t),
          { period: 5 },
        ),
        makeBar(
          '600002.SH',
          { open: 20.0, high: 20.1, low: 19.9, close: 20.0 },
          shanghaiTime('2026-06-04', t),
          { period: 5 },
        ),
      ],
    });
  }
  slices.push({
    effectiveTime: shanghaiTime('2026-06-04', '00:00'),
    tickKind: 'MARKET_CLOSE_1500',
    bars: [
      makeBar(
        '600001.SH',
        { open: 9.0, high: 9.0, low: 9.0, close: 9.0 },
        shanghaiTime('2026-06-04', '00:00'),
      ),
      makeBar(
        '600002.SH',
        { open: 20.0, high: 20.1, low: 19.9, close: 20.0 },
        shanghaiTime('2026-06-04', '00:00'),
      ),
    ],
  });

  // Day 5 (2026-06-05): 600001.SH 停牌，顺延卖单继续滞留
  for (const t of intradayTimes) {
    slices.push({
      effectiveTime: shanghaiTime('2026-06-05', t),
      tickKind: 'BAR_CLOSE_5M',
      bars: [
        makeBar(
          '600001.SH',
          { open: 9.0, high: 9.0, low: 9.0, close: 9.0 },
          shanghaiTime('2026-06-05', t),
          { period: 5, isSuspended: true },
        ),
        makeBar(
          '600002.SH',
          { open: 20.0, high: 20.1, low: 19.9, close: 20.0 },
          shanghaiTime('2026-06-05', t),
          { period: 5 },
        ),
      ],
    });
  }
  slices.push({
    effectiveTime: shanghaiTime('2026-06-05', '00:00'),
    tickKind: 'MARKET_CLOSE_1500',
    bars: [
      makeBar(
        '600001.SH',
        { open: 9.0, high: 9.0, low: 9.0, close: 9.0 },
        shanghaiTime('2026-06-05', '00:00'),
        { isSuspended: true },
      ),
      makeBar(
        '600002.SH',
        { open: 20.0, high: 20.1, low: 19.9, close: 20.0 },
        shanghaiTime('2026-06-05', '00:00'),
      ),
    ],
  });

  // Day 6 (2026-06-08): 600001.SH 复牌开板 @ 9.20 -> 09:35 结算顺延卖单回笼现金，后续 5m 空仓快进；
  // 15:00 策略 B 发出买入 600002.SH 信号（挂起至 Day 7 开盘）
  for (const t of intradayTimes) {
    slices.push({
      effectiveTime: shanghaiTime('2026-06-08', t),
      tickKind: 'BAR_CLOSE_5M',
      bars: [
        makeBar(
          '600001.SH',
          { open: 9.2, high: 9.3, low: 9.1, close: 9.25 },
          shanghaiTime('2026-06-08', t),
          { period: 5 },
        ),
        makeBar(
          '600002.SH',
          { open: 20.0, high: 20.05, low: 19.95, close: 20.0 },
          shanghaiTime('2026-06-08', t),
          { period: 5 },
        ),
      ],
    });
  }
  slices.push({
    effectiveTime: shanghaiTime('2026-06-08', '00:00'),
    tickKind: 'MARKET_CLOSE_1500',
    bars: [
      makeBar(
        '600001.SH',
        { open: 9.2, high: 9.35, low: 9.1, close: 9.25 },
        shanghaiTime('2026-06-08', '00:00'),
      ),
      makeBar(
        '600002.SH',
        { open: 20.0, high: 20.1, low: 19.9, close: 20.0 },
        shanghaiTime('2026-06-08', '00:00'),
      ),
    ],
  });

  // Day 7 (2026-06-09): 600002.SH 09:35 一字涨停 22.00（前收 20.00）-> 买单被涨停拦截拒买，
  // 随后全天 5m 空仓快进；15:00 策略 B 再次发出买入 600002.SH 信号
  for (const t of intradayTimes) {
    const isLimitUp = t === '09:35';
    const px = isLimitUp ? 22.0 : 21.5;
    slices.push({
      effectiveTime: shanghaiTime('2026-06-09', t),
      tickKind: 'BAR_CLOSE_5M',
      bars: [
        makeBar(
          '600001.SH',
          { open: 9.3, high: 9.4, low: 9.2, close: 9.3 },
          shanghaiTime('2026-06-09', t),
          { period: 5 },
        ),
        makeBar(
          '600002.SH',
          isLimitUp
            ? { open: 22.0, high: 22.0, low: 22.0, close: 22.0 }
            : { open: px, high: px + 0.1, low: px - 0.1, close: px },
          shanghaiTime('2026-06-09', t),
          { period: 5 },
        ),
      ],
    });
  }
  slices.push({
    effectiveTime: shanghaiTime('2026-06-09', '00:00'),
    tickKind: 'MARKET_CLOSE_1500',
    bars: [
      makeBar(
        '600001.SH',
        { open: 9.3, high: 9.4, low: 9.2, close: 9.3 },
        shanghaiTime('2026-06-09', '00:00'),
      ),
      makeBar(
        '600002.SH',
        { open: 22.0, high: 22.0, low: 21.3, close: 21.5 },
        shanghaiTime('2026-06-09', '00:00'),
      ),
    ],
  });

  // Day 8 (2026-06-10): 策略 B 09:35 成交买入 600002.SH @ 21.60，稳步持仓
  for (const t of intradayTimes) {
    slices.push({
      effectiveTime: shanghaiTime('2026-06-10', t),
      tickKind: 'BAR_CLOSE_5M',
      bars: [
        makeBar(
          '600001.SH',
          { open: 9.3, high: 9.35, low: 9.25, close: 9.3 },
          shanghaiTime('2026-06-10', t),
          { period: 5 },
        ),
        makeBar(
          '600002.SH',
          { open: 21.6, high: 22.0, low: 21.5, close: 21.9 },
          shanghaiTime('2026-06-10', t),
          { period: 5 },
        ),
      ],
    });
  }
  slices.push({
    effectiveTime: shanghaiTime('2026-06-10', '00:00'),
    tickKind: 'MARKET_CLOSE_1500',
    bars: [
      makeBar(
        '600001.SH',
        { open: 9.3, high: 9.35, low: 9.25, close: 9.3 },
        shanghaiTime('2026-06-10', '00:00'),
      ),
      makeBar(
        '600002.SH',
        { open: 21.6, high: 22.1, low: 21.5, close: 22.0 },
        shanghaiTime('2026-06-10', '00:00'),
      ),
    ],
  });

  // Day 9 (2026-06-11): 10:00 5m 600002.SH 触发止盈 23.00 -> 10:30 5m 成交清仓并写 SAME_DAY_ONLY 锁，随后 5m 空仓快进
  for (const t of intradayTimes) {
    const px = t === '09:35' || t === '09:40' ? 22.4 : 23.1;
    slices.push({
      effectiveTime: shanghaiTime('2026-06-11', t),
      tickKind: 'BAR_CLOSE_5M',
      bars: [
        makeBar(
          '600001.SH',
          { open: 9.3, high: 9.35, low: 9.25, close: 9.3 },
          shanghaiTime('2026-06-11', t),
          { period: 5 },
        ),
        makeBar(
          '600002.SH',
          { open: px, high: px + 0.05, low: px - 0.05, close: px },
          shanghaiTime('2026-06-11', t),
          { period: 5 },
        ),
      ],
    });
  }
  slices.push({
    effectiveTime: shanghaiTime('2026-06-11', '00:00'),
    tickKind: 'MARKET_CLOSE_1500',
    bars: [
      makeBar(
        '600001.SH',
        { open: 9.3, high: 9.35, low: 9.25, close: 9.3 },
        shanghaiTime('2026-06-11', '00:00'),
      ),
      makeBar(
        '600002.SH',
        { open: 22.4, high: 23.2, low: 22.3, close: 23.1 },
        shanghaiTime('2026-06-11', '00:00'),
      ),
    ],
  });

  return slices;
}

async function runScenario(options: {
  readonly enableSkipTickFastPath: boolean;
  readonly batchFastMode: boolean;
  readonly cashPoolMode: 'ISOLATED' | 'SHARED_POOL';
}) {
  const REGIME_KEY = createContextKey<string>('daily.regime');
  let dailyContextEvalCalls = 0;

  const dailyContextEvaluator: ContextBlackboardEvaluator = {
    id: 'ctx.daily-only',
    subscribedTicks: ['MARKET_CLOSE_1500'],
    evaluate: (board) => {
      dailyContextEvalCalls += 1;
      board.set(REGIME_KEY, 'BULL');
    },
  };

  const alphaA: FactorPlugin = {
    id: 'plugin.alpha.strat-a',
    name: 'StratA',
    category: 'TACTICAL_SWING',
    version: '1.0.0',
    description: 'test alpha A',
    evaluate: async (ctx) => {
      const iso = ctx.timestamp.toISOString();
      if (
        ctx.securityCode === '600001.SH' &&
        iso.startsWith('2026-06-01T16:00')
      ) {
        // 2026-06-02 00:00+08:00 == 2026-06-01T16:00:00.000Z
        return {
          action: 'BUY',
          reason: 'day2_entry_a',
          evidence: {
            entryAnchors: createEntryAnchorEnvelope({
              signalAnchorPriceLi: yuanToLi(10.0),
              initialDefensePriceLi: yuanToLi(9.5),
              originPluginId: 'plugin.alpha.strat-a',
            }),
          },
        };
      }
      return { action: 'NEUTRAL', reason: 'hold' };
    },
  };

  const alphaB: FactorPlugin = {
    id: 'plugin.alpha.strat-b',
    name: 'StratB',
    category: 'TACTICAL_SWING',
    version: '1.0.0',
    description: 'test alpha B',
    evaluate: async (ctx) => {
      const iso = ctx.timestamp.toISOString();
      if (
        ctx.securityCode === '600002.SH' &&
        (iso.startsWith('2026-06-07T16:00') || // Day 6 (2026-06-08 00:00+08)
          iso.startsWith('2026-06-08T16:00')) // Day 7 (2026-06-09 00:00+08)
      ) {
        return {
          action: 'BUY',
          reason: 'entry_b',
          evidence: {
            entryAnchors: createEntryAnchorEnvelope({
              signalAnchorPriceLi: yuanToLi(20.0),
              initialDefensePriceLi: yuanToLi(19.0),
              originPluginId: 'plugin.alpha.strat-b',
            }),
          },
        };
      }
      return { action: 'NEUTRAL', reason: 'hold' };
    },
  };

  const exitA: PositionExitPlugin = {
    id: 'plugin.exit.strat-a',
    evaluateExit: ({ slice, position }) => {
      const bar = slice.barsBySecurity.get(position.securityCode);
      if (bar && bar.close <= 9.5) {
        return {
          overrideIntent: {
            strategyId: position.strategyId,
            securityCode: position.securityCode,
            effectiveTime: slice.effectiveTime,
            source: 'RISK_EXIT',
            mode: 'EVENT',
            targetWeight: 0,
            urgentRiskCut: true,
            reason: 'hard_defense_stop_a',
          },
        };
      }
      return {};
    },
  };

  const exitB: PositionExitPlugin = {
    id: 'plugin.exit.strat-b',
    evaluateExit: ({ slice, position }) => {
      const bar = slice.barsBySecurity.get(position.securityCode);
      if (bar && bar.close >= 23.0) {
        return {
          overrideIntent: {
            strategyId: position.strategyId,
            securityCode: position.securityCode,
            effectiveTime: slice.effectiveTime,
            source: 'RISK_EXIT',
            mode: 'EVENT',
            targetWeight: 0,
            reason: 'take_profit_b',
          },
        };
      }
      return {};
    },
  };

  const ledger =
    options.cashPoolMode === 'ISOLATED'
      ? new PortfolioLedger({
          cashPoolMode: 'ISOLATED',
          initialCashByStrategyLi: {
            'strat-a': 500_000_000n,
            'strat-b': 500_000_000n,
          },
        })
      : new PortfolioLedger({
          cashPoolMode: 'SHARED_POOL',
          initialCashLi: 1_000_000_000n,
          strategyIds: ['strat-a', 'strat-b'],
        });

  const engine = new PortfolioEngine({
    ledger,
    executionMode: 'next_bar_open',
    enableSkipTickFastPath: options.enableSkipTickFastPath,
    batchFastMode: options.batchFastMode,
    lockoutRegistry: new InMemoryRiskLockoutRegistry(),
    contextEvaluators: [dailyContextEvaluator],
    rebalancer: new AllInSingleAssetSizer({
      bufferRatio: 0.95,
      lotSize: 100,
      allowFractionalShares: false,
    }),
    broker: new MultiAssetBroker({
      executionMode: 'next_bar_open',
      lotSize: 100,
      feeEnabled: true,
      enforcePriceLimits: true,
    }),
    strategies: [
      {
        strategyId: 'strat-a',
        schedule: {
          strategyId: 'strat-a',
          decisionTicks: ['MARKET_CLOSE_1500'],
          exitTicks: ['BAR_CLOSE_5M', 'MARKET_CLOSE_1500'],
        },
        universeCodes: ['600001.SH'],
        timeSeriesPlugins: [{ plugin: alphaA }],
        optimizer: new PassThroughEventOptimizer(),
        exitPlugins: [exitA],
        exitLockoutRule: { kind: 'SAME_DAY_ONLY', reason: 'exit_a_lock' },
      },
      {
        strategyId: 'strat-b',
        schedule: {
          strategyId: 'strat-b',
          decisionTicks: ['MARKET_CLOSE_1500'],
          exitTicks: ['BAR_CLOSE_5M', 'MARKET_CLOSE_1500'],
        },
        universeCodes: ['600002.SH'],
        timeSeriesPlugins: [{ plugin: alphaB }],
        optimizer: new PassThroughEventOptimizer(),
        exitPlugins: [exitB],
        exitLockoutRule: { kind: 'SAME_DAY_ONLY', reason: 'exit_b_lock' },
      },
    ],
  });

  const slices = buildComplexScenarioSlices().map(buildFreshSlice);
  const runResult = await engine.run(slices);
  const observedDeferReasons = new Set<string>();
  for (const step of runResult.steps) {
    for (const d of step.deferredSells) {
      observedDeferReasons.add(d.reason);
    }
  }
  return {
    engine,
    runResult,
    dailyContextEvalCalls,
    skippedTicks: engine.getSkippedTickCount(),
    observedDeferReasons,
  };
}

function absBigInt(v: Li): Li {
  return v < 0n ? -v : v;
}

describe('PortfolioEngine Skip-Tick Fast Path & Batch Fast Mode 0-Li Equivalence', () => {
  it.each(['ISOLATED', 'SHARED_POOL'] as const)(
    'produces 0 fills mismatch and 0n max daily NAV diff across skip-tick & batch-fast combinations (%s)',
    async (cashPoolMode) => {
      const baseline = await runScenario({
        enableSkipTickFastPath: false,
        batchFastMode: false,
        cashPoolMode,
      });

      // Confirm scenario actually exercised T+1, limit-down/up, suspension, multi-strategy fills & rejections
      expect(baseline.skippedTicks).toBe(0);
      expect(baseline.dailyContextEvalCalls).toBe(9); // Only 9 MARKET_CLOSE_1500 ticks, NEVER on 5m ticks!
      expect(baseline.runResult.fills.length).toBeGreaterThanOrEqual(4);
      expect(
        baseline.runResult.rejections.some(
          (r) => r.reason === 'T1_LOCKED_SHARES',
        ),
      ).toBe(true);
      expect(
        baseline.runResult.rejections.some(
          (r) => r.reason === 'BUY_REJECTED_LIMIT_UP',
        ),
      ).toBe(true);
      expect(baseline.observedDeferReasons.has('SELL_BLOCKED_LIMIT_DOWN')).toBe(
        true,
      );
      expect(baseline.observedDeferReasons.has('SELL_DEFERRED_SUSPENDED')).toBe(
        true,
      );

      const variants = [
        { enableSkipTickFastPath: true, batchFastMode: false },
        { enableSkipTickFastPath: true, batchFastMode: true },
        { enableSkipTickFastPath: false, batchFastMode: true },
      ] as const;

      for (const variant of variants) {
        const candidate = await runScenario({ ...variant, cashPoolMode });

        if (variant.enableSkipTickFastPath) {
          expect(candidate.skippedTicks).toBeGreaterThan(20);
        } else {
          expect(candidate.skippedTicks).toBe(0);
        }
        expect(candidate.dailyContextEvalCalls).toBe(
          baseline.dailyContextEvalCalls,
        );

        // 1. 逐笔成交完全一致 (fillsMismatch === 0)
        expect(candidate.runResult.fills.length).toBe(
          baseline.runResult.fills.length,
        );
        let fillsMismatch = 0;
        for (let i = 0; i < baseline.runResult.fills.length; i += 1) {
          const a = baseline.runResult.fills[i];
          const b = candidate.runResult.fills[i];
          if (
            a.strategyId !== b.strategyId ||
            a.securityCode !== b.securityCode ||
            a.side !== b.side ||
            a.shares !== b.shares ||
            a.priceLi !== b.priceLi ||
            a.turnoverLi !== b.turnoverLi ||
            a.fees.totalFeesLi !== b.fees.totalFeesLi ||
            a.netCashDeltaLi !== b.netCashDeltaLi ||
            a.effectiveTime.getTime() !== b.effectiveTime.getTime() ||
            a.reason !== b.reason
          ) {
            fillsMismatch += 1;
          }
        }
        expect(fillsMismatch).toBe(0);

        // 2. 拒单与顺延卖单逐条一致
        expect(candidate.runResult.rejections.length).toBe(
          baseline.runResult.rejections.length,
        );
        for (let i = 0; i < baseline.runResult.rejections.length; i += 1) {
          const a = baseline.runResult.rejections[i];
          const b = candidate.runResult.rejections[i];
          expect(b.reason).toBe(a.reason);
          expect(b.strategyId).toBe(a.strategyId);
          expect(b.securityCode).toBe(a.securityCode);
          expect(b.effectiveTime.getTime()).toBe(a.effectiveTime.getTime());
        }
        expect(candidate.runResult.deferredSells).toEqual(
          baseline.runResult.deferredSells,
        );

        // 3. 逐日净值差恒为 0n
        expect(candidate.runResult.dailyNav.length).toBe(
          baseline.runResult.dailyNav.length,
        );
        let maxDailyNavDiffLi = 0n;
        for (let i = 0; i < baseline.runResult.dailyNav.length; i += 1) {
          const a = baseline.runResult.dailyNav[i];
          const b = candidate.runResult.dailyNav[i];
          expect(b.tradingDay).toBe(a.tradingDay);
          expect(b.cashLi).toBe(a.cashLi);
          expect(b.marketValueLi).toBe(a.marketValueLi);
          expect(b.realizedPnlLi).toBe(a.realizedPnlLi);
          const diff = absBigInt(a.totalEquityLi - b.totalEquityLi);
          if (diff > maxDailyNavDiffLi) {
            maxDailyNavDiffLi = diff;
          }
        }
        expect(maxDailyNavDiffLi).toBe(0n);

        // 4. 最终账本现金与持仓 0 厘一致
        expect(
          candidate.runResult.finalLedgerSnapshot.totalPhysicalCashLi,
        ).toBe(baseline.runResult.finalLedgerSnapshot.totalPhysicalCashLi);
        expect([
          ...candidate.runResult.finalLedgerSnapshot.availableCashByStrategyLi.entries(),
        ]).toEqual([
          ...baseline.runResult.finalLedgerSnapshot.availableCashByStrategyLi.entries(),
        ]);
      }
    },
  );

  it('defaults to enableSkipTickFastPath=true and batchFastMode=false (full Object.freeze preserved for unit tests)', async () => {
    const ledger = new PortfolioLedger({
      cashPoolMode: 'ISOLATED',
      initialCashByStrategyLi: { s1: 100_000_000n },
    });
    const engine = new PortfolioEngine({
      ledger,
      strategies: [
        {
          strategyId: 's1',
          schedule: {
            strategyId: 's1',
            decisionTicks: ['MARKET_CLOSE_1500'],
            exitTicks: ['BAR_CLOSE_5M', 'MARKET_CLOSE_1500'],
          },
          optimizer: new PassThroughEventOptimizer(),
        },
      ],
    });

    expect(engine.enableSkipTickFastPath).toBe(true);
    expect(engine.batchFastMode).toBe(false);

    const t1 = shanghaiTime('2026-06-01', '09:35');
    const t2 = shanghaiTime('2026-06-01', '09:40');
    const s1 = await engine.step(
      buildFreshSlice({
        effectiveTime: t1,
        tickKind: 'BAR_CLOSE_5M',
        bars: [
          makeBar('600001.SH', { open: 10, high: 10, low: 10, close: 10 }, t1, {
            period: 5,
          }),
        ],
      }),
    );
    const s2 = await engine.step(
      buildFreshSlice({
        effectiveTime: t2,
        tickKind: 'BAR_CLOSE_5M',
        bars: [
          makeBar('600001.SH', { open: 10, high: 10, low: 10, close: 10 }, t2, {
            period: 5,
          }),
        ],
      }),
    );

    expect(engine.getSkippedTickCount()).toBe(1);
    expect(Object.isFrozen(s1)).toBe(true);
    expect(Object.isFrozen(s2)).toBe(true);
    expect(Object.isFrozen(s2.navPoint)).toBe(true);
    expect(Object.isFrozen(s2.ledgerSnapshot)).toBe(true);
  });
});
