import { createHash } from 'node:crypto';
import type { FeeConfigLi, Li } from '@app/strategy';
import type {
  BrokerExecutionMode,
  MultiAssetBrokerCheckpoint,
} from '../broker/broker.types';
import type {
  NettingMode,
  OrderRequest,
  SecurityCode,
  SecurityLotSizeMap,
  StrategyId,
  TargetIntent,
} from '../contracts/types';
import {
  assertPureJsonObject,
  type JsonObject,
  type JsonValue,
} from '../envelope/entry-anchor-envelope';
import type { ExitStateStoreCheckpoint } from '../exit/exit-state-store';
import type {
  LedgerCashPoolMode,
  PortfolioLedgerCheckpoint,
} from '../ledger/ledger.types';
import type { RiskLockoutSnapshot } from '../lockout/risk-lockout-registry';
import { InvalidEngineCheckpointError } from '../portfolio-engine.errors';
import {
  CHECKPOINT_DECIMAL_RADIX,
  CHECKPOINT_ERROR_MSG,
  CHECKPOINT_FIELD,
  CHECKPOINT_HASH_ALGO,
  CHECKPOINT_TAG,
} from '../contracts/domain.constants';

export const ENGINE_STATE_CHECKPOINT_SCHEMA_VERSION = 1 as const;

const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const CANONICAL_SIGNED_BASE10_PATTERN = /^-?(?:0|[1-9]\d*)$/;
const TRADING_DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const TAGGED_TYPE_FIELD = '__mistType';

export interface PendingNextBarBatchCheckpoint {
  readonly signalTime: Date;
  readonly finalIntents: readonly TargetIntent[];
  readonly sellOrders: readonly OrderRequest[];
  readonly presizedCashBufferBuys: readonly OrderRequest[];
  readonly presizedBuyKeys: ReadonlySet<string>;
  readonly signalTimeByKey: ReadonlyMap<string, Date>;
}

export interface EngineLoopStateCheckpointV1 {
  readonly currentTradingDay: string | null;
  readonly lastSettledTradingDay: string | null;
  readonly intradayTickCodesOnCurrentDay: ReadonlySet<SecurityCode>;
  readonly pendingNextBarBatch: PendingNextBarBatchCheckpoint | null;
}

export interface RuntimeStateCheckpointV1 {
  readonly lastCommittedEffectiveMs: number | null;
  readonly lastCommittedTickPriority: number | null;
  readonly lastMinuteBarTimestampMsBySecurity: ReadonlyMap<
    SecurityCode,
    number
  >;
}

export interface PortfolioLedgerCheckpointWithT0
  extends PortfolioLedgerCheckpoint {
  readonly t0SecurityCodes: readonly SecurityCode[];
}

export interface EngineStateCheckpointV1 {
  readonly schemaVersion: typeof ENGINE_STATE_CHECKPOINT_SCHEMA_VERSION;
  readonly manifestHash: string;
  readonly createdAtIso: string;
  readonly runtime?: RuntimeStateCheckpointV1;
  readonly engine: EngineLoopStateCheckpointV1;
  readonly broker: MultiAssetBrokerCheckpoint;
  readonly ledger: PortfolioLedgerCheckpointWithT0;
  readonly exitStateStore: ExitStateStoreCheckpoint;
  readonly lockoutRegistry: RiskLockoutSnapshot;
  readonly pluginStates?: Readonly<Record<string, JsonValue>>;
}

export interface ExportEngineStateCheckpointOptions {
  readonly createdAtIso?: string;
  readonly manifestHash?: string;
  readonly runtime?: RuntimeStateCheckpointV1;
  readonly pluginStates?: Readonly<Record<string, JsonValue>>;
}

export interface RestoreEngineStateCheckpointOptions {
  readonly expectedManifestHash?: string;
  readonly verifyManifestHash?: boolean;
}

export interface EngineManifestHashInput {
  readonly strategyIds: readonly StrategyId[];
  readonly t0SecurityCodes: readonly SecurityCode[] | ReadonlySet<SecurityCode>;
  readonly cashPoolMode: LedgerCashPoolMode;
  readonly nettingMode: NettingMode;
  readonly lotSizeBySecurity:
    | SecurityLotSizeMap
    | Readonly<Record<string, number>>;
  readonly executionMode: BrokerExecutionMode;
  readonly feeConfig?: FeeConfigLi;
}

