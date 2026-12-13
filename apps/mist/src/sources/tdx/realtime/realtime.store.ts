import { Injectable } from '@nestjs/common';
import { BaseRealtimeStore } from '../../../realtime/realtime-state.store';

export type TdxRealtimeRejectReason = Parameters<
  BaseRealtimeStore['recordReject']
>[0];

@Injectable()
export class TdxRealtimeStore extends BaseRealtimeStore {}
