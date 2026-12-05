export type TopologyViewMode = 'SPLIT_VIEW' | '3D_MST_NETWORK' | '2D_RMT_HEATMAP';

export interface MarketTopologyOptions {
  viewMode: TopologyViewMode;
  useDenoisedMatrix: boolean;
  autoRotateNetwork: boolean;
}

export const DEFAULT_TOPOLOGY_OPTIONS: MarketTopologyOptions = {
  viewMode: 'SPLIT_VIEW',
  useDenoisedMatrix: true,
  autoRotateNetwork: true,
};

