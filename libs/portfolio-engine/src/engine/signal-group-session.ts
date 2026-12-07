import type { StrategyBar } from '@app/market-data';
import {
  MarketRiskRegime,
  ORDER_SIDES,
  POSITION_EXIT_REASONS,
  TRADING_LAYER_DEFAULTS,
  calculateExecutionFeesLi,
  consolidateGroupByDirection,
  toSignalContributor,
  yuanToLi,
  type AttributedSignal,
  type FeeConfigLi,
  type Li,
  type MacroRegimeSnapshot,
  type SignalContributor,
  type TradeInstruction,
  type TradeRejection,
} from '@app/strategy';
import type { CrossSectionalPlugin } from '../adapter/cross-sectional-plugin';
import {
  MACRO_REGIME_CONTEXT_KEY,
  TickBlackboard,
} from '../blackboard/tick-blackboard';
import type {
  BrokerFillRecord,
  BrokerRejectionRecord,
} from '../broker/broker.types';
import { MultiAssetBroker } from '../broker/multi-asset-broker';
import type {
  PanelSlice,
  PortfolioLedgerSnapshot,
  SecurityCode,
  StrategyId,
  TargetIntent,
} from '../contracts/types';
import { createEntryAnchorEnvelope } from '../envelope/entry-anchor-envelope';
import { applyPositionExits } from '../exit/exit-orchestrator';
import { InMemoryExitStateStore } from '../exit/exit-state-store';
import { MacroRegimeRiskExitPlugin } from '../exit/price-level-position-exit.plugin';
import { PortfolioLedger } from '../ledger/portfolio-ledger';
import { InMemoryRiskLockoutRegistry } from '../lockout/risk-lockout-registry';
import { PassThroughEventOptimizer } from '../optimizer/pass-through-event.optimizer';
import { AllInSingleAssetSizer } from '../rebalancer/all-in-single-asset.sizer';
import { PortfolioEngine } from './portfolio-engine';

const DEFAULT_SESSION_STRATEGY_ID: StrategyId = 'signal-group-session';
const SYNTHETIC_SOURCE = 'synthetic';
const RESONANCE_REASON_SEPARATOR = ' + ';
const RISK_STRATEGY_NAME = 'RISK_SURVEILLANCE';
const RISK_PERIOD_LABEL = 'bar';
const SYSTEMIC_CRUNCH_EXIT_REASON = 'SYSTEMIC_RISK_MELTDOWN';
const SYSTEMIC_CRUNCH_RULE_ID = 'systemic-crunch';

export interface PortfolioSignalGroupSessionOptions {
  readonly strategyId?: StrategyId;
  /** 初始种子资金（整数厘）；若显式传入 `ledger` 则忽略此项。 */
  readonly seedCapitalLi?: Li;
  /** 可选预水合的双层整数厘账本（例如线上虚拟成交事件重放）。 */
  readonly ledger?: PortfolioLedger;
  /** 可用现金缓冲比例，默认 `0.95`（对齐 `AllInSingleAssetSizer`）。 */
  readonly bufferRatio?: number;
  /** 最小整手股数，默认 `100`。 */
  readonly lotSize?: number;
  /** 是否计提交易规费，默认 `true`。 */
  readonly feeEnabled?: boolean;
  readonly feeConfig?: FeeConfigLi;
  /** 是否启用一字涨跌停检查，默认 `false`（合成假设收盘价信号回放）。 */
  readonly enforcePriceLimits?: boolean;
  /** 是否启用 `SYSTEMIC_CRUNCH` 保护性清仓巡检，默认 `true`。 */
  readonly enableSystemicCrunchSurveillance?: boolean;
}

export interface PortfolioSignalGroupInput {
  readonly securityCode: SecurityCode;
  readonly effectiveTime: Date;
  readonly tradingDay: string;
  readonly signals: readonly AttributedSignal[];
  readonly macroRegime?: MacroRegimeSnapshot;
}

