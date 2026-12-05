/**
 * Real-time Liquidation & Funding-Rate Heatmap Engine.
 *
 * Ingests Binance Futures open interest, funding rate and liquidation (forceOrder) events together
 * with Binance Spot order-book depth, and maintains a time x price matrix of
 *   - estimated leveraged liquidation clusters (long vs short),
 *   - spot bid / ask liquidity walls,
 *   - realized liquidations,
 * plus a list of stop-hunt setups where a large liquidation cluster sits behind thin spot liquidity.
 *
 * Liquidation cluster model (incremental, O(#tiers) per open-interest update):
 *   new OI opened at price e with leverage L  =>
 *     long  liquidation price  e * (1 - 1/L + mmr)
 *     short liquidation price  e * (1 + 1/L - mmr)
 *   Funding sign tilts side weights (crowded side carries more, and higher-leverage, positions).
 *   Price sweeping through a cluster consumes it (the positions are liquidated).
 */

export interface FuturesMarketState {
  exchangeTimestampE: number;
  markPrice: number;
  indexPrice: number;
  fundingRate: number; // per 8h funding interval (e.g. 0.0001 = 0.01%)
  nextFundingTimeMs: number;
  openInterestContracts: number; // base-asset units
  openInterestNotionalUsd: number;
}

export interface LiquidationEvent {
  exchangeTimestampE: number;
  symbol: string;
  side: 'LONG_LIQ' | 'SHORT_LIQ';
  price: number;
  quantity: number;
  notionalUsd: number;
}

export interface SpotDepthLevel {
  price: number;
  size: number;
}

export interface HuntSetup {
  type: 'LONG_LIQUIDATION_SWEEP' | 'SHORT_LIQUIDATION_SWEEP';
  direction: 'DOWN' | 'UP';
  level: number;
  distancePct: number;
  clusterNotionalUsd: number;
  pathDepthUsd: number; // spot liquidity the sweep must absorb to reach the cluster
  adjacentWallUsd: number; // spot wall right behind the cluster (reversal / absorption)
  absorbingWall: boolean;
  score: number; // 0..1
}

export interface FundingOiImbalance {
  fundingRate: number;
  annualizedFundingPct: number;
  fundingImbalanceScore: number; // tanh-scaled in [-1, 1] (+ => longs paying shorts / long-crowded)
  openInterestUsd: number;
  oiDeltaPct: number; // vs ~30s ago
  crowdedSide: 'LONGS_CROWDED' | 'SHORTS_CROWDED' | 'BALANCED';
}

export interface LiquidationHeatmapFrame {
  timestampE: number;
  spotPrice: number;
  priceBins: number;
  timeColumns: number;
  filledColumns: number;
  priceMin: number;
  priceMax: number;
  binWidth: number;
  priceCenters: Float32Array; // length priceBins
  // Row-major [time][price], oldest column first, values normalised to 0..1 (ready for Canvas/WebGL textures)
  liquidationLong: Float32Array;
  liquidationShort: Float32Array;
  spotBid: Float32Array;
  spotAsk: Float32Array;
  realized: Float32Array;
  latestHuntScore: Float32Array; // length priceBins
  maxLiquidationUsd: number;
  maxSpotDepthUsd: number;
  setups: HuntSetup[];
  funding: FundingOiImbalance;
  wallClusterCorrelation: number; // Pearson corr(spot depth, liquidation cluster) across covered bins
  bookCoveragePct: number;
  estimatedLongLiquidationUsd: number;
  estimatedShortLiquidationUsd: number;
  recentSweptUsd: number;
}

export interface LiquidationHeatmapConfig {
  priceBins: number;
  timeColumns: number;
  halfRangePct: number;
  columnIntervalMs: number;
  maintenanceMarginRate: number;
  leverageTiers: number[];
  leverageWeights: number[];
  minClusterNotionalUsd: number;
}

export const DEFAULT_HEATMAP_CONFIG: LiquidationHeatmapConfig = {
  priceBins: 100,
  timeColumns: 80,
  halfRangePct: 0.05,
  columnIntervalMs: 1000,
  maintenanceMarginRate: 0.005,
  leverageTiers: [5, 10, 20, 25, 50, 100],
  leverageWeights: [0.08, 0.16, 0.24, 0.22, 0.18, 0.12],
  minClusterNotionalUsd: 2e6,
};

