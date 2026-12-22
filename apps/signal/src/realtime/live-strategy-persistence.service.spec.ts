import { QueryFailedError } from 'typeorm';
import {
  PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
  PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
  PORTFOLIO_ALERT_CONTEXT_KEY,
  PORTFOLIO_ALERT_CONTRACT_VERSION,
  PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
} from '@app/contracts';
import {
  isUniqueConstraintViolation,
  VirtualFillEventEntity,
} from '@app/shared-data';
import {
  LiveStrategyPersistenceService,
  liveStrategyAlertDedupeKey,
} from './live-strategy-persistence.service';

describe('LiveStrategyPersistenceService', () => {
  it('writes Signal and PENDING AlertEvent in one transaction', async () => {
    const manager = {
      query: jest.fn().mockResolvedValue(undefined),
      create: jest.fn((_entity, value) => value),
      save: jest
        .fn()
        .mockResolvedValueOnce({ id: 77 })
        .mockResolvedValueOnce({ id: 88 }),
    };
    const dataSource = {
      transaction: jest.fn((operation) => operation(manager)),
    };
    const service = new LiveStrategyPersistenceService(dataSource as never);

    const result = await service.persist(candidate());
    expect(result.outcome).toBe('created');
    expect(result.alertEventId).toBe(88);

    expect(manager.query).toHaveBeenCalledWith(
      'SET SESSION innodb_lock_wait_timeout = 3',
    );
    expect(manager.create.mock.calls[0]?.[1]).toMatchObject({
      strategyDefinitionId: 3,
      strategyVersionId: 7,
      securityId: 9,
      signalTime: new Date('2026-08-04T06:44:00.000Z'),
      decisionTrace: { flowId: 'test_flow' },
      contextSnapshot: {
        k: { type: 'incomplete', close: 28 },
        triggerPrice: 28,
      },
    });
    expect(manager.create.mock.calls[1]?.[1]).toMatchObject({
      strategySignalId: 77,
      status: 'pending',
      dedupeKey: 'live-v1:3:7:9:tdx:5:entry:LEGACY_DSL:1785825840000',
    });
  });

  it('classifies only the exact named AlertEvent unique conflict', async () => {
    const exact = duplicateError(
      "Duplicate entry 'x' for key 'strategy_alert_events.uq_strategy_alert_events_dedupe_key'",
    );
    const service = new LiveStrategyPersistenceService({
      transaction: jest.fn().mockRejectedValue(exact),
    } as never);

    await expect(service.persist(candidate())).resolves.toMatchObject({
      outcome: 'duplicate_skipped',
      alertEventId: null,
    });
    expect(
      isUniqueConstraintViolation(exact, 'uq_strategy_alert_events_dedupe_key'),
    ).toBe(true);
    expect(
      isUniqueConstraintViolation(
        duplicateError("Duplicate entry 'x' for key 'some_other_unique'"),
        'uq_strategy_alert_events_dedupe_key',
      ),
    ).toBe(false);
    expect(
      isUniqueConstraintViolation(
        duplicateError('Duplicate entry without a named key'),
        'uq_strategy_alert_events_dedupe_key',
      ),
    ).toBe(false);
  });

  it('propagates an AlertEvent write failure without readback or retry', async () => {
    const failure = new Error('alert insert failed');
    const manager = {
      query: jest.fn().mockResolvedValue(undefined),
      create: jest.fn((_entity, value) => value),
      save: jest
        .fn()
        .mockResolvedValueOnce({ id: 77 })
        .mockRejectedValueOnce(failure),
    };
    const dataSource = {
      transaction: jest.fn((operation) => operation(manager)),
    };
    const service = new LiveStrategyPersistenceService(dataSource as never);

    await expect(service.persist(candidate())).rejects.toBe(failure);
    expect(dataSource.transaction).toHaveBeenCalledTimes(1);
    expect(manager.save).toHaveBeenCalledTimes(2);
  });

  it('builds identity only from the approved result fields', () => {
    expect(liveStrategyAlertDedupeKey(candidate())).toBe(
      'live-v1:3:7:9:tdx:5:entry:LEGACY_DSL:1785825840000',
    );
  });

  it('prefers explicit candidate.dedupeKey (portfolio-v1) over legacy live-v1 format when provided', async () => {
    const manager = {
      query: jest.fn().mockResolvedValue(undefined),
      create: jest.fn((_entity, value) => value),
      save: jest
        .fn()
        .mockResolvedValueOnce({ id: 91 })
        .mockResolvedValueOnce({ id: 92 }),
    };
    const dataSource = {
      transaction: jest.fn((operation) => operation(manager)),
    };
    const service = new LiveStrategyPersistenceService(dataSource as never);
    const explicitKey =
      'portfolio-v1:3:7:9:5:BAR_CLOSE_5M:BUY_FILL:BUY:1785825840000:0';

    const result = await service.persist({
      ...candidate(),
      signalType: 'PORTFOLIO_BUY_FILL',
      dedupeKey: explicitKey,
    });

    expect(result).toMatchObject({ outcome: 'created', alertEventId: 92 });
    expect(manager.create.mock.calls[1]?.[1]).toMatchObject({
      strategySignalId: 91,
      status: 'pending',
      dedupeKey: explicitKey,
    });
  });

  describe('publishGroupedDeliveries (V2 batch grouping)', () => {
    function candidateAt(time: string, securityId = 9) {
      return { ...candidate(), signalTime: new Date(time), securityId };
    }

    it('groups created events by (securityId, effectiveTime) and enqueues one fanout per group', async () => {
      const publishGroup = jest.fn().mockResolvedValue(undefined);
      const service = new LiveStrategyPersistenceService(
        { transaction: jest.fn() } as never,
        { publishGroup } as never,
      );
      const a = {
        candidate: candidateAt('2026-08-04T06:40:00.000Z'),
        outcome: 'created' as const,
        alertEventId: 11,
      };
      const b = {
        candidate: candidateAt('2026-08-04T06:40:00.000Z'),
        outcome: 'created' as const,
        alertEventId: 12,
      };
      const c = {
        candidate: candidateAt('2026-08-04T06:45:00.000Z'),
        outcome: 'created' as const,
        alertEventId: 13,
      };

      await service.publishGroupedDeliveries([a, b, c]);

      // same (securityId, effectiveTime) collapses; different slot separates
      expect(publishGroup).toHaveBeenCalledTimes(2);
      expect(publishGroup).toHaveBeenCalledWith(
        {
          securityId: 9,
          effectiveTime: '2026-08-04T06:40:00.000Z',
          tradingDay: '2026-08-04',
        },
        [11, 12],
      );
      expect(publishGroup).toHaveBeenCalledWith(
        {
          securityId: 9,
          effectiveTime: '2026-08-04T06:45:00.000Z',
          tradingDay: '2026-08-04',
        },
        [13],
      );
    });

    it('is best-effort: a handoff failure is logged, never thrown', async () => {
      const publishGroup = jest.fn().mockRejectedValue(new Error('redis down'));
      const service = new LiveStrategyPersistenceService(
        { transaction: jest.fn() } as never,
        { publishGroup } as never,
      );

      await expect(
        service.publishGroupedDeliveries([
          {
            candidate: candidateAt('2026-08-04T06:40:00.000Z'),
            outcome: 'created',
            alertEventId: 11,
          },
        ]),
      ).resolves.toBeUndefined();
    });

    it('is a no-op without the handoff port or without created events', async () => {
      const service = new LiveStrategyPersistenceService(
        { transaction: jest.fn() } as never,
        null,
      );
      await expect(
        service.publishGroupedDeliveries([
          {
            candidate: candidateAt('2026-08-04T06:40:00.000Z'),
            outcome: 'created',
            alertEventId: 11,
          },
        ]),
      ).resolves.toBeUndefined();

      const publishGroup = jest.fn();
      const withHandoff = new LiveStrategyPersistenceService(
        { transaction: jest.fn() } as never,
        { publishGroup } as never,
      );
      await withHandoff.publishGroupedDeliveries([
        {
          candidate: candidateAt('2026-08-04T06:40:00.000Z'),
          outcome: 'duplicate_skipped',
          alertEventId: null,
        },
      ]);
      expect(publishGroup).not.toHaveBeenCalled();
    });

    it('S3-06: collapses cross-security MARKET_CLOSE_1500 overnight auction intents into a single fanout group using BUY representative securityId', async () => {
      const publishGroup = jest.fn().mockResolvedValue(undefined);
      const service = new LiveStrategyPersistenceService(
        { transaction: jest.fn() } as never,
        { publishGroup } as never,
      );

      const signalTime = new Date('2026-12-15T00:00:00.000+08:00');
      const sellDefense = {
        ...candidate(),
        definitionId: 26,
        versionId: 2,
        securityId: 502,
        period: 1440,
        signalKind: 'exit' as const,
        signalTime,
        signalType: 'PORTFOLIO_SELL_INTENT',
        contextSnapshot: {
          [PORTFOLIO_ALERT_CONTEXT_KEY]: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
            securityCode: '518880.SH',
            period: 1440,
            tickKind: 'MARKET_CLOSE_1500',
            effectiveTime: '2026-12-15T15:01:00.000+08:00',
            tradingDay: '2026-12-15',
            strategyId: 'BearShield_PureBear5',
            intent: {
              side: 'SELL',
              targetWeight: 0,
              executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
              estimatedShares: 163_000,
            },
          },
        },
      };
      const buyOffense = {
        ...candidate(),
        definitionId: 26,
        versionId: 2,
        securityId: 401,
        period: 1440,
        signalKind: 'entry' as const,
        signalTime,
        signalType: 'PORTFOLIO_BUY_INTENT',
        contextSnapshot: {
          [PORTFOLIO_ALERT_CONTEXT_KEY]: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
            securityCode: '000001.SH',
            period: 1440,
            tickKind: 'MARKET_CLOSE_1500',
            effectiveTime: '2026-12-15T15:01:00.000+08:00',
            tradingDay: '2026-12-15',
            strategyId: 'cys-cyc-dual-core',
            intent: {
              side: 'BUY',
              targetWeight: 0.95,
              executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
              estimatedShares: 263,
              signalIndexProxy: true,
            },
          },
        },
      };

      await service.publishGroupedDeliveries([
        { candidate: sellDefense, outcome: 'created', alertEventId: 201 },
        { candidate: buyOffense, outcome: 'created', alertEventId: 202 },
      ]);

      expect(publishGroup).toHaveBeenCalledTimes(1);
      expect(publishGroup).toHaveBeenCalledWith(
        {
          securityId: 401,
          effectiveTime: '2026-12-15T07:01:00.000Z',
          tradingDay: '2026-12-15',
        },
        [201, 202],
      );
    });

    it('N-06: aggregates intraday multi-ETF rebalance via V2 publishGroup(descriptor, ids) while keeping legacy signals in their own V2 group', async () => {
      const publishGroup = jest.fn().mockResolvedValue(undefined);
      const service = new LiveStrategyPersistenceService(
        { transaction: jest.fn() } as never,
        { publishGroup } as never,
      );

      const signalTime = new Date('2026-12-16T02:05:00.000Z');
      const sellEtf = {
        ...candidate(),
        definitionId: 26,
        versionId: 2,
        securityId: 502,
        period: 5,
        signalKind: 'exit' as const,
        signalTime,
        signalType: 'PORTFOLIO_SELL_INTENT',
        contextSnapshot: {
          [PORTFOLIO_ALERT_CONTEXT_KEY]: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
            securityCode: '518880.SH',
            period: 5,
            tickKind: 'BAR_CLOSE_5M',
            effectiveTime: signalTime.toISOString(),
            tradingDay: '2026-12-16',
            strategyId: 'etf-rot',
            portfolioId: 'etf-core',
            intent: { side: 'SELL', targetWeight: 0, referencePrice: 6.1 },
          },
        },
      };
      const buyEtf = {
        ...candidate(),
        definitionId: 26,
        versionId: 2,
        securityId: 401,
        period: 5,
        signalKind: 'entry' as const,
        signalTime,
        signalType: 'PORTFOLIO_BUY_INTENT',
        contextSnapshot: {
          [PORTFOLIO_ALERT_CONTEXT_KEY]: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
            securityCode: '510300.SH',
            period: 5,
            tickKind: 'BAR_CLOSE_5M',
            effectiveTime: signalTime.toISOString(),
            tradingDay: '2026-12-16',
            strategyId: 'etf-rot',
            portfolioId: 'etf-core',
            intent: { side: 'BUY', targetWeight: 0.9, referencePrice: 4.25 },
          },
        },
      };
      const legacy = candidateAt('2026-12-16T02:05:00.000Z', 9);

      await service.publishGroupedDeliveries([
        { candidate: sellEtf, outcome: 'created', alertEventId: 301 },
        { candidate: buyEtf, outcome: 'created', alertEventId: 302 },
        { candidate: legacy, outcome: 'created', alertEventId: 303 },
      ]);

      expect(publishGroup).toHaveBeenCalledTimes(2);
      expect(publishGroup).toHaveBeenNthCalledWith(
        1,
        {
          securityId: 401,
          effectiveTime: '2026-12-16T02:05:00.000Z',
          tradingDay: '2026-12-16',
        },
        [301, 302],
      );
      expect(publishGroup).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ securityId: 9 }),
        [303],
      );
    });
  });

  describe('persistBatch', () => {
    it('returns empty list without opening a transaction when batch is empty', async () => {
      const dataSource = { transaction: jest.fn() };
      const service = new LiveStrategyPersistenceService(dataSource as never);

      await expect(service.persistBatch([])).resolves.toEqual([]);
      expect(dataSource.transaction).not.toHaveBeenCalled();
    });

    it('persists multiple candidates in one transaction with one SET SESSION and per-candidate savepoint rollback on duplicate', async () => {
      const candA = candidate();
      const candB = { ...candidate(), definitionId: 4 };
      const candC = { ...candidate(), definitionId: 5 };
      const dupErr = duplicateError(
        "Duplicate entry 'x' for key 'strategy_alert_events.uq_strategy_alert_events_dedupe_key'",
      );

      const manager = {
        query: jest.fn().mockResolvedValue(undefined),
        create: jest.fn((_entity, value) => value),
        save: jest
          .fn()
          // candA: Signal + AlertEvent
          .mockResolvedValueOnce({ id: 71 })
          .mockResolvedValueOnce({ id: 81 })
          // candB: Signal succeeds, AlertEvent hits duplicate constraint
          .mockResolvedValueOnce({ id: 72 })
          .mockRejectedValueOnce(dupErr)
          // candC: Signal + AlertEvent
          .mockResolvedValueOnce({ id: 73 })
          .mockResolvedValueOnce({ id: 83 }),
      };
      const dataSource = {
        transaction: jest.fn((operation) => operation(manager)),
      };
      const service = new LiveStrategyPersistenceService(dataSource as never);

      const results = await service.persistBatch([candA, candB, candC]);

      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(
        manager.query.mock.calls.filter(
          ([sql]) => sql === 'SET SESSION innodb_lock_wait_timeout = 3',
        ),
      ).toHaveLength(1);
      expect(
        manager.query.mock.calls.some(([sql]) =>
          String(sql).startsWith('ROLLBACK TO SAVEPOINT '),
        ),
      ).toBe(true);
      expect(results).toEqual([
        { outcome: 'created', alertEventId: 81, candidate: candA },
        {
          outcome: 'duplicate_skipped',
          alertEventId: null,
          candidate: candB,
        },
        { outcome: 'created', alertEventId: 83, candidate: candC },
      ]);
    });
  });

  describe('portfolio virtual_fill_events conditional write (S3-B2)', () => {
    type FillCategory = 'BUY_FILL' | 'SELL_FILL';

    function portfolioAlert(
      eventCategory: FillCategory | 'BUY_INTENT' | 'SELL_INTENT' | 'RISK_EXIT',
      side: 'BUY' | 'SELL',
      entryAnchors?: Readonly<Record<string, unknown>>,
    ) {
      const base = {
        contractVersion: 1 as const,
        eventCategory,
        securityCode: '600000.SH',
        period: 5,
        tickKind: 'BAR_CLOSE_5M',
        effectiveTime: '2026-08-04T06:44:00.000Z',
        tradingDay: '2026-08-04',
        strategyId: 'PF_77v3p5',
        portfolioId: 'default',
      };
      if (eventCategory === 'BUY_FILL' || eventCategory === 'SELL_FILL') {
        return {
          ...base,
          fill: {
            side,
            quantity: 100,
            priceLi: '10200',
            grossAmountLi: '1020000',
            feesLi: '5000',
            netAmountLi: '-1025000',
            fillTime: '2026-08-04T06:45:00.000Z',
            originReason: 'rule_buy_matched',
            ...(entryAnchors !== undefined ? { entryAnchors } : {}),
          },
        };
      }
      if (eventCategory === 'RISK_EXIT') {
        return {
          ...base,
          riskExit: {
            exitKind: 'stop_loss',
            reason: 'risk_cut',
            urgentRiskCut: true,
          },
        };
      }
      return { ...base, intent: { side, reason: 'rule_buy_matched' } };
    }

    function portfolioCandidate(
      eventCategory: Parameters<typeof portfolioAlert>[0],
      side: 'BUY' | 'SELL',
      entryAnchors?: Readonly<Record<string, unknown>>,
    ) {
      const base = candidate();
      return {
        ...base,
        signalType: `PORTFOLIO_${eventCategory}`,
        dedupeKey: `portfolio-v1:3:7:9:5:BAR_CLOSE_5M:${eventCategory}:${side}:1785825840000:0`,
        contextSnapshot: {
          ...base.contextSnapshot,
          [PORTFOLIO_ALERT_CONTEXT_KEY]: portfolioAlert(
            eventCategory,
            side,
            entryAnchors,
          ),
        },
      };
    }

    function makeManager(save: jest.Mock) {
      return {
        query: jest.fn().mockResolvedValue(undefined),
        create: jest.fn((_entity, value) => value),
        save,
      };
    }

    function vfeCreateValue(manager: {
      create: jest.Mock;
    }): Record<string, unknown> | undefined {
      const call = manager.create.mock.calls.find(
        ([entity]) => entity === VirtualFillEventEntity,
      );
      return call?.[1] as Record<string, unknown> | undefined;
    }

    function vfeSaveCount(manager: { save: jest.Mock }): number {
      return manager.save.mock.calls.filter(
        ([entity]) => entity === VirtualFillEventEntity,
      ).length;
    }

    it('BUY_FILL (with entryAnchors) writes Signal + AlertEvent + VirtualFillEventEntity in one transaction', async () => {
      const entryAnchors: Record<string, unknown> = {
        schemaVersion: 1,
        signalAnchorPriceLi: '10400',
        originPluginId: 'plugin.exit.price-defense',
      };
      const manager = makeManager(
        jest
          .fn()
          .mockResolvedValueOnce({ id: 77 })
          .mockResolvedValueOnce({ id: 88 })
          .mockResolvedValueOnce({ id: 99 }),
      );
      const dataSource = {
        transaction: jest.fn((operation) => operation(manager)),
      };
      const service = new LiveStrategyPersistenceService(dataSource as never);

      const result = await service.persist(
        portfolioCandidate('BUY_FILL', 'BUY', entryAnchors),
      );

      expect(result).toMatchObject({ outcome: 'created', alertEventId: 88 });
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(manager.save).toHaveBeenCalledTimes(3);

      const vfe = vfeCreateValue(manager)!;
      expect(vfe).toMatchObject({
        alertEventId: '88',
        portfolioId: 'default',
        strategyId: 'PF_77v3p5',
        securityId: 9,
        securityCode: '600000.SH',
        side: 'BUY',
        quantity: 100,
        price: '10.200',
        fees: '5000',
        netAmount: '-1025000',
        tradingDay: '2026-08-04',
      });
      expect(vfe.instruction).toMatchObject({
        instructionId: 'portfolio-fill-88',
        action: 'BUY',
        reason: 'rule_buy_matched',
        strategyId: 'PF_77v3p5',
        period: 5,
        fillTime: '2026-08-04T06:45:00.000Z',
        entryAnchors,
      });
      expect(vfeSaveCount(manager)).toBe(1);
    });

    it('SELL_FILL persists correctly without entryAnchors in the audit instruction', async () => {
      const manager = makeManager(
        jest
          .fn()
          .mockResolvedValueOnce({ id: 77 })
          .mockResolvedValueOnce({ id: 88 })
          .mockResolvedValueOnce({ id: 99 }),
      );
      const dataSource = {
        transaction: jest.fn((operation) => operation(manager)),
      };
      const service = new LiveStrategyPersistenceService(dataSource as never);

      await service.persist(portfolioCandidate('SELL_FILL', 'SELL'));

      const vfe = vfeCreateValue(manager)!;
      expect(vfe).toMatchObject({ side: 'SELL', alertEventId: '88' });
      expect(vfe.instruction).toMatchObject({
        instructionId: 'portfolio-fill-88',
        action: 'SELL',
        reason: 'rule_buy_matched',
      });
      expect(vfe.instruction).not.toHaveProperty('entryAnchors');
      expect(vfeSaveCount(manager)).toBe(1);
    });

    it('BUY_INTENT / RISK_EXIT / legacy candidates write zero VirtualFillEventEntity', async () => {
      for (const eventCategory of ['BUY_INTENT', 'RISK_EXIT'] as const) {
        const side = eventCategory === 'BUY_INTENT' ? 'BUY' : 'SELL';
        const manager = makeManager(
          jest
            .fn()
            .mockResolvedValueOnce({ id: 77 })
            .mockResolvedValueOnce({ id: 88 }),
        );
        const dataSource = {
          transaction: jest.fn((operation) => operation(manager)),
        };
        const service = new LiveStrategyPersistenceService(dataSource as never);

        await service.persist(portfolioCandidate(eventCategory, side));

        expect(manager.save).toHaveBeenCalledTimes(2);
        expect(vfeCreateValue(manager)).toBeUndefined();
        expect(vfeSaveCount(manager)).toBe(0);
      }

      const legacyManager = makeManager(
        jest
          .fn()
          .mockResolvedValueOnce({ id: 77 })
          .mockResolvedValueOnce({ id: 88 }),
      );
      const legacyDataSource = {
        transaction: jest.fn((operation) => operation(legacyManager)),
      };
      const legacyService = new LiveStrategyPersistenceService(
        legacyDataSource as never,
      );
      await legacyService.persist(candidate());
      expect(vfeSaveCount(legacyManager)).toBe(0);
    });

    it('persistBatch rolls back the savepoint on AlertEvent duplicate without writing any VirtualFillEventEntity', async () => {
      const candA = portfolioCandidate('BUY_FILL', 'BUY');
      const candB = {
        ...portfolioCandidate('SELL_FILL', 'SELL'),
        definitionId: 4,
      };
      const dupErr = duplicateError(
        "Duplicate entry 'x' for key 'strategy_alert_events.uq_strategy_alert_events_dedupe_key'",
      );
      const manager = makeManager(
        jest
          .fn()
          // candA: Signal + Alert + VFE
          .mockResolvedValueOnce({ id: 71 })
          .mockResolvedValueOnce({ id: 81 })
          .mockResolvedValueOnce({ id: 91 })
          // candB: Signal ok, AlertEvent hits duplicate -> no VFE write
          .mockResolvedValueOnce({ id: 72 })
          .mockRejectedValueOnce(dupErr),
      );
      const dataSource = {
        transaction: jest.fn((operation) => operation(manager)),
      };
      const service = new LiveStrategyPersistenceService(dataSource as never);

      const results = await service.persistBatch([candA, candB]);

      expect(results).toEqual([
        { outcome: 'created', alertEventId: 81, candidate: candA },
        {
          outcome: 'duplicate_skipped',
          alertEventId: null,
          candidate: candB,
        },
      ]);
      expect(
        manager.query.mock.calls.some(([sql]) =>
          String(sql).startsWith('ROLLBACK TO SAVEPOINT '),
        ),
      ).toBe(true);
      expect(vfeSaveCount(manager)).toBe(1);
      expect(vfeCreateValue(manager)).toMatchObject({ alertEventId: '81' });
    });

    it('VirtualFillEventEntity write failure is never swallowed and aborts the transaction', async () => {
      const failure = new Error('vfe insert failed');
      const manager = makeManager(
        jest
          .fn()
          .mockResolvedValueOnce({ id: 71 })
          .mockResolvedValueOnce({ id: 81 })
          .mockRejectedValueOnce(failure),
      );
      const dataSource = {
        transaction: jest.fn((operation) => operation(manager)),
      };
      const service = new LiveStrategyPersistenceService(dataSource as never);

      await expect(
        service.persistBatch([portfolioCandidate('BUY_FILL', 'BUY')]),
      ).rejects.toBe(failure);
      expect(dataSource.transaction).toHaveBeenCalledTimes(1);
      expect(vfeSaveCount(manager)).toBe(1);
    });

    it('upserts portfolio_state_checkpoints atomically in the same transaction for persist, persistBatch, and standalone savePortfolioCheckpoint', async () => {
      const checkpointInput = {
        portfolioId: 'default',
        schemaVersion: 1,
        manifestHash: 'abc123',
        lastCommittedEffectiveMs: 1785825840000,
        tradingDay: '2026-08-04',
        checkpointJson: '{"schemaVersion":1}',
      };

      const singleManager = {
        query: jest.fn().mockResolvedValue(undefined),
        create: jest.fn((_entity, value) => value),
        save: jest
          .fn()
          .mockResolvedValueOnce({ id: 1 })
          .mockResolvedValueOnce({ id: 2 }),
      };
      const singleService = new LiveStrategyPersistenceService({
        transaction: jest.fn((op) => op(singleManager)),
      } as never);
      await singleService.persist(candidate(), { checkpoint: checkpointInput });
      expect(singleManager.query).toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO `portfolio_state_checkpoints`'),
        expect.arrayContaining([
          'default',
          1,
          'abc123',
          1785825840000,
          '2026-08-04',
          '{"schemaVersion":1}',
        ]),
      );

      const batchManager = {
        query: jest.fn().mockResolvedValue(undefined),
        create: jest.fn((_entity, value) => value),
        save: jest
          .fn()
          .mockResolvedValueOnce({ id: 11 })
          .mockResolvedValueOnce({ id: 12 })
          .mockResolvedValueOnce({ id: 21 })
          .mockResolvedValueOnce({ id: 22 }),
      };
      const batchService = new LiveStrategyPersistenceService({
        transaction: jest.fn((op) => op(batchManager)),
      } as never);
      await batchService.persistBatch(
        [candidate(), { ...candidate(), signalType: 'LEGACY_DSL_2' }],
        {
          checkpoint: checkpointInput,
        },
      );
      const upsertCalls = batchManager.query.mock.calls.filter(
        ([sql]: [string]) =>
          sql.includes('INSERT INTO `portfolio_state_checkpoints`'),
      );
      expect(upsertCalls).toHaveLength(1);

      const standaloneManager = {
        query: jest.fn().mockResolvedValue(undefined),
      };
      const standaloneService = new LiveStrategyPersistenceService({
        transaction: jest.fn((op) => op(standaloneManager)),
      } as never);
      await standaloneService.savePortfolioCheckpoint(checkpointInput);
      expect(standaloneManager.query).toHaveBeenCalledWith(
        expect.stringContaining('ON DUPLICATE KEY UPDATE'),
        expect.arrayContaining(['default', 1, 'abc123']),
      );
    });
  });
});

function candidate() {
  return {
    definitionId: 3,
    versionId: 7,
    securityId: 9,
    source: 'tdx' as const,
    period: 5,
    signalKind: 'entry' as const,
    signalTime: new Date('2026-08-04T06:44:00.000Z'),
    triggerPrice: 28,
    pivotTime: null,
    pivotPrice: null,
    signalType: 'LEGACY_DSL',
    barType: 'incomplete' as const,
    decisionTrace: { flowId: 'test_flow' },
    contextSnapshot: { k: { type: 'incomplete', close: 28 } },
    ruleSnapshot: { field: 'k.close', operator: 'gt', value: 27 },
  };
}

function duplicateError(sqlMessage: string): QueryFailedError {
  const driver = Object.assign(new Error(sqlMessage), {
    code: 'ER_DUP_ENTRY',
    errno: 1062,
    sqlMessage,
  });
  return new QueryFailedError('INSERT', [], driver);
}
