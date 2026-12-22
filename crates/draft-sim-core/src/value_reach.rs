//! Pairwise Take-Now vs. Wait gamble algebra, break-even survival, reach tags,
//! and concise recommendation rationale (`Phase 1`).

use crate::types::ReachTag;

/// Threshold below which `miss_cost_a` is treated as zero (`wait-dominant` / `None`).
pub const MISS_COST_EPSILON: f32 = 1e-6;

/// Expected lineup point gap below which a pairwise comparison is classified as `TossUp`.
pub const TOSS_UP_PTS_GAP: f32 = 0.35;

/// Complete pairwise Take-Now vs. Wait gamble metrics for pair `(A, B)`.
#[derive(Debug, Clone, PartialEq)]
pub struct PairwiseGambleMetrics {
    pub miss_cost_a: f32,
    pub miss_cost_b: f32,
    pub wait_loss_pts: f32,
    pub reach_cost_pts: f32,
    pub break_even_survival_pct: Option<i32>,
    pub break_even_label: String,
}

#[inline]
fn sanitize_finite(v: f32) -> f32 {
    if v.is_finite() {
        v
    } else {
        0.0
    }
}

#[inline]
fn sanitize_non_neg(v: f32) -> f32 {
    if v.is_finite() && v > 0.0 {
        v
    } else {
        0.0
    }
}

/// Compute pairwise Take-Now vs. Wait algebra for candidate `A` against comparison `B`:
/// - `miss_cost_a = max(0.0, v_ab - v_b_fallback_a)`
/// - `miss_cost_b = max(0.0, v_ab - v_a_fallback_b)`
/// - `wait_loss_pts = (1.0 - survival_a) * miss_cost_a`
/// - `reach_cost_pts = (1.0 - survival_b) * miss_cost_b`
/// - `break_even_survival_pct` and `break_even_label` via [`compute_break_even_survival_pct`].
///
/// All outputs are guaranteed finite (zero `NaN` or `Infinity`).
pub fn compute_pairwise_gamble(
    v_ab: f32,
    v_b_fallback_a: f32,
    v_a_fallback_b: f32,
    survival_a: f32,
    survival_b: f32,
) -> PairwiseGambleMetrics {
    let s_a = sanitize_finite(survival_a).clamp(0.0, 1.0);
    let s_b = sanitize_finite(survival_b).clamp(0.0, 1.0);

    let miss_cost_a = if v_ab.is_finite() && v_b_fallback_a.is_finite() {
        sanitize_non_neg(v_ab - v_b_fallback_a)
    } else {
        0.0
    };
    let miss_cost_b = if v_ab.is_finite() && v_a_fallback_b.is_finite() {
        sanitize_non_neg(v_ab - v_a_fallback_b)
    } else {
        0.0
    };

    let wait_loss_pts = sanitize_non_neg((1.0 - s_a) * miss_cost_a);
    let reach_cost_pts = sanitize_non_neg((1.0 - s_b) * miss_cost_b);

    let (break_even_survival_pct, break_even_label) =
        compute_break_even_survival_pct(miss_cost_a, reach_cost_pts);

    PairwiseGambleMetrics {
        miss_cost_a,
        miss_cost_b,
        wait_loss_pts,
        reach_cost_pts,
        break_even_survival_pct,
        break_even_label,
    }
}

/// Compute break-even survival percentage and label (`(None, "wait-dominant")` when
/// `miss_cost_a <= 1e-6` or any input is non-finite).
///
/// Formula: `s* = 1.0 - (reach_cost_pts / miss_cost_a)`:
/// - `miss_cost_a <= 1e-6` => `(None, "wait-dominant")`
/// - `s* <= 0.0` => `(Some(0), "wait-dominant")`
/// - `s* >= 1.0` => `(Some(100), "lock-now")`
/// - otherwise => `(Some(round(s* * 100.0)), "threshold")`
pub fn compute_break_even_survival_pct(
    miss_cost_a: f32,
    reach_cost_pts: f32,
) -> (Option<i32>, String) {
    if !miss_cost_a.is_finite()
        || !reach_cost_pts.is_finite()
        || miss_cost_a <= MISS_COST_EPSILON
    {
        return (None, "wait-dominant".to_string());
    }

    let reach = reach_cost_pts.max(0.0);
    let s_star = 1.0 - (reach / miss_cost_a);
    if !s_star.is_finite() {
        return (None, "wait-dominant".to_string());
    }
    if s_star <= 0.0 {
        return (Some(0), "wait-dominant".to_string());
    }
    if s_star >= 1.0 {
        return (Some(100), "lock-now".to_string());
    }

    let pct = (s_star * 100.0).round().clamp(0.0, 100.0) as i32;
    (Some(pct), "threshold".to_string())
}

