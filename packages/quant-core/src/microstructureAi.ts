import { SeededRNG } from './prng';
import {
  MicrostructureAiResult,
  OrderBookSnapshot,
  SpoofingAnomalyType,
} from './types';

interface IsoNode {
  splitAttr: number;
  splitValue: number;
  left?: IsoNode;
  right?: IsoNode;
  size: number;
}

function harmonicC(n: number): number {
  if (n <= 1) {
    return 1;
  }
  return 2 * (Math.log(n - 1) + 0.5772156649) - (2 * (n - 1)) / n;
}

/**
 * Client-Side AI Engine #3:
 * Online Sliding-Window Isolation Forest for Limit Order Book Spoofing & Toxic Flow Detection.
 * Operates on 4D microstructure feature vectors:
 *   [normalizedOFI, depthImbalance, spreadBpsNormalized, microMidDivergenceBps]
 */
export class OnlineIsolationForest {
  private window: number[][] = [];
  private trees: IsoNode[] = [];
  private rng = new SeededRNG(902054202);
  private readonly maxWindowSize: number;
  private readonly numTrees: number;
  private readonly subSampleSize: number;
  private historyToxicity: number[] = [];

  constructor(maxWindowSize = 96, numTrees = 24, subSampleSize = 32) {
    this.maxWindowSize = maxWindowSize;
    this.numTrees = numTrees;
    this.subSampleSize = subSampleSize;
    // Pre-seed healthy equilibrium baseline samples so early ticks are well-calibrated
    for (let i = 0; i < 36; i++) {
      this.window.push([
        this.rng.nextNormal() * 0.22,
        this.rng.nextNormal() * 0.16,
        1.0 + Math.abs(this.rng.nextNormal()) * 0.35,
        this.rng.nextNormal() * 0.28,
      ]);
    }
    this.rebuildForest();
  }

  private buildTree(samples: number[][], depth: number, maxDepth: number): IsoNode {
    if (depth >= maxDepth || samples.length <= 1) {
      return { splitAttr: -1, splitValue: 0, size: samples.length };
    }
    const dims = samples[0].length;
    const attr = Math.floor(this.rng.next() * dims);
    let minVal = Infinity;
    let maxVal = -Infinity;
    for (const s of samples) {
      if (s[attr] < minVal) minVal = s[attr];
      if (s[attr] > maxVal) maxVal = s[attr];
    }
    if (maxVal - minVal < 1e-8) {
      return { splitAttr: -1, splitValue: 0, size: samples.length };
    }
    const splitValue = minVal + this.rng.next() * (maxVal - minVal);
    const left: number[][] = [];
    const right: number[][] = [];
    for (const s of samples) {
      if (s[attr] < splitValue) {
        left.push(s);
      } else {
        right.push(s);
      }
    }
    return {
      splitAttr: attr,
      splitValue,
      left: this.buildTree(left, depth + 1, maxDepth),
      right: this.buildTree(right, depth + 1, maxDepth),
      size: samples.length,
    };
  }

  private pathLength(point: number[], node: IsoNode, depth: number): number {
    if (node.splitAttr === -1 || !node.left || !node.right) {
      return depth + (node.size > 1 ? harmonicC(node.size) : 0);
    }
    if (point[node.splitAttr] < node.splitValue) {
      return this.pathLength(point, node.left, depth + 1);
    }
    return this.pathLength(point, node.right, depth + 1);
  }

  private rebuildForest(): void {
    const n = this.window.length;
    const psi = Math.min(this.subSampleSize, n);
    const maxDepth = Math.ceil(Math.log2(Math.max(2, psi)));
    const newTrees: IsoNode[] = [];
    for (let t = 0; t < this.numTrees; t++) {
      const sub: number[][] = [];
      for (let k = 0; k < psi; k++) {
        const idx = Math.floor(this.rng.next() * n);
        sub.push(this.window[idx]);
      }
      newTrees.push(this.buildTree(sub, 0, maxDepth));
    }
    this.trees = newTrees;
  }

