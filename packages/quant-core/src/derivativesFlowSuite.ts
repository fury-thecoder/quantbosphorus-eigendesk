/**
 * Derivatives Flow Suite: orchestrates the Hawkes trade-flow analyzer, Liquidation/Funding heatmap,
 * Deribit GEX calculator and Cross-Exchange Lead-Lag matrix.
 *
 * Works with live events (ingest* methods) and with a deterministic synthetic feed
 * (SyntheticDerivativesFeed) that is statistically coupled across venues: all venues observe a common
 * latent efficient price with venue-specific delays, so the lead-lag engine has a known ground truth.
 */

import { computeGammaExposure, DealerPositioningModel, GexResult, OptionContractQuote } from './gammaExposure';
import { HawkesFlowAnalysis, HawkesRegimeParams, HawkesTradeFlowAnalyzer, HawkesTradeSimulator } from './hawkesProcess';
import { CrossExchangeLeadLagEngine, LeadLagMatrixResult } from './leadLagMatrix';
import {
  FuturesMarketState,
  LiquidationEvent,
  LiquidationHeatmapEngine,
  LiquidationHeatmapFrame,
  SpotDepthLevel,
} from './liquidationHeatmap';
import { SeededRNG } from './prng';
import { RegimePreset, StressShockState } from './types';

export interface VenueTradeEvent {
  E: number;
  price: number;
  size: number;
  side: 'BUY' | 'SELL';
}

export interface SyntheticFlowBatch {
  spotTrades: VenueTradeEvent[];
  futuresTrades: VenueTradeEvent[];
  deribitTicks: VenueTradeEvent[];
  futuresState: FuturesMarketState;
  liquidations: LiquidationEvent[];
  deepBook: { bids: SpotDepthLevel[]; asks: SpotDepthLevel[] } | null;
  optionChain: OptionContractQuote[];
}

interface RegimeFlowProfile {
  volMult: number;
  hawkes: HawkesRegimeParams;
  futRate: number;
  derRate: number;
  lagSpotMs: number;
  lagFutMs: number;
  lagDerMs: number;
  buyProb: number;
  fundingTarget: number;
  oiDrift: number;
  liqBase: number;
}

const PROFILES: Record<RegimePreset, RegimeFlowProfile> = {
  CALM_EQUILIBRIUM: {
    volMult: 1,
    hawkes: { mu: [4, 4], N: [[0.3, 0.1], [0.1, 0.3]], beta: 9 },
    futRate: 9, derRate: 3, lagSpotMs: 9, lagFutMs: 0, lagDerMs: 41,
    buyProb: 0.5, fundingTarget: 0.0001, oiDrift: 0, liqBase: 0.05,
  },
  FLASH_CRASH: {
    volMult: 3.2,
    hawkes: { mu: [2.5, 9], N: [[0.45, 0.15], [0.1, 0.8]], beta: 5 },
    futRate: 22, derRate: 8, lagSpotMs: 14, lagFutMs: 0, lagDerMs: 52,
    buyProb: 0.28, fundingTarget: -0.0003, oiDrift: -0.0006, liqBase: 1.4,
  },
  GAMMA_SQUEEZE: {
    volMult: 2.2,
    hawkes: { mu: [9, 2.5], N: [[0.78, 0.12], [0.1, 0.4]], beta: 6 },
    futRate: 15, derRate: 7, lagSpotMs: 11, lagFutMs: 4, lagDerMs: -6,
    buyProb: 0.72, fundingTarget: 0.0006, oiDrift: 0.0004, liqBase: 0.5,
  },
  YIELD_INVERSION: {
    volMult: 1.4,
    hawkes: { mu: [5, 5], N: [[0.4, 0.15], [0.15, 0.4]], beta: 8 },
    futRate: 11, derRate: 4, lagSpotMs: 10, lagFutMs: 0, lagDerMs: 44,
    buyProb: 0.45, fundingTarget: 0.00005, oiDrift: 0, liqBase: 0.1,
  },
};

const LATENT_CAP = 8192;

function tickFor(price: number): number {
  return price > 10000 ? 0.5 : price > 1000 ? 0.05 : price > 100 ? 0.01 : 0.0001;
}

function roundTo(v: number, tick: number): number {
  return Math.round(v / tick) * tick;
}

function fract(x: number): number {
  return x - Math.floor(x);
}

interface ChainBase {
  name: string;
  strike: number;
  type: 'call' | 'put';
  expiryMs: number;
  oi: number;
  flow: number;
  trades: number;
}

