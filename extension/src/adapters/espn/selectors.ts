/**
 * Single source of truth for all ESPN draft-room CSS selectors (`Phase 5`).
 * Do NOT place ESPN DOM selectors outside this module.
 */

export const ESPN_SELECTORS = {
  draftRoomRoot: '[data-testid="draft-app"], .draft-container, #fitt-analytics',
  pickHistoryItem: '[data-testid="pick-history-item"], .picklist__item, .draft-column__item',
  playerQueueRow: '[data-testid="player-row"], .playerinfo__playername',
} as const;
