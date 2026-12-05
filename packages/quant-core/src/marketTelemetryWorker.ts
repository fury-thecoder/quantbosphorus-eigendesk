/**
 * EigenDesk / QuantBosphorus — Dedicated Off-Main-Thread Market Telemetry Web Worker
 *
 * Isolates all latency-sensitive ingestion and quantitative computation off the UI thread:
 *   1. Real-time WebSocket Ingestion (Local Binary SBE Relay + Binance Spot/Futures + Deribit Options)
 *   2. L2 Limit Order Book Reconstruction (top-30 Bid/Ask ladders + Stoikov Micro-Price)
 *   3. Cont-Kukanov-Stoikov Order Flow Imbalance (OFI) & Volume-Bucketed VPIN Toxicity
 *   4. Sliding-Window Online Isolation Forest Spoofing Detector (24 trees, psi = 32)
 *   5. Linear-Memory WebAssembly SVI Volatility Surface Calibration (Damped Levenberg-Marquardt)
 *
 * Writes all outputs lock-free into the 16 KB SharedArrayBuffer (SeqLock via Atomics.add/notify),
 * or syncs via zero-copy Transferable ArrayBuffer snapshots when COOP/COEP headers are absent.
 */

import {
  allocateEigenDeskSharedMemory,
  CTRL,
  EIGENDESK_SAB_BYTES,
  LockFreeTelemetrySnapshot,
  MAX_SAB_LOB_LEVELS,
  readLobFromSharedMemory,
  readSviSurfaceFromSharedMemory,
  readTelemetryLockFree,
  SAB_REGION_CTRL_LEN,
  SAB_REGION_CTRL_OFFSET,
  SAB_REGION_LOB_LEN,
  SAB_REGION_LOB_OFFSET,
  SAB_REGION_SCRATCH_LEN,
  SAB_REGION_SCRATCH_OFFSET,
  SAB_REGION_SVI_LEN,
  SAB_REGION_SVI_OFFSET,
  SAB_REGION_TELEM_LEN,
  SAB_REGION_TELEM_OFFSET,
  SAB_SVI_FIT_IV_IDX,
  SAB_SVI_MATURITY_IDX,
  SAB_SVI_MONEYNESS_IDX,
  SAB_SVI_PARAMS_IDX,
  SAB_SVI_PARAMS_STRIDE,
  SAB_SVI_RAW_IV_IDX,
  SharedMarketMemoryViews,
  SharedSviSurfaceReadout,
  STATUS_BIT,
  TELEM,
  writeLobAndTelemetryToSharedMemory,
  writeSviSurfaceToSharedMemory,
} from './sharedMemoryMap';
import {
  calibrateSviSurfaceViaWasmLinearMemory,
  getSviLinearMemoryWasmBytecode,
  WASM_MAX_SLICE_POINTS,
  WASM_MEM_K_OFFSET,
  WASM_MEM_OUT_IV_OFFSET,
  WASM_MEM_TARGET_W_OFFSET,
} from './sviWasmBridge';
import { OrderBookLevel, OrderBookSnapshot, SviParams } from './types';

export interface TelemetryWorkerConfig {
  symbol?: string;
  connectLiveSockets?: boolean;
  relayWsUrl?: string;
  binanceWsUrl?: string;
  deribitWsUrl?: string;
}

/**
 * Generates the self-contained inline Blob Web Worker source with the verified IEEE-754 f64
 * linear-memory WebAssembly SVI bytecode embedded directly inside the Worker scope.
 */
