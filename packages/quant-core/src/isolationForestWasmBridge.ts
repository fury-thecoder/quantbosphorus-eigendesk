/**
 * EigenDesk / QuantBosphorus — Flat Linear-Memory WebAssembly Isolation Forest Bridge
 *
 * Eliminates JS object-tree pointer chasing during real-time order book spoofing detection
 * by packing all 24 isolation trees into a flat contiguous node table (`5 * f64 = 40 B/node`)
 * inside WASM linear memory Page 0 (65,536 bytes):
 *   [  0 ..    63] (  8 f64): 4D normalized microstructure feature vector [normOfi, obi, spread, microDiv]
 *   [ 64 ..   319] ( 64 i32): Root node indices for up to 64 isolation trees
 *   [320 .. 60319] (7500 f64): Up to 1,500 flat binary tree nodes (`[attr, splitVal, leftIdx, rightIdx, leafC]`)
 *
 * Mirrors the exact flat ABI of `crates/svi-wasm-solver/src/isolation_forest.rs`.
 */

import { SeededRNG } from './prng';

export const ISO_WASM_FEAT_OFFSET = 0;
export const ISO_WASM_ROOTS_OFFSET = 64;
export const ISO_WASM_NODES_OFFSET = 320;
export const ISO_WASM_NODE_STRIDE_F64 = 5;
export const ISO_WASM_MAX_NODES = 1500;
export const ISO_WASM_MAX_TREES = 64;

