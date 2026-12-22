/**
 * ESPN `mSettings` league format normalizer, DOM pick normalizer,
 * visible `hostBoardOrder` mapper, and optional passive WS frame parser (`Phase 5`).
 *
 * Pure, side-effect-free TypeScript module: zero DOM selectors, zero network calls,
 * and zero auth/cookie handling.
 */

import type {
  Catalog,
  LeagueFormat,
  PlayerRecord,
  RosterSlots,
  ScoringSettings,
} from '../../shared/generated';
import type { DraftPickEvent } from '../types';

export const ESPN_PLATFORM_ID = 'espn' as const;

// ---------------------------------------------------------------------------
// Public DTOs
// ---------------------------------------------------------------------------

export interface RawEspnDomPick {
  pickNo?: number | string | null;
  round?: number | string | null;
  teamSlot?: number | string | null;
  playerName: string;
  posTeamText?: string;
  pos?: string;
  team?: string;
  espnPlayerId?: string | number | null;
  isKeeper?: boolean;
  timestampMs?: number;
}

export interface RawEspnQueueRow {
  playerName: string;
  posTeamText?: string;
  pos?: string;
  team?: string;
  espnPlayerId?: string | number | null;
  rank?: number;
}

export interface UnmatchedEspnPick {
  pickNo: number;
  round: number;
  teamSlot: number;
  rawPlayerName: string;
  rawPos?: string;
  rawTeam?: string;
  espnPlayerId?: string;
}

export interface EspnDomNormalizationResult {
  events: DraftPickEvent[];
  unmatched: UnmatchedEspnPick[];
}

export interface EspnWsPickFrame {
  pickNo?: number;
  playerId?: string;
  teamSlot?: number;
}

export interface EspnScoringItem {
  statId: number;
  points?: number;
  pointsOverrides?: Record<string, number>;
}

export interface EspnMSettingsInner {
  name?: string;
  size?: number;
  draftSettings?: {
    type?: string;
    pickOrder?: number[];
    isThirdRoundReversal?: boolean;
    thirdRoundReversal?: boolean;
    keeperCount?: number;
  };
  rosterSettings?: {
    lineupSlotCounts?: Record<string, number>;
  };
  scoringSettings?: {
    scoringItems?: EspnScoringItem[] | Record<string, number>;
  };
  scheduleSettings?: {
    matchupPeriodCount?: number;
    playoffMatchupPeriodLength?: number;
  };
}

export interface EspnMSettingsPayload {
  id?: number | string;
  seasonId?: number;
  settings?: EspnMSettingsInner;
  teams?: Array<{ id?: number }>;
  // Also allow already-unwrapped `settings` objects directly.
  name?: string;
  size?: number;
  draftSettings?: EspnMSettingsInner['draftSettings'];
  rosterSettings?: EspnMSettingsInner['rosterSettings'];
  scoringSettings?: EspnMSettingsInner['scoringSettings'];
  scheduleSettings?: EspnMSettingsInner['scheduleSettings'];
}

export interface PlayerMatchQuery {
  espnPlayerId?: string | number | null;
  name?: string;
  pos?: string;
  team?: string;
  posTeamText?: string;
}

// ---------------------------------------------------------------------------
// ESPN Numeric ID Maps
// ---------------------------------------------------------------------------

/** ESPN `rosterSettings.lineupSlotCounts` numeric slot IDs -> `RosterSlots` keys. */
const ESPN_LINEUP_SLOT_MAP: Record<number, keyof RosterSlots> = {
  0: 'qb',
  2: 'rb',
  3: 'flex', // RB/WR flex folds into generic flex
  4: 'wr',
  5: 'flex', // WR/TE flex folds into generic flex
  6: 'te',
  7: 'superflex', // OP / Superflex (QB/RB/WR/TE)
  16: 'dst',
  17: 'k',
  20: 'bench',
  23: 'flex', // Standard RB/WR/TE FLEX
};

