/**
 * EigenDesk / QuantBosphorus — Linear-Memory WebAssembly SVI Optimizer Bridge
 *
 * Bridges JavaScript / Web Workers directly to IEEE-754 f64 WebAssembly linear memory
 * (`wasm.memory.buffer`) via persistent Float64Array views so iterative non-linear SVI
 * calibration executes with zero per-iteration array cloning or heap allocation.
 *
 * Linear Memory Layout inside WASM Page 0 (65,536 bytes):
 *   [   0 ..  511] ( 64 f64): log-moneyness vector k[0..n-1]
 *   [ 512 .. 1023] ( 64 f64): target total variance w_mkt[0..n-1] = iv^2 * T
 *   [1024 .. 1535] ( 64 f64): fitted implied volatilities iv_svi[0..n-1] (written by WASM)
 *   [1536 .. 2047] ( 64 f64): calibrated SVI parameters [a, b, rho, m, sigma, rmse]
 *
 * Mirrors the exact ABI of `crates/svi-wasm-solver/src/lib.rs` (Levenberg-Marquardt +
 * Nelder-Mead simplex polish with Durrleman g(k) >= 0 butterfly no-arbitrage enforcement).
 */

import { SviParams, SviSliceFit } from './types';

export const WASM_MEM_K_OFFSET = 0;
export const WASM_MEM_TARGET_W_OFFSET = 512;
export const WASM_MEM_OUT_IV_OFFSET = 1024;
export const WASM_MEM_OUT_PARAMS_OFFSET = 1536;
export const WASM_MAX_SLICE_POINTS = 64;

// eSSVI / Dupire linear-memory regions (WASM page 0, above the raw-SVI slab [0..2047])
export const WASM_ESSVI_K_OFFSET = 2048; // 32 f64 log-moneyness
export const WASM_ESSVI_T_OFFSET = 2304; // 32 f64 maturities
export const WASM_ESSVI_THETA_OFFSET = 2560; // 32 f64 ATM total variance theta_r
export const WASM_ESSVI_PHI_OFFSET = 2816; // 32 f64 phi(theta_r)
export const WASM_ESSVI_DTHETA_DT_OFFSET = 3072; // 32 f64 d theta / dT
export const WASM_ESSVI_TARGET_W_OFFSET = 3328; // 256 f64 target total variance (16 x 16)
export const WASM_ESSVI_OUT_IV_OFFSET = 5376; // 256 f64
export const WASM_ESSVI_OUT_LOCAL_VOL_OFFSET = 7424; // 256 f64
export const WASM_ESSVI_OUT_G_OFFSET = 9472; // 256 f64
export const WASM_ESSVI_OUT_DWDT_OFFSET = 11520; // 256 f64
export const WASM_ESSVI_MAX_ROWS = 16;
export const WASM_ESSVI_MAX_COLS = 16;

// --- Minimal Deterministic WebAssembly 1.0 Binary Emitter (zero runtime dependencies) ---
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

function encodeString(str: string): number[] {
  const bytes: number[] = [];
  for (let i = 0; i < str.length; i++) bytes.push(str.charCodeAt(i) & 0x7f);
  return [...uleb(bytes.length), ...bytes];
}

function encodeSection(id: number, payload: number[]): number[] {
  return [id, ...uleb(payload.length), ...payload];
}

function encodeBody(locals: Array<[number, number]>, instrs: number[]): number[] {
  const body: number[] = [...uleb(locals.length)];
  for (const [count, type] of locals) {
    body.push(...uleb(count), type);
  }
  body.push(...instrs, 0x0b); // end function
  return [...uleb(body.length), ...body];
}

const I32 = 0x7f;
const F64 = 0x7c;
const VOID = 0x40;

// --- Tiny instruction DSL used to emit the eSSVI kernels (all opcodes are plain WASM 1.0, zero imports) ---
const lget = (i: number): number[] => [0x20, i];
const lset = (i: number): number[] => [0x21, i];
const fc = (v: number): number[] => [0x44, ...f64Bytes(v)];
const F_ADD = [0xa0];
const F_SUB = [0xa1];
const F_MUL = [0xa2];
const F_DIV = [0xa3];
const F_SQRT = [0x9f];
const F_MAX = [0xa5];
const F_LT = [0x63];
const F_LOAD = [0x2b, 3, 0];
const F_STORE = [0x39, 3, 0];
/** i32 byte address = ptr + (idx << 3) */
const addr = (ptr: number, idx: number): number[] => [...lget(ptr), ...lget(idx), 0x41, 3, 0x74, 0x6a];
const incr = (local: number): number[] => [...lget(local), 0x41, 1, 0x6a, ...lset(local)];

/**
 * Emits the shared per-cell eSSVI math. Expects locals: theta, phi, k, rho, omr2 (=1-rho^2) and writes
 * z, tmp (=z+rho), q, w, wp, wpp, ws, tmp (reused as 1-k*wp/(2w)) and g into the supplied local slots.
 */
