/**
 * Historical Draft Replay Playground engine.
 *
 * Parses past ESPN/Sleeper draft recaps (JSON, CSV, or pasted ESPN recap text)
 * and ESPN preseason rankings (`hostBoardOrder`), and drives deterministic
 * step-by-step or jump-to-turn replay in either Side-by-Side Audit or
 * Counterfactual mode.
 */

import type { Catalog, DraftState, LeagueFormat, PlayerRecord } from './generated';
import { applyPickIdempotent, slotForPick } from './reducer';

export type ReplayMode = 'audit' | 'counterfactual';

export interface ReplayPickEntry {
  pickNo: number;
  round: number;
  teamSlot: number;
  playerName: string;
  playerId: number | null;
  isKeeper: boolean;
}

export interface ReplaySubstitution {
  pickNo: number;
  originalName: string;
  substitutedName: string;
}

export interface ReplaySession {
  active: boolean;
  mode: ReplayMode;
  sourceLabel: string;
  entries: ReplayPickEntry[];
  cursorIndex: number;
  seed?: number;
  substitutions: Array<{
    pickNo: number;
    originalName: string;
    substitutedName: string;
  }>;
}

export interface ReplayStepResult {
  session: ReplaySession;
  draftState: DraftState;
  appliedPick: ReplayPickEntry | null;
  reachedUserTurn: boolean;
}

export interface ReplayJumpResult {
  session: ReplaySession;
  draftState: DraftState;
  appliedCount: number;
  reachedUserTurn: boolean;
}

// ---------------------------------------------------------------------------
// Name Normalization & Catalog Matching
// ---------------------------------------------------------------------------

const TEAM_ALIASES: Record<string, string> = {
  JAC: 'JAX',
  WSH: 'WAS',
  LA: 'LAR',
  LV: 'LV',
  OAK: 'LV',
  SD: 'LAC',
  STL: 'LAR',
  ARZ: 'ARI',
  BLT: 'BAL',
  CLV: 'CLE',
  HST: 'HOU',
  GBP: 'GB',
  KCC: 'KC',
  NEP: 'NE',
  NOS: 'NO',
  SFO: 'SF',
  TBB: 'TB',
};

