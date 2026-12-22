import { Column, Entity, PrimaryColumn } from 'typeorm';

/**
 * 组合引擎原子状态检查点表（Mist v2.0 架构演进 Phase 3，migration 044）。
 *
 * 按 `portfolio_id` 主键原子 upsert 最新快照，零表膨胀、读 O(1)。
 * 与 `strategy_signals` / `strategy_alert_events` / `virtual_fill_events` 同事务提交，
 * 保证重启恢复时数据库交割单与引擎内存态严格一致。
 */
@Entity({ name: 'portfolio_state_checkpoints' })
export class PortfolioStateCheckpointEntity {
  @PrimaryColumn({ name: 'portfolio_id', type: 'varchar', length: 64 })
  portfolioId!: string;

  @Column({ name: 'schema_version', type: 'int' })
  schemaVersion!: number;

  @Column({ name: 'manifest_hash', type: 'varchar', length: 64 })
  manifestHash!: string;

  @Column({
    name: 'last_committed_effective_ms',
    type: 'bigint',
    nullable: true,
  })
  lastCommittedEffectiveMs!: string | null;

  @Column({ name: 'trading_day', type: 'varchar', length: 10, nullable: true })
  tradingDay!: string | null;

  @Column({ name: 'checkpoint_json', type: 'longtext' })
  checkpointJson!: string;

  @Column({ name: 'updated_at', type: 'datetime', precision: 6 })
  updatedAt!: Date;
}
