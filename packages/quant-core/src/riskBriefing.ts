import { LlmBriefingConfig, QuantRiskTelemetry, RiskBriefingResult } from './types';

/**
 * Zero-Key Deterministic Quantitative Risk Synthesis Engine.
 * Guarantees rich, accurate institutional desk analysis with zero external API keys.
 */
export function generateDeterministicRiskBriefing(
  t: QuantRiskTelemetry
): RiskBriefingResult {
  // Composite institutional Risk Score [0, 100]
  const arScore = Math.max(0, Math.min(30, (t.absorptionRatio - 0.35) * 65));
  const vpinScore = Math.max(0, Math.min(25, t.vpin * 32));
  const spoofScore = Math.max(0, Math.min(20, t.spoofingScore * 24));
  const arbScore = Math.min(12, t.arbitrageCount * 3.2);
  const tailScore = Math.min(13, t.cvar99Pct * 0.45);
  const riskScore = Math.round(Math.max(5, Math.min(99, arScore + vpinScore + spoofScore + arbScore + tailScore)));

  const riskLevel: RiskBriefingResult['riskLevel'] =
    riskScore >= 75 ? 'CRITICAL' : riskScore >= 55 ? 'HIGH' : riskScore >= 35 ? 'ELEVATED' : 'LOW';

  const topAlloc = t.topHrpAllocations
    .slice(0, 3)
    .map((a) => `${a.asset} (${(a.weight * 100).toFixed(1)}%)`)
    .join(', ');

  const headline = `${riskLevel} RISK (${riskScore}/100) — ${t.symbol} in ${t.regime.replace('_', ' ')} Regime`;

  const sections = [
    {
      title: '1. Econophysics & RMT Systemic Topology',
      body: `Absorption Ratio stands at ${(t.absorptionRatio * 100).toFixed(1)}% with dominant eigenvalue ratio λ₁/λ₊ = ${t.marchenkoPasturRatio.toFixed(2)}×. ${
        t.absorptionRatio > 0.62
          ? 'Cross-asset correlation compression signals elevated systemic coupling and fragile diversification.'
          : 'Eigenvalue spectrum indicates healthy idiosyncratic dispersion across the universe.'
      }`,
    },
    {
      title: '2. Volatility Surface & Gatheral SVI Arbitrage Scan',
      body:
        t.arbitrageCount > 0
          ? `Detected ${t.arbitrageCount} active SVI surface mispricing/arbitrage flag(s) (peak residual ${t.maxArbitrageResidualPts.toFixed(2)} vol pts). Monitor wing convexity and calendar spread monotonicity on the 3D Volatility Surface.`
          : 'Implied volatility surface is well-calibrated to the arbitrage-free Raw SVI manifold with no Durrleman butterfly density violations.',
    },
    {
      title: '3. LOB Microstructure & Isolation Forest Radar',
      body: `VPIN informed-flow toxicity is ${(t.vpin * 100).toFixed(1)}% | OFI = ${t.ofi.toFixed(2)} | Isolation Forest anomaly score s(x) = ${t.spoofingScore.toFixed(2)} (${t.anomalyType}). ${
        t.anomalyType !== 'NORMAL'
          ? 'Active order-book liquidity distortion detected; switch execution to passive post-only or TWAP slicing.'
          : 'Order-book depth balance and micro-price spread remain within normal equilibrium bounds.'
      }`,
    },
    {
      title: '4. Tail-Risk VaR/CVaR, Yield Curve & HRP Portfolio',
      body: `Monte Carlo 95% VaR = ${t.var95Pct.toFixed(2)}% | 99% Expected Shortfall (CVaR) = ${t.cvar99Pct.toFixed(2)}%. Benchmark 2s10s curve spread is ${t.yieldSpread2s10sBps >= 0 ? '+' : ''}${t.yieldSpread2s10sBps.toFixed(0)} bps. Top Lopez de Prado HRP defensive weights: ${topAlloc || 'Balanced'}.`,
    },
  ];

  const recommendedActions: string[] = [];
  if (t.regime === 'TAIL_CONTAGION' || riskScore >= 65) {
    recommendedActions.push('De-lever gross exposure by 35–45% and rotate into top HRP low-variance clusters.');
  }
  if (t.arbitrageCount > 0) {
    recommendedActions.push(
      `Inspect ${t.arbitrageCount} flagged strike(s) on EigenDesk 3D for relative-value butterfly/calendar dispersion trades.`
    );
  }
  if (t.vpin > 0.55 || t.anomalyType !== 'NORMAL') {
    recommendedActions.push(
      `Throttle aggressive market orders (${t.anomalyType} / VPIN ${(t.vpin * 100).toFixed(0)}%); widen quote skew.`
    );
  }
  if (t.yieldSpread2s10sBps < 0) {
    recommendedActions.push('Yield curve inversion active — favor quality duration hedges and cap cyclical beta.');
  }
  if (recommendedActions.length === 0) {
    recommendedActions.push('Maintain baseline AI Regime-Adaptive HRP allocation with standard delta-gamma hedging bands.');
  }

  const rawMarkdown = [
    `### ${headline}`,
    ...sections.map((s) => `**${s.title}**\n${s.body}`),
    `**Recommended Desk Actions**\n${recommendedActions.map((a) => `- ${a}`).join('\n')}`,
  ].join('\n\n');

  return {
    source: 'ZERO_KEY_QUANT_SYNTHESIS',
    generatedAt: Date.now(),
    headline,
    riskScore,
    riskLevel,
    sections,
    recommendedActions,
    rawMarkdown,
  };
}

