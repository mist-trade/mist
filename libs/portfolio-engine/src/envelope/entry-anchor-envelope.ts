import type { Li } from '@app/strategy';
import { InvalidEntryAnchorEnvelopeError } from '../portfolio-engine.errors';
import {
  CHECKPOINT_DECIMAL_RADIX,
  ENVELOPE_FIELD,
} from '../contracts/domain.constants';

export type JsonPrimitive = string | number | boolean | null;
export type JsonValue = JsonPrimitive | JsonObject | JsonArray;
export interface JsonObject {
  readonly [key: string]: JsonValue;
}
export type JsonArray = readonly JsonValue[];

/**
 * 跨层 B 类持仓绑定入场锚点信封：
 * - 公共头携带引擎标准化整数厘基准价与起源插件 ID；
 * - 私有载荷 `custom` 对引擎完全不透明，且经运行时深度校验强制 100% 纯 JSON 安全。
 */
export interface EntryAnchorEnvelope {
  readonly signalAnchorPriceLi: Li;
  readonly initialDefensePriceLi?: Li;
  readonly entryLowLi?: Li;
  readonly atr0Li?: Li;
  readonly originPluginId: string;
  readonly custom?: Readonly<JsonObject>;
}

/**
 * `EntryAnchorEnvelope` 的显式 JSON 线缆/持久化形态（顶层 `Li = bigint` 显式编码为十进制整数字符串）。
 */
export interface SerializedEntryAnchorEnvelope {
  readonly schemaVersion: 1;
  readonly signalAnchorPriceLi: string;
  readonly initialDefensePriceLi?: string;
  readonly entryLowLi?: string;
  readonly atr0Li?: string;
  readonly originPluginId: string;
  readonly custom?: Readonly<JsonObject>;
}

const ENVELOPE_SCHEMA_VERSION = 1 as const;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const POSITIVE_BASE10_PATTERN = /^[1-9]\d*$/;
const NON_NEGATIVE_BASE10_PATTERN = /^(?:0|[1-9]\d*)$/;

const ALLOWED_ENVELOPE_KEYS = new Set([
  'signalAnchorPriceLi',
  'initialDefensePriceLi',
  'entryLowLi',
  'atr0Li',
  'originPluginId',
  'custom',
]);

const ALLOWED_SERIALIZED_KEYS = new Set([
  'schemaVersion',
  'signalAnchorPriceLi',
  'initialDefensePriceLi',
  'entryLowLi',
  'atr0Li',
  'originPluginId',
  'custom',
]);

function describeNonPlainObject(value: object): string {
  const ctorName = (value as { constructor?: { name?: unknown } }).constructor
    ?.name;
  if (typeof ctorName === 'string' && ctorName.length > 0) {
    return ctorName;
  }
  return Object.prototype.toString.call(value);
}

function assertPlainObjectRecord(
  value: unknown,
  path: string,
): asserts value is Record<string, unknown> {
  if (value === null || typeof value !== 'object') {
    throw new InvalidEntryAnchorEnvelopeError(
      `${path} must be a plain JSON object, got ${value === null ? 'null' : typeof value}`,
    );
  }
  if (Array.isArray(value)) {
    throw new InvalidEntryAnchorEnvelopeError(
      `${path} must be a plain JSON object, got Array`,
    );
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    throw new InvalidEntryAnchorEnvelopeError(
      `${path} must be a plain JSON object, got ${describeNonPlainObject(value)}`,
    );
  }
  if (Object.getOwnPropertySymbols(value).length > 0) {
    throw new InvalidEntryAnchorEnvelopeError(
      `${path} must not contain Symbol keys`,
    );
  }
}

