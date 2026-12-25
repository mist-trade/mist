/**
 * 组合引擎权威告警纯渲染模块（S3-C）：
 * - 直接消费 `PortfolioAlertPayloadV1`（严禁触发任何单标重算）；
 * - 分别产出面向飞书（macOS 桌面端高信息密度）与 Bark（iOS 精简高信噪比 + 风控高优标记）的结构化文案。
 */
import { PERIOD_MINUTES } from '@app/constants';
import {
  isOvernightAuctionIntentPayload,
  isOvernightAuctionSettlementFillPayload,
  isPortfolioRiskPriorityPayload,
  PORTFOLIO_ALERT_CATEGORY_AUCTION_PREVIEW_0922,
  PORTFOLIO_ALERT_CATEGORY_BUY_FILL,
  PORTFOLIO_ALERT_CATEGORY_BUY_INTENT,
  PORTFOLIO_ALERT_CATEGORY_RISK_EXIT,
  PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
  PORTFOLIO_ALERT_CATEGORY_SELL_INTENT,
  PORTFOLIO_ALERT_SIDE_BUY,
  PORTFOLIO_ALERT_SIDE_SELL,
  type PortfolioAlertAccountSnapshotV1,
  type PortfolioAlertEventCategory,
  type PortfolioAlertPayloadV1,
} from '@app/contracts';
import { liToYuan } from '@app/strategy';
import {
  ASIA_SHANGHAI_TIMEZONE,
  formatShanghaiDateTimeString,
  MINUTES_PER_HOUR,
} from '@app/timezone';
import type {
  BarkNotificationLevel,
  NotificationSeverity,
} from '../channels/channel-adapter.port';

export const PORTFOLIO_BARK_GROUP_RISK = 'mist-risk' as const;
export const PORTFOLIO_BARK_GROUP_TRADE = 'mist-trade' as const;
export const PORTFOLIO_BARK_LEVEL_TIME_SENSITIVE: BarkNotificationLevel =
  'timeSensitive';
export const PORTFOLIO_SEVERITY_URGENT: NotificationSeverity = 'P0_URGENT';
export const PORTFOLIO_SEVERITY_OPS: NotificationSeverity = 'P2_OPS';

export const PORTFOLIO_LABEL_BUY_INTENT = '【组合开仓意图】';
export const PORTFOLIO_LABEL_SELL_INTENT = '【组合平仓意图】';
export const PORTFOLIO_LABEL_RISK_EXIT = '【风控止损出场】';
export const PORTFOLIO_LABEL_BUY_FILL = '【虚拟买入成交】';
export const PORTFOLIO_LABEL_SELL_FILL = '【虚拟卖出成交】';
export const PORTFOLIO_LABEL_AUCTION_PREVIEW_0922 = '【09:22 竞价纠偏】';
export const PORTFOLIO_LABEL_AUCTION_PREVIEW =
  '【次日 09:25 集合竞价执行指令】';
export const PORTFOLIO_LABEL_OVERNIGHT_FILL_RECEIPT =
  '【虚拟记账回执·隔夜竞价结算】';
export const PORTFOLIO_LABEL_REBALANCE_BATCH = '【组合调仓执行指令】';
export const PORTFOLIO_LABEL_REBALANCE_FILL_BATCH = '【组合批量虚拟成交】';
export const PORTFOLIO_LABEL_INTRADAY_RISK_RETREAT = '【盘中紧急风控撤退】';
export const PORTFOLIO_TIMEZONE_LABEL = ASIA_SHANGHAI_TIMEZONE;
export const AUCTION_ORDER_HINT = '先卖防御释放资金 → 再买目标标的';
export const REBALANCE_ORDER_HINT = '先卖释放资金 → 再买目标标的';
export const BROAD_INDEX_AUCTION_NOTE =
  '大盘进攻信号（000001.SH），供实盘自选宽基 ETF 按预计资金比例集合竞价下单';
export const OVERNIGHT_RECEIPT_NO_CHASE_NOTE =
  '仅作 09:25 开盘价虚拟记账，不作 09:35 追单依据';

const PORTFOLIO_EVENT_LABELS: Readonly<
  Record<PortfolioAlertEventCategory, string>
> = Object.freeze({
  [PORTFOLIO_ALERT_CATEGORY_BUY_INTENT]: PORTFOLIO_LABEL_BUY_INTENT,
  [PORTFOLIO_ALERT_CATEGORY_SELL_INTENT]: PORTFOLIO_LABEL_SELL_INTENT,
  [PORTFOLIO_ALERT_CATEGORY_RISK_EXIT]: PORTFOLIO_LABEL_RISK_EXIT,
  [PORTFOLIO_ALERT_CATEGORY_BUY_FILL]: PORTFOLIO_LABEL_BUY_FILL,
  [PORTFOLIO_ALERT_CATEGORY_SELL_FILL]: PORTFOLIO_LABEL_SELL_FILL,
  [PORTFOLIO_ALERT_CATEGORY_AUCTION_PREVIEW_0922]:
    PORTFOLIO_LABEL_AUCTION_PREVIEW_0922,
});

