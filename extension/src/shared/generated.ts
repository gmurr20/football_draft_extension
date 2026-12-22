// Auto-generated contract mirror of `crates/draft-sim-core/src/types.rs` (synced via `ts-rs`).
// Do not hand-edit out of sync with `types.rs`.

export interface ExternalIds {
  sleeper_id: string | null;
  espn_id: string | null;
}

export interface RawStatBlock {
  pass_yds: number;
  pass_td: number;
  interceptions: number;
  rush_yds: number;
  rush_td: number;
  rec: number;
  rec_yds: number;
  rec_td: number;
  fumbles_lost: number;
  two_pt_conv: number;
  fg_0_39: number;
  fg_40_49: number;
  fg_50_plus: number;
  xp_made: number;
  dst_base_ppg: number;
}

export interface PlayerRecord {
  id: number;
  name: string;
  team: string;
  pos_id: number;
  bye_week: number;
  external_ids: ExternalIds;
  raw_stats: RawStatBlock;
  contingent_stats: RawStatBlock | null;
  ceiling_stats: RawStatBlock | null;
  starter_id: number;
  injury_prob: number;
  breakout_prob: number;
  consensus_adp: number;
}

export interface Catalog {
  schema_version: number;
  season: number;
  source: string;
  generated_at: string;
  players: Array<PlayerRecord>;
}

export interface RosterSlots {
  qb: number;
  rb: number;
  wr: number;
  te: number;
  flex: number;
  superflex: number;
  k: number;
  dst: number;
  bench: number;
}

export interface ScoringSettings {
  pass_yd_pts: number;
  pass_td_pts: number;
  int_pts: number;
  rush_yd_pts: number;
  rush_td_pts: number;
  rec_pts: number;
  rec_yd_pts: number;
  rec_td_pts: number;
  rec_rb_bonus: number;
  rec_wr_bonus: number;
  rec_te_bonus: number;
  fumble_lost_pts: number;
  two_pt_conv_pts: number;
  fg_0_39_pts: number;
  fg_40_49_pts: number;
  fg_50_plus_pts: number;
  xp_made_pts: number;
  dst_multiplier: number;
}

export interface KeeperDeclaration {
  team_slot: number;
  round: number;
  player_id: number | null;
  player_name: string;
}

export interface LeagueFormat {
  schema_version: number;
  league_id: string;
  name: string;
  platform: string;
  num_teams: number;
  draft_type: string;
  third_round_reversal: boolean;
  default_user_slot: number;
  num_weeks: number;
  week_weights: Array<number>;
  roster_slots: RosterSlots;
  scoring: ScoringSettings;
  keepers: Array<KeeperDeclaration>;
}

export type HandcuffMode = 'neutral' | 'insurance' | 'lottery';
export type ReachTag = 'value-lock' | 'justified-reach' | 'wait-target' | 'toss-up';

export interface DraftPickRecord {
  pickNo: number;
  round: number;
  teamSlot: number;
  playerId: number | null;
  isKeeper: boolean;
}

export interface DraftState {
  draftId: string;
  userSlot: number;
  picks: Array<DraftPickRecord>;
  hostBoardOrder: Array<number>;
}

export interface SimConfig {
  numRollouts: number;
  seasonDrawsPerRollout: number;
  rootCandidateLimit: number;
  lambdaBpa: number;
  handcuffMode: HandcuffMode;
  seatEspnWeights: Array<number>;
  waiverPpgOverride: [number, number, number, number, number, number] | null;
}

export interface PositionalDeltas {
  qb: number;
  rb: number;
  wr: number;
  te: number;
  flex: number;
  k: number;
  dst: number;
}

export interface RecommendationCard {
  rank: number;
  playerId: number;
  name: string;
  team: string;
  posId: number;
  byeWeek: number;
  expectedLineupPts: number;
  deltaVsComparison: number;
  startingLineupPts: number;
  byeAndDepthDelta: number;
  handcuffEvDelta: number;
  upsideResidual: number;
  p10Pts: number;
  p90Pts: number;
  targetSlot: string;
  posDeltas: PositionalDeltas;
  topBuildPath: string;
  likelyNextTurnPlayers: Array<string>;
  survivalMixed: number;
  survivalEspn: number;
  survivalConsensus: number;
  missCostA: number;
  missCostB: number;
  waitLossPts: number;
  reachCostPts: number;
  breakEvenSurvivalPct: number | null;
  breakEvenLabel: string;
  boardDeltaSpots: number;
  reachTag: ReachTag;
  reasonLine: string;
}

export interface WatchlistEntry {
  playerId: number;
  name: string;
  team: string;
  posId: number;
  byeWeek: number;
  survivalMixedPct: number;
  boardDeltaSpots: number;
}

export interface SimEvaluationOutput {
  stateSeq: number;
  currentPickNo: number;
  currentRound: number;
  onTheClock: boolean;
  nextUserPickNo: number | null;
  picksUntilUser: number;
  calibratedWaiverPpg: [number, number, number, number, number, number];
  recommendations: Array<RecommendationCard>;
  nextTurnWatchlist: Array<WatchlistEntry>;
}
