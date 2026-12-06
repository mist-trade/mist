import {
  InvalidEntryAnchorEnvelopeError,
  assertPureJsonObject,
  assertValidEntryAnchorEnvelope,
  createEntryAnchorEnvelope,
  decodeEntryAnchorEnvelopeJson,
  deserializeEntryAnchorEnvelope,
  encodeEntryAnchorEnvelopeJson,
  serializeEntryAnchorEnvelope,
  type EntryAnchorEnvelope,
  type JsonObject,
} from '@app/portfolio-engine';

class CustomAnchorPayload {
  constructor(readonly price: number) {}
}

class CustomSubArray extends Array<number> {}

describe('EntryAnchorEnvelope (跨层 B 类持仓锚点信封与纯 JSON 序列化)', () => {
  it('constructs deep-frozen envelope and isolates caller mutations', () => {
    const rawCustom = {
      schema: 'pa_v1',
      supportZone: { minPrice: 4.12, maxPrice: 4.2 },
      targets: [4.5, 4.85, null, true, 'T2_1618'],
      zeroNormalized: -0,
    };

    const envelope = createEntryAnchorEnvelope({
      signalAnchorPriceLi: 4250n,
      initialDefensePriceLi: 4050n,
      entryLowLi: 4180n,
      atr0Li: 0n,
      originPluginId: 'plugin.tactical.pa-neckline-breakout',
      custom: rawCustom,
    });

    // Mutate caller object afterward — must NOT leak into envelope
    rawCustom.supportZone.minPrice = 999;
    rawCustom.targets.push(123);

    expect(Object.isFrozen(envelope)).toBe(true);
    expect(Object.isFrozen(envelope.custom)).toBe(true);
    expect(
      (envelope.custom?.supportZone as Record<string, unknown>).minPrice,
    ).toBe(4.12);
    expect((envelope.custom?.targets as unknown[]).length).toBe(5);
    expect(Object.is(envelope.custom?.zeroNormalized, 0)).toBe(true);
    expect(() => assertValidEntryAnchorEnvelope(envelope)).not.toThrow();
  });

  it('losslessly round-trips top-level Li bigint and nested custom JSON through serialize/deserialize', () => {
    // Include bigint > Number.MAX_SAFE_INTEGER to guarantee zero float truncation
    const hugePriceLi = 90_071_992_547_409_931_234n;
    const original: EntryAnchorEnvelope = createEntryAnchorEnvelope({
      signalAnchorPriceLi: hugePriceLi,
      initialDefensePriceLi: 4051n,
      entryLowLi: 4123n,
      atr0Li: 87n,
      originPluginId: 'plugin.tactical.fibonacci-confluence',
      custom: {
        schema: 'fib_v1',
        projections: { R_1000: 4.95, T2_1618: 5.42 },
        tags: ['breakout', 'volume_confirmed'],
        flags: { active: true, secondary: null },
      },
    });

    const jsonString = serializeEntryAnchorEnvelope(original);
    const parsedRaw = JSON.parse(jsonString) as Record<string, unknown>;
    expect(parsedRaw.schemaVersion).toBe(1);
    expect(parsedRaw.signalAnchorPriceLi).toBe(hugePriceLi.toString(10));
    expect(parsedRaw.initialDefensePriceLi).toBe('4051');

    const restoredFromString = deserializeEntryAnchorEnvelope(jsonString);
    expect(restoredFromString).toEqual(original);
    expect(restoredFromString.signalAnchorPriceLi).toBe(hugePriceLi);
    expect(typeof restoredFromString.signalAnchorPriceLi).toBe('bigint');
    expect(Object.isFrozen(restoredFromString)).toBe(true);
    expect(serializeEntryAnchorEnvelope(restoredFromString)).toBe(jsonString);

    const encodedObj = encodeEntryAnchorEnvelopeJson(original);
    const restoredFromObj = deserializeEntryAnchorEnvelope(encodedObj);
    expect(restoredFromObj).toEqual(original);
    expect(decodeEntryAnchorEnvelopeJson(encodedObj)).toEqual(original);
  });

  it('round-trips minimal envelope with only required header fields', () => {
    const minimal = createEntryAnchorEnvelope({
      signalAnchorPriceLi: 1234n,
      originPluginId: 'plugin.tactical.cys-rapid-swing',
    });

    const restored = deserializeEntryAnchorEnvelope(
      serializeEntryAnchorEnvelope(minimal),
    );
    expect(restored).toEqual(minimal);
    expect(Object.keys(restored).sort()).toEqual([
      'originPluginId',
      'signalAnchorPriceLi',
    ]);
  });

  it('rejects Map, Set, Date, RegExp, Function, Symbol, BigInt, NaN, Infinity, undefined, and custom classes in custom payload', () => {
    const forbiddenCustomPayloads: Array<{ label: string; value: unknown }> = [
      { label: 'Map', value: { nested: new Map([['a', 1]]) } },
      { label: 'Set', value: { nested: new Set([1, 2]) } },
      { label: 'Date', value: { createdAt: new Date('2026-01-01T00:00:00Z') } },
      { label: 'RegExp', value: { pattern: /^51\d+/ } },
      { label: 'Function', value: { fn: () => 42 } },
      {
        label: 'toJSON function trap',
        value: { toJSON: () => ({ ok: true }) },
      },
      { label: 'Symbol value', value: { sym: Symbol('anchor') } },
      {
        label: 'Symbol property key',
        value: { [Symbol('hidden')]: 'leak', ok: 1 },
      },
      { label: 'BigInt inside custom', value: { priceLi: 4250n } },
      { label: 'NaN', value: { ratio: Number.NaN } },
      { label: '+Infinity', value: { ratio: Number.POSITIVE_INFINITY } },
      { label: '-Infinity', value: { ratio: Number.NEGATIVE_INFINITY } },
      { label: 'undefined value in object', value: { missing: undefined } },
      { label: 'undefined element in array', value: { list: [1, undefined] } },
      {
        label: 'custom class instance',
        value: { payload: new CustomAnchorPayload(4.2) },
      },
      {
        label: 'custom Array subclass',
        value: { list: new CustomSubArray(1, 2, 3) },
      },
      { label: 'TypedArray', value: { bytes: new Uint8Array([1, 2, 3]) } },
      { label: 'nested Date in array', value: { list: [{ at: new Date() }] } },
      { label: 'null as custom root', value: null },
      { label: 'array as custom root', value: [1, 2, 3] },
    ];

    // Sparse array check
    const sparse: unknown[] = [];
    sparse[2] = 42;
    forbiddenCustomPayloads.push({
      label: 'sparse array',
      value: { list: sparse },
    });

    // Circular reference check
    const circular: Record<string, unknown> = { a: 1 };
    circular.self = circular;
    forbiddenCustomPayloads.push({
      label: 'circular reference',
      value: circular,
    });

    for (const { label, value } of forbiddenCustomPayloads) {
      expect(() =>
        createEntryAnchorEnvelope({
          signalAnchorPriceLi: 4250n,
          originPluginId: 'plugin.test',
          custom: value as unknown as Readonly<JsonObject>,
        }),
      ).toThrow(InvalidEntryAnchorEnvelopeError);
      expect(() => assertPureJsonObject(value, label)).toThrow(
        InvalidEntryAnchorEnvelopeError,
      );
    }
  });

  it('rejects invalid header fields and malformed serialized payloads (fail-closed)', () => {
    expect(() =>
      createEntryAnchorEnvelope({
        signalAnchorPriceLi: 0n,
        originPluginId: 'plugin.test',
      }),
    ).toThrow(InvalidEntryAnchorEnvelopeError);

    expect(() =>
      createEntryAnchorEnvelope({
        signalAnchorPriceLi: -100n,
        originPluginId: 'plugin.test',
      }),
    ).toThrow(InvalidEntryAnchorEnvelopeError);

    expect(() =>
      createEntryAnchorEnvelope({
        signalAnchorPriceLi: 4250.5 as unknown as bigint,
        originPluginId: 'plugin.test',
      }),
    ).toThrow(InvalidEntryAnchorEnvelopeError);

    expect(() =>
      createEntryAnchorEnvelope({
        signalAnchorPriceLi: 4250n,
        initialDefensePriceLi: 0n,
        originPluginId: 'plugin.test',
      }),
    ).toThrow(InvalidEntryAnchorEnvelopeError);

    expect(() =>
      createEntryAnchorEnvelope({
        signalAnchorPriceLi: 4250n,
        atr0Li: -1n,
        originPluginId: 'plugin.test',
      }),
    ).toThrow(InvalidEntryAnchorEnvelopeError);

    expect(() =>
      createEntryAnchorEnvelope({
        signalAnchorPriceLi: 4250n,
        originPluginId: ' ',
      }),
    ).toThrow(InvalidEntryAnchorEnvelopeError);

    expect(() =>
      createEntryAnchorEnvelope({
        signalAnchorPriceLi: 4250n,
        originPluginId: 'plugin.test',
        extraField: true,
      } as unknown as EntryAnchorEnvelope),
    ).toThrow(InvalidEntryAnchorEnvelopeError);

    // Malformed serialized JSON inputs
    expect(() => deserializeEntryAnchorEnvelope('{not-json')).toThrow(
      InvalidEntryAnchorEnvelopeError,
    );
    expect(() =>
      decodeEntryAnchorEnvelopeJson({
        schemaVersion: 2,
        signalAnchorPriceLi: '4250',
        originPluginId: 'plugin.test',
      }),
    ).toThrow(InvalidEntryAnchorEnvelopeError);
    expect(() =>
      decodeEntryAnchorEnvelopeJson({
        schemaVersion: 1,
        signalAnchorPriceLi: '42.50',
        originPluginId: 'plugin.test',
      }),
    ).toThrow(InvalidEntryAnchorEnvelopeError);
    expect(() =>
      decodeEntryAnchorEnvelopeJson({
        schemaVersion: 1,
        signalAnchorPriceLi: '04250',
        originPluginId: 'plugin.test',
      }),
    ).toThrow(InvalidEntryAnchorEnvelopeError);
    expect(() =>
      decodeEntryAnchorEnvelopeJson({
        schemaVersion: 1,
        signalAnchorPriceLi: 4250,
        originPluginId: 'plugin.test',
      }),
    ).toThrow(InvalidEntryAnchorEnvelopeError);
    expect(() =>
      decodeEntryAnchorEnvelopeJson({
        schemaVersion: 1,
        signalAnchorPriceLi: '4250',
        originPluginId: 'plugin.test',
        unknownKey: 'x',
      }),
    ).toThrow(InvalidEntryAnchorEnvelopeError);
  });
});
