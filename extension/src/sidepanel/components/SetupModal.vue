<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import type {
  HandcuffMode,
  KeeperDeclaration,
  LeagueFormat,
  PlayerRecord,
  RosterSlots,
  SimConfig,
} from '../../shared/generated';
import type { AdapterConnectionStatus } from '../../adapters/types';

export interface CatalogOption {
  id: string;
  label: string;
  source: string;
}

type SetupTab = 'projections' | 'league' | 'engine';
type RoomSharpnessPreset = 'espn' | 'mixed' | 'sharp';

const props = withDefaults(
  defineProps<{
    open?: boolean;
    league?: LeagueFormat;
    presets?: LeagueFormat[];
    userSlot?: number;
    simConfig?: SimConfig;
    catalogPlayers?: PlayerRecord[];
    catalogOptions?: CatalogOption[];
    activeCatalogId?: string;
    sleeperStatus?: AdapterConnectionStatus;
    sleeperDraftId?: string | null;
    sleeperPicksObserved?: number;
    espnConnected?: boolean;
  }>(),
  {
    open: false,
    league: () => ({
      schema_version: 1,
      league_id: 'default-12tm-ppr',
      name: '12-Team PPR',
      platform: 'manual',
      num_teams: 12,
      draft_type: 'snake',
      third_round_reversal: false,
      default_user_slot: 0,
      num_weeks: 17,
      week_weights: [1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1.25, 1.35, 1.5],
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
      scoring: {
        pass_yd_pts: 0.04,
        pass_td_pts: 4,
        int_pts: -2,
        rush_yd_pts: 0.1,
        rush_td_pts: 6,
        rec_pts: 1,
        rec_yd_pts: 0.1,
        rec_td_pts: 6,
        rec_rb_bonus: 0,
        rec_wr_bonus: 0,
        rec_te_bonus: 0,
        fumble_lost_pts: -2,
        two_pt_conv_pts: 2,
        fg_0_39_pts: 3,
        fg_40_49_pts: 4,
        fg_50_plus_pts: 5,
        xp_made_pts: 1,
        dst_multiplier: 1,
      },
      keepers: [],
    }),
    presets: () => [],
    userSlot: 0,
    simConfig: () => ({
      numRollouts: 200,
      seasonDrawsPerRollout: 8,
      rootCandidateLimit: 12,
      lambdaBpa: 0.12,
      handcuffMode: 'neutral',
      seatEspnWeights: [0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5, 0.5],
      waiverPpgOverride: null,
    }),
    catalogPlayers: () => [],
    catalogOptions: () => [],
    activeCatalogId: '',
    sleeperStatus: 'disconnected',
    sleeperDraftId: null,
    sleeperPicksObserved: 0,
    espnConnected: false,
  },
);

const emit = defineEmits<{
  (e: 'close'): void;
  (e: 'apply-preset', leagueId: string): void;
  (e: 'update-league', league: LeagueFormat): void;
  (e: 'update-user-slot', slot: number): void;
  (e: 'update-sim-config', cfg: SimConfig): void;
  (e: 'select-catalog', id: string): void;
  (e: 'import-catalog', filename: string, rawText: string): void;
  (e: 'connect-sleeper', draftIdOrUrl: string): void;
  (e: 'disconnect-sleeper'): void;
}>();

const POS_LABELS = ['QB', 'RB', 'WR', 'TE', 'K', 'DST'] as const;

const activeTab = ref<SetupTab>('league');
const uploadStatus = ref<string>('');
const showSeatOverrides = ref(false);
const sleeperInput = ref('');

const isSleeperConnected = computed(
  () => props.sleeperStatus !== 'disconnected' && props.sleeperStatus !== 'error'
);

const sleeperStatusLabel = computed(() => {
  switch (props.sleeperStatus) {
    case 'live':
      return `Live · ${props.sleeperPicksObserved} picks`;
    case 'connecting':
      return 'Connecting…';
    case 'pre_draft':
      return 'Pre-Draft';
    case 'paused':
      return 'Paused';
    case 'complete':
      return 'Complete';
    case 'error':
      return 'Error';
    default:
      return 'Disconnected';
  }
});

function submitSleeperConnect(): void {
  const trimmed = sleeperInput.value.trim();
  if (!trimmed) return;
  emit('connect-sleeper', trimmed);
}

// Keeper add form state
const keeperTeamSlot = ref(0);
const keeperRound = ref(6);
const keeperQuery = ref('');
const selectedKeeperPlayer = ref<PlayerRecord | null>(null);

const totalRounds = computed(() => {
  const s = props.league.roster_slots;
  return s.qb + s.rb + s.wr + s.te + s.flex + s.superflex + s.k + s.dst + s.bench;
});

const teamSlotIndices = computed(() =>
  Array.from({ length: Math.max(2, props.league.num_teams) }, (_, i) => i),
);

const normalizedSeatWeights = computed<number[]>(() => {
  const n = Math.max(2, props.league.num_teams);
  const src = props.simConfig.seatEspnWeights ?? [];
  return Array.from({ length: n }, (_, i) => {
    const val = src[i];
    return typeof val === 'number' && Number.isFinite(val) ? Math.min(1, Math.max(0, val)) : 0.5;
  });
});

