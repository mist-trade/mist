import { Injectable } from '@nestjs/common';
import { BaseRealtimeStore } from '../../../realtime/realtime-state.store';

export type QmtRealtimeRejectReason = Parameters<
  BaseRealtimeStore['recordReject']
>[0];

@Injectable()
export class QmtRealtimeStore extends BaseRealtimeStore {}
