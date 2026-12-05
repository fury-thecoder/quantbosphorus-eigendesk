import { PanelPlugin } from '@grafana/data';
import { LobMicrostructurePanel } from './components/LobMicrostructurePanel';
import { DEFAULT_LOB_OPTIONS, LobPanelOptions } from './types';

export const plugin = new PanelPlugin<LobPanelOptions>(LobMicrostructurePanel).setPanelOptions((builder) => {
  return builder
    .addBooleanSwitch({
      path: 'showMicroPrice',
      name: 'Show Stoikov Micro-Price Overlay',
      defaultValue: DEFAULT_LOB_OPTIONS.showMicroPrice,
    })
    .addBooleanSwitch({
      path: 'showTradeTape',
      name: 'Show Live Whale Trade Tape',
      defaultValue: DEFAULT_LOB_OPTIONS.showTradeTape,
    })
    .addSliderInput({
      path: 'spoofAlertThreshold',
      name: 'Isolation Forest Alert Threshold',
      defaultValue: DEFAULT_LOB_OPTIONS.spoofAlertThreshold,
      settings: { min: 0.45, max: 0.9, step: 0.02 },
    })
    .addSliderInput({
      path: 'maxLevels',
      name: 'Order Book Depth Levels',
      defaultValue: DEFAULT_LOB_OPTIONS.maxLevels,
      settings: { min: 8, max: 25, step: 1 },
    });
});

