//! Snake/linear/3RR draft order, keeper pre-locks, and back-to-back wheel-turn math (`Phase 1`).

use crate::bitset::{DraftMask, MAX_PLAYERS};
use crate::types::{DraftPickRecord, LeagueFormat};

/// Pre-locked keeper state computed prior to Round 1 Pick 1.
#[derive(Debug, Clone)]
pub struct PrelockedKeepers {
    /// Per-team pre-locked keeper player IDs (`team_rosters[team_slot]`).
    pub team_rosters: Vec<Vec<u16>>,
    /// Bitmask with all valid pre-locked keeper player IDs marked as drafted.
    pub drafted_mask: DraftMask,
    /// Map from 0-indexed `overall_pick` (`0 .. num_teams * total_rounds`) to `Some(player_id)`
    /// if that pick slot is auto-resolved by a pre-locked keeper.
    pub keeper_pick_map: Vec<Option<u16>>,
}

/// Turn & lookahead clock metadata for the user's draft seat.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UserTurnInfo {
    /// 1-indexed overall pick currently on the clock (`total_picks + 1` if draft complete).
    pub current_pick_no: u16,
    /// 1-indexed current round (`total_rounds` if draft complete).
    pub current_round: u8,
    /// `true` if the user owns `current_pick_no`.
    pub on_the_clock: bool,
    /// 1-indexed overall pick of the user's next open pick (after `current_pick_no` if on the clock,
    /// or the user's upcoming open pick if waiting). `None` if no future open user picks remain.
    pub next_user_pick_no: Option<u16>,
    /// Count of non-keeper opponent picks between `current_pick_no` and `next_user_pick_no`.
    pub picks_until_user: u16,
    /// 1-indexed overall pick used as the survival/gamble evaluation horizon.
    /// When `picks_until_user == 0` (back-to-back snake wheel turns such as 1.12/2.01 or 2.12/3.01),
    /// this advances to the next open user pick separated by `>= 1` non-keeper opponent pick.
    pub horizon_user_pick_no: Option<u16>,
}

/// Returns `true` for snake drafts (everything other than `"linear"`).
#[inline]
pub fn is_snake_draft(draft_type: &str) -> bool {
    !draft_type.eq_ignore_ascii_case("linear")
}

/// Map 0-indexed `overall_pick` to `(round_0_idx, team_slot)` under snake, linear, or 3RR order.
#[inline]
pub fn slot_for_pick(
    overall_pick: usize,
    num_teams: usize,
    is_snake: bool,
    third_round_reversal: bool,
) -> (usize, usize) {
    let round = overall_pick / num_teams;
    let offset = overall_pick % num_teams;
    if !is_snake {
        return (round, offset);
    }
    let reversed = if third_round_reversal && round >= 2 {
        round % 2 == 0
    } else {
        round % 2 == 1
    };
    let slot = if reversed {
        num_teams - 1 - offset
    } else {
        offset
    };
    (round, slot)
}

/// Inverse of `slot_for_pick`: map `(round_0_idx, team_slot)` to 0-indexed `overall_pick`.
#[inline]
pub fn pick_for_slot_in_round(
    round_0: usize,
    team_slot: usize,
    num_teams: usize,
    is_snake: bool,
    third_round_reversal: bool,
) -> usize {
    let offset = if !is_snake {
        team_slot
    } else {
        let reversed = if third_round_reversal && round_0 >= 2 {
            round_0 % 2 == 0
        } else {
            round_0 % 2 == 1
        };
        if reversed {
            num_teams - 1 - team_slot
        } else {
            team_slot
        }
    };
    round_0 * num_teams + offset
}

