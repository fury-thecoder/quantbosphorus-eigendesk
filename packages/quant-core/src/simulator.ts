import { calibrateSviAndDetectArbitrage } from './blackScholesSvi';
import { choleskyDecompose, SeededRNG } from './prng';
import {
  FeedConnectionStatus,
  LobCanyonData,
  MarketUniverse,
  OrderBookLevel,
  OrderBookSnapshot,
  RegimePreset,
  StressShockState,
  TradePrint,
  VolatilitySurfaceData,
  YieldCurveSurfaceData,
} from './types';

export interface UniverseSpec {
  assets: string[];
  sectors: string[];
  basePrices: number[];
  baseVols: number[];
}

export const UNIVERSE_SPECS: Record<MarketUniverse, UniverseSpec> = {
  CRYPTO_MAJORS: {
    assets: ['BTC', 'ETH', 'SOL', 'BNB', 'XRP', 'AVAX', 'ADA', 'LINK', 'DOT', 'DOGE'],
    sectors: ['L1', 'L1', 'L1', 'CEX', 'PAY', 'L1', 'L1', 'ORACLE', 'INTEROP', 'MEME'],
    basePrices: [94500, 3420, 218, 645, 1.48, 42.5, 0.94, 21.8, 8.6, 0.39],
    baseVols: [0.54, 0.64, 0.82, 0.56, 0.78, 0.85, 0.76, 0.79, 0.74, 0.95],
  },
  BOSPHORUS_MACRO: {
    assets: ['BIST100', 'USDTRY', 'SPX', 'NDX', 'GOLD', 'US10Y', 'BTC', 'ETH', 'EURUSD', 'BRENT'],
    sectors: ['TR-EQ', 'TR-FX', 'US-EQ', 'US-EQ', 'CMD', 'RATES', 'CRYPTO', 'CRYPTO', 'G10-FX', 'ENERGY'],
    basePrices: [10450, 34.85, 6025, 21150, 2675, 4.28, 94500, 3420, 1.058, 74.2],
    baseVols: [0.34, 0.22, 0.16, 0.21, 0.15, 0.19, 0.54, 0.64, 0.08, 0.31],
  },
};

const MONEYNESS_GRID = [0.8, 0.88, 0.94, 1.0, 1.06, 1.12, 1.22];
const MATURITIES_YEARS = [7 / 365, 30 / 365, 90 / 365, 180 / 365, 365 / 365];
const MATURITY_LABELS = ['7D', '30D', '90D', '180D', '1Y'];
const YIELD_TENORS = ['1M', '3M', '6M', '1Y', '2Y', '5Y', '10Y', '20Y', '30Y'];
const YIELD_TENOR_YEARS = [1 / 12, 0.25, 0.5, 1, 2, 5, 10, 20, 30];

/**
 * Stateful Quantitative Market & Bosphorus Macro Simulator.
 * Generates coupled Heston returns, Hawkes-style L2 order book & trade tape,
 * SVI/Options IV surface with stress arbitrage flags, and Nelson-Siegel Yield Curve history.
 */
export class QuantMarketSimulator {
  private rng: SeededRNG;
  private universe: MarketUniverse;
  private prices: number[];
  private lastReturnsPct: number[];
  private returnsHistory: number[][]; // [assetIdx][timeIdx]
  private yieldHistory: number[][]; // [timeIdx][tenorIdx]
  private canyonHistory: number[][]; // [timeIdx][levelIdx]
  private stepCount = 0;

  constructor(universe: MarketUniverse = 'CRYPTO_MAJORS', seed = 2024502090) {
    this.universe = universe;
    this.rng = new SeededRNG(seed);
    const spec = UNIVERSE_SPECS[universe];
    this.prices = [...spec.basePrices];
    this.lastReturnsPct = new Array(spec.assets.length).fill(0);
    this.returnsHistory = Array.from({ length: spec.assets.length }, () => []);
    this.yieldHistory = [];
    this.canyonHistory = [];

    // Seed 96 bars of correlated history so RMT, MST & Walk-Forward Backtester work immediately
    this.seedInitialHistory(96);
  }

