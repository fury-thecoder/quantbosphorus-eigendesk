import React, { useState } from 'react';
import { CorrelationTopologyResult } from '@quantbosphorus/quant-core';

/**
 * Isometric geometric stacked-parallelogram logo mark inspired by the Owari brand showcase (frames 00:10-00:11).
 */
export const EigenDeskBrandLogo: React.FC<{ compact?: boolean }> = ({ compact = false }) => (
  <div style={{ display: 'inline-flex', alignItems: 'center', gap: 9, userSelect: 'none' }}>
    <svg width={compact ? 22 : 26} height={compact ? 22 : 26} viewBox="0 0 28 28" fill="none" aria-hidden="true">
      <path d="M5 10.5L11.5 6.5V15.5L5 19.5V10.5Z" fill="#0F172A" />
      <path d="M13 6L20 2V11.5L13 15.5V6Z" fill="#0F172A" />
      <path d="M5 21.5L11.5 17.5V23.5L5 27.5V21.5Z" fill="#16A34A" />
      <path d="M13 17.5L20 13.5V19.5L13 23.5V17.5Z" fill="#0F172A" />
    </svg>
    {!compact && (
      <span
        style={{
          fontSize: 19,
          fontWeight: 700,
          letterSpacing: '-0.03em',
          color: '#0F172A',
          lineHeight: 1,
        }}
      >
        eigendesk
      </span>
    )}
  </div>
);

export interface LineSeriesSpec {
  id: string;
  label: string;
  color: string;
  values: number[];
  fillArea?: boolean;
  dashed?: boolean;
}

/**
 * Clean light-mode multi-series SVG spline/area chart with dark charcoal hover tooltip pill
 * and right-edge green callout pills matching frames 00:03-00:04.
 */
