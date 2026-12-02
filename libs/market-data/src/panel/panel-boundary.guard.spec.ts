import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import ts from 'typescript';
import * as panelExports from '@app/market-data/panel';

const repositoryRoot = process.cwd();
const marketDataIndex = join(
  repositoryRoot,
  'libs',
  'market-data',
  'src',
  'index.ts',
);
const panelRoot = join(repositoryRoot, 'libs', 'market-data', 'src', 'panel');

function collectTsFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const fullPath = join(directory, entry);
    if (statSync(fullPath).isDirectory()) {
      return collectTsFiles(fullPath);
    }
    return fullPath.endsWith('.ts') ? [fullPath] : [];
  });
}

function extractModuleSpecifiers(file: string): string[] {
  const sourceFile = ts.createSourceFile(
    file,
    readFileSync(file, 'utf8'),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const specifiers: string[] = [];

  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isCallExpression(node) &&
      node.arguments.length === 1 &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) &&
          node.expression.text === 'require'))
    ) {
      specifiers.push(node.arguments[0].text);
    }
    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return specifiers;
}

describe('Panel subpath boundary guard (@app/market-data/panel)', () => {
  it('resolves @app/market-data/panel exports via subpath alias', () => {
    expect(typeof panelExports.MySqlPanelDataAdapter).toBe('function');
    expect(typeof panelExports.LocalFixturePanelDataAdapter).toBe('function');
    expect(typeof panelExports.PanelFeatureCache).toBe('function');
    expect(typeof panelExports.materializePanelFrame).toBe('function');
  });

  it('registers @app/market-data/panel before wildcard in tsconfig.json and package.json without touching nest-cli.json', () => {
    const tsConfig = JSON.parse(
      readFileSync(join(repositoryRoot, 'tsconfig.json'), 'utf8'),
    ) as { compilerOptions: { paths: Record<string, string[]> } };
    const packageJson = JSON.parse(
      readFileSync(join(repositoryRoot, 'package.json'), 'utf8'),
    ) as { jest: { moduleNameMapper: Record<string, string> } };
    const nestCli = JSON.parse(
      readFileSync(join(repositoryRoot, 'nest-cli.json'), 'utf8'),
    ) as { projects: Record<string, unknown> };

    const tsPathKeys = Object.keys(tsConfig.compilerOptions.paths);
    expect(tsConfig.compilerOptions.paths['@app/market-data/panel']).toEqual([
      'libs/market-data/src/panel/index.ts',
    ]);
    expect(tsPathKeys.indexOf('@app/market-data/panel')).toBeGreaterThan(-1);
    expect(tsPathKeys.indexOf('@app/market-data/panel')).toBeLessThan(
      tsPathKeys.indexOf('@app/market-data/*'),
    );

    const mapperKeys = Object.keys(packageJson.jest.moduleNameMapper);
    expect(packageJson.jest.moduleNameMapper['^@app/market-data/panel$']).toBe(
      '<rootDir>/libs/market-data/src/panel/index.ts',
    );
    expect(mapperKeys.indexOf('^@app/market-data/panel$')).toBeGreaterThan(-1);
    expect(mapperKeys.indexOf('^@app/market-data/panel$')).toBeLessThan(
      mapperKeys.indexOf('^@app/market-data/(.*)$'),
    );

    expect(nestCli.projects['market-data-panel']).toBeUndefined();
    expect(nestCli.projects.panel).toBeUndefined();
  });

  it('isolates libs/market-data/src/index.ts from panel, mysql2, nodejs-polars, and node:fs', () => {
    const rootSpecifiers = extractModuleSpecifiers(marketDataIndex);
    const forbidden = rootSpecifiers.filter(
      (spec) =>
        spec.includes('panel') ||
        spec === 'mysql2' ||
        spec.startsWith('mysql2/') ||
        spec === 'nodejs-polars' ||
        spec.startsWith('nodejs-polars/') ||
        spec === 'node:fs' ||
        spec === 'fs',
    );
    expect(forbidden).toEqual([]);
  });

  it('keeps panel runtime modules free of NestJS, TypeORM, and app-layer imports', () => {
    const runtimeFiles = collectTsFiles(panelRoot).filter(
      (file) => !file.endsWith('.spec.ts'),
    );
    const forbiddenPrefixes = ['@nestjs', 'typeorm', 'apps/'];
    const violations = runtimeFiles.flatMap((file) =>
      extractModuleSpecifiers(file)
        .filter((spec) =>
          forbiddenPrefixes.some(
            (prefix) => spec === prefix || spec.startsWith(`${prefix}/`),
          ),
        )
        .map((spec) => `${relative(repositoryRoot, file)} -> ${spec}`),
    );
    expect(violations).toEqual([]);
  });
});
