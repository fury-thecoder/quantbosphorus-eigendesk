/**
 * Real-time Univariate & Multivariate Hawkes Process Intensity Estimators.
 *
 * A Hawkes process models self-exciting arrivals: every trade temporarily raises the probability of
 * further trades. With an exponential kernel  phi(s) = alpha * exp(-beta * s)  the conditional
 * intensity is
 *
 *     lambda(t) = mu + sum_{t_i < t} alpha * exp(-beta * (t - t_i))
 *
 * and the branching ratio n = alpha / beta is the expected number of "child" trades triggered by
 * one trade (n -> 1 means a near-critical, cascade-prone regime). The intensity is updated
 * incrementally in O(1) per trade via the Markov recursion  E <- E * exp(-beta * dt) + alpha.
 * Parameters are re-estimated by maximum likelihood over a sliding window (O(n) log-likelihood).
 */

import { SeededRNG } from './prng';

function clampNum(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export interface HawkesParams {
  mu: number; // baseline (exogenous) arrival rate [events / s]
  alpha: number; // jump of intensity per event [events / s]
  beta: number; // exponential decay rate [1 / s]
}

/**
 * Exact log-likelihood of an exponential-kernel Hawkes process (Ozaki recursion).
 * `times` are ascending, in seconds, `horizon` is the end of the observation window.
 */
export function hawkesLogLikelihood(
  times: ArrayLike<number>,
  n: number,
  p: HawkesParams,
  horizon: number
): number {
  if (n < 2 || p.beta <= 0) return 0;
  let A = 0;
  let ll = 0;
  let comp = 0;
  let prev = times[0];
  for (let i = 0; i < n; i++) {
    const t = times[i];
    if (i > 0) A = Math.exp(-p.beta * (t - prev)) * (1 + A);
    ll += Math.log(Math.max(1e-12, p.mu + p.alpha * A));
    comp += 1 - Math.exp(-p.beta * (horizon - t));
    prev = t;
  }
  return ll - p.mu * horizon - (p.alpha / p.beta) * comp;
}

/** Coordinate-search MLE in the (mu, branching ratio, beta) parameterisation with warm start. */
export function fitHawkesMle(
  times: ArrayLike<number>,
  n: number,
  init: HawkesParams,
  rounds = 14
): { params: HawkesParams; logLik: number } {
  const horizon = times[n - 1];
  const rate = n / Math.max(1e-6, horizon);
  let mu = clampNum(init.mu, 1e-3, rate);
  let br = clampNum(init.alpha / init.beta, 0.02, 0.97);
  let beta = clampNum(init.beta, 0.2, 400);

  const ll = (m: number, b: number, be: number): number =>
    hawkesLogLikelihood(times, n, { mu: m, alpha: b * be, beta: be }, horizon);

  let best = ll(mu, br, beta);
  let sMu = 0.4;
  let sBr = 0.15;
  let sBeta = 0.6;

  for (let r = 0; r < rounds; r++) {
    let improved = false;
    for (const dir of [-1, 1]) {
      const mu2 = clampNum(mu * (1 + dir * sMu), 1e-3, rate);
      const l1 = ll(mu2, br, beta);
      if (l1 > best + 1e-9) {
        best = l1;
        mu = mu2;
        improved = true;
      }
      const br2 = clampNum(br + dir * sBr, 0.02, 0.97);
      const l2 = ll(mu, br2, beta);
      if (l2 > best + 1e-9) {
        best = l2;
        br = br2;
        improved = true;
      }
      const beta2 = clampNum(beta * (1 + dir * sBeta), 0.2, 400);
      const l3 = ll(mu, br, beta2);
      if (l3 > best + 1e-9) {
        best = l3;
        beta = beta2;
        improved = true;
      }
    }
    if (!improved) {
      sMu *= 0.6;
      sBr *= 0.6;
      sBeta *= 0.6;
    }
  }
  return { params: { mu, alpha: br * beta, beta }, logLik: best };
}

export type HawkesCriticality = 'SUBCRITICAL' | 'NEAR_CRITICAL' | 'CRITICAL';

export interface HawkesState {
  eventCount: number;
  windowEvents: number;
  intensity: number; // lambda(now) [trades/s]
  baseline: number; // mu
  branchingRatio: number; // n = alpha / beta
  alpha: number;
  beta: number;
  halfLifeMs: number;
  meanIntensity: number; // mu / (1 - n) (stationary mean)
  intensityRatio: number; // lambda(now) / meanIntensity
  endogeneity: number; // fraction of trades that are self-triggered (= n)
  criticality: HawkesCriticality;
  logLik: number;
  lastEventE: number;
}

function criticalityOf(n: number): HawkesCriticality {
  return n >= 0.9 ? 'CRITICAL' : n >= 0.7 ? 'NEAR_CRITICAL' : 'SUBCRITICAL';
}

/** Univariate Hawkes estimator: incremental O(1) intensity update + sliding-window MLE refit. */
export class HawkesIntensityEstimator {
  private readonly cap: number;
  private readonly ms: Float64Array;
  private readonly scratch: Float64Array;
  private head = 0;
  private count = 0;
  private params: HawkesParams = { mu: 4, alpha: 2.5, beta: 6 };
  private excitation = 0;
  private lastMs = 0;
  private totalEvents = 0;
  private sinceFit = 0;
  private logLik = 0;

  constructor(
    capacity = 256,
    private readonly refitEvery = 20,
    private readonly minFitEvents = 24
  ) {
    this.cap = capacity;
    this.ms = new Float64Array(capacity);
    this.scratch = new Float64Array(capacity);
  }

  /** Incrementally update lambda(t) on a new trade with exchange timestamp `tMs`. */
  onEvent(tMs: number): void {
    if (this.count > 0) {
      const dt = Math.max(0, tMs - this.lastMs) / 1000;
      this.excitation *= Math.exp(-this.params.beta * dt);
    }
    this.excitation += this.params.alpha;
    this.lastMs = this.count === 0 ? tMs : Math.max(tMs, this.lastMs);

    if (this.count < this.cap) {
      this.ms[(this.head + this.count) % this.cap] = tMs;
      this.count++;
    } else {
      this.ms[this.head] = tMs;
      this.head = (this.head + 1) % this.cap;
    }
    this.totalEvents++;
    this.sinceFit++;
    if (this.sinceFit >= this.refitEvery && this.count >= this.minFitEvents) {
      this.refit();
    }
  }

  private refit(): void {
    this.sinceFit = 0;
    const n = this.count;
    const first = this.ms[this.head];
    const last = this.ms[(this.head + n - 1) % this.cap];
    const span = (last - first) / 1000;
    if (span <= 1e-3) return;
    const gap = span / (n - 1);
    for (let i = 0; i < n; i++) {
      this.scratch[i] = (this.ms[(this.head + i) % this.cap] - first) / 1000 + gap;
    }
    const fit = fitHawkesMle(this.scratch, n, this.params);
    this.params = fit.params;
    this.logLik = fit.logLik;

    // Re-synchronise the recursive excitation state under the new parameters.
    let A = 0;
    for (let i = 1; i < n; i++) {
      A = Math.exp(-this.params.beta * (this.scratch[i] - this.scratch[i - 1])) * (1 + A);
    }
    this.excitation = this.params.alpha * (A + 1);
  }

  intensityAt(tMs: number): number {
    if (this.count === 0) return this.params.mu;
    const dt = Math.max(0, tMs - this.lastMs) / 1000;
    return this.params.mu + this.excitation * Math.exp(-this.params.beta * dt);
  }

  getState(nowMs: number): HawkesState {
    const n = this.params.alpha / this.params.beta;
    const mean = this.params.mu / Math.max(0.02, 1 - n);
    const lambda = this.intensityAt(nowMs);
    return {
      eventCount: this.totalEvents,
      windowEvents: this.count,
      intensity: lambda,
      baseline: this.params.mu,
      branchingRatio: n,
      alpha: this.params.alpha,
      beta: this.params.beta,
      halfLifeMs: (Math.LN2 / this.params.beta) * 1000,
      meanIntensity: mean,
      intensityRatio: lambda / Math.max(1e-6, mean),
      endogeneity: n,
      criticality: criticalityOf(n),
      logLik: this.logLik,
      lastEventE: this.lastMs,
    };
  }
}

/** Spectral radius (dominant eigenvalue) of a non-negative k x k matrix via power iteration. */
export function spectralRadius(matrix: ArrayLike<number>, k: number): number {
  let v = new Float64Array(k).fill(1 / Math.sqrt(k));
  let rho = 0;
  for (let iter = 0; iter < 60; iter++) {
    const w = new Float64Array(k);
    for (let i = 0; i < k; i++) {
      let s = 0;
      for (let j = 0; j < k; j++) s += matrix[i * k + j] * v[j];
      w[i] = s;
    }
    let norm = 0;
    for (let i = 0; i < k; i++) norm += w[i] * w[i];
    norm = Math.sqrt(norm);
    if (norm < 1e-12) return 0;
    for (let i = 0; i < k; i++) w[i] /= norm;
    if (Math.abs(norm - rho) < 1e-10) {
      rho = norm;
      break;
    }
    rho = norm;
    v = w;
  }
  return rho;
}

function mvLogLik(
  times: Float64Array,
  types: Uint8Array,
  n: number,
  K: number,
  mu: Float64Array,
  N: Float64Array,
  beta: number,
  S: Float64Array,
  colSum: Float64Array
): number {
  S.fill(0);
  colSum.fill(0);
  const T = times[n - 1];
  let ll = 0;
  let prev = times[0];
  for (let i = 0; i < n; i++) {
    const t = times[i];
    if (i > 0) {
      const d = Math.exp(-beta * (t - prev));
      for (let j = 0; j < K; j++) S[j] *= d;
    }
    const k = types[i];
    let lam = mu[k];
    for (let j = 0; j < K; j++) lam += beta * N[k * K + j] * S[j];
    ll += Math.log(Math.max(1e-12, lam));
    S[k] += 1;
    colSum[k] += 1 - Math.exp(-beta * (T - t));
    prev = t;
  }
  let comp = 0;
  for (let k = 0; k < K; k++) comp += mu[k] * T;
  for (let j = 0; j < K; j++) {
    let colN = 0;
    for (let k = 0; k < K; k++) colN += N[k * K + j];
    comp += colN * colSum[j];
  }
  return ll - comp;
}

export interface MultivariateHawkesState {
  dims: number;
  labels: string[];
  intensities: number[]; // lambda_k(now)
  baselines: number[];
  branchingMatrix: number[][]; // N_kj = alpha_kj / beta : children of type k per type-j parent
  spectralRadius: number; // system-wide branching ratio
  selfExcitation: number; // mean diagonal of N (same-side herding)
  crossExcitation: number; // mean off-diagonal of N (opposite-side reaction)
  beta: number;
  halfLifeMs: number;
  imbalance: number; // (lambda_buy - lambda_sell) / (lambda_buy + lambda_sell)
  eventCount: number;
  logLik: number;
}

/** K-dimensional Hawkes (default: BUY-aggressor vs SELL-aggressor) with shared exponential decay. */
export class MultivariateHawkesEstimator {
  private readonly K: number;
  private readonly cap: number;
  private readonly ms: Float64Array;
  private readonly type: Uint8Array;
  private readonly tScratch: Float64Array;
  private readonly typeScratch: Uint8Array;
  private readonly S: Float64Array;
  private readonly scratchS: Float64Array;
  private readonly scratchCol: Float64Array;
  private mu: Float64Array;
  private N: Float64Array;
  private beta = 6;
  private head = 0;
  private count = 0;
  private lastMs = 0;
  private totalEvents = 0;
  private sinceFit = 0;
  private logLik = 0;

  constructor(
    dims = 2,
    capacity = 256,
    private readonly refitEvery = 30,
    private readonly minFitEvents = 40
  ) {
    this.K = dims;
    this.cap = capacity;
    this.ms = new Float64Array(capacity);
    this.type = new Uint8Array(capacity);
    this.tScratch = new Float64Array(capacity);
    this.typeScratch = new Uint8Array(capacity);
    this.S = new Float64Array(dims);
    this.scratchS = new Float64Array(dims);
    this.scratchCol = new Float64Array(dims);
    this.mu = new Float64Array(dims).fill(2);
    this.N = new Float64Array(dims * dims);
    for (let i = 0; i < dims; i++) {
      for (let j = 0; j < dims; j++) this.N[i * dims + j] = i === j ? 0.3 : 0.1;
    }
  }

  onEvent(tMs: number, type: number): void {
    const k = clampNum(Math.floor(type), 0, this.K - 1);
    if (this.count > 0) {
      const d = Math.exp(-this.beta * (Math.max(0, tMs - this.lastMs) / 1000));
      for (let j = 0; j < this.K; j++) this.S[j] *= d;
    }
    this.S[k] += 1;
    this.lastMs = this.count === 0 ? tMs : Math.max(tMs, this.lastMs);

    if (this.count < this.cap) {
      const idx = (this.head + this.count) % this.cap;
      this.ms[idx] = tMs;
      this.type[idx] = k;
      this.count++;
    } else {
      this.ms[this.head] = tMs;
      this.type[this.head] = k;
      this.head = (this.head + 1) % this.cap;
    }
    this.totalEvents++;
    this.sinceFit++;
    if (this.sinceFit >= this.refitEvery && this.count >= this.minFitEvents) {
      this.refit();
    }
  }

  private refit(): void {
    this.sinceFit = 0;
    const n = this.count;
    const K = this.K;
    const first = this.ms[this.head];
    const last = this.ms[(this.head + n - 1) % this.cap];
    const span = (last - first) / 1000;
    if (span <= 1e-3) return;
    const gap = span / (n - 1);
    const counts = new Float64Array(K);
    for (let i = 0; i < n; i++) {
      const idx = (this.head + i) % this.cap;
      this.tScratch[i] = (this.ms[idx] - first) / 1000 + gap;
      const ty = this.type[idx];
      this.typeScratch[i] = ty;
      counts[ty] += 1;
    }
    const T = this.tScratch[n - 1];

    const evalProfile = (betaVal: number): number => {
      this.scratchCol.fill(0);
      for (let i = 0; i < n; i++) {
        this.scratchCol[this.typeScratch[i]] += 1 - Math.exp(-betaVal * (T - this.tScratch[i]));
      }
      for (let k = 0; k < K; k++) {
        let excited = 0;
        for (let j = 0; j < K; j++) excited += this.N[k * K + j] * this.scratchCol[j];
        this.mu[k] = Math.max(1e-3, (counts[k] - excited) / T);
      }
      return mvLogLik(
        this.tScratch,
        this.typeScratch,
        n,
        K,
        this.mu,
        this.N,
        betaVal,
        this.scratchS,
        this.scratchCol
      );
    };

    // Multi-start grid seed + warm start so regime transitions escape stale local optima immediately.
    let bestN = new Float64Array(this.N);
    let bestBeta = this.beta;
    let best = evalProfile(this.beta);

    for (const diag of [0.18, 0.45, 0.72]) {
      for (const off of [0.06, 0.14]) {
        for (let r = 0; r < K; r++) {
          for (let c = 0; c < K; c++) {
            this.N[r * K + c] = r === c ? diag : off;
          }
        }
        if (spectralRadius(this.N, K) >= 0.96) continue;
        for (const betaCand of [4.5, 8.5]) {
          const l = evalProfile(betaCand);
          if (l > best + 1e-9) {
            best = l;
            bestN.set(this.N);
            bestBeta = betaCand;
          }
        }
      }
    }

    this.N.set(bestN);
    this.beta = bestBeta;

    let s = 0.4;
    for (let round = 0; round < 10; round++) {
      let improved = false;
      for (const dir of [-1, 1]) {
        for (let e = 0; e < K * K; e++) {
          const old = this.N[e];
          this.N[e] = clampNum(old + dir * 0.16 * s, 0.005, 0.94);
          if (spectralRadius(this.N, K) >= 0.96) {
            this.N[e] = old;
            continue;
          }
          const l = evalProfile(this.beta);
          if (l > best + 1e-9) {
            best = l;
            improved = true;
          } else {
            this.N[e] = old;
          }
        }
        const oldBeta = this.beta;
        this.beta = clampNum(oldBeta * (1 + dir * s), 0.5, 200);
        const lb = evalProfile(this.beta);
        if (lb > best + 1e-9) {
          best = lb;
          improved = true;
        } else {
          this.beta = oldBeta;
        }
      }
      if (!improved) s *= 0.6;
    }
    this.logLik = evalProfile(this.beta);

    // Re-synchronise recursive decayed-count state under the refitted decay rate.
    this.S.fill(0);
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        const d = Math.exp(-this.beta * (this.tScratch[i] - this.tScratch[i - 1]));
        for (let j = 0; j < K; j++) this.S[j] *= d;
      }
      this.S[this.typeScratch[i]] += 1;
    }
  }

  getState(nowMs: number): MultivariateHawkesState {
    const K = this.K;
    const decay = this.count > 0 ? Math.exp(-this.beta * (Math.max(0, nowMs - this.lastMs) / 1000)) : 1;
    const intensities: number[] = [];
    for (let k = 0; k < K; k++) {
      let lam = this.mu[k];
      for (let j = 0; j < K; j++) lam += this.beta * this.N[k * K + j] * this.S[j] * decay;
      intensities.push(lam);
    }
    const matrix: number[][] = [];
    let diag = 0;
    let off = 0;
    for (let k = 0; k < K; k++) {
      const row: number[] = [];
      for (let j = 0; j < K; j++) {
        const v = this.N[k * K + j];
        row.push(v);
        if (k === j) diag += v;
        else off += v;
      }
      matrix.push(row);
    }
    const tot = intensities[0] + (K > 1 ? intensities[1] : 0);
    return {
      dims: K,
      labels: K === 2 ? ['BUY', 'SELL'] : Array.from({ length: K }, (_, i) => `T${i}`),
      intensities,
      baselines: Array.from(this.mu),
      branchingMatrix: matrix,
      spectralRadius: spectralRadius(this.N, K),
      selfExcitation: diag / K,
      crossExcitation: K > 1 ? off / (K * (K - 1)) : 0,
      beta: this.beta,
      halfLifeMs: (Math.LN2 / this.beta) * 1000,
      imbalance: K > 1 && tot > 0 ? (intensities[0] - intensities[1]) / tot : 0,
      eventCount: this.totalEvents,
      logLik: this.logLik,
    };
  }
}

