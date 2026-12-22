//! Thin `wasm-bindgen` wrapper exposing pure math simulation entrypoints (`Phase 2`).
//!
//! Security boundary: ZERO `chrome.*`, DOM, `fetch()`, `SharedArrayBuffer`, `rayon`, or storage imports.

use std::cell::RefCell;

use draft_sim_core::catalog::CompiledCatalog;
use draft_sim_core::lineup::calibrate_waiver_ppg;
use draft_sim_core::rollout::{
    evaluate_candidates_subset, finalize_evaluation as core_finalize_evaluation,
    prune_root_candidates, CandidateRolloutSummary,
};
use draft_sim_core::snake::prelock_keepers;
use draft_sim_core::types::{Catalog, DraftState, LeagueFormat, SimConfig, NUM_POSITIONS};
use serde::Serialize;
use wasm_bindgen::prelude::*;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct InitCatalogResponse {
    num_players: usize,
    calibrated_waiver_ppg: [f32; NUM_POSITIONS],
    truth_ranks: Vec<f32>,
}

struct WorkerSimContext {
    catalog: Catalog,
    league: LeagueFormat,
    compiled: CompiledCatalog,
}

thread_local! {
    static SIM_CTX: RefCell<Option<WorkerSimContext>> = const { RefCell::new(None) };
}

#[inline]
fn sanitize_waiver(waiver: [f32; NUM_POSITIONS]) -> [f32; NUM_POSITIONS] {
    let mut clean = [0.0f32; NUM_POSITIONS];
    for i in 0..NUM_POSITIONS {
        let v = waiver[i];
        clean[i] = if v.is_finite() { v.max(1e-3) } else { 1e-3 };
    }
    clean
}

fn init_catalog_impl(catalog_json: &str, league_json: &str) -> Result<String, String> {
    let catalog: Catalog =
        serde_json::from_str(catalog_json).map_err(|e| format!("invalid catalog JSON: {e}"))?;
    let league: LeagueFormat = serde_json::from_str(league_json)
        .map_err(|e| format!("invalid league format JSON: {e}"))?;

    let compiled = CompiledCatalog::compile(&catalog, &league);
    let prelocked = prelock_keepers(&league, compiled.num_players);
    let calibrated_waiver_ppg = sanitize_waiver(calibrate_waiver_ppg(
        &compiled.pos_id,
        &compiled.base_ppg,
        &compiled.consensus_adp,
        league.num_teams,
        &league.roster_slots,
        &prelocked.drafted_mask,
    ));

    let resp = InitCatalogResponse {
        num_players: compiled.num_players,
        calibrated_waiver_ppg,
        truth_ranks: compiled.truth_ranks.iter().map(|&r| r as f32).collect(),
    };

    SIM_CTX.with(|slot| {
        *slot.borrow_mut() = Some(WorkerSimContext {
            catalog,
            league,
            compiled,
        });
    });

    serde_json::to_string(&resp)
        .map_err(|e| format!("failed to serialize init_catalog response: {e}"))
}

fn prune_candidates_impl(draft_state_json: &str, limit: u8) -> Result<Vec<u16>, String> {
    let draft_state: DraftState = serde_json::from_str(draft_state_json)
        .map_err(|e| format!("invalid draft state JSON: {e}"))?;

    SIM_CTX.with(|slot| {
        let borrowed = slot.borrow();
        let ctx = borrowed
            .as_ref()
            .ok_or_else(|| "init_catalog must be called before prune_candidates".to_string())?;
        Ok(prune_root_candidates(
            &ctx.compiled,
            &ctx.league,
            &draft_state,
            limit as usize,
        ))
    })
}