  setUniverse(universe: MarketUniverse): void {
    if (universe === this.universe) {
      return;
    }
    this.universe = universe;
    const spec = UNIVERSE_SPECS[universe];
    this.prices = [...spec.basePrices];
    this.lastReturnsPct = new Array(spec.assets.length).fill(0);
    this.returnsHistory = Array.from({ length: spec.assets.length }, () => []);
    this.yieldHistory = [];
    this.canyonHistory = [];
    this.seedInitialHistory(96);
  }

  private buildBaseCorrelation(): number[][] {
    const spec = UNIVERSE_SPECS[this.universe];
    const n = spec.assets.length;
    const corr: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
    for (let i = 0; i < n; i++) {
      corr[i][i] = 1.0;
      for (let j = i + 1; j < n; j++) {
        let base = this.universe === 'CRYPTO_MAJORS' ? 0.56 : 0.24;
        if (spec.sectors[i] === spec.sectors[j]) {
          base += 0.24;
        }
        // Negative macro correlations (e.g. USDTRY vs BIST100, US10Y vs GOLD)
        if (
          this.universe === 'BOSPHORUS_MACRO' &&
          ((spec.assets[i] === 'USDTRY' && spec.assets[j] === 'BIST100') ||
            (spec.assets[i] === 'US10Y' && spec.assets[j] === 'GOLD'))
        ) {
          base = -0.48;
        }
        const jitter = (this.rng.next() - 0.5) * 0.14;
        const r = Math.max(-0.85, Math.min(0.89, base + jitter));
        corr[i][j] = r;
        corr[j][i] = r;
      }
    }
    return corr;
  }

  private seedInitialHistory(bars: number): void {
    const spec = UNIVERSE_SPECS[this.universe];
    const n = spec.assets.length;
    const L = choleskyDecompose(this.buildBaseCorrelation());
    const dt = 1 / 252;

    for (let t = 0; t < bars; t++) {
      const z = Array.from({ length: n }, () => this.rng.nextNormal());
      for (let i = 0; i < n; i++) {
        let corrShock = 0;
        for (let k = 0; k <= i; k++) {
          corrShock += L[i][k] * z[k];
        }
        const vol = spec.baseVols[i];
        const drift = 0.06 * dt;
        const r = drift + vol * Math.sqrt(dt) * corrShock;
        this.returnsHistory[i].push(r);
        this.prices[i] = Math.max(0.01, this.prices[i] * Math.exp(r));
        this.lastReturnsPct[i] = r * 100;
      }
      if (t >= bars - 20) {
        this.yieldHistory.push(this.generateYieldCurveRow(t, 'CALM_EQUILIBRIUM', 0));
        this.canyonHistory.push(this.generateCanyonSlice(t, 'CALM_EQUILIBRIUM'));
      }
    }
  }

  /** Advances the simulated multi-asset state by 1 live tick */
  step(regime: RegimePreset, shock: StressShockState): void {
    this.stepCount++;
    const spec = UNIVERSE_SPECS[this.universe];
    const n = spec.assets.length;

    const regimeVolMult =
      regime === 'FLASH_CRASH'
        ? 2.2
        : regime === 'GAMMA_SQUEEZE'
          ? 1.7
          : regime === 'YIELD_INVERSION'
            ? 1.35
            : 1.0;

    const volBoost = Math.max(0.4, regimeVolMult + shock.volShockPts / 40);
    const commonFactor = this.rng.nextNormal();
    const contagionMix =
      regime === 'FLASH_CRASH'
        ? 0.78
        : Math.min(0.88, 0.38 + shock.contagionIntensity * 0.5);

    for (let i = 0; i < n; i++) {
      const idio = this.rng.nextNormal();
      const combined = contagionMix * commonFactor + Math.sqrt(1 - contagionMix * contagionMix) * idio;
      const dt = 1 / 252;
      const meanDrift =
        regime === 'FLASH_CRASH' ? -0.0022 : regime === 'GAMMA_SQUEEZE' ? 0.0018 : 0.0002;
      const r = meanDrift + spec.baseVols[i] * volBoost * Math.sqrt(dt) * combined * 0.65;
      this.prices[i] = Math.max(0.01, this.prices[i] * Math.exp(r));
      this.lastReturnsPct[i] = r * 100 + shock.spotShockPct * 0.08;
      this.returnsHistory[i].push(r);
      if (this.returnsHistory[i].length > 120) {
        this.returnsHistory[i].shift();
      }
    }

    this.yieldHistory.push(
      this.generateYieldCurveRow(this.stepCount, regime, shock.rateShiftBps)
    );
    if (this.yieldHistory.length > 20) {
      this.yieldHistory.shift();
    }

    this.canyonHistory.push(this.generateCanyonSlice(this.stepCount, regime));
    if (this.canyonHistory.length > 18) {
      this.canyonHistory.shift();
    }
  }