export const InteractiveAreaLineChart: React.FC<{
  series: LineSeriesSpec[];
  xLabels: string[];
  unit?: string;
  height?: number;
  decimals?: number;
}> = ({ series, xLabels, unit = '', height = 175, decimals = 2 }) => {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const svgW = 460;
  const padL = 12;
  const padR = 72;
  const padT = 16;
  const padB = 26;
  const plotW = svgW - padL - padR;
  const plotH = height - padT - padB;

  const allVals = series.flatMap((s) => s.values).filter((v) => Number.isFinite(v));
  const minVal = allVals.length ? Math.min(...allVals) : 0;
  const maxVal = allVals.length ? Math.max(...allVals) : 1;
  const span = Math.max(1e-6, (maxVal - minVal) * 1.16);
  const lo = minVal - span * 0.08;

  const count = Math.max(2, ...series.map((s) => s.values.length));
  const xOf = (i: number) => padL + (i / Math.max(1, count - 1)) * plotW;
  const yOf = (v: number) => padT + (1 - (v - lo) / span) * plotH;

  const activeIdx = hoverIdx !== null ? Math.min(count - 1, Math.max(0, hoverIdx)) : null;
  const primary = series[0];

  return (
    <div style={{ position: 'relative', width: '100%' }}>
      <svg
        viewBox={`0 0 ${svgW} ${height}`}
        style={{ width: '100%', height: 'auto', display: 'block' }}
        onMouseLeave={() => setHoverIdx(null)}
        onMouseMove={(e) => {
          const rect = e.currentTarget.getBoundingClientRect();
          const relX = ((e.clientX - rect.left) / Math.max(1, rect.width)) * svgW;
          const frac = Math.max(0, Math.min(1, (relX - padL) / Math.max(1, plotW)));
          setHoverIdx(Math.round(frac * (count - 1)));
        }}
      >
        {[0, 0.33, 0.66, 1].map((f, idx) => {
          const y = padT + f * plotH;
          const v = lo + (1 - f) * span;
          return (
            <g key={idx}>
              <line x1={padL} y1={y} x2={svgW - padR} y2={y} stroke="#E5E7EB" strokeDasharray="3 3" strokeWidth={1} />
              {idx === 0 && (
                <text x={svgW - padR + 4} y={y + 3} fontSize={8.5} fill="#94A3B8" fontFamily="ui-monospace, monospace">
                  {v.toFixed(decimals)}
                  {unit}
                </text>
              )}
            </g>
          );
        })}

        {series.map((s) => {
          if (s.values.length < 2) return null;
          const pts = s.values.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ');
          const areaPts = `${xOf(0).toFixed(1)},${(padT + plotH).toFixed(1)} ${pts} ${xOf(s.values.length - 1).toFixed(
            1
          )},${(padT + plotH).toFixed(1)}`;
          const lastVal = s.values[s.values.length - 1];
          const lastY = yOf(lastVal);
          return (
            <g key={s.id}>
              {s.fillArea && <polygon points={areaPts} fill={s.color} fillOpacity={0.11} />}
              <polyline
                fill="none"
                stroke={s.color}
                strokeWidth={s.dashed ? 1.6 : 2.1}
                strokeDasharray={s.dashed ? '4 3' : undefined}
                points={pts}
              />
              {/* Right-edge callout pill matching Owari frames 00:03-00:04 */}
              <rect x={svgW - padR + 4} y={lastY - 8.5} width={64} height={17} rx={4} fill={s.color} />
              <text
                x={svgW - padR + 36}
                y={lastY + 3.2}
                textAnchor="middle"
                fontSize={9}
                fontWeight={700}
                fill="#FFFFFF"
                fontFamily="ui-monospace, monospace"
              >
                {lastVal.toFixed(decimals)}
                {unit}
              </text>
            </g>
          );
        })}

        {activeIdx !== null && primary && primary.values[activeIdx] !== undefined && (
          <g>
            <line
              x1={xOf(activeIdx)}
              y1={padT}
              x2={xOf(activeIdx)}
              y2={padT + plotH}
              stroke="#0F172A"
              strokeDasharray="2 2"
              strokeWidth={1}
              opacity={0.45}
            />
            <circle
              cx={xOf(activeIdx)}
              cy={yOf(primary.values[activeIdx])}
              r={4}
              fill="#FFFFFF"
              stroke="#0F172A"
              strokeWidth={2}
            />
            {/* Signature dark charcoal floating tooltip pill (frame 00:03-00:04) */}
            {(() => {
              const bx = Math.min(svgW - padR - 98, Math.max(padL + 2, xOf(activeIdx) - 48));
              const by = Math.max(padT + 2, yOf(primary.values[activeIdx]) - 36);
              return (
                <g>
                  <rect x={bx} y={by} width={96} height={28} rx={6} fill="#0F172A" />
                  <text
                    x={bx + 48}
                    y={by + 12}
                    textAnchor="middle"
                    fontSize={9.5}
                    fontWeight={700}
                    fill="#FFFFFF"
                    fontFamily="ui-monospace, monospace"
                  >
                    {primary.values[activeIdx].toFixed(decimals)}
                    {unit}
                  </text>
                  <text
                    x={bx + 48}
                    y={by + 23}
                    textAnchor="middle"
                    fontSize={8}
                    fill="#94A3B8"
                    fontFamily="ui-monospace, monospace"
                  >
                    {xLabels[activeIdx] || `T-${count - activeIdx}`}
                  </text>
                </g>
              );
            })()}
          </g>
        )}

        {/* X axis ticks */}
        {xLabels.map((lbl, i) => {
          const step = Math.max(1, Math.floor(xLabels.length / 5));
          if (i % step !== 0 && i !== xLabels.length - 1) return null;
          return (
            <text
              key={i}
              x={xOf(i)}
              y={height - 6}
              textAnchor="middle"
              fontSize={8.5}
              fill="#94A3B8"
              fontFamily="ui-monospace, monospace"
            >
              {lbl}
            </text>
          );
        })}
      </svg>

      {/* Bottom Legend */}
      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', marginTop: 4, paddingLeft: 4 }}>
        {series.map((s) => (
          <span key={s.id} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 10.5, color: '#64748B' }}>
            <span style={{ width: 8, height: 8, borderRadius: '50%', background: s.color, display: 'inline-block' }} />
            {s.label}
          </span>
        ))}
      </div>
    </div>
  );
};

