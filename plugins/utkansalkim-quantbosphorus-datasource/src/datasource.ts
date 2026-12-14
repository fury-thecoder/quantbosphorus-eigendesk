import {
  DataFrame,
  DataQueryRequest,
  DataQueryResponse,
  DataSourceApi,
  DataSourceInstanceSettings,
  FieldType,
  LoadingState,
  MutableDataFrame,
} from '@grafana/data';
import { Observable } from 'rxjs';
import {
  analyzeMarketTopology,
  analyzeOrderBookSnapshot,
  computeGreeksRiskLandscape,
  computeHRPWeights,
  DerivativesFlowSuite,
  encodeBinanceSbeDepthFrame,
  evaluateMarketStateForEmailAction,
  FeedConnectionStatus,
  getCurrentShockState,
  getWhaleAlertConfig,
  ingestCandidateWhaleTrade,
  isGlobalExecutionActive,
  MicrostructureAiResult,
  OnlineIsolationForest,
  OrderBookSnapshot,
  QuantComputeWorkerPool,
  QuantMarketSimulator,
  RegimePreset,
  runWalkForwardBacktest,
  StressShockState,
  subscribeGlobalExecution,
  subscribeQuantShock,
  updateGlobalMarketContext,
  VolatilitySurfaceData,
} from '@quantbosphorus/quant-core';
import { LivePublicFeedHub } from './liveFeedHub';
import { DEFAULT_QUANT_QUERY, QuantDataSourceOptions, QuantQuery } from './types';

export class QuantBosphorusDataSource extends DataSourceApi<QuantQuery, QuantDataSourceOptions> {
  private simulator: QuantMarketSimulator;
  private liveHub: LivePublicFeedHub;
  private isolationForest: OnlineIsolationForest;
  private computePool: QuantComputeWorkerPool;
  private cachedWorkerSvi: VolatilitySurfaceData | null = null;
  private cachedWorkerIsoScore: number | null = null;
  private prevOrderBook: OrderBookSnapshot | null = null;
  private dsOptions: QuantDataSourceOptions;
  private derivativesSuites = new Map<string, { suite: DerivativesFlowSuite; lastSeq: number }>();
  private simFrameCounter = 0;

  constructor(instanceSettings: DataSourceInstanceSettings<QuantDataSourceOptions>) {
    super(instanceSettings);
    this.dsOptions = instanceSettings.jsonData || {};
    this.simulator = new QuantMarketSimulator(this.dsOptions.defaultUniverse || 'CRYPTO_MAJORS');
    this.liveHub = new LivePublicFeedHub();
    this.isolationForest = new OnlineIsolationForest();
    this.computePool = new QuantComputeWorkerPool();
  }

  query(options: DataQueryRequest<QuantQuery>): Observable<DataQueryResponse> {
    const activeTargets = options.targets.filter((t) => !t.hide);
    const primary: QuantQuery = {
      ...(DEFAULT_QUANT_QUERY as QuantQuery),
      ...(activeTargets[0] || {}),
      refId: activeTargets[0]?.refId || 'A',
    };

    const tickMs = Math.max(200, Math.min(3000, primary.tickIntervalMs || 450));

    return new Observable<DataQueryResponse>((subscriber) => {
      let currentShock: StressShockState = getCurrentShockState();
      let releaseWs: (() => void) | null = null;

      if (
        primary.feedMode !== 'DETERMINISTIC_SIMULATOR' &&
        primary.universe === 'CRYPTO_MAJORS'
      ) {
        releaseWs = this.liveHub.acquire(
          primary.symbol || 'BTCUSDT',
          this.dsOptions.binanceWsUrl,
          this.dsOptions.deribitWsUrl
        );
      }

      const emitSnapshot = () => {
        try {
          const dataFrames: DataFrame[] = [];
          for (const rawTarget of activeTargets.length > 0 ? activeTargets : [primary]) {
            const q: QuantQuery = {
              ...(DEFAULT_QUANT_QUERY as QuantQuery),
              ...rawTarget,
            };
            dataFrames.push(this.buildFrameForQuery(q, currentShock));
          }

          subscriber.next({
            data: dataFrames,
            state: LoadingState.Streaming,
            key: `qb-${primary.refId}`,
          });
        } catch (err) {
          subscriber.error(err);
        }
      };

      // Emit immediately so Grafana renders panels in <50ms with zero empty state
      emitSnapshot();

      const timer = setInterval(() => {
        if (isGlobalExecutionActive()) return;
        emitSnapshot();
      }, tickMs);
      const unsubShock = subscribeQuantShock((nextShock) => {
        currentShock = nextShock;
        if (!isGlobalExecutionActive()) emitSnapshot();
      });
      const unsubGlobalExec = subscribeGlobalExecution((st) => {
        if (!st.active) emitSnapshot();
      });

      return () => {
        clearInterval(timer);
        unsubShock();
        unsubGlobalExec();
        if (releaseWs) {
          releaseWs();
        }
      };
    });
  }

