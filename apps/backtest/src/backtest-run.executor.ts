import {
  forwardRef,
  Inject,
  Injectable,
  Logger,
  Optional,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { ConfigService } from '@nestjs/config';
import {
  BacktestRun,
  BacktestRunStatus,
  BacktestSignalResult,
  BacktestTradeResult,
  DataSource,
  Period,
  Security,
  StrategyDefinition,
  StrategyRuleSchemaVersion,
  StrategySignalKind,
  StrategySignalSource,
  StrategyVersion,
  isBacktestSource,
  type BacktestNavPoint,
  type BacktestTargetIssue,
} from '@app/shared-data';
import {
  compileStoredDefinitionVersion,
  DEFAULT_BROKER_INITIAL_CASH,
  ensureStandardPluginsRegistered,
  EXECUTION_RULES,
  ExternalFactorPluginLoader,
  InMemoryFactorPluginRegistry,
  mapKernelSignalToPersistencePayload,
  MarketRiskRegime,
  TRADING_LAYER_DEFAULTS,
  yuanToLi,
  type CompiledStoredDefinition,
  type ExternalContextRequirement,
  type MacroRegimeSnapshot,
  type SignalChannelRef,
} from '@app/strategy';
import {
  buildPerStrategyNavSnapshots,
  runDecisionFlowPortfolioBacktest,
  type DecisionFlowCapturedSignal,
  type PortfolioExitSignalEvent,
  type StrategyPanelPlanConfig,
} from '@app/portfolio-engine';
import type { StrategyReplayMarketDataPort } from '@app/market-data';
import type { PanelDataPort } from '@app/market-data/panel';
import {
  computePerformanceSummary,
  computePortfolioSharpeRatio,
  computeUnderwaterDuration,
  type PortfolioSharpeInput,
} from '@app/indicators';
import { DataSource as TypeOrmDataSource, In, Repository } from 'typeorm';
import {
  BACKTEST_BAR_LIMITS,
  BACKTEST_EXECUTION_MODES,
  type BacktestExecutionMode,
} from '@app/config';
import { BacktestMarketDataAdapter } from './backtest-market-data.adapter';
import {
  BACKTEST_PANEL_DATA_PORT,
  isPanelDataPort,
  loadBacktestPanelData,
  ReplayPortToPanelDataBridge,
} from './backtest-panel-data.provider';
import { BacktestRunFailure } from './backtest-run-error';
import { HealthStateService } from './health/health-state.service';
import { BacktestSuiteExecutor } from './suite/backtest-suite.executor';

const BACKTEST_CALCULATION_BATCH_SIZE = 100;
const BACKTEST_RESULT_BATCH_SIZE = 100;
const ENV_BACKTEST_RUN_TIMEOUT_MS = 'BACKTEST_RUN_TIMEOUT_MS';
const ENV_BACKTEST_MAX_BARS_PER_RUN = 'BACKTEST_MAX_BARS_PER_RUN';
const ENV_BACKTEST_EXECUTION_MODE = 'BACKTEST_EXECUTION_MODE';
const DEFAULT_BACKTEST_RUN_TIMEOUT_MS = 1_800_000;

export interface DailyNavSnapshot {
  readonly date: string;
  readonly securityCode: string;
  readonly totalEquity: number;
  readonly cash: number;
  readonly marketValue: number;
  readonly realizedPnl?: number;
}

export function resolveBacktestMaxBarsPerRun(
  mode: BacktestExecutionMode | undefined,
  configuredMaxBars: number | undefined,
): number {
  if (configuredMaxBars !== undefined) {
    if (
      mode === BACKTEST_EXECUTION_MODES.UNLIMITED &&
      configuredMaxBars === BACKTEST_BAR_LIMITS.UNLIMITED_SENTINEL
    ) {
      return Number.POSITIVE_INFINITY;
    }
    return configuredMaxBars;
  }
  if (mode === BACKTEST_EXECUTION_MODES.UNLIMITED) {
    return Number.POSITIVE_INFINITY;
  }
  if (mode === BACKTEST_EXECUTION_MODES.PORTFOLIO) {
    return BACKTEST_BAR_LIMITS.PORTFOLIO_DEFAULT;
  }
  return BACKTEST_BAR_LIMITS.STANDARD_DEFAULT;
}

export class ReplayBudget {
  consumed = 0;
  private lastYieldConsumed = -1;

  constructor(
    private readonly maxBars: number,
    private readonly deadlineAt: number,
  ) {}

  consume(): void {
    if (Date.now() >= this.deadlineAt) {
      throw new BacktestRunFailure('BACKTEST_EXECUTION_TIMEOUT');
    }
    this.consumed += 1;
    if (Number.isFinite(this.maxBars) && this.consumed > this.maxBars) {
      throw new BacktestRunFailure('BACKTEST_BAR_LIMIT_EXCEEDED');
    }
  }

  checkDeadline(): void {
    if (Date.now() >= this.deadlineAt) {
      throw new BacktestRunFailure('BACKTEST_EXECUTION_TIMEOUT');
    }
  }

  async checkpoint(forceYield = false): Promise<void> {
    this.checkDeadline();
    const shouldYield =
      forceYield || this.consumed % BACKTEST_CALCULATION_BATCH_SIZE === 0;
    if (!shouldYield || this.lastYieldConsumed === this.consumed) return;
    this.lastYieldConsumed = this.consumed;
    await new Promise<void>((resolve) => setImmediate(resolve));
    this.checkDeadline();
  }
}

@Injectable()
export class BacktestRunExecutor {
  private readonly logger = new Logger(BacktestRunExecutor.name);

  constructor(
    @InjectRepository(BacktestRun)
    private readonly runRepository: Repository<BacktestRun>,
    @InjectRepository(BacktestSignalResult)
    private readonly resultRepository: Repository<BacktestSignalResult>,
    @InjectRepository(BacktestTradeResult)
    private readonly tradeRepository: Repository<BacktestTradeResult>,
    @InjectRepository(StrategyVersion)
    private readonly versionRepository: Repository<StrategyVersion>,
    @InjectRepository(Security)
    private readonly securityRepository: Repository<Security>,
    @InjectRepository(StrategyDefinition)
    private readonly definitionRepository: Repository<StrategyDefinition>,
    @Optional()
    private readonly marketData?:
      | BacktestMarketDataAdapter
      | StrategyReplayMarketDataPort
      | PanelDataPort,
    private readonly dataSource?: TypeOrmDataSource,
    private readonly config?: ConfigService,
    private readonly health?: HealthStateService,
    @Optional()
    @Inject(forwardRef(() => BacktestSuiteExecutor))
    private readonly suiteExecutor?: BacktestSuiteExecutor,
    @Optional()
    @Inject(BACKTEST_PANEL_DATA_PORT)
    private readonly panelDataPort?: PanelDataPort,
  ) {}

  async execute(runId: number): Promise<void> {
    let claimed: BacktestRun | null;
    try {
      claimed = await this.claim(runId);
    } catch (error) {
      this.health?.recordRunFailed('BACKTEST_DATABASE_ERROR', 0);
      await this.failAndCleanup(runId, classifyFailure(error));
      this.logger.error(
        `Backtest run ${runId} could not be claimed`,
        errorTrace(error),
      );
      return;
    }
    if (!claimed) return;

    const startedAt = Date.now();
    try {
      if (this.suiteExecutor?.isMasterSuiteRun(claimed)) {
        await this.suiteExecutor.executeSuite(claimed, async (childRunId) => {
          await this.executeChild(childRunId);
        });
      } else {
        await this.replay(claimed);
      }
      const durationMs = Date.now() - startedAt;
      this.health?.recordRunCompleted(durationMs);
      this.logger.log(
        `backtest run completed runId=${runId} durationMs=${durationMs}`,
      );
    } catch (error) {
      const failure = classifyFailure(error);
      this.health?.recordRunFailed(failure.code, Date.now() - startedAt);
      await this.failAndCleanup(runId, failure);
      this.logger.error(
        `Backtest run ${runId} failed reason=${failure.code}`,
        errorTrace(error),
      );
    }
  }

  async executeChild(runId: number): Promise<void> {
    let claimed: BacktestRun | null;
    try {
      claimed = await this.claim(runId);
    } catch (error) {
      await this.failAndCleanup(runId, classifyFailure(error));
      throw error;
    }
    if (!claimed) return;
    try {
      await this.replay(claimed);
    } catch (error) {
      const failure = classifyFailure(error);
      await this.failAndCleanup(runId, failure);
      throw error;
    }
  }

  private async claim(runId: number): Promise<BacktestRun | null> {
    const result = await this.runRepository.update(
      { id: runId, status: BacktestRunStatus.PENDING },
      { status: BacktestRunStatus.RUNNING, startedAt: new Date() },
    );
    if (result.affected !== 1) return null;
    const run = await this.runRepository.findOne({ where: { id: runId } });
    if (!run) throw new Error(`claimed backtest run ${runId} disappeared`);
    return run;
  }

  private resolvePanelDataPort(
    securityIdByCode: ReadonlyMap<string, number>,
  ): PanelDataPort {
    if (this.panelDataPort) {
      return this.panelDataPort;
    }
    if (isPanelDataPort(this.marketData)) {
      return this.marketData;
    }
    if (this.marketData) {
      return new ReplayPortToPanelDataBridge(
        this.marketData as StrategyReplayMarketDataPort,
        securityIdByCode,
      );
    }
    throw new BacktestRunFailure('BACKTEST_EXECUTION_FAILED');
  }

  private async replay(run: BacktestRun): Promise<void> {
    if (!isBacktestSource(run.source)) {
      throw new BacktestRunFailure('BACKTEST_SOURCE_UNSUPPORTED');
    }
    if (!Array.isArray(run.targetUniverse) || run.targetUniverse.length === 0) {
      throw new BacktestRunFailure('BACKTEST_TARGET_UNIVERSE_EMPTY');
    }

    const version = await this.versionRepository.findOne({
      where: { id: run.strategyVersionId },
    });
    if (!version) throw new BacktestRunFailure('BACKTEST_EXECUTION_FAILED');
    if (version.ruleSchemaVersion !== StrategyRuleSchemaVersion.V1) {
      throw new BacktestRunFailure('BACKTEST_EXECUTION_FAILED');
    }
    const definition = await this.definitionRepository.findOne({
      where: { id: run.strategyDefinitionId },
    });
    if (!definition) throw new BacktestRunFailure('BACKTEST_EXECUTION_FAILED');

    const compiledRaw: CompiledStoredDefinition =
      compileStoredDefinitionVersion({
        kind: run.kind,
        rule: version.rule as Record<string, unknown>,
        signalKind: version.signalKind,
        evaluationPeriod: run.period,
      });
    this.logger.log(
      `backtest plan compiled runId=${run.id} sourceKind=${compiledRaw.sourceKind} requiredBarCount=${compiledRaw.requiredBarCount}`,
    );

    const timeoutMs =
      this.config?.get<number>(ENV_BACKTEST_RUN_TIMEOUT_MS) ??
      DEFAULT_BACKTEST_RUN_TIMEOUT_MS;
    const executionMode = this.config?.get<BacktestExecutionMode>(
      ENV_BACKTEST_EXECUTION_MODE,
    );
    const configuredMaxBars = this.config?.get<number>(
      ENV_BACKTEST_MAX_BARS_PER_RUN,
    );
    const maxBars = resolveBacktestMaxBarsPerRun(
      executionMode,
      configuredMaxBars,
    );
    const budget = new ReplayBudget(maxBars, Date.now() + timeoutMs);

    if (run.targetUniverse.some((code) => typeof code !== 'string')) {
      throw new BacktestRunFailure('BACKTEST_TARGET_UNIVERSE_EMPTY');
    }
    const normalizedTargets = [
      ...new Set(run.targetUniverse.map(normalizeCode)),
    ];
    if (
      normalizedTargets.length === 0 ||
      normalizedTargets.some((code) => code.length === 0)
    ) {
      throw new BacktestRunFailure('BACKTEST_TARGET_UNIVERSE_EMPTY');
    }
    const securities = await this.securityRepository.find({
      where: { code: In(normalizedTargets) },
    });
    const byCode = new Map(
      securities.map((security) => [security.code, security]),
    );
    const compiled = await this.attachExternalSecurityIds(compiledRaw, byCode);

    const issues: BacktestTargetIssue[] = [];
    const executable: Array<{ code: string; security: Security }> = [];
    const seenSecurityIds = new Set<number>();
    for (const code of normalizedTargets) {
      if (!byCode.has(code)) {
        issues.push({ securityCode: code, code: 'SECURITY_NOT_FOUND' });
        this.health?.recordTargetIssue('SECURITY_NOT_FOUND');
        this.logger.warn(
          `backtest target_issue code=SECURITY_NOT_FOUND securityCode=${code}`,
        );
        continue;
      }
      const security = byCode.get(code);
      if (!security || seenSecurityIds.has(security.id)) continue;
      seenSecurityIds.add(security.id);
      executable.push({ code, security });
    }
    if (executable.length === 0) {
      throw new BacktestRunFailure(
        'BACKTEST_NO_EXECUTABLE_TARGETS',
        'BACKTEST_NO_EXECUTABLE_TARGETS',
        undefined,
        uniqueIssues(issues),
      );
    }

    const securityIdByCode = new Map<string, number>();
    for (const item of executable) {
      securityIdByCode.set(item.code, item.security.id);
    }
    for (const extReq of compiled.externalContextRequirements) {
      if (extReq.securityId !== undefined) {
        securityIdByCode.set(extReq.securityCode, extReq.securityId);
      }
    }

    const surveillancePeriods = compiled.surveillancePeriods.filter(
      (period) => period < run.period,
    );

    const panelPort = this.resolvePanelDataPort(securityIdByCode);
    const loadedPanel = await loadBacktestPanelData({
      panelPort,
      targets: executable,
      evaluationPeriod: run.period,
      requiredBarCount: compiled.requiredBarCount,
      contextRequirements: compiled.contextRequirements,
      surveillancePeriods,
      externalContextRequirements: compiled.externalContextRequirements,
      source: run.source,
      startDate: run.startDate,
      endDate: run.endDate,
      onBarLoaded: () => {
        budget.consume();
      },
    });

    const strategyToCode = new Map<string, string>();
    const plans: StrategyPanelPlanConfig[] = executable.map(({ code }) => {
      const sanitizedCode = code.replace(/:/g, '_');
      const strategyId = `def_${run.strategyDefinitionId}_v${run.strategyVersionId}_${sanitizedCode}`;
      strategyToCode.set(strategyId, code);
      const registry = new InMemoryFactorPluginRegistry();
      ensureStandardPluginsRegistered(registry);
      ExternalFactorPluginLoader.registerExternalPlugins(registry);

      return {
        strategyId,
        securityCode: code,
        flow: compiled.flow,
        registry,
        evaluationPeriod: run.period,
        requiredBarCount: compiled.requiredBarCount,
        contextRequirements: compiled.contextRequirements,
        externalContextRequirements: compiled.externalContextRequirements,
        surveillancePeriods,
        ruleSnapshot: compiled.ruleSnapshot,
        definitionId: run.strategyDefinitionId,
        versionId: run.strategyVersionId,
      };
    });

    const runMacroRegime = extractMacroRegime(
      (run as { contextSnapshot?: { macroRegime?: unknown } }).contextSnapshot
        ?.macroRegime,
    );

    const portfolioOutput = await runDecisionFlowPortfolioBacktest({
      plans,
      barsBySecurityAndPeriod: loadedPanel.barsBySecurityAndPeriod,
      publicFrom: run.startDate,
      endAt: run.endDate,
      executionMode: 'next_bar_open',
      initialCashPerStrategyLi: yuanToLi(DEFAULT_BROKER_INITIAL_CASH),
      cashPoolMode: 'ISOLATED',
      lotSize: TRADING_LAYER_DEFAULTS.DEFAULT_LOT_SIZE,
      feeEnabled: true,
      slippageRatio: EXECUTION_RULES.DEFAULT_SLIPPAGE_RATIO,
      cashAllocationRatio: TRADING_LAYER_DEFAULTS.DEFAULT_CASH_ALLOCATION_RATIO,
      macroRegime: runMacroRegime,
      securityMetadata: loadedPanel.securityMetadata,
      onProgress: async () => {
        budget.consume();
        await budget.checkpoint();
      },
    });
    await budget.checkpoint(true);

    const prewarmActuals: number[] = [];
    for (const plan of plans) {
      const stats = portfolioOutput.prewarmByStrategy.get(plan.strategyId);
      if (stats?.hasPublicBars) {
        prewarmActuals.push(stats.prewarmActual);
      } else {
        issues.push({
          securityCode: plan.securityCode,
          code: 'NO_HISTORICAL_BARS',
        });
        this.health?.recordTargetIssue('NO_HISTORICAL_BARS');
        this.logger.warn(
          `backtest target_issue code=NO_HISTORICAL_BARS securityCode=${plan.securityCode}`,
        );
      }
    }

    // 信号落盘映射：按时间统一合流 Alpha 信号与 [4] 虚拟风控出场信号
    const results: BacktestSignalResult[] = [];
    const matchedCodes = new Set<string>();
    const channel: SignalChannelRef = {
      definitionId: run.strategyDefinitionId,
      versionId: run.strategyVersionId,
      period: run.period,
    };

    const persistableEntries: Array<{
      readonly sortMs: number;
      readonly entity: BacktestSignalResult;
    }> = [];

    for (const sig of portfolioOutput.alphaSignals) {
      const securityId = securityIdByCode.get(sig.securityCode);
      if (securityId === undefined) continue;
      matchedCodes.add(sig.securityCode);
      persistableEntries.push({
        sortMs: sig.signalTime.getTime(),
        entity: this.buildAlphaSignalEntity(
          run,
          sig,
          securityId,
          channel,
          compiled.ruleSnapshot,
        ),
      });
    }

    for (const exitEv of portfolioOutput.exitSignals) {
      const securityId = securityIdByCode.get(exitEv.securityCode);
      if (securityId === undefined) continue;
      matchedCodes.add(exitEv.securityCode);
      persistableEntries.push({
        sortMs: exitEv.signalTime.getTime(),
        entity: this.buildVirtualExitSignalEntity(
          run,
          exitEv,
          securityId,
          channel,
          compiled.ruleSnapshot,
        ),
      });
    }

    persistableEntries.sort((a, b) => a.sortMs - b.sortMs);
    for (const entry of persistableEntries) {
      results.push(entry.entity);
      if (results.length >= BACKTEST_RESULT_BATCH_SIZE) {
        await this.flushResults(results);
      }
    }
    const signalCount = persistableEntries.length;

    const trades: BacktestTradeResult[] = portfolioOutput.closedTrades.map(
      (t) =>
        this.tradeRepository.create({
          backtestRunId: run.id,
          securityId: securityIdByCode.get(t.securityCode) ?? 0,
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

    const perStrategyNav = buildPerStrategyNavSnapshots(
      portfolioOutput.steps,
      plans,
    );
    const allNavHistories: (readonly DailyNavSnapshot[])[] = [];
    for (const [code, snapshots] of perStrategyNav) {
      if (snapshots.length === 0) continue;
      allNavHistories.push(
        snapshots.map((s) => ({
          date: s.date,
          securityCode: code,
          totalEquity: s.equity,
          cash: s.cash,
          marketValue: Math.max(0, s.equity - s.cash),
          realizedPnl: s.realizedPnl,
        })),
      );
    }

    const sortedDates = collectSortedDates(allNavHistories);
    const { navSeries: combinedNavSeries, navPoints } =
      combineDailyNavHistories(allNavHistories, DEFAULT_BROKER_INITIAL_CASH);
    const closedTradesSnapshot: readonly BacktestTradeResult[] = [...trades];
    const summary = computePerformanceSummary(
      combinedNavSeries,
      closedTradesSnapshot,
    );
    const sharpeRatio = computePortfolioSharpeRatio(
      alignEquityReturns(allNavHistories, sortedDates),
    );
    const maxUnderwaterDuration = computeUnderwaterDuration(combinedNavSeries);

    await this.flushResults(results);
    await this.flushTrades(trades);

    const prewarmMinActual =
      prewarmActuals.length > 0 ? Math.min(...prewarmActuals) : null;
    const prewarmMinExpected = compiled.requiredBarCount;
    const prewarmStatus =
      prewarmMinActual === null
        ? null
        : prewarmMinActual >= prewarmMinExpected
          ? 'full'
          : prewarmMinActual > 0
            ? 'partial'
            : 'empty';

    const completed = await this.runRepository.update(
      { id: run.id, status: BacktestRunStatus.RUNNING },
      {
        status: BacktestRunStatus.COMPLETED,
        targetIssues: uniqueIssues(issues),
        signalCount,
        matchedSecurityCount: matchedCodes.size,
        totalReturn: summary.totalReturn,
        annualizedReturn: summary.annualizedReturn,
        maxDrawdown: summary.maxDrawdown,
        sharpeRatio,
        calmarRatio: summary.calmarRatio,
        winRate: summary.winRate,
        profitLossRatio: summary.profitLossRatio,
        tradeCount: summary.tradeCount,
        maxUnderwaterDuration,
        navSeries: navPoints,
        prewarmStatus,
        prewarmMinActual,
        prewarmMinExpected,
        completedAt: new Date(),
        errorMessage: null,
      },
    );
    if (completed.affected !== 1) {
      throw new BacktestRunFailure('BACKTEST_DATABASE_ERROR');
    }
  }

  private buildAlphaSignalEntity(
    run: BacktestRun,
    sig: DecisionFlowCapturedSignal,
    securityId: number,
    channel: SignalChannelRef,
    ruleSnapshot: Readonly<Record<string, unknown>>,
  ): BacktestSignalResult {
    const payload = mapKernelSignalToPersistencePayload(
      {
        definitionId: run.strategyDefinitionId,
        versionId: run.strategyVersionId,
        signalKind: sig.signalKind,
        channel,
        triggerPeriod: sig.triggerPeriod,
        intent: sig.intent,
        ...(sig.originPluginId ? { originPluginId: sig.originPluginId } : {}),
        signalTime: sig.signalTime,
        triggerPrice: sig.triggerPrice,
        pivotTime: sig.pivotTime,
        pivotPrice: sig.pivotPrice,
        signalType: sig.signalType,
        badgeText: sig.badgeText,
        displayTag: sig.displayTag,
        styleMeta: sig.styleMeta,
        decisionTrace: sig.decisionTrace,
        contextSnapshot: sig.contextSnapshot,
        ruleSnapshot,
      },
      {
        securityId,
        securityCode: sig.securityCode,
        source: String(run.source),
        period: run.period,
        ruleSnapshot,
      },
    );
    return this.resultRepository.create({
      backtestRunId: run.id,
      securityId: payload.securityId,
      strategyDefinitionId: payload.definitionId,
      strategyVersionId: payload.versionId,
      securityCode: payload.securityCode ?? sig.securityCode,
      period: payload.period as Period,
      source: payload.source as DataSource,
      signalTime: payload.signalTime,
      pivotTime: payload.pivotTime,
      signalType: payload.signalType,
      signalKind: payload.signalKind as StrategySignalKind,
      signalSource: StrategySignalSource.BACKTEST,
      decisionTrace: payload.decisionTrace,
      contextSnapshot: payload.contextSnapshot,
      ruleSnapshot: payload.ruleSnapshot,
    });
  }

  private buildVirtualExitSignalEntity(
    run: BacktestRun,
    exitEv: PortfolioExitSignalEvent,
    securityId: number,
    channel: SignalChannelRef,
    ruleSnapshot: Readonly<Record<string, unknown>>,
  ): BacktestSignalResult {
    const payload = mapKernelSignalToPersistencePayload(
      {
        definitionId: run.strategyDefinitionId,
        versionId: run.strategyVersionId,
        signalKind: 'exit',
        channel,
        triggerPeriod: run.period,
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
        ruleSnapshot,
      },
      {
        securityId,
        securityCode: exitEv.securityCode,
        source: String(run.source),
        period: run.period,
        ruleSnapshot,
      },
    );
    return this.resultRepository.create({
      backtestRunId: run.id,
      securityId: payload.securityId,
      strategyDefinitionId: payload.definitionId,
      strategyVersionId: payload.versionId,
      securityCode: payload.securityCode ?? exitEv.securityCode,
      period: payload.period as Period,
      source: payload.source as DataSource,
      signalTime: payload.signalTime,
      pivotTime: payload.pivotTime,
      signalType: payload.signalType,
      signalKind: payload.signalKind as StrategySignalKind,
      signalSource: StrategySignalSource.BACKTEST,
      decisionTrace: payload.decisionTrace,
      contextSnapshot: payload.contextSnapshot,
      ruleSnapshot: payload.ruleSnapshot,
    });
  }

  private async attachExternalSecurityIds(
    compiled: CompiledStoredDefinition,
    knownByCode: ReadonlyMap<string, Security>,
  ): Promise<CompiledStoredDefinition> {
    if (compiled.externalContextRequirements.length === 0) {
      return compiled;
    }
    const missingCodes = [
      ...new Set(
        compiled.externalContextRequirements
          .filter((req) => req.securityId === undefined)
          .map((req) => normalizeCode(req.securityCode))
          .filter((code) => code.length > 0 && !knownByCode.has(code)),
      ),
    ];
    const extraByCode = new Map<string, Security>();
    if (missingCodes.length > 0) {
      const extraRows = await this.securityRepository.find({
        where: { code: In(missingCodes) },
      });
      for (const row of extraRows) {
        extraByCode.set(row.code, row);
      }
    }
    const externalContextRequirements: ExternalContextRequirement[] =
      compiled.externalContextRequirements.map((req) => {
        if (req.securityId !== undefined) return req;
        const normalized = normalizeCode(req.securityCode);
        const found =
          knownByCode.get(normalized) ?? extraByCode.get(normalized);
        return found ? { ...req, securityId: found.id } : req;
      });
    return {
      ...compiled,
      externalContextRequirements,
    };
  }

  private async flushResults(results: BacktestSignalResult[]): Promise<void> {
    if (results.length === 0) return;
    const pending = results.splice(0, results.length);
    const startedAt = Date.now();
    try {
      await this.resultRepository.insert(
        pending.map((result) => ({
          backtestRunId: result.backtestRunId,
          securityId: result.securityId,
          strategyDefinitionId: result.strategyDefinitionId,
          strategyVersionId: result.strategyVersionId,
          securityCode: result.securityCode,
          period: result.period,
          source: result.source,
          signalTime: result.signalTime,
          pivotTime: result.pivotTime,
          signalType: result.signalType,
          signalKind: result.signalKind,
          signalSource: result.signalSource,
          decisionTrace: result.decisionTrace,
          contextSnapshot: result.contextSnapshot,
          ruleSnapshot: result.ruleSnapshot,
        })) as never,
      );
      this.health?.recordResultBatch(pending.length, Date.now() - startedAt);
    } catch (error) {
      this.health?.recordResultBatchFailure(Date.now() - startedAt);
      this.logger.error(
        `backtest persistence_batch_failed runId=${pending[0]?.backtestRunId}`,
      );
      throw error;
    }
  }

  private async flushTrades(trades: BacktestTradeResult[]): Promise<void> {
    if (trades.length === 0) return;
    const pending = trades.splice(0, trades.length);
    try {
      await this.tradeRepository.insert(
        pending.map((t) => ({
          backtestRunId: t.backtestRunId,
          securityId: t.securityId,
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
        })) as never,
      );
    } catch (error) {
      this.logger.error(
        `backtest trades_batch_failed runId=${pending[0]?.backtestRunId}`,
      );
      throw error;
    }
  }

  private async failAndCleanup(
    runId: number,
    failure: BacktestRunFailure,
  ): Promise<void> {
    if (!this.dataSource) return;
    try {
      await this.dataSource.transaction(async (manager) => {
        const update = {
          status: BacktestRunStatus.FAILED,
          completedAt: new Date(),
          errorMessage: failure.code,
          ...(failure.targetIssues
            ? { targetIssues: uniqueIssues(failure.targetIssues) }
            : {}),
        };
        const updated = await manager.update(
          BacktestRun,
          {
            id: runId,
            status: In([BacktestRunStatus.PENDING, BacktestRunStatus.RUNNING]),
          },
          update,
        );
        if (updated.affected !== 1) return;
        await manager.delete(BacktestSignalResult, { backtestRunId: runId });
        await manager.delete(BacktestTradeResult, { backtestRunId: runId });
      });
    } catch (error) {
      this.logger.error(
        `Backtest cleanup failed for ${runId}`,
        errorTrace(error),
      );
    }
  }
}

function normalizeCode(value: string): string {
  return value.trim();
}

function extractMacroRegime(raw: unknown): MacroRegimeSnapshot | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  const regime = record.regime;
  if (
    regime !== MarketRiskRegime.NORMAL &&
    regime !== MarketRiskRegime.ELEVATED_RISK &&
    regime !== MarketRiskRegime.SYSTEMIC_CRUNCH &&
    regime !== MarketRiskRegime.LIQUIDITY_FREEZE
  ) {
    return undefined;
  }
  if (
    typeof record.marketAtrPercentile !== 'number' ||
    !Number.isFinite(record.marketAtrPercentile)
  ) {
    return undefined;
  }
  if (typeof record.isLiquidityFrozen !== 'boolean') {
    return undefined;
  }
  return {
    regime,
    marketAtrPercentile: record.marketAtrPercentile,
    isLiquidityFrozen: record.isLiquidityFrozen,
    ...(typeof record.marketBreadthRatio === 'number' &&
    Number.isFinite(record.marketBreadthRatio)
      ? { marketBreadthRatio: record.marketBreadthRatio }
      : {}),
  };
}

function uniqueIssues(
  issues: readonly BacktestTargetIssue[],
): BacktestTargetIssue[] {
  const seen = new Set<string>();
  return issues.filter((issue) => {
    const key = `${issue.securityCode}\u0000${issue.code}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function classifyFailure(error: unknown): BacktestRunFailure {
  if (error instanceof BacktestRunFailure) return error;
  return new BacktestRunFailure(
    'BACKTEST_DATABASE_ERROR',
    'BACKTEST_DATABASE_ERROR',
    error,
  );
}

function errorTrace(error: unknown): string | undefined {
  return error instanceof Error ? error.stack : undefined;
}

/**
 * 汇总全部标的 NAV 快照出现的交易日（去重升序）。
 */
export function collectSortedDates(
  allNavHistories: readonly (readonly DailyNavSnapshot[])[],
): string[] {
  const dateSet = new Set<string>();
  for (const history of allNavHistories) {
    for (const item of history) {
      dateSet.add(item.date);
    }
  }
  return Array.from(dateSet).sort();
}

/**
 * 将各标的逐日盯市权益按统一日期轴派生环比收益，并丢弃首行（建仓期无收益语义）。
 */
export function alignEquityReturns(
  allNavHistories: readonly (readonly DailyNavSnapshot[])[],
  sortedDates: readonly string[],
): PortfolioSharpeInput[] {
  const aligned: PortfolioSharpeInput[] = [];
  for (const history of allNavHistories) {
    if (history.length === 0) continue;
    const equityByDate = new Map<string, number>();
    for (const item of history) {
      equityByDate.set(item.date, item.totalEquity);
    }
    const returns: number[] = [];
    let prevEquity: number | undefined = undefined;
    for (const date of sortedDates) {
      const equity = equityByDate.get(date);
      if (equity === undefined) {
        returns.push(0);
        continue;
      }
      returns.push(
        prevEquity !== undefined && prevEquity > 0
          ? (equity - prevEquity) / prevEquity
          : 0,
      );
      prevEquity = equity;
    }
    aligned.push({
      securityCode: history[0].securityCode,
      returns: returns.slice(1),
    });
  }
  return aligned;
}

function combineDailyNavHistories(
  allNavHistories: readonly (readonly DailyNavSnapshot[])[],
  initialCashPerSecurity: number,
): { navSeries: number[]; navPoints: BacktestNavPoint[] } {
  if (allNavHistories.length === 0) {
    return { navSeries: [], navPoints: [] };
  }
  if (allNavHistories.length === 1) {
    const points: BacktestNavPoint[] = allNavHistories[0].map((s) => ({
      date: s.date,
      totalEquity: s.totalEquity,
      cash: s.cash,
      marketValue: s.marketValue,
    }));
    return {
      navSeries: allNavHistories[0].map((s) => s.totalEquity),
      navPoints: points,
    };
  }

  const sortedDates = collectSortedDates(allNavHistories);
  const dateMaps = allNavHistories.map((history) => {
    const map = new Map<string, DailyNavSnapshot>();
    for (const item of history) {
      map.set(item.date, item);
    }
    return map;
  });

  const lastKnownEquities = new Array(allNavHistories.length).fill(
    initialCashPerSecurity,
  );
  const lastKnownCash = new Array(allNavHistories.length).fill(
    initialCashPerSecurity,
  );
  const lastKnownMarketValue = new Array(allNavHistories.length).fill(0);

  const navSeries: number[] = [];
  const navPoints: BacktestNavPoint[] = [];
  for (const date of sortedDates) {
    let dayTotalEquity = 0;
    let dayCash = 0;
    let dayMarketValue = 0;
    for (let i = 0; i < allNavHistories.length; i++) {
      const snap = dateMaps[i].get(date);
      if (snap) {
        lastKnownEquities[i] = snap.totalEquity;
        lastKnownCash[i] = snap.cash;
        lastKnownMarketValue[i] = snap.marketValue;
      }
      dayTotalEquity += lastKnownEquities[i];
      dayCash += lastKnownCash[i];
      dayMarketValue += lastKnownMarketValue[i];
    }
    const roundedEquity = Math.round(dayTotalEquity * 100) / 100;
    const roundedCash = Math.round(dayCash * 100) / 100;
    const roundedMarketValue = Math.round(dayMarketValue * 100) / 100;
    navSeries.push(roundedEquity);
    navPoints.push({
      date,
      totalEquity: roundedEquity,
      cash: roundedCash,
      marketValue: roundedMarketValue,
    });
  }

  return { navSeries, navPoints };
}
