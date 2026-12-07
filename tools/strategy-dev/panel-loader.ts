import type { ChanK } from '@app/chancore';
import {
  LocalFixturePanelDataAdapter,
  type LocalFixtureDailyRecord,
  type PanelFrame,
} from '@app/market-data/panel';
import {
  seriesLookupKey,
  type BrokerSecurityMetadata,
  type PortfolioClosedTradeRecord,
  type PrewarmStatusKind,
  type StrategyPanelRunOutput,
  type StrategyPeriodPrewarmSummary,
} from '@app/portfolio-engine';
import { availabilityKey } from '@app/strategy';
import {
  mapKernelSignalToSimulationSignal,
  SIMULATION_LOCAL_FIXTURE_IDENTITY,
  type SimulationSignal,
} from '../../libs/strategy/src/simulation';
import {
  DEFAULT_DEV_MARKET_SOURCE,
  DEFAULT_DEV_SECURITY_ID,
} from './strategy-dev.constants';
import type {
  StrategyBar,
  StrategyMarketSource,
} from '../../libs/market-data/src/strategy-bar';

const DAILY_PERIOD = 1440;
const DEV_DEFAULT_PRE_CLOSE = 1000;

export interface DevClosedTradeRecord {
  readonly securityId: number;
  readonly securityCode: string;
  readonly entryTime: Date;
  readonly exitTime: Date;
  readonly holdingBars: number;
  readonly entryPrice: number;
  readonly exitPrice: number;
  readonly quantity: number;
  readonly realizedPnl: number;
  readonly returnRatio: number;
  readonly exitReason: string;
}

function formatCanonicalQuantity(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    return '0';
  }
  const fixed = value.toFixed(8);
  const trimmed = fixed.replace(/\.?0+$/, '');
  return trimmed.length > 0 ? trimmed : '0';
}

function resolveChanKSource(k: ChanK): StrategyMarketSource {
  const candidate = (k as { source?: unknown }).source;
  return candidate === 'qmt' || candidate === 'tdx'
    ? candidate
    : DEFAULT_DEV_MARKET_SOURCE;
}

function panelFrameToDevStrategyBars(
  frame: PanelFrame,
  options: {
    readonly period: number;
    readonly securityId: number;
    readonly source: StrategyMarketSource;
  },
): StrategyBar[] {
  const columns = frame.toColumns();
  const out: StrategyBar[] = [];
  for (let i = 0; i < columns.timestampMs.length; i++) {
    out.push({
      securityId: options.securityId,
      securityCode: columns.securityCode[i]!,
      source: options.source,
      period: options.period,
      timestamp: new Date(columns.timestampMs[i]!),
      type: 'complete',
      open: columns.open[i]!,
      high: columns.high[i]!,
      low: columns.low[i]!,
      close: columns.close[i]!,
      volume: formatCanonicalQuantity(columns.volume[i]!),
      amount: formatCanonicalQuantity(columns.amount[i]!),
      ...(columns.isSuspended[i] ? { isSuspended: true } : {}),
    });
  }
  out.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
  return out;
}

export interface LoadDevPanelDataInput {
  readonly targetCode: string;
  readonly targetSeriesByPeriod: ReadonlyMap<number, readonly ChanK[]>;
  readonly externalSeries?: readonly {
    readonly securityCode: string;
    readonly securityId: number;
    readonly period: number;
    readonly klines: readonly ChanK[];
  }[];
  readonly evaluationPeriod: number;
  readonly publicFrom: Date;
  readonly endAt: Date;
  readonly minDateMs?: number;
}

export interface LoadedDevPanelData {
  readonly barsBySecurityAndPeriod: Map<string, StrategyBar[]>;
  readonly securityMetadata: Record<string, BrokerSecurityMetadata>;
  readonly prewarmEndAt: Date;
  readonly resolvedEndAt: Date;
}

