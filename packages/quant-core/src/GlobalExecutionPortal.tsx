import React, { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  analyzeRealtimeMarketActions,
  answerChatbotBulletQuery,
  fetchLiveMarketAndWebIntel,
  getGlobalExecutionState,
  GlobalExecutionSwitchState,
  RealtimeExecutionMlAnalysis,
  setGlobalExecutionActive,
  setGlobalExecutionSymbol,
  subscribeGlobalExecution,
  toggleGlobalExecution,
} from './globalExecutionEngine';
import { STUDENT_ATTRIBUTION } from './types';
import { WhaleAndMailAlertOverlay } from './WhaleAndMailAlertPortal';

// ============================================================================
// Singleton Portal Lease — ensures strictly ONE Global Switch & Overlay across
// the entire Grafana project even when 5+ panel plugins mount AuthorBadge.
// ============================================================================
let activePortalOwnerId: number | null = null;
let nextPortalHostSeq = 1;
const leaseListeners = new Set<() => void>();

function notifyLeaseListeners(): void {
  leaseListeners.forEach((fn) => fn());
}

function claimOrKeepLease(myId: number): boolean {
  if (activePortalOwnerId === null || activePortalOwnerId === myId) {
    activePortalOwnerId = myId;
    return true;
  }
  return false;
}

function releaseLease(myId: number): void {
  if (activePortalOwnerId === myId) {
    activePortalOwnerId = null;
    notifyLeaseListeners();
  }
}

interface ChatMessageItem {
  id: string;
  role: 'assistant' | 'user';
  title?: string;
  bullets: string[];
  plainSpeechText?: string;
  audioState?: 'idle' | 'playing' | 'played';
  timestamp: number;
}

function fmtPct(v: number): string {
  return `${v >= 0 ? '+' : ''}${v.toFixed(2)}%`;
}

