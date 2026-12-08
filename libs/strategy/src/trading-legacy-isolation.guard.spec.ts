import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import ts from 'typescript';
import * as strategyTopLevel from './index';

/**
 * S2-11 + S3-D 退役防复活 AST 门禁：
 * 1. `libs/strategy/src/trading-legacy` 目录及 S3-D 退役旧实时/通知垫片文件已物理删除，严禁复活；
 * 2. `@app/strategy` 顶层入口 (`libs/strategy/src/index.ts`) 不得导出已退役的单标的引擎/账本/
 *    流水线及 `RealtimeKernelPool` 符号；
 * 3. `tsconfig.json` 与 `package.json` 不得保留 `@app/strategy/trading-legacy` 路径映射；
 * 4. 全仓源码（`apps/`、`libs/`、`tools/`，`*.guard.spec.ts` 除外）严禁出现 `trading-legacy`；
 * 5. 多标的组合引擎与在线链路复用的 `trading-shared` 纯工具继续由 `@app/strategy` 顶层导出；
 * 6. [S3-D AST 守卫 1] 全仓 `apps/`、`libs/`、`tools/`（守卫文件自身除外）严禁复活
 *    `RealtimeKernelPool`、`RealtimeStrategyEvaluationService`、`NotificationTradingEngine`、
 *    `REALTIME_PORTFOLIO_MODE`、`resolveRealtimePortfolioMode`、`SignalPreMarketWarmupService`；
 * 7. [S3-D AST 守卫 2] `apps/notification/src/**` 严禁导入或引用
 *    `PortfolioSignalGroupSession`、`PortfolioEngine`、`MultiAssetBroker`、`PortfolioLedger`
 *    及 `@app/portfolio-engine`（锁定 `apps/notification` 为纯投递与账本审计薄层）；
 * 8. [S3-D AST 守卫 3] `apps/signal/src/**` 不得绕过 `@app/portfolio-engine` 自行构造旧单标评估循环。
 */
