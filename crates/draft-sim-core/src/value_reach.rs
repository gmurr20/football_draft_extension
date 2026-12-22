//! Pairwise Take-Now vs. Wait gamble algebra and break-even survival (`Phase 1`).

/// Compute break-even survival percentage (`None` when `miss_cost_a <= 1e-6`).
pub fn compute_break_even_survival_pct(miss_cost_a: f32, reach_cost_pts: f32) -> Option<i32> {
    if !miss_cost_a.is_finite() || !reach_cost_pts.is_finite() || miss_cost_a <= 1e-6 {
        return None;
    }
    let s_star = 1.0 - (reach_cost_pts / miss_cost_a);
    Some((s_star.clamp(0.0, 1.0) * 100.0).round() as i32)
}
