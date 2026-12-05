/**
 * EigenDesk / QuantBosphorus — Fixed-Layout Zero-Copy SharedArrayBuffer Memory Map (16,384 Bytes)
 *
 * Enables lock-free, zero-JSON, zero-structured-clone binary telemetry sharing between the
 * dedicated Market Ingestion / Compute Web Worker and the Main UI / Three.js WebGL render loop.
 *
 * Cache-Line Aligned Byte Map (all Float64 regions start on 64-byte boundaries):
 *   Region 0 [    0 ..   127] ( 128 B): Int32Array(32)   — Atomic Control, SeqLock & Status Bitmask
 *   Region 1 [  128 ..   383] ( 256 B): Float64Array(32) — Live Microstructure & Risk Telemetry
 *   Region 2 [  384 ..  1343] ( 960 B): Float64Array(120)— Top-30 Bid [px,qty] + Top-30 Ask [px,qty]
 *   Region 3 [ 1344 ..  3391] (2048 B): Float64Array(256)— Volatility & WASM-Calibrated SVI Matrices
 *   Region 4 [ 3392 ..  8511] (5120 B): Float64Array(640)— eSSVI + Dupire Local Vol + Static-Arbitrage Surfaces
 *   Region 5 [ 8512 .. 16383] (7872 B): Float64Array(984)— Worker <-> WASM Staging Scratch Slab
 */

import { EssviSurfaceResult, OrderBookLevel, SviParams } from './types';

export const EIGENDESK_SAB_BYTES = 16384;

export const SAB_REGION_CTRL_OFFSET = 0;
export const SAB_REGION_CTRL_LEN = 32; // Int32 (128 B)

export const SAB_REGION_TELEM_OFFSET = 128;
export const SAB_REGION_TELEM_LEN = 32; // Float64 (256 B)

export const SAB_REGION_LOB_OFFSET = 384;
export const MAX_SAB_LOB_LEVELS = 30;
export const SAB_REGION_LOB_LEN = MAX_SAB_LOB_LEVELS * 4; // 120 Float64 (960 B)

export const SAB_REGION_SVI_OFFSET = 1344;
export const SAB_REGION_SVI_LEN = 256; // Float64 (2048 B)
export const SAB_SVI_GRID_MAX_COLS = 16;
export const SAB_SVI_GRID_MAX_ROWS = 16;
export const SAB_SVI_MONEYNESS_IDX = 0; // [0..15]
export const SAB_SVI_MATURITY_IDX = 16; // [16..31]
export const SAB_SVI_RAW_IV_IDX = 32; // [32..127] (max 96 cells)
export const SAB_SVI_FIT_IV_IDX = 128; // [128..223] (max 96 cells)
export const SAB_SVI_PARAMS_IDX = 224; // [224..255] (up to 5 slices x 6 scalars: a,b,rho,m,sigma,rmse)
export const SAB_SVI_PARAMS_STRIDE = 6;

export const SAB_REGION_ESSVI_OFFSET = 3392; // 64-byte aligned (53 * 64)
export const SAB_REGION_ESSVI_LEN = 640; // Float64 (5120 B)
export const SAB_ESSVI_MAX_ROWS = 16;
export const SAB_ESSVI_MAX_COLS = 16;
export const SAB_ESSVI_MAX_CELLS = 96;
export const SAB_ESSVI_HEADER_IDX = 0; // [0..15]: rho, eta, gamma, rmseIv, minG, minDwDt, butterflyCount, calendarCount
export const SAB_ESSVI_THETA_IDX = 16; // [16..31]
export const SAB_ESSVI_DTHETA_IDX = 32; // [32..47]
export const SAB_ESSVI_TOTAL_VAR_IDX = 48; // [48..143]
export const SAB_ESSVI_IV_IDX = 144; // [144..239]
export const SAB_ESSVI_LOCAL_VOL_IDX = 240; // [240..335]
export const SAB_ESSVI_G_IDX = 336; // [336..431]
export const SAB_ESSVI_DWDT_IDX = 432; // [432..527]
export const SAB_ESSVI_HEATMAP_IDX = 528; // [528..623]

export const SAB_REGION_SCRATCH_OFFSET = 8512; // 64-byte aligned (133 * 64)
export const SAB_REGION_SCRATCH_LEN = (EIGENDESK_SAB_BYTES - SAB_REGION_SCRATCH_OFFSET) / 8; // 984 Float64