function smooth3(src: Float64Array): Float64Array {
  const out = new Float64Array(src.length);
  for (let i = 0; i < src.length; i++) {
    out[i] = 0.25 * (src[i - 1] || 0) + 0.5 * src[i] + 0.25 * (src[i + 1] || 0);
  }
  return out;
}

export class LiquidationHeatmapEngine {
  private readonly cfg: LiquidationHeatmapConfig;
  readonly priceBins: number;
  readonly timeColumns: number;

  private initialized = false;
  private anchor = 0;
  private lo = 0;
  private binWidth = 0;

  private longLiq: Float64Array;
  private shortLiq: Float64Array;
  private realized: Float64Array;
  private spotBid: Float64Array;
  private spotAsk: Float64Array;

  private readonly histLong: Float32Array;
  private readonly histShort: Float32Array;
  private readonly histBid: Float32Array;
  private readonly histAsk: Float32Array;
  private readonly histReal: Float32Array;
  private writeCol = -1;
  private filledCols = 0;
  private lastColE = 0;

  private lastPrice = 0;
  private lastOiUsd = 0;
  private fundingRate = 0;
  private recentSwept = 0;
  private bookLoPrice = 0;
  private bookHiPrice = 0;
  private readonly oiHistE: number[] = [];
  private readonly oiHistV: number[] = [];

  constructor(config: Partial<LiquidationHeatmapConfig> = {}) {
    this.cfg = { ...DEFAULT_HEATMAP_CONFIG, ...config };
    this.priceBins = this.cfg.priceBins;
    this.timeColumns = this.cfg.timeColumns;
    const b = this.priceBins;
    this.longLiq = new Float64Array(b);
    this.shortLiq = new Float64Array(b);
    this.realized = new Float64Array(b);
    this.spotBid = new Float64Array(b);
    this.spotAsk = new Float64Array(b);
    const cells = b * this.timeColumns;
    this.histLong = new Float32Array(cells);
    this.histShort = new Float32Array(cells);
    this.histBid = new Float32Array(cells);
    this.histAsk = new Float32Array(cells);
    this.histReal = new Float32Array(cells);
  }

  private init(price: number): void {
    this.initialized = true;
    this.anchor = price;
    this.lo = price * (1 - this.cfg.halfRangePct);
    this.binWidth = (price * 2 * this.cfg.halfRangePct) / this.priceBins;
    this.lastPrice = price;
  }

  private binOf(price: number): number {
    return Math.floor((price - this.lo) / this.binWidth);
  }

  private centerOf(bin: number): number {
    return this.lo + (bin + 0.5) * this.binWidth;
  }

  private crowd(): number {
    return Math.tanh(this.fundingRate / 0.0004);
  }

  private tierWeights(long: boolean): number[] {
    const { leverageWeights } = this.cfg;
    const T = leverageWeights.length;
    const c = this.crowd() * (long ? 1 : -1);
    const w = leverageWeights.map((x, i) => x * Math.max(0.1, 1 + 0.6 * c * ((i / Math.max(1, T - 1)) * 2 - 1)));
    const s = w.reduce((a, b) => a + b, 0) || 1;
    return w.map((x) => x / s);
  }

  /** Map `notional` of newly opened interest at `entry` into liquidation-price bins. */
  private addEntryMass(long: boolean, entry: number, notional: number): void {
    if (notional <= 0) return;
    const weights = this.tierWeights(long);
    const mmr = this.cfg.maintenanceMarginRate;
    const arr = long ? this.longLiq : this.shortLiq;
    for (let t = 0; t < this.cfg.leverageTiers.length; t++) {
      const L = this.cfg.leverageTiers[t];
      const liqPx = long ? entry * (1 - 1 / L + mmr) : entry * (1 + 1 / L - mmr);
      const b = this.binOf(liqPx);
      const m = notional * weights[t];
      if (b - 1 >= 0 && b - 1 < this.priceBins) arr[b - 1] += 0.25 * m;
      if (b >= 0 && b < this.priceBins) arr[b] += 0.5 * m;
      if (b + 1 >= 0 && b + 1 < this.priceBins) arr[b + 1] += 0.25 * m;
    }
  }

