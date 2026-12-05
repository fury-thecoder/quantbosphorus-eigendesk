import React, { Component, ErrorInfo, ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { PanelProps } from '@grafana/data';
import {
  AuthorBadge,
  DealerPositioningModel,
  DEFAULT_SHOCK_STATE,
  DerivativesFlowSnapshot,
  DerivativesFlowSuite,
  GexResult,
  HawkesFlowAnalysis,
  isGlobalExecutionActive,
  LeadLagMatrixResult,
  LiquidationHeatmapFrame,
  StressShockState,
  subscribeGlobalExecution,
  subscribeQuantShock,
  VenueId,
} from '@quantbosphorus/quant-core';
import { DEFAULT_DERIVATIVES_FLOW_OPTIONS, DerivativesFlowPanelOptions, DerivativesPanelView } from '../types';

type Props = PanelProps<DerivativesFlowPanelOptions>;

interface BoundaryState {
  error: Error | null;
}

class PanelErrorBoundary extends Component<{ children: ReactNode }, BoundaryState> {
  state: BoundaryState = { error: null };

  static getDerivedStateFromError(error: Error): BoundaryState {
    return { error };
  }

  componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Handled gracefully in fallback UI
  }

  render(): ReactNode {
    if (this.state.error) {
      return (
        <div
          style={{
            height: '100%',
            padding: 12,
            background: '#080d1a',
            color: '#e2e8f0',
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            fontSize: 12,
          }}
        >
          <div>
            <div style={{ color: '#f87171', fontWeight: 700, marginBottom: 6 }}>
              Derivatives Flow Renderer Recovery
            </div>
            <div style={{ color: '#94a3b8' }}>{this.state.error.message}</div>
          </div>
          <AuthorBadge pluginTitle="Derivatives Flow, GEX & Lead-Lag AI" compact />
        </div>
      );
    }
    return this.props.children;
  }
}

