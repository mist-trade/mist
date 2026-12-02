import { EtfAssetClass } from '@app/shared-data';
import {
  EtfBasicImportError,
  classifyEtfAssetClass,
  classifyEtfThemeGroup,
  extractTrackingIndexFromCname,
  normalizeOptionalEtfDate,
  transformEtfBasicRows,
  type EtfBasicRawRow,
} from './etf-basic-import';
import { ETF_THEME_GROUPS } from './etf-basic-import.constants';

function makeRawRow(overrides: Partial<EtfBasicRawRow> = {}): EtfBasicRawRow {
  return {
    ts_code: '512880.SH',
    csname: null,
    extname: null,
    cname: '国泰中证全指证券公司交易型开放式指数证券投资基金',
    etf_type: '股票型',
    index_code: null,
    index_name: null,
    setup_date: '2016-07-26 00:00:00',
    list_date: '2016-08-08 00:00:00',
    list_status: null,
    exchange: 'E',
    mgr_name: '国泰基金管理有限公司',
    custod_name: '中国建设银行股份有限公司',
    mgt_fee: 0.5,
    ...overrides,
  };
}

describe('etf-basic-import pure domain transform', () => {
  describe('normalizeOptionalEtfDate', () => {
    it('normalizes Date, YYYYMMDD, YYYY-MM-DD, and YYYY-MM-DD HH:mm:ss', () => {
      expect(normalizeOptionalEtfDate(new Date('2026-03-30T00:00:00Z'))).toBe(
        '2026-03-30',
      );
      expect(normalizeOptionalEtfDate(20260330)).toBe('2026-03-30');
      expect(normalizeOptionalEtfDate('20260330')).toBe('2026-03-30');
      expect(normalizeOptionalEtfDate('2026-03-30')).toBe('2026-03-30');
      expect(normalizeOptionalEtfDate('2026-03-30 00:00:00')).toBe(
        '2026-03-30',
      );
    });

    it('maps null, undefined, empty string, and NaT/NaN/None literals to null', () => {
      expect(normalizeOptionalEtfDate(null)).toBeNull();
      expect(normalizeOptionalEtfDate(undefined)).toBeNull();
      expect(normalizeOptionalEtfDate('')).toBeNull();
      expect(normalizeOptionalEtfDate('NaT')).toBeNull();
      expect(normalizeOptionalEtfDate(' nat ')).toBeNull();
      expect(normalizeOptionalEtfDate('NaN')).toBeNull();
      expect(normalizeOptionalEtfDate('None')).toBeNull();
      expect(normalizeOptionalEtfDate('NULL')).toBeNull();
    });

    it('throws EtfBasicImportError on invalid calendar dates and bad types', () => {
      expect(() => normalizeOptionalEtfDate('2026-02-30')).toThrow(
        EtfBasicImportError,
      );
      expect(() => normalizeOptionalEtfDate('not-a-date')).toThrow(
        EtfBasicImportError,
      );
      expect(() => normalizeOptionalEtfDate(123)).toThrow(EtfBasicImportError);
      expect(() => normalizeOptionalEtfDate(new Date('invalid'))).toThrow(
        EtfBasicImportError,
      );
      expect(() => normalizeOptionalEtfDate({} as never)).toThrow(
        EtfBasicImportError,
      );
    });
  });

  describe('extractTrackingIndexFromCname', () => {
    it('strips manager prefix and trailing ETF suffixes to group peer ETFs identically', () => {
      expect(
        extractTrackingIndexFromCname(
          '国泰中证全指证券公司交易型开放式指数证券投资基金',
          '国泰基金管理有限公司',
        ),
      ).toBe('中证全指证券公司');
      expect(
        extractTrackingIndexFromCname(
          '华宝中证全指证券公司交易型开放式指数证券投资基金',
          '华宝基金管理有限公司',
        ),
      ).toBe('中证全指证券公司');
      expect(
        extractTrackingIndexFromCname(
          '汇添富中证全指证券公司交易型开放式指数证券投资基金',
          '汇添富基金管理股份有限公司',
        ),
      ).toBe('中证全指证券公司');
      expect(
        extractTrackingIndexFromCname(
          '华泰柏瑞南方东英恒生科技交易型开放式指数证券投资基金(QDII)',
          '华泰柏瑞基金管理有限公司',
        ),
      ).toBe('南方东英恒生科技');
    });

    it('falls back to ETF_MANAGER_SHORT_PREFIXES when mgrName is null and strips trailing class suffixes', () => {
      expect(
        extractTrackingIndexFromCname(
          '易方达创业板交易型开放式指数证券投资基金-A(退市)',
          null,
        ),
      ).toBe('创业板');
      expect(extractTrackingIndexFromCname('   ', null)).toBeNull();
    });

    it('caps extracted tracking index name at 128 characters', () => {
      const longBody = '半导体'.repeat(60);
      const result = extractTrackingIndexFromCname(
        `国泰${longBody}交易型开放式指数证券投资基金`,
        '国泰基金管理有限公司',
      );
      expect(result).toHaveLength(128);
    });
  });

  describe('classifyEtfAssetClass & classifyEtfThemeGroup', () => {
    it('classifies all 7 asset classes and 18 theme groups deterministically', () => {
      expect(
        classifyEtfAssetClass('货币型', '华宝现金添益交易型货币市场基金'),
      ).toBe(EtfAssetClass.MONEY_ETF);
      expect(
        classifyEtfAssetClass(
          '债券型',
          '海富通中证短融交易型开放式指数证券投资基金',
        ),
      ).toBe(EtfAssetClass.BOND_ETF);
      expect(
        classifyEtfAssetClass('其他', '华安黄金易交易型开放式证券投资基金'),
      ).toBe(EtfAssetClass.COMMODITY_ETF);
      expect(
        classifyEtfAssetClass(
          '股票型',
          '华夏恒生科技交易型开放式指数证券投资基金(QDII)',
        ),
      ).toBe(EtfAssetClass.CROSS_BORDER_ETF);
      expect(
        classifyEtfAssetClass(
          '股票型',
          '华夏中证A500交易型开放式指数证券投资基金',
        ),
      ).toBe(EtfAssetClass.BROAD_ETF);
      // Broad index qualified with a sector/theme must classify as SECTOR_ETF
      expect(
        classifyEtfAssetClass(
          '股票型',
          '广发沪深300医药卫生交易型开放式指数证券投资基金',
        ),
      ).toBe(EtfAssetClass.SECTOR_ETF);
      expect(classifyEtfAssetClass('混合型', '未知基金')).toBe(
        EtfAssetClass.OTHER_ETF,
      );

      expect(
        classifyEtfThemeGroup(
          EtfAssetClass.SECTOR_ETF,
          '中证全指证券公司',
          '国泰中证全指证券公司ETF',
        ),
      ).toBe(ETF_THEME_GROUPS.BROKER_FIN);
      expect(
        classifyEtfThemeGroup(
          EtfAssetClass.SECTOR_ETF,
          '中证全指半导体产品与设备',
          '国联安中证全指半导体ETF',
        ),
      ).toBe(ETF_THEME_GROUPS.SEMI_TECH);
      expect(
        classifyEtfThemeGroup(
          EtfAssetClass.SECTOR_ETF,
          '中证人工智能主题',
          '华夏中证人工智能主题ETF',
        ),
      ).toBe(ETF_THEME_GROUPS.AI_SOFTWARE);
      expect(
        classifyEtfThemeGroup(
          EtfAssetClass.SECTOR_ETF,
          '中证5G通信主题',
          '华夏中证5G通信主题ETF',
        ),
      ).toBe(ETF_THEME_GROUPS.COMM_TELECOM);
      expect(
        classifyEtfThemeGroup(
          EtfAssetClass.SECTOR_ETF,
          '中证机器人',
          '华夏中证机器人ETF',
        ),
      ).toBe(ETF_THEME_GROUPS.ROBOT_AUTO);
      expect(
        classifyEtfThemeGroup(
          EtfAssetClass.SECTOR_ETF,
          '中证光伏产业',
          '华泰柏瑞中证光伏产业ETF',
        ),
      ).toBe(ETF_THEME_GROUPS.NEW_ENERGY);
      expect(
        classifyEtfThemeGroup(
          EtfAssetClass.SECTOR_ETF,
          '中证医疗',
          '华宝中证医疗ETF',
        ),
      ).toBe(ETF_THEME_GROUPS.PHARMA_HEALTH);
      expect(
        classifyEtfThemeGroup(
          EtfAssetClass.SECTOR_ETF,
          '中证主要消费',
          '汇添富中证主要消费ETF',
        ),
      ).toBe(ETF_THEME_GROUPS.CONSUMER);
      expect(
        classifyEtfThemeGroup(
          EtfAssetClass.SECTOR_ETF,
          '中证军工',
          '国泰中证军工ETF',
        ),
      ).toBe(ETF_THEME_GROUPS.DEFENSE_AERO);
      expect(
        classifyEtfThemeGroup(
          EtfAssetClass.SECTOR_ETF,
          '中证细分有色金属产业主题',
          '南方中证申万有色金属ETF',
        ),
      ).toBe(ETF_THEME_GROUPS.CYCLICAL_RESOURCE);
      expect(
        classifyEtfThemeGroup(
          EtfAssetClass.SECTOR_ETF,
          '中证基建工程',
          '广发中证基建工程ETF',
        ),
      ).toBe(ETF_THEME_GROUPS.INFRA_UTILITY);
      expect(
        classifyEtfThemeGroup(
          EtfAssetClass.SECTOR_ETF,
          '中证红利低波动',
          '华泰柏瑞中证红利低波动ETF',
        ),
      ).toBe(ETF_THEME_GROUPS.DIVIDEND_VALUE);
      expect(
        classifyEtfThemeGroup(
          EtfAssetClass.SECTOR_ETF,
          '中证小盘成长',
          '中证小盘成长ETF',
        ),
      ).toBe(ETF_THEME_GROUPS.OTHER);
      expect(
        classifyEtfThemeGroup(EtfAssetClass.BROAD_ETF, '沪深300', '沪深300ETF'),
      ).toBe(ETF_THEME_GROUPS.BROAD_INDEX);
      expect(
        classifyEtfThemeGroup(
          EtfAssetClass.CROSS_BORDER_ETF,
          '恒生科技',
          '恒生科技ETF',
        ),
      ).toBe(ETF_THEME_GROUPS.CROSS_BORDER);
      expect(
        classifyEtfThemeGroup(EtfAssetClass.BOND_ETF, '中证短融', '短融ETF'),
      ).toBe(ETF_THEME_GROUPS.FIXED_INCOME);
      expect(
        classifyEtfThemeGroup(EtfAssetClass.MONEY_ETF, '现金添益', '银华日利'),
      ).toBe(ETF_THEME_GROUPS.MONEY_MARKET);
      expect(
        classifyEtfThemeGroup(EtfAssetClass.COMMODITY_ETF, '黄金', '黄金ETF'),
      ).toBe(ETF_THEME_GROUPS.COMMODITY);
      expect(
        classifyEtfThemeGroup(EtfAssetClass.OTHER_ETF, '其他', '其他ETF'),
      ).toBe(ETF_THEME_GROUPS.OTHER);
    });
  });

  describe('transformEtfBasicRows', () => {
    it('handles real Parquet quirks: null index_code, constant exchange E, NaT dates, and 530/551/520 segments', () => {
      const securityIds = new Map<string, number>([
        ['512880', 101],
        ['512000', 102],
        ['560400', 103],
        ['530060', 104],
        ['551800', 105],
        ['520790', 106],
      ]);

      const result = transformEtfBasicRows(
        [
          makeRawRow({
            ts_code: '512880.SH',
            etf_type: '股票型',
            cname: '国泰中证全指证券公司交易型开放式指数证券投资基金',
            mgr_name: '国泰基金管理有限公司',
          }),
          makeRawRow({
            ts_code: '512000.SH',
            etf_type: '股票型',
            cname: '华宝中证全指证券公司交易型开放式指数证券投资基金',
            mgr_name: '华宝基金管理有限公司',
          }),
          makeRawRow({
            ts_code: '560400.SH',
            etf_type: '股票型',
            cname: '汇添富中证全指证券公司交易型开放式指数证券投资基金',
            mgr_name: '汇添富基金管理股份有限公司',
          }),
          makeRawRow({
            ts_code: '530060.SH',
            etf_type: '股票型',
            cname: '易方达上证科创板综合交易型开放式指数证券投资基金',
            mgr_name: '易方达基金管理有限公司',
            list_date: '2026-03-30 00:00:00',
          }),
          makeRawRow({
            ts_code: '551800.SH',
            etf_type: '债券型',
            cname: '博时上证基准做市公司债交易型开放式指数证券投资基金',
            mgr_name: '博时基金管理有限公司',
            list_date: 'NaT',
          }),
          makeRawRow({
            ts_code: '520790.SH',
            etf_type: '股票型',
            cname: '华夏港股通医疗健康交易型开放式指数证券投资基金',
            mgr_name: '华夏基金管理有限公司',
            mgt_fee: '0.5',
          }),
          // Malformed 7-digit delisted code -> skippedInvalidCodeRows
          makeRawRow({ ts_code: '5012011.SH', etf_type: '股票型' }),
          // Non-ETF funds -> skippedNonEtfRows
          makeRawRow({ ts_code: '150019.SZ', etf_type: '股票型' }),
          makeRawRow({ ts_code: '501018.SH', etf_type: '其他' }),
          makeRawRow({ ts_code: '158001.SZ', etf_type: '其他' }),
        ],
        securityIds,
      );

      expect(result.missingSecurities).toEqual([]);
      expect(result.summary.inputRows).toBe(10);
      expect(result.summary.validEtfRows).toBe(6);
      expect(result.summary.skippedInvalidCodeRows).toBe(1);
      expect(result.summary.skippedNonEtfRows).toBe(3);
      expect(result.summary.nullListDateRows).toBe(1);
      expect(result.summary.fallbackTrackingIndexRows).toBe(6);

      const byCode = new Map(result.rows.map((r) => [r.tsCode, r]));
      expect(byCode.get('512880.SH')?.trackingIndexCode).toBe(
        'NAME:中证全指证券公司',
      );
      expect(byCode.get('512000.SH')?.trackingIndexCode).toBe(
        'NAME:中证全指证券公司',
      );
      expect(byCode.get('560400.SH')?.trackingIndexCode).toBe(
        'NAME:中证全指证券公司',
      );
      expect(byCode.get('512880.SH')?.exchange).toBe('SH');
      expect(byCode.get('512880.SH')?.assetClass).toBe(
        EtfAssetClass.SECTOR_ETF,
      );
      expect(byCode.get('512880.SH')?.themeGroup).toBe(
        ETF_THEME_GROUPS.BROKER_FIN,
      );
      expect(byCode.get('530060.SH')?.assetClass).toBe(EtfAssetClass.BROAD_ETF);
      expect(byCode.get('530060.SH')?.themeGroup).toBe(
        ETF_THEME_GROUPS.BROAD_INDEX,
      );
      expect(byCode.get('530060.SH')?.listDate).toBe('2026-03-30');
      expect(byCode.get('551800.SH')?.assetClass).toBe(EtfAssetClass.BOND_ETF);
      expect(byCode.get('551800.SH')?.themeGroup).toBe(
        ETF_THEME_GROUPS.FIXED_INCOME,
      );
      expect(byCode.get('551800.SH')?.listDate).toBeNull();
      expect(byCode.get('520790.SH')?.assetClass).toBe(
        EtfAssetClass.CROSS_BORDER_ETF,
      );
      expect(byCode.get('520790.SH')?.themeGroup).toBe(
        ETF_THEME_GROUPS.CROSS_BORDER,
      );
      expect(byCode.get('520790.SH')?.mgtFee).toBe('0.5000');
    });

    it('prefers official index_code over derived NAME fallback and derives SZ exchange', () => {
      const result = transformEtfBasicRows(
        [
          makeRawRow({
            ts_code: '159841.sz',
            etf_type: '股票型',
            cname: '天弘中证全指证券公司交易型开放式指数证券投资基金',
            index_code: '399975.sz',
            index_name: '中证全指证券公司指数',
          }),
        ],
        new Map([['159841', 201]]),
      );

      expect(result.summary.fallbackTrackingIndexRows).toBe(0);
      expect(result.rows[0]).toMatchObject({
        securityId: 201,
        canonicalCode: '159841',
        tsCode: '159841.SZ',
        exchange: 'SZ',
        trackingIndexCode: '399975.SZ',
        trackingIndexName: '中证全指证券公司指数',
      });
    });

    it('collects missingSecurities with csname -> cname displayName and returns empty rows', () => {
      const result = transformEtfBasicRows(
        [
          makeRawRow({
            ts_code: '512880.SH',
            etf_type: '股票型',
            csname: '证券ETF',
          }),
          makeRawRow({
            ts_code: '159915.SZ',
            etf_type: '股票型',
            csname: null,
            cname: '易方达创业板交易型开放式指数证券投资基金',
          }),
        ],
        new Map(),
      );

      expect(result.rows).toEqual([]);
      expect(result.missingSecurities).toEqual([
        {
          canonicalCode: '159915',
          tsCode: '159915.SZ',
          displayName: '易方达创业板交易型开放式指数证券投资基金',
        },
        {
          canonicalCode: '512880',
          tsCode: '512880.SH',
          displayName: '证券ETF',
        },
      ]);
    });

    it('fails closed on duplicate ETF codes, missing required fields, bad mgt_fee, and oversized index_code', () => {
      expect(() =>
        transformEtfBasicRows(
          [
            makeRawRow({ ts_code: '512880.SH', etf_type: '股票型' }),
            makeRawRow({ ts_code: '512880.SH', etf_type: '股票型' }),
          ],
          new Map([['512880', 1]]),
        ),
      ).toThrow(EtfBasicImportError);

      expect(() =>
        transformEtfBasicRows(
          [makeRawRow({ etf_type: '股票型', cname: '' })],
          new Map([['512880', 1]]),
        ),
      ).toThrow(EtfBasicImportError);

      expect(() =>
        transformEtfBasicRows(
          [makeRawRow({ etf_type: '' })],
          new Map([['512880', 1]]),
        ),
      ).toThrow(EtfBasicImportError);

      expect(() =>
        transformEtfBasicRows(
          [makeRawRow({ etf_type: '股票型', mgt_fee: -0.1 })],
          new Map([['512880', 1]]),
        ),
      ).toThrow(EtfBasicImportError);

      expect(() =>
        transformEtfBasicRows(
          [makeRawRow({ etf_type: '股票型', index_code: 'X'.repeat(129) })],
          new Map([['512880', 1]]),
        ),
      ).toThrow(EtfBasicImportError);
    });
  });
});
