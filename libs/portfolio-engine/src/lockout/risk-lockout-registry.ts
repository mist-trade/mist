import {
  assertValidSecurityCode,
  assertValidStrategyId,
  assertValidStrategySecurityKey,
  decodeStrategySecurityKey,
  encodeStrategySecurityKey,
  type RiskLockoutRegistry,
  type RiskLockoutRule,
  type SecurityCode,
  type StrategyId,
  type StrategySecurityKey,
} from '../contracts/types';
import { InvalidRiskLockoutRuleError } from '../portfolio-engine.errors';

export interface RiskLockoutEntrySnapshot {
  readonly encodedKey: string;
  readonly rule: RiskLockoutRule;
  readonly lockedAtIso: string;
  readonly elapsedTradingDays: number;
}

export interface RiskLockoutSnapshot {
  readonly entries: readonly RiskLockoutEntrySnapshot[];
}

interface MutableLockEntry {
  readonly rule: RiskLockoutRule;
  readonly lockedAtMs: number;
  elapsedTradingDays: number;
}

function assertValidDate(value: unknown, field: string): asserts value is Date {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) {
    throw new InvalidRiskLockoutRuleError(`${field} must be a valid Date`);
  }
}

function validateAndFreezeRule(rule: RiskLockoutRule): RiskLockoutRule {
  if (!rule || typeof rule !== 'object') {
    throw new InvalidRiskLockoutRuleError(
      'RiskLockoutRule must be a non-null object',
    );
  }

  switch (rule.kind) {
    case 'SAME_DAY_ONLY':
      return Object.freeze({
        kind: 'SAME_DAY_ONLY',
        ...(rule.reason !== undefined ? { reason: rule.reason } : {}),
      });

    case 'COOLDOWN_TRADING_DAYS':
      if (!Number.isSafeInteger(rule.tradingDays) || rule.tradingDays <= 0) {
        throw new InvalidRiskLockoutRuleError(
          `COOLDOWN_TRADING_DAYS tradingDays must be a positive safe integer (> 0), got ${String(rule.tradingDays)}`,
        );
      }
      if (typeof rule.reason !== 'string' || rule.reason.trim().length === 0) {
        throw new InvalidRiskLockoutRuleError(
          'COOLDOWN_TRADING_DAYS requires a non-empty reason',
        );
      }
      return Object.freeze({
        kind: 'COOLDOWN_TRADING_DAYS',
        tradingDays: rule.tradingDays,
        reason: rule.reason,
      });

    case 'UNTIL_SIGNAL_RESETS':
      if (typeof rule.reason !== 'string' || rule.reason.trim().length === 0) {
        throw new InvalidRiskLockoutRuleError(
          'UNTIL_SIGNAL_RESETS requires a non-empty reason',
        );
      }
      return Object.freeze({
        kind: 'UNTIL_SIGNAL_RESETS',
        reason: rule.reason,
      });

    default:
      throw new InvalidRiskLockoutRuleError(
        `Unsupported RiskLockoutRule.kind: ${String((rule as { kind?: unknown }).kind)}`,
      );
  }
}

function mergeLockEntry(
  entries: MutableLockEntry[],
  incoming: MutableLockEntry,
): void {
  const existingIdx = entries.findIndex(
    (entry) => entry.rule.kind === incoming.rule.kind,
  );
  if (existingIdx < 0) {
    entries.push(incoming);
    return;
  }

  const existing = entries[existingIdx];
  if (
    existing.rule.kind === 'COOLDOWN_TRADING_DAYS' &&
    incoming.rule.kind === 'COOLDOWN_TRADING_DAYS'
  ) {
    const existingRemaining =
      existing.rule.tradingDays - existing.elapsedTradingDays;
    const incomingRemaining =
      incoming.rule.tradingDays - incoming.elapsedTradingDays;
    if (incomingRemaining >= existingRemaining) {
      entries[existingIdx] = incoming;
    }
    return;
  }

  entries[existingIdx] = incoming;
}

