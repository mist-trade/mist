/**
 * 交易手册渲染（REQ-MSG-01..03，design 第六节）：交易层产出的最终投递内容。
 * 归属 libs/strategy（REQ-FACADE-05：门面的报告与线上投递消息同源渲染，
 * 严禁两份消息模板）；app 层（apps/notification）仅做信号实体的适配桥。
 */
import {
  formatShanghaiDateString,
  formatShanghaiDateTimeString,
  MINUTES_PER_HOUR,
} from '@app/timezone';
import { PERIOD_MINUTES } from '@app/constants';
import { ORDER_SIDES } from '../strategy.constants';
import { liToYuan } from '../trading-shared/money';
import type {
  SignalContributor,
  TradingDecision,
} from '../trading-shared/domain.types';
import { resolveIntent } from './rules';

const RESONANCE_SEPARATOR = ' + ';
const TRACE_JOINER = ' → ';
const TRACE_SUFFIX_PASS = ' ✓';
const INTENT_EXIT = 'EXIT';

/**
 * 紧凑 trace 链（2026-11-24 定稿）：每个节点 `短名 ✓`，' → ' 连接。
 * 节点短名取 trace.name，缺省回退 pluginId（剥 'plugin.' 前缀）；
 * 无 trace → 返回 null，消息回退无链格式。
 * 入参为 trace 容器（app 层传实体 decisionTrace 字段，保持域核心与持久化类型解耦）。
 */
export function renderTraceChainOf(decisionTrace: unknown): string | null {
  const trace = (decisionTrace as { trace?: unknown } | null | undefined)
    ?.trace;
  if (!Array.isArray(trace) || trace.length === 0) return null;
  const segments: string[] = [];
  for (const item of trace) {
    if (
      !item ||
      typeof item !== 'object' ||
      (item as { passed?: unknown }).passed === false
    ) {
      continue;
    }
    const rawName =
      typeof item.name === 'string' && item.name.length > 0
        ? item.name
        : typeof item.pluginId === 'string'
          ? item.pluginId.replace(/^plugin\./, '')
          : null;
    if (!rawName) continue;
    segments.push(`${rawName}${TRACE_SUFFIX_PASS}`);
  }
  return segments.length > 0 ? segments.join(TRACE_JOINER) : null;
}

export interface TradingManualInput {
  readonly securityCode: string;
  readonly securityName: string;
  readonly effectiveTime: Date;
  readonly decision: TradingDecision;
  readonly securityId?: number;
  readonly isDailyClose?: boolean;
}

export function buildTradingManual(input: TradingManualInput): string {
  const { decision } = input;
  const header = buildHeader(input);
  const lines = [
    ...decision.instructions.map((i) => renderInstruction(i)),
    ...decision.rejections.map((r) => renderRejection(r)),
  ];
  return [header, ...lines].join('\n');
}

function buildHeader(input: TradingManualInput): string {
  const { decision } = input;
  const name = input.securityName ? ` ${input.securityName}` : '';
  const cash = formatYuan(decision.accountAfter.cashLi);
  const positions = decision.accountAfter.positions;
  const holding =
    typeof input.securityId === 'number'
      ? positions.get(input.securityId)
      : positions.size === 1
        ? [...positions.values()][0]
        : undefined;
  const holdingSeg = holding
    ? ` / 持仓 ${holding.holdingQuantity.toLocaleString('en-US')}股 @ ${liToYuan(holding.costPriceLi).toFixed(2)}`
    : ' / 空仓';
  const timeSegment =
    input.isDailyClose === true
      ? `${formatShanghaiDateString(input.effectiveTime)}（日线收盘）`
      : formatShanghaiDateTimeString(input.effectiveTime);
  return `[Mist 交易手册] ${input.securityCode}${name} | ${timeSegment} ｜ 账户 可用 ${cash}${holdingSeg}`;
}

function formatContributorSummary(contributor: SignalContributor): string {
  return [
    contributor.attribution.strategyName,
    contributor.attribution.periodLabel,
    contributor.signalType,
  ]
    .filter(Boolean)
    .join(' ');
}

