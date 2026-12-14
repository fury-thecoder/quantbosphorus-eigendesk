import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  analyzeMarketTopology,
  analyzeOrderBookSnapshot,
  BacktestComparisonResult,
  BinaryProtocolStatsTracker,
  computeGreeksRiskLandscape,
  computeHRPWeights,
  CorrelationTopologyResult,
  decodeBinanceSbeFrame,
  decodeQuantMsgpack,
  DEFAULT_SHOCK_STATE,
  DerivativesFlowSnapshot,
  DerivativesFlowSuite,
  encodeBinanceSbeDepthFrame,
  evaluateMarketStateForEmailAction,
  ExchangeFeedSynchronizer,
  FeedConnectionStatus,
  formatUsdCompact,
  getCurrentShockState,
  getEmailNotificationHistory,
  getGmailAlertConfig,
  getWhaleAlertConfig,
  getWhaleAlertHistory,
  GlobalExecutionPortalHost,
  GreeksLandscapeData,
  ingestCandidateWhaleTrade,
  isBinanceSbeBuffer,
  isGlobalExecutionActive,
  LobCanyonData,
  MarketEmailNotificationRecord,
  MarketUniverse,
  MicrostructureAiResult,
  MonteCarloResult,
  OnlineIsolationForest,
  OrderBookSnapshot,
  QuantMarketSimulator,
  RegimePreset,
  runMonteCarloSimulation,
  runWalkForwardBacktest,
  sendTestGmailNotification,
  setSessionSmtpAppPassword,
  StressShockState,
  STUDENT_ATTRIBUTION,
  subscribeGlobalExecution,
  subscribeGmailAlerts,
  subscribeQuantShock,
  subscribeWhaleAlerts,
  toggleGlobalExecution,
  updateGlobalMarketContext,
  updateGmailAlertConfig,
  VolatilitySurfaceData,
  WhaleSvgIcon,
  WhaleTransactionAlert,
  YieldCurveSurfaceData,
} from '@quantbosphorus/quant-core';
import { EigenDesk3DPanel } from '../../plugins/utkansalkim-eigendesk3d-panel/src/components/EigenDesk3DPanel';
import {
  ColorPalette,
  DEFAULT_EIGENDESK3D_OPTIONS,
  EigenDesk3DOptions,
  SurfaceMode,
} from '../../plugins/utkansalkim-eigendesk3d-panel/src/types';
import { LobMicrostructurePanel } from '../../plugins/utkansalkim-lobmicrostructure-panel/src/components/LobMicrostructurePanel';
import { DEFAULT_LOB_OPTIONS, LobPanelOptions } from '../../plugins/utkansalkim-lobmicrostructure-panel/src/types';
import { MarketTopologyPanel } from '../../plugins/utkansalkim-markettopology-panel/src/components/MarketTopologyPanel';
import {
  DEFAULT_TOPOLOGY_OPTIONS,
  MarketTopologyOptions,
  TopologyViewMode,
} from '../../plugins/utkansalkim-markettopology-panel/src/types';
import { QuantLabAiPanel } from '../../plugins/utkansalkim-quantlabai-panel/src/components/QuantLabAiPanel';
import {
  DEFAULT_QUANTLAB_OPTIONS,
  QuantLabAiOptions,
  QuantLabTab,
} from '../../plugins/utkansalkim-quantlabai-panel/src/types';
import { DerivativesFlowPanel } from '../../plugins/utkansalkim-derivativesflow-panel/src/components/DerivativesFlowPanel';
import {
  DEFAULT_DERIVATIVES_FLOW_OPTIONS,
  DerivativesFlowPanelOptions,
  DerivativesPanelView,
} from '../../plugins/utkansalkim-derivativesflow-panel/src/types';
import { BrowserEventBus, buildGrafanaPanelProps } from './grafanaDataBrowserShim';
import { GrafanaPanelFrame } from './GrafanaPanelFrame';
import {
  DivergingBalanceBars,
  EigenDeskBrandLogo,
  InteractiveAreaLineChart,
} from './OwariCharts';

export type NavMode =
  | 'LANDING'
  | 'DASHBOARD'
  | 'GRAFANA_COCKPIT'
  | 'MOD_3D_VOL'
  | 'MOD_3D_YIELD'
  | 'MOD_3D_GREEKS'
  | 'MOD_3D_CANYON'
  | 'MOD_LOB_VPIN'
  | 'MOD_3D_MST'
  | 'MOD_2D_RMT'
  | 'MOD_TOPO_SPLIT'
  | 'MOD_MONTE_CARLO'
  | 'MOD_BACKTEST_HRP'
  | 'MOD_RISK_OFFICER'
  | 'MOD_DERIV_QUAD'
  | 'MOD_LIQ_HEATMAP'
  | 'MOD_HAWKES'
  | 'MOD_DERIBIT_GEX'
  | 'MOD_LEAD_LAG'
  | 'NOTIFICATIONS';

type ModelCategoryFilter = 'ALL' | 'SURFACES_3D' | 'MICRO_ECONO' | 'STOCHASTIC_AI' | 'DERIVATIVES';

interface PresetOption {
  id: string;
  name: string;
  subtitle: string;
  universe: MarketUniverse;
  regime: RegimePreset;
  symbol: string;
}

const PRESETS: PresetOption[] = [
  {
    id: 'crypto-majors',
    name: 'Crypto Majors Desk',
    subtitle: 'BTC, ETH, SOL, BNB • Live SBE + Deribit',
    universe: 'CRYPTO_MAJORS',
    regime: 'CALM_EQUILIBRIUM',
    symbol: 'BTCUSDT',
  },
  {
    id: 'gamma-squeeze',
    name: 'Options & Gamma Squeeze',
    subtitle: 'Deribit eSSVI, Dupire Local Vol & GEX',
    universe: 'CRYPTO_MAJORS',
    regime: 'GAMMA_SQUEEZE',
    symbol: 'BTCUSDT',
  },
  {
    id: 'flash-crash',
    name: 'Microstructure Stress Test',
    subtitle: 'Flash-Crash VPIN Toxicity & Spoofing Radar',
    universe: 'CRYPTO_MAJORS',
    regime: 'FLASH_CRASH',
    symbol: 'ETHUSDT',
  },
  {
    id: 'bosphorus-macro',
    name: 'Bosphorus & Global Macro',
    subtitle: 'BIST100, USDTRY, SPX, GOLD • RMT & HRP',
    universe: 'BOSPHORUS_MACRO',
    regime: 'YIELD_INVERSION',
    symbol: 'BIST100',
  },
];

interface SidebarSection {
  title: string;
  items: Array<{ id: NavMode; label: string; icon: string }>;
}

// Landing Overview is placed FIRST (upper side above Dashboard), followed by separated model modes
const SIDEBAR_SECTIONS: SidebarSection[] = [
  {
    title: 'OVERVIEW & HUB',
    items: [
      { id: 'LANDING', label: 'Landing Overview', icon: '✦' },
      { id: 'DASHBOARD', label: 'Dashboard Summary', icon: '▦' },
      { id: 'GRAFANA_COCKPIT', label: 'Full Grafana Cockpit', icon: '❖' },
    ],
  },
  {
    title: '3D SURFACES & VOL',
    items: [
      { id: 'MOD_3D_VOL', label: '3D Vol, eSSVI & Dupire', icon: '◈' },
      { id: 'MOD_3D_YIELD', label: '3D Yield Curve Surface', icon: '⟋' },
      { id: 'MOD_3D_GREEKS', label: '3D Greeks Landscape', icon: 'Δ' },
      { id: 'MOD_3D_CANYON', label: '3D LOB Liquidity Canyon', icon: '▥' },
    ],
  },
  {
    title: 'MICROSTRUCTURE & MST',
    items: [
      { id: 'MOD_LOB_VPIN', label: 'L2 Order Book & VPIN AI', icon: '⇄' },
      { id: 'MOD_3D_MST', label: '3D Econophysics Mantegna MST', icon: '◎' },
      { id: 'MOD_2D_RMT', label: '2D RMT Correlation Matrix', icon: '⊞' },
      { id: 'MOD_TOPO_SPLIT', label: 'MST + RMT Split View', icon: '◫' },
    ],
  },
  {
    title: 'STOCHASTIC & AI LAB',
    items: [
      { id: 'MOD_MONTE_CARLO', label: 'Monte Carlo VaR / CVaR', icon: '∿' },
      { id: 'MOD_BACKTEST_HRP', label: 'Walk-Forward Backtest & HRP', icon: '↗' },
      { id: 'MOD_RISK_OFFICER', label: 'AI Chief Risk Officer', icon: '⚡' },
    ],
  },
  {
    title: 'DERIVATIVES & GEX',
    items: [
      { id: 'MOD_DERIV_QUAD', label: 'Derivatives Quad Desk', icon: '◰' },
      { id: 'MOD_LIQ_HEATMAP', label: 'Liquidation Heatmap', icon: '▤' },
      { id: 'MOD_HAWKES', label: 'Hawkes λ(t) Cascade AI', icon: 'λ' },
      { id: 'MOD_DERIBIT_GEX', label: 'Deribit GEX & Zero-Gamma', icon: 'Γ' },
      { id: 'MOD_LEAD_LAG', label: 'Cross-Exchange Lead-Lag', icon: '⇌' },
    ],
  },
  {
    title: 'ALERTS & MAIL',
    items: [{ id: 'NOTIFICATIONS', label: 'Gmail & Whale Alerts', icon: '✉' }],
  },
];

interface BackendEngineInfo {
  id: string;
  name: string;
  file: string;
  protocol: string;
  status: string;
}

interface LiveQuantBundle {
  symbol: string;
  universe: MarketUniverse;
  feedStatus: FeedConnectionStatus;
  orderBook: OrderBookSnapshot;
  ai: MicrostructureAiResult;
  volSurface: VolatilitySurfaceData;
  yieldCurve: YieldCurveSurfaceData;
  greeksLandscape: GreeksLandscapeData;
  lobCanyon: LobCanyonData;
  topology: CorrelationTopologyResult;
  backtest: BacktestComparisonResult;
  derivatives: DerivativesFlowSnapshot;
  monteCarlo: MonteCarloResult;
  priceSeries: number[];
  microSeries: number[];
  timeLabels: string[];
  wsConnected: boolean;
  wsFrames: number;
  renderSeq: number;
}

