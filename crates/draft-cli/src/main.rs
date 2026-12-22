//! Native CLI sharing `draft-sim-core` (`parallel` feature) for format discovery,
//! `waiver_ppg` calibration, LP parity verification, and CRN parity checks.

use std::fs;
use std::path::PathBuf;

use clap::{Parser, Subcommand};
use draft_sim_core::bitset::DraftMask;
use draft_sim_core::catalog::CompiledCatalog;
use draft_sim_core::lineup::{calibrate_waiver_ppg, solve_week_lineup, PlayerLineupArrays};
use draft_sim_core::prng::Rng;
use draft_sim_core::rollout::evaluate_draft_state;
use draft_sim_core::types::{
    Catalog, DraftState, HandcuffMode, LeagueFormat, RosterSlots, ScoringSettings, SimConfig,
    NUM_POSITIONS, POS_DST, POS_K, POS_QB, POS_RB, POS_TE, POS_WR,
};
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
    }
    Ok(())
}
