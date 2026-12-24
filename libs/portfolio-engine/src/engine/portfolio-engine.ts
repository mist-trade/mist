import { yuanToLi, type Li } from '@app/strategy';
import { validateCrossSectionalIntents } from '../adapter/cross-sectional-plugin';
import { DefaultTimeSeriesPluginAdapter } from '../adapter/time-series-plugin.adapter';
import {
  PriorityStrategyBudgetArbiter,
  computeStrategyLockedMinWeights,
  type StrategyArbiterRule,
} from '../arbiter/strategy-budget-arbiter';
import {
  TickBlackboard,
  createContextKey,
  type ReadonlyTickBlackboard,
} from '../blackboard/tick-blackboard';
import type {
  BrokerExecutionMode,
  BrokerFillRecord,
  BrokerRejectionRecord,
  DeferredSellOrder,
} from '../broker/broker.types';
import { MultiAssetBroker } from '../broker/multi-asset-broker';
import {
  assertValidEngineStateCheckpointStructure,
  computeEngineManifestHash,
  ENGINE_STATE_CHECKPOINT_SCHEMA_VERSION,
  type EngineStateCheckpointV1,
  type ExportEngineStateCheckpointOptions,
  type PendingNextBarBatchCheckpoint,
  type RestoreEngineStateCheckpointOptions,
} from '../checkpoint/engine-state-checkpoint';
import {
  assertValidSecurityCode,
  assertValidStrategyId,
  decodeStrategySecurityKey,
  encodeStrategySecurityKey,
  type EngineTickKind,
  type EntryAnchorEnvelope,
  type LogicalPositionState,
  type OrderRequest,
  type PanelSlice,
  type PhysicalPositionState,
  type PortfolioLedgerSnapshot,
  type PortfolioRebalancer,
  type SecurityCode,
  type SecurityLotSizeMap,
  type StrategyBudgetArbiter,
  type StrategyBudgetDirective,
  type StrategyId,
  type TargetAllocation,
  type TargetIntent,
  type TimeSeriesPluginAdapter,
} from '../contracts/types';
import { createEntryAnchorEnvelope } from '../envelope/entry-anchor-envelope';
import { applyPositionExits } from '../exit/exit-orchestrator';
import { InMemoryExitStateStore } from '../exit/exit-state-store';
import type { InternalNettingReceipt } from '../ledger/ledger.types';
import { PortfolioLedger } from '../ledger/portfolio-ledger';
import {
  InMemoryRiskLockoutRegistry,
  mergeLockoutIntoBuyableMask,
} from '../lockout/risk-lockout-registry';
import {
  InvalidEngineCheckpointError,
  InvalidPortfolioEngineConfigError,
} from '../portfolio-engine.errors';
import { AllInSingleAssetSizer } from '../rebalancer/all-in-single-asset.sizer';
import {
  compareOrderRequestsDeterministic,
  computeTotalPortfolioEquityLi,
  formatShanghaiTradingDay,
  isAtOrAfterShanghai1500,
  normalizeLotSizeBySecurity,
} from '../rebalancer/rebalancer-shared';
import { TargetWeightDiffRebalancer } from '../rebalancer/target-weight-diff.rebalancer';
import type {
  ContextBlackboardEvaluator,
  DailyNavPointLi,
  PendingNextBarBatchSnapshot,
  PortfolioEngineOptions,
  PortfolioRunResult,
  PortfolioStepResult,
  RegisteredStrategyConfig,
} from './engine.types';
import {
  EXECUTION_MODE,
  INTENT_MODE,
  INTENT_SOURCE,
  LOCKOUT_RULE_KIND,
  NETTING_MODE,
  OPINION_ACTION,
  POSITION_LIFECYCLE,
  SIGNAL_INTENT,
  TICK_KIND,
} from '../contracts/domain.constants';

interface PendingNextBarBatch {
  readonly signalTime: Date;
  readonly finalIntents: readonly TargetIntent[];
  readonly sellOrders: readonly OrderRequest[];
  readonly presizedCashBufferBuys: readonly OrderRequest[];
  readonly presizedBuyKeys: ReadonlySet<string>;
  readonly signalTimeByKey: ReadonlyMap<string, Date>;
}

interface ExecutionRoundOutput {
  readonly sellOrders: readonly OrderRequest[];
  readonly buyOrders: readonly OrderRequest[];
  readonly nettingFills: readonly InternalNettingReceipt[];
  readonly sellFills: readonly BrokerFillRecord[];
  readonly buyFills: readonly BrokerFillRecord[];
  readonly overnightSettlementOrderIds: ReadonlySet<string>;
  readonly rejections: readonly BrokerRejectionRecord[];
  readonly deferredSells: readonly DeferredSellOrder[];
}

const EMPTY_STRATEGY_IDS: readonly StrategyId[] = Object.freeze([]);
const EMPTY_INTENTS: readonly TargetIntent[] = Object.freeze([]);
const EMPTY_ORDERS: readonly OrderRequest[] = Object.freeze([]);
const EMPTY_NETTING_FILLS: readonly InternalNettingReceipt[] = Object.freeze(
  [],
);
const EMPTY_FILLS: readonly BrokerFillRecord[] = Object.freeze([]);
const EMPTY_REJECTIONS: readonly BrokerRejectionRecord[] = Object.freeze([]);
const EMPTY_DIRECTIVES: ReadonlyMap<StrategyId, StrategyBudgetDirective> =
  new Map<StrategyId, StrategyBudgetDirective>();
const EMPTY_SECURITY_SET: ReadonlySet<SecurityCode> = new Set<SecurityCode>();
const EMPTY_ORDER_ID_SET: ReadonlySet<string> = new Set<string>();
const EMPTY_LOCKED_MIN_WEIGHTS: ReadonlyMap<SecurityCode, number> = new Map<
  SecurityCode,
  number
>();

function isPositiveAlphaIntent(intent: TargetIntent): boolean {
  if (intent.source !== INTENT_SOURCE.ALPHA || intent.urgentRiskCut === true) {
    return false;
  }
  if (intent.targetWeight !== undefined) {
    return intent.targetWeight > 0;
  }
  return intent.priorityScore !== undefined;
}

function isExplicitAlphaExitIntent(intent: TargetIntent): boolean {
  return (
    intent.urgentRiskCut === true ||
    intent.targetWeight === 0 ||
    intent.scaleCurrentPosition !== undefined
  );
}

/**
 * 统一组合引擎主循环（`PortfolioEngine`）：
 *
 * 严格串联单时点 `[0] → [7]` 9 步冻结流水线与交易日切换/日终结算：
 * 1. `[0]` 预求值 context 插件写入 `TickBlackboard` 并强制 `freeze()`；
 * 2. `[1]` 仅按各策略 `decisionTicks` 唤醒 Alpha 插件（`DefaultTimeSeriesPluginAdapter` / `CrossSectionalPlugin`）；
 * 3. `[2]` 推进 `InMemoryRiskLockoutRegistry` 并叠加至 `buyableMask`；
 * 4. `[3A]` 调用 `StrategyBudgetArbiter` 下发 `maxBudgetRatio` / `allowNewEntries` / `forceLiquidateNonLocked`；
 * 5. `[3B]` 注入 `computeStrategyLockedMinWeights` 调用各策略 `PortfolioOptimizer` 产出 `TargetAllocation[]`；
 * 6. `[4]` 仅按各策略 `exitTicks` 唤醒 `PositionExitPlugin`（只读注入 `StrategyPositionView`），行使一票否决权并更新 `ExitStateStore` 与 `[2]` 冷却锁；
 * 7. `[5]` 调用 `PortfolioRebalancer.planSellOrders()` 汇总全市场卖单（不提前按预计回款算买单）；
 * 8. `[6]` 调用 `MultiAssetBroker.executeSells()` 真实结算卖单释放现金，同步清理已清仓或 `scaleLotsProRata()` 缩减 `ExitStateStore`；
 * 9. `[7]` 基于 `[6]` 结算后的 `ledgerAfterSells` 调用 `PortfolioRebalancer.planBuyOrders()` → `MultiAssetBroker.executeBuys()`；
 * 10. 交易日切换与 `MARKET_CLOSE_1500` 触发 `ledger.settleDayClose()`、`broker.settleDayClose()` 与 `lockoutRegistry.onTick(..., isNewTradingDay)`，
 *     持续产出逐笔成交明细与逐日整数厘净值序列。
 */
export class PortfolioEngine {
  readonly ledger: PortfolioLedger;
  readonly lockoutRegistry: InMemoryRiskLockoutRegistry;
  readonly arbiter: StrategyBudgetArbiter;
  readonly exitStateStore: InMemoryExitStateStore;
  readonly broker: MultiAssetBroker;
  readonly executionMode: BrokerExecutionMode;
  readonly enableSkipTickFastPath: boolean;
  readonly batchFastMode: boolean;

  private readonly strategies: readonly RegisteredStrategyConfig[];
  private readonly strategyById = new Map<
    StrategyId,
    RegisteredStrategyConfig
  >();
  private readonly adapterByStrategy = new Map<
    StrategyId,
    TimeSeriesPluginAdapter
  >();
  private readonly rebalancerByStrategy = new Map<
    StrategyId,
    PortfolioRebalancer
  >();
  private readonly defaultRebalancer: PortfolioRebalancer;
  private readonly contextEvaluators: readonly ContextBlackboardEvaluator[];
  private readonly decisionTickSet: ReadonlySet<EngineTickKind>;
  private readonly exitStrategiesByTick = new Map<
    EngineTickKind,
    readonly StrategyId[]
  >();

  private currentTradingDay: string | null = null;
  private lastSettledTradingDay: string | null = null;
  private readonly intradayTickCodesOnCurrentDay = new Set<SecurityCode>();
  private readonly t0SecurityCodes: ReadonlySet<SecurityCode>;
  private readonly lotSizeBySecurity: SecurityLotSizeMap;
  private pendingNextBarBatch: PendingNextBarBatch | null = null;
  private skippedTickCount = 0;

  private readonly allFills: BrokerFillRecord[] = [];
  private readonly allNettingFills: InternalNettingReceipt[] = [];
  private readonly allRejections: BrokerRejectionRecord[] = [];
  private readonly dailyNavByDay = new Map<string, DailyNavPointLi>();