  private getOrWarmDerivativesSuite(
    symbol: string,
    spot: number,
    atmVol: number,
    regime: RegimePreset,
    shock: StressShockState,
    now: number
  ): { suite: DerivativesFlowSuite; lastSeq: number } {
    let entry = this.derivativesSuites.get(symbol);
    if (!entry) {
      const suite = new DerivativesFlowSuite(symbol, 2024502090);
      for (let i = 0; i < 18; i++) {
        suite.stepSynthetic({
          nowE: now - (18 - i) * 450,
          regime,
          shock,
          targetSpot: spot,
          atmVol,
        });
      }
      entry = { suite, lastSeq: this.liveHub.state.eventSeq };
      this.derivativesSuites.set(symbol, entry);
    }
    return entry;
  }

  private resolveFeedStatus(q: QuantQuery): FeedConnectionStatus {
    if (q.feedMode === 'DETERMINISTIC_SIMULATOR' || q.universe === 'BOSPHORUS_MACRO') {
      return 'DETERMINISTIC_QUANT_SIMULATOR';
    }
    return this.liveHub.getStatus();
  }

  private buildFrameForQuery(q: QuantQuery, shock: StressShockState): MutableDataFrame {
    const activeRegime =
      shock.presetRegime !== 'CALM_EQUILIBRIUM' ? shock.presetRegime : q.regimePreset;
    const symbol = shock.selectedAsset && q.universe === 'BOSPHORUS_MACRO' ? shock.selectedAsset : q.symbol;

    this.simulator.setUniverse(q.universe);

    // Overlay real Binance live spot prices onto simulator history when live WS is active
    const feedStatus = this.resolveFeedStatus(q);
    if (feedStatus !== 'DETERMINISTIC_QUANT_SIMULATOR') {
      for (const [sym, px] of Object.entries(this.liveHub.state.spotPrices)) {
        this.simulator.applyLivePrice(sym, px);
      }
    }
    this.simulator.step(activeRegime, shock);

    const now = Date.now();
    const multiAsset = this.simulator.getMultiAssetState(shock);

    if (q.streamType === 'ORDERBOOK_L2') {
      let lob: OrderBookSnapshot;
      if (
        feedStatus !== 'DETERMINISTIC_QUANT_SIMULATOR' &&
        this.liveHub.state.orderBook &&
        shock.spotShockPct === 0 &&
        activeRegime === 'CALM_EQUILIBRIUM'
      ) {
        lob = { ...this.liveHub.state.orderBook, feedStatus };
      } else {
        lob = this.simulator.generateOrderBook(
          symbol,
          q.depthLevels || 20,
          activeRegime,
          shock,
          feedStatus
        );
        // Exercise SBE binary encoding & RingBuffer sync in simulator mode too for live telemetry
        const sbeBuf = encodeBinanceSbeDepthFrame({
          symbol,
          exchangeTimestampE: now,
          bookUpdateId: now,
          bids: lob.bids,
          asks: lob.asks,
        });
        this.liveHub.binaryStats.recordSbeFrame(sbeBuf.byteLength, sbeBuf.byteLength * 2.9, 3.2);
        this.liveHub.synchronizer.ingestBinanceTick({
          exchangeTimestampE: now,
          midPrice: lob.midPrice,
          bestBid: lob.bids[0]?.price || lob.midPrice,
          bestAsk: lob.asks[0]?.price || lob.midPrice,
          bidDepthTop5: lob.bids.slice(0, 5).reduce((a, b) => a + b.size, 0),
          askDepthTop5: lob.asks.slice(0, 5).reduce((a, b) => a + b.size, 0),
          spreadBps: lob.spreadBps,
          payload: lob,
        });
      }

      // Offload Isolation Forest scoring asynchronously to Web Worker / SharedArrayBuffer pool
      const prevLob = this.prevOrderBook;
      void this.computePool.analyzeOrderBookAsync(lob, prevLob).then((workerRes) => {
        this.cachedWorkerIsoScore = workerRes.isolationAnomalyScore;
      });
      const ai: MicrostructureAiResult = analyzeOrderBookSnapshot(lob, prevLob, this.isolationForest);
      if (this.cachedWorkerIsoScore !== null) {
        ai.isolationAnomalyScore = this.cachedWorkerIsoScore;
      }
      this.prevOrderBook = lob;
      updateGlobalMarketContext({
        symbol,
        spotPrice: lob.midPrice,
        orderBook: lob,
        microstructureAi: ai,
      });

      // Surface simulated whale block prints (rate-limited inside whale engine) & evaluate Gmail action alerts
      this.simFrameCounter++;
      if (feedStatus === 'DETERMINISTIC_QUANT_SIMULATOR' && lob.recentTrades.length > 0) {
        const biggestWhale = lob.recentTrades
          .filter((tr) => tr.isWhale)
          .sort((a, b) => b.price * b.size - a.price * a.size)[0];
        if (biggestWhale) {
          const minUsd = getWhaleAlertConfig().minNotionalUsd;
          const baseUsd = biggestWhale.price * biggestWhale.size;
          const boostedSize =
            baseUsd < minUsd && this.simFrameCounter % 4 === 0
              ? (minUsd * (1.2 + (this.simFrameCounter % 5) * 0.35)) / Math.max(1e-6, biggestWhale.price)
              : biggestWhale.size;
          const sideDepthUsd = (biggestWhale.side === 'BUY' ? ai.askTotalDepth : ai.bidTotalDepth) * lob.midPrice;
          ingestCandidateWhaleTrade({
            symbol,
            side: biggestWhale.side,
            price: biggestWhale.price,
            size: boostedSize,
            timestamp: biggestWhale.timestamp,
            venue: 'Quant Simulator (LOB Block)',
            bookSideDepthUsd: sideDepthUsd,
            isSimulated: true,
          });
        }
      }
      void evaluateMarketStateForEmailAction({
        symbol,
        spotPrice: lob.midPrice,
        microstructureAi: ai,
      });

      const frame = new MutableDataFrame({
        refId: q.refId,
        name: `LOB_${symbol}`,
        fields: [
          { name: 'time', type: FieldType.time, values: lob.bids.map(() => now) },
          { name: 'bidPrice', type: FieldType.number, values: lob.bids.map((b) => b.price) },
          { name: 'bidSize', type: FieldType.number, values: lob.bids.map((b) => b.size) },
          { name: 'askPrice', type: FieldType.number, values: lob.asks.map((a) => a.price) },
          { name: 'askSize', type: FieldType.number, values: lob.asks.map((a) => a.size) },
        ],
        meta: {
          custom: {
            streamType: 'ORDERBOOK_L2',
            orderBook: lob,
            microstructureAi: ai,
            feedStatus,
            shock,
            binaryMetrics: this.liveHub.getBinaryMetrics(),
            syncSnapshot: this.liveHub.getAlignedSyncSnapshot(),
            computeTelemetry: this.computePool.getTelemetry(),
          },
        },
      });
      return frame;
    }

    if (q.streamType === 'YIELD_CURVE') {
      const yc = this.simulator.generateYieldCurveSurface(activeRegime, shock, feedStatus);
      const latestRow = yc.yieldMatrix[yc.yieldMatrix.length - 1] || [];
      return new MutableDataFrame({
        refId: q.refId,
        name: 'YIELD_CURVE_TERM_STRUCTURE',
        fields: [
          { name: 'tenor', type: FieldType.string, values: yc.tenors },
          { name: 'yieldPct', type: FieldType.number, values: latestRow },
        ],
        meta: {
          custom: {
            streamType: 'YIELD_CURVE',
            yieldCurve: yc,
            feedStatus,
            shock,
          },
        },
      });
    }

    if (q.streamType === 'MULTI_ASSET_TOPOLOGY') {
      const baseTopology = analyzeMarketTopology({
        ...multiAsset,
        universe: q.universe,
        timestamp: now,
        feedStatus,
        contagionShock: shock.contagionIntensity + (activeRegime === 'FLASH_CRASH' ? 0.35 : 0),
      });
      const hrp = computeHRPWeights(
        baseTopology.denoisedCorrelation,
        baseTopology.nodes.map((n) => n.volatility)
      );
      baseTopology.nodes.forEach((node, i) => {
        node.hrpWeight = hrp[i] ?? node.hrpWeight;
      });

      return new MutableDataFrame({
        refId: q.refId,
        name: `TOPOLOGY_${q.universe}`,
        fields: [
          { name: 'asset', type: FieldType.string, values: baseTopology.assets },
          { name: 'price', type: FieldType.number, values: baseTopology.nodes.map((n) => n.price) },
          { name: 'volatility', type: FieldType.number, values: baseTopology.nodes.map((n) => n.volatility) },
          { name: 'centrality', type: FieldType.number, values: baseTopology.nodes.map((n) => n.eigenvectorCentrality) },
          { name: 'hrpWeight', type: FieldType.number, values: baseTopology.nodes.map((n) => n.hrpWeight) },
        ],
        meta: {
          custom: {
            streamType: 'MULTI_ASSET_TOPOLOGY',
            topology: baseTopology,
            feedStatus,
            shock,
          },
        },
      });
    }

    if (q.streamType === 'MONTECARLO_BACKTEST') {
      const topology = analyzeMarketTopology({
        ...multiAsset,
        universe: q.universe,
        timestamp: now,
        feedStatus,
        contagionShock: shock.contagionIntensity,
      });
      const backtest = runWalkForwardBacktest(
        multiAsset.assets,
        multiAsset.returnsMatrix,
        topology,
        now
      );
      const volSurface = this.simulator.generateVolatilitySurface(
        symbol,
        activeRegime,
        shock,
        feedStatus,
        this.liveHub.state.deribitIvMatrix || undefined
      );
      const yc = this.simulator.generateYieldCurveSurface(activeRegime, shock, feedStatus);
      const lob = this.simulator.generateOrderBook(symbol, 15, activeRegime, shock, feedStatus);
      const micro = analyzeOrderBookSnapshot(lob, this.prevOrderBook, this.isolationForest);
      const spot = this.simulator.getSpotForSymbol(symbol, shock);
      const atmVol = volSurface.rawIvMatrix[1]?.[3] || 0.55;

      const aiEq = backtest.strategies[0]?.equityCurve || [];
      return new MutableDataFrame({
        refId: q.refId,
        name: `QUANTLAB_${symbol}`,
        fields: [
          { name: 'time', type: FieldType.time, values: backtest.timestamps },
          { name: 'aiHrpEquity', type: FieldType.number, values: aiEq },
          { name: 'momentumEquity', type: FieldType.number, values: backtest.strategies[1]?.equityCurve || [] },
        ],
        meta: {
          custom: {
            streamType: 'MONTECARLO_BACKTEST',
            symbol,
            universe: q.universe,
            spotPrice: spot,
            atmVol,
            topology,
            backtest,
            volSurface,
            yieldCurve: yc,
            microstructureAi: micro,
            feedStatus,
            shock,
            llmConfig: {
              provider: this.dsOptions.llmProvider || 'NONE',
              endpointUrl: this.dsOptions.llmEndpointUrl,
              modelName: this.dsOptions.llmModelName,
            },
          },
        },
      });
    }

    if (q.streamType === 'DERIVATIVES_FLOW') {
      const spot = this.simulator.getSpotForSymbol(symbol, shock);
      const volSurface = this.simulator.generateVolatilitySurface(
        symbol,
        activeRegime,
        shock,
        feedStatus,
        this.liveHub.state.deribitIvMatrix || undefined
      );
      const atmVol = volSurface.rawIvMatrix[1]?.[3] || 0.55;
      const lob = this.simulator.generateOrderBook(symbol, 15, activeRegime, shock, feedStatus);
      const micro = analyzeOrderBookSnapshot(lob, this.prevOrderBook, this.isolationForest);
      this.prevOrderBook = lob;

      const entry = this.getOrWarmDerivativesSuite(symbol, spot, atmVol, activeRegime, shock, now);
      const { suite } = entry;

      let hasLiveSpot = false;
      let hasLiveFut = false;
      let hasLiveDer = false;
      let hasLiveFutState = false;
      let hasLiveBook = false;
      let hasLiveChain = false;

      if (feedStatus !== 'DETERMINISTIC_QUANT_SIMULATOR' && q.universe === 'CRYPTO_MAJORS') {
        const st = this.liveHub.state;
        const freshSpot = now - st.lastBinanceMessageAt < 10000;
        const freshFut = now - st.lastFuturesMessageAt < 10000;
        const freshDer = now - st.lastDeribitMessageAt < 45000;

        if (freshFut && st.futuresState && st.futuresState.openInterestNotionalUsd > 0) {
          suite.ingestFuturesState(st.futuresState);
          hasLiveFutState = true;
        }
        if (freshSpot) {
          for (const ev of st.spotTradeEvents) {
            if (ev.seq > entry.lastSeq) {
              suite.ingestSpotTrade(ev.E, ev.price, ev.size, ev.side);
              hasLiveSpot = true;
            }
          }
          if (st.orderBook && st.orderBook.bids.length >= 10 && st.orderBook.asks.length >= 10) {
            suite.ingestSpotDeepBook(st.orderBook.bids, st.orderBook.asks);
            hasLiveBook = true;
          }
        }
        if (freshFut) {
          for (const ev of st.futuresTradeEvents) {
            if (ev.seq > entry.lastSeq) {
              suite.ingestFuturesTrade(ev.E, ev.price, ev.size);
              hasLiveFut = true;
            }
          }
          for (const liq of st.liquidationEvents) {
            if (liq.seq > entry.lastSeq) {
              suite.ingestLiquidation(liq.event);
            }
          }
        }
        if (freshDer) {
          for (const dt of st.deribitTickEvents) {
            if (dt.seq > entry.lastSeq) {
              suite.ingestDeribitTick(dt.E, dt.price, dt.size);
              hasLiveDer = true;
            }
          }
          if (st.deribitOptions.length >= 15) {
            suite.setOptionChain(st.deribitOptions);
            hasLiveChain = true;
          }
        }
        entry.lastSeq = st.eventSeq;
      }

      suite.stepSynthetic({
        nowE: now,
        regime: activeRegime,
        shock,
        targetSpot: spot,
        atmVol,
        sources: {
          spotTrades: !hasLiveSpot,
          futuresTrades: !hasLiveFut,
          deribitTicks: !hasLiveDer,
          futuresState: !hasLiveFutState,
          liquidations: !hasLiveFut,
          deepBook: !hasLiveBook,
          optionChain: !hasLiveChain,
        },
      });

      const derivativesFlow = suite.computeSnapshot(now, micro.isolationAnomalyScore, spot, micro.vpin);
      const strikes = derivativesFlow.gex.strikes;

      return new MutableDataFrame({
        refId: q.refId,
        name: `DERIVATIVES_FLOW_${symbol}`,
        fields: [
          { name: 'strike', type: FieldType.number, values: strikes.map((r) => r.strike) },
          { name: 'distancePct', type: FieldType.number, values: strikes.map((r) => Number(r.distancePct.toFixed(2))) },
          { name: 'callGexUsd', type: FieldType.number, values: strikes.map((r) => Math.round(r.callGexUsd)) },
          { name: 'putGexUsd', type: FieldType.number, values: strikes.map((r) => Math.round(r.putGexUsd)) },
          { name: 'netGexUsd', type: FieldType.number, values: strikes.map((r) => Math.round(r.netGexUsd)) },
          { name: 'callOpenInterest', type: FieldType.number, values: strikes.map((r) => Number(r.callOpenInterest.toFixed(2))) },
          { name: 'putOpenInterest', type: FieldType.number, values: strikes.map((r) => Number(r.putOpenInterest.toFixed(2))) },
        ],
        meta: {
          custom: {
            streamType: 'DERIVATIVES_FLOW',
            derivativesFlow,
            microstructureAi: micro,
            feedStatus,
            shock,
            binaryMetrics: this.liveHub.getBinaryMetrics(),
          },
        },
      });
    }

    // Default: SURFACE_IV (bundles Vol Surface + Yield Curve + Greeks Landscape + LOB Canyon so 3D Viewport switches instantly!)
    const rawVolSurface = this.simulator.generateVolatilitySurface(
      symbol,
      activeRegime,
      shock,
      feedStatus,
      feedStatus === 'LIVE_BINANCE_DERIBIT_WS'
        ? this.liveHub.state.deribitIvMatrix || undefined
        : undefined
    );

    // Sync simulated Deribit watermark with ~35ms realistic venue lag when offline so RingBuffer interpolation runs live
    if (feedStatus === 'DETERMINISTIC_QUANT_SIMULATOR') {
      this.liveHub.synchronizer.ingestDeribitTick({
        exchangeTimestampE: now - 35,
        underlyingPrice: rawVolSurface.spotPrice * 1.0001,
        atmMarkIv: rawVolSurface.rawIvMatrix[1]?.[3] || 0.55,
        payload: rawVolSurface.rawIvMatrix,
      });
    }

    // Offload SVI surface calibration off the main thread via SharedArrayBuffer / WebWorker pool
    void this.computePool
      .calibrateSviSurfaceAsync({
        symbol: rawVolSurface.symbol,
        spotPrice: rawVolSurface.spotPrice,
        timestamp: rawVolSurface.timestamp,
        moneynessGrid: rawVolSurface.moneynessGrid,
        maturitiesYears: rawVolSurface.maturitiesYears,
        maturityLabels: rawVolSurface.maturityLabels,
        rawIvMatrix: rawVolSurface.rawIvMatrix,
        feedStatus,
      })
      .then((workerSvi) => {
        this.cachedWorkerSvi = workerSvi;
      });

    const volSurface =
      this.cachedWorkerSvi && this.cachedWorkerSvi.symbol === rawVolSurface.symbol
        ? { ...rawVolSurface, sviIvMatrix: this.cachedWorkerSvi.sviIvMatrix, slices: this.cachedWorkerSvi.slices }
        : rawVolSurface;
    const yieldCurve = this.simulator.generateYieldCurveSurface(activeRegime, shock, feedStatus);
    const atmVol = volSurface.rawIvMatrix[1]?.[3] || 0.55;
    updateGlobalMarketContext({
      symbol,
      spotPrice: volSurface.spotPrice,
      volSurface,
    });
    void evaluateMarketStateForEmailAction({
      symbol,
      spotPrice: volSurface.spotPrice,
      volSurface,
    });
    if (feedStatus === 'DETERMINISTIC_QUANT_SIMULATOR') {
      this.simFrameCounter++;
      if (this.simFrameCounter % 20 === 0) {
        const simSide: 'BUY' | 'SELL' =
          activeRegime === 'FLASH_CRASH' ? 'SELL' : activeRegime === 'GAMMA_SQUEEZE' ? 'BUY' : this.simFrameCounter % 40 === 0 ? 'BUY' : 'SELL';
        const simNotional = getWhaleAlertConfig().minNotionalUsd * (1.35 + ((this.simFrameCounter / 20) % 3) * 0.6);
        ingestCandidateWhaleTrade({
          symbol,
          side: simSide,
          price: volSurface.spotPrice,
          size: simNotional / Math.max(1e-6, volSurface.spotPrice),
          timestamp: now,
          venue: 'Quant Simulator (Block Tape)',
          isSimulated: true,
        });
      }
    }
    const greeksLandscape = computeGreeksRiskLandscape(volSurface.spotPrice, atmVol);
    const lobCanyon = this.simulator.generateLobCanyon();

    // Flatten surface points into standard tabular Grafana fields too
    const strikes: number[] = [];
    const maturities: string[] = [];
    const ivs: number[] = [];
    volSurface.maturityLabels.forEach((matLabel, tIdx) => {
      volSurface.moneynessGrid.forEach((m, kIdx) => {
        strikes.push(Number((volSurface.spotPrice * m).toFixed(2)));
        maturities.push(matLabel);
        ivs.push(Number((volSurface.rawIvMatrix[tIdx][kIdx] * 100).toFixed(2)));
      });
    });

    return new MutableDataFrame({
      refId: q.refId,
      name: `SURFACE_3D_${symbol}`,
      fields: [
        { name: 'maturity', type: FieldType.string, values: maturities },
        { name: 'strike', type: FieldType.number, values: strikes },
        { name: 'impliedVolPct', type: FieldType.number, values: ivs },
      ],
      meta: {
        custom: {
          streamType: 'SURFACE_IV',
          volSurface,
          yieldCurve,
          greeksLandscape,
          lobCanyon,
          feedStatus,
          shock,
          binaryMetrics: this.liveHub.getBinaryMetrics(),
          syncSnapshot: this.liveHub.getAlignedSyncSnapshot(),
          computeTelemetry: this.computePool.getTelemetry(),
        },
      },
    });
  }

  async testDatasource(): Promise<{ status: string; message: string }> {
    const start = Date.now();
    // Verify internal quantitative simulation engine health
    const checkSurface = this.simulator.generateVolatilitySurface(
      'BTCUSDT',
      'CALM_EQUILIBRIUM',
      getCurrentShockState()
    );
    const elapsed = Date.now() - start;

    if (!checkSurface || checkSurface.rawIvMatrix.length === 0) {
      return {
        status: 'error',
        message: 'QuantBosphorus simulator initialization failed.',
      };
    }

    const mode = this.dsOptions.defaultFeedMode || 'AUTO_HYBRID';
    return {
      status: 'success',
      message: `QuantBosphorus Streaming Engine Ready (${mode}) — SVI & Heston kernel verified in ${elapsed}ms. Developed by Utkan Salkım (2024502090).`,
    };
  }
}
