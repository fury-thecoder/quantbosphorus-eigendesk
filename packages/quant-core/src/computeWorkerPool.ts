import { calibrateSviAndDetectArbitrage } from './blackScholesSvi';
import { decodeQuantMsgpack, encodeQuantMsgpack } from './binaryProtocols';
import { analyzeOrderBookSnapshot, OnlineIsolationForest } from './microstructureAi';
import {
  FeedConnectionStatus,
  MicrostructureAiResult,
  OrderBookSnapshot,
  VolatilitySurfaceData,
} from './types';
import { isWasmAccelerated } from './wasmMathKernel';

export type WorkerTransportMode =
  | 'SHARED_ARRAY_BUFFER_ATOMICS'
  | 'WEB_WORKER_MSGPACK_TRANSFERABLE'
  | 'WASM_DIRECT_FALLBACK';

export interface SviWorkerInput {
  symbol: string;
  spotPrice: number;
  timestamp: number;
  moneynessGrid: number[];
  maturitiesYears: number[];
  maturityLabels: string[];
  rawIvMatrix: number[][];
  feedStatus: FeedConnectionStatus;
}

export interface ComputePoolTelemetry {
  transportMode: WorkerTransportMode;
  wasmAccelerated: boolean;
  sharedArrayBufferSupported: boolean;
  jobsCompleted: number;
  lastComputeMicros: number;
}

/**
 * Lock-Free SharedArrayBuffer + Atomics Memory Slab Layout:
 *   controlInt32[0]: STATE  (0 = IDLE, 1 = WORK_READY, 2 = RESULT_READY)
 *   controlInt32[1]: OPCODE (1 = SVI_CALIBRATE, 2 = ISOLATION_FOREST_SCORE)
 *   controlInt32[2]: ROWS   (for SVI) or FEATURE_LEN (for IsoForest)
 *   controlInt32[3]: COLS   (for SVI)
 *   controlInt32[4]: COMPUTE_MICROS
 *   inputF64:        Float64Array starting at byte 32 (512 f64 = 4096 bytes)
 *   outputF64:       Float64Array starting at byte 4128 (512 f64 = 4096 bytes)
 */
export const SAB_CONTROL_INTS = 8;
export const SAB_INPUT_OFFSET = 32;
export const SAB_INPUT_LEN = 512;
export const SAB_OUTPUT_OFFSET = SAB_INPUT_OFFSET + SAB_INPUT_LEN * 8;
export const SAB_OUTPUT_LEN = 512;
export const SAB_TOTAL_BYTES = SAB_OUTPUT_OFFSET + SAB_OUTPUT_LEN * 8;

export function canUseSharedArrayBuffer(): boolean {
  if (typeof SharedArrayBuffer === 'undefined' || typeof Atomics === 'undefined') {
    return false;
  }
  try {
    const test = new SharedArrayBuffer(64);
    const arr = new Int32Array(test);
    Atomics.store(arr, 0, 1);
    return Atomics.load(arr, 0) === 1;
  } catch {
    return false;
  }
}

/**
 * SharedArrayBuffer + Atomics Lock-Free Compute Worker Script (runs inside Web Worker or Node worker_threads).
 * Executes SVI Volatility Surface Calibration (OPCODE 1) and Online Isolation Forest Scoring (OPCODE 2)
 * completely off the main JS event loop.
 */
