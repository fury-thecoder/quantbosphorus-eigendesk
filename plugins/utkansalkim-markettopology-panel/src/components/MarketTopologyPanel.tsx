import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PanelProps } from '@grafana/data';
import {
  analyzeMarketTopology,
  AuthorBadge,
  computeHRPWeights,
  CorrelationTopologyResult,
  ExecutionCockpitState,
  FeedConnectionStatus,
  getCurrentShockState,
  getExecutionCockpitState,
  publishQuantShock,
  QuantMarketSimulator,
  StressShockState,
  subscribeExecutionMode,
  subscribeQuantShock,
  toggleExecutionMode,
} from '@quantbosphorus/quant-core';
import { DEFAULT_TOPOLOGY_OPTIONS, MarketTopologyOptions, TopologyViewMode } from '../types';
import { ThreeMstNetwork } from './ThreeMstNetwork';

type Props = PanelProps<MarketTopologyOptions>;

function corrToColor(r: number): string {
  const c = Math.max(-1, Math.min(1, r));
  if (c >= 0) {
    const g = Math.round(45 + 165 * c);
    const b = Math.round(90 + 145 * c);
    return `rgb(14, ${g}, ${b})`;
  }
  const red = Math.round(80 + 160 * Math.abs(c));
  return `rgb(${red}, 38, 52)`;
}

