/**
 * Pure TypeScript Dynamic VBD emergency fallback scorer (`Phase 2`).
 * Activated only when WASM fails to initialize or triggers the 2,500 ms watchdog.
 *
 * 100% format-agnostic: zero hardcoded positional strategies. All values emerge
 * from raw weekly stat projections × `LeagueFormat.scoring`, exact weekly slot
 * filling, calibrated non-zero `waiverPpg[pos]`, and dynamic positional scarcity.
 */

import type {
  Catalog,
  DraftState,
  LeagueFormat,
  PlayerRecord,
  PositionalDeltas,
  RawStatBlock,
  ReachTag,
  RosterSlots,
  ScoringSettings,
  SimEvaluationOutput,
  RecommendationCard,
  WatchlistEntry,
} from '../shared/generated';

const NUM_POSITIONS = 6;
const POS_QB = 0;
const POS_RB = 1;
const POS_WR = 2;
const POS_TE = 3;
const POS_K = 4;
const POS_DST = 5;

const POS_LABELS = ['QB', 'RB', 'WR', 'TE', 'K', 'DST'] as const;

function finite(n: number, fallback = 0): number {
  return Number.isFinite(n) ? n : fallback;
}

function clamp(n: number, min: number, max: number): number {
  const v = finite(n, min);
  return Math.min(max, Math.max(min, v));
}

function round2(n: number): number {
  return Math.round(finite(n, 0) * 100) / 100;
}

export function scoreRawBlock(block: RawStatBlock, posId: number, s: ScoringSettings): number {
  const posRecBonus =
    posId === POS_RB
      ? s.rec_rb_bonus
      : posId === POS_WR
        ? s.rec_wr_bonus
        : posId === POS_TE
          ? s.rec_te_bonus
          : 0;

  const skillPts =
    block.pass_yds * s.pass_yd_pts +
    block.pass_td * s.pass_td_pts +
    block.interceptions * s.int_pts +
    block.rush_yds * s.rush_yd_pts +
    block.rush_td * s.rush_td_pts +
    block.rec * (s.rec_pts + posRecBonus) +
    block.rec_yds * s.rec_yd_pts +
    block.rec_td * s.rec_td_pts +
    block.fumbles_lost * s.fumble_lost_pts +
    block.two_pt_conv * s.two_pt_conv_pts;

  let specialPts = 0;
  if (posId === POS_K) {
    specialPts =
      block.fg_0_39 * s.fg_0_39_pts +
      block.fg_40_49 * s.fg_40_49_pts +
      block.fg_50_plus * s.fg_50_plus_pts +
      block.xp_made * s.xp_made_pts;
  } else if (posId === POS_DST) {
    specialPts = block.dst_base_ppg * s.dst_multiplier;
  }

  const total = skillPts + specialPts;
  return Number.isFinite(total) ? Math.max(0, total) : 0;
}

