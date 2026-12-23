import type {
  CandleFinalizedTriggerV1,
  OpeningAuctionBatchV1,
} from '@app/contracts';

export const CANDLE_FINALIZATION_HANDOFF_PORT = Symbol(
  'CANDLE_FINALIZATION_HANDOFF_PORT',
);

export interface CandleFinalizationHandoffPort {
  publish(trigger: CandleFinalizedTriggerV1): Promise<void>;
  publishOpeningAuction?(batch: OpeningAuctionBatchV1): Promise<void>;
}