  constructor(options: PortfolioEngineOptions) {
    if (!options || typeof options !== 'object') {
      throw new InvalidPortfolioEngineConfigError(
        'PortfolioEngine options must be a non-null object',
      );
    }
    if (!Array.isArray(options.strategies) || options.strategies.length === 0) {
      throw new InvalidPortfolioEngineConfigError(
        'PortfolioEngine requires at least one registered strategy',
      );
    }

    const validatedStrategies: RegisteredStrategyConfig[] = [];
    for (let i = 0; i < options.strategies.length; i += 1) {
      const cfg = options.strategies[i];
      if (!cfg || typeof cfg !== 'object') {
        throw new InvalidPortfolioEngineConfigError(
          `strategies[${i}] must be a non-null object`,
        );
      }
      assertValidStrategyId(cfg.strategyId);
      if (this.strategyById.has(cfg.strategyId)) {
        throw new InvalidPortfolioEngineConfigError(
          `Duplicate strategyId registered: ${cfg.strategyId}`,
        );
      }
      if (!cfg.schedule || cfg.schedule.strategyId !== cfg.strategyId) {
        throw new InvalidPortfolioEngineConfigError(
          `Strategy ${cfg.strategyId} schedule.strategyId must match strategyId`,
        );
      }
      if (!cfg.optimizer || typeof cfg.optimizer.optimize !== 'function') {
        throw new InvalidPortfolioEngineConfigError(
          `Strategy ${cfg.strategyId} requires a valid PortfolioOptimizer`,
        );
      }
      validatedStrategies.push(cfg);
      this.strategyById.set(cfg.strategyId, cfg);
    }
    this.strategies = Object.freeze(validatedStrategies);

    if (options.ledger) {
      this.ledger = options.ledger;
    } else if (options.ledgerOptions) {
      this.ledger = new PortfolioLedger({
        ...options.ledgerOptions,
        ...(options.t0SecurityCodes !== undefined
          ? { t0SecurityCodes: options.t0SecurityCodes }
          : {}),
      });
    } else {
      throw new InvalidPortfolioEngineConfigError(
        'PortfolioEngine requires either ledger or ledgerOptions',
      );
    }

    const t0Codes = new Set<SecurityCode>();
    if (options.t0SecurityCodes !== undefined) {
      if (
        !Array.isArray(options.t0SecurityCodes) &&
        !(options.t0SecurityCodes instanceof Set)
      ) {
        throw new InvalidPortfolioEngineConfigError(
          't0SecurityCodes must be an array or Set of securityCode strings',
        );
      }
      for (const code of options.t0SecurityCodes) {
        assertValidSecurityCode(code);
        t0Codes.add(code);
      }
    }
    this.t0SecurityCodes = t0Codes;

    this.lockoutRegistry =
      options.lockoutRegistry ?? new InMemoryRiskLockoutRegistry();
    this.exitStateStore =
      options.exitStateStore ?? new InMemoryExitStateStore();
    this.defaultRebalancer =
      options.rebalancer ?? new TargetWeightDiffRebalancer();
    this.contextEvaluators = Object.freeze([
      ...(options.contextEvaluators ?? []),
    ]);

    if (options.arbiter) {
      this.arbiter = options.arbiter;
    } else {
      const rules: StrategyArbiterRule[] = this.strategies.map((cfg) => ({
        strategyId: cfg.strategyId,
        ...cfg.arbiterRule,
      }));
      this.arbiter = new PriorityStrategyBudgetArbiter({
        rules,
        ...options.arbiterOptions,
      });
    }

    if (options.broker) {
      this.broker = options.broker;
      if (
        options.lotSizeBySecurity !== undefined &&
        typeof this.broker.setLotSizeBySecurity === 'function'
      ) {
        this.broker.setLotSizeBySecurity(options.lotSizeBySecurity);
      }
      const mergedLots = new Map<SecurityCode, number>(
        typeof this.broker.getLotSizeBySecurity === 'function'
          ? this.broker.getLotSizeBySecurity()
          : [],
      );
      if (options.lotSizeBySecurity !== undefined) {
        for (const [code, lot] of normalizeLotSizeBySecurity(
          options.lotSizeBySecurity,
        )) {
          mergedLots.set(code, lot);
        }
      }
      this.lotSizeBySecurity = mergedLots;
    } else {
      const mergedLots = new Map<SecurityCode, number>(
        normalizeLotSizeBySecurity(options.brokerOptions?.lotSizeBySecurity),
      );
      if (options.lotSizeBySecurity !== undefined) {
        for (const [code, lot] of normalizeLotSizeBySecurity(
          options.lotSizeBySecurity,
        )) {
          mergedLots.set(code, lot);
        }
      }
      this.lotSizeBySecurity = mergedLots;
      this.broker = new MultiAssetBroker({
        nettingMode: this.ledger.nettingMode,
        ...(options.executionMode !== undefined
          ? { executionMode: options.executionMode }
          : {}),
        ...(options.deferT1LockedSells !== undefined
          ? { deferT1LockedSells: options.deferT1LockedSells }
          : {}),
        ...options.brokerOptions,
        ...(mergedLots.size > 0 ? { lotSizeBySecurity: mergedLots } : {}),
      });
    }

    this.executionMode = options.executionMode ?? this.broker.executionMode;
    this.enableSkipTickFastPath = options.enableSkipTickFastPath !== false;
    this.batchFastMode = options.batchFastMode === true;

    const decisionTickSet = new Set<EngineTickKind>();
    const exitMap = new Map<EngineTickKind, StrategyId[]>();
    for (const cfg of this.strategies) {
      this.adapterByStrategy.set(
        cfg.strategyId,
        cfg.timeSeriesAdapter ?? new DefaultTimeSeriesPluginAdapter(),
      );
      this.rebalancerByStrategy.set(
        cfg.strategyId,
        cfg.rebalancer ?? this.defaultRebalancer,
      );
      for (const tick of cfg.schedule.decisionTicks) {
        decisionTickSet.add(tick);
      }
      if (cfg.exitPlugins && cfg.exitPlugins.length > 0) {
        for (const tick of cfg.schedule.exitTicks) {
          let list = exitMap.get(tick);
          if (!list) {
            list = [];
            exitMap.set(tick, list);
          }
          list.push(cfg.strategyId);
        }
      }
    }
    this.decisionTickSet = decisionTickSet;
    for (const [tick, ids] of exitMap) {
      this.exitStrategiesByTick.set(tick, Object.freeze(ids));
    }
  }

  getSkippedTickCount(): number {
    return this.skippedTickCount;
  }

  hasPendingNextBarBatch(): boolean {
    return this.pendingNextBarBatch !== null;
  }

  getLotSizeBySecurity(): SecurityLotSizeMap {
    return new Map(this.lotSizeBySecurity);
  }

  getRebalancerForStrategy(strategyId: StrategyId): PortfolioRebalancer {
    return this.rebalancerByStrategy.get(strategyId) ?? this.defaultRebalancer;
  }

  getPendingNextBarBatchSnapshot(): PendingNextBarBatchSnapshot | null {
    if (this.pendingNextBarBatch === null) {
      return null;
    }
    return Object.freeze({
      signalTime: new Date(this.pendingNextBarBatch.signalTime.getTime()),
      finalIntents: this.pendingNextBarBatch.finalIntents,
      sellOrders: this.pendingNextBarBatch.sellOrders,
      presizedCashBufferBuys: this.pendingNextBarBatch.presizedCashBufferBuys,
    });
  }

  getFills(): readonly BrokerFillRecord[] {
    return Object.freeze([...this.allFills]);
  }

  getNettingFills(): readonly InternalNettingReceipt[] {
    return Object.freeze([...this.allNettingFills]);
  }

  getRejections(): readonly BrokerRejectionRecord[] {
    return Object.freeze([...this.allRejections]);
  }

  getDailyNavSeries(): readonly DailyNavPointLi[] {
    return Object.freeze([...this.dailyNavByDay.values()]);
  }

  computeManifestHash(): string {
    const mergedT0 = new Set<SecurityCode>([
      ...this.t0SecurityCodes,
      ...this.ledger.getT0SecurityCodes(),
    ]);
    return computeEngineManifestHash({
      strategyIds: this.strategies.map((cfg) => cfg.strategyId),
      t0SecurityCodes: mergedT0,
      cashPoolMode: this.ledger.cashPoolMode,
      nettingMode: this.ledger.nettingMode,
      lotSizeBySecurity: this.lotSizeBySecurity,
      executionMode: this.executionMode,
      feeConfig: this.broker.getFeeConfig(),
    });
  }

  /**
   * 导出引擎级原子状态检查点（含 ledger / broker / exitStateStore / lockoutRegistry 及引擎自身循环态）。
   */
  exportStateCheckpoint(
    options: ExportEngineStateCheckpointOptions = {},
  ): EngineStateCheckpointV1 {
    const manifestHash = options.manifestHash ?? this.computeManifestHash();
    const createdAtIso = options.createdAtIso ?? new Date().toISOString();

    const pendingCheckpoint: PendingNextBarBatchCheckpoint | null =
      this.pendingNextBarBatch === null
        ? null
        : Object.freeze({
            signalTime: new Date(this.pendingNextBarBatch.signalTime.getTime()),
            finalIntents: Object.freeze(
              this.pendingNextBarBatch.finalIntents.map((intent) =>
                Object.freeze({
                  ...intent,
                  effectiveTime: new Date(intent.effectiveTime.getTime()),
                }),
              ),
            ),
            sellOrders: Object.freeze(
              this.pendingNextBarBatch.sellOrders.map((order) =>
                Object.freeze({
                  ...order,
                  sizing: Object.freeze({ ...order.sizing }),
                }),
              ),
            ),
            presizedCashBufferBuys: Object.freeze(
              this.pendingNextBarBatch.presizedCashBufferBuys.map((order) =>
                Object.freeze({
                  ...order,
                  sizing: Object.freeze({ ...order.sizing }),
                }),
              ),
            ),
            presizedBuyKeys: new Set(this.pendingNextBarBatch.presizedBuyKeys),
            signalTimeByKey: new Map(
              [...this.pendingNextBarBatch.signalTimeByKey.entries()].map(
                ([k, v]) => [k, new Date(v.getTime())],
              ),
            ),
          });

    const ledgerCheckpoint = this.ledger.createCheckpoint();
    const checkpoint: EngineStateCheckpointV1 = {
      schemaVersion: ENGINE_STATE_CHECKPOINT_SCHEMA_VERSION,
      manifestHash,
      createdAtIso,
      ...(options.runtime !== undefined
        ? {
            runtime: Object.freeze({
              lastCommittedEffectiveMs:
                options.runtime.lastCommittedEffectiveMs,
              lastCommittedTickPriority:
                options.runtime.lastCommittedTickPriority,
              lastMinuteBarTimestampMsBySecurity: new Map(
                options.runtime.lastMinuteBarTimestampMsBySecurity,
              ),
            }),
          }
        : {}),
      engine: Object.freeze({
        currentTradingDay: this.currentTradingDay,
        lastSettledTradingDay: this.lastSettledTradingDay,
        intradayTickCodesOnCurrentDay: new Set(
          this.intradayTickCodesOnCurrentDay,
        ),
        pendingNextBarBatch: pendingCheckpoint,
      }),
      broker: this.broker.createCheckpoint(),
      ledger: Object.freeze({
        ...ledgerCheckpoint,
        t0SecurityCodes: this.ledger.getT0SecurityCodes(),
      }),
      exitStateStore: this.exitStateStore.createCheckpoint(),
      lockoutRegistry: this.lockoutRegistry.snapshot(),
      ...(options.pluginStates !== undefined
        ? { pluginStates: options.pluginStates }
        : {}),
    };

    assertValidEngineStateCheckpointStructure(checkpoint);
    return Object.freeze(checkpoint);
  }

