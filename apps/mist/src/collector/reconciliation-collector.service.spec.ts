import { BadRequestException, NotFoundException } from '@nestjs/common';
import { DataSource, Security, SecurityStatus } from '@app/shared-data';
import { ReconciliationCollectorService } from './reconciliation-collector.service';
import { KlineVerificationValidator } from './helpers/kline-verification.validator';

describe('ReconciliationCollectorService', () => {
  let service: ReconciliationCollectorService;
  let mockEntityManager: any;
  let mockAssignmentRepo: any;
  let mockSecurityRepo: any;
  let mockSyncEventRepo: any;
  let mockTimezoneService: any;
  let mockCheckpointManager: any;
  let validator: KlineVerificationValidator;

  beforeEach(() => {
    mockEntityManager = {
      transaction: jest.fn(async (cb) => {
        const txManager = {
          create: jest.fn((_entityClass, data) => ({ ...data })),
          save: jest.fn(async (_entityClass, data) => data),
          find: jest.fn(async () => [
            {
              id: '1',
              timestamp: new Date('2023-11-14T00:00:00Z'),
            },
          ]),
          createQueryBuilder: jest.fn(() => ({
            insert: jest.fn().mockReturnThis(),
            into: jest.fn().mockReturnThis(),
            values: jest.fn().mockReturnThis(),
            orUpdate: jest.fn().mockReturnThis(),
            updateEntity: jest.fn().mockReturnThis(),
            execute: jest.fn().mockResolvedValue({ raw: [] }),
          })),
        };
        return cb(txManager);
      }),
    };

    mockAssignmentRepo = {
      find: jest.fn(),
    };

    mockSecurityRepo = {
      findOne: jest.fn(),
    };

    mockSyncEventRepo = {
      create: jest.fn((data) => ({ ...data })),
      save: jest.fn(async (data) => data),
    };

    mockTimezoneService = {
      getCurrentBeijingTime: jest.fn(() => new Date('2026-11-12T08:00:00Z')),
      isTradingDay: jest.fn(async () => true),
      resolvePreviousTradingDay: jest.fn(
        async () => new Date('2026-11-11T15:00:00+08:00'),
      ),
      formatTradingDay: jest.fn((d: Date) => d.toISOString().slice(0, 10)),
    };

    mockCheckpointManager = {
      getCheckpoint: jest.fn().mockReturnValue(null),
      updateCheckpoint: jest.fn(),
      advancePeriodAndSecurityCheckpoint: jest.fn().mockReturnValue(true),
    };

    validator = new KlineVerificationValidator();

    service = new ReconciliationCollectorService(
      mockEntityManager,
      mockAssignmentRepo,
      mockSecurityRepo,
      mockSyncEventRepo,
      mockTimezoneService,
      mockCheckpointManager,
      validator,
    );
  });

  describe('generateManifest', () => {
    it('rejects invalid source parameters', async () => {
      await expect(service.generateManifest('invalid')).rejects.toThrow(
        BadRequestException,
      );
    });

    it('generates manifest for TDX with assigned securities and 880003, strictly excluding 1m', async () => {
      const assignedSec = { id: 10, code: '600000' } as Security;
      mockAssignmentRepo.find.mockResolvedValue([
        {
          security: assignedSec,
          sourceConfig: { source: DataSource.TDX },
        },
      ]);

      const avgPriceSec = { id: 99, code: '880003' } as Security;
      mockSecurityRepo.findOne.mockImplementation(async ({ where }: any) => {
        if (where.code === '880003') return avgPriceSec;
        return null;
      });

      mockCheckpointManager.getCheckpoint.mockImplementation(
        (_src: string, code: string) => {
          if (code === '600000') {
            return { verifiedUntil: '2026-11-10' };
          }
          return null;
        },
      );

      const manifest = await service.generateManifest('tdx');
      expect(manifest.source).toBe('tdx');
      expect(manifest.targetTradingDay).toBe('2026-11-12');

      const symbols = manifest.items.map((i) => i.symbol);
      expect(symbols).toContain('600000');
      expect(symbols).toContain('880003');

      // Schema check: 1m is strictly excluded!
      for (const item of manifest.items) {
        expect(item.periods).toEqual(
          expect.arrayContaining(['1d', '5m', '30m']),
        );
        expect(item.periods).not.toContain('1m');
      }

      // Checkpoint gap check
      const sec600000 = manifest.items.find((i) => i.symbol === '600000');
      expect(sec600000?.startDate).toBe('2026-11-10');
      expect(sec600000?.endDate).toBe('2026-11-12');
    });

    it('prefers formatCode from sourceConfig as symbol when available', async () => {
      const assignedSec = { id: 10, code: '600519' } as Security;
      mockAssignmentRepo.find.mockResolvedValue([
        {
          security: assignedSec,
          sourceConfig: { source: DataSource.TDX, formatCode: '600519.SH' },
        },
      ]);
      mockSecurityRepo.findOne.mockResolvedValue(null);
      mockCheckpointManager.getCheckpoint.mockReturnValue(null);

      const manifest = await service.generateManifest('tdx');
      const item = manifest.items.find((i) => i.code === '600519');
      expect(item).toBeDefined();
      expect(item?.symbol).toBe('600519.SH');
      expect(item?.code).toBe('600519');
    });

    it('generates manifest for QMT with assigned securities and index bundle (000001, 399006, 000688)', async () => {
      mockAssignmentRepo.find.mockResolvedValue([]);
      mockSecurityRepo.findOne.mockImplementation(async ({ where }: any) => {
        return { id: 1, code: where.code } as Security;
      });

      const manifest = await service.generateManifest('qmt');
      expect(manifest.source).toBe('qmt');
      const symbols = manifest.items.map((i) => i.symbol);
      expect(symbols).toEqual(
        expect.arrayContaining(['000001', '399006', '000688']),
      );
      expect(symbols).not.toContain('880003');
    });
  });

  describe('pushBars', () => {
    it('throws NotFoundException if security does not exist', async () => {
      mockSecurityRepo.findOne.mockResolvedValue(null);
      await expect(
        service.pushBars({
          source: 'tdx',
          symbol: 'UNKNOWN',
          period: '1d',
          bars: [],
        }),
      ).rejects.toThrow(NotFoundException);
    });

    it('exempts zero bars on suspended security', async () => {
      const sec = {
        id: 1,
        code: '000001',
        status: SecurityStatus.SUSPENDED,
      } as Security;
      mockSecurityRepo.findOne.mockResolvedValue(sec);

      const result = await service.pushBars({
        source: 'tdx',
        symbol: '000001',
        period: '1d',
        bars: [],
      });

      expect(result.success).toBe(true);
      expect(result.barsSaved).toBe(0);
      expect(result.verification.status).toBe('PASSED');
    });

    it('rejects geometry violation and writes failed audit event', async () => {
      const sec = { id: 1, code: '000001', status: 1 } as Security;
      mockSecurityRepo.findOne.mockResolvedValue(sec);

      await expect(
        service.pushBars({
          source: 'tdx',
          symbol: '000001',
          period: '1d',
          bars: [
            {
              timestamp: 1700000000,
              open: 10,
              high: 8, // high < open
              low: 7,
              close: 7.5,
              volume: 100,
            },
          ],
        }),
      ).rejects.toThrow(BadRequestException);

      expect(mockSyncEventRepo.create).toHaveBeenCalledWith(
        expect.objectContaining({
          status: 'FAILED',
          verificationStatus: 'FAILED',
        }),
      );
    });

    it('saves compliant DAY bars, advances 1d period checkpoint and records audit event', async () => {
      const kSave = await import('../sources/k-save.helper');
      const saveBaseKSpy = jest.spyOn(kSave, 'saveBaseK');
      const sec = { id: 1, code: '600000', status: 1 } as Security;
      mockSecurityRepo.findOne.mockResolvedValue(sec);

      const result = await service.pushBars({
        source: 'tdx',
        symbol: '600000',
        period: '1d',
        bars: [
          {
            timestamp: 1700000000, // 2023-11-14...
            open: 10,
            high: 11,
            low: 9.8,
            close: 10.5,
            volume: 5000,
            amount: 12345.6,
          },
        ],
      });

      expect(result.success).toBe(true);
      expect(result.checkpointAdvanced).toBe(true);
      expect(saveBaseKSpy).toHaveBeenCalledWith(
        expect.anything(),
        [
          expect.objectContaining({
            volume: '5000',
            amount: '123456000',
          }),
        ],
        sec,
        DataSource.TDX,
        expect.anything(),
      );
      expect(
        mockCheckpointManager.advancePeriodAndSecurityCheckpoint,
      ).toHaveBeenCalledWith(1, '600000', 'tdx', expect.any(String), '1d');
      saveBaseKSpy.mockRestore();
    });

    it('S3-07: does NOT skip missing 5m in generateManifest when 1d is saved but 5m only has 40/48 bars', async () => {
      const { SyncCheckpointManager } = await import(
        './helpers/sync-checkpoint.manager'
      );
      const realCp = new SyncCheckpointManager(
        '/tmp/s307-reconcile-test-cp.json',
      );
      jest.spyOn(realCp as any, 'enqueuePersist').mockImplementation(() => {});
      const svc = new ReconciliationCollectorService(
        mockEntityManager,
        mockAssignmentRepo,
        mockSecurityRepo,
        mockSyncEventRepo,
        mockTimezoneService,
        realCp,
        validator,
      );

      const sec = {
        id: 42,
        code: '600519',
        status: SecurityStatus.ACTIVE,
      } as Security;
      mockSecurityRepo.findOne.mockImplementation(async ({ where }: any) =>
        Array.isArray(where) ? sec : null,
      );
      mockAssignmentRepo.find.mockResolvedValue([
        {
          security: sec,
          sourceConfig: { source: DataSource.QMT, formatCode: '600519.SH' },
        },
      ]);

      // 1. Push 1d for 2026-11-12 -> only advances 1d checkpoint, NOT security-level checkpoint
      const dayRes = await svc.pushBars({
        source: 'qmt',
        symbol: '600519.SH',
        period: '1d',
        bars: [
          {
            timestamp: Date.parse('2026-11-12T07:00:00Z'),
            open: 1500,
            high: 1520,
            low: 1490,
            close: 1510,
            volume: 1000,
          },
        ],
      });
      expect(dayRes.checkpointAdvanced).toBe(false);
      expect(realCp.getCheckpoint('qmt', '600519', '1d')?.verifiedUntil).toBe(
        '2026-11-12',
      );
      expect(realCp.getCheckpoint('qmt', '600519', '5m')).toBeNull();

      // 2. Push only 40/48 5m bars -> 5m checkpoint must NOT advance
      const partial5mBars = Array.from({ length: 40 }, (_, i) => ({
        timestamp: Date.parse('2026-11-12T01:35:00Z') + i * 300_000,
        open: 1500,
        high: 1510,
        low: 1495,
        close: 1505,
        volume: 100,
      }));
      const partialRes = await svc.pushBars({
        source: 'qmt',
        symbol: '600519.SH',
        period: '5m',
        bars: partial5mBars,
      });
      expect(partialRes.checkpointAdvanced).toBe(false);
      expect(realCp.getCheckpoint('qmt', '600519', '5m')).toBeNull();

      // 3. generateManifest MUST still include 600519 with 5m (not skipped because of 1d!)
      const manifest = await svc.generateManifest('qmt');
      const item = manifest.items.find((i) => i.code === '600519');
      expect(item).toBeDefined();
      expect(item?.periods).toContain('5m');
      expect(item?.periods).not.toContain('1d');

      // 4. Push full 48 5m bars -> advances 5m and security checkpoint
      const full5mBars = Array.from({ length: 48 }, (_, i) => ({
        timestamp: Date.parse('2026-11-12T01:35:00Z') + i * 300_000,
        open: 1500,
        high: 1510,
        low: 1495,
        close: 1505,
        volume: 100,
      }));
      const fullRes = await svc.pushBars({
        source: 'qmt',
        symbol: '600519.SH',
        period: '5m',
        bars: full5mBars,
      });
      expect(fullRes.checkpointAdvanced).toBe(true);
      expect(realCp.getCheckpoint('qmt', '600519', '5m')?.verifiedUntil).toBe(
        '2026-11-12',
      );
      expect(realCp.getCheckpoint('qmt', '600519')?.verifiedUntil).toBe(
        '2026-11-12',
      );
    });

    it('scales QMT volume from lots to canonical shares (x100) and rejects fractional lots', async () => {
      const kSave = await import('../sources/k-save.helper');
      const saveBaseKSpy = jest.spyOn(kSave, 'saveBaseK');
      const sec = { id: 5, code: '000001', status: 1 } as Security;
      mockSecurityRepo.findOne.mockResolvedValue(sec);

      const result = await service.pushBars({
        source: 'qmt',
        symbol: '000001',
        period: '1d',
        bars: [
          {
            timestamp: 1700000000,
            open: 3600,
            high: 3620,
            low: 3580,
            close: 3606.49,
            volume: 634626966,
            amount: 929777242144,
          },
        ],
      });

      expect(result.success).toBe(true);
      expect(saveBaseKSpy).toHaveBeenCalledWith(
        expect.anything(),
        [
          expect.objectContaining({
            volume: '63462696600',
            amount: '929777242144',
          }),
        ],
        sec,
        DataSource.QMT,
        expect.anything(),
      );
      saveBaseKSpy.mockRestore();

      await expect(
        service.pushBars({
          source: 'qmt',
          symbol: '000001',
          period: '1d',
          bars: [
            {
              timestamp: 1700000000,
              open: 3600,
              high: 3620,
              low: 3580,
              close: 3606.49,
              volume: 12.5,
            },
          ],
        }),
      ).rejects.toThrow('QMT_INVALID_FRACTIONAL_VOLUME');
    });

    it('P0-4: resolves 1M to Period.MONTH and strictly rejects 1m / 1min', async () => {
      const { Period } = await import('@app/shared-data');
      const kSave = await import('../sources/k-save.helper');
      const saveBaseKSpy = jest.spyOn(kSave, 'saveBaseK');
      const sec = { id: 6, code: '000001', status: 1 } as Security;
      mockSecurityRepo.findOne.mockResolvedValue(sec);

      const monthResult = await service.pushBars({
        source: 'qmt',
        symbol: '000001',
        period: '1M',
        bars: [
          {
            timestamp: 1700000000,
            open: 3600,
            high: 3620,
            low: 3580,
            close: 3606.49,
            volume: 100,
            amount: 1000,
          },
        ],
      });
      expect(monthResult.success).toBe(true);
      expect(saveBaseKSpy).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        sec,
        DataSource.QMT,
        Period.MONTH,
      );
      saveBaseKSpy.mockRestore();

      await expect(
        service.pushBars({
          source: 'qmt',
          symbol: '000001',
          period: '1m',
          bars: [
            {
              timestamp: 1700000000,
              open: 3600,
              high: 3620,
              low: 3580,
              close: 3606.49,
              volume: 100,
            },
          ],
        }),
      ).rejects.toThrow(BadRequestException);

      await expect(
        service.pushBars({
          source: 'tdx',
          symbol: '000001',
          period: '1min',
          bars: [
            {
              timestamp: 1700000000,
              open: 3600,
              high: 3620,
              low: 3580,
              close: 3606.49,
              volume: 100,
            },
          ],
        }),
      ).rejects.toThrow(BadRequestException);
    });
  });

  describe('P0-1: generateManifest under TZ=UTC at Beijing 16:30 / 23:30', () => {
    it('outputs real UTC generatedAt and exact Shanghai targetTradingDay without +16h drift', async () => {
      const { TimezoneService } = await import('@app/timezone');
      const realTimezone = new TimezoneService();
      const bj2330 = new Date('2026-11-12T15:30:00.000Z'); // Beijing 2026-11-12 23:30:00 (Thursday)
      jest.spyOn(realTimezone, 'getCurrentBeijingTime').mockReturnValue(bj2330);
      jest.spyOn(realTimezone, 'isTradingDay').mockResolvedValue(true);

      const svc = new ReconciliationCollectorService(
        mockEntityManager,
        mockAssignmentRepo,
        mockSecurityRepo,
        mockSyncEventRepo,
        realTimezone,
        mockCheckpointManager,
        validator,
      );

      mockAssignmentRepo.find.mockResolvedValue([]);
      mockSecurityRepo.findOne.mockResolvedValue(null);

      const manifest = await svc.generateManifest('tdx');
      expect(manifest.generatedAt).toBe('2026-11-12T15:30:00.000Z');
      expect(manifest.targetTradingDay).toBe('20261112');
    });
  });
});