function failCheckpoint(message: string): never {
  throw new InvalidEngineCheckpointError(message);
}

function normalizeFeeConfigForHash(
  feeConfig: FeeConfigLi | undefined,
): Record<string, string | number | boolean | null> | null {
  if (!feeConfig) {
    return null;
  }
  const normalized: Record<string, string | number | boolean | null> = {};
  const keys = Object.keys(feeConfig).sort();
  for (const key of keys) {
    const val = (feeConfig as unknown as Record<string, unknown>)[key];
    if (val === undefined) {
      continue;
    }
    if (typeof val === 'bigint') {
      normalized[key] = val.toString(CHECKPOINT_DECIMAL_RADIX);
    } else if (
      typeof val === 'number' ||
      typeof val === 'string' ||
      typeof val === 'boolean' ||
      val === null
    ) {
      normalized[key] = val;
    } else {
      normalized[key] = String(val);
    }
  }
  return normalized;
}

/**
 * 确定性计算引擎配置指纹（SHA-256 hex），用于 checkpoint 恢复时 fail-closed 比对。
 */
export function computeEngineManifestHash(
  input: EngineManifestHashInput,
): string {
  const strategyIds = [...new Set(input.strategyIds)].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const t0SecurityCodes = [...new Set(input.t0SecurityCodes)].sort((a, b) =>
    a < b ? -1 : a > b ? 1 : 0,
  );
  const lotEntries: Array<readonly [string, number]> =
    input.lotSizeBySecurity instanceof Map
      ? [...input.lotSizeBySecurity.entries()]
      : Object.entries(input.lotSizeBySecurity);
  lotEntries.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

  const canonical = {
    schemaVersion: ENGINE_STATE_CHECKPOINT_SCHEMA_VERSION,
    strategyIds,
    t0SecurityCodes,
    cashPoolMode: input.cashPoolMode,
    nettingMode: input.nettingMode,
    lotSizeBySecurity: lotEntries,
    executionMode: input.executionMode,
    feeConfig: normalizeFeeConfigForHash(input.feeConfig),
  };

  return createHash(CHECKPOINT_HASH_ALGO)
    .update(JSON.stringify(canonical))
    .digest('hex');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function cloneAndFreezePureJson(value: JsonValue): JsonValue {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return Object.freeze(value.map((item) => cloneAndFreezePureJson(item)));
  }
  const cloned: Record<string, JsonValue> = {};
  for (const key of Object.keys(value)) {
    cloned[key] = cloneAndFreezePureJson(
      (value as Record<string, JsonValue>)[key],
    );
  }
  return Object.freeze(cloned);
}