  private seedFromOpenInterest(price: number, oiUsd: number): void {
    // Spread historical entries around recent consolidation (gaussian, sigma 0.55%) so leverage tiers form crisp clusters.
    const crowd = this.crowd();
    const step = 0.0015;
    const sigma = 0.0055;
    let norm = 0;
    const ws: number[] = [];
    const xs: number[] = [];
    for (let x = -0.018; x <= 0.018 + 1e-9; x += step) {
      const w = Math.exp(-0.5 * (x / sigma) * (x / sigma));
      xs.push(x);
      ws.push(w);
      norm += w;
    }
    for (let i = 0; i < xs.length; i++) {
      const e = price * (1 + xs[i]);
      const share = ws[i] / norm;
      this.addEntryMass(true, e, oiUsd * share * (1 + 0.4 * crowd));
      this.addEntryMass(false, e, oiUsd * share * (1 - 0.4 * crowd));
    }
    // Entries above spot can no longer have long liquidations above spot (already swept) - clear invalid mass.
    const sb = this.binOf(price);
    for (let b = 0; b < this.priceBins; b++) {
      if (b >= sb) this.longLiq[b] = 0;
      if (b <= sb) this.shortLiq[b] = 0;
    }
  }

  private recenterIfNeeded(price: number): void {
    const shiftBins = Math.round((price - this.anchor) / this.binWidth);
    if (Math.abs(price - this.anchor) <= 0.6 * this.cfg.halfRangePct * this.anchor || shiftBins === 0) return;
    const move = <T extends Float64Array | Float32Array>(arr: T, base: number): void => {
      const n = this.priceBins;
      const tmp = new Float64Array(n);
      for (let b = 0; b < n; b++) {
        const src = b + shiftBins;
        tmp[b] = src >= 0 && src < n ? arr[base + src] : 0;
      }
      for (let b = 0; b < n; b++) arr[base + b] = tmp[b];
    };
    move(this.longLiq, 0);
    move(this.shortLiq, 0);
    move(this.realized, 0);
    move(this.spotBid, 0);
    move(this.spotAsk, 0);
    for (let c = 0; c < this.timeColumns; c++) {
      const base = c * this.priceBins;
      move(this.histLong, base);
      move(this.histShort, base);
      move(this.histBid, base);
      move(this.histAsk, base);
      move(this.histReal, base);
    }
    this.anchor += shiftBins * this.binWidth;
    this.lo += shiftBins * this.binWidth;
  }

  /** Update last traded / mark price: positions whose liquidation price was crossed are consumed. */
  updatePrice(price: number): void {
    if (!(price > 0)) return;
    if (!this.initialized) this.init(price);
    if (this.lastPrice > 0 && price !== this.lastPrice) {
      const a = this.binOf(Math.min(price, this.lastPrice));
      const b = this.binOf(Math.max(price, this.lastPrice));
      const from = Math.max(0, a);
      const to = Math.min(this.priceBins - 1, b);
      if (price < this.lastPrice) {
        for (let k = from; k <= to; k++) {
          this.recentSwept += this.longLiq[k];
          this.longLiq[k] = 0;
        }
      } else {
        for (let k = from; k <= to; k++) {
          this.recentSwept += this.shortLiq[k];
          this.shortLiq[k] = 0;
        }
      }
    }
    this.lastPrice = price;
    this.recenterIfNeeded(price);
  }

  ingestFuturesState(s: FuturesMarketState): void {
    if (!(s.markPrice > 0)) return;
    if (!this.initialized) this.init(s.markPrice);
    this.fundingRate = s.fundingRate;
    this.updatePrice(s.markPrice);
    const oi = s.openInterestNotionalUsd;
    if (oi > 0) {
      if (this.lastOiUsd <= 0) {
        this.seedFromOpenInterest(s.markPrice, oi);
      } else {
        const delta = oi - this.lastOiUsd;
        if (delta > 0) {
          const crowd = this.crowd();
          this.addEntryMass(true, s.markPrice, delta * (1 + 0.4 * crowd));
          this.addEntryMass(false, s.markPrice, delta * (1 - 0.4 * crowd));
        } else if (delta < 0) {
          const scale = Math.max(0.5, oi / this.lastOiUsd);
          for (let b = 0; b < this.priceBins; b++) {
            this.longLiq[b] *= scale;
            this.shortLiq[b] *= scale;
          }
        }
      }
      this.lastOiUsd = oi;
      this.oiHistE.push(s.exchangeTimestampE);
      this.oiHistV.push(oi);
      if (this.oiHistE.length > 90) {
        this.oiHistE.shift();
        this.oiHistV.shift();
      }
    }
    if (this.filledCols === 0 || s.exchangeTimestampE - this.lastColE >= this.cfg.columnIntervalMs) {
      this.pushColumn(s.exchangeTimestampE);
    }
  }

