import {
  evaluatePriceLevelRuleSnapshot,
  liToYuan,
  MarketRiskRegime,
  PRICE_LEVEL_RULE_KINDS,
  yuanToLi,
  type ExternalPortfolioExitPlugin,
  type Li,
  type MacroRegimeSnapshot,
  type PriceLevelVirtualExitRule,
  type VirtualExitRule,
} from '@app/strategy';
import { MACRO_REGIME_CONTEXT_KEY } from '../blackboard/tick-blackboard';
import type {
  MergedPositionExitState,
  PositionExitEvaluationInput,
  PositionExitEvaluationResult,
  PositionExitPlugin,
  PositionExitState,
  RiskLockoutRule,
  SecurityCode,
  StrategyId,
  TargetIntent,
} from '../contracts/types';
import { formatShanghaiTradingDay } from '../rebalancer/rebalancer-shared';

const PRICE_LEVEL_KINDS: ReadonlySet<string> = new Set(
  Object.values(PRICE_LEVEL_RULE_KINDS),
);

export function isPriceLevelExitRule(
  rule: VirtualExitRule,
): rule is PriceLevelVirtualExitRule {
  return PRICE_LEVEL_KINDS.has(rule.kind);
}

export interface PortfolioExitSignalEvent {
  readonly strategyId: StrategyId;
  readonly securityCode: SecurityCode;
  readonly signalTime: Date;
  readonly effectiveTime: Date;
  readonly triggerPrice: number;
  readonly originPluginId: string;
  readonly ruleId: string;
  readonly exitKind: string;
  readonly reason: string;
  readonly badgeText: string;
  readonly evidence?: Readonly<Record<string, unknown>>;
}

export interface PriceLevelPositionExitPluginOptions {
  readonly id?: string;
  readonly rules: readonly VirtualExitRule[];
  readonly executionMode?: 'same_bar_close' | 'next_bar_open' | 'assumed_close';
  readonly enforceT1?: boolean;
  readonly t0SecurityCodes?:
    | readonly SecurityCode[]
    | ReadonlySet<SecurityCode>;
  readonly lockoutRule?: RiskLockoutRule;
  readonly evaluationPeriod?: number;
  readonly onExitSignal?: (event: PortfolioExitSignalEvent) => void;
}

/**
 * `[4. 独立风控出场层]` 公共价格/时间型虚拟出场插件：
 *
 * - 只消费 `StrategyPositionView`（`openedAt`、`logicalShares`、`entryAnchors.signalAnchorPriceLi`）
 *   与 `PanelSlice` 当前 Bar，绝不读取实际成交成本或现金状态；
 * - 统一支持 `stop` / `breakeven` / `trailing` / `time_expired`；
 * - 遵循 A 股 T+1（`next_bar_open` 默认 `enforceT1 = true`，建仓自然日内不触发卖出）与
 *   单批次首触发防重放标记（`meta.exitEmitted`）。
 */
export class PriceLevelPositionExitPlugin implements PositionExitPlugin {
  readonly id: string;
  private readonly rules: readonly PriceLevelVirtualExitRule[];
  private readonly enforceT1: boolean;
  private readonly t0SecurityCodes: ReadonlySet<SecurityCode>;
  private readonly lockoutRule?: RiskLockoutRule;
  private readonly evaluationPeriod?: number;
  private readonly onExitSignal?: (event: PortfolioExitSignalEvent) => void;

  constructor(options: PriceLevelPositionExitPluginOptions) {
    this.id = options.id ?? 'plugin.exit.price_level';
    this.rules = options.rules.filter(isPriceLevelExitRule);
    const execMode = options.executionMode ?? 'same_bar_close';
    this.enforceT1 = options.enforceT1 ?? execMode === 'next_bar_open';
    this.t0SecurityCodes = new Set(options.t0SecurityCodes ?? []);
    this.lockoutRule = options.lockoutRule;
    this.evaluationPeriod = options.evaluationPeriod;
    this.onExitSignal = options.onExitSignal;
  }

