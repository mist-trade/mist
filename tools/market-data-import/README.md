# 第三方行情导入工具（vendor）

把供应商交付的 5 分钟 CSV 转换成可直接 `LOAD DATA` 的 TSV：一份写 `k`，一份写 `k_quality`。
解析、校验、30 分钟派生与质量规则都在 `libs/market-data/src/vendor-import/`，本目录只做 IO。

## 用法

```bash
# 单个标的
pnpm data:vendor-import -- \
  --code 000001 --security-id 5 \
  --input-dir ~/股票数据/clean_manual \
  --out-dir /tmp/vendor-import

# 全部 5 个指数（catalog 已内置 security_id 与期望行数）
pnpm data:vendor-import -- --all \
  --input-dir ~/股票数据/clean_manual \
  --out-dir /tmp/vendor-import
```

可选参数：`--dataset-version clean_manual@2026-10-24`（写入 `k_quality.dataset_version`）、
`--skip-reconcile`（跳过与 `.data/kline/<code>_1d.json` 的日收盘对账）。

## 产物

| 文件 | 内容 |
|---|---|
| `<code>_k_5m.tsv` / `<code>_k_30m.tsv` | `security_id, period, timestamp, o,h,l,c, volume, amount` |
| `<code>_quality_5m.tsv` / `<code>_quality_30m.tsv` | 六掩码 + scale + epoch + manual_fix + derived_from_period + dataset_version |
| `<code>_manifest.json` | 行数、区间、每日根数分布、质量分布、日收盘对账结果 |

时间戳是北京墙钟的 **bar 右端**（09:35 / 15:00），与 `k` 现有 QMT 口径一致，导入时不做任何位移。

## 质量语义（`k_quality`）

- `*_valid = 0/1`：该字段能否直接参与运算，例如 `volume * volume_valid * volume_scale`；
- `volume_scale` / `amount_scale`：已知固定单位错误的归一因子，本期恒为 1；
- `caliber_epoch`：供应商口径分段号，同段内可比、跨段不可比；
- 不存自由文本原因码（词表会无限增长）。

本期映射见 `libs/market-data/src/vendor-import/vendor-a-quality-profiles.ts`：

| 标的 | 区间 | 规则 |
|---|---|---|
| 000300 | 2005-06-09 / 2006-08-07 / 2006-08-21 / 2006-09-18 | high/low 不可用（O/C 正确） |
| 000001 | 2005-01-04 ~ 2011-07-26 | 量额不可用（混入基金量，保守处理） |
| 399006 | 2017-01-01 起 | epoch 2（口径断点，值有效） |
| 399673 | 2014 全年 | 量额不可用（38.9x / 7.7x，无固定因子） |
| 399001 | 全区间 | 成分股口径，段内自洽，全部有效 |

## 导入（生产库）

1. 传输到容器（避开 `local_infile=OFF` 与宿主文件不可见）：

```bash
for f in /tmp/vendor-import/*.tsv; do
  ssh mist-box "docker exec -i mist-mysql sh -c \"cat > /var/lib/mysql-files/$(basename "$f")\"" < "$f"
done
```

2. 每个 `(security, period)` 一个会话，临时表 + `LOAD DATA` + 事务内 `DELETE` 后重灌：

```sql
CREATE TEMPORARY TABLE stg_k (...);
CREATE TEMPORARY TABLE stg_q (...);
LOAD DATA INFILE '/var/lib/mysql-files/<code>_k_5m.tsv' INTO TABLE stg_k
  FIELDS TERMINATED BY '\t' LINES TERMINATED BY '\n';
LOAD DATA INFILE '/var/lib/mysql-files/<code>_quality_5m.tsv' INTO TABLE stg_q
  FIELDS TERMINATED BY '\t' LINES TERMINATED BY '\n';
START TRANSACTION;
DELETE FROM k WHERE source='vendor_a' AND security_id=<id> AND period=5;
INSERT INTO k (...) SELECT ... FROM stg_k;
INSERT INTO k_quality (k_id, ...)
SELECT k.id, q.* FROM stg_q q
JOIN k ON k.security_id=q.security_id AND k.source='vendor_a'
      AND k.period=q.period AND k.timestamp=q.ts;
COMMIT;
```

3. 对账（期望值见 `manifest.json`）：

```sql
SELECT security_id, period, COUNT(*) FROM k WHERE source='vendor_a' GROUP BY 1,2;
SELECT COUNT(*) FROM k_quality q JOIN k ON k.id=q.k_id WHERE k.source='vendor_a';
SELECT COUNT(*) FROM k WHERE source='vendor_a'
  AND (high < GREATEST(open,close) OR low > LEAST(open,close));
```