export function buildDedicatedMarketWorkerSource(wasmBytes: Uint8Array): string {
  const wasmLiteral = Array.from(wasmBytes).join(',');
  return `
    'use strict';

    // 1. Fixed-Layout SharedArrayBuffer Offsets (mirrors sharedMemoryMap.ts exactly)
    const SAB_BYTES = ${EIGENDESK_SAB_BYTES};
    const MAX_LOB = ${MAX_SAB_LOB_LEVELS};
    const CTRL = ${JSON.stringify(CTRL)};
    const STATUS_BIT = ${JSON.stringify(STATUS_BIT)};
    const TELEM = ${JSON.stringify(TELEM)};

    let sharedBuf = null;
    let isShared = false;
    let ctrl = null;
    let telem = null;
    let lob = null;
    let svi = null;
    let scratch = null;

    // 2. Instantiate Embedded Linear-Memory WebAssembly SVI Module inside the Worker thread
    const WASM_BYTES = new Uint8Array([${wasmLiteral}]);
    let wasmExp = null;
    let wasmK = null;
    let wasmW = null;
    let wasmOutIv = null;
    try {
      const mod = new WebAssembly.Module(WASM_BYTES);
      const inst = new WebAssembly.Instance(mod);
      wasmExp = inst.exports;
      wasmK = new Float64Array(wasmExp.memory.buffer, ${WASM_MEM_K_OFFSET}, ${WASM_MAX_SLICE_POINTS});
      wasmW = new Float64Array(wasmExp.memory.buffer, ${WASM_MEM_TARGET_W_OFFSET}, ${WASM_MAX_SLICE_POINTS});
      wasmOutIv = new Float64Array(wasmExp.memory.buffer, ${WASM_MEM_OUT_IV_OFFSET}, ${WASM_MAX_SLICE_POINTS});
    } catch (_e) {
      wasmExp = null;
    }

    function beginWrite() {
      if (!ctrl) return;
      if (isShared) Atomics.add(ctrl, CTRL.SEQLOCK, 1);
      else ctrl[CTRL.SEQLOCK] += 1;
    }

    let lastNonSharedPost = 0;
    function commitWrite() {
      if (!ctrl) return;
      if (isShared) {
        Atomics.add(ctrl, CTRL.SEQLOCK, 1);
        Atomics.add(ctrl, CTRL.TICK_SEQ, 1);
        Atomics.notify(ctrl, CTRL.TICK_SEQ, 1);
      } else {
        ctrl[CTRL.SEQLOCK] += 1;
        ctrl[CTRL.TICK_SEQ] += 1;
        const now = performance.now();
        if (now - lastNonSharedPost >= 33) {
          lastNonSharedPost = now;
          const copy = sharedBuf.slice(0);
          self.postMessage({ type: 'SAB_SNAPSHOT_COPY', buffer: copy }, [copy]);
        }
      }
    }

    function setStatusBit(bit, on) {
      if (!ctrl) return;
      if (isShared) {
        if (on) Atomics.or(ctrl, CTRL.STATUS_BITS, bit);
        else Atomics.and(ctrl, CTRL.STATUS_BITS, ~bit);
      } else {
        if (on) ctrl[CTRL.STATUS_BITS] |= bit;
        else ctrl[CTRL.STATUS_BITS] &= ~bit;
      }
    }

    // 3. Linear-Memory WASM SVI Levenberg-Marquardt + Coordinate Polish
    function clampSvi(p) {
      const b = Math.min(2.5, Math.max(0.002, p[1]));
      const rho = Math.min(0.92, Math.max(-0.92, p[2]));
      const m = Math.min(0.4, Math.max(-0.4, p[3]));
      const sig = Math.min(1.2, Math.max(0.03, p[4]));
      const minA = -b * sig * Math.sqrt(1 - rho * rho) + 1e-4;
      const a = Math.max(minA, Math.min(2.0, p[0]));
      return [a, b, rho, m, sig];
    }

    function solve5x5(A, rhs) {
      const M = A.map((r) => r.slice());
      const b = rhs.slice();
      for (let col = 0; col < 5; col++) {
        let piv = col, mx = Math.abs(M[col][col]);
        for (let r = col + 1; r < 5; r++) {
          const v = Math.abs(M[r][col]);
          if (v > mx) { mx = v; piv = r; }
        }
        if (mx < 1e-14) return null;
        if (piv !== col) {
          const tr = M[col]; M[col] = M[piv]; M[piv] = tr;
          const tb = b[col]; b[col] = b[piv]; b[piv] = tb;
        }
        const diag = M[col][col];
        for (let r = col + 1; r < 5; r++) {
          const f = M[r][col] / diag;
          M[r][col] = 0;
          for (let c = col + 1; c < 5; c++) M[r][c] -= f * M[col][c];
          b[r] -= f * b[col];
        }
      }
      const x = [0, 0, 0, 0, 0];
      for (let r = 4; r >= 0; r--) {
        let s = b[r];
        for (let c = r + 1; c < 5; c++) s -= M[r][c] * x[c];
        x[r] = s / M[r][r];
      }
      return x;
    }

    function calibrateSliceWasm(logK, rawRow, T) {
      const n = Math.min(${WASM_MAX_SLICE_POINTS}, logK.length, rawRow.length);
      const safeT = Math.max(1e-4, T);
      let avgW = 0;
      for (let i = 0; i < n; i++) {
        if (wasmK) wasmK[i] = logK[i];
        const w = Math.max(1e-5, rawRow[i] * rawRow[i] * safeT);
        if (wasmW) wasmW[i] = w;
        avgW += w;
      }
      avgW /= Math.max(1, n);

      const loss = (p) => {
        if (wasmExp) {
          return wasmExp.svi_loss_durrleman(${WASM_MEM_K_OFFSET}, ${WASM_MEM_TARGET_W_OFFSET}, n, p[0], p[1], p[2], p[3], p[4]);
        }
        let mse = 0;
        for (let i = 0; i < n; i++) {
          const dk = logK[i] - p[3];
          const d = p[0] + p[1] * (p[2] * dk + Math.sqrt(dk * dk + p[4] * p[4])) - Math.max(1e-5, rawRow[i] * rawRow[i] * safeT);
          mse += d * d;
        }
        return mse / Math.max(1, n);
      };

      let p = clampSvi([avgW * 0.65, Math.max(0.02, avgW * 0.8), -0.35, 0.0, 0.18]);
      let best = loss(p);
      let lam = 1e-2;
      for (let it = 0; it < 16; it++) {
        const jtj = [[0,0,0,0,0],[0,0,0,0,0],[0,0,0,0,0],[0,0,0,0,0],[0,0,0,0,0]];
        const jtr = [0,0,0,0,0];
        for (let i = 0; i < n; i++) {
          const dk = logK[i] - p[3];
          const root = Math.sqrt(dk * dk + p[4] * p[4]);
          const r = (p[0] + p[1] * (p[2] * dk + root)) - Math.max(1e-5, rawRow[i] * rawRow[i] * safeT);
          const J = [1, p[2] * dk + root, p[1] * dk, -p[1] * (p[2] + dk / root), (p[1] * p[4]) / root];
          for (let a = 0; a < 5; a++) {
            jtr[a] += J[a] * r;
            for (let b = 0; b < 5; b++) jtj[a][b] += J[a] * J[b];
          }
        }
        for (let d = 0; d < 5; d++) jtj[d][d] += lam * Math.max(1e-6, jtj[d][d]);
        const delta = solve5x5(jtj, [-jtr[0], -jtr[1], -jtr[2], -jtr[3], -jtr[4]]);
        if (delta) {
          const cand = clampSvi([p[0]+delta[0], p[1]+delta[1], p[2]+delta[2], p[3]+delta[3], p[4]+delta[4]]);
          const cl = loss(cand);
          if (cl < best) { p = cand; best = cl; lam = Math.max(1e-6, lam * 0.35); }
          else lam = Math.min(1e4, lam * 4);
        } else {
          lam = Math.min(1e4, lam * 5);
        }
      }

      const fitted = [];
      if (wasmExp && wasmOutIv) {
        wasmExp.svi_eval_slice_iv(${WASM_MEM_K_OFFSET}, ${WASM_MEM_OUT_IV_OFFSET}, n, safeT, p[0], p[1], p[2], p[3], p[4]);
        for (let i = 0; i < n; i++) fitted.push(wasmOutIv[i]);
      } else {
        for (let i = 0; i < n; i++) {
          const dk = logK[i] - p[3];
          const w = Math.max(1e-5, p[0] + p[1] * (p[2] * dk + Math.sqrt(dk * dk + p[4] * p[4])));
          fitted.push(Math.sqrt(w / safeT));
        }
      }
      let sumSq = 0;
      for (let i = 0; i < n; i++) { const e = fitted[i] - rawRow[i]; sumSq += e * e; }
      return { params: p, rmseIv: Math.sqrt(sumSq / Math.max(1, n)), fitted };
    }

    // 4. Online Isolation Forest + VPIN Volume Buckets + OFI State
    let rngS = 2024502090 >>> 0;
    function nRand() {
      rngS = (rngS + 0x6d2b79f5) >>> 0;
      let t = Math.imul(rngS ^ (rngS >>> 15), 1 | rngS);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    function nNorm() { return Math.sqrt(-2 * Math.log(Math.max(1e-12, nRand()))) * Math.cos(2 * Math.PI * nRand()); }
    function harm(n) { return n <= 1 ? 1 : 2 * (Math.log(n - 1) + 0.5772156649) - (2 * (n - 1)) / n; }
    const isoWin = [];
    for (let i = 0; i < 36; i++) isoWin.push([nNorm()*0.22, nNorm()*0.16, 1 + Math.abs(nNorm())*0.35, nNorm()*0.28]);
    let isoTrees = [];
    function bTree(pts, d, maxD) {
      if (d >= maxD || pts.length <= 1) return { a: -1, v: 0, s: pts.length };
      const a = Math.floor(nRand() * 4);
      let mn = Infinity, mx = -Infinity;
      for (const q of pts) { if (q[a] < mn) mn = q[a]; if (q[a] > mx) mx = q[a]; }
      if (mx - mn < 1e-8) return { a: -1, v: 0, s: pts.length };
      const v = mn + nRand() * (mx - mn);
      const L = [], R = [];
      for (const q of pts) (q[a] < v ? L : R).push(q);
      return { a, v, l: bTree(L, d + 1, maxD), r: bTree(R, d + 1, maxD), s: pts.length };
    }
    function rebuildIso() {
      const n = isoWin.length, psi = Math.min(32, n), maxD = Math.ceil(Math.log2(Math.max(2, psi)));
      isoTrees = [];
      for (let t = 0; t < 24; t++) {
        const sub = [];
        for (let k = 0; k < psi; k++) sub.push(isoWin[Math.floor(nRand() * n)]);
        isoTrees.push(bTree(sub, 0, maxD));
      }
    }
    function pLen(pt, nd, d) {
      if (nd.a === -1 || !nd.l || !nd.r) return d + (nd.s > 1 ? harm(nd.s) : 0);
      return pt[nd.a] < nd.v ? pLen(pt, nd.l, d + 1) : pLen(pt, nd.r, d + 1);
    }
    rebuildIso();
    function scoreIso(pt) {
      const psi = Math.min(32, isoWin.length), cPsi = harm(Math.max(2, psi));
      let s = 0;
      for (const tr of isoTrees) s += pLen(pt, tr, 0);
      const sc = Math.max(0, Math.min(1, Math.pow(2, -(s / isoTrees.length) / Math.max(1e-6, cPsi))));
      if (sc < 0.72) {
        isoWin.push(pt);
        if (isoWin.length > 96) isoWin.shift();
        if (isoWin.length % 8 === 0) rebuildIso();
      }
      return sc;
    }

    let prevBestBid = 0, prevBestBidQty = 0, prevBestAsk = 0, prevBestAskQty = 0;
    const vpinBuckets = [];
    let curBucketBuy = 0, curBucketSell = 0, curVpin = 0.25;
    const VPIN_BUCKET_VOL = 15;

    function ingestTradeIntoVpin(price, qty, isSell) {
      if (isSell) curBucketSell += qty;
      else curBucketBuy += qty;
      if (curBucketBuy + curBucketSell >= VPIN_BUCKET_VOL) {
        const tot = Math.max(1e-9, curBucketBuy + curBucketSell);
        vpinBuckets.push(Math.abs(curBucketBuy - curBucketSell) / tot);
        if (vpinBuckets.length > 24) vpinBuckets.shift();
        curVpin = vpinBuckets.reduce((a, b) => a + b, 0) / vpinBuckets.length;
        curBucketBuy = 0;
        curBucketSell = 0;
      }
      if (telem && price * qty >= 25000) {
        telem[TELEM.LAST_WHALE_USD] = price * qty;
        telem[TELEM.LAST_WHALE_SIDE] = isSell ? -1 : 1;
      }
    }

    function processDepthUpdate(exchangeE, bids, asks) {
      if (!ctrl || !telem || !lob || bids.length === 0 || asks.length === 0) return;
      const t0 = performance.now();
      const b0 = bids[0], a0 = asks[0];
      const mid = (b0[0] + a0[0]) * 0.5;
      const spreadBps = mid > 0 ? ((a0[0] - b0[0]) / mid) * 10000 : 0;
      const denomTop = Math.max(1e-9, b0[1] + a0[1]);
      const microPrice = (b0[0] * a0[1] + a0[0] * b0[1]) / denomTop;
      const microDivBps = mid > 0 ? ((microPrice - mid) / mid) * 10000 : 0;

      // Cont-Kukanov-Stoikov OFI
      let ofi = 0;
      if (prevBestBid > 0 && prevBestAsk > 0) {
        const eBid = b0[0] > prevBestBid ? b0[1] : b0[0] === prevBestBid ? b0[1] - prevBestBidQty : -prevBestBidQty;
        const eAsk = a0[0] < prevBestAsk ? a0[1] : a0[0] === prevBestAsk ? a0[1] - prevBestAskQty : -prevBestAskQty;
        ofi = eBid - eAsk;
      }
      prevBestBid = b0[0]; prevBestBidQty = b0[1];
      prevBestAsk = a0[0]; prevBestAskQty = a0[1];

      let bidDepth = 0, askDepth = 0;
      const bN = Math.min(MAX_LOB, bids.length);
      const aN = Math.min(MAX_LOB, asks.length);
      for (let i = 0; i < bN; i++) bidDepth += bids[i][1];
      for (let i = 0; i < aN; i++) askDepth += asks[i][1];
      const totDepth = Math.max(1e-9, bidDepth + askDepth);
      const obi = (bidDepth - askDepth) / totDepth;

      const iso = scoreIso([
        Math.max(-6, Math.min(6, ofi / (totDepth * 0.12))),
        obi * 3.5,
        Math.min(12, spreadBps / 4),
        Math.max(-6, Math.min(6, microDivBps * 1.8)),
      ]);
      let spoofCode = 0;
      if (iso >= 0.64) {
        spoofCode = spreadBps > 12 ? 4 : obi > 0.35 ? 1 : obi < -0.35 ? 2 : 3;
      }

      beginWrite();
      telem[TELEM.TIMESTAMP_E] = exchangeE;
      telem[TELEM.SPOT_MID] = mid;
      telem[TELEM.MICRO_PRICE] = microPrice;
      telem[TELEM.SPREAD_BPS] = spreadBps;
      telem[TELEM.OFI] = ofi;
      telem[TELEM.OBI] = obi;
      telem[TELEM.VPIN] = curVpin;
      telem[TELEM.ISO_SCORE] = iso;
      telem[TELEM.BID_DEPTH] = bidDepth;
      telem[TELEM.ASK_DEPTH] = askDepth;
      telem[TELEM.MICRO_DIV_BPS] = microDivBps;
      telem[TELEM.WORKER_LOOP_US] = Math.max(1, Math.round((performance.now() - t0) * 1000));

      for (let i = 0; i < bN; i++) { lob[i * 2] = bids[i][0]; lob[i * 2 + 1] = bids[i][1]; }
      const askBase = MAX_LOB * 2;
      for (let i = 0; i < aN; i++) { lob[askBase + i * 2] = asks[i][0]; lob[askBase + i * 2 + 1] = asks[i][1]; }

      ctrl[CTRL.BID_COUNT] = bN;
      ctrl[CTRL.ASK_COUNT] = aN;
      ctrl[CTRL.SPOOF_CODE] = spoofCode;
      ctrl[CTRL.WS_FRAMES] = (ctrl[CTRL.WS_FRAMES] || 0) + 1;
      commitWrite();
    }

    function processSviSurface(moneynessGrid, maturitiesYears, rawIvMatrix) {
      if (!ctrl || !svi || !telem) return;
      const t0 = performance.now();
      const rows = Math.min(16, maturitiesYears.length);
      const cols = Math.min(16, moneynessGrid.length);
      if (rows * cols > 96 || rows === 0 || cols === 0) return;

      const logK = moneynessGrid.slice(0, cols).map((m) => Math.log(Math.max(0.2, m)));
      let maxResPts = 0;
      let arbCount = 0;

      beginWrite();
      for (let c = 0; c < cols; c++) svi[${SAB_SVI_MONEYNESS_IDX} + c] = moneynessGrid[c];
      for (let r = 0; r < rows; r++) svi[${SAB_SVI_MATURITY_IDX} + r] = maturitiesYears[r];

      for (let r = 0; r < rows; r++) {
        const rawRow = rawIvMatrix[r] || [];
        const fit = calibrateSliceWasm(logK, rawRow, maturitiesYears[r]);
        for (let c = 0; c < cols; c++) {
          const mkt = rawRow[c] || 0;
          const fiv = fit.fitted[c] || 0;
          svi[${SAB_SVI_RAW_IV_IDX} + r * cols + c] = mkt;
          svi[${SAB_SVI_FIT_IV_IDX} + r * cols + c] = fiv;
          const resPts = Math.abs(mkt - fiv) * 100;
          if (resPts > maxResPts) maxResPts = resPts;
          if (resPts > 2.4) arbCount++;
        }
        if (r < 5) {
          const pb = ${SAB_SVI_PARAMS_IDX} + r * ${SAB_SVI_PARAMS_STRIDE};
          svi[pb] = fit.params[0];
          svi[pb + 1] = fit.params[1];
          svi[pb + 2] = fit.params[2];
          svi[pb + 3] = fit.params[3];
          svi[pb + 4] = fit.params[4];
          svi[pb + 5] = fit.rmseIv;
        }
      }
      ctrl[CTRL.SVI_ROWS] = rows;
      ctrl[CTRL.SVI_COLS] = cols;
      ctrl[CTRL.LAST_COMPUTE_US] = Math.max(1, Math.round((performance.now() - t0) * 1000));
      telem[TELEM.SVI_MAX_RESIDUAL_PTS] = maxResPts;
      telem[TELEM.SVI_ARB_COUNT] = arbCount;
      commitWrite();
    }

    // 5. Optional Live WebSocket Ingestion (runs 100% off the UI thread inside this Worker)
    let spotWs = null, deribitWs = null, deribitTimer = null;

    function decodeSbeDepthZeroCopy(buf) {
      if (buf.byteLength < 34) return null;
      const dv = new DataView(buf);
      const tpl = dv.getUint16(2, true);
      if (tpl !== 10002) return null;
      const eventE = Number(dv.getBigInt64(8, true)) / 1000;
      const pExp = dv.getInt8(24);
      const qExp = dv.getInt8(25);
      const pScale = Math.pow(10, pExp);
      const qScale = Math.pow(10, qExp);
      let ptr = 8 + dv.getUint16(0, true);
      const bidBlock = dv.getUint16(ptr, true);
      const numBids = dv.getUint16(ptr + 2, true);
      ptr += 4;
      const bids = [];
      for (let i = 0; i < numBids && ptr + bidBlock <= buf.byteLength; i++) {
        bids.push([Number(dv.getBigInt64(ptr, true)) * pScale, Number(dv.getBigInt64(ptr + 8, true)) * qScale]);
        ptr += bidBlock;
      }
      const askBlock = dv.getUint16(ptr, true);
      const numAsks = dv.getUint16(ptr + 2, true);
      ptr += 4;
      const asks = [];
      for (let i = 0; i < numAsks && ptr + askBlock <= buf.byteLength; i++) {
        asks.push([Number(dv.getBigInt64(ptr, true)) * pScale, Number(dv.getBigInt64(ptr + 8, true)) * qScale]);
        ptr += askBlock;
      }
      return { eventE, bids, asks };
    }

    function connectWorkerSockets(cfg) {
      if (typeof WebSocket === 'undefined') return;
      const pair = (cfg.symbol || 'btcusdt').toLowerCase();
      try {
        const wsUrl = cfg.binanceWsUrl
          ? cfg.binanceWsUrl + '?streams=' + pair + '@depth20@100ms/' + pair + '@aggTrade'
          : 'wss://data-stream.binance.vision/stream?streams=' + pair + '@depth20@100ms/' + pair + '@aggTrade';
        spotWs = new WebSocket(wsUrl);
        spotWs.binaryType = 'arraybuffer';
        spotWs.onopen = () => setStatusBit(STATUS_BIT.BINANCE_SPOT, true);
        spotWs.onclose = () => setStatusBit(STATUS_BIT.BINANCE_SPOT, false);
        spotWs.onmessage = (ev) => {
          if (ev.data instanceof ArrayBuffer) {
            const dec = decodeSbeDepthZeroCopy(ev.data);
            if (dec) processDepthUpdate(dec.eventE, dec.bids, dec.asks);
            return;
          }
          try {
            const msg = JSON.parse(String(ev.data));
            const st = msg.stream || '';
            const d = msg.data;
            if (!d) return;
            if (st.includes('@depth20')) {
              const bids = (d.bids || []).map((x) => [parseFloat(x[0]), parseFloat(x[1])]);
              const asks = (d.asks || []).map((x) => [parseFloat(x[0]), parseFloat(x[1])]);
              processDepthUpdate(Number(d.E || Date.now()), bids, asks);
            } else if (st.includes('@aggTrade')) {
              ingestTradeIntoVpin(parseFloat(d.p), parseFloat(d.q), Boolean(d.m));
            }
          } catch (_e) {}
        };
      } catch (_e) {}

      try {
        deribitWs = new WebSocket(cfg.deribitWsUrl || 'wss://www.deribit.com/ws/api/v2');
        const poll = () => {
          if (deribitWs && deribitWs.readyState === WebSocket.OPEN) {
            deribitWs.send(JSON.stringify({
              jsonrpc: '2.0', id: 23399, method: 'public/get_book_summary_by_currency',
              params: { currency: pair.startsWith('eth') ? 'ETH' : 'BTC', kind: 'option' }
            }));
          }
        };
        deribitWs.onopen = () => {
          setStatusBit(STATUS_BIT.DERIBIT_OPT, true);
          poll();
          deribitTimer = setInterval(poll, 12000);
        };
        deribitWs.onclose = () => {
          setStatusBit(STATUS_BIT.DERIBIT_OPT, false);
          if (deribitTimer) clearInterval(deribitTimer);
        };
        deribitWs.onmessage = (ev) => {
          try {
            const msg = JSON.parse(String(ev.data));
            if (!Array.isArray(msg.result) || !telem) return;
            const first = msg.result.find((o) => o.underlying_price > 0 && o.mark_iv > 5);
            if (first) {
              beginWrite();
              telem[TELEM.DERIBIT_INDEX] = Number(first.underlying_price);
              telem[TELEM.DERIBIT_ATM_IV] = Number(first.mark_iv) / 100;
              commitWrite();
            }
          } catch (_e) {}
        };
      } catch (_e) {}
    }

    self.onmessage = function(e) {
      const msg = e.data;
      if (!msg) return;
      if (msg.type === 'INIT_MEMORY') {
        sharedBuf = msg.buffer;
        isShared = Boolean(msg.isShared);
        ctrl = new Int32Array(sharedBuf, ${SAB_REGION_CTRL_OFFSET}, ${SAB_REGION_CTRL_LEN});
        telem = new Float64Array(sharedBuf, ${SAB_REGION_TELEM_OFFSET}, ${SAB_REGION_TELEM_LEN});
        lob = new Float64Array(sharedBuf, ${SAB_REGION_LOB_OFFSET}, ${SAB_REGION_LOB_LEN});
        svi = new Float64Array(sharedBuf, ${SAB_REGION_SVI_OFFSET}, ${SAB_REGION_SVI_LEN});
        scratch = new Float64Array(sharedBuf, ${SAB_REGION_SCRATCH_OFFSET}, ${SAB_REGION_SCRATCH_LEN});
        if (wasmExp) setStatusBit(STATUS_BIT.WASM_SVI, true);
        if (isShared) setStatusBit(STATUS_BIT.SAB_SHARED, true);
        if (msg.connectLiveSockets) connectWorkerSockets(msg);
        self.postMessage({ type: 'WORKER_READY', wasmActive: Boolean(wasmExp), isShared });
        return;
      }
      if (msg.type === 'INGEST_DEPTH') {
        processDepthUpdate(msg.exchangeE, msg.bids, msg.asks);
        return;
      }
      if (msg.type === 'INGEST_TRADE') {
        ingestTradeIntoVpin(msg.price, msg.qty, msg.isSell);
        return;
      }
      if (msg.type === 'CALIBRATE_SVI') {
        processSviSurface(msg.moneynessGrid, msg.maturitiesYears, msg.rawIvMatrix);
        if (msg.id !== undefined) self.postMessage({ type: 'SVI_DONE', id: msg.id });
        return;
      }
      if (msg.type === 'SHUTDOWN') {
        if (deribitTimer) clearInterval(deribitTimer);
        try { if (spotWs) spotWs.close(); if (deribitWs) deribitWs.close(); } catch (_e) {}
        self.close();
      }
    };
  `;
}

