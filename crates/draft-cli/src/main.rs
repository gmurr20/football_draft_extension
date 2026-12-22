//! Native CLI sharing `draft-sim-core` (`parallel` feature) for format discovery,
//! `waiver_ppg` calibration, LP parity verification, and CRN parity checks.

use std::collections::BTreeMap;
use std::fs;
use std::path::PathBuf;

use clap::{Parser, Subcommand};
use draft_sim_core::bitset::{DraftMask, MAX_PLAYERS};
use draft_sim_core::catalog::CompiledCatalog;
use draft_sim_core::lineup::{
    calibrate_waiver_ppg, evaluate_roster_season, solve_week_lineup, PlayerLineupArrays,
    PlayerSeasonArrays, SeasonEvalConfig,
};
use draft_sim_core::opponent;
use draft_sim_core::prng::Rng;
use draft_sim_core::rollout::{evaluate_draft_state, pick_user_truth_player};
use draft_sim_core::snake;
use draft_sim_core::types::{
    Catalog, DraftState, HandcuffMode, LeagueFormat, RosterSlots, ScoringSettings, SimConfig,
    NUM_POSITIONS, POS_DST, POS_K, POS_QB, POS_RB, POS_TE, POS_WR,
};
use rayon::prelude::*;
use serde::Serialize;

#[derive(Debug, Parser)]
#[command(name = "draft-cli", about = "Draft Copilot offline CLI")]
struct Cli {
    #[command(subcommand)]
    command: Commands,
}

#[derive(Debug, Subcommand)]
enum Commands {
    /// Validate catalog and league fixture compilation.
    Validate {
        #[arg(long, default_value = "data/sample-catalog.json")]
        catalog: PathBuf,
        #[arg(long, default_value = "data/leagues/espn-12tm-ppr-1k.json")]
        league: PathBuf,
    },
    /// Emit deterministic weekly lineup solver parity cases across PPR, 3WR/2FLEX Half-PPR,
    /// and Superflex + 0.5 TEP formats for `python-prep/verify_lp_parity.py`.
    LineupParity {
        #[arg(long, default_value = "data/sample-catalog.json")]
        catalog: PathBuf,
        #[arg(long, default_value = "data/leagues/espn-12tm-ppr-1k.json")]
        league: PathBuf,
        #[arg(long, default_value_t = 20)]
        cases: usize,
        #[arg(long, default_value_t = 20260815)]
        seed: u64,
    },
    /// Run a deterministic CRN full-board evaluation and emit SimEvaluationOutput JSON to stdout.
    CrnEval {
        #[arg(long, default_value = "data/sample-catalog.json")]
        catalog: PathBuf,
        #[arg(long, default_value = "data/leagues/espn-12tm-ppr-1k.json")]
        league: PathBuf,
        #[arg(long, default_value_t = 42)]
        seed: u64,
        #[arg(long, default_value_t = 120)]
        rollouts: u32,
        #[arg(long)]
        user_slot: Option<u8>,
        #[arg(long, default_value_t = 1)]
        state_seq: u64,
    },
    /// Run Pre-Draft Format Discovery simulating full drafts in parallel via rayon.
    Discover {
        #[arg(long, default_value = "data/sample-catalog.json")]
        catalog: PathBuf,
        #[arg(long, default_value = "data/leagues/espn-12tm-ppr-1k.json")]
        league: PathBuf,
        #[arg(long, default_value_t = 500)]
        drafts: u32,
        #[arg(long, default_value_t = 42)]
        seed: u64,
        #[arg(long)]
        slot: Option<u8>,
        #[arg(long, default_value_t = false)]
        all_slots: bool,
        #[arg(long)]
        out_json: Option<PathBuf>,
    },
}

#[derive(Debug, Serialize)]
struct ParityPayload {
    cases: Vec<ParityCase>,
}

#[derive(Debug, Serialize)]
struct ParityCase {
    name: String,
    roster_slots: RosterSlots,
    waiver_ppg: [f32; NUM_POSITIONS],
    weeks: Vec<ParityWeek>,
}

#[derive(Debug, Serialize)]
struct ParityWeek {
    week: u8,
    weight: f32,
    rust_score: f32,
    players: Vec<ParityPlayer>,
}