const CATEGORY_TITLE_PRIORITY: Readonly<
  Record<PortfolioAlertEventCategory, number>
> = Object.freeze({
  [PORTFOLIO_ALERT_CATEGORY_AUCTION_PREVIEW_0922]: 6,
  [PORTFOLIO_ALERT_CATEGORY_RISK_EXIT]: 5,
  [PORTFOLIO_ALERT_CATEGORY_SELL_FILL]: 4,
  [PORTFOLIO_ALERT_CATEGORY_BUY_FILL]: 3,
  [PORTFOLIO_ALERT_CATEGORY_SELL_INTENT]: 2,
  [PORTFOLIO_ALERT_CATEGORY_BUY_INTENT]: 1,
});

const MARKET_CLOSE_TICK_KIND = 'MARKET_CLOSE_1500';
const LOCALE_EN_US = 'en-US';
const PRICE_MIN_DECIMALS = 2;
const PRICE_MAX_DECIMALS = 3;
const YUAN_LI_ROUNDING_SCALE = 1_000;
const YUAN_LI_MAX_DECIMALS = 3;
const PERCENT_DECIMALS = 1;
const DAILY_PERIOD_LABEL = '日线';
const HOUR_PERIOD_SUFFIX = 'h';
const MINUTE_PERIOD_SUFFIX = 'm';
const ZERO_DECIMAL_SUFFIX = '0';
const DIRECTION_BUY_TEXT = '买入';
const DIRECTION_SELL_TEXT = '卖出';
const PIPE_SEP = ' | ';
const DETAIL_INDENT = '  ';
const MAX_BARK_DETAIL_LINES = 2;
const DAILY_CLOSE_SUFFIX = '（日线收盘）';
const DEFERRED_FILL_FEISHU_TAG = '（顺延成交）';
const DEFERRED_FILL_BARK_TAG = '[顺延]';
const URGENT_RISK_FEISHU_TAG = '紧急风控减仓';
const AUCTION_SELL_STEP_TITLE = '一、先卖防御释放资金：';
const AUCTION_BUY_STEP_TITLE = '二、再买目标标的：';
const REBALANCE_SELL_STEP_TITLE = '一、先卖释放资金：';
const REBALANCE_BUY_STEP_TITLE = '二、再买目标标的：';
const AUCTION_NO_FILL_NOTE =
  '本预推仅服务次日 09:25 前集合竞价，未计入当日成交';
const BARK_BROAD_INDEX_SHORT_NOTE = '大盘进攻信号→自选宽基ETF';
const ETF_SH_CODE_PATTERN = /^(50|51|52|56|58)\d{4}\.SH$/i;
const ETF_SZ_CODE_PATTERN = /^(15|16)\d{4}\.SZ$/i;

/**
 * 判断标的代码是否为 A 股场内 ETF/LOF（最小报价单位 0.001 元，价格强制保留 3 位小数）。
 */
export function isEtfSecurityCode(securityCode: string): boolean {
  const code = securityCode.trim();
  return ETF_SH_CODE_PATTERN.test(code) || ETF_SZ_CODE_PATTERN.test(code);
}

export interface PortfolioAlertRenderItem {
  readonly payload: PortfolioAlertPayloadV1;
  readonly securityName?: string;
  readonly strategyName?: string;
}

export interface RenderedPortfolioFeishuMessage {
  readonly title: string;
  readonly text: string;
  readonly group: string;
  readonly severity: NotificationSeverity;
  readonly isRiskPriority: boolean;
}

export interface RenderedPortfolioBarkMessage {
  readonly title: string;
  readonly text: string;
  readonly group: string;
  readonly level: BarkNotificationLevel;
  readonly severity: NotificationSeverity;
  readonly isRiskPriority: boolean;
}

export function portfolioEventLabelFor(
  category: PortfolioAlertEventCategory,
): string {
  return PORTFOLIO_EVENT_LABELS[category];
}

export function renderPortfolioFeishuMessage(
  items: readonly PortfolioAlertRenderItem[],
): RenderedPortfolioFeishuMessage {
  const isOvernightSettlementReceipt =
    items.length > 0 &&
    items.every((item) =>
      isOvernightAuctionSettlementFillPayload(item.payload),
    );
  const scene = resolveMultiSecurityScene(items, isOvernightSettlementReceipt);
  if (scene !== null) return renderMultiSecurityMessage(items, scene, 'feishu');

  const isRiskPriority = items.some((item) =>
    isPortfolioRiskPriorityPayload(item.payload),
  );

  const lead = selectLeadItem(items);
  const group = isRiskPriority
    ? PORTFOLIO_BARK_GROUP_RISK
    : PORTFOLIO_BARK_GROUP_TRADE;
  const primaryLabel = isOvernightSettlementReceipt
    ? PORTFOLIO_LABEL_OVERNIGHT_FILL_RECEIPT
    : portfolioEventLabelFor(lead.payload.eventCategory);
  const nameSeg = lead.securityName ? ` ${lead.securityName}` : '';
  const periodLabel = formatPeriod(lead.payload.period);
  const timeLabel = formatPortfolioTimeLabel(lead.payload);
  const title = `${primaryLabel} ${lead.payload.securityCode}${nameSeg}`;
  const header = `${title}${PIPE_SEP}${periodLabel}${PIPE_SEP}${timeLabel}`;

  const bodyLines: string[] = [header];
  if (isOvernightSettlementReceipt) {
    bodyLines.push(`${DETAIL_INDENT}${OVERNIGHT_RECEIPT_NO_CHASE_NOTE}`);
  }
  for (const item of items) {
    bodyLines.push(
      ...renderFeishuItemLines(item, isOvernightSettlementReceipt),
    );
  }

  const latestAccount = resolveLatestAccountSnapshot(items);
  if (latestAccount) {
    bodyLines.push(renderFeishuAccountSummary(latestAccount));
  }

  return {
    title,
    text: bodyLines.join('\n'),
    group,
    severity: isOvernightSettlementReceipt
      ? PORTFOLIO_SEVERITY_OPS
      : PORTFOLIO_SEVERITY_URGENT,
    isRiskPriority,
  };
}

