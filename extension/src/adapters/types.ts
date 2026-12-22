/**
 * Normalized adapter event types and 3-tier player matching helpers
 * shared across Sleeper, ESPN, and Manual sources.
 */

import type { Catalog, PlayerRecord } from '../shared/generated';

export type AdapterPlatform = 'espn' | 'sleeper' | 'manual';

export type PickSource = 'sleeper' | 'espn-dom' | 'espn-ws' | 'manual';

export interface DraftPickEvent {
  draftId: string;
  /** 1-indexed overall pick number. */
  pickNo: number;
  /** 1-indexed round number. */
  round: number;
  /** 0-indexed draft seat (`0 .. numTeams - 1`). */
  teamSlot: number;
  catalogPlayerId: number | null;
  rawPlayerName?: string;
  rawPos?: string;
  rawTeam?: string;
  isKeeper: boolean;
  source: PickSource;
  timestampMs: number;
}

export interface UnmatchedPickNotice {
  draftId: string;
  pickNo: number;
  round: number;
  teamSlot: number;
  rawPlayerName: string;
  rawPos?: string;
  rawTeam?: string;
  externalId?: string;
  source: PickSource;
  /** Up to 3 candidate catalog player IDs for 1-click manual confirmation. */
  suggestedPlayerIds: number[];
  reason: string;
  timestampMs: number;
}

export type AdapterConnectionStatus =
  | 'disconnected'
  | 'connecting'
  | 'pre_draft'
  | 'live'
  | 'paused'
  | 'complete'
  | 'error';

export interface AdapterConnectionState {
  platform: AdapterPlatform;
  status: AdapterConnectionStatus;
  draftId: string | null;
  leagueId?: string | null;
  lastSyncMs: number | null;
  picksObserved: number;
  errorMessage?: string | null;
  pollIntervalMs?: number;
}

export type MatchConfidence = 'exact-id' | 'exact-name' | 'fuzzy' | 'unmatched';

export interface MatchPlayerQuery {
  sleeperId?: string | null;
  espnId?: string | null;
  name?: string | null;
  pos?: string | number | null;
  team?: string | null;
}

export interface PlayerMatchResult {
  playerId: number | null;
  confidence: MatchConfidence;
  candidates?: number[];
}

