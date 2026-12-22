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
  createDefaultSimConfig,
  createInitialDraftState,
  markPlayerDrafted,
  parseCatalogImport,
  resetDraft,
  setUserSlot as reduceSetUserSlot,
  undoLastPick,
} from '../shared/reducer';
import {
  STORAGE_KEYS,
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
  return {
    ...league,
    week_weights: [...league.week_weights],
    roster_slots: { ...league.roster_slots },
    scoring: { ...league.scoring },
    keepers: league.keepers.map((k) => ({ ...k })),
  };
}

function cloneSimConfig(cfg: SimConfig): SimConfig {
  return {
    ...cfg,
    seatEspnWeights: [...cfg.seatEspnWeights],
    waiverPpgOverride: cfg.waiverPpgOverride ? [...cfg.waiverPpgOverride] : null,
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

function resolveDefaultCatalogUrl(override?: string): string {
  if (override) {
    return override;
  }
  if (typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function') {
    return chrome.runtime.getURL('data/default-catalog.json');
  }
  return '/data/default-catalog.json';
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

  // Internal lifecycle state
  let pool: SimWorkerPool | null = options.pool ?? null;
  let unsubscribeStorage: (() => void) | null = null;
  let initializedKey = '';
  let evalRequestToken = 0;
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

  function buildCustomCatalogMap(): StoredCatalogMap {
    const map: StoredCatalogMap = {};
    for (const entry of catalogs.value) {
      if (entry.id === DEFAULT_CATALOG_ID) continue;
      map[entry.id] = entry;
    }
    return map;
  }

  async function runEvaluation(): Promise<void> {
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

      const result = await pool.evaluate(draftState.value, simConfig.value);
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
      const incoming = stateChange.newValue as DraftState;
      if (JSON.stringify(incoming) !== JSON.stringify(draftState.value)) {
        draftState.value = incoming;
        needsEval = true;
      }
    }

    const simChange = changes[STORAGE_KEYS.SIM_CONFIG];
    if (simChange?.newValue && typeof simChange.newValue === 'object') {
      const incoming = simChange.newValue as SimConfig;
      if (JSON.stringify(incoming) !== JSON.stringify(simConfig.value)) {
        simConfig.value = cloneSimConfig(incoming);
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

    if (needsEval) {
      void runEvaluation();
    }
  }

  async function init(): Promise<void> {
    isDisposed = false;
    engineMode.value = 'initializing';
    errorBanner.value = null;

    if (!pool) {
      pool = new SimWorkerPool();
    }

    // 1. Load bundled default catalog
    try {
      const url = resolveDefaultCatalogUrl(options.defaultCatalogUrl);
      const response = await fetch(url);
      if (!response.ok) {
        throw new Error(`Failed to fetch bundled catalog (${response.status} ${response.statusText})`);
      }
      const bundledCatalog = (await response.json()) as Catalog;
      const bundledEntry: CatalogEntry = {
        id: DEFAULT_CATALOG_ID,
        label: `Baseline (${bundledCatalog.season})`,
        source: bundledCatalog.source,
        generatedAt: bundledCatalog.generated_at,
        catalog: bundledCatalog,
      };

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
        ? Object.values(storedCatalogs)
        : [];
      catalogs.value = [bundledEntry, ...customEntries];

      if (storedActiveId && catalogs.value.some((c) => c.id === storedActiveId)) {
        activeCatalogId.value = storedActiveId;
      } else {
        activeCatalogId.value = DEFAULT_CATALOG_ID;
      }

      if (storedLeague) {
        league.value = cloneLeague(storedLeague);
      }

      if (storedDraft) {
        draftState.value = storedDraft;
      } else {
        draftState.value = createInitialDraftState(
          'manual-draft',
          league.value.default_user_slot
        );
      }

      if (storedSim) {
        simConfig.value = syncSeatWeightsLength(cloneSimConfig(storedSim), league.value.num_teams);
      } else {
        simConfig.value = createDefaultSimConfig(league.value.num_teams);
      }

      if (league.value.platform === 'espn' || league.value.platform === 'sleeper') {
        platform.value = league.value.platform;
      } else {
        platform.value = 'manual';
      }

      // 3. Subscribe to cross-context chrome.storage.onChanged / localStorage events
      if (unsubscribeStorage) {
        unsubscribeStorage();
      }
      unsubscribeStorage = subscribeLocalChanges(applyExternalStorageChanges);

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
    try {
      await saveDraftState(draftState.value);
    } catch (err) {
      errorBanner.value = err instanceof Error ? err.message : String(err);
    }
    await runEvaluation();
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
    if (unsubscribeStorage) {
      unsubscribeStorage();
      unsubscribeStorage = null;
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
    dispose,
  };
}
