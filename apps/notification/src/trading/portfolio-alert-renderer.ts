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
import { formatShanghaiDateTimeString, MINUTES_PER_HOUR } from '@app/timezone';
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
export const PORTFOLIO_LABEL_AUCTION_PREVIEW =
  '【次日 09:25 集合竞价执行指令】';
export const PORTFOLIO_LABEL_OVERNIGHT_FILL_RECEIPT =
  '【虚拟记账回执·隔夜竞价结算】';
export const AUCTION_ORDER_HINT = '先卖防御释放资金 → 再买目标标的';
export const BROAD_INDEX_AUCTION_NOTE =
  '大盘进攻信号（000001.SH），供实盘自选宽基 ETF 按预计资金比例集合竞价下单';
export const OVERNIGHT_RECEIPT_NO_CHASE_NOTE =
  '仅做隔夜 09:30 开盘价虚拟记账回执，不作为 09:35 追单依据';

const PORTFOLIO_EVENT_LABELS: Readonly<
  Record<PortfolioAlertEventCategory, string>
> = Object.freeze({
  [PORTFOLIO_ALERT_CATEGORY_BUY_INTENT]: PORTFOLIO_LABEL_BUY_INTENT,
  [PORTFOLIO_ALERT_CATEGORY_SELL_INTENT]: PORTFOLIO_LABEL_SELL_INTENT,
  [PORTFOLIO_ALERT_CATEGORY_RISK_EXIT]: PORTFOLIO_LABEL_RISK_EXIT,
  [PORTFOLIO_ALERT_CATEGORY_BUY_FILL]: PORTFOLIO_LABEL_BUY_FILL,
  [PORTFOLIO_ALERT_CATEGORY_SELL_FILL]: PORTFOLIO_LABEL_SELL_FILL,
});

const CATEGORY_TITLE_PRIORITY: Readonly<
  Record<PortfolioAlertEventCategory, number>