  /** Optionally injects a real live WebSocket price update into an asset slot */
  applyLivePrice(assetSymbol: string, price: number): void {
    const spec = UNIVERSE_SPECS[this.universe];
    const clean = assetSymbol.replace(/USDT$/i, '').toUpperCase();
    const idx = spec.assets.indexOf(clean);
    if (idx === -1 || !Number.isFinite(price) || price <= 0) {
      return;
    }
    const prev = this.prices[idx];
    if (prev > 0) {
      const r = Math.log(price / prev);
      if (Math.abs(r) > 1e-7 && Math.abs(r) < 0.2) {
        this.returnsHistory[idx].push(r);
        if (this.returnsHistory[idx].length > 120) {
          this.returnsHistory[idx].shift();
        }
        this.lastReturnsPct[idx] = r * 100;
      }
    }
    this.prices[idx] = price;
  }

  getMultiAssetState(shock: StressShockState): {
    assets: string[];
    sectors: string[];
    prices: number[];
    lastReturnsPct: number[];
    returnsMatrix: number[][];
  } {
    const spec = UNIVERSE_SPECS[this.universe];
    const spotMult = 1 + shock.spotShockPct / 100;
    return {
      assets: [...spec.assets],
      sectors: [...spec.sectors],
      prices: this.prices.map((p) => p * spotMult),
      lastReturnsPct: [...this.lastReturnsPct],
      returnsMatrix: this.returnsHistory.map((row) => [...row]),
    };
  }

  getSpotForSymbol(symbol: string, shock: StressShockState): number {
    const spec = UNIVERSE_SPECS[this.universe];
    const clean = symbol.replace(/USDT$/i, '').toUpperCase();
    const idx = spec.assets.indexOf(clean);
    const base = idx >= 0 ? this.prices[idx] : this.prices[0];
    return Math.max(0.01, base * (1 + shock.spotShockPct / 100));
  }

