import {
  PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
  PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
  PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
  PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
  PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
  PORTFOLIO_ALERT_CONTRACT_VERSION,
  PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
  PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION,
  type PortfolioAlertPayloadV1,
} from '@app/contracts';
import {
  AUCTION_ORDER_HINT,
  BROAD_INDEX_AUCTION_NOTE,
  formatPeriod,
  formatYuan,
  OVERNIGHT_RECEIPT_NO_CHASE_NOTE,
  PORTFOLIO_BARK_GROUP_RISK,
  PORTFOLIO_BARK_GROUP_TRADE,
  PORTFOLIO_BARK_LEVEL_TIME_SENSITIVE,
  PORTFOLIO_LABEL_AUCTION_PREVIEW,
  PORTFOLIO_LABEL_BUY_FILL,
  PORTFOLIO_LABEL_BUY_INTENT,
  PORTFOLIO_LABEL_OVERNIGHT_FILL_RECEIPT,
  PORTFOLIO_LABEL_RISK_EXIT,
  PORTFOLIO_LABEL_SELL_FILL,
  PORTFOLIO_LABEL_SELL_INTENT,
  PORTFOLIO_SEVERITY_OPS,
  renderPortfolioBarkMessage,
  renderPortfolioFeishuMessage,
} from './portfolio-alert-renderer';

