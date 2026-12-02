# Tasks: Stage 1 ETF Static Metadata Table, SSE 530/551 Coverage & Panel Polars Operator Parity (SI-01 & SI-02)

> 所有命令均在 `/Users/moyui/sean/mist/mist` 目录下执行；严禁修改封版中的 `mist-alpha-private/`；严禁修改既有 `001`–`040` 迁移与 `securities` 表结构；所有业务字面量与规则常量统一收口至 `*.constants.ts` 与顶层 `UPPER_SNAKE_CASE` 常量，确保 `pnpm run check:magic` 零新增违规。

## 1. SI-01：ETF 分类元数据表、号段补齐、导入链路与面板自动加载

- [x] 1.1 新增前向迁移 `deploy/database/migrations/041_create_etf_metadata.sql`（独立 1:1 关联表 `etf_metadata`：`security_id int NOT NULL` + `uq_etf_metadata_security_id` + `fk_etf_metadata_security` `ON DELETE CASCADE ON UPDATE RESTRICT`、`ts_code varchar(20) NOT NULL` + `uq_etf_metadata_ts_code`、`tracking_index_code varchar(128) NULL`、`tracking_index_name varchar(128) NULL`、7 项 `asset_class` 枚举、4 个二级索引与 `created_at`/`updated_at` `datetime(6)`），并更新 `deploy/database/migrations/README.md` 记录 `## 041 — create_etf_metadata`。
- [x] 1.2 新增 `libs/shared-data/src/enums/etf-asset-class.enum.ts`（导出 7 项 `EtfAssetClass` 枚举）与 `libs/shared-data/src/entities/etf-metadata.entity.ts`（单向 `@OneToOne(() => Security)` 实体 `EtfMetadata`，`trackingIndexCode` `varchar(128) NULL`，全可空列默认 `null`），在 `libs/shared-data/src/entities/index.ts`、`libs/shared-data/src/index.ts` 与 `libs/shared-data/src/entity-graph.ts`（`MIST_ENTITIES`）完成导出和注册；新增 `libs/shared-data/src/entities/etf-metadata.entity.spec.ts` 并更新 `managed-column-naming.spec.ts`、`audit-timestamp-metadata.spec.ts` 与 `apps/mist/src/database-schema-safety.spec.ts` 完成全套 Schema 守卫断言。
- [x] 1.3 补齐 2026 沪市 `530xxx.SH` / `551xxx.SH` ETF 号段：将 `libs/market-data/src/price-limit.util.ts` 的 `ETF_SECURITY_PATTERN` 更新为 `/^(51\d|52\d|53\d|55\d|56\d|58[89]|159)\d{3}$/`（与 `ETF_DAILY_TS_CODE_PATTERN` 100% 同步），更新 `libs/market-data/src/price-limit.util.spec.ts` 与 `libs/market-data/src/k-price-projector.spec.ts` 覆盖 `530060.SH` / `551800.SH` 的 ETF 判定、3 位涨跌停与 3–4 位精度无损投影。
- [x] 1.4 落地 `etf_basic` 纯清洗逻辑：新增 `libs/market-data/src/vendor-import/etf-basic-import.constants.ts` 与 `libs/market-data/src/vendor-import/etf-basic-import.ts`（零 `nodejs-polars`/`mysql2`/`node:fs` 依赖，在 `libs/market-data/src/index.ts` 导出），实现 `normalizeOptionalEtfDate`（兼容 `'YYYY-MM-DD 00:00:00'` 与 `'NaT' -> null`）、`extractTrackingIndexFromCname`、`classifyEtfAssetClass`、`classifyEtfThemeGroup` 与 `transformEtfBasicRows`（按 `ts_code` 后缀归一 `SH`/`SZ`、官方 `index_code` 优先 + 缺失时 `NAME:<normalized_index_name>` 截断至 128 字符、重复码与脏字段 fail-closed）；新增 `libs/market-data/src/vendor-import/etf-basic-import.spec.ts` 覆盖全部分支。
- [x] 1.5 落地 CLI 导入工具并修复 `etf-daily-import` 名称回退：新增 `tools/market-data-import/etf-basic-import.ts`（支持 `--input`、`--out-dir`、`--dry-run`、`--offline`、`--register-missing-securities` 与 500 行/批事务幂等 `ON DUPLICATE KEY UPDATE`）并在 `package.json` 注册 `data:etf-basic-import`、在 `tools/market-data-import/README.md` 补充用法文档；修复 `tools/market-data-import/etf-daily-import.ts` 的 `readEtfBasicNameMap` 按每行 `csname -> cname -> name` 优先级回退读取中文名。
- [x] 1.6 对接面板层自动元数据加载与 `allowedAssetClasses` 过滤：在 `libs/market-data/src/panel/panel-data.port.ts` 新增纯类型 `export type PanelAssetClass = \`${EtfAssetClass}\``（`import type` 零运行时 TypeORM 依赖）并扩展 `PanelSecurityMetadata`（`assetClass`、`themeGroup`）与 `TradableMaskOptions.allowedAssetClasses`；在 `panel.constants.ts` 新增 `SELECT_SECURITIES_WITH_META_PREFIX`、`PANEL_ASSET_CLASSES`、`ASSET_CLASS_ALLOWED` 并升版 `SCHEMA_VERSION` 至 `'v2'`；改造 `mysql-panel-data.adapter.ts` 的 `loadDailyPanel` 通过单条 `LEFT JOIN etf_metadata` 自动加载并与调用方 `securityMetaByCode` 合并（保持 `loadIntradayBars` 仅查 `securities`），改造 `panel-feature.engine.ts` 支持 `allowedAssetClasses` 掩码过滤（空数组抛 `RangeError`）及 `panel-feature-cache.ts` 全维度缓存键；更新 `mysql-panel-data.adapter.spec.ts`、`panel-feature-cache.spec.ts` 与 `panel-feature.engine.spec.ts`。
- [x] 1.7 运行 SI-01 定向 Jest 套件并确认全部通过：
  ```bash
  pnpm exec jest --runInBand --watchman=false \
    libs/shared-data/src/entity-graph.spec.ts \
    libs/shared-data/src/entities/etf-metadata.entity.spec.ts \
    libs/shared-data/src/entities/managed-column-naming.spec.ts \
    libs/shared-data/src/entities/audit-timestamp-metadata.spec.ts \
    libs/shared-data/src/entities/extension-schema.spec.ts \
    apps/mist/src/database-schema-safety.spec.ts \
    apps/notification/src/notification-entities.spec.ts \
    libs/market-data/src/price-limit.util.spec.ts \
    libs/market-data/src/k-price-projector.spec.ts \
    libs/market-data/src/vendor-import/etf-basic-import.spec.ts \
    libs/market-data/src/vendor-import/etf-daily-import.spec.ts \
    libs/market-data/src/panel/mysql-panel-data.adapter.spec.ts \
    libs/market-data/src/panel/local-fixture-panel-data.adapter.spec.ts \
    libs/market-data/src/panel/panel-feature-cache.spec.ts \
    libs/market-data/src/panel/panel-boundary.guard.spec.ts
  ```

