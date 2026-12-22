-- 044: 创建组合引擎原子状态检查点表（Mist v2.0 架构演进 Phase 3）
-- 单组合主键原子 upsert 最新态，零表膨胀，读 O(1)。
CREATE TABLE IF NOT EXISTS `portfolio_state_checkpoints` (
  `portfolio_id` VARCHAR(64) NOT NULL,
  `schema_version` INT NOT NULL,
  `manifest_hash` VARCHAR(64) NOT NULL,
  `last_committed_effective_ms` BIGINT NULL,
  `trading_day` VARCHAR(10) NULL,
  `checkpoint_json` LONGTEXT NOT NULL,
  `updated_at` DATETIME(6) NOT NULL,
  PRIMARY KEY (`portfolio_id`)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4;
