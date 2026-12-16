import {
  ASIA_SHANGHAI_TIMEZONE,
  formatShanghaiDateString,
  formatShanghaiDateTimeSecondsString,
} from '@app/timezone';

export const DIAGNOSTICS_TIMEZONE_LABEL = ASIA_SHANGHAI_TIMEZONE;

export interface DeliveryTimingContext {
  readonly enqueuedAtMs?: number;
  readonly dequeuedAtMs?: number;
}

export interface DeliveryLatencyDiagnostics {
  readonly barCloseAt: string;
  readonly signalAt: string;
  readonly queuedMs: number | null;
  readonly signalToQueueMs?: number | null;
  readonly processMs?: number | null;
  readonly httpMs?: number;
  readonly timezone?: string;
}

export function formatBarCloseLabel(
  effectiveTime: Date,
  isDailyClose: boolean,
): string {
  return isDailyClose
    ? `${formatShanghaiDateString(effectiveTime)}（日线收盘）`
    : formatShanghaiDateTimeSecondsString(effectiveTime);
}

export function buildPreSendDiagnostics(params: {
  effectiveTime: Date;
  isDailyClose: boolean;
  signalAt: Date;
  timing?: DeliveryTimingContext;
  nowMs?: number;
  includeSegments?: boolean;
}): Omit<DeliveryLatencyDiagnostics, 'httpMs'> {
  const {
    effectiveTime,
    isDailyClose,
    signalAt,
    timing,
    nowMs,
    includeSegments,
  } = params;
  const hasEnqueuedAt =
    typeof timing?.enqueuedAtMs === 'number' &&
    Number.isFinite(timing.enqueuedAtMs);
  const hasDequeuedAt =
    typeof timing?.dequeuedAtMs === 'number' &&
    Number.isFinite(timing.dequeuedAtMs);
  const resolvedNowMs = nowMs ?? Date.now();
  const dequeuedAtMs = hasDequeuedAt ? timing!.dequeuedAtMs! : resolvedNowMs;
  const base: Omit<DeliveryLatencyDiagnostics, 'httpMs'> = {
    barCloseAt: formatBarCloseLabel(effectiveTime, isDailyClose),
    signalAt: formatShanghaiDateTimeSecondsString(signalAt),
    queuedMs: hasEnqueuedAt
      ? Math.max(0, dequeuedAtMs - timing!.enqueuedAtMs!)
      : null,
  };
  if (!includeSegments) return base;
  return {
    ...base,
    signalToQueueMs: hasEnqueuedAt
      ? Math.max(0, timing!.enqueuedAtMs! - signalAt.getTime())
      : null,
    processMs: hasDequeuedAt ? Math.max(0, resolvedNowMs - dequeuedAtMs) : null,
    timezone: DIAGNOSTICS_TIMEZONE_LABEL,
  };
}

export function formatDiagnosticsFooter(
  diag: Omit<DeliveryLatencyDiagnostics, 'httpMs'>,
): string {
  return [
    '⏱ 诊断',
    `闭合 ${diag.barCloseAt}`,
    `信号 ${diag.signalAt}`,
    `排队 ${diag.queuedMs !== null ? `${diag.queuedMs}ms` : 'N/A'}`,
    ...(diag.signalToQueueMs != null ? [`入队 ${diag.signalToQueueMs}ms`] : []),
    ...(diag.processMs != null ? [`渲染 ${diag.processMs}ms`] : []),
    ...(diag.timezone ? [diag.timezone] : []),
  ].join(' | ');
}

export function formatDiagnosticsLogFields(
  diag: DeliveryLatencyDiagnostics,
): string {
  return [
    `barCloseAt="${diag.barCloseAt}"`,
    `signalAt="${diag.signalAt}"`,
    `queuedMs=${diag.queuedMs ?? 'na'}`,
    `httpMs=${diag.httpMs ?? 'na'}`,
    ...(diag.signalToQueueMs != null
      ? [`signalToQueueMs=${diag.signalToQueueMs}`]
      : []),
    ...(diag.processMs != null ? [`processMs=${diag.processMs}`] : []),
    ...(diag.timezone ? [`tz="${diag.timezone}"`] : []),
  ].join(' ');
}
