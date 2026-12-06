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
  applySlippageLi,
  availabilityKey,
  buildOfflineSignalIdempotencyKey,
  calculateExecutionFeesLi,
  compileStoredDefinitionVersion,
  DEFAULT_BROKER_INITIAL_CASH,
  EXECUTION_RULES,
  ExternalFactorPluginLoader,
  HistoricalBarSource,
  mapKernelSignalToPersistencePayload,
  MarketRiskRegime,
  ORDER_SIDES,
  ORDER_STATUSES,
  ORDER_TYPES,
  recomputeNextBarOpenBuyQuantity,
  SimulatedBroker,
  StrategyEvaluationKernel,
  TRADING_LAYER_DEFAULTS,
  shanghaiMidnight,
  yuanToLi,
  type AccountSnapshot,
  type CompiledStoredDefinition,
  type ExternalContextRequirement,
  type KernelSignal,
  type MacroRegimeSnapshot,
  type SignalGroupInput,
  type TradingPositionState,
} from '@app/strategy';
import {
  CapitalLedger,
  createDefaultRiskRules,
  PositionStateMachine,
  renderTraceChainOf,
  TradingEngine,
  type DailyNavSnapshot,
  type PositionClosedRecord,
} from '@app/strategy/trading-legacy';
import type {
  ReplayDataSelection,
  StrategyBar,
  StrategyHistorySource,
} from '@app/market-data';
import {
  computePerformanceSummary,
  computePortfolioSharpeRatio,
  computeUnderwaterDuration,
  type PortfolioSharpeInput,
} from '@app/indicators';
import { formatShanghaiDateString, isSessionCloseBar } from '@app/timezone';
import { DataSource as TypeOrmDataSource, In, Repository } from 'typeorm';

import {
  BACKTEST_BAR_LIMITS,
  BACKTEST_EXECUTION_MODES,
  type BacktestExecutionMode,
} from '@app/config';
import { BacktestMarketDataAdapter } from './backtest-market-data.adapter';
import { BacktestRunFailure } from './backtest-run-error';
import { HealthStateService } from './health/health-state.service';
import { BacktestSuiteExecutor } from './suite/backtest-suite.executor';