  /** Generates a 20-level L2 Order Book + Recent Trade Tape */
  generateOrderBook(
    symbol: string,
    depthLevels: number,
    regime: RegimePreset,
    shock: StressShockState,
    feedStatus: FeedConnectionStatus = 'DETERMINISTIC_QUANT_SIMULATOR'
  ): OrderBookSnapshot {
    const spot = this.getSpotForSymbol(symbol, shock);
    const levels = Math.max(8, Math.min(25, depthLevels));
    const spreadMult =
      regime === 'FLASH_CRASH' ? 4.2 : regime === 'GAMMA_SQUEEZE' ? 2.1 : 1.0;
    const baseSpreadBps = 2.4 * spreadMult + Math.abs(shock.volShockPts) * 0.12;
    const halfSpread = (spot * baseSpreadBps) / 20000;

    const bids: OrderBookLevel[] = [];
    const asks: OrderBookLevel[] = [];
    let cumBid = 0;
    let cumAsk = 0;

    // Periodic synthetic spoof wall during stress regimes so the Online Isolation Forest triggers visibly
    const spoofPhase =
      regime === 'FLASH_CRASH' || regime === 'GAMMA_SQUEEZE' || this.stepCount % 7 === 0;
    const spoofSide = this.stepCount % 2 === 0 ? 'BID' : 'ASK';

    for (let i = 0; i < levels; i++) {
      const tickStep = spot * (0.00018 * (i + 1)) * (1 + 0.08 * i);
      let bidSize = (1.8 + i * 0.45 + Math.abs(this.rng.nextNormal()) * 1.4) * (regime === 'FLASH_CRASH' ? 0.55 : 1);
      let askSize = (1.8 + i * 0.45 + Math.abs(this.rng.nextNormal()) * 1.4) * (regime === 'GAMMA_SQUEEZE' ? 0.6 : 1);

      if (spoofPhase && i === 2 && spoofSide === 'BID') {
        bidSize *= 6.8;
      }
      if (spoofPhase && i === 2 && spoofSide === 'ASK') {
        askSize *= 6.8;
      }

      cumBid += bidSize;
      cumAsk += askSize;

      bids.push({
        price: spot - halfSpread - tickStep,
        size: bidSize,
        cumulative: cumBid,
      });
      asks.push({
        price: spot + halfSpread + tickStep,
        size: askSize,
        cumulative: cumAsk,
      });
    }

    const now = Date.now();
    const recentTrades: TradePrint[] = [];
    const buyBias =
      regime === 'GAMMA_SQUEEZE' ? 0.78 : regime === 'FLASH_CRASH' ? 0.22 : 0.52;
    for (let t = 0; t < 18; t++) {
      const side = this.rng.next() < buyBias ? 'BUY' : 'SELL';
      const isWhale = this.rng.next() < (spoofPhase ? 0.22 : 0.08);
      const size = (0.3 + Math.abs(this.rng.nextNormal()) * 1.2) * (isWhale ? 8.5 : 1);
      const px = side === 'BUY' ? asks[0].price : bids[0].price;
      recentTrades.push({
        timestamp: now - t * 240,
        price: px * (1 + (this.rng.next() - 0.5) * 0.0002),
        size,
        side,
        isWhale,
      });
    }

    return {
      symbol,
      timestamp: now,
      bids,
      asks,
      midPrice: spot,
      spreadBps: baseSpreadBps,
      recentTrades,
      feedStatus,
    };
  }

  /** Generates a 7-strike × 5-maturity Implied Volatility Surface calibrated via SVI */
  generateVolatilitySurface(
    symbol: string,
    regime: RegimePreset,
    shock: StressShockState,
    feedStatus: FeedConnectionStatus = 'DETERMINISTIC_QUANT_SIMULATOR',
    liveOverrides?: number[][]
  ): VolatilitySurfaceData {
    const spot = this.getSpotForSymbol(symbol, shock);
    const spec = UNIVERSE_SPECS[this.universe];
    const clean = symbol.replace(/USDT$/i, '').toUpperCase();
    const idx = Math.max(0, spec.assets.indexOf(clean));
    const baseAtmVol =
      spec.baseVols[idx] +
      shock.volShockPts / 100 +
      (regime === 'FLASH_CRASH' ? 0.22 : regime === 'GAMMA_SQUEEZE' ? 0.16 : 0);

    const rawIvMatrix: number[][] = MATURITIES_YEARS.map((T, tIdx) => {
      const termSlope = regime === 'FLASH_CRASH' ? -0.14 * Math.sqrt(T) : 0.06 * Math.sqrt(T);
      const skew = regime === 'FLASH_CRASH' ? -0.58 : regime === 'GAMMA_SQUEEZE' ? 0.28 : -0.26;
      const smileConvexity = 0.65 / Math.pow(T + 0.08, 0.25);

      return MONEYNESS_GRID.map((m, kIdx) => {
        if (liveOverrides?.[tIdx]?.[kIdx] && liveOverrides[tIdx][kIdx] > 0.05) {
          return Math.max(0.08, liveOverrides[tIdx][kIdx] + shock.volShockPts / 100);
        }
        const k = Math.log(m);
        let iv =
          baseAtmVol +
          termSlope +
          skew * k +
          smileConvexity * k * k +
          0.009 * Math.sin(this.stepCount * 0.35 + tIdx + kIdx);

        // Inject realistic micro-arbitrage kink on wing strikes so SVI Arbitrage AI detects & flags it
        if (
          (tIdx === 1 && kIdx === 1 && (regime === 'FLASH_CRASH' || this.stepCount % 3 === 0)) ||
          (tIdx === 2 && kIdx === 5 && regime === 'GAMMA_SQUEEZE')
        ) {
          iv += 0.062;
        }
        return Math.max(0.08, Math.min(2.2, iv));
      });
    });

    return calibrateSviAndDetectArbitrage({
      symbol,
      spotPrice: spot,
      timestamp: Date.now(),
      moneynessGrid: MONEYNESS_GRID,
      maturitiesYears: MATURITIES_YEARS,
      maturityLabels: MATURITY_LABELS,
      rawIvMatrix,
      feedStatus,
    });
  }