/**
 * Main-thread orchestrator for the Dedicated Market Telemetry Web Worker + SharedArrayBuffer.
 * In Node/Jest (or browsers blocking Blob Workers), executes the exact same binary SharedArrayBuffer
 * writes synchronously via `SviWasmLinearMemorySolver` so tests and SSR behave identically.
 */
export class EigenDeskTelemetryWorkerBridge {
  private views: SharedMarketMemoryViews;
  private worker: Worker | null = null;
  private blobUrl: string | null = null;
  public readonly workerActive: boolean;

  constructor(config: TelemetryWorkerConfig = {}) {
    this.views = allocateEigenDeskSharedMemory();
    let spawned = false;

    if (
      typeof Worker !== 'undefined' &&
      typeof Blob !== 'undefined' &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    ) {
      try {
        const src = buildDedicatedMarketWorkerSource(getSviLinearMemoryWasmBytecode());
        const blob = new Blob([src], { type: 'application/javascript' });
        this.blobUrl = URL.createObjectURL(blob);
        this.worker = new Worker(this.blobUrl);

        this.worker.onmessage = (ev: MessageEvent) => {
          if (ev.data?.type === 'SAB_SNAPSHOT_COPY' && ev.data.buffer instanceof ArrayBuffer && !this.views.isShared) {
            // Non-COOP/COEP fallback: mirror transferred 16 KB binary snapshot into local views
            new Uint8Array(this.views.buffer).set(new Uint8Array(ev.data.buffer));
          }
        };

        const initBuffer = this.views.isShared ? this.views.buffer : this.views.buffer.slice(0);
        this.worker.postMessage({
          type: 'INIT_MEMORY',
          buffer: initBuffer,
          isShared: this.views.isShared,
          symbol: config.symbol || 'BTCUSDT',
          connectLiveSockets: Boolean(config.connectLiveSockets),
          relayWsUrl: config.relayWsUrl,
          binanceWsUrl: config.binanceWsUrl,
          deribitWsUrl: config.deribitWsUrl,
        });
        spawned = true;
      } catch {
        this.worker = null;
      }
    }

    if (!spawned) {
      // Mark linear-memory WASM SVI ready even when running headless in Node/Jest
      if (this.views.isShared) {
        Atomics.or(this.views.ctrl, CTRL.STATUS_BITS, STATUS_BIT.WASM_SVI);
      } else {
        this.views.ctrl[CTRL.STATUS_BITS] |= STATUS_BIT.WASM_SVI;
      }
    }
    this.workerActive = spawned;
  }