export type SpikeClassification =
  | 'NO_SPIKE'
  | 'ORGANIC_LIQUIDITY_WAVE'
  | 'ALGORITHMIC_CASCADE'
  | 'AMBIGUOUS_TRANSITION';

export interface SpikeClassifierInput {
  intensityRatio: number; // lambda(now) / stationary mean intensity
  branchingRatio: number; // univariate n
  spectralRadius: number; // multivariate system branching ratio
  selfExcitation: number; // same-side herding
  isolationScore: number; // Isolation Forest s(x) in [0, 1]
  priceMoveBps: number;
  zScore: number;
  vpin?: number;
}

export interface SpikeClassificationResult {
  label: SpikeClassification;
  spikeDetected: boolean;
  cascadeProbability: number;
  organicProbability: number;
  branchingRatio: number;
  intensityRatio: number;
  isolationScore: number;
  priceMoveBps: number;
  zScore: number;
  reasons: string[];
}

/**
 * Pairs the Hawkes branching ratio with the Isolation Forest anomaly score to label a price spike.
 *   - ALGORITHMIC_CASCADE: near-critical branching (n -> 1), intensity far above its stationary mean,
 *     same-side herding and an anomalous (isolated) microstructure state -> self-feeding order flow.
 *   - ORGANIC_LIQUIDITY_WAVE: comparable price move but sub-critical branching and intensity close to
 *     its mean -> the move is driven by exogenous demand rather than reflexive reaction.
 */
