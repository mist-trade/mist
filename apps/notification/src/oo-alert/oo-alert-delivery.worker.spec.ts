import { OoAlertDeliveryWorker } from './oo-alert-delivery.worker';
import { buildInfraEnvelope } from './infra-alert.envelope';
import { SEVERITY_BY_PREFIX } from './oo-alert.constants';

function createWorker(
  channels = 'wechat',
  extraConfig: Record<string, string | undefined> = {},
) {
  const config = {
    get: (key: string) =>
      key === 'NOTIFICATION_CHANNELS' ? channels : extraConfig[key],
  };
  const wecom = { channel: 'WECHAT', send: jest.fn() };
  const feishu = {
    channel: 'FEISHU',
    send: jest.fn().mockResolvedValue({
      status: 'permanent_failure',
      error: 'Feishu webhook not configured (OO_ALERT_FEISHU_WEBHOOK missing)',
      errorCode: 'FEISHU_WEBHOOK_MISSING',
    }),
  };
  const qq = { channel: 'QQ', send: jest.fn() };
  const counters = {
    recordSent: jest.fn(),
    recordFailure: jest.fn(),
  };
  const worker = new OoAlertDeliveryWorker(
    config as never,
    wecom as never,
    feishu as never,
    qq as never,
    counters as never,
  );
  return { worker, wecom, feishu, qq, counters };
}

const JOB = {
  alertName: 'A1',
  severity: 'P0' as const,
  ts: '2026-08-13T02:00:00Z',
  summary: 'snapshot stalled',
  source: 'tdx',
};

describe('buildInfraEnvelope', () => {
  it('builds a channel-neutral text with source and Shanghai timestamp', () => {
    expect(buildInfraEnvelope(JOB)).toEqual({
      text: '[Mist 告警][P0] A1 source=tdx\nsnapshot stalled\n2026-08-13 10:00:00 (Asia/Shanghai)',
    });
  });

  it('falls back to raw ts when ts is not parseable as a timestamp', () => {
    expect(
      buildInfraEnvelope({ ...JOB, source: undefined, ts: 'not-a-date' }),
    ).toEqual({
      text: '[Mist 告警][P0] A1\nsnapshot stalled\nnot-a-date',
    });
  });
});

describe('OoAlertDeliveryWorker', () => {
  it('sends WeCom only when QQ is disabled', async () => {
    const { worker, wecom, qq, counters } = createWorker('wechat');
    wecom.send.mockResolvedValue({ status: 'sent' });
    await worker.process({ data: JOB } as never);
    expect(wecom.send).toHaveBeenCalledWith(
      expect.objectContaining({
        text: expect.stringContaining('[Mist 告警][P0] A1'),
      }),
    );
    expect(qq.send).not.toHaveBeenCalled();
    expect(counters.recordSent).toHaveBeenCalledWith('WECHAT');
  });

  it('sends QQ as well when enabled', async () => {
    const { worker, wecom, qq } = createWorker('wechat,qq');
    wecom.send.mockResolvedValue({ status: 'sent' });
    qq.send.mockResolvedValue({ status: 'sent' });
    await worker.process({ data: JOB } as never);
    expect(qq.send).toHaveBeenCalledTimes(1);
  });

  it('throws on transient failure so BullMQ retries', async () => {
    const { worker, wecom } = createWorker();
    wecom.send.mockResolvedValue({
      status: 'transient_failure',
      error: 'boom',
    });
    await expect(worker.process({ data: JOB } as never)).rejects.toThrow(
      'boom',
    );
  });

  it('counts permanent failure without throwing', async () => {
    const { worker, wecom, counters } = createWorker();
    wecom.send.mockResolvedValue({ status: 'permanent_failure', error: 'bad' });
    await worker.process({ data: JOB } as never);
    expect(counters.recordFailure).toHaveBeenCalledWith('WECHAT');
  });

  it('isolates channel failures via Promise.allSettled so Feishu and QQ still deliver before rethrowing', async () => {
    const { worker, wecom, feishu, qq, counters } = createWorker('wechat,qq', {
      OO_ALERT_FEISHU_WEBHOOK: 'https://open.feishu.cn/hook/test',
    });
    wecom.send.mockResolvedValue({
      status: 'transient_failure',
      error: 'wecom rate limited',
    });
    feishu.send.mockResolvedValue({ status: 'sent' });
    qq.send.mockResolvedValue({ status: 'sent' });

    await expect(worker.process({ data: JOB } as never)).rejects.toThrow(
      'wecom rate limited',
    );
    expect(feishu.send).toHaveBeenCalledTimes(1);
    expect(qq.send).toHaveBeenCalledTimes(1);
    expect(counters.recordSent).toHaveBeenCalledWith('FEISHU');
    expect(counters.recordSent).toHaveBeenCalledWith('QQ');
  });

  it('activates Feishu when FEISHU_OPS_WEBHOOK_URL is set and routes OO alerts with P2_OPS severity', async () => {
    const { worker, wecom, feishu, counters } = createWorker('wechat', {
      FEISHU_OPS_WEBHOOK_URL: 'https://open.feishu.cn/hook/ops',
      OO_ALERT_FEISHU_WEBHOOK: '',
    });
    wecom.send.mockResolvedValue({ status: 'sent' });
    feishu.send.mockResolvedValue({ status: 'sent' });

    await worker.process({ data: JOB } as never);

    expect(feishu.send).toHaveBeenCalledWith(
      expect.objectContaining({
        severity: 'P2_OPS',
        text: expect.stringContaining('[Mist 告警][P0] A1'),
      }),
    );
    expect(counters.recordSent).toHaveBeenCalledWith('FEISHU');
  });
});

describe('SEVERITY_BY_PREFIX', () => {
  it('covers every rules.json prefix (A1..A10) — L4 contract lock', () => {
    // Must stay in lockstep with mist-deploy/oo-alerts/rules.json; the sync
    // script enforces the same mapping on the deploy side.
    expect(SEVERITY_BY_PREFIX).toEqual({
      A1: 'P0',
      A2: 'P0',
      A3: 'P1',
      A4: 'P1',
      A5: 'P2',
      A6: 'P2',
      A7: 'P1',
      A8: 'P1',
      A9: 'P2',
      A10: 'P1',
    });
  });
});
