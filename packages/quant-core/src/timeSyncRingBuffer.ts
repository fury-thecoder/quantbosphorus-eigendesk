/**
 * Fixed-Size Zero-GC TypedArray Ring Buffer & Cross-Exchange Timestamp Synchronization Engine.
 *
 * Uses each exchange's authoritative Exchange Event Timestamp (E, in ms) rather than local
 * arrival clock to align real-time Binance (Spot / L2 Order Book) and Deribit (Options IV / Ticker)
 * feeds. When one venue lags by ~50ms, O(log N) binary search + linear interpolation aligns
 * both venues to the exact causal watermark E* = min(E_binance, E_deribit).
 */

export type SyncMatchMode = 'EXACT' | 'INTERPOLATED' | 'AS_OF_HOLD' | 'EMPTY';

export interface RingSampleResult<T> {
  matched: boolean;
  mode: SyncMatchMode;
  matchedTimestampE: number;
  interpolationAlpha: number;
  skewMs: number;
  values: Float64Array;
  payloadRef: T | null;
}

export interface ExchangeSyncSnapshot<TBinance = unknown, TDeribit = unknown> {
  alignedTimestampE: number;
  binanceLatestE: number;
  deribitLatestE: number;
  interExchangeLagMs: number; // positive => Deribit lags Binance; negative => Binance lags Deribit
  binanceSyncMode: SyncMatchMode;
  deribitSyncMode: SyncMatchMode;
  binanceMidPrice: number;
  binanceBestBid: number;
  binanceBestAsk: number;
  binanceSpreadBps: number;
  deribitUnderlyingPrice: number;
  deribitAtmIv: number;
  crossVenueBasisBps: number;
  binanceRingFill: number;
  deribitRingFill: number;
  binancePayload: TBinance | null;
  deribitPayload: TDeribit | null;
}

/**
 * Fixed-capacity power-of-two Ring Buffer backed by a single contiguous Float64Array.
 * Slot 0 of every stride is always the Exchange Event Timestamp E (ms).
 */
export class TypedArrayRingBuffer<T = unknown> {
  public readonly capacity: number;
  public readonly stride: number;
  private readonly mask: number;
  private readonly buffer: Float64Array;
  private readonly payloads: Array<T | null>;
  private readonly scratchOut: Float64Array;
  private head = 0; // logical index 0 (oldest element)
  private count = 0;

  constructor(capacityPowerOfTwo = 256, stride = 8) {
    // Ensure power of two >= 8 for bitmask wrap-around
    let cap = 8;
    while (cap < capacityPowerOfTwo) cap <<= 1;
    this.capacity = cap;
    this.mask = cap - 1;
    this.stride = Math.max(2, stride);
    this.buffer = new Float64Array(cap * this.stride);
    this.payloads = new Array<T | null>(cap).fill(null);
    this.scratchOut = new Float64Array(this.stride);
  }

  get size(): number {
    return this.count;
  }

  private physicalIndex(logicalIdx: number): number {
    return (this.head + logicalIdx) & this.mask;
  }

  private timestampAtLogical(logicalIdx: number): number {
    return this.buffer[this.physicalIndex(logicalIdx) * this.stride];
  }

  /**
   * Pushes a new exchange snapshot keyed by authoritative Exchange Event Timestamp E (ms).
   * Handles minor out-of-order network jitter by inserting into sorted tail position.
   */
  push(exchangeTimestampE: number, channels: ArrayLike<number>, payload: T | null = null): void {
    const chLen = Math.min(this.stride - 1, channels.length);

    // If duplicate timestamp at tail, overwrite in place (latest update at same E wins)
    if (this.count > 0) {
      const lastLogical = this.count - 1;
      const lastE = this.timestampAtLogical(lastLogical);
      if (exchangeTimestampE === lastE) {
        const pIdx = this.physicalIndex(lastLogical);
        const base = pIdx * this.stride;
        this.buffer[base] = exchangeTimestampE;
        for (let c = 0; c < chLen; c++) {
          this.buffer[base + 1 + c] = channels[c];
        }
        this.payloads[pIdx] = payload;
        return;
      }

      // Bounded out-of-order insertion (if packet arrives slightly late)
      if (exchangeTimestampE < lastE) {
        if (this.count === this.capacity && exchangeTimestampE < this.timestampAtLogical(0)) {
          return; // Older than entire ring window
        }
        // Append slot first, then bubble backward up to 16 entries
        this.appendRaw(exchangeTimestampE, channels, chLen, payload);
        let cur = this.count - 1;
        let swaps = 0;
        while (cur > 0 && swaps < 16 && this.timestampAtLogical(cur) < this.timestampAtLogical(cur - 1)) {
          this.swapLogical(cur, cur - 1);
          cur--;
          swaps++;
        }
        return;
      }
    }

    this.appendRaw(exchangeTimestampE, channels, chLen, payload);
  }

