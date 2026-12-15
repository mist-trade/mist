import {
  ASIA_SHANGHAI_TIMEZONE,
  CRON_PRE_MARKET_PIPELINE_0900,
} from '@app/timezone';
import { PreMarketInspectionController } from './pre-market-inspection.controller';

describe('PreMarketInspectionController scheduling (09:00 serial pipeline)', () => {
  const createHarness = (
    currentBeijingTime = new Date('2026-08-25T01:00:00.000Z'),
  ) => {
    const timezoneService = {
      getCurrentBeijingTime: jest.fn(() => currentBeijingTime),
      isTradingDay: jest.fn().mockResolvedValue(true),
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
    const postMarketReconcileService = {
      reconcilePreviousTradingDayGapsIfNeeded: jest.fn().mockResolvedValue({
        previousTradingDay: '20260824',
        gapsFound: 0,
        errors: [],
      }),
    };
    const controller = new PreMarketInspectionController(
      timezoneService as any,
      preMarketInspectionService as any,
      postMarketReconcileService as any,
    );
    const logger = (controller as any).logger;
    jest.spyOn(logger, 'log').mockImplementation(() => undefined);
    jest.spyOn(logger, 'debug').mockImplementation(() => undefined);
    jest.spyOn(logger, 'error').mockImplementation(() => undefined);

    return {
      timezoneService,
      preMarketInspectionService,
      postMarketReconcileService,
      controller,
      logger,
    };
  };

  it('registers only a single 09:00 @Cron decorator (09:05 removed)', () => {
    const proto = PreMarketInspectionController.prototype;
    const cronMethods = Object.getOwnPropertyNames(proto).filter(
      (name) =>
        name !== 'constructor' &&
        Reflect.getMetadata('SCHEDULE_CRON_OPTIONS', (proto as any)[name]) !==
          undefined,
    );
    expect(cronMethods).toEqual(['handlePreMarketPipeline']);
    expect(
      Reflect.getMetadata(
        'SCHEDULE_CRON_OPTIONS',
        proto.handlePreMarketPipeline,
      ),
    ).toEqual(
      expect.objectContaining({
        name: 'schedule-pre-market-pipeline-0900',
        timeZone: ASIA_SHANGHAI_TIMEZONE,
      }),
    );
    expect(CRON_PRE_MARKET_PIPELINE_0900).toBe('0 0 9 * * 1-5');
  });

  it('executes 09:00 pipeline strictly serially: dividend -> gap fallback -> 6-dim inspection', async () => {
    const morning = new Date('2026-08-25T01:00:00.000Z');
    const {
      preMarketInspectionService,
      postMarketReconcileService,
      controller,
    } = createHarness(morning);

    const events: string[] = [];
    preMarketInspectionService.runDividendCheck.mockImplementation(async () => {
      events.push('step1:dividend:start');
      await new Promise((r) => setTimeout(r, 15));
      events.push('step1:dividend:end');
      return {
        targetDate: '2026-08-25',
        previousTradingDay: '2026-08-24',
        status: 'PASSED',
        checkedCount: 3,
        refreshed: [],
        skipped: [],
        failed: [],
        sentToFeishu: false,
      };
    });
    postMarketReconcileService.reconcilePreviousTradingDayGapsIfNeeded.mockImplementation(
      async () => {
        events.push('step2:fallback:start');
        await new Promise((r) => setTimeout(r, 15));
        events.push('step2:fallback:end');
        return { previousTradingDay: '20260824', gapsFound: 0, errors: [] };
      },
    );
    preMarketInspectionService.runInspection.mockImplementation(async () => {
      events.push('step3:inspection:start');
      events.push('step3:inspection:end');
      return {
        targetDate: '2026-08-25',
        overallStatus: 'PASSED',
        dimensions: {},
        sentToFeishu: true,
      };
    });

    await controller.handlePreMarketPipeline();

    expect(events).toEqual([
      'step1:dividend:start',
      'step1:dividend:end',
      'step2:fallback:start',
      'step2:fallback:end',
      'step3:inspection:start',
      'step3:inspection:end',
    ]);
  });

  it('skips 09:00 pipeline on non-trading days', async () => {
    const {
      preMarketInspectionService,
      postMarketReconcileService,
      timezoneService,
      controller,
    } = createHarness();
    timezoneService.isTradingDay.mockResolvedValue(false);

    await controller.handlePreMarketPipeline();

    expect(preMarketInspectionService.runDividendCheck).not.toHaveBeenCalled();
    expect(
      postMarketReconcileService.reconcilePreviousTradingDayGapsIfNeeded,
    ).not.toHaveBeenCalled();
    expect(preMarketInspectionService.runInspection).not.toHaveBeenCalled();
  });

  it('preserves manual HTTP triggers /dividend-check and /pre-market-inspection', async () => {
    const { preMarketInspectionService, controller } = createHarness();
    await controller.triggerDividendCheck();
    await controller.triggerPreMarketInspection();
    expect(preMarketInspectionService.runDividendCheck).toHaveBeenCalledTimes(
      1,
    );
    expect(preMarketInspectionService.runInspection).toHaveBeenCalledTimes(1);
  });
});
