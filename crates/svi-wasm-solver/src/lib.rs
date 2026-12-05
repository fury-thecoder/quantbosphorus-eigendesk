//! EigenDesk / QuantBosphorus — Rust -> WebAssembly SVI Volatility Surface Optimizer
//!
//! Author: Utkan Salkım (2024502090) — Boğaziçi University MIS 233
//!
//! WHY RUST -> WASM BYPASSES JAVASCRIPT HERE:
//!   1. Iterative non-linear optimization (Damped Levenberg-Marquardt + Nelder-Mead polish)
//!      executes 100-400 Jacobian/residual evaluations per maturity slice at 2-10 Hz across live
//!      Deribit option chains. In pure JS, transient arrays/objects create V8 nursery GC pressure
//!      that causes frame-time jitter on the 60fps Three.js WebGL surface.
//!   2. Rust compiles to branch-minimized IEEE-754 `f64` WASM registers operating directly on
//!      contiguous linear memory slices (`Float64Array` views on `wasm.memory.buffer`) with zero
//!      heap allocations during optimization.
//!
//! Build Command:
//!   wasm-pack build crates/svi-wasm-solver --target web --release

#![allow(clippy::many_single_char_names)]

pub mod isolation_forest;

use wasm_bindgen::prelude::*;

/// Gatheral's Raw SVI total implied variance:
///   w(k) = a + b * (rho * (k - m) + sqrt((k - m)^2 + sigma^2))
#[inline(always)]
pub fn svi_total_variance(k: f64, a: f64, b: f64, rho: f64, m: f64, sigma: f64) -> f64 {
    let dk = k - m;
    a + b * (rho * dk + (dk * dk + sigma * sigma).sqrt())
}

/// Durrleman's butterfly arbitrage density function g(k).
/// Static butterfly arbitrage is absent when g(k) >= 0 across all strikes.
#[inline(always)]
pub fn durrleman_g(k: f64, a: f64, b: f64, rho: f64, m: f64, sigma: f64) -> f64 {
    let dk = k - m;
    let root = (dk * dk + sigma * sigma).sqrt();
    let w = (a + b * (rho * dk + root)).max(1e-6);
    let wp = b * (rho + dk / root);
    let wpp = (b * sigma * sigma) / (root * root * root);
    let t1 = 1.0 - (k * wp) / (2.0 * w);
    t1 * t1 - 0.25 * wp * wp * (1.0 / w + 0.25) + 0.5 * wpp
}

// ---------------------------------------------------------------------------------------------
// eSSVI (Gatheral-Jacquier extended surface SVI) + analytical Dupire local variance
//   w(k, theta) = theta/2 * (1 + rho*phi*k + sqrt((phi*k + rho)^2 + 1 - rho^2))
//   phi(theta)  = eta / (theta^gamma * (1 + theta)^(1 - gamma))
// ---------------------------------------------------------------------------------------------

/// Power-law curvature function phi(theta).
#[inline(always)]
pub fn essvi_phi(theta: f64, eta: f64, gamma: f64) -> f64 {
    let th = theta.max(1e-9);
    eta / (th.powf(gamma) * (1.0 + th).powf(1.0 - gamma))
}

/// eSSVI total implied variance w(k, theta).
#[inline(always)]
pub fn essvi_total_variance(k: f64, theta: f64, rho: f64, eta: f64, gamma: f64) -> f64 {
    let phi = essvi_phi(theta, eta, gamma);
    let z = phi * k;
    0.5 * theta * (1.0 + rho * z + ((z + rho) * (z + rho) + 1.0 - rho * rho).sqrt())
}

/// Analytical Durrleman density g(k) for the eSSVI slice at ATM variance `theta`.
pub fn essvi_durrleman_g(k: f64, theta: f64, rho: f64, eta: f64, gamma: f64) -> f64 {
    let phi = essvi_phi(theta, eta, gamma);
    let omr2 = 1.0 - rho * rho;
    let z = phi * k;
    let q = ((z + rho) * (z + rho) + omr2).sqrt();
    let w = (0.5 * theta * (1.0 + rho * z + q)).max(1e-6);
    let wp = 0.5 * theta * phi * (rho + (z + rho) / q);
    let wpp = 0.5 * theta * phi * phi * omr2 / (q * q * q);
    let t1 = 1.0 - k * wp / (2.0 * w);
    t1 * t1 - 0.25 * wp * wp * (1.0 / w + 0.25) + 0.5 * wpp
}