  /**
   * 原子恢复引擎级状态检查点：
   * 全部校验通过后再原子替换内存态；任意子组件失败均自动回滚，绝不污染当前态。
   * 注意：外部元数据注册（如 `broker.registerSecurity`）必须在调用本方法**之前**完成，
   * 否则静态 `preClose` 会覆盖快照中的动态 `dailyPreCloseMap`。
   */
  restoreStateCheckpoint(
    checkpoint: EngineStateCheckpointV1,
    options: RestoreEngineStateCheckpointOptions = {},
  ): void {
    assertValidEngineStateCheckpointStructure(checkpoint);

    const verifyManifest = options.verifyManifestHash !== false;
    if (verifyManifest) {
      const expectedHash =
        options.expectedManifestHash ?? this.computeManifestHash();
      if (checkpoint.manifestHash !== expectedHash) {
        throw new InvalidEngineCheckpointError(
          `Checkpoint manifestHash mismatch: expected ${expectedHash}, got ${checkpoint.manifestHash}`,
        );
      }
    }

    const nextIntradayCodes = new Set<SecurityCode>();
    for (const code of checkpoint.engine.intradayTickCodesOnCurrentDay) {
      assertValidSecurityCode(code);
      nextIntradayCodes.add(code);
    }

    const nextPending: PendingNextBarBatch | null =
      checkpoint.engine.pendingNextBarBatch === null
        ? null
        : {
            signalTime: new Date(
              checkpoint.engine.pendingNextBarBatch.signalTime.getTime(),
            ),
            finalIntents: Object.freeze(
              checkpoint.engine.pendingNextBarBatch.finalIntents.map(
                (intent) => {
                  assertValidStrategyId(intent.strategyId);
                  assertValidSecurityCode(intent.securityCode);
                  if (
                    !(intent.effectiveTime instanceof Date) ||
                    Number.isNaN(intent.effectiveTime.getTime())
                  ) {
                    throw new InvalidEngineCheckpointError(
                      'pendingNextBarBatch.finalIntents[].effectiveTime must be a valid Date',
                    );
                  }
                  return Object.freeze({
                    ...intent,
                    effectiveTime: new Date(intent.effectiveTime.getTime()),
                  });
                },
              ),
            ),
            sellOrders: Object.freeze(
              checkpoint.engine.pendingNextBarBatch.sellOrders.map((order) => {
                assertValidStrategyId(order.strategyId);
                assertValidSecurityCode(order.securityCode);
                return Object.freeze({
                  ...order,
                  sizing: Object.freeze({ ...order.sizing }),
                });
              }),
            ),
            presizedCashBufferBuys: Object.freeze(
              checkpoint.engine.pendingNextBarBatch.presizedCashBufferBuys.map(
                (order) => {
                  assertValidStrategyId(order.strategyId);
                  assertValidSecurityCode(order.securityCode);
                  return Object.freeze({
                    ...order,
                    sizing: Object.freeze({ ...order.sizing }),
                  });
                },
              ),
            ),
            presizedBuyKeys: new Set(
              checkpoint.engine.pendingNextBarBatch.presizedBuyKeys,
            ),
            signalTimeByKey: new Map(
              [
                ...checkpoint.engine.pendingNextBarBatch.signalTimeByKey.entries(),
              ].map(([k, v]) => {
                if (!(v instanceof Date) || Number.isNaN(v.getTime())) {
                  throw new InvalidEngineCheckpointError(
                    `pendingNextBarBatch.signalTimeByKey[${k}] must be a valid Date`,
                  );
                }
                return [k, new Date(v.getTime())];
              }),
            ),
          };

    const prevLedger = this.ledger.createCheckpoint();
    const prevBroker = this.broker.createCheckpoint();
    const prevExitState = this.exitStateStore.createCheckpoint();
    const prevLockout = this.lockoutRegistry.snapshot();

    try {
      this.ledger.restoreCheckpoint(checkpoint.ledger, {
        t0SecurityCodes: checkpoint.ledger.t0SecurityCodes,
        validateRegisteredStrategies: true,
      });
      this.broker.restoreCheckpoint(checkpoint.broker);
      this.exitStateStore.restoreCheckpoint(checkpoint.exitStateStore);
      this.lockoutRegistry.restore(checkpoint.lockoutRegistry);
    } catch (error) {
      this.ledger.restoreCheckpoint(prevLedger);
      this.broker.restoreCheckpoint(prevBroker);
      this.exitStateStore.restoreCheckpoint(prevExitState);
      this.lockoutRegistry.restore(prevLockout);
      throw error;
    }

    this.currentTradingDay = checkpoint.engine.currentTradingDay;
    this.lastSettledTradingDay = checkpoint.engine.lastSettledTradingDay;
    this.intradayTickCodesOnCurrentDay.clear();
    for (const code of nextIntradayCodes) {
      this.intradayTickCodesOnCurrentDay.add(code);
    }
    this.pendingNextBarBatch = nextPending;
  }

  /**
   * 批量推进完整时间切片序列。
   */
  async run(
    slices: Iterable<PanelSlice> | AsyncIterable<PanelSlice>,
  ): Promise<PortfolioRunResult> {
    const steps: PortfolioStepResult[] = [];
    for await (const slice of slices) {
      const stepResult = await this.step(slice);
      steps.push(stepResult);
    }

    return Object.freeze({
      steps: Object.freeze(steps),
      fills: this.getFills(),
      nettingFills: this.getNettingFills(),
      rejections: this.getRejections(),
      deferredSells: this.broker.getDeferredSellOrders(),
      dailyNav: this.getDailyNavSeries(),
      finalLedgerSnapshot: this.ledger.snapshot(),
    });
  }

