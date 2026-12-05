import {
  AssetNode3D,
  CorrelationTopologyResult,
  FeedConnectionStatus,
  MarketRegimeLabel,
  MarketUniverse,
  TopologyEdge,
} from './types';
import { mantegnaDistanceWasm } from './wasmMathKernel';

/**
 * Computes an N x N symmetric Pearson correlation matrix from returnsMatrix[assetIdx][timeIdx].
 */
export function computeCorrelationMatrix(returnsMatrix: number[][]): number[][] {
  const n = returnsMatrix.length;
  const corr: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  if (n === 0) {
    return corr;
  }
  const T = returnsMatrix[0].length;
  const means = new Array(n).fill(0);
  const stds = new Array(n).fill(0);

  for (let i = 0; i < n; i++) {
    let sum = 0;
    for (let t = 0; t < T; t++) {
      sum += returnsMatrix[i][t];
    }
    means[i] = T > 0 ? sum / T : 0;
    let varSum = 0;
    for (let t = 0; t < T; t++) {
      const d = returnsMatrix[i][t] - means[i];
      varSum += d * d;
    }
    stds[i] = Math.sqrt(Math.max(1e-12, varSum));
  }

  for (let i = 0; i < n; i++) {
    corr[i][i] = 1.0;
    for (let j = i + 1; j < n; j++) {
      let cov = 0;
      for (let t = 0; t < T; t++) {
        cov += (returnsMatrix[i][t] - means[i]) * (returnsMatrix[j][t] - means[j]);
      }
      const r = Math.max(-0.999, Math.min(0.999, cov / (stds[i] * stds[j])));
      corr[i][j] = r;
      corr[j][i] = r;
    }
  }
  return corr;
}

/**
 * Exact Cyclic Jacobi Eigenvalue Decomposition for symmetric real matrices.
 * Returns eigenvalues sorted descending and corresponding orthonormal eigenvectors (columns).
 */
export function jacobiEigenDecomposition(
  matrix: number[][],
  maxSweeps = 80
): { eigenvalues: number[]; eigenvectors: number[][] } {
  const n = matrix.length;
  const A = matrix.map((row) => [...row]);
  const V: number[][] = Array.from({ length: n }, (_, i) =>
    Array.from({ length: n }, (__, j) => (i === j ? 1 : 0))
  );

  for (let sweep = 0; sweep < maxSweeps; sweep++) {
    let maxOffDiag = 0;
    for (let p = 0; p < n - 1; p++) {
      for (let q = p + 1; q < n; q++) {
        const apq = Math.abs(A[p][q]);
        if (apq > maxOffDiag) {
          maxOffDiag = apq;
        }
        if (apq > 1e-10) {
          const app = A[p][p];
          const aqq = A[q][q];
          const tau = (aqq - app) / (2 * A[p][q]);
          const t = tau >= 0 ? 1 / (tau + Math.sqrt(1 + tau * tau)) : -1 / (-tau + Math.sqrt(1 + tau * tau));
          const c = 1 / Math.sqrt(1 + t * t);
          const s = t * c;

          A[p][p] = app - t * A[p][q];
          A[q][q] = aqq + t * A[p][q];
          A[p][q] = 0;
          A[q][p] = 0;

          for (let r = 0; r < n; r++) {
            if (r !== p && r !== q) {
              const arp = A[r][p];
              const arq = A[r][q];
              A[r][p] = c * arp - s * arq;
              A[p][r] = A[r][p];
              A[r][q] = s * arp + c * arq;
              A[q][r] = A[r][q];
            }
          }
          for (let r = 0; r < n; r++) {
            const vrp = V[r][p];
            const vrq = V[r][q];
            V[r][p] = c * vrp - s * vrq;
            V[r][q] = s * vrp + c * vrq;
          }
        }
      }
    }
    if (maxOffDiag < 1e-9) {
      break;
    }
  }

  const pairs = Array.from({ length: n }, (_, i) => ({
    val: A[i][i],
    vec: Array.from({ length: n }, (__, r) => V[r][i]),
  }));
  pairs.sort((a, b) => b.val - a.val);

  const eigenvalues = pairs.map((p) => Math.max(1e-8, p.val));
  const eigenvectors: number[][] = Array.from({ length: n }, (_, r) =>
    pairs.map((p) => p.vec[r])
  );

  return { eigenvalues, eigenvectors };
}

/**
 * Marchenko-Pastur Random Matrix Theory (RMT) Eigenvalue Clipping Denoiser.
 * Preserves trace Tr(C_denoised) == N and valid correlation bounds [-1, 1].
 */
