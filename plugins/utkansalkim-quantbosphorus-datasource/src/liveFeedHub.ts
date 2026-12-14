import {
  BinaryProtocolMetrics,
  BinaryProtocolStatsTracker,
  decodeBinanceSbeFrame,
  decodeQuantMsgpack,
  EigenDeskTelemetryWorkerBridge,
  encodeBinanceSbeDepthFrame,
  encodeBinanceSbeTradesFrame,
  encodeQuantMsgpack,
  ExchangeFeedSynchronizer,
  ExchangeSyncSnapshot,
  FeedConnectionStatus,
  FuturesMarketState,
  getWhaleAlertConfig,
  ingestCandidateWhaleTrade,
  isBinanceSbeBuffer,
  LiquidationEvent,
  LockFreeTelemetrySnapshot,
  OptionContractQuote,
  OrderBookLevel,
  OrderBookSnapshot,
  parseDeribitOption,
  SharedMarketMemoryViews,
  TradePrint,
} from '@quantbosphorus/quant-core';

interface LiveMarketState {
  relayConnected: boolean;
  binanceConnected: boolean;
  futuresConnected: boolean;
  deribitConnected: boolean;
  lastBinanceMessageAt: number;
  lastFuturesMessageAt: number;
  lastDeribitMessageAt: number;
  spotPrices: Record<string, number>;
  orderBook: OrderBookSnapshot | null;
  recentTrades: TradePrint[];
  deribitIvMatrix: number[][] | null;
  deribitOptions: OptionContractQuote[];
  futuresState: FuturesMarketState | null;
  eventSeq: number;
  spotTradeEvents: Array<{ seq: number; E: number; price: number; size: number; side: 'BUY' | 'SELL' }>;
  futuresTradeEvents: Array<{ seq: number; E: number; price: number; size: number; side: 'BUY' | 'SELL' }>;
  deribitTickEvents: Array<{ seq: number; E: number; price: number; size: number }>;
  liquidationEvents: Array<{ seq: number; event: LiquidationEvent }>;
}

const MONEYNESS_TARGETS = [0.8, 0.88, 0.94, 1.0, 1.06, 1.12, 1.22];
const MATURITY_DAYS_TARGETS = [7, 30, 90, 180, 365];

const MONTH_MAP: Record<string, number> = {
  JAN: 0, FEB: 1, MAR: 2, APR: 3, MAY: 4, JUN: 5,
  JUL: 6, AUG: 7, SEP: 8, OCT: 9, NOV: 10, DEC: 11,
};

function parseDeribitExpiryMs(dateToken: string): number | null {
  const m = /^(\d{1,2})([A-Z]{3})(\d{2})$/.exec(dateToken);
  if (!m) return null;
  const day = parseInt(m[1], 10);
  const month = MONTH_MAP[m[2]];
  const year = 2000 + parseInt(m[3], 10);
  if (month === undefined) return null;
  return Date.UTC(year, month, day, 8, 0, 0);
}

/**
 * Binary-First WebSocket Ingestion Hub:
 *   1. Connects to local Binary SBE + @msgpack/msgpack Relay (ws://127.0.0.1:3099) with
 *      ws.binaryType = 'arraybuffer' for zero-copy DataView SBE & MessagePack decoding.
 *   2. Seamlessly falls back to direct Binance/Deribit WebSockets if relay is absent,
 *      routing ticks through the same SBE DataView & MessagePack binary pipeline.
 *   3. Aligns Binance and Deribit feeds using authoritative Exchange Event Timestamp (E)
 *      inside a TypedArray Ring Buffer (ExchangeFeedSynchronizer).
 */
export class LivePublicFeedHub {
  private relayWs: WebSocket | null = null;
  private binanceWs: WebSocket | null = null;
  private futuresWs: WebSocket | null = null;
  private deribitWs: WebSocket | null = null;
  private deribitPollTimer: ReturnType<typeof setInterval> | null = null;
  private futuresOiTimer: ReturnType<typeof setInterval> | null = null;
  private latestDirectFuturesOi = 0;
  private activeSymbol = 'btcusdt';
  private refCount = 0;