/// Pre-lock all valid keepers declared in `league.keepers` onto their team rosters,
/// `DraftMask`, and `keeper_pick_map` prior to Round 1 Pick 1.
pub fn prelock_keepers(league: &LeagueFormat, num_players: usize) -> PrelockedKeepers {
    let num_teams = (league.num_teams as usize).max(1);
    let total_rounds = league.roster_slots.total_rounds();
    let total_picks = num_teams * total_rounds;
    let is_snake = is_snake_draft(&league.draft_type);
    let player_limit = num_players.min(MAX_PLAYERS);

    let mut team_rosters = vec![Vec::new(); num_teams];
    let mut drafted_mask = DraftMask::new();
    let mut keeper_pick_map = vec![None; total_picks];

    for k in &league.keepers {
        let slot = k.team_slot as usize;
        let round_1 = k.round as usize;
        let Some(pid) = k.player_id else {
            continue;
        };
        let pid_usize = pid as usize;
        if slot >= num_teams || round_1 == 0 || round_1 > total_rounds || pid_usize >= player_limit {
            continue;
        }
        if drafted_mask.contains(pid_usize) {
            continue;
        }
        let round_0 = round_1 - 1;
        let overall_pick = pick_for_slot_in_round(
            round_0,
            slot,
            num_teams,
            is_snake,
            league.third_round_reversal,
        );
        if overall_pick < total_picks && keeper_pick_map[overall_pick].is_none() {
            drafted_mask.insert(pid_usize);
            team_rosters[slot].push(pid);
            keeper_pick_map[overall_pick] = Some(pid);
        }
    }

    PrelockedKeepers {
        team_rosters,
        drafted_mask,
        keeper_pick_map,
    }
}