/**
 * 本地开发工作台与 CLI Runner 共享 `LocalFixturePanelDataAdapter` 装载器：
 * 将 `loadCanonicalKlines` 产出的多周期 K 线规整并通过 `PanelDataPort.loadDailyPanel`
 * 构建标准化 `PanelFrame` 与 `StrategyBar` 滑窗序列，彻底隔离手写转换/切片逻辑。
 */
export async function loadDevPanelData(
  input: LoadDevPanelDataInput,
): Promise<LoadedDevPanelData> {
  const {
    targetCode,
    targetSeriesByPeriod,
    externalSeries = [],
    evaluationPeriod,
    publicFrom,
    endAt,
    minDateMs = new Date('1996-12-16T00:00:00.000Z').getTime(),
  } = input;

  const dailyRecords: LocalFixtureDailyRecord[] = [];
  const queryPlan: Array<{
    readonly securityCode: string;
    readonly securityId: number;
    readonly period: number;
    readonly source: StrategyMarketSource;
    readonly minTsMs: number;
    readonly maxTsMs: number;
  }> = [];

  const collectSeries = (
    securityCode: string,
    securityId: number,
    period: number,
    klines: readonly ChanK[],
  ): void => {
    let minTsMs = Number.POSITIVE_INFINITY;
    let maxTsMs = Number.NEGATIVE_INFINITY;
    let dominantSource: StrategyMarketSource = DEFAULT_DEV_MARKET_SOURCE;

    for (const k of klines) {
      const tsMs =
        k.time instanceof Date ? k.time.getTime() : new Date(k.time).getTime();
      if (!Number.isFinite(tsMs) || tsMs < minDateMs) continue;
      if (tsMs < minTsMs) minTsMs = tsMs;
      if (tsMs > maxTsMs) maxTsMs = tsMs;
      const src = resolveChanKSource(k);
      dominantSource = src;
      dailyRecords.push({
        securityCode,
        timestampMs: tsMs,
        source: src,
        period,
        open: Number(k.open),
        high: Number(k.high),
        low: Number(k.low),
        close: Number(k.close),
        volume:
          k.volume !== null && k.volume !== undefined ? Number(k.volume) : 0,
        amount:
          k.amount !== null && k.amount !== undefined ? Number(k.amount) : 0,
      });
    }

    if (Number.isFinite(minTsMs) && Number.isFinite(maxTsMs)) {
      queryPlan.push({
        securityCode,
        securityId,
        period,
        source: dominantSource,
        minTsMs,
        maxTsMs,
      });
    }
  };

  for (const [period, klines] of targetSeriesByPeriod) {
    collectSeries(targetCode, DEFAULT_DEV_SECURITY_ID, period, klines);
  }
  for (const ext of externalSeries) {
    collectSeries(ext.securityCode, ext.securityId, ext.period, ext.klines);
  }

  const adapter = LocalFixturePanelDataAdapter.fromRecords({
    dailyBars: dailyRecords,
  });

  const barsBySecurityAndPeriod = new Map<string, StrategyBar[]>();
  const endAtMs = endAt.getTime();
  let resolvedMaxMs = endAtMs;

  for (const item of queryPlan) {
    const queryEndMs = Math.max(item.minTsMs, Math.min(item.maxTsMs, endAtMs));
    if (queryEndMs > resolvedMaxMs) {
      resolvedMaxMs = queryEndMs;
    }
    const frame = await adapter.loadDailyPanel({
      securityCodes: [item.securityCode],
      startDate: new Date(item.minTsMs),
      endDate: new Date(queryEndMs),
      period: item.period,
      sourceSelection: { kind: 'priority', sources: ['qmt', 'tdx'] },
    });
    const bars = panelFrameToDevStrategyBars(frame, {
      period: item.period,
      securityId: item.securityId,
      source: item.source,
    });
    barsBySecurityAndPeriod.set(
      seriesLookupKey(item.securityCode, item.period),
      bars,
    );
  }

  const evalBars =
    barsBySecurityAndPeriod.get(
      seriesLookupKey(targetCode, evaluationPeriod),
    ) ?? [];
  const dailyBars =
    barsBySecurityAndPeriod.get(seriesLookupKey(targetCode, DAILY_PERIOD)) ??
    evalBars;
  const publicFromMs = publicFrom.getTime();
  let preClose: number | undefined;
  for (let i = dailyBars.length - 1; i >= 0; i--) {
    const b = dailyBars[i]!;
    if (
      b.timestamp.getTime() < publicFromMs &&
      Number.isFinite(b.close) &&
      b.close > 0
    ) {
      preClose = b.close;
      break;
    }
  }
  if (preClose === undefined) {
    preClose = evalBars[0]?.open ?? DEV_DEFAULT_PRE_CLOSE;
  }

  const securityMetadata: Record<string, BrokerSecurityMetadata> = {
    [targetCode]: {
      name: targetCode === '000001' ? '上证指数' : targetCode,
      preClose,
    },
  };

  return {
    barsBySecurityAndPeriod,
    securityMetadata,
    prewarmEndAt: publicFrom,
    resolvedEndAt: new Date(resolvedMaxMs),
  };
}

