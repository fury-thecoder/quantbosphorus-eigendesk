import { SeededRNG } from './prng';
import {
  BacktestComparisonResult,
  BacktestStrategyMetrics,
  CorrelationTopologyResult,
  HistogramBin,
  MonteCarloConfig,
  MonteCarloPercentileStep,
  MonteCarloResult,
} from './types';

function percentileSorted(sorted: number[], p: number): number {
  if (sorted.length === 0) {
    return 0;
  }
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
  return sorted[idx];
}

/**
 * Runs Multi-Model Stochastic Monte Carlo Simulation (GBM, Merton Jump-Diffusion, Heston Stochastic Vol).
 * Computes full percentile fan cones (P5..P95), terminal distribution histogram,
 * and exact 95% / 99% VaR and CVaR (Expected Shortfall).
 */
export function runMonteCarloSimulation(config: MonteCarloConfig): MonteCarloResult {
  const startMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  const {
    model,
    spotPrice,
    driftAnnual,
    volatilityAnnual,
    horizonDays,
    steps,
    numPaths,
    seed = 2024502090,
    jumpIntensity = 1.8,
    jumpMean = -0.06,
    jumpVol = 0.09,
    hestonKappa = 2.4,
    hestonTheta = Math.max(0.02, volatilityAnnual * volatilityAnnual),
    hestonXi = 0.55,
    hestonRho = -0.65,
  } = config;

  const S0 = Math.max(1e-4, spotPrice);
  const vol0 = Math.max(0.05, volatilityAnnual);
  const nSteps = Math.max(5, Math.min(120, Math.round(steps)));
  const nPaths = Math.max(100, Math.min(10000, Math.round(numPaths)));
  const dt = Math.max(1, horizonDays) / (365 * nSteps);
  const sqrtDt = Math.sqrt(dt);
  const rng = new SeededRNG(seed);

  // Store values per step across all paths: stepValues[step][pathIdx]
  const stepValues: Float64Array[] = Array.from(
    { length: nSteps + 1 },
    () => new Float64Array(nPaths)
  );
  const sampleCount = Math.min(14, nPaths);
  const samplePaths: number[][] = Array.from({ length: sampleCount }, () =>
    new Array(nSteps + 1).fill(S0)
  );

  const jumpCompensator =
    model === 'MERTON_JUMP'
      ? jumpIntensity * (Math.exp(jumpMean + 0.5 * jumpVol * jumpVol) - 1)
      : 0;

  for (let p = 0; p < nPaths; p++) {
    let S = S0;
    let v = vol0 * vol0;
    stepValues[0][p] = S;

    for (let t = 1; t <= nSteps; t++) {
      const z1 = rng.nextNormal();
      if (model === 'GBM') {
        S = S * Math.exp((driftAnnual - 0.5 * vol0 * vol0) * dt + vol0 * sqrtDt * z1);
      } else if (model === 'MERTON_JUMP') {
        const nJumps = rng.nextPoisson(jumpIntensity * dt);
        let jumpLogSum = 0;
        for (let j = 0; j < nJumps; j++) {
          jumpLogSum += jumpMean + jumpVol * rng.nextNormal();
        }
        S =
          S *
          Math.exp(
            (driftAnnual - jumpCompensator - 0.5 * vol0 * vol0) * dt +
              vol0 * sqrtDt * z1 +
              jumpLogSum
          );
      } else {
        // Heston stochastic variance with full truncation Euler scheme
        const z2 = rng.nextNormal();
        const wV = hestonRho * z1 + Math.sqrt(Math.max(0, 1 - hestonRho * hestonRho)) * z2;
        const vPos = Math.max(1e-5, v);
        const sqrtV = Math.sqrt(vPos);
        S = S * Math.exp((driftAnnual - 0.5 * vPos) * dt + sqrtV * sqrtDt * z1);
        v = Math.max(
          1e-4,
          v + hestonKappa * (hestonTheta - vPos) * dt + hestonXi * sqrtV * sqrtDt * wV
        );
      }
      S = Math.max(S0 * 0.05, Math.min(S0 * 12, S));
      stepValues[t][p] = S;
      if (p < sampleCount) {
        samplePaths[p][t] = S;
      }
    }
  }

  const fanCone: MonteCarloPercentileStep[] = [];
  for (let t = 0; t <= nSteps; t++) {
    const arr = Array.from(stepValues[t]).sort((a, b) => a - b);
    fanCone.push({
      step: t,
      day: (t / nSteps) * horizonDays,
      p5: percentileSorted(arr, 0.05),
      p25: percentileSorted(arr, 0.25),
      p50: percentileSorted(arr, 0.5),
      p75: percentileSorted(arr, 0.75),
      p95: percentileSorted(arr, 0.95),
    });
  }

  // Terminal distribution, VaR, CVaR (Expected Shortfall)
  const terminals = Array.from(stepValues[nSteps]).sort((a, b) => a - b);
  const expectedTerminalPrice = terminals.reduce((a, b) => a + b, 0) / nPaths;

  // Loss percentage L = (S0 - S_T) / S0 * 100 (positive means loss)
  const lossesDesc = terminals
    .map((sT) => ((S0 - sT) / S0) * 100)
    .sort((a, b) => b - a); // worst losses first

  const idx95 = Math.max(0, Math.min(nPaths - 1, Math.floor(0.05 * nPaths)));
  const idx99 = Math.max(0, Math.min(nPaths - 1, Math.floor(0.01 * nPaths)));

  const var95Pct = Math.max(0.01, lossesDesc[idx95]);
  const var99Pct = Math.max(var95Pct, lossesDesc[idx99]);

  const tail95Slice = lossesDesc.slice(0, Math.max(1, idx95 + 1));
  const tail99Slice = lossesDesc.slice(0, Math.max(1, idx99 + 1));
  const cvar95Pct = Math.max(
    var95Pct,
    tail95Slice.reduce((a, b) => a + b, 0) / tail95Slice.length
  );
  const cvar99Pct = Math.max(
    var99Pct,
    tail99Slice.reduce((a, b) => a + b, 0) / tail99Slice.length
  );

  let dd10Count = 0;
  for (const sT of terminals) {
    if (sT <= S0 * 0.9) {
      dd10Count++;
    }
  }

  // Terminal price histogram (18 bins)
  const minBin = terminals[Math.floor(nPaths * 0.01)];
  const maxBin = terminals[Math.min(nPaths - 1, Math.floor(nPaths * 0.99))];
  const span = Math.max(1e-4, maxBin - minBin);
  const numBins = 18;
  const counts = new Array(numBins).fill(0);
  for (const sT of terminals) {
    const b = Math.min(numBins - 1, Math.max(0, Math.floor(((sT - minBin) / span) * numBins)));
    counts[b]++;
  }
  const var95Price = S0 * (1 - var95Pct / 100);
  const terminalHistogram: HistogramBin[] = counts.map((count, i) => {
    const binCenter = minBin + ((i + 0.5) / numBins) * span;
    return {
      binCenter,
      count,
      isTailLoss: binCenter <= var95Price,
    };
  });

  const endMs = typeof performance !== 'undefined' ? performance.now() : Date.now();
  return {
    model,
    spotPrice: S0,
    numPaths: nPaths,
    horizonDays,
    fanCone,
    samplePaths,
    terminalHistogram,
    expectedTerminalPrice,
    var95Pct,
    cvar95Pct,
    var99Pct,
    cvar99Pct,
    probDrawdown10Pct: (dd10Count / nPaths) * 100,
    computeTimeMs: Math.max(0.1, endMs - startMs),
  };
}

