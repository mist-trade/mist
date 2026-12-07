import type { Li } from '@app/strategy';
import {
  decodeStrategySecurityKey,
  encodeStrategySecurityKey,
  type ExitStateStore,
  type LogicalLotState,
  type MergedPositionExitState,
  type MultiLotPositionExitState,
  type PositionExitState,
  type StrategySecurityKey,
} from '../contracts/types';
import {
  assertPureJsonObject,
  createEntryAnchorEnvelope,
} from '../envelope/entry-anchor-envelope';
import { InvalidExitStateError } from '../portfolio-engine.errors';

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;

export interface ExitStateStoreCheckpoint {
  readonly statesByEncodedKey: ReadonlyMap<string, PositionExitState>;
}

function assertNonNegativeLi(
  value: unknown,
  field: string,
): asserts value is Li {
  if (typeof value !== 'bigint' || value < 0n) {
    throw new InvalidExitStateError(
      `${field} must be a non-negative bigint (Li), got ${typeof value === 'bigint' ? `${value}n` : String(value)}`,
    );
  }
}

function assertValidLotId(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.trim() !== value ||
    CONTROL_CHAR_PATTERN.test(value)
  ) {
    throw new InvalidExitStateError(
      `lotId must be a non-empty trimmed string without control characters, got ${JSON.stringify(value)}`,
    );
  }
}

function assertValidIsoTimestamp(
  value: unknown,
  field: string,
): asserts value is string {
  if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
    throw new InvalidExitStateError(
      `${field} must be a valid ISO timestamp string, got ${JSON.stringify(value)}`,
    );
  }
}

function cloneAndFreezePureJsonObject(
  value: unknown,
  path: string,
): Readonly<Record<string, import('../contracts/types').JsonValue>> {
  try {
    assertPureJsonObject(value, path);
  } catch (error) {
    throw new InvalidExitStateError(
      error instanceof Error ? error.message : String(error),
    );
  }
  return deepFreezeJson(value) as Readonly<
    Record<string, import('../contracts/types').JsonValue>
  >;
}

function deepFreezeJson(value: unknown): unknown {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => deepFreezeJson(item)));
  }
  const cloned: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    cloned[key] = deepFreezeJson((value as Record<string, unknown>)[key]);
  }
  return Object.freeze(cloned);
}

function validateAndFreezeLot(
  lot: LogicalLotState,
  index: number,
): LogicalLotState {
  if (!lot || typeof lot !== 'object') {
    throw new InvalidExitStateError(`lots[${index}] must be a non-null object`);
  }
  assertValidLotId(lot.lotId);
  assertValidIsoTimestamp(lot.openedAtIso, `lots[${index}].openedAtIso`);
  if (
    typeof lot.remainingShares !== 'number' ||
    !Number.isSafeInteger(lot.remainingShares) ||
    lot.remainingShares < 0
  ) {
    throw new InvalidExitStateError(
      `lots[${index}].remainingShares must be a non-negative safe integer, got ${String(lot.remainingShares)}`,
    );
  }

  const entryAnchors = createEntryAnchorEnvelope(lot.entryAnchors);
  if (lot.highestCloseSinceEntryLi !== undefined) {
    assertNonNegativeLi(
      lot.highestCloseSinceEntryLi,
      `lots[${index}].highestCloseSinceEntryLi`,
    );
  }
  if (lot.trailingStopPriceLi !== undefined) {
    assertNonNegativeLi(
      lot.trailingStopPriceLi,
      `lots[${index}].trailingStopPriceLi`,
    );
  }
  if (lot.stage !== undefined && typeof lot.stage !== 'string') {
    throw new InvalidExitStateError(
      `lots[${index}].stage must be a string if provided`,
    );
  }

  const frozenMeta =
    lot.meta !== undefined
      ? cloneAndFreezePureJsonObject(lot.meta, `lots[${index}].meta`)
      : undefined;

  return Object.freeze({
    lotId: lot.lotId,
    openedAtIso: lot.openedAtIso,
    remainingShares: lot.remainingShares,
    entryAnchors,
    ...(lot.highestCloseSinceEntryLi !== undefined
      ? { highestCloseSinceEntryLi: lot.highestCloseSinceEntryLi }
      : {}),
    ...(lot.trailingStopPriceLi !== undefined
      ? { trailingStopPriceLi: lot.trailingStopPriceLi }
      : {}),
    ...(lot.stage !== undefined ? { stage: lot.stage } : {}),
    ...(frozenMeta !== undefined ? { meta: frozenMeta } : {}),
  });
}

/**
 * 校验并深冻结 `PositionExitState`（支持 `MERGED` 与 `MULTI_LOT` 双轨，防原地变异与非 JSON 污染）。
 */
