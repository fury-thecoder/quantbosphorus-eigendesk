export type SurfaceMode =
  | 'IMPLIED_VOL_SURFACE'
  | 'YIELD_CURVE_SURFACE'
  | 'GREEKS_RISK_LANDSCAPE'
  | 'LOB_LIQUIDITY_CANYON';

export type ColorPalette = 'EIGEN_CYAN' | 'VIRIDIS' | 'INFERNO' | 'EMERALD_CRIMSON';
export type GreeksMetric = 'PNL' | 'GAMMA' | 'VEGA';
export type VolShaderOverlayMode = 'IMPLIED_VOL' | 'DUPIRE_LOCAL_VOL' | 'ARBITRAGE_HEATMAP';

export interface EigenDesk3DOptions {
  surfaceMode: SurfaceMode;
  colorPalette: ColorPalette;
  showWireframe: boolean;
  showSviOverlay: boolean;
  showSliceDrawer: boolean;
  autoRotate: boolean;
  greeksMetric: GreeksMetric;
  volShaderMode?: VolShaderOverlayMode;
}

export const DEFAULT_EIGENDESK3D_OPTIONS: EigenDesk3DOptions = {
  surfaceMode: 'IMPLIED_VOL_SURFACE',
  colorPalette: 'EIGEN_CYAN',
  showWireframe: true,
  showSviOverlay: true,
  showSliceDrawer: true,
  autoRotate: false,
  greeksMetric: 'PNL',
  volShaderMode: 'IMPLIED_VOL',
};