// ============================================================================
// Simple Chart 1: Grouped Horizontal Bar Chart (Current Moment % vs Next 15m %)
// ============================================================================
const ActionBenefitBarChart: React.FC<{ analysis: RealtimeExecutionMlAnalysis }> = ({ analysis }) => {
  const actions = analysis.actions;
  const svgW = 540;
  const rowH = 42;
  const padL = 136;
  const padR = 64;
  const padT = 24;
  const padB = 18;
  const svgH = padT + actions.length * rowH + padB;
  const plotW = svgW - padL - padR;

  const maxAbs = Math.max(
    0.35,
    ...actions.flatMap((a) => [Math.abs(a.nowBenefitPct) + a.errorMarginPct * 0.3, Math.abs(a.min15BenefitPct) + a.errorMarginPct])
  );
  const zeroX = padL + plotW * 0.36;
  const scalePos = (plotW * 0.64) / maxAbs;
  const scaleNeg = (plotW * 0.36) / maxAbs;
  const xOf = (pct: number): number => (pct >= 0 ? zeroX + pct * scalePos : zeroX + pct * scaleNeg);

  return (
    <div style={{ background: '#09101f', border: '1px solid rgba(56,189,248,0.22)', borderRadius: 8, padding: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, flexWrap: 'wrap', gap: 6 }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: '#f8fafc' }}>
          SIMPLE CHART 1 — EXPECTED NET BENEFIT (%) BY TRADE / ACTION
        </span>
        <div style={{ display: 'flex', gap: 10, fontSize: 10, color: '#94a3b8' }}>
          <span style={{ color: '#38bdf8' }}>■ Current Moment (%)</span>
          <span style={{ color: '#10b981' }}>■ Next 15 Minutes (+%)</span>
          <span style={{ color: '#f87171' }}>■ Negative (-%)</span>
        </div>
      </div>

      <svg viewBox={`0 0 ${svgW} ${svgH}`} style={{ width: '100%', height: 'auto', display: 'block', background: '#050914', borderRadius: 6 }}>
        {/* Zero axis */}
        <line x1={zeroX} y1={padT - 6} x2={zeroX} y2={svgH - padB + 4} stroke="rgba(148,163,184,0.45)" strokeWidth={1.1} />
        <text x={zeroX} y={13} textAnchor="middle" fill="#94a3b8" fontSize={9} fontFamily="monospace">0.00%</text>
        <text x={svgW - padR} y={13} textAnchor="end" fill="#34d399" fontSize={9} fontFamily="monospace">+{maxAbs.toFixed(2)}%</text>
        <text x={padL} y={13} textAnchor="start" fill="#f87171" fontSize={9} fontFamily="monospace">-{maxAbs.toFixed(2)}%</text>

        {actions.map((a, idx) => {
          const yTop = padT + idx * rowH;
          const isBest = a.id === analysis.best15mAction.id;
          const nowX = xOf(a.nowBenefitPct);
          const m15X = xOf(a.min15BenefitPct);
          const nowBarX = Math.min(zeroX, nowX);
          const nowBarW = Math.max(2, Math.abs(nowX - zeroX));
          const m15BarX = Math.min(zeroX, m15X);
          const m15BarW = Math.max(2, Math.abs(m15X - zeroX));
          const errLoX = Math.max(padL, xOf(a.min15BenefitPct - a.errorMarginPct));
          const errHiX = Math.min(svgW - padR, xOf(a.min15BenefitPct + a.errorMarginPct));

          return (
            <g key={a.id}>
              {isBest && (
                <rect x={4} y={yTop - 2} width={svgW - 8} height={rowH - 4} rx={4} fill="rgba(16,185,129,0.08)" stroke="rgba(16,185,129,0.28)" />
              )}
              <text x={10} y={yTop + 14} fill={isBest ? '#6ee7b7' : '#e2e8f0'} fontSize={10} fontWeight={isBest ? 700 : 500} fontFamily="ui-monospace, monospace">
                {idx + 1}. {a.shortLabel}
              </text>
              <text x={10} y={yTop + 28} fill="#64748b" fontSize={8.5} fontFamily="ui-monospace, monospace">
                Conf {a.confidencePct}% • ±{a.errorMarginPct.toFixed(2)}%
              </text>

              {/* Current Moment Bar */}
              <rect
                x={nowBarX}
                y={yTop + 5}
                width={nowBarW}
                height={10}
                rx={2}
                fill={a.nowBenefitPct >= 0 ? '#38bdf8' : '#fb7185'}
              />
              <text
                x={a.nowBenefitPct >= 0 ? nowX + 4 : nowX - 4}
                y={yTop + 13}
                textAnchor={a.nowBenefitPct >= 0 ? 'start' : 'end'}
                fill="#7dd3fc"
                fontSize={9}
                fontFamily="monospace"
              >
                Now {fmtPct(a.nowBenefitPct)}
              </text>

              {/* Next 15 Minutes Bar + Error Margin Whisker */}
              <rect
                x={m15BarX}
                y={yTop + 19}
                width={m15BarW}
                height={11}
                rx={2}
                fill={a.min15BenefitPct >= 0 ? '#10b981' : '#ef4444'}
              />
              <line x1={errLoX} y1={yTop + 24.5} x2={errHiX} y2={yTop + 24.5} stroke="#f8fafc" strokeWidth={1.1} opacity={0.7} />
              <line x1={errLoX} y1={yTop + 21.5} x2={errLoX} y2={yTop + 27.5} stroke="#f8fafc" strokeWidth={1.1} opacity={0.7} />
              <line x1={errHiX} y1={yTop + 21.5} x2={errHiX} y2={yTop + 27.5} stroke="#f8fafc" strokeWidth={1.1} opacity={0.7} />
              <text
                x={a.min15BenefitPct >= 0 ? Math.max(m15X, errHiX) + 4 : Math.min(m15X, errLoX) - 4}
                y={yTop + 28}
                textAnchor={a.min15BenefitPct >= 0 ? 'start' : 'end'}
                fill={a.min15BenefitPct >= 0 ? '#6ee7b7' : '#fca5a5'}
                fontSize={9.5}
                fontWeight={700}
                fontFamily="monospace"
              >
                15m {fmtPct(a.min15BenefitPct)}
              </text>
            </g>
          );
        })}
      </svg>
    </div>
  );
};