export function renderPortfolioBarkMessage(
  items: readonly PortfolioAlertRenderItem[],
): RenderedPortfolioBarkMessage {
  const isOvernightSettlementReceipt =
    items.length > 0 &&
    items.every((item) =>
      isOvernightAuctionSettlementFillPayload(item.payload),
    );
  const scene = resolveMultiSecurityScene(items, isOvernightSettlementReceipt);
  if (scene !== null) return renderMultiSecurityMessage(items, scene, 'bark');

  const lead = selectLeadItem(items);
  const isRiskPriority = items.some((item) =>
    isPortfolioRiskPriorityPayload(item.payload),
  );
  const group = isRiskPriority
    ? PORTFOLIO_BARK_GROUP_RISK
    : PORTFOLIO_BARK_GROUP_TRADE;
  const primaryLabel = portfolioEventLabelFor(lead.payload.eventCategory);
  const nameSeg = lead.securityName ? ` ${lead.securityName}` : '';
  const title = `${primaryLabel} ${lead.payload.securityCode}${nameSeg}`;
  const periodLabel = formatPeriod(lead.payload.period);
  const timeLabel = formatPortfolioTimeLabel(lead.payload);

  const lines: string[] = [
    `${lead.payload.securityCode} ${periodLabel} ${timeLabel}`,
  ];
  const prioritizedItems = [...items].sort(
    (left, right) =>
      CATEGORY_TITLE_PRIORITY[right.payload.eventCategory] -
      CATEGORY_TITLE_PRIORITY[left.payload.eventCategory],
  );
  for (const item of prioritizedItems.slice(0, MAX_BARK_DETAIL_LINES)) {
    lines.push(renderBarkItemLine(item));
  }

  const latestAccount = resolveLatestAccountSnapshot(items);
  if (latestAccount) {
    lines.push(renderBarkAccountSummary(latestAccount));
  }

  return {
    title,
    text: lines.join('\n'),
    group,
    level: PORTFOLIO_BARK_LEVEL_TIME_SENSITIVE,
    severity: PORTFOLIO_SEVERITY_URGENT,
    isRiskPriority,
  };
}

function selectLeadItem(
  items: readonly PortfolioAlertRenderItem[],
): PortfolioAlertRenderItem {
  let lead = items[0];
  for (let i = 1; i < items.length; i += 1) {
    const current = items[i];
    if (
      CATEGORY_TITLE_PRIORITY[current.payload.eventCategory] >
      CATEGORY_TITLE_PRIORITY[lead.payload.eventCategory]
    ) {
      lead = current;
    }
  }
  return lead;
}