  private syncActiveColumn(): void {
    if (this.writeCol < 0) return;
    const base = this.writeCol * this.priceBins;
    for (let b = 0; b < this.priceBins; b++) {
      this.histLong[base + b] = this.longLiq[b];
      this.histShort[base + b] = this.shortLiq[b];
      this.histBid[base + b] = this.spotBid[b];
      this.histAsk[base + b] = this.spotAsk[b];
      this.histReal[base + b] = this.realized[b];
    }
  }

  ingestLiquidation(ev: LiquidationEvent): void {
    if (!this.initialized) return;
    this.updatePrice(ev.price);
    const b = this.binOf(ev.price);
    if (b < 0 || b >= this.priceBins) return;
    this.realized[b] += ev.notionalUsd;
    const arr = ev.side === 'LONG_LIQ' ? this.longLiq : this.shortLiq;
    let remaining = ev.notionalUsd;
    for (const k of [b, b - 1, b + 1]) {
      if (k < 0 || k >= this.priceBins || remaining <= 0) continue;
      const take = Math.min(arr[k], remaining);
      arr[k] -= take;
      remaining -= take;
    }
    this.syncActiveColumn();
  }

  /** Replace spot depth with the latest (deep) snapshot; sizes are base-asset units. */
  ingestSpotBook(bids: SpotDepthLevel[], asks: SpotDepthLevel[]): void {
    if (!this.initialized) return;
    this.spotBid.fill(0);
    this.spotAsk.fill(0);
    let lo = Infinity;
    let hi = -Infinity;
    for (const l of bids) {
      const b = this.binOf(l.price);
      if (b >= 0 && b < this.priceBins) this.spotBid[b] += l.price * l.size;
      if (l.price < lo) lo = l.price;
    }
    for (const l of asks) {
      const b = this.binOf(l.price);
      if (b >= 0 && b < this.priceBins) this.spotAsk[b] += l.price * l.size;
      if (l.price > hi) hi = l.price;
    }
    this.bookLoPrice = Number.isFinite(lo) ? lo : 0;
    this.bookHiPrice = Number.isFinite(hi) ? hi : 0;
    this.syncActiveColumn();
  }

  private pushColumn(nowE: number): void {
    this.writeCol = (this.writeCol + 1) % this.timeColumns;
    const base = this.writeCol * this.priceBins;
    for (let b = 0; b < this.priceBins; b++) {
      this.histLong[base + b] = this.longLiq[b];
      this.histShort[base + b] = this.shortLiq[b];
      this.histBid[base + b] = this.spotBid[b];
      this.histAsk[base + b] = this.spotAsk[b];
      this.histReal[base + b] = this.realized[b];
      this.realized[b] *= 0.9;
    }
    this.recentSwept *= 0.97;
    this.filledCols = Math.min(this.timeColumns, this.filledCols + 1);
    this.lastColE = nowE;
  }

