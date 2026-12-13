import { Injectable, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { DataSource } from '@app/shared-data';
import { RealtimeSnapshotIngressService } from '../../../realtime/realtime-snapshot-ingress.service';
import { BaseRealtimeWsClient } from '../../../realtime/realtime-ws.client';
import { RealtimeSubscriptionRuntimeRegistry } from '../../../realtime-subscriptions/realtime-subscription-runtime.registry';
import {
  DEFAULT_QMT_BASE_URL,
  DEFAULT_QMT_WS_CLIENT_ID,
} from '../../constants';
import { convertQmtNativeSnapshot } from './native-snapshot.converter';
import { QmtRealtimeAllowlistResolver } from './realtime-allowlist.resolver';
import { QmtRealtimeStore } from './realtime.store';

const QMT_READY_DATA_KEYS = [
  'mode',
  'schemaVersion',
  'source',
  'quality',
  'leaderClientId',
  'active',
] as const;
const QMT_DEBUG_NATIVE_FIELDS = ['asOf', 'volume', 'amount'] as const;

@Injectable()
export class QmtRealtimeClient extends BaseRealtimeWsClient {
  constructor(
    config: ConfigService,
    store: QmtRealtimeStore,
    allowlist: QmtRealtimeAllowlistResolver,
    @Optional() clock: () => number = Date.now,
    @Optional() ingress?: RealtimeSnapshotIngressService,
    @Optional() subscriptionRuntime?: RealtimeSubscriptionRuntimeRegistry,
  ) {
    super(
      config,
      store,
      allowlist,
      {
        dataSource: DataSource.QMT,
        provider: 'qmt',
        codePrefix: 'QMT',
        defaultBaseUrl: DEFAULT_QMT_BASE_URL,
        defaultClientId: DEFAULT_QMT_WS_CLIENT_ID,
        readyDataKeys: QMT_READY_DATA_KEYS,
        debugNativeFields: QMT_DEBUG_NATIVE_FIELDS,
        convertSnapshot: convertQmtNativeSnapshot,
      },
      ingress,
      subscriptionRuntime,
    );
    void clock;
  }
}
