import { DataQuery, DataSourceJsonData } from '@grafana/data';
import {
  FeedMode,
  LlmBriefingConfig,
  MarketUniverse,
  RegimePreset,
  StreamType,
} from '@quantbosphorus/quant-core';

export interface QuantQuery extends DataQuery {
  streamType: StreamType;
  symbol: string;
  universe: MarketUniverse;
  feedMode: FeedMode;
  regimePreset: RegimePreset;
  depthLevels: number;
  tickIntervalMs: number;
  rollingWindow: number;
}

export const DEFAULT_QUANT_QUERY: Partial<QuantQuery> = {
  streamType: 'SURFACE_IV',
  symbol: 'BTCUSDT',
  universe: 'CRYPTO_MAJORS',
  feedMode: 'AUTO_HYBRID',
  regimePreset: 'CALM_EQUILIBRIUM',
  depthLevels: 20,
  tickIntervalMs: 450,
  rollingWindow: 90,
};

export interface QuantDataSourceOptions extends DataSourceJsonData {
  defaultFeedMode?: FeedMode;
  defaultUniverse?: MarketUniverse;
  binanceWsUrl?: string;
  deribitWsUrl?: string;
  llmProvider?: LlmBriefingConfig['provider'];
  llmEndpointUrl?: string;
  llmModelName?: string;
}

