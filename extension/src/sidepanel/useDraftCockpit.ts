/**
 * Vue 3 composable managing Draft Copilot Side Panel state, bundled + custom
 * projection catalogs, `chrome.storage.local` persistence & multi-context sync,
 * and `SimWorkerPool` evaluation lifecycle (`Phase 3`).
 */

import { computed, ref } from 'vue';
import type {
  Catalog,
  DraftState,
  LeagueFormat,
  PlayerRecord,
  SimConfig,
  SimEvaluationOutput,
} from '../shared/generated';
import {
  LEAGUE_PRESETS,
  applyPickIdempotent,
  createDefaultSimConfig,
  createInitialDraftState,
  markPlayerDrafted,
  parseCatalogImport,
  resetDraft,
  setHostBoardOrder,
  setUserSlot as reduceSetUserSlot,
  undoLastPick,
} from '../shared/reducer';
import {
  createReplaySession,
  getActualUserPickAtCurrentTurn,
  gradeReplayBacktest,
  jumpReplayToUserTurn,
  parseDraftRecap,
  parseEspnHostRankings,
  stepReplayOnePick,
  type ActualSeasonResults,
  type ReplayBacktestGrade,
  type ReplayMode,
  type ReplayPickEntry,
  type ReplaySession,
} from '../shared/replay';
import {
  STORAGE_KEYS,
  coerceArray,
  loadActiveCatalogId,
  loadDraftState,
  loadLeagueFormat,
  loadSimConfig,
  loadStoredCatalogs,
  saveActiveCatalogId,
  saveDraftState,
  saveLeagueFormat,
  saveSimConfig,
  saveStoredCatalogs,
  subscribeLocalChanges,
  type StoredCatalogEntry,
  type StoredCatalogMap,
} from '../shared/storage';
import type {
  AdapterConnectionStatus,
  DraftPickEvent,
  UnmatchedPickNotice,
} from '../adapters/types';
import { SleeperDraftPoller } from '../adapters/sleeper/poller';
import { parseSleeperDraftId } from '../adapters/sleeper/normalize';
import {
  mapHostBoardOrder,
  normalizeEspnDomPicks,
} from '../adapters/espn/normalize';
import type {
  EspnDraftSnapshotMessage,
  EspnLeagueSettingsMessage,
} from '../adapters/espn/content-isolated';
import { SimWorkerPool, StaleEvaluationError } from '../workers/simPool';

export type PlatformMode = 'manual' | 'espn' | 'sleeper';
export type CockpitEngineMode = 'wasm-live' | 'ts-fallback' | 'initializing';

export interface CatalogEntry {
  id: string;
  label: string;
  source: string;
  generatedAt: string;
  catalog: Catalog;
}

export interface MyRosterEntry {
  player: PlayerRecord;
  round: number;
  isKeeper: boolean;
}

export interface EnrichedRecentPick {
  pickNo: number;
  round: number;
  teamSlot: number;
  playerId: number | null;
  playerName: string;
  posId: number;
  team: string;
  isKeeper: boolean;
  isUser: boolean;
}

export interface UseDraftCockpitOptions {
  /** Optional injected worker pool (useful for tests). */
  pool?: SimWorkerPool;
  /** Optional custom URL override for bundled default catalog. */
  defaultCatalogUrl?: string;
}

export const DEFAULT_CATALOG_ID = 'bundled-default';

function cloneLeague(league: LeagueFormat): LeagueFormat {
  const weekWeights = coerceArray<number>(league.week_weights);
  const keepers = coerceArray<LeagueFormat['keepers'][number]>(league.keepers);
  return {
    ...league,
    week_weights: weekWeights.length > 0 ? [...weekWeights] : Array.from({ length: Math.max(1, league.num_weeks || 17) }, () => 1.0),
    roster_slots: { ...league.roster_slots },
    scoring: { ...league.scoring },
    keepers: keepers.map((k) => ({ ...k })),
  };
}

function cloneDraftState(state: DraftState): DraftState {
  const picks = coerceArray<DraftState['picks'][number]>(state.picks);
  const hostBoardOrder = coerceArray<number>(state.hostBoardOrder);
  return {
    draftId: typeof state.draftId === 'string' && state.draftId ? state.draftId : 'manual-draft',
    userSlot: typeof state.userSlot === 'number' && Number.isFinite(state.userSlot) ? state.userSlot : 0,
    picks: picks.map((p) => ({ ...p })),
    hostBoardOrder: [...hostBoardOrder],
  };
}

function cloneSimConfig(cfg: SimConfig): SimConfig {
  const seatWeights = coerceArray<number>(cfg.seatEspnWeights);
  const waiverOverrideRaw = cfg.waiverPpgOverride
    ? coerceArray<number>(cfg.waiverPpgOverride)
    : null;
  const waiverOverride =
    waiverOverrideRaw && waiverOverrideRaw.length === 6
      ? (waiverOverrideRaw as [number, number, number, number, number, number])
      : null;
  return {
    ...cfg,
    seatEspnWeights: [...seatWeights],
    waiverPpgOverride: waiverOverride,
  };
}

function syncSeatWeightsLength(cfg: SimConfig, numTeams: number): SimConfig {
  const target = Math.max(1, numTeams);
  if (cfg.seatEspnWeights.length === target) {
    return cfg;
  }
  const fillVal = cfg.seatEspnWeights[0] ?? 0.5;
  const next = Array.from({ length: target }, (_, i) => cfg.seatEspnWeights[i] ?? fillVal);
  return {
    ...cfg,
    seatEspnWeights: next,
  };
}

function resolveBundledDataUrl(relativePath: string, override?: string): string {
  if (override) {
    return override;
  }
  if (typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function') {
    return chrome.runtime.getURL(relativePath);
  }
  return `/${relativePath}`;
}

function formatCatalogAge(isoDate: string): string {
  const ts = Date.parse(isoDate);
  if (!Number.isFinite(ts)) {
    return 'bundled';
  }
  const diffMs = Math.max(0, Date.now() - ts);
  const mins = Math.floor(diffMs / 60_000);
  if (mins < 60) {
    return `${Math.max(1, mins)}m ago`;
  }
  const hours = Math.floor(mins / 60);
  if (hours < 48) {
    return `${hours}h ago`;
  }
  const days = Math.floor(hours / 24);
  return `${days}d ago`;
}

