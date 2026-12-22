//! Common Random Numbers (CRN) full-board rollout engine (`Phase 1`).
//!
//! Pure deterministic math kernel with zero OS, HTTP, DOM, or filesystem dependencies.
//! Supports arbitrary candidate subset partitioning across workers with bit-identical
//! CRN opponent noise and season injury realizations.

use std::collections::HashMap;

use serde::{Deserialize, Serialize};

use crate::bitset::{DraftMask, MAX_PLAYERS};
use crate::catalog::CompiledCatalog;
use crate::lineup::{
    self, PlayerLineupArrays, PlayerSeasonArrays, PositionalBreakdown, SeasonEvalConfig,
};
use crate::opponent;
use crate::prng::Rng;
use crate::snake::{self, PrelockedKeepers, UserTurnInfo};
use crate::types::{
    Catalog, DraftState, LeagueFormat, PositionalDeltas, RecommendationCard, RosterSlots,
    SimConfig, SimEvaluationOutput, WatchlistEntry, NUM_POSITIONS, POS_DST, POS_K, POS_QB, POS_RB,
    POS_TE, POS_WR,
};
use crate::value_reach;

/// Default CRN rollout count for real-time pick evaluations.
pub const DEFAULT_NUM_ROLLOUTS: u32 = 200;

/// Targeted conditional CRN draw count for pairwise `(A, B)` Take-Now vs. Wait refinement.
pub const PAIRWISE_CRN_DRAWS: u32 = 64;

/// Uniform host-board weight used for the `survival_espn` reference regime.
const ESPN_REGIME_WEIGHT: f32 = 0.90;

/// Uniform host-board weight used for the `survival_consensus` reference regime.
const CONSENSUS_REGIME_WEIGHT: f32 = 0.10;

/// CRN stream tags separating independent opponent and pairwise noise streams.
const STREAM_OPP_MIXED: u64 = 0x4F50_504D_4958_0001;
const STREAM_OPP_ESPN: u64 = 0x4F50_5045_5350_0002;
const STREAM_OPP_CONSENSUS: u64 = 0x4F50_5043_4F4E_0003;
const STREAM_PAIRWISE_OPP: u64 = 0x5041_4952_5749_0004;
const PAIRWISE_INJURY_SEED_XOR: u64 = 0x5041_4952_494E_4A55;

/// Intermediate per-candidate CRN rollout summary produced by [`evaluate_candidates_subset`]
/// so Phase 2 WASM workers can evaluate disjoint subsets independently with the exact same
/// `seed` and merge them via [`finalize_evaluation`].
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CandidateRolloutSummary {
    pub player_id: u16,
    pub expected_lineup_pts: f32,
    pub starting_lineup_pts: f32,
    pub bye_and_depth_delta: f32,
    pub handcuff_ev_delta: f32,
    pub upside_residual: f32,
    pub p10_pts: f32,
    pub p90_pts: f32,
    pub target_slot: String,
    /// `[qb, rb, wr, te, flex, k, dst]` expected weighted weekly starting points.
    pub pos_breakdown: [f32; 7],
    pub survival_mixed: f32,
    pub survival_espn: f32,
    pub survival_consensus: f32,
    pub top_build_path: String,
    pub likely_next_turn_players: Vec<String>,
}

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

#[inline]
fn sanitize_finite(v: f32) -> f32 {
    if v.is_finite() {
        v
    } else {
        0.0
    }
}

#[inline]
fn pos_label(pos_id: u8) -> &'static str {
    match pos_id {
        POS_QB => "QB",
        POS_RB => "RB",
        POS_WR => "WR",
        POS_TE => "TE",
        POS_K => "K",
        POS_DST => "DST",
        _ => "FLEX",
    }
}

#[inline]
fn is_draftable_pos(pos_id: u8, slots: &RosterSlots) -> bool {
    match pos_id {
        POS_QB => slots.qb > 0 || slots.superflex > 0,
        POS_RB => slots.rb > 0 || slots.flex > 0 || slots.superflex > 0,
        POS_WR => slots.wr > 0 || slots.flex > 0 || slots.superflex > 0,
        POS_TE => slots.te > 0 || slots.flex > 0 || slots.superflex > 0,
        POS_K => slots.k > 0,
        POS_DST => slots.dst > 0,
        _ => false,
    }
}

/// Reconstructed board state at the current pick prior to rollout branching.
struct ReconstructedBoard {
    prelocked: PrelockedKeepers,
    drafted_mask: DraftMask,
    team_rosters: Vec<Vec<u16>>,
    team_pos_counts: Vec<[u8; NUM_POSITIONS]>,
    resolved_picks: Vec<bool>,
    turn_info: UserTurnInfo,
    host_ranks: Vec<f32>,
    num_teams: usize,
    total_rounds: usize,
    total_picks: usize,
    is_snake: bool,
}

fn reconstruct_board(
    compiled: &CompiledCatalog,
    league: &LeagueFormat,
    draft_state: &DraftState,
) -> ReconstructedBoard {
    let num_teams = (league.num_teams as usize).max(1);
    let total_rounds = league.roster_slots.total_rounds();
    let total_picks = num_teams * total_rounds;
    let is_snake = snake::is_snake_draft(&league.draft_type);
    let player_limit = compiled.num_players.min(MAX_PLAYERS);

    let prelocked = snake::prelock_keepers(league, player_limit);
    let mut drafted_mask = prelocked.drafted_mask;
    let mut team_rosters = prelocked.team_rosters.clone();
    let mut resolved_picks = vec![false; total_picks];

    for (idx, k) in prelocked.keeper_pick_map.iter().enumerate().take(total_picks) {
        if k.is_some() {
            resolved_picks[idx] = true;
        }
    }

    for pick in &draft_state.picks {
        if pick.pick_no >= 1 {
            let idx = (pick.pick_no - 1) as usize;
            if idx < total_picks {
                resolved_picks[idx] = true;
            }
        }
        if let Some(pid) = pick.player_id {
            let pid_usize = pid as usize;
            if pid_usize < player_limit && !drafted_mask.contains(pid_usize) {
                drafted_mask.insert(pid_usize);
                let slot = pick.team_slot as usize;
                if slot < num_teams {
                    team_rosters[slot].push(pid);
                }
            }
        }
    }

    let mut team_pos_counts = vec![[0u8; NUM_POSITIONS]; num_teams];
    for (slot, roster) in team_rosters.iter().enumerate() {
        for &pid in roster {
            let idx = pid as usize;
            if idx < compiled.num_players {
                let pos = compiled.pos_id[idx] as usize;
                if pos < NUM_POSITIONS {
                    team_pos_counts[slot][pos] = team_pos_counts[slot][pos].saturating_add(1);
                }
            }
        }
    }

    let turn_info = snake::next_user_turn_info(
        league,
        draft_state.user_slot,
        &draft_state.picks,
        &prelocked.keeper_pick_map,
    );
    let host_ranks = compiled.host_ranks(&draft_state.host_board_order);

    ReconstructedBoard {
        prelocked,
        drafted_mask,
        team_rosters,
        team_pos_counts,
        resolved_picks,
        turn_info,
        host_ranks,
        num_teams,
        total_rounds,
        total_picks,
        is_snake,
    }
}

/// Fast analytical replacement thresholds for a roster's current healthy starting lineup.
///
/// Because nested flex eligibility (`strict -> FLEX -> SUPERFLEX`) is exact, adding any
/// player `p` at position `pos` improves the healthy `OptLineup` by exactly
/// `(base_ppg[p] - eff_threshold[pos]).max(0.0)`.
struct LineupThresholds {
    strict_min: [f32; NUM_POSITIONS],
    flex_min: f32,
    sflex_min: f32,
    eff_threshold: [f32; NUM_POSITIONS],
    starters_at_pos: [u8; NUM_POSITIONS],
    bench_at_pos: [u8; NUM_POSITIONS],
    /// Count of healthy starters sharing each NFL bye week (`0..=18`).
    starter_bye_counts: [u8; 19],
}

fn compute_lineup_thresholds(
    roster: &[u16],
    compiled: &CompiledCatalog,
    slots: &RosterSlots,
    waiver_ppg: [f32; NUM_POSITIONS],
) -> LineupThresholds {
    const MAX_STACK: usize = 32;
    let mut pos_scores = [[(0.0f32, 0u8); MAX_STACK]; NUM_POSITIONS];
    let mut pos_lens = [0usize; NUM_POSITIONS];

    for &pid in roster {
        let idx = pid as usize;
        if idx >= compiled.num_players {
            continue;
        }
        let pos = compiled.pos_id[idx] as usize;
        if pos >= NUM_POSITIONS {
            continue;
        }
        let len = pos_lens[pos];
        if len < MAX_STACK {
            pos_scores[pos][len] = (compiled.base_ppg[idx].max(0.0), compiled.bye_week[idx]);
            pos_lens[pos] = len + 1;
        }
    }

    for pos in 0..NUM_POSITIONS {
        let len = pos_lens[pos];
        if len > 1 {
            pos_scores[pos][..len].sort_unstable_by(|a, b| b.0.total_cmp(&a.0));
        }
    }

    let strict_counts = [
        slots.qb as usize,
        slots.rb as usize,
        slots.wr as usize,
        slots.te as usize,
        slots.k as usize,
        slots.dst as usize,
    ];

    let mut used = [0usize; NUM_POSITIONS];
    let mut strict_min = waiver_ppg;
    let mut starter_bye_counts = [0u8; 19];

    for pos in 0..NUM_POSITIONS {
        let floor = waiver_ppg[pos];
        let mut last = floor;
        for _ in 0..strict_counts[pos] {
            if used[pos] < pos_lens[pos] && pos_scores[pos][used[pos]].0 > floor {
                let (score, bye) = pos_scores[pos][used[pos]];
                last = score;
                if (bye as usize) > 0 && (bye as usize) < starter_bye_counts.len() {
                    starter_bye_counts[bye as usize] =
                        starter_bye_counts[bye as usize].saturating_add(1);
                }
                used[pos] += 1;
            } else {
                last = floor;
            }
        }
        strict_min[pos] = if strict_counts[pos] > 0 {
            last
        } else {
            f32::INFINITY
        };
    }

    let flex_waiver = waiver_ppg[POS_RB as usize]
        .max(waiver_ppg[POS_WR as usize])
        .max(waiver_ppg[POS_TE as usize]);
    const FLEX_ELIG: [usize; 3] = [POS_RB as usize, POS_WR as usize, POS_TE as usize];
    let mut flex_min = if slots.flex > 0 {
        flex_waiver
    } else {
        f32::INFINITY
    };

    for _ in 0..(slots.flex as usize) {
        let mut best_pos = None;
        let mut best_score = flex_waiver;
        for &pos in &FLEX_ELIG {
            let u = used[pos];
            if u < pos_lens[pos] && pos_scores[pos][u].0 > best_score {
                best_score = pos_scores[pos][u].0;
                best_pos = Some(pos);
            }
        }
        if let Some(pos) = best_pos {
            let bye = pos_scores[pos][used[pos]].1;
            if (bye as usize) > 0 && (bye as usize) < starter_bye_counts.len() {
                starter_bye_counts[bye as usize] =
                    starter_bye_counts[bye as usize].saturating_add(1);
            }
            flex_min = best_score;
            used[pos] += 1;
        } else {
            flex_min = flex_waiver;
        }
    }

    let sflex_waiver = waiver_ppg[POS_QB as usize].max(flex_waiver);
    const SFLEX_ELIG: [usize; 4] = [
        POS_QB as usize,
        POS_RB as usize,
        POS_WR as usize,
        POS_TE as usize,
    ];
    let mut sflex_min = if slots.superflex > 0 {
        sflex_waiver
    } else {
        f32::INFINITY
    };

    for _ in 0..(slots.superflex as usize) {
        let mut best_pos = None;
        let mut best_score = sflex_waiver;
        for &pos in &SFLEX_ELIG {
            let u = used[pos];
            if u < pos_lens[pos] && pos_scores[pos][u].0 > best_score {
                best_score = pos_scores[pos][u].0;
                best_pos = Some(pos);
            }
        }
        if let Some(pos) = best_pos {
            let bye = pos_scores[pos][used[pos]].1;
            if (bye as usize) > 0 && (bye as usize) < starter_bye_counts.len() {
                starter_bye_counts[bye as usize] =
                    starter_bye_counts[bye as usize].saturating_add(1);
            }
            sflex_min = best_score;
            used[pos] += 1;
        } else {
            sflex_min = sflex_waiver;
        }
    }

    let mut eff_threshold = strict_min;
    if slots.flex > 0 {
        for &pos in &FLEX_ELIG {
            eff_threshold[pos] = eff_threshold[pos].min(flex_min);
        }
    }
    if slots.superflex > 0 {
        for &pos in &SFLEX_ELIG {
            eff_threshold[pos] = eff_threshold[pos].min(sflex_min);
        }
    }

    let mut starters_at_pos = [0u8; NUM_POSITIONS];
    let mut bench_at_pos = [0u8; NUM_POSITIONS];
    for pos in 0..NUM_POSITIONS {
        starters_at_pos[pos] = used[pos].min(255) as u8;
        bench_at_pos[pos] = pos_lens[pos].saturating_sub(used[pos]).min(255) as u8;
    }

    LineupThresholds {
        strict_min,
        flex_min,
        sflex_min,
        eff_threshold,
        starters_at_pos,
        bench_at_pos,
        starter_bye_counts,
    }
}