  public readonly binaryStats = new BinaryProtocolStatsTracker();
  public readonly synchronizer = new ExchangeFeedSynchronizer<OrderBookSnapshot, number[][]>(256);
  public readonly telemetryWorker = new EigenDeskTelemetryWorkerBridge({ connectLiveSockets: false });

  public state: LiveMarketState = {
    relayConnected: false,
    binanceConnected: false,
    futuresConnected: false,
    deribitConnected: false,
    lastBinanceMessageAt: 0,
    lastFuturesMessageAt: 0,
    lastDeribitMessageAt: 0,
    spotPrices: {},
    orderBook: null,
    recentTrades: [],
    deribitIvMatrix: null,
    deribitOptions: [],
    futuresState: null,
    eventSeq: 0,
    spotTradeEvents: [],
    futuresTradeEvents: [],
    deribitTickEvents: [],
    liquidationEvents: [],
  };

  private estimateBookSideDepthUsd(side: 'BUY' | 'SELL'): number | undefined {
    const ob = this.state.orderBook;
    if (!ob) return undefined;
    const levels = side === 'BUY' ? ob.asks : ob.bids;
    let total = 0;
    for (const lv of levels) total += lv.price * lv.size;
    return total > 0 ? total : undefined;
  }

  private pushSpotTradeEvent(E: number, price: number, size: number, side: 'BUY' | 'SELL'): void {
    this.state.eventSeq++;
    this.state.spotTradeEvents.push({ seq: this.state.eventSeq, E, price, size, side });
    if (this.state.spotTradeEvents.length > 256) this.state.spotTradeEvents.shift();
    if (price * size >= getWhaleAlertConfig().minNotionalUsd) {
      ingestCandidateWhaleTrade({
        symbol: this.activeSymbol.toUpperCase(),
        side,
        price,
        size,
        timestamp: E,
        venue: 'Binance Spot',
        bookSideDepthUsd: this.estimateBookSideDepthUsd(side),
      });
    }
  }

  private pushFuturesTradeEvent(E: number, price: number, size: number, side: 'BUY' | 'SELL'): void {
    this.state.eventSeq++;
    this.state.futuresTradeEvents.push({ seq: this.state.eventSeq, E, price, size, side });
    if (this.state.futuresTradeEvents.length > 256) this.state.futuresTradeEvents.shift();
    if (price * size >= getWhaleAlertConfig().minNotionalUsd) {
      ingestCandidateWhaleTrade({
        symbol: this.activeSymbol.toUpperCase(),
        side,
        price,
        size,
        timestamp: E,
        venue: 'Binance Futures',
        bookSideDepthUsd: this.estimateBookSideDepthUsd(side),
      });
    }
  }

  private pushDeribitTickEvent(E: number, price: number, size = 1): void {
    this.state.eventSeq++;
    this.state.deribitTickEvents.push({ seq: this.state.eventSeq, E, price, size });
    if (this.state.deribitTickEvents.length > 256) this.state.deribitTickEvents.shift();
  }

  private pushLiquidationEvent(event: LiquidationEvent): void {
    this.state.eventSeq++;
    this.state.liquidationEvents.push({ seq: this.state.eventSeq, event });
    if (this.state.liquidationEvents.length > 256) this.state.liquidationEvents.shift();
    if (event.notionalUsd >= getWhaleAlertConfig().minNotionalUsd) {
      const side: 'BUY' | 'SELL' = event.side === 'SHORT_LIQ' ? 'BUY' : 'SELL';
      ingestCandidateWhaleTrade({
        symbol: event.symbol,
        side,
        price: event.price,
        size: event.quantity,
        timestamp: event.exchangeTimestampE,
        venue: `Binance Futures ${event.side === 'SHORT_LIQ' ? 'Short Liq' : 'Long Liq'}`,
        bookSideDepthUsd: this.estimateBookSideDepthUsd(side),
      });
    }
  }

