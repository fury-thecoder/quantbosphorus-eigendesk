/**
 * QuantBosphorus / EigenDesk — Real-Time Whale Transaction Radar & Gmail Market Action Notifier
 *
 * 1. Whale Transaction Radar:
 *    Monitors live Binance Spot/Futures trades, liquidations, and simulator block prints for
 *    high-capital transactions capable of moving the order book, classifies severity tiers
 *    (WHALE / MEGA_WHALE / LEVIATHAN), estimates order book price impact (bps), deduplicates
 *    bursts, and pushes compact alerts with a Whale SVG icon to the global UI portal.
 *
 * 2. Gmail Necessary-Market-Action Notifier:
 *    Dispatches rate-limited, institutional HTML + plaintext emails to the user's registered
 *    Gmail address via the local Node.js TLS SMTP relay (`http://127.0.0.1:3099/api/alerts/send-email`)
 *    whenever necessary market actions are detected (15m ML signals, mega-whale capital shocks,
 *    spoofing/VPIN toxicity defense, or eSSVI static arbitrage dislocations).
 *
 * Security: Never persists SMTP App Passwords in localStorage or disk; passwords stay strictly
 * in volatile session memory or environment variables (`GMAIL_APP_PASSWORD`).
 */

import { MicrostructureAiResult, STUDENT_ATTRIBUTION, VolatilitySurfaceData } from './types';

// ============================================================================
// 1. Whale Transaction Radar Types & State
// ============================================================================

export type WhaleTier = 'WHALE' | 'MEGA_WHALE' | 'LEVIATHAN';

export interface WhaleTransactionAlert {
  id: string;
  timestamp: number;
  symbol: string;
  side: 'BUY' | 'SELL';
  price: number;
  size: number;
  notionalUsd: number;
  venue: string;
  tier: WhaleTier;
  estimatedImpactBps: number;
  actionHint: string;
  isSimulated?: boolean;
  expiresAt: number;
}

export interface WhaleAlertConfig {
  enabled: boolean;
  minNotionalUsd: number;
  toastDurationMs: number;
  maxVisibleToasts: number;
  simulatedCadenceMs: number;
}

export interface WhaleAlertSnapshot {
  activeToasts: WhaleTransactionAlert[];
  history: WhaleTransactionAlert[];
  config: WhaleAlertConfig;
}

const WHALE_CONFIG_STORAGE_KEY = 'quantbosphorus.whaleAlertConfig.v1';

const DEFAULT_WHALE_CONFIG: WhaleAlertConfig = {
  enabled: true,
  minNotionalUsd: 100_000,
  toastDurationMs: 6500,
  maxVisibleToasts: 3,
  simulatedCadenceMs: 9000,
};

function loadWhaleConfig(): WhaleAlertConfig {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { ...DEFAULT_WHALE_CONFIG };
  }
  try {
    const raw = window.localStorage.getItem(WHALE_CONFIG_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_WHALE_CONFIG };
    const parsed = JSON.parse(raw) as Partial<WhaleAlertConfig>;
    return {
      ...DEFAULT_WHALE_CONFIG,
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_WHALE_CONFIG.enabled,
      minNotionalUsd:
        typeof parsed.minNotionalUsd === 'number' && parsed.minNotionalUsd >= 10_000
          ? parsed.minNotionalUsd
          : DEFAULT_WHALE_CONFIG.minNotionalUsd,
      toastDurationMs:
        typeof parsed.toastDurationMs === 'number' && parsed.toastDurationMs >= 2000
          ? parsed.toastDurationMs
          : DEFAULT_WHALE_CONFIG.toastDurationMs,
      maxVisibleToasts:
        typeof parsed.maxVisibleToasts === 'number' && parsed.maxVisibleToasts >= 1
          ? Math.min(5, parsed.maxVisibleToasts)
          : DEFAULT_WHALE_CONFIG.maxVisibleToasts,
      simulatedCadenceMs:
        typeof parsed.simulatedCadenceMs === 'number' && parsed.simulatedCadenceMs >= 1000
          ? parsed.simulatedCadenceMs
          : DEFAULT_WHALE_CONFIG.simulatedCadenceMs,
    };
  } catch {
    return { ...DEFAULT_WHALE_CONFIG };
  }
}

let whaleConfig: WhaleAlertConfig = loadWhaleConfig();
let activeWhaleToasts: WhaleTransactionAlert[] = [];
let whaleHistory: WhaleTransactionAlert[] = [];
const seenWhaleFingerprints: string[] = [];
const seenWhaleFingerprintSet = new Set<string>();
let lastSimulatedWhaleAt = 0;
let whaleSeq = 1;
const whaleListeners = new Set<(snap: WhaleAlertSnapshot) => void>();

