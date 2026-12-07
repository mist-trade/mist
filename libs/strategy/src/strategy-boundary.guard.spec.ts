import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';
import type {
  StrategyBar,
  StrategyMarketDataPort,
  StrategyMarketObservation,
  StrategyRealtimeMarketDataPort,
  StrategyRealtimeWindow,
  StrategyReplayPage,
  StrategyReplayMarketDataPort,
  StrategyReplayWindow,
  StrategyTrigger,
} from '@app/market-data';

const repositoryRoot = process.cwd();
const sourceRoot = join(repositoryRoot, 'libs', 'strategy', 'src');
const runtimeFiles = typescriptFiles(sourceRoot).filter(
  (file) => !file.endsWith('.spec.ts'),
);

const forbiddenPackagePrefixes = [
  '@nestjs',
  'typeorm',
  'mysql2',
  'ioredis',
  'redis',
  'bullmq',
  '@app/transport',
] as const;

const allowedSiblingImports = new Set([
  '@app/market-data',
  '@app/market-data/*',
  '@app/constants',
  '@app/constants/*',
  '@app/timezone',
  '@app/timezone/*',
]);

describe('Strategy domain boundary', () => {
  it('exposes the complete market-data port without transport or adapter types', () => {
    const port: StrategyMarketDataPort = {
      readReplayPage: async (): Promise<StrategyReplayPage> => ({
        bars: [],
        nextAfterTimestamp: null,
      }),
      loadReplayWindow: async (): Promise<StrategyReplayWindow> => ({
        bars: [],
      }),
      loadRealtimeWindow: async (): Promise<StrategyRealtimeWindow> => ({
        bars: [],
      }),
      resolveRealtimeObservation: async (
        trigger: StrategyTrigger,
      ): Promise<StrategyMarketObservation> => ({
        outcome: 'discarded',
        securityId: trigger.securityId,
        source: trigger.source,
        period: trigger.period,
        timestamp: trigger.timestamp,
      }),
    };

    expect(port).toBeDefined();
  });

  it('lets each runtime implement only its owned capability', () => {
    const replay: StrategyReplayMarketDataPort = {
      readReplayPage: async () => ({
        bars: [],
        nextAfterTimestamp: null,
      }),
      loadReplayWindow: async () => ({
        bars: [],
      }),
    };
    const realtime: StrategyRealtimeMarketDataPort = {
      loadRealtimeWindow: async () => ({ bars: [] }),
      resolveRealtimeObservation: async (trigger) => ({
        outcome: 'discarded',
        securityId: trigger.securityId,
        source: trigger.source,
        period: trigger.period,
        timestamp: trigger.timestamp,
      }),
    };

    expect(replay).toBeDefined();
    expect(realtime).toBeDefined();
  });

  it('keeps canonical quantity and completeness facts in StrategyBar', () => {
    const bar: StrategyBar = {
      securityCode: '000001',
      source: 'tdx',
      period: 1,
      timestamp: new Date('2026-08-03T01:30:00.000Z'),
      open: 10,
      high: 11,
      low: 9,
      close: 10.5,
      volume: null,
      amount: '0',
      type: 'incomplete',
    };

    expect(bar.volume).toBeNull();
    expect(bar.amount).toBe('0');
    expect(bar.type).toBe('incomplete');
  });

  it('does not import framework, persistence, queue or sibling app source', () => {
    const violations = runtimeFiles.flatMap((file) =>
      importsOf(file)
        .filter(
          (source) =>
            forbiddenPackagePrefixes.some(
              (prefix) => source === prefix || source.startsWith(`${prefix}/`),
            ) ||
            (source.startsWith('@app/') &&
              source !== '@app/decimal' &&
              !allowedSiblingImports.has(source) &&
              // The shared indicator core is a pure library (no I/O) and the evaluator delegates
              // KDJ/MACD math to it (see extract-shared-indicators-library).
              source !== '@app/indicators' &&
              // The Chan core is a pure computational geometry library (no I/O) for factor plugins
              source !== '@app/chancore' &&
              // The Pa core is a pure computational price-action library (no I/O); the
              // bar mapper is the single adapter from StrategyBar to PaK.
              source !== '@app/pacore') ||
            source.startsWith('apps/') ||
            source.includes('/apps/') ||
            relativeImportEscapesStrategy(file, source),
        )
        .map((source) => `${relative(repositoryRoot, file)} -> ${source}`),
    );

    expect(violations).toEqual([]);
  });

  it('does not read environment configuration outside loader modules', () => {
    // 约定：只有「从私有挂载目录解析路径」的加载器可以读取环境变量，且必须同时满足两条：
    // 1. 文件名以 `-loader.ts` / `.loader.ts` 结尾；
    // 2. 实现上确有文件系统访问（node:fs），即它确实是加载器而非领域逻辑。
    // 领域代码一律不得触碰 process.env。
    const loaderModule = /[-.]loader\.ts$/;
    const readsFileSystem = (file: string): boolean =>
      importsOf(file).some((source) => source === 'node:fs' || source === 'fs');

    const envReaders = runtimeFiles.filter((file) =>
      /\bprocess\.env\b/.test(readFileSync(file, 'utf8')),
    );

    const violations = envReaders
      .filter((file) => !loaderModule.test(file) || !readsFileSystem(file))
      .map((file) => relative(repositoryRoot, file));

    expect(violations).toEqual([]);
    // 规则自检：命名约定必须真正命中现有加载器，避免正则失效后门禁空转。
    expect(envReaders.length).toBeGreaterThan(0);
  });

  it('forbids reading .securityId inside factor and core kernel modules (persistence/port edges only)', () => {
    const factorFiles = typescriptFiles(join(sourceRoot, 'factor')).filter(
      (file) => !file.endsWith('.spec.ts'),
    );
    const kernelFiles = typescriptFiles(join(sourceRoot, 'kernel')).filter(
      (file) => !file.endsWith('.spec.ts'),
    );
    expect(factorFiles.length).toBeGreaterThan(0);
    expect(kernelFiles.length).toBeGreaterThan(0);

    // 仅持久化边缘与行情端口适配器允许桥接数据库/实时触发的 numeric securityId；
    // 因子插件 (factor/**) 与求值内核核心 (strategy-evaluation-kernel 等) 严禁触碰 .securityId。
    const allowedKernelEdgePrefix = 'libs/strategy/src/kernel/adapters/';
    const allowedKernelEdgeFiles = new Set([
      'libs/strategy/src/kernel/historical-bar-source.ts',
      'libs/strategy/src/kernel/signal-persistence-mapper.ts',
    ]);

    const violations: string[] = [];

    for (const file of factorFiles) {
      const content = readFileSync(file, 'utf8');
      const rel = relative(repositoryRoot, file).split(sep).join('/');
      if (/\bsecurityId\b/.test(content)) {
        violations.push(`${rel} references forbidden identifier securityId`);
      }
      for (const hit of findSecurityIdReads(file, content)) {
        violations.push(`${rel}:${hit.line} reads ${hit.detail}`);
      }
    }

    for (const file of kernelFiles) {
      const rel = relative(repositoryRoot, file).split(sep).join('/');
      if (
        rel.startsWith(allowedKernelEdgePrefix) ||
        allowedKernelEdgeFiles.has(rel)
      ) {
        continue;
      }
      const content = readFileSync(file, 'utf8');
      if (/\.securityId\b/.test(content)) {
        violations.push(`${rel} matches forbidden .securityId read`);
      }
      for (const hit of findSecurityIdReads(file, content)) {
        violations.push(`${rel}:${hit.line} reads ${hit.detail}`);
      }
    }

    // 契约自检：FactorContext 绝不允许重新引入 securityId 字段
    const factorTypesPath = join(sourceRoot, 'factor', 'factor.types.ts');
    const factorContextFields = interfaceMemberNames(
      factorTypesPath,
      'FactorContext',
    );
    expect(factorContextFields).not.toContain('securityId');
    expect(factorContextFields).toContain('securityCode');

    expect(violations).toEqual([]);
  });
});