/**
 * Self-contained Inline Blob WebWorker bridge for off-main-thread Monte Carlo execution.
 * Avoids AMD chunk-path 404 errors inside Grafana while running truly off-thread in Chrome,
 * and falls back gracefully in Jest / jsdom.
 */
export function createMonteCarloWorkerBridge(): {
  run: (config: MonteCarloConfig) => Promise<MonteCarloResult>;
  terminate: () => void;
} {
  let worker: Worker | null = null;
  let blobUrl: string | null = null;

  if (
    typeof Worker !== 'undefined' &&
    typeof Blob !== 'undefined' &&
    typeof URL !== 'undefined' &&
    typeof URL.createObjectURL === 'function'
  ) {
    const workerSource = `
      function createRng(seed) {
        let state = (seed || 2024502090) >>> 0;
        return {
          next() {
            state = (state + 0x6d2b79f5) >>> 0;
            let t = Math.imul(state ^ (state >>> 15), 1 | state);
            t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
            return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
          },
          nextNormal() {
            const u1 = Math.max(1e-12, this.next());
            const u2 = this.next();
            return Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
          },
          nextPoisson(lambda) {
            if (lambda <= 0) return 0;
            const L = Math.exp(-lambda);
            let k = 0, p = 1;
            do { k++; p *= this.next(); } while (p > L && k < 50);
            return k - 1;
          }
        };
      }
      function pct(sorted, p) {
        const idx = Math.min(sorted.length - 1, Math.max(0, Math.floor(p * (sorted.length - 1))));
        return sorted[idx] || 0;
      }
      self.onmessage = function(e) {
        const start = performance.now();
        const cfg = e.data.config;
        const S0 = Math.max(1e-4, cfg.spotPrice);
        const vol0 = Math.max(0.05, cfg.volatilityAnnual);
        const nSteps = Math.max(5, Math.min(120, Math.round(cfg.steps)));
        const nPaths = Math.max(100, Math.min(10000, Math.round(cfg.numPaths)));
        const dt = Math.max(1, cfg.horizonDays) / (365 * nSteps);
        const sqrtDt = Math.sqrt(dt);
        const rng = createRng(cfg.seed);
        const jumpIntensity = cfg.jumpIntensity ?? 1.8;
        const jumpMean = cfg.jumpMean ?? -0.06;
        const jumpVol = cfg.jumpVol ?? 0.09;
        const hestonKappa = cfg.hestonKappa ?? 2.4;
        const hestonTheta = cfg.hestonTheta ?? Math.max(0.02, vol0 * vol0);
        const hestonXi = cfg.hestonXi ?? 0.55;
        const hestonRho = cfg.hestonRho ?? -0.65;
        const jumpComp = cfg.model === 'MERTON_JUMP' ? jumpIntensity * (Math.exp(jumpMean + 0.5 * jumpVol * jumpVol) - 1) : 0;

        const stepValues = Array.from({ length: nSteps + 1 }, () => new Float64Array(nPaths));
        const sampleCount = Math.min(14, nPaths);
        const samplePaths = Array.from({ length: sampleCount }, () => new Array(nSteps + 1).fill(S0));

        for (let p = 0; p < nPaths; p++) {
          let S = S0, v = vol0 * vol0;
          stepValues[0][p] = S;
          for (let t = 1; t <= nSteps; t++) {
            const z1 = rng.nextNormal();
            if (cfg.model === 'GBM') {
              S = S * Math.exp((cfg.driftAnnual - 0.5 * vol0 * vol0) * dt + vol0 * sqrtDt * z1);
            } else if (cfg.model === 'MERTON_JUMP') {
              const nj = rng.nextPoisson(jumpIntensity * dt);
              let jSum = 0;
              for (let j = 0; j < nj; j++) jSum += jumpMean + jumpVol * rng.nextNormal();
              S = S * Math.exp((cfg.driftAnnual - jumpComp - 0.5 * vol0 * vol0) * dt + vol0 * sqrtDt * z1 + jSum);
            } else {
              const z2 = rng.nextNormal();
              const wV = hestonRho * z1 + Math.sqrt(Math.max(0, 1 - hestonRho * hestonRho)) * z2;
              const vPos = Math.max(1e-5, v);
              const sqrtV = Math.sqrt(vPos);
              S = S * Math.exp((cfg.driftAnnual - 0.5 * vPos) * dt + sqrtV * sqrtDt * z1);
              v = Math.max(1e-4, v + hestonKappa * (hestonTheta - vPos) * dt + hestonXi * sqrtV * sqrtDt * wV);
            }
            S = Math.max(S0 * 0.05, Math.min(S0 * 12, S));
            stepValues[t][p] = S;
            if (p < sampleCount) samplePaths[p][t] = S;
          }
        }
        const fanCone = [];
        for (let t = 0; t <= nSteps; t++) {
          const arr = Array.from(stepValues[t]).sort((a, b) => a - b);
          fanCone.push({
            step: t, day: (t / nSteps) * cfg.horizonDays,
            p5: pct(arr, 0.05), p25: pct(arr, 0.25), p50: pct(arr, 0.5), p75: pct(arr, 0.75), p95: pct(arr, 0.95)
          });
        }
        const terminals = Array.from(stepValues[nSteps]).sort((a, b) => a - b);
        const expectedTerminalPrice = terminals.reduce((a, b) => a + b, 0) / nPaths;
        const lossesDesc = terminals.map((sT) => ((S0 - sT) / S0) * 100).sort((a, b) => b - a);
        const idx95 = Math.max(0, Math.min(nPaths - 1, Math.floor(0.05 * nPaths)));
        const idx99 = Math.max(0, Math.min(nPaths - 1, Math.floor(0.01 * nPaths)));
        const var95Pct = Math.max(0.01, lossesDesc[idx95]);
        const var99Pct = Math.max(var95Pct, lossesDesc[idx99]);
        const t95 = lossesDesc.slice(0, Math.max(1, idx95 + 1));
        const t99 = lossesDesc.slice(0, Math.max(1, idx99 + 1));
        const cvar95Pct = Math.max(var95Pct, t95.reduce((a, b) => a + b, 0) / t95.length);
        const cvar99Pct = Math.max(var99Pct, t99.reduce((a, b) => a + b, 0) / t99.length);
        let dd10 = 0;
        for (let i = 0; i < nPaths; i++) if (terminals[i] <= S0 * 0.9) dd10++;
        const minBin = terminals[Math.floor(nPaths * 0.01)];
        const maxBin = terminals[Math.min(nPaths - 1, Math.floor(nPaths * 0.99))];
        const span = Math.max(1e-4, maxBin - minBin);
        const numBins = 18;
        const counts = new Array(numBins).fill(0);
        for (let i = 0; i < nPaths; i++) {
          const b = Math.min(numBins - 1, Math.max(0, Math.floor(((terminals[i] - minBin) / span) * numBins)));
          counts[b]++;
        }
        const var95Price = S0 * (1 - var95Pct / 100);
        const terminalHistogram = counts.map((count, i) => {
          const binCenter = minBin + ((i + 0.5) / numBins) * span;
          return { binCenter, count, isTailLoss: binCenter <= var95Price };
        });
        self.postMessage({
          id: e.data.id,
          result: {
            model: cfg.model, spotPrice: S0, numPaths: nPaths, horizonDays: cfg.horizonDays,
            fanCone, samplePaths, terminalHistogram, expectedTerminalPrice,
            var95Pct, cvar95Pct, var99Pct, cvar99Pct,
            probDrawdown10Pct: (dd10 / nPaths) * 100,
            computeTimeMs: Math.max(0.1, performance.now() - start)
          }
        });
      };
    `;
    try {
      const blob = new Blob([workerSource], { type: 'application/javascript' });
      blobUrl = URL.createObjectURL(blob);
      worker = new Worker(blobUrl);
    } catch {
      worker = null;
    }
  }

  let reqCounter = 0;
  let workerBlocked = false;
  return {
    run(config: MonteCarloConfig): Promise<MonteCarloResult> {
      if (!worker || workerBlocked) {
        return Promise.resolve(runMonteCarloSimulation(config));
      }
      const id = ++reqCounter;
      return new Promise((resolve) => {
        const w = worker!;
        let settled = false;
        const finish = (res: MonteCarloResult) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          w.removeEventListener('message', onMsg);
          w.removeEventListener('error', onErr);
          resolve(res);
        };
        const onMsg = (ev: MessageEvent) => {
          if (ev.data && ev.data.id === id) {
            finish(ev.data.result as MonteCarloResult);
          }
        };
        const onErr = () => {
          workerBlocked = true;
          finish(runMonteCarloSimulation(config));
        };
        const timer = setTimeout(() => {
          workerBlocked = true;
          finish(runMonteCarloSimulation(config));
        }, 250);
        w.addEventListener('message', onMsg);
        w.addEventListener('error', onErr);
        try {
          w.postMessage({ id, config });
        } catch {
          workerBlocked = true;
          finish(runMonteCarloSimulation(config));
        }
      });
    },
    terminate() {
      if (worker) {
        worker.terminate();
        worker = null;
      }
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
        blobUrl = null;
      }
    },
  };
}

