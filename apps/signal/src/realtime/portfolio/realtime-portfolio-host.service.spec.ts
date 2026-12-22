import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { resolveRealtimeStrategyMode, signalEnvSchema } from '@app/config';
import {
  buildPortfolioAlertDedupeKeyV2,
  CANDLE_FINALIZED_JOB_NAME,
  closedCandleKey,
  decodePortfolioAlertPayloadV1,
  PORTFOLIO_SIGNAL_TYPE_BUY_FILL,
  PORTFOLIO_SIGNAL_TYPE_BUY_INTENT,
  PORTFOLIO_SIGNAL_TYPE_RISK_EXIT,
  PORTFOLIO_SIGNAL_TYPE_SELL_FILL,
} from '@app/contracts';
import type { StrategyBar } from '@app/market-data';
import type { ContextBlackboardEvaluator } from '@app/portfolio-engine';
import { DataSource, K, Period, StrategySignalKind } from '@app/shared-data';
import { ExternalFactorPluginLoader } from '@app/strategy';
import { HealthStateService } from '../../health/health-state.service';
import type { SignalRegistryDefinition } from '../../signal-registry.types';
import { SignalRuntimeMutex } from '../../signal-runtime-mutex.service';
import { LiveStrategyPersistenceService } from '../live-strategy-persistence.service';
import { CandleFinalizedJobProcessor } from '../candle-finalized-job.processor';
import { signalPortfolioProvidersForMode } from '../signal-realtime.module';
import {
  PortfolioHydrationService,
  resolveActiveFromWindow,
} from './portfolio-hydration.service';
import { RealtimePortfolioHostService } from './realtime-portfolio-host.service';
import type {
  RealtimePortfolioDecisionOutput,
  RealtimePortfolioDecisionSink,
  RealtimePortfolioFlushOutput,
} from './realtime-portfolio-host.types';
import { SIGNAL_CLOCK, type SignalClock } from './signal-clock';
import {
  createInMemorySignalDb,
  discardedTriggerPayload,
  makeKEntity,
  makeMinuteBarWithSecurityId,
  makeMockKRepo,
  makeMockSecurityRepo,
  makeMockVirtualFillRepo,
  makeRegistrySnapshot,
  makeRuleDefinition,
  sealedTriggerPayload,
} from './__fixtures__/portfolio-host-test-helpers';

