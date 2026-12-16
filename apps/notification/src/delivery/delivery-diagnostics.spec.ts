import {
  buildPreSendDiagnostics,
  formatBarCloseLabel,
  formatDiagnosticsFooter,
  formatDiagnosticsLogFields,
} from './delivery-diagnostics';

describe('delivery-diagnostics', () => {
  describe('formatBarCloseLabel', () => {
    it('formats daily close as YYYY-MM-DD（日线收盘）in Asia/Shanghai', () => {
      expect(
        formatBarCloseLabel(new Date('2026-11-29T16:00:00.000Z'), true),
      ).toBe('2026-11-30（日线收盘）');
      expect(
        formatBarCloseLabel(new Date('2026-11-30T07:01:00.000Z'), true),
      ).toBe('2026-11-30（日线收盘）');
    });

    it('formats intraday bar close as YYYY-MM-DD HH:mm:ss in Asia/Shanghai', () => {
      expect(
        formatBarCloseLabel(new Date('2026-08-12T01:35:00.000Z'), false),
      ).toBe('2026-08-12 09:35:00');
    });
  });

  describe('buildPreSendDiagnostics', () => {
    it('computes queuedMs from enqueuedAtMs and dequeuedAtMs', () => {
      const diag = buildPreSendDiagnostics({
        effectiveTime: new Date('2026-08-12T01:35:00.000Z'),
        isDailyClose: false,
        signalAt: new Date('2026-08-12T01:35:02.000Z'),
        timing: { enqueuedAtMs: 1_000, dequeuedAtMs: 1_250 },
      });

      expect(diag).toEqual({
        barCloseAt: '2026-08-12 09:35:00',
        signalAt: '2026-08-12 09:35:02',
        queuedMs: 250,
      });
    });

    it('falls back to nowMs when dequeuedAtMs is omitted and clamps negative diff to 0', () => {
      const diag = buildPreSendDiagnostics({
        effectiveTime: new Date('2026-11-29T16:00:00.000Z'),
        isDailyClose: true,
        signalAt: new Date('2026-11-30T07:01:05.000Z'),
        timing: { enqueuedAtMs: 5_000 },
        nowMs: 4_800,
      });

      expect(diag).toEqual({
        barCloseAt: '2026-11-30（日线收盘）',
        signalAt: '2026-11-30 15:01:05',
        queuedMs: 0,
      });
    });

    it('returns queuedMs=null when enqueuedAtMs is missing or non-finite', () => {
      expect(
        buildPreSendDiagnostics({
          effectiveTime: new Date('2026-08-12T01:35:00.000Z'),
          isDailyClose: false,
          signalAt: new Date('2026-08-12T01:35:00.000Z'),
        }).queuedMs,
      ).toBeNull();

      expect(
        buildPreSendDiagnostics({
          effectiveTime: new Date('2026-08-12T01:35:00.000Z'),
          isDailyClose: false,
          signalAt: new Date('2026-08-12T01:35:00.000Z'),
          timing: { enqueuedAtMs: Number.NaN, dequeuedAtMs: 2_000 },
        }).queuedMs,
      ).toBeNull();
    });
  });

  describe('formatDiagnosticsFooter', () => {
    it('formats footer with queuedMs and N/A fallback', () => {
      expect(
        formatDiagnosticsFooter({
          barCloseAt: '2026-08-12 09:35:00',
          signalAt: '2026-08-12 09:35:02',
          queuedMs: 42,
        }),
      ).toBe(
        '⏱ 诊断 | 闭合 2026-08-12 09:35:00 | 信号 2026-08-12 09:35:02 | 排队 42ms',
      );

      expect(
        formatDiagnosticsFooter({
          barCloseAt: '2026-11-30（日线收盘）',
          signalAt: '2026-11-30 15:01:05',
          queuedMs: null,
        }),
      ).toBe(
        '⏱ 诊断 | 闭合 2026-11-30（日线收盘） | 信号 2026-11-30 15:01:05 | 排队 N/A',
      );
    });
  });

  describe('formatDiagnosticsLogFields', () => {
    it('formats structured log fields with na fallbacks', () => {
      expect(
        formatDiagnosticsLogFields({
          barCloseAt: '2026-08-12 09:35:00',
          signalAt: '2026-08-12 09:35:02',
          queuedMs: 42,
          httpMs: 118,
        }),
      ).toBe(
        'barCloseAt="2026-08-12 09:35:00" signalAt="2026-08-12 09:35:02" queuedMs=42 httpMs=118',
      );

      expect(
        formatDiagnosticsLogFields({
          barCloseAt: '2026-11-30（日线收盘）',
          signalAt: '2026-11-30 15:01:05',
          queuedMs: null,
        }),
      ).toBe(
        'barCloseAt="2026-11-30（日线收盘）" signalAt="2026-11-30 15:01:05" queuedMs=na httpMs=na',
      );
    });
  });

  describe('segmented latency & explicit Asia/Shanghai timezone (N-07)', () => {
    it('computes signalToQueueMs, processMs, and explicit Asia/Shanghai label when includeSegments is enabled', () => {
      const signalAt = new Date('2026-08-12T01:35:02.000Z');
      const diag = buildPreSendDiagnostics({
        effectiveTime: new Date('2026-08-12T01:35:00.000Z'),
        isDailyClose: false,
        signalAt,
        timing: {
          enqueuedAtMs: signalAt.getTime() + 120,
          dequeuedAtMs: signalAt.getTime() + 185,
        },
        nowMs: signalAt.getTime() + 210,
        includeSegments: true,
      });

      expect(diag).toEqual({
        barCloseAt: '2026-08-12 09:35:00',
        signalAt: '2026-08-12 09:35:02',
        queuedMs: 65,
        signalToQueueMs: 120,
        processMs: 25,
        timezone: 'Asia/Shanghai',
      });
      expect(formatDiagnosticsFooter(diag)).toBe(
        '⏱ 诊断 | 闭合 2026-08-12 09:35:00 | 信号 2026-08-12 09:35:02 | 排队 65ms | 入队 120ms | 渲染 25ms | Asia/Shanghai',
      );
      expect(formatDiagnosticsLogFields({ ...diag, httpMs: 88 })).toBe(
        'barCloseAt="2026-08-12 09:35:00" signalAt="2026-08-12 09:35:02" queuedMs=65 httpMs=88 signalToQueueMs=120 processMs=25 tz="Asia/Shanghai"',
      );
    });
  });
});