export function classifyPriceSpike(input: SpikeClassifierInput): SpikeClassificationResult {
  const z = input.zScore;
  const spikeDetected = z >= 2.5 || (input.isolationScore >= 0.64 && z >= 1.5);
  const reasons: string[] = [];

  const logit =
    4.5 * (input.branchingRatio - 0.62) +
    1.6 * (Math.log(Math.max(0.05, input.intensityRatio)) - Math.log(2.2)) +
    2.2 * (input.isolationScore - 0.6) +
    2.0 * (input.spectralRadius - 0.65) +
    1.2 * (input.selfExcitation - 0.45) +
    0.8 * ((input.vpin ?? 0.3) - 0.5);
  const cascade = 1 / (1 + Math.exp(-logit));
  const organic = 1 - cascade;

  if (input.branchingRatio >= 0.7) reasons.push(`branching ratio n=${input.branchingRatio.toFixed(2)} (near-critical)`);
  else reasons.push(`branching ratio n=${input.branchingRatio.toFixed(2)} (sub-critical)`);
  reasons.push(`lambda is ${input.intensityRatio.toFixed(2)}x its stationary mean`);
  reasons.push(`isolation score s(x)=${input.isolationScore.toFixed(2)}`);
  if (input.selfExcitation >= 0.5) reasons.push('strong same-side herding');

  let label: SpikeClassification = 'NO_SPIKE';
  if (spikeDetected) {
    label = cascade >= 0.65 ? 'ALGORITHMIC_CASCADE' : cascade <= 0.35 ? 'ORGANIC_LIQUIDITY_WAVE' : 'AMBIGUOUS_TRANSITION';
  }

  return {
    label,
    spikeDetected,
    cascadeProbability: cascade,
    organicProbability: organic,
    branchingRatio: input.branchingRatio,
    intensityRatio: input.intensityRatio,
    isolationScore: input.isolationScore,
    priceMoveBps: input.priceMoveBps,
    zScore: z,
    reasons,
  };
}

