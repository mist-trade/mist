import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import * as strategyTopLevel from './index';

/**
 * S2-11 退役防复活门禁（升级自 S2-01）：
 * 1. `libs/strategy/src/trading-legacy` 目录已物理删除，严禁复活；
 * 2. `@app/strategy` 顶层入口 (`libs/strategy/src/index.ts`) 不得导出已退役的
 *    `./position`、`./trading`、`./pipeline` 或 `./trading-legacy`，且不暴露任何
 *    已退役的单标的交易/撮合/账本/流水线符号；
 * 3. `tsconfig.json` 与 `package.json` 不得保留 `@app/strategy/trading-legacy` 路径映射；
 * 4. 全仓源码（`apps/`、`libs/`、`tools/`，除防复活守卫外）严禁出现 `trading-legacy` 引用；
 * 5. 多标的组合引擎与在线链路复用的 `trading-shared` 纯工具继续由 `@app/strategy` 顶层导出。
 */
describe('Trading Legacy Retirement & Anti-Resurrection Guard (S2-11)', () => {
  const retiredSingleAssetEngineSymbols = [
    'CapitalLedger',
    'PositionStateMachine',
    'TradingEngine',
    'runTradingPipeline',
    'foldVirtualFills',
    'createVirtualFillAccumulator',
    'buildTradingManual',
    'formatPeriod',
    'formatYuan',
    'createDefaultEntryRules',
    'createDefaultExitRules',
    'createDefaultRiskRules',
    'createEntrySizingRule',
    'entryHoldingGate',
    'entryPriceGate',
    'entryRegimeGate',
    'exitSignalRule',
    'fallbackRejectionRule',
    'firstRiskVerdict',
    'firstVerdict',
    'riskSystemicCrunchRule',
    'runGoldenScenario',
    'serializeAccount',
  ] as const;

  const sharedUtilitySymbols = [
    'yuanToLi',
    'liToYuan',
    'applyRatioLi',
    'divHalfUp',
    'LI_PER_YUAN',
    'calculateExecutionFeesLi',
    'applySlippageLi',
    'createAllInWithBuffer',
    'recomputeNextBarOpenBuyQuantity',
    'consolidateGroupByDirection',
    'buildOfflineSignalIdempotencyKey',
    'MarketRiskRegime',
    'resolveIntent',
    'groupKeyOf',
    'groupSignals',
    'renderTraceChainOf',
  ] as const;

  const repoRoot = join(__dirname, '..', '..', '..');

  it('1. libs/strategy/src/trading-legacy 目录已物理删除且不得复活', () => {
    expect(existsSync(join(__dirname, 'trading-legacy'))).toBe(false);
  });

  it('2. libs/strategy/src/index.ts 不得导出 ./position / ./trading / ./pipeline / ./trading-legacy', () => {
    const indexPath = join(__dirname, 'index.ts');
    const source = readFileSync(indexPath, 'utf8');

    expect(source).not.toMatch(/['"]\.\/position['"]/);
    expect(source).not.toMatch(/['"]\.\/trading['"]/);
    expect(source).not.toMatch(/['"]\.\/pipeline['"]/);
    expect(source).not.toMatch(/['"]\.\/trading-legacy['"]/);
  });

  it('3. @app/strategy 顶层入口不得暴露任何已退役的单标的引擎/账本/流水线符号', () => {
    const leaked = retiredSingleAssetEngineSymbols.filter(
      (sym) => sym in strategyTopLevel,
    );
    expect(leaked).toEqual([]);
  });

  it('4. trading-shared 纯工具仍在 @app/strategy 顶层可用', () => {
    const missing = sharedUtilitySymbols.filter(
      (sym) => !(sym in strategyTopLevel),
    );
    expect(missing).toEqual([]);
  });

  it('5. tsconfig.json 与 package.json 不得保留 @app/strategy/trading-legacy 路径映射', () => {
    const tsconfig = JSON.parse(
      readFileSync(join(repoRoot, 'tsconfig.json'), 'utf8'),
    ) as { compilerOptions?: { paths?: Record<string, string[]> } };
    const pkg = JSON.parse(
      readFileSync(join(repoRoot, 'package.json'), 'utf8'),
    ) as { jest?: { moduleNameMapper?: Record<string, string> } };

    expect(
      tsconfig.compilerOptions?.paths?.['@app/strategy/trading-legacy'],
    ).toBeUndefined();
    expect(
      pkg.jest?.moduleNameMapper?.['^@app/strategy/trading-legacy$'],
    ).toBeUndefined();
  });

  it('6. 全仓源码（apps/、libs/、tools/，除防复活守卫外）严禁出现 trading-legacy 引用', () => {
    const scanDirs = [
      join(repoRoot, 'apps'),
      join(repoRoot, 'libs'),
      join(repoRoot, 'tools'),
    ];
    const collectSourceFiles = (dir: string): string[] => {
      const entries = readdirSync(dir);
      const out: string[] = [];
      for (const name of entries) {
        if (name === 'node_modules' || name === 'dist') {
          continue;
        }
        const full = join(dir, name);
        const st = statSync(full);
        if (st.isDirectory()) {
          out.push(...collectSourceFiles(full));
        } else if (
          full.endsWith('.ts') ||
          full.endsWith('.js') ||
          full.endsWith('.mjs') ||
          full.endsWith('.cjs')
        ) {
          out.push(full);
        }
      }
      return out;
    };

    const violations: string[] = [];
    for (const dir of scanDirs) {
      for (const file of collectSourceFiles(dir)) {
        if (file.endsWith('.guard.spec.ts')) {
          continue;
        }
        const text = readFileSync(file, 'utf8');
        if (text.includes('trading-legacy')) {
          violations.push(relative(repoRoot, file).split(sep).join('/'));
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
