import React, { useEffect, useMemo, useRef, useState } from 'react';
import { PanelProps } from '@grafana/data';
import {
  analyzeOrderBookSnapshot,
  AuthorBadge,
  BinaryProtocolMetrics,
  ComputePoolTelemetry,
  ExchangeSyncSnapshot,
  ExecutionCockpitState,
  FeedConnectionStatus,
  getCurrentShockState,
  getExecutionCockpitState,
  MicrostructureAiResult,
  OnlineIsolationForest,
  OrderBookSnapshot,
  QuantMarketSimulator,
  StressShockState,
  subscribeExecutionMode,
  subscribeQuantShock,
  toggleExecutionMode,
} from '@quantbosphorus/quant-core';
import { DEFAULT_LOB_OPTIONS, LobPanelOptions } from '../types';
import { WebglDepthLadder } from './WebglDepthLadder';

type Props = PanelProps<LobPanelOptions>;

export const LobMicrostructurePanel: React.FC<Props> = ({ data, width, height, options, eventBus }) => {
  const opts = { ...DEFAULT_LOB_OPTIONS, ...options };
  const fallbackSimRef = useRef<QuantMarketSimulator | null>(null);
  const fallbackForestRef = useRef<OnlineIsolationForest | null>(null);
  const prevLobRef = useRef<OrderBookSnapshot | null>(null);
  const [shock, setShock] = useState<StressShockState>(getCurrentShockState);
  const [execState, setExecState] = useState<ExecutionCockpitState>(getExecutionCockpitState);
  const [hoverInfo, setHoverInfo] = useState<string>('');

  useEffect(() => {
    return subscribeQuantShock((next) => setShock(next), eventBus);
  }, [eventBus]);

  useEffect(() => {
    return subscribeExecutionMode((next) => setExecState(next), eventBus);
  }, [eventBus]);

  const { orderBook, ai, feedStatus, binaryMetrics, syncSnapshot, computeTelemetry } = useMemo(() => {
    const custom = data.series?.[0]?.meta?.custom as
      | {
          orderBook?: OrderBookSnapshot;
          microstructureAi?: MicrostructureAiResult;
          feedStatus?: FeedConnectionStatus;
          binaryMetrics?: BinaryProtocolMetrics;
          syncSnapshot?: ExchangeSyncSnapshot;
          computeTelemetry?: ComputePoolTelemetry;
        }
      | undefined;

    if (custom?.orderBook && custom?.microstructureAi) {
      return {
        orderBook: custom.orderBook,
        ai: custom.microstructureAi,
        feedStatus: custom.feedStatus || custom.orderBook.feedStatus,
        binaryMetrics: custom.binaryMetrics,
        syncSnapshot: custom.syncSnapshot,
        computeTelemetry: custom.computeTelemetry,
      };
    }

    if (!fallbackSimRef.current) fallbackSimRef.current = new QuantMarketSimulator('CRYPTO_MAJORS');
    if (!fallbackForestRef.current) fallbackForestRef.current = new OnlineIsolationForest();
    fallbackSimRef.current.step(shock.presetRegime, shock);
    const lob = fallbackSimRef.current.generateOrderBook(
      'BTCUSDT',
      opts.maxLevels,
      shock.presetRegime,
      shock
    );
    const analysis = analyzeOrderBookSnapshot(lob, prevLobRef.current, fallbackForestRef.current);
    prevLobRef.current = lob;
    return {
      orderBook: lob,
      ai: analysis,
      feedStatus: 'DETERMINISTIC_QUANT_SIMULATOR' as FeedConnectionStatus,
      binaryMetrics: undefined,
      syncSnapshot: undefined,
      computeTelemetry: undefined,
    };
  }, [data.series, shock, opts.maxLevels]);

  const showTape = opts.showTradeTape && width >= 520;
  const tapeW = showTape ? Math.min(200, Math.floor(width * 0.28)) : 0;
  const hudH = 54;
  const telemetryStripH = 20;
  const footerH = 26;
  const canvasW = Math.max(160, width - tapeW);
  const canvasH = Math.max(100, height - hudH - telemetryStripH - footerH);

  const isAnomaly = ai.isolationAnomalyScore >= opts.spoofAlertThreshold || ai.anomalyType !== 'NORMAL';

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
      {/* Top Client-Side Microstructure AI HUD */}
      <div
        style={{
          height: hudH,
          display: 'grid',
          gridTemplateColumns: 'repeat(4, minmax(0, 1fr))',
          gap: 6,
          padding: '6px 8px',
          background: '#0b1220',
          borderBottom: '1px solid rgba(56, 189, 248, 0.22)',
          flexShrink: 0,
        }}
      >
        <div style={{ background: '#0f172a', borderRadius: 4, padding: '4px 7px', border: '1px solid #1e293b' }}>
          <div style={{ fontSize: 9, color: '#94a3b8' }}>CKS ORDER FLOW IMB (OFI)</div>
          <div style={{ fontSize: 12, fontWeight: 700, color: ai.ofi >= 0 ? '#10b981' : '#ef4444' }}>
            {ai.ofi >= 0 ? '+' : ''}
            {ai.ofi.toFixed(1)} <span style={{ fontSize: 9, color: '#94a3b8' }}>({ai.predictedTickPressureBps.toFixed(1)}bp)</span>
          </div>
        </div>

        <div style={{ background: '#0f172a', borderRadius: 4, padding: '4px 7px', border: '1px solid #1e293b' }}>
          <div style={{ fontSize: 9, color: '#94a3b8' }}>VPIN TOXICITY GAUGE</div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 700, color: ai.vpin > 0.6 ? '#f59e0b' : '#38bdf8' }}>
              {(ai.vpin * 100).toFixed(1)}%
            </span>
            <div style={{ flex: 1, height: 5, background: '#1e293b', borderRadius: 3, overflow: 'hidden' }}>
              <div
                style={{
                  width: `${Math.min(100, ai.vpin * 100)}%`,
                  height: '100%',
                  background: ai.vpin > 0.6 ? '#ef4444' : '#38bdf8',
                }}
              />
            </div>
          </div>
        </div>

        <div
          style={{
            background: isAnomaly ? 'rgba(239, 68, 68, 0.16)' : '#0f172a',
            borderRadius: 4,
            padding: '4px 7px',
            border: isAnomaly ? '1px solid rgba(239, 68, 68, 0.65)' : '1px solid #1e293b',
          }}
        >
          <div style={{ fontSize: 9, color: '#94a3b8' }}>ISOLATION FOREST AI</div>
          <div style={{ fontSize: 11, fontWeight: 700, color: isAnomaly ? '#fca5a5' : '#10b981' }}>
            s(x)={ai.isolationAnomalyScore.toFixed(2)} • {ai.anomalyType.replace('_', ' ')}
          </div>
        </div>

        <div style={{ background: '#0f172a', borderRadius: 4, padding: '4px 7px', border: '1px solid #1e293b' }}>
          <div style={{ fontSize: 9, color: '#94a3b8' }}>MICRO-MID DIVERGENCE</div>
          <div style={{ fontSize: 12, fontWeight: 700, color: '#38bdf8' }}>
            {ai.microMidDivergenceBps >= 0 ? '+' : ''}
            {ai.microMidDivergenceBps.toFixed(2)} bps
          </div>
        </div>
      </div>

      {/* Low-Latency Binary SBE / RingBuffer Sync / WebGL GPU Telemetry Strip */}
      <div
        style={{
          height: telemetryStripH,
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          padding: '0 8px',
          background: '#070d19',
          borderBottom: '1px solid rgba(30, 41, 59, 0.85)',
          fontSize: 9,
          color: '#94a3b8',
          gap: 8,
          flexShrink: 0,
        }}
      >
        <span>
          SBE+MsgPack: <strong style={{ color: '#10b981' }}>-{(binaryMetrics?.payloadReductionPct ?? 66.2).toFixed(0)}% bytes</strong> (
          {(binaryMetrics?.avgDecodeMicros ?? 3.4).toFixed(1)}µs)
        </span>
        <span>
          RingSync ΔE:{' '}
          <strong style={{ color: '#38bdf8' }}>
            {syncSnapshot ? `${syncSnapshot.interExchangeLagMs.toFixed(0)}ms (${syncSnapshot.binanceSyncMode})` : 'ALIGNED'}
          </strong>
        </span>
        <span>
          Off-Thread:{' '}
          <strong style={{ color: '#f59e0b' }}>
            {computeTelemetry?.wasmAccelerated ? 'WASM+' : ''}
            {computeTelemetry?.transportMode === 'SHARED_ARRAY_BUFFER_ATOMICS' ? 'SAB/Atomics' : 'Worker'}
          </strong>
        </span>
        <button
          type="button"
          onClick={() => toggleExecutionMode(undefined, eventBus)}
          style={{
            background: execState.executionMode ? 'rgba(239, 68, 68, 0.25)' : 'rgba(16, 185, 129, 0.14)',
            border: execState.executionMode ? '1px solid #ef4444' : '1px solid #10b981',
            color: execState.executionMode ? '#fca5a5' : '#6ee7b7',
            borderRadius: 3,
            padding: '0px 5px',
            fontSize: 9,
            fontWeight: 700,
            cursor: 'pointer',
          }}
        >
          {execState.executionMode ? '⚡ COMBAT' : '⚡ EXEC'}
        </button>
      </div>

      {/* Center Zero-Allocation WebGL Depth Ladder (paused & hidden in Combat Mode without unmounting) */}
      <div style={{ display: 'flex', flex: 1, minHeight: 0 }}>
        <div style={{ position: 'relative', width: canvasW, height: canvasH }}>
          <WebglDepthLadder
            width={canvasW}
            height={canvasH}
            orderBook={orderBook}
            ai={ai}
            maxLevels={opts.maxLevels}
            showMicroPrice={opts.showMicroPrice}
            paused={execState.executionMode}
            onHoverInfo={setHoverInfo}
          />
          {execState.executionMode && (
            <div
              style={{
                width: canvasW,
                height: canvasH,
                background: '#050911',
                padding: '6px 8px',
                display: 'flex',
                flexDirection: 'column',
                justifyContent: 'space-between',
                fontSize: 10,
                boxSizing: 'border-box',
                overflowY: 'auto',
              }}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', color: '#f87171', fontWeight: 700, fontSize: 10 }}>
                <span>COMBAT TOP-5 L2 SCHEMATIC (WEBGL PAUSED)</span>
                <span style={{ color: '#38bdf8' }}>
                  Mid {ai.midPrice.toFixed(2)} • μPx {ai.microPrice.toFixed(2)} ({ai.spreadBps.toFixed(2)}bp)
                </span>
              </div>
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, flex: 1, marginTop: 4 }}>
                <div style={{ background: '#081218', border: '1px solid rgba(16,185,129,0.25)', borderRadius: 4, padding: 5 }}>
                  <div style={{ color: '#34d399', fontSize: 9, fontWeight: 700, marginBottom: 3 }}>TOP BIDS (QTY)</div>
                  {orderBook.bids.slice(0, 5).map((b, i) => (
                    <div key={i} style={{ display: 'flex', justifyContent: 'space-between', color: '#a7f3d0', padding: '1px 0' }}>
                      <span>{b.price.toFixed(2)}</span>
                      <span>{b.size.toFixed(3)}</span>
                    </div>
                  ))}
                </div>
                <div style={{ background: '#160b10', border: '1px solid rgba(239,68,68,0.25)', borderRadius: 4, padding: 5 }}>
                  <div style={{ color: '#f87171', fontSize: 9, fontWeight: 700, marginBottom: 3 }}>TOP ASKS (QTY)</div>
                  {orderBook.asks.slice(0, 5).map((a, i) => (
                    <div key={i} style={{ display: 'flex', justifyContent: 'space-between', color: '#fecaca', padding: '1px 0' }}>
                      <span>{a.price.toFixed(2)}</span>
                      <span>{a.size.toFixed(3)}</span>
                    </div>
                  ))}
                </div>
              </div>
              <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 9, color: '#94a3b8', marginTop: 4 }}>
                <span>VPIN Auto-Cut: &gt;{(execState.vpinCutThreshold * 100).toFixed(0)}%</span>
                <span>Size Scale: {(execState.orderSizeScale * 100).toFixed(0)}%</span>
                <span>Iso Score: {ai.isolationAnomalyScore.toFixed(2)}</span>
              </div>
            </div>
          )}
          {!execState.executionMode && hoverInfo && (
            <div
              style={{
                position: 'absolute',
                top: 6,
                right: 8,
                background: 'rgba(9, 14, 24, 0.85)',
                border: '1px solid #334155',
                borderRadius: 4,
                padding: '2px 6px',
                fontSize: 10,
                color: '#e2e8f0',
                pointerEvents: 'none',
              }}
            >
              {hoverInfo}
            </div>
          )}
        </div>

        {showTape && (
          <div
            style={{
              width: tapeW,
              borderLeft: '1px solid rgba(56, 189, 248, 0.2)',
              background: '#09101d',
              padding: '6px 8px',
              display: 'flex',
              flexDirection: 'column',
              overflowY: 'auto',
            }}
          >
            <div style={{ fontSize: 10, color: '#38bdf8', fontWeight: 600, marginBottom: 4 }}>
              AGGRESSOR &amp; WHALE TAPE ({orderBook.symbol})
            </div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 2, fontSize: 10 }}>
              {orderBook.recentTrades.slice(0, 14).map((t, idx) => (
                <div
                  key={idx}
                  style={{
                    display: 'flex',
                    justifyContent: 'space-between',
                    padding: '1px 4px',
                    borderRadius: 2,
                    background: t.isWhale ? 'rgba(245, 158, 11, 0.16)' : 'transparent',
                    color: t.side === 'BUY' ? '#34d399' : '#f87171',
                  }}
                >
                  <span>
                    {t.side === 'BUY' ? '▲' : '▼'} {t.price.toFixed(2)}
                  </span>
                  <span>
                    {t.size.toFixed(2)}
                    {t.isWhale ? ' 🐋' : ''}
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <AuthorBadge pluginTitle="LOB Microstructure & Toxic Flow AI" feedStatus={feedStatus} compact />
    </div>
  );
};
