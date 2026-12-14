import React, { act } from 'react';
import { createRoot, Root } from 'react-dom/client';
import { EigenDeskWebApp } from '../EigenDeskWebApp';

describe('EigenDesk Standalone Web Interface (Owari-Inspired Institutional UI)', () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;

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
  });

  test('Renders trading terminal workspace, Pricing Window, Arbitrage Spreads, Landing toggle, Whale/Gmail controls, and author badge', () => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);

    act(() => {
      root!.render(<EigenDeskWebApp />);
    });

    const text = document.body.textContent || '';
    expect(text).toContain('eigendesk');
    expect(text).toContain('Pricing Window');
    expect(text).toContain('Arbitrage');
    expect(text).toContain('BID');
    expect(text).toContain('OFR');
    expect(text).toContain('Utkan Salkım');
    expect(text).toContain('2024502090');

    // Global Whale & Gmail controls and Global Execution Switch are mounted
    expect(document.body.querySelector('[data-testid="global-execution-switch"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="gmail-alerts-pill"]')).not.toBeNull();
    expect(document.body.querySelector('[data-testid="whale-radar-pill"]')).not.toBeNull();

    // Switch to Editorial Landing Overview and back to Dashboard
    const landingBtn = Array.from(document.body.querySelectorAll('button')).find(
      (b) => b.textContent?.includes('Landing Overview')
    );
    expect(landingBtn).toBeDefined();
    act(() => {
      landingBtn!.click();
    });
    expect(document.body.textContent || '').toContain('Elevate Your Quantitative Trading with EigenDesk');

    const openBtn = document.body.querySelector('[data-testid="landing-open-terminal-btn"]') as HTMLButtonElement | null;
    expect(openBtn).not.toBeNull();
    act(() => {
      openBtn!.click();
    });
    expect(document.body.textContent || '').toContain('Pricing Window');
  });
});
