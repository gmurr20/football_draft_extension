/**
 * Single source of truth for all ESPN draft-room CSS selectors & DOM attributes (`Phase 5`).
 * Do NOT place ESPN CSS selectors or DOM attribute patterns outside this module.
 *
 * Strictly read-only advisory: selectors target observation nodes only (pick history
 * and visible available-player queue) — never draft/queue/autopick action controls.
 */

export const ESPN_SELECTORS = {
  draftRoomRoot:
    '[data-testid="draft-app"], [data-testid="espn-draft-room"], [class*="draft-app"], [class*="DraftRoom"], .draft-container, .draft-board-container',
  pickHistoryContainer:
    '[data-testid="pick-history"], [data-testid="pick-history-list"], [class*="pick-history"], [class*="pickHistory"], [class*="picklist"], [class*="PickHistory"], [class*="DraftLog"], .draft-column__list',
  pickHistoryItem:
    '[data-testid="pick-history-item"], [class*="pick-message"], [class*="PickMessage"], [class*="pick-history__item"], [class*="pickItem"], .picklist__item, .draft-column__item',
  pickNo:
    '[data-testid="pick-number"], [class*="pick-number"], [class*="pickNumber"], .picklist__pick-number, .pick-history__pick-no',
  pickPlayerName:
    '[data-testid="pick-player-name"], [class*="pick-player"], [class*="playerinfo__playername"], [class*="player-column__athlete"] span, [class*="player-column__athlete"] a, .picklist__player-name, .AnchorLink',
  pickPlayerMeta:
    '[data-testid="pick-player-meta"], [class*="pick-player-meta"], [class*="playerinfo__playerpos"], [class*="player-column__position"], .picklist__player-meta',
  pickTeamSlot:
    '[data-testid="pick-team-slot"], [class*="pick-team"], [class*="team-name"], .picklist__team-name, .team-slot',
  playerQueueContainer:
    '[data-testid="player-queue"], [data-testid="available-players"], [class*="players-table"], [class*="draft-players"], [class*="PlayerTable"], .players-table',
  playerQueueRow:
    '[data-testid="player-row"], [class*="players-table"] [class*="Table__TR"], [class*="draft-players"] tr, [class*="playerTableRow"], .players-table .Table__TR--lg, .player-row',
  queuePlayerName:
    '[data-testid="queue-player-name"], [class*="player-column__athlete"] a, [class*="player-column__athlete"] span, [class*="playerinfo__playername"], .AnchorLink',
  queuePlayerPosTeam:
    '[data-testid="queue-player-meta"], [class*="player-column__position"], [class*="playerinfo__playerteam"], [class*="playerinfo__playerpos"]',
  pickFallbackRow: 'li, [role="listitem"], [role="row"], div',
} as const;

export const ESPN_DOM_ATTRS = {
  playerId: ['data-espn-player-id', 'data-player-id', 'data-athlete-id'],
  pickNo: ['data-pick-no', 'data-overall-pick', 'data-pick'],
  round: ['data-round'],
  teamSlot: ['data-team-slot', 'data-draft-slot', 'data-team-id'],
  keeper: ['data-keeper', 'data-is-keeper'],
} as const;

export type EspnSelectorKey = keyof typeof ESPN_SELECTORS;
export type EspnAttrKey = keyof typeof ESPN_DOM_ATTRS;

/** Queries the first element matching a centralized ESPN selector chain. */
export function queryEspnFirst(root: ParentNode, key: EspnSelectorKey): Element | null {
  return root.querySelector(ESPN_SELECTORS[key]);
}

/** Queries all elements matching a centralized ESPN selector chain. */
export function queryEspnAll(root: ParentNode, key: EspnSelectorKey): Element[] {
  return Array.from(root.querySelectorAll(ESPN_SELECTORS[key]));
}

/** Reads the first non-empty attribute value from a centralized ESPN attribute list. */
export function readEspnAttr(el: Element, key: EspnAttrKey): string | null {
  for (const attr of ESPN_DOM_ATTRS[key]) {
    const val = el.getAttribute(attr);
    if (val !== null && val.trim().length > 0) {
      return val.trim();
    }
  }
  return null;
}
