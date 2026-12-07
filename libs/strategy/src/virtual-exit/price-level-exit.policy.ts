import type { StrategyBar } from '@app/market-data';
import { formatShanghaiDateString } from '@app/timezone';
import { SIGNAL_KINDS } from '../strategy.constants';
import type { KernelSignal, SignalChannelRef } from '../kernel/kernel.types';
import {
  PRICE_LEVEL_RULE_KINDS,
  type PriceLevelVirtualExitRule,
  type VirtualExitChannelSpec,
  type VirtualExitPolicyPort,
  type VirtualExitProposal,
  type VirtualExitRule,
  type VirtualExitRuleBinding,
} from './virtual-exit.port';

export type VirtualExitExecutionMode = 'assumed_close' | 'next_bar_open';

export interface PriceLevelRuleEvaluationSnapshot {
  readonly entryPrice: number;
  readonly peakPrice: number;
  readonly barsHeld: number;
}

export interface PriceLevelRuleHit {
  readonly reason: string;
  readonly evidence: Readonly<Record<string, unknown>>;
}

/**
 * 价格/时间型单条规则纯数学求值（供 `PriceLevelExitPolicy` 与 `[4] PriceLevelPositionExitPlugin` 共享）。
 */
export function evaluatePriceLevelRuleSnapshot(
  rule: PriceLevelVirtualExitRule,
  snapshot: PriceLevelRuleEvaluationSnapshot,
  closePrice: number,
): PriceLevelRuleHit | null {
  if (
    !Number.isFinite(snapshot.entryPrice) ||
    snapshot.entryPrice <= 0 ||
    !Number.isFinite(snapshot.peakPrice) ||
    snapshot.peakPrice <= 0 ||
    !Number.isFinite(closePrice) ||
    closePrice <= 0
  ) {
    return null;
  }
  const gainRatio = (closePrice - snapshot.entryPrice) / snapshot.entryPrice;
  if (!Number.isFinite(gainRatio)) {
    return null;
  }
  switch (rule.kind) {
    case PRICE_LEVEL_RULE_KINDS.STOP: {
      if (!Number.isFinite(rule.lossRatio)) return null;
      const stopPrice = snapshot.entryPrice * (1 + rule.lossRatio);
      if (!Number.isFinite(stopPrice) || closePrice >= stopPrice) return null;
      return {
        reason: `价格防守止损：收盘 ${closePrice} 跌破成本 ${snapshot.entryPrice} × (1 + ${rule.lossRatio})`,
        evidence: {
          close: closePrice,
          entryPrice: snapshot.entryPrice,
          lossRatio: rule.lossRatio,
          pnlRatio: gainRatio,
        },
      };
    }
    case PRICE_LEVEL_RULE_KINDS.BREAKEVEN: {
      if (!Number.isFinite(rule.activationGain)) return null;
      const peakGain =
        (snapshot.peakPrice - snapshot.entryPrice) / snapshot.entryPrice;
      if (!Number.isFinite(peakGain) || peakGain < rule.activationGain) {
        return null;
      }
      if (closePrice >= snapshot.entryPrice) return null;
      return {
        reason: `保本离场：峰值浮盈 ${(peakGain * 100).toFixed(2)}% 后收盘跌破成本 ${snapshot.entryPrice}`,
        evidence: {
          close: closePrice,
          entryPrice: snapshot.entryPrice,
          peakPrice: snapshot.peakPrice,
          peakGainRatio: peakGain,
        },
      };
    }
    case PRICE_LEVEL_RULE_KINDS.TRAILING: {
      if (
        !Number.isFinite(rule.activationGain) ||
        !Number.isFinite(rule.drawdownRatio) ||
        rule.drawdownRatio < 0 ||
        rule.drawdownRatio >= 1
      ) {
        return null;
      }
      const peakGain =
        (snapshot.peakPrice - snapshot.entryPrice) / snapshot.entryPrice;
      if (!Number.isFinite(peakGain) || peakGain < rule.activationGain) {
        return null;
      }
      const trailingFloor = snapshot.peakPrice * (1 - rule.drawdownRatio);
      if (!Number.isFinite(trailingFloor) || closePrice >= trailingFloor) {
        return null;
      }
      return {
        reason: `移动止盈：峰值 ${snapshot.peakPrice} 回撤超 ${(rule.drawdownRatio * 100).toFixed(2)}%（收盘 ${closePrice}）`,
        evidence: {
          close: closePrice,
          entryPrice: snapshot.entryPrice,
          peakPrice: snapshot.peakPrice,
          drawdownRatio: rule.drawdownRatio,
        },
      };
    }
    case PRICE_LEVEL_RULE_KINDS.TIME_EXPIRED: {
      if (!Number.isFinite(rule.maxHoldingBars) || rule.maxHoldingBars <= 0) {
        return null;
      }
      if (snapshot.barsHeld < rule.maxHoldingBars) return null;
      return {
        reason: `持仓超时：已持有 ${snapshot.barsHeld} 根确认 Bar（上限 ${rule.maxHoldingBars}）`,
        evidence: {
          close: closePrice,
          barsHeld: snapshot.barsHeld,
          maxHoldingBars: rule.maxHoldingBars,
        },
      };
    }
    default:
      return null;
  }
}