export interface PortfolioSignalGroupDecision {
  readonly instructions: readonly TradeInstruction[];
  readonly rejections: readonly TradeRejection[];
  readonly sellFills: readonly BrokerFillRecord[];
  readonly buyFills: readonly BrokerFillRecord[];
  readonly brokerRejections: readonly BrokerRejectionRecord[];
  readonly ledgerSnapshot: PortfolioLedgerSnapshot;
  readonly tradingDay: string;
}

export interface PortfolioSurveilBarInput {
  readonly securityCode: SecurityCode;
  readonly timestamp: Date;
  readonly close: number;
  readonly macroRegime?: MacroRegimeSnapshot;
}

function buildSyntheticBar(
  securityCode: SecurityCode,
  timestamp: Date,
  price: number,
): StrategyBar {
  return {
    securityCode,
    source: SYNTHETIC_SOURCE,
    period: 0,
    timestamp: new Date(timestamp.getTime()),
    open: price,
    high: price,
    low: price,
    close: price,
    volume: null,
    amount: null,
    type: 'complete',
  };
}

function buildSlice(params: {
  readonly effectiveTime: Date;
  readonly tickKind: 'BAR_CLOSE_30M' | 'EOD_SENTINEL_1450';
  readonly bar?: StrategyBar;
  readonly macroRegime?: MacroRegimeSnapshot;
}): PanelSlice {
  const blackboard = new TickBlackboard();
  if (params.macroRegime !== undefined) {
    blackboard.set(MACRO_REGIME_CONTEXT_KEY, params.macroRegime);
  }
  const barsBySecurity = new Map<SecurityCode, StrategyBar>();
  const tradableMask = new Map<SecurityCode, boolean>();
  if (params.bar !== undefined) {
    barsBySecurity.set(params.bar.securityCode, params.bar);
    tradableMask.set(params.bar.securityCode, true);
  }
  return {
    effectiveTime: new Date(params.effectiveTime.getTime()),
    tickKind: params.tickKind,
    barsBySecurity,
    tradableMask,
    blackboard,
  };
}

function buildTradeInstruction(params: {
  readonly primary: AttributedSignal;
  readonly action: 'BUY' | 'SELL';
  readonly quantity: number;
  readonly estimatedValueLi: Li;
  readonly reason: string;
  readonly contributors: readonly SignalContributor[];
}): TradeInstruction {
  return {
    instructionId: `ti-${params.primary.idempotencyKey}`,
    idempotencyKey: params.primary.idempotencyKey,
    action: params.action,
    quantity: params.quantity,
    referencePrice: params.primary.signal.triggerPrice,
    estimatedValueLi: params.estimatedValueLi,
    reason: params.reason,
    attribution: params.primary.attribution,
    contributors: params.contributors,
    signal: params.primary.signal,
  };
}

/**
 * 基于 `PortfolioEngine`（`PassThroughEventOptimizer` + `AllInSingleAssetSizer` +
 * `MultiAssetBroker` + `PortfolioLedger`）的离散信号组两阶段决策适配器：
 *
 * - 严格保持「坏价格隔离 → Phase 1 同向归并 EXIT 释放现金 → Phase 2 同向归并 ENTRY 开仓」语义；
 * - 全部仓位计算、T+1 冻结校验、整数厘规费与双层账本过账均由 `PortfolioEngine` 真实执行；
 * - 同时服务 9 组黄金场景 0 厘回归与 `apps/notification` 线上虚拟账本重放。
 */
export class PortfolioSignalGroupSession {
  readonly strategyId: StrategyId;
  readonly engine: PortfolioEngine;
  readonly ledger: PortfolioLedger;
  readonly broker: MultiAssetBroker;

  private readonly lotSize: number;
  private readonly feeEnabled: boolean;
  private readonly feeConfig?: FeeConfigLi;
  private readonly enableSystemicCrunchSurveillance: boolean;
  private readonly surveillancePlugin: MacroRegimeRiskExitPlugin;
  private pendingIntents: readonly TargetIntent[] = [];

