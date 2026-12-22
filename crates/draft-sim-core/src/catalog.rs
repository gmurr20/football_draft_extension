//! Raw weekly stat catalog compilation into flat contiguous arrays (`Phase 1`).

use crate::types::{Catalog, LeagueFormat, RawStatBlock, ScoringSettings, POS_DST, POS_K, POS_RB, POS_TE, POS_WR};

#[derive(Debug, Clone)]
pub struct CompiledCatalog {
    pub num_players: usize,
    pub base_ppg: Vec<f32>,
    pub contingent_ppg: Vec<f32>,
    pub ceiling_ppg: Vec<f32>,
}

pub fn score_raw_block(block: &RawStatBlock, pos_id: u8, s: &ScoringSettings) -> f32 {
    let pos_rec_bonus = match pos_id {
        POS_RB => s.rec_rb_bonus,
        POS_WR => s.rec_wr_bonus,
        POS_TE => s.rec_te_bonus,
        _ => 0.0,
    };
    let skill_pts = block.pass_yds * s.pass_yd_pts
        + block.pass_td * s.pass_td_pts
        + block.interceptions * s.int_pts
        + block.rush_yds * s.rush_yd_pts
        + block.rush_td * s.rush_td_pts
        + block.rec * (s.rec_pts + pos_rec_bonus)
        + block.rec_yds * s.rec_yd_pts
        + block.rec_td * s.rec_td_pts
        + block.fumbles_lost * s.fumble_lost_pts
        + block.two_pt_conv * s.two_pt_conv_pts;

    let special_pts = match pos_id {
        POS_K => {
            block.fg_0_39 * s.fg_0_39_pts
                + block.fg_40_49 * s.fg_40_49_pts
                + block.fg_50_plus * s.fg_50_plus_pts
                + block.xp_made * s.xp_made_pts
        }
        POS_DST => block.dst_base_ppg * s.dst_multiplier,
        _ => 0.0,
    };
    (skill_pts + special_pts).max(0.0)
}

impl Catalog {
    pub fn from_json_str(raw: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(raw)
    }
}

impl CompiledCatalog {
    pub fn compile(catalog: &Catalog, league: &LeagueFormat) -> Self {
        let n = catalog.players.len();
        let mut base_ppg = Vec::with_capacity(n);
        let mut contingent_ppg = Vec::with_capacity(n);
        let mut ceiling_ppg = Vec::with_capacity(n);
        for p in &catalog.players {
            let base = score_raw_block(&p.raw_stats, p.pos_id, &league.scoring);
            let cont = p
                .contingent_stats
                .as_ref()
                .map(|b| score_raw_block(b, p.pos_id, &league.scoring))
                .unwrap_or(base);
            let ceil = p
                .ceiling_stats
                .as_ref()
                .map(|b| score_raw_block(b, p.pos_id, &league.scoring))
                .unwrap_or(base);
            base_ppg.push(base);
            contingent_ppg.push(cont);
            ceiling_ppg.push(ceil);
        }
        Self {
            num_players: n,
            base_ppg,
            contingent_ppg,
            ceiling_ppg,
        }
    }
}
