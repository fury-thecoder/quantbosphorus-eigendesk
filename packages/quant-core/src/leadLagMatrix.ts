/**
 * Low-latency Cross-Exchange Lead-Lag Matrix.
 *
 * Tick-by-tick prices from Binance Spot, Binance Futures and Deribit arrive asynchronously, so a
 * plain Pearson correlation on a fixed grid would be biased (Epps effect).  We use the
 * Hayashi-Yoshida (HY) asynchronous covariance estimator evaluated at millisecond lag offsets:
 *
 *     HY_XY(tau) = sum_{i,j} dX_i * dY_j * 1{ (t_{i-1}, t_i]  overlaps  (s_{j-1} - tau, s_j - tau] }
 *
 * normalised by the realised variances, rho(tau) = HY_XY(tau) / sqrt(RV_X * RV_Y).  The lag that
 * maximises rho(tau) (refined by parabolic interpolation) is the number of milliseconds by which Y
 * lags X: tau* > 0  =>  X leads Y.  Ticks are stored per venue in timestamp-aligned ring buffers
 * keyed on the Exchange Event Timestamp (E).
 */

import { TypedArrayRingBuffer } from './timeSyncRingBuffer';

export type VenueId = 'BINANCE_SPOT' | 'BINANCE_FUTURES' | 'DERIBIT';
export const LEAD_LAG_VENUES: VenueId[] = ['BINANCE_SPOT', 'BINANCE_FUTURES', 'DERIBIT'];

export interface LeadLagPair {
  a: VenueId;
  b: VenueId;
  lagMs: number; // venue b lags venue a by lagMs (negative => b leads a)
  peakCorrelation: number;
  confidence: number; // 0..1
  lagsMs: number[];
  correlation: number[];
  sufficient: boolean;
}

export interface LeadLagMatrixResult {
  venues: VenueId[];
  lagMatrixMs: number[][]; // [i][j] = ms by which venue j lags venue i (antisymmetric)
  corrMatrix: number[][]; // peak HY correlation
  pairs: LeadLagPair[];
  leadershipScores: number[];
  leader: VenueId | null;
  followerLagMs: Record<VenueId, number>; // lag of each venue relative to the leader
  tickCounts: Record<VenueId, number>;
  windowMs: number;
  lagStepMs: number;
  computeMicros: number;
}

/** Hayashi-Yoshida covariance of two asynchronous log-price series with Y shifted by `lagMs`. */
export function hayashiYoshidaCovariance(
  tX: ArrayLike<number>,
  lpX: ArrayLike<number>,
  nX: number,
  tY: ArrayLike<number>,
  lpY: ArrayLike<number>,
  nY: number,
  lagMs: number
): number {
  let sum = 0;
  let j = 1;
  for (let i = 1; i < nX; i++) {
    const a0 = tX[i - 1];
    const a1 = tX[i];
    const rX = lpX[i] - lpX[i - 1];
    if (rX === 0) continue;
    while (j < nY && tY[j] - lagMs <= a0) j++;
    let k = j;
    while (k < nY && tY[k - 1] - lagMs < a1) {
      sum += rX * (lpY[k] - lpY[k - 1]);
      k++;
    }
  }
  return sum;
}

function realizedVariance(lp: ArrayLike<number>, n: number): number {
  let s = 0;
  for (let i = 1; i < n; i++) {
    const r = lp[i] - lp[i - 1];
    s += r * r;
  }
  return s;
}

export class CrossExchangeLeadLagEngine {
  private readonly rings: Record<VenueId, TypedArrayRingBuffer<null>>;
  private readonly tBuf: Record<VenueId, Float64Array>;
  private readonly pBuf: Record<VenueId, Float64Array>;

  constructor(
    private readonly windowMs = 10000,
    private readonly maxLagMs = 100,
    private readonly lagStepMs = 5,
    private readonly minTicks = 12,
    capacity = 512
  ) {
    this.rings = {
      BINANCE_SPOT: new TypedArrayRingBuffer<null>(capacity, 3),
      BINANCE_FUTURES: new TypedArrayRingBuffer<null>(capacity, 3),
      DERIBIT: new TypedArrayRingBuffer<null>(capacity, 3),
    };
    const cap = this.rings.BINANCE_SPOT.capacity;
    this.tBuf = {
      BINANCE_SPOT: new Float64Array(cap),
      BINANCE_FUTURES: new Float64Array(cap),
      DERIBIT: new Float64Array(cap),
    };
    this.pBuf = {
      BINANCE_SPOT: new Float64Array(cap),
      BINANCE_FUTURES: new Float64Array(cap),
      DERIBIT: new Float64Array(cap),
    };
  }

  /** Store a tick keyed on the Exchange Event Timestamp (same-ms ticks keep the last price). */
  ingestTick(venue: VenueId, exchangeTimestampE: number, price: number, size = 0): void {
    if (!(price > 0)) return;
    this.rings[venue].push(exchangeTimestampE, [price, size]);
  }

