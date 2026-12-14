import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import {
  clearWhaleAlertsForTests,
  evaluateMarketStateForEmailAction,
  getEmailNotificationHistory,
  getGmailAlertConfig,
  GlobalExecutionPortalHost,
  ingestCandidateWhaleTrade,
  resetGmailAlertsForTests,
  setGlobalExecutionActive,
  updateGmailAlertConfig,
} from '../index';

describe('Whale Transaction Alert Module (with SVG Whale Icon) & Registered Gmail Market Action Notifications', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    clearWhaleAlertsForTests();
    resetGmailAlertsForTests();
    setGlobalExecutionActive(false);
  });

  afterEach(() => {
    if (root) {
      act(() => {
        root!.unmount();
      });
      root = null;
    }
    if (container && container.parentNode) {
      container.parentNode.removeChild(container);
    }
    container = null;
    clearWhaleAlertsForTests();
    resetGmailAlertsForTests();
    (globalThis as unknown as { fetch: unknown }).fetch = originalFetch;
  });

  test('Detects whale transactions above capital threshold, deduplicates prints, and renders little Whale Alert with SVG icon', () => {
    // Small retail print below $100k threshold is ignored
    const small = ingestCandidateWhaleTrade({
      symbol: 'BTCUSDT',
      side: 'BUY',
      price: 95000,
      size: 0.4,
    });
    expect(small).toBeNull();

    // Mount singleton global portal host
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(<GlobalExecutionPortalHost />);
    });

    const ts = Date.now();
    let alert1: ReturnType<typeof ingestCandidateWhaleTrade> = null;
    act(() => {
      alert1 = ingestCandidateWhaleTrade({
        symbol: 'BTCUSDT',
        side: 'BUY',
        price: 95000,
        size: 3.42, // $324,900 WHALE
        timestamp: ts,
        venue: 'Binance Spot',
        bookSideDepthUsd: 1_200_000,
      });
    });

    expect(alert1).not.toBeNull();
    expect(alert1!.tier).toBe('WHALE');
    expect(alert1!.notionalUsd).toBeGreaterThan(320_000);
    expect(alert1!.estimatedImpactBps).toBeGreaterThan(0);

    // Duplicate fingerprint is rejected
    const dup = ingestCandidateWhaleTrade({
      symbol: 'BTCUSDT',
      side: 'BUY',
      price: 95000,
      size: 3.42,
      timestamp: ts,
      venue: 'Binance Spot',
    });
    expect(dup).toBeNull();

    // Second mega-whale print ($520k ETH sell)
    let alert2: ReturnType<typeof ingestCandidateWhaleTrade> = null;
    act(() => {
      alert2 = ingestCandidateWhaleTrade({
        symbol: 'ETHUSDT',
        side: 'SELL',
        price: 3250,
        size: 160, // $520,000 MEGA_WHALE
        timestamp: ts + 1000,
        venue: 'Binance Futures',
      });
    });
    expect(alert2).not.toBeNull();
    expect(alert2!.tier).toBe('MEGA_WHALE');

    // Verify little whale alerts and SVG Whale icons are visibly rendered in document.body
    const toasts = document.body.querySelectorAll('[data-testid="whale-alert-toast"]');
    expect(toasts.length).toBe(2);
    const icons = document.body.querySelectorAll('[data-testid="whale-alert-icon"]');
    expect(icons.length).toBe(2);
    expect(icons[0].tagName.toLowerCase()).toBe('svg');
    expect(toasts[0].textContent).toContain('MEGA WHALE SELL');
    expect(toasts[0].textContent).toContain('ETHUSDT');
    expect(toasts[0].textContent).toContain('$520.0K');

    // Dismissing a toast removes it cleanly
    const dismissBtn = toasts[0].querySelector('button[aria-label="Dismiss whale alert"]') as HTMLButtonElement | null;
    expect(dismissBtn).not.toBeNull();
    act(() => {
      dismissBtn!.click();
    });
    expect(document.body.querySelectorAll('[data-testid="whale-alert-toast"]').length).toBe(1);
  });

  test('Registers Gmail account, dispatches actionable market emails via relay endpoint, and enforces cooldown', async () => {
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const mockFetch = jest.fn(async (url: string, init?: RequestInit) => {
      const parsedBody = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      fetchCalls.push({ url: String(url), body: parsedBody });
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ok: true,
          deliveryMode: 'GMAIL_SMTP_TLS',
          messageId: '<qb-test@quantbosphorus.local>',
          detail: 'Delivered live via smtp.gmail.com:465',
        }),
      };
    });
    (globalThis as unknown as { fetch: unknown }).fetch = mockFetch;

    // Without a registered email, market evaluation is a fast no-op (zero fetch calls)
    const noop = await evaluateMarketStateForEmailAction({
      symbol: 'BTCUSDT',
      spotPrice: 95000,
      mlAnalysis: {
        best15mAction: {
          title: 'Long Momentum (Post-Only Bid)',
          nowBenefitPct: 0.14,
          min15BenefitPct: 0.72,
          confidencePct: 84,
          rationale: 'Strong bid imbalance and Kalman drift.',
        },
        errorMargin15mPct: 0.18,
      },
    });
    expect(noop).toBeNull();
    expect(fetchCalls.length).toBe(0);

    // Register user's Gmail account
    updateGmailAlertConfig({
      enabled: true,
      recipientEmail: 'utkan.alerts@gmail.com',
      cooldownSeconds: 60,
    });
    expect(getGmailAlertConfig().recipientEmail).toBe('utkan.alerts@gmail.com');

    // Trigger necessary market action email (ML 15m Signal)
    const sent = await evaluateMarketStateForEmailAction({
      symbol: 'BTCUSDT',
      spotPrice: 95120,
      mlAnalysis: {
        best15mAction: {
          title: 'Long Momentum (Post-Only Bid)',
          nowBenefitPct: 0.15,
          min15BenefitPct: 0.68,
          confidencePct: 82,
          rationale: 'Kalman-Ridge positive drift with low toxicity.',
        },
        errorMargin15mPct: 0.19,
      },
    });

    expect(sent).not.toBeNull();
    expect(sent!.deliveryStatus).toBe('SENT_GMAIL_SMTP');
    expect(sent!.recipientEmail).toBe('utkan.alerts@gmail.com');
    expect(sent!.subject).toContain('BTCUSDT');
    expect(sent!.htmlBody).toContain('Long Momentum (Post-Only Bid)');

    const sendCalls = fetchCalls.filter((c) => c.url.endsWith('/api/alerts/send-email'));
    expect(sendCalls.length).toBe(1);
    expect(sendCalls[0].body.recipientEmail).toBe('utkan.alerts@gmail.com');

    // Immediate repeat in same category is blocked by cooldown (no inbox spam)
    const throttled = await evaluateMarketStateForEmailAction({
      symbol: 'BTCUSDT',
      spotPrice: 95130,
      mlAnalysis: {
        best15mAction: {
          title: 'Long Momentum (Post-Only Bid)',
          nowBenefitPct: 0.15,
          min15BenefitPct: 0.75,
          confidencePct: 85,
          rationale: 'Repeat tick inside cooldown window.',
        },
        errorMargin15mPct: 0.19,
      },
    });
    expect(throttled).toBeNull();

    // Distinct necessary action category (Spoofing / VPIN Defense) still fires immediately
    const defense = await evaluateMarketStateForEmailAction({
      symbol: 'BTCUSDT',
      spotPrice: 94900,
      microstructureAi: {
        midPrice: 94900,
        microPrice: 94892,
        microMidDivergenceBps: -0.84,
        spreadBps: 4.5,
        orderBookImbalance: -0.62,
        ofi: -48,
        predictedTickPressureBps: -2.1,
        vpin: 0.84,
        isolationAnomalyScore: 0.81,
        anomalyType: 'ASK_WALL_SPOOF',
        bidTotalDepth: 22,
        askTotalDepth: 95,
        historyToxicity: [0.5, 0.7, 0.84],
      },
    });
    expect(defense).not.toBeNull();
    expect(defense!.category).toBe('SPOOF_VPIN_DEFENSE');
    expect(getEmailNotificationHistory().length).toBe(2);
  });

  test('Gmail Alerts modal saves Gmail address and sends test notification cleanly', async () => {
    const mockFetch = jest.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({
        ok: true,
        deliveryMode: 'OUTBOX_QUEUED_NO_APP_PASSWORD',
        messageId: 'outbox-1',
        detail: 'Queued in local outbox',
      }),
    }));
    (globalThis as unknown as { fetch: unknown }).fetch = mockFetch;

    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
    act(() => {
      root!.render(<GlobalExecutionPortalHost />);
    });

    const pill = document.body.querySelector('[data-testid="gmail-alerts-pill"]') as HTMLButtonElement | null;
    expect(pill).not.toBeNull();
    act(() => {
      pill!.click();
    });

    const modal = document.body.querySelector('[data-testid="gmail-alerts-modal"]');
    expect(modal).not.toBeNull();

    const input = document.body.querySelector('[data-testid="gmail-recipient-input"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')?.set;
    act(() => {
      setter?.call(input, 'trader.desk@gmail.com');
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });

    const saveBtn = document.body.querySelector('[data-testid="gmail-save-btn"]') as HTMLButtonElement;
    act(() => {
      saveBtn.click();
    });
    expect(getGmailAlertConfig().recipientEmail).toBe('trader.desk@gmail.com');

    const testBtn = document.body.querySelector('[data-testid="gmail-test-btn"]') as HTMLButtonElement;
    await act(async () => {
      testBtn.click();
      await Promise.resolve();
    });

    expect(getEmailNotificationHistory().length).toBe(1);
    expect(getEmailNotificationHistory()[0].category).toBe('TEST_NOTIFICATION');
    expect(getEmailNotificationHistory()[0].deliveryStatus).toBe('QUEUED_OUTBOX');
  });
});