  /** Nelson-Siegel yield curve snapshot */
  private generateYieldCurveRow(step: number, regime: RegimePreset, rateShiftBps: number): number[] {
    const isInv = regime === 'YIELD_INVERSION' || regime === 'FLASH_CRASH';
    const beta0 = (this.universe === 'BOSPHORUS_MACRO' ? 4.85 : 4.35) + rateShiftBps / 100;
    const beta1 = isInv ? 1.45 : -0.95; // positive beta1 creates short-end inversion!
    const beta2 = isInv ? -0.65 : 0.85;
    const tau = 2.2;
    const wave = 0.08 * Math.sin(step * 0.28);

    return YIELD_TENOR_YEARS.map((t, i) => {
      const x = t / tau;
      const factor1 = (1 - Math.exp(-x)) / x;
      const factor2 = factor1 - Math.exp(-x);
      const val = beta0 + beta1 * factor1 + beta2 * factor2 + wave * (1 - i * 0.06);
      return Math.max(0.2, Number(val.toFixed(3)));
    });
  }

  generateYieldCurveSurface(
    regime: RegimePreset,
    shock: StressShockState,
    feedStatus: FeedConnectionStatus = 'DETERMINISTIC_QUANT_SIMULATOR'
  ): YieldCurveSurfaceData {
    const matrix = this.yieldHistory.map((row, idx) =>
      idx === this.yieldHistory.length - 1
        ? this.generateYieldCurveRow(this.stepCount, regime, shock.rateShiftBps)
        : row.map((v) => Math.max(0.2, v + shock.rateShiftBps / 100))
    );
    const latest = matrix[matrix.length - 1] || this.generateYieldCurveRow(0, regime, shock.rateShiftBps);
    const y3m = latest[1];
    const y2y = latest[4];
    const y10y = latest[6];
    const spread2s10sBps = (y10y - y2y) * 100;
    const spread3m10yBps = (y10y - y3m) * 100;

    return {
      timestamp: Date.now(),
      tenors: YIELD_TENORS,
      tenorYears: YIELD_TENOR_YEARS,
      timeLabels: matrix.map((_, idx) => `T-${matrix.length - 1 - idx}`),
      yieldMatrix: matrix,
      spread2s10sBps,
      spread3m10yBps,
      isInverted: spread2s10sBps < 0 || spread3m10yBps < 0,
      feedStatus,
    };
  }

  private generateCanyonSlice(step: number, regime: RegimePreset): number[] {
    const out: number[] = [];
    for (let i = -8; i <= 8; i++) {
      if (i === 0) {
        out.push(0);
      } else {
        const dist = Math.abs(i);
        const depth =
          (dist * 3.2 + 2.5 * Math.sin(step * 0.4 + i) + 4) *
          (regime === 'FLASH_CRASH' && i < 0 ? 0.5 : 1.0);
        out.push(i < 0 ? depth : -depth);
      }
    }
    return out;
  }

  generateLobCanyon(): LobCanyonData {
    const offsets: number[] = [];
    for (let i = -8; i <= 8; i++) {
      offsets.push(i * 5);
    }
    return {
      timestamp: Date.now(),
      priceOffsetsBps: offsets,
      timeSlices: this.canyonHistory.map((_, i) => `t-${this.canyonHistory.length - 1 - i}`),
      depthMatrix: this.canyonHistory.map((r) => [...r]),
    };
  }
}