const POS_CODE_MAP: Record<string, number> = {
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

const SUFFIX_RE = /\b(?:jr|sr|ii|iii|iv|v)\b\.?/gi;

export function normalizePlayerName(raw: string): string {
  return raw
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/['’`]/g, '')
    .replace(SUFFIX_RE, ' ')
    .replace(/[^a-zA-Z0-9\s]/g, ' ')
    .toLowerCase()
    .replace(/\s+/g, ' ')
    .trim();
}

function normalizeTeam(raw?: string): string | null {
  if (!raw) return null;
  const upper = raw.trim().toUpperCase().replace(/[^A-Z]/g, '');
  if (!upper) return null;
  return TEAM_ALIASES[upper] ?? upper;
}

function normalizePos(raw?: string): number | null {
  if (!raw) return null;
  const upper = raw.trim().toUpperCase();
  if (upper in POS_CODE_MAP) return POS_CODE_MAP[upper];
  const letters = upper.replace(/[^A-Z/]/g, '');
  return letters in POS_CODE_MAP ? POS_CODE_MAP[letters] : null;
}

interface CatalogMatcher {
  byNormName: Map<string, PlayerRecord[]>;
  byCompactName: Map<string, PlayerRecord[]>;
  byDstTeam: Map<string, PlayerRecord>;
  byId: Map<number, PlayerRecord>;
  players: PlayerRecord[];
}

function buildCatalogMatcher(catalog: Catalog): CatalogMatcher {
  const byNormName = new Map<string, PlayerRecord[]>();
  const byCompactName = new Map<string, PlayerRecord[]>();
  const byDstTeam = new Map<string, PlayerRecord>();
  const byId = new Map<number, PlayerRecord>();

  for (const player of catalog.players) {
    byId.set(player.id, player);

    const norm = normalizePlayerName(player.name);
    if (norm) {
      const list = byNormName.get(norm);
      if (list) list.push(player);
      else byNormName.set(norm, [player]);

      const compact = norm.replace(/\s+/g, '');
      const cList = byCompactName.get(compact);
      if (cList) cList.push(player);
      else byCompactName.set(compact, [player]);
    }

    if (player.pos_id === 5) {
      const normTeam = normalizeTeam(player.team);
      if (normTeam && !byDstTeam.has(normTeam)) {
        byDstTeam.set(normTeam, player);
      }
      // Also index DST nickname without "d st" / "dst" / "defense"
      const strippedDst = norm
        .replace(/\b(?:d\s*st|dst|def|defense)\b/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (strippedDst && strippedDst !== norm) {
        const list = byNormName.get(strippedDst);
        if (list) list.push(player);
        else byNormName.set(strippedDst, [player]);
      }
    }
  }

  return { byNormName, byCompactName, byDstTeam, byId, players: catalog.players };
}

function pickBestCandidate(
  candidates: PlayerRecord[],
  teamHint: string | null,
  posHint: number | null
): PlayerRecord {
  if (candidates.length === 1) return candidates[0];

  let filtered = candidates;
  if (posHint !== null) {
    const byPos = filtered.filter((p) => p.pos_id === posHint);
    if (byPos.length > 0) filtered = byPos;
  }
  if (teamHint !== null) {
    const byTeam = filtered.filter((p) => normalizeTeam(p.team) === teamHint);
    if (byTeam.length > 0) filtered = byTeam;
  }
  if (filtered.length === 1) return filtered[0];

  // Deterministic tie-break by lowest consensus ADP then ID
  return [...filtered].sort((a, b) => a.consensus_adp - b.consensus_adp || a.id - b.id)[0];
}

function matchPlayerInCatalog(
  matcher: CatalogMatcher,
  rawName: string,
  teamHintRaw?: string,
  posHintRaw?: string
): PlayerRecord | null {
  const cleanedName = rawName.trim();
  if (!cleanedName) return null;

  const teamHint = normalizeTeam(teamHintRaw);
  const posHint = normalizePos(posHintRaw);
  const norm = normalizePlayerName(cleanedName);
  if (!norm) return null;

  // 1. Exact normalized name
  const exact = matcher.byNormName.get(norm);
  if (exact && exact.length > 0) {
    return pickBestCandidate(exact, teamHint, posHint);
  }

  // 2. Compact alphanumeric name (handles A.J. vs AJ, D.K. vs DK)
  const compact = norm.replace(/\s+/g, '');
  const compactMatch = matcher.byCompactName.get(compact);
  if (compactMatch && compactMatch.length > 0) {
    return pickBestCandidate(compactMatch, teamHint, posHint);
  }

  // 3. DST special handling ("Ravens D/ST", "BAL DST", "49ers Defense")
  const looksLikeDst =
    posHint === 5 || /\b(?:d\/?st|def|defense)\b/i.test(cleanedName);
  if (looksLikeDst) {
    if (teamHint && matcher.byDstTeam.has(teamHint)) {
      return matcher.byDstTeam.get(teamHint) ?? null;
    }
    const strippedDst = norm
      .replace(/\b(?:d\s*st|dst|def|defense)\b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (strippedDst) {
      const dstCandidates = matcher.byNormName.get(strippedDst);
      if (dstCandidates && dstCandidates.length > 0) {
        return pickBestCandidate(dstCandidates, teamHint, 5);
      }
      const tokenTeam = normalizeTeam(strippedDst);
      if (tokenTeam && matcher.byDstTeam.has(tokenTeam)) {
        return matcher.byDstTeam.get(tokenTeam) ?? null;
      }
      const dstContains = matcher.players.filter(
        (p) => p.pos_id === 5 && normalizePlayerName(p.name).includes(strippedDst)
      );
      if (dstContains.length === 1) {
        return dstContains[0];
      }
    }
  }

  // 4. Token-level fallback: exact last name + first initial/prefix when unambiguous
  const tokens = norm.split(' ').filter(Boolean);
  if (tokens.length >= 2) {
    const first = tokens[0];
    const last = tokens[tokens.length - 1];
    const fuzzyCandidates = matcher.players.filter((p) => {
      const pTokens = normalizePlayerName(p.name).split(' ').filter(Boolean);
      if (pTokens.length < 2) return false;
      const pFirst = pTokens[0];
      const pLast = pTokens[pTokens.length - 1];
      if (pLast !== last) return false;
      return (
        pFirst === first ||
        pFirst.startsWith(first) ||
        first.startsWith(pFirst)
      );
    });
    if (fuzzyCandidates.length === 1) {
      return fuzzyCandidates[0];
    }
    if (fuzzyCandidates.length > 1 && (teamHint !== null || posHint !== null)) {
      const refined = fuzzyCandidates.filter(
        (p) =>
          (posHint === null || p.pos_id === posHint) &&
          (teamHint === null || normalizeTeam(p.team) === teamHint)
      );
      if (refined.length === 1) {
        return refined[0];
      }
    }
  }

  return null;
}

// ---------------------------------------------------------------------------
// CSV & Text Helpers
// ---------------------------------------------------------------------------

function stripBom(text: string): string {
  return text.replace(/^\uFEFF/, '');
}

function parseCsvRows(text: string, delimiter = ','): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else if (ch === '\n') {
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field);
    rows.push(row);
  }

  return rows.filter((r) => r.some((cell) => cell.trim().length > 0));
}

function parseBoolFlag(val: unknown): boolean {
  if (typeof val === 'boolean') return val;
  if (typeof val === 'number') return val !== 0;
  if (typeof val === 'string') {
    const norm = val.trim().toLowerCase();
    return norm === 'true' || norm === '1' || norm === 'yes' || norm === 'y' || norm === 'k' || norm === 'keeper';
  }
  return false;
}

function parsePositiveInt(val: unknown): number | null {
  if (typeof val === 'number' && Number.isFinite(val)) {
    const n = Math.floor(val);
    return n >= 0 ? n : null;
  }
  if (typeof val === 'string') {
    const cleaned = val.trim().replace(/^#/, '');
    if (!/^\d+$/.test(cleaned)) return null;
    const n = Number.parseInt(cleaned, 10);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

interface ExtractedPlayerSpec {
  playerName: string;
  teamHint?: string;
  posHint?: string;
  isKeeper: boolean;
}

/**
 * Strips inline ESPN/Sleeper suffixes like `, Atl RB`, `(CIN - WR)`, `[K]`, `(K)`, `Keeper`
 * from a player cell or recap fragment while preserving team/pos hints.
 */
function extractPlayerSpec(raw: string): ExtractedPlayerSpec {
  let working = raw.trim();
  let isKeeper = false;
  let teamHint: string | undefined;
  let posHint: string | undefined;

  // Detect and strip keeper markers
  if (/(?:\(\s*k(?:eeper)?\s*\)|\[\s*k(?:eeper)?\s*\]|\bkeeper\b|\bkept\b|★)/i.test(working)) {
    isKeeper = true;
    working = working
      .replace(/(?:\(\s*k(?:eeper)?\s*\)|\[\s*k(?:eeper)?\s*\]|\bkeeper\b|\bkept\b|★)/gi, ' ')
      .replace(/\s+/g, ' ')
      .trim();
  }

  // Strip ESPN injury tags appended directly (e.g. "Q", "IR", "O", "SSPD") after position
  // Pattern 1: "Bijan Robinson, Atl RB" or "Ravens D/ST, Bal D/ST"
  const commaMatch = working.match(
    /^(.+?),\s*([A-Za-z]{2,4})\s+(QB|RB|WR|TE|K|PK|DST|DEF|D\/ST)(?:\b.*)?$/i
  );
  if (commaMatch) {
    working = commaMatch[1].trim();
    teamHint = commaMatch[2].trim();
    posHint = commaMatch[3].trim();
  } else {
    // Pattern 2: "Ja'Marr Chase (CIN - WR)" or "Ja'Marr Chase (WR, CIN)" or "Ja'Marr Chase (CIN WR)"
    const parenMatch = working.match(
      /^(.+?)\s*\(\s*([A-Za-z/]{1,4})\s*[-,/\s]+\s*([A-Za-z/]{1,4})\s*\)\s*$/i
    );
    if (parenMatch) {
      const a = parenMatch[2].trim();
      const b = parenMatch[3].trim();
      if (normalizePos(b) !== null) {
        working = parenMatch[1].trim();
        teamHint = a;
        posHint = b;
      } else if (normalizePos(a) !== null) {
        working = parenMatch[1].trim();
        posHint = a;
        teamHint = b;
      }
    } else {
      // Pattern 3: "Bijan Robinson - ATL - RB" or "Bijan Robinson - RB"
      const dashMatch = working.match(
        /^(.+?)\s+[-–—]\s+(?:([A-Za-z]{2,4})\s*[-–—,\s]+\s*)?(QB|RB|WR|TE|K|PK|DST|DEF|D\/ST)\s*$/i
      );
      if (dashMatch) {
        working = dashMatch[1].trim();
        if (dashMatch[2]) teamHint = dashMatch[2].trim();
        posHint = dashMatch[3].trim();
      }
    }
  }

  // Strip trailing standalone team + pos if separated by space at end (e.g. "Bijan Robinson ATL RB")
  if (!posHint) {
    const trailingPosMatch = working.match(
      /^(.+?)\s+([A-Z]{2,3})\s+(QB|RB|WR|TE|K|PK|DST|DEF|D\/ST)$/
    );
    if (trailingPosMatch) {
      working = trailingPosMatch[1].trim();
      teamHint = trailingPosMatch[2];
      posHint = trailingPosMatch[3];
    }
  }

  return {
    playerName: working.replace(/\s+/g, ' ').trim(),
    teamHint,
    posHint,
    isKeeper,
  };
}

// ---------------------------------------------------------------------------
// 1. Draft Recap Parser (JSON / CSV / Pasted ESPN Draft Recap)
// ---------------------------------------------------------------------------

interface RawRecapItem {
  pickNo: number;
  round: number;
  rawTeamSlot: number | null;
  playerName: string;
  teamHint?: string;
  posHint?: string;
  explicitPlayerId: number | null;
  isKeeper: boolean;
}

function finalizeRecapItems(
  items: RawRecapItem[],
  matcher: CatalogMatcher,
  numTeams: number
): ReplayPickEntry[] {
  if (items.length === 0) return [];

  // Detect whether explicit numeric teamSlots look 1-indexed (all in 1..numTeams, none is 0)
  const explicitSlots = items
    .map((it) => it.rawTeamSlot)
    .filter((s): s is number => s !== null);
  const pickOneItem = items.find((it) => it.pickNo === 1);
  const looksOneIndexed =
    explicitSlots.length > 0 &&
    explicitSlots.every((s) => s >= 1 && s <= numTeams) &&
    !explicitSlots.includes(0) &&
    (explicitSlots.includes(numTeams) || pickOneItem?.rawTeamSlot === 1);

  const byPickNo = new Map<number, ReplayPickEntry>();

  for (const item of items) {
    if (item.pickNo < 1) continue;
    if (byPickNo.has(item.pickNo)) continue;

    const snake = slotForPick(item.pickNo - 1, numTeams, true, false);
    const round = item.round >= 1 ? item.round : snake.round0 + 1;

    let teamSlot = snake.teamSlot;
    if (item.rawTeamSlot !== null) {
      const adjusted = looksOneIndexed ? item.rawTeamSlot - 1 : item.rawTeamSlot;
      if (adjusted >= 0 && adjusted < numTeams) {
        teamSlot = adjusted;
      }
    }

    let matched: PlayerRecord | null = null;
    if (item.explicitPlayerId !== null && matcher.byId.has(item.explicitPlayerId)) {
      matched = matcher.byId.get(item.explicitPlayerId) ?? null;
    }
    if (!matched) {
      matched = matchPlayerInCatalog(matcher, item.playerName, item.teamHint, item.posHint);
    }

    byPickNo.set(item.pickNo, {
      pickNo: item.pickNo,
      round,
      teamSlot,
      playerName: matched ? matched.name : item.playerName,
      playerId: matched ? matched.id : null,
      isKeeper: item.isKeeper,
    });
  }

  return Array.from(byPickNo.values()).sort((a, b) => a.pickNo - b.pickNo);
}

function tryParseJsonRecap(
  cleaned: string,
  matcher: CatalogMatcher,
  numTeams: number
): ReplayPickEntry[] | null {
  if (!cleaned.startsWith('[') && !cleaned.startsWith('{')) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }

  let arr: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    arr = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.picks)) arr = obj.picks;
    else if (Array.isArray(obj.entries)) arr = obj.entries;
    else if (Array.isArray(obj.recap)) arr = obj.recap;
  }

  if (!arr || arr.length === 0) return [];

  const items: RawRecapItem[] = [];
  for (let i = 0; i < arr.length; i++) {
    const raw = arr[i];
    if (!raw || typeof raw !== 'object') continue;
    const rec = raw as Record<string, unknown>;

    const rawNameVal =
      rec.playerName ?? rec.player_name ?? rec.player ?? rec.name ?? '';
    const rawNameStr = typeof rawNameVal === 'string' ? rawNameVal.trim() : '';
    const explicitId = parsePositiveInt(rec.playerId ?? rec.player_id);

    if (!rawNameStr && explicitId === null) continue;

    const spec = extractPlayerSpec(rawNameStr);
    const pickNo =
      parsePositiveInt(rec.pickNo ?? rec.pick_no ?? rec.pick ?? rec.overall) ??
      i + 1;
    const round =
      parsePositiveInt(rec.round ?? rec.rd) ??
      Math.floor((Math.max(1, pickNo) - 1) / numTeams) + 1;
    const rawTeamSlot = parsePositiveInt(
      rec.teamSlot ?? rec.team_slot ?? rec.slot ?? rec.teamIndex
    );
    const isKeeper =
      spec.isKeeper || parseBoolFlag(rec.isKeeper ?? rec.is_keeper ?? rec.keeper);

    items.push({
      pickNo: Math.max(1, pickNo),
      round: Math.max(1, round),
      rawTeamSlot,
      playerName: spec.playerName || matcher.byId.get(explicitId ?? -1)?.name || 'Unknown',
      teamHint: spec.teamHint ?? (typeof rec.team === 'string' ? rec.team : undefined),
      posHint: spec.posHint ?? (typeof rec.pos === 'string' ? rec.pos : undefined),
      explicitPlayerId: explicitId,
      isKeeper,
    });
  }

  return finalizeRecapItems(items, matcher, numTeams);
}

const HEADER_PLAYER_KEYS = new Set([
  'playername',
  'player_name',
  'player',
  'name',
  'selection',
]);
const HEADER_PICK_KEYS = new Set([
  'pickno',
  'pick_no',
  'pick',
  'overall',
  'overallpick',
  'overall_pick',
  'no',
  '#',
]);
const HEADER_ROUND_KEYS = new Set(['round', 'rd', 'rnd']);
const HEADER_TEAM_KEYS = new Set([
  'teamslot',
  'team_slot',
  'slot',
  'team',
  'owner',
  'manager',
  'franchise',
  'draftslot',
  'draft_slot',
]);
const HEADER_KEEPER_KEYS = new Set([
  'iskeeper',
  'is_keeper',
  'keeper',
  'kept',
  'k',
]);
const HEADER_POS_KEYS = new Set(['pos', 'position']);
const HEADER_NFL_TEAM_KEYS = new Set(['nflteam', 'nfl_team', 'proteam', 'pro_team']);

function normalizeHeaderKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
}