  constructor(options: PortfolioSignalGroupSessionOptions = {}) {
    this.strategyId = options.strategyId ?? DEFAULT_SESSION_STRATEGY_ID;
    this.lotSize = options.lotSize ?? TRADING_LAYER_DEFAULTS.DEFAULT_LOT_SIZE;
    this.feeEnabled = options.feeEnabled !== false;
    this.feeConfig = options.feeConfig;
    this.enableSystemicCrunchSurveillance =
      options.enableSystemicCrunchSurveillance !== false;
    this.surveillancePlugin = new MacroRegimeRiskExitPlugin({
      id: 'plugin.exit.systemic_crunch_surveillance',
      triggerOnLiquidityFreeze: false,
    });

    this.ledger =
      options.ledger ??
      new PortfolioLedger({
        cashPoolMode: 'SHARED_POOL',
        initialCashLi: options.seedCapitalLi ?? 1_000_000_000n,
      });

    this.broker = new MultiAssetBroker({
      executionMode: 'same_bar_close',
      slippageRatio: 0,
      lotSize: this.lotSize,
      feeEnabled: this.feeEnabled,
      ...(this.feeConfig !== undefined ? { feeConfig: this.feeConfig } : {}),
      enforcePriceLimits: options.enforcePriceLimits === true,
    });

    const signalFeedPlugin: CrossSectionalPlugin = {
      id: 'plugin.signal-group.feed',
      evaluate: () => this.pendingIntents,
    };

    const rebalancer = new AllInSingleAssetSizer({
      bufferRatio:
        options.bufferRatio ??
        TRADING_LAYER_DEFAULTS.DEFAULT_CASH_ALLOCATION_RATIO,
      lotSize: this.lotSize,
      allowPyramiding: false,
    });

    this.engine = new PortfolioEngine({
      ledger: this.ledger,
      broker: this.broker,
      rebalancer,
      executionMode: 'same_bar_close',
      strategies: [
        {
          strategyId: this.strategyId,
          schedule: {
            strategyId: this.strategyId,
            decisionTicks: ['BAR_CLOSE_30M'],
            exitTicks: [],
          },
          crossSectionalPlugin: signalFeedPlugin,
          optimizer: new PassThroughEventOptimizer(),
          arbiterRule: {
            regimePredicate: (blackboard) => {
              const regime = blackboard.get(MACRO_REGIME_CONTEXT_KEY);
              if (!regime) {
                return true;
              }
              return (
                regime.regime !== MarketRiskRegime.SYSTEMIC_CRUNCH &&
                regime.isLiquidityFrozen !== true
              );
            },
          },
        },
      ],
    });
  }