export interface DevReplaySummary {
  readonly prewarmStatus: PrewarmStatusKind;
  readonly prewarmActual: number;
  readonly barCount: number;
  readonly publicBarCount: number;
  readonly perPeriodPrewarm: readonly StrategyPeriodPrewarmSummary[];
}

export function buildDevReplaySummary(options: {
  readonly output: StrategyPanelRunOutput;
  readonly strategyId: string;
  readonly evaluationBars: readonly StrategyBar[];
  readonly evaluationPeriod: number;
  readonly requiredBarCount: number;
  readonly publicFrom: Date;
}): DevReplaySummary {
  const {
    output,
    strategyId,
    evaluationBars,
    evaluationPeriod,
    requiredBarCount,
    publicFrom,
  } = options;
  const publicFromMs = publicFrom.getTime();
  const publicBarCount = evaluationBars.filter(
    (b) => b.timestamp.getTime() >= publicFromMs,
  ).length;
  const prewarmStats = output.prewarmByStrategy.get(strategyId);
  const prewarmActual = prewarmStats?.prewarmActual ?? 0;
  const prewarmStatus = prewarmStats?.prewarmStatus ?? 'empty';
  const perPeriodPrewarm =
    prewarmStats && prewarmStats.perPeriodPrewarm.length > 0
      ? prewarmStats.perPeriodPrewarm
      : [
          {
            period: evaluationPeriod,
            actual: prewarmActual,
            expected: requiredBarCount,
            status: prewarmStatus,
          },
        ];

  return {
    prewarmStatus,
    prewarmActual,
    barCount: evaluationBars.length,
    publicBarCount,
    perPeriodPrewarm,
  };
}

