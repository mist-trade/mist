# Change: Stage 1 ETF Static Metadata Table, SSE 530/551 Coverage & Panel Polars Operator Parity (SI-01 & SI-02)

## Why

Stage 0 (`S0-01 ~ S0-11`) delivered 4-decimal ETF storage, `etf_daily.parquet` front-ratio ingestion, suspension propagation, and the `@app/market-data/panel` Polars foundation, leaving two concrete Stage 1 blockers in the `mist` repository before industry ETF alpha validation (`../_specs/高弹性行业ETF量价点火与高潮止盈CTA策略设计文档（v2.0 PortfolioEngine对齐版）.md` SI-01 & SI-02) can execute reliably:

1. **Missing ETF classification metadata & SSE 530/551 recognition gap (SI-01)**: `MySqlPanelDataAdapter` has no database metadata source to auto-populate `listDate`, `trackGroup`, `assetClass`, or `themeGroup` into `TradableMask` (forcing manual caller maps and leaving asset-class filtering absent). Inspection of real `etf_basic_data.parquet` (3,014 rows) also revealed that `csname`, `extname`, `index_code`, `index_name`, and `list_status` are 100% NULL, `exchange` is constant `'E'`, `list_date` contains `'NaT'`, `tools/market-data-import/etf-daily-import.ts` ignores `cname`, and `libs/market-data/src/price-limit.util.ts` omits `53\d` and `55\d` (26 active SSE ETFs in `530xxx.SH` / `551xxx.SH`), causing 2-decimal truncation and erroneous stamp duty on those segments.
2. **Panel Polars operator drift, missing SI-02 features, and unvalidated stage dependencies (SI-02)**: `panel-feature.engine.ts` computes `atr` via bar-0 EWM without warmup masking, drifting by `1.011e-1` at bar 14 against `libs/indicators/src/classic/atr.ts` TA-Lib SMA-seeded Wilder ATR; `ema` lacks `minPeriods` warmup control; `rolling_std` lacks `ddof = 0` and diverges on `windowSize = 1`; SI-02 operators (`down_bar_max_volume` with `shift(1)` anti-lookahead, `clv` with limit-bar divide-by-zero guard, and `shift` for `prevLow`/`prevClose`) are missing; and `appendFeaturePipeline` lacks stage-aware dependency validation to prevent Polars `ColumnNotFoundError`. Because `mist-alpha-private/` is frozen, all shared SI-02 panel operators and `< 1e-8` zero-drift parity gates must land directly in `mist`'s `@app/market-data/panel` layer.

## What Changes

Execute atomic tasks **`SI-01`** and **`SI-02`** strictly within the `mist` repository (zero modifications to frozen `mist-alpha-private/`):

- **SI-01（ETF 分类元数据表、导入链路、`530/551` 号段对齐与面板自动加载）**:
  - 新增前向数据库迁移 `deploy/database/migrations/041_create_etf_metadata.sql`（独立 1:1 关联表 `etf_metadata`，外键 `security_id -> securities(id)`，`tracking_index_code` 与 `tracking_index_name` 均为 `varchar(128) NULL`，7 项 `asset_class` 枚举与 4 项二级索引），同步新增 `EtfAssetClass` 枚举、`EtfMetadata` 单向 `@OneToOne` 实体并注册入 `MIST_ENTITIES` 及全套 Schema 安全/命名/审计时间戳单测守卫。
  - 在 `libs/market-data/src/price-limit.util.ts` 将 `ETF_SECURITY_PATTERN` 补齐 `53\d|55\d`，与 `ETF_DAILY_TS_CODE_PATTERN` 100% 对齐，修复 `530xxx.SH` / `551xxx.SH` 的 3 位涨跌停、3–4 位精度投影、实时封存与免印花税口径。
  - 按纯逻辑 / IO 分离范式新增 `libs/market-data/src/vendor-import/etf-basic-import.ts`（及 `.constants.ts` / `.spec.ts`）与 `tools/market-data-import/etf-basic-import.ts`（`pnpm data:etf-basic-import`），支持 `--dry-run`、`--offline`、`--register-missing-securities` 与 500 行/批事务幂等 upsert；内置两层 `tracking_index_code` 派生（优先官方 `index_code`，全空时剥离管理人前缀归一化为 `NAME:<tracking_index_name>`）、确定性 `asset_class` / `theme_group` 分类、`ts_code` 后缀 `SH`/`SZ` 交易所归一及 `'NaT'` 日期处理；同步修复 `tools/market-data-import/etf-daily-import.ts` 的 `readEtfBasicNameMap` 按 `csname -> cname -> name` 回退读取中文全称。
  - 扩展 `libs/market-data/src/panel/`：`panel-data.port.ts` 定义 `export type PanelAssetClass = \`${EtfAssetClass}\``（纯 `import type` 零运行时 TypeORM 依赖，兼容字符串字面量）、扩展 `PanelSecurityMetadata`（`assetClass`、`themeGroup`）与 `TradableMaskOptions.allowedAssetClasses`；`MySqlPanelDataAdapter.loadDailyPanel` 经单条 `LEFT JOIN etf_metadata` SQL 自动加载元数据并与调用方覆写合并，联动 `PanelFeatureCache` 升版至 `v2` 并全维度失效。