## 回滚

```sql
DELETE FROM k WHERE source='vendor_a';
```

`k_quality` 通过外键级联清理，其它 source 不受影响。

## 重新导入

工具与导入 SQL 都幂等：重复导入同一批次结果一致；换批次时 `dataset_version` 会随之更新。

## 约束

- 行情 CSV/TSV **不得提交进仓库**；
- 新增供应商：`DataSource` 加一个 `vendor_<slug>` 值 + 一条 migration 放宽相关枚举，
  再在本工具 `DATASETS` 与 `vendor-a-quality-profiles.ts` 增加对应配置。

---

# ETF 日线 Parquet 导入与对账工具（`data:etf-daily-import`）

将外购 Tushare `etf_daily.parquet`（未复权 OHLC + `adj_factor` + 手/千元单位）转换为等比前复权（`front_ratio`，4 位小数）、股/元单位、`vendor_a` 日线 CSV，并通过会话临时表与幂等 `ON DUPLICATE KEY UPDATE` 安全写入 MySQL `k` 表，同时提供与 `source='qmt'` 重叠交易日的精确 `DATETIME` 对账能力。

纯转换、校验与对账算法位于 `libs/market-data/src/vendor-import/etf-daily-import.ts`，本目录 CLI 仅负责 `nodejs-polars` Parquet 读取与 `mysql2` 数据库交互。

## 环境变量凭据（强制）

非 `--offline` 模式下必须提供以下 5 个环境变量（零硬编码默认密码）：

```bash
export mysql_server_host=127.0.0.1
export mysql_server_port=3306
export mysql_server_username=mist
export mysql_server_password='***'
export mysql_server_database=mist
```

## 用法

### 1. 离线/在线干跑校验（`import --dry-run`）

```bash
# 纯离线校验 Parquet（跳过 MySQL，以连续虚拟 ID 输出 CSV 与 manifest 供复核）
pnpm data:etf-daily-import -- import \
  --input ~/股票数据/etf_daily.parquet \
  --out-dir /tmp/mist-etf-daily-import \
  --dry-run --offline

# 连接 MySQL 检查缺失 ETF，但不写库
pnpm data:etf-daily-import -- import \
  --input ~/股票数据/etf_daily.parquet \
  --out-dir /tmp/mist-etf-daily-import \
  --dry-run
```

- **ETF 代码范围过滤**：按 `ETF_DAILY_TS_CODE_PATTERN`（`/^(51\d|52\d|53\d|55\d|56\d|58[89]|159)\d{3}\.(SH|SZ)$/`）筛选标准场内 ETF；不匹配 `^\d{6}\.(SH|SZ)$` 的异常代码计入 `skippedInvalidCodeRows`，合法 6 位但属 LOF/分级/REITs 的非 ETF 代码（如 `150xxx`/`16xxxx`/`18xxxx`/`50xxxx`/`158xxx`）跳过并计入 `skippedNonEtfRows`。
- **已知缺失日与零开高低价跳过**：跳过已知不完整交易日（`2026-08-25`、`2026-08-27`、`2026-08-28`、`2026-09-14`）及 `open === 0 && high === 0 && low === 0 && close > 0` 的行（计入 `skippedZeroOhlcRows`）；其余任意非正价格、`NaN` 或 OHLC 拓扑异常仍执行 fail-closed 抛错。
- **无损可证的 `adj_factor` 空洞修复**：按单标的 `trade_date` 升序分组后，对 `adj_factor == null` 的行仅在可无损证明时回填（中段空洞 `prevValidAdj === nextValidAdj` 回填 `prevValidAdj`，头部空洞 `firstValidAdj === 1` 回填 `1`，计入 `repairedAdjFactorRows`）；中段前后不等、头部非 `1` 或尾部空洞直接跳过并计入 `skippedUnrepairableAdjFactorRows` 及 `unrepairableAdjFactorDetails`，过滤/修复后有效行为 0 的标的记录至 `skippedEmptySecurities`。
- 若存在尚未建档的 ETF，默认打印缺失清单并退出码 `1`；传 `--register-missing-securities --dry-run` 可使用虚拟占位 ID 完成干跑检查。

### 2. 正式导入（`import`）

```bash
# 若库中存在未建档 ETF，显式允许建档（type='STOCK' + QMT security_source_configs）
pnpm data:etf-daily-import -- import \
  --input ~/股票数据/etf_daily.parquet \
  --out-dir /tmp/mist-etf-daily-import \
  --register-missing-securities \
  --etf-basic ~/股票数据/etf_basic.parquet
```

