import {
  ArbitrageFlag,
  BlackScholesGreeks,
  EssviParams,
  EssviSurfaceResult,
  FeedConnectionStatus,
  GreeksLandscapeData,
  StaticArbitrageGridReport,
  StaticArbitrageNode,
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

  // Extended Surface SVI (eSSVI) joint calibration + analytical Dupire local vol + static arbitrage report
  let essvi: EssviSurfaceResult | undefined;
  if (maturitiesYears.length >= 1 && logK.length >= 3) {
    try {
      essvi = calibrateEssviSurface({ logMoneyness: logK, maturitiesYears, rawIvMatrix });
    } catch {
      essvi = undefined;
    }
  }
  if (essvi) {
    const seen = new Set(arbitrageFlags.map((f) => `${f.maturityIndex}:${f.strikeIndex}`));
    for (const node of essvi.marketArbitrageReport.flaggedNodes) {
      const key = `${node.maturityIndex}:${node.strikeIndex}`;
      if (seen.has(key)) continue;
      seen.add(key);
      const mktIv = rawIvMatrix[node.maturityIndex]?.[node.strikeIndex] ?? 0;
      const fitIv = essvi.essviIvMatrix[node.maturityIndex]?.[node.strikeIndex] ?? mktIv;
      arbitrageFlags.push({
        maturityIndex: node.maturityIndex,
        strikeIndex: node.strikeIndex,
        maturityLabel: maturityLabels[node.maturityIndex],
        strike: spotPrice * moneynessGrid[node.strikeIndex],
        moneyness: moneynessGrid[node.strikeIndex],
        marketIv: mktIv,
        sviIv: fitIv,
        residualIvPts: (mktIv - fitIv) * 100,
        type: node.calendarViolation ? 'CALENDAR_ARBITRAGE' : 'BUTTERFLY_ARBITRAGE',
        severity: Math.min(1, 0.6 + node.violationScore * 5),
      });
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
    essvi,
    dupireLocalVolMatrix: essvi?.dupireLocalVolMatrix,
    durrlemanGMatrix: essvi?.marketArbitrageReport.durrlemanGMatrix,
    arbitrageHeatmapMatrix: essvi?.marketArbitrageReport.violationHeatmapMatrix,
  };
}

// =================================================================================================
// Extended Surface SVI (eSSVI) — Gatheral-Jacquier formulation
//   w(k, theta) = theta/2 * (1 + rho*phi(theta)*k + sqrt((phi(theta)*k + rho)^2 + (1 - rho^2)))
//   phi(theta)  = eta / (theta^gamma * (1 + theta)^(1 - gamma))
// =================================================================================================

/** Power-law curvature function phi(theta) = eta / (theta^gamma (1 + theta)^(1 - gamma)). */
export function essviPhi(theta: number, eta: number, gamma: number): number {
  const th = Math.max(1e-9, theta);
  return eta / (Math.pow(th, gamma) * Math.pow(1 + th, 1 - gamma));
}

/** eSSVI total implied variance w(k, theta_t). */
export function essviTotalVariance(
  k: number,
  theta: number,
  rho: number,
  eta: number,
  gamma: number
): number {
  const z = essviPhi(theta, eta, gamma) * k;
  return 0.5 * theta * (1 + rho * z + Math.sqrt((z + rho) * (z + rho) + 1 - rho * rho));
}

export function essviImpliedVol(
  k: number,
  T: number,
  theta: number,
  rho: number,
  eta: number,
  gamma: number
): number {
  return Math.sqrt(Math.max(1e-8, essviTotalVariance(k, theta, rho, eta, gamma)) / Math.max(1e-6, T));
}

export interface EssviCellDerivatives {
  w: number;
  wp: number; // dw/dk
  wpp: number; // d2w/dk2
  g: number; // Durrleman density
  dwdTheta: number; // dw/dtheta at fixed k (closed form)
  phi: number;
}

/** Exact closed-form w, w', w'', Durrleman g(k) and dw/dtheta for one eSSVI node. */
export function essviCellDerivatives(
  k: number,
  theta: number,
  rho: number,
  eta: number,
  gamma: number
): EssviCellDerivatives {
  const phi = essviPhi(theta, eta, gamma);
  const omr2 = 1 - rho * rho;
  const z = phi * k;
  const q = Math.sqrt((z + rho) * (z + rho) + omr2);
  const w = 0.5 * theta * (1 + rho * z + q);
  const ws = Math.max(1e-6, w);
  const wp = 0.5 * theta * phi * (rho + (z + rho) / q);
  const wpp = (0.5 * theta * phi * phi * omr2) / (q * q * q);
  const t1 = 1 - (k * wp) / (2 * ws);
  const g = t1 * t1 - 0.25 * wp * wp * (1 / ws + 0.25) + 0.5 * wpp;
  const alpha = (1 - gamma) / (1 + theta);
  const dwdTheta = 0.5 * (1 + alpha * rho * z + (alpha * z * z + rho * z * (1 + alpha) + 1) / q);
  return { w, wp, wpp, g, dwdTheta, phi };
}

/** Analytical Durrleman butterfly density g(k) of an eSSVI slice. */
export function essviDurrlemanG(
  k: number,
  theta: number,
  rho: number,
  eta: number,
  gamma: number
): number {
  return essviCellDerivatives(k, theta, rho, eta, gamma).g;
}

/** Fritsch-Butland PCHIP slopes with strict positivity for strictly increasing data. */
function pchipSlopes(x: number[], y: number[]): number[] {
  const n = x.length;
  const d = new Array<number>(n).fill(0);
  if (n < 2) return d;
  const h: number[] = [];
  const del: number[] = [];
  for (let i = 0; i < n - 1; i++) {
    h.push(Math.max(1e-12, x[i + 1] - x[i]));
    del.push((y[i + 1] - y[i]) / h[i]);
  }
  if (n === 2) {
    d[0] = del[0];
    d[1] = del[0];
  } else {
    for (let i = 1; i < n - 1; i++) {
      if (del[i - 1] * del[i] > 0) {
        const w1 = 2 * h[i] + h[i - 1];
        const w2 = h[i] + 2 * h[i - 1];
        d[i] = (w1 + w2) / (w1 / del[i - 1] + w2 / del[i]);
      } else {
        d[i] = 0;
      }
    }
    d[0] = ((2 * h[0] + h[1]) * del[0] - h[0] * del[1]) / (h[0] + h[1]);
    d[n - 1] =
      ((2 * h[n - 2] + h[n - 3]) * del[n - 2] - h[n - 2] * del[n - 3]) / (h[n - 2] + h[n - 3]);
  }
  for (let i = 0; i < n; i++) {
    const lo =
      i === 0 ? del[0] : i === n - 1 ? del[n - 2] : Math.min(del[i - 1], del[i]);
    if (lo > 0) {
      d[i] = Math.min(3 * lo, Math.max(0.05 * lo, d[i]));
    }
  }
  return d;
}

/**
 * Projects raw ATM total variances onto a strictly increasing curve (Pool-Adjacent-Violators isotonic
 * regression + minimum calendar margin) and returns analytic monotone-PCHIP slopes d theta / dT > 0.
 */
export function projectMonotoneThetaCurve(
  rawThetas: number[],
  maturitiesYears: number[]
): { thetaCurve: number[]; dThetaDtCurve: number[] } {
  const n = Math.min(rawThetas.length, maturitiesYears.length);
  const blocks: Array<{ sum: number; count: number }> = [];
  for (let i = 0; i < n; i++) {
    blocks.push({ sum: Math.max(1e-8, rawThetas[i]), count: 1 });
    while (
      blocks.length > 1 &&
      blocks[blocks.length - 2].sum / blocks[blocks.length - 2].count >
        blocks[blocks.length - 1].sum / blocks[blocks.length - 1].count
    ) {
      const b = blocks.pop()!;
      blocks[blocks.length - 1].sum += b.sum;
      blocks[blocks.length - 1].count += b.count;
    }
  }
  const thetaCurve: number[] = [];
  for (const b of blocks) {
    for (let j = 0; j < b.count; j++) thetaCurve.push(b.sum / b.count);
  }
  thetaCurve[0] = Math.max(thetaCurve[0], 1e-6 * Math.max(1e-6, maturitiesYears[0]), 1e-8);
  for (let i = 1; i < n; i++) {
    const margin = 1e-5 * Math.max(1e-9, maturitiesYears[i] - maturitiesYears[i - 1]);
    thetaCurve[i] = Math.max(thetaCurve[i], thetaCurve[i - 1] + margin);
  }
  const x = [0, ...maturitiesYears.slice(0, n)];
  const y = [0, ...thetaCurve];
  const slopes = pchipSlopes(x, y);
  return { thetaCurve, dThetaDtCurve: slopes.slice(1) };
}

/** C1 Hermite evaluation of theta(T) and theta'(T) (knot (0,0) included, linear extrapolation beyond T_last). */
export function interpolateMonotoneTheta(
  T: number,
  maturitiesYears: number[],
  thetaCurve: number[],
  dThetaDtCurve: number[]
): { theta: number; dThetaDt: number } {
  const n = Math.min(maturitiesYears.length, thetaCurve.length);
  const x = [0, ...maturitiesYears.slice(0, n)];
  const y = [0, ...thetaCurve.slice(0, n)];
  const d = pchipSlopes(x, y);
  for (let i = 0; i < n && i < dThetaDtCurve.length; i++) d[i + 1] = dThetaDtCurve[i];
  const t = Math.max(1e-9, T);
  if (t >= x[n]) {
    return { theta: y[n] + d[n] * (t - x[n]), dThetaDt: d[n] };
  }
  let i = 0;
  while (i < n - 1 && t > x[i + 1]) i++;
  const h = x[i + 1] - x[i];
  const s = (t - x[i]) / h;
  const s2 = s * s;
  const s3 = s2 * s;
  const h00 = 2 * s3 - 3 * s2 + 1;
  const h10 = s3 - 2 * s2 + s;
  const h01 = -2 * s3 + 3 * s2;
  const h11 = s3 - s2;
  const theta = h00 * y[i] + h10 * h * d[i] + h01 * y[i + 1] + h11 * h * d[i + 1];
  const dh00 = (6 * s2 - 6 * s) / h;
  const dh10 = (3 * s2 - 4 * s + 1) / h;
  const dh01 = (-6 * s2 + 6 * s) / h;
  const dh11 = (3 * s2 - 2 * s) / h;
  const dTheta = dh00 * y[i] + dh10 * h * d[i] + dh01 * y[i + 1] + dh11 * h * d[i + 1];
  return { theta: Math.max(1e-10, theta), dThetaDt: dTheta };
}

/** Box constraints + Gatheral-Jacquier Theorem 4.2 bounds (theta*phi*(1+|rho|) <= 4, theta*phi^2*(1+|rho|) <= 4). */
function clampEssviBounds(
  rho: number,
  eta: number,
  gamma: number,
  thetaCurve: number[]
): { rho: number; eta: number; gamma: number } {
  const r = Math.min(0.94, Math.max(-0.94, rho));
  const gm = Math.min(0.85, Math.max(0.02, gamma));
  let e = Math.min(3.8, Math.max(0.005, eta));
  let c1 = 0;
  let c2 = 0;
  for (const th0 of thetaCurve) {
    const th = Math.max(1e-9, th0);
    const phi1 = 1 / (Math.pow(th, gm) * Math.pow(1 + th, 1 - gm));
    c1 = Math.max(c1, th * phi1 * (1 + Math.abs(r)));
    c2 = Math.max(c2, th * phi1 * phi1 * (1 + Math.abs(r)));
  }
  e = Math.min(e, 3.96 / Math.max(1e-12, c1), Math.sqrt(3.96 / Math.max(1e-12, c2)));
  return { rho: r, eta: Math.max(0.005, e), gamma: gm };
}

const ESSVI_STENCIL_K = [-1.5, -0.8, -0.4, -0.2, 0, 0.2, 0.4, 0.8, 1.5];

/**
 * Enforces eSSVI static no-arbitrage constraints: parameter box, Theorem 4.2 bounds, and a numeric
 * g(k, theta_r) >= 1e-4 stencil check (shrinking eta until satisfied).
 */
export function clampEssviNoArbitrage(
  rho: number,
  eta: number,
  gamma: number,
  thetaCurve: number[],
  logK: number[]
): { rho: number; eta: number; gamma: number } {
  let p = clampEssviBounds(rho, eta, gamma, thetaCurve);
  const ks = [...ESSVI_STENCIL_K, ...logK];
  for (let iter = 0; iter < 40; iter++) {
    let minG = Infinity;
    for (const th of thetaCurve) {
      for (const k of ks) {
        const g = essviDurrlemanG(k, th, p.rho, p.eta, p.gamma);
        if (g < minG) minG = g;
      }
    }
    if (minG >= 1e-4) break;
    p = { ...p, eta: Math.max(0.005, p.eta * 0.9) };
  }
  return p;
}

function nelderMead(
  f: (x: number[]) => number,
  x0: number[],
  scale: number[],
  maxIter: number
): { x: number[]; fx: number } {
  const n = x0.length;
  let simplex: number[][] = [x0.slice()];
  let fv: number[] = [f(x0)];
  for (let i = 0; i < n; i++) {
    const v = x0.slice();
    v[i] += scale[i];
    simplex.push(v);
    fv.push(f(v));
  }
  for (let iter = 0; iter < maxIter; iter++) {
    const order = simplex.map((_, i) => i).sort((a, b) => fv[a] - fv[b]);
    simplex = order.map((i) => simplex[i]);
    fv = order.map((i) => fv[i]);
    if (fv[n] - fv[0] < 1e-18) break;
    const c = new Array<number>(n).fill(0);
    for (let i = 0; i < n; i++) for (let d = 0; d < n; d++) c[d] += simplex[i][d] / n;
    const worst = simplex[n];
    const xr = c.map((v, d) => v + (v - worst[d]));
    const fr = f(xr);
    if (fr < fv[0]) {
      const xe = c.map((v, d) => v + 2 * (xr[d] - v));
      const fe = f(xe);
      if (fe < fr) {
        simplex[n] = xe;
        fv[n] = fe;
      } else {
        simplex[n] = xr;
        fv[n] = fr;
      }
    } else if (fr < fv[n - 1]) {
      simplex[n] = xr;
      fv[n] = fr;
    } else {
      const xc = c.map((v, d) => v + 0.5 * (worst[d] - v));
      const fc = f(xc);
      if (fc < fv[n]) {
        simplex[n] = xc;
        fv[n] = fc;
      } else {
        for (let i = 1; i <= n; i++) {
          simplex[i] = simplex[i].map((v, d) => simplex[0][d] + 0.5 * (v - simplex[0][d]));
          fv[i] = f(simplex[i]);
        }
      }
    }
  }
  let best = 0;
  for (let i = 1; i <= n; i++) if (fv[i] < fv[best]) best = i;
  return { x: simplex[best], fx: fv[best] };
}

function interpolateRowAtZero(logK: number[], row: number[]): number {
  const n = logK.length;
  if (logK[0] >= 0) return row[0];
  if (logK[n - 1] <= 0) return row[n - 1];
  for (let i = 0; i < n - 1; i++) {
    if (logK[i] <= 0 && logK[i + 1] >= 0) {
      const s = (0 - logK[i]) / Math.max(1e-12, logK[i + 1] - logK[i]);
      return row[i] + s * (row[i + 1] - row[i]);
    }
  }
  return row[Math.floor(n / 2)];
}

function buildArbitrageReport(
  logK: number[],
  mats: number[],
  wM: number[][],
  gM: number[][],
  dwM: number[][],
  calendarTol: number,
  butterflyTol: number
): StaticArbitrageGridReport {
  const flaggedNodes: StaticArbitrageNode[] = [];
  const heat: number[][] = [];
  let bCount = 0;
  let cCount = 0;
  let minG = Infinity;
  let minDw = Infinity;
  for (let r = 0; r < mats.length; r++) {
    const hrow: number[] = [];
    for (let c = 0; c < logK.length; c++) {
      const g = gM[r][c];
      const dw = dwM[r][c];
      if (g < minG) minG = g;
      if (dw < minDw) minDw = dw;
      const bf = g < -butterflyTol;
      const cal = dw < -calendarTol;
      let score = 0;
      if (bf || cal) {
        score = Math.max(1e-6, (bf ? -g : 0) + (cal ? -dw : 0));
        if (bf) bCount++;
        if (cal) cCount++;
        flaggedNodes.push({
          maturityIndex: r,
          strikeIndex: c,
          logMoneyness: logK[c],
          maturityYears: mats[r],
          totalVariance: wM[r][c],
          durrlemanG: g,
          partialWT: dw,
          butterflyViolation: bf,
          calendarViolation: cal,
          violationScore: score,
        });
      }
      hrow.push(score);
    }
    heat.push(hrow);
  }
  return {
    isArbitrageFree: bCount === 0 && cCount === 0,
    butterflyViolationCount: bCount,
    calendarViolationCount: cCount,
    minDurrlemanG: Number.isFinite(minG) ? minG : 1,
    minPartialWT: Number.isFinite(minDw) ? minDw : 0,
    durrlemanGMatrix: gM,
    partialWTMatrix: dwM,
    violationHeatmapMatrix: heat,
    flaggedNodes,
  };
}

/** Non-uniform 3-point Lagrange first/second derivative of f at xe. */
function lagrange3(
  x0: number, x1: number, x2: number,
  f0: number, f1: number, f2: number,
  xe: number
): { d1: number; d2: number } {
  const a0 = (x0 - x1) * (x0 - x2);
  const a1 = (x1 - x0) * (x1 - x2);
  const a2 = (x2 - x0) * (x2 - x1);
  const d1 =
    (f0 * (2 * xe - x1 - x2)) / a0 + (f1 * (2 * xe - x0 - x2)) / a1 + (f2 * (2 * xe - x0 - x1)) / a2;
  const d2 = 2 * (f0 / a0 + f1 / a1 + f2 / a2);
  return { d1, d2 };
}

/**
 * Static arbitrage verification on a discrete total-variance grid w[maturity][strike]:
 *  - Calendar spread: dw/dT < 0 between adjacent expiries (row 0 is compared with w(k, 0) = 0).
 *  - Butterfly: Durrleman g(k) < 0 using exact non-uniform 3-point derivatives of w in k.
 * Log-moneyness must be strictly ascending.
 */
export function verifyGridStaticArbitrage(params: {
  logMoneyness: number[];
  maturitiesYears: number[];
  totalVarianceMatrix: number[][];
  calendarTolerance?: number;
  butterflyTolerance?: number;
}): StaticArbitrageGridReport {
  const { logMoneyness: k, maturitiesYears: T, totalVarianceMatrix: W } = params;
  const rows = Math.min(T.length, W.length);
  const cols = k.length;
  const gM: number[][] = [];
  const dwM: number[][] = [];
  for (let r = 0; r < rows; r++) {
    const grow: number[] = [];
    const dwrow: number[] = [];
    for (let c = 0; c < cols; c++) {
      const w = Math.max(1e-8, W[r][c]);
      let g = 1;
      if (cols >= 3) {
        const i0 = Math.min(Math.max(0, c - 1), cols - 3);
        const dv = lagrange3(k[i0], k[i0 + 1], k[i0 + 2], W[r][i0], W[r][i0 + 1], W[r][i0 + 2], k[c]);
        const t1 = 1 - (k[c] * dv.d1) / (2 * w);
        g = t1 * t1 - 0.25 * dv.d1 * dv.d1 * (1 / w + 0.25) + 0.5 * dv.d2;
      }
      grow.push(g);
      const dw =
        r === 0
          ? W[0][c] / Math.max(1e-9, T[0])
          : (W[r][c] - W[r - 1][c]) / Math.max(1e-9, T[r] - T[r - 1]);
      dwrow.push(dw);
    }
    gM.push(grow);
    dwM.push(dwrow);
  }
  return buildArbitrageReport(
    k,
    T.slice(0, rows),
    W.slice(0, rows),
    gM,
    dwM,
    params.calendarTolerance ?? 1e-9,
    params.butterflyTolerance ?? 1e-9
  );
}

/** Exact analytical static-arbitrage verification of a calibrated eSSVI surface. */
export function verifyEssviStaticArbitrage(
  logMoneyness: number[],
  params: EssviParams,
  tolerances?: { calendarTolerance?: number; butterflyTolerance?: number }
): StaticArbitrageGridReport {
  const rows = Math.min(params.thetaCurve.length, params.maturitiesYears.length);
  const wM: number[][] = [];
  const gM: number[][] = [];
  const dwM: number[][] = [];
  for (let r = 0; r < rows; r++) {
    const wr: number[] = [];
    const gr: number[] = [];
    const dr: number[] = [];
    for (let c = 0; c < logMoneyness.length; c++) {
      const cell = essviCellDerivatives(
        logMoneyness[c],
        params.thetaCurve[r],
        params.rho,
        params.eta,
        params.gamma
      );
      wr.push(cell.w);
      gr.push(cell.g);
      dr.push(cell.dwdTheta * params.dThetaDtCurve[r]);
    }
    wM.push(wr);
    gM.push(gr);
    dwM.push(dr);
  }
  return buildArbitrageReport(
    logMoneyness,
    params.maturitiesYears.slice(0, rows),
    wM,
    gM,
    dwM,
    tolerances?.calendarTolerance ?? 1e-9,
    tolerances?.butterflyTolerance ?? 1e-9
  );
}

export interface DupireLocalVolPoint {
  forward: number;
  logMoneyness: number;
  theta: number;
  dThetaDt: number;
  totalVariance: number;
  impliedVol: number;
  durrlemanG: number;
  partialWT: number;
  localVariance: number;
  localVol: number;
}

/**
 * Closed-form Dupire local volatility in log-moneyness coordinates:
 *   sigma_loc^2(K, T) = (dw/dT) / g(k), dw/dT = (dw/dtheta) * theta'(T)
 * No finite differences are used anywhere.
 */
export function computeDupireLocalVolatility(params: {
  spotPrice: number;
  strike: number;
  maturityYears: number;
  essviParams: EssviParams;
  riskFreeRate?: number;
  dividendYield?: number;
}): DupireLocalVolPoint {
  const { spotPrice, strike, maturityYears, essviParams: p } = params;
  const T = Math.max(1e-6, maturityYears);
  const forward = spotPrice * Math.exp(((params.riskFreeRate ?? 0) - (params.dividendYield ?? 0)) * T);
  const k = Math.log(Math.max(1e-9, strike) / forward);
  const th = interpolateMonotoneTheta(T, p.maturitiesYears, p.thetaCurve, p.dThetaDtCurve);
  const cell = essviCellDerivatives(k, th.theta, p.rho, p.eta, p.gamma);
  const dwdT = cell.dwdTheta * th.dThetaDt;
  const localVariance = Math.max(1e-8, dwdT) / Math.max(1e-5, cell.g);
  return {
    forward,
    logMoneyness: k,
    theta: th.theta,
    dThetaDt: th.dThetaDt,
    totalVariance: cell.w,
    impliedVol: Math.sqrt(Math.max(1e-8, cell.w) / T),
    durrlemanG: cell.g,
    partialWT: dwdT,
    localVariance,
    localVol: Math.sqrt(localVariance),
  };
}

/** Dupire local vol / variance matrices on the (maturity knot x log-moneyness) grid. */
export function extractDupireLocalVolSurface(
  logMoneyness: number[],
  params: EssviParams
): { localVolMatrix: number[][]; localVarianceMatrix: number[][] } {
  const localVolMatrix: number[][] = [];
  const localVarianceMatrix: number[][] = [];
  for (let r = 0; r < params.thetaCurve.length; r++) {
    const lv: number[] = [];
    const lvar: number[] = [];
    for (const k of logMoneyness) {
      const cell = essviCellDerivatives(k, params.thetaCurve[r], params.rho, params.eta, params.gamma);
      const v = Math.max(1e-8, cell.dwdTheta * params.dThetaDtCurve[r]) / Math.max(1e-5, cell.g);
      lvar.push(v);
      lv.push(Math.sqrt(v));
    }
    localVolMatrix.push(lv);
    localVarianceMatrix.push(lvar);
  }
  return { localVolMatrix, localVarianceMatrix };
}

/**
 * Joint eSSVI surface calibration over (rho, eta, gamma) and the monotone ATM variance curve theta_t.
 * Inputs use forward log-moneyness k = ln(K/F). Objective is evaluated natively in WebAssembly.
 * Alternates: Nelder-Mead on (rho, eta, gamma) <-> Gauss-Newton on each theta_r followed by PAVA.
 */
export function calibrateEssviSurface(params: {
  logMoneyness?: number[];
  moneynessGrid?: number[];
  maturitiesYears: number[];
  rawIvMatrix: number[][];
}): EssviSurfaceResult {
  const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000;
  const solver = getSharedSviWasmSolver();
  const logKAll =
    params.logMoneyness ?? (params.moneynessGrid || []).map((m) => Math.log(Math.max(0.2, m)));
  const R = Math.min(16, params.maturitiesYears.length, params.rawIvMatrix.length);
  const C = Math.min(16, logKAll.length);
  if (R < 1 || C < 3) {
    throw new Error('eSSVI calibration requires at least 1 maturity and 3 strikes.');
  }
  const logK = logKAll.slice(0, C);
  const mats = params.maturitiesYears.slice(0, R);

  const targetRows: number[][] = [];
  const targetFlat: number[] = [];
  for (let r = 0; r < R; r++) {
    const row: number[] = [];
    for (let c = 0; c < C; c++) {
      const iv = params.rawIvMatrix[r]?.[c] ?? 0.5;
      const w = Math.max(1e-8, iv * iv * mats[r]);
      row.push(w);
      targetFlat.push(w);
    }
    targetRows.push(row);
  }

  let theta = projectMonotoneThetaCurve(
    targetRows.map((row) => interpolateRowAtZero(logK, row)),
    mats
  ).thetaCurve;

  const objective = (x: number[]): number => {
    const b = clampEssviBounds(x[0], x[1], x[2], theta);
    const dist = Math.abs(x[0] - b.rho) + Math.abs(x[1] - b.eta) + Math.abs(x[2] - b.gamma);
    return solver.evalEssviLossInWasm(logK, theta, targetFlat, R, C, b.rho, b.eta, b.gamma) + 1e-3 * dist;
  };

  // 27-point coarse seed
  let best = [-0.3, 1.0, 0.45];
  let bestF = Infinity;
  for (const rho of [-0.6, -0.25, 0.1]) {
    for (const eta of [0.5, 1.2, 2.2]) {
      for (const gamma of [0.2, 0.45, 0.7]) {
        const f = objective([rho, eta, gamma]);
        if (f < bestF) {
          bestF = f;
          best = [rho, eta, gamma];
        }
      }
    }
  }

  for (let outer = 0; outer < 3; outer++) {
    const nm = nelderMead(objective, best, [0.12, 0.25, 0.1], 90);
    best = nm.x;
    bestF = nm.fx;
    const b = clampEssviBounds(best[0], best[1], best[2], theta);

    // Gauss-Newton refinement of each theta_r with analytic dw/dtheta, then monotone projection
    const refined = theta.slice();
    for (let r = 0; r < R; r++) {
      let th = refined[r];
      for (let it = 0; it < 4; it++) {
        let s1 = 0;
        let s2 = 0;
        for (let c = 0; c < C; c++) {
          const cell = essviCellDerivatives(logK[c], th, b.rho, b.eta, b.gamma);
          const res = cell.w - targetRows[r][c];
          s1 += res * cell.dwdTheta;
          s2 += cell.dwdTheta * cell.dwdTheta;
        }
        const step = s1 / (s2 + 1e-12);
        const limited = Math.max(-0.5 * th, Math.min(0.5 * th, step));
        th = Math.max(1e-6, th - limited);
      }
      refined[r] = th;
    }
    theta = projectMonotoneThetaCurve(refined, mats).thetaCurve;
  }

  const proj = projectMonotoneThetaCurve(theta, mats);
  theta = proj.thetaCurve;
  const fin = clampEssviNoArbitrage(best[0], best[1], best[2], theta, logK);
  const essviParams: EssviParams = {
    rho: fin.rho,
    eta: fin.eta,
    gamma: fin.gamma,
    thetaCurve: theta,
    dThetaDtCurve: proj.dThetaDtCurve,
    maturitiesYears: mats,
  };

  const ev = solver.evalEssviDupireSurfaceInWasm(
    logK,
    mats,
    theta,
    proj.dThetaDtCurve,
    R,
    C,
    fin.rho,
    fin.eta,
    fin.gamma
  );

  const essviTotalVarianceMatrix = ev.essviIvMatrix.map((row, r) =>
    row.map((iv) => iv * iv * Math.max(1e-6, mats[r]))
  );
  const dupireLocalVarianceMatrix = ev.dupireLocalVolMatrix.map((row) => row.map((v) => v * v));

  let sumSq = 0;
  for (let r = 0; r < R; r++) {
    for (let c = 0; c < C; c++) {
      const d = ev.essviIvMatrix[r][c] - (params.rawIvMatrix[r]?.[c] ?? 0.5);
      sumSq += d * d;
    }
  }

  const essviArbitrageReport = verifyEssviStaticArbitrage(logK, essviParams);
  const marketArbitrageReport = verifyGridStaticArbitrage({
    logMoneyness: logK,
    maturitiesYears: mats,
    totalVarianceMatrix: targetRows,
  });

  return {
    params: essviParams,
    essviIvMatrix: ev.essviIvMatrix,
    essviTotalVarianceMatrix,
    dupireLocalVolMatrix: ev.dupireLocalVolMatrix,
    dupireLocalVarianceMatrix,
    essviArbitrageReport,
    marketArbitrageReport,
    rmseIv: Math.sqrt(sumSq / Math.max(1, R * C)),
    wasmAccelerated: solver.isWasmLinearMemoryActive,
    computeMicros: Math.max(
      1,
      Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000 - t0)
    ),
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

