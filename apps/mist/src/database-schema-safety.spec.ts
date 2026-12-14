import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const appModulePaths = ['apps/mist/src/app.module.ts'];

const typeormConfigPaths = [
  ...appModulePaths,
  'apps/mist/src/realtime/hil/realtime-subscription-hil.ts',
];

function readRepoFile(relativePath: string): string {
  return readFileSync(join(process.cwd(), relativePath), 'utf8');
}

describe('database schema safety', () => {
  const immutableMigrationDigests = new Map([
    [
      '001_init_core_tables.sql',
      '53cd8a20d52b9a38c49c9f312a7db2b653d5a0cf20b7ba30597c8fa6c1a8cbb1',
    ],
    [
      '002_add_tdx_vol_in_stock.sql',
      'ed26462bbd32495ab8bfee839a6749139c94fe81735b7d6c6e0ba728ce71b1c4',
    ],
    [
      '003_security_code_identity.sql',
      'b2ceee0b6b6aacdc1469272611e60cdc0682fd7ad58f7bdb8c7826da4c3805aa',
    ],
    [
      '004_k_extension_ef_outer_volume_bigint.sql',
      '5754074e87d24c6a5af489ab5ea6d9b35557fc743609aa4bf1000d7a079a00d7',
    ],
    [
      '005_rename_mqmt_to_qmt.sql',
      '91273173bb886edda161fcc046481a3c12eda37154277b63db35e08f51b88366',
    ],
    [
      '006_strategy_platform_core.sql',
      '654937d497a1072fb7880e797f0a63b24e3da7f720cf2d528009a4c3875897a8',
    ],
    [
      '007_k_volume_amount_exact_decimal.sql',
      '18e09b481cd8a28fcc82e75353fc0c67ad38078ef10355fff993a1f4ea40a4f9',
    ],
    [
      '008_remove_k_extension_full_code.sql',
      '80e3f31f265d1e24efe5f612b1735f8c1bc874cc7d6ab8d608fc4841dd4ad600',
    ],
    [
      '009_strategy_database_integrity.sql',
      '82d2ff311ab2f5345ded55060a0ea162707228e5b6ad6f91eac3c4040a284ac7',
    ],
    [
      '010_normalize_managed_column_names.sql',
      '8e90ae62370edf6796cf6e385e9d8dc12866933208e0f8f29ca560de6453132a',
    ],
    [
      '011_normalize_audit_timestamp_names.sql',
      '0defd6fc436114bc6030bac7b4c84a9aebb9771ed93de53d328eab4daa81acf3',
    ],
    [
      '012_remove_qmt_effective_dividend_type.sql',
      '7753141113ed4330a6e9fb49b05c724264a93b1e1f8f863c3a810c38c1d9ac89',
    ],
    [
      '013_remove_qmt_native_period.sql',
      '7db3d388d8a01ac45031ed43c384f3acfa5fdd1ffc48e83636e9475b398c2d47',
    ],
    [
      '014_evolve_strategy_evaluation_contract.sql',
      '57380491705224069516a32efcd8b7a9079d40fd0a6fe6cd0c34d18ab602e2af',
    ],
    [
      '015_add_realtime_subscription_assignments.sql',
      '0ffd99dcc5de4c9d2d1c77c9d2c60e13286e1bbc67eb2dc58f49f43f46070793',
    ],
  ]);

  it.each(appModulePaths)(
    '%s disables TypeORM synchronize explicitly',
    (modulePath) => {
      const source = readRepoFile(modulePath);

      expect(source).toContain('synchronize: false');
      expect(source).not.toMatch(
        /synchronize:\s*configService\.get\(['"]NODE_ENV['"]\)\s*!==\s*['"]production['"]/,
      );
    },
  );

  it.each(typeormConfigPaths)(
    '%s interprets MySQL DATETIME as the market wall clock',
    (modulePath) => {
      expect(readRepoFile(modulePath)).toContain("timezone: '+08:00'");
    },
  );

  it('keeps migration 006 byte-identical and aligns alert dedupe metadata', () => {
    const migration = readFileSync(
      join(
        process.cwd(),
        'deploy/database/migrations/006_strategy_platform_core.sql',
      ),
    );
    const entity = readRepoFile(
      'libs/shared-data/src/entities/strategy-alert-event.entity.ts',
    );

    expect(createHash('sha256').update(migration).digest('hex')).toBe(
      '654937d497a1072fb7880e797f0a63b24e3da7f720cf2d528009a4c3875897a8',
    );
    expect(migration.toString('utf8')).toContain(
      'UNIQUE KEY `uq_strategy_alert_events_dedupe_key` (`dedupe_key`)',
    );
    expect(entity).toContain(
      "@Index('uq_strategy_alert_events_dedupe_key', ['dedupeKey'], { unique: true })",
    );
  });

  it('adds a forward-only exact nullable K measure migration', () => {
    const migration = readRepoFile(
      'deploy/database/migrations/007_k_volume_amount_exact_decimal.sql',
    );
    const entity = readRepoFile('libs/shared-data/src/entities/k.entity.ts');
    const audit = readRepoFile('deploy/database/audit-k-decimal-migration.sql');

    expect(migration).toContain('MODIFY COLUMN `volume` decimal(36,8) NULL');
    expect(migration).toContain('MODIFY COLUMN `amount` decimal(36,8) NULL');
    expect(entity).toContain("type: 'decimal'");
    expect(entity).toContain('precision: 36');
    expect(entity).toContain('scale: 8');
    expect(entity).toContain('volume: string | null = null');
    expect(entity).toContain('amount: string | null = null');
    expect(audit).toContain('normalized_row_digest');
    expect(audit).toContain('CAST(`volume` AS decimal(36,8))');
    expect(audit).toContain('CAST(`amount` AS decimal(36,8))');
  });

  it('expands K OHLC price columns to DECIMAL(20,4) with migration 040', () => {
    const migration = readRepoFile(
      'deploy/database/migrations/040_expand_k_price_decimal4.sql',
    );
    const entity = readRepoFile('libs/shared-data/src/entities/k.entity.ts');

    expect(migration).toContain('ALTER TABLE `k`');
    for (const column of ['open', 'high', 'low', 'close']) {
      expect(migration).toContain(
        `MODIFY COLUMN \`${column}\` decimal(20,4) NOT NULL`,
      );
    }
    expect(entity.match(/precision:\s*20/g)).toHaveLength(4);
    expect(entity.match(/scale:\s*4/g)).toHaveLength(4);
    expect(entity).not.toContain('scale: 2');
  });

  it('removes retired K extension fullCode columns with migration 008', () => {
    const migration = readRepoFile(
      'deploy/database/migrations/008_remove_k_extension_full_code.sql',
    );
    const providerAudit = readRepoFile(
      'deploy/database/audit-provider-format-code.sql',
    );

    for (const table of [
      'k_extensions_tdx',
      'k_extensions_qmt',
      'k_extensions_ef',
    ]) {
      expect(migration).toContain(`ALTER TABLE \`${table}\``);
    }
    expect(migration.match(/DROP COLUMN `fullCode`/g)).toHaveLength(3);
    expect(providerAudit).toContain("`source` IN ('tdx', 'qmt')");
    expect(providerAudit).toContain("NOT REGEXP '^[0-9]{6}\\\\.(SH|SZ|BJ)$'");
  });

  it('hardens strategy ownership and evidence with migration 009', () => {
    const migration = readRepoFile(
      'deploy/database/migrations/009_strategy_database_integrity.sql',
    );
    const audit = readRepoFile(
      'deploy/database/audit-strategy-database-integrity.sql',
    );

    expect(migration).toContain(
      'UNIQUE KEY `uq_strategy_versions_definition_id`',
    );
    expect(migration).toContain('FOREIGN KEY (`id`, `current_version_id`)');
    expect(migration).toContain(
      "CHECK (`status` <> 'enabled' OR `current_version_id` IS NOT NULL)",
    );
    expect(
      migration.match(/`(?:context|rule)_snapshot` json NOT NULL/g),
    ).toHaveLength(4);
    for (const column of [
      'strategy_definition_id',
      'strategy_version_id',
      'period',
      'source',
    ]) {
      expect(migration).toContain(`DROP COLUMN \`${column}\``);
    }
    expect(migration).toContain(
      'UNIQUE KEY `uq_backtest_signal_results_run_security_time`',
    );
    for (const checkName of [
      'current_version_missing_or_foreign',
      'enabled_definition_without_current_version',
      'strategy_signal_null_snapshot',
      'backtest_result_null_snapshot',
      'backtest_result_run_mismatch',
      'duplicate_backtest_result_identity',
    ]) {
      expect(audit).toContain(`'${checkName}'`);
    }
    expect(audit).not.toMatch(/\bUPDATE\b/i);
    expect(audit).not.toContain('JSON_OBJECT');
  });

  it('audits legacy Chan tables without adding destructive DDL', () => {
    const audit = readRepoFile('deploy/database/audit-legacy-chan-tables.sql');

    for (const table of [
      'chan_bis',
      'chan_fenxings',
      'chan_index_periods',
      'chan_states',
    ]) {
      expect(audit).toContain(`'${table}'`);
    }
    expect(audit).toContain('exact_count_sql');
    expect(audit).toContain('capture_ddl_sql');
    expect(audit).toContain('SHOW CREATE TABLE');
    expect(audit).not.toMatch(
      /\b(?:DROP|ALTER|TRUNCATE|DELETE|UPDATE)\s+TABLE\b/i,
    );
  });

  it.each([...immutableMigrationDigests])(
    'keeps migration %s byte-identical',
    (migrationName, expectedDigest) => {
      const migration = readFileSync(
        join(process.cwd(), 'deploy/database/migrations', migrationName),
      );

      expect(createHash('sha256').update(migration).digest('hex')).toBe(
        expectedDigest,
      );
    },
  );

  it('normalizes exactly the approved managed camelCase columns in migration 010', () => {
    const migration = readRepoFile(
      'deploy/database/migrations/010_normalize_managed_column_names.sql',
    );
    const audit = readRepoFile(
      'deploy/database/audit-managed-column-names.sql',
    );
    const mappings = [
      ['security_source_configs', 'formatCode', 'format_code'],
      ['k', 'securityId', 'security_id'],
      ['k_extensions_ef', 'changePct', 'change_pct'],
      ['k_extensions_ef', 'changeAmt', 'change_amt'],
      ['k_extensions_ef', 'turnoverRate', 'turnover_rate'],
      ['k_extensions_ef', 'volumeCount', 'volume_count'],
      ['k_extensions_ef', 'innerVolume', 'inner_volume'],
      ['k_extensions_ef', 'outerVolume', 'outer_volume'],
      ['k_extensions_ef', 'prevClose', 'prev_close'],
      ['k_extensions_ef', 'prevOpen', 'prev_open'],
      ['k_extensions_tdx', 'forwardFactor', 'forward_factor'],
      ['k_extensions_tdx', 'volInStock', 'vol_in_stock'],
      ['k_extensions_tdx', 'backwardFactor', 'backward_factor'],
      ['k_extensions_tdx', 'volumeRatio', 'volume_ratio'],
      ['k_extensions_tdx', 'turnoverRate', 'turnover_rate'],
      ['k_extensions_tdx', 'turnoverAmount', 'turnover_amount'],
      ['k_extensions_tdx', 'totalMarketValue', 'total_market_value'],
      ['k_extensions_tdx', 'floatMarketValue', 'float_market_value'],
      ['k_extensions_tdx', 'earningsPerShare', 'earnings_per_share'],
      ['k_extensions_tdx', 'priceEarningsRatio', 'price_earnings_ratio'],
      ['k_extensions_tdx', 'priceToBookRatio', 'price_to_book_ratio'],
      ['k_extensions_qmt', 'preClose', 'pre_close'],
      ['k_extensions_qmt', 'suspendFlag', 'suspend_flag'],
      ['k_extensions_qmt', 'openInterest', 'open_interest'],
      ['k_extensions_qmt', 'effectiveDividendType', 'effective_dividend_type'],
      ['k_extensions_qmt', 'nativePeriod', 'native_period'],
    ] as const;

    expect(migration.match(/RENAME COLUMN/g)).toHaveLength(mappings.length);
    for (const [table, oldName, newName] of mappings) {
      expect(migration).toContain(
        `RENAME COLUMN \`${oldName}\` TO \`${newName}\``,
      );
      expect(audit).toContain(`('${table}', '${oldName}', '${newName}')`);
    }
    expect(audit).toContain('post_migration_ready');
    expect(audit).toContain('invalid_mapping_count');
    expect(audit).toContain("REGEXP BINARY '[A-Z]'");
  });

  it('normalizes exactly five legacy audit timestamp pairs in migration 011', () => {
    const migration = readRepoFile(
      'deploy/database/migrations/011_normalize_audit_timestamp_names.sql',
    );
    const audit = readRepoFile('deploy/database/audit-timestamp-names.sql');
    const tables = [
      'security_source_configs',
      'k',
      'k_extensions_ef',
      'k_extensions_tdx',
      'k_extensions_qmt',
    ];

    expect(migration.match(/RENAME COLUMN/g)).toHaveLength(10);
    for (const table of tables) {
      expect(migration).toContain(`ALTER TABLE \`${table}\``);
      expect(audit).toContain(
        `('${table}', 'create_time', 'created_at', 'created')`,
      );
      expect(audit).toContain(
        `('${table}', 'update_time', 'updated_at', 'updated')`,
      );
    }
    expect(audit).toContain('post_migration_ready');
    expect(audit).toContain('invalid_mapping_count');
    expect(audit).toContain('invalid_attribute_count');
  });

  it('removes redundant QMT effective dividend request provenance', () => {
    const migration = readRepoFile(
      'deploy/database/migrations/012_remove_qmt_effective_dividend_type.sql',
    );
    const audit = readRepoFile(
      'deploy/database/audit-qmt-effective-dividend-type-removal.sql',
    );
    const entity = readRepoFile(
      'libs/shared-data/src/entities/k-extension-qmt.entity.ts',
    );
    const source = readRepoFile(
      'apps/mist/src/sources/qmt/qmt-source.service.ts',
    );

    expect(migration).toContain('DROP COLUMN `effective_dividend_type`');
    expect(audit).toContain(
      "AND BINARY `column_name` = BINARY 'effective_dividend_type'",
    );
    expect(entity).not.toContain('effectiveDividendType');
    expect(source).not.toContain('effectiveDividendType');
    expect(source).toContain('dividend_type: QMT_CANONICAL_DIVIDEND_TYPE');
  });

  it('removes redundant QMT native request-period provenance', () => {
    const migration = readRepoFile(
      'deploy/database/migrations/013_remove_qmt_native_period.sql',
    );
    const audit = readRepoFile(
      'deploy/database/audit-qmt-native-period-removal.sql',
    );
    const entity = readRepoFile(
      'libs/shared-data/src/entities/k-extension-qmt.entity.ts',
    );
    const source = readRepoFile(
      'apps/mist/src/sources/qmt/qmt-source.service.ts',
    );

    expect(migration).toContain('DROP COLUMN `native_period`');
    expect(audit).toContain(
      "AND BINARY `column_name` = BINARY 'native_period'",
    );
    expect(entity).not.toContain('nativePeriod');
    expect(source).not.toContain('nativePeriod:');
    expect(source).toContain('period: nativePeriod');
  });

  it('evolves the zero-data strategy contract with migration 014', () => {
    const migration = readRepoFile(
      'deploy/database/migrations/014_evolve_strategy_evaluation_contract.sql',
    );
    const audit = readRepoFile(
      'deploy/database/audit-strategy-evaluation-contract.sql',
    );
    const readback = readRepoFile(
      'deploy/database/readback-strategy-evaluation-contract.sql',
    );
    const versionEntity = readRepoFile(
      'libs/shared-data/src/entities/strategy-version.entity.ts',
    );
    const signalEntity = readRepoFile(
      'libs/shared-data/src/entities/strategy-signal.entity.ts',
    );

    expect(migration).toContain('@strategy_contract_row_count = 0');
    expect(migration).toContain('@strategy_contract_known_state = 1');
    expect(migration).toContain(
      "ADD COLUMN `signal_kind` enum(''entry'',''exit'') NOT NULL AFTER `rule`",
    );
    expect(migration).toContain('DROP COLUMN `security_code`');
    expect(migration).toContain('ADD COLUMN `security_id` int NOT NULL');
    expect(migration).toContain(
      "ADD COLUMN `signal_kind` enum(''entry'',''exit'') NOT NULL AFTER `signal_source`",
    );
    expect(migration).toContain(
      'ADD CONSTRAINT `fk_strategy_signals_security`',
    );
    expect(migration).toContain('ON DELETE RESTRICT ON UPDATE RESTRICT');
    expect(migration).toContain(
      'ADD KEY `idx_strategy_signals_security_time` (`security_id`,`signal_time`)',
    );
    expect(migration).not.toContain('ADD UNIQUE KEY');
    expect(migration).not.toMatch(/DEFAULT\s+['"]?entry/i);
    expect(migration).not.toMatch(/\bUPDATE\s+`?strategy_/i);
    expect(migration).not.toContain('SIGNAL SQLSTATE');
    expect(migration).toContain(
      'strategy_evaluation_migration_requires_zero_rows_and_exact_schema_state',
    );

    expect(audit).toContain('strategy_signal_security_fk_count');
    expect(readback).toContain('unapproved_signal_unique_count');
    expect(readback).toContain('fk_strategy_signals_security');
    expect(versionEntity).toContain("name: 'signal_kind'");
    expect(versionEntity).not.toMatch(/signalKind[\s\S]{0,180}default:/);
    expect(signalEntity).toContain("name: 'security_id'");
    expect(signalEntity).not.toContain('securityCode:');
    expect(signalEntity).toContain(
      "foreignKeyConstraintName: 'fk_strategy_signals_security'",
    );
    expect(signalEntity).toContain("onDelete: 'RESTRICT'");
    expect(signalEntity).toContain("onUpdate: 'RESTRICT'");
  });

  it('adds immutable realtime routing assignments with migration 015', () => {
    const migration = readRepoFile(
      'deploy/database/migrations/015_add_realtime_subscription_assignments.sql',
    );
    const audit = readRepoFile(
      'deploy/database/audit-realtime-subscription-assignments.sql',
    );
    const readback = readRepoFile(
      'deploy/database/readback-realtime-subscription-assignments.sql',
    );

    expect(migration).toContain(
      'CREATE TABLE IF NOT EXISTS `realtime_subscription_assignments`',
    );
    expect(migration).toContain(
      'UNIQUE KEY `uq_security_source_configs_id_security` (`id`,`security_id`)',
    );
    expect(migration).toContain(
      'KEY `idx_security_source_configs_source` (`source`)',
    );
    expect(migration).toContain(
      'UNIQUE KEY `uq_realtime_subscription_assignments_security` (`security_id`)',
    );
    expect(migration).toContain(
      'UNIQUE KEY `uq_realtime_subscription_assignments_source_config` (`source_config_id`)',
    );
    expect(migration).toContain(
      'CONSTRAINT `fk_realtime_subscription_assignments_security`',
    );
    expect(migration).toContain(
      'CONSTRAINT `fk_realtime_subscription_assignments_source_config`',
    );
    expect(migration).toContain('ON DELETE RESTRICT ON UPDATE RESTRICT');
    expect(migration).not.toMatch(/\bdesired\b/i);
    expect(migration).not.toMatch(
      /\bINSERT\s+INTO\s+`realtime_subscription_assignments`/i,
    );
    expect(migration).not.toContain('SIGNAL SQLSTATE');
    expect(migration).toContain(
      'realtime_assignment_migration_requires_exact_known_schema_state',
    );

    expect(audit).toContain('`schema_migrations`');
    expect(audit).toContain('`information_schema`.`COLUMNS`');
    expect(audit).toContain('`information_schema`.`STATISTICS`');
    expect(audit).toContain('`information_schema`.`KEY_COLUMN_USAGE`');
    expect(readback).toContain('015_add_realtime_subscription_assignments.sql');
    expect(readback).toContain('orphan_or_cross_security_assignment_count');
    expect(readback).toContain('ineligible_assignment_count');
  });

  it('creates independent 1:1 etf_metadata table aligned with EtfMetadata in migration 041', () => {
    const migration = readRepoFile(
      'deploy/database/migrations/041_create_etf_metadata.sql',
    );
    const entity = readRepoFile(
      'libs/shared-data/src/entities/etf-metadata.entity.ts',
    );
    const securityEntity = readRepoFile(
      'libs/shared-data/src/entities/security.entity.ts',
    );
    const enumSource = readRepoFile(
      'libs/shared-data/src/enums/etf-asset-class.enum.ts',
    );

    expect(migration).toContain('CREATE TABLE IF NOT EXISTS `etf_metadata`');
    expect(migration).toContain('`security_id` int NOT NULL');
    expect(migration).toContain('`ts_code` varchar(20) NOT NULL');
    expect(migration).toContain('`tracking_index_code` varchar(128) NULL');
    expect(migration).toContain('`tracking_index_name` varchar(128) NULL');
    expect(migration).toContain(
      "enum('SECTOR_ETF','BROAD_ETF','BOND_ETF','MONEY_ETF','COMMODITY_ETF','CROSS_BORDER_ETF','OTHER_ETF')",
    );
    expect(migration).toContain(
      'UNIQUE KEY `uq_etf_metadata_security_id` (`security_id`)',
    );
    expect(migration).toContain(
      'UNIQUE KEY `uq_etf_metadata_ts_code` (`ts_code`)',
    );
    expect(migration).toContain(
      'KEY `idx_etf_metadata_asset_class` (`asset_class`)',
    );
    expect(migration).toContain(
      'KEY `idx_etf_metadata_tracking_index` (`tracking_index_code`)',
    );
    expect(migration).toContain(
      'KEY `idx_etf_metadata_theme_group` (`theme_group`)',
    );
    expect(migration).toContain(
      'KEY `idx_etf_metadata_list_date` (`list_date`)',
    );
    expect(migration).toContain('CONSTRAINT `fk_etf_metadata_security`');
    expect(migration).toContain(
      'FOREIGN KEY (`security_id`) REFERENCES `securities` (`id`)',
    );
    expect(migration).toContain('ON DELETE CASCADE ON UPDATE RESTRICT');

    expect(entity).toContain("@Entity({ name: 'etf_metadata' })");
    expect(entity).toContain(
      "foreignKeyConstraintName: 'fk_etf_metadata_security'",
    );
    expect(entity).toContain("onDelete: 'CASCADE'");
    expect(entity).toContain("onUpdate: 'RESTRICT'");
    expect(securityEntity).not.toContain('EtfMetadata');

    for (const value of [
      'SECTOR_ETF',
      'BROAD_ETF',
      'BOND_ETF',
      'MONEY_ETF',
      'COMMODITY_ETF',
      'CROSS_BORDER_ETF',
      'OTHER_ETF',
    ]) {
      expect(enumSource).toContain(`${value} = '${value}'`);
    }
  });

  it('expands virtual_fill_events with portfolio and strategy ownership in migration 043', () => {
    const migration = readRepoFile(
      'deploy/database/migrations/043_expand_virtual_fill_events_portfolio.sql',
    );

    expect(migration).toContain('ALTER TABLE `virtual_fill_events`');
    expect(migration).toContain('`portfolio_id`');
    expect(migration).toContain('`strategy_id`');
    expect(migration).toContain('`idx_virtual_fill_events_portfolio_day`');
  });
});