  private computeSetups(spot: number): { setups: HuntSetup[]; correlation: number; coverage: number } {
    const n = this.priceBins;
    const spotBin = this.binOf(spot);
    const longS = smooth3(this.longLiq);
    const shortS = smooth3(this.shortLiq);

    const covered = (b: number): boolean => {
      const p = this.centerOf(b);
      return this.bookLoPrice > 0 && p >= this.bookLoPrice && p <= this.bookHiPrice;
    };
    const depths: number[] = [];
    for (let b = 0; b < n; b++) {
      if (covered(b)) depths.push(this.spotBid[b] + this.spotAsk[b]);
    }
    const sorted = [...depths].sort((a, c) => a - c);
    const median = sorted.length > 0 ? sorted[Math.floor(sorted.length / 2)] : 0;
    const fallback = Math.max(1e5, 0.6 * median);
    const depthBid = (b: number): number => (covered(b) ? this.spotBid[b] : fallback);
    const depthAsk = (b: number): number => (covered(b) ? this.spotAsk[b] : fallback);

    const nzMean = (arr: Float64Array): number => {
      let s = 0;
      let c = 0;
      for (let i = 0; i < arr.length; i++) {
        if (arr[i] > 0) {
          s += arr[i];
          c++;
        }
      }
      return c > 0 ? s / c : 0;
    };
    const thrLong = Math.max(this.cfg.minClusterNotionalUsd, 1.02 * nzMean(longS));
    const thrShort = Math.max(this.cfg.minClusterNotionalUsd, 1.02 * nzMean(shortS));

    const setups: HuntSetup[] = [];
    const evalCluster = (b: number, long: boolean): void => {
      const cluster = long ? longS[b] : shortS[b];
      const price = this.centerOf(b);
      const distPct = Math.abs(price - spot) / spot;
      let path = 0;
      if (long) {
        for (let k = b; k <= spotBin; k++) path += depthBid(k);
      } else {
        for (let k = spotBin; k <= b; k++) path += depthAsk(k);
      }
      let wall = 0;
      for (let d = 0; d <= 3; d++) {
        const k = long ? b - d : b + d;
        if (k >= 0 && k < n && covered(k)) wall = Math.max(wall, long ? this.spotBid[k] : this.spotAsk[k]);
      }
      const wallRatio = wall / Math.max(1e5, median);
      const raw = Math.log1p(cluster / (path + 2e5)) * Math.exp(-distPct / 0.015);
      const boost = 1 + 0.3 * Math.min(3, Math.max(0, wallRatio - 1));
      const score = Math.tanh((raw * boost) / 1.2);
      if (score >= 0.12) {
        setups.push({
          type: long ? 'LONG_LIQUIDATION_SWEEP' : 'SHORT_LIQUIDATION_SWEEP',
          direction: long ? 'DOWN' : 'UP',
          level: price,
          distancePct: distPct * 100,
          clusterNotionalUsd: cluster,
          pathDepthUsd: path,
          adjacentWallUsd: wall,
          absorbingWall: wallRatio >= 3,
          score,
        });
      }
    };
    let foundLong = false;
    let bestLongBin = -1;
    let bestLongVal = 0;
    for (let b = 0; b < Math.min(spotBin, n); b++) {
      if (longS[b] > bestLongVal) {
        bestLongVal = longS[b];
        bestLongBin = b;
      }
      if (longS[b] >= thrLong && longS[b] >= (longS[b - 1] || 0) && longS[b] >= (longS[b + 1] || 0)) {
        evalCluster(b, true);
        foundLong = true;
      }
    }
    if (!foundLong && bestLongBin >= 0 && bestLongVal >= this.cfg.minClusterNotionalUsd) {
      evalCluster(bestLongBin, true);
    }

    let foundShort = false;
    let bestShortBin = -1;
    let bestShortVal = 0;
    for (let b = Math.max(0, spotBin + 1); b < n; b++) {
      if (shortS[b] > bestShortVal) {
        bestShortVal = shortS[b];
        bestShortBin = b;
      }
      if (shortS[b] >= thrShort && shortS[b] >= (shortS[b - 1] || 0) && shortS[b] >= (shortS[b + 1] || 0)) {
        evalCluster(b, false);
        foundShort = true;
      }
    }
    if (!foundShort && bestShortBin >= 0 && bestShortVal >= this.cfg.minClusterNotionalUsd) {
      evalCluster(bestShortBin, false);
    }
    setups.sort((a, c) => c.score - a.score);

    // Pearson correlation between spot liquidity and estimated liquidation mass over covered bins.
    const xs: number[] = [];
    const ys: number[] = [];
    for (let b = 0; b < n; b++) {
      if (covered(b)) {
        xs.push(this.spotBid[b] + this.spotAsk[b]);
        ys.push(longS[b] + shortS[b]);
      }
    }
    let corr = 0;
    if (xs.length >= 8) {
      const mx = xs.reduce((a, c) => a + c, 0) / xs.length;
      const my = ys.reduce((a, c) => a + c, 0) / ys.length;
      let sxy = 0;
      let sxx = 0;
      let syy = 0;
      for (let i = 0; i < xs.length; i++) {
        sxy += (xs[i] - mx) * (ys[i] - my);
        sxx += (xs[i] - mx) ** 2;
        syy += (ys[i] - my) ** 2;
      }
      corr = sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : 0;
    }
    const coverage = this.bookHiPrice > 0 ? ((this.bookHiPrice - this.bookLoPrice) / spot) * 100 : 0;
    return { setups: setups.slice(0, 6), correlation: corr, coverage };
  }