fn evaluate_candidates_impl(
    draft_state_json: &str,
    sim_config_json: &str,
    subset_ids: &[u16],
    seed: u64,
) -> Result<String, String> {
    let draft_state: DraftState = serde_json::from_str(draft_state_json)
        .map_err(|e| format!("invalid draft state JSON: {e}"))?;
    let sim_config: SimConfig = serde_json::from_str(sim_config_json)
        .map_err(|e| format!("invalid sim config JSON: {e}"))?;

    SIM_CTX.with(|slot| {
        let borrowed = slot.borrow();
        let ctx = borrowed
            .as_ref()
            .ok_or_else(|| "init_catalog must be called before evaluate_candidates".to_string())?;
        let summaries = evaluate_candidates_subset(
            &ctx.catalog,
            &ctx.compiled,
            &ctx.league,
            &draft_state,
            &sim_config,
            subset_ids,
            seed,
        );
        serde_json::to_string(&summaries)
            .map_err(|e| format!("failed to serialize candidate summaries: {e}"))
    })
}

fn finalize_evaluation_impl(
    draft_state_json: &str,
    sim_config_json: &str,
    summaries_json: &str,
    seed: u64,
    state_seq: u32,
) -> Result<String, String> {
    let draft_state: DraftState = serde_json::from_str(draft_state_json)
        .map_err(|e| format!("invalid draft state JSON: {e}"))?;
    let sim_config: SimConfig = serde_json::from_str(sim_config_json)
        .map_err(|e| format!("invalid sim config JSON: {e}"))?;
    let summaries: Vec<CandidateRolloutSummary> = serde_json::from_str(summaries_json)
        .map_err(|e| format!("invalid summaries JSON: {e}"))?;

    SIM_CTX.with(|slot| {
        let borrowed = slot.borrow();
        let ctx = borrowed
            .as_ref()
            .ok_or_else(|| "init_catalog must be called before finalize_evaluation".to_string())?;
        let output = core_finalize_evaluation(
            &ctx.catalog,
            &ctx.compiled,
            &ctx.league,
            &draft_state,
            &sim_config,
            &summaries,
            seed,
            state_seq as u64,
        );
        serde_json::to_string(&output)
            .map_err(|e| format!("failed to serialize SimEvaluationOutput: {e}"))
    })
}

/// Initialize immutable catalog and league scoring inside this worker's WASM linear memory.
///
/// Returns JSON: `{"numPlayers": N, "calibratedWaiverPpg": [6 floats], "truthRanks": [N floats]}`.
#[wasm_bindgen]
pub fn init_catalog(catalog_json: &str, league_json: &str) -> Result<String, JsError> {
    init_catalog_impl(catalog_json, league_json).map_err(|e| JsError::new(&e))
}

/// Prune available players to the top `limit` root candidate IDs for CRN rollout fan-out.
#[wasm_bindgen]
pub fn prune_candidates(draft_state_json: &str, limit: u8) -> Result<Vec<u16>, JsError> {
    prune_candidates_impl(draft_state_json, limit).map_err(|e| JsError::new(&e))
}

/// Evaluate a partitioned subset of root candidate IDs using a shared CRN `seed`.
///
/// Returns JSON string of `Vec<CandidateRolloutSummary>`.
#[wasm_bindgen]
pub fn evaluate_candidates(
    draft_state_json: &str,
    sim_config_json: &str,
    subset_ids: &[u16],
    seed: u64,
) -> Result<String, JsError> {
    evaluate_candidates_impl(draft_state_json, sim_config_json, subset_ids, seed)
        .map_err(|e| JsError::new(&e))
}

/// Merge worker candidate rollout summaries and finalize strictly 3 ranked recommendations
/// plus `nextTurnWatchlist`.
///
/// Returns JSON string of `SimEvaluationOutput`.
#[wasm_bindgen]
pub fn finalize_evaluation(
    draft_state_json: &str,
    sim_config_json: &str,
    summaries_json: &str,
    seed: u64,
    state_seq: u32,
) -> Result<String, JsError> {
    finalize_evaluation_impl(
        draft_state_json,
        sim_config_json,
        summaries_json,
        seed,
        state_seq,
    )
    .map_err(|e| JsError::new(&e))
}