/**
 * Grouped horizontal forest-green / emerald bar chart matching "Average Stock Position" (frame 00:03).
 */
export const GroupedHorizontalPositionBars: React.FC<{
  groups: Array<{
    label: string;
    bars: Array<{ label: string; value: number; color: string }>;
  }>;
  unit?: string;
}> = ({ groups, unit = '%' }) => {
  const maxV = Math.max(1, ...groups.flatMap((g) => g.bars.map((b) => Math.abs(b.value))));
  const legendItems = groups[0]?.bars || [];

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 11 }}>
      {groups.map((g) => (
        <div key={g.label} style={{ display: 'grid', gridTemplateColumns: '48px 1fr', gap: 8, alignItems: 'center' }}>
          <span className="mono" style={{ fontSize: 10, color: '#64748B', fontWeight: 600 }}>
            {g.label}
          </span>
          <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {g.bars.map((b) => {
              const pct = Math.max(4, Math.min(100, (Math.abs(b.value) / maxV) * 86));
              return (
                <div key={b.label} style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <div
                    style={{
                      width: `${pct}%`,
                      height: 11,
                      borderRadius: 3,
                      background: b.color,
                      transition: 'width 240ms ease',
                    }}
                  />
                  <span className="mono" style={{ fontSize: 10, fontWeight: 700, color: '#334155' }}>
                    {b.value.toFixed(1)}
                    {unit}
                  </span>
                </div>
              );
            })}
          </div>
        </div>
      ))}

      <div style={{ display: 'flex', gap: 12, flexWrap: 'wrap', paddingTop: 4, borderTop: '1px solid #F1F5F9' }}>
        {legendItems.map((b) => (
          <span key={b.label} style={{ display: 'inline-flex', alignItems: 'center', gap: 5, fontSize: 10, color: '#64748B' }}>
            <span style={{ width: 7, height: 7, borderRadius: '50%', background: b.color, display: 'inline-block' }} />
            {b.label}
          </span>
        ))}
      </div>
    </div>
  );
};

/**
 * Center-axis diverging red-left / emerald-right horizontal balance bars matching "Stock Balances" (frame 00:08).
 */
export const DivergingBalanceBars: React.FC<{
  items: Array<{ label: string; value: number; display: string }>;
}> = ({ items }) => {
  const maxAbs = Math.max(0.1, ...items.map((it) => Math.abs(it.value)));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
      {items.map((it) => {
        const isPos = it.value >= 0;
        const pct = Math.min(48, (Math.abs(it.value) / maxAbs) * 48);
        return (
          <div key={it.label} style={{ display: 'grid', gridTemplateColumns: '88px 1fr 56px', gap: 8, alignItems: 'center' }}>
            <span className="mono" style={{ fontSize: 10.5, color: '#475569', fontWeight: 600 }}>
              {it.label}
            </span>
            <div style={{ position: 'relative', height: 14, background: '#F8FAFC', borderRadius: 4, overflow: 'hidden' }}>
              <div
                style={{
                  position: 'absolute',
                  left: '50%',
                  top: 0,
                  bottom: 0,
                  width: 1,
                  background: '#CBD5E1',
                }}
              />
              <div
                style={{
                  position: 'absolute',
                  top: 2,
                  bottom: 2,
                  left: isPos ? '50%' : `${50 - pct}%`,
                  width: `${Math.max(2, pct)}%`,
                  borderRadius: 2,
                  background: isPos ? '#16A34A' : '#EF4444',
                  transition: 'all 220ms ease',
                }}
              />
            </div>
            <span
              className="mono"
              style={{
                fontSize: 10.5,
                fontWeight: 700,
                textAlign: 'right',
                color: isPos ? '#15803D' : '#DC2626',
              }}
            >
              {it.display}
            </span>
          </div>
        );
      })}
    </div>
  );
};

