import {
  allocateEigenDeskSharedMemory,
  calibrateEssviSurface,
  calibrateSviAndDetectArbitrage,
  computeDupireLocalVolatility,
  CTRL,
  essviCellDerivatives,
  essviImpliedVol,
  essviTotalVariance,
  EssviParams,
  extractDupireLocalVolSurface,
  getSviLinearMemoryWasmBytecode,
  getZeroCopyEssviSurfaceViews,
  interpolateMonotoneTheta,
  projectMonotoneThetaCurve,
  SAB_REGION_ESSVI_LEN,
  SAB_REGION_ESSVI_OFFSET,
  SAB_REGION_SCRATCH_OFFSET,
  STATUS_BIT,
  verifyEssviStaticArbitrage,
  verifyGridStaticArbitrage,
  writeEssviDupireToSharedMemory,
} from '../index';

const RHO = -0.38;
const ETA = 1.15;
const GAMMA = 0.42;
const MATS = [7, 30, 60, 120, 240].map((d) => d / 365);
const ATM_VOLS = [0.62, 0.58, 0.55, 0.53, 0.52];
const THETAS = MATS.map((T, i) => ATM_VOLS[i] * ATM_VOLS[i] * T);
const LOGK = [-0.45, -0.3, -0.18, -0.08, 0, 0.08, 0.18, 0.3, 0.45];

function syntheticIvChain(): number[][] {
  return MATS.map((T, r) => LOGK.map((k) => essviImpliedVol(k, T, THETAS[r], RHO, ETA, GAMMA)));
}

