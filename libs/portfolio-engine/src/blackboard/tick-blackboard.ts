import { contextOpinionKey, type MacroRegimeSnapshot } from '@app/strategy';
import {
  BlackboardFrozenError,
  InvalidBlackboardKeyError,
} from '../portfolio-engine.errors';

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const BLACKBOARD_CACHE_LIMIT = 4096;
const VALIDATED_KEY_IDS = new Set<string>();
const VALIDATED_SCOPE_CODES = new Set<string>();
const FROZEN_CONTEXT_KEYS = new Map<string, ContextKey<unknown>>();
const EMPTY_STRING_ARRAY: readonly string[] = Object.freeze([]);

/**
 * 编译期类型安全黑板键 Token（升级自 `context-prefetch.ts`）。
 * 通过幽灵类型参数 `__phantom` 绑定值类型，消除魔法字符串与跨层隐式转型。
 */
export interface ContextKey<T> {
  readonly id: string;
  readonly __phantom?: T;
}

/**
 * 跨层 A 类瞬时数据只读黑板契约：
 * `[0]` 阶段完成预求值并不可逆冻结后，供 `[1]`..`[7]` 全链路只读消费。
 */
export interface ReadonlyTickBlackboard {
  get<T>(key: ContextKey<T>, securityCode?: string): T | undefined;
  has(key: ContextKey<unknown>, securityCode?: string): boolean;
  keys?(securityCode?: string): readonly string[];
}

interface BlackboardStorage {
  frozen: boolean;
  readonly globalEntries: Map<string, unknown>;
  readonly scopedEntries: Map<string, Map<string, unknown>>;
}

const STORAGE_BY_INSTANCE = new WeakMap<TickBlackboard, BlackboardStorage>();

function assertValidKeyId(id: string, label = 'ContextKey.id'): void {
  if (typeof id === 'string' && VALIDATED_KEY_IDS.has(id)) {
    return;
  }
  if (
    typeof id !== 'string' ||
    id.length === 0 ||
    id.trim() !== id ||
    CONTROL_CHAR_PATTERN.test(id)
  ) {
    throw new InvalidBlackboardKeyError(
      `${label} must be a non-empty trimmed string without control characters, got ${JSON.stringify(id)}`,
    );
  }
  if (VALIDATED_KEY_IDS.size >= BLACKBOARD_CACHE_LIMIT) {
    VALIDATED_KEY_IDS.clear();
  }
  VALIDATED_KEY_IDS.add(id);
}

function assertValidScopeCode(securityCode: string): void {
  if (
    typeof securityCode === 'string' &&
    VALIDATED_SCOPE_CODES.has(securityCode)
  ) {
    return;
  }
  if (
    typeof securityCode !== 'string' ||
    securityCode.length === 0 ||
    securityCode.trim() !== securityCode ||
    CONTROL_CHAR_PATTERN.test(securityCode)
  ) {
    throw new InvalidBlackboardKeyError(
      `Blackboard securityCode scope must be a non-empty trimmed string without control characters, got ${JSON.stringify(securityCode)}`,
    );
  }
  if (VALIDATED_SCOPE_CODES.size >= BLACKBOARD_CACHE_LIMIT) {
    VALIDATED_SCOPE_CODES.clear();
  }
  VALIDATED_SCOPE_CODES.add(securityCode);
}

function assertValidContextKey(key: ContextKey<unknown>): void {
  if (!key || typeof key !== 'object') {
    throw new InvalidBlackboardKeyError(
      'ContextKey must be a non-null object with a valid id',
    );
  }
  assertValidKeyId(key.id);
}

function getStorage(instance: TickBlackboard): BlackboardStorage {
  const storage = STORAGE_BY_INSTANCE.get(instance);
  if (!storage) {
    throw new BlackboardFrozenError('Unrecognized TickBlackboard instance');
  }
  return storage;
}

/**
 * 创建编译期类型安全黑板键 Token。
 */
export function createContextKey<T>(id: string): ContextKey<T> {
  const cached =
    typeof id === 'string' ? FROZEN_CONTEXT_KEYS.get(id) : undefined;
  if (cached !== undefined) {
    return cached as ContextKey<T>;
  }
  assertValidKeyId(id);
  const frozen = Object.freeze({ id }) as ContextKey<unknown>;
  if (FROZEN_CONTEXT_KEYS.size >= BLACKBOARD_CACHE_LIMIT) {
    FROZEN_CONTEXT_KEYS.clear();
  }
  FROZEN_CONTEXT_KEYS.set(id, frozen);
  return frozen as ContextKey<T>;
}

/**
 * 基于 `role: 'context'` 插件 ID 与参数生成类型安全黑板键（对齐 `context-prefetch.ts`）。
 */
export function createContextOpinionKey<T>(
  pluginId: string,
  params?: Record<string, unknown>,
): ContextKey<T> {
  assertValidKeyId(pluginId, 'pluginId');
  const cacheKey = contextOpinionKey(pluginId, params);
  return createContextKey<T>(cacheKey);
}