  acquire(symbol: string, binanceBaseUrl?: string, deribitUrl?: string): () => void {
    const cleanSym = (symbol || 'BTCUSDT').toLowerCase().replace(/[^a-z0-9]/g, '');
    const pair = cleanSym.endsWith('usdt') ? cleanSym : `${cleanSym}usdt`;
    this.refCount++;

    if (typeof WebSocket !== 'undefined') {
      if (!this.relayWs && !binanceBaseUrl) {
        this.connectBinaryRelay(pair, binanceBaseUrl, deribitUrl);
      } else if (!this.binanceWs || this.activeSymbol !== pair) {
        this.activeSymbol = pair;
        this.connectBinance(pair, binanceBaseUrl);
        this.connectBinanceFutures(pair);
        if (!this.deribitWs) {
          this.connectDeribit(pair.startsWith('eth') ? 'ETH' : 'BTC', deribitUrl);
        }
      }
    }

    return () => {
      this.refCount = Math.max(0, this.refCount - 1);
      if (this.refCount === 0) {
        this.closeAll();
      }
    };
  }

  getStatus(): FeedConnectionStatus {
    const now = Date.now();
    const binFresh =
      (this.state.binanceConnected || this.state.relayConnected) &&
      now - this.state.lastBinanceMessageAt < 12000;
    const derFresh =
      (this.state.deribitConnected || this.state.relayConnected) &&
      now - this.state.lastDeribitMessageAt < 45000;
    if (binFresh && derFresh) {
      return 'LIVE_BINANCE_DERIBIT_WS';
    }
    if (binFresh) {
      return 'LIVE_BINANCE_WS_SIM_OPTIONS';
    }
    return 'DETERMINISTIC_QUANT_SIMULATOR';
  }

  getBinaryMetrics(): BinaryProtocolMetrics {
    return this.binaryStats.getMetrics();
  }

  getAlignedSyncSnapshot(): ExchangeSyncSnapshot<OrderBookSnapshot, number[][]> {
    return this.synchronizer.getAlignedSnapshot();
  }

  getSharedMemoryTelemetry(): LockFreeTelemetrySnapshot {
    return this.telemetryWorker.readTelemetryLockFree();
  }

  getSharedMemoryViews(): SharedMarketMemoryViews {
    return this.telemetryWorker.getMemoryViews();
  }

  private ingestDecodedSbeDepth(buf: ArrayBuffer, equivalentJsonBytes: number): void {
    const decoded = decodeBinanceSbeFrame(buf, 0, buf.byteLength);
    if (decoded.kind !== 'DEPTH_SNAPSHOT') return;

    this.binaryStats.recordSbeFrame(decoded.byteLength, equivalentJsonBytes, decoded.decodeMicros);
    this.state.lastBinanceMessageAt = Date.now();
    this.state.binanceConnected = true;

    const { bids, asks, symbol, exchangeTimestampE } = decoded;
    if (bids.length === 0 || asks.length === 0) return;

    const mid = (bids[0].price + asks[0].price) / 2;
    const spreadBps = mid > 0 ? ((asks[0].price - bids[0].price) / mid) * 10000 : 0;
    const bidDepthTop5 = bids.slice(0, 5).reduce((a, b) => a + b.size, 0);
    const askDepthTop5 = asks.slice(0, 5).reduce((a, b) => a + b.size, 0);

    const snapshot: OrderBookSnapshot = {
      symbol: symbol.toUpperCase(),
      timestamp: exchangeTimestampE,
      bids,
      asks,
      midPrice: mid,
      spreadBps,
      recentTrades: [...this.state.recentTrades],
      feedStatus: this.getStatus(),
    };

    this.state.spotPrices[symbol.toUpperCase()] = mid;
    this.state.orderBook = snapshot;

    // Mirror live L2 snapshot into the 16 KB zero-copy SharedArrayBuffer slab
    const totDepth = Math.max(1e-9, bidDepthTop5 + askDepthTop5);
    const microPx =
      (bids[0].price * asks[0].size + asks[0].price * bids[0].size) /
      Math.max(1e-9, bids[0].size + asks[0].size);
    this.telemetryWorker.publishOrderBookSnapshot(snapshot, {
      microPrice: microPx,
      ofi: bidDepthTop5 - askDepthTop5,
      orderBookImbalance: (bidDepthTop5 - askDepthTop5) / totDepth,
      vpin: 0.25,
      isolationAnomalyScore: 0.35,
      bidTotalDepth: bidDepthTop5,
      askTotalDepth: askDepthTop5,
      microMidDivergenceBps: mid > 0 ? ((microPx - mid) / mid) * 10000 : 0,
    });

    // Push into Exchange Timestamp Ring Buffer using authoritative Exchange Event Timestamp E
    this.synchronizer.ingestBinanceTick({
      exchangeTimestampE,
      midPrice: mid,
      bestBid: bids[0].price,
      bestAsk: asks[0].price,
      bidDepthTop5,
      askDepthTop5,
      spreadBps,
      payload: snapshot,
    });
  }