/** Int32 control register indices inside Region 0. */
export const CTRL = {
  SEQLOCK: 0, // Odd = writer active; Even = committed consistent snapshot
  TICK_SEQ: 1, // Monotonic tick sequence number
  STATUS_BITS: 2, // Live connection & engine acceleration bitmask
  CMD_OP: 3, // Main -> Worker command opcode
  CMD_STATE: 4, // 0 = IDLE, 1 = WORK_READY, 2 = RESULT_READY
  SVI_ROWS: 5,
  SVI_COLS: 6,
  LAST_COMPUTE_US: 7,
  WS_FRAMES: 8,
  SPOOF_CODE: 9, // 0=NONE, 1=BID_WALL_SPOOF, 2=ASK_WALL_SPOOF, 3=TOXIC_SWEEP, 4=LIQUIDITY_VACUUM
  BID_COUNT: 10,
  ASK_COUNT: 11,
  ESSVI_ROWS: 12,
  ESSVI_COLS: 13,
} as const;

export const STATUS_BIT = {
  RELAY_WS: 1 << 0,
  BINANCE_SPOT: 1 << 1,
  BINANCE_FUT: 1 << 2,
  DERIBIT_OPT: 1 << 3,
  WASM_SVI: 1 << 4,
  SAB_SHARED: 1 << 5,
  GLOBAL_EXECUTION_PAUSED: 1 << 6,
  ESSVI_DUPIRE: 1 << 7,
} as const;

export const WORKER_CMD = {
  NONE: 0,
  CALIBRATE_SVI_SURFACE: 1,
  SCORE_ISOLATION_FOREST: 2,
  RESET_VPIN: 3,
} as const;

export const SPOOF_CODE_TO_LABEL = [
  'NONE',
  'BID_WALL_SPOOF',
  'ASK_WALL_SPOOF',
  'TOXIC_SWEEP',
  'LIQUIDITY_VACUUM',
] as const;

/** Float64 telemetry register indices inside Region 1. */
export const TELEM = {
  TIMESTAMP_E: 0,
  SPOT_MID: 1,
  MICRO_PRICE: 2,
  SPREAD_BPS: 3,
  OFI: 4,
  OBI: 5,
  VPIN: 6,
  ISO_SCORE: 7,
  BID_DEPTH: 8,
  ASK_DEPTH: 9,
  MICRO_DIV_BPS: 10,
  DERIBIT_INDEX: 11,
  DERIBIT_ATM_IV: 12,
  FUNDING_RATE: 13,
  OPEN_INTEREST_USD: 14,
  LAST_WHALE_USD: 15,
  LAST_WHALE_SIDE: 16, // +1 BUY, -1 SELL, 0 NONE
  SVI_MAX_RESIDUAL_PTS: 17,
  SVI_ARB_COUNT: 18,
  WORKER_LOOP_US: 19,
} as const;

export interface SharedMarketMemoryViews {
  readonly buffer: SharedArrayBuffer | ArrayBuffer;
  readonly isShared: boolean;
  readonly byteLength: number;
  readonly ctrl: Int32Array;
  readonly telem: Float64Array;
  readonly lob: Float64Array;
  readonly svi: Float64Array;
  readonly essvi: Float64Array;
  readonly scratch: Float64Array;
}

export interface LockFreeTelemetrySnapshot {
  tickSeq: number;
  statusBits: number;
  isSharedMemory: boolean;
  wasmSviActive: boolean;
  exchangeTimestampE: number;
  spotMidPrice: number;
  microPrice: number;
  spreadBps: number;
  ofi: number;
  orderBookImbalance: number;
  vpin: number;
  isolationAnomalyScore: number;
  bidTotalDepth: number;
  askTotalDepth: number;
  microMidDivergenceBps: number;
  deribitUnderlyingPrice: number;
  deribitAtmIv: number;
  fundingRate: number;
  openInterestUsd: number;
  lastWhaleTradeNotionalUsd: number;
  lastWhaleTradeSide: 'BUY' | 'SELL' | 'NONE';
  sviMaxResidualPts: number;
  sviArbFlagCount: number;
  workerLoopMicros: number;
  wsFramesProcessed: number;
  spoofAlertLabel: (typeof SPOOF_CODE_TO_LABEL)[number];
  bidCount: number;
  askCount: number;
}