function notifyWhaleListeners(): void {
  const snap: WhaleAlertSnapshot = {
    activeToasts: activeWhaleToasts.slice(),
    history: whaleHistory.slice(),
    config: { ...whaleConfig },
  };
  whaleListeners.forEach((fn) => {
    try {
      fn(snap);
    } catch {
      // isolate subscriber errors
    }
  });
}

export function getWhaleAlertConfig(): WhaleAlertConfig {
  return { ...whaleConfig };
}

export function updateWhaleAlertConfig(patch: Partial<WhaleAlertConfig>): WhaleAlertConfig {
  whaleConfig = {
    ...whaleConfig,
    ...patch,
    minNotionalUsd: Math.max(10_000, Number(patch.minNotionalUsd ?? whaleConfig.minNotionalUsd)),
    toastDurationMs: Math.max(2000, Number(patch.toastDurationMs ?? whaleConfig.toastDurationMs)),
    maxVisibleToasts: Math.max(1, Math.min(5, Number(patch.maxVisibleToasts ?? whaleConfig.maxVisibleToasts))),
  };
  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(WHALE_CONFIG_STORAGE_KEY, JSON.stringify(whaleConfig));
    } catch {
      // ignore storage quota errors
    }
  }
  notifyWhaleListeners();
  return { ...whaleConfig };
}

export function getActiveWhaleToasts(): WhaleTransactionAlert[] {
  return activeWhaleToasts.slice();
}

export function getWhaleAlertHistory(): WhaleTransactionAlert[] {
  return whaleHistory.slice();
}

export function pruneExpiredWhaleToasts(now = Date.now()): void {
  const before = activeWhaleToasts.length;
  activeWhaleToasts = activeWhaleToasts.filter((t) => t.expiresAt > now);
  if (activeWhaleToasts.length !== before) {
    notifyWhaleListeners();
  }
}

export function dismissWhaleToast(id: string): void {
  const next = activeWhaleToasts.filter((t) => t.id !== id);
  if (next.length !== activeWhaleToasts.length) {
    activeWhaleToasts = next;
    notifyWhaleListeners();
  }
}

export function clearWhaleAlertsForTests(): void {
  whaleConfig = { ...DEFAULT_WHALE_CONFIG };
  activeWhaleToasts = [];
  whaleHistory = [];
  seenWhaleFingerprints.length = 0;
  seenWhaleFingerprintSet.clear();
  lastSimulatedWhaleAt = 0;
  whaleSeq = 1;
  notifyWhaleListeners();
}

export function subscribeWhaleAlerts(listener: (snap: WhaleAlertSnapshot) => void): () => void {
  whaleListeners.add(listener);
  listener({
    activeToasts: activeWhaleToasts.slice(),
    history: whaleHistory.slice(),
    config: { ...whaleConfig },
  });
  return () => {
    whaleListeners.delete(listener);
  };
}

export function classifyWhaleTier(notionalUsd: number): WhaleTier {
  if (notionalUsd >= 1_000_000) return 'LEVIATHAN';
  if (notionalUsd >= 350_000) return 'MEGA_WHALE';
  return 'WHALE';
}