function relativeImportEscapesStrategy(
  fromFile: string,
  source: string,
): boolean {
  if (!source.startsWith('.')) return false;
  const target = resolve(dirname(fromFile), source);
  return target !== sourceRoot && !target.startsWith(`${sourceRoot}${sep}`);
}

function importsOf(file: string): string[] {
  const sourceFile = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const imports: string[] = [];

  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      imports.push(node.moduleSpecifier.text);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return imports;
}

function findSecurityIdReads(
  file: string,
  content: string,
): Array<{ readonly line: number; readonly detail: string }> {
  const sourceFile = ts.createSourceFile(
    file,
    content,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const hits: Array<{ readonly line: number; readonly detail: string }> = [];
  const record = (node: ts.Node, detail: string): void => {
    const { line } = sourceFile.getLineAndCharacterOfPosition(
      node.getStart(sourceFile),
    );
    hits.push({ line: line + 1, detail });
  };

  const visit = (node: ts.Node): void => {
    if (
      ts.isPropertyAccessExpression(node) &&
      node.name.text === 'securityId'
    ) {
      record(node, `.securityId (${node.getText(sourceFile)})`);
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === 'securityId'
    ) {
      record(node, `['securityId'] (${node.getText(sourceFile)})`);
    } else if (
      ts.isBindingElement(node) &&
      ((node.propertyName &&
        ts.isIdentifier(node.propertyName) &&
        node.propertyName.text === 'securityId') ||
        (!node.propertyName &&
          ts.isIdentifier(node.name) &&
          node.name.text === 'securityId'))
    ) {
      record(node, `destructured securityId (${node.getText(sourceFile)})`);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return hits;
}

function interfaceMemberNames(file: string, interfaceName: string): string[] {
  const sourceFile = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const members: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isInterfaceDeclaration(node) && node.name.text === interfaceName) {
      for (const member of node.members) {
        if (member.name && ts.isIdentifier(member.name)) {
          members.push(member.name.text);
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return members;
}

function typescriptFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const path = join(directory, entry);
    return statSync(path).isDirectory()
      ? typescriptFiles(path)
      : path.endsWith('.ts')
        ? [path]
        : [];
  });
}
