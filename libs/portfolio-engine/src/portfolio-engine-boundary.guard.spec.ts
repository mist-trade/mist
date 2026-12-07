import { readFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

const repositoryRoot = process.cwd();
const sourceRoot = join(repositoryRoot, 'libs', 'portfolio-engine', 'src');
const runtimeFiles = typescriptFiles(sourceRoot).filter(
  (file) => !file.endsWith('.spec.ts'),
);

const forbiddenPackagePrefixes = [
  '@app/strategy/trading-legacy',
  '@app/decimal',
  '@app/transport',
  '@app/shared-data',
  '@app/market-data/panel',
  '@nestjs',
  'typeorm',
  'mysql2',
  'ioredis',
  'redis',
  'bullmq',
  'nodejs-polars',
  'axios',
  'undici',
  'dotenv',
] as const;

const allowedAppBarrels = new Set(['@app/strategy', '@app/market-data']);

describe('PortfolioEngine architecture & domain boundary guard', () => {
  it('registers @app/portfolio-engine as one exact Nest library alias', () => {
    const nestConfig = JSON.parse(
      readFileSync(join(repositoryRoot, 'nest-cli.json'), 'utf8'),
    ) as { projects: Record<string, unknown> };
    const tsConfig = JSON.parse(
      readFileSync(join(repositoryRoot, 'tsconfig.json'), 'utf8'),
    ) as { compilerOptions: { paths: Record<string, string[]> } };
    const packageJson = JSON.parse(
      readFileSync(join(repositoryRoot, 'package.json'), 'utf8'),
    ) as { jest: { moduleNameMapper: Record<string, string> } };

    expect(nestConfig.projects['portfolio-engine']).toEqual({
      type: 'library',
      root: 'libs/portfolio-engine',
      entryFile: 'index',
      sourceRoot: 'libs/portfolio-engine/src',
      compilerOptions: {
        tsConfigPath: 'libs/portfolio-engine/tsconfig.lib.json',
      },
    });
    expect(tsConfig.compilerOptions.paths['@app/portfolio-engine']).toEqual([
      'libs/portfolio-engine/src/index.ts',
    ]);
    expect(
      tsConfig.compilerOptions.paths['@app/portfolio-engine/*'],
    ).toBeUndefined();
    expect(packageJson.jest.moduleNameMapper['^@app/portfolio-engine$']).toBe(
      '<rootDir>/libs/portfolio-engine/src/index.ts',
    );
  });

  it('has zero @app/strategy/trading-legacy imports and respects pure library import boundaries', () => {
    expect(runtimeFiles.length).toBeGreaterThan(0);

    const violations = runtimeFiles.flatMap((file) =>
      importsOf(file)
        .filter((specifier) => {
          const isForbiddenPrefix = forbiddenPackagePrefixes.some(
            (prefix) =>
              specifier === prefix || specifier.startsWith(`${prefix}/`),
          );
          const isDisallowedAppImport =
            specifier.startsWith('@app/') && !allowedAppBarrels.has(specifier);
          const referencesLegacyPath = specifier.includes('trading-legacy');
          const referencesApps =
            specifier.startsWith('apps/') || specifier.includes('/apps/');
          const escapesLibrary = relativeImportEscapesRoot(file, specifier);

          return (
            isForbiddenPrefix ||
            isDisallowedAppImport ||
            referencesLegacyPath ||
            referencesApps ||
            escapesLibrary
          );
        })
        .map((specifier) => `${toRel(file)} -> ${specifier}`),
    );

    expect(violations).toEqual([]);
  });

  it('has zero numeric securityId domain references or .securityId reads anywhere in libs/portfolio-engine/src runtime sources', () => {
    expect(runtimeFiles.length).toBeGreaterThan(0);

    const violations: string[] = [];
    const securityIdPattern = /\bsecurityId\b/;

    for (const file of runtimeFiles) {
      const content = readFileSync(file, 'utf8');
      if (securityIdPattern.test(content)) {
        violations.push(
          `${toRel(file)} references forbidden domain identifier securityId`,
        );
      }
      for (const access of findSecurityIdReads(file, content)) {
        violations.push(`${toRel(file)}:${access.line} reads ${access.detail}`);
      }
    }

    expect(violations).toEqual([]);
  });

  it('has zero Decimal8 references and zero process.env access', () => {
    const violations: string[] = [];

    for (const file of runtimeFiles) {
      const content = readFileSync(file, 'utf8');
      if (/\bDecimal8\b/.test(content)) {
        violations.push(
          `${toRel(file)} references Decimal8 (must use Li = bigint)`,
        );
      }
      if (/\bprocess\.env\b/.test(content)) {
        violations.push(`${toRel(file)} reads process.env`);
      }
    }

    expect(violations).toEqual([]);
  });
});

function relativeImportEscapesRoot(
  fromFile: string,
  specifier: string,
): boolean {
  if (!specifier.startsWith('.')) {
    return false;
  }
  const target = resolve(dirname(fromFile), specifier);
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
  const specifiers: string[] = [];

  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteralLike(node.moduleReference.expression)
    ) {
      specifiers.push(node.moduleReference.expression.text);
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

function typescriptFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((entry) => {
    const fullPath = join(directory, entry);
    return statSync(fullPath).isDirectory()
      ? typescriptFiles(fullPath)
      : fullPath.endsWith('.ts')
        ? [fullPath]
        : [];
  });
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

function toRel(file: string): string {
  return relative(repositoryRoot, file).split(sep).join('/');
}
