import React, { useEffect, useMemo, useRef, useState } from 'react';
import { FieldType, PanelProps } from '@grafana/data';
import {
  analyzeMarketTopology,
  analyzeOrderBookSnapshot,
  AuthorBadge,
  BacktestComparisonResult,
  CorrelationTopologyResult,
  createMonteCarloWorkerBridge,
  DEFAULT_SHOCK_STATE,
  FeedConnectionStatus,
  fetchLlmRiskBriefing,
  generateDeterministicRiskBriefing,
  getCurrentShockState,
  isGlobalExecutionActive,
  MarketUniverse,
  MicrostructureAiResult,
  MonteCarloResult,
  OnlineIsolationForest,
  publishQuantShock,
  QuantMarketSimulator,
  QuantRiskTelemetry,
  RegimePreset,
  RiskBriefingResult,
  runMonteCarloSimulation,
  runWalkForwardBacktest,
  StochasticModelType,
  StressShockState,
  subscribeGlobalExecution,
  subscribeQuantShock,
  VolatilitySurfaceData,
  YieldCurveSurfaceData,
} from '@quantbosphorus/quant-core';
import { DEFAULT_QUANTLAB_OPTIONS, QuantLabAiOptions, QuantLabTab } from '../types';

type Props = PanelProps<QuantLabAiOptions>;

const STRATEGY_COLORS: Record<string, string> = {
  AI_REGIME_HRP: '#38bdf8',
  MOMENTUM_CROSS: '#10b981',
  MEAN_REVERSION_OU: '#f59e0b',
  VOL_BREAKOUT: '#a855f7',
};

class PanelErrorBoundary extends React.Component<
  { children: React.ReactNode; width: number; height: number },
  { errorMessage: string | null }
> {
  constructor(props: { children: React.ReactNode; width: number; height: number }) {
    super(props);
    this.state = { errorMessage: null };
  }
  static getDerivedStateFromError(error: Error) {
    return { errorMessage: error?.message || 'Panel render error' };
  }
  render() {
    if (this.state.errorMessage) {
      return (
        <div
          style={{
            width: this.props.width,
            height: this.props.height,
            background: '#060b14',
            color: '#fca5a5',
            padding: 14,
            fontFamily: 'monospace',
            fontSize: 12,
            display: 'flex',
            flexDirection: 'column',
            justifyContent: 'space-between',
          }}
        >
          <div>QuantLab AI Panel Diagnostic: {this.state.errorMessage}</div>
          <AuthorBadge pluginTitle="Monte Carlo, Backtester & AI Risk Desk" compact />
        </div>
      );
    }
    return this.props.children;
  }
}