describe('portfolio-alert-renderer (Feishu & Bark)', () => {
  it('renders BUY_INTENT and SELL_INTENT with labels, direction, reference price, weight, and account snapshot', () => {
    const buyPayload: PortfolioAlertPayloadV1 = {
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
    };

    const feishu = renderPortfolioFeishuMessage([
      {
        payload: buyPayload,
        securityName: 'TestEquity',
        strategyName: 'PortfolioStrat',
      },
    ]);
    expect(feishu.isRiskPriority).toBe(false);
    expect(feishu.group).toBe(PORTFOLIO_BARK_GROUP_TRADE);
    expect(feishu.text).toContain(PORTFOLIO_LABEL_BUY_INTENT);
    expect(feishu.text).toContain('600519.SH TestEquity');
    expect(feishu.text).toContain('30m');
    expect(feishu.text).toContain('买入');
    expect(feishu.text).toContain('参考价 10.20');
    expect(feishu.text).toContain('目标仓位 100.0%');
    expect(feishu.text).toContain('可用现金 ¥200,000');

    const bark = renderPortfolioBarkMessage([
      { payload: buyPayload, securityName: 'TestEquity' },
    ]);
    expect(bark.title).toContain(PORTFOLIO_LABEL_BUY_INTENT);
    expect(bark.title).toContain('600519.SH');
    expect(bark.group).toBe(PORTFOLIO_BARK_GROUP_TRADE);
    expect(bark.level).toBe(PORTFOLIO_BARK_LEVEL_TIME_SENSITIVE);
    expect(bark.text.split('\n').length).toBeLessThanOrEqual(4);
    expect(bark.text).toContain('买入意图');

    const sellIntentPayload: PortfolioAlertPayloadV1 = {
      contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
      eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
      securityCode: '600519.SH',
      period: 1440,
      tickKind: 'MARKET_CLOSE_1500',
      effectiveTime: '2026-08-05T07:01:00.000Z',
      tradingDay: '2026-08-05',
      strategyId: 'def-101-v1-p1440',
      intent: {
        side: 'SELL',
        targetWeight: 0,
        referencePrice: 9.8,
        reason: 'rule_sell_matched',
      },
    };
    const sellFeishu = renderPortfolioFeishuMessage([
      { payload: sellIntentPayload },
    ]);
    expect(sellFeishu.text).toContain(PORTFOLIO_LABEL_SELL_INTENT);
    expect(sellFeishu.text).toContain('2026-08-05（日线收盘）');
    expect(sellFeishu.text).toContain('卖出');
  });

  it('renders BUY_FILL and deferred SELL_FILL with exact integer-li prices, quantities, fees, net amounts, and cash', () => {
    const buyFill: PortfolioAlertPayloadV1 = {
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
    };

    const feishuBuy = renderPortfolioFeishuMessage([{ payload: buyFill }]);
    expect(feishuBuy.text).toContain(PORTFOLIO_LABEL_BUY_FILL);
    expect(feishuBuy.text).toContain('买入 19,400股 @ 10.255');
    expect(feishuBuy.text).toContain('手续费 ¥59.684');
    expect(feishuBuy.text).toContain('净额 ¥-199,006.684');
    expect(feishuBuy.text).toContain('持仓 19,400股');

    const deferredSellFill: PortfolioAlertPayloadV1 = {
      contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
      eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
      securityCode: '600000.SH',
      period: 5,
      tickKind: 'BAR_CLOSE_5M',
      effectiveTime: '2026-08-06T01:35:00.000Z',
      tradingDay: '2026-08-06',
      strategyId: 'def-104-v1-p5',
      fill: {
        side: 'SELL',
        quantity: 18_000,
        priceLi: '9295',
        grossAmountLi: '167310000',
        feesLi: '217503',
        netAmountLi: '167092497',
        fillTime: '2026-08-06T01:35:00.000Z',
        deferred: true,
        originReason: 'rule_sell_matched',
      },
      accountSnapshot: {
        totalPhysicalCashLi: '250000000',
        positionShares: 0,
        totalNavLi: '250000000',
        tradingDay: '2026-08-06',
      },
    };
    const feishuSell = renderPortfolioFeishuMessage([
      { payload: deferredSellFill },
    ]);
    expect(feishuSell.text).toContain(PORTFOLIO_LABEL_SELL_FILL);
    expect(feishuSell.text).toContain('（顺延成交）');
    expect(feishuSell.text).toContain('卖出 18,000股 @ 9.295');

    const barkSell = renderPortfolioBarkMessage([
      { payload: deferredSellFill },
    ]);
    expect(barkSell.title).toContain(PORTFOLIO_LABEL_SELL_FILL);
    expect(barkSell.text).toContain('[顺延]');
    expect(barkSell.text).toContain('卖出成交 18000股 @9.295');
    expect(barkSell.group).toBe(PORTFOLIO_BARK_GROUP_TRADE);
  });

  it('renders RISK_EXIT with exitKind, reason, lockoutReason, and Bark timeSensitive + mist-risk priority', () => {
    const riskExit: PortfolioAlertPayloadV1 = {
      contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
      eventCategory: PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
      securityCode: '600519.SH',
      period: 5,
      tickKind: 'BAR_CLOSE_5M',
      effectiveTime: '2026-08-05T02:05:00.000Z',
      tradingDay: '2026-08-05',
      strategyId: 'def-101-v1-p30',
      riskExit: {
        exitKind: 'external_virtual_exit',
        reason: 'INTRADAY_5M_TRAILING_STOP',
        urgentRiskCut: true,
        triggerPrice: 10.5,
        lockoutReason: 'same_day_exit_lockout',
      },
      accountSnapshot: {
        totalPhysicalCashLi: '993316',
        positionShares: 19_400,
        totalNavLi: '204693316',
        tradingDay: '2026-08-05',
      },
    };

    const feishu = renderPortfolioFeishuMessage([{ payload: riskExit }]);
    expect(feishu.isRiskPriority).toBe(true);
    expect(feishu.text).toContain(PORTFOLIO_LABEL_RISK_EXIT);
    expect(feishu.text).toContain('紧急风控减仓');
    expect(feishu.text).toContain('出场类型 external_virtual_exit');
    expect(feishu.text).toContain('原因 INTRADAY_5M_TRAILING_STOP');
    expect(feishu.text).toContain('触发价 10.50');
    expect(feishu.text).toContain('冷却锁 same_day_exit_lockout');

    const bark = renderPortfolioBarkMessage([{ payload: riskExit }]);
    expect(bark.isRiskPriority).toBe(true);
    expect(bark.title).toContain(PORTFOLIO_LABEL_RISK_EXIT);
    expect(bark.level).toBe(PORTFOLIO_BARK_LEVEL_TIME_SENSITIVE);
    expect(bark.group).toBe(PORTFOLIO_BARK_GROUP_RISK);
    expect(bark.text).toContain('INTRADAY_5M_TRAILING_STOP');
    expect(bark.text).toContain('same_day_exit_lockout');
  });

  it('formats periods and integer-li yuan amounts consistently', () => {
    expect(formatPeriod(5)).toBe('5m');
    expect(formatPeriod(30)).toBe('30m');
    expect(formatPeriod(60)).toBe('1h');
    expect(formatPeriod(90)).toBe('90m');
    expect(formatPeriod(1440)).toBe('日线');
    expect(formatPeriod(1500)).toBe('1500m');
    expect(formatPeriod(undefined)).toBe('');

    expect(formatYuan(0n)).toBe('0');
    expect(formatYuan(200_000_000n)).toBe('200,000');
    expect(formatYuan(59_684n)).toBe('59.684');
    expect(formatYuan(-199_006_684n)).toBe('-199,006.684');
    expect(formatYuan(12_500n)).toBe('12.5');
  });

  it('S3-06: renders overnight auction preview (sell defense -> buy 000001.SH) and P2_OPS overnight receipt', () => {
    const sellDefense: PortfolioAlertPayloadV1 = {
      contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
      eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
      securityCode: '518880.SH',
      period: 1440,
      tickKind: 'MARKET_CLOSE_1500',
      effectiveTime: '2026-12-15T07:01:00.000Z',
      tradingDay: '2026-12-15',
      strategyId: 'BearShield_PureBear5',
      intent: {
        side: 'SELL',
        targetWeight: 0,
        referencePrice: 6.1,
        reason: 'PREEMPT_LIQUIDATE',
        executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
        estimatedShares: 163_000,
        estimatedCapitalRatio: 0.9943,
        estimatedAmountLi: '994300000',
      },
    };
    const buyOffense: PortfolioAlertPayloadV1 = {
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
        reason: 'cyc_breakthrough',
        executionMode: PORTFOLIO_ALERT_EXECUTION_MODE_NEXT_BAR_OPEN,
        estimatedShares: 263,
        estimatedCapitalRatio: 0.9468,
        estimatedAmountLi: '946800000',
        signalIndexProxy: true,
      },
      accountSnapshot: {
        totalPhysicalCashLi: '5700000',
        positionShares: 0,
        totalNavLi: '1000000000',
        tradingDay: '2026-12-15',
      },
    };

    const feishuAuction = renderPortfolioFeishuMessage([
      { payload: buyOffense, securityName: '上证指数' },
      { payload: sellDefense, securityName: '黄金ETF' },
    ]);
    expect(feishuAuction.title).toContain(PORTFOLIO_LABEL_AUCTION_PREVIEW);
    expect(feishuAuction.text).toContain(AUCTION_ORDER_HINT);
    expect(feishuAuction.text).toContain('一、先卖防御释放资金');
    expect(feishuAuction.text).toContain('518880.SH 黄金ETF');
    expect(feishuAuction.text).toContain('参考股数 163,000股');
    expect(feishuAuction.text).toContain('二、再买目标标的');
    expect(feishuAuction.text).toContain('000001.SH 上证指数');
    expect(feishuAuction.text).toContain(BROAD_INDEX_AUCTION_NOTE);
    expect(feishuAuction.text).toContain('预计资金比例 94.7%');
    expect(feishuAuction.text.indexOf('518880.SH')).toBeLessThan(
      feishuAuction.text.indexOf('000001.SH'),
    );

    const barkAuction = renderPortfolioBarkMessage([
      { payload: buyOffense, securityName: '上证指数' },
      { payload: sellDefense, securityName: '黄金ETF' },
    ]);
    expect(barkAuction.title).toContain(PORTFOLIO_LABEL_AUCTION_PREVIEW);
    expect(barkAuction.text.split('\n').length).toBeLessThanOrEqual(4);
    expect(barkAuction.text).toContain('先卖 518880.SH');
    expect(barkAuction.text).toContain('再买 000001.SH');

    const overnightFillReceipt = renderPortfolioFeishuMessage([
      {
        payload: {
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
        },
        securityName: '上证指数',
      },
    ]);
    expect(overnightFillReceipt.severity).toBe(PORTFOLIO_SEVERITY_OPS);
    expect(overnightFillReceipt.title).toContain(
      PORTFOLIO_LABEL_OVERNIGHT_FILL_RECEIPT,
    );
    expect(overnightFillReceipt.text).toContain(
      OVERNIGHT_RECEIPT_NO_CHASE_NOTE,
    );
  });
});
