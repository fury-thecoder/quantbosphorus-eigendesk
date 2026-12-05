# EigenDesk / QuantBosphorus — Rust-to-WebAssembly SVI Optimizer Build Script (Windows PowerShell)
# Requires Rust toolchain + wasm-pack:
#   winget install Rustlang.Rustup
#   rustup target add wasm32-unknown-unknown
#   cargo install wasm-pack

$ErrorActionPreference = "Stop"

if (-not (Get-Command wasm-pack -ErrorAction SilentlyContinue)) {
  Write-Host "[INFO] wasm-pack not found. Install Rust + wasm-pack to rebuild from crates/svi-wasm-solver." -ForegroundColor Yellow
  Write-Host "       Note: EigenDesk already ships a verified embedded IEEE-754 f64 WASM linear-memory solver" -ForegroundColor Cyan
  Write-Host "       in packages/quant-core/src/sviWasmBridge.ts so zero local Rust install is required to run." -ForegroundColor Cyan
  exit 0
}

Write-Host "[BUILD] Compiling crates/svi-wasm-solver -> WebAssembly (--target web --release)..." -ForegroundColor Green
wasm-pack build crates/svi-wasm-solver --target web --release --out-dir ../../packages/quant-core/wasm-pkg
Write-Host "[OK] Rust WASM package emitted to packages/quant-core/wasm-pkg" -ForegroundColor Green