export interface SharedSviSurfaceReadout {
  rows: number;
  cols: number;
  moneynessGrid: number[];
  maturitiesYears: number[];
  rawIvMatrix: number[][];
  sviIvMatrix: number[][];
  sliceParams: Array<SviParams & { rmseIv: number }>;
}

/**
 * Checks whether SharedArrayBuffer + Atomics are safely available in the active runtime
 * (requires COOP: same-origin + COEP: require-corp in browsers; always true in Node 20+).
 */
export function isSharedMemoryAvailable(): boolean {
  if (typeof SharedArrayBuffer === 'undefined' || typeof Atomics === 'undefined') {
    return false;
  }
  try {
    const probe = new SharedArrayBuffer(16);
    const view = new Int32Array(probe);
    Atomics.store(view, 0, 42);
    return Atomics.load(view, 0) === 42;
  } catch {
    return false;
  }
}

/**
 * Wraps an existing SharedArrayBuffer or ArrayBuffer into typed fixed-offset views.
 */
export function createSharedMemoryViews(
  buffer: SharedArrayBuffer | ArrayBuffer,
  isShared: boolean
): SharedMarketMemoryViews {
  if (buffer.byteLength < EIGENDESK_SAB_BYTES) {
    throw new Error(
      `Shared market buffer must be at least ${EIGENDESK_SAB_BYTES} bytes (received ${buffer.byteLength})`
    );
  }
  return {
    buffer,
    isShared,
    byteLength: buffer.byteLength,
    ctrl: new Int32Array(buffer, SAB_REGION_CTRL_OFFSET, SAB_REGION_CTRL_LEN),
    telem: new Float64Array(buffer, SAB_REGION_TELEM_OFFSET, SAB_REGION_TELEM_LEN),
    lob: new Float64Array(buffer, SAB_REGION_LOB_OFFSET, SAB_REGION_LOB_LEN),
    svi: new Float64Array(buffer, SAB_REGION_SVI_OFFSET, SAB_REGION_SVI_LEN),
    essvi: new Float64Array(buffer, SAB_REGION_ESSVI_OFFSET, SAB_REGION_ESSVI_LEN),
    scratch: new Float64Array(buffer, SAB_REGION_SCRATCH_OFFSET, SAB_REGION_SCRATCH_LEN),
  };
}

/**
 * Allocates the 16 KB zero-copy SharedArrayBuffer (or transparent ArrayBuffer fallback
 * when COOP/COEP headers are not present on the host server).
 */
export function allocateEigenDeskSharedMemory(): SharedMarketMemoryViews {
  const shared = isSharedMemoryAvailable();
  const buffer = shared
    ? new SharedArrayBuffer(EIGENDESK_SAB_BYTES)
    : new ArrayBuffer(EIGENDESK_SAB_BYTES);
  const views = createSharedMemoryViews(buffer, shared);
  if (shared) {
    Atomics.or(views.ctrl, CTRL.STATUS_BITS, STATUS_BIT.SAB_SHARED);
  }
  return views;
}

/** Sets or clears the global diagram-suspension bit inside SharedArrayBuffer Region 0. */
export function setGlobalExecutionPausedBit(views: SharedMarketMemoryViews, paused: boolean): void {
  if (views.isShared) {
    if (paused) Atomics.or(views.ctrl, CTRL.STATUS_BITS, STATUS_BIT.GLOBAL_EXECUTION_PAUSED);
    else Atomics.and(views.ctrl, CTRL.STATUS_BITS, ~STATUS_BIT.GLOBAL_EXECUTION_PAUSED);
  } else {
    if (paused) views.ctrl[CTRL.STATUS_BITS] |= STATUS_BIT.GLOBAL_EXECUTION_PAUSED;
    else views.ctrl[CTRL.STATUS_BITS] &= ~STATUS_BIT.GLOBAL_EXECUTION_PAUSED;
  }
}

/** Reads whether the Global Execution Switch has paused background diagrams in SharedArrayBuffer. */
export function isGlobalExecutionPausedInSab(views: SharedMarketMemoryViews): boolean {
  const bits = views.isShared
    ? Atomics.load(views.ctrl, CTRL.STATUS_BITS)
    : views.ctrl[CTRL.STATUS_BITS];
  return (bits & STATUS_BIT.GLOBAL_EXECUTION_PAUSED) !== 0;
}