  /**
   * 单时点推进：严格执行 `[0] → [7]` 9 步流水线与交易日结算。
   */
  async step(slice: PanelSlice): Promise<PortfolioStepResult> {
    if (!slice || typeof slice !== 'object') {
      throw new InvalidPortfolioEngineConfigError(
        'PanelSlice must be a non-null object',
      );
    }
    if (
      !(slice.effectiveTime instanceof Date) ||
      Number.isNaN(slice.effectiveTime.getTime())
    ) {
      throw new InvalidPortfolioEngineConfigError(
        'PanelSlice.effectiveTime must be a valid Date',
      );
    }

    const tradingDay = formatShanghaiTradingDay(slice.effectiveTime);
    const isFirstTick = this.currentTradingDay === null;
    const isNewTradingDay =
      !isFirstTick && tradingDay !== this.currentTradingDay;

    // 5m 级空仓快进（Skip-Tick Fast Path）：
    // 严格仅当 (a) 无任何策略订阅该 tickKind 的 decisionTicks，(b) 账本无持仓且无挂起顺延单，
    // (c) 无待执行 next_bar_open 挂单且非首个切片/交易日切换/日终结算节点时触发；
    // 仍同步调用 broker.observeSliceBars 以保障跨日涨跌停基准价 100% 精确，且维持 sawIntradayTickOnCurrentDay 与逐日 NAV。
    if (
      this.enableSkipTickFastPath &&
      !isFirstTick &&
      !isNewTradingDay &&
      slice.tickKind !== TICK_KIND.MARKET_CLOSE_1500 &&
      !this.decisionTickSet.has(slice.tickKind) &&
      this.pendingNextBarBatch === null &&
      !this.broker.hasDeferredSellOrders() &&
      !this.ledger.hasOpenPositions()
    ) {
      this.skippedTickCount += 1;
      this.broker.observeSliceBars(slice, tradingDay);
      this.recordIntradayTickCodes(slice);
      if (
        !this.batchFastMode &&
        slice.blackboard instanceof TickBlackboard &&
        !slice.blackboard.isFrozen()
      ) {
        slice.blackboard.freeze();
      }

      const cashLi = this.ledger.getTotalPhysicalCashLi();
      const rawNavPoint: DailyNavPointLi = {
        tradingDay,
        effectiveTime: new Date(slice.effectiveTime.getTime()),
        cashLi,
        marketValueLi: 0n,
        totalEquityLi: cashLi,
        realizedPnlLi: this.ledger.getTotalRealizedPnlLi(),
      };
      const navPoint = this.batchFastMode
        ? rawNavPoint
        : Object.freeze(rawNavPoint);
      this.dailyNavByDay.set(tradingDay, navPoint);

      const postLedgerSnapshot = this.batchFastMode
        ? this.ledger.getLightweightFlatSnapshot(slice.effectiveTime)
        : this.ledger.snapshot(slice.effectiveTime);

      const fastResult: PortfolioStepResult = {
        effectiveTime: new Date(slice.effectiveTime.getTime()),
        tickKind: slice.tickKind,
        tradingDay,
        awakenedDecisionStrategies: EMPTY_STRATEGY_IDS,
        awakenedExitStrategies:
          this.exitStrategiesByTick.get(slice.tickKind) ?? EMPTY_STRATEGY_IDS,
        directives: EMPTY_DIRECTIVES,
        finalIntents: EMPTY_INTENTS,
        sellOrders: EMPTY_ORDERS,
        buyOrders: EMPTY_ORDERS,
        nettingFills: EMPTY_NETTING_FILLS,
        sellFills: EMPTY_FILLS,
        buyFills: EMPTY_FILLS,
        fills: EMPTY_FILLS,
        rejections: EMPTY_REJECTIONS,
        deferredSells: this.broker.getDeferredSellOrders(),
        ledgerSnapshot: postLedgerSnapshot,
        navPoint,
      };
      return this.batchFastMode ? fastResult : Object.freeze(fastResult);
    }

    // 交易日切换时若上一交易日尚未执行日终解锁，则先行结算 T+1 与昨日收盘价
    if (
      isNewTradingDay &&
      this.currentTradingDay !== null &&
      this.lastSettledTradingDay !== this.currentTradingDay
    ) {
      this.ledger.settleDayClose();
      this.broker.settleDayClose();
      this.lastSettledTradingDay = this.currentTradingDay;
    }
    if (isNewTradingDay) {
      this.intradayTickCodesOnCurrentDay.clear();
    }
    this.currentTradingDay = tradingDay;

    // [0] 预求值 context 插件写入 TickBlackboard 并强制 freeze()
    const frozenSlice = await this.prepareFrozenSlice(slice);
    this.broker.observeSliceBars(frozenSlice, tradingDay);

    const stepSellOrders: OrderRequest[] = [];
    const stepBuyOrders: OrderRequest[] = [];
    const stepNettingFills: InternalNettingReceipt[] = [];
    const stepSellFills: BrokerFillRecord[] = [];
    const stepBuyFills: BrokerFillRecord[] = [];
    const stepRejections: BrokerRejectionRecord[] = [];
    const stepOvernightSettlementOrderIds = new Set<string>();

    // next_bar_open 模式：按当前切片实际携带行情 Bar 的标的分区结算待执行委托；
    // 未携带 Bar 的纯日线标的（如 09:35 5m 切片中的日线买单）保留在 pendingNextBarBatch 中，
    // 同日已在日内切片出现过的标的（或同日刚挂起委托）不在当日 MARKET_CLOSE_1500 回溯成交。
    if (
      this.executionMode === EXECUTION_MODE.NEXT_BAR_OPEN &&
      (this.pendingNextBarBatch !== null || this.broker.hasDeferredSellOrders())
    ) {
      const { executable, remaining } =
        this.pendingNextBarBatch !== null
          ? this.splitExecutablePendingBatch(
              this.pendingNextBarBatch,
              frozenSlice,
              tradingDay,
            )
          : { executable: null, remaining: null };
      const hasExecutableDeferred =
        this.broker.hasDeferredSellOrders() &&
        this.broker
          .getDeferredSellOrders()
          .some((deferred) =>
            frozenSlice.tickKind === TICK_KIND.MARKET_CLOSE_1500
              ? !this.intradayTickCodesOnCurrentDay.has(
                  deferred.order.securityCode,
                )
              : frozenSlice.barsBySecurity.has(deferred.order.securityCode),
          );

      if (executable !== null || hasExecutableDeferred) {
        this.pendingNextBarBatch = remaining;
        const openExec = this.executePendingNextBarBatch(
          frozenSlice,
          executable,
        );
        stepSellOrders.push(...openExec.sellOrders);
        stepBuyOrders.push(...openExec.buyOrders);
        stepNettingFills.push(...openExec.nettingFills);
        stepSellFills.push(...openExec.sellFills);
        stepBuyFills.push(...openExec.buyFills);
        stepRejections.push(...openExec.rejections);
        for (const orderId of openExec.overnightSettlementOrderIds) {
          stepOvernightSettlementOrderIds.add(orderId);
        }
      }
    }

    // [1] 仅按各策略 decisionTicks 唤醒 Alpha 插件；未订阅策略完全休眠不误清仓
    const awakenedDecisionStrategies: StrategyId[] = [];
    const alphaIntentsByStrategy = new Map<
      StrategyId,
      readonly TargetIntent[]
    >();

    for (const cfg of this.strategies) {
      if (!cfg.schedule.decisionTicks.includes(frozenSlice.tickKind)) {
        continue;
      }
      awakenedDecisionStrategies.push(cfg.strategyId);
      const intents = await this.evaluateAlphaPlugins(cfg, frozenSlice);
      alphaIntentsByStrategy.set(cfg.strategyId, intents);
    }

    // [2] 推进冷却锁并叠加至 buyableMask（不破坏休眠策略的 UNTIL_SIGNAL_RESETS 锁）
    const activeAlphaKeys = this.collectActiveAlphaKeys(
      awakenedDecisionStrategies,
      alphaIntentsByStrategy,
    );
    this.lockoutRegistry.onTick(
      frozenSlice.effectiveTime,
      activeAlphaKeys,
      isNewTradingDay,
    );

    const buyableMaskByStrategy = new Map<
      StrategyId,
      ReadonlyMap<SecurityCode, boolean>
    >();
    for (const strategyId of awakenedDecisionStrategies) {
      buyableMaskByStrategy.set(
        strategyId,
        mergeLockoutIntoBuyableMask(
          this.lockoutRegistry,
          strategyId,
          frozenSlice.tradableMask,
          frozenSlice.effectiveTime,
        ),
      );
    }

    // [3A] 跨策略资金仲裁
    const ledgerBeforeSells = this.ledger.snapshot(frozenSlice.effectiveTime);
    const assumePostDayCloseUnlocked =
      this.executionMode === EXECUTION_MODE.NEXT_BAR_OPEN &&
      isEndOfDayNextBarTick(frozenSlice);
    const planningLedger = assumePostDayCloseUnlocked
      ? createPostDayCloseUnlockedSnapshot(ledgerBeforeSells)
      : ledgerBeforeSells;
    const directives = this.arbiter.arbitrate({
      slice: frozenSlice,
      tickKind: frozenSlice.tickKind,
      alphaIntentsByStrategy,
      ledger: ledgerBeforeSells,
    });

    // [3B] 策略内组合优化（注入 T+1/停牌不可卖底仓下界 lockedMinWeights；next_bar_open 日终结转次日开盘时按解冻后口径）
    const finalIntentsByKey = new Map<string, TargetIntent>();
    const ledgerHasOpen = planningLedger.physicalPositions.size > 0;

    for (const cfg of this.strategies) {
      const directive = directives.get(cfg.strategyId);
      const isAwakened = awakenedDecisionStrategies.includes(cfg.strategyId);
      const currentHeldCodes = ledgerHasOpen
        ? this.getHeldCodesForStrategy(cfg.strategyId, planningLedger)
        : EMPTY_SECURITY_SET;
      const lockedMinWeights =
        currentHeldCodes.size > 0
          ? computeStrategyLockedMinWeights(
              cfg.strategyId,
              frozenSlice,
              planningLedger,
            )
          : EMPTY_LOCKED_MIN_WEIGHTS;

      // PREEMPT_LIQUIDATE：高优策略抢占清仓低优策略非锁定老持仓
      if (directive?.forceLiquidateNonLocked === true) {
        for (const heldCode of currentHeldCodes) {
          const lockedFloor = lockedMinWeights.get(heldCode) ?? 0;
          const intent: TargetIntent = Object.freeze({
            strategyId: cfg.strategyId,
            securityCode: heldCode,
            effectiveTime: new Date(frozenSlice.effectiveTime.getTime()),
            source: INTENT_SOURCE.ALPHA,
            mode: INTENT_MODE.WEIGHT,
            targetWeight: lockedFloor,
            priorityScore: 0,
            reason: directive.reason,
          });
          finalIntentsByKey.set(
            encodeStrategySecurityKey({
              strategyId: cfg.strategyId,
              securityCode: heldCode,
            }),
            intent,
          );
        }
        continue;
      }

      if (!isAwakened) {
        continue;
      }

      const rawAlphaIntents = alphaIntentsByStrategy.get(cfg.strategyId) ?? [];

      // FREEZE_NEW_ONLY / regime_blocked：禁止新开仓且不强砍老持仓，仅放行显式卖出意图
      if (directive !== undefined && !directive.allowNewEntries) {
        for (const alphaIntent of rawAlphaIntents) {
          if (
            isExplicitAlphaExitIntent(alphaIntent) &&
            currentHeldCodes.has(alphaIntent.securityCode)
          ) {
            finalIntentsByKey.set(
              encodeStrategySecurityKey({
                strategyId: cfg.strategyId,
                securityCode: alphaIntent.securityCode,
              }),
              alphaIntent,
            );
          }
        }
        continue;
      }

      const buyableMask =
        buyableMaskByStrategy.get(cfg.strategyId) ?? frozenSlice.tradableMask;
      const tickExposureCap =
        cfg.schedule.exposureCapByTick?.[frozenSlice.tickKind];
      let grossExposureCap = directive?.maxBudgetRatio ?? 1.0;
      if (tickExposureCap !== undefined) {
        grossExposureCap = Math.min(grossExposureCap, tickExposureCap);
      }
      grossExposureCap = Math.min(1, Math.max(0, grossExposureCap));

      const allocations = cfg.optimizer.optimize({
        strategyId: cfg.strategyId,
        slice: frozenSlice,
        tickKind: frozenSlice.tickKind,
        alphaIntents: rawAlphaIntents,
        buyableMask,
        currentHeldCodes,
        lockedMinWeights,
        grossExposureCap,
      });

      for (const allocation of allocations) {
        const intent = this.allocationToTargetIntent(
          allocation,
          frozenSlice,
          currentHeldCodes,
        );
        finalIntentsByKey.set(
          encodeStrategySecurityKey({
            strategyId: intent.strategyId,
            securityCode: intent.securityCode,
          }),
          intent,
        );
      }
    }

    // [4] 独立风控出场层（仅按各策略 exitTicks 唤醒，只读注入 StrategyPositionView，拥一票否决权）
    const awakenedExitStrategies: StrategyId[] = [];

    for (const cfg of this.strategies) {
      if (
        !cfg.schedule.exitTicks.includes(frozenSlice.tickKind) ||
        !cfg.exitPlugins ||
        cfg.exitPlugins.length === 0
      ) {
        continue;
      }
      awakenedExitStrategies.push(cfg.strategyId);

      const heldCodes = [
        ...this.getHeldCodesForStrategy(cfg.strategyId, ledgerBeforeSells),
      ].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

      for (const securityCode of heldCodes) {
        const key = { strategyId: cfg.strategyId, securityCode };
        const positionView = this.ledger.getStrategyPositionView(key);
        const isT0Security =
          this.ledger.isT0Security(securityCode) ||
          this.t0SecurityCodes.has(securityCode);
        const exitResult = applyPositionExits({
          slice: frozenSlice,
          position: positionView,
          plugins: cfg.exitPlugins,
          exitStateStore: this.exitStateStore,
          lockoutRegistry: this.lockoutRegistry,
          ...(isT0Security ? { isT0Security: true } : {}),
        });

        if (exitResult.overrideIntent !== undefined) {
          finalIntentsByKey.set(
            encodeStrategySecurityKey(key),
            exitResult.overrideIntent,
          );
          if (cfg.exitLockoutRule !== undefined) {
            this.lockoutRegistry.lock(
              key,
              cfg.exitLockoutRule,
              frozenSlice.effectiveTime,
            );
          }
        }
      }
    }

    const finalIntents =
      finalIntentsByKey.size === 0
        ? EMPTY_INTENTS
        : Object.freeze([...finalIntentsByKey.values()]);

    // [5] -> [6] -> [7]：按撮合口径立即执行（same_bar_close）或挂起至下一根 Bar 开盘（next_bar_open）
    if (this.executionMode === EXECUTION_MODE.SAME_BAR_CLOSE) {
      const round = this.executeTwoPhaseSameBar(
        frozenSlice,
        finalIntents,
        ledgerBeforeSells,
      );
      stepSellOrders.push(...round.sellOrders);
      stepBuyOrders.push(...round.buyOrders);
      stepNettingFills.push(...round.nettingFills);
      stepSellFills.push(...round.sellFills);
      stepBuyFills.push(...round.buyFills);
      stepRejections.push(...round.rejections);
    } else if (finalIntents.length > 0) {
      const queuedSellOrders = this.planSellOrdersAcrossStrategies(
        frozenSlice,
        finalIntents,
        planningLedger,
        assumePostDayCloseUnlocked,
      );
      const { presizedBuys, presizedKeys } =
        this.presizeCashBufferBuysForNextBar(
          frozenSlice,
          finalIntents,
          ledgerBeforeSells,
        );
      this.pendingNextBarBatch = mergePendingNextBarBatch(
        this.pendingNextBarBatch,
        {
          signalTime: frozenSlice.effectiveTime,
          finalIntents,
          sellOrders: queuedSellOrders,
          presizedBuys,
          presizedKeys,
        },
      );
    }

    this.recordIntradayTickCodes(frozenSlice);

    const allStepFills =
      stepSellFills.length === 0 && stepBuyFills.length === 0
        ? EMPTY_FILLS
        : Object.freeze([...stepSellFills, ...stepBuyFills]);
    if (allStepFills.length > 0) {
      this.allFills.push(...allStepFills);
    }
    if (stepNettingFills.length > 0) {
      this.allNettingFills.push(...stepNettingFills);
    }
    if (stepRejections.length > 0) {
      this.allRejections.push(...stepRejections);
    }

    // 收盘时触发日终结算（物理与逻辑 T+1 解冻 + 滚存昨日收盘价）
    if (frozenSlice.tickKind === TICK_KIND.MARKET_CLOSE_1500) {
      this.ledger.settleDayClose(frozenSlice.effectiveTime);
      this.broker.settleDayClose();
      this.lastSettledTradingDay = tradingDay;
    }

    const postLedgerSnapshot =
      this.batchFastMode && !this.ledger.hasOpenPositions()
        ? this.ledger.getLightweightFlatSnapshot(frozenSlice.effectiveTime)
        : this.ledger.snapshot(frozenSlice.effectiveTime);
    const navPoint = this.computeDailyNavPoint(
      tradingDay,
      frozenSlice,
      postLedgerSnapshot,
    );
    this.dailyNavByDay.set(tradingDay, navPoint);

    const stepResult: PortfolioStepResult = {
      effectiveTime: new Date(frozenSlice.effectiveTime.getTime()),
      tickKind: frozenSlice.tickKind,
      tradingDay,
      awakenedDecisionStrategies:
        awakenedDecisionStrategies.length === 0
          ? EMPTY_STRATEGY_IDS
          : Object.freeze(awakenedDecisionStrategies),
      awakenedExitStrategies:
        awakenedExitStrategies.length === 0
          ? EMPTY_STRATEGY_IDS
          : Object.freeze(awakenedExitStrategies),
      directives,
      finalIntents,
      sellOrders:
        stepSellOrders.length === 0
          ? EMPTY_ORDERS
          : Object.freeze(stepSellOrders),
      buyOrders:
        stepBuyOrders.length === 0
          ? EMPTY_ORDERS
          : Object.freeze(stepBuyOrders),
      nettingFills:
        stepNettingFills.length === 0
          ? EMPTY_NETTING_FILLS
          : Object.freeze(stepNettingFills),
      sellFills:
        stepSellFills.length === 0 ? EMPTY_FILLS : Object.freeze(stepSellFills),
      buyFills:
        stepBuyFills.length === 0 ? EMPTY_FILLS : Object.freeze(stepBuyFills),
      fills: allStepFills,
      ...(stepOvernightSettlementOrderIds.size > 0
        ? { overnightSettlementOrderIds: stepOvernightSettlementOrderIds }
        : {}),
      rejections:
        stepRejections.length === 0
          ? EMPTY_REJECTIONS
          : Object.freeze(stepRejections),
      deferredSells: this.broker.getDeferredSellOrders(),
      ledgerSnapshot: postLedgerSnapshot,
      navPoint,
    };
    return this.batchFastMode ? stepResult : Object.freeze(stepResult);
  }

