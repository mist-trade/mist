import { PreMarketInspectionService } from './pre-market-inspection.service';
import {
  DataSource,
  Period,
  SecurityStatus,
  SecurityType,
} from '@app/shared-data';
import { DIVIDEND_INSPECTION_STATUS } from './pre-market-inspection.constants';

describe('PreMarketInspectionService', () => {
  let service: PreMarketInspectionService;
  let kRepo: {
    count: jest.Mock;
    findOne: jest.Mock;
    createQueryBuilder: jest.Mock;
  };
  let securityRepo: { query: jest.Mock };
  let assignmentRepo: { find: jest.Mock };
  let securitySourceConfigRepo: { find: jest.Mock };
  let qmtSource: {
    fetchPreClose: jest.Mock;
    fetchPreCloseBatch: jest.Mock;
    isSupportedPeriod: jest.Mock;
    refreshHistoricalFrontRatio: jest.Mock;
  };
  let timezoneService: {
    getCurrentBeijingTime: jest.Mock;
    formatDate: jest.Mock;
    isTradingDay: jest.Mock;
    resolvePreviousTradingDay: jest.Mock;
  };
  let configService: { get: jest.Mock };

  beforeEach(() => {
    kRepo = {
      count: jest.fn().mockResolvedValue(48), // Mock 48 bars for intraday
      findOne: jest.fn().mockResolvedValue(null),
      createQueryBuilder: jest.fn(),
    };
    securityRepo = {
      query: jest.fn().mockResolvedValue([{ 1: 1 }]),
    };
    assignmentRepo = {
      find: jest.fn().mockResolvedValue([
        {
          securityId: 1,
          security: { id: 1, status: SecurityStatus.ACTIVE },
          sourceConfig: { source: 'tdx' },
        },
      ]),
    };
    securitySourceConfigRepo = {
      find: jest.fn().mockResolvedValue([]),
    };
    qmtSource = {
      fetchPreClose: jest.fn().mockResolvedValue(null),
      fetchPreCloseBatch: jest.fn().mockResolvedValue(new Map()),
      isSupportedPeriod: jest.fn().mockReturnValue(true),
      refreshHistoricalFrontRatio: jest.fn().mockResolvedValue(0),
    };
    timezoneService = {
      getCurrentBeijingTime: jest
        .fn()
        .mockReturnValue(new Date('2026-08-25T09:05:00+08:00')),
      formatDate: jest.fn((d: Date) => {
        const ms = d.getTime() + 8 * 3600_000;
        return new Date(ms).toISOString().slice(0, 10);
      }),
      isTradingDay: jest.fn().mockResolvedValue(true),
      resolvePreviousTradingDay: jest
        .fn()
        .mockResolvedValue(new Date('2026-08-24T00:00:00+08:00')),
    };
    configService = {
      get: jest.fn().mockImplementation((key: string) => {
        if (key === 'TDX_BASE_URL') return 'http://127.0.0.1:9001';
        if (key === 'QMT_BASE_URL') return 'http://127.0.0.1:9002';
        if (key === 'BACKEND_HEALTH_URL') return 'http://127.0.0.1:8001/health';
        if (key === 'SIGNAL_HEALTH_URL') return 'http://127.0.0.1:8010/health';
        if (key === 'NOTIFICATION_FEISHU_WEBHOOK')
          return 'https://open.feishu.cn/open-apis/bot/v2/hook/mock';
        return undefined;
      }),
    };

    service = new PreMarketInspectionService(
      kRepo as any,
      securityRepo as any,
      assignmentRepo as any,
      timezoneService as any,
      configService as any,
      securitySourceConfigRepo as any,
      qmtSource as any,
    );
  });

  it('runs complete 6-dimensional health check successfully (All Green)', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockImplementation((url: string) => {
      if (url.includes(':8001/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              success: true,
              data: {
                status: 'ok',
                instance: 'backend',
                productizationMode: 'on',
                strategyMode: 'on',
                redisAvailable: true,
                allowlistCount: 4,
                autoReconcile: true,
              },
            }),
        });
      }
      if (url.includes(':9001/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: 'ok',
              realtimeMode: 'builtin',
              bridge: { ready: true },
              subscriptions: { ready: true },
            }),
        });
      }
      if (url.includes(':9002/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: 'ok',
              realtimeMode: 'builtin',
              bridge: { ready: true },
              subscriptions: {
                ready: true,
                journalHealthy: true,
                reconciliationRequired: false,
                startupReconciliation: { phase: 'completed' },
              },
            }),
        });
      }
      if (url.includes(':8010/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: 'ok',
              instance: 'signal',
              realtimeMode: 'on',
            }),
        });
      }
      if (url.includes('open.feishu.cn')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ StatusCode: 0 }),
        });
      }
      return Promise.reject(new Error(`unexpected fetch ${url}`));
    }) as any;

    try {
      const report = await service.runInspection(
        new Date('2026-08-25T09:05:00+08:00'),
      );
      expect(report.overallStatus).toBe('PASSED');
      expect(report.dimensions.pipelineSwitches.passed).toBe(true);
      expect(report.dimensions.datasource.passed).toBe(true);
      expect(report.dimensions.klines.passed).toBe(true);
      expect(report.dimensions.subscription.passed).toBe(true);
      expect(report.dimensions.realtime.passed).toBe(true);
      expect(report.dimensions.infrastructure.passed).toBe(true);
      expect(report.dimensions.pipelineSwitches.summary).toContain('feishu=ok');
      expect(report.sentToFeishu).toBe(true);

      const fetchCalls = (global.fetch as jest.Mock).mock.calls.map((c) =>
        String(c[0]),
      );
      expect(fetchCalls.filter((u) => u.includes(':9001/health'))).toHaveLength(
        1,
      );
      expect(fetchCalls.filter((u) => u.includes(':9002/health'))).toHaveLength(
        1,
      );
      expect(fetchCalls.filter((u) => u.includes(':8010/health'))).toHaveLength(
        1,
      );
      expect(fetchCalls.filter((u) => u.includes(':8001/health'))).toHaveLength(
        1,
      );
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('detects Backend productization off and outputs remediation guide', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockImplementation((url: string) => {
      if (url.includes(':8001/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              success: true,
              data: {
                status: 'ok',
                instance: 'backend',
                productizationMode: 'off',
                strategyMode: 'on',
                redisAvailable: true,
                allowlistCount: 4,
                autoReconcile: true,
              },
            }),
        });
      }
      if (url.includes(':9001/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: 'ok',
              realtimeMode: 'builtin',
              bridge: { ready: true },
              subscriptions: { ready: true },
            }),
        });
      }
      if (url.includes(':9002/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: 'ok',
              realtimeMode: 'builtin',
              bridge: { ready: true },
              subscriptions: {
                ready: true,
                journalHealthy: true,
                reconciliationRequired: false,
                startupReconciliation: { phase: 'completed' },
              },
            }),
        });
      }
      if (url.includes(':8010/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: 'ok',
              instance: 'signal',
              realtimeMode: 'on',
            }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    }) as any;

    try {
      const report = await service.runInspection(
        new Date('2026-08-25T09:05:00+08:00'),
      );
      expect(report.overallStatus).toBe('FAILED');
      expect(report.dimensions.pipelineSwitches.passed).toBe(false);
      expect(report.dimensions.pipelineSwitches.details).toEqual(
        expect.arrayContaining([
          expect.stringContaining('Backend Candle 产品化开关处于 off'),
        ]),
      );
      expect(report.dimensions.pipelineSwitches.remediation).toEqual(
        expect.arrayContaining([
          expect.stringContaining('REALTIME_PRODUCTIZATION_MODE'),
        ]),
      );
      expect(report.dimensions.pipelineSwitches.summary).toContain(
        'backend=off',
      );
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('detects QMT journal reconciliation blocking state and outputs remediation guide', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockImplementation((url: string) => {
      if (url.includes(':8001/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              success: true,
              data: {
                status: 'ok',
                instance: 'backend',
                productizationMode: 'on',
                strategyMode: 'on',
                redisAvailable: true,
                allowlistCount: 4,
                autoReconcile: true,
              },
            }),
        });
      }
      if (url.includes(':9001/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: 'ok',
              realtimeMode: 'builtin',
              bridge: { ready: true },
              subscriptions: { ready: true },
            }),
        });
      }
      if (url.includes(':9002/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: 'ok',
              realtimeMode: 'builtin',
              bridge: { ready: true },
              subscriptions: {
                ready: false,
                journalHealthy: true,
                reconciliationRequired: true,
                startupReconciliation: {
                  phase: 'degraded',
                  unknownCount: 1,
                },
              },
            }),
        });
      }
      if (url.includes(':8010/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: 'ok',
              instance: 'signal',
              realtimeMode: 'on',
            }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    }) as any;

    try {
      const report = await service.runInspection(
        new Date('2026-08-25T09:05:00+08:00'),
      );
      expect(report.overallStatus).toBe('FAILED');
      expect(report.dimensions.datasource.passed).toBe(false);
      expect(report.dimensions.datasource.details).toEqual(
        expect.arrayContaining([
          'QMT Journal reconciliation required (control plane locked)',
        ]),
      );
      expect(report.dimensions.datasource.remediation).toEqual(
        expect.arrayContaining([
          expect.stringContaining('context-rebuild-observation.json'),
        ]),
      );
      const remediationText =
        report.dimensions.datasource.remediation?.join('\n') ?? '';
      expect(remediationText).not.toContain('native_subscribed_sub_ids');
      expect(remediationText).toContain('自动解锁');
      expect(remediationText).toContain('context-rebuild-observation.json');
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('checks only CORE_PERIODS (1d and 5m) and skips 1m/30m', async () => {
    kRepo.count.mockResolvedValue(1);
    const result = await service.checkHistoricalKLines(
      new Date('2026-12-25T09:00:00+08:00'),
    );
    expect(result.passed).toBe(true);
    const checkedPeriods = kRepo.count.mock.calls.map(
      (c) => c[0]?.where?.period,
    );
    expect(checkedPeriods).toEqual([Period.DAY, Period.FIVE_MIN]);
    expect(checkedPeriods).not.toContain(Period.ONE_MIN);
    expect(checkedPeriods).not.toContain(Period.THIRTY_MIN);

    kRepo.count.mockResolvedValue(0);
    const failResult = await service.checkHistoricalKLines(
      new Date('2026-12-25T09:00:00+08:00'),
    );
    expect(failResult.passed).toBe(false);
    expect(failResult.details).toHaveLength(2);
    expect(failResult.remediation?.join('\n')).toContain('<5|1440>');
    expect(failResult.remediation?.join('\n')).not.toContain('<1|5|30>');
  });

  it('detects missing K-lines on previous trading day', async () => {
    kRepo.count.mockResolvedValue(0); // 0 K lines found

    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockImplementation((url: string) => {
      if (url.includes(':8001/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              success: true,
              data: {
                status: 'ok',
                instance: 'backend',
                productizationMode: 'on',
                strategyMode: 'on',
                redisAvailable: true,
                allowlistCount: 4,
                autoReconcile: true,
              },
            }),
        });
      }
      if (url.includes(':8010/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: 'ok',
              instance: 'signal',
              realtimeMode: 'on',
            }),
        });
      }
      if (url.includes('health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: 'ok',
              realtimeMode: 'builtin',
              bridge: { ready: true },
              subscriptions: {
                ready: true,
                journalHealthy: true,
                reconciliationRequired: false,
                startupReconciliation: { phase: 'completed' },
              },
            }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    }) as any;

    try {
      const report = await service.runInspection(
        new Date('2026-08-25T09:05:00+08:00'),
      );
      expect(report.overallStatus).toBe('FAILED');
      expect(report.dimensions.klines.passed).toBe(false);
      expect(report.dimensions.klines.remediation).toEqual(
        expect.arrayContaining([
          expect.stringContaining('/v1/collector/collect'),
        ]),
      );
      expect(
        report.dimensions.klines.remediation?.join('\n') ?? '',
      ).not.toContain('/schedule/sync-post-close');
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('accurately reports active subscription pool statistics', async () => {
    assignmentRepo.find.mockResolvedValue([
      {
        securityId: 1,
        security: { id: 1, status: SecurityStatus.ACTIVE },
        sourceConfig: { source: 'tdx' },
      },
      {
        securityId: 2,
        security: { id: 2, status: SecurityStatus.ACTIVE },
        sourceConfig: { source: 'tdx' },
      },
      {
        securityId: 3,
        security: { id: 3, status: SecurityStatus.ACTIVE },
        sourceConfig: { source: 'qmt' },
      },
    ]);

    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockImplementation((url: string) => {
      if (url.includes(':8001/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              success: true,
              data: {
                status: 'ok',
                instance: 'backend',
                productizationMode: 'on',
                strategyMode: 'on',
                redisAvailable: true,
                allowlistCount: 3,
                autoReconcile: true,
              },
            }),
        });
      }
      if (url.includes(':8010/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: 'ok',
              instance: 'signal',
              realtimeMode: 'on',
            }),
        });
      }
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () =>
          Promise.resolve({
            status: 'ok',
            realtimeMode: 'builtin',
            bridge: { ready: true },
            subscriptions: {
              ready: true,
              journalHealthy: true,
              reconciliationRequired: false,
              startupReconciliation: { phase: 'completed' },
            },
          }),
      });
    }) as any;

    try {
      const report = await service.runInspection(
        new Date('2026-08-25T09:05:00+08:00'),
      );
      expect(report.dimensions.subscription.passed).toBe(true);
      expect(report.dimensions.subscription.summary).toContain(
        '活跃订阅池 (tdx: 2 标的, qmt: 1 标的)',
      );
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('detects Backend autoReconcile disabled and outputs remediation guide', async () => {
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockImplementation((url: string) => {
      if (url.includes(':8001/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: 'ok',
              instance: 'backend',
              productizationMode: 'on',
              strategyMode: 'on',
              redisAvailable: true,
              allowlistCount: 4,
              autoReconcile: false,
            }),
        });
      }
      if (url.includes(':9001/health') || url.includes(':9002/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: 'ok',
              realtimeMode: 'builtin',
              bridge: { ready: true },
              subscriptions: { ready: true },
            }),
        });
      }
      if (url.includes(':8010/health')) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              status: 'ok',
              instance: 'signal',
              realtimeMode: 'on',
            }),
        });
      }
      return Promise.resolve({ ok: true, json: () => Promise.resolve({}) });
    }) as any;

    try {
      const report = await service.runInspection(
        new Date('2026-08-25T09:05:00+08:00'),
      );
      expect(report.overallStatus).toBe('FAILED');
      expect(report.dimensions.pipelineSwitches.passed).toBe(false);
      expect(report.dimensions.pipelineSwitches.details).toEqual(
        expect.arrayContaining([
          expect.stringContaining('Backend 订阅生命周期自动对账处于禁用状态'),
        ]),
      );
      expect(report.dimensions.pipelineSwitches.remediation).toEqual(
        expect.arrayContaining([
          expect.stringContaining('realtime_subscription_auto_reconcile'),
        ]),
      );
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('delivers Feishu rich-text post (not markdown) when feishu webhook configured', async () => {
    configService.get.mockImplementation((key: string) => {
      if (key === 'TDX_BASE_URL') return 'http://127.0.0.1:9001';
      if (key === 'QMT_BASE_URL') return 'http://127.0.0.1:9002';
      if (key === 'BACKEND_HEALTH_URL') return 'http://127.0.0.1:8001/health';
      if (key === 'SIGNAL_HEALTH_URL') return 'http://127.0.0.1:8010/health';
      if (key === 'OO_ALERT_FEISHU_WEBHOOK')
        return 'https://open.feishu.cn/open-apis/bot/v2/hook/mock';
      if (key === 'OO_ALERT_FEISHU_SECRET') return 's3cret';
      return undefined;
    });

    const originalFetch = global.fetch;
    let feishuBody: unknown;
    global.fetch = jest
      .fn()
      .mockImplementation(async (url: string, init?: RequestInit) => {
        if (String(url).includes('open.feishu.cn')) {
          feishuBody = JSON.parse(String(init?.body));
          return Promise.resolve({
            ok: true,
            status: 200,
            json: () => Promise.resolve({ StatusCode: 0 }),
          }) as unknown as Response;
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({}),
        }) as unknown as Response;
      }) as unknown as typeof fetch;

    try {
      const report = await service.runInspection(
        new Date('2026-08-25T09:05:00+08:00'),
      );
      expect(report.sentToFeishu).toBe(true);
      const body = feishuBody as Record<string, any>;
      // Feishu has no markdown msg_type; the report must be sent as post (rich text).
      expect(body.msg_type).toBe('post');
      const zhCn = body.content.post.zh_cn;
      expect(zhCn.title).toContain('盘前');
      expect(Array.isArray(zhCn.content)).toBe(true);
      expect(zhCn.content[0]).toEqual([
        expect.objectContaining({ tag: 'text' }),
      ]);
      expect(String(zhCn.content[0][0].text)).toContain('链路开关');
      // 第二个段落应为空行段落（标题行之间空行分隔）
      expect(zhCn.content[1]).toEqual([{ tag: 'text', text: '' }]);
      // no markdown symbols leaked into rich-text lines
      const allText = zhCn.content
        .map((row: any[]) => row.map((n: any) => n.text).join(''))
        .join('');
      expect(allText).not.toContain('**');
      expect(allText).not.toContain('###');
    } finally {
      global.fetch = originalFetch;
    }
  });

  it('handles unhandled exception in dimension check gracefully without crashing report delivery', async () => {
    assignmentRepo.find.mockRejectedValueOnce(
      new Error('MySQL connection pool timeout'),
    );

    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockImplementation(async () => {
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve({ StatusCode: 0 }),
      }) as unknown as Response;
    }) as unknown as typeof fetch;

    try {
      const report = await service.runInspection(
        new Date('2026-08-25T09:05:00+08:00'),
      );
      expect(report.overallStatus).toBe('FAILED');
      expect(report.dimensions.subscription.passed).toBe(false);
      expect(report.dimensions.subscription.summary).toContain(
        'MySQL connection pool timeout',
      );
    } finally {
      global.fetch = originalFetch;
    }
  });

  describe('runDividendCheck (09:00 ex-dividend inspection)', () => {
    const createPrevCloseQueryBuilder = (
      rows: Array<{ securityId: number; close: number | string }>,
    ) => {
      const qb = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        addOrderBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue(rows),
      };
      return qb;
    };

    const createPeriodQueryBuilder = (
      rows: Array<{ period: Period | string; minTimestamp: Date | string }>,
    ) => {
      const qb = {
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        orderBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn().mockResolvedValue(rows),
      };
      return qb;
    };

    it('returns SKIPPED_NO_PREVIOUS_TRADING_DAY silently without QMT probe or Feishu', async () => {
      timezoneService.resolvePreviousTradingDay.mockResolvedValueOnce(null);
      const originalFetch = global.fetch;
      const fetchMock = jest.fn();
      global.fetch = fetchMock as any;

      try {
        const report = await service.runDividendCheck(
          new Date('2026-08-25T09:00:00+08:00'),
        );
        expect(report.status).toBe(
          DIVIDEND_INSPECTION_STATUS.SKIPPED_NO_PREVIOUS_TRADING_DAY,
        );
        expect(report.previousTradingDay).toBeNull();
        expect(report.sentToFeishu).toBe(false);
        expect(fetchMock).not.toHaveBeenCalled();
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('degrades to DEGRADED_QMT_UNAVAILABLE and alerts Feishu when QMT /health is down or bridge.ready=false', async () => {
      const originalFetch = global.fetch;
      const feishuCalls: unknown[] = [];
      global.fetch = jest
        .fn()
        .mockImplementation(async (url: string, init?: RequestInit) => {
          if (String(url).includes(':9002/health')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({
                status: 'ok',
                bridge: { ready: false },
              }),
            } as any;
          }
          if (String(url).includes('open.feishu.cn')) {
            feishuCalls.push(JSON.parse(String(init?.body)));
            return {
              ok: true,
              status: 200,
              json: async () => ({ StatusCode: 0 }),
            } as any;
          }
          throw new Error(`Unexpected fetch ${url}`);
        }) as any;

      try {
        const report = await service.runDividendCheck(
          new Date('2026-08-25T09:00:00+08:00'),
        );
        expect(report.status).toBe(
          DIVIDEND_INSPECTION_STATUS.DEGRADED_QMT_UNAVAILABLE,
        );
        expect(report.sentToFeishu).toBe(true);
        expect(qmtSource.fetchPreCloseBatch).not.toHaveBeenCalled();
        expect(securitySourceConfigRepo.find).not.toHaveBeenCalled();
        expect(feishuCalls).toHaveLength(1);
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('stays silent (zero Feishu alert) when all securities are within 0.5% threshold', async () => {
      securitySourceConfigRepo.find.mockResolvedValueOnce([
        {
          source: DataSource.QMT,
          enabled: true,
          formatCode: '510300.SH',
          security: {
            id: 1,
            code: '510300',
            type: SecurityType.STOCK,
            status: SecurityStatus.ACTIVE,
          },
        },
      ]);
      kRepo.createQueryBuilder.mockReturnValueOnce(
        createPrevCloseQueryBuilder([{ securityId: 1, close: '4.0000' }]),
      );
      qmtSource.fetchPreCloseBatch.mockResolvedValueOnce(
        new Map([['510300.SH', { ok: true, preClose: 4.02 }]]), // exact 0.5% boundary
      );

      const originalFetch = global.fetch;
      const fetchMock = jest.fn().mockImplementation(async (url: string) => {
        if (String(url).includes(':9002/health')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ status: 'ok', bridge: { ready: true } }),
          } as any;
        }
        throw new Error(`Unexpected fetch (should not send Feishu): ${url}`);
      });
      global.fetch = fetchMock as any;

      try {
        const report = await service.runDividendCheck(
          new Date('2026-08-25T09:00:00+08:00'),
        );
        expect(report.status).toBe(DIVIDEND_INSPECTION_STATUS.PASSED);
        expect(report.checkedCount).toBe(1);
        expect(report.refreshed).toHaveLength(0);
        expect(report.failed).toHaveLength(0);
        expect(report.sentToFeishu).toBe(false);
        expect(qmtSource.fetchPreCloseBatch).toHaveBeenCalledTimes(1);
        expect(qmtSource.fetchPreCloseBatch).toHaveBeenCalledWith(
          expect.objectContaining({
            formatCodes: ['510300.SH'],
            batchSize: 50,
          }),
        );
        expect(qmtSource.refreshHistoricalFrontRatio).not.toHaveBeenCalled();
        expect(fetchMock).toHaveBeenCalledTimes(1); // Only QMT /health
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('refreshes all stored QMT periods via refreshHistoricalFrontRatio without double-adjusting when deviation > 0.5%', async () => {
      const etfSecurity = {
        id: 11,
        code: '510300',
        type: SecurityType.STOCK,
        status: SecurityStatus.ACTIVE,
      };
      securitySourceConfigRepo.find.mockResolvedValueOnce([
        {
          source: DataSource.QMT,
          enabled: true,
          formatCode: '510300.SH',
          security: etfSecurity,
        },
      ]);
      const minOneMin = new Date('2025-01-02T09:30:00+08:00');
      const minDay = new Date('2020-01-02T00:00:00+08:00');
      kRepo.createQueryBuilder
        .mockReturnValueOnce(
          createPrevCloseQueryBuilder([{ securityId: 11, close: 4.0 }]),
        )
        .mockReturnValueOnce(
          createPeriodQueryBuilder([
            { period: String(Period.ONE_MIN), minTimestamp: minOneMin },
            { period: String(Period.DAY), minTimestamp: minDay },
          ]),
        );
      qmtSource.fetchPreCloseBatch.mockResolvedValueOnce(
        new Map([['510300.SH', { ok: true, preClose: 3.8 }]]), // 5% ex-dividend drop
      );
      qmtSource.refreshHistoricalFrontRatio
        .mockResolvedValueOnce(1200)
        .mockResolvedValueOnce(300);

      const originalFetch = global.fetch;
      let feishuPayload: any;
      global.fetch = jest
        .fn()
        .mockImplementation(async (url: string, init?: RequestInit) => {
          if (String(url).includes(':9002/health')) {
            return {
              ok: true,
              status: 200,
              json: async () => ({ status: 'ok', bridge: { ready: true } }),
            } as any;
          }
          if (String(url).includes('open.feishu.cn')) {
            feishuPayload = JSON.parse(String(init?.body));
            return {
              ok: true,
              status: 200,
              json: async () => ({ StatusCode: 0 }),
            } as any;
          }
          throw new Error(`Unexpected fetch ${url}`);
        }) as any;

      try {
        const report = await service.runDividendCheck(
          new Date('2026-08-25T09:00:00+08:00'),
        );
        expect(report.status).toBe(DIVIDEND_INSPECTION_STATUS.PASSED);
        expect(report.checkedCount).toBe(1);
        expect(report.refreshed).toEqual([
          {
            code: '510300',
            formatCode: '510300.SH',
            mysqlPrevClose: 4.0,
            providerPreClose: 3.8,
            relativeDeviation: expect.closeTo(0.05, 10),
            refreshedPeriods: [Period.ONE_MIN, Period.DAY],
            refreshedBars: 1500,
          },
        ]);
        expect(report.sentToFeishu).toBe(true);
        expect(qmtSource.refreshHistoricalFrontRatio).toHaveBeenNthCalledWith(
          1,
          {
            security: etfSecurity,
            formatCode: '510300.SH',
            period: Period.ONE_MIN,
            startDate: minOneMin,
            endDate: new Date('2026-08-24T23:59:59+08:00'),
          },
        );
        expect(qmtSource.refreshHistoricalFrontRatio).toHaveBeenNthCalledWith(
          2,
          {
            security: etfSecurity,
            formatCode: '510300.SH',
            period: Period.DAY,
            startDate: minDay,
            endDate: new Date('2026-08-24T23:59:59+08:00'),
          },
        );
        expect(feishuPayload.msg_type).toBe('post');
        const allText = feishuPayload.content.post.zh_cn.content
          .map((row: any[]) => row.map((n: any) => n.text).join(''))
          .join('\n');
        expect(allText).toContain('510300');
        expect(allText).toContain('1500');
        expect(allText).not.toContain('**');
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('safely skips INDEX securities, invalid formatCodes, and missing baselines, while isolating per-security failures', async () => {
      const okSecurity = {
        id: 20,
        code: '510500',
        type: SecurityType.STOCK,
        status: SecurityStatus.ACTIVE,
      };
      const failingSecurity = {
        id: 21,
        code: '159915',
        type: SecurityType.STOCK,
        status: SecurityStatus.ACTIVE,
      };
      securitySourceConfigRepo.find.mockResolvedValueOnce([
        {
          source: DataSource.QMT,
          enabled: true,
          formatCode: '000001.SH',
          security: {
            id: 1,
            code: '000001',
            type: SecurityType.INDEX,
            status: SecurityStatus.ACTIVE,
          },
        },
        {
          source: DataSource.QMT,
          enabled: true,
          formatCode: 'INVALID',
          security: {
            id: 2,
            code: '600000',
            type: SecurityType.STOCK,
            status: SecurityStatus.ACTIVE,
          },
        },
        {
          source: DataSource.QMT,
          enabled: true,
          formatCode: '159915.SZ',
          security: failingSecurity,
        },
        {
          source: DataSource.QMT,
          enabled: true,
          formatCode: '510500.SH',
          security: okSecurity,
        },
      ]);

      kRepo.createQueryBuilder.mockReturnValueOnce(
        createPrevCloseQueryBuilder([
          { securityId: 21, close: 2.5 },
          { securityId: 20, close: 5.5 },
        ]),
      );
      qmtSource.fetchPreCloseBatch.mockResolvedValueOnce(
        new Map<string, any>([
          ['159915.SZ', { ok: false, error: 'QMT timeout on 159915.SZ' }],
          ['510500.SH', { ok: true, preClose: 5.5 }],
        ]),
      );

      const originalFetch = global.fetch;
      global.fetch = jest.fn().mockImplementation(async (url: string) => {
        if (String(url).includes(':9002/health')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ status: 'ok', bridge: { ready: true } }),
          } as any;
        }
        if (String(url).includes('open.feishu.cn')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ StatusCode: 0 }),
          } as any;
        }
        throw new Error(`Unexpected fetch ${url}`);
      }) as any;

      try {
        const report = await service.runDividendCheck(
          new Date('2026-08-25T09:00:00+08:00'),
        );
        expect(report.status).toBe(DIVIDEND_INSPECTION_STATUS.PARTIAL_FAILED);
        expect(report.checkedCount).toBe(1); // okSecurity was checked after failingSecurity failed
        expect(report.skipped).toEqual([
          { code: '000001', reason: 'index_security' },
          { code: '600000', reason: 'invalid_format_code' },
        ]);
        expect(report.failed).toEqual([
          {
            code: '159915',
            formatCode: '159915.SZ',
            error: 'QMT timeout on 159915.SZ',
          },
        ]);
        expect(report.sentToFeishu).toBe(true);
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('batches MySQL prev-close query once and caps ex-dividend refresh concurrency at 2', async () => {
      const securities = Array.from({ length: 4 }, (_, idx) => ({
        id: 100 + idx,
        code: String(600100 + idx),
        type: SecurityType.STOCK,
        status: SecurityStatus.ACTIVE,
      }));
      securitySourceConfigRepo.find.mockResolvedValueOnce(
        securities.map((sec) => ({
          source: DataSource.QMT,
          enabled: true,
          formatCode: `${sec.code}.SH`,
          security: sec,
        })),
      );

      kRepo.createQueryBuilder
        .mockReturnValueOnce(
          createPrevCloseQueryBuilder(
            securities.map((sec) => ({ securityId: sec.id, close: 10.0 })),
          ),
        )
        .mockImplementation(() =>
          createPeriodQueryBuilder([
            {
              period: String(Period.DAY),
              minTimestamp: new Date('2024-01-02T00:00:00+08:00'),
            },
          ]),
        );

      qmtSource.fetchPreCloseBatch.mockResolvedValueOnce(
        new Map(
          securities.map((sec) => [
            `${sec.code}.SH`,
            { ok: true, preClose: 9.0 },
          ]),
        ),
      );

      let activeRefreshes = 0;
      let maxConcurrentRefreshes = 0;
      qmtSource.refreshHistoricalFrontRatio.mockImplementation(async () => {
        activeRefreshes += 1;
        maxConcurrentRefreshes = Math.max(
          maxConcurrentRefreshes,
          activeRefreshes,
        );
        await new Promise((resolve) => setTimeout(resolve, 15));
        activeRefreshes -= 1;
        return 10;
      });

      const originalFetch = global.fetch;
      global.fetch = jest.fn().mockImplementation(async (url: string) => {
        if (String(url).includes(':9002/health')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ status: 'ok', bridge: { ready: true } }),
          } as any;
        }
        if (String(url).includes('open.feishu.cn')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ StatusCode: 0 }),
          } as any;
        }
        throw new Error(`Unexpected fetch ${url}`);
      }) as any;

      try {
        const report = await service.runDividendCheck(
          new Date('2026-08-25T09:00:00+08:00'),
        );
        expect(report.status).toBe(DIVIDEND_INSPECTION_STATUS.PASSED);
        expect(report.refreshed).toHaveLength(4);
        // 1 query for batch prevClose + 4 queries for loadStoredQmtPeriodBoundaries
        expect(kRepo.createQueryBuilder).toHaveBeenCalledTimes(5);
        expect(qmtSource.fetchPreCloseBatch).toHaveBeenCalledTimes(1);
        expect(maxConcurrentRefreshes).toBeLessThanOrEqual(2);
        expect(maxConcurrentRefreshes).toBe(2);
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('passes AbortSignal timeout and cancels error body in postFeishuPost on non-2xx responses', async () => {
      const originalFetch = global.fetch;
      const cancelMock = jest.fn().mockResolvedValue(undefined);
      const jsonMock = jest.fn();
      let capturedSignal: AbortSignal | undefined;

      global.fetch = jest
        .fn()
        .mockImplementation(async (_url: string, init?: RequestInit) => {
          capturedSignal = init?.signal ?? undefined;
          return {
            ok: false,
            status: 502,
            body: { cancel: cancelMock },
            json: jsonMock,
          } as any;
        }) as any;

      try {
        const sent = await service.deliverFeishuReport({
          targetDate: '2026-08-25',
          overallStatus: 'PASSED',
          dimensions: {
            datasource: { passed: true, summary: 'ok' },
            klines: { passed: true, summary: 'ok' },
            subscription: { passed: true, summary: 'ok' },
            realtime: { passed: true, summary: 'ok' },
            infrastructure: { passed: true, summary: 'ok' },
            pipelineSwitches: { passed: true, summary: 'ok' },
          },
          sentToFeishu: false,
        });
        expect(sent).toBe(false);
        expect(capturedSignal).toBeDefined();
        expect(cancelMock).toHaveBeenCalledTimes(1);
        expect(jsonMock).not.toHaveBeenCalled();
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('logs a warning when runInspection skips Feishu delivery due to missing webhook env', async () => {
      configService.get.mockImplementation((key: string) => {
        if (key === 'TDX_BASE_URL') return 'http://127.0.0.1:9001';
        if (key === 'QMT_BASE_URL') return 'http://127.0.0.1:9002';
        if (key === 'BACKEND_HEALTH_URL') return 'http://127.0.0.1:8001/health';
        if (key === 'SIGNAL_HEALTH_URL') return 'http://127.0.0.1:8010/health';
        return undefined;
      });
      const warnSpy = jest
        .spyOn((service as any).logger, 'warn')
        .mockImplementation(() => undefined);
      const originalFetch = global.fetch;
      const fetchMock = jest.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({}),
      });
      global.fetch = fetchMock as any;

      try {
        const report = await service.runInspection(
          new Date('2026-08-25T09:00:00+08:00'),
        );
        expect(report.sentToFeishu).toBe(false);
        expect(
          fetchMock.mock.calls.some(([url]) =>
            String(url).includes('open.feishu.cn'),
          ),
        ).toBe(false);
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('no webhook configured'),
        );
        expect(warnSpy).toHaveBeenCalledWith(
          expect.stringContaining('feishu=skipped/failed'),
        );
      } finally {
        global.fetch = originalFetch;
      }
    });

    it('recognizes FEISHU_OPS_WEBHOOK_URL in checkPipelineSwitches and delivers report to it', async () => {
      configService.get.mockImplementation((key: string) => {
        if (key === 'TDX_BASE_URL') return 'http://127.0.0.1:9001';
        if (key === 'QMT_BASE_URL') return 'http://127.0.0.1:9002';
        if (key === 'BACKEND_HEALTH_URL') return 'http://127.0.0.1:8001/health';
        if (key === 'SIGNAL_HEALTH_URL') return 'http://127.0.0.1:8010/health';
        if (key === 'FEISHU_OPS_WEBHOOK_URL')
          return 'https://open.feishu.cn/open-apis/bot/v2/hook/ops-only';
        return undefined;
      });
      const originalFetch = global.fetch;
      const fetchMock = jest.fn().mockImplementation(async (url: string) => {
        if (String(url).includes(':8001/health')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              status: 'ok',
              productizationMode: 'on',
              strategyMode: 'on',
              redisAvailable: true,
              autoReconcile: true,
            }),
          };
        }
        if (String(url).includes(':8010/health')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ status: 'ok', realtimeMode: 'on' }),
          };
        }
        if (String(url).includes(':9001/health')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              status: 'ok',
              realtimeMode: 'builtin',
              bridge: { ready: true },
            }),
          };
        }
        if (String(url).includes(':9002/health')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              status: 'ok',
              realtimeMode: 'builtin',
              bridge: { ready: true },
              subscriptions: { ready: true },
            }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ StatusCode: 0 }),
        };
      });
      global.fetch = fetchMock as any;

      try {
        const report = await service.runInspection(
          new Date('2026-08-25T09:00:00+08:00'),
        );
        expect(report.dimensions.pipelineSwitches.passed).toBe(true);
        expect(report.dimensions.pipelineSwitches.summary).toContain(
          'feishu=ok',
        );
        expect(report.sentToFeishu).toBe(true);
        expect(
          fetchMock.mock.calls.some(([url]) =>
            String(url).includes('/hook/ops-only'),
          ),
        ).toBe(true);
      } finally {
        global.fetch = originalFetch;
      }
    });
  });
});
