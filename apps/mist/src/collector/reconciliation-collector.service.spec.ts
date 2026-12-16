import { DataSource, Security, SecurityStatus } from '@app/shared-data';
import { ReconciliationCollectorService } from './reconciliation-collector.service';

describe('ReconciliationCollectorService', () => {
  let service: ReconciliationCollectorService;
  let mockAssignmentRepo: { find: jest.Mock };
  let mockSecurityRepo: { findOne: jest.Mock };

  beforeEach(() => {
    mockAssignmentRepo = {
      find: jest.fn().mockResolvedValue([]),
    };
    mockSecurityRepo = {
      findOne: jest.fn().mockResolvedValue(null),
    };
    service = new ReconciliationCollectorService(
      mockAssignmentRepo as never,
      mockSecurityRepo as never,
    );
  });

  describe('resolveTargetSecurities', () => {
    it('resolves active TDX assignments plus dedicated 880003 index', async () => {
      const activeSec = {
        id: 10,
        code: '600000',
        status: SecurityStatus.ACTIVE,
      } as Security;
      const suspendedSec = {
        id: 11,
        code: '600001',
        status: SecurityStatus.SUSPENDED,
      } as Security;
      mockAssignmentRepo.find.mockResolvedValue([
        {
          security: activeSec,
          sourceConfig: { source: DataSource.TDX, formatCode: '600000.SH' },
        },
        {
          security: suspendedSec,
          sourceConfig: { source: DataSource.TDX, formatCode: '600001.SH' },
        },
      ]);

      const avgPriceSec = {
        id: 99,
        code: '880003',
        status: SecurityStatus.ACTIVE,
        sourceConfigs: [
          { source: DataSource.TDX, enabled: true, formatCode: '880003.SH' },
        ],
      } as unknown as Security;
      mockSecurityRepo.findOne.mockImplementation(async ({ where }: any) =>
        where.code === '880003' ? avgPriceSec : null,
      );

      const targets = await service.resolveTargetSecurities('tdx');
      expect([...targets.keys()]).toEqual(['600000', '880003']);
      expect(targets.get('600000')).toEqual({
        security: activeSec,
        code: '600000',
        formatCode: '600000.SH',
        source: 'tdx',
      });
      expect(targets.get('880003')).toEqual({
        security: avgPriceSec,
        code: '880003',
        formatCode: '880003.SH',
        source: 'tdx',
      });
    });

    it('resolves QMT dedicated indices (000001, 399006, 000688) and falls back to bare code when formatCode is absent', async () => {
      const assignedSec = {
        id: 1,
        code: '000001',
      } as Security;
      mockAssignmentRepo.find.mockResolvedValue([
        {
          security: assignedSec,
          sourceConfig: { source: DataSource.QMT, formatCode: '000001.SH' },
        },
      ]);

      mockSecurityRepo.findOne.mockImplementation(async ({ where }: any) => {
        if (where.code === '399006') {
          return {
            id: 2,
            code: '399006',
            status: SecurityStatus.ACTIVE,
            sourceConfigs: [
              {
                source: DataSource.QMT,
                enabled: true,
                formatCode: '399006.SZ',
              },
            ],
          } as unknown as Security;
        }
        if (where.code === '000688') {
          return {
            id: 3,
            code: '000688',
            status: SecurityStatus.ACTIVE,
            sourceConfigs: [],
          } as unknown as Security;
        }
        return null;
      });

      const targets = await service.resolveTargetSecurities('qmt');
      expect([...targets.keys()]).toEqual(['000001', '399006', '000688']);
      expect(targets.get('000001')?.formatCode).toBe('000001.SH');
      expect(targets.get('399006')?.formatCode).toBe('399006.SZ');
      expect(targets.get('000688')?.formatCode).toBe('000688');
      // 000001 already came from assignmentRepo, so securityRepo.findOne should not query it again
      expect(mockSecurityRepo.findOne).not.toHaveBeenCalledWith(
        expect.objectContaining({ where: { code: '000001' } }),
      );
    });
  });
});