/// Fast format-agnostic Truth marginal value of adding player `p` to `user_roster`.
/// Never reads `host_board_order`.
#[inline]
fn score_truth_marginal_value(
    p: usize,
    user_roster: &[u16],
    thresholds: &LineupThresholds,
    compiled: &CompiledCatalog,
    slots: &RosterSlots,
    waiver_ppg: [f32; NUM_POSITIONS],
    lambda_bpa: f32,
) -> f32 {
    let pos_u8 = compiled.pos_id[p];
    let pos = pos_u8 as usize;
    if pos >= NUM_POSITIONS || !is_draftable_pos(pos_u8, slots) {
        return -1000.0;
    }

    let ppg = compiled.base_ppg[p].max(0.0);
    let thresh = thresholds.eff_threshold[pos];
    let starter_gain = if thresh.is_finite() {
        (ppg - thresh).max(0.0)
    } else {
        0.0
    };

    // Bye/injury bench coverage value scales naturally with how many starters this position
    // fills (zero hardcoded positional rules) and decays geometrically with existing bench depth
    // because the marginal probability that the k-th backup starts a week decays geometrically.
    // Zero bench depth credit when starters_at_pos == 0 or for a single-starter non-flex slot
    // that already has a backup.
    let strict_slots = match pos_u8 {
        POS_QB => slots.qb,
        POS_RB => slots.rb,
        POS_WR => slots.wr,
        POS_TE => slots.te,
        POS_K => slots.k,
        POS_DST => slots.dst,
        _ => 0,
    };
    let flex_elig_slots = match pos_u8 {
        POS_RB | POS_WR | POS_TE => slots.flex + slots.superflex,
        POS_QB => slots.superflex,
        _ => 0,
    };
    let max_starters = (strict_slots as usize) + (flex_elig_slots as usize);
    let starters_now = thresholds.starters_at_pos[pos];
    let bench_now = thresholds.bench_at_pos[pos];

    let waiver = waiver_ppg[pos];
    let above_waiver = (ppg - waiver).max(0.0);
    let bench_depth_val =
        if starter_gain <= 0.0 && starters_now > 0 && !(max_starters <= 1 && bench_now >= 1) {
            let exposure = starters_now as f32;
            let depth_discount = 0.35_f32.powi(bench_now as i32);
            0.08 * exposure * depth_discount * above_waiver
        } else {
            0.0
        };

    // Coupled handcuff value when starter is injured, discounted geometrically by existing bench
    // depth at `pos` and weighted 0.5x when the starter is unowned (external handcuff).
    let sid = compiled.starter_id[p];
    let cuff_val = if sid >= 0 && (sid as usize) < compiled.num_players {
        let inj = compiled.injury_prob[sid as usize].clamp(0.0, 1.0);
        let cont_thresh = if thresh.is_finite() { thresh } else { waiver };
        let own_mult = if user_roster.contains(&(sid as u16)) {
            1.0
        } else {
            0.5
        };
        let cuff_depth_discount = 0.45_f32.powi(bench_now as i32);
        0.18 * own_mult * cuff_depth_discount * inj * (compiled.contingent_ppg[p] - cont_thresh).max(0.0)
    } else {
        0.0
    };

    // Breakout ceiling upside residual aligned with `lineup::evaluate_roster_season`:
    // single-strict-slot positions cap bench upside to at most 1 backup (`bench_now == 0`),
    // and sub-waiver backups are attenuated to `0.25x`.
    let upside_thresh = if starter_gain > 0.0 {
        ppg
    } else if thresh.is_finite() {
        thresh
    } else {
        waiver
    };
    let upside_scale = if starter_gain > 0.0 {
        0.35
    } else if strict_slots <= 1 && bench_now >= 1 {
        0.0
    } else {
        let sub_waiver_mult = if strict_slots <= 1 && ppg < waiver {
            0.25
        } else {
            1.0
        };
        sub_waiver_mult / (1.0 + bench_now as f32)
    };
    let upside_val = lambda_bpa.max(0.0)
        * upside_scale
        * compiled.breakout_prob[p].clamp(0.0, 1.0)
        * (compiled.ceiling_ppg[p] - upside_thresh).max(0.0);

    // Mild starter bye-week collision penalty when >= 2 existing starters already share this bye.
    let bye = compiled.bye_week[p] as usize;
    let bye_overlap_penalty = if starter_gain > 0.0
        && bye > 0
        && bye < thresholds.starter_bye_counts.len()
        && thresholds.starter_bye_counts[bye] >= 2
    {
        0.35
    } else {
        0.0
    };

    starter_gain + bench_depth_val + cuff_val + upside_val - bye_overlap_penalty
}

/// Count unfilled strict starter slots per position on `user_roster` from `LeagueFormat.roster_slots`.
/// Returns `(unfilled_per_pos, total_unfilled)`.
#[inline]
fn unfilled_strict_slots(
    user_roster: &[u16],
    compiled: &CompiledCatalog,
    slots: &RosterSlots,
) -> ([u8; NUM_POSITIONS], usize) {
    let strict_counts: [u8; NUM_POSITIONS] = [
        slots.qb,
        slots.rb,
        slots.wr,
        slots.te,
        slots.k,
        slots.dst,
    ];
    let mut rostered = [0u8; NUM_POSITIONS];
    for &pid in user_roster {
        let idx = pid as usize;
        if idx < compiled.num_players {
            let pos = compiled.pos_id[idx] as usize;
            if pos < NUM_POSITIONS {
                rostered[pos] = rostered[pos].saturating_add(1);
            }
        }
    }
    let mut unfilled = [0u8; NUM_POSITIONS];
    let mut total = 0usize;
    for pos in 0..NUM_POSITIONS {
        let rem = strict_counts[pos].saturating_sub(rostered[pos]);
        unfilled[pos] = rem;
        total += rem as usize;
    }
    (unfilled, total)
}

/// Select the available player maximizing fast Truth marginal value for a future user turn.
/// Optionally excludes `exclude_player` (used in survival and conditional fallback rollouts).
pub fn pick_user_truth_player(
    available: &DraftMask,
    user_roster: &[u16],
    compiled: &CompiledCatalog,
    slots: &RosterSlots,
    waiver_ppg: [f32; NUM_POSITIONS],
    lambda_bpa: f32,
    exclude_player: Option<u16>,
) -> Option<u16> {
    let mut thresholds = compute_lineup_thresholds(user_roster, compiled, slots, waiver_ppg);

    // Format-agnostic scarcity-aware future baseline:
    // When we still have spare rounds beyond unfilled strict slots, an unfilled strict slot
    // does NOT drop all the way to `waiver_ppg[pos]` on the next turn — it only drops to the
    // expected still-available player at `pos` on a later turn. This prevents myopic mid-round
    // reaches for flat-curve positions (e.g. K/DST in shallow/standard rooms) while keeping
    // steep-cliff positions (elite RB/WR/TE/Superflex QB) urgent.
    let total_rounds = slots.total_rounds();
    let (unfilled_strict, unfilled_strict_total) = unfilled_strict_slots(user_roster, compiled, slots);
    let rounds_left_after_pick = total_rounds.saturating_sub(user_roster.len() + 1);
    let must_fill_strict = unfilled_strict_total > 0 && rounds_left_after_pick < unfilled_strict_total;

    if rounds_left_after_pick > unfilled_strict_total {
        // Collect top-6 available PPGs per position (stack-allocated, zero heap allocs).
        let mut top_ppg = [[0.0f32; 6]; NUM_POSITIONS];
        let mut top_len = [0usize; NUM_POSITIONS];
        for p in available.iter_available(compiled.num_players) {
            if exclude_player == Some(p as u16) {
                continue;
            }
            let pos = compiled.pos_id[p] as usize;
            if pos >= NUM_POSITIONS {
                continue;
            }
            let ppg = compiled.base_ppg[p].max(0.0);
            let len = top_len[pos];
            if len < 6 {
                top_ppg[pos][len] = ppg;
                top_len[pos] = len + 1;
                let mut i = len;
                while i > 0 && top_ppg[pos][i] > top_ppg[pos][i - 1] {
                    top_ppg[pos].swap(i, i - 1);
                    i -= 1;
                }
            } else if ppg > top_ppg[pos][5] {
                top_ppg[pos][5] = ppg;
                let mut i = 5;
                while i > 0 && top_ppg[pos][i] > top_ppg[pos][i - 1] {
                    top_ppg[pos].swap(i, i - 1);
                    i -= 1;
                }
            }
        }

        for pos in 0..NUM_POSITIONS {
            if unfilled_strict[pos] > 0 && top_len[pos] >= 2 {
                // Expected next-turn available player at this position (deeper lookahead when more rounds remain)
                let lookahead_idx = if rounds_left_after_pick >= unfilled_strict_total + 4 {
                    (top_len[pos] - 1).min(4)
                } else {
                    (top_len[pos] - 1).min(2)
                };
                let future_baseline = top_ppg[pos][lookahead_idx] * 0.96;
                if future_baseline > thresholds.eff_threshold[pos] {
                    thresholds.eff_threshold[pos] = future_baseline;
                }
            }
        }
    }

    let select_best = |restrict_strict: bool| -> Option<u16> {
        let mut best_pid: Option<u16> = None;
        let mut best_val = f32::NEG_INFINITY;

        for p in available.iter_available(compiled.num_players) {
            let pid = p as u16;
            if exclude_player == Some(pid) {
                continue;
            }
            if restrict_strict {
                let pos = compiled.pos_id[p] as usize;
                if pos >= NUM_POSITIONS || unfilled_strict[pos] == 0 {
                    continue;
                }
            }
            let val = score_truth_marginal_value(
                p,
                user_roster,
                &thresholds,
                compiled,
                slots,
                waiver_ppg,
                lambda_bpa,
            );
            if val > best_val
                || ((val - best_val).abs() <= 1e-7
                    && best_pid
                        .map(|b| compiled.truth_ranks[p] < compiled.truth_ranks[b as usize])
                        .unwrap_or(true))
            {
                best_val = val;
                best_pid = Some(pid);
            }
        }

        best_pid
    };

    if must_fill_strict {
        if let Some(pid) = select_best(true) {
            return Some(pid);
        }
    }
    select_best(false)
}