function validateAndClonePureJsonValue(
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
        throw new InvalidEntryAnchorEnvelopeError(
          `${path} must be a finite JSON number, got ${String(value)}`,
        );
      }
      return Object.is(value, -0) ? 0 : value;
    case 'bigint':
      throw new InvalidEntryAnchorEnvelopeError(
        `${path} must not contain BigInt inside JSON custom payload`,
      );
    case 'function':
      throw new InvalidEntryAnchorEnvelopeError(
        `${path} must not contain Function`,
      );
    case 'symbol':
      throw new InvalidEntryAnchorEnvelopeError(
        `${path} must not contain Symbol`,
      );
    case 'undefined':
      throw new InvalidEntryAnchorEnvelopeError(
        `${path} must not contain undefined inside JSON payload`,
      );
    case 'object':
      break;
  }

  const obj = value as object;
  if (ancestors.has(obj)) {
    throw new InvalidEntryAnchorEnvelopeError(
      `${path} contains a circular reference`,
    );
  }

  if (Array.isArray(obj)) {
    if (Object.getPrototypeOf(obj) !== Array.prototype) {
      throw new InvalidEntryAnchorEnvelopeError(
        `${path} must be a plain Array, got ${describeNonPlainObject(obj)}`,
      );
    }
    if (Object.getOwnPropertySymbols(obj).length > 0) {
      throw new InvalidEntryAnchorEnvelopeError(
        `${path} array must not contain Symbol properties`,
      );
    }
    const ownKeys = Object.keys(obj);
    if (ownKeys.length !== obj.length) {
      throw new InvalidEntryAnchorEnvelopeError(
        `${path} array must not be sparse or have extra own properties`,
      );
    }

    ancestors.add(obj);
    try {
      const cloned: JsonValue[] = [];
      for (let i = 0; i < obj.length; i += 1) {
        if (!Object.prototype.hasOwnProperty.call(obj, i)) {
          throw new InvalidEntryAnchorEnvelopeError(
            `${path}[${i}] is a sparse array hole`,
          );
        }
        cloned.push(
          validateAndClonePureJsonValue(obj[i], `${path}[${i}]`, ancestors),
        );
      }
      return Object.freeze(cloned);
    } finally {
      ancestors.delete(obj);
    }
  }

  assertPlainObjectRecord(obj, path);
  ancestors.add(obj);
  try {
    const cloned: Record<string, JsonValue> = {};
    for (const key of Object.keys(obj)) {
      cloned[key] = validateAndClonePureJsonValue(
        obj[key],
        `${path}.${key}`,
        ancestors,
      );
    }
    return Object.freeze(cloned);
  } finally {
    ancestors.delete(obj);
  }
}

/**
 * 校验任意值是否为 100% 纯 JSON 安全值（拒绝 Map/Set/Date/RegExp/Function/Symbol/BigInt/NaN/Infinity/自定义类/循环引用）。
 */
export function assertPureJsonValue(
  value: unknown,
  path = 'value',
): asserts value is JsonValue {
  validateAndClonePureJsonValue(value, path, new Set<object>());
}

/**
 * 校验值是否为 100% 纯 JSON 安全普通对象。
 */
export function assertPureJsonObject(
  value: unknown,
  path = 'custom',
): asserts value is Readonly<JsonObject> {
  assertPlainObjectRecord(value, path);
  validateAndClonePureJsonValue(value, path, new Set<object>());
}

function assertPositiveLi(value: unknown, field: string): asserts value is Li {
  if (typeof value !== 'bigint' || value <= 0n) {
    throw new InvalidEntryAnchorEnvelopeError(
      `${field} must be a positive bigint (Li), got ${typeof value === 'bigint' ? `${value}n` : String(value)}`,
    );
  }
}

function assertNonNegativeLi(
  value: unknown,
  field: string,
): asserts value is Li {
  if (typeof value !== 'bigint' || value < 0n) {
    throw new InvalidEntryAnchorEnvelopeError(
      `${field} must be a non-negative bigint (Li), got ${typeof value === 'bigint' ? `${value}n` : String(value)}`,
    );
  }
}

function assertValidOriginPluginId(value: unknown): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.trim() !== value ||
    CONTROL_CHAR_PATTERN.test(value)
  ) {
    throw new InvalidEntryAnchorEnvelopeError(
      `originPluginId must be a non-empty trimmed string without control characters, got ${JSON.stringify(value)}`,
    );
  }
}

function assertAllowedKeys(
  record: Record<string, unknown>,
  allowedKeys: ReadonlySet<string>,
  label: string,
): void {
  for (const key of Object.keys(record)) {
    if (!allowedKeys.has(key)) {
      throw new InvalidEntryAnchorEnvelopeError(
        `${label} contains unexpected property ${JSON.stringify(key)}`,
      );
    }
  }
}