  /** Scores a new 4D microstructure point in [0, 1] and updates the sliding baseline */
  scoreAndUpdate(point: number[]): number {
    if (this.trees.length === 0) {
      this.rebuildForest();
    }
    const psi = Math.min(this.subSampleSize, this.window.length);
    const cPsi = harmonicC(Math.max(2, psi));
    let avgPath = 0;
    for (const tree of this.trees) {
      avgPath += this.pathLength(point, tree, 0);
    }
    avgPath /= Math.max(1, this.trees.length);

    // Classic Liu-Ting-Zhou Isolation Forest score s(x) = 2^(-E(h(x))/c(psi))
    const rawScore = Math.pow(2, -avgPath / Math.max(1e-6, cPsi));
    const score = Math.max(0, Math.min(1, rawScore));

    // Only absorb non-extreme observations into baseline so spoof spikes don't poison training
    if (score < 0.72) {
      this.window.push(point);
      if (this.window.length > this.maxWindowSize) {
        this.window.shift();
      }
      if (this.window.length % 8 === 0) {
        this.rebuildForest();
      }
    }

    this.historyToxicity.push(score);
    if (this.historyToxicity.length > 60) {
      this.historyToxicity.shift();
    }
    return score;
  }

  getHistory(): number[] {
    return [...this.historyToxicity];
  }
}

/**
 * Computes Cont-Kukanov-Stoikov Order Flow Imbalance (OFI) across top K book levels.
 */
export function computeOFI(
  curr: OrderBookSnapshot,
  prev: OrderBookSnapshot | null,
  levels = 5
): number {
  if (!prev || curr.bids.length === 0 || curr.asks.length === 0) {
    // Fallback to immediate L1-L5 net imbalance on initial tick
    const bidSum = curr.bids.slice(0, levels).reduce((a, b) => a + b.size, 0);
    const askSum = curr.asks.slice(0, levels).reduce((a, b) => a + b.size, 0);
    return (bidSum - askSum) * 0.25;
  }

  let ofi = 0;
  const depth = Math.min(levels, curr.bids.length, prev.bids.length, curr.asks.length, prev.asks.length);
  for (let k = 0; k < depth; k++) {
    const cb = curr.bids[k];
    const pb = prev.bids[k];
    const ca = curr.asks[k];
    const pa = prev.asks[k];

    const eBid =
      cb.price > pb.price
        ? cb.size
        : cb.price === pb.price
          ? cb.size - pb.size
          : -pb.size;

    const eAsk =
      ca.price < pa.price
        ? ca.size
        : ca.price === pa.price
          ? ca.size - pa.size
          : -pa.size;

    const weight = 1 / (1 + 0.35 * k);
    ofi += weight * (eBid - eAsk);
  }
  return ofi;
}

/**
 * Computes Volume-Synchronized Probability of Informed Trading (VPIN) in [0, 1]
 */
export function computeVPIN(snapshot: OrderBookSnapshot): number {
  const trades = snapshot.recentTrades;
  if (!trades || trades.length === 0) {
    return 0.15;
  }
  const totalVol = trades.reduce((acc, t) => acc + t.size, 0);
  if (totalVol <= 1e-8) {
    return 0.15;
  }

  // Partition into up to 5 equal-volume buckets
  const numBuckets = Math.min(5, Math.max(1, Math.floor(trades.length / 3)));
  const bucketSize = totalVol / numBuckets;
  let buyVol = 0;
  let sellVol = 0;
  let bucketFill = 0;
  let sumAbsImb = 0;
  let completedBuckets = 0;

  for (const t of trades) {
    if (t.side === 'BUY') {
      buyVol += t.size;
    } else {
      sellVol += t.size;
    }
    bucketFill += t.size;
    if (bucketFill >= bucketSize) {
      sumAbsImb += Math.abs(buyVol - sellVol);
      completedBuckets++;
      buyVol = 0;
      sellVol = 0;
      bucketFill = 0;
    }
  }
  if (completedBuckets === 0) {
    return Math.min(1, Math.max(0, Math.abs(buyVol - sellVol) / totalVol));
  }
  return Math.min(1, Math.max(0, sumAbsImb / (completedBuckets * bucketSize)));
}