  private extractWindow(venue: VenueId, startE: number, endE: number): number {
    const ring = this.rings[venue];
    const t = this.tBuf[venue];
    const p = this.pBuf[venue];
    let n = 0;
    for (let i = 0; i < ring.size; i++) {
      const e = ring.timestampAtIndex(i);
      if (e < startE || e > endE) continue;
      t[n] = e;
      p[n] = Math.log(ring.channelAtIndex(i, 0));
      n++;
    }
    return n;
  }

  compute(): LeadLagMatrixResult {
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000;
    const venues = LEAD_LAG_VENUES;
    const latest = venues.map((v) => this.rings[v].getLatestTimestampE()).filter((e) => e > 0);
    const endE = latest.length > 0 ? Math.min(...latest) : 0;
    const startE = endE - this.windowMs;

    const counts = {} as Record<VenueId, number>;
    for (const v of venues) counts[v] = endE > 0 ? this.extractWindow(v, startE, endE) : 0;

    const lags: number[] = [];
    for (let l = -this.maxLagMs; l <= this.maxLagMs + 1e-9; l += this.lagStepMs) lags.push(l);

    const K = venues.length;
    const lagMatrix: number[][] = Array.from({ length: K }, () => new Array(K).fill(0));
    const corrMatrix: number[][] = Array.from({ length: K }, () => new Array(K).fill(0));
    const confMatrix: number[][] = Array.from({ length: K }, () => new Array(K).fill(0));
    const pairs: LeadLagPair[] = [];

    for (let i = 0; i < K; i++) {
      corrMatrix[i][i] = 1;
      for (let j = i + 1; j < K; j++) {
        const A = venues[i];
        const B = venues[j];
        const nA = counts[A];
        const nB = counts[B];
        if (nA < this.minTicks || nB < this.minTicks) {
          pairs.push({
            a: A,
            b: B,
            lagMs: 0,
            peakCorrelation: 0,
            confidence: 0,
            lagsMs: lags,
            correlation: new Array(lags.length).fill(0),
            sufficient: false,
          });
          continue;
        }
        const tA = this.tBuf[A];
        const pA = this.pBuf[A];
        const tB = this.tBuf[B];
        const pB = this.pBuf[B];
        const rv = Math.sqrt(realizedVariance(pA, nA) * realizedVariance(pB, nB));
        const corr: number[] = [];
        for (const lag of lags) {
          const hy = hayashiYoshidaCovariance(tA, pA, nA, tB, pB, nB, lag);
          corr.push(rv > 0 ? hy / rv : 0);
        }
        let peak = 0;
        for (let k = 1; k < corr.length; k++) if (corr[k] > corr[peak]) peak = k;
        let lagMs = lags[peak];
        if (peak > 0 && peak < corr.length - 1) {
          const c0 = corr[peak - 1];
          const c1 = corr[peak];
          const c2 = corr[peak + 1];
          const den = c0 - 2 * c1 + c2;
          if (den < 0) {
            const delta = Math.max(-1, Math.min(1, (0.5 * (c0 - c2)) / den));
            lagMs += delta * this.lagStepMs;
          }
        }
        let wingSum = 0;
        let wingCnt = 0;
        for (let k = 0; k < lags.length; k++) {
          if (Math.abs(lags[k]) >= 60) {
            wingSum += Math.abs(corr[k]);
            wingCnt++;
          }
        }
        const sharpness = corr[peak] - (wingCnt > 0 ? wingSum / wingCnt : 0);
        const confidence =
          Math.max(0, Math.min(1, sharpness / 0.35)) * Math.min(1, Math.min(nA, nB) / 40);

        lagMatrix[i][j] = lagMs;
        lagMatrix[j][i] = -lagMs;
        corrMatrix[i][j] = corr[peak];
        corrMatrix[j][i] = corr[peak];
        confMatrix[i][j] = confidence;
        confMatrix[j][i] = confidence;
        pairs.push({
          a: A,
          b: B,
          lagMs,
          peakCorrelation: corr[peak],
          confidence,
          lagsMs: lags,
          correlation: corr,
          sufficient: true,
        });
      }
    }

    const scores = new Array(K).fill(0);
    for (let i = 0; i < K; i++) {
      for (let j = 0; j < K; j++) {
        if (i === j) continue;
        scores[i] += Math.tanh(lagMatrix[i][j] / 8) * Math.max(0, corrMatrix[i][j]) * confMatrix[i][j];
      }
    }
    let leaderIdx = 0;
    for (let i = 1; i < K; i++) if (scores[i] > scores[leaderIdx]) leaderIdx = i;
    const leader = scores[leaderIdx] > 0.03 ? venues[leaderIdx] : null;
    const followerLag = {} as Record<VenueId, number>;
    for (let j = 0; j < K; j++) followerLag[venues[j]] = leader ? lagMatrix[leaderIdx][j] : 0;

    return {
      venues,
      lagMatrixMs: lagMatrix,
      corrMatrix,
      pairs,
      leadershipScores: scores,
      leader,
      followerLagMs: followerLag,
      tickCounts: counts,
      windowMs: this.windowMs,
      lagStepMs: this.lagStepMs,
      computeMicros: Math.max(
        1,
        Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000 - t0)
      ),
    };
  }
}