function renderFeishuItemLines(
  item: PortfolioAlertRenderItem,
  useOvernightReceiptLabel = false,
): string[] {
  const { payload } = item;
  const label = useOvernightReceiptLabel
    ? PORTFOLIO_LABEL_OVERNIGHT_FILL_RECEIPT
    : portfolioEventLabelFor(payload.eventCategory);
  const periodLabel = formatPeriod(payload.period);
  const strategyLabel = item.strategyName
    ? `${item.strategyName} (${payload.strategyId})`
    : payload.strategyId;

  if (payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_AUCTION_PREVIEW_0922) {
    const preview = payload.auctionPreview!;
    const head = `⚠️ ${label} ${payload.securityCode}${PIPE_SEP}策略 ${strategyLabel}`;
    const detailLines =
      preview.details.length > 0 ? preview.details : [preview.summary];
    return [
      head,
      ...detailLines.map((detail) => `${DETAIL_INDENT}- ${detail}`),
    ];
  }

  if (payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_RISK_EXIT) {
    const risk = payload.riskExit!;
    const headParts = [
      `🚨 ${label} ${DIRECTION_SELL_TEXT}`,
      `策略 ${strategyLabel}`,
      `周期 ${periodLabel}`,
    ];
    if (risk.urgentRiskCut) {
      headParts.push(URGENT_RISK_FEISHU_TAG);
    }
    const detailParts = [`出场类型 ${risk.exitKind}`, `原因 ${risk.reason}`];
    if (risk.triggerPrice !== undefined && risk.triggerPrice > 0) {
      detailParts.push(
        `触发价 ${formatPriceYuan(risk.triggerPrice, payload.securityCode)}`,
      );
    }
    if (risk.lockoutReason) {
      detailParts.push(`冷却锁 ${risk.lockoutReason}`);
    }
    return [
      headParts.join(PIPE_SEP),
      `${DETAIL_INDENT}${detailParts.join(PIPE_SEP)}`,
    ];
  }

  if (
    payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_BUY_FILL ||
    payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_SELL_FILL
  ) {
    const fill = payload.fill!;
    const direction =
      fill.side === PORTFOLIO_ALERT_SIDE_BUY
        ? DIRECTION_BUY_TEXT
        : DIRECTION_SELL_TEXT;
    const priceText = formatLiPriceYuan(
      BigInt(fill.priceLi),
      payload.securityCode,
    );
    const qtyText = fill.quantity.toLocaleString(LOCALE_EN_US);
    const deferredTag = fill.deferred ? DEFERRED_FILL_FEISHU_TAG : '';
    const head = `✔ ${label} ${direction} ${qtyText}股 @ ${priceText}${deferredTag}${PIPE_SEP}策略 ${strategyLabel}`;

    const detailParts = [
      `成交额 ¥${formatYuan(BigInt(fill.grossAmountLi))}`,
      `手续费 ¥${formatYuan(BigInt(fill.feesLi))}`,
      `净额 ¥${formatYuan(BigInt(fill.netAmountLi))}`,
      `成交时刻 ${formatShanghaiDateTimeString(new Date(fill.fillTime))}`,
    ];
    if (fill.originReason) {
      detailParts.push(`来源 ${fill.originReason}`);
    }
    return [head, `${DETAIL_INDENT}${detailParts.join(PIPE_SEP)}`];
  }

  const intent = payload.intent!;
  const direction =
    intent.side === PORTFOLIO_ALERT_SIDE_BUY
      ? DIRECTION_BUY_TEXT
      : DIRECTION_SELL_TEXT;
  const head = `▶ ${label} ${direction}${PIPE_SEP}策略 ${strategyLabel}${PIPE_SEP}周期 ${periodLabel}`;
  const detailParts: string[] = [];
  if (intent.referencePrice !== undefined && intent.referencePrice > 0) {
    detailParts.push(
      `参考价 ${formatPriceYuan(intent.referencePrice, payload.securityCode)}`,
    );
  }
  if (intent.targetWeight !== undefined) {
    detailParts.push(
      `目标仓位 ${(intent.targetWeight * 100).toFixed(PERCENT_DECIMALS)}%`,
    );
  }
  if (intent.scaleCurrentPosition !== undefined) {
    detailParts.push(
      `调仓比例 ${(intent.scaleCurrentPosition * 100).toFixed(PERCENT_DECIMALS)}%`,
    );
  }
  if (intent.stage) {
    detailParts.push(`阶段 ${intent.stage}`);
  }
  if (intent.reason) {
    detailParts.push(`原因 ${intent.reason}`);
  }
  if (intent.originPluginId) {
    detailParts.push(`插件 ${intent.originPluginId}`);
  }
  return detailParts.length > 0
    ? [head, `${DETAIL_INDENT}${detailParts.join(PIPE_SEP)}`]
    : [head];
}

function renderBarkItemLine(item: PortfolioAlertRenderItem): string {
  const { payload } = item;
  if (payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_AUCTION_PREVIEW_0922) {
    const preview = payload.auctionPreview!;
    return preview.details.length > 0
      ? preview.details.join(' | ')
      : preview.summary;
  }
  if (payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_RISK_EXIT) {
    const risk = payload.riskExit!;
    const parts = [
      `${DIRECTION_SELL_TEXT} ${risk.exitKind}`,
      risk.reason,
      ...(risk.triggerPrice !== undefined && risk.triggerPrice > 0
        ? [`@${formatPriceYuan(risk.triggerPrice, payload.securityCode)}`]
        : []),
      ...(risk.lockoutReason ? [`锁:${risk.lockoutReason}`] : []),
    ];
    return parts.join(' ');
  }

  if (
    payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_BUY_FILL ||
    payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_SELL_FILL
  ) {
    const fill = payload.fill!;
    const direction =
      fill.side === PORTFOLIO_ALERT_SIDE_BUY
        ? DIRECTION_BUY_TEXT
        : DIRECTION_SELL_TEXT;
    const parts = [
      `${direction}成交 ${fill.quantity}股 @${formatLiPriceYuan(BigInt(fill.priceLi), payload.securityCode)}`,
      `净额¥${formatYuan(BigInt(fill.netAmountLi))}`,
      `费¥${formatYuan(BigInt(fill.feesLi))}`,
      ...(fill.deferred ? [DEFERRED_FILL_BARK_TAG] : []),
    ];
    return parts.join(' ');
  }

  const intent = payload.intent!;
  const direction =
    intent.side === PORTFOLIO_ALERT_SIDE_BUY
      ? DIRECTION_BUY_TEXT
      : DIRECTION_SELL_TEXT;
  const parts = [`${direction}意图`];
  if (intent.referencePrice !== undefined && intent.referencePrice > 0) {
    parts.push(
      `@${formatPriceYuan(intent.referencePrice, payload.securityCode)}`,
    );
  }
  if (intent.targetWeight !== undefined) {
    parts.push(`仓位${Math.round(intent.targetWeight * 100)}%`);
  }
  if (intent.reason) {
    parts.push(intent.reason);
  }
  return parts.join(' ');
}

