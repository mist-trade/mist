import { ConfigService } from '@nestjs/config';
import { SecurityIdentityMap } from '@app/market-data';
import type {
  StrategyBar,
  StrategyHistorySource,
  StrategyMarketSource,
  StrategyReplayMarketDataPort,
} from '@app/market-data';
import {
  LocalFixturePanelDataAdapter,
  MySqlPanelDataAdapter,
  PANEL_DEFAULT_SOURCE_PRIORITY,
  type LocalFixtureDailyRecord,
  type PanelDataPort,
  type PanelFrame,
  type PanelSourceSelection,
} from '@app/market-data/panel';
import { seriesLookupKey } from '@app/portfolio-engine';
import type { BrokerSecurityMetadata } from '@app/portfolio-engine';
import { DataSource, type Security } from '@app/shared-data';
import {
  CanonicalPolicyLoader,
  shanghaiMidnight,
  type ExternalContextRequirement,
} from '@app/strategy';

export const BACKTEST_PANEL_DATA_PORT = Symbol('BACKTEST_PANEL_DATA_PORT');

const DAILY_PERIOD = 1440;
const DAY_MS = 24 * 60 * 60 * 1000;

function formatCanonicalNumberString(value: number): string {
  if (!Number.isFinite(value) || value < 0) {
    return '0';
  }
  const fixed = value.toFixed(8);
  const trimmed = fixed.replace(/\.?0+$/, '');
  return trimmed.length > 0 ? trimmed : '0';
}

export function isPanelDataPort(
  candidate: unknown,
): candidate is PanelDataPort {
  return (
    Boolean(candidate) &&
    typeof candidate === 'object' &&
    typeof (candidate as { loadDailyPanel?: unknown }).loadDailyPanel ===
      'function' &&
    typeof (candidate as { loadIntradayBars?: unknown }).loadIntradayBars ===
      'function'
  );
}

/**
 * 生产/服务端回测 `PanelDataPort` 工厂：按 ConfigService 装配 `MySqlPanelDataAdapter`。
 */
export function createBacktestPanelDataPort(
  config: ConfigService,
): PanelDataPort {
  return new MySqlPanelDataAdapter({
    connection: {
      host: config.get<string>('mysql_server_host') ?? '127.0.0.1',
      port: config.get<number>('mysql_server_port') ?? 3306,
      user: config.get<string>('mysql_server_username') ?? 'root',
      password: config.get<string>('mysql_server_password') ?? '',
      database: config.get<string>('mysql_server_database') ?? 'mist',
    },
    identityMap: new SecurityIdentityMap(),
  });
}

export function resolveBacktestPanelSourceSelection(
  source: DataSource | string,
): PanelSourceSelection {
  if (source === DataSource.CANONICAL) {
    try {
      const policy = CanonicalPolicyLoader.load();
      return { kind: 'policy', policy };
    } catch {
      return {
        kind: 'priority',
        sources: [...PANEL_DEFAULT_SOURCE_PRIORITY],
      };
    }
  }
  return {
    kind: 'provider',
    source: source as StrategyHistorySource,
  };
}

function estimateLookbackDays(period: number, requiredBars: number): number {
  const safeBars = Math.max(1, Math.trunc(requiredBars));
  if (period >= DAILY_PERIOD) {
    return Math.max(180, safeBars * 3 + 60);
  }
  const barsPerDay = Math.max(1, Math.floor(240 / Math.max(1, period)));
  const tradingDays = Math.ceil(safeBars / barsPerDay);
  return Math.max(20, tradingDays * 3 + 14);
}

function computeLookbackStartDate(
  startDate: Date,
  period: number,
  requiredBars: number,
): Date {
  const days = estimateLookbackDays(period, requiredBars);
  return new Date(startDate.getTime() - days * DAY_MS);
}

function resolveBarSourceLabel(
  source: DataSource | string,
): StrategyMarketSource {
  if (source === DataSource.QMT) return 'qmt';
  return 'tdx';
}