/// Determine the primary roster slot a root candidate would fill on the user's current roster.
fn determine_target_slot(
    cand_id: u16,
    user_roster: &[u16],
    compiled: &CompiledCatalog,
    slots: &RosterSlots,
    waiver_ppg: [f32; NUM_POSITIONS],
) -> String {
    let idx = cand_id as usize;
    if idx >= compiled.num_players {
        return "BENCH".to_string();
    }
    let pos_u8 = compiled.pos_id[idx];
    let pos = pos_u8 as usize;
    if pos >= NUM_POSITIONS {
        return "BENCH".to_string();
    }

    let (unfilled_strict, _) = unfilled_strict_slots(user_roster, compiled, slots);
    let thresholds = compute_lineup_thresholds(user_roster, compiled, slots, waiver_ppg);
    let ppg = compiled.base_ppg[idx].max(0.0);

    if unfilled_strict[pos] > 0
        || (thresholds.strict_min[pos].is_finite() && ppg > thresholds.strict_min[pos])
    {
        return pos_label(pos_u8).to_string();
    }
    if slots.flex > 0
        && matches!(pos_u8, POS_RB | POS_WR | POS_TE)
        && thresholds.flex_min.is_finite()
        && ppg > thresholds.flex_min
    {
        return "FLEX".to_string();
    }
    if slots.superflex > 0
        && matches!(pos_u8, POS_QB | POS_RB | POS_WR | POS_TE)
        && thresholds.sflex_min.is_finite()
        && ppg > thresholds.sflex_min
    {
        return "SUPERFLEX".to_string();
    }
    "BENCH".to_string()
}

/// Pre-filter available players to top `limit` (default `~12`) root candidates:
/// union of top `3-4` per draftable position by fast Truth marginal value + top market rankers
/// (`host_ranks` and `consensus_adp`) so positional build pivots are always represented.
pub fn prune_root_candidates(
    compiled: &CompiledCatalog,
    league: &LeagueFormat,
    draft_state: &DraftState,
    limit: usize,
) -> Vec<u16> {
    let board = reconstruct_board(compiled, league, draft_state);
    let user_slot = (draft_state.user_slot as usize).min(board.num_teams.saturating_sub(1));
    let user_roster = &board.team_rosters[user_slot];

    let waiver_ppg = lineup::calibrate_waiver_ppg(
        &compiled.pos_id,
        &compiled.base_ppg,
        &compiled.consensus_adp,
        league.num_teams,
        &league.roster_slots,
        &board.prelocked.drafted_mask,
    );
    let thresholds = compute_lineup_thresholds(user_roster, compiled, &league.roster_slots, waiver_ppg);

    let (unfilled_strict, unfilled_strict_total) =
        unfilled_strict_slots(user_roster, compiled, &league.roster_slots);
    let rounds_remaining = board.total_rounds.saturating_sub(user_roster.len());
    let must_fill_strict = unfilled_strict_total > 0 && rounds_remaining <= unfilled_strict_total;

    let target_limit = limit.max(3);
    let mut by_pos: [Vec<(u16, f32)>; NUM_POSITIONS] = Default::default();
    let mut all_available: Vec<(u16, f32, f32)> = Vec::new();

    // Identify flat-curve 1-slot non-flex positions (`strict == 1`, non-flex/sflex,
    // `best_avail_ppg - waiver_ppg[pos] < 1.5`) so they are deferred until late rounds
    // (`rounds_remaining <= unfilled_strict_total + 2`) rather than winning mid-round MC ties.
    let mut best_avail_ppg = [0.0f32; NUM_POSITIONS];
    for p in board.drafted_mask.iter_available(compiled.num_players) {
        let pos = compiled.pos_id[p] as usize;
        if pos < NUM_POSITIONS {
            let ppg = compiled.base_ppg[p].max(0.0);
            if ppg > best_avail_ppg[pos] {
                best_avail_ppg[pos] = ppg;
            }
        }
    }
    let is_deferred_or_saturated_single = |pos_u8: u8| -> bool {
        let pos = pos_u8 as usize;
        if pos >= NUM_POSITIONS {
            return false;
        }
        let strict_slots = match pos_u8 {
            POS_QB => league.roster_slots.qb,
            POS_RB => league.roster_slots.rb,
            POS_WR => league.roster_slots.wr,
            POS_TE => league.roster_slots.te,
            POS_K => league.roster_slots.k,
            POS_DST => league.roster_slots.dst,
            _ => 0,
        };
        if strict_slots != 1 {
            return false;
        }
        let flex_elig = match pos_u8 {
            POS_RB | POS_WR | POS_TE => league.roster_slots.flex + league.roster_slots.superflex,
            POS_QB => league.roster_slots.superflex,
            _ => 0,
        };
        let is_flat_single =
            flex_elig == 0 && (best_avail_ppg[pos] - waiver_ppg[pos]) < 1.5;
        if is_flat_single {
            // Defer flat-curve 1-slot non-flex positions early, and never draft a 2nd once filled.
            return unfilled_strict[pos] == 0 || rounds_remaining > unfilled_strict_total + 2;
        }
        // For steep-curve single-strict-slot positions (e.g. 1QB, 1TE, Superflex QB), cap bench
        // depth to at most 1 backup above current starters (never hoard 3rd QB in 1QB or 3rd TE).
        unfilled_strict[pos] == 0 && thresholds.bench_at_pos[pos] >= 1
    };

    // When remaining picks <= unfilled strict starter slots, restrict root candidates strictly
    // to unfilled strict positions (falling back to all available only if none exist).
    let has_strict_available = must_fill_strict
        && board.drafted_mask.iter_available(compiled.num_players).any(|p| {
            let pos = compiled.pos_id[p] as usize;
            pos < NUM_POSITIONS && unfilled_strict[pos] > 0
        });
    let has_non_deferred_available = !has_strict_available
        && board
            .drafted_mask
            .iter_available(compiled.num_players)
            .any(|p| !is_deferred_or_saturated_single(compiled.pos_id[p]));

    for p in board.drafted_mask.iter_available(compiled.num_players) {
        let pos_u8 = compiled.pos_id[p];
        let pos = pos_u8 as usize;
        if pos >= NUM_POSITIONS {
            continue;
        }
        if has_strict_available && unfilled_strict[pos] == 0 {
            continue;
        }
        if has_non_deferred_available && is_deferred_or_saturated_single(pos_u8) {
            continue;
        }
        let val = score_truth_marginal_value(
            p,
            user_roster,
            &thresholds,
            compiled,
            &league.roster_slots,
            waiver_ppg,
            0.15,
        );
        let market = board.host_ranks[p].min(compiled.consensus_adp[p]);
        all_available.push((p as u16, val, market));
        if is_draftable_pos(pos_u8, &league.roster_slots) {
            by_pos[pos].push((p as u16, val));
        }
    }

    if all_available.is_empty() {
        return Vec::new();
    }

    for list in &mut by_pos {
        list.sort_unstable_by(|a, b| {
            b.1.total_cmp(&a.1)
                .then_with(|| compiled.truth_ranks[a.0 as usize].cmp(&compiled.truth_ranks[b.0 as usize]))
                .then_with(|| a.0.cmp(&b.0))
        });
    }

    let mut selected: Vec<u16> = Vec::with_capacity(target_limit + 16);
    #[inline]
    fn push_unique(selected: &mut Vec<u16>, pid: u16) {
        if !selected.contains(&pid) {
            selected.push(pid);
        }
    }

    // 1. Top 4 overall by fast Truth marginal value.
    all_available.sort_unstable_by(|a, b| {
        b.1.total_cmp(&a.1)
            .then_with(|| compiled.truth_ranks[a.0 as usize].cmp(&compiled.truth_ranks[b.0 as usize]))
            .then_with(|| a.0.cmp(&b.0))
    });
    for &(pid, _, _) in all_available.iter().take(4) {
        push_unique(&mut selected, pid);
    }

    // 2. Top market rankers (reserved BEFORE depth fill so falling stars are never starved).
    let mut by_market = all_available.clone();
    by_market.sort_unstable_by(|a, b| a.2.total_cmp(&b.2).then_with(|| a.0.cmp(&b.0)));
    for &(pid, _, _) in by_market.iter().take(3) {
        if selected.len() >= target_limit {
            break;
        }
        push_unique(&mut selected, pid);
    }

    // 3. Round-robin top 3-4 per qualifying draftable position, filtering positions BEFORE the
    // depth loop so a low-value position never leaks depth 1..3 players while skipping its leader.
    let best_overall_val = all_available.first().map(|x| x.1).unwrap_or(0.0).max(0.0);
    let min_pos_leader_val = if has_strict_available || rounds_remaining <= 3 {
        0.0
    } else {
        best_overall_val * 0.30
    };

    let mut pos_order: Vec<usize> = (0..NUM_POSITIONS)
        .filter(|&pos| {
            by_pos[pos]
                .first()
                .map(|&(_, v)| (has_strict_available || v > 0.0) && v >= min_pos_leader_val)
                .unwrap_or(false)
        })
        .collect();
    pos_order.sort_unstable_by(|&a, &b| by_pos[b][0].1.total_cmp(&by_pos[a][0].1));

    for depth in 0..4 {
        for &pos in &pos_order {
            if selected.len() >= target_limit {
                break;
            }
            if let Some(&(pid, val)) = by_pos[pos].get(depth) {
                if has_strict_available || val > 0.0 {
                    push_unique(&mut selected, pid);
                }
            }
        }
    }

    // 4. Fill remaining slots up to target_limit by fast Truth value.
    for &(pid, _, _) in &all_available {
        if selected.len() >= target_limit {
            break;
        }
        push_unique(&mut selected, pid);
    }

    selected.truncate(target_limit);
    selected
}

/// Simulate survival of `cand_id` from `current_idx` up to `horizon_idx` (exclusive)
/// under a given opponent host-weight policy and CRN stream tag.
/// Returns `true` if `cand_id` is still available when the draft reaches `horizon_idx`.
#[allow(clippy::too_many_arguments)]
fn simulate_survival_to_horizon(
    cand_id: u16,
    board: &ReconstructedBoard,
    user_slot: usize,
    compiled: &CompiledCatalog,
    league: &LeagueFormat,
    waiver_ppg: [f32; NUM_POSITIONS],
    lambda_bpa: f32,
    uniform_w_host: Option<f32>,
    seat_espn_weights: &[f32],
    seed: u64,
    rollout_idx: u32,
    stream_tag: u64,
    current_idx: usize,
    horizon_idx: usize,
) -> bool {
    if board.drafted_mask.contains(cand_id as usize) {
        return false;
    }

    let mut mask = board.drafted_mask;
    let mut team_pos_counts = board.team_pos_counts.clone();
    let mut user_roster = board.team_rosters[user_slot].clone();

    for pick_idx in current_idx..horizon_idx {
        if pick_idx >= board.total_picks || board.resolved_picks[pick_idx] {
            continue;
        }
        let (round_0, slot) = snake::slot_for_pick(
            pick_idx,
            board.num_teams,
            board.is_snake,
            league.third_round_reversal,
        );
        let picked = if slot == user_slot {
            // User passes on `cand_id` and takes best alternative by Truth value.
            pick_user_truth_player(
                &mask,
                &user_roster,
                compiled,
                &league.roster_slots,
                waiver_ppg,
                lambda_bpa,
                Some(cand_id),
            )
        } else {
            let w_host = uniform_w_host
                .unwrap_or_else(|| seat_espn_weights.get(slot).copied().unwrap_or(0.50));
            let mut rng = Rng::from_crn_key(seed, rollout_idx as u64, stream_tag, pick_idx as u64);
            opponent::pick_opponent_player_for_league(
                &mask,
                compiled,
                &board.host_ranks,
                w_host,
                &team_pos_counts[slot],
                &league.roster_slots,
                round_0,
                board.total_rounds,
                board.num_teams,
                &mut rng,
            )
        };

        if let Some(pid) = picked {
            if pid == cand_id {
                return false;
            }
            let pid_usize = pid as usize;
            mask.insert(pid_usize);
            let pos = compiled.pos_id[pid_usize] as usize;
            if pos < NUM_POSITIONS {
                team_pos_counts[slot][pos] = team_pos_counts[slot][pos].saturating_add(1);
            }
            if slot == user_slot {
                user_roster.push(pid);
            }
        }
    }

    !mask.contains(cand_id as usize)
}

fn format_build_path(path: &[(u8, u8); 4], len: u8) -> String {
    let n = (len as usize).min(4);
    if n == 0 {
        return String::new();
    }
    let mut parts = Vec::with_capacity(n);
    for &(round, pos) in &path[..n] {
        parts.push(format!("R{round} {}", pos_label(pos)));
    }
    parts.join(" → ")
}

