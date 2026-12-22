//! Exact generalized nested-flex weekly lineup solver, waiver floor self-calibration,
//! coupled handcuff evaluation, and full-season CRN roster scoring (`Phase 1`).
//!
//! # Mathematical Guarantees
//! - Because standard fantasy flex eligibility is strictly nested
//!   (`{RB, WR, TE} ⊂ {QB, RB, WR, TE}`) and waiver floors are monotonic across
//!   nesting levels (`waiver_ppg[pos] <= flex_waiver <= sflex_waiver`), the 3-stage
//!   greedy assignment (`strict slots -> FLEX -> SUPERFLEX`) is mathematically exact
//!   and matches the corresponding Linear Program within floating-point precision (`< 1e-5`).
//! - Zero heap allocations inside [`solve_week_lineup`] for rosters up to [`MAX_ROSTER_STACK`]
//!   players (`64`).
//! - All exported floating-point values are guaranteed finite (never `NaN` or `Infinity`).

use crate::bitset::DraftMask;
use crate::prng::Rng;
use crate::types::{
    HandcuffMode, PositionalDeltas, RosterSlots, NUM_POSITIONS, POS_DST, POS_K, POS_QB, POS_RB,
    POS_TE, POS_WR,
};

/// Default fallback waiver streaming floors prior to self-calibration (`[QB, RB, WR, TE, K, DST]`).
pub const DEFAULT_WAIVER_FLOOR: [f32; NUM_POSITIONS] = [15.0, 8.0, 8.5, 6.5, 7.2, 6.5];

/// Smallest positive floor allowed for any calibrated `waiver_ppg[pos]`.
const MIN_POSITIVE_WAIVER: f32 = 1e-3;

/// Maximum roster size handled purely on the stack inside [`solve_week_lineup`].
const MAX_ROSTER_STACK: usize = 64;

/// Bounded quantile risk preference weight applied for [`HandcuffMode::Insurance`] (`p10`)
/// and [`HandcuffMode::Lottery`] (`p90`).
pub const HANDCUFF_RISK_ALPHA: f32 = 0.15;

/// Stream tag separating injury/availability CRN draws from opponent pick noise.
const CRN_INJURY_STREAM_TAG: u64 = 0x494E_4A55_5259_0001; // "INJURY\0\1"

/// Borrowed Structure-of-Arrays (SoA) view of per-player data required by [`solve_week_lineup`].
#[derive(Debug, Clone, Copy)]
pub struct PlayerLineupArrays<'a> {
    pub pos_id: &'a [u8],
    pub bye_week: &'a [u8],
    pub starter_id: &'a [i16],
    pub base_ppg: &'a [f32],
    pub contingent_ppg: &'a [f32],
}

/// Borrowed SoA view of per-player data required by [`evaluate_roster_season`].
#[derive(Debug, Clone, Copy)]
pub struct PlayerSeasonArrays<'a> {
    pub lineup: PlayerLineupArrays<'a>,
    pub ceiling_ppg: &'a [f32],
    pub injury_prob: &'a [f32],
    pub breakout_prob: &'a [f32],
}

/// Per-slot positional point breakdown for a single week or season average.
///
/// **SUPERFLEX Accounting:** Points scored in `SUPERFLEX` slots are folded into
/// [`PositionalBreakdown::flex`] so that:
/// `qb + rb + wr + te + flex + k + dst == total_pts` always holds and maps 1-to-1
/// onto [`PositionalDeltas`]. The separate [`WeekLineupResult::superflex_pts`] field
/// preserves the standalone `SUPERFLEX` subtotal when needed.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct PositionalBreakdown {
    pub qb: f32,
    pub rb: f32,
    pub wr: f32,
    pub te: f32,
    pub flex: f32,
    pub k: f32,
    pub dst: f32,
}

impl PositionalBreakdown {
    #[inline]
    pub fn add_weighted(&mut self, other: &Self, weight: f32) {
        self.qb += other.qb * weight;
        self.rb += other.rb * weight;
        self.wr += other.wr * weight;
        self.te += other.te * weight;
        self.flex += other.flex * weight;
        self.k += other.k * weight;
        self.dst += other.dst * weight;
    }

    #[inline]
    pub fn scale(&mut self, factor: f32) {
        self.qb = sanitize_finite(self.qb * factor);
        self.rb = sanitize_finite(self.rb * factor);
        self.wr = sanitize_finite(self.wr * factor);
        self.te = sanitize_finite(self.te * factor);
        self.flex = sanitize_finite(self.flex * factor);
        self.k = sanitize_finite(self.k * factor);
        self.dst = sanitize_finite(self.dst * factor);
    }

    #[inline]
    pub fn to_positional_deltas(self) -> PositionalDeltas {
        PositionalDeltas {
            qb: sanitize_finite(self.qb),
            rb: sanitize_finite(self.rb),
            wr: sanitize_finite(self.wr),
            te: sanitize_finite(self.te),
            flex: sanitize_finite(self.flex),
            k: sanitize_finite(self.k),
            dst: sanitize_finite(self.dst),
        }
    }
}

/// Output of [`solve_week_lineup`] for a single fantasy week.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct WeekLineupResult {
    /// Total optimal weekly lineup points across all strict, `FLEX`, and `SUPERFLEX` slots.
    pub total_pts: f32,
    /// Per-slot positional breakdown (`SUPERFLEX` folded into `breakdown.flex`).
    pub breakdown: PositionalBreakdown,
    /// Standalone subtotal scored by `SUPERFLEX` slots (already included in `breakdown.flex`).
    pub superflex_pts: f32,
    /// Count of weekly `FLEX` starts won by `[RB, WR, TE]`.
    pub flex_pos_starts: [u8; 3],
}

/// Configuration for [`evaluate_roster_season`].
#[derive(Debug, Clone, Copy)]
pub struct SeasonEvalConfig<'a> {
    pub num_weeks: u8,
    pub week_weights: &'a [f32],
    pub roster_slots: RosterSlots,
    pub waiver_ppg: [f32; NUM_POSITIONS],
    pub lambda_bpa: f32,
    pub handcuff_mode: HandcuffMode,
    pub season_draws: u8,
    pub seed: u64,
    pub rollout_idx: u32,
}