/// Classify a candidate into a [`ReachTag`] based on pick reach vs. host board
/// (`pick_reach_spots = current_pick_no - host_rank`: `< 0` = reaching ahead of host board,
/// `> 0` = value faller), mixed survival, break-even threshold, wait/reach EV costs,
/// and expected lineup point gap.
pub fn classify_reach_tag(
    pick_reach_spots: i32,
    survival_mixed: f32,
    break_even_pct: Option<i32>,
    wait_loss_pts: f32,
    reach_cost_pts: f32,
    pts_gap: f32,
) -> ReachTag {
    let surv = sanitize_finite(survival_mixed).clamp(0.0, 1.0);
    let wait_loss = sanitize_non_neg(wait_loss_pts);
    let reach_cost = sanitize_non_neg(reach_cost_pts);
    let gap_abs = sanitize_finite(pts_gap).abs();

    if gap_abs < TOSS_UP_PTS_GAP {
        return ReachTag::TossUp;
    }

    let below_break_even = break_even_pct
        .map(|pct| surv < (pct as f32) / 100.0)
        .unwrap_or(false);
    let take_now_favored = below_break_even || wait_loss > reach_cost;

    if pick_reach_spots >= -3 && surv < 0.45 && take_now_favored {
        return ReachTag::ValueLock;
    }

    if pick_reach_spots <= -6 && take_now_favored {
        return ReachTag::JustifiedReach;
    }

    if surv >= 0.65 && wait_loss < reach_cost {
        return ReachTag::WaitTarget;
    }

    if wait_loss > reach_cost {
        if pick_reach_spots < -3 {
            ReachTag::JustifiedReach
        } else {
            ReachTag::ValueLock
        }
    } else if surv >= 0.55 {
        ReachTag::WaitTarget
    } else {
        ReachTag::TossUp
    }
}