export const MarketTopologyPanel: React.FC<Props> = ({ data, width, height, options, eventBus }) => {
  const opts = { ...DEFAULT_TOPOLOGY_OPTIONS, ...options };
  const [viewMode, setViewMode] = useState<TopologyViewMode>(opts.viewMode);
  const [useDenoised, setUseDenoised] = useState<boolean>(opts.useDenoisedMatrix);
  const [shock, setShock] = useState<StressShockState>(getCurrentShockState);
  const [execState, setExecState] = useState<ExecutionCockpitState>(getExecutionCockpitState);
  const [hoverCell, setHoverCell] = useState<string>('');
  const fallbackSimRef = useRef<QuantMarketSimulator | null>(null);

  useEffect(() => setViewMode(opts.viewMode), [opts.viewMode]);
  useEffect(() => setUseDenoised(opts.useDenoisedMatrix), [opts.useDenoisedMatrix]);
  useEffect(() => subscribeQuantShock((next) => setShock(next), eventBus), [eventBus]);
  useEffect(() => subscribeExecutionMode((next) => setExecState(next), eventBus), [eventBus]);

  const topology = useMemo<CorrelationTopologyResult>(() => {
    const custom = data.series?.[0]?.meta?.custom as
      | { topology?: CorrelationTopologyResult; feedStatus?: FeedConnectionStatus }
      | undefined;
    if (custom?.topology) {
      return custom.topology;
    }

    if (!fallbackSimRef.current) fallbackSimRef.current = new QuantMarketSimulator('CRYPTO_MAJORS');
    fallbackSimRef.current.step(shock.presetRegime, shock);
    const state = fallbackSimRef.current.getMultiAssetState(shock);
    const res = analyzeMarketTopology({
      ...state,
      universe: 'CRYPTO_MAJORS',
      timestamp: Date.now(),
      feedStatus: 'DETERMINISTIC_QUANT_SIMULATOR',
      contagionShock: shock.contagionIntensity,
    });
    const hrp = computeHRPWeights(
      res.denoisedCorrelation,
      res.nodes.map((n) => n.volatility)
    );
    res.nodes.forEach((n, i) => {
      n.hrpWeight = hrp[i] ?? n.hrpWeight;
    });
    return res;
  }, [data.series, shock]);

  const handleSelectAsset = (assetId: string) => {
    publishQuantShock({ selectedAsset: assetId }, eventBus);
  };

  const activeMatrix = useDenoised ? topology.denoisedCorrelation : topology.rawCorrelation;
  const headerH = 44;
  const footerH = 26;
  const bodyH = Math.max(120, height - headerH - footerH);
  const effectiveMode: TopologyViewMode = width < 480 && viewMode === 'SPLIT_VIEW' ? '3D_MST_NETWORK' : viewMode;
  const leftW = effectiveMode === 'SPLIT_VIEW' ? Math.floor(width * 0.54) : effectiveMode === '3D_MST_NETWORK' ? width : 0;
  const rightW = effectiveMode === 'SPLIT_VIEW' ? width - leftW : effectiveMode === '2D_RMT_HEATMAP' ? width : 0;

  const mpRatio =
    topology.marchenkoPasturLambdaPlus > 0
      ? (topology.eigenvalues[0] || 1) / topology.marchenkoPasturLambdaPlus
      : 1;

  const regimeColor =
    topology.regime === 'TAIL_CONTAGION'
      ? '#ef4444'
      : topology.regime === 'MOMENTUM_TREND'
        ? '#f59e0b'
        : '#10b981';

  const btnStyle = (active: boolean): React.CSSProperties => ({
    background: active ? 'rgba(56, 189, 248, 0.22)' : 'transparent',
    border: active ? '1px solid #38bdf8' : '1px solid #1e293b',
    color: active ? '#e0f2fe' : '#94a3b8',
    borderRadius: 4,
    padding: '2px 6px',
    fontSize: 10,
    cursor: 'pointer',
    fontFamily: 'ui-monospace, monospace',
  });

  const renderHeatmap = () => {
    const n = topology.assets.length;
    if (n === 0) return null;
    const padL = 46;
    const padT = 26;
    const size = Math.max(90, Math.min(rightW - padL - 12, bodyH - padT - 28));
    const cell = size / n;

    return (
      <div
        style={{
          width: rightW,
          height: bodyH,
          borderLeft: effectiveMode === 'SPLIT_VIEW' ? '1px solid rgba(56, 189, 248, 0.2)' : 'none',
          background: '#09101d',
          padding: '6px 8px',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          overflow: 'hidden',
        }}
      >
        <div style={{ width: '100%', display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 4 }}>
          <span style={{ fontSize: 10, color: '#38bdf8', fontWeight: 600 }}>
            {useDenoised ? 'RMT-Denoised Matrix (λ > λ₊)' : 'Raw Sample Correlation'}
          </span>
          <button type="button" style={btnStyle(useDenoised)} onClick={() => setUseDenoised((v) => !v)}>
            {useDenoised ? 'RMT ON' : 'RAW'}
          </button>
        </div>

        <svg width={padL + size + 4} height={padT + size + 4} style={{ display: 'block' }}>
          {topology.assets.map((asset, j) => (
            <text
              key={`col-${asset}`}
              x={padL + j * cell + cell / 2}
              y={padT - 6}
              fill={asset === shock.selectedAsset ? '#f59e0b' : '#94a3b8'}
              fontSize={Math.min(9, Math.max(7, cell * 0.44))}
              textAnchor="middle"
              fontFamily="monospace"
            >
              {asset.slice(0, 4)}
            </text>
          ))}
          {topology.assets.map((rowAsset, i) => (
            <g key={`row-${rowAsset}`}>
              <text
                x={padL - 5}
                y={padT + i * cell + cell * 0.68}
                fill={rowAsset === shock.selectedAsset ? '#f59e0b' : '#cbd5e1'}
                fontSize={Math.min(9, Math.max(7, cell * 0.44))}
                textAnchor="end"
                fontFamily="monospace"
                style={{ cursor: 'pointer' }}
                onClick={() => handleSelectAsset(rowAsset)}
              >
                {rowAsset.slice(0, 6)}
              </text>
              {topology.assets.map((colAsset, j) => {
                const val = activeMatrix[i]?.[j] ?? 0;
                return (
                  <rect
                    key={`${i}-${j}`}
                    x={padL + j * cell + 0.5}
                    y={padT + i * cell + 0.5}
                    width={Math.max(2, cell - 1)}
                    height={Math.max(2, cell - 1)}
                    fill={corrToColor(val)}
                    rx={1.5}
                    style={{ cursor: 'pointer' }}
                    onMouseEnter={() =>
                      setHoverCell(
                        `${rowAsset} ↔ ${colAsset}: ρ=${val.toFixed(2)} (d=${Math.sqrt(Math.max(0, 2 * (1 - val))).toFixed(2)})`
                      )
                    }
                    onMouseLeave={() => setHoverCell('')}
                    onClick={() => handleSelectAsset(rowAsset)}
                  />
                );
              })}
            </g>
          ))}
        </svg>
        <div style={{ fontSize: 10, color: '#cbd5e1', marginTop: 4, minHeight: 14 }}>
          {hoverCell || `Hover cell for ρ & Mantegna distance • Click asset to sync panels`}
        </div>
      </div>
    );
  };

  return (
    <div
      style={{
        width,
        height,
        display: 'flex',
        flexDirection: 'column',
        background: '#060b14',
        color: '#e2e8f0',
        fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
        overflow: 'hidden',
      }}
    >
      {/* Top Econophysics AI KPI Bar */}
      <div
        style={{
          height: headerH,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0 8px',
          background: '#0b1220',
          borderBottom: '1px solid rgba(56, 189, 248, 0.22)',
          gap: 8,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 10, overflowX: 'auto' }}>
          <span
            style={{
              padding: '2px 7px',
              borderRadius: 4,
              background: `${regimeColor}26`,
              border: `1px solid ${regimeColor}`,
              color: regimeColor,
              fontWeight: 700,
            }}
          >
            {topology.regime.replace('_', ' ')} ({Math.round(Math.max(topology.regimeProbabilities.calm, topology.regimeProbabilities.trend, topology.regimeProbabilities.crisis) * 100)}%)
          </span>
          <span>
            AR: <strong style={{ color: '#38bdf8' }}>{(topology.absorptionRatio * 100).toFixed(1)}%</strong>
          </span>
          <span>
            λ₁/λ₊: <strong style={{ color: '#f59e0b' }}>{mpRatio.toFixed(2)}×</strong>
          </span>
          <span>
            MST L̄: <strong style={{ color: '#10b981' }}>{topology.normalizedMstLength.toFixed(2)}</strong>
          </span>
        </div>

        <div style={{ display: 'flex', gap: 4 }}>
          <button
            type="button"
            onClick={() => toggleExecutionMode(undefined, eventBus)}
            style={{
              background: execState.executionMode ? 'rgba(239, 68, 68, 0.25)' : 'rgba(16, 185, 129, 0.14)',
              border: execState.executionMode ? '1px solid #ef4444' : '1px solid #10b981',
              color: execState.executionMode ? '#fca5a5' : '#6ee7b7',
              borderRadius: 4,
              padding: '2px 6px',
              fontSize: 10,
              fontWeight: 700,
              cursor: 'pointer',
              fontFamily: 'ui-monospace, monospace',
            }}
          >
            {execState.executionMode ? '⚡ 0-GPU' : '⚡ EXEC'}
          </button>
          <button type="button" style={btnStyle(viewMode === 'SPLIT_VIEW')} onClick={() => setViewMode('SPLIT_VIEW')}>
            Split
          </button>
          <button type="button" style={btnStyle(viewMode === '3D_MST_NETWORK')} onClick={() => setViewMode('3D_MST_NETWORK')}>
            3D MST
          </button>
          <button type="button" style={btnStyle(viewMode === '2D_RMT_HEATMAP')} onClick={() => setViewMode('2D_RMT_HEATMAP')}>
            Heatmap
          </button>
        </div>
      </div>

      {/* Main Split / Single Body */}
      <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        {leftW > 0 && (
          <div style={{ position: 'relative', width: leftW, height: bodyH }}>
            <ThreeMstNetwork
              width={leftW}
              height={bodyH}
              nodes={topology.nodes}
              edges={topology.edges}
              selectedAsset={shock.selectedAsset}
              autoRotate={opts.autoRotateNetwork}
              isCrisis={topology.regime === 'TAIL_CONTAGION'}
              paused={execState.executionMode}
              onSelectAsset={handleSelectAsset}
            />
            {execState.executionMode && (
              <div
                style={{
                  width: leftW,
                  height: bodyH,
                  background: '#050911',
                  padding: 8,
                  boxSizing: 'border-box',
                  overflowY: 'auto',
                  fontSize: 10,
                }}
              >
                <div style={{ color: '#f87171', fontWeight: 700, marginBottom: 6 }}>
                  3D MST PAUSED (COMBAT MODE) • HRP RISK WEIGHTS
                </div>
                {topology.nodes.map((nd) => (
                  <div
                    key={nd.id}
                    onClick={() => handleSelectAsset(nd.id)}
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      padding: '2px 4px',
                      borderBottom: '1px solid #0f172a',
                      cursor: 'pointer',
                      color: nd.id === shock.selectedAsset ? '#fbbf24' : '#cbd5e1',
                    }}
                  >
                    <span>{nd.id}</span>
                    <span>σ {(nd.volatility * 100).toFixed(1)}%</span>
                    <span style={{ color: '#38bdf8' }}>HRP {(nd.hrpWeight * 100).toFixed(1)}%</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
        {rightW > 0 && renderHeatmap()}
      </div>

      <AuthorBadge pluginTitle="3D Correlation Topology & RMT Engine" feedStatus={topology.feedStatus} compact />
    </div>
  );
};

