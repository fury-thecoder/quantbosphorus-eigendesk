import { PanelPlugin } from '@grafana/data';
import { DerivativesFlowPanel } from './components/DerivativesFlowPanel';
import { DEFAULT_DERIVATIVES_FLOW_OPTIONS, DerivativesFlowPanelOptions } from './types';

export const plugin = new PanelPlugin<DerivativesFlowPanelOptions>(DerivativesFlowPanel).setPanelOptions(
  (builder) => {
    return builder
      .addSelect({
        path: 'defaultView',
        name: 'Default View Mode',
        defaultValue: DEFAULT_DERIVATIVES_FLOW_OPTIONS.defaultView,
        settings: {
          options: [
            { value: 'SPLIT_QUAD', label: 'Quad Overview (All 4 Engines)' },
            { value: 'LIQ_HEATMAP', label: 'Liquidation & Funding Heatmap' },
            { value: 'HAWKES_CASCADE', label: 'Hawkes Intensity & Spike AI' },
            { value: 'DERIBIT_GEX', label: 'Deribit GEX & Zero-Gamma Flip' },
            { value: 'LEAD_LAG_HY', label: 'Cross-Exchange Lead-Lag (-100..+100ms)' },
          ],
        },
      })
      .addSelect({
        path: 'gexModel',
        name: 'GEX Dealer Positioning Model',
        defaultValue: DEFAULT_DERIVATIVES_FLOW_OPTIONS.gexModel,
        settings: {
          options: [
            { value: 'TRADE_DIRECTION_INFERENCE', label: 'Trade-Direction Inference (Taker Flow)' },
            { value: 'SHORT_CALLS_LONG_PUTS', label: 'Classic Short Calls / Long Puts' },
          ],
        },
      })
      .addBooleanSwitch({
        path: 'showStopHuntMarkers',
        name: 'Show Stop-Hunt Sweep Markers',
        defaultValue: DEFAULT_DERIVATIVES_FLOW_OPTIONS.showStopHuntMarkers,
      });
  }
);