function decodeLiString(raw: unknown, field: string, allowZero: boolean): Li {
  if (typeof raw !== 'string') {
    throw new InvalidEntryAnchorEnvelopeError(
      `Serialized ${field} must be a canonical base-10 integer string, got ${typeof raw}`,
    );
  }
  const pattern = allowZero
    ? NON_NEGATIVE_BASE10_PATTERN
    : POSITIVE_BASE10_PATTERN;
  if (!pattern.test(raw)) {
    throw new InvalidEntryAnchorEnvelopeError(
      `Serialized ${field} must match ${allowZero ? 'non-negative' : 'positive'} canonical integer format, got ${JSON.stringify(raw)}`,
    );
  }
  return BigInt(raw);
}

/**
 * 严格构造并深度冻结 `EntryAnchorEnvelope`，同时对 `custom` 执行深拷贝与纯 JSON 校验。
 */
export function createEntryAnchorEnvelope(
  input: EntryAnchorEnvelope,
): EntryAnchorEnvelope {
  assertPlainObjectRecord(input, ENVELOPE_FIELD.ENVELOPE);
  assertAllowedKeys(input, ALLOWED_ENVELOPE_KEYS, ENVELOPE_FIELD.ENVELOPE);

  assertPositiveLi(
    input.signalAnchorPriceLi,
    ENVELOPE_FIELD.SIGNAL_ANCHOR_PRICE_LI,
  );
  if (input.initialDefensePriceLi !== undefined) {
    assertPositiveLi(
      input.initialDefensePriceLi,
      ENVELOPE_FIELD.INITIAL_DEFENSE_PRICE_LI,
    );
  }
  if (input.entryLowLi !== undefined) {
    assertPositiveLi(input.entryLowLi, ENVELOPE_FIELD.ENTRY_LOW_LI);
  }
  if (input.atr0Li !== undefined) {
    assertNonNegativeLi(input.atr0Li, ENVELOPE_FIELD.ATR0_LI);
  }
  assertValidOriginPluginId(input.originPluginId);

  let clonedCustom: Readonly<JsonObject> | undefined;
  if (input.custom !== undefined) {
    assertPlainObjectRecord(input.custom, ENVELOPE_FIELD.CUSTOM);
    clonedCustom = validateAndClonePureJsonValue(
      input.custom,
      ENVELOPE_FIELD.CUSTOM,
      new Set<object>(),
    ) as Readonly<JsonObject>;
  }

  const normalized: EntryAnchorEnvelope = {
    signalAnchorPriceLi: input.signalAnchorPriceLi,
    ...(input.initialDefensePriceLi !== undefined
      ? { initialDefensePriceLi: input.initialDefensePriceLi }
      : {}),
    ...(input.entryLowLi !== undefined ? { entryLowLi: input.entryLowLi } : {}),
    ...(input.atr0Li !== undefined ? { atr0Li: input.atr0Li } : {}),
    originPluginId: input.originPluginId,
    ...(clonedCustom !== undefined ? { custom: clonedCustom } : {}),
  };

  return Object.freeze(normalized);
}

/**
 * 运行时校验未知值是否为合法 `EntryAnchorEnvelope`。
 */
export function assertValidEntryAnchorEnvelope(
  value: unknown,
): asserts value is EntryAnchorEnvelope {
  createEntryAnchorEnvelope(value as EntryAnchorEnvelope);
}

/**
 * 将 `EntryAnchorEnvelope` 编码为显式 JSON 可持久化对象（顶层 `Li` 显式转为十进制字符串）。
 */
