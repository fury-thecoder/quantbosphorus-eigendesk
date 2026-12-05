import { PanelPlugin } from '@grafana/data';
import { EigenDesk3DPanel } from './components/EigenDesk3DPanel';
import { DEFAULT_EIGENDESK3D_OPTIONS, EigenDesk3DOptions } from './types';

export const plugin = new PanelPlugin<EigenDesk3DOptions>(EigenDesk3DPanel).setPanelOptions((builder) => {
  return builder
    .addSelect({
      path: 'surfaceMode',
      name: 'Default 3D Surface',
      defaultValue: DEFAULT_EIGENDESK3D_OPTIONS.surfaceMode,
      settings: {
        options: [
          { value: 'IMPLIED_VOL_SURFACE', label: '3D Implied Volatility Surface (+ SVI AI)' },
          { value: 'YIELD_CURVE_SURFACE', label: '3D Yield Curve Term-Structure Evolution' },
          { value: 'GREEKS_RISK_LANDSCAPE', label: '3D Portfolio Greeks & PnL Risk Landscape' },
          { value: 'LOB_LIQUIDITY_CANYON', label: '3D Spatiotemporal LOB Liquidity Canyon' },
        ],
      },
    })
    .addSelect({
      path: 'colorPalette',
      name: '3D Shader Color Map',
      defaultValue: DEFAULT_EIGENDESK3D_OPTIONS.colorPalette,
      settings: {
        options: [
          { value: 'EIGEN_CYAN', label: 'EigenCyan (Institutional Terminal)' },
          { value: 'VIRIDIS', label: 'Viridis Scientific' },
          { value: 'INFERNO', label: 'Inferno Thermal' },
          { value: 'EMERALD_CRIMSON', label: 'Emerald / Crimson Diverging' },
        ],
      },
    })
    .addSelect({
      path: 'volShaderMode',
      name: 'Vol Surface Shader Overlay',
      defaultValue: DEFAULT_EIGENDESK3D_OPTIONS.volShaderMode,
      settings: {
        options: [
          { value: 'IMPLIED_VOL', label: 'Implied Volatility' },
          { value: 'DUPIRE_LOCAL_VOL', label: 'Dupire Local Volatility (eSSVI analytic)' },
          { value: 'ARBITRAGE_HEATMAP', label: 'Arbitrage Violation Heatmap (g(k) < 0 / calendar)' },
        ],
      },
    })
    .addBooleanSwitch({
      path: 'showWireframe',
      name: 'Show Topological Wireframe',
      defaultValue: DEFAULT_EIGENDESK3D_OPTIONS.showWireframe,
    })
    .addBooleanSwitch({
      path: 'showSviOverlay',
      name: 'Show SVI Arbitrage-Free Overlay',
      defaultValue: DEFAULT_EIGENDESK3D_OPTIONS.showSviOverlay,
    })
    .addBooleanSwitch({
      path: 'showSliceDrawer',
      name: 'Show 2D Cross-Section Inspector',
      defaultValue: DEFAULT_EIGENDESK3D_OPTIONS.showSliceDrawer,
    })
    .addBooleanSwitch({
      path: 'autoRotate',
      name: 'Auto-Rotate 3D Manifold',
      defaultValue: DEFAULT_EIGENDESK3D_OPTIONS.autoRotate,
    });
});