  private async prepareFrozenSlice(slice: PanelSlice): Promise<PanelSlice> {
    if (
      slice.blackboard instanceof TickBlackboard &&
      !slice.blackboard.isFrozen()
    ) {
      for (const evaluator of this.contextEvaluators) {
        if (
          evaluator.subscribedTicks !== undefined &&
          !evaluator.subscribedTicks.includes(slice.tickKind)
        ) {
          continue;
        }
        await evaluator.evaluate(slice.blackboard, slice);
      }
      const frozenBoard = slice.blackboard.freeze();
      const nextSlice: PanelSlice = {
        ...slice,
        blackboard: frozenBoard,
      };
      return this.batchFastMode ? nextSlice : Object.freeze(nextSlice);
    }

    if (this.contextEvaluators.length === 0) {
      return this.batchFastMode ? slice : Object.freeze({ ...slice });
    }

    let hasActiveEvaluator = false;
    for (const evaluator of this.contextEvaluators) {
      if (
        evaluator.subscribedTicks === undefined ||
        evaluator.subscribedTicks.includes(slice.tickKind)
      ) {
        hasActiveEvaluator = true;
        break;
      }
    }
    if (!hasActiveEvaluator) {
      return this.batchFastMode ? slice : Object.freeze({ ...slice });
    }

    const writable = new TickBlackboard();
    this.copyReadonlyBlackboardEntries(slice.blackboard, writable, slice);
    for (const evaluator of this.contextEvaluators) {
      if (
        evaluator.subscribedTicks !== undefined &&
        !evaluator.subscribedTicks.includes(slice.tickKind)
      ) {
        continue;
      }
      await evaluator.evaluate(writable, slice);
    }
    const frozenBoard = writable.freeze();
    const nextSlice: PanelSlice = {
      ...slice,
      blackboard: frozenBoard,
    };
    return this.batchFastMode ? nextSlice : Object.freeze(nextSlice);
  }

  private copyReadonlyBlackboardEntries(
    source: ReadonlyTickBlackboard,
    target: TickBlackboard,
    slice: PanelSlice,
  ): void {
    const globalKeys = source.keys?.() ?? [];
    for (const keyId of globalKeys) {
      const ctxKey = createContextKey<unknown>(keyId);
      if (source.has(ctxKey)) {
        target.set(ctxKey, source.get(ctxKey));
      }
    }

    const scopedCodes = new Set<SecurityCode>(slice.barsBySecurity.keys());
    if (source instanceof TickBlackboard) {
      for (const code of source.scopedSecurities()) {
        scopedCodes.add(code);
      }
    }

    for (const code of scopedCodes) {
      const keys = source.keys?.(code) ?? [];
      for (const keyId of keys) {
        const ctxKey = createContextKey<unknown>(keyId);
        if (source.has(ctxKey, code)) {
          target.set(ctxKey, source.get(ctxKey, code), code);
        }
      }
    }
  }

  private async evaluateAlphaPlugins(
    cfg: RegisteredStrategyConfig,
    slice: PanelSlice,
  ): Promise<readonly TargetIntent[]> {
    const intents: TargetIntent[] = [];

    if (cfg.crossSectionalPlugin !== undefined) {
      const raw = await cfg.crossSectionalPlugin.evaluate({
        strategyId: cfg.strategyId,
        slice,
        ...(cfg.crossSectionalParams !== undefined
          ? { params: cfg.crossSectionalParams }
          : {}),
      });
      const validated = validateCrossSectionalIntents(
        cfg.strategyId,
        slice,
        raw,
      );
      intents.push(...validated);
    }

    if (cfg.timeSeriesPlugins && cfg.timeSeriesPlugins.length > 0) {
      const adapter = this.adapterByStrategy.get(cfg.strategyId)!;
      const universe = cfg.universeCodes
        ? [...cfg.universeCodes]
        : [...slice.barsBySecurity.keys()].sort((a, b) =>
            a < b ? -1 : a > b ? 1 : 0,
          );

      for (const securityCode of universe) {
        const ctx = adapter.adaptSliceToFactorContext(slice, securityCode);
        for (const entry of cfg.timeSeriesPlugins) {
          const opinion = await entry.plugin.evaluate(ctx, entry.params);
          if (
            opinion.action === OPINION_ACTION.NEUTRAL &&
            entry.signalIntent !== SIGNAL_INTENT.RISK_CUT
          ) {
            continue;
          }
          const mapped =
            adapter instanceof DefaultTimeSeriesPluginAdapter
              ? adapter.mapOpinionToTargetIntent(
                  cfg.strategyId,
                  securityCode,
                  opinion,
                  entry.signalIntent,
                  {
                    effectiveTime: slice.effectiveTime,
                    originPluginId: entry.plugin.id,
                  },
                )
              : adapter.mapOpinionToTargetIntent(
                  cfg.strategyId,
                  securityCode,
                  opinion,
                  entry.signalIntent,
                );
          intents.push(mapped);
        }
      }
    }

    return Object.freeze(intents);
  }