/** Begins a SeqLock write section (transitions CTRL.SEQLOCK from even -> odd). */
export function beginSeqWrite(views: SharedMarketMemoryViews): void {
  if (views.isShared) {
    Atomics.add(views.ctrl, CTRL.SEQLOCK, 1);
  } else {
    views.ctrl[CTRL.SEQLOCK] += 1;
  }
}

/** Commits a SeqLock write section (transitions CTRL.SEQLOCK from odd -> even & bumps TICK_SEQ). */
export function commitSeqWrite(views: SharedMarketMemoryViews): number {
  if (views.isShared) {
    Atomics.add(views.ctrl, CTRL.SEQLOCK, 1);
    const nextTick = Atomics.add(views.ctrl, CTRL.TICK_SEQ, 1) + 1;
    Atomics.notify(views.ctrl, CTRL.TICK_SEQ, 1);
    return nextTick;
  }
  views.ctrl[CTRL.SEQLOCK] += 1;
  views.ctrl[CTRL.TICK_SEQ] += 1;
  return views.ctrl[CTRL.TICK_SEQ];
}

/**
 * Writes live L2 order book ladders and microstructure telemetry atomically into Region 1 & Region 2.
 */
export function writeLobAndTelemetryToSharedMemory(
  views: SharedMarketMemoryViews,
  payload: {
    exchangeTimestampE: number;
    bids: Array<{ price: number; size: number }>;
    asks: Array<{ price: number; size: number }>;
    spotMidPrice: number;
    microPrice: number;
    spreadBps: number;
    ofi: number;
    orderBookImbalance: number;
    vpin: number;
    isolationAnomalyScore: number;
    bidTotalDepth: number;
    askTotalDepth: number;
    microMidDivergenceBps: number;
    spoofCode?: number;
    workerLoopMicros?: number;
    lastWhaleTradeNotionalUsd?: number;
    lastWhaleTradeSide?: number;
  }
): number {
  beginSeqWrite(views);

  const t = views.telem;
  t[TELEM.TIMESTAMP_E] = payload.exchangeTimestampE;
  t[TELEM.SPOT_MID] = payload.spotMidPrice;
  t[TELEM.MICRO_PRICE] = payload.microPrice;
  t[TELEM.SPREAD_BPS] = payload.spreadBps;
  t[TELEM.OFI] = payload.ofi;
  t[TELEM.OBI] = payload.orderBookImbalance;
  t[TELEM.VPIN] = payload.vpin;
  t[TELEM.ISO_SCORE] = payload.isolationAnomalyScore;
  t[TELEM.BID_DEPTH] = payload.bidTotalDepth;
  t[TELEM.ASK_DEPTH] = payload.askTotalDepth;
  t[TELEM.MICRO_DIV_BPS] = payload.microMidDivergenceBps;
  if (payload.workerLoopMicros !== undefined) {
    t[TELEM.WORKER_LOOP_US] = payload.workerLoopMicros;
  }
  if (payload.lastWhaleTradeNotionalUsd !== undefined) {
    t[TELEM.LAST_WHALE_USD] = payload.lastWhaleTradeNotionalUsd;
  }
  if (payload.lastWhaleTradeSide !== undefined) {
    t[TELEM.LAST_WHALE_SIDE] = payload.lastWhaleTradeSide;
  }

  const bidN = Math.min(MAX_SAB_LOB_LEVELS, payload.bids.length);
  const askN = Math.min(MAX_SAB_LOB_LEVELS, payload.asks.length);
  const lob = views.lob;
  for (let i = 0; i < bidN; i++) {
    lob[i * 2] = payload.bids[i].price;
    lob[i * 2 + 1] = payload.bids[i].size;
  }
  const askBase = MAX_SAB_LOB_LEVELS * 2;
  for (let i = 0; i < askN; i++) {
    lob[askBase + i * 2] = payload.asks[i].price;
    lob[askBase + i * 2 + 1] = payload.asks[i].size;
  }

  views.ctrl[CTRL.BID_COUNT] = bidN;
  views.ctrl[CTRL.ASK_COUNT] = askN;
  if (payload.spoofCode !== undefined) {
    views.ctrl[CTRL.SPOOF_CODE] = payload.spoofCode;
  }

  return commitSeqWrite(views);
}