/// Dupire local variance in log-moneyness coordinates, sigma_loc^2 = (dw/dT) / g(k),
/// with dw/dT = (dw/dtheta) * theta'(T) evaluated in closed form (no finite differences).
pub fn essvi_dupire_local_variance(
    k: f64,
    theta: f64,
    d_theta_dt: f64,
    rho: f64,
    eta: f64,
    gamma: f64,
) -> f64 {
    let phi = essvi_phi(theta, eta, gamma);
    let z = phi * k;
    let q = ((z + rho) * (z + rho) + 1.0 - rho * rho).sqrt();
    let alpha = (1.0 - gamma) / (1.0 + theta);
    let dw_dtheta =
        0.5 * (1.0 + alpha * rho * z + (alpha * z * z + rho * z * (1.0 + alpha) + 1.0) / q);
    let g = essvi_durrleman_g(k, theta, rho, eta, gamma);
    (dw_dtheta * d_theta_dt).max(1e-8) / g.max(1e-5)
}

/// Enforces Gatheral's static no-arbitrage parameter constraints:
///   b > 0, |rho| < 1, sigma > 0, and min_k w(k) = a + b*sigma*sqrt(1 - rho^2) > 0.
#[inline(always)]
fn clamp_params(p: [f64; 5]) -> [f64; 5] {
    let b = p[1].clamp(0.002, 2.5);
    let rho = p[2].clamp(-0.92, 0.92);
    let m = p[3].clamp(-0.4, 0.4);
    let sigma = p[4].clamp(0.03, 1.2);
    let min_a = -b * sigma * (1.0 - rho * rho).sqrt() + 1e-4;
    let a = p[0].clamp(min_a, 2.0);
    [a, b, rho, m, sigma]
}

/// Regularized total-variance MSE + soft Durrleman butterfly density penalty.
#[inline]
fn slice_loss(log_k: &[f64], target_w: &[f64], p: [f64; 5]) -> f64 {
    let n = log_k.len().min(target_w.len());
    if n == 0 {
        return 0.0;
    }
    let mut mse = 0.0;
    for i in 0..n {
        let k = log_k[i];
        let diff = svi_total_variance(k, p[0], p[1], p[2], p[3], p[4]) - target_w[i];
        mse += diff * diff;
        let g = durrleman_g(k, p[0], p[1], p[2], p[3], p[4]);
        if g < 0.0 {
            mse += 0.5 * g * g;
        }
    }
    mse / (n as f64)
}

/// Solves a 5x5 dense linear system A * x = rhs via Gaussian elimination with partial pivoting.
fn solve_5x5(mut a: [[f64; 5]; 5], mut rhs: [f64; 5]) -> Option<[f64; 5]> {
    for col in 0..5 {
        let mut pivot_row = col;
        let mut max_val = a[col][col].abs();
        for r in (col + 1)..5 {
            let v = a[r][col].abs();
            if v > max_val {
                max_val = v;
                pivot_row = r;
            }
        }
        if max_val < 1e-14 {
            return None;
        }
        if pivot_row != col {
            a.swap(col, pivot_row);
            rhs.swap(col, pivot_row);
        }
        let diag = a[col][col];
        for r in (col + 1)..5 {
            let factor = a[r][col] / diag;
            a[r][col] = 0.0;
            for c in (col + 1)..5 {
                a[r][c] -= factor * a[col][c];
            }
            rhs[r] -= factor * rhs[col];
        }
    }
    let mut x = [0.0; 5];
    for r in (0..5).rev() {
        let mut sum = rhs[r];
        for c in (r + 1)..5 {
            sum -= a[r][c] * x[c];
        }
        x[r] = sum / a[r][r];
    }
    Some(x)
}