export interface PriceLevelExitPolicyOptions {
  /** 成交口径：assumed_close（默认，发令当根收盘）| next_bar_open（次根开盘） */
  readonly executionMode?: VirtualExitExecutionMode;
  /** 是否严格按自然日 T+1 冻结建仓当日卖出（next_bar_open 默认 true） */
  readonly enforceT1?: boolean;
  /** 监控周期提示（透传给外部策略；公共价格规则按主周期计数） */
  readonly surveillancePeriods?: readonly number[];
}

const DAILY_PERIOD = 1440;
const EXECUTION_MODE_ASSUMED_CLOSE: VirtualExitExecutionMode = 'assumed_close';
const EXECUTION_MODE_NEXT_BAR_OPEN: VirtualExitExecutionMode = 'next_bar_open';

/**
 * 价格/时间型虚拟出场规则种类（本求值器可解释的子集）。
 *
 * 扩展/自定义结构型规则依赖外部上下文或形态证据，由外部 `VirtualExitPolicyPort`
 * 实现求值——configure 时通道内若只含外部规则则整通道跳过（非本求值器职责面）。
 */
const PRICE_LEVEL_KINDS: ReadonlySet<string> = new Set(
  Object.values(PRICE_LEVEL_RULE_KINDS),
);

/** 通道虚拟批次（单批次，A 股全进全出语义，与执行引擎 AllIn 一致）。 */
interface VirtualLot {
  /** 成本基准 = 入场信号 triggerPrice（确认 Bar 收盘价） */
  readonly entryPrice: number;
  readonly entryTime: Date;
  /** 上海交易日历下的建仓成交日（assumed_close 为信号日；next_bar_open 为首根撮合 Bar 交易日） */
  fillDay?: string;
  /** 持有期内确认 Bar 计数（含入场当根之后推进的 bar） */
  barsHeld: number;
  /** 持有期内最高 close（trailing 峰值基准） */
  peakPrice: number;
}

function isPriceLevelRule(
  rule: VirtualExitRule,
): rule is PriceLevelVirtualExitRule {
  return PRICE_LEVEL_KINDS.has(rule.kind);
}

function channelKey(channel: SignalChannelRef): string {
  return `${channel.definitionId}:${channel.versionId}:${channel.period}`;
}

/**
 * 公共域价格型虚拟出场求值器（插件决定规则、内核只透传、引擎只撮合的
 * 信号侧落地件，2026-11-25 hardStop 归属拍板后取代引擎 hardStop RiskRule）。
 *
 * - 虚拟持仓从内核信号流自推导（ENTRY 开批 / EXIT 平批，单批次全进全出），
 *   内核与引擎均不感知持仓细节；
 * - per-bar 收盘求值：触发 → 产出 VirtualExitProposal（内核转换为与真实
 *   信号同构的 exit 信号，进入引擎 decide 走组内先出后进与 Next-Bar 撮合）；
 * - 触发即平批（首条终局规则生效），防止同一持仓重复出场。
 */
export class PriceLevelExitPolicy implements VirtualExitPolicyPort {
  private readonly specs = new Map<
    string,
    {
      channel: SignalChannelRef;
      bindings: readonly VirtualExitRuleBinding<PriceLevelVirtualExitRule>[];
    }
  >();
  private readonly lots = new Map<string, VirtualLot>();
  private readonly executionMode: VirtualExitExecutionMode;
  private readonly enforceT1: boolean;

  constructor(options?: PriceLevelExitPolicyOptions) {
    this.executionMode = options?.executionMode ?? EXECUTION_MODE_ASSUMED_CLOSE;
    this.enforceT1 =
      options?.enforceT1 ?? this.executionMode === EXECUTION_MODE_NEXT_BAR_OPEN;
  }

  public configure(specs: readonly VirtualExitChannelSpec[]): void {
    this.specs.clear();
    this.lots.clear();
    for (const spec of specs) {
      const bindings = spec.bindings.filter(
        (b): b is VirtualExitRuleBinding<PriceLevelVirtualExitRule> =>
          isPriceLevelRule(b.rule),
      );
      if (bindings.length === 0) continue;
      this.specs.set(channelKey(spec.channel), {
        channel: spec.channel,
        bindings,
      });
    }
  }