/// Exact full-season roster evaluation decomposition (in weighted average weekly PPG).
///
/// Without double-counting:
/// - `mean_opt_lineup_pts = starting_lineup_pts + bye_and_depth_delta + handcuff_ev_delta`
/// - `expected_lineup_pts = mean_opt_lineup_pts + upside_residual + handcuff_risk_adj`
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct SeasonEvalResult {
    /// Primary objective `J(R)` (weighted average weekly starting points + upside + risk adj).
    pub expected_lineup_pts: f32,
    /// Weighted average weekly points of the healthy starting lineup padded purely by `waiver_ppg`.
    pub starting_lineup_pts: f32,
    /// Marginal weighted weekly gain from bench base-PPG coverage during byes and injuries.
    pub bye_and_depth_delta: f32,
    /// Marginal weighted weekly gain specifically from coupled `starter_id == OUT -> contingent_ppg` swaps.
    pub handcuff_ev_delta: f32,
    /// `lambda_bpa * sum_{p in bench} breakout_prob[p] * max(0, ceiling_ppg[p] - starter_threshold[pos])`.
    pub upside_residual: f32,
    /// Bounded quantile risk preference (`0.0` Neutral, `+alpha*(p10 - mean)` Insurance, `+alpha*(p90 - mean)` Lottery).
    pub handcuff_risk_adj: f32,
    /// 10th percentile weighted weekly lineup points across CRN season draws.
    pub p10_pts: f32,
    /// 90th percentile weighted weekly lineup points across CRN season draws.
    pub p90_pts: f32,
    /// Expected weighted average weekly per-slot positional breakdown.
    pub pos_breakdown: PositionalBreakdown,
    /// Total weekly `FLEX` starts won by `[RB, WR, TE]` across all evaluated draws and weeks.
    pub flex_pos_starts: [u32; 3],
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

#[inline]
fn sanitize_waiver(w: [f32; NUM_POSITIONS]) -> [f32; NUM_POSITIONS] {
    let mut out = [0.0f32; NUM_POSITIONS];
    let mut i = 0;
    while i < NUM_POSITIONS {
        out[i] = sanitize_non_neg(w[i]);
        i += 1;
    }
    out
}

/// Exact 3-stage nested-flex weekly lineup solver (`strict -> FLEX -> SUPERFLEX`).
///
/// # Arguments
/// - `roster`: Slice of catalog player IDs currently on the team's roster.
/// - `week`: 1-indexed NFL fantasy week (`1..=num_weeks`; pass `0` to ignore bye weeks).
/// - `active`: CRN player availability slice indexed by player ID (`true` = active, `false` = OUT).
/// - `players`: Compiled SoA player arrays (`pos_id`, `bye_week`, `starter_id`, `base_ppg`, `contingent_ppg`).
/// - `slots`: League starting lineup slot counts.
/// - `waiver_ppg`: Calibrated per-position streaming waiver floors (`[QB, RB, WR, TE, K, DST]`).
pub fn solve_week_lineup(
    roster: &[u16],
    week: u8,
    active: &[bool],
    players: &PlayerLineupArrays<'_>,
    slots: &RosterSlots,
    waiver_ppg: [f32; NUM_POSITIONS],
) -> WeekLineupResult {
    solve_week_lineup_impl(roster, week, active, players, slots, waiver_ppg, true, 1.0)
}

/// Internal weekly solver with a flag to toggle coupled handcuff `contingent_ppg` swaps
/// and a roster-level concave scaling factor `ext_cuff_scale` for multiple external handcuffs
/// (used by [`evaluate_roster_season`] to isolate `handcuff_ev_delta` without double-counting).
#[allow(clippy::too_many_arguments)]
fn solve_week_lineup_impl(
    roster: &[u16],
    week: u8,
    active: &[bool],
    players: &PlayerLineupArrays<'_>,
    slots: &RosterSlots,
    waiver_ppg: [f32; NUM_POSITIONS],
    enable_handcuffs: bool,
    ext_cuff_scale: f32,
) -> WeekLineupResult {
    let waiver = sanitize_waiver(waiver_ppg);
    let n_players = players.pos_id.len();

    let mut pos_scores = [[0.0f32; MAX_ROSTER_STACK]; NUM_POSITIONS];
    let mut pos_lens = [0usize; NUM_POSITIONS];

    for &pid in roster {
        let idx = pid as usize;
        if idx >= n_players {
            continue;
        }
        let pos = players.pos_id[idx] as usize;
        if pos >= NUM_POSITIONS {
            continue;
        }
        let len = pos_lens[pos];
        if len >= MAX_ROSTER_STACK {
            continue;
        }

        let is_on_bye = week > 0 && players.bye_week[idx] == week;
        let is_active = active.get(idx).copied().unwrap_or(true);

        let eff = if is_on_bye || !is_active {
            0.0
        } else {
            let base = sanitize_non_neg(players.base_ppg[idx]);
            let sid = players.starter_id[idx];
            if enable_handcuffs
                && sid >= 0
                && !active.get(sid as usize).copied().unwrap_or(true)
            {
                let cont = sanitize_non_neg(players.contingent_ppg[idx]);
                if ext_cuff_scale < 1.0 && !roster.contains(&(sid as u16)) && cont > base {
                    base + ext_cuff_scale * (cont - base)
                } else {
                    cont
                }
            } else {
                base
            }
        };

        pos_scores[pos][len] = eff;
        pos_lens[pos] = len + 1;
    }

    // Sort each position's effective scores descending (insertion sort is fast for small rosters,
    // and Rust's slice sort is zero-allocation).
    for pos in 0..NUM_POSITIONS {
        let len = pos_lens[pos];
        if len > 1 {
            pos_scores[pos][..len].sort_unstable_by(|a, b| b.total_cmp(a));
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
    let mut strict_pts = [0.0f64; NUM_POSITIONS];

    // Stage 1: Strict positional slots (QB, RB, WR, TE, K, DST).
    for pos in 0..NUM_POSITIONS {
        let floor = waiver[pos];
        let len = pos_lens[pos];
        let mut sum = 0.0f64;
        for _ in 0..strict_counts[pos] {
            if used[pos] < len && pos_scores[pos][used[pos]] > floor {
                sum += pos_scores[pos][used[pos]] as f64;
                used[pos] += 1;
            } else {
                sum += floor as f64;
            }
        }
        strict_pts[pos] = sum;
    }

    // Stage 2: FLEX slots ({RB, WR, TE}).
    let flex_waiver = waiver[POS_RB as usize]
        .max(waiver[POS_WR as usize])
        .max(waiver[POS_TE as usize]);
    let flex_waiver_idx = if waiver[POS_WR as usize] >= waiver[POS_RB as usize]
        && waiver[POS_WR as usize] >= waiver[POS_TE as usize]
    {
        1usize
    } else if waiver[POS_RB as usize] >= waiver[POS_TE as usize] {
        0usize
    } else {
        2usize
    };
    let mut flex_pts = 0.0f64;
    let mut flex_pos_starts = [0u8; 3];
    const FLEX_ELIGIBLE: [usize; 3] = [POS_RB as usize, POS_WR as usize, POS_TE as usize];

    for _ in 0..(slots.flex as usize) {
        let mut best_pos = None;
        let mut best_score = flex_waiver;
        for &pos in &FLEX_ELIGIBLE {
            let u = used[pos];
            if u < pos_lens[pos] {
                let s = pos_scores[pos][u];
                if s > best_score {
                    best_score = s;
                    best_pos = Some(pos);
                }
            }
        }
        if let Some(pos) = best_pos {
            flex_pts += best_score as f64;
            used[pos] += 1;
            let flex_idx = match pos as u8 {
                POS_RB => 0,
                POS_WR => 1,
                _ => 2,
            };
            flex_pos_starts[flex_idx] = flex_pos_starts[flex_idx].saturating_add(1);
        } else {
            flex_pts += flex_waiver as f64;
            flex_pos_starts[flex_waiver_idx] = flex_pos_starts[flex_waiver_idx].saturating_add(1);
        }
    }

    // Stage 3: SUPERFLEX slots ({QB, RB, WR, TE}).
    let sflex_waiver = waiver[POS_QB as usize].max(flex_waiver);
    let mut superflex_pts = 0.0f64;
    const SFLEX_ELIGIBLE: [usize; 4] = [
        POS_QB as usize,
        POS_RB as usize,
        POS_WR as usize,
        POS_TE as usize,
    ];

    for _ in 0..(slots.superflex as usize) {
        let mut best_pos = None;
        let mut best_score = sflex_waiver;
        for &pos in &SFLEX_ELIGIBLE {
            let u = used[pos];
            if u < pos_lens[pos] {
                let s = pos_scores[pos][u];
                if s > best_score {
                    best_score = s;
                    best_pos = Some(pos);
                }
            }
        }
        if let Some(pos) = best_pos {
            superflex_pts += best_score as f64;
            used[pos] += 1;
        } else {
            superflex_pts += sflex_waiver as f64;
        }
    }

    let total_pts_f64 = strict_pts[POS_QB as usize]
        + strict_pts[POS_RB as usize]
        + strict_pts[POS_WR as usize]
        + strict_pts[POS_TE as usize]
        + flex_pts
        + superflex_pts
        + strict_pts[POS_K as usize]
        + strict_pts[POS_DST as usize];

    let breakdown = PositionalBreakdown {
        qb: strict_pts[POS_QB as usize] as f32,
        rb: strict_pts[POS_RB as usize] as f32,
        wr: strict_pts[POS_WR as usize] as f32,
        te: strict_pts[POS_TE as usize] as f32,
        flex: (flex_pts + superflex_pts) as f32,
        k: strict_pts[POS_K as usize] as f32,
        dst: strict_pts[POS_DST as usize] as f32,
    };

    WeekLineupResult {
        total_pts: sanitize_finite(total_pts_f64 as f32),
        breakdown,
        superflex_pts: sanitize_finite(superflex_pts as f32),
        flex_pos_starts,
    }
}

/// Self-calibrate positive non-zero streaming waiver floors `waiver_ppg[pos] > 0.0`
/// from the unrostered free-agent pool after a fast deterministic baseline draft.
///
/// The baseline draft respects `locked_mask` (e.g. pre-locked keepers), fills each
/// team's required strict starter slots before completing bench depth by `consensus_adp`
/// (with `base_ppg` tie-breaking), and then computes each position's streaming floor from
/// the top unrostered free agents with a positive fallback floor so `waiver_ppg[pos]` is
/// never zero or non-finite.
pub fn calibrate_waiver_ppg(
    pos_id: &[u8],
    base_ppg: &[f32],
    consensus_adp: &[f32],
    num_teams: u8,
    roster_slots: &RosterSlots,
    locked_mask: &DraftMask,
) -> [f32; NUM_POSITIONS] {
    let n = pos_id.len().min(base_ppg.len()).min(consensus_adp.len());
    if n == 0 {
        return DEFAULT_WAIVER_FLOOR;
    }

    let teams = (num_teams as usize).max(1);
    let total_rounds = roster_slots.total_rounds();
    let mut drafted = *locked_mask;

    // Build market-ordered candidate list (ascending consensus_adp, tie-break descending base_ppg).
    let mut market_order: Vec<usize> = (0..n).collect();
    market_order.sort_unstable_by(|&a, &b| {
        let adp_a = if consensus_adp[a].is_finite() && consensus_adp[a] > 0.0 {
            consensus_adp[a]
        } else {
            9999.0
        };
        let adp_b = if consensus_adp[b].is_finite() && consensus_adp[b] > 0.0 {
            consensus_adp[b]
        } else {
            9999.0
        };
        adp_a
            .total_cmp(&adp_b)
            .then_with(|| sanitize_non_neg(base_ppg[b]).total_cmp(&sanitize_non_neg(base_ppg[a])))
            .then_with(|| a.cmp(&b))
    });

    // Strict starter quotas per team and format-derived soft positional caps per team.
    let strict_req = [
        roster_slots.qb as usize,
        roster_slots.rb as usize,
        roster_slots.wr as usize,
        roster_slots.te as usize,
        roster_slots.k as usize,
        roster_slots.dst as usize,
    ];
    let has_flex = roster_slots.flex > 0;
    let has_sflex = roster_slots.superflex > 0;
    let pos_cap = [
        if strict_req[POS_QB as usize] == 0 && !has_sflex {
            0
        } else {
            strict_req[POS_QB as usize] + (roster_slots.superflex as usize) + 1
        },
        total_rounds,
        total_rounds,
        if strict_req[POS_TE as usize] == 0 && !has_flex && !has_sflex {
            0
        } else {
            strict_req[POS_TE as usize] + 2
        },
        strict_req[POS_K as usize],
        strict_req[POS_DST as usize],
    ];

    let mut team_pos_counts = vec![[0usize; NUM_POSITIONS]; teams];
    let mut team_total_picks = vec![0usize; teams];

    // Distribute pre-locked players evenly across teams for quota accounting.
    let mut locked_count = 0usize;
    for idx in 0..n {
        if drafted.contains(idx) {
            let t = locked_count % teams;
            let pos = pos_id[idx] as usize;
            if pos < NUM_POSITIONS {
                team_pos_counts[t][pos] += 1;
            }
            team_total_picks[t] += 1;
            locked_count += 1;
        }
    }

    // Fast deterministic snake baseline draft.
    for round in 0..total_rounds {
        for offset in 0..teams {
            let team = if round % 2 == 0 {
                offset
            } else {
                teams - 1 - offset
            };
            if team_total_picks[team] >= total_rounds {
                continue;
            }

            let remaining_slots = total_rounds - team_total_picks[team];
            let unfilled_strict: usize = (0..NUM_POSITIONS)
                .map(|p| strict_req[p].saturating_sub(team_pos_counts[team][p]))
                .sum();
            let must_fill_strict = remaining_slots <= unfilled_strict;

            // Pick best available matching constraints; fall back to any available if caps block all.
            let mut chosen = None;
            for &idx in &market_order {
                if drafted.contains(idx) {
                    continue;
                }
                let pos = pos_id[idx] as usize;
                if pos >= NUM_POSITIONS {
                    continue;
                }
                if must_fill_strict {
                    if team_pos_counts[team][pos] < strict_req[pos] {
                        chosen = Some(idx);
                        break;
                    }
                } else if team_pos_counts[team][pos] < pos_cap[pos] {
                    // Defer K/DST until final 2 rounds when other capped positions exist.
                    let is_specialist = pos == POS_K as usize || pos == POS_DST as usize;
                    if is_specialist && remaining_slots > 2 {
                        continue;
                    }
                    chosen = Some(idx);
                    break;
                }
            }

            if chosen.is_none() {
                for &idx in &market_order {
                    if !drafted.contains(idx) {
                        chosen = Some(idx);
                        break;
                    }
                }
            }

            if let Some(idx) = chosen {
                drafted.insert(idx);
                let pos = pos_id[idx] as usize;
                if pos < NUM_POSITIONS {
                    team_pos_counts[team][pos] += 1;
                }
                team_total_picks[team] += 1;
            }
        }
    }

    // Extract streaming replacement floor per position from unrostered free agents.
    let mut waiver = [0.0f32; NUM_POSITIONS];
    for pos in 0..NUM_POSITIONS {
        let mut free_agents: Vec<f32> = Vec::new();
        let mut all_pos_scores: Vec<f32> = Vec::new();

        for idx in 0..n {
            if pos_id[idx] as usize != pos {
                continue;
            }
            let ppg = sanitize_non_neg(base_ppg[idx]);
            if ppg > 0.0 {
                all_pos_scores.push(ppg);
                if !drafted.contains(idx) {
                    free_agents.push(ppg);
                }
            }
        }

        free_agents.sort_unstable_by(|a, b| b.total_cmp(a));
        all_pos_scores.sort_unstable_by(|a, b| b.total_cmp(a));

        let calibrated = if !free_agents.is_empty() {
            // Average of top 2..=3 unrostered free agents for stability (or top 1 if only 1 exists).
            let k = free_agents.len().min(3);
            let sum: f32 = free_agents[..k].iter().sum();
            let fa_mean = sum / (k as f32);

            // Format-agnostic streaming pool-depth lift: apply ONLY to single-starter
            // non-flex positions (`strict_req == 1` and ineligible for FLEX/SUPERFLEX) so
            // multi-starter skill positions (RB/WR/TE/SFLEX QB) never get inflated waiver
            // floors that zero out real bench depth.
            let is_flex_or_sflex_elig = match pos as u8 {
                POS_RB | POS_WR | POS_TE => has_flex || has_sflex,
                POS_QB => has_sflex,
                _ => false,
            };
            let is_streamable_single = strict_req[pos] == 1 && !is_flex_or_sflex_elig;
            let fa_top = free_agents[0];
            let viable_count = free_agents
                .iter()
                .filter(|&&v| v >= fa_top * 0.78)
                .count() as f32;
            let pool_ratio = (viable_count / (num_teams as f32)).min(3.0);
            let stream_lift = if is_streamable_single && pool_ratio >= 0.75 {
                let top_pos = all_pos_scores.first().copied().unwrap_or(fa_top);
                let gap = (top_pos - fa_mean).max(0.0);
                let flatness = if top_pos > 0.0 {
                    (fa_mean / top_pos).clamp(0.0, 1.0)
                } else {
                    0.0
                };
                // Smooth lift that stays modest on moderate curves and scales up on genuinely
                // flat, deep streaming pools (e.g. shallow-league single-slot streaming positions).
                let base_frac = 0.14 * (pool_ratio - 0.5).min(1.5);
                let flat_bonus = if flatness >= 0.72 && pool_ratio >= 1.0 {
                    let f_scale = ((flatness - 0.72) / 0.18).clamp(0.0, 1.0);
                    let p_scale = ((pool_ratio - 1.0) / 1.5).clamp(0.0, 1.0);
                    0.55 * f_scale * p_scale
                } else {
                    0.0
                };
                let frac = (base_frac + flat_bonus).min(0.75);
                (gap * frac).min((top_pos * 0.96 - fa_mean).max(0.0))
            } else {
                0.0
            };
            fa_mean + stream_lift
        } else if let Some(&lowest_drafted) = all_pos_scores.last() {
            // Every player at this position was drafted: extrapolate a conservative positive floor.
            lowest_drafted * 0.75
        } else {
            // No players at this position exist in the catalog.
            DEFAULT_WAIVER_FLOOR[pos]
        };

        waiver[pos] = sanitize_non_neg(calibrated).max(MIN_POSITIVE_WAIVER);
    }

    waiver
}

/// Deterministic CRN weekly player availability draw (`true` = active, `false` = OUT).
///
/// Uses a correlated multi-week injury spell + season-ending IR process keyed strictly by
/// `(seed, rollout_idx, draw_idx, player_id)` so evaluating any roster or candidate subset
/// produces bit-identical injury realizations with realistic tail variance (`p10`/`p90`)
/// while preserving the marginal weekly outage probability `injury_prob`.
#[inline]
pub fn sample_player_active(
    seed: u64,
    rollout_idx: u32,
    draw_idx: u8,
    week: u8,
    player_id: usize,
    injury_prob: f32,
) -> bool {
    let p = if injury_prob.is_finite() {
        injury_prob.clamp(0.0, 1.0)
    } else {
        0.0
    };
    if p <= 0.0 {
        return true;
    }
    if p >= 1.0 {
        return false;
    }
    let w_target = week.clamp(1, 18);
    let stream_a = CRN_INJURY_STREAM_TAG
        ^ ((rollout_idx as u64) << 24)
        ^ ((draw_idx as u64) << 12);
    let mut rng = Rng::from_seed_stream(seed, stream_a, player_id as u64);

    // 1. Season-ending IR spell (~40% of expected missed weeks, onset uniform across W1..W17)
    // E[missed fraction | IR] = 9/17 ~= 0.5294, so p_ir = (0.40 * p) / 0.5294 ~= 0.755 * p
    let p_ir = (0.755 * p).min(0.65);
    if rng.next_f32() < p_ir {
        let ir_week = 1 + ((rng.next_f32() * 17.0) as u8).min(16);
        if w_target >= ir_week {
            return false;
        }
    }

    // 2. Remaining ~60% of missed weeks via a 2-state Markov spell (mean duration ~2.85 weeks)
    let p_markov = (0.60 * p).clamp(0.0, 0.95);
    let recovery = 0.35f32;
    let onset = (p_markov * recovery / (1.0 - p_markov).max(0.05)).clamp(0.0, 0.95);
    let mut injured = rng.next_f32() < p_markov;
    for w in 1..=w_target {
        if w > 1 {
            let u = rng.next_f32();
            if injured {
                if u < recovery {
                    injured = false;
                }
            } else if u < onset {
                injured = true;
            }
        }
    }
    !injured
}

/// Identify the healthy baseline starting lineup `S ⊆ R`, bench players `R \ S`,
/// and per-position starter thresholds used for `starting_lineup_pts` and `upside_residual`.
fn partition_healthy_starters(
    roster: &[u16],
    players: &PlayerLineupArrays<'_>,
    slots: &RosterSlots,
    waiver: [f32; NUM_POSITIONS],
) -> (Vec<u16>, Vec<u16>, [f32; NUM_POSITIONS]) {
    let n_players = players.pos_id.len();
    let mut by_pos: [Vec<(u16, f32)>; NUM_POSITIONS] = Default::default();

    for &pid in roster {
        let idx = pid as usize;
        if idx >= n_players {
            continue;
        }
        let pos = players.pos_id[idx] as usize;
        if pos >= NUM_POSITIONS {
            continue;
        }
        by_pos[pos].push((pid, sanitize_non_neg(players.base_ppg[idx])));
    }

    for list in &mut by_pos {
        list.sort_unstable_by(|a, b| b.1.total_cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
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
    let mut starters = Vec::with_capacity(roster.len());
    let mut strict_thresh = waiver;

    // Stage 1: Strict slots.
    for pos in 0..NUM_POSITIONS {
        let floor = waiver[pos];
        let mut last_slot_score = floor;
        for _ in 0..strict_counts[pos] {
            if used[pos] < by_pos[pos].len() && by_pos[pos][used[pos]].1 > floor {
                let (pid, score) = by_pos[pos][used[pos]];
                starters.push(pid);
                last_slot_score = score;
                used[pos] += 1;
            } else {
                last_slot_score = floor;
            }
        }
        strict_thresh[pos] = last_slot_score;
    }

    // Stage 2: FLEX slots.
    let flex_waiver = waiver[POS_RB as usize]
        .max(waiver[POS_WR as usize])
        .max(waiver[POS_TE as usize]);
    const FLEX_ELIGIBLE: [usize; 3] = [POS_RB as usize, POS_WR as usize, POS_TE as usize];
    let mut flex_thresh = flex_waiver;
    for _ in 0..(slots.flex as usize) {
        let mut best_pos = None;
        let mut best_score = flex_waiver;
        for &pos in &FLEX_ELIGIBLE {
            let u = used[pos];
            if u < by_pos[pos].len() && by_pos[pos][u].1 > best_score {
                best_score = by_pos[pos][u].1;
                best_pos = Some(pos);
            }
        }
        if let Some(pos) = best_pos {
            let (pid, score) = by_pos[pos][used[pos]];
            starters.push(pid);
            flex_thresh = score;
            used[pos] += 1;
        } else {
            flex_thresh = flex_waiver;
        }
    }

    // Stage 3: SUPERFLEX slots.
    let sflex_waiver = waiver[POS_QB as usize].max(flex_waiver);
    const SFLEX_ELIGIBLE: [usize; 4] = [
        POS_QB as usize,
        POS_RB as usize,
        POS_WR as usize,
        POS_TE as usize,
    ];
    let mut sflex_thresh = sflex_waiver;
    for _ in 0..(slots.superflex as usize) {
        let mut best_pos = None;
        let mut best_score = sflex_waiver;
        for &pos in &SFLEX_ELIGIBLE {
            let u = used[pos];
            if u < by_pos[pos].len() && by_pos[pos][u].1 > best_score {
                best_score = by_pos[pos][u].1;
                best_pos = Some(pos);
            }
        }
        if let Some(pos) = best_pos {
            let (pid, score) = by_pos[pos][used[pos]];
            starters.push(pid);
            sflex_thresh = score;
            used[pos] += 1;
        } else {
            sflex_thresh = sflex_waiver;
        }
    }

    // Compute per-position starter threshold: lowest score needed to crack the starting lineup.
    let mut starter_threshold = strict_thresh;
    if slots.flex > 0 {
        for &pos in &FLEX_ELIGIBLE {
            starter_threshold[pos] = starter_threshold[pos].min(flex_thresh);
        }
    }
    if slots.superflex > 0 {
        for &pos in &SFLEX_ELIGIBLE {
            starter_threshold[pos] = starter_threshold[pos].min(sflex_thresh);
        }
    }

    // Remaining rostered players are bench players.
    let mut bench = Vec::with_capacity(roster.len().saturating_sub(starters.len()));
    for pos in 0..NUM_POSITIONS {
        for &(pid, _) in &by_pos[pos][used[pos]..] {
            bench.push(pid);
        }
    }

    (starters, bench, starter_threshold)
}

/// Linearly interpolated percentile `q` in `[0.0, 1.0]` over a sorted slice.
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

/// Full-season CRN roster evaluation with exact, zero-double-counting decomposition.
///
/// Evaluates `roster` across `config.num_weeks` weighted by `config.week_weights` over
/// `config.season_draws` CRN injury seasons:
/// - `starting_lineup_pts`: Healthy baseline starters evaluated across CRN injuries/byes
///   with unfilled slots padded purely by `waiver_ppg`.
/// - `bye_and_depth_delta`: Marginal gain from full roster bench coverage (without contingent swaps).
/// - `handcuff_ev_delta`: Marginal gain specifically from `starter_id == OUT -> contingent_ppg` swaps.
/// - `upside_residual`: `lambda_bpa * sum_{p in bench} breakout_prob[p] * max(0, ceiling_ppg[p] - starter_threshold[pos])`.
/// - `handcuff_risk_adj`: `0.0` (`Neutral`), `+alpha * (p10 - mean)` (`Insurance`), or `+alpha * (p90 - mean)` (`Lottery`).
pub fn evaluate_roster_season(
    roster: &[u16],
    players: &PlayerSeasonArrays<'_>,
    config: &SeasonEvalConfig<'_>,
) -> SeasonEvalResult {
    let n_players = players.lineup.pos_id.len();
    let num_weeks = config.num_weeks.max(1);
    let num_draws = config.season_draws.max(1) as usize;
    let waiver = sanitize_waiver(config.waiver_ppg);

    // Precompute total week weight for weighted average weekly PPG normalization.
    let mut total_weight = 0.0f32;
    for w_idx in 0..(num_weeks as usize) {
        let w = config
            .week_weights
            .get(w_idx)
            .copied()
            .map(sanitize_non_neg)
            .unwrap_or(1.0);
        total_weight += w;
    }
    let inv_total_weight = if total_weight > 0.0 {
        1.0 / total_weight
    } else {
        1.0 / (num_weeks as f32)
    };

    // Identify healthy baseline starters, bench, and per-position starter thresholds.
    let (healthy_starters, bench, starter_threshold) =
        partition_healthy_starters(roster, &players.lineup, &config.roster_slots, waiver);

    // Compute UpsideResidual over bench players with format-agnostic positional capacity caps
    // and sub-waiver attenuation (zero double-counting with starters; prevents 3-QB/3-TE hoarding):
    // - Single-strict-slot positions (`strict_slots <= 1`): at most 1 bench backup earns upside
    //   (`rank >= 1` weighted `0.0`), preventing 3rd QB in 1QB or 3rd/4th TE hoarding.
    // - Multi-starter positions (`strict_slots >= 2`): concave harmonic decay `1 / (1 + rank)`.
    // - Sub-waiver players (`base_ppg < waiver[pos]`): attenuated to `0.25x` so unplayable
    //   waiver-level backups do not crowd out playable flex/WR depth.
    let strict_counts_arr: [u8; NUM_POSITIONS] = [
        config.roster_slots.qb,
        config.roster_slots.rb,
        config.roster_slots.wr,
        config.roster_slots.te,
        config.roster_slots.k,
        config.roster_slots.dst,
    ];
    let mut raw_upside = 0.0f32;
    let mut bench_upside_by_pos: [Vec<f32>; NUM_POSITIONS] = Default::default();
    for &pid in &bench {
        let idx = pid as usize;
        if idx >= n_players {
            continue;
        }
        let pos = players.lineup.pos_id[idx] as usize;
        if pos >= NUM_POSITIONS {
            continue;
        }
        let prob = players
            .breakout_prob
            .get(idx)
            .copied()
            .map(|x| if x.is_finite() { x.clamp(0.0, 1.0) } else { 0.0 })
            .unwrap_or(0.0);
        let ceil = players
            .ceiling_ppg
            .get(idx)
            .copied()
            .map(sanitize_non_neg)
            .unwrap_or(0.0);
        let base = players
            .lineup
            .base_ppg
            .get(idx)
            .copied()
            .map(sanitize_non_neg)
            .unwrap_or(0.0);
        let sub_waiver_mult = if strict_counts_arr[pos] <= 1 && base < waiver[pos] {
            0.25
        } else {
            1.0
        };
        let gain = (ceil - starter_threshold[pos]).max(0.0);
        let ev = prob * gain * sub_waiver_mult;
        if ev > 0.0 {
            bench_upside_by_pos[pos].push(ev);
        }
    }
    for (pos, list) in bench_upside_by_pos.iter_mut().enumerate() {
        list.sort_unstable_by(|a, b| b.total_cmp(a));
        let single_strict = strict_counts_arr[pos] <= 1;
        for (rank, &ev) in list.iter().enumerate() {
            if single_strict {
                if rank == 0 {
                    raw_upside += ev;
                }
            } else {
                raw_upside += ev / (1.0 + rank as f32);
            }
        }
    }
    let upside_residual = sanitize_finite(sanitize_non_neg(config.lambda_bpa) * raw_upside);

    // Count external (unowned-starter) handcuffs on the roster so stacking 2+ external
    // handcuffs incurs concave diminishing returns rather than linearly crowding out WR depth.
    let mut ext_cuff_count = 0usize;
    for &pid in &bench {
        let idx = pid as usize;
        if idx >= n_players {
            continue;
        }
        let sid = players.lineup.starter_id[idx];
        if sid >= 0 && !roster.contains(&(sid as u16)) {
            let base = sanitize_non_neg(players.lineup.base_ppg[idx]);
            let cont = sanitize_non_neg(players.lineup.contingent_ppg[idx]);
            if cont > base + 0.5 {
                ext_cuff_count += 1;
            }
        }
    }
    let ext_cuff_scale = if ext_cuff_count <= 1 {
        1.0
    } else {
        1.0 / (ext_cuff_count as f32).powf(0.55)
    };

    // Collect the minimal set of player IDs whose availability affects this roster
    // (all rostered players + any referenced starter_id for coupled handcuffs).
    let mut relevant_ids: Vec<usize> = Vec::with_capacity(roster.len() * 2);
    for &pid in roster {
        let idx = pid as usize;
        if idx < n_players {
            relevant_ids.push(idx);
            let sid = players.lineup.starter_id[idx];
            if sid >= 0 && (sid as usize) < n_players {
                relevant_ids.push(sid as usize);
            }
        }
    }
    relevant_ids.sort_unstable();
    relevant_ids.dedup();

    // Reusable availability buffer across draws & weeks.
    let mut active_buf = vec![true; n_players];

    let mut draw_full_scores = Vec::with_capacity(num_draws);
    let mut sum_starters_only = 0.0f32;
    let mut sum_no_cuff = 0.0f32;
    let mut sum_full = 0.0f32;
    let mut acc_breakdown = PositionalBreakdown::default();
    let mut total_flex_pos_starts = [0u32; 3];

    let deterministic_healthy_only = config.season_draws == 0;

    for draw_idx in 0..num_draws {
        let mut season_starters_only = 0.0f32;
        let mut season_no_cuff = 0.0f32;
        let mut season_full = 0.0f32;
        let mut season_breakdown = PositionalBreakdown::default();

        for w_idx in 0..(num_weeks as usize) {
            let week = (w_idx + 1) as u8;
            let weight = config
                .week_weights
                .get(w_idx)
                .copied()
                .map(sanitize_non_neg)
                .unwrap_or(1.0);
            if weight <= 0.0 {
                continue;
            }

            if !deterministic_healthy_only {
                for &idx in &relevant_ids {
                    let inj = players.injury_prob.get(idx).copied().unwrap_or(0.0);
                    active_buf[idx] = sample_player_active(
                        config.seed,
                        config.rollout_idx,
                        draw_idx as u8,
                        week,
                        idx,
                        inj,
                    );
                }
            }

            let res_starters = solve_week_lineup_impl(
                &healthy_starters,
                week,
                &active_buf,
                &players.lineup,
                &config.roster_slots,
                waiver,
                false,
                1.0,
            );
            let res_no_cuff = solve_week_lineup_impl(
                roster,
                week,
                &active_buf,
                &players.lineup,
                &config.roster_slots,
                waiver,
                false,
                1.0,
            );
            let res_full = solve_week_lineup_impl(
                roster,
                week,
                &active_buf,
                &players.lineup,
                &config.roster_slots,
                waiver,
                true,
                ext_cuff_scale,
            );

            season_starters_only += weight * res_starters.total_pts;
            season_no_cuff += weight * res_no_cuff.total_pts;
            season_full += weight * res_full.total_pts;
            season_breakdown.add_weighted(&res_full.breakdown, weight);
            for i in 0..3 {
                total_flex_pos_starts[i] += res_full.flex_pos_starts[i] as u32;
            }
        }

        let avg_starters = season_starters_only * inv_total_weight;
        let avg_no_cuff = season_no_cuff * inv_total_weight;
        let avg_full = season_full * inv_total_weight;

        sum_starters_only += avg_starters;
        sum_no_cuff += avg_no_cuff;
        sum_full += avg_full;
        draw_full_scores.push(sanitize_finite(avg_full));
        acc_breakdown.add_weighted(&season_breakdown, inv_total_weight);
    }

    let inv_draws = 1.0 / (num_draws as f32);
    let starting_lineup_pts = sanitize_finite(sum_starters_only * inv_draws);
    let mean_no_cuff = sanitize_finite(sum_no_cuff * inv_draws);
    let mean_full = sanitize_finite(sum_full * inv_draws);
    let bye_and_depth_delta = sanitize_finite(mean_no_cuff - starting_lineup_pts);
    let handcuff_ev_delta = sanitize_finite(mean_full - mean_no_cuff);

    acc_breakdown.scale(inv_draws);

    draw_full_scores.sort_unstable_by(|a, b| a.total_cmp(b));
    let p10_pts = sorted_percentile(&draw_full_scores, 0.10);
    let p90_pts = sorted_percentile(&draw_full_scores, 0.90);

    let handcuff_risk_adj = sanitize_finite(match config.handcuff_mode {
        HandcuffMode::Neutral => 0.0,
        HandcuffMode::Insurance => HANDCUFF_RISK_ALPHA * (p10_pts - mean_full),
        HandcuffMode::Lottery => HANDCUFF_RISK_ALPHA * (p90_pts - mean_full),
    });

    let expected_lineup_pts = sanitize_finite(mean_full + upside_residual + handcuff_risk_adj);

    SeasonEvalResult {
        expected_lineup_pts,
        starting_lineup_pts,
        bye_and_depth_delta,
        handcuff_ev_delta,
        upside_residual,
        handcuff_risk_adj,
        p10_pts,
        p90_pts,
        pos_breakdown: acc_breakdown,
        flex_pos_starts: total_flex_pos_starts,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Exact brute-force solver over all valid assignments of players to strict/FLEX/SUPERFLEX
    /// slots (or waiver padding) to independently verify nested-flex greedy optimality.
    fn brute_force_week_lineup(
        roster: &[u16],
        week: u8,
        active: &[bool],
        players: &PlayerLineupArrays<'_>,
        slots: &RosterSlots,
        waiver_ppg: [f32; NUM_POSITIONS],
    ) -> f32 {
        #[derive(Clone, Copy)]
        enum SlotKind {
            Strict(u8),
            Flex,
            Superflex,
        }

        let mut slot_list = Vec::new();
        for _ in 0..slots.qb {
            slot_list.push(SlotKind::Strict(POS_QB));
        }
        for _ in 0..slots.rb {
            slot_list.push(SlotKind::Strict(POS_RB));
        }
        for _ in 0..slots.wr {
            slot_list.push(SlotKind::Strict(POS_WR));
        }
        for _ in 0..slots.te {
            slot_list.push(SlotKind::Strict(POS_TE));
        }
        for _ in 0..slots.k {
            slot_list.push(SlotKind::Strict(POS_K));
        }
        for _ in 0..slots.dst {
            slot_list.push(SlotKind::Strict(POS_DST));
        }
        for _ in 0..slots.flex {
            slot_list.push(SlotKind::Flex);
        }
        for _ in 0..slots.superflex {
            slot_list.push(SlotKind::Superflex);
        }

        let flex_waiver = waiver_ppg[POS_RB as usize]
            .max(waiver_ppg[POS_WR as usize])
            .max(waiver_ppg[POS_TE as usize]);
        let sflex_waiver = waiver_ppg[POS_QB as usize].max(flex_waiver);

        // Precompute effective scores for rostered players.
        let effs: Vec<(u8, f32)> = roster
            .iter()
            .map(|&pid| {
                let idx = pid as usize;
                let pos = players.pos_id[idx];
                let on_bye = week > 0 && players.bye_week[idx] == week;
                let act = active.get(idx).copied().unwrap_or(true);
                let score = if on_bye || !act {
                    0.0
                } else {
                    let sid = players.starter_id[idx];
                    if sid >= 0 && !active.get(sid as usize).copied().unwrap_or(true) {
                        players.contingent_ppg[idx]
                    } else {
                        players.base_ppg[idx]
                    }
                };
                (pos, score)
            })
            .collect();

        fn eligible(slot: SlotKind, pos: u8) -> bool {
            match slot {
                SlotKind::Strict(p) => pos == p,
                SlotKind::Flex => pos == POS_RB || pos == POS_WR || pos == POS_TE,
                SlotKind::Superflex => {
                    pos == POS_QB || pos == POS_RB || pos == POS_WR || pos == POS_TE
                }
            }
        }

        fn slot_waiver(
            slot: SlotKind,
            waiver_ppg: [f32; NUM_POSITIONS],
            flex_waiver: f32,
            sflex_waiver: f32,
        ) -> f32 {
            match slot {
                SlotKind::Strict(p) => waiver_ppg[p as usize],
                SlotKind::Flex => flex_waiver,
                SlotKind::Superflex => sflex_waiver,
            }
        }

        fn dfs(
            slot_idx: usize,
            used_mask: u32,
            slots: &[SlotKind],
            effs: &[(u8, f32)],
            waiver_ppg: [f32; NUM_POSITIONS],
            flex_waiver: f32,
            sflex_waiver: f32,
        ) -> f64 {
            if slot_idx == slots.len() {
                return 0.0;
            }
            let sk = slots[slot_idx];
            // Option 1: fill with waiver floor.
            let mut best = (slot_waiver(sk, waiver_ppg, flex_waiver, sflex_waiver) as f64)
                + dfs(
                    slot_idx + 1,
                    used_mask,
                    slots,
                    effs,
                    waiver_ppg,
                    flex_waiver,
                    sflex_waiver,
                );
            // Option 2: assign any unused eligible player.
            for (i, &(pos, score)) in effs.iter().enumerate() {
                if (used_mask & (1u32 << i)) == 0 && eligible(sk, pos) {
                    let cand = (score as f64)
                        + dfs(
                            slot_idx + 1,
                            used_mask | (1u32 << i),
                            slots,
                            effs,
                            waiver_ppg,
                            flex_waiver,
                            sflex_waiver,
                        );
                    if cand > best {
                        best = cand;
                    }
                }
            }
            best
        }

        dfs(0, 0, &slot_list, &effs, waiver_ppg, flex_waiver, sflex_waiver) as f32
    }

    #[test]
    fn exact_nested_flex_matches_brute_force_across_three_formats() {
        // Synthetic roster of 12 players spanning QB, RB, WR, TE, K, DST with edge-case scores
        // both above and below waiver floors, plus bye weeks and coupled handcuff swaps.
        let pos_id = vec![
            POS_QB, POS_QB, POS_RB, POS_RB, POS_RB, POS_WR, POS_WR, POS_WR, POS_TE, POS_TE, POS_K,
            POS_DST,
        ];
        let bye_week = vec![7, 10, 5, 7, 5, 9, 11, 7, 10, 6, 8, 9];
        let starter_id = vec![-1, -1, -1, -1, 2, -1, -1, -1, -1, -1, -1, -1];

        // Format 1: 2RB / 2WR / 1FLEX PPR
        let ppr_base = vec![
            22.4, 16.8, 19.2, 14.5, 6.2, 20.1, 15.8, 12.9, 13.4, 7.1, 8.9, 8.2,
        ];
        let ppr_cont = vec![
            22.4, 16.8, 19.2, 14.5, 16.7, 20.1, 15.8, 12.9, 13.4, 7.1, 8.9, 8.2,
        ];
        let ppr_slots = RosterSlots {
            qb: 1,
            rb: 2,
            wr: 2,
            te: 1,
            flex: 1,
            superflex: 0,
            k: 1,
            dst: 1,
            bench: 4,
        };

        // Format 2: 3WR / 2FLEX Half-PPR
        let half_ppr_base = vec![
            21.5, 14.2, 17.8, 12.6, 5.4, 16.9, 13.5, 11.1, 10.8, 6.2, 8.5, 7.9,
        ];
        let half_ppr_cont = vec![
            21.5, 14.2, 17.8, 12.6, 14.9, 16.9, 13.5, 11.1, 10.8, 6.2, 8.5, 7.9,
        ];
        let half_ppr_slots = RosterSlots {
            qb: 1,
            rb: 2,
            wr: 3,
            te: 1,
            flex: 2,
            superflex: 0,
            k: 0,
            dst: 0,
            bench: 4,
        };

        // Format 3: Superflex + TE Premium (TEs get boosted reception scoring)
        let sf_tep_base = vec![
            23.1, 17.6, 17.0, 12.4, 5.8, 18.2, 14.1, 10.4, 18.9, 11.8, 8.1, 7.5,
        ];
        let sf_tep_cont = vec![
            23.1, 17.6, 17.0, 12.4, 15.5, 18.2, 14.1, 10.4, 18.9, 11.8, 8.1, 7.5,
        ];
        let sf_tep_slots = RosterSlots {
            qb: 1,
            rb: 2,
            wr: 2,
            te: 1,
            flex: 1,
            superflex: 1,
            k: 0,
            dst: 0,
            bench: 4,
        };

        let roster: Vec<u16> = (0..12).collect();
        let waiver = [14.5, 8.2, 9.0, 6.8, 7.4, 6.6];

        let scenarios: [(&str, &[f32], &[f32], RosterSlots); 3] = [
            ("2RB/2WR/1FLEX PPR", &ppr_base, &ppr_cont, ppr_slots),
            (
                "3WR/2FLEX Half-PPR",
                &half_ppr_base,
                &half_ppr_cont,
                half_ppr_slots,
            ),
            (
                "Superflex + TE Premium",
                &sf_tep_base,
                &sf_tep_cont,
                sf_tep_slots,
            ),
        ];

        // Test healthy week, bye week (week 7), and injury + handcuff week (player 2 OUT).
        let active_cases: [(u8, Vec<bool>); 3] = [
            (1, vec![true; 12]),
            (7, vec![true; 12]),
            (
                3,
                vec![
                    true, true, false, true, true, true, false, true, true, true, true, true,
                ],
            ),
        ];

        for (label, base, cont, slots) in scenarios {
            let players = PlayerLineupArrays {
                pos_id: &pos_id,
                bye_week: &bye_week,
                starter_id: &starter_id,
                base_ppg: base,
                contingent_ppg: cont,
            };
            for (week, active) in &active_cases {
                let fast = solve_week_lineup(&roster, *week, active, &players, &slots, waiver);
                let exact = brute_force_week_lineup(&roster, *week, active, &players, &slots, waiver);
                assert!(
                    (fast.total_pts - exact).abs() < 1e-5,
                    "{label} week {week}: greedy={} vs brute_force={}",
                    fast.total_pts,
                    exact
                );
                let breakdown_sum = (fast.breakdown.qb as f64
                    + fast.breakdown.rb as f64
                    + fast.breakdown.wr as f64
                    + fast.breakdown.te as f64
                    + fast.breakdown.flex as f64
                    + fast.breakdown.k as f64
                    + fast.breakdown.dst as f64) as f32;
                assert!(
                    (fast.total_pts - breakdown_sum).abs() < 1e-5,
                    "{label} week {week}: breakdown sum {breakdown_sum} != total {}",
                    fast.total_pts
                );
            }
        }
    }

    #[test]
    fn bye_waiver_floor_penalizes_backup_qb_vs_skill_depth() {
        // Roster has 1 elite QB (bye week 7) and 1 RB + 1 WR + 1 TE + 1 FLEX need.
        // Compare drafting Backup QB (17.0 PPG, bye week 10) purely for QB1's single bye week
        // vs drafting Skill Depth WR (13.0 PPG, bye week 10) who covers WR/RB byes & injuries.
        //
        // Players:
        // 0: QB1 (22.0 PPG, bye 7, inj 0.05)
        // 1: RB1 (18.0 PPG, bye 6, inj 0.15)
        // 2: RB2 (14.0 PPG, bye 8, inj 0.15)
        // 3: WR1 (18.5 PPG, bye 9, inj 0.12)
        // 4: WR2 (14.5 PPG, bye 11, inj 0.12)
        // 5: TE1 (13.0 PPG, bye 12, inj 0.10)
        // 6: FLEX RB3 (12.5 PPG, bye 13, inj 0.15)
        // 7: Backup QB (17.0 PPG, bye 10, inj 0.05)  <-- Candidate A
        // 8: Depth WR3 (13.0 PPG, bye 10, inj 0.08)  <-- Candidate B
        let pos_id = vec![
            POS_QB, POS_RB, POS_RB, POS_WR, POS_WR, POS_TE, POS_RB, POS_QB, POS_WR,
        ];
        let bye_week = vec![7, 6, 8, 9, 11, 12, 13, 10, 10];
        let starter_id = vec![-1; 9];
        let base_ppg = vec![22.0, 18.0, 14.0, 18.5, 14.5, 13.0, 12.5, 17.0, 13.0];
        let contingent_ppg = base_ppg.clone();
        let ceiling_ppg = base_ppg.clone();
        let injury_prob = vec![0.05, 0.15, 0.15, 0.12, 0.12, 0.10, 0.15, 0.05, 0.08];
        let breakout_prob = vec![0.0; 9];

        let players = PlayerSeasonArrays {
            lineup: PlayerLineupArrays {
                pos_id: &pos_id,
                bye_week: &bye_week,
                starter_id: &starter_id,
                base_ppg: &base_ppg,
                contingent_ppg: &contingent_ppg,
            },
            ceiling_ppg: &ceiling_ppg,
            injury_prob: &injury_prob,
            breakout_prob: &breakout_prob,
        };

        let slots = RosterSlots {
            qb: 1,
            rb: 2,
            wr: 2,
            te: 1,
            flex: 1,
            superflex: 0,
            k: 0,
            dst: 0,
            bench: 2,
        };

        let waiver_ppg = [15.5, 7.5, 8.0, 6.5, 7.0, 6.5];
        let week_weights = vec![1.0f32; 17];
        let cfg = SeasonEvalConfig {
            num_weeks: 17,
            week_weights: &week_weights,
            roster_slots: slots,
            waiver_ppg,
            lambda_bpa: 0.0,
            handcuff_mode: HandcuffMode::Neutral,
            season_draws: 64,
            seed: 42,
            rollout_idx: 0,
        };

        let roster_with_backup_qb = [0u16, 1, 2, 3, 4, 5, 6, 7];
        let roster_with_skill_depth = [0u16, 1, 2, 3, 4, 5, 6, 8];

        let eval_qb = evaluate_roster_season(&roster_with_backup_qb, &players, &cfg);
        let eval_wr = evaluate_roster_season(&roster_with_skill_depth, &players, &cfg);

        assert!(
            eval_wr.expected_lineup_pts > eval_qb.expected_lineup_pts,
            "With waiver_ppg[QB]={}>0, skill depth ({:.3}) must beat backup QB ({:.3})",
            waiver_ppg[POS_QB as usize],
            eval_wr.expected_lineup_pts,
            eval_qb.expected_lineup_pts
        );
        assert!(eval_wr.bye_and_depth_delta > eval_qb.bye_and_depth_delta);
    }

    #[test]
    fn coupled_handcuff_trigger_and_insurance_vs_lottery_modes() {
        // Players:
        // 0: Own RB1 (20.0 PPG, injury_prob 0.25)
        // 1: External RB_EXT (20.0 PPG, injury_prob 0.25, NOT on user's roster)
        // 2: Own RB2 (14.0 PPG, injury_prob 0.0)
        // 3: Own WR1 (16.0 PPG, injury_prob 0.0)
        // 4: Own WR2 (14.0 PPG, injury_prob 0.0)
        // 5: Own FLEX WR3 (10.5 PPG, injury_prob 0.0)
        // 6: Own Handcuff (base 4.0 PPG, contingent 17.5 PPG when starter_id=0 is OUT)
        // 7: External Handcuff (base 4.0 PPG, contingent 17.5 PPG when starter_id=1 is OUT)
        let pos_id = vec![
            POS_RB, POS_RB, POS_RB, POS_WR, POS_WR, POS_WR, POS_RB, POS_RB,
        ];
        let bye_week = vec![0u8; 8];
        let starter_id = vec![-1, -1, -1, -1, -1, -1, 0, 1];
        let base_ppg = vec![20.0, 20.0, 14.0, 16.0, 14.0, 10.5, 4.0, 4.0];
        let contingent_ppg = vec![20.0, 20.0, 14.0, 16.0, 14.0, 10.5, 17.5, 17.5];
        let ceiling_ppg = base_ppg.clone();
        let injury_prob = vec![0.25, 0.25, 0.0, 0.0, 0.0, 0.0, 0.0, 0.0];
        let breakout_prob = vec![0.0; 8];

        let players = PlayerSeasonArrays {
            lineup: PlayerLineupArrays {
                pos_id: &pos_id,
                bye_week: &bye_week,
                starter_id: &starter_id,
                base_ppg: &base_ppg,
                contingent_ppg: &contingent_ppg,
            },
            ceiling_ppg: &ceiling_ppg,
            injury_prob: &injury_prob,
            breakout_prob: &breakout_prob,
        };

        let slots = RosterSlots {
            qb: 0,
            rb: 2,
            wr: 2,
            te: 0,
            flex: 1,
            superflex: 0,
            k: 0,
            dst: 0,
            bench: 1,
        };
        let waiver_ppg = [15.0, 8.0, 8.0, 6.5, 7.0, 6.5];

        // 1. Direct weekly trigger check: when starter 0 is OUT, own handcuff 6 swaps to 17.5 PPG.
        let roster_own = [0u16, 2, 3, 4, 5, 6];
        let roster_ext = [0u16, 2, 3, 4, 5, 7];

        let mut active_starter_out = vec![true; 8];
        active_starter_out[0] = false;
        let wk_own = solve_week_lineup(
            &roster_own,
            1,
            &active_starter_out,
            &players.lineup,
            &slots,
            waiver_ppg,
        );
        // Expected: RB1=17.5 (cuff 6), RB2=14.0 (2), WR1=16.0 (3), WR2=14.0 (4), FLEX=10.5 (5) = 72.0
        assert!((wk_own.total_pts - 72.0).abs() < 1e-5);

        // 2. Full-season Insurance vs Lottery comparison over 128 CRN draws.
        let week_weights = vec![1.0f32; 17];
        let base_cfg = SeasonEvalConfig {
            num_weeks: 17,
            week_weights: &week_weights,
            roster_slots: slots,
            waiver_ppg,
            lambda_bpa: 0.0,
            handcuff_mode: HandcuffMode::Neutral,
            season_draws: 128,
            seed: 2026,
            rollout_idx: 7,
        };

        let own_ins = evaluate_roster_season(
            &roster_own,
            &players,
            &SeasonEvalConfig {
                handcuff_mode: HandcuffMode::Insurance,
                ..base_cfg
            },
        );
        let ext_ins = evaluate_roster_season(
            &roster_ext,
            &players,
            &SeasonEvalConfig {
                handcuff_mode: HandcuffMode::Insurance,
                ..base_cfg
            },
        );

        let own_lot = evaluate_roster_season(
            &roster_own,
            &players,
            &SeasonEvalConfig {
                handcuff_mode: HandcuffMode::Lottery,
                ..base_cfg
            },
        );
        let ext_lot = evaluate_roster_season(
            &roster_ext,
            &players,
            &SeasonEvalConfig {
                handcuff_mode: HandcuffMode::Lottery,
                ..base_cfg
            },
        );

        // Both handcuffs deliver positive contingent EV.
        assert!(own_ins.handcuff_ev_delta > 0.5);
        assert!(ext_ins.handcuff_ev_delta > 0.5);

        // Own-starter handcuff raises floor (p10) -> Insurance prefers own handcuff.
        assert!(
            own_ins.p10_pts > ext_ins.p10_pts,
            "Own handcuff p10 ({:.3}) should exceed external handcuff p10 ({:.3})",
            own_ins.p10_pts,
            ext_ins.p10_pts
        );
        assert!(
            own_ins.handcuff_risk_adj > ext_ins.handcuff_risk_adj,
            "Insurance risk adj should favor own handcuff ({:.3} vs {:.3})",
            own_ins.handcuff_risk_adj,
            ext_ins.handcuff_risk_adj
        );

        // External handcuff raises ceiling (p90) -> Lottery prefers external handcuff.
        assert!(
            ext_lot.p90_pts > own_lot.p90_pts,
            "External handcuff p90 ({:.3}) should exceed own handcuff p90 ({:.3})",
            ext_lot.p90_pts,
            own_lot.p90_pts
        );
        assert!(
            ext_lot.handcuff_risk_adj > own_lot.handcuff_risk_adj,
            "Lottery risk adj should favor external handcuff ({:.3} vs {:.3})",
            ext_lot.handcuff_risk_adj,
            own_lot.handcuff_risk_adj
        );

        // Verify exact decomposition invariant (zero double-counting).
        let reconstructed = own_ins.starting_lineup_pts
            + own_ins.bye_and_depth_delta
            + own_ins.handcuff_ev_delta
            + own_ins.upside_residual
            + own_ins.handcuff_risk_adj;
        assert!(
            (reconstructed - own_ins.expected_lineup_pts).abs() < 1e-4,
            "Decomposition mismatch: {reconstructed} vs {}",
            own_ins.expected_lineup_pts
        );
    }

    #[test]
    fn calibrate_waiver_ppg_is_strictly_positive_and_realistic() {
        // Build a synthetic 240-player pool for a 12-team 16-round league.
        let mut pos_id = Vec::new();
        let mut base_ppg = Vec::new();
        let mut consensus_adp = Vec::new();

        let counts = [(POS_QB, 32, 23.0, 0.30), (POS_RB, 70, 21.0, 0.22), (POS_WR, 78, 21.5, 0.20), (POS_TE, 28, 16.0, 0.35), (POS_K, 16, 9.5, 0.15), (POS_DST, 16, 9.0, 0.15)];
        let mut adp = 1.0f32;
        for (pos, count, top_ppg, decay) in counts {
            for i in 0..count {
                pos_id.push(pos);
                base_ppg.push((top_ppg - (i as f32) * decay).max(1.0));
                consensus_adp.push(adp);
                adp += 1.0;
            }
        }

        let slots = RosterSlots {
            qb: 1,
            rb: 2,
            wr: 2,
            te: 1,
            flex: 1,
            superflex: 0,
            k: 1,
            dst: 1,
            bench: 7,
        };

        let waiver = calibrate_waiver_ppg(
            &pos_id,
            &base_ppg,
            &consensus_adp,
            12,
            &slots,
            &DraftMask::new(),
        );

        for pos in 0..NUM_POSITIONS {
            assert!(
                waiver[pos].is_finite() && waiver[pos] > 0.0,
                "waiver[{pos}] must be finite and > 0, got {}",
                waiver[pos]
            );
        }
        // QB waiver floor should be realistic (well below elite QB1 ~23 and above 10).
        assert!(waiver[POS_QB as usize] > 10.0 && waiver[POS_QB as usize] < 21.0);
        // Empty catalog fallback must also remain strictly positive.
        let empty = calibrate_waiver_ppg(&[], &[], &[], 12, &slots, &DraftMask::new());
        for pos in 0..NUM_POSITIONS {
            assert!(empty[pos] > 0.0 && empty[pos].is_finite());
        }
    }

    #[test]
    fn upside_residual_excludes_starters_and_scales_with_lambda() {
        // 1 RB slot: player 0 (RB1, 18.0 base, 25.0 ceiling, breakout 0.5) is starter -> excluded.
        // player 1 (RB2, 9.0 base, 22.0 ceiling, breakout 0.25) is bench -> gain = 22.0 - 18.0 = 4.0.
        // Expected upside_residual = lambda_bpa * (0.25 * 4.0) = lambda_bpa * 1.0.
        let pos_id = vec![POS_RB, POS_RB];
        let bye_week = vec![0, 0];
        let starter_id = vec![-1, -1];
        let base_ppg = vec![18.0, 9.0];
        let contingent_ppg = vec![18.0, 9.0];
        let ceiling_ppg = vec![25.0, 22.0];
        let injury_prob = vec![0.0, 0.0];
        let breakout_prob = vec![0.5, 0.25];

        let players = PlayerSeasonArrays {
            lineup: PlayerLineupArrays {
                pos_id: &pos_id,
                bye_week: &bye_week,
                starter_id: &starter_id,
                base_ppg: &base_ppg,
                contingent_ppg: &contingent_ppg,
            },
            ceiling_ppg: &ceiling_ppg,
            injury_prob: &injury_prob,
            breakout_prob: &breakout_prob,
        };

        let slots = RosterSlots {
            qb: 0,
            rb: 1,
            wr: 0,
            te: 0,
            flex: 0,
            superflex: 0,
            k: 0,
            dst: 0,
            bench: 1,
        };
        let week_weights = [1.0f32; 4];
        let cfg = SeasonEvalConfig {
            num_weeks: 4,
            week_weights: &week_weights,
            roster_slots: slots,
            waiver_ppg: [15.0, 8.0, 8.0, 6.5, 7.0, 6.5],
            lambda_bpa: 0.20,
            handcuff_mode: HandcuffMode::Neutral,
            season_draws: 4,
            seed: 99,
            rollout_idx: 0,
        };

        let res = evaluate_roster_season(&[0, 1], &players, &cfg);
        assert!((res.upside_residual - 0.20).abs() < 1e-6);
        assert!((res.expected_lineup_pts - 18.20).abs() < 1e-6);
    }
}