/**
 * Writes raw & WASM-calibrated SVI volatility surface matrices directly into Region 3.
 */
export function writeSviSurfaceToSharedMemory(
  views: SharedMarketMemoryViews,
  payload: {
    moneynessGrid: number[];
    maturitiesYears: number[];
    rawIvMatrix: number[][];
    sviIvMatrix: number[][];
    sliceParams: Array<SviParams & { rmseIv: number }>;
    maxResidualPts?: number;
    arbFlagCount?: number;
    computeMicros?: number;
  }
): number {
  const rows = Math.min(SAB_SVI_GRID_MAX_ROWS, payload.maturitiesYears.length);
  const cols = Math.min(SAB_SVI_GRID_MAX_COLS, payload.moneynessGrid.length);
  if (rows * cols > 96) {
    throw new Error(`SVI grid ${rows}x${cols} exceeds SharedArrayBuffer 96-cell slot capacity.`);
  }

  beginSeqWrite(views);

  const s = views.svi;
  for (let c = 0; c < cols; c++) s[SAB_SVI_MONEYNESS_IDX + c] = payload.moneynessGrid[c];
  for (let r = 0; r < rows; r++) s[SAB_SVI_MATURITY_IDX + r] = payload.maturitiesYears[r];

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      s[SAB_SVI_RAW_IV_IDX + r * cols + c] = payload.rawIvMatrix[r]?.[c] ?? 0;
      s[SAB_SVI_FIT_IV_IDX + r * cols + c] = payload.sviIvMatrix[r]?.[c] ?? 0;
    }
  }

  const maxParamSlices = Math.min(5, payload.sliceParams.length);
  for (let r = 0; r < maxParamSlices; r++) {
    const p = payload.sliceParams[r];
    const base = SAB_SVI_PARAMS_IDX + r * SAB_SVI_PARAMS_STRIDE;
    s[base] = p.a;
    s[base + 1] = p.b;
    s[base + 2] = p.rho;
    s[base + 3] = p.m;
    s[base + 4] = p.sigma;
    s[base + 5] = p.rmseIv;
  }

  views.ctrl[CTRL.SVI_ROWS] = rows;
  views.ctrl[CTRL.SVI_COLS] = cols;
  if (payload.maxResidualPts !== undefined) {
    views.telem[TELEM.SVI_MAX_RESIDUAL_PTS] = payload.maxResidualPts;
  }
  if (payload.arbFlagCount !== undefined) {
    views.telem[TELEM.SVI_ARB_COUNT] = payload.arbFlagCount;
  }
  if (payload.computeMicros !== undefined) {
    views.ctrl[CTRL.LAST_COMPUTE_US] = Math.max(1, Math.round(payload.computeMicros));
  }

  return commitSeqWrite(views);
}

/** Zero-copy Float64Array windows over the eSSVI region (all backed directly by `views.buffer`). */
export interface ZeroCopyEssviSurfaceViews {
  rows: number;
  cols: number;
  header: Float64Array; // rho, eta, gamma, rmseIv, minG, minDwDt, butterflyCount, calendarCount
  thetaView: Float64Array;
  dThetaDtView: Float64Array;
  totalVarianceView: Float64Array;
  impliedVolView: Float64Array;
  dupireLocalVolView: Float64Array;
  durrlemanGView: Float64Array;
  partialWTView: Float64Array;
  arbitrageHeatmapView: Float64Array;
}

/**
 * Writes the calibrated eSSVI surface, analytical Dupire local vol, Durrleman g, dw/dT and the
 * arbitrage violation heatmap into Region 4 under a SeqLock write section (row-major, stride = cols).
 */
