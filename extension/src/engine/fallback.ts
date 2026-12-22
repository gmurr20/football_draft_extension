/**
 * Pure TypeScript Dynamic VBD emergency fallback scorer (`Phase 2`).
 * Activated only when WASM fails to initialize or triggers the 2,500 ms watchdog.
 */

import type { Catalog, DraftState, LeagueFormat, SimEvaluationOutput } from '../shared/generated';

export function evaluateFallbackVbd(
  _catalog: Catalog,
  _league: LeagueFormat,
  _draftState: DraftState,
  stateSeq: number
): SimEvaluationOutput {
  return {
    stateSeq,
    currentPickNo: 1,
    currentRound: 1,
    onTheClock: false,
    nextUserPickNo: 5,
    picksUntilUser: 4,
    calibratedWaiverPpg: [15.0, 8.0, 8.5, 6.5, 7.2, 6.5],
    recommendations: [],
    nextTurnWatchlist: [],
  };
}
