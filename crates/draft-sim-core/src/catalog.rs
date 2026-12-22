//! Raw weekly stat catalog compilation into flat contiguous SoA arrays (`Phase 1`).

use crate::types::{
    Catalog, LeagueFormat, RawStatBlock, ScoringSettings, NUM_POSITIONS, POS_DST, POS_K, POS_QB,
    POS_RB, POS_TE, POS_WR,
};

/// Flat Structure-of-Arrays (SoA) compiled catalog for fast zero-churn rollout access.
#[derive(Debug, Clone)]
pub struct CompiledCatalog {
    pub num_players: usize,
    pub base_ppg: Vec<f32>,
    pub contingent_ppg: Vec<f32>,
    pub ceiling_ppg: Vec<f32>,
    pub pos_id: Vec<u8>,
    pub bye_week: Vec<u8>,
    pub starter_id: Vec<i16>,
    pub injury_prob: Vec<f32>,
    pub breakout_prob: Vec<f32>,
    pub consensus_adp: Vec<f32>,
    /// 1-indexed format-agnostic baseline Truth rank per player (`1` = highest value).
    pub truth_ranks: Vec<u16>,
}

/// Score a single `RawStatBlock` under the league's `ScoringSettings` and player position.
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
    let total = skill_pts + special_pts;
    if total.is_finite() {
        total.max(0.0)
    } else {
        0.0
    }
}

impl Catalog {
    pub fn from_json_str(raw: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(raw)
    }
}

impl CompiledCatalog {
    /// Compile raw weekly stat projections against `LeagueFormat` into flat contiguous SoA arrays
    /// plus format-agnostic baseline `truth_ranks`.
    pub fn compile(catalog: &Catalog, league: &LeagueFormat) -> Self {
        let n = catalog.players.len();
        let mut base_ppg = Vec::with_capacity(n);
        let mut contingent_ppg = Vec::with_capacity(n);
        let mut ceiling_ppg = Vec::with_capacity(n);
        let mut pos_id = Vec::with_capacity(n);
        let mut bye_week = Vec::with_capacity(n);
        let mut starter_id = Vec::with_capacity(n);
        let mut injury_prob = Vec::with_capacity(n);
        let mut breakout_prob = Vec::with_capacity(n);
        let mut consensus_adp = Vec::with_capacity(n);

        for (idx, p) in catalog.players.iter().enumerate() {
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
            pos_id.push(p.pos_id);
            bye_week.push(p.bye_week);
            starter_id.push(p.starter_id);

            let inj = if p.injury_prob.is_finite() {
                p.injury_prob.clamp(0.0, 0.5)
            } else {
                0.0
            };
            injury_prob.push(inj);

            let brk = if p.breakout_prob.is_finite() {
                p.breakout_prob.clamp(0.0, 1.0)
            } else {
                0.0
            };
            breakout_prob.push(brk);

            let adp = if p.consensus_adp.is_finite() && p.consensus_adp > 0.0 {
                p.consensus_adp
            } else {
                (idx + 1) as f32
            };
            consensus_adp.push(adp);
        }

        let truth_ranks = compute_truth_ranks(&base_ppg, &pos_id, &consensus_adp, league);

        Self {
            num_players: n,
            base_ppg,
            contingent_ppg,
            ceiling_ppg,
            pos_id,
            bye_week,
            starter_id,
            injury_prob,
            breakout_prob,
            consensus_adp,
            truth_ranks,
        }
    }

    /// Build dense 1-indexed host rank vector (`len == self.num_players`) from a live
    /// `host_board_order` (slice of catalog player IDs ordered best-to-worst on the host room).
    ///
    /// Players absent from `host_board_order` fall back to `consensus_adp`, floored at
    /// `(host_board_order.len() + 1)` when `host_board_order` is non-empty so unlisted players
    /// never jump ahead of explicitly ranked host entries.
    pub fn host_ranks(&self, host_board_order: &[u16]) -> Vec<f32> {
        if host_board_order.is_empty() {
            return self.consensus_adp.clone();
        }
        let mut ranks = vec![0.0f32; self.num_players];
        let mut assigned_count = 0usize;
        for &pid in host_board_order {
            let idx = pid as usize;
            if idx < self.num_players && ranks[idx] == 0.0 {
                assigned_count += 1;
                ranks[idx] = assigned_count as f32;
            }
        }
        let unlisted_floor = (assigned_count + 1) as f32;
        for idx in 0..self.num_players {
            if ranks[idx] == 0.0 {
                ranks[idx] = self.consensus_adp[idx].max(unlisted_floor);
            }
        }
        ranks
    }
}

