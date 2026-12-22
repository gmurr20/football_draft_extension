//! Heterogeneous per-seat `hostBoardOrder` vs `consensus_adp` mixture model (`Phase 1`).

use crate::bitset::DraftMask;
use crate::catalog::CompiledCatalog;
use crate::prng::Rng;
use crate::types::{
    RosterSlots, NUM_POSITIONS, POS_DST, POS_K, POS_QB, POS_RB, POS_TE, POS_WR,
};

/// Compute blended rank for an available player given seat ESPN/host weight `w_host` in `[0.0, 1.0]`.
#[inline]
pub fn blended_market_rank(host_rank: f32, consensus_adp: f32, w_host: f32) -> f32 {
    let w = w_host.clamp(0.0, 1.0);
    w * host_rank + (1.0 - w) * consensus_adp
}

/// Format-agnostic positional saturation penalty (in rank spots; positive = discourage,
/// negative = late-round unfilled starter nudge) for a standard 12-team scale.
pub fn positional_saturation_penalty(
    pos_id: u8,
    team_pos_counts: &[u8; NUM_POSITIONS],
    slots: &RosterSlots,
    current_round: usize,
    total_rounds: usize,
) -> f32 {
    positional_saturation_penalty_scaled(pos_id, team_pos_counts, slots, current_round, total_rounds, 12)
}

/// Format-agnostic positional saturation penalty scaled by `num_teams / 12.0`.
///
/// Driven strictly by `RosterSlots`, current team counts, league size, and remaining rounds
/// so opponents damp early backups and uniformly complete ALL required strict starting slots
/// across every position before the draft ends.
pub fn positional_saturation_penalty_scaled(
    pos_id: u8,
    team_pos_counts: &[u8; NUM_POSITIONS],
    slots: &RosterSlots,
    current_round: usize,
    total_rounds: usize,
    num_teams: usize,
) -> f32 {
    let pos = pos_id as usize;
    if pos >= NUM_POSITIONS {
        return 1000.0;
    }

    let count = team_pos_counts[pos];
    let rounds_remaining = total_rounds.saturating_sub(current_round);
    let early_mid = current_round < (total_rounds * 2) / 3;
    let scale = (num_teams.max(4) as f32) / 12.0;

    // Uniform hard strict-starter completion across ALL 6 positions:
    // when remaining rounds <= total unfilled strict slots, force opponents to fill
    // remaining strict starter slots so simulated rosters never finish with empty starters.
    let strict_reqs: [u8; NUM_POSITIONS] = [
        slots.qb,
        slots.rb,
        slots.wr,
        slots.te,
        slots.k,
        slots.dst,
    ];
    let total_unfilled_strict: usize = (0..NUM_POSITIONS)
        .map(|p| strict_reqs[p].saturating_sub(team_pos_counts[p]) as usize)
        .sum();
    if total_unfilled_strict > 0 && rounds_remaining <= total_unfilled_strict {
        return if count < strict_reqs[pos] {
            -500.0
        } else {
            1000.0
        };
    }

    match pos_id {
        POS_K | POS_DST => {
            let req = if pos_id == POS_K { slots.k } else { slots.dst };
            if req == 0 {
                return 1000.0;
            }
            if count >= req {
                let extra = (count - req + 1) as f32;
                return 250.0 * extra;
            }
            let k_need = slots.k.saturating_sub(team_pos_counts[POS_K as usize]) as usize;
            let dst_need = slots.dst.saturating_sub(team_pos_counts[POS_DST as usize]) as usize;
            let special_need = k_need + dst_need;

            if rounds_remaining <= special_need + 1 {
                return -35.0 * scale;
            }
            if rounds_remaining > 4 {
                // Damp early-round K/DST reaches unless market rank is extreme.
                return (if pos_id == POS_K { 20.0 } else { 14.0 }) * scale;
            }
            0.0
        }
        POS_QB => {
            let effective_starters = slots.qb + slots.superflex;
            if effective_starters == 0 {
                return 1000.0;
            }
            if count < slots.qb && rounds_remaining <= 4 {
                return -25.0 * scale;
            }
            if count >= effective_starters {
                let extra = (count - effective_starters + 1) as f32;
                if count >= effective_starters + 2 {
                    return 200.0 + 40.0 * extra * scale;
                }
                return (if early_mid { 36.0 * extra } else { 14.0 * extra }) * scale;
            }
            0.0
        }
        POS_TE => {
            if slots.te == 0 && slots.flex == 0 && slots.superflex == 0 {
                return 1000.0;
            }
            if count < slots.te && rounds_remaining <= 4 {
                return -20.0 * scale;
            }
            if slots.te > 0 && count >= slots.te {
                let extra = (count - slots.te + 1) as f32;
                if count >= slots.te + 2 {
                    return 180.0 + 35.0 * extra * scale;
                }
                return (if early_mid { 24.0 * extra } else { 10.0 * extra }) * scale;
            }
            0.0
        }
        POS_RB | POS_WR => {
            let strict_req = if pos_id == POS_RB { slots.rb } else { slots.wr };
            if strict_req == 0 && slots.flex == 0 && slots.superflex == 0 {
                return 1000.0;
            }
            if count < strict_req && rounds_remaining <= 4 {
                return -18.0 * scale;
            }
            let soft_cap = strict_req + slots.flex + (slots.bench / 3).max(1);
            if count >= soft_cap {
                let extra = (count - soft_cap + 1) as f32;
                return 22.0 * extra * scale;
            }
            0.0
        }
        _ => 1000.0,
    }
}