/**
 * Full real-time Limit Order Book microstructure & AI spoofing analysis
 */
export function analyzeOrderBookSnapshot(
  curr: OrderBookSnapshot,
  prev: OrderBookSnapshot | null,
  forest: OnlineIsolationForest
): MicrostructureAiResult {
  const bestBid = curr.bids[0] || { price: curr.midPrice * 0.9999, size: 1, cumulative: 1 };
  const bestAsk = curr.asks[0] || { price: curr.midPrice * 1.0001, size: 1, cumulative: 1 };

  const midPrice = (bestBid.price + bestAsk.price) / 2;
  const spreadBps = midPrice > 0 ? ((bestAsk.price - bestBid.price) / midPrice) * 10000 : 0;

  // Stoikov Volume-Weighted Micro-Price
  const topVol = bestBid.size + bestAsk.size;
  const microPrice =
    topVol > 1e-8
      ? (bestBid.size * bestAsk.price + bestAsk.size * bestBid.price) / topVol
      : midPrice;
  const microMidDivergenceBps =
    midPrice > 0 ? ((microPrice - midPrice) / midPrice) * 10000 : 0;

  const bidTotalDepth = curr.bids.reduce((a, b) => a + b.size, 0);
  const askTotalDepth = curr.asks.reduce((a, b) => a + b.size, 0);
  const totalDepth = Math.max(1e-8, bidTotalDepth + askTotalDepth);
  const orderBookImbalance = (bidTotalDepth - askTotalDepth) / totalDepth;

  const ofi = computeOFI(curr, prev, 5);
  const normalizedOfi = ofi / Math.max(1e-6, totalDepth * 0.12);
  const predictedTickPressureBps = Math.max(-18, Math.min(18, normalizedOfi * 1.65 + orderBookImbalance * 1.2));
  const vpin = computeVPIN(curr);

  const featureVec = [
    Math.max(-6, Math.min(6, normalizedOfi)),
    orderBookImbalance * 3.5,
    Math.min(12, spreadBps / 4),
    Math.max(-6, Math.min(6, microMidDivergenceBps * 1.8)),
  ];
  const isolationAnomalyScore = forest.scoreAndUpdate(featureVec);

  // Classify specific spoofing / toxicity signature
  let anomalyType: SpoofingAnomalyType = 'NORMAL';
  const maxBidLevel = curr.bids.reduce((m, l) => Math.max(m, l.size), 0);
  const maxAskLevel = curr.asks.reduce((m, l) => Math.max(m, l.size), 0);
  const avgBid = bidTotalDepth / Math.max(1, curr.bids.length);
  const avgAsk = askTotalDepth / Math.max(1, curr.asks.length);

  if (isolationAnomalyScore > 0.64 || vpin > 0.72) {
    if (spreadBps > 16) {
      anomalyType = 'LIQUIDITY_VACUUM';
    } else if (vpin > 0.68 && Math.abs(normalizedOfi) > 1.2) {
      anomalyType = 'TOXIC_SWEEP';
    } else if (maxBidLevel > avgBid * 4.2 && orderBookImbalance > 0.28) {
      anomalyType = 'BID_WALL_SPOOF';
    } else if (maxAskLevel > avgAsk * 4.2 && orderBookImbalance < -0.28) {
      anomalyType = 'ASK_WALL_SPOOF';
    } else if (isolationAnomalyScore > 0.7) {
      anomalyType = orderBookImbalance >= 0 ? 'BID_WALL_SPOOF' : 'ASK_WALL_SPOOF';
    }
  }

  return {
    midPrice,
    microPrice,
    microMidDivergenceBps,
    spreadBps,
    orderBookImbalance,
    ofi,
    predictedTickPressureBps,
    vpin,
    isolationAnomalyScore,
    anomalyType,
    bidTotalDepth,
    askTotalDepth,
    historyToxicity: forest.getHistory(),
  };
}