export function mapPortfolioOutputToDevArtifacts(options: {
  readonly output: StrategyPanelRunOutput;
  readonly securityCode: string;
  readonly evaluationPeriod: number;
  readonly securityId?: number;
}): {
  readonly signals: readonly SimulationSignal[];
  readonly closedTrades: readonly DevClosedTradeRecord[];
  readonly navSeries: readonly number[];
} {
  const {
    output,
    securityCode,
    evaluationPeriod,
    securityId = DEFAULT_DEV_SECURITY_ID,
  } = options;

  const collected: {
    readonly sortMs: number;
    readonly signal: SimulationSignal;
  }[] = [];

  for (const alpha of output.alphaSignals) {
    const sim = mapKernelSignalToSimulationSignal(
      {
        definitionId: SIMULATION_LOCAL_FIXTURE_IDENTITY.definitionId,
        versionId: SIMULATION_LOCAL_FIXTURE_IDENTITY.versionId,
        signalKind: alpha.signalKind,
        channel: {
          definitionId: SIMULATION_LOCAL_FIXTURE_IDENTITY.definitionId,
          versionId: SIMULATION_LOCAL_FIXTURE_IDENTITY.versionId,
          period: alpha.triggerPeriod,
        },
        triggerPeriod: alpha.triggerPeriod,
        intent: alpha.intent,
        ...(alpha.originPluginId
          ? { originPluginId: alpha.originPluginId }
          : {}),
        signalTime: alpha.signalTime,
        triggerPrice: alpha.triggerPrice,
        pivotTime: alpha.pivotTime,
        pivotPrice: alpha.pivotPrice,
        signalType: alpha.signalType,
        badgeText: alpha.badgeText,
        displayTag: alpha.displayTag,
        styleMeta: alpha.styleMeta,
        decisionTrace: alpha.decisionTrace,
        contextSnapshot: alpha.contextSnapshot,
        ruleSnapshot: alpha.ruleSnapshot,
      },
      {
        securityCode,
        period: alpha.triggerPeriod ?? evaluationPeriod,
      },
    );
    collected.push({ sortMs: alpha.signalTime.getTime(), signal: sim });
  }

  for (const exitEv of output.exitSignals) {
    const effective = availabilityKey({
      period: evaluationPeriod,
      timestamp: exitEv.signalTime,
    });
    const sim = mapKernelSignalToSimulationSignal(
      {
        definitionId: SIMULATION_LOCAL_FIXTURE_IDENTITY.definitionId,
        versionId: SIMULATION_LOCAL_FIXTURE_IDENTITY.versionId,
        signalKind: 'exit',
        channel: {
          definitionId: SIMULATION_LOCAL_FIXTURE_IDENTITY.definitionId,
          versionId: SIMULATION_LOCAL_FIXTURE_IDENTITY.versionId,
          period: evaluationPeriod,
        },
        triggerPeriod: evaluationPeriod,
        intent: 'RISK_CUT',
        originPluginId: exitEv.originPluginId,
        signalTime: exitEv.signalTime,
        triggerPrice: exitEv.triggerPrice,
        pivotTime: null,
        pivotPrice: null,
        signalType: 'VIRTUAL_EXIT',
        badgeText: exitEv.badgeText,
        decisionTrace: {
          status: 'SIGNAL_EMITTED',
          action: 'SELL',
          signalTag: 'VIRTUAL_EXIT',
          badgeText: exitEv.badgeText,
          reason: exitEv.reason,
          ruleId: exitEv.ruleId,
          exitKind: exitEv.exitKind,
          originPluginId: exitEv.originPluginId,
          effectiveTime: effective.toISOString(),
        },
        contextSnapshot: {
          action: 'SELL',
          signalTag: 'VIRTUAL_EXIT',
          badgeText: exitEv.badgeText,
          reason: exitEv.reason,
          exitKind: exitEv.exitKind,
          ruleId: exitEv.ruleId,
          ...(exitEv.evidence ? { evidence: exitEv.evidence } : {}),
        },
        ruleSnapshot: {},
      },
      {
        securityCode,
        period: evaluationPeriod,
      },
    );
    collected.push({ sortMs: exitEv.signalTime.getTime(), signal: sim });
  }

  collected.sort((a, b) => a.sortMs - b.sortMs);

  const closedTrades: DevClosedTradeRecord[] = output.closedTrades.map(
    (t: PortfolioClosedTradeRecord) => ({
      securityId,
      securityCode: t.securityCode,
      entryTime: t.entryTime,
      exitTime: t.exitTime,
      holdingBars: t.holdingBars,
      entryPrice: t.entryPrice,
      exitPrice: t.exitPrice,
      quantity: t.quantity,
      realizedPnl: t.realizedPnl,
      returnRatio: t.returnRatio,
      exitReason: t.exitReason,
    }),
  );

  const navSeries = output.dailyNav.map(
    (p) => Math.round(Number(p.totalEquityLi)) / 1000,
  );

  return {
    signals: collected.map((c) => c.signal),
    closedTrades,
    navSeries,
  };
}
