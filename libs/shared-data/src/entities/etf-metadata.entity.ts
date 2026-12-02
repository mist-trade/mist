import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  JoinColumn,
  OneToOne,
  PrimaryGeneratedColumn,
  UpdateDateColumn,
} from 'typeorm';
import { EtfAssetClass } from '../enums/etf-asset-class.enum';
import { Security } from './security.entity';

/**
 * ETF static classification metadata (1:1 unidirectional extension of `securities`).
 *
 * Stores exchange-normalized `ts_code`, derived `asset_class` / `theme_group`,
 * `list_date`, and two-tier `tracking_index_code` without locking or altering
 * `securities`.
 */
@Entity({ name: 'etf_metadata' })
@Index('uq_etf_metadata_security_id', ['securityId'], { unique: true })
@Index('uq_etf_metadata_ts_code', ['tsCode'], { unique: true })
@Index('idx_etf_metadata_asset_class', ['assetClass'])
@Index('idx_etf_metadata_tracking_index', ['trackingIndexCode'])
@Index('idx_etf_metadata_theme_group', ['themeGroup'])
@Index('idx_etf_metadata_list_date', ['listDate'])
export class EtfMetadata {
  @PrimaryGeneratedColumn()
  id!: number;

  @Column({
    name: 'security_id',
    type: 'int',
    comment: '关联 securities.id（1:1 唯一）',
  })
  securityId: number = 0;

  @OneToOne(() => Security, {
    onDelete: 'CASCADE',
    onUpdate: 'RESTRICT',
  })
  @JoinColumn({
    name: 'security_id',
    referencedColumnName: 'id',
    foreignKeyConstraintName: 'fk_etf_metadata_security',
  })
  security!: Security;

  @Column({
    name: 'ts_code',
    type: 'varchar',
    length: 20,
    comment: '带交易所后缀代码，如 512880.SH / 159915.SZ',
  })
  tsCode: string = '';

  @Column({
    name: 'csname',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '场内简称（若上游提供）',
  })
  csname: string | null = null;

  @Column({
    name: 'cname',
    type: 'varchar',
    length: 128,
    comment: '基金中文全称',
  })
  cname: string = '';

  @Column({
    name: 'etf_type',
    type: 'varchar',
    length: 32,
    comment: '上游原始分类（股票型/债券型/货币型/其他等）',
  })
  etfType: string = '';

  @Column({
    name: 'asset_class',
    type: 'enum',
    enum: EtfAssetClass,
    comment: '归一化资产大类',
  })
  assetClass: EtfAssetClass = EtfAssetClass.OTHER_ETF;

  @Column({
    name: 'tracking_index_code',
    type: 'varchar',
    length: 128,
    nullable: true,
    comment:
      '底层跟踪指数代码（上游缺失时按规范化指数名生成 NAME:<index_name>）',
  })
  trackingIndexCode: string | null = null;

  @Column({
    name: 'tracking_index_name',
    type: 'varchar',
    length: 128,
    nullable: true,
    comment: '底层跟踪指数名称',
  })
  trackingIndexName: string | null = null;

  @Column({
    name: 'theme_group',
    type: 'varchar',
    length: 64,
    nullable: true,
    comment: '申万一级/主题大类分组',
  })
  themeGroup: string | null = null;

  @Column({
    name: 'setup_date',
    type: 'date',
    nullable: true,
    comment: '成立日期（YYYY-MM-DD）',
  })
  setupDate: string | null = null;

  @Column({
    name: 'list_date',
    type: 'date',
    nullable: true,
    comment: '上市日期（YYYY-MM-DD，供 TradableMask 过滤未上市标的）',
  })
  listDate: string | null = null;

  @Column({
    name: 'list_status',
    type: 'varchar',
    length: 16,
    nullable: true,
    comment: '上市状态（L/D/P，可空）',
  })
  listStatus: string | null = null;

  @Column({
    name: 'exchange',
    type: 'varchar',
    length: 16,
    comment: '交易所代码（SH/SZ，按 ts_code 后缀归一化）',
  })
  exchange: string = '';

  @Column({
    name: 'mgr_name',
    type: 'varchar',
    length: 128,
    nullable: true,
    comment: '基金管理人',
  })
  mgrName: string | null = null;

  @Column({
    name: 'custod_name',
    type: 'varchar',
    length: 128,
    nullable: true,
    comment: '基金托管人',
  })
  custodName: string | null = null;

  @Column({
    name: 'mgt_fee',
    type: 'decimal',
    precision: 8,
    scale: 4,
    nullable: true,
    comment: '年管理费率（%）',
  })
  mgtFee: string | null = null;

  @CreateDateColumn({ name: 'created_at', type: 'datetime', precision: 6 })
  createdAt!: Date;

  @UpdateDateColumn({ name: 'updated_at', type: 'datetime', precision: 6 })
  updatedAt!: Date;
}