/// Compute 1-indexed format-agnostic Truth ranks using nested-flex starter replacement levels.
fn compute_truth_ranks(
    base_ppg: &[f32],
    pos_id: &[u8],
    consensus_adp: &[f32],
    league: &LeagueFormat,
) -> Vec<u16> {
    let n = base_ppg.len();
    if n == 0 {
        return Vec::new();
    }

    let num_teams = (league.num_teams as usize).max(1);
    let slots = &league.roster_slots;
    let strict_slots: [usize; NUM_POSITIONS] = [
        slots.qb as usize * num_teams,
        slots.rb as usize * num_teams,
        slots.wr as usize * num_teams,
        slots.te as usize * num_teams,
        slots.k as usize * num_teams,
        slots.dst as usize * num_teams,
    ];

    // Group players by position sorted descending by base_ppg.
    let mut by_pos: [Vec<usize>; NUM_POSITIONS] = Default::default();
    for i in 0..n {
        let pos = pos_id[i] as usize;
        if pos < NUM_POSITIONS {
            by_pos[pos].push(i);
        }
    }
    for list in &mut by_pos {
        list.sort_by(|&a, &b| {
            base_ppg[b]
                .total_cmp(&base_ppg[a])
                .then_with(|| consensus_adp[a].total_cmp(&consensus_adp[b]))
                .then_with(|| a.cmp(&b))
        });
    }

    let mut is_starter = vec![false; n];
    let mut starter_counts = [0usize; NUM_POSITIONS];

    // Stage 1: Strict positional starters.
    for pos in 0..NUM_POSITIONS {
        let take = strict_slots[pos].min(by_pos[pos].len());
        for &idx in &by_pos[pos][..take] {
            is_starter[idx] = true;
        }
        starter_counts[pos] = take;
    }

    // Stage 2: FLEX (RB / WR / TE) starters.
    let flex_total = slots.flex as usize * num_teams;
    if flex_total > 0 {
        let mut flex_pool: Vec<usize> = (0..n)
            .filter(|&i| {
                !is_starter[i] && matches!(pos_id[i], POS_RB | POS_WR | POS_TE)
            })
            .collect();
        flex_pool.sort_by(|&a, &b| {
            base_ppg[b]
                .total_cmp(&base_ppg[a])
                .then_with(|| consensus_adp[a].total_cmp(&consensus_adp[b]))
        });
        for &idx in flex_pool.iter().take(flex_total) {
            is_starter[idx] = true;
            starter_counts[pos_id[idx] as usize] += 1;
        }
    }

    // Stage 3: SUPERFLEX (QB / RB / WR / TE) starters.
    let sflex_total = slots.superflex as usize * num_teams;
    if sflex_total > 0 {
        let mut sflex_pool: Vec<usize> = (0..n)
            .filter(|&i| {
                !is_starter[i] && matches!(pos_id[i], POS_QB | POS_RB | POS_WR | POS_TE)
            })
            .collect();
        sflex_pool.sort_by(|&a, &b| {
            base_ppg[b]
                .total_cmp(&base_ppg[a])
                .then_with(|| consensus_adp[a].total_cmp(&consensus_adp[b]))
        });
        for &idx in sflex_pool.iter().take(sflex_total) {
            is_starter[idx] = true;
            starter_counts[pos_id[idx] as usize] += 1;
        }
    }

    // Replacement level per position = first non-starter at that position.
    let mut repl_ppg = [0.0f32; NUM_POSITIONS];
    let mut active_pos = [false; NUM_POSITIONS];
    for pos in 0..NUM_POSITIONS {
        if starter_counts[pos] > 0 {
            active_pos[pos] = true;
            let repl_idx = starter_counts[pos];
            repl_ppg[pos] = by_pos[pos]
                .get(repl_idx)
                .map(|&idx| base_ppg[idx])
                .unwrap_or(0.0);
        }
    }

    let mut order: Vec<usize> = (0..n).collect();
    order.sort_by(|&a, &b| {
        let pa = pos_id[a] as usize;
        let pb = pos_id[b] as usize;
        let va = if pa < NUM_POSITIONS && active_pos[pa] {
            base_ppg[a] - repl_ppg[pa]
        } else {
            -1000.0 + base_ppg[a]
        };
        let vb = if pb < NUM_POSITIONS && active_pos[pb] {
            base_ppg[b] - repl_ppg[pb]
        } else {
            -1000.0 + base_ppg[b]
        };
        vb.total_cmp(&va)
            .then_with(|| base_ppg[b].total_cmp(&base_ppg[a]))
            .then_with(|| consensus_adp[a].total_cmp(&consensus_adp[b]))
            .then_with(|| a.cmp(&b))
    });

    let mut truth_ranks = vec![0u16; n];
    for (rank_0, &player_idx) in order.iter().enumerate() {
        truth_ranks[player_idx] = (rank_0 + 1) as u16;
    }
    truth_ranks
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{ExternalIds, PlayerRecord, RosterSlots};

    fn base_scoring() -> ScoringSettings {
        ScoringSettings {
            pass_yd_pts: 0.04,
            pass_td_pts: 4.0,
            int_pts: -2.0,
            rush_yd_pts: 0.1,
            rush_td_pts: 6.0,
            rec_pts: 1.0,
            rec_yd_pts: 0.1,
            rec_td_pts: 6.0,
            rec_rb_bonus: 0.0,
            rec_wr_bonus: 0.0,
            rec_te_bonus: 0.0,
            fumble_lost_pts: -2.0,
            two_pt_conv_pts: 2.0,
            fg_0_39_pts: 3.0,
            fg_40_49_pts: 4.0,
            fg_50_plus_pts: 5.0,
            xp_made_pts: 1.0,
            dst_multiplier: 1.0,
        }
    }

    #[test]
    fn score_raw_block_ppr_half_ppr_te_premium_and_pass_td() {
        // QB: 250 pass yds, 2.0 pass TD, 0.5 INT, 20 rush yds, 0.25 rush TD
        let qb_stats = RawStatBlock {
            pass_yds: 250.0,
            pass_td: 2.0,
            interceptions: 0.5,
            rush_yds: 20.0,
            rush_td: 0.25,
            ..Default::default()
        };

        let mut s_4pt = base_scoring();
        let qb_4pt = score_raw_block(&qb_stats, POS_QB, &s_4pt);
        // 250*0.04 (10) + 2*4 (8) - 1 (17) + 2 + 1.5 = 20.5
        assert!((qb_4pt - 20.5).abs() < 1e-5, "qb_4pt={qb_4pt}");

        s_4pt.pass_td_pts = 6.0;
        let qb_6pt = score_raw_block(&qb_stats, POS_QB, &s_4pt);
        // +4.0 pts for 2.0 pass TDs
        assert!((qb_6pt - 24.5).abs() < 1e-5, "qb_6pt={qb_6pt}");

        // TE: 6 rec, 70 rec yds, 0.5 rec TD
        let te_stats = RawStatBlock {
            rec: 6.0,
            rec_yds: 70.0,
            rec_td: 0.5,
            ..Default::default()
        };

        // Full PPR
        let s_ppr = base_scoring();
        let te_ppr = score_raw_block(&te_stats, POS_TE, &s_ppr);
        // 6*1 + 7 + 3 = 16.0
        assert!((te_ppr - 16.0).abs() < 1e-5, "te_ppr={te_ppr}");

        // Half PPR
        let mut s_half = base_scoring();
        s_half.rec_pts = 0.5;
        let te_half = score_raw_block(&te_stats, POS_TE, &s_half);
        // 6*0.5 + 7 + 3 = 13.0
        assert!((te_half - 13.0).abs() < 1e-5, "te_half={te_half}");

        // TE Premium (+0.5 rec_te_bonus on top of PPR)
        let mut s_tep = base_scoring();
        s_tep.rec_te_bonus = 0.5;
        let te_tep = score_raw_block(&te_stats, POS_TE, &s_tep);
        // 6*1.5 + 7 + 3 = 19.0
        assert!((te_tep - 19.0).abs() < 1e-5, "te_tep={te_tep}");

        // Ensure TE bonus does NOT apply to WR
        let wr_under_tep = score_raw_block(&te_stats, POS_WR, &s_tep);
        assert!((wr_under_tep - 16.0).abs() < 1e-5, "wr_under_tep={wr_under_tep}");

        // Kicker & DST scoring
        let k_stats = RawStatBlock {
            fg_0_39: 1.0,
            fg_40_49: 0.5,
            fg_50_plus: 0.5,
            xp_made: 2.5,
            ..Default::default()
        };
        let k_pts = score_raw_block(&k_stats, POS_K, &s_ppr);
        // 3 + 2 + 2.5 + 2.5 = 10.0
        assert!((k_pts - 10.0).abs() < 1e-5, "k_pts={k_pts}");

        let dst_stats = RawStatBlock {
            dst_base_ppg: 8.5,
            ..Default::default()
        };
        let dst_pts = score_raw_block(&dst_stats, POS_DST, &s_ppr);
        assert!((dst_pts - 8.5).abs() < 1e-5);
    }

    #[test]
    fn compiled_catalog_soa_truth_ranks_and_host_ranks() {
        let make_player = |id: u16, pos_id: u8, rec_yds: f32, adp: f32, starter_id: i16| {
            PlayerRecord {
                id,
                name: format!("P{id}"),
                team: "TM".to_string(),
                pos_id,
                bye_week: 7,
                external_ids: ExternalIds::default(),
                raw_stats: RawStatBlock {
                    rec_yds,
                    ..Default::default()
                },
                contingent_stats: if starter_id >= 0 {
                    Some(RawStatBlock {
                        rec_yds: rec_yds + 80.0,
                        ..Default::default()
                    })
                } else {
                    None
                },
                ceiling_stats: Some(RawStatBlock {
                    rec_yds: rec_yds + 40.0,
                    ..Default::default()
                }),
                starter_id,
                injury_prob: 0.1,
                breakout_prob: 0.2,
                consensus_adp: adp,
            }
        };

        let catalog = Catalog {
            schema_version: 1,
            season: 2025,
            source: "test".to_string(),
            generated_at: "2025-01-01".to_string(),
            players: vec![
                make_player(0, POS_RB, 150.0, 2.0, -1),
                make_player(1, POS_RB, 100.0, 8.0, -1),
                make_player(2, POS_RB, 50.0, 40.0, 0),
                make_player(3, POS_WR, 160.0, 1.0, -1),
                make_player(4, POS_WR, 90.0, 15.0, -1),
            ],
        };

        let league = LeagueFormat {
            schema_version: 1,
            league_id: "test".to_string(),
            name: "Test".to_string(),
            platform: "manual".to_string(),
            num_teams: 1,
            draft_type: "snake".to_string(),
            third_round_reversal: false,
            default_user_slot: 0,
            num_weeks: 17,
            week_weights: vec![1.0; 17],
            roster_slots: RosterSlots {
                qb: 0,
                rb: 1,
                wr: 1,
                te: 0,
                flex: 0,
                superflex: 0,
                k: 0,
                dst: 0,
                bench: 2,
            },
            scoring: base_scoring(),
            keepers: vec![],
        };

        let compiled = CompiledCatalog::compile(&catalog, &league);
        assert_eq!(compiled.num_players, 5);
        assert!((compiled.base_ppg[0] - 15.0).abs() < 1e-5);
        assert!((compiled.contingent_ppg[0] - 15.0).abs() < 1e-5);
        assert!((compiled.contingent_ppg[2] - 13.0).abs() < 1e-5);
        assert!((compiled.ceiling_ppg[0] - 19.0).abs() < 1e-5);
        assert_eq!(compiled.starter_id[2], 0);

        // WR0 (16.0 - 9.0 = +7.0 VBD) > RB0 (15.0 - 10.0 = +5.0 VBD)
        assert_eq!(compiled.truth_ranks[3], 1);
        assert_eq!(compiled.truth_ranks[0], 2);

        // Host ranks helper: empty falls back to consensus_adp
        assert_eq!(compiled.host_ranks(&[]), compiled.consensus_adp);

        // Partial host board order: players [2, 0] listed first; unlisted floored at 3.0
        let hr = compiled.host_ranks(&[2, 0]);
        assert!((hr[2] - 1.0).abs() < 1e-5);
        assert!((hr[0] - 2.0).abs() < 1e-5);
        assert!((hr[3] - 3.0).abs() < 1e-5); // consensus_adp 1.0 floored to 3.0
        assert!((hr[1] - 8.0).abs() < 1e-5); // consensus_adp 8.0 preserved
    }
}