/**
 * Hybrid Client-Side AI Risk Officer:
 * Uses optional Gemini API or OpenAI-compatible/Ollama endpoint when configured,
 * otherwise cleanly returns the Zero-Key Quantitative Synthesis briefing.
 */
export async function fetchLlmRiskBriefing(
  telemetry: QuantRiskTelemetry,
  config: LlmBriefingConfig
): Promise<RiskBriefingResult> {
  const baseline = generateDeterministicRiskBriefing(telemetry);
  if (!config || config.provider === 'NONE') {
    return baseline;
  }

  const prompt = `You are Chief Quantitative Risk Officer on an institutional derivatives desk (QuantBosphorus / EigenDesk).
Analyze the following live real-time Grafana telemetry JSON and write a concise 4-bullet executive risk memo + 2 concrete hedging actions (max 180 words):
${JSON.stringify(telemetry, null, 2)}`;

  try {
    if (config.provider === 'GEMINI' && config.apiKey) {
      const model = config.modelName || 'gemini-2.5-flash';
      const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(
        model
      )}:generateContent?key=${encodeURIComponent(config.apiKey)}`;
      const res = await fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          contents: [{ parts: [{ text: prompt }] }],
        }),
      });
      if (!res.ok) {
        return baseline;
      }
      const data = await res.json();
      const text: string | undefined = data?.candidates?.[0]?.content?.parts?.[0]?.text;
      if (text && text.trim().length > 20) {
        return {
          ...baseline,
          source: 'GEMINI_LLM',
          generatedAt: Date.now(),
          rawMarkdown: text.trim(),
          sections: [
            { title: `Live Gemini AI Risk Officer (${model})`, body: text.trim() },
            ...baseline.sections.slice(0, 2),
          ],
        };
      }
    }

    if (config.provider === 'OPENAI_COMPATIBLE' && config.endpointUrl) {
      const headers: Record<string, string> = { 'Content-Type': 'application/json' };
      if (config.apiKey) {
        headers.Authorization = `Bearer ${config.apiKey}`;
      }
      const res = await fetch(config.endpointUrl, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          model: config.modelName || 'gpt-4o-mini',
          messages: [{ role: 'user', content: prompt }],
          temperature: 0.25,
        }),
      });
      if (!res.ok) {
        return baseline;
      }
      const data = await res.json();
      const text: string | undefined = data?.choices?.[0]?.message?.content;
      if (text && text.trim().length > 20) {
        return {
          ...baseline,
          source: 'OPENAI_COMPATIBLE_LLM',
          generatedAt: Date.now(),
          rawMarkdown: text.trim(),
          sections: [
            { title: 'Live LLM Quant Risk Officer', body: text.trim() },
            ...baseline.sections.slice(0, 2),
          ],
        };
      }
    }
  } catch {
    return baseline;
  }

  return baseline;
}