## 2. SI-02：面板 Polars 算子补齐、三阶段依赖校验与 `< 1e-8` 零漂移基准单测

- [x] 2.1 扩展面板算子契约与常量：在 `libs/market-data/src/panel/panel-data.port.ts` 新增 `PanelAtrInitMode = 'ewm' | 'wilder_sma'`，为 `ema` 增加 `minPeriods?`，为 `atr` 增加 `initMode?` 与 `minPeriods?`，为 `rolling_std` 增加 `ddof?: 0 | 1`，并新增 `down_bar_max_volume`、`clv` 与 `shift` 三类 `PanelFeatureSpec`；在 `panel.constants.ts` 补齐 `PANEL_ATR_INIT_MODES`、`PANEL_FEATURE_KINDS`、`PANEL_INTERNAL_COLUMNS` 与 `PANEL_MASK_SENTINELS`（`NEUTRAL_CLV = 0.5` 等），并在 `libs/market-data/src/panel/index.ts` 统一导出。
- [x] 2.2 落地三阶段依赖分层校验与全部 SI-02 向量化算子：在 `libs/market-data/src/panel/panel-feature.engine.ts` 的 `validateFeatureSpecs` 与 `appendFeaturePipeline` 实现确定性 `base -> Stage 1 -> TR -> Stage 2a/2b/2c -> Stage 3a/3b` 依赖图（Stage 1 计算基础列 `ema`/`clv`/`listed_days`/`rolling_*`/`shift`；Stage 2 计算引用 Stage 1 派生别名的 `rolling_*`/`shift` 及 `atr(ewm/wilder_sma)`/`cyc`/`return_n`/`down_bar_max_volume`；Stage 3 计算跨截面的 `cs_rank`/`cs_zscore`），拦截非法跨层/前向引用（`TypeError`）、`rolling_std` `ddof === 0 && minPeriods !== undefined && minPeriods !== windowSize`（`RangeError`）、`atr(wilder_sma)` 显式 `minPeriods`（`RangeError`）及 `shift.periods < 1`（`RangeError`）；实现 `rolling_std(windowSize === 1) -> 0.0`、纯向量化 `atr(wilder_sma)`、先 `shift(1)` 后 `rollingMax` 的 `down_bar_max_volume` 与一字板保护 `clv`；同步在 `panel-feature.engine.spec.ts` 补齐全部 fail-closed 校验单测。
- [x] 2.3 新增 `libs/market-data/src/panel/panel-feature-parity.spec.ts` 零漂移对比基准单测：逐日对比 `atr(wilder_sma)` vs `@app/indicators` `computeAtrSeries`、`atr(ewm, minPeriods: 20)` 与 `ema(minPeriods: 10/12/20)` vs 独立 JS 递推、`cyc` vs `computeCycSeries`、`rolling_*`（含 `rolling_std` `ddof=0/1` 与 `windowSize=1`）vs `computeDualMaSeries`/`computeVolumeSeries`/`computeRollingStdSeries`/`computeBollingerBandsSeries`，断言所有有效位误差 `< 1e-8`、warmup 位严格 `=== null`（零 `NaN`/`Infinity`）、`down_bar_max_volume` 篡改第 `t` 根不改变第 `t` 根结果、`clv` 一字板返回 `0.5`、Stage 1 `shift(close, 1)` 接 Stage 2 `rolling_max` 无 `ColumnNotFoundError`，并内置 36 万行全套 SI-02 算子 `< 500ms` 性能用例。
- [x] 2.4 运行 SI-02 定向 Jest 套件并确认全部通过：
  ```bash
  pnpm exec jest --runInBand --watchman=false \
    libs/market-data/src/panel/panel-feature-parity.spec.ts \
    libs/market-data/src/panel/panel-feature.engine.spec.ts \
    libs/indicators/src/indicators-boundary.guard.spec.ts \
    libs/indicators/src/classic/series.spec.ts \
    libs/indicators/src/classic/cyc.spec.ts \
    libs/indicators/src/classic/cys-parity.spec.ts
  ```