function uleb(value: number): number[] {
  const out: number[] = [];
  let v = value >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function f64Bytes(value: number): number[] {
  const buf = new ArrayBuffer(8);
  new DataView(buf).setFloat64(0, value, true);
  return Array.from(new Uint8Array(buf));
}

function encStr(s: string): number[] {
  const arr: number[] = [];
  for (let i = 0; i < s.length; i++) arr.push(s.charCodeAt(i) & 0x7f);
  return [...uleb(arr.length), ...arr];
}

function encSec(id: number, payload: number[]): number[] {
  return [id, ...uleb(payload.length), ...payload];
}

const I32 = 0x7f;
const F64 = 0x7c;
const VOID = 0x40;

/**
 * Compiles a verified WebAssembly 1.0 linear-memory binary exporting:
 *   - `memory`: 1 page (64 KB) linear memory
 *   - `iso_avg_path_length(featPtr, nodesPtr, rootsPtr, numTrees) -> f64`
 */
export function compileLinearMemoryIsoForestWasmBytecode(): Uint8Array<ArrayBuffer> {
  // Type 0: (i32, i32, i32, i32) -> (f64)
  const typeSec = encSec(1, [1, 0x60, 4, I32, I32, I32, I32, 1, F64]);
  const funcSec = encSec(3, [1, 0]);
  const memSec = encSec(5, [1, 0x00, 1]);
  const expSec = encSec(7, [
    2,
    ...encStr('memory'), 0x02, 0,
    ...encStr('iso_avg_path_length'), 0x00, 0,
  ]);

  // Params: 0=featPtr, 1=nodesPtr, 2=rootsPtr, 3=numTrees
  // Locals: 4=t(i32), 5=nodeIdx(i32), 6=nodeOff(i32), 7=attr(i32), 8=depth(i32)
  //         9=sumPath(f64), 10=splitVal(f64)
  const instrs: number[] = [
    0x02, VOID, // outer block
      0x03, VOID, // outer tree loop
        0x20, 4, 0x20, 3, 0x4e, // t >= numTrees
        0x0d, 1, // br_if outer block
        // nodeIdx = i32.load(rootsPtr + (t << 2))
        0x20, 2, 0x20, 4, 0x41, 2, 0x74, 0x6a,
        0x28, 2, 0, 0x21, 5,
        // depth = 0
        0x41, 0, 0x21, 8,
        0x02, VOID, // inner block
          0x03, VOID, // inner walk loop
            // if nodeIdx < 0 -> break inner block
            0x20, 5, 0x41, 0, 0x48, 0x0d, 1,
            // if depth >= 32 -> break inner block
            0x20, 8, 0x41, 32, 0x4e, 0x0d, 1,
            // nodeOff = nodesPtr + nodeIdx * 40
            0x20, 1, 0x20, 5, 0x41, 40, 0x6c, 0x6a, 0x21, 6,
            // attr = i32.trunc_f64_s(f64.load(nodeOff + 0))
            0x20, 6, 0x2b, 3, 0, 0xaa, 0x21, 7,
            // if attr < 0 -> leaf
            0x20, 7, 0x41, 0, 0x48,
            0x04, VOID,
              // sumPath += f64(depth) + f64.load(nodeOff + 32)
              0x20, 9,
              0x20, 8, 0xb7,
              0x20, 6, 0x2b, 3, 32,
              0xa0, 0xa0, 0x21, 9,
              0x0c, 2, // br inner block (0=if, 1=inner loop, 2=inner block)
            0x0b,
            // splitVal = f64.load(nodeOff + 8)
            0x20, 6, 0x2b, 3, 8, 0x21, 10,
            // feat[attr] < splitVal
            0x20, 0, 0x20, 7, 0x41, 3, 0x74, 0x6a, 0x2b, 3, 0,
            0x20, 10, 0x63,
            0x04, VOID,
              // left child: f64.load(nodeOff + 16)
              0x20, 6, 0x2b, 3, 16, 0xaa, 0x21, 5,
            0x05,
              // right child: f64.load(nodeOff + 24)
              0x20, 6, 0x2b, 3, 24, 0xaa, 0x21, 5,
            0x0b,
            // depth++
            0x20, 8, 0x41, 1, 0x6a, 0x21, 8,
            0x0c, 0, // continue inner loop
          0x0b,
        0x0b,
        // t++
        0x20, 4, 0x41, 1, 0x6a, 0x21, 4,
        0x0c, 0, // continue outer loop
      0x0b,
    0x0b,
    // return sumPath / max(1.0, f64(numTrees))
    0x20, 9,
    0x44, ...f64Bytes(1.0),
    0x20, 3, 0xb7,
    0xa5, 0xa3,
  ];

  const body = [
    2, // 2 local groups
    5, I32,
    2, F64,
    ...instrs,
    0x0b,
  ];
  const codeSec = encSec(10, [1, ...uleb(body.length), ...body]);

  const bytes = [
    0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
    ...typeSec,
    ...funcSec,
    ...memSec,
    ...expSec,
    ...codeSec,
  ];
  const out = new Uint8Array(new ArrayBuffer(bytes.length));
  out.set(bytes);
  return out;
}

interface IsoWasmExports {
  memory: WebAssembly.Memory;
  iso_avg_path_length: (featPtr: number, nodesPtr: number, rootsPtr: number, numTrees: number) => number;
}

let cachedIsoBytecode: Uint8Array<ArrayBuffer> | null = null;

export function getIsoForestWasmBytecode(): Uint8Array<ArrayBuffer> {
  if (!cachedIsoBytecode) {
    cachedIsoBytecode = compileLinearMemoryIsoForestWasmBytecode();
  }
  return cachedIsoBytecode;
}

function harmonicC(n: number): number {
  if (n <= 1) return 0;
  return 2 * (Math.log(n - 1) + 0.5772156649) - (2 * (n - 1)) / n;
}

/**
 * High-Frequency Sliding-Window Online Isolation Forest accelerated by Flat Linear-Memory WebAssembly.
 * Flattens all 24 binary trees directly into `wasm.memory.buffer` on rebuild and scores incoming
 * 4D microstructure feature vectors in native WASM machine code (< 2 microseconds per tick).
 */
export class WasmFlatIsolationForest {
  private readonly rng: SeededRNG;
  private readonly windowSize: number;
  private readonly numTrees: number;
  private readonly sampleSize: number;
  private readonly window: number[][] = [];

  private exports: IsoWasmExports | null = null;
  private featView: Float64Array;
  private rootsView: Int32Array;
  private nodesView: Float64Array;
  private nodeCursor = 0;
  public readonly isWasmActive: boolean;

  constructor(windowSize = 96, numTrees = 24, sampleSize = 32, seed = 2024502090) {
    this.windowSize = windowSize;
    this.numTrees = Math.min(ISO_WASM_MAX_TREES, numTrees);
    this.sampleSize = sampleSize;
    this.rng = new SeededRNG(seed);

    let active = false;
    if (typeof WebAssembly !== 'undefined') {
      try {
        const mod = new WebAssembly.Module(getIsoForestWasmBytecode());
        const inst = new WebAssembly.Instance(mod);
        const exp = inst.exports as unknown as IsoWasmExports;
        if (exp.memory instanceof WebAssembly.Memory && typeof exp.iso_avg_path_length === 'function') {
          this.exports = exp;
          const buf = exp.memory.buffer;
          this.featView = new Float64Array(buf, ISO_WASM_FEAT_OFFSET, 8);
          this.rootsView = new Int32Array(buf, ISO_WASM_ROOTS_OFFSET, ISO_WASM_MAX_TREES);
          this.nodesView = new Float64Array(
            buf,
            ISO_WASM_NODES_OFFSET,
            ISO_WASM_MAX_NODES * ISO_WASM_NODE_STRIDE_F64
          );
          active = true;
        } else {
          this.featView = new Float64Array(8);
          this.rootsView = new Int32Array(ISO_WASM_MAX_TREES);
          this.nodesView = new Float64Array(ISO_WASM_MAX_NODES * ISO_WASM_NODE_STRIDE_F64);
        }
      } catch {
        this.featView = new Float64Array(8);
        this.rootsView = new Int32Array(ISO_WASM_MAX_TREES);
        this.nodesView = new Float64Array(ISO_WASM_MAX_NODES * ISO_WASM_NODE_STRIDE_F64);
      }
    } else {
      this.featView = new Float64Array(8);
      this.rootsView = new Int32Array(ISO_WASM_MAX_TREES);
      this.nodesView = new Float64Array(ISO_WASM_MAX_NODES * ISO_WASM_NODE_STRIDE_F64);
    }
    this.isWasmActive = active;

    // Seed benign baseline microstructure distribution
    for (let i = 0; i < 40; i++) {
      this.window.push([
        this.rng.nextNormal() * 0.22,
        this.rng.nextNormal() * 0.16,
        1.0 + Math.abs(this.rng.nextNormal()) * 0.35,
        this.rng.nextNormal() * 0.28,
      ]);
    }
    this.rebuildFlatForest();
  }

  private allocNode(attr: number, splitVal: number, leftIdx: number, rightIdx: number, leafC: number): number {
    if (this.nodeCursor >= ISO_WASM_MAX_NODES) return -1;
    const idx = this.nodeCursor++;
    const base = idx * ISO_WASM_NODE_STRIDE_F64;
    this.nodesView[base] = attr;
    this.nodesView[base + 1] = splitVal;
    this.nodesView[base + 2] = leftIdx;
    this.nodesView[base + 3] = rightIdx;
    this.nodesView[base + 4] = leafC;
    return idx;
  }

  private buildSubtreeFlat(samples: number[][], depth: number, maxDepth: number): number {
    if (depth >= maxDepth || samples.length <= 1 || this.nodeCursor >= ISO_WASM_MAX_NODES - 3) {
      return this.allocNode(-1, 0, -1, -1, harmonicC(samples.length));
    }
    const dim = samples[0].length;
    const attr = Math.floor(this.rng.next() * dim);
    let mn = Infinity;
    let mx = -Infinity;
    for (let i = 0; i < samples.length; i++) {
      const v = samples[i][attr];
      if (v < mn) mn = v;
      if (v > mx) mx = v;
    }
    if (mx - mn < 1e-8) {
      return this.allocNode(-1, 0, -1, -1, harmonicC(samples.length));
    }
    const splitVal = mn + this.rng.next() * (mx - mn);
    const left: number[][] = [];
    const right: number[][] = [];
    for (let i = 0; i < samples.length; i++) {
      if (samples[i][attr] < splitVal) left.push(samples[i]);
      else right.push(samples[i]);
    }
    const myIdx = this.allocNode(attr, splitVal, -1, -1, 0);
    if (myIdx < 0) return -1;
    const lIdx = this.buildSubtreeFlat(left, depth + 1, maxDepth);
    const rIdx = this.buildSubtreeFlat(right, depth + 1, maxDepth);
    const base = myIdx * ISO_WASM_NODE_STRIDE_F64;
    this.nodesView[base + 2] = lIdx;
    this.nodesView[base + 3] = rIdx;
    return myIdx;
  }

  private rebuildFlatForest(): void {
    this.nodeCursor = 0;
    const n = this.window.length;
    const psi = Math.min(this.sampleSize, n);
    const maxDepth = Math.ceil(Math.log2(Math.max(2, psi)));
    for (let t = 0; t < this.numTrees; t++) {
      const sub: number[][] = [];
      for (let k = 0; k < psi; k++) {
        sub.push(this.window[Math.floor(this.rng.next() * n)]);
      }
      this.rootsView[t] = this.buildSubtreeFlat(sub, 0, maxDepth);
    }
  }

  /** Scores a 4D microstructure feature vector inside WASM linear memory and returns s(x) in [0, 1]. */
  scoreAndUpdate(features: number[]): { score: number; computeMicros: number } {
    const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000;
    for (let i = 0; i < Math.min(8, features.length); i++) {
      this.featView[i] = features[i];
    }

    const psi = Math.min(this.sampleSize, this.window.length);
    const cPsi = Math.max(1e-6, harmonicC(Math.max(2, psi)));

    let avgPath: number;
    if (this.exports) {
      avgPath = this.exports.iso_avg_path_length(
        ISO_WASM_FEAT_OFFSET,
        ISO_WASM_NODES_OFFSET,
        ISO_WASM_ROOTS_OFFSET,
        this.numTrees
      );
    } else {
      let sum = 0;
      for (let t = 0; t < this.numTrees; t++) {
        let idx = this.rootsView[t];
        let depth = 0;
        while (idx >= 0 && depth < 32) {
          const base = idx * ISO_WASM_NODE_STRIDE_F64;
          const attr = this.nodesView[base];
          if (attr < 0) {
            sum += depth + this.nodesView[base + 4];
            break;
          }
          idx = this.featView[attr] < this.nodesView[base + 1] ? this.nodesView[base + 2] : this.nodesView[base + 3];
          depth++;
        }
      }
      avgPath = sum / Math.max(1, this.numTrees);
    }

    const score = Math.max(0, Math.min(1, Math.pow(2, -avgPath / cPsi)));

    if (score < 0.72) {
      this.window.push(features.slice(0, 4));
      if (this.window.length > this.windowSize) this.window.shift();
      if (this.window.length % 10 === 0) this.rebuildFlatForest();
    }

    const computeMicros = Math.max(
      0.5,
      (typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000 - t0
    );
    return { score, computeMicros };
  }
}