describe('Trading Legacy & S3-D Retirement Anti-Resurrection Guard (AST)', () => {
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
    'RealtimeKernelPool',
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

  const retiredS3DFiles = [
    'libs/strategy/src/kernel/adapters/realtime-kernel-pool.ts',
    'libs/signal/src/runtime/realtime-strategy-evaluation.service.ts',
    'apps/signal/src/realtime/signal-pre-market-warmup.service.ts',
    'apps/notification/src/trading/trading-engine.provider.ts',
    'apps/notification/src/trading/account-fold.ts',
    'apps/notification/src/trading/trading-manual.ts',
  ] as const;

  const forbiddenResurrectedSymbols = [
    'RealtimeKernelPool',
    'RealtimeStrategyEvaluationService',
    'NotificationTradingEngine',
    'REALTIME_PORTFOLIO_MODE',
    'resolveRealtimePortfolioMode',
    'SignalPreMarketWarmupService',
  ] as const;

  const forbiddenNotificationEngineSymbols = new Set([
    'PortfolioSignalGroupSession',
    'PortfolioEngine',
    'MultiAssetBroker',
    'PortfolioLedger',
  ]);

  const forbiddenSignalSingleAssetSymbols = new Set([
    'StrategyEvaluationKernel',
    'RealtimePeriodBuilder',
    'DecisionFlowEvaluator',
    'RealtimeKernelPool',
    'RealtimeStrategyEvaluationService',
    'SignalPreMarketWarmupService',
  ]);

  const repoRoot = join(__dirname, '..', '..', '..');

  const collectSourceFiles = (
    dir: string,
    extensions: readonly string[] = ['.ts', '.js', '.mjs', '.cjs'],
  ): string[] => {
    if (!existsSync(dir)) return [];
    const entries = readdirSync(dir);
    const out: string[] = [];
    for (const name of entries) {
      if (name === 'node_modules' || name === 'dist') {
        continue;
      }
      const full = join(dir, name);
      const st = statSync(full);
      if (st.isDirectory()) {
        out.push(...collectSourceFiles(full, extensions));
      } else if (extensions.some((ext) => full.endsWith(ext))) {
        out.push(full);
      }
    }
    return out;
  };

  it('1. libs/strategy/src/trading-legacy 目录与 S3-D 退役旧实时/通知垫片文件均已物理删除', () => {
    expect(existsSync(join(__dirname, 'trading-legacy'))).toBe(false);
    const resurrected = retiredS3DFiles.filter((rel) =>
      existsSync(join(repoRoot, rel)),
    );
    expect(resurrected).toEqual([]);
  });

  it('2. libs/strategy/src/index.ts 不得导出 ./position / ./trading / ./pipeline / ./trading-legacy', () => {
    const indexPath = join(__dirname, 'index.ts');
    const source = readFileSync(indexPath, 'utf8');

    expect(source).not.toMatch(/['"]\.\/position['"]/);
    expect(source).not.toMatch(/['"]\.\/trading['"]/);
    expect(source).not.toMatch(/['"]\.\/pipeline['"]/);
    expect(source).not.toMatch(/['"]\.\/trading-legacy['"]/);
  });

  it('3. @app/strategy 顶层入口不得暴露任何已退役的单标的引擎/账本/流水线/实时池符号', () => {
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

  it('7. [AST 防复活守卫 1] 全仓 apps/、libs/、tools/、test/（守卫自身除外）严禁复活已退役实时/开关/通知引擎符号', () => {
    const scanDirs = [
      join(repoRoot, 'apps'),
      join(repoRoot, 'libs'),
      join(repoRoot, 'tools'),
      join(repoRoot, 'test'),
    ];
    const violations: string[] = [];
    for (const dir of scanDirs) {
      for (const file of collectSourceFiles(dir)) {
        if (file.endsWith('.guard.spec.ts')) {
          continue;
        }
        const rel = relative(repoRoot, file).split(sep).join('/');
        const hits = findAstTokenHits(
          file,
          readFileSync(file, 'utf8'),
          forbiddenResurrectedSymbols,
        );
        for (const hit of hits) {
          violations.push(`${rel}:${hit.line} -> ${hit.symbol}`);
        }
      }
    }
    expect(violations).toEqual([]);

    // AST 检测器自检：覆盖 import、变量引用、字符串字面量、模板字符串与 process.env 下标访问
    const syntheticHits = findAstTokenHits(
      'synthetic.ts',
      `import { RealtimeKernelPool } from '@app/strategy';
       const mode = process.env['REALTIME_PORTFOLIO_MODE'];
       const fn = resolveRealtimePortfolioMode(mode);
       const svc = new RealtimeStrategyEvaluationService(new RealtimeKernelPool({} as never));
       const eng = new NotificationTradingEngine();`,
      forbiddenResurrectedSymbols,
    );
    const detected = new Set(syntheticHits.map((h) => h.symbol));
    expect(detected.has('RealtimeKernelPool')).toBe(true);
    expect(detected.has('REALTIME_PORTFOLIO_MODE')).toBe(true);
    expect(detected.has('resolveRealtimePortfolioMode')).toBe(true);
    expect(detected.has('RealtimeStrategyEvaluationService')).toBe(true);
    expect(detected.has('NotificationTradingEngine')).toBe(true);
  });

  it('8. [AST 防复活守卫 2] apps/notification/src/** 严禁导入或引用组合状态机类，锁定纯投递与账本审计薄层', () => {
    const notificationFiles = collectSourceFiles(
      join(repoRoot, 'apps', 'notification', 'src'),
      ['.ts'],
    );
    expect(notificationFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of notificationFiles) {
      const rel = relative(repoRoot, file).split(sep).join('/');
      const text = readFileSync(file, 'utf8');
      const ast = inspectImportsAndIdentifiers(file, text);

      for (const spec of ast.moduleSpecifiers) {
        if (
          spec === '@app/portfolio-engine' ||
          spec.startsWith('@app/portfolio-engine/')
        ) {
          violations.push(`${rel} imports forbidden module ${spec}`);
        }
      }
      for (const sym of ast.importedSymbols) {
        if (forbiddenNotificationEngineSymbols.has(sym)) {
          violations.push(`${rel} imports forbidden symbol ${sym}`);
        }
      }
      for (const id of ast.identifiers) {
        if (forbiddenNotificationEngineSymbols.has(id)) {
          violations.push(`${rel} references forbidden identifier ${id}`);
        }
      }
    }
    expect(violations).toEqual([]);

    // 正向自检：确认 fail-closed 契约存在于 AlertChannelDeliveryService
    const deliveryFile = join(
      repoRoot,
      'apps',
      'notification',
      'src',
      'delivery',
      'alert-channel-delivery.service.ts',
    );
    const deliveryAst = inspectImportsAndIdentifiers(
      deliveryFile,
      readFileSync(deliveryFile, 'utf8'),
    );
    expect(deliveryAst.importedSymbols).toContain(
      'decodePortfolioAlertPayloadV1',
    );
    expect(deliveryAst.identifiers).toContain(
      'INVALID_PORTFOLIO_ALERT_PAYLOAD',
    );
  });

  it('9. [AST 防复活守卫 3] apps/signal/src/** 生产源码不得绕过 @app/portfolio-engine 构造旧单标评估循环', () => {
    const signalRuntimeFiles = collectSourceFiles(
      join(repoRoot, 'apps', 'signal', 'src'),
      ['.ts'],
    ).filter((file) => !file.endsWith('.spec.ts'));
    expect(signalRuntimeFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    for (const file of signalRuntimeFiles) {
      const rel = relative(repoRoot, file).split(sep).join('/');
      const ast = inspectImportsAndIdentifiers(
        file,
        readFileSync(file, 'utf8'),
      );
      for (const sym of ast.importedSymbols) {
        if (forbiddenSignalSingleAssetSymbols.has(sym)) {
          violations.push(`${rel} imports single-asset bypass symbol ${sym}`);
        }
      }
      for (const id of ast.identifiers) {
        if (forbiddenSignalSingleAssetSymbols.has(id)) {
          violations.push(
            `${rel} references single-asset bypass identifier ${id}`,
          );
        }
      }
    }
    expect(violations).toEqual([]);
  });
});

function scriptKindFor(filePath: string): ts.ScriptKind {
  return filePath.endsWith('.ts') ? ts.ScriptKind.TS : ts.ScriptKind.JS;
}

function findAstTokenHits(
  filePath: string,
  content: string,
  forbidden: readonly string[],
): Array<{ readonly line: number; readonly symbol: string }> {
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(filePath),
  );
  const forbiddenSet = new Set(forbidden);
  const hits: Array<{ readonly line: number; readonly symbol: string }> = [];

  const record = (node: ts.Node, symbol: string): void => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(sourceFile),
    );
    hits.push({ line: line + 1, symbol });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isIdentifier(node)) {
      if (forbiddenSet.has(node.text)) {
        record(node, node.text);
      }
    } else if (
      ts.isStringLiteral(node) ||
      ts.isNoSubstitutionTemplateLiteral(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
    ) {
      for (const sym of forbidden) {
        if (node.text.includes(sym)) {
          record(node, sym);
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return hits;
}

function inspectImportsAndIdentifiers(
  filePath: string,
  content: string,
): {
  readonly moduleSpecifiers: readonly string[];
  readonly importedSymbols: readonly string[];
  readonly identifiers: readonly string[];
} {
  const sourceFile = ts.createSourceFile(
    filePath,
    content,
    ts.ScriptTarget.Latest,
    true,
    scriptKindFor(filePath),
  );
  const moduleSpecifiers: string[] = [];
  const importedSymbols: string[] = [];
  const identifiers: string[] = [];

  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteralLike(node.moduleSpecifier)) {
        moduleSpecifiers.push(node.moduleSpecifier.text);
      }
      const clause = node.importClause;
      if (clause?.name) {
        importedSymbols.push(clause.name.text);
      }
      if (clause?.namedBindings) {
        if (ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            importedSymbols.push(el.propertyName?.text ?? el.name.text);
          }
        } else if (ts.isNamespaceImport(clause.namedBindings)) {
          importedSymbols.push(clause.namedBindings.name.text);
        }
      }
    } else if (ts.isExportDeclaration(node)) {
      if (
        node.moduleSpecifier &&
        ts.isStringLiteralLike(node.moduleSpecifier)
      ) {
        moduleSpecifiers.push(node.moduleSpecifier.text);
      }
      if (node.exportClause && ts.isNamedExports(node.exportClause)) {
        for (const el of node.exportClause.elements) {
          importedSymbols.push(el.propertyName?.text ?? el.name.text);
        }
      }
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      moduleSpecifiers.push(node.moduleReference.expression.text);
      importedSymbols.push(node.name.text);
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length === 1 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === 'require'))
    ) {
      moduleSpecifiers.push(node.arguments[0].text);
    } else if (ts.isIdentifier(node)) {
      identifiers.push(node.text);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return { moduleSpecifiers, importedSymbols, identifiers };
}
