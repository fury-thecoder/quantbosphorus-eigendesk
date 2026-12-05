import React from 'react';
import { createRoot, Root } from 'react-dom/client';
import { act } from 'react';
import { firstValueFrom } from 'rxjs';
import { DataSourceInstanceSettings, LoadingState, PanelData } from '@grafana/data';

function mountComponent(element: React.ReactElement): {
  container: HTMLDivElement;
  getBadgeText: () => string;
  unmount: () => void;
} {
  const container = document.createElement('div');
  document.body.appendChild(container);
  let root: Root;
  act(() => {
    root = createRoot(container);
    root.render(element);
  });
  return {
    container,
    getBadgeText: () =>
      container.querySelector('[data-testid="quantbosphorus-author-badge"]')?.textContent || '',
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}
import { QuantBosphorusDataSource } from '../datasource';
import { ConfigEditor } from '../components/ConfigEditor';
import { QueryEditor } from '../components/QueryEditor';
import { QuantDataSourceOptions, QuantQuery } from '../types';
import { EigenDesk3DPanel } from '../../../utkansalkim-eigendesk3d-panel/src/components/EigenDesk3DPanel';
import { DEFAULT_EIGENDESK3D_OPTIONS } from '../../../utkansalkim-eigendesk3d-panel/src/types';
import { LobMicrostructurePanel } from '../../../utkansalkim-lobmicrostructure-panel/src/components/LobMicrostructurePanel';
import { DEFAULT_LOB_OPTIONS } from '../../../utkansalkim-lobmicrostructure-panel/src/types';
import { MarketTopologyPanel } from '../../../utkansalkim-markettopology-panel/src/components/MarketTopologyPanel';
import { DEFAULT_TOPOLOGY_OPTIONS } from '../../../utkansalkim-markettopology-panel/src/types';
import { QuantLabAiPanel } from '../../../utkansalkim-quantlabai-panel/src/components/QuantLabAiPanel';
import { DEFAULT_QUANTLAB_OPTIONS } from '../../../utkansalkim-quantlabai-panel/src/types';
import { DerivativesFlowPanel } from '../../../utkansalkim-derivativesflow-panel/src/components/DerivativesFlowPanel';
import { DEFAULT_DERIVATIVES_FLOW_OPTIONS } from '../../../utkansalkim-derivativesflow-panel/src/types';

function createMockPanelData(series: PanelData['series'] = []): PanelData {
  return {
    state: LoadingState.Streaming,
    series,
    timeRange: {
      from: Date.now() - 900000,
      to: Date.now(),
      raw: { from: 'now-15m', to: 'now' },
    } as unknown as PanelData['timeRange'],
  };
}

describe('QuantBosphorus / EigenDesk 6-Plugin Suite Integration & Mandatory Attribution', () => {
  const dsSettings = {
    id: 1,
    uid: 'quantbosphorus-ds',
    type: 'utkansalkim-quantbosphorus-datasource',
    name: 'QuantBosphorus Streaming Engine',
    jsonData: {
      defaultFeedMode: 'DETERMINISTIC_SIMULATOR',
      defaultUniverse: 'CRYPTO_MAJORS',
    },
  } as unknown as DataSourceInstanceSettings<QuantDataSourceOptions>;

  test('Custom Streaming DataSource emits valid DataFrames for all 6 stream types and passes testDatasource()', async () => {
    const ds = new QuantBosphorusDataSource(dsSettings);
    const health = await ds.testDatasource();
    expect(health.status).toBe('success');
    expect(health.message).toContain('Utkan Salkım');
    expect(health.message).toContain('2024502090');

    const streamTypes: Array<QuantQuery['streamType']> = [
      'SURFACE_IV',
      'YIELD_CURVE',
      'ORDERBOOK_L2',
      'MULTI_ASSET_TOPOLOGY',
      'MONTECARLO_BACKTEST',
      'DERIVATIVES_FLOW',
    ];

    for (const streamType of streamTypes) {
      const response = await firstValueFrom(
        ds.query({
          requestId: `req-${streamType}`,
          targets: [
            {
              refId: 'A',
              streamType,
              symbol: 'BTCUSDT',
              universe: 'CRYPTO_MAJORS',
              feedMode: 'DETERMINISTIC_SIMULATOR',
              regimePreset: 'CALM_EQUILIBRIUM',
              depthLevels: 15,
              tickIntervalMs: 500,
              rollingWindow: 90,
            },
          ],
        } as unknown as Parameters<QuantBosphorusDataSource['query']>[0])
      );

      expect(response.state).toBe(LoadingState.Streaming);
      expect(response.data.length).toBe(1);
      expect(response.data[0].fields.length).toBeGreaterThan(0);

      if (streamType === 'DERIVATIVES_FLOW') {
        const flow = (response.data[0].meta?.custom as Record<string, any>)?.derivativesFlow;
        expect(flow).toBeDefined();
        expect(flow.hawkes.univariate.eventCount).toBeGreaterThan(0);
        expect(flow.liquidationHeatmap.filledColumns).toBeGreaterThan(0);
        expect(flow.gex.strikes.length).toBeGreaterThan(0);
        expect(flow.leadLag.venues.length).toBe(3);
      }
    }
  });

  test('DataSource ConfigEditor and QueryEditor visibly display Utkan Salkım (2024502090)', () => {
    const cfg = mountComponent(
      <ConfigEditor
        options={{ jsonData: {} } as Parameters<typeof ConfigEditor>[0]['options']}
        onOptionsChange={jest.fn()}
      />
    );
    expect(cfg.getBadgeText()).toContain('Utkan Salkım');
    expect(cfg.getBadgeText()).toContain('2024502090');
    cfg.unmount();

    const ds = new QuantBosphorusDataSource(dsSettings);
    const qe = mountComponent(
      <QueryEditor
        datasource={ds}
        query={{ refId: 'A' } as QuantQuery}
        onChange={jest.fn()}
        onRunQuery={jest.fn()}
      />
    );
    expect(qe.getBadgeText()).toContain('Utkan Salkım');
    expect(qe.getBadgeText()).toContain('2024502090');
    qe.unmount();
  });

  test('All 5 Panel Plugins render cleanly and visibly display Utkan Salkım (2024502090)', () => {
    const baseProps = {
      id: 1,
      data: createMockPanelData(),
      width: 760,
      height: 440,
      timeRange: createMockPanelData().timeRange,
      timeZone: 'browser',
      transparent: false,
      title: 'Test Panel',
      fieldConfig: { defaults: {}, overrides: [] },
      onFieldConfigChange: jest.fn(),
      onOptionsChange: jest.fn(),
      onChangeTimeRange: jest.fn(),
      replaceVariables: (s: string) => s,
      renderCounter: 1,
    };

    const p1 = mountComponent(
      <EigenDesk3DPanel {...(baseProps as any)} options={DEFAULT_EIGENDESK3D_OPTIONS} />
    );
    expect(p1.getBadgeText()).toContain('Utkan Salkım');
    expect(p1.getBadgeText()).toContain('2024502090');
    p1.unmount();

    const p2 = mountComponent(
      <LobMicrostructurePanel {...(baseProps as any)} options={DEFAULT_LOB_OPTIONS} />
    );
    expect(p2.getBadgeText()).toContain('Utkan Salkım');
    expect(p2.getBadgeText()).toContain('2024502090');
    p2.unmount();

    const p3 = mountComponent(
      <MarketTopologyPanel {...(baseProps as any)} options={DEFAULT_TOPOLOGY_OPTIONS} />
    );
    expect(p3.getBadgeText()).toContain('Utkan Salkım');
    expect(p3.getBadgeText()).toContain('2024502090');
    p3.unmount();

    const p4 = mountComponent(
      <QuantLabAiPanel {...(baseProps as any)} options={DEFAULT_QUANTLAB_OPTIONS} />
    );
    expect(p4.getBadgeText()).toContain('Utkan Salkım');
    expect(p4.getBadgeText()).toContain('2024502090');
    p4.unmount();

    const p5 = mountComponent(
      <DerivativesFlowPanel {...(baseProps as any)} options={DEFAULT_DERIVATIVES_FLOW_OPTIONS} />
    );
    expect(p5.getBadgeText()).toContain('Utkan Salkım');
    expect(p5.getBadgeText()).toContain('2024502090');
    p5.unmount();
  });
});
