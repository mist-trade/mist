import { decodePortfolioAlertPayloadV1 } from '@app/contracts';
import { ConfigService } from '@nestjs/config';
import type { StrategyBar } from '@app/market-data';
import { seriesLookupKey } from '@app/portfolio-engine';
import {
  DataSource,
  NotificationChannel,
  Period,
  SecurityType,
  StrategyAlertDeliveryStatus,
  StrategyAlertStatus,
  StrategySignalKind,
} from '@app/shared-data';
import {
  CanonicalPolicyLoader,
  ExternalFactorPluginLoader,
  applySlippageLi,
  yuanToLi,
  type DecisionFlowNode,
  type ExternalPortfolioExitPlugin,
  type StrategyRuleExpression,
} from '@app/strategy';
import { formatShanghaiDateString } from '@app/timezone';
import {
  MOCK_REALTIME_ALLOWLIST_MAX_PER_SOURCE,
  RealtimeSecurityAllowlistService,
} from '../../apps/mist/src/realtime/realtime-security-allowlist.service';
import type { SignalRegistryDefinition } from '../../apps/signal/src/signal-registry.types';
import { PENDING_SWEEP_STALENESS_MS } from '../../apps/notification/src/delivery/pending-alert-delivery-sweep.service';
import { NotificationTradingEngine } from '../../apps/notification/src/trading/trading-engine.provider';
import {
  EndToEndRealtimeReplayHarness,
  assertVirtualFillsZeroLiParityWithPortfolioFills,
  assertZeroLiParityWithOfflineBacktest,
  type ReplaySecuritySpec,
} from './e2e-realtime-replay-harness';
import {
  expandFiveMinuteBarToMinuteSpecs,
  serializeShadowRecordingJsonl,
  synthesizeShadowRecordingRecords,
  type MinuteOhlcSpec,
} from './shadow-recording-e2e.fixtures';
import { parseShadowRecordingJsonl } from './shadow-recording-jsonl-reader';

/* ───────────────────────── 通用开放测试流构造器（零私有符号） ───────────────────────── */

function buildRuleFlow(params: {
  readonly buyRule: StrategyRuleExpression;
  readonly sellRule?: StrategyRuleExpression;
  readonly priceDefenseParams?: Readonly<Record<string, unknown>>;
}): DecisionFlowNode {
  const buyGuard: DecisionFlowNode = {
    id: 'guard_buy',
    name: 'open_rule_buy_guard',
    type: 'GUARD',
    pluginId: 'plugin.legacy.rule-dsl',
    params: { rule: params.buyRule, signalKind: 'entry' },
    requiredAction: 'BUY',
    onPass: {
      id: 'term_buy',
      type: 'TERMINAL',
      action: 'BUY',
      signalTag: 'REPLAY_BUY',
      reason: 'rule_buy_matched',
    },
    onFail: params.sellRule
      ? {
          id: 'guard_sell',
          name: 'open_rule_sell_guard',
          type: 'GUARD',
          pluginId: 'plugin.legacy.rule-dsl',
          params: { rule: params.sellRule, signalKind: 'exit' },
          requiredAction: 'SELL',
          onPass: {
            id: 'term_sell',
            type: 'TERMINAL',
            action: 'SELL',
            signalTag: 'REPLAY_SELL',
            reason: 'rule_sell_matched',
          },
          onFail: {
            id: 'term_abort',
            type: 'TERMINAL',
            action: 'ABORT',
            reason: 'no_signal',
          },
        }
      : {
          id: 'term_abort',
          type: 'TERMINAL',
          action: 'ABORT',
          reason: 'no_signal',
        },
  };

  if (!params.priceDefenseParams) {
    return buyGuard;
  }

  return {
    id: 'ext_price_defense',
    name: 'open_price_defense_host',
    type: 'EXTRACTOR',
    pluginId: 'plugin.exit.price-defense',
    params: { ...params.priceDefenseParams },
    exportAttributeKey: 'replay.priceDefenseMeta',
    next: buyGuard,
  };
}

function makeRegistryDefinition(params: {
  readonly definitionId: number;
  readonly versionId: number;
  readonly securities: readonly ReplaySecuritySpec[];
  readonly periods: readonly Period[];
  readonly flow: DecisionFlowNode;
  readonly surveillancePeriods?: readonly number[];
  readonly externalContextRequirements?: ReadonlyArray<{
    readonly securityCode: string;
    readonly securityId?: number;
    readonly period: number;
    readonly minBars: number;
  }>;
}): SignalRegistryDefinition {
  const sources = [
    ...new Set(
      params.securities.map((s) =>
        s.source === 'qmt' ? DataSource.QMT : DataSource.TDX,
      ),
    ),
  ];
  return Object.freeze({
    definitionId: params.definitionId,
    versionId: params.versionId,
    signalKind: StrategySignalKind.ENTRY,
    targetUniverse: Object.freeze(params.securities.map((s) => s.code)),
    securityIds: new Set(params.securities.map((s) => s.id)),
    periods: Object.freeze([...params.periods]),
    sources: Object.freeze(sources),
    executionPlan: Object.freeze({
      kind: 'decision_flow' as const,
      flow: params.flow,
      signalKind: StrategySignalKind.ENTRY,
      requiredBarCount: 1,
      contextRequirements: Object.freeze({}),
      ...(params.surveillancePeriods
        ? {
            surveillancePeriods: Object.freeze([...params.surveillancePeriods]),
          }
        : {}),
      ...(params.externalContextRequirements
        ? {
            externalContextRequirements: Object.freeze(
              params.externalContextRequirements,
            ),
          }
        : {}),
      sourceKind: 'decision_flow' as const,
    }),
    ruleSnapshot: Object.freeze({ kind: 'replay_test_rule' }),
  });
}

function makeHistoricalBar(params: {
  readonly securityCode: string;
  readonly source: 'tdx' | 'qmt';
  readonly period: number;
  readonly shanghaiIso: string;
  readonly open: number;
  readonly close: number;
  readonly high?: number;
  readonly low?: number;
}): StrategyBar {
  return {
    securityCode: params.securityCode,
    source: params.source,
    period: params.period,
    timestamp: new Date(params.shanghaiIso),
    open: params.open,
    high: params.high ?? Math.max(params.open, params.close),
    low: params.low ?? Math.min(params.open, params.close),
    close: params.close,
    volume: '100000',
    amount: String(Math.round(params.close * 100_000)),
    type: 'complete',
  };
}

/**
 * 开源测试用 5m 盘中移动/固定止损巡检插件（用于场景 1 验证 `BAR_CLOSE_5M` 巡检出场）：
 * - 严格遵守 A 股 T+1（建仓自然日仅抬升峰值高水位，绝不触发卖出）；
 * - 次日盘中 5m 收盘跌破固定止损线或已激活的移动止损线时，立即发出 `RISK_EXIT`。
 */
function createOpenIntraday5mTrailingStopPlugin(options: {
  readonly fixedLossRatio: number;
  readonly trailingActivationGain: number;
  readonly trailingDrawdownRatio: number;
}): ExternalPortfolioExitPlugin {
  return {
    id: 'test.open.intraday_5m_trailing_stop',
    evaluateExit(rawInput) {
      const input = rawInput as {
        readonly slice: {
          readonly effectiveTime: Date;
          readonly barsBySecurity: ReadonlyMap<string, StrategyBar>;
        };
        readonly position: {
          readonly strategyId: string;
          readonly securityCode: string;
          readonly lifecycleState: string;
          readonly logicalShares: number;
          readonly openedAt?: Date;
          readonly entryAnchors?: { readonly signalAnchorPriceLi?: bigint };
        };
        readonly prevState?: {
          readonly mode?: string;
          readonly highestCloseSinceEntryLi?: bigint;
        };
      };
      const { slice, position, prevState } = input;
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

      const closeLi = yuanToLi(bar.close);
      const prevPeakLi = prevState?.highestCloseSinceEntryLi;
      const peakLi =
        prevPeakLi !== undefined && prevPeakLi > closeLi ? prevPeakLi : closeLi;
      const nextState = {
        mode: 'MERGED' as const,
        highestCloseSinceEntryLi: peakLi,
      };

      // T+1 守卫：建仓自然日仅抬升峰值，不触发卖出
      if (position.openedAt !== undefined) {
        const openedDay = formatShanghaiDateString(position.openedAt);
        const barDay = formatShanghaiDateString(slice.effectiveTime);
        if (barDay <= openedDay) {
          return { nextState };
        }
      }

      const fixedHit =
        Number(closeLi - anchorLi) / Number(anchorLi) <= options.fixedLossRatio;
      const peakGain = Number(peakLi - anchorLi) / Number(anchorLi);
      const drawdown = Number(peakLi - closeLi) / Number(peakLi);
      const trailingHit =
        peakGain >= options.trailingActivationGain &&
        drawdown > options.trailingDrawdownRatio;

      if (!fixedHit && !trailingHit) {
        return { nextState };
      }

      return {
        nextState,
        overrideIntent: Object.freeze({
          strategyId: position.strategyId,
          securityCode: position.securityCode,
          effectiveTime: new Date(slice.effectiveTime.getTime()),
          source: 'RISK_EXIT' as const,
          mode: 'EVENT' as const,
          targetWeight: 0,
          priorityScore: 1_000_000,
          urgentRiskCut: true,
          originPluginId: 'test.open.intraday_5m_trailing_stop',
          reason: trailingHit
            ? 'INTRADAY_5M_TRAILING_STOP'
            : 'INTRADAY_5M_FIXED_STOP',
        }),
        lockoutRule: {
          kind: 'SAME_DAY_ONLY' as const,
          reason: 'same_day_exit_lockout',
        },
      };
    },
  };
}