/** ESPN `scoringSettings.scoringItems` numeric stat IDs -> `ScoringSettings` keys. */
const ESPN_SCORING_STAT_MAP: Record<number, keyof ScoringSettings> = {
  3: 'pass_yd_pts',
  4: 'pass_td_pts',
  19: 'two_pt_conv_pts',
  20: 'int_pts',
  24: 'rush_yd_pts',
  25: 'rush_td_pts',
  42: 'rec_yd_pts',
  43: 'rec_td_pts',
  53: 'rec_pts',
  72: 'fumble_lost_pts',
  74: 'fg_50_plus_pts',
  77: 'fg_40_49_pts',
  80: 'fg_0_39_pts',
  86: 'xp_made_pts',
};

const DEFAULT_SCORING: ScoringSettings = {
  pass_yd_pts: 0.04,
  pass_td_pts: 4.0,
  int_pts: -2.0,
  rush_yd_pts: 0.1,
  rush_td_pts: 6.0,
  rec_pts: 0.0,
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
};

const DEFAULT_ROSTER_SLOTS: RosterSlots = {
  qb: 1,
  rb: 2,
  wr: 2,
  te: 1,
  flex: 1,
  superflex: 0,
  k: 1,
  dst: 1,
  bench: 7,
};

const TEAM_ALIAS_MAP: Record<string, string> = {
  JAC: 'JAX',
  WSH: 'WAS',
  LA: 'LAR',
  STL: 'LAR',
  OAK: 'LV',
  SD: 'LAC',
  ARZ: 'ARI',
  SFO: 'SF',
  GBP: 'GB',
  NEP: 'NE',
  NOS: 'NO',
  TBB: 'TB',
  KCC: 'KC',
  BLT: 'BAL',
  CLV: 'CLE',
  HST: 'HOU',
};

const POS_TO_ID: Record<string, number> = {
  QB: 0,
  RB: 1,
  WR: 2,
  TE: 3,
  K: 4,
  PK: 4,
  DST: 5,
  DEF: 5,
  'D/ST': 5,
};

const VALID_NFL_TEAMS = new Set<string>([
  'ARI', 'ATL', 'BAL', 'BUF', 'CAR', 'CHI', 'CIN', 'CLE',
  'DAL', 'DEN', 'DET', 'GB', 'HOU', 'IND', 'JAX', 'KC',
  'LAC', 'LAR', 'LV', 'MIA', 'MIN', 'NE', 'NO', 'NYG',
  'NYJ', 'PHI', 'PIT', 'SEA', 'SF', 'TB', 'TEN', 'WAS',
]);

// ---------------------------------------------------------------------------
// Internal Helpers
// ---------------------------------------------------------------------------

function finiteOr(value: unknown, fallback: number): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function nonNegInt(value: unknown, fallback = 0): number {
  const n = finiteOr(value, fallback);
  return Math.max(0, Math.floor(n));
}

function buildWeekWeights(numWeeks: number): number[] {
  const weeks = Math.max(1, Math.min(18, Math.floor(numWeeks)));
  const weights: number[] = [];
  for (let w = 0; w < weeks; w++) {
    const fromEnd = weeks - 1 - w;
    if (weeks >= 15 && fromEnd === 0) {
      weights.push(1.5);
    } else if (weeks >= 15 && fromEnd === 1) {
      weights.push(1.35);
    } else if (weeks >= 15 && fromEnd === 2) {
      weights.push(1.25);
    } else {
      weights.push(1.0);
    }
  }
  return weights;
}

function parsePositiveInt(val: number | string | null | undefined): number | null {
  if (typeof val === 'number') {
    return Number.isFinite(val) && val > 0 ? Math.floor(val) : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    // Handle direct integers or strings like "#12", "Pick 12", "Pk 12"
    const direct = Number(trimmed);
    if (Number.isFinite(direct) && direct > 0) {
      return Math.floor(direct);
    }
    const match = trimmed.match(/(\d+)/);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed) && parsed > 0) {
        return Math.floor(parsed);
      }
    }
  }
  return null;
}

function parseNonNegIntOrNull(val: number | string | null | undefined): number | null {
  if (typeof val === 'number') {
    return Number.isFinite(val) && val >= 0 ? Math.floor(val) : null;
  }
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const direct = Number(trimmed);
    if (Number.isFinite(direct) && direct >= 0) {
      return Math.floor(direct);
    }
    const match = trimmed.match(/(\d+)/);
    if (match) {
      const parsed = Number(match[1]);
      if (Number.isFinite(parsed) && parsed >= 0) {
        return Math.floor(parsed);
      }
    }
  }
  return null;
}

