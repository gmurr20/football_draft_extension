/**
 * Sleeper pick, league format, and trimmed player dictionary normalizer (`Phase 4`).
 */

import type {
  Catalog,
  LeagueFormat,
  RosterSlots,
  ScoringSettings,
} from '../../shared/generated';
import {
  matchPlayerToCatalog,
  normalizeTeamAbbr,
  type DraftPickEvent,
  type UnmatchedPickNotice,
} from '../types';

export interface TrimmedSleeperPlayer {
  id: string;
  name: string;
  pos: string;
  team: string;
}

export interface SleeperPlayersCacheRecord {
  schemaVersion: number;
  fetchedAtMs: number;
  players: Record<string, TrimmedSleeperPlayer>;
}

export interface SleeperDraftSettings {
  teams?: number;
  rounds?: number;
  reversal_round?: number;
  slots_qb?: number;
  slots_rb?: number;
  slots_wr?: number;
  slots_te?: number;
  slots_flex?: number;
  slots_super_flex?: number;
  slots_k?: number;
  slots_def?: number;
  slots_bn?: number;
  [key: string]: unknown;
}

export interface SleeperDraftMeta {
  draft_id: string;
  league_id?: string | null;
  type?: string;
  status?: string;
  sport?: string;
  season?: string;
  settings?: SleeperDraftSettings;
  draft_order?: Record<string, number> | null;
  slot_to_roster_id?: Record<string, number> | null;
  metadata?: {
    name?: string;
    scoring_type?: string;
    [key: string]: unknown;
  } | null;
}

export interface SleeperLeagueMeta {
  league_id: string;
  name?: string;
  season?: string;
  total_rosters?: number;
  roster_positions?: string[];
  scoring_settings?: Record<string, number>;
  settings?: Record<string, unknown>;
}

export interface SleeperRawPickMetadata {
  first_name?: string;
  last_name?: string;
  position?: string;
  team?: string;
  [key: string]: unknown;
}

export interface SleeperRawPick {
  pick_no: number;
  round: number;
  draft_slot: number;
  roster_id?: number;
  picked_by?: string;
  player_id: string;
  is_keeper?: boolean | null;
  metadata?: SleeperRawPickMetadata | null;
}

export interface NormalizedSleeperPicksResult {
  events: DraftPickEvent[];
  unmatched: UnmatchedPickNotice[];
  /** Pick numbers where neither `metadata` nor `trimmedDict` provided player info and ID did not match. */
  needsDictionaryFallback: boolean;
}

const DEFAULT_WEEK_WEIGHTS: number[] = [
  1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.25, 1.35, 1.5,
];

const FANTASY_SLEEPER_POSITIONS = new Set(['QB', 'RB', 'WR', 'TE', 'K', 'DEF']);

/**
 * Extracts a numeric Sleeper draft ID from either a raw ID (`"1234567890"`)
 * or a Sleeper draft URL (e.g. `https://sleeper.com/draft/nfl/1234567890`).
 */
export function parseSleeperDraftId(input: string): string | null {
  if (!input || typeof input !== 'string') {
    return null;
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return null;
  }

  // Raw numeric draft ID
  if (/^\d{4,32}$/.test(trimmed)) {
    return trimmed;
  }

  // Full URL or schemeless Sleeper URL
  const candidateUrl = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidateUrl);
    const host = parsed.hostname.toLowerCase();
    if (!host.endsWith('sleeper.com') && !host.endsWith('sleeper.app')) {
      return null;
    }

    const segments = parsed.pathname.split('/').filter(Boolean);
    // Match .../draft/nfl/{id}, .../draft/{id}, or .../v1/draft/{id}
    const draftIdx = segments.findIndex((seg) => seg.toLowerCase() === 'draft');
    if (draftIdx !== -1) {
      for (let i = draftIdx + 1; i < segments.length; i++) {
        if (/^\d{4,32}$/.test(segments[i])) {
          return segments[i];
        }
      }
    }
  } catch {
    return null;
  }

  return null;
}

function finiteNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function normalizeSleeperRosterSlots(
  draftMeta: SleeperDraftMeta,
  leagueMeta: SleeperLeagueMeta | null
): RosterSlots {
  const slots: RosterSlots = {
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

  const positions = leagueMeta?.roster_positions;
  if (Array.isArray(positions) && positions.length > 0) {
    for (const rawPos of positions) {
      const pos = String(rawPos).trim().toUpperCase();
      switch (pos) {
        case 'QB':
          slots.qb++;
          break;
        case 'RB':
          slots.rb++;
          break;
        case 'WR':
          slots.wr++;
          break;
        case 'TE':
          slots.te++;
          break;
        case 'FLEX':
        case 'WRRB_FLEX':
        case 'REC_FLEX':
          slots.flex++;
          break;
        case 'SUPER_FLEX':
          slots.superflex++;
          break;
        case 'K':
          slots.k++;
          break;
        case 'DEF':
        case 'DST':
          slots.dst++;
          break;
        case 'BN':
          slots.bench++;
          break;
        default:
          // Ignore IR / TAXI / IDP slots for standard offensive+K+DST draft rounds
          break;
      }
    }
  } else if (draftMeta.settings) {
    const s = draftMeta.settings;
    slots.qb = Math.max(0, Math.floor(finiteNumber(s.slots_qb, 1)));
    slots.rb = Math.max(0, Math.floor(finiteNumber(s.slots_rb, 2)));
    slots.wr = Math.max(0, Math.floor(finiteNumber(s.slots_wr, 2)));
    slots.te = Math.max(0, Math.floor(finiteNumber(s.slots_te, 1)));
    slots.flex = Math.max(0, Math.floor(finiteNumber(s.slots_flex, 1)));
    slots.superflex = Math.max(0, Math.floor(finiteNumber(s.slots_super_flex, 0)));
    slots.k = Math.max(0, Math.floor(finiteNumber(s.slots_k, 1)));
    slots.dst = Math.max(0, Math.floor(finiteNumber(s.slots_def, 1)));
    slots.bench = Math.max(0, Math.floor(finiteNumber(s.slots_bn, 0)));
  }

  const totalStarters =
    slots.qb + slots.rb + slots.wr + slots.te + slots.flex + slots.superflex + slots.k + slots.dst;
  const draftRounds = Math.floor(finiteNumber(draftMeta.settings?.rounds, 0));

  if (totalStarters === 0 && slots.bench === 0) {
    slots.qb = 1;
    slots.rb = 2;
    slots.wr = 2;
    slots.te = 1;
    slots.flex = 1;
    slots.k = 1;
    slots.dst = 1;
    slots.bench = Math.max(1, (draftRounds || 16) - 9);
  } else if (slots.bench === 0 && draftRounds > totalStarters) {
    slots.bench = draftRounds - totalStarters;
  }

  return slots;
}

function normalizeSleeperScoring(
  draftMeta: SleeperDraftMeta,
  leagueMeta: SleeperLeagueMeta | null
): ScoringSettings {
  const s = leagueMeta?.scoring_settings ?? {};
  const scoringType = String(draftMeta.metadata?.scoring_type ?? '').toLowerCase();
  const defaultRec =
    scoringType === 'std' || scoringType === 'standard'
      ? 0.0
      : scoringType === 'half_ppr'
        ? 0.5
        : 1.0;

  const fgShortVals = [s.fgm_0_19, s.fgm_20_29, s.fgm_30_39].filter(
    (v): v is number => typeof v === 'number' && Number.isFinite(v)
  );
  const fg0To39 =
    fgShortVals.length > 0
      ? Math.round((fgShortVals.reduce((acc, v) => acc + v, 0) / fgShortVals.length) * 1000) /
        1000
      : 3.0;

  const twoPt =
    typeof s.pass_2pt === 'number' && Number.isFinite(s.pass_2pt)
      ? s.pass_2pt
      : typeof s.rush_2pt === 'number' && Number.isFinite(s.rush_2pt)
        ? s.rush_2pt
        : typeof s.rec_2pt === 'number' && Number.isFinite(s.rec_2pt)
          ? s.rec_2pt
          : 2.0;

  return {
    pass_yd_pts: finiteNumber(s.pass_yd, 0.04),
    pass_td_pts: finiteNumber(s.pass_td, 4.0),
    int_pts: finiteNumber(s.pass_int, -2.0),
    rush_yd_pts: finiteNumber(s.rush_yd, 0.1),
    rush_td_pts: finiteNumber(s.rush_td, 6.0),
    rec_pts: finiteNumber(s.rec, defaultRec),
    rec_yd_pts: finiteNumber(s.rec_yd, 0.1),
    rec_td_pts: finiteNumber(s.rec_td, 6.0),
    rec_rb_bonus: finiteNumber(s.bonus_rec_rb, 0.0),
    rec_wr_bonus: finiteNumber(s.bonus_rec_wr, 0.0),
    rec_te_bonus: finiteNumber(s.bonus_rec_te, 0.0),
    fumble_lost_pts: finiteNumber(s.fum_lost, -2.0),
    two_pt_conv_pts: twoPt,
    fg_0_39_pts: fg0To39,
    fg_40_49_pts: finiteNumber(s.fgm_40_49, 4.0),
    fg_50_plus_pts: finiteNumber(s.fgm_50p, 5.0),
    xp_made_pts: finiteNumber(s.xpm, 1.0),
    dst_multiplier: 1.0,
  };
}

/**
 * Converts Sleeper `/v1/draft/{draft_id}` + optional `/v1/league/{league_id}`
 * metadata into a format-agnostic `LeagueFormat`.
 */
export function normalizeSleeperLeagueFormat(
  draftMeta: SleeperDraftMeta,
  leagueMeta: SleeperLeagueMeta | null
): LeagueFormat {
  const numTeams = Math.max(
    2,
    Math.floor(finiteNumber(draftMeta.settings?.teams ?? leagueMeta?.total_rosters, 12))
  );
  const rawType = String(draftMeta.type ?? 'snake').toLowerCase();
  const draftType = rawType === 'linear' ? 'linear' : 'snake';
  const reversalRound = Math.floor(finiteNumber(draftMeta.settings?.reversal_round, 0));

  const leagueId =
    (typeof leagueMeta?.league_id === 'string' && leagueMeta.league_id.trim()) ||
    (typeof draftMeta.league_id === 'string' && draftMeta.league_id.trim()) ||
    draftMeta.draft_id;

  const name =
    (typeof leagueMeta?.name === 'string' && leagueMeta.name.trim()) ||
    (typeof draftMeta.metadata?.name === 'string' && draftMeta.metadata.name.trim()) ||
    `Sleeper Draft ${draftMeta.draft_id}`;

  return {
    schema_version: 1,
    league_id: leagueId,
    name,
    platform: 'sleeper',
    num_teams: numTeams,
    draft_type: draftType,
    third_round_reversal: reversalRound === 3,
    default_user_slot: 0,
    num_weeks: 17,
    week_weights: [...DEFAULT_WEEK_WEIGHTS],
    roster_slots: normalizeSleeperRosterSlots(draftMeta, leagueMeta),
    scoring: normalizeSleeperScoring(draftMeta, leagueMeta),
    keepers: [],
  };
}

/**
 * Strips the 14+ MB raw Sleeper `/v1/players/nfl` payload down to
 * `{ id, name, pos, team }` strictly for offensive/K/DEF positions
 * (`QB, RB, WR, TE, K, DEF`) so serialized JSON stays well under `1 MB`.
 */
export function trimSleeperPlayersDictionary(
  rawPlayers: Record<string, unknown>
): Record<string, TrimmedSleeperPlayer> {
  const trimmed: Record<string, TrimmedSleeperPlayer> = {};
  if (!rawPlayers || typeof rawPlayers !== 'object') {
    return trimmed;
  }

  for (const [key, value] of Object.entries(rawPlayers)) {
    if (!value || typeof value !== 'object') {
      continue;
    }
    const rec = value as Record<string, unknown>;
    const rawPos = extractFantasyPos(rec);
    if (!rawPos || !FANTASY_SLEEPER_POSITIONS.has(rawPos)) {
      continue;
    }

    const id =
      typeof rec.player_id === 'string' && rec.player_id.trim()
        ? rec.player_id.trim()
        : key;
    const team = normalizeTeamAbbr(typeof rec.team === 'string' ? rec.team : null) || 'FA';

    let name = typeof rec.full_name === 'string' ? rec.full_name.trim() : '';
    if (!name) {
      const first = typeof rec.first_name === 'string' ? rec.first_name.trim() : '';
      const last = typeof rec.last_name === 'string' ? rec.last_name.trim() : '';
      name = `${first} ${last}`.trim();
    }
    if (!name && rawPos === 'DEF') {
      name = `${team !== 'FA' ? team : id} D/ST`;
    }
    if (!name) {
      continue;
    }

    trimmed[id] = {
      id,
      name,
      pos: rawPos,
      team,
    };
  }

  return trimmed;
}

function extractFantasyPos(rec: Record<string, unknown>): string | null {
  const normalizePosToken = (val: unknown): string | null => {
    if (typeof val !== 'string') return null;
    const upper = val.trim().toUpperCase();
    if (upper === 'DST' || upper === 'D/ST') return 'DEF';
    return FANTASY_SLEEPER_POSITIONS.has(upper) ? upper : null;
  };

  const direct = normalizePosToken(rec.position);
  if (direct) {
    return direct;
  }

  if (Array.isArray(rec.fantasy_positions)) {
    for (const entry of rec.fantasy_positions) {
      const candidate = normalizePosToken(entry);
      if (candidate) {
        return candidate;
      }
    }
  }

  return null;
}

/**
 * Normalizes raw Sleeper `/v1/draft/{draft_id}/picks` entries into canonical
 * idempotent `DraftPickEvent[]` plus any `UnmatchedPickNotice[]`.
 */
export function normalizeSleeperPicks(
  draftId: string,
  rawPicks: readonly SleeperRawPick[],
  catalog: Catalog,
  trimmedDict?: Record<string, TrimmedSleeperPlayer> | null,
  numTeams?: number
): NormalizedSleeperPicksResult {
  const events: DraftPickEvent[] = [];
  const unmatched: UnmatchedPickNotice[] = [];
  const seenPickNos = new Set<number>();
  let needsDictionaryFallback = false;
  const nowMs = Date.now();

  const sorted = [...rawPicks].sort((a, b) => a.pick_no - b.pick_no);

  for (const raw of sorted) {
    if (!raw || typeof raw.pick_no !== 'number' || !Number.isFinite(raw.pick_no)) {
      continue;
    }
    const pickNo = Math.floor(raw.pick_no);
    if (pickNo < 1 || seenPickNos.has(pickNo)) {
      continue;
    }
    seenPickNos.add(pickNo);

    const round =
      typeof raw.round === 'number' && Number.isFinite(raw.round) && raw.round >= 1
        ? Math.floor(raw.round)
        : numTeams && numTeams > 0
          ? Math.floor((pickNo - 1) / numTeams) + 1
          : 1;

    let teamSlot =
      typeof raw.draft_slot === 'number' && Number.isFinite(raw.draft_slot) && raw.draft_slot >= 1
        ? Math.floor(raw.draft_slot) - 1
        : numTeams && numTeams > 0
          ? (pickNo - 1) % numTeams
          : 0;
    if (numTeams && numTeams > 0) {
      teamSlot = Math.max(0, Math.min(numTeams - 1, teamSlot));
    }

    const playerIdStr = typeof raw.player_id === 'string' ? raw.player_id.trim() : '';
    const meta = raw.metadata ?? null;
    const metaFirst = typeof meta?.first_name === 'string' ? meta.first_name.trim() : '';
    const metaLast = typeof meta?.last_name === 'string' ? meta.last_name.trim() : '';
    const metaName = `${metaFirst} ${metaLast}`.trim();
    const metaPos = typeof meta?.position === 'string' ? meta.position.trim() : '';
    const metaTeam = typeof meta?.team === 'string' ? meta.team.trim() : '';

    const dictEntry = playerIdStr && trimmedDict ? trimmedDict[playerIdStr] : undefined;
    const resolvedName = metaName || dictEntry?.name || '';
    const resolvedPos = metaPos || dictEntry?.pos || '';
    const resolvedTeam = metaTeam || dictEntry?.team || '';

    const match = matchPlayerToCatalog(catalog, {
      sleeperId: playerIdStr || null,
      name: resolvedName || null,
      pos: resolvedPos || null,
      team: resolvedTeam || null,
    });

    if (match.playerId === null) {
      if (!metaName && !dictEntry && playerIdStr) {
        needsDictionaryFallback = true;
      }
      unmatched.push({
        draftId,
        pickNo,
        round,
        teamSlot,
        rawPlayerName: resolvedName || (playerIdStr ? `Sleeper #${playerIdStr}` : `Pick #${pickNo}`),
        rawPos: resolvedPos || undefined,
        rawTeam: resolvedTeam ? normalizeTeamAbbr(resolvedTeam) : undefined,
        externalId: playerIdStr || undefined,
        source: 'sleeper',
        suggestedPlayerIds: match.candidates ?? [],
        reason: resolvedName
          ? `No confident catalog match for "${resolvedName}"${resolvedPos ? ` (${resolvedPos})` : ''}`
          : `Missing player metadata for Sleeper ID "${playerIdStr}"`,
        timestampMs: nowMs,
      });
    }

    events.push({
      draftId,
      pickNo,
      round,
      teamSlot,
      catalogPlayerId: match.playerId,
      rawPlayerName: resolvedName || undefined,
      rawPos: resolvedPos || undefined,
      rawTeam: resolvedTeam ? normalizeTeamAbbr(resolvedTeam) : undefined,
      isKeeper: Boolean(raw.is_keeper),
      source: 'sleeper',
      timestampMs: nowMs,
    });
  }

  return {
    events,
    unmatched,
    needsDictionaryFallback,
  };
}