function fmtUsd(v: number): string {
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(1)}K`;
  return `${sign}$${abs.toFixed(0)}`;
}

function fmtPx(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v <= 0) return '—';
  return v >= 1000 ? `$${v.toLocaleString('en-US', { maximumFractionDigits: 0 })}` : `$${v.toFixed(2)}`;
}

function venueShort(v: VenueId | null): string {
  if (v === 'BINANCE_SPOT') return 'BIN-SPOT';
  if (v === 'BINANCE_FUTURES') return 'BIN-FUT';
  if (v === 'DERIBIT') return 'DERIBIT';
  return 'TIE';
}

const LiquidationHeatmapCard: React.FC<{
  frame: LiquidationHeatmapFrame;
  showMarkers: boolean;
  expanded: boolean;
}> = ({ frame, showMarkers, expanded }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const cssW = Math.max(220, canvas.clientWidth || (expanded ? 640 : 320));
    const cssH = Math.max(120, canvas.clientHeight || (expanded ? 280 : 145));
    const dpr = typeof window !== 'undefined' ? Math.min(2, window.devicePixelRatio || 1) : 1;
    canvas.width = Math.round(cssW * dpr);
    canvas.height = Math.round(cssH * dpr);
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    ctx.fillStyle = '#060a14';
    ctx.fillRect(0, 0, cssW, cssH);

    const padL = 52;
    const padR = 10;
    const padT = 8;
    const padB = 18;
    const plotW = Math.max(40, cssW - padL - padR);
    const plotH = Math.max(40, cssH - padT - padB);

    const C = frame.timeColumns;
    const B = frame.priceBins;

    // Render 2D Float32Array heatmap via offscreen ImageData -> hardware-scaled drawImage
    let drewImageData = false;
    if (typeof document !== 'undefined' && C > 0 && B > 0) {
      try {
        const off = document.createElement('canvas');
        off.width = C;
        off.height = B;
        const offCtx = off.getContext('2d');
        if (offCtx && typeof offCtx.createImageData === 'function') {
          const img = offCtx.createImageData(C, B);
          const data = img.data;
          for (let c = 0; c < C; c++) {
            const colBase = c * B;
            for (let b = 0; b < B; b++) {
              const row = B - 1 - b; // high price at top
              const pIdx = (row * C + c) * 4;
              const lqL = frame.liquidationLong[colBase + b] || 0;
              const lqS = frame.liquidationShort[colBase + b] || 0;
              const bid = frame.spotBid[colBase + b] || 0;
              const ask = frame.spotAsk[colBase + b] || 0;
              const real = frame.realized[colBase + b] || 0;

              // Composite RGBA: amber/gold (long liq), magenta/violet (short liq), emerald/cyan (spot walls), bright white-red (realized)
              const r = Math.min(255, Math.round(6 + 245 * lqL + 220 * lqS + 18 * ask + 255 * real));
              const g = Math.min(255, Math.round(10 + 165 * lqL + 45 * lqS + 145 * bid + 70 * ask + 210 * real));
              const bl = Math.min(255, Math.round(22 + 24 * lqL + 235 * lqS + 120 * bid + 185 * ask + 220 * real));
              data[pIdx] = r;
              data[pIdx + 1] = g;
              data[pIdx + 2] = bl;
              data[pIdx + 3] = 255;
            }
          }
          offCtx.putImageData(img, 0, 0);
          ctx.imageSmoothingEnabled = true;
          ctx.drawImage(off, padL, padT, plotW, plotH);
          drewImageData = true;
        }
      } catch {
        drewImageData = false;
      }
    }

    if (!drewImageData && C > 0 && B > 0) {
      const cellW = plotW / C;
      const cellH = plotH / B;
      for (let c = 0; c < C; c += 2) {
        for (let b = 0; b < B; b += 2) {
          const lqL = frame.liquidationLong[c * B + b] || 0;
          const lqS = frame.liquidationShort[c * B + b] || 0;
          if (lqL > 0.08 || lqS > 0.08) {
            ctx.fillStyle = lqL >= lqS ? `rgba(245,158,11,${lqL})` : `rgba(232,121,249,${lqS})`;
            ctx.fillRect(padL + c * cellW, padT + (B - 1 - b) * cellH, cellW * 2 + 0.5, cellH * 2 + 0.5);
          }
        }
      }
    }

    // Price axis & Spot reference line
    const pMin = frame.priceMin;
    const pMax = frame.priceMax;
    const pRange = Math.max(1e-6, pMax - pMin);
    const yOf = (px: number): number => padT + (1 - (px - pMin) / pRange) * plotH;

    ctx.strokeStyle = 'rgba(148,163,184,0.22)';
    ctx.lineWidth = 1;
    ctx.strokeRect(padL, padT, plotW, plotH);

    ctx.fillStyle = '#94a3b8';
    ctx.font = '10px ui-monospace, monospace';
    ctx.textAlign = 'right';
    ctx.textBaseline = 'middle';
    for (let i = 0; i <= 4; i++) {
      const frac = i / 4;
      const px = pMin + (1 - frac) * pRange;
      const y = padT + frac * plotH;
      ctx.fillText(px >= 1000 ? `${Math.round(px)}` : px.toFixed(1), padL - 4, y);
    }

    // Spot line
    const spotY = yOf(frame.spotPrice);
    if (spotY >= padT && spotY <= padT + plotH) {
      ctx.save();
      ctx.strokeStyle = '#38bdf8';
      ctx.lineWidth = 1.4;
      ctx.setLineDash([4, 3]);
      ctx.beginPath();
      ctx.moveTo(padL, spotY);
      ctx.lineTo(padL + plotW, spotY);
      ctx.stroke();
      ctx.restore();
    }

    // Stop-hunt setup markers
    if (showMarkers && frame.setups.length > 0) {
      frame.setups.slice(0, expanded ? 5 : 3).forEach((s) => {
        const sy = yOf(s.level);
        if (sy < padT || sy > padT + plotH) return;
        const color = s.direction === 'DOWN' ? '#fbbf24' : '#f472b6';
        ctx.save();
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.setLineDash([2, 2]);
        ctx.beginPath();
        ctx.moveTo(padL, sy);
        ctx.lineTo(padL + plotW, sy);
        ctx.stroke();
        ctx.fillStyle = color;
        ctx.font = '9px ui-monospace, monospace';
        ctx.textAlign = 'right';
        ctx.fillText(
          `${s.direction === 'DOWN' ? '▼ LONG LIQ' : '▲ SHORT LIQ'} ${fmtUsd(s.clusterNotionalUsd)} (${Math.round(s.score * 100)}%)`,
          padL + plotW - 4,
          Math.max(padT + 8, sy - 5)
        );
        ctx.restore();
      });
    }

    // Legend footer
    ctx.fillStyle = '#94a3b8';
    ctx.font = '9px ui-monospace, monospace';
    ctx.textAlign = 'left';
    ctx.fillText('■ Long Liq (Amber)  ■ Short Liq (Magenta)  ■ Spot Walls (Cyan/Green)  -- Spot', padL, cssH - 5);
  }, [frame, showMarkers, expanded]);

  const f = frame.funding;
  const crowdColor =
    f.crowdedSide === 'LONGS_CROWDED' ? '#f59e0b' : f.crowdedSide === 'SHORTS_CROWDED' ? '#e879f9' : '#38bdf8';

  return (
    <div
      style={{
        background: '#0a1020',
        border: '1px solid rgba(56,189,248,0.18)',
        borderRadius: 6,
        padding: 8,
        display: 'flex',
        flexDirection: 'column',
        minHeight: 0,
        overflow: 'hidden',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4, gap: 6, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: '#f8fafc' }}>
          LIQUIDATION &amp; FUNDING STOP-HUNT HEATMAP
        </span>
        <span
          style={{
            fontSize: 9,
            fontWeight: 700,
            padding: '1px 6px',
            borderRadius: 10,
            background: `${crowdColor}22`,
            color: crowdColor,
            border: `1px solid ${crowdColor}66`,
          }}
        >
          {f.crowdedSide} • {f.annualizedFundingPct >= 0 ? '+' : ''}
          {f.annualizedFundingPct.toFixed(1)}% APR
        </span>
      </div>
      <div style={{ display: 'flex', gap: 10, fontSize: 10, color: '#94a3b8', marginBottom: 4, flexWrap: 'wrap' }}>
        <span>OI: <strong style={{ color: '#e2e8f0' }}>{fmtUsd(f.openInterestUsd)}</strong> ({f.oiDeltaPct >= 0 ? '+' : ''}{f.oiDeltaPct.toFixed(2)}%)</span>
        <span>Long Pool: <strong style={{ color: '#fbbf24' }}>{fmtUsd(frame.estimatedLongLiquidationUsd)}</strong></span>
        <span>Short Pool: <strong style={{ color: '#e879f9' }}>{fmtUsd(frame.estimatedShortLiquidationUsd)}</strong></span>
        <span>Wall-Liq r: <strong style={{ color: '#38bdf8' }}>{frame.wallClusterCorrelation.toFixed(2)}</strong></span>
        <span>Setups: <strong style={{ color: '#34d399' }}>{frame.setups.length}</strong></span>
      </div>
      <div style={{ flex: 1, minHeight: expanded ? 220 : 120, position: 'relative' }}>
        <canvas ref={canvasRef} style={{ width: '100%', height: '100%', display: 'block', borderRadius: 4 }} />
      </div>
    </div>
  );
};

const HawkesCard: React.FC<{ hawkes: HawkesFlowAnalysis; expanded: boolean }> = ({ hawkes, expanded }) => {
  const { univariate: u, multivariate: m, classification: c } = hawkes;
  const verdictStyle: Record<string, { bg: string; fg: string; label: string }> = {
    ALGORITHMIC_CASCADE: { bg: '#ef444428', fg: '#f87171', label: 'ALGORITHMIC CASCADE' },
    ORGANIC_LIQUIDITY_WAVE: { bg: '#10b98128', fg: '#34d399', label: 'ORGANIC LIQUIDITY WAVE' },
    AMBIGUOUS_TRANSITION: { bg: '#f59e0b28', fg: '#fbbf24', label: 'TRANSITION REGIME' },
    NO_SPIKE: { bg: '#33415555', fg: '#94a3b8', label: 'NO PRICE SPIKE' },
  };
  const badge = verdictStyle[c.label] || verdictStyle.NO_SPIKE;

  const sparkW = 260;
  const sparkH = expanded ? 120 : 66;
  const hist = hawkes.intensityHistory.length > 1 ? hawkes.intensityHistory : [u.intensity, u.intensity];
  const brHist = hawkes.branchingHistory.length > 1 ? hawkes.branchingHistory : [m.spectralRadius, m.spectralRadius];
  const maxLam = Math.max(10, ...hist);
  const lamPoints = hist
    .map((v, i) => `${((i / Math.max(1, hist.length - 1)) * sparkW).toFixed(1)},${(sparkH - 6 - (v / maxLam) * (sparkH - 12)).toFixed(1)}`)
    .join(' ');
  const brPoints = brHist
    .map((v, i) => `${((i / Math.max(1, brHist.length - 1)) * sparkW).toFixed(1)},${(sparkH - 6 - Math.min(1, v) * (sparkH - 12)).toFixed(1)}`)
    .join(' ');

  return (
    <div
      style={{
        background: '#0a1020',
        border: '1px solid rgba(56,189,248,0.18)',
        borderRadius: 6,
        padding: 8,
        display: 'flex',
        flexDirection: 'column',
        gap: 6,
        minHeight: 0,
        overflow: 'hidden',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: '#f8fafc' }}>
          HAWKES λ(t) INTENSITY &amp; SPIKE CLASSIFIER
        </span>
        <span
          style={{
            fontSize: 9,
            fontWeight: 700,
            padding: '2px 7px',
            borderRadius: 10,
            background: badge.bg,
            color: badge.fg,
            border: `1px solid ${badge.fg}66`,
          }}
        >
          {badge.label}
        </span>
      </div>

      <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 4, fontSize: 10 }}>
        <div style={{ background: '#0f172a', padding: '4px 6px', borderRadius: 4 }}>
          <div style={{ color: '#64748b', fontSize: 9 }}>λ(t) Rate</div>
          <div style={{ color: '#38bdf8', fontWeight: 700 }}>{u.intensity.toFixed(1)}/s</div>
        </div>
        <div style={{ background: '#0f172a', padding: '4px 6px', borderRadius: 4 }}>
          <div style={{ color: '#64748b', fontSize: 9 }}>Branch ρ(N)</div>
          <div style={{ color: m.spectralRadius >= 0.7 ? '#f87171' : '#34d399', fontWeight: 700 }}>
            {m.spectralRadius.toFixed(2)}
          </div>
        </div>
        <div style={{ background: '#0f172a', padding: '4px 6px', borderRadius: 4 }}>
          <div style={{ color: '#64748b', fontSize: 9 }}>Half-Life</div>
          <div style={{ color: '#e2e8f0', fontWeight: 700 }}>{Math.round(u.halfLifeMs)}ms</div>
        </div>
        <div style={{ background: '#0f172a', padding: '4px 6px', borderRadius: 4 }}>
          <div style={{ color: '#64748b', fontSize: 9 }}>Iso s(x)</div>
          <div style={{ color: c.isolationScore >= 0.64 ? '#fbbf24' : '#e2e8f0', fontWeight: 700 }}>
            {c.isolationScore.toFixed(2)}
          </div>
        </div>
      </div>

      {/* Cascade vs Organic Probability Bar */}
      <div>
        <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 9, color: '#94a3b8', marginBottom: 2 }}>
          <span>Organic Wave: <strong style={{ color: '#34d399' }}>{(c.organicProbability * 100).toFixed(0)}%</strong></span>
          <span>Algo Cascade: <strong style={{ color: '#f87171' }}>{(c.cascadeProbability * 100).toFixed(0)}%</strong></span>
        </div>
        <div style={{ height: 6, background: '#1e293b', borderRadius: 3, overflow: 'hidden', display: 'flex' }}>
          <div style={{ width: `${(c.organicProbability * 100).toFixed(1)}%`, background: '#10b981' }} />
          <div style={{ width: `${(c.cascadeProbability * 100).toFixed(1)}%`, background: '#ef4444' }} />
        </div>
      </div>

      <div style={{ display: 'flex', gap: 8, flex: 1, minHeight: 0, alignItems: 'center' }}>
        {/* Sparklines */}
        <svg viewBox={`0 0 ${sparkW} ${sparkH}`} style={{ flex: 1, height: '100%', minHeight: sparkH, background: '#060a14', borderRadius: 4 }}>
          <line x1={0} y1={sparkH - 6 - 0.7 * (sparkH - 12)} x2={sparkW} y2={sparkH - 6 - 0.7 * (sparkH - 12)} stroke="#ef444455" strokeDasharray="3 3" />
          <polyline fill="none" stroke="#38bdf8" strokeWidth={1.6} points={lamPoints} />
          <polyline fill="none" stroke="#f59e0b" strokeWidth={1.3} points={brPoints} />
          <text x={5} y={11} fill="#38bdf8" fontSize={8.5} fontFamily="monospace">λ(t) total</text>
          <text x={68} y={11} fill="#f59e0b" fontSize={8.5} fontFamily="monospace">ρ(N) branch</text>
        </svg>

        {/* 2x2 Multivariate Branching Matrix N_kj */}
        <div style={{ width: 112, fontSize: 9, fontFamily: 'ui-monospace, monospace' }}>
          <div style={{ color: '#94a3b8', marginBottom: 2 }}>Matrix N (BUY/SELL)</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 3 }}>
            {m.branchingMatrix.slice(0, 2).flatMap((row, r) =>
              row.slice(0, 2).map((val, col) => (
                <div
                  key={`${r}-${col}`}
                  style={{
                    background: val >= 0.55 ? '#ef444433' : val >= 0.3 ? '#f59e0b22' : '#0f172a',
                    border: '1px solid rgba(148,163,184,0.2)',
                    borderRadius: 3,
                    padding: '3px 4px',
                    textAlign: 'center',
                    color: '#e2e8f0',
                  }}
                >
                  <div style={{ fontSize: 7.5, color: '#64748b' }}>
                    {r === 0 ? 'B' : 'S'}←{col === 0 ? 'B' : 'S'}
                  </div>
                  <strong>{val.toFixed(2)}</strong>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

const GexProfileCard: React.FC<{
  gex: GexResult;
  onToggleModel: () => void;
  expanded: boolean;
}> = ({ gex, onToggleModel, expanded }) => {
  const svgW = 360;
  const svgH = expanded ? 210 : 112;
  const padL = 34;
  const padR = 10;
  const padT = 12;
  const padB = 18;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;

  const spots = gex.curveSpots;
  const curve = gex.curveTotalGex;
  const minS = spots.length > 0 ? spots[0] : gex.spot * 0.8;
  const maxS = spots.length > 0 ? spots[spots.length - 1] : gex.spot * 1.2;
  const spanS = Math.max(1e-6, maxS - minS);
  const xOf = (s: number): number => padL + ((s - minS) / spanS) * plotW;

  const nearStrikes = gex.strikes.filter((r) => r.strike >= minS && r.strike <= maxS);
  const maxBar = Math.max(1, ...nearStrikes.map((r) => Math.abs(r.netGexUsd)));
  const maxCurve = Math.max(1, ...curve.map((v) => Math.abs(v)));
  const midY = padT + plotH / 2;

  const curvePts = spots
    .map((s, i) => `${xOf(s).toFixed(1)},${(midY - (curve[i] / maxCurve) * (plotH * 0.44)).toFixed(1)}`)
    .join(' ');

  const regimeColor = gex.regime === 'POSITIVE_GAMMA_PINNING' ? '#34d399' : '#f87171';

  return (
    <div
      style={{
        background: '#0a1020',
        border: '1px solid rgba(56,189,248,0.18)',
        borderRadius: 6,
        padding: 8,
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        minHeight: 0,
        overflow: 'hidden',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: '#f8fafc' }}>
          DERIBIT GAMMA EXPOSURE (GEX) &amp; ZERO-GAMMA FLIP
        </span>
        <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
          <button
            type="button"
            onClick={onToggleModel}
            style={{
              fontSize: 9,
              padding: '1px 6px',
              borderRadius: 4,
              border: '1px solid rgba(56,189,248,0.4)',
              background: '#0f172a',
              color: '#7dd3fc',
              cursor: 'pointer',
            }}
          >
            {gex.model === 'TRADE_DIRECTION_INFERENCE' ? 'Model: Taker Flow' : 'Model: Short C / Long P'}
          </button>
          <span
            style={{
              fontSize: 9,
              fontWeight: 700,
              padding: '1px 6px',
              borderRadius: 10,
              background: `${regimeColor}22`,
              color: regimeColor,
              border: `1px solid ${regimeColor}66`,
            }}
          >
            {gex.regime === 'POSITIVE_GAMMA_PINNING' ? '+GEX PINNING' : '-GEX SQUEEZE'}
          </span>
        </div>
      </div>

      <div style={{ display: 'flex', gap: 10, fontSize: 10, color: '#94a3b8', flexWrap: 'wrap' }}>
        <span>Net GEX: <strong style={{ color: regimeColor }}>{fmtUsd(gex.totalNetGexUsd)}</strong>/1%</span>
        <span>Zero-Gamma: <strong style={{ color: '#fbbf24' }}>{fmtPx(gex.zeroGammaLevel)}</strong></span>
        <span>Call Wall: <strong style={{ color: '#f472b6' }}>{fmtPx(gex.callWall)}</strong></span>
        <span>Put Wall: <strong style={{ color: '#34d399' }}>{fmtPx(gex.putWall)}</strong></span>
        <span>Squeeze: <strong style={{ color: gex.squeeze.risk === 'NONE' ? '#94a3b8' : '#f87171' }}>{gex.squeeze.risk}</strong></span>
      </div>

      <svg viewBox={`0 0 ${svgW} ${svgH}`} style={{ width: '100%', flex: 1, minHeight: svgH, background: '#060a14', borderRadius: 4 }}>
        {/* Zero line */}
        <line x1={padL} y1={midY} x2={svgW - padR} y2={midY} stroke="rgba(148,163,184,0.35)" strokeWidth={1} />

        {/* Per-strike Net GEX bars */}
        {nearStrikes.map((r) => {
          const x = xOf(r.strike);
          const barW = Math.max(2.5, plotW / Math.max(14, nearStrikes.length + 2) - 1);
          const h = (Math.abs(r.netGexUsd) / maxBar) * (plotH * 0.42);
          const pos = r.netGexUsd >= 0;
          return (
            <rect
              key={r.strike}
              x={x - barW / 2}
              y={pos ? midY - h : midY}
              width={barW}
              height={Math.max(1, h)}
              fill={pos ? '#10b98188' : '#ef444488'}
            />
          );
        })}

        {/* Continuous Total GEX Curve */}
        {spots.length > 1 && <polyline fill="none" stroke="#38bdf8" strokeWidth={1.8} points={curvePts} />}

        {/* Spot Marker */}
        <line x1={xOf(gex.spot)} y1={padT} x2={xOf(gex.spot)} y2={svgH - padB} stroke="#e2e8f0" strokeDasharray="3 3" strokeWidth={1.1} />
        <text x={xOf(gex.spot) + 3} y={padT + 9} fill="#e2e8f0" fontSize={8.5} fontFamily="monospace">
          SPOT
        </text>

        {/* Zero-Gamma Flip Marker */}
        {gex.zeroGammaLevel !== null && gex.zeroGammaLevel >= minS && gex.zeroGammaLevel <= maxS && (
          <g>
            <line
              x1={xOf(gex.zeroGammaLevel)}
              y1={padT}
              x2={xOf(gex.zeroGammaLevel)}
              y2={svgH - padB}
              stroke="#fbbf24"
              strokeWidth={1.5}
            />
            <circle cx={xOf(gex.zeroGammaLevel)} cy={midY} r={3.5} fill="#fbbf24" />
            <text x={Math.min(svgW - 65, xOf(gex.zeroGammaLevel) + 4)} y={midY - 5} fill="#fbbf24" fontSize={8.5} fontFamily="monospace">
              0-GEX {Math.round(gex.zeroGammaLevel)}
            </text>
          </g>
        )}

        {/* X axis bounds */}
        <text x={padL} y={svgH - 4} fill="#64748b" fontSize={8.5} fontFamily="monospace">
          {Math.round(minS)}
        </text>
        <text x={svgW - padR} y={svgH - 4} textAnchor="end" fill="#64748b" fontSize={8.5} fontFamily="monospace">
          {Math.round(maxS)}
        </text>
        <text x={4} y={padT + 8} fill="#34d399" fontSize={8} fontFamily="monospace">+GEX</text>
        <text x={4} y={svgH - padB - 2} fill="#f87171" fontSize={8} fontFamily="monospace">-GEX</text>
      </svg>
    </div>
  );
};

const LeadLagCard: React.FC<{ leadLag: LeadLagMatrixResult; expanded: boolean }> = ({ leadLag, expanded }) => {
  const svgW = 300;
  const svgH = expanded ? 185 : 96;
  const padL = 26;
  const padR = 10;
  const padT = 10;
  const padB = 16;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const pairColors = ['#38bdf8', '#f59e0b', '#e879f9'];

  const xOfLag = (lagMs: number): number => padL + ((lagMs + 100) / 200) * plotW;
  const yOfCorr = (c: number): number => padT + (1 - (Math.max(-0.4, Math.min(1, c)) + 0.4) / 1.4) * plotH;

  return (
    <div
      style={{
        background: '#0a1020',
        border: '1px solid rgba(56,189,248,0.18)',
        borderRadius: 6,
        padding: 8,
        display: 'flex',
        flexDirection: 'column',
        gap: 5,
        minHeight: 0,
        overflow: 'hidden',
      }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: '#f8fafc' }}>
          CROSS-EXCHANGE HAYASHI-YOSHIDA LEAD-LAG (-100..+100ms)
        </span>
        <span
          style={{
            fontSize: 9,
            fontWeight: 700,
            padding: '1px 6px',
            borderRadius: 10,
            background: '#38bdf822',
            color: '#38bdf8',
            border: '1px solid #38bdf866',
          }}
        >
          LEADER: {venueShort(leadLag.leader)}
        </span>
      </div>

      <div style={{ display: 'flex', gap: 8, fontSize: 10, color: '#94a3b8', flexWrap: 'wrap' }}>
        {leadLag.venues.map((v) => {
          const lag = leadLag.followerLagMs[v] || 0;
          const isLead = leadLag.leader === v;
          return (
            <span key={v}>
              {venueShort(v)}:{' '}
              <strong style={{ color: isLead ? '#34d399' : '#fbbf24' }}>
                {isLead ? '0ms (LEAD)' : `+${Math.max(0, lag).toFixed(1)}ms`}
              </strong>{' '}
              <span style={{ color: '#64748b' }}>({leadLag.tickCounts[v]}t)</span>
            </span>
          );
        })}
      </div>

      <div style={{ display: 'flex', gap: 8, flex: 1, minHeight: 0 }}>
        {/* Overlaid Hayashi-Yoshida correlation curves */}
        <svg viewBox={`0 0 ${svgW} ${svgH}`} style={{ flex: 1, height: '100%', minHeight: svgH, background: '#060a14', borderRadius: 4 }}>
          <line x1={xOfLag(0)} y1={padT} x2={xOfLag(0)} y2={svgH - padB} stroke="rgba(148,163,184,0.35)" strokeDasharray="3 3" />
          <line x1={padL} y1={yOfCorr(0)} x2={svgW - padR} y2={yOfCorr(0)} stroke="rgba(148,163,184,0.22)" />

          {leadLag.pairs.map((p, idx) => {
            const color = pairColors[idx % pairColors.length];
            const pts = p.lagsMs
              .map((l, k) => `${xOfLag(l).toFixed(1)},${yOfCorr(p.correlation[k] || 0).toFixed(1)}`)
              .join(' ');
            const pkX = xOfLag(Math.max(-100, Math.min(100, p.lagMs)));
            const pkY = yOfCorr(p.peakCorrelation);
            return (
              <g key={`${p.a}-${p.b}`}>
                <polyline fill="none" stroke={color} strokeWidth={1.6} points={pts} />
                {p.sufficient && <circle cx={pkX} cy={pkY} r={3} fill={color} />}
              </g>
            );
          })}

          <text x={padL} y={svgH - 4} fill="#64748b" fontSize={8} fontFamily="monospace">-100ms</text>
          <text x={xOfLag(0)} y={svgH - 4} textAnchor="middle" fill="#94a3b8" fontSize={8} fontFamily="monospace">0ms</text>
          <text x={svgW - padR} y={svgH - 4} textAnchor="end" fill="#64748b" fontSize={8} fontFamily="monospace">+100ms</text>
        </svg>

        {/* Compact 3x3 antisymmetric lag matrix */}
        <div style={{ width: expanded ? 185 : 138, fontSize: 9, fontFamily: 'ui-monospace, monospace' }}>
          <div style={{ color: '#94a3b8', marginBottom: 2 }}>Lag Matrix (ms)</div>
          <div style={{ display: 'grid', gridTemplateColumns: '42px repeat(3, 1fr)', gap: 2 }}>
            <div />
            {leadLag.venues.map((v) => (
              <div key={v} style={{ textAlign: 'center', color: '#64748b', fontSize: 8 }}>
                {venueShort(v).replace('BIN-', '')}
              </div>
            ))}
            {leadLag.venues.map((rv, i) => (
              <React.Fragment key={rv}>
                <div style={{ color: '#94a3b8', fontSize: 8, alignSelf: 'center' }}>
                  {venueShort(rv).replace('BIN-', '')}
                </div>
                {leadLag.venues.map((cv, j) => {
                  const ms = leadLag.lagMatrixMs[i]?.[j] || 0;
                  const bg = i === j ? '#0f172a' : ms > 2 ? '#10b98126' : ms < -2 ? '#ef444426' : '#1e293b66';
                  return (
                    <div
                      key={`${rv}-${cv}`}
                      style={{
                        background: bg,
                        borderRadius: 3,
                        padding: '3px 2px',
                        textAlign: 'center',
                        color: i === j ? '#64748b' : '#e2e8f0',
                        fontSize: 8.5,
                      }}
                    >
                      {i === j ? '—' : `${ms >= 0 ? '+' : ''}${Math.round(ms)}`}
                    </div>
                  );
                })}
              </React.Fragment>
            ))}
          </div>
          <div style={{ marginTop: 4, display: 'flex', flexDirection: 'column', gap: 1 }}>
            {leadLag.pairs.map((p, idx) => (
              <div key={`${p.a}-${p.b}-lbl`} style={{ fontSize: 8, color: pairColors[idx % pairColors.length] }}>
                ● {venueShort(p.a).replace('BIN-', '')}/{venueShort(p.b).replace('BIN-', '')}: {p.lagMs >= 0 ? '+' : ''}
                {p.lagMs.toFixed(0)}ms (ρ={p.peakCorrelation.toFixed(2)})
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
};

const DerivativesFlowPanelInner: React.FC<Props> = ({ data, options, width, height }) => {
  const opts: DerivativesFlowPanelOptions = { ...DEFAULT_DERIVATIVES_FLOW_OPTIONS, ...options };
  const [view, setView] = useState<DerivativesPanelView>(opts.defaultView);
  const [gexModel, setGexModel] = useState<DealerPositioningModel>(opts.gexModel);
  const [shock, setShock] = useState<StressShockState>(DEFAULT_SHOCK_STATE);
  const [globalPaused, setGlobalPaused] = useState<boolean>(isGlobalExecutionActive);

  const fallbackSuiteRef = useRef<DerivativesFlowSuite | null>(null);
  const frozenSnapshotRef = useRef<DerivativesFlowSnapshot | null>(null);

  useEffect(() => {
    setView(opts.defaultView);
  }, [opts.defaultView]);

  useEffect(() => {
    setGexModel(opts.gexModel);
  }, [opts.gexModel]);

  useEffect(() => {
    return subscribeQuantShock((next) => setShock(next));
  }, []);

  useEffect(() => {
    return subscribeGlobalExecution((next) => setGlobalPaused(next.active));
  }, []);

  const incomingSnapshot = useMemo<DerivativesFlowSnapshot | null>(() => {
    const first = data?.series?.[0];
    const custom = first?.meta?.custom as { derivativesFlow?: DerivativesFlowSnapshot } | undefined;
    return custom?.derivativesFlow || null;
  }, [data]);

  const snapshot = useMemo<DerivativesFlowSnapshot>(() => {
    if (globalPaused && frozenSnapshotRef.current) {
      return frozenSnapshotRef.current;
    }
    if (incomingSnapshot && gexModel === incomingSnapshot.gex.model) {
      frozenSnapshotRef.current = incomingSnapshot;
      return incomingSnapshot;
    }
    if (!fallbackSuiteRef.current) {
      const suite = new DerivativesFlowSuite('BTCUSDT', 2024502090);
      const baseE = Date.now();
      for (let i = 0; i < 18; i++) {
        suite.stepSynthetic({
          nowE: baseE - (18 - i) * 450,
          regime: shock.presetRegime,
          shock,
          targetSpot: 94500 * (1 + shock.spotShockPct / 100),
          atmVol: 0.55,
        });
      }
      fallbackSuiteRef.current = suite;
    }
    const suite = fallbackSuiteRef.current;
    suite.gexModel = gexModel;
    const nowE = Date.now();
    const spot = incomingSnapshot?.spotPrice || 94500 * (1 + shock.spotShockPct / 100);
    suite.stepSynthetic({
      nowE,
      regime: shock.presetRegime,
      shock,
      targetSpot: spot,
      atmVol: 0.55,
    });
    const localSnap = suite.computeSnapshot(nowE, incomingSnapshot?.hawkes.classification.isolationScore ?? 0.42, spot, 0.35);
    // When only GEX model was toggled interactively, keep live hawkes/heatmap/leadLag from datasource
    const finalSnap = incomingSnapshot
      ? {
          ...incomingSnapshot,
          gex: localSnap.gex,
        }
      : localSnap;
    frozenSnapshotRef.current = finalSnap;
    return finalSnap;
  }, [incomingSnapshot, gexModel, shock, globalPaused]);

  const tabs: Array<{ id: DerivativesPanelView; label: string }> = [
    { id: 'SPLIT_QUAD', label: 'QUAD OVERVIEW' },
    { id: 'LIQ_HEATMAP', label: 'LIQ HEATMAP' },
    { id: 'HAWKES_CASCADE', label: 'HAWKES AI' },
    { id: 'DERIBIT_GEX', label: 'DERIBIT GEX' },
    { id: 'LEAD_LAG_HY', label: 'LEAD-LAG HY' },
  ];

  const isCompactWidth = width < 700;

  return (
    <div
      style={{
        width,
        height,
        background: '#070b16',
        color: '#e2e8f0',
        display: 'flex',
        flexDirection: 'column',
        padding: 8,
        gap: 6,
        boxSizing: 'border-box',
        overflow: 'hidden',
        fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
      }}
    >
      {/* Top Toolbar */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', gap: 4, flexWrap: 'wrap' }}>
          {tabs.map((t) => {
            const active = view === t.id;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setView(t.id)}
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  padding: '3px 8px',
                  borderRadius: 4,
                  border: active ? '1px solid #38bdf8' : '1px solid rgba(148,163,184,0.22)',
                  background: active ? '#0c4a6e' : '#0f172a',
                  color: active ? '#e0f2fe' : '#94a3b8',
                  cursor: 'pointer',
                }}
              >
                {t.label}
              </button>
            );
          })}
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 10, color: '#94a3b8' }}>
          <span>
            {snapshot.symbol} <strong style={{ color: '#f8fafc' }}>{fmtPx(snapshot.spotPrice)}</strong>
          </span>
          <span>
            Compute: <strong style={{ color: '#34d399' }}>{snapshot.computeMicros}µs</strong>
          </span>
        </div>
      </div>

      {/* Main Content Area */}
      {view === 'SPLIT_QUAD' ? (
        <div
          style={{
            flex: 1,
            minHeight: 0,
            display: 'grid',
            gridTemplateColumns: isCompactWidth ? '1fr' : '1fr 1fr',
            gridTemplateRows: isCompactWidth ? 'repeat(4, minmax(120px, 1fr))' : '1fr 1fr',
            gap: 6,
            overflow: 'auto',
          }}
        >
          <LiquidationHeatmapCard
            frame={snapshot.liquidationHeatmap}
            showMarkers={opts.showStopHuntMarkers}
            expanded={false}
          />
          <HawkesCard hawkes={snapshot.hawkes} expanded={false} />
          <GexProfileCard
            gex={snapshot.gex}
            onToggleModel={() =>
              setGexModel((m) =>
                m === 'TRADE_DIRECTION_INFERENCE' ? 'SHORT_CALLS_LONG_PUTS' : 'TRADE_DIRECTION_INFERENCE'
              )
            }
            expanded={false}
          />
          <LeadLagCard leadLag={snapshot.leadLag} expanded={false} />
        </div>
      ) : (
        <div style={{ flex: 1, minHeight: 0, display: 'flex', flexDirection: 'column' }}>
          {view === 'LIQ_HEATMAP' && (
            <LiquidationHeatmapCard
              frame={snapshot.liquidationHeatmap}
              showMarkers={opts.showStopHuntMarkers}
              expanded
            />
          )}
          {view === 'HAWKES_CASCADE' && <HawkesCard hawkes={snapshot.hawkes} expanded />}
          {view === 'DERIBIT_GEX' && (
            <GexProfileCard
              gex={snapshot.gex}
              onToggleModel={() =>
                setGexModel((m) =>
                  m === 'TRADE_DIRECTION_INFERENCE' ? 'SHORT_CALLS_LONG_PUTS' : 'TRADE_DIRECTION_INFERENCE'
                )
              }
              expanded
            />
          )}
          {view === 'LEAD_LAG_HY' && <LeadLagCard leadLag={snapshot.leadLag} expanded />}
        </div>
      )}

      {/* Mandatory Persistent Student Attribution Badge */}
      <AuthorBadge pluginTitle="Derivatives Flow, GEX & Lead-Lag AI" compact />
    </div>
  );
};

export const DerivativesFlowPanel: React.FC<Props> = (props) => (
  <PanelErrorBoundary>
    <DerivativesFlowPanelInner {...props} />
  </PanelErrorBoundary>
);

