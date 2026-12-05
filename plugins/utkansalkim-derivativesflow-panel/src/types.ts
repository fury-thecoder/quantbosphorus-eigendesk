import { DealerPositioningModel } from '@quantbosphorus/quant-core';

export type DerivativesPanelView =
  | 'SPLIT_QUAD'
  | 'LIQ_HEATMAP'
  | 'HAWKES_CASCADE'
  | 'DERIBIT_GEX'
  | 'LEAD_LAG_HY';

export interface DerivativesFlowPanelOptions {
  defaultView: DerivativesPanelView;
  gexModel: DealerPositioningModel;
  showStopHuntMarkers: boolean;
}

export const DEFAULT_DERIVATIVES_FLOW_OPTIONS: DerivativesFlowPanelOptions = {
  defaultView: 'SPLIT_QUAD',
  gexModel: 'TRADE_DIRECTION_INFERENCE',
  showStopHuntMarkers: true,
};