describe('eSSVI calibration, static arbitrage verification & analytical Dupire local volatility', () => {
  test('WASM module (with eSSVI kernels) validates and eSSVI total variance is exact at the ATM node', () => {
    expect(WebAssembly.validate(getSviLinearMemoryWasmBytecode())).toBe(true);
    for (const th of THETAS) {
      expect(essviTotalVariance(0, th, RHO, ETA, GAMMA)).toBeCloseTo(th, 12);
    }
  });

  test('Joint eSSVI calibration recovers a synthetic chain and satisfies no-arbitrage bounds (even with noisy kinked quotes)', () => {
    const clean = calibrateEssviSurface({ logMoneyness: LOGK, maturitiesYears: MATS, rawIvMatrix: syntheticIvChain() });
    expect(clean.wasmAccelerated).toBe(true);
    expect(clean.rmseIv).toBeLessThan(0.006);
    expect(clean.essviArbitrageReport.isArbitrageFree).toBe(true);
    expect(clean.essviArbitrageReport.minDurrlemanG).toBeGreaterThan(0);
    expect(clean.essviArbitrageReport.minPartialWT).toBeGreaterThan(0);
    for (let r = 1; r < MATS.length; r++) {
      expect(clean.params.thetaCurve[r]).toBeGreaterThan(clean.params.thetaCurve[r - 1]);
    }

    // Inject a wing kink and an inverted calendar slice into the raw quotes
    const noisy = syntheticIvChain();
    noisy[2][1] += 0.06;
    noisy[3][4] = 0.3;
    const fit = calibrateEssviSurface({ logMoneyness: LOGK, maturitiesYears: MATS, rawIvMatrix: noisy });
    expect(fit.essviArbitrageReport.isArbitrageFree).toBe(true);
    expect(fit.essviArbitrageReport.minDurrlemanG).toBeGreaterThan(0);
    expect(fit.essviArbitrageReport.minPartialWT).toBeGreaterThan(0);
    expect(fit.marketArbitrageReport.isArbitrageFree).toBe(false);
    expect(fit.marketArbitrageReport.calendarViolationCount).toBeGreaterThan(0);
    for (const row of fit.essviIvMatrix) for (const iv of row) expect(Number.isFinite(iv)).toBe(true);
  });

  test('Monotone theta projection (PAVA + PCHIP) yields strictly positive slopes and exact knot interpolation', () => {
    const proj = projectMonotoneThetaCurve([0.01, 0.03, 0.025, 0.09, 0.2], MATS);
    for (let r = 1; r < proj.thetaCurve.length; r++) {
      expect(proj.thetaCurve[r]).toBeGreaterThan(proj.thetaCurve[r - 1]);
    }
    for (const d of proj.dThetaDtCurve) expect(d).toBeGreaterThan(0);
    const atKnot = interpolateMonotoneTheta(MATS[2], MATS, proj.thetaCurve, proj.dThetaDtCurve);
    expect(atKnot.theta).toBeCloseTo(proj.thetaCurve[2], 10);
    expect(atKnot.dThetaDt).toBeCloseTo(proj.dThetaDtCurve[2], 10);
  });

  test('Static arbitrage verification flags g(k) < 0 (butterfly) and dw/dT < 0 (calendar) at exact coordinates', () => {
    const dense = [-0.6, -0.5, -0.4, -0.3, -0.2, -0.1, 0, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6];
    const w = MATS.map((_, r) => dense.map((k) => essviTotalVariance(k, THETAS[r], RHO, ETA, GAMMA)));

    const clean = verifyGridStaticArbitrage({ logMoneyness: dense, maturitiesYears: MATS, totalVarianceMatrix: w });
    expect(clean.butterflyViolationCount).toBe(0);
    expect(clean.calendarViolationCount).toBe(0);

    // Concave butterfly spike at (maturity 1, strike index 6)
    const spiked = w.map((row) => row.slice());
    spiked[1][6] += 0.03;
    const bfly = verifyGridStaticArbitrage({ logMoneyness: dense, maturitiesYears: MATS, totalVarianceMatrix: spiked });
    expect(bfly.flaggedNodes.some((n) => n.maturityIndex === 1 && n.strikeIndex === 6 && n.butterflyViolation)).toBe(true);
    expect(bfly.violationHeatmapMatrix[1][6]).toBeGreaterThan(0);
    expect(bfly.durrlemanGMatrix[1][6]).toBeLessThan(0);

    // Inverted calendar slice: maturity 3 total variance below maturity 2
    const inverted = w.map((row) => row.slice());
    inverted[3] = inverted[3].map((v) => v * 0.5);
    const cal = verifyGridStaticArbitrage({ logMoneyness: dense, maturitiesYears: MATS, totalVarianceMatrix: inverted });
    for (let c = 0; c < dense.length; c++) {
      expect(cal.partialWTMatrix[3][c]).toBeLessThan(0);
      expect(cal.violationHeatmapMatrix[3][c]).toBeGreaterThan(0);
    }
    expect(cal.calendarViolationCount).toBeGreaterThanOrEqual(dense.length);
  });

  test('Analytical Dupire local vol: constant-vol surface gives sigma_loc = sigma and eSSVI dw/dT matches central differences', () => {
    const flat: EssviParams = {
      rho: 0,
      eta: 1e-6,
      gamma: 0.5,
      thetaCurve: MATS.map((T) => 0.25 * T),
      dThetaDtCurve: MATS.map(() => 0.25),
      maturitiesYears: MATS,
    };
    for (const T of [0.05, 0.2, 0.5]) {
      for (const strike of [80, 100, 125]) {
        const p = computeDupireLocalVolatility({ spotPrice: 100, strike, maturityYears: T, essviParams: flat });
        expect(Math.abs(p.localVol - 0.5)).toBeLessThan(2e-3);
      }
    }

    const fit = calibrateEssviSurface({ logMoneyness: LOGK, maturitiesYears: MATS, rawIvMatrix: syntheticIvChain() });
    const p = fit.params;
    const T = 0.5 * (MATS[2] + MATS[3]);
    const eps = 1e-6;
    for (const k of [-0.3, 0, 0.3]) {
      const point = computeDupireLocalVolatility({
        spotPrice: 100,
        strike: 100 * Math.exp(k),
        maturityYears: T,
        essviParams: p,
      });
      const up = interpolateMonotoneTheta(T + eps, p.maturitiesYears, p.thetaCurve, p.dThetaDtCurve).theta;
      const dn = interpolateMonotoneTheta(T - eps, p.maturitiesYears, p.thetaCurve, p.dThetaDtCurve).theta;
      const fd =
        (essviTotalVariance(k, up, p.rho, p.eta, p.gamma) - essviTotalVariance(k, dn, p.rho, p.eta, p.gamma)) /
        (2 * eps);
      expect(Math.abs(point.partialWT - fd) / Math.max(1e-9, Math.abs(fd))).toBeLessThan(1e-3);
      expect(Number.isFinite(point.localVol)).toBe(true);
      expect(point.localVol).toBeGreaterThan(0);
    }

    // WASM matrix == JS closed form at maturity knots
    const js = extractDupireLocalVolSurface(LOGK, p);
    for (let r = 0; r < MATS.length; r++) {
      for (let c = 0; c < LOGK.length; c++) {
        const lv = fit.dupireLocalVolMatrix[r][c];
        expect(Number.isFinite(lv)).toBe(true);
        expect(lv).toBeGreaterThan(0);
        expect(Math.abs(lv - js.localVolMatrix[r][c])).toBeLessThan(1e-9);
      }
    }
    // closed-form g matches the exported analytic helper
    const cell = essviCellDerivatives(0.1, THETAS[1], RHO, ETA, GAMMA);
    expect(cell.g).toBeGreaterThan(0);
    expect(verifyEssviStaticArbitrage(LOGK, p).isArbitrageFree).toBe(true);
  });

  test('calibrateSviAndDetectArbitrage attaches eSSVI, Dupire and heatmap matrices of the right shape', () => {
    const moneynessGrid = LOGK.map((k) => Math.exp(k));
    const surface = calibrateSviAndDetectArbitrage({
      symbol: 'BTCUSDT',
      spotPrice: 95000,
      timestamp: 1,
      moneynessGrid,
      maturitiesYears: MATS,
      maturityLabels: ['7D', '30D', '60D', '120D', '240D'],
      rawIvMatrix: syntheticIvChain(),
      feedStatus: 'DETERMINISTIC_QUANT_SIMULATOR',
    });
    expect(surface.essvi).toBeDefined();
    expect(surface.dupireLocalVolMatrix?.length).toBe(MATS.length);
    expect(surface.dupireLocalVolMatrix?.[0].length).toBe(LOGK.length);
    expect(surface.durrlemanGMatrix?.length).toBe(MATS.length);
    expect(surface.arbitrageHeatmapMatrix?.length).toBe(MATS.length);
  });

  test('Zero-copy SharedArrayBuffer views alias the buffer (no copy) and mirror the calibrated surfaces', () => {
    expect(SAB_REGION_ESSVI_OFFSET % 64).toBe(0);
    expect(SAB_REGION_ESSVI_OFFSET + SAB_REGION_ESSVI_LEN * 8).toBeLessThanOrEqual(SAB_REGION_SCRATCH_OFFSET);

    const fit = calibrateEssviSurface({ logMoneyness: LOGK, maturitiesYears: MATS, rawIvMatrix: syntheticIvChain() });
    const views = allocateEigenDeskSharedMemory();
    const seq = writeEssviDupireToSharedMemory(views, fit);
    expect(seq).toBeGreaterThan(0);
    expect(Atomics.load(views.ctrl, CTRL.SEQLOCK) % 2).toBe(0);
    expect((Atomics.load(views.ctrl, CTRL.STATUS_BITS) & STATUS_BIT.ESSVI_DUPIRE) !== 0).toBe(true);

    const zc = getZeroCopyEssviSurfaceViews(views);
    expect(zc.rows).toBe(MATS.length);
    expect(zc.cols).toBe(LOGK.length);
    expect(zc.dupireLocalVolView.buffer).toBe(views.buffer);
    expect(zc.dupireLocalVolView.length).toBe(MATS.length * LOGK.length);
    expect(zc.dupireLocalVolView[2 * LOGK.length + 3]).toBeCloseTo(fit.dupireLocalVolMatrix[2][3], 12);
    expect(zc.impliedVolView[4 * LOGK.length + 4]).toBeCloseTo(fit.essviIvMatrix[4][4], 12);
    expect(zc.header[0]).toBeCloseTo(fit.params.rho, 12);

    // Mutating the typed-array window is visible through the shared region view => truly zero-copy
    zc.arbitrageHeatmapView[0] = 0.77;
    expect(views.essvi[528]).toBeCloseTo(0.77, 12);
  });
});