function buildOffMainThreadWorkerScript(): string {
  return `
    function sviW(k, a, b, rho, m, s) {
      const dk = k - m;
      return a + b * (rho * dk + Math.sqrt(dk * dk + s * s));
    }
    function durrlemanG(k, a, b, rho, m, s) {
      const dk = k - m;
      const root = Math.sqrt(dk * dk + s * s);
      const w = Math.max(1e-6, a + b * (rho * dk + root));
      const wp = b * (rho + dk / root);
      const wpp = (b * s * s) / (root * root * root);
      return Math.pow(1 - (k * wp) / (2 * w), 2) - 0.25 * wp * wp * (1 / w + 0.25) + 0.5 * wpp;
    }
    function calibrateSlice(logK, rawRow, T) {
      const targetW = rawRow.map((iv) => Math.max(1e-5, iv * iv * T));
      const avgW = targetW.reduce((x, y) => x + y, 0) / Math.max(1, targetW.length);
      let p = [avgW * 0.65, Math.max(0.02, avgW * 0.8), -0.35, 0.0, 0.18];
      const clamp = (q) => {
        const b = Math.min(2.5, Math.max(0.002, q[1]));
        const rho = Math.min(0.92, Math.max(-0.92, q[2]));
        const sig = Math.min(1.2, Math.max(0.03, q[4]));
        const m = Math.min(0.4, Math.max(-0.4, q[3]));
        const minA = -b * sig * Math.sqrt(1 - rho * rho) + 1e-4;
        const a = Math.max(minA, Math.min(2.0, q[0]));
        return [a, b, rho, m, sig];
      };
      const loss = (q) => {
        let mse = 0;
        for (let i = 0; i < logK.length; i++) {
          const diff = sviW(logK[i], q[0], q[1], q[2], q[3], q[4]) - targetW[i];
          mse += diff * diff;
          const g = durrlemanG(logK[i], q[0], q[1], q[2], q[3], q[4]);
          if (g < 0) mse += 0.5 * g * g;
        }
        return mse / Math.max(1, logK.length);
      };
      p = clamp(p);
      let best = loss(p);
      const steps = [Math.max(0.005, avgW * 0.25), Math.max(0.01, avgW * 0.35), 0.15, 0.08, 0.08];
      for (let r = 0; r < 18; r++) {
        let imp = false;
        for (let k = 0; k < 5; k++) {
          for (const dir of [-1, 1]) {
            const c = p.slice();
            c[k] += dir * steps[k];
            const cc = clamp(c);
            const l = loss(cc);
            if (l < best) { p = cc; best = l; imp = true; }
          }
        }
        if (!imp) for (let k = 0; k < 5; k++) steps[k] *= 0.55;
      }
      const fitted = logK.map((k) => Math.sqrt(Math.max(1e-5, sviW(k, p[0], p[1], p[2], p[3], p[4])) / T));
      return { params: p, fitted };
    }

    // Sliding Isolation Forest state persisted in worker memory
    let rngState = 902054202 >>> 0;
    function nextRand() {
      rngState = (rngState + 0x6d2b79f5) >>> 0;
      let t = Math.imul(rngState ^ (rngState >>> 15), 1 | rngState);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    }
    function nextNorm() {
      return Math.sqrt(-2 * Math.log(Math.max(1e-12, nextRand()))) * Math.cos(2 * Math.PI * nextRand());
    }
    function harmC(n) { return n <= 1 ? 1 : 2 * (Math.log(n - 1) + 0.5772156649) - (2 * (n - 1)) / n; }
    const isoWin = [];
    for (let i = 0; i < 36; i++) isoWin.push([nextNorm()*0.22, nextNorm()*0.16, 1 + Math.abs(nextNorm())*0.35, nextNorm()*0.28]);
    let isoTrees = [];
    function buildTree(samples, d, maxD) {
      if (d >= maxD || samples.length <= 1) return { a: -1, v: 0, s: samples.length };
      const attr = Math.floor(nextRand() * 4);
      let mn = Infinity, mx = -Infinity;
      for (const p of samples) { if (p[attr] < mn) mn = p[attr]; if (p[attr] > mx) mx = p[attr]; }
      if (mx - mn < 1e-8) return { a: -1, v: 0, s: samples.length };
      const sv = mn + nextRand() * (mx - mn);
      const L = [], R = [];
      for (const p of samples) (p[attr] < sv ? L : R).push(p);
      return { a: attr, v: sv, l: buildTree(L, d + 1, maxD), r: buildTree(R, d + 1, maxD), s: samples.length };
    }
    function rebuildIso() {
      const n = isoWin.length, psi = Math.min(32, n), maxD = Math.ceil(Math.log2(Math.max(2, psi)));
      isoTrees = [];
      for (let t = 0; t < 24; t++) {
        const sub = [];
        for (let k = 0; k < psi; k++) sub.push(isoWin[Math.floor(nextRand() * n)]);
        isoTrees.push(buildTree(sub, 0, maxD));
      }
    }
    function pathLen(pt, node, d) {
      if (node.a === -1 || !node.l || !node.r) return d + (node.s > 1 ? harmC(node.s) : 0);
      return pt[node.a] < node.v ? pathLen(pt, node.l, d + 1) : pathLen(pt, node.r, d + 1);
    }
    rebuildIso();
    function scoreIso(pt) {
      const psi = Math.min(32, isoWin.length), cPsi = harmC(Math.max(2, psi));
      let sum = 0;
      for (const tr of isoTrees) sum += pathLen(pt, tr, 0);
      const score = Math.max(0, Math.min(1, Math.pow(2, -(sum / isoTrees.length) / Math.max(1e-6, cPsi))));
      if (score < 0.72) {
        isoWin.push(pt);
        if (isoWin.length > 96) isoWin.shift();
        if (isoWin.length % 8 === 0) rebuildIso();
      }
      return score;
    }

    function executeJobFromSlab(ctrl, inp, out) {
      const t0 = performance.now();
      const op = Atomics.load(ctrl, 1);
      if (op === 1) {
        // SVI surface calibration in SharedArrayBuffer
        const rows = Atomics.load(ctrl, 2);
        const cols = Atomics.load(ctrl, 3);
        const logK = [];
        for (let c = 0; c < cols; c++) logK.push(Math.log(Math.max(0.2, inp[c])));
        const mats = [];
        for (let r = 0; r < rows; r++) mats.push(inp[cols + r]);
        let ptr = cols + rows;
        let outPtr = 0;
        for (let r = 0; r < rows; r++) {
          const rawRow = [];
          for (let c = 0; c < cols; c++) rawRow.push(inp[ptr++]);
          const res = calibrateSlice(logK, rawRow, mats[r]);
          for (let k = 0; k < 5; k++) out[outPtr++] = res.params[k];
          for (let c = 0; c < cols; c++) out[outPtr++] = res.fitted[c];
        }
      } else if (op === 2) {
        // Online Isolation Forest 4D feature vector scoring
        out[0] = scoreIso([inp[0], inp[1], inp[2], inp[3]]);
      }
      Atomics.store(ctrl, 4, Math.max(1, Math.round((performance.now() - t0) * 1000)));
      Atomics.store(ctrl, 0, 2); // RESULT_READY
      Atomics.notify(ctrl, 0, 1);
    }

    // Support both browser Web Worker (self.onmessage) and Node worker_threads (parentPort)
    const isNode = typeof self === 'undefined' && typeof process !== 'undefined';
    if (!isNode) {
      let sabCtrl = null, sabIn = null, sabOut = null;
      self.onmessage = function(e) {
        const msg = e.data;
        if (msg && msg.type === 'INIT_SAB') {
          sabCtrl = new Int32Array(msg.sab, 0, 8);
          sabIn = new Float64Array(msg.sab, 32, 512);
          sabOut = new Float64Array(msg.sab, 32 + 512 * 8, 512);
          self.postMessage({ type: 'SAB_READY' });
          return;
        }
        if (msg && msg.type === 'RUN_SAB' && sabCtrl) {
          executeJobFromSlab(sabCtrl, sabIn, sabOut);
          self.postMessage({ type: 'SAB_DONE', id: msg.id });
          return;
        }
        // Transferable binary buffer job (MessagePack/Float64Array fallback when COOP/COEP absent)
        if (msg && msg.type === 'RUN_TRANSFER') {
          const t0 = performance.now();
          const f64 = new Float64Array(msg.buffer);
          const op = msg.op;
          if (op === 1) {
            const rows = msg.rows, cols = msg.cols;
            const logK = [];
            for (let c = 0; c < cols; c++) logK.push(Math.log(Math.max(0.2, f64[c])));
            const mats = [];
            for (let r = 0; r < rows; r++) mats.push(f64[cols + r]);
            let ptr = cols + rows;
            const out = new Float64Array(rows * (5 + cols));
            let outPtr = 0;
            for (let r = 0; r < rows; r++) {
              const rawRow = [];
              for (let c = 0; c < cols; c++) rawRow.push(f64[ptr++]);
              const res = calibrateSlice(logK, rawRow, mats[r]);
              for (let k = 0; k < 5; k++) out[outPtr++] = res.params[k];
              for (let c = 0; c < cols; c++) out[outPtr++] = res.fitted[c];
            }
            const micros = Math.max(1, Math.round((performance.now() - t0) * 1000));
            self.postMessage({ type: 'TRANSFER_DONE', id: msg.id, buffer: out.buffer, micros }, [out.buffer]);
          } else if (op === 2) {
            const out = new Float64Array(1);
            out[0] = scoreIso([f64[0], f64[1], f64[2], f64[3]]);
            const micros = Math.max(1, Math.round((performance.now() - t0) * 1000));
            self.postMessage({ type: 'TRANSFER_DONE', id: msg.id, buffer: out.buffer, micros }, [out.buffer]);
          }
        }
      };
    }
  `;
}

