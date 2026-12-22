//! Cross-boundary DTOs shared between `draft-sim-core`, `draft-sim-wasm`,
//! `draft-cli`, and `extension/src/shared/generated.ts` (via `ts-rs`).

use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Canonical position IDs (`0=QB, 1=RB, 2=WR, 3=TE, 4=K, 5=DST`).
pub const NUM_POSITIONS: usize = 6;
pub const POS_QB: u8 = 0;
pub const POS_RB: u8 = 1;
pub const POS_WR: u8 = 2;
pub const POS_TE: u8 = 3;
pub const POS_K: u8 = 4;
pub const POS_DST: u8 = 5;

#[derive(Debug, Clone, Default, Serialize, Deserialize, TS)]
pub struct ExternalIds {
    pub sleeper_id: Option<String>,
    pub espn_id: Option<String>,
}

#[derive(Debug, Clone, Copy, Default, Serialize, Deserialize, TS)]
pub struct RawStatBlock {
    pub pass_yds: f32,
    pub pass_td: f32,
    pub interceptions: f32,
    pub rush_yds: f32,
    pub rush_td: f32,
    pub rec: f32,
    pub rec_yds: f32,
    pub rec_td: f32,
    pub fumbles_lost: f32,
    #[serde(default)]
    pub two_pt_conv: f32,
    #[serde(default)]
    pub fg_0_39: f32,
    #[serde(default)]
    pub fg_40_49: f32,
    #[serde(default)]
    pub fg_50_plus: f32,
    #[serde(default)]
    pub xp_made: f32,
    #[serde(default)]
    pub dst_base_ppg: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct PlayerRecord {
    pub id: u16,
    pub name: String,
    pub team: String,
    pub pos_id: u8,
    pub bye_week: u8,
    pub external_ids: ExternalIds,
    pub raw_stats: RawStatBlock,
    pub contingent_stats: Option<RawStatBlock>,
    pub ceiling_stats: Option<RawStatBlock>,
    pub starter_id: i16,
    pub injury_prob: f32,
    pub breakout_prob: f32,
    pub consensus_adp: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct Catalog {
    pub schema_version: u32,
    pub season: u32,
    pub source: String,
    pub generated_at: String,
    pub players: Vec<PlayerRecord>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, TS)]
pub struct RosterSlots {
    pub qb: u8,
    pub rb: u8,
    pub wr: u8,
    pub te: u8,
    pub flex: u8,
    pub superflex: u8,
    pub k: u8,
    pub dst: u8,
    pub bench: u8,
}

impl RosterSlots {
    pub fn total_rounds(&self) -> usize {
        (self.qb as usize)
            + (self.rb as usize)
            + (self.wr as usize)
            + (self.te as usize)
            + (self.flex as usize)
            + (self.superflex as usize)
            + (self.k as usize)
            + (self.dst as usize)
            + (self.bench as usize)
    }
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, TS)]
pub struct ScoringSettings {
    pub pass_yd_pts: f32,
    pub pass_td_pts: f32,
    pub int_pts: f32,
    pub rush_yd_pts: f32,
    pub rush_td_pts: f32,
    pub rec_pts: f32,
    pub rec_yd_pts: f32,
    pub rec_td_pts: f32,
    pub rec_rb_bonus: f32,
    pub rec_wr_bonus: f32,
    pub rec_te_bonus: f32,
    pub fumble_lost_pts: f32,
    pub two_pt_conv_pts: f32,
    pub fg_0_39_pts: f32,
    pub fg_40_49_pts: f32,
    pub fg_50_plus_pts: f32,
    pub xp_made_pts: f32,
    pub dst_multiplier: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct KeeperDeclaration {
    pub team_slot: u8,
    pub round: u8,
    pub player_id: Option<u16>,
    pub player_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
pub struct LeagueFormat {
    pub schema_version: u32,
    pub league_id: String,
    pub name: String,
    pub platform: String,
    pub num_teams: u8,
    pub draft_type: String,
    pub third_round_reversal: bool,
    pub default_user_slot: u8,
    pub num_weeks: u8,
    pub week_weights: Vec<f32>,
    pub roster_slots: RosterSlots,
    pub scoring: ScoringSettings,
    pub keepers: Vec<KeeperDeclaration>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "lowercase")]
pub enum HandcuffMode {
    Neutral,
    Insurance,
    Lottery,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[serde(rename_all = "kebab-case")]
pub enum ReachTag {
    ValueLock,
    JustifiedReach,
    WaitTarget,
    TossUp,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DraftPickRecord {
    pub pick_no: u16,
    pub round: u8,
    pub team_slot: u8,
    pub player_id: Option<u16>,
    pub is_keeper: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct DraftState {
    pub draft_id: String,
    pub user_slot: u8,
    pub picks: Vec<DraftPickRecord>,
    pub host_board_order: Vec<u16>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SimConfig {
    pub num_rollouts: u32,
    pub season_draws_per_rollout: u8,
    pub root_candidate_limit: u8,
    pub lambda_bpa: f32,
    pub handcuff_mode: HandcuffMode,
    pub seat_espn_weights: Vec<f32>,
    pub waiver_ppg_override: Option<[f32; NUM_POSITIONS]>,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct PositionalDeltas {
    pub qb: f32,
    pub rb: f32,
    pub wr: f32,
    pub te: f32,
    pub flex: f32,
    pub k: f32,
    pub dst: f32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct RecommendationCard {
    pub rank: u8,
    pub player_id: u16,
    pub name: String,
    pub team: String,
    pub pos_id: u8,
    pub bye_week: u8,
    pub expected_lineup_pts: f32,
    pub delta_vs_comparison: f32,
    pub starting_lineup_pts: f32,
    pub bye_and_depth_delta: f32,
    pub handcuff_ev_delta: f32,
    pub upside_residual: f32,
    pub p10_pts: f32,
    pub p90_pts: f32,
    pub target_slot: String,
    pub pos_deltas: PositionalDeltas,
    pub top_build_path: String,
    pub likely_next_turn_players: Vec<String>,
    pub survival_mixed: f32,
    pub survival_espn: f32,
    pub survival_consensus: f32,
    pub miss_cost_a: f32,
    pub miss_cost_b: f32,
    pub wait_loss_pts: f32,
    pub reach_cost_pts: f32,
    pub break_even_survival_pct: Option<i32>,
    pub break_even_label: String,
    pub board_delta_spots: i32,
    pub reach_tag: ReachTag,
    pub reason_line: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct WatchlistEntry {
    pub player_id: u16,
    pub name: String,
    pub team: String,
    pub pos_id: u8,
    pub bye_week: u8,
    pub survival_mixed_pct: i32,
    pub board_delta_spots: i32,
}

#[derive(Debug, Clone, Serialize, Deserialize, TS)]
#[serde(rename_all = "camelCase")]
pub struct SimEvaluationOutput {
    #[ts(type = "number")]
    pub state_seq: u64,
    pub current_pick_no: u16,
    pub current_round: u8,
    pub on_the_clock: bool,
    pub next_user_pick_no: Option<u16>,
    pub picks_until_user: u16,
    pub calibrated_waiver_ppg: [f32; NUM_POSITIONS],
    pub recommendations: Vec<RecommendationCard>,
    pub next_turn_watchlist: Vec<WatchlistEntry>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::path::PathBuf;

    #[test]
    fn export_bindings() {
        let decls: [String; 17] = [
            ExternalIds::decl(),
            RawStatBlock::decl(),
            PlayerRecord::decl(),
            Catalog::decl(),
            RosterSlots::decl(),
            ScoringSettings::decl(),
            KeeperDeclaration::decl(),
            LeagueFormat::decl(),
            HandcuffMode::decl(),
            ReachTag::decl(),
            DraftPickRecord::decl(),
            DraftState::decl(),
            SimConfig::decl(),
            PositionalDeltas::decl(),
            RecommendationCard::decl(),
            WatchlistEntry::decl(),
            SimEvaluationOutput::decl(),
        ];

        let mut output = String::from(
            "// This file was generated by [ts-rs](https://github.com/Aleph-Alpha/ts-rs). Do not edit this file manually.\n\n",
        );

        for (idx, decl) in decls.iter().enumerate() {
            let trimmed = decl.trim();
            assert!(
                !trimmed.contains("import type"),
                "Unexpected relative import in single-file export: {trimmed}"
            );
            if trimmed.starts_with("export ") {
                output.push_str(trimmed);
            } else {
                output.push_str("export ");
                output.push_str(trimmed);
            }
            output.push('\n');
            if idx + 1 < decls.len() {
                output.push('\n');
            }
        }

        let out_path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../../extension/src/shared/generated.ts");
        if let Some(parent) = out_path.parent() {
            fs::create_dir_all(parent).expect("create extension/src/shared directory");
        }
        let needs_write = match fs::read_to_string(&out_path) {
            Ok(existing) => existing != output,
            Err(_) => true,
        };
        if needs_write {
            fs::write(&out_path, &output).expect("write extension/src/shared/generated.ts");
        }
        assert!(
            fs::metadata(&out_path)
                .map(|m| m.len() > 0)
                .unwrap_or(false),
            "generated.ts must be non-empty"
        );
    }
}