export function writeEssviDupireToSharedMemory(
  views: SharedMarketMemoryViews,
  essvi: EssviSurfaceResult
): number {
  const rows = Math.min(SAB_ESSVI_MAX_ROWS, essvi.essviIvMatrix.length);
  const cols = Math.min(SAB_ESSVI_MAX_COLS, essvi.essviIvMatrix[0]?.length ?? 0);
  if (rows * cols > SAB_ESSVI_MAX_CELLS) {
    throw new Error(`eSSVI grid ${rows}x${cols} exceeds SharedArrayBuffer 96-cell slot capacity.`);
  }
  beginSeqWrite(views);
  const e = views.essvi;
  const h = SAB_ESSVI_HEADER_IDX;
  e[h] = essvi.params.rho;
  e[h + 1] = essvi.params.eta;
  e[h + 2] = essvi.params.gamma;
  e[h + 3] = essvi.rmseIv;
  e[h + 4] = essvi.marketArbitrageReport.minDurrlemanG;
  e[h + 5] = essvi.marketArbitrageReport.minPartialWT;
  e[h + 6] = essvi.marketArbitrageReport.butterflyViolationCount;
  e[h + 7] = essvi.marketArbitrageReport.calendarViolationCount;
  for (let r = 0; r < rows; r++) {
    e[SAB_ESSVI_THETA_IDX + r] = essvi.params.thetaCurve[r] ?? 0;
    e[SAB_ESSVI_DTHETA_IDX + r] = essvi.params.dThetaDtCurve[r] ?? 0;
    for (let c = 0; c < cols; c++) {
      const i = r * cols + c;
      e[SAB_ESSVI_TOTAL_VAR_IDX + i] = essvi.essviTotalVarianceMatrix[r]?.[c] ?? 0;
      e[SAB_ESSVI_IV_IDX + i] = essvi.essviIvMatrix[r]?.[c] ?? 0;
      e[SAB_ESSVI_LOCAL_VOL_IDX + i] = essvi.dupireLocalVolMatrix[r]?.[c] ?? 0;
      e[SAB_ESSVI_G_IDX + i] = essvi.marketArbitrageReport.durrlemanGMatrix[r]?.[c] ?? 1;
      e[SAB_ESSVI_DWDT_IDX + i] = essvi.marketArbitrageReport.partialWTMatrix[r]?.[c] ?? 0;
      e[SAB_ESSVI_HEATMAP_IDX + i] = essvi.marketArbitrageReport.violationHeatmapMatrix[r]?.[c] ?? 0;
    }
  }
  views.ctrl[CTRL.ESSVI_ROWS] = rows;
  views.ctrl[CTRL.ESSVI_COLS] = cols;
  if (views.isShared) Atomics.or(views.ctrl, CTRL.STATUS_BITS, STATUS_BIT.ESSVI_DUPIRE);
  else views.ctrl[CTRL.STATUS_BITS] |= STATUS_BIT.ESSVI_DUPIRE;
  return commitSeqWrite(views);
}

/**
 * Returns Float64Array windows that alias `views.buffer` directly (no copy, no JSON, no structured clone),
 * sized to the currently committed rows x cols grid.
 */
export function getZeroCopyEssviSurfaceViews(views: SharedMarketMemoryViews): ZeroCopyEssviSurfaceViews {
  const rows = Math.min(
    SAB_ESSVI_MAX_ROWS,
    Math.max(0, views.isShared ? Atomics.load(views.ctrl, CTRL.ESSVI_ROWS) : views.ctrl[CTRL.ESSVI_ROWS])
  );
  const cols = Math.min(
    SAB_ESSVI_MAX_COLS,
    Math.max(0, views.isShared ? Atomics.load(views.ctrl, CTRL.ESSVI_COLS) : views.ctrl[CTRL.ESSVI_COLS])
  );
  const cells = Math.min(SAB_ESSVI_MAX_CELLS, rows * cols);
  const at = (idx: number, len: number): Float64Array =>
    new Float64Array(views.buffer, SAB_REGION_ESSVI_OFFSET + idx * 8, len);
  return {
    rows,
    cols,
    header: at(SAB_ESSVI_HEADER_IDX, 8),
    thetaView: at(SAB_ESSVI_THETA_IDX, rows),
    dThetaDtView: at(SAB_ESSVI_DTHETA_IDX, rows),
    totalVarianceView: at(SAB_ESSVI_TOTAL_VAR_IDX, cells),
    impliedVolView: at(SAB_ESSVI_IV_IDX, cells),
    dupireLocalVolView: at(SAB_ESSVI_LOCAL_VOL_IDX, cells),
    durrlemanGView: at(SAB_ESSVI_G_IDX, cells),
    partialWTView: at(SAB_ESSVI_DWDT_IDX, cells),
    arbitrageHeatmapView: at(SAB_ESSVI_HEATMAP_IDX, cells),
  };
}