export function denoiseCorrelationRMT(
  rawCorr: number[][],
  sampleLength: number
): {
  denoisedCorr: number[][];
  eigenvalues: number[];
  eigenvectors: number[][];
  lambdaPlus: number;
  signalEigenCount: number;
} {
  const n = rawCorr.length;
  const T = Math.max(n + 2, sampleLength);
  const q = n / T;
  const lambdaPlus = Math.pow(1 + Math.sqrt(q), 2);

  const { eigenvalues, eigenvectors } = jacobiEigenDecomposition(rawCorr);

  const noiseIndices: number[] = [];
  let signalEigenCount = 0;
  for (let i = 0; i < n; i++) {
    if (eigenvalues[i] > lambdaPlus) {
      signalEigenCount++;
    } else {
      noiseIndices.push(i);
    }
  }

  // Always preserve at least the top market mode
  if (signalEigenCount === 0 && n > 0) {
    signalEigenCount = 1;
    noiseIndices.shift();
  }

  const clipped = [...eigenvalues];
  if (noiseIndices.length > 0) {
    const avgNoise =
      noiseIndices.reduce((acc, idx) => acc + eigenvalues[idx], 0) / noiseIndices.length;
    for (const idx of noiseIndices) {
      clipped[idx] = Math.max(1e-6, avgNoise);
    }
  }

  // Reconstruct C_tilde = V * diag(clipped) * V^T
  const recon: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    for (let j = i; j < n; j++) {
      let val = 0;
      for (let k = 0; k < n; k++) {
        val += eigenvectors[i][k] * clipped[k] * eigenvectors[j][k];
      }
      recon[i][j] = val;
      recon[j][i] = val;
    }
  }

  // Rescale to exact correlation matrix (unit diagonal => Tr(C) === N)
  const denoisedCorr: number[][] = Array.from({ length: n }, () => new Array(n).fill(0));
  for (let i = 0; i < n; i++) {
    denoisedCorr[i][i] = 1.0;
    const di = Math.sqrt(Math.max(1e-8, recon[i][i]));
    for (let j = i + 1; j < n; j++) {
      const dj = Math.sqrt(Math.max(1e-8, recon[j][j]));
      const r = Math.max(-0.999, Math.min(0.999, recon[i][j] / (di * dj)));
      denoisedCorr[i][j] = r;
      denoisedCorr[j][i] = r;
    }
  }

  return {
    denoisedCorr,
    eigenvalues,
    eigenvectors,
    lambdaPlus,
    signalEigenCount,
  };
}

/**
 * Mantegna's Ultrametric Distance d_ij = sqrt(2 * (1 - rho_ij)) + Kruskal Minimum Spanning Tree
 */
export function computeMantegnaMST(
  corrMatrix: number[][],
  assets: string[]
): { edges: TopologyEdge[]; mstEdges: TopologyEdge[]; normalizedMstLength: number; degrees: number[] } {
  const n = assets.length;
  const allEdges: TopologyEdge[] = [];

  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const rho = corrMatrix[i][j];
      const distance = mantegnaDistanceWasm(rho);
      allEdges.push({
        sourceIndex: i,
        targetIndex: j,
        source: assets[i],
        target: assets[j],
        correlation: rho,
        distance,
        isMst: false,
      });
    }
  }

  allEdges.sort((a, b) => a.distance - b.distance);

  const parent = Array.from({ length: n }, (_, i) => i);
  const find = (x: number): number => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };
  const union = (a: number, b: number): boolean => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) {
      return false;
    }
    parent[ra] = rb;
    return true;
  };

  const mstEdges: TopologyEdge[] = [];
  const degrees = new Array(n).fill(0);
  let totalLen = 0;

  for (const edge of allEdges) {
    if (union(edge.sourceIndex, edge.targetIndex)) {
      edge.isMst = true;
      mstEdges.push(edge);
      degrees[edge.sourceIndex]++;
      degrees[edge.targetIndex]++;
      totalLen += edge.distance;
      if (mstEdges.length === n - 1) {
        break;
      }
    }
  }

  const normalizedMstLength = n > 1 ? totalLen / (n - 1) : 0;
  // Keep MST edges plus top high-correlation context edges for visual graph clarity
  const edges = allEdges.filter((e) => e.isMst || Math.abs(e.correlation) > 0.55);

  return { edges, mstEdges, normalizedMstLength, degrees };
}

/**
 * Client-Side AI Engine #2:
 * Econophysics Correlation Topology, Marchenko-Pastur RMT Denoising,
 * Absorption Ratio, and Online Market Regime Classification.
 */
