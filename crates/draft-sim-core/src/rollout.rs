//! Common Random Numbers (CRN) full-board rollout engine (`Phase 1`).

/// Default CRN rollout count for real-time pick evaluations.
pub const DEFAULT_NUM_ROLLOUTS: u32 = 200;

/// Execute a batch closure across candidate IDs (uses `rayon` when `parallel` feature is active).
#[cfg(feature = "parallel")]
pub fn map_candidates<T: Send, F: Fn(u16) -> T + Sync + Send>(ids: &[u16], f: F) -> Vec<T> {
    use rayon::prelude::*;
    ids.par_iter().copied().map(f).collect()
}

/// Sequential candidate batch helper (default for single-threaded WASM workers).
#[cfg(not(feature = "parallel"))]
pub fn map_candidates<T, F: Fn(u16) -> T>(ids: &[u16], f: F) -> Vec<T> {
    ids.iter().copied().map(f).collect()
}