  private collectActiveAlphaKeys(
    awakenedDecisionStrategies: readonly StrategyId[],
    alphaIntentsByStrategy: ReadonlyMap<StrategyId, readonly TargetIntent[]>,
  ): ReadonlySet<string> {
    const activeKeys = new Set<string>();
    const awakenedSet = new Set(awakenedDecisionStrategies);

    for (const [strategyId, intents] of alphaIntentsByStrategy) {
      for (const intent of intents) {
        if (isPositiveAlphaIntent(intent)) {
          activeKeys.add(
            encodeStrategySecurityKey({
              strategyId,
              securityCode: intent.securityCode,
            }),
          );
        }
      }
    }

    // 休眠策略的 UNTIL_SIGNAL_RESETS 锁不得因未唤醒而被误释放
    for (const lock of this.lockoutRegistry.getActiveLocks()) {
      if (lock.rule.kind !== LOCKOUT_RULE_KIND.UNTIL_SIGNAL_RESETS) {
        continue;
      }
      const decoded = decodeStrategySecurityKey(lock.encodedKey);
      if (!awakenedSet.has(decoded.strategyId)) {
        activeKeys.add(lock.encodedKey);
      }
    }

    return activeKeys;
  }

  private getHeldCodesForStrategy(
    strategyId: StrategyId,
    ledger: PortfolioLedgerSnapshot,
  ): ReadonlySet<SecurityCode> {
    const held = new Set<SecurityCode>();
    for (const logical of ledger.logicalPositions.values()) {
      if (
        logical.strategyId === strategyId &&
        logical.lifecycleState === POSITION_LIFECYCLE.OPENED &&
        logical.shares > 0
      ) {
        held.add(logical.securityCode);
      }
    }
    return held;
  }

  private allocationToTargetIntent(
    allocation: TargetAllocation,
    slice: PanelSlice,
    currentHeldCodes: ReadonlySet<SecurityCode>,
  ): TargetIntent {
    let entryAnchors: EntryAnchorEnvelope | undefined = allocation.entryAnchors;
    if (
      entryAnchors === undefined &&
      allocation.targetWeight > 0 &&
      !currentHeldCodes.has(allocation.securityCode)
    ) {
      const bar = slice.barsBySecurity.get(allocation.securityCode);
      if (bar !== undefined && Number.isFinite(bar.close) && bar.close > 0) {
        entryAnchors = createEntryAnchorEnvelope({
          signalAnchorPriceLi: yuanToLi(bar.close),
          originPluginId: allocation.originPluginId ?? allocation.strategyId,
        });
      }
    }

    return Object.freeze({
      strategyId: allocation.strategyId,
      securityCode: allocation.securityCode,
      effectiveTime: new Date(slice.effectiveTime.getTime()),
      source: INTENT_SOURCE.ALPHA,
      mode: allocation.mode,
      targetWeight: allocation.targetWeight,
      priorityScore: allocation.priorityScore,
      ...(allocation.originPluginId !== undefined
        ? { originPluginId: allocation.originPluginId }
        : {}),
      ...(allocation.reason !== undefined ? { reason: allocation.reason } : {}),
      ...(entryAnchors !== undefined ? { entryAnchors } : {}),
    });
  }

  private executeTwoPhaseSameBar(
    slice: PanelSlice,
    finalIntents: readonly TargetIntent[],
    ledgerBeforeSells: PortfolioLedgerSnapshot,
  ): ExecutionRoundOutput {
    const preSellSharesByKey = this.captureOpenSharesByKey(ledgerBeforeSells);

    // [5] 仅汇总全市场卖单（严禁按预计回款提前算买单）
    const plannedSellOrders = this.planSellOrdersAcrossStrategies(
      slice,
      finalIntents,
      ledgerBeforeSells,
    );

    let sellOrdersForExternal = plannedSellOrders;
    let nettingFills: readonly InternalNettingReceipt[] = Object.freeze([]);
    const nettedSellSharesByKey = new Map<string, number>();
    const nettedBuySharesByKey = new Map<string, number>();
    let residualNettedBuyOrders: readonly OrderRequest[] | null = null;
    const nettingCandidateCodes = new Set<SecurityCode>();

    // 可选 INTERNAL_NETTING：仅对与卖单同标的的跨策略买单基于现有真现金先行内部相抵
    if (
      this.broker.nettingMode === NETTING_MODE.INTERNAL_NETTING &&
      this.ledger.nettingMode === NETTING_MODE.INTERNAL_NETTING &&
      plannedSellOrders.length > 0
    ) {
      for (const sell of plannedSellOrders) {
        nettingCandidateCodes.add(sell.securityCode);
      }
      const oppositeBuyIntents = finalIntents.filter(
        (intent) =>
          nettingCandidateCodes.has(intent.securityCode) &&
          intent.source === INTENT_SOURCE.ALPHA &&
          !intent.urgentRiskCut &&
          intent.targetWeight !== undefined &&
          intent.targetWeight > 0,
      );

      if (oppositeBuyIntents.length > 0) {
        const nettingBuyOrders = this.planBuyOrdersAcrossStrategies(
          slice,
          oppositeBuyIntents,
          ledgerBeforeSells,
        );
        if (nettingBuyOrders.length > 0) {
          const nettingResult = this.broker.executeInternalNetting({
            slice,
            sellOrders: plannedSellOrders,
            buyOrders: nettingBuyOrders,
            ledger: this.ledger,
            executionModeOverride: EXECUTION_MODE.SAME_BAR_CLOSE,
          });
          nettingFills = nettingResult.nettingFills;
          sellOrdersForExternal = nettingResult.remainingSellOrders;
          residualNettedBuyOrders = nettingResult.remainingBuyOrders;
          for (const [k, v] of nettingResult.nettedSellSharesByKey) {
            nettedSellSharesByKey.set(k, v);
          }
          for (const [k, v] of nettingResult.nettedBuySharesByKey) {
            nettedBuySharesByKey.set(k, v);
          }
        }
      }
    }

    // [6] 结算全部卖单，真实释放现金，同步更新 ExitStateStore
    const sellResult = this.broker.executeSells({
      slice,
      orders: sellOrdersForExternal,
      ledger: this.ledger,
      executionModeOverride: EXECUTION_MODE.SAME_BAR_CLOSE,
    });

    this.syncExitStateStoreAfterSells(
      preSellSharesByKey,
      nettedSellSharesByKey,
      sellResult.fills,
    );

    // [7] 仅基于 [6] 结算后的 ledgerAfterSells 真实可用现金规划并撮合买单
    const ledgerAfterSells = this.ledger.snapshot(slice.effectiveTime);
    const buyOrders = this.buildPostSellBuyOrders({
      slice,
      finalIntents,
      ledgerAfterSells,
      nettedBuySharesByKey,
      residualNettedBuyOrders,
    });

    const buyResult = this.broker.executeBuys({
      slice,
      orders: buyOrders,
      ledger: this.ledger,
      executionModeOverride: EXECUTION_MODE.SAME_BAR_CLOSE,
    });

    return {
      sellOrders: plannedSellOrders,
      buyOrders,
      nettingFills,
      sellFills: sellResult.fills,
      buyFills: buyResult.fills,
      overnightSettlementOrderIds: EMPTY_ORDER_ID_SET,
      rejections: [...sellResult.rejections, ...buyResult.rejections],
      deferredSells: sellResult.deferredSells,
    };
  }