function tryParseCsvRecap(
  cleaned: string,
  matcher: CatalogMatcher,
  numTeams: number
): ReplayPickEntry[] | null {
  const firstLine = cleaned.split(/\r?\n/, 1)[0] ?? '';
  if (!firstLine.includes(',') && !firstLine.includes('\t')) return null;

  const delimiter =
    firstLine.includes('\t') && !firstLine.includes(',') ? '\t' : ',';
  const rows = parseCsvRows(cleaned, delimiter);
  if (rows.length < 2) return null;

  const headers = rows[0].map((h) => normalizeHeaderKey(h));
  const findCol = (allowed: Set<string>): number =>
    headers.findIndex((h) => allowed.has(h));

  const playerCol = findCol(HEADER_PLAYER_KEYS);
  if (playerCol < 0) return null;

  const pickCol = findCol(HEADER_PICK_KEYS);
  const roundCol = findCol(HEADER_ROUND_KEYS);
  const teamCol = findCol(HEADER_TEAM_KEYS);
  const keeperCol = findCol(HEADER_KEEPER_KEYS);
  const posCol = findCol(HEADER_POS_KEYS);
  const nflTeamCol = findCol(HEADER_NFL_TEAM_KEYS);

  const items: RawRecapItem[] = [];
  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const rawPlayer = (row[playerCol] ?? '').trim();
    if (!rawPlayer) continue;

    const spec = extractPlayerSpec(rawPlayer);
    if (!spec.playerName) continue;

    const pickNo =
      (pickCol >= 0 ? parsePositiveInt(row[pickCol]) : null) ?? items.length + 1;
    const round =
      (roundCol >= 0 ? parsePositiveInt(row[roundCol]) : null) ??
      Math.floor((Math.max(1, pickNo) - 1) / numTeams) + 1;
    const rawTeamSlot = teamCol >= 0 ? parsePositiveInt(row[teamCol]) : null;
    const isKeeper =
      spec.isKeeper || (keeperCol >= 0 && parseBoolFlag(row[keeperCol]));
    const posHint =
      spec.posHint ?? (posCol >= 0 && row[posCol]?.trim() ? row[posCol].trim() : undefined);
    const teamHint =
      spec.teamHint ??
      (nflTeamCol >= 0 && row[nflTeamCol]?.trim() ? row[nflTeamCol].trim() : undefined);

    items.push({
      pickNo: Math.max(1, pickNo),
      round: Math.max(1, round),
      rawTeamSlot,
      playerName: spec.playerName,
      teamHint,
      posHint,
      explicitPlayerId: null,
      isKeeper,
    });
  }

  return finalizeRecapItems(items, matcher, numTeams);
}