// ============================================================================
// Simple Chart 2: 0 to +15 Minute Expected Benefit Trajectory Line Chart
// ============================================================================
const Horizon15mCurveChart: React.FC<{ analysis: RealtimeExecutionMlAnalysis }> = ({ analysis }) => {
  const top3 = analysis.actions.slice(0, 3);
  const colors = ['#10b981', '#38bdf8', '#f59e0b'];
  const svgW = 540;
  const svgH = 188;
  const padL = 48;
  const padR = 16;
  const padT = 16;
  const padB = 26;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;

  const allVals = top3.flatMap((a) => [
    ...a.curvePct,
    ...a.curvePct.map((v) => v + a.errorMarginPct * 0.6),
    ...a.curvePct.map((v) => v - a.errorMarginPct * 0.6),
    0,
  ]);
  const minY = Math.min(...allVals, -0.15);
  const maxY = Math.max(...allVals, 0.25);
  const spanY = Math.max(0.1, maxY - minY);

  const xOfIdx = (i: number) => padL + (i / 5) * plotW;
  const yOfVal = (v: number) => padT + (1 - (v - minY) / spanY) * plotH;

  // Confidence band around #1 best action
  const best = top3[0];
  const bandPts = best
    ? [
        ...best.curvePct.map((v, i) => `${xOfIdx(i).toFixed(1)},${yOfVal(v + best.errorMarginPct * (0.25 + 0.75 * (i / 5))).toFixed(1)}`),
        ...best.curvePct
          .slice()
          .reverse()
          .map((v, revI) => {
            const i = 5 - revI;
            return `${xOfIdx(i).toFixed(1)},${yOfVal(v - best.errorMarginPct * (0.25 + 0.75 * (i / 5))).toFixed(1)}`;
          }),
      ].join(' ')
    : '';

  return (
    <div style={{ background: '#09101f', border: '1px solid rgba(56,189,248,0.22)', borderRadius: 8, padding: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 6, flexWrap: 'wrap', gap: 6 }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: '#f8fafc' }}>
          SIMPLE CHART 2 — PROJECTED % BENEFIT CURVE (NOW → +15 MINUTES)
        </span>
        <div style={{ display: 'flex', gap: 10, fontSize: 10 }}>
          {top3.map((a, i) => (
            <span key={a.id} style={{ color: colors[i] }}>
              ━ #{i + 1} {a.shortLabel}
            </span>
          ))}
        </div>
      </div>

      <svg viewBox={`0 0 ${svgW} ${svgH}`} style={{ width: '100%', height: 'auto', display: 'block', background: '#050914', borderRadius: 6 }}>
        {/* Zero reference line */}
        <line x1={padL} y1={yOfVal(0)} x2={svgW - padR} y2={yOfVal(0)} stroke="rgba(148,163,184,0.38)" strokeDasharray="4 3" />

        {/* Y axis ticks */}
        {[maxY, (maxY + minY) / 2, minY].map((val, idx) => (
          <g key={idx}>
            <line x1={padL} y1={yOfVal(val)} x2={svgW - padR} y2={yOfVal(val)} stroke="rgba(148,163,184,0.12)" />
            <text x={padL - 5} y={yOfVal(val) + 3} textAnchor="end" fill="#94a3b8" fontSize={9} fontFamily="monospace">
              {fmtPct(val)}
            </text>
          </g>
        ))}

        {/* Shaded minimized error-margin band around #1 trade */}
        {bandPts && <polygon points={bandPts} fill="rgba(16,185,129,0.14)" />}

        {/* Top 3 Action Benefit Trajectories */}
        {top3.map((a, idx) => {
          const pts = a.curvePct.map((v, k) => `${xOfIdx(k).toFixed(1)},${yOfVal(v).toFixed(1)}`).join(' ');
          return (
            <g key={a.id}>
              <polyline fill="none" stroke={colors[idx]} strokeWidth={idx === 0 ? 2.4 : 1.6} points={pts} />
              {a.curvePct.map((v, k) => (
                <circle key={k} cx={xOfIdx(k)} cy={yOfVal(v)} r={idx === 0 ? 3 : 2.2} fill={colors[idx]} />
              ))}
            </g>
          );
        })}

        {/* X axis labels: Now .. +15m */}
        {analysis.horizonLabels.map((lbl, i) => (
          <text key={lbl} x={xOfIdx(i)} y={svgH - 7} textAnchor="middle" fill="#94a3b8" fontSize={9.5} fontFamily="monospace">
            {lbl}
          </text>
        ))}
      </svg>

      {/* Plain-English Concise Action Rationales */}
      <div style={{ marginTop: 8, display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11 }}>
        {top3.map((a, idx) => (
          <div
            key={a.id}
            style={{
              display: 'flex',
              justifyContent: 'space-between',
              gap: 8,
              padding: '4px 8px',
              background: '#060c1a',
              borderLeft: `3px solid ${colors[idx]}`,
              borderRadius: 4,
            }}
          >
            <span style={{ color: '#cbd5e1' }}>
              <strong style={{ color: colors[idx] }}>#{idx + 1} {a.title}:</strong> {a.reason}
            </span>
            <span style={{ color: '#f8fafc', fontWeight: 700, whiteSpace: 'nowrap', fontFamily: 'monospace' }}>
              Now {fmtPct(a.nowBenefitPct)} | 15m {fmtPct(a.min15BenefitPct)}
            </span>
          </div>
        ))}
      </div>
    </div>
  );
};