export function formatUsdCompact(usd: number): string {
  const abs = Math.abs(usd);
  if (abs >= 1_000_000) return `$${(usd / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `$${(usd / 1_000).toFixed(1)}K`;
  return `$${usd.toFixed(0)}`;
}

export interface CandidateWhaleTradeInput {
  symbol: string;
  side: 'BUY' | 'SELL';
  price: number;
  size: number;
  timestamp?: number;
  venue?: string;
  bookSideDepthUsd?: number;
  isSimulated?: boolean;
  bypassSimThrottle?: boolean;
}

/**
 * Inspects an incoming trade or forced liquidation print for high-capital whale activity.
 * Returns the created WhaleTransactionAlert when above threshold and not throttled/duplicated, else null.
 */
export function ingestCandidateWhaleTrade(params: CandidateWhaleTradeInput): WhaleTransactionAlert | null {
  if (!whaleConfig.enabled) return null;
  const price = Number(params.price);
  const size = Number(params.size);
  if (!Number.isFinite(price) || !Number.isFinite(size) || price <= 0 || size <= 0) {
    return null;
  }

  const notionalUsd = price * size;
  if (notionalUsd < whaleConfig.minNotionalUsd) {
    return null;
  }

  const now = Date.now();
  const ts = params.timestamp && Number.isFinite(params.timestamp) ? params.timestamp : now;

  // Enforce clean anti-spam cadence for simulator-generated prints
  if (params.isSimulated && !params.bypassSimThrottle) {
    if (now - lastSimulatedWhaleAt < whaleConfig.simulatedCadenceMs) {
      return null;
    }
  }

  const symbol = (params.symbol || 'BTCUSDT').toUpperCase();
  const fingerprint = `${symbol}|${params.side}|${Math.round(ts / 500)}|${price.toFixed(2)}|${size.toFixed(4)}`;
  if (seenWhaleFingerprintSet.has(fingerprint)) {
    return null;
  }
  seenWhaleFingerprintSet.add(fingerprint);
  seenWhaleFingerprints.push(fingerprint);
  if (seenWhaleFingerprints.length > 256) {
    const oldest = seenWhaleFingerprints.shift();
    if (oldest) seenWhaleFingerprintSet.delete(oldest);
  }

  if (params.isSimulated) {
    lastSimulatedWhaleAt = now;
  }

  const depthUsd = Math.max(250_000, Number(params.bookSideDepthUsd || 1_800_000));
  const rawImpactBps = (notionalUsd / depthUsd) * 18;
  const estimatedImpactBps = Number(Math.max(0.5, Math.min(65, rawImpactBps)).toFixed(1));
  const tier = classifyWhaleTier(notionalUsd);
  const sideLabel = params.side === 'BUY' ? 'buy sweep' : 'sell dump';
  const actionHint =
    params.side === 'BUY'
      ? tier === 'WHALE'
        ? `Whale ${sideLabel} — watch upside continuation & bid absorption`
        : `Major capital ${sideLabel} — tighten short stops / trail momentum`
      : tier === 'WHALE'
        ? `Whale ${sideLabel} — watch bid support & downside slippage`
        : `Major capital ${sideLabel} — hedge long delta / pull resting bids`;

  const alert: WhaleTransactionAlert = {
    id: `whale-${now}-${whaleSeq++}`,
    timestamp: ts,
    symbol,
    side: params.side,
    price,
    size,
    notionalUsd,
    venue: params.venue || (params.isSimulated ? 'Quant Simulator' : 'Binance Spot'),
    tier,
    estimatedImpactBps,
    actionHint,
    isSimulated: Boolean(params.isSimulated),
    expiresAt: now + whaleConfig.toastDurationMs,
  };

  activeWhaleToasts = [alert, ...activeWhaleToasts.filter((t) => t.expiresAt > now)].slice(
    0,
    whaleConfig.maxVisibleToasts
  );
  whaleHistory = [alert, ...whaleHistory].slice(0, 25);
  notifyWhaleListeners();

  // Forward high-impact whale capital shocks to the Gmail Action Notifier if configured
  if (notionalUsd >= gmailConfig.minWhaleEmailUsd) {
    void evaluateMarketStateForEmailAction({
      symbol,
      spotPrice: price,
      whaleAlert: alert,
    });
  }

  return alert;
}

// ============================================================================
// 2. Gmail Necessary-Market-Action Email Notification Engine
// ============================================================================

export type EmailTriggerCategory =
  | 'ML_EXECUTION_SIGNAL'
  | 'MEGA_WHALE_TRANSACTION'
  | 'SPOOF_VPIN_DEFENSE'
  | 'STATIC_ARBITRAGE_ALERT'
  | 'TEST_NOTIFICATION';

export interface GmailAlertTriggers {
  mlSignals: boolean;
  whaleAlerts: boolean;
  spoofToxicity: boolean;
  arbitrageFlags: boolean;
}

export interface GmailAlertConfig {
  enabled: boolean;
  recipientEmail: string;
  senderEmail: string;
  relayBaseUrl: string;
  cooldownSeconds: number;
  minMlBenefitPct: number;
  minWhaleEmailUsd: number;
  triggers: GmailAlertTriggers;
}

export interface MarketEmailNotificationRecord {
  id: string;
  timestamp: number;
  recipientEmail: string;
  category: EmailTriggerCategory;
  symbol: string;
  subject: string;
  summaryLine: string;
  actionBullets: string[];
  htmlBody: string;
  textBody: string;
  deliveryStatus: 'SENDING' | 'SENT_GMAIL_SMTP' | 'QUEUED_OUTBOX' | 'FAILED';
  statusDetail: string;
  gmailComposeUrl: string;
}

export interface GmailAlertSnapshot {
  config: GmailAlertConfig;
  hasSessionAppPassword: boolean;
  history: MarketEmailNotificationRecord[];
}

const GMAIL_CONFIG_STORAGE_KEY = 'quantbosphorus.gmailAlertConfig.v1';

const DEFAULT_GMAIL_CONFIG: GmailAlertConfig = {
  enabled: true,
  recipientEmail: '',
  senderEmail: '',
  relayBaseUrl: 'http://127.0.0.1:3099',
  cooldownSeconds: 60,
  minMlBenefitPct: 0.45,
  minWhaleEmailUsd: 250_000,
  triggers: {
    mlSignals: true,
    whaleAlerts: true,
    spoofToxicity: true,
    arbitrageFlags: true,
  },
};

export function isValidEmailAddress(email: string): boolean {
  const trimmed = String(email || '').trim();
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(trimmed);
}

function loadGmailConfig(): GmailAlertConfig {
  if (typeof window === 'undefined' || !window.localStorage) {
    return { ...DEFAULT_GMAIL_CONFIG, triggers: { ...DEFAULT_GMAIL_CONFIG.triggers } };
  }
  try {
    const raw = window.localStorage.getItem(GMAIL_CONFIG_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_GMAIL_CONFIG, triggers: { ...DEFAULT_GMAIL_CONFIG.triggers } };
    const parsed = JSON.parse(raw) as Partial<GmailAlertConfig>;
    return {
      ...DEFAULT_GMAIL_CONFIG,
      enabled: typeof parsed.enabled === 'boolean' ? parsed.enabled : DEFAULT_GMAIL_CONFIG.enabled,
      recipientEmail: typeof parsed.recipientEmail === 'string' ? parsed.recipientEmail.trim() : '',
      senderEmail: typeof parsed.senderEmail === 'string' ? parsed.senderEmail.trim() : '',
      relayBaseUrl:
        typeof parsed.relayBaseUrl === 'string' && parsed.relayBaseUrl.trim()
          ? parsed.relayBaseUrl.trim().replace(/\/+$/, '')
          : DEFAULT_GMAIL_CONFIG.relayBaseUrl,
      cooldownSeconds:
        typeof parsed.cooldownSeconds === 'number' && parsed.cooldownSeconds >= 5
          ? parsed.cooldownSeconds
          : DEFAULT_GMAIL_CONFIG.cooldownSeconds,
      minMlBenefitPct:
        typeof parsed.minMlBenefitPct === 'number' && parsed.minMlBenefitPct >= 0.05
          ? parsed.minMlBenefitPct
          : DEFAULT_GMAIL_CONFIG.minMlBenefitPct,
      minWhaleEmailUsd:
        typeof parsed.minWhaleEmailUsd === 'number' && parsed.minWhaleEmailUsd >= 50_000
          ? parsed.minWhaleEmailUsd
          : DEFAULT_GMAIL_CONFIG.minWhaleEmailUsd,
      triggers: {
        mlSignals: parsed.triggers?.mlSignals ?? true,
        whaleAlerts: parsed.triggers?.whaleAlerts ?? true,
        spoofToxicity: parsed.triggers?.spoofToxicity ?? true,
        arbitrageFlags: parsed.triggers?.arbitrageFlags ?? true,
      },
    };
  } catch {
    return { ...DEFAULT_GMAIL_CONFIG, triggers: { ...DEFAULT_GMAIL_CONFIG.triggers } };
  }
}

let gmailConfig: GmailAlertConfig = loadGmailConfig();
// Security: SMTP App Password is NEVER persisted in localStorage or disk.
let sessionSmtpAppPassword = '';
let emailHistory: MarketEmailNotificationRecord[] = [];
const categoryLastDispatchedAt = new Map<EmailTriggerCategory, number>();
let emailSeq = 1;
const gmailListeners = new Set<(snap: GmailAlertSnapshot) => void>();

function notifyGmailListeners(): void {
  const snap: GmailAlertSnapshot = {
    config: { ...gmailConfig, triggers: { ...gmailConfig.triggers } },
    hasSessionAppPassword: sessionSmtpAppPassword.length > 0,
    history: emailHistory.slice(),
  };
  gmailListeners.forEach((fn) => {
    try {
      fn(snap);
    } catch {
      // isolate subscriber errors
    }
  });
}

export function getGmailAlertConfig(): GmailAlertConfig {
  return { ...gmailConfig, triggers: { ...gmailConfig.triggers } };
}

export function setSessionSmtpAppPassword(password: string): void {
  sessionSmtpAppPassword = String(password || '').replace(/\s+/g, '');
  notifyGmailListeners();
}

export function hasSessionSmtpAppPassword(): boolean {
  return sessionSmtpAppPassword.length > 0;
}

export function updateGmailAlertConfig(
  patch: Partial<Omit<GmailAlertConfig, 'triggers'>> & { triggers?: Partial<GmailAlertTriggers> }
): GmailAlertConfig {
  gmailConfig = {
    ...gmailConfig,
    ...patch,
    recipientEmail: (patch.recipientEmail ?? gmailConfig.recipientEmail).trim(),
    senderEmail: (patch.senderEmail ?? gmailConfig.senderEmail).trim(),
    relayBaseUrl: (patch.relayBaseUrl ?? gmailConfig.relayBaseUrl).trim().replace(/\/+$/, ''),
    cooldownSeconds: Math.max(5, Number(patch.cooldownSeconds ?? gmailConfig.cooldownSeconds)),
    minMlBenefitPct: Math.max(0.05, Number(patch.minMlBenefitPct ?? gmailConfig.minMlBenefitPct)),
    minWhaleEmailUsd: Math.max(50_000, Number(patch.minWhaleEmailUsd ?? gmailConfig.minWhaleEmailUsd)),
    triggers: {
      ...gmailConfig.triggers,
      ...(patch.triggers || {}),
    },
  };

  if (typeof window !== 'undefined' && window.localStorage) {
    try {
      window.localStorage.setItem(GMAIL_CONFIG_STORAGE_KEY, JSON.stringify(gmailConfig));
    } catch {
      // ignore storage errors
    }
  }

  // Sync non-empty config with local Node.js relay if reachable (best effort)
  if (isValidEmailAddress(gmailConfig.recipientEmail) && typeof fetch === 'function') {
    void fetch(`${gmailConfig.relayBaseUrl}/api/alerts/config`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipientEmail: gmailConfig.recipientEmail,
        senderEmail: gmailConfig.senderEmail || gmailConfig.recipientEmail,
        appPassword: sessionSmtpAppPassword || undefined,
        enabled: gmailConfig.enabled,
      }),
    }).catch(() => {
      // relay may be offline in tests/standalone mode
    });
  }

  notifyGmailListeners();
  return getGmailAlertConfig();
}

export function getEmailNotificationHistory(): MarketEmailNotificationRecord[] {
  return emailHistory.slice();
}

export function subscribeGmailAlerts(listener: (snap: GmailAlertSnapshot) => void): () => void {
  gmailListeners.add(listener);
  listener({
    config: getGmailAlertConfig(),
    hasSessionAppPassword: hasSessionSmtpAppPassword(),
    history: emailHistory.slice(),
  });
  return () => {
    gmailListeners.delete(listener);
  };
}

export function resetGmailAlertsForTests(): void {
  gmailConfig = { ...DEFAULT_GMAIL_CONFIG, triggers: { ...DEFAULT_GMAIL_CONFIG.triggers } };
  sessionSmtpAppPassword = '';
  emailHistory = [];
  categoryLastDispatchedAt.clear();
  emailSeq = 1;
  notifyGmailListeners();
}

function escapeHtml(raw: string): string {
  return String(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function buildMarketActionEmailBodies(params: {
  category: EmailTriggerCategory;
  symbol: string;
  spotPrice: number;
  subject: string;
  summaryLine: string;
  actionBullets: string[];
  timestamp: number;
}): { htmlBody: string; textBody: string } {
  const isoTime = new Date(params.timestamp).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';
  const bulletText = params.actionBullets.map((b) => `- ${b}`).join('\n');
  const textBody = [
    `QuantBosphorus / EigenDesk Market Action Notification`,
    `Category: ${params.category}`,
    `Symbol: ${params.symbol} | Spot: $${params.spotPrice.toFixed(2)} | Time: ${isoTime}`,
    ``,
    `Summary: ${params.summaryLine}`,
    ``,
    `Recommended Actions:`,
    bulletText,
    ``,
    `${STUDENT_ATTRIBUTION.projectName} • ${STUDENT_ATTRIBUTION.studentName} (${STUDENT_ATTRIBUTION.studentId})`,
  ].join('\n');

  const bulletHtml = params.actionBullets
    .map((b) => `<li style="margin:6px 0;color:#e2e8f0;">${escapeHtml(b)}</li>`)
    .join('');

  const htmlBody = `<!doctype html>
<html>
  <body style="margin:0;padding:16px;background:#040812;color:#e2e8f0;font-family:Inter,Arial,sans-serif;">
    <div style="max-width:600px;margin:0 auto;background:#0b1220;border:1px solid #1e3a5f;border-radius:10px;overflow:hidden;">
      <div style="padding:14px 18px;background:#0f1d36;border-bottom:1px solid #1e3a5f;">
        <div style="font-size:11px;letter-spacing:1px;color:#38bdf8;font-weight:700;">QUANTBOSPHORUS / EIGENDESK MARKET ACTION ALERT</div>
        <div style="font-size:16px;font-weight:700;color:#f8fafc;margin-top:4px;">${escapeHtml(params.subject)}</div>
      </div>
      <div style="padding:16px 18px;">
        <div style="font-size:12px;color:#94a3b8;margin-bottom:10px;">
          <strong style="color:#f8fafc;">${escapeHtml(params.symbol)}</strong> • Spot: <strong style="color:#34d399;">$${params.spotPrice.toFixed(2)}</strong> • ${escapeHtml(isoTime)}
        </div>
        <div style="padding:10px 12px;background:#07101f;border-left:3px solid #38bdf8;border-radius:4px;font-size:13px;color:#f1f5f9;margin-bottom:14px;">
          ${escapeHtml(params.summaryLine)}
        </div>
        <div style="font-size:12px;font-weight:700;color:#38bdf8;text-transform:uppercase;margin-bottom:6px;">Necessary Actions to Consider Now</div>
        <ul style="margin:0;padding-left:20px;font-size:13px;line-height:1.55;">
          ${bulletHtml}
        </ul>
      </div>
      <div style="padding:10px 18px;background:#070d19;border-top:1px solid #1e293b;font-size:11px;color:#64748b;">
        ${escapeHtml(STUDENT_ATTRIBUTION.shortBadge)}
      </div>
    </div>
  </body>
</html>`;

  return { htmlBody, textBody };
}

export function buildGmailComposeUrl(to: string, subject: string, textBody: string): string {
  return `https://mail.google.com/mail/?view=cm&fs=1&to=${encodeURIComponent(to)}&su=${encodeURIComponent(
    subject
  )}&body=${encodeURIComponent(textBody)}`;
}

export interface DispatchEmailInput {
  recipientEmail?: string;
  category: EmailTriggerCategory;
  symbol: string;
  spotPrice: number;
  subject: string;
  summaryLine: string;
  actionBullets: string[];
}

/**
 * Dispatches an actionable market notification email through the local relay TLS Gmail SMTP endpoint
 * (`POST /api/alerts/send-email`) and records the delivery state in the live outbox history.
 */
export async function dispatchMarketActionEmail(
  input: DispatchEmailInput,
  smtpAppPasswordOverride?: string
): Promise<MarketEmailNotificationRecord> {
  const now = Date.now();
  const recipient = (input.recipientEmail ?? gmailConfig.recipientEmail).trim();
  const { htmlBody, textBody } = buildMarketActionEmailBodies({
    category: input.category,
    symbol: input.symbol,
    spotPrice: input.spotPrice,
    subject: input.subject,
    summaryLine: input.summaryLine,
    actionBullets: input.actionBullets,
    timestamp: now,
  });

  const record: MarketEmailNotificationRecord = {
    id: `mail-${now}-${emailSeq++}`,
    timestamp: now,
    recipientEmail: recipient,
    category: input.category,
    symbol: input.symbol,
    subject: input.subject,
    summaryLine: input.summaryLine,
    actionBullets: input.actionBullets.slice(),
    htmlBody,
    textBody,
    deliveryStatus: 'SENDING',
    statusDetail: 'Dispatching via QuantBosphorus relay...',
    gmailComposeUrl: buildGmailComposeUrl(recipient, input.subject, textBody),
  };

  emailHistory = [record, ...emailHistory].slice(0, 30);
  notifyGmailListeners();

  if (!isValidEmailAddress(recipient)) {
    record.deliveryStatus = 'FAILED';
    record.statusDetail = 'Invalid or missing recipient Gmail address.';
    notifyGmailListeners();
    return { ...record };
  }

  const effectivePassword =
    smtpAppPasswordOverride !== undefined
      ? smtpAppPasswordOverride.replace(/\s+/g, '')
      : sessionSmtpAppPassword;

  try {
    if (typeof fetch !== 'function') {
      throw new Error('Fetch API unavailable in runtime');
    }
    const res = await fetch(`${gmailConfig.relayBaseUrl}/api/alerts/send-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        recipientEmail: recipient,
        senderEmail: gmailConfig.senderEmail || recipient,
        appPassword: effectivePassword || undefined,
        subject: input.subject,
        htmlBody,
        textBody,
        category: input.category,
        symbol: input.symbol,
      }),
    });

    const json = (await res.json().catch(() => ({}))) as {
      ok?: boolean;
      deliveryMode?: string;
      detail?: string;
      error?: string;
    };

    if (res.ok && json.ok) {
      if (json.deliveryMode === 'GMAIL_SMTP_TLS') {
        record.deliveryStatus = 'SENT_GMAIL_SMTP';
        record.statusDetail = json.detail || `Delivered via smtp.gmail.com:465 to ${recipient}`;
      } else {
        record.deliveryStatus = 'QUEUED_OUTBOX';
        record.statusDetail =
          json.detail ||
          'Queued in local relay outbox. Add a 16-char Google App Password (or GMAIL_APP_PASSWORD env var) for live Gmail inbox SMTP delivery.';
      }
    } else {
      record.deliveryStatus = 'FAILED';
      record.statusDetail = json.error || json.detail || `Relay returned HTTP ${res.status}`;
    }
  } catch (err) {
    record.deliveryStatus = 'QUEUED_OUTBOX';
    record.statusDetail = `Local relay unreachable (${err instanceof Error ? err.message : 'offline'}). Use "Open in Gmail" or restart npm run start:local.`;
  }

  notifyGmailListeners();
  return { ...record };
}

