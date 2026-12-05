import {
  blackScholesGreeks,
  classifyPriceSpike,
  computeGammaExposure,
  CrossExchangeLeadLagEngine,
  DEFAULT_SHOCK_STATE,
  DerivativesFlowSuite,
  fitHawkesMle,
  hayashiYoshidaCovariance,
  HawkesTradeFlowAnalyzer,
  HawkesTradeSimulator,
  LiquidationHeatmapEngine,
  OptionContractQuote,
  parseDeribitOption,
  SeededRNG,
  spectralRadius,
} from '../index';

describe('Derivatives flow engines (Hawkes, Liquidation Heatmap, GEX, Lead-Lag)', () => {
  test('Hawkes MLE recovers the branching ratio of a simulated self-exciting process', () => {
    const rng = new SeededRNG(11);
    const sim = new HawkesTradeSimulator(rng);
    // Single-type process: type-0 branching 0.5, type-1 essentially off.
    const events = sim.simulate(0, 120000, { mu: [5, 0.0001], N: [[0.5, 0], [0, 0.0001]], beta: 8 }, 5000);
    const times = new Float64Array(events.map((e) => e.E / 1000 + 0.1));
    const fit = fitHawkesMle(times, times.length, { mu: 3, alpha: 12, beta: 8 }, 30);
    const n = fit.params.alpha / fit.params.beta;
    expect(times.length).toBeGreaterThan(300);
    expect(n).toBeGreaterThan(0.25);
    expect(n).toBeLessThan(0.75);
  });

  test('Hawkes analyzer separates a cascade regime from a calm regime via the system branching ratio', () => {
    const run = (N: [[number, number], [number, number]], mu: [number, number], beta: number): number => {
      const rng = new SeededRNG(5);
      const sim = new HawkesTradeSimulator(rng);
      const an = new HawkesTradeFlowAnalyzer();
      let price = 100000;
      let last = 0;
      for (let step = 0; step < 60; step++) {
        const t0 = step * 450;
        const evs = sim.simulate(t0, t0 + 450, { mu, N, beta });
        for (const ev of evs) {
          price *= ev.type === 0 ? 1.000002 : 0.999998;
          an.ingestTrade(ev.E, price, ev.type === 0 ? 'BUY' : 'SELL');
        }
        last = t0 + 450;
      }
      const res = an.analyze(last, 0.5);
      expect(res.univariate.branchingRatio).toBeGreaterThan(0);
      expect(res.univariate.branchingRatio).toBeLessThan(1);
      expect(res.multivariate.spectralRadius).toBeLessThan(1);
      return res.multivariate.spectralRadius;
    };
    const calm = run([[0.2, 0.05], [0.05, 0.2]], [5, 5], 9);
    const cascade = run([[0.45, 0.15], [0.1, 0.8]], [2.5, 9], 5);
    expect(cascade).toBeGreaterThan(calm);
    expect(spectralRadius([0.45, 0.15, 0.1, 0.8], 2)).toBeCloseTo(0.84, 1);
  });

  test('Spike classifier labels cascades, organic waves and quiet markets', () => {
    const base = { spectralRadius: 0.5, selfExcitation: 0.3, vpin: 0.3 };
    const cascade = classifyPriceSpike({
      ...base, intensityRatio: 4.5, branchingRatio: 0.9, spectralRadius: 0.92, selfExcitation: 0.7,
      isolationScore: 0.85, priceMoveBps: -35, zScore: 5, vpin: 0.8,
    });
    const organic = classifyPriceSpike({
      ...base, intensityRatio: 1.1, branchingRatio: 0.25, isolationScore: 0.35, priceMoveBps: 20, zScore: 3.2,
    });
    const quiet = classifyPriceSpike({
      ...base, intensityRatio: 1, branchingRatio: 0.3, isolationScore: 0.3, priceMoveBps: 1, zScore: 0.4,
    });
    expect(cascade.label).toBe('ALGORITHMIC_CASCADE');
    expect(organic.label).toBe('ORGANIC_LIQUIDITY_WAVE');
    expect(quiet.label).toBe('NO_SPIKE');
    expect(cascade.cascadeProbability).toBeGreaterThan(organic.cascadeProbability);
  });

  test('Liquidation heatmap places long clusters below and short clusters above spot, then consumes swept clusters', () => {
    const eng = new LiquidationHeatmapEngine();
    const spot = 100000;
    eng.ingestFuturesState({
      exchangeTimestampE: 1000, markPrice: spot, indexPrice: spot, fundingRate: 0.0004,
      nextFundingTimeMs: 0, openInterestContracts: 80000, openInterestNotionalUsd: 8e9,
    });
    const bids = Array.from({ length: 300 }, (_, i) => ({ price: spot * (1 - 0.00004 * (i + 1) ** 1.2), size: 2 + (i % 17 === 0 ? 40 : 0) }));
    const asks = Array.from({ length: 300 }, (_, i) => ({ price: spot * (1 + 0.00004 * (i + 1) ** 1.2), size: 2 + (i % 23 === 0 ? 40 : 0) }));
    eng.ingestSpotBook(bids, asks);
    let frame = eng.snapshot(2000, spot);

    expect(frame.liquidationLong.length).toBe(frame.priceBins * frame.timeColumns);
    expect(frame.estimatedLongLiquidationUsd).toBeGreaterThan(0);
    expect(frame.estimatedShortLiquidationUsd).toBeGreaterThan(0);
    expect(frame.funding.crowdedSide).toBe('LONGS_CROWDED');
    const col = frame.filledColumns - 1;
    const spotBin = Math.floor((spot - frame.priceMin) / frame.binWidth);
    let longAbove = 0;
    let shortBelow = 0;
    for (let b = 0; b < frame.priceBins; b++) {
      if (b > spotBin + 1) longAbove += frame.liquidationLong[col * frame.priceBins + b];
      if (b < spotBin - 1) shortBelow += frame.liquidationShort[col * frame.priceBins + b];
    }
    expect(longAbove).toBe(0);
    expect(shortBelow).toBe(0);
    expect(frame.setups.length).toBeGreaterThan(0);
    for (const s of frame.setups) {
      expect(s.score).toBeGreaterThanOrEqual(0);
      expect(s.score).toBeLessThanOrEqual(1);
    }

    const longBefore = frame.estimatedLongLiquidationUsd;
    eng.updatePrice(spot * 0.97);
    frame = eng.snapshot(4000, spot * 0.97);
    expect(frame.recentSweptUsd).toBeGreaterThan(0);
    expect(frame.estimatedLongLiquidationUsd).toBeLessThan(longBefore);
  });

  test('GEX per-strike value matches Black-Scholes gamma and the sign convention of dealer positioning', () => {
    const spot = 100000;
    const now = Date.UTC(2026, 11, 1);
    const expiry = now + 30 * 86400000;
    const call: OptionContractQuote = {
      instrumentName: 'BTC-31DEC26-110000-C', strike: 110000, expiryMs: expiry, type: 'call',
      markIv: 0.55, openInterest: 1000, underlyingPrice: spot,
    };
    const put: OptionContractQuote = { ...call, instrumentName: 'BTC-31DEC26-90000-P', strike: 90000, type: 'put' };
    const res = computeGammaExposure({ spot, nowMs: now, contracts: [call, put], model: 'SHORT_CALLS_LONG_PUTS' });

    const T = 30 / 365;
    const gCall = blackScholesGreeks(spot, 110000, T, 0, 0.55, 'call').gamma;
    const expectedCall = -gCall * 1000 * spot * spot * 0.01;
    const callRow = res.strikes.find((r) => r.strike === 110000)!;
    expect(callRow.callGexUsd).toBeLessThan(0);
    expect(Math.abs(callRow.callGexUsd - expectedCall) / Math.abs(expectedCall)).toBeLessThan(1e-6);
    const putRow = res.strikes.find((r) => r.strike === 90000)!;
    expect(putRow.putGexUsd).toBeGreaterThan(0);
    expect(res.curveSpots.length).toBe(res.curveTotalGex.length);
    expect(parseDeribitOption('BTC-27DEC26-100000-C')?.type).toBe('call');
  });

  test('GEX finds a zero-gamma flip, pinning and acceleration zones on a realistic chain', () => {
    const suite = new DerivativesFlowSuite('BTCUSDT', 3);
    suite.stepSynthetic({ nowE: 1_700_000_000_000, regime: 'CALM_EQUILIBRIUM', shock: DEFAULT_SHOCK_STATE, targetSpot: 94500 });
    const snap = suite.computeSnapshot(1_700_000_000_450, 0.4, 94500);
    const gex = snap.gex;
    expect(gex.contractCount).toBeGreaterThan(100);
    expect(gex.strikes.length).toBeGreaterThan(10);
    expect(['POSITIVE_GAMMA_PINNING', 'NEGATIVE_GAMMA_ACCELERATION']).toContain(gex.regime);
    expect(gex.pinningZones.length + gex.accelerationZones.length).toBeGreaterThan(0);
    expect(Math.abs(gex.gexRatio)).toBeLessThanOrEqual(1);
    if (gex.zeroGammaLevel !== null) {
      expect(gex.zeroGammaLevel).toBeGreaterThan(94500 * 0.79);
      expect(gex.zeroGammaLevel).toBeLessThan(94500 * 1.21);
    }
  });

  test('Hayashi-Yoshida lead-lag recovers a known 30 ms delay between asynchronous venues', () => {
    const rng = new SeededRNG(21);
    const latent = new Float64Array(30000);
    for (let i = 1; i < latent.length; i++) {
      latent[i] = latent[i - 1] + 3e-5 * rng.nextNormal() + (rng.next() < 0.004 ? 4e-4 * rng.nextNormal() : 0);
    }
    const eng = new CrossExchangeLeadLagEngine();
    const base = 1_700_000_000_000;
    const sample = (lag: number, rate: number, venue: 'BINANCE_FUTURES' | 'BINANCE_SPOT'): void => {
      let t = 200;
      while (t < 29000) {
        t += -Math.log(Math.max(1e-9, rng.next())) * (1000 / rate);
        eng.ingestTick(venue, base + Math.round(t), 100000 * Math.exp(latent[Math.max(0, Math.floor(t - lag))]));
      }
    };
    sample(0, 40, 'BINANCE_FUTURES');
    sample(30, 40, 'BINANCE_SPOT');
    const res = eng.compute();
    const pair = res.pairs.find((p) => p.a === 'BINANCE_SPOT' && p.b === 'BINANCE_FUTURES')!;
    // venue b (futures) relative to a (spot): futures leads => it lags by about -30 ms
    expect(pair.sufficient).toBe(true);
    expect(pair.lagMs).toBeGreaterThan(-45);
    expect(pair.lagMs).toBeLessThan(-15);
    expect(hayashiYoshidaCovariance([0, 1, 2], [0, 0.1, 0.2], 3, [0, 1, 2], [0, 0.1, 0.2], 3, 0)).toBeCloseTo(0.02, 6);
  });

  test('Derivatives suite produces a full coupled snapshot and identifies the futures leader in calm markets', () => {
    const suite = new DerivativesFlowSuite('BTCUSDT', 99);
    let t = 1_700_000_000_000;
    for (let i = 0; i < 40; i++) {
      t += 450;
      suite.stepSynthetic({ nowE: t, regime: 'CALM_EQUILIBRIUM', shock: DEFAULT_SHOCK_STATE, targetSpot: 94500 });
    }
    const snap = suite.computeSnapshot(t, 0.4, 94500);
    expect(snap.hawkes.univariate.eventCount).toBeGreaterThan(100);
    expect(snap.liquidationHeatmap.filledColumns).toBeGreaterThan(5);
    expect(snap.leadLag.tickCounts.BINANCE_FUTURES).toBeGreaterThan(20);
    expect(snap.leadLag.leader).toBe('BINANCE_FUTURES');
    expect(snap.leadLag.followerLagMs.BINANCE_SPOT).toBeGreaterThan(0);
    expect(snap.leadLag.followerLagMs.DERIBIT).toBeGreaterThan(snap.leadLag.followerLagMs.BINANCE_SPOT);
  });
});