/// Hybrid Damped Levenberg-Marquardt + Nelder-Mead Simplex Raw SVI slice calibrator.
pub fn calibrate_slice_core(log_k: &[f64], raw_ivs: &[f64], maturity_years: f64) -> ([f64; 5], f64) {
    let n = log_k.len().min(raw_ivs.len());
    let t = maturity_years.max(1e-4);
    let mut target_w = [0.0_f64; 64];
    let len = n.min(64);
    let mut avg_w = 0.0;
    for i in 0..len {
        let w = (raw_ivs[i] * raw_ivs[i] * t).max(1e-5);
        target_w[i] = w;
        avg_w += w;
    }
    avg_w /= (len.max(1)) as f64;

    let mut p = clamp_params([avg_w * 0.65, (avg_w * 0.8).max(0.02), -0.35, 0.0, 0.18]);
    let mut best_loss = slice_loss(&log_k[..len], &target_w[..len], p);
    let mut lambda = 1e-2_f64;

    // Stage 1: Analytical-Jacobian Damped Levenberg-Marquardt (20 iterations)
    for _ in 0..20 {
        let mut jtj = [[0.0_f64; 5]; 5];
        let mut jtr = [0.0_f64; 5];

        for i in 0..len {
            let k = log_k[i];
            let dk = k - p[3];
            let root = (dk * dk + p[4] * p[4]).sqrt();
            let w_pred = p[0] + p[1] * (p[2] * dk + root);
            let r = w_pred - target_w[i];

            // Exact analytical derivatives dw / d(a, b, rho, m, sigma)
            let jac = [
                1.0,
                p[2] * dk + root,
                p[1] * dk,
                -p[1] * (p[2] + dk / root),
                p[1] * p[4] / root,
            ];

            for row in 0..5 {
                jtr[row] += jac[row] * r;
                for col in 0..5 {
                    jtj[row][col] += jac[row] * jac[col];
                }
            }
        }

        // Marquardt adaptive diagonal damping
        let mut damped = jtj;
        for d in 0..5 {
            damped[d][d] += lambda * (jtj[d][d].max(1e-6));
        }

        let neg_jtr = [-jtr[0], -jtr[1], -jtr[2], -jtr[3], -jtr[4]];
        if let Some(delta) = solve_5x5(damped, neg_jtr) {
            let cand = clamp_params([
                p[0] + delta[0],
                p[1] + delta[1],
                p[2] + delta[2],
                p[3] + delta[3],
                p[4] + delta[4],
            ]);
            let cand_loss = slice_loss(&log_k[..len], &target_w[..len], cand);
            if cand_loss < best_loss {
                let rel_imp = (best_loss - cand_loss) / best_loss.max(1e-12);
                p = cand;
                best_loss = cand_loss;
                lambda = (lambda * 0.35).max(1e-6);
                if rel_imp < 1e-7 {
                    break;
                }
            } else {
                lambda = (lambda * 4.0).min(1e4);
            }
        } else {
            lambda = (lambda * 5.0).min(1e4);
        }
    }

    // Stage 2: Derivative-free Nelder-Mead Simplex polish around Durrleman boundary
    let scale = [
        (avg_w * 0.08).max(0.002),
        (avg_w * 0.12).max(0.005),
        0.05,
        0.03,
        0.03,
    ];
    let mut simplex = [p; 6];
    let mut vals = [best_loss; 6];
    for v in 0..5 {
        let mut vertex = p;
        vertex[v] += scale[v];
        simplex[v + 1] = clamp_params(vertex);
        vals[v + 1] = slice_loss(&log_k[..len], &target_w[..len], simplex[v + 1]);
    }

    for _ in 0..32 {
        // Sort simplex vertices ascending by objective value
        for i in 0..6 {
            for j in (i + 1)..6 {
                if vals[j] < vals[i] {
                    vals.swap(i, j);
                    simplex.swap(i, j);
                }
            }
        }
        let mut centroid = [0.0_f64; 5];
        for i in 0..5 {
            for d in 0..5 {
                centroid[d] += simplex[i][d] * 0.2;
            }
        }
        let mut reflected = [0.0_f64; 5];
        for d in 0..5 {
            reflected[d] = centroid[d] + (centroid[d] - simplex[5][d]);
        }
        reflected = clamp_params(reflected);
        let f_ref = slice_loss(&log_k[..len], &target_w[..len], reflected);

        if f_ref < vals[0] {
            let mut expanded = [0.0_f64; 5];
            for d in 0..5 {
                expanded[d] = centroid[d] + 2.0 * (reflected[d] - centroid[d]);
            }
            expanded = clamp_params(expanded);
            let f_exp = slice_loss(&log_k[..len], &target_w[..len], expanded);
            if f_exp < f_ref {
                simplex[5] = expanded;
                vals[5] = f_exp;
            } else {
                simplex[5] = reflected;
                vals[5] = f_ref;
            }
        } else if f_ref < vals[4] {
            simplex[5] = reflected;
            vals[5] = f_ref;
        } else {
            let mut contracted = [0.0_f64; 5];
            for d in 0..5 {
                contracted[d] = centroid[d] + 0.5 * (simplex[5][d] - centroid[d]);
            }
            contracted = clamp_params(contracted);
            let f_con = slice_loss(&log_k[..len], &target_w[..len], contracted);
            if f_con < vals[5] {
                simplex[5] = contracted;
                vals[5] = f_con;
            } else {
                for i in 1..6 {
                    for d in 0..5 {
                        simplex[i][d] = simplex[0][d] + 0.5 * (simplex[i][d] - simplex[0][d]);
                    }
                    simplex[i] = clamp_params(simplex[i]);
                    vals[i] = slice_loss(&log_k[..len], &target_w[..len], simplex[i]);
                }
            }
        }
    }

    let best_p = if vals[0] < best_loss { simplex[0] } else { p };
    let mut sum_sq_iv = 0.0;
    for i in 0..len {
        let w_fit = svi_total_variance(log_k[i], best_p[0], best_p[1], best_p[2], best_p[3], best_p[4]).max(1e-5);
        let iv_fit = (w_fit / t).sqrt();
        let err = iv_fit - raw_ivs[i];
        sum_sq_iv += err * err;
    }
    let rmse_iv = (sum_sq_iv / (len.max(1)) as f64).sqrt();
    (best_p, rmse_iv)
}