fn sorted_percentile(sorted: &[f32], q: f32) -> f32 {
    if sorted.is_empty() {
        return 0.0;
    }
    if sorted.len() == 1 {
        return sanitize_finite(sorted[0]);
    }
    let pos = q.clamp(0.0, 1.0) * ((sorted.len() - 1) as f32);
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    if lo == hi {
        sanitize_finite(sorted[lo])
    } else {
        let frac = pos - (lo as f32);
        sanitize_finite(sorted[lo] + frac * (sorted[hi] - sorted[lo]))
    }
}

/// Evaluate a subset of root candidate IDs using Common Random Numbers (CRN) full-board
/// rollouts keyed strictly by `(seed, rollout_idx)`.
///
/// Evaluating `[c0, c1, c2, c3]` in one call vs `[c0, c1]` + `[c2, c3]` in separate calls
/// with the same `seed` produces identical `CandidateRolloutSummary` metrics.
pub fn evaluate_candidates_subset(
    catalog: &Catalog,
    compiled: &CompiledCatalog,
    league: &LeagueFormat,
    draft_state: &DraftState,
    sim_config: &SimConfig,
    subset_ids: &[u16],
    seed: u64,
) -> Vec<CandidateRolloutSummary> {
    let board = reconstruct_board(compiled, league, draft_state);
    let user_slot = (draft_state.user_slot as usize).min(board.num_teams.saturating_sub(1));
    let waiver_ppg = sim_config.waiver_ppg_override.unwrap_or_else(|| {
        lineup::calibrate_waiver_ppg(
            &compiled.pos_id,
            &compiled.base_ppg,
            &compiled.consensus_adp,
            league.num_teams,
            &league.roster_slots,
            &board.prelocked.drafted_mask,
        )
    });

    let num_rollouts = sim_config.num_rollouts.max(1);
    let season_draws = sim_config.season_draws_per_rollout.max(1);
    let lambda_bpa = sanitize_finite(sim_config.lambda_bpa).max(0.0);
    let current_idx = (board.turn_info.current_pick_no.saturating_sub(1)) as usize;
    let horizon_pick_no = board.turn_info.horizon_user_pick_no;

    let season_arrays = PlayerSeasonArrays {
        lineup: PlayerLineupArrays {
            pos_id: &compiled.pos_id,
            bye_week: &compiled.bye_week,
            starter_id: &compiled.starter_id,
            base_ppg: &compiled.base_ppg,
            contingent_ppg: &compiled.contingent_ppg,
        },
        ceiling_ppg: &compiled.ceiling_ppg,
        injury_prob: &compiled.injury_prob,
        breakout_prob: &compiled.breakout_prob,
    };

    map_candidates(subset_ids, |cand_id| {
        let target_slot = determine_target_slot(
            cand_id,
            &board.team_rosters[user_slot],
            compiled,
            &league.roster_slots,
            waiver_ppg,
        );

        let mut sum_expected = 0.0f64;
        let mut sum_starting = 0.0f64;
        let mut sum_bye_depth = 0.0f64;
        let mut sum_handcuff = 0.0f64;
        let mut sum_upside = 0.0f64;
        let mut sum_p10 = 0.0f64;
        let mut sum_p90 = 0.0f64;
        let mut sum_breakdown = [0.0f64; 7];
        let mut rollout_full_means = Vec::with_capacity(num_rollouts as usize);

        let mut surv_mixed_hits = 0u32;
        let mut surv_espn_hits = 0u32;
        let mut surv_cons_hits = 0u32;

        let mut path_counts: HashMap<([(u8, u8); 4], u8), u32> = HashMap::new();
        let mut next_turn_counts: HashMap<u16, u32> = HashMap::new();

        for r in 0..num_rollouts {
            // 1. Full-board CRN rollout conditioned on drafting `cand_id`.
            let mut mask = board.drafted_mask;
            let mut team_pos_counts = board.team_pos_counts.clone();
            let mut user_roster = board.team_rosters[user_slot].clone();

            let mut root_taken = false;
            let mut path_buf = [(0u8, 0u8); 4];
            let mut path_len = 0u8;

            for pick_idx in current_idx..board.total_picks {
                if board.resolved_picks[pick_idx] {
                    continue;
                }
                let (round_0, slot) = snake::slot_for_pick(
                    pick_idx,
                    board.num_teams,
                    board.is_snake,
                    league.third_round_reversal,
                );

                let picked = if slot == user_slot {
                    if !root_taken {
                        root_taken = true;
                        if (cand_id as usize) < compiled.num_players
                            && !mask.contains(cand_id as usize)
                        {
                            Some(cand_id)
                        } else {
                            pick_user_truth_player(
                                &mask,
                                &user_roster,
                                compiled,
                                &league.roster_slots,
                                waiver_ppg,
                                lambda_bpa,
                                None,
                            )
                        }
                    } else {
                        pick_user_truth_player(
                            &mask,
                            &user_roster,
                            compiled,
                            &league.roster_slots,
                            waiver_ppg,
                            lambda_bpa,
                            None,
                        )
                    }
                } else {
                    let w_host = sim_config
                        .seat_espn_weights
                        .get(slot)
                        .copied()
                        .unwrap_or(0.50);
                    let mut rng =
                        Rng::from_crn_key(seed, r as u64, STREAM_OPP_MIXED, pick_idx as u64);
                    opponent::pick_opponent_player_for_league(
                        &mask,
                        compiled,
                        &board.host_ranks,
                        w_host,
                        &team_pos_counts[slot],
                        &league.roster_slots,
                        round_0,
                        board.total_rounds,
                        board.num_teams,
                        &mut rng,
                    )
                };

                if let Some(pid) = picked {
                    let pid_usize = pid as usize;
                    mask.insert(pid_usize);
                    let pos = compiled.pos_id[pid_usize] as usize;
                    if pos < NUM_POSITIONS {
                        team_pos_counts[slot][pos] = team_pos_counts[slot][pos].saturating_add(1);
                    }
                    if slot == user_slot {
                        user_roster.push(pid);
                        if (path_len as usize) < 4 {
                            path_buf[path_len as usize] =
                                ((round_0 + 1) as u8, compiled.pos_id[pid_usize]);
                            path_len += 1;
                        }
                        if horizon_pick_no == Some((pick_idx + 1) as u16) {
                            *next_turn_counts.entry(pid).or_insert(0) += 1;
                        }
                    }
                }
            }

            let eval_cfg = SeasonEvalConfig {
                num_weeks: league.num_weeks,
                week_weights: &league.week_weights,
                roster_slots: league.roster_slots,
                waiver_ppg,
                lambda_bpa,
                handcuff_mode: sim_config.handcuff_mode,
                season_draws,
                seed,
                rollout_idx: r,
            };
            let res = lineup::evaluate_roster_season(&user_roster, &season_arrays, &eval_cfg);

            sum_expected += res.expected_lineup_pts as f64;
            sum_starting += res.starting_lineup_pts as f64;
            sum_bye_depth += res.bye_and_depth_delta as f64;
            sum_handcuff += res.handcuff_ev_delta as f64;
            sum_upside += res.upside_residual as f64;
            sum_p10 += res.p10_pts as f64;
            sum_p90 += res.p90_pts as f64;
            rollout_full_means.push(res.expected_lineup_pts);

            sum_breakdown[0] += res.pos_breakdown.qb as f64;
            sum_breakdown[1] += res.pos_breakdown.rb as f64;
            sum_breakdown[2] += res.pos_breakdown.wr as f64;
            sum_breakdown[3] += res.pos_breakdown.te as f64;
            sum_breakdown[4] += res.pos_breakdown.flex as f64;
            sum_breakdown[5] += res.pos_breakdown.k as f64;
            sum_breakdown[6] += res.pos_breakdown.dst as f64;

            *path_counts.entry((path_buf, path_len)).or_insert(0) += 1;

            // 2. Three parallel survival regimes up to `horizon_user_pick_no`.
            if let Some(horizon_pick_1) = horizon_pick_no {
                let horizon_idx = (horizon_pick_1 - 1) as usize;
                if simulate_survival_to_horizon(
                    cand_id,
                    &board,
                    user_slot,
                    compiled,
                    league,
                    waiver_ppg,
                    lambda_bpa,
                    None,
                    &sim_config.seat_espn_weights,
                    seed,
                    r,
                    STREAM_OPP_MIXED,
                    current_idx,
                    horizon_idx,
                ) {
                    surv_mixed_hits += 1;
                }
                if simulate_survival_to_horizon(
                    cand_id,
                    &board,
                    user_slot,
                    compiled,
                    league,
                    waiver_ppg,
                    lambda_bpa,
                    Some(ESPN_REGIME_WEIGHT),
                    &sim_config.seat_espn_weights,
                    seed,
                    r,
                    STREAM_OPP_ESPN,
                    current_idx,
                    horizon_idx,
                ) {
                    surv_espn_hits += 1;
                }
                if simulate_survival_to_horizon(
                    cand_id,
                    &board,
                    user_slot,
                    compiled,
                    league,
                    waiver_ppg,
                    lambda_bpa,
                    Some(CONSENSUS_REGIME_WEIGHT),
                    &sim_config.seat_espn_weights,
                    seed,
                    r,
                    STREAM_OPP_CONSENSUS,
                    current_idx,
                    horizon_idx,
                ) {
                    surv_cons_hits += 1;
                }
            }
        }

        let inv_r = 1.0 / (num_rollouts as f64);
        let (p10_pts, p90_pts) = if season_draws >= 3 {
            (
                sanitize_finite((sum_p10 * inv_r) as f32),
                sanitize_finite((sum_p90 * inv_r) as f32),
            )
        } else {
            rollout_full_means.sort_unstable_by(|a, b| a.total_cmp(b));
            (
                sorted_percentile(&rollout_full_means, 0.10),
                sorted_percentile(&rollout_full_means, 0.90),
            )
        };

        let mut pos_breakdown = [0.0f32; 7];
        for i in 0..7 {
            pos_breakdown[i] = sanitize_finite((sum_breakdown[i] * inv_r) as f32);
        }

        // Modal build path (deterministic tie-break).
        let top_build_path = path_counts
            .into_iter()
            .max_by(|(ka, ca), (kb, cb)| ca.cmp(cb).then_with(|| kb.cmp(ka)))
            .map(|((buf, len), _)| format_build_path(&buf, len))
            .unwrap_or_default();

        // Top 3 specific players at `horizon_user_pick_no`.
        let mut next_turn_vec: Vec<(u16, u32)> = next_turn_counts.into_iter().collect();
        next_turn_vec.sort_unstable_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
        let likely_next_turn_players: Vec<String> = next_turn_vec
            .into_iter()
            .take(3)
            .filter_map(|(pid, _)| catalog.players.get(pid as usize).map(|p| p.name.clone()))
            .collect();

        CandidateRolloutSummary {
            player_id: cand_id,
            expected_lineup_pts: sanitize_finite((sum_expected * inv_r) as f32),
            starting_lineup_pts: sanitize_finite((sum_starting * inv_r) as f32),
            bye_and_depth_delta: sanitize_finite((sum_bye_depth * inv_r) as f32),
            handcuff_ev_delta: sanitize_finite((sum_handcuff * inv_r) as f32),
            upside_residual: sanitize_finite((sum_upside * inv_r) as f32),
            p10_pts,
            p90_pts,
            target_slot,
            pos_breakdown,
            survival_mixed: sanitize_finite((surv_mixed_hits as f64 * inv_r) as f32).clamp(0.0, 1.0),
            survival_espn: sanitize_finite((surv_espn_hits as f64 * inv_r) as f32).clamp(0.0, 1.0),
            survival_consensus: sanitize_finite((surv_cons_hits as f64 * inv_r) as f32)
                .clamp(0.0, 1.0),
            top_build_path,
            likely_next_turn_players,
        }
    })
}

