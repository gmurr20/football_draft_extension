//! Heterogeneous per-seat `hostBoardOrder` vs `consensus_adp` mixture model (`Phase 1`).

/// Compute blended rank for an available player given seat ESPN/host weight `w_host` in `[0.0, 1.0]`.
#[inline]
pub fn blended_market_rank(host_rank: f32, consensus_adp: f32, w_host: f32) -> f32 {
    let w = w_host.clamp(0.0, 1.0);
    w * host_rank + (1.0 - w) * consensus_adp
}