export function encodeEntryAnchorEnvelopeJson(
  envelope: EntryAnchorEnvelope,
): SerializedEntryAnchorEnvelope {
  const validated = createEntryAnchorEnvelope(envelope);
  const encoded: SerializedEntryAnchorEnvelope = {
    schemaVersion: ENVELOPE_SCHEMA_VERSION,
    signalAnchorPriceLi: validated.signalAnchorPriceLi.toString(
      CHECKPOINT_DECIMAL_RADIX,
    ),
    ...(validated.initialDefensePriceLi !== undefined
      ? {
          initialDefensePriceLi: validated.initialDefensePriceLi.toString(
            CHECKPOINT_DECIMAL_RADIX,
          ),
        }
      : {}),
    ...(validated.entryLowLi !== undefined
      ? { entryLowLi: validated.entryLowLi.toString(CHECKPOINT_DECIMAL_RADIX) }
      : {}),
    ...(validated.atr0Li !== undefined
      ? { atr0Li: validated.atr0Li.toString(CHECKPOINT_DECIMAL_RADIX) }
      : {}),
    originPluginId: validated.originPluginId,
    ...(validated.custom !== undefined ? { custom: validated.custom } : {}),
  };
  return Object.freeze(encoded);
}

/**
 * 将显式 JSON 对象解码还原为冻结的 `EntryAnchorEnvelope`（无损恢复 `Li = bigint`）。
 */
export function decodeEntryAnchorEnvelopeJson(
  input: unknown,
): EntryAnchorEnvelope {
  assertPlainObjectRecord(input, ENVELOPE_FIELD.SERIALIZED_ENVELOPE);
  assertAllowedKeys(
    input,
    ALLOWED_SERIALIZED_KEYS,
    ENVELOPE_FIELD.SERIALIZED_ENVELOPE,
  );

  if (input.schemaVersion !== ENVELOPE_SCHEMA_VERSION) {
    throw new InvalidEntryAnchorEnvelopeError(
      `Unsupported EntryAnchorEnvelope schemaVersion: expected ${ENVELOPE_SCHEMA_VERSION}, got ${String(input.schemaVersion)}`,
    );
  }

  const signalAnchorPriceLi = decodeLiString(
    input.signalAnchorPriceLi,
    ENVELOPE_FIELD.SIGNAL_ANCHOR_PRICE_LI,
    false,
  );
  const initialDefensePriceLi =
    input.initialDefensePriceLi !== undefined
      ? decodeLiString(
          input.initialDefensePriceLi,
          ENVELOPE_FIELD.INITIAL_DEFENSE_PRICE_LI,
          false,
        )
      : undefined;
  const entryLowLi =
    input.entryLowLi !== undefined
      ? decodeLiString(input.entryLowLi, ENVELOPE_FIELD.ENTRY_LOW_LI, false)
      : undefined;
  const atr0Li =
    input.atr0Li !== undefined
      ? decodeLiString(input.atr0Li, ENVELOPE_FIELD.ATR0_LI, true)
      : undefined;

  assertValidOriginPluginId(input.originPluginId);

  return createEntryAnchorEnvelope({
    signalAnchorPriceLi,
    ...(initialDefensePriceLi !== undefined ? { initialDefensePriceLi } : {}),
    ...(entryLowLi !== undefined ? { entryLowLi } : {}),
    ...(atr0Li !== undefined ? { atr0Li } : {}),
    originPluginId: input.originPluginId,
    ...(input.custom !== undefined
      ? { custom: input.custom as Readonly<JsonObject> }
      : {}),
  });
}

/**
 * 将 `EntryAnchorEnvelope` 序列化为纯 JSON 字符串（显式编码顶层 `Li = bigint`）。
 */
export function serializeEntryAnchorEnvelope(
  envelope: EntryAnchorEnvelope,
): string {
  return JSON.stringify(encodeEntryAnchorEnvelopeJson(envelope));
}

/**
 * 从纯 JSON 字符串或已解析的 `SerializedEntryAnchorEnvelope` 无损反序列化 `EntryAnchorEnvelope`。
 */
export function deserializeEntryAnchorEnvelope(
  input: string | SerializedEntryAnchorEnvelope,
): EntryAnchorEnvelope {
  if (typeof input === 'string') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(input);
    } catch (error) {
      throw new InvalidEntryAnchorEnvelopeError(
        `Failed to parse EntryAnchorEnvelope JSON: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    return decodeEntryAnchorEnvelopeJson(parsed);
  }
  return decodeEntryAnchorEnvelopeJson(input);
}