function encodeValueLossless(
  value: unknown,
  path: string,
  ancestors: Set<object>,
): JsonValue {
  if (value === null) {
    return null;
  }
  switch (typeof value) {
    case 'boolean':
    case 'string':
      return value;
    case 'number':
      if (!Number.isFinite(value)) {
        failCheckpoint(`${path} must be a finite number, got ${String(value)}`);
      }
      return Object.is(value, -0) ? 0 : value;
    case 'bigint':
      return {
        [TAGGED_TYPE_FIELD]: CHECKPOINT_TAG.BIGINT,
        value: (value as Li).toString(CHECKPOINT_DECIMAL_RADIX),
      };
    case 'undefined':
    case 'function':
    case 'symbol':
      failCheckpoint(`${path} contains unsupported value type ${typeof value}`);
    case 'object':
      break;
  }

  const obj = value as object;
  if (ancestors.has(obj)) {
    failCheckpoint(`${path} contains a circular reference`);
  }

  ancestors.add(obj);
  try {
    if (obj instanceof Date) {
      const ms = obj.getTime();
      if (Number.isNaN(ms)) {
        failCheckpoint(`${path} contains an invalid Date`);
      }
      return {
        [TAGGED_TYPE_FIELD]: CHECKPOINT_TAG.DATE,
        value: obj.toISOString(),
      };
    }

    if (obj instanceof Map) {
      const entries: JsonValue[] = [];
      let idx = 0;
      for (const [k, v] of obj.entries()) {
        entries.push([
          encodeValueLossless(k, `${path}.MapKey[${idx}]`, ancestors),
          encodeValueLossless(v, `${path}.MapVal[${idx}]`, ancestors),
        ]);
        idx += 1;
      }
      return {
        [TAGGED_TYPE_FIELD]: CHECKPOINT_TAG.MAP,
        entries,
      };
    }

    if (obj instanceof Set) {
      const values: JsonValue[] = [];
      let idx = 0;
      for (const v of obj.values()) {
        values.push(encodeValueLossless(v, `${path}.Set[${idx}]`, ancestors));
        idx += 1;
      }
      return {
        [TAGGED_TYPE_FIELD]: CHECKPOINT_TAG.SET,
        values,
      };
    }

    if (Array.isArray(obj)) {
      const arr: JsonValue[] = [];
      for (let i = 0; i < obj.length; i += 1) {
        if (!Object.prototype.hasOwnProperty.call(obj, i)) {
          failCheckpoint(`${path}[${i}] is a sparse array hole`);
        }
        arr.push(encodeValueLossless(obj[i], `${path}[${i}]`, ancestors));
      }
      return arr;
    }

    if (!isPlainRecord(obj)) {
      failCheckpoint(`${path} contains non-plain object`);
    }

    if (Object.prototype.hasOwnProperty.call(obj, TAGGED_TYPE_FIELD)) {
      failCheckpoint(
        `${path} must not contain reserved key ${TAGGED_TYPE_FIELD}`,
      );
    }

    const out: Record<string, JsonValue> = {};
    for (const key of Object.keys(obj)) {
      const prop = obj[key];
      if (prop === undefined) {
        continue;
      }
      out[key] = encodeValueLossless(prop, `${path}.${key}`, ancestors);
    }
    return out;
  } finally {
    ancestors.delete(obj);
  }
}

function decodeValueLossless(value: unknown, path: string): unknown {
  if (value === null) {
    return null;
  }
  switch (typeof value) {
    case 'boolean':
    case 'string':
      return value;
    case 'number':
      if (!Number.isFinite(value)) {
        failCheckpoint(`${path} must be a finite number, got ${String(value)}`);
      }
      return value;
    case 'object':
      break;
    default:
      failCheckpoint(`${path} has invalid JSON type ${typeof value}`);
  }

  if (Array.isArray(value)) {
    return value.map((item, idx) =>
      decodeValueLossless(item, `${path}[${idx}]`),
    );
  }

  if (!isPlainRecord(value)) {
    failCheckpoint(`${path} must be a plain JSON object`);
  }

  if (Object.prototype.hasOwnProperty.call(value, TAGGED_TYPE_FIELD)) {
    const tag = value[TAGGED_TYPE_FIELD];
    const keys = Object.keys(value);
    if (tag === CHECKPOINT_TAG.BIGINT) {
      if (keys.length !== 2 || typeof value.value !== 'string') {
        failCheckpoint(`${path} has malformed bigint envelope`);
      }
      if (!CANONICAL_SIGNED_BASE10_PATTERN.test(value.value)) {
        failCheckpoint(
          `${path} bigint value must be canonical base-10 integer string, got ${JSON.stringify(value.value)}`,
        );
      }
      return BigInt(value.value);
    }
    if (tag === CHECKPOINT_TAG.DATE) {
      if (keys.length !== 2 || typeof value.value !== 'string') {
        failCheckpoint(`${path} has malformed Date envelope`);
      }
      const ms = Date.parse(value.value);
      if (Number.isNaN(ms)) {
        failCheckpoint(
          `${path} Date value must be valid ISO string, got ${JSON.stringify(value.value)}`,
        );
      }
      return new Date(ms);
    }
    if (tag === CHECKPOINT_TAG.MAP) {
      if (keys.length !== 2 || !Array.isArray(value.entries)) {
        failCheckpoint(`${path} has malformed Map envelope`);
      }
      const map = new Map<unknown, unknown>();
      for (let i = 0; i < value.entries.length; i += 1) {
        const pair = value.entries[i];
        if (!Array.isArray(pair) || pair.length !== 2) {
          failCheckpoint(`${path}.entries[${i}] must be a [key, value] tuple`);
        }
        map.set(
          decodeValueLossless(pair[0], `${path}.entries[${i}][0]`),
          decodeValueLossless(pair[1], `${path}.entries[${i}][1]`),
        );
      }
      return map;
    }
    if (tag === CHECKPOINT_TAG.SET) {
      if (keys.length !== 2 || !Array.isArray(value.values)) {
        failCheckpoint(`${path} has malformed Set envelope`);
      }
      const set = new Set<unknown>();
      for (let i = 0; i < value.values.length; i += 1) {
        set.add(decodeValueLossless(value.values[i], `${path}.values[${i}]`));
      }
      return set;
    }
    failCheckpoint(`${path} has unknown tagged type ${String(tag)}`);
  }

  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value)) {
    out[key] = decodeValueLossless(value[key], `${path}.${key}`);
  }
  return out;
}