  evaluateExit(
    input: PositionExitEvaluationInput,
  ): PositionExitEvaluationResult {
    const { slice, position, prevState } = input;
    if (
      this.rules.length === 0 ||
      position.lifecycleState !== 'OPENED' ||
      position.logicalShares <= 0
    ) {
      return {};
    }

    const bar = slice.barsBySecurity.get(position.securityCode);
    if (!bar || !Number.isFinite(bar.close) || bar.close <= 0) {
      return {};
    }
    const isPrimaryPeriod =
      this.evaluationPeriod === undefined ||
      bar.period === this.evaluationPeriod;

    const entryPriceLi = position.entryAnchors?.signalAnchorPriceLi;
    if (entryPriceLi === undefined || entryPriceLi <= 0n) {
      return prevState !== undefined ? { nextState: prevState } : {};
    }
    const entryPrice = liToYuan(entryPriceLi);
    if (!Number.isFinite(entryPrice) || entryPrice <= 0) {
      return prevState !== undefined ? { nextState: prevState } : {};
    }

    const prevMerged = prevState?.mode === 'MERGED' ? prevState : undefined;
    const prevPeakLi = prevMerged?.highestCloseSinceEntryLi;
    const closeLi = yuanToLi(bar.close);
    const nextPeakLi: Li =
      prevPeakLi !== undefined && prevPeakLi > closeLi ? prevPeakLi : closeLi;
    const peakPrice = Math.max(entryPrice, liToYuan(nextPeakLi));

    const prevBarsHeld =
      typeof prevMerged?.meta?.barsHeld === 'number' &&
      Number.isFinite(prevMerged.meta.barsHeld)
        ? prevMerged.meta.barsHeld
        : 0;

    const signalTimeIso =
      typeof position.entryAnchors?.custom?.signalTimeIso === 'string'
        ? position.entryAnchors.custom.signalTimeIso
        : undefined;
    const signalTimeMs = signalTimeIso ? Date.parse(signalTimeIso) : Number.NaN;
    const openedAtMs = position.openedAt?.getTime() ?? Number.NaN;
    const anchorMs = Number.isFinite(signalTimeMs) ? signalTimeMs : openedAtMs;
    const barMs = slice.effectiveTime.getTime();

    const isAfterEntry = !Number.isFinite(anchorMs) || barMs > anchorMs;
    const barsHeld =
      isPrimaryPeriod && isAfterEntry ? prevBarsHeld + 1 : prevBarsHeld;

    const alreadyEmitted = prevMerged?.meta?.exitEmitted === true;
    const nextBaseState: MergedPositionExitState = {
      mode: 'MERGED',
      highestCloseSinceEntryLi: nextPeakLi,
      ...(prevMerged?.currentStage !== undefined
        ? { currentStage: prevMerged.currentStage }
        : {}),
      ...(prevMerged?.unifiedStopPriceLi !== undefined
        ? { unifiedStopPriceLi: prevMerged.unifiedStopPriceLi }
        : {}),
      meta: {
        barsHeld,
        ...(position.openedAt
          ? { openedAtIso: position.openedAt.toISOString() }
          : {}),
        ...(alreadyEmitted ? { exitEmitted: true } : {}),
      },
    };

    if (!isAfterEntry) {
      return { nextState: nextBaseState };
    }

    const isT0Security =
      input.isT0Security === true ||
      this.t0SecurityCodes.has(position.securityCode);
    if (this.enforceT1 && !isT0Security && position.openedAt !== undefined) {
      const openedDay = formatShanghaiTradingDay(position.openedAt);
      const barDay = formatShanghaiTradingDay(slice.effectiveTime);
      if (barDay <= openedDay) {
        return { nextState: nextBaseState };
      }
    }

    for (const rule of this.rules) {
      if (
        !isPrimaryPeriod &&
        rule.kind === PRICE_LEVEL_RULE_KINDS.TIME_EXPIRED
      ) {
        continue;
      }
      const hit = evaluatePriceLevelRuleSnapshot(
        rule,
        {
          entryPrice,
          peakPrice,
          barsHeld,
        },
        bar.close,
      );
      if (!hit) {
        continue;
      }

      if (!alreadyEmitted) {
        this.onExitSignal?.({
          strategyId: position.strategyId,
          securityCode: position.securityCode,
          signalTime: bar.timestamp,
          effectiveTime: slice.effectiveTime,
          triggerPrice: bar.close,
          originPluginId: this.id,
          ruleId: `${this.id}:${rule.kind}:${rule.id ?? 'default'}`,
          exitKind: rule.kind,
          reason: hit.reason,
          badgeText: `防守出场·${rule.kind}`,
          evidence: hit.evidence,
        });
      }

      const overrideIntent: TargetIntent = Object.freeze({
        strategyId: position.strategyId,
        securityCode: position.securityCode,
        effectiveTime: new Date(slice.effectiveTime.getTime()),
        source: 'RISK_EXIT',
        mode: 'EVENT',
        targetWeight: 0,
        priorityScore: 1_000_000,
        urgentRiskCut: true,
        originPluginId: this.id,
        reason: 'VIRTUAL_EXIT',
      });

      return {
        nextState: {
          ...nextBaseState,
          meta: {
            ...nextBaseState.meta,
            exitEmitted: true,
          },
        },
        overrideIntent,
        ...(this.lockoutRule !== undefined
          ? { lockoutRule: this.lockoutRule }
          : {}),
      };
    }

    return { nextState: nextBaseState };
  }
}