export interface HawkesFlowAnalysis {
  univariate: HawkesState;
  multivariate: MultivariateHawkesState;
  classification: SpikeClassificationResult;
  intensityHistory: number[]; // total lambda(t) samples
  branchingHistory: number[]; // system spectral radius samples
  windowTradeRate: number; // trades/s over the last 5s
  priceMoveBps: number;
  tradeCount: number;
}

/** Streams trades into both estimators, tracks price moves and classifies spikes. */
export class HawkesTradeFlowAnalyzer {
  private readonly uni = new HawkesIntensityEstimator();
  private readonly mv = new MultivariateHawkesEstimator(2);
  private readonly pT = new Float64Array(512);
  private readonly pLog = new Float64Array(512);
  private pHead = 0;
  private pCount = 0;
  private totalTrades = 0;
  private readonly intensityHistory: number[] = [];
  private readonly branchingHistory: number[] = [];

  ingestTrade(exchangeTimestampE: number, price: number, side: 'BUY' | 'SELL'): void {
    this.uni.onEvent(exchangeTimestampE);
    this.mv.onEvent(exchangeTimestampE, side === 'BUY' ? 0 : 1);
    this.totalTrades++;
    const lp = Math.log(Math.max(1e-9, price));
    if (this.pCount < 512) {
      const idx = (this.pHead + this.pCount) % 512;
      this.pT[idx] = exchangeTimestampE;
      this.pLog[idx] = lp;
      this.pCount++;
    } else {
      this.pT[this.pHead] = exchangeTimestampE;
      this.pLog[this.pHead] = lp;
      this.pHead = (this.pHead + 1) % 512;
    }
  }

