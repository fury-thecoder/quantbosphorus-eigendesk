import { PanelPlugin } from '@grafana/data';
import { QuantLabAiPanel } from './components/QuantLabAiPanel';
import { DEFAULT_QUANTLAB_OPTIONS, QuantLabAiOptions } from './types';

export const plugin = new PanelPlugin<QuantLabAiOptions>(QuantLabAiPanel).setPanelOptions((builder) => {
  return builder
    .addSelect({
      path: 'defaultTab',
      name: 'Default Active Workbench Tab',
      defaultValue: DEFAULT_QUANTLAB_OPTIONS.defaultTab,
      settings: {
        options: [
          { value: 'MONTE_CARLO', label: 'Monte Carlo VaR/CVaR Fan Cone' },
          { value: 'BACKTEST_HRP', label: 'Walk-Forward Backtester & HRP Weights' },
          { value: 'AI_RISK_OFFICER', label: 'AI Quantitative Risk Officer Briefing' },
        ],
      },
    })
    .addSelect({
      path: 'defaultModel',
      name: 'Default Stochastic Model',
      defaultValue: DEFAULT_QUANTLAB_OPTIONS.defaultModel,
      settings: {
        options: [
          { value: 'HESTON', label: 'Heston Stochastic Volatility' },
          { value: 'MERTON_JUMP', label: 'Merton Jump-Diffusion' },
          { value: 'GBM', label: 'Geometric Brownian Motion (GBM)' },
        ],
      },
    })
    .addSliderInput({
      path: 'numPaths',
      name: 'Monte Carlo Paths (WebWorker)',
      defaultValue: DEFAULT_QUANTLAB_OPTIONS.numPaths,
      settings: { min: 500, max: 5000, step: 250 },
    })
    .addSliderInput({
      path: 'horizonDays',
      name: 'Simulation Horizon (Days)',
      defaultValue: DEFAULT_QUANTLAB_OPTIONS.horizonDays,
      settings: { min: 7, max: 180, step: 1 },
    })
    .addSelect({
      path: 'llmProvider',
      name: 'Optional LLM Risk Officer Provider',
      defaultValue: DEFAULT_QUANTLAB_OPTIONS.llmProvider,
      settings: {
        options: [
          { value: 'NONE', label: 'Zero-Key Quantitative Synthesis Engine (Default)' },
          { value: 'GEMINI', label: 'Google Gemini API (gemini-2.5-flash)' },
          { value: 'OPENAI_COMPATIBLE', label: 'OpenAI / Local Ollama Endpoint' },
        ],
      },
    })
    .addTextInput({
      path: 'llmApiKey',
      name: 'Optional LLM API Key (Client-Side Only)',
      defaultValue: '',
      settings: { placeholder: 'Leave blank to use zero-key Quant AI Synthesis' },
    })
    .addTextInput({
      path: 'llmEndpointUrl',
      name: 'OpenAI-Compatible / Ollama Endpoint URL',
      defaultValue: DEFAULT_QUANTLAB_OPTIONS.llmEndpointUrl,
    })
    .addTextInput({
      path: 'llmModelName',
      name: 'LLM Model Name',
      defaultValue: DEFAULT_QUANTLAB_OPTIONS.llmModelName,
    });
});