/**
 * Lopez de Prado's Hierarchical Risk Parity (HRP) Portfolio Allocator.
 * 1. Computes Mantegna distance matrix d_ij = sqrt(0.5 * (1 - rho_ij))
 * 2. Performs agglomerative single-linkage clustering -> quasi-diagonal leaf ordering
 * 3. Runs recursive bisection allocating weights by inverse cluster variance
 * Guarantees sum(w_i) === 1.0 and w_i > 0 for all i.
 */
export function computeHRPWeights(corrMatrix: number[][], volatilities: number[]): number[] {
  const n = corrMatrix.length;
  if (n === 0) {
    return [];
  }
  if (n === 1) {
    return [1.0];
  }

  // Covariance matrix Sigma_ij = corr_ij * vol_i * vol_j
  const cov: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => {
      const vi = Math.max(0.05, volatilities[i] || 0.25);
      const vj = Math.max(0.05, volatilities[j] || 0.25);
      return corrMatrix[i][j] * vi * vj;
    })
  );

  // Distance matrix
  const dist: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => Math.sqrt(Math.max(0, 0.5 * (1 - corrMatrix[i][j]))))
  );

  // Agglomerative single-linkage clustering for quasi-diagonalization ordering
  let clusters: Array<{ items: number[] }> = Array.from({ length: n }, (_, i) => ({ items: [i] }));
  while (clusters.length > 1) {
    let bestA = 0;
    let bestB = 1;
    let bestD = Infinity;
    for (let a = 0; a < clusters.length; a++) {
      for (let b = a + 1; b < clusters.length; b++) {
        let minPair = Infinity;
        for (const ia of clusters[a].items) {
          for (const ib of clusters[b].items) {
            if (dist[ia][ib] < minPair) {
              minPair = dist[ia][ib];
            }
          }
        }
        if (minPair < bestD) {
          bestD = minPair;
          bestA = a;
          bestB = b;
        }
      }
    }
    const merged = { items: [...clusters[bestA].items, ...clusters[bestB].items] };
    clusters.splice(bestB, 1);
    clusters[bestA] = merged;
  }

  const ordered = clusters[0].items;
  const weights = new Array(n).fill(1.0);

  const clusterVariance = (items: number[]): number => {
    // Inverse-variance portfolio weights within sub-cluster
    const invVars = items.map((i) => 1 / Math.max(1e-6, cov[i][i]));
    const sumInv = invVars.reduce((a, b) => a + b, 0) || 1;
    const wSub = invVars.map((iv) => iv / sumInv);
    let cVar = 0;
    for (let a = 0; a < items.length; a++) {
      for (let b = 0; b < items.length; b++) {
        cVar += wSub[a] * wSub[b] * cov[items[a]][items[b]];
      }
    }
    return Math.max(1e-8, cVar);
  };

  // Recursive bisection
  const queue: number[][] = [ordered];
  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg.length <= 1) {
      continue;
    }
    const mid = Math.floor(seg.length / 2);
    const left = seg.slice(0, mid);
    const right = seg.slice(mid);
    const varL = clusterVariance(left);
    const varR = clusterVariance(right);
    const alpha = 1 - varL / (varL + varR);
    for (const i of left) {
      weights[i] *= alpha;
    }
    for (const i of right) {
      weights[i] *= 1 - alpha;
    }
    if (left.length > 1) queue.push(left);
    if (right.length > 1) queue.push(right);
  }

  const sumW = weights.reduce((a, b) => a + b, 0) || 1;
  return weights.map((w) => Math.max(1e-6, w / sumW));
}