export function validateAndFreezePositionExitState(
  state: PositionExitState,
): PositionExitState {
  if (!state || typeof state !== 'object') {
    throw new InvalidExitStateError(
      'PositionExitState must be a non-null object',
    );
  }

  if (state.mode === 'MERGED') {
    if (state.highestCloseSinceEntryLi !== undefined) {
      assertNonNegativeLi(
        state.highestCloseSinceEntryLi,
        'highestCloseSinceEntryLi',
      );
    }
    if (state.unifiedStopPriceLi !== undefined) {
      assertNonNegativeLi(state.unifiedStopPriceLi, 'unifiedStopPriceLi');
    }
    if (
      state.currentStage !== undefined &&
      typeof state.currentStage !== 'string'
    ) {
      throw new InvalidExitStateError(
        'currentStage must be a string if provided',
      );
    }
    const frozenMeta =
      state.meta !== undefined
        ? cloneAndFreezePureJsonObject(state.meta, 'state.meta')
        : undefined;

    const normalized: MergedPositionExitState = {
      mode: 'MERGED',
      ...(state.highestCloseSinceEntryLi !== undefined
        ? { highestCloseSinceEntryLi: state.highestCloseSinceEntryLi }
        : {}),
      ...(state.currentStage !== undefined
        ? { currentStage: state.currentStage }
        : {}),
      ...(state.unifiedStopPriceLi !== undefined
        ? { unifiedStopPriceLi: state.unifiedStopPriceLi }
        : {}),
      ...(frozenMeta !== undefined ? { meta: frozenMeta } : {}),
    };
    return Object.freeze(normalized);
  }

  if (state.mode === 'MULTI_LOT') {
    if (!Array.isArray(state.lots)) {
      throw new InvalidExitStateError('MULTI_LOT state.lots must be an array');
    }
    const seenLotIds = new Set<string>();
    const frozenLots = state.lots.map((lot, idx) => {
      const frozen = validateAndFreezeLot(lot, idx);
      if (seenLotIds.has(frozen.lotId)) {
        throw new InvalidExitStateError(
          `Duplicate lotId in MULTI_LOT state: ${frozen.lotId}`,
        );
      }
      seenLotIds.add(frozen.lotId);
      return frozen;
    });

    const normalized: MultiLotPositionExitState = {
      mode: 'MULTI_LOT',
      lots: Object.freeze(frozenLots),
    };
    return Object.freeze(normalized);
  }

  throw new InvalidExitStateError(
    `Unsupported PositionExitState.mode: ${String((state as { mode?: unknown }).mode)}`,
  );
}

/**
 * 纯函数化按比例扣减 `MULTI_LOT` 各活跃 Lot 剩余股数：
 *
 * - 采用向下取整 + 最大余数确定性归属（同余数按 `openedAtIso ASC`, `lotId ASC`）；
 * - 严格保证缩放后各 Lot 总股数精确等于目标总股数（总股数严格守恒）；
 * - 零原地变异：返回全新深冻结 `MultiLotPositionExitState`，归零 Lot 自动移出活跃列表。
 */
export function scaleMultiLotStateProRata(
  state: MultiLotPositionExitState,
  remainingRatio: number,
): MultiLotPositionExitState {
  const validated = validateAndFreezePositionExitState(
    state,
  ) as MultiLotPositionExitState;

  if (
    typeof remainingRatio !== 'number' ||
    !Number.isFinite(remainingRatio) ||
    remainingRatio < 0 ||
    remainingRatio > 1
  ) {
    throw new InvalidExitStateError(
      `remainingRatio must be a finite number in [0, 1], got ${String(remainingRatio)}`,
    );
  }

  const activeLots = validated.lots.filter((lot) => lot.remainingShares > 0);
  if (activeLots.length === 0) {
    return Object.freeze({
      mode: 'MULTI_LOT',
      lots: Object.freeze([]),
    });
  }

  if (remainingRatio === 1) {
    return Object.freeze({
      mode: 'MULTI_LOT',
      lots: Object.freeze([...activeLots]),
    });
  }

  const totalPrevShares = activeLots.reduce(
    (sum, lot) => sum + lot.remainingShares,
    0,
  );
  const targetTotalShares = Math.min(
    totalPrevShares,
    Math.max(0, Math.floor(totalPrevShares * remainingRatio + 1e-9)),
  );

  if (targetTotalShares === 0) {
    return Object.freeze({
      mode: 'MULTI_LOT',
      lots: Object.freeze([]),
    });
  }

  const allocations = activeLots.map((lot, index) => {
    const exactQuota =
      (targetTotalShares * lot.remainingShares) / totalPrevShares;
    const floored = Math.min(lot.remainingShares, Math.floor(exactQuota));
    return {
      index,
      lot,
      shares: floored,
      remainder: exactQuota - floored,
    };
  });

  let allocatedSum = allocations.reduce((sum, item) => sum + item.shares, 0);
  let residual = targetTotalShares - allocatedSum;

  if (residual > 0) {
    const byRemainder = [...allocations]
      .filter((item) => item.shares < item.lot.remainingShares)
      .sort((a, b) => {
        const remDiff = b.remainder - a.remainder;
        if (Math.abs(remDiff) > 1e-12) {
          return remDiff;
        }
        const timeDiff = a.lot.openedAtIso.localeCompare(b.lot.openedAtIso);
        if (timeDiff !== 0) {
          return timeDiff;
        }
        return a.lot.lotId.localeCompare(b.lot.lotId);
      });

    for (const item of byRemainder) {
      if (residual <= 0) {
        break;
      }
      item.shares += 1;
      residual -= 1;
      allocatedSum += 1;
    }
  }

  if (allocatedSum !== targetTotalShares) {
    throw new InvalidExitStateError(
      `scaleMultiLotStateProRata conservation error: allocated=${allocatedSum} !== target=${targetTotalShares}`,
    );
  }

  const nextLots = allocations
    .filter((item) => item.shares > 0)
    .map((item) =>
      Object.freeze({
        ...item.lot,
        remainingShares: item.shares,
      }),
    );

  return Object.freeze({
    mode: 'MULTI_LOT',
    lots: Object.freeze(nextLots),
  });
}