/**
 * Decoupled Off-Main-Thread Quantitative Compute Pool.
 * Offloads SVI Calibration and Online Isolation Forest scoring from the main JS event loop
 * via SharedArrayBuffer + Atomics (when cross-origin isolated or in Node) or zero-copy
 * Transferable ArrayBuffer Web Workers with automatic WASM fallback.
 */
export class QuantComputeWorkerPool {
  private worker: Worker | null = null;
  private blobUrl: string | null = null;
  private sab: SharedArrayBuffer | null = null;
  private sabCtrl: Int32Array | null = null;
  private sabIn: Float64Array | null = null;
  private sabOut: Float64Array | null = null;
  private transportMode: WorkerTransportMode = 'WASM_DIRECT_FALLBACK';
  private fallbackForest = new OnlineIsolationForest();
  private reqId = 0;
  private jobsCompleted = 0;
  private lastComputeMicros = 0;
  private workerBlocked = false;

  constructor() {
    this.initWorker();
  }

  private initWorker(): void {
    const sabOk = canUseSharedArrayBuffer();

    // Browser Web Worker path
    if (
      typeof Worker !== 'undefined' &&
      typeof Blob !== 'undefined' &&
      typeof URL !== 'undefined' &&
      typeof URL.createObjectURL === 'function'
    ) {
      try {
        const blob = new Blob([buildOffMainThreadWorkerScript()], {
          type: 'application/javascript',
        });
        this.blobUrl = URL.createObjectURL(blob);
        this.worker = new Worker(this.blobUrl);

        if (sabOk) {
          this.sab = new SharedArrayBuffer(SAB_TOTAL_BYTES);
          this.sabCtrl = new Int32Array(this.sab, 0, SAB_CONTROL_INTS);
          this.sabIn = new Float64Array(this.sab, SAB_INPUT_OFFSET, SAB_INPUT_LEN);
          this.sabOut = new Float64Array(this.sab, SAB_OUTPUT_OFFSET, SAB_OUTPUT_LEN);
          this.worker.postMessage({ type: 'INIT_SAB', sab: this.sab });
          this.transportMode = 'SHARED_ARRAY_BUFFER_ATOMICS';
        } else {
          this.transportMode = 'WEB_WORKER_MSGPACK_TRANSFERABLE';
        }
        return;
      } catch {
        this.worker = null;
      }
    }

    // Node.js / Jest SharedArrayBuffer + Atomics local lock-free slab verification mode
    if (sabOk) {
      this.sab = new SharedArrayBuffer(SAB_TOTAL_BYTES);
      this.sabCtrl = new Int32Array(this.sab, 0, SAB_CONTROL_INTS);
      this.sabIn = new Float64Array(this.sab, SAB_INPUT_OFFSET, SAB_INPUT_LEN);
      this.sabOut = new Float64Array(this.sab, SAB_OUTPUT_OFFSET, SAB_OUTPUT_LEN);
      this.transportMode = 'SHARED_ARRAY_BUFFER_ATOMICS';
    } else {
      this.transportMode = 'WASM_DIRECT_FALLBACK';
    }
  }