function resolveLatestAccountSnapshot(
  items: readonly PortfolioAlertRenderItem[],
): PortfolioAlertAccountSnapshotV1 | null {
  for (let i = items.length - 1; i >= 0; i -= 1) {
    const snap = items[i].payload.accountSnapshot;
    if (snap) {
      return snap;
    }
  }
  return null;
}

function renderFeishuAccountSummary(
  snap: PortfolioAlertAccountSnapshotV1,
): string {
  const parts = [
    `可用现金 ¥${formatYuan(BigInt(snap.totalPhysicalCashLi))}`,
    `持仓 ${snap.positionShares.toLocaleString(LOCALE_EN_US)}股`,
  ];
  if (snap.totalNavLi !== undefined) {
    parts.push(`总净值 ¥${formatYuan(BigInt(snap.totalNavLi))}`);
  }
  parts.push(`交易日 ${snap.tradingDay}`);
  return `账户摘要${PIPE_SEP}${parts.join(PIPE_SEP)}`;
}

function renderBarkAccountSummary(
  snap: PortfolioAlertAccountSnapshotV1,
): string {
  return `现金¥${formatYuan(BigInt(snap.totalPhysicalCashLi))} 持仓${snap.positionShares}股`;
}

function formatPortfolioTimeLabel(payload: PortfolioAlertPayloadV1): string {
  if (
    payload.period === PERIOD_MINUTES['1d'] &&
    payload.tickKind === MARKET_CLOSE_TICK_KIND
  ) {
    return `${payload.tradingDay}${DAILY_CLOSE_SUFFIX} ${PORTFOLIO_TIMEZONE_LABEL}`;
  }
  return `${formatShanghaiDateTimeString(new Date(payload.effectiveTime))} (${PORTFOLIO_TIMEZONE_LABEL})`;
}

function countDistinctSecurities(
  items: readonly PortfolioAlertRenderItem[],
): number {
  return new Set(items.map((item) => item.payload.securityCode)).size;
}

type MultiSecurityScene =
  | 'overnight_auction'
  | 'overnight_fill_receipt'
  | 'risk_retreat'
  | 'rebalance';

function resolveMultiSecurityScene(
  items: readonly PortfolioAlertRenderItem[],
  isOvernightSettlementReceipt: boolean,
): MultiSecurityScene | null {
  if (
    items.length > 0 &&
    items.every((i) => isOvernightAuctionIntentPayload(i.payload))
  ) {
    return 'overnight_auction';
  }
  if (isOvernightSettlementReceipt) {
    return 'overnight_fill_receipt';
  }
  if (countDistinctSecurities(items) <= 1) return null;
  if (items.every((i) => isPortfolioRiskPriorityPayload(i.payload)))
    return 'risk_retreat';
  return 'rebalance';
}

function partitionSellThenBuy(items: readonly PortfolioAlertRenderItem[]) {
  const sells: PortfolioAlertRenderItem[] = [];
  const buys: PortfolioAlertRenderItem[] = [];
  for (const item of items) {
    const p = item.payload;
    const isSell =
      p.eventCategory === PORTFOLIO_ALERT_CATEGORY_RISK_EXIT ||
      p.eventCategory === PORTFOLIO_ALERT_CATEGORY_SELL_INTENT ||
      p.eventCategory === PORTFOLIO_ALERT_CATEGORY_SELL_FILL ||
      p.intent?.side === PORTFOLIO_ALERT_SIDE_SELL ||
      p.fill?.side === PORTFOLIO_ALERT_SIDE_SELL;
    (isSell ? sells : buys).push(item);
  }
  const cmp = (a: PortfolioAlertRenderItem, b: PortfolioAlertRenderItem) =>
    CATEGORY_TITLE_PRIORITY[b.payload.eventCategory] -
      CATEGORY_TITLE_PRIORITY[a.payload.eventCategory] ||
    a.payload.securityCode.localeCompare(b.payload.securityCode);
  return { sells: sells.sort(cmp), buys: buys.sort(cmp) };
}