/**
 * `[4]` 出场状态托管存储（主键 `(strategyId, securityCode)`）：
 *
 * - 支持 `MERGED` 与 `MULTI_LOT` 双轨不可变状态；
 * - 支持 `scaleLotsProRata` 组合级减仓等比缩减与原子检查点快照/恢复（与 `PortfolioLedger` 协同）。
 */
export class InMemoryExitStateStore implements ExitStateStore {
  private readonly statesByEncodedKey = new Map<string, PositionExitState>();

  get(key: StrategySecurityKey): PositionExitState | undefined {
    const encoded = encodeStrategySecurityKey(key);
    return this.statesByEncodedKey.get(encoded);
  }

  set(key: StrategySecurityKey, state: PositionExitState): void {
    const encoded = encodeStrategySecurityKey(key);
    const frozen = validateAndFreezePositionExitState(state);
    this.statesByEncodedKey.set(encoded, frozen);
  }

  delete(key: StrategySecurityKey): boolean {
    const encoded = encodeStrategySecurityKey(key);
    return this.statesByEncodedKey.delete(encoded);
  }

  scaleLotsProRata(key: StrategySecurityKey, remainingRatio: number): void {
    const encoded = encodeStrategySecurityKey(key);
    if (
      typeof remainingRatio !== 'number' ||
      !Number.isFinite(remainingRatio) ||
      remainingRatio < 0 ||
      remainingRatio > 1
    ) {
      throw new InvalidExitStateError(
        `remainingRatio must be a finite number in [0, 1], got ${String(remainingRatio)}`,
      );
    }

    const current = this.statesByEncodedKey.get(encoded);
    if (!current || current.mode !== 'MULTI_LOT') {
      return;
    }

    const nextState = scaleMultiLotStateProRata(current, remainingRatio);
    this.statesByEncodedKey.set(encoded, nextState);
  }

  entries(): ReadonlyMap<string, PositionExitState> {
    return new Map(this.statesByEncodedKey);
  }

  createCheckpoint(): ExitStateStoreCheckpoint {
    const copy = new Map<string, PositionExitState>();
    for (const [encodedKey, state] of this.statesByEncodedKey) {
      copy.set(encodedKey, validateAndFreezePositionExitState(state));
    }
    return Object.freeze({
      statesByEncodedKey: copy,
    });
  }

  restoreCheckpoint(checkpoint: ExitStateStoreCheckpoint): void {
    if (!checkpoint || !(checkpoint.statesByEncodedKey instanceof Map)) {
      throw new InvalidExitStateError(
        'ExitStateStoreCheckpoint must contain a valid statesByEncodedKey Map',
      );
    }

    const validated = new Map<string, PositionExitState>();
    for (const [encodedKey, state] of checkpoint.statesByEncodedKey) {
      const decoded = decodeStrategySecurityKey(encodedKey);
      const canonical = encodeStrategySecurityKey(decoded);
      validated.set(canonical, validateAndFreezePositionExitState(state));
    }

    this.statesByEncodedKey.clear();
    for (const [k, v] of validated) {
      this.statesByEncodedKey.set(k, v);
    }
  }

  clone(): InMemoryExitStateStore {
    const cloned = new InMemoryExitStateStore();
    cloned.restoreCheckpoint(this.createCheckpoint());
    return cloned;
  }
}
