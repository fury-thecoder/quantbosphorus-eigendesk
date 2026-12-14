import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  allocateEigenDeskSharedMemory,
  analyzeMarketTopology,
  analyzeOrderBookSnapshot,
  computeHRPWeights,
  CorrelationTopologyResult,
  decodeBinanceSbeFrame,
  decodeQuantMsgpack,
  DEFAULT_SHOCK_STATE,
  DerivativesFlowSnapshot,
  DerivativesFlowSuite,
  evaluateMarketStateForEmailAction,
  formatUsdCompact,
  getEmailNotificationHistory,
  getGmailAlertConfig,
  getWhaleAlertConfig,
  getWhaleAlertHistory,
  getZeroCopyEssviSurfaceViews,
  GlobalExecutionPortalHost,
  ingestCandidateWhaleTrade,
  isBinanceSbeBuffer,
  isGlobalExecutionActive,
  MarketEmailNotificationRecord,
  MarketUniverse,
  MicrostructureAiResult,
  MonteCarloResult,
  OnlineIsolationForest,
  OrderBookSnapshot,
  QuantMarketSimulator,
  RegimePreset,
  runMonteCarloSimulation,
  sendTestGmailNotification,
  setSessionSmtpAppPassword,
  STUDENT_ATTRIBUTION,
  subscribeGlobalExecution,
  subscribeGmailAlerts,
  subscribeWhaleAlerts,
  toggleGlobalExecution,
  updateGlobalMarketContext,
  updateGmailAlertConfig,
  VolatilitySurfaceData,
  WhaleSvgIcon,
  WhaleTransactionAlert,
  writeEssviDupireToSharedMemory,
} from '@quantbosphorus/quant-core';
import { ThreeSurfaceViewport } from '../../plugins/utkansalkim-eigendesk3d-panel/src/components/ThreeSurfaceViewport';
import { VolShaderOverlayMode } from '../../plugins/utkansalkim-eigendesk3d-panel/src/types';
import {
  DarkRmtTopologyMap,
  DivergingBalanceBars,
  EigenDeskBrandLogo,
  GroupedHorizontalPositionBars,
  InteractiveAreaLineChart,
} from './OwariCharts';

type NavTab =
  | 'DASHBOARD'
  | 'SURFACE_3D'
  | 'PRICING_LOB'
  | 'ARBITRAGE'
  | 'DERIVATIVES'
  | 'TOPOLOGY_RISK'
  | 'NOTIFICATIONS'
  | 'LANDING';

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

interface BackendEngineInfo {
  id: string;
  name: string;
  file: string;
  protocol: string;
  status: string;
}

interface LiveQuantState {
  symbol: string;
  orderBook: OrderBookSnapshot;
  ai: MicrostructureAiResult;
  volSurface: VolatilitySurfaceData;
  topology: CorrelationTopologyResult;
  derivatives: DerivativesFlowSnapshot;
  monteCarlo: MonteCarloResult;
  priceSeries: number[];
  microSeries: number[];
  timeLabels: string[];
  wsConnected: boolean;
  wsFrames: number;
}

