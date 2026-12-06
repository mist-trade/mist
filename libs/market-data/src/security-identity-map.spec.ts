import {
  SecurityIdentityMap,
  securityCodesMatch,
} from './security-identity-map';

describe('SecurityIdentityMap', () => {
  it('supports bidirectional registration, lookup, and bare/qualified canonical fallback', () => {
    const map = SecurityIdentityMap.fromEntries([
      { securityId: 1, securityCode: '000001' },
      { securityId: 2, securityCode: '510300.SH' },
    ]);

    expect(map.size).toBe(2);
    expect(map.requireCode(1)).toBe('000001');
    expect(map.requireId('000001')).toBe(1);
    expect(map.requireId('000001.SH')).toBe(1);
    expect(map.requireCode(2)).toBe('510300.SH');
    expect(map.requireId('510300')).toBe(2);
    expect(map.requireId('510300.sh')).toBe(2);

    // Upgrading bare code registration to exchange-qualified for same id is idempotent
    map.register(1, '000001.SH');
    expect(map.requireCode(1)).toBe('000001.SH');
    expect(map.requireId('000001.SH')).toBe(1);
  });

  it('throws strictly on missing entries, conflicts, and ambiguous canonical lookups', () => {
    const map = new SecurityIdentityMap();
    expect(() => map.requireId('600519.SH')).toThrow(/missing securityId/);
    expect(() => map.requireCode(99)).toThrow(/missing securityCode/);

    map.register(10, '000001.SH');
    map.register(11, '000001.SZ');

    expect(map.requireId('000001.SH')).toBe(10);
    expect(map.requireId('000001.SZ')).toBe(11);
    expect(() => map.requireId('000001')).toThrow(/ambiguous/);

    expect(() => map.register(10, '600519.SH')).toThrow(/conflict/);
    expect(() => map.register(12, '000001.SH')).toThrow(/conflict/);
    expect(() => map.register(0, '000001.SH')).toThrow(/positive safe integer/);
    expect(() => map.register(12, '  ')).toThrow(/non-empty string/);
  });

  it('matches security codes while preventing cross-exchange collisions', () => {
    expect(securityCodesMatch('000001.SH', '000001.SH')).toBe(true);
    expect(securityCodesMatch('000001.SH', '000001')).toBe(true);
    expect(securityCodesMatch('000001.SH', '000001.SZ')).toBe(false);
    expect(securityCodesMatch('880003', '000001.SH')).toBe(false);
  });
});