export class SyntheticDerivativesFeed {
  private readonly rng: SeededRNG;
  private readonly hawkes: HawkesTradeSimulator;
  private readonly latent = new Float64Array(LATENT_CAP);
  private latentLastMs = 0;
  private lags = { spot: 9, fut: 0, der: 41 };
  private funding = 0.0001;
  private oiUnits = 0;
  private lastDeepE = 0;
  private chainBase: ChainBase[] = [];
  private chainSpot = 0;

  constructor(seed = 2024502090) {
    this.rng = new SeededRNG(seed);
    this.hawkes = new HawkesTradeSimulator(this.rng);
  }

  private valueAt(ms: number): number {
    const m = Math.floor(ms);
    return this.latent[((m % LATENT_CAP) + LATENT_CAP) % LATENT_CAP];
  }

  private advanceLatent(toMs: number, sigmaMs: number, jumpRatePerMs: number, jumpScale: number, slopePerMs: number): void {
    for (let ms = this.latentLastMs + 1; ms <= toMs; ms++) {
      const prev = this.latent[(((ms - 1) % LATENT_CAP) + LATENT_CAP) % LATENT_CAP];
      let inc = sigmaMs * this.rng.nextNormal() + slopePerMs;
      if (this.rng.next() < jumpRatePerMs) inc += jumpScale * this.rng.nextNormal();
      this.latent[((ms % LATENT_CAP) + LATENT_CAP) % LATENT_CAP] = prev + inc;
    }
    this.latentLastMs = toMs;
  }

  private notional(medianUsd: number, sigma = 1): number {
    return medianUsd * Math.exp(sigma * this.rng.nextNormal());
  }

  private poissonTimes(startE: number, endE: number, ratePerSec: number): number[] {
    const n = this.rng.nextPoisson(ratePerSec * ((endE - startE) / 1000));
    const out: number[] = [];
    for (let i = 0; i < Math.min(n, 120); i++) out.push(startE + this.rng.next() * (endE - startE));
    return out.sort((a, b) => a - b);
  }

  private deepBook(spot: number): { bids: SpotDepthLevel[]; asks: SpotDepthLevel[] } {
    const bids: SpotDepthLevel[] = [];
    const asks: SpotDepthLevel[] = [];
    const levels = 200;
    const unit = Math.pow(10, Math.floor(Math.log10(spot)) - 2) * 5;
    let prevX = 0;
    for (let k = 0; k < levels; k++) {
      const x = 0.00004 * Math.pow(k + 1, 1.35);
      const spacing = x - prevX;
      prevX = x;
      for (const side of [-1, 1] as const) {
        const price = spot * (1 + side * x);
        const levelKey = Math.round(price / (unit * 4));
        const wall = fract(Math.sin(levelKey * 12.9898 + (side > 0 ? 7.1 : 3.3)) * 43758.5453) > 0.93;
        const density = 6e6 * (1 + 12 * x);
        let notional = density * (spacing / 0.0001) * (0.6 + 0.8 * this.rng.next());
        if (wall) notional *= 3 + 5 * fract(Math.sin(levelKey * 78.233) * 12345.678);
        const lvl = { price: roundTo(price, tickFor(price)), size: notional / price };
        if (side < 0) bids.push(lvl);
        else asks.push(lvl);
      }
    }
    return { bids, asks };
  }

  private buildChain(spot: number, nowE: number): void {
    this.chainSpot = spot;
    const unit = Math.pow(10, Math.floor(Math.log10(spot)) - 2) * 5;
    const step = Math.max(unit, Math.round((spot * 0.025) / unit) * unit);
    const days = [2, 5, 9, 16, 30, 58, 93, 180];
    const dayW = [0.5, 0.7, 0.9, 1.0, 1.4, 1.1, 0.8, 0.5];
    const base: ChainBase[] = [];
    const first = Math.round((spot * 0.65) / step) * step;
    const unitsScale = 94500 / spot;
    let callSum = 0;
    let putSum = 0;
    const raw: Array<{ c: ChainBase; w: number }> = [];
    for (let e = 0; e < days.length; e++) {
      for (let K = first; K <= spot * 1.6; K += step) {
        const k = Math.log(K / spot);
        const boost = K % (step * 4) === 0 ? 2.2 : K % (step * 2) === 0 ? 1.4 : 1;
        for (const type of ['call', 'put'] as const) {
          const center = type === 'call' ? 0.07 : -0.09;
          const w = Math.exp(-0.5 * ((k - center) / 0.13) ** 2) * dayW[e] * boost * (0.7 + 0.6 * this.rng.next());
          const c: ChainBase = {
            name: `SYN-${days[e]}D-${Math.round(K)}-${type === 'call' ? 'C' : 'P'}`,
            strike: K,
            type,
            expiryMs: nowE + days[e] * 86400000,
            oi: 0,
            flow: (type === 'call' ? 0.3 : -0.2) + 0.5 * (this.rng.next() - 0.5),
            trades: Math.floor(5 + 40 * this.rng.next()),
          };
          raw.push({ c, w });
          if (type === 'call') callSum += w;
          else putSum += w;
        }
      }
    }
    for (const { c, w } of raw) {
      c.oi = (c.type === 'call' ? (1.6e5 * unitsScale * w) / callSum : (1.4e5 * unitsScale * w) / putSum);
      base.push(c);
    }
    this.chainBase = base;
  }

