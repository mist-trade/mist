import * as fs from 'fs';
import * as path from 'path';
import { Test } from '@nestjs/testing';
import { SyncCheckpointManager } from './sync-checkpoint.manager';

describe('SyncCheckpointManager', () => {
  const testDir = path.resolve(__dirname, '../../../../../.data-test');
  const testFile = path.resolve(testDir, 'test-checkpoints.json');

  beforeEach(() => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  afterAll(() => {
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  it('initializes empty checkpoints and updates single checkpoint asynchronously with flush()', async () => {
    const manager = new SyncCheckpointManager(testFile);
    expect(manager.getCheckpoint('tdx', '880003')).toBeNull();

    manager.updateCheckpoint(1, '880003', 'tdx', '2026-11-10');
    const cp = manager.getCheckpoint('tdx', '880003');
    expect(cp).not.toBeNull();
    expect(cp?.verifiedUntil).toBe('2026-11-10');
    expect(cp?.symbol).toBe('880003');

    await manager.flush();

    // Persistence check: read from disk with another manager instance
    const manager2 = new SyncCheckpointManager(testFile);
    const cp2 = manager2.getCheckpoint('tdx', '880003');
    expect(cp2?.verifiedUntil).toBe('2026-11-10');
  });

  it('guarantees monotonic advance of verifiedUntil and preserves order under rapid concurrent updates', async () => {
    const manager = new SyncCheckpointManager(testFile);
    manager.updateCheckpoint(1, '600000', 'qmt', '2026-11-10');

    // Attempting to move backward is ignored
    manager.updateCheckpoint(1, '600000', 'qmt', '2026-11-05');
    expect(manager.getCheckpoint('qmt', '600000')?.verifiedUntil).toBe(
      '2026-11-10',
    );

    // Rapid sequential updates stay serialized and persist final state
    manager.updateCheckpoint(1, '600000', 'qmt', '2026-11-11');
    manager.updateCheckpoint(1, '600000', 'qmt', '2026-11-12');
    manager.updateCheckpoint(2, '000001', 'tdx', '2026-11-12');
    expect(manager.getCheckpoint('qmt', '600000')?.verifiedUntil).toBe(
      '2026-11-12',
    );

    await manager.onModuleDestroy();

    const manager2 = new SyncCheckpointManager(testFile);
    expect(manager2.getCheckpoint('qmt', '600000')?.verifiedUntil).toBe(
      '2026-11-12',
    );
    expect(manager2.getCheckpoint('tdx', '000001')?.verifiedUntil).toBe(
      '2026-11-12',
    );
  });

  it('resolves cleanly in NestJS DI container without string token error', async () => {
    const moduleRef = await Test.createTestingModule({
      providers: [SyncCheckpointManager],
    }).compile();

    const manager = moduleRef.get<SyncCheckpointManager>(SyncCheckpointManager);
    expect(manager).toBeDefined();
    expect(manager).toBeInstanceOf(SyncCheckpointManager);
    await moduleRef.close();
  });

  it('falls back to /tmp if primary path cannot be written', async () => {
    const fallbackPath = path.resolve('/tmp', 'sync-checkpoints.json');
    if (fs.existsSync(fallbackPath)) {
      fs.unlinkSync(fallbackPath);
    }

    const unwritablePath = '/root/non-existent-subpath/checkpoints.json';
    const manager = new SyncCheckpointManager(unwritablePath);
    manager.updateCheckpoint(2, '600519', 'tdx', '2026-11-16');

    expect(manager.getCheckpoint('tdx', '600519')?.verifiedUntil).toBe(
      '2026-11-16',
    );

    await manager.flush();
    expect(fs.existsSync(fallbackPath)).toBe(true);
    const manager2 = new SyncCheckpointManager(unwritablePath);
    expect(manager2.getCheckpoint('tdx', '600519')?.verifiedUntil).toBe(
      '2026-11-16',
    );

    if (fs.existsSync(fallbackPath)) {
      fs.unlinkSync(fallbackPath);
    }
  });

  it('tracks per-period watermarks independently and advances security watermark only after 1d + 5m both reach day', async () => {
    const manager = new SyncCheckpointManager(testFile);
    expect(
      manager.advancePeriodAndSecurityCheckpoint(
        1,
        '600519',
        'qmt',
        '20261112',
        '1d',
      ),
    ).toBe(false);
    expect(manager.getCheckpoint('qmt', '600519', '1d')?.verifiedUntil).toBe(
      '20261112',
    );
    expect(manager.getCheckpoint('qmt', '600519', '5m')).toBeNull();
    expect(manager.getCheckpoint('qmt', '600519')).toBeNull();

    expect(
      manager.advancePeriodAndSecurityCheckpoint(
        1,
        '600519',
        'qmt',
        '20261112',
        '5m',
      ),
    ).toBe(true);
    expect(manager.getCheckpoint('qmt', '600519')?.verifiedUntil).toBe(
      '20261112',
    );
    await manager.flush();

    const reloaded = new SyncCheckpointManager(testFile);
    expect(reloaded.getCheckpoint('qmt', '600519', '1d')?.verifiedUntil).toBe(
      '20261112',
    );
    expect(reloaded.getCheckpoint('qmt', '600519', '5m')?.verifiedUntil).toBe(
      '20261112',
    );
  });
});