  /**
   * 对一个归因信号组执行两阶段决策（坏价格隔离 → Phase 1 EXIT → Phase 2 ENTRY），
   * 所有真实成交、T+1 解冻与整数厘账本变更均由 `PortfolioEngine.step()` 完成。
   */
  async decideGroup(
    input: PortfolioSignalGroupInput,
  ): Promise<PortfolioSignalGroupDecision> {
    const instructions: TradeInstruction[] = [];
    const rejections: TradeRejection[] = [];
    const sellFills: BrokerFillRecord[] = [];
    const buyFills: BrokerFillRecord[] = [];
    const brokerRejections: BrokerRejectionRecord[] = [];

    const { invalidPriceSignals, validExits, validEntries } =
      consolidateGroupByDirection(input.signals);

    for (const invalidSig of invalidPriceSignals) {
      rejections.push({
        idempotencyKey: invalidSig.idempotencyKey,
        signal: invalidSig,
        reason: 'INVALID_PRICE',
        detail: 'triggerPrice ≤ 0',
      });
    }

    if (validExits.length === 0 && validEntries.length === 0) {
      this.pendingIntents = [];
      const noopStep = await this.engine.step(
        buildSlice({
          effectiveTime: input.effectiveTime,
          tickKind: 'BAR_CLOSE_30M',
          ...(input.macroRegime !== undefined
            ? { macroRegime: input.macroRegime }
            : {}),
        }),
      );
      return {
        instructions,
        rejections,
        sellFills,
        buyFills,
        brokerRejections,
        ledgerSnapshot: noopStep.ledgerSnapshot,
        tradingDay: input.tradingDay,
      };
    }

    // Phase 1: 归并有效 EXIT 桶（先出释放资金与持仓）
    if (validExits.length > 0) {
      await this.evaluateExitBucket({
        validExits,
        input,
        instructions,
        rejections,
        sellFills,
        brokerRejections,
      });
    }

    // Phase 2: 在 Phase 1 真实结算后的账本上归并有效 ENTRY 桶
    if (validEntries.length > 0) {
      await this.evaluateEntryBucket({
        validEntries,
        input,
        instructions,
        rejections,
        buyFills,
        brokerRejections,
      });
    }

    return {
      instructions,
      rejections,
      sellFills,
      buyFills,
      brokerRejections,
      ledgerSnapshot: this.ledger.snapshot(input.effectiveTime),
      tradingDay: input.tradingDay,
    };
  }

  /**
   * Bar 巡检（per-bar 风控，不推进账本）：经 `[4]` `applyPositionExits` +
   * `MacroRegimeRiskExitPlugin` 评估 `SYSTEMIC_CRUNCH` 保护性清仓。
   */
  surveilBar(input: PortfolioSurveilBarInput): readonly TradeInstruction[] {
    if (!this.enableSystemicCrunchSurveillance) {
      return [];
    }

    const positionView = this.ledger.getStrategyPositionView({
      strategyId: this.strategyId,
      securityCode: input.securityCode,
    });
    if (
      positionView.lifecycleState !== 'OPENED' ||
      positionView.logicalShares <= 0
    ) {
      return [];
    }

    const slice = buildSlice({
      effectiveTime: input.timestamp,
      tickKind: 'EOD_SENTINEL_1450',
      bar: buildSyntheticBar(input.securityCode, input.timestamp, input.close),
      ...(input.macroRegime !== undefined
        ? { macroRegime: input.macroRegime }
        : {}),
    });
    const frozenSlice: PanelSlice = Object.freeze({
      ...slice,
      blackboard: (slice.blackboard as TickBlackboard).freeze(),
    });

    const exitResult = applyPositionExits({
      slice: frozenSlice,
      position: positionView,
      plugins: [this.surveillancePlugin],
      exitStateStore: new InMemoryExitStateStore(),
      lockoutRegistry: new InMemoryRiskLockoutRegistry(),
    });

    if (exitResult.overrideIntent === undefined) {
      return [];
    }

    const priceLi = yuanToLi(input.close);
    const idempotencyKey = `risk-${input.securityCode}-${input.timestamp.getTime()}-${SYSTEMIC_CRUNCH_RULE_ID}`;
    return [
      {
        instructionId: `ti-${idempotencyKey}`,
        idempotencyKey,
        action: ORDER_SIDES.SELL,
        quantity: positionView.logicalShares,
        referencePrice: input.close,
        estimatedValueLi: priceLi * BigInt(positionView.logicalShares),
        reason: SYSTEMIC_CRUNCH_EXIT_REASON,
        attribution: {
          strategyName: RISK_STRATEGY_NAME,
          periodLabel: RISK_PERIOD_LABEL,
          traceChain: null,
        },
      },
    ];
  }

