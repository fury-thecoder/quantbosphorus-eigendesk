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

  test('Renders Dashboard Summary with Model Launchpad Containers, Landing Overview above Dashboard in sidebar, and full Grafana panel interfaces per mode', () => {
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

    // 1. Verify Landing Overview is placed ABOVE Dashboard Summary in the left sidebar
    const sidebar = document.body.querySelector('[data-testid="eigendesk-sidebar"]');
    expect(sidebar).not.toBeNull();
    const navLanding = sidebar!.querySelector('[data-testid="nav-LANDING"]') as HTMLButtonElement | null;
    const navDashboard = sidebar!.querySelector('[data-testid="nav-DASHBOARD"]') as HTMLButtonElement | null;
    expect(navLanding).not.toBeNull();
    expect(navDashboard).not.toBeNull();
    // Node.DOCUMENT_POSITION_FOLLOWING (4) means navDashboard comes AFTER navLanding in DOM order
    expect(navLanding!.compareDocumentPosition(navDashboard!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    // Separated left-side menu modes exist
    expect(sidebar!.querySelector('[data-testid="nav-MOD_MONTE_CARLO"]')).not.toBeNull();
    expect(sidebar!.querySelector('[data-testid="nav-MOD_3D_MST"]')).not.toBeNull();
    expect(sidebar!.querySelector('[data-testid="nav-MOD_2D_RMT"]')).not.toBeNull();
    expect(sidebar!.querySelector('[data-testid="nav-MOD_3D_VOL"]')).not.toBeNull();
    expect(sidebar!.querySelector('[data-testid="nav-MOD_LOB_VPIN"]')).not.toBeNull();
    expect(sidebar!.querySelector('[data-testid="nav-MOD_DERIBIT_GEX"]')).not.toBeNull();
    expect(sidebar!.querySelector('[data-testid="nav-GRAFANA_COCKPIT"]')).not.toBeNull();

    // 2. Verify Dashboard Summary has clickable Model Launchpad Containers
    const mcCard = document.body.querySelector('[data-testid="model-card-MOD_MONTE_CARLO"]') as HTMLElement | null;
    const mstCard = document.body.querySelector('[data-testid="model-card-MOD_3D_MST"]') as HTMLElement | null;
    const volCard = document.body.querySelector('[data-testid="model-card-MOD_3D_VOL"]') as HTMLElement | null;
    const lobCard = document.body.querySelector('[data-testid="model-card-MOD_LOB_VPIN"]') as HTMLElement | null;
    const gexCard = document.body.querySelector('[data-testid="model-card-MOD_DERIBIT_GEX"]') as HTMLElement | null;
    expect(mcCard).not.toBeNull();
    expect(mstCard).not.toBeNull();
    expect(volCard).not.toBeNull();
    expect(lobCard).not.toBeNull();
    expect(gexCard).not.toBeNull();

    // 3. Clicking Monte Carlo container opens the full un-simplified QuantLabAiPanel Grafana interface
    act(() => {
      mcCard!.click();
    });
    const mcText = document.body.textContent || '';
    expect(mcText).toContain('HESTON');
    expect(mcText).toContain('MERTON JUMP');
    expect(mcText).toContain('GBM');
    expect(mcText).toContain('VaR 95%');
    expect(mcText).toContain('CVaR 99%');

    // 4. Clicking 3D Econophysics Mantegna MST in the left sidebar opens the full MarketTopologyPanel Grafana interface
    const navMst = sidebar!.querySelector('[data-testid="nav-MOD_3D_MST"]') as HTMLButtonElement;
    act(() => {
      navMst.click();
    });
    const mstText = document.body.textContent || '';
    expect(mstText).toContain('Mantegna MST');
    expect(mstText).toContain('AR:');

    // 5. Clicking Landing Overview renders the Landing page while keeping the sidebar visible
    act(() => {
      navLanding!.click();
    });
    expect(document.body.textContent || '').toContain('Elevate Your Quantitative Trading with EigenDesk');
    expect(document.body.querySelector('[data-testid="eigendesk-sidebar"]')).not.toBeNull();

    const openBtn = document.body.querySelector('[data-testid="landing-open-terminal-btn"]') as HTMLButtonElement | null;
    expect(openBtn).not.toBeNull();
    act(() => {
      openBtn!.click();
    });
    expect(document.body.textContent || '').toContain('Pricing Window');
  });
});