export function panelFrameToStrategyBarsByCode(
  frame: PanelFrame,
  options: {
    readonly period: number;
    readonly source: StrategyMarketSource;
    readonly securityIdByCode: ReadonlyMap<string, number>;
    readonly onBar?: (bar: StrategyBar) => void;
  },
): Map<string, StrategyBar[]> {
  const columns = frame.toColumns();
  const out = new Map<string, StrategyBar[]>();

  for (let i = 0; i < columns.timestampMs.length; i++) {
    const securityCode = columns.securityCode[i]!;
    const timestampMs = columns.timestampMs[i]!;
    const bar: StrategyBar = {
      securityId: options.securityIdByCode.get(securityCode) ?? 0,
      securityCode,
      source: options.source,
      period: options.period,
      timestamp: new Date(timestampMs),
      type: 'complete',
      open: columns.open[i]!,
      high: columns.high[i]!,
      low: columns.low[i]!,
      close: columns.close[i]!,
      volume: formatCanonicalNumberString(columns.volume[i]!),
      amount: formatCanonicalNumberString(columns.amount[i]!),
      ...(columns.isSuspended[i] ? { isSuspended: true } : {}),
    };
    options.onBar?.(bar);
    let list = out.get(securityCode);
    if (!list) {
      list = [];
      out.set(securityCode, list);
    }
    list.push(bar);
  }

  for (const list of out.values()) {
    list.sort((a, b) => a.timestamp.getTime() - b.timestamp.getTime());
  }
  return out;
}

export interface LoadBacktestPanelBarsOptions {
  readonly panelPort: PanelDataPort;
  readonly targets: readonly {
    readonly code: string;
    readonly security: Security;
  }[];
  readonly evaluationPeriod: number;
  readonly requiredBarCount: number;
  readonly contextRequirements: Readonly<Record<number, number>>;
  readonly surveillancePeriods: readonly number[];
  readonly externalContextRequirements: readonly ExternalContextRequirement[];
  readonly source: DataSource | string;
  readonly startDate: Date;
  readonly endDate: Date;
  readonly onBarLoaded?: (bar: StrategyBar) => void;
}

export interface LoadedBacktestPanelData {
  readonly barsBySecurityAndPeriod: Map<string, StrategyBar[]>;
  readonly securityMetadata: Record<string, BrokerSecurityMetadata>;
}

/**
 * 统一经由 `PanelDataPort` 拉取回测所需主/次/跨标的行情切片与首日涨跌停 `preClose` 基准。
 */