function parseEspnRecapLines(
  cleaned: string,
  matcher: CatalogMatcher,
  numTeams: number
): ReplayPickEntry[] {
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const items: RawRecapItem[] = [];
  let currentRound = 0;
  let inRoundIdx = 0;

  for (const line of lines) {
    // Round header line: "Round 1", "ROUND 2", "Rd 3"
    const roundHeader = line.match(/^(?:round|rd)\s+(\d+)\b/i);
    if (roundHeader && line.length <= 24) {
      currentRound = Number.parseInt(roundHeader[1], 10);
      inRoundIdx = 0;
      continue;
    }

    // Skip table header noise
    if (/^(?:no\.?|pick|#|overall)\s+(?:player|selection)/i.test(line)) {
      continue;
    }
    if (/^[-=_]{3,}$/.test(line)) {
      continue;
    }

    let pickNo: number | null = null;
    let remainder = line;

    // Format A: "1.01 Bijan Robinson, Atl RB  Team Name" or "R1 P1 ..."
    const rdPkMatch = remainder.match(/^(\d+)\.(\d{1,2})\s+(.+)$/);
    if (rdPkMatch) {
      const rd = Number.parseInt(rdPkMatch[1], 10);
      const pkInRd = Number.parseInt(rdPkMatch[2], 10);
      if (rd >= 1 && pkInRd >= 1 && pkInRd <= numTeams) {
        currentRound = rd;
        pickNo = (rd - 1) * numTeams + pkInRd;
        remainder = rdPkMatch[3].trim();
      }
    }

    // Format B: "1. Ja'Marr Chase..." or "(1) Bijan Robinson..." or "1\tBijan Robinson..." or "1  Bijan Robinson..."
    if (pickNo === null) {
      const leadNumMatch = remainder.match(/^(?:\(?#?(\d{1,3})\)?[.):]?)\s+(.+)$/);
      if (leadNumMatch) {
        const parsedNum = Number.parseInt(leadNumMatch[1], 10);
        if (parsedNum >= 1 && parsedNum <= 512) {
          // If inside a Round header and the number resets to 1..numTeams while we're in round > 1
          if (currentRound > 1 && parsedNum <= numTeams && items.length >= numTeams) {
            pickNo = (currentRound - 1) * numTeams + parsedNum;
          } else {
            pickNo = parsedNum;
          }
          remainder = leadNumMatch[2].trim();
        }
      }
    }

    // Split off trailing fantasy team name column (tab or 2+ spaces or em-dash separator)
    // Example: "Bijan Robinson, Atl RB  Greg's Team" -> "Bijan Robinson, Atl RB"
    let playerFragment = remainder;
    let lineIsKeeper = false;

    const hasKeeperToken = (col: string): boolean =>
      /^(?:k|keeper|kept|true)$/i.test(col) ||
      /(?:\(\s*k(?:eeper)?\s*\)|\[\s*k(?:eeper)?\s*\]|\bkeeper\b|\bkept\b|★)/i.test(col);

    if (/\t/.test(remainder)) {
      const cols = remainder.split(/\t+/).map((c) => c.trim()).filter(Boolean);
      if (cols.length > 0) {
        playerFragment = cols[0];
        if (cols.slice(1).some(hasKeeperToken)) {
          lineIsKeeper = true;
        }
      }
    } else if (/\s{2,}/.test(remainder)) {
      const cols = remainder.split(/\s{2,}/).map((c) => c.trim()).filter(Boolean);
      if (cols.length > 0) {
        playerFragment = cols[0];
        if (cols.slice(1).some(hasKeeperToken)) {
          lineIsKeeper = true;
        }
      }
    } else {
      // Handle "Bijan Robinson, Atl RB Team Name" where only single space separates POS from Team Name
      const inlineEspn = remainder.match(
        /^(.+?,\s*[A-Za-z]{2,4}\s+(?:QB|RB|WR|TE|K|PK|DST|DEF|D\/ST))(?:\s+.*)?$/i
      );
      if (inlineEspn) {
        playerFragment = inlineEspn[1].trim();
        const trailing = remainder.slice(inlineEspn[1].length);
        if (/(?:\(\s*k(?:eeper)?\s*\)|\bkeeper\b|\bkept\b)/i.test(trailing)) {
          lineIsKeeper = true;
        }
      }
    }

    const spec = extractPlayerSpec(playerFragment);
    if (!spec.playerName) continue;

    inRoundIdx += 1;
    const resolvedPickNo =
      pickNo ??
      (currentRound >= 1
        ? (currentRound - 1) * numTeams + inRoundIdx
        : items.length + 1);
    const resolvedRound =
      currentRound >= 1
        ? Math.floor((resolvedPickNo - 1) / numTeams) + 1
        : Math.floor((resolvedPickNo - 1) / numTeams) + 1;

    items.push({
      pickNo: resolvedPickNo,
      round: resolvedRound,
      rawTeamSlot: null,
      playerName: spec.playerName,
      teamHint: spec.teamHint,
      posHint: spec.posHint,
      explicitPlayerId: null,
      isKeeper: spec.isKeeper || lineIsKeeper,
    });
  }

  return finalizeRecapItems(items, matcher, numTeams);
}

/**
 * Parses a past ESPN/Sleeper draft recap from JSON, CSV, or pasted ESPN Draft Recap text
 * into ordered `ReplayPickEntry[]` matched against `catalog.players`.
 */
export function parseDraftRecap(
  rawText: string,
  catalog: Catalog,
  numTeams: number
): ReplayPickEntry[] {
  const cleaned = stripBom(rawText).trim();
  if (!cleaned) return [];

  const teams = Math.max(1, Math.floor(numTeams || 12));
  const matcher = buildCatalogMatcher(catalog);

  const fromJson = tryParseJsonRecap(cleaned, matcher, teams);
  if (fromJson !== null) return fromJson;

  const fromCsv = tryParseCsvRecap(cleaned, matcher, teams);
  if (fromCsv !== null) return fromCsv;

  return parseEspnRecapLines(cleaned, matcher, teams);
}

// ---------------------------------------------------------------------------
// 2. ESPN Preseason Host Rankings Parser -> hostBoardOrder: number[]
// ---------------------------------------------------------------------------

function appendRemainingByAdp(orderedIds: number[], catalog: Catalog): number[] {
  const seen = new Set<number>(orderedIds);
  const remaining = catalog.players
    .filter((p) => !seen.has(p.id))
    .sort((a, b) => a.consensus_adp - b.consensus_adp || a.id - b.id);

  const result = [...orderedIds];
  for (const p of remaining) {
    result.push(p.id);
  }
  return result;
}

function tryParseJsonHostRankings(
  cleaned: string,
  matcher: CatalogMatcher
): number[] | null {
  if (!cleaned.startsWith('[') && !cleaned.startsWith('{')) return null;

  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch {
    return null;
  }

  let arr: unknown[] | null = null;
  if (Array.isArray(parsed)) {
    arr = parsed;
  } else if (parsed && typeof parsed === 'object') {
    const obj = parsed as Record<string, unknown>;
    if (Array.isArray(obj.hostBoardOrder)) arr = obj.hostBoardOrder;
    else if (Array.isArray(obj.rankings)) arr = obj.rankings;
    else if (Array.isArray(obj.players)) arr = obj.players;
  }

  if (!arr) return null;

  const ordered: number[] = [];
  const seen = new Set<number>();
  const pushId = (id: number | null) => {
    if (id !== null && matcher.byId.has(id) && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  };

  for (const item of arr) {
    if (typeof item === 'number' && Number.isInteger(item)) {
      pushId(item);
    } else if (typeof item === 'string') {
      const spec = extractPlayerSpec(item);
      const matched = matchPlayerInCatalog(
        matcher,
        spec.playerName,
        spec.teamHint,
        spec.posHint
      );
      pushId(matched ? matched.id : null);
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>;
      const explicitId = parsePositiveInt(rec.playerId ?? rec.player_id ?? rec.id);
      if (explicitId !== null && matcher.byId.has(explicitId)) {
        pushId(explicitId);
        continue;
      }
      const rawName = rec.playerName ?? rec.player_name ?? rec.player ?? rec.name;
      if (typeof rawName === 'string' && rawName.trim()) {
        const spec = extractPlayerSpec(rawName);
        const matched = matchPlayerInCatalog(
          matcher,
          spec.playerName,
          spec.teamHint ?? (typeof rec.team === 'string' ? rec.team : undefined),
          spec.posHint ?? (typeof rec.pos === 'string' ? rec.pos : undefined)
        );
        pushId(matched ? matched.id : null);
      }
    }
  }

  return ordered;
}

const RANK_HEADER_KEYS = new Set([
  'rank',
  'rk',
  'espn_rank',
  'espnrank',
  'overall',
  '#',
  'no',
]);

function tryParseCsvHostRankings(
  cleaned: string,
  matcher: CatalogMatcher
): number[] | null {
  const firstLine = cleaned.split(/\r?\n/, 1)[0] ?? '';
  if (!firstLine.includes(',') && !firstLine.includes('\t')) return null;

  const delimiter =
    firstLine.includes('\t') && !firstLine.includes(',') ? '\t' : ',';
  const rows = parseCsvRows(cleaned, delimiter);
  if (rows.length < 2) return null;

  const headers = rows[0].map((h) => normalizeHeaderKey(h));
  const playerCol = headers.findIndex((h) => HEADER_PLAYER_KEYS.has(h));
  if (playerCol < 0) return null;

  const rankCol = headers.findIndex((h) => RANK_HEADER_KEYS.has(h));
  const posCol = headers.findIndex((h) => HEADER_POS_KEYS.has(h));
  const teamCol = headers.findIndex(
    (h) => HEADER_NFL_TEAM_KEYS.has(h) || h === 'team'
  );

  const entries: Array<{ rank: number; rowIdx: number; playerId: number }> = [];
  const seen = new Set<number>();

  for (let i = 1; i < rows.length; i++) {
    const row = rows[i];
    const rawName = (row[playerCol] ?? '').trim();
    if (!rawName) continue;

    const spec = extractPlayerSpec(rawName);
    const matched = matchPlayerInCatalog(
      matcher,
      spec.playerName,
      spec.teamHint ?? (teamCol >= 0 ? row[teamCol] : undefined),
      spec.posHint ?? (posCol >= 0 ? row[posCol] : undefined)
    );
    if (!matched || seen.has(matched.id)) continue;

    seen.add(matched.id);
    const parsedRank = rankCol >= 0 ? parsePositiveInt(row[rankCol]) : null;
    entries.push({
      rank: parsedRank ?? i,
      rowIdx: i,
      playerId: matched.id,
    });
  }

  entries.sort((a, b) => a.rank - b.rank || a.rowIdx - b.rowIdx);
  return entries.map((e) => e.playerId);
}

function parsePlainHostRankingLines(
  cleaned: string,
  matcher: CatalogMatcher
): number[] {
  const lines = cleaned
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0);

  const ordered: number[] = [];
  const seen = new Set<number>();

  for (const line of lines) {
    if (/^(?:rank|rk|espn\s+.*rankings?|[-=_]{3,})/i.test(line)) continue;

    // Strip leading rank number: "1. Ja'Marr Chase", "2) Bijan Robinson", "3 - Saquon Barkley", "4\tJustin Jefferson"
    const stripped = line
      .replace(/^(?:\(?#?\d{1,3}\)?[.):\-\s]+)\s*/, '')
      .trim();
    if (!stripped) continue;

    // If tab or 2+ spaces separate columns, take first text column
    const fragment = stripped.split(/\t+|\s{2,}/)[0]?.trim() ?? stripped;
    const spec = extractPlayerSpec(fragment);
    if (!spec.playerName) continue;

    const matched = matchPlayerInCatalog(
      matcher,
      spec.playerName,
      spec.teamHint,
      spec.posHint
    );
    if (matched && !seen.has(matched.id)) {
      seen.add(matched.id);
      ordered.push(matched.id);
    }
  }

  return ordered;
}

/**
 * Parses ESPN preseason PPR rankings (JSON array, CSV with Player/Name column,
 * or newline-separated numbered list) into `hostBoardOrder: number[]`, appending
 * any remaining catalog players in `consensus_adp` order.
 */
export function parseEspnHostRankings(
  rawText: string,
  catalog: Catalog
): number[] {
  const cleaned = stripBom(rawText).trim();
  if (!cleaned) {
    return appendRemainingByAdp([], catalog);
  }

  const matcher = buildCatalogMatcher(catalog);

  const fromJson = tryParseJsonHostRankings(cleaned, matcher);
  if (fromJson !== null) {
    return appendRemainingByAdp(fromJson, catalog);
  }

  const fromCsv = tryParseCsvHostRankings(cleaned, matcher);
  if (fromCsv !== null) {
    return appendRemainingByAdp(fromCsv, catalog);
  }

  const fromLines = parsePlainHostRankingLines(cleaned, matcher);
  return appendRemainingByAdp(fromLines, catalog);
}

// ---------------------------------------------------------------------------
// 3. Replay Session Helpers & Stepping Engine
// ---------------------------------------------------------------------------

export function createReplaySession(
  entries: ReplayPickEntry[],
  sourceLabel: string,
  mode: ReplayMode = 'audit'
): ReplaySession {
  return {
    active: entries.length > 0,
    mode,
    sourceLabel: sourceLabel.trim() || 'Draft Recap',
    entries: [...entries],
    cursorIndex: 0,
    substitutions: [],
  };
}

/**
 * Advances `cursorIndex` past any replay entries whose `pickNo` has already been
 * applied to `draftState.picks` (for example, right after the user clicks `My Pick`
 * on a Copilot recommendation card during a counterfactual branch).
 */
function advanceCursorPastRecorded(
  session: ReplaySession,
  draftState: DraftState
): number {
  const recordedPickNos = new Set<number>(draftState.picks.map((p) => p.pickNo));
  let idx = Math.max(0, Math.min(session.cursorIndex, session.entries.length));
  while (idx < session.entries.length && recordedPickNos.has(session.entries[idx].pickNo)) {
    idx += 1;
  }
  return idx;
}

function collectDraftedPlayerIds(
  draftState: DraftState,
  league: LeagueFormat,
  excludeKeeperPlayerId: number | null
): Set<number> {
  const drafted = new Set<number>();
  for (const p of draftState.picks) {
    if (p.playerId !== null) {
      drafted.add(p.playerId);
    }
  }
  for (const k of league.keepers) {
    if (k.player_id !== null && k.player_id !== excludeKeeperPlayerId) {
      drafted.add(k.player_id);
    }
  }
  return drafted;
}

function findHighestRankedAvailable(
  draftState: DraftState,
  catalog: Catalog,
  draftedIds: Set<number>
): PlayerRecord | null {
  const byId = new Map<number, PlayerRecord>();
  for (const p of catalog.players) {
    byId.set(p.id, p);
  }

  // 1. Prefer live/imported hostBoardOrder
  for (const pid of draftState.hostBoardOrder) {
    if (!draftedIds.has(pid)) {
      const player = byId.get(pid);
      if (player) return player;
    }
  }

  // 2. Fallback to consensus_adp ascending
  let best: PlayerRecord | null = null;
  for (const p of catalog.players) {
    if (draftedIds.has(p.id)) continue;
    if (
      best === null ||
      p.consensus_adp < best.consensus_adp ||
      (p.consensus_adp === best.consensus_adp && p.id < best.id)
    ) {
      best = p;
    }
  }
  return best;
}

/**
 * Returns the historical `ReplayPickEntry` at the current replay cursor when
 * it belongs to `draftState.userSlot`, or `null` otherwise.
 */
export function getActualUserPickAtCurrentTurn(
  session: ReplaySession,
  draftState: DraftState
): ReplayPickEntry | null {
  if (!session.active || session.entries.length === 0) return null;
  const idx = advanceCursorPastRecorded(session, draftState);
  const entry = session.entries[idx];
  if (!entry) return null;
  return entry.teamSlot === draftState.userSlot ? entry : null;
}

/**
 * Steps the replay forward by one historical pick.
 *
 * - `'audit'`: applies the historical pick verbatim via `applyPickIdempotent`.
 * - `'counterfactual'`: if an opponent's historical `playerId` was already drafted
 *   (e.g., sniped by the user's counterfactual pick), automatically substitutes
 *   the highest-ranked available player by `draftState.hostBoardOrder` (or
 *   `consensus_adp`) and records it in `session.substitutions`.
 */
export function stepReplayOnePick(
  session: ReplaySession,
  draftState: DraftState,
  league: LeagueFormat,
  catalog: Catalog
): ReplayStepResult {
  if (!session.active || session.entries.length === 0) {
    return {
      session,
      draftState,
      appliedPick: null,
      reachedUserTurn: false,
    };
  }

  const idx = advanceCursorPastRecorded(session, draftState);
  if (idx >= session.entries.length) {
    const syncedSession: ReplaySession =
      idx === session.cursorIndex ? session : { ...session, cursorIndex: idx };
    return {
      session: syncedSession,
      draftState,
      appliedPick: null,
      reachedUserTurn: false,
    };
  }

  const entry = session.entries[idx];
  let nextDraftState = draftState;
  let nextSubstitutions = session.substitutions;
  let appliedPick: ReplayPickEntry = entry;

  if (session.mode === 'audit') {
    nextDraftState = applyPickIdempotent(draftState, {
      pickNo: entry.pickNo,
      round: entry.round,
      teamSlot: entry.teamSlot,
      playerId: entry.playerId,
      isKeeper: entry.isKeeper,
    });
  } else {
    // Counterfactual mode
    const draftedIds = collectDraftedPlayerIds(
      draftState,
      league,
      entry.isKeeper ? entry.playerId : null
    );
    const isOpponentPick = entry.teamSlot !== draftState.userSlot;
    const isSniped = entry.playerId !== null && draftedIds.has(entry.playerId);

    if (isOpponentPick && !entry.isKeeper) {
      const byId = new Map<number, PlayerRecord>();
      for (const p of catalog.players) {
        byId.set(p.id, p);
      }

      // Build fast host-rank map (1-indexed) from hostBoardOrder or consensus_adp
      const hostRankOf = new Map<number, number>();
      for (let i = 0; i < draftState.hostBoardOrder.length; i++) {
        const pid = draftState.hostBoardOrder[i];
        if (!hostRankOf.has(pid)) hostRankOf.set(pid, i + 1);
      }
      const getHostRank = (pid: number | null): number => {
        if (pid === null) return 9999;
        const r = hostRankOf.get(pid);
        if (r !== undefined) return r;
        const pl = byId.get(pid);
        return pl ? pl.consensus_adp : 9999;
      };

      // Identify keepers locked in future picks (pickNo > entry.pickNo) so we can compute
      // each available player's effective board rank in the live non-keeper pool.
      const futureKeeperIds = new Set<number>();
      for (const e of session.entries) {
        if (e.isKeeper && e.playerId !== null && e.pickNo > entry.pickNo) {
          futureKeeperIds.add(e.playerId);
        }
      }
      const effectiveRankOf = new Map<number, number>();
      let effRank = 0;
      for (let i = 0; i < draftState.hostBoardOrder.length; i++) {
        const pid = draftState.hostBoardOrder[i];
        if (effectiveRankOf.has(pid)) continue;
        if (!futureKeeperIds.has(pid)) {
          effRank += 1;
          effectiveRankOf.set(pid, effRank);
        } else {
          effectiveRankOf.set(pid, i + 1);
        }
      }
      const getEffectiveRank = (pid: number | null): number => {
        if (pid === null) return 9999;
        const r = effectiveRankOf.get(pid);
        return r !== undefined ? r : getHostRank(pid);
      };

      // Track this opponent's current roster (drafted picks + all their locked keepers)
      const oppPlayerIds = new Set<number>();
      for (const p of draftState.picks) {
        if (p.teamSlot === entry.teamSlot && p.playerId !== null) {
          oppPlayerIds.add(p.playerId);
        }
      }
      for (const k of league.keepers) {
        if (k.team_slot === entry.teamSlot && k.player_id !== null && k.player_id !== undefined) {
          oppPlayerIds.add(k.player_id);
        }
      }
      const oppPosCounts = [0, 0, 0, 0, 0, 0];
      for (const pid of oppPlayerIds) {
        const pl = byId.get(pid);
        if (pl && pl.pos_id >= 0 && pl.pos_id < 6) {
          oppPosCounts[pl.pos_id] += 1;
        }
      }

      // Compute strict starter needs & remaining non-keeper picks for this opponent
      const slots = league.roster_slots;
      const strictNeeds = [
        Math.max(0, slots.qb - oppPosCounts[0]),
        Math.max(0, slots.rb - oppPosCounts[1]),
        Math.max(0, slots.wr - oppPosCounts[2]),
        Math.max(0, slots.te - oppPosCounts[3]),
        Math.max(0, slots.k - oppPosCounts[4]),
        Math.max(0, slots.dst - oppPosCounts[5]),
      ];
      const totalStrictNeeds =
        strictNeeds[0] +
        strictNeeds[1] +
        strictNeeds[2] +
        strictNeeds[3] +
        strictNeeds[4] +
        strictNeeds[5];

      const totalRosterSpots =
        slots.qb +
        slots.rb +
        slots.wr +
        slots.te +
        slots.flex +
        slots.superflex +
        slots.k +
        slots.dst +
        slots.bench;
      const totalDraftRounds = Math.max(
        totalRosterSpots,
        Math.ceil(session.entries.length / Math.max(1, league.num_teams))
      );
      let futureKeepersForTeam = 0;
      for (const k of league.keepers) {
        if (k.team_slot === entry.teamSlot && k.round > entry.round) {
          futureKeepersForTeam += 1;
        }
      }
      const remainingFreePicks = Math.max(
        1,
        totalDraftRounds - entry.round + 1 - futureKeepersForTeam
      );
      const mustFillStrictStarter = totalStrictNeeds >= remainingFreePicks;

      const qbStarterCap = Math.max(1, slots.qb + slots.superflex);
      const teStarterCap = Math.max(1, slots.te);
      const kCap = slots.k > 0 ? slots.k : 0;
      const dstCap = slots.dst > 0 ? slots.dst : 0;

      const isPosAllowed = (posId: number): boolean => {
        if (posId < 0 || posId >= 6) return false;
        if (mustFillStrictStarter) {
          return strictNeeds[posId] > 0;
        }
        // Never draft positions with 0 roster slots (e.g. K/DST in no-K/DST leagues)
        if (posId === 4 && kCap === 0) return false;
        if (posId === 5 && dstCap === 0) return false;
        if (posId === 0 && slots.qb === 0 && slots.superflex === 0) return false;
        if (posId === 3 && slots.te === 0 && slots.flex === 0) return false;
        // Avoid K/DST before Round 13
        if ((posId === 4 || posId === 5) && entry.round < 13) return false;
        // Never draft 2nd K or 2nd DST (beyond starter slots)
        if (posId === 4 && oppPosCounts[4] >= kCap) return false;
        if (posId === 5 && oppPosCounts[5] >= dstCap) return false;
        // Avoid QB2/TE2 before Round 10
        if (posId === 0 && oppPosCounts[0] >= qbStarterCap && entry.round < 10) return false;
        if (posId === 3 && oppPosCounts[3] >= teStarterCap && entry.round < 10) return false;
        // Cap backup QBs/TEs so opponents never hoard 3+ QBs or 3+ TEs
        if (posId === 0 && oppPosCounts[0] >= qbStarterCap + 1) return false;
        if (posId === 3 && oppPosCounts[3] >= teStarterCap + 1) return false;
        return true;
      };

      const origPlayer = entry.playerId !== null ? byId.get(entry.playerId) ?? null : null;
      const historicalViolatesGuardrail =
        origPlayer !== null && !isPosAllowed(origPlayer.pos_id);

      // Build map of earlier non-keeper historical pickNos for displaced-player detection
      const earlierHistPickNo = new Map<number, number>();
      for (const prev of session.entries) {
        if (
          !prev.isKeeper &&
          prev.playerId !== null &&
          prev.pickNo < entry.pickNo &&
          !earlierHistPickNo.has(prev.playerId)
        ) {
          earlierHistPickNo.set(prev.playerId, prev.pickNo);
        }
      }

      // Seeded deterministic PRNG helper
      const hashU = (seedNum: number): number => {
        let x = (seedNum ^ 0x9e3779b9) >>> 0;
        x = Math.imul(x ^ (x >>> 16), 0x85ebca6b) >>> 0;
        x = Math.imul(x ^ (x >>> 13), 0xc2b2ae35) >>> 0;
        return ((x ^ (x >>> 16)) >>> 0) / 4294967296;
      };
      const simSeed = (session.seed ?? 20260815) & 0xfffffff;

      // 1. Detect ANY fallen/displaced top-60 player (by ESPN rank) who is roster-legal for this opponent.
      //    Prevents any top-60 star from falling >4 spots past their effective ESPN rank or historical pick,
      //    and guarantees top-35 ESPN non-keepers are scooped before Round 3 ends.
      let fallenCandidates: Array<{ player: PlayerRecord; urgency: number; rank: number }> = [];
      if (!mustFillStrictStarter) {
        for (const pl of catalog.players) {
          if (draftedIds.has(pl.id)) continue;
          if (!isPosAllowed(pl.pos_id)) continue;
          const hostRank = getHostRank(pl.id);
          if (hostRank > 60) continue;
          const effRank = getEffectiveRank(pl.id);
          const prevPick = earlierHistPickNo.get(pl.id);
          const displacedEarlier = prevPick !== undefined && entry.pickNo >= prevPick + 1;
          const overdueByRank = effRank + 4 <= entry.pickNo;
          const overdueTop35EndR3 = hostRank <= 35 && entry.pickNo >= 27 && effRank <= entry.pickNo;
          if (displacedEarlier || overdueByRank || overdueTop35EndR3) {
            const jitter =
              session.seed !== undefined
                ? (hashU(simSeed ^ Math.imul(entry.pickNo, 131) ^ Math.imul(pl.id, 17)) - 0.5) * 1.2
                : 0;
            fallenCandidates.push({
              player: pl,
              urgency: effRank + jitter,
              rank: hostRank,
            });
          }
        }
        fallenCandidates.sort((a, b) => a.urgency - b.urgency || a.rank - b.rank || a.player.id - b.player.id);
      }

      // 2. Check if the draft has diverged from history (user deviated or earlier substitution occurred)
      const hasDiverged =
        session.substitutions.length > 0 ||
        draftState.picks.some(
          (p) =>
            p.teamSlot === draftState.userSlot &&
            !p.isKeeper &&
            session.entries.some((e) => e.pickNo === p.pickNo && e.playerId !== p.playerId)
        );
      const roll = hashU(simSeed ^ Math.imul(entry.pickNo, 2654435761));
      const triggerStochasticPivot =
        hasDiverged &&
        !isSniped &&
        !mustFillStrictStarter &&
        !historicalViolatesGuardrail &&
        fallenCandidates.length === 0 &&
        roll < 0.30;

      if (
        isSniped ||
        mustFillStrictStarter ||
        historicalViolatesGuardrail ||
        fallenCandidates.length > 0 ||
        triggerStochasticPivot
      ) {
        let substitute: PlayerRecord | null = null;
        if (fallenCandidates.length > 0) {
          substitute = fallenCandidates[0].player;
        } else {
          // Score all roster-legal available players with realistic positional need + controlled seeded jitter
          const scorePool = (enforceGuardrails: boolean): PlayerRecord | null => {
            const pool: Array<{ player: PlayerRecord; score: number }> = [];
            for (const pl of catalog.players) {
              if (draftedIds.has(pl.id)) continue;
              if (enforceGuardrails && !isPosAllowed(pl.pos_id)) continue;
              const effRank = getEffectiveRank(pl.id);
              let needAdj = 0;
              if (strictNeeds[pl.pos_id] > 0) {
                if (pl.pos_id === 1 || pl.pos_id === 2) {
                  needAdj = entry.round <= 6 ? -3.0 : -4.0;
                } else if (pl.pos_id === 0 || pl.pos_id === 3) {
                  needAdj = entry.round >= 10 ? -8.0 : entry.round >= 6 ? -3.0 : -1.0;
                } else if (pl.pos_id === 4 || pl.pos_id === 5) {
                  needAdj = entry.round >= 14 ? -12.0 : -4.0;
                }
              } else if ((pl.pos_id === 1 || pl.pos_id === 2) && oppPosCounts[pl.pos_id] >= 5) {
                needAdj = 4.0;
              }
              const jitterSpread = mustFillStrictStarter ? 2.0 : session.seed !== undefined ? 6.5 : 0.0;
              const jitter =
                jitterSpread > 0
                  ? (hashU(simSeed ^ Math.imul(entry.pickNo, 131) ^ Math.imul(pl.id, 2654435761)) - 0.5) *
                    jitterSpread
                  : 0;
              pool.push({ player: pl, score: effRank + needAdj + jitter });
            }
            pool.sort((a, b) => a.score - b.score || a.player.id - b.player.id);
            return pool[0]?.player ?? null;
          };

          substitute = scorePool(true) ?? scorePool(false) ?? findHighestRankedAvailable(draftState, catalog, draftedIds);
        }

        const subId = substitute ? substitute.id : null;
        const subName = substitute ? substitute.name : 'Unmatched (Auto)';

        nextDraftState = applyPickIdempotent(draftState, {
          pickNo: entry.pickNo,
          round: entry.round,
          teamSlot: entry.teamSlot,
          playerId: subId,
          isKeeper: entry.isKeeper,
        });

        if (subId !== entry.playerId) {
          nextSubstitutions = [
            ...session.substitutions,
            {
              pickNo: entry.pickNo,
              originalName: entry.playerName,
              substitutedName: subName,
            },
          ];
        }

        appliedPick = {
          ...entry,
          playerId: subId,
          playerName: subName,
        };
      } else {
        nextDraftState = applyPickIdempotent(draftState, {
          pickNo: entry.pickNo,
          round: entry.round,
          teamSlot: entry.teamSlot,
          playerId: entry.playerId,
          isKeeper: entry.isKeeper,
        });
      }
    } else if (isOpponentPick && isSniped) {
      const substitute = findHighestRankedAvailable(draftState, catalog, draftedIds);
      const subId = substitute ? substitute.id : null;
      const subName = substitute ? substitute.name : 'Unmatched (Auto)';

      nextDraftState = applyPickIdempotent(draftState, {
        pickNo: entry.pickNo,
        round: entry.round,
        teamSlot: entry.teamSlot,
        playerId: subId,
        isKeeper: entry.isKeeper,
      });

      nextSubstitutions = [
        ...session.substitutions,
        {
          pickNo: entry.pickNo,
          originalName: entry.playerName,
          substitutedName: subName,
        },
      ];

      appliedPick = {
        ...entry,
        playerId: subId,
        playerName: subName,
      };
    } else {
      nextDraftState = applyPickIdempotent(draftState, {
        pickNo: entry.pickNo,
        round: entry.round,
        teamSlot: entry.teamSlot,
        playerId: entry.playerId,
        isKeeper: entry.isKeeper,
      });
    }
  }

  const nextCursor = idx + 1;
  const nextSession: ReplaySession = {
    ...session,
    cursorIndex: nextCursor,
    substitutions: nextSubstitutions,
  };

  const upcomingIdx = advanceCursorPastRecorded(nextSession, nextDraftState);
  const upcomingEntry = nextSession.entries[upcomingIdx];
  const reachedUserTurn =
    upcomingEntry !== undefined && upcomingEntry.teamSlot === nextDraftState.userSlot;

  return {
    session:
      upcomingIdx === nextSession.cursorIndex
        ? nextSession
        : { ...nextSession, cursorIndex: upcomingIdx },
    draftState: nextDraftState,
    appliedPick,
    reachedUserTurn,
  };
}

/**
 * Advances opponent picks until the next pick belongs to `draftState.userSlot`,
 * stopping BEFORE applying the user's turn so Copilot's Top 3 can be compared
 * side-by-side against `getActualUserPickAtCurrentTurn(session, draftState)`.
 */
export function jumpReplayToUserTurn(
  session: ReplaySession,
  draftState: DraftState,
  league: LeagueFormat,
  catalog: Catalog
): ReplayJumpResult {
  if (!session.active || session.entries.length === 0) {
    return {
      session,
      draftState,
      appliedCount: 0,
      reachedUserTurn: false,
    };
  }

  const startIdx = advanceCursorPastRecorded(session, draftState);
  let curSession: ReplaySession =
    startIdx === session.cursorIndex ? session : { ...session, cursorIndex: startIdx };
  let curState = draftState;
  let appliedCount = 0;

  while (curSession.cursorIndex < curSession.entries.length) {
    const nextEntry = curSession.entries[curSession.cursorIndex];
    if (nextEntry.teamSlot === curState.userSlot) {
      return {
        session: curSession,
        draftState: curState,
        appliedCount,
        reachedUserTurn: true,
      };
    }

    const prevCursor = curSession.cursorIndex;
    const step = stepReplayOnePick(curSession, curState, league, catalog);
    curSession = step.session;
    curState = step.draftState;
    if (step.appliedPick !== null) {
      appliedCount += 1;
    }

    if (curSession.cursorIndex <= prevCursor) {
      break;
    }
  }

  const finalEntry = curSession.entries[curSession.cursorIndex];
  return {
    session: curSession,
    draftState: curState,
    appliedCount,
    reachedUserTurn:
      finalEntry !== undefined && finalEntry.teamSlot === curState.userSlot,
  };
}

// ---------------------------------------------------------------------------
// 4. Backtest Grader (Replay/Copilot Roster vs Actual Historical Roster)
// ---------------------------------------------------------------------------

function normalizeActualNameKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/['.]/g, '')
    .replace(/-/g, ' ')
    .replace(/\b(jr|sr|ii|iii|iv|v)\b/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export interface ActualPlayerSeasonStat {
  name: string;
  pos: string;
  team: string;
  games: number;
  pprPts: number;
  pprPpg: number;
}

export interface ActualSeasonResults {
  season: number;
  weeksPlayed: number;
  source: string;
  players: Record<string, ActualPlayerSeasonStat>;
}

export const BACKTEST_START_EFFICIENCY = 0.90;
export const BACKTEST_WAIVER_BOOST_PER_WEEK = 3.5;

export interface BacktestRosterPick {
  round: number;
  pickNo: number;
  playerName: string;
  posId: number;
  team: string;
  isKeeper: boolean;
  changedFromActual: boolean;
  actualSeasonPts: number | null;
}

export interface ReplayBacktestGrade {
  grade: string;
  scoringSource: 'actual-2026' | 'projected';
  weeksScored: number;
  startEfficiencyPct: number;
  waiverBoostTotal: number;
  actualWeeklyPts: number;
  replayWeeklyPts: number;
  actualTotalPf: number;
  replayTotalPf: number;
  deltaWeeklyPts: number;
  deltaSeasonPts: number;
  replayLeagueRank: number;
  actualLeagueRank: number;
  numTeams: number;
  actualRosterCount: number;
  replayRosterCount: number;
  picksMatchedCount: number;
  picksComparedCount: number;
  replayRoster: BacktestRosterPick[];
  posDeltas: {
    qb: number;
    rb: number;
    wr: number;
    te: number;
    flex: number;
    k: number;
    dst: number;
  };
  isComplete: boolean;
}

function scorePlayerWeeklyPpg(p: PlayerRecord, league: LeagueFormat): number {
  const s = league.scoring;
  const b = p.raw_stats;
  const recBonus =
    p.pos_id === 1 ? s.rec_rb_bonus : p.pos_id === 2 ? s.rec_wr_bonus : p.pos_id === 3 ? s.rec_te_bonus : 0;
  const skill =
    b.pass_yds * s.pass_yd_pts +
    b.pass_td * s.pass_td_pts +
    b.interceptions * s.int_pts +
    b.rush_yds * s.rush_yd_pts +
    b.rush_td * s.rush_td_pts +
    b.rec * (s.rec_pts + recBonus) +
    b.rec_yds * s.rec_yd_pts +
    b.rec_td * s.rec_td_pts +
    b.fumbles_lost * s.fumble_lost_pts +
    b.two_pt_conv * s.two_pt_conv_pts;
  const special =
    p.pos_id === 4
      ? b.fg_0_39 * s.fg_0_39_pts +
        b.fg_40_49 * s.fg_40_49_pts +
        b.fg_50_plus * s.fg_50_plus_pts +
        b.xp_made * s.xp_made_pts
      : p.pos_id === 5
        ? b.dst_base_ppg * s.dst_multiplier
        : 0;
  return Math.max(0, skill + special);
}

function estimateWaiverFloors(catalog: Catalog, league: LeagueFormat): [number, number, number, number, number, number] {
  const floors: [number, number, number, number, number, number] = [14.5, 7.2, 9.0, 6.8, 7.2, 6.5];
  const byPos: number[][] = [[], [], [], [], [], []];
  for (const p of catalog.players) {
    if (p.pos_id >= 0 && p.pos_id < 6) {
      byPos[p.pos_id].push(scorePlayerWeeklyPpg(p, league));
    }
  }
  const slots = league.roster_slots;
  const n = Math.max(4, league.num_teams);
  const cutoffs = [
    Math.round((slots.qb + slots.superflex * 0.8) * n * 1.25),
    Math.round((slots.rb + slots.flex * 0.45) * n * 1.4),
    Math.round((slots.wr + slots.flex * 0.45) * n * 1.4),
    Math.round((slots.te + slots.flex * 0.1) * n * 1.25),
    Math.round(slots.k * n * 1.15),
    Math.round(slots.dst * n * 1.15),
  ];
  for (let pos = 0; pos < 6; pos++) {
    byPos[pos].sort((a, b) => b - a);
    const idx = Math.min(Math.max(0, cutoffs[pos]), Math.max(0, byPos[pos].length - 1));
    if (byPos[pos].length > 0 && Number.isFinite(byPos[pos][idx]) && byPos[pos][idx] > 0.5) {
      floors[pos] = byPos[pos][idx];
    }
  }
  return floors;
}

function evaluateRosterWeeklyWeighted(
  rosterIds: number[],
  catalog: Catalog,
  league: LeagueFormat,
  waiver: [number, number, number, number, number, number],
  actualResults?: ActualSeasonResults | null
): { total: number; totalPf: number; pos: { qb: number; rb: number; wr: number; te: number; flex: number; k: number; dst: number } } {
  const byId = new Map<number, PlayerRecord>();
  for (const p of catalog.players) byId.set(p.id, p);

  const useActual = Boolean(actualResults && Object.keys(actualResults.players).length > 0);
  const numWeeks = useActual
    ? Math.max(1, actualResults!.weeksPlayed || 15)
    : Math.max(1, league.num_weeks || 17);
  const maxActiveGames = Math.max(1, numWeeks - 1);

  const roster = rosterIds
    .map((id) => byId.get(id))
    .filter((p): p is PlayerRecord => p !== undefined)
    .map((p) => {
      if (useActual) {
        const key = normalizeActualNameKey(p.name);
        const stat = actualResults!.players[key];
        const games = stat ? Math.max(0, Math.min(maxActiveGames, stat.games)) : 0;
        const ppg = stat && stat.games > 0 ? stat.pprPts / stat.games : 0;
        return { p, ppg, games };
      }
      return { p, ppg: scorePlayerWeeklyPpg(p, league), games: maxActiveGames };
    });

  const weights =
    !useActual && league.week_weights.length === numWeeks
      ? league.week_weights
      : Array.from({ length: numWeeks }, () => 1.0);
  const slots = league.roster_slots;

  let wSum = 0;
  let total = 0;
  const acc = { qb: 0, rb: 0, wr: 0, te: 0, flex: 0, k: 0, dst: 0 };

  for (let w = 1; w <= numWeeks; w++) {
    const ww = weights[w - 1] ?? 1.0;
    wSum += ww;
    const avail: Array<Array<{ id: number; ppg: number }>> = [[], [], [], [], [], []];
    for (const item of roster) {
      if (item.p.bye_week === w) continue;
      // When grading on actual 2026 results, players only play in their actual number of games played
      // (deterministically spread across non-bye weeks so missed injury games trigger real bench/waiver fill-ins)
      if (useActual) {
        const nonByeWeekIdx = item.p.bye_week > 0 && w > item.p.bye_week ? w - 2 : w - 1;
        if (nonByeWeekIdx >= item.games) continue;
      }
      if (item.p.pos_id >= 0 && item.p.pos_id < 6) {
        avail[item.p.pos_id].push({ id: item.p.id, ppg: item.ppg });
      }
    }
    for (const list of avail) list.sort((a, b) => b.ppg - a.ppg);
    const used = new Set<number>();

    const fillStrict = (posId: number, count: number): number => {
      let pts = 0;
      const list = avail[posId];
      for (let i = 0; i < count; i++) {
        const cand = list[i];
        if (cand && cand.ppg > waiver[posId]) {
          used.add(cand.id);
          pts += cand.ppg;
        } else {
          pts += waiver[posId];
        }
      }
      return pts;
    };

    const qb = fillStrict(0, slots.qb);
    const rb = fillStrict(1, slots.rb);
    const wr = fillStrict(2, slots.wr);
    const te = fillStrict(3, slots.te);
    const k = fillStrict(4, slots.k);
    const dst = fillStrict(5, slots.dst);

    let flex = 0;
    const flexFloor = Math.max(waiver[1], waiver[2], waiver[3]);
    if (slots.flex > 0) {
      const pool = [1, 2, 3].flatMap((p) => avail[p]).filter((x) => !used.has(x.id)).sort((a, b) => b.ppg - a.ppg);
      for (let i = 0; i < slots.flex; i++) {
        if (pool[i] && pool[i].ppg > flexFloor) {
          used.add(pool[i].id);
          flex += pool[i].ppg;
        } else {
          flex += flexFloor;
        }
      }
    }
    if (slots.superflex > 0) {
      const sfFloor = Math.max(waiver[0], flexFloor);
      const pool = [0, 1, 2, 3].flatMap((p) => avail[p]).filter((x) => !used.has(x.id)).sort((a, b) => b.ppg - a.ppg);
      for (let i = 0; i < slots.superflex; i++) {
        if (pool[i] && pool[i].ppg > sfFloor) {
          used.add(pool[i].id);
          flex += pool[i].ppg;
        } else {
          flex += sfFloor;
        }
      }
    }

    const rawWeek = qb + rb + wr + te + flex + k + dst;
    const effWeek = useActual
      ? rawWeek * BACKTEST_START_EFFICIENCY + BACKTEST_WAIVER_BOOST_PER_WEEK
      : rawWeek;

    acc.qb += qb * ww;
    acc.rb += rb * ww;
    acc.wr += wr * ww;
    acc.te += te * ww;
    acc.flex += flex * ww;
    acc.k += k * ww;
    acc.dst += dst * ww;
    total += effWeek * ww;
  }

  const denom = wSum > 1e-6 ? wSum : 1;
  const weeklyAvg = total / denom;
  return {
    total: weeklyAvg,
    totalPf: weeklyAvg * numWeeks,
    pos: {
      qb: acc.qb / denom,
      rb: acc.rb / denom,
      wr: acc.wr / denom,
      te: acc.te / denom,
      flex: acc.flex / denom,
      k: acc.k / denom,
      dst: acc.dst / denom,
    },
  };
}

function deltaToGrade(deltaWeeklyPts: number): string {
  if (deltaWeeklyPts >= 5.0) return 'A+';
  if (deltaWeeklyPts >= 3.0) return 'A';
  if (deltaWeeklyPts >= 1.5) return 'A-';
  if (deltaWeeklyPts >= 0.4) return 'B+';
  if (deltaWeeklyPts >= -0.4) return 'B';
  if (deltaWeeklyPts >= -1.5) return 'B-';
  if (deltaWeeklyPts >= -3.0) return 'C+';
  return 'C';
}

export function gradeReplayBacktest(
  session: ReplaySession,
  draftState: DraftState,
  league: LeagueFormat,
  catalog: Catalog,
  actualResults?: ActualSeasonResults | null
): ReplayBacktestGrade {
  const mySlot = draftState.userSlot;
  const userActualEntries = session.entries.filter((e) => e.teamSlot === mySlot);

  // Compare up to the current progress of the replay (or full draft when complete)
  const completedUserEntries = session.entries
    .slice(0, session.cursorIndex)
    .filter((e) => e.teamSlot === mySlot);

  const actualIds = new Set<number>();
  const replayIds = new Set<number>();

  // Pre-locked keepers for userSlot count on both sides
  for (const k of league.keepers) {
    if (k.team_slot === mySlot && k.player_id !== null && k.player_id !== undefined) {
      actualIds.add(k.player_id);
      replayIds.add(k.player_id);
    }
  }
  for (const e of completedUserEntries) {
    if (e.playerId !== null) actualIds.add(e.playerId);
  }
  for (const p of draftState.picks) {
    if (p.teamSlot === mySlot && p.playerId !== null) replayIds.add(p.playerId);
  }

  let matched = 0;
  let compared = 0;
  const replayByPick = new Map<number, number | null>();
  for (const p of draftState.picks) {
    if (p.teamSlot === mySlot) replayByPick.set(p.pickNo, p.playerId);
  }
  for (const e of completedUserEntries) {
    if (e.isKeeper) continue;
    compared += 1;
    if (e.playerId !== null && replayByPick.get(e.pickNo) === e.playerId) {
      matched += 1;
    }
  }

  const useActual = Boolean(actualResults && Object.keys(actualResults.players).length > 0);
  const waiver = estimateWaiverFloors(catalog, league);
  const actualEval = evaluateRosterWeeklyWeighted(Array.from(actualIds), catalog, league, waiver, actualResults);
  const replayEval = evaluateRosterWeeklyWeighted(Array.from(replayIds), catalog, league, waiver, actualResults);
  const deltaWeekly = replayEval.total - actualEval.total;
  const weeksScored = useActual
    ? Math.max(1, actualResults!.weeksPlayed || 15)
    : Math.max(1, league.num_weeks || 17);

  // Score all teams in the league (1..numTeams) to compute exact league rank for both Replay and Actual
  const numTeams = Math.max(2, league.num_teams || 12);
  const opponentReplayRosters: Set<number>[] = Array.from({ length: numTeams }, () => new Set<number>());
  const opponentActualRosters: Set<number>[] = Array.from({ length: numTeams }, () => new Set<number>());

  for (const k of league.keepers) {
    if (k.team_slot >= 0 && k.team_slot < numTeams && k.player_id !== null && k.player_id !== undefined) {
      opponentReplayRosters[k.team_slot].add(k.player_id);
      opponentActualRosters[k.team_slot].add(k.player_id);
    }
  }
  for (const p of draftState.picks) {
    if (p.teamSlot >= 0 && p.teamSlot < numTeams && p.playerId !== null) {
      opponentReplayRosters[p.teamSlot].add(p.playerId);
    }
  }
  for (const e of session.entries.slice(0, session.cursorIndex)) {
    if (e.teamSlot >= 0 && e.teamSlot < numTeams && e.playerId !== null) {
      opponentActualRosters[e.teamSlot].add(e.playerId);
    }
  }

  let replayLeagueRank = 1;
  let actualLeagueRank = 1;
  for (let slot = 0; slot < numTeams; slot++) {
    if (slot === mySlot) continue;
    const oppReplayPts = evaluateRosterWeeklyWeighted(
      Array.from(opponentReplayRosters[slot]),
      catalog,
      league,
      waiver,
      actualResults
    ).total;
    if (oppReplayPts > replayEval.total + 1e-4) {
      replayLeagueRank += 1;
    }
    const oppActualPts = evaluateRosterWeeklyWeighted(
      Array.from(opponentActualRosters[slot]),
      catalog,
      league,
      waiver,
      actualResults
    ).total;
    if (oppActualPts > actualEval.total + 1e-4) {
      actualLeagueRank += 1;
    }
  }

  // Build ordered drafted team list for userSlot (with actual 2026 PPR season points)
  const byId = new Map<number, PlayerRecord>();
  for (const p of catalog.players) byId.set(p.id, p);
  const actualByPick = new Map<number, number | null>();
  for (const e of userActualEntries) {
    actualByPick.set(e.pickNo, e.playerId);
  }
  const replayRoster: BacktestRosterPick[] = draftState.picks
    .filter((p) => p.teamSlot === mySlot && p.playerId !== null)
    .sort((a, b) => a.round - b.round || a.pickNo - b.pickNo)
    .map((p) => {
      const pl = byId.get(p.playerId!);
      const actualId = actualByPick.get(p.pickNo) ?? null;
      const pName = pl?.name ?? `Player #${p.playerId}`;
      const stat = useActual ? actualResults!.players[normalizeActualNameKey(pName)] : undefined;
      return {
        round: p.round,
        pickNo: p.pickNo,
        playerName: pName,
        posId: pl?.pos_id ?? 2,
        team: pl?.team ?? 'FA',
        isKeeper: p.isKeeper,
        changedFromActual: !p.isKeeper && actualId !== p.playerId,
        actualSeasonPts: stat ? Math.round(stat.pprPts * 10) / 10 : null,
      };
    });

  return {
    grade: deltaToGrade(deltaWeekly),
    scoringSource: useActual ? 'actual-2026' : 'projected',
    weeksScored,
    startEfficiencyPct: Math.round(BACKTEST_START_EFFICIENCY * 100),
    waiverBoostTotal: Math.round(BACKTEST_WAIVER_BOOST_PER_WEEK * weeksScored * 10) / 10,
    actualWeeklyPts: Math.round(actualEval.total * 100) / 100,
    replayWeeklyPts: Math.round(replayEval.total * 100) / 100,
    actualTotalPf: Math.round(actualEval.totalPf * 10) / 10,
    replayTotalPf: Math.round(replayEval.totalPf * 10) / 10,
    deltaWeeklyPts: Math.round(deltaWeekly * 100) / 100,
    deltaSeasonPts: Math.round((replayEval.totalPf - actualEval.totalPf) * 10) / 10,
    replayLeagueRank,
    actualLeagueRank,
    numTeams,
    actualRosterCount: actualIds.size,
    replayRosterCount: replayIds.size,
    picksMatchedCount: matched,
    picksComparedCount: compared,
    replayRoster,
    posDeltas: {
      qb: Math.round((replayEval.pos.qb - actualEval.pos.qb) * 100) / 100,
      rb: Math.round((replayEval.pos.rb - actualEval.pos.rb) * 100) / 100,
      wr: Math.round((replayEval.pos.wr - actualEval.pos.wr) * 100) / 100,
      te: Math.round((replayEval.pos.te - actualEval.pos.te) * 100) / 100,
      flex: Math.round((replayEval.pos.flex - actualEval.pos.flex) * 100) / 100,
      k: Math.round((replayEval.pos.k - actualEval.pos.k) * 100) / 100,
      dst: Math.round((replayEval.pos.dst - actualEval.pos.dst) * 100) / 100,
    },
    isComplete: completedUserEntries.length >= userActualEntries.length && userActualEntries.length > 0,
  };
}
