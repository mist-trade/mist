import { Injectable } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import {
  DataSource,
  RealtimeSubscriptionAssignment,
  Security,
  SecurityStatus,
} from '@app/shared-data';

export const CORE_EXPECTED_FIVE_MIN_BARS = 48;

export interface ReconciliationSecurityTarget {
  security: Security;
  code: string;
  formatCode: string;
  source: 'tdx' | 'qmt';
}

@Injectable()
export class ReconciliationCollectorService {
  constructor(
    @InjectRepository(RealtimeSubscriptionAssignment)
    private readonly assignmentRepo: Repository<RealtimeSubscriptionAssignment>,
    @InjectRepository(Security)
    private readonly securityRepo: Repository<Security>,
  ) {}

  /**
   * 解析指定 source 归属的所有活跃补水标的（含各源专属核心指数）
   */
  async resolveTargetSecurities(
    source: 'tdx' | 'qmt',
  ): Promise<Map<string, ReconciliationSecurityTarget>> {
    const dataSourceEnum = source === 'tdx' ? DataSource.TDX : DataSource.QMT;
    const assignments = await this.assignmentRepo.find({
      relations: ['sourceConfig', 'security'],
      where: {
        sourceConfig: {
          source: dataSourceEnum,
        },
      },
    });

    const securitiesMap = new Map<string, ReconciliationSecurityTarget>();
    for (const a of assignments) {
      if (
        a.security &&
        a.security.code &&
        (a.security.status == null ||
          a.security.status === SecurityStatus.ACTIVE)
      ) {
        const formatCode =
          a.sourceConfig?.formatCode?.trim() || a.security.code;
        securitiesMap.set(a.security.code, {
          security: a.security,
          code: a.security.code,
          formatCode,
          source,
        });
      }
    }

    const dedicatedIndices =
      source === 'tdx' ? ['880003'] : ['000001', '399006', '000688'];
    for (const idxCode of dedicatedIndices) {
      if (!securitiesMap.has(idxCode)) {
        const idxSec = await this.securityRepo.findOne({
          where: { code: idxCode },
          relations: ['sourceConfigs'],
        });
        if (
          idxSec &&
          (idxSec.status == null || idxSec.status === SecurityStatus.ACTIVE)
        ) {
          const config = idxSec.sourceConfigs?.find(
            (c) => c.source === dataSourceEnum && c.enabled,
          );
          const formatCode = config?.formatCode?.trim() || idxSec.code;
          securitiesMap.set(idxCode, {
            security: idxSec,
            code: idxCode,
            formatCode,
            source,
          });
        }
      }
    }

    return securitiesMap;
  }
}