  analyze(nowE: number, isolationScore: number, vpin = 0.3, lookbackMs = 1500): HawkesFlowAnalysis {
    const uni = this.uni.getState(nowE);
    const mv = this.mv.getState(nowE);

    let moveBps = 0;
    let z = 0;
    let rate = 0;
    if (this.pCount > 4) {
      const n = this.pCount;
      let sumSq = 0;
      let cnt = 0;
      const start = Math.max(1, n - 200);
      for (let i = start; i < n; i++) {
        const a = this.pLog[(this.pHead + i) % 512];
        const b = this.pLog[(this.pHead + i - 1) % 512];
        const r = a - b;
        sumSq += r * r;
        cnt++;
      }
      const sigma = Math.sqrt(sumSq / Math.max(1, cnt));
      const lastLog = this.pLog[(this.pHead + n - 1) % 512];
      let refLog = lastLog;
      let k = 0;
      let fiveSec = 0;
      for (let i = n - 1; i >= 0; i--) {
        const t = this.pT[(this.pHead + i) % 512];
        if (nowE - t <= 5000) fiveSec++;
        if (nowE - t <= lookbackMs) {
          refLog = this.pLog[(this.pHead + i) % 512];
          k++;
        } else if (nowE - t > 5000) {
          break;
        }
      }
      rate = fiveSec / 5;
      const move = lastLog - refLog;
      moveBps = move * 1e4;
      z = Math.abs(move) / Math.max(1e-9, sigma * Math.sqrt(Math.max(1, k)));
    }

    const classification = classifyPriceSpike({
      intensityRatio: uni.intensityRatio,
      branchingRatio: uni.branchingRatio,
      spectralRadius: mv.spectralRadius,
      selfExcitation: mv.selfExcitation,
      isolationScore,
      priceMoveBps: moveBps,
      zScore: z,
      vpin,
    });

    this.intensityHistory.push(mv.intensities.reduce((a, b) => a + b, 0));
    this.branchingHistory.push(mv.spectralRadius);
    if (this.intensityHistory.length > 90) this.intensityHistory.shift();
    if (this.branchingHistory.length > 90) this.branchingHistory.shift();

    return {
      univariate: uni,
      multivariate: mv,
      classification,
      intensityHistory: [...this.intensityHistory],
      branchingHistory: [...this.branchingHistory],
      windowTradeRate: rate,
      priceMoveBps: moveBps,
      tradeCount: this.totalTrades,
    };
  }
}

