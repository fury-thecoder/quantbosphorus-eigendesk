# EigenDesk / QuantBosphorus — Zero-Copy Concurrency (`SharedArrayBuffer`) & Rust $\rightarrow$ WebAssembly Polyglot Architecture

> **Author:** Utkan Salkım (`2024502090`) — Boğaziçi University MIS 233.01  
> **Modules Covered:** Module 1 (Web Worker Thread Isolation & `SharedArrayBuffer` Memory Map) & Module 2 (Rust $\rightarrow$ WebAssembly SVI Non-Linear Optimizer Bridge)

---

## 1. Module 1 — Fixed-Layout `SharedArrayBuffer` Memory Map (16,384 Bytes)

All WebSocket ingestion (Binance Spot/Futures + Deribit Options), Limit Order Book reconstruction, Order Flow Imbalance (OFI), volume-bucketed VPIN, Online Isolation Forest scoring, and WASM SVI calibration are isolated inside [marketTelemetryWorker.ts](../packages/quant-core/src/marketTelemetryWorker.ts).

Data flows from the Worker to the Main UI / Three.js WebGL render loop via a single cache-line-aligned `16,384`-byte `SharedArrayBuffer` defined in [sharedMemoryMap.ts](../packages/quant-core/src/sharedMemoryMap.ts), eliminating JSON serialization and `postMessage` structured-clone overhead:

| Region | Byte Range | Size | TypedArray View | Contents & Synchronization |
| :--- | :---: | :---: | :--- | :--- |
| **Region 0** | `0 .. 127` | 128 B | `Int32Array(32)` | `CTRL.SEQLOCK` (odd=writing, even=committed), `CTRL.TICK_SEQ`, `CTRL.STATUS_BITS`, `CTRL.CMD_OP`, `CTRL.SPOOF_CODE`, `CTRL.BID_COUNT`, `CTRL.ASK_COUNT`, `CTRL.SVI_ROWS`, `CTRL.SVI_COLS` |
| **Region 1** | `128 .. 383` | 256 B | `Float64Array(32)` | Scalar Telemetry: `TIMESTAMP_E`, `SPOT_MID`, `MICRO_PRICE`, `SPREAD_BPS`, `OFI`, `OBI`, `VPIN`, `ISO_SCORE`, `BID_DEPTH`, `ASK_DEPTH`, `DERIBIT_INDEX`, `DERIBIT_ATM_IV`, `LAST_WHALE_USD`, `SVI_MAX_RESIDUAL_PTS`, `SVI_ARB_COUNT`, `WORKER_LOOP_US` |
| **Region 2** | `384 .. 1,343` | 960 B | `Float64Array(120)` | Live L2 Order Book: Top 30 Bids (`[price, size]` × 30) + Top 30 Asks (`[price, size]` × 30) |
| **Region 3** | `1,344 .. 3,391` | 2,048 B | `Float64Array(256)` | Moneyness grid (`[0..15]`), Maturities (`[16..31]`), Raw IV matrix (`[32..127]`), WASM SVI IV matrix (`[128..223]`), Slice parameters `[a, b, rho, m, sigma, rmse]` (`[224..255]`) |
| **Region 4** | `3,392 .. 16,383` | 12,992 B | `Float64Array(1624)` | Worker $\leftrightarrow$ WASM staging scratch slab |

### Lock-Free SeqLock Synchronization Protocol
- **Writer (Web Worker):** `Atomics.add(ctrl, CTRL.SEQLOCK, 1)` (turns odd) $\rightarrow$ writes `Float64Array` slabs in place $\rightarrow$ `Atomics.add(ctrl, CTRL.SEQLOCK, 1)` (turns even) $\rightarrow$ `Atomics.add(ctrl, CTRL.TICK_SEQ, 1)` + `Atomics.notify`.
- **Reader (Three.js `requestAnimationFrame`):** Reads `seq1 = Atomics.load(ctrl, CTRL.SEQLOCK)`; if odd, retries; reads `Float64Array` fields; verifies `seq1 === Atomics.load(ctrl, CTRL.SEQLOCK)`. Never blocks the 60fps render loop and never sees a torn frame.

### Required Browser Cross-Origin Isolation Headers (COOP / COEP)
Browsers gate `SharedArrayBuffer` behind `window.crossOriginIsolated === true`, which requires these exact HTTP response headers on the host server:

```http
Cross-Origin-Opener-Policy: same-origin
Cross-Origin-Embedder-Policy: require-corp
Cross-Origin-Resource-Policy: same-origin
```

- **Local Development (Built-in Node Proxy):** Run `npm run start:local` followed by `npm run start:isolated` (`scripts/coop-coep-proxy.mjs` on `http://localhost:3080`).
- **Production Nginx:** Use [provisioning/nginx-coop-coep.conf](../provisioning/nginx-coop-coep.conf).
- **Webpack DevServer / Vite Dev Server:**
  ```js
  // webpack.config.js (devServer) or vite.config.js (server)
  headers: {
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Embedder-Policy': 'require-corp',
  }
  ```

---

## 2. Module 2 — Why JavaScript Is Bypassed & How Rust $\rightarrow$ WASM Crosses the Boundary

### Why Bypass Pure JavaScript for SVI Calibration?
Calibrating Gatheral's 5-parameter Raw SVI surface $w(k) = a + b(\rho(k - m) + \sqrt{(k - m)^2 + \sigma^2})$ with Durrleman's butterfly no-arbitrage density constraint $g(k) \ge 0$ requires iterative **Damped Levenberg-Marquardt** ($5 \times 5$ Jacobian normal-equation solves) + **Nelder-Mead Simplex** refinement across every maturity slice at 2–10 Hz. In pure JS, allocating temporary parameter objects and residual arrays inside tight loops triggers V8 nursery garbage-collection pauses that cause WebGL frame drops. Compiling the numerical kernel to WebAssembly executes IEEE-754 `f64` instructions directly in WASM registers over contiguous linear memory with zero GC pressure (10x–20x lower jitter and compute latency).

### Rust Source & Build Command
- **Crate:** [crates/svi-wasm-solver/Cargo.toml](../crates/svi-wasm-solver/Cargo.toml) & [crates/svi-wasm-solver/src/lib.rs](../crates/svi-wasm-solver/src/lib.rs)
- **Compilation Command (Windows PowerShell / POSIX):**
  ```bash
  rustup target add wasm32-unknown-unknown
  cargo install wasm-pack
  wasm-pack build crates/svi-wasm-solver --target web --release --out-dir ../../packages/quant-core/wasm-pkg
  ```
  (Also scripted in [scripts/build-rust-wasm.ps1](../scripts/build-rust-wasm.ps1). Additionally, [sviWasmBridge.ts](../packages/quant-core/src/sviWasmBridge.ts) embeds a verified zero-fetch WebAssembly 1.0 linear-memory binary so EigenDesk runs WASM-accelerated immediately inside Grafana even without a local Rust toolchain.)

### JS Worker $\leftrightarrow$ WASM Linear Memory Glue Code
Instead of passing JavaScript `Array<number>` objects (which incur copying across the JS/WASM boundary), the Web Worker maps persistent `Float64Array` views directly onto `wasmInstance.exports.memory.buffer`:

```js
// Inside the dedicated Web Worker (packages/quant-core/src/marketTelemetryWorker.ts)
const wasmModule = new WebAssembly.Module(WASM_BYTES);
const wasmInstance = new WebAssembly.Instance(wasmModule);
const { memory, svi_loss_durrleman, svi_eval_slice_iv } = wasmInstance.exports;

// Persistent zero-copy Float64Array views mapped to WASM linear memory Page 0:
const wasmK     = new Float64Array(memory.buffer, 0,    64); // log-moneyness k[0..n-1]
const wasmW     = new Float64Array(memory.buffer, 512,  64); // target w_mkt = iv^2 * T
const wasmOutIv = new Float64Array(memory.buffer, 1024, 64); // fitted IV output written by WASM

// 1. Write slice inputs directly into WASM linear memory (zero allocation)
for (let i = 0; i < n; i++) {
  wasmK[i] = Math.log(moneynessGrid[i]);
  wasmW[i] = rawRow[i] * rawRow[i] * T;
}

// 2. Evaluate Gatheral SVI + Durrleman g(k) penalty inside native WASM registers
const loss = svi_loss_durrleman(0, 512, n, a, b, rho, m, sigma);

// 3. Write calibrated implied volatilities straight into WASM memory & copy to SharedArrayBuffer
svi_eval_slice_iv(0, 1024, n, T, a, b, rho, m, sigma);
sharedSviRegion.set(wasmOutIv.subarray(0, n), SAB_SVI_FIT_IV_IDX + row * cols);
```

