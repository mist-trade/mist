import {
  buildOvernightAuctionFillGroupKey,
  buildOvernightAuctionGroupKey,
  buildOvernightAuctionPortfolioGroupKey,
  buildPortfolioAlertDedupeKeyV1,
  buildPortfolioAlertDedupeKeyV2,
  decodePortfolioAlertPayloadV1,
  groupAlertDeliveriesWithOvernightAuction,
  isInternalNettingFillPayload,
  isIntradayUrgentRiskCutPayload,
  isOvernightAuctionIntentPayload,
  isOvernightAuctionSettlementFillPayload,
  isPortfolioFillCategory,
  isPortfolioRiskPriorityPayload,
  pickRepresentativePortfolioSecurityId,
  PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
  PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
  PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
  PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
  PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
  PORTFOLIO_ALERT_CONTRACT_VERSION,
  PORTFOLIO_ALERT_DEDUPE_MAX_LENGTH,
  PORTFOLIO_ALERT_DEDUPE_V2_PREFIX,
  PORTFOLIO_ALERT_EVENT_CATEGORIES,
  PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
  PORTFOLIO_ALERT_SETTLEMENT_INTERNAL_NETTING,
  PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION,
  PORTFOLIO_ALERT_SIGNAL_TYPE_MAX_LENGTH,
  PORTFOLIO_ID_MAX_LENGTH,
  DEFAULT_PORTFOLIO_ID,
  PORTFOLIO_SIGNAL_TYPE_AUCTION_PREVIEW_0922,
  PORTFOLIO_SIGNAL_TYPE_BUY_FILL,
  PORTFOLIO_SIGNAL_TYPE_BUY_INTENT,
  PORTFOLIO_SIGNAL_TYPE_RISK_EXIT,
  PORTFOLIO_SIGNAL_TYPE_SELL_FILL,
  PORTFOLIO_SIGNAL_TYPE_SELL_INTENT,
  PORTFOLIO_SIGNAL_TYPES,
  portfolioSignalTypeForCategory,
  type PortfolioAlertPayloadV1,
} from './portfolio-alert.contract';

function basePayload(overrides: Record<string, unknown> = {}) {
  return {
    contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
    eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
    securityCode: '600519.SH',
    period: 30,
    tickKind: 'BAR_CLOSE_30M',
    effectiveTime: '2026-08-04T02:00:00.000Z',
    tradingDay: '2026-08-04',
    strategyId: 'def-101-v1-p30',
    intent: {
      side: 'BUY',
      targetWeight: 1,
      referencePrice: 10.2,
      reason: 'rule_buy_matched',
      originPluginId: 'plugin.legacy.rule-dsl',
    },
    accountSnapshot: {
      totalPhysicalCashLi: '200000000',
      positionShares: 0,
      totalNavLi: '200000000',
      tradingDay: '2026-08-04',
    },
    ...overrides,
  };
}

function baseBuyFillPayload(overrides: Record<string, unknown> = {}) {
  return {
    contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
    eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
    securityCode: '600519.SH',
    period: 5,
    tickKind: 'BAR_CLOSE_5M',
    effectiveTime: '2026-08-04T02:05:00.000Z',
    tradingDay: '2026-08-04',
    strategyId: 'def-101-v1-p30',
    fill: {
      side: 'BUY',
      quantity: 100,
      priceLi: '10255',
      grossAmountLi: '1025500',
      feesLi: '5000',
      netAmountLi: '-1030500',
      fillTime: '2026-08-04T02:05:00.000Z',
    },
    ...overrides,
  };
}

