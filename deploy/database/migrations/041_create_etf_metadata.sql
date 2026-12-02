SET NAMES utf8mb4;

CREATE TABLE IF NOT EXISTS `etf_metadata` (
  `id` int NOT NULL AUTO_INCREMENT,
  `security_id` int NOT NULL COMMENT '关联 securities.id（1:1 唯一）',
  `ts_code` varchar(20) NOT NULL COMMENT '带交易所后缀代码，如 512880.SH / 159915.SZ',
  `csname` varchar(64) NULL COMMENT '场内简称（若上游提供）',
  `cname` varchar(128) NOT NULL COMMENT '基金中文全称',
  `etf_type` varchar(32) NOT NULL COMMENT '上游原始分类（股票型/债券型/货币型/其他等）',
  `asset_class` enum('SECTOR_ETF','BROAD_ETF','BOND_ETF','MONEY_ETF','COMMODITY_ETF','CROSS_BORDER_ETF','OTHER_ETF') NOT NULL COMMENT '归一化资产大类',
  `tracking_index_code` varchar(128) NULL COMMENT '底层跟踪指数代码（上游缺失时按规范化指数名生成 NAME:<index_name>）',
  `tracking_index_name` varchar(128) NULL COMMENT '底层跟踪指数名称',
  `theme_group` varchar(64) NULL COMMENT '申万一级/主题大类分组',
  `setup_date` date NULL COMMENT '成立日期（YYYY-MM-DD）',
  `list_date` date NULL COMMENT '上市日期（YYYY-MM-DD，供 TradableMask 过滤未上市标的）',
  `list_status` varchar(16) NULL COMMENT '上市状态（L/D/P，可空）',
  `exchange` varchar(16) NOT NULL COMMENT '交易所代码（SH/SZ，按 ts_code 后缀归一化）',
  `mgr_name` varchar(128) NULL COMMENT '基金管理人',
  `custod_name` varchar(128) NULL COMMENT '基金托管人',
  `mgt_fee` decimal(8,4) NULL COMMENT '年管理费率（%）',
  `created_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6),
  `updated_at` datetime(6) NOT NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6),
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_etf_metadata_security_id` (`security_id`),
  UNIQUE KEY `uq_etf_metadata_ts_code` (`ts_code`),
  KEY `idx_etf_metadata_asset_class` (`asset_class`),
  KEY `idx_etf_metadata_tracking_index` (`tracking_index_code`),
  KEY `idx_etf_metadata_theme_group` (`theme_group`),
  KEY `idx_etf_metadata_list_date` (`list_date`),
  CONSTRAINT `fk_etf_metadata_security`
    FOREIGN KEY (`security_id`) REFERENCES `securities` (`id`)
    ON DELETE CASCADE ON UPDATE RESTRICT
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