/// Targeted conditional CRN batch (`PAIRWISE_CRN_DRAWS = 64`) estimating
/// `(V(A, B), V(B, fallback_A), V(A, fallback_B))` on identical CRN opponent & injury seeds.
#[allow(clippy::too_many_arguments)]
fn evaluate_pairwise_conditional_crn(
    cand_a: u16,
    cand_b: u16,
    board: &ReconstructedBoard,
    user_slot: usize,
    compiled: &CompiledCatalog,
    league: &LeagueFormat,
    sim_config: &SimConfig,
    waiver_ppg: [f32; NUM_POSITIONS],
    seed: u64,
) -> (f32, f32, f32) {
    let Some(horizon_pick_1) = board.turn_info.horizon_user_pick_no else {
        return (0.0, 0.0, 0.0);
    };
    if cand_a == cand_b
        || (cand_a as usize) >= compiled.num_players
        || (cand_b as usize) >= compiled.num_players
    {
        return (0.0, 0.0, 0.0);
    }

    let current_idx = (board.turn_info.current_pick_no.saturating_sub(1)) as usize;
    let horizon_idx = (horizon_pick_1 - 1) as usize;
    let lambda_bpa = sanitize_finite(sim_config.lambda_bpa).max(0.0);

    let season_arrays = PlayerSeasonArrays {
        lineup: PlayerLineupArrays {
            pos_id: &compiled.pos_id,
            bye_week: &compiled.bye_week,
            starter_id: &compiled.starter_id,
            base_ppg: &compiled.base_ppg,
            contingent_ppg: &compiled.contingent_ppg,
        },
        ceiling_ppg: &compiled.ceiling_ppg,
        injury_prob: &compiled.injury_prob,
        breakout_prob: &compiled.breakout_prob,
    };

    let mut sum_v_ab = 0.0f64;
    let mut sum_v_b_fb_a = 0.0f64;
    let mut sum_v_a_fb_b = 0.0f64;

    let injury_seed = seed ^ PAIRWISE_INJURY_SEED_XOR;

    for d in 0..PAIRWISE_CRN_DRAWS {
        // Simulate opponent picks from current_idx up to horizon_idx once on shared CRN stream
        // (with both A and B removed from opponent pool to obtain clean horizon fallback pools,
        // while also handling any intervening paired wheel pick for the user).
        let mut mask = board.drafted_mask;
        mask.insert(cand_a as usize);
        mask.insert(cand_b as usize);
        let mut team_pos_counts = board.team_pos_counts.clone();
        let mut wheel_picks: Vec<u16> = Vec::new();
        let mut user_rosters_wheel = board.team_rosters[user_slot].clone();
        user_rosters_wheel.push(cand_a);

        let mut skipped_root_user_turn = false;

        for pick_idx in current_idx..horizon_idx {
            if pick_idx >= board.total_picks || board.resolved_picks[pick_idx] {
                continue;
            }
            let (round_0, slot) = snake::slot_for_pick(
                pick_idx,
                board.num_teams,
                board.is_snake,
                league.third_round_reversal,
            );
            if slot == user_slot {
                if !skipped_root_user_turn {
                    skipped_root_user_turn = true;
                    continue;
                }
                // Back-to-back wheel pick between current turn and horizon turn.
                if let Some(wp) = pick_user_truth_player(
                    &mask,
                    &user_rosters_wheel,
                    compiled,
                    &league.roster_slots,
                    waiver_ppg,
                    lambda_bpa,
                    None,
                ) {
                    mask.insert(wp as usize);
                    wheel_picks.push(wp);
                    user_rosters_wheel.push(wp);
                }
            } else {
                let w_host = sim_config
                    .seat_espn_weights
                    .get(slot)
                    .copied()
                    .unwrap_or(0.50);
                let mut rng =
                    Rng::from_crn_key(seed, d as u64, STREAM_PAIRWISE_OPP, pick_idx as u64);
                if let Some(pid) = opponent::pick_opponent_player_for_league(
                    &mask,
                    compiled,
                    &board.host_ranks,
                    w_host,
                    &team_pos_counts[slot],
                    &league.roster_slots,
                    round_0,
                    board.total_rounds,
                    board.num_teams,
                    &mut rng,
                ) {
                    let pid_usize = pid as usize;
                    mask.insert(pid_usize);
                    let pos = compiled.pos_id[pid_usize] as usize;
                    if pos < NUM_POSITIONS {
                        team_pos_counts[slot][pos] = team_pos_counts[slot][pos].saturating_add(1);
                    }
                }
            }
        }

        // Branch 1: User secures both A and B.
        let mut roster_ab = board.team_rosters[user_slot].clone();
        roster_ab.push(cand_a);
        roster_ab.extend_from_slice(&wheel_picks);
        roster_ab.push(cand_b);

        // Branch 2: User takes B now, A is sniped before horizon, user takes best fallback_A.
        let mut roster_b_fb_a = board.team_rosters[user_slot].clone();
        roster_b_fb_a.push(cand_b);
        roster_b_fb_a.extend_from_slice(&wheel_picks);
        if let Some(fb_a) = pick_user_truth_player(
            &mask,
            &roster_b_fb_a,
            compiled,
            &league.roster_slots,
            waiver_ppg,
            lambda_bpa,
            Some(cand_a),
        ) {
            roster_b_fb_a.push(fb_a);
        }

        // Branch 3: User takes A now, B is sniped before horizon, user takes best fallback_B.
        let mut roster_a_fb_b = board.team_rosters[user_slot].clone();
        roster_a_fb_b.push(cand_a);
        roster_a_fb_b.extend_from_slice(&wheel_picks);
        if let Some(fb_b) = pick_user_truth_player(
            &mask,
            &roster_a_fb_b,
            compiled,
            &league.roster_slots,
            waiver_ppg,
            lambda_bpa,
            Some(cand_b),
        ) {
            roster_a_fb_b.push(fb_b);
        }

        let eval_cfg = SeasonEvalConfig {
            num_weeks: league.num_weeks,
            week_weights: &league.week_weights,
            roster_slots: league.roster_slots,
            waiver_ppg,
            lambda_bpa,
            handcuff_mode: sim_config.handcuff_mode,
            season_draws: 1,
            seed: injury_seed,
            rollout_idx: d,
        };

        let r_ab = lineup::evaluate_roster_season(&roster_ab, &season_arrays, &eval_cfg);
        let r_b_fb_a = lineup::evaluate_roster_season(&roster_b_fb_a, &season_arrays, &eval_cfg);
        let r_a_fb_b = lineup::evaluate_roster_season(&roster_a_fb_b, &season_arrays, &eval_cfg);

        sum_v_ab += r_ab.expected_lineup_pts as f64;
        sum_v_b_fb_a += r_b_fb_a.expected_lineup_pts as f64;
        sum_v_a_fb_b += r_a_fb_b.expected_lineup_pts as f64;
    }

    let inv = 1.0 / (PAIRWISE_CRN_DRAWS as f64);
    (
        sanitize_finite((sum_v_ab * inv) as f32),
        sanitize_finite((sum_v_b_fb_a * inv) as f32),
        sanitize_finite((sum_v_a_fb_b * inv) as f32),
    )
}

fn breakdown_diff(a: [f32; 7], b: [f32; 7]) -> PositionalDeltas {
    PositionalBreakdown {
        qb: sanitize_finite(a[0] - b[0]),
        rb: sanitize_finite(a[1] - b[1]),
        wr: sanitize_finite(a[2] - b[2]),
        te: sanitize_finite(a[3] - b[3]),
        flex: sanitize_finite(a[4] - b[4]),
        k: sanitize_finite(a[5] - b[5]),
        dst: sanitize_finite(a[6] - b[6]),
    }
    .to_positional_deltas()
}

fn build_placeholder_summary(player_id: u16, target_slot: &str) -> CandidateRolloutSummary {
    CandidateRolloutSummary {
        player_id,
        expected_lineup_pts: 0.0,
        starting_lineup_pts: 0.0,
        bye_and_depth_delta: 0.0,
        handcuff_ev_delta: 0.0,
        upside_residual: 0.0,
        p10_pts: 0.0,
        p90_pts: 0.0,
        target_slot: target_slot.to_string(),
        pos_breakdown: [0.0; 7],
        survival_mixed: 1.0,
        survival_espn: 1.0,
        survival_consensus: 1.0,
        top_build_path: String::new(),
        likely_next_turn_players: Vec::new(),
    }
}