  private ingestDeribitOptionTuples(
    tuples: Array<[string, number, number, number, number?]>,
    exchangeTimestampE: number
  ): void {
    const now = exchangeTimestampE || Date.now();
    this.state.lastDeribitMessageAt = Date.now();
    this.state.deribitConnected = true;

    const buckets: Array<Array<{ sum: number; count: number }>> = MATURITY_DAYS_TARGETS.map(() =>
      MONEYNESS_TARGETS.map(() => ({ sum: 0, count: 0 }))
    );

    let latestUnderlying = 0;
    let atmSum = 0;
    let atmCount = 0;
    const optionQuotes: OptionContractQuote[] = [];

    for (const [name, markIvPct, underlying, , openInterest] of tuples) {
      if (!markIvPct || markIvPct < 5 || markIvPct > 300 || !underlying || underlying <= 0) {
        continue;
      }
      latestUnderlying = underlying;
      const parsed = parseDeribitOption(String(name));
      if (parsed) {
        optionQuotes.push({
          instrumentName: String(name),
          strike: parsed.strike,
          expiryMs: parsed.expiryMs,
          type: parsed.type,
          markIv: markIvPct / 100,
          openInterest: openInterest && openInterest > 0 ? openInterest : 25,
          underlyingPrice: underlying,
        });
      }
      const parts = String(name).split('-');
      if (parts.length < 4) continue;
      const expiryMs = parseDeribitExpiryMs(parts[1]);
      const strike = Number(parts[2]);
      if (!expiryMs || !strike) continue;

      const daysToExp = (expiryMs - now) / (1000 * 3600 * 24);
      if (daysToExp <= 0.5 || daysToExp > 420) continue;
      const moneyness = strike / underlying;
      if (moneyness < 0.7 || moneyness > 1.35) continue;

      if (Math.abs(moneyness - 1.0) < 0.05) {
        atmSum += markIvPct / 100;
        atmCount++;
      }

      let bestT = 0;
      let minTDiff = Infinity;
      for (let t = 0; t < MATURITY_DAYS_TARGETS.length; t++) {
        const d = Math.abs(daysToExp - MATURITY_DAYS_TARGETS[t]);
        if (d < minTDiff) {
          minTDiff = d;
          bestT = t;
        }
      }
      let bestK = 0;
      let minKDiff = Infinity;
      for (let k = 0; k < MONEYNESS_TARGETS.length; k++) {
        const d = Math.abs(moneyness - MONEYNESS_TARGETS[k]);
        if (d < minKDiff) {
          minKDiff = d;
          bestK = k;
        }
      }
      buckets[bestT][bestK].sum += markIvPct / 100;
      buckets[bestT][bestK].count += 1;
    }

    const matrix = buckets.map((row) =>
      row.map((cell) => (cell.count > 0 ? cell.sum / cell.count : 0))
    );
    this.state.deribitIvMatrix = matrix;
    if (optionQuotes.length > 0) {
      this.state.deribitOptions = optionQuotes;
    }

    if (latestUnderlying > 0) {
      this.pushDeribitTickEvent(now, latestUnderlying, 1);
      this.synchronizer.ingestDeribitTick({
        exchangeTimestampE: now,
        underlyingPrice: latestUnderlying,
        atmMarkIv: atmCount > 0 ? atmSum / atmCount : matrix[1]?.[3] || 0.55,
        payload: matrix,
      });
    }
  }