function renderMultiSecurityFeishuLine(
  item: PortfolioAlertRenderItem,
  scene: MultiSecurityScene,
): string {
  const { payload } = item;
  const nameSeg = item.securityName ? ` ${item.securityName}` : '';
  if (payload.fill) {
    const f = payload.fill;
    const dir =
      f.side === PORTFOLIO_ALERT_SIDE_BUY
        ? DIRECTION_BUY_TEXT
        : DIRECTION_SELL_TEXT;
    const price = formatLiPriceYuan(BigInt(f.priceLi), payload.securityCode);
    const qtyText = f.quantity.toLocaleString(LOCALE_EN_US);
    const deferredTag = f.deferred ? DEFERRED_FILL_FEISHU_TAG : '';
    if (scene === 'overnight_fill_receipt') {
      const posShares = payload.accountSnapshot?.positionShares;
      return [
        `• ${dir} ${payload.securityCode}${nameSeg} ${qtyText}股 @ ${price}${deferredTag}`,
        `成交额 ¥${formatYuan(BigInt(f.grossAmountLi))}`,
        ...(posShares !== undefined
          ? [`持仓 ${posShares.toLocaleString(LOCALE_EN_US)}股`]
          : []),
      ].join(PIPE_SEP);
    }
    return [
      `• ${dir} ${payload.securityCode}${nameSeg}`,
      `成交 ${qtyText}股 @ ${price}${deferredTag}`,
      `净额 ¥${formatYuan(BigInt(f.netAmountLi))}`,
      ...(f.originReason ? [`来源 ${f.originReason}`] : []),
    ].join(PIPE_SEP);
  }
  if (payload.riskExit) {
    const r = payload.riskExit;
    const prefix =
      scene === 'risk_retreat'
        ? `🚨 ${DIRECTION_SELL_TEXT}`
        : `• 🚨 ${DIRECTION_SELL_TEXT}`;
    return [
      `${prefix} ${payload.securityCode}${nameSeg}`,
      ...(r.triggerPrice
        ? [`触发价 ${formatPriceYuan(r.triggerPrice, payload.securityCode)}`]
        : []),
      `出场类型 ${r.exitKind}`,
      `原因 ${r.reason}`,
      ...(r.lockoutReason ? [`冷却锁 ${r.lockoutReason}`] : []),
    ].join(PIPE_SEP);
  }
  return renderAuctionItemFeishuLine(item);
}

function renderMultiSecurityBarkToken(item: PortfolioAlertRenderItem): string {
  const { payload } = item;
  if (payload.fill) {
    return `${payload.securityCode} ${payload.fill.quantity}股@${formatLiPriceYuan(BigInt(payload.fill.priceLi), payload.securityCode)}`;
  }
  const p = payload.riskExit?.triggerPrice ?? payload.intent?.referencePrice;
  const pTag = p && p > 0 ? `@${formatPriceYuan(p, payload.securityCode)}` : '';
  const wTag =
    payload.intent?.targetWeight !== undefined
      ? ` ${Math.round(payload.intent.targetWeight * 100)}%`
      : '';
  return `${payload.securityCode}${pTag}${wTag}`;
}