// ============================================================================
// Global Execution Switch + Full-Project Execution AI Chatbot & Charts Overlay
// ============================================================================
export const GlobalExecutionPortalHost: React.FC = () => {
  const hostIdRef = useRef<number>(nextPortalHostSeq++);
  const [isOwner, setIsOwner] = useState<boolean>(() => claimOrKeepLease(hostIdRef.current));
  const [switchState, setSwitchState] = useState<GlobalExecutionSwitchState>(getGlobalExecutionState);
  const [analysis, setAnalysis] = useState<RealtimeExecutionMlAnalysis | null>(null);
  const [loadingIntel, setLoadingIntel] = useState<boolean>(false);
  const [messages, setMessages] = useState<ChatMessageItem[]>([]);
  const [chatInput, setChatInput] = useState<string>('');
  const latestAnalysisRef = useRef<RealtimeExecutionMlAnalysis | null>(null);

  useEffect(() => {
    const myId = hostIdRef.current;
    const syncLease = () => setIsOwner(claimOrKeepLease(myId));
    leaseListeners.add(syncLease);
    syncLease();
    return () => {
      leaseListeners.delete(syncLease);
      releaseLease(myId);
    };
  }, []);

  useEffect(() => {
    return subscribeGlobalExecution((next) => setSwitchState(next));
  }, []);

  const stopSpeech = () => {
    if (typeof window !== 'undefined' && typeof window.speechSynthesis !== 'undefined') {
      try {
        window.speechSynthesis.cancel();
      } catch {
        // ignore
      }
    }
  };

  // Speak the written summary aloud STRICTLY ONCE when the user explicitly clicks the confirmation button
  const handlePlaySummaryOnce = (msgId: string, speechText: string) => {
    if (typeof window === 'undefined' || typeof window.speechSynthesis === 'undefined') {
      setMessages((prev) =>
        prev.map((m) => (m.id === msgId ? { ...m, audioState: 'played' } : m))
      );
      return;
    }

    stopSpeech();
    setMessages((prev) =>
      prev.map((m) => (m.id === msgId ? { ...m, audioState: 'playing' } : m.audioState === 'playing' ? { ...m, audioState: 'idle' } : m))
    );

    try {
      const UtteranceCtor =
        typeof SpeechSynthesisUtterance !== 'undefined'
          ? SpeechSynthesisUtterance
          : (window as unknown as { SpeechSynthesisUtterance?: typeof SpeechSynthesisUtterance }).SpeechSynthesisUtterance;
      const utt = UtteranceCtor ? new UtteranceCtor(speechText) : ({ text: speechText } as SpeechSynthesisUtterance);
      utt.rate = 1.02;
      utt.pitch = 1.0;
      utt.onend = () => {
        setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, audioState: 'played' } : m)));
      };
      utt.onerror = () => {
        setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, audioState: 'played' } : m)));
      };
      window.speechSynthesis.speak(utt);
    } catch {
      setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, audioState: 'played' } : m)));
    }
  };

  const handleStopAudio = (msgId: string) => {
    stopSpeech();
    setMessages((prev) => prev.map((m) => (m.id === msgId ? { ...m, audioState: 'idle' } : m)));
  };

  const runFullSearchAndMl = async (symbol: string, appendSummaryMessage: boolean) => {
    setLoadingIntel(true);
    try {
      const intel = await fetchLiveMarketAndWebIntel(symbol);
      const result = analyzeRealtimeMarketActions(intel);
      latestAnalysisRef.current = result;
      setAnalysis(result);

      if (appendSummaryMessage) {
        const msgId = `summary-${Date.now()}`;
        setMessages([
          {
            id: msgId,
            role: 'assistant',
            title: `LIVE MARKET & WEB SEARCH SUMMARY (${result.symbol})`,
            bullets: result.bullets,
            plainSpeechText: result.plainSpeechText,
            audioState: 'idle',
            timestamp: Date.now(),
          },
        ]);
      }
    } finally {
      setLoadingIntel(false);
    }
  };

  // Activate Chatbot + Market/Web Search + Real-Time 1.2s ML Loop whenever Global Switch turns ON
  useEffect(() => {
    if (!isOwner) return;
    if (!switchState.active) {
      stopSpeech();
      return;
    }

    let cancelled = false;
    void runFullSearchAndMl(switchState.symbol, true);

    const liveTimer = setInterval(async () => {
      if (cancelled) return;
      const intel = await fetchLiveMarketAndWebIntel(switchState.symbol);
      if (cancelled) return;
      const nextAnalysis = analyzeRealtimeMarketActions(intel);
      latestAnalysisRef.current = nextAnalysis;
      setAnalysis(nextAnalysis);
    }, 1500);

    return () => {
      cancelled = true;
      clearInterval(liveTimer);
      stopSpeech();
    };
  }, [isOwner, switchState.active, switchState.symbol]);

  const handleAskChatbot = (rawQuestion: string) => {
    const q = rawQuestion.trim();
    if (!q) return;
    const current = latestAnalysisRef.current;
    const userMsg: ChatMessageItem = {
      id: `user-${Date.now()}`,
      role: 'user',
      bullets: [q],
      timestamp: Date.now(),
    };
    if (!current) {
      setMessages((prev) => [...prev, userMsg]);
      setChatInput('');
      return;
    }
    const ans = answerChatbotBulletQuery(q, current);
    const botMsg: ChatMessageItem = {
      id: `bot-${Date.now() + 1}`,
      role: 'assistant',
      title: 'EXECUTION AI BULLET RESPONSE',
      bullets: ans.bullets,
      plainSpeechText: ans.plainSpeechText,
      audioState: 'idle',
      timestamp: Date.now(),
    };
    setMessages((prev) => [...prev, userMsg, botMsg]);
    setChatInput('');
  };

  if (!isOwner || typeof document === 'undefined' || !document.body) {
    return null;
  }

  const content = (
    <>
      {/* 0. Project-Wide Little Whale Alerts (with Whale Icon) & Registered Gmail Action Notifier */}
      <WhaleAndMailAlertOverlay executionModeActive={switchState.active} />

      {/* 1. Single Project-Wide Global Execution Switch (always accessible when OFF) */}
      {!switchState.active && (
        <button
          type="button"
          data-testid="global-execution-switch"
          onClick={() => toggleGlobalExecution()}
          style={{
            position: 'fixed',
            bottom: 18,
            right: 22,
            zIndex: 10030,
            display: 'flex',
            alignItems: 'center',
            gap: 8,
            padding: '9px 15px',
            borderRadius: 999,
            background: 'linear-gradient(135deg, #0b1326 0%, #0e223d 100%)',
            border: '1.5px solid #38bdf8',
            color: '#e0f2fe',
            fontSize: 12,
            fontWeight: 700,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            boxShadow: '0 8px 28px rgba(2, 6, 23, 0.72), 0 0 14px rgba(56, 189, 248, 0.35)',
            cursor: 'pointer',
          }}
        >
          <span
            style={{
              width: 9,
              height: 9,
              borderRadius: '50%',
              background: '#10b981',
              boxShadow: '0 0 8px #10b981',
              display: 'inline-block',
            }}
          />
          ⚡ GLOBAL EXECUTION AI: OFF
        </button>
      )}

      {/* 2. Full-Project Global Execution Takeover (Surpasses & Suspends ALL Background Diagrams) */}
      {switchState.active && (
        <div
          data-testid="global-execution-overlay"
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 10025,
            background: '#040812',
            color: '#e2e8f0',
            display: 'flex',
            flexDirection: 'column',
            fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
            overflow: 'hidden',
          }}
        >
          {/* Global Top Control Bar */}
          <div
            style={{
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              padding: '10px 18px',
              background: '#091122',
              borderBottom: '1px solid rgba(56, 189, 248, 0.32)',
              gap: 10,
              flexWrap: 'wrap',
              flexShrink: 0,
            }}
          >
            <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
              <span style={{ fontSize: 14, fontWeight: 800, color: '#38bdf8', letterSpacing: 0.4 }}>
                ⚡ EIGENDESK GLOBAL EXECUTION AI
              </span>
              <span
                style={{
                  fontSize: 10,
                  fontWeight: 700,
                  padding: '3px 9px',
                  borderRadius: 999,
                  background: 'rgba(245, 158, 11, 0.16)',
                  border: '1px solid rgba(245, 158, 11, 0.55)',
                  color: '#fbbf24',
                  fontFamily: 'ui-monospace, monospace',
                }}
              >
                ⏸ ALL BACKGROUND DIAGRAMS SUSPENDED &amp; PAUSED
              </span>
              {analysis && (
                <span style={{ fontSize: 11, color: '#94a3b8', fontFamily: 'ui-monospace, monospace' }}>
                  ML Latency: <strong style={{ color: '#34d399' }}>{analysis.computeLatencyMs} ms</strong> • Error Margin:{' '}
                  <strong style={{ color: '#38bdf8' }}>±{analysis.errorMargin15mPct.toFixed(2)}%</strong> • Source:{' '}
                  <strong style={{ color: '#e2e8f0' }}>{analysis.intel.dataSource}</strong>
                </span>
              )}
            </div>

            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <select
                aria-label="Execution Symbol"
                value={switchState.symbol}
                onChange={(e) => setGlobalExecutionSymbol(e.target.value)}
                style={{
                  background: '#0f172a',
                  color: '#f8fafc',
                  border: '1px solid #334155',
                  borderRadius: 6,
                  padding: '5px 8px',
                  fontSize: 11,
                  fontFamily: 'ui-monospace, monospace',
                }}
              >
                <option value="BTCUSDT">BTCUSDT</option>
                <option value="ETHUSDT">ETHUSDT</option>
                <option value="SOLUSDT">SOLUSDT</option>
                <option value="BNBUSDT">BNBUSDT</option>
              </select>

              <button
                type="button"
                onClick={() => void runFullSearchAndMl(switchState.symbol, true)}
                style={{
                  background: '#0c4a6e',
                  border: '1px solid #38bdf8',
                  color: '#e0f2fe',
                  borderRadius: 6,
                  padding: '5px 10px',
                  fontSize: 11,
                  fontWeight: 600,
                  cursor: 'pointer',
                }}
              >
                {loadingIntel ? 'Searching...' : '↻ Re-Scan Market & Web'}
              </button>

              <button
                type="button"
                data-testid="global-execution-switch"
                onClick={() => setGlobalExecutionActive(false)}
                style={{
                  background: 'rgba(239, 68, 68, 0.22)',
                  border: '1.5px solid #ef4444',
                  color: '#fecaca',
                  borderRadius: 6,
                  padding: '5px 12px',
                  fontSize: 11,
                  fontWeight: 700,
                  cursor: 'pointer',
                  fontFamily: 'ui-monospace, monospace',
                }}
              >
                ✕ EXIT EXECUTION MODE (RESUME DIAGRAMS)
              </button>
            </div>
          </div>

          {/* Main 2-Column Workspace: Left = Bullet Chatbot + Audio Confirm | Right = Real-Time 0-15m Benefit Charts */}
          <div
            style={{
              flex: 1,
              minHeight: 0,
              display: 'grid',
              gridTemplateColumns: 'minmax(340px, 0.92fr) minmax(420px, 1.25fr)',
              gap: 14,
              padding: 14,
              overflow: 'hidden',
            }}
          >
            {/* LEFT COLUMN: Market & Web Search ML Chatbot + Small 1-Shot Audio Confirmation Button */}
            <div
              style={{
                background: '#080e1c',
                border: '1px solid rgba(56, 189, 248, 0.24)',
                borderRadius: 10,
                display: 'flex',
                flexDirection: 'column',
                minHeight: 0,
                overflow: 'hidden',
              }}
            >
              <div
                style={{
                  padding: '9px 12px',
                  background: '#0b1428',
                  borderBottom: '1px solid rgba(56, 189, 248, 0.2)',
                  display: 'flex',
                  justifyContent: 'space-between',
                  alignItems: 'center',
                }}
              >
                <span style={{ fontSize: 12, fontWeight: 700, color: '#f8fafc' }}>
                  EXECUTION AI CHATBOT — STRICT BULLET SUMMARY (MARKET + WEB + ML)
                </span>
                <span style={{ fontSize: 10, color: '#34d399', fontFamily: 'monospace' }}>LIVE</span>
              </div>

              <div
                style={{
                  flex: 1,
                  overflowY: 'auto',
                  padding: 12,
                  display: 'flex',
                  flexDirection: 'column',
                  gap: 12,
                }}
              >
                {messages.length === 0 && (
                  <div style={{ fontSize: 12, color: '#94a3b8' }}>
                    Scanning live market order books, web catalysts, and running Kalman-Ridge ML...
                  </div>
                )}

                {messages.map((msg) => (
                  <div
                    key={msg.id}
                    style={{
                      background: msg.role === 'assistant' ? '#0d172c' : '#13243e',
                      border:
                        msg.role === 'assistant'
                          ? '1px solid rgba(56, 189, 248, 0.28)'
                          : '1px solid rgba(148, 163, 184, 0.25)',
                      borderRadius: 8,
                      padding: '10px 12px',
                    }}
                  >
                    {msg.title && (
                      <div style={{ fontSize: 10, fontWeight: 700, color: '#38bdf8', marginBottom: 6, fontFamily: 'monospace' }}>
                        {msg.title}
                      </div>
                    )}
                    <ul style={{ margin: 0, paddingLeft: 18, fontSize: 12, lineHeight: 1.55, color: '#e2e8f0' }}>
                      {msg.bullets.map((b, i) => (
                        <li key={i} style={{ marginBottom: 4 }}>
                          {b}
                        </li>
                      ))}
                    </ul>

                    {/* Spec #3: Small Confirmation Prompt & 1-Shot Audio Playback Button */}
                    {msg.role === 'assistant' && msg.plainSpeechText && (
                      <div
                        style={{
                          marginTop: 8,
                          paddingTop: 7,
                          borderTop: '1px solid rgba(148, 163, 184, 0.16)',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'space-between',
                          gap: 8,
                          flexWrap: 'wrap',
                        }}
                      >
                        <span style={{ fontSize: 10.5, color: '#94a3b8' }}>
                          Would you like to receive this summary in audio?
                        </span>
                        {msg.audioState === 'playing' ? (
                          <button
                            type="button"
                            onClick={() => handleStopAudio(msg.id)}
                            style={{
                              fontSize: 10,
                              fontWeight: 700,
                              padding: '3px 8px',
                              borderRadius: 5,
                              background: 'rgba(239,68,68,0.2)',
                              border: '1px solid #ef4444',
                              color: '#fecaca',
                              cursor: 'pointer',
                            }}
                          >
                            ⏹ Stop Audio
                          </button>
                        ) : (
                          <button
                            type="button"
                            data-testid="audio-confirm-play-btn"
                            disabled={msg.audioState === 'played'}
                            onClick={() => handlePlaySummaryOnce(msg.id, msg.plainSpeechText!)}
                            style={{
                              fontSize: 10,
                              fontWeight: 700,
                              padding: '3px 9px',
                              borderRadius: 5,
                              background:
                                msg.audioState === 'played' ? 'rgba(16,185,129,0.16)' : 'rgba(56,189,248,0.18)',
                              border:
                                msg.audioState === 'played'
                                  ? '1px solid rgba(16,185,129,0.5)'
                                  : '1px solid rgba(56,189,248,0.6)',
                              color: msg.audioState === 'played' ? '#6ee7b7' : '#e0f2fe',
                              cursor: msg.audioState === 'played' ? 'default' : 'pointer',
                            }}
                          >
                            {msg.audioState === 'played' ? '✓ Played Aloud (1×)' : '🔊 Yes, Play Audio Once'}
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                ))}
              </div>

              {/* Quick Query Chips + Chat Input */}
              <div style={{ padding: '8px 12px', borderTop: '1px solid rgba(56,189,248,0.18)', background: '#070c18' }}>
                <div style={{ display: 'flex', gap: 6, marginBottom: 6, flexWrap: 'wrap' }}>
                  {['Best 15m Trades & % Benefit', 'Risk & Error Margin', 'Latest Web Catalysts'].map((q) => (
                    <button
                      key={q}
                      type="button"
                      onClick={() => handleAskChatbot(q)}
                      style={{
                        fontSize: 10,
                        padding: '2px 7px',
                        borderRadius: 4,
                        background: '#0f172a',
                        border: '1px solid #334155',
                        color: '#93c5fd',
                        cursor: 'pointer',
                      }}
                    >
                      {q}
                    </button>
                  ))}
                </div>
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    handleAskChatbot(chatInput);
                  }}
                  style={{ display: 'flex', gap: 6 }}
                >
                  <input
                    type="text"
                    value={chatInput}
                    onChange={(e) => setChatInput(e.target.value)}
                    placeholder="Ask for bullet-point trade benefits, risk, or live web catalysts..."
                    style={{
                      flex: 1,
                      background: '#0f172a',
                      border: '1px solid #334155',
                      borderRadius: 6,
                      padding: '6px 10px',
                      color: '#f8fafc',
                      fontSize: 12,
                    }}
                  />
                  <button
                    type="submit"
                    style={{
                      background: '#0284c7',
                      border: 'none',
                      borderRadius: 6,
                      padding: '6px 12px',
                      color: '#ffffff',
                      fontSize: 12,
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    Ask
                  </button>
                </form>
              </div>
            </div>

            {/* RIGHT COLUMN (CORE BACKBONE): Real-Time Low-Latency Market Analysis & Simple 0-15m Benefit Charts */}
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10, minHeight: 0, overflowY: 'auto' }}>
              {analysis ? (
                <>
                  {/* Top Real-Time Precision KPI Strip */}
                  <div style={{ display: 'grid', gridTemplateColumns: 'repeat(4, minmax(0, 1fr))', gap: 8 }}>
                    <div style={{ background: '#09101f', border: '1px solid rgba(56,189,248,0.22)', borderRadius: 8, padding: '8px 10px' }}>
                      <div style={{ fontSize: 9.5, color: '#94a3b8' }}>LIVE SPOT ({analysis.symbol})</div>
                      <div style={{ fontSize: 15, fontWeight: 800, color: '#f8fafc', fontFamily: 'monospace' }}>
                        ${analysis.intel.spotPrice.toLocaleString('en-US', { maximumFractionDigits: 2 })}
                      </div>
                      <div style={{ fontSize: 10, color: analysis.intel.change24hPct >= 0 ? '#34d399' : '#f87171' }}>
                        24h {fmtPct(analysis.intel.change24hPct)}
                      </div>
                    </div>

                    <div style={{ background: '#09101f', border: '1px solid rgba(56,189,248,0.22)', borderRadius: 8, padding: '8px 10px' }}>
                      <div style={{ fontSize: 9.5, color: '#94a3b8' }}>BEST NOW ACTION</div>
                      <div style={{ fontSize: 15, fontWeight: 800, color: '#38bdf8', fontFamily: 'monospace' }}>
                        {fmtPct(analysis.bestNowAction.nowBenefitPct)}
                      </div>
                      <div style={{ fontSize: 10, color: '#cbd5e1', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {analysis.bestNowAction.shortLabel} (±{analysis.errorMarginNowPct.toFixed(2)}%)
                      </div>
                    </div>

                    <div style={{ background: '#09101f', border: '1px solid rgba(16,185,129,0.45)', borderRadius: 8, padding: '8px 10px' }}>
                      <div style={{ fontSize: 9.5, color: '#94a3b8' }}>BEST NEXT 15-MIN ACTION</div>
                      <div style={{ fontSize: 15, fontWeight: 800, color: '#34d399', fontFamily: 'monospace' }}>
                        {fmtPct(analysis.best15mAction.min15BenefitPct)}
                      </div>
                      <div style={{ fontSize: 10, color: '#6ee7b7', whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis' }}>
                        {analysis.best15mAction.shortLabel} (±{analysis.best15mAction.errorMarginPct.toFixed(2)}%)
                      </div>
                    </div>

                    <div style={{ background: '#09101f', border: '1px solid rgba(56,189,248,0.22)', borderRadius: 8, padding: '8px 10px' }}>
                      <div style={{ fontSize: 9.5, color: '#94a3b8' }}>KALMAN + RIDGE ML</div>
                      <div style={{ fontSize: 15, fontWeight: 800, color: analysis.fused15mReturnPct >= 0 ? '#34d399' : '#f87171', fontFamily: 'monospace' }}>
                        {fmtPct(analysis.fused15mReturnPct)}
                      </div>
                      <div style={{ fontSize: 10, color: '#94a3b8' }}>
                        {analysis.computeLatencyMs} ms • ±{analysis.errorMargin15mPct.toFixed(2)}% err
                      </div>
                    </div>
                  </div>

                  {/* Simple Chart 1: Current Moment vs Next 15 Minutes % Benefit Bars */}
                  <ActionBenefitBarChart analysis={analysis} />

                  {/* Simple Chart 2: 0 to +15 Minute Trajectory Curves with Error Band */}
                  <Horizon15mCurveChart analysis={analysis} />
                </>
              ) : (
                <div style={{ padding: 20, color: '#94a3b8', fontSize: 13 }}>
                  Initializing real-time Kalman + Ridge ML benefit charts...
                </div>
              )}
            </div>
          </div>

          {/* Persistent Mandatory Attribution Footer */}
          <div
            style={{
              padding: '6px 18px',
              background: '#070d1c',
              borderTop: '1px solid rgba(56,189,248,0.2)',
              display: 'flex',
              justifyContent: 'space-between',
              fontSize: 11,
              color: '#94a3b8',
              fontFamily: 'ui-monospace, monospace',
              flexShrink: 0,
            }}
          >
            <span>
              <strong style={{ color: '#38bdf8' }}>QuantBosphorus Global Execution AI</strong> | Developed by{' '}
              <strong style={{ color: '#e2e8f0' }}>{STUDENT_ATTRIBUTION.studentName}</strong> ({STUDENT_ATTRIBUTION.studentId}) •{' '}
              {STUDENT_ATTRIBUTION.university} MIS 233
            </span>
            <span>All background Grafana charts suspended until Execution Mode exits</span>
          </div>
        </div>
      )}
    </>
  );

  return createPortal(content, document.body);
};