export interface MacroRegimeRiskExitPluginOptions {
  readonly id?: string;
  readonly macroRegime?: MacroRegimeSnapshot;
  /** 是否在 `isLiquidityFrozen === true` 时同样触发强平，默认 `true`。 */
  readonly triggerOnLiquidityFreeze?: boolean;
  readonly lockoutRule?: RiskLockoutRule;
  readonly onExitSignal?: (event: PortfolioExitSignalEvent) => void;
}

/**
 * `[4. 独立风控出场层]` 宏观压力机制防线（如 `SYSTEMIC_CRUNCH` / `isLiquidityFrozen`）：
 * 无状态透传 `prevState`，不破坏前序出场插件的状态机。
 */
export class MacroRegimeRiskExitPlugin implements PositionExitPlugin {
  readonly id: string;
  private readonly macroRegime?: MacroRegimeSnapshot;
  private readonly triggerOnLiquidityFreeze: boolean;
  private readonly lockoutRule?: RiskLockoutRule;
  private readonly onExitSignal?: (event: PortfolioExitSignalEvent) => void;
  private readonly emittedKeys = new Set<string>();

  constructor(options: MacroRegimeRiskExitPluginOptions = {}) {
    this.id = options.id ?? 'plugin.exit.macro_regime';
    this.macroRegime = options.macroRegime;
    this.triggerOnLiquidityFreeze = options.triggerOnLiquidityFreeze !== false;
    this.lockoutRule = options.lockoutRule;
    this.onExitSignal = options.onExitSignal;
  }

  evaluateExit(
    input: PositionExitEvaluationInput,
  ): PositionExitEvaluationResult {
    const { slice, position, prevState } = input;
    const effectiveMacroRegime =
      slice.blackboard.get(MACRO_REGIME_CONTEXT_KEY) ?? this.macroRegime;
    const triggered =
      effectiveMacroRegime?.regime === MarketRiskRegime.SYSTEMIC_CRUNCH ||
      (this.triggerOnLiquidityFreeze &&
        effectiveMacroRegime?.isLiquidityFrozen === true);
    if (
      !triggered ||
      position.lifecycleState !== 'OPENED' ||
      position.logicalShares <= 0
    ) {
      return prevState !== undefined ? { nextState: prevState } : {};
    }

    const bar = slice.barsBySecurity.get(position.securityCode);
    const reason =
      effectiveMacroRegime?.regime === MarketRiskRegime.SYSTEMIC_CRUNCH
        ? 'SYSTEMIC_CRUNCH'
        : 'LIQUIDITY_FROZEN';

    const dedupeKey = `${position.strategyId}:${position.securityCode}:${position.openedAt?.getTime() ?? 0}:${reason}`;
    if (bar && !this.emittedKeys.has(dedupeKey)) {
      this.emittedKeys.add(dedupeKey);
      this.onExitSignal?.({
        strategyId: position.strategyId,
        securityCode: position.securityCode,
        signalTime: bar.timestamp,
        effectiveTime: slice.effectiveTime,
        triggerPrice: bar.close,
        originPluginId: this.id,
        ruleId: `${this.id}:${reason}`,
        exitKind: reason.toLowerCase(),
        reason: `宏观危机强平：${reason}`,
        badgeText: `风控清仓·${reason}`,
      });
    }

    return {
      ...(prevState !== undefined ? { nextState: prevState } : {}),
      overrideIntent: Object.freeze({
        strategyId: position.strategyId,
        securityCode: position.securityCode,
        effectiveTime: new Date(slice.effectiveTime.getTime()),
        source: 'RISK_EXIT',
        mode: 'EVENT',
        targetWeight: 0,
        priorityScore: 2_000_000,
        urgentRiskCut: true,
        originPluginId: this.id,
        reason,
      }),
      ...(this.lockoutRule !== undefined
        ? { lockoutRule: this.lockoutRule }
        : {}),
    };
  }
}

export interface CompositePortfolioExitPluginOptions {
  readonly id?: string;
  readonly externalPlugin?: ExternalPortfolioExitPlugin | null;
  readonly priceLevelPlugin?: PriceLevelPositionExitPlugin;
  readonly macroPlugin?: MacroRegimeRiskExitPlugin;
  readonly onExitSignal?: (event: PortfolioExitSignalEvent) => void;
}

/**
 * 组合多个 `[4]` 出场插件并隔离外部 `MULTI_LOT` 状态与公共 `MERGED` 状态：
 * - 先执行 `macroPlugin`（无状态）；
 * - 若有 `externalPlugin` 则由其独占引擎 `ExitStateStore`（保留 `MULTI_LOT` 语义）；
 * - 公共 `priceLevelPlugin` 使用自身隔离的状态映射兜底未命中规则，防止双插件相互覆写 `prevState`。
 */