function renderMultiSecurityMessage(
  items: readonly PortfolioAlertRenderItem[],
  scene: MultiSecurityScene,
  target: 'feishu' | 'bark',
): RenderedPortfolioBarkMessage & RenderedPortfolioFeishuMessage {
  const { sells, buys } = partitionSellThenBuy(items);
  const lead = sells[0] ?? buys[0] ?? items[0];
  const count = countDistinctSecurities(items);
  const periodLabel = formatPeriod(lead.payload.period);
  const timeLabel = formatPortfolioTimeLabel(lead.payload);
  const isRiskPriority =
    scene === 'risk_retreat' ||
    (scene === 'rebalance' &&
      items.some((i) => isPortfolioRiskPriorityPayload(i.payload)));
  const group = isRiskPriority
    ? PORTFOLIO_BARK_GROUP_RISK
    : PORTFOLIO_BARK_GROUP_TRADE;
  const allFills = items.every(
    (i) =>
      i.payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_BUY_FILL ||
      i.payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_SELL_FILL,
  );
  const title =
    scene === 'overnight_auction'
      ? `${PORTFOLIO_LABEL_AUCTION_PREVIEW} ${lead.payload.tradingDay}`
      : scene === 'overnight_fill_receipt'
        ? `${PORTFOLIO_LABEL_OVERNIGHT_FILL_RECEIPT} ${lead.payload.tradingDay}`
        : `${scene === 'risk_retreat' ? PORTFOLIO_LABEL_INTRADAY_RISK_RETREAT : allFills ? PORTFOLIO_LABEL_REBALANCE_FILL_BATCH : PORTFOLIO_LABEL_REBALANCE_BATCH} ${count}只标的`;

  const lines: string[] = [];
  if (target === 'feishu') {
    if (scene === 'overnight_fill_receipt') {
      lines.push(`${PORTFOLIO_LABEL_OVERNIGHT_FILL_RECEIPT} ${timeLabel}`);
      for (const item of [...sells, ...buys]) {
        lines.push(renderMultiSecurityFeishuLine(item, scene));
      }
      const latestAccount = resolveLatestAccountSnapshot(items);
      if (latestAccount) {
        const parts = [
          `可用现金 ¥${formatYuan(BigInt(latestAccount.totalPhysicalCashLi))}`,
        ];
        if (latestAccount.totalNavLi !== undefined) {
          parts.push(`总净值 ¥${formatYuan(BigInt(latestAccount.totalNavLi))}`);
        }
        lines.push(`账户摘要${PIPE_SEP}${parts.join(PIPE_SEP)}`);
      }
      lines.push(OVERNIGHT_RECEIPT_NO_CHASE_NOTE);
      return {
        title,
        text: lines.join('\n'),
        group,
        level: PORTFOLIO_BARK_LEVEL_TIME_SENSITIVE,
        severity: PORTFOLIO_SEVERITY_OPS,
        isRiskPriority: false,
      };
    }
    const hint =
      scene === 'overnight_auction'
        ? `${AUCTION_ORDER_HINT}${PIPE_SEP}${timeLabel}${PIPE_SEP}${AUCTION_NO_FILL_NOTE}`
        : `${scene === 'rebalance' ? `${REBALANCE_ORDER_HINT}${PIPE_SEP}` : ''}${periodLabel}${PIPE_SEP}${timeLabel}`;
    lines.push(`${title}${PIPE_SEP}${hint}`);
    const [sellStep, buyStep] =
      scene === 'overnight_auction'
        ? [AUCTION_SELL_STEP_TITLE, AUCTION_BUY_STEP_TITLE]
        : scene === 'rebalance'
          ? [REBALANCE_SELL_STEP_TITLE, REBALANCE_BUY_STEP_TITLE]
          : [];
    for (const [groupItems, stepTitle] of [
      [sells, sellStep],
      [buys, buyStep],
    ] as const) {
      if (groupItems.length === 0) continue;
      if (stepTitle) lines.push(stepTitle);
      for (const item of groupItems)
        lines.push(renderMultiSecurityFeishuLine(item, scene));
    }
  } else {
    if (scene === 'overnight_fill_receipt') {
      lines.push(`${timeLabel}`);
      if (sells.length > 0)
        lines.push(
          `先卖: ${sells.map(renderMultiSecurityBarkToken).join(' / ')}`,
        );
      if (buys.length > 0)
        lines.push(
          `再买: ${buys.map(renderMultiSecurityBarkToken).join(' / ')}`,
        );
      const latestAccount = resolveLatestAccountSnapshot(items);
      if (latestAccount) {
        lines.push(
          `现金¥${formatYuan(BigInt(latestAccount.totalPhysicalCashLi))}${latestAccount.totalNavLi !== undefined ? ` 净值¥${formatYuan(BigInt(latestAccount.totalNavLi))}` : ''}`,
        );
      }
      return {
        title,
        text: lines.join('\n'),
        group,
        level: PORTFOLIO_BARK_LEVEL_TIME_SENSITIVE,
        severity: PORTFOLIO_SEVERITY_OPS,
        isRiskPriority: false,
      };
    }
    lines.push(
      scene === 'overnight_auction'
        ? `${AUCTION_ORDER_HINT} (${lead.payload.tradingDay}${DAILY_CLOSE_SUFFIX} ${PORTFOLIO_TIMEZONE_LABEL})`
        : `${scene === 'rebalance' ? `${REBALANCE_ORDER_HINT} ` : ''}${periodLabel} ${timeLabel}`,
    );
    const toToken =
      scene === 'overnight_auction'
        ? renderAuctionItemBarkLine
        : renderMultiSecurityBarkToken;
    if (scene === 'risk_retreat') {
      lines.push(
        `紧急撤退(${count}只): ${[...sells, ...buys].map(toToken).join(' / ')}`,
      );
      const reason =
        lead.payload.riskExit?.reason ?? lead.payload.intent?.reason;
      if (reason) lines.push(`原因 ${reason}`);
    } else if (
      scene === 'overnight_auction' &&
      sells.length + buys.length <= MAX_BARK_DETAIL_LINES
    ) {
      for (const item of [...sells, ...buys]) lines.push(toToken(item));
    } else {
      const [sPrefix, bPrefix] =
        scene === 'rebalance' ? ['先卖: ', '再买: '] : ['', ''];
      if (sells.length > 0)
        lines.push(`${sPrefix}${sells.map(toToken).join(' / ')}`);
      if (buys.length > 0)
        lines.push(`${bPrefix}${buys.map(toToken).join(' / ')}`);
    }
  }
  const latestAccount = resolveLatestAccountSnapshot(items);
  if (latestAccount) {
    lines.push(
      target === 'feishu'
        ? renderFeishuAccountSummary(latestAccount)
        : renderBarkAccountSummary(latestAccount),
    );
  }
  return {
    title,
    text: lines.join('\n'),
    group,
    level: PORTFOLIO_BARK_LEVEL_TIME_SENSITIVE,
    severity: PORTFOLIO_SEVERITY_URGENT,
    isRiskPriority,
  };
}

function resolveCapitalRatioPercentText(
  intent: NonNullable<PortfolioAlertPayloadV1['intent']>,
): string | undefined {
  const ratio = intent.estimatedCapitalRatio ?? intent.targetWeight;
  if (ratio === undefined || !Number.isFinite(ratio)) {
    return undefined;
  }
  return `${(ratio * 100).toFixed(PERCENT_DECIMALS)}%`;
}

