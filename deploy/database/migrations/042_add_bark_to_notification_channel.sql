-- Extend strategy_alert_deliveries.channel ENUM to include Bark (parity with qq/wechat/feishu).
--
-- Producer: notification app `BarkChannelAdapter` (channel='bark'); consumer: strategy fanout + replay.
-- ENUM widening only (no data rewrite, no FK/index change). Existing rows unchanged; new rows may use 'bark'.
-- Forward-only, idempotent (safe to re-run). New ENUM value additive by design.
--
-- Preflight:
--   SELECT column_type FROM information_schema.columns
--   WHERE table_schema = DATABASE() AND table_name='strategy_alert_deliveries' AND column_name='channel';
--   -- expect enum('qq','wechat','feishu') or enum('qq','wechat','feishu','bark')
-- Postflight / readback:
--   SHOW CREATE TABLE strategy_alert_deliveries; -- channel enum includes 'bark'
--   SELECT DISTINCT channel FROM strategy_alert_deliveries; -- no orphan values
-- Rollback / compatibility:
--   Old images that do not know 'bark' will read unknown ENUM as ''/error depending on strictness; do not run
--   `NOTIFICATION_CHANNELS=bark` against old images — deploy as an atomic version group or repair-forward.

ALTER TABLE `strategy_alert_deliveries`
  MODIFY COLUMN `channel` ENUM('qq','wechat','feishu','bark') NOT NULL;
