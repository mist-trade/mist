import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import * as strategyTopLevel from './index';
import * as tradingLegacy from './trading-legacy';

/**
 * S2-01 反向边界门禁：
 * 1. `@app/strategy` 顶层入口 (`libs/strategy/src/index.ts`) 不得再导出待退役的
 *    `./position`、`./trading`、`./pipeline` 或 `./trading-legacy`；
 * 2. `@app/strategy` 顶层命名空间不得泄漏单标的交易/撮合/账本/流水线符号；
 * 3. `@app/strategy/trading-legacy` 显式过渡子入口仍完整保留上述符号；
 * 4. 多标的组合引擎复用的纯工具（money/fees/sizing/consolidation）继续由顶层导出。
 */
describe('Trading Legacy Isolation Guard (@app/strategy 顶层收口门禁)', () => {
  const retiredLegacySymbols = [
    'CapitalLedger',
    'PositionStateMachine',
    'TradingEngine',
    'runTradingPipeline',
    'groupSignals',
    'groupKeyOf',
    'foldVirtualFills',
    'createVirtualFillAccumulator',
    'buildTradingManual',
    'formatPeriod',
    'formatYuan',
    'renderTraceChainOf',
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
  ] as const;

  it('1. libs/strategy/src/index.ts 不得再裸 export * ./position / ./trading / ./pipeline / ./trading-legacy', () => {
    const indexPath = join(__dirname, 'index.ts');
    const source = readFileSync(indexPath, 'utf8');

    expect(source).not.toMatch(/['"]\.\/position['"]/);
    expect(source).not.toMatch(/['"]\.\/trading['"]/);
    expect(source).not.toMatch(/['"]\.\/pipeline['"]/);
    expect(source).not.toMatch(/['"]\.\/trading-legacy['"]/);
  });

  it('2. @app/strategy 顶层入口不得泄漏任何 trading-legacy 单标的撮合/账本符号', () => {
    const leaked = retiredLegacySymbols.filter(
      (sym) => sym in strategyTopLevel,
    );
    expect(leaked).toEqual([]);
  });

  it('3. @app/strategy/trading-legacy 显式子入口完整保留过渡期所需 legacy 符号', () => {
    const missing = retiredLegacySymbols.filter(
      (sym) => !(sym in tradingLegacy),
    );
    expect(missing).toEqual([]);
  });

  it('4. trading-shared 纯工具（money / fees / sizing / consolidation）仍在 @app/strategy 顶层可用', () => {
    const missing = sharedUtilitySymbols.filter(
      (sym) => !(sym in strategyTopLevel),
    );
    expect(missing).toEqual([]);
  });

  it('5. S2-E3 收敛门禁：apps/backtest/src 与 tools/strategy-dev 下严禁出现 trading-legacy 运行/测试依赖', () => {
    const repoRoot = join(__dirname, '..', '..', '..');
    const scanDirs = [
      join(repoRoot, 'apps', 'backtest', 'src'),
      join(repoRoot, 'tools', 'strategy-dev'),
    ];
    const collectTsFiles = (dir: string): string[] => {
      const entries = readdirSync(dir);
      const out: string[] = [];
      for (const name of entries) {
        const full = join(dir, name);
        const st = statSync(full);
        if (st.isDirectory()) {
          out.push(...collectTsFiles(full));
        } else if (full.endsWith('.ts')) {
          out.push(full);
        }
      }
      return out;
    };

    const violations: string[] = [];
    for (const dir of scanDirs) {
      for (const file of collectTsFiles(dir)) {
        const text = readFileSync(file, 'utf8');
        if (text.includes('trading-legacy')) {
          violations.push(relative(repoRoot, file));
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
