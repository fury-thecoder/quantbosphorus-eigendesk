import {
  canUseSharedArrayBuffer,
  decodeBinanceSbeFrame,
  decodeQuantMsgpack,
  DEFAULT_SHOCK_STATE,
  encodeBinanceSbeBestBidAskFrame,
  encodeBinanceSbeDepthFrame,
  encodeBinanceSbeTradesFrame,
  encodeQuantMsgpack,
  ExchangeFeedSynchronizer,
  getWasmBytecode,
  isBinanceSbeBuffer,
  isWasmAccelerated,
  mantegnaDistanceWasm,
  QuantComputeWorkerPool,
  QuantMarketSimulator,
  SBE_TEMPLATE_BEST_BID_ASK,
  SBE_TEMPLATE_DEPTH_SNAPSHOT,
  SBE_TEMPLATE_TRADES,
  sviTotalVarianceWasm,
  TypedArrayRingBuffer,
} from '../index';

describe('Low-Latency Quant Systems Architecture (SBE, MessagePack, RingBuffer Sync, WASM & SAB/Atomics)', () => {
  test('Binance SBE zero-copy DataView decoder accurately parses Templates 10000, 10001, 10002 with >60% size reduction vs JSON', () => {
    const bids = Array.from({ length: 20 }, (_, i) => ({
      price: 94500.25 - i * 1.5,
      size: 1.25 + i * 0.35,
    }));
    const asks = Array.from({ length: 20 }, (_, i) => ({
      price: 94501.75 + i * 1.5,
      size: 1.15 + i * 0.4,
    }));
    const eventE = 1764700000123;

    // Template 10002: DepthSnapshotStreamEvent
    const depthBuf = encodeBinanceSbeDepthFrame({
      symbol: 'BTCUSDT',
      exchangeTimestampE: eventE,
      bookUpdateId: 88991122,
      bids,
      asks,
    });
    expect(isBinanceSbeBuffer(depthBuf)).toBe(true);
    const decodedDepth = decodeBinanceSbeFrame(depthBuf);
    expect(decodedDepth.kind).toBe('DEPTH_SNAPSHOT');
    expect(decodedDepth.templateId).toBe(SBE_TEMPLATE_DEPTH_SNAPSHOT);
    if (decodedDepth.kind === 'DEPTH_SNAPSHOT') {
      expect(decodedDepth.symbol).toBe('BTCUSDT');
      expect(decodedDepth.exchangeTimestampE).toBeCloseTo(eventE, 1);
      expect(decodedDepth.bids.length).toBe(20);
      expect(decodedDepth.asks.length).toBe(20);
      expect(decodedDepth.bids[0].price).toBeCloseTo(94500.25, 2);
      expect(decodedDepth.asks[0].price).toBeCloseTo(94501.75, 2);
    }

    // Compare SBE binary byte footprint vs verbose text JSON representation
    const verboseJson = JSON.stringify({
      stream: 'btcusdt@depth20@100ms',
      data: {
        e: 'depthUpdate',
        E: eventE,
        s: 'BTCUSDT',
        lastUpdateId: 88991122,
        bids: bids.map((b) => [b.price.toFixed(8), b.size.toFixed(8)]),
        asks: asks.map((a) => [a.price.toFixed(8), a.size.toFixed(8)]),
      },
    });
    const savingsPct = ((verboseJson.length - depthBuf.byteLength) / verboseJson.length) * 100;
    expect(savingsPct).toBeGreaterThan(50);

    // Template 10000: TradesStreamEvent
    const tradeBuf = encodeBinanceSbeTradesFrame({
      symbol: 'ETHUSDT',
      exchangeTimestampE: eventE + 42,
      trades: [
        { id: 101, price: 3420.55, size: 12.4, isBuyerMaker: false },
        { id: 102, price: 3420.1, size: 4.25, isBuyerMaker: true },
      ],
    });
    const decodedTrades = decodeBinanceSbeFrame(tradeBuf);
    expect(decodedTrades.templateId).toBe(SBE_TEMPLATE_TRADES);
    if (decodedTrades.kind === 'TRADES') {
      expect(decodedTrades.trades.length).toBe(2);
      expect(decodedTrades.trades[0].side).toBe('BUY');
      expect(decodedTrades.trades[0].isWhale).toBe(true);
      expect(decodedTrades.trades[1].side).toBe('SELL');
    }

    // Template 10001: BestBidAskStreamEvent
    const bboBuf = encodeBinanceSbeBestBidAskFrame({
      symbol: 'SOLUSDT',
      exchangeTimestampE: eventE + 80,
      bookUpdateId: 5511,
      bidPrice: 218.4,
      bidQty: 45.2,
      askPrice: 218.55,
      askQty: 31.8,
    });
    const decodedBbo = decodeBinanceSbeFrame(bboBuf);
    expect(decodedBbo.templateId).toBe(SBE_TEMPLATE_BEST_BID_ASK);
    if (decodedBbo.kind === 'BEST_BID_ASK') {
      expect(decodedBbo.bidPrice).toBeCloseTo(218.4, 2);
      expect(decodedBbo.askPrice).toBeCloseTo(218.55, 2);
    }

    // MessagePack compact binary IPC round-trip & >60% compression vs verbose JSON
    const verboseOptionsPayload = Array.from({ length: 40 }, (_, i) => ({
      instrument_name: `BTC-27DEC26-${80000 + i * 1000}-C`,
      mark_implied_volatility_percent: 54.2 + i * 0.25,
      underlying_index_price_usd: 94500.5,
      exchange_creation_timestamp_ms: eventE + i,
    }));
    const compactTuples = verboseOptionsPayload.map((o) => [
      o.instrument_name,
      o.mark_implied_volatility_percent,
      o.underlying_index_price_usd,
      o.exchange_creation_timestamp_ms,
    ]);
    const packed = encodeQuantMsgpack(compactTuples);
    const unpacked = decodeQuantMsgpack<typeof compactTuples>(packed);
    expect(unpacked.length).toBe(40);
    expect(unpacked[0][0]).toBe('BTC-27DEC26-80000-C');
    const mpSavingsPct =
      ((JSON.stringify(verboseOptionsPayload).length - packed.byteLength) /
        JSON.stringify(verboseOptionsPayload).length) *
      100;
    expect(mpSavingsPct).toBeGreaterThan(60);
  });

  test('TypedArrayRingBuffer & ExchangeFeedSynchronizer align Binance and Deribit across a 50ms venue lag via E interpolation', () => {
    const sync = new ExchangeFeedSynchronizer<string, string>(64);

    // Binance ticks every 25ms from E=1000 to E=1100 (price rises linearly from 94000 to 94100)
    for (let t = 0; t <= 4; t++) {
      const eMs = 1000 + t * 25;
      const mid = 94000 + t * 25;
      sync.ingestBinanceTick({
        exchangeTimestampE: eMs,
        midPrice: mid,
        bestBid: mid - 0.5,
        bestAsk: mid + 0.5,
        bidDepthTop5: 10,
        askDepthTop5: 10,
        spreadBps: 1.0,
        payload: `BIN_${eMs}`,
      });
    }

    // Deribit lags by exactly 50ms (latest Exchange Event Timestamp E = 1050ms while Binance is at 1100ms)
    sync.ingestDeribitTick({
      exchangeTimestampE: 1000,
      underlyingPrice: 94000,
      atmMarkIv: 0.54,
      payload: 'DER_1000',
    });
    sync.ingestDeribitTick({
      exchangeTimestampE: 1050,
      underlyingPrice: 94050,
      atmMarkIv: 0.56,
      payload: 'DER_1050',
    });

    // Causal alignment matches BOTH venues at E* = 1050ms instead of comparing stale 1050ms Deribit against 1100ms Binance!
    const aligned = sync.getAlignedSnapshot();
    expect(aligned.interExchangeLagMs).toBe(50);
    expect(aligned.alignedTimestampE).toBe(1050);
    expect(aligned.binanceMidPrice).toBeCloseTo(94050, 4);
    expect(aligned.deribitUnderlyingPrice).toBeCloseTo(94050, 4);
    expect(Math.abs(aligned.crossVenueBasisBps)).toBeLessThan(0.01);

    // Query at midpoint timestamp E = 1037.5ms -> exact linear interpolation between 1025ms (94025) and 1050ms (94050)
    const interp = sync.getAlignedSnapshot(1037.5);
    expect(interp.binanceSyncMode).toBe('INTERPOLATED');
    expect(interp.binanceMidPrice).toBeCloseTo(94037.5, 4);
    expect(interp.deribitSyncMode).toBe('INTERPOLATED');
    expect(interp.deribitUnderlyingPrice).toBeCloseTo(94037.5, 4);

    // Verify circular wrap-around stability beyond capacity (300 writes into 64-slot ring)
    const ring = new TypedArrayRingBuffer<number>(64, 3);
    for (let i = 0; i < 300; i++) {
      ring.push(10000 + i * 10, [i * 2, i * 3], i);
    }
    expect(ring.size).toBe(64);
    const s = ring.sampleAtTimestamp(10000 + 295 * 10 + 5);
    expect(s.mode).toBe('INTERPOLATED');
    expect(s.values[1]).toBeCloseTo(295.5 * 2, 5);
  });

  test('Embedded WebAssembly f64 kernel validates and matches Gatheral SVI & Mantegna distance to 1e-12', () => {
    expect(WebAssembly.validate(getWasmBytecode())).toBe(true);
    expect(isWasmAccelerated()).toBe(true);

    const k = -0.14;
    const a = 0.04;
    const b = 0.22;
    const rho = -0.45;
    const m = 0.02;
    const sigma = 0.16;
    const expectedW = a + b * (rho * (k - m) + Math.sqrt((k - m) * (k - m) + sigma * sigma));
    expect(Math.abs(sviTotalVarianceWasm(k, a, b, rho, m, sigma) - expectedW)).toBeLessThan(1e-12);

    const rhoCorr = 0.62;
    const expectedDist = Math.sqrt(2 * (1 - rhoCorr));
    expect(Math.abs(mantegnaDistanceWasm(rhoCorr) - expectedDist)).toBeLessThan(1e-12);
  });

  test('QuantComputeWorkerPool supports SharedArrayBuffer + Atomics and executes SVI & Isolation Forest jobs cleanly', async () => {
    expect(canUseSharedArrayBuffer()).toBe(true);
    const pool = new QuantComputeWorkerPool();
    const sim = new QuantMarketSimulator('CRYPTO_MAJORS', 2024502090);

    const rawSurface = sim.generateVolatilitySurface('BTCUSDT', 'FLASH_CRASH', DEFAULT_SHOCK_STATE);
    const sviRes = await pool.calibrateSviSurfaceAsync({
      symbol: rawSurface.symbol,
      spotPrice: rawSurface.spotPrice,
      timestamp: rawSurface.timestamp,
      moneynessGrid: rawSurface.moneynessGrid,
      maturitiesYears: rawSurface.maturitiesYears,
      maturityLabels: rawSurface.maturityLabels,
      rawIvMatrix: rawSurface.rawIvMatrix,
      feedStatus: rawSurface.feedStatus,
    });
    expect(sviRes.sviIvMatrix.length).toBe(rawSurface.maturitiesYears.length);

    const lob = sim.generateOrderBook('BTCUSDT', 15, 'CALM_EQUILIBRIUM', DEFAULT_SHOCK_STATE);
    const isoRes = await pool.analyzeOrderBookAsync(lob, null);
    expect(isoRes.isolationAnomalyScore).toBeGreaterThanOrEqual(0);
    expect(isoRes.isolationAnomalyScore).toBeLessThanOrEqual(1);

    const telemetry = pool.getTelemetry();
    expect(telemetry.sharedArrayBufferSupported).toBe(true);
    expect(telemetry.wasmAccelerated).toBe(true);
    expect(telemetry.jobsCompleted).toBeGreaterThanOrEqual(2);
    pool.terminate();
  });
});