const QuantLabAiPanelInner: React.FC<Props> = ({ data, width, height, options, eventBus }) => {
  const opts = { ...DEFAULT_QUANTLAB_OPTIONS, ...options };
  const [activeTab, setActiveTab] = useState<QuantLabTab>(opts.defaultTab);
  const [model, setModel] = useState<StochasticModelType>(opts.defaultModel);
  const [shock, setShock] = useState<StressShockState>(getCurrentShockState);
  const [globalPaused, setGlobalPaused] = useState<boolean>(isGlobalExecutionActive);
  const [mcResult, setMcResult] = useState<MonteCarloResult | null>(null);
  const [hoverStepIdx, setHoverStepIdx] = useState<number | null>(null);
  const [llmBriefing, setLlmBriefing] = useState<RiskBriefingResult | null>(null);
  const [llmLoading, setLlmLoading] = useState(false);

  const workerBridgeRef = useRef<ReturnType<typeof createMonteCarloWorkerBridge> | null>(null);
  const fallbackSimRef = useRef<QuantMarketSimulator | null>(null);
  const fallbackForestRef = useRef<OnlineIsolationForest | null>(null);

  useEffect(() => setActiveTab(opts.defaultTab), [opts.defaultTab]);
  useEffect(() => setModel(opts.defaultModel), [opts.defaultModel]);
  useEffect(() => subscribeQuantShock((next) => setShock(next), eventBus), [eventBus]);
  useEffect(() => subscribeGlobalExecution((next) => setGlobalPaused(next.active), eventBus), [eventBus]);

  useEffect(() => {
    workerBridgeRef.current = createMonteCarloWorkerBridge();
    return () => {
      workerBridgeRef.current?.terminate();
      workerBridgeRef.current = null;
    };
  }, []);

  // Extract QuantBosphorus custom payload + any existing Grafana TestData benchmark series (-- Mixed --)
  const bundle = useMemo(() => {
    let customPayload:
      | {
          symbol?: string;
          universe?: MarketUniverse;
          spotPrice?: number;
          atmVol?: number;
          topology?: CorrelationTopologyResult;
          backtest?: BacktestComparisonResult;
          volSurface?: VolatilitySurfaceData;
          yieldCurve?: YieldCurveSurfaceData;
          microstructureAi?: MicrostructureAiResult;
          feedStatus?: FeedConnectionStatus;
        }
      | undefined;

    let externalBenchmarkValues: number[] = [];

    for (const frame of data.series || []) {
      const c = frame.meta?.custom as typeof customPayload;
      if (c && c.backtest && c.topology) {
        customPayload = c;
      } else {
        // Capture standard numeric series from Grafana's built-in TestData / existing datasource (+1 Datasource Usage)
        const numField = frame.fields.find((f) => f.type === FieldType.number);
        if (numField && numField.values && numField.values.length > 3) {
          const rawVals = Array.isArray(numField.values)
            ? numField.values
            : typeof (numField.values as unknown as { toArray?: () => number[] }).toArray === 'function'
              ? (numField.values as unknown as { toArray: () => number[] }).toArray()
              : [];
          externalBenchmarkValues = rawVals.filter((v: unknown): v is number =>
            typeof v === 'number' && Number.isFinite(v)
          );
        }
      }
    }

    if (
      customPayload?.topology &&
      customPayload?.backtest &&
      customPayload?.volSurface &&
      customPayload?.yieldCurve &&
      customPayload?.microstructureAi
    ) {
      return {
        symbol: customPayload.symbol || 'BTCUSDT',
        universe: customPayload.universe || ('CRYPTO_MAJORS' as MarketUniverse),
        spotPrice: customPayload.spotPrice || 94500,
        atmVol: customPayload.atmVol || 0.55,
        topology: customPayload.topology,
        backtest: customPayload.backtest,
        volSurface: customPayload.volSurface,
        yieldCurve: customPayload.yieldCurve,
        microstructureAi: customPayload.microstructureAi,
        feedStatus: customPayload.feedStatus || ('DETERMINISTIC_QUANT_SIMULATOR' as FeedConnectionStatus),
        externalBenchmarkValues,
      };
    }

    if (!fallbackSimRef.current) fallbackSimRef.current = new QuantMarketSimulator('CRYPTO_MAJORS');
    if (!fallbackForestRef.current) fallbackForestRef.current = new OnlineIsolationForest();
    const sim = fallbackSimRef.current;
    sim.step(shock.presetRegime, shock);
    const ma = sim.getMultiAssetState(shock);
    const now = Date.now();
    const topology = analyzeMarketTopology({
      ...ma,
      universe: 'CRYPTO_MAJORS',
      timestamp: now,
      feedStatus: 'DETERMINISTIC_QUANT_SIMULATOR',
      contagionShock: shock.contagionIntensity,
    });
    const backtest = runWalkForwardBacktest(ma.assets, ma.returnsMatrix, topology, now);
    const volSurface = sim.generateVolatilitySurface('BTCUSDT', shock.presetRegime, shock);
    const yieldCurve = sim.generateYieldCurveSurface(shock.presetRegime, shock);
    const lob = sim.generateOrderBook('BTCUSDT', 15, shock.presetRegime, shock);
    const microstructureAi = analyzeOrderBookSnapshot(lob, null, fallbackForestRef.current);

    return {
      symbol: 'BTCUSDT',
      universe: 'CRYPTO_MAJORS' as MarketUniverse,
      spotPrice: volSurface.spotPrice,
      atmVol: volSurface.rawIvMatrix[1]?.[3] || 0.55,
      topology,
      backtest,
      volSurface,
      yieldCurve,
      microstructureAi,
      feedStatus: 'DETERMINISTIC_QUANT_SIMULATOR' as FeedConnectionStatus,
      externalBenchmarkValues,
    };
  }, [data.series, shock]);

  // Run Monte Carlo off-main-thread whenever model, spot, vol, or shocks change
  const effectiveVol = Math.max(0.08, bundle.atmVol + shock.volShockPts / 100);
  const roundedSpot = Math.round(bundle.spotPrice);
  const roundedVol = Number(effectiveVol.toFixed(2));

  useEffect(() => {
    if (globalPaused) return;
    let cancelled = false;
    const mcConfig = {
      model,
      spotPrice: bundle.spotPrice,
      driftAnnual: 0.06 + shock.rateShiftBps / 10000 - (shock.presetRegime === 'FLASH_CRASH' ? 0.18 : 0),
      volatilityAnnual: effectiveVol,
      horizonDays: opts.horizonDays,
      steps: 30,
      numPaths: opts.numPaths,
      seed: 2024502090 + Math.round(shock.spotShockPct * 10 + shock.volShockPts),
    };

    const bridge = workerBridgeRef.current;
    if (bridge) {
      bridge.run(mcConfig).then((res) => {
        if (!cancelled) setMcResult(res);
      });
    } else {
      setMcResult(runMonteCarloSimulation(mcConfig));
    }

    return () => {
      cancelled = true;
    };
  }, [model, roundedSpot, roundedVol, opts.horizonDays, opts.numPaths, shock.rateShiftBps, shock.presetRegime, shock.spotShockPct, shock.volShockPts, globalPaused]);

  // Immediate synchronous fallback for first render before worker replies
  const activeMc = useMemo(() => {
    if (mcResult) return mcResult;
    return runMonteCarloSimulation({
      model,
      spotPrice: bundle.spotPrice,
      driftAnnual: 0.05,
      volatilityAnnual: effectiveVol,
      horizonDays: opts.horizonDays,
      steps: 24,
      numPaths: 300,
    });
  }, [mcResult, model, bundle.spotPrice, effectiveVol, opts.horizonDays]);

  const telemetry: QuantRiskTelemetry = useMemo(() => {
    const mpRatio =
      bundle.topology.marchenkoPasturLambdaPlus > 0
        ? (bundle.topology.eigenvalues[0] || 1) / bundle.topology.marchenkoPasturLambdaPlus
        : 1;
    const maxArb = bundle.volSurface.arbitrageFlags.reduce(
      (m, f) => Math.max(m, Math.abs(f.residualIvPts)),
      0
    );
    return {
      symbol: bundle.symbol,
      universe: bundle.universe,
      spotPrice: bundle.spotPrice,
      regime: bundle.topology.regime,
      absorptionRatio: bundle.topology.absorptionRatio,
      marchenkoPasturRatio: mpRatio,
      arbitrageCount: bundle.volSurface.arbitrageFlags.length,
      maxArbitrageResidualPts: maxArb,
      vpin: bundle.microstructureAi.vpin,
      ofi: bundle.microstructureAi.ofi,
      spoofingScore: bundle.microstructureAi.isolationAnomalyScore,
      anomalyType: bundle.microstructureAi.anomalyType,
      yieldSpread2s10sBps: bundle.yieldCurve.spread2s10sBps,
      var95Pct: activeMc.var95Pct,
      cvar99Pct: activeMc.cvar99Pct,
      topHrpAllocations: [...bundle.backtest.hrpWeights].sort((a, b) => b.weight - a.weight),
      activeShocks: shock,
    };
  }, [bundle, activeMc, shock]);

  const deterministicBriefing = useMemo(() => generateDeterministicRiskBriefing(telemetry), [telemetry]);
  const displayedBriefing = llmBriefing || deterministicBriefing;

  const triggerShockUpdate = (patch: Partial<StressShockState>) => {
    const updated = publishQuantShock(patch, eventBus);
    setShock(updated);
  };

  const applyPreset = (preset: RegimePreset) => {
    if (preset === 'CALM_EQUILIBRIUM') {
      triggerShockUpdate({ ...DEFAULT_SHOCK_STATE, selectedAsset: shock.selectedAsset });
    } else if (preset === 'FLASH_CRASH') {
      triggerShockUpdate({
        presetRegime: 'FLASH_CRASH',
        spotShockPct: -14,
        volShockPts: 24,
        rateShiftBps: -50,
        contagionIntensity: 0.72,
      });
    } else if (preset === 'GAMMA_SQUEEZE') {
      triggerShockUpdate({
        presetRegime: 'GAMMA_SQUEEZE',
        spotShockPct: 12,
        volShockPts: 18,
        rateShiftBps: 25,
        contagionIntensity: 0.35,
      });
    } else {
      triggerShockUpdate({
        presetRegime: 'YIELD_INVERSION',
        spotShockPct: -6,
        volShockPts: 9,
        rateShiftBps: 140,
        contagionIntensity: 0.45,
      });
    }
  };

  const handleGenerateLlm = async () => {
    setLlmLoading(true);
    try {
      const res = await fetchLlmRiskBriefing(telemetry, {
        provider: opts.llmProvider,
        apiKey: opts.llmApiKey,
        endpointUrl: opts.llmEndpointUrl,
        modelName: opts.llmModelName,
      });
      setLlmBriefing(res);
    } finally {
      setLlmLoading(false);
    }
  };

  const btnStyle = (active: boolean): React.CSSProperties => ({
    background: active ? 'rgba(56, 189, 248, 0.22)' : 'transparent',
    border: active ? '1px solid #38bdf8' : '1px solid #1e293b',
    color: active ? '#e0f2fe' : '#94a3b8',
    borderRadius: 4,
    padding: '2px 7px',
    fontSize: 10,
    cursor: 'pointer',
    fontFamily: 'ui-monospace, monospace',
  });

  const renderMonteCarloTab = () => {
    const showHist = width >= 540;
    const availH = Math.max(150, height - 122);
    const histW = showHist ? Math.min(230, Math.floor((width - 30) * 0.31)) : 0;
    const chartW = Math.max(220, width - histW - (showHist ? 30 : 20));
    const chartH = Math.max(135, availH);
    const cone = activeMc.fanCone;
    const minY = Math.min(...cone.map((c) => c.p5)) * 0.98;
    const maxY = Math.max(...cone.map((c) => c.p95)) * 1.02;
    const spanY = Math.max(1e-4, maxY - minY);
    const padL = 52;
    const padR = 14;
    const padT = 16;
    const padB = 22;
    const plotW = Math.max(80, chartW - padL - padR);
    const plotH = Math.max(70, chartH - padT - padB);

    const xOf = (idx: number) => padL + (idx / Math.max(1, cone.length - 1)) * plotW;
    const yOf = (val: number) => padT + plotH - ((val - minY) / spanY) * plotH;

    const bandPath = (upper: number[], lower: number[]) => {
      const top = upper.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ');
      const bot = lower
        .map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`)
        .reverse()
        .join(' ');
      return `${top} ${bot}`;
    };

    const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => minY + f * spanY);
    const hoveredPoint =
      hoverStepIdx !== null && cone[hoverStepIdx] ? cone[hoverStepIdx] : null;
    const maxHistCount = Math.max(1, ...activeMc.terminalHistogram.map((b) => b.count));

    return (
      <div
        style={{
          display: 'flex',
          flexDirection: 'column',
          gap: 6,
          padding: '6px 10px',
          flex: 1,
          minHeight: 0,
          overflow: 'hidden',
        }}
      >
        <div
          style={{
            display: 'flex',
            justifyContent: 'space-between',
            alignItems: 'center',
            flexWrap: 'wrap',
            gap: 6,
            flexShrink: 0,
          }}
        >
          <div style={{ display: 'flex', gap: 4 }}>
            {(['HESTON', 'MERTON_JUMP', 'GBM'] as const).map((m) => (
              <button key={m} type="button" style={btnStyle(model === m)} onClick={() => setModel(m)}>
                {m.replace('_', ' ')}
              </button>
            ))}
          </div>
          <div style={{ display: 'flex', gap: 10, fontSize: 10, flexWrap: 'wrap' }}>
            <span>
              VaR 95%: <strong style={{ color: '#f59e0b' }}>-{activeMc.var95Pct.toFixed(1)}%</strong>
            </span>
            <span>
              CVaR 95%: <strong style={{ color: '#fb923c' }}>-{activeMc.cvar95Pct.toFixed(1)}%</strong>
            </span>
            <span>
              VaR 99%: <strong style={{ color: '#ef4444' }}>-{activeMc.var99Pct.toFixed(1)}%</strong>
            </span>
            <span>
              CVaR 99%: <strong style={{ color: '#dc2626' }}>-{activeMc.cvar99Pct.toFixed(1)}%</strong>
            </span>
            <span style={{ color: '#94a3b8' }}>
              ({activeMc.numPaths} paths • {activeMc.computeTimeMs.toFixed(1)}ms)
            </span>
          </div>
        </div>

        <div style={{ display: 'flex', gap: 10, flex: 1, minHeight: 0, alignItems: 'stretch' }}>
          {/* Left: Interactive Monte Carlo VaR/CVaR Fan Cone */}
          <svg
            width={chartW}
            height={chartH}
            style={{
              background: '#070c17',
              borderRadius: 6,
              border: '1px solid #1e293b',
              flexShrink: 0,
              cursor: 'crosshair',
            }}
            onMouseMove={(e) => {
              const rect = e.currentTarget.getBoundingClientRect();
              const frac = Math.max(0, Math.min(1, (e.clientX - rect.left - padL) / plotW));
              setHoverStepIdx(Math.round(frac * (cone.length - 1)));
            }}
            onMouseLeave={() => setHoverStepIdx(null)}
          >
            {/* Horizontal Price Grid Lines & Ticks */}
            {yTicks.map((val, idx) => {
              const y = yOf(val);
              return (
                <g key={idx}>
                  <line
                    x1={padL}
                    y1={y}
                    x2={chartW - padR}
                    y2={y}
                    stroke="rgba(51, 65, 85, 0.38)"
                    strokeWidth={1}
                  />
                  <text
                    x={padL - 5}
                    y={y + 3}
                    fill="#94a3b8"
                    fontSize={9}
                    textAnchor="end"
                    fontFamily="monospace"
                  >
                    ${val.toFixed(0)}
                  </text>
                </g>
              );
            })}

            {/* P5-P95 Outer Confidence Cone */}
            <polygon
              points={bandPath(cone.map((c) => c.p95), cone.map((c) => c.p5))}
              fill="rgba(56, 189, 248, 0.14)"
            />
            {/* P25-P75 Interquartile Cone */}
            <polygon
              points={bandPath(cone.map((c) => c.p75), cone.map((c) => c.p25))}
              fill="rgba(56, 189, 248, 0.28)"
            />
            {/* Stochastic Sample Paths */}
            {activeMc.samplePaths.slice(0, 10).map((path, pIdx) => (
              <polyline
                key={pIdx}
                fill="none"
                stroke="rgba(148, 163, 184, 0.3)"
                strokeWidth={1}
                points={path.map((v, i) => `${xOf(i).toFixed(1)},${yOf(v).toFixed(1)}`).join(' ')}
              />
            ))}
            {/* P95 Upper Envelope */}
            <polyline
              fill="none"
              stroke="rgba(16, 185, 129, 0.7)"
              strokeWidth={1.2}
              strokeDasharray="3 2"
              points={cone.map((c, i) => `${xOf(i).toFixed(1)},${yOf(c.p95).toFixed(1)}`).join(' ')}
            />
            {/* Median P50 */}
            <polyline
              fill="none"
              stroke="#38bdf8"
              strokeWidth={2.4}
              points={cone.map((c, i) => `${xOf(i).toFixed(1)},${yOf(c.p50).toFixed(1)}`).join(' ')}
            />
            {/* P5 Tail Loss Boundary */}
            <polyline
              fill="none"
              stroke="#ef4444"
              strokeWidth={1.6}
              strokeDasharray="4 2"
              points={cone.map((c, i) => `${xOf(i).toFixed(1)},${yOf(c.p5).toFixed(1)}`).join(' ')}
            />

            {/* Interactive Hover Crosshair */}
            {hoveredPoint && hoverStepIdx !== null && (
              <g>
                <line
                  x1={xOf(hoverStepIdx)}
                  y1={padT}
                  x2={xOf(hoverStepIdx)}
                  y2={padT + plotH}
                  stroke="#f59e0b"
                  strokeWidth={1}
                  strokeDasharray="3 2"
                />
                <circle cx={xOf(hoverStepIdx)} cy={yOf(hoveredPoint.p50)} r={3.5} fill="#38bdf8" />
                <circle cx={xOf(hoverStepIdx)} cy={yOf(hoveredPoint.p5)} r={3} fill="#ef4444" />
                <rect
                  x={Math.min(chartW - 215, padL + 6)}
                  y={padT + 2}
                  width={205}
                  height={18}
                  rx={3}
                  fill="rgba(9, 14, 24, 0.9)"
                  stroke="#334155"
                />
                <text
                  x={Math.min(chartW - 210, padL + 11)}
                  y={padT + 14}
                  fill="#e0f2fe"
                  fontSize={9}
                  fontFamily="monospace"
                >
                  D{hoveredPoint.day.toFixed(0)}: P95 ${hoveredPoint.p95.toFixed(0)} | P50 ${hoveredPoint.p50.toFixed(0)} | P5 ${hoveredPoint.p5.toFixed(0)}
                </text>
              </g>
            )}

            {/* Legend & Horizon Labels */}
            {!hoveredPoint && (
              <text x={padL + 6} y={padT + 11} fill="#38bdf8" fontSize={9} fontFamily="monospace">
                {model.replace('_', ' ')} Cone: P95 (green) • Median P50 (cyan) • VaR P5 (red)
              </text>
            )}
            <text x={padL} y={chartH - 5} fill="#94a3b8" fontSize={9} fontFamily="monospace">
              Day 0 (Spot ${activeMc.spotPrice.toFixed(1)})
            </text>
            <text x={padL + plotW / 2 - 22} y={chartH - 5} fill="#94a3b8" fontSize={9} fontFamily="monospace">
              Day {Math.round(activeMc.horizonDays / 2)}
            </text>
            <text x={chartW - padR - 42} y={chartH - 5} fill="#94a3b8" fontSize={9} fontFamily="monospace">
              Day {activeMc.horizonDays}
            </text>
          </svg>

          {/* Right: Terminal Price Distribution & VaR Tail Histogram */}
          {showHist && (
            <div
              style={{
                width: histW,
                background: '#09101d',
                borderRadius: 6,
                border: '1px solid #1e293b',
                padding: '6px 8px',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                minHeight: 0,
              }}
            >
              <div style={{ fontSize: 10, color: '#38bdf8', fontWeight: 600 }}>
                Terminal Distribution (Day {activeMc.horizonDays})
              </div>
              <svg
                width={Math.max(120, histW - 18)}
                height={Math.max(70, chartH - 74)}
                style={{ display: 'block' }}
              >
                {activeMc.terminalHistogram.map((bin, idx) => {
                  const totalBins = activeMc.terminalHistogram.length;
                  const svgW = Math.max(120, histW - 18);
                  const svgH = Math.max(70, chartH - 74);
                  const bw = svgW / Math.max(1, totalBins);
                  const bh = (bin.count / maxHistCount) * (svgH - 8);
                  return (
                    <rect
                      key={idx}
                      x={idx * bw + 1}
                      y={svgH - bh}
                      width={Math.max(2, bw - 2)}
                      height={Math.max(1, bh)}
                      rx={1}
                      fill={bin.isTailLoss ? '#ef4444' : '#38bdf8'}
                      fillOpacity={bin.isTailLoss ? 0.85 : 0.72}
                    />
                  );
                })}
              </svg>
              <div style={{ fontSize: 9, color: '#cbd5e1', lineHeight: 1.5 }}>
                <div>
                  E[S_T]: <strong style={{ color: '#38bdf8' }}>${activeMc.expectedTerminalPrice.toFixed(1)}</strong>
                </div>
                <div>
                  P(DD &gt; 10%):{' '}
                  <strong style={{ color: activeMc.probDrawdown10Pct > 25 ? '#ef4444' : '#f59e0b' }}>
                    {activeMc.probDrawdown10Pct.toFixed(1)}%
                  </strong>
                </div>
                <div style={{ color: '#94a3b8' }}>
                  <span style={{ color: '#ef4444' }}>■</span> 95% VaR Tail &nbsp;
                  <span style={{ color: '#38bdf8' }}>■</span> Core
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    );
  };

  const renderBacktestTab = () => {
    const strats = bundle.backtest.strategies;
    const allEq = strats.flatMap((s) => s.equityCurve);
    const minE = Math.min(...allEq, 95);
    const maxE = Math.max(...allEq, 105);
    const spanE = Math.max(1, maxE - minE);
    const svgW = Math.max(220, Math.floor((width - 28) * 0.62));
    const svgH = Math.max(105, Math.min(165, height - 210));
    const pad = 16;

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '6px 10px', flex: 1, overflowY: 'auto' }}>
        <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
          <svg width={svgW} height={svgH} style={{ background: '#070c17', borderRadius: 6, border: '1px solid #1e293b' }}>
            {strats.map((st) => {
              const pts = st.equityCurve
                .map((v, i) => {
                  const x = pad + (i / Math.max(1, st.equityCurve.length - 1)) * (svgW - pad * 2);
                  const y = svgH - pad - ((v - minE) / spanE) * (svgH - pad * 2);
                  return `${x.toFixed(1)},${y.toFixed(1)}`;
                })
                .join(' ');
              return (
                <polyline
                  key={st.id}
                  fill="none"
                  stroke={STRATEGY_COLORS[st.id] || '#fff'}
                  strokeWidth={st.id === 'AI_REGIME_HRP' ? 2.4 : 1.3}
                  points={pts}
                />
              );
            })}
            <text x={6} y={12} fill="#38bdf8" fontSize={9} fontFamily="monospace">
              Walk-Forward Equity (Base = 100) • Active Regime: {bundle.backtest.activeRegime}
            </text>
          </svg>

          {/* Lopez de Prado HRP Weights */}
          <div style={{ flex: 1, minWidth: 160, background: '#09101d', borderRadius: 6, border: '1px solid #1e293b', padding: '6px 8px' }}>
            <div style={{ fontSize: 10, color: '#38bdf8', fontWeight: 600, marginBottom: 4 }}>
              Lopez de Prado HRP Weights
            </div>
            {[...bundle.backtest.hrpWeights]
              .sort((a, b) => b.weight - a.weight)
              .slice(0, 6)
              .map((w) => (
                <div key={w.asset} style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 9, marginBottom: 3 }}>
                  <span style={{ width: 46 }}>{w.asset}</span>
                  <div style={{ flex: 1, height: 6, background: '#1e293b', borderRadius: 3 }}>
                    <div style={{ width: `${Math.min(100, w.weight * 260)}%`, height: '100%', background: '#38bdf8', borderRadius: 3 }} />
                  </div>
                  <span style={{ width: 34, textAlign: 'right' }}>{(w.weight * 100).toFixed(1)}%</span>
                </div>
              ))}
          </div>
        </div>

        {/* Institutional Tearsheet Table */}
        <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 10 }}>
          <thead>
            <tr style={{ color: '#94a3b8', borderBottom: '1px solid #1e293b', textAlign: 'left' }}>
              <th style={{ padding: '3px 4px' }}>Strategy</th>
              <th>Return</th>
              <th>Sharpe</th>
              <th>Sortino</th>
              <th>Max DD</th>
              <th>Win %</th>
            </tr>
          </thead>
          <tbody>
            {strats.map((st) => (
              <tr key={st.id} style={{ borderBottom: '1px solid rgba(30,41,59,0.5)' }}>
                <td style={{ padding: '3px 4px', color: STRATEGY_COLORS[st.id], fontWeight: st.id === 'AI_REGIME_HRP' ? 700 : 400 }}>
                  {st.name}
                </td>
                <td style={{ color: st.totalReturnPct >= 0 ? '#10b981' : '#ef4444' }}>
                  {st.totalReturnPct >= 0 ? '+' : ''}
                  {st.totalReturnPct.toFixed(2)}%
                </td>
                <td>{st.annualizedSharpe.toFixed(2)}</td>
                <td>{st.sortino.toFixed(2)}</td>
                <td style={{ color: '#fca5a5' }}>-{st.maxDrawdownPct.toFixed(2)}%</td>
                <td>{st.winRatePct.toFixed(0)}%</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  };

  const renderRiskOfficerTab = () => {
    const scoreColor =
      displayedBriefing.riskLevel === 'CRITICAL'
        ? '#ef4444'
        : displayedBriefing.riskLevel === 'HIGH'
          ? '#f97316'
          : displayedBriefing.riskLevel === 'ELEVATED'
            ? '#f59e0b'
            : '#10b981';

    return (
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6, padding: '8px 10px', flex: 1, overflowY: 'auto' }}>
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 6 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <span
              style={{
                padding: '2px 8px',
                borderRadius: 4,
                background: `${scoreColor}24`,
                border: `1px solid ${scoreColor}`,
                color: scoreColor,
                fontWeight: 700,
                fontSize: 11,
              }}
            >
              {displayedBriefing.headline}
            </span>
            <span style={{ fontSize: 9, color: '#94a3b8' }}>[{displayedBriefing.source}]</span>
          </div>
          <button
            type="button"
            disabled={llmLoading}
            style={btnStyle(opts.llmProvider !== 'NONE')}
            onClick={handleGenerateLlm}
          >
            {llmLoading ? 'Querying LLM...' : opts.llmProvider === 'NONE' ? 'Refresh Quant AI Memo' : `Generate Live ${opts.llmProvider} Briefing`}
          </button>
        </div>

        <div style={{ display: 'grid', gridTemplateColumns: width >= 580 ? '1fr 1fr' : '1fr', gap: 6 }}>
          {displayedBriefing.sections.map((sec, idx) => (
            <div key={idx} style={{ background: '#09101d', border: '1px solid #1e293b', borderRadius: 5, padding: '6px 8px' }}>
              <div style={{ fontSize: 10, color: '#38bdf8', fontWeight: 700, marginBottom: 3 }}>{sec.title}</div>
              <div style={{ fontSize: 10, color: '#cbd5e1', lineHeight: 1.45, whiteSpace: 'pre-wrap' }}>{sec.body}</div>
            </div>
          ))}
        </div>

        <div style={{ background: 'rgba(16, 185, 129, 0.08)', border: '1px solid rgba(16, 185, 129, 0.3)', borderRadius: 5, padding: '6px 8px', fontSize: 10 }}>
          <strong style={{ color: '#34d399' }}>Desk Action Plan:</strong>{' '}
          {displayedBriefing.recommendedActions.join(' • ')}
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
      {/* Cross-Dashboard EventBus Stress Shock Bar */}
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          flexWrap: 'wrap',
          gap: 6,
          padding: '5px 8px',
          background: '#0b1220',
          borderBottom: '1px solid rgba(56, 189, 248, 0.25)',
          fontSize: 10,
          flexShrink: 0,
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
          <button type="button" style={btnStyle(activeTab === 'MONTE_CARLO')} onClick={() => setActiveTab('MONTE_CARLO')}>
            Monte Carlo
          </button>
          <button type="button" style={btnStyle(activeTab === 'BACKTEST_HRP')} onClick={() => setActiveTab('BACKTEST_HRP')}>
            Backtest &amp; HRP
          </button>
          <button type="button" style={btnStyle(activeTab === 'AI_RISK_OFFICER')} onClick={() => setActiveTab('AI_RISK_OFFICER')}>
            AI Risk Officer
          </button>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 6, flexWrap: 'wrap' }}>
          <span style={{ color: '#f59e0b', fontWeight: 700 }}>SHOCK BAR:</span>
          <button type="button" style={btnStyle(shock.presetRegime === 'CALM_EQUILIBRIUM')} onClick={() => applyPreset('CALM_EQUILIBRIUM')}>
            Reset
          </button>
          <button type="button" style={btnStyle(shock.presetRegime === 'FLASH_CRASH')} onClick={() => applyPreset('FLASH_CRASH')}>
            Flash Crash
          </button>
          <button type="button" style={btnStyle(shock.presetRegime === 'GAMMA_SQUEEZE')} onClick={() => applyPreset('GAMMA_SQUEEZE')}>
            Gamma Squeeze
          </button>
          <button type="button" style={btnStyle(shock.presetRegime === 'YIELD_INVERSION')} onClick={() => applyPreset('YIELD_INVERSION')}>
            Yield Inv
          </button>

          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
            <span>Spot {shock.spotShockPct}%</span>
            <input
              type="range"
              min={-25}
              max={25}
              step={1}
              value={shock.spotShockPct}
              onChange={(e) => triggerShockUpdate({ spotShockPct: Number(e.target.value) })}
              style={{ width: 58 }}
            />
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
            <span>Vol {shock.volShockPts >= 0 ? '+' : ''}{shock.volShockPts}v</span>
            <input
              type="range"
              min={-10}
              max={35}
              step={1}
              value={shock.volShockPts}
              onChange={(e) => triggerShockUpdate({ volShockPts: Number(e.target.value) })}
              style={{ width: 58 }}
            />
          </label>
          <label style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }}>
            <span>Contagion {Math.round(shock.contagionIntensity * 100)}%</span>
            <input
              type="range"
              min={0}
              max={80}
              step={5}
              value={Math.round(shock.contagionIntensity * 100)}
              onChange={(e) => triggerShockUpdate({ contagionIntensity: Number(e.target.value) / 100 })}
              style={{ width: 52 }}
            />
          </label>
        </div>
      </div>

      {/* Main Active Workbench View */}
      {activeTab === 'MONTE_CARLO' && renderMonteCarloTab()}
      {activeTab === 'BACKTEST_HRP' && renderBacktestTab()}
      {activeTab === 'AI_RISK_OFFICER' && renderRiskOfficerTab()}

      <AuthorBadge pluginTitle="Monte Carlo, Backtester & AI Risk Desk" feedStatus={bundle.feedStatus} compact />
    </div>
  );
};

export const QuantLabAiPanel: React.FC<Props> = (props) => (
  <PanelErrorBoundary width={props.width} height={props.height}>
    <QuantLabAiPanelInner {...props} />
  </PanelErrorBoundary>
);