/// Build a concise human-readable 1-line rationale for a recommendation card.
/// `pick_reach_spots = current_pick_no - host_rank` (`> 0` = value faller, `< 0` = reach).
pub fn build_reason_line(
    reach_tag: ReachTag,
    target_slot: &str,
    survival_mixed: f32,
    pick_reach_spots: i32,
    break_even_pct: Option<i32>,
    break_even_label: &str,
    delta_vs_comparison: f32,
) -> String {
    let surv_pct = (sanitize_finite(survival_mixed).clamp(0.0, 1.0) * 100.0).round() as i32;
    let delta = sanitize_finite(delta_vs_comparison);
    let board_str = if pick_reach_spots > 0 {
        format!("+{pick_reach_spots} vs host")
    } else if pick_reach_spots < 0 {
        format!("reach {pick_reach_spots}")
    } else {
        "at host rank".to_string()
    };

    match reach_tag {
        ReachTag::ValueLock => format!(
            "Lock {target_slot} value ({board_str}, {surv_pct}% surv) before turn snipe."
        ),
        ReachTag::JustifiedReach => match break_even_pct {
            Some(be) if break_even_label == "threshold" => format!(
                "Justified reach ({board_str}, {surv_pct}% surv < {be}% break-even) for {target_slot}."
            ),
            _ => format!(
                "Justified reach ({board_str}, {surv_pct}% surv) to secure {target_slot} EV."
            ),
        },
        ReachTag::WaitTarget => format!(
            "High survival ({surv_pct}%, {board_str}) makes {target_slot} viable to wait on."
        ),
        ReachTag::TossUp => {
            let sign = if delta >= 0.0 { "+" } else { "" };
            format!(
                "Near-tie ({sign}{delta:.2} ppg) for {target_slot} ({surv_pct}% surv, {break_even_label})."
            )
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn break_even_null_guard_and_zero_nan_inf() {
        // miss_cost_a <= 1e-6 => (None, "wait-dominant")
        for &mc in &[0.0f32, -1.5, 1e-7, 1e-6, f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let (pct, label) = compute_break_even_survival_pct(mc, 0.5);
            assert_eq!(pct, None, "expected None for miss_cost_a={mc}");
            assert_eq!(label, "wait-dominant");
        }

        // Non-finite reach_cost_pts => (None, "wait-dominant")
        for &rc in &[f32::NAN, f32::INFINITY, f32::NEG_INFINITY] {
            let (pct, label) = compute_break_even_survival_pct(2.0, rc);
            assert_eq!(pct, None, "expected None for reach_cost_pts={rc}");
            assert_eq!(label, "wait-dominant");
        }

        // s* <= 0.0 => (Some(0), "wait-dominant")
        let (pct, label) = compute_break_even_survival_pct(1.0, 1.5);
        assert_eq!(pct, Some(0));
        assert_eq!(label, "wait-dominant");

        // s* == 0.0 => (Some(0), "wait-dominant")
        let (pct, label) = compute_break_even_survival_pct(1.0, 1.0);
        assert_eq!(pct, Some(0));
        assert_eq!(label, "wait-dominant");

        // s* >= 1.0 (reach_cost_pts == 0.0) => (Some(100), "lock-now")
        let (pct, label) = compute_break_even_survival_pct(2.0, 0.0);
        assert_eq!(pct, Some(100));
        assert_eq!(label, "lock-now");

        // Normal threshold: miss_cost_a = 4.0, reach_cost_pts = 1.8 => s* = 1 - 0.45 = 0.55 => 55%
        let (pct, label) = compute_break_even_survival_pct(4.0, 1.8);
        assert_eq!(pct, Some(55));
        assert_eq!(label, "threshold");
    }

    #[test]
    fn pairwise_gamble_algebra_exact_and_finite() {
        // V(A, B) = 135.0, V(B, fallback_A) = 131.0 => miss_cost_a = 4.0
        // V(A, fallback_B) = 132.0 => miss_cost_b = 3.0
        // survival_a = 0.25 => wait_loss = 0.75 * 4.0 = 3.0
        // survival_b = 0.40 => reach_cost = 0.60 * 3.0 = 1.8
        // s* = 1.0 - (1.8 / 4.0) = 0.55 => 55%, "threshold"
        let g = compute_pairwise_gamble(135.0, 131.0, 132.0, 0.25, 0.40);
        assert!((g.miss_cost_a - 4.0).abs() < 1e-5);
        assert!((g.miss_cost_b - 3.0).abs() < 1e-5);
        assert!((g.wait_loss_pts - 3.0).abs() < 1e-5);
        assert!((g.reach_cost_pts - 1.8).abs() < 1e-5);
        assert_eq!(g.break_even_survival_pct, Some(55));
        assert_eq!(g.break_even_label, "threshold");

        // Negative miss costs clamp to 0.0 and trigger null guard
        let g_neg = compute_pairwise_gamble(130.0, 132.0, 131.0, 0.5, 0.5);
        assert_eq!(g_neg.miss_cost_a, 0.0);
        assert_eq!(g_neg.miss_cost_b, 0.0);
        assert_eq!(g_neg.wait_loss_pts, 0.0);
        assert_eq!(g_neg.reach_cost_pts, 0.0);
        assert_eq!(g_neg.break_even_survival_pct, None);
        assert_eq!(g_neg.break_even_label, "wait-dominant");

        // NaN inputs never leak NaN or Infinity
        let g_nan = compute_pairwise_gamble(f32::NAN, 130.0, f32::INFINITY, f32::NAN, -0.5);
        assert!(g_nan.miss_cost_a.is_finite());
        assert!(g_nan.miss_cost_b.is_finite());
        assert!(g_nan.wait_loss_pts.is_finite());
        assert!(g_nan.reach_cost_pts.is_finite());
        assert_eq!(g_nan.break_even_survival_pct, None);
        assert_eq!(g_nan.break_even_label, "wait-dominant");
    }

    #[test]
    fn classify_reach_tag_covers_all_four_tags_and_reason_line() {
        // ValueLock: board_delta >= -3, survival < 0.45, clear EV gap
        let tag_vl = classify_reach_tag(5, 0.25, Some(55), 2.5, 1.2, 1.4);
        assert_eq!(tag_vl, ReachTag::ValueLock);

        // JustifiedReach: board_delta <= -6, survival < s*
        let tag_jr = classify_reach_tag(-8, 0.20, Some(55), 2.5, 1.2, 1.1);
        assert_eq!(tag_jr, ReachTag::JustifiedReach);

        // WaitTarget: survival >= 0.65, wait_loss < reach_cost
        let tag_wt = classify_reach_tag(4, 0.78, Some(40), 0.4, 1.5, 0.8);
        assert_eq!(tag_wt, ReachTag::WaitTarget);

        // TossUp: |pts_gap| < 0.35
        let tag_tu = classify_reach_tag(2, 0.30, Some(50), 1.0, 1.0, 0.20);
        assert_eq!(tag_tu, ReachTag::TossUp);

        // Wait-dominant card with low survival must NOT falsely trigger ValueLock
        let tag_wd = classify_reach_tag(5, 0.30, None, 0.0, 1.5, 1.2);
        assert_ne!(tag_wd, ReachTag::ValueLock);

        // Reason lines are concise, non-empty, and never contain "NaN"
        for tag in [
            ReachTag::ValueLock,
            ReachTag::JustifiedReach,
            ReachTag::WaitTarget,
            ReachTag::TossUp,
        ] {
            let line = build_reason_line(tag, "RB", 0.35, -8, Some(55), "threshold", 1.25);
            assert!(!line.is_empty());
            assert!(!line.contains("NaN"));
            assert!(!line.contains("inf"));
        }
    }
}