  private executePendingNextBarBatch(
    slice: PanelSlice,
    pending: PendingNextBarBatch | null,
  ): ExecutionRoundOutput {
    const ledgerBeforeSells = this.ledger.snapshot(slice.effectiveTime);
    const preSellSharesByKey = this.captureOpenSharesByKey(ledgerBeforeSells);
    const plannedSellOrders = pending?.sellOrders ?? Object.freeze([]);

    let sellOrdersForExternal = plannedSellOrders;
    let nettingFills: readonly InternalNettingReceipt[] = Object.freeze([]);
    const nettedSellSharesByKey = new Map<string, number>();
    const nettedBuySharesByKey = new Map<string, number>();
    let residualNettedBuyOrders: readonly OrderRequest[] | null = null;

    if (
      pending !== null &&
      this.broker.nettingMode === NETTING_MODE.INTERNAL_NETTING &&
      this.ledger.nettingMode === NETTING_MODE.INTERNAL_NETTING &&
      plannedSellOrders.length > 0
    ) {
      const sellCodes = new Set(plannedSellOrders.map((s) => s.securityCode));
      const oppositeIntents = pending.finalIntents.filter(
        (intent) =>
          sellCodes.has(intent.securityCode) &&
          intent.source === INTENT_SOURCE.ALPHA &&
          !intent.urgentRiskCut &&
          intent.targetWeight !== undefined &&
          intent.targetWeight > 0,
      );
      if (oppositeIntents.length > 0) {
        const candidateBuys = this.planBuyOrdersAcrossStrategies(
          slice,
          oppositeIntents,
          ledgerBeforeSells,
          true,
        );
        if (candidateBuys.length > 0) {
          const nettingResult = this.broker.executeInternalNetting({
            slice,
            sellOrders: plannedSellOrders,
            buyOrders: candidateBuys,
            ledger: this.ledger,
            executionModeOverride: EXECUTION_MODE.NEXT_BAR_OPEN,
          });
          nettingFills = nettingResult.nettingFills;
          sellOrdersForExternal = nettingResult.remainingSellOrders;
          residualNettedBuyOrders = nettingResult.remainingBuyOrders;
          for (const [k, v] of nettingResult.nettedSellSharesByKey) {
            nettedSellSharesByKey.set(k, v);
          }
          for (const [k, v] of nettingResult.nettedBuySharesByKey) {
            nettedBuySharesByKey.set(k, v);
          }
        }
      }
    }

    // [6] 次根开盘结算卖单（含历史顺延卖单）并同步 ExitStateStore
    const sellResult = this.broker.executeSells({
      slice,
      orders: sellOrdersForExternal,
      ledger: this.ledger,
      executionModeOverride: EXECUTION_MODE.NEXT_BAR_OPEN,
    });

    this.syncExitStateStoreAfterSells(
      preSellSharesByKey,
      nettedSellSharesByKey,
      sellResult.fills,
    );

    // [7] 基于 [6] 结算后的真实可用现金执行买单（CASH_BUFFER_RATIO 直通 recomputeNextBarOpenBuyQuantity）
    const ledgerAfterSells = this.ledger.snapshot(slice.effectiveTime);
    const buyOrders: OrderRequest[] = [];

    if (pending !== null) {
      for (const presized of pending.presizedCashBufferBuys) {
        const encoded = encodeStrategySecurityKey({
          strategyId: presized.strategyId,
          securityCode: presized.securityCode,
        });
        if ((nettedBuySharesByKey.get(encoded) ?? 0) > 0) {
          const residual = residualNettedBuyOrders?.find(
            (o) =>
              o.strategyId === presized.strategyId &&
              o.securityCode === presized.securityCode,
          );
          if (residual) {
            buyOrders.push(residual);
          }
        } else {
          buyOrders.push(presized);
        }
      }

      const dynamicIntents = pending.finalIntents.filter(
        (intent) =>
          !pending.presizedBuyKeys.has(
            encodeStrategySecurityKey({
              strategyId: intent.strategyId,
              securityCode: intent.securityCode,
            }),
          ),
      );
      if (dynamicIntents.length > 0) {
        const dynamicBuys = this.buildPostSellBuyOrders({
          slice,
          finalIntents: dynamicIntents,
          ledgerAfterSells,
          nettedBuySharesByKey,
          residualNettedBuyOrders,
          useOpenPrice: true,
        });
        buyOrders.push(...dynamicBuys);
      }
    }

    buyOrders.sort(compareOrderRequestsDeterministic);

    const buyResult = this.broker.executeBuys({
      slice,
      orders: buyOrders,
      ledger: this.ledger,
      executionModeOverride: EXECUTION_MODE.NEXT_BAR_OPEN,
    });

    const settlementDay = formatShanghaiTradingDay(slice.effectiveTime);
    const overnightSettlementOrderIds = new Set<string>();
    const markOvernightIfPriorDay = (
      fills: readonly BrokerFillRecord[],
    ): void => {
      if (pending === null) {
        return;
      }
      for (const fill of fills) {
        const key = encodeStrategySecurityKey({
          strategyId: fill.strategyId,
          securityCode: fill.securityCode,
        });
        const queuedAt = pending.signalTimeByKey.get(key) ?? pending.signalTime;
        if (formatShanghaiTradingDay(queuedAt) < settlementDay) {
          overnightSettlementOrderIds.add(fill.orderId);
        }
      }
    };
    markOvernightIfPriorDay(sellResult.fills);
    markOvernightIfPriorDay(buyResult.fills);

    return {
      sellOrders: plannedSellOrders,
      buyOrders: Object.freeze(buyOrders),
      nettingFills,
      sellFills: sellResult.fills,
      buyFills: buyResult.fills,
      overnightSettlementOrderIds,
      rejections: [...sellResult.rejections, ...buyResult.rejections],
      deferredSells: sellResult.deferredSells,
    };
  }

  private presizeCashBufferBuysForNextBar(
    slice: PanelSlice,
    finalIntents: readonly TargetIntent[],
    ledger: PortfolioLedgerSnapshot,
  ): {
    readonly presizedBuys: readonly OrderRequest[];
    readonly presizedKeys: ReadonlySet<string>;
  } {
    const allInIntents: TargetIntent[] = [];
    for (const intent of finalIntents) {
      const rebalancer =
        this.rebalancerByStrategy.get(intent.strategyId) ??
        this.defaultRebalancer;
      if (rebalancer instanceof AllInSingleAssetSizer) {
        allInIntents.push(intent);
      }
    }
    if (allInIntents.length === 0) {
      return { presizedBuys: Object.freeze([]), presizedKeys: new Set() };
    }

    const presizedBuys = this.planBuyOrdersAcrossStrategies(
      slice,
      allInIntents,
      ledger,
    );
    const presizedKeys = new Set<string>(
      presizedBuys.map((o) =>
        encodeStrategySecurityKey({
          strategyId: o.strategyId,
          securityCode: o.securityCode,
        }),
      ),
    );
    return { presizedBuys, presizedKeys };
  }

  private buildPostSellBuyOrders(params: {
    readonly slice: PanelSlice;
    readonly finalIntents: readonly TargetIntent[];
    readonly ledgerAfterSells: PortfolioLedgerSnapshot;
    readonly nettedBuySharesByKey: ReadonlyMap<string, number>;
    readonly residualNettedBuyOrders: readonly OrderRequest[] | null;
    readonly useOpenPrice?: boolean;
  }): readonly OrderRequest[] {
    const {
      slice,
      finalIntents,
      ledgerAfterSells,
      nettedBuySharesByKey,
      residualNettedBuyOrders,
      useOpenPrice = false,
    } = params;

    if (nettedBuySharesByKey.size === 0) {
      return this.planBuyOrdersAcrossStrategies(
        slice,
        finalIntents,
        ledgerAfterSells,
        useOpenPrice,
      );
    }

    // 对未参与内部轧差的标的正常用 ledgerAfterSells 规划买单；对已部分轧差的标的仅送剩余净额
    const unnettedIntents = finalIntents.filter((intent) => {
      const encoded = encodeStrategySecurityKey({
        strategyId: intent.strategyId,
        securityCode: intent.securityCode,
      });
      return !nettedBuySharesByKey.has(encoded);
    });

    const orders: OrderRequest[] = [
      ...this.planBuyOrdersAcrossStrategies(
        slice,
        unnettedIntents,
        ledgerAfterSells,
        useOpenPrice,
      ),
    ];

    if (residualNettedBuyOrders !== null) {
      for (const residual of residualNettedBuyOrders) {
        const encoded = encodeStrategySecurityKey({
          strategyId: residual.strategyId,
          securityCode: residual.securityCode,
        });
        if (nettedBuySharesByKey.has(encoded)) {
          orders.push(residual);
        }
      }
    }

    orders.sort(compareOrderRequestsDeterministic);
    return Object.freeze(orders);
  }

  private planSellOrdersAcrossStrategies(
    slice: PanelSlice,
    finalIntents: readonly TargetIntent[],
    ledger: PortfolioLedgerSnapshot,
    assumePostDayCloseUnlocked = false,
  ): readonly OrderRequest[] {
    const grouped = this.groupIntentsByRebalancer(finalIntents);
    const orders: OrderRequest[] = [];
    for (const [rebalancer, intents] of grouped) {
      orders.push(
        ...rebalancer.planSellOrders({
          slice,
          finalIntents: intents,
          ledger,
          ...(assumePostDayCloseUnlocked
            ? { assumePostDayCloseUnlocked: true }
            : {}),
          ...(this.lotSizeBySecurity.size > 0
            ? { lotSizeBySecurity: this.lotSizeBySecurity }
            : {}),
        }),
      );
    }
    orders.sort(compareOrderRequestsDeterministic);
    return Object.freeze(orders);
  }

  private recordIntradayTickCodes(slice: PanelSlice): void {
    if (
      slice.tickKind === TICK_KIND.BAR_CLOSE_5M ||
      slice.tickKind === TICK_KIND.BAR_CLOSE_30M
    ) {
      for (const securityCode of slice.barsBySecurity.keys()) {
        this.intradayTickCodesOnCurrentDay.add(securityCode);
      }
    }
  }

  private splitExecutablePendingBatch(
    pending: PendingNextBarBatch,
    slice: PanelSlice,
    tradingDay: string,
  ): {
    readonly executable: PendingNextBarBatch | null;
    readonly remaining: PendingNextBarBatch | null;
  } {
    const isExecutable = (
      encodedKey: string,
      securityCode: SecurityCode,
      strategyId: StrategyId,
    ): boolean => {
      if (slice.tickKind === TICK_KIND.MARKET_CLOSE_1500) {
        if (this.intradayTickCodesOnCurrentDay.has(securityCode)) {
          return false;
        }
        const sigTime =
          pending.signalTimeByKey.get(encodedKey) ?? pending.signalTime;
        return formatShanghaiTradingDay(sigTime) !== tradingDay;
      }
      if (slice.barsBySecurity.has(securityCode)) {
        return true;
      }
      return (
        this.strategyById
          .get(strategyId)
          ?.schedule.decisionTicks.includes(slice.tickKind) ?? false
      );
    };

    const execIntents: TargetIntent[] = [];
    const remIntents: TargetIntent[] = [];
    for (const intent of pending.finalIntents) {
      const key = encodeStrategySecurityKey({
        strategyId: intent.strategyId,
        securityCode: intent.securityCode,
      });
      if (isExecutable(key, intent.securityCode, intent.strategyId)) {
        execIntents.push(intent);
      } else {
        remIntents.push(intent);
      }
    }

    const execSells: OrderRequest[] = [];
    const remSells: OrderRequest[] = [];
    for (const order of pending.sellOrders) {
      const key = encodeStrategySecurityKey({
        strategyId: order.strategyId,
        securityCode: order.securityCode,
      });
      if (isExecutable(key, order.securityCode, order.strategyId)) {
        execSells.push(order);
      } else {
        remSells.push(order);
      }
    }

    const execBuys: OrderRequest[] = [];
    const remBuys: OrderRequest[] = [];
    for (const order of pending.presizedCashBufferBuys) {
      const key = encodeStrategySecurityKey({
        strategyId: order.strategyId,
        securityCode: order.securityCode,
      });
      if (isExecutable(key, order.securityCode, order.strategyId)) {
        execBuys.push(order);
      } else {
        remBuys.push(order);
      }
    }

    const execBuyKeys = new Set<string>();
    const remBuyKeys = new Set<string>();
    for (const key of pending.presizedBuyKeys) {
      const { strategyId, securityCode } = decodeStrategySecurityKey(key);
      if (isExecutable(key, securityCode, strategyId)) {
        execBuyKeys.add(key);
      } else {
        remBuyKeys.add(key);
      }
    }

    const execSignalTimes = new Map<string, Date>();
    const remSignalTimes = new Map<string, Date>();
    for (const [key, time] of pending.signalTimeByKey) {
      const { strategyId, securityCode } = decodeStrategySecurityKey(key);
      if (isExecutable(key, securityCode, strategyId)) {
        execSignalTimes.set(key, time);
      } else {
        remSignalTimes.set(key, time);
      }
    }

    const hasExec =
      execIntents.length > 0 || execSells.length > 0 || execBuys.length > 0;
    const hasRem =
      remIntents.length > 0 || remSells.length > 0 || remBuys.length > 0;

    return {
      executable: hasExec
        ? {
            signalTime: pending.signalTime,
            finalIntents: Object.freeze(execIntents),
            sellOrders: Object.freeze(execSells),
            presizedCashBufferBuys: Object.freeze(execBuys),
            presizedBuyKeys: execBuyKeys,
            signalTimeByKey: execSignalTimes,
          }
        : null,
      remaining: hasRem
        ? {
            signalTime: pending.signalTime,
            finalIntents: Object.freeze(remIntents),
            sellOrders: Object.freeze(remSells),
            presizedCashBufferBuys: Object.freeze(remBuys),
            presizedBuyKeys: remBuyKeys,
            signalTimeByKey: remSignalTimes,
          }
        : null,
    };
  }