  /**
   * Primary Binary Transport: connects to local SBE + @msgpack/msgpack WebSocket Relay
   * using ws.binaryType = 'arraybuffer' (zero JSON text over WebSocket).
   */
  private connectBinaryRelay(pair: string, binanceBaseUrl?: string, deribitUrl?: string): void {
    this.activeSymbol = pair;
    try {
      const ws = new WebSocket('ws://127.0.0.1:3099');
      ws.binaryType = 'arraybuffer';
      this.relayWs = ws;

      let fallbackTriggered = false;
      const triggerDirectFallback = () => {
        if (fallbackTriggered || this.refCount <= 0) return;
        fallbackTriggered = true;
        this.state.relayConnected = false;
        this.connectBinance(pair, binanceBaseUrl);
        this.connectBinanceFutures(pair);
        this.connectDeribit(pair.startsWith('eth') ? 'ETH' : 'BTC', deribitUrl);
      };

      const connectTimer = setTimeout(() => {
        if (!this.state.relayConnected) {
          triggerDirectFallback();
        }
      }, 1500);

      ws.onopen = () => {
        clearTimeout(connectTimer);
        this.state.relayConnected = true;
      };

      ws.onmessage = (event) => {
        if (!(event.data instanceof ArrayBuffer)) return;
        const buf = event.data;

        if (isBinanceSbeBuffer(buf)) {
          // Raw zero-copy Binance SBE binary frame!
          this.ingestDecodedSbeDepth(buf, Math.round(buf.byteLength * 2.95));
          return;
        }

        // Compact @msgpack/msgpack binary frame
        const t0 = performance.now() * 1000;
        try {
          const decoded = decodeQuantMsgpack<{
            t: 'TR' | 'MK' | 'DR' | 'FT' | 'FM' | 'LQ';
            E: number;
            s?: string;
            p?: number | Record<string, number>;
            q?: number;
            m?: boolean;
            mp?: number;
            ip?: number;
            r?: number;
            T?: number;
            oi?: number;
            side?: 'LONG_LIQ' | 'SHORT_LIQ';
            o?: Array<[string, number, number, number, number?]>;
          }>(buf);
          const micros = Math.max(0.5, performance.now() * 1000 - t0);
          this.binaryStats.recordMsgpackFrame(buf.byteLength, Math.round(buf.byteLength * 2.75), micros);

          if (decoded.t === 'TR' && typeof decoded.p === 'number' && typeof decoded.q === 'number') {
            this.state.lastBinanceMessageAt = Date.now();
            const side: 'BUY' | 'SELL' = decoded.m ? 'SELL' : 'BUY';
            const trade: TradePrint = {
              timestamp: decoded.E,
              price: decoded.p,
              size: decoded.q,
              side,
              isWhale: decoded.p * decoded.q >= 25000,
            };
            this.state.recentTrades.unshift(trade);
            if (this.state.recentTrades.length > 40) this.state.recentTrades.pop();
            this.pushSpotTradeEvent(decoded.E, decoded.p, decoded.q, side);
          } else if (decoded.t === 'FT' && typeof decoded.p === 'number' && typeof decoded.q === 'number') {
            this.state.lastFuturesMessageAt = Date.now();
            this.state.futuresConnected = true;
            this.pushFuturesTradeEvent(decoded.E, decoded.p, decoded.q, decoded.m ? 'SELL' : 'BUY');
          } else if (decoded.t === 'FM' && typeof decoded.mp === 'number' && decoded.mp > 0) {
            this.state.lastFuturesMessageAt = Date.now();
            this.state.futuresConnected = true;
            const oiContracts = Number(decoded.oi || 0);
            this.state.futuresState = {
              exchangeTimestampE: decoded.E,
              markPrice: decoded.mp,
              indexPrice: Number(decoded.ip || decoded.mp),
              fundingRate: Number(decoded.r || 0),
              nextFundingTimeMs: Number(decoded.T || 0),
              openInterestContracts: oiContracts,
              openInterestNotionalUsd: oiContracts > 0 ? oiContracts * decoded.mp : 0,
            };
          } else if (decoded.t === 'LQ' && typeof decoded.p === 'number' && typeof decoded.q === 'number') {
            this.state.lastFuturesMessageAt = Date.now();
            this.state.futuresConnected = true;
            this.pushLiquidationEvent({
              exchangeTimestampE: decoded.E,
              symbol: decoded.s || pair.toUpperCase(),
              side: decoded.side === 'SHORT_LIQ' ? 'SHORT_LIQ' : 'LONG_LIQ',
              price: decoded.p,
              quantity: decoded.q,
              notionalUsd: decoded.p * decoded.q,
            });
          } else if (decoded.t === 'MK' && decoded.p && typeof decoded.p === 'object') {
            this.state.lastBinanceMessageAt = Date.now();
            Object.assign(this.state.spotPrices, decoded.p);
          } else if (decoded.t === 'DR' && Array.isArray(decoded.o)) {
            this.ingestDeribitOptionTuples(decoded.o, decoded.E);
          }
        } catch {
          // ignore malformed msgpack frame
        }
      };

      ws.onerror = () => {
        clearTimeout(connectTimer);
        triggerDirectFallback();
      };
      ws.onclose = () => {
        clearTimeout(connectTimer);
        this.state.relayConnected = false;
        this.relayWs = null;
      };
    } catch {
      this.connectBinance(pair, binanceBaseUrl);
      this.connectBinanceFutures(pair);
      this.connectDeribit(pair.startsWith('eth') ? 'ETH' : 'BTC', deribitUrl);
    }
  }