export function useDraftCockpit(options: UseDraftCockpitOptions = {}) {
  const defaultPreset = LEAGUE_PRESETS[0];

  // Core reactive state
  const platform = ref<PlatformMode>('manual');
  const engineMode = ref<CockpitEngineMode>('initializing');
  const evalLatencyMs = ref<number>(0);
  const isEvaluating = ref<boolean>(false);
  const errorBanner = ref<string | null>(null);

  const catalogs = ref<CatalogEntry[]>([]);
  const activeCatalogId = ref<string>(DEFAULT_CATALOG_ID);

  const league = ref<LeagueFormat>(cloneLeague(defaultPreset));
  const draftState = ref<DraftState>(
    createInitialDraftState('manual-draft', defaultPreset.default_user_slot)
  );
  const simConfig = ref<SimConfig>(createDefaultSimConfig(defaultPreset.num_teams));
  const evaluation = ref<SimEvaluationOutput | null>(null);

  // Live adapter state (Phase 4 Sleeper & Phase 5 ESPN)
  const sleeperStatus = ref<AdapterConnectionStatus>('disconnected');
  const sleeperDraftId = ref<string | null>(null);
  const sleeperPicksObserved = ref<number>(0);
  const espnConnected = ref<boolean>(false);
  const espnLastSyncMs = ref<number | null>(null);
  const unmatchedNotices = ref<UnmatchedPickNotice[]>([]);

  // Historical Draft Replay Playground state
  const replaySession = ref<ReplaySession | null>(null);
  const actual2026Results = ref<ActualSeasonResults | null>(null);
  const isAutoBacktesting = ref<boolean>(false);

  // Internal lifecycle state
  let pool: SimWorkerPool | null = options.pool ?? null;
  let sleeperPoller: SleeperDraftPoller | null = null;
  let unsubscribeStorage: (() => void) | null = null;
  let runtimeMessageListener: ((message: unknown) => void) | null = null;
  const dismissedUnmatchedPickNos = new Set<number>();
  let initializedKey = '';
  let evalRequestToken = 0;
  let evalDebounceTimer: ReturnType<typeof setTimeout> | null = null;
  let isDisposed = false;

  // Derived catalog state
  const activeCatalogEntry = computed<CatalogEntry | null>(() => {
    const found = catalogs.value.find((c) => c.id === activeCatalogId.value);
    return found ?? catalogs.value[0] ?? null;
  });

  const catalog = computed<Catalog | null>(() => activeCatalogEntry.value?.catalog ?? null);

  const catalogOptions = computed(() =>
    catalogs.value.map(({ id, label, source }) => ({ id, label, source }))
  );

  const catalogLabel = computed(() => activeCatalogEntry.value?.label ?? 'Baseline Catalog');
  const catalogAge = computed(() =>
    activeCatalogEntry.value ? formatCatalogAge(activeCatalogEntry.value.generatedAt) : 'bundled'
  );

  const playerById = computed<Map<number, PlayerRecord>>(() => {
    const map = new Map<number, PlayerRecord>();
    const players = catalog.value?.players ?? [];
    for (const p of players) {
      map.set(p.id, p);
    }
    return map;
  });

  // Derived draft state
  const draftedPlayerIds = computed<Set<number>>(() => {
    const ids = new Set<number>();
    for (const k of league.value.keepers) {
      if (k.player_id !== null && k.player_id !== undefined) {
        ids.add(k.player_id);
      }
    }
    for (const p of draftState.value.picks) {
      if (p.playerId !== null) {
        ids.add(p.playerId);
      }
    }
    return ids;
  });

  const availablePlayers = computed<PlayerRecord[]>(() => {
    const players = catalog.value?.players ?? [];
    const drafted = draftedPlayerIds.value;
    return players.filter((p) => !drafted.has(p.id));
  });

  const myRoster = computed<MyRosterEntry[]>(() => {
    const entries: MyRosterEntry[] = [];
    const seen = new Set<number>();
    const byId = playerById.value;
    const mySlot = draftState.value.userSlot;

    for (const k of league.value.keepers) {
      if (k.team_slot !== mySlot || k.player_id === null || k.player_id === undefined) continue;
      const player = byId.get(k.player_id);
      if (player && !seen.has(player.id)) {
        seen.add(player.id);
        entries.push({ player, round: k.round, isKeeper: true });
      }
    }

    for (const p of draftState.value.picks) {
      if (p.teamSlot !== mySlot || p.playerId === null) continue;
      const player = byId.get(p.playerId);
      if (player && !seen.has(player.id)) {
        seen.add(player.id);
        entries.push({ player, round: p.round, isKeeper: p.isKeeper });
      }
    }

    entries.sort((a, b) => a.round - b.round);
    return entries;
  });

  const recentPicks = computed<EnrichedRecentPick[]>(() => {
    const byId = playerById.value;
    const mySlot = draftState.value.userSlot;
    return [...draftState.value.picks]
      .slice(-10)
      .reverse()
      .map((p) => {
        const player = p.playerId !== null ? byId.get(p.playerId) : undefined;
        return {
          pickNo: p.pickNo,
          round: p.round,
          teamSlot: p.teamSlot,
          playerId: p.playerId,
          playerName: player?.name ?? (p.playerId !== null ? `Player #${p.playerId}` : 'Skipped'),
          posId: player?.pos_id ?? 2,
          team: player?.team ?? 'FA',
          isKeeper: p.isKeeper,
          isUser: p.teamSlot === mySlot,
        };
      });
  });

  const canUndo = computed<boolean>(() => draftState.value.picks.some((p) => !p.isKeeper));
  const totalPicks = computed<number>(() => draftState.value.picks.length);

  const actualUserPick = computed<ReplayPickEntry | null>(() => {
    if (!replaySession.value || !replaySession.value.active) {
      return null;
    }
    return getActualUserPickAtCurrentTurn(replaySession.value, draftState.value);
  });

  const backtestGrade = computed<ReplayBacktestGrade | null>(() => {
    if (!replaySession.value || !replaySession.value.active || !catalog.value) {
      return null;
    }
    return gradeReplayBacktest(
      replaySession.value,
      draftState.value,
      league.value,
      catalog.value,
      actual2026Results.value
    );
  });

  const BUNDLED_CATALOG_IDS = new Set([
    DEFAULT_CATALOG_ID,
    'bundled-consensus-2026',
    'bundled-sleeper-2026',
  ]);

  function buildCustomCatalogMap(): StoredCatalogMap {
    const map: StoredCatalogMap = {};
    for (const entry of catalogs.value) {
      if (BUNDLED_CATALOG_IDS.has(entry.id)) continue;
      map[entry.id] = entry;
    }
    return map;
  }

  function scheduleEvaluation(delayMs = 250): void {
    if (isDisposed) return;
    if (evalDebounceTimer !== null) {
      clearTimeout(evalDebounceTimer);
    }
    evalDebounceTimer = setTimeout(() => {
      evalDebounceTimer = null;
      void runEvaluation();
    }, delayMs);
  }

  async function runEvaluation(overrideConfig?: SimConfig): Promise<void> {
    if (evalDebounceTimer !== null) {
      clearTimeout(evalDebounceTimer);
      evalDebounceTimer = null;
    }
    if (isDisposed || !catalog.value) {
      return;
    }
    if (!pool) {
      pool = new SimWorkerPool();
    }

    const token = ++evalRequestToken;
    isEvaluating.value = true;

    try {
      const currentCatalog = catalog.value;
      const currentLeague = league.value;
      const nextInitKey = `${activeCatalogId.value}::${JSON.stringify(currentLeague)}`;

      if (initializedKey !== nextInitKey) {
        const summary = await pool.init(currentCatalog, currentLeague);
        if (isDisposed || token !== evalRequestToken) {
          return;
        }
        initializedKey = nextInitKey;
        engineMode.value = summary.engineMode;
      }

      const result = await pool.evaluate(draftState.value, overrideConfig ?? simConfig.value);
      if (isDisposed || token !== evalRequestToken) {
        return;
      }
      evaluation.value = result.output;
      engineMode.value = result.engineMode;
      evalLatencyMs.value = result.elapsedMs;
      errorBanner.value = null;
    } catch (err) {
      if (err instanceof StaleEvaluationError) {
        return;
      }
      if (token === evalRequestToken) {
        errorBanner.value = err instanceof Error ? err.message : String(err);
      }
    } finally {
      if (token === evalRequestToken) {
        isEvaluating.value = false;
      }
    }
  }

  function applyExternalStorageChanges(
    changes: Record<string, { oldValue?: unknown; newValue?: unknown }>
  ): void {
    let needsEval = false;

    const leagueChange = changes[STORAGE_KEYS.LEAGUE_FORMAT];
    if (leagueChange?.newValue && typeof leagueChange.newValue === 'object') {
      const incoming = leagueChange.newValue as LeagueFormat;
      if (JSON.stringify(incoming) !== JSON.stringify(league.value)) {
        league.value = cloneLeague(incoming);
        simConfig.value = syncSeatWeightsLength(simConfig.value, league.value.num_teams);
        needsEval = true;
      }
    }

    const stateChange = changes[STORAGE_KEYS.DRAFT_STATE];
    if (stateChange?.newValue && typeof stateChange.newValue === 'object') {
      const incoming = cloneDraftState(stateChange.newValue as DraftState);
      if (JSON.stringify(incoming) !== JSON.stringify(draftState.value)) {
        draftState.value = incoming;
        needsEval = true;
      }
    }

    const simChange = changes[STORAGE_KEYS.SIM_CONFIG];
    if (simChange?.newValue && typeof simChange.newValue === 'object') {
      const incoming = syncSeatWeightsLength(
        cloneSimConfig(simChange.newValue as SimConfig),
        league.value.num_teams
      );
      if (JSON.stringify(incoming) !== JSON.stringify(simConfig.value)) {
        simConfig.value = incoming;
        needsEval = true;
      }
    }

    const catalogsChange = changes[STORAGE_KEYS.CATALOGS];
    if (catalogsChange?.newValue && typeof catalogsChange.newValue === 'object') {
      const storedMap = catalogsChange.newValue as StoredCatalogMap;
      const bundled = catalogs.value.find((c) => c.id === DEFAULT_CATALOG_ID);
      const customEntries = Object.values(storedMap);
      catalogs.value = bundled ? [bundled, ...customEntries] : customEntries;
      needsEval = true;
    }

    const activeCatChange = changes[STORAGE_KEYS.ACTIVE_CATALOG_ID];
    if (typeof activeCatChange?.newValue === 'string') {
      if (activeCatChange.newValue !== activeCatalogId.value) {
        activeCatalogId.value = activeCatChange.newValue;
        needsEval = true;
      }
    }

    const espnSettingsChange = changes[STORAGE_KEYS.ESPN_SETTINGS];
    if (espnSettingsChange?.newValue && typeof espnSettingsChange.newValue === 'object') {
      void applyEspnLeagueSettings(espnSettingsChange.newValue as LeagueFormat);
    }

    const espnSnapshotChange = changes[STORAGE_KEYS.ESPN_SNAPSHOT];
    if (espnSnapshotChange?.newValue && typeof espnSnapshotChange.newValue === 'object') {
      void applyEspnSnapshot(espnSnapshotChange.newValue as EspnDraftSnapshotMessage);
    }

    if (needsEval) {
      void runEvaluation();
    }
  }

  function mergeUnmatchedNotices(incoming: UnmatchedPickNotice[]): void {
    if (incoming.length === 0) return;
    const byPickNo = new Map<number, UnmatchedPickNotice>();
    for (const existing of unmatchedNotices.value) {
      if (!dismissedUnmatchedPickNos.has(existing.pickNo)) {
        byPickNo.set(existing.pickNo, existing);
      }
    }
    for (const notice of incoming) {
      if (!dismissedUnmatchedPickNos.has(notice.pickNo)) {
        byPickNo.set(notice.pickNo, notice);
      }
    }
    unmatchedNotices.value = Array.from(byPickNo.values()).sort((a, b) => a.pickNo - b.pickNo);
  }

  function applyAdapterPickEvents(draftId: string, events: DraftPickEvent[]): boolean {
    let nextState = draftState.value;
    let changed = false;

    if (draftId && nextState.draftId !== draftId && nextState.picks.length === 0) {
      nextState = {
        ...nextState,
        draftId,
      };
      changed = true;
    }

    for (const ev of events) {
      if (ev.catalogPlayerId === null) continue;
      // If this player is already drafted, skip idempotently
      if (nextState.picks.some((p) => p.playerId === ev.catalogPlayerId)) continue;
      // If pickNo is already occupied by a different player (e.g. after mid-draft refresh),
      // append at the next sequential pickNo instead of dropping the live pick.
      let targetPickNo = ev.pickNo;
      let targetRound = ev.round;
      if (nextState.picks.some((p) => p.pickNo === targetPickNo)) {
        const maxPick = nextState.picks.reduce((m, p) => Math.max(m, p.pickNo), 0);
        targetPickNo = maxPick + 1;
        targetRound = Math.floor((targetPickNo - 1) / Math.max(1, league.value.num_teams)) + 1;
      }
      const updated = applyPickIdempotent(nextState, {
        pickNo: targetPickNo,
        round: targetRound,
        teamSlot: ev.teamSlot,
        playerId: ev.catalogPlayerId,
        isKeeper: ev.isKeeper,
      });
      if (updated !== nextState) {
        nextState = updated;
        changed = true;
      }
    }

    if (changed) {
      draftState.value = nextState;
    }
    return changed;
  }

  async function applyEspnLeagueSettings(
    incoming: LeagueFormat,
    incomingUserSlot?: number | null
  ): Promise<void> {
    if (isDisposed || !incoming || typeof incoming !== 'object') {
      return;
    }
    espnConnected.value = true;
    espnLastSyncMs.value = Date.now();
    platform.value = 'espn';

    const targetSlot =
      typeof incomingUserSlot === 'number' &&
      Number.isFinite(incomingUserSlot) &&
      incomingUserSlot >= 0
        ? incomingUserSlot
        : draftState.value.userSlot;

    const leagueSame = JSON.stringify(incoming) === JSON.stringify(league.value);
    const slotSame = targetSlot === draftState.value.userSlot;
    if (leagueSame && slotSame) {
      return;
    }

    if (!leagueSame) {
      league.value = cloneLeague(incoming);
      simConfig.value = syncSeatWeightsLength(simConfig.value, league.value.num_teams);
      initializedKey = '';
    }
    draftState.value = reduceSetUserSlot(
      draftState.value,
      targetSlot,
      league.value.num_teams
    );

    try {
      await Promise.all([
        saveLeagueFormat(league.value),
        saveSimConfig(simConfig.value),
        saveDraftState(draftState.value),
      ]);
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }

    await runEvaluation();
  }

  async function applyEspnSnapshot(snapshot: EspnDraftSnapshotMessage): Promise<void> {
    if (isDisposed || !catalog.value || !snapshot || snapshot.type !== 'ESPN_DRAFT_SNAPSHOT') {
      return;
    }

    espnConnected.value = true;
    espnLastSyncMs.value = snapshot.timestampMs || Date.now();
    platform.value = 'espn';

    let changed = false;

    // When switching to a new live ESPN draft room, exit any Replay session and clear old picks
    if (snapshot.draftId && draftState.value.draftId !== snapshot.draftId) {
      replaySession.value = null;
      unmatchedNotices.value = [];
      draftState.value = {
        ...draftState.value,
        draftId: snapshot.draftId,
        picks: [],
      };
      changed = true;
    }

    // Sync userSlot automatically from ESPN URL teamId + pickOrder
    if (
      typeof snapshot.userSlot === 'number' &&
      Number.isFinite(snapshot.userSlot) &&
      snapshot.userSlot >= 0 &&
      snapshot.userSlot < league.value.num_teams &&
      snapshot.userSlot !== draftState.value.userSlot
    ) {
      draftState.value = reduceSetUserSlot(
        draftState.value,
        snapshot.userSlot,
        league.value.num_teams
      );
      changed = true;
    }

    const { events, unmatched } = normalizeEspnDomPicks(
      snapshot.draftId,
      snapshot.rawPicks ?? [],
      catalog.value,
      league.value.num_teams
    );

    if (applyAdapterPickEvents(snapshot.draftId, events)) {
      changed = true;
    }

    // Clear any previously unmatched notice whose pickNo is now resolved
    if (events.length > 0 && unmatchedNotices.value.length > 0) {
      const matchedPickNos = new Set(events.map((e) => e.pickNo));
      unmatchedNotices.value = unmatchedNotices.value.filter(
        (n) => !(n.draftId === snapshot.draftId && matchedPickNos.has(n.pickNo))
      );
    }

    const mappedOrder = mapHostBoardOrder(snapshot.rawQueue ?? [], catalog.value);
    if (
      mappedOrder.length > 0 &&
      JSON.stringify(mappedOrder) !== JSON.stringify(draftState.value.hostBoardOrder)
    ) {
      draftState.value = setHostBoardOrder(draftState.value, mappedOrder);
      changed = true;
    }

    if (unmatched.length > 0) {
      const notices: UnmatchedPickNotice[] = unmatched.map((u) => ({
        draftId: snapshot.draftId,
        pickNo: u.pickNo,
        round: u.round,
        teamSlot: u.teamSlot,
        rawPlayerName: u.rawPlayerName,
        rawPos: u.rawPos,
        rawTeam: u.rawTeam,
        externalId: u.espnPlayerId,
        source: 'espn-dom',
        suggestedPlayerIds: [],
        reason: 'ESPN pick did not match any catalog player',
        timestampMs: snapshot.timestampMs || Date.now(),
      }));
      mergeUnmatchedNotices(notices);
    }

    if (changed) {
      try {
        await saveDraftState(draftState.value);
      } catch (err) {
        errorBanner.value = err instanceof Error ? err.message : String(err);
      }
      // Debounce WASM evaluation during rapid mock auto-draft bursts so workers never backlog
      scheduleEvaluation(250);
    }
  }

  async function init(): Promise<void> {
    isDisposed = false;
    engineMode.value = 'initializing';
    errorBanner.value = null;

    if (!pool) {
      pool = new SimWorkerPool();
    }

    // 1. Load bundled preseason catalogs (Consensus 2026, Sleeper 2026 Raw, Footballguys 2026)
    try {
      const url = resolveBundledDataUrl('data/default-catalog.json', options.defaultCatalogUrl);
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Failed to fetch bundled catalog (${response.status} ${response.statusText})`);
      }
      const bundledCatalog = (await response.json()) as Catalog;
      const bundledEntries: CatalogEntry[] = [
        {
          id: DEFAULT_CATALOG_ID,
          label: `Footballguys ${bundledCatalog.season}`,
          source: bundledCatalog.source,
          generatedAt: bundledCatalog.generated_at,
          catalog: bundledCatalog,
        },
      ];

      const extraBundled: Array<{ id: string; label: string; file: string }> = [
        { id: 'bundled-consensus-2026', label: 'Consensus 2026 (FBG + Sleeper)', file: 'data/consensus-2026-catalog.json' },
        { id: 'bundled-sleeper-2026', label: 'Sleeper 2026 (Raw Stats)', file: 'data/sleeper-2026-catalog.json' },
      ];
      await Promise.all(
        extraBundled.map(async (item) => {
          try {
            const resp = await fetch(resolveBundledDataUrl(item.file));
            if (!resp.ok) return;
            const parsed = (await resp.json()) as Catalog;
            bundledEntries.push({
              id: item.id,
              label: item.label,
              source: parsed.source,
              generatedAt: parsed.generated_at,
              catalog: parsed,
            });
          } catch {
            // Optional secondary preset
          }
        })
      );

      // 2. Restore persisted catalogs & active catalog ID
      const [storedCatalogs, storedActiveId, storedLeague, storedDraft, storedSim] =
        await Promise.all([
          loadStoredCatalogs(),
          loadActiveCatalogId(),
          loadLeagueFormat(),
          loadDraftState(),
          loadSimConfig(),
        ]);

      const customEntries: StoredCatalogEntry[] = storedCatalogs
        ? Object.values(storedCatalogs).filter((c) => !BUNDLED_CATALOG_IDS.has(c.id))
        : [];
      catalogs.value = [...bundledEntries, ...customEntries];

      if (storedActiveId && catalogs.value.some((c) => c.id === storedActiveId)) {
        activeCatalogId.value = storedActiveId;
      } else {
        activeCatalogId.value = DEFAULT_CATALOG_ID;
      }

      if (storedLeague) {
        league.value = cloneLeague(storedLeague);
      }

      if (storedDraft) {
        draftState.value = cloneDraftState(storedDraft);
        if (!Array.isArray(storedDraft.picks) || !Array.isArray(storedDraft.hostBoardOrder)) {
          void saveDraftState(draftState.value);
        }
      } else {
        draftState.value = createInitialDraftState(
          'manual-draft',
          league.value.default_user_slot
        );
      }

      // 2b. Auto-load baked-in 2026 ESPN Preseason PPR Top 300 as default hostBoardOrder
      //     (also refresh if stored hostBoardOrder contains any player ID not present in the active catalog)
      const catalogPlayerIds = catalog.value
        ? new Set(catalog.value.players.map((p) => p.id))
        : null;
      const hasInvalidHostIds =
        catalogPlayerIds !== null &&
        draftState.value.hostBoardOrder.some((id) => !catalogPlayerIds.has(id));
      if ((draftState.value.hostBoardOrder.length === 0 || hasInvalidHostIds) && catalog.value) {
        try {
          const espnUrl = resolveBundledDataUrl('data/espn-2026-ppr-rankings.json');
          const espnResp = await fetch(espnUrl);
          if (espnResp.ok) {
            const espnPayload = (await espnResp.json()) as {
              rankings?: Array<{ name: string }>;
            };
            const list = espnPayload.rankings ?? [];
            if (list.length > 0) {
              const order = parseEspnHostRankings(JSON.stringify(list), catalog.value);
              if (order.length > 0) {
                draftState.value = setHostBoardOrder(draftState.value, order);
                void saveDraftState(draftState.value);
              }
            }
          }
        } catch {
          // Non-fatal in unit test environments where fetch may only mock default-catalog.json
        }
      }

      if (storedSim) {
        simConfig.value = syncSeatWeightsLength(cloneSimConfig(storedSim), league.value.num_teams);
        if (!Array.isArray(storedSim.seatEspnWeights)) {
          void saveSimConfig(simConfig.value);
        }
      } else {
        simConfig.value = createDefaultSimConfig(league.value.num_teams);
      }

      if (league.value.platform === 'espn' || league.value.platform === 'sleeper') {
        platform.value = league.value.platform;
      } else {
        platform.value = 'manual';
      }

      // 2c. Auto-load actual 2026 NFL PPR results (Weeks 1-15) for real-results backtest grading
      if (!actual2026Results.value) {
        try {
          const actualResp = await fetch(resolveBundledDataUrl('data/actual-2026-ppr-results.json'));
          if (actualResp.ok) {
            actual2026Results.value = (await actualResp.json()) as ActualSeasonResults;
          }
        } catch {
          // Non-fatal in test environments
        }
      }

      // 3. Subscribe to cross-context chrome.storage.onChanged / localStorage events
      if (unsubscribeStorage) {
        unsubscribeStorage();
      }
      unsubscribeStorage = subscribeLocalChanges(applyExternalStorageChanges);

      // 3b. Listen for direct ESPN runtime messages BEFORE requesting a snapshot (prevents race)
      if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
        if (runtimeMessageListener) {
          chrome.runtime.onMessage.removeListener(runtimeMessageListener);
        }
        runtimeMessageListener = (message: unknown) => {
          if (!message || typeof message !== 'object') return;
          const msg = message as Record<string, unknown>;
          if (msg.type === 'ESPN_DRAFT_SNAPSHOT') {
            void applyEspnSnapshot(msg as unknown as EspnDraftSnapshotMessage);
          } else if (msg.type === 'ESPN_LEAGUE_SETTINGS') {
            const settingsMsg = msg as unknown as EspnLeagueSettingsMessage;
            if (settingsMsg.league) {
              void applyEspnLeagueSettings(settingsMsg.league, settingsMsg.userSlot);
            }
          }
        };
        chrome.runtime.onMessage.addListener(runtimeMessageListener);
      }

      // 3c. Auto-connect to active Sleeper or ESPN draft tab immediately on Side Panel open
      if (typeof chrome !== 'undefined' && chrome.tabs?.query) {
        try {
          const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
          const activeTab = tabs[0];
          const activeUrl = activeTab?.url ?? '';
          const detectedSleeperId = activeUrl ? parseSleeperDraftId(activeUrl) : null;
          if (detectedSleeperId && sleeperDraftId.value !== detectedSleeperId) {
            void connectSleeper(detectedSleeperId).catch(() => {});
          } else if (activeUrl.includes('fantasy.espn.com') && typeof activeTab?.id === 'number') {
            try {
              const urlObj = new URL(activeUrl);
              const teamIdParam = Number(urlObj.searchParams.get('teamId'));
              if (Number.isFinite(teamIdParam) && teamIdParam >= 1 && teamIdParam <= league.value.num_teams) {
                draftState.value = reduceSetUserSlot(draftState.value, teamIdParam - 1, league.value.num_teams);
              }
            } catch {
              // ignore URL parse error
            }
            void chrome.tabs.sendMessage(activeTab.id, { type: 'REQUEST_ESPN_SNAPSHOT' }).catch(() => {});
          }
        } catch {
          // Non-fatal if tab URL is restricted
        }
      }

      // 4. Trigger initial WASM/worker pool evaluation
      await runEvaluation();
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
      engineMode.value = 'ts-fallback';
    }
  }

  async function selectCatalog(id: string): Promise<void> {
    if (!catalogs.value.some((c) => c.id === id)) {
      return;
    }
    activeCatalogId.value = id;
    initializedKey = '';
    try {
      await saveActiveCatalogId(id);
      // Re-map ESPN 2026 host rankings onto the newly selected catalog's player IDs
      if (catalog.value) {
        const espnResp = await fetch(resolveBundledDataUrl('data/espn-2026-ppr-rankings.json'));
        if (espnResp.ok) {
          const order = parseEspnHostRankings(await espnResp.text(), catalog.value);
          if (order.length > 0) {
            draftState.value = setHostBoardOrder(draftState.value, order);
            await saveDraftState(draftState.value);
          }
        }
      }
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }
    await runEvaluation();
  }

  async function importCatalogFile(filename: string, rawText: string): Promise<CatalogEntry> {
    const parsed = parseCatalogImport(filename, rawText);
    const id = `custom-${Date.now()}`;
    const cleanLabel = filename.replace(/\.(json|csv)$/i, '').slice(0, 36) || 'Custom Projections';
    const entry: CatalogEntry = {
      id,
      label: cleanLabel,
      source: parsed.source,
      generatedAt: parsed.generated_at,
      catalog: parsed,
    };

    catalogs.value = [...catalogs.value, entry];
    activeCatalogId.value = id;
    initializedKey = '';
    errorBanner.value = null;

    try {
      await saveStoredCatalogs(buildCustomCatalogMap());
      await saveActiveCatalogId(id);
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }

    await runEvaluation();
    return entry;
  }

  async function updateLeague(nextLeague: LeagueFormat): Promise<void> {
    league.value = cloneLeague(nextLeague);
    simConfig.value = syncSeatWeightsLength(simConfig.value, league.value.num_teams);
    draftState.value = reduceSetUserSlot(
      draftState.value,
      draftState.value.userSlot,
      league.value.num_teams
    );
    initializedKey = '';

    try {
      await Promise.all([
        saveLeagueFormat(league.value),
        saveSimConfig(simConfig.value),
        saveDraftState(draftState.value),
      ]);
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }

    await runEvaluation();
  }

  async function applyPreset(leagueId: string): Promise<void> {
    const preset = LEAGUE_PRESETS.find((p) => p.league_id === leagueId);
    if (!preset) {
      return;
    }
    const nextLeague = cloneLeague(preset);
    league.value = nextLeague;
    draftState.value = createInitialDraftState(
      `draft-${preset.league_id}`,
      preset.default_user_slot
    );
    simConfig.value = syncSeatWeightsLength(simConfig.value, nextLeague.num_teams);
    platform.value =
      nextLeague.platform === 'espn' || nextLeague.platform === 'sleeper'
        ? nextLeague.platform
        : 'manual';
    initializedKey = '';

    try {
      await Promise.all([
        saveLeagueFormat(league.value),
        saveDraftState(draftState.value),
        saveSimConfig(simConfig.value),
      ]);
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }

    await runEvaluation();
  }

  async function updateSimConfig(cfg: SimConfig): Promise<void> {
    simConfig.value = syncSeatWeightsLength(cloneSimConfig(cfg), league.value.num_teams);
    try {
      await saveSimConfig(simConfig.value);
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }
    await runEvaluation();
  }

  async function setUserSlot(slot: number): Promise<void> {
    const next = reduceSetUserSlot(draftState.value, slot, league.value.num_teams);
    if (next === draftState.value) {
      return;
    }
    draftState.value = next;
    try {
      await saveDraftState(draftState.value);
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }
    await runEvaluation();
  }

  async function markDrafted(playerId: number, byMe: boolean): Promise<void> {
    const next = markPlayerDrafted(draftState.value, league.value, playerId, byMe);
    if (next === draftState.value) {
      return;
    }
    draftState.value = next;

    // Advance active Replay session cursor seamlessly when the user drafts on their turn
    if (byMe && replaySession.value && replaySession.value.active) {
      const recordedPickNos = new Set<number>(next.picks.map((p) => p.pickNo));
      let idx = Math.max(
        0,
        Math.min(replaySession.value.cursorIndex, replaySession.value.entries.length)
      );
      while (
        idx < replaySession.value.entries.length &&
        recordedPickNos.has(replaySession.value.entries[idx].pickNo)
      ) {
        idx += 1;
      }
      if (idx !== replaySession.value.cursorIndex) {
        replaySession.value = {
          ...replaySession.value,
          cursorIndex: idx,
        };
      }
    }

    try {
      await saveDraftState(draftState.value);
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }
    await runEvaluation();
  }

  // ---------------------------------------------------------------------------
  // Live Sleeper Adapter Actions (Phase 4)
  // ---------------------------------------------------------------------------

  async function connectSleeper(draftIdOrUrl: string): Promise<void> {
    if (!catalog.value) {
      errorBanner.value = 'Catalog not loaded yet.';
      return;
    }
    if (!sleeperPoller) {
      sleeperPoller = new SleeperDraftPoller();
    }
    errorBanner.value = null;

    await sleeperPoller.connect(draftIdOrUrl, catalog.value, {
      onStateChange: (state) => {
        sleeperStatus.value = state.status;
        sleeperDraftId.value = state.draftId;
        sleeperPicksObserved.value = state.picksObserved;
      },
      onLeagueFormat: (importedLeague, draftMeta) => {
        platform.value = 'sleeper';
        league.value = cloneLeague(importedLeague);
        simConfig.value = syncSeatWeightsLength(simConfig.value, league.value.num_teams);
        draftState.value = {
          ...reduceSetUserSlot(draftState.value, draftState.value.userSlot, league.value.num_teams),
          draftId: `sleeper-${draftMeta.draft_id}`,
        };
        initializedKey = '';
        void Promise.all([
          saveLeagueFormat(league.value),
          saveSimConfig(simConfig.value),
          saveDraftState(draftState.value),
        ]).catch((err) => {
          errorBanner.value = err instanceof Error ? err.message : String(err);
        });
        void runEvaluation();
      },
      onPicks: (events, unmatched) => {
        const draftId = sleeperDraftId.value ? `sleeper-${sleeperDraftId.value}` : draftState.value.draftId;
        const changed = applyAdapterPickEvents(draftId, events);
        if (unmatched.length > 0) {
          mergeUnmatchedNotices(unmatched);
        }
        if (changed) {
          void saveDraftState(draftState.value).catch((err) => {
            errorBanner.value = err instanceof Error ? err.message : String(err);
          });
          void runEvaluation();
        }
      },
      onError: (err) => {
        errorBanner.value = err.message;
      },
    });
  }

  function disconnectSleeper(): void {
    if (sleeperPoller) {
      sleeperPoller.stop();
    }
    sleeperStatus.value = 'disconnected';
    sleeperDraftId.value = null;
    sleeperPicksObserved.value = 0;
    if (platform.value === 'sleeper') {
      platform.value = 'manual';
    }
  }

  function dismissUnmatched(pickNo: number): void {
    dismissedUnmatchedPickNos.add(pickNo);
    unmatchedNotices.value = unmatchedNotices.value.filter((n) => n.pickNo !== pickNo);
  }

  // ---------------------------------------------------------------------------
  // Historical Draft Replay Playground Actions
  // ---------------------------------------------------------------------------

  async function loadReplayRecap(rawText: string, label: string): Promise<void> {
    if (!catalog.value) {
      errorBanner.value = 'Catalog not loaded yet.';
      return;
    }
    const entries = parseDraftRecap(rawText, catalog.value, league.value.num_teams);
    if (entries.length === 0) {
      errorBanner.value = 'Could not parse any draft picks from the provided recap.';
      return;
    }

    const mode: ReplayMode = 'counterfactual';
    replaySession.value = createReplaySession(entries, label, mode);
    errorBanner.value = null;

    // Reset picks while preserving any imported ESPN hostBoardOrder
    const preservedHostOrder = [...draftState.value.hostBoardOrder];
    draftState.value = {
      ...resetDraft(draftState.value),
      hostBoardOrder: preservedHostOrder,
    };

    try {
      await saveDraftState(draftState.value);
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }
    await runEvaluation();
  }

  async function loadEspnHostRankings(rawText: string): Promise<void> {
    if (!catalog.value) {
      errorBanner.value = 'Catalog not loaded yet.';
      return;
    }
    const order = parseEspnHostRankings(rawText, catalog.value);
    draftState.value = setHostBoardOrder(draftState.value, order);
    errorBanner.value = null;

    try {
      await saveDraftState(draftState.value);
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }
    await runEvaluation();
  }

  function setReplayMode(mode: ReplayMode): void {
    if (!replaySession.value) return;
    replaySession.value = {
      ...replaySession.value,
      mode,
    };
  }

  async function stepReplayOne(): Promise<void> {
    if (!replaySession.value || !replaySession.value.active || !catalog.value) {
      return;
    }
    const res = stepReplayOnePick(
      replaySession.value,
      draftState.value,
      league.value,
      catalog.value
    );
    replaySession.value = res.session;
    draftState.value = res.draftState;

    try {
      await saveDraftState(draftState.value);
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }
    await runEvaluation();
  }

  async function jumpReplayToUser(): Promise<void> {
    if (!replaySession.value || !replaySession.value.active || !catalog.value) {
      return;
    }
    const res = jumpReplayToUserTurn(
      replaySession.value,
      draftState.value,
      league.value,
      catalog.value
    );
    replaySession.value = res.session;
    draftState.value = res.draftState;

    try {
      await saveDraftState(draftState.value);
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }
    await runEvaluation();
  }

  async function takeActualReplayPick(): Promise<void> {
    if (!replaySession.value || !actualUserPick.value) {
      return;
    }
    await stepReplayOne();
  }

  function clearReplay(): void {
    isAutoBacktesting.value = false;
    replaySession.value = null;
  }

  async function setReplaySeat(slot: number): Promise<void> {
    const clamped = Math.max(0, Math.min(league.value.num_teams - 1, Math.floor(slot)));
    draftState.value = {
      ...draftState.value,
      userSlot: clamped,
      picks: [],
    };
    if (replaySession.value) {
      replaySession.value = {
        ...replaySession.value,
        cursorIndex: 0,
        substitutions: [],
      };
    }
    try {
      await saveDraftState(draftState.value);
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }
    await runEvaluation();
  }

  async function autoSimFullBacktest(r1OverridePlayerId?: number | null): Promise<void> {
    if (!replaySession.value || !replaySession.value.active || !catalog.value || isAutoBacktesting.value) {
      return;
    }
    isAutoBacktesting.value = true;
    errorBanner.value = null;

    try {
      // Switch to counterfactual mode with a fresh seed so each Fast Sim has realistic opponent variance
      const currentSession = replaySession.value;
      const isRestart = currentSession.cursorIndex >= currentSession.entries.length;
      if (isRestart) {
        draftState.value = {
          ...draftState.value,
          picks: [],
        };
      }
      replaySession.value = {
        ...currentSession,
        mode: 'counterfactual',
        seed: Date.now(),
        cursorIndex: isRestart ? 0 : currentSession.cursorIndex,
        substitutions: isRestart ? [] : currentSession.substitutions,
      };

      const maxSteps = currentSession.entries.length + 5;
      for (let iter = 0; iter < maxSteps; iter++) {
        if (isDisposed || !replaySession.value || !replaySession.value.active || !catalog.value) {
          break;
        }
        if (replaySession.value.cursorIndex >= replaySession.value.entries.length) {
          break;
        }

        const jumped = jumpReplayToUserTurn(
          replaySession.value,
          draftState.value,
          league.value,
          catalog.value
        );
        replaySession.value = jumped.session;
        draftState.value = jumped.draftState;

        if (!jumped.reachedUserTurn) {
          break;
        }

        const entry = replaySession.value.entries[replaySession.value.cursorIndex];
        if (!entry) break;

        if (entry.isKeeper) {
          // Keepers are locked in their declared round
          const step = stepReplayOnePick(
            replaySession.value,
            draftState.value,
            league.value,
            catalog.value
          );
          replaySession.value = step.session;
          draftState.value = step.draftState;
          continue;
        }

        // Honor optional user-selected Round 1 pick override if still available
        if (
          entry.round === 1 &&
          r1OverridePlayerId !== undefined &&
          r1OverridePlayerId !== null &&
          !draftedPlayerIds.value.has(r1OverridePlayerId)
        ) {
          draftState.value = applyPickIdempotent(draftState.value, {
            pickNo: entry.pickNo,
            round: entry.round,
            teamSlot: draftState.value.userSlot,
            playerId: r1OverridePlayerId,
            isKeeper: false,
          });
          replaySession.value = {
            ...replaySession.value,
            cursorIndex: replaySession.value.cursorIndex + 1,
          };
          continue;
        }

        // Fast backtest config (64 CRN rollouts x 1 season draw -> ~60-80ms per turn, ~1.5s full draft)
        const fastConfig: SimConfig = {
          ...simConfig.value,
          numRollouts: Math.min(simConfig.value.numRollouts, 64),
          seasonDrawsPerRollout: 1,
        };
        await runEvaluation(fastConfig);
        const topRec = evaluation.value?.recommendations?.[0];
        if (topRec && topRec.playerId < catalog.value.players.length) {
          draftState.value = applyPickIdempotent(draftState.value, {
            pickNo: entry.pickNo,
            round: entry.round,
            teamSlot: draftState.value.userSlot,
            playerId: topRec.playerId,
            isKeeper: false,
          });
          replaySession.value = {
            ...replaySession.value,
            cursorIndex: replaySession.value.cursorIndex + 1,
          };
        } else {
          const step = stepReplayOnePick(
            replaySession.value,
            draftState.value,
            league.value,
            catalog.value
          );
          replaySession.value = step.session;
          draftState.value = step.draftState;
        }
      }

      await saveDraftState(draftState.value);
      await runEvaluation();
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    } finally {
      isAutoBacktesting.value = false;
    }
  }

  async function loadBundledProAmDraft(): Promise<void> {
    if (!catalog.value) {
      errorBanner.value = 'Catalog not loaded yet.';
      return;
    }
    try {
      const proAmUrl = resolveBundledDataUrl('data/pro-am-2026-draft.json');
      const resp = await fetch(proAmUrl);
      if (!resp.ok) {
        throw new Error(`Failed to load Pro-Am 2026 draft (${resp.status})`);
      }
      const data = (await resp.json()) as {
        leagueName: string;
        numTeams: number;
        userSlot: number;
        picks: Array<{
          pickNo: number;
          round: number;
          teamSlot: number;
          playerName: string;
          isKeeper: boolean;
        }>;
      };

      const entries = parseDraftRecap(JSON.stringify(data.picks), catalog.value, data.numTeams);
      const keeperEntries = entries
        .filter((e) => e.isKeeper)
        .map((e) => ({
          team_slot: e.teamSlot,
          round: e.round,
          player_id: e.playerId,
          player_name: e.playerName,
        }));

      const basePpr = LEAGUE_PRESETS[0];
      const proAmLeague: LeagueFormat = cloneLeague({
        ...basePpr,
        league_id: 'pro-am-2026',
        name: data.leagueName || 'Pro-Am Fantasy 2026',
        platform: 'espn',
        num_teams: data.numTeams || 12,
        default_user_slot: data.userSlot ?? 1,
        keepers: keeperEntries,
      });

      league.value = proAmLeague;
      simConfig.value = syncSeatWeightsLength(simConfig.value, proAmLeague.num_teams);
      initializedKey = '';

      // Always re-parse bundled ESPN 2026 rankings against the active catalog so hostBoardOrder IDs
      // are never stale after a catalog update or chrome.storage.local restore.
      let hostOrder: number[] = [];
      try {
        const espnResp = await fetch(resolveBundledDataUrl('data/espn-2026-ppr-rankings.json'));
        if (espnResp.ok) {
          const espnPayload = (await espnResp.json()) as { rankings?: Array<{ name: string }> };
          const list = espnPayload.rankings ?? [];
          if (list.length > 0) {
            hostOrder = parseEspnHostRankings(JSON.stringify(list), catalog.value);
          }
        }
      } catch {
        // Non-fatal fallback if bundled rankings are unavailable
      }
      if (hostOrder.length === 0) {
        hostOrder = draftState.value.hostBoardOrder;
      }

      draftState.value = {
        draftId: 'pro-am-2026',
        userSlot: data.userSlot ?? 1,
        picks: [],
        hostBoardOrder: [...hostOrder],
      };

      replaySession.value = createReplaySession(entries, 'Pro-Am 2026 (Greg FC · Slot 2)', 'counterfactual');
      platform.value = 'manual';
      errorBanner.value = null;

      await Promise.all([
        saveLeagueFormat(league.value),
        saveSimConfig(simConfig.value),
        saveDraftState(draftState.value),
      ]);
      await runEvaluation();
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }
  }

  async function undoLast(): Promise<void> {
    const next = undoLastPick(draftState.value);
    if (next === draftState.value) {
      return;
    }
    draftState.value = next;
    try {
      await saveDraftState(draftState.value);
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }
    await runEvaluation();
  }

  async function resetAll(): Promise<void> {
    draftState.value = resetDraft(draftState.value);
    try {
      await saveDraftState(draftState.value);
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }
    await runEvaluation();
  }

  function dispose(): void {
    isDisposed = true;
    evalRequestToken++;
    if (sleeperPoller) {
      sleeperPoller.stop();
      sleeperPoller = null;
    }
    if (unsubscribeStorage) {
      unsubscribeStorage();
      unsubscribeStorage = null;
    }
    if (
      runtimeMessageListener &&
      typeof chrome !== 'undefined' &&
      chrome.runtime?.onMessage
    ) {
      chrome.runtime.onMessage.removeListener(runtimeMessageListener);
      runtimeMessageListener = null;
    }
    if (pool) {
      pool.dispose();
      pool = null;
    }
  }

  return {
    // State
    platform,
    engineMode,
    evalLatencyMs,
    isEvaluating,
    errorBanner,
    catalogs,
    activeCatalogId,
    catalog,
    catalogOptions,
    catalogLabel,
    catalogAge,
    league,
    presets: LEAGUE_PRESETS,
    draftState,
    simConfig,
    evaluation,

    // Live adapters & replay state
    sleeperStatus,
    sleeperDraftId,
    sleeperPicksObserved,
    espnConnected,
    espnLastSyncMs,
    unmatchedNotices,
    replaySession,
    actualUserPick,
    backtestGrade,
    isAutoBacktesting,

    // Computed
    draftedPlayerIds,
    availablePlayers,
    myRoster,
    recentPicks,
    canUndo,
    totalPicks,

    // Actions
    init,
    selectCatalog,
    importCatalogFile,
    updateLeague,
    applyPreset,
    updateSimConfig,
    setUserSlot,
    markDrafted,
    undoLast,
    resetAll,
    connectSleeper,
    disconnectSleeper,
    dismissUnmatched,
    loadReplayRecap,
    loadBundledProAmDraft,
    loadEspnHostRankings,
    setReplayMode,
    stepReplayOne,
    jumpReplayToUser,
    takeActualReplayPick,
    setReplaySeat,
    autoSimFullBacktest,
    clearReplay,
    dispose,
  };
}
