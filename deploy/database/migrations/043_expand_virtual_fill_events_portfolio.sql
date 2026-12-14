-- 043: 扩展 virtual_fill_events 组合与策略归属维度（Stage 3 S3-01）
-- 支持多策略共享现金池按 (portfolio_id, trading_day, id) 折叠与水合对账，
-- 存量行自动回填 portfolio_id='default'、strategy_id=''，零停机前向兼容。
ALTER TABLE `virtual_fill_events`
  ADD COLUMN `portfolio_id` VARCHAR(64) NOT NULL DEFAULT 'default' AFTER `alert_event_id`,
  ADD COLUMN `strategy_id` VARCHAR(128) NOT NULL DEFAULT '' AFTER `portfolio_id`,
  ADD KEY `idx_virtual_fill_events_portfolio_day` (`portfolio_id`, `trading_day`, `id`);