export class CompositePortfolioExitPlugin implements PositionExitPlugin {
  readonly id: string;
  private readonly externalPlugin?: ExternalPortfolioExitPlugin;
  private readonly priceLevelPlugin?: PriceLevelPositionExitPlugin;
  private readonly macroPlugin?: MacroRegimeRiskExitPlugin;
  private readonly onExitSignal?: (event: PortfolioExitSignalEvent) => void;
  private readonly priceStates = new Map<
    string,
    { readonly openedAtMs: number; state?: PositionExitState }
  >();
  private readonly externalEmittedKeys = new Set<string>();

  constructor(options: CompositePortfolioExitPluginOptions) {
    this.id = options.id ?? 'plugin.exit.composite';
    this.externalPlugin = options.externalPlugin ?? undefined;
    this.priceLevelPlugin = options.priceLevelPlugin;
    this.macroPlugin = options.macroPlugin;
    this.onExitSignal = options.onExitSignal;
  }

  onPrewarmBar(
    strategyId: StrategyId,
    securityCode: SecurityCode,
    bar: unknown,
    period: number,
  ): void {
    this.externalPlugin?.onPrewarmBar?.(strategyId, securityCode, bar, period);
  }

  evaluateExit(
    input: PositionExitEvaluationInput,
  ): PositionExitEvaluationResult {
    const { slice, position, prevState } = input;
    if (this.macroPlugin) {
      const macroRes = this.macroPlugin.evaluateExit(input);
      if (macroRes.overrideIntent !== undefined) {
        return macroRes;
      }
    }

    let nextState: PositionExitState | undefined = prevState;

    if (this.externalPlugin) {
      const extRaw = this.externalPlugin.evaluateExit(input) as
        | PositionExitEvaluationResult
        | undefined;
      if (extRaw && extRaw.nextState !== undefined) {
        nextState = extRaw.nextState;
      }
      if (extRaw?.overrideIntent !== undefined) {
        const bar = slice.barsBySecurity.get(position.securityCode);
        const openedAtMs = position.openedAt?.getTime() ?? 0;
        const dedupeKey = `${position.strategyId}:${position.securityCode}:${openedAtMs}:external`;
        if (bar && !this.externalEmittedKeys.has(dedupeKey)) {
          this.externalEmittedKeys.add(dedupeKey);
          this.onExitSignal?.({
            strategyId: position.strategyId,
            securityCode: position.securityCode,
            signalTime: bar.timestamp,
            effectiveTime: slice.effectiveTime,
            triggerPrice: bar.close,
            originPluginId:
              extRaw.overrideIntent.originPluginId ?? this.externalPlugin.id,
            ruleId: extRaw.overrideIntent.reason ?? 'external_virtual_exit',
            exitKind: 'external_virtual_exit',
            reason: extRaw.overrideIntent.reason ?? 'VIRTUAL_EXIT',
            badgeText: '防守出场',
          });
        }
        return {
          ...(nextState !== undefined ? { nextState } : {}),
          overrideIntent: extRaw.overrideIntent,
          ...(extRaw.lockoutRule !== undefined
            ? { lockoutRule: extRaw.lockoutRule }
            : {}),
        };
      }
    }

    if (this.priceLevelPlugin) {
      const openedAtMs = position.openedAt?.getTime() ?? 0;
      const stateKey = `${position.strategyId}\u0000${position.securityCode}`;
      const existing = this.priceStates.get(stateKey);
      const prevPriceState =
        existing && existing.openedAtMs === openedAtMs
          ? existing.state
          : undefined;
      const priceRes = this.priceLevelPlugin.evaluateExit({
        slice,
        position,
        ...(prevPriceState !== undefined ? { prevState: prevPriceState } : {}),
        ...(input.isT0Security === true ? { isT0Security: true } : {}),
      });
      this.priceStates.set(stateKey, {
        openedAtMs,
        state: priceRes.nextState,
      });

      if (priceRes.overrideIntent !== undefined) {
        return {
          ...(nextState !== undefined
            ? { nextState }
            : priceRes.nextState !== undefined
              ? { nextState: priceRes.nextState }
              : {}),
          overrideIntent: priceRes.overrideIntent,
          ...(priceRes.lockoutRule !== undefined
            ? { lockoutRule: priceRes.lockoutRule }
            : {}),
        };
      }
      if (!this.externalPlugin && priceRes.nextState !== undefined) {
        nextState = priceRes.nextState;
      }
    }

    return nextState !== undefined ? { nextState } : {};
  }
}