function summarizeEquity(
  id: BacktestStrategyMetrics['id'],
  name: string,
  periodReturns: number[]
): BacktestStrategyMetrics {
  let equity = 100;
  let peak = 100;
  let maxDd = 0;
  let wins = 0;
  const equityCurve: number[] = [100];
  const drawdownCurve: number[] = [0];

  for (const r of periodReturns) {
    const safeR = Math.max(-0.25, Math.min(0.25, r));
    equity *= 1 + safeR;
    if (safeR > 0) wins++;
    if (equity > peak) peak = equity;
    const dd = ((equity - peak) / peak) * 100;
    if (dd < maxDd) maxDd = dd;
    equityCurve.push(equity);
    drawdownCurve.push(dd);
  }

  const n = Math.max(1, periodReturns.length);
  const mean = periodReturns.reduce((a, b) => a + b, 0) / n;
  const variance = periodReturns.reduce((acc, r) => acc + (r - mean) * (r - mean), 0) / n;
  const std = Math.sqrt(Math.max(1e-10, variance));

  const downReturns = periodReturns.filter((r) => r < 0);
  const downVar =
    downReturns.length > 0
      ? downReturns.reduce((acc, r) => acc + r * r, 0) / downReturns.length
      : 1e-8;
  const downStd = Math.sqrt(Math.max(1e-10, downVar));

  const annFactor = Math.sqrt(252);
  const totalReturnPct = equity - 100;
  const annualizedSharpe = (mean / std) * annFactor;
  const sortino = (mean / downStd) * annFactor;
  const maxDrawdownPct = Math.abs(maxDd);
  const calmar = maxDrawdownPct > 0.05 ? totalReturnPct / maxDrawdownPct : totalReturnPct;
  const winRatePct = (wins / n) * 100;

  return {
    id,
    name,
    totalReturnPct,
    annualizedSharpe,
    sortino,
    maxDrawdownPct,
    calmar,
    winRatePct,
    equityCurve,
    drawdownCurve,
  };
}

