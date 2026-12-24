import { DataSource, Period, Security } from '@app/shared-data';
import {
  ASIA_SHANGHAI_TIMEZONE,
  CRON_POST_MARKET_RECONCILE_1515,
} from '@app/timezone';
import { PostMarketReconcileService } from './post-market-reconcile.service';

describe('PostMarketReconcileService (15:15 direct collection pipeline)', () => {
  const originalFetch = global.fetch;

  afterEach(() => {
    global.fetch = originalFetch;
    jest.restoreAllMocks();
  });

  const qmtSec = { id: 10, code: '600519' } as Security;
  const tdxSec = { id: 20, code: '880003' } as Security;

  const createHarness = (overrides?: { isTradingDay?: boolean }) => {
    const dbRowsQueue: Array<
      Array<{ securityId: number; source: string; period: Period; cnt: number }>
    > = [];
    const entityManager = {
      createQueryBuilder: jest.fn(() => ({
        select: jest.fn().mockReturnThis(),
        addSelect: jest.fn().mockReturnThis(),
        where: jest.fn().mockReturnThis(),
        andWhere: jest.fn().mockReturnThis(),
        groupBy: jest.fn().mockReturnThis(),
        addGroupBy: jest.fn().mockReturnThis(),
        getRawMany: jest.fn(async () => dbRowsQueue.shift() ?? []),
      })),
    };
    const reconciliationService = {
      resolveTargetSecurities: jest.fn(async (src: 'qmt' | 'tdx') => {
        if (src === 'qmt') {
          return new Map([
            [
              '600519',
              {
                security: qmtSec,
                code: '600519',
                formatCode: '600519.SH',
                source: 'qmt',
              },
            ],
          ]);
        }
        return new Map([
          [
            '880003',
            {
              security: tdxSec,
              code: '880003',
              formatCode: '880003',
              source: 'tdx',
            },
          ],
        ]);
      }),
    };
    const qmtStrategy = {
      collectForSecurity: jest.fn(async (_s: Security, p: Period) =>
        p === Period.DAY ? 1 : 48,
      ),
    };
    const tdxStrategy = {
      collectForSecurity: jest.fn(async (_s: Security, p: Period) =>
        p === Period.DAY ? 1 : 48,
      ),
    };
    const strategyRegistry = {
      resolve: jest.fn((ds: DataSource) =>
        ds === DataSource.QMT ? qmtStrategy : tdxStrategy,
      ),
    };
    const checkpointManager = {
      advancePeriodAndSecurityCheckpoint: jest.fn().mockReturnValue(true),
    };
    const timezoneService = {
      getCurrentBeijingTime: jest
        .fn()
        .mockReturnValue(new Date('2026-11-12T07:15:00.000Z')), // 15:15 CST
      isTradingDay: jest
        .fn()
        .mockResolvedValue(overrides?.isTradingDay ?? true),
      formatTradingDay: jest.fn().mockReturnValue('20261112'),
      formatDate: jest.fn().mockReturnValue('2026-11-12'),
      resolvePreviousTradingDay: jest
        .fn()
        .mockResolvedValue(new Date('2026-11-11T07:00:00.000Z')),
    };
    const configValues: Record<string, string | undefined> = {
      QMT_BASE_URL: 'http://127.0.0.1:9002',
      FEISHU_OPS_WEBHOOK_URL:
        'https://open.feishu.cn/open-apis/bot/v2/hook/ops',
      FEISHU_OPS_SECRET: 'ops-secret',
    };
    const configService = {
      get: jest.fn((key: string) => configValues[key]),
    };

    const service = new PostMarketReconcileService(
      entityManager as any,
      reconciliationService as any,
      strategyRegistry as any,
      checkpointManager as any,
      timezoneService as any,
      configService as any,
    );
    jest.spyOn((service as any).logger, 'log').mockImplementation(() => {});
    jest.spyOn((service as any).logger, 'warn').mockImplementation(() => {});
    jest.spyOn((service as any).logger, 'debug').mockImplementation(() => {});
    jest.spyOn((service as any).logger, 'error').mockImplementation(() => {});

    return {
      service,
      dbRowsQueue,
      entityManager,
      reconciliationService,
      qmtStrategy,
      tdxStrategy,
      checkpointManager,
      timezoneService,
    };
  };

  const mockQmtDownloadFetch = (onFeishu?: (body: any) => void) => {
    const calls: Array<{ url: string; body?: any }> = [];
    let pollCount = 0;
    global.fetch = jest.fn(async (url: string, init?: RequestInit) => {
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url: String(url), body });
      if (String(url).includes('/v1/qmt/download/batch')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: { batchId: 'b1', jobs: [{ jobId: 'dl-1' }] },
          }),
        } as any;
      }
      if (String(url).includes('/v1/qmt/download/dl-1')) {
        pollCount += 1;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            ok: true,
            data: {
              jobId: 'dl-1',
              aggregate: pollCount === 1 ? 'in_progress' : 'all_done',
            },
          }),
        } as any;
      }
      if (String(url).includes('open.feishu.cn')) {
        onFeishu?.(body);
        return {
          ok: true,
          status: 200,
          json: async () => ({ StatusCode: 0 }),
        } as any;
      }
      throw new Error(`unexpected url ${url}`);
    }) as any;
    return calls;
  };

  it('registers @Cron(CRON_POST_MARKET_RECONCILE_1515, Asia/Shanghai)', () => {
    expect(
      Reflect.getMetadata(
        'SCHEDULE_CRON_OPTIONS',
        PostMarketReconcileService.prototype.handlePostMarketReconcileCron,
      ),
    ).toEqual(
      expect.objectContaining({
        name: 'collector-post-market-reconcile-1515',
        timeZone: ASIA_SHANGHAI_TIMEZONE,
      }),
    );
    expect(CRON_POST_MARKET_RECONCILE_1515).toBe('0 15 15 * * 1-5');
  });

  it('skips completely on non-trading days (0 HTTP, 0 collect, 0 Feishu)', async () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as any;
    const { service, qmtStrategy, tdxStrategy } = createHarness({
      isTradingDay: false,
    });

    const report = await service.runPostMarketReconcile(undefined, {
      retryDelayMs: 0,
    });

    expect(report.status).toBe('SKIPPED_NON_TRADING_DAY');
    expect(report.sentToFeishu).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
    expect(qmtStrategy.collectForSecurity).not.toHaveBeenCalled();
    expect(tdxStrategy.collectForSecurity).not.toHaveBeenCalled();
  });

  it('downloads QMT batch, collects QMT+TDX to MySQL, verifies DB, and stays silent when all complete', async () => {
    const calls = mockQmtDownloadFetch();
    const {
      service,
      dbRowsQueue,
      qmtStrategy,
      tdxStrategy,
      checkpointManager,
    } = createHarness();
    dbRowsQueue.push([
      { securityId: 10, source: 'qmt', period: Period.DAY, cnt: 1 },
      { securityId: 10, source: 'qmt', period: Period.FIVE_MIN, cnt: 48 },
      { securityId: 20, source: 'tdx', period: Period.DAY, cnt: 1 },
      { securityId: 20, source: 'tdx', period: Period.FIVE_MIN, cnt: 48 },
    ]);

    const report = await service.runPostMarketReconcile(undefined, {
      retryDelayMs: 0,
      downloadPollIntervalMs: 0,
    });

    expect(report.status).toBe('PASSED');
    expect(report.retried).toBe(false);
    expect(report.sentToFeishu).toBe(false);
    expect(calls[0]).toEqual({
      url: 'http://127.0.0.1:9002/v1/qmt/download/batch',
      body: {
        stock_list: ['600519.SH'],
        base_periods: ['1d', '5m'],
        start_time: '20261112000000',
        end_time: '20261112235959',
      },
    });
    expect(qmtStrategy.collectForSecurity).toHaveBeenCalledTimes(2);
    expect(tdxStrategy.collectForSecurity).toHaveBeenCalledTimes(2);
    expect(
      checkpointManager.advancePeriodAndSecurityCheckpoint,
    ).toHaveBeenCalledTimes(4);
    expect(calls.some((c) => c.url.includes('feishu'))).toBe(false);
  });

  it('retries only missing target/period after delay and stays silent when retry closes gap', async () => {
    const calls = mockQmtDownloadFetch();
    const { service, dbRowsQueue, qmtStrategy, tdxStrategy } = createHarness();
    dbRowsQueue.push(
      // 1st DB check: 600519 5m only 40/48
      [
        { securityId: 10, source: 'qmt', period: Period.DAY, cnt: 1 },
        { securityId: 10, source: 'qmt', period: Period.FIVE_MIN, cnt: 40 },
        { securityId: 20, source: 'tdx', period: Period.DAY, cnt: 1 },
        { securityId: 20, source: 'tdx', period: Period.FIVE_MIN, cnt: 48 },
      ],
      // 2nd DB check: all complete
      [
        { securityId: 10, source: 'qmt', period: Period.DAY, cnt: 1 },
        { securityId: 10, source: 'qmt', period: Period.FIVE_MIN, cnt: 48 },
        { securityId: 20, source: 'tdx', period: Period.DAY, cnt: 1 },
        { securityId: 20, source: 'tdx', period: Period.FIVE_MIN, cnt: 48 },
      ],
    );

    const sleepFn = jest.fn().mockResolvedValue(undefined);
    const report = await service.runPostMarketReconcile(undefined, {
      retryDelayMs: 50,
      downloadPollIntervalMs: 0,
      sleepFn,
    });

    expect(report.status).toBe('PASSED_AFTER_RETRY');
    expect(report.retried).toBe(true);
    expect(report.finalGaps).toEqual([]);
    expect(report.sentToFeishu).toBe(false);
    expect(sleepFn).toHaveBeenCalledWith(50);
    // Retry only re-ran QMT 5m (not 1d, not TDX)
    const batchCalls = calls.filter((c) =>
      c.url.includes('/v1/qmt/download/batch'),
    );
    expect(batchCalls).toHaveLength(2);
    expect(batchCalls[1].body.base_periods).toEqual(['5m']);
    expect(qmtStrategy.collectForSecurity).toHaveBeenCalledTimes(3);
    expect(tdxStrategy.collectForSecurity).toHaveBeenCalledTimes(2);
    expect(calls.some((c) => c.url.includes('feishu'))).toBe(false);
  });

  it('sends Feishu ops alert via shared helper when gaps persist after retry', async () => {
    let feishuBody: any = null;
    mockQmtDownloadFetch((b) => {
      feishuBody = b;
    });
    const { service, dbRowsQueue } = createHarness();
    const missingRows = [
      { securityId: 10, source: 'qmt', period: Period.DAY, cnt: 1 },
      { securityId: 10, source: 'qmt', period: Period.FIVE_MIN, cnt: 40 },
      { securityId: 20, source: 'tdx', period: Period.FIVE_MIN, cnt: 48 },
    ];
    dbRowsQueue.push(missingRows, missingRows);

    const report = await service.runPostMarketReconcile(undefined, {
      retryDelayMs: 0,
      downloadPollIntervalMs: 0,
    });

    expect(report.status).toBe('FAILED');
    expect(report.retried).toBe(true);
    expect(report.sentToFeishu).toBe(true);
    expect(report.finalGaps).toHaveLength(2);
    expect(feishuBody.msg_type).toBe('post');
    expect(feishuBody.sign).toEqual(expect.any(String));
    const text = feishuBody.content.post.zh_cn.content
      .map((r: Array<{ text: string }>) => r.map((x) => x.text).join(''))
      .join('\n');
    expect(text).toContain('600519 | qmt | 5m | 40/48');
    expect(text).toContain('880003 | tdx | 1d | 0/1');
  });

  it('reconcilePreviousTradingDayGapsIfNeeded only backfills missing target/period', async () => {
    mockQmtDownloadFetch();
    const { service, dbRowsQueue, qmtStrategy, tdxStrategy } = createHarness();
    dbRowsQueue.push([
      { securityId: 10, source: 'qmt', period: Period.DAY, cnt: 1 },
      { securityId: 10, source: 'qmt', period: Period.FIVE_MIN, cnt: 40 },
      { securityId: 20, source: 'tdx', period: Period.DAY, cnt: 1 },
      { securityId: 20, source: 'tdx', period: Period.FIVE_MIN, cnt: 48 },
    ]);

    const res = await service.reconcilePreviousTradingDayGapsIfNeeded(
      undefined,
      { downloadPollIntervalMs: 0 },
    );

    expect(res.gapsFound).toBe(1);
    expect(qmtStrategy.collectForSecurity).toHaveBeenCalledTimes(1);
    expect(qmtStrategy.collectForSecurity).toHaveBeenCalledWith(
      qmtSec,
      Period.FIVE_MIN,
      expect.any(Date),
      expect.any(Date),
    );
    expect(tdxStrategy.collectForSecurity).not.toHaveBeenCalled();
  });

  it('propagates explicit historical targetDate to download, collect, DB query, checkpoint, and Feishu alert', async () => {
    let feishuBody: any = null;
    const calls = mockQmtDownloadFetch((b) => {
      feishuBody = b;
    });
    const {
      service,
      dbRowsQueue,
      entityManager,
      qmtStrategy,
      checkpointManager,
      timezoneService,
    } = createHarness();
    timezoneService.formatTradingDay.mockImplementation((d: Date) =>
      d.toISOString().startsWith('2026-11-08T16:00') ? '20261109' : '20261112',
    );
    timezoneService.formatDate.mockImplementation((d: Date) =>
      d.toISOString().startsWith('2026-11-08T16:00')
        ? '2026-11-09'
        : '2026-11-12',
    );
    const missingRows = [
      { securityId: 10, source: 'qmt', period: Period.DAY, cnt: 1 },
      { securityId: 10, source: 'qmt', period: Period.FIVE_MIN, cnt: 40 },
      { securityId: 20, source: 'tdx', period: Period.DAY, cnt: 1 },
      { securityId: 20, source: 'tdx', period: Period.FIVE_MIN, cnt: 48 },
    ];
    dbRowsQueue.push(missingRows, missingRows);

    const target = new Date('2026-11-09T00:00:00+08:00');
    const report = await service.runPostMarketReconcile(target, {
      retryDelayMs: 0,
      downloadPollIntervalMs: 0,
    });

    expect(report.targetTradingDay).toBe('20261109');
    expect(report.status).toBe('FAILED');
    expect(report.sentToFeishu).toBe(true);
    expect(timezoneService.isTradingDay).toHaveBeenCalledWith(target);
    expect(calls[0].body.start_time).toBe('20261109000000');
    expect(calls[0].body.end_time).toBe('20261109235959');
    expect(qmtStrategy.collectForSecurity).toHaveBeenCalledWith(
      qmtSec,
      Period.DAY,
      new Date('2026-11-09T00:00:00+08:00'),
      new Date('2026-11-09T23:59:59.999+08:00'),
    );
    expect(
      checkpointManager.advancePeriodAndSecurityCheckpoint,
    ).toHaveBeenCalledWith(10, '600519', 'qmt', '20261109', '1d');
    const qb = entityManager.createQueryBuilder.mock.results[0].value;
    expect(qb.andWhere).toHaveBeenCalledWith(
      'k.timestamp BETWEEN :start AND :end',
      {
        start: new Date('2026-11-09T00:00:00+08:00'),
        end: new Date('2026-11-09T23:59:59.999+08:00'),
      },
    );
    expect(feishuBody.content.post.zh_cn.title).toContain('20261109');
    const text = feishuBody.content.post.zh_cn.content
      .map((r: Array<{ text: string }>) => r.map((x) => x.text).join(''))
      .join('\n');
    expect(text).toContain('交易日：20261109');
  });
});
