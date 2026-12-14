import React, { useEffect, useState } from 'react';
import {
  dismissWhaleToast,
  formatUsdCompact,
  getEmailNotificationHistory,
  getGmailAlertConfig,
  getWhaleAlertConfig,
  GmailAlertSnapshot,
  hasSessionSmtpAppPassword,
  ingestCandidateWhaleTrade,
  isValidEmailAddress,
  pruneExpiredWhaleToasts,
  sendTestGmailNotification,
  setSessionSmtpAppPassword,
  subscribeGmailAlerts,
  subscribeWhaleAlerts,
  updateGmailAlertConfig,
  updateWhaleAlertConfig,
  WhaleAlertSnapshot,
  WhaleTier,
} from './marketAlertEngine';

/** Crisp geometric SVG Whale Icon (body, fluke tail, eye, and water spout). */
export const WhaleSvgIcon: React.FC<{
  color: string;
  size?: number;
  testId?: string;
}> = ({ color, size = 24, testId = 'whale-alert-icon' }) => (
  <svg
    data-testid={testId}
    width={size}
    height={size}
    viewBox="0 0 32 32"
    fill="none"
    xmlns="http://www.w3.org/2000/svg"
    aria-label="Whale Icon"
    style={{ flexShrink: 0, display: 'block' }}
  >
    {/* Water spout droplets */}
    <path
      d="M14 9.5C14 6.5 11.8 5 10 5.5M14 9.5C14 6.5 16.2 5 18 5.5"
      stroke={color}
      strokeWidth="1.8"
      strokeLinecap="round"
    />
    {/* Whale body + curved tail fluke */}
    <path
      d="M5 18.5C5 13.8 9.2 10.5 15.2 10.5C20.2 10.5 23.6 13.2 24.4 16.9C25.8 16.7 27.6 15.2 28.4 13.4C29 15.5 28.6 17.8 27.2 19.3C28.3 20.1 29.2 21.1 29.6 22.4C27.5 22.3 25.8 21.6 24.4 20.3C22.8 22.6 19.6 24 14.8 24C8.9 24 5 21.8 5 18.5Z"
      fill={color}
      fillOpacity="0.22"
      stroke={color}
      strokeWidth="1.8"
      strokeLinejoin="round"
    />
    {/* Belly curve & eye */}
    <path d="M6.4 20.4C9.5 21.4 13.4 21.4 17 20.4" stroke={color} strokeWidth="1.2" strokeOpacity="0.65" />
    <circle cx="10.2" cy="16.4" r="1.25" fill={color} />
  </svg>
);

function tierAccent(side: 'BUY' | 'SELL', tier: WhaleTier): { color: string; bg: string; border: string; label: string } {
  if (tier === 'LEVIATHAN') {
    return {
      color: '#fbbf24',
      bg: 'rgba(245, 158, 11, 0.16)',
      border: 'rgba(251, 191, 36, 0.72)',
      label: `LEVIATHAN ${side}`,
    };
  }
  if (side === 'BUY') {
    return {
      color: '#34d399',
      bg: 'rgba(16, 185, 129, 0.14)',
      border: tier === 'MEGA_WHALE' ? 'rgba(52, 211, 153, 0.85)' : 'rgba(52, 211, 153, 0.55)',
      label: tier === 'MEGA_WHALE' ? 'MEGA WHALE BUY' : 'WHALE BUY',
    };
  }
  return {
    color: '#fb7185',
    bg: 'rgba(244, 63, 94, 0.15)',
    border: tier === 'MEGA_WHALE' ? 'rgba(251, 113, 133, 0.85)' : 'rgba(251, 113, 133, 0.58)',
    label: tier === 'MEGA_WHALE' ? 'MEGA WHALE SELL' : 'WHALE SELL',
  };
}

/**
 * Project-wide Whale Transaction Toast Stack + Dock Controls + Gmail Action Notifications Drawer.
 * Rendered inside GlobalExecutionPortalHost's singleton document.body portal.
 */