## 3. 性能门禁、本机 Parquet 干跑与全量收口门禁

- [x] 3.1 运行 36 万行（150 ETF × 2,400 日）严格性能门禁（`< 500ms`）并确认通过：
  ```bash
  PANEL_STRICT_PERF_GATE=true pnpm exec jest --runInBand --watchman=false \
    libs/market-data/src/panel/panel-feature.engine.spec.ts \
    libs/market-data/src/panel/panel-feature-parity.spec.ts
  ```
- [x] 3.2 对本机真实 `~/股票数据/etf_basic_data.parquet` 执行零写库离线干跑核验，确认输出 `etf_basic_manifest.json` 覆盖 1,826 只标准场内 ETF（含 14 只 `530xxx.SH` 与 12 只 `551xxx.SH`、`nullListDateRows = 33`、`fallbackTrackingIndexRows = 1826`）：
  ```bash
  pnpm data:etf-basic-import -- \
    --input ~/股票数据/etf_basic_data.parquet \
    --out-dir /tmp/mist-etf-basic-import \
    --dry-run --offline
  ```
- [x] 3.3 顺序执行全部 6 条全量收口门禁命令，确认全部零错误零回归通过（且 `mist-alpha-private/` 零改动）：
  ```bash
  pnpm run lint:check
  pnpm run typecheck
  pnpm run check:magic
  pnpm run ci:contracts
  pnpm run test:ci
  pnpm run test:coverage
  ```

## Workflow follow-up

- 在真实 MySQL 环境执行 `pnpm run db:migrate` 应用迁移 `041_create_etf_metadata.sql`，并运行 `pnpm data:etf-basic-import -- --input ~/股票数据/etf_basic_data.parquet --register-missing-securities` 完成全市场 ETF 静态分类元数据入库及二次重跑幂等复核。
- 代码评审与全量门禁通过后，执行 `openspec archive stage1-etf-metadata-and-parity` 归档本变更并同步主干规范。