function fmtSigned(v: number, digits = 2, suffix = ''): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(digits)}${suffix}`;
}

function createInitialState(symbol: string, universe: MarketUniverse, regime: RegimePreset): LiveQuantState {
  const sim = new QuantMarketSimulator(universe, 2024502090);
  const forest = new OnlineIsolationForest();
  const suite = new DerivativesFlowSuite(symbol, 2024502090);
  const now = Date.now();
  const priceSeries: number[] = [];
  const microSeries: number[] = [];
  const timeLabels: string[] = [];

  let prevLob: OrderBookSnapshot | null = null;
  let lob = sim.generateOrderBook(symbol, 16, regime, DEFAULT_SHOCK_STATE);
  let ai = analyzeOrderBookSnapshot(lob, null, forest);
  for (let i = 0; i < 18; i++) {
    sim.step(regime, DEFAULT_SHOCK_STATE);
    lob = sim.generateOrderBook(symbol, 16, regime, DEFAULT_SHOCK_STATE);
    ai = analyzeOrderBookSnapshot(lob, prevLob, forest);
    prevLob = lob;
    priceSeries.push(lob.midPrice);
    microSeries.push(ai.microPrice);
    const d = new Date(now - (18 - i) * 1500);
    timeLabels.push(`${String(d.getMinutes()).padStart(2, '0')}:${String(d.getSeconds()).padStart(2, '0')}`);
    suite.stepSynthetic({
      nowE: now - (18 - i) * 500,
      regime,
      shock: DEFAULT_SHOCK_STATE,
      targetSpot: lob.midPrice,
      atmVol: 0.56,
    });
  }

  const volSurface = sim.generateVolatilitySurface(symbol, regime, DEFAULT_SHOCK_STATE);
  const ma = sim.getMultiAssetState(DEFAULT_SHOCK_STATE);
  const topology = analyzeMarketTopology({
    ...ma,
    universe,
    timestamp: now,
    feedStatus: 'DETERMINISTIC_QUANT_SIMULATOR',
  });
  const hrp = computeHRPWeights(
    topology.denoisedCorrelation,
    topology.nodes.map((n) => n.volatility)
  );
  topology.nodes.forEach((n, idx) => {
    n.hrpWeight = hrp[idx] ?? n.hrpWeight;
  });

  const derivatives = suite.computeSnapshot(now, ai.isolationAnomalyScore, lob.midPrice, ai.vpin);
  const monteCarlo = runMonteCarloSimulation({
    model: 'HESTON',
    spotPrice: lob.midPrice,
    driftAnnual: 0.06,
    volatilityAnnual: Math.max(0.25, volSurface.rawIvMatrix[1]?.[3] || 0.55),
    horizonDays: 30,
    steps: 20,
    numPaths: 300,
    seed: 2024502090,
  });

  return {
    symbol,
    orderBook: lob,
    ai,
    volSurface,
    topology,
    derivatives,
    monteCarlo,
    priceSeries,
    microSeries,
    timeLabels,
    wsConnected: false,
    wsFrames: 0,
  };
}

export const EigenDeskWebApp: React.FC = () => {
  const [activeNav, setActiveNav] = useState<NavTab>('DASHBOARD');
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [preset, setPreset] = useState<PresetOption>(PRESETS[0]);
  const [showPresetMenu, setShowPresetMenu] = useState(false);
  const [symbol, setSymbol] = useState<string>('BTCUSDT');
  const [activeChips, setActiveChips] = useState<string[]>([
    'Pricing Window',
    'Arbitrage Spreads',
    '3D & Topology Map',
    'Flow Balances',
  ]);
  const [venueFilters, setVenueFilters] = useState<string[]>(['Binance Spot', 'Futures Perp', 'Deribit Opt']);
  const [curveTab, setCurveTab] = useState<'SPOT' | 'ESSVI_DUPIRE' | 'HAWKES'>('SPOT');
  const [darkMapTab, setDarkMapTab] = useState<'SURFACE_3D' | 'TOPOLOGY_MST'>('SURFACE_3D');
  const [volShaderMode, setVolShaderMode] = useState<VolShaderOverlayMode>('IMPLIED_VOL');
  const [globalExecPaused, setGlobalExecPaused] = useState<boolean>(isGlobalExecutionActive);
  const [catalog, setCatalog] = useState<BackendEngineInfo[]>([]);

  const [whaleHistory, setWhaleHistory] = useState<WhaleTransactionAlert[]>(() => getWhaleAlertHistory());
  const [gmailHistory, setGmailHistory] = useState<MarketEmailNotificationRecord[]>(() =>
    getEmailNotificationHistory()
  );
  const [gmailCfg, setGmailCfg] = useState(() => getGmailAlertConfig());
  const [notifEmailInput, setNotifEmailInput] = useState(() => getGmailAlertConfig().recipientEmail);
  const [notifPassInput, setNotifPassInput] = useState('');
  const [notifStatus, setNotifStatus] = useState('');

  const simRef = useRef<QuantMarketSimulator | null>(null);
  const forestRef = useRef<OnlineIsolationForest | null>(null);
  const suiteRef = useRef<DerivativesFlowSuite | null>(null);
  const prevLobRef = useRef<OrderBookSnapshot | null>(null);
  const sabRef = useRef(allocateEigenDeskSharedMemory());
  const stepSeqRef = useRef(0);
  const liveSpotRef = useRef<Record<string, number>>({});
  const liveBookRef = useRef<OrderBookSnapshot | null>(null);
  const wsFramesRef = useRef(0);
  const wsConnectedRef = useRef(false);

  const [state, setState] = useState<LiveQuantState>(() =>
    createInitialState('BTCUSDT', 'CRYPTO_MAJORS', 'CALM_EQUILIBRIUM')
  );

  // Sync relayBaseUrl to current origin so Gmail notifications hit the live Render server seamlessly
  useEffect(() => {
    if (
      typeof window !== 'undefined' &&
      window.location?.origin &&
      window.location.origin.startsWith('http')
    ) {
      updateGmailAlertConfig({ relayBaseUrl: window.location.origin });
    }
  }, []);

  // Load backend engine catalog from server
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
    const u1 = subscribeGlobalExecution((st) => setGlobalExecPaused(st.active));
    const u2 = subscribeWhaleAlerts((snap) => setWhaleHistory(snap.history));
    const u3 = subscribeGmailAlerts((snap) => {
      setGmailCfg(snap.config);
      setGmailHistory(snap.history);
    });
    return () => {
      u1();
      u2();
      u3();
    };
  }, []);

  // Connect to our Binary SBE + MessagePack WebSocket backend on the same origin (/ws)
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
            const mid = (dec.bids[0].price + dec.asks[0].price) * 0.5;
            const spreadBps = ((dec.asks[0].price - dec.bids[0].price) / Math.max(1e-6, mid)) * 10000;
            liveSpotRef.current[dec.symbol] = mid;
            liveBookRef.current = {
              symbol: dec.symbol,
              timestamp: dec.exchangeTimestampE,
              bids: dec.bids,
              asks: dec.asks,
              midPrice: mid,
              spreadBps,
              recentTrades: liveBookRef.current?.recentTrades || [],
              feedStatus: 'LIVE_BINANCE_DERIBIT_WS',
            };
          }
          return;
        }
        try {
          const msg = decodeQuantMsgpack<{
            t: 'TR' | 'FT' | 'LQ' | 'MK' | 'FM';
            E: number;
            s?: string;
            p?: number | Record<string, number>;
            q?: number;
            m?: boolean;
            side?: 'LONG_LIQ' | 'SHORT_LIQ';
          }>(buf);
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

  // Continuous low-latency quantitative tick engine (pauses automatically when Global Execution AI is ON)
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
      for (const [k, px] of Object.entries(liveSpotRef.current)) {
        sim.applyLivePrice(k, px);
      }
      sim.step(preset.regime, DEFAULT_SHOCK_STATE);
      const now = Date.now();
      const useLiveLob =
        wsConnectedRef.current &&
        liveBookRef.current &&
        liveBookRef.current.symbol === symbol &&
        preset.regime === 'CALM_EQUILIBRIUM';
      const lob = useLiveLob
        ? liveBookRef.current!
        : sim.generateOrderBook(
            symbol,
            16,
            preset.regime,
            DEFAULT_SHOCK_STATE,
            wsConnectedRef.current ? 'LIVE_BINANCE_DERIBIT_WS' : 'DETERMINISTIC_QUANT_SIMULATOR'
          );
      const ai = analyzeOrderBookSnapshot(lob, prevLobRef.current, forest);
      prevLobRef.current = lob;

      const volSurface = sim.generateVolatilitySurface(
        symbol,
        preset.regime,
        DEFAULT_SHOCK_STATE,
        wsConnectedRef.current ? 'LIVE_BINANCE_DERIBIT_WS' : 'DETERMINISTIC_QUANT_SIMULATOR'
      );
      if (volSurface.essvi) {
        try {
          writeEssviDupireToSharedMemory(sabRef.current, volSurface.essvi);
        } catch {
          // ignore
        }
      }

      const ma = sim.getMultiAssetState(DEFAULT_SHOCK_STATE);
      const topology = analyzeMarketTopology({
        ...ma,
        universe: preset.universe,
        timestamp: now,
        feedStatus: wsConnectedRef.current ? 'LIVE_BINANCE_DERIBIT_WS' : 'DETERMINISTIC_QUANT_SIMULATOR',
      });
      const hrp = computeHRPWeights(
        topology.denoisedCorrelation,
        topology.nodes.map((n) => n.volatility)
      );
      topology.nodes.forEach((n, idx) => {
        n.hrpWeight = hrp[idx] ?? n.hrpWeight;
      });

      suite.stepSynthetic({
        nowE: now,
        regime: preset.regime,
        shock: DEFAULT_SHOCK_STATE,
        targetSpot: lob.midPrice,
        atmVol: Math.max(0.25, volSurface.rawIvMatrix[1]?.[3] || 0.55),
      });
      const derivatives = suite.computeSnapshot(now, ai.isolationAnomalyScore, lob.midPrice, ai.vpin);

      // Periodic simulated whale print when WS isn't emitting whale fills
      if (!wsConnectedRef.current && stepSeqRef.current % 10 === 0) {
        const wSide: 'BUY' | 'SELL' =
          preset.regime === 'FLASH_CRASH' ? 'SELL' : stepSeqRef.current % 20 === 0 ? 'BUY' : 'SELL';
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
          stepSeqRef.current % 8 === 0
            ? runMonteCarloSimulation({
                model: 'HESTON',
                spotPrice: lob.midPrice,
                driftAnnual: 0.06,
                volatilityAnnual: Math.max(0.25, volSurface.rawIvMatrix[1]?.[3] || 0.55),
                horizonDays: 30,
                steps: 20,
                numPaths: 250,
                seed: 2024502090 + stepSeqRef.current,
              })
            : prev.monteCarlo;
        return {
          symbol,
          orderBook: lob,
          ai,
          volSurface,
          topology,
          derivatives,
          monteCarlo,
          priceSeries: [...prev.priceSeries.slice(-23), lob.midPrice],
          microSeries: [...prev.microSeries.slice(-23), ai.microPrice],
          timeLabels: [...prev.timeLabels.slice(-23), lbl],
          wsConnected: wsConnectedRef.current,
          wsFrames: wsFramesRef.current,
        };
      });
    }, 1100);

    return () => clearInterval(timer);
  }, [symbol, preset]);

  const zeroCopyViews = useMemo(() => {
    if (state.volSurface.essvi) {
      try {
        writeEssviDupireToSharedMemory(sabRef.current, state.volSurface.essvi);
        return getZeroCopyEssviSurfaceViews(sabRef.current);
      } catch {
        return undefined;
      }
    }
    return undefined;
  }, [state.volSurface]);

  // Pricing Window rows styled directly after frame 00:05 (BID green / OFR red / WHL gray pills)
  const pricingRows = useMemo(() => {
    const bids = state.orderBook.bids.slice(0, 4).map((b, i) => ({
      id: `b-${i}`,
      type: 'BID' as const,
      venue: i === 0 ? 'Binance Spot' : 'Deribit Perp',
      price: b.price,
      size: b.size,
      notional: b.price * b.size,
      bps: -((state.orderBook.midPrice - b.price) / Math.max(1e-6, state.orderBook.midPrice)) * 10000,
    }));
    const asks = state.orderBook.asks.slice(0, 4).map((a, i) => ({
      id: `a-${i}`,
      type: 'OFR' as const,
      venue: i === 0 ? 'Binance Spot' : 'Futures L2',
      price: a.price,
      size: a.size,
      notional: a.price * a.size,
      bps: ((a.price - state.orderBook.midPrice) / Math.max(1e-6, state.orderBook.midPrice)) * 10000,
    }));
    const whales = whaleHistory.slice(0, 2).map((w) => ({
      id: w.id,
      type: 'WHL' as const,
      venue: w.venue,
      price: w.price,
      size: w.size,
      notional: w.notionalUsd,
      bps: w.side === 'BUY' ? w.estimatedImpactBps : -w.estimatedImpactBps,
    }));
    return [...whales, ...bids, ...asks];
  }, [state.orderBook, whaleHistory]);

  // Arbitrage & Spreads rows styled after frames 00:01 & 00:05
  const arbitrageRows = useMemo(() => {
    const vol = state.volSurface;
    const midRowIdx = Math.min(1, vol.rawIvMatrix.length - 1);
    return vol.moneynessGrid.slice(0, 6).map((m, cIdx) => {
      const mkt = (vol.rawIvMatrix[midRowIdx]?.[cIdx] ?? 0.55) * 100;
      const fit = (vol.essvi?.essviIvMatrix[midRowIdx]?.[cIdx] ?? vol.sviIvMatrix[midRowIdx]?.[cIdx] ?? 0.55) * 100;
      const diff = mkt - fit;
      const gVal = vol.durrlemanGMatrix?.[midRowIdx]?.[cIdx] ?? 0.85;
      return {
        code: `${Math.round(m * 100)}%K`,
        iv: mkt,
        diff,
        gVal,
        violated: gVal < 0,
      };
    });
  }, [state.volSurface]);

  const rawPctMatrix = useMemo(
    () => state.volSurface.rawIvMatrix.map((row) => row.map((v) => v * 100)),
    [state.volSurface]
  );
  const sviPctMatrix = useMemo(
    () => (state.volSurface.essvi?.essviIvMatrix ?? state.volSurface.sviIvMatrix).map((row) => row.map((v) => v * 100)),
    [state.volSurface]
  );

  const renderBadge = (type: 'BID' | 'OFR' | 'WHL') => {
    const styles: Record<'BID' | 'OFR' | 'WHL', React.CSSProperties> = {
      BID: { background: '#DCFCE7', color: '#15803D' },
      OFR: { background: '#FEE2E2', color: '#B91C1C' },
      WHL: { background: '#FEF3C7', color: '#B45309' },
    };
    return (
      <span
        className="mono"
        style={{
          ...styles[type],
          padding: '2px 7px',
          borderRadius: 4,
          fontSize: 10,
          fontWeight: 700,
          display: 'inline-block',
        }}
      >
        {type}
      </span>
    );
  };

  // ============================================================================
  // Editorial Landing View (Frames 00:00-00:02 & 00:10-00:16)
  // ============================================================================
  if (activeNav === 'LANDING') {
    return (
      <div style={{ minHeight: '100vh', background: '#FFFFFF', color: '#0F172A' }}>
        <GlobalExecutionPortalHost />
        {/* Clean White Editorial Navbar */}
        <header
          style={{
            position: 'sticky',
            top: 0,
            zIndex: 40,
            background: 'rgba(255,255,255,0.95)',
            backdropFilter: 'blur(8px)',
            borderBottom: '1px solid #E5E7EB',
            padding: '14px 28px',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 16,
            flexWrap: 'wrap',
          }}
        >
          <EigenDeskBrandLogo />
          <nav style={{ display: 'flex', alignItems: 'center', gap: 22, fontSize: 13.5, color: '#475569', fontWeight: 500 }}>
            <a href="#benefits" style={{ color: 'inherit', textDecoration: 'none' }}>Benefits</a>
            <a href="#accurate" style={{ color: 'inherit', textDecoration: 'none' }}>How It Works</a>
            <a href="#engines" style={{ color: 'inherit', textDecoration: 'none' }}>Backend Modules</a>
            <button
              type="button"
              onClick={() => setActiveNav('NOTIFICATIONS')}
              style={{ background: 'none', border: 'none', color: 'inherit', cursor: 'pointer', fontSize: 13.5, fontWeight: 500 }}
            >
              Gmail &amp; Whales
            </button>
          </nav>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <button
              type="button"
              onClick={() => toggleGlobalExecution()}
              style={{
                background: '#F1F5F9',
                border: '1px solid #CBD5E1',
                color: '#0F172A',
                borderRadius: 6,
                padding: '8px 13px',
                fontSize: 12.5,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              ⚡ Execution AI
            </button>
            <button
              type="button"
              data-testid="landing-open-terminal-btn"
              onClick={() => setActiveNav('DASHBOARD')}
              style={{
                background: '#0F172A',
                border: '1px solid #0F172A',
                color: '#FFFFFF',
                borderRadius: 6,
                padding: '8px 18px',
                fontSize: 13,
                fontWeight: 600,
                cursor: 'pointer',
              }}
            >
              Open Terminal
            </button>
          </div>
        </header>

        {/* Split Editorial Hero (Frame 00:13-00:15) */}
        <section style={{ maxWidth: 1180, margin: '0 auto', padding: '54px 28px 34px' }}>
          <div className="ed-hero-grid">
            <h1
              style={{
                margin: 0,
                fontSize: 'clamp(34px, 4.6vw, 54px)',
                lineHeight: 1.08,
                fontWeight: 600,
                letterSpacing: '-0.035em',
                color: '#0F172A',
              }}
            >
              Elevate Your Quantitative Trading with{' '}
              <span style={{ color: '#475569' }}>EigenDesk</span>
            </h1>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
              <p style={{ margin: 0, fontSize: 15.5, lineHeight: 1.6, color: '#475569' }}>
                EigenDesk (QuantBosphorus) is an institutional liquidity, volatility surface, and microstructure
                intelligence platform engineered to identify eSSVI arbitrage, Dupire local volatility dislocations,
                whale capital flows, and 15-minute ML execution edges in real time.
              </p>
              <div style={{ display: 'flex', gap: 10, flexWrap: 'wrap' }}>
                <button
                  type="button"
                  onClick={() => setActiveNav('DASHBOARD')}
                  style={{
                    background: '#0F172A',
                    color: '#FFFFFF',
                    border: 'none',
                    borderRadius: 6,
                    padding: '11px 22px',
                    fontSize: 13.5,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  Launch Live Terminal
                </button>
                <button
                  type="button"
                  onClick={() => setActiveNav('SURFACE_3D')}
                  style={{
                    background: '#FFFFFF',
                    color: '#0F172A',
                    border: '1px solid #CBD5E1',
                    borderRadius: 6,
                    padding: '11px 18px',
                    fontSize: 13.5,
                    fontWeight: 600,
                    cursor: 'pointer',
                  }}
                >
                  Inspect 3D eSSVI &amp; Dupire
                </button>
              </div>
            </div>
          </div>

          {/* Panoramic Emerald-to-Gold Duotone Market Banner (Frame 00:13-00:15) */}
          <div
            style={{
              marginTop: 34,
              borderRadius: 12,
              overflow: 'hidden',
              background:
                'linear-gradient(115deg, #064E3B 0%, #0F766E 36%, #3F6212 68%, #B45309 100%)',
              padding: '28px 28px',
              color: '#FFFFFF',
              position: 'relative',
              boxShadow: '0 14px 36px rgba(15, 23, 42, 0.14)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 14 }}>
              <div>
                <div className="mono" style={{ fontSize: 11, letterSpacing: '0.08em', opacity: 0.85 }}>
                  LIVE QUANTBOSPHORUS BINARY SBE + WASM BACKEND TELEMETRY
                </div>
                <div style={{ fontSize: 26, fontWeight: 700, marginTop: 4 }} className="mono">
                  {state.symbol} ${state.orderBook.midPrice.toLocaleString('en-US', { maximumFractionDigits: 2 })}{' '}
                  <span style={{ fontSize: 13, background: 'rgba(255,255,255,0.18)', padding: '3px 9px', borderRadius: 999 }}>
                    Spread {state.orderBook.spreadBps.toFixed(2)} bps
                  </span>
                </div>
              </div>
              <div style={{ display: 'flex', gap: 18, flexWrap: 'wrap' }} className="mono">
                <div>
                  <div style={{ fontSize: 10, opacity: 0.8 }}>eSSVI ATM IV</div>
                  <div style={{ fontSize: 18, fontWeight: 700 }}>
                    {((state.volSurface.essvi?.essviIvMatrix[1]?.[3] ?? 0.55) * 100).toFixed(1)}%
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 10, opacity: 0.8 }}>VPIN TOXICITY</div>
                  <div style={{ fontSize: 18, fontWeight: 700 }}>{(state.ai.vpin * 100).toFixed(1)}%</div>
                </div>
                <div>
                  <div style={{ fontSize: 10, opacity: 0.8 }}>HAWKES BRANCHING</div>
                  <div style={{ fontSize: 18, fontWeight: 700 }}>
                    {state.derivatives.hawkes.classification.branchingRatio.toFixed(2)}
                  </div>
                </div>
                <div>
                  <div style={{ fontSize: 10, opacity: 0.8 }}>ZERO-GAMMA FLIP</div>
                  <div style={{ fontSize: 18, fontWeight: 700 }}>
                    ${(state.derivatives.gex.zeroGammaLevel ?? state.orderBook.midPrice).toFixed(0)}
                  </div>
                </div>
              </div>
            </div>
          </div>
        </section>

        {/* "Accurate and Fast" & "Institutional Precision" Feature Preview (Frames 00:01-00:02) */}
        <section id="accurate" style={{ maxWidth: 1180, margin: '0 auto', padding: '14px 28px 56px' }}>
          <div className="ed-feature-grid" id="benefits">
            <div className="ed-card" style={{ padding: 24 }}>
              <h2 style={{ margin: '0 0 8px', fontSize: 22, fontWeight: 600 }}>Accurate and Fast</h2>
              <p style={{ margin: '0 0 18px', fontSize: 14, color: '#475569', lineHeight: 1.6 }}>
                WASM-accelerated Gatheral-Jacquier eSSVI calibration, Durrleman g(k) static arbitrage verification,
                and analytical Dupire local volatility execute in sub-millisecond linear memory without blocking UI frames.
              </p>
              <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }} className="mono">
                <thead>
                  <tr style={{ color: '#94A3B8', borderBottom: '1px solid #E5E7EB', textAlign: 'left' }}>
                    <th style={{ padding: '6px 4px' }}>STRIKE</th>
                    <th style={{ padding: '6px 4px' }}>MKT IV</th>
                    <th style={{ padding: '6px 4px' }}>Δ eSSVI</th>
                    <th style={{ padding: '6px 4px', textAlign: 'right' }}>g(k)</th>
                  </tr>
                </thead>
                <tbody>
                  {arbitrageRows.slice(0, 4).map((row) => (
                    <tr key={row.code} style={{ borderBottom: '1px solid #F1F5F9' }}>
                      <td style={{ padding: '7px 4px', fontWeight: 700 }}>{row.code}</td>
                      <td style={{ padding: '7px 4px' }}>{row.iv.toFixed(2)}%</td>
                      <td style={{ padding: '7px 4px', color: row.diff >= 0 ? '#16A34A' : '#DC2626', fontWeight: 600 }}>
                        {fmtSigned(row.diff, 2, 'v')}
                      </td>
                      <td style={{ padding: '7px 4px', textAlign: 'right', color: row.violated ? '#DC2626' : '#15803D', fontWeight: 700 }}>
                        {row.gVal.toFixed(3)}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>

            <div className="ed-card" style={{ padding: 24 }} id="engines">
              <h2 style={{ margin: '0 0 8px', fontSize: 22, fontWeight: 600 }}>Full Backend Architecture Live</h2>
              <p style={{ margin: '0 0 14px', fontSize: 14, color: '#475569', lineHeight: 1.6 }}>
                Every backend relay, WebAssembly math kernel, Gmail TLS notifier, and Whale Transaction radar runs live
                inside this cloud deployment.
              </p>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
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
                      padding: '8px 10px',
                      borderRadius: 7,
                      background: '#F8FAFC',
                      border: '1px solid #E5E7EB',
                      fontSize: 12,
                    }}
                  >
                    <div>
                      <div style={{ fontWeight: 600, color: '#0F172A' }}>{eng.name}</div>
                      <div style={{ fontSize: 11, color: '#64748B' }}>{eng.protocol}</div>
                    </div>
                    <span className="mono" style={{ background: '#DCFCE7', color: '#15803D', padding: '2px 7px', borderRadius: 4, fontSize: 10, fontWeight: 700 }}>
                      {eng.status}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          </div>

          <footer
            style={{
              marginTop: 28,
              paddingTop: 16,
              borderTop: '1px solid #E5E7EB',
              display: 'flex',
              justifyContent: 'space-between',
              flexWrap: 'wrap',
              gap: 10,
              fontSize: 12,
              color: '#64748B',
            }}
          >
            <span>{STUDENT_ATTRIBUTION.shortBadge}</span>
            <span>All 8 Quantitative Backend &amp; WASM Modules Active</span>
          </footer>
        </section>
      </div>
    );
  }

  // ============================================================================
  // Main Institutional Trading Terminal Workspace (Frames 00:03-00:09)
  // ============================================================================
  const navItems: Array<{ id: NavTab; label: string; icon: string }> = [
    { id: 'DASHBOARD', label: 'Dashboard', icon: '▦' },
    { id: 'SURFACE_3D', label: '3D eSSVI & Dupire', icon: '◈' },
    { id: 'PRICING_LOB', label: 'Pricing Window', icon: '⇄' },
    { id: 'ARBITRAGE', label: 'Arbitrage Grid', icon: '⊞' },
    { id: 'DERIVATIVES', label: 'Derivatives & GEX', icon: '∿' },
    { id: 'TOPOLOGY_RISK', label: 'Topology & Risk', icon: '◎' },
    { id: 'NOTIFICATIONS', label: 'Notifications', icon: '✉' },
    { id: 'LANDING', label: 'Landing Overview', icon: '↗' },
  ];

  const hrpGroups = [
    {
      label: state.topology.nodes[0]?.id || 'BTC',
      bars: [
        { label: 'HRP Weight', value: (state.topology.nodes[0]?.hrpWeight ?? 0.22) * 100, color: '#14532D' },
        { label: 'Vol %', value: (state.topology.nodes[0]?.volatility ?? 0.45) * 100, color: '#22C55E' },
      ],
    },
    {
      label: state.topology.nodes[1]?.id || 'ETH',
      bars: [
        { label: 'HRP Weight', value: (state.topology.nodes[1]?.hrpWeight ?? 0.18) * 100, color: '#14532D' },
        { label: 'Vol %', value: (state.topology.nodes[1]?.volatility ?? 0.52) * 100, color: '#22C55E' },
      ],
    },
    {
      label: state.topology.nodes[2]?.id || 'SOL',
      bars: [
        { label: 'HRP Weight', value: (state.topology.nodes[2]?.hrpWeight ?? 0.14) * 100, color: '#14532D' },
        { label: 'Vol %', value: (state.topology.nodes[2]?.volatility ?? 0.64) * 100, color: '#22C55E' },
      ],
    },
  ];

  const balanceItems = [
    { label: 'CKS OFI', value: state.ai.ofi, display: fmtSigned(state.ai.ofi, 1) },
    { label: 'Book Imb', value: state.ai.orderBookImbalance * 100, display: fmtSigned(state.ai.orderBookImbalance * 100, 1, '%') },
    { label: 'Net GEX', value: state.derivatives.gex.totalNetGexUsd / 1e6, display: `${fmtSigned(state.derivatives.gex.totalNetGexUsd / 1e6, 1)}M` },
    { label: 'Hawkes n', value: 0.5 - state.derivatives.hawkes.classification.branchingRatio, display: state.derivatives.hawkes.classification.branchingRatio.toFixed(2) },
    { label: 'Micro Div', value: state.ai.microMidDivergenceBps, display: fmtSigned(state.ai.microMidDivergenceBps, 2, 'bp') },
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

  return (
    <div style={{ display: 'flex', minHeight: '100vh', background: '#F3F5F8', color: '#0F172A' }}>
      <GlobalExecutionPortalHost />

      {/* Left Collapsible White Sidebar (Frames 00:05-00:09) */}
      <aside
        className="ed-sidebar-desktop"
        style={{
          width: sidebarCollapsed ? 68 : 226,
          flexShrink: 0,
          background: '#FFFFFF',
          borderRight: '1px solid #E5E7EB',
          display: 'flex',
          flexDirection: 'column',
          justifyContent: 'space-between',
          padding: sidebarCollapsed ? '14px 10px' : '16px 14px',
          transition: 'width 180ms ease',
        }}
      >
        <div>
          <div style={{ padding: '2px 4px 18px', cursor: 'pointer' }} onClick={() => setActiveNav('LANDING')}>
            <EigenDeskBrandLogo compact={sidebarCollapsed} />
          </div>

          <nav style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
            {navItems.map((item) => {
              const active = activeNav === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => setActiveNav(item.id)}
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    gap: 10,
                    padding: sidebarCollapsed ? '9px 10px' : '9px 11px',
                    borderRadius: 7,
                    border: 'none',
                    background: active ? '#F1F5F9' : 'transparent',
                    color: active ? '#0F172A' : '#64748B',
                    fontWeight: active ? 700 : 500,
                    fontSize: 13,
                    cursor: 'pointer',
                    textAlign: 'left',
                    justifyContent: sidebarCollapsed ? 'center' : 'flex-start',
                  }}
                >
                  <span style={{ fontSize: 14, width: 18, textAlign: 'center' }}>{item.icon}</span>
                  {!sidebarCollapsed && <span>{item.label}</span>}
                </button>
              );
            })}
          </nav>
        </div>

        <div style={{ display: 'flex', flexDirection: 'column', gap: 10, paddingTop: 12, borderTop: '1px solid #F1F5F9' }}>
          <button
            type="button"
            onClick={() => setSidebarCollapsed((c) => !c)}
            style={{
              background: 'transparent',
              border: 'none',
              color: '#475569',
              fontSize: 12.5,
              fontWeight: 600,
              cursor: 'pointer',
              textAlign: sidebarCollapsed ? 'center' : 'left',
              padding: '4px 6px',
            }}
          >
            {sidebarCollapsed ? '»' : '« Collapse Sidebar'}
          </button>

          {!sidebarCollapsed && (
            <div
              style={{
                background: '#0F172A',
                color: '#FFFFFF',
                borderRadius: 7,
                padding: '9px 10px',
                fontSize: 11,
                lineHeight: 1.4,
              }}
            >
              <div style={{ fontWeight: 700 }}>{STUDENT_ATTRIBUTION.studentName}</div>
              <div className="mono" style={{ color: '#94A3B8', fontSize: 10 }}>
                {STUDENT_ATTRIBUTION.studentId} • Boğaziçi MIS 233
              </div>
            </div>
          )}
        </div>
      </aside>

      {/* Main Right Workspace */}
      <main style={{ flex: 1, minWidth: 0, display: 'flex', flexDirection: 'column', paddingBottom: 68 }}>
        {/* Mobile Quick Nav Bar */}
        <div
          className="ed-mobile-tabs"
          style={{
            display: 'none',
            background: '#FFFFFF',
            borderBottom: '1px solid #E5E7EB',
            padding: '10px 14px',
            alignItems: 'center',
            justifyContent: 'space-between',
            gap: 8,
            overflowX: 'auto',
          }}
        >
          <EigenDeskBrandLogo compact />
          <div style={{ display: 'flex', gap: 6 }}>
            {(['DASHBOARD', 'SURFACE_3D', 'NOTIFICATIONS', 'LANDING'] as NavTab[]).map((t) => (
              <button
                key={t}
                type="button"
                onClick={() => setActiveNav(t)}
                style={{
                  background: activeNav === t ? '#0F172A' : '#F1F5F9',
                  color: activeNav === t ? '#FFFFFF' : '#334155',
                  border: 'none',
                  borderRadius: 6,
                  padding: '5px 9px',
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                {t.replace('_', ' ')}
              </button>
            ))}
          </div>
        </div>

        {/* Top Preset & Removable Module Chip Bar (Exact Match to Frame 00:05) */}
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
            <span style={{ fontSize: 12, color: '#64748B', fontWeight: 500 }}>Market Preset</span>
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

            {/* Removable Workspace Filter Pills */}
            {activeChips.map((chip) => (
              <span
                key={chip}
                className="ed-chip"
                onClick={() => setActiveChips((prev) => prev.filter((c) => c !== chip))}
              >
                {chip} <span style={{ color: '#94A3B8' }}>×</span>
              </span>
            ))}
            {activeChips.length < 4 && (
              <button
                type="button"
                className="ed-chip"
                onClick={() =>
                  setActiveChips(['Pricing Window', 'Arbitrage Spreads', '3D & Topology Map', 'Flow Balances'])
                }
              >
                + Restore All
              </button>
            )}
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

        {/* Body Content */}
        <div style={{ padding: 16 }}>
          {/* Focused View: Full 3D eSSVI & Dupire Surface Inspector */}
          {activeNav === 'SURFACE_3D' && (
            <div className="ed-card" style={{ padding: 16 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 12, flexWrap: 'wrap', gap: 10 }}>
                <div>
                  <h2 style={{ margin: 0, fontSize: 17, fontWeight: 700 }}>
                    3D Extended Surface SVI (eSSVI), Analytical Dupire Local Vol &amp; Arbitrage Heatmap
                  </h2>
                  <div className="mono" style={{ fontSize: 11.5, color: '#64748B', marginTop: 3 }}>
                    {state.volSurface.essvi
                      ? `ρ=${state.volSurface.essvi.params.rho.toFixed(3)} • η=${state.volSurface.essvi.params.eta.toFixed(3)} • γ=${state.volSurface.essvi.params.gamma.toFixed(3)} • RMSE ${(state.volSurface.essvi.rmseIv * 100).toFixed(2)}v • Zero-Copy SAB Active`
                      : 'Calibrating eSSVI surface...'}
                  </div>
                </div>
                <div style={{ display: 'flex', gap: 6 }}>
                  {(
                    [
                      ['IMPLIED_VOL', 'Implied Vol'],
                      ['DUPIRE_LOCAL_VOL', 'Dupire Local Vol'],
                      ['ARBITRAGE_HEATMAP', 'Arb Heatmap'],
                    ] as Array<[VolShaderOverlayMode, string]>
                  ).map(([m, lbl]) => (
                    <button
                      key={m}
                      type="button"
                      onClick={() => setVolShaderMode(m)}
                      style={{
                        background: volShaderMode === m ? (m === 'ARBITRAGE_HEATMAP' ? '#DC2626' : '#0F172A') : '#F1F5F9',
                        color: volShaderMode === m ? '#FFFFFF' : '#334155',
                        border: 'none',
                        borderRadius: 6,
                        padding: '6px 11px',
                        fontSize: 11.5,
                        fontWeight: 600,
                        cursor: 'pointer',
                      }}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
              <div style={{ background: '#0B111E', borderRadius: 10, overflow: 'hidden' }}>
                <ThreeSurfaceViewport
                  width={920}
                  height={440}
                  zMatrix={rawPctMatrix}
                  overlayZMatrix={sviPctMatrix}
                  xLabels={state.volSurface.moneynessGrid.map((m) => `${Math.round(m * 100)}%`)}
                  yLabels={state.volSurface.maturityLabels}
                  zUnit="%"
                  palette="EIGEN_CYAN"
                  showWireframe
                  showOverlay
                  autoRotate
                  cameraPreset="ISO"
                  paused={globalExecPaused}
                  shaderMode={volShaderMode}
                  onChangeShaderMode={setVolShaderMode}
                  localVolZMatrix={state.volSurface.dupireLocalVolMatrix}
                  durrlemanGMatrix={state.volSurface.durrlemanGMatrix}
                  partialWTMatrix={state.volSurface.essvi?.marketArbitrageReport.partialWTMatrix}
                  arbitrageHeatmapMatrix={state.volSurface.arbitrageHeatmapMatrix}
                  zeroCopyViews={zeroCopyViews}
                />
              </div>
            </div>
          )}

          {/* Focused View: Notifications (Gmail + Whale Radar Console) */}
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
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, maxHeight: 300, overflowY: 'auto' }}>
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

          {/* Default & Focused Analytical Bento Workspace (Frames 00:03-00:09) */}
          {activeNav !== 'SURFACE_3D' && activeNav !== 'NOTIFICATIONS' && (
            <div className="ed-bento">
              {/* COLUMN 1: Arbitrage & Cross-Exchange Spreads (Frames 00:01 & 00:05) */}
              {activeChips.includes('Arbitrage Spreads') && (
                <div className="ed-card" style={{ padding: 14 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                    <span style={{ fontSize: 13.5, fontWeight: 700 }}>Arbitrage &amp; eSSVI Spreads</span>
                    <span className="mono" style={{ fontSize: 10.5, color: '#64748B' }}>USD / VOL PTS</span>
                  </div>

                  <div style={{ display: 'flex', gap: 5, flexWrap: 'wrap', marginBottom: 12 }}>
                    {venueFilters.map((vf) => (
                      <span
                        key={vf}
                        className="ed-chip"
                        style={{ fontSize: 10.5, padding: '2px 7px' }}
                        onClick={() =>
                          setVenueFilters((prev) => (prev.length > 1 ? prev.filter((x) => x !== vf) : prev))
                        }
                      >
                        {vf} ×
                      </span>
                    ))}
                  </div>

                  {/* Section 1: eSSVI Strike Arbitrage & Durrleman g(k) */}
                  <div style={{ fontSize: 11, fontWeight: 700, color: '#0F172A', marginBottom: 6 }}>
                    eSSVI 30D SMILE &amp; DURRLEMAN g(k)
                  </div>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5, marginBottom: 14 }} className="mono">
                    <thead>
                      <tr style={{ color: '#94A3B8', fontSize: 10, borderBottom: '1px solid #E5E7EB', textAlign: 'left' }}>
                        <th style={{ padding: '4px 2px' }}>STRIKE</th>
                        <th style={{ padding: '4px 2px' }}>IV %</th>
                        <th style={{ padding: '4px 2px' }}>Δ eSSVI</th>
                        <th style={{ padding: '4px 2px', textAlign: 'right' }}>g(k)</th>
                      </tr>
                    </thead>
                    <tbody>
                      {arbitrageRows.map((r) => (
                        <tr key={r.code} style={{ borderBottom: '1px solid #F1F5F9' }}>
                          <td style={{ padding: '6px 2px', fontWeight: 700 }}>{r.code}</td>
                          <td style={{ padding: '6px 2px' }}>{r.iv.toFixed(1)}%</td>
                          <td style={{ padding: '6px 2px', color: r.diff >= 0 ? '#16A34A' : '#DC2626', fontWeight: 600 }}>
                            {fmtSigned(r.diff, 2)}
                          </td>
                          <td
                            style={{
                              padding: '6px 2px',
                              textAlign: 'right',
                              color: r.violated ? '#DC2626' : '#15803D',
                              fontWeight: 700,
                            }}
                          >
                            {r.gVal.toFixed(3)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>

                  {/* Section 2: Cross-Exchange Lead-Lag & Basis */}
                  <div style={{ fontSize: 11, fontWeight: 700, color: '#0F172A', marginBottom: 6 }}>
                    CROSS-VENUE LEAD-LAG (HAYASHI-YOSHIDA)
                  </div>
                  <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5 }} className="mono">
                    <thead>
                      <tr style={{ color: '#94A3B8', fontSize: 10, borderBottom: '1px solid #E5E7EB', textAlign: 'left' }}>
                        <th style={{ padding: '4px 2px' }}>PAIR</th>
                        <th style={{ padding: '4px 2px' }}>LEADER</th>
                        <th style={{ padding: '4px 2px' }}>LAG</th>
                        <th style={{ padding: '4px 2px', textAlign: 'right' }}>CORR</th>
                      </tr>
                    </thead>
                    <tbody>
                      {state.derivatives.leadLag.pairs.map((p) => {
                        const leader = p.lagMs >= 0 ? p.a : p.b;
                        return (
                          <tr key={`${p.a}-${p.b}`} style={{ borderBottom: '1px solid #F1F5F9' }}>
                            <td style={{ padding: '6px 2px', fontWeight: 600 }}>
                              {p.a.replace('BINANCE_', '').slice(0, 4)}/{p.b.replace('BINANCE_', '').slice(0, 4)}
                            </td>
                            <td style={{ padding: '6px 2px', color: '#15803D', fontWeight: 700 }}>
                              {leader.replace('BINANCE_', '')}
                            </td>
                            <td style={{ padding: '6px 2px' }}>{p.lagMs >= 0 ? `+${p.lagMs.toFixed(0)}` : p.lagMs.toFixed(0)}ms</td>
                            <td style={{ padding: '6px 2px', textAlign: 'right', color: '#16A34A', fontWeight: 700 }}>
                              {(p.peakCorrelation * 100).toFixed(0)}%
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}

              {/* COLUMN 2: Pricing Window + Live Price/Dupire Curve + Dark 3D/Topology Map (Frames 00:05-00:09) */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                {activeChips.includes('Pricing Window') && (
                  <div className="ed-card" style={{ padding: 14 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                      <span style={{ fontSize: 13.5, fontWeight: 700 }}>Pricing Window</span>
                      <div style={{ display: 'flex', gap: 4 }}>
                        {(['BTCUSDT', 'ETHUSDT', 'SOLUSDT'] as const).map((s) => (
                          <button
                            key={s}
                            type="button"
                            onClick={() => setSymbol(s)}
                            className="mono"
                            style={{
                              background: symbol === s ? '#0F172A' : '#F1F5F9',
                              color: symbol === s ? '#FFFFFF' : '#475569',
                              border: 'none',
                              borderRadius: 5,
                              padding: '3px 8px',
                              fontSize: 10.5,
                              fontWeight: 700,
                              cursor: 'pointer',
                            }}
                          >
                            {s.replace('USDT', '')}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div style={{ overflowX: 'auto' }}>
                      <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 11.5 }} className="mono">
                        <thead>
                          <tr style={{ color: '#94A3B8', fontSize: 10, borderBottom: '1px solid #E5E7EB', textAlign: 'left' }}>
                            <th style={{ padding: '4px 4px' }}>TYPE</th>
                            <th style={{ padding: '4px 4px' }}>VENUE</th>
                            <th style={{ padding: '4px 4px' }}>PRICE</th>
                            <th style={{ padding: '4px 4px' }}>SIZE</th>
                            <th style={{ padding: '4px 4px', textAlign: 'right' }}>NOTIONAL</th>
                          </tr>
                        </thead>
                        <tbody>
                          {pricingRows.map((row) => (
                            <tr key={row.id} style={{ borderBottom: '1px solid #F1F5F9' }}>
                              <td style={{ padding: '5px 4px' }}>{renderBadge(row.type)}</td>
                              <td style={{ padding: '5px 4px', color: '#475569' }}>{row.venue}</td>
                              <td style={{ padding: '5px 4px', fontWeight: 700 }}>${row.price.toFixed(2)}</td>
                              <td style={{ padding: '5px 4px' }}>{row.size.toFixed(3)}</td>
                              <td style={{ padding: '5px 4px', textAlign: 'right', fontWeight: 600 }}>
                                {formatUsdCompact(row.notional)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {/* Middle Card: Smooth Area Line Chart (Spot / eSSVI vs Dupire / Hawkes) */}
                <div className="ed-card" style={{ padding: 14 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', gap: 6 }}>
                    <span style={{ fontSize: 13.5, fontWeight: 700 }}>Live Curves &amp; Volatility</span>
                    <div style={{ display: 'flex', gap: 4 }}>
                      {(
                        [
                          ['SPOT', 'Spot & Micro'],
                          ['ESSVI_DUPIRE', 'eSSVI vs Dupire'],
                          ['HAWKES', 'Monte Carlo'],
                        ] as const
                      ).map(([id, lbl]) => (
                        <button
                          key={id}
                          type="button"
                          onClick={() => setCurveTab(id)}
                          style={{
                            background: curveTab === id ? '#0F172A' : '#F1F5F9',
                            color: curveTab === id ? '#FFFFFF' : '#475569',
                            border: 'none',
                            borderRadius: 5,
                            padding: '3px 8px',
                            fontSize: 10.5,
                            fontWeight: 600,
                            cursor: 'pointer',
                          }}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  </div>

                  {curveTab === 'SPOT' && (
                    <InteractiveAreaLineChart
                      series={[
                        { id: 'mid', label: `${symbol} Spot Mid`, color: '#16A34A', values: state.priceSeries, fillArea: true },
                        { id: 'micro', label: 'Stoikov Micro-Price', color: '#0F172A', values: state.microSeries, dashed: true },
                      ]}
                      xLabels={state.timeLabels}
                      decimals={1}
                    />
                  )}
                  {curveTab === 'ESSVI_DUPIRE' && (
                    <InteractiveAreaLineChart
                      series={[
                        {
                          id: 'essvi',
                          label: 'eSSVI Implied Vol (%)',
                          color: '#16A34A',
                          values: (state.volSurface.essvi?.essviIvMatrix[1] ?? state.volSurface.sviIvMatrix[1] ?? []).map((v) => v * 100),
                          fillArea: true,
                        },
                        {
                          id: 'dupire',
                          label: 'Dupire Local Vol σ_loc (%)',
                          color: '#0F172A',
                          values: (state.volSurface.dupireLocalVolMatrix?.[1] ?? []).map((v) => v * 100),
                          dashed: true,
                        },
                      ]}
                      xLabels={state.volSurface.moneynessGrid.map((m) => `${Math.round(m * 100)}%`)}
                      unit="%"
                      decimals={1}
                    />
                  )}
                  {curveTab === 'HAWKES' && (
                    <InteractiveAreaLineChart
                      series={[
                        {
                          id: 'p50',
                          label: 'Heston MC Median',
                          color: '#16A34A',
                          values: state.monteCarlo.fanCone.map((p) => p.p50),
                          fillArea: true,
                        },
                        {
                          id: 'p95',
                          label: '95th Percentile',
                          color: '#22C55E',
                          values: state.monteCarlo.fanCone.map((p) => p.p95),
                          dashed: true,
                        },
                        {
                          id: 'p5',
                          label: '5th Tail Risk',
                          color: '#EF4444',
                          values: state.monteCarlo.fanCone.map((p) => p.p5),
                          dashed: true,
                        },
                      ]}
                      xLabels={state.monteCarlo.fanCone.map((p) => `D${p.day}`)}
                      decimals={0}
                    />
                  )}
                </div>

                {/* Bottom Card: Signature Dark Interactive 3D / Topology Map Card (Frame 00:09 "Energy Map") */}
                {activeChips.includes('3D & Topology Map') && (
                  <div className="ed-card" style={{ padding: 14 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8, flexWrap: 'wrap', gap: 6 }}>
                      <span style={{ fontSize: 13.5, fontWeight: 700 }}>
                        {darkMapTab === 'SURFACE_3D' ? '3D eSSVI / Dupire Manifold' : 'RMT Correlation Topology Map'}
                      </span>
                      <div style={{ display: 'flex', gap: 4 }}>
                        <button
                          type="button"
                          onClick={() => setDarkMapTab('SURFACE_3D')}
                          style={{
                            background: darkMapTab === 'SURFACE_3D' ? '#0F172A' : '#F1F5F9',
                            color: darkMapTab === 'SURFACE_3D' ? '#FFFFFF' : '#475569',
                            border: 'none',
                            borderRadius: 5,
                            padding: '3px 8px',
                            fontSize: 10.5,
                            fontWeight: 600,
                            cursor: 'pointer',
                          }}
                        >
                          3D Vol WebGL
                        </button>
                        <button
                          type="button"
                          onClick={() => setDarkMapTab('TOPOLOGY_MST')}
                          style={{
                            background: darkMapTab === 'TOPOLOGY_MST' ? '#0F172A' : '#F1F5F9',
                            color: darkMapTab === 'TOPOLOGY_MST' ? '#FFFFFF' : '#475569',
                            border: 'none',
                            borderRadius: 5,
                            padding: '3px 8px',
                            fontSize: 10.5,
                            fontWeight: 600,
                            cursor: 'pointer',
                          }}
                        >
                          RMT MST Map
                        </button>
                      </div>
                    </div>

                    {darkMapTab === 'SURFACE_3D' ? (
                      <div style={{ background: '#0B111E', borderRadius: 8, overflow: 'hidden' }}>
                        <ThreeSurfaceViewport
                          width={470}
                          height={240}
                          zMatrix={rawPctMatrix}
                          overlayZMatrix={sviPctMatrix}
                          xLabels={state.volSurface.moneynessGrid.map((m) => `${Math.round(m * 100)}%`)}
                          yLabels={state.volSurface.maturityLabels}
                          zUnit="%"
                          palette="EIGEN_CYAN"
                          showWireframe
                          showOverlay
                          autoRotate
                          cameraPreset="ISO"
                          paused={globalExecPaused}
                          shaderMode={volShaderMode}
                          onChangeShaderMode={setVolShaderMode}
                          localVolZMatrix={state.volSurface.dupireLocalVolMatrix}
                          durrlemanGMatrix={state.volSurface.durrlemanGMatrix}
                          partialWTMatrix={state.volSurface.essvi?.marketArbitrageReport.partialWTMatrix}
                          arbitrageHeatmapMatrix={state.volSurface.arbitrageHeatmapMatrix}
                          zeroCopyViews={zeroCopyViews}
                        />
                      </div>
                    ) : (
                      <DarkRmtTopologyMap topology={state.topology} />
                    )}
                  </div>
                )}
              </div>

              {/* COLUMN 3: Term Structure + Grouped Horizontal Bars + Diverging Balances (Frames 00:03-00:09) */}
              {activeChips.includes('Flow Balances') && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
                  <div className="ed-card" style={{ padding: 14 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
                      <span style={{ fontSize: 13.5, fontWeight: 700 }}>Term IV &amp; Risk Metrics</span>
                      <span className="mono" style={{ fontSize: 10, color: '#16A34A', fontWeight: 700 }}>
                        VaR95 {state.monteCarlo.var95Pct.toFixed(1)}%
                      </span>
                    </div>
                    <InteractiveAreaLineChart
                      series={[
                        {
                          id: 'atm-iv',
                          label: 'ATM Implied Vol (%)',
                          color: '#16A34A',
                          values: state.volSurface.rawIvMatrix.map((row) => (row[Math.floor(row.length / 2)] ?? 0.5) * 100),
                          fillArea: true,
                        },
                        {
                          id: 'atm-loc',
                          label: 'ATM Dupire Local Vol (%)',
                          color: '#14532D',
                          values: (state.volSurface.dupireLocalVolMatrix ?? state.volSurface.rawIvMatrix).map(
                            (row) => (row[Math.floor(row.length / 2)] ?? 0.5) * 100
                          ),
                          dashed: true,
                        },
                      ]}
                      xLabels={state.volSurface.maturityLabels}
                      unit="%"
                      height={148}
                      decimals={1}
                    />
                  </div>

                  <div className="ed-card" style={{ padding: 14 }}>
                    <div style={{ fontSize: 13.5, fontWeight: 700, marginBottom: 10 }}>
                      Average HRP Position &amp; Volatility (%)
                    </div>
                    <GroupedHorizontalPositionBars groups={hrpGroups} unit="%" />
                  </div>

                  <div className="ed-card" style={{ padding: 14 }}>
                    <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                      <span style={{ fontSize: 13.5, fontWeight: 700 }}>Order Flow &amp; GEX Balances</span>
                      <span
                        className="mono"
                        style={{
                          fontSize: 10,
                          fontWeight: 700,
                          color: state.ai.anomalyType === 'NORMAL' ? '#15803D' : '#DC2626',
                        }}
                      >
                        {state.ai.anomalyType.replace(/_/g, ' ')}
                      </span>
                    </div>
                    <DivergingBalanceBars items={balanceItems} />
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      </main>
    </div>
  );
};
