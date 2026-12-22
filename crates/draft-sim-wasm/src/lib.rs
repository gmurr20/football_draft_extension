//! Thin `wasm-bindgen` wrapper exposing pure math simulation entrypoints (`Phase 2`).
//!
//! Security boundary: ZERO `chrome.*`, DOM, `fetch()`, or storage imports.

use std::cell::RefCell;

use draft_sim_core::catalog::CompiledCatalog;
use draft_sim_core::types::{Catalog, LeagueFormat};
use serde::Serialize;
use wasm_bindgen::prelude::*;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ScaffoldEvalStatus<'a> {
    status: &'static str,
    loaded_players: usize,
    league_id: &'a str,
    compiled_players: usize,
    subset_count: usize,
    seed: u64,
}

struct WorkerSimContext {
    catalog: Catalog,
    league: LeagueFormat,
    compiled: CompiledCatalog,
}

thread_local! {
    static SIM_CTX: RefCell<Option<WorkerSimContext>> = const { RefCell::new(None) };
}

/// Initialize immutable catalog and league scoring inside this worker's WASM linear memory.
#[wasm_bindgen]
pub fn init_catalog(catalog_json: &str, league_json: &str) -> Result<usize, JsError> {
    let catalog: Catalog = serde_json::from_str(catalog_json)
        .map_err(|e| JsError::new(&format!("invalid catalog JSON: {e}")))?;
    let league: LeagueFormat = serde_json::from_str(league_json)
        .map_err(|e| JsError::new(&format!("invalid league format JSON: {e}")))?;
    let compiled = CompiledCatalog::compile(&catalog, &league);
    let count = compiled.num_players;
    SIM_CTX.with(|slot| {
        *slot.borrow_mut() = Some(WorkerSimContext {
            catalog,
            league,
            compiled,
        });
    });
    Ok(count)
}

/// Evaluate a partitioned subset of root candidate IDs using a shared CRN `seed` (`Phase 2`).
#[wasm_bindgen]
pub fn evaluate_candidates(
    _draft_state_json: &str,
    _sim_config_json: &str,
    subset_ids: &[u16],
    seed: u64,
) -> Result<JsValue, JsError> {
    SIM_CTX.with(|slot| {
        let borrowed = slot.borrow();
        let ctx = borrowed
            .as_ref()
            .ok_or_else(|| JsError::new("init_catalog must be called before evaluate_candidates"))?;
        let payload = ScaffoldEvalStatus {
            status: "scaffold",
            loaded_players: ctx.catalog.players.len(),
            league_id: &ctx.league.league_id,
            compiled_players: ctx.compiled.num_players,
            subset_count: subset_ids.len(),
            seed,
        };
        serde_wasm_bindgen::to_value(&payload)
            .map_err(|e| JsError::new(&format!("failed to serialize evaluation result: {e}")))
    })
}