> = Object.freeze({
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
const AUCTION_NO_FILL_NOTE =
  '本预推仅服务次日 09:25 前集合竞价，未计入当日成交';
const BARK_BROAD_INDEX_SHORT_NOTE = '大盘进攻信号→自选宽基ETF';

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
  if (
    items.length > 0 &&
    items.every((item) => isOvernightAuctionIntentPayload(item.payload))
  ) {
    return renderOvernightAuctionFeishuMessage(items);
  }

  const isRiskPriority = items.some((item) =>
    isPortfolioRiskPriorityPayload(item.payload),
  );
  const isOvernightSettlementReceipt =
    items.length > 0 &&
    items.every((item) =>
      isOvernightAuctionSettlementFillPayload(item.payload),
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
  if (
    items.length > 0 &&
    items.every((item) => isOvernightAuctionIntentPayload(item.payload))
  ) {
    return renderOvernightAuctionBarkMessage(items);
  }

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
      detailParts.push(`触发价 ${formatPriceYuan(risk.triggerPrice)}`);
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
    const priceText = formatLiPriceYuan(BigInt(fill.priceLi));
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
    detailParts.push(`参考价 ${formatPriceYuan(intent.referencePrice)}`);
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
  if (payload.eventCategory === PORTFOLIO_ALERT_CATEGORY_RISK_EXIT) {
    const risk = payload.riskExit!;
    const parts = [
      `${DIRECTION_SELL_TEXT} ${risk.exitKind}`,
      risk.reason,
      ...(risk.triggerPrice !== undefined && risk.triggerPrice > 0
        ? [`@${formatPriceYuan(risk.triggerPrice)}`]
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
      `${direction}成交 ${fill.quantity}股 @${formatLiPriceYuan(BigInt(fill.priceLi))}`,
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
    parts.push(`@${formatPriceYuan(intent.referencePrice)}`);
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
    return `${payload.tradingDay}${DAILY_CLOSE_SUFFIX}`;
  }
  return formatShanghaiDateTimeString(new Date(payload.effectiveTime));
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

function sortAuctionPreviewItems(items: readonly PortfolioAlertRenderItem[]): {
  readonly sells: readonly PortfolioAlertRenderItem[];
  readonly buys: readonly PortfolioAlertRenderItem[];
} {
  const sells: PortfolioAlertRenderItem[] = [];
  const buys: PortfolioAlertRenderItem[] = [];
  for (const item of items) {
    if (item.payload.intent?.side === PORTFOLIO_ALERT_SIDE_SELL) {
      sells.push(item);
    } else {
      buys.push(item);
    }
  }
  const bySecurity = (
    left: PortfolioAlertRenderItem,
    right: PortfolioAlertRenderItem,
  ): number =>
    left.payload.securityCode.localeCompare(right.payload.securityCode);
  sells.sort(bySecurity);
  buys.sort(bySecurity);
  return { sells, buys };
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
    parts.push(`收盘参考价 ${formatPriceYuan(intent.referencePrice)}`);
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

function renderOvernightAuctionFeishuMessage(
  items: readonly PortfolioAlertRenderItem[],
): RenderedPortfolioFeishuMessage {
  const lead = items[0];
  const tradingDay = lead.payload.tradingDay;
  const title = `${PORTFOLIO_LABEL_AUCTION_PREVIEW} ${tradingDay}`;
  const bodyLines: string[] = [
    `${title}${PIPE_SEP}${AUCTION_ORDER_HINT}${PIPE_SEP}${AUCTION_NO_FILL_NOTE}`,
  ];
  const { sells, buys } = sortAuctionPreviewItems(items);
  if (sells.length > 0) {
    bodyLines.push(AUCTION_SELL_STEP_TITLE);
    for (const sellItem of sells) {
      bodyLines.push(renderAuctionItemFeishuLine(sellItem));
    }
  }
  if (buys.length > 0) {
    bodyLines.push(AUCTION_BUY_STEP_TITLE);
    for (const buyItem of buys) {
      bodyLines.push(renderAuctionItemFeishuLine(buyItem));
    }
  }
  const latestAccount = resolveLatestAccountSnapshot(items);
  if (latestAccount) {
    bodyLines.push(renderFeishuAccountSummary(latestAccount));
  }
  return {
    title,
    text: bodyLines.join('\n'),
    group: PORTFOLIO_BARK_GROUP_TRADE,
    severity: PORTFOLIO_SEVERITY_URGENT,
    isRiskPriority: false,
  };
}

function renderOvernightAuctionBarkMessage(
  items: readonly PortfolioAlertRenderItem[],
): RenderedPortfolioBarkMessage {
  const lead = items[0];
  const title = `${PORTFOLIO_LABEL_AUCTION_PREVIEW} ${lead.payload.tradingDay}`;
  const { sells, buys } = sortAuctionPreviewItems(items);
  const ordered = [...sells, ...buys];
  const lines: string[] = [
    `${AUCTION_ORDER_HINT} (${lead.payload.tradingDay}${DAILY_CLOSE_SUFFIX})`,
  ];
  for (const item of ordered.slice(0, MAX_BARK_DETAIL_LINES)) {
    lines.push(renderAuctionItemBarkLine(item));
  }
  const latestAccount = resolveLatestAccountSnapshot(items);
  if (latestAccount) {
    lines.push(renderBarkAccountSummary(latestAccount));
  }
  return {
    title,
    text: lines.join('\n'),
    group: PORTFOLIO_BARK_GROUP_TRADE,
    level: PORTFOLIO_BARK_LEVEL_TIME_SENSITIVE,
    severity: PORTFOLIO_SEVERITY_URGENT,
    isRiskPriority: false,
  };
}

function formatPriceYuan(yuan: number): string {
  const text3 = yuan.toFixed(PRICE_MAX_DECIMALS);
  return text3.endsWith(ZERO_DECIMAL_SUFFIX)
    ? yuan.toFixed(PRICE_MIN_DECIMALS)
    : text3;
}

function formatLiPriceYuan(priceLi: bigint): string {
  return formatPriceYuan(liToYuan(priceLi));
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