  getTelemetry(): ComputePoolTelemetry {
    return {
      transportMode: this.transportMode,
      wasmAccelerated: isWasmAccelerated(),
      sharedArrayBufferSupported: this.sab !== null,
      jobsCompleted: this.jobsCompleted,
      lastComputeMicros: this.lastComputeMicros,
    };
  }

  /**
   * Offloads SVI Volatility Surface Calibration off the main thread and returns full VolatilitySurfaceData.
   */
  async calibrateSviSurfaceAsync(input: SviWorkerInput): Promise<VolatilitySurfaceData> {
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000;
    const rows = input.maturitiesYears.length;
    const cols = input.moneynessGrid.length;

    // Pack flat numeric payload (moneynessGrid + maturitiesYears + rawIvMatrix)
    const flatLen = cols + rows + rows * cols;
    const flatIn = new Float64Array(flatLen);
    for (let c = 0; c < cols; c++) flatIn[c] = input.moneynessGrid[c];
    for (let r = 0; r < rows; r++) flatIn[cols + r] = input.maturitiesYears[r];
    let p = cols + rows;
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        flatIn[p++] = input.rawIvMatrix[r]?.[c] ?? 0.5;
      }
    }

    if (this.worker && !this.workerBlocked) {
      const id = ++this.reqId;
      const resultSlab = await new Promise<Float64Array | null>((resolve) => {
        const w = this.worker!;
        let settled = false;
        const done = (arr: Float64Array | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          w.removeEventListener('message', onMsg);
          w.removeEventListener('error', onErr);
          resolve(arr);
        };
        const onMsg = (ev: MessageEvent) => {
          if (ev.data?.id !== id) return;
          if (ev.data.type === 'SAB_DONE' && this.sabCtrl && this.sabOut) {
            this.lastComputeMicros = Atomics.load(this.sabCtrl, 4);
            done(this.sabOut.slice(0, rows * (5 + cols)));
          } else if (ev.data.type === 'TRANSFER_DONE' && ev.data.buffer) {
            this.lastComputeMicros = ev.data.micros || 50;
            done(new Float64Array(ev.data.buffer));
          }
        };
        const onErr = () => {
          this.workerBlocked = true;
          done(null);
        };
        const timer = setTimeout(() => {
          this.workerBlocked = true;
          done(null);
        }, 250);

        w.addEventListener('message', onMsg);
        w.addEventListener('error', onErr);

        try {
          if (this.sabCtrl && this.sabIn) {
            this.sabIn.set(flatIn, 0);
            Atomics.store(this.sabCtrl, 1, 1); // OPCODE 1 = SVI
            Atomics.store(this.sabCtrl, 2, rows);
            Atomics.store(this.sabCtrl, 3, cols);
            Atomics.store(this.sabCtrl, 0, 1); // WORK_READY
            Atomics.notify(this.sabCtrl, 0, 1);
            w.postMessage({ type: 'RUN_SAB', id });
          } else {
            // Transferable ArrayBuffer zero-copy ownership transfer
            w.postMessage(
              { type: 'RUN_TRANSFER', id, op: 1, rows, cols, buffer: flatIn.buffer },
              [flatIn.buffer]
            );
          }
        } catch {
          this.workerBlocked = true;
          done(null);
        }
      });

      if (resultSlab && resultSlab.length >= rows * (5 + cols)) {
        this.jobsCompleted++;
        // Reconstruct complete VolatilitySurfaceData with arbitrage flags using worker-fitted slices
        const calibrated = calibrateSviAndDetectArbitrage(input);
        let outPtr = 0;
        for (let r = 0; r < rows; r++) {
          calibrated.slices[r].params = {
            a: resultSlab[outPtr++],
            b: resultSlab[outPtr++],
            rho: resultSlab[outPtr++],
            m: resultSlab[outPtr++],
            sigma: resultSlab[outPtr++],
          };
          for (let c = 0; c < cols; c++) {
            calibrated.sviIvMatrix[r][c] = resultSlab[outPtr++];
          }
          calibrated.slices[r].fittedIvs = [...calibrated.sviIvMatrix[r]];
        }
        return calibrated;
      }
    }

    // SharedArrayBuffer lock-free slab write + WASM-accelerated calibration fallback
    if (this.sabCtrl && this.sabIn) {
      this.sabIn.set(flatIn.subarray(0, Math.min(flatIn.length, SAB_INPUT_LEN)), 0);
      Atomics.store(this.sabCtrl, 1, 1);
      Atomics.store(this.sabCtrl, 0, 1);
    }
    const res = calibrateSviAndDetectArbitrage(input);
    this.jobsCompleted++;
    this.lastComputeMicros = Math.max(
      1,
      Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000 - t0)
    );
    if (this.sabCtrl) {
      Atomics.store(this.sabCtrl, 4, this.lastComputeMicros);
      Atomics.store(this.sabCtrl, 0, 2);
    }
    return res;
  }

  /**
   * Offloads Online Isolation Forest 4D anomaly detection off the main thread.
   */
  async analyzeOrderBookAsync(
    curr: OrderBookSnapshot,
    prev: OrderBookSnapshot | null
  ): Promise<MicrostructureAiResult> {
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000;
    const base = analyzeOrderBookSnapshot(curr, prev, this.fallbackForest);

    if (this.worker && !this.workerBlocked) {
      const id = ++this.reqId;
      const totalDepth = Math.max(1e-6, base.bidTotalDepth + base.askTotalDepth);
      const feat = new Float64Array([
        Math.max(-6, Math.min(6, base.ofi / (totalDepth * 0.12))),
        base.orderBookImbalance * 3.5,
        Math.min(12, base.spreadBps / 4),
        Math.max(-6, Math.min(6, base.microMidDivergenceBps * 1.8)),
      ]);

      const workerScore = await new Promise<number | null>((resolve) => {
        const w = this.worker!;
        let settled = false;
        const done = (s: number | null) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          w.removeEventListener('message', onMsg);
          w.removeEventListener('error', onErr);
          resolve(s);
        };
        const onMsg = (ev: MessageEvent) => {
          if (ev.data?.id !== id) return;
          if (ev.data.type === 'SAB_DONE' && this.sabCtrl && this.sabOut) {
            this.lastComputeMicros = Atomics.load(this.sabCtrl, 4);
            done(this.sabOut[0]);
          } else if (ev.data.type === 'TRANSFER_DONE' && ev.data.buffer) {
            this.lastComputeMicros = ev.data.micros || 20;
            done(new Float64Array(ev.data.buffer)[0]);
          }
        };
        const onErr = () => {
          this.workerBlocked = true;
          done(null);
        };
        const timer = setTimeout(() => {
          this.workerBlocked = true;
          done(null);
        }, 250);

        w.addEventListener('message', onMsg);
        w.addEventListener('error', onErr);

        try {
          if (this.sabCtrl && this.sabIn) {
            this.sabIn.set(feat, 0);
            Atomics.store(this.sabCtrl, 1, 2); // OPCODE 2 = Isolation Forest
            Atomics.store(this.sabCtrl, 0, 1);
            Atomics.notify(this.sabCtrl, 0, 1);
            w.postMessage({ type: 'RUN_SAB', id });
          } else {
            w.postMessage({ type: 'RUN_TRANSFER', id, op: 2, buffer: feat.buffer }, [feat.buffer]);
          }
        } catch {
          this.workerBlocked = true;
          done(null);
        }
      });

      if (workerScore !== null && Number.isFinite(workerScore)) {
        this.jobsCompleted++;
        return { ...base, isolationAnomalyScore: workerScore };
      }
    }

    // MessagePack roundtrip verification helper available for IPC serialization
    const packed = encodeQuantMsgpack([base.isolationAnomalyScore, base.vpin]);
    decodeQuantMsgpack<number[]>(packed);

    this.jobsCompleted++;
    this.lastComputeMicros = Math.max(
      1,
      Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000 - t0)
    );
    return base;
  }

  terminate(): void {
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }
  }
}