  private chain(spot: number, nowE: number, atmVol: number): OptionContractQuote[] {
    if (this.chainBase.length === 0 || Math.abs(Math.log(spot / this.chainSpot)) > 0.3) this.buildChain(spot, nowE);
    return this.chainBase.map((c) => {
      const T = Math.max((c.expiryMs - nowE) / (365 * 86400000), 0.25 / 365);
      const k = Math.log(c.strike / spot);
      const iv = Math.max(0.2, atmVol * (1 + 0.04 * Math.log(30 / Math.max(1, T * 365))) - 0.28 * k + 0.65 * k * k);
      c.flow = Math.max(-1, Math.min(1, c.flow + 0.04 * this.rng.nextNormal()));
      return {
        instrumentName: c.name,
        strike: c.strike,
        expiryMs: c.expiryMs,
        type: c.type,
        markIv: iv,
        openInterest: c.oi,
        underlyingPrice: spot,
        signedFlowRatio: c.flow,
        tradeCount: c.trades,
      };
    });
  }

  generate(
    prevE: number,
    nowE: number,
    regime: RegimePreset,
    shock: StressShockState,
    targetSpot: number,
    atmVol = 0.55
  ): SyntheticFlowBatch {
    const profile = PROFILES[regime];
    const startE = Math.max(prevE, nowE - 1500);
    if (this.latentLastMs === 0) {
      const lp = Math.log(targetSpot);
      this.latent.fill(lp);
      this.latentLastMs = Math.floor(startE);
      this.oiUnits = 7.5e9 / targetSpot;
    }
    const span = Math.max(1, nowE - startE);
    const stress = 1 + Math.abs(shock.volShockPts) / 30;
    const sigmaMs = 3.5e-6 * profile.volMult * stress;
    const jumpRate = (0.3 + 0.8 * (profile.volMult - 1)) / 1000;
    const slope = (0.25 * (Math.log(targetSpot) - this.valueAt(this.latentLastMs))) / span;
    this.advanceLatent(Math.floor(nowE), sigmaMs, jumpRate, 3e-4 * profile.volMult, slope);

    this.lags.spot += 0.3 * (profile.lagSpotMs - this.lags.spot) + 0.4 * (this.rng.next() - 0.5);
    this.lags.fut += 0.3 * (profile.lagFutMs - this.lags.fut) + 0.4 * (this.rng.next() - 0.5);
    this.lags.der += 0.3 * (profile.lagDerMs - this.lags.der) + 0.6 * (this.rng.next() - 0.5);

    const priceAt = (E: number, lag: number): number => Math.exp(this.valueAt(E - lag));

    // Contagion shock fattens the Hawkes branching (kept strictly sub-critical).
    const k = 1 + 0.25 * shock.contagionIntensity;
    const hp: HawkesRegimeParams = {
      mu: profile.hawkes.mu,
      beta: profile.hawkes.beta,
      N: [
        [Math.min(0.92, profile.hawkes.N[0][0] * k), profile.hawkes.N[0][1]],
        [profile.hawkes.N[1][0], Math.min(0.92, profile.hawkes.N[1][1] * k)],
      ],
    };
    const spotTrades: VenueTradeEvent[] = this.hawkes.simulate(startE, nowE, hp).map((ev) => {
      const side: 'BUY' | 'SELL' = ev.type === 0 ? 'BUY' : 'SELL';
      const mid = priceAt(ev.E, this.lags.spot);
      const price = roundTo(mid * (1 + (side === 'BUY' ? 4e-6 : -4e-6)), tickFor(mid));
      return { E: ev.E, price, size: this.notional(1400) / price, side };
    });

    const futuresTrades: VenueTradeEvent[] = this.poissonTimes(startE, nowE, profile.futRate).map((E) => {
      const side: 'BUY' | 'SELL' = this.rng.next() < profile.buyProb ? 'BUY' : 'SELL';
      const price = roundTo(priceAt(E, this.lags.fut), tickFor(targetSpot));
      return { E, price, size: this.notional(4200) / price, side };
    });
    const deribitTicks: VenueTradeEvent[] = this.poissonTimes(startE, nowE, profile.derRate).map((E) => {
      const side: 'BUY' | 'SELL' = this.rng.next() < profile.buyProb ? 'BUY' : 'SELL';
      const price = roundTo(priceAt(E, this.lags.der), tickFor(targetSpot));
      return { E, price, size: this.notional(9000) / price, side };
    });

    // Liquidations driven by the realised 1s move.
    const moveBps = (this.valueAt(nowE) - this.valueAt(nowE - 1000)) * 1e4;
    const liqRate = Math.min(5, (Math.abs(moveBps) / 2.5) * 0.6 + profile.liqBase) * (span / 450);
    const liqCount = this.rng.nextPoisson(liqRate);
    const liquidations: LiquidationEvent[] = [];
    let liqUnits = 0;
    for (let i = 0; i < Math.min(liqCount, 12); i++) {
      const E = startE + this.rng.next() * span;
      const longSide = regime === 'FLASH_CRASH' ? this.rng.next() < 0.85 : moveBps < 0;
      const px = priceAt(E, this.lags.fut);
      const notional = this.notional(180000 * (1 + Math.abs(moveBps) / 10), 0.9);
      liqUnits += notional / px;
      liquidations.push({
        exchangeTimestampE: E,
        symbol: 'SYN',
        side: longSide ? 'LONG_LIQ' : 'SHORT_LIQ',
        price: px * (1 + (longSide ? -3e-4 : 3e-4)),
        quantity: notional / px,
        notionalUsd: notional,
      });
    }

    // Funding (OU) & open interest.
    this.funding += 0.15 * (profile.fundingTarget - this.funding) + 0.00001 * this.rng.nextNormal();
    this.oiUnits = Math.max(
      1,
      this.oiUnits * (1 + (profile.oiDrift * span) / 450 + 0.0002 * this.rng.nextNormal()) - liqUnits * 0.6
    );
    const mark = priceAt(nowE, this.lags.fut) * (1 + 0.0004 + 1.5 * this.funding);
    const futuresState: FuturesMarketState = {
      exchangeTimestampE: nowE,
      markPrice: mark,
      indexPrice: priceAt(nowE, this.lags.spot),
      fundingRate: this.funding,
      nextFundingTimeMs: (Math.floor(nowE / 28800000) + 1) * 28800000,
      openInterestContracts: this.oiUnits,
      openInterestNotionalUsd: this.oiUnits * mark,
    };

    let deepBook: SyntheticFlowBatch['deepBook'] = null;
    if (nowE - this.lastDeepE >= 1500) {
      deepBook = this.deepBook(Math.exp(this.valueAt(nowE - this.lags.spot)));
      this.lastDeepE = nowE;
    }

    return {
      spotTrades,
      futuresTrades,
      deribitTicks,
      futuresState,
      liquidations,
      deepBook,
      optionChain: this.chain(targetSpot, nowE, atmVol * (regime === 'FLASH_CRASH' ? 1.25 : regime === 'GAMMA_SQUEEZE' ? 1.15 : 1)),
    };
  }
}

