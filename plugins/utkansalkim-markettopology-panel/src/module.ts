import { PanelPlugin } from '@grafana/data';
import { MarketTopologyPanel } from './components/MarketTopologyPanel';
import { DEFAULT_TOPOLOGY_OPTIONS, MarketTopologyOptions } from './types';

export const plugin = new PanelPlugin<MarketTopologyOptions>(MarketTopologyPanel).setPanelOptions((builder) => {
  return builder
    .addSelect({
      path: 'viewMode',
      name: 'Default Layout Mode',
      defaultValue: DEFAULT_TOPOLOGY_OPTIONS.viewMode,
      settings: {
        options: [
          { value: 'SPLIT_VIEW', label: 'Split View (3D WebGL MST + 2D RMT Heatmap)' },
          { value: '3D_MST_NETWORK', label: 'Full 3D WebGL Mantegna MST Network' },
          { value: '2D_RMT_HEATMAP', label: 'Full 2D Marchenko-Pastur Heatmap' },
        ],
      },
    })
    .addBooleanSwitch({
      path: 'useDenoisedMatrix',
      name: 'Enable Marchenko-Pastur RMT Denoising',
      defaultValue: DEFAULT_TOPOLOGY_OPTIONS.useDenoisedMatrix,
    })
    .addBooleanSwitch({
      path: 'autoRotateNetwork',
      name: 'Auto-Rotate 3D MST Graph',
      defaultValue: DEFAULT_TOPOLOGY_OPTIONS.autoRotateNetwork,
    });
});

