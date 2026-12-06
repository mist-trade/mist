import { DataSource } from '@app/shared-data';
import type { K } from '@app/shared-data';
import { prepareMarketData } from './market-data-pipeline';
import {
  createCanonicalStrategyBar,
  mapKToStrategyBar,
  resolveSuspendFlag,
} from './k-strategy-bar-mapper';

/**
 * Source-mapping guard.
 *
 * Every persisted `k.source` value must survive both translation points:
 *   - `prepareMarketData` (indicator / visual / strategy pipeline)
 *   - `mapKToStrategyBar` (historical replay mapping)
 *
 * The failure mode is silent: an unmapped source returns null and the bar is
 * dropped, so the SQL hits rows but the HTTP response is `data: []` with no log.
 * Production hit exactly this for `vendor_a` on 2026-10-24.
 */
// `canonical` is a backtest run marker, never a persisted k.source value.
const PERSISTED_SOURCES = Object.values(DataSource).filter(
  (source) => source !== DataSource.CANONICAL,
);

function kRow(source: string): K {
  return {
    id: 1,
    security: { id: 5, code: '000001' } as never,
    securityId: 5,
    source: source as never,
    period: 30,
    timestamp: new Date(Date.UTC(2026, 8, 29, 2, 0)),
    open: '3900.00' as unknown as number,
    high: '3905.00' as unknown as number,
    low: '3895.00' as unknown as number,
    close: '3902.00' as unknown as number,
    volume: '100.00000000',
    amount: '100.00000000',
  } as unknown as K;
}

describe('source mapping guard', () => {
  it.each(PERSISTED_SOURCES)(
    'prepareMarketData keeps %s bars instead of dropping them',
    (source) => {
      const out = prepareMarketData({
        rawBars: [kRow(source)],
        period: 30,
        requiredBars: 1,
      });

      expect(out.droppedKlines).toBe(0);
      expect(out.projected).toHaveLength(1);
      expect(out.projected[0].rawBar.source).toBe(source);
    },
  );

  it.each(PERSISTED_SOURCES)(
    'mapKToStrategyBar maps %s without throwing',
    (source) => {
      const bar = mapKToStrategyBar(kRow(source));
      expect(bar.source).toBe(source);
    },
  );

  it('still drops a source outside the enum', () => {
    const out = prepareMarketData({
      rawBars: [kRow('mystery')],
      period: 30,
      requiredBars: 1,
    });

    expect(out.droppedKlines).toBe(1);
    expect(out.projected).toHaveLength(0);
  });

  it('still rejects a source outside the enum in the historical mapper', () => {
    expect(() => mapKToStrategyBar(kRow('mystery'))).toThrow(
      /unsupported historical strategy source/,
    );
  });

  it('ignores array index when passed as [k].map(mapKToStrategyBar)', () => {
    const bars = [kRow(DataSource.QMT)].map(mapKToStrategyBar);
    expect(bars).toHaveLength(1);
    expect(bars[0].source).toBe(DataSource.QMT);
    expect(bars[0].securityCode).toBe('000001');
  });

  it('rejects uninitialized k.security.code and mismatched relation vs explicit securityCode', () => {
    const emptyRelationRow = {
      ...kRow(DataSource.QMT),
      security: { id: 5, code: '' } as never,
    } as unknown as K;
    expect(() =>
      mapKToStrategyBar(emptyRelationRow, { securityCode: '000001' }),
    ).toThrow(/non-empty security\.code/);

    const mismatchedRow = {
      ...kRow(DataSource.QMT),
      security: { id: 5, code: '000001.SH' } as never,
    } as unknown as K;
    expect(() =>
      mapKToStrategyBar(mismatchedRow, { securityCode: '000001.SZ' }),
    ).toThrow(/securityCode mismatch/);

    const matchedBar = mapKToStrategyBar(mismatchedRow, {
      securityCode: '000001',
    });
    expect(matchedBar.securityCode).toBe('000001.SH');
  });

  it('propagates explicit securityCode and retains 4 decimals for ETF 520500.SH', () => {
    const etfRow = {
      ...kRow(DataSource.QMT),
      security: undefined,
      open: '1.2345' as unknown as number,
      high: '1.2345' as unknown as number,
      low: '1.2345' as unknown as number,
      close: '1.2345' as unknown as number,
    } as unknown as K;

    const bar = mapKToStrategyBar(etfRow, { securityCode: '520500.SH' });
    expect(bar.securityCode).toBe('520500.SH');
    expect(bar.open).toBe(1.2345);
    expect(bar.high).toBe(1.2345);
    expect(bar.low).toBe(1.2345);
    expect(bar.close).toBe(1.2345);
    expect('isSuspended' in bar).toBe(false);
  });

  it('resolves suspendFlag deterministically and omits isSuspended when absent', () => {
    expect(resolveSuspendFlag(null)).toBeUndefined();
    expect(resolveSuspendFlag(undefined)).toBeUndefined();
    expect(resolveSuspendFlag(0)).toBe(false);
    expect(resolveSuspendFlag('0')).toBe(false);
    expect(resolveSuspendFlag(1)).toBe(true);
    expect(resolveSuspendFlag('2')).toBe(true);
    expect(() => resolveSuspendFlag('bad')).toThrow(TypeError);
    expect(() => resolveSuspendFlag('')).toThrow(TypeError);
    expect(() => resolveSuspendFlag(Number.NaN)).toThrow(TypeError);

    const omitted = createCanonicalStrategyBar({
      securityId: 1,
      securityCode: '000001',
      source: 'tdx',
      period: 1440,
      timestamp: new Date(Date.UTC(2026, 8, 29, 0, 0)),
      open: 10,
      high: 11,
      low: 9,
      close: 10.5,
      volume: '100',
      amount: '1000',
    });
    expect('isSuspended' in omitted).toBe(false);

    const suspendedBar = mapKToStrategyBar({
      ...kRow(DataSource.QMT),
      kExtensionQmt: { suspendFlag: 1 } as never,
    } as unknown as K);
    expect(suspendedBar.isSuspended).toBe(true);

    const activeBar = mapKToStrategyBar({
      ...kRow(DataSource.QMT),
      kExtensionQmt: { suspendFlag: 0 } as never,
    } as unknown as K);
    expect(activeBar.isSuspended).toBe(false);

    const nullFlagBar = mapKToStrategyBar({
      ...kRow(DataSource.QMT),
      kExtensionQmt: { suspendFlag: null } as never,
    } as unknown as K);
    expect('isSuspended' in nullFlagBar).toBe(false);
  });
});
