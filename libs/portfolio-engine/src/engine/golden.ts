/**
 * 黄金文件回放（REQ-ISO-04 / Batch S2-F 0 厘回归门禁）。
 *
 * 场景输入 = (信号序列 + Bar 巡检序列)；底层完全由 `PortfolioEngine`
 * （`PassThroughEventOptimizer` + `AllInSingleAssetSizer` + `MultiAssetBroker` +
 * 整数厘 `PortfolioLedger`）驱动，输出规范化决策投影及逐笔真实成交明细。
 */
import type {
  AttributedSignal,
  KernelSignal,
  MacroRegimeSnapshot,
  SignalContributor,
  TradeInstruction,
  TradeRejection,
} from '@app/strategy';
import type {
  BrokerFillRecord,
  BrokerRejectionRecord,
} from '../broker/broker.types';
import {
  encodeStrategySecurityKey,
  type PortfolioLedgerSnapshot,
  type StrategyId,
} from '../contracts/types';
import { PortfolioSignalGroupSession } from './signal-group-session';

/* ───────────────────────── 场景 DSL ───────────────────────── */

export interface GoldenSignalSpec {
  readonly key: string;
  readonly signalKind: 'entry' | 'exit';
  readonly signalType: string;
  readonly triggerPrice: number;
  readonly definitionId?: number;
  readonly period?: number;
  readonly strategyName?: string;
  readonly periodLabel?: string;
}

export interface GoldenGroupEvent {
  readonly kind: 'group';
  readonly tradingDay: string;
  readonly effectiveTime: string;
  readonly signals: readonly GoldenSignalSpec[];
  readonly macroRegime?: MacroRegimeSnapshot;
}

export interface GoldenSurveilEvent {
  readonly kind: 'surveil';
  readonly timestamp: string;
  readonly close: number;
  readonly macroRegime?: MacroRegimeSnapshot;
}

export type GoldenEvent = GoldenGroupEvent | GoldenSurveilEvent;

export interface GoldenScenario {
  readonly name: string;
  readonly securityCode: string;
  /** 种子资金（整数厘，字符串序列化） */
  readonly seedCapitalLi: string;
  readonly events: readonly GoldenEvent[];
}

/* ───────────────────────── 序列化投影 ───────────────────────── */

export interface SerializedContributor {
  readonly idempotencyKey: string;
  readonly signalType: string;
  readonly strategyName: string;
  readonly periodLabel: string;
}

export interface SerializedInstruction {
  readonly instructionId: string;
  readonly idempotencyKey: string;
  readonly action: string;
  readonly quantity: number;
  readonly referencePrice: number;
  readonly estimatedValueLi: string;
  readonly reason: string;
  readonly contributors?: readonly SerializedContributor[];
}

export interface SerializedRejection {
  readonly idempotencyKey: string;
  readonly reason: string;
  readonly detail: string;
  readonly contributors?: readonly SerializedContributor[];
}

export interface SerializedPosition {
  readonly securityCode: string;
  readonly holdingQuantity: number;
  readonly costPriceLi: string;
  readonly currentPriceLi: string;
  readonly realizedPnlLi: string;
  readonly entryTime: string | null;
}

export interface SerializedAccount {
  readonly cashLi: string;
  readonly tradingDay: string;
  readonly positions: readonly SerializedPosition[];
}

export interface SerializedLogEntry {
  readonly event: string;
  readonly instructions: readonly SerializedInstruction[];
  readonly rejections: readonly SerializedRejection[];
  readonly accountAfter?: SerializedAccount;
}

export interface GoldenReplayDetailedResult {
  readonly log: readonly SerializedLogEntry[];
  readonly fills: readonly BrokerFillRecord[];
  readonly brokerRejections: readonly BrokerRejectionRecord[];
  readonly finalLedgerSnapshot: PortfolioLedgerSnapshot;
}

function serializeContributor(c: SignalContributor): SerializedContributor {
  return {
    idempotencyKey: c.idempotencyKey,
    signalType: c.signalType,
    strategyName: c.attribution.strategyName,
    periodLabel: c.attribution.periodLabel,
  };
}

function serializeInstruction(i: TradeInstruction): SerializedInstruction {
  return {
    instructionId: i.instructionId,
    idempotencyKey: i.idempotencyKey,
    action: i.action,
    quantity: i.quantity,
    referencePrice: i.referencePrice,
    estimatedValueLi: i.estimatedValueLi.toString(),
    reason: i.reason,
    ...(i.contributors && i.contributors.length > 1
      ? { contributors: i.contributors.map(serializeContributor) }
      : {}),
  };
}

function serializeRejection(r: TradeRejection): SerializedRejection {
  return {
    idempotencyKey: r.idempotencyKey,
    reason: r.reason,
    detail: r.detail,
    ...(r.contributors && r.contributors.length > 1
      ? { contributors: r.contributors.map(serializeContributor) }
      : {}),
  };
}