export async function sendTestGmailNotification(
  overrideEmail?: string,
  overrideAppPassword?: string
): Promise<MarketEmailNotificationRecord> {
  const target = (overrideEmail ?? gmailConfig.recipientEmail).trim();
  return dispatchMarketActionEmail(
    {
      recipientEmail: target,
      category: 'TEST_NOTIFICATION',
      symbol: 'BTCUSDT',
      spotPrice: 95000,
      subject: '[QuantBosphorus] Gmail Market Action Notifications Active',
      summaryLine: `Your Gmail account (${target}) is now registered for automated QuantBosphorus market action notifications.`,
      actionBullets: [
        '15-minute ML Execution Signals: Triggers when expected net benefit and confidence exceed your threshold.',
        'Mega-Whale Capital Alerts: Notifies you immediately when institutional capital sweeps threaten sudden price displacement.',
        'Microstructure Spoofing & VPIN Defense: Warns you to pull passive resting quotes during toxic order flow.',
        'eSSVI Static Arbitrage Dislocations: Alerts you to butterfly g(k) < 0 and calendar spread opportunities.',
      ],
    },
    overrideAppPassword
  );
}

export interface MarketActionEvaluationInput {
  symbol: string;
  spotPrice: number;
  whaleAlert?: WhaleTransactionAlert;
  microstructureAi?: MicrostructureAiResult;
  volSurface?: VolatilitySurfaceData;
  mlAnalysis?: {
    best15mAction: {
      title: string;
      min15BenefitPct: number;
      nowBenefitPct: number;
      confidencePct: number;
      rationale: string;
    };
    errorMargin15mPct: number;
  };
}