export function analyzeMarketTopology(params: {
  assets: string[];
  sectors: string[];
  prices: number[];
  lastReturnsPct: number[];
  returnsMatrix: number[][];
  universe: MarketUniverse;
  timestamp: number;
  feedStatus: FeedConnectionStatus;
  contagionShock?: number;
  hrpWeights?: number[];
}): CorrelationTopologyResult {
  const {
    assets,
    sectors,
    prices,
    lastReturnsPct,
    returnsMatrix,
    universe,
    timestamp,
    feedStatus,
    contagionShock = 0,
    hrpWeights,
  } = params;

  const n = assets.length;
  const T = returnsMatrix[0]?.length || 60;
  const baseCorr = computeCorrelationMatrix(returnsMatrix);

  // Apply live cross-panel contagion shock cleanly (shrink toward systemic +1 mode)
  const shock = Math.max(0, Math.min(0.85, contagionShock));
  const rawCorrelation = baseCorr.map((row, i) =>
    row.map((val, j) => (i === j ? 1.0 : Math.max(-0.99, Math.min(0.99, val + shock * (0.94 - val)))))
  );

  const { denoisedCorr, eigenvalues, eigenvectors, lambdaPlus, signalEigenCount } =
    denoiseCorrelationRMT(rawCorrelation, T);

  const eigSum = eigenvalues.reduce((a, b) => a + b, 0) || 1;
  const topK = Math.min(2, n);
  const absorptionRatio =
    eigenvalues.slice(0, topK).reduce((a, b) => a + b, 0) / eigSum;

  // Normalized spectral entropy H in [0, 1]
  let entropy = 0;
  for (const lam of eigenvalues) {
    const p = Math.max(1e-12, lam / eigSum);
    entropy -= p * Math.log(p);
  }
  const eigenvalueEntropy = n > 1 ? Math.min(1, Math.max(0, entropy / Math.log(n))) : 0;

  const { edges, mstEdges, normalizedMstLength, degrees } = computeMantegnaMST(
    denoisedCorr,
    assets
  );

  // Online Softmax Regime Classifier driven by Absorption Ratio, MST compression & avg volatility
  const vols = returnsMatrix.map((series) => {
    const mean = series.reduce((a, b) => a + b, 0) / Math.max(1, series.length);
    const variance =
      series.reduce((acc, r) => acc + (r - mean) * (r - mean), 0) / Math.max(1, series.length);
    return Math.sqrt(variance) * Math.sqrt(252);
  });
  const avgVol = vols.reduce((a, b) => a + b, 0) / Math.max(1, vols.length);

  const crisisLogit = 5.5 * (absorptionRatio - 0.56) + 2.2 * (0.88 - normalizedMstLength) + 1.8 * (avgVol - 0.48);
  const trendLogit = 2.0 * (0.58 - Math.abs(absorptionRatio - 0.52)) + 1.1 * (avgVol - 0.30);
  const calmLogit = 4.2 * (0.52 - absorptionRatio) + 1.6 * (normalizedMstLength - 0.90) + 1.5 * (0.35 - avgVol);

  const maxLogit = Math.max(crisisLogit, trendLogit, calmLogit);
  const eCalm = Math.exp(calmLogit - maxLogit);
  const eTrend = Math.exp(trendLogit - maxLogit);
  const eCrisis = Math.exp(crisisLogit - maxLogit);
  const zSum = eCalm + eTrend + eCrisis;

  const pCalm = eCalm / zSum;
  const pTrend = eTrend / zSum;
  const pCrisis = eCrisis / zSum;

  let regime: MarketRegimeLabel = 'CALM_DIVERSIFIED';
  if (pCrisis >= pTrend && pCrisis >= pCalm) {
    regime = 'TAIL_CONTAGION';
  } else if (pTrend >= pCalm) {
    regime = 'MOMENTUM_TREND';
  }

  // Deterministic 3D spectral + force-relaxed embedding using top-3 eigenvectors
  const nodes: AssetNode3D[] = assets.map((asset, i) => {
    const ev1 = Math.abs(eigenvectors[i]?.[0] ?? 1 / Math.sqrt(Math.max(1, n)));
    const ev2 = eigenvectors[i]?.[1] ?? Math.cos((2 * Math.PI * i) / Math.max(1, n));
    const ev3 = eigenvectors[i]?.[2] ?? Math.sin((2 * Math.PI * i) / Math.max(1, n));
    const angle = (2 * Math.PI * i) / Math.max(1, n);
    // Blend spectral coordinates with clean radial spacing so 3D MST never collapses
    const radius = 2.4 + (1 - ev1) * 1.6;
    const x = radius * Math.cos(angle) * 0.65 + ev2 * 2.4;
    const z = radius * Math.sin(angle) * 0.65 + ev3 * 2.4;
    const y = (ev1 - 0.3) * 3.0 + (lastReturnsPct[i] || 0) * 0.18;

    return {
      id: asset,
      label: asset,
      sector: sectors[i] || 'CORE',
      x,
      y,
      z,
      volatility: vols[i] || 0.3,
      lastReturnPct: lastReturnsPct[i] || 0,
      price: prices[i] || 100,
      degreeCentrality: n > 1 ? degrees[i] / (n - 1) : 0,
      eigenvectorCentrality: ev1,
      hrpWeight: hrpWeights?.[i] ?? 1 / Math.max(1, n),
    };
  });

  return {
    timestamp,
    universe,
    assets,
    rawCorrelation,
    denoisedCorrelation: denoisedCorr,
    eigenvalues,
    marchenkoPasturLambdaPlus: lambdaPlus,
    signalEigenCount,
    absorptionRatio,
    eigenvalueEntropy,
    normalizedMstLength,
    regime,
    regimeProbabilities: {
      calm: pCalm,
      trend: pTrend,
      crisis: pCrisis,
    },
    nodes,
    edges,
    mstEdges,
    feedStatus,
  };
}