const activeRoomPreset = computed<RoomSharpnessPreset | 'custom'>(() => {
  const weights = normalizedSeatWeights.value;
  if (weights.length === 0) return 'mixed';
  const allNear = (target: number) => weights.every((w) => Math.abs(w - target) <= 0.04);
  if (allNear(0.85) || allNear(1.0)) return 'espn';
  if (allNear(0.5)) return 'mixed';
  if (allNear(0.15) || allNear(0.0)) return 'sharp';
  return 'custom';
});

const keeperMatches = computed<PlayerRecord[]>(() => {
  const q = keeperQuery.value.trim().toLowerCase();
  if (!q || selectedKeeperPlayer.value) return [];
  return props.catalogPlayers
    .filter((p) => p.name.toLowerCase().includes(q) || p.team.toLowerCase().includes(q))
    .slice(0, 5);
});

const playoffWeights = computed<[number, number, number]>(() => {
  const ww = props.league.week_weights ?? [];
  return [
    typeof ww[14] === 'number' ? ww[14] : 1.25,
    typeof ww[15] === 'number' ? ww[15] : 1.35,
    typeof ww[16] === 'number' ? ww[16] : 1.5,
  ];
});

function cloneLeague(): LeagueFormat {
  return {
    ...props.league,
    week_weights: [...props.league.week_weights],
    roster_slots: { ...props.league.roster_slots },
    scoring: { ...props.league.scoring },
    keepers: props.league.keepers.map((k) => ({ ...k })),
  };
}

function cloneSimConfig(): SimConfig {
  return {
    ...props.simConfig,
    seatEspnWeights: [...normalizedSeatWeights.value],
    waiverPpgOverride: props.simConfig.waiverPpgOverride
      ? ([...props.simConfig.waiverPpgOverride] as [
          number,
          number,
          number,
          number,
          number,
          number,
        ])
      : null,
  };
}

function handlePresetChange(event: Event): void {
  const target = event.target as HTMLSelectElement;
  if (target.value) {
    emit('apply-preset', target.value);
  }
}

function handleUserSlotChange(event: Event): void {
  const target = event.target as HTMLSelectElement;
  const parsed = Number.parseInt(target.value, 10);
  if (Number.isFinite(parsed)) {
    emit('update-user-slot', parsed);
  }
}

function handleNumTeamsChange(event: Event): void {
  const target = event.target as HTMLSelectElement;
  const numTeams = Number.parseInt(target.value, 10);
  if (!Number.isFinite(numTeams) || numTeams < 4 || numTeams > 20) return;

  const next = cloneLeague();
  next.num_teams = numTeams;
  next.keepers = next.keepers.filter((k) => k.team_slot < numTeams);
  emit('update-league', next);

  if (props.userSlot >= numTeams) {
    emit('update-user-slot', numTeams - 1);
  }

  const nextCfg = cloneSimConfig();
  const fillVal = nextCfg.seatEspnWeights[0] ?? 0.5;
  nextCfg.seatEspnWeights = Array.from(
    { length: numTeams },
    (_, i) => nextCfg.seatEspnWeights[i] ?? fillVal,
  );
  emit('update-sim-config', nextCfg);
}

function updateSlotCount(field: keyof RosterSlots, event: Event): void {
  const target = event.target as HTMLInputElement;
  const val = Math.max(0, Math.min(20, Number.parseInt(target.value, 10) || 0));
  const next = cloneLeague();
  next.roster_slots[field] = val;
  emit('update-league', next);
}

function updateScoringField(
  field: 'rec_pts' | 'rec_te_bonus' | 'pass_td_pts' | 'int_pts',
  event: Event,
): void {
  const target = event.target as HTMLInputElement;
  const parsed = Number.parseFloat(target.value);
  if (!Number.isFinite(parsed)) return;
  const next = cloneLeague();
  next.scoring[field] = parsed;
  emit('update-league', next);
}

function toggleThirdRoundReversal(event: Event): void {
  const target = event.target as HTMLInputElement;
  const next = cloneLeague();
  next.third_round_reversal = target.checked;
  emit('update-league', next);
}

function pickKeeperCandidate(player: PlayerRecord): void {
  selectedKeeperPlayer.value = player;
  keeperQuery.value = player.name;
}

function onKeeperInput(): void {
  if (selectedKeeperPlayer.value && keeperQuery.value !== selectedKeeperPlayer.value.name) {
    selectedKeeperPlayer.value = null;
  }
}

function addKeeper(): void {
  const trimmed = keeperQuery.value.trim();
  if (!trimmed) return;

  const matched =
    selectedKeeperPlayer.value ??
    props.catalogPlayers.find((p) => p.name.toLowerCase() === trimmed.toLowerCase()) ??
    null;

  const roundClamped = Math.max(1, Math.min(Math.max(1, totalRounds.value), keeperRound.value || 1));
  const slotClamped = Math.max(0, Math.min(props.league.num_teams - 1, keeperTeamSlot.value || 0));

  const decl: KeeperDeclaration = {
    team_slot: slotClamped,
    round: roundClamped,
    player_id: matched ? matched.id : null,
    player_name: matched ? matched.name : trimmed,
  };

  const next = cloneLeague();
  // Replace if same team_slot + round already exists
  const existingIdx = next.keepers.findIndex(
    (k) => k.team_slot === decl.team_slot && k.round === decl.round,
  );
  if (existingIdx >= 0) {
    next.keepers.splice(existingIdx, 1, decl);
  } else {
    next.keepers.push(decl);
  }
  next.keepers.sort((a, b) => a.team_slot - b.team_slot || a.round - b.round);
  emit('update-league', next);

  keeperQuery.value = '';
  selectedKeeperPlayer.value = null;
}