/**
 * `[2]` 冷却锁过滤层内存实现（支持确定性状态推进与原子快照恢复）：
 *
 * - `SAME_DAY_ONLY`：卖出当日剩余时间禁买，进入下一交易日（`onTick(..., isNewTradingDay: true)`）自动解锁；
 * - `COOLDOWN_TRADING_DAYS`：锁定当日剩余时间及随后连续 `N` 个完整交易日禁买，满 `N` 个交易日后
 *   （即第 `N + 1` 次 `isNewTradingDay: true`）自动解锁；`N <= 0` 或非整数时 fail-closed 抛错；
 * - `UNTIL_SIGNAL_RESETS`：锁定后必须至少在 `onTick` 中观察到一次 `(strategyId, securityCode)` 跌出
 *   `activeAlphaKeys` 后才解锁。
 */
const EMPTY_ACTIVE_LOCKS: readonly RiskLockoutEntrySnapshot[] = Object.freeze(
  [],
);

export class InMemoryRiskLockoutRegistry implements RiskLockoutRegistry {
  private readonly locksByEncodedKey = new Map<string, MutableLockEntry[]>();

  lock(
    key: StrategySecurityKey,
    rule: RiskLockoutRule,
    effectiveTime: Date,
  ): void {
    const encodedKey = encodeStrategySecurityKey(key);
    assertValidDate(effectiveTime, 'effectiveTime');
    const frozenRule = validateAndFreezeRule(rule);

    let entries = this.locksByEncodedKey.get(encodedKey);
    if (!entries) {
      entries = [];
      this.locksByEncodedKey.set(encodedKey, entries);
    }

    mergeLockEntry(entries, {
      rule: frozenRule,
      lockedAtMs: effectiveTime.getTime(),
      elapsedTradingDays: 0,
    });
  }

  isBuyBlocked(key: StrategySecurityKey, effectiveTime: Date): boolean {
    const encodedKey = encodeStrategySecurityKey(key);
    assertValidDate(effectiveTime, 'effectiveTime');
    const entries = this.locksByEncodedKey.get(encodedKey);
    return entries !== undefined && entries.length > 0;
  }

  onTick(
    effectiveTime: Date,
    activeAlphaKeys: ReadonlySet<string>,
    isNewTradingDay: boolean,
  ): void {
    assertValidDate(effectiveTime, 'effectiveTime');
    if (!(activeAlphaKeys instanceof Set)) {
      throw new InvalidRiskLockoutRuleError(
        'activeAlphaKeys must be a ReadonlySet<string>',
      );
    }
    if (typeof isNewTradingDay !== 'boolean') {
      throw new InvalidRiskLockoutRuleError(
        'isNewTradingDay must be a boolean',
      );
    }

    if (this.locksByEncodedKey.size === 0) {
      return;
    }

    for (const [encodedKey, entries] of this.locksByEncodedKey) {
      const remaining: MutableLockEntry[] = [];
      const isAlphaActive = activeAlphaKeys.has(encodedKey);

      for (const entry of entries) {
        if (entry.rule.kind === 'SAME_DAY_ONLY') {
          if (!isNewTradingDay) {
            remaining.push(entry);
          }
          continue;
        }

        if (entry.rule.kind === 'COOLDOWN_TRADING_DAYS') {
          if (isNewTradingDay) {
            entry.elapsedTradingDays += 1;
          }
          if (entry.elapsedTradingDays <= entry.rule.tradingDays) {
            remaining.push(entry);
          }
          continue;
        }

        if (entry.rule.kind === 'UNTIL_SIGNAL_RESETS') {
          if (isAlphaActive) {
            remaining.push(entry);
          }
          continue;
        }
      }

      if (remaining.length === 0) {
        this.locksByEncodedKey.delete(encodedKey);
      } else {
        this.locksByEncodedKey.set(encodedKey, remaining);
      }
    }
  }

  /**
   * 构造指定策略与时刻的可买掩码 `buyableMask`：
   * 仅当 `tradableMask` 为 `true` 且未被冷却锁禁买时为 `true`，绝不原地修改输入 `tradableMask`。
   */
  buildBuyableMask(
    strategyId: StrategyId,
    tradableMask: ReadonlyMap<SecurityCode, boolean>,
    effectiveTime: Date,
  ): ReadonlyMap<SecurityCode, boolean> {
    return mergeLockoutIntoBuyableMask(
      this,
      strategyId,
      tradableMask,
      effectiveTime,
    );
  }

