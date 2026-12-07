#!/usr/bin/env node
/**
 * 本地策略 Dev 极速运行与回测评估器 (CLI 终端版)
 *
 * 用法:
 *   # 直接跑存量黄金快照 (无需任何网络)
 *   pnpm dev:strategy --case shanghai-index-2024-2025
 *
 *   # 跑本地同步的股票缓存
 *   pnpm dev:strategy --code 000001 --period 30m
 *
 * 架构契约:
 *   统一经由 LocalFixturePanelDataAdapter -> PanelSlice 驱动 PortfolioEngine ([0]→[7])，
 *   严禁手写全量计算与伪撮合循环（杜绝未来函数数据泄漏）。
 */

import type { ChanK } from '@app/chancore';
import { computePerformanceSummary } from '@app/indicators';
import {
  collectVirtualExitBindings,
  TRADING_LAYER_DEFAULTS,
  yuanToLi,
} from '@app/strategy';
import { runDecisionFlowPortfolioBacktest } from '@app/portfolio-engine';
import { createTacticsDecisionFlow } from '../../libs/strategy/src/simulation';
import { compileStoredDefinitionVersion } from '../../libs/strategy/src/decision-flow/stored-definition-compiler';
import { InMemoryFactorPluginRegistry } from '../../libs/strategy/src/factor/factor-plugin-registry';
import { ensureStandardPluginsRegistered } from '../../libs/strategy/src/factor/standard-plugins';
import { ExternalFactorPluginLoader } from '../../libs/strategy/src/factor/external-plugin-loader';
import {
  loadCanonicalKlines,
  listAvailableDatasets,
  PERIOD_NAME_MAP,
  type KLineLoadOptions,
} from './provider';
import {
  loadDevPanelData,
  mapPortfolioOutputToDevArtifacts,
} from './panel-loader';
import { DEFAULT_DEV_SECURITY_ID } from './strategy-dev.constants';

interface RunnerCliOptions extends KLineLoadOptions {
  subPeriod?: string;
  parentPeriod?: string;
  initialCapital?: number;
}

function parseCliArgs(): RunnerCliOptions {
  const args = process.argv.slice(2);
  const getArg = (name: string): string | undefined => {
    const prefix = `--${name}=`;
    const found = args.find((a) => a.startsWith(prefix));
    if (found) return found.substring(prefix.length);
    const idx = args.indexOf(`--${name}`);
    if (idx !== -1 && idx + 1 < args.length) return args[idx + 1];
    return undefined;
  };

  const caseKey = getArg('case') || getArg('caseKey');
  const code = getArg('code') || (!caseKey ? '000001' : undefined);
  const period = getArg('period') || (!caseKey ? '30m' : undefined);
  const subPeriod = getArg('subPeriod') || getArg('sub');
  const parentPeriod = getArg('parentPeriod') || getArg('parent');
  const initialCapitalStr = getArg('capital') || '100000';

  return {
    caseKey,
    code,
    period,
    subPeriod,
    parentPeriod,
    initialCapital: Number(initialCapitalStr) || 100000,
  };
}

function resolvePeriod(rawPeriod: unknown, fallback = 30): number {
  if (typeof rawPeriod === 'number' && !isNaN(rawPeriod) && rawPeriod > 0) {
    return rawPeriod;
  }
  if (typeof rawPeriod === 'string') {
    const trimmed = rawPeriod.trim().toLowerCase();
    if (PERIOD_NAME_MAP[trimmed]) return PERIOD_NAME_MAP[trimmed];
    const parsed = Number(trimmed);
    if (!isNaN(parsed) && parsed > 0) return parsed;
  }
  return fallback;
}