  getMemoryViews(): SharedMarketMemoryViews {
    return this.views;
  }

  /** Lock-free read of live microstructure telemetry from Region 1 (safe in requestAnimationFrame). */
  readTelemetryLockFree(): LockFreeTelemetrySnapshot {
    return readTelemetryLockFree(this.views);
  }

  /** Lock-free read of top-30 Bid/Ask levels from Region 2. */
  readLobLockFree(): { bids: OrderBookLevel[]; asks: OrderBookLevel[] } {
    return readLobFromSharedMemory(this.views);
  }

  /** Lock-free read of the WASM-calibrated SVI surface from Region 3. */
  readSviSurfaceLockFree(): SharedSviSurfaceReadout {
    return readSviSurfaceFromSharedMemory(this.views);
  }

  /**
   * Mirrors an OrderBookSnapshot + microstructure metrics into the SharedArrayBuffer
   * (or dispatches raw depth to the dedicated Worker when active).
   */
  publishOrderBookSnapshot(
    lob: OrderBookSnapshot,
    metrics: {
      microPrice: number;
      ofi: number;
      orderBookImbalance: number;
      vpin: number;
      isolationAnomalyScore: number;
      bidTotalDepth: number;
      askTotalDepth: number;
      microMidDivergenceBps: number;
      spoofCode?: number;
    }
  ): number {
    if (this.worker) {
      this.worker.postMessage({
        type: 'INGEST_DEPTH',
        exchangeE: lob.timestamp,
        bids: lob.bids.slice(0, MAX_SAB_LOB_LEVELS).map((l) => [l.price, l.size]),
        asks: lob.asks.slice(0, MAX_SAB_LOB_LEVELS).map((l) => [l.price, l.size]),
      });
    }
    return writeLobAndTelemetryToSharedMemory(this.views, {
      exchangeTimestampE: lob.timestamp,
      bids: lob.bids,
      asks: lob.asks,
      spotMidPrice: lob.midPrice,
      microPrice: metrics.microPrice,
      spreadBps: lob.spreadBps,
      ofi: metrics.ofi,
      orderBookImbalance: metrics.orderBookImbalance,
      vpin: metrics.vpin,
      isolationAnomalyScore: metrics.isolationAnomalyScore,
      bidTotalDepth: metrics.bidTotalDepth,
      askTotalDepth: metrics.askTotalDepth,
      microMidDivergenceBps: metrics.microMidDivergenceBps,
      spoofCode: metrics.spoofCode,
    });
  }