export interface HawkesRegimeParams {
  mu: [number, number];
  N: [[number, number], [number, number]]; // branching matrix (children of row-type per column-type parent)
  beta: number;
}

/** Ogata-thinning simulator of a 2-type (BUY/SELL) Hawkes trade-arrival process. */
export class HawkesTradeSimulator {
  private readonly S = [0, 0];
  private lastMs = 0;

  constructor(private readonly rng: SeededRNG) {}

  simulate(
    startMs: number,
    endMs: number,
    p: HawkesRegimeParams,
    maxEvents = 160
  ): Array<{ E: number; type: 0 | 1 }> {
    const events: Array<{ E: number; type: 0 | 1 }> = [];
    if (this.lastMs > 0) {
      const d = Math.exp(-p.beta * (Math.max(0, startMs - this.lastMs) / 1000));
      this.S[0] *= d;
      this.S[1] *= d;
    }
    const T = (endMs - startMs) / 1000;
    let t = 0;
    const lam = (k: 0 | 1): number => p.mu[k] + p.beta * (p.N[k][0] * this.S[0] + p.N[k][1] * this.S[1]);
    while (events.length < maxEvents) {
      const bar = lam(0) + lam(1);
      const w = -Math.log(Math.max(1e-12, this.rng.next())) / Math.max(1e-6, bar);
      if (t + w > T) break;
      const d = Math.exp(-p.beta * w);
      this.S[0] *= d;
      this.S[1] *= d;
      t += w;
      const lb = lam(0);
      const ls = lam(1);
      if (this.rng.next() * bar <= lb + ls) {
        const type: 0 | 1 = this.rng.next() * (lb + ls) < lb ? 0 : 1;
        this.S[type] += 1;
        events.push({ E: startMs + t * 1000, type });
      }
    }
    const tail = Math.exp(-p.beta * Math.max(0, T - t));
    this.S[0] *= tail;
    this.S[1] *= tail;
    this.lastMs = endMs;
    return events;
  }
}