#[cfg(test)]
mod tests {
    use super::*;
    use draft_sim_core::rollout::evaluate_draft_state;
    use draft_sim_core::types::{HandcuffMode, SimEvaluationOutput};

    const SAMPLE_CATALOG_JSON: &str = include_str!("../../../data/sample-catalog.json");
    const ESPN_LEAGUE_JSON: &str = include_str!("../../../data/leagues/espn-12tm-ppr-1k.json");

    #[test]
    fn wasm_bridge_partitioned_parity_matches_core() {
        let init_json = init_catalog_impl(SAMPLE_CATALOG_JSON, ESPN_LEAGUE_JSON).unwrap();
        let init_val: serde_json::Value = serde_json::from_str(&init_json).unwrap();
        let num_players = init_val["numPlayers"].as_u64().unwrap() as usize;
        assert!(num_players >= 250);
        assert_eq!(init_val["calibratedWaiverPpg"].as_array().unwrap().len(), 6);
        assert_eq!(
            init_val["truthRanks"].as_array().unwrap().len(),
            num_players
        );

        let league: LeagueFormat = serde_json::from_str(ESPN_LEAGUE_JSON).unwrap();
        let catalog: Catalog = serde_json::from_str(SAMPLE_CATALOG_JSON).unwrap();
        let draft_state = DraftState {
            draft_id: "wasm-bridge-test".to_string(),
            user_slot: 4,
            picks: Vec::new(),
            host_board_order: Vec::new(),
        };
        let sim_config = SimConfig {
            num_rollouts: 40,
            season_draws_per_rollout: 2,
            root_candidate_limit: 12,
            lambda_bpa: 0.15,
            handcuff_mode: HandcuffMode::Neutral,
            seat_espn_weights: vec![0.5; league.num_teams as usize],
            waiver_ppg_override: None,
        };

        let draft_state_json = serde_json::to_string(&draft_state).unwrap();
        let sim_config_json = serde_json::to_string(&sim_config).unwrap();

        let root_ids = prune_candidates_impl(&draft_state_json, 12).unwrap();
        assert_eq!(root_ids.len(), 12);

        // Partition root_ids across 3 simulated workers with the exact same seed.
        let seed = 42u64;
        let state_seq = 7u32;
        let mut merged: Vec<CandidateRolloutSummary> = Vec::new();
        for chunk in root_ids.chunks(4) {
            let chunk_json =
                evaluate_candidates_impl(&draft_state_json, &sim_config_json, chunk, seed).unwrap();
            let mut part: Vec<CandidateRolloutSummary> = serde_json::from_str(&chunk_json).unwrap();
            merged.append(&mut part);
        }

        let merged_json = serde_json::to_string(&merged).unwrap();
        let wasm_out_json = finalize_evaluation_impl(
            &draft_state_json,
            &sim_config_json,
            &merged_json,
            seed,
            state_seq,
        )
        .unwrap();
        let wasm_out: SimEvaluationOutput = serde_json::from_str(&wasm_out_json).unwrap();

        let core_out = evaluate_draft_state(
            &catalog,
            &league,
            &draft_state,
            &sim_config,
            seed,
            state_seq as u64,
        );

        assert_eq!(wasm_out.state_seq, core_out.state_seq);
        assert_eq!(wasm_out.recommendations.len(), 3);
        assert_eq!(core_out.recommendations.len(), 3);
        for (w, c) in wasm_out
            .recommendations
            .iter()
            .zip(core_out.recommendations.iter())
        {
            assert_eq!(w.player_id, c.player_id);
            assert!(
                (w.expected_lineup_pts - c.expected_lineup_pts).abs() < 1e-5,
                "expectedLineupPts mismatch: {} vs {}",
                w.expected_lineup_pts,
                c.expected_lineup_pts
            );
            assert!((w.survival_mixed - c.survival_mixed).abs() < 1e-6);
            assert_eq!(w.break_even_survival_pct, c.break_even_survival_pct);
        }
    }
}