/// Select an opponent's pick from `available` using the seat's `w_host` blend weight,
/// positional saturation penalties, and deterministic CRN rank noise (12-team default scale).
#[allow(clippy::too_many_arguments)]
pub fn pick_opponent_player(
    available: &DraftMask,
    compiled: &CompiledCatalog,
    host_ranks: &[f32],
    w_host: f32,
    team_pos_counts: &[u8; NUM_POSITIONS],
    slots: &RosterSlots,
    current_round: usize,
    total_rounds: usize,
    rng: &mut Rng,
) -> Option<u16> {
    pick_opponent_player_for_league(
        available,
        compiled,
        host_ranks,
        w_host,
        team_pos_counts,
        slots,
        current_round,
        total_rounds,
        12,
        rng,
    )
}

/// Select an opponent's pick from `available` scaled by `num_teams / 12.0`.
///
/// Zero heap allocations. Returns `None` only if no available players remain.
#[allow(clippy::too_many_arguments)]
pub fn pick_opponent_player_for_league(
    available: &DraftMask,
    compiled: &CompiledCatalog,
    host_ranks: &[f32],
    w_host: f32,
    team_pos_counts: &[u8; NUM_POSITIONS],
    slots: &RosterSlots,
    current_round: usize,
    total_rounds: usize,
    num_teams: usize,
    rng: &mut Rng,
) -> Option<u16> {
    let scale = (num_teams.max(4) as f32) / 12.0;
    let sigma = (2.5 + 0.65 * (current_round as f32)) * scale;
    let mut best_player: Option<u16> = None;
    let mut best_score = f32::INFINITY;

    for p in available.iter_available(compiled.num_players) {
        let host_rank = host_ranks
            .get(p)
            .copied()
            .unwrap_or(compiled.consensus_adp[p]);
        let base_rank = blended_market_rank(host_rank, compiled.consensus_adp[p], w_host);
        let penalty = positional_saturation_penalty_scaled(
            compiled.pos_id[p],
            team_pos_counts,
            slots,
            current_round,
            total_rounds,
            num_teams,
        );
        let noise = rng.next_fast_normal() * sigma;
        let eff_rank = base_rank + penalty + noise;
        if eff_rank < best_score {
            best_score = eff_rank;
            best_player = Some(p as u16);
        }
    }

    best_player
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{Catalog, ExternalIds, LeagueFormat, PlayerRecord, RawStatBlock, ScoringSettings};

    fn standard_slots() -> RosterSlots {
        RosterSlots {
            qb: 1,
            rb: 2,
            wr: 2,
            te: 1,
            flex: 1,
            superflex: 0,
            k: 1,
            dst: 1,
            bench: 7,
        }
    }

    fn make_test_catalog() -> (CompiledCatalog, LeagueFormat) {
        let players = vec![
            // Player 0: Consensus loves (ADP 1.0), Host buries (host rank 25.0)
            PlayerRecord {
                id: 0,
                name: "Sharp Sleeper".to_string(),
                team: "KC".to_string(),
                pos_id: POS_WR,
                bye_week: 6,
                external_ids: ExternalIds::default(),
                raw_stats: RawStatBlock { rec: 7.0, rec_yds: 95.0, rec_td: 0.7, ..Default::default() },
                contingent_stats: None,
                ceiling_stats: None,
                starter_id: -1,
                injury_prob: 0.08,
                breakout_prob: 0.1,
                consensus_adp: 1.0,
            },
            // Player 1: Host loves (host rank 1.0), Consensus fades (ADP 25.0)
            PlayerRecord {
                id: 1,
                name: "Host Darling".to_string(),
                team: "DAL".to_string(),
                pos_id: POS_RB,
                bye_week: 7,
                external_ids: ExternalIds::default(),
                raw_stats: RawStatBlock { rush_yds: 75.0, rush_td: 0.5, rec: 3.0, rec_yds: 20.0, ..Default::default() },
                contingent_stats: None,
                ceiling_stats: None,
                starter_id: -1,
                injury_prob: 0.1,
                breakout_prob: 0.1,
                consensus_adp: 25.0,
            },
            // Player 2: QB with ADP 10.0
            PlayerRecord {
                id: 2,
                name: "Backup QB".to_string(),
                team: "BUF".to_string(),
                pos_id: POS_QB,
                bye_week: 12,
                external_ids: ExternalIds::default(),
                raw_stats: RawStatBlock { pass_yds: 240.0, pass_td: 1.8, ..Default::default() },
                contingent_stats: None,
                ceiling_stats: None,
                starter_id: -1,
                injury_prob: 0.05,
                breakout_prob: 0.05,
                consensus_adp: 10.0,
            },
            // Player 3: WR with ADP 15.0
            PlayerRecord {
                id: 3,
                name: "Mid WR".to_string(),
                team: "MIN".to_string(),
                pos_id: POS_WR,
                bye_week: 9,
                external_ids: ExternalIds::default(),
                raw_stats: RawStatBlock { rec: 5.5, rec_yds: 70.0, rec_td: 0.4, ..Default::default() },
                contingent_stats: None,
                ceiling_stats: None,
                starter_id: -1,
                injury_prob: 0.08,
                breakout_prob: 0.1,
                consensus_adp: 15.0,
            },
        ];

        let catalog = Catalog {
            schema_version: 1,
            season: 2025,
            source: "test".to_string(),
            generated_at: "2025-01-01".to_string(),
            players,
        };
        let league = LeagueFormat {
            schema_version: 1,
            league_id: "test".to_string(),
            name: "Test".to_string(),
            platform: "espn".to_string(),
            num_teams: 12,
            draft_type: "snake".to_string(),
            third_round_reversal: false,
            default_user_slot: 0,
            num_weeks: 17,
            week_weights: vec![1.0; 17],
            roster_slots: standard_slots(),
            scoring: ScoringSettings {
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
            },
            keepers: vec![],
        };
        let compiled = CompiledCatalog::compile(&catalog, &league);
        (compiled, league)
    }

    #[test]
    fn opponent_room_sharpness_shift_espn_vs_consensus() {
        let (compiled, league) = make_test_catalog();
        // Host ranks: Player 1 is #1, Player 0 is #25
        let host_ranks = vec![25.0, 1.0, 10.0, 15.0];
        let available = DraftMask::new();
        let counts = [0u8; NUM_POSITIONS];

        let mut espn_picks_p1 = 0usize;
        let mut sharp_picks_p0 = 0usize;
        let trials = 200;

        for t in 0..trials {
            let mut rng_espn = Rng::from_seed_stream(100, t as u64, 1);
            let p_espn = pick_opponent_player(
                &available,
                &compiled,
                &host_ranks,
                1.0, // Pure ESPN/host room
                &counts,
                &league.roster_slots,
                0,
                16,
                &mut rng_espn,
            )
            .unwrap();
            if p_espn == 1 {
                espn_picks_p1 += 1;
            }

            let mut rng_sharp = Rng::from_seed_stream(100, t as u64, 1);
            let p_sharp = pick_opponent_player(
                &available,
                &compiled,
                &host_ranks,
                0.0, // Pure consensus/sharp room
                &counts,
                &league.roster_slots,
                0,
                16,
                &mut rng_sharp,
            )
            .unwrap();
            if p_sharp == 0 {
                sharp_picks_p0 += 1;
            }
        }

        // Under w_host = 1.0, Host Darling (id 1) dominates; under w_host = 0.0, Sharp Sleeper (id 0) dominates.
        assert!(espn_picks_p1 > 185, "espn_picks_p1={espn_picks_p1}");
        assert!(sharp_picks_p0 > 185, "sharp_picks_p0={sharp_picks_p0}");
    }

    #[test]
    fn positional_saturation_damps_early_backup_qb_but_allows_superflex_qb2() {
        let slots_1qb = standard_slots();
        let mut slots_sf = standard_slots();
        slots_sf.superflex = 1;

        let mut counts = [0u8; NUM_POSITIONS];
        counts[POS_QB as usize] = 1;

        // In 1QB Round 4, a 2nd QB gets a heavy saturation penalty
        let pen_1qb = positional_saturation_penalty(POS_QB, &counts, &slots_1qb, 3, 16);
        assert!(pen_1qb >= 30.0, "pen_1qb={pen_1qb}");

        // In Superflex Round 4, a 2nd QB is a starter so penalty is 0
        let pen_sf = positional_saturation_penalty(POS_QB, &counts, &slots_sf, 3, 16);
        assert!((pen_sf - 0.0).abs() < 1e-5, "pen_sf={pen_sf}");

        // In 1QB with 1 QB already rostered, opponent should pick Mid WR (ADP 15) over Backup QB (ADP 10)
        let (compiled, league) = make_test_catalog();
        let mut avail = DraftMask::new();
        avail.insert(0);
        avail.insert(1);
        let host_ranks = compiled.consensus_adp.clone();
        let mut wr_count = 0usize;
        for t in 0..100 {
            let mut rng = Rng::from_seed_stream(55, t as u64, 3);
            let pick = pick_opponent_player(
                &avail,
                &compiled,
                &host_ranks,
                0.5,
                &counts,
                &league.roster_slots,
                3,
                16,
                &mut rng,
            )
            .unwrap();
            if pick == 3 {
                wr_count += 1;
            }
        }
        assert!(wr_count > 95, "wr_count={wr_count}");
    }

    #[test]
    fn opponent_enforces_uniform_strict_completion_and_scales_by_num_teams() {
        let slots = standard_slots();
        // Round 15 (0-idx 14, 2 rounds remaining): team is missing TE (1) and DST (1) -> total_unfilled_strict = 2
        let counts: [u8; NUM_POSITIONS] = [1, 5, 5, 0, 1, 0];
        assert_eq!(
            positional_saturation_penalty_scaled(POS_TE, &counts, &slots, 14, 16, 12),
            -500.0
        );
        assert_eq!(
            positional_saturation_penalty_scaled(POS_DST, &counts, &slots, 14, 16, 12),
            -500.0
        );
        assert_eq!(
            positional_saturation_penalty_scaled(POS_WR, &counts, &slots, 14, 16, 12),
            1000.0
        );

        // Scaling check: 8-team penalty < 12-team penalty < 14-team penalty
        let early_qb_counts: [u8; NUM_POSITIONS] = [1, 2, 2, 0, 0, 0];
        let p8 = positional_saturation_penalty_scaled(POS_QB, &early_qb_counts, &slots, 4, 16, 8);
        let p12 = positional_saturation_penalty_scaled(POS_QB, &early_qb_counts, &slots, 4, 16, 12);
        let p14 = positional_saturation_penalty_scaled(POS_QB, &early_qb_counts, &slots, 4, 16, 14);
        assert!(p8 < p12 && p12 < p14, "expected p8 ({p8}) < p12 ({p12}) < p14 ({p14})");
    }
}