/// Compute current draft clock, `next_user_pick_no`, `picks_until_user`, and
/// `horizon_user_pick_no` (handling back-to-back snake wheel turns and pre-locked keepers).
pub fn next_user_turn_info(
    league: &LeagueFormat,
    user_slot: u8,
    picks: &[DraftPickRecord],
    keeper_pick_map: &[Option<u16>],
) -> UserTurnInfo {
    let num_teams = (league.num_teams as usize).max(1);
    let total_rounds = league.roster_slots.total_rounds();
    let total_picks = num_teams * total_rounds;
    let is_snake = is_snake_draft(&league.draft_type);
    let user_slot_usize = user_slot as usize;

    let mut resolved = vec![false; total_picks];
    for (idx, k) in keeper_pick_map.iter().enumerate().take(total_picks) {
        if k.is_some() {
            resolved[idx] = true;
        }
    }
    for p in picks {
        if p.pick_no >= 1 {
            let idx = (p.pick_no - 1) as usize;
            if idx < total_picks {
                resolved[idx] = true;
            }
        }
    }

    let Some(current_idx) = resolved.iter().position(|&r| !r) else {
        return UserTurnInfo {
            current_pick_no: (total_picks + 1) as u16,
            current_round: total_rounds as u8,
            on_the_clock: false,
            next_user_pick_no: None,
            picks_until_user: 0,
            horizon_user_pick_no: None,
        };
    };

    let (round_0, clock_slot) =
        slot_for_pick(current_idx, num_teams, is_snake, league.third_round_reversal);
    let on_the_clock = clock_slot == user_slot_usize;

    let scan_start = if on_the_clock {
        current_idx + 1
    } else {
        current_idx
    };

    let mut next_user_pick_no: Option<u16> = None;
    let mut picks_until_user: u16 = 0;
    let mut horizon_user_pick_no: Option<u16> = None;
    let mut opp_picks_seen: u16 = 0;

    for idx in scan_start..total_picks {
        if resolved[idx] {
            continue;
        }
        let (_, slot) = slot_for_pick(idx, num_teams, is_snake, league.third_round_reversal);
        if slot == user_slot_usize {
            let pick_no_1 = (idx + 1) as u16;
            if next_user_pick_no.is_none() {
                next_user_pick_no = Some(pick_no_1);
                picks_until_user = opp_picks_seen;
            }
            if horizon_user_pick_no.is_none() && opp_picks_seen >= 1 {
                horizon_user_pick_no = Some(pick_no_1);
                break;
            }
        } else {
            opp_picks_seen += 1;
        }
    }

    UserTurnInfo {
        current_pick_no: (current_idx + 1) as u16,
        current_round: (round_0 + 1) as u8,
        on_the_clock,
        next_user_pick_no,
        picks_until_user,
        horizon_user_pick_no,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::types::{KeeperDeclaration, RosterSlots, ScoringSettings};

    fn test_league(draft_type: &str, third_round_reversal: bool, keepers: Vec<KeeperDeclaration>) -> LeagueFormat {
        LeagueFormat {
            schema_version: 1,
            league_id: "test-12".to_string(),
            name: "Test 12-Team".to_string(),
            platform: "espn".to_string(),
            num_teams: 12,
            draft_type: draft_type.to_string(),
            third_round_reversal,
            default_user_slot: 0,
            num_weeks: 17,
            week_weights: vec![1.0; 17],
            roster_slots: RosterSlots {
                qb: 1,
                rb: 2,
                wr: 2,
                te: 1,
                flex: 1,
                superflex: 0,
                k: 1,
                dst: 1,
                bench: 7,
            },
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
            keepers,
        }
    }

    fn make_picks(count: usize, league: &LeagueFormat) -> Vec<DraftPickRecord> {
        let is_snake = is_snake_draft(&league.draft_type);
        (0..count)
            .map(|i| {
                let (r0, slot) = slot_for_pick(i, league.num_teams as usize, is_snake, league.third_round_reversal);
                DraftPickRecord {
                    pick_no: (i + 1) as u16,
                    round: (r0 + 1) as u8,
                    team_slot: slot as u8,
                    player_id: Some(i as u16),
                    is_keeper: false,
                }
            })
            .collect()
    }

    #[test]
    fn slot_for_pick_snake_linear_and_3rr() {
        // Snake: R1 forward, R2 reversed, R3 forward, R4 reversed
        assert_eq!(slot_for_pick(0, 12, true, false), (0, 0));
        assert_eq!(slot_for_pick(11, 12, true, false), (0, 11));
        assert_eq!(slot_for_pick(12, 12, true, false), (1, 11));
        assert_eq!(slot_for_pick(23, 12, true, false), (1, 0));
        assert_eq!(slot_for_pick(24, 12, true, false), (2, 0));
        assert_eq!(slot_for_pick(35, 12, true, false), (2, 11));

        // 3RR: R1 forward, R2 reversed, R3 reversed, R4 forward
        assert_eq!(slot_for_pick(24, 12, true, true), (2, 11));
        assert_eq!(slot_for_pick(35, 12, true, true), (2, 0));
        assert_eq!(slot_for_pick(36, 12, true, true), (3, 0));
        assert_eq!(slot_for_pick(47, 12, true, true), (3, 11));

        // Linear: always forward
        assert_eq!(slot_for_pick(12, 12, false, false), (1, 0));
        assert_eq!(slot_for_pick(23, 12, false, false), (1, 11));

        // Round-trip inverse check
        for is_snake in [false, true] {
            for trr in [false, true] {
                for p in 0..72 {
                    let (r, s) = slot_for_pick(p, 12, is_snake, trr);
                    assert_eq!(pick_for_slot_in_round(r, s, 12, is_snake, trr), p);
                }
            }
        }
    }

    #[test]
    fn keeper_prelock_populates_rosters_mask_and_pick_map() {
        let keepers = vec![
            KeeperDeclaration {
                team_slot: 0,
                round: 6,
                player_id: Some(23),
                player_name: "Bucky Irving".to_string(),
            },
            KeeperDeclaration {
                team_slot: 11,
                round: 1,
                player_id: Some(5),
                player_name: "Elite Keeper".to_string(),
            },
            // Duplicate player ID should be ignored
            KeeperDeclaration {
                team_slot: 3,
                round: 2,
                player_id: Some(23),
                player_name: "Duplicate".to_string(),
            },
        ];
        let league = test_league("snake", false, keepers);
        let pre = prelock_keepers(&league, 300);

        assert_eq!(pre.drafted_mask.count_ones(), 2);
        assert!(pre.drafted_mask.contains(23));
        assert!(pre.drafted_mask.contains(5));
        assert_eq!(pre.team_rosters[0], vec![23]);
        assert_eq!(pre.team_rosters[11], vec![5]);
        assert!(pre.team_rosters[3].is_empty());

        // Slot 0 in Round 6 (0-idx round 5, reversed) is overall_pick 5*12 + 11 = 71
        assert_eq!(pre.keeper_pick_map[71], Some(23));
        // Slot 11 in Round 1 (0-idx round 0, forward) is overall_pick 11
        assert_eq!(pre.keeper_pick_map[11], Some(5));
    }

    #[test]
    fn back_to_back_wheel_turn_1_12_and_2_01_advances_horizon() {
        let league = test_league("snake", false, vec![]);
        let pre = prelock_keepers(&league, 300);

        // 11 picks completed => Pick #12 (1.12, slot 11) is on the clock.
        let picks = make_picks(11, &league);
        let info = next_user_turn_info(&league, 11, &picks, &pre.keeper_pick_map);

        assert_eq!(info.current_pick_no, 12);
        assert_eq!(info.current_round, 1);
        assert!(info.on_the_clock);
        assert_eq!(info.next_user_pick_no, Some(13)); // 2.01
        assert_eq!(info.picks_until_user, 0);
        // Must advance past 2.01 to 3.12 (overall pick #36)
        assert_eq!(info.horizon_user_pick_no, Some(36));

        // After taking 1.12, at 2.01 (pick #13), next pick is 3.12 with 22 opponent picks.
        let picks_12 = make_picks(12, &league);
        let info_201 = next_user_turn_info(&league, 11, &picks_12, &pre.keeper_pick_map);
        assert_eq!(info_201.current_pick_no, 13);
        assert_eq!(info_201.current_round, 2);
        assert!(info_201.on_the_clock);
        assert_eq!(info_201.next_user_pick_no, Some(36));
        assert_eq!(info_201.picks_until_user, 22);
        assert_eq!(info_201.horizon_user_pick_no, Some(36));
    }

    #[test]
    fn back_to_back_wheel_turn_2_12_and_3_01_advances_horizon() {
        let league = test_league("snake", false, vec![]);
        let pre = prelock_keepers(&league, 300);

        // 23 picks completed => Pick #24 (2.12, slot 0) is on the clock.
        let picks = make_picks(23, &league);
        let info = next_user_turn_info(&league, 0, &picks, &pre.keeper_pick_map);

        assert_eq!(info.current_pick_no, 24);
        assert_eq!(info.current_round, 2);
        assert!(info.on_the_clock);
        assert_eq!(info.next_user_pick_no, Some(25)); // 3.01
        assert_eq!(info.picks_until_user, 0);
        // Must advance past 3.01 to 4.12 (overall pick #48)
        assert_eq!(info.horizon_user_pick_no, Some(48));
    }

    #[test]
    fn keeper_slots_skipped_in_picks_until_user_and_clock() {
        // Put keepers at 1.02 (slot 1) and 1.03 (slot 2)
        let keepers = vec![
            KeeperDeclaration {
                team_slot: 1,
                round: 1,
                player_id: Some(10),
                player_name: "K1".to_string(),
            },
            KeeperDeclaration {
                team_slot: 2,
                round: 1,
                player_id: Some(11),
                player_name: "K2".to_string(),
            },
        ];
        let league = test_league("snake", false, keepers);
        let pre = prelock_keepers(&league, 300);

        // At 1.01 (0 picks made), user is slot 4 (pick #5).
        // Opponent picks before user: 1.01 (slot 0) and 1.04 (slot 3) => 2 non-keeper picks!
        let info = next_user_turn_info(&league, 4, &[], &pre.keeper_pick_map);
        assert_eq!(info.current_pick_no, 1);
        assert!(!info.on_the_clock);
        assert_eq!(info.next_user_pick_no, Some(5));
        assert_eq!(info.picks_until_user, 2);
        assert_eq!(info.horizon_user_pick_no, Some(5));
    }
}