  private async evaluateExitBucket(params: {
    readonly validExits: readonly AttributedSignal[];
    readonly input: PortfolioSignalGroupInput;
    readonly instructions: TradeInstruction[];
    readonly rejections: TradeRejection[];
    readonly sellFills: BrokerFillRecord[];
    readonly brokerRejections: BrokerRejectionRecord[];
  }): Promise<void> {
    const {
      validExits,
      input,
      instructions,
      rejections,
      sellFills,
      brokerRejections,
    } = params;
    const primary = validExits[0];
    const contributors = validExits.map(toSignalContributor);
    const exitReason =
      validExits.length > 1
        ? [
            ...new Set(
              validExits.map(
                (e) => e.signal.signalType || POSITION_EXIT_REASONS.SIGNAL_EXIT,
              ),
            ),
          ].join(RESONANCE_REASON_SEPARATOR)
        : primary.signal.signalType || POSITION_EXIT_REASONS.SIGNAL_EXIT;

    const physBefore = this.ledger.getPhysicalPosition(input.securityCode);
    const hadPositionBefore =
      physBefore !== undefined && physBefore.totalShares > 0;

    this.pendingIntents = [
      Object.freeze({
        strategyId: this.strategyId,
        securityCode: input.securityCode,
        effectiveTime: new Date(input.effectiveTime.getTime()),
        source: 'ALPHA',
        mode: 'EVENT',
        targetWeight: 0,
        priorityScore: 1,
        originPluginId: this.strategyId,
        reason: exitReason,
      }),
    ];

    const step = await this.engine.step(
      buildSlice({
        effectiveTime: input.effectiveTime,
        tickKind: 'BAR_CLOSE_30M',
        bar: buildSyntheticBar(
          input.securityCode,
          primary.signal.signalTime,
          primary.signal.triggerPrice,
        ),
        ...(input.macroRegime !== undefined
          ? { macroRegime: input.macroRegime }
          : {}),
      }),
    );
    this.pendingIntents = [];

    sellFills.push(...step.sellFills);
    brokerRejections.push(...step.rejections);

    if (step.sellFills.length > 0) {
      const fill = step.sellFills[0];
      instructions.push(
        buildTradeInstruction({
          primary,
          action: ORDER_SIDES.SELL,
          quantity: fill.shares,
          estimatedValueLi: fill.turnoverLi,
          reason: exitReason,
          contributors,
        }),
      );
      return;
    }

    if (step.rejections.some((r) => r.reason === 'T1_LOCKED_SHARES')) {
      rejections.push({
        idempotencyKey: primary.idempotencyKey,
        signal: primary,
        contributors,
        reason: 'T1_FROZEN',
        detail: '当日买入股份 T+1 冻结，不可卖出',
      });
      return;
    }

    if (!hadPositionBefore) {
      rejections.push({
        idempotencyKey: primary.idempotencyKey,
        signal: primary,
        contributors,
        reason: 'NO_POSITION',
        detail: '虚拟账户空仓',
      });
      return;
    }

    rejections.push({
      idempotencyKey: primary.idempotencyKey,
      signal: primary,
      contributors,
      reason: 'NO_POSITION',
      detail: step.rejections[0]?.detail ?? '虚拟账户空仓',
    });
  }