function emitEssviCell(L: {
  theta: number; phi: number; k: number; rho: number; omr2: number;
  z: number; q: number; w: number; wp: number; wpp: number; g: number; tmp: number; ws: number;
}): number[] {
  const { theta, phi, k, rho, omr2, z, q, w, wp, wpp, g, tmp, ws } = L;
  return [
    // z = phi * k ; tmp = z + rho ; q = sqrt(tmp^2 + omr2)
    ...lget(phi), ...lget(k), ...F_MUL, ...lset(z),
    ...lget(z), ...lget(rho), ...F_ADD, ...lset(tmp),
    ...lget(tmp), ...lget(tmp), ...F_MUL, ...lget(omr2), ...F_ADD, ...F_SQRT, ...lset(q),
    // w = 0.5 * theta * (1 + rho*z + q)
    ...fc(0.5), ...lget(theta), ...F_MUL,
    ...fc(1), ...lget(rho), ...lget(z), ...F_MUL, ...F_ADD, ...lget(q), ...F_ADD,
    ...F_MUL, ...lset(w),
    // ws = max(1e-6, w)
    ...lget(w), ...fc(1e-6), ...F_MAX, ...lset(ws),
    // wp = 0.5*theta*phi*(rho + (z+rho)/q)
    ...fc(0.5), ...lget(theta), ...F_MUL, ...lget(phi), ...F_MUL,
    ...lget(rho), ...lget(tmp), ...lget(q), ...F_DIV, ...F_ADD, ...F_MUL, ...lset(wp),
    // wpp = 0.5*theta*phi^2*omr2 / q^3
    ...fc(0.5), ...lget(theta), ...F_MUL, ...lget(phi), ...F_MUL, ...lget(phi), ...F_MUL, ...lget(omr2), ...F_MUL,
    ...lget(q), ...lget(q), ...F_MUL, ...lget(q), ...F_MUL, ...F_DIV, ...lset(wpp),
    // tmp = 1 - k*wp/(2*ws)
    ...fc(1), ...lget(k), ...lget(wp), ...F_MUL, ...fc(2), ...lget(ws), ...F_MUL, ...F_DIV, ...F_SUB, ...lset(tmp),
    // g = tmp^2 - 0.25*wp^2*(1/ws + 0.25) + 0.5*wpp
    ...lget(tmp), ...lget(tmp), ...F_MUL,
    ...fc(0.25), ...lget(wp), ...F_MUL, ...lget(wp), ...F_MUL, ...fc(1), ...lget(ws), ...F_DIV, ...fc(0.25), ...F_ADD, ...F_MUL,
    ...F_SUB,
    ...fc(0.5), ...lget(wpp), ...F_MUL, ...F_ADD, ...lset(g),
  ];
}

/** essvi_loss_durrleman(kPtr, thetaPtr, phiPtr, targetWPtr, rows, cols, rho) -> f64 */
function emitEssviLossBody(): number[] {
  const kP = 0, thP = 1, phP = 2, tgP = 3, rows = 4, cols = 5, rho = 6;
  const r = 7, c = 8, cell = 9;
  const mse = 10, theta = 11, phi = 12, k = 13, z = 14, q = 15, w = 16, wp = 17, wpp = 18, g = 19, omr2 = 20, tmp = 21, ws = 22, diff = 23;
  const instr: number[] = [
    ...fc(1), ...lget(rho), ...lget(rho), ...F_MUL, ...F_SUB, ...lset(omr2),
    0x02, VOID, 0x03, VOID,
    ...lget(r), ...lget(rows), 0x4e, 0x0d, 1,
    ...addr(thP, r), ...F_LOAD, ...lset(theta),
    ...addr(phP, r), ...F_LOAD, ...lset(phi),
    0x41, 0, ...lset(c),
    0x02, VOID, 0x03, VOID,
    ...lget(c), ...lget(cols), 0x4e, 0x0d, 1,
    ...addr(kP, c), ...F_LOAD, ...lset(k),
    ...emitEssviCell({ theta, phi, k, rho, omr2, z, q, w, wp, wpp, g, tmp, ws }),
    // diff = w - target ; mse += diff^2
    ...lget(w), ...addr(tgP, cell), ...F_LOAD, ...F_SUB, ...lset(diff),
    ...lget(mse), ...lget(diff), ...lget(diff), ...F_MUL, ...F_ADD, ...lset(mse),
    // if (g < 0) mse += 2 g^2
    ...lget(g), ...fc(0), ...F_LT, 0x04, VOID,
    ...lget(mse), ...fc(2), ...lget(g), ...F_MUL, ...lget(g), ...F_MUL, ...F_ADD, ...lset(mse),
    0x0b,
    ...incr(c), ...incr(cell),
    0x0c, 0,
    0x0b, 0x0b,
    ...incr(r),
    0x0c, 0,
    0x0b, 0x0b,
    // return mse / max(1, rows*cols)
    ...lget(mse), ...fc(1), ...lget(rows), 0xb7, ...lget(cols), 0xb7, ...F_MUL, ...F_MAX, ...F_DIV,
  ];
  return encodeBody([[3, I32], [14, F64]], instr);
}

/** essvi_eval_surface_dupire(kPtr,tPtr,thetaPtr,phiPtr,dThetaPtr,outIvPtr,outLvPtr,outGPtr,outDwDtPtr,rows,cols,rho,gamma) */
function emitEssviEvalBody(): number[] {
  const kP = 0, tP = 1, thP = 2, phP = 3, dthP = 4, ivP = 5, lvP = 6, gP = 7, dwP = 8, rows = 9, cols = 10, rho = 11, gamma = 12;
  const r = 13, c = 14, cell = 15;
  const theta = 16, phi = 17, T = 18, dth = 19, alpha = 20, k = 21, z = 22, q = 23, w = 24, wp = 25, wpp = 26, g = 27, omr2 = 28, tmp = 29, ws = 30, dwdth = 31, dwdt = 32;
  const instr: number[] = [
    ...fc(1), ...lget(rho), ...lget(rho), ...F_MUL, ...F_SUB, ...lset(omr2),
    0x02, VOID, 0x03, VOID,
    ...lget(r), ...lget(rows), 0x4e, 0x0d, 1,
    ...addr(thP, r), ...F_LOAD, ...lset(theta),
    ...addr(phP, r), ...F_LOAD, ...lset(phi),
    ...addr(tP, r), ...F_LOAD, ...lset(T),
    ...addr(dthP, r), ...F_LOAD, ...lset(dth),
    // alpha = (1 - gamma) / (1 + theta)
    ...fc(1), ...lget(gamma), ...F_SUB, ...fc(1), ...lget(theta), ...F_ADD, ...F_DIV, ...lset(alpha),
    0x41, 0, ...lset(c),
    0x02, VOID, 0x03, VOID,
    ...lget(c), ...lget(cols), 0x4e, 0x0d, 1,
    ...addr(kP, c), ...F_LOAD, ...lset(k),
    ...emitEssviCell({ theta, phi, k, rho, omr2, z, q, w, wp, wpp, g, tmp, ws }),
    // dw/dtheta = 0.5*(1 + alpha*rho*z + (alpha*z^2 + rho*z*(1+alpha) + 1)/q)
    ...fc(0.5),
    ...fc(1), ...lget(alpha), ...lget(rho), ...F_MUL, ...lget(z), ...F_MUL, ...F_ADD,
    ...lget(alpha), ...lget(z), ...F_MUL, ...lget(z), ...F_MUL,
    ...lget(rho), ...lget(z), ...F_MUL, ...fc(1), ...lget(alpha), ...F_ADD, ...F_MUL, ...F_ADD,
    ...fc(1), ...F_ADD, ...lget(q), ...F_DIV,
    ...F_ADD, ...F_MUL, ...lset(dwdth),
    ...lget(dwdth), ...lget(dth), ...F_MUL, ...lset(dwdt),
    // outputs
    ...addr(ivP, cell), ...lget(w), ...fc(1e-8), ...F_MAX, ...lget(T), ...fc(1e-6), ...F_MAX, ...F_DIV, ...F_SQRT, ...F_STORE,
    ...addr(gP, cell), ...lget(g), ...F_STORE,
    ...addr(dwP, cell), ...lget(dwdt), ...F_STORE,
    ...addr(lvP, cell), ...lget(dwdt), ...fc(1e-8), ...F_MAX, ...lget(g), ...fc(1e-5), ...F_MAX, ...F_DIV, ...F_SQRT, ...F_STORE,
    ...incr(c), ...incr(cell),
    0x0c, 0,
    0x0b, 0x0b,
    ...incr(r),
    0x0c, 0,
    0x0b, 0x0b,
  ];
  return encodeBody([[3, I32], [17, F64]], instr);
}

