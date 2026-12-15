import { Injectable } from '@nestjs/common';
import { BaseRealtimeStore } from '../../../realtime/realtime-state.store';

@Injectable()
export class TdxRealtimeStore extends BaseRealtimeStore {}
