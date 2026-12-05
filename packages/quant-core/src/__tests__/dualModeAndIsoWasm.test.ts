import {
  allocateEigenDeskSharedMemory,
  bindExecutionSharedMemory,
  deployIcebergOrder,
  getExecutionCockpitState,
  getIsoForestWasmBytecode,
  isSharedExecutionModeActive,
  resetKillSwitch,
  setSviThreshold,
  TELEM,
  toggleExecutionMode,
  triggerKillSwitch,
  updateRiskLimits,
  WasmFlatIsolationForest,
} from '../index';

describe('Dual-Mode Adaptive Cockpit Lifecycle & Linear-Memory WASM Flat Isolation Forest', () => {
  test('ExecutionModeController synchronizes Execution Mode, Risk Limits, Iceberg Orders & Kill Switch into SharedArrayBuffer', () => {
    const views = allocateEigenDeskSharedMemory();
    bindExecutionSharedMemory(views);
    resetKillSwitch();
    toggleExecutionMode(false);

    expect(isSharedExecutionModeActive(views)).toBe(false);
    expect(getExecutionCockpitState().executionMode).toBe(false);

    // Flip to Combat Mode (0-GPU)
    const onState = toggleExecutionMode(true);
    expect(onState.executionMode).toBe(true);
    expect(isSharedExecutionModeActive(views)).toBe(true);

    // Deterministic AI tool-call hooks: setSviThreshold & updateRiskLimits
    setSviThreshold(3.2);
    updateRiskLimits({ maxDrawdownUsd: 15000, vpinCutThreshold: 0.82, orderSizeScale: 0.5 });
    expect(views.telem[TELEM.SVI_THRESHOLD_PTS]).toBeCloseTo(3.2, 6);
    expect(views.telem[TELEM.MAX_DRAWDOWN_LIMIT_USD]).toBeCloseTo(15000, 6);

    // Passive iceberg deployment with 0.5x scaling
    const fill = deployIcebergOrder({ side: 'BUY', totalQty: 1.0, clipQty: 0.2, refPrice: 95000 });
    expect(fill.accepted).toBe(true);
    expect(fill.executedQty).toBeCloseTo(0.5, 6);
    expect(fill.slices).toBe(3);
    expect(views.telem[TELEM.ACTIVE_POS_QTY]).toBeCloseTo(0.5, 4);

    // Kill Switch flattens position and blocks subsequent orders
    const tripped = triggerKillSwitch('TEST_CIRCUIT_BREAKER');
    expect(tripped.killSwitchTripped).toBe(true);
    expect(tripped.activePositionQty).toBe(0);
    const blocked = deployIcebergOrder({ side: 'SELL', totalQty: 0.5, clipQty: 0.1, refPrice: 95000 });
    expect(blocked.accepted).toBe(false);

    // Cleanly restore Analysis Mode & re-arm router
    resetKillSwitch();
    toggleExecutionMode(false);
    expect(isSharedExecutionModeActive(views)).toBe(false);
    bindExecutionSharedMemory(null);
  });

  test('Linear-memory WebAssembly flat Isolation Forest validates and separates spoofed LOB anomalies from calm books', () => {
    const bytes = getIsoForestWasmBytecode();
    expect(WebAssembly.validate(bytes)).toBe(true);

    const forest = new WasmFlatIsolationForest(96, 24, 32, 2024502090);
    expect(forest.isWasmActive).toBe(true);

    const normal = forest.scoreAndUpdate([0.08, 0.04, 1.1, 0.05]);
    const spoofed = forest.scoreAndUpdate([5.4, 3.1, 8.8, 4.9]);

    expect(normal.score).toBeGreaterThanOrEqual(0);
    expect(normal.score).toBeLessThanOrEqual(1);
    expect(spoofed.score).toBeGreaterThan(normal.score + 0.12);
    expect(spoofed.score).toBeGreaterThan(0.6);
  });
});