export async function loadBacktestPanelData(
  options: LoadBacktestPanelBarsOptions,
): Promise<LoadedBacktestPanelData> {
  const {
    panelPort,
    targets,
    evaluationPeriod,
    requiredBarCount,
    contextRequirements,
    surveillancePeriods,
    externalContextRequirements,
    source,
    startDate,
    endDate,
    onBarLoaded,
  } = options;

  const sourceSelection = resolveBacktestPanelSourceSelection(source);
  const barSourceLabel = resolveBarSourceLabel(source);
  const targetCodes = targets.map((t) => t.code);
  const securityIdByCode = new Map<string, number>();
  const securityMetadata: Record<string, BrokerSecurityMetadata> = {};

  for (const t of targets) {
    securityIdByCode.set(t.code, t.security.id);
    if (typeof t.security.name === 'string' && t.security.name.length > 0) {
      securityMetadata[t.code] = { name: t.security.name };
    }
  }
  for (const req of externalContextRequirements) {
    if (
      req.securityId !== undefined &&
      !securityIdByCode.has(req.securityCode)
    ) {
      securityIdByCode.set(req.securityCode, req.securityId);
    }
  }

  const periodRequiredBars = new Map<number, number>();
  const registerTargetPeriod = (period: number, minBars: number): void => {
    const safeMin = Math.max(1, Math.trunc(minBars));
    const prev = periodRequiredBars.get(period) ?? 0;
    if (safeMin > prev) {
      periodRequiredBars.set(period, safeMin);
    }
  };
  registerTargetPeriod(evaluationPeriod, requiredBarCount);
  for (const [rawPeriod, minBars] of Object.entries(contextRequirements)) {
    const p = Number(rawPeriod);
    if (Number.isSafeInteger(p) && p > 0) {
      registerTargetPeriod(p, minBars);
    }
  }
  for (const sp of surveillancePeriods) {
    if (Number.isSafeInteger(sp) && sp > 0 && sp < evaluationPeriod) {
      registerTargetPeriod(sp, 120);
    }
  }

  const barsBySecurityAndPeriod = new Map<string, StrategyBar[]>();
  const publicFromMs = startDate.getTime();

  // 1. 拉取主标的各周期（评估/上下文/盘中监控）
  for (const [period, budgetBars] of periodRequiredBars) {
    const queryStart = computeLookbackStartDate(startDate, period, budgetBars);
    const frame = await panelPort.loadDailyPanel({
      securityCodes: targetCodes,
      startDate: queryStart,
      endDate,
      period,
      sourceSelection,
    });
    const byCode = panelFrameToStrategyBarsByCode(frame, {
      period,
      source: barSourceLabel,
      securityIdByCode,
      onBar: onBarLoaded,
    });
    for (const [code, bars] of byCode) {
      const prewarmBars = bars.filter(
        (b) => b.timestamp.getTime() < publicFromMs,
      );
      const publicBars = bars.filter(
        (b) => b.timestamp.getTime() >= publicFromMs,
      );
      const trimmedPrewarm =
        prewarmBars.length > budgetBars
          ? prewarmBars.slice(prewarmBars.length - budgetBars)
          : prewarmBars;
      barsBySecurityAndPeriod.set(seriesLookupKey(code, period), [
        ...trimmedPrewarm,
        ...publicBars,
      ]);
    }
  }

  // 2. 拉取外部跨标的依赖序列
  for (const req of externalContextRequirements) {
    const key = seriesLookupKey(req.securityCode, req.period);
    if (barsBySecurityAndPeriod.has(key)) {
      continue;
    }
    const queryStart = computeLookbackStartDate(
      startDate,
      req.period,
      req.minBars,
    );
    const frame = await panelPort.loadDailyPanel({
      securityCodes: [req.securityCode],
      startDate: queryStart,
      endDate,
      period: req.period,
      sourceSelection,
    });
    const byCode = panelFrameToStrategyBarsByCode(frame, {
      period: req.period,
      source: barSourceLabel,
      securityIdByCode,
      onBar: onBarLoaded,
    });
    const extBars = byCode.get(req.securityCode);
    if (extBars && extBars.length > 0) {
      const prewarm = extBars.filter(
        (b) => b.timestamp.getTime() < publicFromMs,
      );
      const pub = extBars.filter((b) => b.timestamp.getTime() >= publicFromMs);
      const trimmedPrewarm =
        prewarm.length > req.minBars
          ? prewarm.slice(prewarm.length - req.minBars)
          : prewarm;
      barsBySecurityAndPeriod.set(key, [...trimmedPrewarm, ...pub]);
    }
  }

  // 3. 首日涨跌停基准 preClose（严格以上海零点为日线截止，防止当日收盘泄漏）
  const midnightStart = shanghaiMidnight(startDate);
  const midnightMs = midnightStart.getTime();
  const missingPreCloseCodes: string[] = [];

  const alreadyQueriedDaily = periodRequiredBars.has(DAILY_PERIOD);
  for (const code of targetCodes) {
    const dailyBars = barsBySecurityAndPeriod.get(
      seriesLookupKey(code, DAILY_PERIOD),
    );
    let foundPreClose: number | undefined;
    if (dailyBars) {
      for (let i = dailyBars.length - 1; i >= 0; i--) {
        const b = dailyBars[i]!;
        if (
          b.timestamp.getTime() < midnightMs &&
          b.isSuspended !== true &&
          Number.isFinite(b.close) &&
          b.close > 0
        ) {
          foundPreClose = b.close;
          break;
        }
      }
    }
    if (foundPreClose !== undefined) {
      securityMetadata[code] = {
        ...(securityMetadata[code] ?? {}),
        preClose: foundPreClose,
      };
    } else if (!alreadyQueriedDaily) {
      missingPreCloseCodes.push(code);
    }
  }

  if (missingPreCloseCodes.length > 0) {
    const preCloseStart = new Date(midnightMs - 45 * DAY_MS);
    const frame = await panelPort.loadDailyPanel({
      securityCodes: missingPreCloseCodes,
      startDate: preCloseStart,
      endDate: midnightStart,
      period: DAILY_PERIOD,
      sourceSelection,
    });
    const byCode = panelFrameToStrategyBarsByCode(frame, {
      period: DAILY_PERIOD,
      source: barSourceLabel,
      securityIdByCode,
    });
    for (const [code, bars] of byCode) {
      for (let i = bars.length - 1; i >= 0; i--) {
        const b = bars[i]!;
        if (
          b.timestamp.getTime() < midnightMs &&
          b.isSuspended !== true &&
          Number.isFinite(b.close) &&
          b.close > 0
        ) {
          securityMetadata[code] = {
            ...(securityMetadata[code] ?? {}),
            preClose: b.close,
          };
          break;
        }
      }
    }
  }

  return {
    barsBySecurityAndPeriod,
    securityMetadata,
  };
}

