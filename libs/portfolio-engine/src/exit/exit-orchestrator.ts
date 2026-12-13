import {
  assertValidSecurityCode,
  assertValidStrategyId,
  type ExitStateStore,
  type PanelSlice,
  type PositionExitPlugin,
  type PositionExitState,
  type RiskLockoutRegistry,
  type RiskLockoutRule,
  type StrategyPositionView,
  type TargetIntent,
} from '../contracts/types';
import { createEntryAnchorEnvelope } from '../envelope/entry-anchor-envelope';
import { InvalidExitStateError } from '../portfolio-engine.errors';
import { validateAndFreezePositionExitState } from './exit-state-store';

export interface EvaluatePositionExitsInput {
  readonly slice: PanelSlice;
  readonly position: StrategyPositionView;
  readonly plugins: readonly PositionExitPlugin[];
  readonly prevState?: PositionExitState;
  readonly isT0Security?: boolean;
}

export interface EvaluatePositionExitsResult {
  readonly nextState?: PositionExitState;
  readonly overrideIntent?: TargetIntent;
  readonly lockoutRule?: RiskLockoutRule;
  readonly lockoutRules: readonly RiskLockoutRule[];
}

export interface ApplyPositionExitsInput {
  readonly slice: PanelSlice;
  readonly position: StrategyPositionView;
  readonly plugins: readonly PositionExitPlugin[];
  readonly exitStateStore: ExitStateStore;
  readonly lockoutRegistry?: RiskLockoutRegistry;
  readonly isT0Security?: boolean;
}

const FORBIDDEN_POSITION_FIELDS = [
  'actualAvgCostLi',
  'accumulatedBuyFeesLi',
  'realizedPnlLi',
  'totalPhysicalCashLi',
  'availableCashLi',
  'cashLi',
] as const;

function freezePositionView(
  position: StrategyPositionView,
): StrategyPositionView {
  if (!position || typeof position !== 'object') {
    throw new InvalidExitStateError(
      'StrategyPositionView must be a non-null object',
    );
  }
  assertValidStrategyId(position.strategyId);
  assertValidSecurityCode(position.securityCode);

  const rawRecord = position as unknown as Record<string, unknown>;
  for (const forbidden of FORBIDDEN_POSITION_FIELDS) {
    if (forbidden in rawRecord && rawRecord[forbidden] !== undefined) {
      throw new InvalidExitStateError(
        `StrategyPositionView must not expose ${forbidden}`,
      );
    }
  }

  const anchors =
    position.entryAnchors !== undefined
      ? createEntryAnchorEnvelope(position.entryAnchors)
      : undefined;

  let frozenOpenedAt: Date | undefined;
  if (position.openedAt !== undefined) {
    if (
      !(position.openedAt instanceof Date) ||
      Number.isNaN(position.openedAt.getTime())
    ) {
      throw new InvalidExitStateError(
        'StrategyPositionView.openedAt must be a valid Date',
      );
    }
    frozenOpenedAt = Object.freeze(new Date(position.openedAt.getTime()));
  }

  return Object.freeze({
    strategyId: position.strategyId,
    securityCode: position.securityCode,
    lifecycleState: position.lifecycleState,
    logicalShares: position.logicalShares,
    ...(anchors !== undefined ? { entryAnchors: anchors } : {}),
    ...(frozenOpenedAt !== undefined ? { openedAt: frozenOpenedAt } : {}),
  });
}

