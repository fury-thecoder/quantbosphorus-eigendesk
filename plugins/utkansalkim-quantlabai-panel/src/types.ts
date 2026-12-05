import { LlmBriefingConfig, StochasticModelType } from '@quantbosphorus/quant-core';

export type QuantLabTab = 'MONTE_CARLO' | 'BACKTEST_HRP' | 'AI_RISK_OFFICER';

export interface QuantLabAiOptions {
  defaultTab: QuantLabTab;
  defaultModel: StochasticModelType;
  numPaths: number;
  horizonDays: number;
  llmProvider: LlmBriefingConfig['provider'];
  llmApiKey: string;
  llmEndpointUrl: string;
  llmModelName: string;
}

export const DEFAULT_QUANTLAB_OPTIONS: QuantLabAiOptions = {
  defaultTab: 'MONTE_CARLO',
  defaultModel: 'HESTON',
  numPaths: 1500,
  horizonDays: 30,
  llmProvider: 'NONE',
  llmApiKey: '',
  llmEndpointUrl: 'http://localhost:11434/v1/chat/completions',
  llmModelName: 'gemini-2.5-flash',
};