function renderAuctionItemFeishuLine(item: PortfolioAlertRenderItem): string {
  const { payload } = item;
  const intent = payload.intent!;
  const nameSeg = item.securityName ? ` ${item.securityName}` : '';
  const direction =
    intent.side === PORTFOLIO_ALERT_SIDE_SELL
      ? DIRECTION_SELL_TEXT
      : DIRECTION_BUY_TEXT;
  const parts: string[] = [`• ${direction} ${payload.securityCode}${nameSeg}`];
  if (intent.targetWeight !== undefined) {
    parts.push(
      `目标权重 ${(intent.targetWeight * 100).toFixed(PERCENT_DECIMALS)}%`,
    );
  }
  const capitalRatioText = resolveCapitalRatioPercentText(intent);
  if (capitalRatioText !== undefined) {
    parts.push(`预计资金比例 ${capitalRatioText}`);
  }
  if (intent.signalIndexProxy) {
    parts.push(BROAD_INDEX_AUCTION_NOTE);
    if (intent.estimatedShares !== undefined && intent.estimatedShares > 0) {
      parts.push(
        `指数参考单位 ${intent.estimatedShares.toLocaleString(LOCALE_EN_US)}`,
      );
    }
  } else if (
    intent.estimatedShares !== undefined &&
    intent.estimatedShares > 0
  ) {
    parts.push(
      `参考股数 ${intent.estimatedShares.toLocaleString(LOCALE_EN_US)}股`,
    );
  }
  if (intent.estimatedAmountLi !== undefined) {
    parts.push(`预计金额 ¥${formatYuan(BigInt(intent.estimatedAmountLi))}`);
  }
  if (intent.referencePrice !== undefined && intent.referencePrice > 0) {
    parts.push(
      `收盘参考价 ${formatPriceYuan(intent.referencePrice, payload.securityCode)}`,
    );
  }
  if (intent.reason) {
    parts.push(`信号 ${intent.reason}`);
  }
  return parts.join(PIPE_SEP);
}

function renderAuctionItemBarkLine(item: PortfolioAlertRenderItem): string {
  const { payload } = item;
  const intent = payload.intent!;
  const nameSeg = item.securityName ? ` ${item.securityName}` : '';
  const direction = intent.side === PORTFOLIO_ALERT_SIDE_SELL ? '先卖' : '再买';
  const ratioText = resolveCapitalRatioPercentText(intent);
  if (intent.signalIndexProxy) {
    return `${direction} ${payload.securityCode}(${BARK_BROAD_INDEX_SHORT_NOTE})${ratioText ? ` 资金${ratioText}` : ''}`;
  }
  const parts = [`${direction} ${payload.securityCode}${nameSeg}`];
  if (intent.targetWeight !== undefined) {
    parts.push(`权重${Math.round(intent.targetWeight * 100)}%`);
  }
  if (intent.estimatedShares !== undefined && intent.estimatedShares > 0) {
    parts.push(`${intent.estimatedShares}股`);
  }
  if (ratioText !== undefined) {
    parts.push(`资金${ratioText}`);
  }
  return parts.join(' ');
}

function formatPriceYuan(yuan: number, securityCode?: string): string {
  const text3 = yuan.toFixed(PRICE_MAX_DECIMALS);
  if (securityCode && isEtfSecurityCode(securityCode)) {
    return text3;
  }
  return text3.endsWith(ZERO_DECIMAL_SUFFIX)
    ? yuan.toFixed(PRICE_MIN_DECIMALS)
    : text3;
}

function formatLiPriceYuan(priceLi: bigint, securityCode?: string): string {
  return formatPriceYuan(liToYuan(priceLi), securityCode);
}

/** 厘 → 元展示（整数省小数；非整数保留至厘位）。 */
export function formatYuan(li: bigint): string {
  if (li < 0n) {
    return `-${formatYuan(-li)}`;
  }
  const yuan = liToYuan(li);
  const rounded =
    Math.round(yuan * YUAN_LI_ROUNDING_SCALE) / YUAN_LI_ROUNDING_SCALE;
  const text = Number.isInteger(rounded)
    ? String(rounded)
    : rounded
        .toFixed(YUAN_LI_MAX_DECIMALS)
        .replace(/0+$/, '')
        .replace(/\.$/, '');
  const [intPart, decimalPart] = text.split('.');
  const withCommas = Number(intPart).toLocaleString(LOCALE_EN_US);
  return decimalPart ? `${withCommas}.${decimalPart}` : withCommas;
}

/** 周期标签（分钟 / 小时 / 日线）。 */
export function formatPeriod(period: unknown): string {
  if (typeof period !== 'number') return '';
  if (period >= PERIOD_MINUTES['1d']) {
    return period % PERIOD_MINUTES['1d'] === 0
      ? DAILY_PERIOD_LABEL
      : `${period}${MINUTE_PERIOD_SUFFIX}`;
  }
  if (period >= MINUTES_PER_HOUR) {
    return period % MINUTES_PER_HOUR === 0
      ? `${period / MINUTES_PER_HOUR}${HOUR_PERIOD_SUFFIX}`
      : `${period}${MINUTE_PERIOD_SUFFIX}`;
  }
  return `${period}${MINUTE_PERIOD_SUFFIX}`;
}