  private appendRaw(
    exchangeTimestampE: number,
    channels: ArrayLike<number>,
    chLen: number,
    payload: T | null
  ): void {
    let targetPhys: number;
    if (this.count < this.capacity) {
      targetPhys = (this.head + this.count) & this.mask;
      this.count++;
    } else {
      targetPhys = this.head;
      this.head = (this.head + 1) & this.mask;
    }
    const base = targetPhys * this.stride;
    this.buffer[base] = exchangeTimestampE;
    for (let c = 0; c < chLen; c++) {
      this.buffer[base + 1 + c] = channels[c];
    }
    for (let c = chLen + 1; c < this.stride; c++) {
      this.buffer[base + c] = 0;
    }
    this.payloads[targetPhys] = payload;
  }

  private swapLogical(a: number, b: number): void {
    const pa = this.physicalIndex(a);
    const pb = this.physicalIndex(b);
    const ba = pa * this.stride;
    const bb = pb * this.stride;
    for (let k = 0; k < this.stride; k++) {
      const tmp = this.buffer[ba + k];
      this.buffer[ba + k] = this.buffer[bb + k];
      this.buffer[bb + k] = tmp;
    }
    const tmpP = this.payloads[pa];
    this.payloads[pa] = this.payloads[pb];
    this.payloads[pb] = tmpP;
  }

  getLatestTimestampE(): number {
    if (this.count === 0) return 0;
    return this.timestampAtLogical(this.count - 1);
  }

  /** Chronological accessor: exchange timestamp E of the i-th oldest retained snapshot. */
  timestampAtIndex(i: number): number {
    return this.timestampAtLogical(i);
  }

  /** Chronological accessor: channel c (0-based, excluding E) of the i-th oldest retained snapshot. */
  channelAtIndex(i: number, channel: number): number {
    return this.buffer[this.physicalIndex(i) * this.stride + 1 + channel];
  }

  /**
   * O(log N) Binary Search + Linear Timestamp Interpolation across the Float64Array ring.
   * Aligns state to exact target Exchange Timestamp E without heap allocations.
   */
  sampleAtTimestamp(
    targetE: number,
    out?: Float64Array,
    maxInterpolationGapMs = 1500
  ): RingSampleResult<T> {
    const dest = out && out.length >= this.stride ? out : this.scratchOut;
    if (this.count === 0) {
      dest.fill(0);
      return {
        matched: false,
        mode: 'EMPTY',
        matchedTimestampE: 0,
        interpolationAlpha: 0,
        skewMs: 0,
        values: dest,
        payloadRef: null,
      };
    }

    const firstE = this.timestampAtLogical(0);
    const lastE = this.timestampAtLogical(this.count - 1);

    // Target is at or after the newest snapshot -> As-Of Hold last valid state
    if (targetE >= lastE) {
      const pIdx = this.physicalIndex(this.count - 1);
      const base = pIdx * this.stride;
      for (let k = 0; k < this.stride; k++) dest[k] = this.buffer[base + k];
      return {
        matched: true,
        mode: targetE === lastE ? 'EXACT' : 'AS_OF_HOLD',
        matchedTimestampE: lastE,
        interpolationAlpha: 1,
        skewMs: targetE - lastE,
        values: dest,
        payloadRef: this.payloads[pIdx],
      };
    }

    // Target is older than entire ring -> Clamp to oldest retained state
    if (targetE <= firstE) {
      const pIdx = this.physicalIndex(0);
      const base = pIdx * this.stride;
      for (let k = 0; k < this.stride; k++) dest[k] = this.buffer[base + k];
      return {
        matched: true,
        mode: targetE === firstE ? 'EXACT' : 'AS_OF_HOLD',
        matchedTimestampE: firstE,
        interpolationAlpha: 0,
        skewMs: targetE - firstE,
        values: dest,
        payloadRef: this.payloads[pIdx],
      };
    }

    // Binary search for largest lo such that timestamp(lo) <= targetE < timestamp(lo + 1)
    let lo = 0;
    let hi = this.count - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.timestampAtLogical(mid) <= targetE) {
        lo = mid;
      } else {
        hi = mid;
      }
    }

    const eLo = this.timestampAtLogical(lo);
    const eHi = this.timestampAtLogical(hi);
    const pLo = this.physicalIndex(lo);
    const pHi = this.physicalIndex(hi);
    const baseLo = pLo * this.stride;
    const baseHi = pHi * this.stride;

    if (eLo === targetE) {
      for (let k = 0; k < this.stride; k++) dest[k] = this.buffer[baseLo + k];
      return {
        matched: true,
        mode: 'EXACT',
        matchedTimestampE: eLo,
        interpolationAlpha: 0,
        skewMs: 0,
        values: dest,
        payloadRef: this.payloads[pLo],
      };
    }

    const gap = eHi - eLo;
    if (gap <= 0 || gap > maxInterpolationGapMs) {
      // Gap too wide to linearly interpolate safely -> As-Of match last valid state at eLo
      for (let k = 0; k < this.stride; k++) dest[k] = this.buffer[baseLo + k];
      return {
        matched: true,
        mode: 'AS_OF_HOLD',
        matchedTimestampE: eLo,
        interpolationAlpha: 0,
        skewMs: targetE - eLo,
        values: dest,
        payloadRef: this.payloads[pLo],
      };
    }

    const alpha = (targetE - eLo) / gap;
    const oneMinus = 1 - alpha;
    dest[0] = targetE;
    for (let k = 1; k < this.stride; k++) {
      dest[k] = oneMinus * this.buffer[baseLo + k] + alpha * this.buffer[baseHi + k];
    }

    return {
      matched: true,
      mode: 'INTERPOLATED',
      matchedTimestampE: targetE,
      interpolationAlpha: alpha,
      skewMs: 0,
      values: dest,
      payloadRef: alpha >= 0.5 ? this.payloads[pHi] : this.payloads[pLo],
    };
  }
}