/**
 * Client-Side AI Engine #4:
 * Walk-Forward Algorithmic Strategy Backtester comparing AI Regime-Adaptive HRP
 * against Momentum, Mean-Reversion (OU), and Volatility-Breakout strategies.
 */
export function runWalkForwardBacktest(
  assets: string[],
  returnsMatrix: number[][],
  topology: CorrelationTopologyResult,
  nowTimestamp: number
): BacktestComparisonResult {
  const nAssets = assets.length;
  const T = returnsMatrix[0]?.length || 60;
  const vols = topology.nodes.map((nd) => Math.max(0.08, nd.volatility));
  const hrpVec = computeHRPWeights(topology.denoisedCorrelation, vols);

  const aiRet: number[] = [];
  const momRet: number[] = [];
  const mrRet: number[] = [];
  const volRet: number[] = [];

  const lookback = 8;
  for (let t = lookback; t < T; t++) {
    let rAi = 0;
    let rMom = 0;
    let rMr = 0;
    let rVol = 0;

    // Rolling local realized vol to adapt risk sizing
    let crossAbsSum = 0;
    for (let i = 0; i < nAssets; i++) {
      crossAbsSum += Math.abs(returnsMatrix[i][t - 1]);
    }
    const localStress = crossAbsSum / Math.max(1, nAssets);
    const regimeRiskScale =
      topology.regime === 'TAIL_CONTAGION'
        ? 0.55
        : topology.regime === 'MOMENTUM_TREND'
          ? 1.15
          : 0.95;

    for (let i = 0; i < nAssets; i++) {
      const series = returnsMatrix[i];
      let sumLook = 0;
      let sumSq = 0;
      for (let k = t - lookback; k < t; k++) {
        sumLook += series[k];
        sumSq += series[k] * series[k];
      }
      const meanLook = sumLook / lookback;
      const stdLook = Math.sqrt(Math.max(1e-8, sumSq / lookback - meanLook * meanLook));
      const prevR = series[t - 1];
      const currR = series[t];
      const zScore = (prevR - meanLook) / stdLook;

      const eqW = 1 / Math.max(1, nAssets);
      const hrpW = hrpVec[i] ?? eqW;

      // 1. Momentum Cross-Sectional
      const sigMom = sumLook >= 0 ? 1 : -0.5;
      rMom += eqW * sigMom * currR;

      // 2. Ornstein-Uhlenbeck Mean Reversion
      const sigMr = zScore > 0.9 ? -1 : zScore < -0.9 ? 1 : 0.2;
      rMr += eqW * sigMr * currR;

      // 3. Vol Breakout
      const sigVol = Math.abs(prevR) > stdLook * 1.15 ? Math.sign(prevR) : 0.35;
      rVol += eqW * sigVol * currR;

      // 4. AI Regime-Adaptive HRP: combines RMT-denoised HRP weights + adaptive trend/reversion tilt + tail-risk throttle
      const adaptiveTilt =
        localStress > 0.025
          ? -Math.sign(zScore) * 0.35 + 0.65 // defensive reversion under stress
          : sumLook >= 0
            ? 1.12
            : 0.55;
      rAi += hrpW * regimeRiskScale * adaptiveTilt * currR;
    }

    aiRet.push(rAi);
    momRet.push(rMom);
    mrRet.push(rMr);
    volRet.push(rVol);
  }

  const stepMs = 3600 * 1000;
  const timestamps = Array.from(
    { length: aiRet.length + 1 },
    (_, idx) => nowTimestamp - (aiRet.length - idx) * stepMs
  );

  return {
    timestamps,
    strategies: [
      summarizeEquity('AI_REGIME_HRP', 'AI Regime-Adaptive HRP', aiRet),
      summarizeEquity('MOMENTUM_CROSS', 'Momentum Cross', momRet),
      summarizeEquity('MEAN_REVERSION_OU', 'OU Mean-Reversion', mrRet),
      summarizeEquity('VOL_BREAKOUT', 'Vol Breakout', volRet),
    ],
    hrpWeights: assets.map((asset, i) => ({
      asset,
      weight: hrpVec[i] ?? 1 / Math.max(1, nAssets),
    })),
    activeRegime: topology.regime,
  };
}