---

## 3. Dual-Mode Adaptive Cockpit Lifecycle (`Execution Mode: OFF` $\leftrightarrow$ `ON`)

Controlled globally across all Grafana panels by [executionModeController.ts](../packages/quant-core/src/executionModeController.ts) and mirrored atomically into `SharedArrayBuffer` (`STATUS_BIT.EXECUTION_COMBAT_MODE = 1 << 6`, `STATUS_BIT.KILL_SWITCH_TRIPPED = 1 << 7`, and `TELEM[20..25]`):

```mermaid
stateDiagram-v2
    [*] --> AnalysisMode : Default (Execution Mode = OFF)
    AnalysisMode --> CombatMode : toggleExecutionMode(true)\n1. Atomics.or(EXECUTION_COMBAT_MODE)\n2. cancelAnimationFrame(rafId) on 3D panels\n3. CSS display:none (NO WebGL unmount!)
    CombatMode --> AnalysisMode : toggleExecutionMode(false)\n1. Atomics.and(~EXECUTION_COMBAT_MODE)\n2. CSS display:block\n3. Flush latest SAB Float64Array -> GPU Float32Array\n4. Resume requestAnimationFrame on Frame 1
    note right of CombatMode
      Background Web Worker stays 100% live:
      WS -> SAB -> WASM SVI & IsoForest
      Zero GPU/CPU rendering overhead
    end note
```

- **Zero Unmount / Zero Reconnect:** `ThreeSurfaceViewport`, `WebglDepthLadder`, and `ThreeMstNetwork` retain their pre-allocated WebGL contexts and `DynamicDrawUsage` `BufferGeometry` slabs in memory while `paused={true}` cancels `requestAnimationFrame` and applies `display: none`.
- **Hot Path (`< 5ms`) vs. Cold Path (Async LLM):** Deterministic tools (`updateRiskLimits()`, `setSviThreshold()`, `deployIcebergOrder()`, `triggerKillSwitch()`) execute synchronously against the `SharedArrayBuffer` and hard-coded drawdown/rate-limit circuit breakers while any LLM reasoning stays strictly off the Hot Path.

---

## 4. Linear-Memory WebAssembly Flat Isolation Forest (`isolationForestWasmBridge.ts`)

- **Why Bypass JS:** Walking 24 pointer-linked JS heap tree objects per order-book tick causes L1 cache misses and V8 GC pauses.
- **Flat Memory Layout (`65,536` B Page 0):**
  - `[0 .. 63]` (`8 × f64`): 4D normalized LOB feature vector `[normOfi, obi, spread, microDiv]`
  - `[64 .. 319]` (`64 × i32`): Root node index per tree
  - `[320 .. 60,319]` (`1,500` nodes × `5 × f64 = 40 B/node`): `[split_attr, split_val, left_idx, right_idx, leaf_c]`
- **Rust & Runtime WASM Entrypoints:** [crates/svi-wasm-solver/src/isolation_forest.rs](../crates/svi-wasm-solver/src/isolation_forest.rs) (`iso_score_forest_linear_mem`) and [packages/quant-core/src/isolationForestWasmBridge.ts](../packages/quant-core/src/isolationForestWasmBridge.ts) (`iso_avg_path_length`).

---

## 5. Multi-Language Edge Micro-Proxy Blueprints (`bridges/`)

1. **Bun Direct Execution Proxy ([bridges/bun-edge-execution-proxy.ts](../bridges/bun-edge-execution-proxy.ts)):**
   - Separates Execution WebSockets (`Binance WebSocket API v3` with **Ed25519** signing + `Deribit WS API v2` with `public/set_heartbeat` & `private/enable_cancel_on_disconnect` dead-man's switch) from Market Data feeds.
   - Communicates with the browser over binary `@msgpack/msgpack` frames and enforces server-side max-drawdown and sliding-window order rate circuit breakers.
2. **Python QuantLib / scikit-learn Microservice ([bridges/python-quantlib-msgpack-bridge.py](../bridges/python-quantlib-msgpack-bridge.py)):**
   - Async `websockets` + `msgpack` + `numpy` / `scikit-learn` server on `ws://127.0.0.1:3102` for optional offline/research model verification over binary MessagePack IPC.