function assertAllNotificationsDeliveredViaSpy(
  view: ReturnType<EndToEndRealtimeReplayHarness['getAssertionView']>,
  expectedMinAlertEvents: number,
  globalFetchSpy: jest.SpyInstance,
): void {
  expect(view.alertEvents.length).toBeGreaterThanOrEqual(
    expectedMinAlertEvents,
  );
  for (const event of view.alertEvents) {
    expect(event.status).toBe(StrategyAlertStatus.DELIVERED);
  }
  expect(view.alertDeliveries).toHaveLength(view.alertEvents.length * 2);
  for (const row of view.alertDeliveries) {
    expect(row.status).toBe(StrategyAlertDeliveryStatus.SENT);
    expect([NotificationChannel.FEISHU, NotificationChannel.BARK]).toContain(
      row.channel,
    );
  }
  expect(view.feishuRequests.length).toBeGreaterThanOrEqual(
    expectedMinAlertEvents,
  );
  expect(view.barkRequests.length).toBeGreaterThanOrEqual(
    expectedMinAlertEvents,
  );
  expect(view.feishuRequests).toHaveLength(view.barkRequests.length);
  for (const req of view.feishuRequests) {
    expect(req.method).toBe('POST');
    expect(req.parsedBody['msg_type']).toBe('text');
    expect(typeof req.parsedBody['sign']).toBe('string');
  }
  for (const req of view.barkRequests) {
    expect(req.method).toBe('POST');
    expect(req.parsedBody['level']).toBe('timeSensitive');
    expect(req.parsedBody['sound']).toBe('silence');
  }
  expect(globalFetchSpy).not.toHaveBeenCalled();
}

/* ───────────────────────── Stage 3 S3-B 端到端回放测试套件 ───────────────────────── */

function extractFeishuText(
  req: ReturnType<
    EndToEndRealtimeReplayHarness['getAssertionView']
  >['feishuRequests'][number],
): string {
  return String(
    (req.parsedBody['content'] as { text?: string } | undefined)?.text ?? '',
  );
}

function assertAllSignalsCarryPortfolioAlertV1(
  view: ReturnType<EndToEndRealtimeReplayHarness['getAssertionView']>,
): void {
  expect(view.signals.length).toBeGreaterThan(0);
  for (const sig of view.signals) {
    const decoded = decodePortfolioAlertPayloadV1(
      sig.contextSnapshot?.portfolioAlert,
    );
    expect(decoded).not.toBeNull();
  }
}

