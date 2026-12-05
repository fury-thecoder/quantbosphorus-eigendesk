import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PanelProps } from '@grafana/data';
import {
  allocateEigenDeskSharedMemory,
  AuthorBadge,
  computeGreeksRiskLandscape,
  FeedConnectionStatus,
  getCurrentShockState,
  getZeroCopyEssviSurfaceViews,
  GreeksLandscapeData,
  isGlobalExecutionActive,
  LobCanyonData,
  QuantMarketSimulator,
  SharedMarketMemoryViews,
  StressShockState,
  subscribeGlobalExecution,
  subscribeQuantShock,
  VolatilitySurfaceData,
  writeEssviDupireToSharedMemory,
  YieldCurveSurfaceData,
} from '@quantbosphorus/quant-core';
import {
  DEFAULT_EIGENDESK3D_OPTIONS,
  EigenDesk3DOptions,
  GreeksMetric,
  SurfaceMode,
  VolShaderOverlayMode,
} from '../types';
import { SurfaceMarker3D, ThreeSurfaceViewport } from './ThreeSurfaceViewport';

type Props = PanelProps<EigenDesk3DOptions>;

export const EigenDesk3DPanel: React.FC<Props> = ({ data, width, height, options, eventBus }) => {
  const opts = { ...DEFAULT_EIGENDESK3D_OPTIONS, ...options };
  const [activeMode, setActiveMode] = useState<SurfaceMode>(opts.surfaceMode);
  const [cameraPreset, setCameraPreset] = useState<'ISO' | 'FRONT' | 'SIDE' | 'TOP'>('ISO');
  const [selectedSliceRow, setSelectedSliceRow] = useState<number>(1);
  const [greeksMetric, setGreeksMetric] = useState<GreeksMetric>(opts.greeksMetric);
  const [shock, setShock] = useState<StressShockState>(getCurrentShockState);
  const [globalPaused, setGlobalPaused] = useState<boolean>(isGlobalExecutionActive);
  const fallbackSimRef = useRef<QuantMarketSimulator | null>(null);
  const [volShaderMode, setVolShaderMode] = useState<VolShaderOverlayMode>(
    opts.volShaderMode ?? 'IMPLIED_VOL'
  );
  const sabRef = useRef<SharedMarketMemoryViews | null>(null);
  if (!sabRef.current) {
    sabRef.current = allocateEigenDeskSharedMemory();
  }

  useEffect(() => {
    setVolShaderMode(opts.volShaderMode ?? 'IMPLIED_VOL');
  }, [opts.volShaderMode]);

  useEffect(() => {
    setActiveMode(opts.surfaceMode);
  }, [opts.surfaceMode]);

  useEffect(() => {
    setGreeksMetric(opts.greeksMetric);
  }, [opts.greeksMetric]);

  useEffect(() => {
    return subscribeQuantShock((next) => setShock(next), eventBus);
  }, [eventBus]);

  useEffect(() => {
    return subscribeGlobalExecution((next) => setGlobalPaused(next.active), eventBus);
  }, [eventBus]);

  // Extract structured surface payloads from QuantBosphorus DataSource OR fallback simulator (e.g. when using TestData)
  const surfaceBundle = useMemo(() => {
    const custom = data.series?.[0]?.meta?.custom as
      | {
          volSurface?: VolatilitySurfaceData;
          yieldCurve?: YieldCurveSurfaceData;
          greeksLandscape?: GreeksLandscapeData;
          lobCanyon?: LobCanyonData;
          feedStatus?: FeedConnectionStatus;
        }
      | undefined;

    if (custom?.volSurface && custom?.yieldCurve && custom?.greeksLandscape && custom?.lobCanyon) {
      return {
        volSurface: custom.volSurface,
        yieldCurve: custom.yieldCurve,
        greeksLandscape: custom.greeksLandscape,
        lobCanyon: custom.lobCanyon,
        feedStatus: custom.feedStatus || ('DETERMINISTIC_QUANT_SIMULATOR' as FeedConnectionStatus),
      };
    }

    if (!fallbackSimRef.current) {
      fallbackSimRef.current = new QuantMarketSimulator('CRYPTO_MAJORS');
    }
    const sim = fallbackSimRef.current;
    sim.step(shock.presetRegime, shock);
    const volSurface = sim.generateVolatilitySurface('BTCUSDT', shock.presetRegime, shock);
    const yieldCurve = sim.generateYieldCurveSurface(shock.presetRegime, shock);
    const greeksLandscape = computeGreeksRiskLandscape(
      volSurface.spotPrice,
      volSurface.rawIvMatrix[1]?.[3] || 0.55
    );
    const lobCanyon = sim.generateLobCanyon();

    return {
      volSurface,
      yieldCurve,
      greeksLandscape,
      lobCanyon,
      feedStatus: 'DETERMINISTIC_QUANT_SIMULATOR' as FeedConnectionStatus,
    };
  }, [data.series, shock]);

  const { volSurface, yieldCurve, greeksLandscape, lobCanyon, feedStatus } = surfaceBundle;

  // Publish eSSVI / Dupire / arbitrage matrices into the zero-copy SharedArrayBuffer region and expose
  // Float64Array windows that alias that buffer directly (no JSON, no structured clone, no copies).
  const zeroCopyViews = useMemo(() => {
    const sab = sabRef.current;
    if (!sab || !volSurface.essvi) {
      return undefined;
    }
    try {
      writeEssviDupireToSharedMemory(sab, volSurface.essvi);
      return getZeroCopyEssviSurfaceViews(sab);
    } catch {
      return undefined;
    }
  }, [volSurface]);

  // Build active 3D matrix + markers + 2D slice data
  const viewData = useMemo(() => {
    if (activeMode === 'YIELD_CURVE_SURFACE') {
      const lastRowIdx = yieldCurve.yieldMatrix.length - 1;
      const markers: SurfaceMarker3D[] = yieldCurve.isInverted
        ? [
            { rowIdx: lastRowIdx, colIdx: 4, label: '2Y Inversion', color: '#ef4444' },
            { rowIdx: lastRowIdx, colIdx: 6, label: '10Y Benchmark', color: '#f59e0b' },
          ]
        : [];
      return {
        title: `3D Yield Curve Evolution (2s10s: ${yieldCurve.spread2s10sBps >= 0 ? '+' : ''}${yieldCurve.spread2s10sBps.toFixed(0)} bps)`,
        zMatrix: yieldCurve.yieldMatrix,
        overlayZMatrix: undefined,
        xLabels: yieldCurve.tenors,
        yLabels: yieldCurve.timeLabels,
        zUnit: '%',
        markers,
        highlightNegative: false,
        sliceTitle: `Curve Slice (${yieldCurve.timeLabels[Math.min(selectedSliceRow, lastRowIdx)] || 'Latest'})`,
        sliceXLabels: yieldCurve.tenors,
        slicePrimary: yieldCurve.yieldMatrix[Math.min(selectedSliceRow, lastRowIdx)] || [],
        sliceSecondary: yieldCurve.yieldMatrix[0] || [],
        secondaryLabel: 'T-19 Baseline',
      };
    }

    if (activeMode === 'GREEKS_RISK_LANDSCAPE') {
      const mat =
        greeksMetric === 'GAMMA'
          ? greeksLandscape.gammaMatrix
          : greeksMetric === 'VEGA'
            ? greeksLandscape.vegaMatrix
            : greeksLandscape.pnlMatrix;
      const safeRow = Math.min(selectedSliceRow, mat.length - 1);
      return {
        title: `3D Greeks Landscape (${greeksMetric} | Δ=${greeksLandscape.netDelta.toFixed(2)}, Γ=${greeksLandscape.netGamma.toFixed(2)}, ν=${greeksLandscape.netVega.toFixed(1)})`,
        zMatrix: mat,
        overlayZMatrix: undefined,
        xLabels: greeksLandscape.spotShocksPct.map((s) => `${s >= 0 ? '+' : ''}${s}%`),
        yLabels: greeksLandscape.volShocksPts.map((v) => `${v >= 0 ? '+' : ''}${v}v`),
        zUnit: greeksMetric === 'PNL' ? '%' : '',
        markers: [],
        highlightNegative: greeksMetric === 'PNL',
        sliceTitle: `Spot Profile @ Vol ${greeksLandscape.volShocksPts[safeRow] ?? 0}v`,
        sliceXLabels: greeksLandscape.spotShocksPct.map((s) => `${s}%`),
        slicePrimary: mat[safeRow] || [],
        sliceSecondary: undefined,
        secondaryLabel: '',
      };
    }

    if (activeMode === 'LOB_LIQUIDITY_CANYON') {
      const safeRow = Math.min(selectedSliceRow, lobCanyon.depthMatrix.length - 1);
      return {
        title: '3D Spatiotemporal LOB Liquidity Canyon (Bid + / Ask -)',
        zMatrix: lobCanyon.depthMatrix,
        overlayZMatrix: undefined,
        xLabels: lobCanyon.priceOffsetsBps.map((b) => `${b}bp`),
        yLabels: lobCanyon.timeSlices,
        zUnit: ' qty',
        markers: [],
        highlightNegative: true,
        sliceTitle: `Depth Cross-Section (${lobCanyon.timeSlices[safeRow] || 'Now'})`,
        sliceXLabels: lobCanyon.priceOffsetsBps.map((b) => `${b}`),
        slicePrimary: lobCanyon.depthMatrix[safeRow] || [],
        sliceSecondary: undefined,
        secondaryLabel: '',
      };
    }

    // Default: IMPLIED_VOL_SURFACE (in % vol points)
    const rawPct = volSurface.rawIvMatrix.map((row) => row.map((v) => v * 100));
    const sviPct = volSurface.sviIvMatrix.map((row) => row.map((v) => v * 100));
    const markers: SurfaceMarker3D[] = volSurface.arbitrageFlags.map((flag) => ({
      rowIdx: flag.maturityIndex,
      colIdx: flag.strikeIndex,
      label: `${flag.type} (${flag.residualIvPts.toFixed(1)}v)`,
      color: flag.type === 'SVI_MISPRICING' ? '#f59e0b' : '#ef4444',
    }));
    const safeRow = Math.min(selectedSliceRow, rawPct.length - 1);
    const essviPct = volSurface.essvi?.essviIvMatrix.map((row) => row.map((v) => v * 100));
    const localPct = volSurface.essvi?.dupireLocalVolMatrix.map((row) => row.map((v) => v * 100));
    let sliceTitle = `2D Vol Smile (${volSurface.maturityLabels[safeRow] || '30D'}) \u2014 Raw vs ${essviPct ? 'eSSVI' : 'AI SVI'}`;
    let slicePrimary = rawPct[safeRow] || [];
    let sliceSecondary: number[] | undefined = (essviPct ?? sviPct)[safeRow] || [];
    let secondaryLabel = essviPct ? 'eSSVI Fit' : 'SVI AI Fit';
    if (volShaderMode === 'DUPIRE_LOCAL_VOL' && essviPct && localPct) {
      sliceTitle = `Dupire Local Vol vs eSSVI IV (${volSurface.maturityLabels[safeRow] || '30D'})`;
      slicePrimary = essviPct[safeRow] || [];
      sliceSecondary = localPct[safeRow] || [];
      secondaryLabel = 'Dupire \u03c3_loc';
    } else if (volShaderMode === 'ARBITRAGE_HEATMAP' && volSurface.durrlemanGMatrix) {
      sliceTitle = `Durrleman g(k) Density (${volSurface.maturityLabels[safeRow] || '30D'}) \u2014 g < 0 = butterfly arb`;
      slicePrimary = volSurface.durrlemanGMatrix[safeRow] || [];
      sliceSecondary = undefined;
      secondaryLabel = '';
    }
    return {
      title: `3D Implied Vol Surface \u2014 ${volSurface.symbol} (Spot $${volSurface.spotPrice.toFixed(1)})`,
      zMatrix: rawPct,
      overlayZMatrix: sviPct,
      xLabels: volSurface.moneynessGrid.map((m) => `${Math.round(m * 100)}%`),
      yLabels: volSurface.maturityLabels,
      zUnit: '%',
      markers,
      highlightNegative: false,
      sliceTitle,
      sliceXLabels: volSurface.moneynessGrid.map((m) => `${Math.round(m * 100)}%`),
      slicePrimary,
      sliceSecondary,
      secondaryLabel,
    };
  }, [activeMode, volSurface, yieldCurve, greeksLandscape, lobCanyon, greeksMetric, selectedSliceRow, volShaderMode]);

  const showDrawer = opts.showSliceDrawer && width >= 540;
  const drawerW = showDrawer ? Math.min(240, Math.floor(width * 0.3)) : 0;
  const headerH = 38;
  const footerH = 26;
  const viewportW = Math.max(160, width - drawerW);
  const viewportH = Math.max(120, height - headerH - footerH);
  const slicePrimaryLabel =
    activeMode !== 'IMPLIED_VOL_SURFACE'
      ? 'Market Raw'
      : volShaderMode === 'ARBITRAGE_HEATMAP'
        ? 'Durrleman g(k)'
        : volShaderMode === 'DUPIRE_LOCAL_VOL'
          ? 'eSSVI IV'
          : 'Market Raw';
  const sliceUnit =
    activeMode === 'IMPLIED_VOL_SURFACE' && volShaderMode === 'ARBITRAGE_HEATMAP' ? '' : viewData.zUnit;

  // Render crisp 2D cross-section SVG
  const renderSliceSvg = () => {
    const vals = viewData.slicePrimary;
    const sec = viewData.sliceSecondary;
    if (!vals || vals.length < 2) return null;
    const all = sec ? [...vals, ...sec] : vals;
    const minV = Math.min(...all);
    const maxV = Math.max(...all);
    const span = Math.max(1e-4, maxV - minV);
    const svgW = Math.max(150, drawerW - 20);
    const svgH = Math.max(90, Math.min(165, viewportH * 0.48));
    const pad = 14;

    const toPts = (arr: number[]) =>
      arr
        .map((v, i) => {
          const x = pad + (i / (arr.length - 1)) * (svgW - pad * 2);
          const y = svgH - pad - ((v - minV) / span) * (svgH - pad * 2);
          return `${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(' ');

    return (
      <svg width={svgW} height={svgH} style={{ display: 'block', background: '#070c17', borderRadius: 4, border: '1px solid #1e293b' }}>
        <polyline fill="none" stroke="#f59e0b" strokeWidth={2} points={toPts(vals)} />
        {sec && sec.length === vals.length && (
          <polyline fill="none" stroke="#38bdf8" strokeWidth={2} strokeDasharray="4 2" points={toPts(sec)} />
        )}
        <text x={pad} y={11} fill="#94a3b8" fontSize={9} fontFamily="monospace">
          Max {maxV.toFixed(1)}{sliceUnit}
        </text>
        <text x={pad} y={svgH - 3} fill="#94a3b8" fontSize={9} fontFamily="monospace">
          Min {minV.toFixed(1)}{sliceUnit}
        </text>
      </svg>
    );
  };

  const tabBtnStyle = (active: boolean): React.CSSProperties => ({
    background: active ? 'rgba(56, 189, 248, 0.2)' : 'transparent',
    border: active ? '1px solid #38bdf8' : '1px solid #1e293b',
    color: active ? '#e0f2fe' : '#94a3b8',
    borderRadius: 4,
    padding: '2px 7px',
    fontSize: 10,
    cursor: 'pointer',
    fontFamily: 'ui-monospace, monospace',
  });

  return (
    <div
      style={{
        width,
        height,
        display: 'flex',
        flexDirection: 'column',
        background: '#060b14',
        color: '#e2e8f0',
        overflow: 'hidden',
      }}
    >
      {/* Top Institutional Control Bar */}
      <div
        style={{
          height: headerH,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0 8px',
          background: '#0b1220',
          borderBottom: '1px solid rgba(56, 189, 248, 0.22)',
          gap: 6,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 4, overflowX: 'auto' }}>
          <button type="button" style={tabBtnStyle(activeMode === 'IMPLIED_VOL_SURFACE')} onClick={() => setActiveMode('IMPLIED_VOL_SURFACE')}>
            IV Surface
          </button>
          <button type="button" style={tabBtnStyle(activeMode === 'YIELD_CURVE_SURFACE')} onClick={() => setActiveMode('YIELD_CURVE_SURFACE')}>
            Yield Curve
          </button>
          <button type="button" style={tabBtnStyle(activeMode === 'GREEKS_RISK_LANDSCAPE')} onClick={() => setActiveMode('GREEKS_RISK_LANDSCAPE')}>
            Greeks 3D
          </button>
          <button type="button" style={tabBtnStyle(activeMode === 'LOB_LIQUIDITY_CANYON')} onClick={() => setActiveMode('LOB_LIQUIDITY_CANYON')}>
            LOB Canyon
          </button>
          {activeMode === 'GREEKS_RISK_LANDSCAPE' && (
            <select
              value={greeksMetric}
              onChange={(e) => setGreeksMetric(e.target.value as GreeksMetric)}
              style={{ background: '#0f172a', color: '#38bdf8', border: '1px solid #334155', fontSize: 10, borderRadius: 4, padding: '2px 4px' }}
            >
              <option value="PNL">PnL %</option>
              <option value="GAMMA">Gamma</option>
              <option value="VEGA">Vega</option>
            </select>
          )}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          {volSurface.arbitrageFlags.length > 0 && activeMode === 'IMPLIED_VOL_SURFACE' && (
            <span
              style={{
                background: 'rgba(239, 68, 68, 0.18)',
                border: '1px solid rgba(239, 68, 68, 0.55)',
                color: '#fca5a5',
                borderRadius: 4,
                padding: '1px 6px',
                fontSize: 10,
                fontFamily: 'monospace',
              }}
            >
              SVI ARB: {volSurface.arbitrageFlags.length}
            </span>
          )}
          {(['ISO', 'FRONT', 'SIDE', 'TOP'] as const).map((preset) => (
            <button
              key={preset}
              type="button"
              style={tabBtnStyle(cameraPreset === preset)}
              onClick={() => setCameraPreset(preset)}
            >
              {preset}
            </button>
          ))}
        </div>
      </div>

      {/* Main 3D Viewport (suspended via Global Execution Switch when active) + Synchronized 2D Slice Inspector */}
      <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        <div style={{ position: 'relative', width: viewportW, height: viewportH }}>
          <ThreeSurfaceViewport
            width={viewportW}
            height={viewportH}
            zMatrix={viewData.zMatrix}
            overlayZMatrix={viewData.overlayZMatrix}
            xLabels={viewData.xLabels}
            yLabels={viewData.yLabels}
            zUnit={viewData.zUnit}
            palette={opts.colorPalette}
            showWireframe={opts.showWireframe}
            showOverlay={opts.showSviOverlay}
            autoRotate={opts.autoRotate}
            cameraPreset={cameraPreset}
            markers={viewData.markers}
            highlightNegative={viewData.highlightNegative}
            paused={globalPaused}
            onSelectRow={setSelectedSliceRow}
            shaderMode={activeMode === 'IMPLIED_VOL_SURFACE' ? volShaderMode : undefined}
            onChangeShaderMode={
              activeMode === 'IMPLIED_VOL_SURFACE' && volSurface.essvi ? setVolShaderMode : undefined
            }
            localVolZMatrix={activeMode === 'IMPLIED_VOL_SURFACE' ? volSurface.dupireLocalVolMatrix : undefined}
            durrlemanGMatrix={activeMode === 'IMPLIED_VOL_SURFACE' ? volSurface.durrlemanGMatrix : undefined}
            partialWTMatrix={
              activeMode === 'IMPLIED_VOL_SURFACE'
                ? volSurface.essvi?.marketArbitrageReport.partialWTMatrix
                : undefined
            }
            arbitrageHeatmapMatrix={
              activeMode === 'IMPLIED_VOL_SURFACE' ? volSurface.arbitrageHeatmapMatrix : undefined
            }
            zeroCopyViews={activeMode === 'IMPLIED_VOL_SURFACE' ? zeroCopyViews : undefined}
          />
          <div
            style={{
              position: 'absolute',
              bottom: 6,
              left: 10,
              fontSize: 10,
              color: '#cbd5e1',
              fontFamily: 'ui-monospace, monospace',
              background: 'rgba(6, 11, 20, 0.72)',
              padding: '2px 6px',
              borderRadius: 3,
              pointerEvents: 'none',
            }}
          >
            {viewData.title}
          </div>
        </div>

        {showDrawer && (
          <div
            style={{
              width: drawerW,
              borderLeft: '1px solid rgba(56, 189, 248, 0.2)',
              background: '#09101d',
              padding: '8px 10px',
              display: 'flex',
              flexDirection: 'column',
              gap: 8,
              overflowY: 'auto',
              fontFamily: 'ui-monospace, monospace',
            }}
          >
            <div style={{ fontSize: 11, color: '#38bdf8', fontWeight: 600 }}>{viewData.sliceTitle}</div>
            {renderSliceSvg()}

            <div style={{ display: 'flex', gap: 8, fontSize: 10, color: '#94a3b8' }}>
              <span style={{ color: '#f59e0b' }}>━ {slicePrimaryLabel}</span>
              {viewData.secondaryLabel && <span style={{ color: '#38bdf8' }}>┅ {viewData.secondaryLabel}</span>}
            </div>

            {activeMode === 'IMPLIED_VOL_SURFACE' && volSurface.essvi && (
              <div style={{ fontSize: 10, lineHeight: 1.5, color: '#cbd5e1' }}>
                <div style={{ color: '#38bdf8', fontWeight: 600 }}>eSSVI Surface Fit</div>
                <div>
                  ρ={volSurface.essvi.params.rho.toFixed(3)} η={volSurface.essvi.params.eta.toFixed(3)} γ=
                  {volSurface.essvi.params.gamma.toFixed(3)}
                </div>
                <div>
                  RMSE {(volSurface.essvi.rmseIv * 100).toFixed(2)}v • min g(k){' '}
                  {volSurface.essvi.marketArbitrageReport.minDurrlemanG.toFixed(3)}
                </div>
                <div style={{ color: volSurface.essvi.essviArbitrageReport.isArbitrageFree ? '#10b981' : '#dc143c' }}>
                  {volSurface.essvi.essviArbitrageReport.isArbitrageFree
                    ? '✓ Fitted surface static-arbitrage free'
                    : '⚠ Fitted surface violates static no-arbitrage'}
                </div>
                <div style={{ color: volSurface.essvi.marketArbitrageReport.isArbitrageFree ? '#10b981' : '#fca5a5' }}>
                  Market quotes: {volSurface.essvi.marketArbitrageReport.butterflyViolationCount} butterfly •{' '}
                  {volSurface.essvi.marketArbitrageReport.calendarViolationCount} calendar
                </div>
              </div>
            )}

            {activeMode === 'IMPLIED_VOL_SURFACE' && (
              <div style={{ fontSize: 10, lineHeight: 1.45 }}>
                <div style={{ color: '#cbd5e1', fontWeight: 600, marginBottom: 4 }}>
                  AI SVI Arbitrage Flags ({volSurface.arbitrageFlags.length})
                </div>
                {volSurface.arbitrageFlags.length === 0 ? (
                  <div style={{ color: '#10b981' }}>No static arbitrage violations detected.</div>
                ) : (
                  volSurface.arbitrageFlags.slice(0, 4).map((f, idx) => (
                    <div
                      key={idx}
                      style={{
                        padding: '3px 5px',
                        marginBottom: 4,
                        background: 'rgba(239, 68, 68, 0.12)',
                        borderLeft: '2px solid #ef4444',
                        color: '#fecaca',
                      }}
                    >
                      {f.maturityLabel} K/S={Math.round(f.moneyness * 100)}% • {f.type.replace('_', ' ')} (
                      {f.residualIvPts >= 0 ? '+' : ''}
                      {f.residualIvPts.toFixed(1)}v)
                    </div>
                  ))
                )}
              </div>
            )}

            {activeMode === 'YIELD_CURVE_SURFACE' && (
              <div style={{ fontSize: 10, lineHeight: 1.5 }}>
                <div>
                  2s10s Spread:{' '}
                  <strong style={{ color: yieldCurve.spread2s10sBps < 0 ? '#ef4444' : '#10b981' }}>
                    {yieldCurve.spread2s10sBps.toFixed(1)} bps
                  </strong>
                </div>
                <div>
                  3m10y Spread:{' '}
                  <strong style={{ color: yieldCurve.spread3m10yBps < 0 ? '#ef4444' : '#10b981' }}>
                    {yieldCurve.spread3m10yBps.toFixed(1)} bps
                  </strong>
                </div>
                <div style={{ marginTop: 4, color: yieldCurve.isInverted ? '#fca5a5' : '#86efac' }}>
                  {yieldCurve.isInverted ? '⚠ INVERSION REGIME ACTIVE' : '✓ Normal Upward Term Slope'}
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Persistent Mandatory Attribution Footer */}
      <AuthorBadge pluginTitle="EigenDesk 3D Market Surfaces" feedStatus={feedStatus} compact />
    </div>
  );
};

