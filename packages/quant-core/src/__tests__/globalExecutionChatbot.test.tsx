import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import {
  allocateEigenDeskSharedMemory,
  analyzeRealtimeMarketActions,
  answerChatbotBulletQuery,
  AuthorBadge,
  bindGlobalExecutionSharedMemory,
  fetchLiveMarketAndWebIntel,
  isGlobalExecutionActive,
  isGlobalExecutionPausedInSab,
  setGlobalExecutionActive,
  toggleGlobalExecution,
} from '../index';

describe('Global Execution Switch, Bullet-Point Market/Web ML Chatbot, 1-Shot Audio Confirmation & 0-15m Benefit Analyzer', () => {
  afterEach(() => {
    setGlobalExecutionActive(false);
    bindGlobalExecutionSharedMemory(null);
  });

  test('Spec 1: Global Switch toggles system-wide diagram suspension bit in SharedArrayBuffer cleanly', () => {
    const views = allocateEigenDeskSharedMemory();
    bindGlobalExecutionSharedMemory(views);
    setGlobalExecutionActive(false);

    expect(isGlobalExecutionActive()).toBe(false);
    expect(isGlobalExecutionPausedInSab(views)).toBe(false);

    const on = toggleGlobalExecution();
    expect(on.active).toBe(true);
    expect(isGlobalExecutionActive()).toBe(true);
    expect(isGlobalExecutionPausedInSab(views)).toBe(true);

    const off = toggleGlobalExecution();
    expect(off.active).toBe(false);
    expect(isGlobalExecutionPausedInSab(views)).toBe(false);
  });

  test('Spec 2 & 4: Real-time ML engine minimizes latency/error margin, generates strict bullets, and ranks 5 actions for Now & +15m', async () => {
    const origFetch = globalThis.fetch;
    // Simulate offline/fast local path so Jest never blocks on external network
    (globalThis as unknown as { fetch: unknown }).fetch = undefined;
    try {
      const intel = await fetchLiveMarketAndWebIntel('BTCUSDT');
      const analysis = analyzeRealtimeMarketActions(intel);

      expect(analysis.computeLatencyMs).toBeLessThan(25);
      expect(analysis.errorMarginNowPct).toBeGreaterThan(0);
      expect(analysis.errorMarginNowPct).toBeLessThan(0.5);
      expect(analysis.errorMargin15mPct).toBeGreaterThan(0);
      expect(analysis.errorMargin15mPct).toBeLessThan(1.0);

      // Strict bullet-point summary
      expect(analysis.bullets.length).toBeGreaterThanOrEqual(5);
      for (const bullet of analysis.bullets) {
        expect(bullet.length).toBeGreaterThan(15);
        expect(bullet.includes('\n')).toBe(false);
      }

      // 5 ranked actions with finite Now %, Next 15m %, and 6-point 0..15m curve
      expect(analysis.actions.length).toBe(5);
      expect(analysis.horizonLabels).toEqual(['Now', '+3m', '+6m', '+9m', '+12m', '+15m']);
      for (const actItem of analysis.actions) {
        expect(Number.isFinite(actItem.nowBenefitPct)).toBe(true);
        expect(Number.isFinite(actItem.min15BenefitPct)).toBe(true);
        expect(actItem.curvePct.length).toBe(6);
      }

      // Follow-up chatbot query strictly returns bullet points
      const reply = answerChatbotBulletQuery('What are the best 15m trades and benefit %?', analysis);
      expect(reply.bullets.length).toBeGreaterThanOrEqual(3);
      expect(reply.plainSpeechText.length).toBeGreaterThan(20);
    } finally {
      (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    }
  });

  test('Spec 1, 2 & 3: Singleton Global Switch mounts strictly once, opens overlay, and plays audio strictly ONCE only on user button click', async () => {
    const origFetch = globalThis.fetch;
    (globalThis as unknown as { fetch: unknown }).fetch = undefined;

    const speakMock = jest.fn((utt: { onend?: () => void }) => {
      if (typeof utt?.onend === 'function') utt.onend();
    });
    const cancelMock = jest.fn();
    Object.defineProperty(window, 'speechSynthesis', {
      configurable: true,
      value: { speak: speakMock, cancel: cancelMock },
    });

    const hostA = document.createElement('div');
    const hostB = document.createElement('div');
    document.body.appendChild(hostA);
    document.body.appendChild(hostB);
    let rootA!: Root;
    let rootB!: Root;

    try {
      // Mount TWO AuthorBadges simulating multi-panel Grafana dashboard -> strictly ONE Global Switch portal!
      act(() => {
        rootA = createRoot(hostA);
        rootB = createRoot(hostB);
        rootA.render(<AuthorBadge pluginTitle="Panel A" compact />);
        rootB.render(<AuthorBadge pluginTitle="Panel B" compact />);
      });

      const switches = document.body.querySelectorAll('[data-testid="global-execution-switch"]');
      expect(switches.length).toBe(1);
      expect(document.body.querySelector('[data-testid="global-execution-overlay"]')).toBeNull();

      // Click the single Global Switch -> suspends all diagrams & activates Chatbot overlay
      await act(async () => {
        (switches[0] as HTMLButtonElement).click();
        await Promise.resolve();
        await Promise.resolve();
      });

      expect(isGlobalExecutionActive()).toBe(true);
      const overlay = document.body.querySelector('[data-testid="global-execution-overlay"]');
      expect(overlay).not.toBeNull();
      expect(overlay?.textContent).toContain('ALL BACKGROUND DIAGRAMS SUSPENDED');
      expect(overlay?.textContent).toContain('Utkan Salkım');
      expect(overlay?.textContent).toContain('2024502090');

      // Audio MUST NOT auto-play before user confirms via the small audio button
      expect(speakMock).toHaveBeenCalledTimes(0);

      const audioBtn = document.body.querySelector('[data-testid="audio-confirm-play-btn"]') as HTMLButtonElement | null;
      expect(audioBtn).not.toBeNull();

      // User clicks small confirmation button -> repeats written summary aloud strictly ONCE
      act(() => {
        audioBtn!.click();
      });
      expect(speakMock).toHaveBeenCalledTimes(1);
      expect(audioBtn!.disabled).toBe(true);
    } finally {
      act(() => {
        rootA.unmount();
        rootB.unmount();
      });
      hostA.remove();
      hostB.remove();
      (globalThis as unknown as { fetch: unknown }).fetch = origFetch;
    }
  });
});