/**
 * Optimistic lock-free SeqLock read for the main UI / Three.js requestAnimationFrame loop.
 * Never blocks; retries at most 4 times if the Worker is mid-commit.
 */
export function readTelemetryLockFree(views: SharedMarketMemoryViews): LockFreeTelemetrySnapshot {
  const loadCtrl = (idx: number): number =>
    views.isShared ? Atomics.load(views.ctrl, idx) : views.ctrl[idx];

  let out: LockFreeTelemetrySnapshot | null = null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const seq1 = loadCtrl(CTRL.SEQLOCK);
    if ((seq1 & 1) === 1 && views.isShared) continue;

    const t = views.telem;
    const statusBits = loadCtrl(CTRL.STATUS_BITS);
    const spoofIdx = loadCtrl(CTRL.SPOOF_CODE);
    const whaleSideRaw = t[TELEM.LAST_WHALE_SIDE];

    out = {
      tickSeq: loadCtrl(CTRL.TICK_SEQ),
      statusBits,
      isSharedMemory: views.isShared,
      wasmSviActive: (statusBits & STATUS_BIT.WASM_SVI) !== 0,
      exchangeTimestampE: t[TELEM.TIMESTAMP_E],
      spotMidPrice: t[TELEM.SPOT_MID],
      microPrice: t[TELEM.MICRO_PRICE],
      spreadBps: t[TELEM.SPREAD_BPS],
      ofi: t[TELEM.OFI],
      orderBookImbalance: t[TELEM.OBI],
      vpin: t[TELEM.VPIN],
      isolationAnomalyScore: t[TELEM.ISO_SCORE],
      bidTotalDepth: t[TELEM.BID_DEPTH],
      askTotalDepth: t[TELEM.ASK_DEPTH],
      microMidDivergenceBps: t[TELEM.MICRO_DIV_BPS],
      deribitUnderlyingPrice: t[TELEM.DERIBIT_INDEX],
      deribitAtmIv: t[TELEM.DERIBIT_ATM_IV],
      fundingRate: t[TELEM.FUNDING_RATE],
      openInterestUsd: t[TELEM.OPEN_INTEREST_USD],
      lastWhaleTradeNotionalUsd: t[TELEM.LAST_WHALE_USD],
      lastWhaleTradeSide: whaleSideRaw > 0 ? 'BUY' : whaleSideRaw < 0 ? 'SELL' : 'NONE',
      sviMaxResidualPts: t[TELEM.SVI_MAX_RESIDUAL_PTS],
      sviArbFlagCount: t[TELEM.SVI_ARB_COUNT],
      workerLoopMicros: t[TELEM.WORKER_LOOP_US],
      wsFramesProcessed: loadCtrl(CTRL.WS_FRAMES),
      spoofAlertLabel: SPOOF_CODE_TO_LABEL[spoofIdx] || 'NONE',
      bidCount: loadCtrl(CTRL.BID_COUNT),
      askCount: loadCtrl(CTRL.ASK_COUNT),
    };

    const seq2 = loadCtrl(CTRL.SEQLOCK);
    if (seq1 === seq2) break;
  }

  return (
    out || {
      tickSeq: 0,
      statusBits: 0,
      isSharedMemory: views.isShared,
      wasmSviActive: false,
      exchangeTimestampE: 0,
      spotMidPrice: 0,
      microPrice: 0,
      spreadBps: 0,
      ofi: 0,
      orderBookImbalance: 0,
      vpin: 0,
      isolationAnomalyScore: 0,
      bidTotalDepth: 0,
      askTotalDepth: 0,
      microMidDivergenceBps: 0,
      deribitUnderlyingPrice: 0,
      deribitAtmIv: 0,
      fundingRate: 0,
      openInterestUsd: 0,
      lastWhaleTradeNotionalUsd: 0,
      lastWhaleTradeSide: 'NONE',
      sviMaxResidualPts: 0,
      sviArbFlagCount: 0,
      workerLoopMicros: 0,
      wsFramesProcessed: 0,
      spoofAlertLabel: 'NONE',
      bidCount: 0,
      askCount: 0,
    }
  );
}

/**
 * Zero-copy lock-free readout of top-N L2 bid/ask levels from Region 2.
 */