const BACKTEST_CALCULATION_BATCH_SIZE = 100;
const BACKTEST_RESULT_BATCH_SIZE = 100;
const BACKTEST_VIRTUAL_EXIT_MODE = 'next_bar_open';
const ENV_BACKTEST_RUN_TIMEOUT_MS = 'BACKTEST_RUN_TIMEOUT_MS';
const ENV_BACKTEST_MAX_BARS_PER_RUN = 'BACKTEST_MAX_BARS_PER_RUN';
const ENV_BACKTEST_EXECUTION_MODE = 'BACKTEST_EXECUTION_MODE';
const DEFAULT_BACKTEST_RUN_TIMEOUT_MS = 1_800_000;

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
    private readonly marketData: BacktestMarketDataAdapter,
    private readonly dataSource: TypeOrmDataSource,
    private readonly config: ConfigService,
    private readonly health: HealthStateService,
    @Optional()
    @Inject(forwardRef(() => BacktestSuiteExecutor))
    private readonly suiteExecutor?: BacktestSuiteExecutor,
  ) {}

  async execute(runId: number): Promise<void> {
    let claimed: BacktestRun | null;
    try {
      claimed = await this.claim(runId);
    } catch (error) {
      this.health.recordRunFailed('BACKTEST_DATABASE_ERROR', 0);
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
      this.health.recordRunCompleted(durationMs);
      this.logger.log(
        `backtest run completed runId=${runId} durationMs=${durationMs}`,
      );
    } catch (error) {
      const failure = classifyFailure(error);
      this.health.recordRunFailed(failure.code, Date.now() - startedAt);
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

    // 编译边界统一收口：run.kind 仅作 DB 快照语义，回放一律透明编译为
    // decision_flow 统一计划（kernel 相位由 publicFrom 时间轴判定）。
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
      this.config.get<number>(ENV_BACKTEST_RUN_TIMEOUT_MS) ??
      DEFAULT_BACKTEST_RUN_TIMEOUT_MS;
    const executionMode = this.config.get<BacktestExecutionMode>(
      ENV_BACKTEST_EXECUTION_MODE,
    );
    const configuredMaxBars = this.config.get<number>(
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
        this.health.recordTargetIssue('SECURITY_NOT_FOUND');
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

    const results: BacktestSignalResult[] = [];
    const trades: BacktestTradeResult[] = [];
    const allNavHistories: (readonly DailyNavSnapshot[])[] = [];
    let signalCount = 0;
    const matchedCodes = new Set<string>();
    const prewarmActuals: number[] = [];
    for (const { code, security } of executable) {
      const outcome = await this.replaySecurity(
        run,
        compiled,
        compiled.ruleSnapshot,
        code,
        security.id,
        results,
        matchedCodes,
        budget,
        () => {
          signalCount += 1;
        },
        security.name,
      );
      if (outcome.hasBars) {
        prewarmActuals.push(outcome.prewarmActual);
      }
      if (!outcome.hasBars) {
        issues.push({ securityCode: code, code: 'NO_HISTORICAL_BARS' });
        this.health.recordTargetIssue('NO_HISTORICAL_BARS');
        this.logger.warn(
          `backtest target_issue code=NO_HISTORICAL_BARS securityCode=${code}`,
        );
      }
      for (const t of outcome.trades) {
        trades.push(
          this.tradeRepository.create({
            backtestRunId: run.id,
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
          }),
        );
      }
      if (outcome.navHistory.length > 0) {
        allNavHistories.push(outcome.navHistory);
      }
    }
    const sortedDates = collectSortedDates(allNavHistories);
    const { navSeries: combinedNavSeries, navPoints } =
      combineDailyNavHistories(allNavHistories, DEFAULT_BROKER_INITIAL_CASH);
    // 必须在 flushTrades 通过 splice 清空 trades 数组前计算绩效汇总，传入只读快照
    const closedTradesSnapshot: readonly BacktestTradeResult[] = [...trades];
    const summary = computePerformanceSummary(
      combinedNavSeries,
      closedTradesSnapshot,
    );
    // sharpe_ratio 统一等权组合（协方差口径）估计量：单标的 N=1 与原单序列
    // 夏普逐位一致（equity 环比 + 丢首行同构构造），多标的按日期轴对齐等权
    // 平均（缺失日 0 = 持现金）。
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

  private async replaySecurity(
    run: BacktestRun,
    compiled: CompiledStoredDefinition,
    ruleSnapshot: Readonly<Record<string, unknown>>,
    securityCode: string,
    securityId: number,
    results: BacktestSignalResult[],
    matchedCodes: Set<string>,
    budget: ReplayBudget,
    onSignal: () => void,
    securityName?: string,
  ): Promise<{
    hasBars: boolean;
    prewarmStatus: 'full' | 'partial' | 'empty';
    prewarmActual: number;
    trades: readonly PositionClosedRecord[];
    navHistory: readonly DailyNavSnapshot[];
  }> {
    const preWarmEndAt = replayStartFor(run);
    const surveillancePeriods = compiled.surveillancePeriods.filter(
      (period) => period < run.period,
    );
    const kernel = new StrategyEvaluationKernel({
      securityCode,
      publicFrom: run.startDate,
      virtualExitPolicy:
        ExternalFactorPluginLoader.createVirtualExitPolicy({
          executionMode: BACKTEST_VIRTUAL_EXIT_MODE,
          enforceT1: true,
          ...(surveillancePeriods.length > 0 ? { surveillancePeriods } : {}),
        }) ?? undefined,
      plans: [
        {
          definitionId: run.strategyDefinitionId,
          versionId: run.strategyVersionId,
          flow: compiled.flow,
          ruleSnapshot,
          period: run.period,
          requiredBarCount: compiled.requiredBarCount,
          contextRequirements: compiled.contextRequirements,
          externalContextRequirements: compiled.externalContextRequirements,
          surveillancePeriods,
        },
      ],
    });
    const selection: ReplayDataSelection =
      run.source === DataSource.CANONICAL
        ? { kind: 'canonical' }
        : {
            kind: 'provider',
            source: run.source as StrategyHistorySource,
          };
    const identityMap = (
      this.marketData as {
        getIdentityMap?: () => { register(id: number, code: string): void };
      }
    ).getIdentityMap?.();
    identityMap?.register(securityId, securityCode);
    const replayTarget =
      selection.kind === 'canonical' ? { securityCode } : { securityId };
    const source = new HistoricalBarSource(this.marketData, {
      ...replayTarget,
      selection,
      evaluationPeriod: run.period,
      contextPeriods: compiled.contextRequirements,
      surveillancePeriods,
      externalContextRequirements: compiled.externalContextRequirements,
      preWarmEndAt,
      publicFrom: run.startDate,
      endAt: new Date(run.endDate.getTime()),
      requiredBars: compiled.requiredBarCount,
    });

    // 首日涨跌停基准：回放起点前一交易日收盘（日线标签边界截断，与预热同构）。
    // 无前置 bar 时保持 broker 的 bar.open 回退，不造数。
    const preCloseWindow = await this.marketData.loadReplayWindow({
      ...replayTarget,
      selection,
      period: 1440,
      endAt: shanghaiMidnight(preWarmEndAt),
      requiredBars: 1,
    });
    const preCloseBar = preCloseWindow.bars.at(-1);

    const broker = new SimulatedBroker(DEFAULT_BROKER_INITIAL_CASH);
    broker.registerSecurity(securityCode, {
      name: securityName,
      ...(preCloseBar ? { preClose: preCloseBar.close } : {}),
    });
    const positionMachine = new PositionStateMachine(securityId, securityCode);
    const capitalLedger = new CapitalLedger({
      initialCash: DEFAULT_BROKER_INITIAL_CASH,
    });
    // 交易层统一引擎（组4 迁移）：裁决/仓位出自同一管线。2026-11-25 拍板后
    // 引擎风控仅 systemicCrunch 常驻；硬止损由策略定义声明（DSL params →
    // PriceDefenseExitPlugin → 信号层 exit 信号），预算比例统一 0.95。
    const tradingEngine = new TradingEngine({
      riskRules: createDefaultRiskRules(),
    });
    // 信号按 Bar 缓冲成组：drive 序为 push → onBar(T) → onSignal(T)，组内信号在
    // 下一根 Bar 开始时统一 engine.decide（持仓/现金快照 = 前一 Bar 收盘后状态，
    // 指令交 Broker 于本 Bar Next-Bar 撮合——与旧"逐信号即时裁决"时序等价）。
    const pendingSignals: { signal: KernelSignal }[] = [];
    const runMacroRegime = extractMacroRegime(run.contextSnapshot?.macroRegime);

    const buildAccountSnapshot = (): AccountSnapshot => {
      const snap = positionMachine.getSnapshot();
      const positions = new Map<number, TradingPositionState>();
      if (snap.holdingQuantity > 0) {
        positions.set(securityId, {
          securityId,
          securityCode,
          holdingQuantity: snap.holdingQuantity,
          costPriceLi: yuanToLi(snap.costPrice),
          entryTime: snap.entryTime,
          currentPriceLi: yuanToLi(snap.currentPrice),
          realizedPnlLi: yuanToLi(snap.realizedPnl),
        });
      }
      return {
        cashLi: yuanToLi(capitalLedger.getCash()),
        positions,
        tradingDay: formatShanghaiDateString(
          currentExecutionTime ??
            (lastSeenBar as StrategyBar | null)?.timestamp ??
            new Date(0),
        ),
      };
    };

    const submitInstruction = (
      instruction: {
        readonly action: 'BUY' | 'SELL';
        readonly quantity: number;
        readonly reason: string;
        readonly idempotencyKey: string;
      },
      signalTime: Date,
    ): void => {
      broker.submitOrder({
        securityId,
        securityCode,
        side: instruction.action,
        orderType: ORDER_TYPES.MARKET,
        quantity: instruction.quantity,
        signalTime,
        ...(instruction.action === 'BUY'
          ? { entryReason: instruction.reason }
          : { exitReason: instruction.reason }),
        intentId: instruction.idempotencyKey,
      });
    };

    const flushPendingGroup = (nextOpenBar: StrategyBar | null): void => {
      if (pendingSignals.length === 0) return;
      const first = pendingSignals[0]!.signal;
      const effectivePeriod =
        first.triggerPeriod ?? first.channel?.period ?? run.period;
      const effectiveTime = availabilityKey({
        period: effectivePeriod,
        timestamp: first.signalTime,
      });
      const seenKeys = new Map<string, number>();
      const group: SignalGroupInput = {
        securityId,
        securityCode,
        effectiveTime,
        tradingDay: formatShanghaiDateString(effectiveTime),
        signals: pendingSignals.map(({ signal }) => {
          const signalPeriod =
            signal.triggerPeriod ?? signal.channel?.period ?? run.period;
          const baseKey = buildOfflineSignalIdempotencyKey(
            signal,
            signalPeriod,
          );
          const count = (seenKeys.get(baseKey) ?? 0) + 1;
          seenKeys.set(baseKey, count);
          const idempotencyKey = count === 1 ? baseKey : `${baseKey}-${count}`;
          return {
            // 离线合成幂等锚点（与门面离线 scheme 一致，design 3.1）
            idempotencyKey,
            signal,
            attribution: {
              strategyName: `definition-${run.strategyDefinitionId}`,
              periodLabel: `${signalPeriod}m`,
              traceChain: renderTraceChainOf(signal.decisionTrace),
            },
          };
        }),
      };
      const groupMacroRegime =
        resolveMacroRegimeFromSignals(pendingSignals) ?? runMacroRegime;
      pendingSignals.length = 0;

      // 既有在途挂单（如上一周期一字跌停顺延的 BLOCKED 卖单）——不叠加新指令
      if (
        broker
          .getOpenOrders()
          .some(
            (o) =>
              o.securityCode === securityCode &&
              o.status === ORDER_STATUSES.BLOCKED,
          )
      ) {
        return;
      }

      const decision = tradingEngine.decide(
        group,
        buildAccountSnapshot(),
        groupMacroRegime,
      );
      if (!nextOpenBar) {
        return;
      }

      let scheduledSellProceedsLi = 0n;
      const openLi = yuanToLi(nextOpenBar.open);
      for (const instruction of decision.instructions) {
        if (!instruction.signal) continue;
        let submitQty = instruction.quantity;
        if (instruction.action === ORDER_SIDES.SELL) {
          const estSellLi = applySlippageLi(
            openLi,
            ORDER_SIDES.SELL,
            EXECUTION_RULES.DEFAULT_SLIPPAGE_RATIO,
          );
          const sellFees = calculateExecutionFeesLi(
            ORDER_SIDES.SELL,
            estSellLi,
            submitQty,
            securityCode,
          );
          scheduledSellProceedsLi +=
            estSellLi * BigInt(submitQty) - sellFees.totalFeesLi;
        } else {
          const estBuyLi = applySlippageLi(
            openLi,
            ORDER_SIDES.BUY,
            EXECUTION_RULES.DEFAULT_SLIPPAGE_RATIO,
          );
          const availableCashLi =
            yuanToLi(broker.getAccount().availableCash) +
            scheduledSellProceedsLi;
          submitQty = recomputeNextBarOpenBuyQuantity({
            cashLi: availableCashLi,
            fillPriceLi: estBuyLi,
            requestedQuantity: instruction.quantity,
            cashAllocationRatio:
              TRADING_LAYER_DEFAULTS.DEFAULT_CASH_ALLOCATION_RATIO,
            lotSize: TRADING_LAYER_DEFAULTS.DEFAULT_LOT_SIZE,
            securityCode,
            feeEnabled: true,
            macroRegime: groupMacroRegime,
          });
        }
        if (
          submitQty <= 0 ||
          (instruction.action === ORDER_SIDES.BUY &&
            submitQty < TRADING_LAYER_DEFAULTS.DEFAULT_LOT_SIZE)
        ) {
          continue;
        }
        submitInstruction(
          { ...instruction, quantity: submitQty },
          instruction.signal.signalTime,
        );
      }
    };

    let lastSeenBar: StrategyBar | null = null;
    // 独立追踪最新执行 Bar 时间（含 5m 次级别），防止 buildAccountSnapshot().tradingDay 滞留在上一日线而误拒 D+1 09:35 卖单
    let currentExecutionTime: Date | null = null;
    const executionPeriod =
      surveillancePeriods.length > 0
        ? Math.min(...surveillancePeriods)
        : run.period;
    const sawExecutionBarDays = new Set<string>();
    const executeOnBar = (bar: StrategyBar): void => {
      currentExecutionTime = bar.timestamp;
      flushPendingGroup(bar);
      const fills = broker.onBar(bar);
      for (const fill of fills) {
        positionMachine.onOrderFilled(fill);
        capitalLedger.applyFill(fill);
      }
    };

    const outcome = await source.drive(
      kernel,
      async (signal, bar) => {
        budget.consume();
        const payload = mapKernelSignalToPersistencePayload(signal, {
          securityId,
          securityCode,
          source: bar.source as unknown as DataSource,
          period: run.period,
          ruleSnapshot,
        });
        results.push(
          this.resultRepository.create({
            backtestRunId: run.id,
            securityId: payload.securityId,
            strategyDefinitionId: payload.definitionId,
            strategyVersionId: payload.versionId,
            securityCode: payload.securityCode ?? securityCode,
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
          }),
        );
        matchedCodes.add(securityCode);
        onSignal();

        // 信号入组缓冲，下一根执行周期 Bar 开始时统一经交易层引擎裁决（先出后进）
        pendingSignals.push({ signal });
        if (results.length >= BACKTEST_RESULT_BATCH_SIZE)
          await this.flushResults(results);
      },
      async (bar) => {
        budget.consume();
        lastSeenBar = bar;
        const barDay = formatShanghaiDateString(bar.timestamp);

        // 1) 若当日已由细粒度执行周期（如 5m）驱动撮合则不重复执行；否则回退至主周期执行
        if (
          executionPeriod === run.period ||
          !sawExecutionBarDays.has(barDay)
        ) {
          executeOnBar(bar);
        }

        positionMachine.onBar(bar);

        // 3) per-bar 风控巡检（systemicCrunch → hardStop），保护性清仓指令
        const snap = positionMachine.getSnapshot();
        if (snap.holdingQuantity > 0) {
          const riskInstructions = tradingEngine.surveilBar(
            {
              securityId,
              securityCode,
              timestamp: bar.timestamp,
              close: bar.close,
            },
            {
              securityId,
              securityCode,
              holdingQuantity: snap.holdingQuantity,
              costPriceLi: yuanToLi(snap.costPrice),
              entryTime: snap.entryTime,
              currentPriceLi: yuanToLi(snap.currentPrice),
              realizedPnlLi: yuanToLi(snap.realizedPnl),
            },
            runMacroRegime,
          );
          for (const instruction of riskInstructions) {
            if (
              broker
                .getOpenOrders()
                .some((o) => o.securityCode === securityCode)
            ) {
              continue; // 既有挂单在途（如当前 Bar 刚由信号下单或跌停顺延），不叠加风控单
            }
            submitInstruction(instruction, bar.timestamp);
          }
        }

        if (isSessionCloseBar(bar.timestamp, run.period)) {
          capitalLedger.onDayClose(bar, positionMachine.getSnapshot());
          broker.settleDayClose(barDay);
        }

        await budget.checkpoint();
      },
      async (pushedBar) => {
        // 预算计全部推送 bar（含 context / surveillance / 外部与预热段）
        budget.consume();
        if (
          executionPeriod !== run.period &&
          pushedBar.securityId === securityId &&
          pushedBar.period === executionPeriod &&
          pushedBar.timestamp.getTime() >= run.startDate.getTime()
        ) {
          sawExecutionBarDays.add(
            formatShanghaiDateString(pushedBar.timestamp),
          );
          executeOnBar(pushedBar);
        }
      },
    );
    await budget.checkpoint(true);

    // 回放末尾残余信号组补 flush（指令入队后无后续 Bar 撮合——与旧路径一致不成交）
    flushPendingGroup(null);

    const finalBar = lastSeenBar as StrategyBar | null;
    if (finalBar && capitalLedger.getNavHistory().length === 0) {
      const dateStr = formatShanghaiDateString(finalBar.timestamp);
      capitalLedger.onDayClose(finalBar, positionMachine.getSnapshot());
      broker.settleDayClose(dateStr);
    }

    return {
      hasBars: outcome.publicBarCount > 0,
      prewarmStatus: outcome.prewarmStatus,
      prewarmActual: outcome.prewarmActual,
      trades: positionMachine.getClosedTrades(),
      navHistory: capitalLedger.getNavHistory(),
    };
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
    // TypeORM's JSON DeepPartial type rejects Record<string, unknown> even
    // though it is the entity's declared JSON boundary; keep this cast local
    // to the batch writer rather than weakening the entity contract.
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
      this.health.recordResultBatch(pending.length, Date.now() - startedAt);
    } catch (error) {
      this.health.recordResultBatchFailure(Date.now() - startedAt);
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

function resolveMacroRegimeFromSignals(
  items: readonly { readonly signal: KernelSignal }[],
): MacroRegimeSnapshot | undefined {
  for (const { signal } of items) {
    const fromContext = extractMacroRegime(signal.contextSnapshot?.macroRegime);
    if (fromContext) return fromContext;
    const fromTrace = extractMacroRegime(signal.decisionTrace?.macroRegime);
    if (fromTrace) return fromTrace;
  }
  return undefined;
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

function replayStartFor(run: BacktestRun): Date {
  return new Date(run.startDate.getTime());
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
 * combineDailyNavHistories 与 alignDailyReturns 共用同一日期轴。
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
 * 将各标的逐日盯市权益按统一日期轴派生环比收益，并丢弃首行（建仓期无收益
 * 语义）。估计量与单标的 computeDailyReturns(navSeries) 同构：N=1 且无缺失
 * 日时与现有单序列夏普逐位一致。
 *
 * 语义：快照间缺失日权益 fill-forward 不变 → 环比 0（子账户持现金）；
 * 首个快照前视为未开始 → 环比 0；首行丢弃与单标的 NAV 环比（begIndex=1）
 * 对齐。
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
        // 缺失日：权益 fill-forward 不变（持现金），环比 0
        returns.push(0);
        continue;
      }
      returns.push(
        prevEquity !== undefined && prevEquity > 0
          ? (equity - prevEquity) / prevEquity
          : 0, // 首个快照无前值（建仓期），与状态机首日 dailyReturn=0 一致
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