const TEAM_ALIASES: Record<string, string> = {
  JAC: 'JAX',
  WSH: 'WAS',
  LA: 'LAR',
  STL: 'LAR',
  SD: 'LAC',
  OAK: 'LV',
  LVR: 'LV',
  BLT: 'BAL',
  CLV: 'CLE',
  HST: 'HOU',
  ARZ: 'ARI',
  NWE: 'NE',
  NOR: 'NO',
  SFO: 'SF',
  TAM: 'TB',
  KAN: 'KC',
  GNB: 'GB',
  GBP: 'GB',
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

/**
 * Normalizes an NFL team abbreviation into the canonical catalog code
 * (e.g. `JAC -> JAX`, `WSH -> WAS`, `LA -> LAR`).
 */
export function normalizeTeamAbbr(team: string | null | undefined): string {
  if (!team) {
    return '';
  }
  const cleaned = team.trim().toUpperCase().replace(/[^A-Z]/g, '');
  if (!cleaned) {
    return '';
  }
  return TEAM_ALIASES[cleaned] ?? cleaned;
}

/**
 * Normalizes a position string or numeric `pos_id` into canonical catalog `0..5`
 * (`0=QB, 1=RB, 2=WR, 3=TE, 4=K, 5=DST`), or `null` if unknown.
 */
export function normalizePosId(pos: string | number | null | undefined): number | null {
  if (typeof pos === 'number') {
    return Number.isInteger(pos) && pos >= 0 && pos <= 5 ? pos : null;
  }
  if (typeof pos !== 'string') {
    return null;
  }
  const cleaned = pos.trim().toUpperCase().replace(/[^A-Z/]/g, '');
  if (!cleaned) {
    return null;
  }
  const exact = POS_TO_ID[cleaned];
  if (exact !== undefined) {
    return exact;
  }
  // Handle positional rank strings like "WR1", "RB2", "DST4"
  const lettersOnly = cleaned.replace(/\//g, '');
  return POS_TO_ID[lettersOnly] ?? null;
}

/**
 * Normalizes a player name for cross-platform matching:
 * - Lowercases and strips diacritics
 * - Removes apostrophes/periods and converts hyphens/slashes/punctuation to spaces
 * - Strips trailing generational suffixes (`Jr.`, `Sr.`, `II`, `III`, `IV`, `V`)
 * - Collapses whitespace
 */
export function normalizePlayerName(name: string): string {
  if (!name) {
    return '';
  }
  const stripped = name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/['’`.]/g, '')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();

  if (!stripped) {
    return '';
  }

  const tokens = stripped.split(/\s+/);
  while (
    tokens.length > 1 &&
    /^(jr|sr|ii|iii|iv|v)$/.test(tokens[tokens.length - 1])
  ) {
    tokens.pop();
  }
  return tokens.join(' ');
}

function levenshteinDistance(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;

  let prev = new Array<number>(b.length + 1);
  let curr = new Array<number>(b.length + 1);
  for (let j = 0; j <= b.length; j++) {
    prev[j] = j;
  }

  for (let i = 1; i <= a.length; i++) {
    curr[0] = i;
    const chA = a.charCodeAt(i - 1);
    for (let j = 1; j <= b.length; j++) {
      const cost = chA === b.charCodeAt(j - 1) ? 0 : 1;
      curr[j] = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
    }
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }

  return prev[b.length];
}

function computeNameSimilarity(normQuery: string, normCandidate: string): number {
  if (!normQuery || !normCandidate) {
    return 0;
  }
  if (normQuery === normCandidate) {
    return 1.0;
  }

  const maxLen = Math.max(normQuery.length, normCandidate.length);
  const editSim = 1 - levenshteinDistance(normQuery, normCandidate) / maxLen;

  const qTokens = normQuery.split(' ');
  const cTokens = normCandidate.split(' ');
  const qSet = new Set(qTokens);
  const cSet = new Set(cTokens);
  let overlap = 0;
  for (const t of qSet) {
    if (cSet.has(t)) {
      overlap++;
    }
  }
  const jaccard = overlap / Math.max(1, new Set([...qTokens, ...cTokens]).size);

  // Bonus when last names match exactly and first initial matches (e.g., "D. Achane" vs "DeVon Achane")
  let initialBonus = 0;
  if (qTokens.length >= 2 && cTokens.length >= 2) {
    const qLast = qTokens[qTokens.length - 1];
    const cLast = cTokens[cTokens.length - 1];
    if (qLast === cLast && qTokens[0][0] === cTokens[0][0]) {
      initialBonus = 0.2;
    }
  }

  return Math.min(0.99, Math.max(editSim, 0.55 * editSim + 0.45 * jaccard) + initialBonus);
}

/**
 * 3-tier player resolution shared across Sleeper & ESPN adapters:
 * 1. Exact `external_ids.sleeper_id` or `external_ids.espn_id` -> `'exact-id'`
 * 2. Normalized `name` + `pos` + NFL `team` alias (or DST team match) -> `'exact-name'`
 * 3. Fuzzy name + `pos` match with ambiguity guard -> `'fuzzy'` or `'unmatched'`
 */
export function matchPlayerToCatalog(
  catalog: Catalog | readonly PlayerRecord[],
  query: MatchPlayerQuery
): PlayerMatchResult {
  const players = Array.isArray(catalog) ? catalog : (catalog as Catalog).players;
  if (!players || players.length === 0) {
    return { playerId: null, confidence: 'unmatched', candidates: [] };
  }

  // Tier 1: Exact external ID match
  const sleeperId = query.sleeperId?.trim();
  if (sleeperId) {
    const sleeperUpper = sleeperId.toUpperCase();
    const bySleeper = players.find((p) => {
      const ext = p.external_ids?.sleeper_id;
      if (!ext) return false;
      return ext === sleeperId || (p.pos_id === 5 && ext.toUpperCase() === sleeperUpper);
    });
    if (bySleeper) {
      return { playerId: bySleeper.id, confidence: 'exact-id' };
    }
  }

  const espnId = query.espnId?.trim();
  if (espnId) {
    const byEspn = players.find((p) => p.external_ids?.espn_id === espnId);
    if (byEspn) {
      return { playerId: byEspn.id, confidence: 'exact-id' };
    }
  }

  const normName = normalizePlayerName(query.name ?? '');
  const targetPosId = normalizePosId(query.pos);
  const targetTeam = normalizeTeamAbbr(query.team);

  // Tier 2a: DST match by canonical team abbreviation
  if (targetPosId === 5 && targetTeam) {
    const dstMatches = players.filter(
      (p) => p.pos_id === 5 && normalizeTeamAbbr(p.team) === targetTeam
    );
    if (dstMatches.length === 1) {
      return { playerId: dstMatches[0].id, confidence: 'exact-name' };
    }
  }

  // Tier 2b: Exact normalized name (+ pos + team disambiguation)
  if (normName) {
    const exactNameMatches = players.filter((p) => normalizePlayerName(p.name) === normName);
    if (exactNameMatches.length > 0) {
      const byPosAndTeam = exactNameMatches.filter(
        (p) =>
          (targetPosId === null || p.pos_id === targetPosId) &&
          (!targetTeam || normalizeTeamAbbr(p.team) === targetTeam)
      );
      if (byPosAndTeam.length === 1) {
        return { playerId: byPosAndTeam[0].id, confidence: 'exact-name' };
      }

      if (targetPosId !== null) {
        const byPos = exactNameMatches.filter((p) => p.pos_id === targetPosId);
        if (byPos.length === 1) {
          return { playerId: byPos[0].id, confidence: 'exact-name' };
        }
      }

      if (exactNameMatches.length === 1 && targetPosId === null) {
        return { playerId: exactNameMatches[0].id, confidence: 'exact-name' };
      }
    }
  }

  // Tier 3: Fuzzy name + position match
  if (!normName) {
    return { playerId: null, confidence: 'unmatched', candidates: [] };
  }

  const pool =
    targetPosId !== null ? players.filter((p) => p.pos_id === targetPosId) : players;

  const scored: Array<{ id: number; score: number }> = [];
  for (const p of pool) {
    const candName = normalizePlayerName(p.name);
    let score = computeNameSimilarity(normName, candName);
    if (targetTeam && normalizeTeamAbbr(p.team) === targetTeam) {
      score = Math.min(0.99, score + 0.06);
    }
    if (score >= 0.55) {
      scored.push({ id: p.id, score });
    }
  }

  scored.sort((a, b) => b.score - a.score);
  const candidates = scored.slice(0, 3).map((s) => s.id);

  if (scored.length > 0) {
    const best = scored[0];
    const second = scored[1];
    const marginOk = !second || best.score - second.score >= 0.08;
    if (best.score >= 0.82 && marginOk) {
      return {
        playerId: best.id,
        confidence: 'fuzzy',
        candidates,
      };
    }
  }

  return {
    playerId: null,
    confidence: 'unmatched',
    candidates,
  };
}