- **SI-02（面板 Polars 算子对齐、新算子补齐、分层依赖校验与 `< 1e-8` 零漂移基准单测）**:
  - 扩展 `PanelFeatureSpec` 与 `panel-feature.engine.ts`：`ema` 支持 `minPeriods`；`atr` 支持 `initMode: 'ewm' | 'wilder_sma'`（`'wilder_sma'` 纯向量化对齐 `computeAtrSeries` 至 `< 1e-12`）与 `'ewm'` 模式 `minPeriods`；`rolling_std` 支持 `ddof: 0 | 1`（`windowSize === 1` 产出 `0.0`，`ddof === 0 && minPeriods !== undefined && minPeriods !== windowSize` fail-closed 抛 `RangeError`）；新增 `down_bar_max_volume`（严格 `shift(1)` 防未来函数）、`clv`（`high === low` 返回 `0.5`）与 `shift`（`periods >= 1`）。
  - 在 `validateFeatureSpecs` 与 `appendFeaturePipeline` 建立确定性 Stage 1 / Stage 2 / Stage 3 依赖分层校验与执行管道，杜绝 Polars `ColumnNotFoundError`。
  - 新增 `libs/market-data/src/panel/panel-feature-parity.spec.ts` 零漂移对比单测，全面核验 `@app/indicators` 与手工递推基准逐日误差 `< 1e-8`、warmup 严格输出 `null`（零 `NaN` / `Infinity`）、反未来函数扰动隔离，以及 `PANEL_STRICT_PERF_GATE=true` 下 36 万行全算子 `< 500ms` 性能门禁。

## Capabilities

### New Capabilities

_(None — all requirements extend existing canonical capabilities cleanly.)_

### Modified Capabilities

- `database-schema-safety`: 新增前向迁移 `041_create_etf_metadata.sql` 与 `EtfMetadata` 实体元数据、外键、索引、物理列名及审计时间戳契约守卫，同时冻结既有 `001`–`040` 迁移不可变。
- `vendor-market-data-import`: 新增 `etf_basic_data.parquet` 纯清洗/分类域模块与幂等批量 upsert 导入 CLI（支持 `--dry-run` / `--offline` / `--register-missing-securities`），并修复 `etf-daily-import` 的 `cname` 名称回退读取。
- `trading-engine`: 扩展 `ETF_SECURITY_PATTERN` 覆盖 `53\d` 与 `55\d` 沪市 ETF 号段，确保 `530xxx.SH` / `551xxx.SH` 在 3 位涨跌停、精度门控与卖出免印花税口径中与 `ETF_DAILY_TS_CODE_PATTERN` 一致。
- `panel-market-data`: 扩展 `MySqlPanelDataAdapter` 单 SQL `LEFT JOIN etf_metadata` 自动填充 `TradableMask` 与 `allowedAssetClasses` 过滤、`PanelFeatureCache` `v2` 全元数据失效键、SI-02 全套面板算子（含 `wilder_sma`/`ewm` 双模式 ATR、`ema.minPeriods`、`rolling_std.ddof`、`down_bar_max_volume`、`clv`、`shift`）、严格 Stage 1/2/3 依赖管道以及 `< 1e-8` 零漂移与 `< 500ms` 36 万行性能基准契约。

## Non-goals

- 严禁修改冻结中的私有仓 `mist-alpha-private/` 内任何文件。
- 不修改既有 `001`–`040` 数据库迁移文件，不修改 `securities` 表结构。
- 不在本包纳入 `158xxx.SZ` / `581xxx.SH` 号段（维持与 S0-08 已锁定 `ETF_DAILY_TS_CODE_PATTERN` 与 `etf-daily-import.spec.ts` 100% 同构）。
- 不在本包落地 `apps/mist` 的 `EtfSentinelSnapshot` 端点（归属 `SI-07` / `S1-03`）及 `libs/portfolio-engine`（归属 Stage 2）。
- 不引入任何新的第三方 npm 依赖。

## Impact

- 涉及目录与文件：`deploy/database/migrations/041_create_etf_metadata.sql`、`deploy/database/migrations/README.md`、`libs/shared-data/src/{enums,entities,entity-graph.ts,index.ts}`、`apps/mist/src/database-schema-safety.spec.ts`、`libs/market-data/src/{price-limit.util.ts,index.ts,vendor-import/,panel/}`、`tools/market-data-import/{etf-basic-import.ts,etf-daily-import.ts,README.md}`、`package.json`。
- 兼容保障：所有既有单测、既有 25+ 项架构边界守卫、`check:magic` 零新增违规基线、`test:coverage` 全局棘轮阈值及 36 万行 `< 500ms` 严格性能门禁零回归。