/**
 * Signature dark-obsidian network card inside the white bento workspace (matching the dark "Energy Map" in frame 00:09)
 * rendering the live Marchenko-Pastur RMT + Mantegna Minimum Spanning Tree correlation topology.
 */
export const DarkRmtTopologyMap: React.FC<{
  topology: CorrelationTopologyResult;
  height?: number;
}> = ({ topology, height = 228 }) => {
  const svgW = 460;
  const svgH = height;
  const nodes = topology.nodes;
  const xs = nodes.map((n) => n.x);
  const ys = nodes.map((n) => n.y);
  const minX = Math.min(-1, ...xs);
  const maxX = Math.max(1, ...xs);
  const minY = Math.min(-1, ...ys);
  const maxY = Math.max(1, ...ys);

  const px = (x: number) => 42 + ((x - minX) / Math.max(1e-6, maxX - minX)) * (svgW - 84);
  const py = (y: number) => 30 + ((y - minY) / Math.max(1e-6, maxY - minY)) * (svgH - 60);

  return (
    <div
      style={{
        background: '#0B111E',
        borderRadius: 8,
        padding: 8,
        border: '1px solid #1E293B',
        position: 'relative',
      }}
    >
      <svg viewBox={`0 0 ${svgW} ${svgH}`} style={{ width: '100%', height: 'auto', display: 'block' }}>
        {/* Subtle geospatial-style grid lines */}
        {[0.25, 0.5, 0.75].map((f, i) => (
          <g key={i}>
            <line x1={0} y1={svgH * f} x2={svgW} y2={svgH * f} stroke="rgba(148,163,184,0.08)" strokeWidth={1} />
            <line x1={svgW * f} y1={0} x2={svgW * f} y2={svgH} stroke="rgba(148,163,184,0.08)" strokeWidth={1} />
          </g>
        ))}

        {/* Mantegna MST Edges */}
        {topology.mstEdges.map((edge, idx) => {
          const s = nodes[edge.sourceIndex];
          const t = nodes[edge.targetIndex];
          if (!s || !t) return null;
          return (
            <line
              key={idx}
              x1={px(s.x)}
              y1={py(s.y)}
              x2={px(t.x)}
              y2={py(t.y)}
              stroke={edge.correlation >= 0.5 ? '#22C55E' : '#F59E0B'}
              strokeOpacity={0.55}
              strokeWidth={1.6}
            />
          );
        })}

        {/* Glowing Asset Nodes */}
        {nodes.map((node) => {
          const cx = px(node.x);
          const cy = py(node.y);
          const r = 4.5 + node.hrpWeight * 22;
          const color = node.lastReturnPct >= 0 ? '#22C55E' : '#F59E0B';
          return (
            <g key={node.id}>
              <circle cx={cx} cy={cy} r={r + 4} fill={color} fillOpacity={0.18} />
              <circle cx={cx} cy={cy} r={r} fill={color} stroke="#0B111E" strokeWidth={1.5} />
              <text
                x={cx}
                y={cy - r - 4}
                textAnchor="middle"
                fontSize={9}
                fontWeight={700}
                fill="#E2E8F0"
                fontFamily="ui-monospace, monospace"
              >
                {node.id}
              </text>
            </g>
          );
        })}
      </svg>

      <div
        className="mono"
        style={{
          display: 'flex',
          justifyContent: 'space-between',
          fontSize: 9.5,
          color: '#94A3B8',
          padding: '2px 4px 0',
        }}
      >
        <span>
          Regime: <strong style={{ color: '#22C55E' }}>{topology.regime.replace(/_/g, ' ')}</strong>
        </span>
        <span>
          Absorption {(topology.absorptionRatio * 100).toFixed(1)}% • MP λ+={topology.marchenkoPasturLambdaPlus.toFixed(2)}
        </span>
      </div>
    </div>
  );
};
