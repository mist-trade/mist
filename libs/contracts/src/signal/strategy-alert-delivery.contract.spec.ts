import {
  alertDeliveryChannelJobId,
  alertDeliveryChannelRetryJobId,
  alertDeliveryFanoutJobId,
  alertDeliverySweepFanoutJobId,
  decodeAlertDeliveryChannelJobV2,
  decodeAlertDeliveryFanoutJobV2,
} from './strategy-alert-delivery.contract';

const GROUP = Object.freeze({
  securityId: 9,
  effectiveTime: '2026-11-24T02:00:00.000Z',
});

describe('strategy-alert-delivery contract', () => {
  describe('decodeAlertDeliveryFanoutJobV2', () => {
    it('accepts a valid V2 fanout job (group + ids)', () => {
      const decoded = decodeAlertDeliveryFanoutJobV2({
        contractVersion: 2,
        group: { ...GROUP },
        alertEventIds: [5, 6, 7],
      });
      expect(decoded).toEqual({
        contractVersion: 2,
        group: { ...GROUP },
        alertEventIds: [5, 6, 7],
      });
    });

    it('accepts the optional tradingDay observability field', () => {
      const decoded = decodeAlertDeliveryFanoutJobV2({
        contractVersion: 2,
        group: { ...GROUP, tradingDay: '2026-11-24' },
        alertEventIds: [5],
      });
      expect(decoded.group.tradingDay).toBe('2026-11-24');
    });

    it('accepts a single-element ids array (single-signal group)', () => {
      const decoded = decodeAlertDeliveryFanoutJobV2({
        contractVersion: 2,
        group: { ...GROUP },
        alertEventIds: [42],
      });
      expect(decoded.alertEventIds).toEqual([42]);
    });

    it.each([
      [
        'extra key',
        {
          contractVersion: 2,
          group: { ...GROUP },
          alertEventIds: [5],
          extra: 1,
        },
      ],
      [
        'wrong version',
        { contractVersion: 1, group: { ...GROUP }, alertEventIds: [5] },
      ],
      ['missing group', { contractVersion: 2, alertEventIds: [5] }],
      [
        'empty ids',
        { contractVersion: 2, group: { ...GROUP }, alertEventIds: [] },
      ],
      [
        'non-integer id',
        { contractVersion: 2, group: { ...GROUP }, alertEventIds: [1.5] },
      ],
      [
        'zero id',
        { contractVersion: 2, group: { ...GROUP }, alertEventIds: [0] },
      ],
      [
        'duplicate ids',
        { contractVersion: 2, group: { ...GROUP }, alertEventIds: [5, 5] },
      ],
      [
        'non-array ids',
        { contractVersion: 2, group: { ...GROUP }, alertEventIds: 5 },
      ],
      [
        'bad effectiveTime format',
        {
          contractVersion: 2,
          group: { securityId: 9, effectiveTime: '2026-11-24 02:00' },
          alertEventIds: [5],
        },
      ],
      [
        'extra group key',
        {
          contractVersion: 2,
          group: { ...GROUP, zone: 'cst' },
          alertEventIds: [5],
        },
      ],
    ])('rejects %s', (_label, bad) => {
      expect(() => decodeAlertDeliveryFanoutJobV2(bad)).toThrow(TypeError);
    });
  });

  describe('decodeAlertDeliveryChannelJobV2', () => {
    it('accepts a valid V2 channel job', () => {
      const decoded = decodeAlertDeliveryChannelJobV2({
        contractVersion: 2,
        group: { ...GROUP },
        channel: 'wechat',
        alertEventIds: [5, 6],
      });
      expect(decoded.channel).toBe('wechat');
    });

    it('accepts feishu as a valid channel', () => {
      const decoded = decodeAlertDeliveryChannelJobV2({
        contractVersion: 2,
        group: { ...GROUP },
        channel: 'feishu',
        alertEventIds: [5],
      });
      expect(decoded.channel).toBe('feishu');
    });

    it('accepts bark as a valid channel', () => {
      const decoded = decodeAlertDeliveryChannelJobV2({
        contractVersion: 2,
        group: { ...GROUP },
        channel: 'bark',
        alertEventIds: [5],
      });
      expect(decoded.channel).toBe('bark');
    });

    it('rejects an unknown channel', () => {
      expect(() =>
        decodeAlertDeliveryChannelJobV2({
          contractVersion: 2,
          group: { ...GROUP },
          channel: 'sms',
          alertEventIds: [5],
        }),
      ).toThrow(/channel must be qq, wechat, feishu or bark/);
    });

    it('rejects missing channel key', () => {
      expect(() =>
        decodeAlertDeliveryChannelJobV2({
          contractVersion: 2,
          group: { ...GROUP },
          alertEventIds: [5],
        }),
      ).toThrow(TypeError);
    });
  });

  describe('jobId builders', () => {
    it('P0-8: fanout jobId is order-insensitive for identical alertEventIds and distinct across different batches at the same effectiveTime', () => {
      const a = alertDeliveryFanoutJobId({
        contractVersion: 2,
        group: { ...GROUP },
        alertEventIds: [5, 6],
      });
      const aReordered = alertDeliveryFanoutJobId({
        contractVersion: 2,
        group: { ...GROUP },
        alertEventIds: [6, 5],
      });
      const b = alertDeliveryFanoutJobId({
        contractVersion: 2,
        group: { ...GROUP },
        alertEventIds: [5],
      });
      const fill0930 = alertDeliveryFanoutJobId({
        contractVersion: 2,
        group: { ...GROUP },
        alertEventIds: [101],
      });
      const signal1500 = alertDeliveryFanoutJobId({
        contractVersion: 2,
        group: { ...GROUP },
        alertEventIds: [102],
      });

      expect(a).toBe(aReordered);
      expect(a).toMatch(/^deliver-fanout-v2-9-1795485600000-[a-f0-9]{16}$/);
      expect(a).not.toBe(b);
      expect(fill0930).not.toBe(signal1500);
    });

    it('P0-8: channel jobId differs per channel, is order-insensitive for identical ids, and distinguishes different batches at the same effectiveTime', () => {
      const qq = alertDeliveryChannelJobId({
        contractVersion: 2,
        group: { ...GROUP },
        channel: 'qq',
        alertEventIds: [1, 2],
      });
      const qqReordered = alertDeliveryChannelJobId({
        contractVersion: 2,
        group: { ...GROUP },
        channel: 'qq',
        alertEventIds: [2, 1],
      });
      const qqOtherBatch = alertDeliveryChannelJobId({
        contractVersion: 2,
        group: { ...GROUP },
        channel: 'qq',
        alertEventIds: [102],
      });
      const wechat = alertDeliveryChannelJobId({
        contractVersion: 2,
        group: { ...GROUP },
        channel: 'wechat',
        alertEventIds: [1, 2],
      });
      expect(qq).toBe(qqReordered);
      expect(qq).not.toBe(qqOtherBatch);
      expect(qq).not.toBe(wechat);
      expect(qq).toMatch(
        /^deliver-channel-v2-9-1795485600000-qq-[a-f0-9]{16}$/,
      );
      expect(wechat).toMatch(
        /^deliver-channel-v2-9-1795485600000-wechat-[a-f0-9]{16}$/,
      );
    });

    it('sweep fanout jobId avoids primary fanout collision, supports sweepSlot separation, and is order-insensitive for identical ids', () => {
      const primary = alertDeliveryFanoutJobId({
        contractVersion: 2,
        group: { ...GROUP },
        alertEventIds: [5, 6],
      });
      const sweepAsc = alertDeliverySweepFanoutJobId({
        contractVersion: 2,
        group: { ...GROUP },
        alertEventIds: [5, 6],
      });
      const sweepDesc = alertDeliverySweepFanoutJobId({
        contractVersion: 2,
        group: { ...GROUP },
        alertEventIds: [6, 5],
      });
      const sweepSubset = alertDeliverySweepFanoutJobId({
        contractVersion: 2,
        group: { ...GROUP },
        alertEventIds: [5],
      });
      const slot1 = alertDeliverySweepFanoutJobId(
        {
          contractVersion: 2,
          group: { ...GROUP },
          alertEventIds: [102],
        },
        10,
      );
      const slot2 = alertDeliverySweepFanoutJobId(
        {
          contractVersion: 2,
          group: { ...GROUP },
          alertEventIds: [102],
        },
        11,
      );

      expect(sweepAsc).not.toBe(primary);
      expect(sweepAsc).toMatch(
        /^deliver-fanout-sweep-v2-9-1795485600000-[a-f0-9]+$/,
      );
      expect(sweepAsc).toBe(sweepDesc);
      expect(sweepAsc).not.toBe(sweepSubset);
      expect(slot1).not.toBe(slot2);
      expect(slot1).toMatch(
        /^deliver-fanout-sweep-v2-9-1795485600000-s10-[a-f0-9]{16}$/,
      );
    });

    it('channel retry jobId is deterministic per (group, channel, generation, slot, ids) and avoids colliding with primary channel jobId', () => {
      const job = {
        contractVersion: 2 as const,
        group: { ...GROUP },
        channel: 'bark' as const,
        alertEventIds: [5, 6],
      };
      const primary = alertDeliveryChannelJobId(job);
      const retry0Asc = alertDeliveryChannelRetryJobId(job, 0);
      const retry0Desc = alertDeliveryChannelRetryJobId(
        { ...job, alertEventIds: [6, 5] },
        0,
      );
      const retry1 = alertDeliveryChannelRetryJobId(job, 1);
      const retry1Slot5 = alertDeliveryChannelRetryJobId(job, 1, 5);
      const retry1Slot6 = alertDeliveryChannelRetryJobId(job, 1, 6);

      expect(retry0Asc).not.toBe(primary);
      expect(retry0Asc).toBe(retry0Desc);
      expect(retry1).not.toBe(retry0Asc);
      expect(retry1).toMatch(
        /^deliver-channel-retry-v2-9-1795485600000-bark-r1-[a-f0-9]+$/,
      );
      expect(retry1Slot5).not.toBe(retry1Slot6);
      expect(retry1Slot5).toMatch(
        /^deliver-channel-retry-v2-9-1795485600000-bark-r1-s5-[a-f0-9]{16}$/,
      );
    });
  });
});