export const WhaleAndMailAlertOverlay: React.FC<{ executionModeActive: boolean }> = ({
  executionModeActive,
}) => {
  const [whaleState, setWhaleState] = useState<WhaleAlertSnapshot>(() => ({
    activeToasts: [],
    history: [],
    config: getWhaleAlertConfig(),
  }));
  const [gmailState, setGmailState] = useState<GmailAlertSnapshot>(() => ({
    config: getGmailAlertConfig(),
    hasSessionAppPassword: hasSessionSmtpAppPassword(),
    history: getEmailNotificationHistory(),
  }));

  const [showWhalePopover, setShowWhalePopover] = useState(false);
  const [showGmailModal, setShowGmailModal] = useState(false);

  // Local form state for Gmail modal
  const [recipientInput, setRecipientInput] = useState(gmailState.config.recipientEmail);
  const [senderInput, setSenderInput] = useState(gmailState.config.senderEmail);
  const [appPasswordInput, setAppPasswordInput] = useState('');
  const [cooldownInput, setCooldownInput] = useState(String(gmailState.config.cooldownSeconds));
  const [saveNotice, setSaveNotice] = useState('');
  const [sendingTest, setSendingTest] = useState(false);

  useEffect(() => {
    const u1 = subscribeWhaleAlerts((snap) => setWhaleState(snap));
    const u2 = subscribeGmailAlerts((snap) => {
      setGmailState(snap);
      setRecipientInput((prev) => (prev === '' && snap.config.recipientEmail ? snap.config.recipientEmail : prev));
      setSenderInput((prev) => (prev === '' && snap.config.senderEmail ? snap.config.senderEmail : prev));
    });
    return () => {
      u1();
      u2();
    };
  }, []);

  // Only keep a toast-expiry timer alive while at least one toast is visible (zero idle timers)
  useEffect(() => {
    if (whaleState.activeToasts.length === 0) return;
    const timer = setInterval(() => {
      pruneExpiredWhaleToasts(Date.now());
    }, 600);
    return () => clearInterval(timer);
  }, [whaleState.activeToasts.length]);

  const isGmailRegistered = isValidEmailAddress(gmailState.config.recipientEmail) && gmailState.config.enabled;

  const handleSaveGmail = () => {
    const cleanRecipient = recipientInput.trim();
    if (!isValidEmailAddress(cleanRecipient)) {
      setSaveNotice('Please enter a valid Gmail address (e.g. name@gmail.com).');
      return;
    }
    if (appPasswordInput.trim()) {
      setSessionSmtpAppPassword(appPasswordInput.trim());
    }
    updateGmailAlertConfig({
      enabled: true,
      recipientEmail: cleanRecipient,
      senderEmail: senderInput.trim() || cleanRecipient,
      cooldownSeconds: Math.max(5, Number(cooldownInput) || 60),
    });
    setSaveNotice(
      appPasswordInput.trim() || gmailState.hasSessionAppPassword
        ? `Saved ${cleanRecipient} with live Gmail SMTP TLS credentials (session memory only).`
        : `Registered ${cleanRecipient}. Add a 16-char Google App Password anytime for live inbox SMTP.`
    );
  };

  const handleSendTestEmail = async () => {
    const target = (recipientInput.trim() || gmailState.config.recipientEmail).trim();
    if (!isValidEmailAddress(target)) {
      setSaveNotice('Enter a valid Gmail address before sending a test email.');
      return;
    }
    setSendingTest(true);
    setSaveNotice('');
    try {
      if (appPasswordInput.trim()) {
        setSessionSmtpAppPassword(appPasswordInput.trim());
      }
      updateGmailAlertConfig({
        enabled: true,
        recipientEmail: target,
        senderEmail: senderInput.trim() || target,
        cooldownSeconds: Math.max(5, Number(cooldownInput) || 60),
      });
      const rec = await sendTestGmailNotification(target, appPasswordInput.trim() || undefined);
      setSaveNotice(`${rec.deliveryStatus}: ${rec.statusDetail}`);
    } finally {
      setSendingTest(false);
    }
  };

  const handleSimulateWhale = () => {
    const side = Math.random() > 0.45 ? 'BUY' : 'SELL';
    const px = 94850 + (Math.random() - 0.5) * 420;
    const usd = 180_000 + Math.random() * 440_000;
    ingestCandidateWhaleTrade({
      symbol: 'BTCUSDT',
      side,
      price: px,
      size: usd / px,
      venue: 'Binance Spot (Whale Test)',
      isSimulated: true,
      bypassSimThrottle: true,
    });
  };

  return (
    <>
      {/* 1. Compact Top-Right Little Whale Transaction Alerts Stack */}
      {whaleState.activeToasts.length > 0 && (
        <div
          data-testid="whale-alert-stack"
          style={{
            position: 'fixed',
            top: executionModeActive ? 58 : 48,
            right: 18,
            zIndex: 10040,
            display: 'flex',
            flexDirection: 'column',
            gap: 8,
            pointerEvents: 'none',
            maxWidth: 326,
            width: 'calc(100vw - 36px)',
          }}
        >
          {whaleState.activeToasts.map((w) => {
            const accent = tierAccent(w.side, w.tier);
            return (
              <div
                key={w.id}
                data-testid="whale-alert-toast"
                role="status"
                style={{
                  pointerEvents: 'auto',
                  background: 'rgba(8, 14, 28, 0.95)',
                  border: `1.5px solid ${accent.border}`,
                  borderLeft: `4px solid ${accent.color}`,
                  borderRadius: 9,
                  padding: '8px 10px',
                  boxShadow: '0 10px 26px rgba(2, 6, 23, 0.72)',
                  color: '#e2e8f0',
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
                  display: 'flex',
                  alignItems: 'flex-start',
                  gap: 9,
                }}
              >
                <div
                  style={{
                    background: accent.bg,
                    border: `1px solid ${accent.border}`,
                    borderRadius: 7,
                    padding: 4,
                    marginTop: 1,
                  }}
                >
                  <WhaleSvgIcon color={accent.color} size={22} />
                </div>

                <div style={{ flex: 1, minWidth: 0 }}>
                  <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6 }}>
                    <span style={{ fontSize: 10.5, fontWeight: 800, color: accent.color, letterSpacing: 0.3 }}>
                      {accent.label} • {w.symbol}
                    </span>
                    <button
                      type="button"
                      aria-label="Dismiss whale alert"
                      onClick={() => dismissWhaleToast(w.id)}
                      style={{
                        background: 'transparent',
                        border: 'none',
                        color: '#94a3b8',
                        cursor: 'pointer',
                        fontSize: 12,
                        lineHeight: 1,
                        padding: '0 2px',
                      }}
                    >
                      ×
                    </button>
                  </div>
                  <div style={{ fontSize: 12.5, fontWeight: 800, color: '#f8fafc', marginTop: 2 }}>
                    {formatUsdCompact(w.notionalUsd)}{' '}
                    <span style={{ fontSize: 10, fontWeight: 500, color: '#94a3b8' }}>
                      ({w.size.toFixed(2)} @ ${w.price.toFixed(1)})
                    </span>
                  </div>
                  <div style={{ fontSize: 9.5, color: '#cbd5e1', marginTop: 2, lineHeight: 1.35 }}>
                    <span style={{ color: accent.color, fontWeight: 700 }}>
                      Est. Impact {w.side === 'BUY' ? '+' : '-'}
                      {w.estimatedImpactBps.toFixed(1)} bps
                    </span>{' '}
                    • {w.venue}
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* 2. Compact Floating Dock Pills (Whale Radar + Gmail Alerts) */}
      <div
        style={{
          position: 'fixed',
          bottom: 18,
          right: executionModeActive ? 22 : 254,
          zIndex: 10035,
          display: 'flex',
          alignItems: 'center',
          gap: 8,
        }}
      >
        <button
          type="button"
          data-testid="whale-radar-pill"
          onClick={() => {
            setShowWhalePopover((v) => !v);
            setShowGmailModal(false);
          }}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '7px 11px',
            borderRadius: 999,
            background: showWhalePopover ? '#0f2942' : 'rgba(11, 19, 38, 0.94)',
            border: '1px solid rgba(56, 189, 248, 0.55)',
            color: '#e0f2fe',
            fontSize: 11,
            fontWeight: 700,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            boxShadow: '0 6px 20px rgba(2, 6, 23, 0.65)',
            cursor: 'pointer',
          }}
        >
          <WhaleSvgIcon color="#38bdf8" size={16} testId="whale-pill-icon" />
          Whales ({whaleState.history.length})
        </button>

        <button
          type="button"
          data-testid="gmail-alerts-pill"
          onClick={() => {
            setShowGmailModal((v) => !v);
            setShowWhalePopover(false);
          }}
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 6,
            padding: '7px 12px',
            borderRadius: 999,
            background: showGmailModal ? '#122b3e' : 'rgba(11, 19, 38, 0.94)',
            border: isGmailRegistered ? '1px solid rgba(16, 185, 129, 0.75)' : '1px solid rgba(148, 163, 184, 0.5)',
            color: isGmailRegistered ? '#a7f3d0' : '#e2e8f0',
            fontSize: 11,
            fontWeight: 700,
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            boxShadow: '0 6px 20px rgba(2, 6, 23, 0.65)',
            cursor: 'pointer',
          }}
        >
          <span
            style={{
              width: 7,
              height: 7,
              borderRadius: '50%',
              background: isGmailRegistered ? '#10b981' : '#f59e0b',
              boxShadow: isGmailRegistered ? '0 0 6px #10b981' : 'none',
              display: 'inline-block',
            }}
          />
          ✉ Gmail Alerts
        </button>
      </div>

      {/* 3. Whale Radar Popover (Threshold + Recent Capital Prints + Test Trigger) */}
      {showWhalePopover && (
        <div
          data-testid="whale-radar-popover"
          style={{
            position: 'fixed',
            bottom: 62,
            right: executionModeActive ? 22 : 254,
            zIndex: 10042,
            width: 340,
            maxWidth: 'calc(100vw - 32px)',
            background: '#08101f',
            border: '1px solid rgba(56, 189, 248, 0.45)',
            borderRadius: 10,
            padding: 12,
            color: '#e2e8f0',
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace',
            boxShadow: '0 16px 40px rgba(2, 6, 23, 0.82)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 8 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, fontWeight: 700, color: '#38bdf8' }}>
              <WhaleSvgIcon color="#38bdf8" size={18} testId="whale-popover-icon" />
              WHALE TRANSACTION RADAR
            </div>
            <button
              type="button"
              onClick={() => setShowWhalePopover(false)}
              style={{ background: 'transparent', border: 'none', color: '#94a3b8', cursor: 'pointer', fontSize: 14 }}
            >
              ×
            </button>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, marginBottom: 8, fontSize: 10.5 }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 6, color: '#cbd5e1' }}>
              Min Capital:
              <select
                aria-label="Minimum whale notional USD"
                value={whaleState.config.minNotionalUsd}
                onChange={(e) => updateWhaleAlertConfig({ minNotionalUsd: Number(e.target.value) })}
                style={{
                  background: '#0f172a',
                  color: '#f8fafc',
                  border: '1px solid #334155',
                  borderRadius: 4,
                  padding: '2px 6px',
                  fontSize: 10.5,
                }}
              >
                <option value={50000}>$50K+</option>
                <option value={100000}>$100K+</option>
                <option value={250000}>$250K+</option>
                <option value={500000}>$500K+</option>
              </select>
            </label>

            <button
              type="button"
              onClick={handleSimulateWhale}
              style={{
                background: 'rgba(56, 189, 248, 0.18)',
                border: '1px solid #38bdf8',
                color: '#e0f2fe',
                borderRadius: 5,
                padding: '3px 8px',
                fontSize: 10,
                fontWeight: 700,
                cursor: 'pointer',
              }}
            >
              Test Whale Alert
            </button>
          </div>

          <div style={{ maxHeight: 200, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
            {whaleState.history.length === 0 ? (
              <div style={{ fontSize: 11, color: '#94a3b8', padding: '8px 0' }}>
                Listening for capital sweeps above {formatUsdCompact(whaleState.config.minNotionalUsd)}...
              </div>
            ) : (
              whaleState.history.slice(0, 10).map((item) => {
                const accent = tierAccent(item.side, item.tier);
                return (
                  <div
                    key={item.id}
                    style={{
                      background: '#0d172a',
                      borderLeft: `3px solid ${accent.color}`,
                      borderRadius: 5,
                      padding: '5px 8px',
                      fontSize: 10.5,
                    }}
                  >
                    <div style={{ display: 'flex', justifyContent: 'space-between', color: accent.color, fontWeight: 700 }}>
                      <span>
                        {accent.label} • {item.symbol}
                      </span>
                      <span>{formatUsdCompact(item.notionalUsd)}</span>
                    </div>
                    <div style={{ color: '#94a3b8', fontSize: 9.5, marginTop: 2 }}>
                      {item.size.toFixed(2)} @ ${item.price.toFixed(1)} • Impact {item.estimatedImpactBps.toFixed(1)} bps
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

      {/* 4. Gmail Market Action Notification Registration & Outbox Modal */}
      {showGmailModal && (
        <div
          data-testid="gmail-alerts-modal"
          role="dialog"
          aria-label="Gmail Market Action Notification Settings"
          onClick={() => setShowGmailModal(false)}
          style={{
            position: 'fixed',
            inset: 0,
            zIndex: 10045,
            background: 'rgba(2, 6, 23, 0.72)',
            display: 'flex',
            alignItems: 'center',
            justifyContent: 'center',
            padding: 16,
          }}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            style={{
              width: 520,
              maxWidth: '100%',
              maxHeight: '88vh',
              overflowY: 'auto',
              background: '#08101f',
              border: '1px solid rgba(56, 189, 248, 0.45)',
              borderRadius: 10,
              padding: 16,
              color: '#e2e8f0',
              fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
              boxShadow: '0 22px 52px rgba(0, 0, 0, 0.8)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
              <div>
                <div style={{ fontSize: 14, fontWeight: 800, color: '#38bdf8' }}>
                  ✉ Registered Gmail Market Action Alerts
                </div>
                <div style={{ fontSize: 11, color: '#94a3b8', marginTop: 2 }}>
                  Automatically emails your Gmail when necessary market actions trigger (rate-limited).
                </div>
              </div>
              <button
                type="button"
                onClick={() => setShowGmailModal(false)}
                style={{
                  background: '#1e293b',
                  border: '1px solid #334155',
                  color: '#e2e8f0',
                  borderRadius: 5,
                  padding: '3px 9px',
                  cursor: 'pointer',
                  fontSize: 12,
                }}
              >
                Close
              </button>
            </div>

            <div style={{ display: 'flex', flexDirection: 'column', gap: 9 }}>
              <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11.5 }}>
                <span style={{ color: '#cbd5e1', fontWeight: 600 }}>Registered Gmail Account (Recipient)</span>
                <input
                  type="email"
                  data-testid="gmail-recipient-input"
                  placeholder="your.account@gmail.com"
                  value={recipientInput}
                  onChange={(e) => setRecipientInput(e.target.value)}
                  style={{
                    background: '#0f172a',
                    border: '1px solid #334155',
                    borderRadius: 6,
                    padding: '7px 10px',
                    color: '#f8fafc',
                    fontSize: 12.5,
                  }}
                />
              </label>

              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 8 }}>
                <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11 }}>
                  <span style={{ color: '#94a3b8' }}>Sender Gmail (Optional, defaults to recipient)</span>
                  <input
                    type="email"
                    placeholder="sender@gmail.com"
                    value={senderInput}
                    onChange={(e) => setSenderInput(e.target.value)}
                    style={{
                      background: '#0f172a',
                      border: '1px solid #334155',
                      borderRadius: 6,
                      padding: '6px 9px',
                      color: '#f8fafc',
                      fontSize: 12,
                    }}
                  />
                </label>

                <label style={{ display: 'flex', flexDirection: 'column', gap: 4, fontSize: 11 }}>
                  <span style={{ color: '#94a3b8' }}>
                    Google App Password (16-char, memory only)
                  </span>
                  <input
                    type="password"
                    placeholder={gmailState.hasSessionAppPassword ? '•••••••• (active in session)' : 'xxxx xxxx xxxx xxxx'}
                    value={appPasswordInput}
                    onChange={(e) => setAppPasswordInput(e.target.value)}
                    style={{
                      background: '#0f172a',
                      border: '1px solid #334155',
                      borderRadius: 6,
                      padding: '6px 9px',
                      color: '#f8fafc',
                      fontSize: 12,
                    }}
                  />
                </label>
              </div>

              <div style={{ fontSize: 10.5, color: '#94a3b8', background: '#0b1426', padding: '7px 9px', borderRadius: 6, border: '1px solid #1e293b' }}>
                Direct Gmail delivery uses TLS <code>smtp.gmail.com:465</code> via your local relay (or env var{' '}
                <code>GMAIL_APP_PASSWORD</code>). App Passwords are never saved to disk or localStorage.
              </div>

              {/* Action Trigger Checkboxes */}
              <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: 6, fontSize: 11.5 }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={gmailState.config.triggers.mlSignals}
                    onChange={(e) => updateGmailAlertConfig({ triggers: { mlSignals: e.target.checked } })}
                  />
                  15m ML Action Signals (≥{gmailState.config.minMlBenefitPct}%)
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={gmailState.config.triggers.whaleAlerts}
                    onChange={(e) => updateGmailAlertConfig({ triggers: { whaleAlerts: e.target.checked } })}
                  />
                  Mega-Whale Sweeps (≥{formatUsdCompact(gmailState.config.minWhaleEmailUsd)})
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={gmailState.config.triggers.spoofToxicity}
                    onChange={(e) => updateGmailAlertConfig({ triggers: { spoofToxicity: e.target.checked } })}
                  />
                  Spoofing &amp; VPIN Defense
                </label>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
                  <input
                    type="checkbox"
                    checked={gmailState.config.triggers.arbitrageFlags}
                    onChange={(e) => updateGmailAlertConfig({ triggers: { arbitrageFlags: e.target.checked } })}
                  />
                  eSSVI Static Arbitrage Flags
                </label>
              </div>

              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8, flexWrap: 'wrap' }}>
                <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 11.5, color: '#cbd5e1' }}>
                  Cooldown (sec):
                  <input
                    type="number"
                    min={5}
                    max={3600}
                    value={cooldownInput}
                    onChange={(e) => setCooldownInput(e.target.value)}
                    style={{
                      width: 68,
                      background: '#0f172a',
                      border: '1px solid #334155',
                      borderRadius: 5,
                      padding: '4px 6px',
                      color: '#f8fafc',
                      fontSize: 11.5,
                    }}
                  />
                </label>

                <div style={{ display: 'flex', gap: 8 }}>
                  <button
                    type="button"
                    data-testid="gmail-save-btn"
                    onClick={handleSaveGmail}
                    style={{
                      background: '#0284c7',
                      border: '1px solid #38bdf8',
                      color: '#ffffff',
                      borderRadius: 6,
                      padding: '6px 12px',
                      fontSize: 11.5,
                      fontWeight: 700,
                      cursor: 'pointer',
                    }}
                  >
                    Save Gmail Settings
                  </button>
                  <button
                    type="button"
                    data-testid="gmail-test-btn"
                    disabled={sendingTest}
                    onClick={() => void handleSendTestEmail()}
                    style={{
                      background: 'rgba(16, 185, 129, 0.2)',
                      border: '1px solid #10b981',
                      color: '#a7f3d0',
                      borderRadius: 6,
                      padding: '6px 12px',
                      fontSize: 11.5,
                      fontWeight: 700,
                      cursor: sendingTest ? 'wait' : 'pointer',
                    }}
                  >
                    {sendingTest ? 'Sending...' : '✉ Send Test Email'}
                  </button>
                </div>
              </div>

              {saveNotice && (
                <div
                  style={{
                    fontSize: 11,
                    padding: '6px 9px',
                    borderRadius: 6,
                    background: 'rgba(56, 189, 248, 0.12)',
                    border: '1px solid rgba(56, 189, 248, 0.35)',
                    color: '#bae6fd',
                  }}
                >
                  {saveNotice}
                </div>
              )}

              {/* Live Dispatched & Queued Email Log */}
              <div style={{ marginTop: 4 }}>
                <div style={{ fontSize: 11, fontWeight: 700, color: '#cbd5e1', marginBottom: 6 }}>
                  Recent Market Action Emails ({gmailState.history.length})
                </div>
                <div style={{ maxHeight: 170, overflowY: 'auto', display: 'flex', flexDirection: 'column', gap: 6 }}>
                  {gmailState.history.length === 0 ? (
                    <div style={{ fontSize: 11, color: '#64748b' }}>
                      No action emails dispatched yet. Register your Gmail and click &quot;Send Test Email&quot;.
                    </div>
                  ) : (
                    gmailState.history.slice(0, 8).map((rec) => {
                      const badgeColor =
                        rec.deliveryStatus === 'SENT_GMAIL_SMTP'
                          ? '#10b981'
                          : rec.deliveryStatus === 'QUEUED_OUTBOX'
                            ? '#f59e0b'
                            : rec.deliveryStatus === 'FAILED'
                              ? '#ef4444'
                              : '#38bdf8';
                      return (
                        <div
                          key={rec.id}
                          style={{
                            background: '#0b1426',
                            border: '1px solid #1e293b',
                            borderLeft: `3px solid ${badgeColor}`,
                            borderRadius: 6,
                            padding: '6px 9px',
                            fontSize: 10.5,
                          }}
                        >
                          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 6 }}>
                            <strong style={{ color: '#f1f5f9' }}>{rec.subject}</strong>
                            <span style={{ color: badgeColor, fontWeight: 700, fontSize: 9.5, flexShrink: 0 }}>
                              {rec.deliveryStatus}
                            </span>
                          </div>
                          <div style={{ color: '#94a3b8', marginTop: 2 }}>
                            To: {rec.recipientEmail} • {rec.statusDetail}
                          </div>
                          <div style={{ marginTop: 4 }}>
                            <a
                              href={rec.gmailComposeUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              style={{ color: '#38bdf8', fontSize: 10, textDecoration: 'underline' }}
                            >
                              Open in Gmail Compose ↗
                            </a>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          </div>
        </div>
      )}
    </>
  );
};
