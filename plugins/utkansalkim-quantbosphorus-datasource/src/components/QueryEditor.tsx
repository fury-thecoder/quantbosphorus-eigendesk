import React, { ChangeEvent } from 'react';
import { QueryEditorProps, SelectableValue } from '@grafana/data';
import { InlineField, InlineFieldRow, Input, Select } from '@grafana/ui';
import {
  AuthorBadge,
  FeedMode,
  MarketUniverse,
  RegimePreset,
  StreamType,
} from '@quantbosphorus/quant-core';
import { QuantBosphorusDataSource } from '../datasource';
import { DEFAULT_QUANT_QUERY, QuantDataSourceOptions, QuantQuery } from '../types';

type Props = QueryEditorProps<QuantBosphorusDataSource, QuantQuery, QuantDataSourceOptions>;

const STREAM_OPTIONS: Array<SelectableValue<StreamType>> = [
  { label: '3D Volatility, Yield & Greeks Surfaces (SURFACE_IV)', value: 'SURFACE_IV' },
  { label: 'Real-Time L2 Order Book & Toxic Flow (ORDERBOOK_L2)', value: 'ORDERBOOK_L2' },
  { label: 'Multi-Asset Correlation Topology & RMT (MULTI_ASSET_TOPOLOGY)', value: 'MULTI_ASSET_TOPOLOGY' },
  { label: 'Yield Curve Term-Structure Surface (YIELD_CURVE)', value: 'YIELD_CURVE' },
  { label: 'Monte Carlo, Backtester & AI Telemetry (MONTECARLO_BACKTEST)', value: 'MONTECARLO_BACKTEST' },
  { label: 'Derivatives Flow: Hawkes, Liq Heatmap, GEX & Lead-Lag (DERIVATIVES_FLOW)', value: 'DERIVATIVES_FLOW' },
];

const UNIVERSE_OPTIONS: Array<SelectableValue<MarketUniverse>> = [
  { label: 'Crypto Majors (Live Binance + Deribit)', value: 'CRYPTO_MAJORS' },
  { label: 'Bosphorus & Global Macro (BIST100, USDTRY, SPX, GOLD)', value: 'BOSPHORUS_MACRO' },
];

const FEED_OPTIONS: Array<SelectableValue<FeedMode>> = [
  { label: 'Auto Hybrid (Live WS + Simulator)', value: 'AUTO_HYBRID' },
  { label: 'Live Public WS', value: 'LIVE_PUBLIC_WS' },
  { label: 'Deterministic Simulator', value: 'DETERMINISTIC_SIMULATOR' },
];

const REGIME_OPTIONS: Array<SelectableValue<RegimePreset>> = [
  { label: 'Calm Equilibrium', value: 'CALM_EQUILIBRIUM' },
  { label: '2010 Flash Crash / Liquidity Vacuum', value: 'FLASH_CRASH' },
  { label: 'Gamma Squeeze / Vol Spike', value: 'GAMMA_SQUEEZE' },
  { label: 'Yield Curve Inversion (2s10s < 0)', value: 'YIELD_INVERSION' },
];

export const QueryEditor: React.FC<Props> = ({ query, onChange, onRunQuery }) => {
  const q: QuantQuery = { ...(DEFAULT_QUANT_QUERY as QuantQuery), ...query };

  const update = (patch: Partial<QuantQuery>) => {
    onChange({ ...q, ...patch });
    onRunQuery();
  };

  return (
    <div>
      <InlineFieldRow>
        <InlineField label="Stream Type" labelWidth={14}>
          <Select
            width={34}
            options={STREAM_OPTIONS}
            value={q.streamType}
            onChange={(v) => update({ streamType: v.value || 'SURFACE_IV' })}
          />
        </InlineField>
        <InlineField label="Universe" labelWidth={12}>
          <Select
            width={28}
            options={UNIVERSE_OPTIONS}
            value={q.universe}
            onChange={(v) => update({ universe: v.value || 'CRYPTO_MAJORS' })}
          />
        </InlineField>
      </InlineFieldRow>

      <InlineFieldRow>
        <InlineField label="Symbol" labelWidth={14}>
          <Input
            width={16}
            value={q.symbol}
            onChange={(e: ChangeEvent<HTMLInputElement>) =>
              update({ symbol: e.target.value.toUpperCase() })
            }
          />
        </InlineField>
        <InlineField label="Feed Mode" labelWidth={12}>
          <Select
            width={24}
            options={FEED_OPTIONS}
            value={q.feedMode}
            onChange={(v) => update({ feedMode: v.value || 'AUTO_HYBRID' })}
          />
        </InlineField>
        <InlineField label="Regime Preset" labelWidth={14}>
          <Select
            width={24}
            options={REGIME_OPTIONS}
            value={q.regimePreset}
            onChange={(v) => update({ regimePreset: v.value || 'CALM_EQUILIBRIUM' })}
          />
        </InlineField>
      </InlineFieldRow>

      <InlineFieldRow>
        <InlineField label="Depth Levels" labelWidth={14}>
          <Input
            type="number"
            width={10}
            value={q.depthLevels}
            onChange={(e: ChangeEvent<HTMLInputElement>) =>
              update({ depthLevels: Math.max(8, Math.min(25, Number(e.target.value) || 20)) })
            }
          />
        </InlineField>
        <InlineField label="Tick (ms)" labelWidth={12}>
          <Input
            type="number"
            width={12}
            value={q.tickIntervalMs}
            onChange={(e: ChangeEvent<HTMLInputElement>) =>
              update({ tickIntervalMs: Math.max(200, Math.min(3000, Number(e.target.value) || 450)) })
            }
          />
        </InlineField>
      </InlineFieldRow>

      <div style={{ marginTop: 8 }}>
        <AuthorBadge pluginTitle="Streaming Query Editor" compact />
      </div>
    </div>
  );
};