function assertNonEmptyTrimmed(value: unknown, field: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.trim() !== value ||
    CONTROL_CHAR_PATTERN.test(value)
  ) {
    failCheckpoint(
      `${field} must be a non-empty trimmed string without control characters`,
    );
  }
  return value;
}

function assertOptionalTradingDay(value: unknown, field: string): void {
  if (value === null) {
    return;
  }
  if (typeof value !== 'string' || !TRADING_DAY_PATTERN.test(value)) {
    failCheckpoint(
      `${field} must be null or YYYY-MM-DD trading day string, got ${JSON.stringify(value)}`,
    );
  }
}

export function assertValidEngineStateCheckpointStructure(
  value: unknown,
): asserts value is EngineStateCheckpointV1 {
  if (!isPlainRecord(value)) {
    failCheckpoint(CHECKPOINT_ERROR_MSG.ROOT_PLAIN_OBJECT);
  }
  if (value.schemaVersion !== ENGINE_STATE_CHECKPOINT_SCHEMA_VERSION) {
    failCheckpoint(
      `Unsupported checkpoint schemaVersion: expected ${ENGINE_STATE_CHECKPOINT_SCHEMA_VERSION}, got ${String(value.schemaVersion)}`,
    );
  }
  assertNonEmptyTrimmed(value.manifestHash, CHECKPOINT_FIELD.MANIFEST_HASH);
  if (
    typeof value.createdAtIso !== 'string' ||
    Number.isNaN(Date.parse(value.createdAtIso))
  ) {
    failCheckpoint(CHECKPOINT_ERROR_MSG.CREATED_AT_ISO);
  }

  if (value.runtime !== undefined) {
    if (!isPlainRecord(value.runtime)) {
      failCheckpoint(CHECKPOINT_ERROR_MSG.RUNTIME_PLAIN_OBJECT);
    }
    const r = value.runtime;
    if (
      r.lastCommittedEffectiveMs !== null &&
      (typeof r.lastCommittedEffectiveMs !== 'number' ||
        !Number.isFinite(r.lastCommittedEffectiveMs))
    ) {
      failCheckpoint(CHECKPOINT_ERROR_MSG.RUNTIME_LAST_EFFECTIVE_MS);
    }
    if (
      r.lastCommittedTickPriority !== null &&
      (typeof r.lastCommittedTickPriority !== 'number' ||
        !Number.isFinite(r.lastCommittedTickPriority))
    ) {
      failCheckpoint(CHECKPOINT_ERROR_MSG.RUNTIME_LAST_TICK_PRIORITY);
    }
    if (!(r.lastMinuteBarTimestampMsBySecurity instanceof Map)) {
      failCheckpoint(CHECKPOINT_ERROR_MSG.RUNTIME_MINUTE_BAR_MAP);
    }
    for (const [code, ts] of r.lastMinuteBarTimestampMsBySecurity) {
      assertNonEmptyTrimmed(code, CHECKPOINT_FIELD.RUNTIME_MINUTE_BAR_KEY);
      if (typeof ts !== 'number' || !Number.isFinite(ts)) {
        failCheckpoint(
          `runtime.lastMinuteBarTimestampMsBySecurity[${code}] must be a finite number`,
        );
      }
    }
  }

  if (!isPlainRecord(value.engine)) {
    failCheckpoint(CHECKPOINT_ERROR_MSG.ENGINE_PLAIN_OBJECT);
  }
  assertOptionalTradingDay(
    value.engine.currentTradingDay,
    CHECKPOINT_FIELD.ENGINE_CURRENT_TRADING_DAY,
  );
  assertOptionalTradingDay(
    value.engine.lastSettledTradingDay,
    CHECKPOINT_FIELD.ENGINE_LAST_SETTLED_TRADING_DAY,
  );
  if (!(value.engine.intradayTickCodesOnCurrentDay instanceof Set)) {
    failCheckpoint(CHECKPOINT_ERROR_MSG.ENGINE_INTRADAY_SET);
  }
  if (value.engine.pendingNextBarBatch !== null) {
    if (!isPlainRecord(value.engine.pendingNextBarBatch)) {
      failCheckpoint(CHECKPOINT_ERROR_MSG.ENGINE_PENDING_BATCH_OBJ);
    }
    const batch = value.engine.pendingNextBarBatch;
    if (
      !(batch.signalTime instanceof Date) ||
      Number.isNaN(batch.signalTime.getTime())
    ) {
      failCheckpoint(CHECKPOINT_ERROR_MSG.ENGINE_PENDING_SIGNAL_TIME);
    }
    if (!Array.isArray(batch.finalIntents)) {
      failCheckpoint(CHECKPOINT_ERROR_MSG.ENGINE_PENDING_FINAL_INTENTS);
    }
    if (!Array.isArray(batch.sellOrders)) {
      failCheckpoint(CHECKPOINT_ERROR_MSG.ENGINE_PENDING_SELL_ORDERS);
    }
    if (!Array.isArray(batch.presizedCashBufferBuys)) {
      failCheckpoint(CHECKPOINT_ERROR_MSG.ENGINE_PENDING_PRESIZED_BUYS);
    }
    if (!(batch.presizedBuyKeys instanceof Set)) {
      failCheckpoint(CHECKPOINT_ERROR_MSG.ENGINE_PENDING_PRESIZED_KEYS);
    }
    if (!(batch.signalTimeByKey instanceof Map)) {
      failCheckpoint(CHECKPOINT_ERROR_MSG.ENGINE_PENDING_SIGNAL_MAP);
    }
  }

  if (!isPlainRecord(value.broker)) {
    failCheckpoint(CHECKPOINT_ERROR_MSG.BROKER_PLAIN_OBJECT);
  }
  if (!isPlainRecord(value.ledger)) {
    failCheckpoint(CHECKPOINT_ERROR_MSG.LEDGER_PLAIN_OBJECT);
  }
  if (!Array.isArray(value.ledger.t0SecurityCodes)) {
    failCheckpoint(CHECKPOINT_ERROR_MSG.LEDGER_T0_CODES);
  }
  if (!isPlainRecord(value.exitStateStore)) {
    failCheckpoint(CHECKPOINT_ERROR_MSG.EXIT_STORE_PLAIN_OBJECT);
  }
  if (!isPlainRecord(value.lockoutRegistry)) {
    failCheckpoint(CHECKPOINT_ERROR_MSG.LOCKOUT_PLAIN_OBJECT);
  }
  if (value.pluginStates !== undefined) {
    try {
      assertPureJsonObject(value.pluginStates, CHECKPOINT_FIELD.PLUGIN_STATES);
    } catch (error) {
      failCheckpoint(error instanceof Error ? error.message : String(error));
    }
  }
}

