import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

function sourceFiles(root: string): string[] {
  return readdirSync(root).flatMap((entry) => {
    const path = join(root, entry);
    return statSync(path).isDirectory()
      ? sourceFiles(path)
      : path.endsWith('.ts')
        ? [path]
        : [];
  });
}

describe('collector orphan guard', () => {
  it('keeps the retired generic scheduler absent from source and Nest metadata', () => {
    const collectorRoot = join(process.cwd(), 'apps/mist/src/collector');
    const retiredSymbol = 'DataCollection' + 'Scheduler';

    expect(
      existsSync(join(collectorRoot, 'data-collection.scheduler.ts')),
    ).toBe(false);
    expect(
      existsSync(join(collectorRoot, 'data-collection.scheduler.spec.ts')),
    ).toBe(false);

    const activeSources = sourceFiles(join(process.cwd(), 'apps'))
      .filter((path) => !path.endsWith('collector-orphan.guard.spec.ts'))
      .map((path) => readFileSync(path, 'utf8'));
    expect(activeSources.some((source) => source.includes(retiredSymbol))).toBe(
      false,
    );
  });

  it('keeps retired centralized post-close polling subsystem absent from source', () => {
    const collectorRoot = join(process.cwd(), 'apps/mist/src/collector');
    const retiredFiles = [
      'post-close-sync.service.ts',
      'post-close-sync.service.spec.ts',
      'history-download.client.ts',
      'helpers/data-freshness.validator.ts',
      'helpers/data-freshness.validator.spec.ts',
      'observability/post-close-sync-metrics.ts',
      'observability/post-close-sync-metrics.spec.ts',
      'types/post-close-sync.types.ts',
    ];

    for (const file of retiredFiles) {
      expect(existsSync(join(collectorRoot, file))).toBe(false);
    }

    const retiredSymbols = [
      'PostClose' + 'SyncService',
      'HistoryDownload' + 'Client',
      'DataFreshness' + 'Validator',
      'PostClose' + 'SyncMetrics',
    ];

    const activeSources = sourceFiles(join(process.cwd(), 'apps'))
      .filter((path) => !path.endsWith('collector-orphan.guard.spec.ts'))
      .map((path) => readFileSync(path, 'utf8'));

    for (const symbol of retiredSymbols) {
      expect(activeSources.some((source) => source.includes(symbol))).toBe(
        false,
      );
    }
  });

  it('keeps retired push-based reconciliation endpoints and helpers absent from source', () => {
    const collectorRoot = join(process.cwd(), 'apps/mist/src/collector');
    const retiredFiles = [
      'dto/reconciliation.dto.ts',
      'helpers/kline-verification.validator.ts',
      'helpers/kline-verification.validator.spec.ts',
    ];

    for (const file of retiredFiles) {
      expect(existsSync(join(collectorRoot, file))).toBe(false);
    }

    const retiredSymbols = [
      'Push' + 'BarsDto',
      'KlineVerification' + 'Validator',
      'normalizePushBar' + 'Quantities',
      'sync-' + 'manifest',
      'push-' + 'bars',
    ];

    const activeSources = sourceFiles(join(process.cwd(), 'apps'))
      .filter((path) => !path.endsWith('collector-orphan.guard.spec.ts'))
      .map((path) => readFileSync(path, 'utf8'));

    for (const symbol of retiredSymbols) {
      expect(activeSources.some((source) => source.includes(symbol))).toBe(
        false,
      );
    }
  });
});