describe('Stage 3 S3-A2 RealtimePortfolioHostService', () => {
  const prevStrategyMode = process.env.REALTIME_STRATEGY_MODE;

  beforeEach(() => {
    ExternalFactorPluginLoader.setDisabled(true);
    delete process.env.REALTIME_STRATEGY_MODE;
  });

  afterEach(() => {
    jest.useRealTimers();
    ExternalFactorPluginLoader.resetConfiguration();
    if (prevStrategyMode === undefined) {
      delete process.env.REALTIME_STRATEGY_MODE;
    } else {
      process.env.REALTIME_STRATEGY_MODE = prevStrategyMode;
    }
  });

  /* ─── 0. 配置校验（signalEnvSchema + resolveRealtimeStrategyMode） ─── */
  describe('Config schema & mode resolver', () => {
    it('validates REALTIME_STRATEGY_MODE & REALTIME_PORTFOLIO_* defaults and rejects invalid mode', () => {
      const { error, value } = signalEnvSchema.validate({
        mysql_server_host: 'localhost',
        mysql_server_username: 'root',
        mysql_server_password: 'secret',
        mysql_server_database: 'mist',
      });
      expect(error).toBeUndefined();
      expect(value.REALTIME_STRATEGY_MODE).toBe('off');
      expect(value.REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN).toBe(1_000_000);
      expect(value.REALTIME_PORTFOLIO_HYDRATION_LOOKBACK_DAYS).toBe(30);
      expect(value.REALTIME_PORTFOLIO_FLUSH_GRACE_MS).toBe(3_000);
      expect(value.REALTIME_PORTFOLIO_T0_SECURITY_CODES).toBe('');

      expect(resolveRealtimeStrategyMode(undefined)).toBe('off');
      expect(resolveRealtimeStrategyMode('SHADOW')).toBe('shadow');
      expect(resolveRealtimeStrategyMode('on')).toBe('on');
      expect(() => resolveRealtimeStrategyMode('invalid')).toThrow(
        'Unsupported REALTIME_STRATEGY_MODE',
      );
    });

    it('parses comma-separated REALTIME_PORTFOLIO_T0_SECURITY_CODES, defaults to empty, and fails fast on invalid codes', async () => {
      const health = new HealthStateService();
      const mutex = new SignalRuntimeMutex();
      const securityRepo = makeMockSecurityRepo([
        { id: 101, code: '518880.SH', name: 'GoldETF' },
        { id: 102, code: '600000.SH', name: 'BankA' },
      ]);

      const configuredHost = new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'shadow',
          REALTIME_PORTFOLIO_T0_SECURITY_CODES:
            ' 518880.sh , 159985.SZ , , 511990.sh , 518880.SH ',
        }),
        mutex,
        health,
        securityRepo as never,
      );
      const runtime = await configuredHost.assembleFromRegistry(
        makeRegistrySnapshot([
          makeRuleDefinition({
            definitionId: 90,
            versionId: 1,
            universe: [
              { id: 101, code: '518880.SH' },
              { id: 102, code: '600000.SH' },
            ],
            periods: [Period.FIVE_MIN],
            closeGt: 10,
          }),
        ]),
      );
      expect(runtime).not.toBeNull();
      const ledger = (
        runtime as unknown as {
          engine: {
            ledger: { isT0Security(code: string): boolean };
          };
        }
      ).engine.ledger;
      expect(ledger.isT0Security('518880.SH')).toBe(true);
      expect(ledger.isT0Security('159985.SZ')).toBe(true);
      expect(ledger.isT0Security('511990.SH')).toBe(true);
      expect(ledger.isT0Security('600000.SH')).toBe(false);

      const defaultHost = new RealtimePortfolioHostService(
        new ConfigService({ REALTIME_STRATEGY_MODE: 'shadow' }),
        mutex,
        health,
        securityRepo as never,
      );
      const defaultRuntime = await defaultHost.assembleFromRegistry(
        makeRegistrySnapshot([
          makeRuleDefinition({
            definitionId: 92,
            versionId: 1,
            universe: [{ id: 101, code: '518880.SH' }],
            periods: [Period.FIVE_MIN],
            closeGt: 10,
          }),
        ]),
      );
      const defaultLedger = (
        defaultRuntime as unknown as {
          engine: {
            ledger: { isT0Security(code: string): boolean };
          };
        }
      ).engine.ledger;
      expect(defaultLedger.isT0Security('518880.SH')).toBe(false);

      expect(
        () =>
          new RealtimePortfolioHostService(
            new ConfigService({
              REALTIME_STRATEGY_MODE: 'shadow',
              REALTIME_PORTFOLIO_T0_SECURITY_CODES: '518880',
            }),
            mutex,
            health,
            securityRepo as never,
          ),
      ).toThrow('Invalid REALTIME_PORTFOLIO_T0_SECURITY_CODES');

      expect(
        () =>
          new RealtimePortfolioHostService(
            new ConfigService({
              REALTIME_STRATEGY_MODE: 'shadow',
              REALTIME_PORTFOLIO_T0_SECURITY_CODES: '518880.SH,SH159985',
            }),
            mutex,
            health,
            securityRepo as never,
          ),
      ).toThrow('Invalid REALTIME_PORTFOLIO_T0_SECURITY_CODES');
    });
  });

  /* ─── 1. 宿主 1m 触发流与 SecurityIdentityMap 边界翻译测试 ─── */
  describe('1. 1m trigger boundary translation & zero .securityId leakage', () => {
    it('translates numeric securityId -> securityCode for sealed & discarded 1m triggers without leaking .securityId into engine', async () => {
      const clock: SignalClock = {
        now: () => new Date('2026-09-08T09:40:00.000+08:00'),
      };
      const health = new HealthStateService();
      const mutex = new SignalRuntimeMutex();
      const config = new ConfigService({
        REALTIME_STRATEGY_MODE: 'shadow',
        REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 500_000,
        REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
      });

      const securityRepo = makeMockSecurityRepo([
        { id: 101, code: '600000.SH', name: 'BankA' },
        { id: 102, code: '000001.SZ', name: 'BankB' },
      ]);
      const host = new RealtimePortfolioHostService(
        config,
        mutex,
        health,
        securityRepo as never,
        undefined,
        undefined,
        clock,
      );

      const inspectedSliceBars: StrategyBar[] = [];
      const inspectorEvaluator: ContextBlackboardEvaluator = {
        id: 'test.boundary.inspector',
        evaluate(_bb, slice) {
          for (const bar of slice.barsBySecurity.values()) {
            inspectedSliceBars.push(bar);
          }
        },
      };

      const snapshot = makeRegistrySnapshot([
        makeRuleDefinition({
          definitionId: 10,
          versionId: 1,
          universe: [
            { id: 101, code: '600000.SH' },
            { id: 102, code: '000001.SZ' },
          ],
          periods: [Period.FIVE_MIN],
          closeGt: 10.2,
        }),
      ]);

      const runtime = await host.assembleFromRegistry(snapshot, {
        contextEvaluatorsOverride: [inspectorEvaluator],
      });
      expect(runtime).not.toBeNull();
      expect(runtime!.batchFastMode).toBe(false);
      expect(runtime!.enableSkipTickFastPath).toBe(true);

      const ingestSpy = jest.spyOn(runtime!, 'ingestMinuteBar');

      const barsByKey = new Map<string, StrategyBar>();
      for (const [hhmm, close] of [
        ['09:30', 10.0],
        ['09:31', 10.1],
        ['09:32', 10.2],
        ['09:33', 10.3],
        ['09:34', 10.5],
      ] as const) {
        const bar = makeMinuteBarWithSecurityId({
          securityId: 101,
          securityCode: '600000.SH',
          shanghaiIso: `2026-09-08T${hhmm}:00.000+08:00`,
          open: close - 0.05,
          close,
        });
        barsByKey.set(`${bar.securityId}:${bar.timestamp.getTime()}`, bar);
      }

      const marketData = {
        loadRealtimeWindow: jest.fn().mockResolvedValue({ bars: [] }),
        resolveRealtimeObservation: jest.fn(async (trigger) => {
          const bar = barsByKey.get(
            `${trigger.securityId}:${trigger.timestamp.getTime()}`,
          );
          if (!bar) {
            return {
              outcome: 'discarded' as const,
              securityId: trigger.securityId,
              source: trigger.source,
              period: 1 as const,
              timestamp: trigger.timestamp,
            };
          }
          return { outcome: 'sealed' as const, bar };
        }),
      };

      const processor = new CandleFinalizedJobProcessor(
        marketData,
        host,
        () => clock.now(),
        30_000,
        'shadow',
      );

      for (const hhmm of ['09:30', '09:31', '09:32', '09:33', '09:34']) {
        const bar = barsByKey.get(
          `101:${new Date(`2026-09-08T${hhmm}:00.000+08:00`).getTime()}`,
        )!;
        const res = await processor.process(
          CANDLE_FINALIZED_JOB_NAME,
          sealedTriggerPayload(bar),
        );
        expect(res.outcome).toBe('completed');
      }
      expect(runtime!.getRuntimeStats().pendingBucketCount).toBe(1);

      const discardedRes = await processor.process(
        CANDLE_FINALIZED_JOB_NAME,
        discardedTriggerPayload(102, '2026-09-08T09:34:00.000+08:00'),
      );
      expect(discardedRes.outcome).toBe('completed');
      expect(runtime!.getRuntimeStats().pendingBucketCount).toBe(0);
      expect(runtime!.getRuntimeStats().stepCount).toBe(1);

      expect(ingestSpy).toHaveBeenCalledTimes(6);
      for (const [minuteEv] of ingestSpy.mock.calls) {
        expect(['600000.SH', '000001.SZ']).toContain(minuteEv.securityCode);
        expect(
          Object.prototype.hasOwnProperty.call(minuteEv, 'securityId'),
        ).toBe(false);
        expect(
          Object.prototype.hasOwnProperty.call(minuteEv.bar, 'securityId'),
        ).toBe(false);
      }

      expect(inspectedSliceBars).toHaveLength(1);
      expect(inspectedSliceBars[0].securityCode).toBe('600000.SH');
      expect(
        Object.prototype.hasOwnProperty.call(
          inspectedSliceBars[0],
          'securityId',
        ),
      ).toBe(false);
    });

    it('wires externalContextRequirements into externalContextTargets/contextSecurityCodes and forwards onPrewarmBar to external [4] exit plugin', async () => {
      const prewarmCalls: Array<{
        readonly strategyId: string;
        readonly securityCode: string;
        readonly period: number;
      }> = [];
      const extCtxEvalSpy = jest.fn();
      const ctxSpy = jest
        .spyOn(ExternalFactorPluginLoader, 'createPortfolioContextEvaluators')
        .mockReturnValue([
          {
            id: 'test.mock.ext_ctx',
            evaluate: extCtxEvalSpy,
          },
        ]);
      const exitSpy = jest
        .spyOn(ExternalFactorPluginLoader, 'createPortfolioExitPlugin')
        .mockReturnValue({
          id: 'test.mock.ext_exit',
          onPrewarmBar(strategyId, securityCode, _bar, period) {
            prewarmCalls.push({ strategyId, securityCode, period });
          },
          evaluateExit() {
            return {};
          },
        });

      try {
        const host = new RealtimePortfolioHostService(
          new ConfigService({
            REALTIME_STRATEGY_MODE: 'shadow',
            REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
          }),
          new SignalRuntimeMutex(),
          new HealthStateService(),
          makeMockSecurityRepo([
            { id: 101, code: '600000.SH' },
            { id: 300, code: '000300.SH' },
          ]) as never,
        );

        const snapshot = makeRegistrySnapshot([
          makeRuleDefinition({
            definitionId: 15,
            versionId: 1,
            universe: [{ id: 101, code: '600000.SH' }],
            periods: [Period.FIVE_MIN],
            closeGt: 10.0,
            externalContextRequirements: [
              {
                securityCode: '000300.SH',
                securityId: 300,
                period: 1440,
                minBars: 60,
              },
            ],
          }),
        ]);

        const runtime = await host.assembleFromRegistry(snapshot);
        expect(runtime).not.toBeNull();
        expect(runtime!.tradableSecurityCodes).toEqual(['600000.SH']);
        expect(runtime!.contextSecurityCodes).toEqual(['000300.SH']);
        expect(
          host
            .getHydrationStreamSpecs()
            .some(
              (spec) =>
                spec.securityCode === '000300.SH' && spec.period === 1440,
            ),
        ).toBe(true);

        const prewarmBar: StrategyBar = {
          securityCode: '600000.SH',
          source: 'tdx',
          period: 5,
          timestamp: new Date('2026-09-04T09:35:00.000+08:00'),
          open: 10,
          high: 10.1,
          low: 9.9,
          close: 10.05,
          volume: '1000',
          amount: '10050',
          type: 'complete',
        };
        await host.hydrateRuntime({
          historicalEvents: [
            {
              securityCode: '600000.SH',
              period: 5,
              bar: prewarmBar,
              barTimestampMs: prewarmBar.timestamp.getTime(),
              effectiveMs: prewarmBar.timestamp.getTime(),
              status: 'closed',
            },
          ],
          activeFromEffectiveMs: new Date(
            '2026-09-07T00:00:00.000+08:00',
          ).getTime(),
        });

        expect(prewarmCalls).toHaveLength(1);
        expect(prewarmCalls[0]).toEqual({
          strategyId: 'def-15-v1-p5',
          securityCode: '600000.SH',
          period: 5,
        });
      } finally {
        ctxSpy.mockRestore();
        exitSpy.mockRestore();
      }
    });
  });

  /* ─── 3. 跨标的横截面超时 flushUpTo 定时器与清理测试 ─── */
  describe('3. Cross-section timeout flushUpTo guard & onModuleDestroy timer cleanup', () => {
    it('automatically flushes incomplete cross-section inside SignalRuntimeMutex after REALTIME_PORTFOLIO_FLUSH_GRACE_MS and cleans up on destroy', async () => {
      jest.useFakeTimers();

      const clock: SignalClock = {
        now: () => new Date('2026-09-08T09:40:00.000+08:00'),
      };
      const mutex = new SignalRuntimeMutex();
      const mutexSpy = jest.spyOn(mutex, 'run');
      const health = new HealthStateService();
      const config = new ConfigService({
        REALTIME_STRATEGY_MODE: 'shadow',
        REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 200_000,
        REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 3_000,
      });

      const host = new RealtimePortfolioHostService(
        config,
        mutex,
        health,
        makeMockSecurityRepo([
          { id: 101, code: '600000.SH' },
          { id: 102, code: '000001.SZ' },
        ]) as never,
        undefined,
        undefined,
        clock,
      );

      const snapshot = makeRegistrySnapshot([
        makeRuleDefinition({
          definitionId: 30,
          versionId: 1,
          universe: [
            { id: 101, code: '600000.SH' },
            { id: 102, code: '000001.SZ' },
          ],
          periods: [Period.FIVE_MIN],
          closeGt: 10.0,
        }),
      ]);
      const runtime = await host.assembleFromRegistry(snapshot);
      expect(runtime).not.toBeNull();
      const flushSpy = jest.spyOn(runtime!, 'flushUpTo');

      for (const hhmm of ['09:30', '09:31', '09:32', '09:33', '09:34']) {
        const bar = makeMinuteBarWithSecurityId({
          securityId: 101,
          securityCode: '600000.SH',
          shanghaiIso: `2026-09-08T${hhmm}:00.000+08:00`,
          open: 10.4,
          close: 10.5,
        });
        await host.onMinuteCandleTrigger({
          trigger: {
            securityId: 101,
            source: 'tdx',
            period: 1,
            timestamp: bar.timestamp,
            outcome: 'sealed',
          },
          sealedBar: bar,
        });
      }

      expect(runtime!.getRuntimeStats().pendingBucketCount).toBe(1);
      expect(runtime!.getRuntimeStats().stepCount).toBe(0);
      expect(jest.getTimerCount()).toBe(1);

      await jest.advanceTimersByTimeAsync(2_999);
      expect(flushSpy).not.toHaveBeenCalled();
      expect(runtime!.getRuntimeStats().pendingBucketCount).toBe(1);

      await jest.advanceTimersByTimeAsync(1);
      expect(mutexSpy).toHaveBeenCalledTimes(1);
      expect(flushSpy).toHaveBeenCalledTimes(1);
      expect(flushSpy).toHaveBeenCalledWith(
        new Date('2026-09-08T09:35:00.000+08:00').getTime(),
      );
      expect(runtime!.getRuntimeStats().pendingBucketCount).toBe(0);
      expect(runtime!.getRuntimeStats().stepCount).toBe(1);

      for (const hhmm of ['09:35', '09:36', '09:37', '09:38', '09:39']) {
        const bar = makeMinuteBarWithSecurityId({
          securityId: 101,
          securityCode: '600000.SH',
          shanghaiIso: `2026-09-08T${hhmm}:00.000+08:00`,
          open: 10.5,
          close: 10.6,
        });
        await host.onMinuteCandleTrigger({
          trigger: {
            securityId: 101,
            source: 'tdx',
            period: 1,
            timestamp: bar.timestamp,
            outcome: 'sealed',
          },
          sealedBar: bar,
        });
      }
      expect(runtime!.getRuntimeStats().pendingBucketCount).toBe(1);
      expect(jest.getTimerCount()).toBe(1);

      host.onModuleDestroy();
      expect(jest.getTimerCount()).toBe(0);

      await jest.advanceTimersByTimeAsync(10_000);
      expect(flushSpy).toHaveBeenCalledTimes(1);
    });

    it('disables automatic timer when REALTIME_PORTFOLIO_FLUSH_GRACE_MS=0 for deterministic replay', async () => {
      jest.useFakeTimers();

      const host = new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'shadow',
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        }),
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([
          { id: 101, code: '600000.SH' },
          { id: 102, code: '000001.SZ' },
        ]) as never,
      );

      await host.assembleFromRegistry(
        makeRegistrySnapshot([
          makeRuleDefinition({
            definitionId: 31,
            versionId: 1,
            universe: [
              { id: 101, code: '600000.SH' },
              { id: 102, code: '000001.SZ' },
            ],
            periods: [Period.FIVE_MIN],
            closeGt: 10.0,
          }),
        ]),
      );

      for (const hhmm of ['09:30', '09:31', '09:32', '09:33', '09:34']) {
        const bar = makeMinuteBarWithSecurityId({
          securityId: 101,
          securityCode: '600000.SH',
          shanghaiIso: `2026-09-08T${hhmm}:00.000+08:00`,
          open: 10.4,
          close: 10.5,
        });
        await host.onMinuteCandleTrigger({
          trigger: {
            securityId: 101,
            source: 'tdx',
            period: 1,
            timestamp: bar.timestamp,
            outcome: 'sealed',
          },
          sealedBar: bar,
        });
      }

      expect(jest.getTimerCount()).toBe(0);
      expect(host.getStats()!.pendingBucketCount).toBe(1);

      const flushed = await host.flushUpTo(
        new Date('2026-09-08T09:35:00.000+08:00').getTime(),
      );
      expect(flushed?.flushedBucketCount).toBe(1);
      expect(host.getStats()!.pendingBucketCount).toBe(0);
    });
  });

  /* ─── 4. REALTIME_STRATEGY_MODE 三模式 (off / shadow / on) 隔离测试 ─── */
  describe('4. REALTIME_STRATEGY_MODE (off / shadow / on) isolation', () => {
    it('off mode omits portfolio providers, does not initialize runtime, and keeps health.portfolio undefined', async () => {
      expect(signalPortfolioProvidersForMode('off')).toEqual([]);
      expect(signalPortfolioProvidersForMode('shadow')).toHaveLength(2);
      expect(signalPortfolioProvidersForMode('on')).toHaveLength(2);

      const health = new HealthStateService();
      expect(health.snapshot().portfolio).toBeUndefined();

      const host = new RealtimePortfolioHostService(
        new ConfigService({ REALTIME_STRATEGY_MODE: 'off' }),
        new SignalRuntimeMutex(),
        health,
      );
      const runtime = await host.assembleFromRegistry(
        makeRegistrySnapshot([
          makeRuleDefinition({
            definitionId: 40,
            versionId: 1,
            universe: [{ id: 101, code: '600000.SH' }],
            periods: [Period.ONE_MIN],
            closeGt: 10,
          }),
        ]),
      );
      expect(runtime).toBeNull();
      expect(host.getRuntime()).toBeNull();
      expect(health.snapshot().portfolio).toBeUndefined();
    });

    it('shadow mode runs RealtimePortfolioRuntime with portfolio_shadow_step audit log and 0 DB writes / 0 alert dispatches', async () => {
      process.env.REALTIME_STRATEGY_MODE = 'shadow';
      const clock: SignalClock = {
        now: () => new Date('2026-09-08T09:35:00.000+08:00'),
      };
      const health = new HealthStateService();
      const decisionSink = { onDecision: jest.fn() };
      const host = new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'shadow',
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        }),
        new SignalRuntimeMutex(),
        health,
        makeMockSecurityRepo([{ id: 101, code: '600000.SH' }]) as never,
        undefined,
        undefined,
        clock,
        decisionSink,
      );

      const auditLogSpy = jest
        .spyOn(
          (host as unknown as { logger: { log: jest.Mock } }).logger,
          'log',
        )
        .mockImplementation(() => undefined);

      const def = makeRuleDefinition({
        definitionId: 41,
        versionId: 1,
        universe: [{ id: 101, code: '600000.SH' }],
        periods: [Period.ONE_MIN],
        closeGt: 10.0,
      });
      await host.assembleFromRegistry(makeRegistrySnapshot([def]));

      const bar = makeMinuteBarWithSecurityId({
        securityId: 101,
        securityCode: '600000.SH',
        shanghaiIso: '2026-09-08T09:30:00.000+08:00',
        open: 10.4,
        close: 10.5,
      });
      const marketData = {
        resolveRealtimeObservation: jest
          .fn()
          .mockResolvedValue({ outcome: 'sealed', bar }),
      };
      const persistence = {
        persist: jest.fn(),
        publishGroupedDeliveries: jest.fn(),
      };

      const processor = new CandleFinalizedJobProcessor(
        marketData,
        host,
        () => clock.now(),
        30_000,
        'shadow',
        persistence,
      );

      const result = await processor.process(
        CANDLE_FINALIZED_JOB_NAME,
        sealedTriggerPayload(bar),
      );

      expect(result.outcome).toBe('completed');
      expect(result.candidates).toEqual([]);
      expect(persistence.persist).not.toHaveBeenCalled();
      expect(persistence.publishGroupedDeliveries).not.toHaveBeenCalled();
      expect(decisionSink.onDecision).not.toHaveBeenCalled();
      expect(host.getStats()!.stepCount).toBe(1);
      expect(health.snapshot().portfolio).toMatchObject({
        mode: 'shadow',
        stepCount: 1,
      });
      expect(auditLogSpy).toHaveBeenCalledWith(
        expect.objectContaining({
          code: 'portfolio_shadow_step',
          mode: 'shadow',
          securityCode: '600000.SH',
          stepCount: 1,
        }),
        expect.any(String),
      );
    });

    it('on mode drives RealtimePortfolioRuntime and routes portfolio-approved decisions cleanly to persistence and sink', async () => {
      process.env.REALTIME_STRATEGY_MODE = 'on';
      const clock: SignalClock = {
        now: () => new Date('2026-09-08T09:35:00.000+08:00'),
      };
      const sinkOutputs: Array<
        RealtimePortfolioDecisionOutput | RealtimePortfolioFlushOutput
      > = [];
      const decisionSink: RealtimePortfolioDecisionSink = {
        onDecision: (output) => {
          sinkOutputs.push(output);
        },
      };

      const health = new HealthStateService();
      const host = new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'on',
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        }),
        new SignalRuntimeMutex(),
        health,
        makeMockSecurityRepo([{ id: 101, code: '600000.SH' }]) as never,
        undefined,
        undefined,
        clock,
        decisionSink,
      );

      const def = makeRuleDefinition({
        definitionId: 42,
        versionId: 2,
        universe: [{ id: 101, code: '600000.SH' }],
        periods: [Period.ONE_MIN],
        closeGt: 10.0,
      });
      await host.assembleFromRegistry(makeRegistrySnapshot([def]));

      const bar = makeMinuteBarWithSecurityId({
        securityId: 101,
        securityCode: '600000.SH',
        shanghaiIso: '2026-09-08T09:30:00.000+08:00',
        open: 10.4,
        close: 10.5,
      });
      const marketData = {
        resolveRealtimeObservation: jest
          .fn()
          .mockResolvedValue({ outcome: 'sealed', bar }),
      };
      const persistence = {
        persist: jest.fn(async (candidate) => ({
          outcome: 'created' as const,
          alertEventId: 601,
          candidate,
        })),
        publishGroupedDeliveries: jest.fn().mockResolvedValue(undefined),
      };

      const processor = new CandleFinalizedJobProcessor(
        marketData,
        host,
        () => clock.now(),
        30_000,
        'on',
        persistence,
      );

      const result = await processor.process(
        CANDLE_FINALIZED_JOB_NAME,
        sealedTriggerPayload(bar),
      );

      expect(result.outcome).toBe('completed');
      expect(result.candidates).toHaveLength(1);
      expect(result.candidates[0]).toMatchObject({
        definitionId: 42,
        versionId: 2,
        securityId: 101,
        signalKind: 'entry',
      });
      expect(persistence.persist).toHaveBeenCalledTimes(1);
      expect(persistence.publishGroupedDeliveries).toHaveBeenCalledTimes(1);
      expect(sinkOutputs).toHaveLength(1);
      expect(sinkOutputs[0].mode).toBe('on');
      expect(health.snapshot().portfolio).toMatchObject({
        mode: 'on',
        stepCount: 1,
      });
      expect(processor.diagnostics().lastOutcome).toBe('evaluated_matched');
    });
  });

  /* ─── 6. 注入式 SignalClock 确定性测试 ─── */
  describe('6. Injectable SignalClock determinism', () => {
    it('strictly derives trading day, Redis key, activeFromEffectiveMs, and health timestamps from injected SignalClock instead of host wall clock', async () => {
      const fixedNow = new Date('2025-03-11T10:05:00.000+08:00');
      const customClock: SignalClock = { now: () => fixedNow };

      const redisKeysQueried: string[] = [];
      const vfeFilterCalls: Array<Record<string, unknown>> = [];

      const moduleRef = await Test.createTestingModule({
        providers: [
          {
            provide: ConfigService,
            useValue: new ConfigService({
              REALTIME_STRATEGY_MODE: 'shadow',
              REALTIME_PORTFOLIO_HYDRATION_LOOKBACK_DAYS: 3,
              REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
            }),
          },
          { provide: SIGNAL_CLOCK, useValue: customClock },
          SignalRuntimeMutex,
          HealthStateService,
          {
            provide: 'SecurityRepository',
            useValue: makeMockSecurityRepo([
              { id: 201, code: '510300.SH', name: 'ETF300' },
            ]),
          },
          {
            provide: 'KRepository',
            useValue: makeMockKRepo([]),
          },
          {
            provide: 'VirtualFillEventEntityRepository',
            useValue: makeMockVirtualFillRepo([], vfeFilterCalls),
          },
          {
            provide: 'SignalRealtimeRedisService',
            useValue: {
              client: {
                hgetall: jest.fn(async (key: string) => {
                  redisKeysQueried.push(key);
                  return {};
                }),
              },
            },
          },
          {
            provide: RealtimePortfolioHostService,
            inject: [
              ConfigService,
              SignalRuntimeMutex,
              HealthStateService,
              'SecurityRepository',
              SIGNAL_CLOCK,
            ],
            useFactory: (
              cfg: ConfigService,
              mutex: SignalRuntimeMutex,
              health: HealthStateService,
              secRepo: unknown,
              clock: SignalClock,
            ) =>
              new RealtimePortfolioHostService(
                cfg,
                mutex,
                health,
                secRepo as never,
                undefined,
                undefined,
                clock,
              ),
          },
          {
            provide: PortfolioHydrationService,
            inject: [
              ConfigService,
              RealtimePortfolioHostService,
              'KRepository',
              'VirtualFillEventEntityRepository',
              'SignalRealtimeRedisService',
              SIGNAL_CLOCK,
            ],
            useFactory: (
              cfg: ConfigService,
              host: RealtimePortfolioHostService,
              kRepo: unknown,
              vfeRepo: unknown,
              redis: unknown,
              clock: SignalClock,
            ) =>
              new PortfolioHydrationService(
                cfg,
                host,
                kRepo as never,
                vfeRepo as never,
                redis as never,
                clock,
              ),
          },
        ],
      }).compile();

      const hydration = moduleRef.get(PortfolioHydrationService);
      const health = moduleRef.get(HealthStateService);

      const snapshot = makeRegistrySnapshot([
        makeRuleDefinition({
          definitionId: 60,
          versionId: 1,
          universe: [{ id: 201, code: '510300.SH' }],
          periods: [Period.DAY],
          closeGt: 3.5,
        }),
      ]);

      const result = await hydration.hydrateOnStartup(snapshot);

      expect(result.tradingDay).toBe('2025-03-11');
      expect(result.activeFromTradingDay).toBe('2025-03-07');
      expect(result.activeFromEffectiveMs).toBe(
        new Date('2025-03-07T00:00:00.000+08:00').getTime(),
      );
      expect(redisKeysQueried).toEqual([
        closedCandleKey('20250311', 'tdx', 201),
      ]);
      expect(vfeFilterCalls).toEqual([
        {
          portfolioId: 'default',
          activeFromTradingDay: '2025-03-07',
          currentTradingDay: '2025-03-11',
        },
      ]);
      expect(health.snapshot().portfolio?.lastHydratedAt).toBe(
        fixedNow.toISOString(),
      );

      const weekendWindow = resolveActiveFromWindow(
        new Date('2025-03-08T12:00:00.000+08:00'),
        2,
        [],
        [],
      );
      expect(weekendWindow.activeFromTradingDay).toBe('2025-03-06');

      await moduleRef.close();
    });
  });

  /* ─── 7. S3-C 组合结构化告警落库、确定性幂等键与防重复派发 ─── */
  describe('7. S3-C structured PortfolioAlertPayloadV1 persistence, deterministic dedupe_key, and restart dedup', () => {
    it('persists BUY_INTENT, BUY_FILL, RISK_EXIT, and SELL_FILL with PortfolioAlertPayloadV1 & deterministic dedupe_key and skips deliver.fanout on ER_DUP_ENTRY', async () => {
      const db = createInMemorySignalDb();
      const publishGroup = jest.fn().mockResolvedValue(undefined);
      const persistence = new LiveStrategyPersistenceService(
        db.dataSource as never,
        { publishGroup },
      );

      let now = new Date('2026-09-08T09:45:00.000+08:00');
      const clock: SignalClock = { now: () => new Date(now.getTime()) };
      const host = new RealtimePortfolioHostService(
        new ConfigService({
          REALTIME_STRATEGY_MODE: 'on',
          REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 200_000,
          REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
        }),
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([
          { id: 101, code: '600000.SH', name: 'BankA' },
        ]) as never,
        undefined,
        persistence,
        clock,
      );

      const flow = {
        id: 'ext_price_defense',
        name: 'open_price_defense',
        type: 'EXTRACTOR' as const,
        pluginId: 'plugin.exit.price-defense',
        params: { stopLossRatio: -0.05 },
        exportAttributeKey: 'test.priceDefenseMeta',
        next: {
          id: 'guard_buy',
          name: 'buy_guard',
          type: 'GUARD' as const,
          pluginId: 'plugin.legacy.rule-dsl',
          params: {
            rule: { field: 'k.close', operator: 'gt', value: 10.4 },
            signalKind: 'entry',
          },
          requiredAction: 'BUY' as const,
          onPass: {
            id: 'term_buy',
            type: 'TERMINAL' as const,
            action: 'BUY' as const,
            signalTag: 'TEST_BUY',
            reason: 'rule_buy_matched',
          },
          onFail: {
            id: 'term_abort',
            type: 'TERMINAL' as const,
            action: 'ABORT' as const,
            reason: 'no_signal',
          },
        },
      };

      const def: SignalRegistryDefinition = Object.freeze({
        definitionId: 77,
        versionId: 3,
        signalKind: StrategySignalKind.ENTRY,
        targetUniverse: Object.freeze(['600000.SH']),
        securityIds: new Set([101]),
        periods: Object.freeze([Period.FIVE_MIN]),
        sources: Object.freeze([DataSource.TDX]),
        executionPlan: Object.freeze({
          kind: 'decision_flow' as const,
          flow,
          signalKind: StrategySignalKind.ENTRY,
          requiredBarCount: 1,
          contextRequirements: Object.freeze({}),
          sourceKind: 'decision_flow' as const,
        }),
        ruleSnapshot: Object.freeze({ kind: 's3c_test' }),
      });

      await host.assembleFromRegistry(makeRegistrySnapshot([def]));

      const feed5mSlot = async (
        day: string,
        minutes: readonly string[],
        open: number,
        close: number,
      ) => {
        for (let i = 0; i < minutes.length; i += 1) {
          const hhmm = minutes[i];
          const barOpen = i === 0 ? open : close;
          const bar = makeMinuteBarWithSecurityId({
            securityId: 101,
            securityCode: '600000.SH',
            shanghaiIso: `${day}T${hhmm}:00.000+08:00`,
            open: barOpen,
            close,
          });
          now = new Date(bar.timestamp.getTime() + 60_000);
          const output = await host.onMinuteCandleTrigger({
            trigger: {
              securityId: 101,
              source: 'tdx',
              period: 1,
              timestamp: bar.timestamp,
              outcome: 'sealed',
            },
            sealedBar: bar,
          });
          if (output && output.candidates.length > 0) {
            const results = await persistence.persistBatch(output.candidates);
            const created = results.filter((r) => r.alertEventId !== null);
            if (created.length > 0) {
              await persistence.publishGroupedDeliveries(created);
            }
          }
        }
      };

      await feed5mSlot(
        '2026-09-08',
        ['09:30', '09:31', '09:32', '09:33', '09:34'],
        10.45,
        10.5,
      );
      await feed5mSlot(
        '2026-09-08',
        ['09:35', '09:36', '09:37', '09:38', '09:39'],
        10.2,
        10.2,
      );
      await feed5mSlot(
        '2026-09-08',
        ['14:55', '14:56', '14:57', '14:58', '14:59'],
        10.2,
        10.2,
      );

      await feed5mSlot(
        '2026-09-09',
        ['09:30', '09:31', '09:32', '09:33', '09:34'],
        9.6,
        9.5,
      );
      await feed5mSlot(
        '2026-09-09',
        ['09:35', '09:36', '09:37', '09:38', '09:39'],
        9.45,
        9.6,
      );

      expect(db.signals.map((s) => s.signalType)).toEqual([
        PORTFOLIO_SIGNAL_TYPE_BUY_INTENT,
        PORTFOLIO_SIGNAL_TYPE_BUY_FILL,
        PORTFOLIO_SIGNAL_TYPE_RISK_EXIT,
        PORTFOLIO_SIGNAL_TYPE_SELL_FILL,
      ]);

      const decodedPayloads = db.signals.map((sig) =>
        decodePortfolioAlertPayloadV1(sig.contextSnapshot?.portfolioAlert),
      );
      expect(decodedPayloads.every((p) => p !== null)).toBe(true);
      expect(decodedPayloads.map((p) => p!.eventCategory)).toEqual([
        'BUY_INTENT',
        'BUY_FILL',
        'RISK_EXIT',
        'SELL_FILL',
      ]);

      const expectedKeys = decodedPayloads.map((p) =>
        buildPortfolioAlertDedupeKeyV2({
          definitionId: 77,
          versionId: 3,
          securityId: 101,
          period: p!.period,
          tickKind: p!.tickKind,
          strategyId: p!.strategyId,
          eventCategory: p!.eventCategory,
          side: p!.fill?.side ?? p!.intent?.side ?? 'SELL',
          effectiveMs: Date.parse(p!.effectiveTime),
          ordinal: 0,
        }),
      );
      expect(db.alerts.map((a) => a.dedupeKey)).toEqual(expectedKeys);

      const buyFillPayload = decodedPayloads[1]!;
      expect(buyFillPayload.portfolioId).toBe('default');
      expect(BigInt(buyFillPayload.fill!.netAmountLi)).toBeLessThan(0n);
      expect(buyFillPayload.accountSnapshot!.positionShares).toBe(
        buyFillPayload.fill!.quantity,
      );
      expect(buyFillPayload.fill!.entryAnchors).toBeDefined();
      expect(buyFillPayload.fill!.entryAnchors).toMatchObject({
        schemaVersion: 1,
        signalAnchorPriceLi: expect.any(String),
        originPluginId: expect.any(String),
      });
      const riskExitPayload = decodedPayloads[2]!;
      expect(riskExitPayload.riskExit?.urgentRiskCut).toBe(true);
      expect(riskExitPayload.riskExit?.lockoutReason).toBe(
        'same_day_exit_lockout',
      );
      const sellFillPayload = decodedPayloads[3]!;
      expect(BigInt(sellFillPayload.fill!.netAmountLi)).toBeGreaterThan(0n);
      expect(sellFillPayload.accountSnapshot!.positionShares).toBe(0);

      const publishCallsBeforeDup = publishGroup.mock.calls.length;
      const duplicateResults = await persistence.persistBatch(
        db.signals.map((sig, idx) => ({
          definitionId: sig.strategyDefinitionId,
          versionId: sig.strategyVersionId,
          securityId: sig.securityId,
          source: 'tdx' as const,
          period: sig.period,
          signalKind: sig.signalKind,
          signalTime: sig.signalTime,
          triggerPrice: Number(sig.contextSnapshot.triggerPrice ?? 10),
          pivotTime: null,
          pivotPrice: null,
          signalType: sig.signalType,
          barType: 'complete' as const,
          decisionTrace: sig.decisionTrace ?? null,
          contextSnapshot: sig.contextSnapshot,
          ruleSnapshot: sig.ruleSnapshot,
          dedupeKey: db.alerts[idx].dedupeKey,
        })),
      );
      expect(
        duplicateResults.every(
          (r) => r.outcome === 'duplicate_skipped' && r.alertEventId === null,
        ),
      ).toBe(true);
      await persistence.publishGroupedDeliveries(duplicateResults);
      expect(publishGroup).toHaveBeenCalledTimes(publishCallsBeforeDup);
    });

    it('never persists signals or dispatches alerts during PortfolioHydrationService startup hydration even in mode=on', async () => {
      const persistence = {
        persist: jest.fn(),
        persistBatch: jest.fn(),
        publishGroupedDeliveries: jest.fn(),
      };
      const decisionSink = { onDecision: jest.fn() };
      const clock: SignalClock = {
        now: () => new Date('2026-09-08T09:37:00.000+08:00'),
      };
      const config = new ConfigService({
        REALTIME_STRATEGY_MODE: 'on',
        REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 100_000,
        REALTIME_PORTFOLIO_HYDRATION_LOOKBACK_DAYS: 2,
        REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
      });
      const host = new RealtimePortfolioHostService(
        config,
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([{ id: 101, code: '600000.SH' }]) as never,
        undefined,
        persistence,
        clock,
        decisionSink,
      );
      const kRows: K[] = [
        makeKEntity({
          id: 1,
          securityId: 101,
          source: DataSource.TDX,
          period: Period.FIVE_MIN,
          shanghaiIso: '2026-09-07T09:35:00.000+08:00',
          open: 10.5,
          close: 10.7,
        }),
        makeKEntity({
          id: 2,
          securityId: 101,
          source: DataSource.TDX,
          period: Period.FIVE_MIN,
          shanghaiIso: '2026-09-07T09:40:00.000+08:00',
          open: 10.8,
          close: 10.85,
        }),
      ];
      const hydration = new PortfolioHydrationService(
        config,
        host,
        makeMockKRepo(kRows) as never,
        makeMockVirtualFillRepo([]) as never,
        { client: { hgetall: jest.fn().mockResolvedValue({}) } } as never,
        clock,
      );

      const result = await hydration.hydrateOnStartup(
        makeRegistrySnapshot([
          makeRuleDefinition({
            definitionId: 88,
            versionId: 1,
            universe: [{ id: 101, code: '600000.SH' }],
            periods: [Period.FIVE_MIN],
            closeGt: 10.5,
          }),
        ]),
      );

      expect(result.hydrated).toBe(true);
      expect(result.summary?.fillCount).toBe(1);
      expect(persistence.persist).not.toHaveBeenCalled();
      expect(persistence.persistBatch).not.toHaveBeenCalled();
      expect(persistence.publishGroupedDeliveries).not.toHaveBeenCalled();
      expect(decisionSink.onDecision).not.toHaveBeenCalled();
    });
  });

  describe('Phase 3: INTERNAL_NETTING mapping, rollback, hot-reload guard & multi-definition manifest', () => {
    it('maps InternalNettingReceipt to dual zero-fee SELL_FILL/BUY_FILL candidates with portfolio-v2 dedupe keys', async () => {
      const { mapStepsToCandidates } = await import('./portfolio-alert-mapper');
      const { SecurityIdentityMap } = await import('@app/market-data');
      const identityMap = new SecurityIdentityMap();
      identityMap.register(101, '510300.SH');

      const effectiveTime = new Date('2026-12-16T07:01:00.000Z');
      const metaBase = {
        definitionId: 7,
        versionId: 2,
        period: 1440,
        universeCodes: ['510300.SH'],
        sources: ['qmt' as const],
        realtimeSources: ['qmt' as const],
        ruleSnapshot: {},
      };
      const strategyMetaById = new Map([
        ['seller-strat', { ...metaBase, strategyId: 'seller-strat' }],
        ['buyer-strat', { ...metaBase, strategyId: 'buyer-strat' }],
      ]);

      const step = {
        effectiveTime,
        tradingDay: '2026-12-16',
        tickKind: 'MARKET_CLOSE_1500' as const,
        fills: [],
        nettingFills: [
          {
            securityCode: '510300.SH',
            sellerStrategyId: 'seller-strat',
            buyerStrategyId: 'buyer-strat',
            shares: 1000,
            referencePriceLi: 4000n,
            notionalLi: 4_000_000n,
            externalFeesLi: 0n,
            effectiveTime,
          },
        ],
        finalIntents: [],
        sellOrders: [],
        buyOrders: [],
        rejections: [],
        deferredSells: [],
        ledgerSnapshot: {
          effectiveTime,
          totalPhysicalCashLi: 100_000_000n,
          availableCashByStrategyLi: new Map(),
          logicalPositions: new Map(),
          physicalPositions: new Map(),
        },
        navPoint: { totalEquityLi: 100_000_000n },
      };

      const mapped = mapStepsToCandidates({
        steps: [step as never],
        captured: {
          alphaSignals: [],
          exitSignals: [],
          barCloseByKey: new Map(),
          sellPlans: [],
          directPlannedBuyKeys: new Set(),
        },
        triggerSource: 'qmt',
        context: {
          mode: 'on',
          executionMode: 'next_bar_open',
          lotSizeBySecurity: new Map(),
          identityMap,
          strategyMetaById,
          lockoutRegistry: null,
          priorDeferredSellKeys: new Set(),
        },
      });

      expect(mapped.candidates).toHaveLength(2);
      const [sellCand, buyCand] = mapped.candidates;
      expect(sellCand.dedupeKey).toMatch(
        /^portfolio-v2:7:2:101:1440:MARKET_CLOSE_1500:seller-strat:SELL_FILL:SELL:/,
      );
      expect(buyCand.dedupeKey).toMatch(
        /^portfolio-v2:7:2:101:1440:MARKET_CLOSE_1500:buyer-strat:BUY_FILL:BUY:/,
      );
      const sellAlert = decodePortfolioAlertPayloadV1(
        sellCand.contextSnapshot?.portfolioAlert,
      );
      const buyAlert = decodePortfolioAlertPayloadV1(
        buyCand.contextSnapshot?.portfolioAlert,
      );
      expect(sellAlert?.fill?.feesLi).toBe('0');
      expect(buyAlert?.fill?.feesLi).toBe('0');
      expect(sellAlert?.fill?.settlementSource).toBe('internal_netting');
      expect(buyAlert?.fill?.settlementSource).toBe('internal_netting');
      expect(
        BigInt(sellAlert!.fill!.netAmountLi) +
          BigInt(buyAlert!.fill!.netAmountLi),
      ).toBe(0n);
    });

    it('rolls back runtime memory and pluginStates when persistBatch throws', async () => {
      const config = new ConfigService({
        REALTIME_STRATEGY_MODE: 'on',
        REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 100_000,
      });
      const host = new RealtimePortfolioHostService(
        config,
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([
          { id: 101, code: '600000.SH', name: '浦发银行' },
        ]) as never,
      );
      await host.assembleFromRegistry(
        makeRegistrySnapshot([
          makeRuleDefinition({
            definitionId: 12,
            versionId: 1,
            universe: [{ id: 101, code: '600000.SH' }],
            periods: [Period.DAY],
            closeGt: 10,
          }),
        ]),
      );

      const preCkpt = host.exportRuntimeCheckpoint()!;
      expect(preCkpt).not.toBeNull();

      const persistBatch = jest
        .fn()
        .mockRejectedValue(new Error('mysql transaction failed'));
      const rollbackSpy = jest.spyOn(host, 'rollbackToCheckpoint');

      const processor = new CandleFinalizedJobProcessor(
        {
          resolveRealtimeObservation: jest.fn().mockResolvedValue({
            outcome: 'sealed',
            bar: {
              securityId: 101,
              securityCode: '600000.SH',
              source: 'tdx',
              period: 1,
              timestamp: new Date('2026-09-08T09:30:00.000+08:00'),
              open: 11,
              high: 11,
              low: 11,
              close: 11,
              volume: '100',
              amount: '1100',
              type: 'complete',
            },
          }),
        },
        {
          mode: 'on',
          onMinuteCandleTrigger: jest.fn().mockResolvedValue({
            mode: 'on',
            trigger: {
              securityId: 101,
              securityCode: '600000.SH',
              source: 'tdx',
              barTimestampMs: Date.parse('2026-09-08T09:30:00.000+08:00'),
              effectiveMs: Date.parse('2026-09-08T09:31:00.000+08:00'),
              outcome: 'sealed',
            },
            ingestStatus: 'committed',
            steps: [],
            alphaSignals: [],
            exitSignals: [],
            fills: [],
            rejections: [],
            candidates: [
              {
                definitionId: 12,
                versionId: 1,
                securityId: 101,
                source: 'tdx',
                period: 1440,
                signalKind: 'entry',
                signalTime: new Date('2026-09-08T00:00:00.000+08:00'),
                triggerPrice: 11,
                pivotTime: null,
                pivotPrice: null,
                signalType: 'BUY_INTENT',
                barType: 'complete',
                decisionTrace: {},
                contextSnapshot: {},
                ruleSnapshot: {},
              },
              {
                definitionId: 12,
                versionId: 1,
                securityId: 101,
                source: 'tdx',
                period: 1440,
                signalKind: 'entry',
                signalTime: new Date('2026-09-08T00:00:00.000+08:00'),
                triggerPrice: 11,
                pivotTime: null,
                pivotPrice: null,
                signalType: 'BUY_FILL',
                barType: 'complete',
                decisionTrace: {},
                contextSnapshot: {},
                ruleSnapshot: {},
              },
            ],
            hasStateChange: true,
            preStepCheckpoint: preCkpt,
            postStepCheckpoint: preCkpt,
            checkpointWriteInput: host.buildCheckpointWriteInput(
              preCkpt,
              '2026-09-08',
            ),
          }),
          rollbackToCheckpoint: (ckpt) => host.rollbackToCheckpoint(ckpt),
        },
        () => new Date('2026-09-08T09:31:00.000+08:00'),
        10_000,
        'on',
        {
          persist: jest.fn(),
          persistBatch,
          publishGroupedDeliveries: jest.fn(),
        },
      );

      await expect(
        processor.process(CANDLE_FINALIZED_JOB_NAME, {
          contractVersion: 1,
          securityId: 101,
          source: 'tdx',
          period: '1m',
          triggerTime: '2026-09-08T09:30:00.000+08:00',
          outcome: 'sealed',
          triggerPrice: 11,
        }),
      ).rejects.toThrow('mysql transaction failed');

      expect(persistBatch).toHaveBeenCalledWith(
        expect.any(Array),
        expect.objectContaining({
          checkpoint: expect.objectContaining({
            portfolioId: 'default',
            manifestHash: preCkpt.manifestHash,
          }),
        }),
      );
      expect(rollbackSpy).toHaveBeenCalledWith(preCkpt);
    });

    it('fails closed in onRegistryUpdated under runtimeMutex when active manifest changes while running', async () => {
      const config = new ConfigService({
        REALTIME_STRATEGY_MODE: 'shadow',
        REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 100_000,
      });
      const mutex = new SignalRuntimeMutex();
      const health = new HealthStateService();
      const host = new RealtimePortfolioHostService(
        config,
        mutex,
        health,
        makeMockSecurityRepo([
          { id: 101, code: '600000.SH', name: '浦发银行' },
        ]) as never,
      );

      const initialSnapshot = makeRegistrySnapshot([
        makeRuleDefinition({
          definitionId: 10,
          versionId: 1,
          universe: [{ id: 101, code: '600000.SH' }],
          periods: [Period.DAY],
          closeGt: 10,
        }),
      ]);
      const originalRuntime = await host.assembleFromRegistry(initialSnapshot);
      expect(originalRuntime).not.toBeNull();

      const changedSnapshot = makeRegistrySnapshot([
        makeRuleDefinition({
          definitionId: 10,
          versionId: 2,
          universe: [{ id: 101, code: '600000.SH' }],
          periods: [Period.DAY],
          closeGt: 10,
        }),
      ]);
      host.onRegistryUpdated(changedSnapshot);
      await mutex.run(async () => {});

      expect(host.getRuntime()).toBe(originalRuntime);
      expect(health.snapshot().portfolio?.lastFailureCode).toBe(
        'PORTFOLIO_REGISTRY_CHANGED_REQUIRES_RESTART',
      );
    });

    it('assembles multi-definition PortfolioManifest sharing one ledger with INTERNAL_NETTING passthrough', async () => {
      const loaderSpy = jest
        .spyOn(ExternalFactorPluginLoader, 'createPortfolioAssembly')
        .mockImplementation(
          (input) =>
            ({
              engineOptions: {
                strategies: [
                  {
                    strategyId: `asm-${input.assemblyId}`,
                    schedule: {
                      strategyId: `asm-${input.assemblyId}`,
                      decisionTicks: ['MARKET_CLOSE_1500'],
                      exitTicks: ['MARKET_CLOSE_1500'],
                    },
                    universeCodes: ['510300.SH'],
                    timeSeriesPlugins: [],
                    optimizer: {
                      id: 'noop-opt',
                      optimize: () => [],
                    },
                  },
                ],
              },
              tradableWindowBudgets: { 1440: 60 },
            }) as never,
        );

      try {
        const config = new ConfigService({
          REALTIME_STRATEGY_MODE: 'shadow',
          REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 200_000,
        });
        const host = new RealtimePortfolioHostService(
          config,
          new SignalRuntimeMutex(),
          new HealthStateService(),
          makeMockSecurityRepo([
            { id: 101, code: '510300.SH', name: '沪深300ETF' },
          ]) as never,
        );
        const defA = makeRuleDefinition({
          definitionId: 201,
          versionId: 1,
          universe: [{ id: 101, code: '510300.SH' }],
          periods: [Period.DAY],
          closeGt: 1,
        });
        const defB = makeRuleDefinition({
          definitionId: 202,
          versionId: 1,
          universe: [{ id: 101, code: '510300.SH' }],
          periods: [Period.DAY],
          closeGt: 1,
        });
        const manifestSnapshot = makeRegistrySnapshot([
          {
            ...defA,
            executionPlan: {
              ...defA.executionPlan,
              portfolioAssembly: {
                assemblyId: 'alpha-a',
                options: { nettingMode: 'INTERNAL_NETTING' },
              },
            },
          },
          {
            ...defB,
            executionPlan: {
              ...defB.executionPlan,
              portfolioAssembly: {
                assemblyId: 'alpha-b',
              },
            },
          },
        ]);

        const runtime = await host.assembleFromRegistry(manifestSnapshot);
        expect(runtime).not.toBeNull();
        expect(runtime!.computeManifestHash()).toHaveLength(64);
        expect(loaderSpy).toHaveBeenCalledTimes(2);
      } finally {
        loaderSpy.mockRestore();
      }
    });

    it('does not roll back runtime state in flushUpTo when DB commit succeeds but publishGroupedDeliveries throws', async () => {
      const config = new ConfigService({
        REALTIME_STRATEGY_MODE: 'on',
        REALTIME_PORTFOLIO_SEED_CAPITAL_YUAN: 100_000,
        REALTIME_PORTFOLIO_FLUSH_GRACE_MS: 0,
      });
      const persist = jest.fn(async (candidate: unknown) => ({
        outcome: 'created' as const,
        alertEventId: 901,
        candidate,
      }));
      const persistBatch = jest.fn(async (candidates: readonly unknown[]) =>
        candidates.map((candidate, idx) => ({
          outcome: 'created' as const,
          alertEventId: 901 + idx,
          candidate,
        })),
      );
      const publishGroupedDeliveries = jest
        .fn()
        .mockRejectedValueOnce(new Error('delivery queue down'));
      const host = new RealtimePortfolioHostService(
        config,
        new SignalRuntimeMutex(),
        new HealthStateService(),
        makeMockSecurityRepo([
          { id: 101, code: '600000.SH', name: '浦发银行' },
          { id: 102, code: '000001.SZ', name: '平安银行' },
        ]) as never,
        undefined,
        {
          persist,
          persistBatch,
          publishGroupedDeliveries,
        } as never,
      );
      await host.assembleFromRegistry(
        makeRegistrySnapshot([
          makeRuleDefinition({
            definitionId: 301,
            versionId: 1,
            universe: [
              { id: 101, code: '600000.SH' },
              { id: 102, code: '000001.SZ' },
            ],
            periods: [Period.FIVE_MIN],
            closeGt: 10,
          }),
        ]),
      );

      const preFlushWatermark = host.getStats()!.lastCommittedEffectiveMs;
      // 仅喂入一只标的 5m 收盘序列，制造跨标的未齐套 pending 槽
      for (const hhmm of ['09:30', '09:31', '09:32', '09:33', '09:34']) {
        const bar = makeMinuteBarWithSecurityId({
          securityId: 101,
          securityCode: '600000.SH',
          shanghaiIso: `2026-09-08T${hhmm}:00.000+08:00`,
          open: 11.5,
          close: 12.0,
        });
        await host.onMinuteCandleTrigger({
          trigger: {
            securityId: 101,
            source: 'tdx',
            period: 1,
            timestamp: bar.timestamp,
            outcome: 'sealed',
          },
          sealedBar: bar,
        });
      }
      expect(host.getStats()!.pendingBucketCount).toBe(1);

      const rollbackSpy = jest.spyOn(host, 'rollbackToCheckpoint');
      const targetEffectiveMs = new Date(
        '2026-09-08T09:35:00.000+08:00',
      ).getTime();

      await expect(host.flushUpTo(targetEffectiveMs)).rejects.toThrow(
        'delivery queue down',
      );

      expect(
        persist.mock.calls.length + persistBatch.mock.calls.length,
      ).toBeGreaterThan(0);
      expect(publishGroupedDeliveries).toHaveBeenCalledTimes(1);
      expect(rollbackSpy).not.toHaveBeenCalled();
      expect(host.getStats()!.lastCommittedEffectiveMs).toBe(targetEffectiveMs);
      expect(host.getStats()!.lastCommittedEffectiveMs).not.toBe(
        preFlushWatermark,
      );
    });
  });
});