function removeKeeper(index: number): void {
  const next = cloneLeague();
  next.keepers.splice(index, 1);
  emit('update-league', next);
}

function applyRoomPreset(preset: RoomSharpnessPreset): void {
  const weight = preset === 'espn' ? 0.85 : preset === 'sharp' ? 0.15 : 0.5;
  const next = cloneSimConfig();
  next.seatEspnWeights = Array.from({ length: Math.max(2, props.league.num_teams) }, () => weight);
  emit('update-sim-config', next);
}

function updateSeatWeight(seatIdx: number, event: Event): void {
  const target = event.target as HTMLInputElement;
  const parsed = Number.parseFloat(target.value);
  if (!Number.isFinite(parsed)) return;
  const next = cloneSimConfig();
  next.seatEspnWeights[seatIdx] = Math.min(1, Math.max(0, parsed));
  emit('update-sim-config', next);
}

function setHandcuffMode(mode: HandcuffMode): void {
  const next = cloneSimConfig();
  next.handcuffMode = mode;
  emit('update-sim-config', next);
}

function updateLambdaBpa(event: Event): void {
  const target = event.target as HTMLInputElement;
  const parsed = Number.parseFloat(target.value);
  if (!Number.isFinite(parsed)) return;
  const next = cloneSimConfig();
  next.lambdaBpa = Math.min(0.5, Math.max(0, parsed));
  emit('update-sim-config', next);
}

function updatePlayoffWeight(weekIdx: 14 | 15 | 16, event: Event): void {
  const target = event.target as HTMLInputElement;
  const parsed = Number.parseFloat(target.value);
  if (!Number.isFinite(parsed) || parsed < 0) return;
  const next = cloneLeague();
  while (next.week_weights.length < 17) {
    next.week_weights.push(1.0);
  }
  next.week_weights[weekIdx] = Math.min(5, Math.max(0, parsed));
  emit('update-league', next);
}

function handleCatalogSelect(event: Event): void {
  const target = event.target as HTMLSelectElement;
  if (target.value) {
    emit('select-catalog', target.value);
  }
}

async function handleFileUpload(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement;
  const file = input.files?.[0];
  if (!file) return;
  try {
    const rawText = await file.text();
    emit('import-catalog', file.name, rawText);
    uploadStatus.value = `Loaded ${file.name}`;
  } catch {
    uploadStatus.value = `Failed to read ${file.name}`;
  } finally {
    input.value = '';
  }
}

function handleGlobalKeydown(event: KeyboardEvent): void {
  if (props.open && event.key === 'Escape') {
    emit('close');
  }
}

onMounted(() => {
  window.addEventListener('keydown', handleGlobalKeydown);
});

onBeforeUnmount(() => {
  window.removeEventListener('keydown', handleGlobalKeydown);
});
</script>