export function readLobFromSharedMemory(views: SharedMarketMemoryViews): {
  bids: OrderBookLevel[];
  asks: OrderBookLevel[];
} {
  const loadCtrl = (idx: number): number =>
    views.isShared ? Atomics.load(views.ctrl, idx) : views.ctrl[idx];

  const bids: OrderBookLevel[] = [];
  const asks: OrderBookLevel[] = [];

  for (let attempt = 0; attempt < 4; attempt++) {
    const seq1 = loadCtrl(CTRL.SEQLOCK);
    if ((seq1 & 1) === 1 && views.isShared) continue;

    bids.length = 0;
    asks.length = 0;
    const bidN = Math.min(MAX_SAB_LOB_LEVELS, Math.max(0, loadCtrl(CTRL.BID_COUNT)));
    const askN = Math.min(MAX_SAB_LOB_LEVELS, Math.max(0, loadCtrl(CTRL.ASK_COUNT)));
    const lob = views.lob;
    let cumBid = 0;
    for (let i = 0; i < bidN; i++) {
      const price = lob[i * 2];
      const size = lob[i * 2 + 1];
      cumBid += size;
      bids.push({ price, size, cumulative: cumBid });
    }
    const askBase = MAX_SAB_LOB_LEVELS * 2;
    let cumAsk = 0;
    for (let i = 0; i < askN; i++) {
      const price = lob[askBase + i * 2];
      const size = lob[askBase + i * 2 + 1];
      cumAsk += size;
      asks.push({ price, size, cumulative: cumAsk });
    }

    if (seq1 === loadCtrl(CTRL.SEQLOCK)) break;
  }

  return { bids, asks };
}

/**
 * Lock-free readout of the WASM-calibrated SVI volatility surface from Region 3.
 */
export function readSviSurfaceFromSharedMemory(
  views: SharedMarketMemoryViews
): SharedSviSurfaceReadout {
  const loadCtrl = (idx: number): number =>
    views.isShared ? Atomics.load(views.ctrl, idx) : views.ctrl[idx];

  let result: SharedSviSurfaceReadout = {
    rows: 0,
    cols: 0,
    moneynessGrid: [],
    maturitiesYears: [],
    rawIvMatrix: [],
    sviIvMatrix: [],
    sliceParams: [],
  };

  for (let attempt = 0; attempt < 4; attempt++) {
    const seq1 = loadCtrl(CTRL.SEQLOCK);
    if ((seq1 & 1) === 1 && views.isShared) continue;

    const rows = Math.min(SAB_SVI_GRID_MAX_ROWS, Math.max(0, loadCtrl(CTRL.SVI_ROWS)));
    const cols = Math.min(SAB_SVI_GRID_MAX_COLS, Math.max(0, loadCtrl(CTRL.SVI_COLS)));
    const s = views.svi;

    const moneynessGrid: number[] = [];
    for (let c = 0; c < cols; c++) moneynessGrid.push(s[SAB_SVI_MONEYNESS_IDX + c]);
    const maturitiesYears: number[] = [];
    for (let r = 0; r < rows; r++) maturitiesYears.push(s[SAB_SVI_MATURITY_IDX + r]);

    const rawIvMatrix: number[][] = [];
    const sviIvMatrix: number[][] = [];
    for (let r = 0; r < rows; r++) {
      const rawRow: number[] = [];
      const fitRow: number[] = [];
      for (let c = 0; c < cols; c++) {
        rawRow.push(s[SAB_SVI_RAW_IV_IDX + r * cols + c]);
        fitRow.push(s[SAB_SVI_FIT_IV_IDX + r * cols + c]);
      }
      rawIvMatrix.push(rawRow);
      sviIvMatrix.push(fitRow);
    }

    const sliceParams: Array<SviParams & { rmseIv: number }> = [];
    const paramSlices = Math.min(5, rows);
    for (let r = 0; r < paramSlices; r++) {
      const base = SAB_SVI_PARAMS_IDX + r * SAB_SVI_PARAMS_STRIDE;
      sliceParams.push({
        a: s[base],
        b: s[base + 1],
        rho: s[base + 2],
        m: s[base + 3],
        sigma: s[base + 4],
        rmseIv: s[base + 5],
      });
    }

    result = {
      rows,
      cols,
      moneynessGrid,
      maturitiesYears,
      rawIvMatrix,
      sviIvMatrix,
      sliceParams,
    };

    if (seq1 === loadCtrl(CTRL.SEQLOCK)) break;
  }

  return result;
}