- CSV 第 4 列锁定输出北京墙钟午夜字面量 `YYYY-MM-DD 00:00:00`，且 `mysql2` 会话强制配置 `timezone: '+08:00'`、`dateStrings: true` 并执行 `SET time_zone = '+08:00'`，与 `QmtSource.saveK` 写入的日线 `DATETIME` 逐字节对齐。
- 会话临时表 `stg_etf_daily_k` 载入后单事务执行 `INSERT INTO k (...) SELECT ... FROM stg_etf_daily_k ON DUPLICATE KEY UPDATE ...`，并做行数与 OHLC 拓扑 Postflight 审计。

### 3. `local_infile=OFF` / `secure_file_priv` 运维指南

当 MySQL 服务端 `@@GLOBAL.local_infile = 0`（`OFF`）时，工具会自动中止并输出精确拷贝指引。此时需先将生成的 `etf_daily_k_vendor_a.csv` 拷入 `@@GLOBAL.secure_file_priv` 授权目录（容器部署通常为 `/var/lib/mysql-files`），再通过 `--server-infile-path` 执行服务端 `LOAD DATA INFILE`：

```bash
# 示例：将本地生成的 CSV 拷贝到远端 MySQL 容器的 secure_file_priv 目录
ssh mist-box "docker exec -i mist-mysql sh -c 'cat > /var/lib/mysql-files/etf_daily_k_vendor_a.csv'" \
  < /tmp/mist-etf-daily-import/etf_daily_k_vendor_a.csv

# 指定服务端路径重跑导入（路径必须位于 @@GLOBAL.secure_file_priv 目录内）
pnpm data:etf-daily-import -- import \
  --input ~/股票数据/etf_daily.parquet \
  --out-dir /tmp/mist-etf-daily-import \
  --server-infile-path /var/lib/mysql-files/etf_daily_k_vendor_a.csv
```

### 4. 与 QMT 重叠交易日对账（`reconcile`）

```bash
# 默认取 MySQL 内 vendor_a 与 qmt 最大重叠日前推 60 天
pnpm data:etf-daily-import -- reconcile

# 指定区间、标的代码与容差
pnpm data:etf-daily-import -- reconcile \
  --from 2026-08-01 --to 2026-10-30 \
  --codes 510300,520500 \
  --price-tolerance 0.005 \
  --volume-tolerance 0.02
```

- 校验项目：OHLC 相对偏差（默认 `<= 0.5%`）、相邻重叠日收益率差（默认 `<= 0.5%`）、成交量/成交额相对偏差（默认 `<= 2%`，可立即抓出漏乘 `100` / `1000`），以及除权基准日恒定比例偏移检测（`constantRatioShiftDetected`）。
- 若任一校验不通过或重叠日为 `0`，命令打印异常明细并以非 `0` 状态码退出。

---

# ETF 静态分类元数据导入工具（`data:etf-basic-import`）

将外购 Tushare `etf_basic_data.parquet` 清洗、归一化交易所与日期、推导两层 `tracking_index_code`（官方 `index_code` 优先，全空时剥离管理人前缀归一化为 `NAME:<tracking_index_name>` 并截断至 128 字符）及确定性 `asset_class` / `theme_group` 分类，按 500 行/批事务幂等 `ON DUPLICATE KEY UPDATE` 写入 MySQL `etf_metadata` 表。

纯清洗与分类逻辑位于 `libs/market-data/src/vendor-import/etf-basic-import.ts`，本目录 CLI 仅负责 Parquet/CSV 读取与 MySQL 交互。

## 用法

```bash
# 1. 零写库离线干跑校验 Parquet（输出 etf_basic_manifest.json 供核对）
pnpm data:etf-basic-import -- \
  --input ~/股票数据/etf_basic_data.parquet \
  --out-dir /tmp/mist-etf-basic-import \
  --dry-run --offline

# 2. 在线干跑核对缺失标的（不写库）
pnpm data:etf-basic-import -- \
  --input ~/股票数据/etf_basic_data.parquet \
  --out-dir /tmp/mist-etf-basic-import \
  --dry-run

# 3. 正式导入（如存在未建档 ETF，显式允许建档并同步写入 qmt source config）
pnpm data:etf-basic-import -- \
  --input ~/股票数据/etf_basic_data.parquet \
  --out-dir /tmp/mist-etf-basic-import \
  --register-missing-securities
```