<template>
  <div v-if="open" class="modal-backdrop" role="dialog" aria-modal="true" aria-label="Draft Setup" @click.self="emit('close')">
    <div class="modal-sheet">
      <header class="modal-header">
        <div class="modal-title-wrap">
          <h2 class="modal-title">Draft Setup</h2>
          <span class="modal-subtitle">{{ league.name }}</span>
        </div>
        <button type="button" class="close-btn" aria-label="Close setup" @click="emit('close')">
          ×
        </button>
      </header>

      <nav class="tab-bar" role="tablist">
        <button
          type="button"
          role="tab"
          class="tab-btn"
          :class="{ active: activeTab === 'projections' }"
          :aria-selected="activeTab === 'projections'"
          @click="activeTab = 'projections'"
        >
          Projections
        </button>
        <button
          type="button"
          role="tab"
          class="tab-btn"
          :class="{ active: activeTab === 'league' }"
          :aria-selected="activeTab === 'league'"
          @click="activeTab = 'league'"
        >
          League &amp; Slot
        </button>
        <button
          type="button"
          role="tab"
          class="tab-btn"
          :class="{ active: activeTab === 'engine' }"
          :aria-selected="activeTab === 'engine'"
          @click="activeTab = 'engine'"
        >
          Engine &amp; Room
        </button>
      </nav>

      <div class="modal-body">
        <!-- TAB 1: PROJECTIONS -->
        <div v-if="activeTab === 'projections'" class="tab-pane">
          <div class="field-group">
            <label class="field-label" for="catalog-select">Projection Catalog</label>
            <select
              id="catalog-select"
              class="field-select"
              :value="activeCatalogId"
              @change="handleCatalogSelect"
            >
              <option v-if="catalogOptions.length === 0" value="">Default Bundled Catalog</option>
              <option v-for="opt in catalogOptions" :key="opt.id" :value="opt.id">
                {{ opt.label }} ({{ opt.source }})
              </option>
            </select>
            <span class="field-hint">
              {{ catalogPlayers.length }} players loaded · Offline JSON / CSV supported
            </span>
          </div>

          <div class="field-group">
            <span class="field-label">Import Projections (JSON or Footballguys CSV)</span>
            <label class="upload-box">
              <input
                type="file"
                class="file-input"
                accept=".json,.csv"
                @change="handleFileUpload"
              />
              <span class="upload-title">Choose .json or .csv file</span>
              <span class="upload-sub">Parsed locally in browser · never uploaded</span>
            </label>
            <span v-if="uploadStatus" class="upload-status">{{ uploadStatus }}</span>
          </div>
        </div>

        <!-- TAB 2: LEAGUE & SLOT -->
        <div v-else-if="activeTab === 'league'" class="tab-pane">
          <div class="live-draft-card">
            <div class="label-row">
              <span class="field-label">Live Draft (Sleeper / ESPN)</span>
              <span
                class="status-pill"
                :class="{
                  'is-live': sleeperStatus === 'live',
                  'is-warn': sleeperStatus === 'connecting' || sleeperStatus === 'pre_draft' || sleeperStatus === 'paused',
                  'is-err': sleeperStatus === 'error',
                }"
              >
                {{ sleeperStatusLabel }}
              </span>
            </div>

            <div class="sleeper-row">
              <input
                v-model="sleeperInput"
                type="text"
                class="compact-input sleeper-input"
                :placeholder="sleeperDraftId ? `Draft ${sleeperDraftId}` : 'Sleeper draft URL or ID...'"
                aria-label="Sleeper draft URL or ID"
                @keydown.enter.prevent="submitSleeperConnect"
              />
              <button
                v-if="!isSleeperConnected"
                type="button"
                class="add-btn"
                :disabled="!sleeperInput.trim()"
                @click="submitSleeperConnect"
              >
                Connect
              </button>
              <button
                v-else
                type="button"
                class="disconnect-btn"
                @click="emit('disconnect-sleeper')"
              >
                Disconnect
              </button>
            </div>

            <div class="espn-hint-row">
              <span class="espn-dot" :class="{ active: espnConnected }" />
              <span class="field-hint">
                <template v-if="espnConnected">
                  ESPN draft tab synced (read-only · zero cookies read).
                </template>
                <template v-else>
                  ESPN: open a <code>fantasy.espn.com</code> draft tab to auto-sync picks &amp; board (read-only).
                </template>
              </span>
            </div>
          </div>

          <div class="field-group">
            <label class="field-label" for="preset-select">League Preset</label>
            <select
              id="preset-select"
              class="field-select"
              :value="league.league_id"
              @change="handlePresetChange"
            >
              <option
                v-if="!presets.some((p) => p.league_id === league.league_id)"
                :value="league.league_id"
              >
                {{ league.name }} (Custom)
              </option>
              <option v-for="preset in presets" :key="preset.league_id" :value="preset.league_id">
                {{ preset.name }}
              </option>
            </select>
          </div>

          <div class="two-col">
            <div class="field-group">
              <label class="field-label" for="slot-select">Draft Slot</label>
              <select
                id="slot-select"
                class="field-select num"
                :value="userSlot"
                @change="handleUserSlotChange"
              >
                <option v-for="idx in teamSlotIndices" :key="idx" :value="idx">
                  Slot {{ idx + 1 }}
                </option>
              </select>
            </div>

            <div class="field-group">
              <label class="field-label" for="teams-select">Teams</label>
              <select
                id="teams-select"
                class="field-select num"
                :value="league.num_teams"
                @change="handleNumTeamsChange"
              >
                <option v-for="n in [8, 10, 12, 14, 16]" :key="n" :value="n">
                  {{ n }} Teams
                </option>
              </select>
            </div>
          </div>

          <label class="checkbox-row">
            <input
              type="checkbox"
              :checked="league.third_round_reversal"
              @change="toggleThirdRoundReversal"
            />
            <span>Third-Round Reversal (3RR)</span>
          </label>

          <div class="field-group">
            <div class="label-row">
              <span class="field-label">Roster Slots</span>
              <span class="field-meta num">{{ totalRounds }} rounds</span>
            </div>
            <div class="slots-grid">
              <label class="mini-field">
                <span>QB</span>
                <input
                  type="number"
                  min="0"
                  max="5"
                  :value="league.roster_slots.qb"
                  @change="updateSlotCount('qb', $event)"
                />
              </label>
              <label class="mini-field">
                <span>RB</span>
                <input
                  type="number"
                  min="0"
                  max="6"
                  :value="league.roster_slots.rb"
                  @change="updateSlotCount('rb', $event)"
                />
              </label>
              <label class="mini-field">
                <span>WR</span>
                <input
                  type="number"
                  min="0"
                  max="6"
                  :value="league.roster_slots.wr"
                  @change="updateSlotCount('wr', $event)"
                />
              </label>
              <label class="mini-field">
                <span>TE</span>
                <input
                  type="number"
                  min="0"
                  max="4"
                  :value="league.roster_slots.te"
                  @change="updateSlotCount('te', $event)"
                />
              </label>
              <label class="mini-field">
                <span>FLEX</span>
                <input
                  type="number"
                  min="0"
                  max="5"
                  :value="league.roster_slots.flex"
                  @change="updateSlotCount('flex', $event)"
                />
              </label>
              <label class="mini-field">
                <span>SFLEX</span>
                <input
                  type="number"
                  min="0"
                  max="3"
                  :value="league.roster_slots.superflex"
                  @change="updateSlotCount('superflex', $event)"
                />
              </label>
              <label class="mini-field">
                <span>K</span>
                <input
                  type="number"
                  min="0"
                  max="3"
                  :value="league.roster_slots.k"
                  @change="updateSlotCount('k', $event)"
                />
              </label>
              <label class="mini-field">
                <span>DST</span>
                <input
                  type="number"
                  min="0"
                  max="3"
                  :value="league.roster_slots.dst"
                  @change="updateSlotCount('dst', $event)"
                />
              </label>
              <label class="mini-field">
                <span>BN</span>
                <input
                  type="number"
                  min="0"
                  max="15"
                  :value="league.roster_slots.bench"
                  @change="updateSlotCount('bench', $event)"
                />
              </label>
            </div>
          </div>

          <div class="field-group">
            <span class="field-label">Scoring</span>
            <div class="scoring-grid">
              <label class="mini-field">
                <span>PPR</span>
                <input
                  type="number"
                  step="0.5"
                  min="0"
                  max="3"
                  :value="league.scoring.rec_pts"
                  @change="updateScoringField('rec_pts', $event)"
                />
              </label>
              <label class="mini-field">
                <span>TE Prem</span>
                <input
                  type="number"
                  step="0.25"
                  min="0"
                  max="3"
                  :value="league.scoring.rec_te_bonus"
                  @change="updateScoringField('rec_te_bonus', $event)"
                />
              </label>
              <label class="mini-field">
                <span>Pass TD</span>
                <input
                  type="number"
                  step="1"
                  min="1"
                  max="10"
                  :value="league.scoring.pass_td_pts"
                  @change="updateScoringField('pass_td_pts', $event)"
                />
              </label>
              <label class="mini-field">
                <span>INT</span>
                <input
                  type="number"
                  step="0.5"
                  min="-6"
                  max="0"
                  :value="league.scoring.int_pts"
                  @change="updateScoringField('int_pts', $event)"
                />
              </label>
            </div>
          </div>

          <div class="field-group">
            <div class="label-row">
              <span class="field-label">Keepers</span>
              <span class="field-meta num">{{ league.keepers.length }} locked</span>
            </div>

            <div class="keeper-add-row">
              <select v-model.number="keeperTeamSlot" class="compact-select num" aria-label="Keeper team slot">
                <option v-for="idx in teamSlotIndices" :key="idx" :value="idx">
                  T{{ idx + 1 }}
                </option>
              </select>
              <input
                v-model.number="keeperRound"
                type="number"
                class="compact-num num"
                min="1"
                :max="Math.max(1, totalRounds)"
                title="Keeper round"
                aria-label="Keeper round"
              />
              <div class="keeper-search-wrap">
                <input
                  v-model="keeperQuery"
                  type="text"
                  class="compact-input"
                  placeholder="Player name..."
                  aria-label="Keeper player name"
                  @input="onKeeperInput"
                  @keydown.enter.prevent="addKeeper"
                />
                <div v-if="keeperMatches.length > 0" class="keeper-suggest">
                  <button
                    v-for="p in keeperMatches"
                    :key="p.id"
                    type="button"
                    class="suggest-item"
                    @click="pickKeeperCandidate(p)"
                  >
                    <span class="suggest-pos">{{ POS_LABELS[p.pos_id] ?? 'UNK' }}</span>
                    <span class="suggest-name">{{ p.name }}</span>
                    <span class="suggest-team">{{ p.team }}</span>
                  </button>
                </div>
              </div>
              <button type="button" class="add-btn" @click="addKeeper">+ Add</button>
            </div>

            <div v-if="league.keepers.length > 0" class="keeper-list">
              <div
                v-for="(k, idx) in league.keepers"
                :key="`${k.team_slot}-${k.round}-${k.player_name}`"
                class="keeper-item"
              >
                <span class="keeper-tag num">T{{ k.team_slot + 1 }} · R{{ k.round }}</span>
                <span class="keeper-name">{{ k.player_name }}</span>
                <button
                  type="button"
                  class="remove-btn"
                  aria-label="Remove keeper"
                  @click="removeKeeper(idx)"
                >
                  ×
                </button>
              </div>
            </div>
            <span v-else class="field-hint">No keepers configured (redraft mode).</span>
          </div>
        </div>

        <!-- TAB 3: ENGINE & ROOM -->
        <div v-else class="tab-pane">
          <div class="field-group">
            <div class="label-row">
              <span class="field-label">Opponent Room Sharpness</span>
              <span class="field-meta">{{ activeRoomPreset }}</span>
            </div>
            <div class="seg-group">
              <button
                type="button"
                class="seg-btn"
                :class="{ active: activeRoomPreset === 'espn' }"
                @click="applyRoomPreset('espn')"
              >
                ESPN
              </button>
              <button
                type="button"
                class="seg-btn"
                :class="{ active: activeRoomPreset === 'mixed' }"
                @click="applyRoomPreset('mixed')"
              >
                Mixed
              </button>
              <button
                type="button"
                class="seg-btn"
                :class="{ active: activeRoomPreset === 'sharp' }"
                @click="applyRoomPreset('sharp')"
              >
                Sharp
              </button>
            </div>
            <span class="field-hint">
              Higher weight = room follows host board; lower = sharp consensus ADP.
            </span>

            <button
              type="button"
              class="link-toggle"
              @click="showSeatOverrides = !showSeatOverrides"
            >
              {{ showSeatOverrides ? '▾ Hide per-seat overrides' : '▸ Per-seat sharpness overrides' }}
            </button>

            <div v-if="showSeatOverrides" class="seat-grid">
              <div
                v-for="(weight, seatIdx) in normalizedSeatWeights"
                :key="seatIdx"
                class="seat-row"
              >
                <span class="seat-label num" :class="{ 'is-me': seatIdx === userSlot }">
                  {{ seatIdx === userSlot ? `T${seatIdx + 1}*` : `T${seatIdx + 1}` }}
                </span>
                <input
                  type="range"
                  min="0"
                  max="1"
                  step="0.05"
                  class="range-input"
                  :value="weight"
                  @input="updateSeatWeight(seatIdx, $event)"
                />
                <span class="seat-val num">{{ Math.round(weight * 100) }}%</span>
              </div>
            </div>
          </div>

          <div class="field-group">
            <span class="field-label">Handcuff Mode</span>
            <div class="seg-group">
              <button
                type="button"
                class="seg-btn"
                :class="{ active: simConfig.handcuffMode === 'neutral' }"
                @click="setHandcuffMode('neutral')"
              >
                Neutral
              </button>
              <button
                type="button"
                class="seg-btn"
                :class="{ active: simConfig.handcuffMode === 'insurance' }"
                @click="setHandcuffMode('insurance')"
              >
                Insurance
              </button>
              <button
                type="button"
                class="seg-btn"
                :class="{ active: simConfig.handcuffMode === 'lottery' }"
                @click="setHandcuffMode('lottery')"
              >
                Lottery
              </button>
            </div>
            <span class="field-hint">
              Insurance boosts floor (own-starter cuffs); Lottery favors ceiling (other-team cuffs).
            </span>
          </div>

          <div class="field-group">
            <div class="label-row">
              <label class="field-label" for="lambda-bpa-slider">Lambda BPA</label>
              <span class="field-meta num">{{ simConfig.lambdaBpa.toFixed(2) }}</span>
            </div>
            <input
              id="lambda-bpa-slider"
              type="range"
              min="0"
              max="0.5"
              step="0.01"
              class="range-input"
              :value="simConfig.lambdaBpa"
              @input="updateLambdaBpa"
            />
            <span class="field-hint">
              Weight on best-player-available upside / tie-break signal (0.00–0.50).
            </span>
          </div>

          <div class="field-group">
            <span class="field-label">Playoff Week Weights (W15–W17)</span>
            <div class="three-col">
              <label class="mini-field">
                <span>Wk 15</span>
                <input
                  type="number"
                  step="0.05"
                  min="0"
                  max="5"
                  :value="playoffWeights[0]"
                  @change="updatePlayoffWeight(14, $event)"
                />
              </label>
              <label class="mini-field">
                <span>Wk 16</span>
                <input
                  type="number"
                  step="0.05"
                  min="0"
                  max="5"
                  :value="playoffWeights[1]"
                  @change="updatePlayoffWeight(15, $event)"
                />
              </label>
              <label class="mini-field">
                <span>Wk 17</span>
                <input
                  type="number"
                  step="0.05"
                  min="0"
                  max="5"
                  :value="playoffWeights[2]"
                  @change="updatePlayoffWeight(16, $event)"
                />
              </label>
            </div>
          </div>
        </div>
      </div>

      <footer class="modal-footer">
        <button type="button" class="done-btn" @click="emit('close')">Done</button>
      </footer>
    </div>
  </div>
