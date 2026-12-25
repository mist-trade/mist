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
  isEtfSecurityCode,
  OVERNIGHT_RECEIPT_NO_CHASE_NOTE,
  PORTFOLIO_BARK_GROUP_RISK,
  PORTFOLIO_BARK_GROUP_TRADE,
  PORTFOLIO_BARK_LEVEL_TIME_SENSITIVE,
  PORTFOLIO_LABEL_AUCTION_PREVIEW,
  PORTFOLIO_LABEL_BUY_FILL,
  PORTFOLIO_LABEL_BUY_INTENT,
  PORTFOLIO_LABEL_INTRADAY_RISK_RETREAT,
  PORTFOLIO_LABEL_OVERNIGHT_FILL_RECEIPT,
  PORTFOLIO_LABEL_REBALANCE_BATCH,
  PORTFOLIO_LABEL_RISK_EXIT,
  PORTFOLIO_LABEL_SELL_FILL,
  PORTFOLIO_LABEL_SELL_INTENT,
  PORTFOLIO_SEVERITY_OPS,
  PORTFOLIO_TIMEZONE_LABEL,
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

  it('N-07: renders multi-ETF same-timestamp rebalance strictly sell-first-then-buy with 3-decimal ETF prices and explicit Asia/Shanghai time', () => {
    expect(isEtfSecurityCode('510300.SH')).toBe(true);
    expect(isEtfSecurityCode('159915.SZ')).toBe(true);
    expect(isEtfSecurityCode('518880.SH')).toBe(true);
    expect(isEtfSecurityCode('600519.SH')).toBe(false);

    const buyEtfA: PortfolioAlertPayloadV1 = {
      contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
      eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
      securityCode: '510300.SH',
      period: 5,
      tickKind: 'BAR_CLOSE_5M',
      effectiveTime: '2026-12-16T02:05:00.000Z',
      tradingDay: '2026-12-16',
      strategyId: 'etf-rot',
      intent: {
        side: 'BUY',
        targetWeight: 0.6,
        referencePrice: 4.25,
        estimatedShares: 28_000,
        estimatedAmountLi: '119000000',
        reason: 'rotation_entry',
      },
    };
    const sellEtfB: PortfolioAlertPayloadV1 = {
      contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
      eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
      securityCode: '518880.SH',
      period: 5,
      tickKind: 'BAR_CLOSE_5M',
      effectiveTime: '2026-12-16T02:05:00.000Z',
      tradingDay: '2026-12-16',
      strategyId: 'etf-rot',
      intent: {
        side: 'SELL',
        targetWeight: 0,
        referencePrice: 6.1,
        estimatedShares: 20_000,
        estimatedAmountLi: '122000000',
        reason: 'rotation_exit',
      },
    };
    const buyEtfC: PortfolioAlertPayloadV1 = {
      contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
      eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
      securityCode: '159915.SZ',
      period: 5,
      tickKind: 'BAR_CLOSE_5M',
      effectiveTime: '2026-12-16T02:05:00.000Z',
      tradingDay: '2026-12-16',
      strategyId: 'etf-rot',
      intent: {
        side: 'BUY',
        targetWeight: 0.35,
        referencePrice: 2.3,
        estimatedShares: 30_000,
        reason: 'rotation_entry',
      },
      accountSnapshot: {
        totalPhysicalCashLi: '10000000',
        positionShares: 0,
        totalNavLi: '200000000',
        tradingDay: '2026-12-16',
      },
    };

    const feishu = renderPortfolioFeishuMessage([
      { payload: buyEtfA, securityName: '沪深300ETF' },
      { payload: buyEtfC, securityName: '创业板ETF' },
      { payload: sellEtfB, securityName: '黄金ETF' },
    ]);
    expect(feishu.title).toContain(PORTFOLIO_LABEL_REBALANCE_BATCH);
    expect(feishu.text).toContain(PORTFOLIO_TIMEZONE_LABEL);
    expect(feishu.text).toContain('一、先卖释放资金：');
    expect(feishu.text).toContain('二、再买目标标的：');
    expect(feishu.text).toContain('收盘参考价 6.100');
    expect(feishu.text).toContain('收盘参考价 4.250');
    expect(feishu.text).toContain('收盘参考价 2.300');
    expect(feishu.text.indexOf('518880.SH')).toBeLessThan(
      feishu.text.indexOf('159915.SZ'),
    );
    expect(feishu.text.indexOf('518880.SH')).toBeLessThan(
      feishu.text.indexOf('510300.SH'),
    );

    const bark = renderPortfolioBarkMessage([
      { payload: buyEtfA, securityName: '沪深300ETF' },
      { payload: buyEtfC, securityName: '创业板ETF' },
      { payload: sellEtfB, securityName: '黄金ETF' },
    ]);
    expect(bark.title).toContain(PORTFOLIO_LABEL_REBALANCE_BATCH);
    expect(bark.text.split('\n').length).toBeLessThanOrEqual(4);
    expect(bark.text).toContain('先卖: 518880.SH@6.100');
    expect(bark.text).toContain('再买:');
    expect(bark.text).toContain('159915.SZ@2.300');
    expect(bark.text).toContain('510300.SH@4.250');
    expect(bark.text.indexOf('先卖:')).toBeLessThan(bark.text.indexOf('再买:'));
  });

  it('N-08: renders merged multi-ETF intraday URGENT_RISK_CUT as ONE emergency retreat card + ONE Bark summary', () => {
    const exitA: PortfolioAlertPayloadV1 = {
      contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
      eventCategory: PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
      securityCode: '510300.SH',
      period: 5,
      tickKind: 'BAR_CLOSE_5M',
      effectiveTime: '2026-12-16T02:05:00.000Z',
      tradingDay: '2026-12-16',
      strategyId: 'etf-rot',
      riskExit: {
        exitKind: '5m_hard_stop',
        reason: 'L0_5M_BREACH',
        urgentRiskCut: true,
        triggerPrice: 4.12,
        lockoutReason: 'same_day_exit_lockout',
      },
    };
    const exitB: PortfolioAlertPayloadV1 = {
      contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
      eventCategory: PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
      securityCode: '159915.SZ',
      period: 5,
      tickKind: 'BAR_CLOSE_5M',
      effectiveTime: '2026-12-16T02:05:00.000Z',
      tradingDay: '2026-12-16',
      strategyId: 'etf-rot',
      riskExit: {
        exitKind: '5m_hard_stop',
        reason: 'L0_5M_BREACH',
        urgentRiskCut: true,
        triggerPrice: 2.35,
      },
    };

    const feishu = renderPortfolioFeishuMessage([
      { payload: exitA, securityName: '沪深300ETF' },
      { payload: exitB, securityName: '创业板ETF' },
    ]);
    expect(feishu.title).toContain(PORTFOLIO_LABEL_INTRADAY_RISK_RETREAT);
    expect(feishu.isRiskPriority).toBe(true);
    expect(feishu.group).toBe(PORTFOLIO_BARK_GROUP_RISK);
    expect(feishu.text).toContain('触发价 4.120');
    expect(feishu.text).toContain('触发价 2.350');
    expect(feishu.text).toContain(PORTFOLIO_TIMEZONE_LABEL);

    const bark = renderPortfolioBarkMessage([
      { payload: exitA, securityName: '沪深300ETF' },
      { payload: exitB, securityName: '创业板ETF' },
    ]);
    expect(bark.title).toContain(PORTFOLIO_LABEL_INTRADAY_RISK_RETREAT);
    expect(bark.isRiskPriority).toBe(true);
    expect(bark.group).toBe(PORTFOLIO_BARK_GROUP_RISK);
    expect(bark.level).toBe(PORTFOLIO_BARK_LEVEL_TIME_SENSITIVE);
    expect(bark.text.split('\n').length).toBeLessThanOrEqual(4);
    expect(bark.text).toContain('159915.SZ@2.350');
    expect(bark.text).toContain('510300.SH@4.120');
  });

  it('renders AUCTION_PREVIEW_0922 with high priority label on both Feishu and Bark', () => {
    const previewPayload = {
      contractVersion: 1 as const,
      eventCategory: 'AUCTION_PREVIEW_0922' as const,
      securityCode: '518880.SH',
      period: 1,
      tickKind: 'MARKET_OPEN_0930',
      effectiveTime: '2026-12-22T01:22:30.000Z',
      tradingDay: '2026-12-22',
      strategyId: 'auc-p4b',
      portfolioId: 'default',
      auctionPreview: {
        summary: '518880.SH 触及涨停/封板；跳空 10.00% 股数变化 5400 -> 4900',
        details: [
          '518880.SH 触及涨停/封板',
          '518880.SH 跳空 10.00% 股数变化 5400 -> 4900',
        ],
        anomalyKinds: ['LIMIT_LOCKED_OR_TOUCHED', 'GAP_AND_SHARES_SHIFT'],
        baselineShares: 5400,
        previewShares: 4900,
        baselineDirection: 'BUY',
        previewDirection: 'BUY',
      },
    };

    const feishu = renderPortfolioFeishuMessage([
      { payload: previewPayload, securityName: '黄金ETF' },
    ]);
    expect(feishu.title).toContain('【09:22 竞价纠偏】');
    expect(feishu.isRiskPriority).toBe(true);
    expect(feishu.group).toBe(PORTFOLIO_BARK_GROUP_RISK);
    expect(feishu.text).toContain('触及涨停/封板');
    expect(feishu.text).toContain('5400 -> 4900');
    // 标题不再重复拼接 summary，每条 detail 只出现一次
    expect(feishu.text.match(/触及涨停\/封板/g)).toHaveLength(1);
    expect(feishu.text.match(/5400 -> 4900/g)).toHaveLength(1);

    const bark = renderPortfolioBarkMessage([
      { payload: previewPayload, securityName: '黄金ETF' },
    ]);
    expect(bark.title).toContain('【09:22 竞价纠偏】');
    expect(bark.isRiskPriority).toBe(true);
    expect(bark.group).toBe(PORTFOLIO_BARK_GROUP_RISK);
    expect(bark.level).toBe(PORTFOLIO_BARK_LEVEL_TIME_SENSITIVE);
    expect(bark.text).toContain('触及涨停/封板');
    expect(bark.text.match(/触及涨停\/封板/g)).toHaveLength(1);
  });

  it('renders merged 09:25 overnight fill receipt compactly (sell-first, final snapshot, no originReason) for both Feishu and Bark', () => {
    const buyA: PortfolioAlertPayloadV1 = {
      contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
      eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
      securityCode: '159985.SZ',
      period: 1440,
      tickKind: 'MARKET_OPEN_0930',
      effectiveTime: '2026-12-25T01:25:00.000Z',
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
        fillTime: '2026-12-25T01:25:00.000Z',
        originReason: 'coexist_S3_WF_Comm_C60',
        settlementSource: PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION,
      },
      accountSnapshot: {
        totalPhysicalCashLi: '650721088',
        positionShares: 44300,
        totalNavLi: '999497288',
        tradingDay: '2026-12-25',
      },
    };
    const buyB: PortfolioAlertPayloadV1 = {
      contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
      eventCategory: PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
      securityCode: '159981.SZ',
      period: 1440,
      tickKind: 'MARKET_OPEN_0930',
      effectiveTime: '2026-12-25T01:25:00.000Z',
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
        fillTime: '2026-12-25T01:25:00.000Z',
        originReason: 'coexist_S3_WF_Comm_C60',
        settlementSource: PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION,
      },
      accountSnapshot: {
        totalPhysicalCashLi: '628899306',
        positionShares: 45100,
        totalNavLi: '999495106',
        tradingDay: '2026-12-25',
      },
    };
    const sellDef: PortfolioAlertPayloadV1 = {
      contractVersion: PORTFOLIO_ALERT_CONTRACT_VERSION,
      eventCategory: PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
      securityCode: '511260.SH',
      period: 1440,
      tickKind: 'MARKET_OPEN_0930',
      effectiveTime: '2026-12-25T01:25:00.000Z',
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
        fillTime: '2026-12-25T01:25:00.000Z',
        deferred: true,
        originReason: 'coexist_S3_WF_Comm_C60',
        settlementSource: PORTFOLIO_ALERT_SETTLEMENT_OVERNIGHT_AUCTION,
      },
      accountSnapshot: {
        totalPhysicalCashLi: '664541088',
        positionShares: 0,
        totalNavLi: '1000000000',
        tradingDay: '2026-12-25',
      },
    };

    const feishu = renderPortfolioFeishuMessage([
      { payload: sellDef, securityName: '十年国债ETF' },
      { payload: buyA, securityName: '豆粕ETF' },
      { payload: buyB, securityName: '能源化工ETF' },
    ]);
    expect(feishu.severity).toBe(PORTFOLIO_SEVERITY_OPS);
    expect(feishu.text).toContain(
      `${PORTFOLIO_LABEL_OVERNIGHT_FILL_RECEIPT} 2026-12-25 09:25 (Asia/Shanghai)`,
    );
    expect(feishu.text).not.toContain('2026-12-25 | 2026-12-25');
    expect(feishu.text).not.toContain('coexist_S3_WF_Comm_C60');
    expect(feishu.text).not.toContain('日线收盘');
    expect(feishu.text).toContain('顺延成交');
    expect(feishu.text).toContain('持仓 44,300股');
    expect(feishu.text).toContain('持仓 45,100股');
    expect(feishu.text).toContain('可用现金 ¥628,899.306');
    expect(feishu.text).toContain('总净值 ¥999,495.106');
    expect(feishu.text).toContain(OVERNIGHT_RECEIPT_NO_CHASE_NOTE);
    // 先卖后买排序
    expect(feishu.text.indexOf('511260.SH')).toBeLessThan(
      feishu.text.indexOf('159981.SZ'),
    );
    expect(feishu.text.indexOf('511260.SH')).toBeLessThan(
      feishu.text.indexOf('159985.SZ'),
    );

    const bark = renderPortfolioBarkMessage([
      { payload: sellDef, securityName: '十年国债ETF' },
      { payload: buyA, securityName: '豆粕ETF' },
      { payload: buyB, securityName: '能源化工ETF' },
    ]);
    expect(bark.title).toContain(PORTFOLIO_LABEL_OVERNIGHT_FILL_RECEIPT);
    expect(bark.text).toContain('先卖: 511260.SH');
    expect(bark.text).toContain('再买: 159981.SZ');
    expect(bark.text).toContain('628,899.306');
  });
});