/**
 * 将 `EngineStateCheckpointV1` 确定性编码为纯 JSON 安全对象（无损保留 bigint / Date / Map / Set）。
 */
export function encodeEngineStateCheckpoint(
  checkpoint: EngineStateCheckpointV1,
): JsonObject {
  assertValidEngineStateCheckpointStructure(checkpoint);

  const ancestors = new Set<object>();
  const encoded: Record<string, JsonValue> = {
    schemaVersion: ENGINE_STATE_CHECKPOINT_SCHEMA_VERSION,
    manifestHash: checkpoint.manifestHash,
    createdAtIso: checkpoint.createdAtIso,
    ...(checkpoint.runtime !== undefined
      ? {
          runtime: encodeValueLossless(
            checkpoint.runtime,
            CHECKPOINT_FIELD.RUNTIME,
            ancestors,
          ),
        }
      : {}),
    engine: encodeValueLossless(
      checkpoint.engine,
      CHECKPOINT_FIELD.ENGINE,
      ancestors,
    ),
    broker: encodeValueLossless(
      checkpoint.broker,
      CHECKPOINT_FIELD.BROKER,
      ancestors,
    ),
    ledger: encodeValueLossless(
      checkpoint.ledger,
      CHECKPOINT_FIELD.LEDGER,
      ancestors,
    ),
    exitStateStore: encodeValueLossless(
      checkpoint.exitStateStore,
      CHECKPOINT_FIELD.EXIT_STATE_STORE,
      ancestors,
    ),
    lockoutRegistry: encodeValueLossless(
      checkpoint.lockoutRegistry,
      CHECKPOINT_FIELD.LOCKOUT_REGISTRY,
      ancestors,
    ),
    ...(checkpoint.pluginStates !== undefined
      ? {
          pluginStates: encodeValueLossless(
            checkpoint.pluginStates,
            CHECKPOINT_FIELD.PLUGIN_STATES,
            ancestors,
          ),
        }
      : {}),
  };

  return Object.freeze(encoded);
}

