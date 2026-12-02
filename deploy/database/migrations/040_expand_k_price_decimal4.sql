SET NAMES utf8mb4;

ALTER TABLE `k`
  MODIFY COLUMN `open` decimal(20,4) NOT NULL COMMENT '开盘价',
  MODIFY COLUMN `high` decimal(20,4) NOT NULL COMMENT '最高价',
  MODIFY COLUMN `low` decimal(20,4) NOT NULL COMMENT '最低价',
  MODIFY COLUMN `close` decimal(20,4) NOT NULL COMMENT '收盘价';