</template>

<style scoped>
.modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 50;
  background: rgba(7, 9, 14, 0.78);
  display: flex;
  justify-content: center;
  align-items: stretch;
  padding: 6px;
}

.modal-sheet {
  width: 100%;
  max-width: 408px;
  max-height: 100%;
  background: var(--bg-surface);
  border: 1px solid #2c3446;
  border-radius: 12px;
  display: flex;
  flex-direction: column;
  color: var(--text-primary);
  overflow: hidden;
}

.modal-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  padding: 10px 12px 8px;
  border-bottom: 1px solid #262c3a;
  background: var(--bg-inset);
}

.modal-title-wrap {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.modal-title {
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  color: var(--text-primary);
}

.modal-subtitle {
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.close-btn {
  appearance: none;
  border: 1px solid #2d3546;
  background: var(--bg-inset);
  color: var(--text-secondary);
  width: 26px;
  height: 26px;
  border-radius: 6px;
  font-size: 16px;
  line-height: 1;
  cursor: pointer;
  flex-shrink: 0;
}

.close-btn:hover {
  color: var(--text-primary);
  border-color: #414d66;
}

.tab-bar {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
  padding: 6px 10px;
  background: var(--bg-inset);
  border-bottom: 1px solid #262c3a;
}

.tab-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 600;
  padding: 6px 4px;
  border-radius: 6px;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: background 0.12s ease, color 0.12s ease;
}

.tab-btn:hover {
  color: var(--text-primary);
  background: var(--bg-inset);
}

.tab-btn.active {
  background: var(--bg-inset);
  border-color: #34405a;
  color: var(--text-primary);
}

.modal-body {
  flex: 1 1 auto;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 10px 12px;
}

.tab-pane {
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.field-group {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.label-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.field-label {
  font-size: 11px;
  font-weight: 700;
  color: var(--text-secondary);
  letter-spacing: 0.02em;
}

.field-meta {
  font-size: 11px;
  color: var(--text-secondary);
  text-transform: capitalize;
}

.field-hint {
  font-size: 10px;
  color: var(--text-muted);
  line-height: 1.35;
}

.field-select {
  width: 100%;
  min-width: 0;
  background: var(--bg-inset);
  border: 1px solid #2a3142;
  border-radius: 7px;
  color: var(--text-primary);
  font-size: 12px;
  padding: 6px 8px;
  outline: none;
}

.field-select:focus {
  border-color: #4b5875;
}

.num {
  font-variant-numeric: tabular-nums;
}

.two-col {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 8px;
}

.three-col {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}

.checkbox-row {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 12px;
  color: var(--text-secondary);
  cursor: pointer;
}

.checkbox-row input {
  accent-color: #10b981;
}

.slots-grid {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: 6px;
}

.scoring-grid {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 6px;
}

.mini-field {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  background: var(--bg-inset);
  border: 1px solid #262c3a;
  border-radius: 6px;
  padding: 4px 6px;
  min-width: 0;
}

.mini-field span {
  font-size: 10px;
  font-weight: 600;
  color: var(--text-secondary);
  flex-shrink: 0;
}

.mini-field input {
  width: 48px;
  min-width: 0;
  background: var(--bg-surface);
  border: 1px solid #2e3648;
  border-radius: 4px;
  color: var(--text-primary);
  font-size: 11px;
  font-variant-numeric: tabular-nums;
  padding: 2px 4px;
  text-align: right;
  outline: none;
}

.mini-field input:focus {
  border-color: #4b5875;
}

.upload-box {
  position: relative;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 3px;
  padding: 14px 10px;
  border-radius: 8px;
  border: 1px dashed #364158;
  background: var(--bg-inset);
  cursor: pointer;
  text-align: center;
  transition: border-color 0.12s ease, background 0.12s ease;
}

.upload-box:hover {
  border-color: #10b981;
  background: rgba(16, 185, 129, 0.06);
}

.file-input {
  position: absolute;
  inset: 0;
  opacity: 0;
  cursor: pointer;
}

.upload-title {
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
}

.upload-sub {
  font-size: 10px;
  color: var(--text-secondary);
}

.upload-status {
  font-size: 11px;
  color: var(--accent-emerald);
}

.keeper-add-row {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

.compact-select {
  width: 48px;
  flex-shrink: 0;
  background: var(--bg-inset);
  border: 1px solid #2a3142;
  border-radius: 6px;
  color: var(--text-primary);
  font-size: 11px;
  padding: 5px 3px;
}

.compact-num {
  width: 42px;
  flex-shrink: 0;
  background: var(--bg-inset);
  border: 1px solid #2a3142;
  border-radius: 6px;
  color: var(--text-primary);
  font-size: 11px;
  padding: 5px 4px;
  text-align: center;
}

.keeper-search-wrap {
  position: relative;
  flex: 1 1 auto;
  min-width: 0;
}

.compact-input {
  width: 100%;
  min-width: 0;
  background: var(--bg-inset);
  border: 1px solid #2a3142;
  border-radius: 6px;
  color: var(--text-primary);
  font-size: 11px;
  padding: 5px 7px;
  outline: none;
}

.compact-input:focus {
  border-color: #4b5875;
}

.keeper-suggest {
  position: absolute;
  left: 0;
  right: 0;
  top: calc(100% + 2px);
  z-index: 10;
  background: var(--bg-surface);
  border: 1px solid #323c52;
  border-radius: 6px;
  padding: 3px;
  display: flex;
  flex-direction: column;
  gap: 2px;
  box-shadow: 0 6px 18px rgba(0, 0, 0, 0.45);
}

.suggest-item {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--text-primary);
  font-size: 11px;
  padding: 4px 5px;
  border-radius: 4px;
  display: flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
  text-align: left;
  min-width: 0;
}

.suggest-item:hover {
  background: var(--bg-inset);
}

.suggest-pos {
  font-size: 9px;
  font-weight: 700;
  color: var(--text-secondary);
  flex-shrink: 0;
}

.suggest-name {
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1 1 auto;
}

.suggest-team {
  font-size: 10px;
  color: var(--text-muted);
  flex-shrink: 0;
}

.add-btn {
  appearance: none;
  border: 1px solid rgba(16, 185, 129, 0.45);
  background: rgba(16, 185, 129, 0.16);
  color: var(--accent-emerald);
  font-size: 11px;
  font-weight: 700;
  padding: 5px 7px;
  border-radius: 6px;
  cursor: pointer;
  flex-shrink: 0;
}

.add-btn:hover {
  background: rgba(16, 185, 129, 0.28);
}

.keeper-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  max-height: 150px;
  overflow-y: auto;
}

.keeper-item {
  display: flex;
  align-items: center;
  gap: 6px;
  background: var(--bg-inset);
  border: 1px solid #242a38;
  border-radius: 6px;
  padding: 4px 6px;
  min-width: 0;
}

.keeper-tag {
  font-size: 10px;
  font-weight: 700;
  color: var(--accent-amber);
  background: rgba(245, 158, 11, 0.14);
  border-radius: 4px;
  padding: 1px 5px;
  flex-shrink: 0;
}

.keeper-name {
  font-size: 11px;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1 1 auto;
  min-width: 0;
}

.remove-btn {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 14px;
  line-height: 1;
  padding: 0 4px;
  cursor: pointer;
}

.remove-btn:hover {
  color: #fca5a5;
}

.seg-group {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 4px;
  background: var(--bg-inset);
  border: 1px solid #262c3a;
  border-radius: 8px;
  padding: 3px;
}

.seg-btn {
  appearance: none;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 600;
  padding: 5px 4px;
  border-radius: 5px;
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}

.seg-btn:hover {
  color: var(--text-primary);
}

.seg-btn.active {
  background: var(--bg-inset);
  border-color: #394764;
  color: var(--text-primary);
}

.link-toggle {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 600;
  padding: 2px 0;
  text-align: left;
  cursor: pointer;
}

.link-toggle:hover {
  color: var(--text-primary);
}

.seat-grid {
  display: flex;
  flex-direction: column;
  gap: 4px;
  background: var(--bg-inset);
  border: 1px solid #262c3a;
  border-radius: 7px;
  padding: 6px 8px;
}

.seat-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.seat-label {
  font-size: 10px;
  font-weight: 700;
  color: var(--text-secondary);
  width: 28px;
  flex-shrink: 0;
}

.seat-label.is-me {
  color: var(--accent-emerald);
}

.range-input {
  width: 100%;
  accent-color: #10b981;
  cursor: pointer;
}

.seat-val {
  font-size: 10px;
  color: var(--text-secondary);
  width: 30px;
  text-align: right;
  flex-shrink: 0;
}

.modal-footer {
  padding: 8px 12px;
  border-top: 1px solid #262c3a;
  background: var(--bg-inset);
  display: flex;
  justify-content: flex-end;
}

.done-btn {
  appearance: none;
  border: 1px solid rgba(16, 185, 129, 0.5);
  background: rgba(16, 185, 129, 0.18);
  color: var(--accent-emerald);
  font-size: 12px;
  font-weight: 700;
  padding: 6px 14px;
  border-radius: 7px;
  cursor: pointer;
}

.done-btn:hover {
  background: rgba(16, 185, 129, 0.3);
  color: var(--accent-emerald);
}

.live-draft-card {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 9px;
  border-radius: 8px;
  background: var(--bg-inset);
  border: 1px solid #262e42;
}

.status-pill {
  font-size: 9.5px;
  font-weight: 700;
  padding: 2px 6px;
  border-radius: 999px;
  background: rgba(148, 163, 184, 0.14);
  color: var(--text-secondary);
  border: 1px solid rgba(148, 163, 184, 0.24);
}

.status-pill.is-live {
  background: rgba(16, 185, 129, 0.16);
  color: var(--accent-emerald);
  border-color: rgba(16, 185, 129, 0.4);
}

.status-pill.is-warn {
  background: rgba(245, 158, 11, 0.14);
  color: var(--accent-amber);
  border-color: rgba(245, 158, 11, 0.35);
}

.status-pill.is-err {
  background: rgba(251, 113, 133, 0.14);
  color: var(--accent-rose);
  border-color: rgba(251, 113, 133, 0.35);
}

.sleeper-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.sleeper-input {
  flex: 1;
  min-width: 0;
}

.disconnect-btn {
  appearance: none;
  border: 1px solid rgba(251, 113, 133, 0.4);
  background: rgba(251, 113, 133, 0.14);
  color: var(--accent-rose);
  font-size: 11px;
  font-weight: 700;
  padding: 5px 8px;
  border-radius: 6px;
  cursor: pointer;
  flex-shrink: 0;
}

.disconnect-btn:hover {
  background: rgba(251, 113, 133, 0.24);
}

.espn-hint-row {
  display: flex;
  align-items: flex-start;
  gap: 6px;
}

.espn-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #475569;
  margin-top: 4px;
  flex-shrink: 0;
}

.espn-dot.active {
  background: var(--accent-emerald);
  box-shadow: 0 0 6px rgba(16, 185, 129, 0.7);
}
</style>