export function serializeLedgerSnapshot(
  snapshot: PortfolioLedgerSnapshot,
  tradingDay: string,
  strategyId: StrategyId,
): SerializedAccount {
  const positions: SerializedPosition[] = [];
  for (const [securityCode, physical] of snapshot.physicalPositions) {
    if (physical.totalShares <= 0) {
      continue;
    }
    const logical = snapshot.logicalPositions.get(
      encodeStrategySecurityKey({ strategyId, securityCode }),
    );
    positions.push({
      securityCode,
      holdingQuantity: physical.totalShares,
      costPriceLi: physical.actualAvgCostLi.toString(),
      currentPriceLi: physical.lastPriceLi.toString(),
      realizedPnlLi: physical.realizedPnlLi.toString(),
      entryTime: logical?.openedAt ? logical.openedAt.toISOString() : null,
    });
  }

  return {
    cashLi: snapshot.totalPhysicalCashLi.toString(),
    tradingDay,
    positions,
  };
}

/* ───────────────────────── 回放运行器 ───────────────────────── */

const DEFAULT_GOLDEN_DEFINITION_ID = 1;
const DEFAULT_GOLDEN_STRATEGY = 'golden';
const DEFAULT_GOLDEN_PERIOD_LABEL = '30m';

function buildSignal(spec: GoldenSignalSpec, signalTime: Date): KernelSignal {
  return {
    definitionId: spec.definitionId ?? DEFAULT_GOLDEN_DEFINITION_ID,
    versionId: 1,
    signalKind: spec.signalKind,
    ...(spec.period !== undefined ? { triggerPeriod: spec.period } : {}),
    signalTime,
    triggerPrice: spec.triggerPrice,
    pivotTime: null,
    pivotPrice: null,
    signalType: spec.signalType,
    decisionTrace: {},
    contextSnapshot: {},
    ruleSnapshot: {},
  };
}

function buildAttributed(
  spec: GoldenSignalSpec,
  signalTime: Date,
): AttributedSignal {
  return {
    idempotencyKey: spec.key,
    signal: buildSignal(spec, signalTime),
    attribution: {
      strategyName: spec.strategyName ?? DEFAULT_GOLDEN_STRATEGY,
      periodLabel: spec.periodLabel ?? DEFAULT_GOLDEN_PERIOD_LABEL,
      traceChain: null,
    },
  };
}

/**
 * 基于 `PortfolioEngine` 回放完整黄金场景并返回规范化决策日志与底层成交明细。
 */
export async function runGoldenScenarioDetailed(
  scenario: GoldenScenario,
): Promise<GoldenReplayDetailedResult> {
  const session = new PortfolioSignalGroupSession({
    strategyId: DEFAULT_GOLDEN_STRATEGY,
    seedCapitalLi: BigInt(scenario.seedCapitalLi),
  });

  const log: SerializedLogEntry[] = [];
  for (const event of scenario.events) {
    if (event.kind === 'group') {
      const effectiveTime = new Date(event.effectiveTime);
      const signals = event.signals.map((s) =>
        buildAttributed(s, effectiveTime),
      );
      const decision = await session.decideGroup({
        securityCode: scenario.securityCode,
        effectiveTime,
        tradingDay: event.tradingDay,
        signals,
        ...(event.macroRegime !== undefined
          ? { macroRegime: event.macroRegime }
          : {}),
      });
      log.push({
        event: `group@${event.effectiveTime}`,
        instructions: decision.instructions.map(serializeInstruction),
        rejections: decision.rejections.map(serializeRejection),
        accountAfter: serializeLedgerSnapshot(
          decision.ledgerSnapshot,
          event.tradingDay,
          session.strategyId,
        ),
      });
    } else {
      const instructions = session.surveilBar({
        securityCode: scenario.securityCode,
        timestamp: new Date(event.timestamp),
        close: event.close,
        ...(event.macroRegime !== undefined
          ? { macroRegime: event.macroRegime }
          : {}),
      });
      log.push({
        event: `surveil@${event.timestamp}@${event.close}`,
        instructions: instructions.map(serializeInstruction),
        rejections: [],
      });
    }
  }

  return {
    log,
    fills: session.engine.getFills(),
    brokerRejections: session.engine.getRejections(),
    finalLedgerSnapshot: session.ledger.snapshot(),
  };
}

/**
 * 黄金场景回放快捷入口：仅返回规范化决策投影日志。
 */
export async function runGoldenScenario(
  scenario: GoldenScenario,
): Promise<readonly SerializedLogEntry[]> {
  const detailed = await runGoldenScenarioDetailed(scenario);
  return detailed.log;
}