/// Merge candidate rollout summaries from one or more workers, rank descending by
/// `expected_lineup_pts`, run targeted conditional CRN pairwise Take-Now vs. Wait math
/// on the top 3, and emit a complete finite [`SimEvaluationOutput`] with strictly 3
/// recommendations and 0–2 watchlist entries.
#[allow(clippy::too_many_arguments)]
pub fn finalize_evaluation(
    catalog: &Catalog,
    compiled: &CompiledCatalog,
    league: &LeagueFormat,
    draft_state: &DraftState,
    sim_config: &SimConfig,
    summaries: &[CandidateRolloutSummary],
    seed: u64,
    state_seq: u64,
) -> SimEvaluationOutput {
    let board = reconstruct_board(compiled, league, draft_state);
    let user_slot = (draft_state.user_slot as usize).min(board.num_teams.saturating_sub(1));
    let waiver_ppg = sim_config.waiver_ppg_override.unwrap_or_else(|| {
        lineup::calibrate_waiver_ppg(
            &compiled.pos_id,
            &compiled.base_ppg,
            &compiled.consensus_adp,
            league.num_teams,
            &league.roster_slots,
            &board.prelocked.drafted_mask,
        )
    });

    let (unfilled_strict, unfilled_strict_total) =
        unfilled_strict_slots(&board.team_rosters[user_slot], compiled, &league.roster_slots);
    let rounds_remaining = board
        .total_rounds
        .saturating_sub(board.team_rosters[user_slot].len());
    let must_fill_strict = unfilled_strict_total > 0 && rounds_remaining <= unfilled_strict_total;

    // Deduplicate by player_id and sort descending by expected_lineup_pts.
    let mut ranked: Vec<CandidateRolloutSummary> = Vec::with_capacity(summaries.len().max(3));
    for s in summaries {
        if !ranked.iter().any(|existing| existing.player_id == s.player_id) {
            ranked.push(s.clone());
        }
    }
    if must_fill_strict {
        let strict_only: Vec<CandidateRolloutSummary> = ranked
            .iter()
            .filter(|s| {
                let idx = s.player_id as usize;
                idx < compiled.num_players
                    && (compiled.pos_id[idx] as usize) < NUM_POSITIONS
                    && unfilled_strict[compiled.pos_id[idx] as usize] > 0
            })
            .cloned()
            .collect();
        if !strict_only.is_empty() {
            ranked = strict_only;
        }
    }
    ranked.sort_by(|a, b| {
        sanitize_finite(b.expected_lineup_pts)
            .total_cmp(&sanitize_finite(a.expected_lineup_pts))
            .then_with(|| {
                sanitize_finite(a.survival_mixed).total_cmp(&sanitize_finite(b.survival_mixed))
            })
            .then_with(|| a.player_id.cmp(&b.player_id))
    });

    // Ensure at least 3 candidates exist (pad from remaining available pool or waiver placeholders).
    if ranked.len() < 3 {
        if must_fill_strict {
            for p in board.drafted_mask.iter_available(compiled.num_players) {
                if ranked.len() >= 3 {
                    break;
                }
                let pos = compiled.pos_id[p] as usize;
                if pos >= NUM_POSITIONS || unfilled_strict[pos] == 0 {
                    continue;
                }
                let pid = p as u16;
                if !ranked.iter().any(|s| s.player_id == pid) {
                    let mut pad = build_placeholder_summary(pid, pos_label(compiled.pos_id[p]));
                    pad.expected_lineup_pts = sanitize_finite(compiled.base_ppg[p]);
                    pad.starting_lineup_pts = pad.expected_lineup_pts;
                    pad.p10_pts = pad.expected_lineup_pts;
                    pad.p90_pts = pad.expected_lineup_pts;
                    ranked.push(pad);
                }
            }
        }
        for p in board.drafted_mask.iter_available(compiled.num_players) {
            if ranked.len() >= 3 {
                break;
            }
            let pid = p as u16;
            if !ranked.iter().any(|s| s.player_id == pid) {
                let mut pad = build_placeholder_summary(pid, "BENCH");
                pad.expected_lineup_pts = sanitize_finite(compiled.base_ppg[p]);
                pad.starting_lineup_pts = pad.expected_lineup_pts;
                pad.p10_pts = pad.expected_lineup_pts;
                pad.p90_pts = pad.expected_lineup_pts;
                ranked.push(pad);
            }
        }
        let mut synthetic_id = catalog.players.len() as u16;
        while ranked.len() < 3 {
            ranked.push(build_placeholder_summary(synthetic_id, "BENCH"));
            synthetic_id = synthetic_id.saturating_add(1);
        }
        ranked.sort_by(|a, b| {
            sanitize_finite(b.expected_lineup_pts)
                .total_cmp(&sanitize_finite(a.expected_lineup_pts))
                .then_with(|| a.player_id.cmp(&b.player_id))
        });
    }

    // Build strictly 3 RecommendationCards with pairwise (#1 vs #2, #2 vs #1, #3 vs #1),
    // selecting a complementary pairwise partner when #1 and #2 are same-position substitutes
    // so Take-Now vs. Wait algebra does not collapse to false wait-dominant.
    let is_same_pos_substitute = |cand_a: u16, cand_b: u16| -> bool {
        let a_idx = cand_a as usize;
        let b_idx = cand_b as usize;
        if a_idx >= compiled.num_players || b_idx >= compiled.num_players {
            return false;
        }
        if compiled.pos_id[a_idx] != compiled.pos_id[b_idx] {
            return false;
        }
        let mut roster_with_a = board.team_rosters[user_slot].clone();
        roster_with_a.push(cand_a);
        determine_target_slot(cand_b, &roster_with_a, compiled, &league.roster_slots, waiver_ppg)
            == "BENCH"
    };

    let mut recommendations = Vec::with_capacity(3);
    for rank_idx in 0..3 {
        let comp_idx = if rank_idx == 0 { 1 } else { 0 };
        let a = &ranked[rank_idx];
        let b = &ranked[comp_idx];

        let gamble = if board.turn_info.horizon_user_pick_no.is_none() {
            // Final user pick of the draft: no future turn exists, so lock-now.
            let mc_a = sanitize_finite((a.expected_lineup_pts - b.expected_lineup_pts).max(0.0));
            let mc_b = sanitize_finite((b.expected_lineup_pts - a.expected_lineup_pts).max(0.0));
            value_reach::PairwiseGambleMetrics {
                miss_cost_a: mc_a,
                miss_cost_b: mc_b,
                wait_loss_pts: mc_a,
                reach_cost_pts: 0.0,
                break_even_survival_pct: Some(100),
                break_even_label: "lock-now".to_string(),
            }
        } else {
            let partner = if is_same_pos_substitute(a.player_id, b.player_id) {
                ranked
                    .iter()
                    .enumerate()
                    .find(|&(idx, cand)| {
                        idx != rank_idx && !is_same_pos_substitute(a.player_id, cand.player_id)
                    })
                    .map(|(_, cand)| cand)
                    .unwrap_or(b)
            } else {
                b
            };

            let (v_ab, v_b_fb_a, v_a_fb_b) = evaluate_pairwise_conditional_crn(
                a.player_id,
                partner.player_id,
                &board,
                user_slot,
                compiled,
                league,
                sim_config,
                waiver_ppg,
                seed,
            );

            value_reach::compute_pairwise_gamble(
                v_ab,
                v_b_fb_a,
                v_a_fb_b,
                a.survival_mixed,
                partner.survival_mixed,
            )
        };

        let delta_vs_comparison =
            sanitize_finite(a.expected_lineup_pts - b.expected_lineup_pts);
        let pos_deltas = breakdown_diff(a.pos_breakdown, b.pos_breakdown);

        let (name, team, pos_id, bye_week, board_delta_spots, pick_reach_spots) =
            if let Some(p) = catalog.players.get(a.player_id as usize) {
                let idx = a.player_id as usize;
                let host_r = board
                    .host_ranks
                    .get(idx)
                    .copied()
                    .unwrap_or(p.consensus_adp)
                    .round() as i32;
                let truth_r = compiled.truth_ranks.get(idx).copied().unwrap_or(1) as i32;
                let pick_reach = (board.turn_info.current_pick_no as i32) - host_r;
                (
                    p.name.clone(),
                    p.team.clone(),
                    p.pos_id,
                    p.bye_week,
                    host_r - truth_r,
                    pick_reach,
                )
            } else {
                (
                    format!("Waiver Replacement #{}", rank_idx + 1),
                    "FA".to_string(),
                    POS_WR,
                    0,
                    0,
                    0,
                )
            };

        let reach_tag = value_reach::classify_reach_tag(
            pick_reach_spots,
            a.survival_mixed,
            gamble.break_even_survival_pct,
            gamble.wait_loss_pts,
            gamble.reach_cost_pts,
            delta_vs_comparison,
        );

        let reason_line = value_reach::build_reason_line(
            reach_tag,
            &a.target_slot,
            a.survival_mixed,
            pick_reach_spots,
            gamble.break_even_survival_pct,
            &gamble.break_even_label,
            delta_vs_comparison,
        );

        recommendations.push(RecommendationCard {
            rank: (rank_idx + 1) as u8,
            player_id: a.player_id,
            name,
            team,
            pos_id,
            bye_week,
            expected_lineup_pts: sanitize_finite(a.expected_lineup_pts),
            delta_vs_comparison,
            starting_lineup_pts: sanitize_finite(a.starting_lineup_pts),
            bye_and_depth_delta: sanitize_finite(a.bye_and_depth_delta),
            handcuff_ev_delta: sanitize_finite(a.handcuff_ev_delta),
            upside_residual: sanitize_finite(a.upside_residual),
            p10_pts: sanitize_finite(a.p10_pts),
            p90_pts: sanitize_finite(a.p90_pts),
            target_slot: a.target_slot.clone(),
            pos_deltas,
            top_build_path: a.top_build_path.clone(),
            likely_next_turn_players: a.likely_next_turn_players.clone(),
            survival_mixed: sanitize_finite(a.survival_mixed).clamp(0.0, 1.0),
            survival_espn: sanitize_finite(a.survival_espn).clamp(0.0, 1.0),
            survival_consensus: sanitize_finite(a.survival_consensus).clamp(0.0, 1.0),
            miss_cost_a: sanitize_finite(gamble.miss_cost_a),
            miss_cost_b: sanitize_finite(gamble.miss_cost_b),
            wait_loss_pts: sanitize_finite(gamble.wait_loss_pts),
            reach_cost_pts: sanitize_finite(gamble.reach_cost_pts),
            break_even_survival_pct: gamble.break_even_survival_pct,
            break_even_label: gamble.break_even_label,
            board_delta_spots,
            reach_tag,
            reason_line,
        });
    }

    // Build next_turn_watchlist: 1-2 players outside top 3 with survival_mixed >= 0.60,
    // excluding BENCH players at saturated 1-slot positions (when rounds_remaining > 2)
    // and flat-curve 1-slot non-flex positions (when rounds_remaining > 4),
    // anchored to a strict <= 2.0 PPG EV window below #3 plus a bounded tie-break market bonus.
    let mut best_avail_ppg = [0.0f32; NUM_POSITIONS];
    for p in board.drafted_mask.iter_available(compiled.num_players) {
        let pos = compiled.pos_id[p] as usize;
        if pos < NUM_POSITIONS {
            let ppg = compiled.base_ppg[p].max(0.0);
            if ppg > best_avail_ppg[pos] {
                best_avail_ppg[pos] = ppg;
            }
        }
    }
    let top3_ev_floor = recommendations
        .last()
        .map(|c| c.expected_lineup_pts)
        .unwrap_or(0.0);
    let mut watchlist_candidates: Vec<(WatchlistEntry, f32, f32)> = Vec::new();
    for s in ranked.iter().skip(3) {
        if s.survival_mixed < 0.60 {
            continue;
        }
        if let Some(p) = catalog.players.get(s.player_id as usize) {
            let strict_slots = match p.pos_id {
                POS_QB => league.roster_slots.qb,
                POS_RB => league.roster_slots.rb,
                POS_WR => league.roster_slots.wr,
                POS_TE => league.roster_slots.te,
                POS_K => league.roster_slots.k,
                POS_DST => league.roster_slots.dst,
                _ => 0,
            };
            let flex_elig = match p.pos_id {
                POS_RB | POS_WR | POS_TE => league.roster_slots.flex + league.roster_slots.superflex,
                POS_QB => league.roster_slots.superflex,
                _ => 0,
            };
            if s.target_slot == "BENCH" && strict_slots <= 1 && rounds_remaining > 2 {
                continue;
            }
            let pos_idx = p.pos_id as usize;
            if strict_slots == 1
                && flex_elig == 0
                && rounds_remaining > 4
                && pos_idx < NUM_POSITIONS
                && (best_avail_ppg[pos_idx] - waiver_ppg[pos_idx]) < 1.5
            {
                continue;
            }
            let ev = sanitize_finite(s.expected_lineup_pts);
            if (top3_ev_floor - ev) > 2.0 {
                continue;
            }
            let idx = s.player_id as usize;
            let host_r = board
                .host_ranks
                .get(idx)
                .copied()
                .unwrap_or(p.consensus_adp)
                .round() as i32;
            let truth_r = compiled.truth_ranks.get(idx).copied().unwrap_or(1) as i32;
            let board_delta_spots = host_r - truth_r;
            let surv_pct =
                (sanitize_finite(s.survival_mixed).clamp(0.0, 1.0) * 100.0).round() as i32;
            let value_bonus = ((board_delta_spots.clamp(-10, 25) as f32) * 0.015).min(0.35);
            let watchlist_score = ev + value_bonus;
            watchlist_candidates.push((
                WatchlistEntry {
                    player_id: s.player_id,
                    name: p.name.clone(),
                    team: p.team.clone(),
                    pos_id: p.pos_id,
                    bye_week: p.bye_week,
                    survival_mixed_pct: surv_pct,
                    board_delta_spots,
                },
                ev,
                watchlist_score,
            ));
        }
    }
    watchlist_candidates.sort_by(|a, b| {
        b.2.total_cmp(&a.2)
            .then_with(|| b.1.total_cmp(&a.1))
            .then_with(|| a.0.player_id.cmp(&b.0.player_id))
    });
    let next_turn_watchlist: Vec<WatchlistEntry> = watchlist_candidates
        .into_iter()
        .take(2)
        .map(|(entry, _, _)| entry)
        .collect();

    let mut clean_waiver = [0.0f32; NUM_POSITIONS];
    for i in 0..NUM_POSITIONS {
        clean_waiver[i] = sanitize_finite(waiver_ppg[i]).max(1e-3);
    }

    SimEvaluationOutput {
        state_seq,
        current_pick_no: board.turn_info.current_pick_no,
        current_round: board.turn_info.current_round,
        on_the_clock: board.turn_info.on_the_clock,
        next_user_pick_no: board.turn_info.next_user_pick_no,
        picks_until_user: board.turn_info.picks_until_user,
        calibrated_waiver_ppg: clean_waiver,
        recommendations,
        next_turn_watchlist,
    }
}