describe('Stage 3 S3-B End-to-End Realtime Replay (apps/mist -> apps/signal -> apps/notification)', () => {
  let globalFetchSpy: jest.SpyInstance;
  let legacyEngineDecideSpy: jest.SpyInstance;

  beforeEach(() => {
    ExternalFactorPluginLoader.setDisabled(true);
    CanonicalPolicyLoader.setCustomPaths(['/non/existent/canonical-policy']);
    globalFetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(
        new Error('FORBIDDEN: real network fetch must never run during replay'),
      );
    legacyEngineDecideSpy = jest.spyOn(
      NotificationTradingEngine.prototype,
      'decide',
    );
  });

  afterEach(() => {
    legacyEngineDecideSpy.mockRestore();
    globalFetchSpy.mockRestore();
    jest.restoreAllMocks();
    ExternalFactorPluginLoader.resetConfiguration();
    CanonicalPolicyLoader.resetConfiguration();
    delete process.env.MIST_MOCK_MODE;
  });

  /* ─── 场景 1：盘中 5m 止损（Intraday 5m Stop-Loss） ─── */
  it('Scenario 1: triggers intraday 10:05 BAR_CLOSE_5M stop-loss from 1m stream, fills at 10:10 next_bar_open with 0-li parity and Feishu/Bark Spy delivery', async () => {
    const exitSpy = jest
      .spyOn(ExternalFactorPluginLoader, 'createPortfolioExitPlugin')
      .mockImplementation(() =>
        createOpenIntraday5mTrailingStopPlugin({
          fixedLossRatio: -0.05,
          trailingActivationGain: 0.05,
          trailingDrawdownRatio: 0.03,
        }),
      );

    try {
      const secA: ReplaySecuritySpec = {
        id: 101,
        code: '600519.SH',
        name: 'ReplayEquityA',
        source: 'qmt',
        securityType: SecurityType.STOCK,
      };
      const flow = buildRuleFlow({
        buyRule: {
          all: [
            { field: 'k.close', operator: 'gt', value: 10.15 },
            { field: 'k.close', operator: 'lt', value: 10.5 },
          ],
        },
      });
      const def = makeRegistryDefinition({
        definitionId: 101,
        versionId: 1,
        securities: [secA],
        periods: [Period.THIRTY_MIN],
        surveillancePeriods: [Period.FIVE_MIN],
        flow,
      });

      const harness = await EndToEndRealtimeReplayHarness.create({
        securities: [secA],
        definitions: [def],
        definitionNames: { 101: 'S1_Intraday5mStop' },
        seedCapitalYuan: 200_000,
      });

      const publicFrom = new Date('2026-08-04T00:00:00.000+08:00');
      await harness.hydratePrewarmBars(
        [
          makeHistoricalBar({
            securityCode: secA.code,
            source: secA.source,
            period: 30,
            shanghaiIso: '2026-08-03T15:00:00.000+08:00',
            open: 10.0,
            close: 10.0,
          }),
          makeHistoricalBar({
            securityCode: secA.code,
            source: secA.source,
            period: 5,
            shanghaiIso: '2026-08-03T15:00:00.000+08:00',
            open: 10.0,
            close: 10.0,
          }),
        ],
        publicFrom,
      );

      const minuteSpecs: MinuteOhlcSpec[] = [
        // Day 1 (2026-08-04):
        // 10:00 30m close=10.20 (in (10.15, 10.50)) -> fires BUY signal (anchor = 10.20)
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secA.id,
          securityCode: secA.code,
          source: secA.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '10:00',
          open: 10.1,
          close: 10.2,
          lastClose: 10.0,
        }),
        // 10:05 5m -> next_bar_open fills BUY at open = 10.25
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secA.id,
          securityCode: secA.code,
          source: secA.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '10:05',
          open: 10.25,
          close: 10.3,
          lastClose: 10.0,
        }),
        // 14:00 5m/30m -> rallies to 11.00 (+7.84% >= +5% trailing activation -> stop line = 10.67)
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secA.id,
          securityCode: secA.code,
          source: secA.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '14:00',
          open: 10.8,
          close: 11.0,
          lastClose: 10.0,
        }),
        // 14:30 5m/30m -> dips to 10.50 (< 10.67), blocked by Day 1 T+1 freeze
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secA.id,
          securityCode: secA.code,
          source: secA.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '14:30',
          open: 10.6,
          close: 10.5,
          lastClose: 10.0,
        }),
        // 15:00 close -> settles T+1 overnight
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secA.id,
          securityCode: secA.code,
          source: secA.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '15:00',
          open: 10.8,
          close: 10.85,
          lastClose: 10.0,
        }),
        // Day 2 (2026-08-05, T+1 unlocked):
        // 10:00 5m/30m holds above trailing stop (10.80 >= 10.67)
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secA.id,
          securityCode: secA.code,
          source: secA.source,
          tradingDay: '2026-08-05',
          slotEndHhmm: '10:00',
          open: 10.85,
          close: 10.8,
          lastClose: 10.85,
        }),
        // 10:05 5m (pure BAR_CLOSE_5M surveillance tick, NOT a 30m tick!) breaks trailing stop (10.50 < 10.67)
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secA.id,
          securityCode: secA.code,
          source: secA.source,
          tradingDay: '2026-08-05',
          slotEndHhmm: '10:05',
          open: 10.7,
          close: 10.5,
          lastClose: 10.85,
        }),
        // 10:10 5m -> next_bar_open fills RISK_EXIT SELL at open = 10.45
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secA.id,
          securityCode: secA.code,
          source: secA.source,
          tradingDay: '2026-08-05',
          slotEndHhmm: '10:10',
          open: 10.45,
          close: 10.1,
          lastClose: 10.85,
        }),
        // 15:00 close -> below buy range (10.00), no re-entry
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secA.id,
          securityCode: secA.code,
          source: secA.source,
          tradingDay: '2026-08-05',
          slotEndHhmm: '15:00',
          open: 10.0,
          close: 10.0,
          lastClose: 10.85,
        }),
      ];

      await harness.replayMinuteSpecsThroughMist(minuteSpecs);

      const view = harness.getAssertionView();
      expect(view.fills).toHaveLength(2);
      expect(view.fills[0].side).toBe('BUY');
      expect(view.fills[0].effectiveTime.toISOString()).toBe(
        new Date('2026-08-04T10:05:00.000+08:00').toISOString(),
      );
      expect(view.fills[0].priceLi).toBe(
        applySlippageLi(yuanToLi(10.25), 'BUY', 0.0005),
      );

      expect(view.fills[1].side).toBe('SELL');
      expect(view.fills[1].reason).toBe('INTRADAY_5M_TRAILING_STOP');
      expect(view.fills[1].effectiveTime.toISOString()).toBe(
        new Date('2026-08-05T10:10:00.000+08:00').toISOString(),
      );
      expect(view.fills[1].priceLi).toBe(
        applySlippageLi(yuanToLi(10.45), 'SELL', 0.0005),
      );

      // Verify 0-li parity with offline runDecisionFlowPortfolioBacktest
      const offlineResult = await harness.runOfflineBacktestForParity({
        publicFrom,
      });
      assertZeroLiParityWithOfflineBacktest(view, offlineResult);

      // Verify Feishu + Bark Spy delivery for BOTH entry and 5m risk-exit alerts
      assertAllNotificationsDeliveredViaSpy(view, 2, globalFetchSpy);
      assertAllSignalsCarryPortfolioAlertV1(view);
      assertVirtualFillsZeroLiParityWithPortfolioFills(view);
      expect(legacyEngineDecideSpy).not.toHaveBeenCalled();
      expect(
        view.signals.some((s) => s.signalKind === StrategySignalKind.ENTRY),
      ).toBe(true);
      expect(
        view.signals.some(
          (s) =>
            s.signalKind === StrategySignalKind.EXIT &&
            s.period === Period.FIVE_MIN,
        ),
      ).toBe(true);
      const feishuTexts = view.feishuRequests.map(extractFeishuText);
      expect(feishuTexts.some((t) => t.includes('【组合开仓意图】'))).toBe(
        true,
      );
      expect(feishuTexts.some((t) => t.includes('【虚拟买入成交】'))).toBe(
        true,
      );
      expect(
        feishuTexts.some(
          (t) =>
            t.includes('【风控止损出场】') &&
            t.includes('INTRADAY_5M_TRAILING_STOP') &&
            t.includes('same_day_exit_lockout'),
        ),
      ).toBe(true);
      expect(feishuTexts.some((t) => t.includes('【虚拟卖出成交】'))).toBe(
        true,
      );
      expect(
        view.barkRequests.some(
          (r) =>
            r.parsedBody['group'] === 'mist-risk' &&
            r.parsedBody['level'] === 'timeSensitive' &&
            String(r.parsedBody['body'] ?? '').includes(
              'INTRADAY_5M_TRAILING_STOP',
            ),
        ),
      ).toBe(true);
      expect(
        view.barkRequests.some((r) =>
          String(r.parsedBody['title'] ?? '').includes('【虚拟买入成交】'),
        ),
      ).toBe(true);
      expect(feishuTexts.some((t) => t.includes('买入'))).toBe(true);
      expect(feishuTexts.some((t) => t.includes('卖出'))).toBe(true);
    } finally {
      exitSpy.mockRestore();
    }
  });

  /* ─── 场景 2：收盘前开仓次 Bar 成交（Pre-Close Entry -> Next-Bar Open Fill） ─── */
  it('Scenario 2: holds pre-close 15:00 daily entry in pendingNextBarBatch overnight without lookahead and fills strictly at Day 2 open with 0-li parity', async () => {
    const secBank: ReplaySecuritySpec = {
      id: 102,
      code: '600036.SH',
      name: 'PreCloseBank',
      source: 'tdx',
      securityType: SecurityType.STOCK,
    };
    const flow = buildRuleFlow({
      buyRule: { field: 'k.close', operator: 'gt', value: 20.5 },
    });
    const def = makeRegistryDefinition({
      definitionId: 102,
      versionId: 1,
      securities: [secBank],
      periods: [Period.DAY],
      surveillancePeriods: [Period.FIVE_MIN],
      flow,
    });

    const harness = await EndToEndRealtimeReplayHarness.create({
      securities: [secBank],
      definitions: [def],
      definitionNames: { 102: 'S2_PreCloseNextDayOpen' },
      seedCapitalYuan: 200_000,
    });

    const publicFrom = new Date('2026-08-04T00:00:00.000+08:00');
    await harness.hydratePrewarmBars(
      [
        makeHistoricalBar({
          securityCode: secBank.code,
          source: secBank.source,
          period: 1440,
          shanghaiIso: '2026-08-03T00:00:00.000+08:00',
          open: 20.0,
          close: 20.0,
        }),
      ],
      publicFrom,
    );

    // Day 1: morning bar open=20.00, close bar 15:00 close=20.80 (> 20.50 triggers daily BUY)
    await harness.replayMinuteSpecsThroughMist([
      ...expandFiveMinuteBarToMinuteSpecs({
        securityId: secBank.id,
        securityCode: secBank.code,
        source: secBank.source,
        tradingDay: '2026-08-04',
        slotEndHhmm: '09:35',
        open: 20.0,
        close: 20.1,
        lastClose: 20.0,
      }),
      ...expandFiveMinuteBarToMinuteSpecs({
        securityId: secBank.id,
        securityCode: secBank.code,
        source: secBank.source,
        tradingDay: '2026-08-04',
        slotEndHhmm: '15:00',
        open: 20.6,
        close: 20.8,
        lastClose: 20.0,
      }),
    ]);

    // Mid-run invariant at Day 1 EOD: MUST NOT back-fill at Day 1 morning open (20.00)!
    // AND BUY_INTENT MUST write 0 rows to virtual_fill_events (no fake assumed_close fill)!
    const day1View = harness.getAssertionView();
    expect(day1View.fills).toHaveLength(0);
    expect(day1View.virtualFills).toHaveLength(0);
    expect(day1View.stats.hasPendingNextBarBatch).toBe(true);
    assertAllNotificationsDeliveredViaSpy(day1View, 1, globalFetchSpy);
    expect(
      day1View.feishuRequests
        .map(extractFeishuText)
        .some((t) => t.includes('【组合开仓意图】')),
    ).toBe(true);

    // Day 2: opening 09:35 bar open=21.10 -> overnight pendingNextBarBatch fills at 21.10!
    await harness.replayMinuteSpecsThroughMist([
      ...expandFiveMinuteBarToMinuteSpecs({
        securityId: secBank.id,
        securityCode: secBank.code,
        source: secBank.source,
        tradingDay: '2026-08-05',
        slotEndHhmm: '09:35',
        open: 21.1,
        close: 21.2,
        lastClose: 20.8,
      }),
      ...expandFiveMinuteBarToMinuteSpecs({
        securityId: secBank.id,
        securityCode: secBank.code,
        source: secBank.source,
        tradingDay: '2026-08-05',
        slotEndHhmm: '15:00',
        open: 20.4,
        close: 20.3,
        lastClose: 20.8,
      }),
    ]);

    const finalView = harness.getAssertionView();
    expect(finalView.fills).toHaveLength(1);
    expect(finalView.fills[0].side).toBe('BUY');
    expect(finalView.fills[0].effectiveTime.toISOString()).toBe(
      new Date('2026-08-05T09:35:00.000+08:00').toISOString(),
    );
    expect(finalView.fills[0].priceLi).toBe(
      applySlippageLi(yuanToLi(21.1), 'BUY', 0.0005),
    );
    expect(finalView.stats.hasPendingNextBarBatch).toBe(false);

    const offlineResult = await harness.runOfflineBacktestForParity({
      publicFrom,
    });
    assertZeroLiParityWithOfflineBacktest(finalView, offlineResult);
    assertAllNotificationsDeliveredViaSpy(finalView, 1, globalFetchSpy);
    assertAllSignalsCarryPortfolioAlertV1(finalView);
    assertVirtualFillsZeroLiParityWithPortfolioFills(finalView);
    expect(legacyEngineDecideSpy).not.toHaveBeenCalled();
    expect(
      finalView.feishuRequests
        .map(extractFeishuText)
        .some((t) => t.includes('【虚拟买入成交】')),
    ).toBe(true);
  });

  /* ─── 场景 3：T+1 冻结与次日解冻（T+1 Freeze & Next-Day Unfreeze） ─── */
  it('Scenario 3: strictly blocks same-day sell under T+1 freeze and executes sell after next-day unfreeze with 0-li parity', async () => {
    const secT1: ReplaySecuritySpec = {
      id: 103,
      code: '000001.SZ',
      name: 'T1FreezeStock',
      source: 'qmt',
      securityType: SecurityType.STOCK,
    };
    const flow = buildRuleFlow({
      buyRule: { field: 'k.close', operator: 'gt', value: 10.1 },
      sellRule: { field: 'k.close', operator: 'lt', value: 9.5 },
      priceDefenseParams: { stopLossRatio: -0.05 },
    });
    const def = makeRegistryDefinition({
      definitionId: 103,
      versionId: 1,
      securities: [secT1],
      periods: [Period.FIVE_MIN],
      flow,
    });

    const harness = await EndToEndRealtimeReplayHarness.create({
      securities: [secT1],
      definitions: [def],
      definitionNames: { 103: 'S3_T1FreezeUnfreeze' },
      seedCapitalYuan: 200_000,
    });

    const publicFrom = new Date('2026-08-04T00:00:00.000+08:00');
    await harness.hydratePrewarmBars(
      [
        makeHistoricalBar({
          securityCode: secT1.code,
          source: secT1.source,
          period: 5,
          shanghaiIso: '2026-08-03T15:00:00.000+08:00',
          open: 10.0,
          close: 10.0,
        }),
      ],
      publicFrom,
    );

    // Day 1: 09:35 BUY (close=10.30) -> 09:40 fills BUY (open=10.15, close=10.20 so mark-price sizing stays within cash);
    // 13:35 crashes to 9.00 (< 9.50 & < -5% stop) -> 13:40 T+1 REJECTED!
    await harness.replayMinuteSpecsThroughMist([
      ...expandFiveMinuteBarToMinuteSpecs({
        securityId: secT1.id,
        securityCode: secT1.code,
        source: secT1.source,
        tradingDay: '2026-08-04',
        slotEndHhmm: '09:35',
        open: 10.15,
        close: 10.3,
        lastClose: 10.0,
      }),
      ...expandFiveMinuteBarToMinuteSpecs({
        securityId: secT1.id,
        securityCode: secT1.code,
        source: secT1.source,
        tradingDay: '2026-08-04',
        slotEndHhmm: '09:40',
        open: 10.15,
        close: 10.2,
        lastClose: 10.0,
      }),
      ...expandFiveMinuteBarToMinuteSpecs({
        securityId: secT1.id,
        securityCode: secT1.code,
        source: secT1.source,
        tradingDay: '2026-08-04',
        slotEndHhmm: '13:35',
        open: 9.4,
        close: 9.0,
        lastClose: 10.0,
      }),
      ...expandFiveMinuteBarToMinuteSpecs({
        securityId: secT1.id,
        securityCode: secT1.code,
        source: secT1.source,
        tradingDay: '2026-08-04',
        slotEndHhmm: '13:40',
        open: 9.0,
        close: 9.6,
        lastClose: 10.0,
      }),
      ...expandFiveMinuteBarToMinuteSpecs({
        securityId: secT1.id,
        securityCode: secT1.code,
        source: secT1.source,
        tradingDay: '2026-08-04',
        slotEndHhmm: '15:00',
        open: 9.6,
        close: 9.6,
        lastClose: 10.0,
      }),
    ]);

    const day1View = harness.getAssertionView();
    // Strictly 0 same-day SELL fills; broker logged T1_LOCKED_SHARES rejection!
    expect(day1View.fills).toHaveLength(1);
    expect(day1View.fills[0].side).toBe('BUY');
    expect(day1View.rejections).toHaveLength(1);
    expect(day1View.rejections[0].reason).toBe('T1_LOCKED_SHARES');
    expect(
      day1View.ledgerSnapshot.physicalPositions.get(secT1.code)?.totalShares,
    ).toBeGreaterThan(0);

    // Day 2: T+1 unlocked! 09:35 close=9.10 triggers stop/sell -> 09:40 fills SELL cleanly!
    await harness.replayMinuteSpecsThroughMist([
      ...expandFiveMinuteBarToMinuteSpecs({
        securityId: secT1.id,
        securityCode: secT1.code,
        source: secT1.source,
        tradingDay: '2026-08-05',
        slotEndHhmm: '09:35',
        open: 9.2,
        close: 9.1,
        lastClose: 9.6,
      }),
      ...expandFiveMinuteBarToMinuteSpecs({
        securityId: secT1.id,
        securityCode: secT1.code,
        source: secT1.source,
        tradingDay: '2026-08-05',
        slotEndHhmm: '09:40',
        open: 9.05,
        close: 9.6,
        lastClose: 9.6,
      }),
    ]);

    const finalView = harness.getAssertionView();
    expect(finalView.fills).toHaveLength(2);
    expect(finalView.fills[1].side).toBe('SELL');
    expect(finalView.fills[1].effectiveTime.toISOString()).toBe(
      new Date('2026-08-05T09:40:00.000+08:00').toISOString(),
    );
    expect(finalView.fills[1].priceLi).toBe(
      applySlippageLi(yuanToLi(9.05), 'SELL', 0.0005),
    );
    expect(
      finalView.ledgerSnapshot.physicalPositions.get(secT1.code)?.totalShares ??
        0,
    ).toBe(0);

    const offlineResult = await harness.runOfflineBacktestForParity({
      publicFrom,
    });
    assertZeroLiParityWithOfflineBacktest(finalView, offlineResult);
    assertAllNotificationsDeliveredViaSpy(finalView, 2, globalFetchSpy);
    assertAllSignalsCarryPortfolioAlertV1(finalView);
    assertVirtualFillsZeroLiParityWithPortfolioFills(finalView);
    expect(legacyEngineDecideSpy).not.toHaveBeenCalled();
  });

  /* ─── 场景 4：停牌缺席与涨跌停顺延（Suspension & Limit-Down/Limit-Up Deferral） ─── */
  describe('Scenario 4: Suspension deferral & one-word limit-down/limit-up handling', () => {
    it('Scenario 4A: defers suspended Stock A sell without blocking Stock B and auto-fills upon Stock A resumption with 0-li parity', async () => {
      const secA: ReplaySecuritySpec = {
        id: 111,
        code: '600000.SH',
        name: 'SuspendedStockA',
        source: 'tdx',
        securityType: SecurityType.STOCK,
      };
      const secB: ReplaySecuritySpec = {
        id: 112,
        code: '000002.SZ',
        name: 'ActiveStockB',
        source: 'qmt',
        securityType: SecurityType.STOCK,
      };

      const flow = buildRuleFlow({
        buyRule: {
          all: [
            { field: 'k.close', operator: 'gte', value: 10.5 },
            { field: 'k.close', operator: 'lte', value: 11.5 },
          ],
        },
        sellRule: { field: 'k.close', operator: 'lte', value: 9.2 },
      });
      const def = makeRegistryDefinition({
        definitionId: 104,
        versionId: 1,
        securities: [secA, secB],
        periods: [Period.FIVE_MIN],
        flow,
      });

      const harness = await EndToEndRealtimeReplayHarness.create({
        securities: [secA, secB],
        definitions: [def],
        definitionNames: { 104: 'S4A_SuspensionPool' },
        seedCapitalYuan: 400_000,
      });

      const publicFrom = new Date('2026-08-04T00:00:00.000+08:00');
      await harness.hydratePrewarmBars(
        [
          makeHistoricalBar({
            securityCode: secA.code,
            source: secA.source,
            period: 5,
            shanghaiIso: '2026-08-03T15:00:00.000+08:00',
            open: 10.0,
            close: 10.0,
          }),
          makeHistoricalBar({
            securityCode: secB.code,
            source: secB.source,
            period: 5,
            shanghaiIso: '2026-08-03T15:00:00.000+08:00',
            open: 9.8,
            close: 9.8,
          }),
        ],
        publicFrom,
      );

      // Day 1: Stock A buys at 09:40; Stock B stays neutral at 9.80
      await harness.replayMinuteSpecsThroughMist([
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secA.id,
          securityCode: secA.code,
          source: secA.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '09:35',
          open: 10.55,
          close: 10.6,
          lastClose: 10.0,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secB.id,
          securityCode: secB.code,
          source: secB.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '09:35',
          open: 9.8,
          close: 9.8,
          lastClose: 9.8,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secA.id,
          securityCode: secA.code,
          source: secA.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '09:40',
          open: 10.5,
          close: 10.65,
          lastClose: 10.0,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secB.id,
          securityCode: secB.code,
          source: secB.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '09:40',
          open: 9.8,
          close: 9.8,
          lastClose: 9.8,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secA.id,
          securityCode: secA.code,
          source: secA.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '15:00',
          open: 10.2,
          close: 10.2,
          lastClose: 10.0,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secB.id,
          securityCode: secB.code,
          source: secB.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '15:00',
          open: 9.8,
          close: 9.8,
          lastClose: 9.8,
        }),
      ]);

      // Day 2 09:35: Stock A triggers SELL (9.00 <= 9.20); Stock B triggers BUY (10.80)
      await harness.replayMinuteSpecsThroughMist([
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secA.id,
          securityCode: secA.code,
          source: secA.source,
          tradingDay: '2026-08-05',
          slotEndHhmm: '09:35',
          open: 9.1,
          close: 9.0,
          lastClose: 10.2,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secB.id,
          securityCode: secB.code,
          source: secB.source,
          tradingDay: '2026-08-05',
          slotEndHhmm: '09:35',
          open: 10.75,
          close: 10.8,
          lastClose: 9.8,
        }),
      ]);

      // Day 2 09:40: Stock A is SUSPENDED (no snapshots -> upstream discarded trigger),
      // while Stock B arrives and trades normally!
      await harness.replayMinuteSpecsThroughMist([
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secB.id,
          securityCode: secB.code,
          source: secB.source,
          tradingDay: '2026-08-05',
          slotEndHhmm: '09:40',
          open: 10.75,
          close: 10.9,
          lastClose: 9.8,
        }),
      ]);
      await harness.emitDiscardedMinuteTrigger({
        securityId: secA.id,
        source: secA.source,
        shanghaiMinuteIso: '2026-08-05T09:39:00.000+08:00',
      });

      // Mid-run assertion: A's sell is deferred (MISSING_BAR), B's BUY filled unblocked!
      const suspendedView = harness.getAssertionView();
      expect(suspendedView.stats.deferredSellCount).toBe(1);
      expect(
        suspendedView.fills.some(
          (f) => f.securityCode === secB.code && f.side === 'BUY',
        ),
      ).toBe(true);
      expect(
        suspendedView.fills.some(
          (f) => f.securityCode === secA.code && f.side === 'SELL',
        ),
      ).toBe(false);

      // Day 2 15:00: Stock A still absent (forced cross-section flushUpTo), Stock B closes
      await harness.replayMinuteSpecsThroughMist([
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secB.id,
          securityCode: secB.code,
          source: secB.source,
          tradingDay: '2026-08-05',
          slotEndHhmm: '15:00',
          open: 10.0,
          close: 10.0,
          lastClose: 9.8,
        }),
      ]);
      await harness.flushPortfolioUpTo(
        new Date('2026-08-05T15:01:00.000+08:00').getTime(),
      );
      expect(harness.getAssertionView().stats.deferredSellCount).toBe(1);

      // Day 3 09:35: Stock A resumes trading -> deferred sell automatically executes at open=9.30!
      await harness.replayMinuteSpecsThroughMist([
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secA.id,
          securityCode: secA.code,
          source: secA.source,
          tradingDay: '2026-08-06',
          slotEndHhmm: '09:35',
          open: 9.3,
          close: 9.5,
          lastClose: 10.2,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secB.id,
          securityCode: secB.code,
          source: secB.source,
          tradingDay: '2026-08-06',
          slotEndHhmm: '09:35',
          open: 10.0,
          close: 10.0,
          lastClose: 10.0,
        }),
      ]);

      const finalView = harness.getAssertionView();
      expect(finalView.stats.deferredSellCount).toBe(0);
      expect(finalView.fills).toHaveLength(3); // A BUY, B BUY, A deferred SELL
      const aSell = finalView.fills.find(
        (f) => f.securityCode === secA.code && f.side === 'SELL',
      );
      expect(aSell).toBeDefined();
      expect(aSell!.effectiveTime.toISOString()).toBe(
        new Date('2026-08-06T09:35:00.000+08:00').toISOString(),
      );
      expect(aSell!.priceLi).toBe(
        applySlippageLi(yuanToLi(9.3), 'SELL', 0.0005),
      );

      const offlineResult = await harness.runOfflineBacktestForParity({
        publicFrom,
      });
      assertZeroLiParityWithOfflineBacktest(finalView, offlineResult);
      assertAllNotificationsDeliveredViaSpy(finalView, 3, globalFetchSpy);
      assertAllSignalsCarryPortfolioAlertV1(finalView);
      assertVirtualFillsZeroLiParityWithPortfolioFills(finalView);
      expect(legacyEngineDecideSpy).not.toHaveBeenCalled();
      expect(
        finalView.feishuRequests
          .map(extractFeishuText)
          .some(
            (t) => t.includes('【虚拟卖出成交】') && t.includes('（顺延成交）'),
          ),
      ).toBe(true);
      expect(
        finalView.barkRequests.some((r) =>
          String(r.parsedBody['body'] ?? '').includes('[顺延]'),
        ),
      ).toBe(true);
    });

    it('Scenario 4B: defers one-word limit-down sell until board opens and rejects one-word limit-up buy with 0-li parity', async () => {
      const secLimitDown: ReplaySecuritySpec = {
        id: 113,
        code: '600016.SH',
        name: 'LimitDownBank',
        source: 'tdx',
        securityType: SecurityType.STOCK,
      };
      const secLimitUp: ReplaySecuritySpec = {
        id: 114,
        code: '600028.SH',
        name: 'LimitUpEnergy',
        source: 'qmt',
        securityType: SecurityType.STOCK,
      };

      const flow = buildRuleFlow({
        buyRule: {
          all: [
            { field: 'k.close', operator: 'gte', value: 10.15 },
            { field: 'k.close', operator: 'lte', value: 10.45 },
          ],
        },
        sellRule: { field: 'k.close', operator: 'lte', value: 9.3 },
      });
      const def = makeRegistryDefinition({
        definitionId: 105,
        versionId: 1,
        securities: [secLimitDown, secLimitUp],
        periods: [Period.FIVE_MIN],
        flow,
      });

      const harness = await EndToEndRealtimeReplayHarness.create({
        securities: [secLimitDown, secLimitUp],
        definitions: [def],
        definitionNames: { 105: 'S4B_PriceLimitDeferral' },
        seedCapitalYuan: 400_000,
      });

      const publicFrom = new Date('2026-08-04T00:00:00.000+08:00');
      await harness.hydratePrewarmBars(
        [
          makeHistoricalBar({
            securityCode: secLimitDown.code,
            source: secLimitDown.source,
            period: 5,
            shanghaiIso: '2026-08-03T15:00:00.000+08:00',
            open: 10.0,
            close: 10.0,
          }),
          makeHistoricalBar({
            securityCode: secLimitUp.code,
            source: secLimitUp.source,
            period: 5,
            shanghaiIso: '2026-08-03T15:00:00.000+08:00',
            open: 10.0,
            close: 10.0,
          }),
        ],
        publicFrom,
      );

      // Day 1: C buys at 09:40 (09:35 close=10.20 in [10.15,10.45]); D stays outside buy band (9.60, then 10.00 at close)
      // so Day 2 statutory limits are +/-10%: limitDown=9.00, limitUp=11.00!
      await harness.replayMinuteSpecsThroughMist([
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secLimitDown.id,
          securityCode: secLimitDown.code,
          source: secLimitDown.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '09:35',
          open: 10.1,
          close: 10.2,
          lastClose: 10.0,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secLimitUp.id,
          securityCode: secLimitUp.code,
          source: secLimitUp.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '09:35',
          open: 9.6,
          close: 9.6,
          lastClose: 10.0,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secLimitDown.id,
          securityCode: secLimitDown.code,
          source: secLimitDown.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '09:40',
          open: 10.0,
          close: 10.0,
          lastClose: 10.0,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secLimitUp.id,
          securityCode: secLimitUp.code,
          source: secLimitUp.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '09:40',
          open: 9.6,
          close: 9.6,
          lastClose: 10.0,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secLimitDown.id,
          securityCode: secLimitDown.code,
          source: secLimitDown.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '15:00',
          open: 10.2,
          close: 10.0,
          lastClose: 10.0,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secLimitUp.id,
          securityCode: secLimitUp.code,
          source: secLimitUp.source,
          tradingDay: '2026-08-04',
          slotEndHhmm: '15:00',
          open: 9.6,
          close: 10.0,
          lastClose: 10.0,
        }),
      ]);

      // Day 2:
      // 09:35: C close=9.20 (triggers SELL), D close=10.20 (triggers BUY)
      // 09:40: C is one-word limit-down (9.00===9.00===9.00===9.00) -> DEFERRED;
      //        D is one-word limit-up (11.00===11.00===11.00===11.00) -> REJECTED!
      // 09:45: C opens board (open=9.05, high=9.15, low=9.02, close=9.40) -> deferred SELL fills at 9.05!
      await harness.replayMinuteSpecsThroughMist([
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secLimitDown.id,
          securityCode: secLimitDown.code,
          source: secLimitDown.source,
          tradingDay: '2026-08-05',
          slotEndHhmm: '09:35',
          open: 9.4,
          close: 9.2,
          lastClose: 10.0,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secLimitUp.id,
          securityCode: secLimitUp.code,
          source: secLimitUp.source,
          tradingDay: '2026-08-05',
          slotEndHhmm: '09:35',
          open: 10.1,
          close: 10.2,
          lastClose: 10.0,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secLimitDown.id,
          securityCode: secLimitDown.code,
          source: secLimitDown.source,
          tradingDay: '2026-08-05',
          slotEndHhmm: '09:40',
          open: 9.0,
          high: 9.0,
          low: 9.0,
          close: 9.0,
          lastClose: 10.0,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secLimitUp.id,
          securityCode: secLimitUp.code,
          source: secLimitUp.source,
          tradingDay: '2026-08-05',
          slotEndHhmm: '09:40',
          open: 11.0,
          high: 11.0,
          low: 11.0,
          close: 11.0,
          lastClose: 10.0,
        }),
      ]);

      // Mid-run assertion right after 09:40: C sell deferred, D buy rejected!
      const lockedView = harness.getAssertionView();
      expect(lockedView.stats.deferredSellCount).toBe(1);
      expect(
        lockedView.rejections.some(
          (r) =>
            r.securityCode === secLimitUp.code &&
            r.reason === 'BUY_REJECTED_LIMIT_UP',
        ),
      ).toBe(true);

      // 09:45: C board opens -> deferred SELL executes at open=9.05
      await harness.replayMinuteSpecsThroughMist([
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secLimitDown.id,
          securityCode: secLimitDown.code,
          source: secLimitDown.source,
          tradingDay: '2026-08-05',
          slotEndHhmm: '09:45',
          open: 9.05,
          high: 9.15,
          low: 9.02,
          close: 9.4,
          lastClose: 10.0,
        }),
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: secLimitUp.id,
          securityCode: secLimitUp.code,
          source: secLimitUp.source,
          tradingDay: '2026-08-05',
          slotEndHhmm: '09:45',
          open: 10.8,
          close: 10.8,
          lastClose: 10.0,
        }),
      ]);

      const finalView = harness.getAssertionView();
      expect(finalView.stats.deferredSellCount).toBe(0);
      expect(finalView.fills).toHaveLength(2); // C BUY + C deferred SELL
      expect(finalView.fills[1].securityCode).toBe(secLimitDown.code);
      expect(finalView.fills[1].side).toBe('SELL');
      expect(finalView.fills[1].effectiveTime.toISOString()).toBe(
        new Date('2026-08-05T09:45:00.000+08:00').toISOString(),
      );
      expect(finalView.fills[1].priceLi).toBe(
        applySlippageLi(yuanToLi(9.05), 'SELL', 0.0005),
      );
      expect(
        finalView.fills.some((f) => f.securityCode === secLimitUp.code),
      ).toBe(false);

      const offlineResult = await harness.runOfflineBacktestForParity({
        publicFrom,
      });
      assertZeroLiParityWithOfflineBacktest(finalView, offlineResult);
      assertAllNotificationsDeliveredViaSpy(finalView, 3, globalFetchSpy);
      assertAllSignalsCarryPortfolioAlertV1(finalView);
      assertVirtualFillsZeroLiParityWithPortfolioFills(finalView);
      expect(legacyEngineDecideSpy).not.toHaveBeenCalled();
      expect(
        finalView.feishuRequests
          .map(extractFeishuText)
          .some(
            (t) => t.includes('【虚拟卖出成交】') && t.includes('（顺延成交）'),
          ),
      ).toBe(true);
    });
  });

  /* ─── 场景 5：shadow-recordings 双源 JSONL 全链路回放（QMT + TDX，7 交易标的 + 1 外部基准） ─── */
  it('Scenario 5: replays dual-source QMT+TDX shadow-recordings JSONL (7 tradable + 1 external benchmark = 8 symbols) with lifted mock allowlist cap, 0-li parity, and Feishu/Bark Spy delivery', async () => {
    // 1. Verify mock allowlist supports >= 8 symbols on a single source (old cap was 5)
    process.env.MIST_MOCK_MODE = 'true';
    const qmtTradableCodes = [
      '600519.SH',
      '000858.SZ',
      '300750.SZ',
      '002594.SZ',
    ] as const;
    const tdxTradableCodes = ['600036.SH', '601318.SH', '600030.SH'] as const;
    const benchmarkCode = '000300.SH';
    const allEightCodes = [
      ...qmtTradableCodes,
      ...tdxTradableCodes,
      benchmarkCode,
    ];
    expect(allEightCodes).toHaveLength(8);
    expect(MOCK_REALTIME_ALLOWLIST_MAX_PER_SOURCE).toBeGreaterThanOrEqual(8);

    // Proof that a single-source mock allowlist now accepts all 8 symbols without throwing
    const singleSourceProofAllowlist = new RealtimeSecurityAllowlistService(
      new ConfigService({
        QMT_REALTIME_ALLOWLIST: allEightCodes.join(','),
      }),
      undefined as never,
    );
    await singleSourceProofAllowlist.initialize(
      DataSource.QMT,
      'QMT_REALTIME_ALLOWLIST',
    );
    expect(singleSourceProofAllowlist.assignedCountFor(DataSource.QMT)).toBe(8);

    // Dual-source mock allowlist wired directly into ShadowRecordingJsonlReader
    const qmtCodes = [...qmtTradableCodes, benchmarkCode];
    const tdxCodes = [...tdxTradableCodes];
    const dualSourceAllowlist = new RealtimeSecurityAllowlistService(
      new ConfigService({
        QMT_REALTIME_ALLOWLIST: qmtCodes.join(','),
        TDX_REALTIME_ALLOWLIST: tdxCodes.join(','),
      }),
      undefined as never,
    );
    await dualSourceAllowlist.initialize(
      DataSource.QMT,
      'QMT_REALTIME_ALLOWLIST',
    );
    await dualSourceAllowlist.initialize(
      DataSource.TDX,
      'TDX_REALTIME_ALLOWLIST',
    );

    const securities: ReplaySecuritySpec[] = [
      ...qmtTradableCodes.map((code, idx) => ({
        id: dualSourceAllowlist.resolve(DataSource.QMT, code)!.securityId,
        code,
        name: `QmtTradable${idx + 1}`,
        source: 'qmt' as const,
        securityType: SecurityType.STOCK,
      })),
      ...tdxTradableCodes.map((code, idx) => ({
        id: dualSourceAllowlist.resolve(DataSource.TDX, code)!.securityId,
        code,
        name: `TdxTradable${idx + 1}`,
        source: 'tdx' as const,
        securityType: SecurityType.STOCK,
      })),
      {
        id: dualSourceAllowlist.resolve(DataSource.QMT, benchmarkCode)!
          .securityId,
        code: benchmarkCode,
        name: 'ExternalBenchmarkIndex',
        source: 'qmt' as const,
        securityType: SecurityType.INDEX,
      },
    ];
    const byCode = new Map(securities.map((s) => [s.code, s]));
    const qmtTradables = qmtTradableCodes.map((c) => byCode.get(c)!);
    const tdxTradables = tdxTradableCodes.map((c) => byCode.get(c)!);
    const benchmarkSec = byCode.get(benchmarkCode)!;

    // Strategy 1 (30m decision + 5m surveillance + 000300.SH external daily context) for 4 QMT stocks
    const qmtDef = makeRegistryDefinition({
      definitionId: 201,
      versionId: 1,
      securities: qmtTradables,
      periods: [Period.THIRTY_MIN],
      surveillancePeriods: [Period.FIVE_MIN],
      externalContextRequirements: [
        {
          securityCode: benchmarkSec.code,
          securityId: benchmarkSec.id,
          period: Period.DAY,
          minBars: 1,
        },
      ],
      flow: buildRuleFlow({
        buyRule: {
          all: [
            { field: 'k.close', operator: 'gte', value: 20.5 },
            { field: 'k.close', operator: 'lte', value: 22.0 },
          ],
        },
        sellRule: { field: 'k.close', operator: 'lte', value: 18.5 },
        priceDefenseParams: { stopLossRatio: -0.06 },
      }),
    });

    // Strategy 2 (1440m daily decision + 5m surveillance + 000300.SH external daily context) for 3 TDX stocks
    const tdxDef = makeRegistryDefinition({
      definitionId: 202,
      versionId: 1,
      securities: tdxTradables,
      periods: [Period.DAY],
      surveillancePeriods: [Period.FIVE_MIN],
      externalContextRequirements: [
        {
          securityCode: benchmarkSec.code,
          securityId: benchmarkSec.id,
          period: Period.DAY,
          minBars: 1,
        },
      ],
      flow: buildRuleFlow({
        buyRule: {
          all: [
            { field: 'k.close', operator: 'gte', value: 30.5 },
            { field: 'k.close', operator: 'lte', value: 32.0 },
          ],
        },
        sellRule: { field: 'k.close', operator: 'lte', value: 28.0 },
      }),
    });

    const harness = await EndToEndRealtimeReplayHarness.create({
      securities,
      definitions: [qmtDef, tdxDef],
      definitionNames: {
        201: 'S5_Qmt30mBasket',
        202: 'S5_TdxDailyBasket',
      },
      seedCapitalYuan: 1_000_000,
      allowlist: dualSourceAllowlist,
    });

    // Day 0 prewarm so 000300.SH external 1440m context & preCloses are hydrated before Day 1
    const publicFrom = new Date('2026-08-04T00:00:00.000+08:00');
    const prewarmBars: StrategyBar[] = [
      makeHistoricalBar({
        securityCode: benchmarkSec.code,
        source: benchmarkSec.source,
        period: 1440,
        shanghaiIso: '2026-08-03T00:00:00.000+08:00',
        open: 3580,
        close: 3600,
      }),
      ...qmtTradables.flatMap((s) => [
        makeHistoricalBar({
          securityCode: s.code,
          source: s.source,
          period: 30,
          shanghaiIso: '2026-08-03T15:00:00.000+08:00',
          open: 20.0,
          close: 20.0,
        }),
        makeHistoricalBar({
          securityCode: s.code,
          source: s.source,
          period: 5,
          shanghaiIso: '2026-08-03T15:00:00.000+08:00',
          open: 20.0,
          close: 20.0,
        }),
      ]),
      ...tdxTradables.flatMap((s) => [
        makeHistoricalBar({
          securityCode: s.code,
          source: s.source,
          period: 1440,
          shanghaiIso: '2026-08-03T00:00:00.000+08:00',
          open: 30.0,
          close: 30.0,
        }),
        makeHistoricalBar({
          securityCode: s.code,
          source: s.source,
          period: 5,
          shanghaiIso: '2026-08-03T15:00:00.000+08:00',
          open: 30.0,
          close: 30.0,
        }),
      ]),
    ];
    await harness.hydratePrewarmBars(prewarmBars, publicFrom);

    // Build realistic dual-source shadow-recordings JSONL (Day 1 + Day 2)
    const minuteSpecs: MinuteOhlcSpec[] = [];
    const addSlot = (
      sec: ReplaySecuritySpec,
      day: string,
      slotEndHhmm: string,
      open: number,
      close: number,
      lastClose: number,
    ) => {
      minuteSpecs.push(
        ...expandFiveMinuteBarToMinuteSpecs({
          securityId: sec.id,
          securityCode: sec.code,
          source: sec.source,
          tradingDay: day,
          slotEndHhmm,
          open,
          close,
          lastClose,
        }),
      );
    };

    // Day 1 (2026-08-04):
    // - 10:00 (30m + 5m): QMT[0] & QMT[1] break into [20.5, 22.0] -> BUY signals!
    // - 10:05 (5m): QMT[0] & QMT[1] fill BUY at 10:05 open!
    // - 15:00 (5m + 30m + 1440m): calm close; 000300.SH closes daily bar at 3620!
    for (const [idx, sec] of qmtTradables.entries()) {
      const triggersBuy = idx < 2;
      addSlot(
        sec,
        '2026-08-04',
        '10:00',
        triggersBuy ? 20.6 : 19.8,
        triggersBuy ? 20.8 : 19.9,
        20.0,
      );
      addSlot(
        sec,
        '2026-08-04',
        '10:05',
        triggersBuy ? 20.9 : 19.9,
        triggersBuy ? 20.9 : 19.9,
        20.0,
      );
      addSlot(sec, '2026-08-04', '15:00', 20.2, 20.2, 20.0);
    }
    for (const sec of tdxTradables) {
      addSlot(sec, '2026-08-04', '10:00', 29.8, 29.9, 30.0);
      addSlot(sec, '2026-08-04', '10:05', 29.9, 29.9, 30.0);
      addSlot(sec, '2026-08-04', '15:00', 29.8, 29.8, 30.0);
    }
    addSlot(benchmarkSec, '2026-08-04', '15:00', 3605, 3620, 3600);

    // Day 2 (2026-08-05):
    // - 10:00 (30m + 5m): QMT[0] & QMT[1] drop to 18.20 (<= 18.50 & < -6% stop) -> trigger SELL!
    // - 10:05 (5m): QMT[0] & QMT[1] fill SELL at 10:05 open (18.10) -> QMT strategy now flat!
    // - 15:00 (5m + 30m + 1440m): TDX[0] & TDX[1] close at 31.00 (in [30.5, 32.0]) ->
    //                             overnight daily BUY signals (unblocked after QMT exit)!
    //                             000300.SH closes daily bar at 3640!
    for (const [idx, sec] of qmtTradables.entries()) {
      const exitsDay2 = idx < 2;
      addSlot(sec, '2026-08-05', '09:35', 20.1, 20.0, 20.2);
      addSlot(
        sec,
        '2026-08-05',
        '10:00',
        exitsDay2 ? 18.5 : 20.0,
        exitsDay2 ? 18.2 : 20.0,
        20.2,
      );
      addSlot(
        sec,
        '2026-08-05',
        '10:05',
        exitsDay2 ? 18.1 : 20.0,
        exitsDay2 ? 19.5 : 20.0,
        20.2,
      );
      addSlot(sec, '2026-08-05', '15:00', 19.8, 19.9, 20.2);
    }
    for (const [idx, sec] of tdxTradables.entries()) {
      const triggersDailyBuy = idx < 2;
      addSlot(sec, '2026-08-05', '09:35', 29.9, 29.9, 29.8);
      addSlot(sec, '2026-08-05', '10:00', 30.0, 30.1, 29.8);
      addSlot(sec, '2026-08-05', '10:05', 30.1, 30.1, 29.8);
      addSlot(
        sec,
        '2026-08-05',
        '15:00',
        triggersDailyBuy ? 30.8 : 29.8,
        triggersDailyBuy ? 31.0 : 29.8,
        29.8,
      );
    }
    addSlot(benchmarkSec, '2026-08-05', '15:00', 3625, 3640, 3620);

    // Day 3 (2026-08-06):
    // - 09:35 (5m): TDX[0] & TDX[1] overnight daily BUY orders fill at 09:35 open (31.20)!
    // - 15:00 (5m + 30m + 1440m): calm close across all 8 symbols, 000300.SH closes at 3650!
    for (const sec of qmtTradables) {
      addSlot(sec, '2026-08-06', '09:35', 19.9, 19.9, 19.9);
      addSlot(sec, '2026-08-06', '15:00', 19.9, 19.9, 19.9);
    }
    for (const [idx, sec] of tdxTradables.entries()) {
      const prevClose = idx < 2 ? 31.0 : 29.8;
      addSlot(sec, '2026-08-06', '09:35', 31.2, 31.3, prevClose);
      addSlot(sec, '2026-08-06', '15:00', 29.9, 29.9, prevClose);
    }
    addSlot(benchmarkSec, '2026-08-06', '15:00', 3640, 3650, 3640);

    const { qmtRecords, tdxRecords } =
      synthesizeShadowRecordingRecords(minuteSpecs);
    const qmtJsonl = serializeShadowRecordingJsonl(qmtRecords);
    const tdxJsonl = serializeShadowRecordingJsonl(tdxRecords);

    // Verify authentic shadow-recordings JSONL wire format:
    // QMT lines omit top-level `symbol` and carry multi-symbol `native` map;
    // TDX lines include top-level `symbol` with single-symbol `native` dict.
    const parsedQmt = parseShadowRecordingJsonl(qmtJsonl);
    const parsedTdx = parseShadowRecordingJsonl(tdxJsonl);
    expect(parsedQmt.length).toBeGreaterThan(0);
    expect(parsedTdx.length).toBeGreaterThan(0);
    expect(
      parsedQmt.every((r) => r.source === 'qmt' && r.symbol === undefined),
    ).toBe(true);
    expect(parsedQmt.some((r) => Object.keys(r.native).length >= 4)).toBe(true);
    expect(
      parsedTdx.every(
        (r) =>
          r.source === 'tdx' &&
          typeof r.symbol === 'string' &&
          typeof r.native['Volume'] === 'string' &&
          typeof r.native['Amount'] === 'string',
      ),
    ).toBe(true);

    // Stream merged dual-source JSONL through apps/mist -> apps/signal -> apps/notification
    const replaySummary = await harness.replayShadowRecordingJsonl([
      qmtJsonl,
      tdxJsonl,
    ]);
    expect(replaySummary.framesSkippedUnknownSymbol).toBe(0);
    expect(replaySummary.triggersEmitted.length).toBeGreaterThan(0);

    const view = harness.getAssertionView();

    // Verify 1m -> 5m / 30m / 1440m aggregation produced bars across all target periods
    expect(
      view.aggregatedBarsBySecurityAndPeriod.get(
        seriesLookupKey(qmtTradables[0].code, 5),
      )?.length,
    ).toBeGreaterThan(0);
    expect(
      view.aggregatedBarsBySecurityAndPeriod.get(
        seriesLookupKey(qmtTradables[0].code, 30),
      )?.length,
    ).toBeGreaterThan(0);
    expect(
      view.aggregatedBarsBySecurityAndPeriod.get(
        seriesLookupKey(tdxTradables[0].code, 1440),
      )?.length,
    ).toBeGreaterThanOrEqual(3);
    expect(
      view.aggregatedBarsBySecurityAndPeriod.get(
        seriesLookupKey(benchmarkCode, 1440),
      )?.length,
    ).toBeGreaterThanOrEqual(3);

    // External benchmark 000300.SH MUST have ZERO trade orders, fills, rejections, or positions
    expect(view.fills.some((f) => f.securityCode === benchmarkCode)).toBe(
      false,
    );
    expect(view.rejections.some((r) => r.securityCode === benchmarkCode)).toBe(
      false,
    );
    expect(view.ledgerSnapshot.physicalPositions.has(benchmarkCode)).toBe(
      false,
    );
    expect(view.signals.some((s) => s.securityId === benchmarkSec.id)).toBe(
      false,
    );

    // Both QMT (30m) and TDX (1440m) tradables produced fills (2 QMT buys + 2 QMT sells + 2 TDX buys = 6 fills)
    expect(view.fills).toHaveLength(6);
    expect(
      view.fills.filter((f) =>
        (qmtTradableCodes as readonly string[]).includes(f.securityCode),
      ),
    ).toHaveLength(4);
    expect(
      view.fills.filter((f) =>
        (tdxTradableCodes as readonly string[]).includes(f.securityCode),
      ),
    ).toHaveLength(2);

    // Exact 0-li parity with offline runDecisionFlowPortfolioBacktest
    const offlineResult = await harness.runOfflineBacktestForParity({
      publicFrom,
    });
    assertZeroLiParityWithOfflineBacktest(view, offlineResult);

    // Every Feishu + Bark delivery row SENT, every alert event DELIVERED, zero real fetch!
    assertAllNotificationsDeliveredViaSpy(view, 6, globalFetchSpy);
    assertAllSignalsCarryPortfolioAlertV1(view);
    assertVirtualFillsZeroLiParityWithPortfolioFills(view);
    expect(legacyEngineDecideSpy).not.toHaveBeenCalled();
  });

  /* ─── 场景 6：S3-C 回放期半失败重启 + 扫表补偿 0 重复推送验收 ─── */
  it('Scenario 6: recovers from mid-replay Bark 503 half-failure via restart sweep compensation with 0 duplicate Feishu/Bark pushes and 0-li virtual_fill_events parity', async () => {
    const secA: ReplaySecuritySpec = {
      id: 121,
      code: '600519.SH',
      name: 'RestartSweepEquity',
      source: 'qmt',
      securityType: SecurityType.STOCK,
    };
    const flow = buildRuleFlow({
      buyRule: {
        all: [
          { field: 'k.close', operator: 'gt', value: 10.15 },
          { field: 'k.close', operator: 'lt', value: 10.5 },
        ],
      },
    });
    const def = makeRegistryDefinition({
      definitionId: 121,
      versionId: 1,
      securities: [secA],
      periods: [Period.FIVE_MIN],
      flow,
    });

    const harness = await EndToEndRealtimeReplayHarness.create({
      securities: [secA],
      definitions: [def],
      definitionNames: { 121: 'S6_RestartSweepZeroDup' },
      seedCapitalYuan: 200_000,
    });

    const publicFrom = new Date('2026-08-04T00:00:00.000+08:00');
    await harness.hydratePrewarmBars(
      [
        makeHistoricalBar({
          securityCode: secA.code,
          source: secA.source,
          period: 5,
          shanghaiIso: '2026-08-03T15:00:00.000+08:00',
          open: 10.0,
          close: 10.0,
        }),
      ],
      publicFrom,
    );

    // 09:35 -> BUY_INTENT (both Feishu and Bark healthy -> 200)
    await harness.replayMinuteSpecsThroughMist(
      expandFiveMinuteBarToMinuteSpecs({
        securityId: secA.id,
        securityCode: secA.code,
        source: secA.source,
        tradingDay: '2026-08-04',
        slotEndHhmm: '09:35',
        open: 10.15,
        close: 10.3,
        lastClose: 10.0,
      }),
    );

    const afterIntentView = harness.getAssertionView();
    expect(afterIntentView.alertEvents).toHaveLength(1);
    expect(afterIntentView.virtualFills).toHaveLength(0);
    expect(afterIntentView.feishuRequests).toHaveLength(1);
    expect(afterIntentView.barkRequests).toHaveLength(1);

    // Inject Bark 503 outage right before 09:40 BUY_FILL (Feishu 200 SENT, Bark 503 FAILED)
    harness.httpTransport.setChannelFaultStatus('bark', 503);
    await harness.replayMinuteSpecsThroughMist(
      expandFiveMinuteBarToMinuteSpecs({
        securityId: secA.id,
        securityCode: secA.code,
        source: secA.source,
        tradingDay: '2026-08-04',
        slotEndHhmm: '09:40',
        open: 10.05,
        close: 10.12, // below 10.15 so only BUY_FILL fires at 09:40 (no 2nd intent) and close > open for sizing
        lastClose: 10.0,
      }),
    );

    const midCrashView = harness.getAssertionView();
    expect(midCrashView.alertEvents).toHaveLength(2);
    expect(midCrashView.alertEvents[1].status).toBe(
      StrategyAlertStatus.PENDING,
    );
    expect(midCrashView.virtualFills).toHaveLength(1);
    expect(midCrashView.feishuRequests).toHaveLength(2);
    expect(midCrashView.barkRequests).toHaveLength(2);
    expect(midCrashView.barkRequests[1].responseStatus).toBe(503);

    // Simulate restart + advance NOTIFICATION_CLOCK past sweep staleness + restore Bark 200
    harness.httpTransport.setChannelFaultStatus('bark', null);
    harness.advanceNotificationClockMs(PENDING_SWEEP_STALENESS_MS + 10_000);

    // Run 2 consecutive compensation sweep passes
    await harness.runSweepPass();
    await harness.runSweepPass();

    const finalView = harness.getAssertionView();
    expect(finalView.alertEvents).toHaveLength(2);
    for (const event of finalView.alertEvents) {
      expect(event.status).toBe(StrategyAlertStatus.DELIVERED);
    }
    for (const row of finalView.alertDeliveries) {
      expect(row.status).toBe(StrategyAlertDeliveryStatus.SENT);
    }

    // Feishu MUST have strictly 2 total requests (1 intent + 1 fill -> 0 duplicate pushes!)
    expect(finalView.feishuRequests).toHaveLength(2);
    // Bark MUST have strictly 2 successful 200 pushes (1 intent + 1 recovered fill) + 1 earlier 503 = 3 requests
    expect(
      finalView.barkRequests.filter((r) => r.responseStatus === 200),
    ).toHaveLength(2);
    expect(finalView.barkRequests).toHaveLength(3);

    assertAllSignalsCarryPortfolioAlertV1(finalView);
    assertVirtualFillsZeroLiParityWithPortfolioFills(finalView);
    expect(legacyEngineDecideSpy).not.toHaveBeenCalled();
    expect(globalFetchSpy).not.toHaveBeenCalled();
  });
});
