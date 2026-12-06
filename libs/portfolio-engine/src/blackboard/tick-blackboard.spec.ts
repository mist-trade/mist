import {
  BlackboardFrozenError,
  InvalidBlackboardKeyError,
  TickBlackboard,
  createContextKey,
  createContextOpinionKey,
} from '@app/portfolio-engine';

describe('TickBlackboard (跨层 A 类瞬时数据与冻结隔离)', () => {
  interface RegimeSnapshot {
    readonly state: 'BULL' | 'BEAR';
    readonly score: number;
  }

  const MARKET_REGIME_KEY = createContextKey<RegimeSnapshot>('regime.market');
  const CYC13_KEY = createContextKey<number>('indicator.cyc13');
  const FLAG_KEY = createContextKey<boolean>('flag.active');
  const NULLABLE_KEY = createContextKey<string | null>('meta.tag');

  it('supports compile-time type-safe global read/write including falsy values', () => {
    const bb = new TickBlackboard();
    bb.set(MARKET_REGIME_KEY, { state: 'BULL', score: 0.85 })
      .set(CYC13_KEY, 0)
      .set(FLAG_KEY, false)
      .set(NULLABLE_KEY, null);

    expect(bb.has(MARKET_REGIME_KEY)).toBe(true);
    expect(bb.get(MARKET_REGIME_KEY)).toEqual({ state: 'BULL', score: 0.85 });
    expect(bb.get(CYC13_KEY)).toBe(0);
    expect(bb.has(CYC13_KEY)).toBe(true);
    expect(bb.get(FLAG_KEY)).toBe(false);
    expect(bb.get(NULLABLE_KEY)).toBeNull();
    expect(bb.has(NULLABLE_KEY)).toBe(true);
    expect(bb.keys()).toEqual([
      'regime.market',
      'indicator.cyc13',
      'flag.active',
      'meta.tag',
    ]);
  });

  it('strictly isolates global scope and per-securityCode scopes without fallback bleed', () => {
    const bb = new TickBlackboard();
    bb.set(CYC13_KEY, 3200.5);
    bb.set(CYC13_KEY, 4.125, '510300.SH');
    bb.set(CYC13_KEY, 6.88, '510500.SH');

    expect(bb.get(CYC13_KEY)).toBe(3200.5);
    expect(bb.get(CYC13_KEY, '510300.SH')).toBe(4.125);
    expect(bb.get(CYC13_KEY, '510500.SH')).toBe(6.88);
    // Unwritten security must NOT inherit global or sibling values
    expect(bb.has(CYC13_KEY, '159915.SZ')).toBe(false);
    expect(bb.get(CYC13_KEY, '159915.SZ')).toBeUndefined();

    expect(bb.scopedSecurities()).toEqual(['510300.SH', '510500.SH']);
    expect(bb.keys('510300.SH')).toEqual(['indicator.cyc13']);
    expect(bb.keys('159915.SZ')).toEqual([]);

    expect(bb.delete(CYC13_KEY, '510300.SH')).toBe(true);
    expect(bb.delete(CYC13_KEY, '510300.SH')).toBe(false);
    expect(bb.has(CYC13_KEY, '510300.SH')).toBe(false);
    // Global and sibling remain unaffected
    expect(bb.get(CYC13_KEY)).toBe(3200.5);
    expect(bb.get(CYC13_KEY, '510500.SH')).toBe(6.88);
    expect(bb.scopedSecurities()).toEqual(['510500.SH']);

    bb.clear('510500.SH');
    expect(bb.has(CYC13_KEY, '510500.SH')).toBe(false);
    expect(bb.get(CYC13_KEY)).toBe(3200.5);

    bb.clear();
    expect(bb.has(CYC13_KEY)).toBe(false);
  });

  it('builds deterministic param-aware keys via createContextOpinionKey (context-prefetch upgrade)', () => {
    const keyNoParams = createContextOpinionKey<RegimeSnapshot>(
      'plugin.regime.shanghai',
    );
    expect(keyNoParams.id).toBe('contextOpinion.plugin.regime.shanghai');

    const keyA = createContextOpinionKey<RegimeSnapshot>(
      'plugin.regime.volatility',
      { window: 20, mode: 'ewm' },
    );
    const keyB = createContextOpinionKey<RegimeSnapshot>(
      'plugin.regime.volatility',
      { mode: 'ewm', window: 20 },
    );
    expect(keyA.id).toBe(keyB.id);
    expect(keyA.id).toBe(
      'contextOpinion.plugin.regime.volatility:mode=ewm|window=20',
    );
  });

  it('irreversibly freezes blackboard so any downstream mutation fails closed', () => {
    const bb = new TickBlackboard();
    bb.set(MARKET_REGIME_KEY, { state: 'BULL', score: 1 });
    bb.set(CYC13_KEY, 4.21, '510300.SH');
    expect(bb.isFrozen()).toBe(false);

    const readonlyView = bb.freeze();
    expect(bb.isFrozen()).toBe(true);
    expect(Object.isFrozen(bb)).toBe(true);
    expect(bb.freeze()).toBe(readonlyView);

    // Reads continue to work accurately
    expect(readonlyView.get(MARKET_REGIME_KEY)).toEqual({
      state: 'BULL',
      score: 1,
    });
    expect(readonlyView.get(CYC13_KEY, '510300.SH')).toBe(4.21);
    expect(readonlyView.has(CYC13_KEY, '510300.SH')).toBe(true);

    // All writes on original reference and cast readonly reference fail closed
    expect(() =>
      bb.set(MARKET_REGIME_KEY, { state: 'BEAR', score: -1 }),
    ).toThrow(BlackboardFrozenError);
    expect(() => bb.set(CYC13_KEY, 9.99, '510300.SH')).toThrow(
      BlackboardFrozenError,
    );
    expect(() => bb.delete(MARKET_REGIME_KEY)).toThrow(BlackboardFrozenError);
    expect(() => bb.delete(CYC13_KEY, '510300.SH')).toThrow(
      BlackboardFrozenError,
    );
    expect(() => bb.clear('510300.SH')).toThrow(BlackboardFrozenError);
    expect(() => bb.clear()).toThrow(BlackboardFrozenError);
    expect(() =>
      (readonlyView as unknown as TickBlackboard).set(CYC13_KEY, 1.0),
    ).toThrow(BlackboardFrozenError);

    // State remains completely intact after rejected write attempts
    expect(readonlyView.get(MARKET_REGIME_KEY)).toEqual({
      state: 'BULL',
      score: 1,
    });
    expect(readonlyView.get(CYC13_KEY, '510300.SH')).toBe(4.21);
  });

  it('fails closed on invalid ContextKey ids or securityCode scopes', () => {
    expect(() => createContextKey('')).toThrow(InvalidBlackboardKeyError);
    expect(() => createContextKey('  ')).toThrow(InvalidBlackboardKeyError);
    expect(() => createContextKey(' bad')).toThrow(InvalidBlackboardKeyError);
    expect(() => createContextKey('bad\0key')).toThrow(
      InvalidBlackboardKeyError,
    );

    const bb = new TickBlackboard();
    expect(() => bb.set(CYC13_KEY, 1, '')).toThrow(InvalidBlackboardKeyError);
    expect(() => bb.set(CYC13_KEY, 1, ' 510300.SH')).toThrow(
      InvalidBlackboardKeyError,
    );
    expect(() => bb.get(CYC13_KEY, '510300\n.SH')).toThrow(
      InvalidBlackboardKeyError,
    );
    expect(() => bb.set({ id: '' }, 1)).toThrow(InvalidBlackboardKeyError);
  });
});