#[derive(Debug, Serialize)]
struct ParityPlayer {
    pos_id: u8,
    bye_week: u8,
    active: bool,
    starter_active: bool,
    base_ppg: f32,
    contingent_ppg: Option<f32>,
}

struct ParityFormatSpec {
    label: &'static str,
    slots: RosterSlots,
    scoring: ScoringSettings,
}

fn build_three_formats(base_league: &LeagueFormat) -> [ParityFormatSpec; 3] {
    let ppr_scoring = base_league.scoring;
    let ppr_slots = base_league.roster_slots;

    let mut half_ppr_scoring = base_league.scoring;
    half_ppr_scoring.rec_pts = 0.5;
    half_ppr_scoring.rec_rb_bonus = 0.0;
    half_ppr_scoring.rec_wr_bonus = 0.0;
    half_ppr_scoring.rec_te_bonus = 0.0;
    let half_ppr_slots = RosterSlots {
        qb: 1,
        rb: 2,
        wr: 3,
        te: 1,
        flex: 2,
        superflex: 0,
        k: 0,
        dst: 0,
        bench: 7,
    };

    let mut sflex_tep_scoring = base_league.scoring;
    sflex_tep_scoring.rec_pts = 1.0;
    sflex_tep_scoring.rec_rb_bonus = 0.0;
    sflex_tep_scoring.rec_wr_bonus = 0.0;
    sflex_tep_scoring.rec_te_bonus = 0.5;
    let sflex_tep_slots = RosterSlots {
        qb: 1,
        rb: 2,
        wr: 2,
        te: 1,
        flex: 1,
        superflex: 1,
        k: 0,
        dst: 0,
        bench: 8,
    };

    [
        ParityFormatSpec {
            label: "PPR Standard",
            slots: ppr_slots,
            scoring: ppr_scoring,
        },
        ParityFormatSpec {
            label: "3WR/2FLEX Half-PPR",
            slots: half_ppr_slots,
            scoring: half_ppr_scoring,
        },
        ParityFormatSpec {
            label: "Superflex + TEP",
            slots: sflex_tep_slots,
            scoring: sflex_tep_scoring,
        },
    ]
}

fn sample_unique_indices(rng: &mut Rng, pool: &[u16], count: usize) -> Vec<u16> {
    if pool.is_empty() || count == 0 {
        return Vec::new();
    }
    let mut copy = pool.to_vec();
    let take = count.min(copy.len());
    for i in 0..take {
        let remaining = copy.len() - i;
        let pick = i + ((rng.next_u64() as usize) % remaining);
        copy.swap(i, pick);
    }
    copy.truncate(take);
    copy
}

fn push_unique(vec: &mut Vec<u16>, id: u16) {
    if !vec.contains(&id) {
        vec.push(id);
    }
}