  private async evaluateEntryBucket(params: {
    readonly validEntries: readonly AttributedSignal[];
    readonly input: PortfolioSignalGroupInput;
    readonly instructions: TradeInstruction[];
    readonly rejections: TradeRejection[];
    readonly buyFills: BrokerFillRecord[];
    readonly brokerRejections: BrokerRejectionRecord[];
  }): Promise<void> {
    const {
      validEntries,
      input,
      instructions,
      rejections,
      buyFills,
      brokerRejections,
    } = params;
    const primary = validEntries[0];
    const contributors = validEntries.map(toSignalContributor);
    const entryReason =
      validEntries.length > 1
        ? [
            ...new Set(validEntries.map((e) => e.signal.signalType || 'ENTRY')),
          ].join(RESONANCE_REASON_SEPARATOR)
        : primary.signal.signalType;

    const physBefore = this.ledger.getPhysicalPosition(input.securityCode);
    const cashBeforeLi = this.ledger.getTotalPhysicalCashLi();
    const priceLi = yuanToLi(primary.signal.triggerPrice);

    this.pendingIntents = [
      Object.freeze({
        strategyId: this.strategyId,
        securityCode: input.securityCode,
        effectiveTime: new Date(input.effectiveTime.getTime()),
        source: 'ALPHA',
        mode: 'EVENT',
        targetWeight: 1,
        priorityScore: 1,
        originPluginId: this.strategyId,
        reason: entryReason,
        entryAnchors: createEntryAnchorEnvelope({
          signalAnchorPriceLi: priceLi,
          originPluginId: this.strategyId,
        }),
      }),
    ];

    const step = await this.engine.step(
      buildSlice({
        effectiveTime: input.effectiveTime,
        tickKind: 'BAR_CLOSE_30M',
        bar: buildSyntheticBar(
          input.securityCode,
          primary.signal.signalTime,
          primary.signal.triggerPrice,
        ),
        ...(input.macroRegime !== undefined
          ? { macroRegime: input.macroRegime }
          : {}),
      }),
    );
    this.pendingIntents = [];

    buyFills.push(...step.buyFills);
    brokerRejections.push(...step.rejections);

    if (step.buyFills.length > 0) {
      const fill = step.buyFills[0];
      instructions.push(
        buildTradeInstruction({
          primary,
          action: ORDER_SIDES.BUY,
          quantity: fill.shares,
          estimatedValueLi: fill.turnoverLi,
          reason: entryReason,
          contributors,
        }),
      );
      return;
    }

    if (physBefore !== undefined && physBefore.totalShares > 0) {
      rejections.push({
        idempotencyKey: primary.idempotencyKey,
        signal: primary,
        contributors,
        reason: 'ALREADY_HOLDING',
        detail: `虚拟账户已持仓 ${physBefore.totalShares} 股（成本 ${physBefore.actualAvgCostLi} 厘）`,
      });
      return;
    }

    const directive = step.directives.get(this.strategyId);
    if (directive !== undefined && !directive.allowNewEntries) {
      if (input.macroRegime?.regime === MarketRiskRegime.SYSTEMIC_CRUNCH) {
        rejections.push({
          idempotencyKey: primary.idempotencyKey,
          signal: primary,
          contributors,
          reason: 'SYSTEMIC_CRUNCH',
          detail: '大盘系统性雪崩期，禁止开仓',
        });
        return;
      }
      if (input.macroRegime?.isLiquidityFrozen === true) {
        rejections.push({
          idempotencyKey: primary.idempotencyKey,
          signal: primary,
          contributors,
          reason: 'LIQUIDITY_FREEZE',
          detail: '流动性冻结（跌停潮），禁止开仓',
        });
        return;
      }
    }

    const cashRejection = step.rejections.find(
      (r) => r.reason === 'INSUFFICIENT_CASH',
    );
    if (cashRejection !== undefined) {
      const requestedQty =
        cashRejection.order.sizing.kind === 'CASH_BUFFER_RATIO'
          ? cashRejection.order.sizing.requestedQuantity
          : cashRejection.order.sizing.shares;
      const feesLi = this.feeEnabled
        ? calculateExecutionFeesLi(
            ORDER_SIDES.BUY,
            priceLi,
            requestedQty,
            input.securityCode,
            this.feeConfig,
          ).totalFeesLi
        : 0n;
      const totalLi = priceLi * BigInt(requestedQty) + feesLi;
      rejections.push({
        idempotencyKey: primary.idempotencyKey,
        signal: primary,
        contributors,
        reason: 'INSUFFICIENT_CASH',
        detail: `现金 ${cashBeforeLi} 厘不足以覆盖含费总额 ${totalLi} 厘`,
      });
      return;
    }

    rejections.push({
      idempotencyKey: primary.idempotencyKey,
      signal: primary,
      contributors,
      reason: 'BELOW_LOT',
      detail: `预算仅够 0 股，不足一手（${this.lotSize}）`,
    });
  }
}
