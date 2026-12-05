//! EigenDesk / QuantBosphorus — Flat Linear-Memory Isolation Forest Scorer (Rust -> WebAssembly)
//!
//! WHY BYPASS JAVASCRIPT FOR ISOLATION FOREST INFERENCE:
//!   Traversing 24-64 pointer-linked binary trees on the JS heap causes L1 cache misses and
//!   V8 hidden-class / nursery GC churn during high-frequency order book ticks. Packing all
//!   nodes into a contiguous `5 * f64` flat table (`40 bytes/node`) inside WASM linear memory
//!   lets the CPU walk the entire ensemble iteratively in < 2 microseconds with zero heap allocs.
//!
//! Flat Node Layout (`[f64; 5]` per node):
//!   [0] split_attr : >= 0.0 for internal split dimension, -1.0 for external leaf
//!   [1] split_val  : split threshold for feature[split_attr]
//!   [2] left_idx   : flat node index of left child
//!   [3] right_idx  : flat node index of right child
//!   [4] external_c : precomputed harmonic path-length adjustment c(size) at leaf

use wasm_bindgen::prelude::*;

#[inline(always)]
fn score_from_flat_slice(features: &[f64], nodes: &[f64], roots: &[i32], c_psi: f64) -> f64 {
    let num_trees = roots.len();
    if num_trees == 0 || c_psi <= 1e-9 {
        return 0.5;
    }
    let max_nodes = nodes.len() / 5;
    let mut sum_path = 0.0_f64;

    for &root in roots {
        let mut idx = root;
        let mut depth = 0_usize;
        while idx >= 0 && (idx as usize) < max_nodes && depth < 32 {
            let base = (idx as usize) * 5;
            let attr = nodes[base] as i32;
            if attr < 0 {
                sum_path += (depth as f64) + nodes[base + 4];
                break;
            }
            let f_idx = attr as usize;
            let val = if f_idx < features.len() { features[f_idx] } else { 0.0 };
            idx = if val < nodes[base + 1] {
                nodes[base + 2] as i32
            } else {
                nodes[base + 3] as i32
            };
            depth += 1;
        }
    }

    let avg_path = sum_path / (num_trees as f64);
    2.0_f64.powf(-avg_path / c_psi).clamp(0.0, 1.0)
}

/// High-level wasm-bindgen API for scoring a 4D microstructure feature vector
/// against a flattened Isolation Forest ensemble.
#[wasm_bindgen]
pub fn score_isolation_forest_flat(
    features: &[f64],
    nodes: &[f64],
    roots: &[i32],
    c_psi: f64,
) -> f64 {
    score_from_flat_slice(features, nodes, roots, c_psi)
}

/// Zero-copy raw linear-memory entrypoint for direct Web Worker `Float64Array` invocation.
///
/// # Safety
/// Caller must guarantee valid non-overlapping pointers inside WASM linear memory.
#[no_mangle]
pub unsafe extern "C" fn iso_score_forest_linear_mem(
    feat_ptr: *const f64,
    feat_len: usize,
    nodes_ptr: *const f64,
    num_nodes: usize,
    roots_ptr: *const i32,
    num_trees: usize,
    c_psi: f64,
) -> f64 {
    let features = core::slice::from_raw_parts(feat_ptr, feat_len);
    let nodes = core::slice::from_raw_parts(nodes_ptr, num_nodes * 5);
    let roots = core::slice::from_raw_parts(roots_ptr, num_trees);
    score_from_flat_slice(features, nodes, roots, c_psi)
}

