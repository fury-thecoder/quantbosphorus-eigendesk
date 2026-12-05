import {
  allocateEigenDeskSharedMemory,
  buildDedicatedMarketWorkerSource,
  calibrateSviSurfaceViaWasmLinearMemory,
  CTRL,
  DEFAULT_SHOCK_STATE,
  EIGENDESK_SAB_BYTES,
  EigenDeskTelemetryWorkerBridge,
  getIsoForestWasmBytecode,
  getSharedSviWasmSolver,
  getSviLinearMemoryWasmBytecode,
  QuantMarketSimulator,
  readLobFromSharedMemory,
  readSviSurfaceFromSharedMemory,
  readTelemetryLockFree,
  SAB_REGION_LOB_OFFSET,
  SAB_REGION_SCRATCH_OFFSET,
  SAB_REGION_SVI_OFFSET,
  SAB_REGION_TELEM_OFFSET,
  STATUS_BIT,
  WasmFlatIsolationForest,
  writeLobAndTelemetryToSharedMemory,
  writeSviSurfaceToSharedMemory,
} from '../index';

describe('Module 1 (SharedArrayBuffer Zero-Copy Memory Map & Worker) & Module 2 (Linear-Memory WASM SVI Solver)', () => {
  test('Fixed-layout SharedArrayBuffer is 16 KB, 64-byte cache-line aligned, and preserves SeqLock consistency', () => {
    expect(EIGENDESK_SAB_BYTES).toBe(16384);
    expect(SAB_REGION_TELEM_OFFSET % 64).toBe(0);
    expect(SAB_REGION_LOB_OFFSET % 64).toBe(0);
    expect(SAB_REGION_SVI_OFFSET % 64).toBe(0);
    expect(SAB_REGION_SCRATCH_OFFSET % 64).toBe(0);

    const views = allocateEigenDeskSharedMemory();
    expect(views.isShared).toBe(true);
    expect(views.byteLength).toBe(16384);
    expect((Atomics.load(views.ctrl, CTRL.STATUS_BITS) & STATUS_BIT.SAB_SHARED) !== 0).toBe(true);

    const bids = Array.from({ length: 30 }, (_, i) => ({ price: 95000 - i * 2, size: 1.5 + i * 0.1 }));
    const asks = Array.from({ length: 30 }, (_, i) => ({ price: 95002 + i * 2, size: 1.4 + i * 0.12 }));

    const seq = writeLobAndTelemetryToSharedMemory(views, {
      exchangeTimestampE: 1764701000000,
      bids,
      asks,
      spotMidPrice: 95001,
      microPrice: 95001.25,
      spreadBps: 0.21,
      ofi: 14.5,
      orderBookImbalance: 0.18,
      vpin: 0.62,
      isolationAnomalyScore: 0.71,
      bidTotalDepth: 88.5,
      askTotalDepth: 75.0,
      microMidDivergenceBps: 0.03,
      spoofCode: 1,
      workerLoopMicros: 42,
      lastWhaleTradeNotionalUsd: 185000,
      lastWhaleTradeSide: 1,
    });

    expect(seq).toBe(1);
    expect(Atomics.load(views.ctrl, CTRL.SEQLOCK) % 2).toBe(0);

    const snap = readTelemetryLockFree(views);
    expect(snap.spotMidPrice).toBeCloseTo(95001, 6);
    expect(snap.vpin).toBeCloseTo(0.62, 6);
    expect(snap.isolationAnomalyScore).toBeCloseTo(0.71, 6);
    expect(snap.spoofAlertLabel).toBe('BID_WALL_SPOOF');
    expect(snap.lastWhaleTradeNotionalUsd).toBe(185000);
    expect(snap.lastWhaleTradeSide).toBe('BUY');
    expect(snap.bidCount).toBe(30);
    expect(snap.askCount).toBe(30);

    const lob = readLobFromSharedMemory(views);
    expect(lob.bids.length).toBe(30);
    expect(lob.asks.length).toBe(30);
    expect(lob.bids[0].price).toBeCloseTo(95000, 6);
    expect(lob.asks[29].price).toBeCloseTo(95002 + 29 * 2, 6);
  });

  test('Linear-memory WebAssembly SVI binary validates, executes directly on wasm.memory, and fits Gatheral smile accurately', () => {
    const wasmBytes = getSviLinearMemoryWasmBytecode();
    expect(WebAssembly.validate(wasmBytes)).toBe(true);

    const solver = getSharedSviWasmSolver();
    expect(solver.isWasmLinearMemoryActive).toBe(true);

    // Construct an exact arbitrage-free Gatheral Raw SVI slice and verify recovery
    const moneyness = [0.8, 0.88, 0.94, 1.0, 1.06, 1.12, 1.22];
    const logK = moneyness.map((m) => Math.log(m));
    const T = 30 / 365;
    const trueP = { a: 0.018, b: 0.085, rho: -0.42, m: 0.01, sigma: 0.14 };
    const mktIvs = logK.map((k) => {
      const dk = k - trueP.m;
      const w = trueP.a + trueP.b * (trueP.rho * dk + Math.sqrt(dk * dk + trueP.sigma * trueP.sigma));
      return Math.sqrt(w / T);
    });

    const fit = solver.calibrateSlice(logK, mktIvs, T, '30D');
    expect(fit.rmseIv).toBeLessThan(0.01);
    expect(fit.minDurrlemanG).toBeGreaterThan(-1e-3);
    expect(fit.fittedIvs.length).toBe(moneyness.length);

    // Verify full 5x7 surface calibration & SharedArrayBuffer Region 3 round-trip
    const sim = new QuantMarketSimulator('CRYPTO_MAJORS', 2024502090);
    const surf = sim.generateVolatilitySurface('BTCUSDT', 'CALM_EQUILIBRIUM', DEFAULT_SHOCK_STATE);
    const surfaceRes = calibrateSviSurfaceViaWasmLinearMemory({
      moneynessGrid: surf.moneynessGrid,
      maturitiesYears: surf.maturitiesYears,
      maturityLabels: surf.maturityLabels,
      rawIvMatrix: surf.rawIvMatrix,
    });
    expect(surfaceRes.wasmLinearMemoryActive).toBe(true);
    expect(surfaceRes.sviIvMatrix.length).toBe(surf.maturitiesYears.length);

    const views = allocateEigenDeskSharedMemory();
    writeSviSurfaceToSharedMemory(views, {
      moneynessGrid: surf.moneynessGrid,
      maturitiesYears: surf.maturitiesYears,
      rawIvMatrix: surf.rawIvMatrix,
      sviIvMatrix: surfaceRes.sviIvMatrix,
      sliceParams: surfaceRes.slices.map((s) => ({ ...s.params, rmseIv: s.rmseIv })),
      maxResidualPts: 1.2,
      arbFlagCount: 0,
      computeMicros: surfaceRes.computeMicros,
    });

    const readout = readSviSurfaceFromSharedMemory(views);
    expect(readout.rows).toBe(surf.maturitiesYears.length);
    expect(readout.cols).toBe(surf.moneynessGrid.length);
    expect(readout.sviIvMatrix[1][3]).toBeCloseTo(surfaceRes.sviIvMatrix[1][3], 6);
    expect(readout.sliceParams.length).toBe(5);
  });

  test('EigenDeskTelemetryWorkerBridge generates valid worker script and publishes LOB + WASM SVI into SharedArrayBuffer', () => {
    const workerSrc = buildDedicatedMarketWorkerSource(getSviLinearMemoryWasmBytecode());
    expect(workerSrc).toContain('svi_loss_durrleman');
    expect(workerSrc).toContain('Atomics.add');
    expect(() => new Function(workerSrc)).not.toThrow();

    const bridge = new EigenDeskTelemetryWorkerBridge({ symbol: 'BTCUSDT', connectLiveSockets: false });
    const sim = new QuantMarketSimulator('CRYPTO_MAJORS', 2024502090);
    const lob = sim.generateOrderBook('BTCUSDT', 20, 'CALM_EQUILIBRIUM', DEFAULT_SHOCK_STATE);
    bridge.publishOrderBookSnapshot(lob, {
      microPrice: lob.midPrice + 0.25,
      ofi: 5.5,
      orderBookImbalance: 0.12,
      vpin: 0.31,
      isolationAnomalyScore: 0.41,
      bidTotalDepth: 45,
      askTotalDepth: 40,
      microMidDivergenceBps: 0.05,
    });

    const surf = sim.generateVolatilitySurface('BTCUSDT', 'GAMMA_SQUEEZE', DEFAULT_SHOCK_STATE);
    const cal = bridge.calibrateAndPublishSviSurface({
      moneynessGrid: surf.moneynessGrid,
      maturitiesYears: surf.maturitiesYears,
      maturityLabels: surf.maturityLabels,
      rawIvMatrix: surf.rawIvMatrix,
    });
    expect(cal.sviIvMatrix.length).toBe(surf.maturitiesYears.length);

    const telem = bridge.readTelemetryLockFree();
    expect(telem.isSharedMemory).toBe(true);
    expect(telem.wasmSviActive).toBe(true);
    expect(telem.spotMidPrice).toBeCloseTo(lob.midPrice, 4);
    expect(telem.tickSeq).toBeGreaterThanOrEqual(2);

    const sabSvi = bridge.readSviSurfaceLockFree();
    expect(sabSvi.rows).toBe(surf.maturitiesYears.length);
    expect(sabSvi.cols).toBe(surf.moneynessGrid.length);

    bridge.terminate();
  });

  test('Linear-memory WebAssembly flat Isolation Forest validates and separates spoofed LOB anomalies', () => {
    expect(WebAssembly.validate(getIsoForestWasmBytecode())).toBe(true);
    const forest = new WasmFlatIsolationForest(96, 24, 32, 2024502090);
    expect(forest.isWasmActive).toBe(true);

    const normal = forest.scoreAndUpdate([0.08, 0.04, 1.1, 0.05]);
    const spoofed = forest.scoreAndUpdate([5.4, 3.1, 8.8, 4.9]);
    expect(spoofed.score).toBeGreaterThan(normal.score + 0.12);
    expect(spoofed.score).toBeGreaterThan(0.6);
  });
});

