import type { AccountSnapshot, SignalGroupInput } from '@app/strategy';
import {
  NotificationTradingEngine,
  seedCapitalProvider,
  tradingEngineProvider,
} from './trading-engine.provider';

function makeGroup(params: {
  securityId?: number;
  securityCode?: string;
  tradingDay: string;
  effectiveTime: string;
  signals: {
    key: string;
    signalKind: 'entry' | 'exit';
    signalType: string;
    triggerPrice: number;
  }[];
}): SignalGroupInput {
  const effectiveTime = new Date(params.effectiveTime);
  return {
    securityId: params.securityId ?? 9,
    securityCode: params.securityCode ?? '000001',
    effectiveTime,
    tradingDay: params.tradingDay,
    signals: params.signals.map((s) => ({
      idempotencyKey: s.key,
      signal: {
        definitionId: 1,
        versionId: 1,
        signalKind: s.signalKind,
        signalTime: effectiveTime,
        triggerPrice: s.triggerPrice,
        pivotTime: null,
        pivotPrice: null,
        signalType: s.signalType,
        decisionTrace: {},
        contextSnapshot: {},
        ruleSnapshot: {},
      },
      attribution: {
        strategyName: '通知战术',
        periodLabel: '30m',
        traceChain: null,
      },
    })),
  };
}

describe('NotificationTradingEngine (@app/portfolio-engine adapter)', () => {
  it('enforces same-day T+1 freeze when hydrating a same-day open position', async () => {
    const engine = new NotificationTradingEngine();
    const snapshot: AccountSnapshot = {
      cashLi: 49_753_000n,
      tradingDay: '2026-01-05',
      positions: new Map([
        [
          9,
          {
            securityId: 9,
            securityCode: '000001',
            holdingQuantity: 95_000,
            costPriceLi: 10_000n,
            entryTime: new Date('2026-01-05T00:00:00+08:00'),
            currentPriceLi: 10_000n,
            realizedPnlLi: 0n,
            accumulatedBuyFeesLi: 247_000n,
          },
        ],
      ]),
    };

    const decision = await engine.decide(
      makeGroup({
        tradingDay: '2026-01-05',
        effectiveTime: '2026-01-05T06:30:00Z',
        signals: [
          {
            key: '20',
            signalKind: 'exit',
            signalType: 'CHAN_SECOND_SELL',
            triggerPrice: 10.5,
          },
        ],
      }),
      snapshot,
    );

    expect(decision.instructions).toHaveLength(0);
    expect(decision.rejections).toHaveLength(1);
    expect(decision.rejections[0].reason).toBe('T1_FROZEN');
    expect(decision.accountAfter.cashLi).toBe(49_753_000n);
    expect(decision.accountAfter.positions.get(9)?.holdingQuantity).toBe(
      95_000,
    );
  });

  it('unlocks prior-day position on T+1, executes sell-first-buy-same-group, and preserves prior realized PnL + unrelated holdings', async () => {
    const engine = new NotificationTradingEngine();
    const snapshot: AccountSnapshot = {
      cashLi: 49_753_000n,
      tradingDay: '2026-01-06',
      positions: new Map([
        [
          9,
          {
            securityId: 9,
            securityCode: '000001',
            holdingQuantity: 95_000,
            costPriceLi: 10_000n,
            entryTime: new Date('2026-01-05T00:00:00+08:00'),
            currentPriceLi: 10_000n,
            realizedPnlLi: 1_000_000n,
            accumulatedBuyFeesLi: 247_000n,
          },
        ],
        [
          99,
          {
            securityId: 99,
            securityCode: '600000',
            holdingQuantity: 200,
            costPriceLi: 10_000n,
            entryTime: new Date('2026-01-04T00:00:00+08:00'),
            currentPriceLi: 10_200n,
            realizedPnlLi: 50_000n,
            accumulatedBuyFeesLi: 5_000n,
          },
        ],
      ]),
    };

    const decision = await engine.decide(
      makeGroup({
        tradingDay: '2026-01-06',
        effectiveTime: '2026-01-06T07:35:00Z',
        signals: [
          {
            key: '101',
            signalKind: 'exit',
            signalType: 'CHAN_SECOND_SELL',
            triggerPrice: 12.34,
          },
          {
            key: '102',
            signalKind: 'entry',
            signalType: 'CHAN_SECOND_BUY',
            triggerPrice: 12.34,
          },
        ],
      }),
      snapshot,
    );

    expect(decision.rejections).toHaveLength(0);
    expect(decision.instructions).toHaveLength(2);
    expect(decision.instructions[0]).toMatchObject({
      action: 'SELL',
      quantity: 95_000,
      estimatedValueLi: 1_172_300_000n,
    });
    expect(decision.instructions[1]).toMatchObject({
      action: 'BUY',
      quantity: 94_000,
      estimatedValueLi: 1_159_960_000n,
    });
    expect(decision.accountAfter.cashLi).toBe(60_900_462n);
    expect(decision.accountAfter.positions.get(9)?.realizedPnlLi).toBe(
      222_162_052n,
    );
    // Unrelated position preserved verbatim
    expect(decision.accountAfter.positions.get(99)).toMatchObject({
      securityId: 99,
      securityCode: '600000',
      holdingQuantity: 200,
      currentPriceLi: 10_200n,
      realizedPnlLi: 50_000n,
    });
  });

  it('wires NestJS providers cleanly', () => {
    const engine = tradingEngineProvider.useFactory();
    expect(engine).toBeInstanceOf(NotificationTradingEngine);

    const mockConfig = {
      get: jest.fn().mockReturnValue('250000'),
    };
    expect(seedCapitalProvider.useFactory(mockConfig as never)).toBe(
      250_000_000n,
    );
  });
});