/// High-level wasm-bindgen API operating on borrowed JS Float64Array slices.
/// Returns flattened `[a, b, rho, m, sigma, rmse_iv, fitted_iv_0, ..., fitted_iv_{n-1}]`.
#[wasm_bindgen]
pub fn calibrate_svi_slice_bindgen(
    log_moneyness: &[f64],
    raw_ivs: &[f64],
    maturity_years: f64,
) -> Vec<f64> {
    let n = log_moneyness.len().min(raw_ivs.len());
    let (p, rmse) = calibrate_slice_core(log_moneyness, raw_ivs, maturity_years);
    let t = maturity_years.max(1e-4);
    let mut out = Vec::with_capacity(6 + n);
    out.extend_from_slice(&[p[0], p[1], p[2], p[3], p[4], rmse]);
    for i in 0..n {
        let w = svi_total_variance(log_moneyness[i], p[0], p[1], p[2], p[3], p[4]).max(1e-5);
        out.push((w / t).sqrt());
    }
    out
}

/// Zero-copy raw linear-memory entrypoint: JS Worker writes inputs directly into `wasm.memory`
/// Float64Array views and invokes this pointer function with zero heap allocations.
///
/// # Safety
/// Caller must ensure pointers reference valid, non-overlapping `f64` regions inside WASM linear memory.
#[no_mangle]
pub unsafe extern "C" fn svi_calibrate_surface_linear_mem(
    k_ptr: *const f64,
    mat_ptr: *const f64,
    raw_iv_ptr: *const f64,
    rows: usize,
    cols: usize,
    out_params_ptr: *mut f64,
    out_fitted_iv_ptr: *mut f64,
) -> f64 {
    let log_k = core::slice::from_raw_parts(k_ptr, cols);
    let mats = core::slice::from_raw_parts(mat_ptr, rows);
    let raw_iv = core::slice::from_raw_parts(raw_iv_ptr, rows * cols);
    let out_params = core::slice::from_raw_parts_mut(out_params_ptr, rows * 6);
    let out_fit = core::slice::from_raw_parts_mut(out_fitted_iv_ptr, rows * cols);

    let mut total_rmse = 0.0;
    for r in 0..rows {
        let row_slice = &raw_iv[r * cols..(r + 1) * cols];
        let (p, rmse) = calibrate_slice_core(log_k, row_slice, mats[r]);
        total_rmse += rmse;
        let p_base = r * 6;
        out_params[p_base] = p[0];
        out_params[p_base + 1] = p[1];
        out_params[p_base + 2] = p[2];
        out_params[p_base + 3] = p[3];
        out_params[p_base + 4] = p[4];
        out_params[p_base + 5] = rmse;

        let t = mats[r].max(1e-4);
        for c in 0..cols {
            let w = svi_total_variance(log_k[c], p[0], p[1], p[2], p[3], p[4]).max(1e-5);
            out_fit[r * cols + c] = (w / t).sqrt();
        }
    }
    total_rmse / (rows.max(1)) as f64
}