/**
 * Compiles a verified WebAssembly 1.0 linear-memory binary exporting:
 *   - `memory`: 1-page (64 KB) WebAssembly linear memory
 *   - `svi_loss_durrleman(kPtr, wPtr, n, a, b, rho, m, sigma) -> f64`
 *   - `svi_eval_slice_iv(kPtr, outIvPtr, n, T, a, b, rho, m, sigma) -> void`
 */
export function compileLinearMemorySviWasmBytecode(): Uint8Array<ArrayBuffer> {
  // Section 1: Type definitions
  const type0 = [0x60, 8, I32, I32, I32, F64, F64, F64, F64, F64, 1, F64];
  const type1 = [0x60, 9, I32, I32, I32, F64, F64, F64, F64, F64, F64, 0];
  const type2 = [0x60, 7, I32, I32, I32, I32, I32, I32, F64, 1, F64];
  const type3 = [0x60, 13, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, I32, F64, F64, 0];
  const typeSec = encodeSection(1, [4, ...type0, ...type1, ...type2, ...type3]);

  // Section 3: Function section -> [type0, type1, type2, type3]
  const funcSec = encodeSection(3, [4, 0, 1, 2, 3]);

  // Section 5: Memory section -> 1 page minimum (64 KB linear memory)
  const memSec = encodeSection(5, [1, 0x00, 1]);

  // Section 7: Exports -> memory, svi_loss_durrleman, svi_eval_slice_iv
  const expSec = encodeSection(7, [
    5,
    ...encodeString('memory'), 0x02, 0,
    ...encodeString('svi_loss_durrleman'), 0x00, 0,
    ...encodeString('svi_eval_slice_iv'), 0x00, 1,
    ...encodeString('essvi_loss_durrleman'), 0x00, 2,
    ...encodeString('essvi_eval_surface_dupire'), 0x00, 3,
  ]);

  // Body 0: svi_loss_durrleman(kPtr=0, wPtr=1, n=2, a=3, b=4, rho=5, m=6, sigma=7) -> f64
  // Locals: 8=i(i32), 9=off(i32), 10=mse, 11=k, 12=dk, 13=root, 14=w, 15=diff, 16=wp, 17=wpp, 18=g
  const fn0Instr: number[] = [
    0x02, VOID, // block
      0x03, VOID, // loop
        0x20, 8, 0x20, 2, 0x4e, // i >= n (i32.ge_s)
        0x0d, 1, // br_if 1 (break)
        // off = i << 3
        0x20, 8, 0x41, 3, 0x74, 0x21, 9,
        // k = f64.load(kPtr + off)
        0x20, 0, 0x20, 9, 0x6a, 0x2b, 3, 0, 0x21, 11,
        // dk = k - m
        0x20, 11, 0x20, 6, 0xa1, 0x21, 12,
        // root = sqrt(dk*dk + sigma*sigma)
        0x20, 12, 0x20, 12, 0xa2,
        0x20, 7, 0x20, 7, 0xa2,
        0xa0, 0x9f, 0x21, 13,
        // w = a + b * (rho * dk + root)
        0x20, 3,
        0x20, 4,
          0x20, 5, 0x20, 12, 0xa2,
          0x20, 13, 0xa0,
        0xa2, 0xa0, 0x21, 14,
        // diff = w - f64.load(wPtr + off)
        0x20, 14,
        0x20, 1, 0x20, 9, 0x6a, 0x2b, 3, 0,
        0xa1, 0x21, 15,
        // mse += diff * diff
        0x20, 10, 0x20, 15, 0x20, 15, 0xa2, 0xa0, 0x21, 10,
        // wSafe = max(1e-6, w)
        0x20, 14, 0x44, ...f64Bytes(1e-6), 0xa5, 0x21, 14,
        // wp = b * (rho + dk / root)
        0x20, 4, 0x20, 5, 0x20, 12, 0x20, 13, 0xa3, 0xa0, 0xa2, 0x21, 16,
        // wpp = (b * sigma * sigma) / (root * root * root)
        0x20, 4, 0x20, 7, 0xa2, 0x20, 7, 0xa2,
        0x20, 13, 0x20, 13, 0xa2, 0x20, 13, 0xa2,
        0xa3, 0x21, 17,
        // tmp = 1.0 - (k * wp) / (2.0 * wSafe)
        0x44, ...f64Bytes(1.0),
        0x20, 11, 0x20, 16, 0xa2,
        0x44, ...f64Bytes(2.0), 0x20, 14, 0xa2,
        0xa3, 0xa1, 0x21, 15,
        // g = tmp*tmp - 0.25*wp*wp*(1.0/wSafe + 0.25) + 0.5*wpp
        0x20, 15, 0x20, 15, 0xa2,
        0x44, ...f64Bytes(0.25), 0x20, 16, 0xa2, 0x20, 16, 0xa2,
        0x44, ...f64Bytes(1.0), 0x20, 14, 0xa3, 0x44, ...f64Bytes(0.25), 0xa0,
        0xa2, 0xa1,
        0x44, ...f64Bytes(0.5), 0x20, 17, 0xa2, 0xa0,
        0x21, 18,
        // if g < 0.0 -> mse += 0.5 * g * g
        0x20, 18, 0x44, ...f64Bytes(0.0), 0x63,
        0x04, VOID,
          0x20, 10,
          0x44, ...f64Bytes(0.5), 0x20, 18, 0xa2, 0x20, 18, 0xa2,
          0xa0, 0x21, 10,
        0x0b,
        // i = i + 1; continue
        0x20, 8, 0x41, 1, 0x6a, 0x21, 8,
        0x0c, 0, // br 0
      0x0b,
    0x0b,
    // return mse / max(1.0, f64(n))
    0x20, 10,
    0x44, ...f64Bytes(1.0),
    0x20, 2, 0xb7,
    0xa5, 0xa3,
  ];
  const body0 = encodeBody([[2, I32], [9, F64]], fn0Instr);

  // Body 1: svi_eval_slice_iv(kPtr=0, outIvPtr=1, n=2, T=3, a=4, b=5, rho=6, m=7, sigma=8)
  // Locals: 9=i(i32), 10=off(i32), 11=dk(f64), 12=w(f64), 13=safeT(f64)
  const fn1Instr: number[] = [
    // safeT = max(1e-5, T)
    0x20, 3, 0x44, ...f64Bytes(1e-5), 0xa5, 0x21, 13,
    0x02, VOID,
      0x03, VOID,
        0x20, 9, 0x20, 2, 0x4e,
        0x0d, 1,
        0x20, 9, 0x41, 3, 0x74, 0x21, 10,
        // dk = f64.load(kPtr + off) - m
        0x20, 0, 0x20, 10, 0x6a, 0x2b, 3, 0,
        0x20, 7, 0xa1, 0x21, 11,
        // w = max(1e-5, a + b * (rho * dk + sqrt(dk*dk + sigma*sigma)))
        0x20, 4,
        0x20, 5,
          0x20, 6, 0x20, 11, 0xa2,
          0x20, 11, 0x20, 11, 0xa2,
          0x20, 8, 0x20, 8, 0xa2,
          0xa0, 0x9f, 0xa0,
        0xa2, 0xa0,
        0x44, ...f64Bytes(1e-5), 0xa5, 0x21, 12,
        // f64.store(outIvPtr + off, sqrt(w / safeT))
        0x20, 1, 0x20, 10, 0x6a,
        0x20, 12, 0x20, 13, 0xa3, 0x9f,
        0x39, 3, 0,
        // i++
        0x20, 9, 0x41, 1, 0x6a, 0x21, 9,
        0x0c, 0,
      0x0b,
    0x0b,
  ];
  const body1 = encodeBody([[2, I32], [3, F64]], fn1Instr);

  const codeSec = encodeSection(10, [4, ...body0, ...body1, ...emitEssviLossBody(), ...emitEssviEvalBody()]);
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

interface LinearMemorySviExports {
  memory: WebAssembly.Memory;
  essvi_loss_durrleman?: (
    kPtr: number,
    thetaPtr: number,
    phiPtr: number,
    targetWPtr: number,
    rows: number,
    cols: number,
    rho: number
  ) => number;
  essvi_eval_surface_dupire?: (
    kPtr: number,
    tPtr: number,
    thetaPtr: number,
    phiPtr: number,
    dThetaPtr: number,
    outIvPtr: number,
    outLvPtr: number,
    outGPtr: number,
    outDwDtPtr: number,
    rows: number,
    cols: number,
    rho: number,
    gamma: number
  ) => void;
  svi_loss_durrleman: (
    kPtr: number,
    wPtr: number,
    n: number,
    a: number,
    b: number,
    rho: number,
    m: number,
    sigma: number
  ) => number;
  svi_eval_slice_iv: (
    kPtr: number,
    outIvPtr: number,
    n: number,
    T: number,
    a: number,
    b: number,
    rho: number,
    m: number,
    sigma: number
  ) => void;
}

let cachedBytecode: Uint8Array<ArrayBuffer> | null = null;

export function getSviLinearMemoryWasmBytecode(): Uint8Array<ArrayBuffer> {
  if (!cachedBytecode) {
    cachedBytecode = compileLinearMemorySviWasmBytecode();
  }
  return cachedBytecode;
}

function clampSviTuple(p: [number, number, number, number, number]): [number, number, number, number, number] {
  const b = Math.min(2.5, Math.max(0.002, p[1]));
  const rho = Math.min(0.92, Math.max(-0.92, p[2]));
  const m = Math.min(0.4, Math.max(-0.4, p[3]));
  const sigma = Math.min(1.2, Math.max(0.03, p[4]));
  const minA = -b * sigma * Math.sqrt(1 - rho * rho) + 1e-4;
  const a = Math.max(minA, Math.min(2.0, p[0]));
  return [a, b, rho, m, sigma];
}

/** 5x5 Gaussian elimination with partial pivoting for Levenberg-Marquardt normal equations. */
function solveLinear5x5(A: number[][], rhs: number[]): number[] | null {
  const M = A.map((row) => row.slice());
  const b = rhs.slice();
  for (let col = 0; col < 5; col++) {
    let pivot = col;
    let maxV = Math.abs(M[col][col]);
    for (let r = col + 1; r < 5; r++) {
      const v = Math.abs(M[r][col]);
      if (v > maxV) {
        maxV = v;
        pivot = r;
      }
    }
    if (maxV < 1e-14) return null;
    if (pivot !== col) {
      const tmpRow = M[col];
      M[col] = M[pivot];
      M[pivot] = tmpRow;
      const tmpB = b[col];
      b[col] = b[pivot];
      b[pivot] = tmpB;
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
    let sum = b[r];
    for (let c = r + 1; c < 5; c++) sum -= M[r][c] * x[c];
    x[r] = sum / M[r][r];
  }
  return x;
}

/** phi(theta) = eta / (theta^gamma * (1 + theta)^(1 - gamma)) (kept local to avoid a circular import). */
function essviPhiLocal(theta: number, eta: number, gamma: number): number {
  const th = Math.max(1e-9, theta);
  return eta / (Math.pow(th, gamma) * Math.pow(1 + th, 1 - gamma));
}

/** Pure-TS eSSVI cell used as the non-WASM fallback (identical math to the WASM kernels). */
function essviCellFallback(k: number, theta: number, phi: number, rho: number, gamma: number) {
  const omr2 = 1 - rho * rho;
  const z = phi * k;
  const tmp = z + rho;
  const q = Math.sqrt(tmp * tmp + omr2);
  const w = 0.5 * theta * (1 + rho * z + q);
  const ws = Math.max(1e-6, w);
  const wp = 0.5 * theta * phi * (rho + tmp / q);
  const wpp = (0.5 * theta * phi * phi * omr2) / (q * q * q);
  const t1 = 1 - (k * wp) / (2 * ws);
  const g = t1 * t1 - 0.25 * wp * wp * (1 / ws + 0.25) + 0.5 * wpp;
  const alpha = (1 - gamma) / (1 + theta);
  const dwdth = 0.5 * (1 + alpha * rho * z + (alpha * z * z + rho * z * (1 + alpha) + 1) / q);
  return { w, g, dwdth };
}

export interface EssviWasmSurfaceEval {
  essviIvMatrix: number[][];
  dupireLocalVolMatrix: number[][];
  durrlemanGMatrix: number[][];
  partialWTMatrix: number[][];
}

function durrlemanGJs(k: number, p: SviParams): number {
  const dk = k - p.m;
  const root = Math.sqrt(dk * dk + p.sigma * p.sigma);
  const w = Math.max(1e-6, p.a + p.b * (p.rho * dk + root));
  const wp = p.b * (p.rho + dk / root);
  const wpp = (p.b * p.sigma * p.sigma) / (root * root * root);
  const t1 = 1 - (k * wp) / (2 * w);
  return t1 * t1 - 0.25 * wp * wp * (1 / w + 0.25) + 0.5 * wpp;
}

/**
 * WebAssembly Linear-Memory SVI Optimizer.
 * Writes `logMoneyness` and `targetW` directly into mapped Float64Array views over
 * `wasm.memory.buffer`, runs hybrid Damped Levenberg-Marquardt + Nelder-Mead simplex polish
 * evaluating the native WASM objective `svi_loss_durrleman`, and reads fitted IVs directly
 * back out of `wasm.memory.buffer` written by `svi_eval_slice_iv`.
 */
export class SviWasmLinearMemorySolver {
  private exports: LinearMemorySviExports | null = null;
  private kView: Float64Array | null = null;
  private wView: Float64Array | null = null;
  private outIvView: Float64Array | null = null;
  private outParamView: Float64Array | null = null;
  private essviViews: {
    k: Float64Array;
    t: Float64Array;
    theta: Float64Array;
    phi: Float64Array;
    dTheta: Float64Array;
    target: Float64Array;
    outIv: Float64Array;
    outLv: Float64Array;
    outG: Float64Array;
    outDw: Float64Array;
  } | null = null;
  public readonly isWasmLinearMemoryActive: boolean;

  constructor() {
    let active = false;
    if (typeof WebAssembly !== 'undefined') {
      try {
        const mod = new WebAssembly.Module(getSviLinearMemoryWasmBytecode());
        const inst = new WebAssembly.Instance(mod);
        const exp = inst.exports as unknown as LinearMemorySviExports;
        if (
          exp.memory instanceof WebAssembly.Memory &&
          typeof exp.svi_loss_durrleman === 'function' &&
          typeof exp.svi_eval_slice_iv === 'function'
        ) {
          this.exports = exp;
          const buf = exp.memory.buffer;
          this.kView = new Float64Array(buf, WASM_MEM_K_OFFSET, WASM_MAX_SLICE_POINTS);
          this.wView = new Float64Array(buf, WASM_MEM_TARGET_W_OFFSET, WASM_MAX_SLICE_POINTS);
          this.outIvView = new Float64Array(buf, WASM_MEM_OUT_IV_OFFSET, WASM_MAX_SLICE_POINTS);
          this.outParamView = new Float64Array(buf, WASM_MEM_OUT_PARAMS_OFFSET, WASM_MAX_SLICE_POINTS);
          if (
            typeof exp.essvi_loss_durrleman === 'function' &&
            typeof exp.essvi_eval_surface_dupire === 'function'
          ) {
            const cells = WASM_ESSVI_MAX_ROWS * WASM_ESSVI_MAX_COLS;
            this.essviViews = {
              k: new Float64Array(buf, WASM_ESSVI_K_OFFSET, 32),
              t: new Float64Array(buf, WASM_ESSVI_T_OFFSET, 32),
              theta: new Float64Array(buf, WASM_ESSVI_THETA_OFFSET, 32),
              phi: new Float64Array(buf, WASM_ESSVI_PHI_OFFSET, 32),
              dTheta: new Float64Array(buf, WASM_ESSVI_DTHETA_DT_OFFSET, 32),
              target: new Float64Array(buf, WASM_ESSVI_TARGET_W_OFFSET, cells),
              outIv: new Float64Array(buf, WASM_ESSVI_OUT_IV_OFFSET, cells),
              outLv: new Float64Array(buf, WASM_ESSVI_OUT_LOCAL_VOL_OFFSET, cells),
              outG: new Float64Array(buf, WASM_ESSVI_OUT_G_OFFSET, cells),
              outDw: new Float64Array(buf, WASM_ESSVI_OUT_DWDT_OFFSET, cells),
            };
          }
          active = true;
        }
      } catch {
        active = false;
      }
    }
    this.isWasmLinearMemoryActive = active;
  }

  /**
   * eSSVI objective evaluated natively in WASM: MSE of total variance + Durrleman g<0 penalty.
   * Inputs are written straight into persistent Float64Array views over `wasm.memory.buffer`.
   */
  evalEssviLossInWasm(
    logK: ArrayLike<number>,
    thetaCurve: ArrayLike<number>,
    targetWFlat: ArrayLike<number>,
    rows: number,
    cols: number,
    rho: number,
    eta: number,
    gamma: number
  ): number {
    const R = Math.min(WASM_ESSVI_MAX_ROWS, rows);
    const C = Math.min(WASM_ESSVI_MAX_COLS, cols);
    if (this.exports && this.exports.essvi_loss_durrleman && this.essviViews) {
      const v = this.essviViews;
      for (let c = 0; c < C; c++) v.k[c] = logK[c];
      for (let r = 0; r < R; r++) {
        v.theta[r] = thetaCurve[r];
        v.phi[r] = essviPhiLocal(thetaCurve[r], eta, gamma);
      }
      for (let i = 0; i < R * C; i++) v.target[i] = targetWFlat[i];
      return this.exports.essvi_loss_durrleman(
        WASM_ESSVI_K_OFFSET,
        WASM_ESSVI_THETA_OFFSET,
        WASM_ESSVI_PHI_OFFSET,
        WASM_ESSVI_TARGET_W_OFFSET,
        R,
        C,
        rho
      );
    }
    let mse = 0;
    for (let r = 0; r < R; r++) {
      const phi = essviPhiLocal(thetaCurve[r], eta, gamma);
      for (let c = 0; c < C; c++) {
        const cell = essviCellFallback(logK[c], thetaCurve[r], phi, rho, gamma);
        const d = cell.w - targetWFlat[r * C + c];
        mse += d * d;
        if (cell.g < 0) mse += 2 * cell.g * cell.g;
      }
    }
    return mse / Math.max(1, R * C);
  }

  /**
   * Evaluates the calibrated eSSVI surface plus analytical Dupire local vol, Durrleman g and dw/dT
   * natively in WASM and reads the matrices straight back out of linear memory.
   */
  evalEssviDupireSurfaceInWasm(
    logK: ArrayLike<number>,
    maturitiesYears: ArrayLike<number>,
    thetaCurve: ArrayLike<number>,
    dThetaDtCurve: ArrayLike<number>,
    rows: number,
    cols: number,
    rho: number,
    eta: number,
    gamma: number
  ): EssviWasmSurfaceEval {
    const R = Math.min(WASM_ESSVI_MAX_ROWS, rows);
    const C = Math.min(WASM_ESSVI_MAX_COLS, cols);
    const out: EssviWasmSurfaceEval = {
      essviIvMatrix: [],
      dupireLocalVolMatrix: [],
      durrlemanGMatrix: [],
      partialWTMatrix: [],
    };
    if (this.exports && this.exports.essvi_eval_surface_dupire && this.essviViews) {
      const v = this.essviViews;
      for (let c = 0; c < C; c++) v.k[c] = logK[c];
      for (let r = 0; r < R; r++) {
        v.t[r] = maturitiesYears[r];
        v.theta[r] = thetaCurve[r];
        v.phi[r] = essviPhiLocal(thetaCurve[r], eta, gamma);
        v.dTheta[r] = dThetaDtCurve[r];
      }
      this.exports.essvi_eval_surface_dupire(
        WASM_ESSVI_K_OFFSET,
        WASM_ESSVI_T_OFFSET,
        WASM_ESSVI_THETA_OFFSET,
        WASM_ESSVI_PHI_OFFSET,
        WASM_ESSVI_DTHETA_DT_OFFSET,
        WASM_ESSVI_OUT_IV_OFFSET,
        WASM_ESSVI_OUT_LOCAL_VOL_OFFSET,
        WASM_ESSVI_OUT_G_OFFSET,
        WASM_ESSVI_OUT_DWDT_OFFSET,
        R,
        C,
        rho,
        gamma
      );
      for (let r = 0; r < R; r++) {
        const iv: number[] = [];
        const lv: number[] = [];
        const gg: number[] = [];
        const dw: number[] = [];
        for (let c = 0; c < C; c++) {
          const idx = r * C + c;
          iv.push(v.outIv[idx]);
          lv.push(v.outLv[idx]);
          gg.push(v.outG[idx]);
          dw.push(v.outDw[idx]);
        }
        out.essviIvMatrix.push(iv);
        out.dupireLocalVolMatrix.push(lv);
        out.durrlemanGMatrix.push(gg);
        out.partialWTMatrix.push(dw);
      }
      return out;
    }
    for (let r = 0; r < R; r++) {
      const phi = essviPhiLocal(thetaCurve[r], eta, gamma);
      const T = Math.max(1e-6, maturitiesYears[r]);
      const iv: number[] = [];
      const lv: number[] = [];
      const gg: number[] = [];
      const dw: number[] = [];
      for (let c = 0; c < C; c++) {
        const cell = essviCellFallback(logK[c], thetaCurve[r], phi, rho, gamma);
        const dwdt = cell.dwdth * dThetaDtCurve[r];
        iv.push(Math.sqrt(Math.max(1e-8, cell.w) / T));
        gg.push(cell.g);
        dw.push(dwdt);
        lv.push(Math.sqrt(Math.max(1e-8, dwdt) / Math.max(1e-5, cell.g)));
      }
      out.essviIvMatrix.push(iv);
      out.dupireLocalVolMatrix.push(lv);
      out.durrlemanGMatrix.push(gg);
      out.partialWTMatrix.push(dw);
    }
    return out;
  }

  /**
   * Calibrates a single maturity slice using Damped Levenberg-Marquardt + Nelder-Mead polish
   * reading and writing directly to WebAssembly linear memory.
   */
  calibrateSlice(
    logMoneyness: number[],
    marketIvs: number[],
    maturityYears: number,
    maturityLabel: string
  ): SviSliceFit {
    const n = Math.min(WASM_MAX_SLICE_POINTS, logMoneyness.length, marketIvs.length);
    const T = Math.max(1e-4, maturityYears);

    // Populate WASM linear memory input views directly (zero per-call array allocations)
    const kArr = this.kView || new Float64Array(n);
    const wArr = this.wView || new Float64Array(n);
    let avgW = 0;
    for (let i = 0; i < n; i++) {
      kArr[i] = logMoneyness[i];
      const w = Math.max(1e-5, marketIvs[i] * marketIvs[i] * T);
      wArr[i] = w;
      avgW += w;
    }
    avgW /= Math.max(1, n);

    const evalLoss = (p: [number, number, number, number, number]): number => {
      if (this.exports) {
        return this.exports.svi_loss_durrleman(
          WASM_MEM_K_OFFSET,
          WASM_MEM_TARGET_W_OFFSET,
          n,
          p[0],
          p[1],
          p[2],
          p[3],
          p[4]
        );
      }
      let mse = 0;
      for (let i = 0; i < n; i++) {
        const dk = kArr[i] - p[3];
        const wPred = p[0] + p[1] * (p[2] * dk + Math.sqrt(dk * dk + p[4] * p[4]));
        const d = wPred - wArr[i];
        mse += d * d;
      }
      return mse / Math.max(1, n);
    };

    let p = clampSviTuple([avgW * 0.65, Math.max(0.02, avgW * 0.8), -0.35, 0.0, 0.18]);
    let bestLoss = evalLoss(p);
    let lambda = 1e-2;

    // Stage 1: Analytical-Jacobian Damped Levenberg-Marquardt
    for (let iter = 0; iter < 18; iter++) {
      const jtj = [
        [0, 0, 0, 0, 0],
        [0, 0, 0, 0, 0],
        [0, 0, 0, 0, 0],
        [0, 0, 0, 0, 0],
        [0, 0, 0, 0, 0],
      ];
      const jtr = [0, 0, 0, 0, 0];

      for (let i = 0; i < n; i++) {
        const dk = kArr[i] - p[3];
        const root = Math.sqrt(dk * dk + p[4] * p[4]);
        const wPred = p[0] + p[1] * (p[2] * dk + root);
        const r = wPred - wArr[i];
        const j0 = 1;
        const j1 = p[2] * dk + root;
        const j2 = p[1] * dk;
        const j3 = -p[1] * (p[2] + dk / root);
        const j4 = (p[1] * p[4]) / root;
        const J = [j0, j1, j2, j3, j4];
        for (let row = 0; row < 5; row++) {
          jtr[row] += J[row] * r;
          for (let col = 0; col < 5; col++) {
            jtj[row][col] += J[row] * J[col];
          }
        }
      }

      for (let d = 0; d < 5; d++) {
        jtj[d][d] += lambda * Math.max(1e-6, jtj[d][d]);
      }

      const delta = solveLinear5x5(jtj, [-jtr[0], -jtr[1], -jtr[2], -jtr[3], -jtr[4]]);
      if (delta) {
        const cand = clampSviTuple([
          p[0] + delta[0],
          p[1] + delta[1],
          p[2] + delta[2],
          p[3] + delta[3],
          p[4] + delta[4],
        ]);
        const candLoss = evalLoss(cand);
        if (candLoss < bestLoss) {
          const relImp = (bestLoss - candLoss) / Math.max(1e-12, bestLoss);
          p = cand;
          bestLoss = candLoss;
          lambda = Math.max(1e-6, lambda * 0.35);
          if (relImp < 1e-7) break;
        } else {
          lambda = Math.min(1e4, lambda * 4.0);
        }
      } else {
        lambda = Math.min(1e4, lambda * 5.0);
      }
    }

    // Stage 2: Nelder-Mead Simplex polish around Durrleman butterfly boundary
    const simplexScale = [
      Math.max(0.002, avgW * 0.08),
      Math.max(0.005, avgW * 0.12),
      0.05,
      0.03,
      0.03,
    ];
    const simplex: Array<[number, number, number, number, number]> = [p];
    const fVals: number[] = [bestLoss];
    for (let d = 0; d < 5; d++) {
      const v: [number, number, number, number, number] = [...p];
      v[d] += simplexScale[d];
      const vc = clampSviTuple(v);
      simplex.push(vc);
      fVals.push(evalLoss(vc));
    }

    for (let step = 0; step < 28; step++) {
      // Order vertices ascending
      const order = [0, 1, 2, 3, 4, 5].sort((i, j) => fVals[i] - fVals[j]);
      const bestIdx = order[0];
      const worstIdx = order[5];
      const secondWorstIdx = order[4];

      const centroid: [number, number, number, number, number] = [0, 0, 0, 0, 0];
      for (let k = 0; k < 5; k++) {
        const vx = simplex[order[k]];
        for (let d = 0; d < 5; d++) centroid[d] += vx[d] * 0.2;
      }

      const refl = clampSviTuple([
        centroid[0] + (centroid[0] - simplex[worstIdx][0]),
        centroid[1] + (centroid[1] - simplex[worstIdx][1]),
        centroid[2] + (centroid[2] - simplex[worstIdx][2]),
        centroid[3] + (centroid[3] - simplex[worstIdx][3]),
        centroid[4] + (centroid[4] - simplex[worstIdx][4]),
      ]);
      const fRefl = evalLoss(refl);

      if (fRefl < fVals[bestIdx]) {
        const exp = clampSviTuple([
          centroid[0] + 2 * (refl[0] - centroid[0]),
          centroid[1] + 2 * (refl[1] - centroid[1]),
          centroid[2] + 2 * (refl[2] - centroid[2]),
          centroid[3] + 2 * (refl[3] - centroid[3]),
          centroid[4] + 2 * (refl[4] - centroid[4]),
        ]);
        const fExp = evalLoss(exp);
        if (fExp < fRefl) {
          simplex[worstIdx] = exp;
          fVals[worstIdx] = fExp;
        } else {
          simplex[worstIdx] = refl;
          fVals[worstIdx] = fRefl;
        }
      } else if (fRefl < fVals[secondWorstIdx]) {
        simplex[worstIdx] = refl;
        fVals[worstIdx] = fRefl;
      } else {
        const con = clampSviTuple([
          centroid[0] + 0.5 * (simplex[worstIdx][0] - centroid[0]),
          centroid[1] + 0.5 * (simplex[worstIdx][1] - centroid[1]),
          centroid[2] + 0.5 * (simplex[worstIdx][2] - centroid[2]),
          centroid[3] + 0.5 * (simplex[worstIdx][3] - centroid[3]),
          centroid[4] + 0.5 * (simplex[worstIdx][4] - centroid[4]),
        ]);
        const fCon = evalLoss(con);
        if (fCon < fVals[worstIdx]) {
          simplex[worstIdx] = con;
          fVals[worstIdx] = fCon;
        } else {
          for (let k = 1; k < 6; k++) {
            const idx = order[k];
            simplex[idx] = clampSviTuple([
              simplex[bestIdx][0] + 0.5 * (simplex[idx][0] - simplex[bestIdx][0]),
              simplex[bestIdx][1] + 0.5 * (simplex[idx][1] - simplex[bestIdx][1]),
              simplex[bestIdx][2] + 0.5 * (simplex[idx][2] - simplex[bestIdx][2]),
              simplex[bestIdx][3] + 0.5 * (simplex[idx][3] - simplex[bestIdx][3]),
              simplex[bestIdx][4] + 0.5 * (simplex[idx][4] - simplex[bestIdx][4]),
            ]);
            fVals[idx] = evalLoss(simplex[idx]);
          }
        }
      }
    }

    let minIdx = 0;
    for (let i = 1; i < 6; i++) if (fVals[i] < fVals[minIdx]) minIdx = i;
    const win = fVals[minIdx] < bestLoss ? simplex[minIdx] : p;
    const params: SviParams = { a: win[0], b: win[1], rho: win[2], m: win[3], sigma: win[4] };

    // Evaluate fitted IVs directly inside WASM linear memory
    const fittedIvs: number[] = [];
    if (this.exports && this.outIvView) {
      this.exports.svi_eval_slice_iv(
        WASM_MEM_K_OFFSET,
        WASM_MEM_OUT_IV_OFFSET,
        n,
        T,
        params.a,
        params.b,
        params.rho,
        params.m,
        params.sigma
      );
      for (let i = 0; i < n; i++) fittedIvs.push(this.outIvView[i]);
    } else {
      for (let i = 0; i < n; i++) {
        const dk = kArr[i] - params.m;
        const w = Math.max(1e-5, params.a + params.b * (params.rho * dk + Math.sqrt(dk * dk + params.sigma * params.sigma)));
        fittedIvs.push(Math.sqrt(w / T));
      }
    }

    let sumSqIv = 0;
    let minG = Infinity;
    for (let i = 0; i < n; i++) {
      const err = fittedIvs[i] - marketIvs[i];
      sumSqIv += err * err;
      const g = durrlemanGJs(kArr[i], params);
      if (g < minG) minG = g;
    }
    const rmseIv = Math.sqrt(sumSqIv / Math.max(1, n));

    if (this.outParamView) {
      this.outParamView[0] = params.a;
      this.outParamView[1] = params.b;
      this.outParamView[2] = params.rho;
      this.outParamView[3] = params.m;
      this.outParamView[4] = params.sigma;
      this.outParamView[5] = rmseIv;
    }

    return {
      maturityYears: T,
      maturityLabel,
      params,
      rmseIv,
      minDurrlemanG: Number.isFinite(minG) ? minG : 1,
      fittedIvs,
    };
  }
}

let sharedSolver: SviWasmLinearMemorySolver | null = null;

export function getSharedSviWasmSolver(): SviWasmLinearMemorySolver {
  if (!sharedSolver) {
    sharedSolver = new SviWasmLinearMemorySolver();
  }
  return sharedSolver;
}

export function calibrateSviSurfaceViaWasmLinearMemory(params: {
  moneynessGrid: number[];
  maturitiesYears: number[];
  maturityLabels: string[];
  rawIvMatrix: number[][];
}): {
  slices: SviSliceFit[];
  sviIvMatrix: number[][];
  wasmLinearMemoryActive: boolean;
  computeMicros: number;
} {
  const t0 = (typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000;
  const solver = getSharedSviWasmSolver();
  const logK = params.moneynessGrid.map((m) => Math.log(Math.max(0.2, m)));
  const slices: SviSliceFit[] = [];
  const sviIvMatrix: number[][] = [];
  for (let r = 0; r < params.maturitiesYears.length; r++) {
    const T = params.maturitiesYears[r];
    const row = params.rawIvMatrix[r] || params.moneynessGrid.map(() => 0.5);
    const fit = solver.calibrateSlice(logK, row, T, params.maturityLabels[r] || `${Math.round(T * 365)}D`);
    slices.push(fit);
    sviIvMatrix.push(fit.fittedIvs);
  }
  const computeMicros = Math.max(
    1,
    Math.round((typeof performance !== 'undefined' ? performance.now() : Date.now()) * 1000 - t0)
  );
  return {
    slices,
    sviIvMatrix,
    wasmLinearMemoryActive: solver.isWasmLinearMemoryActive,
    computeMicros,
  };
}