function formatContributorTraceLines(
  contributors: readonly SignalContributor[],
): string {
  const lines: string[] = [];
  for (let idx = 0; idx < contributors.length; idx++) {
    const contributor = contributors[idx];
    if (!contributor.attribution.traceChain) continue;
    const label = [
      contributor.attribution.strategyName,
      contributor.attribution.periodLabel,
    ]
      .filter(Boolean)
      .join(' ');
    const prefix = label ? `[${idx + 1}] ${label}: ` : `[${idx + 1}] `;
    lines.push(`    ${prefix}${contributor.attribution.traceChain}`);
  }
  return lines.length > 0 ? `\n${lines.join('\n')}` : '';
}

function renderInstruction(i: TradingDecision['instructions'][number]): string {
  const direction = i.action === ORDER_SIDES.SELL ? '卖出' : '买入';
  const amountText = `${direction} ${i.quantity.toLocaleString('en-US')}股 @ ${i.referencePrice.toFixed(2)} ≈ ${formatYuan(i.estimatedValueLi)}`;

  if (i.contributors && i.contributors.length > 1) {
    const summary = i.contributors
      .map(formatContributorSummary)
      .join(RESONANCE_SEPARATOR);
    const chain = formatContributorTraceLines(i.contributors);
    return `▶ ${amountText} ｜ 共振(${i.contributors.length}): ${summary}${chain}`;
  }

  const strategyName = i.attribution.strategyName || '';
  const periodLabel = i.attribution.periodLabel || '';
  const seg = [strategyName, periodLabel, i.reason].filter(Boolean).join(' ');
  const chain = i.attribution.traceChain
    ? `\n    ${i.attribution.traceChain}`
    : '';
  return `▶ ${amountText} ｜ ${seg}${chain}`;
}

function renderRejection(r: TradingDecision['rejections'][number]): string {
  const signal = r.signal;
  const direction =
    resolveIntent(signal.signal) === INTENT_EXIT ? '卖出' : '买入';

  if (r.contributors && r.contributors.length > 1) {
    const summary = r.contributors
      .map(formatContributorSummary)
      .join(RESONANCE_SEPARATOR);
    const chain = formatContributorTraceLines(r.contributors);
    return `✗ ${direction}已拒绝：${r.reason}（${r.detail}）｜ 共振(${r.contributors.length}): ${summary}${chain}`;
  }

  const strategyName = signal.attribution.strategyName || '';
  const periodLabel = signal.attribution.periodLabel || '';
  const seg = [strategyName, periodLabel, signal.signal.signalType]
    .filter(Boolean)
    .join(' ');
  const chain = signal.attribution.traceChain
    ? ` ｜ ${signal.attribution.traceChain}`
    : '';
  return `✗ ${direction}已拒绝：${r.reason}（${r.detail}）｜ ${seg}${chain}`;
}

/** 厘 → 元展示（整数省小数；非整数保留至厘位）。 */
export function formatYuan(li: bigint): string {
  if (li < 0n) {
    return `-${formatYuan(-li)}`;
  }
  const yuan = liToYuan(li);
  const rounded = Math.round(yuan * 1000) / 1000;
  const text = Number.isInteger(rounded)
    ? String(rounded)
    : rounded.toFixed(3).replace(/0+$/, '').replace(/\.$/, '');
  const [intPart, decimalPart] = text.split('.');
  const withCommas = Number(intPart).toLocaleString('en-US');
  return decimalPart ? `${withCommas}.${decimalPart}` : withCommas;
}

/** 周期标签（自 notification-envelope 迁入）。 */
export function formatPeriod(period: unknown): string {
  if (typeof period !== 'number') return '';
  if (period >= PERIOD_MINUTES['1d'])
    return period % PERIOD_MINUTES['1d'] === 0 ? '日线' : `${period}m`;
  if (period >= MINUTES_PER_HOUR)
    return period % MINUTES_PER_HOUR === 0
      ? `${period / MINUTES_PER_HOUR}h`
      : `${period}m`;
  return `${period}m`;
}