export interface SyntheticSourceFlags {
  spotTrades?: boolean;
  futuresTrades?: boolean;
  deribitTicks?: boolean;
  futuresState?: boolean;
  liquidations?: boolean;
  deepBook?: boolean;
  optionChain?: boolean;
}

export interface DerivativesFlowSnapshot {
  timestampE: number;
  symbol: string;
  spotPrice: number;
  hawkes: HawkesFlowAnalysis;
  liquidationHeatmap: LiquidationHeatmapFrame;
  gex: GexResult;
  leadLag: LeadLagMatrixResult;
  sources: Required<SyntheticSourceFlags>;
  computeMicros: number;
}

export class DerivativesFlowSuite {
  readonly hawkes = new HawkesTradeFlowAnalyzer();
  readonly heatmap = new LiquidationHeatmapEngine();
  readonly leadLag = new CrossExchangeLeadLagEngine();
  private readonly feed: SyntheticDerivativesFeed;
  private optionChain: OptionContractQuote[] = [];
  private chainDirty = true;
  private lastGex: GexResult | null = null;
  private lastGexE = 0;
  private lastLeadLag: LeadLagMatrixResult | null = null;
  private lastLeadLagE = 0;
  private lastSynthE = 0;
  private lastSources: Required<SyntheticSourceFlags> = {
    spotTrades: true, futuresTrades: true, deribitTicks: true, futuresState: true,
    liquidations: true, deepBook: true, optionChain: true,
  };
  gexModel: DealerPositioningModel = 'TRADE_DIRECTION_INFERENCE';