function validateOverrideIntent(
  intent: TargetIntent,
  position: StrategyPositionView,
  pluginId: string,
): TargetIntent {
  if (!intent || typeof intent !== 'object') {
    throw new InvalidExitStateError(
      `Exit plugin ${pluginId} returned non-object overrideIntent`,
    );
  }
  if (intent.strategyId !== position.strategyId) {
    throw new InvalidExitStateError(
      `Exit plugin ${pluginId} overrideIntent strategyId mismatch: expected ${position.strategyId}, got ${intent.strategyId}`,
    );
  }
  if (intent.securityCode !== position.securityCode) {
    throw new InvalidExitStateError(
      `Exit plugin ${pluginId} overrideIntent securityCode mismatch: expected ${position.securityCode}, got ${intent.securityCode}`,
    );
  }
  if (intent.source !== 'RISK_EXIT') {
    throw new InvalidExitStateError(
      `Exit plugin ${pluginId} overrideIntent must have source='RISK_EXIT', got ${String(intent.source)}`,
    );
  }

  const hasFullLiquidation = intent.targetWeight === 0;
  const hasRelativeScale = intent.scaleCurrentPosition !== undefined;
  if (intent.targetWeight !== undefined && intent.targetWeight !== 0) {
    throw new InvalidExitStateError(
      `Exit plugin ${pluginId} overrideIntent.targetWeight may only be 0 (full liquidation), got ${String(intent.targetWeight)}`,
    );
  }
  if (hasRelativeScale) {
    const scale = intent.scaleCurrentPosition!;
    if (
      typeof scale !== 'number' ||
      !Number.isFinite(scale) ||
      scale < 0 ||
      scale > 1
    ) {
      throw new InvalidExitStateError(
        `Exit plugin ${pluginId} overrideIntent.scaleCurrentPosition must be in [0, 1], got ${String(scale)}`,
      );
    }
  }
  if (!hasFullLiquidation && !hasRelativeScale) {
    throw new InvalidExitStateError(
      `Exit plugin ${pluginId} overrideIntent must specify targetWeight=0 or scaleCurrentPosition`,
    );
  }

  return Object.freeze({
    ...intent,
    effectiveTime: new Date(intent.effectiveTime.getTime()),
    ...(intent.entryAnchors !== undefined
      ? { entryAnchors: createEntryAnchorEnvelope(intent.entryAnchors) }
      : {}),
  });
}

function mergeOverrideIntents(
  intents: readonly TargetIntent[],
): TargetIntent | undefined {
  if (intents.length === 0) {
    return undefined;
  }

  let hasFullLiquidation = false;
  let minScale = 1;
  let hasScale = false;
  let urgentRiskCut = false;
  let highestPriority = -Infinity;
  let dominant: TargetIntent = intents[0];
  const reasons: string[] = [];

  for (const intent of intents) {
    if (intent.targetWeight === 0 || intent.scaleCurrentPosition === 0) {
      hasFullLiquidation = true;
    } else if (intent.scaleCurrentPosition !== undefined) {
      hasScale = true;
      if (intent.scaleCurrentPosition < minScale) {
        minScale = intent.scaleCurrentPosition;
      }
    }

    if (intent.urgentRiskCut === true) {
      urgentRiskCut = true;
    }

    const score =
      intent.priorityScore ?? (intent.urgentRiskCut ? 1_000_000 : 0);
    if (
      score > highestPriority ||
      (intent.urgentRiskCut && !dominant.urgentRiskCut) ||
      (intent.targetWeight === 0 && dominant.targetWeight !== 0)
    ) {
      highestPriority = score;
      dominant = intent;
    }

    if (intent.reason && !reasons.includes(intent.reason)) {
      reasons.push(intent.reason);
    }
  }

  const mergedReason =
    reasons.length > 0 ? reasons.join('; ') : dominant.reason;

  return Object.freeze({
    strategyId: dominant.strategyId,
    securityCode: dominant.securityCode,
    effectiveTime: new Date(dominant.effectiveTime.getTime()),
    source: 'RISK_EXIT',
    mode: dominant.mode,
    ...(hasFullLiquidation
      ? { targetWeight: 0 }
      : hasScale
        ? { scaleCurrentPosition: minScale }
        : {}),
    ...(Number.isFinite(highestPriority)
      ? { priorityScore: highestPriority }
      : {}),
    ...(dominant.stage !== undefined ? { stage: dominant.stage } : {}),
    ...(mergedReason !== undefined ? { reason: mergedReason } : {}),
    ...(urgentRiskCut ? { urgentRiskCut: true } : {}),
    ...(dominant.originPluginId !== undefined
      ? { originPluginId: dominant.originPluginId }
      : {}),
    ...(dominant.entryAnchors !== undefined
      ? { entryAnchors: dominant.entryAnchors }
      : {}),
  });
}

function selectStrictestLockoutRule(
  rules: readonly RiskLockoutRule[],
): RiskLockoutRule | undefined {
  if (rules.length === 0) {
    return undefined;
  }
  const rank = (rule: RiskLockoutRule): number => {
    switch (rule.kind) {
      case 'UNTIL_SIGNAL_RESETS':
        return 3;
      case 'COOLDOWN_TRADING_DAYS':
        return 2;
      case 'SAME_DAY_ONLY':
        return 1;
    }
  };
  const sorted = [...rules].sort((a, b) => {
    const rDiff = rank(b) - rank(a);
    if (rDiff !== 0) {
      return rDiff;
    }
    if (
      a.kind === 'COOLDOWN_TRADING_DAYS' &&
      b.kind === 'COOLDOWN_TRADING_DAYS'
    ) {
      return b.tradingDays - a.tradingDays;
    }
    return 0;
  });
  return sorted[0];
}

