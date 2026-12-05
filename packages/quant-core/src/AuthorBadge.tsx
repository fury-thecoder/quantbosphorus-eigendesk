import React, { useState } from 'react';
import { GlobalExecutionPortalHost } from './GlobalExecutionPortal';
import { FeedConnectionStatus, STUDENT_ATTRIBUTION } from './types';

export interface AuthorBadgeProps {
  pluginTitle: string;
  feedStatus?: FeedConnectionStatus;
  compact?: boolean;
  isDarkTheme?: boolean;
}

const FEED_LABEL_MAP: Record<FeedConnectionStatus, { text: string; color: string }> = {
  LIVE_BINANCE_DERIBIT_WS: { text: 'LIVE WS: BINANCE + DERIBIT', color: '#10b981' },
  LIVE_BINANCE_WS_SIM_OPTIONS: { text: 'LIVE WS: BINANCE + SVI ENGINE', color: '#22d3ee' },
  DETERMINISTIC_QUANT_SIMULATOR: { text: 'QUANT SIMULATOR: HESTON / HAWKES', color: '#f59e0b' },
  CONNECTING: { text: 'CONNECTING WS...', color: '#94a3b8' },
};

/**
 * Persistent Institutional Attribution Bar & Research Methodology Drawer.
 * Satisfies the mandatory course requirement by visibly displaying
 * Utkan Salkım (2024502090) inside every Grafana plugin UI.
 */
export const AuthorBadge: React.FC<AuthorBadgeProps> = ({
  pluginTitle,
  feedStatus,
  compact = false,
  isDarkTheme = true,
}) => {
  const [showModal, setShowModal] = useState(false);

  const bg = isDarkTheme ? 'rgba(9, 14, 24, 0.92)' : 'rgba(241, 245, 249, 0.96)';
  const border = isDarkTheme ? 'rgba(56, 189, 248, 0.25)' : 'rgba(15, 23, 42, 0.16)';
  const textPrimary = isDarkTheme ? '#e2e8f0' : '#0f172a';
  const textAccent = isDarkTheme ? '#38bdf8' : '#0369a1';
  const feedInfo = feedStatus ? FEED_LABEL_MAP[feedStatus] : null;

  return (
    <>
      <GlobalExecutionPortalHost />
      <div
        data-testid="quantbosphorus-author-badge"
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '8px',
          padding: compact ? '3px 8px' : '4px 10px',
          background: bg,
          borderTop: `1px solid ${border}`,
          fontSize: compact ? '10px' : '11px',
          fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
          color: textPrimary,
          flexShrink: 0,
          flexWrap: 'wrap',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: '50%',
              background: feedInfo ? feedInfo.color : '#38bdf8',
              boxShadow: `0 0 6px ${feedInfo ? feedInfo.color : '#38bdf8'}`,
              display: 'inline-block',
            }}
          />
          <strong style={{ color: textAccent }}>QuantBosphorus</strong>
          <span>|</span>
          <span>
            Developed by <strong>{STUDENT_ATTRIBUTION.studentName}</strong> ({STUDENT_ATTRIBUTION.studentId}) •{' '}
            {STUDENT_ATTRIBUTION.university} MIS 233
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          {feedInfo && (
            <span
              style={{
                padding: '1px 6px',
                borderRadius: '3px',
                border: `1px solid ${feedInfo.color}66`,
                color: feedInfo.color,
                fontSize: '10px',
                fontWeight: 600,
              }}
            >
              {feedInfo.text}
            </span>
          )}
          <button
            type="button"
            onClick={() => setShowModal(true)}
            style={{
              background: 'transparent',
              border: `1px solid ${border}`,
              color: textAccent,
              borderRadius: '3px',
              padding: '1px 6px',
              fontSize: '10px',
              cursor: 'pointer',
              fontFamily: 'inherit',
            }}
          >
            AI &amp; Author Info
          </button>
        </div>
      </div>

      {showModal && (
        <div
          role="dialog"
          aria-label="QuantBosphorus Author and Methodology"
          onClick={() => setShowModal(false)}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 9999,
            background: 'rgba(2, 6, 23, 0.78)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: '16px',
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              maxWidth: 540,
              width: '100%',
              background: '#0b1220',
              border: '1px solid rgba(56, 189, 248, 0.45)',
              borderRadius: 8,
              padding: '18px 20px',
              color: '#e2e8f0',
              fontFamily: 'system-ui, -apple-system, sans-serif',
              boxShadow: '0 20px 50px rgba(0, 0, 0, 0.65)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
              <h4 style={{ margin: 0, color: '#38bdf8', fontSize: 15 }}>
                {STUDENT_ATTRIBUTION.projectName} — {pluginTitle}
              </h4>
              <button
                type="button"
                onClick={() => setShowModal(false)}
                style={{
                  background: '#1e293b',
                  color: '#e2e8f0',
                  border: '1px solid #334155',
                  borderRadius: 4,
                  padding: '2px 8px',
                  cursor: 'pointer',
                }}
              >
                Close
              </button>
            </div>
            <p style={{ margin: '6px 0', fontSize: 13 }}>
              <strong>Student:</strong> {STUDENT_ATTRIBUTION.studentName} ({STUDENT_ATTRIBUTION.studentId})
              <br />
              <strong>Course:</strong> {STUDENT_ATTRIBUTION.course}, {STUDENT_ATTRIBUTION.university} (
              {STUDENT_ATTRIBUTION.term})
            </p>
            <div
              style={{
                marginTop: 10,
                padding: '10px 12px',
                background: '#0f172a',
                borderRadius: 6,
                border: '1px solid #1e293b',
                fontSize: 12,
                lineHeight: 1.55,
              }}
            >
              <strong style={{ color: '#22d3ee' }}>Client-Side Quantitative AI Research Stack:</strong>
              <ul style={{ margin: '6px 0 0 18px', padding: 0 }}>
                <li>Gatheral Raw SVI Calibration &amp; Durrleman Butterfly/Calendar Arbitrage Detector</li>
                <li>Marchenko-Pastur Random Matrix Theory (RMT) Correlation Denoising &amp; Mantegna MST</li>
                <li>Cont-Kukanov-Stoikov Order Flow Imbalance (OFI), VPIN &amp; Online Isolation Forest Spoofing Radar</li>
                <li>Inline WebWorker Heston/Merton Monte Carlo VaR/CVaR &amp; Lopez de Prado Hierarchical Risk Parity (HRP)</li>
              </ul>
            </div>
          </div>
        </div>
      )}
    </>
  );
};

