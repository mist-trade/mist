-- Batch S3-06: Strategy #26 进攻腿 B1 口径切换（000001.SH 虚拟 ETF, lotSize=1）与 5 只防御 ETF（lotSize=100）配置更新脚本
--
-- 说明：
--   1. 将 target_universe 从 ['510300.SH', ...] 替换为 ['000001.SH', '518880.SH', '159985.SZ', '159981.SZ', '159980.SZ', '511260.SH']，彻底移除 510300.SH；
--   2. 为 strategy_definition_id = 26 插入不可变新版本（version_number = MAX + 1），显式标注：
--      - offenseSecurityCode: '000001.SH'
--      - lotSizeBySecurity: 000001.SH=1，5 只防御 ETF=100
--      - sourcesBySecurity: 000001.SH/ETF=['qmt']，880003=['tdx']
--   3. 确保 periods=[1440]（5m 盘中巡检通过 rule.surveillancePeriods 与组合装配 tradableWindowBudgets 声明）、sources=['qmt', 'tdx']，并推进 strategy_definitions.current_version_id。
--
-- 执行方式：由人工在运维变更窗口审阅后在目标 MySQL 库执行（禁止在 CI 或开发环境直连 prod DB 自动执行）。

START TRANSACTION;

SET @def_id := 26;
SET @next_version_number := (
  SELECT COALESCE(MAX(`version_number`), 0) + 1
  FROM `strategy_versions`
  WHERE `strategy_definition_id` = @def_id
);

INSERT INTO `strategy_versions` (
  `strategy_definition_id`,
  `version_number`,
  `rule_schema_version`,
  `rule`,
  `validation_summary`
)
VALUES (
  @def_id,
  @next_version_number,
  'v1',
  JSON_OBJECT(
    'portfolioAssemblyId', 'bear-shield-dual-engine-v1',
    'options', JSON_OBJECT(
      'phaseAnchorTradingDay', '2019-01-02',
      'offenseSecurityCode', '000001.SH',
      'lotSizeBySecurity', JSON_OBJECT(
        '000001.SH', 1,
        '518880.SH', 100,
        '159985.SZ', 100,
        '159981.SZ', 100,
        '159980.SZ', 100,
        '511260.SH', 100
      ),
      'sourcesBySecurity', JSON_OBJECT(
        '000001.SH', JSON_ARRAY('qmt'),
        '880003', JSON_ARRAY('tdx'),
        '518880.SH', JSON_ARRAY('qmt'),
        '159985.SZ', JSON_ARRAY('qmt'),
        '159981.SZ', JSON_ARRAY('qmt'),
        '159980.SZ', JSON_ARRAY('qmt'),
        '511260.SH', JSON_ARRAY('qmt')
      )
    ),
    'requiredBarCount', 875,
    'surveillancePeriods', JSON_ARRAY(5)
  ),
  JSON_OBJECT(
    'batch', 'S3-06',
    'profile', 'B1',
    'offenseSecurityCode', '000001.SH',
    'removedSecurityCode', '510300.SH',
    'validatedAt', DATE_FORMAT(UTC_TIMESTAMP(6), '%Y-%m-%dT%H:%i:%sZ')
  )
);

SET @new_version_id := LAST_INSERT_ID();

UPDATE `strategy_definitions`
SET
  `target_universe` = JSON_ARRAY(
    '000001.SH',
    '518880.SH',
    '159985.SZ',
    '159981.SZ',
    '159980.SZ',
    '511260.SH'
  ),
  `periods` = JSON_ARRAY(1440),
  `sources` = JSON_ARRAY('qmt', 'tdx'),
  `current_version_id` = @new_version_id
WHERE `id` = @def_id;

COMMIT;

-- 变更后回读校验：
SELECT
  d.`id`,
  d.`name`,
  d.`status`,
  d.`target_universe`,
  d.`periods`,
  d.`sources`,
  d.`current_version_id`,
  v.`version_number`,
  v.`rule`
FROM `strategy_definitions` d
JOIN `strategy_versions` v ON v.`id` = d.`current_version_id`
WHERE d.`id` = 26;
