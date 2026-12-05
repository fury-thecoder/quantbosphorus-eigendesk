import {
  ArbitrageFlag,
  BlackScholesGreeks,
  FeedConnectionStatus,
  GreeksLandscapeData,
  SviParams,
  SviSliceFit,
  VolatilitySurfaceData,
} from './types';
import { getSharedSviWasmSolver } from './sviWasmBridge';
import { sviTotalVarianceWasm } from './wasmMathKernel';

const INV_SQRT_2PI = 1 / Math.sqrt(2 * Math.PI);

/** Standard normal PDF phi(x) */
export function normalPdf(x: number): number {
  return INV_SQRT_2PI * Math.exp(-0.5 * x * x);
}

/** Standard normal CDF Phi(x) via Abramowitz & Stegun 7.1.26 (error < 1.5e-7) */
export function normalCdf(x: number): number {
  if (x < -8) {
    return 0;
  }
  if (x > 8) {
    return 1;
  }
  const sign = x < 0 ? -1 : 1;
  const z = Math.abs(x) / Math.SQRT2;
  const t = 1 / (1 + 0.3275911 * z);
  const erf =
    1 -
    (((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t) *
      Math.exp(-z * z);
  return 0.5 * (1 + sign * erf);
}

/**
 * Analytical Black-Scholes-Merton price and first/second-order Greeks
 */
export function blackScholesGreeks(
  spot: number,
  strike: number,
  timeYears: number,
  rate: number,
  vol: number,
  type: 'call' | 'put'
): BlackScholesGreeks {
  const S = Math.max(1e-6, spot);
  const K = Math.max(1e-6, strike);
  const T = Math.max(1e-5, timeYears);
  const sigma = Math.max(1e-4, vol);
  const sqrtT = Math.sqrt(T);

  const d1 = (Math.log(S / K) + (rate + 0.5 * sigma * sigma) * T) / (sigma * sqrtT);
  const d2 = d1 - sigma * sqrtT;
  const pdfD1 = normalPdf(d1);
  const discK = K * Math.exp(-rate * T);

  const nd1 = normalCdf(d1);
  const nd2 = normalCdf(d2);

  const price = type === 'call' ? S * nd1 - discK * nd2 : discK * normalCdf(-d2) - S * normalCdf(-d1);
  const delta = type === 'call' ? nd1 : nd1 - 1;
  const gamma = pdfD1 / (S * sigma * sqrtT);
  const vega = S * pdfD1 * sqrtT; // per 1.00 (100%) vol move
  const theta =
    type === 'call'
      ? -(S * pdfD1 * sigma) / (2 * sqrtT) - rate * discK * nd2
      : -(S * pdfD1 * sigma) / (2 * sqrtT) + rate * discK * normalCdf(-d2);
  const vanna = (-pdfD1 * d2) / sigma;
  const volga = (vega * d1 * d2) / sigma;

  return { price, delta, gamma, vega, theta, vanna, volga };
}

/**
 * Gatheral's Raw SVI Total Implied Variance w(k) = a + b * (rho*(k - m) + sqrt((k - m)^2 + sigma^2))
 * Executed via the embedded WebAssembly f64 kernel when available.
 */
export function sviTotalVariance(k: number, p: SviParams): number {
  return sviTotalVarianceWasm(k, p.a, p.b, p.rho, p.m, p.sigma);
}

export function sviImpliedVol(k: number, T: number, p: SviParams): number {
  const w = Math.max(1e-5, sviTotalVariance(k, p));
  return Math.sqrt(w / Math.max(1e-5, T));
}

/**
 * Durrleman's g(k) Butterfly Arbitrage Density Function.
 * Static butterfly arbitrage exists wherever g(k) < 0.
 */
export function durrlemanGFunction(k: number, p: SviParams): number {
  const dk = k - p.m;
  const root = Math.sqrt(dk * dk + p.sigma * p.sigma);
  const w = Math.max(1e-6, p.a + p.b * (p.rho * dk + root));
  const wp = p.b * (p.rho + dk / root);
  const wpp = (p.b * p.sigma * p.sigma) / Math.pow(root, 3);

  const term1 = Math.pow(1 - (k * wp) / (2 * w), 2);
  const term2 = 0.25 * wp * wp * (1 / w + 0.25);
  const term3 = 0.5 * wpp;
  return term1 - term2 + term3;
}

/**
 * Fast, bounded Damped Levenberg-Marquardt + Nelder-Mead Raw SVI calibrator for a single maturity slice.
 * Executes directly over WebAssembly linear memory (`SviWasmLinearMemorySolver`).
 */
export function calibrateSviSlice(
  logMoneyness: number[],
  marketIvs: number[],
  maturityYears: number,
  maturityLabel: string
): SviSliceFit {
  return getSharedSviWasmSolver().calibrateSlice(
    logMoneyness,
    marketIvs,
    maturityYears,
    maturityLabel
  );
}

/**
 * Client-Side AI Engine #1:
 * Calibrates Gatheral's SVI surface across all maturities and flags:
 *   1. SVI Mispricing anomalies (|IV_mkt - IV_svi| > 2.2 vol pts)
 *   2. Butterfly Arbitrage violations (local convexity / Durrleman g < 0)
 *   3. Calendar Spread Arbitrage violations (total variance decreasing with maturity)
 */
export function calibrateSviAndDetectArbitrage(params: {
  symbol: string;
  spotPrice: number;
  timestamp: number;
  moneynessGrid: number[];
  maturitiesYears: number[];
  maturityLabels: string[];
  rawIvMatrix: number[][];
  feedStatus: FeedConnectionStatus;
}): VolatilitySurfaceData {
  const {
    symbol,
    spotPrice,
    timestamp,
    moneynessGrid,
    maturitiesYears,
    maturityLabels,
    rawIvMatrix,
    feedStatus,
  } = params;

  const logK = moneynessGrid.map((m) => Math.log(Math.max(0.2, m)));
  const slices: SviSliceFit[] = [];
  const sviIvMatrix: number[][] = [];
  const arbitrageFlags: ArbitrageFlag[] = [];

  for (let tIdx = 0; tIdx < maturitiesYears.length; tIdx++) {
    const T = maturitiesYears[tIdx];
    const row = rawIvMatrix[tIdx] || moneynessGrid.map(() => 0.5);
    const slice = calibrateSviSlice(logK, row, T, maturityLabels[tIdx] || `${Math.round(T * 365)}D`);
    slices.push(slice);
    sviIvMatrix.push(slice.fittedIvs);
  }

  // Detect SVI mispricings, local butterfly density violations, and calendar arbitrage
  for (let tIdx = 0; tIdx < maturitiesYears.length; tIdx++) {
    const T = maturitiesYears[tIdx];
    const row = rawIvMatrix[tIdx];
    const sviRow = sviIvMatrix[tIdx];
    for (let kIdx = 0; kIdx < moneynessGrid.length; kIdx++) {
      const mktIv = row[kIdx];
      const fitIv = sviRow[kIdx];
      const residualPts = (mktIv - fitIv) * 100; // in vol points (e.g. +3.5 pts)
      const strike = spotPrice * moneynessGrid[kIdx];

      // 1. Check calendar spread monotonicity on raw total variance w = iv^2 * T
      let isCalendarArb = false;
      if (tIdx > 0) {
        const prevT = maturitiesYears[tIdx - 1];
        const prevW = rawIvMatrix[tIdx - 1][kIdx] * rawIvMatrix[tIdx - 1][kIdx] * prevT;
        const currW = mktIv * mktIv * T;
        if (currW < prevW - 1e-4) {
          isCalendarArb = true;
        }
      }

      // 2. Check discrete butterfly convexity violation on interior strikes
      let isButterflyArb = false;
      if (kIdx > 0 && kIdx < moneynessGrid.length - 1) {
        const wLeft = row[kIdx - 1] * row[kIdx - 1] * T;
        const wMid = mktIv * mktIv * T;
        const wRight = row[kIdx + 1] * row[kIdx + 1] * T;
        const secondDiff = wLeft - 2 * wMid + wRight;
        if (secondDiff < -0.008 || durrlemanGFunction(logK[kIdx], slices[tIdx].params) < 0) {
          isButterflyArb = true;
        }
      }

      if (isCalendarArb) {
        arbitrageFlags.push({
          maturityIndex: tIdx,
          strikeIndex: kIdx,
          maturityLabel: maturityLabels[tIdx],
          strike,
          moneyness: moneynessGrid[kIdx],
          marketIv: mktIv,
          sviIv: fitIv,
          residualIvPts: residualPts,
          type: 'CALENDAR_ARBITRAGE',
          severity: Math.min(1, 0.7 + Math.abs(residualPts) / 15),
        });
      } else if (isButterflyArb) {
        arbitrageFlags.push({
          maturityIndex: tIdx,
          strikeIndex: kIdx,
          maturityLabel: maturityLabels[tIdx],
          strike,
          moneyness: moneynessGrid[kIdx],
          marketIv: mktIv,
          sviIv: fitIv,
          residualIvPts: residualPts,
          type: 'BUTTERFLY_ARBITRAGE',
          severity: Math.min(1, 0.65 + Math.abs(residualPts) / 12),
        });
      } else if (Math.abs(residualPts) > 2.4) {
        arbitrageFlags.push({
          maturityIndex: tIdx,
          strikeIndex: kIdx,
          maturityLabel: maturityLabels[tIdx],
          strike,
          moneyness: moneynessGrid[kIdx],
          marketIv: mktIv,
          sviIv: fitIv,
          residualIvPts: residualPts,
          type: 'SVI_MISPRICING',
          severity: Math.min(1, Math.abs(residualPts) / 10),
        });
      }
    }
  }

  return {
    symbol,
    spotPrice,
    timestamp,
    moneynessGrid,
    maturitiesYears,
    maturityLabels,
    rawIvMatrix,
    sviIvMatrix,
    slices,
    arbitrageFlags,
    feedStatus,
  };
}

/**
 * Computes a 3D Portfolio Greeks & PnL Risk Landscape across Spot Shock × Vol Shock
 * for a realistic institutional options book (Long ATM Straddle + Short OTM Wings / Gamma Scalp).
 */
export function computeGreeksRiskLandscape(
  spotPrice: number,
  baseVol: number,
  rate = 0.045,
  spotShocksPct = [-20, -15, -10, -5, 0, 5, 10, 15, 20],
  volShocksPts = [-15, -10, -5, 0, 5, 10, 15, 20]
): GreeksLandscapeData {
  const S0 = Math.max(1, spotPrice);
  const vol0 = Math.max(0.08, baseVol);
  const T = 30 / 365;

  // Institutional multi-leg options book:
  // +1.0 ATM Call, +1.0 ATM Put, -0.75 OTM Call (+10%), -0.75 OTM Put (-10%), +0.35 Far OTM Put (-18%)
  const legs: Array<{ strike: number; qty: number; type: 'call' | 'put' }> = [
    { strike: S0 * 1.0, qty: 1.0, type: 'call' },
    { strike: S0 * 1.0, qty: 1.0, type: 'put' },
    { strike: S0 * 1.1, qty: -0.75, type: 'call' },
    { strike: S0 * 0.9, qty: -0.75, type: 'put' },
    { strike: S0 * 0.82, qty: 0.4, type: 'put' },
  ];

  const evalBook = (S: number, v: number) => {
    let price = 0;
    let delta = 0;
    let gamma = 0;
    let vega = 0;
    for (const leg of legs) {
      const g = blackScholesGreeks(S, leg.strike, T, rate, v, leg.type);
      price += leg.qty * g.price;
      delta += leg.qty * g.delta;
      gamma += leg.qty * g.gamma;
      vega += leg.qty * g.vega;
    }
    return { price, delta, gamma, vega };
  };

  const base = evalBook(S0, vol0);
  const pnlMatrix: number[][] = [];
  const gammaMatrix: number[][] = [];
  const vegaMatrix: number[][] = [];

  for (const vShock of volShocksPts) {
    const v = Math.max(0.05, vol0 + vShock / 100);
    const pnlRow: number[] = [];
    const gammaRow: number[] = [];
    const vegaRow: number[] = [];
    for (const sShock of spotShocksPct) {
      const S = Math.max(1e-3, S0 * (1 + sShock / 100));
      const res = evalBook(S, v);
      // Express PnL as % of notional spot so it scales cleanly across BTC, BIST100, etc.
      pnlRow.push(((res.price - base.price) / S0) * 100);
      gammaRow.push(res.gamma * S0); // dollar-normalized gamma
      vegaRow.push((res.vega / S0) * 100); // vega per 1% spot notional
    }
    pnlMatrix.push(pnlRow);
    gammaMatrix.push(gammaRow);
    vegaMatrix.push(vegaRow);
  }

  return {
    spotPrice: S0,
    baseVol: vol0,
    spotShocksPct,
    volShocksPts,
    pnlMatrix,
    gammaMatrix,
    vegaMatrix,
    netDelta: base.delta,
    netGamma: base.gamma * S0,
    netVega: (base.vega / S0) * 100,
  };
}

