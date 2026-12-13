import { PreMarketInspectionController } from './pre-market-inspection.controller';

describe('PreMarketInspectionController scheduling', () => {
  const createHarness = (
    currentBeijingTime = new Date('2026-08-25T14:30:00Z'),
  ) => {
    const timezoneService = {
      getCurrentBeijingTime: jest.fn(() => currentBeijingTime),
      isTradingDay: jest.fn().mockResolvedValue(true),
      resolvePreviousTradingDay: jest
        .fn()
        .mockResolvedValue(new Date('2026-08-24T00:00:00Z')),
    };
    const preMarketInspectionService = {
      runInspection: jest.fn().mockResolvedValue({
        targetDate: '2026-08-25',
        overallStatus: 'PASSED',
        dimensions: {},
        sentToFeishu: true,
      }),
      runDividendCheck: jest.fn().mockResolvedValue({
        targetDate: '2026-08-25',
        previousTradingDay: '2026-08-24',
        status: 'PASSED',
        checkedCount: 3,
        refreshed: [],
        skipped: [],
        failed: [],
        sentToFeishu: false,
      }),
    };
    const controller = new PreMarketInspectionController(
      timezoneService as any,
      preMarketInspectionService as any,
    );
    const logger = controller as any;
    jest.spyOn(logger.logger, 'log').mockImplementation(() => undefined);
    jest.spyOn(logger.logger, 'debug').mockImplementation(() => undefined);
    jest.spyOn(logger.logger, 'error').mockImplementation(() => undefined);

    return {
      timezoneService,
      preMarketInspectionService,
      controller,
      logger: logger.logger,
    };
  };

  it('triggers pre-market inspection at 09:05 on trading days', async () => {
    const morning = new Date('2026-08-25T01:05:00Z'); // 09:05 Beijing
    const { preMarketInspectionService, controller, logger } =
      createHarness(morning);

    await controller.handlePreMarketInspection();

    expect(preMarketInspectionService.runInspection).toHaveBeenCalledWith(
      morning,
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('skips pre-market inspection on non-trading days', async () => {
    const sunday = new Date('2026-08-23T01:05:00Z');
    const { preMarketInspectionService, timezoneService, controller } =
      createHarness(sunday);
    timezoneService.isTradingDay.mockResolvedValue(false);

    await controller.handlePreMarketInspection();

    expect(preMarketInspectionService.runInspection).not.toHaveBeenCalled();
  });

  it('supports manual HTTP trigger for pre-market inspection', async () => {
    const { preMarketInspectionService, controller } = createHarness();
    const report = await controller.triggerPreMarketInspection();

    expect(report.targetDate).toBe('2026-08-25');
    expect(preMarketInspectionService.runInspection).toHaveBeenCalled();
  });

  it('triggers 09:00 ex-dividend check on trading days', async () => {
    const morning = new Date('2026-08-25T01:00:00Z'); // 09:00 Beijing
    const { preMarketInspectionService, controller, logger } =
      createHarness(morning);

    await controller.handlePreMarketDividendCheck();

    expect(preMarketInspectionService.runDividendCheck).toHaveBeenCalledWith(
      morning,
    );
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('skips 09:00 ex-dividend check on non-trading days', async () => {
    const sunday = new Date('2026-08-23T01:00:00Z');
    const { preMarketInspectionService, timezoneService, controller } =
      createHarness(sunday);
    timezoneService.isTradingDay.mockResolvedValue(false);

    await controller.handlePreMarketDividendCheck();

    expect(preMarketInspectionService.runDividendCheck).not.toHaveBeenCalled();
  });

  it('supports manual HTTP trigger for ex-dividend check', async () => {
    const { preMarketInspectionService, controller } = createHarness();
    const report = await controller.triggerDividendCheck();

    expect(report.status).toBe('PASSED');
    expect(preMarketInspectionService.runDividendCheck).toHaveBeenCalled();
  });

  it('P0-1: triggerDividendCheck passes real UTC epoch Date and resolves Beijing date at 23:30 under TZ=UTC', async () => {
    const { TimezoneService } = await import('@app/timezone');
    const realTz = new TimezoneService();
    const bj2330 = new Date('2026-08-25T15:30:00.000Z'); // 23:30:00+08:00
    jest.spyOn(realTz, 'getCurrentBeijingTime').mockReturnValue(bj2330);
    const { controller, preMarketInspectionService } = createHarness(bj2330);
    (controller as any).timezoneService = realTz;

    await controller.triggerDividendCheck();

    expect(preMarketInspectionService.runDividendCheck).toHaveBeenCalledWith(
      bj2330,
    );
    expect(realTz.formatDate(bj2330)).toBe('2026-08-25');
  });
});
