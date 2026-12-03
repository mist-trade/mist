import {
  formatShanghaiDateString,
  formatShanghaiDateTimeSecondsString,
} from '@app/timezone';

export interface DeliveryTimingContext {
  readonly enqueuedAtMs?: number;
  readonly dequeuedAtMs?: number;
}

export interface DeliveryLatencyDiagnostics {
  readonly barCloseAt: string;
  readonly signalAt: string;
  readonly queuedMs: number | null;
  readonly httpMs?: number;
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
}): Omit<DeliveryLatencyDiagnostics, 'httpMs'> {
  const { effectiveTime, isDailyClose, signalAt, timing, nowMs } = params;
  const hasEnqueuedAt =
    typeof timing?.enqueuedAtMs === 'number' &&
    Number.isFinite(timing.enqueuedAtMs);
  const dequeuedAtMs =
    typeof timing?.dequeuedAtMs === 'number' &&
    Number.isFinite(timing.dequeuedAtMs)
      ? timing.dequeuedAtMs
      : (nowMs ?? Date.now());
  const queuedMs = hasEnqueuedAt
    ? Math.max(0, dequeuedAtMs - timing!.enqueuedAtMs!)
    : null;

  return {
    barCloseAt: formatBarCloseLabel(effectiveTime, isDailyClose),
    signalAt: formatShanghaiDateTimeSecondsString(signalAt),
    queuedMs,
  };
}

export function formatDiagnosticsFooter(
  diag: Omit<DeliveryLatencyDiagnostics, 'httpMs'>,
): string {
  const queuedText = diag.queuedMs !== null ? `${diag.queuedMs}ms` : 'N/A';
  return `⏱ 诊断 | 闭合 ${diag.barCloseAt} | 信号 ${diag.signalAt} | 排队 ${queuedText}`;
}

export function formatDiagnosticsLogFields(
  diag: DeliveryLatencyDiagnostics,
): string {
  return `barCloseAt="${diag.barCloseAt}" signalAt="${diag.signalAt}" queuedMs=${diag.queuedMs ?? 'na'} httpMs=${diag.httpMs ?? 'na'}`;
}