/**
 * Multi-Venue Exchange Feed Synchronizer (Binance Spot/LOB ↔ Deribit Options/Ticker).
 * Aligns both venues using authoritative Exchange Event Timestamp E so a 50ms lag on one
 * exchange interpolates the faster venue to the exact matching timestamp E*.
 */
export class ExchangeFeedSynchronizer<TBinance = unknown, TDeribit = unknown> {
  // Stride 7: [E, midPrice, bestBid, bestAsk, bidDepthTop5, askDepthTop5, spreadBps]
  private readonly binanceRing: TypedArrayRingBuffer<TBinance>;
  // Stride 5: [E, underlyingPrice, atmMarkIv, skew25d, termSlope]
  private readonly deribitRing: TypedArrayRingBuffer<TDeribit>;
  private readonly binOut = new Float64Array(7);
  private readonly derOut = new Float64Array(5);

  constructor(ringCapacity = 256) {
    this.binanceRing = new TypedArrayRingBuffer<TBinance>(ringCapacity, 7);
    this.deribitRing = new TypedArrayRingBuffer<TDeribit>(ringCapacity, 5);
  }

  ingestBinanceTick(params: {
    exchangeTimestampE: number;
    midPrice: number;
    bestBid: number;
    bestAsk: number;
    bidDepthTop5: number;
    askDepthTop5: number;
    spreadBps: number;
    payload?: TBinance | null;
  }): void {
    this.binanceRing.push(
      params.exchangeTimestampE,
      [
        params.midPrice,
        params.bestBid,
        params.bestAsk,
        params.bidDepthTop5,
        params.askDepthTop5,
        params.spreadBps,
      ],
      params.payload ?? null
    );
  }

  ingestDeribitTick(params: {
    exchangeTimestampE: number;
    underlyingPrice: number;
    atmMarkIv: number;
    skew25d?: number;
    termSlope?: number;
    payload?: TDeribit | null;
  }): void {
    this.deribitRing.push(
      params.exchangeTimestampE,
      [params.underlyingPrice, params.atmMarkIv, params.skew25d ?? 0, params.termSlope ?? 0],
      params.payload ?? null
    );
  }

  /**
   * Aligns Binance and Deribit at targetTimestampE (defaults to causal watermark min(E_B, E_D)
   * when both venues have data within 5s, so a ~50ms lagging feed aligns against exact historical state).
   */
  getAlignedSnapshot(targetTimestampE?: number): ExchangeSyncSnapshot<TBinance, TDeribit> {
    const binE = this.binanceRing.getLatestTimestampE();
    const derE = this.deribitRing.getLatestTimestampE();
    const interExchangeLagMs = binE > 0 && derE > 0 ? binE - derE : 0;

    let alignedE: number;
    if (typeof targetTimestampE === 'number' && targetTimestampE > 0) {
      alignedE = targetTimestampE;
    } else if (binE > 0 && derE > 0) {
      // Use exact causal watermark min(E_binance, E_deribit) when venues are within 5000ms
      alignedE = Math.abs(binE - derE) <= 5000 ? Math.min(binE, derE) : Math.max(binE, derE);
    } else {
      alignedE = Math.max(binE, derE);
    }

    const binSample = this.binanceRing.sampleAtTimestamp(alignedE, this.binOut);
    const derSample = this.deribitRing.sampleAtTimestamp(alignedE, this.derOut);

    const binMid = binSample.values[1];
    const derUnderlying = derSample.values[1];
    const crossVenueBasisBps =
      binMid > 0 && derUnderlying > 0 ? ((derUnderlying - binMid) / binMid) * 10000 : 0;

    return {
      alignedTimestampE: alignedE,
      binanceLatestE: binE,
      deribitLatestE: derE,
      interExchangeLagMs,
      binanceSyncMode: binSample.mode,
      deribitSyncMode: derSample.mode,
      binanceMidPrice: binMid,
      binanceBestBid: binSample.values[2],
      binanceBestAsk: binSample.values[3],
      binanceSpreadBps: binSample.values[6],
      deribitUnderlyingPrice: derUnderlying,
      deribitAtmIv: derSample.values[2],
      crossVenueBasisBps,
      binanceRingFill: this.binanceRing.size,
      deribitRingFill: this.deribitRing.size,
      binancePayload: binSample.payloadRef,
      deribitPayload: derSample.payloadRef,
    };
  }
}