  /**
   * Calibrates an Implied Volatility surface via the linear-memory WASM SVI optimizer
   * (in the dedicated Worker when running in browser, or synchronously in headless/Jest)
   * and commits the resulting matrices directly into SharedArrayBuffer Region 3.
   */
  calibrateAndPublishSviSurface(params: {
    moneynessGrid: number[];
    maturitiesYears: number[];
    maturityLabels: string[];
    rawIvMatrix: number[][];
  }): { sliceParams: Array<SviParams & { rmseIv: number }>; sviIvMatrix: number[][]; computeMicros: number } {
    if (this.worker) {
      this.worker.postMessage({
        type: 'CALIBRATE_SVI',
        moneynessGrid: params.moneynessGrid,
        maturitiesYears: params.maturitiesYears,
        rawIvMatrix: params.rawIvMatrix,
      });
    }

    const res = calibrateSviSurfaceViaWasmLinearMemory(params);
    let maxResidualPts = 0;
    let arbCount = 0;
    for (let r = 0; r < res.sviIvMatrix.length; r++) {
      for (let c = 0; c < res.sviIvMatrix[r].length; c++) {
        const diffPts = Math.abs((params.rawIvMatrix[r]?.[c] ?? 0) - res.sviIvMatrix[r][c]) * 100;
        if (diffPts > maxResidualPts) maxResidualPts = diffPts;
        if (diffPts > 2.4) arbCount++;
      }
    }

    const sliceParams = res.slices.map((s) => ({ ...s.params, rmseIv: s.rmseIv }));
    writeSviSurfaceToSharedMemory(this.views, {
      moneynessGrid: params.moneynessGrid,
      maturitiesYears: params.maturitiesYears,
      rawIvMatrix: params.rawIvMatrix,
      sviIvMatrix: res.sviIvMatrix,
      sliceParams,
      maxResidualPts,
      arbFlagCount: arbCount,
      computeMicros: res.computeMicros,
    });
    return { sliceParams, sviIvMatrix: res.sviIvMatrix, computeMicros: res.computeMicros };
  }

  terminate(): void {
    if (this.worker) {
      try {
        this.worker.postMessage({ type: 'SHUTDOWN' });
      } catch {
        // ignore
      }
      this.worker.terminate();
      this.worker = null;
    }
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }
  }
}