fn run_lineup_parity(
    catalog_path: &PathBuf,
    league_path: &PathBuf,
    cases_per_format: usize,
    seed: u64,
) -> Result<(), Box<dyn std::error::Error>> {
    let cat_raw = fs::read_to_string(catalog_path)?;
    let lg_raw = fs::read_to_string(league_path)?;
    let catalog: Catalog = serde_json::from_str(&cat_raw)?;
    let base_league: LeagueFormat = serde_json::from_str(&lg_raw)?;

    let n_players = catalog.players.len();
    let all_ids: Vec<u16> = (0..n_players).map(|i| i as u16).collect();
    let handcuff_ids: Vec<u16> = catalog
        .players
        .iter()
        .enumerate()
        .filter_map(|(i, p)| if p.starter_id >= 0 { Some(i as u16) } else { None })
        .collect();
    let mut by_pos: [Vec<u16>; NUM_POSITIONS] = Default::default();
    for (i, p) in catalog.players.iter().enumerate() {
        let pos = p.pos_id as usize;
        if pos < NUM_POSITIONS {
            by_pos[pos].push(i as u16);
        }
    }

    const CANDIDATE_WEEKS: [u8; 9] = [5, 6, 7, 10, 11, 14, 15, 16, 17];
    let formats = build_three_formats(&base_league);
    let mut all_cases = Vec::with_capacity(formats.len() * cases_per_format);

    for (fmt_idx, fmt) in formats.iter().enumerate() {
        let mut fmt_league = base_league.clone();
        fmt_league.roster_slots = fmt.slots;
        fmt_league.scoring = fmt.scoring;

        let compiled = CompiledCatalog::compile(&catalog, &fmt_league);
        let waiver_ppg = calibrate_waiver_ppg(
            &compiled.pos_id,
            &compiled.base_ppg,
            &compiled.consensus_adp,
            fmt_league.num_teams,
            &fmt.slots,
            &DraftMask::new(),
        );
        let lineup_arrays = PlayerLineupArrays {
            pos_id: &compiled.pos_id,
            bye_week: &compiled.bye_week,
            starter_id: &compiled.starter_id,
            base_ppg: &compiled.base_ppg,
            contingent_ppg: &compiled.contingent_ppg,
        };

        let mut rng = Rng::from_seed_stream(seed, fmt_idx as u64, 0x5041_5249_5459);

        for case_idx in 0..cases_per_format {
            let roster_ids: Vec<u16> = match case_idx {
                0 => Vec::new(), // Edge case 0: empty roster (pure waiver padding)
                1 => {
                    // Edge case 1: coupled own-starter + handcuff + external lottery handcuff
                    let mut chosen = Vec::new();
                    for hc in sample_unique_indices(&mut rng, &handcuff_ids, 4) {
                        push_unique(&mut chosen, hc);
                        let sid = compiled.starter_id[hc as usize];
                        if chosen.len() < 6 && sid >= 0 {
                            push_unique(&mut chosen, sid as u16);
                        }
                    }
                    for pos in [
                        POS_QB as usize,
                        POS_RB as usize,
                        POS_WR as usize,
                        POS_TE as usize,
                        POS_K as usize,
                        POS_DST as usize,
                    ] {
                        let pool_len = by_pos[pos].len().min(24);
                        if pool_len > 0 {
                            let idx = (rng.next_u64() as usize) % pool_len;
                            push_unique(&mut chosen, by_pos[pos][idx]);
                        }
                    }
                    chosen
                }
                2 => {
                    // Edge case 2: sub-waiver deep bench mixed with elite starters
                    let top_pool = &all_ids[..all_ids.len().min(30)];
                    let bot_start = all_ids.len().saturating_sub(60);
                    let bot_pool = &all_ids[bot_start..];
                    let mut chosen = sample_unique_indices(&mut rng, top_pool, 3);
                    for id in sample_unique_indices(&mut rng, bot_pool, 12) {
                        push_unique(&mut chosen, id);
                    }
                    chosen
                }
                _ => {
                    let roster_size = 4 + ((rng.next_u64() as usize) % 15);
                    let mut chosen = sample_unique_indices(&mut rng, &all_ids, roster_size);
                    if !handcuff_ids.is_empty() && rng.next_f32() < 0.7 {
                        let hc = handcuff_ids[(rng.next_u64() as usize) % handcuff_ids.len()];
                        push_unique(&mut chosen, hc);
                        if rng.next_f32() < 0.5 {
                            let sid = compiled.starter_id[hc as usize];
                            if sid >= 0 {
                                push_unique(&mut chosen, sid as u16);
                            }
                        }
                    }
                    chosen.sort_unstable();
                    chosen
                }
            };

            // Sample 6 distinct weeks per case.
            let mut week_pool = CANDIDATE_WEEKS;
            for i in 0..6 {
                let rem = week_pool.len() - i;
                let pick = i + ((rng.next_u64() as usize) % rem);
                week_pool.swap(i, pick);
            }

            let mut weeks = Vec::with_capacity(6);
            for &week in &week_pool[..6] {
                let weight = fmt_league
                    .week_weights
                    .get((week as usize).saturating_sub(1))
                    .copied()
                    .unwrap_or(1.0);

                // Draw availability for all rostered players and their linked starters.
                let mut active = vec![true; n_players];
                let mut drawn = vec![false; n_players];
                for &pid in &roster_ids {
                    let idx = pid as usize;
                    if !drawn[idx] {
                        let out_prob = (compiled.injury_prob[idx] * 2.5).max(0.18).min(0.85);
                        active[idx] = rng.next_f32() >= out_prob;
                        drawn[idx] = true;
                    }
                    let sid = compiled.starter_id[idx];
                    if sid >= 0 {
                        let sidx = sid as usize;
                        if sidx < n_players && !drawn[sidx] {
                            let out_prob = (compiled.injury_prob[sidx] * 2.5).max(0.18).min(0.85);
                            active[sidx] = rng.next_f32() >= out_prob;
                            drawn[sidx] = true;
                        }
                    }
                }

                let res = solve_week_lineup(
                    &roster_ids,
                    week,
                    &active,
                    &lineup_arrays,
                    &fmt.slots,
                    waiver_ppg,
                );

                let players: Vec<ParityPlayer> = roster_ids
                    .iter()
                    .map(|&pid| {
                        let idx = pid as usize;
                        let sid = compiled.starter_id[idx];
                        let (starter_active, contingent_ppg) = if sid >= 0 && (sid as usize) < n_players {
                            (active[sid as usize], Some(compiled.contingent_ppg[idx]))
                        } else {
                            (true, None)
                        };
                        ParityPlayer {
                            pos_id: compiled.pos_id[idx],
                            bye_week: compiled.bye_week[idx],
                            active: active[idx],
                            starter_active,
                            base_ppg: compiled.base_ppg[idx],
                            contingent_ppg,
                        }
                    })
                    .collect();

                weeks.push(ParityWeek {
                    week,
                    weight,
                    rust_score: res.total_pts,
                    players,
                });
            }

            all_cases.push(ParityCase {
                name: format!("{} case-{}", fmt.label, case_idx),
                roster_slots: fmt.slots,
                waiver_ppg,
                weeks,
            });
        }
    }

    let payload = ParityPayload { cases: all_cases };
    serde_json::to_writer(std::io::stdout(), &payload)?;
    println!();
    Ok(())
}