  private connectBinance(pair: string, customBaseUrl?: string, useBackup = false): void {
    if (this.binanceWs) {
      try {
        this.binanceWs.close();
      } catch {
        // ignore
      }
      this.binanceWs = null;
    }

    const base =
      customBaseUrl ||
      (useBackup
        ? 'wss://stream.binance.com:9443/stream'
        : 'wss://data-stream.binance.vision/stream');
    const url = `${base}?streams=${pair}@depth20@100ms/${pair}@aggTrade/!miniTicker@arr`;

    try {
      const ws = new WebSocket(url);
      ws.binaryType = 'arraybuffer';
      this.binanceWs = ws;

      ws.onopen = () => {
        this.state.binanceConnected = true;
      };

      ws.onmessage = (event) => {
        // Direct SBE binary frame if upstream is Binance SBE stream
        if (event.data instanceof ArrayBuffer && isBinanceSbeBuffer(event.data)) {
          this.ingestDecodedSbeDepth(event.data, Math.round(event.data.byteLength * 2.95));
          return;
        }

        try {
          const rawStr = String(event.data);
          const msg = JSON.parse(rawStr);
          const streamName: string = msg.stream || '';
          const payload = msg.data;
          if (!payload) return;

          this.state.lastBinanceMessageAt = Date.now();
          this.state.binanceConnected = true;

          if (streamName.includes('@depth20')) {
            const rawBids: Array<[string, string]> = payload.bids || [];
            const rawAsks: Array<[string, string]> = payload.asks || [];
            const exchangeE = Number(payload.E || Date.now());

            // Encode into canonical Binance SBE Template 10002 ArrayBuffer & decode zero-copy via DataView
            const sbeBuf = encodeBinanceSbeDepthFrame({
              symbol: pair.toUpperCase(),
              exchangeTimestampE: exchangeE,
              bookUpdateId: Number(payload.lastUpdateId || 0),
              bids: rawBids.map(([p, q]) => ({ price: parseFloat(p), size: parseFloat(q) })),
              asks: rawAsks.map(([p, q]) => ({ price: parseFloat(p), size: parseFloat(q) })),
            });
            this.ingestDecodedSbeDepth(sbeBuf, rawStr.length);
          } else if (streamName.includes('@aggTrade')) {
            const price = parseFloat(payload.p);
            const size = parseFloat(payload.q);
            const isBuyerMaker = Boolean(payload.m);
            const exchangeE = Number(payload.E || payload.T || Date.now());
            if (Number.isFinite(price) && Number.isFinite(size)) {
              const sbeTradeBuf = encodeBinanceSbeTradesFrame({
                symbol: pair.toUpperCase(),
                exchangeTimestampE: exchangeE,
                transactTimeMs: Number(payload.T || exchangeE),
                trades: [{ id: Number(payload.a || 1), price, size, isBuyerMaker }],
              });
              const dec = decodeBinanceSbeFrame(sbeTradeBuf);
              if (dec.kind === 'TRADES' && dec.trades[0]) {
                this.binaryStats.recordSbeFrame(dec.byteLength, rawStr.length, dec.decodeMicros);
                this.state.recentTrades.unshift(dec.trades[0]);
                if (this.state.recentTrades.length > 40) this.state.recentTrades.pop();
                this.pushSpotTradeEvent(exchangeE, dec.trades[0].price, dec.trades[0].size, dec.trades[0].side);
              }
            }
          } else if (streamName === '!miniTicker@arr' && Array.isArray(payload)) {
            const prices: Record<string, number> = {};
            for (const item of payload) {
              if (item.s && item.c && String(item.s).endsWith('USDT')) {
                const px = parseFloat(item.c);
                if (Number.isFinite(px) && px > 0) {
                  prices[String(item.s)] = px;
                }
              }
            }
            const t0 = performance.now() * 1000;
            const packed = encodeQuantMsgpack(prices);
            const unpacked = decodeQuantMsgpack<Record<string, number>>(packed);
            this.binaryStats.recordMsgpackFrame(
              packed.byteLength,
              rawStr.length,
              Math.max(0.5, performance.now() * 1000 - t0)
            );
            Object.assign(this.state.spotPrices, unpacked);
          }
        } catch {
          // Ignore malformed ws messages
        }
      };

      ws.onerror = () => {
        this.state.binanceConnected = false;
        if (!useBackup && !customBaseUrl && this.refCount > 0) {
          this.connectBinance(pair, undefined, true);
        }
      };

      ws.onclose = () => {
        this.state.binanceConnected = false;
      };
    } catch {
      this.state.binanceConnected = false;
    }
  }