async function runStrategyDev(): Promise<void> {
  const startTime = Date.now();
  const options = parseCliArgs();

  let klines: ChanK[] = [];
  try {
    klines = loadCanonicalKlines(options);
  } catch (err: any) {
    console.error(`\n❌ 数据加载失败: ${err.message}`);
    console.log(`\n💡 本地当前可用的数据集清单:`);
    const available = listAvailableDatasets();
    console.table(
      available.map((d) => ({
        类型: d.type === 'fixture' ? '存量黄金快照' : '增量本地缓存',
        '用例/标的': d.key,
        代码: d.symbol,
        周期: d.period,
      })),
    );
    return;
  }

  const periodNum = resolvePeriod(options.period, 30);
  const securityCode = String(
    klines[0]?.symbol || options.code || options.caseKey || '000001',
  );
  const initialCash = options.initialCapital ?? 100_000;

  console.log(
    `\n╔════════════════════════════════════════════════════════════════════════╗`,
  );
  console.log(
    `║                   MIST STRATEGY LOCAL DEV RUNNER                       ║`,
  );
  console.log(
    `╚════════════════════════════════════════════════════════════════════════╝`,
  );
  console.log(` 决策引擎: PortfolioEngine + DecisionFlow 策略树`);
  console.log(
    ` 标的代码: ${securityCode} | 周期: ${periodNum}m | 样本 K 线数: ${klines.length} 根`,
  );
  if (klines.length > 0) {
    console.log(
      ` 时间区间: ${new Date(klines[0]!.time).toISOString().substring(0, 10)} ~ ${new Date(klines[klines.length - 1]!.time).toISOString().substring(0, 10)}`,
    );
  }
  console.log(
    `────────────────────────────────────────────────────────────────────────`,
  );

  const registry = new InMemoryFactorPluginRegistry();
  ensureStandardPluginsRegistered(registry);
  ExternalFactorPluginLoader.registerExternalPlugins(registry);
  const rawFlow = createTacticsDecisionFlow();
  const compiled = compileStoredDefinitionVersion(
    {
      kind: 'decision_flow',
      rule: { rootNode: rawFlow, requiredBarCount: 60 },
      evaluationPeriod: periodNum,
    },
    registry,
  );
  const surveillancePeriods = compiled.surveillancePeriods.filter(
    (p) => p < periodNum,
  );

  const rawTargetSeriesByPeriod = new Map<number, readonly ChanK[]>([
    [periodNum, klines],
  ]);
  const activeSurveillance: number[] = [];
  for (const survPeriod of surveillancePeriods) {
    try {
      const survKlines = loadCanonicalKlines({
        code: securityCode,
        period: survPeriod,
        exact: true,
      });
      if (survKlines.length > 0) {
        rawTargetSeriesByPeriod.set(survPeriod, survKlines);
        activeSurveillance.push(survPeriod);
      }
    } catch {
      // 无次级监控行情数据时跳过
    }
  }
  for (const reqPeriodStr of Object.keys(compiled.contextRequirements)) {
    const ctxPeriod = Number(reqPeriodStr);
    if (!rawTargetSeriesByPeriod.has(ctxPeriod)) {
      try {
        const ctxKlines = loadCanonicalKlines({
          code: securityCode,
          period: ctxPeriod,
          exact: true,
        });
        if (ctxKlines.length > 0) {
          rawTargetSeriesByPeriod.set(ctxPeriod, ctxKlines);
        }
      } catch {
        // 缺少 context 数据时继续保留主周期
      }
    }
  }

  const externalSeries: {
    readonly securityCode: string;
    readonly securityId: number;
    readonly period: number;
    readonly klines: readonly ChanK[];
  }[] = [];
  let extSyntheticId = -1;
  for (const req of compiled.externalContextRequirements) {
    try {
      const extKlines = loadCanonicalKlines({
        code: req.securityCode,
        period: req.period,
        exact: true,
      });
      if (extKlines.length > 0) {
        externalSeries.push({
          securityCode: req.securityCode,
          securityId: req.securityId ?? extSyntheticId--,
          period: req.period,
          klines: extKlines,
        });
      }
    } catch {
      // 无外部行情数据时交由窗口门禁 fail-closed 处理
    }
  }

  const minTs = klines.reduce(
    (acc, k) => Math.min(acc, new Date(k.time).getTime()),
    Number.POSITIVE_INFINITY,
  );
  const maxTs = klines.reduce(
    (acc, k) => Math.max(acc, new Date(k.time).getTime()),
    Number.NEGATIVE_INFINITY,
  );
  const publicFrom = Number.isFinite(minTs) ? new Date(minTs) : new Date(0);
  const endAt = Number.isFinite(maxTs) ? new Date(maxTs) : new Date();

  const loadedPanel = await loadDevPanelData({
    targetCode: securityCode,
    targetSeriesByPeriod: rawTargetSeriesByPeriod,
    externalSeries,
    evaluationPeriod: periodNum,
    publicFrom,
    endAt,
  });

  const hasExitBindings =
    collectVirtualExitBindings(compiled.flow, registry).length > 0;

  const t0 = Date.now();
  const portfolioOutput = await runDecisionFlowPortfolioBacktest({
    plans: [
      {
        strategyId: `runner_${securityCode.replace(/:/g, '_')}`,
        securityCode,
        flow: compiled.flow,
        registry,
        evaluationPeriod: periodNum,
        requiredBarCount: compiled.requiredBarCount,
        contextRequirements: compiled.contextRequirements,
        externalContextRequirements: compiled.externalContextRequirements,
        surveillancePeriods: activeSurveillance,
        ruleSnapshot: compiled.ruleSnapshot,
        enableVirtualExit: hasExitBindings,
      },
    ],
    barsBySecurityAndPeriod: loadedPanel.barsBySecurityAndPeriod,
    publicFrom,
    endAt,
    executionMode: 'assumed_close',
    initialCashPerStrategyLi: yuanToLi(initialCash),
    cashPoolMode: 'ISOLATED',
    lotSize: TRADING_LAYER_DEFAULTS.DEFAULT_LOT_SIZE,
    feeEnabled: true,
    slippageRatio: 0.0005,
    cashAllocationRatio: TRADING_LAYER_DEFAULTS.DEFAULT_CASH_ALLOCATION_RATIO,
    securityMetadata: loadedPanel.securityMetadata,
  });

  const { signals, closedTrades, navSeries } = mapPortfolioOutputToDevArtifacts(
    {
      output: portfolioOutput,
      securityCode,
      evaluationPeriod: periodNum,
      securityId: DEFAULT_DEV_SECURITY_ID,
    },
  );
  const evalDuration = Date.now() - t0;

  console.log(
    ` PortfolioEngine 推流完成: ${klines.length} 根 Bar, 触发 ${signals.length} 条信号 (耗时 ${evalDuration}ms)`,
  );
  console.log(
    `────────────────────────────────────────────────────────────────────────\n`,
  );

  if (signals.length === 0) {
    console.log(
      `⚠️ 未触发任何买卖点信号。可以尝试放宽策略树的触发门禁条件。\n`,
    );
  } else {
    console.log(`🎯 触发信号清单 (共 ${signals.length} 条信号):\n`);
    console.table(
      signals.map((s) => ({
        决策触发时刻: s.signalTime.replace('T', ' ').substring(0, 19),
        形态极值时刻: (s.pivotTime ?? s.signalTime)
          .replace('T', ' ')
          .substring(0, 19),
        信号类型: s.badgeText || s.signalType,
        方向: s.isBuy ? '▲ 买入' : '▼ 卖出',
        撮合基准价: s.triggerPrice.toFixed(2),
        形态止损位: s.pivotPrice ? s.pivotPrice.toFixed(2) : '--',
      })),
    );
  }

  const performance = computePerformanceSummary(navSeries, closedTrades, {
    initialCash,
  });
  console.log(
    `────────────────────────────────────────────────────────────────────────`,
  );
  console.log(` PortfolioEngine 模拟交易撮合统计:`);
  console.log(
    ` 交易笔数: ${performance.tradeCount} | 胜率: ${(performance.winRate * 100).toFixed(1)}% | 盈亏比: ${performance.profitLossRatio.toFixed(2)} | 累计收益率: ${(performance.totalReturn * 100).toFixed(2)}% | 最大回撤: ${(performance.maxDrawdown * 100).toFixed(2)}%`,
  );
  console.log(
    `────────────────────────────────────────────────────────────────────────`,
  );
  console.log(`⚡ 全流程总执行耗时: ${Date.now() - startTime}ms\n`);
}

runStrategyDev().catch((err) => {
  console.error('[Runner] 运行出错:', err);
  process.exit(1);
});
