import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import * as fs from 'fs';
import * as path from 'path';

const DEFAULT_CHECKPOINT_DIR = '.data';
const CHECKPOINT_FILENAME = 'sync-checkpoints.json';
const FALLBACK_CHECKPOINT_DIR = '/tmp';
const CHECKPOINT_SCHEMA_VERSION = 1;
const JSON_INDENT_SPACES = 2;
const CHECKPOINT_KEY_SEPARATOR = ':';
const TMP_FILE_SEGMENT = '.tmp.';

export interface SecurityCheckpoint {
  securityId: number;
  symbol: string;
  source: 'tdx' | 'qmt';
  period?: string;
  verifiedUntil: string; // 'YYYYMMDD' or 'YYYY-MM-DD'
  updatedAt: string; // ISO 8601
}

export interface SyncCheckpointsFile {
  version: 1;
  checkpoints: Record<string, SecurityCheckpoint>; // key: `${source}:${symbol}` or `${source}:${symbol}:${period}`
}

export function normalizeComparableDay(day: string): string {
  return day.replace(/-/g, '').trim();
}

function formatCheckpointKey(
  source: string,
  symbol: string,
  period?: string,
): string {
  const base = `${source.toLowerCase()}${CHECKPOINT_KEY_SEPARATOR}${symbol.toUpperCase()}`;
  if (!period) {
    return base;
  }
  const trimmed = period.trim();
  const normalizedPeriod = trimmed === '1M' ? '1M' : trimmed.toLowerCase();
  return `${base}${CHECKPOINT_KEY_SEPARATOR}${normalizedPeriod}`;
}

@Injectable()
export class SyncCheckpointManager implements OnModuleDestroy {
  private readonly logger = new Logger(SyncCheckpointManager.name);
  private readonly filePath: string;
  private cache: SyncCheckpointsFile | null = null;
  private writeQueue: Promise<void> = Promise.resolve();
  private writeNonce = 0;

  constructor(@Optional() filePath?: string) {
    this.filePath =
      filePath ||
      path.resolve(process.cwd(), DEFAULT_CHECKPOINT_DIR, CHECKPOINT_FILENAME);
  }

  async onModuleDestroy(): Promise<void> {
    await this.flush();
  }

  public async flush(): Promise<void> {
    await this.writeQueue;
  }

  private ensureLoaded(): SyncCheckpointsFile {
    if (this.cache) {
      return this.cache;
    }

    try {
      let targetPath = this.filePath;
      if (
        !fs.existsSync(targetPath) &&
        !this.filePath.startsWith(FALLBACK_CHECKPOINT_DIR)
      ) {
        const fallbackPath = path.resolve(
          FALLBACK_CHECKPOINT_DIR,
          CHECKPOINT_FILENAME,
        );
        if (fs.existsSync(fallbackPath)) {
          targetPath = fallbackPath;
        }
      }
      if (fs.existsSync(targetPath)) {
        const raw = fs.readFileSync(targetPath, 'utf-8');
        const parsed = JSON.parse(raw);
        if (
          parsed &&
          parsed.version === CHECKPOINT_SCHEMA_VERSION &&
          typeof parsed.checkpoints === 'object'
        ) {
          this.cache = parsed;
          return this.cache!;
        }
      }
    } catch (err) {
      this.logger.warn(
        `Failed to read sync checkpoints from ${this.filePath}, initializing new cache: ${err}`,
      );
    }

    this.cache = {
      version: CHECKPOINT_SCHEMA_VERSION,
      checkpoints: {},
    };
    return this.cache;
  }

  private enqueuePersist(payload: string): void {
    this.writeQueue = this.writeQueue.then(() => this.persistAsync(payload));
  }

  private async persistAsync(payload: string): Promise<void> {
    try {
      await this.writeToPathAsync(this.filePath, payload);
    } catch (err) {
      this.logger.error(
        `Failed to persist sync checkpoints to ${this.filePath}: ${err}`,
      );
      if (!this.filePath.startsWith(FALLBACK_CHECKPOINT_DIR)) {
        try {
          const fallbackPath = path.resolve(
            FALLBACK_CHECKPOINT_DIR,
            CHECKPOINT_FILENAME,
          );
          await this.writeToPathAsync(fallbackPath, payload);
          this.logger.log(
            `Persisted sync checkpoints to fallback path: ${fallbackPath}`,
          );
        } catch (fallbackErr) {
          this.logger.error(
            `Failed to persist to fallback path: ${fallbackErr}`,
          );
        }
      }
    }
  }

  private async writeToPathAsync(
    targetPath: string,
    payload: string,
  ): Promise<void> {
    const dir = path.dirname(targetPath);
    await fs.promises.mkdir(dir, { recursive: true });
    this.writeNonce += 1;
    const tmpPath = `${targetPath}${TMP_FILE_SEGMENT}${process.pid}.${this.writeNonce}`;
    try {
      await fs.promises.writeFile(tmpPath, payload, 'utf-8');
      await fs.promises.rename(tmpPath, targetPath);
    } catch (error) {
      await fs.promises.unlink(tmpPath).catch(() => undefined);
      throw error;
    }
  }

  public getCheckpoint(
    source: string,
    symbol: string,
    period?: string,
  ): SecurityCheckpoint | null {
    const data = this.ensureLoaded();
    return (
      data.checkpoints[formatCheckpointKey(source, symbol, period)] ?? null
    );
  }

  public updateCheckpoint(
    securityId: number,
    symbol: string,
    source: string,
    verifiedUntil: string,
    period?: string,
  ): void {
    const data = this.ensureLoaded();
    const key = formatCheckpointKey(source, symbol, period);
    const existing = data.checkpoints[key];

    // verifiedUntil 只能单调向前推进（不能倒退）
    if (
      existing &&
      normalizeComparableDay(existing.verifiedUntil) >=
        normalizeComparableDay(verifiedUntil)
    ) {
      return;
    }

    const normalizedPeriod = period
      ? period.trim() === '1M'
        ? '1M'
        : period.trim().toLowerCase()
      : undefined;

    data.checkpoints[key] = {
      securityId,
      symbol: symbol.toUpperCase(),
      source: source.toLowerCase() as 'tdx' | 'qmt',
      ...(normalizedPeriod ? { period: normalizedPeriod } : {}),
      verifiedUntil,
      updatedAt: new Date().toISOString(),
    };

    this.enqueuePersist(JSON.stringify(data, null, JSON_INDENT_SPACES));
  }

  /**
   * 推进指定周期水位，并仅当 1d 与 5m 均到达目标交易日时推进标的级总水位。
   */
  public advancePeriodAndSecurityCheckpoint(
    securityId: number,
    symbol: string,
    source: string,
    tradingDay: string,
    period: string,
  ): boolean {
    this.updateCheckpoint(securityId, symbol, source, tradingDay, period);
    const dayCp = this.getCheckpoint(source, symbol, '1d');
    const m5Cp = this.getCheckpoint(source, symbol, '5m');
    const target = normalizeComparableDay(tradingDay);
    if (
      dayCp &&
      m5Cp &&
      normalizeComparableDay(dayCp.verifiedUntil) >= target &&
      normalizeComparableDay(m5Cp.verifiedUntil) >= target
    ) {
      this.updateCheckpoint(securityId, symbol, source, tradingDay);
      return true;
    }
    return false;
  }

  public getAllCheckpoints(): Record<string, SecurityCheckpoint> {
    return { ...this.ensureLoaded().checkpoints };
  }
}