/**
 * Evaluates live market states and automatically dispatches a rate-limited Gmail action notification
 * when necessary market actions are detected and a valid Gmail address is registered.
 */
export async function evaluateMarketStateForEmailAction(
  input: MarketActionEvaluationInput
): Promise<MarketEmailNotificationRecord | null> {
  if (!gmailConfig.enabled || !isValidEmailAddress(gmailConfig.recipientEmail)) {
    return null;
  }

  const now = Date.now();
  const cooldownMs = gmailConfig.cooldownSeconds * 1000;
  const canFire = (category: EmailTriggerCategory): boolean => {
    const prev = categoryLastDispatchedAt.get(category) ?? 0;
    return now - prev >= cooldownMs;
  };

  // Priority 1: Mega-Whale Capital Transaction Shock
  if (
    gmailConfig.triggers.whaleAlerts &&
    input.whaleAlert &&
    input.whaleAlert.notionalUsd >= gmailConfig.minWhaleEmailUsd &&
    canFire('MEGA_WHALE_TRANSACTION')
  ) {
    categoryLastDispatchedAt.set('MEGA_WHALE_TRANSACTION', now);
    const w = input.whaleAlert;
    const usdStr = formatUsdCompact(w.notionalUsd);
    return dispatchMarketActionEmail({
      category: 'MEGA_WHALE_TRANSACTION',
      symbol: w.symbol,
      spotPrice: w.price,
      subject: `[QuantBosphorus ACTION] ${w.symbol} ${w.tier.replace('_', ' ')} ${w.side} (${usdStr})`,
      summaryLine: `High-capital whale ${w.side} of ${usdStr} (${w.size.toFixed(3)} units @ $${w.price.toFixed(2)}) detected on ${w.venue}, estimated book impact ${w.estimatedImpactBps.toFixed(1)} bps.`,
      actionBullets: [
        w.actionHint,
        w.side === 'BUY'
          ? 'Review short exposure immediately and trail protective stops above nearby resistance.'
          : 'Reduce vulnerable leveraged long size or deploy passive bids deeper in the order book.',
        'Open Global Execution AI in QuantBosphorus for live 0-15m net benefit trajectories.',
      ],
    });
  }

  // Priority 2: High-Conviction 15m ML Action Signal
  if (
    gmailConfig.triggers.mlSignals &&
    input.mlAnalysis &&
    input.mlAnalysis.best15mAction.min15BenefitPct >= gmailConfig.minMlBenefitPct &&
    input.mlAnalysis.best15mAction.confidencePct >= 70 &&
    canFire('ML_EXECUTION_SIGNAL')
  ) {
    categoryLastDispatchedAt.set('ML_EXECUTION_SIGNAL', now);
    const act = input.mlAnalysis.best15mAction;
    return dispatchMarketActionEmail({
      category: 'ML_EXECUTION_SIGNAL',
      symbol: input.symbol,
      spotPrice: input.spotPrice,
      subject: `[QuantBosphorus ACTION] ${input.symbol} — ${act.title} (+${act.min15BenefitPct.toFixed(2)}% 15m est.)`,
      summaryLine: `Kalman-Ridge ML flagged high-conviction action "${act.title}" (${act.confidencePct}% confidence, ±${input.mlAnalysis.errorMargin15mPct.toFixed(2)}% error margin).`,
      actionBullets: [
        `Recommended Action: ${act.title}`,
        `Expected Net Benefit: Now ${act.nowBenefitPct >= 0 ? '+' : ''}${act.nowBenefitPct.toFixed(2)}% | Next 15 Minutes +${act.min15BenefitPct.toFixed(2)}%`,
        `ML Rationale: ${act.rationale}`,
      ],
    });
  }

  // Priority 3: VPIN Toxicity / Isolation Forest Spoofing Defense
  if (
    gmailConfig.triggers.spoofToxicity &&
    input.microstructureAi &&
    (input.microstructureAi.vpin >= 0.78 ||
      (input.microstructureAi.anomalyType !== 'NORMAL' &&
        input.microstructureAi.isolationAnomalyScore >= 0.72)) &&
    canFire('SPOOF_VPIN_DEFENSE')
  ) {
    categoryLastDispatchedAt.set('SPOOF_VPIN_DEFENSE', now);
    const ai = input.microstructureAi;
    return dispatchMarketActionEmail({
      category: 'SPOOF_VPIN_DEFENSE',
      symbol: input.symbol,
      spotPrice: input.spotPrice,
      subject: `[QuantBosphorus DEFENSE] ${input.symbol} — ${ai.anomalyType.replace(/_/g, ' ')} (VPIN ${(ai.vpin * 100).toFixed(0)}%)`,
      summaryLine: `Toxic order flow or book spoofing detected: VPIN ${(ai.vpin * 100).toFixed(1)}%, Isolation Forest score ${ai.isolationAnomalyScore.toFixed(2)} (${ai.anomalyType.replace(/_/g, ' ')}).`,
      actionBullets: [
        'Cancel or widen passive resting limit quotes immediately to avoid adverse selection.',
        `Current OFI ${ai.ofi >= 0 ? '+' : ''}${ai.ofi.toFixed(1)} with micro-mid divergence ${ai.microMidDivergenceBps >= 0 ? '+' : ''}${ai.microMidDivergenceBps.toFixed(2)} bps.`,
        'Wait for Isolation Forest score to normalize below 0.55 before resuming aggressive market making.',
      ],
    });
  }

  // Priority 4: Static Arbitrage Dislocation (eSSVI / Butterfly / Calendar)
  if (
    gmailConfig.triggers.arbitrageFlags &&
    input.volSurface &&
    input.volSurface.arbitrageFlags.length > 0 &&
    canFire('STATIC_ARBITRAGE_ALERT')
  ) {
    const worst = input.volSurface.arbitrageFlags
      .filter((f) => Math.abs(f.residualIvPts) >= 3.5 || f.severity >= 0.82)
      .sort((a, b) => b.severity - a.severity)[0];
    if (worst) {
      categoryLastDispatchedAt.set('STATIC_ARBITRAGE_ALERT', now);
      return dispatchMarketActionEmail({
        category: 'STATIC_ARBITRAGE_ALERT',
        symbol: input.symbol,
        spotPrice: input.spotPrice,
        subject: `[QuantBosphorus ARB] ${input.symbol} ${worst.maturityLabel} ${worst.type.replace(/_/g, ' ')} (${worst.residualIvPts >= 0 ? '+' : ''}${worst.residualIvPts.toFixed(1)}v)`,
        summaryLine: `Static arbitrage / eSSVI surface dislocation detected at ${worst.maturityLabel}, strike $${worst.strike.toFixed(0)} (${Math.round(worst.moneyness * 100)}% moneyness).`,
        actionBullets: [
          `Detected ${worst.type.replace(/_/g, ' ')}: Market IV ${(worst.marketIv * 100).toFixed(1)}% vs eSSVI Fair IV ${(worst.sviIv * 100).toFixed(1)}% (${worst.residualIvPts >= 0 ? '+' : ''}${worst.residualIvPts.toFixed(1)} vol pts).`,
          worst.residualIvPts > 0
            ? 'Action: Consider selling rich implied volatility wing against delta-hedged ATM / adjacent strikes.'
            : 'Action: Consider buying cheap implied volatility wing hedged against the calibrated eSSVI curve.',
          'Switch the 3D Vol Surface panel to "Arb Heatmap" to inspect Durrleman g(k) < 0 crimson pockets.',
        ],
      });
    }
  }

  return null;
}
