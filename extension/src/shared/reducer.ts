/**
 * Idempotent draft state reducer (`Phase 3`).
 * Deduplicates picks by `(draftId, pickNo)` and prevents duplicate `playerId` locks.
 */

import type { DraftPickRecord, DraftState } from './generated';

export function createInitialDraftState(draftId = 'manual-draft', userSlot = 4): DraftState {
  return {
    draftId,
    userSlot,
    picks: [],
    hostBoardOrder: [],
  };
}

export function applyPickIdempotent(state: DraftState, pick: DraftPickRecord): DraftState {
  const alreadyHasPickNo = state.picks.some((p) => p.pickNo === pick.pickNo);
  const alreadyHasPlayer =
    pick.playerId !== null && state.picks.some((p) => p.playerId === pick.playerId);
  if (alreadyHasPickNo || alreadyHasPlayer) {
    return state;
  }
  const nextPicks = [...state.picks, pick].sort((a, b) => a.pickNo - b.pickNo);
  return {
    ...state,
    picks: nextPicks,
  };
}