  constructor(
    public readonly symbol = 'BTCUSDT',
    seed = 2024502090,
    private readonly contractMultiplier = 1
  ) {
    this.feed = new SyntheticDerivativesFeed(seed);
  }

  ingestSpotTrade(E: number, price: number, size: number, side: 'BUY' | 'SELL'): void {
    this.hawkes.ingestTrade(E, price, side);
    this.leadLag.ingestTick('BINANCE_SPOT', E, price, size);
  }

  ingestFuturesTrade(E: number, price: number, size: number): void {
    this.leadLag.ingestTick('BINANCE_FUTURES', E, price, size);
    this.heatmap.updatePrice(price);
  }

  ingestDeribitTick(E: number, price: number, size: number): void {
    this.leadLag.ingestTick('DERIBIT', E, price, size);
  }

  ingestFuturesState(state: FuturesMarketState): void {
    this.heatmap.ingestFuturesState(state);
  }

  ingestLiquidation(ev: LiquidationEvent): void {
    this.heatmap.ingestLiquidation(ev);
  }

  ingestSpotDeepBook(bids: SpotDepthLevel[], asks: SpotDepthLevel[]): void {
    this.heatmap.ingestSpotBook(bids, asks);
  }

  setOptionChain(contracts: OptionContractQuote[]): void {
    this.optionChain = contracts;
    this.chainDirty = true;
  }

  /** Generate one synthetic step and ingest only the sources flagged as synthetic. */
  stepSynthetic(params: {
    nowE: number;
    regime: RegimePreset;
    shock: StressShockState;
    targetSpot: number;
    atmVol?: number;
    sources?: SyntheticSourceFlags;
  }): void {
    const flags: Required<SyntheticSourceFlags> = {
      spotTrades: true, futuresTrades: true, deribitTicks: true, futuresState: true,
      liquidations: true, deepBook: true, optionChain: true,
      ...params.sources,
    };
    this.lastSources = flags;
    const prevE = this.lastSynthE > 0 ? this.lastSynthE : params.nowE - 450;
    this.lastSynthE = params.nowE;
    const batch = this.feed.generate(prevE, params.nowE, params.regime, params.shock, params.targetSpot, params.atmVol);

    // The heatmap must be initialised with a futures state before liquidations / books are meaningful.
    if (flags.futuresState) this.ingestFuturesState(batch.futuresState);
    if (flags.spotTrades) for (const t of batch.spotTrades) this.ingestSpotTrade(t.E, t.price, t.size, t.side);
    if (flags.futuresTrades) for (const t of batch.futuresTrades) this.ingestFuturesTrade(t.E, t.price, t.size);
    if (flags.deribitTicks) for (const t of batch.deribitTicks) this.ingestDeribitTick(t.E, t.price, t.size);
    if (flags.liquidations) for (const l of batch.liquidations) this.ingestLiquidation(l);
    if (flags.deepBook && batch.deepBook) this.ingestSpotDeepBook(batch.deepBook.bids, batch.deepBook.asks);
    if (flags.optionChain) this.setOptionChain(batch.optionChain);
  }

  computeSnapshot(nowE: number, isolationScore: number, spotPrice: number, vpin = 0.3): DerivativesFlowSnapshot {
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000;
    const hawkes = this.hawkes.analyze(nowE, isolationScore, vpin);
    const heatmap = this.heatmap.snapshot(nowE, spotPrice);

    if (!this.lastLeadLag || nowE - this.lastLeadLagE >= 400) {
      this.lastLeadLag = this.leadLag.compute();
      this.lastLeadLagE = nowE;
    }
    if (!this.lastGex || this.chainDirty || nowE - this.lastGexE >= 1500) {
      this.lastGex = computeGammaExposure({
        spot: spotPrice,
        nowMs: nowE,
        contracts: this.optionChain,
        model: this.gexModel,
        contractMultiplier: this.contractMultiplier,
      });
      this.lastGexE = nowE;
      this.chainDirty = false;
    }

    return {
      timestampE: nowE,
      symbol: this.symbol,
      spotPrice,
      hawkes,
      liquidationHeatmap: heatmap,
      gex: this.lastGex,
      leadLag: this.lastLeadLag,
      sources: this.lastSources,
      computeMicros: Math.max(
        1,
        Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000 - t0)
      ),
    };
  }
}

