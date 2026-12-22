/**
 * Single source of truth for all ESPN draft-room CSS selectors & DOM attributes (`Phase 5`).
 * Do NOT place ESPN CSS selectors or DOM attribute patterns outside this module.
 *
 * Strictly read-only advisory: selectors target observation nodes only (pick history
 * and visible available-player queue) — never draft/queue/autopick action controls.
 */

export const ESPN_SELECTORS = {
  draftRoomRoot:
    '[data-testid="draft-app"], [data-testid="espn-draft-room"], .draft-container, .draft-board-container, #fitt-analytics',
  pickHistoryContainer:
    '[data-testid="pick-history"], [data-testid="pick-history-list"], .picklist, .pick-history__list, .draft-column__list',
  pickHistoryItem:
    '[data-testid="pick-history-item"], .picklist__item, .pick-history__item, .draft-column__item',
  pickNo:
    '[data-testid="pick-number"], .picklist__pick-number, .pick-history__pick-no, .pick-number',
  pickPlayerName:
    '[data-testid="pick-player-name"], .picklist__player-name, .playerinfo__playername, .player-column__athlete span',
  pickPlayerMeta:
    '[data-testid="pick-player-meta"], .picklist__player-meta, .playerinfo__playerpos, .player-column__position',
  pickTeamSlot:
    '[data-testid="pick-team-slot"], .picklist__team-name, .pick-history__team, .team-slot',
  playerQueueContainer:
    '[data-testid="player-queue"], [data-testid="available-players"], .players-table, .draft-players-table',
  playerQueueRow:
    '[data-testid="player-row"], .players-table .Table__TR--lg, .draft-players-table tbody tr, .player-row',
  queuePlayerName:
    '[data-testid="queue-player-name"], .player-column__athlete a, .playerinfo__playername, .AnchorLink',
  queuePlayerPosTeam:
    '[data-testid="queue-player-meta"], .player-column__position, .playerinfo__playerteam, .playerinfo__playerpos',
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
