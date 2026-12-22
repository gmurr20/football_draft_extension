/**
 * Pure, idempotent draft state reducer, generic league presets, and
 * JSON / Footballguys CSV catalog importer (`Phase 3`).
 */

import type {
  Catalog,
  DraftPickRecord,
  DraftState,
  LeagueFormat,
  PlayerRecord,
  RawStatBlock,
  RosterSlots,
  ScoringSettings,
  SimConfig,
} from './generated';

export interface OpenPickInfo {
  /** 1-indexed overall pick number (`totalPicks + 1` if draft is complete). */
  pickNo: number;
  /** 1-indexed round number (`totalRounds` if draft is complete). */
  round: number;
  /** 0-indexed team slot (`0 .. numTeams - 1`). */
  teamSlot: number;
  /** `true` when all draftable slots have been filled or locked. */
  isComplete: boolean;
}

const DEFAULT_WEEK_WEIGHTS: number[] = [
  1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.25, 1.35, 1.5,
];

const BASE_PPR_SCORING: ScoringSettings = {
  pass_yd_pts: 0.04,
  pass_td_pts: 4.0,
  int_pts: -2.0,
  rush_yd_pts: 0.1,
  rush_td_pts: 6.0,
  rec_pts: 1.0,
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

export const LEAGUE_PRESETS: LeagueFormat[] = [
  {
    schema_version: 1,
    league_id: '12tm-ppr-redraft',
    name: '12-Team PPR (Redraft)',
    platform: 'manual',
    num_teams: 12,
    draft_type: 'snake',
    third_round_reversal: false,
    default_user_slot: 4,
    num_weeks: 17,
    week_weights: [...DEFAULT_WEEK_WEIGHTS],
    roster_slots: {
      qb: 1,
      rb: 2,
      wr: 2,
      te: 1,
      flex: 1,
      superflex: 0,
      k: 1,
      dst: 1,
      bench: 7,
    },
    scoring: { ...BASE_PPR_SCORING },
    keepers: [],
  },
  {
    schema_version: 1,
    league_id: '12tm-half-ppr-3wr-2flex',
    name: '12-Team Half-PPR (3WR / 2FLEX)',
    platform: 'manual',
    num_teams: 12,
    draft_type: 'snake',
    third_round_reversal: false,
    default_user_slot: 4,
    num_weeks: 17,
    week_weights: [...DEFAULT_WEEK_WEIGHTS],
    roster_slots: {
      qb: 1,
      rb: 2,
      wr: 3,
      te: 1,
      flex: 2,
      superflex: 0,
      k: 0,
      dst: 0,
      bench: 6,
    },
    scoring: {
      ...BASE_PPR_SCORING,
      rec_pts: 0.5,
    },
    keepers: [],
  },
  {
    schema_version: 1,
    league_id: '12tm-superflex-tep',
    name: '12-Team Superflex + TE Premium',
    platform: 'manual',
    num_teams: 12,
    draft_type: 'snake',
    third_round_reversal: false,
    default_user_slot: 4,
    num_weeks: 17,
    week_weights: [...DEFAULT_WEEK_WEIGHTS],
    roster_slots: {
      qb: 1,
      rb: 2,
      wr: 2,
      te: 1,
      flex: 1,
      superflex: 1,
      k: 0,
      dst: 0,
      bench: 7,
    },
    scoring: {
      ...BASE_PPR_SCORING,
      rec_pts: 1.0,
      rec_te_bonus: 0.5,
    },
    keepers: [],
  },
  {
    schema_version: 1,
    league_id: '10tm-ppr-redraft',
    name: '10-Team PPR (Redraft)',
    platform: 'manual',
    num_teams: 10,
    draft_type: 'snake',
    third_round_reversal: false,
    default_user_slot: 3,
    num_weeks: 17,
    week_weights: [...DEFAULT_WEEK_WEIGHTS],
    roster_slots: {
      qb: 1,
      rb: 2,
      wr: 2,
      te: 1,
      flex: 1,
      superflex: 0,
      k: 1,
      dst: 1,
      bench: 7,
    },
    scoring: { ...BASE_PPR_SCORING },
    keepers: [],
  },
  {
    schema_version: 1,
    league_id: 'espn-12tm-ppr-1k',
    name: 'ESPN 12-Team PPR (1 Keeper)',
    platform: 'espn',
    num_teams: 12,
    draft_type: 'snake',
    third_round_reversal: false,
    default_user_slot: 4,
    num_weeks: 17,
    week_weights: [...DEFAULT_WEEK_WEIGHTS],
    roster_slots: {
      qb: 1,
      rb: 2,
      wr: 2,
      te: 1,
      flex: 1,
      superflex: 0,
      k: 1,
      dst: 1,
      bench: 7,
    },
    scoring: { ...BASE_PPR_SCORING },
    keepers: [
      { team_slot: 0, round: 6, player_id: 23, player_name: 'Bucky Irving' },
      { team_slot: 1, round: 5, player_id: 14, player_name: 'Brian Thomas Jr.' },
      { team_slot: 2, round: 8, player_id: 21, player_name: 'Ladd McConkey' },
      { team_slot: 3, round: 4, player_id: 15, player_name: 'Brock Bowers' },
      { team_slot: 4, round: 7, player_id: 29, player_name: 'Chase Brown' },
      { team_slot: 5, round: 9, player_id: 26, player_name: 'Jaxon Smith-Njigba' },
      { team_slot: 6, round: 6, player_id: 31, player_name: 'Jayden Daniels' },
      { team_slot: 7, round: 10, player_id: 79, player_name: 'Bo Nix' },
      { team_slot: 8, round: 3, player_id: 11, player_name: "De'Von Achane" },
      { team_slot: 9, round: 5, player_id: 20, player_name: 'Trey McBride' },
      { team_slot: 10, round: 4, player_id: 25, player_name: 'Kyren Williams' },
      { team_slot: 11, round: 11, player_id: 89, player_name: 'Tyrone Tracy Jr.' },
    ],
  },
];

export function createDefaultSimConfig(numTeams = 12): SimConfig {
  const teams = Math.max(1, Math.floor(numTeams));
  return {
    numRollouts: 120,
    seasonDrawsPerRollout: 8,
    rootCandidateLimit: 12,
    lambdaBpa: 0.15,
    handcuffMode: 'neutral',
    seatEspnWeights: Array.from({ length: teams }, () => 0.5),
    waiverPpgOverride: null,
  };
}

export function totalRosterRounds(slots: RosterSlots): number {
  return Math.max(
    1,
    slots.qb +
      slots.rb +
      slots.wr +
      slots.te +
      slots.flex +
      slots.superflex +
      slots.k +
      slots.dst +
      slots.bench
  );
}

export function isSnakeDraft(draftType: string): boolean {
  return draftType.toLowerCase() !== 'linear';
}

export function slotForPick(
  overallPick0: number,
  numTeams: number,
  isSnake: boolean,
  thirdRoundReversal: boolean
): { round0: number; teamSlot: number } {
  const round0 = Math.floor(overallPick0 / numTeams);
  const offset = overallPick0 % numTeams;
  if (!isSnake) {
    return { round0, teamSlot: offset };
  }
  const reversed = thirdRoundReversal && round0 >= 2 ? round0 % 2 === 0 : round0 % 2 === 1;
  return { round0, teamSlot: reversed ? numTeams - 1 - offset : offset };
}

export function pickForSlotInRound(
  round0: number,
  teamSlot: number,
  numTeams: number,
  isSnake: boolean,
  thirdRoundReversal: boolean
): number {
  if (!isSnake) {
    return round0 * numTeams + teamSlot;
  }
  const reversed = thirdRoundReversal && round0 >= 2 ? round0 % 2 === 0 : round0 % 2 === 1;
  const offset = reversed ? numTeams - 1 - teamSlot : teamSlot;
  return round0 * numTeams + offset;
}

function getKeeperLockedPickNos(league: LeagueFormat): Set<number> {
  const numTeams = Math.max(1, league.num_teams);
  const totalRounds = totalRosterRounds(league.roster_slots);
  const snake = isSnakeDraft(league.draft_type);
  const locked = new Set<number>();
  const seenPlayers = new Set<number>();

  for (const k of league.keepers) {
    if (k.player_id === null || k.player_id === undefined) continue;
    if (k.team_slot < 0 || k.team_slot >= numTeams) continue;
    if (k.round < 1 || k.round > totalRounds) continue;
    if (seenPlayers.has(k.player_id)) continue;

    const pick0 = pickForSlotInRound(
      k.round - 1,
      k.team_slot,
      numTeams,
      snake,
      league.third_round_reversal
    );
    const pickNo = pick0 + 1;
    if (!locked.has(pickNo)) {
      locked.add(pickNo);
      seenPlayers.add(k.player_id);
    }
  }
  return locked;
}

export function createInitialDraftState(draftId = 'manual-draft', userSlot = 4): DraftState {
  return {
    draftId,
    userSlot: Math.max(0, Math.floor(userSlot)),
    picks: [],
    hostBoardOrder: [],
  };
}

/**
 * Computes the next open 1-indexed `(pickNo, round, teamSlot)` skipping both
 * already-recorded picks and pre-locked keeper slots from `league.keepers`.
 */
export function getNextOpenPickInfo(
  league: LeagueFormat,
  picks: DraftPickRecord[]
): OpenPickInfo {
  const numTeams = Math.max(1, league.num_teams);
  const totalRounds = totalRosterRounds(league.roster_slots);
  const totalPicks = numTeams * totalRounds;
  const snake = isSnakeDraft(league.draft_type);

  const occupied = getKeeperLockedPickNos(league);
  for (const p of picks) {
    if (p.pickNo >= 1 && p.pickNo <= totalPicks) {
      occupied.add(p.pickNo);
    }
  }

  for (let pickNo = 1; pickNo <= totalPicks; pickNo++) {
    if (!occupied.has(pickNo)) {
      const { round0, teamSlot } = slotForPick(
        pickNo - 1,
        numTeams,
        snake,
        league.third_round_reversal
      );
      return {
        pickNo,
        round: round0 + 1,
        teamSlot,
        isComplete: false,
      };
    }
  }

  return {
    pickNo: totalPicks + 1,
    round: totalRounds,
    teamSlot: 0,
    isComplete: true,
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

/**
 * Marks `playerId` as drafted either by the user (`draftedByMe = true`) or by
 * the current pick owner (`draftedByMe = false`).
 *
 * - Never double-drafts a player already present in `state.picks` or `league.keepers`.
 * - If `draftedByMe` and it is currently the user's turn, assigns to the current open pick.
 * - If `draftedByMe` and it is NOT currently the user's turn, assigns to the user's
 *   next open pick slot (skipping pre-locked keepers and already-filled picks).
 * - If `!draftedByMe`, assigns to the current open pick slot.
 */
export function markPlayerDrafted(
  state: DraftState,
  league: LeagueFormat,
  playerId: number,
  draftedByMe: boolean
): DraftState {
  const alreadyInPicks = state.picks.some((p) => p.playerId === playerId);
  const alreadyKeeper = league.keepers.some((k) => k.player_id === playerId);
  if (alreadyInPicks || alreadyKeeper) {
    return state;
  }

  const numTeams = Math.max(1, league.num_teams);
  const totalRounds = totalRosterRounds(league.roster_slots);
  const totalPicks = numTeams * totalRounds;
  const snake = isSnakeDraft(league.draft_type);

  const open = getNextOpenPickInfo(league, state.picks);
  if (open.isComplete) {
    return state;
  }

  if (!draftedByMe) {
    return applyPickIdempotent(state, {
      pickNo: open.pickNo,
      round: open.round,
      teamSlot: open.teamSlot,
      playerId,
      isKeeper: false,
    });
  }

  const clampedUserSlot = Math.max(0, Math.min(numTeams - 1, state.userSlot));
  if (open.teamSlot === clampedUserSlot) {
    return applyPickIdempotent(state, {
      pickNo: open.pickNo,
      round: open.round,
      teamSlot: clampedUserSlot,
      playerId,
      isKeeper: false,
    });
  }

  // User clicked "Drafted by Me" off-turn: locate user's next open pick slot
  const occupied = getKeeperLockedPickNos(league);
  for (const p of state.picks) {
    occupied.add(p.pickNo);
  }

  for (let pickNo = open.pickNo; pickNo <= totalPicks; pickNo++) {
    if (occupied.has(pickNo)) continue;
    const { round0, teamSlot } = slotForPick(
      pickNo - 1,
      numTeams,
      snake,
      league.third_round_reversal
    );
    if (teamSlot === clampedUserSlot) {
      return applyPickIdempotent(state, {
        pickNo,
        round: round0 + 1,
        teamSlot: clampedUserSlot,
        playerId,
        isKeeper: false,
      });
    }
  }

  // No remaining open user slots
  return state;
}

/** Removes the most recent (highest `pickNo`) non-keeper pick. */
export function undoLastPick(state: DraftState): DraftState {
  for (let i = state.picks.length - 1; i >= 0; i--) {
    if (!state.picks[i].isKeeper) {
      const nextPicks = [
        ...state.picks.slice(0, i),
        ...state.picks.slice(i + 1),
      ];
      return {
        ...state,
        picks: nextPicks,
      };
    }
  }
  return state;
}

/** Clears all recorded picks and host board order while preserving draftId and userSlot. */
export function resetDraft(state: DraftState): DraftState {
  return {
    ...state,
    picks: [],
    hostBoardOrder: [],
  };
}

export function setUserSlot(state: DraftState, userSlot: number, numTeams?: number): DraftState {
  const floored = Math.floor(userSlot);
  const clamped =
    numTeams !== undefined && numTeams > 0
      ? Math.max(0, Math.min(numTeams - 1, floored))
      : Math.max(0, floored);
  if (clamped === state.userSlot) {
    return state;
  }
  return {
    ...state,
    userSlot: clamped,
  };
}

export function setHostBoardOrder(state: DraftState, order: number[]): DraftState {
  return {
    ...state,
    hostBoardOrder: [...order],
  };
}

// ---------------------------------------------------------------------------
// Catalog Importer (Draft Copilot JSON & Footballguys Preseason CSV)
// ---------------------------------------------------------------------------

const TEAM_BYE_MAP: Record<string, number> = {
  KC: 5,
  LAC: 7,
  PHI: 10,
  TEN: 9,
  DET: 6,
  CIN: 6,
  MIA: 6,
  MIN: 6,
  BUF: 7,
  CHI: 7,
  HOU: 8,
  NO: 8,
  PIT: 9,
  SF: 8,
  CLE: 9,
  GB: 10,
  JAX: 10,
  JAC: 10,
  TB: 10,
  ATL: 11,
  LAR: 11,
  LA: 11,
  NE: 11,
  SEA: 11,
  CAR: 12,
  DEN: 12,
  NYG: 12,
  WAS: 12,
  WSH: 12,
  BAL: 13,
  IND: 13,
  LV: 13,
  NYJ: 13,
  ARI: 14,
  DAL: 14,
};

const POS_MAP: Record<string, number> = {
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

function zeroStats(): RawStatBlock {
  return {
    pass_yds: 0,
    pass_td: 0,
    interceptions: 0,
    rush_yds: 0,
    rush_td: 0,
    rec: 0,
    rec_yds: 0,
    rec_td: 0,
    fumbles_lost: 0,
    two_pt_conv: 0,
    fg_0_39: 0,
    fg_40_49: 0,
    fg_50_plus: 0,
    xp_made: 0,
    dst_base_ppg: 0,
  };
}

function round3(n: number): number {
  return Number.isFinite(n) ? Math.round(n * 1000) / 1000 : 0;
}

function roundStats(st: RawStatBlock): RawStatBlock {
  return {
    pass_yds: round3(st.pass_yds),
    pass_td: round3(st.pass_td),
    interceptions: round3(st.interceptions),
    rush_yds: round3(st.rush_yds),
    rush_td: round3(st.rush_td),
    rec: round3(st.rec),
    rec_yds: round3(st.rec_yds),
    rec_td: round3(st.rec_td),
    fumbles_lost: round3(st.fumbles_lost),
    two_pt_conv: round3(st.two_pt_conv),
    fg_0_39: round3(st.fg_0_39),
    fg_40_49: round3(st.fg_40_49),
    fg_50_plus: round3(st.fg_50_plus),
    xp_made: round3(st.xp_made),
    dst_base_ppg: round3(st.dst_base_ppg),
  };
}

function scaleStats(st: RawStatBlock, factor: number): RawStatBlock {
  return roundStats({
    ...st,
    pass_yds: st.pass_yds * factor,
    pass_td: st.pass_td * factor,
    rush_yds: st.rush_yds * factor,
    rush_td: st.rush_td * factor,
    rec: st.rec * factor,
    rec_yds: st.rec_yds * factor,
    rec_td: st.rec_td * factor,
    two_pt_conv: st.two_pt_conv * factor,
    fg_0_39: st.fg_0_39 * factor,
    fg_40_49: st.fg_40_49 * factor,
    fg_50_plus: st.fg_50_plus * factor,
    xp_made: st.xp_made * factor,
    dst_base_ppg: st.dst_base_ppg * factor,
  });
}

function parseFinite(val: unknown, fallback = 0): number {
  if (typeof val === 'number') {
    return Number.isFinite(val) ? val : fallback;
  }
  if (typeof val === 'string') {
    const cleaned = val.trim().replace(/,/g, '');
    if (!cleaned) return fallback;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : fallback;
  }
  return fallback;
}

function normalizeRawStats(raw: unknown): RawStatBlock {
  const base = zeroStats();
  if (!raw || typeof raw !== 'object') {
    return base;
  }
  const obj = raw as Record<string, unknown>;
  return roundStats({
    pass_yds: parseFinite(obj.pass_yds, 0),
    pass_td: parseFinite(obj.pass_td, 0),
    interceptions: parseFinite(obj.interceptions, 0),
    rush_yds: parseFinite(obj.rush_yds, 0),
    rush_td: parseFinite(obj.rush_td, 0),
    rec: parseFinite(obj.rec, 0),
    rec_yds: parseFinite(obj.rec_yds, 0),
    rec_td: parseFinite(obj.rec_td, 0),
    fumbles_lost: parseFinite(obj.fumbles_lost, 0),
    two_pt_conv: parseFinite(obj.two_pt_conv, 0),
    fg_0_39: parseFinite(obj.fg_0_39, 0),
    fg_40_49: parseFinite(obj.fg_40_49, 0),
    fg_50_plus: parseFinite(obj.fg_50_plus, 0),
    xp_made: parseFinite(obj.xp_made, 0),
    dst_base_ppg: parseFinite(obj.dst_base_ppg, 0),
  });
}

function parseCsvRows(text: string): string[][] {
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
    } else if (ch === ',') {
      row.push(field);
      field = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') {
        i++;
      }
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

function parseJsonCatalog(filename: string, cleaned: string): Catalog {
  let parsed: unknown;
  try {
    parsed = JSON.parse(cleaned);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new Error(`Invalid JSON catalog '${filename}': ${msg}`);
  }

  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`Catalog JSON '${filename}' must be an object with a 'players' array.`);
  }

  const obj = parsed as Record<string, unknown>;
  if (!Array.isArray(obj.players) || obj.players.length === 0) {
    throw new Error(`Catalog JSON '${filename}' contains no players.`);
  }

  const players: PlayerRecord[] = [];
  for (let i = 0; i < obj.players.length && players.length < 512; i++) {
    const p = obj.players[i] as Record<string, unknown> | null;
    if (!p || typeof p !== 'object') continue;
    const name = typeof p.name === 'string' ? p.name.trim() : '';
    if (!name) continue;

    const posId = Math.max(0, Math.min(5, Math.floor(parseFinite(p.pos_id, 2))));
    const team = typeof p.team === 'string' && p.team.trim() ? p.team.trim().toUpperCase() : 'FA';
    const ext = (p.external_ids && typeof p.external_ids === 'object'
      ? p.external_ids
      : {}) as Record<string, unknown>;

    players.push({
      id: typeof p.id === 'number' && Number.isInteger(p.id) && p.id >= 0 ? p.id : players.length,
      name,
      team,
      pos_id: posId,
      bye_week: Math.max(0, Math.min(18, Math.floor(parseFinite(p.bye_week, TEAM_BYE_MAP[team] ?? 0)))),
      external_ids: {
        sleeper_id: typeof ext.sleeper_id === 'string' ? ext.sleeper_id : null,
        espn_id: typeof ext.espn_id === 'string' ? ext.espn_id : null,
      },
      raw_stats: normalizeRawStats(p.raw_stats),
      contingent_stats: p.contingent_stats ? normalizeRawStats(p.contingent_stats) : null,
      ceiling_stats: p.ceiling_stats ? normalizeRawStats(p.ceiling_stats) : null,
      starter_id: Math.floor(parseFinite(p.starter_id, -1)),
      injury_prob: Math.max(0, Math.min(0.95, parseFinite(p.injury_prob, 0.08))),
      breakout_prob: Math.max(0, Math.min(0.95, parseFinite(p.breakout_prob, 0.18))),
      consensus_adp: Math.max(1, parseFinite(p.consensus_adp, players.length + 1)),
    });
  }

  if (players.length === 0) {
    throw new Error(`Catalog JSON '${filename}' had no valid player records.`);
  }

  return {
    schema_version: Math.max(1, Math.floor(parseFinite(obj.schema_version, 1))),
    season: Math.max(2020, Math.floor(parseFinite(obj.season, new Date().getFullYear()))),
    source: typeof obj.source === 'string' && obj.source.trim() ? obj.source.trim() : filename,
    generated_at:
      typeof obj.generated_at === 'string' && obj.generated_at.trim()
        ? obj.generated_at.trim()
        : new Date().toISOString(),
    players,
  };
}

function parseFootballguysCsvCatalog(filename: string, cleaned: string): Catalog {
  const rows = parseCsvRows(cleaned);
  if (rows.length < 2) {
    throw new Error(`CSV catalog '${filename}' must include a header row and at least one player.`);
  }

  const rawHeaders = rows[0].map((h) => h.trim());
  const headerIndex = new Map<string, number>();
  rawHeaders.forEach((h, idx) => {
    headerIndex.set(h.toLowerCase(), idx);
  });

  const getCell = (row: string[], ...candidates: string[]): string => {
    for (const key of candidates) {
      const idx = headerIndex.get(key.toLowerCase());
      if (idx !== undefined && idx < row.length) {
        const val = row[idx].trim();
        if (val.length > 0) return val;
      }
    }
    return '';
  };

  const hasRawStatColumns =
    headerIndex.has('pyds') || headerIndex.has('ryds') || headerIndex.has('rec');

  const players: PlayerRecord[] = [];

  for (let rowIdx = 1; rowIdx < rows.length && players.length < 512; rowIdx++) {
    const row = rows[rowIdx];
    const posRaw = getCell(row, 'pos', 'position').toUpperCase();
    const posLetters = posRaw.replace(/[^A-Z/]/g, '');
    const posId = POS_MAP[posLetters];
    if (posId === undefined) {
      continue;
    }

    const combinedName = `${getCell(row, 'first')} ${getCell(row, 'last')}`.trim();
    const name = getCell(row, 'player', 'name', 'player_name') || combinedName;
    if (!name) {
      continue;
    }

    const team = (getCell(row, 'team', 'tm') || 'FA').toUpperCase();
    const gp = Math.max(parseFinite(getCell(row, 'gp', 'games', 'g'), 16), 1);
    const injProb = Math.min(Math.max(1 - gp / 17, 0.02), 0.3);

    const byeStr = getCell(row, 'bye', 'bye_week');
    let byeWeek = 0;
    if (/^\d+$/.test(byeStr)) {
      byeWeek = parseInt(byeStr, 10);
    } else {
      let inferred = TEAM_BYE_MAP[team] ?? 0;
      for (let w = 5; w <= 14; w++) {
        const wkIdx = headerIndex.get(String(w));
        if (wkIdx !== undefined) {
          const wkVal = (row[wkIdx] ?? '').trim();
          if (wkVal === '0' || wkVal === '0.0' || wkVal === '') {
            inferred = w;
            break;
          }
        }
      }
      byeWeek = inferred;
    }

    const st = zeroStats();
    if (hasRawStatColumns) {
      st.pass_yds = parseFinite(getCell(row, 'pyds', 'pass_yds'), 0) / gp;
      st.pass_td = parseFinite(getCell(row, 'ptds', 'pass_td'), 0) / gp;
      st.interceptions = parseFinite(getCell(row, 'pint', 'int', 'interceptions'), 0) / gp;
      st.rush_yds = parseFinite(getCell(row, 'ryds', 'rush_yds'), 0) / gp;
      st.rush_td = parseFinite(getCell(row, 'rtds', 'rush_td'), 0) / gp;
      st.rec = parseFinite(getCell(row, 'rec', 'receptions'), 0) / gp;
      st.rec_yds = parseFinite(getCell(row, 'cyds', 'rec_yds'), 0) / gp;
      st.rec_td = parseFinite(getCell(row, 'ctds', 'rec_td'), 0) / gp;
      st.fumbles_lost = parseFinite(getCell(row, 'fum', 'fumbles_lost'), 0) / gp;
      const fgm = parseFinite(getCell(row, 'fgm', 'fg'), 0);
      st.fg_0_39 = (fgm * 0.52) / gp;
      st.fg_40_49 = (fgm * 0.31) / gp;
      st.fg_50_plus = (fgm * 0.17) / gp;
      st.xp_made = parseFinite(getCell(row, 'epm', 'xpm', 'xp_made'), 0) / gp;
      if (posId === 5) {
        const pts = parseFinite(getCell(row, 'points', 'fpts', 'proj'), 0);
        st.dst_base_ppg = pts > 0 ? pts / gp : 7.5;
      }
    } else {
      const pprPpg = parseFinite(getCell(row, 'points', 'fpts', 'proj', 'projected_points'), 0) / gp;
      if (posId === 0) {
        st.pass_yds = pprPpg * 11.2;
        st.pass_td = pprPpg * 0.082;
        st.interceptions = 0.55;
        st.rush_yds = pprPpg * 1.1;
        st.rush_td = pprPpg * 0.015;
      } else if (posId === 1) {
        st.rush_yds = pprPpg * 3.8;
        st.rush_td = pprPpg * 0.032;
        st.rec = pprPpg * 0.19;
        st.rec_yds = pprPpg * 1.45;
        st.rec_td = pprPpg * 0.009;
      } else if (posId === 2) {
        st.rec = pprPpg * 0.34;
        st.rec_yds = pprPpg * 4.45;
        st.rec_td = pprPpg * 0.031;
        st.rush_yds = 0.8;
      } else if (posId === 3) {
        st.rec = pprPpg * 0.37;
        st.rec_yds = pprPpg * 4.1;
        st.rec_td = pprPpg * 0.032;
      } else if (posId === 4) {
        st.fg_0_39 = pprPpg * 0.1;
        st.fg_40_49 = pprPpg * 0.06;
        st.fg_50_plus = pprPpg * 0.035;
        st.xp_made = pprPpg * 0.28;
      } else {
        st.dst_base_ppg = pprPpg;
      }
    }

    const adpVal = parseFinite(getCell(row, 'adp', 'rank', 'ovr'), players.length + 1);
    const adp = Math.round(Math.max(adpVal, 1) * 10) / 10;
    const upsideBoost = Math.min(1.16 + 0.02 * parseFinite(getCell(row, 'upside'), 1), 1.32);
    const externalId = getCell(row, 'id', 'player_id') || `fbg_${rowIdx}`;

    players.push({
      id: players.length,
      name,
      team,
      pos_id: posId,
      bye_week: byeWeek,
      external_ids: {
        sleeper_id: externalId,
        espn_id: null,
      },
      raw_stats: roundStats(st),
      contingent_stats: null,
      ceiling_stats: scaleStats(st, upsideBoost),
      starter_id: -1,
      injury_prob: round3(injProb),
      breakout_prob: adp > 70 ? 0.25 : 0.18,
      consensus_adp: adp,
    });
  }

  if (players.length === 0) {
    throw new Error(
      `No valid fantasy players found in CSV '${filename}'. Expected columns like Player/Team/Pos/Points or first/last/pos/pyds/ryds/rec.`
    );
  }

  return {
    schema_version: 1,
    season: new Date().getFullYear(),
    source: `csv:${filename}`,
    generated_at: new Date().toISOString(),
    players,
  };
}

/**
 * Parses either a Draft Copilot JSON catalog or a Footballguys preseason CSV export
 * (auto-detecting raw stat columns `pyds/ptds/ryds/rec/GP` or rankings columns
 * `Player/Team/Pos/Points/Games/Bye/ADP`).
 */
export function parseCatalogImport(filename: string, rawText: string): Catalog {
  const cleaned = rawText.replace(/^\uFEFF/, '').trim();
  if (!cleaned) {
    throw new Error(`Catalog file '${filename}' is empty.`);
  }

  const looksJson = filename.toLowerCase().endsWith('.json') || cleaned.startsWith('{');
  if (looksJson) {
    return parseJsonCatalog(filename, cleaned);
  }
  return parseFootballguysCsvCatalog(filename, cleaned);
}