fn run_crn_eval(
    catalog_path: &PathBuf,
    league_path: &PathBuf,
    seed: u64,
    rollouts: u32,
    user_slot: Option<u8>,
    state_seq: u64,
) -> Result<(), Box<dyn std::error::Error>> {
    let cat_raw = fs::read_to_string(catalog_path)?;
    let lg_raw = fs::read_to_string(league_path)?;
    let catalog: Catalog = serde_json::from_str(&cat_raw)?;
    let league: LeagueFormat = serde_json::from_str(&lg_raw)?;

    let draft_state = DraftState {
        draft_id: format!("cli-crn-eval-{}", league.league_id),
        user_slot: user_slot.unwrap_or(league.default_user_slot),
        picks: Vec::new(),
        host_board_order: Vec::new(),
    };
    let sim_config = SimConfig {
        num_rollouts: rollouts,
        season_draws_per_rollout: 2,
        root_candidate_limit: 12,
        lambda_bpa: 0.15,
        handcuff_mode: HandcuffMode::Neutral,
        seat_espn_weights: vec![0.5; league.num_teams as usize],
        waiver_ppg_override: None,
    };

    let output = evaluate_draft_state(
        &catalog,
        &league,
        &draft_state,
        &sim_config,
        seed,
        state_seq,
    );
    serde_json::to_writer(std::io::stdout(), &output)?;
    println!();
    Ok(())
}

const STREAM_DISCOVER_OPP: u64 = 0x4449_5343_4F56_0001;

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct BuildArchetypeSummary {
    archetype: String,
    count: u32,
    share_pct: f32,
    mean_expected_lineup_pts: f32,
}