describe('portfolio-alert.contract (V1)', () => {
  it('defines all 6 signal_type constants strictly within VARCHAR(32)', () => {
    expect(PORTFOLIO_ALERT_EVENT_CATEGORIES).toEqual([
      'BUY_INTENT',
      'SELL_INTENT',
      'RISK_EXIT',
      'BUY_FILL',
      'SELL_FILL',
      'AUCTION_PREVIEW_0922',
    ]);
    expect(PORTFOLIO_SIGNAL_TYPES).toEqual({
      BUY_INTENT: PORTFOLIO_SIGNAL_TYPE_BUY_INTENT,
      SELL_INTENT: PORTFOLIO_SIGNAL_TYPE_SELL_INTENT,
      RISK_EXIT: PORTFOLIO_SIGNAL_TYPE_RISK_EXIT,
      BUY_FILL: PORTFOLIO_SIGNAL_TYPE_BUY_FILL,
      SELL_FILL: PORTFOLIO_SIGNAL_TYPE_SELL_FILL,
      AUCTION_PREVIEW_0922: PORTFOLIO_SIGNAL_TYPE_AUCTION_PREVIEW_0922,
    });
    for (const category of PORTFOLIO_ALERT_EVENT_CATEGORIES) {
      const signalType = portfolioSignalTypeForCategory(category);
      expect(signalType.length).toBeLessThanOrEqual(
        PORTFOLIO_ALERT_SIGNAL_TYPE_MAX_LENGTH,
      );
      expect(signalType.length).toBeGreaterThan(0);
    }
  });

  describe('decodePortfolioAlertPayloadV1', () => {
    it('decodes all 5 valid event categories cleanly and preserves BigInt li strings', () => {
      const buyIntent = decodePortfolioAlertPayloadV1(basePayload());
      expect(buyIntent).not.toBeNull();
      expect(buyIntent!.eventCategory).toBe(
        PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
      );
      expect(isPortfolioFillCategory(buyIntent!.eventCategory)).toBe(false);
      expect(isPortfolioRiskPriorityPayload(buyIntent!)).toBe(false);

      const sellIntent = decodePortfolioAlertPayloadV1(
        basePayload({
          eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
          intent: {
            side: 'SELL',
            targetWeight: 0,
            scaleCurrentPosition: 0.5,
            referencePrice: 9.8,
            reason: 'rule_sell_matched',
            stage: 'reduce_half',
          },
        }),
      );
      expect(sellIntent).not.toBeNull();
      expect(sellIntent!.intent?.scaleCurrentPosition).toBe(0.5);

      const riskExit = decodePortfolioAlertPayloadV1(
        basePayload({
          eventCategory: PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
          period: 5,
          tickKind: 'BAR_CLOSE_5M',
          intent: {
            side: 'SELL',
            targetWeight: 0,
            referencePrice: 10.5,
            urgentRiskCut: true,
            exitKind: 'trailing_stop',
            reason: 'INTRADAY_5M_TRAILING_STOP',
          },
          riskExit: {
            exitKind: 'trailing_stop',
            reason: 'INTRADAY_5M_TRAILING_STOP',
            urgentRiskCut: true,
            triggerPrice: 10.5,
            lockoutReason: 'same_day_exit_lockout',
          },
        }),
      );
      expect(riskExit).not.toBeNull();
      expect(riskExit!.riskExit).toEqual({
        exitKind: 'trailing_stop',
        reason: 'INTRADAY_5M_TRAILING_STOP',
        urgentRiskCut: true,
        triggerPrice: 10.5,
        lockoutReason: 'same_day_exit_lockout',
      });
      expect(isPortfolioRiskPriorityPayload(riskExit!)).toBe(true);

      const buyFill = decodePortfolioAlertPayloadV1({
        contractVersion: 1,
        eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
        securityCode: '600519.SH',
        period: 5,
        tickKind: 'BAR_CLOSE_5M',
        effectiveTime: '2026-08-04T02:05:00.000Z',
        tradingDay: '2026-08-04',
        strategyId: 'def-101-v1-p30',
        fill: {
          side: 'BUY',
          quantity: 19_400,
          priceLi: '10255',
          grossAmountLi: '198947000',
          feesLi: '59684',
          netAmountLi: '-199006684',
          fillTime: '2026-08-04T02:05:00.000Z',
          originReason: 'rule_buy_matched',
        },
        accountSnapshot: {
          totalPhysicalCashLi: '993316',
          positionShares: 19_400,
          totalNavLi: '199940316',
          tradingDay: '2026-08-04',
        },
      });
      expect(buyFill).not.toBeNull();
      expect(isPortfolioFillCategory(buyFill!.eventCategory)).toBe(true);
      expect(BigInt(buyFill!.fill!.netAmountLi)).toBe(-199_006_684n);
      expect(BigInt(buyFill!.fill!.priceLi)).toBe(10_255n);

      const sellFill = decodePortfolioAlertPayloadV1({
        contractVersion: 1,
        eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
        securityCode: '600519.SH',
        period: 5,
        tickKind: 'BAR_CLOSE_5M',
        effectiveTime: '2026-08-05T02:10:00.000Z',
        tradingDay: '2026-08-05',
        strategyId: 'def-101-v1-p30',
        fill: {
          side: 'SELL',
          quantity: 19_400,
          priceLi: '10445',
          grossAmountLi: '202633000',
          feesLi: '263423',
          netAmountLi: '202369577',
          fillTime: '2026-08-05T02:10:00.000Z',
          deferred: true,
          originReason: 'INTRADAY_5M_TRAILING_STOP',
        },
        accountSnapshot: {
          totalPhysicalCashLi: '203362893',
          positionShares: 0,
          totalNavLi: '203362893',
          tradingDay: '2026-08-05',
        },
      });
      expect(sellFill).not.toBeNull();
      expect(sellFill!.fill?.deferred).toBe(true);
      expect(BigInt(sellFill!.fill!.netAmountLi)).toBe(202_369_577n);
    });

    it('supports very large BigInt li values (> Number.MAX_SAFE_INTEGER) as exact decimal strings', () => {
      const hugeLi = '9007199254740993123456';
      const decoded = decodePortfolioAlertPayloadV1({
        contractVersion: 1,
        eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
        securityCode: '510300.SH',
        period: 30,
        tickKind: 'BAR_CLOSE_30M',
        effectiveTime: '2026-08-05T02:00:00.000Z',
        tradingDay: '2026-08-05',
        strategyId: 'def-1-v1-p30',
        fill: {
          side: 'SELL',
          quantity: 100,
          priceLi: '4123',
          grossAmountLi: hugeLi,
          feesLi: '5000',
          netAmountLi: hugeLi,
          fillTime: '2026-08-05T02:00:00.000Z',
        },
        accountSnapshot: {
          totalPhysicalCashLi: hugeLi,
          positionShares: 0,
          totalNavLi: hugeLi,
          tradingDay: '2026-08-05',
        },
      });
      expect(decoded).not.toBeNull();
      expect(decoded!.fill!.grossAmountLi).toBe(hugeLi);
      expect(BigInt(decoded!.accountSnapshot!.totalPhysicalCashLi)).toBe(
        BigInt(hugeLi),
      );
    });

    it.each<[string, unknown]>([
      ['null', null],
      ['undefined', undefined],
      ['primitive string', 'portfolio'],
      ['wrong contractVersion', basePayload({ contractVersion: 2 })],
      ['unknown eventCategory', basePayload({ eventCategory: 'UNKNOWN' })],
      ['empty securityCode', basePayload({ securityCode: '  ' })],
      ['non-positive period', basePayload({ period: 0 })],
      [
        'invalid RFC3339 effectiveTime',
        basePayload({ effectiveTime: '2026-08-04 10:00' }),
      ],
      ['invalid tradingDay', basePayload({ tradingDay: '20260804' })],
      ['BUY_INTENT missing intent', basePayload({ intent: undefined })],
      [
        'BUY_INTENT mismatched side',
        basePayload({ intent: { side: 'SELL', targetWeight: 0 } }),
      ],
      [
        'RISK_EXIT missing riskExit',
        basePayload({ eventCategory: PORTFOLIO_ALERT_CATEGORY_RISK_EXIT }),
      ],
      [
        'BUY_FILL with decimal priceLi string',
        basePayload({
          eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
          intent: undefined,
          fill: {
            side: 'BUY',
            quantity: 100,
            priceLi: '10.25',
            grossAmountLi: '1025000',
            feesLi: '5000',
            netAmountLi: '-1030000',
            fillTime: '2026-08-04T02:05:00.000Z',
          },
        }),
      ],
      [
        'BUY_FILL with zero priceLi',
        basePayload({
          eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
          intent: undefined,
          fill: {
            side: 'BUY',
            quantity: 100,
            priceLi: '0',
            grossAmountLi: '0',
            feesLi: '0',
            netAmountLi: '0',
            fillTime: '2026-08-04T02:05:00.000Z',
          },
        }),
      ],
      [
        'BUY_FILL with negative feesLi',
        basePayload({
          eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
          intent: undefined,
          fill: {
            side: 'BUY',
            quantity: 100,
            priceLi: '10000',
            grossAmountLi: '1000000',
            feesLi: '-5000',
            netAmountLi: '-1005000',
            fillTime: '2026-08-04T02:05:00.000Z',
          },
        }),
      ],
      [
        'BUY_FILL mismatched side',
        basePayload({
          eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
          intent: undefined,
          fill: {
            side: 'SELL',
            quantity: 100,
            priceLi: '10000',
            grossAmountLi: '1000000',
            feesLi: '5000',
            netAmountLi: '995000',
            fillTime: '2026-08-04T02:05:00.000Z',
          },
        }),
      ],
      [
        'invalid accountSnapshot float cash',
        basePayload({
          accountSnapshot: {
            totalPhysicalCashLi: '1000.5',
            positionShares: 0,
            tradingDay: '2026-08-04',
          },
        }),
      ],
    ])('returns null for %s without throwing', (_label, raw) => {
      expect(decodePortfolioAlertPayloadV1(raw)).toBeNull();
    });

    it('detects urgentRiskCut on intent as risk priority', () => {
      const payload = decodePortfolioAlertPayloadV1(
        basePayload({
          eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
          intent: {
            side: 'SELL',
            targetWeight: 0,
            urgentRiskCut: true,
          },
        }),
      ) as PortfolioAlertPayloadV1;
      expect(isPortfolioRiskPriorityPayload(payload)).toBe(true);
    });

    it('exposes the default portfolio id and max length constants', () => {
      expect(DEFAULT_PORTFOLIO_ID).toBe('default');
      expect(PORTFOLIO_ID_MAX_LENGTH).toBe(64);
    });

    it('accepts optional portfolioId and fill.entryAnchors as backward-compatible extensions', () => {
      const entryAnchors = {
        signalAnchorPriceLi: '10255',
        initialDefensePriceLi: '9950',
        custom: { schema: 'v1', flags: [true, null], weights: [0.5, 1.25] },
      };
      const fill = { ...baseBuyFillPayload().fill, entryAnchors };
      const decoded = decodePortfolioAlertPayloadV1(
        baseBuyFillPayload({ portfolioId: ' broad-etf-pool ', fill }),
      );
      expect(decoded).not.toBeNull();
      expect(decoded!.portfolioId).toBe('broad-etf-pool');
      expect(decoded!.fill!.entryAnchors).toEqual(entryAnchors);

      const legacy = decodePortfolioAlertPayloadV1(baseBuyFillPayload());
      expect(legacy).not.toBeNull();
      expect(legacy!.portfolioId).toBeUndefined();
      expect(legacy!.fill!.entryAnchors).toBeUndefined();
    });

    it.each<[string, unknown]>([
      ['top-level array', [{ a: 1 }]],
      ['top-level string', 'anchors'],
      ['top-level number', 42],
      ['top-level null', null],
      ['Date', new Date('2026-08-04T00:00:00.000Z')],
      ['Map', new Map([['a', 1]])],
      ['Set', new Set([1])],
      ['RegExp', /x/],
      ['class instance', new (class Custom {})()],
      ['NaN', { a: Number.NaN }],
      ['Infinity', { a: Number.POSITIVE_INFINITY }],
      ['nested Date', { a: { b: new Date('2026-08-04T00:00:00.000Z') } }],
      ['nested undefined', { a: { b: undefined } }],
      ['bigint', { a: 10n }],
    ])('rejects non-JSON fill.entryAnchors (%s)', (_label, entryAnchors) => {
      const fill = { ...baseBuyFillPayload().fill, entryAnchors };
      expect(
        decodePortfolioAlertPayloadV1(baseBuyFillPayload({ fill })),
      ).toBeNull();
    });

    it('rejects fill.entryAnchors nested deeper than the depth guard', () => {
      let deep: Record<string, unknown> = { v: 1 };
      for (let i = 0; i < 20; i += 1) {
        deep = { nested: deep };
      }
      const fill = { ...baseBuyFillPayload().fill, entryAnchors: deep };
      expect(
        decodePortfolioAlertPayloadV1(baseBuyFillPayload({ fill })),
      ).toBeNull();
    });

    it.each<[string, unknown]>([
      ['empty', '   '],
      ['number', 7],
      ['null', null],
      ['over 64 chars', 'a'.repeat(PORTFOLIO_ID_MAX_LENGTH + 1)],
    ])('rejects invalid portfolioId (%s)', (_label, portfolioId) => {
      expect(
        decodePortfolioAlertPayloadV1(basePayload({ portfolioId })),
      ).toBeNull();
    });

    it('accepts a portfolioId at the 64-character boundary', () => {
      const portfolioId = 'a'.repeat(PORTFOLIO_ID_MAX_LENGTH);
      const decoded = decodePortfolioAlertPayloadV1(
        basePayload({ portfolioId }),
      );
      expect(decoded).not.toBeNull();
      expect(decoded!.portfolioId).toBe(portfolioId);
    });
  });

  describe('buildPortfolioAlertDedupeKeyV1', () => {
    it('builds exact restart-invariant dedupe_key with zero randomness', () => {
      const input = {
        definitionId: 101,
        versionId: 2,
        securityId: 501,
        period: 5,
        tickKind: 'BAR_CLOSE_5M',
        eventCategory: PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
        side: 'SELL' as const,
        effectiveMs: 1_785_895_500_000,
      };
      const keyA = buildPortfolioAlertDedupeKeyV1(input);
      const keyB = buildPortfolioAlertDedupeKeyV1({ ...input, ordinal: 0 });
      const keyOrdinal1 = buildPortfolioAlertDedupeKeyV1({
        ...input,
        ordinal: 1,
      });

      expect(keyA).toBe(
        'portfolio-v1:101:2:501:5:BAR_CLOSE_5M:RISK_EXIT:SELL:1785895500000:0',
      );
      expect(keyA).toBe(keyB);
      expect(keyOrdinal1).toBe(
        'portfolio-v1:101:2:501:5:BAR_CLOSE_5M:RISK_EXIT:SELL:1785895500000:1',
      );
      expect(keyA.length).toBeLessThanOrEqual(
        PORTFOLIO_ALERT_DEDUPE_MAX_LENGTH,
      );
    });

    it('deterministically folds an unexpectedly long tickKind to stay <= 255 chars', () => {
      const longTickKind = 'T'.repeat(300);
      const first = buildPortfolioAlertDedupeKeyV1({
        definitionId: 1,
        versionId: 1,
        securityId: 1,
        period: 5,
        tickKind: longTickKind,
        eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
        side: 'BUY',
        effectiveMs: 1_785_895_500_000,
      });
      const second = buildPortfolioAlertDedupeKeyV1({
        definitionId: 1,
        versionId: 1,
        securityId: 1,
        period: 5,
        tickKind: longTickKind,
        eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
        side: 'BUY',
        effectiveMs: 1_785_895_500_000,
      });
      expect(first).toBe(second);
      expect(first.length).toBeLessThanOrEqual(
        PORTFOLIO_ALERT_DEDUPE_MAX_LENGTH,
      );
    });

    it('rejects invalid inputs loudly', () => {
      expect(() =>
        buildPortfolioAlertDedupeKeyV1({
          definitionId: 0,
          versionId: 1,
          securityId: 1,
          period: 5,
          tickKind: 'BAR_CLOSE_5M',
          eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
          side: 'BUY',
          effectiveMs: 1_785_895_500_000,
        }),
      ).toThrow(TypeError);

      expect(() =>
        buildPortfolioAlertDedupeKeyV1({
          definitionId: 1,
          versionId: 1,
          securityId: 1,
          period: 5,
          tickKind: 'BAD:COLON',
          eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
          side: 'BUY',
          effectiveMs: 1_785_895_500_000,
        }),
      ).toThrow(TypeError);

      expect(() =>
        buildPortfolioAlertDedupeKeyV1({
          definitionId: 1,
          versionId: 1,
          securityId: 1,
          period: 5,
          tickKind: 'BAR_CLOSE_5M',
          eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
          side: 'BUY',
          effectiveMs: 1_785_895_500_000,
          ordinal: -1,
        }),
      ).toThrow(TypeError);
    });
  });

  describe('Batch S3-06 overnight auction preview & settlement helpers', () => {
    it('decodes enriched intent & fill fields and classifies overnight auction events', () => {
      const preview = decodePortfolioAlertPayloadV1({
        contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
        eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
        securityCode: '000001.SH',
        period: 1440,
        tickKind: 'MARKET_CLOSE_1500',
        effectiveTime: '2026-12-15T07:01:00.000Z',
        tradingDay: '2026-12-15',
        strategyId: 'cys-cyc-dual-core',
        intent: {
          side: 'BUY',
          targetWeight: 0.95,
          referencePrice: 3600,
          executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
          estimatedShares: 263,
          estimatedCapitalRatio: 0.9468,
          estimatedAmountLi: '946800000',
          signalIndexProxy: true,
        },
      });
      expect(preview).not.toBeNull();
      expect(isOvernightAuctionIntentPayload(preview!)).toBe(true);
      expect(preview!.intent?.signalIndexProxy).toBe(true);
      expect(preview!.intent?.estimatedShares).toBe(263);

      const overnightFill = decodePortfolioAlertPayloadV1({
        contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
        eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
        securityCode: '000001.SH',
        period: 5,
        tickKind: 'BAR_CLOSE_5M',
        effectiveTime: '2026-12-16T01:35:00.000Z',
        tradingDay: '2026-12-16',
        strategyId: 'cys-cyc-dual-core',
        fill: {
          side: 'BUY',
          quantity: 263,
          priceLi: '3600000',
          grossAmountLi: '946800000',
          feesLi: '0',
          netAmountLi: '-946800000',
          fillTime: '2026-12-16T01:35:00.000Z',
          executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
          settlementSource: PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION,
        },
      });
      expect(overnightFill).not.toBeNull();
      expect(isOvernightAuctionSettlementFillPayload(overnightFill!)).toBe(
        true,
      );

      expect(buildOvernightAuctionGroupKey(26, 1797318000000)).toBe(
        'overnight-auction:26:1797318000000',
      );
      expect(
        pickRepresentativePortfolioSecurityId([
          {
            securityId: 501,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
          },
          {
            securityId: 401,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
          },
        ]),
      ).toBe(401);
    });

    it('groups overnight-auction intents together and keeps non-auction or settlement events standalone', () => {
      const effectiveTime = new Date('2026-12-15T07:01:00.000Z');
      const result = groupAlertDeliveriesWithOvernightAuction([
        {
          item: { id: 1 },
          definitionId: 26,
          securityId: 501,
          regularGroupKey: 'regular:501:1',
          effectiveTime,
          tradingDay: '2026-12-15',
          portfolioAlertRaw: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
            securityCode: '510300.SH',
            period: 1440,
            tickKind: 'MARKET_CLOSE_1500',
            effectiveTime: effectiveTime.toISOString(),
            tradingDay: '2026-12-15',
            strategyId: 'cys-cyc-dual-core',
            intent: {
              side: 'SELL',
              targetWeight: 0,
              referencePrice: 4.1,
              executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
            },
          },
        },
        {
          item: { id: 2 },
          definitionId: 26,
          securityId: 401,
          regularGroupKey: 'regular:401:2',
          effectiveTime,
          tradingDay: '2026-12-15',
          portfolioAlertRaw: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
            securityCode: '159915.SZ',
            period: 1440,
            tickKind: 'MARKET_CLOSE_1500',
            effectiveTime: effectiveTime.toISOString(),
            tradingDay: '2026-12-15',
            strategyId: 'cys-cyc-dual-core',
            intent: {
              side: 'BUY',
              targetWeight: 0.95,
              referencePrice: 2.3,
              executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
            },
          },
        },
        {
          item: { id: 3 },
          definitionId: 26,
          securityId: 401,
          regularGroupKey: 'regular:401:3',
          effectiveTime,
          tradingDay: '2026-12-15',
          portfolioAlertRaw: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
            securityCode: '159915.SZ',
            period: 5,
            tickKind: 'BAR_CLOSE_5M',
            effectiveTime: effectiveTime.toISOString(),
            tradingDay: '2026-12-15',
            strategyId: 'cys-cyc-dual-core',
            fill: {
              side: 'BUY',
              quantity: 100,
              priceLi: '2300',
              grossAmountLi: '230000',
              feesLi: '0',
              netAmountLi: '-230000',
              fillTime: effectiveTime.toISOString(),
              executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
            },
          },
        },
        {
          item: { id: 4 },
          definitionId: 26,
          securityId: 402,
          regularGroupKey: 'regular:402:4',
          effectiveTime,
          tradingDay: '2026-12-15',
          portfolioAlertRaw: null,
        },
      ]);

      expect(result).toHaveLength(3);
      expect(result[0]?.isOvernightAuction).toBe(true);
      expect(result[0]?.descriptor.securityId).toBe(401);
      expect(result[0]?.members.map((item) => item.id)).toEqual([1, 2]);
      expect(result[1]?.isOvernightAuction).toBe(false);
      expect(result[1]?.groupKey).toBe('regular:401:3');
      expect(result[1]?.members.map((item) => item.id)).toEqual([3]);
      expect(result[2]?.isOvernightAuction).toBe(false);
      expect(result[2]?.groupKey).toBe('regular:402:4');
      expect(result[2]?.members.map((item) => item.id)).toEqual([4]);
      expect(result[0]?.descriptor).toEqual({
        securityId: 401,
        effectiveTime: effectiveTime.toISOString(),
        tradingDay: '2026-12-15',
      });
    });

    it('N-06: groups multi-ETF intraday rebalance intents and intraday URGENT_RISK_CUT into V2 descriptor batches by (portfolioId, effectiveTime)', () => {
      const effectiveTime = new Date('2026-12-16T02:05:00.000Z');
      const result = groupAlertDeliveriesWithOvernightAuction([
        {
          item: { id: 11 },
          definitionId: 26,
          securityId: 501,
          regularGroupKey: 'regular:501:11',
          effectiveTime,
          tradingDay: '2026-12-16',
          portfolioAlertRaw: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
            securityCode: '518880.SH',
            period: 5,
            tickKind: 'BAR_CLOSE_5M',
            effectiveTime: effectiveTime.toISOString(),
            tradingDay: '2026-12-16',
            strategyId: 'etf-rot',
            portfolioId: 'etf-main',
            intent: { side: 'SELL', targetWeight: 0, referencePrice: 6.1 },
          },
        },
        {
          item: { id: 12 },
          definitionId: 26,
          securityId: 401,
          regularGroupKey: 'regular:401:12',
          effectiveTime,
          tradingDay: '2026-12-16',
          portfolioAlertRaw: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
            securityCode: '510300.SH',
            period: 5,
            tickKind: 'BAR_CLOSE_5M',
            effectiveTime: effectiveTime.toISOString(),
            tradingDay: '2026-12-16',
            strategyId: 'etf-rot',
            portfolioId: 'etf-main',
            intent: { side: 'BUY', targetWeight: 0.9, referencePrice: 4.25 },
          },
        },
        {
          item: { id: 21 },
          definitionId: 26,
          securityId: 502,
          regularGroupKey: 'regular:502:21',
          effectiveTime,
          tradingDay: '2026-12-16',
          portfolioAlertRaw: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
            securityCode: '159915.SZ',
            period: 5,
            tickKind: 'BAR_CLOSE_5M',
            effectiveTime: effectiveTime.toISOString(),
            tradingDay: '2026-12-16',
            strategyId: 'etf-rot',
            portfolioId: 'etf-risk',
            riskExit: {
              exitKind: '5m_hard_stop',
              reason: 'L0_BREACH',
              urgentRiskCut: true,
              triggerPrice: 2.3,
            },
          },
        },
        {
          item: { id: 22 },
          definitionId: 26,
          securityId: 503,
          regularGroupKey: 'regular:503:22',
          effectiveTime,
          tradingDay: '2026-12-16',
          portfolioAlertRaw: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
            securityCode: '510300.SH',
            period: 5,
            tickKind: 'BAR_CLOSE_5M',
            effectiveTime: effectiveTime.toISOString(),
            tradingDay: '2026-12-16',
            strategyId: 'etf-rot',
            portfolioId: 'etf-risk',
            riskExit: {
              exitKind: '5m_hard_stop',
              reason: 'L0_BREACH',
              urgentRiskCut: true,
              triggerPrice: 4.1,
            },
          },
        },
      ]);

      expect(result).toHaveLength(2);
      const rebalance = result.find((g) =>
        g.groupKey.startsWith('intraday-rebalance:etf-main:'),
      );
      const riskExit = result.find((g) =>
        g.groupKey.startsWith('intraday-exit:etf-risk:'),
      );
      expect(rebalance?.isOvernightAuction).toBe(false);
      expect(rebalance?.descriptor.securityId).toBe(401);
      expect(rebalance?.members.map((m) => m.id)).toEqual([11, 12]);
      expect(riskExit?.isOvernightAuction).toBe(false);
      expect(riskExit?.descriptor.securityId).toBe(502);
      expect(riskExit?.members.map((m) => m.id)).toEqual([21, 22]);

      const riskPayload = decodePortfolioAlertPayloadV1({
        contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
        eventCategory: PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
        securityCode: '159915.SZ',
        period: 5,
        tickKind: 'BAR_CLOSE_5M',
        effectiveTime: effectiveTime.toISOString(),
        tradingDay: '2026-12-16',
        strategyId: 'etf-rot',
        riskExit: {
          exitKind: '5m_hard_stop',
          reason: 'L0_BREACH',
          urgentRiskCut: true,
        },
      });
      expect(isIntradayUrgentRiskCutPayload(riskPayload!)).toBe(true);
    });
  });

  describe('v2.0 contract upgrades', () => {
    it('builds deterministic V2 dedupe keys with strategyId (supports colon and enforces <= 255 chars)', () => {
      const base = {
        definitionId: 26,
        versionId: 3,
        securityId: 401,
        period: 1440,
        tickKind: 'MARKET_CLOSE_1500',
        eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
        side: 'BUY' as const,
        effectiveMs: 1797318000000,
        ordinal: 0,
      };
      const k1 = buildPortfolioAlertDedupeKeyV2({
        ...base,
        strategyId: 'tier100:alpha',
      });
      const k2 = buildPortfolioAlertDedupeKeyV2({
        ...base,
        strategyId: 'tier100:beta',
      });
      expect(k1.startsWith(`${PORTFOLIO_ALERT_DEDUPE_V2_PREFIX}:`)).toBe(true);
      expect(k1).not.toBe(k2);
      expect(k1).toContain('tier100%3Aalpha');
      expect(k1.length).toBeLessThanOrEqual(PORTFOLIO_ALERT_DEDUPE_MAX_LENGTH);

      const longKey = buildPortfolioAlertDedupeKeyV2({
        ...base,
        strategyId: `s:${'x'.repeat(400)}`,
        tickKind: 'T'.repeat(200),
      });
      expect(longKey.length).toBeLessThanOrEqual(
        PORTFOLIO_ALERT_DEDUPE_MAX_LENGTH,
      );
      expect(
        buildPortfolioAlertDedupeKeyV2({
          ...base,
          strategyId: `s:${'x'.repeat(400)}`,
          tickKind: 'T'.repeat(200),
        }),
      ).toBe(longKey);

      expect(() =>
        buildPortfolioAlertDedupeKeyV2({ ...base, strategyId: '   ' }),
      ).toThrow(TypeError);
    });

    it('decodes and identifies internal_netting fill payloads with zero fees and signed netAmountLi', () => {
      const decoded = decodePortfolioAlertPayloadV1({
        contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
        eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
        securityCode: '510300.SH',
        period: 1440,
        tickKind: 'MARKET_CLOSE_1500',
        effectiveTime: '2026-12-16T07:01:00.000Z',
        tradingDay: '2026-12-16',
        strategyId: 'tier100',
        fill: {
          side: 'BUY',
          quantity: 1000,
          priceLi: '4000',
          grossAmountLi: '4000000',
          feesLi: '0',
          netAmountLi: '-4000000',
          fillTime: '2026-12-16T07:01:00.000Z',
          settlementSource: PORTFOLIO_ALERT_SETTLEMENT_INTERNAL_NETTING,
        },
      });
      expect(decoded).not.toBeNull();
      expect(isInternalNettingFillPayload(decoded!)).toBe(true);
      expect(isOvernightAuctionSettlementFillPayload(decoded!)).toBe(false);
    });

    it('groups overnight-auction intents across multiple definitionIds sharing the same portfolioId', () => {
      const effectiveTime = new Date('2026-12-15T07:01:00.000Z');
      const expectedKey = buildOvernightAuctionPortfolioGroupKey(
        'etf-core',
        effectiveTime.getTime(),
      );
      expect(expectedKey).toBe(
        `overnight-auction:portfolio:etf-core:${effectiveTime.getTime()}`,
      );

      const result = groupAlertDeliveriesWithOvernightAuction([
        {
          item: { id: 1 },
          definitionId: 26,
          securityId: 501,
          regularGroupKey: 'regular:501:1',
          effectiveTime,
          tradingDay: '2026-12-15',
          portfolioAlertRaw: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
            securityCode: '510300.SH',
            period: 1440,
            tickKind: 'MARKET_CLOSE_1500',
            effectiveTime: effectiveTime.toISOString(),
            tradingDay: '2026-12-15',
            strategyId: 'tier40',
            portfolioId: 'etf-core',
            intent: {
              side: 'SELL',
              targetWeight: 0,
              executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
            },
          },
        },
        {
          item: { id: 2 },
          definitionId: 27,
          securityId: 401,
          regularGroupKey: 'regular:401:2',
          effectiveTime,
          tradingDay: '2026-12-15',
          portfolioAlertRaw: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
            securityCode: '511360.SH',
            period: 1440,
            tickKind: 'MARKET_CLOSE_1500',
            effectiveTime: effectiveTime.toISOString(),
            tradingDay: '2026-12-15',
            strategyId: 'tier30',
            portfolioId: 'etf-core',
            intent: {
              side: 'BUY',
              targetWeight: 0.9,
              executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
            },
          },
        },
      ]);

      expect(result).toHaveLength(1);
      expect(result[0]?.groupKey).toBe(expectedKey);
      expect(result[0]?.isOvernightAuction).toBe(true);
      expect(result[0]?.descriptor.securityId).toBe(401);
      expect(result[0]?.members.map((m) => m.id)).toEqual([1, 2]);
    });

    it('groups same-batch overnight_auction fill receipts into one group without mixing internal_netting', () => {
      const effectiveTime = new Date('2026-12-25T01:25:00.000Z');
      const expectedKey = buildOvernightAuctionFillGroupKey(
        'default',
        effectiveTime.getTime(),
      );
      expect(expectedKey).toBe(
        `overnight-fill:default:${effectiveTime.getTime()}`,
      );

      const result = groupAlertDeliveriesWithOvernightAuction([
        {
          item: { id: 174 },
          definitionId: 26,
          securityId: 16,
          regularGroupKey: 'regular:16:174',
          effectiveTime,
          tradingDay: '2026-12-25',
          portfolioAlertRaw: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
            securityCode: '159985.SZ',
            period: 1440,
            tickKind: 'MARKET_OPEN_0930',
            effectiveTime: effectiveTime.toISOString(),
            tradingDay: '2026-12-25',
            strategyId: 'PureBear5_Comm4',
            portfolioId: 'default',
            fill: {
              side: 'BUY',
              quantity: 15800,
              priceLi: '2195',
              grossAmountLi: '34681000',
              feesLi: '3468',
              netAmountLi: '-34684468',
              fillTime: effectiveTime.toISOString(),
              settlementSource: PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION,
            },
          },
        },
        {
          item: { id: 175 },
          definitionId: 26,
          securityId: 17,
          regularGroupKey: 'regular:17:175',
          effectiveTime,
          tradingDay: '2026-12-25',
          portfolioAlertRaw: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
            securityCode: '159981.SZ',
            period: 1440,
            tickKind: 'MARKET_OPEN_0930',
            effectiveTime: effectiveTime.toISOString(),
            tradingDay: '2026-12-25',
            strategyId: 'PureBear5_Comm4',
            portfolioId: 'default',
            fill: {
              side: 'BUY',
              quantity: 11600,
              priceLi: '1881',
              grossAmountLi: '21819600',
              feesLi: '2182',
              netAmountLi: '-21821782',
              fillTime: effectiveTime.toISOString(),
              settlementSource: PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION,
            },
          },
        },
        {
          item: { id: 176 },
          definitionId: 26,
          securityId: 19,
          regularGroupKey: 'regular:19:176',
          effectiveTime,
          tradingDay: '2026-12-25',
          portfolioAlertRaw: {
            contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
            eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
            securityCode: '511260.SH',
            period: 1440,
            tickKind: 'MARKET_OPEN_0930',
            effectiveTime: effectiveTime.toISOString(),
            tradingDay: '2026-12-25',
            strategyId: 'PureBear5_Bond',
            portfolioId: 'default',
            fill: {
              side: 'SELL',
              quantity: 100,
              priceLi: '138200',
              grossAmountLi: '13820000',
              feesLi: '0',
              netAmountLi: '13820000',
              fillTime: effectiveTime.toISOString(),
              settlementSource: PORTFOLIO_ALERT_SETTLEMENT_INTERNAL_NETTING,
            },
          },
        },
      ]);

      expect(result).toHaveLength(2);
      const overnightGroup = result.find((g) => g.groupKey === expectedKey);
      const nettingGroup = result.find((g) => g.groupKey === 'regular:19:176');
      expect(overnightGroup).toBeDefined();
      expect(overnightGroup?.isOvernightAuction).toBe(false);
      expect(overnightGroup?.members.map((m) => m.id)).toEqual([174, 175]);
      expect(nettingGroup?.members.map((m) => m.id)).toEqual([176]);
    });
  });
});