/**
 * 兼容桥：仅当跨模块集成单测注入旧 `StrategyReplayMarketDataPort`（无 `loadDailyPanel`）时，
 * 透明桥接为 `PanelDataPort` 经 `LocalFixturePanelDataAdapter` 产出规范化 `PanelFrame`。
 */
export class ReplayPortToPanelDataBridge implements PanelDataPort {
  private readonly loadedCache = new Map<string, readonly StrategyBar[]>();

  constructor(
    private readonly legacyPort: StrategyReplayMarketDataPort,
    private readonly securityIdByCode: ReadonlyMap<string, number>,
  ) {}

  async loadDailyPanel(query: {
    readonly securityCodes: readonly string[];
    readonly startDate: Date;
    readonly endDate: Date;
    readonly period?: number;
    readonly sourceSelection?: PanelSourceSelection;
  }): Promise<PanelFrame> {
    const period = query.period ?? DAILY_PERIOD;
    const selection =
      query.sourceSelection?.kind === 'provider'
        ? { kind: 'provider' as const, source: query.sourceSelection.source }
        : { kind: 'canonical' as const };
    const dailyRecords: LocalFixtureDailyRecord[] = [];

    for (const code of query.securityCodes) {
      const cacheKey = `${code}\u0000${period}\u0000${query.endDate.getTime()}`;
      let collected = this.loadedCache.get(cacheKey);
      if (!collected) {
        const securityId = this.securityIdByCode.get(code);
        const target =
          selection.kind === 'canonical' || securityId === undefined
            ? { securityCode: code }
            : { securityId };
        const bars: StrategyBar[] = [];

        if (typeof this.legacyPort.loadReplayWindow === 'function') {
          const prewarm = await this.legacyPort.loadReplayWindow({
            ...target,
            selection,
            period,
            endAt: query.endDate,
            requiredBars: 500,
          });
          if (Array.isArray(prewarm?.bars)) {
            bars.push(...prewarm.bars);
          }
        }

        if (typeof this.legacyPort.readReplayPage === 'function') {
          let afterTimestamp: Date | undefined;
          for (let page = 0; page < 100; page++) {
            const resp = await this.legacyPort.readReplayPage({
              ...target,
              selection,
              period,
              startAt: query.startDate,
              endAt: query.endDate,
              afterTimestamp,
            });
            if (Array.isArray(resp?.bars)) {
              bars.push(...resp.bars);
            }
            if (!resp?.nextAfterTimestamp) {
              break;
            }
            afterTimestamp = resp.nextAfterTimestamp;
          }
        }

        collected = bars;
        this.loadedCache.set(cacheKey, collected);
      }

      for (const bar of collected) {
        const tsMs =
          bar.timestamp instanceof Date
            ? bar.timestamp.getTime()
            : new Date(bar.timestamp).getTime();
        if (
          tsMs < query.startDate.getTime() ||
          tsMs > query.endDate.getTime()
        ) {
          continue;
        }
        dailyRecords.push({
          securityCode: bar.securityCode || code,
          timestampMs: tsMs,
          source: bar.source ?? 'tdx',
          period: bar.period ?? period,
          open: bar.open,
          high: bar.high,
          low: bar.low,
          close: bar.close,
          volume: Number(bar.volume ?? 0),
          amount: Number(bar.amount ?? 0),
          ...(bar.isSuspended ? { isSuspended: true } : {}),
        });
      }
    }

    const adapter = LocalFixturePanelDataAdapter.fromRecords({
      dailyBars: dailyRecords,
    });
    return adapter.loadDailyPanel({
      securityCodes: query.securityCodes,
      startDate: query.startDate,
      endDate: query.endDate,
      period,
      sourceSelection:
        query.sourceSelection?.kind === 'provider'
          ? query.sourceSelection
          : { kind: 'priority', sources: ['qmt', 'tdx'] },
    });
  }

  async loadIntradayBars(): Promise<
    ReadonlyMap<string, readonly StrategyBar[]>
  > {
    return new Map();
  }
}
