import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from '@app/shared-data';
import { RealtimeSnapshotIngressService } from '../../../realtime/realtime-snapshot-ingress.service';
import { BaseRealtimeWsClient } from '../../../realtime/realtime-ws.client';
import { RealtimeSubscriptionRuntimeRegistry } from '../../../realtime-subscriptions/realtime-subscription-runtime.registry';
import {
  DEFAULT_TDX_BASE_URL,
  DEFAULT_TDX_WS_CLIENT_ID,
} from '../../constants';
import { convertTdxNativeSnapshot } from './native-snapshot.converter';
import { TdxRealtimeAllowlistResolver } from './realtime-allowlist.resolver';
import { TdxRealtimeStore } from './realtime.store';

export const TDX_REALTIME_DESIRED_POSTER = Symbol(
  'TDX_REALTIME_DESIRED_POSTER',
);
export type TdxRealtimeDesiredPoster = (
  endpoint: string,
  symbols: string[],
) => Promise<void>;

const TDX_READY_DATA_KEYS = [
  'mode',
  'schemaVersion',
  'source',
  'quality',
] as const;
const TDX_DEBUG_NATIVE_FIELDS = ['AsOf', 'Volume', 'Amount'] as const;

@Injectable()
export class TdxRealtimeClient extends BaseRealtimeWsClient {
  constructor(
    config: ConfigService,
    store: TdxRealtimeStore,
    allowlist: TdxRealtimeAllowlistResolver,
    @Optional() desiredPoster?: TdxRealtimeDesiredPoster,
    @Optional() ingress?: RealtimeSnapshotIngressService,
    @Optional() subscriptionRuntime?: RealtimeSubscriptionRuntimeRegistry,
  ) {
    super(
      config,
      store,
      allowlist,
      {
        dataSource: DataSource.TDX,
        provider: 'tdx',
        codePrefix: 'TDX',
        defaultBaseUrl: DEFAULT_TDX_BASE_URL,
        defaultClientId: DEFAULT_TDX_WS_CLIENT_ID,
        readyDataKeys: TDX_READY_DATA_KEYS,
        debugNativeFields: TDX_DEBUG_NATIVE_FIELDS,
        convertSnapshot: convertTdxNativeSnapshot,
      },
      ingress,
      subscriptionRuntime,
    );
    void desiredPoster;
  }
}