/**
 * 将编码后的 JSON 对象解码还原为 `EngineStateCheckpointV1`（fail-closed 校验）。
 */
export function decodeEngineStateCheckpoint(
  input: unknown,
): EngineStateCheckpointV1 {
  if (!isPlainRecord(input)) {
    failCheckpoint(CHECKPOINT_ERROR_MSG.ENCODED_PLAIN_OBJECT);
  }
  if (input.schemaVersion !== ENGINE_STATE_CHECKPOINT_SCHEMA_VERSION) {
    failCheckpoint(
      `Unsupported encoded checkpoint schemaVersion: expected ${ENGINE_STATE_CHECKPOINT_SCHEMA_VERSION}, got ${String(input.schemaVersion)}`,
    );
  }

  let clonedPluginStates: Readonly<Record<string, JsonValue>> | undefined;
  if (input.pluginStates !== undefined) {
    try {
      assertPureJsonObject(input.pluginStates, CHECKPOINT_FIELD.PLUGIN_STATES);
    } catch (error) {
      failCheckpoint(error instanceof Error ? error.message : String(error));
    }
    clonedPluginStates = cloneAndFreezePureJson(input.pluginStates) as Readonly<
      Record<string, JsonValue>
    >;
  }

  const decoded: Record<string, unknown> = {
    schemaVersion: ENGINE_STATE_CHECKPOINT_SCHEMA_VERSION,
    manifestHash: input.manifestHash,
    createdAtIso: input.createdAtIso,
    ...(input.runtime !== undefined
      ? {
          runtime: decodeValueLossless(input.runtime, CHECKPOINT_FIELD.RUNTIME),
        }
      : {}),
    engine: decodeValueLossless(input.engine, CHECKPOINT_FIELD.ENGINE),
    broker: decodeValueLossless(input.broker, CHECKPOINT_FIELD.BROKER),
    ledger: decodeValueLossless(input.ledger, CHECKPOINT_FIELD.LEDGER),
    exitStateStore: decodeValueLossless(
      input.exitStateStore,
      CHECKPOINT_FIELD.EXIT_STATE_STORE,
    ),
    lockoutRegistry: decodeValueLossless(
      input.lockoutRegistry,
      CHECKPOINT_FIELD.LOCKOUT_REGISTRY,
    ),
    ...(clonedPluginStates !== undefined
      ? { pluginStates: clonedPluginStates }
      : {}),
  };

  assertValidEngineStateCheckpointStructure(decoded);
  return Object.freeze(decoded);
}

export function serializeEngineStateCheckpoint(
  checkpoint: EngineStateCheckpointV1,
): string {
  return JSON.stringify(encodeEngineStateCheckpoint(checkpoint));
}

export function deserializeEngineStateCheckpoint(
  input: string | JsonObject,
): EngineStateCheckpointV1 {
  if (typeof input === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      failCheckpoint(
        `Failed to parse EngineStateCheckpointV1 JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return decodeEngineStateCheckpoint(parsed);
  }
  return decodeEngineStateCheckpoint(input);
}