  private connectBinanceFutures(pair: string): void {
    if (this.futuresWs) {
      try {
        this.futuresWs.close();
      } catch {
        // ignore
      }
      this.futuresWs = null;
    }

    const url = `wss://fstream.binance.com/stream?streams=${pair}@aggTrade/${pair}@markPrice@1s/${pair}@forceOrder`;
    const pollOi = () => {
      if (typeof fetch !== 'function') return;
      fetch(`https://fapi.binance.com/fapi/v1/openInterest?symbol=${pair.toUpperCase()}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((j) => {
          const oi = Number(j?.openInterest || 0);
          if (Number.isFinite(oi) && oi > 0) this.latestDirectFuturesOi = oi;
        })
        .catch(() => {});
    };

    try {
      const ws = new WebSocket(url);
      this.futuresWs = ws;

      ws.onopen = () => {
        this.state.futuresConnected = true;
        pollOi();
        if (this.futuresOiTimer) clearInterval(this.futuresOiTimer);
        this.futuresOiTimer = setInterval(pollOi, 12000);
      };

      ws.onmessage = (event) => {
        try {
          const msg = JSON.parse(String(event.data));
          const streamName: string = msg.stream || '';
          const payload = msg.data;
          if (!payload) return;

          this.state.lastFuturesMessageAt = Date.now();
          this.state.futuresConnected = true;

          if (streamName.includes('@aggTrade')) {
            const px = parseFloat(payload.p);
            const qty = parseFloat(payload.q);
            const E = Number(payload.E || payload.T || Date.now());
            if (Number.isFinite(px) && Number.isFinite(qty)) {
              this.pushFuturesTradeEvent(E, px, qty, payload.m ? 'SELL' : 'BUY');
            }
          } else if (streamName.includes('@markPrice')) {
            const mp = parseFloat(payload.p);
            const ip = parseFloat(payload.i || payload.p);
            const r = parseFloat(payload.r || 0);
            const E = Number(payload.E || Date.now());
            if (Number.isFinite(mp) && mp > 0) {
              this.state.futuresState = {
                exchangeTimestampE: E,
                markPrice: mp,
                indexPrice: Number.isFinite(ip) && ip > 0 ? ip : mp,
                fundingRate: Number.isFinite(r) ? r : 0,
                nextFundingTimeMs: Number(payload.T || 0),
                openInterestContracts: this.latestDirectFuturesOi,
                openInterestNotionalUsd: this.latestDirectFuturesOi > 0 ? this.latestDirectFuturesOi * mp : 0,
              };
            }
          } else if (streamName.includes('@forceOrder') && payload.o) {
            const o = payload.o;
            const px = parseFloat(o.ap || o.p);
            const qty = parseFloat(o.z || o.q);
            const E = Number(payload.E || o.T || Date.now());
            if (Number.isFinite(px) && Number.isFinite(qty) && px > 0) {
              this.pushLiquidationEvent({
                exchangeTimestampE: E,
                symbol: String(o.s || pair.toUpperCase()),
                side: o.S === 'SELL' ? 'LONG_LIQ' : 'SHORT_LIQ',
                price: px,
                quantity: qty,
                notionalUsd: px * qty,
              });
            }
          }
        } catch {
          // ignore malformed ws messages
        }
      };

      ws.onerror = () => {
        this.state.futuresConnected = false;
      };
      ws.onclose = () => {
        this.state.futuresConnected = false;
      };
    } catch {
      this.state.futuresConnected = false;
    }
  }

  private connectDeribit(currency: 'BTC' | 'ETH', customUrl?: string): void {
    const url = customUrl || 'wss://www.deribit.com/ws/api/v2';
    try {
      const ws = new WebSocket(url);
      this.deribitWs = ws;

      const sendRequest = () => {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: 23301,
              method: 'public/get_book_summary_by_currency',
              params: { currency, kind: 'option' },
            })
          );
        }
      };

      ws.onopen = () => {
        this.state.deribitConnected = true;
        sendRequest();
        if (this.deribitPollTimer) clearInterval(this.deribitPollTimer);
        this.deribitPollTimer = setInterval(sendRequest, 12000);
      };

      ws.onmessage = (event) => {
        try {
          const rawStr = String(event.data);
          const msg = JSON.parse(rawStr);
          if (!Array.isArray(msg.result) || msg.result.length === 0) return;

          // Authoritative Deribit Exchange Event Timestamp (usOut in microseconds -> ms)
          const exchangeE = msg.usOut ? Math.round(Number(msg.usOut) / 1000) : Date.now();
          const tuples: Array<[string, number, number, number, number?]> = msg.result.map(
            (opt: Record<string, unknown>) => [
              String(opt.instrument_name || ''),
              Number(opt.mark_iv || 0),
              Number(opt.underlying_price || 0),
              Number(opt.creation_timestamp || exchangeE),
              Number(opt.open_interest || 0),
            ]
          );

          const t0 = performance.now() * 1000;
          const packed = encodeQuantMsgpack(tuples);
          const unpacked = decodeQuantMsgpack<Array<[string, number, number, number, number?]>>(packed);
          this.binaryStats.recordMsgpackFrame(
            packed.byteLength,
            rawStr.length,
            Math.max(0.5, performance.now() * 1000 - t0)
          );

          this.ingestDeribitOptionTuples(unpacked, exchangeE);
        } catch {
          // ignore
        }
      };

      ws.onerror = () => {
        this.state.deribitConnected = false;
      };
      ws.onclose = () => {
        this.state.deribitConnected = false;
      };
    } catch {
      this.state.deribitConnected = false;
    }
  }

  closeAll(): void {
    if (this.deribitPollTimer) {
      clearInterval(this.deribitPollTimer);
      this.deribitPollTimer = null;
    }
    if (this.futuresOiTimer) {
      clearInterval(this.futuresOiTimer);
      this.futuresOiTimer = null;
    }
    for (const sock of [this.relayWs, this.binanceWs, this.futuresWs, this.deribitWs]) {
      if (sock) {
        try {
          sock.close();
        } catch {
          // ignore
        }
      }
    }
    this.relayWs = null;
    this.binanceWs = null;
    this.futuresWs = null;
    this.deribitWs = null;
    this.state.relayConnected = false;
    this.state.binanceConnected = false;
    this.state.futuresConnected = false;
    this.state.deribitConnected = false;
  }
}