function snakeTeamSlotForPick(pickNo: number, numTeams: number): number {
  const safeTeams = Math.max(1, Math.floor(numTeams));
  const idx0 = Math.max(0, pickNo - 1);
  const round0 = Math.floor(idx0 / safeTeams);
  const offset = idx0 % safeTeams;
  return round0 % 2 === 1 ? safeTeams - 1 - offset : offset;
}

/** Normalizes a player name for deterministic Tier-2/3 matching. */
export function normalizePlayerName(name: string): string {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/\bd\/st\b/g, 'dst')
    .replace(/['’`.]/g, '')
    .replace(/[-_]/g, ' ')
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/** Normalizes an NFL team abbreviation using standard aliases (`JAC->JAX`, `WSH->WAS`, `LA->LAR`). */
export function normalizeTeamAbbr(team: string | undefined): string {
  if (!team) return '';
  const cleaned = team.trim().toUpperCase().replace(/[^A-Z]/g, '');
  if (!cleaned) return '';
  return TEAM_ALIAS_MAP[cleaned] ?? cleaned;
}

/** Normalizes a position string (`QB`, `RB`, `WR`, `TE`, `K`, `D/ST`, `DST`, `DEF`) into `pos_id`. */
export function normalizePosString(pos: string | undefined): number | null {
  if (!pos) return null;
  const cleaned = pos.trim().toUpperCase().replace(/[^A-Z/]/g, '');
  if (!cleaned) return null;
  const direct = POS_TO_ID[cleaned];
  if (direct !== undefined) return direct;
  // Strip trailing rank digits like "WR1" or "RB2"
  const lettersOnly = pos.trim().toUpperCase().replace(/[^A-Z/]/g, '');
  return POS_TO_ID[lettersOnly] ?? null;
}

/**
 * Parses combined ESPN metadata strings such as:
 * - `"CIN WR"` / `"WR - CIN"` / `"CIN · WR"` / `"JAX, WR"`
 * - `"BAL D/ST"` / `"D/ST · BAL"`
 */
export function parsePosTeamText(text: string | undefined): { pos?: string; team?: string } {
  if (!text) return {};
  const tokens = text
    .toUpperCase()
    .replace(/[·•|,\-()]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter(Boolean);

  let pos: string | undefined;
  let team: string | undefined;

  for (const tok of tokens) {
    if (!pos) {
      const strippedPos = tok.replace(/\d+$/, '');
      if (POS_TO_ID[strippedPos] !== undefined) {
        pos = strippedPos === 'D/ST' || strippedPos === 'DEF' ? 'DST' : strippedPos;
        continue;
      }
    }
    if (!team) {
      const aliased = normalizeTeamAbbr(tok);
      if (VALID_NFL_TEAMS.has(aliased)) {
        team = aliased;
      }
    }
  }

  return { pos, team };
}

function bigramDice(a: string, b: string): number {
  if (a === b) return 1.0;
  if (a.length < 2 || b.length < 2) return 0.0;
  const counts = new Map<string, number>();
  for (let i = 0; i < a.length - 1; i++) {
    const bg = a.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }
  let overlap = 0;
  for (let i = 0; i < b.length - 1; i++) {
    const bg = b.slice(i, i + 2);
    const prev = counts.get(bg) ?? 0;
    if (prev > 0) {
      overlap++;
      counts.set(bg, prev - 1);
    }
  }
  return (2 * overlap) / (a.length - 1 + (b.length - 1));
}

// ---------------------------------------------------------------------------
// 1. ESPN `mSettings` -> `LeagueFormat` Normalizer
// ---------------------------------------------------------------------------

/**
 * Maps an ESPN `mSettings` API payload into Draft Copilot's format-agnostic `LeagueFormat`.
 *
 * Supports arbitrary team counts (`4..=20`), roster configurations (`QB/RB/WR/TE/FLEX/SUPERFLEX/K/DST/BENCH`),
 * and scoring rules (Standard / Half-PPR / PPR, 4pt vs 6pt pass TD, etc.) with zero hardcoded strategy.
 */
export function normalizeEspnMSettings(
  mSettingsPayload: EspnMSettingsPayload | null | undefined,
  fallbackName = 'ESPN League'
): LeagueFormat {
  const root = mSettingsPayload ?? {};
  const settings: EspnMSettingsInner = root.settings ?? root;

  const rawNumTeams =
    settings.size ??
    settings.draftSettings?.pickOrder?.length ??
    root.teams?.length ??
    12;
  const numTeams = Math.max(4, Math.min(20, Math.floor(finiteOr(rawNumTeams, 12))));

  const rawDraftType = (settings.draftSettings?.type ?? 'SNAKE').toUpperCase();
  const draftType = rawDraftType === 'LINEAR' ? 'linear' : 'snake';

  const thirdRoundReversal = Boolean(
    settings.draftSettings?.isThirdRoundReversal ??
      settings.draftSettings?.thirdRoundReversal ??
      false
  );

  // Roster slots from numeric `lineupSlotCounts`
  const rawSlots = settings.rosterSettings?.lineupSlotCounts;
  let rosterSlots: RosterSlots;
  if (rawSlots && typeof rawSlots === 'object' && Object.keys(rawSlots).length > 0) {
    rosterSlots = {
      qb: 0,
      rb: 0,
      wr: 0,
      te: 0,
      flex: 0,
      superflex: 0,
      k: 0,
      dst: 0,
      bench: 0,
    };
    for (const [slotKey, count] of Object.entries(rawSlots)) {
      const slotId = Number(slotKey);
      const mappedKey = ESPN_LINEUP_SLOT_MAP[slotId];
      if (!mappedKey) continue;
      rosterSlots[mappedKey] += nonNegInt(count, 0);
    }
    const totalMapped =
      rosterSlots.qb +
      rosterSlots.rb +
      rosterSlots.wr +
      rosterSlots.te +
      rosterSlots.flex +
      rosterSlots.superflex +
      rosterSlots.k +
      rosterSlots.dst +
      rosterSlots.bench;
    if (totalMapped === 0) {
      rosterSlots = { ...DEFAULT_ROSTER_SLOTS };
    }
  } else {
    rosterSlots = { ...DEFAULT_ROSTER_SLOTS };
  }

  // Scoring settings from `scoringSettings.scoringItems` (array or statId-keyed object)
  const scoring: ScoringSettings = { ...DEFAULT_SCORING };
  const rawScoringItems = settings.scoringSettings?.scoringItems;
  if (Array.isArray(rawScoringItems)) {
    for (const item of rawScoringItems) {
      if (!item || typeof item !== 'object') continue;
      const statId = Math.floor(finiteOr(item.statId, -1));
      const key = ESPN_SCORING_STAT_MAP[statId];
      if (key && item.points !== undefined) {
        scoring[key] = finiteOr(item.points, scoring[key]);
      }
    }
  } else if (rawScoringItems && typeof rawScoringItems === 'object') {
    for (const [statKey, pts] of Object.entries(rawScoringItems)) {
      const statId = Number(statKey);
      const key = ESPN_SCORING_STAT_MAP[statId];
      if (key) {
        scoring[key] = finiteOr(pts, scoring[key]);
      }
    }
  }

  const rawWeeks = settings.scheduleSettings?.matchupPeriodCount;
  const numWeeks =
    rawWeeks !== undefined && finiteOr(rawWeeks, 0) >= 14 && finiteOr(rawWeeks, 0) <= 18
      ? Math.floor(finiteOr(rawWeeks, 17))
      : 17;

  const leagueId =
    root.id !== undefined && String(root.id).trim().length > 0
      ? `espn-${String(root.id).trim()}`
      : 'espn-league';

  const name =
    typeof settings.name === 'string' && settings.name.trim().length > 0
      ? settings.name.trim()
      : fallbackName;

  return {
    schema_version: 1,
    league_id: leagueId,
    name,
    platform: ESPN_PLATFORM_ID,
    num_teams: numTeams,
    draft_type: draftType,
    third_round_reversal: thirdRoundReversal,
    default_user_slot: 0,
    num_weeks: numWeeks,
    week_weights: buildWeekWeights(numWeeks),
    roster_slots: rosterSlots,
    scoring,
    keepers: [],
  };
}

// ---------------------------------------------------------------------------
// 2. 3-Tier Catalog Player Matcher
// ---------------------------------------------------------------------------

/**
 * Matches an ESPN player reference against the active catalog using 3-tier resolution:
 * 1. Exact `external_ids.espn_id`
 * 2. Normalized name + position + NFL team alias (or D/ST team match)
 * 3. Normalized name + position, or unambiguous fuzzy name + position (`Dice >= 0.85`)
 */
export function matchPlayerToCatalog(
  query: PlayerMatchQuery,
  catalog: Catalog
): PlayerRecord | null {
  const players = catalog.players;
  if (!players || players.length === 0) return null;

  // Tier 1: Exact ESPN external ID
  if (query.espnPlayerId !== undefined && query.espnPlayerId !== null) {
    const idStr = String(query.espnPlayerId).trim();
    if (idStr.length > 0) {
      const exactId = players.find((p) => p.external_ids.espn_id === idStr);
      if (exactId) return exactId;
    }
  }

  const parsedMeta = parsePosTeamText(query.posTeamText);
  const posId = normalizePosString(query.pos ?? parsedMeta.pos);
  const normTeam = normalizeTeamAbbr(query.team ?? parsedMeta.team);
  const normName = query.name ? normalizePlayerName(query.name) : '';

  // Special case for D/ST entries (e.g. "Ravens D/ST", "BAL D/ST")
  if (posId === 5 && normTeam) {
    const dstMatch = players.find(
      (p) => p.pos_id === 5 && normalizeTeamAbbr(p.team) === normTeam
    );
    if (dstMatch) return dstMatch;
  }

  if (!normName) return null;

  // Tier 2: Normalized name + pos + team alias
  if (posId !== null && normTeam) {
    const tier2 = players.find(
      (p) =>
        p.pos_id === posId &&
        normalizeTeamAbbr(p.team) === normTeam &&
        normalizePlayerName(p.name) === normName
    );
    if (tier2) return tier2;
  }

  // Tier 2b: Exact normalized name + pos (handles trades or missing team in DOM)
  if (posId !== null) {
    const sameNamePos = players.filter(
      (p) => p.pos_id === posId && normalizePlayerName(p.name) === normName
    );
    if (sameNamePos.length === 1) return sameNamePos[0];
  }

  // Tier 2c: Exact normalized name + team (when pos wasn't parsed)
  if (normTeam) {
    const sameNameTeam = players.filter(
      (p) => normalizeTeamAbbr(p.team) === normTeam && normalizePlayerName(p.name) === normName
    );
    if (sameNameTeam.length === 1) return sameNameTeam[0];
  }

  // Tier 2d: Unique exact normalized name across entire catalog
  const exactNameMatches = players.filter((p) => normalizePlayerName(p.name) === normName);
  if (exactNameMatches.length === 1) return exactNameMatches[0];

  // Tier 3: Unambiguous fuzzy name + pos match
  if (posId !== null && normName.length >= 4) {
    let best: PlayerRecord | null = null;
    let bestScore = 0;
    let secondBestScore = 0;

    for (const p of players) {
      if (p.pos_id !== posId) continue;
      const candNorm = normalizePlayerName(p.name);
      const score = bigramDice(normName, candNorm);
      if (score > bestScore) {
        secondBestScore = bestScore;
        bestScore = score;
        best = p;
      } else if (score > secondBestScore) {
        secondBestScore = score;
      }
    }

    if (best && bestScore >= 0.85 && bestScore - secondBestScore >= 0.05) {
      return best;
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// 3. ESPN DOM Picks -> Canonical `DraftPickEvent[]`
// ---------------------------------------------------------------------------

/**
 * Normalizes scraped ESPN DOM pick history rows into idempotent `DraftPickEvent[]`
 * sorted ascending by `pickNo`, plus any `unmatched` rows for manual confirmation.
 */
export function normalizeEspnDomPicks(
  draftId: string,
  rawDomPicks: readonly RawEspnDomPick[],
  catalog: Catalog,
  numTeams: number
): EspnDomNormalizationResult {
  const safeTeams = Math.max(1, Math.floor(finiteOr(numTeams, 12)));
  const seenPickNos = new Set<number>();
  const events: DraftPickEvent[] = [];
  const unmatched: UnmatchedEspnPick[] = [];

  for (let i = 0; i < rawDomPicks.length; i++) {
    const raw = rawDomPicks[i];
    if (!raw) continue;

    const pickNo = parsePositiveInt(raw.pickNo) ?? i + 1;
    if (seenPickNos.has(pickNo)) continue;
    seenPickNos.add(pickNo);

    const round = parsePositiveInt(raw.round) ?? Math.floor((pickNo - 1) / safeTeams) + 1;
    const rawSlot = parseNonNegIntOrNull(raw.teamSlot);
    const teamSlot =
      rawSlot !== null && rawSlot < safeTeams
        ? rawSlot
        : snakeTeamSlotForPick(pickNo, safeTeams);

    const parsedMeta = parsePosTeamText(raw.posTeamText);
    const rawPos = raw.pos?.trim().toUpperCase() || parsedMeta.pos;
    const rawTeam = normalizeTeamAbbr(raw.team ?? parsedMeta.team) || undefined;
    const espnPlayerId =
      raw.espnPlayerId !== undefined && raw.espnPlayerId !== null
        ? String(raw.espnPlayerId).trim() || undefined
        : undefined;

    const matched = matchPlayerToCatalog(
      {
        espnPlayerId,
        name: raw.playerName,
        pos: rawPos,
        team: rawTeam,
        posTeamText: raw.posTeamText,
      },
      catalog
    );

    const event: DraftPickEvent = {
      draftId,
      pickNo,
      round,
      teamSlot,
      catalogPlayerId: matched ? matched.id : null,
      rawPlayerName: raw.playerName,
      rawPos,
      rawTeam,
      isKeeper: Boolean(raw.isKeeper),
      source: 'espn-dom',
      timestampMs: typeof raw.timestampMs === 'number' && Number.isFinite(raw.timestampMs)
        ? raw.timestampMs
        : Date.now(),
    };

    events.push(event);

    if (!matched) {
      unmatched.push({
        pickNo,
        round,
        teamSlot,
        rawPlayerName: raw.playerName,
        rawPos,
        rawTeam,
        espnPlayerId,
      });
    }
  }

  events.sort((a, b) => a.pickNo - b.pickNo);
  unmatched.sort((a, b) => a.pickNo - b.pickNo);

  return { events, unmatched };
}

// ---------------------------------------------------------------------------
// 4. ESPN Visible Queue -> `hostBoardOrder` (`number[]`)
// ---------------------------------------------------------------------------

/**
 * Converts ESPN's visible available-player queue rows into a deduplicated ordered array
 * of catalog player IDs (`hostBoardOrder`) for opponent mixture modeling.
 */
export function mapHostBoardOrder(
  rawQueueRows: readonly RawEspnQueueRow[],
  catalog: Catalog
): number[] {
  const seen = new Set<number>();
  const order: number[] = [];

  for (const row of rawQueueRows) {
    if (!row) continue;
    const matched = matchPlayerToCatalog(
      {
        espnPlayerId: row.espnPlayerId,
        name: row.playerName,
        pos: row.pos,
        team: row.team,
        posTeamText: row.posTeamText,
      },
      catalog
    );
    if (matched && !seen.has(matched.id)) {
      seen.add(matched.id);
      order.push(matched.id);
    }
  }

  return order;
}

// ---------------------------------------------------------------------------
// 5. Optional Passive ESPN WebSocket Frame Parser (`SELECTED` / `AUTOPICK`)
// ---------------------------------------------------------------------------

const WS_ALLOWLIST_RE = /\b(?:SELECTED|AUTOPICK)\b/;

/**
 * Parses an allowlisted passive ESPN draft WebSocket text frame (`SELECTED` / `AUTOPICK`).
 * Returns `null` for any non-pick or unrecognized frame.
 */
export function parseEspnWsPickFrame(rawText: string): EspnWsPickFrame | null {
  if (typeof rawText !== 'string') return null;
  const trimmed = rawText.trim();
  if (!trimmed || !WS_ALLOWLIST_RE.test(trimmed)) {
    return null;
  }

  // Case A: JSON-encoded frame
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const kind = String(obj.type ?? obj.action ?? obj.event ?? '').toUpperCase();
      if (kind !== 'SELECTED' && kind !== 'AUTOPICK') {
        return null;
      }
      const pickNo = parsePositiveInt(
        (obj.pickNo ?? obj.overallPickNumber ?? obj.pickNumber ?? obj.pick) as
          | number
          | string
          | undefined
      );
      const rawPlayerId = obj.playerId ?? obj.athleteId ?? obj.espnPlayerId;
      const playerId =
        rawPlayerId !== undefined && rawPlayerId !== null && String(rawPlayerId).trim().length > 0
          ? String(rawPlayerId).trim()
          : undefined;
      const teamSlot = parseNonNegIntOrNull(
        (obj.teamSlot ?? obj.draftSlot ?? obj.slot) as number | string | undefined
      );

      const result: EspnWsPickFrame = {};
      if (pickNo !== null) result.pickNo = pickNo;
      if (playerId !== undefined) result.playerId = playerId;
      if (teamSlot !== null) result.teamSlot = teamSlot;

      return Object.keys(result).length > 0 ? result : null;
    } catch {
      return null;
    }
  }

  // Case B: Key-value delimited frame (e.g. `SELECTED|pickNo=3|playerId=3900034|teamSlot=2`)
  if (trimmed.includes('=')) {
    const result: EspnWsPickFrame = {};
    const pickMatch = trimmed.match(/(?:pickNo|pick|overallPickNumber)\s*=\s*(\d+)/i);
    if (pickMatch) {
      const parsed = Number(pickMatch[1]);
      if (Number.isFinite(parsed) && parsed > 0) result.pickNo = Math.floor(parsed);
    }
    const playerMatch = trimmed.match(/(?:playerId|athleteId|espnPlayerId)\s*=\s*([A-Za-z0-9_-]+)/i);
    if (playerMatch) {
      result.playerId = playerMatch[1];
    }
    const slotMatch = trimmed.match(/(?:teamSlot|draftSlot|slot)\s*=\s*(\d+)/i);
    if (slotMatch) {
      const parsed = Number(slotMatch[1]);
      if (Number.isFinite(parsed) && parsed >= 0) result.teamSlot = Math.floor(parsed);
    }
    return Object.keys(result).length > 0 ? result : null;
  }

  // Case C: Space/pipe-delimited ESPN draft token frame:
  // e.g. `SELECTED <teamSlot> <playerId> <pickNo>` or `SELECTED <pickNo> <playerId> <teamSlot>`
  // Convention: ESPN player IDs are typically 4-8 digits (or negative -16001..-16034 for D/ST),
  // epoch timestamps are 10-13 digits (skip), pickNo is 1..400, and teamSlot is 0..19.
  const parts = trimmed.split(/[\s|:,]+/).filter(Boolean);
  const actionIdx = parts.findIndex((p) => p === 'SELECTED' || p === 'AUTOPICK');
  if (actionIdx === -1) return null;

  const numericTokens = parts
    .slice(actionIdx + 1)
    .filter((tok) => /^-?\d+$/.test(tok));

  if (numericTokens.length === 0) return null;

  const result: EspnWsPickFrame = {};
  const smallNumbers: number[] = [];

  for (const tok of numericTokens) {
    const n = Number(tok);
    if (!Number.isFinite(n)) continue;
    const absDigits = tok.startsWith('-') ? tok.slice(1) : tok;
    // Skip 10+ digit unix timestamps (seconds or ms) and sentinel -1/0 slots
    if (absDigits.length >= 10 || n === -1) continue;
    if ((n <= -1000 || absDigits.length >= 4) && result.playerId === undefined) {
      result.playerId = tok;
    } else if (n >= 0) {
      smallNumbers.push(Math.floor(n));
    }
  }

  if (smallNumbers.length >= 1 && smallNumbers[0] > 0) {
    result.pickNo = smallNumbers[0];
  }
  if (smallNumbers.length >= 2 && smallNumbers[1] >= 0) {
    result.teamSlot = smallNumbers[1];
  }

  return Object.keys(result).length > 0 ? result : null;
}