  snapshot(nowE: number, spotPrice?: number): LiquidationHeatmapFrame {
    const spot = spotPrice && spotPrice > 0 ? spotPrice : this.lastPrice;
    if (this.initialized && (this.filledCols === 0 || nowE - this.lastColE >= this.cfg.columnIntervalMs)) {
      this.pushColumn(nowE);
    }
    const n = this.priceBins;
    const C = this.timeColumns;
    const cells = n * C;
    const outLong = new Float32Array(cells);
    const outShort = new Float32Array(cells);
    const outBid = new Float32Array(cells);
    const outAsk = new Float32Array(cells);
    const outReal = new Float32Array(cells);

    let maxLiq = 1;
    let maxDepth = 1;
    let maxReal = 1;
    for (let i = 0; i < cells; i++) {
      if (this.histLong[i] > maxLiq) maxLiq = this.histLong[i];
      if (this.histShort[i] > maxLiq) maxLiq = this.histShort[i];
      if (this.histBid[i] > maxDepth) maxDepth = this.histBid[i];
      if (this.histAsk[i] > maxDepth) maxDepth = this.histAsk[i];
      if (this.histReal[i] > maxReal) maxReal = this.histReal[i];
    }
    for (let c = 0; c < C; c++) {
      const src = this.filledCols >= C ? (this.writeCol + 1 + c) % C : c;
      const live = this.filledCols >= C || c < this.filledCols;
      if (!live) continue;
      const sBase = src * n;
      const dBase = c * n;
      for (let b = 0; b < n; b++) {
        outLong[dBase + b] = Math.min(1, this.histLong[sBase + b] / maxLiq);
        outShort[dBase + b] = Math.min(1, this.histShort[sBase + b] / maxLiq);
        outBid[dBase + b] = Math.min(1, this.histBid[sBase + b] / maxDepth);
        outAsk[dBase + b] = Math.min(1, this.histAsk[sBase + b] / maxDepth);
        outReal[dBase + b] = Math.min(1, this.histReal[sBase + b] / maxReal);
      }
    }

    const { setups, correlation, coverage } = this.initialized
      ? this.computeSetups(spot)
      : { setups: [] as HuntSetup[], correlation: 0, coverage: 0 };

    const huntScore = new Float32Array(n);
    for (const s of setups) {
      const b = this.binOf(s.level);
      if (b >= 0 && b < n) huntScore[b] = Math.max(huntScore[b], s.score);
    }

    const priceCenters = new Float32Array(n);
    for (let b = 0; b < n; b++) priceCenters[b] = this.initialized ? this.centerOf(b) : 0;

    // Funding / open-interest imbalance.
    let oiDelta = 0;
    if (this.oiHistE.length > 1) {
      const lastE = this.oiHistE[this.oiHistE.length - 1];
      let refV = this.oiHistV[0];
      for (let i = this.oiHistE.length - 1; i >= 0; i--) {
        if (lastE - this.oiHistE[i] >= 30000) {
          refV = this.oiHistV[i];
          break;
        }
      }
      oiDelta = refV > 0 ? ((this.oiHistV[this.oiHistV.length - 1] - refV) / refV) * 100 : 0;
    }
    const crowd = this.crowd();
    let longTotal = 0;
    let shortTotal = 0;
    for (let b = 0; b < n; b++) {
      longTotal += this.longLiq[b];
      shortTotal += this.shortLiq[b];
    }

    return {
      timestampE: nowE,
      spotPrice: spot,
      priceBins: n,
      timeColumns: C,
      filledColumns: this.filledCols,
      priceMin: this.lo,
      priceMax: this.lo + n * this.binWidth,
      binWidth: this.binWidth,
      priceCenters,
      liquidationLong: outLong,
      liquidationShort: outShort,
      spotBid: outBid,
      spotAsk: outAsk,
      realized: outReal,
      latestHuntScore: huntScore,
      maxLiquidationUsd: maxLiq,
      maxSpotDepthUsd: maxDepth,
      setups,
      funding: {
        fundingRate: this.fundingRate,
        annualizedFundingPct: this.fundingRate * 3 * 365 * 100,
        fundingImbalanceScore: crowd,
        openInterestUsd: this.lastOiUsd,
        oiDeltaPct: oiDelta,
        crowdedSide: crowd > 0.25 ? 'LONGS_CROWDED' : crowd < -0.25 ? 'SHORTS_CROWDED' : 'BALANCED',
      },
      wallClusterCorrelation: correlation,
      bookCoveragePct: coverage,
      estimatedLongLiquidationUsd: longTotal,
      estimatedShortLiquidationUsd: shortTotal,
      recentSweptUsd: this.recentSwept,
    };
  }
}