/// Convenience end-to-end wrapper: compile catalog, prune root candidates, run CRN
/// rollouts, and finalize strictly 3 ranked recommendations + watchlist.
pub fn evaluate_draft_state(
    catalog: &Catalog,
    league: &LeagueFormat,
    draft_state: &DraftState,
    sim_config: &SimConfig,
    seed: u64,
    state_seq: u64,
) -> SimEvaluationOutput {
    let compiled = CompiledCatalog::compile(catalog, league);
    let limit = (sim_config.root_candidate_limit as usize).max(3);
    let root_ids = prune_root_candidates(&compiled, league, draft_state, limit);
    let summaries = evaluate_candidates_subset(
        catalog,
        &compiled,
        league,
        draft_state,
        sim_config,
        &root_ids,
        seed,
    );
    finalize_evaluation(
        catalog,
        &compiled,
        league,
        draft_state,
        sim_config,
        &summaries,
        seed,
        state_seq,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{DraftPickRecord, HandcuffMode};

    const SAMPLE_CATALOG_JSON: &str = include_str!("../../../data/sample-catalog.json");
    const ESPN_LEAGUE_JSON: &str = include_str!("../../../data/leagues/espn-12tm-ppr-1k.json");

    fn load_fixtures() -> (Catalog, LeagueFormat, CompiledCatalog) {
        let catalog: Catalog = serde_json::from_str(SAMPLE_CATALOG_JSON)
            .expect("valid sample-catalog.json");
        let league: LeagueFormat = serde_json::from_str(ESPN_LEAGUE_JSON)
            .expect("valid espn-12tm-ppr-1k.json");
        let compiled = CompiledCatalog::compile(&catalog, &league);
        (catalog, league, compiled)
    }

    fn default_test_sim_config(num_rollouts: u32, seat_weights: Vec<f32>) -> SimConfig {
        SimConfig {
            num_rollouts,
            season_draws_per_rollout: 2,
            root_candidate_limit: 12,
            lambda_bpa: 0.15,
            handcuff_mode: HandcuffMode::Neutral,
            seat_espn_weights: seat_weights,
            waiver_ppg_override: None,
        }
    }

    fn assert_output_all_finite(out: &SimEvaluationOutput) {
        for w in out.calibrated_waiver_ppg {
            assert!(w.is_finite() && w > 0.0, "invalid waiver_ppg: {w}");
        }
        assert_eq!(out.recommendations.len(), 3);
        for rec in &out.recommendations {
            assert!(rec.expected_lineup_pts.is_finite());
            assert!(rec.delta_vs_comparison.is_finite());
            assert!(rec.starting_lineup_pts.is_finite());
            assert!(rec.bye_and_depth_delta.is_finite());
            assert!(rec.handcuff_ev_delta.is_finite());
            assert!(rec.upside_residual.is_finite());
            assert!(rec.p10_pts.is_finite());
            assert!(rec.p90_pts.is_finite());
            assert!(rec.pos_deltas.qb.is_finite());
            assert!(rec.pos_deltas.rb.is_finite());
            assert!(rec.pos_deltas.wr.is_finite());
            assert!(rec.pos_deltas.te.is_finite());
            assert!(rec.pos_deltas.flex.is_finite());
            assert!(rec.pos_deltas.k.is_finite());
            assert!(rec.pos_deltas.dst.is_finite());
            assert!(rec.survival_mixed.is_finite() && (0.0..=1.0).contains(&rec.survival_mixed));
            assert!(rec.survival_espn.is_finite() && (0.0..=1.0).contains(&rec.survival_espn));
            assert!(
                rec.survival_consensus.is_finite()
                    && (0.0..=1.0).contains(&rec.survival_consensus)
            );
            assert!(rec.miss_cost_a.is_finite() && rec.miss_cost_a >= 0.0);
            assert!(rec.miss_cost_b.is_finite() && rec.miss_cost_b >= 0.0);
            assert!(rec.wait_loss_pts.is_finite() && rec.wait_loss_pts >= 0.0);
            assert!(rec.reach_cost_pts.is_finite() && rec.reach_cost_pts >= 0.0);
            if let Some(be) = rec.break_even_survival_pct {
                assert!((0..=100).contains(&be));
            }
        }
        // Strictly descending by expected_lineup_pts
        assert!(
            out.recommendations[0].expected_lineup_pts
                >= out.recommendations[1].expected_lineup_pts
        );
        assert!(
            out.recommendations[1].expected_lineup_pts
                >= out.recommendations[2].expected_lineup_pts
        );
    }

    #[test]
    fn crn_partition_determinism_and_strict_top_three_output() {
        let (catalog, league, compiled) = load_fixtures();
        let draft_state = DraftState {
            draft_id: "test-crn-det".to_string(),
            user_slot: league.default_user_slot,
            picks: vec![],
            host_board_order: vec![],
        };
        let sim_config = default_test_sim_config(24, vec![0.50; league.num_teams as usize]);
        let seed = 0xDEAD_BEEF_1234_5678;

        let pruned = prune_root_candidates(&compiled, &league, &draft_state, 6);
        assert!(pruned.len() >= 4, "expected >= 4 pruned candidates");
        let subset_all = &pruned[..4];

        // Single-batch evaluation of [c0, c1, c2, c3]
        let combined = evaluate_candidates_subset(
            &catalog,
            &compiled,
            &league,
            &draft_state,
            &sim_config,
            subset_all,
            seed,
        );

        // Partitioned evaluation: [c0, c1] + [c2, c3] with identical seed
        let part_a = evaluate_candidates_subset(
            &catalog,
            &compiled,
            &league,
            &draft_state,
            &sim_config,
            &subset_all[..2],
            seed,
        );
        let part_b = evaluate_candidates_subset(
            &catalog,
            &compiled,
            &league,
            &draft_state,
            &sim_config,
            &subset_all[2..],
            seed,
        );
        let mut merged = part_a;
        merged.extend(part_b);

        assert_eq!(combined.len(), merged.len());
        for (a, b) in combined.iter().zip(merged.iter()) {
            assert_eq!(a.player_id, b.player_id);
            assert!(
                (a.expected_lineup_pts - b.expected_lineup_pts).abs() < 1e-5,
                "expected_lineup_pts mismatch for {}: {} vs {}",
                a.player_id,
                a.expected_lineup_pts,
                b.expected_lineup_pts
            );
            assert!(
                (a.survival_mixed - b.survival_mixed).abs() < 1e-5,
                "survival_mixed mismatch for {}: {} vs {}",
                a.player_id,
                a.survival_mixed,
                b.survival_mixed
            );
            assert!(
                (a.survival_espn - b.survival_espn).abs() < 1e-5,
                "survival_espn mismatch"
            );
            assert!(
                (a.survival_consensus - b.survival_consensus).abs() < 1e-5,
                "survival_consensus mismatch"
            );
            assert_eq!(a.top_build_path, b.top_build_path);
            assert_eq!(a.likely_next_turn_players, b.likely_next_turn_players);
        }

        let out_combined = finalize_evaluation(
            &catalog,
            &compiled,
            &league,
            &draft_state,
            &sim_config,
            &combined,
            seed,
            7,
        );
        let out_merged = finalize_evaluation(
            &catalog,
            &compiled,
            &league,
            &draft_state,
            &sim_config,
            &merged,
            seed,
            7,
        );

        assert_output_all_finite(&out_combined);
        assert_output_all_finite(&out_merged);
        assert_eq!(out_combined.state_seq, 7);
        for (ra, rb) in out_combined
            .recommendations
            .iter()
            .zip(out_merged.recommendations.iter())
        {
            assert_eq!(ra.player_id, rb.player_id);
            assert!((ra.expected_lineup_pts - rb.expected_lineup_pts).abs() < 1e-5);
            assert_eq!(ra.break_even_survival_pct, rb.break_even_survival_pct);
            assert_eq!(ra.reach_tag, rb.reach_tag);
        }
    }

    #[test]
    fn room_sharpness_flip_shifts_survival_mixed_between_espn_and_consensus() {
        let (catalog, league, compiled) = load_fixtures();
        let prelocked = snake::prelock_keepers(&league, compiled.num_players);

        // Pick an available high-ADP player (e.g. top ~10 consensus ADP, not a keeper)
        // and construct a host_board_order that buries that player deep (~rank 60)
        // while keeping other players near the top.
        let mut avail_by_adp: Vec<u16> = prelocked
            .drafted_mask
            .iter_available(compiled.num_players)
            .map(|p| p as u16)
            .collect();
        avail_by_adp.sort_by(|&a, &b| {
            compiled.consensus_adp[a as usize]
                .total_cmp(&compiled.consensus_adp[b as usize])
        });

        // Target sleeper: consensus ADP ~6-10 (would be drafted before user's Round 2 turn in sharp rooms)
        let target_pid = avail_by_adp[6];

        // Build host_board_order placing 55 other players ahead of `target_pid`.
        let mut host_board_order: Vec<u16> = avail_by_adp
            .iter()
            .copied()
            .filter(|&pid| pid != target_pid)
            .take(55)
            .collect();
        host_board_order.push(target_pid);

        // User is on the clock at Pick 1.01 (slot 0), next turn is 2.12 (pick 24, 22 opp picks).
        let draft_state = DraftState {
            draft_id: "test-sharpness".to_string(),
            user_slot: 0,
            picks: vec![],
            host_board_order,
        };

        let seed = 424242;
        let cfg_espn = default_test_sim_config(48, vec![1.0; league.num_teams as usize]);
        let cfg_sharp = default_test_sim_config(48, vec![0.0; league.num_teams as usize]);

        let res_espn = evaluate_candidates_subset(
            &catalog,
            &compiled,
            &league,
            &draft_state,
            &cfg_espn,
            &[target_pid],
            seed,
        );
        let res_sharp = evaluate_candidates_subset(
            &catalog,
            &compiled,
            &league,
            &draft_state,
            &cfg_sharp,
            &[target_pid],
            seed,
        );

        let s_espn = &res_espn[0];
        let s_sharp = &res_sharp[0];

        // Because target_pid is buried at host rank 56 but consensus ADP ~7:
        // - ESPN room (w_host=1.0) lets target_pid survive to 2.12 at a much higher rate
        //   than a Sharp/Consensus room (w_host=0.0).
        assert!(
            s_espn.survival_espn > s_espn.survival_consensus + 0.30,
            "expected survival_espn ({}) >> survival_consensus ({})",
            s_espn.survival_espn,
            s_espn.survival_consensus
        );
        assert!(
            s_espn.survival_mixed > s_sharp.survival_mixed + 0.30,
            "expected survival_mixed under ESPN weights ({}) >> under sharp weights ({})",
            s_espn.survival_mixed,
            s_sharp.survival_mixed
        );
        // Under w_host = 1.0, survival_mixed should track survival_espn closely (high);
        // under w_host = 0.0, survival_mixed should track survival_consensus closely (low).
        assert!(
            s_espn.survival_mixed >= 0.70,
            "expected high survival_mixed under ESPN weights, got {}",
            s_espn.survival_mixed
        );
        assert!(
            s_sharp.survival_mixed <= 0.30,
            "expected low survival_mixed under sharp weights, got {}",
            s_sharp.survival_mixed
        );
    }

    #[test]
    fn evaluate_draft_state_handles_wheel_turn_and_end_of_draft_padding() {
        let (catalog, league, compiled) = load_fixtures();
        let prelocked = snake::prelock_keepers(&league, compiled.num_players);

        // 1. Wheel turn test: 11 picks made => Pick #12 (1.12, slot 11) is on the clock.
        //    Next pick is 2.01 (0 opp picks), so horizon advances to 3.12 (pick #36).
        let mut avail = prelocked
            .drafted_mask
            .iter_available(compiled.num_players)
            .map(|p| p as u16);
        let mut picks = Vec::new();
        for i in 0..11 {
            let (r0, slot) = snake::slot_for_pick(i, league.num_teams as usize, true, false);
            picks.push(DraftPickRecord {
                pick_no: (i + 1) as u16,
                round: (r0 + 1) as u8,
                team_slot: slot as u8,
                player_id: avail.next(),
                is_keeper: false,
            });
        }
        let wheel_state = DraftState {
            draft_id: "test-wheel".to_string(),
            user_slot: 11,
            picks,
            host_board_order: vec![],
        };
        let sim_config = default_test_sim_config(16, vec![0.5; league.num_teams as usize]);
        let out = evaluate_draft_state(&catalog, &league, &wheel_state, &sim_config, 999, 1);

        assert_output_all_finite(&out);
        assert!(out.on_the_clock);
        assert_eq!(out.current_pick_no, 12);
        assert_eq!(out.next_user_pick_no, Some(13));
        assert_eq!(out.picks_until_user, 0);
        // Because horizon advanced to 3.12 (22 opp picks), top candidates must NOT all have 100% survival.
        assert!(
            out.recommendations[0].survival_mixed < 0.99,
            "wheel turn should evaluate survival at 3.12, not 2.01"
        );

        // 2. End-of-draft edge case: finalize_evaluation with empty summaries still emits 3 finite cards.
        let empty_out = finalize_evaluation(
            &catalog,
            &compiled,
            &league,
            &wheel_state,
            &sim_config,
            &[],
            999,
            2,
        );
        assert_output_all_finite(&empty_out);
    }

    /// Helper to simulate a full draft using `evaluate_draft_state` for the user's picks
    /// and `opponent::pick_opponent_player` for all opponent picks.
    fn simulate_full_draft_and_verify(
        catalog: &Catalog,
        league: &LeagueFormat,
        user_slot: u8,
        seed: u64,
        label: &str,
    ) {
        let compiled = CompiledCatalog::compile(catalog, league);
        let num_teams = league.num_teams as usize;
        let total_rounds = league.roster_slots.total_rounds();
        let total_picks = num_teams * total_rounds;
        let is_snake = snake::is_snake_draft(&league.draft_type);

        let prelocked = snake::prelock_keepers(league, compiled.num_players);
        let mut mask = prelocked.drafted_mask;
        let mut team_pos_counts = vec![[0u8; NUM_POSITIONS]; num_teams];
        for (slot, roster) in prelocked.team_rosters.iter().enumerate() {
            for &pid in roster {
                let pos = compiled.pos_id[pid as usize] as usize;
                if pos < NUM_POSITIONS {
                    team_pos_counts[slot][pos] += 1;
                }
            }
        }
        let host_ranks = compiled.host_ranks(&[]);
        let sim_config = default_test_sim_config(20, vec![0.50; num_teams]);

        let mut picks: Vec<DraftPickRecord> = Vec::with_capacity(total_picks);
        let mut user_picks_by_round: Vec<(u8, u8, String)> = Vec::new();
        for &pid in &prelocked.team_rosters[user_slot as usize] {
            let p = &catalog.players[pid as usize];
            user_picks_by_round.push((0, p.pos_id, p.name.clone()));
        }

        for pick_idx in 0..total_picks {
            if prelocked.keeper_pick_map[pick_idx].is_some() {
                continue;
            }
            let (round_0, slot) =
                snake::slot_for_pick(pick_idx, num_teams, is_snake, league.third_round_reversal);
            let round_1 = (round_0 + 1) as u8;

            let chosen = if slot == user_slot as usize {
                let draft_state = DraftState {
                    draft_id: format!("full-sim-{label}"),
                    user_slot,
                    picks: picks.clone(),
                    host_board_order: vec![],
                };
                let out = evaluate_draft_state(
                    catalog,
                    league,
                    &draft_state,
                    &sim_config,
                    seed.wrapping_add(pick_idx as u64),
                    (pick_idx + 1) as u64,
                );
                assert_output_all_finite(&out);
                assert!(out.on_the_clock, "{label} R{round_1}: expected user on the clock");
                let top_pid = out.recommendations[0].player_id;
                let p = &catalog.players[top_pid as usize];
                user_picks_by_round.push((round_1, p.pos_id, p.name.clone()));
                top_pid
            } else {
                let mut rng = Rng::from_crn_key(seed, 0, STREAM_OPP_MIXED, pick_idx as u64);
                opponent::pick_opponent_player_for_league(
                    &mask,
                    &compiled,
                    &host_ranks,
                    0.50,
                    &team_pos_counts[slot],
                    &league.roster_slots,
                    round_0,
                    total_rounds,
                    num_teams,
                    &mut rng,
                )
                .expect("opponent should always find an available player")
            };

            let pid_usize = chosen as usize;
            assert!(
                !mask.contains(pid_usize),
                "{label} R{round_1}: duplicate player {chosen} drafted"
            );
            mask.insert(pid_usize);
            let pos = compiled.pos_id[pid_usize] as usize;
            if pos < NUM_POSITIONS {
                team_pos_counts[slot][pos] += 1;
            }
            picks.push(DraftPickRecord {
                pick_no: (pick_idx + 1) as u16,
                round: round_1,
                team_slot: slot as u8,
                player_id: Some(chosen),
                is_keeper: false,
            });
        }

        let user_counts = team_pos_counts[user_slot as usize];
        let slots = &league.roster_slots;
        let strict_req: [u8; NUM_POSITIONS] =
            [slots.qb, slots.rb, slots.wr, slots.te, slots.k, slots.dst];

        // 1. 100% of strict starting slots must be filled by Round 16 for user AND all opponents.
        for (slot_idx, counts) in team_pos_counts.iter().enumerate() {
            for pos in 0..NUM_POSITIONS {
                assert!(
                    counts[pos] >= strict_req[pos],
                    "{label} team {slot_idx}: strict slot {} unfilled (got {}, need {}); user picks: {:?}",
                    pos_label(pos as u8),
                    counts[pos],
                    strict_req[pos],
                    user_picks_by_round
                );
            }
        }

        // 2. K and DST must NOT be drafted before Round 11.
        for &(round, pos_id, ref name) in &user_picks_by_round {
            if round > 0 && (pos_id == POS_K || pos_id == POS_DST) {
                assert!(
                    round >= 11,
                    "{label}: drafted {} ({}) too early in Round {}; picks: {:?}",
                    pos_label(pos_id),
                    name,
                    round,
                    user_picks_by_round
                );
            }
        }

        // 3. Every multi-starter position (strict_req >= 2) must have >= 1 bench player
        //    (e.g. >= 3 RBs AND >= 3 WRs on a 2RB/2WR/1FLEX roster).
        for pos in 0..NUM_POSITIONS {
            if strict_req[pos] >= 2 {
                assert!(
                    user_counts[pos] >= strict_req[pos] + 1,
                    "{label}: multi-starter position {} has 0 bench cover (got {}, strict {}); picks: {:?}",
                    pos_label(pos as u8),
                    user_counts[pos],
                    strict_req[pos],
                    user_picks_by_round
                );
            }
        }

        // 4. Zero hoarding on 1-slot positions: <= 2 QBs in 1QB, <= 2 TEs in 1TE, == 1 K/DST.
        if slots.qb == 1 && slots.superflex == 0 {
            assert!(
                user_counts[POS_QB as usize] <= 2,
                "{label}: hoarded {} QBs in 1QB; picks: {:?}",
                user_counts[POS_QB as usize],
                user_picks_by_round
            );
        }
        if slots.te == 1 {
            assert!(
                user_counts[POS_TE as usize] <= 2,
                "{label}: hoarded {} TEs in 1TE; picks: {:?}",
                user_counts[POS_TE as usize],
                user_picks_by_round
            );
        }
        assert!(
            user_counts[POS_K as usize] <= slots.k && user_counts[POS_DST as usize] <= slots.dst,
            "{label}: drafted extra K/DST (K={}, DST={}); picks: {:?}",
            user_counts[POS_K as usize],
            user_counts[POS_DST as usize],
            user_picks_by_round
        );
    }

    #[test]
    fn full_16_round_draft_completes_all_strict_slots_and_balanced_bench() {
        let (catalog, league_12tm, _) = load_fixtures();

        // 1. 12-team PPR (with 1 keeper) from default user slot
        simulate_full_draft_and_verify(
            &catalog,
            &league_12tm,
            league_12tm.default_user_slot,
            0x2026_1212,
            "12tm-ppr-1k",
        );

        // 2. 8-team PPR (no keepers, standard 16-round roster)
        let mut league_8tm = league_12tm.clone();
        league_8tm.league_id = "test-8tm-ppr".to_string();
        league_8tm.name = "Test 8-Team PPR".to_string();
        league_8tm.num_teams = 8;
        league_8tm.default_user_slot = 3;
        league_8tm.keepers.clear();

        simulate_full_draft_and_verify(
            &catalog,
            &league_8tm,
            league_8tm.default_user_slot,
            0x2026_0808,
            "8tm-ppr",
        );
    }

    #[test]
    fn final_pick_emits_lock_now_and_watchlist_enforces_ev_floor_and_bench_filter() {
        let (catalog, league, compiled) = load_fixtures();
        let prelocked = snake::prelock_keepers(&league, compiled.num_players);
        let num_teams = league.num_teams as usize;
        let total_rounds = league.roster_slots.total_rounds();
        let total_picks = num_teams * total_rounds;
        let user_slot = league.default_user_slot;

        // 1. Final pick (Round 16): fill all picks before user's Round 16 pick so horizon == None.
        let final_user_pick_idx =
            snake::pick_for_slot_in_round(total_rounds - 1, user_slot as usize, num_teams, true, false);
        let mut avail = prelocked
            .drafted_mask
            .iter_available(compiled.num_players)
            .map(|p| p as u16);
        let mut picks = Vec::new();
        for idx in 0..final_user_pick_idx {
            if prelocked.keeper_pick_map[idx].is_some() {
                continue;
            }
            let (r0, slot) = snake::slot_for_pick(idx, num_teams, true, false);
            picks.push(DraftPickRecord {
                pick_no: (idx + 1) as u16,
                round: (r0 + 1) as u8,
                team_slot: slot as u8,
                player_id: avail.next(),
                is_keeper: false,
            });
        }
        assert!(final_user_pick_idx < total_picks);
        let final_state = DraftState {
            draft_id: "test-final-pick".to_string(),
            user_slot,
            picks,
            host_board_order: vec![],
        };
        let sim_config = default_test_sim_config(8, vec![0.5; num_teams]);
        let out_final = evaluate_draft_state(&catalog, &league, &final_state, &sim_config, 77, 1);
        assert_output_all_finite(&out_final);
        assert_eq!(out_final.recommendations[0].break_even_survival_pct, Some(100));
        assert_eq!(out_final.recommendations[0].break_even_label, "lock-now");

        // 2. Watchlist filter: exclude BENCH players at 1-slot positions (QB/TE/K/DST)
        //    and enforce strict <= 2.0 PPG EV floor below #3.
        let r1_state = DraftState {
            draft_id: "test-watchlist".to_string(),
            user_slot: 0,
            picks: vec![],
            host_board_order: vec![],
        };
        // Find a QB (1-slot) and a WR (2-slot) in catalog
        let qb_id = catalog.players.iter().find(|p| p.pos_id == POS_QB).unwrap().id;
        let wr_ids: Vec<u16> = catalog
            .players
            .iter()
            .filter(|p| p.pos_id == POS_WR)
            .take(5)
            .map(|p| p.id)
            .collect();

        let mk_sum = |pid: u16, ev: f32, surv: f32, slot: &str| CandidateRolloutSummary {
            player_id: pid,
            expected_lineup_pts: ev,
            starting_lineup_pts: ev,
            bye_and_depth_delta: 0.0,
            handcuff_ev_delta: 0.0,
            upside_residual: 0.0,
            p10_pts: ev,
            p90_pts: ev,
            target_slot: slot.to_string(),
            pos_breakdown: [0.0; 7],
            survival_mixed: surv,
            survival_espn: surv,
            survival_consensus: surv,
            top_build_path: String::new(),
            likely_next_turn_players: vec![],
        };
        let summaries = vec![
            mk_sum(wr_ids[0], 130.0, 0.20, "WR"),
            mk_sum(wr_ids[1], 129.0, 0.25, "WR"),
            mk_sum(wr_ids[2], 128.0, 0.30, "WR"),
            // Outside top 3: QB BENCH (must be excluded despite high EV & survival)
            mk_sum(qb_id, 127.8, 0.90, "BENCH"),
            // Outside top 3: WR junk > 2.0 PPG below #3 (must be excluded, no unbounded fallback)
            mk_sum(wr_ids[3], 124.0, 0.95, "BENCH"),
        ];
        let out_wl = finalize_evaluation(
            &catalog,
            &compiled,
            &league,
            &r1_state,
            &sim_config,
            &summaries,
            123,
            2,
        );
        assert_output_all_finite(&out_wl);
        assert!(
            out_wl.next_turn_watchlist.is_empty(),
            "expected empty watchlist when only 1-slot BENCH and >2.0 PPG junk exist, got {:?}",
            out_wl.next_turn_watchlist
        );
    }
}