/**
 * `[4]` 出场聚合编排纯函数辅助工具：
 *
 * - 按注册顺序调用各 `PositionExitPlugin.evaluateExit({ slice, position, prevState })`；
 * - 强制对传入的 `position` 与 `prevState` 执行深度 `Object.freeze`，防止插件原地变异；
 * - 链式传递不可变 `nextState`，并合并一票否决 `overrideIntent`（清仓 `targetWeight: 0`
 *   优先于比例缩减 `scaleCurrentPosition`，多比例缩减取最严格最小值）与联动 `lockoutRule`。
 */
export function evaluatePositionExits(
  input: EvaluatePositionExitsInput,
): EvaluatePositionExitsResult {
  if (!input || typeof input !== 'object') {
    throw new InvalidExitStateError(
      'EvaluatePositionExitsInput must be a non-null object',
    );
  }
  if (!input.slice || !input.slice.blackboard) {
    throw new InvalidExitStateError(
      'EvaluatePositionExitsInput.slice must contain a valid blackboard',
    );
  }
  if (!Array.isArray(input.plugins)) {
    throw new InvalidExitStateError(
      'EvaluatePositionExitsInput.plugins must be an array',
    );
  }

  const frozenPosition = freezePositionView(input.position);
  let currentState =
    input.prevState !== undefined
      ? validateAndFreezePositionExitState(input.prevState)
      : undefined;

  const overrideIntents: TargetIntent[] = [];
  const lockoutRules: RiskLockoutRule[] = [];

  for (const plugin of input.plugins) {
    if (!plugin || typeof plugin.evaluateExit !== 'function') {
      throw new InvalidExitStateError(
        'Each PositionExitPlugin must provide an evaluateExit function',
      );
    }

    const evalInput = Object.freeze({
      slice: input.slice,
      position: frozenPosition,
      ...(currentState !== undefined ? { prevState: currentState } : {}),
      ...(input.isT0Security === true ? { isT0Security: true } : {}),
    });

    const result = plugin.evaluateExit(evalInput);
    if (!result || typeof result !== 'object') {
      throw new InvalidExitStateError(
        `Exit plugin ${plugin.id} returned invalid evaluation result`,
      );
    }

    if (result.nextState !== undefined) {
      currentState = validateAndFreezePositionExitState(result.nextState);
    }
    if (result.overrideIntent !== undefined) {
      overrideIntents.push(
        validateOverrideIntent(
          result.overrideIntent,
          frozenPosition,
          plugin.id,
        ),
      );
    }
    if (result.lockoutRule !== undefined) {
      lockoutRules.push(Object.freeze({ ...result.lockoutRule }));
    }
  }

  const mergedOverride = mergeOverrideIntents(overrideIntents);
  const frozenLockoutRules = Object.freeze(lockoutRules);
  const strictestRule = selectStrictestLockoutRule(frozenLockoutRules);

  return Object.freeze({
    ...(currentState !== undefined ? { nextState: currentState } : {}),
    ...(mergedOverride !== undefined ? { overrideIntent: mergedOverride } : {}),
    ...(strictestRule !== undefined ? { lockoutRule: strictestRule } : {}),
    lockoutRules: frozenLockoutRules,
  });
}

/**
 * 协同执行 `[4]` 出场聚合评估，并将 `nextState` 写回 `ExitStateStore`、将联动冷却规则写入 `RiskLockoutRegistry`。
 */
export function applyPositionExits(
  input: ApplyPositionExitsInput,
): EvaluatePositionExitsResult {
  const key = {
    strategyId: input.position.strategyId,
    securityCode: input.position.securityCode,
  };
  const prevState = input.exitStateStore.get(key);
  const result = evaluatePositionExits({
    slice: input.slice,
    position: input.position,
    plugins: input.plugins,
    prevState,
    ...(input.isT0Security === true ? { isT0Security: true } : {}),
  });

  if (result.nextState !== undefined) {
    input.exitStateStore.set(key, result.nextState);
  }

  if (input.lockoutRegistry !== undefined) {
    for (const rule of result.lockoutRules) {
      input.lockoutRegistry.lock(key, rule, input.slice.effectiveTime);
    }
  }

  return result;
}