  /**
   * 查询当前活跃冷却锁列表（可选按复合主键过滤），返回只读冻结快照。
   */
  getActiveLocks(
    key?: StrategySecurityKey,
  ): readonly RiskLockoutEntrySnapshot[] {
    if (key !== undefined) {
      const encoded = encodeStrategySecurityKey(key);
      const entries = this.locksByEncodedKey.get(encoded);
      if (!entries || entries.length === 0) {
        return EMPTY_ACTIVE_LOCKS;
      }
      return Object.freeze(
        entries.map((entry) =>
          Object.freeze({
            encodedKey: encoded,
            rule: entry.rule,
            lockedAtIso: new Date(entry.lockedAtMs).toISOString(),
            elapsedTradingDays: entry.elapsedTradingDays,
          }),
        ),
      );
    }

    if (this.locksByEncodedKey.size === 0) {
      return EMPTY_ACTIVE_LOCKS;
    }

    const result: RiskLockoutEntrySnapshot[] = [];
    for (const [encodedKey, entries] of this.locksByEncodedKey) {
      for (const entry of entries) {
        result.push(
          Object.freeze({
            encodedKey,
            rule: entry.rule,
            lockedAtIso: new Date(entry.lockedAtMs).toISOString(),
            elapsedTradingDays: entry.elapsedTradingDays,
          }),
        );
      }
    }
    return Object.freeze(result);
  }

  snapshot(): RiskLockoutSnapshot {
    return Object.freeze({
      entries: this.getActiveLocks(),
    });
  }

  restore(snapshot: RiskLockoutSnapshot): void {
    if (!snapshot || !Array.isArray(snapshot.entries)) {
      throw new InvalidRiskLockoutRuleError(
        'RiskLockoutSnapshot must contain an entries array',
      );
    }

    const nextMap = new Map<string, MutableLockEntry[]>();
    for (const item of snapshot.entries) {
      if (!item || typeof item !== 'object') {
        throw new InvalidRiskLockoutRuleError(
          'RiskLockoutEntrySnapshot must be a non-null object',
        );
      }
      const decoded = decodeStrategySecurityKey(item.encodedKey);
      const normalizedKey = encodeStrategySecurityKey(decoded);
      const lockedAtMs = Date.parse(item.lockedAtIso);
      if (Number.isNaN(lockedAtMs)) {
        throw new InvalidRiskLockoutRuleError(
          `Invalid lockedAtIso in RiskLockoutSnapshot: ${JSON.stringify(item.lockedAtIso)}`,
        );
      }
      if (
        !Number.isSafeInteger(item.elapsedTradingDays) ||
        item.elapsedTradingDays < 0
      ) {
        throw new InvalidRiskLockoutRuleError(
          `elapsedTradingDays must be a non-negative safe integer, got ${String(item.elapsedTradingDays)}`,
        );
      }
      const rule = validateAndFreezeRule(item.rule);
      let list = nextMap.get(normalizedKey);
      if (!list) {
        list = [];
        nextMap.set(normalizedKey, list);
      }
      mergeLockEntry(list, {
        rule,
        lockedAtMs,
        elapsedTradingDays: item.elapsedTradingDays,
      });
    }

    this.locksByEncodedKey.clear();
    for (const [k, v] of nextMap) {
      this.locksByEncodedKey.set(k, v);
    }
  }

  clone(): InMemoryRiskLockoutRegistry {
    const cloned = new InMemoryRiskLockoutRegistry();
    cloned.restore(this.snapshot());
    return cloned;
  }

  unlock(key: StrategySecurityKey): boolean {
    assertValidStrategySecurityKey(key);
    return this.locksByEncodedKey.delete(encodeStrategySecurityKey(key));
  }
}

/**
 * 纯辅助函数：将冷却锁状态叠加至输入 `tradableMask`，生成全新 `buyableMask`（不原地修改输入）。
 */
export function mergeLockoutIntoBuyableMask(
  registry: RiskLockoutRegistry,
  strategyId: StrategyId,
  tradableMask: ReadonlyMap<SecurityCode, boolean>,
  effectiveTime: Date,
): ReadonlyMap<SecurityCode, boolean> {
  assertValidStrategyId(strategyId);
  assertValidDate(effectiveTime, 'effectiveTime');

  const buyableMask = new Map<SecurityCode, boolean>();
  for (const [securityCode, tradable] of tradableMask) {
    assertValidSecurityCode(securityCode);
    const isBuyable =
      tradable === true &&
      !registry.isBuyBlocked({ strategyId, securityCode }, effectiveTime);
    buyableMask.set(securityCode, isBuyable);
  }
  return buyableMask;
}
