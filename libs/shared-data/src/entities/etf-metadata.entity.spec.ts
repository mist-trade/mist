import { getMetadataArgsStorage } from 'typeorm';
import { EtfAssetClass } from '../enums/etf-asset-class.enum';
import { EtfMetadata } from './etf-metadata.entity';

describe('EtfMetadata entity metadata and defaults', () => {
  const storage = getMetadataArgsStorage();

  it('initializes nullable columns to null and non-null defaults deterministically', () => {
    const entity = new EtfMetadata();

    expect(entity.securityId).toBe(0);
    expect(entity.tsCode).toBe('');
    expect(entity.csname).toBeNull();
    expect(entity.cname).toBe('');
    expect(entity.etfType).toBe('');
    expect(entity.assetClass).toBe(EtfAssetClass.OTHER_ETF);
    expect(entity.trackingIndexCode).toBeNull();
    expect(entity.trackingIndexName).toBeNull();
    expect(entity.themeGroup).toBeNull();
    expect(entity.setupDate).toBeNull();
    expect(entity.listDate).toBeNull();
    expect(entity.listStatus).toBeNull();
    expect(entity.exchange).toBe('');
    expect(entity.mgrName).toBeNull();
    expect(entity.custodName).toBeNull();
    expect(entity.mgtFee).toBeNull();
  });

  it('exposes the exact 7 EtfAssetClass enum values', () => {
    expect(Object.values(EtfAssetClass)).toEqual([
      'SECTOR_ETF',
      'BROAD_ETF',
      'BOND_ETF',
      'MONEY_ETF',
      'COMMODITY_ETF',
      'CROSS_BORDER_ETF',
      'OTHER_ETF',
    ]);
  });

  it('maps table name, column types, lengths, indexes, and foreign key cleanly', () => {
    expect(
      storage.tables.find((table) => table.target === EtfMetadata)?.name,
    ).toBe('etf_metadata');

    const columns = storage.columns.filter(
      (column) => column.target === EtfMetadata,
    );
    const byProperty = new Map(
      columns.map((column) => [column.propertyName, column]),
    );

    expect(byProperty.get('securityId')?.options).toMatchObject({
      name: 'security_id',
      type: 'int',
    });
    expect(byProperty.get('tsCode')?.options).toMatchObject({
      name: 'ts_code',
      type: 'varchar',
      length: 20,
    });
    expect(byProperty.get('trackingIndexCode')?.options).toMatchObject({
      name: 'tracking_index_code',
      type: 'varchar',
      length: 128,
      nullable: true,
    });
    expect(byProperty.get('trackingIndexName')?.options).toMatchObject({
      name: 'tracking_index_name',
      type: 'varchar',
      length: 128,
      nullable: true,
    });
    expect(byProperty.get('assetClass')?.options).toMatchObject({
      name: 'asset_class',
      type: 'enum',
      enum: EtfAssetClass,
    });
    expect(byProperty.get('mgtFee')?.options).toMatchObject({
      name: 'mgt_fee',
      type: 'decimal',
      precision: 8,
      scale: 4,
      nullable: true,
    });
    expect(byProperty.get('createdAt')?.options).toMatchObject({
      name: 'created_at',
      type: 'datetime',
      precision: 6,
    });
    expect(byProperty.get('updatedAt')?.options).toMatchObject({
      name: 'updated_at',
      type: 'datetime',
      precision: 6,
    });

    const indexes = storage.indices.filter(
      (index) => index.target === EtfMetadata,
    );
    expect(
      indexes.map((index) => [index.name, index.columns, index.unique]),
    ).toEqual(
      expect.arrayContaining([
        ['uq_etf_metadata_security_id', ['securityId'], true],
        ['uq_etf_metadata_ts_code', ['tsCode'], true],
        ['idx_etf_metadata_asset_class', ['assetClass'], false],
        ['idx_etf_metadata_tracking_index', ['trackingIndexCode'], false],
        ['idx_etf_metadata_theme_group', ['themeGroup'], false],
        ['idx_etf_metadata_list_date', ['listDate'], false],
      ]),
    );

    const relation = storage.relations.find(
      (item) => item.target === EtfMetadata && item.propertyName === 'security',
    );
    expect(relation?.relationType).toBe('one-to-one');
    expect(relation?.options).toMatchObject({
      onDelete: 'CASCADE',
      onUpdate: 'RESTRICT',
    });

    const joinColumn = storage.joinColumns.find(
      (item) => item.target === EtfMetadata && item.propertyName === 'security',
    );
    expect(joinColumn).toMatchObject({
      name: 'security_id',
      referencedColumnName: 'id',
      foreignKeyConstraintName: 'fk_etf_metadata_security',
    });
  });
});