function fmtSigned(v: number, digits = 2, suffix = ''): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}${suffix}`;
}

function createInitialBundle(
  symbol: string,
  universe: MarketUniverse,
  regime: RegimePreset,
  shock: StressShockState
): LiveQuantBundle {
  const sim = new QuantMarketSimulator(universe, 2024502090);
  const forest = new OnlineIsolationForest();
  const suite = new DerivativesFlowSuite(symbol, 2024502090);
  const now = Date.now();
  const priceSeries: number[] = [];
  const microSeries: number[] = [];
  const timeLabels: string[] = [];

  let prevLob: OrderBookSnapshot | null = null;
  let lob = sim.generateOrderBook(symbol, 20, regime, shock);
  let ai = analyzeOrderBookSnapshot(lob, null, forest);
  for (let i = 0; i < 18; i++) {
    sim.step(regime, shock);
    lob = sim.generateOrderBook(symbol, 20, regime, shock);
    ai = analyzeOrderBookSnapshot(lob, prevLob, forest);
    prevLob = lob;
    priceSeries.push(lob.midPrice);
    microSeries.push(ai.microPrice);
    const d = new Date(now - (18 - i) * 1500);
    timeLabels.push(`${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`);
    suite.stepSynthetic({
      nowE: now - (18 - i) * 500,
      regime,
      shock,
      targetSpot: lob.midPrice,
      atmVol: 0.56,
    });
  }

  const volSurface = sim.generateVolatilitySurface(symbol, regime, shock);
  const yieldCurve = sim.generateYieldCurveSurface(regime, shock);
  const atmVol = Math.max(0.2, volSurface.rawIvMatrix[1]?.[3] || 0.55);
  const greeksLandscape = computeGreeksRiskLandscape(volSurface.spotPrice, atmVol);
  const lobCanyon = sim.generateLobCanyon();

  const ma = sim.getMultiAssetState(shock);
  const topology = analyzeMarketTopology({
    ...ma,
    universe,
    timestamp: now,
    feedStatus: 'DETERMINISTIC_QUANT_SIMULATOR',
    contagionShock: shock.contagionIntensity,
  });
  const hrp = computeHRPWeights(
    topology.denoisedCorrelation,
    topology.nodes.map((n) => n.volatility)
  );
  topology.nodes.forEach((n, idx) => {
    n.hrpWeight = hrp[idx] ?? n.hrpWeight;
  });
  const backtest = runWalkForwardBacktest(ma.assets, ma.returnsMatrix, topology, now);
  const derivatives = suite.computeSnapshot(now, ai.isolationAnomalyScore, lob.midPrice, ai.vpin);
  const monteCarlo = runMonteCarloSimulation({
    model: 'HESTON',
    spotPrice: lob.midPrice,
    driftAnnual: 0.06,
    volatilityAnnual: atmVol,
    horizonDays: 30,
    steps: 24,
    numPaths: 350,
    seed: 2024502090,
  });

  return {
    symbol,
    universe,
    feedStatus: 'DETERMINISTIC_QUANT_SIMULATOR',
    orderBook: lob,
    ai,
    volSurface,
    yieldCurve,
    greeksLandscape,
    lobCanyon,
    topology,
    backtest,
    derivatives,
    monteCarlo,
    priceSeries,
    microSeries,
    timeLabels,
    wsConnected: false,
    wsFrames: 0,
    renderSeq: 1,
  };
}

export const EigenDeskWebApp: React.FC = () => {
  const [activeNav, setActiveNav] = useState<NavMode>('DASHBOARD');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [preset, setPreset] = useState<PresetOption>(PRESETS[0]);
  const [showPresetMenu, setShowPresetMenu] = useState(false);
  const [symbol, setSymbol] = useState<string>('BTCUSDT');
  const [modelFilter, setModelFilter] = useState<ModelCategoryFilter>('ALL');
  const [catalog, setCatalog] = useState<BackendEngineInfo[]>([]);
  const [shock, setShock] = useState<StressShockState>(getCurrentShockState);

  // Interactive Grafana Panel Option Controls (exposed in panel headers)
  const [surfacePalette, setSurfacePalette] = useState<ColorPalette>('EIGEN_CYAN');
  const [surfaceWireframe, setSurfaceWireframe] = useState<boolean>(true);
  const [surfaceAutoRotate, setSurfaceAutoRotate] = useState<boolean>(false);
  const [mcPaths, setMcPaths] = useState<number>(1500);

  const [whaleHistory, setWhaleHistory] = useState<WhaleTransactionAlert[]>(() => getWhaleAlertHistory());
  const [gmailHistory, setGmailHistory] = useState<MarketEmailNotificationRecord[]>(() =>
    getEmailNotificationHistory()
  );
  const [gmailCfg, setGmailCfg] = useState(() => getGmailAlertConfig());
  const [notifEmailInput, setNotifEmailInput] = useState(() => getGmailAlertConfig().recipientEmail);
  const [notifPassInput, setNotifPassInput] = useState('');
  const [notifStatus, setNotifStatus] = useState('');

  const eventBusRef = useRef<BrowserEventBus>(new BrowserEventBus());
  const simRef = useRef<QuantMarketSimulator | null>(null);
  const forestRef = useRef<OnlineIsolationForest | null>(null);
  const suiteRef = useRef<DerivativesFlowSuite | null>(null);
  const prevLobRef = useRef<OrderBookSnapshot | null>(null);
  const binaryStatsRef = useRef(new BinaryProtocolStatsTracker());
  const syncRef = useRef(new ExchangeFeedSynchronizer<OrderBookSnapshot, number[][]>(128));
  const stepSeqRef = useRef(0);
  const liveSpotRef = useRef<Record<string, number>>({});
  const liveBookRef = useRef<OrderBookSnapshot | null>(null);
  const wsFramesRef = useRef(0);
  const wsConnectedRef = useRef(false);
  const shockRef = useRef<StressShockState>(shock);
  shockRef.current = shock;

  const [state, setState] = useState<LiveQuantBundle>(() =>
    createInitialBundle('BTCUSDT', 'CRYPTO_MAJORS', 'CALM_EQUILIBRIUM', getCurrentShockState())
  );

  // Sync Gmail relay base URL to active origin (Render HTTPS or localhost)
  useEffect(() => {
    if (typeof window !== 'undefined' && window.location?.origin?.startsWith('http')) {
      updateGmailAlertConfig({ relayBaseUrl: window.location.origin });
    }
  }, []);

  useEffect(() => {
    if (typeof fetch !== 'function') return;
    fetch('/api/backend-catalog')
      .then((r) => (r.ok ? r.json() : null))
      .then((j: { engines?: BackendEngineInfo[] } | null) => {
        if (Array.isArray(j?.engines)) setCatalog(j.engines);
      })
      .catch(() => {});
  }, []);

  useEffect(() => {
    const u0 = subscribeQuantShock((next) => setShock(next), eventBusRef.current);
    const u1 = subscribeGlobalExecution(() => {});
    const u2 = subscribeWhaleAlerts((snap) => setWhaleHistory(snap.history));
    const u3 = subscribeGmailAlerts((snap) => {
      setGmailCfg(snap.config);
      setGmailHistory(snap.history);
    });
    return () => {
      u0();
      u1();
      u2();
      u3();
    };
  }, []);

  // Binary SBE + MessagePack WebSocket connection to unified backend (/ws)
  useEffect(() => {
    if (typeof window === 'undefined' || typeof WebSocket === 'undefined') return;
    if (!window.location?.host) return;
    const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    const wsUrl = `${proto}//${window.location.host}/ws`;
    let ws: WebSocket | null = null;
    try {
      ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        wsConnectedRef.current = true;
      };
      ws.onclose = () => {
        wsConnectedRef.current = false;
      };
      ws.onmessage = (ev) => {
        if (!(ev.data instanceof ArrayBuffer)) return;
        wsFramesRef.current++;
        const buf = ev.data;
        if (isBinanceSbeBuffer(buf)) {
          const dec = decodeBinanceSbeFrame(buf, 0, buf.byteLength);
          if (dec.kind === 'DEPTH_SNAPSHOT' && dec.bids.length > 0 && dec.asks.length > 0) {
            binaryStatsRef.current.recordSbeFrame(dec.byteLength, Math.round(dec.byteLength * 2.95), dec.decodeMicros);
            const mid = (dec.bids[0].price + dec.asks[0].price) * 0.5;
            const spreadBps = ((dec.asks[0].price - dec.bids[0].price) / Math.max(1e-6, mid)) * 10000;
            liveSpotRef.current[dec.symbol] = mid;
            const snap: OrderBookSnapshot = {
              symbol: dec.symbol,
              timestamp: dec.exchangeTimestampE,
              bids: dec.bids,
              asks: dec.asks,
              midPrice: mid,
              spreadBps,
              recentTrades: liveBookRef.current?.recentTrades || [],
              feedStatus: 'LIVE_BINANCE_DERIBIT_WS',
            };
            liveBookRef.current = snap;
            syncRef.current.ingestBinanceTick({
              exchangeTimestampE: dec.exchangeTimestampE,
              midPrice: mid,
              bestBid: dec.bids[0].price,
              bestAsk: dec.asks[0].price,
              bidDepthTop5: dec.bids.slice(0, 5).reduce((a, b) => a + b.size, 0),
              askDepthTop5: dec.asks.slice(0, 5).reduce((a, b) => a + b.size, 0),
              spreadBps,
              payload: snap,
            });
          }
          return;
        }
        try {
          const t0 = performance.now() * 1000;
          const msg = decodeQuantMsgpack<{
            t: 'TR' | 'FT' | 'LQ' | 'MK' | 'FM';
            E: number;
            s?: string;
            p?: number | Record<string, number>;
            q?: number;
            m?: boolean;
            side?: 'LONG_LIQ' | 'SHORT_LIQ';
          }>(buf);
          binaryStatsRef.current.recordMsgpackFrame(buf.byteLength, Math.round(buf.byteLength * 2.75), Math.max(0.5, performance.now() * 1000 - t0));
          if (msg.t === 'MK' && msg.p && typeof msg.p === 'object') {
            Object.assign(liveSpotRef.current, msg.p);
          } else if ((msg.t === 'TR' || msg.t === 'FT') && typeof msg.p === 'number' && typeof msg.q === 'number') {
            const side: 'BUY' | 'SELL' = msg.m ? 'SELL' : 'BUY';
            if (msg.p * msg.q >= getWhaleAlertConfig().minNotionalUsd) {
              ingestCandidateWhaleTrade({
                symbol: msg.s || symbol,
                side,
                price: msg.p,
                size: msg.q,
                timestamp: msg.E,
                venue: msg.t === 'FT' ? 'Binance Futures' : 'Binance Spot',
              });
            }
          } else if (msg.t === 'LQ' && typeof msg.p === 'number' && typeof msg.q === 'number') {
            if (msg.p * msg.q >= getWhaleAlertConfig().minNotionalUsd) {
              ingestCandidateWhaleTrade({
                symbol: msg.s || symbol,
                side: msg.side === 'SHORT_LIQ' ? 'BUY' : 'SELL',
                price: msg.p,
                size: msg.q,
                timestamp: msg.E,
                venue: 'Binance Futures Liq',
              });
            }
          }
        } catch {
          // ignore
        }
      };
    } catch {
      wsConnectedRef.current = false;
    }
    return () => {
      try {
        ws?.close();
      } catch {
        // ignore
      }
    };
  }, [symbol]);

  // Real-time streaming engine populating all 5 Grafana panels simultaneously
  useEffect(() => {
    simRef.current = new QuantMarketSimulator(preset.universe, 2024502090);
    forestRef.current = new OnlineIsolationForest();
    suiteRef.current = new DerivativesFlowSuite(symbol, 2024502090);
    prevLobRef.current = null;

    const timer = setInterval(() => {
      if (isGlobalExecutionActive()) return;
      const sim = simRef.current;
      const forest = forestRef.current;
      const suite = suiteRef.current;
      if (!sim || !forest || !suite) return;

      stepSeqRef.current++;
      const activeShock = shockRef.current;
      const activeRegime = activeShock.presetRegime !== 'CALM_EQUILIBRIUM' ? activeShock.presetRegime : preset.regime;
      const feedStatus: FeedConnectionStatus = wsConnectedRef.current
        ? 'LIVE_BINANCE_DERIBIT_WS'
        : 'DETERMINISTIC_QUANT_SIMULATOR';

      for (const [k, px] of Object.entries(liveSpotRef.current)) {
        sim.applyLivePrice(k, px);
      }
      sim.step(activeRegime, activeShock);
      const now = Date.now();

      const useLiveLob =
        wsConnectedRef.current &&
        liveBookRef.current &&
        liveBookRef.current.symbol === symbol &&
        activeRegime === 'CALM_EQUILIBRIUM' &&
        activeShock.spotShockPct === 0;
      const lob = useLiveLob
        ? liveBookRef.current!
        : sim.generateOrderBook(symbol, 20, activeRegime, activeShock, feedStatus);

      if (!useLiveLob) {
        const sbeBuf = encodeBinanceSbeDepthFrame({
          symbol,
          exchangeTimestampE: now,
          bookUpdateId: now,
          bids: lob.bids,
          asks: lob.asks,
        });
        binaryStatsRef.current.recordSbeFrame(sbeBuf.byteLength, Math.round(sbeBuf.byteLength * 2.9), 2.8);
        syncRef.current.ingestBinanceTick({
          exchangeTimestampE: now,
          midPrice: lob.midPrice,
          bestBid: lob.bids[0]?.price || lob.midPrice,
          bestAsk: lob.asks[0]?.price || lob.midPrice,
          bidDepthTop5: lob.bids.slice(0, 5).reduce((a, b) => a + b.size, 0),
          askDepthTop5: lob.asks.slice(0, 5).reduce((a, b) => a + b.size, 0),
          spreadBps: lob.spreadBps,
          payload: lob,
        });
      }

      const ai = analyzeOrderBookSnapshot(lob, prevLobRef.current, forest);
      prevLobRef.current = lob;

      const volSurface = sim.generateVolatilitySurface(symbol, activeRegime, activeShock, feedStatus);
      const yieldCurve = sim.generateYieldCurveSurface(activeRegime, activeShock, feedStatus);
      const atmVol = Math.max(0.2, volSurface.rawIvMatrix[1]?.[3] || 0.55);
      const greeksLandscape = computeGreeksRiskLandscape(volSurface.spotPrice, atmVol);
      const lobCanyon = sim.generateLobCanyon();

      syncRef.current.ingestDeribitTick({
        exchangeTimestampE: now - 32,
        underlyingPrice: volSurface.spotPrice * 1.0001,
        atmMarkIv: atmVol,
        payload: volSurface.rawIvMatrix,
      });

      const ma = sim.getMultiAssetState(activeShock);
      const topology = analyzeMarketTopology({
        ...ma,
        universe: preset.universe,
        timestamp: now,
        feedStatus,
        contagionShock: activeShock.contagionIntensity + (activeRegime === 'FLASH_CRASH' ? 0.3 : 0),
      });
      const hrp = computeHRPWeights(
        topology.denoisedCorrelation,
        topology.nodes.map((n) => n.volatility)
      );
      topology.nodes.forEach((n, idx) => {
        n.hrpWeight = hrp[idx] ?? n.hrpWeight;
      });
      const backtest = runWalkForwardBacktest(ma.assets, ma.returnsMatrix, topology, now);

      suite.stepSynthetic({
        nowE: now,
        regime: activeRegime,
        shock: activeShock,
        targetSpot: lob.midPrice,
        atmVol,
      });
      const derivatives = suite.computeSnapshot(now, ai.isolationAnomalyScore, lob.midPrice, ai.vpin);

      if (!wsConnectedRef.current && stepSeqRef.current % 10 === 0) {
        const wSide: 'BUY' | 'SELL' =
          activeRegime === 'FLASH_CRASH' ? 'SELL' : stepSeqRef.current % 20 === 0 ? 'BUY' : 'SELL';
        const wUsd = getWhaleAlertConfig().minNotionalUsd * (1.25 + (stepSeqRef.current % 4) * 0.55);
        ingestCandidateWhaleTrade({
          symbol,
          side: wSide,
          price: lob.midPrice,
          size: wUsd / Math.max(1e-6, lob.midPrice),
          timestamp: now,
          venue: 'Quant Simulator (Block Tape)',
          isSimulated: true,
        });
      }

      updateGlobalMarketContext({
        symbol,
        spotPrice: lob.midPrice,
        orderBook: lob,
        microstructureAi: ai,
        volSurface,
        topology,
      });
      void evaluateMarketStateForEmailAction({
        symbol,
        spotPrice: lob.midPrice,
        microstructureAi: ai,
        volSurface,
      });

      setState((prev) => {
        const d = new Date(now);
        const lbl = `${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`;
        const monteCarlo =
          stepSeqRef.current % 6 === 0
            ? runMonteCarloSimulation({
                model: 'HESTON',
                spotPrice: lob.midPrice,
                driftAnnual: 0.06,
                volatilityAnnual: atmVol,
                horizonDays: 30,
                steps: 24,
                numPaths: 350,
                seed: 2024502090 + stepSeqRef.current,
              })
            : prev.monteCarlo;
        return {
          symbol,
          universe: preset.universe,
          feedStatus,
          orderBook: lob,
          ai,
          volSurface,
          yieldCurve,
          greeksLandscape,
          lobCanyon,
          topology,
          backtest,
          derivatives,
          monteCarlo,
          priceSeries: [...prev.priceSeries.slice(-23), lob.midPrice],
          microSeries: [...prev.microSeries.slice(-23), ai.microPrice],
          timeLabels: [...prev.timeLabels.slice(-23), lbl],
          wsConnected: wsConnectedRef.current,
          wsFrames: wsFramesRef.current,
          renderSeq: prev.renderSeq + 1,
        };
      });
    }, 1000);

    return () => clearInterval(timer);
  }, [symbol, preset]);

  // Shared Grafana panel custom payloads
  const surfaceCustomMeta = useMemo(
    () => ({
      streamType: 'SURFACE_IV',
      volSurface: state.volSurface,
      yieldCurve: state.yieldCurve,
      greeksLandscape: state.greeksLandscape,
      lobCanyon: state.lobCanyon,
      feedStatus: state.feedStatus,
    }),
    [state.volSurface, state.yieldCurve, state.greeksLandscape, state.lobCanyon, state.feedStatus]
  );

  const lobCustomMeta = useMemo(
    () => ({
      streamType: 'ORDERBOOK_L2',
      orderBook: state.orderBook,
      microstructureAi: state.ai,
      feedStatus: state.feedStatus,
      binaryMetrics: binaryStatsRef.current.getMetrics(),
      syncSnapshot: syncRef.current.getAlignedSnapshot(),
      computeTelemetry: {
        wasmAccelerated: true,
        transportMode: typeof SharedArrayBuffer !== 'undefined' ? 'SHARED_ARRAY_BUFFER_ATOMICS' : 'WORKER_POSTMESSAGE',
      },
    }),
    [state.orderBook, state.ai, state.feedStatus]
  );

  const topoCustomMeta = useMemo(
    () => ({
      streamType: 'MULTI_ASSET_TOPOLOGY',
      topology: state.topology,
      feedStatus: state.feedStatus,
    }),
    [state.topology, state.feedStatus]
  );

  const quantLabCustomMeta = useMemo(
    () => ({
      streamType: 'MONTECARLO_BACKTEST',
      symbol: state.symbol,
      universe: state.universe,
      spotPrice: state.orderBook.midPrice,
      atmVol: Math.max(0.2, state.volSurface.rawIvMatrix[1]?.[3] || 0.55),
      topology: state.topology,
      backtest: state.backtest,
      volSurface: state.volSurface,
      yieldCurve: state.yieldCurve,
      microstructureAi: state.ai,
      feedStatus: state.feedStatus,
    }),
    [state.symbol, state.universe, state.orderBook.midPrice, state.volSurface, state.topology, state.backtest, state.yieldCurve, state.ai, state.feedStatus]
  );

  const derivativesCustomMeta = useMemo(
    () => ({
      streamType: 'DERIVATIVES_FLOW',
      derivativesFlow: state.derivatives,
      feedStatus: state.feedStatus,
    }),
    [state.derivatives, state.feedStatus]
  );

  // 14 Specialized Model Launchpad Containers for the Executive Summary Dashboard
  const modelLaunchCards = useMemo(() => {
    const mpRatio =
      state.topology.marchenkoPasturLambdaPlus > 0
        ? (state.topology.eigenvalues[0] || 1) / state.topology.marchenkoPasturLambdaPlus
        : 1;
    const atmIvPct = (state.volSurface.essvi?.essviIvMatrix[1]?.[3] ?? state.volSurface.rawIvMatrix[1]?.[3] ?? 0.55) * 100;
    const aiHrp = state.backtest.strategies[0];

    return [
      {
        nav: 'MOD_MONTE_CARLO' as NavMode,
        category: 'STOCHASTIC_AI' as ModelCategoryFilter,
        domain: 'STOCHASTIC RISK',
        accent: '#0284C7',
        title: 'Monte Carlo VaR / CVaR Engine',
        desc: 'Heston stochastic vol, Merton jump-diffusion & GBM fan cones with terminal VaR tail histogram & Shock Bar.',
        metrics: [
          { k: 'VaR 95%', v: `-${state.monteCarlo.var95Pct.toFixed(1)}%` },
          { k: 'CVaR 99%', v: `-${state.monteCarlo.cvar99Pct.toFixed(1)}%` },
          { k: 'E[S_T]', v: `$${state.monteCarlo.expectedTerminalPrice.toFixed(0)}` },
        ],
      },
      {
        nav: 'MOD_3D_MST' as NavMode,
        category: 'MICRO_ECONO' as ModelCategoryFilter,
        domain: 'ECONOPHYSICS 3D',
        accent: '#16A34A',
        title: '3D Econophysics Mantegna MST',
        desc: 'Interactive Three.js Minimum Spanning Tree force network with sector clustering, contagion crisis pulse & asset sync.',
        metrics: [
          { k: 'Nodes', v: `${state.topology.nodes.length}` },
          { k: 'AR', v: `${(state.topology.absorptionRatio * 100).toFixed(1)}%` },
          { k: 'MST L̄', v: state.topology.normalizedMstLength.toFixed(2) },
        ],
      },
      {
        nav: 'MOD_3D_VOL' as NavMode,
        category: 'SURFACES_3D' as ModelCategoryFilter,
        domain: 'VOLATILITY 3D',
        accent: '#0EA5E9',
        title: '3D Implied Vol, eSSVI & Dupire',
        desc: 'WASM Gatheral-Jacquier eSSVI surface, analytical Dupire local volatility & crimson Durrleman g(k) < 0 heatmap.',
        metrics: [
          { k: 'ATM IV', v: `${atmIvPct.toFixed(1)}%` },
          { k: 'Arb Flags', v: `${state.volSurface.arbitrageFlags.length}` },
          { k: 'eSSVI ρ', v: (state.volSurface.essvi?.params.rho ?? -0.35).toFixed(2) },
        ],
      },
      {
        nav: 'MOD_LOB_VPIN' as NavMode,
        category: 'MICRO_ECONO' as ModelCategoryFilter,
        domain: 'MICROSTRUCTURE',
        accent: '#059669',
        title: 'L2 Order Book & Toxic Flow AI',
        desc: 'WebGL depth ladder, Stoikov Micro-Price, CKS OFI, volume-bucketed VPIN, Isolation Forest spoofing & Whale Tape.',
        metrics: [
          { k: 'OFI', v: fmtSigned(state.ai.ofi, 1) },
          { k: 'VPIN', v: `${(state.ai.vpin * 100).toFixed(0)}%` },
          { k: 'Iso s(x)', v: state.ai.isolationAnomalyScore.toFixed(2) },
        ],
      },
      {
        nav: 'MOD_DERIBIT_GEX' as NavMode,
        category: 'DERIVATIVES' as ModelCategoryFilter,
        domain: 'OPTIONS GAMMA',
        accent: '#D97706',
        title: 'Deribit GEX & Zero-Gamma Flip',
        desc: 'Market-maker net Gamma exposure across strikes, Zero-Gamma flip threshold, Call/Put walls & gamma squeeze trigger.',
        metrics: [
          { k: 'Net GEX', v: formatUsdCompact(state.derivatives.gex.totalNetGexUsd) },
          { k: '0-GEX', v: `$${Math.round(state.derivatives.gex.zeroGammaLevel ?? state.orderBook.midPrice)}` },
          { k: 'Regime', v: state.derivatives.gex.regime === 'POSITIVE_GAMMA_PINNING' ? '+PIN' : '-SQZ' },
        ],
      },
      {
        nav: 'MOD_HAWKES' as NavMode,
        category: 'DERIVATIVES' as ModelCategoryFilter,
        domain: 'POINT PROCESSES',
        accent: '#DC2626',
        title: 'Hawkes λ(t) Cascade Classifier',
        desc: 'Multivariate self-exciting arrival intensity, 2×2 buy/sell branching matrix N & organic vs algorithmic cascade classifier.',
        metrics: [
          { k: 'λ(t)', v: `${state.derivatives.hawkes.univariate.intensity.toFixed(1)}/s` },
          { k: 'ρ(N)', v: state.derivatives.hawkes.multivariate.spectralRadius.toFixed(2) },
          { k: 'Cascade', v: `${(state.derivatives.hawkes.classification.cascadeProbability * 100).toFixed(0)}%` },
        ],
      },
      {
        nav: 'MOD_LIQ_HEATMAP' as NavMode,
        category: 'DERIVATIVES' as ModelCategoryFilter,
        domain: 'FUTURES LIQUIDITY',
        accent: '#9333EA',
        title: 'Liquidation & Funding Heatmap',
        desc: 'High-DPI 2D leveraged liquidation clusters overlaid with Binance Spot depth walls, funding APR & stop-hunt markers.',
        metrics: [
          { k: 'Long Liq', v: formatUsdCompact(state.derivatives.liquidationHeatmap.estimatedLongLiquidationUsd) },
          { k: 'Short Liq', v: formatUsdCompact(state.derivatives.liquidationHeatmap.estimatedShortLiquidationUsd) },
          { k: 'Setups', v: `${state.derivatives.liquidationHeatmap.setups.length}` },
        ],
      },
      {
        nav: 'MOD_LEAD_LAG' as NavMode,
        category: 'DERIVATIVES' as ModelCategoryFilter,
        domain: 'PRICE DISCOVERY',
        accent: '#2563EB',
        title: 'Hayashi-Yoshida Lead-Lag Matrix',
        desc: 'Asynchronous tick-by-tick price discovery covariance (-100ms..+100ms) across Binance Spot, Futures & Deribit.',
        metrics: [
          { k: 'Leader', v: (state.derivatives.leadLag.leader || 'TIE').replace('BINANCE_', '') },
          { k: 'Pairs', v: `${state.derivatives.leadLag.pairs.length}` },
          { k: 'Compute', v: `${state.derivatives.computeMicros}µs` },
        ],
      },
      {
        nav: 'MOD_2D_RMT' as NavMode,
        category: 'MICRO_ECONO' as ModelCategoryFilter,
        domain: 'RANDOM MATRIX',
        accent: '#0D9488',
        title: '2D Marchenko-Pastur RMT Matrix',
        desc: 'Eigenvalue-clipped correlation denoising (λ > λ₊) with raw vs RMT toggle & interactive Mantegna distance inspector.',
        metrics: [
          { k: 'λ₁ / λ₊', v: `${mpRatio.toFixed(2)}×` },
          { k: 'Signals', v: `${state.topology.signalEigenCount}` },
          { k: 'Regime', v: state.topology.regime.split('_')[0] },
        ],
      },
      {
        nav: 'MOD_BACKTEST_HRP' as NavMode,
        category: 'STOCHASTIC_AI' as ModelCategoryFilter,
        domain: 'PORTFOLIO AI',
        accent: '#15803D',
        title: 'Walk-Forward Backtest & HRP',
        desc: 'Lopez de Prado Hierarchical Risk Parity allocations, 4-strategy equity curves & Sharpe/Sortino/MaxDD tearsheet.',
        metrics: [
          { k: 'AI HRP', v: fmtSigned(aiHrp?.totalReturnPct ?? 0, 1, '%') },
          { k: 'Sharpe', v: (aiHrp?.annualizedSharpe ?? 1.4).toFixed(2) },
          { k: 'Max DD', v: `-${(aiHrp?.maxDrawdownPct ?? 4.2).toFixed(1)}%` },
        ],
      },
      {
        nav: 'MOD_3D_GREEKS' as NavMode,
        category: 'SURFACES_3D' as ModelCategoryFilter,
        domain: 'OPTIONS RISK 3D',
        accent: '#4F46E5',
        title: '3D Greeks & PnL Risk Landscape',
        desc: 'Multi-leg institutional options book PnL %, Gamma & Vega 3D surface across Spot Shock × Volatility Shock grid.',
        metrics: [
          { k: 'Net Δ', v: state.greeksLandscape.netDelta.toFixed(2) },
          { k: 'Net Γ', v: state.greeksLandscape.netGamma.toFixed(2) },
          { k: 'Net ν', v: state.greeksLandscape.netVega.toFixed(1) },
        ],
      },
      {
        nav: 'MOD_3D_YIELD' as NavMode,
        category: 'SURFACES_3D' as ModelCategoryFilter,
        domain: 'MACRO RATES 3D',
        accent: '#0F766E',
        title: '3D Yield Curve Term-Structure',
        desc: 'Nelson-Siegel sovereign yield curve evolution across tenors with live 2s10s / 3m10y inversion detector.',
        metrics: [
          { k: '2s10s', v: `${fmtSigned(state.yieldCurve.spread2s10sBps, 0)}bp` },
          { k: '3m10y', v: `${fmtSigned(state.yieldCurve.spread3m10yBps, 0)}bp` },
          { k: 'Curve', v: state.yieldCurve.isInverted ? 'INVERTED' : 'NORMAL' },
        ],
      },
      {
        nav: 'MOD_3D_CANYON' as NavMode,
        category: 'SURFACES_3D' as ModelCategoryFilter,
        domain: 'DEPTH TOPOLOGY 3D',
        accent: '#0369A1',
        title: '3D LOB Liquidity Canyon',
        desc: 'Spatiotemporal bid/ask liquidity depth wall evolution across basis-point offsets and rolling time slices.',
        metrics: [
          { k: 'Bid Depth', v: state.ai.bidTotalDepth.toFixed(1) },
          { k: 'Ask Depth', v: state.ai.askTotalDepth.toFixed(1) },
          { k: 'Spread', v: `${state.orderBook.spreadBps.toFixed(1)}bp` },
        ],
      },
      {
        nav: 'MOD_RISK_OFFICER' as NavMode,
        category: 'STOCHASTIC_AI' as ModelCategoryFilter,
        domain: 'EXECUTIVE AI',
        accent: '#B45309',
        title: 'AI Chief Risk Officer Briefing',
        desc: 'Real-time cross-panel quantitative risk memo synthesizing RMT, SVI, VPIN, Monte Carlo tail risk & Desk Action Plan.',
        metrics: [
          { k: 'Anomaly', v: state.ai.anomalyType.split('_')[0] },
          { k: 'Arb Flags', v: `${state.volSurface.arbitrageFlags.length}` },
          { k: 'Shock Bar', v: 'LIVE' },
        ],
      },
    ];
  }, [state]);

  const filteredModels =
    modelFilter === 'ALL' ? modelLaunchCards : modelLaunchCards.filter((m) => m.category === modelFilter);

  const arbitragePreviewRows = useMemo(() => {
    const vol = state.volSurface;
    const midRowIdx = Math.min(1, vol.rawIvMatrix.length - 1);
    return vol.moneynessGrid.slice(0, 5).map((m, cIdx) => {
      const mkt = (vol.rawIvMatrix[midRowIdx]?.[cIdx] ?? 0.55) * 100;
      const fit = (vol.essvi?.essviIvMatrix[midRowIdx]?.[cIdx] ?? vol.sviIvMatrix[midRowIdx]?.[cIdx] ?? 0.55) * 100;
      const diff = mkt - fit;
      const gVal = vol.durrlemanGMatrix?.[midRowIdx]?.[cIdx] ?? 0.85;
      return { code: `${Math.round(m * 100)}%K`, iv: mkt, diff, gVal, violated: gVal < 0 };
    });
  }, [state.volSurface]);

  const pricingPreviewRows = useMemo(() => {
    const bids = state.orderBook.bids.slice(0, 3).map((b, i) => ({
      id: `b-${i}`,
      type: 'BID' as const,
      venue: i === 0 ? 'Binance Spot' : 'Deribit Perp',
      price: b.price,
      size: b.size,
      notional: b.price * b.size,
    }));
    const asks = state.orderBook.asks.slice(0, 3).map((a, i) => ({
      id: `a-${i}`,
      type: 'OFR' as const,
      venue: i === 0 ? 'Binance Spot' : 'Futures L2',
      price: a.price,
      size: a.size,
      notional: a.price * a.size,
    }));
    return [...bids, ...asks];
  }, [state.orderBook]);

  const balanceItems = [
    { label: 'CKS OFI', value: state.ai.ofi, display: fmtSigned(state.ai.ofi, 1) },
    { label: 'Book Imb', value: state.ai.orderBookImbalance * 100, display: fmtSigned(state.ai.orderBookImbalance * 100, 1, '%') },
    { label: 'Net GEX', value: state.derivatives.gex.totalNetGexUsd / 1e6, display: `${fmtSigned(state.derivatives.gex.totalNetGexUsd / 1e6, 1)}M` },
    { label: 'Hawkes ρ', value: 0.5 - state.derivatives.hawkes.multivariate.spectralRadius, display: state.derivatives.hawkes.multivariate.spectralRadius.toFixed(2) },
    { label: 'VPIN Safe', value: (0.5 - state.ai.vpin) * 100, display: `${(state.ai.vpin * 100).toFixed(0)}%` },
  ];

  const handleInlineGmailSave = async (sendTest: boolean) => {
    const email = notifEmailInput.trim();
    if (!email.includes('@')) {
      setNotifStatus('Please enter a valid Gmail address.');
      return;
    }
    if (notifPassInput.trim()) setSessionSmtpAppPassword(notifPassInput.trim());
    updateGmailAlertConfig({ enabled: true, recipientEmail: email, senderEmail: email });
    if (sendTest) {
      const rec = await sendTestGmailNotification(email, notifPassInput.trim() || undefined);
      setNotifStatus(`${rec.deliveryStatus}: ${rec.statusDetail}`);
    } else {
      setNotifStatus(`Registered ${email} for live market action notifications.`);
    }
  };

  // Helper to render any full Grafana panel with authentic detail and controls
  const renderEigenDesk3D = (mode: SurfaceMode, title: string, subtitle: string, frameH = 620, standalone = true) => {
    const opts: EigenDesk3DOptions = {
      ...DEFAULT_EIGENDESK3D_OPTIONS,
      surfaceMode: mode,
      colorPalette: surfacePalette,
      showWireframe: surfaceWireframe,
      autoRotate: surfaceAutoRotate,
      showSliceDrawer: true,
      showSviOverlay: true,
    };
    return (
      <GrafanaPanelFrame
        title={title}
        subtitle={subtitle}
        badge="EIGENDESK 3D WEBGL PANEL"
        height={frameH}
        onBackToSummary={standalone ? () => setActiveNav('DASHBOARD') : undefined}
        toolbarExtra={
          <div style={{ display: 'flex', alignItems: 'center', gap: 5 }}>
            <select
              aria-label="3D Color Palette"
              value={surfacePalette}
              onChange={(e) => setSurfacePalette(e.target.value as ColorPalette)}
              className="mono"
              style={{ background: '#0F172A', color: '#E2E8F0', border: '1px solid #334155', borderRadius: 4, fontSize: 10, padding: '3px 6px' }}
            >
              <option value="EIGEN_CYAN">EigenCyan</option>
              <option value="VIRIDIS">Viridis</option>
              <option value="INFERNO">Inferno</option>
              <option value="EMERALD_CRIMSON">Emerald/Crimson</option>
            </select>
            <button
              type="button"
              onClick={() => setSurfaceWireframe((v) => !v)}
              className="mono"
              style={{
                background: surfaceWireframe ? 'rgba(56,189,248,0.2)' : '#0F172A',
                border: '1px solid #334155',
                color: '#E2E8F0',
                borderRadius: 4,
                fontSize: 10,
                padding: '3px 7px',
                cursor: 'pointer',
              }}
            >
              Wireframe: {surfaceWireframe ? 'ON' : 'OFF'}
            </button>
            <button
              type="button"
              onClick={() => setSurfaceAutoRotate((v) => !v)}
              className="mono"
              style={{
                background: surfaceAutoRotate ? 'rgba(16,185,129,0.2)' : '#0F172A',
                border: '1px solid #334155',
                color: '#E2E8F0',
                borderRadius: 4,
                fontSize: 10,
                padding: '3px 7px',
                cursor: 'pointer',
              }}
            >
              Orbit: {surfaceAutoRotate ? 'AUTO' : 'MANUAL'}
            </button>
          </div>
        }
      >
        {({ width, height }) => (
          <EigenDesk3DPanel
            {...buildGrafanaPanelProps<EigenDesk3DOptions>({
              id: 1,
              title,
              width,
              height,
              options: opts,
              customMeta: surfaceCustomMeta,
              eventBus: eventBusRef.current,
              renderCounter: state.renderSeq,
            })}
          />
        )}
      </GrafanaPanelFrame>
    );
  };

  const renderLobPanel = (frameH = 620, standalone = true) => {
    const opts: LobPanelOptions = { ...DEFAULT_LOB_OPTIONS, maxLevels: 20, showMicroPrice: true, showTradeTape: true };
    return (
      <GrafanaPanelFrame
        title={`L2 Limit Order Book Microstructure & Toxic Flow AI (${state.symbol})`}
        subtitle="WebGL Depth Ladder • Stoikov Micro-Price • CKS OFI • VPIN Toxicity • WASM Isolation Forest Spoofing Radar • Live Whale Tape"
        badge="LOB MICROSTRUCTURE PANEL"
        height={frameH}
        onBackToSummary={standalone ? () => setActiveNav('DASHBOARD') : undefined}
      >
        {({ width, height }) => (
          <LobMicrostructurePanel
            {...buildGrafanaPanelProps<LobPanelOptions>({
              id: 2,
              title: 'LOB Microstructure',
              width,
              height,
              options: opts,
              customMeta: lobCustomMeta,
              eventBus: eventBusRef.current,
              renderCounter: state.renderSeq,
            })}
          />
        )}
      </GrafanaPanelFrame>
    );
  };

  const renderTopologyPanel = (viewMode: TopologyViewMode, title: string, subtitle: string, frameH = 620, standalone = true) => {
    const opts: MarketTopologyOptions = { ...DEFAULT_TOPOLOGY_OPTIONS, viewMode, useDenoisedMatrix: true, autoRotateNetwork: true };
    return (
      <GrafanaPanelFrame
        title={title}
        subtitle={subtitle}
        badge="ECONOPHYSICS RMT + MST PANEL"
        height={frameH}
        onBackToSummary={standalone ? () => setActiveNav('DASHBOARD') : undefined}
      >
        {({ width, height }) => (
          <MarketTopologyPanel
            {...buildGrafanaPanelProps<MarketTopologyOptions>({
              id: 3,
              title,
              width,
              height,
              options: opts,
              customMeta: topoCustomMeta,
              eventBus: eventBusRef.current,
              renderCounter: state.renderSeq,
            })}
          />
        )}
      </GrafanaPanelFrame>
    );
  };

  const renderQuantLabPanel = (defaultTab: QuantLabTab, title: string, subtitle: string, frameH = 620, standalone = true) => {
    const opts: QuantLabAiOptions = { ...DEFAULT_QUANTLAB_OPTIONS, defaultTab, numPaths: mcPaths, horizonDays: 30 };
    return (
      <GrafanaPanelFrame
        title={title}
        subtitle={subtitle}
        badge="QUANTLAB AI & MONTE CARLO PANEL"
        height={frameH}
        onBackToSummary={standalone ? () => setActiveNav('DASHBOARD') : undefined}
        toolbarExtra={
          defaultTab === 'MONTE_CARLO' ? (
            <select
              aria-label="Monte Carlo Paths"
              value={mcPaths}
              onChange={(e) => setMcPaths(Number(e.target.value))}
              className="mono"
              style={{ background: '#0F172A', color: '#E2E8F0', border: '1px solid #334155', borderRadius: 4, fontSize: 10, padding: '3px 6px' }}
            >
              <option value={800}>800 Paths</option>
              <option value={1500}>1,500 Paths</option>
              <option value={3000}>3,000 Paths</option>
            </select>
          ) : undefined
        }
      >
        {({ width, height }) => (
          <QuantLabAiPanel
            {...buildGrafanaPanelProps<QuantLabAiOptions>({
              id: 4,
              title,
              width,
              height,
              options: opts,
              customMeta: quantLabCustomMeta,
              eventBus: eventBusRef.current,
              renderCounter: state.renderSeq,
            })}
          />
        )}
      </GrafanaPanelFrame>
    );
  };

  const renderDerivativesPanel = (defaultView: DerivativesPanelView, title: string, subtitle: string, frameH = 640, standalone = true) => {
    const opts: DerivativesFlowPanelOptions = { ...DEFAULT_DERIVATIVES_FLOW_OPTIONS, defaultView, showStopHuntMarkers: true };
    return (
      <GrafanaPanelFrame
        title={title}
        subtitle={subtitle}
        badge="DERIVATIVES FLOW & GEX PANEL"
        height={frameH}
        onBackToSummary={standalone ? () => setActiveNav('DASHBOARD') : undefined}
      >
        {({ width, height }) => (
          <DerivativesFlowPanel
            {...buildGrafanaPanelProps<DerivativesFlowPanelOptions>({
              id: 5,
              title,
              width,
              height,
              options: opts,
              customMeta: derivativesCustomMeta,
              eventBus: eventBusRef.current,
              renderCounter: state.renderSeq,
            })}
          />
        )}
      </GrafanaPanelFrame>
    );
  };

  return (
    <div style={{ display: 'flex', minHeight: '100vh', background: '#F3F5F8', color: '#0F172A' }}>
      <GlobalExecutionPortalHost />

      {/* Left Collapsible Institutional Sidebar — Landing Overview on TOP above Dashboard, then all separated model modes */}
      <aside
        data-testid="eigendesk-sidebar"
        className="ed-sidebar-desktop"
        style={{
          width: sidebarCollapsed ? 68 : 246,
          flexShrink: 0,
          background: '#FFFFFF',
          borderRight: '1px solid #E5E7EB',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          padding: sidebarCollapsed ? '14px 8px' : '14px 12px',
          transition: 'width 180ms ease',
          position: 'sticky',
          top: 0,
          height: '100vh',
          overflowY: 'auto',
        }}
      >
        <div>
          <div style={{ padding: '2px 4px 14px', cursor: 'pointer' }} onClick={() => setActiveNav('LANDING')}>
            <EigenDeskBrandLogo compact={sidebarCollapsed} />
          </div>

          <nav aria-label="Quantitative Models Navigation" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
            {SIDEBAR_SECTIONS.map((sec) => (
              <div key={sec.title} style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                {!sidebarCollapsed && (
                  <div
                    className="mono"
                    style={{
                      fontSize: 9.5,
                      fontWeight: 700,
                      letterSpacing: '0.07em',
                      color: '#94A3B8',
                      padding: '2px 8px 3px',
                    }}
                  >
                    {sec.title}
                  </div>
                )}
                {sec.items.map((item) => {
                  const active = activeNav === item.id;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      data-testid={`nav-${item.id}`}
                      title={item.label}
                      onClick={() => setActiveNav(item.id)}
                      style={{
                        display: 'flex',
                        alignItems: 'center',
                        gap: 8,
                        padding: sidebarCollapsed ? '7px 8px' : '7px 9px',
                        borderRadius: 7,
                        border: active ? '1px solid #CBD5E1' : '1px solid transparent',
                        background: active ? '#0F172A' : 'transparent',
                        color: active ? '#FFFFFF' : '#475569',
                        fontWeight: active ? 700 : 500,
                        fontSize: 12,
                        cursor: 'pointer',
                        textAlign: 'left',
                        justifyContent: sidebarCollapsed ? 'center' : 'flex-start',
                      }}
                    >
                      <span style={{ fontSize: 13, width: 17, textAlign: 'center', flexShrink: 0 }}>{item.icon}</span>
                      {!sidebarCollapsed && (
                        <span style={{ whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                          {item.label}
                        </span>
                      )}
                    </button>
                  );
                })}
              </div>
            ))}
          </nav>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 9, paddingTop: 12, marginTop: 12, borderTop: '1px solid #F1F5F9' }}>
          <button
            type="button"
            onClick={() => setSidebarCollapsed((c) => !c)}
            style={{
              background: 'transparent',
              border: 'none',
              color: '#475569',
              fontSize: 12,
              fontWeight: 600,
              cursor: 'pointer',
              textAlign: sidebarCollapsed ? 'center' : 'left',
              padding: '3px 6px',
            }}
          >
            {sidebarCollapsed ? '»' : '« Collapse Sidebar'}
          </button>

          {!sidebarCollapsed && (
            <div style={{ background: '#0F172A', color: '#FFFFFF', borderRadius: 7, padding: '8px 10px', fontSize: 11, lineHeight: 1.4 }}>
              <div style={{ fontWeight: 700 }}>{STUDENT_ATTRIBUTION.studentName}</div>
              <div className="mono" style={{ color: '#94A3B8', fontSize: 10 }}>
                {STUDENT_ATTRIBUTION.studentId} • Boğaziçi MIS 233
              </div>
            </div>
          )}
        </div>
      </aside>

      {/* Main Workspace Area */}
      <main style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', paddingBottom: 72 }}>
        {/* Mobile Quick Nav Bar */}
        <div
          className="ed-mobile-tabs"
          style={{
            display: 'none',
            background: '#FFFFFF',
            borderBottom: '1px solid #E5E7EB',
            padding: '10px 14px',
            alignItems: 'center',
            gap: 8,
            overflowX: 'auto',
          }}
        >
          <EigenDeskBrandLogo compact />
          {(
            [
              ['LANDING', 'Overview'],
              ['DASHBOARD', 'Summary'],
              ['MOD_MONTE_CARLO', 'Monte Carlo'],
              ['MOD_3D_MST', '3D MST'],
              ['MOD_3D_VOL', '3D Vol'],
              ['MOD_LOB_VPIN', 'LOB'],
              ['MOD_DERIV_QUAD', 'Derivatives'],
              ['NOTIFICATIONS', 'Alerts'],
            ] as Array<[NavMode, string]>
          ).map(([id, lbl]) => (
            <button
              key={id}
              type="button"
              onClick={() => setActiveNav(id)}
              style={{
                background: activeNav === id ? '#0F172A' : '#F1F5F9',
                color: activeNav === id ? '#FFFFFF' : '#334155',
                border: 'none',
                borderRadius: 6,
                padding: '5px 9px',
                fontSize: 11,
                fontWeight: 600,
                cursor: 'pointer',
                flexShrink: 0,
              }}
            >
              {lbl}
            </button>
          ))}
        </div>

        {/* Top Institutional Preset, Symbol & Live Stream Bar */}
        <header
          style={{
            background: '#FFFFFF',
            borderBottom: '1px solid #E5E7EB',
            padding: '10px 18px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 10,
            flexWrap: 'wrap',
          }}
        >
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap', position: 'relative' }}>
            <span style={{ fontSize: 12, color: '#64748B', fontWeight: 500 }}>Desk Preset</span>
            <button
              type="button"
              onClick={() => setShowPresetMenu((v) => !v)}
              style={{
                background: '#FFFFFF',
                border: '1px solid #D1D5DB',
                borderRadius: 6,
                padding: '4px 10px',
                fontSize: 12.5,
                fontWeight: 600,
                color: '#0F172A',
                cursor: 'pointer',
              }}
            >
              {preset.name} ▾
            </button>

            {showPresetMenu && (
              <div
                style={{
                  position: 'absolute',
                  top: 34,
                  left: 0,
                  zIndex: 50,
                  width: 280,
                  background: '#FFFFFF',
                  border: '1px solid #E5E7EB',
                  borderRadius: 9,
                  boxShadow: '0 14px 32px rgba(15, 23, 42, 0.14)',
                  padding: 8,
                }}
              >
                <div style={{ fontSize: 11, fontWeight: 700, color: '#64748B', padding: '4px 8px 6px' }}>
                  SELECT DESK PRESET
                </div>
                {PRESETS.map((pr) => (
                  <button
                    key={pr.id}
                    type="button"
                    onClick={() => {
                      setPreset(pr);
                      setSymbol(pr.symbol);
                      setShowPresetMenu(false);
                    }}
                    style={{
                      width: '100%',
                      textAlign: 'left',
                      background: pr.id === preset.id ? '#F1F5F9' : 'transparent',
                      border: 'none',
                      borderRadius: 6,
                      padding: '8px 9px',
                      cursor: 'pointer',
                      display: 'block',
                    }}
                  >
                    <div style={{ fontSize: 12.5, fontWeight: 700, color: '#0F172A' }}>{pr.name}</div>
                    <div style={{ fontSize: 11, color: '#64748B' }}>{pr.subtitle}</div>
                  </button>
                ))}
              </div>
            )}

            <button
              type="button"
              className="ed-chip"
              onClick={() => setActiveNav('GRAFANA_COCKPIT')}
            >
              ❖ All 5 Grafana Panels
            </button>
            <button
              type="button"
              className="ed-chip"
              onClick={() => setActiveNav('MOD_MONTE_CARLO')}
            >
              ∿ Monte Carlo
            </button>
            <button
              type="button"
              className="ed-chip"
              onClick={() => setActiveNav('MOD_3D_MST')}
            >
              ◎ 3D Mantegna MST
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <select
              aria-label="Active Symbol"
              value={symbol}
              onChange={(e) => setSymbol(e.target.value)}
              className="mono"
              style={{
                background: '#F8FAFC',
                border: '1px solid #D1D5DB',
                borderRadius: 6,
                padding: '4px 8px',
                fontSize: 12,
                fontWeight: 700,
                color: '#0F172A',
              }}
            >
              <option value="BTCUSDT">BTCUSDT</option>
              <option value="ETHUSDT">ETHUSDT</option>
              <option value="SOLUSDT">SOLUSDT</option>
              <option value="BNBUSDT">BNBUSDT</option>
            </select>

            <span
              className="mono"
              style={{
                display: 'inline-flex',
                alignItems: 'center',
                gap: 6,
                padding: '4px 9px',
                borderRadius: 6,
                background: state.wsConnected ? '#DCFCE7' : '#FEF3C7',
                color: state.wsConnected ? '#15803D' : '#92400E',
                fontSize: 10.5,
                fontWeight: 700,
              }}
            >
              <span
                style={{
                  width: 7,
                  height: 7,
                  borderRadius: '50%',
                  background: state.wsConnected ? '#16A34A' : '#D97706',
                }}
              />
              {state.wsConnected ? `LIVE SBE WS (${state.wsFrames})` : 'QUANT ENGINE LIVE'}
            </span>

            <button
              type="button"
              onClick={() => toggleGlobalExecution()}
              style={{
                background: '#0F172A',
                color: '#FFFFFF',
                border: 'none',
                borderRadius: 6,
                padding: '5px 11px',
                fontSize: 11.5,
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              ⚡ Execution AI
            </button>
          </div>
        </header>

        {/* Active View Content */}
        <div style={{ padding: 16 }}>
          {/* 1. LANDING OVERVIEW (Top Menu Item Above Dashboard) */}
          {activeNav === 'LANDING' && (
            <div style={{ maxWidth: 1180, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 22 }}>
              <div className="ed-card" style={{ padding: '34px 28px', background: '#FFFFFF' }}>
                <div className="ed-hero-grid">
                  <h1
                    style={{
                      margin: 0,
                      fontSize: 'clamp(30px, 4vw, 48px)',
                      lineHeight: 1.08,
                      fontWeight: 600,
                      letterSpacing: '-0.035em',
                      color: '#0F172A',
                    }}
                  >
                    Elevate Your Quantitative Trading with <span style={{ color: '#475569' }}>EigenDesk</span>
                  </h1>

                  <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
                    <p style={{ margin: 0, fontSize: 15, lineHeight: 1.6, color: '#475569' }}>
                      EigenDesk (QuantBosphorus) unifies full Grafana-grade 3D WebGL volatility surfaces (eSSVI &amp; Dupire),
                      3D Econophysics Mantegna MST networks, Heston/Merton Monte Carlo VaR/CVaR, Derivatives GEX/Hawkes flow,
                      real-time Whale alerts, and Gmail notifications in one cloud terminal.
                    </p>
                    <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                      <button
                        type="button"
                        data-testid="landing-open-terminal-btn"
                        onClick={() => setActiveNav('DASHBOARD')}
                        style={{
                          background: '#0F172A',
                          color: '#FFFFFF',
                          border: 'none',
                          borderRadius: 6,
                          padding: '10px 20px',
                          fontSize: 13,
                          fontWeight: 600,
                          cursor: 'pointer',
                        }}
                      >
                        Open Dashboard Summary
                      </button>
                      <button
                        type="button"
                        onClick={() => setActiveNav('GRAFANA_COCKPIT')}
                        style={{
                          background: '#FFFFFF',
                          color: '#0F172A',
                          border: '1px solid #CBD5E1',
                          borderRadius: 6,
                          padding: '10px 16px',
                          fontSize: 13,
                          fontWeight: 600,
                          cursor: 'pointer',
                        }}
                      >
                        Launch Full 5-Panel Grafana Cockpit
                      </button>
                    </div>
                  </div>
                </div>

                {/* Signature Emerald-to-Gold Duotone Market Banner */}
                <div
                  style={{
                    marginTop: 28,
                    borderRadius: 10,
                    background: 'linear-gradient(115deg, #064E3B 0%, #0F766E 36%, #3F6212 68%, #B45309 100%)',
                    padding: '22px 24px',
                    color: '#FFFFFF',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                    flexWrap: 'wrap',
                    gap: 14,
                  }}
                >
                  <div>
                    <div className="mono" style={{ fontSize: 10.5, letterSpacing: '0.08em', opacity: 0.85 }}>
                      LIVE BINARY SBE + WASM + SHAREDARRAYBUFFER TELEMETRY
                    </div>
                    <div className="mono" style={{ fontSize: 24, fontWeight: 700, marginTop: 4 }}>
                      {state.symbol} ${state.orderBook.midPrice.toLocaleString('en-US', { maximumFractionDigits: 2 })}
                    </div>
                  </div>
                  <div className="mono" style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }}>
                    <div>
                      <div style={{ fontSize: 10, opacity: 0.8 }}>eSSVI ATM IV</div>
                      <div style={{ fontSize: 17, fontWeight: 700 }}>
                        {((state.volSurface.essvi?.essviIvMatrix[1]?.[3] ?? 0.55) * 100).toFixed(1)}%
                      </div>
                    </div>
                    <div>
                      <div style={{ fontSize: 10, opacity: 0.8 }}>VaR 95%</div>
                      <div style={{ fontSize: 17, fontWeight: 700 }}>-{state.monteCarlo.var95Pct.toFixed(1)}%</div>
                    </div>
                    <div>
                      <div style={{ fontSize: 10, opacity: 0.8 }}>VPIN</div>
                      <div style={{ fontSize: 17, fontWeight: 700 }}>{(state.ai.vpin * 100).toFixed(1)}%</div>
                    </div>
                    <div>
                      <div style={{ fontSize: 10, opacity: 0.8 }}>ZERO-GAMMA</div>
                      <div style={{ fontSize: 17, fontWeight: 700 }}>
                        ${Math.round(state.derivatives.gex.zeroGammaLevel ?? state.orderBook.midPrice)}
                      </div>
                    </div>
                  </div>
                </div>
              </div>

              <div className="ed-feature-grid">
                <div className="ed-card" style={{ padding: 20 }}>
                  <h2 style={{ margin: '0 0 8px', fontSize: 19, fontWeight: 600 }}>Accurate and Fast</h2>
                  <p style={{ margin: '0 0 14px', fontSize: 13.5, color: '#475569', lineHeight: 1.55 }}>
                    Every Grafana panel executes full institutional mathematics natively: WASM eSSVI calibration, analytical Dupire local vol,
                    Mantegna 3D MST econophysics, Heston/Merton Monte Carlo, Hawkes intensity, and Hayashi-Yoshida lead-lag.
                  </p>
                  <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
                    <button type="button" className="ed-chip" onClick={() => setActiveNav('MOD_MONTE_CARLO')}>
                      Open Monte Carlo →
                    </button>
                    <button type="button" className="ed-chip" onClick={() => setActiveNav('MOD_3D_MST')}>
                      Open 3D Mantegna MST →
                    </button>
                    <button type="button" className="ed-chip" onClick={() => setActiveNav('MOD_3D_VOL')}>
                      Open 3D eSSVI &amp; Dupire →
                    </button>
                  </div>
                </div>

                <div className="ed-card" style={{ padding: 20 }}>
                  <h2 style={{ margin: '0 0 8px', fontSize: 19, fontWeight: 600 }}>Active Cloud Backend Modules</h2>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                    {(catalog.length > 0
                      ? catalog.slice(0, 5)
                      : [
                          { id: '1', name: 'Binary SBE + MessagePack Relay', protocol: 'worker_threads + SharedArrayBuffer', status: 'ACTIVE', file: '' },
                          { id: '2', name: 'WASM eSSVI + Analytical Dupire Local Vol', protocol: 'IEEE-754 f64 WASM 1.0', status: 'ACTIVE', file: '' },
                          { id: '3', name: 'Registered Gmail TLS SMTP & Whale Radar', protocol: 'smtp.gmail.com:465 + SVG Toast', status: 'ACTIVE', file: '' },
                        ]
                    ).map((eng) => (
                      <div
                        key={eng.id}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          padding: '6px 9px',
                          borderRadius: 6,
                          background: '#F8FAFC',
                          border: '1px solid #E5E7EB',
                          fontSize: 11.5,
                        }}
                      >
                        <span style={{ fontWeight: 600 }}>{eng.name}</span>
                        <span className="mono" style={{ background: '#DCFCE7', color: '#15803D', padding: '1px 6px', borderRadius: 4, fontSize: 9.5, fontWeight: 700 }}>
                          {eng.status}
                        </span>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* 2. DASHBOARD SUMMARY PAGE (Executive Summary KPIs + Clickable Model Launchpad Containers) */}
          {activeNav === 'DASHBOARD' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
              {/* Executive Market Summary KPI Strip */}
              <div className="ed-kpi-strip">
                {[
                  {
                    label: `${state.symbol} LIVE SPOT`,
                    value: `$${state.orderBook.midPrice.toLocaleString('en-US', { maximumFractionDigits: 2 })}`,
                    sub: `Spread ${state.orderBook.spreadBps.toFixed(2)} bps`,
                    color: '#0F172A',
                  },
                  {
                    label: 'eSSVI ATM IV / ARBS',
                    value: `${((state.volSurface.essvi?.essviIvMatrix[1]?.[3] ?? 0.55) * 100).toFixed(1)}%`,
                    sub: `${state.volSurface.arbitrageFlags.length} static arb flags`,
                    color: '#0284C7',
                  },
                  {
                    label: 'MONTE CARLO VaR 95%',
                    value: `-${state.monteCarlo.var95Pct.toFixed(1)}%`,
                    sub: `CVaR 99%: -${state.monteCarlo.cvar99Pct.toFixed(1)}%`,
                    color: '#DC2626',
                  },
                  {
                    label: 'RMT / MST REGIME',
                    value: state.topology.regime.split('_')[0],
                    sub: `AR ${(state.topology.absorptionRatio * 100).toFixed(1)}% • MST L̄=${state.topology.normalizedMstLength.toFixed(2)}`,
                    color: '#16A34A',
                  },
                  {
                    label: 'VPIN & SPOOFING AI',
                    value: `${(state.ai.vpin * 100).toFixed(0)}%`,
                    sub: `Iso s(x)=${state.ai.isolationAnomalyScore.toFixed(2)} • ${state.ai.anomalyType}`,
                    color: state.ai.vpin > 0.6 ? '#DC2626' : '#0F172A',
                  },
                  {
                    label: 'DERIBIT NET GEX',
                    value: formatUsdCompact(state.derivatives.gex.totalNetGexUsd),
                    sub: `0-GEX $${Math.round(state.derivatives.gex.zeroGammaLevel ?? state.orderBook.midPrice)}`,
                    color: state.derivatives.gex.totalNetGexUsd >= 0 ? '#15803D' : '#DC2626',
                  },
                ].map((kpi) => (
                  <div key={kpi.label} className="ed-card" style={{ padding: '11px 13px' }}>
                    <div className="mono" style={{ fontSize: 9.5, fontWeight: 700, color: '#64748B' }}>
                      {kpi.label}
                    </div>
                    <div className="mono" style={{ fontSize: 18, fontWeight: 800, color: kpi.color, marginTop: 3 }}>
                      {kpi.value}
                    </div>
                    <div className="mono" style={{ fontSize: 10, color: '#64748B', marginTop: 2 }}>
                      {kpi.sub}
                    </div>
                  </div>
                ))}
              </div>

              {/* Specialized Quantitative Models Launchpad Section */}
              <section className="ed-card" style={{ padding: 16 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 10, marginBottom: 14 }}>
                  <div>
                    <h2 style={{ margin: 0, fontSize: 16.5, fontWeight: 700 }}>
                      Quantitative Models &amp; Full Grafana Panel Hub
                    </h2>
                    <div style={{ fontSize: 12, color: '#64748B', marginTop: 2 }}>
                      Click any model container below (or select it from the left menu) to open the complete, un-simplified Grafana interface.
                    </div>
                  </div>

                  <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                    {(
                      [
                        ['ALL', `All Models (${modelLaunchCards.length})`],
                        ['SURFACES_3D', '3D Surfaces'],
                        ['MICRO_ECONO', 'Microstructure & MST'],
                        ['STOCHASTIC_AI', 'Monte Carlo & AI'],
                        ['DERIVATIVES', 'Derivatives & GEX'],
                      ] as Array<[ModelCategoryFilter, string]>
                    ).map(([cat, lbl]) => (
                      <button
                        key={cat}
                        type="button"
                        onClick={() => setModelFilter(cat)}
                        style={{
                          background: modelFilter === cat ? '#0F172A' : '#F1F5F9',
                          color: modelFilter === cat ? '#FFFFFF' : '#475569',
                          border: 'none',
                          borderRadius: 6,
                          padding: '5px 10px',
                          fontSize: 11.5,
                          fontWeight: 600,
                          cursor: 'pointer',
                        }}
                      >
                        {lbl}
                      </button>
                    ))}
                    <button
                      type="button"
                      onClick={() => setActiveNav('GRAFANA_COCKPIT')}
                      style={{
                        background: '#16A34A',
                        color: '#FFFFFF',
                        border: 'none',
                        borderRadius: 6,
                        padding: '5px 11px',
                        fontSize: 11.5,
                        fontWeight: 700,
                        cursor: 'pointer',
                      }}
                    >
                      ❖ Open Full 5-Panel Grafana Cockpit
                    </button>
                  </div>
                </div>

                <div className="ed-model-grid">
                  {filteredModels.map((card) => (
                    <button
                      key={card.nav}
                      type="button"
                      data-testid={`model-card-${card.nav}`}
                      className="ed-model-card"
                      onClick={() => setActiveNav(card.nav)}
                    >
                      <div>
                        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6, marginBottom: 6 }}>
                          <span
                            className="mono"
                            style={{
                              fontSize: 9.5,
                              fontWeight: 700,
                              color: card.accent,
                              background: `${card.accent}16`,
                              padding: '2px 7px',
                              borderRadius: 4,
                            }}
                          >
                            {card.domain}
                          </span>
                          <span className="mono" style={{ fontSize: 10, color: '#64748B', fontWeight: 600 }}>
                            Grafana View →
                          </span>
                        </div>
                        <div style={{ fontSize: 14, fontWeight: 700, color: '#0F172A', marginBottom: 4 }}>
                          {card.title}
                        </div>
                        <div style={{ fontSize: 11.5, color: '#64748B', lineHeight: 1.45 }}>
                          {card.desc}
                        </div>
                      </div>

                      <div
                        className="mono"
                        style={{
                          display: 'grid',
                          gridTemplateColumns: 'repeat(3, minmax(0, 1fr))',
                          gap: 6,
                          paddingTop: 8,
                          borderTop: '1px solid #F1F5F9',
                        }}
                      >
                        {card.metrics.map((m) => (
                          <div key={m.k}>
                            <div style={{ fontSize: 9, color: '#94A3B8' }}>{m.k}</div>
                            <div style={{ fontSize: 11.5, fontWeight: 700, color: '#0F172A' }}>{m.v}</div>
                          </div>
                        ))}
                      </div>
                    </button>
                  ))}
                </div>
              </section>

              {/* Executive Market Summary Row (Owari Editorial Tables + Live Curve + Flow Balances) */}
              <div className="ed-bento">
                <div className="ed-card" style={{ padding: 14 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                    <span style={{ fontSize: 13.5, fontWeight: 700 }}>Pricing Window Summary</span>
                    <button type="button" className="ed-chip" style={{ fontSize: 10.5 }} onClick={() => setActiveNav('MOD_LOB_VPIN')}>
                      Full LOB →
                    </button>
                  </div>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5 }} className="mono">
                    <thead>
                      <tr style={{ color: '#94A3B8', fontSize: 10, borderBottom: '1px solid #E5E7EB', textAlign: 'left' }}>
                        <th style={{ padding: '4px 2px' }}>TYPE</th>
                        <th style={{ padding: '4px 2px' }}>PRICE</th>
                        <th style={{ padding: '4px 2px' }}>SIZE</th>
                        <th style={{ padding: '4px 2px', textAlign: 'right' }}>NOTIONAL</th>
                      </tr>
                    </thead>
                    <tbody>
                      {pricingPreviewRows.map((row) => (
                        <tr key={row.id} style={{ borderBottom: '1px solid #F1F5F9' }}>
                          <td style={{ padding: '5px 2px' }}>
                            <span
                              style={{
                                background: row.type === 'BID' ? '#DCFCE7' : '#FEE2E2',
                                color: row.type === 'BID' ? '#15803D' : '#B91C1C',
                                padding: '2px 6px',
                                borderRadius: 4,
                                fontSize: 9.5,
                                fontWeight: 700,
                              }}
                            >
                              {row.type}
                            </span>
                          </td>
                          <td style={{ padding: '5px 2px', fontWeight: 700 }}>${row.price.toFixed(2)}</td>
                          <td style={{ padding: '5px 2px' }}>{row.size.toFixed(3)}</td>
                          <td style={{ padding: '5px 2px', textAlign: 'right' }}>{formatUsdCompact(row.notional)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                <div className="ed-card" style={{ padding: 14 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                    <span style={{ fontSize: 13.5, fontWeight: 700 }}>Spot &amp; Stoikov Micro-Price Pulse</span>
                    <button type="button" className="ed-chip" style={{ fontSize: 10.5 }} onClick={() => setActiveNav('MOD_3D_VOL')}>
                      3D eSSVI →
                    </button>
                  </div>
                  <InteractiveAreaLineChart
                    series={[
                      { id: 'mid', label: `${symbol} Spot Mid`, color: '#16A34A', values: state.priceSeries, fillArea: true },
                      { id: 'micro', label: 'Stoikov Micro-Price', color: '#0F172A', values: state.microSeries, dashed: true },
                    ]}
                    xLabels={state.timeLabels}
                    height={155}
                    decimals={1}
                  />
                </div>

                <div className="ed-card" style={{ padding: 14 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                    <span style={{ fontSize: 13.5, fontWeight: 700 }}>Arbitrage &amp; Flow Summary</span>
                    <button type="button" className="ed-chip" style={{ fontSize: 10.5 }} onClick={() => setActiveNav('MOD_DERIV_QUAD')}>
                      Derivatives →
                    </button>
                  </div>
                  <DivergingBalanceBars items={balanceItems} />
                  <div className="mono" style={{ marginTop: 10, paddingTop: 8, borderTop: '1px solid #F1F5F9', fontSize: 10.5, color: '#64748B', display: 'flex', justifyContent: 'space-between' }}>
                    <span>30D eSSVI Strikes: {arbitragePreviewRows.length}</span>
                    <span style={{ color: '#15803D', fontWeight: 700 }}>
                      min g(k)={(state.volSurface.essvi?.essviArbitrageReport.minDurrlemanG ?? 0.5).toFixed(2)}
                    </span>
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* 3. FULL 5-PANEL GRAFANA MULTI-SCREEN COCKPIT */}
          {activeNav === 'GRAFANA_COCKPIT' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div className="ed-cockpit-grid">
                {renderEigenDesk3D(
                  'IMPLIED_VOL_SURFACE',
                  'EigenDesk 3D Volatility Surface, eSSVI & Analytical Dupire Local Vol',
                  'Interactive Three.js WebGL Surface • 2D Smile Inspector • Durrleman g(k) Arbitrage Heatmap',
                  470,
                  false
                )}
                {renderLobPanel(470, false)}
                {renderTopologyPanel(
                  'SPLIT_VIEW',
                  '3D Econophysics Mantegna MST & Marchenko-Pastur RMT Matrix',
                  'Three.js 3D Minimum Spanning Tree Network • RMT Eigen-Denoised Correlation Heatmap',
                  470,
                  false
                )}
                {renderQuantLabPanel(
                  'MONTE_CARLO',
                  'QuantLab AI — Monte Carlo VaR/CVaR, Backtester & Chief Risk Officer',
                  'Heston / Merton / GBM Cones • Walk-Forward HRP Tearsheet • Cross-Panel Shock Bar',
                  470,
                  false
                )}
              </div>
              {renderDerivativesPanel(
                'SPLIT_QUAD',
                'Derivatives Flow Desk — Liquidation Heatmap, Hawkes λ(t), Deribit GEX & Hayashi-Yoshida Lead-Lag',
                'Full 4-Quadrant Derivatives Analytics Suite',
                540,
                false
              )}
            </div>
          )}

          {/* 4. DEDICATED FULL-DETAIL GRAFANA MODEL VIEWS (Separated Left-Sidebar Modes) */}
          {activeNav === 'MOD_3D_VOL' &&
            renderEigenDesk3D(
              'IMPLIED_VOL_SURFACE',
              '3D Implied Volatility Surface, eSSVI & Analytical Dupire Local Volatility',
              'Full Grafana Panel • WASM Gatheral-Jacquier eSSVI • Toggle Implied Vol / Dupire Local Vol / Crimson Arbitrage Heatmap • 2D Smile Drawer'
            )}
          {activeNav === 'MOD_3D_YIELD' &&
            renderEigenDesk3D(
              'YIELD_CURVE_SURFACE',
              '3D Sovereign Yield Curve Term-Structure Evolution',
              'Full Grafana Panel • Nelson-Siegel 3D Surface • Live 2s10s & 3m10y Spread Inversion Detector'
            )}
          {activeNav === 'MOD_3D_GREEKS' &&
            renderEigenDesk3D(
              'GREEKS_RISK_LANDSCAPE',
              '3D Portfolio Greeks & PnL Risk Landscape (Spot × Vol Shocks)',
              'Full Grafana Panel • Institutional Multi-Leg Book PnL %, Gamma & Vega 3D Manifold'
            )}
          {activeNav === 'MOD_3D_CANYON' &&
            renderEigenDesk3D(
              'LOB_LIQUIDITY_CANYON',
              '3D Spatiotemporal Limit Order Book Liquidity Canyon',
              'Full Grafana Panel • Bid/Ask Depth Walls across Basis-Point Offsets & Time Slices'
            )}

          {activeNav === 'MOD_LOB_VPIN' && renderLobPanel(640, true)}

          {activeNav === 'MOD_3D_MST' &&
            renderTopologyPanel(
              '3D_MST_NETWORK',
              '3D Econophysics Mantegna Minimum Spanning Tree (MST) Network',
              'Full Grafana Panel • Interactive Three.js 3D Force-Directed Asset Network • Absorption Ratio (AR), MP λ₁/λ₊ & Crisis Contagion Mode'
            )}
          {activeNav === 'MOD_2D_RMT' &&
            renderTopologyPanel(
              '2D_RMT_HEATMAP',
              '2D Marchenko-Pastur Random Matrix Theory (RMT) Correlation Matrix',
              'Full Grafana Panel • RMT Eigen-Clipped vs Raw Sample Correlation • Interactive ρ & Mantegna Distance Inspector'
            )}
          {activeNav === 'MOD_TOPO_SPLIT' &&
            renderTopologyPanel(
              'SPLIT_VIEW',
              'Econophysics Topology Split View (3D Mantegna MST + 2D RMT Heatmap)',
              'Full Grafana Panel • Synchronized 3D MST Network & Marchenko-Pastur Denoised Matrix'
            )}

          {activeNav === 'MOD_MONTE_CARLO' &&
            renderQuantLabPanel(
              'MONTE_CARLO',
              'Stochastic Monte Carlo VaR / CVaR Engine (Heston, Merton Jump & GBM)',
              'Full Grafana Panel • Off-Main-Thread Simulation • P5–P95 Fan Cone • Interactive Crosshair • Terminal VaR Tail Histogram • Cross-Panel Shock Bar'
            )}
          {activeNav === 'MOD_BACKTEST_HRP' &&
            renderQuantLabPanel(
              'BACKTEST_HRP',
              'Walk-Forward Strategy Backtester & Lopez de Prado HRP Portfolio',
              'Full Grafana Panel • 4-Strategy Equity Curves • Hierarchical Risk Parity Weight Bars • Institutional Sharpe/Sortino/MaxDD Tearsheet'
            )}
          {activeNav === 'MOD_RISK_OFFICER' &&
            renderQuantLabPanel(
              'AI_RISK_OFFICER',
              'Quantitative AI Chief Risk Officer Briefing & Stress Shock Desk',
              'Full Grafana Panel • Live Cross-Panel Risk Score, 4-Section Institutional Risk Memo & Desk Action Plan'
            )}

          {activeNav === 'MOD_DERIV_QUAD' &&
            renderDerivativesPanel(
              'SPLIT_QUAD',
              'Derivatives Flow Quad Desk (Liquidation Heatmap, Hawkes, GEX & Lead-Lag)',
              'Full Grafana Panel • 4 Real-Time Derivatives Microstructure Engines Synchronized on Exchange Event Timestamp (E)'
            )}
          {activeNav === 'MOD_LIQ_HEATMAP' &&
            renderDerivativesPanel(
              'LIQ_HEATMAP',
              '2D Liquidation & Funding Rate Stop-Hunt Heatmap',
              'Full Grafana Panel • High-DPI Canvas Heatmap • Leveraged Long/Short Liquidation Clusters • Spot Depth Walls • Stop-Hunt Setups'
            )}
          {activeNav === 'MOD_HAWKES' &&
            renderDerivativesPanel(
              'HAWKES_CASCADE',
              'Multivariate Hawkes λ(t) Self-Exciting Intensity & Cascade Classifier',
              'Full Grafana Panel • Real-Time λ(t) Rate • Spectral Radius ρ(N) • 2×2 Buy/Sell Branching Matrix • Organic vs Algorithmic Cascade Probability'
            )}
          {activeNav === 'MOD_DERIBIT_GEX' &&
            renderDerivativesPanel(
              'DERIBIT_GEX',
              'Deribit Gamma Exposure (GEX) & Zero-Gamma Flip Calculator',
              'Full Grafana Panel • Net Market-Maker Gamma per Strike • Zero-Gamma Flip Marker • Call/Put Walls • Taker-Flow Positioning Toggle'
            )}
          {activeNav === 'MOD_LEAD_LAG' &&
            renderDerivativesPanel(
              'LEAD_LAG_HY',
              'Cross-Exchange Hayashi-Yoshida Lead-Lag Matrix (-100ms to +100ms)',
              'Full Grafana Panel • Asynchronous Tick Covariance Curves • 3×3 Antisymmetric Millisecond Lag Matrix across Binance Spot, Futures & Deribit'
            )}

          {/* 5. NOTIFICATIONS (Gmail + Whale Radar Console) */}
          {activeNav === 'NOTIFICATIONS' && (
            <div className="ed-feature-grid">
              <div className="ed-card" style={{ padding: 18 }}>
                <h2 style={{ margin: '0 0 6px', fontSize: 16, fontWeight: 700 }}>
                  ✉ Registered Gmail Market Action Notifications
                </h2>
                <p style={{ margin: '0 0 14px', fontSize: 12.5, color: '#64748B' }}>
                  Emails are dispatched automatically via our Render Node.js TLS SMTP server when necessary market actions trigger.
                </p>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                  <input
                    type="email"
                    placeholder="your.account@gmail.com"
                    value={notifEmailInput}
                    onChange={(e) => setNotifEmailInput(e.target.value)}
                    style={{ padding: '8px 10px', borderRadius: 6, border: '1px solid #CBD5E1', fontSize: 13 }}
                  />
                  <input
                    type="password"
                    placeholder="Optional 16-char Google App Password (session memory only)"
                    value={notifPassInput}
                    onChange={(e) => setNotifPassInput(e.target.value)}
                    style={{ padding: '8px 10px', borderRadius: 6, border: '1px solid #CBD5E1', fontSize: 13 }}
                  />
                  <div style={{ display: 'flex', gap: 8 }}>
                    <button
                      type="button"
                      onClick={() => void handleInlineGmailSave(false)}
                      style={{ background: '#0F172A', color: '#FFFFFF', border: 'none', borderRadius: 6, padding: '8px 14px', fontSize: 12.5, fontWeight: 600, cursor: 'pointer' }}
                    >
                      Register Gmail
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleInlineGmailSave(true)}
                      style={{ background: '#16A34A', color: '#FFFFFF', border: 'none', borderRadius: 6, padding: '8px 14px', fontSize: 12.5, fontWeight: 600, cursor: 'pointer' }}
                    >
                      Send Test Email
                    </button>
                  </div>
                  {notifStatus && (
                    <div style={{ fontSize: 12, padding: '8px 10px', borderRadius: 6, background: '#F0FDF4', color: '#166534', border: '1px solid #BBF7D0' }}>
                      {notifStatus}
                    </div>
                  )}
                  <div style={{ fontSize: 11.5, color: '#64748B' }}>
                    Active Recipient: <strong>{gmailCfg.recipientEmail || 'Not registered yet'}</strong> • Sent/Queued: {gmailHistory.length}
                  </div>
                </div>
              </div>

              <div className="ed-card" style={{ padding: 18 }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <WhaleSvgIcon color="#0F172A" size={22} testId="notif-whale-icon" />
                    <h2 style={{ margin: 0, fontSize: 16, fontWeight: 700 }}>Live Whale Transaction Tape</h2>
                  </div>
                  <button
                    type="button"
                    onClick={() =>
                      ingestCandidateWhaleTrade({
                        symbol,
                        side: Math.random() > 0.5 ? 'BUY' : 'SELL',
                        price: state.orderBook.midPrice,
                        size: 360_000 / Math.max(1, state.orderBook.midPrice),
                        venue: 'Binance Spot (Whale Demo)',
                        isSimulated: true,
                        bypassSimThrottle: true,
                      })
                    }
                    style={{ background: '#0F172A', color: '#FFFFFF', border: 'none', borderRadius: 6, padding: '6px 11px', fontSize: 11.5, fontWeight: 600, cursor: 'pointer' }}
                  >
                    Trigger Whale Alert
                  </button>
                </div>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 320, overflowY: 'auto' }}>
                  {whaleHistory.length === 0 ? (
                    <div style={{ fontSize: 12.5, color: '#64748B' }}>
                      Monitoring for high-capital whale transactions above {formatUsdCompact(getWhaleAlertConfig().minNotionalUsd)}...
                    </div>
                  ) : (
                    whaleHistory.slice(0, 10).map((w) => (
                      <div
                        key={w.id}
                        style={{
                          display: 'flex',
                          justifyContent: 'space-between',
                          alignItems: 'center',
                          padding: '8px 10px',
                          borderRadius: 7,
                          background: '#F8FAFC',
                          border: '1px solid #E5E7EB',
                        }}
                      >
                        <div>
                          <span style={{ fontWeight: 700, fontSize: 12, color: w.side === 'BUY' ? '#15803D' : '#DC2626' }}>
                            {w.tier.replace('_', ' ')} {w.side} • {w.symbol}
                          </span>
                          <div className="mono" style={{ fontSize: 11, color: '#64748B' }}>
                            {w.size.toFixed(2)} @ ${w.price.toFixed(1)} • Impact {w.estimatedImpactBps.toFixed(1)} bps
                          </div>
                        </div>
                        <span className="mono" style={{ fontWeight: 800, fontSize: 13 }}>
                          {formatUsdCompact(w.notionalUsd)}
                        </span>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </main>
    </div>
  );
};