function totalRosterRounds(slots: RosterSlots): number {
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

function isSnakeDraft(draftType: string): boolean {
  return draftType.toLowerCase() !== 'linear';
}

function slotForPick(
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

function pickForSlotInRound(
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

interface TurnClock {
  currentPickNo: number;
  currentRound: number;
  onTheClock: boolean;
  nextUserPickNo: number | null;
  picksUntilUser: number;
  horizonUserPickNo: number | null;
  horizonOppPicks: number;
}

function computeTurnClock(
  league: LeagueFormat,
  draftState: DraftState,
  keeperPickMap: Array<number | null>
): TurnClock {
  const numTeams = Math.max(1, league.num_teams);
  const totalRounds = totalRosterRounds(league.roster_slots);
  const totalPicks = numTeams * totalRounds;
  const snake = isSnakeDraft(league.draft_type);
  const userSlot = clamp(draftState.userSlot, 0, numTeams - 1);

  const resolved = new Uint8Array(totalPicks);
  for (let i = 0; i < totalPicks; i++) {
    if (keeperPickMap[i] !== null) {
      resolved[i] = 1;
    }
  }
  for (const pick of draftState.picks) {
    if (pick.pickNo >= 1) {
      const idx = pick.pickNo - 1;
      if (idx < totalPicks) {
        resolved[idx] = 1;
      }
    }
  }

  let currentIdx = -1;
  for (let i = 0; i < totalPicks; i++) {
    if (resolved[i] === 0) {
      currentIdx = i;
      break;
    }
  }

  if (currentIdx === -1) {
    return {
      currentPickNo: totalPicks + 1,
      currentRound: totalRounds,
      onTheClock: false,
      nextUserPickNo: null,
      picksUntilUser: 0,
      horizonUserPickNo: null,
      horizonOppPicks: 0,
    };
  }

  const { round0, teamSlot } = slotForPick(currentIdx, numTeams, snake, league.third_round_reversal);
  const onTheClock = teamSlot === userSlot;
  const scanStart = onTheClock ? currentIdx + 1 : currentIdx;

  let nextUserPickNo: number | null = null;
  let picksUntilUser = 0;
  let horizonUserPickNo: number | null = null;
  let horizonOppPicks = 0;
  let oppPicksSeen = 0;

  for (let idx = scanStart; idx < totalPicks; idx++) {
    if (resolved[idx] === 1) continue;
    const { teamSlot: slot } = slotForPick(idx, numTeams, snake, league.third_round_reversal);
    if (slot === userSlot) {
      const pickNo1 = idx + 1;
      if (nextUserPickNo === null) {
        nextUserPickNo = pickNo1;
        picksUntilUser = oppPicksSeen;
      }
      if (horizonUserPickNo === null && oppPicksSeen >= 1) {
        horizonUserPickNo = pickNo1;
        horizonOppPicks = oppPicksSeen;
        break;
      }
    } else {
      oppPicksSeen += 1;
    }
  }

  return {
    currentPickNo: currentIdx + 1,
    currentRound: round0 + 1,
    onTheClock,
    nextUserPickNo,
    picksUntilUser,
    horizonUserPickNo,
    horizonOppPicks,
  };
}

/**
 * Estimate strictly positive calibrated waiver PPG baselines per position (`0..5`)
 * derived purely from league starter demand and catalog projections.
 */
export function estimateCalibratedWaiverPpg(
  players: readonly PlayerRecord[],
  basePpg: readonly number[],
  league: LeagueFormat
): [number, number, number, number, number, number] {
  const numTeams = Math.max(1, league.num_teams);
  const s = league.roster_slots;

  const byPos: number[][] = Array.from({ length: NUM_POSITIONS }, () => []);
  for (let i = 0; i < players.length; i++) {
    const pos = players[i].pos_id;
    if (pos >= 0 && pos < NUM_POSITIONS) {
      byPos[pos].push(basePpg[i]);
    }
  }
  for (let p = 0; p < NUM_POSITIONS; p++) {
    byPos[p].sort((a, b) => b - a);
  }

  const flexDenom = Math.max(1, s.rb + s.wr + s.te);
  const sfDenom = Math.max(1, s.qb + s.rb + s.wr + s.te);
  const directSlots = [s.qb, s.rb, s.wr, s.te, s.k, s.dst];

  const waiver: [number, number, number, number, number, number] = [1, 1, 1, 1, 1, 1];
  for (let pos = 0; pos < NUM_POSITIONS; pos++) {
    let starterDemand = directSlots[pos] * numTeams;
    if (pos === POS_RB || pos === POS_WR || pos === POS_TE) {
      starterDemand += (s.flex * numTeams * Math.max(1, directSlots[pos])) / flexDenom;
    }
    if (pos === POS_QB || pos === POS_RB || pos === POS_WR || pos === POS_TE) {
      const sfWeight = pos === POS_QB ? Math.max(1, directSlots[pos] * 1.5) : Math.max(1, directSlots[pos] * 0.5);
      starterDemand += (s.superflex * numTeams * sfWeight) / (sfDenom + 0.5);
    }

    const list = byPos[pos];
    if (list.length === 0) {
      waiver[pos] = 1.0;
      continue;
    }
    const depthMultiplier = directSlots[pos] > 0 || s.flex > 0 || s.superflex > 0 ? 1.25 : 1.0;
    const idx = clamp(Math.round(starterDemand * depthMultiplier), 0, list.length - 1);
    const sample = list[idx];
    // Guarantee strictly positive waiver floor so single bye weeks never trigger wasteful backups.
    waiver[pos] = round2(Math.max(1.0, finite(sample, 1.0)));
  }

  return waiver;
}

interface WeeklyLineupResult {
  totalPts: number;
  posContrib: PositionalDeltas;
  targetSlotForCandidate: string;
}

function evaluateSingleWeekLineup(
  rosterIds: readonly number[],
  players: readonly PlayerRecord[],
  basePpg: readonly number[],
  slots: RosterSlots,
  waiverPpg: readonly [number, number, number, number, number, number],
  week: number,
  highlightPlayerId: number
): WeeklyLineupResult {
  const availableByPos: Array<Array<{ id: number; ppg: number }>> = Array.from(
    { length: NUM_POSITIONS },
    () => []
  );

  for (const pid of rosterIds) {
    const p = players[pid];
    if (!p) continue;
    if (week > 0 && p.bye_week === week) continue;
    const pos = p.pos_id;
    if (pos >= 0 && pos < NUM_POSITIONS) {
      availableByPos[pos].push({ id: pid, ppg: basePpg[pid] });
    }
  }

  for (let pos = 0; pos < NUM_POSITIONS; pos++) {
    availableByPos[pos].sort((a, b) => b.ppg - a.ppg);
  }

  const used = new Set<number>();
  let targetSlot = 'BENCH';

  const fillDedicated = (pos: number, count: number, label: string): number => {
    let sum = 0;
    const pool = availableByPos[pos];
    let filled = 0;
    for (let i = 0; i < pool.length && filled < count; i++) {
      const entry = pool[i];
      if (used.has(entry.id)) continue;
      used.add(entry.id);
      sum += Math.max(entry.ppg, waiverPpg[pos]);
      if (entry.id === highlightPlayerId) {
        targetSlot = label;
      }
      filled += 1;
    }
    while (filled < count) {
      sum += waiverPpg[pos];
      filled += 1;
    }
    return sum;
  };

  const qb = fillDedicated(POS_QB, slots.qb, 'QB');
  const rb = fillDedicated(POS_RB, slots.rb, 'RB');
  const wr = fillDedicated(POS_WR, slots.wr, 'WR');
  const te = fillDedicated(POS_TE, slots.te, 'TE');
  const k = fillDedicated(POS_K, slots.k, 'K');
  const dst = fillDedicated(POS_DST, slots.dst, 'DST');

  // FLEX: RB / WR / TE
  let flex = 0;
  const flexFloor = Math.max(waiverPpg[POS_RB], waiverPpg[POS_WR], waiverPpg[POS_TE]);
  if (slots.flex > 0) {
    const flexPool: Array<{ id: number; ppg: number }> = [];
    for (const pos of [POS_RB, POS_WR, POS_TE]) {
      for (const entry of availableByPos[pos]) {
        if (!used.has(entry.id)) flexPool.push(entry);
      }
    }
    flexPool.sort((a, b) => b.ppg - a.ppg);
    let filled = 0;
    for (let i = 0; i < flexPool.length && filled < slots.flex; i++) {
      const entry = flexPool[i];
      used.add(entry.id);
      flex += Math.max(entry.ppg, flexFloor);
      if (entry.id === highlightPlayerId && targetSlot === 'BENCH') {
        targetSlot = 'FLEX';
      }
      filled += 1;
    }
    while (filled < slots.flex) {
      flex += flexFloor;
      filled += 1;
    }
  }

  // SUPERFLEX: QB / RB / WR / TE (folded into flex contribution for PositionalDeltas)
  const sfFloor = Math.max(waiverPpg[POS_QB], flexFloor);
  if (slots.superflex > 0) {
    const sfPool: Array<{ id: number; ppg: number }> = [];
    for (const pos of [POS_QB, POS_RB, POS_WR, POS_TE]) {
      for (const entry of availableByPos[pos]) {
        if (!used.has(entry.id)) sfPool.push(entry);
      }
    }
    sfPool.sort((a, b) => b.ppg - a.ppg);
    let filled = 0;
    for (let i = 0; i < sfPool.length && filled < slots.superflex; i++) {
      const entry = sfPool[i];
      used.add(entry.id);
      flex += Math.max(entry.ppg, sfFloor);
      if (entry.id === highlightPlayerId && targetSlot === 'BENCH') {
        targetSlot = 'SUPERFLEX';
      }
      filled += 1;
    }
    while (filled < slots.superflex) {
      flex += sfFloor;
      filled += 1;
    }
  }

  return {
    totalPts: qb + rb + wr + te + flex + k + dst,
    posContrib: { qb, rb, wr, te, flex, k, dst },
    targetSlotForCandidate: targetSlot,
  };
}

interface SeasonRosterEval {
  weightedWeeklyPts: number;
  healthyWeeklyPts: number;
  posContrib: PositionalDeltas;
  targetSlot: string;
}

function evaluateSeasonRoster(
  rosterIds: readonly number[],
  players: readonly PlayerRecord[],
  basePpg: readonly number[],
  league: LeagueFormat,
  waiverPpg: readonly [number, number, number, number, number, number],
  highlightPlayerId: number
): SeasonRosterEval {
  const numWeeks = Math.max(1, league.num_weeks || 17);
  const weights =
    league.week_weights.length === numWeeks
      ? league.week_weights
      : Array.from({ length: numWeeks }, () => 1.0);

  let weightSum = 0;
  let totalWeighted = 0;
  const posAcc: PositionalDeltas = { qb: 0, rb: 0, wr: 0, te: 0, flex: 0, k: 0, dst: 0 };

  const healthy = evaluateSingleWeekLineup(
    rosterIds,
    players,
    basePpg,
    league.roster_slots,
    waiverPpg,
    0,
    highlightPlayerId
  );

  for (let w = 1; w <= numWeeks; w++) {
    const wWeight = Math.max(0, finite(weights[w - 1], 1.0));
    weightSum += wWeight;
    const wk = evaluateSingleWeekLineup(
      rosterIds,
      players,
      basePpg,
      league.roster_slots,
      waiverPpg,
      w,
      highlightPlayerId
    );
    totalWeighted += wk.totalPts * wWeight;
    posAcc.qb += wk.posContrib.qb * wWeight;
    posAcc.rb += wk.posContrib.rb * wWeight;
    posAcc.wr += wk.posContrib.wr * wWeight;
    posAcc.te += wk.posContrib.te * wWeight;
    posAcc.flex += wk.posContrib.flex * wWeight;
    posAcc.k += wk.posContrib.k * wWeight;
    posAcc.dst += wk.posContrib.dst * wWeight;
  }

  const denom = weightSum > 1e-6 ? weightSum : 1;
  return {
    weightedWeeklyPts: totalWeighted / denom,
    healthyWeeklyPts: healthy.totalPts,
    posContrib: {
      qb: posAcc.qb / denom,
      rb: posAcc.rb / denom,
      wr: posAcc.wr / denom,
      te: posAcc.te / denom,
      flex: posAcc.flex / denom,
      k: posAcc.k / denom,
      dst: posAcc.dst / denom,
    },
    targetSlot: healthy.targetSlotForCandidate,
  };
}

function logisticSurvival(rank: number, targetPick: number, sigma: number): number {
  const s = Math.max(1.5, sigma);
  const z = (rank - targetPick) / s;
  const prob = 1 / (1 + Math.exp(-z));
  return clamp(prob, 0.01, 0.99);
}

interface CandidateScore {
  player: PlayerRecord;
  basePpg: number;
  vbd: number;
  expectedLineupPts: number;
  startingLineupPts: number;
  byeAndDepthDelta: number;
  handcuffEvDelta: number;
  upsideResidual: number;
  p10Pts: number;
  p90Pts: number;
  targetSlot: string;
  posContrib: PositionalDeltas;
  survivalMixed: number;
  survivalEspn: number;
  survivalConsensus: number;
  boardDeltaSpots: number;
}

function buildPlaceholderCard(rank: number, waiverPpg: [number, number, number, number, number, number]): RecommendationCard {
  const base = round2(waiverPpg[POS_RB] + waiverPpg[POS_WR] + waiverPpg[POS_QB]);
  return {
    rank,
    playerId: 0,
    name: `Waiver Pool #${rank}`,
    team: 'FA',
    posId: POS_RB,
    byeWeek: 0,
    expectedLineupPts: base,
    deltaVsComparison: 0,
    startingLineupPts: base,
    byeAndDepthDelta: 0,
    handcuffEvDelta: 0,
    upsideResidual: 0,
    p10Pts: round2(base * 0.92),
    p90Pts: round2(base * 1.08),
    targetSlot: 'BENCH',
    posDeltas: { qb: 0, rb: 0, wr: 0, te: 0, flex: 0, k: 0, dst: 0 },
    topBuildPath: 'Waiver Replacement',
    likelyNextTurnPlayers: [],
    survivalMixed: 0.99,
    survivalEspn: 0.99,
    survivalConsensus: 0.99,
    missCostA: 0,
    missCostB: 0,
    waitLossPts: 0,
    reachCostPts: 0,
    breakEvenSurvivalPct: null,
    breakEvenLabel: 'wait-dominant',
    boardDeltaSpots: 0,
    reachTag: 'wait-target',
    reasonLine: 'TS Fallback: end-of-draft waiver baseline.',
  };
}

export function evaluateFallbackVbd(
  catalog: Catalog,
  league: LeagueFormat,
  draftState: DraftState,
  stateSeq: number
): SimEvaluationOutput {
  const players = catalog.players;
  const n = players.length;

  // 1. Score all raw weekly stat blocks format-agnostically
  const basePpg = new Array<number>(n);
  const contingentPpg = new Array<number>(n);
  const ceilingPpg = new Array<number>(n);
  const adp = new Array<number>(n);

  for (let i = 0; i < n; i++) {
    const p = players[i];
    const base = scoreRawBlock(p.raw_stats, p.pos_id, league.scoring);
    basePpg[i] = base;
    contingentPpg[i] = p.contingent_stats
      ? scoreRawBlock(p.contingent_stats, p.pos_id, league.scoring)
      : base;
    ceilingPpg[i] = p.ceiling_stats
      ? scoreRawBlock(p.ceiling_stats, p.pos_id, league.scoring)
      : base;
    adp[i] = Number.isFinite(p.consensus_adp) && p.consensus_adp > 0 ? p.consensus_adp : i + 1;
  }

  // 2. Calibrate strictly positive waiver PPG per position
  const calibratedWaiverPpg = estimateCalibratedWaiverPpg(players, basePpg, league);

  // 3. Pre-lock keepers & apply drafted picks
  const numTeams = Math.max(1, league.num_teams);
  const totalRounds = totalRosterRounds(league.roster_slots);
  const totalPicks = numTeams * totalRounds;
  const snake = isSnakeDraft(league.draft_type);
  const userSlot = clamp(draftState.userSlot, 0, numTeams - 1);

  const draftedSet = new Set<number>();
  const userRoster: number[] = [];
  const keeperPickMap: Array<number | null> = new Array(totalPicks).fill(null);

  for (const k of league.keepers) {
    if (k.player_id === null || k.player_id < 0 || k.player_id >= n) continue;
    if (k.team_slot < 0 || k.team_slot >= numTeams) continue;
    if (k.round < 1 || k.round > totalRounds) continue;
    if (draftedSet.has(k.player_id)) continue;

    const overallPick0 = pickForSlotInRound(
      k.round - 1,
      k.team_slot,
      numTeams,
      snake,
      league.third_round_reversal
    );
    if (overallPick0 < totalPicks && keeperPickMap[overallPick0] === null) {
      draftedSet.add(k.player_id);
      keeperPickMap[overallPick0] = k.player_id;
      if (k.team_slot === userSlot) {
        userRoster.push(k.player_id);
      }
    }
  }

  for (const pick of draftState.picks) {
    if (pick.playerId !== null && pick.playerId >= 0 && pick.playerId < n) {
      if (!draftedSet.has(pick.playerId)) {
        draftedSet.add(pick.playerId);
        if (pick.teamSlot === userSlot) {
          userRoster.push(pick.playerId);
        }
      }
    }
  }

  const clock = computeTurnClock(league, draftState, keeperPickMap);

  // 4. Compute format-agnostic Truth ranks & Host ranks
  const vbdAll = new Array<number>(n);
  for (let i = 0; i < n; i++) {
    const pos = clamp(players[i].pos_id, 0, NUM_POSITIONS - 1);
    vbdAll[i] = basePpg[i] - calibratedWaiverPpg[pos];
  }

  const truthOrder = Array.from({ length: n }, (_, i) => i).sort((a, b) => {
    const diff = vbdAll[b] - vbdAll[a];
    if (Math.abs(diff) > 1e-6) return diff;
    return adp[a] - adp[b];
  });
  const truthRanks = new Array<number>(n).fill(n);
  for (let idx = 0; idx < n; idx++) {
    truthRanks[truthOrder[idx]] = idx + 1;
  }

  const hostRanks = new Array<number>(n).fill(0);
  if (draftState.hostBoardOrder.length > 0) {
    let assigned = 0;
    for (const pid of draftState.hostBoardOrder) {
      if (pid >= 0 && pid < n && hostRanks[pid] === 0) {
        assigned += 1;
        hostRanks[pid] = assigned;
      }
    }
    const floorRank = assigned + 1;
    for (let i = 0; i < n; i++) {
      if (hostRanks[i] === 0) {
        hostRanks[i] = Math.max(floorRank, adp[i]);
      }
    }
  } else {
    for (let i = 0; i < n; i++) {
      hostRanks[i] = adp[i];
    }
  }

  // 5. Gather available players and positional next-turn replacement drop-offs
  const availableIds: number[] = [];
  const availableByPos: number[][] = Array.from({ length: NUM_POSITIONS }, () => []);
  for (let i = 0; i < n; i++) {
    if (!draftedSet.has(i)) {
      availableIds.push(i);
      const pos = players[i].pos_id;
      if (pos >= 0 && pos < NUM_POSITIONS) {
        availableByPos[pos].push(i);
      }
    }
  }
  for (let pos = 0; pos < NUM_POSITIONS; pos++) {
    availableByPos[pos].sort((a, b) => basePpg[b] - basePpg[a]);
  }

  // Estimate remaining pool drop-off over `horizonOppPicks` (format-agnostic positional scarcity)
  const projectedNextTurnPosPpg = new Array<number>(NUM_POSITIONS).fill(0);
  const horizonTargetPick = clock.horizonUserPickNo ?? clock.currentPickNo;
  const oppGap = clock.horizonOppPicks;
  const sigma = 2.5 + clock.currentRound * 0.65;

  for (let pos = 0; pos < NUM_POSITIONS; pos++) {
    const pool = availableByPos[pos];
    if (pool.length === 0) {
      projectedNextTurnPosPpg[pos] = calibratedWaiverPpg[pos];
      continue;
    }
    // Count how many top players at this position are likely taken before horizonUserPickNo
    let expectedTaken = 0;
    for (let j = 0; j < Math.min(pool.length, 16); j++) {
      const pid = pool[j];
      const blendedRank = 0.5 * hostRanks[pid] + 0.5 * adp[pid];
      const surv = oppGap > 0 ? logisticSurvival(blendedRank, horizonTargetPick, sigma) : 1.0;
      expectedTaken += 1 - surv;
    }
    const nextIdx = clamp(Math.round(expectedTaken), 0, pool.length - 1);
    projectedNextTurnPosPpg[pos] = Math.max(calibratedWaiverPpg[pos], basePpg[pool[nextIdx]]);
  }

  // 6. Evaluate baseline user roster & score top candidates
  const baseEval = evaluateSeasonRoster(
    userRoster,
    players,
    basePpg,
    league,
    calibratedWaiverPpg,
    -1
  );

  // Pre-prune to top ~36 candidates across positions + overall VBD + market for fast scoring
  const candidateIdSet = new Set<number>();
  for (let pos = 0; pos < NUM_POSITIONS; pos++) {
    for (const pid of availableByPos[pos].slice(0, 5)) {
      candidateIdSet.add(pid);
    }
  }
  const byVbdAvail = [...availableIds].sort((a, b) => vbdAll[b] - vbdAll[a]);
  for (const pid of byVbdAvail.slice(0, 16)) {
    candidateIdSet.add(pid);
  }
  const byMarketAvail = [...availableIds].sort((a, b) => hostRanks[a] - hostRanks[b]);
  for (const pid of byMarketAvail.slice(0, 10)) {
    candidateIdSet.add(pid);
  }

  const userRosterSet = new Set(userRoster);
  const scored: CandidateScore[] = [];

  for (const pid of candidateIdSet) {
    const p = players[pid];
    const pos = clamp(p.pos_id, 0, NUM_POSITIONS - 1);
    const withCand = [...userRoster, pid];
    const candEval = evaluateSeasonRoster(
      withCand,
      players,
      basePpg,
      league,
      calibratedWaiverPpg,
      pid
    );

    const startingLineupPts = candEval.healthyWeeklyPts;
    const byeAndDepthDelta =
      (candEval.weightedWeeklyPts - candEval.healthyWeeklyPts) -
      (baseEval.weightedWeeklyPts - baseEval.healthyWeeklyPts);

    // Coupled handcuff EV
    let handcuffEvDelta = 0;
    if (p.starter_id >= 0 && p.starter_id < n && userRosterSet.has(p.starter_id)) {
      const starterInj = clamp(players[p.starter_id].injury_prob, 0, 0.5);
      handcuffEvDelta = starterInj * Math.max(0, contingentPpg[pid] - calibratedWaiverPpg[pos]) * 0.5;
    } else {
      // Check if user already holds a handcuff linked to this starter
      for (const rPid of userRoster) {
        if (players[rPid]?.starter_id === pid) {
          const inj = clamp(p.injury_prob, 0, 0.5);
          handcuffEvDelta += inj * Math.max(0, contingentPpg[rPid] - calibratedWaiverPpg[pos]) * 0.35;
        }
      }
    }

    const upsideResidual =
      clamp(p.breakout_prob, 0, 1) * Math.max(0, ceilingPpg[pid] - basePpg[pid]) * 0.2;

    // Positional drop-off scarcity bonus (format-agnostic marginal VORP over next turn)
    const dropOff = Math.max(0, basePpg[pid] - projectedNextTurnPosPpg[pos]);
    const scarcityBonus = dropOff * (candEval.targetSlot === 'BENCH' ? 0.12 : 0.28);

    const expectedLineupPts = finite(
      candEval.weightedWeeklyPts + handcuffEvDelta + upsideResidual + scarcityBonus,
      baseEval.weightedWeeklyPts
    );

    const spread = Math.max(2.5, Math.abs(ceilingPpg[pid] - basePpg[pid]) * 0.65 + 4.0);
    const p10Pts = Math.max(0, expectedLineupPts - spread);
    const p90Pts = expectedLineupPts + spread;

    const survEspn =
      oppGap > 0 ? logisticSurvival(hostRanks[pid], horizonTargetPick, sigma) : 0.99;
    const survConsensus =
      oppGap > 0 ? logisticSurvival(adp[pid], horizonTargetPick, sigma) : 0.99;
    const survMixed = clamp(0.5 * survEspn + 0.5 * survConsensus, 0.01, 0.99);

    scored.push({
      player: p,
      basePpg: basePpg[pid],
      vbd: vbdAll[pid],
      expectedLineupPts,
      startingLineupPts,
      byeAndDepthDelta,
      handcuffEvDelta,
      upsideResidual,
      p10Pts,
      p90Pts,
      targetSlot: candEval.targetSlot,
      posContrib: candEval.posContrib,
      survivalMixed: survMixed,
      survivalEspn: survEspn,
      survivalConsensus: survConsensus,
      boardDeltaSpots: Math.round(hostRanks[pid] - truthRanks[pid]),
    });
  }

  // Sort strictly descending by expectedLineupPts (tie-break by VBD, then id)
  scored.sort((a, b) => {
    const diff = b.expectedLineupPts - a.expectedLineupPts;
    if (Math.abs(diff) > 1e-6) return diff;
    const vbdDiff = b.vbd - a.vbd;
    if (Math.abs(vbdDiff) > 1e-6) return vbdDiff;
    return a.player.id - b.player.id;
  });

  // Likely next-turn players (available outside top 3 with high survival)
  const top3Ids = new Set(scored.slice(0, 3).map((c) => c.player.id));
  const likelyNextPool = scored
    .filter((c) => !top3Ids.has(c.player.id) && c.survivalMixed >= 0.55)
    .slice(0, 3);
  const likelyNextNames = likelyNextPool.slice(0, 2).map((c) => c.player.name);

  // Build strictly 3 RecommendationCards
  const recommendations: RecommendationCard[] = [];
  const topCount = Math.min(3, scored.length);

  for (let i = 0; i < topCount; i++) {
    const cand = scored[i];
    const comp = i === 0 ? scored[Math.min(1, topCount - 1)] : scored[0];
    const deltaVsComparison = cand.expectedLineupPts - comp.expectedLineupPts;

    const posDeltas: PositionalDeltas = {
      qb: round2(cand.posContrib.qb - comp.posContrib.qb),
      rb: round2(cand.posContrib.rb - comp.posContrib.rb),
      wr: round2(cand.posContrib.wr - comp.posContrib.wr),
      te: round2(cand.posContrib.te - comp.posContrib.te),
      flex: round2(cand.posContrib.flex - comp.posContrib.flex),
      k: round2(cand.posContrib.k - comp.posContrib.k),
      dst: round2(cand.posContrib.dst - comp.posContrib.dst),
    };

    // Pairwise miss-cost approximation from positional drop-off
    const posA = clamp(cand.player.pos_id, 0, NUM_POSITIONS - 1);
    const posB = clamp(comp.player.pos_id, 0, NUM_POSITIONS - 1);
    const missCostA = Math.max(0, cand.basePpg - projectedNextTurnPosPpg[posA]);
    const missCostB = Math.max(0, comp.basePpg - projectedNextTurnPosPpg[posB]);
    const waitLossPts = (1 - cand.survivalMixed) * missCostA;
    const reachCostPts = (1 - comp.survivalMixed) * missCostB;

    let breakEvenSurvivalPct: number | null = null;
    let breakEvenLabel = 'wait-dominant';
    if (missCostA > 1e-6) {
      const sStar = 1 - reachCostPts / missCostA;
      if (sStar <= 0) {
        breakEvenSurvivalPct = 0;
        breakEvenLabel = 'wait-dominant';
      } else if (sStar >= 1) {
        breakEvenSurvivalPct = 100;
        breakEvenLabel = 'lock-now';
      } else {
        breakEvenSurvivalPct = Math.round(sStar * 100);
        breakEvenLabel = 'threshold';
      }
    }

    let reachTag: ReachTag = 'value-lock';
    if (Math.abs(deltaVsComparison) < 0.35 && topCount > 1) {
      reachTag = 'toss-up';
    } else if (cand.survivalMixed >= 0.65 && waitLossPts < reachCostPts) {
      reachTag = 'wait-target';
    } else if (
      cand.boardDeltaSpots <= -6 &&
      breakEvenSurvivalPct !== null &&
      cand.survivalMixed * 100 < breakEvenSurvivalPct
    ) {
      reachTag = 'justified-reach';
    } else if (cand.boardDeltaSpots >= -3 && cand.survivalMixed < 0.45) {
      reachTag = 'value-lock';
    } else {
      reachTag = cand.survivalMixed < 0.5 ? 'value-lock' : 'wait-target';
    }

    const posLabel = POS_LABELS[posA] ?? 'FLEX';
    const nextPosLabel =
      likelyNextPool.length > 0
        ? (POS_LABELS[clamp(likelyNextPool[0].player.pos_id, 0, NUM_POSITIONS - 1)] ?? 'BPA')
        : 'BPA';
    const topBuildPath = `R${clock.currentRound} ${posLabel} → R${Math.min(totalRounds, clock.currentRound + 1)} ${nextPosLabel}`;

    const reasonLine = `TS Fallback VBD: ${posLabel} +${round2(cand.vbd)} vs waiver (${Math.round(cand.survivalMixed * 100)}% next-turn survival).`;

    recommendations.push({
      rank: i + 1,
      playerId: cand.player.id,
      name: cand.player.name,
      team: cand.player.team,
      posId: cand.player.pos_id,
      byeWeek: cand.player.bye_week,
      expectedLineupPts: round2(cand.expectedLineupPts),
      deltaVsComparison: round2(deltaVsComparison),
      startingLineupPts: round2(cand.startingLineupPts),
      byeAndDepthDelta: round2(cand.byeAndDepthDelta),
      handcuffEvDelta: round2(cand.handcuffEvDelta),
      upsideResidual: round2(cand.upsideResidual),
      p10Pts: round2(cand.p10Pts),
      p90Pts: round2(cand.p90Pts),
      targetSlot: cand.targetSlot,
      posDeltas,
      topBuildPath,
      likelyNextTurnPlayers: likelyNextNames,
      survivalMixed: round2(cand.survivalMixed),
      survivalEspn: round2(cand.survivalEspn),
      survivalConsensus: round2(cand.survivalConsensus),
      missCostA: round2(missCostA),
      missCostB: round2(missCostB),
      waitLossPts: round2(waitLossPts),
      reachCostPts: round2(reachCostPts),
      breakEvenSurvivalPct,
      breakEvenLabel,
      boardDeltaSpots: cand.boardDeltaSpots,
      reachTag,
      reasonLine,
    });
  }

  // Enforce strict invariant: recommendations.length === 3
  while (recommendations.length < 3) {
    recommendations.push(buildPlaceholderCard(recommendations.length + 1, calibratedWaiverPpg));
  }

  // Build nextTurnWatchlist (1-2 players outside top 3) anchored to expectedLineupPts
  // plus a bounded market-inefficiency bonus so low-EV late-round positions don't dominate early rounds.
  const top3EvFloor =
    recommendations.length > 0
      ? recommendations[recommendations.length - 1].expectedLineupPts
      : 0;
  const scoreWatchlist = (c: (typeof scored)[number]): number =>
    c.expectedLineupPts + clamp(c.boardDeltaSpots, -10, 25) * 0.04;

  const survivingOutsideTop3 = scored.filter(
    (c) => !top3Ids.has(c.player.id) && c.survivalMixed >= 0.6
  );
  const competitiveWatchlist = survivingOutsideTop3.filter(
    (c) => top3EvFloor - c.expectedLineupPts <= 1.75
  );
  const watchlistPool =
    competitiveWatchlist.length > 0
      ? competitiveWatchlist
      : survivingOutsideTop3.length > 0
        ? survivingOutsideTop3
        : scored.filter((c) => !top3Ids.has(c.player.id));

  const watchlistCandidates = [...watchlistPool].sort(
    (a, b) => scoreWatchlist(b) - scoreWatchlist(a) || b.expectedLineupPts - a.expectedLineupPts
  );

  const nextTurnWatchlist: WatchlistEntry[] = watchlistCandidates.slice(0, 2).map((c) => ({
    playerId: c.player.id,
    name: c.player.name,
    team: c.player.team,
    posId: c.player.pos_id,
    byeWeek: c.player.bye_week,
    survivalMixedPct: Math.round(clamp(c.survivalMixed * 100, 0, 100)),
    boardDeltaSpots: c.boardDeltaSpots,
  }));

  return {
    stateSeq,
    currentPickNo: clock.currentPickNo,
    currentRound: clock.currentRound,
    onTheClock: clock.onTheClock,
    nextUserPickNo: clock.nextUserPickNo,
    picksUntilUser: clock.picksUntilUser,
    calibratedWaiverPpg,
    recommendations,
    nextTurnWatchlist,
  };
}
