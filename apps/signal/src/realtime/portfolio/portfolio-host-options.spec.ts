import type { ContextBlackboardEvaluator } from '@app/portfolio-engine';
import { StoredDefinitionCompileError } from '@app/strategy';
import {
  assertAssemblyIncludesOffenseSecurity,
  resolveActiveLedgerEpoch,
  resolveAuthoritativeSecuritySources,
  resolvePortfolioAssemblyOptions,
} from './portfolio-host-options';
import { makePortfolioAssemblyDefinition } from './__fixtures__/portfolio-host-test-helpers';

describe('portfolio-host-options', () => {
  describe('resolveAuthoritativeSecuritySources (fail-fast multi-source contract)', () => {
    it('returns defSources directly when strategy declares a single source', () => {
      const result = resolveAuthoritativeSecuritySources(
        '510300.SH',
        ['qmt'],
        new Map(),
      );
      expect(result.allSources).toEqual(['qmt']);
      expect(result.pinnedRealtimeSources).toBeNull();
    });

    it('uses explicit sourcesBySecurity entry and pins realtime sources', () => {
      const result = resolveAuthoritativeSecuritySources(
        '000001.SH',
        ['qmt', 'tdx'],
        new Map([['000001.SH', ['qmt']]]),
      );
      expect(result.allSources).toEqual(['qmt']);
      expect([...result.pinnedRealtimeSources!]).toEqual(['qmt']);
    });

    it('fails fast when multi-source strategy omits sourcesBySecurity for a security (no disk CanonicalPolicy fallback)', () => {
      expect(() =>
        resolveAuthoritativeSecuritySources(
          '880003',
          ['qmt', 'tdx'],
          new Map([['000001.SH', ['qmt']]]),
        ),
      ).toThrow(
        /Multi-source portfolio strategy.*requires explicit options\.sourcesBySecurity.*880003/,
      );
    });
  });

  describe('resolvePortfolioAssemblyOptions', () => {
    it('rejects invalid lotSizeBySecurity and invalid sourcesBySecurity instead of silently ignoring', () => {
      expect(() =>
        resolvePortfolioAssemblyOptions({
          assemblyId: 'test.assembly',
          options: {
            lotSizeBySecurity: { '000001.SH': 0 },
          },
        }),
      ).toThrow(StoredDefinitionCompileError);

      expect(() =>
        resolvePortfolioAssemblyOptions({
          assemblyId: 'test.assembly',
          options: {
            sourcesBySecurity: { '000001.SH': ['unknown_src'] },
          },
        }),
      ).toThrow(StoredDefinitionCompileError);
    });

    it('accepts validated lotSizeBySecurity, sourcesBySecurity, and trimmed offenseSecurityCode', () => {
      const resolved = resolvePortfolioAssemblyOptions({
        assemblyId: 'test.assembly',
        options: {
          offenseSecurityCode: '  000001.SH  ',
          lotSizeBySecurity: { '000001.SH': 1 },
          sourcesBySecurity: { '000001.SH': ['qmt'], '880003': 'tdx' },
        },
      });
      expect(resolved.offenseSecurityCode).toBe('000001.SH');
      expect(resolved.lotSizeBySecurity.get('000001.SH')).toBe(1);
      expect(resolved.sourcesBySecurity.get('880003')).toEqual(['tdx']);
    });
  });

  describe('assertAssemblyIncludesOffenseSecurity', () => {
    it('validates ContextBlackboardEvaluator.securityCodes cleanly without type-cast hacks', () => {
      const baseStrategy = {
        strategyId: 's1',
        schedule: {
          strategyId: 's1',
          decisionTicks: ['MARKET_CLOSE_1500' as const],
          exitTicks: [],
        },
        universeCodes: ['000001.SH'],
        optimizer: { optimize: () => [] },
      };
      const evaluator: ContextBlackboardEvaluator = {
        id: 'eval-1',
        securityCodes: ['510300.SH'],
        evaluate: () => undefined,
      };
      expect(() =>
        assertAssemblyIncludesOffenseSecurity({
          assemblyId: 'a1',
          offenseSecurityCode: '000001.SH',
          strategies: [baseStrategy],
          exitPrewarmBindings: [{ universeCodes: ['000001.SH'] }],
          contextEvaluators: [evaluator],
        }),
      ).toThrow(/contextEvaluators/);
    });
  });

  describe('resolveActiveLedgerEpoch', () => {
    it('returns null when no definition specifies ledgerEpoch or effectiveFrom', () => {
      const def = makePortfolioAssemblyDefinition({
        definitionId: 1,
        versionId: 1,
        assemblyId: 'a1',
        universe: [{ id: 1, code: '510300.SH' }],
      });
      expect(resolveActiveLedgerEpoch([def])).toBeNull();
    });

    it('resolves YYYY-MM-DD and effectiveFrom alias deterministically', () => {
      const defDate = makePortfolioAssemblyDefinition({
        definitionId: 1,
        versionId: 1,
        assemblyId: 'a1',
        universe: [{ id: 1, code: '510300.SH' }],
        ledgerEpoch: '2026-12-10',
      });
      const parsed = resolveActiveLedgerEpoch([defDate]);
      expect(parsed).toEqual({
        raw: '2026-12-10',
        epochMs: Date.parse('2026-12-10T00:00:00.000+08:00'),
        isDateOnly: true,
      });

      const defAlias = makePortfolioAssemblyDefinition({
        definitionId: 2,
        versionId: 1,
        assemblyId: 'a2',
        universe: [{ id: 1, code: '510300.SH' }],
        options: { effectiveFrom: '2026-12-11T10:30:00+08:00' },
      });
      const parsedAlias = resolveActiveLedgerEpoch([defDate, defAlias]);
      expect(parsedAlias).toEqual({
        raw: '2026-12-11T10:30:00+08:00',
        epochMs: Date.parse('2026-12-11T10:30:00+08:00'),
        isDateOnly: false,
      });
    });
  });
});
