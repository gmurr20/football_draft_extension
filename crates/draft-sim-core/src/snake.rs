//! Snake draft order, keeper pre-locks, and back-to-back wheel-turn math (`Phase 1`).

/// Map 0-indexed `overall_pick` to `(round_0_idx, team_slot)` under snake or linear order.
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
