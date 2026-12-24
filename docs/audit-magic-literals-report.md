# Mist 全仓硬编码数字与字符串（魔法值）审计盘点报告

> 生成时间：2026-12-24T06:40:33.835Z
> 扫描文件总数：544 个
> 检出硬编码总量：2478 处（数字 504 处，字符串 1974 处）

## 一、高频魔法数字汇总（Top 30）

| 排名 | 硬编码数值 | 出现频次 | 典型分布位置 | 建议归宿分类 |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `3` | 56 次 | `apps/mist/src/realtime/realtime-ws.client.ts:617`, `apps/mist/src/realtime/realtime-ws.client.ts:623`, `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:163` | 领域常量 (*.constants.ts) |
| 2 | `5` | 28 次 | `apps/mist/src/realtime/clock.service.ts:60`, `apps/signal/src/signal-registry.service.ts:291`, `libs/chancore/src/chan-duan-anchor.characterization.fixture.ts:465` | 领域常量 (*.constants.ts) |
| 3 | `60` | 28 次 | `apps/mist/src/sources/services/k-boundary-calculator.ts:54`, `apps/mist/src/sources/services/k-boundary-calculator.ts:165`, `apps/mist/src/sources/services/k-boundary-calculator.ts:168` | 领域常量 (*.constants.ts) |
| 4 | `1000` | 27 次 | `apps/mist/src/common/feishu-ops-webhook.helper.ts:65`, `apps/mist/src/realtime/candle/candle-finalizer.ts:165`, `apps/mist/src/realtime/candle/candle-finalizer.ts:172` | 环境超时/系统参数 (.env / @app/config) |
| 5 | `10` | 23 次 | `apps/mist/src/app.module.ts:130`, `apps/mist/src/collector/post-market-reconcile.service.ts:432`, `apps/mist/src/inspection/pre-market-inspection.service.ts:955` | 领域常量 (*.constants.ts) |
| 6 | `4` | 23 次 | `apps/mist/src/realtime/candle/candle-bucket.util.ts:107`, `apps/mist/src/sources/qmt/qmt-source.service.ts:637`, `apps/mist/src/sources/qmt/qmt-source.service.ts:642` | 领域常量 (*.constants.ts) |
| 7 | `8` | 22 次 | `apps/mist/src/sources/qmt/qmt-source.service.ts:637`, `apps/mist/src/sources/qmt/qmt-source.service.ts:642`, `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:76` | 领域常量 (*.constants.ts) |
| 8 | `10000` | 20 次 | `apps/mist/src/common/feishu-ops-webhook.helper.ts:55`, `apps/mist/src/sources/k-quantity-normalization.ts:33`, `apps/mist/src/sources/tdx/realtime/native-snapshot.converter.ts:35` | 环境超时/系统参数 (.env / @app/config) |
| 9 | `6` | 18 次 | `apps/mist/src/sources/qmt/qmt-source.service.ts:637`, `apps/mist/src/sources/qmt/qmt-source.service.ts:642`, `apps/mist/src/sources/services/k-boundary-calculator.ts:90` | 领域常量 (*.constants.ts) |
| 10 | `0.5` | 15 次 | `libs/indicators/src/classic/rpp.ts:57`, `libs/indicators/src/force/kiss-states.ts:80`, `libs/indicators/src/force/zhongshu-oscillation.ts:60` | 算法比例系数 (*.constants.ts) |
| 11 | `20` | 13 次 | `apps/mist/src/realtime-subscriptions/dto/realtime-subscription-query.dto.ts:19`, `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:89`, `libs/indicators/src/classic/rpp.ts:22` | 领域常量 (*.constants.ts) |
| 12 | `1440` | 13 次 | `apps/signal/src/signal-registry.service.ts:295`, `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:58`, `libs/strategy/src/kernel/adapters/derived-period-aggregator.ts:29` | 环境超时/系统参数 (.env / @app/config) |
| 13 | `60000` | 12 次 | `apps/mist/src/collector/post-market-reconcile.service.ts:455`, `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:316`, `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:330` | 环境超时/系统参数 (.env / @app/config) |
| 14 | `30` | 11 次 | `apps/mist/src/collector/post-market-reconcile.service.ts:434`, `apps/mist/src/sources/services/k-boundary-calculator.ts:168`, `apps/signal/src/signal-registry.service.ts:293` | 领域常量 (*.constants.ts) |
| 15 | `500` | 11 次 | `apps/mist/src/realtime/realtime-redis.service.ts:95`, `apps/notification/src/channels/bark.channel-adapter.ts:212`, `apps/notification/src/channels/bark.channel-adapter.ts:225` | 领域常量 (*.constants.ts) |
| 16 | `5000` | 9 次 | `apps/mist/src/realtime/realtime-redis.service.ts:92`, `apps/mist/src/realtime/realtime-redis.service.ts:95`, `apps/notification/src/delivery/alert-delivery-queue.service.ts:45` | 环境超时/系统参数 (.env / @app/config) |
| 17 | `200` | 9 次 | `apps/notification/src/channels/bark.channel-adapter.ts:219`, `libs/transport/src/http/http-openapi.decorator.ts:37`, `libs/transport/src/http/http-openapi.decorator.ts:127` | 领域常量 (*.constants.ts) |
| 18 | `15` | 8 次 | `apps/mist/src/sources/services/k-boundary-calculator.ts:176`, `apps/signal/src/signal-registry.service.ts:292`, `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:282` | 领域常量 (*.constants.ts) |
| 19 | `50` | 7 次 | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:189`, `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:311`, `libs/indicators/src/classic/kdj.ts:60` | 领域常量 (*.constants.ts) |
| 20 | `12` | 7 次 | `apps/mist/src/sources/qmt/qmt-source.service.ts:642`, `libs/strategy/src/wfa/wfa-window-slicer.ts:15`, `libs/strategy/src/wfa/wfa-window-slicer.ts:16` | 领域常量 (*.constants.ts) |
| 21 | `1000000` | 6 次 | `libs/indicators/src/fibonacci/fibonacci.ts:26`, `libs/portfolio-engine/src/exit/exit-orchestrator.ts:189`, `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:225` | 环境超时/系统参数 (.env / @app/config) |
| 22 | `3000` | 5 次 | `apps/mist/src/realtime/realtime-redis.service.ts:93`, `apps/notification/src/delivery/alert-delivery-queue.service.ts:46`, `apps/notification/src/oo-alert/oo-alert-queue.service.ts:32` | 环境超时/系统参数 (.env / @app/config) |
| 23 | `11` | 5 次 | `apps/mist/src/sources/services/k-boundary-calculator.ts:169`, `libs/chancore/src/chan-duan-anchor.characterization.fixture.ts:465`, `libs/chancore/src/chan-duan-anchor.characterization.fixture.ts:472` | 领域常量 (*.constants.ts) |
| 24 | `400` | 5 次 | `apps/notification/src/channels/bark.channel-adapter.ts:212`, `apps/notification/src/channels/bark.channel-adapter.ts:225`, `libs/transport/src/http/http-exception.filter.ts:38` | 领域常量 (*.constants.ts) |
| 25 | `100000` | 5 次 | `libs/chancore/src/chan-duan-anchor.characterization.fixture.ts:472`, `libs/chancore/src/chan-full-output.characterization.fixture.ts:84`, `libs/strategy/src/wfa/walk-forward.orchestrator.ts:29` | 环境超时/系统参数 (.env / @app/config) |
| 26 | `7` | 4 次 | `apps/mist/src/sources/services/k-boundary-calculator.ts:90`, `apps/mist/src/sources/services/k-boundary-calculator.ts:94`, `libs/market-data/src/panel/mysql-panel-data.adapter.ts:471` | 领域常量 (*.constants.ts) |
| 27 | `9` | 4 次 | `apps/mist/src/sources/services/k-boundary-calculator.ts:168`, `libs/chancore/src/internal/duan-channel.ts:148`, `libs/indicators/src/classic/kdj.ts:36` | 领域常量 (*.constants.ts) |
| 28 | `37` | 4 次 | `libs/chancore/src/chan-duan-anchor.characterization.fixture.ts:465`, `libs/chancore/src/chan-full-output.characterization.fixture.ts:77`, `libs/decimal/src/decimal8.ts:19` | 领域常量 (*.constants.ts) |
| 29 | `1e-9` | 4 次 | `libs/portfolio-engine/src/exit/exit-state-store.ts:274`, `libs/portfolio-engine/src/rebalancer/all-in-single-asset.sizer.ts:78`, `libs/portfolio-engine/src/rebalancer/priority-capped.allocator.ts:82` | 算法比例系数 (*.constants.ts) |
| 30 | `422` | 4 次 | `tools/strategy-dev/server.ts:813`, `tools/strategy-dev/server.ts:896`, `tools/strategy-dev/server.ts:967` | 领域常量 (*.constants.ts) |

## 二、高频魔法字符串汇总（Top 30）

| 排名 | 硬编码字符串 | 出现频次 | 语法语境类别 | 典型分布位置 | 建议归宿分类 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| 1 | `volume` | 23 次 | function-argument | `apps/mist/src/sources/east-money/east-money-source.service.ts:122`, `apps/mist/src/sources/east-money/east-money-source.service.ts:197`, `apps/mist/src/sources/qmt/qmt-source.service.ts:474` | 契约字面量 (*.constants.ts) |
| 2 | `qmt` | 21 次 | function-argument, comparison, object-property | `apps/mist/src/collector/post-market-reconcile.service.ts:214`, `apps/mist/src/collector/post-market-reconcile.service.ts:246`, `apps/mist/src/collector/post-market-reconcile.service.ts:270` | 契约字面量 (*.constants.ts) |
| 3 | `high` | 21 次 | function-argument, comparison, object-property | `libs/indicators/src/classic/atr.ts:49`, `libs/indicators/src/classic/atr.ts:54`, `libs/indicators/src/classic/atr.ts:55` | 契约字面量 (*.constants.ts) |
| 4 | `low` | 21 次 | function-argument, comparison, object-property | `libs/indicators/src/classic/atr.ts:50`, `libs/indicators/src/classic/atr.ts:54`, `libs/indicators/src/classic/atr.ts:56` | 契约字面量 (*.constants.ts) |
| 5 | `up` | 21 次 | comparison, object-property, function-argument | `libs/indicators/src/fibonacci/fibonacci.ts:261`, `libs/indicators/src/fibonacci/fibonacci.ts:278`, `libs/indicators/src/fibonacci/fibonacci.ts:343` | 契约字面量 (*.constants.ts) |
| 6 | `, ` | 20 次 | function-argument | `apps/mist/src/collector/collector.controller.ts:69`, `apps/mist/src/inspection/pre-market-inspection.service.ts:957`, `apps/mist/src/inspection/pre-market-inspection.service.ts:988` | 契约字面量 (*.constants.ts) |
| 7 | `bigint` | 18 次 | comparison, switch-case | `libs/portfolio-engine/src/checkpoint/engine-state-checkpoint.ts:126`, `libs/portfolio-engine/src/checkpoint/engine-state-checkpoint.ts:217`, `libs/portfolio-engine/src/envelope/entry-anchor-envelope.ts:122` | 契约字面量 (*.constants.ts) |
| 8 | `BUY` | 15 次 | object-property, comparison | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:116`, `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:320`, `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:328` | 业务状态枚举 (Enums / *.constants.ts) |
| 9 | `discarded` | 14 次 | object-property, function-argument, comparison | `apps/mist/src/realtime/candle/candle-finalizer.ts:309`, `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:953`, `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:956` | 契约字面量 (*.constants.ts) |
| 10 | `SELL` | 13 次 | object-property, comparison | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:117`, `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:320`, `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:477` | 业务状态枚举 (Enums / *.constants.ts) |
| 11 | `amount` | 13 次 | function-argument, comparison | `apps/mist/src/sources/east-money/east-money-source.service.ts:126`, `apps/mist/src/sources/east-money/east-money-source.service.ts:199`, `apps/mist/src/sources/k-quantity-normalization.ts:31` | 契约字面量 (*.constants.ts) |
| 12 | `NEUTRAL` | 13 次 | object-property, comparison | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:277`, `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:284`, `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:312` | 业务状态枚举 (Enums / *.constants.ts) |
| 13 | `completed` | 12 次 | object-property, function-argument | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:94`, `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:162`, `libs/strategy/src/simulation/strategy-simulation.session.ts:349` | 契约字面量 (*.constants.ts) |
| 14 | `off` | 11 次 | comparison | `apps/mist/src/app.module.ts:79`, `apps/mist/src/app.module.ts:93`, `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:219` | 契约字面量 (*.constants.ts) |
| 15 | `tdx` | 11 次 | function-argument, comparison, object-property | `apps/mist/src/collector/post-market-reconcile.service.ts:215`, `apps/mist/src/collector/reconciliation-collector.service.ts:35`, `apps/mist/src/collector/reconciliation-collector.service.ts:65` | 契约字面量 (*.constants.ts) |
| 16 | `text` | 11 次 | object-property | `apps/mist/src/common/feishu-ops-webhook.helper.ts:18`, `apps/mist/src/common/feishu-ops-webhook.helper.ts:21`, `apps/notification/src/channels/feishu.channel-adapter.ts:82` | 契约字面量 (*.constants.ts) |
| 17 | `complete` | 11 次 | object-property, comparison | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:181`, `apps/signal/src/realtime/portfolio/opening-auction-preview-notifier.service.ts:149`, `apps/signal/src/realtime/portfolio/opening-auction-preview.ts:90` | 契约字面量 (*.constants.ts) |
| 18 | `transient_failure` | 10 次 | object-property | `apps/notification/src/channels/bark.channel-adapter.ts:137`, `apps/notification/src/channels/bark.channel-adapter.ts:236`, `apps/notification/src/channels/feishu.channel-adapter.ts:110` | 契约字面量 (*.constants.ts) |
| 19 | `unavailable` | 10 次 | object-property, comparison | `libs/market-data/src/projection/strategy-series-imputer.ts:303`, `libs/market-data/src/projection/strategy-series-imputer.ts:314`, `libs/market-data/src/projection/strategy-series-imputer.ts:352` | 契约字面量 (*.constants.ts) |
| 20 | `TERMINAL` | 10 次 | object-property, switch-case | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:74`, `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:81`, `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:121` | 业务状态枚举 (Enums / *.constants.ts) |
| 21 | `line` | 10 次 | object-property | `libs/visual-command/src/adapters/chan-visual.adapter.ts:105`, `libs/visual-command/src/adapters/chan-visual.adapter.ts:217`, `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:115` | 契约字面量 (*.constants.ts) |
| 22 | `skipped` | 9 次 | switch-case, function-argument, object-property | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:362`, `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:395`, `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:68` | 契约字面量 (*.constants.ts) |
| 23 | `ready` | 9 次 | comparison, function-argument, object-property | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:616`, `apps/mist/src/realtime/realtime-redis.service.ts:73`, `apps/mist/src/realtime/strategy-trigger/realtime-strategy-startup-compensation.service.ts:115` | 契约字面量 (*.constants.ts) |
| 24 | `sealed` | 9 次 | function-argument, object-property, comparison | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:946`, `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:947`, `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:1033` | 契约字面量 (*.constants.ts) |
| 25 | `1m` | 9 次 | object-property, comparison | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:1031`, `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:1047`, `apps/mist/src/realtime/strategy-trigger/realtime-strategy-startup-compensation.service.ts:190` | 契约字面量 (*.constants.ts) |
| 26 | `decision_flow` | 9 次 | object-property, switch-case | `apps/mist/src/strategy/services/strategy-definition.service.ts:279`, `apps/signal/src/signal-registry.service.ts:309`, `apps/signal/src/signal-registry.service.ts:335` | 契约字面量 (*.constants.ts) |
| 27 | `pa_neckline` | 9 次 | object-property, function-argument | `libs/visual-command/src/adapters/pa-visual.adapter.ts:198`, `libs/visual-command/src/adapters/pa-visual.adapter.ts:218`, `libs/visual-command/src/adapters/pa-visual.adapter.ts:239` | 契约字面量 (*.constants.ts) |
| 28 | `permanent_failure` | 8 次 | object-property, comparison | `apps/notification/src/channels/bark.channel-adapter.ts:109`, `apps/notification/src/channels/bark.channel-adapter.ts:121`, `apps/notification/src/channels/bark.channel-adapter.ts:160` | 契约字面量 (*.constants.ts) |
| 29 | `down` | 8 次 | comparison, object-property, function-argument | `libs/indicators/src/fibonacci/fibonacci.ts:261`, `libs/pacore/src/internal/gap-projections.ts:60`, `libs/pacore/src/internal/neckline-projections.ts:88` | 契约字面量 (*.constants.ts) |
| 30 | `EVENT` | 8 次 | object-property, comparison | `libs/portfolio-engine/src/engine/signal-group-session.ts:445`, `libs/portfolio-engine/src/engine/signal-group-session.ts:553`, `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:223` | 业务状态枚举 (Enums / *.constants.ts) |

## 三、硬编码重灾区文件列表（Top 20）

| 排名 | 文件路径 | 硬编码总数 |
| :--- | :--- | :--- |
| 1 | `tools/strategy-dev/server.ts` | 157 处 |
| 2 | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts` | 80 处 |
| 3 | `apps/mist/src/inspection/pre-market-inspection.service.ts` | 53 处 |
| 4 | `libs/pacore/src/internal/neckline-projections.ts` | 50 处 |
| 5 | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts` | 50 处 |
| 6 | `libs/visual-command/src/adapters/pa-visual.adapter.ts` | 42 处 |
| 7 | `apps/notification/src/observability/delivery-metrics.ts` | 41 处 |
| 8 | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts` | 38 处 |
| 9 | `apps/mist/src/collector/post-market-reconcile.service.ts` | 37 处 |
| 10 | `tools/strategy-dev/sync.ts` | 34 处 |
| 11 | `apps/notification/src/channels/bark.channel-adapter.ts` | 33 处 |
| 12 | `libs/portfolio-engine/src/engine/signal-group-session.ts` | 32 处 |
| 13 | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts` | 31 处 |
| 14 | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts` | 30 处 |
| 15 | `libs/indicators/src/fibonacci/fibonacci.ts` | 30 处 |
| 16 | `libs/visual-command/src/visual-command.service.ts` | 30 处 |
| 17 | `apps/mist/src/realtime/realtime-ws.client.ts` | 29 处 |
| 18 | `libs/chancore/src/internal/bi.ts` | 28 处 |
| 19 | `apps/mist/src/sources/qmt/qmt-source.service.ts` | 27 处 |
| 20 | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts` | 27 处 |

## 四、完整明细清单

<details>
<summary>展开查看全部 2478 处详细命中文档</summary>

| 类型 | 数值/字符串 | 文件位置 | 上下文代码片段 |
| :--- | :--- | :--- | :--- |
| string | `builtin` | `apps/mist/src/app.module.ts:76:22` | `normalized === 'builtin'` |
| string | `off` | `apps/mist/src/app.module.ts:79:22` | `normalized === 'off'` |
| string | `builtin` | `apps/mist/src/app.module.ts:90:22` | `normalized === 'builtin'` |
| string | `off` | `apps/mist/src/app.module.ts:93:22` | `normalized === 'off'` |
| string | `mysql` | `apps/mist/src/app.module.ts:119:21` | `type: 'mysql'` |
| string | `mysql_server_host` | `apps/mist/src/app.module.ts:120:39` | `configService.get('mysql_server_host')` |
| string | `mysql_server_port` | `apps/mist/src/app.module.ts:121:39` | `configService.get('mysql_server_port')` |
| string | `mysql_server_username` | `apps/mist/src/app.module.ts:122:43` | `configService.get('mysql_server_username')` |
| string | `mysql_server_password` | `apps/mist/src/app.module.ts:123:43` | `configService.get('mysql_server_password')` |
| string | `mysql_server_database` | `apps/mist/src/app.module.ts:124:43` | `configService.get('mysql_server_database')` |
| string | `+08:00` | `apps/mist/src/app.module.ts:125:25` | `timezone: '+08:00'` |
| string | `NODE_ENV` | `apps/mist/src/app.module.ts:128:42` | `configService.get('NODE_ENV')` |
| number | `10` | `apps/mist/src/app.module.ts:130:25` | `poolSize: 10` |
| string | `mysql2` | `apps/mist/src/app.module.ts:131:33` | `connectorPackage: 'mysql2'` |
| string | `sha256_password` | `apps/mist/src/app.module.ts:133:30` | `authPlugins: 'sha256_password'` |
| string | `, ` | `apps/mist/src/collector/collector.controller.ts:69:17` | `enabledSources .map((c) => c.source) .join(', ')` |
| string | `1d` | `apps/mist/src/collector/collector.controller.ts:108:11` | `this.checkpointManager.updateCheckpoint( security.id, security.code, effectiveSource, verifiedUntil,` |
| string | `5m` | `apps/mist/src/collector/collector.controller.ts:119:11` | `this.checkpointManager.updateCheckpoint( security.id, security.code, effectiveSource, verifiedUntil,` |
| string | `1M` | `apps/mist/src/collector/helpers/sync-checkpoint.manager.ts:41:40` | `trimmed === '1M'` |
| string | `1M` | `apps/mist/src/collector/helpers/sync-checkpoint.manager.ts:190:27` | `period.trim() === '1M'` |
| string | `1d` | `apps/mist/src/collector/helpers/sync-checkpoint.manager.ts:218:54` | `this.getCheckpoint(source, symbol, '1d')` |
| string | `5m` | `apps/mist/src/collector/helpers/sync-checkpoint.manager.ts:219:53` | `this.getCheckpoint(source, symbol, '5m')` |
| string | `SKIPPED_NON_TRADING_DAY` | `apps/mist/src/collector/post-market-reconcile.service.ts:102:17` | `status: 'SKIPPED_NON_TRADING_DAY'` |
| string | `PASSED` | `apps/mist/src/collector/post-market-reconcile.service.ts:121:17` | `status: 'PASSED'` |
| string | `PASSED_AFTER_RETRY` | `apps/mist/src/collector/post-market-reconcile.service.ts:154:17` | `status: 'PASSED_AFTER_RETRY'` |
| string | `FAILED` | `apps/mist/src/collector/post-market-reconcile.service.ts:175:15` | `status: 'FAILED'` |
| string | `qmt` | `apps/mist/src/collector/post-market-reconcile.service.ts:214:58` | `this.reconciliationService.resolveTargetSecurities('qmt')` |
| string | `tdx` | `apps/mist/src/collector/post-market-reconcile.service.ts:215:58` | `this.reconciliationService.resolveTargetSecurities('tdx')` |
| string | `1d` | `apps/mist/src/collector/post-market-reconcile.service.ts:226:30` | `g.period === '1d'` |
| string | `qmt` | `apps/mist/src/collector/post-market-reconcile.service.ts:246:52` | `t.source === 'qmt'` |
| string | `qmt` | `apps/mist/src/collector/post-market-reconcile.service.ts:270:22` | `t.source === 'qmt'` |
| string | `QMT_BASE_URL` | `apps/mist/src/collector/post-market-reconcile.service.ts:309:38` | `this.configService.get<string>('QMT_BASE_URL')` |
| number | `120000` | `apps/mist/src/collector/post-market-reconcile.service.ts:313:63` | `opts?.downloadTimeoutMs ?? 120_000` |
| number | `2000` | `apps/mist/src/collector/post-market-reconcile.service.ts:314:52` | `opts?.downloadPollIntervalMs ?? 2_000` |
| number | `30000` | `apps/mist/src/collector/post-market-reconcile.service.ts:327:37` | `AbortSignal.timeout(30_000)` |
| number | `15000` | `apps/mist/src/collector/post-market-reconcile.service.ts:346:41` | `AbortSignal.timeout(15_000)` |
| string | `in_progress` | `apps/mist/src/collector/post-market-reconcile.service.ts:350:58` | `j.data.aggregate !== 'in_progress'` |
| string | `k` | `apps/mist/src/collector/post-market-reconcile.service.ts:369:30` | `this.entityManager .createQueryBuilder(K, 'k')` |
| string | `k.securityId` | `apps/mist/src/collector/post-market-reconcile.service.ts:370:15` | `this.entityManager .createQueryBuilder(K, 'k') .select('k.securityId', 'securityId')` |
| string | `securityId` | `apps/mist/src/collector/post-market-reconcile.service.ts:370:31` | `this.entityManager .createQueryBuilder(K, 'k') .select('k.securityId', 'securityId')` |
| string | `k.source` | `apps/mist/src/collector/post-market-reconcile.service.ts:371:18` | `this.entityManager .createQueryBuilder(K, 'k') .select('k.securityId', 'securityId') .addSelect('k.s` |
| string | `source` | `apps/mist/src/collector/post-market-reconcile.service.ts:371:30` | `this.entityManager .createQueryBuilder(K, 'k') .select('k.securityId', 'securityId') .addSelect('k.s` |
| string | `k.period` | `apps/mist/src/collector/post-market-reconcile.service.ts:372:18` | `this.entityManager .createQueryBuilder(K, 'k') .select('k.securityId', 'securityId') .addSelect('k.s` |
| string | `period` | `apps/mist/src/collector/post-market-reconcile.service.ts:372:30` | `this.entityManager .createQueryBuilder(K, 'k') .select('k.securityId', 'securityId') .addSelect('k.s` |
| string | `COUNT(*)` | `apps/mist/src/collector/post-market-reconcile.service.ts:373:18` | `this.entityManager .createQueryBuilder(K, 'k') .select('k.securityId', 'securityId') .addSelect('k.s` |
| string | `cnt` | `apps/mist/src/collector/post-market-reconcile.service.ts:373:30` | `this.entityManager .createQueryBuilder(K, 'k') .select('k.securityId', 'securityId') .addSelect('k.s` |
| string | `k.securityId IN (:...ids)` | `apps/mist/src/collector/post-market-reconcile.service.ts:374:14` | `this.entityManager .createQueryBuilder(K, 'k') .select('k.securityId', 'securityId') .addSelect('k.s` |
| string | `k.period IN (:...periods)` | `apps/mist/src/collector/post-market-reconcile.service.ts:377:17` | `this.entityManager .createQueryBuilder(K, 'k') .select('k.securityId', 'securityId') .addSelect('k.s` |
| string | `k.timestamp BETWEEN :start AND :end` | `apps/mist/src/collector/post-market-reconcile.service.ts:378:17` | `this.entityManager .createQueryBuilder(K, 'k') .select('k.securityId', 'securityId') .addSelect('k.s` |
| string | `k.securityId` | `apps/mist/src/collector/post-market-reconcile.service.ts:382:16` | `this.entityManager .createQueryBuilder(K, 'k') .select('k.securityId', 'securityId') .addSelect('k.s` |
| string | `k.source` | `apps/mist/src/collector/post-market-reconcile.service.ts:383:19` | `this.entityManager .createQueryBuilder(K, 'k') .select('k.securityId', 'securityId') .addSelect('k.s` |
| string | `k.period` | `apps/mist/src/collector/post-market-reconcile.service.ts:384:19` | `this.entityManager .createQueryBuilder(K, 'k') .select('k.securityId', 'securityId') .addSelect('k.s` |
| string | `1d` | `apps/mist/src/collector/post-market-reconcile.service.ts:407:19` | `period: '1d'` |
| string | `5m` | `apps/mist/src/collector/post-market-reconcile.service.ts:415:19` | `period: '5m'` |
| number | `10` | `apps/mist/src/collector/post-market-reconcile.service.ts:432:26` | `errors.slice(0, 10)` |
| number | `30` | `apps/mist/src/collector/post-market-reconcile.service.ts:434:19` | `gaps .slice(0, 30)` |
| string | `PostMarketReconcile` | `apps/mist/src/collector/post-market-reconcile.service.ts:445:7` | `deliverFeishuOpsPost( this.configService, buildFeishuPostFromLines(`🔴 15:15 盘后补水复核失败 (${day})`, lin` |
| string | `POST_MARKET_RECONCILE_RETRY_DELAY_MS` | `apps/mist/src/collector/post-market-reconcile.service.ts:451:7` | `this.configService.get<number \| string>( 'POST_MARKET_RECONCILE_RETRY_DELAY_MS', )` |
| number | `60000` | `apps/mist/src/collector/post-market-reconcile.service.ts:455:47` | `Number.isFinite(n) && n >= 0 ? n : 60_000` |
| string | `tdx` | `apps/mist/src/collector/reconciliation-collector.service.ts:35:39` | `source === 'tdx'` |
| string | `tdx` | `apps/mist/src/collector/reconciliation-collector.service.ts:65:18` | `source === 'tdx'` |
| string | `fulfilled` | `apps/mist/src/collector/strategies/base-polling-collection.strategy.ts:115:58` | `r.status === 'fulfilled'` |
| string | `rejected` | `apps/mist/src/collector/strategies/base-polling-collection.strategy.ts:116:55` | `r.status === 'rejected'` |
| string | `text` | `apps/mist/src/common/feishu-ops-webhook.helper.ts:18:25` | `tag: 'text'` |
| string | `text` | `apps/mist/src/common/feishu-ops-webhook.helper.ts:21:23` | `tag: 'text'` |
| string | `FEISHU_OPS_WEBHOOK_URL` | `apps/mist/src/common/feishu-ops-webhook.helper.ts:29:35` | `config.get<string>('FEISHU_OPS_WEBHOOK_URL')` |
| string | `FEISHU_OPS_SECRET` | `apps/mist/src/common/feishu-ops-webhook.helper.ts:33:35` | `config.get<string>('FEISHU_OPS_SECRET')` |
| string | `OO_ALERT_FEISHU_WEBHOOK` | `apps/mist/src/common/feishu-ops-webhook.helper.ts:37:24` | `config.get<string>('OO_ALERT_FEISHU_WEBHOOK')` |
| string | `NOTIFICATION_FEISHU_WEBHOOK` | `apps/mist/src/common/feishu-ops-webhook.helper.ts:38:24` | `config.get<string>('NOTIFICATION_FEISHU_WEBHOOK')` |
| string | `OO_ALERT_FEISHU_SECRET` | `apps/mist/src/common/feishu-ops-webhook.helper.ts:43:24` | `config.get<string>('OO_ALERT_FEISHU_SECRET')` |
| string | `NOTIFICATION_FEISHU_SECRET` | `apps/mist/src/common/feishu-ops-webhook.helper.ts:44:24` | `config.get<string>('NOTIFICATION_FEISHU_SECRET')` |
| number | `10000` | `apps/mist/src/common/feishu-ops-webhook.helper.ts:55:15` | `timeoutMs = 10_000` |
| string | `post` | `apps/mist/src/common/feishu-ops-webhook.helper.ts:61:17` | `msg_type: 'post'` |
| number | `1000` | `apps/mist/src/common/feishu-ops-webhook.helper.ts:65:49` | `Date.now() / 1000` |
| string | `sha256` | `apps/mist/src/common/feishu-ops-webhook.helper.ts:67:33` | `createHmac('sha256', `${ts}\n${creds.secret}`)` |
| string | `REALTIME_PRODUCTIZATION_MODE` | `apps/mist/src/health/health.controller.ts:31:31` | `this.config.get<string>('REALTIME_PRODUCTIZATION_MODE')` |
| string | `on` | `apps/mist/src/health/health.controller.ts:32:34` | `rawProd === 'on'` |
| string | `shadow` | `apps/mist/src/health/health.controller.ts:32:54` | `rawProd === 'shadow'` |
| string | `REALTIME_STRATEGY_MODE` | `apps/mist/src/health/health.controller.ts:34:46` | `this.config.get<string>('REALTIME_STRATEGY_MODE')` |
| string | `on` | `apps/mist/src/health/health.controller.ts:36:20` | `rawStrat === 'on'` |
| string | `shadow` | `apps/mist/src/health/health.controller.ts:36:41` | `rawStrat === 'shadow'` |
| string | `ok` | `apps/mist/src/health/health.controller.ts:43:15` | `status: 'ok'` |
| string | `mist-backend` | `apps/mist/src/health/health.controller.ts:44:16` | `service: 'mist-backend'` |
| string | `backend` | `apps/mist/src/health/health.controller.ts:45:17` | `instance: 'backend'` |
| string | `k.securityId` | `apps/mist/src/indicator/indicator.service.ts:195:18` | `this.kRepository .createQueryBuilder(K_ALIAS) .select([...CANONICAL_K_COLUMNS]) .addSelect('k.securi` |
| string | `PreMarketInspection` | `apps/mist/src/inspection/pre-market-inspection.service.ts:665:7` | `deliverFeishuOpsPost( this.configService, this.buildDividendFeishuPost(report, degradedReason), this` |
| string | `数据源控制面` | `apps/mist/src/inspection/pre-market-inspection.service.ts:759:21` | `safeDimension('数据源控制面', () => this.checkDatasourceControlPlane(probeCache), )` |
| string | `历史K线` | `apps/mist/src/inspection/pre-market-inspection.service.ts:762:21` | `safeDimension('历史K线', () => this.checkHistoricalKLines(checkTime))` |
| string | `订阅生命周期` | `apps/mist/src/inspection/pre-market-inspection.service.ts:763:21` | `safeDimension('订阅生命周期', () => this.checkSubscriptionLifecycle())` |
| string | `实时行情链路` | `apps/mist/src/inspection/pre-market-inspection.service.ts:764:21` | `safeDimension('实时行情链路', () => this.checkRealtimePipeline(probeCache), )` |
| string | `基础设施` | `apps/mist/src/inspection/pre-market-inspection.service.ts:767:21` | `safeDimension('基础设施', () => this.checkInfrastructure(probeCache))` |
| string | `运行时开关` | `apps/mist/src/inspection/pre-market-inspection.service.ts:768:21` | `safeDimension('运行时开关', () => this.checkPipelineSwitches(probeCache))` |
| string | `TDX_BASE_URL` | `apps/mist/src/inspection/pre-market-inspection.service.ts:809:38` | `this.configService.get<string>('TDX_BASE_URL')` |
| string | `QMT Journal reconciliation required (control plane locked)` | `apps/mist/src/inspection/pre-market-inspection.service.ts:837:11` | `errors.push( 'QMT Journal reconciliation required (control plane locked)', )` |
| string | `1. 首选：重启 QMT 终端 (XtItClient.exe，需人工登录)——bridge 重注册携带新 startedAt 后自动解锁，无需手工文件` | `apps/mist/src/inspection/pre-market-inspection.service.ts:840:11` | `remediation.push( '1. 首选：重启 QMT 终端 (XtItClient.exe，需人工登录)——bridge 重注册携带新 startedAt 后自动解锁，无需手工文件', '2` |
| string | `2. 备选（终端无法重启）：手工生成 F:\quant\MistAPI\datasource\state\context-rebuild-observation.json，字段必须严格为 schemaVersion=1 / observation=qmt_context_rebuilt / affectedJournalSequence=journal 当前 record_sequence / recoveryMode=terminal_process_restarted / operatorEvidenceDigest=64位小写hex / observationTime=RFC3339；格式错误会导致 qmt-datasource 启动 crash loop` | `apps/mist/src/inspection/pre-market-inspection.service.ts:841:11` | `remediation.push( '1. 首选：重启 QMT 终端 (XtItClient.exe，需人工登录)——bridge 重注册携带新 startedAt 后自动解锁，无需手工文件', '2` |
| string | `3. 验证：GET http://qmt-datasource:9002/health → subscriptions.reconciliationRequired=false` | `apps/mist/src/inspection/pre-market-inspection.service.ts:842:11` | `remediation.push( '1. 首选：重启 QMT 终端 (XtItClient.exe，需人工登录)——bridge 重注册携带新 startedAt 后自动解锁，无需手工文件', '2` |
| string | `QMT Journal is corrupted or unreadable` | `apps/mist/src/inspection/pre-market-inspection.service.ts:846:21` | `errors.push('QMT Journal is corrupted or unreadable')` |
| string | `degraded` | `apps/mist/src/inspection/pre-market-inspection.service.ts:852:37` | `startupRecon['phase'] === 'degraded'` |
| string | `TDX & QMT 数据源就绪，Journal 对账健康` | `apps/mist/src/inspection/pre-market-inspection.service.ts:884:16` | `summary: 'TDX & QMT 数据源就绪，Journal 对账健康'` |
| string | `未获取到前一交易日（首日或日历初始化），跳过 K 线校验` | `apps/mist/src/inspection/pre-market-inspection.service.ts:897:18` | `summary: '未获取到前一交易日（首日或日历初始化），跳过 K 线校验'` |
| string | `当前无 ACTIVE 订阅标的，K 线基线无需校验` | `apps/mist/src/inspection/pre-market-inspection.service.ts:923:18` | `summary: '当前无 ACTIVE 订阅标的，K 线基线无需校验'` |
| number | `10` | `apps/mist/src/inspection/pre-market-inspection.service.ts:955:40` | `missingItems.slice(0, 10)` |
| string | `, ` | `apps/mist/src/inspection/pre-market-inspection.service.ts:957:45` | `[...missingTargets].join(', ')` |
| string | `, ` | `apps/mist/src/inspection/pre-market-inspection.service.ts:988:13` | `Object.entries(bySource) .map(([s, c]) => `${s}: ${c} 标的`) .join(', ')` |
| string | `TDX_BASE_URL` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1005:38` | `this.configService.get<string>('TDX_BASE_URL')` |
| string | `TDX Bridge TCP 未就绪 (bridge_ready=0)` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1022:21` | `errors.push('TDX Bridge TCP 未就绪 (bridge_ready=0)')` |
| string | `QMT Bridge TCP 未就绪 (bridge_ready=0)` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1036:21` | `errors.push('QMT Bridge TCP 未就绪 (bridge_ready=0)')` |
| string | `实时行情 Bridge / WS 链路异常` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1045:18` | `summary: '实时行情 Bridge / WS 链路异常'` |
| string | `TDX / QMT Bridge TCP 与 WebSocket 就绪` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1055:16` | `summary: 'TDX / QMT Bridge TCP 与 WebSocket 就绪'` |
| string | `SELECT 1` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1069:37` | `this.securityRepo.query('SELECT 1')` |
| string | `SIGNAL_HEALTH_URL` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1076:38` | `this.configService.get<string>('SIGNAL_HEALTH_URL')` |
| string | `底层基础设施或服务异常` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1096:18` | `summary: '底层基础设施或服务异常'` |
| string | `MySQL 与 Signal 运行正常` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1106:16` | `summary: 'MySQL 与 Signal 运行正常'` |
| string | `BACKEND_HEALTH_URL` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1117:38` | `this.configService.get<string>('BACKEND_HEALTH_URL')` |
| string | `SIGNAL_HEALTH_URL` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1120:38` | `this.configService.get<string>('SIGNAL_HEALTH_URL')` |
| string | `TDX_BASE_URL` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1123:38` | `this.configService.get<string>('TDX_BASE_URL')` |
| string | `OO_ALERT_FEISHU_WEBHOOK` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1129:38` | `this.configService.get<string>('OO_ALERT_FEISHU_WEBHOOK')` |
| string | `NOTIFICATION_FEISHU_WEBHOOK` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1130:38` | `this.configService.get<string>('NOTIFICATION_FEISHU_WEBHOOK')` |
| string | `飞书告警 Webhook 未配置 (NOTIFICATION_FEISHU_WEBHOOK 缺失)` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1145:19` | `errors.push('飞书告警 Webhook 未配置 (NOTIFICATION_FEISHU_WEBHOOK 缺失)')` |
| string | `在 .env 中配置有效飞书群机器人 Webhook: NOTIFICATION_FEISHU_WEBHOOK` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1147:9` | `remediation.push( '在 .env 中配置有效飞书群机器人 Webhook: NOTIFICATION_FEISHU_WEBHOOK', )` |
| string | `on` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1179:24` | `prodMode !== 'on'` |
| string | `在 Windows 宿主机执行: Set-DockerEnvValue -Path F:\MistDocker\.env -Key REALTIME_PRODUCTIZATION_MODE -Value on; docker compose up -d --force-recreate mist-backend` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1182:11` | `remediation.push( '在 Windows 宿主机执行: Set-DockerEnvValue -Path F:\\MistDocker\\.env -Key REALTIME_PROD` |
| string | `on` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1185:25` | `stratMode !== 'on'` |
| string | `在 Windows 宿主机执行: Set-DockerEnvValue -Path F:\MistDocker\.env -Key REALTIME_STRATEGY_MODE -Value on; docker compose up -d --force-recreate mist-backend` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1188:11` | `remediation.push( '在 Windows 宿主机执行: Set-DockerEnvValue -Path F:\\MistDocker\\.env -Key REALTIME_STRA` |
| string | `Backend Realtime Redis 处于不可用状态` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1192:21` | `errors.push('Backend Realtime Redis 处于不可用状态')` |
| string | `检查 mist-realtime-redis 容器状态及 MIST_REALTIME_REDIS_URL 配置` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1194:11` | `remediation.push( '检查 mist-realtime-redis 容器状态及 MIST_REALTIME_REDIS_URL 配置', )` |
| string | `Backend 订阅生命周期自动对账处于禁用状态 (autoReconcile=false)` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1199:11` | `errors.push( 'Backend 订阅生命周期自动对账处于禁用状态 (autoReconcile=false)', )` |
| string | `在 MySQL 中执行: INSERT INTO runtime_configs (config_key, config_value) VALUES ('realtime_subscription_auto_reconcile', 'true') ON DUPLICATE KEY UPDATE config_value='true';` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1202:11` | `remediation.push( "在 MySQL 中执行: INSERT INTO runtime_configs (config_key, config_value) VALUES ('real` |
| string | `on` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1229:28` | `realtimeMode !== 'on'` |
| string | `在 Windows 宿主机执行: Set-DockerEnvValue -Path F:\MistDocker\.env -Key REALTIME_STRATEGY_MODE -Value on; docker compose up -d --force-recreate mist-signal` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1232:11` | `remediation.push( '在 Windows 宿主机执行: Set-DockerEnvValue -Path F:\\MistDocker\\.env -Key REALTIME_STRA` |
| string | `builtin` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1246:20` | `mode !== 'builtin'` |
| string | `builtin` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1262:20` | `mode !== 'builtin'` |
| string | `PreMarketInspection` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1296:7` | `deliverFeishuOpsPost( this.configService, this.buildFeishuPost(report), this.logger, 'PreMarketInspe` |
| string | `PASSED` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1308:47` | `report.overallStatus === 'PASSED'` |
| string | `全系统就绪，距离 09:15 订阅重置还有 15 分钟，距离 09:30 开盘还有 30 分钟。` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1324:9` | `rows.push( '全系统就绪，距离 09:15 订阅重置还有 15 分钟，距离 09:30 开盘还有 30 分钟。', )` |
| string | `————` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1327:17` | `rows.push('————', '⚠️ 故障详情与排查指引：')` |
| string | `⚠️ 故障详情与排查指引：` | `apps/mist/src/inspection/pre-market-inspection.service.ts:1327:25` | `rows.push('————', '⚠️ 故障详情与排查指引：')` |
| string | `json` | `apps/mist/src/main.ts:17:21` | `app.useBodyParser('json', { limit: EXPRESS_JSON_BODY_LIMIT })` |
| string | `REALTIME_PRODUCTIZATION_MODE` | `apps/mist/src/main.ts:21:40` | `app.get(ConfigService).get<string>('REALTIME_PRODUCTIZATION_MODE')` |
| string | `Mist API` | `apps/mist/src/main.ts:29:17` | `new DocumentBuilder() .setTitle('Mist API')` |
| string | `Stock market analysis and alert system - Technical indicators and Chan Theory analysis

## Multi-Data Source Support

This API supports multiple data sources for K-line data:

- **ef** - East Money (default)
- **tdx** - TongDaXin
- **qmt** - 大 QMT

Most endpoints accept an optional `source` parameter to specify which data source to use.
If not provided, the default source for the application will be used.

## API Endpoints

- **Health**: `GET /app/hello` - Health check
- **Indicators**: `POST /v1/indicators/*` - Technical indicators and K-line data (MACD, RSI, KDJ, K-line)
- **Chan Theory**: `POST /v1/chan/*` - Chan Theory analysis (Merge K, Bi, Fenxing, Channel)
- **Security**: `GET\|POST\|PUT\|DELETE /v1/securities*` and `/v1/security-sources` - Security management

## Unified Response Format

All HTTP endpoints return responses in a unified format with `success`, `statusCode`, `message`, `data`, `timestamp`, and `requestId` fields.` | `apps/mist/src/main.ts:31:9` | `new DocumentBuilder() .setTitle('Mist API') .setDescription( `Stock market analysis and alert system` |
| string | `2.0` | `apps/mist/src/main.ts:55:19` | `new DocumentBuilder() .setTitle('Mist API') .setDescription( `Stock market analysis and alert system` |
| string | `health` | `apps/mist/src/main.ts:56:15` | `new DocumentBuilder() .setTitle('Mist API') .setDescription( `Stock market analysis and alert system` |
| string | `Health check endpoints` | `apps/mist/src/main.ts:56:25` | `new DocumentBuilder() .setTitle('Mist API') .setDescription( `Stock market analysis and alert system` |
| string | `indicator` | `apps/mist/src/main.ts:57:15` | `new DocumentBuilder() .setTitle('Mist API') .setDescription( `Stock market analysis and alert system` |
| string | `Technical Indicators - MACD, RSI, KDJ, K-line data` | `apps/mist/src/main.ts:57:28` | `new DocumentBuilder() .setTitle('Mist API') .setDescription( `Stock market analysis and alert system` |
| string | `chan` | `apps/mist/src/main.ts:58:15` | `new DocumentBuilder() .setTitle('Mist API') .setDescription( `Stock market analysis and alert system` |
| string | `Chan Theory Analysis - Merge K, Bi, Fenxing, Channel` | `apps/mist/src/main.ts:58:23` | `new DocumentBuilder() .setTitle('Mist API') .setDescription( `Stock market analysis and alert system` |
| string | `security v1` | `apps/mist/src/main.ts:59:15` | `new DocumentBuilder() .setTitle('Mist API') .setDescription( `Stock market analysis and alert system` |
| string | `Security management endpoints (v1)` | `apps/mist/src/main.ts:59:30` | `new DocumentBuilder() .setTitle('Mist API') .setDescription( `Stock market analysis and alert system` |
| string | `realtime subscriptions v1` | `apps/mist/src/main.ts:61:9` | `new DocumentBuilder() .setTitle('Mist API') .setDescription( `Stock market analysis and alert system` |
| string | `Immutable realtime routing assignments and convergence inventory` | `apps/mist/src/main.ts:62:9` | `new DocumentBuilder() .setTitle('Mist API') .setDescription( `Stock market analysis and alert system` |
| string | `http://localhost:8001` | `apps/mist/src/main.ts:64:18` | `new DocumentBuilder() .setTitle('Mist API') .setDescription( `Stock market analysis and alert system` |
| string | `Local development` | `apps/mist/src/main.ts:64:43` | `new DocumentBuilder() .setTitle('Mist API') .setDescription( `Stock market analysis and alert system` |
| string | `qmt` | `apps/mist/src/realtime/auction/opening-auction-capture.service.ts:96:29` | `snapshot.source !== 'qmt'` |
| string | `INDEX` | `apps/mist/src/realtime/auction/opening-auction-capture.service.ts:221:28` | `assetClass === 'INDEX'` |
| string | `PREVIEW_0922` | `apps/mist/src/realtime/auction/opening-auction-capture.service.ts:233:16` | `phase: 'PREVIEW_0922'` |
| string | `OPEN_0925` | `apps/mist/src/realtime/auction/opening-auction-capture.service.ts:284:16` | `phase: 'OPEN_0925'` |
| string | `qmt` | `apps/mist/src/realtime/auction/opening-auction-capture.service.ts:297:13` | `buildOpeningAuctionRedisKey( tradingDay, 'qmt', quote.securityId, )` |
| string | `EX` | `apps/mist/src/realtime/auction/opening-auction-capture.service.ts:303:13` | `this.redis.client.set( key, JSON.stringify(quote), 'EX', OPENING_AUCTION_REDIS_TTL_SECONDS, )` |
| string | `INDEX` | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:87:22` | `assetClass === 'INDEX'` |
| string | `NONE` | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:113:29` | `unmatchedSide: 'NONE'` |
| string | `BUY` | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:116:24` | `unmatchedSide: 'BUY'` |
| string | `SELL` | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:117:24` | `unmatchedSide: 'SELL'` |
| string | `qmt` | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:171:13` | `source: 'qmt'` |
| string | `ETF` | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:190:28` | `assetClass === 'ETF'` |
| string | `qmt` | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:229:13` | `source: 'qmt'` |
| string | `MATCHED` | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:231:20` | `auctionStatus: 'MATCHED'` |
| string | `ETF` | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:244:28` | `assetClass === 'ETF'` |
| string | `qmt` | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:274:13` | `source: 'qmt'` |
| string | `NONE` | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:285:20` | `unmatchedSide: 'NONE'` |
| string | `qmt` | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:306:13` | `source: 'qmt'` |
| string | `INDEX` | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:307:17` | `assetClass: 'INDEX'` |
| string | `NONE` | `apps/mist/src/realtime/auction/opening-auction-quote.mapper.ts:317:20` | `unmatchedSide: 'NONE'` |
| number | `4` | `apps/mist/src/realtime/candle/candle-bucket.util.ts:107:45` | `zoned.getFullYear().toString().padStart(4, '0')` |
| string | `valid` | `apps/mist/src/realtime/candle/candle-finalizer.ts:135:31` | `candle.validity === 'valid'` |
| string | `sealed candle record` | `apps/mist/src/realtime/candle/candle-finalizer.ts:142:11` | `assertRealtimeRedisBytes( 'sealed candle record', compactRecord, REALTIME_REDIS_RECORD_LIMITS.sealed` |
| string | `candle manifest record` | `apps/mist/src/realtime/candle/candle-finalizer.ts:152:9` | `assertRealtimeRedisBytes( 'candle manifest record', JSON.stringify(manifest), REALTIME_REDIS_RECORD_` |
| number | `1000` | `apps/mist/src/realtime/candle/candle-finalizer.ts:165:28` | `nowMs / 1_000` |
| number | `1000` | `apps/mist/src/realtime/candle/candle-finalizer.ts:172:67` | `nowMs / 1_000` |
| string | `valid` | `apps/mist/src/realtime/candle/candle-finalizer.ts:176:29` | `candle.validity === 'valid'` |
| string | `valid` | `apps/mist/src/realtime/candle/candle-finalizer.ts:183:36` | `candle.validity === 'valid'` |
| string | `closingCumulativeVolume` | `apps/mist/src/realtime/candle/candle-finalizer.ts:193:23` | `multi.hdel(wmK, 'closingCumulativeVolume')` |
| string | `closingCumulativeAmount` | `apps/mist/src/realtime/candle/candle-finalizer.ts:196:23` | `multi.hdel(wmK, 'closingCumulativeAmount')` |
| string | `invalidReason` | `apps/mist/src/realtime/candle/candle-finalizer.ts:199:23` | `multi.hdel(wmK, 'invalidReason')` |
| string | `valid` | `apps/mist/src/realtime/candle/candle-finalizer.ts:233:31` | `candle.validity === 'valid'` |
| string | `candle manifest record` | `apps/mist/src/realtime/candle/candle-finalizer.ts:288:9` | `assertRealtimeRedisBytes( 'candle manifest record', JSON.stringify(manifest), REALTIME_REDIS_RECORD_` |
| number | `1000` | `apps/mist/src/realtime/candle/candle-finalizer.ts:300:28` | `nowMs / 1_000` |
| number | `1000` | `apps/mist/src/realtime/candle/candle-finalizer.ts:304:67` | `nowMs / 1_000` |
| string | `discarded` | `apps/mist/src/realtime/candle/candle-finalizer.ts:309:16` | `outcome: 'discarded'` |
| string | `closingCumulativeVolume` | `apps/mist/src/realtime/candle/candle-finalizer.ts:312:21` | `multi.hdel(wmK, 'closingCumulativeVolume')` |
| string | `closingCumulativeAmount` | `apps/mist/src/realtime/candle/candle-finalizer.ts:313:21` | `multi.hdel(wmK, 'closingCumulativeAmount')` |
| string | `provisional` | `apps/mist/src/realtime/candle/candle-finalizer.ts:386:10` | `q: 'provisional'` |
| string | `no_event_time` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:126:61` | `this.recordSkip(snapshot.source, snapshot.securityId, 'no_event_time')` |
| string | `no_event_time` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:127:53` | `reason: 'no_event_time'` |
| string | `out_of_session` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:132:61` | `this.recordSkip(snapshot.source, snapshot.securityId, 'out_of_session')` |
| string | `out_of_session` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:133:53` | `reason: 'out_of_session'` |
| string | `late_after_grace` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:140:53` | `reason: 'late_after_grace'` |
| string | `not_aggregation_eligible` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:176:11` | `this.recordSkip( snapshot.source, snapshot.securityId, 'not_aggregation_eligible', )` |
| string | `not_aggregation_eligible` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:180:19` | `reason: 'not_aggregation_eligible'` |
| string | `duplicate_or_late` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:200:53` | `reason: 'duplicate_or_late'` |
| string | `candidate_capacity_exceeded` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:206:17` | `reason: 'candidate_capacity_exceeded'` |
| string | `not_aggregation_eligible` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:213:17` | `reason: 'not_aggregation_eligible'` |
| string | `late_after_grace` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:450:53` | `reason: 'late_after_grace'` |
| string | `duplicate_or_late` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:455:53` | `reason: 'duplicate_or_late'` |
| string | `invalid_price` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:465:17` | `reason: 'invalid_price'` |
| string | `counter_reset` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:509:17` | `reason: 'counter_reset'` |
| string | `current` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:553:33` | `position: 'current'` |
| string | `prior` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:556:33` | `position: 'prior'` |
| string | `provisional` | `apps/mist/src/realtime/candle/open-candle-aggregator.ts:693:14` | `quality: 'provisional'` |
| number | `50` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:189:7` | `Math.max( 50, Math.floor(DUE_SCAN_INTERVAL_MS / clockSpeed), )` |
| string | `off` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:219:40` | `this.mode === 'off'` |
| string | `off` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:222:25` | `this.mode === 'off'` |
| string | `ingest_gated` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:225:39` | `trace.getActiveSpan()?.addEvent('ingest_gated', { reason })` |
| string | `ingestGated` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:226:43` | `trace.getActiveSpan()?.setAttribute('ingestGated', reason)` |
| string | `queue_overflow` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:241:39` | `trace.getActiveSpan()?.addEvent('queue_overflow', { securityId: snapshot.securityId, })` |
| string | `skippedReason` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:244:43` | `trace.getActiveSpan()?.setAttribute('skippedReason', 'queue_overflow')` |
| string | `queue_overflow` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:244:60` | `trace.getActiveSpan()?.setAttribute('skippedReason', 'queue_overflow')` |
| string | `queue_overflow` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:254:9` | `this.aggregator.markInvalid( snapshot.securityId, snapshot.source, 'queue_overflow', bucket?.bucketS` |
| string | `redis_client_unavailable` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:268:39` | `trace.getActiveSpan()?.addEvent('redis_client_unavailable', { securityId: snapshot.securityId, })` |
| string | `skippedReason` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:273:24` | `trace .getActiveSpan() ?.setAttribute('skippedReason', 'redis_client_unavailable')` |
| string | `redis_client_unavailable` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:273:41` | `trace .getActiveSpan() ?.setAttribute('skippedReason', 'redis_client_unavailable')` |
| string | `startup_boundary_skip` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:288:39` | `trace.getActiveSpan()?.addEvent('startup_boundary_skip', { securityId: snapshot.securityId, bucketSt` |
| string | `skippedReason` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:294:24` | `trace .getActiveSpan() ?.setAttribute('skippedReason', 'startup_boundary_skip')` |
| string | `startup_boundary_skip` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:294:41` | `trace .getActiveSpan() ?.setAttribute('skippedReason', 'startup_boundary_skip')` |
| string | `bucketStartMs` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:297:24` | `trace .getActiveSpan() ?.setAttribute('bucketStartMs', snapshotBucket.bucketStartMs)` |
| string | `quantity_missing_frame` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:311:39` | `trace.getActiveSpan()?.addEvent('quantity_missing_frame', { securityId: snapshot.securityId, source:` |
| string | `tdx` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:344:27` | `snapshot.source === 'tdx'` |
| string | `skipped` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:362:12` | `case 'skipped': if (outcome.reason === 'late_after_grace') { this.recordCount( this.lateAfterGraceCo` |
| string | `late_after_grace` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:363:32` | `outcome.reason === 'late_after_grace'` |
| string | `skippedReason` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:369:36` | `activeSpan?.setAttribute('skippedReason', 'late_after_grace')` |
| string | `late_after_grace` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:369:53` | `activeSpan?.setAttribute('skippedReason', 'late_after_grace')` |
| string | `bucketStartMs` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:372:15` | `activeSpan?.setAttribute( 'bucketStartMs', snapshotBucket.bucketStartMs, )` |
| string | `candidate_capacity_exceeded` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:376:39` | `outcome.reason === 'candidate_capacity_exceeded'` |
| string | `skippedReason` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:383:13` | `activeSpan?.setAttribute( 'skippedReason', 'candidate_capacity_exceeded', )` |
| string | `candidate_capacity_exceeded` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:384:13` | `activeSpan?.setAttribute( 'skippedReason', 'candidate_capacity_exceeded', )` |
| string | `bucketStartMs` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:388:15` | `activeSpan?.setAttribute( 'bucketStartMs', snapshotBucket.bucketStartMs, )` |
| string | `skipped` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:395:32` | `activeSpan?.addEvent('skipped', { reason: outcome.reason })` |
| string | `skippedReason` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:396:36` | `activeSpan?.setAttribute('skippedReason', outcome.reason)` |
| string | `bucketStartMs` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:399:15` | `activeSpan?.setAttribute( 'bucketStartMs', snapshotBucket.bucketStartMs, )` |
| string | `out_of_session` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:403:34` | `outcome.reason === 'out_of_session'` |
| string | `opened` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:415:12` | `case 'opened': await this.registerDueIfFirst( client, outcome.bucket, { securityId: snapshot.securit` |
| string | `updated` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:429:12` | `case 'updated': // Normally this is a local no-op. If the first registration failed, // the next acc` |
| string | `rolled-over` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:446:12` | `case 'rolled-over': await this.registerDueIfFirst( client, outcome.opened, { securityId: snapshot.se` |
| string | `invalidated` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:460:12` | `case 'invalidated': // A first snapshot can open an already-invalid candidate (for example, // a cou` |
| string | `due_registration_too_late` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:515:39` | `trace.getActiveSpan()?.addEvent('due_registration_too_late', { securityId: identity.securityId, buck` |
| string | `candle manifest record` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:552:9` | `assertRealtimeRedisBytes( 'candle manifest record', JSON.stringify(manifest), REALTIME_REDIS_RECORD_` |
| number | `1000` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:560:35` | `acceptedAt / 1_000` |
| number | `1000` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:565:45` | `acceptedAt / 1_000` |
| string | `due_registration_failed` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:584:39` | `trace.getActiveSpan()?.addEvent('due_registration_failed', { securityId: identity.securityId, bucket` |
| string | `redis_due_registration_failed` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:599:11` | `this.aggregator.markInvalid( identity.securityId, identity.source, 'redis_due_registration_failed', ` |
| string | `ready` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:616:44` | `client.status !== 'ready'` |
| string | `LIMIT` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:636:9` | `client.zrangebyscore( dueKey(tradingDay), 0, now, 'LIMIT', 0, REALTIME_REDIS_RANGE_BATCH_SIZE, )` |
| string | `malformed_due_member` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:654:41` | `trace.getActiveSpan()?.addEvent('malformed_due_member', { member, })` |
| string | `due_admission_overflow` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:674:41` | `trace.getActiveSpan()?.addEvent('due_admission_overflow', { securityId: decoded.securityId, })` |
| string | `+inf` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:765:9` | `client.zrangebyscore( dueKey(tradingDay), 0, '+inf', 'LIMIT', 0, REALTIME_REDIS_RANGE_BATCH_SIZE, )` |
| string | `LIMIT` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:766:9` | `client.zrangebyscore( dueKey(tradingDay), 0, '+inf', 'LIMIT', 0, REALTIME_REDIS_RANGE_BATCH_SIZE, )` |
| string | `candle manifest record` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:780:11` | `assertRealtimeRedisBytes( 'candle manifest record', JSON.stringify(manifest), REALTIME_REDIS_RECORD_` |
| string | `candle.due.finalize` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:896:26` | `withCandleSpan('candle.due.finalize', async (span) => { span.setAttribute('source', decoded.source);` |
| string | `source` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:897:25` | `span.setAttribute('source', decoded.source)` |
| string | `securityId` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:898:25` | `span.setAttribute('securityId', decoded.securityId)` |
| string | `bucketStartMs` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:899:25` | `span.setAttribute('bucketStartMs', decoded.bucketStartMs)` |
| string | `already_sealed` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:901:23` | `span.addEvent('already_sealed')` |
| string | `verdict` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:902:27` | `span.setAttribute('verdict', 'already_sealed')` |
| string | `already_sealed` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:902:38` | `span.setAttribute('verdict', 'already_sealed')` |
| string | `finalization_horizon_exceeded` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:921:23` | `span.addEvent('finalization_horizon_exceeded')` |
| string | `verdict` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:922:27` | `span.setAttribute('verdict', 'hard_horizon')` |
| string | `hard_horizon` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:922:38` | `span.setAttribute('verdict', 'hard_horizon')` |
| string | `hard_horizon` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:923:63` | `message: 'hard_horizon'` |
| string | `valid` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:945:35` | `sealed.validity === 'valid'` |
| string | `sealed` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:946:27` | `span.addEvent('sealed')` |
| string | `verdict` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:947:31` | `span.setAttribute('verdict', 'sealed')` |
| string | `sealed` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:947:42` | `span.setAttribute('verdict', 'sealed')` |
| string | `discarded` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:953:27` | `span.addEvent('discarded', { reason: sealed.invalidReason ?? 'invalid', })` |
| string | `verdict` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:956:31` | `span.setAttribute('verdict', 'discarded')` |
| string | `discarded` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:956:42` | `span.setAttribute('verdict', 'discarded')` |
| string | `discardReason` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:958:15` | `span.setAttribute( 'discardReason', sealed.invalidReason ?? 'invalid', )` |
| string | `valid` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:970:33` | `sealed.validity === 'valid'` |
| string | `seal_failed` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:982:25` | `span.addEvent('seal_failed')` |
| string | `verdict` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:983:29` | `span.setAttribute('verdict', 'seal_failed')` |
| string | `seal_failed` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:983:40` | `span.setAttribute('verdict', 'seal_failed')` |
| string | `seal_failed` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:986:22` | `message: 'seal_failed'` |
| string | `discarded` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:995:21` | `span.addEvent('discarded', { reason })` |
| string | `verdict` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:996:25` | `span.setAttribute('verdict', 'discarded')` |
| string | `discarded` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:996:36` | `span.setAttribute('verdict', 'discarded')` |
| string | `discardReason` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:997:25` | `span.setAttribute('discardReason', reason)` |
| string | `1m` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:1031:15` | `period: '1m'` |
| string | `sealed` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:1033:16` | `outcome: 'sealed'` |
| string | `1m` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:1047:15` | `period: '1m'` |
| string | `discarded` | `apps/mist/src/realtime/candle/realtime-market-data-product.service.ts:1049:16` | `outcome: 'discarded'` |
| string | `yes` | `apps/mist/src/realtime/clock.service.ts:34:23` | `rawMockMode === 'yes'` |
| number | `5` | `apps/mist/src/realtime/clock.service.ts:60:75` | `parsedSpeed > 5` |
| string | `mist-backend` | `apps/mist/src/realtime/observability/candle-metrics.ts:26:34` | `metrics.getMeter('mist-backend', '0.1.0')` |
| string | `0.1.0` | `apps/mist/src/realtime/observability/candle-metrics.ts:26:50` | `metrics.getMeter('mist-backend', '0.1.0')` |
| string | `mist_candle_sealed_total` | `apps/mist/src/realtime/observability/candle-metrics.ts:29:28` | `meter .createObservableGauge('mist_candle_sealed_total', { description: 'Sealed realtime candles (pr` |
| string | `Sealed realtime candles (process-local)` | `apps/mist/src/realtime/observability/candle-metrics.ts:30:20` | `description: 'Sealed realtime candles (process-local)'` |
| string | `mist_candle_discard_total` | `apps/mist/src/realtime/observability/candle-metrics.ts:37:28` | `meter .createObservableGauge('mist_candle_discard_total', { description: 'Discarded realtime candles` |
| string | `Discarded realtime candles by reason` | `apps/mist/src/realtime/observability/candle-metrics.ts:38:20` | `description: 'Discarded realtime candles by reason'` |
| string | `mist_candle_late_after_grace_total` | `apps/mist/src/realtime/observability/candle-metrics.ts:56:28` | `meter .createObservableGauge('mist_candle_late_after_grace_total', { description: 'Frames skipped as` |
| string | `Frames skipped as late after grace` | `apps/mist/src/realtime/observability/candle-metrics.ts:57:20` | `description: 'Frames skipped as late after grace'` |
| string | `mist_candle_capacity_exceeded_total` | `apps/mist/src/realtime/observability/candle-metrics.ts:70:28` | `meter .createObservableGauge('mist_candle_capacity_exceeded_total', { description: 'Frames skipped f` |
| string | `Frames skipped for candidate capacity` | `apps/mist/src/realtime/observability/candle-metrics.ts:71:20` | `description: 'Frames skipped for candidate capacity'` |
| string | `mist_candle_snapshot_overflow_total` | `apps/mist/src/realtime/observability/candle-metrics.ts:84:28` | `meter .createObservableGauge('mist_candle_snapshot_overflow_total', { description: 'Queue admissions` |
| string | `Queue admissions rejected (snapshot overflow)` | `apps/mist/src/realtime/observability/candle-metrics.ts:85:20` | `description: 'Queue admissions rejected (snapshot overflow)'` |
| string | `mist_candle_due_admission_overflow_total` | `apps/mist/src/realtime/observability/candle-metrics.ts:92:28` | `meter .createObservableGauge('mist_candle_due_admission_overflow_total', { description: 'Due members` |
| string | `Due members rejected (admission overflow)` | `apps/mist/src/realtime/observability/candle-metrics.ts:93:20` | `description: 'Due members rejected (admission overflow)'` |
| string | `mist_candle_due_scan_failure_total` | `apps/mist/src/realtime/observability/candle-metrics.ts:102:28` | `meter .createObservableGauge('mist_candle_due_scan_failure_total', { description: 'Due scan failures` |
| string | `Due scan failures` | `apps/mist/src/realtime/observability/candle-metrics.ts:103:20` | `description: 'Due scan failures'` |
| string | `mist_candle_due_registration_failure_total` | `apps/mist/src/realtime/observability/candle-metrics.ts:110:28` | `meter .createObservableGauge('mist_candle_due_registration_failure_total', { description: 'Due regis` |
| string | `Due registration failures` | `apps/mist/src/realtime/observability/candle-metrics.ts:111:20` | `description: 'Due registration failures'` |
| string | `mist_candle_finalization_horizon_exceeded_total` | `apps/mist/src/realtime/observability/candle-metrics.ts:118:28` | `meter .createObservableGauge('mist_candle_finalization_horizon_exceeded_total', { description: 'Due ` |
| string | `Due members released at hard horizon` | `apps/mist/src/realtime/observability/candle-metrics.ts:119:20` | `description: 'Due members released at hard horizon'` |
| string | `mist_candle_skip_total` | `apps/mist/src/realtime/observability/candle-metrics.ts:128:28` | `meter .createObservableGauge('mist_candle_skip_total', { description: 'Snapshots skipped by reason',` |
| string | `Snapshots skipped by reason` | `apps/mist/src/realtime/observability/candle-metrics.ts:129:20` | `description: 'Snapshots skipped by reason'` |
| string | `mist-backend` | `apps/mist/src/realtime/observability/startup-compensation-metrics.ts:18:34` | `metrics.getMeter('mist-backend', '0.1.0')` |
| string | `0.1.0` | `apps/mist/src/realtime/observability/startup-compensation-metrics.ts:18:50` | `metrics.getMeter('mist-backend', '0.1.0')` |
| string | `mist_startup_compensation_total` | `apps/mist/src/realtime/observability/startup-compensation-metrics.ts:21:28` | `meter .createObservableGauge('mist_startup_compensation_total', { description: 'Startup strategy-tri` |
| string | `Startup strategy-trigger compensation outcome (one-shot marker)` | `apps/mist/src/realtime/observability/startup-compensation-metrics.ts:23:9` | `description: 'Startup strategy-trigger compensation outcome (one-shot marker)'` |
| string | `mist-backend` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:24:34` | `metrics.getMeter('mist-backend', '0.1.0')` |
| string | `0.1.0` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:24:50` | `metrics.getMeter('mist-backend', '0.1.0')` |
| string | `mist_realtime_subscription_desired_count` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:48:5` | `sourceGauge( 'mist_realtime_subscription_desired_count', 'Desired subscription symbols per source (D` |
| string | `Desired subscription symbols per source (DB assignments, ACTIVE)` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:49:5` | `sourceGauge( 'mist_realtime_subscription_desired_count', 'Desired subscription symbols per source (D` |
| string | `mist_realtime_subscription_active_count` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:53:5` | `sourceGauge( 'mist_realtime_subscription_active_count', 'Active subscription symbols per source (pro` |
| string | `Active subscription symbols per source (provider readback)` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:54:5` | `sourceGauge( 'mist_realtime_subscription_active_count', 'Active subscription symbols per source (pro` |
| string | `mist_realtime_subscription_converged_count` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:58:5` | `sourceGauge( 'mist_realtime_subscription_converged_count', 'Converged assignments per source', (entr` |
| string | `Converged assignments per source` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:59:5` | `sourceGauge( 'mist_realtime_subscription_converged_count', 'Converged assignments per source', (entr` |
| string | `mist_realtime_subscription_deferred_removal_count` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:63:5` | `sourceGauge( 'mist_realtime_subscription_deferred_removal_count', 'Assignments awaiting deferred rem` |
| string | `Assignments awaiting deferred removal per source` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:64:5` | `sourceGauge( 'mist_realtime_subscription_deferred_removal_count', 'Assignments awaiting deferred rem` |
| string | `mist_realtime_subscription_last_attempt_age_seconds` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:68:5` | `sourceGauge( 'mist_realtime_subscription_last_attempt_age_seconds', 'Seconds since last reconciliati` |
| string | `Seconds since last reconciliation attempt per source (null = never)` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:69:5` | `sourceGauge( 'mist_realtime_subscription_last_attempt_age_seconds', 'Seconds since last reconciliati` |
| string | `mist_realtime_subscription_last_success_age_seconds` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:73:5` | `sourceGauge( 'mist_realtime_subscription_last_success_age_seconds', 'Seconds since last successful r` |
| string | `Seconds since last successful reconciliation per source (null = never)` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:74:5` | `sourceGauge( 'mist_realtime_subscription_last_success_age_seconds', 'Seconds since last successful r` |
| string | `mist_realtime_subscription_trigger_total` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:79:28` | `meter .createObservableGauge('mist_realtime_subscription_trigger_total', { description: 'Reconciliat` |
| string | `Reconciliation triggers per source (bounded enum)` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:80:20` | `description: 'Reconciliation triggers per source (bounded enum)'` |
| string | `mist_realtime_subscription_result_total` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:95:28` | `meter .createObservableGauge('mist_realtime_subscription_result_total', { description: 'Reconciliati` |
| string | `Reconciliation results per source (bounded enum)` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:96:20` | `description: 'Reconciliation results per source (bounded enum)'` |
| string | `mist_realtime_allowlist_assigned_total` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:121:28` | `meter .createObservableGauge('mist_realtime_allowlist_assigned_total', { description: 'Assigned (DB-` |
| string | `Assigned (DB-declared) allowlist entries per source` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:122:20` | `description: 'Assigned (DB-declared) allowlist entries per source'` |
| string | `mist_realtime_allowlist_effective_total` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:131:28` | `meter .createObservableGauge('mist_realtime_allowlist_effective_total', { description: 'Effective (p` |
| string | `Effective (provider-converged) allowlist entries per source` | `apps/mist/src/realtime/observability/subscription-lifecycle-metrics.ts:133:9` | `description: 'Effective (provider-converged) allowlist entries per source'` |
| string | `mist-backend` | `apps/mist/src/realtime/observability/tracer.ts:5:19` | `trace.getTracer('mist-backend')` |
| string | `off` | `apps/mist/src/realtime/realtime-ingress.module.ts:116:19` | `mode === 'off'` |
| string | `realtime.native_snapshot` | `apps/mist/src/realtime/realtime-native-map.decoder.ts:45:24` | `parsed['type'] !== 'realtime.native_snapshot'` |
| string | `tdx` | `apps/mist/src/realtime/realtime-native-map.decoder.ts:65:27` | `expectedProvider === 'tdx'` |
| string | `MIST_REALTIME_REDIS_URL` | `apps/mist/src/realtime/realtime-redis.service.ts:50:40` | `this.config.get<string>('MIST_REALTIME_REDIS_URL')` |
| string | `REALTIME_PRODUCTIZATION_MODE` | `apps/mist/src/realtime/realtime-redis.service.ts:52:31` | `this.config.get<string>('REALTIME_PRODUCTIZATION_MODE')` |
| string | `off` | `apps/mist/src/realtime/realtime-redis.service.ts:68:26` | `this.mode !== 'off'` |
| string | `ready` | `apps/mist/src/realtime/realtime-redis.service.ts:73:59` | `this.client?.status === 'ready'` |
| number | `5000` | `apps/mist/src/realtime/realtime-redis.service.ts:92:23` | `connectTimeout: 5_000` |
| number | `3000` | `apps/mist/src/realtime/realtime-redis.service.ts:93:23` | `commandTimeout: 3_000` |
| number | `500` | `apps/mist/src/realtime/realtime-redis.service.ts:95:50` | `times * 500` |
| number | `5000` | `apps/mist/src/realtime/realtime-redis.service.ts:95:55` | `Math.min(times * 500, 5_000)` |
| string | `reconnecting` | `apps/mist/src/realtime/realtime-redis.service.ts:104:25` | `this.ownedClient.on('reconnecting', (delay: number) => { this.logger.warn(`Realtime Redis reconnecti` |
| number | `101` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:58:58` | `source === DataSource.TDX ? 1 : 101` |
| string | `assignment` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:82:27` | `this.assignments .createQueryBuilder('assignment')` |
| string | `source_config.format_code` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:83:15` | `this.assignments .createQueryBuilder('assignment') .select('source_config.format_code', 'formatCode'` |
| string | `formatCode` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:83:44` | `this.assignments .createQueryBuilder('assignment') .select('source_config.format_code', 'formatCode'` |
| string | `security.id` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:84:18` | `this.assignments .createQueryBuilder('assignment') .select('source_config.format_code', 'formatCode'` |
| string | `securityId` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:84:33` | `this.assignments .createQueryBuilder('assignment') .select('source_config.format_code', 'formatCode'` |
| string | `security.type` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:85:18` | `this.assignments .createQueryBuilder('assignment') .select('source_config.format_code', 'formatCode'` |
| string | `securityType` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:85:35` | `this.assignments .createQueryBuilder('assignment') .select('source_config.format_code', 'formatCode'` |
| string | `assignment.security` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:86:18` | `this.assignments .createQueryBuilder('assignment') .select('source_config.format_code', 'formatCode'` |
| string | `security` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:86:41` | `this.assignments .createQueryBuilder('assignment') .select('source_config.format_code', 'formatCode'` |
| string | `assignment.sourceConfig` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:87:18` | `this.assignments .createQueryBuilder('assignment') .select('source_config.format_code', 'formatCode'` |
| string | `source_config` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:87:45` | `this.assignments .createQueryBuilder('assignment') .select('source_config.format_code', 'formatCode'` |
| string | `security.type IN (:...types)` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:88:14` | `this.assignments .createQueryBuilder('assignment') .select('source_config.format_code', 'formatCode'` |
| string | `source_config.source = :source` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:91:17` | `this.assignments .createQueryBuilder('assignment') .select('source_config.format_code', 'formatCode'` |
| string | `source_config.enabled = :enabled` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:92:17` | `this.assignments .createQueryBuilder('assignment') .select('source_config.format_code', 'formatCode'` |
| string | `security.status = :status` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:93:17` | `this.assignments .createQueryBuilder('assignment') .select('source_config.format_code', 'formatCode'` |
| string | `source_config.format_code` | `apps/mist/src/realtime/realtime-security-allowlist.service.ts:94:16` | `this.assignments .createQueryBuilder('assignment') .select('source_config.format_code', 'formatCode'` |
| string | `trading_day_rollover` | `apps/mist/src/realtime/realtime-snapshot-ingress.service.ts:51:39` | `trace.getActiveSpan()?.addEvent('trading_day_rollover', { securityId: snapshot.securityId, tradingDa` |
| string | `product_sink_failed` | `apps/mist/src/realtime/realtime-snapshot-ingress.service.ts:71:39` | `trace.getActiveSpan()?.addEvent('product_sink_failed', { securityId: snapshot.securityId, source: sn` |
| string | `auction_capture_failed` | `apps/mist/src/realtime/realtime-snapshot-ingress.service.ts:82:39` | `trace.getActiveSpan()?.addEvent('auction_capture_failed', { securityId: snapshot.securityId, source:` |
| string | `ws` | `apps/mist/src/realtime/realtime-ws.client.ts:113:46` | `baseUrl.replace(/^http/, 'ws')` |
| string | `ping` | `apps/mist/src/realtime/realtime-ws.client.ts:331:44` | `type: 'ping'` |
| string | `pong` | `apps/mist/src/realtime/realtime-ws.client.ts:346:11` | `ws.on('pong', () => { if (!isCurrent()) return; this.lastActivityAtMs = Date.now(); })` |
| string | `decodeError` | `apps/mist/src/realtime/realtime-ws.client.ts:393:9` | `this.store.recordReject( 'decodeError', null, error instanceof Error ? error.message : `${this.provi` |
| string | `realtime.ready` | `apps/mist/src/realtime/realtime-ws.client.ts:401:29` | `message['type'] === 'realtime.ready'` |
| string | `realtime.native_snapshot` | `apps/mist/src/realtime/realtime-ws.client.ts:409:29` | `message['type'] === 'realtime.native_snapshot'` |
| string | `builtin` | `apps/mist/src/realtime/realtime-ws.client.ts:421:24` | `data['mode'] !== 'builtin'` |
| string | `latest-state` | `apps/mist/src/realtime/realtime-ws.client.ts:424:27` | `data['quality'] !== 'latest-state'` |
| string | `contractMismatch` | `apps/mist/src/realtime/realtime-ws.client.ts:431:31` | `this.store.recordReject('contractMismatch', null, reason)` |
| string | `candle.snapshot.process` | `apps/mist/src/realtime/realtime-ws.client.ts:456:20` | `withCandleSpan('candle.snapshot.process', (span) => { span.setAttribute('source', provider); const r` |
| string | `source` | `apps/mist/src/realtime/realtime-ws.client.ts:457:25` | `span.setAttribute('source', provider)` |
| string | `rejected` | `apps/mist/src/realtime/realtime-ws.client.ts:459:23` | `span.addEvent('rejected', { reason })` |
| string | `transport_not_ready` | `apps/mist/src/realtime/realtime-ws.client.ts:466:16` | `reject('transport_not_ready', null)` |
| string | `validationError` | `apps/mist/src/realtime/realtime-ws.client.ts:468:11` | `this.store.recordReject( 'validationError', null, `${codePrefix}_REALTIME_READY_REQUIRED`, )` |
| string | `symbol` | `apps/mist/src/realtime/realtime-ws.client.ts:499:27` | `span.setAttribute('symbol', providerSymbol)` |
| string | `capturedAt` | `apps/mist/src/realtime/realtime-ws.client.ts:500:27` | `span.setAttribute('capturedAt', decoded.data.capturedAt)` |
| string | `symbol_invalid` | `apps/mist/src/realtime/realtime-ws.client.ts:503:18` | `reject('symbol_invalid', providerSymbol)` |
| string | `validationError` | `apps/mist/src/realtime/realtime-ws.client.ts:505:13` | `this.store.recordReject( 'validationError', providerSymbol, `${codePrefix}_REALTIME_NATIVE_INVALID`,` |
| string | `not_authorized` | `apps/mist/src/realtime/realtime-ws.client.ts:514:18` | `reject('not_authorized', providerSymbol)` |
| string | `symbolNotAuthorized` | `apps/mist/src/realtime/realtime-ws.client.ts:516:13` | `this.store.recordReject( 'symbolNotAuthorized', providerSymbol, `${codePrefix}_REALTIME_SYMBOL_NOT_A` |
| string | `converter_error` | `apps/mist/src/realtime/realtime-ws.client.ts:546:18` | `reject('converter_error', providerSymbol)` |
| string | `converterError` | `apps/mist/src/realtime/realtime-ws.client.ts:548:13` | `this.store.recordReject( 'converterError', providerSymbol, `${codePrefix}_REALTIME_CONVERTER_FAILED`` |
| string | `controlResponseRejected` | `apps/mist/src/realtime/realtime-ws.client.ts:573:9` | `this.store.recordReject( 'controlResponseRejected', null, `${codePrefix}_SUBSCRIPTION_CONTROL_RESPON` |
| string | `controlResponseRejected` | `apps/mist/src/realtime/realtime-ws.client.ts:582:9` | `this.store.recordReject( 'controlResponseRejected', pending.symbol, `${codePrefix}_SUBSCRIPTION_CONT` |
| string | `success` | `apps/mist/src/realtime/realtime-ws.client.ts:612:19` | `keys[0] === 'success'` |
| string | `failure` | `apps/mist/src/realtime/realtime-ws.client.ts:613:19` | `keys[0] !== 'failure'` |
| number | `3` | `apps/mist/src/realtime/realtime-ws.client.ts:617:57` | `failureKeys.length !== 3` |
| number | `3` | `apps/mist/src/realtime/realtime-ws.client.ts:623:29` | `failureKeys.length === 3` |
| string | `subscribed` | `apps/mist/src/realtime/realtime-ws.client.ts:624:40` | `failure['subscriptionState'] !== 'subscribed'` |
| string | `PREVIEW_0922` | `apps/mist/src/realtime/strategy-trigger/bullmq-candle-finalization-handoff.service.ts:43:23` | `batch.phase === 'PREVIEW_0922'` |
| string | `ready` | `apps/mist/src/realtime/strategy-trigger/realtime-strategy-startup-compensation.service.ts:115:45` | `client.status === 'ready'` |
| string | `ready` | `apps/mist/src/realtime/strategy-trigger/realtime-strategy-startup-compensation.service.ts:126:18` | `remove?.('ready', onReady)` |
| string | `ready` | `apps/mist/src/realtime/strategy-trigger/realtime-strategy-startup-compensation.service.ts:147:19` | `client.once('ready', onReady)` |
| string | `1m` | `apps/mist/src/realtime/strategy-trigger/realtime-strategy-startup-compensation.service.ts:190:17` | `period: '1m'` |
| string | `sealed` | `apps/mist/src/realtime/strategy-trigger/realtime-strategy-startup-compensation.service.ts:192:18` | `outcome: 'sealed'` |
| string | `closed` | `apps/mist/src/realtime/strategy-trigger/realtime-strategy-startup-compensation.service.ts:203:29` | `watermark.outcome === 'closed'` |
| string | `discarded` | `apps/mist/src/realtime/strategy-trigger/realtime-strategy-startup-compensation.service.ts:207:36` | `watermark.outcome === 'discarded'` |
| string | `1m` | `apps/mist/src/realtime/strategy-trigger/realtime-strategy-startup-compensation.service.ts:212:15` | `period: '1m'` |
| string | `discarded` | `apps/mist/src/realtime/strategy-trigger/realtime-strategy-startup-compensation.service.ts:214:16` | `outcome: 'discarded'` |
| string | `new` | `apps/mist/src/realtime-subscriptions/dto/initialize-realtime-subscription.dto.ts:58:24` | `input.mode === 'new'` |
| string | `existing` | `apps/mist/src/realtime-subscriptions/dto/initialize-realtime-subscription.dto.ts:71:24` | `input.mode === 'existing'` |
| number | `20` | `apps/mist/src/realtime-subscriptions/dto/realtime-subscription-query.dto.ts:19:19` | `@ApiPropertyOptional({ minimum: 1, maximum: 100, default: 20 }) @IsOptional() @Type(() => Number) @I` |
| string | `pending` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:57:15` | `result: 'pending'` |
| string | `success` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:91:15` | `result: 'success'` |
| string | `failure` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:105:15` | `result: 'failure'` |
| string | `readback_stale` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:117:22` | `failureReason: 'readback_stale'` |
| string | `failure` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:118:15` | `result: 'failure'` |
| string | `lifecycle_disabled` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:128:53` | `unknownProjection('lifecycle_disabled')` |
| string | `pending` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:137:22` | `convergence: 'pending'` |
| string | `control_failed` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:149:39` | `current.failureReason === 'control_failed'` |
| string | `transport_not_ready` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:156:51` | `unknownProjection('transport_not_ready')` |
| string | `converged` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:161:22` | `convergence: 'converged'` |
| string | `drifted` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:169:20` | `convergence: 'drifted'` |
| string | `off` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:255:16` | `mode === 'off'` |
| string | `lifecycle_disabled` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:256:46` | `reason: 'lifecycle_disabled'` |
| string | `pending` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:258:46` | `convergence: 'pending'` |
| string | `control_failed` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:263:37` | `current.failureReason === 'control_failed'` |
| string | `transport_not_ready` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:270:46` | `reason: 'transport_not_ready'` |
| string | `converged` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:275:36` | `convergence: 'converged'` |
| string | `drifted` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:280:18` | `convergence: 'drifted'` |
| number | `1000` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:286:60` | `(now.getTime() - at.getTime()) / 1000` |
| string | `RECONCILIATION_REQUIRED` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:302:23` | `reason.includes('RECONCILIATION_REQUIRED')` |
| string | `JOURNAL` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:305:23` | `reason.includes('JOURNAL')` |
| string | `CAPACITY` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:306:23` | `reason.includes('CAPACITY')` |
| string | `CONNECTION_STALE` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:307:23` | `reason.includes('CONNECTION_STALE')` |
| string | `TIMEOUT` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:309:21` | `reason.includes('TIMEOUT')` |
| string | `DISCONNECTED` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:310:21` | `reason.includes('DISCONNECTED')` |
| string | `SEND_FAILED` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:311:21` | `reason.includes('SEND_FAILED')` |
| string | `DEADLINE` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:312:21` | `reason.includes('DEADLINE')` |
| string | `qmt_reconciliation_required` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:321:16` | `reason === 'qmt_reconciliation_required'` |
| string | `qmt_journal_unhealthy` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:322:16` | `reason === 'qmt_journal_unhealthy'` |
| string | `source_capacity_blocked` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle-observation.store.ts:323:16` | `reason === 'source_capacity_blocked'` |
| string | `REALTIME_RECONCILE_INTERVAL_MS` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:134:23` | `this.config.get('REALTIME_RECONCILE_INTERVAL_MS')` |
| string | `realtime-subscription-reconcile` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:141:32` | `this.scheduler.addInterval('realtime-subscription-reconcile', interval)` |
| string | `incremental` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:149:26` | `this.enqueue(source, 'incremental', 'intraday_activation')` |
| string | `intraday_activation` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:149:41` | `this.enqueue(source, 'incremental', 'intraday_activation')` |
| string | `reset` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:171:28` | `this.enqueue(source, 'reset', 'weekday_0915')` |
| string | `weekday_0915` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:171:37` | `this.enqueue(source, 'reset', 'weekday_0915')` |
| string | `realtime-subscription-reconcile` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:178:37` | `this.scheduler.deleteInterval('realtime-subscription-reconcile')` |
| string | `reset` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:220:30` | `this.enqueue(source, 'reset', 'auto_reconcile_enabled')` |
| string | `auto_reconcile_enabled` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:220:39` | `this.enqueue(source, 'reset', 'auto_reconcile_enabled')` |
| string | `reset` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:225:28` | `this.enqueue(source, 'reset', 'scheduled_reconcile')` |
| string | `scheduled_reconcile` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:225:37` | `this.enqueue(source, 'reset', 'scheduled_reconcile')` |
| string | `reset` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:240:38` | `this.enqueue(observation.source, 'reset', 'accepted_ready')` |
| string | `accepted_ready` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:240:47` | `this.enqueue(observation.source, 'reset', 'accepted_ready')` |
| string | `reset` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:332:20` | `policy === 'reset'` |
| string | `assignment` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:395:27` | `this.assignmentRepository .createQueryBuilder('assignment')` |
| string | `source_config.formatCode` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:396:15` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.formatCode', 'pro` |
| string | `providerSymbol` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:396:43` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.formatCode', 'pro` |
| string | `security.id` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:397:18` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.formatCode', 'pro` |
| string | `securityId` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:397:33` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.formatCode', 'pro` |
| string | `security.status` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:398:18` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.formatCode', 'pro` |
| string | `securityStatus` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:398:37` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.formatCode', 'pro` |
| string | `assignment.security` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:399:18` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.formatCode', 'pro` |
| string | `security` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:399:41` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.formatCode', 'pro` |
| string | `assignment.sourceConfig` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:400:18` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.formatCode', 'pro` |
| string | `source_config` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:400:45` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.formatCode', 'pro` |
| string | `security.type IN (:...types)` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:401:14` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.formatCode', 'pro` |
| string | `source_config.source = :source` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:404:17` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.formatCode', 'pro` |
| string | `source_config.enabled = :enabled` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:405:17` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.formatCode', 'pro` |
| string | `source_config.formatCode` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:406:16` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.formatCode', 'pro` |
| string | `reset` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:445:22` | `current === 'reset'` |
| string | `reset` | `apps/mist/src/realtime-subscriptions/realtime-subscription-lifecycle.coordinator.ts:445:46` | `incoming === 'reset'` |
| string | `new` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:72:29` | `dto.mode === 'new'` |
| number | `20` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:89:34` | `query.limit ?? 20` |
| string | `source_not_realtime` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:176:9` | `this.sourceConfigNotEligible( sourceConfigId, 'source_not_realtime', )` |
| string | `pessimistic_write` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:184:21` | `mode: 'pessimistic_write'` |
| string | `source_not_realtime` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:190:9` | `this.sourceConfigNotEligible( sourceConfigId, 'source_not_realtime', )` |
| string | `source_disabled` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:194:59` | `this.sourceConfigNotEligible(sourceConfigId, 'source_disabled')` |
| string | `provider_symbol_invalid` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:204:9` | `this.sourceConfigNotEligible( sourceConfigId, 'provider_symbol_invalid', )` |
| string | `security_not_stock` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:216:52` | `this.securityNotEligible(security.id, 'security_not_stock')` |
| string | `security_not_active` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:219:52` | `this.securityNotEligible(security.id, 'security_not_active')` |
| string | `source_config` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:257:27` | `manager .getRepository(SecuritySourceConfig) .createQueryBuilder('source_config')` |
| string | `pessimistic_write` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:258:16` | `manager .getRepository(SecuritySourceConfig) .createQueryBuilder('source_config') .setLock('pessimis` |
| string | `source_config.source = :source` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:259:14` | `manager .getRepository(SecuritySourceConfig) .createQueryBuilder('source_config') .setLock('pessimis` |
| string | `source_config.id` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:260:16` | `manager .getRepository(SecuritySourceConfig) .createQueryBuilder('source_config') .setLock('pessimis` |
| string | `assignment` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:270:27` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('assignment')` |
| string | `assignment.security` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:271:18` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('assignment') .innerJoin(` |
| string | `security` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:271:41` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('assignment') .innerJoin(` |
| string | `assignment.sourceConfig` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:272:18` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('assignment') .innerJoin(` |
| string | `source_config` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:272:45` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('assignment') .innerJoin(` |
| string | `security.status = :active` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:273:14` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('assignment') .innerJoin(` |
| string | `security.type IN (:...types)` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:274:17` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('assignment') .innerJoin(` |
| string | `source_config.source = :source` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:277:17` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('assignment') .innerJoin(` |
| string | `source_config.enabled = :enabled` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:278:17` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('assignment') .innerJoin(` |
| string | `assignment` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:284:27` | `this.assignmentRepository .createQueryBuilder('assignment')` |
| string | `source_config.source` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:285:15` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.source', 'source'` |
| string | `source` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:285:39` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.source', 'source'` |
| string | `COUNT(*)` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:286:18` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.source', 'source'` |
| string | `activeAssignmentCount` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:286:30` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.source', 'source'` |
| string | `assignment.security` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:287:18` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.source', 'source'` |
| string | `security` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:287:41` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.source', 'source'` |
| string | `assignment.sourceConfig` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:288:18` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.source', 'source'` |
| string | `source_config` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:288:45` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.source', 'source'` |
| string | `security.status = :active` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:289:14` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.source', 'source'` |
| string | `security.type IN (:...types)` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:290:17` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.source', 'source'` |
| string | `source_config.enabled = :enabled` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:293:17` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.source', 'source'` |
| string | `source_config.source` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:294:16` | `this.assignmentRepository .createQueryBuilder('assignment') .select('source_config.source', 'source'` |
| string | `existing` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:469:24` | `dto.mode === 'existing'` |
| string | `ER_DUP_ENTRY` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:487:23` | `driver.code !== 'ER_DUP_ENTRY'` |
| number | `1062` | `apps/mist/src/realtime-subscriptions/realtime-subscription.service.ts:487:58` | `driver.errno !== 1062` |
| string | `pessimistic_write` | `apps/mist/src/security/security.service.ts:98:23` | `mode: 'pessimistic_write'` |
| string | `source_config` | `apps/mist/src/security/security.service.ts:278:29` | `manager .getRepository(SecuritySourceConfig) .createQueryBuilder('source_config')` |
| string | `pessimistic_write` | `apps/mist/src/security/security.service.ts:279:18` | `manager .getRepository(SecuritySourceConfig) .createQueryBuilder('source_config') .setLock('pessimis` |
| string | `source_config.source = :source` | `apps/mist/src/security/security.service.ts:280:16` | `manager .getRepository(SecuritySourceConfig) .createQueryBuilder('source_config') .setLock('pessimis` |
| string | `source_config.id` | `apps/mist/src/security/security.service.ts:281:18` | `manager .getRepository(SecuritySourceConfig) .createQueryBuilder('source_config') .setLock('pessimis` |
| string | `pessimistic_write` | `apps/mist/src/security/security.service.ts:285:23` | `mode: 'pessimistic_write'` |
| string | `realtime_assignment` | `apps/mist/src/security/security.service.ts:296:29` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('realtime_assignment')` |
| string | `realtime_assignment.security` | `apps/mist/src/security/security.service.ts:297:20` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('realtime_assignment') .i` |
| string | `active_security` | `apps/mist/src/security/security.service.ts:297:52` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('realtime_assignment') .i` |
| string | `realtime_assignment.sourceConfig` | `apps/mist/src/security/security.service.ts:298:20` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('realtime_assignment') .i` |
| string | `active_source_config` | `apps/mist/src/security/security.service.ts:298:56` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('realtime_assignment') .i` |
| string | `active_security.status = :active` | `apps/mist/src/security/security.service.ts:299:16` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('realtime_assignment') .i` |
| string | `active_source_config.source = :source` | `apps/mist/src/security/security.service.ts:302:19` | `manager .getRepository(RealtimeSubscriptionAssignment) .createQueryBuilder('realtime_assignment') .i` |
| string | `pessimistic_write` | `apps/mist/src/security/security.service.ts:336:23` | `mode: 'pessimistic_write'` |
| string | `AKTOOLS_BASE_URL` | `apps/mist/src/sources/east-money/east-money-source.service.ts:57:40` | `this.configService.get<string>('AKTOOLS_BASE_URL')` |
| string | `/api/public/index_zh_a_hist_min_em` | `apps/mist/src/sources/east-money/east-money-source.service.ts:88:7` | `this.axios.get<EfMinuteVo[]>( '/api/public/index_zh_a_hist_min_em', { params: { symbol: code, period` |
| string | `yyyy-MM-dd HH:mm:ss` | `apps/mist/src/sources/east-money/east-money-source.service.ts:96:13` | `formatInTimeZone( startDate, MARKET_TIME_ZONE, 'yyyy-MM-dd HH:mm:ss', )` |
| string | `yyyy-MM-dd HH:mm:ss` | `apps/mist/src/sources/east-money/east-money-source.service.ts:101:13` | `formatInTimeZone( endDate, MARKET_TIME_ZONE, 'yyyy-MM-dd HH:mm:ss', )` |
| string | `volume` | `apps/mist/src/sources/east-money/east-money-source.service.ts:122:62` | `normalizeEastMoneyQuantity(item['成交量'], 'volume')` |
| string | `amount` | `apps/mist/src/sources/east-money/east-money-source.service.ts:126:57` | `normalizeEastMoneyQuantity(item['成交额'] ?? null, 'amount')` |
| string | `/api/public/stock_zh_index_daily_em` | `apps/mist/src/sources/east-money/east-money-source.service.ts:171:7` | `this.axios.get<EfDailyVo[]>( '/api/public/stock_zh_index_daily_em', { params: { symbol: code, start_` |
| string | `yyyyMMdd` | `apps/mist/src/sources/east-money/east-money-source.service.ts:175:69` | `formatInTimeZone(startDate, MARKET_TIME_ZONE, 'yyyyMMdd')` |
| string | `yyyyMMdd` | `apps/mist/src/sources/east-money/east-money-source.service.ts:176:65` | `formatInTimeZone(endDate, MARKET_TIME_ZONE, 'yyyyMMdd')` |
| string | `T00:00:00Z` | `apps/mist/src/sources/east-money/east-money-source.service.ts:192:41` | `item.date + 'T00:00:00Z'` |
| string | `volume` | `apps/mist/src/sources/east-money/east-money-source.service.ts:197:57` | `normalizeEastMoneyQuantity(item.volume, 'volume')` |
| string | `amount` | `apps/mist/src/sources/east-money/east-money-source.service.ts:199:59` | `normalizeEastMoneyQuantity(item.amount ?? null, 'amount')` |
| string | `amount` | `apps/mist/src/sources/k-quantity-normalization.ts:31:21` | `fieldName === 'amount'` |
| number | `10000` | `apps/mist/src/sources/k-quantity-normalization.ts:33:20` | `Decimal8.parseCanonical(normalized) .scaleByUnit(10_000)` |
| string | `, ` | `apps/mist/src/sources/k-save.helper.ts:51:97` | `invalidFields.join(', ')` |
| string | `QMT_BASE_URL` | `apps/mist/src/sources/qmt/qmt-source.service.ts:107:38` | `this.configService.get<string>('QMT_BASE_URL')` |
| string | `QMT bars query failed` | `apps/mist/src/sources/qmt/qmt-source.service.ts:139:43` | `this.throwEnvelopeError(envelope, 'QMT bars query failed')` |
| string | `QMT batch pre-close query failed` | `apps/mist/src/sources/qmt/qmt-source.service.ts:287:45` | `this.throwEnvelopeError(envelope, 'QMT batch pre-close query failed')` |
| string | `volume` | `apps/mist/src/sources/qmt/qmt-source.service.ts:474:56` | `this.readDecimal(symbolData, ['volume'], rowKey, 'volume')` |
| string | `amount` | `apps/mist/src/sources/qmt/qmt-source.service.ts:493:69` | `this.readDecimal(symbolData, ['amount'], rowKey, 'amount')` |
| string | `preClose` | `apps/mist/src/sources/qmt/qmt-source.service.ts:514:34` | `this.assignNumber(extension, 'preClose', symbolData, ['preClose'], rowKey)` |
| string | `openInterest` | `apps/mist/src/sources/qmt/qmt-source.service.ts:517:7` | `this.assignNumber( extension, 'openInterest', symbolData, ['openInterest'], rowKey, )` |
| string | `suspendFlag` | `apps/mist/src/sources/qmt/qmt-source.service.ts:524:7` | `this.assignNumber( extension, 'suspendFlag', symbolData, ['suspendFlag'], rowKey, )` |
| string | `settle` | `apps/mist/src/sources/qmt/qmt-source.service.ts:531:7` | `this.assignNumber( extension, 'settle', symbolData, ['settle', 'settlementPrice', 'settelementPrice'` |
| number | `4` | `apps/mist/src/sources/qmt/qmt-source.service.ts:637:26` | `text.slice(0, 4)` |
| number | `4` | `apps/mist/src/sources/qmt/qmt-source.service.ts:637:43` | `text.slice(4, 6)` |
| number | `6` | `apps/mist/src/sources/qmt/qmt-source.service.ts:637:46` | `text.slice(4, 6)` |
| number | `6` | `apps/mist/src/sources/qmt/qmt-source.service.ts:637:63` | `text.slice(6, 8)` |
| number | `8` | `apps/mist/src/sources/qmt/qmt-source.service.ts:637:66` | `text.slice(6, 8)` |
| number | `4` | `apps/mist/src/sources/qmt/qmt-source.service.ts:642:26` | `text.slice(0, 4)` |
| number | `4` | `apps/mist/src/sources/qmt/qmt-source.service.ts:642:43` | `text.slice(4, 6)` |
| number | `6` | `apps/mist/src/sources/qmt/qmt-source.service.ts:642:46` | `text.slice(4, 6)` |
| number | `6` | `apps/mist/src/sources/qmt/qmt-source.service.ts:642:63` | `text.slice(6, 8)` |
| number | `8` | `apps/mist/src/sources/qmt/qmt-source.service.ts:642:66` | `text.slice(6, 8)` |
| number | `8` | `apps/mist/src/sources/qmt/qmt-source.service.ts:642:83` | `text.slice(8, 10)` |
| number | `10` | `apps/mist/src/sources/qmt/qmt-source.service.ts:642:86` | `text.slice(8, 10)` |
| number | `10` | `apps/mist/src/sources/qmt/qmt-source.service.ts:642:104` | `text.slice(10, 12)` |
| number | `12` | `apps/mist/src/sources/qmt/qmt-source.service.ts:642:108` | `text.slice(10, 12)` |
| number | `12` | `apps/mist/src/sources/qmt/qmt-source.service.ts:642:126` | `text.slice(12, 14)` |
| number | `14` | `apps/mist/src/sources/qmt/qmt-source.service.ts:642:130` | `text.slice(12, 14)` |
| string | `T` | `apps/mist/src/sources/qmt/qmt-source.service.ts:646:41` | `text.replace(' ', 'T')` |
| string | `+08:00` | `apps/mist/src/sources/qmt/qmt-source.service.ts:646:48` | `text.replace(' ', 'T') + '+08:00'` |
| string | `lastPrice` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:15:64` | `requiredFiniteNumber(input.native['lastPrice'], 'lastPrice')` |
| string | `qmt` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:23:13` | `source: 'qmt'` |
| string | `latest-state` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:32:14` | `level: 'latest-state'` |
| string | `volume` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:47:25` | `quantityError('volume', 'invalid_type')` |
| string | `invalid_type` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:47:35` | `quantityError('volume', 'invalid_type')` |
| string | `volume` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:50:25` | `quantityError('volume', 'negative_value')` |
| string | `negative_value` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:50:35` | `quantityError('volume', 'negative_value')` |
| string | `volume` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:53:25` | `quantityError('volume', 'unsafe_integer')` |
| string | `unsafe_integer` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:53:35` | `quantityError('volume', 'unsafe_integer')` |
| string | `amount` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:64:25` | `quantityError('amount', 'invalid_type')` |
| string | `invalid_type` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:64:35` | `quantityError('amount', 'invalid_type')` |
| string | `amount` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:67:25` | `quantityError('amount', 'negative_value')` |
| string | `negative_value` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:67:35` | `quantityError('amount', 'negative_value')` |
| string | `amount` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:73:25` | `quantityError('amount', 'invalid_format')` |
| string | `invalid_format` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:73:35` | `quantityError('amount', 'invalid_format')` |
| number | `8` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:76:25` | `fraction.length > 8` |
| string | `amount` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:77:25` | `quantityError('amount', 'precision_exceeded')` |
| string | `precision_exceeded` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:77:35` | `quantityError('amount', 'precision_exceeded')` |
| string | `amount` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:85:7` | `quantityError( 'amount', error instanceof RangeError ? 'out_of_range' : 'invalid_format', )` |
| number | `1000` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:137:57` | `Math.abs(value - first) >= 1_000` |
| number | `1000000000000` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:144:14` | `value >= 1_000_000_000_000` |
| number | `1000000000` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:146:18` | `value >= 1_000_000_000` |
| number | `1000` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:147:19` | `value * 1_000` |
| number | `3` | `apps/mist/src/sources/qmt/realtime/native-snapshot.converter.ts:163:92` | `fraction.padEnd(3, '0')` |
| string | `QMT_REALTIME_ALLOWLIST` | `apps/mist/src/sources/qmt/realtime/realtime-allowlist.resolver.ts:16:50` | `this.shared.initialize(DataSource.QMT, 'QMT_REALTIME_ALLOWLIST')` |
| string | `qmt` | `apps/mist/src/sources/qmt/realtime/realtime.client.ts:41:19` | `provider: 'qmt'` |
| string | `QMT` | `apps/mist/src/sources/qmt/realtime/realtime.client.ts:42:21` | `codePrefix: 'QMT'` |
| string | `DEFAULT_DATA_SOURCE` | `apps/mist/src/sources/services/data-source.service.ts:11:55` | `this.configService.get<string>('DEFAULT_DATA_SOURCE')` |
| string | `, ` | `apps/mist/src/sources/services/data-source.service.ts:68:34` | `enumValues.join(', ')` |
| string | `, ` | `apps/mist/src/sources/services/data-source.service.ts:69:45` | `Object.keys(DataSource).join(', ')` |
| number | `60` | `apps/mist/src/sources/services/k-boundary-calculator.ts:54:52` | `marketTime.getHours() * 60` |
| number | `6` | `apps/mist/src/sources/services/k-boundary-calculator.ts:90:57` | `marketDate.dayOfWeek + 6` |
| number | `7` | `apps/mist/src/sources/services/k-boundary-calculator.ts:90:62` | `(marketDate.dayOfWeek + 6) % 7` |
| number | `7` | `apps/mist/src/sources/services/k-boundary-calculator.ts:94:41` | `this.addMarketDays(startDate, 7)` |
| number | `3` | `apps/mist/src/sources/services/k-boundary-calculator.ts:115:58` | `marketDate.month / 3` |
| number | `3` | `apps/mist/src/sources/services/k-boundary-calculator.ts:115:63` | `Math.floor(marketDate.month / 3) * 3` |
| number | `3` | `apps/mist/src/sources/services/k-boundary-calculator.ts:123:24` | `startMonth + 3` |
| number | `6` | `apps/mist/src/sources/services/k-boundary-calculator.ts:131:47` | `marketDate.month < 6` |
| number | `6` | `apps/mist/src/sources/services/k-boundary-calculator.ts:131:55` | `marketDate.month < 6 ? 0 : 6` |
| number | `6` | `apps/mist/src/sources/services/k-boundary-calculator.ts:139:24` | `startMonth + 6` |
| number | `60` | `apps/mist/src/sources/services/k-boundary-calculator.ts:165:34` | `hours * 60` |
| number | `9` | `apps/mist/src/sources/services/k-boundary-calculator.ts:168:26` | `9 * 60` |
| number | `60` | `apps/mist/src/sources/services/k-boundary-calculator.ts:168:30` | `9 * 60` |
| number | `30` | `apps/mist/src/sources/services/k-boundary-calculator.ts:168:35` | `9 * 60 + 30` |
| number | `11` | `apps/mist/src/sources/services/k-boundary-calculator.ts:169:24` | `11 * 60` |
| number | `60` | `apps/mist/src/sources/services/k-boundary-calculator.ts:169:29` | `11 * 60` |
| number | `31` | `apps/mist/src/sources/services/k-boundary-calculator.ts:169:34` | `11 * 60 + 31` |
| number | `13` | `apps/mist/src/sources/services/k-boundary-calculator.ts:175:28` | `13 * 60` |
| number | `60` | `apps/mist/src/sources/services/k-boundary-calculator.ts:175:33` | `13 * 60` |
| number | `15` | `apps/mist/src/sources/services/k-boundary-calculator.ts:176:26` | `15 * 60` |
| number | `60` | `apps/mist/src/sources/services/k-boundary-calculator.ts:176:31` | `15 * 60` |
| number | `60` | `apps/mist/src/sources/services/k-boundary-calculator.ts:228:45` | `totalMinutes / 60` |
| number | `60` | `apps/mist/src/sources/services/k-boundary-calculator.ts:229:36` | `totalMinutes % 60` |
| number | `4` | `apps/mist/src/sources/services/k-boundary-calculator.ts:231:47` | `normalizedDate.year.toString().padStart(4, '0')` |
| string | `tdx` | `apps/mist/src/sources/tdx/realtime/native-snapshot.converter.ts:28:13` | `source: 'tdx'` |
| string | `Volume` | `apps/mist/src/sources/tdx/realtime/native-snapshot.converter.ts:34:59` | `readTdxNativeQuantity(input.native, 'Volume', 100)` |
| string | `Amount` | `apps/mist/src/sources/tdx/realtime/native-snapshot.converter.ts:35:59` | `readTdxNativeQuantity(input.native, 'Amount', 10_000)` |
| number | `10000` | `apps/mist/src/sources/tdx/realtime/native-snapshot.converter.ts:35:69` | `readTdxNativeQuantity(input.native, 'Amount', 10_000)` |
| string | `latest-state` | `apps/mist/src/sources/tdx/realtime/native-snapshot.converter.ts:37:14` | `level: 'latest-state'` |
| string | `invalid_type` | `apps/mist/src/sources/tdx/realtime/native-snapshot.converter.ts:59:7` | `quantityError( field, 'invalid_type', `TDX native ${field} must be a decimal string`, )` |
| string | `invalid_format` | `apps/mist/src/sources/tdx/realtime/native-snapshot.converter.ts:67:7` | `quantityError( field, 'invalid_format', `TDX native ${field} must be unsigned fixed-point text`, )` |
| number | `8` | `apps/mist/src/sources/tdx/realtime/native-snapshot.converter.ts:71:33` | `(match[2]?.length ?? 0) > 8` |
| string | `precision_exceeded` | `apps/mist/src/sources/tdx/realtime/native-snapshot.converter.ts:74:7` | `quantityError( field, 'precision_exceeded', `TDX native ${field} exceeds 8 fractional digits`, )` |
| string | `unexpected_key` | `apps/mist/src/sources/tdx/realtime/native-snapshot.converter.ts:103:7` | `quantityError( exactField, 'unexpected_key', `TDX native quantity must use exact key ${exactField}, ` |
| string | `Volume` | `apps/mist/src/sources/tdx/realtime/native-snapshot.converter.ts:116:15` | `field === 'Volume'` |
| string | `TDX_REALTIME_ALLOWLIST` | `apps/mist/src/sources/tdx/realtime/realtime-allowlist.resolver.ts:16:50` | `this.shared.initialize(DataSource.TDX, 'TDX_REALTIME_ALLOWLIST')` |
| string | `tdx` | `apps/mist/src/sources/tdx/realtime/realtime.client.ts:47:19` | `provider: 'tdx'` |
| string | `TDX` | `apps/mist/src/sources/tdx/realtime/realtime.client.ts:48:21` | `codePrefix: 'TDX'` |
| string | `TDX_BASE_URL` | `apps/mist/src/sources/tdx/tdx-source.service.ts:76:38` | `this.configService.get<string>('TDX_BASE_URL')` |
| string | `/v1/bars/query` | `apps/mist/src/sources/tdx/tdx-source.service.ts:105:9` | `this.axios.post<TdxEnvelope<TdxBarsResponseData>>( '/v1/bars/query', { symbols: [formatCode], period` |
| string | `TDX bars query failed` | `apps/mist/src/sources/tdx/tdx-source.service.ts:119:43` | `this.throwEnvelopeError(envelope, 'TDX bars query failed')` |
| string | `volume` | `apps/mist/src/sources/tdx/tdx-source.service.ts:136:55` | `normalizeTdxBarQuantity(bar.volume, 'volume')` |
| string | `amount` | `apps/mist/src/sources/tdx/tdx-source.service.ts:137:55` | `normalizeTdxBarQuantity(bar.amount, 'amount')` |
| string | `/v1/reference/dividend-factors/query` | `apps/mist/src/sources/tdx/tdx-source.service.ts:163:9` | `this.axios.post< TdxEnvelope<TdxDividendFactorsResponseData> >('/v1/reference/dividend-factors/query` |
| string | `yyyyMMdd` | `apps/mist/src/sources/tdx/tdx-source.service.ts:165:66` | `formatInTimeZone(startDate, MARKET_TIME_ZONE, 'yyyyMMdd')` |
| string | `yyyyMMdd` | `apps/mist/src/sources/tdx/tdx-source.service.ts:166:62` | `formatInTimeZone(endDate, MARKET_TIME_ZONE, 'yyyyMMdd')` |
| number | `4` | `apps/mist/src/sources/tdx/tdx-source.service.ts:214:31` | `date.slice(0, 4)` |
| number | `4` | `apps/mist/src/sources/tdx/tdx-source.service.ts:214:48` | `date.slice(4, 6)` |
| number | `6` | `apps/mist/src/sources/tdx/tdx-source.service.ts:214:51` | `date.slice(4, 6)` |
| number | `6` | `apps/mist/src/sources/tdx/tdx-source.service.ts:214:68` | `date.slice(6, 8)` |
| number | `8` | `apps/mist/src/sources/tdx/tdx-source.service.ts:214:71` | `date.slice(6, 8)` |
| string | `STRATEGY_RUNTIME_REFRESH_FAILED` | `apps/mist/src/strategy/runtime/signal-registry-rpc.client.ts:61:9` | `refreshException( BadGatewayException, 'STRATEGY_RUNTIME_REFRESH_FAILED', 'Strategy runtime refresh ` |
| string | `Strategy runtime refresh failed` | `apps/mist/src/strategy/runtime/signal-registry-rpc.client.ts:62:9` | `refreshException( BadGatewayException, 'STRATEGY_RUNTIME_REFRESH_FAILED', 'Strategy runtime refresh ` |
| string | `STRATEGY_RUNTIME_REFRESH_TIMEOUT` | `apps/mist/src/strategy/runtime/signal-registry-rpc.client.ts:77:7` | `refreshException( GatewayTimeoutException, 'STRATEGY_RUNTIME_REFRESH_TIMEOUT', 'Strategy runtime ref` |
| string | `Strategy runtime refresh timed out` | `apps/mist/src/strategy/runtime/signal-registry-rpc.client.ts:78:7` | `refreshException( GatewayTimeoutException, 'STRATEGY_RUNTIME_REFRESH_TIMEOUT', 'Strategy runtime ref` |
| string | `SIGNAL_SERVICE_UNAVAILABLE` | `apps/mist/src/strategy/runtime/signal-registry-rpc.client.ts:86:7` | `refreshException( ServiceUnavailableException, 'SIGNAL_SERVICE_UNAVAILABLE', 'Signal service is unav` |
| string | `Signal service is unavailable` | `apps/mist/src/strategy/runtime/signal-registry-rpc.client.ts:87:7` | `refreshException( ServiceUnavailableException, 'SIGNAL_SERVICE_UNAVAILABLE', 'Signal service is unav` |
| string | `STRATEGY_RUNTIME_REFRESH_FAILED` | `apps/mist/src/strategy/runtime/signal-registry-rpc.client.ts:94:5` | `refreshException( BadGatewayException, 'STRATEGY_RUNTIME_REFRESH_FAILED', 'Strategy runtime refresh ` |
| string | `Strategy runtime refresh failed` | `apps/mist/src/strategy/runtime/signal-registry-rpc.client.ts:95:5` | `refreshException( BadGatewayException, 'STRATEGY_RUNTIME_REFRESH_FAILED', 'Strategy runtime refresh ` |
| string | `committed` | `apps/mist/src/strategy/runtime/signal-registry-rpc.client.ts:113:18` | `persistence: 'committed'` |
| string | `ECONNREFUSED` | `apps/mist/src/strategy/runtime/signal-registry-rpc.client.ts:123:14` | `code === 'ECONNREFUSED'` |
| string | `ECONNRESET` | `apps/mist/src/strategy/runtime/signal-registry-rpc.client.ts:124:14` | `code === 'ECONNRESET'` |
| string | `EHOSTUNREACH` | `apps/mist/src/strategy/runtime/signal-registry-rpc.client.ts:125:14` | `code === 'EHOSTUNREACH'` |
| string | `ENETUNREACH` | `apps/mist/src/strategy/runtime/signal-registry-rpc.client.ts:126:14` | `code === 'ENETUNREACH'` |
| string | `CHAN_BSP_KIND_RETIRED` | `apps/mist/src/strategy/services/strategy-definition.service.ts:43:15` | `code: 'CHAN_BSP_KIND_RETIRED'` |
| string | `chan_bsp kind is retired; create a decision_flow definition instead` | `apps/mist/src/strategy/services/strategy-definition.service.ts:45:11` | `message: 'chan_bsp kind is retired; create a decision_flow definition instead'` |
| string | `CHAN_BSP_KIND_RETIRED` | `apps/mist/src/strategy/services/strategy-definition.service.ts:148:19` | `code: 'CHAN_BSP_KIND_RETIRED'` |
| string | `chan_bsp kind is retired; re-enabling requires converting to a decision_flow definition` | `apps/mist/src/strategy/services/strategy-definition.service.ts:150:15` | `message: 'chan_bsp kind is retired; re-enabling requires converting to a decision_flow definition'` |
| string | `decision_flow` | `apps/mist/src/strategy/services/strategy-definition.service.ts:279:17` | `kind: 'decision_flow'` |
| number | `3` | `apps/mist/src/strategy/services/strategy-fill-review.service.ts:28:56` | `n.toFixed(3)` |
| number | `3` | `apps/mist/src/strategy/services/strategy-fill-review.service.ts:151:37` | `isEtf ? 3 : 2` |
| string | `5m` | `apps/mist/src/strategy/services/strategy-fill-review.service.ts:166:41` | `query.period === '5m'` |
| string | `5m` | `apps/mist/src/strategy/services/strategy-fill-review.service.ts:172:31` | `query.period === '5m'` |
| number | `1000` | `apps/mist/src/strategy/services/strategy-fill-review.service.ts:180:67` | `query.endDate && !query.endDate.includes(' ') ? DAY_MS : 1000` |
| string | `vfe` | `apps/mist/src/strategy/services/strategy-fill-review.service.ts:215:27` | `this.virtualFillRepo .createQueryBuilder('vfe')` |
| string | `(vfe.securityId = :securityId OR vfe.securityCode IN (:...codes))` | `apps/mist/src/strategy/services/strategy-fill-review.service.ts:217:9` | `this.virtualFillRepo .createQueryBuilder('vfe') .where( '(vfe.securityId = :securityId OR vfe.securi` |
| string | `vfe.portfolioId = :pid` | `apps/mist/src/strategy/services/strategy-fill-review.service.ts:224:19` | `qb.andWhere('vfe.portfolioId = :pid', { pid: query.portfolioId })` |
| string | `vfe.tradingDay >= :sd` | `apps/mist/src/strategy/services/strategy-fill-review.service.ts:234:19` | `qb.andWhere('vfe.tradingDay >= :sd', { sd: formatShanghaiDateString(startAt), })` |
| string | `vfe.tradingDay <= :ed` | `apps/mist/src/strategy/services/strategy-fill-review.service.ts:238:19` | `qb.andWhere('vfe.tradingDay <= :ed', { ed: formatShanghaiDateString(endBase), })` |
| string | `vfe.tradingDay` | `apps/mist/src/strategy/services/strategy-fill-review.service.ts:243:16` | `qb .orderBy('vfe.tradingDay', 'ASC')` |
| string | `vfe.id` | `apps/mist/src/strategy/services/strategy-fill-review.service.ts:244:19` | `qb .orderBy('vfe.tradingDay', 'ASC') .addOrderBy('vfe.id', 'ASC')` |
| number | `3` | `apps/mist/src/strategy/services/strategy-fill-review.service.ts:267:31` | `isEtf ? 3 : 2` |
| number | `60` | `apps/mist/src/visual/visual.controller.ts:103:38` | `60 * 24` |
| number | `24` | `apps/mist/src/visual/visual.controller.ts:103:43` | `60 * 24` |
| number | `3600` | `apps/mist/src/visual/visual.controller.ts:103:48` | `60 * 24 * 3600` |
| number | `1000` | `apps/mist/src/visual/visual.controller.ts:103:55` | `60 * 24 * 3600 * 1000` |
| string | `canonical` | `apps/mist/src/visual/visual.controller.ts:127:15` | `source: 'canonical'` |
| string | `P1_PREVIEW` | `apps/notification/src/channels/bark.channel-adapter.ts:69:31` | `message.severity === 'P1_PREVIEW'` |
| string | `P0_URGENT` | `apps/notification/src/channels/bark.channel-adapter.ts:103:25` | `severity === 'P0_URGENT'` |
| string | `P1_PREVIEW` | `apps/notification/src/channels/bark.channel-adapter.ts:103:53` | `severity === 'P1_PREVIEW'` |
| string | `P2_OPS` | `apps/notification/src/channels/bark.channel-adapter.ts:107:30` | `message.severity === 'P2_OPS'` |
| string | `permanent_failure` | `apps/notification/src/channels/bark.channel-adapter.ts:109:17` | `status: 'permanent_failure'` |
| string | `Bark channel does not deliver P2_OPS notifications` | `apps/notification/src/channels/bark.channel-adapter.ts:110:16` | `error: 'Bark channel does not deliver P2_OPS notifications'` |
| string | `BARK_ENABLED` | `apps/notification/src/channels/bark.channel-adapter.ts:114:58` | `this.config.get<boolean \| string>('BARK_ENABLED')` |
| string | `BARK_SERVER_URL` | `apps/notification/src/channels/bark.channel-adapter.ts:116:48` | `this.config.get<string>('BARK_SERVER_URL')` |
| string | `BARK_DEVICE_KEY` | `apps/notification/src/channels/bark.channel-adapter.ts:117:48` | `this.config.get<string>('BARK_DEVICE_KEY')` |
| string | `permanent_failure` | `apps/notification/src/channels/bark.channel-adapter.ts:121:17` | `status: 'permanent_failure'` |
| string | `BARK_NOT_CONFIGURED` | `apps/notification/src/channels/bark.channel-adapter.ts:122:20` | `errorCode: 'BARK_NOT_CONFIGURED'` |
| string | `Bark adapter not configured (BARK_ENABLED/BARK_SERVER_URL/BARK_DEVICE_KEY)` | `apps/notification/src/channels/bark.channel-adapter.ts:124:11` | `error: 'Bark adapter not configured (BARK_ENABLED/BARK_SERVER_URL/BARK_DEVICE_KEY)'` |
| string | `BARK_AES_KEY` | `apps/notification/src/channels/bark.channel-adapter.ts:128:45` | `this.config.get<string>('BARK_AES_KEY')` |
| string | `BARK_AES_IV` | `apps/notification/src/channels/bark.channel-adapter.ts:129:44` | `this.config.get<string>('BARK_AES_IV')` |
| string | `BARK_TIMEOUT_MS` | `apps/notification/src/channels/bark.channel-adapter.ts:131:7` | `this.readPositiveInt( 'BARK_TIMEOUT_MS', DEFAULT_BARK_TIMEOUT_MS, )` |
| string | `transient_failure` | `apps/notification/src/channels/bark.channel-adapter.ts:137:17` | `status: 'transient_failure'` |
| string | `BARK_CIRCUIT_OPEN` | `apps/notification/src/channels/bark.channel-adapter.ts:138:20` | `errorCode: 'BARK_CIRCUIT_OPEN'` |
| string | `silence` | `apps/notification/src/channels/bark.channel-adapter.ts:147:14` | `sound: 'silence'` |
| string | `permanent_failure` | `apps/notification/src/channels/bark.channel-adapter.ts:160:19` | `status: 'permanent_failure'` |
| string | `BARK_ENCRYPTION_ERROR` | `apps/notification/src/channels/bark.channel-adapter.ts:161:22` | `errorCode: 'BARK_ENCRYPTION_ERROR'` |
| string | `Invalid Bark AES-256-GCM configuration (requires 32-byte BARK_AES_KEY and 12-byte BARK_AES_IV)` | `apps/notification/src/channels/bark.channel-adapter.ts:163:13` | `error: 'Invalid Bark AES-256-GCM configuration (requires 32-byte BARK_AES_KEY and 12-byte BARK_AES_I` |
| string | `aes-256-gcm` | `apps/notification/src/channels/bark.channel-adapter.ts:168:11` | `createCipheriv( 'aes-256-gcm', Buffer.from(aesKey, 'utf8'), Buffer.from(aesIv, 'utf8'), )` |
| string | `permanent_failure` | `apps/notification/src/channels/bark.channel-adapter.ts:187:19` | `status: 'permanent_failure'` |
| string | `BARK_ENCRYPTION_ERROR` | `apps/notification/src/channels/bark.channel-adapter.ts:188:22` | `errorCode: 'BARK_ENCRYPTION_ERROR'` |
| number | `400` | `apps/notification/src/channels/bark.channel-adapter.ts:212:45` | `res.status >= 400` |
| number | `500` | `apps/notification/src/channels/bark.channel-adapter.ts:212:65` | `res.status < 500` |
| number | `200` | `apps/notification/src/channels/bark.channel-adapter.ts:219:25` | `json.code === 200` |
| string | `sent` | `apps/notification/src/channels/bark.channel-adapter.ts:222:26` | `status: 'sent'` |
| number | `400` | `apps/notification/src/channels/bark.channel-adapter.ts:225:55` | `json.code >= 400` |
| number | `500` | `apps/notification/src/channels/bark.channel-adapter.ts:225:74` | `json.code < 500` |
| string | `transient_failure` | `apps/notification/src/channels/bark.channel-adapter.ts:236:17` | `status: 'transient_failure'` |
| string | `BARK_CIRCUIT_FAILURE_THRESHOLD` | `apps/notification/src/channels/bark.channel-adapter.ts:245:7` | `this.readPositiveInt( 'BARK_CIRCUIT_FAILURE_THRESHOLD', DEFAULT_BARK_CIRCUIT_FAILURE_THRESHOLD, )` |
| string | `BARK_CIRCUIT_COOLDOWN_MS` | `apps/notification/src/channels/bark.channel-adapter.ts:249:7` | `this.readPositiveInt( 'BARK_CIRCUIT_COOLDOWN_MS', DEFAULT_BARK_CIRCUIT_COOLDOWN_MS, )` |
| string | `NOTIFICATION_HTTP_TIMEOUT_MS` | `apps/notification/src/channels/feishu.channel-adapter.ts:70:31` | `this.config.get<number>('NOTIFICATION_HTTP_TIMEOUT_MS')` |
| string | `permanent_failure` | `apps/notification/src/channels/feishu.channel-adapter.ts:75:17` | `status: 'permanent_failure'` |
| string | `FEISHU_WEBHOOK_MISSING` | `apps/notification/src/channels/feishu.channel-adapter.ts:77:20` | `errorCode: 'FEISHU_WEBHOOK_MISSING'` |
| string | `text` | `apps/notification/src/channels/feishu.channel-adapter.ts:82:17` | `msg_type: 'text'` |
| number | `1000` | `apps/notification/src/channels/feishu.channel-adapter.ts:87:61` | `Date.now() / 1000` |
| string | `sha256` | `apps/notification/src/channels/feishu.channel-adapter.ts:92:31` | `createHmac('sha256', stringToSign)` |
| string | `transient_failure` | `apps/notification/src/channels/feishu.channel-adapter.ts:110:21` | `status: 'transient_failure'` |
| string | `FEISHU_RATE_LIMITED` | `apps/notification/src/channels/feishu.channel-adapter.ts:111:24` | `errorCode: 'FEISHU_RATE_LIMITED'` |
| string | `transient_failure` | `apps/notification/src/channels/feishu.channel-adapter.ts:116:19` | `status: 'transient_failure'` |
| string | `sent` | `apps/notification/src/channels/feishu.channel-adapter.ts:128:26` | `status: 'sent'` |
| string | `transient_failure` | `apps/notification/src/channels/feishu.channel-adapter.ts:139:17` | `status: 'transient_failure'` |
| string | `P2_OPS` | `apps/notification/src/channels/feishu.channel-adapter.ts:154:20` | `severity === 'P2_OPS'` |
| number | `3` | `apps/notification/src/channels/notification-http-transport.ts:36:15` | `depth > 3` |
| string | `NOTIFICATION_QQ_BASE_URL` | `apps/notification/src/channels/qq.channel-adapter.ts:35:31` | `this.config.get<string>('NOTIFICATION_QQ_BASE_URL')` |
| string | `NOTIFICATION_QQ_TARGET` | `apps/notification/src/channels/qq.channel-adapter.ts:38:31` | `this.config.get<string>('NOTIFICATION_QQ_TARGET')` |
| string | `NOTIFICATION_QQ_MESSAGE_TYPE` | `apps/notification/src/channels/qq.channel-adapter.ts:41:31` | `this.config.get<string>('NOTIFICATION_QQ_MESSAGE_TYPE')` |
| string | `NOTIFICATION_QQ_ACCESS_TOKEN` | `apps/notification/src/channels/qq.channel-adapter.ts:42:43` | `this.config.get<string>('NOTIFICATION_QQ_ACCESS_TOKEN')` |
| string | `NOTIFICATION_HTTP_TIMEOUT_MS` | `apps/notification/src/channels/qq.channel-adapter.ts:44:31` | `this.config.get<number>('NOTIFICATION_HTTP_TIMEOUT_MS')` |
| string | `permanent_failure` | `apps/notification/src/channels/qq.channel-adapter.ts:49:17` | `status: 'permanent_failure'` |
| string | `QQ adapter not configured (NOTIFICATION_QQ_BASE_URL/TARGET missing)` | `apps/notification/src/channels/qq.channel-adapter.ts:51:11` | `error: 'QQ adapter not configured (NOTIFICATION_QQ_BASE_URL/TARGET missing)'` |
| string | `QQ_NOT_CONFIGURED` | `apps/notification/src/channels/qq.channel-adapter.ts:52:20` | `errorCode: 'QQ_NOT_CONFIGURED'` |
| string | `private` | `apps/notification/src/channels/qq.channel-adapter.ts:56:41` | `messageType === 'private'` |
| string | `text` | `apps/notification/src/channels/qq.channel-adapter.ts:60:25` | `type: 'text'` |
| string | `transient_failure` | `apps/notification/src/channels/qq.channel-adapter.ts:78:19` | `status: 'transient_failure'` |
| string | `ok` | `apps/notification/src/channels/qq.channel-adapter.ts:83:27` | `json.status === 'ok'` |
| string | `sent` | `apps/notification/src/channels/qq.channel-adapter.ts:86:19` | `status: 'sent'` |
| string | `transient_failure` | `apps/notification/src/channels/qq.channel-adapter.ts:94:17` | `status: 'transient_failure'` |
| string | `transient_failure` | `apps/notification/src/channels/qq.channel-adapter.ts:99:17` | `status: 'transient_failure'` |
| string | `NOTIFICATION_HTTP_TIMEOUT_MS` | `apps/notification/src/channels/wechat.channel-adapter.ts:42:31` | `this.config.get<number>('NOTIFICATION_HTTP_TIMEOUT_MS')` |
| string | `permanent_failure` | `apps/notification/src/channels/wechat.channel-adapter.ts:47:17` | `status: 'permanent_failure'` |
| string | `WECOM_WEBHOOK_MISSING` | `apps/notification/src/channels/wechat.channel-adapter.ts:49:20` | `errorCode: 'WECOM_WEBHOOK_MISSING'` |
| string | `text` | `apps/notification/src/channels/wechat.channel-adapter.ts:54:16` | `msgtype: 'text'` |
| string | `transient_failure` | `apps/notification/src/channels/wechat.channel-adapter.ts:68:19` | `status: 'transient_failure'` |
| string | `sent` | `apps/notification/src/channels/wechat.channel-adapter.ts:74:26` | `status: 'sent'` |
| string | `transient_failure` | `apps/notification/src/channels/wechat.channel-adapter.ts:83:17` | `status: 'transient_failure'` |
| string | `MIST_REALTIME_REDIS_URL` | `apps/notification/src/delivery/alert-delivery-queue.service.ts:41:30` | `config.get<string>('MIST_REALTIME_REDIS_URL')` |
| number | `5000` | `apps/notification/src/delivery/alert-delivery-queue.service.ts:45:25` | `connectTimeout: 5_000` |
| number | `3000` | `apps/notification/src/delivery/alert-delivery-queue.service.ts:46:25` | `commandTimeout: 3_000` |
| string | `waiting` | `apps/notification/src/delivery/alert-delivery-queue.service.ts:187:45` | `this.queue.getJobCounts('waiting', 'active', 'delayed')` |
| string | `active` | `apps/notification/src/delivery/alert-delivery-queue.service.ts:187:56` | `this.queue.getJobCounts('waiting', 'active', 'delayed')` |
| string | `delayed` | `apps/notification/src/delivery/alert-delivery-queue.service.ts:187:66` | `this.queue.getJobCounts('waiting', 'active', 'delayed')` |
| string | `rejected` | `apps/notification/src/delivery/alert-fanout.service.ts:103:30` | `outcome.status === 'rejected'` |
| string | ` \| ` | `apps/notification/src/delivery/delivery-diagnostics.ts:86:10` | `[ '⏱ 诊断', `闭合 ${diag.barCloseAt}`, `信号 ${diag.signalAt}`, `排队 ${diag.queuedMs !== null ? `${diag.que` |
| string | `ok` | `apps/notification/src/health/health.controller.ts:9:15` | `status: 'ok'` |
| string | `notification` | `apps/notification/src/health/health.controller.ts:10:16` | `service: 'notification'` |
| string | `notification` | `apps/notification/src/health/health.controller.ts:11:17` | `instance: 'notification'` |
| number | `8006` | `apps/notification/src/main.ts:9:40` | `process.env.PORT ?? 8006` |
| string | `mist_notification_delivery_duration_ms` | `apps/notification/src/observability/delivery-metrics.ts:38:7` | `meter.createHistogram( 'mist_notification_delivery_duration_ms', { description: 'Notification channe` |
| string | `Notification channel delivery HTTP latency in milliseconds (N-09)` | `apps/notification/src/observability/delivery-metrics.ts:41:11` | `description: 'Notification channel delivery HTTP latency in milliseconds (N-09)'` |
| string | `ms` | `apps/notification/src/observability/delivery-metrics.ts:42:15` | `unit: 'ms'` |
| string | `mist_notification_delivered_total` | `apps/notification/src/observability/delivery-metrics.ts:85:5` | `g('mist_notification_delivered_total', 'delivered', 'Delivered count')` |
| string | `delivered` | `apps/notification/src/observability/delivery-metrics.ts:85:42` | `g('mist_notification_delivered_total', 'delivered', 'Delivered count')` |
| string | `Delivered count` | `apps/notification/src/observability/delivery-metrics.ts:85:55` | `g('mist_notification_delivered_total', 'delivered', 'Delivered count')` |
| string | `mist_notification_failed_total` | `apps/notification/src/observability/delivery-metrics.ts:86:5` | `g('mist_notification_failed_total', 'failed', 'Failed count')` |
| string | `failed` | `apps/notification/src/observability/delivery-metrics.ts:86:39` | `g('mist_notification_failed_total', 'failed', 'Failed count')` |
| string | `Failed count` | `apps/notification/src/observability/delivery-metrics.ts:86:49` | `g('mist_notification_failed_total', 'failed', 'Failed count')` |
| string | `mist_notification_dead_letter_total` | `apps/notification/src/observability/delivery-metrics.ts:87:5` | `g('mist_notification_dead_letter_total', 'deadLettered', 'Dead-letter count')` |
| string | `deadLettered` | `apps/notification/src/observability/delivery-metrics.ts:87:44` | `g('mist_notification_dead_letter_total', 'deadLettered', 'Dead-letter count')` |
| string | `Dead-letter count` | `apps/notification/src/observability/delivery-metrics.ts:87:60` | `g('mist_notification_dead_letter_total', 'deadLettered', 'Dead-letter count')` |
| string | `mist_notification_attempt_total` | `apps/notification/src/observability/delivery-metrics.ts:88:5` | `g('mist_notification_attempt_total', 'attempts', 'Attempt count')` |
| string | `attempts` | `apps/notification/src/observability/delivery-metrics.ts:88:40` | `g('mist_notification_attempt_total', 'attempts', 'Attempt count')` |
| string | `Attempt count` | `apps/notification/src/observability/delivery-metrics.ts:88:52` | `g('mist_notification_attempt_total', 'attempts', 'Attempt count')` |
| string | `mist_notification_delivery_success_rate` | `apps/notification/src/observability/delivery-metrics.ts:89:5` | `g('mist_notification_delivery_success_rate', 'successRate', 'Success rate')` |
| string | `successRate` | `apps/notification/src/observability/delivery-metrics.ts:89:48` | `g('mist_notification_delivery_success_rate', 'successRate', 'Success rate')` |
| string | `Success rate` | `apps/notification/src/observability/delivery-metrics.ts:89:63` | `g('mist_notification_delivery_success_rate', 'successRate', 'Success rate')` |
| string | `mist_notification_delivery_failure_rate` | `apps/notification/src/observability/delivery-metrics.ts:90:5` | `g('mist_notification_delivery_failure_rate', 'failureRate', 'Failure rate')` |
| string | `failureRate` | `apps/notification/src/observability/delivery-metrics.ts:90:48` | `g('mist_notification_delivery_failure_rate', 'failureRate', 'Failure rate')` |
| string | `Failure rate` | `apps/notification/src/observability/delivery-metrics.ts:90:63` | `g('mist_notification_delivery_failure_rate', 'failureRate', 'Failure rate')` |
| string | `mist_notification_timeout_total` | `apps/notification/src/observability/delivery-metrics.ts:91:5` | `g('mist_notification_timeout_total', 'timeouts', 'HTTP timeout count')` |
| string | `timeouts` | `apps/notification/src/observability/delivery-metrics.ts:91:40` | `g('mist_notification_timeout_total', 'timeouts', 'HTTP timeout count')` |
| string | `HTTP timeout count` | `apps/notification/src/observability/delivery-metrics.ts:91:52` | `g('mist_notification_timeout_total', 'timeouts', 'HTTP timeout count')` |
| string | `mist_notification_feishu_ratelimit_total` | `apps/notification/src/observability/delivery-metrics.ts:92:5` | `g('mist_notification_feishu_ratelimit_total', 'rateLimited', 'Rate-limit')` |
| string | `rateLimited` | `apps/notification/src/observability/delivery-metrics.ts:92:49` | `g('mist_notification_feishu_ratelimit_total', 'rateLimited', 'Rate-limit')` |
| string | `Rate-limit` | `apps/notification/src/observability/delivery-metrics.ts:92:64` | `g('mist_notification_feishu_ratelimit_total', 'rateLimited', 'Rate-limit')` |
| string | `mist_notification_circuit_open_total` | `apps/notification/src/observability/delivery-metrics.ts:93:5` | `g('mist_notification_circuit_open_total', 'circuitOpen', 'Circuit-open')` |
| string | `circuitOpen` | `apps/notification/src/observability/delivery-metrics.ts:93:45` | `g('mist_notification_circuit_open_total', 'circuitOpen', 'Circuit-open')` |
| string | `Circuit-open` | `apps/notification/src/observability/delivery-metrics.ts:93:60` | `g('mist_notification_circuit_open_total', 'circuitOpen', 'Circuit-open')` |
| string | `strategy` | `apps/notification/src/observability/delivery-metrics.ts:100:12` | `key: 'strategy'` |
| string | `strategy` | `apps/notification/src/observability/delivery-metrics.ts:100:31` | `label: 'strategy'` |
| string | `ooAlert` | `apps/notification/src/observability/delivery-metrics.ts:101:12` | `key: 'ooAlert'` |
| string | `oo_alert` | `apps/notification/src/observability/delivery-metrics.ts:101:30` | `label: 'oo_alert'` |
| string | `mist_notification_queue_depth` | `apps/notification/src/observability/delivery-metrics.ts:104:28` | `meter .createObservableGauge('mist_notification_queue_depth', { description: 'Alert delivery BullMQ ` |
| string | `Alert delivery BullMQ queue depth (waiting/active/delayed) by queue` | `apps/notification/src/observability/delivery-metrics.ts:106:9` | `description: 'Alert delivery BullMQ queue depth (waiting/active/delayed) by queue'` |
| string | `waiting` | `apps/notification/src/observability/delivery-metrics.ts:112:48` | `state: 'waiting'` |
| string | `active` | `apps/notification/src/observability/delivery-metrics.ts:113:47` | `state: 'active'` |
| string | `delayed` | `apps/notification/src/observability/delivery-metrics.ts:114:48` | `state: 'delayed'` |
| string | `mist_notification_sweep_recovered_total` | `apps/notification/src/observability/delivery-metrics.ts:126:28` | `meter .createObservableGauge('mist_notification_sweep_recovered_total', { description: 'Stranded PEN` |
| string | `Stranded PENDING events re-enqueued by the delivery sweep (process-local)` | `apps/notification/src/observability/delivery-metrics.ts:128:9` | `description: 'Stranded PENDING events re-enqueued by the delivery sweep (process-local)'` |
| string | `mist-notification-oo-alert` | `apps/notification/src/observability/oo-alert-metrics.ts:19:34` | `metrics.getMeter('mist-notification-oo-alert', '0.1.0')` |
| string | `0.1.0` | `apps/notification/src/observability/oo-alert-metrics.ts:19:64` | `metrics.getMeter('mist-notification-oo-alert', '0.1.0')` |
| string | `mist_oo_alert_total` | `apps/notification/src/observability/oo-alert-metrics.ts:22:28` | `meter .createObservableGauge('mist_oo_alert_total', { description: 'OO health-alert deliveries by st` |
| string | `OO health-alert deliveries by status (sent/failed) and channel (process-local)` | `apps/notification/src/observability/oo-alert-metrics.ts:24:9` | `description: 'OO health-alert deliveries by status (sent/failed) and channel (process-local)'` |
| string | `sent` | `apps/notification/src/observability/oo-alert-metrics.ts:29:41` | `status: 'sent'` |
| string | `failed` | `apps/notification/src/observability/oo-alert-metrics.ts:32:41` | `status: 'failed'` |
| string | `NOTIFICATION_CHANNELS` | `apps/notification/src/oo-alert/oo-alert-delivery.worker.ts:50:34` | `configService.get<string>('NOTIFICATION_CHANNELS')` |
| string | `qq` | `apps/notification/src/oo-alert/oo-alert-delivery.worker.ts:55:35` | `channels.has('qq')` |
| string | `FEISHU_OPS_WEBHOOK_URL` | `apps/notification/src/oo-alert/oo-alert-delivery.worker.ts:59:34` | `configService.get<string>('FEISHU_OPS_WEBHOOK_URL')` |
| string | `OO_ALERT_FEISHU_WEBHOOK` | `apps/notification/src/oo-alert/oo-alert-delivery.worker.ts:60:34` | `configService.get<string>('OO_ALERT_FEISHU_WEBHOOK')` |
| string | `NOTIFICATION_FEISHU_WEBHOOK` | `apps/notification/src/oo-alert/oo-alert-delivery.worker.ts:61:34` | `configService.get<string>('NOTIFICATION_FEISHU_WEBHOOK')` |
| string | `rejected` | `apps/notification/src/oo-alert/oo-alert-delivery.worker.ts:99:28` | `outcome.status === 'rejected'` |
| string | `P2_OPS` | `apps/notification/src/oo-alert/oo-alert-delivery.worker.ts:113:34` | `severity: 'P2_OPS'` |
| string | `sent` | `apps/notification/src/oo-alert/oo-alert-delivery.worker.ts:116:29` | `result.status === 'sent'` |
| string | `permanent_failure` | `apps/notification/src/oo-alert/oo-alert-delivery.worker.ts:120:29` | `result.status === 'permanent_failure'` |
| string | `feishu` | `apps/notification/src/oo-alert/oo-alert-delivery.worker.ts:125:23` | `channel === 'feishu'` |
| string | `FEISHU_WEBHOOK_MISSING` | `apps/notification/src/oo-alert/oo-alert-delivery.worker.ts:125:56` | `result.errorCode === 'FEISHU_WEBHOOK_MISSING'` |
| string | `MIST_REALTIME_REDIS_URL` | `apps/notification/src/oo-alert/oo-alert-queue.service.ts:27:30` | `config.get<string>('MIST_REALTIME_REDIS_URL')` |
| number | `5000` | `apps/notification/src/oo-alert/oo-alert-queue.service.ts:31:25` | `connectTimeout: 5_000` |
| number | `3000` | `apps/notification/src/oo-alert/oo-alert-queue.service.ts:32:25` | `commandTimeout: 3_000` |
| number | `3` | `apps/notification/src/oo-alert/oo-alert-queue.service.ts:43:17` | `attempts: 3` |
| string | `exponential` | `apps/notification/src/oo-alert/oo-alert-queue.service.ts:44:24` | `type: 'exponential'` |
| number | `2000` | `apps/notification/src/oo-alert/oo-alert-queue.service.ts:44:46` | `delay: 2_000` |
| number | `1000` | `apps/notification/src/oo-alert/oo-alert-queue.service.ts:45:25` | `removeOnComplete: 1_000` |
| string | `waiting` | `apps/notification/src/oo-alert/oo-alert-queue.service.ts:55:45` | `this.queue.getJobCounts('waiting', 'active', 'delayed')` |
| string | `active` | `apps/notification/src/oo-alert/oo-alert-queue.service.ts:55:56` | `this.queue.getJobCounts('waiting', 'active', 'delayed')` |
| string | `delayed` | `apps/notification/src/oo-alert/oo-alert-queue.service.ts:55:66` | `this.queue.getJobCounts('waiting', 'active', 'delayed')` |
| string | `OO_ALERT_RECEIVER_TOKEN` | `apps/notification/src/oo-alert/oo-alert-receiver.controller.ts:44:46` | `this.config.get<string>('OO_ALERT_RECEIVER_TOKEN')` |
| number | `512` | `apps/notification/src/oo-alert/oo-alert-receiver.controller.ts:81:46` | `JSON.stringify(body).slice(0, 512)` |
| string | `feishu` | `apps/notification/src/trading/portfolio-alert-renderer.ts:161:71` | `renderMultiSecurityMessage(items, scene, 'feishu')` |
| string | `bark` | `apps/notification/src/trading/portfolio-alert-renderer.ts:210:71` | `renderMultiSecurityMessage(items, scene, 'bark')` |
| string | ` \| ` | `apps/notification/src/trading/portfolio-alert-renderer.ts:384:55` | `[preview.summary, ...preview.details].join(' \| ')` |
| string | `risk_retreat` | `apps/notification/src/trading/portfolio-alert-renderer.ts:546:17` | `scene === 'risk_retreat'` |
| string | `risk_retreat` | `apps/notification/src/trading/portfolio-alert-renderer.ts:587:15` | `scene === 'risk_retreat'` |
| string | `rebalance` | `apps/notification/src/trading/portfolio-alert-renderer.ts:588:16` | `scene === 'rebalance'` |
| string | `overnight_auction` | `apps/notification/src/trading/portfolio-alert-renderer.ts:599:15` | `scene === 'overnight_auction'` |
| string | `risk_retreat` | `apps/notification/src/trading/portfolio-alert-renderer.ts:601:22` | `scene === 'risk_retreat'` |
| string | `feishu` | `apps/notification/src/trading/portfolio-alert-renderer.ts:604:18` | `target === 'feishu'` |
| string | `overnight_auction` | `apps/notification/src/trading/portfolio-alert-renderer.ts:606:17` | `scene === 'overnight_auction'` |
| string | `rebalance` | `apps/notification/src/trading/portfolio-alert-renderer.ts:608:24` | `scene === 'rebalance'` |
| string | `overnight_auction` | `apps/notification/src/trading/portfolio-alert-renderer.ts:611:17` | `scene === 'overnight_auction'` |
| string | `rebalance` | `apps/notification/src/trading/portfolio-alert-renderer.ts:613:21` | `scene === 'rebalance'` |
| string | `overnight_auction` | `apps/notification/src/trading/portfolio-alert-renderer.ts:627:17` | `scene === 'overnight_auction'` |
| string | `rebalance` | `apps/notification/src/trading/portfolio-alert-renderer.ts:629:24` | `scene === 'rebalance'` |
| string | `overnight_auction` | `apps/notification/src/trading/portfolio-alert-renderer.ts:632:17` | `scene === 'overnight_auction'` |
| string | `risk_retreat` | `apps/notification/src/trading/portfolio-alert-renderer.ts:635:19` | `scene === 'risk_retreat'` |
| string | ` / ` | `apps/notification/src/trading/portfolio-alert-renderer.ts:637:67` | `[...sells, ...buys].map(toToken).join(' / ')` |
| string | `overnight_auction` | `apps/notification/src/trading/portfolio-alert-renderer.ts:643:17` | `scene === 'overnight_auction'` |
| string | `rebalance` | `apps/notification/src/trading/portfolio-alert-renderer.ts:649:19` | `scene === 'rebalance'` |
| string | ` / ` | `apps/notification/src/trading/portfolio-alert-renderer.ts:651:57` | `sells.map(toToken).join(' / ')` |
| string | ` / ` | `apps/notification/src/trading/portfolio-alert-renderer.ts:653:56` | `buys.map(toToken).join(' / ')` |
| string | `feishu` | `apps/notification/src/trading/portfolio-alert-renderer.ts:659:18` | `target === 'feishu'` |
| string | `off` | `apps/signal/src/health/health-state.service.ts:38:34` | `this.realtimeMode === 'off'` |
| string | `off` | `apps/signal/src/health/health-state.service.ts:47:34` | `this.realtimeMode === 'off'` |
| string | `off` | `apps/signal/src/health/health-state.service.ts:58:34` | `this.realtimeMode === 'off'` |
| string | `success` | `apps/signal/src/health/health-state.service.ts:77:27` | `lastRefreshOutcome: 'success'` |
| string | `failed` | `apps/signal/src/health/health-state.service.ts:86:27` | `lastRefreshOutcome: 'failed'` |
| string | `ready` | `apps/signal/src/health/health-state.service.ts:98:14` | `state: 'ready'` |
| string | `running` | `apps/signal/src/health/health-state.service.ts:101:52` | `state: 'running'` |
| string | `ready` | `apps/signal/src/health/health-state.service.ts:129:16` | `state: 'ready'` |
| string | `idle` | `apps/signal/src/health/health-state.service.ts:140:14` | `state: 'idle'` |
| string | `failed` | `apps/signal/src/health/health-state.service.ts:169:20` | `lastOutcome: 'failed'` |
| string | `failed` | `apps/signal/src/health/health-state.service.ts:187:24` | `lastOutcome: 'failed'` |
| string | `idle` | `apps/signal/src/health/health-state.service.ts:191:38` | `state: 'idle'` |
| string | `ok` | `apps/signal/src/health/health-state.service.ts:196:15` | `status: 'ok'` |
| string | `signal` | `apps/signal/src/health/health-state.service.ts:197:16` | `service: 'signal'` |
| string | `signal` | `apps/signal/src/health/health-state.service.ts:198:17` | `instance: 'signal'` |
| string | `0.0.0.0` | `apps/signal/src/main.ts:17:15` | `host: '0.0.0.0'` |
| number | `9010` | `apps/signal/src/main.ts:18:53` | `process.env.SIGNAL_RPC_PORT ?? 9010` |
| number | `8010` | `apps/signal/src/main.ts:25:40` | `process.env.PORT ?? 8010` |
| string | `signal_metrics` | `apps/signal/src/observability/metrics.ts:9:38` | `createIdempotentMetricRegistration('signal_metrics', () => { const meter = metrics.getMeter('signal'` |
| string | `signal` | `apps/signal/src/observability/metrics.ts:10:36` | `metrics.getMeter('signal', '0.1.0')` |
| string | `0.1.0` | `apps/signal/src/observability/metrics.ts:10:46` | `metrics.getMeter('signal', '0.1.0')` |
| string | `mist_signal_ready` | `apps/signal/src/observability/metrics.ts:13:30` | `meter .createObservableGauge('mist_signal_ready', { description: 'Signal registry ready status (1 fo` |
| string | `Signal registry ready status (1 for ready, 0 for starting/error)` | `apps/signal/src/observability/metrics.ts:15:11` | `description: 'Signal registry ready status (1 for ready, 0 for starting/error)'` |
| string | `mist_signal_definition_count` | `apps/signal/src/observability/metrics.ts:22:30` | `meter .createObservableGauge('mist_signal_definition_count', { description: 'Number of active strate` |
| string | `Number of active strategy definitions loaded in signal registry` | `apps/signal/src/observability/metrics.ts:24:11` | `description: 'Number of active strategy definitions loaded in signal registry'` |
| string | `mist_signal_execution_plan_count` | `apps/signal/src/observability/metrics.ts:31:30` | `meter .createObservableGauge('mist_signal_execution_plan_count', { description: 'Number of compiled ` |
| string | `Number of compiled strategy execution plans in signal registry` | `apps/signal/src/observability/metrics.ts:33:11` | `description: 'Number of compiled strategy execution plans in signal registry'` |
| string | `mist_signal_queue_processed_total` | `apps/signal/src/observability/metrics.ts:40:30` | `meter .createObservableGauge('mist_signal_queue_processed_total', { description: 'Total jobs process` |
| string | `Total jobs processed by signal evaluation queue` | `apps/signal/src/observability/metrics.ts:41:22` | `description: 'Total jobs processed by signal evaluation queue'` |
| string | `mist_signal_queue_failed_total` | `apps/signal/src/observability/metrics.ts:48:30` | `meter .createObservableGauge('mist_signal_queue_failed_total', { description: 'Total jobs failed in ` |
| string | `Total jobs failed in signal evaluation queue` | `apps/signal/src/observability/metrics.ts:49:22` | `description: 'Total jobs failed in signal evaluation queue'` |
| number | `1000` | `apps/signal/src/observability/runtime-observability.service.ts:40:49` | `entry.duration / 1_000` |
| string | `failed` | `apps/signal/src/realtime/candle-finalized-bullmq.worker.ts:111:46` | `diagnostics.lastPersistenceOutcome === 'failed'` |
| number | `3` | `apps/signal/src/realtime/live-strategy-persistence.service.ts:269:55` | `liToYuan(BigInt(fill.priceLi)).toFixed(3)` |
| string | `MIST_REALTIME_REDIS_URL` | `apps/signal/src/realtime/notification/bullmq-strategy-alert-delivery-handoff.service.ts:37:30` | `config.get<string>('MIST_REALTIME_REDIS_URL')` |
| number | `5000` | `apps/signal/src/realtime/notification/bullmq-strategy-alert-delivery-handoff.service.ts:41:25` | `connectTimeout: 5_000` |
| number | `3000` | `apps/signal/src/realtime/notification/bullmq-strategy-alert-delivery-handoff.service.ts:42:25` | `commandTimeout: 3_000` |
| string | `ER_DUP_ENTRY` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:35:15` | `code: 'ER_DUP_ENTRY'` |
| number | `1062` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:36:16` | `errno: 1062` |
| string | `Duplicate entry for key 'strategy_alert_events.uq_strategy_alert_events_dedupe_key'` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:38:11` | `sqlMessage: "Duplicate entry for key 'strategy_alert_events.uq_strategy_alert_events_dedupe_key'"` |
| string | `SAVEPOINT ` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:62:34` | `trimmed.startsWith('SAVEPOINT ')` |
| string | `ROLLBACK TO SAVEPOINT ` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:68:41` | `trimmed.startsWith('ROLLBACK TO SAVEPOINT ')` |
| string | `RELEASE SAVEPOINT ` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:77:41` | `trimmed.startsWith('RELEASE SAVEPOINT ')` |
| string | `provisional` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:150:8` | `q: 'provisional'` |
| number | `1000` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:180:63` | `params.close * 1000` |
| string | `complete` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:181:11` | `type: 'complete'` |
| number | `10000` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:209:66` | `params.close * 10_000` |
| string | `k.close` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:234:12` | `field: 'k.close'` |
| string | `gt` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:235:15` | `operator: 'gt'` |
| string | `entry` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:238:71` | `LegacyStrategyCompiler.compileRuleToDecisionFlow(rule, 'entry')` |
| string | `portfolio_assembly_managed` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:305:13` | `id: 'portfolio_assembly_managed'` |
| string | `Managed by external portfolio assembly` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:308:17` | `reason: 'Managed by external portfolio assembly'` |
| number | `50` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:311:25` | `requiredBarCount: 50` |
| string | `1m` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:509:13` | `period: '1m'` |
| string | `sealed` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:511:14` | `outcome: 'sealed'` |
| string | `1m` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:525:13` | `period: '1m'` |
| string | `discarded` | `apps/signal/src/realtime/portfolio/__fixtures__/portfolio-host-test-helpers.ts:527:14` | `outcome: 'discarded'` |
| string | `OPEN_0925` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:40:66` | `rawData.phase !== 'OPEN_0925'` |
| string | `PREVIEW_0922` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:51:27` | `rawData.phase !== 'PREVIEW_0922'` |
| string | `skipped` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:68:25` | `outcome: 'skipped'` |
| string | `disabled` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:68:44` | `reason: 'disabled'` |
| string | `SELLER_UNMATCHED_DEFERRED_TO_0935` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:70:34` | `result.skippedReason === 'SELLER_UNMATCHED_DEFERRED_TO_0935'` |
| string | `skipped` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:81:18` | `outcome: 'skipped'` |
| string | `auction_deferred_to_0935` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:82:17` | `reason: 'auction_deferred_to_0935'` |
| string | `ALREADY_COMMITTED` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:86:34` | `result.skippedReason === 'ALREADY_COMMITTED'` |
| string | `skipped` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:88:18` | `outcome: 'skipped'` |
| string | `auction_already_committed` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:89:17` | `reason: 'auction_already_committed'` |
| string | `completed` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:94:16` | `outcome: 'completed'` |
| string | `auction_open_settled` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:95:15` | `reason: 'auction_open_settled'` |
| string | `skipped` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:105:18` | `outcome: 'skipped'` |
| string | `auction_preview_deduped` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:106:17` | `reason: 'auction_preview_deduped'` |
| string | `skipped` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:113:18` | `outcome: 'skipped'` |
| string | `auction_preview_short_circuit` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:114:17` | `reason: 'auction_preview_short_circuit'` |
| string | `skipped` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:122:18` | `outcome: 'skipped'` |
| string | `auction_preview_short_circuit` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:123:17` | `reason: 'auction_preview_short_circuit'` |
| string | `skipped` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:143:18` | `outcome: 'skipped'` |
| string | `auction_preview_silent` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:144:17` | `reason: 'auction_preview_silent'` |
| string | `completed` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:162:16` | `outcome: 'completed'` |
| string | `auction_preview_alerted` | `apps/signal/src/realtime/portfolio/opening-auction-job.processor.ts:163:15` | `reason: 'auction_preview_alerted'` |
| string | `on` | `apps/signal/src/realtime/portfolio/opening-auction-preview-notifier.service.ts:50:37` | `this.portfolioHost.mode !== 'on'` |
| string | `；` | `apps/signal/src/realtime/portfolio/opening-auction-preview-notifier.service.ts:106:55` | `items.map((i) => i.detail).join('；')` |
| string | `entry` | `apps/signal/src/realtime/portfolio/opening-auction-preview-notifier.service.ts:143:23` | `signalKind: 'entry'` |
| string | `complete` | `apps/signal/src/realtime/portfolio/opening-auction-preview-notifier.service.ts:149:20` | `barType: 'complete'` |
| string | `emitted` | `apps/signal/src/realtime/portfolio/opening-auction-preview-notifier.service.ts:151:21` | `status: 'emitted'` |
| string | `complete` | `apps/signal/src/realtime/portfolio/opening-auction-preview.ts:90:15` | `type: 'complete'` |
| string | `SUSPENDED` | `apps/signal/src/realtime/portfolio/opening-auction-preview.ts:187:29` | `q.auctionStatus === 'SUSPENDED'` |
| string | `SUSPENDED` | `apps/signal/src/realtime/portfolio/opening-auction-preview.ts:190:15` | `kind: 'SUSPENDED'` |
| string | `LIMIT_LOCKED_OR_TOUCHED` | `apps/signal/src/realtime/portfolio/opening-auction-preview.ts:205:15` | `kind: 'LIMIT_LOCKED_OR_TOUCHED'` |
| string | `UNMATCHED_PRESSURE` | `apps/signal/src/realtime/portfolio/opening-auction-preview.ts:218:15` | `kind: 'UNMATCHED_PRESSURE'` |
| string | `ETF` | `apps/signal/src/realtime/portfolio/opening-auction-preview.ts:223:26` | `q.assetClass === 'ETF'` |
| string | `IOPV_DEVIATION` | `apps/signal/src/realtime/portfolio/opening-auction-preview.ts:230:19` | `kind: 'IOPV_DEVIATION'` |
| string | `SKIP` | `apps/signal/src/realtime/portfolio/opening-auction-preview.ts:246:50` | `base.previewDirection === 'SKIP'` |
| string | `SKIP` | `apps/signal/src/realtime/portfolio/opening-auction-preview.ts:247:50` | `prev.previewDirection === 'SKIP'` |
| string | `TOLERANCE_BAND_FLIP` | `apps/signal/src/realtime/portfolio/opening-auction-preview.ts:251:17` | `kind: 'TOLERANCE_BAND_FLIP'` |
| string | `GAP_AND_SHARES_SHIFT` | `apps/signal/src/realtime/portfolio/opening-auction-preview.ts:272:17` | `kind: 'GAP_AND_SHARES_SHIFT'` |
| string | `WEIGHT` | `apps/signal/src/realtime/portfolio/portfolio-alert-mapper.ts:577:38` | `intent.mode === 'WEIGHT'` |
| string | `INTERNAL_NETTING` | `apps/signal/src/realtime/portfolio/portfolio-checkpoint-state.ts:63:15` | `raw === 'INTERNAL_NETTING'` |
| string | `DISABLED` | `apps/signal/src/realtime/portfolio/portfolio-checkpoint-state.ts:63:45` | `raw === 'DISABLED'` |
| string | `, ` | `apps/signal/src/realtime/portfolio/portfolio-host-options.ts:181:68` | `defSources.join(', ')` |
| string | `, ` | `apps/signal/src/realtime/portfolio/portfolio-host-options.ts:224:132` | `codes.join(', ')` |
| string | `engineOptions.strategies` | `apps/signal/src/realtime/portfolio/portfolio-host-options.ts:229:5` | `check( 'engineOptions.strategies', strategies.some((c) => c.universeCodes?.includes(offenseSecurityC` |
| string | `exitPrewarmBindings` | `apps/signal/src/realtime/portfolio/portfolio-host-options.ts:234:5` | `check( 'exitPrewarmBindings', exitPrewarmBindings.length === 0 \|\| exitPrewarmBindings.some((b) => b.` |
| string | `contextEvaluators` | `apps/signal/src/realtime/portfolio/portfolio-host-options.ts:242:5` | `check( 'contextEvaluators', scoped.length === 0 \|\| scoped.some((ev) => ev.securityCodes!.includes(of` |
| string | `qmt` | `apps/signal/src/realtime/portfolio/portfolio-hydration.service.ts:758:9` | `buildOpeningAuctionRedisKey( currentTradingDayIso, 'qmt', spec.securityId, )` |
| string | `OPEN_0925` | `apps/signal/src/realtime/portfolio/portfolio-hydration.service.ts:767:18` | `phase: 'OPEN_0925'` |
| string | `OPEN_0925` | `apps/signal/src/realtime/portfolio/portfolio-hydration.service.ts:791:14` | `phase: 'OPEN_0925'` |
| string | `planSellOrders` | `apps/signal/src/realtime/portfolio/portfolio-order-preview.ts:80:20` | `prop === 'planSellOrders'` |
| string | `planBuyOrders` | `apps/signal/src/realtime/portfolio/portfolio-order-preview.ts:105:20` | `prop === 'planBuyOrders'` |
| string | `EXACT_SHARES` | `apps/signal/src/realtime/portfolio/portfolio-order-preview.ts:130:27` | `order.sizing.kind === 'EXACT_SHARES'` |
| string | `next_bar_open` | `apps/signal/src/realtime/portfolio/portfolio-order-preview.ts:310:23` | `executionMode === 'next_bar_open'` |
| string | `same_bar_close` | `apps/signal/src/realtime/portfolio/portfolio-order-preview.ts:353:32` | `executionMode === 'same_bar_close'` |
| string | `OPENED` | `apps/signal/src/realtime/portfolio/portfolio-order-preview.ts:557:33` | `logical?.lifecycleState === 'OPENED'` |
| string | `WEIGHT` | `apps/signal/src/realtime/portfolio/portfolio-order-preview.ts:567:23` | `intent.mode === 'WEIGHT'` |
| string | `qmt` | `apps/signal/src/realtime/portfolio/realtime-portfolio-host.service.ts:1521:7` | `this.buildStepEnvelope( result.steps, captured, 'qmt', preStepCheckpoint, )` |
| string | `MIST_REALTIME_REDIS_URL` | `apps/signal/src/realtime/signal-realtime-redis.service.ts:31:41` | `this.config.get<string>('MIST_REALTIME_REDIS_URL')` |
| number | `5000` | `apps/signal/src/realtime/signal-realtime-redis.service.ts:40:23` | `connectTimeout: 5_000` |
| number | `3000` | `apps/signal/src/realtime/signal-realtime-redis.service.ts:41:23` | `commandTimeout: 3_000` |
| number | `500` | `apps/signal/src/realtime/signal-realtime-redis.service.ts:42:50` | `times * 500` |
| number | `5000` | `apps/signal/src/realtime/signal-realtime-redis.service.ts:42:55` | `Math.min(times * 500, 5_000)` |
| string | `reconnecting` | `apps/signal/src/realtime/signal-realtime-redis.service.ts:48:15` | `client.on('reconnecting', (delay: number) => { this.logger.warn(`Signal market Redis reconnecting in` |
| string | `ready` | `apps/signal/src/realtime/signal-realtime-redis.service.ts:57:66` | `(this.injectedClient ?? this.ownedClient)?.status === 'ready'` |
| string | `discarded` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:75:29` | `trigger.outcome === 'discarded'` |
| string | `discarded` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:77:18` | `outcome: 'discarded'` |
| string | `sealed` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:95:16` | `outcome: 'sealed'` |
| string | `k.securityId` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:170:18` | `this.kRepository .createQueryBuilder(CANONICAL_K_ALIAS) .select([...CANONICAL_K_COLUMNS]) .addSelect` |
| string | `k.securityId = :securityId` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:173:14` | `this.kRepository .createQueryBuilder(CANONICAL_K_ALIAS) .select([...CANONICAL_K_COLUMNS]) .addSelect` |
| string | `k.source = :source` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:174:17` | `this.kRepository .createQueryBuilder(CANONICAL_K_ALIAS) .select([...CANONICAL_K_COLUMNS]) .addSelect` |
| string | `k.period = :period` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:175:17` | `this.kRepository .createQueryBuilder(CANONICAL_K_ALIAS) .select([...CANONICAL_K_COLUMNS]) .addSelect` |
| string | `k.timestamp >= :from` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:177:22` | `query.andWhere('k.timestamp >= :from', { from: params.from })` |
| string | `k.timestamp < :before` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:180:22` | `query.andWhere('k.timestamp < :before', { before: params.before })` |
| string | `k.timestamp > :after` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:183:22` | `query.andWhere('k.timestamp > :after', { after: params.afterTimestamp })` |
| string | `k.timestamp` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:186:16` | `query .orderBy('k.timestamp', params.order === 'asc' ? 'ASC' : 'DESC')` |
| string | `k` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:196:27` | `this.kRepository .createQueryBuilder('k')` |
| string | `k.security` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:197:17` | `this.kRepository .createQueryBuilder('k') .leftJoin('k.security', 'security')` |
| string | `security` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:197:31` | `this.kRepository .createQueryBuilder('k') .leftJoin('k.security', 'security')` |
| string | `security.code` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:198:18` | `this.kRepository .createQueryBuilder('k') .leftJoin('k.security', 'security') .addSelect('security.c` |
| string | `code` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:198:35` | `this.kRepository .createQueryBuilder('k') .leftJoin('k.security', 'security') .addSelect('security.c` |
| string | `k.securityId = :securityId` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:199:14` | `this.kRepository .createQueryBuilder('k') .leftJoin('k.security', 'security') .addSelect('security.c` |
| string | `sealed` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:231:20` | `outcome: 'sealed'` |
| string | `complete` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:275:11` | `type: 'complete'` |
| number | `4` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:286:28` | `tradingDay.slice(0, 4)` |
| number | `4` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:286:51` | `tradingDay.slice(4, 6)` |
| number | `6` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:286:54` | `tradingDay.slice(4, 6)` |
| number | `6` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:286:77` | `tradingDay.slice(6, 8)` |
| number | `8` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:286:80` | `tradingDay.slice(6, 8)` |
| number | `60000` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:316:35` | `trigger.timestamp.getTime() % 60_000` |
| number | `800` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:329:29` | `criteria.requiredBars > 800` |
| number | `60000` | `apps/signal/src/realtime/signal-strategy-market-data.adapter.ts:330:35` | `criteria.anchorAt.getTime() % 60_000` |
| string | `off` | `apps/signal/src/signal-app.module.ts:80:16` | `mode === 'off'` |
| string | `chan_bsp` | `apps/signal/src/signal-registry.service.ts:69:49` | `compiled.executionPlan.sourceKind === 'chan_bsp'` |
| number | `5` | `apps/signal/src/signal-registry.service.ts:291:18` | `period === 5` |
| number | `15` | `apps/signal/src/signal-registry.service.ts:292:18` | `period === 15` |
| number | `30` | `apps/signal/src/signal-registry.service.ts:293:18` | `period === 30` |
| number | `60` | `apps/signal/src/signal-registry.service.ts:294:18` | `period === 60` |
| number | `1440` | `apps/signal/src/signal-registry.service.ts:295:18` | `period === 1440` |
| string | `decision_flow` | `apps/signal/src/signal-registry.service.ts:309:11` | `kind: 'decision_flow'` |
| string | `decision_flow` | `apps/signal/src/signal-registry.service.ts:335:15` | `kind: 'decision_flow'` |
| number | `10001` | `libs/chancore/src/chan-duan-anchor.characterization.fixture.ts:465:9` | `10_001 + index * 37` |
| number | `37` | `libs/chancore/src/chan-duan-anchor.characterization.fixture.ts:465:26` | `index * 37` |
| number | `5` | `libs/chancore/src/chan-duan-anchor.characterization.fixture.ts:465:40` | `index % 5` |
| number | `11` | `libs/chancore/src/chan-duan-anchor.characterization.fixture.ts:465:45` | `(index % 5) * 11` |
| string | `000001` | `libs/chancore/src/chan-duan-anchor.characterization.fixture.ts:466:13` | `symbol: '000001'` |
| number | `11` | `libs/chancore/src/chan-duan-anchor.characterization.fixture.ts:472:21` | `index % 11` |
| number | `100000` | `libs/chancore/src/chan-duan-anchor.characterization.fixture.ts:472:46` | `100_000 + index * 137` |
| number | `137` | `libs/chancore/src/chan-duan-anchor.characterization.fixture.ts:472:64` | `index * 137` |
| number | `10001` | `libs/chancore/src/chan-full-output.characterization.fixture.ts:77:9` | `10_001 + index * 37` |
| number | `37` | `libs/chancore/src/chan-full-output.characterization.fixture.ts:77:26` | `index * 37` |
| number | `5` | `libs/chancore/src/chan-full-output.characterization.fixture.ts:77:40` | `index % 5` |
| number | `11` | `libs/chancore/src/chan-full-output.characterization.fixture.ts:77:45` | `(index % 5) * 11` |
| string | `000001` | `libs/chancore/src/chan-full-output.characterization.fixture.ts:78:13` | `symbol: '000001'` |
| number | `11` | `libs/chancore/src/chan-full-output.characterization.fixture.ts:84:21` | `index % 11` |
| number | `100000` | `libs/chancore/src/chan-full-output.characterization.fixture.ts:84:46` | `100_000 + index * 137` |
| number | `137` | `libs/chancore/src/chan-full-output.characterization.fixture.ts:84:64` | `index * 137` |
| string | `id must be a positive safe integer` | `libs/chancore/src/internal/assert-chan-k-series.ts:15:31` | `inputError(index, 'id must be a positive safe integer')` |
| string | `symbol must be a non-empty string` | `libs/chancore/src/internal/assert-chan-k-series.ts:23:31` | `inputError(index, 'symbol must be a non-empty string')` |
| string | `time must be a valid Date` | `libs/chancore/src/internal/assert-chan-k-series.ts:31:31` | `inputError(index, 'time must be a valid Date')` |
| string | `time must be strictly increasing` | `libs/chancore/src/internal/assert-chan-k-series.ts:35:31` | `inputError(index, 'time must be strictly increasing')` |
| string | `high must be greater than or equal to low` | `libs/chancore/src/internal/assert-chan-k-series.ts:45:31` | `inputError(index, 'high must be greater than or equal to low')` |
| number | `3` | `libs/chancore/src/internal/bi-channel-policy.ts:266:31` | `internalBis.length >= 3` |
| number | `5` | `libs/chancore/src/internal/bi-channel.ts:221:43` | `mergedBis.length >= 5` |
| number | `3` | `libs/chancore/src/internal/bi-channel.ts:360:36` | `channel.bis.length >= 3` |
| number | `4` | `libs/chancore/src/internal/bi-channel.ts:362:65` | `channel.type === ChannelType.UnComplete ? 4 : 5` |
| number | `5` | `libs/chancore/src/internal/bi-channel.ts:362:69` | `channel.type === ChannelType.UnComplete ? 4 : 5` |
| string | `candidate` | `libs/chancore/src/internal/bi.ts:395:55` | `this.assertPhaseATimeStackCompleteBi(candidate, 'candidate')` |
| string | `stack tail` | `libs/chancore/src/internal/bi.ts:399:56` | `this.assertPhaseATimeStackCompleteBi(previous, 'stack tail')` |
| number | `3` | `libs/chancore/src/internal/bi.ts:404:30` | `stack.length >= 3` |
| number | `3` | `libs/chancore/src/internal/bi.ts:405:44` | `stack.length - 3` |
| string | `first` | `libs/chancore/src/internal/bi.ts:408:53` | `this.assertPhaseATimeStackCompleteBi(first, 'first')` |
| string | `middle` | `libs/chancore/src/internal/bi.ts:409:54` | `this.assertPhaseATimeStackCompleteBi(middle, 'middle')` |
| string | `third` | `libs/chancore/src/internal/bi.ts:410:53` | `this.assertPhaseATimeStackCompleteBi(third, 'third')` |
| string | `merged Bi` | `libs/chancore/src/internal/bi.ts:422:54` | `this.assertPhaseATimeStackCompleteBi(merged, 'merged Bi')` |
| number | `3` | `libs/chancore/src/internal/bi.ts:430:37` | `stack.length - 3` |
| number | `3` | `libs/chancore/src/internal/bi.ts:430:40` | `stack.splice(stack.length - 3, 3, replacement)` |
| string | `bi1` | `libs/chancore/src/internal/bi.ts:513:32` | `this.assertCompleteBi(bi1, 'bi1')` |
| string | `bi2` | `libs/chancore/src/internal/bi.ts:514:32` | `this.assertCompleteBi(bi2, 'bi2')` |
| string | `bi1` | `libs/chancore/src/internal/bi.ts:540:32` | `this.assertCompleteBi(bi1, 'bi1')` |
| string | `bi2` | `libs/chancore/src/internal/bi.ts:541:32` | `this.assertCompleteBi(bi2, 'bi2')` |
| string | `bi3` | `libs/chancore/src/internal/bi.ts:542:32` | `this.assertCompleteBi(bi3, 'bi3')` |
| string | `up-down-up` | `libs/chancore/src/internal/bi.ts:549:12` | `case 'up-down-up': { return ( bi1.startFenxing.low <= bi2.endFenxing.low && bi2.startFenxing.high <=` |
| string | `down-up-down` | `libs/chancore/src/internal/bi.ts:555:12` | `case 'down-up-down': return ( bi1.startFenxing.high >= bi2.endFenxing.high && bi2.startFenxing.low >` |
| string | `bi1` | `libs/chancore/src/internal/bi.ts:569:32` | `this.assertCompleteBi(bi1, 'bi1')` |
| string | `bi2` | `libs/chancore/src/internal/bi.ts:570:32` | `this.assertCompleteBi(bi2, 'bi2')` |
| string | `bi1` | `libs/chancore/src/internal/bi.ts:601:32` | `this.assertCompleteBi(bi1, 'bi1')` |
| string | `bi3` | `libs/chancore/src/internal/bi.ts:602:32` | `this.assertCompleteBi(bi3, 'bi3')` |
| string | `none` | `libs/chancore/src/internal/bi.ts:825:45` | `type: 'none'` |
| string | `none` | `libs/chancore/src/internal/bi.ts:829:45` | `type: 'none'` |
| string | `a_contains_b` | `libs/chancore/src/internal/bi.ts:835:46` | `type: 'a_contains_b'` |
| string | `b_contains_a` | `libs/chancore/src/internal/bi.ts:837:46` | `type: 'b_contains_a'` |
| string | `a_contains_b` | `libs/chancore/src/internal/bi.ts:842:46` | `type: 'a_contains_b'` |
| string | `b_contains_a` | `libs/chancore/src/internal/bi.ts:844:46` | `type: 'b_contains_a'` |
| string | `none` | `libs/chancore/src/internal/bi.ts:848:43` | `type: 'none'` |
| number | `3` | `libs/chancore/src/internal/channel-lifecycle.ts:68:22` | `items.length < 3` |
| number | `9` | `libs/chancore/src/internal/duan-channel.ts:148:38` | `cand.duans.length >= 9` |
| number | `3` | `libs/chancore/src/internal/duan-channel.ts:338:32` | `channel.duans.length < 3` |
| number | `5` | `libs/chancore/src/internal/duan.ts:50:24` | `reverseStart + 5` |
| number | `3` | `libs/chancore/src/internal/duan.ts:52:37` | `reverseStart + 3` |
| number | `5` | `libs/chancore/src/internal/duan.ts:53:37` | `reverseStart + 5` |
| number | `5` | `libs/chancore/src/internal/duan.ts:69:24` | `reverseStart + 5` |
| number | `3` | `libs/chancore/src/internal/duan.ts:71:37` | `reverseStart + 3` |
| number | `5` | `libs/chancore/src/internal/duan.ts:72:37` | `reverseStart + 5` |
| number | `3` | `libs/chancore/src/internal/duan.ts:121:39` | `bis.length - 3` |
| number | `4` | `libs/contracts/src/realtime/realtime-candle-redis.contract.ts:62:47` | `tradingDay.slice(0, 4)` |
| number | `4` | `libs/contracts/src/realtime/realtime-candle-redis.contract.ts:62:70` | `tradingDay.slice(4, 6)` |
| number | `6` | `libs/contracts/src/realtime/realtime-candle-redis.contract.ts:62:73` | `tradingDay.slice(4, 6)` |
| number | `6` | `libs/contracts/src/realtime/realtime-candle-redis.contract.ts:62:96` | `tradingDay.slice(6, 8)` |
| number | `8` | `libs/contracts/src/realtime/realtime-candle-redis.contract.ts:62:99` | `tradingDay.slice(6, 8)` |
| number | `24` | `libs/contracts/src/realtime/realtime-candle-redis.contract.ts:67:30` | `24 * 60` |
| number | `60` | `libs/contracts/src/realtime/realtime-candle-redis.contract.ts:67:35` | `24 * 60` |
| number | `60000` | `libs/contracts/src/realtime/realtime-candle-redis.contract.ts:67:40` | `24 * 60 * 60_000` |
| number | `1000` | `libs/contracts/src/realtime/realtime-candle-redis.contract.ts:67:50` | `(start + 24 * 60 * 60_000) / 1_000` |
| string | `due member` | `libs/contracts/src/realtime/realtime-candle-redis.contract.ts:79:5` | `assertRealtimeRedisBytes( 'due member', member, REALTIME_REDIS_RECORD_LIMITS.dueMember, )` |
| string | `due member` | `libs/contracts/src/realtime/realtime-candle-redis.contract.ts:92:5` | `assertRealtimeRedisBytes( 'due member', member, REALTIME_REDIS_RECORD_LIMITS.dueMember, )` |
| number | `3` | `libs/contracts/src/realtime/realtime-candle-redis.contract.ts:97:24` | `parts.length !== 3` |
| string | `provisional` | `libs/contracts/src/realtime/realtime-candle-redis.contract.ts:129:17` | `value.q !== 'provisional'` |
| string | `tdx` | `libs/contracts/src/realtime/realtime-candle-redis.contract.ts:182:17` | `value !== 'tdx'` |
| string | `qmt` | `libs/contracts/src/realtime/realtime-candle-redis.contract.ts:182:36` | `value !== 'qmt'` |
| string | `tdx` | `libs/contracts/src/signal/candle-finalized-trigger.contract.ts:67:24` | `input.source !== 'tdx'` |
| string | `qmt` | `libs/contracts/src/signal/candle-finalized-trigger.contract.ts:67:50` | `input.source !== 'qmt'` |
| string | `1m` | `libs/contracts/src/signal/candle-finalized-trigger.contract.ts:70:24` | `input.period !== '1m'` |
| string | `sealed` | `libs/contracts/src/signal/candle-finalized-trigger.contract.ts:76:25` | `input.outcome === 'sealed'` |
| string | `1m` | `libs/contracts/src/signal/candle-finalized-trigger.contract.ts:89:15` | `period: '1m'` |
| string | `sealed` | `libs/contracts/src/signal/candle-finalized-trigger.contract.ts:91:16` | `outcome: 'sealed'` |
| string | `discarded` | `libs/contracts/src/signal/candle-finalized-trigger.contract.ts:95:25` | `input.outcome === 'discarded'` |
| string | `1m` | `libs/contracts/src/signal/candle-finalized-trigger.contract.ts:105:15` | `period: '1m'` |
| string | `discarded` | `libs/contracts/src/signal/candle-finalized-trigger.contract.ts:107:16` | `outcome: 'discarded'` |
| string | `%` | `libs/contracts/src/signal/portfolio-alert.contract.ts:1164:17` | `normalizedStrategyId .replaceAll('%', '%25')` |
| string | `%25` | `libs/contracts/src/signal/portfolio-alert.contract.ts:1164:22` | `normalizedStrategyId .replaceAll('%', '%25')` |
| string | `%3A` | `libs/contracts/src/signal/portfolio-alert.contract.ts:1165:22` | `normalizedStrategyId .replaceAll('%', '%25') .replaceAll(':', '%3A')` |
| string | `upserted` | `libs/contracts/src/signal/signal-registry-refresh.contract.ts:51:23` | `value.action !== 'upserted'` |
| string | `removed` | `libs/contracts/src/signal/signal-registry-refresh.contract.ts:51:54` | `value.action !== 'removed'` |
| string | `deliver.fanout` | `libs/contracts/src/signal/strategy-alert-delivery.contract.ts:183:37` | `decodeGroup(input.group, 'deliver.fanout')` |
| string | `deliver.fanout` | `libs/contracts/src/signal/strategy-alert-delivery.contract.ts:184:61` | `decodeAlertEventIds(input.alertEventIds, 'deliver.fanout')` |
| string | `qq` | `libs/contracts/src/signal/strategy-alert-delivery.contract.ts:200:23` | `input.channel !== 'qq'` |
| string | `wechat` | `libs/contracts/src/signal/strategy-alert-delivery.contract.ts:201:23` | `input.channel !== 'wechat'` |
| string | `feishu` | `libs/contracts/src/signal/strategy-alert-delivery.contract.ts:202:23` | `input.channel !== 'feishu'` |
| string | `bark` | `libs/contracts/src/signal/strategy-alert-delivery.contract.ts:203:23` | `input.channel !== 'bark'` |
| string | `deliver.channel` | `libs/contracts/src/signal/strategy-alert-delivery.contract.ts:211:37` | `decodeGroup(input.group, 'deliver.channel')` |
| string | `deliver.channel` | `libs/contracts/src/signal/strategy-alert-delivery.contract.ts:213:61` | `decodeAlertEventIds(input.alertEventIds, 'deliver.channel')` |
| number | `37` | `libs/decimal/src/decimal8.ts:19:22` | `value.length > 37` |
| number | `28` | `libs/decimal/src/decimal8.ts:30:24` | `integer.length > 28` |
| number | `37` | `libs/decimal/src/decimal8.ts:49:24` | `value.length > 37` |
| number | `8` | `libs/decimal/src/decimal8.ts:55:65` | `fraction.padEnd(8, '0')` |
| number | `8` | `libs/decimal/src/decimal8.ts:74:17` | `fraction .toString() .padStart(8, '0')` |
| number | `8` | `libs/decimal/src/decimal8.ts:113:61` | `places > 8` |
| number | `8` | `libs/decimal/src/decimal8.ts:116:34` | `8 - places` |
| number | `10000` | `libs/decimal/src/decimal8.ts:163:18` | `factor === 10_000` |
| string | `v` | `libs/indicators/src/classic/atr.ts:14:23` | `pl.Series('v', arr as any)` |
| string | `tail` | `libs/indicators/src/classic/atr.ts:18:32` | `pl.Series('tail', tail as any)` |
| number | `14` | `libs/indicators/src/classic/atr.ts:27:20` | `period: number = 14` |
| string | `high` | `libs/indicators/src/classic/atr.ts:49:21` | `pl.Series('high', high as any)` |
| string | `low` | `libs/indicators/src/classic/atr.ts:50:20` | `pl.Series('low', low as any)` |
| string | `high` | `libs/indicators/src/classic/atr.ts:54:22` | `pl.col('high')` |
| string | `low` | `libs/indicators/src/classic/atr.ts:54:41` | `pl.col('low')` |
| string | `high` | `libs/indicators/src/classic/atr.ts:55:22` | `pl.col('high')` |
| string | `low` | `libs/indicators/src/classic/atr.ts:56:22` | `pl.col('low')` |
| string | `tr` | `libs/indicators/src/classic/atr.ts:62:26` | `trExpr.alias('tr')` |
| string | `tr` | `libs/indicators/src/classic/atr.ts:63:16` | `df .select(trExpr.alias('tr')) .getColumn('tr')` |
| number | `14` | `libs/indicators/src/classic/atr.ts:80:20` | `period: number = 14` |
| string | `price` | `libs/indicators/src/classic/bollinger.ts:65:23` | `pl.Series('price', prices as any)` |
| string | `mean` | `libs/indicators/src/classic/bollinger.ts:75:28` | `pl.col('mean')` |
| string | `std` | `libs/indicators/src/classic/bollinger.ts:75:47` | `pl.col('std')` |
| string | `mean` | `libs/indicators/src/classic/bollinger.ts:76:28` | `pl.col('mean')` |
| string | `std` | `libs/indicators/src/classic/bollinger.ts:76:47` | `pl.col('std')` |
| string | `mean` | `libs/indicators/src/classic/bollinger.ts:78:18` | `pl.col('mean')` |
| string | `mean` | `libs/indicators/src/classic/bollinger.ts:79:47` | `pl.col('mean')` |
| string | `mean` | `libs/indicators/src/classic/bollinger.ts:83:12` | `pl.col('mean')` |
| string | `upper` | `libs/indicators/src/classic/bollinger.ts:84:21` | `upperExpr.alias('upper')` |
| string | `lower` | `libs/indicators/src/classic/bollinger.ts:85:21` | `lowerExpr.alias('lower')` |
| string | `bandwidth` | `libs/indicators/src/classic/bollinger.ts:86:18` | `bwExpr.alias('bandwidth')` |
| string | `mean` | `libs/indicators/src/classic/bollinger.ts:89:42` | `calculated.getColumn('mean')` |
| string | `upper` | `libs/indicators/src/classic/bollinger.ts:90:41` | `calculated.getColumn('upper')` |
| string | `lower` | `libs/indicators/src/classic/bollinger.ts:91:41` | `calculated.getColumn('lower')` |
| string | `bandwidth` | `libs/indicators/src/classic/bollinger.ts:92:38` | `calculated.getColumn('bandwidth')` |
| number | `0.01` | `libs/indicators/src/classic/cyc.ts:82:44` | `volumeInShares ? 1.0 : 0.01` |
| number | `3` | `libs/indicators/src/classic/cyc.ts:185:10` | `pl .col(COL_HIGH) .add(pl.col(COL_LOW)) .add(pl.col(COL_CLOSE)) .div(3.0)` |
| number | `13` | `libs/indicators/src/classic/dual-ma.ts:19:46` | `params?.shortPeriod ?? 13` |
| number | `60` | `libs/indicators/src/classic/dual-ma.ts:20:44` | `params?.longPeriod ?? 60` |
| number | `9` | `libs/indicators/src/classic/kdj.ts:36:36` | `params?.period ?? 9` |
| number | `3` | `libs/indicators/src/classic/kdj.ts:37:44` | `params?.kSmoothing ?? 3` |
| number | `3` | `libs/indicators/src/classic/kdj.ts:38:44` | `params?.dSmoothing ?? 3` |
| string | `high` | `libs/indicators/src/classic/kdj.ts:51:21` | `pl.Series('high', high as any)` |
| string | `low` | `libs/indicators/src/classic/kdj.ts:52:20` | `pl.Series('low', low as any)` |
| string | `low` | `libs/indicators/src/classic/kdj.ts:55:23` | `pl.col('low')` |
| string | `high` | `libs/indicators/src/classic/kdj.ts:56:24` | `pl.col('high')` |
| number | `50` | `libs/indicators/src/classic/kdj.ts:60:18` | `pl.lit(50)` |
| string | `fk` | `libs/indicators/src/classic/kdj.ts:64:29` | `fastKExpr.alias('fk')` |
| string | `fk` | `libs/indicators/src/classic/kdj.ts:65:16` | `df .select(fastKExpr.alias('fk')) .getColumn('fk')` |
| string | `middle` | `libs/indicators/src/classic/keltner.ts:74:34` | `pl.Series('middle', middle as any)` |
| string | `atr` | `libs/indicators/src/classic/keltner.ts:75:31` | `pl.Series('atr', atrArr as any)` |
| string | `middle` | `libs/indicators/src/classic/keltner.ts:82:28` | `pl.col('middle')` |
| string | `atr` | `libs/indicators/src/classic/keltner.ts:82:49` | `pl.col('atr')` |
| string | `middle` | `libs/indicators/src/classic/keltner.ts:83:28` | `pl.col('middle')` |
| string | `atr` | `libs/indicators/src/classic/keltner.ts:83:49` | `pl.col('atr')` |
| string | `middle` | `libs/indicators/src/classic/keltner.ts:86:12` | `pl.col('middle')` |
| string | `upper` | `libs/indicators/src/classic/keltner.ts:87:21` | `upperExpr.alias('upper')` |
| string | `lower` | `libs/indicators/src/classic/keltner.ts:88:21` | `lowerExpr.alias('lower')` |
| string | `upper` | `libs/indicators/src/classic/keltner.ts:91:38` | `calculated.getColumn('upper')` |
| string | `lower` | `libs/indicators/src/classic/keltner.ts:92:38` | `calculated.getColumn('lower')` |
| string | `cys` | `libs/indicators/src/classic/market-breadth.ts:47:23` | `pl.Series('cys', validNumbers as any)` |
| number | `4` | `libs/indicators/src/classic/market-breadth.ts:50:66` | `(matchingCount / validCount).toFixed(4)` |
| string | `flag` | `libs/indicators/src/classic/market-breadth.ts:96:23` | `pl.Series('flag', numericFlags as any)` |
| number | `4` | `libs/indicators/src/classic/market-breadth.ts:99:66` | `(matchingCount / validCount).toFixed(4)` |
| string | `volume` | `libs/indicators/src/classic/obv.ts:43:23` | `pl.Series('volume', volumes as any)` |
| string | `volume` | `libs/indicators/src/classic/obv.ts:54:32` | `pl.col('volume')` |
| string | `obv` | `libs/indicators/src/classic/obv.ts:55:61` | `signedVolExpr.cumSum().alias('obv')` |
| string | `obv` | `libs/indicators/src/classic/obv.ts:57:39` | `calculated.getColumn('obv')` |
| number | `20` | `libs/indicators/src/classic/rpp.ts:22:20` | `window: number = 20` |
| string | `high` | `libs/indicators/src/classic/rpp.ts:45:21` | `pl.Series('high', highs as any)` |
| string | `low` | `libs/indicators/src/classic/rpp.ts:46:20` | `pl.Series('low', lows as any)` |
| string | `low` | `libs/indicators/src/classic/rpp.ts:50:25` | `pl.col('low')` |
| string | `high` | `libs/indicators/src/classic/rpp.ts:51:26` | `pl.col('high')` |
| number | `0.5` | `libs/indicators/src/classic/rpp.ts:57:23` | `pl.lit(0.5)` |
| string | `rpp` | `libs/indicators/src/classic/rpp.ts:59:46` | `rppExpr.alias('rpp')` |
| string | `rpp` | `libs/indicators/src/classic/rpp.ts:61:39` | `calculated.getColumn('rpp')` |
| number | `20` | `libs/indicators/src/classic/rpp.ts:76:20` | `window: number = 20` |
| number | `5` | `libs/indicators/src/classic/volume.ts:33:45` | `[5, 10, 20]` |
| number | `10` | `libs/indicators/src/classic/volume.ts:33:48` | `[5, 10, 20]` |
| number | `20` | `libs/indicators/src/classic/volume.ts:33:52` | `[5, 10, 20]` |
| string | `volume` | `libs/indicators/src/classic/volume.ts:47:23` | `pl.Series('volume', volumes as any)` |
| string | `volume` | `libs/indicators/src/classic/volume.ts:61:31` | `pl.col('volume')` |
| string | `volume` | `libs/indicators/src/classic/volume.ts:64:18` | `pl.col('volume')` |
| string | `volume` | `libs/indicators/src/classic/volume.ts:68:12` | `pl.col('volume')` |
| string | `vma5` | `libs/indicators/src/classic/volume.ts:69:12` | `pl.col('vma5')` |
| string | `vma10` | `libs/indicators/src/classic/volume.ts:70:12` | `pl.col('vma10')` |
| string | `vma20` | `libs/indicators/src/classic/volume.ts:71:12` | `pl.col('vma20')` |
| string | `ratio` | `libs/indicators/src/classic/volume.ts:72:21` | `ratioExpr.alias('ratio')` |
| string | `volume` | `libs/indicators/src/classic/volume.ts:76:39` | `calculated.getColumn('volume')` |
| string | `vma5` | `libs/indicators/src/classic/volume.ts:77:40` | `calculated.getColumn('vma5')` |
| string | `vma10` | `libs/indicators/src/classic/volume.ts:78:41` | `calculated.getColumn('vma10')` |
| string | `vma20` | `libs/indicators/src/classic/volume.ts:79:41` | `calculated.getColumn('vma20')` |
| string | `ratio` | `libs/indicators/src/classic/volume.ts:80:41` | `calculated.getColumn('ratio')` |
| number | `5` | `libs/indicators/src/classic/volume.ts:99:45` | `[5, 10, 20]` |
| number | `10` | `libs/indicators/src/classic/volume.ts:99:48` | `[5, 10, 20]` |
| number | `20` | `libs/indicators/src/classic/volume.ts:99:52` | `[5, 10, 20]` |
| string | `price` | `libs/indicators/src/classic/vpci.ts:71:29` | `pl.Series('price', prices as any)` |
| string | `volume` | `libs/indicators/src/classic/vpci.ts:72:29` | `pl.Series('volume', volumes as any)` |
| string | `price` | `libs/indicators/src/classic/vpci.ts:79:25` | `pl.col('price')` |
| string | `volume` | `libs/indicators/src/classic/vpci.ts:79:45` | `pl.col('volume')` |
| string | `pv` | `libs/indicators/src/classic/vpci.ts:80:47` | `pvExpr.alias('pv')` |
| string | `pv` | `libs/indicators/src/classic/vpci.ts:83:29` | `pl.col('pv')` |
| string | `volume` | `libs/indicators/src/classic/vpci.ts:84:28` | `pl.col('volume')` |
| string | `price` | `libs/indicators/src/classic/vpci.ts:85:27` | `pl.col('price')` |
| string | `pv` | `libs/indicators/src/classic/vpci.ts:92:28` | `pl.col('pv')` |
| string | `volume` | `libs/indicators/src/classic/vpci.ts:93:27` | `pl.col('volume')` |
| string | `price` | `libs/indicators/src/classic/vpci.ts:94:26` | `pl.col('price')` |
| string | `volume` | `libs/indicators/src/classic/vpci.ts:121:27` | `pl.col('volume')` |
| string | `volume` | `libs/indicators/src/classic/vpci.ts:122:26` | `pl.col('volume')` |
| string | `vpc` | `libs/indicators/src/classic/vpci.ts:133:19` | `vpcExpr.alias('vpc')` |
| string | `vpr` | `libs/indicators/src/classic/vpci.ts:134:19` | `vprExpr.alias('vpr')` |
| string | `vpci` | `libs/indicators/src/classic/vpci.ts:135:20` | `vpciExpr.alias('vpci')` |
| string | `vpci` | `libs/indicators/src/classic/vpci.ts:139:29` | `pl.col('vpci')` |
| string | `signalLine` | `libs/indicators/src/classic/vpci.ts:140:53` | `signalExpr.alias('signalLine')` |
| string | `vpc` | `libs/indicators/src/classic/vpci.ts:142:35` | `stage2.getColumn('vpc')` |
| string | `vpr` | `libs/indicators/src/classic/vpci.ts:143:35` | `stage2.getColumn('vpr')` |
| string | `vpci` | `libs/indicators/src/classic/vpci.ts:144:36` | `stage2.getColumn('vpci')` |
| string | `signalLine` | `libs/indicators/src/classic/vpci.ts:145:38` | `stage2.getColumn('signalLine')` |
| number | `10` | `libs/indicators/src/fibonacci/fibonacci.ts:23:20` | `10 ** precision` |
| number | `1000000` | `libs/indicators/src/fibonacci/fibonacci.ts:26:29` | `value * 1e6` |
| number | `1000000` | `libs/indicators/src/fibonacci/fibonacci.ts:26:36` | `Math.round(value * 1e6) / 1e6` |
| string | `high` | `libs/indicators/src/fibonacci/fibonacci.ts:74:21` | `pl.Series('high', highs as any)` |
| string | `low` | `libs/indicators/src/fibonacci/fibonacci.ts:75:20` | `pl.Series('low', lows as any)` |
| string | `high` | `libs/indicators/src/fibonacci/fibonacci.ts:79:28` | `pl.col('high')` |
| string | `low` | `libs/indicators/src/fibonacci/fibonacci.ts:80:27` | `pl.col('low')` |
| string | `rHigh` | `libs/indicators/src/fibonacci/fibonacci.ts:93:21` | `rHighExpr.alias('rHigh')` |
| string | `rLow` | `libs/indicators/src/fibonacci/fibonacci.ts:94:20` | `rLowExpr.alias('rLow')` |
| string | `diff` | `libs/indicators/src/fibonacci/fibonacci.ts:95:20` | `diffExpr.alias('diff')` |
| string | `ratio` | `libs/indicators/src/fibonacci/fibonacci.ts:96:21` | `ratioExpr.alias('ratio')` |
| string | `rHigh` | `libs/indicators/src/fibonacci/fibonacci.ts:112:38` | `computedDf.getColumn('rHigh')` |
| string | `rLow` | `libs/indicators/src/fibonacci/fibonacci.ts:113:37` | `computedDf.getColumn('rLow')` |
| string | `diff` | `libs/indicators/src/fibonacci/fibonacci.ts:114:37` | `computedDf.getColumn('diff')` |
| string | `ratio` | `libs/indicators/src/fibonacci/fibonacci.ts:115:38` | `computedDf.getColumn('ratio')` |
| string | `high` | `libs/indicators/src/fibonacci/fibonacci.ts:186:21` | `pl.Series('high', trailingHigh as any)` |
| string | `low` | `libs/indicators/src/fibonacci/fibonacci.ts:187:20` | `pl.Series('low', trailingLow as any)` |
| string | `high` | `libs/indicators/src/fibonacci/fibonacci.ts:190:29` | `df.getColumn('high')` |
| string | `low` | `libs/indicators/src/fibonacci/fibonacci.ts:191:28` | `df.getColumn('low')` |
| string | `up` | `libs/indicators/src/fibonacci/fibonacci.ts:261:21` | `direction !== 'up'` |
| string | `down` | `libs/indicators/src/fibonacci/fibonacci.ts:261:43` | `direction !== 'down'` |
| string | `up` | `libs/indicators/src/fibonacci/fibonacci.ts:278:21` | `direction === 'up'` |
| number | `3` | `libs/indicators/src/fibonacci/fibonacci.ts:281:35` | `ratio.toFixed(3)` |
| number | `3` | `libs/indicators/src/fibonacci/fibonacci.ts:289:35` | `ratio.toFixed(3)` |
| number | `3` | `libs/indicators/src/fibonacci/fibonacci.ts:297:35` | `ratio.toFixed(3)` |
| number | `3` | `libs/indicators/src/fibonacci/fibonacci.ts:305:35` | `ratio.toFixed(3)` |
| string | `up` | `libs/indicators/src/fibonacci/fibonacci.ts:343:21` | `direction === 'up'` |
| number | `4` | `libs/indicators/src/fibonacci/fibonacci.ts:349:43` | `options?.precision ?? 4` |
| number | `10` | `libs/indicators/src/fibonacci/fibonacci.ts:351:27` | `10 ** precision` |
| number | `10` | `libs/indicators/src/fibonacci/fibonacci.ts:351:46` | `10 ** precision` |
| number | `0.65` | `libs/indicators/src/force/chan-slope.ts:66:47` | `velocityRatio < 0.65` |
| string | `pc` | `libs/indicators/src/force/chan-slope.ts:97:9` | `pl .Series( 'pc', units.map((u) => u.priceChange), )` |
| string | `bc` | `libs/indicators/src/force/chan-slope.ts:103:9` | `pl .Series( 'bc', units.map((u) => Math.max(1, u.barCount)), )` |
| string | `pc` | `libs/indicators/src/force/chan-slope.ts:110:16` | `df .getColumn('pc')` |
| string | `bc` | `libs/indicators/src/force/chan-slope.ts:111:23` | `df.getColumn('bc')` |
| string | `pc` | `libs/indicators/src/force/chan-slope.ts:114:16` | `df .getColumn('pc')` |
| string | `bc` | `libs/indicators/src/force/chan-slope.ts:116:23` | `df.getColumn('bc')` |
| number | `0.65` | `libs/indicators/src/force/chan-slope.ts:143:39` | `vRatio < 0.65` |
| string | `up` | `libs/indicators/src/force/force.ts:35:34` | `unit.trend.toLowerCase() === 'up'` |
| string | `up` | `libs/indicators/src/force/force.ts:48:34` | `direction === 'up'` |
| string | `up` | `libs/indicators/src/force/force.ts:101:44` | `directions[unitIndex] === 'up'` |
| number | `5` | `libs/indicators/src/force/kiss-states.ts:39:45` | `options?.fastPeriod ?? 5` |
| number | `20` | `libs/indicators/src/force/kiss-states.ts:40:45` | `options?.slowPeriod ?? 20` |
| number | `10` | `libs/indicators/src/force/kiss-states.ts:41:45` | `options?.windowSize ?? 10` |
| number | `0.003` | `libs/indicators/src/force/kiss-states.ts:69:59` | `options?.wetRatioThreshold ?? 0.003` |
| number | `0.006` | `libs/indicators/src/force/kiss-states.ts:70:65` | `options?.flyingRatioThreshold ?? 0.006` |
| number | `0.5` | `libs/indicators/src/force/kiss-states.ts:80:41` | `fastCol.add(slowCol).mul(0.5)` |
| number | `1e-12` | `libs/indicators/src/force/kiss-states.ts:83:25` | `mean.abs().gt(1e-12)` |
| number | `1e-12` | `libs/indicators/src/force/kiss-states.ts:88:28` | `slowCol.abs().gt(1e-12)` |
| number | `5` | `libs/indicators/src/force/kiss-states.ts:112:17` | `windowSize: 5` |
| string | `WET` | `libs/indicators/src/force/kiss-states.ts:132:18` | `pl.lit('WET')` |
| string | `LIP` | `libs/indicators/src/force/kiss-states.ts:134:18` | `pl.lit('LIP')` |
| string | `FLYING` | `libs/indicators/src/force/kiss-states.ts:136:18` | `pl.lit('FLYING')` |
| string | `NONE` | `libs/indicators/src/force/kiss-states.ts:137:23` | `pl.lit('NONE')` |
| string | `fast` | `libs/indicators/src/force/kiss-states.ts:140:19` | `fastCol.alias('fast')` |
| string | `slow` | `libs/indicators/src/force/kiss-states.ts:141:19` | `slowCol.alias('slow')` |
| string | `diff` | `libs/indicators/src/force/kiss-states.ts:142:16` | `diff.alias('diff')` |
| string | `diffRatio` | `libs/indicators/src/force/kiss-states.ts:143:21` | `diffRatio.alias('diffRatio')` |
| string | `mei` | `libs/indicators/src/force/kiss-states.ts:144:15` | `mei.alias('mei')` |
| string | `kissType` | `libs/indicators/src/force/kiss-states.ts:145:23` | `kissTypeCol.alias('kissType')` |
| string | `fast` | `libs/indicators/src/force/kiss-states.ts:150:16` | `computedDf .getColumn('fast')` |
| string | `slow` | `libs/indicators/src/force/kiss-states.ts:154:16` | `computedDf .getColumn('slow')` |
| string | `mei` | `libs/indicators/src/force/kiss-states.ts:158:16` | `computedDf .getColumn('mei')` |
| string | `kissType` | `libs/indicators/src/force/kiss-states.ts:162:16` | `computedDf .getColumn('kissType')` |
| number | `20` | `libs/indicators/src/force/kiss-states.ts:182:45` | `options?.slowPeriod ?? 20` |
| number | `0.2` | `libs/indicators/src/force/zhongshu-oscillation.ts:31:14` | `zoi <= 0.2` |
| number | `0.8` | `libs/indicators/src/force/zhongshu-oscillation.ts:32:13` | `zoi < 0.8` |
| number | `0.5` | `libs/indicators/src/force/zhongshu-oscillation.ts:60:42` | `new Array(closes.length).fill(0.5)` |
| string | `NEUTRAL_CORE` | `libs/indicators/src/force/zhongshu-oscillation.ts:61:43` | `new Array(closes.length).fill('NEUTRAL_CORE')` |
| number | `0.5` | `libs/indicators/src/force/zhongshu-oscillation.ts:88:12` | `zoi: 0.5` |
| string | `NEUTRAL_CORE` | `libs/indicators/src/force/zhongshu-oscillation.ts:89:13` | `zone: 'NEUTRAL_CORE'` |
| string | `insufficient_bars` | `libs/indicators/src/integrity/bar-series-integrity.ts:51:33` | `reason: 'insufficient_bars'` |
| string | `contains_null_or_nan` | `libs/indicators/src/integrity/bar-series-integrity.ts:117:33` | `reason: 'contains_null_or_nan'` |
| string | `timestamp_reversed` | `libs/indicators/src/integrity/bar-series-integrity.ts:122:33` | `reason: 'timestamp_reversed'` |
| string | `invalid_price` | `libs/indicators/src/integrity/bar-series-integrity.ts:127:33` | `reason: 'invalid_price'` |
| number | `3` | `libs/indicators/src/integrity/bar-series-integrity.ts:130:36` | `row[3]` |
| string | `price_boundary_violation` | `libs/indicators/src/integrity/bar-series-integrity.ts:132:33` | `reason: 'price_boundary_violation'` |
| string | `computeRollingCorrSeries` | `libs/indicators/src/time-series/rolling-corr.ts:16:29` | `assertValidWindow(window, 'computeRollingCorrSeries')` |
| string | `computeRollingCorrSeries` | `libs/indicators/src/time-series/rolling-corr.ts:20:5` | `assertMatchingLengths( seriesX.length, seriesY.length, 'computeRollingCorrSeries', )` |
| string | `computeRollingCorrObservation` | `libs/indicators/src/time-series/rolling-corr.ts:95:29` | `assertValidWindow(window, 'computeRollingCorrObservation')` |
| string | `computeRollingCorrObservation` | `libs/indicators/src/time-series/rolling-corr.ts:99:5` | `assertMatchingLengths( seriesX.length, seriesY.length, 'computeRollingCorrObservation', )` |
| string | `computeRollingStdSeries` | `libs/indicators/src/time-series/rolling-std.ts:26:29` | `assertValidWindow(window, 'computeRollingStdSeries')` |
| string | `computeRollingStdSeries` | `libs/indicators/src/time-series/rolling-std.ts:27:44` | `validateDdof(options?.ddof, 'computeRollingStdSeries')` |
| string | `computeRollingStdObservation` | `libs/indicators/src/time-series/rolling-std.ts:72:29` | `assertValidWindow(window, 'computeRollingStdObservation')` |
| string | `computeRollingStdObservation` | `libs/indicators/src/time-series/rolling-std.ts:73:44` | `validateDdof(options?.ddof, 'computeRollingStdObservation')` |
| string | `computeDecayLinearSeries` | `libs/indicators/src/time-series/ts-decay-linear.ts:15:29` | `assertValidWindow(window, 'computeDecayLinearSeries')` |
| string | `computeDecayLinearObservation` | `libs/indicators/src/time-series/ts-decay-linear.ts:56:29` | `assertValidWindow(window, 'computeDecayLinearObservation')` |
| string | `computeTsDeltaSeries` | `libs/indicators/src/time-series/ts-delta-delay.ts:15:29` | `assertValidPeriod(period, 'computeTsDeltaSeries')` |
| string | `ignore` | `libs/indicators/src/time-series/ts-delta-delay.ts:27:32` | `s.diff(period, 'ignore')` |
| string | `computeTsDeltaObservation` | `libs/indicators/src/time-series/ts-delta-delay.ts:49:29` | `assertValidPeriod(period, 'computeTsDeltaObservation')` |
| string | `computeTsDelaySeries` | `libs/indicators/src/time-series/ts-delta-delay.ts:70:29` | `assertValidPeriod(period, 'computeTsDelaySeries')` |
| string | `computeTsDelayObservation` | `libs/indicators/src/time-series/ts-delta-delay.ts:104:29` | `assertValidPeriod(period, 'computeTsDelayObservation')` |
| string | `computeTsArgMaxSeries` | `libs/indicators/src/time-series/ts-extreme.ts:86:53` | `computeExtremeSeries(series, window, true, 'computeTsArgMaxSeries')` |
| string | `computeTsArgMaxObservation` | `libs/indicators/src/time-series/ts-extreme.ts:100:5` | `computeExtremeObservation( series, window, true, 'computeTsArgMaxObservation', )` |
| string | `computeTsArgMinSeries` | `libs/indicators/src/time-series/ts-extreme.ts:112:54` | `computeExtremeSeries(series, window, false, 'computeTsArgMinSeries')` |
| string | `computeTsArgMinObservation` | `libs/indicators/src/time-series/ts-extreme.ts:126:5` | `computeExtremeObservation( series, window, false, 'computeTsArgMinObservation', )` |
| string | `computeTsRankSeries` | `libs/indicators/src/time-series/ts-rank.ts:19:29` | `assertValidWindow(window, 'computeTsRankSeries')` |
| number | `0.5` | `libs/indicators/src/time-series/ts-rank.ts:36:60` | `normalize ? 0.5 : 1` |
| string | `val` | `libs/indicators/src/time-series/ts-rank.ts:40:23` | `pl.Series('val', series as any)` |
| string | `val` | `libs/indicators/src/time-series/ts-rank.ts:47:24` | `pl.col('val')` |
| string | `val` | `libs/indicators/src/time-series/ts-rank.ts:50:29` | `pl.col('val')` |
| string | `val` | `libs/indicators/src/time-series/ts-rank.ts:56:29` | `pl.col('val')` |
| string | `tsRank` | `libs/indicators/src/time-series/ts-rank.ts:69:48` | `finalExpr.alias('tsRank')` |
| string | `tsRank` | `libs/indicators/src/time-series/ts-rank.ts:70:42` | `calculated.getColumn('tsRank')` |
| string | `computeTsRankObservation` | `libs/indicators/src/time-series/ts-rank.ts:87:29` | `assertValidWindow(window, 'computeTsRankObservation')` |
| number | `0.5` | `libs/indicators/src/time-series/ts-rank.ts:99:24` | `normalize ? 0.5 : 1` |
| string | `trailing` | `libs/indicators/src/time-series/ts-rank.ts:102:23` | `pl.Series('trailing', trailing as any)` |
| string | `complete` | `libs/market-data/src/k-strategy-bar-mapper.ts:188:11` | `type: 'complete'` |
| string | `ef` | `libs/market-data/src/market-data-pipeline.ts:165:54` | `source === 'ef'` |
| string | `tdx` | `libs/market-data/src/market-data-pipeline.ts:166:47` | `source === 'tdx'` |
| string | `qmt` | `libs/market-data/src/market-data-pipeline.ts:167:47` | `source === 'qmt'` |
| number | `9` | `libs/market-data/src/panel/mysql-panel-data.adapter.ts:459:13` | `row[9]` |
| number | `3` | `libs/market-data/src/panel/mysql-panel-data.adapter.ts:467:35` | `row[3]` |
| number | `4` | `libs/market-data/src/panel/mysql-panel-data.adapter.ts:468:35` | `row[4]` |
| number | `5` | `libs/market-data/src/panel/mysql-panel-data.adapter.ts:469:34` | `row[5]` |
| number | `6` | `libs/market-data/src/panel/mysql-panel-data.adapter.ts:470:36` | `row[6]` |
| number | `7` | `libs/market-data/src/panel/mysql-panel-data.adapter.ts:471:40` | `row[7]` |
| number | `8` | `libs/market-data/src/panel/mysql-panel-data.adapter.ts:472:40` | `row[8]` |
| number | `3` | `libs/market-data/src/panel/mysql-panel-data.adapter.ts:689:125` | `row[3]` |
| string | `tradableMask.minListedTradingDays` | `libs/market-data/src/panel/panel-feature.engine.ts:978:5` | `assertNonNegativeInt( minListedTradingDays, 'tradableMask.minListedTradingDays', )` |
| string | `tradableMask.avgAmountWindow` | `libs/market-data/src/panel/panel-feature.engine.ts:980:38` | `assertPositiveInt(avgAmountWindow, 'tradableMask.avgAmountWindow')` |
| string | `tradableMask.minAvgAmount` | `libs/market-data/src/panel/panel-feature.engine.ts:981:41` | `assertNonNegativeNumber(minAvgAmount, 'tradableMask.minAvgAmount')` |
| string | `tradableMask.maxSecuritiesPerTrack` | `libs/market-data/src/panel/panel-feature.engine.ts:984:5` | `assertPositiveInt( maxSecuritiesPerTrack, 'tradableMask.maxSecuritiesPerTrack', )` |
| number | `64` | `libs/market-data/src/projection/strategy-series-imputer.ts:87:40` | `IMputer_COMPACT_HEAD_THRESHOLD = 64` |
| string | `volume` | `libs/market-data/src/projection/strategy-series-imputer.ts:239:11` | `imputeQuantity( bars, start, 'volume', bar.volume, volumeAnchors, offset, isSuspended, )` |
| string | `amount` | `libs/market-data/src/projection/strategy-series-imputer.ts:248:11` | `imputeQuantity( bars, start, 'amount', bar.amount, amountAnchors, offset, isSuspended, )` |
| string | `observed` | `libs/market-data/src/projection/strategy-series-imputer.ts:270:61` | `resolution: 'observed'` |
| string | `backfilled` | `libs/market-data/src/projection/strategy-series-imputer.ts:283:19` | `resolution: 'backfilled'` |
| string | `forwardFilled` | `libs/market-data/src/projection/strategy-series-imputer.ts:297:19` | `resolution: 'forwardFilled'` |
| string | `unavailable` | `libs/market-data/src/projection/strategy-series-imputer.ts:303:17` | `resolution: 'unavailable'` |
| string | `unavailable` | `libs/market-data/src/projection/strategy-series-imputer.ts:314:19` | `resolution: 'unavailable'` |
| string | `observed` | `libs/market-data/src/projection/strategy-series-imputer.ts:318:59` | `resolution: 'observed'` |
| string | `observed` | `libs/market-data/src/projection/strategy-series-imputer.ts:334:61` | `resolution: 'observed'` |
| string | `backfilled` | `libs/market-data/src/projection/strategy-series-imputer.ts:341:19` | `resolution: 'backfilled'` |
| string | `forwardFilled` | `libs/market-data/src/projection/strategy-series-imputer.ts:349:19` | `resolution: 'forwardFilled'` |
| string | `unavailable` | `libs/market-data/src/projection/strategy-series-imputer.ts:352:60` | `resolution: 'unavailable'` |
| string | `observed` | `libs/market-data/src/projection/strategy-series-imputer.ts:363:61` | `resolution: 'observed'` |
| string | `forwardFilled` | `libs/market-data/src/projection/strategy-series-imputer.ts:369:19` | `resolution: 'forwardFilled'` |
| string | `unavailable` | `libs/market-data/src/projection/strategy-series-imputer.ts:375:17` | `resolution: 'unavailable'` |
| string | `observed` | `libs/market-data/src/projection/strategy-series-imputer.ts:388:61` | `resolution: 'observed'` |
| string | `forwardFilled` | `libs/market-data/src/projection/strategy-series-imputer.ts:394:19` | `resolution: 'forwardFilled'` |
| string | `unavailable` | `libs/market-data/src/projection/strategy-series-imputer.ts:397:60` | `resolution: 'unavailable'` |
| string | `AMBIGUOUS` | `libs/market-data/src/security-identity-map.ts:100:31` | `existingCanonicalId !== 'AMBIGUOUS'` |
| string | `AMBIGUOUS` | `libs/market-data/src/security-identity-map.ts:103:45` | `this.idByCanonicalCode.set(canonical, 'AMBIGUOUS')` |
| string | `AMBIGUOUS` | `libs/market-data/src/security-identity-map.ts:154:25` | `byCanonical === 'AMBIGUOUS'` |
| string | `, ` | `libs/market-data/src/vendor-import/etf-daily-import.ts:461:114` | `violations.join(', ')` |
| string | `likely post-cutoff ex-dividend in QMT front_ratio; refresh or re-export Parquet` | `libs/market-data/src/vendor-import/etf-daily-import.ts:1029:13` | ``Constant price ratio shift detected for ${canonicalCode} ` + `(meanRatio=${meanRatio.toFixed(ETF_PR` |
| number | `3` | `libs/pacore/src/internal/fair-value-gap.ts:11:25` | `klines.length < 3` |
| string | `up` | `libs/pacore/src/internal/gap-projections.ts:45:20` | `direction: 'up'` |
| number | `2.5` | `libs/pacore/src/internal/gap-projections.ts:52:31` | `2.5 * baseHeight` |
| number | `4` | `libs/pacore/src/internal/gap-projections.ts:53:31` | `4.0 * baseHeight` |
| string | `down` | `libs/pacore/src/internal/gap-projections.ts:60:20` | `direction: 'down'` |
| number | `2.5` | `libs/pacore/src/internal/gap-projections.ts:67:34` | `2.5 * baseHeight` |
| number | `4` | `libs/pacore/src/internal/gap-projections.ts:68:34` | `4.0 * baseHeight` |
| number | `4` | `libs/pacore/src/internal/neckline-projections.ts:21:43` | `options.minBarSpan ?? 4` |
| number | `0.05` | `libs/pacore/src/internal/neckline-projections.ts:27:63` | `options.maxTroughDifferenceRatio ?? 0.05` |
| number | `0.01` | `libs/pacore/src/internal/neckline-projections.ts:28:61` | `options.minPatternHeightRatio ?? 0.01` |
| number | `120` | `libs/pacore/src/internal/neckline-projections.ts:29:43` | `options.maxBarSpan ?? 120` |
| number | `3` | `libs/pacore/src/internal/neckline-projections.ts:33:25` | `pivots.length < 3` |
| number | `3` | `libs/pacore/src/internal/neckline-projections.ts:40:42` | `pivots.length - 3` |
| string | `low` | `libs/pacore/src/internal/neckline-projections.ts:49:23` | `p1.type === 'low'` |
| string | `high` | `libs/pacore/src/internal/neckline-projections.ts:49:44` | `p2.type === 'high'` |
| string | `low` | `libs/pacore/src/internal/neckline-projections.ts:49:66` | `p3.type === 'low'` |
| string | `up` | `libs/pacore/src/internal/neckline-projections.ts:63:13` | `this.buildProjection( bars, NecklinePatternType.DoubleBottom, 'up', [p1, p2, p3], p2.price, extremum` |
| string | `high` | `libs/pacore/src/internal/neckline-projections.ts:74:23` | `p1.type === 'high'` |
| string | `low` | `libs/pacore/src/internal/neckline-projections.ts:74:45` | `p2.type === 'low'` |
| string | `high` | `libs/pacore/src/internal/neckline-projections.ts:74:66` | `p3.type === 'high'` |
| string | `down` | `libs/pacore/src/internal/neckline-projections.ts:88:13` | `this.buildProjection( bars, NecklinePatternType.DoubleTop, 'down', [p1, p2, p3], p2.price, extremumP` |
| number | `5` | `libs/pacore/src/internal/neckline-projections.ts:100:42` | `pivots.length - 5` |
| number | `3` | `libs/pacore/src/internal/neckline-projections.ts:104:29` | `i + 3` |
| number | `4` | `libs/pacore/src/internal/neckline-projections.ts:105:29` | `i + 4` |
| string | `low` | `libs/pacore/src/internal/neckline-projections.ts:112:21` | `p1.type === 'low'` |
| string | `high` | `libs/pacore/src/internal/neckline-projections.ts:113:21` | `p2.type === 'high'` |
| string | `low` | `libs/pacore/src/internal/neckline-projections.ts:114:21` | `p3.type === 'low'` |
| string | `high` | `libs/pacore/src/internal/neckline-projections.ts:115:21` | `p4.type === 'high'` |
| string | `low` | `libs/pacore/src/internal/neckline-projections.ts:116:21` | `p5.type === 'low'` |
| string | `up` | `libs/pacore/src/internal/neckline-projections.ts:127:13` | `this.buildProjection( bars, NecklinePatternType.HeadAndShouldersBottom, 'up', [p1, p2, p3, p4, p5], ` |
| string | `high` | `libs/pacore/src/internal/neckline-projections.ts:139:21` | `p1.type === 'high'` |
| string | `low` | `libs/pacore/src/internal/neckline-projections.ts:140:21` | `p2.type === 'low'` |
| string | `high` | `libs/pacore/src/internal/neckline-projections.ts:141:21` | `p3.type === 'high'` |
| string | `low` | `libs/pacore/src/internal/neckline-projections.ts:142:21` | `p4.type === 'low'` |
| string | `high` | `libs/pacore/src/internal/neckline-projections.ts:143:21` | `p5.type === 'high'` |
| string | `down` | `libs/pacore/src/internal/neckline-projections.ts:154:13` | `this.buildProjection( bars, NecklinePatternType.HeadAndShouldersTop, 'down', [p1, p2, p3, p4, p5], n` |
| string | `high` | `libs/pacore/src/internal/neckline-projections.ts:195:17` | `type: 'high'` |
| string | `low` | `libs/pacore/src/internal/neckline-projections.ts:202:17` | `type: 'low'` |
| string | `high` | `libs/pacore/src/internal/neckline-projections.ts:217:23` | `p.type === 'high'` |
| string | `low` | `libs/pacore/src/internal/neckline-projections.ts:218:23` | `p.type === 'low'` |
| string | `up` | `libs/pacore/src/internal/neckline-projections.ts:250:23` | `direction === 'up'` |
| string | `up` | `libs/pacore/src/internal/neckline-projections.ts:254:23` | `direction === 'up'` |
| number | `1.618` | `libs/pacore/src/internal/neckline-projections.ts:255:29` | `1.618 * baseHeight` |
| number | `1.618` | `libs/pacore/src/internal/neckline-projections.ts:256:29` | `1.618 * baseHeight` |
| string | `up` | `libs/pacore/src/internal/neckline-projections.ts:258:23` | `direction === 'up'` |
| number | `0.005` | `libs/pacore/src/internal/neckline-projections.ts:264:45` | `necklinePrice * 0.005` |
| number | `0.1` | `libs/pacore/src/internal/neckline-projections.ts:264:65` | `baseHeight * 0.1` |
| string | `up` | `libs/pacore/src/internal/neckline-projections.ts:279:27` | `direction === 'up'` |
| string | `up` | `libs/pacore/src/internal/neckline-projections.ts:308:26` | `direction === 'up'` |
| string | `down` | `libs/pacore/src/internal/neckline-projections.ts:309:26` | `direction === 'down'` |
| string | `up` | `libs/pacore/src/internal/neckline-projections.ts:316:27` | `direction === 'up'` |
| number | `0.5` | `libs/pacore/src/internal/neckline-projections.ts:330:41` | `0.5 * baseHeight` |
| number | `0.5` | `libs/pacore/src/internal/neckline-projections.ts:349:41` | `0.5 * baseHeight` |
| string | `up` | `libs/pacore/src/internal/neckline-projections.ts:357:26` | `direction === 'up'` |
| string | `down` | `libs/pacore/src/internal/neckline-projections.ts:358:26` | `direction === 'down'` |
| string | `up` | `libs/pacore/src/internal/neckline-projections.ts:362:26` | `direction === 'up'` |
| string | `down` | `libs/pacore/src/internal/neckline-projections.ts:363:26` | `direction === 'down'` |
| number | `0.5` | `libs/pacore/src/internal/pin-bar.ts:15:51` | `options?.minWickRatio ?? 0.5` |
| number | `0.33` | `libs/pacore/src/internal/pin-bar.ts:16:51` | `options?.maxBodyRatio ?? 0.33` |
| number | `0.5` | `libs/pacore/src/internal/pin-bar.ts:36:45` | `totalRange * 0.5` |
| number | `0.5` | `libs/pacore/src/internal/pin-bar.ts:53:45` | `totalRange * 0.5` |
| string | `ALPHA` | `libs/portfolio-engine/src/adapter/cross-sectional-plugin.ts:73:29` | `intent.source !== 'ALPHA'` |
| string | `insufficient_history` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:275:23` | `this.onSkip?.('insufficient_history', securityCode)` |
| string | `NEUTRAL` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:277:24` | `action: 'NEUTRAL'` |
| string | `insufficient_history` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:277:43` | `reason: 'insufficient_history'` |
| string | `insufficient_history` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:282:23` | `this.onSkip?.('insufficient_history', securityCode)` |
| string | `NEUTRAL` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:284:24` | `action: 'NEUTRAL'` |
| string | `insufficient_history` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:284:43` | `reason: 'insufficient_history'` |
| string | `missing_context` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:310:25` | `this.onSkip?.('missing_context', securityCode)` |
| string | `NEUTRAL` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:312:26` | `action: 'NEUTRAL'` |
| string | `missing_context` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:312:45` | `reason: 'missing_context'` |
| string | `SIGNAL_EMITTED` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:319:27` | `decision.status !== 'SIGNAL_EMITTED'` |
| string | `BUY` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:320:28` | `decision.action !== 'BUY'` |
| string | `SELL` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:320:57` | `decision.action !== 'SELL'` |
| string | `NEUTRAL` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:323:17` | `action: 'NEUTRAL'` |
| string | `BUY` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:328:39` | `decision.action === 'BUY'` |
| string | `BUY` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:394:19` | `action: 'BUY'` |
| string | `BUY` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:411:30` | `decision.action === 'BUY'` |
| string | `TECHNICAL` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:492:17` | `category: 'TECHNICAL'` |
| string | `1.0.0` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:493:16` | `version: '1.0.0'` |
| string | `Internal entry anchor wrapper adapter` | `libs/portfolio-engine/src/adapter/decision-flow-alpha.plugin.ts:494:20` | `description: 'Internal entry anchor wrapper adapter'` |
| string | `BAR_CLOSE_5M` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:50:10` | `case 'BAR_CLOSE_5M': return 5;` |
| number | `5` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:51:14` | `return 5;` |
| string | `BAR_CLOSE_30M` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:52:10` | `case 'BAR_CLOSE_30M': return 30;` |
| number | `30` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:53:14` | `return 30;` |
| string | `MARKET_OPEN_0930` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:54:10` | `case 'MARKET_OPEN_0930':` |
| string | `EOD_SENTINEL_1430` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:55:10` | `case 'EOD_SENTINEL_1430':` |
| string | `EOD_SENTINEL_1450` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:56:10` | `case 'EOD_SENTINEL_1450':` |
| string | `MARKET_CLOSE_1500` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:57:10` | `case 'MARKET_CLOSE_1500': return 1440;` |
| number | `1440` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:58:14` | `return 1440;` |
| string | `defaultEffectiveTime` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:390:53` | `assertValidDate(options.defaultEffectiveTime, 'defaultEffectiveTime')` |
| string | `slice.effectiveTime` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:432:42` | `assertValidDate(slice.effectiveTime, 'slice.effectiveTime')` |
| string | `BUY` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:476:26` | `opinion.action !== 'BUY'` |
| string | `SELL` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:477:26` | `opinion.action !== 'SELL'` |
| string | `NEUTRAL` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:478:26` | `opinion.action !== 'NEUTRAL'` |
| string | `RISK_CUT` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:485:40` | `signalIntent === 'RISK_CUT'` |
| string | `ENTRY` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:487:28` | `signalIntent === 'ENTRY'` |
| string | `SELL` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:487:58` | `opinion.action === 'SELL'` |
| string | `EXIT` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:492:28` | `signalIntent === 'EXIT'` |
| string | `BUY` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:492:57` | `opinion.action === 'BUY'` |
| string | `options.effectiveTime` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:502:52` | `assertValidDate(options.effectiveTime, 'options.effectiveTime')` |
| string | `SELL` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:523:41` | `opinion.action === 'SELL'` |
| string | `BUY` | `libs/portfolio-engine/src/adapter/time-series-plugin.adapter.ts:525:35` | `opinion.action === 'BUY'` |
| string | `pluginId` | `libs/portfolio-engine/src/blackboard/tick-blackboard.ts:126:30` | `assertValidKeyId(pluginId, 'pluginId')` |
| string | `bigint` | `libs/portfolio-engine/src/checkpoint/engine-state-checkpoint.ts:126:24` | `typeof val === 'bigint'` |
| string | `bigint` | `libs/portfolio-engine/src/checkpoint/engine-state-checkpoint.ts:217:10` | `case 'bigint': return { [TAGGED_TYPE_FIELD]: CHECKPOINT_TAG.BIGINT, value: (value as Li).toString(CH` |
| string | `symbol` | `libs/portfolio-engine/src/checkpoint/engine-state-checkpoint.ts:224:10` | `case 'symbol': failCheckpoint(`${path} contains unsupported value type ${typeof value}`);` |
| string | `group` | `libs/portfolio-engine/src/engine/golden.ts:237:24` | `event.kind === 'group'` |
| string | `complete` | `libs/portfolio-engine/src/engine/manifest-panel-runner.ts:541:15` | `type: 'complete'` |
| string | `complete` | `libs/portfolio-engine/src/engine/signal-group-session.ts:114:11` | `type: 'complete'` |
| string | `plugin.exit.systemic_crunch_surveillance` | `libs/portfolio-engine/src/engine/signal-group-session.ts:194:11` | `id: 'plugin.exit.systemic_crunch_surveillance'` |
| string | `SHARED_POOL` | `libs/portfolio-engine/src/engine/signal-group-session.ts:201:23` | `cashPoolMode: 'SHARED_POOL'` |
| string | `same_bar_close` | `libs/portfolio-engine/src/engine/signal-group-session.ts:206:22` | `executionMode: 'same_bar_close'` |
| string | `plugin.signal-group.feed` | `libs/portfolio-engine/src/engine/signal-group-session.ts:215:11` | `id: 'plugin.signal-group.feed'` |
| string | `same_bar_close` | `libs/portfolio-engine/src/engine/signal-group-session.ts:231:22` | `executionMode: 'same_bar_close'` |
| string | `INVALID_PRICE` | `libs/portfolio-engine/src/engine/signal-group-session.ts:279:17` | `reason: 'INVALID_PRICE'` |
| string | `triggerPrice ≤ 0` | `libs/portfolio-engine/src/engine/signal-group-session.ts:280:17` | `detail: 'triggerPrice ≤ 0'` |
| string | `BAR_CLOSE_30M` | `libs/portfolio-engine/src/engine/signal-group-session.ts:289:21` | `tickKind: 'BAR_CLOSE_30M'` |
| string | `OPENED` | `libs/portfolio-engine/src/engine/signal-group-session.ts:355:39` | `positionView.lifecycleState !== 'OPENED'` |
| string | `EOD_SENTINEL_1450` | `libs/portfolio-engine/src/engine/signal-group-session.ts:363:17` | `tickKind: 'EOD_SENTINEL_1450'` |
| string | `ALPHA` | `libs/portfolio-engine/src/engine/signal-group-session.ts:444:17` | `source: 'ALPHA'` |
| string | `EVENT` | `libs/portfolio-engine/src/engine/signal-group-session.ts:445:15` | `mode: 'EVENT'` |
| string | `BAR_CLOSE_30M` | `libs/portfolio-engine/src/engine/signal-group-session.ts:456:19` | `tickKind: 'BAR_CLOSE_30M'` |
| string | `T1_LOCKED_SHARES` | `libs/portfolio-engine/src/engine/signal-group-session.ts:487:50` | `r.reason === 'T1_LOCKED_SHARES'` |
| string | `T1_FROZEN` | `libs/portfolio-engine/src/engine/signal-group-session.ts:492:17` | `reason: 'T1_FROZEN'` |
| string | `当日买入股份 T+1 冻结，不可卖出` | `libs/portfolio-engine/src/engine/signal-group-session.ts:493:17` | `detail: '当日买入股份 T+1 冻结，不可卖出'` |
| string | `NO_POSITION` | `libs/portfolio-engine/src/engine/signal-group-session.ts:503:17` | `reason: 'NO_POSITION'` |
| string | `虚拟账户空仓` | `libs/portfolio-engine/src/engine/signal-group-session.ts:504:17` | `detail: '虚拟账户空仓'` |
| string | `NO_POSITION` | `libs/portfolio-engine/src/engine/signal-group-session.ts:513:15` | `reason: 'NO_POSITION'` |
| string | `ALPHA` | `libs/portfolio-engine/src/engine/signal-group-session.ts:552:17` | `source: 'ALPHA'` |
| string | `EVENT` | `libs/portfolio-engine/src/engine/signal-group-session.ts:553:15` | `mode: 'EVENT'` |
| string | `BAR_CLOSE_30M` | `libs/portfolio-engine/src/engine/signal-group-session.ts:568:19` | `tickKind: 'BAR_CLOSE_30M'` |
| string | `ALREADY_HOLDING` | `libs/portfolio-engine/src/engine/signal-group-session.ts:604:17` | `reason: 'ALREADY_HOLDING'` |
| string | `SYSTEMIC_CRUNCH` | `libs/portfolio-engine/src/engine/signal-group-session.ts:617:19` | `reason: 'SYSTEMIC_CRUNCH'` |
| string | `大盘系统性雪崩期，禁止开仓` | `libs/portfolio-engine/src/engine/signal-group-session.ts:618:19` | `detail: '大盘系统性雪崩期，禁止开仓'` |
| string | `LIQUIDITY_FREEZE` | `libs/portfolio-engine/src/engine/signal-group-session.ts:627:19` | `reason: 'LIQUIDITY_FREEZE'` |
| string | `流动性冻结（跌停潮），禁止开仓` | `libs/portfolio-engine/src/engine/signal-group-session.ts:628:19` | `detail: '流动性冻结（跌停潮），禁止开仓'` |
| string | `INSUFFICIENT_CASH` | `libs/portfolio-engine/src/engine/signal-group-session.ts:635:27` | `r.reason === 'INSUFFICIENT_CASH'` |
| string | `CASH_BUFFER_RATIO` | `libs/portfolio-engine/src/engine/signal-group-session.ts:639:45` | `cashRejection.order.sizing.kind === 'CASH_BUFFER_RATIO'` |
| string | `INSUFFICIENT_CASH` | `libs/portfolio-engine/src/engine/signal-group-session.ts:656:17` | `reason: 'INSUFFICIENT_CASH'` |
| string | `BELOW_LOT` | `libs/portfolio-engine/src/engine/signal-group-session.ts:666:15` | `reason: 'BELOW_LOT'` |
| string | `PREEMPT_LIQUIDATE` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:274:21` | `preemptionMode: 'PREEMPT_LIQUIDATE'` |
| string | `PREEMPT_LIQUIDATE` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:283:27` | `preemptionMode: 'PREEMPT_LIQUIDATE'` |
| string | `FREEZE_NEW_ONLY` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:294:21` | `preemptionMode: 'FREEZE_NEW_ONLY'` |
| string | `FREEZE_NEW_ONLY` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:303:27` | `preemptionMode: 'FREEZE_NEW_ONLY'` |
| string | `isolated_cash_pool` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:304:19` | `reason: 'isolated_cash_pool'` |
| string | `BUY` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:349:23` | `fill.side === 'BUY'` |
| number | `0.0005` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:444:21` | `slippageRatio = 0.0005` |
| string | `SAME_DAY_ONLY` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:447:27` | `kind: 'SAME_DAY_ONLY'` |
| string | `same_day_exit_lockout` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:447:52` | `reason: 'same_day_exit_lockout'` |
| string | `assumed_close` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:457:23` | `executionMode === 'assumed_close'` |
| string | `same_bar_close` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:459:23` | `executionMode === 'same_bar_close'` |
| string | `next_bar_open` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:588:45` | `brokerExecMode === 'next_bar_open'` |
| string | `next_bar_open` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:603:45` | `brokerExecMode === 'next_bar_open'` |
| string | `UNTIL_SIGNAL_RESETS` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:616:23` | `kind: 'UNTIL_SIGNAL_RESETS'` |
| string | `macro_regime_liquidation` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:617:25` | `reason: 'macro_regime_liquidation'` |
| string | `ISOLATED` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:817:22` | `cashPoolMode === 'ISOLATED'` |
| string | `ISOLATED` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:830:24` | `cashPoolMode === 'ISOLATED'` |
| string | `ISOLATED` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:854:24` | `cashPoolMode === 'ISOLATED'` |
| string | `ISOLATED` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:856:27` | `cashPoolMode: 'ISOLATED'` |
| string | `SHARED_POOL` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:860:27` | `cashPoolMode: 'SHARED_POOL'` |
| string | `ISOLATED` | `libs/portfolio-engine/src/engine/strategy-panel-runner.ts:958:30` | `cashPoolMode === 'ISOLATED'` |
| string | `bigint` | `libs/portfolio-engine/src/envelope/entry-anchor-envelope.ts:122:10` | `case 'bigint': throw new InvalidEntryAnchorEnvelopeError( `${path} must not contain BigInt inside JS` |
| string | `symbol` | `libs/portfolio-engine/src/envelope/entry-anchor-envelope.ts:130:10` | `case 'symbol': throw new InvalidEntryAnchorEnvelopeError( `${path} must not contain Symbol`, );` |
| string | `bigint` | `libs/portfolio-engine/src/envelope/entry-anchor-envelope.ts:225:24` | `typeof value !== 'bigint'` |
| string | `bigint` | `libs/portfolio-engine/src/envelope/entry-anchor-envelope.ts:227:72` | `typeof value === 'bigint'` |
| string | `bigint` | `libs/portfolio-engine/src/envelope/entry-anchor-envelope.ts:236:24` | `typeof value !== 'bigint'` |
| string | `bigint` | `libs/portfolio-engine/src/envelope/entry-anchor-envelope.ts:238:76` | `typeof value === 'bigint'` |
| string | `RISK_EXIT` | `libs/portfolio-engine/src/exit/exit-orchestrator.ts:118:25` | `intent.source !== 'RISK_EXIT'` |
| number | `1000000` | `libs/portfolio-engine/src/exit/exit-orchestrator.ts:189:55` | `intent.urgentRiskCut ? 1_000_000 : 0` |
| string | `; ` | `libs/portfolio-engine/src/exit/exit-orchestrator.ts:205:39` | `reasons.join('; ')` |
| string | `RISK_EXIT` | `libs/portfolio-engine/src/exit/exit-orchestrator.ts:211:13` | `source: 'RISK_EXIT'` |
| string | `UNTIL_SIGNAL_RESETS` | `libs/portfolio-engine/src/exit/exit-orchestrator.ts:241:12` | `case 'UNTIL_SIGNAL_RESETS': return 3;` |
| number | `3` | `libs/portfolio-engine/src/exit/exit-orchestrator.ts:242:16` | `return 3;` |
| string | `COOLDOWN_TRADING_DAYS` | `libs/portfolio-engine/src/exit/exit-orchestrator.ts:243:12` | `case 'COOLDOWN_TRADING_DAYS': return 2;` |
| string | `SAME_DAY_ONLY` | `libs/portfolio-engine/src/exit/exit-orchestrator.ts:245:12` | `case 'SAME_DAY_ONLY': return 1;` |
| string | `COOLDOWN_TRADING_DAYS` | `libs/portfolio-engine/src/exit/exit-orchestrator.ts:255:18` | `a.kind === 'COOLDOWN_TRADING_DAYS'` |
| string | `COOLDOWN_TRADING_DAYS` | `libs/portfolio-engine/src/exit/exit-orchestrator.ts:256:18` | `b.kind === 'COOLDOWN_TRADING_DAYS'` |
| string | `bigint` | `libs/portfolio-engine/src/exit/exit-state-store.ts:28:24` | `typeof value !== 'bigint'` |
| string | `bigint` | `libs/portfolio-engine/src/exit/exit-state-store.ts:30:76` | `typeof value === 'bigint'` |
| string | `MERGED` | `libs/portfolio-engine/src/exit/exit-state-store.ts:160:22` | `state.mode === 'MERGED'` |
| string | `highestCloseSinceEntryLi` | `libs/portfolio-engine/src/exit/exit-state-store.ts:164:9` | `assertNonNegativeLi( state.highestCloseSinceEntryLi, 'highestCloseSinceEntryLi', )` |
| string | `unifiedStopPriceLi` | `libs/portfolio-engine/src/exit/exit-state-store.ts:168:53` | `assertNonNegativeLi(state.unifiedStopPriceLi, 'unifiedStopPriceLi')` |
| string | `state.meta` | `libs/portfolio-engine/src/exit/exit-state-store.ts:180:52` | `cloneAndFreezePureJsonObject(state.meta, 'state.meta')` |
| string | `MERGED` | `libs/portfolio-engine/src/exit/exit-state-store.ts:184:13` | `mode: 'MERGED'` |
| string | `MULTI_LOT` | `libs/portfolio-engine/src/exit/exit-state-store.ts:199:22` | `state.mode === 'MULTI_LOT'` |
| string | `MULTI_LOT` | `libs/portfolio-engine/src/exit/exit-state-store.ts:216:13` | `mode: 'MULTI_LOT'` |
| string | `MULTI_LOT` | `libs/portfolio-engine/src/exit/exit-state-store.ts:256:13` | `mode: 'MULTI_LOT'` |
| string | `MULTI_LOT` | `libs/portfolio-engine/src/exit/exit-state-store.ts:263:13` | `mode: 'MULTI_LOT'` |
| number | `1e-9` | `libs/portfolio-engine/src/exit/exit-state-store.ts:274:63` | `totalPrevShares * remainingRatio + 1e-9` |
| string | `MULTI_LOT` | `libs/portfolio-engine/src/exit/exit-state-store.ts:279:13` | `mode: 'MULTI_LOT'` |
| number | `1e-12` | `libs/portfolio-engine/src/exit/exit-state-store.ts:304:33` | `Math.abs(remDiff) > 1e-12` |
| string | `MULTI_LOT` | `libs/portfolio-engine/src/exit/exit-state-store.ts:340:11` | `mode: 'MULTI_LOT'` |
| string | `MULTI_LOT` | `libs/portfolio-engine/src/exit/exit-state-store.ts:384:38` | `current.mode !== 'MULTI_LOT'` |
| string | `next_bar_open` | `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:86:56` | `execMode === 'next_bar_open'` |
| string | `OPENED` | `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:99:35` | `position.lifecycleState !== 'OPENED'` |
| string | `MERGED` | `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:122:44` | `prevState?.mode === 'MERGED'` |
| string | `MERGED` | `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:150:13` | `mode: 'MERGED'` |
| string | `RISK_EXIT` | `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:222:17` | `source: 'RISK_EXIT'` |
| string | `EVENT` | `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:223:15` | `mode: 'EVENT'` |
| number | `1000000` | `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:225:24` | `priorityScore: 1_000_000` |
| string | `VIRTUAL_EXIT` | `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:228:17` | `reason: 'VIRTUAL_EXIT'` |
| string | `OPENED` | `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:291:35` | `position.lifecycleState !== 'OPENED'` |
| string | `RISK_EXIT` | `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:326:17` | `source: 'RISK_EXIT'` |
| string | `EVENT` | `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:327:15` | `mode: 'EVENT'` |
| number | `2000000` | `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:329:24` | `priorityScore: 2_000_000` |
| string | `external_virtual_exit` | `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:419:23` | `exitKind: 'external_virtual_exit'` |
| string | `防守出场` | `libs/portfolio-engine/src/exit/price-level-position-exit.plugin.ts:421:24` | `badgeText: '防守出场'` |
| string | `bigint` | `libs/portfolio-engine/src/ledger/portfolio-ledger.ts:109:24` | `typeof value !== 'bigint'` |
| string | `bigint` | `libs/portfolio-engine/src/ledger/portfolio-ledger.ts:112:72` | `typeof value === 'bigint'` |
| string | `bigint` | `libs/portfolio-engine/src/ledger/portfolio-ledger.ts:122:24` | `typeof value !== 'bigint'` |
| string | `bigint` | `libs/portfolio-engine/src/ledger/portfolio-ledger.ts:125:78` | `typeof value === 'bigint'` |
| string | `bigint` | `libs/portfolio-engine/src/ledger/portfolio-ledger.ts:130:76` | `typeof value === 'bigint'` |
| string | `SAME_DAY_ONLY` | `libs/portfolio-engine/src/lockout/risk-lockout-registry.ts:46:10` | `case 'SAME_DAY_ONLY': return Object.freeze({ kind: 'SAME_DAY_ONLY', ...(rule.reason !== undefined ? ` |
| string | `SAME_DAY_ONLY` | `libs/portfolio-engine/src/lockout/risk-lockout-registry.ts:48:15` | `kind: 'SAME_DAY_ONLY'` |
| string | `COOLDOWN_TRADING_DAYS` | `libs/portfolio-engine/src/lockout/risk-lockout-registry.ts:52:10` | `case 'COOLDOWN_TRADING_DAYS': if (!Number.isSafeInteger(rule.tradingDays) \|\| rule.tradingDays <= 0) ` |
| string | `COOLDOWN_TRADING_DAYS` | `libs/portfolio-engine/src/lockout/risk-lockout-registry.ts:64:15` | `kind: 'COOLDOWN_TRADING_DAYS'` |
| string | `UNTIL_SIGNAL_RESETS` | `libs/portfolio-engine/src/lockout/risk-lockout-registry.ts:69:10` | `case 'UNTIL_SIGNAL_RESETS': if (typeof rule.reason !== 'string' \|\| rule.reason.trim().length === 0) ` |
| string | `UNTIL_SIGNAL_RESETS` | `libs/portfolio-engine/src/lockout/risk-lockout-registry.ts:76:15` | `kind: 'UNTIL_SIGNAL_RESETS'` |
| string | `COOLDOWN_TRADING_DAYS` | `libs/portfolio-engine/src/lockout/risk-lockout-registry.ts:101:28` | `existing.rule.kind === 'COOLDOWN_TRADING_DAYS'` |
| string | `COOLDOWN_TRADING_DAYS` | `libs/portfolio-engine/src/lockout/risk-lockout-registry.ts:102:28` | `incoming.rule.kind === 'COOLDOWN_TRADING_DAYS'` |
| string | `effectiveTime` | `libs/portfolio-engine/src/lockout/risk-lockout-registry.ts:139:36` | `assertValidDate(effectiveTime, 'effectiveTime')` |
| string | `effectiveTime` | `libs/portfolio-engine/src/lockout/risk-lockout-registry.ts:157:36` | `assertValidDate(effectiveTime, 'effectiveTime')` |
| string | `effectiveTime` | `libs/portfolio-engine/src/lockout/risk-lockout-registry.ts:167:36` | `assertValidDate(effectiveTime, 'effectiveTime')` |
| string | `SAME_DAY_ONLY` | `libs/portfolio-engine/src/lockout/risk-lockout-registry.ts:188:33` | `entry.rule.kind === 'SAME_DAY_ONLY'` |
| string | `COOLDOWN_TRADING_DAYS` | `libs/portfolio-engine/src/lockout/risk-lockout-registry.ts:195:33` | `entry.rule.kind === 'COOLDOWN_TRADING_DAYS'` |
| string | `UNTIL_SIGNAL_RESETS` | `libs/portfolio-engine/src/lockout/risk-lockout-registry.ts:205:33` | `entry.rule.kind === 'UNTIL_SIGNAL_RESETS'` |
| string | `effectiveTime` | `libs/portfolio-engine/src/lockout/risk-lockout-registry.ts:342:34` | `assertValidDate(effectiveTime, 'effectiveTime')` |
| string | `WEIGHT` | `libs/portfolio-engine/src/optimizer/cross-sectional-weight.optimizer.ts:376:17` | `mode: 'WEIGHT'` |
| string | `locked_min_floor_only` | `libs/portfolio-engine/src/optimizer/cross-sectional-weight.optimizer.ts:388:27` | `reason: 'locked_min_floor_only'` |
| string | `WEIGHT` | `libs/portfolio-engine/src/optimizer/cross-sectional-weight.optimizer.ts:403:17` | `mode: 'WEIGHT'` |
| string | `not_in_target_portfolio` | `libs/portfolio-engine/src/optimizer/cross-sectional-weight.optimizer.ts:406:19` | `reason: 'not_in_target_portfolio'` |
| string | `EQUAL_WEIGHT` | `libs/portfolio-engine/src/optimizer/optimizer-shared.ts:185:27` | `weightingScheme === 'EQUAL_WEIGHT'` |
| number | `80` | `libs/portfolio-engine/src/optimizer/optimizer-shared.ts:368:29` | `iter < 80` |
| string | `EVENT` | `libs/portfolio-engine/src/optimizer/pass-through-event.optimizer.ts:68:19` | `mode: 'EVENT'` |
| number | `1000000` | `libs/portfolio-engine/src/optimizer/pass-through-event.optimizer.ts:71:63` | `winner.urgentRiskCut ? 1_000_000 : 0` |
| string | `EVENT` | `libs/portfolio-engine/src/optimizer/pass-through-event.optimizer.ts:107:17` | `mode: 'EVENT'` |
| string | `NO_PREEMPTION` | `libs/portfolio-engine/src/optimizer/slot-capped-cta.optimizer.ts:159:20` | `policy !== 'NO_PREEMPTION'` |
| string | `REPLACE_WEAKEST` | `libs/portfolio-engine/src/optimizer/slot-capped-cta.optimizer.ts:159:50` | `policy !== 'REPLACE_WEAKEST'` |
| number | `1000000` | `libs/portfolio-engine/src/optimizer/slot-capped-cta.optimizer.ts:217:43` | `sellIntent.urgentRiskCut ? 1_000_000 : 0` |
| string | `REPLACE_WEAKEST` | `libs/portfolio-engine/src/optimizer/slot-capped-cta.optimizer.ts:255:37` | `this.slotPreemptionPolicy === 'REPLACE_WEAKEST'` |
| string | `replaced_by_stronger_cta` | `libs/portfolio-engine/src/optimizer/slot-capped-cta.optimizer.ts:292:21` | `reason: 'replaced_by_stronger_cta'` |
| string | `INVALID_STRATEGY_SECURITY_KEY` | `libs/portfolio-engine/src/portfolio-engine.errors.ts:18:11` | `super('INVALID_STRATEGY_SECURITY_KEY', message)` |
| string | `BLACKBOARD_FROZEN` | `libs/portfolio-engine/src/portfolio-engine.errors.ts:24:11` | `super('BLACKBOARD_FROZEN', message)` |
| string | `INVALID_BLACKBOARD_KEY` | `libs/portfolio-engine/src/portfolio-engine.errors.ts:30:11` | `super('INVALID_BLACKBOARD_KEY', message)` |
| string | `INVALID_ENTRY_ANCHOR_ENVELOPE` | `libs/portfolio-engine/src/portfolio-engine.errors.ts:36:11` | `super('INVALID_ENTRY_ANCHOR_ENVELOPE', message)` |
| string | `LEDGER_INVARIANT_VIOLATION` | `libs/portfolio-engine/src/portfolio-engine.errors.ts:69:11` | `super('LEDGER_INVARIANT_VIOLATION', message)` |
| string | `INVALID_PLUGIN_ADAPTER_INPUT` | `libs/portfolio-engine/src/portfolio-engine.errors.ts:75:11` | `super('INVALID_PLUGIN_ADAPTER_INPUT', message)` |
| string | `INVALID_RISK_LOCKOUT_RULE` | `libs/portfolio-engine/src/portfolio-engine.errors.ts:81:11` | `super('INVALID_RISK_LOCKOUT_RULE', message)` |
| string | `INVALID_ARBITER_CONFIG` | `libs/portfolio-engine/src/portfolio-engine.errors.ts:87:11` | `super('INVALID_ARBITER_CONFIG', message)` |
| string | `INVALID_OPTIMIZER_INPUT` | `libs/portfolio-engine/src/portfolio-engine.errors.ts:93:11` | `super('INVALID_OPTIMIZER_INPUT', message)` |
| string | `INVALID_EXIT_STATE` | `libs/portfolio-engine/src/portfolio-engine.errors.ts:99:11` | `super('INVALID_EXIT_STATE', message)` |
| string | `INVALID_REBALANCER_CONFIG` | `libs/portfolio-engine/src/portfolio-engine.errors.ts:105:11` | `super('INVALID_REBALANCER_CONFIG', message)` |
| string | `INVALID_BROKER_ORDER` | `libs/portfolio-engine/src/portfolio-engine.errors.ts:111:11` | `super('INVALID_BROKER_ORDER', message)` |
| string | `INVALID_PORTFOLIO_ENGINE_CONFIG` | `libs/portfolio-engine/src/portfolio-engine.errors.ts:117:11` | `super('INVALID_PORTFOLIO_ENGINE_CONFIG', message)` |
| string | `INVALID_ENGINE_CHECKPOINT` | `libs/portfolio-engine/src/portfolio-engine.errors.ts:123:11` | `super('INVALID_ENGINE_CHECKPOINT', message)` |
| string | `OPEN_0925` | `libs/portfolio-engine/src/realtime/realtime-portfolio-runtime.ts:363:18` | `b.phase === 'OPEN_0925'` |
| string | `PREVIEW_0922` | `libs/portfolio-engine/src/realtime/realtime-portfolio-runtime.ts:363:45` | `b.phase === 'PREVIEW_0922'` |
| string | `hydrate` | `libs/portfolio-engine/src/realtime/realtime-portfolio-runtime.ts:978:27` | `this.assertCanHydrate('hydrate', input)` |
| string | `OPEN_0925` | `libs/portfolio-engine/src/realtime/realtime-portfolio-runtime.ts:1114:62` | `batch.phase !== 'OPEN_0925'` |
| string | `RISK_EXIT` | `libs/portfolio-engine/src/realtime/realtime-portfolio-runtime.ts:1145:29` | `intent.source === 'RISK_EXIT'` |
| string | `WEIGHT` | `libs/portfolio-engine/src/realtime/realtime-portfolio-runtime.ts:1152:29` | `intent.mode === 'WEIGHT'` |
| string | `UNMATCHED` | `libs/portfolio-engine/src/realtime/realtime-portfolio-runtime.ts:1174:50` | `q.auctionStatus === 'UNMATCHED'` |
| string | `MATCHED` | `libs/portfolio-engine/src/realtime/realtime-portfolio-runtime.ts:1213:31` | `q.auctionStatus === 'MATCHED'` |
| string | `SUSPENDED` | `libs/portfolio-engine/src/realtime/realtime-portfolio-runtime.ts:1231:38` | `q.auctionStatus === 'SUSPENDED'` |
| string | `hydrateFromCheckpoint` | `libs/portfolio-engine/src/realtime/realtime-portfolio-runtime.ts:1698:27` | `this.assertCanHydrate('hydrateFromCheckpoint', input)` |
| string | `OPEN_0925` | `libs/portfolio-engine/src/realtime/realtime-portfolio-runtime.ts:1803:28` | `item.phase !== 'OPEN_0925'` |
| string | `hydrate` | `libs/portfolio-engine/src/realtime/realtime-portfolio-runtime.ts:1853:35` | `methodName === 'hydrate'` |
| string | `bufferRatio` | `libs/portfolio-engine/src/rebalancer/all-in-single-asset.sizer.ts:77:7` | `assertValidRatioInRange( options.bufferRatio ?? TRADING_LAYER_DEFAULTS.DEFAULT_CASH_ALLOCATION_RATIO` |
| number | `1e-9` | `libs/portfolio-engine/src/rebalancer/all-in-single-asset.sizer.ts:78:7` | `assertValidRatioInRange( options.bufferRatio ?? TRADING_LAYER_DEFAULTS.DEFAULT_CASH_ALLOCATION_RATIO` |
| string | `EXIT` | `libs/portfolio-engine/src/rebalancer/all-in-single-asset.sizer.ts:101:29` | `decision.kind !== 'EXIT'` |
| string | `AUTO` | `libs/portfolio-engine/src/rebalancer/all-in-single-asset.sizer.ts:116:21` | `weightBase: 'AUTO'` |
| string | `POSITIVE` | `libs/portfolio-engine/src/rebalancer/all-in-single-asset.sizer.ts:139:33` | `d.kind === 'POSITIVE'` |
| string | `OPENED` | `libs/portfolio-engine/src/rebalancer/all-in-single-asset.sizer.ts:175:44` | `existingLogical.lifecycleState === 'OPENED'` |
| string | `BUY` | `libs/portfolio-engine/src/rebalancer/all-in-single-asset.sizer.ts:228:17` | `side: 'BUY'` |
| string | `cashBufferRatio` | `libs/portfolio-engine/src/rebalancer/priority-capped.allocator.ts:81:7` | `assertValidRatioInRange( options.cashBufferRatio ?? 1.0, 'cashBufferRatio', 1e-9, 1, )` |
| number | `1e-9` | `libs/portfolio-engine/src/rebalancer/priority-capped.allocator.ts:82:7` | `assertValidRatioInRange( options.cashBufferRatio ?? 1.0, 'cashBufferRatio', 1e-9, 1, )` |
| string | `bigint` | `libs/portfolio-engine/src/rebalancer/priority-capped.allocator.ts:87:50` | `typeof options.maxNotionalPerOrderLi !== 'bigint'` |
| string | `slippageRatio` | `libs/portfolio-engine/src/rebalancer/priority-capped.allocator.ts:98:7` | `assertValidRatioInRange( options.slippageRatio ?? 0, 'slippageRatio', 0, 0.5, )` |
| number | `0.5` | `libs/portfolio-engine/src/rebalancer/priority-capped.allocator.ts:100:7` | `assertValidRatioInRange( options.slippageRatio ?? 0, 'slippageRatio', 0, 0.5, )` |
| string | `EVENT` | `libs/portfolio-engine/src/rebalancer/priority-capped.allocator.ts:137:29` | `decision.mode === 'EVENT'` |
| string | `EVENT` | `libs/portfolio-engine/src/rebalancer/priority-capped.allocator.ts:144:29` | `decision.mode === 'EVENT'` |
| string | `rebalanceToleranceWeight` | `libs/portfolio-engine/src/rebalancer/target-weight-diff.rebalancer.ts:90:7` | `assertValidRatioInRange( options.rebalanceToleranceWeight ?? 0, 'rebalanceToleranceWeight', 0, 1, )` |
| string | `bigint` | `libs/portfolio-engine/src/rebalancer/target-weight-diff.rebalancer.ts:109:26` | `typeof tolLi !== 'bigint'` |
| string | `cashBufferRatio` | `libs/portfolio-engine/src/rebalancer/target-weight-diff.rebalancer.ts:118:7` | `assertValidRatioInRange( options.cashBufferRatio ?? 1.0, 'cashBufferRatio', 1e-9, 1, )` |
| number | `1e-9` | `libs/portfolio-engine/src/rebalancer/target-weight-diff.rebalancer.ts:119:7` | `assertValidRatioInRange( options.cashBufferRatio ?? 1.0, 'cashBufferRatio', 1e-9, 1, )` |
| string | `slippageRatio` | `libs/portfolio-engine/src/rebalancer/target-weight-diff.rebalancer.ts:124:7` | `assertValidRatioInRange( options.slippageRatio ?? 0, 'slippageRatio', 0, 0.5, )` |
| number | `0.5` | `libs/portfolio-engine/src/rebalancer/target-weight-diff.rebalancer.ts:126:7` | `assertValidRatioInRange( options.slippageRatio ?? 0, 'slippageRatio', 0, 0.5, )` |
| string | `ER_DUP_ENTRY` | `libs/shared-data/src/utils/mysql-unique-conflict.util.ts:23:23` | `driver.code !== 'ER_DUP_ENTRY'` |
| number | `1062` | `libs/shared-data/src/utils/mysql-unique-conflict.util.ts:23:58` | `driver.errno !== 1062` |
| string | `duan` | `libs/strategy/src/analysis/chan-derivation.ts:43:15` | `units === 'duan'` |
| number | `3` | `libs/strategy/src/analysis/chan-fenxing-trigger.ts:30:38` | `orderedK.length < 3` |
| string | `KDJ(9,3,3)` | `libs/strategy/src/analysis/strategy-kdj.ts:21:5` | `requireExactStrategyBars( bars, STRATEGY_KDJ_CALCULATION_BAR_COUNT, 'KDJ(9,3,3)', )` |
| string | `MACD(12,26,9)` | `libs/strategy/src/analysis/strategy-macd.ts:21:5` | `requireExactStrategyBars( bars, STRATEGY_MACD_CALCULATION_BAR_COUNT, 'MACD(12,26,9)', )` |
| string | `eq` | `libs/strategy/src/decision-flow/decision-flow-evaluator.ts:378:12` | `case 'eq': return actual === expected;` |
| string | `ne` | `libs/strategy/src/decision-flow/decision-flow-evaluator.ts:380:12` | `case 'ne': return actual !== expected;` |
| string | `gt` | `libs/strategy/src/decision-flow/decision-flow-evaluator.ts:382:12` | `case 'gt': return Number(actual) > Number(expected);` |
| string | `gte` | `libs/strategy/src/decision-flow/decision-flow-evaluator.ts:384:12` | `case 'gte': return Number(actual) >= Number(expected);` |
| string | `lt` | `libs/strategy/src/decision-flow/decision-flow-evaluator.ts:386:12` | `case 'lt': return Number(actual) < Number(expected);` |
| string | `lte` | `libs/strategy/src/decision-flow/decision-flow-evaluator.ts:388:12` | `case 'lte': return Number(actual) <= Number(expected);` |
| string | `in` | `libs/strategy/src/decision-flow/decision-flow-evaluator.ts:390:12` | `case 'in': if (Array.isArray(expected)) { return expected.includes(actual); } return false;` |
| string | `condition` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:33:23` | `expr.kind === 'condition'` |
| string | `entry` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:62:40` | `plan.signalKind === 'entry'` |
| string | `exit` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:63:42` | `plan.signalKind === 'exit'` |
| string | `GUARD` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:67:13` | `type: 'GUARD'` |
| string | `存量规则DSL门禁` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:68:13` | `name: '存量规则DSL门禁'` |
| string | `plugin.legacy.rule-dsl` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:69:17` | `pluginId: 'plugin.legacy.rule-dsl'` |
| string | `TERMINAL` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:74:15` | `type: 'TERMINAL'` |
| string | `LEGACY_DSL` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:76:20` | `signalTag: 'LEGACY_DSL'` |
| string | `存量规则条件满足，触发信号` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:77:17` | `reason: '存量规则条件满足，触发信号'` |
| string | `TERMINAL` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:81:15` | `type: 'TERMINAL'` |
| string | `ABORT` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:82:17` | `action: 'ABORT'` |
| string | `存量规则条件未满足` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:83:17` | `reason: '存量规则条件未满足'` |
| string | `both` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:94:39` | `plan.direction === 'both'` |
| string | `sell` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:97:28` | `plan.direction === 'sell'` |
| string | `sell` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:102:28` | `plan.direction === 'sell'` |
| string | `guard_chan_bsp` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:107:11` | `id: 'guard_chan_bsp'` |
| string | `GUARD` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:108:13` | `type: 'GUARD'` |
| string | `缠论买卖点门禁` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:109:13` | `name: '缠论买卖点门禁'` |
| string | `plugin.chan.bsp` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:110:17` | `pluginId: 'plugin.chan.bsp'` |
| string | `term_chan_bsp_matched` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:120:13` | `id: 'term_chan_bsp_matched'` |
| string | `TERMINAL` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:121:15` | `type: 'TERMINAL'` |
| string | `CHAN_BSP` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:123:20` | `signalTag: 'CHAN_BSP'` |
| string | `缠论买卖点结构确立` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:124:17` | `reason: '缠论买卖点结构确立'` |
| string | `term_chan_bsp_unmatched` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:127:13` | `id: 'term_chan_bsp_unmatched'` |
| string | `TERMINAL` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:128:15` | `type: 'TERMINAL'` |
| string | `ABORT` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:129:17` | `action: 'ABORT'` |
| string | `缠论形态未出现或未达买卖点确认门槛` | `libs/strategy/src/decision-flow/legacy-strategy-compiler.ts:130:17` | `reason: '缠论形态未出现或未达买卖点确认门槛'` |
| string | `decision_flow` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:172:10` | `case 'decision_flow': { if ( input.rule && typeof input.rule === 'object' && 'portfolioAssemblyId' i` |
| string | `decision_flow` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:193:21` | `sourceKind: 'decision_flow'` |
| string | `rule_dsl` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:202:10` | `case 'rule_dsl': { try { const compilation = compileStoredStrategyRuleWithNormalized( input.rule, in` |
| string | `rule_dsl` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:214:23` | `sourceKind: 'rule_dsl'` |
| string | `chan_bsp` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:228:10` | `case 'chan_bsp': { const chanPlan = validateChanBspRule(input.rule); return buildCompiledFlowResult(` |
| string | `chan_bsp` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:234:21` | `sourceKind: 'chan_bsp'` |
| string | `decision flow portfolioAssembly options.lotSizeBySecurity must be a plain object` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:271:7` | `failFlowInvalid( 'decision flow portfolioAssembly options.lotSizeBySecurity must be a plain object',` |
| string | `decision flow portfolioAssembly options.sourcesBySecurity must be a plain object` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:298:7` | `failFlowInvalid( 'decision flow portfolioAssembly options.sourcesBySecurity must be a plain object',` |
| string | `decision flow portfolioAssembly options.sourcesBySecurity contains an empty security code key` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:306:9` | `failFlowInvalid( 'decision flow portfolioAssembly options.sourcesBySecurity contains an empty securi` |
| number | `3` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:347:24` | `dateMatch[3]` |
| string | `decision flow portfolioAssembly options must be a plain object` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:403:7` | `failFlowInvalid( 'decision flow portfolioAssembly options must be a plain object', )` |
| string | `decision_flow` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:449:17` | `sourceKind: 'decision_flow'` |
| string | `chan_bsp config points must be an object of booleans` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:474:21` | `failChan('chan_bsp config points must be an object of booleans')` |
| string | `at least one of points.first/second/third must be enabled` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:482:14` | `failChan('at least one of points.first/second/third must be enabled')` |
| string | `root` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:650:18` | `visit(rawRoot, 'root')` |
| string | `context requirement` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:765:5` | `mergePositivePeriodMap( resolveFlowPlugins(flow, registry), (plugin, params) => plugin.resolveContex` |
| string | `context window budget` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:779:5` | `mergePositivePeriodMap( resolveFlowPlugins(flow, registry), (plugin, params) => plugin.resolveContex` |
| string | `decision flow surveillancePeriods must be an array of positive integers` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:842:9` | `failFlowInvalid( 'decision flow surveillancePeriods must be an array of positive integers', )` |
| string | `decision flow contains invalid surveillance period` | `libs/strategy/src/decision-flow/stored-definition-compiler.ts:846:22` | `addPeriod(raw, 'decision flow contains invalid surveillance period')` |
| string | `unavailable` | `libs/strategy/src/evaluation/strategy-context.builder.ts:49:15` | `status: 'unavailable'` |
| string | `insufficient_history` | `libs/strategy/src/evaluation/strategy-context.builder.ts:50:15` | `reason: 'insufficient_history'` |
| string | `unavailable` | `libs/strategy/src/evaluation/strategy-context.builder.ts:67:17` | `status: 'unavailable'` |
| string | `field_unavailable` | `libs/strategy/src/evaluation/strategy-context.builder.ts:68:17` | `reason: 'field_unavailable'` |
| string | `ready` | `libs/strategy/src/evaluation/strategy-context.builder.ts:104:13` | `status: 'ready'` |
| string | `k.open` | `libs/strategy/src/evaluation/strategy-context.builder.ts:196:10` | `case 'k.open':` |
| string | `k.high` | `libs/strategy/src/evaluation/strategy-context.builder.ts:197:10` | `case 'k.high':` |
| string | `k.low` | `libs/strategy/src/evaluation/strategy-context.builder.ts:198:10` | `case 'k.low':` |
| string | `k.close` | `libs/strategy/src/evaluation/strategy-context.builder.ts:199:10` | `case 'k.close': { const property = demand.field.slice(2) as \| 'open' \| 'high' \| 'low' \| 'close'; con` |
| string | `k.type` | `libs/strategy/src/evaluation/strategy-context.builder.ts:217:10` | `case 'k.type': return observation( current.rawBar.type, previous?.rawBar.type, demand.needsPrevious,` |
| string | `k.volume` | `libs/strategy/src/evaluation/strategy-context.builder.ts:223:10` | `case 'k.volume':` |
| string | `k.amount` | `libs/strategy/src/evaluation/strategy-context.builder.ts:224:10` | `case 'k.amount': { const property = demand.field.slice(2) as 'volume' \| 'amount'; const currentEvide` |
| string | `indicator.kdj.k` | `libs/strategy/src/evaluation/strategy-context.builder.ts:242:10` | `case 'indicator.kdj.k':` |
| string | `indicator.kdj.d` | `libs/strategy/src/evaluation/strategy-context.builder.ts:243:10` | `case 'indicator.kdj.d':` |
| string | `indicator.kdj.j` | `libs/strategy/src/evaluation/strategy-context.builder.ts:244:10` | `case 'indicator.kdj.j': { const property = demand.field.slice(-1) as 'k' \| 'd' \| 'j'; const currentV` |
| string | `indicator.macd.line` | `libs/strategy/src/evaluation/strategy-context.builder.ts:258:10` | `case 'indicator.macd.line':` |
| string | `indicator.macd.signal` | `libs/strategy/src/evaluation/strategy-context.builder.ts:259:10` | `case 'indicator.macd.signal':` |
| string | `indicator.macd.histogram` | `libs/strategy/src/evaluation/strategy-context.builder.ts:260:10` | `case 'indicator.macd.histogram': { const property = demand.field.slice('indicator.macd.'.length) as ` |
| string | `unavailable` | `libs/strategy/src/evaluation/strategy-context.builder.ts:297:64` | `projected.resolution === 'unavailable'` |
| string | `condition` | `libs/strategy/src/evaluation/strategy-context.builder.ts:312:23` | `node.kind === 'condition'` |
| string | `crossesAbove` | `libs/strategy/src/evaluation/strategy-context.builder.ts:330:28` | `condition.operator === 'crossesAbove'` |
| string | `crossesBelow` | `libs/strategy/src/evaluation/strategy-context.builder.ts:331:28` | `condition.operator === 'crossesBelow'` |
| string | `k.volume` | `libs/strategy/src/evaluation/strategy-context.builder.ts:340:17` | `field === 'k.volume'` |
| string | `k.amount` | `libs/strategy/src/evaluation/strategy-context.builder.ts:341:17` | `field === 'k.amount'` |
| string | `unavailable` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:34:27` | `prepared.status === 'unavailable'` |
| string | `evaluated` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:37:13` | `status: 'evaluated'` |
| string | `condition` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:47:21` | `node.kind === 'condition'` |
| string | `all` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:50:21` | `node.kind === 'all'` |
| string | `decimal` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:60:39` | `condition.catalog.valueType === 'decimal'` |
| string | `finiteNumber` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:78:39` | `condition.catalog.valueType === 'finiteNumber'` |
| string | `eq` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:93:30` | `condition.operator === 'eq'` |
| string | `ne` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:94:30` | `condition.operator === 'ne'` |
| string | `gt` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:126:10` | `case 'gt': return current > 0;` |
| string | `gte` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:128:10` | `case 'gte': return current >= 0;` |
| string | `lt` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:130:10` | `case 'lt': return current < 0;` |
| string | `lte` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:132:10` | `case 'lte': return current <= 0;` |
| string | `eq` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:134:10` | `case 'eq': return current === 0;` |
| string | `ne` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:136:10` | `case 'ne': return current !== 0;` |
| string | `crossesAbove` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:138:10` | `case 'crossesAbove': if (previous === undefined) throw new Error('crossover has no prior value'); re` |
| string | `crossesBelow` | `libs/strategy/src/evaluation/strategy-rule.evaluator.ts:142:10` | `case 'crossesBelow': if (previous === undefined) throw new Error('crossover has no prior value'); re` |
| number | `1000` | `libs/strategy/src/execution/slippage-fee-calculator.ts:52:59` | `feeConfig.minCommission * 1000` |
| string | `require` | `libs/strategy/src/factor/external-plugin-loader.ts:606:18` | `eval('require')` |
| string | `..` | `libs/strategy/src/factor/external-plugin-loader.ts:686:53` | `path.resolve(process.cwd(), '..', 'mist-alpha-private')` |
| string | `mist-alpha-private` | `libs/strategy/src/factor/external-plugin-loader.ts:686:59` | `path.resolve(process.cwd(), '..', 'mist-alpha-private')` |
| string | `../../../../..` | `libs/strategy/src/factor/external-plugin-loader.ts:691:7` | `path.resolve( __dirname, '../../../../..', 'mist-alpha-private', )` |
| string | `mist-alpha-private` | `libs/strategy/src/factor/external-plugin-loader.ts:692:7` | `path.resolve( __dirname, '../../../../..', 'mist-alpha-private', )` |
| string | `require` | `libs/strategy/src/factor/external-plugin-loader.ts:798:18` | `eval('require')` |
| string | `有效行情数据为空，未形成缠论K线` | `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts:185:17` | `reason: '有效行情数据为空，未形成缠论K线'` |
| string | `chan.geometry` | `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts:200:30` | `context.attributes.set('chan.geometry', geometry)` |
| string | `chan.channels` | `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts:201:30` | `context.attributes.set('chan.channels', geometry.channels)` |
| string | `未检测到满足条件的缠论买卖点` | `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts:211:17` | `reason: '未检测到满足条件的缠论买卖点'` |
| string | `缠论买卖点已在先前批次发射，无需重复触发` | `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts:259:19` | `reason: '缠论买卖点已在先前批次发射，无需重复触发'` |
| string | `_buy` | `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts:266:45` | `latestEvent.type.endsWith('_buy')` |
| string | `_buy` | `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts:270:31` | `e.type.endsWith('_buy')` |
| string | `_buy` | `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts:270:58` | `e.type.endsWith('_buy')` |
| string | `当前最新K线未确立有效分型扳机(笔内延伸或包含)` | `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts:280:19` | `reason: '当前最新K线未确立有效分型扳机(笔内延伸或包含)'` |
| string | `检测到买点结构，但最新确立分型为顶分型而非底分型` | `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts:286:19` | `reason: '检测到买点结构，但最新确立分型为顶分型而非底分型'` |
| string | `检测到卖点结构，但最新确立分型为底分型而非顶分型` | `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts:292:19` | `reason: '检测到卖点结构，但最新确立分型为底分型而非顶分型'` |
| string | `_buy` | `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts:600:39` | `event.type.endsWith('_buy')` |
| string | `first_` | `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts:605:31` | `event.type.startsWith('first_')` |
| string | `second_` | `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts:606:31` | `event.type.startsWith('second_')` |
| string | `third_` | `libs/strategy/src/factor/plugins/chan-bsp.plugin.ts:608:31` | `event.type.startsWith('third_')` |
| string | `有效行情数据为空，未形成缠论K线` | `libs/strategy/src/factor/plugins/fibonacci.plugin.ts:103:17` | `reason: '有效行情数据为空，未形成缠论K线'` |
| string | `up` | `libs/strategy/src/factor/plugins/fibonacci.plugin.ts:145:42` | `swingDirection === 'up'` |
| string | `up` | `libs/strategy/src/factor/plugins/fibonacci.plugin.ts:161:26` | `swingDirection === 'up'` |
| string | `pullback` | `libs/strategy/src/factor/plugins/fibonacci.plugin.ts:162:22` | `direction === 'pullback'` |
| string | `both` | `libs/strategy/src/factor/plugins/fibonacci.plugin.ts:162:50` | `direction === 'both'` |
| string | `down` | `libs/strategy/src/factor/plugins/fibonacci.plugin.ts:186:26` | `swingDirection === 'down'` |
| string | `rebound` | `libs/strategy/src/factor/plugins/fibonacci.plugin.ts:187:22` | `direction === 'rebound'` |
| string | `both` | `libs/strategy/src/factor/plugins/fibonacci.plugin.ts:187:49` | `direction === 'both'` |
| string | `up` | `libs/strategy/src/factor/plugins/fibonacci.plugin.ts:218:37` | `swingDirection === 'up'` |
| number | `8` | `libs/strategy/src/factor/plugins/financial-guard.plugin.ts:51:66` | `typeof rawParams?.minRoe === 'number' ? rawParams.minRoe : 8.0` |
| number | `70` | `libs/strategy/src/factor/plugins/financial-guard.plugin.ts:55:11` | `typeof rawParams?.maxDebtRatio === 'number' ? rawParams.maxDebtRatio : 70.0` |
| string | `roe` | `libs/strategy/src/factor/plugins/financial-guard.plugin.ts:74:9` | `context.featureProvider.getFeature( 'roe', context.securityCode, )` |
| string | `debtRatio` | `libs/strategy/src/factor/plugins/financial-guard.plugin.ts:81:9` | `context.featureProvider.getFeature( 'debtRatio', context.securityCode, )` |
| string | `NEUTRAL` | `libs/strategy/src/factor/plugins/financial-guard.plugin.ts:101:17` | `action: 'NEUTRAL'` |
| string | `未配置财务数据源，基本面门禁中立弃权` | `libs/strategy/src/factor/plugins/financial-guard.plugin.ts:102:17` | `reason: '未配置财务数据源，基本面门禁中立弃权'` |
| string | `NEUTRAL` | `libs/strategy/src/factor/plugins/financial-guard.plugin.ts:109:50` | `rawParams?.passAction === 'NEUTRAL'` |
| string | `SELL` | `libs/strategy/src/factor/plugins/financial-guard.plugin.ts:126:15` | `action: 'SELL'` |
| string | `NEUTRAL` | `libs/strategy/src/factor/plugins/legacy-rule-dsl.plugin.ts:64:17` | `action: 'NEUTRAL'` |
| string | `未提供有效的规则计划(plan)或规则定义(rule)` | `libs/strategy/src/factor/plugins/legacy-rule-dsl.plugin.ts:65:17` | `reason: '未提供有效的规则计划(plan)或规则定义(rule)'` |
| string | `unavailable` | `libs/strategy/src/factor/plugins/legacy-rule-dsl.plugin.ts:74:28` | `outcome.status === 'unavailable'` |
| string | `NEUTRAL` | `libs/strategy/src/factor/plugins/legacy-rule-dsl.plugin.ts:76:17` | `action: 'NEUTRAL'` |
| string | `NEUTRAL` | `libs/strategy/src/factor/plugins/legacy-rule-dsl.plugin.ts:83:17` | `action: 'NEUTRAL'` |
| string | `存量规则条件未满足` | `libs/strategy/src/factor/plugins/legacy-rule-dsl.plugin.ts:84:17` | `reason: '存量规则条件未满足'` |
| string | `entry` | `libs/strategy/src/factor/plugins/legacy-rule-dsl.plugin.ts:92:41` | `plan.signalKind === 'entry'` |
| number | `1000` | `libs/strategy/src/factor/plugins/northbound-capital.plugin.ts:45:11` | `typeof rawParams?.minInflowWan === 'number' ? rawParams.minInflowWan : 1000` |
| string | `northbound_inflow` | `libs/strategy/src/factor/plugins/northbound-capital.plugin.ts:61:9` | `context.featureProvider.getFeature( 'northbound_inflow', context.securityCode, )` |
| string | `NEUTRAL` | `libs/strategy/src/factor/plugins/northbound-capital.plugin.ts:69:17` | `action: 'NEUTRAL'` |
| string | `未检测到北向资金数据，保持中立弃权` | `libs/strategy/src/factor/plugins/northbound-capital.plugin.ts:70:17` | `reason: '未检测到北向资金数据，保持中立弃权'` |
| string | `bar.amount` | `libs/strategy/src/factor/plugins/northbound-capital.plugin.ts:76:38` | `context.attributes?.get('bar.amount')` |
| string | `bar.amount` | `libs/strategy/src/factor/plugins/northbound-capital.plugin.ts:77:41` | `context.attributes.get('bar.amount')` |
| number | `10000` | `libs/strategy/src/factor/plugins/northbound-capital.plugin.ts:83:44` | `netInflowWan * 10000` |
| string | `BUY` | `libs/strategy/src/factor/plugins/northbound-capital.plugin.ts:87:19` | `action: 'BUY'` |
| string | `SELL` | `libs/strategy/src/factor/plugins/northbound-capital.plugin.ts:100:19` | `action: 'SELL'` |
| string | `NEUTRAL` | `libs/strategy/src/factor/plugins/northbound-capital.plugin.ts:112:17` | `action: 'NEUTRAL'` |
| string | `BUY` | `libs/strategy/src/factor/plugins/northbound-capital.plugin.ts:124:17` | `action: 'BUY'` |
| string | `SELL` | `libs/strategy/src/factor/plugins/northbound-capital.plugin.ts:135:17` | `action: 'SELL'` |
| string | `NEUTRAL` | `libs/strategy/src/factor/plugins/northbound-capital.plugin.ts:145:15` | `action: 'NEUTRAL'` |
| number | `1440` | `libs/strategy/src/kernel/adapters/derived-period-aggregator.ts:29:18` | `period === 1440` |
| string | `sealed bar` | `libs/strategy/src/kernel/adapters/derived-period-aggregator.ts:37:56` | `resolveSessionPosition(bar.timestamp, 'sealed bar')` |
| number | `60000` | `libs/strategy/src/kernel/adapters/derived-period-aggregator.ts:43:64` | `slotOffset * 60_000` |
| number | `1440` | `libs/strategy/src/kernel/adapters/in-memory-replay-port.ts:47:18` | `period === 1440` |
| number | `60000` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:34:54` | `timestampMs % 60_000` |
| number | `60000` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:49:50` | `minuteOffset * 60_000` |
| number | `8` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:56:50` | `8 * 60` |
| number | `60` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:56:54` | `8 * 60` |
| number | `60` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:56:59` | `8 * 60 * 60` |
| number | `1000` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:56:64` | `8 * 60 * 60 * 1000` |
| number | `8` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:62:33` | `8 * 60` |
| number | `60` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:62:37` | `8 * 60` |
| number | `60` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:62:42` | `8 * 60 * 60` |
| number | `1000` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:62:47` | `8 * 60 * 60 * 1000` |
| number | `60000` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:87:44` | `period * 60_000` |
| string | `volume` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:109:37` | `sumBarQuantity(ordered, 'volume')` |
| string | `amount` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:110:37` | `sumBarQuantity(ordered, 'amount')` |
| number | `1440` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:133:13` | `period: 1440` |
| string | `volume` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:142:37` | `sumBarQuantity(ordered, 'volume')` |
| string | `amount` | `libs/strategy/src/kernel/adapters/period-aggregation.helper.ts:143:37` | `sumBarQuantity(ordered, 'amount')` |
| string | `finalized strategy trigger` | `libs/strategy/src/kernel/adapters/realtime-period.builder.ts:55:7` | `resolveSessionPosition( trigger.timestamp, 'finalized strategy trigger', )` |
| number | `1440` | `libs/strategy/src/kernel/adapters/realtime-period.builder.ts:64:50` | `value !== 1440` |
| number | `60000` | `libs/strategy/src/kernel/adapters/realtime-period.builder.ts:79:66` | `slotOffset * 60_000` |
| number | `1440` | `libs/strategy/src/kernel/adapters/realtime-period.builder.ts:107:21` | `periods.has(1440)` |
| string | `discarded` | `libs/strategy/src/kernel/adapters/realtime-period.builder.ts:151:27` | `trigger.outcome === 'discarded'` |
| string | `complete` | `libs/strategy/src/kernel/adapters/realtime-period.builder.ts:163:24` | `sealedBar.type !== 'complete'` |
| number | `60000` | `libs/strategy/src/kernel/availability.ts:67:33` | `timestamp + 60_000` |
| number | `1440` | `libs/strategy/src/kernel/availability.ts:69:22` | `bar.period === 1440` |
| number | `60000` | `libs/strategy/src/kernel/availability.ts:70:62` | `DAILY_AVAILABILITY_MINUTES * 60_000` |
| number | `60000` | `libs/strategy/src/kernel/availability.ts:77:33` | `timestamp + 60_000` |
| string | `MISSING_CONTEXT_SERIES` | `libs/strategy/src/kernel/availability.ts:123:45` | `(error as { code?: unknown }).code === 'MISSING_CONTEXT_SERIES'` |
| string | `MissingContextSeriesError` | `libs/strategy/src/kernel/availability.ts:124:22` | `error.name === 'MissingContextSeriesError'` |
| string | `context` | `libs/strategy/src/kernel/context-prefetch.ts:24:42` | `registry.get(pluginId)?.role !== 'context'` |
| string | `GUARD` | `libs/strategy/src/kernel/context-prefetch.ts:34:12` | `case 'GUARD': add(node.pluginId, node.params); visit(node.onPass); visit(node.onFail); break;` |
| string | `EXTRACTOR` | `libs/strategy/src/kernel/context-prefetch.ts:39:12` | `case 'EXTRACTOR': add(node.pluginId, node.params); visit(node.next); break;` |
| string | `BRANCH` | `libs/strategy/src/kernel/context-prefetch.ts:43:12` | `case 'BRANCH': if (node.condition.pluginId) add(node.condition.pluginId, undefined); visit(node.bran` |
| string | `TERMINAL` | `libs/strategy/src/kernel/context-prefetch.ts:48:12` | `case 'TERMINAL': break;` |
| number | `8` | `libs/strategy/src/kernel/historical-bar-source.ts:404:50` | `8 * 60` |
| number | `60` | `libs/strategy/src/kernel/historical-bar-source.ts:404:54` | `8 * 60` |
| number | `60` | `libs/strategy/src/kernel/historical-bar-source.ts:404:59` | `8 * 60 * 60` |
| number | `1000` | `libs/strategy/src/kernel/historical-bar-source.ts:404:64` | `8 * 60 * 60 * 1000` |
| number | `8` | `libs/strategy/src/kernel/historical-bar-source.ts:410:33` | `8 * 60` |
| number | `60` | `libs/strategy/src/kernel/historical-bar-source.ts:410:37` | `8 * 60` |
| number | `60` | `libs/strategy/src/kernel/historical-bar-source.ts:410:42` | `8 * 60 * 60` |
| number | `1000` | `libs/strategy/src/kernel/historical-bar-source.ts:410:47` | `8 * 60 * 60 * 1000` |
| string | `plan.period` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:110:42` | `assertPositiveInteger(plan.period, 'plan.period')` |
| string | `plan.requiredBarCount` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:111:52` | `assertPositiveInteger(plan.requiredBarCount, 'plan.requiredBarCount')` |
| string | `surveillancePeriods` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:156:40` | `assertPositiveInteger(rawPeriod, 'surveillancePeriods')` |
| string | `plan.surveillancePeriods` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:161:42` | `assertPositiveInteger(rawPeriod, 'plan.surveillancePeriods')` |
| string | `externalContextRequirements.period` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:169:43` | `assertPositiveInteger(req.period, 'externalContextRequirements.period')` |
| string | `externalContextRequirements.minBars` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:172:11` | `assertPositiveInteger( req.minBars, 'externalContextRequirements.minBars', )` |
| string | `exit` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:365:19` | `signalKind: 'exit'` |
| string | `EXIT` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:368:15` | `intent: 'EXIT'` |
| string | `VIRTUAL_EXIT` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:374:19` | `signalType: 'VIRTUAL_EXIT'` |
| string | `SIGNAL_EMITTED` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:378:17` | `status: 'SIGNAL_EMITTED'` |
| string | `SELL` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:379:17` | `action: 'SELL'` |
| string | `empty` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:432:34` | `item.prewarmStatus === 'empty'` |
| string | `partial` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:433:39` | `item.prewarmStatus === 'partial'` |
| string | `empty` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:433:68` | `worstStatus !== 'empty'` |
| string | `SIGNAL_EMITTED` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:657:31` | `decision.status !== 'SIGNAL_EMITTED'` |
| string | `BUY` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:658:31` | `decision.action !== 'BUY'` |
| string | `SELL` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:658:60` | `decision.action !== 'SELL'` |
| string | `BUY` | `libs/strategy/src/kernel/strategy-evaluation-kernel.ts:669:39` | `decision.action === 'BUY'` |
| string | `V14_REGIME_SWITCH` | `libs/strategy/src/research/sector-ignition/attribution.ts:668:21` | `leftConfigId: 'V14_REGIME_SWITCH'` |
| string | `V14_COOLDOWN_5D` | `libs/strategy/src/research/sector-ignition/attribution.ts:669:22` | `rightConfigId: 'V14_COOLDOWN_5D'` |
| string | `V14_REGIME_SWITCH` | `libs/strategy/src/research/sector-ignition/attribution.ts:676:21` | `leftConfigId: 'V14_REGIME_SWITCH'` |
| string | `V14_COOLDOWN_5D` | `libs/strategy/src/research/sector-ignition/attribution.ts:677:22` | `rightConfigId: 'V14_COOLDOWN_5D'` |
| string | `V14_REGIME_SWITCH` | `libs/strategy/src/research/sector-ignition/attribution.ts:684:21` | `leftConfigId: 'V14_REGIME_SWITCH'` |
| string | `V14_COOLDOWN_5D` | `libs/strategy/src/research/sector-ignition/attribution.ts:685:22` | `rightConfigId: 'V14_COOLDOWN_5D'` |
| string | `V14_REGIME_SWITCH` | `libs/strategy/src/research/sector-ignition/attribution.ts:692:21` | `leftConfigId: 'V14_REGIME_SWITCH'` |
| string | `V14_S3_OFF` | `libs/strategy/src/research/sector-ignition/attribution.ts:693:22` | `rightConfigId: 'V14_S3_OFF'` |
| string | `, ` | `libs/strategy/src/research/sector-ignition/attribution.ts:755:13` | `checks .filter((c) => !c.passed) .map((c) => c.checkId) .join(', ')` |
| number | `3` | `libs/strategy/src/research/sector-ignition/entry-mfe-evaluator.ts:155:5` | `3: []` |
| number | `5` | `libs/strategy/src/research/sector-ignition/entry-mfe-evaluator.ts:156:5` | `5: []` |
| number | `10` | `libs/strategy/src/research/sector-ignition/entry-mfe-evaluator.ts:157:5` | `10: []` |
| number | `3` | `libs/strategy/src/research/sector-ignition/entry-mfe-evaluator.ts:291:5` | `3: computeHorizonStats(PHASE2_FORWARD_HORIZONS[0], horizonSamples[3])` |
| number | `3` | `libs/strategy/src/research/sector-ignition/entry-mfe-evaluator.ts:291:71` | `horizonSamples[3]` |
| number | `5` | `libs/strategy/src/research/sector-ignition/entry-mfe-evaluator.ts:292:5` | `5: computeHorizonStats(PHASE2_FORWARD_HORIZONS[1], horizonSamples[5])` |
| number | `5` | `libs/strategy/src/research/sector-ignition/entry-mfe-evaluator.ts:292:71` | `horizonSamples[5]` |
| number | `10` | `libs/strategy/src/research/sector-ignition/entry-mfe-evaluator.ts:293:5` | `10: computeHorizonStats(PHASE2_FORWARD_HORIZONS[2], horizonSamples[10])` |
| number | `10` | `libs/strategy/src/research/sector-ignition/entry-mfe-evaluator.ts:293:72` | `horizonSamples[10]` |
| string | `bigint` | `libs/strategy/src/research/sector-ignition/exit-state-machine.ts:403:43` | `typeof anchor.signalAnchorPriceLi === 'bigint'` |
| string | `bigint` | `libs/strategy/src/research/sector-ignition/exit-state-machine.ts:407:30` | `typeof anchor.atr0Li === 'bigint'` |
| string | `finiteNumber` | `libs/strategy/src/rules/strategy-field.catalog.ts:41:16` | `valueType: 'finiteNumber'` |
| string | `decimal` | `libs/strategy/src/rules/strategy-field.catalog.ts:48:16` | `valueType: 'decimal'` |
| string | `forwardFillWithinTradingDay` | `libs/strategy/src/rules/strategy-field.catalog.ts:51:20` | `missingPolicy: 'forwardFillWithinTradingDay'` |
| string | `finiteNumber` | `libs/strategy/src/rules/strategy-field.catalog.ts:56:16` | `valueType: 'finiteNumber'` |
| string | `finiteNumber` | `libs/strategy/src/rules/strategy-field.catalog.ts:63:16` | `valueType: 'finiteNumber'` |
| string | `create` | `libs/strategy/src/rules/strategy-rule.compiler.ts:47:48` | `compileStrategyRule(rule, signalKind, 'create')` |
| string | `stored` | `libs/strategy/src/rules/strategy-rule.compiler.ts:54:48` | `compileStrategyRule(rule, signalKind, 'stored')` |
| string | `stored` | `libs/strategy/src/rules/strategy-rule.compiler.ts:61:48` | `compileStrategyRule(rule, signalKind, 'stored')` |
| string | `all` | `libs/strategy/src/rules/strategy-rule.compiler.ts:106:41` | `keys[0] === 'all'` |
| string | `condition` | `libs/strategy/src/rules/strategy-rule.compiler.ts:197:11` | `kind: 'condition'` |
| string | `finiteNumber` | `libs/strategy/src/rules/strategy-rule.compiler.ts:216:29` | `catalog.valueType === 'finiteNumber'` |
| string | `barType` | `libs/strategy/src/rules/strategy-rule.compiler.ts:222:29` | `catalog.valueType === 'barType'` |
| string | `complete` | `libs/strategy/src/rules/strategy-rule.compiler.ts:223:19` | `value !== 'complete'` |
| string | `incomplete` | `libs/strategy/src/rules/strategy-rule.compiler.ts:223:43` | `value !== 'incomplete'` |
| string | `create` | `libs/strategy/src/rules/strategy-rule.compiler.ts:233:25` | `decimalBoundary === 'create'` |
| string | `entry` | `libs/strategy/src/rules/strategy-rule.compiler.ts:241:17` | `value !== 'entry'` |
| string | `exit` | `libs/strategy/src/rules/strategy-rule.compiler.ts:241:38` | `value !== 'exit'` |
| string | `crossesAbove` | `libs/strategy/src/rules/strategy-rule.compiler.ts:247:23` | `operator === 'crossesAbove'` |
| string | `crossesBelow` | `libs/strategy/src/rules/strategy-rule.compiler.ts:247:54` | `operator === 'crossesBelow'` |
| number | `60` | `libs/strategy/src/simulation/standard-simulation-flows.ts:29:57` | `options?.requiredBarCount ?? 60` |
| string | `both` | `libs/strategy/src/simulation/standard-simulation-flows.ts:33:19` | `direction === 'both'` |
| string | `sell` | `libs/strategy/src/simulation/standard-simulation-flows.ts:33:51` | `direction === 'sell'` |
| string | `both` | `libs/strategy/src/simulation/standard-simulation-flows.ts:35:19` | `direction === 'both'` |
| string | `sell` | `libs/strategy/src/simulation/standard-simulation-flows.ts:35:54` | `direction === 'sell'` |
| string | `guard_chan_bsp` | `libs/strategy/src/simulation/standard-simulation-flows.ts:38:9` | `id: 'guard_chan_bsp'` |
| string | `GUARD` | `libs/strategy/src/simulation/standard-simulation-flows.ts:39:11` | `type: 'GUARD'` |
| string | `缠论形态买卖点标准门禁` | `libs/strategy/src/simulation/standard-simulation-flows.ts:40:11` | `name: '缠论形态买卖点标准门禁'` |
| string | `plugin.chan.bsp` | `libs/strategy/src/simulation/standard-simulation-flows.ts:41:15` | `pluginId: 'plugin.chan.bsp'` |
| string | `term_chan_bsp_passed` | `libs/strategy/src/simulation/standard-simulation-flows.ts:51:11` | `id: 'term_chan_bsp_passed'` |
| string | `TERMINAL` | `libs/strategy/src/simulation/standard-simulation-flows.ts:52:13` | `type: 'TERMINAL'` |
| string | `CHAN_BSP` | `libs/strategy/src/simulation/standard-simulation-flows.ts:54:18` | `signalTag: 'CHAN_BSP'` |
| string | `缠论结构确立，触发买卖点信号` | `libs/strategy/src/simulation/standard-simulation-flows.ts:55:15` | `reason: '缠论结构确立，触发买卖点信号'` |
| string | `term_chan_bsp_rejected` | `libs/strategy/src/simulation/standard-simulation-flows.ts:58:11` | `id: 'term_chan_bsp_rejected'` |
| string | `TERMINAL` | `libs/strategy/src/simulation/standard-simulation-flows.ts:59:13` | `type: 'TERMINAL'` |
| string | `ABORT` | `libs/strategy/src/simulation/standard-simulation-flows.ts:60:15` | `action: 'ABORT'` |
| string | `未满足缠论买卖点形态确认条件` | `libs/strategy/src/simulation/standard-simulation-flows.ts:61:15` | `reason: '未满足缠论买卖点形态确认条件'` |
| number | `250` | `libs/strategy/src/simulation/strategy-simulation.session.ts:61:21` | `private speedMs = 250;` |
| number | `-8640000000000000` | `libs/strategy/src/simulation/strategy-simulation.session.ts:79:18` | `new Date(-8640000000000000)` |
| number | `600` | `libs/strategy/src/simulation/strategy-simulation.session.ts:152:52` | `config.windowBudget ?? 600` |
| string | `play` | `libs/strategy/src/simulation/strategy-simulation.session.ts:212:12` | `case 'play': this.play(); return this.getCurrentFrame();` |
| string | `step_next` | `libs/strategy/src/simulation/strategy-simulation.session.ts:218:12` | `case 'step_next': this.pause(); return this.stepNext();` |
| string | `step_prev` | `libs/strategy/src/simulation/strategy-simulation.session.ts:221:12` | `case 'step_prev': this.pause(); return this.stepPrev();` |
| string | `seek` | `libs/strategy/src/simulation/strategy-simulation.session.ts:224:12` | `case 'seek': this.pause(); return this.seek(command.param ?? 0);` |
| string | `set_speed` | `libs/strategy/src/simulation/strategy-simulation.session.ts:227:12` | `case 'set_speed': if ( typeof command.param === 'number' && command.param >= 20 && command.param <= ` |
| number | `20` | `libs/strategy/src/simulation/strategy-simulation.session.ts:230:28` | `command.param >= 20` |
| number | `5000` | `libs/strategy/src/simulation/strategy-simulation.session.ts:231:28` | `command.param <= 5000` |
| string | `playing` | `libs/strategy/src/simulation/strategy-simulation.session.ts:234:31` | `this.status === 'playing'` |
| string | `paused` | `libs/strategy/src/simulation/strategy-simulation.session.ts:258:20` | `this.setStatus('paused')` |
| string | `completed` | `libs/strategy/src/simulation/strategy-simulation.session.ts:349:22` | `this.setStatus('completed')` |
| number | `20` | `libs/strategy/src/simulation/strategy-simulation.session.ts:384:25` | `this.cursor % 20` |
| string | `completed` | `libs/strategy/src/simulation/strategy-simulation.session.ts:428:20` | `this.setStatus('completed')` |
| string | `playing` | `libs/strategy/src/simulation/strategy-simulation.session.ts:464:20` | `this.setStatus('playing')` |
| string | `completed` | `libs/strategy/src/simulation/strategy-simulation.session.ts:473:26` | `this.setStatus('completed')` |
| string | `FAILED` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:93:24` | `riskGrade: 'FAILED'` |
| string | `FAILED` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:101:62` | `o.survivalAssessment.riskGrade !== 'FAILED'` |
| string | `CRITICAL` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:105:44` | `o.survivalAssessment.riskGrade === 'CRITICAL'` |
| string | `FAILED` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:106:44` | `o.survivalAssessment.riskGrade === 'FAILED'` |
| number | `10000` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:163:62` | `Math.min(...returns) * 10000` |
| number | `10000` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:163:71` | `Math.round(Math.min(...returns) * 10000) / 10000` |
| number | `0.35` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:175:30` | `metrics.maxDrawdown >= 0.35` |
| number | `-0.07` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:176:24` | `metrics.var99 <= -0.07` |
| number | `-0.3` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:177:30` | `metrics.totalReturn <= -0.3` |
| number | `0.18` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:181:30` | `metrics.maxDrawdown >= 0.18` |
| number | `-0.04` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:182:24` | `metrics.var95 <= -0.04` |
| number | `45` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:183:40` | `metrics.maxUnderwaterDuration >= 45` |
| string | `EXCELLENT` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:215:24` | `overallRating: 'EXCELLENT'` |
| number | `10000` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:251:15` | `(successfulOutcomes.reduce( (acc, o) => acc + o.metrics.sharpeRatio, 0, ) / successfulOutcomes.lengt` |
| number | `10000` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:252:15` | `Math.round( (successfulOutcomes.reduce( (acc, o) => acc + o.metrics.sharpeRatio, 0, ) / successfulOu` |
| number | `10000` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:263:15` | `(successfulOutcomes.reduce( (acc, o) => acc + o.metrics.totalReturn, 0, ) / successfulOutcomes.lengt` |
| number | `10000` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:264:15` | `Math.round( (successfulOutcomes.reduce( (acc, o) => acc + o.metrics.totalReturn, 0, ) / successfulOu` |
| number | `20` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:275:30` | `failedCount * 20` |
| number | `0.5` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:277:32` | `worstCaseDrawdown >= 0.5` |
| number | `35` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:278:18` | `score -= 35` |
| number | `0.35` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:279:39` | `worstCaseDrawdown >= 0.35` |
| number | `25` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:280:18` | `score -= 25` |
| number | `0.2` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:281:39` | `worstCaseDrawdown >= 0.2` |
| number | `15` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:282:18` | `score -= 15` |
| number | `0.1` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:283:39` | `worstCaseDrawdown >= 0.1` |
| number | `5` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:284:18` | `score -= 5` |
| number | `20` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:288:18` | `score -= 20` |
| number | `50` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:289:43` | `maxUnderwaterDuration >= 50` |
| number | `10` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:290:18` | `score -= 10` |
| number | `25` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:291:43` | `maxUnderwaterDuration >= 25` |
| number | `5` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:292:18` | `score -= 5` |
| number | `5000` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:295:35` | `totalLiquidityPenalty > 5000` |
| number | `15` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:296:18` | `score -= 15` |
| number | `5` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:298:18` | `score -= 5` |
| number | `-0.095` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:301:31` | `worstDailyReturn <= -0.095` |
| number | `15` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:302:18` | `score -= 15` |
| number | `-0.05` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:303:38` | `worstDailyReturn <= -0.05` |
| number | `5` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:304:18` | `score -= 5` |
| number | `50` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:311:30` | `overallHealthScore < 50` |
| number | `70` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:313:37` | `overallHealthScore < 70` |
| number | `85` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:315:37` | `overallHealthScore < 85` |
| string | `策略发生穿仓破产，必须立即检查仓位管理与硬止损强制平仓机制。` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:322:9` | `keyRecommendations.push( '策略发生穿仓破产，必须立即检查仓位管理与硬止损强制平仓机制。', )` |
| number | `0.25` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:325:30` | `worstCaseDrawdown >= 0.25` |
| string | `最坏回撤超过 25%，建议在统一动作裁决器中强化系统性雪崩 (SYSTEMIC_CRUNCH) 紧急清仓门禁。` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:327:9` | `keyRecommendations.push( '最坏回撤超过 25%，建议在统一动作裁决器中强化系统性雪崩 (SYSTEMIC_CRUNCH) 紧急清仓门禁。', )` |
| number | `50` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:330:34` | `maxUnderwaterDuration >= 50` |
| string | `最大回撤潜伏期超过 50 个交易日，建议引入止损后冷静期或震荡休眠机制，避免单边阴跌频繁假突破磨损。` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:332:9` | `keyRecommendations.push( '最大回撤潜伏期超过 50 个交易日，建议引入止损后冷静期或震荡休眠机制，避免单边阴跌频繁假突破磨损。', )` |
| string | `存在跌停流动性冻结导致的顺延滑点损失，建议引入大盘微观流动性恶化预警，在右侧二卖确认时尽早出场。` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:337:9` | `keyRecommendations.push( '存在跌停流动性冻结导致的顺延滑点损失，建议引入大盘微观流动性恶化预警，在右侧二卖确认时尽早出场。', )` |
| number | `-0.07` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:340:29` | `worstDailyReturn <= -0.07` |
| string | `存在极端单日断崖式跌幅，建议在持仓端控制单日敞口，防范隔夜跳空与突发跌停。` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:342:9` | `keyRecommendations.push( '存在极端单日断崖式跌幅，建议在持仓端控制单日敞口，防范隔夜跳空与突发跌停。', )` |
| string | `策略在五大历史极端压力测试中表现稳健，具备优异的极端行情生存能力与风控纪律。` | `libs/strategy/src/stress-testing/stress-testing-suite.orchestrator.ts:348:9` | `keyRecommendations.push( '策略在五大历史极端压力测试中表现稳健，具备优异的极端行情生存能力与风控纪律。', )` |
| number | `1000` | `libs/strategy/src/trading-shared/fees.ts:58:56` | `EXECUTION_RULES.MIN_COMMISSION * 1000` |
| string | `EXIT` | `libs/strategy/src/trading-shared/intent.ts:7:15` | `raw === 'EXIT'` |
| string | `RISK_CUT` | `libs/strategy/src/trading-shared/intent.ts:7:33` | `raw === 'RISK_CUT'` |
| string | `ENTRY` | `libs/strategy/src/trading-shared/intent.ts:8:15` | `raw === 'ENTRY'` |
| number | `0.5` | `libs/strategy/src/trading-shared/sizing.ts:44:19` | `ratio * 0.5` |
| string | `time_expired` | `libs/strategy/src/virtual-exit/collect-bindings.ts:42:23` | `rule.kind === 'time_expired'` |
| string | `ALL` | `libs/strategy/src/virtual-exit/collect-bindings.ts:43:72` | `(rule as { readonly regimeFilter?: unknown }).regimeFilter !== 'ALL'` |
| string | `GUARD` | `libs/strategy/src/virtual-exit/collect-bindings.ts:63:12` | `case 'GUARD': { const plugin = registry.get(node.pluginId); const isContextGate = plugin?.role === '` |
| string | `context` | `libs/strategy/src/virtual-exit/collect-bindings.ts:65:48` | `plugin?.role === 'context'` |
| string | `SELL` | `libs/strategy/src/virtual-exit/collect-bindings.ts:66:69` | `node.requiredAction === 'SELL'` |
| string | `BUY` | `libs/strategy/src/virtual-exit/collect-bindings.ts:68:70` | `node.requiredAction === 'BUY'` |
| string | `EXTRACTOR` | `libs/strategy/src/virtual-exit/collect-bindings.ts:74:12` | `case 'EXTRACTOR': collect(node.pluginId, node.params, inBearSubtree); visit(node.next, inBearSubtree` |
| string | `BRANCH` | `libs/strategy/src/virtual-exit/collect-bindings.ts:78:12` | `case 'BRANCH': if (node.condition.pluginId) collect(node.condition.pluginId, undefined, inBearSubtre` |
| string | `TERMINAL` | `libs/strategy/src/virtual-exit/collect-bindings.ts:84:12` | `case 'TERMINAL': break;` |
| number | `100000` | `libs/strategy/src/wfa/walk-forward.orchestrator.ts:29:54` | `options.initialCapital ?? 100000` |
| number | `10000` | `libs/strategy/src/wfa/walk-forward.orchestrator.ts:68:64` | `(totalOverfitting / foldResults.length) * 10000` |
| number | `10000` | `libs/strategy/src/wfa/walk-forward.orchestrator.ts:68:73` | `Math.round((totalOverfitting / foldResults.length) * 10000) / 10000` |
| number | `10000` | `libs/strategy/src/wfa/wfa-stitcher.ts:141:27` | `psi * 10000` |
| number | `10000` | `libs/strategy/src/wfa/wfa-stitcher.ts:141:36` | `Math.round(psi * 10000) / 10000` |
| number | `12` | `libs/strategy/src/wfa/wfa-window-slicer.ts:15:54` | `targetMonth / 12` |
| number | `12` | `libs/strategy/src/wfa/wfa-window-slicer.ts:16:43` | `targetMonth % 12` |
| number | `12` | `libs/strategy/src/wfa/wfa-window-slicer.ts:16:49` | `(targetMonth % 12) + 12` |
| number | `12` | `libs/strategy/src/wfa/wfa-window-slicer.ts:16:55` | `((targetMonth % 12) + 12) % 12` |
| number | `12` | `libs/strategy/src/wfa/wfa-window-slicer.ts:52:54` | `options.trainDurationMonths ?? 12` |
| number | `3` | `libs/strategy/src/wfa/wfa-window-slicer.ts:53:52` | `options.testDurationMonths ?? 3` |
| string | `anchored` | `libs/strategy/src/wfa/wfa-window-slicer.ts:72:32` | `options.windowType === 'anchored'` |
| string | `rolling` | `libs/strategy/src/wfa/wfa-window-slicer.ts:100:32` | `options.windowType === 'rolling'` |
| number | `7` | `libs/timezone/src/timezone.service.ts:182:40` | `dateKey.slice(0, 7)` |
| number | `60` | `libs/timezone/src/trading-session.util.ts:29:43` | `zoned.getHours() * 60` |
| number | `6` | `libs/timezone/src/trading-session.util.ts:43:28` | `day === 6` |
| number | `60` | `libs/timezone/src/trading-session.util.ts:44:41` | `shanghai.getHours() * 60` |
| number | `6` | `libs/timezone/src/trading-session.util.ts:60:31` | `day === 6` |
| number | `4` | `libs/timezone/src/trading-session.util.ts:88:51` | `zoned.getFullYear().toString().padStart(4, '0')` |
| number | `15` | `libs/timezone/src/trading-session.util.ts:139:31` | `zoned.getHours() === 15` |
| number | `60` | `libs/timezone/src/trading-session.util.ts:160:24` | `hour * 60` |
| number | `500` | `libs/transport/src/http/http-code.ts:35:41` | `status >= 500` |
| number | `500` | `libs/transport/src/http/http-code.ts:42:16` | `status >= 500` |
| number | `400` | `libs/transport/src/http/http-exception.filter.ts:38:18` | `status === 400` |
| string | `VALIDATION_ERROR` | `libs/transport/src/http/http-exception.filter.ts:39:24` | `explicitCode === 'VALIDATION_ERROR'` |
| string | `X-Request-Id` | `libs/transport/src/http/http-exception.filter.ts:65:24` | `response.setHeader('X-Request-Id', requestId)` |
| number | `500` | `libs/transport/src/http/http-exception.filter.ts:71:49` | `return 500;` |
| number | `400` | `libs/transport/src/http/http-exception.filter.ts:79:50` | `status >= 400` |
| number | `599` | `libs/transport/src/http/http-exception.filter.ts:79:67` | `status <= 599` |
| number | `500` | `libs/transport/src/http/http-exception.filter.ts:94:19` | `status >= 500` |
| number | `500` | `libs/transport/src/http/http-exception.filter.ts:116:18` | `status < 500` |
| number | `8` | `libs/transport/src/http/http-exception.filter.ts:142:62` | `traces.length < 8` |
| string | `
Caused by: ` | `libs/transport/src/http/http-exception.filter.ts:149:22` | `traces.join('\nCaused by: ')` |
| number | `200` | `libs/transport/src/http/http-openapi.decorator.ts:37:60` | `options.status !== 200` |
| number | `204` | `libs/transport/src/http/http-openapi.decorator.ts:43:26` | `options.status === 204` |
| number | `400` | `libs/transport/src/http/http-openapi.decorator.ts:79:24` | `options.status < 400` |
| number | `599` | `libs/transport/src/http/http-openapi.decorator.ts:79:48` | `options.status > 599` |
| string | `integer` | `libs/transport/src/http/http-openapi.decorator.ts:112:31` | `type: 'integer'` |
| string | `integer` | `libs/transport/src/http/http-openapi.decorator.ts:127:31` | `type: 'integer'` |
| number | `200` | `libs/transport/src/http/http-openapi.decorator.ts:127:49` | `[200]` |
| string | `integer` | `libs/transport/src/http/http-openapi.decorator.ts:147:31` | `type: 'integer'` |
| string | `array` | `libs/transport/src/http/http-openapi.decorator.ts:159:28` | `type: 'array'` |
| number | `599` | `libs/transport/src/http/http-openapi.decorator.ts:183:61` | `status > 599` |
| string | `X-Request-Id` | `libs/transport/src/http/http-request-context.middleware.ts:13:24` | `response.setHeader('X-Request-Id', requestId)` |
| string | `/health` | `libs/transport/src/http/http-response.interceptor.ts:40:36` | `requestPath(request) === '/health'` |
| number | `200` | `libs/transport/src/http/http-response.interceptor.ts:50:27` | `response.status(200)` |
| number | `200` | `libs/transport/src/http/http-response.interceptor.ts:53:25` | `statusCode: 200` |
| number | `204` | `libs/transport/src/http/http-response.interceptor.ts:63:37` | `response.statusCode === 204` |
| string | `X-Request-Id` | `libs/transport/src/http/http-response.interceptor.ts:86:29` | `response.hasHeader('X-Request-Id')` |
| string | `X-Request-Id` | `libs/transport/src/http/http-response.interceptor.ts:87:26` | `response.setHeader('X-Request-Id', requestId)` |
| string | `?` | `libs/transport/src/http/http-response.interceptor.ts:95:29` | `request.url?.split('?')` |
| string | `VALIDATION_ERROR` | `libs/transport/src/http/http-validation-error.factory.ts:54:15` | `code: 'VALIDATION_ERROR'` |
| string | `Request validation failed` | `libs/transport/src/http/http-validation-error.factory.ts:55:18` | `message: 'Request validation failed'` |
| string | `RPC request` | `libs/transport/src/rpc/rpc-decoder.ts:15:56` | `exactRecord(value, ['meta', 'data'], 'RPC request')` |
| string | `RPC request data` | `libs/transport/src/rpc/rpc-decoder.ts:19:55` | `runDomainDecoder(dataDecoder, request.data, 'RPC request data')` |
| string | `RPC success` | `libs/transport/src/rpc/rpc-decoder.ts:36:63` | `exactRecord(value, ['ok', 'meta', 'data'], 'RPC success')` |
| string | `RPC success data` | `libs/transport/src/rpc/rpc-decoder.ts:45:9` | `runDomainDecoder( successDataDecoder, result.data, 'RPC success data', )` |
| string | `RPC rejection` | `libs/transport/src/rpc/rpc-decoder.ts:50:62` | `exactRecord(value, ['ok', 'meta', 'error'], 'RPC rejection')` |
| string | `RPC rejection error` | `libs/transport/src/rpc/rpc-decoder.ts:57:5` | `recordWithAllowedKeys( result.error, ['code'], ['data'], 'RPC rejection error', )` |
| string | `RPC error code` | `libs/transport/src/rpc/rpc-decoder.ts:59:63` | `runDomainDecoder(errorCodeDecoder, error.code, 'RPC error code')` |
| string | `RPC error data` | `libs/transport/src/rpc/rpc-decoder.ts:74:15` | `runDomainDecoder( errorDataDecoder as RpcDomainDecoder<TErrorData>, error.data, 'RPC error data', )` |
| string | `RPC meta` | `libs/transport/src/rpc/rpc-decoder.ts:83:54` | `exactRecord(value, ['correlationId'], 'RPC meta')` |
| string | `RPC request validation failed` | `libs/transport/src/rpc/rpc-envelope.ts:106:11` | `super('RPC request validation failed')` |
| number | `8` | `libs/transport/src/rpc/rpc-exception.filter.ts:84:62` | `traces.length < 8` |
| string | `
Caused by: ` | `libs/transport/src/rpc/rpc-exception.filter.ts:91:22` | `traces.join('\nCaused by: ')` |
| string | `[object Object]` | `libs/utils/src/error.util.ts:26:20` | `str !== '[object Object]'` |
| string | `?` | `libs/utils/src/utils.service.ts:36:32` | `url.split('?')` |
| string | `duan` | `libs/visual-command/src/adapters/chan-swing.util.ts:25:17` | `units === 'duan'` |
| number | `3` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:48:36` | `klines.length < 3` |
| string | `line` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:105:17` | `type: 'line'` |
| string | `chan_bi` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:106:18` | `layer: 'chan_bi'` |
| string | `solid` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:115:18` | `style: 'solid'` |
| string | `band` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:155:17` | `type: 'band'` |
| string | `chan_zs_bi` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:156:18` | `layer: 'chan_zs_bi'` |
| string | `line` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:217:17` | `type: 'line'` |
| string | `chan_duan` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:218:18` | `layer: 'chan_duan'` |
| string | `solid` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:227:18` | `style: 'solid'` |
| string | `band` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:272:17` | `type: 'band'` |
| string | `chan_zs_duan` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:273:18` | `layer: 'chan_zs_duan'` |
| number | `3` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:300:37` | `bis.length >= 3` |
| string | `text` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:330:17` | `type: 'text'` |
| string | `chan_bsp_bi` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:331:18` | `layer: 'chan_bsp_bi'` |
| number | `3` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:343:27` | `duans.length >= 3` |
| string | `text` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:378:19` | `type: 'text'` |
| string | `chan_bsp_duan` | `libs/visual-command/src/adapters/chan-visual.adapter.ts:379:20` | `layer: 'chan_bsp_duan'` |
| string | `0.236` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:72:18` | `upper: '0.236'` |
| string | `0.382` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:72:34` | `lower: '0.382'` |
| string | `0.382` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:73:18` | `upper: '0.382'` |
| string | `0.5` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:73:34` | `lower: '0.5'` |
| string | `0.5` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:74:18` | `upper: '0.5'` |
| string | `0.618` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:74:32` | `lower: '0.618'` |
| string | `0.618` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:75:18` | `upper: '0.618'` |
| string | `0.786` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:75:34` | `lower: '0.786'` |
| string | `0.786` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:76:18` | `upper: '0.786'` |
| string | `band` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:91:19` | `type: 'band'` |
| string | `fibonacci` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:92:20` | `layer: 'fibonacci'` |
| string | `line` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:115:15` | `type: 'line'` |
| string | `fibonacci` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:116:16` | `layer: 'fibonacci'` |
| number | `1.5` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:125:55` | `ratioStr === '0' \|\| ratioStr === '1' ? 1.5 : 1` |
| string | `text` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:132:17` | `type: 'text'` |
| string | `fibonacci` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:133:18` | `layer: 'fibonacci'` |
| string | `above` | `libs/visual-command/src/adapters/fibonacci-visual.adapter.ts:139:21` | `position: 'above'` |
| string | `band` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:79:19` | `type: 'band'` |
| string | `pa_fvg` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:80:20` | `layer: 'pa_fvg'` |
| string | `solid` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:89:20` | `style: 'solid'` |
| string | `line` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:99:19` | `type: 'line'` |
| string | `pa_fvg_ce` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:100:20` | `layer: 'pa_fvg_ce'` |
| string | `dashed` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:109:20` | `style: 'dashed'` |
| string | `line` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:123:19` | `type: 'line'` |
| string | `pa_projection` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:124:20` | `layer: 'pa_projection'` |
| string | `dotted` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:133:20` | `style: 'dotted'` |
| string | `icon` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:151:17` | `type: 'icon'` |
| string | `pa_pin` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:152:18` | `layer: 'pa_pin'` |
| string | `text` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:164:17` | `type: 'text'` |
| string | `pa_pin` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:165:18` | `layer: 'pa_pin'` |
| string | `up` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:182:41` | `neck.direction === 'up'` |
| number | `10` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:189:54` | `neck.breakout.breakoutIndex + 10` |
| string | `line` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:197:17` | `type: 'line'` |
| string | `pa_neckline` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:198:18` | `layer: 'pa_neckline'` |
| string | `solid` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:207:18` | `style: 'solid'` |
| string | `line` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:217:19` | `type: 'line'` |
| string | `pa_neckline` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:218:20` | `layer: 'pa_neckline'` |
| string | `dashed` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:227:20` | `style: 'dashed'` |
| string | `line` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:238:17` | `type: 'line'` |
| string | `pa_neckline` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:239:18` | `layer: 'pa_neckline'` |
| string | `#8b5cf6` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:246:18` | `color: '#8b5cf6'` |
| string | `dotted` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:248:18` | `style: 'dotted'` |
| string | `line` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:262:17` | `type: 'line'` |
| string | `pa_neckline` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:263:18` | `layer: 'pa_neckline'` |
| string | `#3b82f6` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:270:18` | `color: '#3b82f6'` |
| string | `dashed` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:272:18` | `style: 'dashed'` |
| string | `line` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:278:17` | `type: 'line'` |
| string | `pa_neckline` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:279:18` | `layer: 'pa_neckline'` |
| string | `#a855f7` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:286:18` | `color: '#a855f7'` |
| string | `dotted` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:288:18` | `style: 'dotted'` |
| string | `text` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:295:17` | `type: 'text'` |
| string | `pa_neckline` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:296:18` | `layer: 'pa_neckline'` |
| string | `#3b82f6` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:301:18` | `color: '#3b82f6'` |
| string | `text` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:308:17` | `type: 'text'` |
| string | `pa_neckline` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:309:18` | `layer: 'pa_neckline'` |
| string | `#a855f7` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:314:18` | `color: '#a855f7'` |
| string | `band` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:323:19` | `type: 'band'` |
| string | `pa_neckline` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:324:20` | `layer: 'pa_neckline'` |
| string | `solid` | `libs/visual-command/src/adapters/pa-visual.adapter.ts:335:20` | `style: 'solid'` |
| string | `chan_zs` | `libs/visual-command/src/visual-command.service.ts:52:20` | `layerSet.has('chan_zs')` |
| string | `chan_zs_bi` | `libs/visual-command/src/visual-command.service.ts:53:20` | `layerSet.has('chan_zs_bi')` |
| string | `chan_zs_duan` | `libs/visual-command/src/visual-command.service.ts:54:20` | `layerSet.has('chan_zs_duan')` |
| string | `chan_bsp` | `libs/visual-command/src/visual-command.service.ts:57:20` | `layerSet.has('chan_bsp')` |
| string | `chan_bsp_bi` | `libs/visual-command/src/visual-command.service.ts:58:20` | `layerSet.has('chan_bsp_bi')` |
| string | `chan_bsp_duan` | `libs/visual-command/src/visual-command.service.ts:59:20` | `layerSet.has('chan_bsp_duan')` |
| string | `chan` | `libs/visual-command/src/visual-command.service.ts:63:20` | `layerSet.has('chan')` |
| string | `chan_bi` | `libs/visual-command/src/visual-command.service.ts:64:20` | `layerSet.has('chan_bi')` |
| string | `chan_duan` | `libs/visual-command/src/visual-command.service.ts:65:20` | `layerSet.has('chan_duan')` |
| string | `chan` | `libs/visual-command/src/visual-command.service.ts:71:34` | `layerSet.has('chan')` |
| string | `chan_bi` | `libs/visual-command/src/visual-command.service.ts:71:57` | `layerSet.has('chan_bi')` |
| string | `chan` | `libs/visual-command/src/visual-command.service.ts:72:36` | `layerSet.has('chan')` |
| string | `chan_duan` | `libs/visual-command/src/visual-command.service.ts:72:59` | `layerSet.has('chan_duan')` |
| string | `chan` | `libs/visual-command/src/visual-command.service.ts:73:40` | `layerSet.has('chan')` |
| string | `chan` | `libs/visual-command/src/visual-command.service.ts:74:35` | `layerSet.has('chan')` |
| string | `fibonacci` | `libs/visual-command/src/visual-command.service.ts:80:22` | `layerSet.has('fibonacci')` |
| string | `pa_neckline` | `libs/visual-command/src/visual-command.service.ts:86:40` | `layerSet.has('pa_neckline')` |
| string | `pa` | `libs/visual-command/src/visual-command.service.ts:88:20` | `layerSet.has('pa')` |
| string | `pa_fvg` | `libs/visual-command/src/visual-command.service.ts:89:20` | `layerSet.has('pa_fvg')` |
| string | `pa_pin` | `libs/visual-command/src/visual-command.service.ts:90:20` | `layerSet.has('pa_pin')` |
| string | `pa_projection` | `libs/visual-command/src/visual-command.service.ts:91:20` | `layerSet.has('pa_projection')` |
| string | `pa` | `libs/visual-command/src/visual-command.service.ts:96:35` | `layerSet.has('pa')` |
| string | `pa_fvg` | `libs/visual-command/src/visual-command.service.ts:96:56` | `layerSet.has('pa_fvg')` |
| string | `pa` | `libs/visual-command/src/visual-command.service.ts:97:39` | `layerSet.has('pa')` |
| string | `pa_fvg` | `libs/visual-command/src/visual-command.service.ts:97:60` | `layerSet.has('pa_fvg')` |
| string | `pa` | `libs/visual-command/src/visual-command.service.ts:98:39` | `layerSet.has('pa')` |
| string | `pa_pin` | `libs/visual-command/src/visual-command.service.ts:98:60` | `layerSet.has('pa_pin')` |
| string | `pa` | `libs/visual-command/src/visual-command.service.ts:99:43` | `layerSet.has('pa')` |
| string | `pa_projection` | `libs/visual-command/src/visual-command.service.ts:100:26` | `layerSet.has('pa_projection')` |
| string | `pa` | `libs/visual-command/src/visual-command.service.ts:102:41` | `layerSet.has('pa')` |
| number | `10` | `tools/inspect-pa-indicators.ts:31:53` | `bars[0].time.toISOString().slice(0, 10)` |
| number | `10` | `tools/inspect-pa-indicators.ts:31:112` | `bars[bars.length - 1].time.toISOString().slice(0, 10)` |
| number | `0.55` | `tools/inspect-pa-indicators.ts:71:60` | `minWickRatio: 0.55` |
| string | `日线 1d` | `tools/inspect-pa-indicators.ts:186:17` | `inspectPeriod('日线 1d', '000001_1d.json')` |
| string | `000001_1d.json` | `tools/inspect-pa-indicators.ts:186:26` | `inspectPeriod('日线 1d', '000001_1d.json')` |
| string | `30分钟 30m` | `tools/inspect-pa-indicators.ts:189:17` | `inspectPeriod('30分钟 30m', '000001_30m.json', 2500)` |
| string | `000001_30m.json` | `tools/inspect-pa-indicators.ts:189:29` | `inspectPeriod('30分钟 30m', '000001_30m.json', 2500)` |
| number | `2500` | `tools/inspect-pa-indicators.ts:189:48` | `inspectPeriod('30分钟 30m', '000001_30m.json', 2500)` |
| string | `5分钟 5m` | `tools/inspect-pa-indicators.ts:192:17` | `inspectPeriod('5分钟 5m', '000001_5m.json', 2500)` |
| string | `000001_5m.json` | `tools/inspect-pa-indicators.ts:192:27` | `inspectPeriod('5分钟 5m', '000001_5m.json', 2500)` |
| number | `2500` | `tools/inspect-pa-indicators.ts:192:45` | `inspectPeriod('5分钟 5m', '000001_5m.json', 2500)` |
| string | `, ` | `tools/market-data-import/etf-basic-import.ts:186:69` | `missing.join(', ')` |
| string | `, ` | `tools/market-data-import/etf-basic-import.ts:244:63` | `missingColumns.join(', ')` |
| string | `, ` | `tools/market-data-import/etf-basic-import.ts:478:122` | `result.missingSecurities.map((m) => m.canonicalCode).join(', ')` |
| string | `, ` | `tools/market-data-import/etf-daily-import.ts:305:69` | `missing.join(', ')` |
| string | `, ` | `tools/market-data-import/etf-daily-import.ts:360:65` | `missingColumns.join(', ')` |
| string | `..` | `tools/market-data-import/etf-daily-import.ts:563:27` | `relative.startsWith('..')` |
| string | `, ` | `tools/market-data-import/etf-daily-import.ts:734:122` | `result.missingSecurities.map((m) => m.canonicalCode).join(', ')` |
| string | `Skipped by --no-regime flag.` | `tools/research/sector-ignition/regime-loader.ts:587:15` | `note: 'Skipped by --no-regime flag.'` |
| string | `, ` | `tools/research/sector-ignition/report-renderer.ts:205:84` | `gate.failedGateCodes.join(', ')` |
| string | `- Footnote: `2019–2024` reflects `IS (80% Tracks)` and `2025–2026` reflects `Temporal OOS (All Tracks)`; reference capital (`10 × 1M CNY`) resets at the start of each calendar year, and closed legs (including cross-year holdings) are counted in their realized `exitDate` year.` | `tools/research/sector-ignition/report-renderer.ts:258:5` | `lines.push( EMPTY_STRING, '- Footnote: `2019–2024` reflects `IS (80% Tracks)` and `2025–2026` reflec` |
| string | `- Table 6.3 skipped cleanly without affecting Sections 1–5 or Tables 6.1–6.2.` | `tools/research/sector-ignition/report-renderer.ts:299:7` | `lines.push( `- Regime Slicing Status: \`${status}\` (${note})`, '- Table 6.3 skipped cleanly without` |
| string | `, ` | `tools/research/sector-ignition/run-sector-ignition.ts:266:69` | `PHASE2_STUDY_GRID.map((v) => v.variantId).join(', ')` |
| string | `all` | `tools/strategy-dev/benchmark_2005.ts:50:50` | `targetRun === 'all'` |
| number | `1000` | `tools/strategy-dev/benchmark_2005.ts:71:47` | `(Date.now() - t0) / 1000` |
| string | `../.data/kline` | `tools/strategy-dev/pa-kline-loader.ts:34:59` | `path.resolve(__dirname, '../.data/kline')` |
| number | `8` | `tools/strategy-dev/panel-loader.ts:51:31` | `value.toFixed(8)` |
| string | `qmt` | `tools/strategy-dev/panel-loader.ts:58:24` | `candidate === 'qmt'` |
| string | `tdx` | `tools/strategy-dev/panel-loader.ts:58:47` | `candidate === 'tdx'` |
| string | `complete` | `tools/strategy-dev/panel-loader.ts:80:13` | `type: 'complete'` |
| string | `priority` | `tools/strategy-dev/panel-loader.ts:215:32` | `kind: 'priority'` |
| string | `000001` | `tools/strategy-dev/panel-loader.ts:254:28` | `targetCode === '000001'` |
| string | `exit` | `tools/strategy-dev/panel-loader.ts:386:21` | `signalKind: 'exit'` |
| string | `RISK_CUT` | `tools/strategy-dev/panel-loader.ts:393:17` | `intent: 'RISK_CUT'` |
| string | `VIRTUAL_EXIT` | `tools/strategy-dev/panel-loader.ts:399:21` | `signalType: 'VIRTUAL_EXIT'` |
| string | `SIGNAL_EMITTED` | `tools/strategy-dev/panel-loader.ts:402:19` | `status: 'SIGNAL_EMITTED'` |
| string | `SELL` | `tools/strategy-dev/panel-loader.ts:403:19` | `action: 'SELL'` |
| string | `VIRTUAL_EXIT` | `tools/strategy-dev/panel-loader.ts:404:22` | `signalTag: 'VIRTUAL_EXIT'` |
| string | `SELL` | `tools/strategy-dev/panel-loader.ts:413:19` | `action: 'SELL'` |
| string | `VIRTUAL_EXIT` | `tools/strategy-dev/panel-loader.ts:414:22` | `signalTag: 'VIRTUAL_EXIT'` |
| number | `1000` | `tools/strategy-dev/panel-loader.ts:450:50` | `Math.round(Number(p.totalEquityLi)) / 1000` |
| string | `.json` | `tools/strategy-dev/preset-loader.ts:79:39` | `file.endsWith('.json')` |
| string | `decision_flow` | `tools/strategy-dev/preset-loader.ts:118:17` | `kind: 'decision_flow'` |
| string | `active` | `tools/strategy-dev/preset-loader.ts:119:19` | `status: 'active'` |
| number | `5` | `tools/strategy-dev/preset-loader.ts:124:16` | `[5, 15, 30, 60, 1440]` |
| number | `15` | `tools/strategy-dev/preset-loader.ts:124:19` | `[5, 15, 30, 60, 1440]` |
| number | `30` | `tools/strategy-dev/preset-loader.ts:124:23` | `[5, 15, 30, 60, 1440]` |
| number | `60` | `tools/strategy-dev/preset-loader.ts:124:27` | `[5, 15, 30, 60, 1440]` |
| number | `1440` | `tools/strategy-dev/preset-loader.ts:124:31` | `[5, 15, 30, 60, 1440]` |
| string | `k.json` | `tools/strategy-dev/provider.ts:114:61` | `path.join(baseDir, options.caseKey, 'k.json')` |
| string | `, ` | `tools/strategy-dev/provider.ts:122:66` | `FIXTURE_DIRS.join(', ')` |
| string | `, ` | `tools/strategy-dev/provider.ts:167:19` | `listAvailableDatasets() .map((d) => d.key) .join(', ')` |
| string | `k.json` | `tools/strategy-dev/provider.ts:214:54` | `path.join(baseDir, ent.name, 'k.json')` |
| string | `meta.json` | `tools/strategy-dev/provider.ts:219:61` | `path.join(baseDir, ent.name, 'meta.json')` |
| string | `fixture` | `tools/strategy-dev/provider.ts:231:21` | `type: 'fixture'` |
| string | `.json` | `tools/strategy-dev/provider.ts:249:24` | `f.endsWith('.json')` |
| string | `.json` | `tools/strategy-dev/provider.ts:250:35` | `f.replace('.json', '')` |
| string | `cache` | `tools/strategy-dev/provider.ts:254:19` | `type: 'cache'` |
| string | `.json` | `tools/strategy-dev/provider.ts:255:28` | `f.replace('.json', '')` |
| string | `meta.json` | `tools/strategy-dev/provider.ts:277:53` | `path.join(baseDir, ent.name, 'meta.json')` |
| string | `k.json` | `tools/strategy-dev/provider.ts:285:49` | `path.join(baseDir, ent.name, 'k.json')` |
| string | `case` | `tools/strategy-dev/runner.ts:59:26` | `getArg('case')` |
| string | `caseKey` | `tools/strategy-dev/runner.ts:59:44` | `getArg('caseKey')` |
| string | `code` | `tools/strategy-dev/runner.ts:60:23` | `getArg('code')` |
| string | `period` | `tools/strategy-dev/runner.ts:61:25` | `getArg('period')` |
| string | `subPeriod` | `tools/strategy-dev/runner.ts:62:28` | `getArg('subPeriod')` |
| string | `sub` | `tools/strategy-dev/runner.ts:62:51` | `getArg('sub')` |
| string | `parentPeriod` | `tools/strategy-dev/runner.ts:63:31` | `getArg('parentPeriod')` |
| string | `parent` | `tools/strategy-dev/runner.ts:63:57` | `getArg('parent')` |
| string | `capital` | `tools/strategy-dev/runner.ts:64:36` | `getArg('capital')` |
| number | `100000` | `tools/strategy-dev/runner.ts:72:50` | `Number(initialCapitalStr) \|\| 100000` |
| number | `30` | `tools/strategy-dev/runner.ts:76:55` | `fallback = 30` |
| number | `30` | `tools/strategy-dev/runner.ts:111:51` | `resolvePeriod(options.period, 30)` |
| number | `100000` | `tools/strategy-dev/runner.ts:115:49` | `options.initialCapital ?? 100_000` |
| number | `10` | `tools/strategy-dev/runner.ts:132:70` | `new Date(klines[0]!.time).toISOString().substring(0, 10)` |
| number | `10` | `tools/strategy-dev/runner.ts:132:148` | `new Date(klines[klines.length - 1]!.time).toISOString().substring(0, 10)` |
| string | `decision_flow` | `tools/strategy-dev/runner.ts:145:13` | `kind: 'decision_flow'` |
| number | `60` | `tools/strategy-dev/runner.ts:146:52` | `requiredBarCount: 60` |
| string | `assumed_close` | `tools/strategy-dev/runner.ts:262:20` | `executionMode: 'assumed_close'` |
| string | `ISOLATED` | `tools/strategy-dev/runner.ts:264:19` | `cashPoolMode: 'ISOLATED'` |
| number | `0.0005` | `tools/strategy-dev/runner.ts:267:20` | `slippageRatio: 0.0005` |
| number | `19` | `tools/strategy-dev/runner.ts:297:61` | `s.signalTime.replace('T', ' ').substring(0, 19)` |
| number | `19` | `tools/strategy-dev/runner.ts:300:25` | `(s.pivotTime ?? s.signalTime) .replace('T', ' ') .substring(0, 19)` |
| string | `Forbidden: Strategy simulation suite is strictly restricted to local development environment and disabled in production.` | `tools/strategy-dev/server.ts:125:11` | `error: 'Forbidden: Strategy simulation suite is strictly restricted to local development environment` |
| string | `.json` | `tools/strategy-dev/server.ts:213:39` | `file.endsWith('.json')` |
| string | `latest-dump.json` | `tools/strategy-dev/server.ts:213:60` | `file !== 'latest-dump.json'` |
| string | `complete` | `tools/strategy-dev/server.ts:279:11` | `type: 'complete'` |
| string | `上证指数 30m 缠论形态增强买卖点回测 (无止损止盈)` | `tools/strategy-dev/server.ts:382:19` | `strategyName: '上证指数 30m 缠论形态增强买卖点回测 (无止损止盈)'` |
| string | `completed` | `tools/strategy-dev/server.ts:384:13` | `status: 'completed'` |
| string | `qmt` | `tools/strategy-dev/server.ts:385:13` | `source: 'qmt'` |
| number | `30` | `tools/strategy-dev/server.ts:387:13` | `period: 30` |
| string | `2025-07-03T05:30:00.000Z` | `tools/strategy-dev/server.ts:388:16` | `startDate: '2025-07-03T05:30:00.000Z'` |
| string | `2026-09-24T07:00:00.000Z` | `tools/strategy-dev/server.ts:389:14` | `endDate: '2026-09-24T07:00:00.000Z'` |
| number | `51` | `tools/strategy-dev/server.ts:390:18` | `signalCount: 51` |
| string | `2026-09-25T05:00:00.000Z` | `tools/strategy-dev/server.ts:392:16` | `startedAt: '2026-09-25T05:00:00.000Z'` |
| string | `2026-09-25T05:00:02.000Z` | `tools/strategy-dev/server.ts:393:18` | `completedAt: '2026-09-25T05:00:02.000Z'` |
| string | `2026-09-25T05:00:00.000Z` | `tools/strategy-dev/server.ts:394:16` | `createdAt: '2026-09-25T05:00:00.000Z'` |
| string | `上证指数 日线 缠论形态增强买卖点回测 (无止损止盈)` | `tools/strategy-dev/server.ts:399:19` | `strategyName: '上证指数 日线 缠论形态增强买卖点回测 (无止损止盈)'` |
| string | `completed` | `tools/strategy-dev/server.ts:401:13` | `status: 'completed'` |
| string | `qmt` | `tools/strategy-dev/server.ts:402:13` | `source: 'qmt'` |
| number | `1440` | `tools/strategy-dev/server.ts:404:13` | `period: 1440` |
| string | `2015-01-01T00:00:00.000Z` | `tools/strategy-dev/server.ts:405:16` | `startDate: '2015-01-01T00:00:00.000Z'` |
| string | `2026-10-13T16:00:00.000Z` | `tools/strategy-dev/server.ts:406:14` | `endDate: '2026-10-13T16:00:00.000Z'` |
| number | `10` | `tools/strategy-dev/server.ts:407:18` | `signalCount: 10` |
| string | `2026-09-25T04:50:00.000Z` | `tools/strategy-dev/server.ts:409:16` | `startedAt: '2026-09-25T04:50:00.000Z'` |
| string | `2026-09-25T04:50:01.000Z` | `tools/strategy-dev/server.ts:410:18` | `completedAt: '2026-09-25T04:50:01.000Z'` |
| string | `2026-09-25T04:50:00.000Z` | `tools/strategy-dev/server.ts:411:16` | `createdAt: '2026-09-25T04:50:00.000Z'` |
| number | `3` | `tools/strategy-dev/server.ts:414:9` | `id: 3` |
| string | `上证指数 5m 缠论形态增强买卖点回测 (无止损止盈)` | `tools/strategy-dev/server.ts:416:19` | `strategyName: '上证指数 5m 缠论形态增强买卖点回测 (无止损止盈)'` |
| string | `completed` | `tools/strategy-dev/server.ts:418:13` | `status: 'completed'` |
| string | `qmt` | `tools/strategy-dev/server.ts:419:13` | `source: 'qmt'` |
| number | `5` | `tools/strategy-dev/server.ts:421:13` | `period: 5` |
| string | `2025-07-03T05:30:00.000Z` | `tools/strategy-dev/server.ts:422:16` | `startDate: '2025-07-03T05:30:00.000Z'` |
| string | `2026-09-24T07:00:00.000Z` | `tools/strategy-dev/server.ts:423:14` | `endDate: '2026-09-24T07:00:00.000Z'` |
| number | `4` | `tools/strategy-dev/server.ts:424:18` | `signalCount: 4` |
| string | `2026-09-25T04:45:00.000Z` | `tools/strategy-dev/server.ts:426:16` | `startedAt: '2026-09-25T04:45:00.000Z'` |
| string | `2026-09-25T04:45:01.000Z` | `tools/strategy-dev/server.ts:427:18` | `completedAt: '2026-09-25T04:45:01.000Z'` |
| string | `2026-09-25T04:45:00.000Z` | `tools/strategy-dev/server.ts:428:16` | `createdAt: '2026-09-25T04:45:00.000Z'` |
| string | `backtest-results` | `tools/strategy-dev/server.ts:433:51` | `path.join(PRIVATE_DATA_DIR, 'backtest-results')` |
| number | `101` | `tools/strategy-dev/server.ts:441:22` | `runIdCounter = 101` |
| string | `_manifest.json` | `tools/strategy-dev/server.ts:444:41` | `path.join(dir, '_manifest.json')` |
| string | `~` | `tools/strategy-dev/server.ts:450:16` | `windowStr .split('~')` |
| string | `+08` | `tools/strategy-dev/server.ts:453:37` | `startRaw.replace('+08', '+08:00')` |
| string | `+08:00` | `tools/strategy-dev/server.ts:453:44` | `startRaw.replace('+08', '+08:00')` |
| string | `+08` | `tools/strategy-dev/server.ts:456:35` | `endRaw.replace('+08', '+08:00')` |
| string | `+08:00` | `tools/strategy-dev/server.ts:456:42` | `endRaw.replace('+08', '+08:00')` |
| number | `30` | `tools/strategy-dev/server.ts:458:51` | `manifest.evaluationPeriod \|\| 30` |
| string | `signals` | `tools/strategy-dev/server.ts:464:11` | `path.join( dir, 'signals', `${item.run}_signals.json`, )` |
| string | `def23` | `tools/strategy-dev/server.ts:483:32` | `item.run.includes('def23')` |
| number | `23` | `tools/strategy-dev/server.ts:484:17` | `item.run.includes('def23') ? 23 : item.run.includes('def3') ? 3 : item.run.includes('squeeze') ? 5 :` |
| string | `def3` | `tools/strategy-dev/server.ts:485:35` | `item.run.includes('def3')` |
| number | `3` | `tools/strategy-dev/server.ts:486:19` | `item.run.includes('def3') ? 3 : item.run.includes('squeeze') ? 5 : item.run.includes('vpci') ? 6 : 2` |
| string | `squeeze` | `tools/strategy-dev/server.ts:487:37` | `item.run.includes('squeeze')` |
| number | `5` | `tools/strategy-dev/server.ts:488:21` | `item.run.includes('squeeze') ? 5 : item.run.includes('vpci') ? 6 : 2` |
| string | `vpci` | `tools/strategy-dev/server.ts:489:39` | `item.run.includes('vpci')` |
| number | `6` | `tools/strategy-dev/server.ts:490:23` | `item.run.includes('vpci') ? 6 : 2` |
| string | `completed` | `tools/strategy-dev/server.ts:494:19` | `status: 'completed'` |
| string | `qmt` | `tools/strategy-dev/server.ts:495:19` | `source: 'qmt'` |
| number | `20` | `tools/strategy-dev/server.ts:510:48` | `item.totalReturn / 20` |
| number | `10000` | `tools/strategy-dev/server.ts:510:54` | `(item.totalReturn / 20) * 10000` |
| number | `10000` | `tools/strategy-dev/server.ts:510:63` | `Math.round((item.totalReturn / 20) * 10000) / 10000` |
| string | `.json` | `tools/strategy-dev/server.ts:796:55` | `f.endsWith('.json')` |
| number | `422` | `tools/strategy-dev/server.ts:813:7` | `new DevBacktestRequestError( 422, 'DEFINITION_EXPORT_INVALID', `存量定义导出文件缺少 rule 字段: ${latest}，请重新执行 ` |
| string | `.json` | `tools/strategy-dev/server.ts:822:34` | `latest.replace('.json', '')` |
| string | `plugin.chan.bsp` | `tools/strategy-dev/server.ts:832:20` | `pluginId === 'plugin.chan.bsp'` |
| number | `60` | `tools/strategy-dev/server.ts:836:31` | `params.requiredBarCount = 60` |
| string | `GUARD` | `tools/strategy-dev/server.ts:842:11` | `type: 'GUARD'` |
| string | `BOTH` | `tools/strategy-dev/server.ts:846:21` | `requiredAction: 'BOTH'` |
| string | `TERMINAL` | `tools/strategy-dev/server.ts:849:13` | `type: 'TERMINAL'` |
| string | `INHERIT` | `tools/strategy-dev/server.ts:850:15` | `action: 'INHERIT'` |
| string | `TERMINAL` | `tools/strategy-dev/server.ts:856:13` | `type: 'TERMINAL'` |
| string | `ABORT` | `tools/strategy-dev/server.ts:857:15` | `action: 'ABORT'` |
| string | `未满足因子确认条件` | `tools/strategy-dev/server.ts:858:15` | `reason: '未满足因子确认条件'` |
| string | `full_resonance` | `tools/strategy-dev/server.ts:874:16` | `mode === 'full_resonance'` |
| string | `enhanced` | `tools/strategy-dev/server.ts:874:45` | `mode === 'enhanced'` |
| number | `3` | `tools/strategy-dev/server.ts:874:64` | `return 3;` |
| string | `composite` | `tools/strategy-dev/server.ts:875:16` | `mode === 'composite'` |
| string | `tactics` | `tools/strategy-dev/server.ts:875:40` | `mode === 'tactics'` |
| string | `single` | `tools/strategy-dev/server.ts:888:16` | `mode === 'single'` |
| number | `422` | `tools/strategy-dev/server.ts:896:7` | `new DevBacktestRequestError( 422, 'PRESET_NOT_FOUND', `未找到内置预设 ${definitionId} —— 开源仓仅内置 1（纯原典缠论）。` ` |
| string | `2/3 需挂载私有仓 market-data/presets，或改用 strategyDefinitionId 走存量定义重放` | `tools/strategy-dev/server.ts:899:9` | ``未找到内置预设 ${definitionId} —— 开源仓仅内置 1（纯原典缠论）。` + `2/3 需挂载私有仓 market-data/presets，或改用 strategyDefiniti` |
| number | `422` | `tools/strategy-dev/server.ts:967:7` | `new DevBacktestRequestError( 422, 'DEFINITION_NOT_FOUND', `本地未找到定义 ${options.strategyDefinitionId} 的` |
| string | `single` | `tools/strategy-dev/server.ts:979:24` | `options.mode === 'single'` |
| number | `422` | `tools/strategy-dev/server.ts:1076:9` | `new DevBacktestRequestError( 422, 'DATA_MISSING', `本地未找到 ${options.code} 周期 ${periodName} 行情数据（多周期回放` |
| string | `composite` | `tools/strategy-dev/server.ts:1169:25` | `options.mode === 'composite'` |
| string | `full_resonance` | `tools/strategy-dev/server.ts:1170:26` | `options.mode === 'full_resonance'` |
| string | `enhanced` | `tools/strategy-dev/server.ts:1171:26` | `options.mode === 'enhanced'` |
| number | `3` | `tools/strategy-dev/server.ts:1173:42` | `options.strategyDefinitionId === 3` |
| string | `ISOLATED` | `tools/strategy-dev/server.ts:1204:19` | `cashPoolMode: 'ISOLATED'` |
| number | `50` | `tools/strategy-dev/server.ts:1213:30` | `tickYieldCounter % 50` |
| string | `/v1/indicators/k` | `tools/strategy-dev/server.ts:1356:24` | `pathname.endsWith('/v1/indicators/k')` |
| string | `/indicators/k` | `tools/strategy-dev/server.ts:1357:25` | `pathname.endsWith('/indicators/k')` |
| string | `/v1/chan/merge-k` | `tools/strategy-dev/server.ts:1419:25` | `pathname.endsWith('/v1/chan/merge-k')` |
| number | `200` | `tools/strategy-dev/server.ts:1447:25` | `sendJson(res, [], 200)` |
| string | `/v1/visual/commands` | `tools/strategy-dev/server.ts:1453:25` | `pathname.endsWith('/v1/visual/commands')` |
| string | `/v1/simulation/` | `tools/strategy-dev/server.ts:1522:25` | `pathname.includes('/v1/simulation/')` |
| string | `/v1/simulation/start` | `tools/strategy-dev/server.ts:1529:25` | `pathname.endsWith('/v1/simulation/start')` |
| string | `/v1/simulation/stream` | `tools/strategy-dev/server.ts:1757:25` | `pathname.endsWith('/v1/simulation/stream')` |
| number | `404` | `tools/strategy-dev/server.ts:1762:21` | `res.writeHead(404, { 'Content-Type': 'text/plain' })` |
| number | `200` | `tools/strategy-dev/server.ts:1767:19` | `res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache, no-transform',` |
| string | `no-cache, no-transform` | `tools/strategy-dev/server.ts:1769:24` | `'Cache-Control': 'no-cache, no-transform'` |
| string | `no` | `tools/strategy-dev/server.ts:1772:28` | `'X-Accel-Buffering': 'no'` |
| string | `: stream-connected

` | `tools/strategy-dev/server.ts:1774:15` | `res.write(': stream-connected\n\n')` |
| string | `: ping

` | `tools/strategy-dev/server.ts:1805:19` | `res.write(': ping\n\n')` |
| string | `/v1/simulation/control` | `tools/strategy-dev/server.ts:1824:25` | `pathname.endsWith('/v1/simulation/control')` |
| string | `/v1/simulation/stop` | `tools/strategy-dev/server.ts:1860:25` | `pathname.endsWith('/v1/simulation/stop')` |
| string | `completed` | `tools/strategy-dev/server.ts:1873:64` | `status: 'completed'` |
| string | `/v1/simulation/dump` | `tools/strategy-dev/server.ts:1887:25` | `pathname.endsWith('/v1/simulation/dump')` |
| string | `No active simulation session found` | `tools/strategy-dev/server.ts:1897:30` | `error: 'No active simulation session found'` |
| number | `404` | `tools/strategy-dev/server.ts:1897:70` | `sendJson(res, { error: 'No active simulation session found' }, 404)` |
| string | `../../.data/simulation-dumps` | `tools/strategy-dev/server.ts:1942:49` | `path.resolve(__dirname, '../../.data/simulation-dumps')` |
| string | `latest-dump.json` | `tools/strategy-dev/server.ts:1947:30` | `path.join(dumpDir, 'latest-dump.json')` |
| number | `500` | `tools/strategy-dev/server.ts:1966:45` | `sendJson(res, { error: err.message }, 500)` |
| string | `/v1/strategies` | `tools/strategy-dev/server.ts:1972:25` | `pathname.endsWith('/v1/strategies')` |
| string | `纯原典缠论买卖点策略树` | `tools/strategy-dev/server.ts:1987:15` | `name: '纯原典缠论买卖点策略树'` |
| string | `100% 遵照标准缠论一/二/三类买卖点形态进出场，彻底移除所有外挂指标与硬止损止盈` | `tools/strategy-dev/server.ts:1989:11` | `description: '100% 遵照标准缠论一/二/三类买卖点形态进出场，彻底移除所有外挂指标与硬止损止盈'` |
| string | `decision_flow` | `tools/strategy-dev/server.ts:1990:15` | `kind: 'decision_flow'` |
| string | `active` | `tools/strategy-dev/server.ts:1991:17` | `status: 'active'` |
| number | `5` | `tools/strategy-dev/server.ts:1993:22` | `[1, 5, 15, 30, 60, 1440]` |
| number | `15` | `tools/strategy-dev/server.ts:1993:25` | `[1, 5, 15, 30, 60, 1440]` |
| number | `30` | `tools/strategy-dev/server.ts:1993:29` | `[1, 5, 15, 30, 60, 1440]` |
| number | `60` | `tools/strategy-dev/server.ts:1993:33` | `[1, 5, 15, 30, 60, 1440]` |
| number | `1440` | `tools/strategy-dev/server.ts:1993:37` | `[1, 5, 15, 30, 60, 1440]` |
| number | `3` | `tools/strategy-dev/server.ts:2013:20` | `stratId === 3` |
| string | `both` | `tools/strategy-dev/server.ts:2024:21` | `signalKind: 'both'` |
| string | `active` | `tools/strategy-dev/server.ts:2025:17` | `status: 'active'` |
| string | `/v1/strategy-backtests` | `tools/strategy-dev/server.ts:2045:25` | `pathname.endsWith('/v1/strategy-backtests')` |
| string | `/v1/strategy-backtests` | `tools/strategy-dev/server.ts:2050:25` | `pathname.endsWith('/v1/strategy-backtests')` |
| string | `single` | `tools/strategy-dev/server.ts:2062:23` | `body.mode === 'single'` |
| string | `composite` | `tools/strategy-dev/server.ts:2063:23` | `body.mode === 'composite'` |
| string | `tactics` | `tools/strategy-dev/server.ts:2064:23` | `body.mode === 'tactics'` |
| string | `full_resonance` | `tools/strategy-dev/server.ts:2065:23` | `body.mode === 'full_resonance'` |
| string | `enhanced` | `tools/strategy-dev/server.ts:2066:23` | `body.mode === 'enhanced'` |
| number | `3` | `tools/strategy-dev/server.ts:2068:38` | `strategyDefinitionId === 3` |
| string | `composite` | `tools/strategy-dev/server.ts:2084:21` | `mode === 'composite'` |
| string | `full_resonance` | `tools/strategy-dev/server.ts:2085:22` | `mode === 'full_resonance'` |
| string | `enhanced` | `tools/strategy-dev/server.ts:2086:22` | `mode === 'enhanced'` |
| number | `3` | `tools/strategy-dev/server.ts:2088:38` | `strategyDefinitionId === 3` |
| number | `10000` | `tools/strategy-dev/server.ts:2132:55` | `(avgWin / avgLoss) * 10000` |
| number | `10000` | `tools/strategy-dev/server.ts:2132:64` | `Math.round((avgWin / avgLoss) * 10000) / 10000` |
| number | `3` | `tools/strategy-dev/server.ts:2139:35` | `strategyDefinitionId === 3` |
| string | `full_resonance` | `tools/strategy-dev/server.ts:2140:18` | `mode === 'full_resonance'` |
| string | `enhanced` | `tools/strategy-dev/server.ts:2141:18` | `mode === 'enhanced'` |
| string | `composite` | `tools/strategy-dev/server.ts:2144:24` | `mode === 'composite'` |
| string | `tactics` | `tools/strategy-dev/server.ts:2145:24` | `mode === 'tactics'` |
| string | `000001` | `tools/strategy-dev/server.ts:2153:37` | `symbol === '000001'` |
| number | `1440` | `tools/strategy-dev/server.ts:2153:78` | `period === 1440` |
| string | `m` | `tools/strategy-dev/server.ts:2153:101` | `period + 'm'` |
| string | `completed` | `tools/strategy-dev/server.ts:2155:17` | `status: 'completed'` |
| number | `1000` | `tools/strategy-dev/server.ts:2163:42` | `Date.now() - 1000` |
| string | `completed` | `tools/strategy-dev/server.ts:2179:19` | `status: 'completed'` |
| string | `回测任务执行完成` | `tools/strategy-dev/server.ts:2180:20` | `message: '回测任务执行完成'` |
| number | `200` | `tools/strategy-dev/server.ts:2230:9` | `sendJson( res, { runId: newRun.id, status: 'completed', message: '回测任务执行完成', symbol, period, mode: m` |
| string | `DATA_MISSING` | `tools/strategy-dev/server.ts:2245:39` | `code: 'DATA_MISSING'` |
| number | `500` | `tools/strategy-dev/server.ts:2249:47` | `sendJson(res, { error: err.message }, 500)` |
| number | `30` | `tools/strategy-dev/server.ts:2304:31` | `matchedRun?.period \|\| 30` |
| string | `Not Found` | `tools/strategy-dev/server.ts:2405:26` | `error: 'Not Found'` |
| number | `404` | `tools/strategy-dev/server.ts:2405:57` | `sendJson(res, { error: 'Not Found', path: pathname }, 404)` |
| string | `0.0.0.0` | `tools/strategy-dev/server.ts:2412:23` | `server.listen(PORT, '0.0.0.0', () => { console.log( `\n🚀 [Mist Dev Server] 本地开发服务已就绪: http://localh` |
| number | `1440` | `tools/strategy-dev/server.ts:2455:48` | `run.period === 1440` |
| string | `definition` | `tools/strategy-dev/sync.ts:54:32` | `getArg('definition')` |
| string | `code` | `tools/strategy-dev/sync.ts:55:31` | `hasArg('code')` |
| string | `periods` | `tools/strategy-dev/sync.ts:56:34` | `hasArg('periods')` |
| string | `period` | `tools/strategy-dev/sync.ts:56:55` | `hasArg('period')` |
| string | `code` | `tools/strategy-dev/sync.ts:57:26` | `getArg('code')` |
| string | `periods` | `tools/strategy-dev/sync.ts:59:28` | `getArg('periods')` |
| string | `period` | `tools/strategy-dev/sync.ts:59:49` | `getArg('period')` |
| string | `limit` | `tools/strategy-dev/sync.ts:60:27` | `getArg('limit')` |
| string | `all` | `tools/strategy-dev/sync.ts:63:36` | `limitStr.toLowerCase() === 'all'` |
| string | `max` | `tools/strategy-dev/sync.ts:63:72` | `limitStr.toLowerCase() === 'max'` |
| string | `box` | `tools/strategy-dev/sync.ts:70:26` | `getArg('box')` |
| string | `password` | `tools/strategy-dev/sync.ts:72:12` | `getArg('password')` |
| string | `mask-quality` | `tools/strategy-dev/sync.ts:87:16` | `hasArg('mask-quality')` |
| number | `19` | `tools/strategy-dev/sync.ts:98:15` | `new Date(date.getTime() + BEIJING_OFFSET_MS) .toISOString() .slice(0, 19)` |
| string | `T` | `tools/strategy-dev/sync.ts:99:14` | `new Date(date.getTime() + BEIJING_OFFSET_MS) .toISOString() .slice(0, 19) .replace('T', ' ')` |
| string | `'\''` | `tools/strategy-dev/sync.ts:105:5` | `(options.password \|\| 'change-me-root').replace( /'/g, "'\\''", )` |
| number | `200` | `tools/strategy-dev/sync.ts:111:18` | `200 * 1024` |
| number | `1024` | `tools/strategy-dev/sync.ts:111:24` | `200 * 1024` |
| number | `1024` | `tools/strategy-dev/sync.ts:111:31` | `200 * 1024 * 1024` |
| number | `120000` | `tools/strategy-dev/sync.ts:113:16` | `timeout: 120000` |
| string | `NULL` | `tools/strategy-dev/sync.ts:159:42` | `v === 'NULL'` |
| string | `NULL` | `tools/strategy-dev/sync.ts:173:45` | `raw !== 'NULL'` |
| string | `NULL` | `tools/strategy-dev/sync.ts:174:60` | `raw !== 'NULL'` |
| string | `NULL` | `tools/strategy-dev/sync.ts:184:34` | `source !== 'NULL'` |
| string | ` AND ` | `tools/strategy-dev/sync.ts:277:27` | `parts.join(' AND ')` |
| number | `10` | `tools/strategy-dev/sync.ts:283:99` | `formatBeijing(chunk.from).slice(0, 10)` |
| number | `10` | `tools/strategy-dev/sync.ts:283:145` | `formatBeijing(chunk.before).slice(0, 10)` |
| number | `8` | `tools/strategy-dev/sync.ts:301:25` | `cols.length < 8` |
| string | `kline` | `tools/strategy-dev/sync.ts:340:46` | `path.join(PRIVATE_DATA_DIR, 'kline')` |
| string | `rule` | `tools/strategy-dev/sync.ts:393:34` | `col('rule')` |
| string | `version_number` | `tools/strategy-dev/sync.ts:399:43` | `col('version_number')` |
| string | `strategy-definitions` | `tools/strategy-dev/sync.ts:400:46` | `path.join(PRIVATE_DATA_DIR, 'strategy-definitions')` |
| string | `signal_kind` | `tools/strategy-dev/sync.ts:411:24` | `col('signal_kind')` |
| string | `signal_kind` | `tools/strategy-dev/sync.ts:412:38` | `col('signal_kind')` |

</details>