#[derive(Debug, Serialize)]
struct FlexPosSplitPct {
    #[serde(rename = "RB")]
    rb: f32,
    #[serde(rename = "WR")]
    wr: f32,
    #[serde(rename = "TE")]
    te: f32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct DiscoveryReport {
    league_id: String,
    num_teams: u8,
    slot: u8,
    drafts_simulated: u32,
    seed: u64,
    calibrated_waiver_ppg: [f32; NUM_POSITIONS],
    winning_build_archetypes: Vec<BuildArchetypeSummary>,
    flex_pos_split_pct: FlexPosSplitPct,
    mean_season_lineup_pts: f32,
    p10_pts: f32,
    p90_pts: f32,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
struct MultiSlotDiscoveryReport {
    league_id: String,
    num_teams: u8,
    drafts_per_slot: u32,
    total_drafts_simulated: u32,
    seed: u64,
    calibrated_waiver_ppg: [f32; NUM_POSITIONS],
    winning_build_archetypes: Vec<BuildArchetypeSummary>,
    flex_pos_split_pct: FlexPosSplitPct,
    mean_season_lineup_pts: f32,
    p10_pts: f32,
    p90_pts: f32,
    slots: Vec<DiscoveryReport>,
}

struct SingleDraftOutcome {
    archetype: String,
    expected_lineup_pts: f32,
    flex_pos_starts: [u32; 3],
}

#[inline]
fn pos_code(pos_id: u8) -> &'static str {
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
fn round_decimals(v: f64, decimals: i32) -> f32 {
    if !v.is_finite() {
        return 0.0;
    }
    let scale = 10f64.powi(decimals);
    ((v * scale).round() / scale) as f32
}

fn sorted_percentile(sorted: &[f32], q: f32) -> f32 {
    if sorted.is_empty() {
        return 0.0;
    }
    if sorted.len() == 1 {
        return sorted[0];
    }
    let pos = q.clamp(0.0, 1.0) * ((sorted.len() - 1) as f32);
    let lo = pos.floor() as usize;
    let hi = pos.ceil() as usize;
    if lo == hi {
        sorted[lo]
    } else {
        let frac = pos - (lo as f32);
        sorted[lo] + frac * (sorted[hi] - sorted[lo])
    }
}

fn aggregate_outcomes(
    outcomes: &[SingleDraftOutcome],
) -> (Vec<BuildArchetypeSummary>, FlexPosSplitPct, f32, f32, f32) {
    let total_drafts = outcomes.len().max(1);
    let mut arch_map: BTreeMap<&str, (u32, f64)> = BTreeMap::new();
    let mut flex_totals = [0u64; 3];
    let mut scores: Vec<f32> = Vec::with_capacity(outcomes.len());
    let mut sum_scores = 0.0f64;

    for o in outcomes {
        let entry = arch_map.entry(o.archetype.as_str()).or_insert((0, 0.0));
        entry.0 += 1;
        entry.1 += o.expected_lineup_pts as f64;
        for i in 0..3 {
            flex_totals[i] += o.flex_pos_starts[i] as u64;
        }
        scores.push(o.expected_lineup_pts);
        sum_scores += o.expected_lineup_pts as f64;
    }

    let mut archetypes: Vec<BuildArchetypeSummary> = arch_map
        .into_iter()
        .map(|(arch, (count, sum_pts))| BuildArchetypeSummary {
            archetype: arch.to_string(),
            count,
            share_pct: round_decimals((count as f64 / total_drafts as f64) * 100.0, 2),
            mean_expected_lineup_pts: round_decimals(sum_pts / (count as f64), 3),
        })
        .collect();

    archetypes.sort_by(|a, b| {
        b.count
            .cmp(&a.count)
            .then_with(|| b.mean_expected_lineup_pts.total_cmp(&a.mean_expected_lineup_pts))
            .then_with(|| a.archetype.cmp(&b.archetype))
    });
    archetypes.truncate(5);

    let flex_sum = flex_totals[0] + flex_totals[1] + flex_totals[2];
    let flex_pos_split_pct = if flex_sum > 0 {
        let denom = flex_sum as f64;
        FlexPosSplitPct {
            rb: round_decimals((flex_totals[0] as f64 / denom) * 100.0, 2),
            wr: round_decimals((flex_totals[1] as f64 / denom) * 100.0, 2),
            te: round_decimals((flex_totals[2] as f64 / denom) * 100.0, 2),
        }
    } else {
        FlexPosSplitPct {
            rb: 0.0,
            wr: 0.0,
            te: 0.0,
        }
    };

    scores.sort_unstable_by(|a, b| a.total_cmp(b));
    let mean_pts = round_decimals(sum_scores / (total_drafts as f64), 3);
    let p10_pts = round_decimals(sorted_percentile(&scores, 0.10) as f64, 3);
    let p90_pts = round_decimals(sorted_percentile(&scores, 0.90) as f64, 3);

    (archetypes, flex_pos_split_pct, mean_pts, p10_pts, p90_pts)
}

fn simulate_slot_drafts(
    compiled: &CompiledCatalog,
    league: &LeagueFormat,
    prelocked: &snake::PrelockedKeepers,
    base_pos_counts: &[[u8; NUM_POSITIONS]],
    host_ranks: &[f32],
    waiver_ppg: [f32; NUM_POSITIONS],
    user_slot: u8,
    drafts: u32,
    seed: u64,
) -> Vec<SingleDraftOutcome> {
    let num_teams = (league.num_teams as usize).max(1);
    let total_rounds = league.roster_slots.total_rounds();
    let total_picks = num_teams * total_rounds;
    let is_snake = snake::is_snake_draft(&league.draft_type);
    let user_slot_usize = (user_slot as usize).min(num_teams.saturating_sub(1));
    let slot_seed = seed ^ ((user_slot as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15));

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

    (0..drafts)
        .into_par_iter()
        .map(|draft_idx| {
            let mut mask = prelocked.drafted_mask;
            let mut team_rosters = prelocked.team_rosters.clone();
            let mut team_pos_counts = base_pos_counts.to_vec();
            let mut early_rounds: [Option<u8>; 4] = [None; 4];

            for pick_idx in 0..total_picks {
                let (round_0, slot) = snake::slot_for_pick(
                    pick_idx,
                    num_teams,
                    is_snake,
                    league.third_round_reversal,
                );

                if let Some(keeper_pid) = prelocked.keeper_pick_map[pick_idx] {
                    if slot == user_slot_usize && round_0 < 4 {
                        let idx = keeper_pid as usize;
                        if idx < compiled.num_players {
                            early_rounds[round_0] = Some(compiled.pos_id[idx]);
                        }
                    }
                    continue;
                }

                let picked = if slot == user_slot_usize {
                    pick_user_truth_player(
                        &mask,
                        &team_rosters[user_slot_usize],
                        compiled,
                        &league.roster_slots,
                        waiver_ppg,
                        0.15,
                        None,
                    )
                } else {
                    let mut rng = Rng::from_crn_key(
                        slot_seed,
                        draft_idx as u64,
                        STREAM_DISCOVER_OPP,
                        pick_idx as u64,
                    );
                    opponent::pick_opponent_player(
                        &mask,
                        compiled,
                        host_ranks,
                        0.50,
                        &team_pos_counts[slot],
                        &league.roster_slots,
                        round_0,
                        total_rounds,
                        &mut rng,
                    )
                };

                if let Some(pid) = picked {
                    let idx = pid as usize;
                    mask.insert(idx);
                    team_rosters[slot].push(pid);
                    let pos = compiled.pos_id[idx] as usize;
                    if pos < NUM_POSITIONS {
                        team_pos_counts[slot][pos] = team_pos_counts[slot][pos].saturating_add(1);
                    }
                    if slot == user_slot_usize && round_0 < 4 {
                        early_rounds[round_0] = Some(compiled.pos_id[idx]);
                    }
                }
            }

            let eval = evaluate_roster_season(
                &team_rosters[user_slot_usize],
                &season_arrays,
                &SeasonEvalConfig {
                    num_weeks: league.num_weeks,
                    week_weights: &league.week_weights,
                    roster_slots: league.roster_slots,
                    waiver_ppg,
                    lambda_bpa: 0.15,
                    handcuff_mode: HandcuffMode::Neutral,
                    season_draws: 2,
                    seed: slot_seed,
                    rollout_idx: draft_idx,
                },
            );

            let archetype = early_rounds
                .iter()
                .filter_map(|p| p.map(pos_code))
                .collect::<Vec<_>>()
                .join("-");

            SingleDraftOutcome {
                archetype,
                expected_lineup_pts: eval.expected_lineup_pts,
                flex_pos_starts: eval.flex_pos_starts,
            }
        })
        .collect()
}

fn print_discovery_summary(
    league: &LeagueFormat,
    slot_label: &str,
    drafts_simulated: u32,
    seed: u64,
    waiver_ppg: [f32; NUM_POSITIONS],
    archetypes: &[BuildArchetypeSummary],
    flex_split: &FlexPosSplitPct,
    mean_pts: f32,
    p10_pts: f32,
    p90_pts: f32,
) {
    eprintln!("=== Draft Copilot Pre-Draft Format Discovery ===");
    eprintln!(
        "League: {} ({}) | Teams: {} | Slot: {} | Drafts: {} | Seed: {}",
        league.name, league.league_id, league.num_teams, slot_label, drafts_simulated, seed
    );
    eprintln!(
        "Calibrated Waiver PPG [QB, RB, WR, TE, K, DST]: [{:.2}, {:.2}, {:.2}, {:.2}, {:.2}, {:.2}]",
        waiver_ppg[0], waiver_ppg[1], waiver_ppg[2], waiver_ppg[3], waiver_ppg[4], waiver_ppg[5]
    );
    eprintln!(
        "Season Lineup PPG J(R): mean={:.3} | p10={:.3} | p90={:.3}",
        mean_pts, p10_pts, p90_pts
    );
    eprintln!(
        "Weekly FLEX Start Split: RB={:.2}% | WR={:.2}% | TE={:.2}%",
        flex_split.rb, flex_split.wr, flex_split.te
    );
    eprintln!("Top Early-Round (R1-R4) Winning Build Archetypes:");
    for (rank, arch) in archetypes.iter().enumerate() {
        eprintln!(
            "  {}. {:<16} {:>4} ({:>5.2}%) | mean J(R) = {:.3} PPG",
            rank + 1,
            arch.archetype,
            arch.count,
            arch.share_pct,
            arch.mean_expected_lineup_pts
        );
    }
}

fn run_discover(
    catalog_path: &PathBuf,
    league_path: &PathBuf,
    drafts: u32,
    seed: u64,
    slot_arg: Option<u8>,
    all_slots: bool,
    out_json: Option<&PathBuf>,
) -> Result<(), Box<dyn std::error::Error>> {
    let cat_raw = fs::read_to_string(catalog_path)?;
    let lg_raw = fs::read_to_string(league_path)?;
    let catalog: Catalog = serde_json::from_str(&cat_raw)?;
    let league: LeagueFormat = serde_json::from_str(&lg_raw)?;

    let drafts = drafts.max(1);
    let compiled = CompiledCatalog::compile(&catalog, &league);
    let num_teams = (league.num_teams as usize).max(1);
    let player_limit = compiled.num_players.min(MAX_PLAYERS);
    let prelocked = snake::prelock_keepers(&league, player_limit);

    let mut base_pos_counts = vec![[0u8; NUM_POSITIONS]; num_teams];
    for (slot, roster) in prelocked.team_rosters.iter().enumerate() {
        for &pid in roster {
            let idx = pid as usize;
            if idx < compiled.num_players {
                let pos = compiled.pos_id[idx] as usize;
                if pos < NUM_POSITIONS {
                    base_pos_counts[slot][pos] = base_pos_counts[slot][pos].saturating_add(1);
                }
            }
        }
    }

    let raw_waiver = calibrate_waiver_ppg(
        &compiled.pos_id,
        &compiled.base_ppg,
        &compiled.consensus_adp,
        league.num_teams,
        &league.roster_slots,
        &prelocked.drafted_mask,
    );
    let mut calibrated_waiver_ppg = [0.0f32; NUM_POSITIONS];
    for i in 0..NUM_POSITIONS {
        calibrated_waiver_ppg[i] = round_decimals(raw_waiver[i] as f64, 3);
    }
    let host_ranks = compiled.host_ranks(&[]);

    let json_output = if all_slots {
        let mut slot_reports = Vec::with_capacity(num_teams);
        let mut all_outcomes = Vec::with_capacity(num_teams * (drafts as usize));

        for s in 0..league.num_teams {
            let outcomes = simulate_slot_drafts(
                &compiled,
                &league,
                &prelocked,
                &base_pos_counts,
                &host_ranks,
                raw_waiver,
                s,
                drafts,
                seed,
            );
            let (archetypes, flex_split, mean_pts, p10_pts, p90_pts) =
                aggregate_outcomes(&outcomes);
            slot_reports.push(DiscoveryReport {
                league_id: league.league_id.clone(),
                num_teams: league.num_teams,
                slot: s,
                drafts_simulated: drafts,
                seed,
                calibrated_waiver_ppg,
                winning_build_archetypes: archetypes,
                flex_pos_split_pct: flex_split,
                mean_season_lineup_pts: mean_pts,
                p10_pts,
                p90_pts,
            });
            all_outcomes.extend(outcomes);
        }

        let (archetypes, flex_split, mean_pts, p10_pts, p90_pts) =
            aggregate_outcomes(&all_outcomes);
        let total_drafts = drafts * (league.num_teams as u32);
        print_discovery_summary(
            &league,
            &format!("all (0..{})", league.num_teams.saturating_sub(1)),
            total_drafts,
            seed,
            calibrated_waiver_ppg,
            &archetypes,
            &flex_split,
            mean_pts,
            p10_pts,
            p90_pts,
        );

        let report = MultiSlotDiscoveryReport {
            league_id: league.league_id.clone(),
            num_teams: league.num_teams,
            drafts_per_slot: drafts,
            total_drafts_simulated: total_drafts,
            seed,
            calibrated_waiver_ppg,
            winning_build_archetypes: archetypes,
            flex_pos_split_pct: flex_split,
            mean_season_lineup_pts: mean_pts,
            p10_pts,
            p90_pts,
            slots: slot_reports,
        };
        serde_json::to_string_pretty(&report)?
    } else {
        let user_slot = slot_arg
            .unwrap_or(league.default_user_slot)
            .min(league.num_teams.saturating_sub(1));
        let outcomes = simulate_slot_drafts(
            &compiled,
            &league,
            &prelocked,
            &base_pos_counts,
            &host_ranks,
            raw_waiver,
            user_slot,
            drafts,
            seed,
        );
        let (archetypes, flex_split, mean_pts, p10_pts, p90_pts) = aggregate_outcomes(&outcomes);
        print_discovery_summary(
            &league,
            &format!("{user_slot} (pick #{})", user_slot + 1),
            drafts,
            seed,
            calibrated_waiver_ppg,
            &archetypes,
            &flex_split,
            mean_pts,
            p10_pts,
            p90_pts,
        );

        let report = DiscoveryReport {
            league_id: league.league_id.clone(),
            num_teams: league.num_teams,
            slot: user_slot,
            drafts_simulated: drafts,
            seed,
            calibrated_waiver_ppg,
            winning_build_archetypes: archetypes,
            flex_pos_split_pct: flex_split,
            mean_season_lineup_pts: mean_pts,
            p10_pts,
            p90_pts,
        };
        serde_json::to_string_pretty(&report)?
    };

    if let Some(path) = out_json {
        if let Some(parent) = path.parent() {
            if !parent.as_os_str().is_empty() {
                fs::create_dir_all(parent)?;
            }
        }
        fs::write(path, format!("{json_output}\n"))?;
    }
    println!("{json_output}");
    Ok(())
}

fn main() -> Result<(), Box<dyn std::error::Error>> {
    let cli = Cli::parse();
    match cli.command {
        Commands::Validate { catalog, league } => {
            let cat_raw = fs::read_to_string(&catalog)?;
            let lg_raw = fs::read_to_string(&league)?;
            let cat: Catalog = serde_json::from_str(&cat_raw)?;
            let lg: LeagueFormat = serde_json::from_str(&lg_raw)?;
            let compiled = CompiledCatalog::compile(&cat, &lg);
            println!(
                "Validated '{}' ({} players) against '{}' ({} teams, {} rounds).",
                cat.source,
                compiled.num_players,
                lg.name,
                lg.num_teams,
                lg.roster_slots.total_rounds()
            );
        }
        Commands::LineupParity {
            catalog,
            league,
            cases,
            seed,
        } => {
            run_lineup_parity(&catalog, &league, cases, seed)?;
        }
        Commands::CrnEval {
            catalog,
            league,
            seed,
            rollouts,
            user_slot,
            state_seq,
        } => {
            run_crn_eval(&catalog, &league, seed, rollouts, user_slot, state_seq)?;
        }
        Commands::Discover {
            catalog,
            league,
            drafts,
            seed,
            slot,
            all_slots,
            out_json,
        } => {
            run_discover(
                &catalog,
                &league,
                drafts,
                seed,
                slot,
                all_slots,
                out_json.as_ref(),
            )?;
        }
    }
    Ok(())
}
