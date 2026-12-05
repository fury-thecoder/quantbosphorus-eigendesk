import {
  analyzeMarketTopology,
  analyzeOrderBookSnapshot,
  blackScholesGreeks,
  calibrateSviAndDetectArbitrage,
  computeGreeksRiskLandscape,
  computeHRPWeights,
  DEFAULT_SHOCK_STATE,
  denoiseCorrelationRMT,
  generateDeterministicRiskBriefing,
  OnlineIsolationForest,
  QuantMarketSimulator,
  runMonteCarloSimulation,
  runWalkForwardBacktest,
} from '../index';

describe('QuantBosphorus / EigenDesk Quantitative Math & Client-Side AI Core', () => {
  test('Black-Scholes satisfies exact Call-Put Parity and positive Gamma/Vega', () => {
    const S = 100;
    const K = 105;
    const T = 0.5;
    const r = 0.05;
    const sigma = 0.35;

    const call = blackScholesGreeks(S, K, T, r, sigma, 'call');
    const put = blackScholesGreeks(S, K, T, r, sigma, 'put');

    const parityDiff = call.price - put.price - (S - K * Math.exp(-r * T));
    expect(Math.abs(parityDiff)).toBeLessThan(1e-5);
    expect(call.gamma).toBeGreaterThan(0);
    expect(call.vega).toBeGreaterThan(0);
    expect(call.delta).toBeGreaterThan(0);
    expect(put.delta).toBeLessThan(0);
  });

  test('Gatheral SVI calibrates smoothly and flags injected wing arbitrage mispricing', () => {
    const moneynessGrid = [0.8, 0.88, 0.94, 1.0, 1.06, 1.12, 1.22];
    const maturitiesYears = [7 / 365, 30 / 365, 90 / 365];
    const maturityLabels = ['7D', '30D', '90D'];
    const rawIvMatrix = [
      [0.72, 0.64, 0.58, 0.54, 0.56, 0.61, 0.68],
      [0.70, 0.86, 0.56, 0.52, 0.54, 0.59, 0.65], // injected +24v anomaly at (1, 1)
      [0.66, 0.60, 0.55, 0.51, 0.53, 0.57, 0.62],
    ];

    const res = calibrateSviAndDetectArbitrage({
      symbol: 'BTCUSDT',
      spotPrice: 95000,
      timestamp: Date.now(),
      moneynessGrid,
      maturitiesYears,
      maturityLabels,
      rawIvMatrix,
      feedStatus: 'DETERMINISTIC_QUANT_SIMULATOR',
    });

    expect(res.sviIvMatrix.length).toBe(3);
    expect(res.arbitrageFlags.length).toBeGreaterThan(0);
    const flaggedWing = res.arbitrageFlags.some((f) => f.maturityIndex === 1 && f.strikeIndex === 1);
    expect(flaggedWing).toBe(true);
    for (const row of res.sviIvMatrix) {
      for (const iv of row) {
        expect(Number.isFinite(iv)).toBe(true);
        expect(iv).toBeGreaterThan(0.05);
      }
    }
  });

  test('Marchenko-Pastur RMT preserves trace Tr(C)=N, valid bounds, and exact N-1 Kruskal MST edges', () => {
    const sim = new QuantMarketSimulator('BOSPHORUS_MACRO', 1337);
    const state = sim.getMultiAssetState(DEFAULT_SHOCK_STATE);
    const topo = analyzeMarketTopology({
      ...state,
      universe: 'BOSPHORUS_MACRO',
      timestamp: Date.now(),
      feedStatus: 'DETERMINISTIC_QUANT_SIMULATOR',
    });

    const N = state.assets.length;
    expect(N).toBe(10);
    expect(topo.mstEdges.length).toBe(N - 1);
    expect(topo.absorptionRatio).toBeGreaterThan(0);
    expect(topo.absorptionRatio).toBeLessThanOrEqual(1);

    // Check RMT trace preservation Tr(C_tilde) === N and bounds [-1, 1]
    const rmt = denoiseCorrelationRMT(topo.rawCorrelation, 96);
    let trace = 0;
    for (let i = 0; i < N; i++) {
      trace += rmt.denoisedCorr[i][i];
      for (let j = 0; j < N; j++) {
        expect(rmt.denoisedCorr[i][j]).toBeGreaterThanOrEqual(-1);
        expect(rmt.denoisedCorr[i][j]).toBeLessThanOrEqual(1);
      }
    }
    expect(Math.abs(trace - N)).toBeLessThan(1e-6);
  });

  test('Online Isolation Forest assigns higher anomaly score to spoofed wall than balanced book', () => {
    const sim = new QuantMarketSimulator('CRYPTO_MAJORS', 42);
    const forest = new OnlineIsolationForest();
    const calmBook = sim.generateOrderBook('BTCUSDT', 15, 'CALM_EQUILIBRIUM', DEFAULT_SHOCK_STATE);
    const calmAi = analyzeOrderBookSnapshot(calmBook, null, forest);

    // Construct an aggressively spoofed order book with 15x resting bid wall & wide spread
    const spoofBook = {
      ...calmBook,
      bids: calmBook.bids.map((b, idx) => ({
        ...b,
        size: idx === 1 ? b.size * 25 : b.size,
      })),
      asks: calmBook.asks.map((a) => ({
        ...a,
        price: a.price * 1.003,
        size: a.size * 0.25,
      })),
    };
    const spoofAi = analyzeOrderBookSnapshot(spoofBook, calmBook, forest);

    expect(calmAi.vpin).toBeGreaterThanOrEqual(0);
    expect(calmAi.vpin).toBeLessThanOrEqual(1);
    expect(spoofAi.isolationAnomalyScore).toBeGreaterThan(calmAi.isolationAnomalyScore);
  });

  test('Monte Carlo VaR/CVaR satisfies CVaR_99 >= VaR_99 >= VaR_95 > 0 across all 3 stochastic models', () => {
    for (const model of ['GBM', 'MERTON_JUMP', 'HESTON'] as const) {
      const res = runMonteCarloSimulation({
        model,
        spotPrice: 95000,
        driftAnnual: 0.05,
        volatilityAnnual: 0.55,
        horizonDays: 30,
        steps: 20,
        numPaths: 400,
        seed: 2024502090,
      });
      expect(res.var95Pct).toBeGreaterThan(0);
      expect(res.var99Pct).toBeGreaterThanOrEqual(res.var95Pct);
      expect(res.cvar99Pct).toBeGreaterThanOrEqual(res.var99Pct);
      expect(res.fanCone.length).toBe(21);
    }
  });

  test('Lopez de Prado HRP weights are strictly positive and sum to 1.0, and Walk-Forward Backtest + Risk Briefing execute cleanly', () => {
    const sim = new QuantMarketSimulator('CRYPTO_MAJORS', 2024502090);
    const ma = sim.getMultiAssetState(DEFAULT_SHOCK_STATE);
    const topo = analyzeMarketTopology({
      ...ma,
      universe: 'CRYPTO_MAJORS',
      timestamp: Date.now(),
      feedStatus: 'DETERMINISTIC_QUANT_SIMULATOR',
    });

    const hrp = computeHRPWeights(
      topo.denoisedCorrelation,
      topo.nodes.map((n) => n.volatility)
    );
    const sum = hrp.reduce((a, b) => a + b, 0);
    expect(Math.abs(sum - 1.0)).toBeLessThan(1e-6);
    for (const w of hrp) {
      expect(w).toBeGreaterThan(0);
    }

    const backtest = runWalkForwardBacktest(ma.assets, ma.returnsMatrix, topo, Date.now());
    expect(backtest.strategies.length).toBe(4);
    expect(backtest.strategies[0].id).toBe('AI_REGIME_HRP');

    const greeks = computeGreeksRiskLandscape(95000, 0.55);
    expect(greeks.pnlMatrix.length).toBeGreaterThan(0);

    const memo = generateDeterministicRiskBriefing({
      symbol: 'BTCUSDT',
      universe: 'CRYPTO_MAJORS',
      spotPrice: 95000,
      regime: topo.regime,
      absorptionRatio: topo.absorptionRatio,
      marchenkoPasturRatio: 2.1,
      arbitrageCount: 2,
      maxArbitrageResidualPts: 4.5,
      vpin: 0.42,
      ofi: 18.2,
      spoofingScore: 0.51,
      anomalyType: 'NORMAL',
      yieldSpread2s10sBps: -24,
      var95Pct: 12.4,
      cvar99Pct: 24.8,
      topHrpAllocations: backtest.hrpWeights,
      activeShocks: DEFAULT_SHOCK_STATE,
    });
    expect(memo.riskScore).toBeGreaterThanOrEqual(5);
    expect(memo.sections.length).toBe(4);
    expect(memo.recommendedActions.length).toBeGreaterThan(0);
  });
});