  public onSignal(signal: KernelSignal): void {
    const channel = signal.channel;
    if (!channel) return;
    const key = channelKey(channel);
    if (signal.signalKind === SIGNAL_KINDS.ENTRY) {
      if (
        !Number.isFinite(signal.triggerPrice) ||
        signal.triggerPrice <= 0 ||
        !(signal.signalTime instanceof Date) ||
        !Number.isFinite(signal.signalTime.getTime())
      ) {
        return;
      }
      if (!this.lots.has(key)) {
        this.lots.set(key, {
          entryPrice: signal.triggerPrice,
          entryTime: signal.signalTime,
          ...(this.executionMode === EXECUTION_MODE_ASSUMED_CLOSE
            ? { fillDay: formatShanghaiDateString(signal.signalTime) }
            : {}),
          barsHeld: 0,
          peakPrice: signal.triggerPrice,
        });
      }
      return;
    }
    // EXIT（真实出场或虚拟出场信号回流）→ 平批
    this.lots.delete(key);
  }

  public onExternalExit(proposal: VirtualExitProposal): void {
    this.lots.delete(channelKey(proposal.channel));
  }

  public onBar(
    bar: StrategyBar,
    period: number,
  ): readonly VirtualExitProposal[] {
    if (this.specs.size === 0 || this.lots.size === 0) {
      return [];
    }
    const barTs = bar.timestamp.getTime();
    if (!Number.isFinite(barTs)) {
      return [];
    }
    const barDay = formatShanghaiDateString(bar.timestamp);

    if (this.executionMode === EXECUTION_MODE_NEXT_BAR_OPEN) {
      for (const [key, lot] of this.lots) {
        if (lot.fillDay !== undefined) continue;
        const spec = this.specs.get(key);
        const sigTs = lot.entryTime.getTime();
        const sigDay = formatShanghaiDateString(lot.entryTime);
        const unlockedAsFillBar =
          spec?.channel.period === DAILY_PERIOD
            ? barDay > sigDay
            : Number.isFinite(sigTs) && barTs > sigTs;
        if (unlockedAsFillBar) {
          lot.fillDay = barDay;
        }
      }
    }

    const proposals: VirtualExitProposal[] = [];
    for (const [key, spec] of this.specs) {
      if (spec.channel.period !== period) continue;
      const lot = this.lots.get(key);
      if (!lot) continue;
      const entryTs = lot.entryTime.getTime();
      // 严禁在建仓信号同一根 Bar 上立即计持仓天数或触发出场
      if (!Number.isFinite(entryTs) || barTs <= entryTs) continue;
      lot.barsHeld += 1;
      this.updateLotWatermark(lot, bar.close);
      if (this.enforceT1 && (!lot.fillDay || barDay <= lot.fillDay)) {
        // A 股 T+1 冻结期：禁止触发出场，且绝不可提前清位导致孤儿仓位
        continue;
      }
      const proposal = this.evaluateBindings(spec, lot, bar);
      if (proposal) {
        // 触发即平批：出场信号回流 onSignal 前先本地清位，防重复
        this.lots.delete(key);
        proposals.push(proposal);
      }
    }
    return proposals;
  }

  private updateLotWatermark(lot: VirtualLot, closePrice: number): void {
    if (!Number.isFinite(closePrice) || closePrice <= 0) {
      return;
    }
    if (!Number.isFinite(lot.peakPrice) || closePrice > lot.peakPrice) {
      lot.peakPrice = closePrice;
    }
  }

  private evaluateBindings(
    spec: {
      channel: SignalChannelRef;
      bindings: readonly VirtualExitRuleBinding<PriceLevelVirtualExitRule>[];
    },
    lot: VirtualLot,
    bar: StrategyBar,
  ): VirtualExitProposal | null {
    for (const { ownerPluginId, rule } of spec.bindings) {
      const hit = this.evaluateRule(
        spec.channel,
        ownerPluginId,
        rule,
        lot,
        bar,
      );
      if (hit) return hit;
    }
    return null;
  }

  private evaluateRule(
    channel: SignalChannelRef,
    ownerPluginId: string,
    rule: PriceLevelVirtualExitRule,
    lot: VirtualLot,
    bar: StrategyBar,
  ): VirtualExitProposal | null {
    const hit = evaluatePriceLevelRuleSnapshot(rule, lot, bar.close);
    if (!hit) {
      return null;
    }
    return this.proposal(
      channel,
      ownerPluginId,
      rule,
      hit.reason,
      hit.evidence,
    );
  }

  private proposal(
    channel: SignalChannelRef,
    ownerPluginId: string,
    rule: PriceLevelVirtualExitRule,
    reason: string,
    evidence: Record<string, unknown>,
  ): VirtualExitProposal {
    return {
      channel,
      ownerPluginId,
      ruleId: `${ownerPluginId}:${rule.kind}:${rule.id ?? 'default'}`,
      exitKind: rule.kind,
      reason,
      badgeText: `防守出场·${rule.kind}`,
      evidence,
    };
  }
}