/**
 * 标准全局宏观体制黑板键：
 * `[0]` 阶段可按切片写入 `MacroRegimeSnapshot`，供 `[3A]` 仲裁、`[4]` 宏观风控出场、
 * `[5/7]` `AllInSingleAssetSizer` 与 `[6/7]` `MultiAssetBroker` 统一消费。
 */
export const MACRO_REGIME_CONTEXT_KEY: ContextKey<MacroRegimeSnapshot> =
  createContextKey<MacroRegimeSnapshot>('portfolio.macro_regime');

/**
 * 单时点跨层瞬时黑板（A 类数据容器）。
 *
 * - 支持全局作用域（`securityCode` 省略）与按 `securityCode` 隔离作用域读写；
 * - 两个作用域严格隔离，不隐式跨标或跨全局回退；
 * - `[0]` 阶段结束后调用 `freeze()` 不可逆冻结，冻结后任何写操作 fail-closed 抛错。
 */
export class TickBlackboard implements ReadonlyTickBlackboard {
  constructor() {
    STORAGE_BY_INSTANCE.set(this, {
      frozen: false,
      globalEntries: new Map<string, unknown>(),
      scopedEntries: new Map<string, Map<string, unknown>>(),
    });
  }

  set<T>(key: ContextKey<T>, value: T, securityCode?: string): this {
    const storage = getStorage(this);
    if (storage.frozen) {
      throw new BlackboardFrozenError(
        `Cannot write key ${JSON.stringify(key?.id)} to a frozen TickBlackboard`,
      );
    }
    assertValidContextKey(key);
    if (securityCode === undefined) {
      storage.globalEntries.set(key.id, value);
      return this;
    }

    assertValidScopeCode(securityCode);
    let bucket = storage.scopedEntries.get(securityCode);
    if (!bucket) {
      bucket = new Map<string, unknown>();
      storage.scopedEntries.set(securityCode, bucket);
    }
    bucket.set(key.id, value);
    return this;
  }

  delete(key: ContextKey<unknown>, securityCode?: string): boolean {
    const storage = getStorage(this);
    if (storage.frozen) {
      throw new BlackboardFrozenError(
        `Cannot delete key ${JSON.stringify(key?.id)} from a frozen TickBlackboard`,
      );
    }
    assertValidContextKey(key);
    if (securityCode === undefined) {
      return storage.globalEntries.delete(key.id);
    }

    assertValidScopeCode(securityCode);
    const bucket = storage.scopedEntries.get(securityCode);
    if (!bucket) {
      return false;
    }
    const deleted = bucket.delete(key.id);
    if (bucket.size === 0) {
      storage.scopedEntries.delete(securityCode);
    }
    return deleted;
  }

  clear(securityCode?: string): void {
    const storage = getStorage(this);
    if (storage.frozen) {
      throw new BlackboardFrozenError('Cannot clear a frozen TickBlackboard');
    }
    if (securityCode === undefined) {
      storage.globalEntries.clear();
      storage.scopedEntries.clear();
      return;
    }
    assertValidScopeCode(securityCode);
    storage.scopedEntries.delete(securityCode);
  }

  get<T>(key: ContextKey<T>, securityCode?: string): T | undefined {
    const storage = getStorage(this);
    assertValidContextKey(key);
    if (securityCode === undefined) {
      return storage.globalEntries.get(key.id) as T | undefined;
    }
    assertValidScopeCode(securityCode);
    const bucket = storage.scopedEntries.get(securityCode);
    return bucket?.get(key.id) as T | undefined;
  }

  has(key: ContextKey<unknown>, securityCode?: string): boolean {
    const storage = getStorage(this);
    assertValidContextKey(key);
    if (securityCode === undefined) {
      return storage.globalEntries.has(key.id);
    }
    assertValidScopeCode(securityCode);
    const bucket = storage.scopedEntries.get(securityCode);
    return bucket?.has(key.id) ?? false;
  }

  keys(securityCode?: string): readonly string[] {
    const storage = getStorage(this);
    if (securityCode === undefined) {
      if (storage.globalEntries.size === 0) {
        return EMPTY_STRING_ARRAY;
      }
      return Object.freeze([...storage.globalEntries.keys()]);
    }
    assertValidScopeCode(securityCode);
    const bucket = storage.scopedEntries.get(securityCode);
    if (!bucket || bucket.size === 0) {
      return EMPTY_STRING_ARRAY;
    }
    return Object.freeze([...bucket.keys()]);
  }

  scopedSecurities(): readonly string[] {
    const storage = getStorage(this);
    if (storage.scopedEntries.size === 0) {
      return EMPTY_STRING_ARRAY;
    }
    return Object.freeze([...storage.scopedEntries.keys()]);
  }

  isFrozen(): boolean {
    return getStorage(this).frozen;
  }

  /**
   * 不可逆冻结黑板，进入 `[1]` 及下游阶段后任何写操作都会 fail-closed 抛错。
   */
  freeze(): ReadonlyTickBlackboard {
    const storage = getStorage(this);
    storage.frozen = true;
    Object.freeze(this);
    return this;
  }
}
