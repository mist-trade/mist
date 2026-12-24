import { ConfigService } from '@nestjs/config';
import { NotificationChannel } from '@app/shared-data';
import { BarkChannelAdapter } from '../channels/bark.channel-adapter';
import type { ChannelAdapter } from '../channels/channel-adapter.port';
import { resolveEnabledChannelAdapters } from './notification-delivery.module';

function configStub(values: Record<string, unknown>): ConfigService {
  return { get: jest.fn((k: string) => values[k]) } as unknown as ConfigService;
}

describe('resolveEnabledChannelAdapters', () => {
  const feishuAdapter: ChannelAdapter = {
    channel: NotificationChannel.FEISHU,
    send: jest.fn(),
  };

  it('skips unconfigured or disabled bark even when listed in NOTIFICATION_CHANNELS, keeping feishu active', () => {
    const warn = jest.fn();
    const bark = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: false,
        BARK_SERVER_URL: '',
        BARK_DEVICE_KEY: '',
      }),
    );

    const active = resolveEnabledChannelAdapters(
      [feishuAdapter, bark],
      configStub({ NOTIFICATION_CHANNELS: 'feishu,bark' }),
      { warn },
    );

    expect(active.map((a) => a.channel)).toEqual([NotificationChannel.FEISHU]);
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining("Channel 'bark' listed in NOTIFICATION_CHANNELS"),
    );
  });

  it('keeps bark registered when BARK_ENABLED=true and server URL + device key are configured', () => {
    const warn = jest.fn();
    const bark = new BarkChannelAdapter(
      configStub({
        BARK_ENABLED: true,
        BARK_SERVER_URL: 'http://100.69.134.7:8080',
        BARK_DEVICE_KEY: 'dk-1',
      }),
    );

    const active = resolveEnabledChannelAdapters(
      [feishuAdapter, bark],
      configStub({ NOTIFICATION_CHANNELS: 'feishu,bark' }),
      { warn },
    );

    expect(active.map((a) => a.channel)).toEqual([
      NotificationChannel.FEISHU,
      NotificationChannel.BARK,
    ]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('excludes bark when NOTIFICATION_CHANNELS omits it without logging a warning', () => {
    const warn = jest.fn();
    const bark = new BarkChannelAdapter(configStub({}));

    const active = resolveEnabledChannelAdapters(
      [feishuAdapter, bark],
      configStub({ NOTIFICATION_CHANNELS: 'feishu' }),
      { warn },
    );

    expect(active.map((a) => a.channel)).toEqual([NotificationChannel.FEISHU]);
    expect(warn).not.toHaveBeenCalled();
  });
});
