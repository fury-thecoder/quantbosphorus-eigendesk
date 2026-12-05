import React, { ChangeEvent } from 'react';
import { DataSourcePluginOptionsEditorProps, SelectableValue } from '@grafana/data';
import { InlineField, Input, Select } from '@grafana/ui';
import { AuthorBadge, FeedMode, LlmBriefingConfig, MarketUniverse } from '@quantbosphorus/quant-core';
import { QuantDataSourceOptions } from '../types';

type Props = DataSourcePluginOptionsEditorProps<QuantDataSourceOptions>;

const FEED_MODE_OPTIONS: Array<SelectableValue<FeedMode>> = [
  { label: 'Auto Hybrid (Live Binance/Deribit WS + Simulator Fallback)', value: 'AUTO_HYBRID' },
  { label: 'Live Public WebSocket Only', value: 'LIVE_PUBLIC_WS' },
  { label: 'Deterministic Quant Simulator Only (100% Offline)', value: 'DETERMINISTIC_SIMULATOR' },
];

const UNIVERSE_OPTIONS: Array<SelectableValue<MarketUniverse>> = [
  { label: 'Crypto Majors & Live Options (BTC, ETH, SOL...)', value: 'CRYPTO_MAJORS' },
  { label: 'Bosphorus & Global Macro (BIST100, USDTRY, SPX, GOLD...)', value: 'BOSPHORUS_MACRO' },
];

const LLM_PROVIDER_OPTIONS: Array<SelectableValue<LlmBriefingConfig['provider']>> = [
  { label: 'Zero-Key Quantitative Synthesis Engine (Default)', value: 'NONE' },
  { label: 'Google Gemini API (gemini-2.5-flash)', value: 'GEMINI' },
  { label: 'OpenAI-Compatible / Local Ollama Endpoint', value: 'OPENAI_COMPATIBLE' },
];

export const ConfigEditor: React.FC<Props> = ({ options, onOptionsChange }) => {
  const jsonData = options.jsonData || {};

  const updateJson = (patch: Partial<QuantDataSourceOptions>) => {
    onOptionsChange({
      ...options,
      jsonData: { ...jsonData, ...patch },
    });
  };

  return (
    <div style={{ maxWidth: 680 }}>
      <h3 style={{ marginBottom: 12 }}>QuantBosphorus Streaming Engine Settings</h3>

      <InlineField label="Default Feed Mode" labelWidth={24} tooltip="Auto Hybrid connects to Binance & Deribit WebSockets with instant simulator fallback">
        <Select
          width={42}
          options={FEED_MODE_OPTIONS}
          value={jsonData.defaultFeedMode || 'AUTO_HYBRID'}
          onChange={(v) => updateJson({ defaultFeedMode: v.value || 'AUTO_HYBRID' })}
        />
      </InlineField>

      <InlineField label="Default Asset Universe" labelWidth={24}>
        <Select
          width={42}
          options={UNIVERSE_OPTIONS}
          value={jsonData.defaultUniverse || 'CRYPTO_MAJORS'}
          onChange={(v) => updateJson({ defaultUniverse: v.value || 'CRYPTO_MAJORS' })}
        />
      </InlineField>

      <InlineField label="Binance WS Override" labelWidth={24} tooltip="Optional custom Binance combined stream WebSocket URL">
        <Input
          width={42}
          placeholder="wss://data-stream.binance.vision/stream"
          value={jsonData.binanceWsUrl || ''}
          onChange={(e: ChangeEvent<HTMLInputElement>) => updateJson({ binanceWsUrl: e.target.value })}
        />
      </InlineField>

      <InlineField label="Deribit WS Override" labelWidth={24} tooltip="Optional custom Deribit JSON-RPC WebSocket URL">
        <Input
          width={42}
          placeholder="wss://www.deribit.com/ws/api/v2"
          value={jsonData.deribitWsUrl || ''}
          onChange={(e: ChangeEvent<HTMLInputElement>) => updateJson({ deribitWsUrl: e.target.value })}
        />
      </InlineField>

      <InlineField label="Optional AI Officer LLM" labelWidth={24}>
        <Select
          width={42}
          options={LLM_PROVIDER_OPTIONS}
          value={jsonData.llmProvider || 'NONE'}
          onChange={(v) => updateJson({ llmProvider: v.value || 'NONE' })}
        />
      </InlineField>

      <div style={{ marginTop: 16 }}>
        <AuthorBadge pluginTitle="Streaming Data Source Configuration" />
      </div>
    </div>
  );
};

