import {
  InMemoryRiskLockoutRegistry,
  InvalidRiskLockoutRuleError,
  createStrategySecurityKey,
  encodeStrategySecurityKey,
  mergeLockoutIntoBuyableMask,
} from '@app/portfolio-engine';

describe('Lockout Layer ([2] InMemoryRiskLockoutRegistry)', () => {
  const key = createStrategySecurityKey('cys-cyc-dual-core', '000001.SH');
  const encodedKey = encodeStrategySecurityKey(key);
  const day1Morning = new Date('2026-06-01T02:00:00.000Z');
  const day1Afternoon = new Date('2026-06-01T06:50:00.000Z');
  const day2 = new Date('2026-06-02T01:30:00.000Z');
  const day3 = new Date('2026-06-03T01:30:00.000Z');
  const day4 = new Date('2026-06-04T01:30:00.000Z');
  const day5 = new Date('2026-06-05T01:30:00.000Z');

  it('handles SAME_DAY_ONLY: blocks remainder of lock day and unlocks on next trading day', () => {
    const registry = new InMemoryRiskLockoutRegistry();
    registry.lock(
      key,
      { kind: 'SAME_DAY_ONLY', reason: 'exit_today' },
      day1Morning,
    );

    expect(registry.isBuyBlocked(key, day1Morning)).toBe(true);
    registry.onTick(day1Afternoon, new Set(), false);
    expect(registry.isBuyBlocked(key, day1Afternoon)).toBe(true);

    registry.onTick(day2, new Set(), true);
    expect(registry.isBuyBlocked(key, day2)).toBe(false);
    expect(registry.getActiveLocks(key)).toEqual([]);
  });

  it('handles COOLDOWN_TRADING_DAYS: blocks N trading days, unlocks after N full days, and fails closed for N <= 0', () => {
    const registry = new InMemoryRiskLockoutRegistry();

    for (const invalidDays of [
      0,
      -1,
      -5,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
    ]) {
      expect(() =>
        registry.lock(
          key,
          {
            kind: 'COOLDOWN_TRADING_DAYS',
            tradingDays: invalidDays,
            reason: 'invalid',
          },
          day1Afternoon,
        ),
      ).toThrow(InvalidRiskLockoutRuleError);
    }

    registry.lock(
      key,
      {
        kind: 'COOLDOWN_TRADING_DAYS',
        tradingDays: 3,
        reason: 'stop_loss_cooldown',
      },
      day1Afternoon,
    );

    expect(registry.isBuyBlocked(key, day1Afternoon)).toBe(true);

    // Same-day tick must not decrement cooldown counter
    registry.onTick(day1Afternoon, new Set(), false);
    expect(registry.isBuyBlocked(key, day1Afternoon)).toBe(true);

    // Trading days 1, 2, 3 after lock remain blocked
    registry.onTick(day2, new Set(), true);
    expect(registry.isBuyBlocked(key, day2)).toBe(true);

    registry.onTick(day3, new Set(), true);
    expect(registry.isBuyBlocked(key, day3)).toBe(true);

    registry.onTick(day4, new Set(), true);
    expect(registry.isBuyBlocked(key, day4)).toBe(true);

    // After 3 full trading days have passed (day 5 morning), unlock
    registry.onTick(day5, new Set(), true);
    expect(registry.isBuyBlocked(key, day5)).toBe(false);
  });

  it('handles UNTIL_SIGNAL_RESETS: stays locked across trading days until key drops out of activeAlphaKeys', () => {
    const registry = new InMemoryRiskLockoutRegistry();
    registry.lock(
      key,
      { kind: 'UNTIL_SIGNAL_RESETS', reason: 'prevent_rebuy_same_wave' },
      day1Afternoon,
    );

    // Remains locked while key stays in activeAlphaKeys even across trading days
    registry.onTick(day2, new Set([encodedKey]), true);
    expect(registry.isBuyBlocked(key, day2)).toBe(true);

    registry.onTick(day3, new Set([encodedKey]), true);
    expect(registry.isBuyBlocked(key, day3)).toBe(true);

    // Drops out of activeAlphaKeys -> unlocks immediately
    registry.onTick(day4, new Set(), true);
    expect(registry.isBuyBlocked(key, day4)).toBe(false);
  });

  it('builds non-mutating buyableMask and supports deterministic snapshot/restore', () => {
    const registry = new InMemoryRiskLockoutRegistry();
    const blockedKey = createStrategySecurityKey(
      'sector-rotation',
      '510300.SH',
    );
    registry.lock(
      blockedKey,
      { kind: 'COOLDOWN_TRADING_DAYS', tradingDays: 2, reason: 'atr_stop' },
      day1Afternoon,
    );

    const tradableMask = new Map<string, boolean>([
      ['510300.SH', true],
      ['510500.SH', true],
      ['159915.SZ', false],
    ]);

    const buyable = mergeLockoutIntoBuyableMask(
      registry,
      'sector-rotation',
      tradableMask,
      day1Afternoon,
    );

    expect(buyable.get('510300.SH')).toBe(false);
    expect(buyable.get('510500.SH')).toBe(true);
    expect(buyable.get('159915.SZ')).toBe(false);
    // Input tradableMask must remain completely untouched
    expect(tradableMask.get('510300.SH')).toBe(true);
    expect(tradableMask.get('159915.SZ')).toBe(false);

    const snap = registry.snapshot();
    const cloned = registry.clone();
    registry.unlock(blockedKey);
    expect(registry.isBuyBlocked(blockedKey, day1Afternoon)).toBe(false);
    expect(cloned.isBuyBlocked(blockedKey, day1Afternoon)).toBe(true);

    registry.restore(snap);
    expect(registry.isBuyBlocked(blockedKey, day1Afternoon)).toBe(true);
  });
});
