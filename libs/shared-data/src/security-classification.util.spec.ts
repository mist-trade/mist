import { SecurityType } from './enums/security-type.enum';
import {
  ETF_SECURITY_PATTERN,
  extractSixDigitCode,
  isEtfSecurity,
  isIndexSecurity,
} from './security-classification.util';

describe('security-classification.util', () => {
  describe('extractSixDigitCode', () => {
    it('extracts 6-digit codes across bare, suffixed, and prefixed formats', () => {
      expect(extractSixDigitCode(' 510300.sh ')).toBe('510300');
      expect(extractSixDigitCode('000001.sz')).toBe('000001');
      expect(extractSixDigitCode('430047.bj')).toBe('430047');
      expect(extractSixDigitCode('SH510300')).toBe('510300');
      expect(extractSixDigitCode('sz159915')).toBe('159915');
      expect(extractSixDigitCode(' bj430047 ')).toBe('430047');
      expect(extractSixDigitCode('399006')).toBe('399006');
      expect(extractSixDigitCode('abc')).toBe('ABC');
    });
  });

  describe('isEtfSecurity', () => {
    it('matches standard SH and SZ ETF codes across bare, suffixed, and prefixed formats and rejects non-ETFs', () => {
      expect(ETF_SECURITY_PATTERN.test('510300')).toBe(true);
      for (const code of [
        '510300.SH',
        'SH510300',
        'sh510300',
        '520500.SH',
        '530060.SH',
        '551800.SH',
        '563000.SH',
        '588000.SH',
        '589000.SH',
        '159915.SZ',
        'SZ159915',
        'sz159915',
        '510050',
      ]) {
        expect(isEtfSecurity(code)).toBe(true);
      }

      for (const code of [
        '000001.SH',
        '000001.SZ',
        '399006.SZ',
        '600519.SH',
        '300502.SZ',
        '500001.SH',
        '540001.SH',
      ]) {
        expect(isEtfSecurity(code)).toBe(false);
      }
    });
  });

  describe('isIndexSecurity', () => {
    it('returns true when securityType is explicitly SecurityType.INDEX', () => {
      expect(isIndexSecurity('CUSTOM_IDX', SecurityType.INDEX)).toBe(true);
      expect(isIndexSecurity('000001', SecurityType.INDEX)).toBe(true);
    });

    it('matches SH, SZ, BJ index symbols with prefix/suffix and case normalization', () => {
      for (const symbol of [
        '000001.SH',
        ' 000688.sh ',
        '880003.SH',
        '881001.SH',
        'SH000001',
        'SH880003',
        'SH881001',
        '399006.SZ',
        '399001.sz',
        'SZ399006',
        '899050.BJ',
        'BJ899050',
      ]) {
        expect(isIndexSecurity(symbol)).toBe(true);
      }
    });

    it('matches unambiguous bare 6-digit index codes and rejects bare 000xxx', () => {
      for (const symbol of ['399006', '880003', '881001', '899050']) {
        expect(isIndexSecurity(symbol)).toBe(true);
      }
      expect(isIndexSecurity('000001')).toBe(false);
      expect(isIndexSecurity('000688')).toBe(false);
      expect(isIndexSecurity('')).toBe(false);
      expect(isIndexSecurity('   ')).toBe(false);
    });

    it('strictly rejects stocks and ETFs (red-line guard)', () => {
      for (const nonIndex of [
        '000001.SZ',
        '000688.SZ',
        '510300.SH',
        '520500.SH',
        '159915.SZ',
        '600519.SH',
        '300502.SZ',
      ]) {
        expect(isIndexSecurity(nonIndex)).toBe(false);
        expect(isIndexSecurity(nonIndex, SecurityType.STOCK)).toBe(false);
      }
    });
  });
});