  private planBuyOrdersAcrossStrategies(
    slice: PanelSlice,
    finalIntents: readonly TargetIntent[],
    ledgerAfterSells: PortfolioLedgerSnapshot,
    useOpenPrice = false,
  ): readonly OrderRequest[] {
    const grouped = this.groupIntentsByRebalancer(finalIntents);
    const orders: OrderRequest[] = [];
    for (const [rebalancer, intents] of grouped) {
      orders.push(
        ...rebalancer.planBuyOrders({
          slice,
          finalIntents: intents,
          ledgerAfterSells,
          ...(useOpenPrice ? { useOpenPrice: true } : {}),
          ...(this.lotSizeBySecurity.size > 0
            ? { lotSizeBySecurity: this.lotSizeBySecurity }
            : {}),
        }),
      );
    }
    orders.sort(compareOrderRequestsDeterministic);
    return Object.freeze(orders);
  }

  private groupIntentsByRebalancer(
    intents: readonly TargetIntent[],
  ): ReadonlyMap<PortfolioRebalancer, readonly TargetIntent[]> {
    const map = new Map<PortfolioRebalancer, TargetIntent[]>();
    for (const intent of intents) {
      const rebalancer =
        this.rebalancerByStrategy.get(intent.strategyId) ??
        this.defaultRebalancer;
      const list = map.get(rebalancer) ?? [];
      list.push(intent);
      map.set(rebalancer, list);
    }
    return map;
  }

  private captureOpenSharesByKey(
    ledger: PortfolioLedgerSnapshot,
  ): ReadonlyMap<string, number> {
    const map = new Map<string, number>();
    for (const [encodedKey, logical] of ledger.logicalPositions) {
      if (
        logical.lifecycleState === POSITION_LIFECYCLE.OPENED &&
        logical.shares > 0
      ) {
        map.set(encodedKey, logical.shares);
      }
    }
    return map;
  }

  /**
   * `[6]` 卖单实际成交后同步更新 `ExitStateStore`：
   * - 已清仓（`shares === 0` 或 `CLOSED`）：删除对应状态；
   * - 部分减仓（`0 < remainingShares < prevShares`）：按实际留存比例调用 `scaleLotsProRata()`。
   */
  private syncExitStateStoreAfterSells(
    preSellSharesByKey: ReadonlyMap<string, number>,
    nettedSellSharesByKey: ReadonlyMap<string, number>,
    sellFills: readonly BrokerFillRecord[],
  ): void {
    const affectedKeys = new Set<string>(nettedSellSharesByKey.keys());
    for (const fill of sellFills) {
      affectedKeys.add(
        encodeStrategySecurityKey({
          strategyId: fill.strategyId,
          securityCode: fill.securityCode,
        }),
      );
    }

    for (const encodedKey of affectedKeys) {
      const key = decodeStrategySecurityKey(encodedKey);
      const prevShares = preSellSharesByKey.get(encodedKey) ?? 0;
      const postLogical = this.ledger.getLogicalPosition(key);
      const remainingShares =
        postLogical !== undefined &&
        postLogical.lifecycleState === POSITION_LIFECYCLE.OPENED
          ? postLogical.shares
          : 0;

      if (remainingShares <= 0) {
        this.exitStateStore.delete(key);
      } else if (prevShares > 0 && remainingShares < prevShares) {
        const remainingRatio = remainingShares / prevShares;
        this.exitStateStore.scaleLotsProRata(key, remainingRatio);
      }
    }
  }

  private computeDailyNavPoint(
    tradingDay: string,
    slice: PanelSlice,
    ledgerSnapshot: PortfolioLedgerSnapshot,
  ): DailyNavPointLi {
    const totalEquityLi = computeTotalPortfolioEquityLi(slice, ledgerSnapshot);
    const cashLi = ledgerSnapshot.totalPhysicalCashLi;
    const marketValueLi: Li =
      totalEquityLi > cashLi ? totalEquityLi - cashLi : 0n;
    return Object.freeze({
      tradingDay,
      effectiveTime: new Date(slice.effectiveTime.getTime()),
      cashLi,
      marketValueLi,
      totalEquityLi,
      realizedPnlLi: this.ledger.getTotalRealizedPnlLi(),
    });
  }
}

function isEndOfDayNextBarTick(slice: PanelSlice): boolean {
  if (slice.tickKind === TICK_KIND.MARKET_CLOSE_1500) {
    return true;
  }
  return (
    (slice.tickKind === TICK_KIND.BAR_CLOSE_5M ||
      slice.tickKind === TICK_KIND.BAR_CLOSE_30M) &&
    isAtOrAfterShanghai1500(slice.effectiveTime)
  );
}

function createPostDayCloseUnlockedSnapshot(
  ledger: PortfolioLedgerSnapshot,
): PortfolioLedgerSnapshot {
  if (ledger.physicalPositions.size === 0) {
    return ledger;
  }
  const unlockedPhysical = new Map<SecurityCode, PhysicalPositionState>();
  for (const [code, phys] of ledger.physicalPositions) {
    unlockedPhysical.set(
      code,
      phys.sellableShares === phys.totalShares
        ? phys
        : Object.freeze({ ...phys, sellableShares: phys.totalShares }),
    );
  }
  const unlockedLogical = new Map<string, LogicalPositionState>();
  for (const [key, logical] of ledger.logicalPositions) {
    unlockedLogical.set(
      key,
      logical.virtualT1FrozenShares === 0
        ? logical
        : Object.freeze({ ...logical, virtualT1FrozenShares: 0 }),
    );
  }
  return Object.freeze({
    ...ledger,
    physicalPositions: unlockedPhysical,
    logicalPositions: unlockedLogical,
  });
}

function mergePendingNextBarBatch(
  existing: PendingNextBarBatch | null,
  incoming: {
    readonly signalTime: Date;
    readonly finalIntents: readonly TargetIntent[];
    readonly sellOrders: readonly OrderRequest[];
    readonly presizedBuys: readonly OrderRequest[];
    readonly presizedKeys: ReadonlySet<string>;
  },
): PendingNextBarBatch {
  const mergedIntents = new Map<string, TargetIntent>();
  const mergedSells = new Map<string, OrderRequest>();
  const mergedPresizedBuys = new Map<string, OrderRequest>();
  const mergedPresizedKeys = new Set<string>();
  const mergedSignalTimes = new Map<string, Date>();

  if (existing !== null) {
    for (const intent of existing.finalIntents) {
      const key = encodeStrategySecurityKey({
        strategyId: intent.strategyId,
        securityCode: intent.securityCode,
      });
      mergedIntents.set(key, intent);
      mergedSignalTimes.set(
        key,
        existing.signalTimeByKey.get(key) ?? existing.signalTime,
      );
    }
    for (const order of existing.sellOrders) {
      mergedSells.set(
        encodeStrategySecurityKey({
          strategyId: order.strategyId,
          securityCode: order.securityCode,
        }),
        order,
      );
    }
    for (const order of existing.presizedCashBufferBuys) {
      mergedPresizedBuys.set(
        encodeStrategySecurityKey({
          strategyId: order.strategyId,
          securityCode: order.securityCode,
        }),
        order,
      );
    }
    for (const key of existing.presizedBuyKeys) {
      mergedPresizedKeys.add(key);
    }
  }

  const incomingTime = new Date(incoming.signalTime.getTime());
  for (const intent of incoming.finalIntents) {
    const key = encodeStrategySecurityKey({
      strategyId: intent.strategyId,
      securityCode: intent.securityCode,
    });
    mergedIntents.set(key, intent);
    mergedSignalTimes.set(key, incomingTime);
    // 新意图覆盖同 (strategyId, securityCode) 旧挂单，严禁残留幽灵买单或重复买入
    mergedSells.delete(key);
    mergedPresizedBuys.delete(key);
    mergedPresizedKeys.delete(key);
  }
  for (const order of incoming.sellOrders) {
    const key = encodeStrategySecurityKey({
      strategyId: order.strategyId,
      securityCode: order.securityCode,
    });
    mergedSells.set(key, order);
    mergedPresizedBuys.delete(key);
    mergedPresizedKeys.delete(key);
  }
  for (const order of incoming.presizedBuys) {
    const key = encodeStrategySecurityKey({
      strategyId: order.strategyId,
      securityCode: order.securityCode,
    });
    if (!mergedSells.has(key)) {
      mergedPresizedBuys.set(key, order);
    }
  }
  for (const key of incoming.presizedKeys) {
    if (!mergedSells.has(key)) {
      mergedPresizedKeys.add(key);
    }
  }

  return {
    signalTime: incomingTime,
    finalIntents: Object.freeze([...mergedIntents.values()]),
    sellOrders: Object.freeze(
      [...mergedSells.values()].sort(compareOrderRequestsDeterministic),
    ),
    presizedCashBufferBuys: Object.freeze(
      [...mergedPresizedBuys.values()].sort(compareOrderRequestsDeterministic),
    ),
    presizedBuyKeys: mergedPresizedKeys,
    signalTimeByKey: mergedSignalTimes,
  };
}
