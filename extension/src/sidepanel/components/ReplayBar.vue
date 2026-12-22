<script setup lang="ts">
import { computed, ref } from 'vue';
import type {
  ReplayBacktestGrade,
  ReplayMode,
  ReplayPickEntry,
  ReplaySession,
} from '../../shared/replay';
import type { PlayerRecord } from '../../shared/generated';

const props = withDefaults(
  defineProps<{
    session?: ReplaySession | null;
    actualUserPick?: ReplayPickEntry | null;
    backtestGrade?: ReplayBacktestGrade | null;
    isAutoBacktesting?: boolean;
    onTheClock?: boolean;
    hostRankingsCount?: number;
    userSlot?: number;
    numTeams?: number;
    availablePlayers?: PlayerRecord[];
  }>(),
  {
    session: null,
    actualUserPick: null,
    backtestGrade: null,
    isAutoBacktesting: false,
    onTheClock: false,
    hostRankingsCount: 0,
    userSlot: 1,
    numTeams: 12,
    availablePlayers: () => [],
  }
);

const emit = defineEmits<{
  (e: 'load-recap', rawText: string, label: string): void;
  (e: 'load-bundled-pro-am'): void;
  (e: 'load-host-rankings', rawText: string): void;
  (e: 'set-mode', mode: ReplayMode): void;
  (e: 'set-replay-seat', slot: number): void;
  (e: 'step-one'): void;
  (e: 'jump-to-user'): void;
  (e: 'take-actual-pick'): void;
  (e: 'auto-backtest', r1OverridePlayerId: number | null): void;
  (e: 'clear-replay'): void;
}>();

type DrawerKind = 'none' | 'recap' | 'ranks';

const activeDrawer = ref<DrawerKind>('none');
const showBacktestTeam = ref(false);
const r1OverrideId = ref<string>('auto');
const POS_LABELS = ['QB', 'RB', 'WR', 'TE', 'K', 'DST'] as const;

const r1Options = computed(() => props.availablePlayers.slice(0, 24));

function onSeatSelect(event: Event): void {
  const val = Number((event.target as HTMLSelectElement).value);
  if (Number.isFinite(val)) {
    r1OverrideId.value = 'auto';
    emit('set-replay-seat', val);
  }
}

function handleAutoBacktest(): void {
  const parsed = r1OverrideId.value === 'auto' ? null : Number(r1OverrideId.value);
  emit('auto-backtest', parsed !== null && Number.isFinite(parsed) ? parsed : null);
}
const recapText = ref('');
const recapLabel = ref('');
const ranksText = ref('');
const drawerError = ref('');

const recapFileRef = ref<HTMLInputElement | null>(null);
const ranksFileRef = ref<HTMLInputElement | null>(null);

const isActive = computed(() => Boolean(props.session && props.session.active));

const totalEntries = computed(() => props.session?.entries.length ?? 0);

const currentCursor = computed(() => {
  if (!props.session) return 0;
  return Math.max(0, Math.min(props.session.cursorIndex, props.session.entries.length));
});

const isComplete = computed(
  () => isActive.value && currentCursor.value >= totalEntries.value
);

const substitutionCount = computed(
  () => props.session?.substitutions.length ?? 0
);

const substitutionTooltip = computed(() => {
  const subs = props.session?.substitutions ?? [];
  if (subs.length === 0) return '';
  return subs
    .slice(-6)
    .map((s) => `#${s.pickNo}: ${s.originalName} → ${s.substitutedName}`)
    .join('\n');
});

const showActualCallout = computed(
  () => isActive.value && props.onTheClock && props.actualUserPick !== null
);

function toggleDrawer(kind: DrawerKind): void {
  drawerError.value = '';
  activeDrawer.value = activeDrawer.value === kind ? 'none' : kind;
}

function closeDrawer(): void {
  drawerError.value = '';
  activeDrawer.value = 'none';
}

function handleSubmitRecap(): void {
  const raw = recapText.value.trim();
  if (!raw) {
    drawerError.value = 'Paste a draft recap (CSV, JSON, or ESPN text) or upload a file.';
    return;
  }
  const label = recapLabel.value.trim() || 'Pasted Recap';
  emit('load-recap', raw, label);
  recapText.value = '';
  recapLabel.value = '';
  closeDrawer();
}

function handleSubmitRanks(): void {
  const raw = ranksText.value.trim();
  if (!raw) {
    drawerError.value = 'Paste ESPN preseason rankings (list, CSV, or JSON) or upload a file.';
    return;
  }
  emit('load-host-rankings', raw);
  ranksText.value = '';
  closeDrawer();
}

function triggerRecapFile(): void {
  recapFileRef.value?.click();
}

function triggerRanksFile(): void {
  ranksFileRef.value?.click();
}

async function onRecapFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement | null;
  const file = input?.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    recapText.value = text;
    if (!recapLabel.value.trim()) {
      recapLabel.value = file.name.replace(/\.[^.]+$/, '');
    }
    drawerError.value = '';
  } catch {
    drawerError.value = 'Failed to read draft recap file.';
  } finally {
    if (input) input.value = '';
  }
}

async function onRanksFileChange(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement | null;
  const file = input?.files?.[0];
  if (!file) return;
  try {
    const text = await file.text();
    ranksText.value = text;
    drawerError.value = '';
  } catch {
    drawerError.value = 'Failed to read rankings file.';
  } finally {
    if (input) input.value = '';
  }
}
</script>

<template>
  <section class="replay-bar" :class="{ 'is-active': isActive }" aria-label="Historical Draft Replay Playground">
    <!-- Inactive Collapsed Bar -->
    <div v-if="!isActive" class="collapsed-row">
      <button
        type="button"
        class="replay-launch-btn"
        :class="{ 'is-open': activeDrawer === 'recap' }"
        @click="toggleDrawer('recap')"
      >
        <span class="launch-dot" aria-hidden="true"></span>
        <span>Replay Playground</span>
      </button>

      <button
        type="button"
        class="ranks-btn has-ranks"
        title="Load baked-in Pro-Am 2026 draft board (192 picks, 12 keepers, Greg FC Slot 2) with ESPN 2026 PPR board"
        @click="emit('load-bundled-pro-am')"
      >
        <span>Pro-Am 2026</span>
      </button>
    </div>

    <!-- Active Replay Bar -->
    <template v-else-if="props.session">
      <div class="active-header">
        <div class="active-meta">
          <span class="replay-badge">REPLAY</span>
          <span class="source-label truncate" :title="props.session.sourceLabel">
            {{ props.session.sourceLabel }}
          </span>
          <span class="progress-pill tabular">
            Pick {{ currentCursor }} / {{ totalEntries }}
          </span>
          <span
            v-if="substitutionCount > 0"
            class="sub-badge tabular"
            :title="substitutionTooltip"
          >
            {{ substitutionCount }} {{ substitutionCount === 1 ? 'sub' : 'subs' }}
          </span>
        </div>

        <div class="header-right">
          <button
            type="button"
            class="mini-btn tabular"
            :class="{
              'is-open': activeDrawer === 'ranks',
              'has-ranks': props.hostRankingsCount > 0,
            }"
            title="Load ESPN Preseason Rankings"
            @click="toggleDrawer('ranks')"
          >
            Ranks<template v-if="props.hostRankingsCount > 0"> ({{ props.hostRankingsCount }})</template>
          </button>
          <button
            type="button"
            class="mini-btn exit-btn"
            title="Exit Replay Playground"
            @click="emit('clear-replay')"
          >
            Exit
          </button>
        </div>
      </div>

      <!-- Mode Toggle Pills -->
      <div class="mode-row" role="group" aria-label="Replay Mode">
        <button
          type="button"
          class="mode-pill"
          :class="{ active: props.session.mode === 'audit' }"
          @click="emit('set-mode', 'audit')"
        >
          Side-by-Side Audit
        </button>
        <button
          type="button"
          class="mode-pill"
          :class="{ active: props.session.mode === 'counterfactual' }"
          @click="emit('set-mode', 'counterfactual')"
        >
          Counterfactual
        </button>
      </div>

      <!-- Seat & Round 1 Override Row -->
      <div class="replay-options-row">
        <label class="opt-field">
          <span class="opt-label">Seat</span>
          <select
            class="opt-select tabular"
            :value="props.userSlot"
            :disabled="props.isAutoBacktesting"
            @change="onSeatSelect"
          >
            <option v-for="s in props.numTeams" :key="s" :value="s - 1">
              #{{ s }}
            </option>
          </select>
        </label>
        <label class="opt-field opt-r1">
          <span class="opt-label">R1</span>
          <select
            v-model="r1OverrideId"
            class="opt-select"
            :disabled="isComplete || props.isAutoBacktesting"
          >
            <option value="auto">Copilot #1 (Auto)</option>
            <option v-for="pl in r1Options" :key="pl.id" :value="String(pl.id)">
              {{ pl.name }} ({{ POS_LABELS[pl.pos_id] ?? '' }})
            </option>
          </select>
        </label>
      </div>

      <!-- Action Buttons -->
      <div class="controls-row">
        <button
          type="button"
          class="ctrl-btn"
          :disabled="isComplete || props.isAutoBacktesting"
          title="Apply next historical pick"
          @click="emit('step-one')"
        >
          Step +1
        </button>
        <button
          type="button"
          class="ctrl-btn primary-ctrl"
          :disabled="isComplete || props.isAutoBacktesting"
          title="Advance opponent picks until your turn"
          @click="emit('jump-to-user')"
        >
          Jump to Turn
        </button>
        <button
          type="button"
          class="ctrl-btn auto-ctrl"
          :disabled="props.isAutoBacktesting"
          title="Fast counterfactual draft trusting Copilot #1 at every turn (~2s total)"
          @click="handleAutoBacktest"
        >
          {{ props.isAutoBacktesting ? 'Simming…' : isComplete ? 'Re-Sim (#1)' : 'Fast Sim (#1)' }}
        </button>
        <button
          type="button"
          class="ctrl-btn reset-ctrl"
          :disabled="props.isAutoBacktesting || currentCursor === 0"
          title="Reset replay back to Pick 1"
          @click="emit('set-replay-seat', props.userSlot)"
        >
          Reset
        </button>
      </div>

      <!-- Backtest Grade Summary (Actual 2026 NFL Results) -->
      <div
        v-if="props.backtestGrade && props.backtestGrade.picksComparedCount > 0"
        class="grade-card tabular"
      >
        <div class="grade-top">
          <div class="grade-left">
            <span
              class="grade-pill"
              :class="{
                'is-pos': props.backtestGrade.deltaWeeklyPts >= 0.4,
                'is-neg': props.backtestGrade.deltaWeeklyPts <= -0.4,
              }"
            >
              {{ props.backtestGrade.grade }}
            </span>
            <span class="rank-pill">
              Rank #{{ props.backtestGrade.replayLeagueRank }}/{{ props.backtestGrade.numTeams }}
            </span>
            <span class="actual-rank-hint">
              (Act #{{ props.backtestGrade.actualLeagueRank }})
            </span>
          </div>
          <span
            class="grade-delta"
            :class="{
              'is-pos': props.backtestGrade.deltaSeasonPts > 0,
              'is-neg': props.backtestGrade.deltaSeasonPts < 0,
            }"
          >
            {{ props.backtestGrade.deltaSeasonPts >= 0 ? '+' : '' }}{{ props.backtestGrade.deltaSeasonPts.toFixed(1) }} PF
          </span>
        </div>
        <div class="grade-meta">
          <span>
            {{ props.backtestGrade.replayTotalPf.toFixed(1) }} vs {{ props.backtestGrade.actualTotalPf.toFixed(1) }} PF
            · {{ props.backtestGrade.scoringSource === 'actual-2026' ? `2026 W1–${props.backtestGrade.weeksScored} (${props.backtestGrade.startEfficiencyPct}%+W)` : 'Proj' }}
          </span>
          <button
            type="button"
            class="team-toggle-btn"
            @click="showBacktestTeam = !showBacktestTeam"
          >
            {{ showBacktestTeam ? 'Hide Team' : `Team (${props.backtestGrade.replayRoster.length})` }}
          </button>
        </div>

        <div v-if="showBacktestTeam && props.backtestGrade.replayRoster.length > 0" class="backtest-team-list">
          <div
            v-for="pick in props.backtestGrade.replayRoster"
            :key="pick.pickNo"
            class="bt-row"
            :class="{ 'is-changed': pick.changedFromActual }"
          >
            <span class="bt-rd">R{{ pick.round }}</span>
            <span class="bt-pos" :class="`pos-${pick.posId}`">{{ POS_LABELS[pick.posId] ?? 'FLX' }}</span>
            <span class="bt-name truncate">{{ pick.playerName }}</span>
            <span v-if="pick.actualSeasonPts !== null" class="bt-pts">{{ pick.actualSeasonPts.toFixed(0) }}</span>
            <span v-if="pick.isKeeper" class="keeper-tag">K</span>
            <span v-else-if="pick.changedFromActual" class="bt-diff-dot" title="Copilot pick (differs from actual)">●</span>
          </div>
        </div>
      </div>

      <!-- On-the-clock Actual Draft Pick Callout -->
      <div v-if="showActualCallout && props.actualUserPick" class="actual-callout">
        <div class="actual-info">
          <span class="actual-label">Actual Draft Pick:</span>
          <span class="actual-name truncate" :title="props.actualUserPick.playerName">
            {{ props.actualUserPick.playerName }}
          </span>
          <span v-if="props.actualUserPick.isKeeper" class="keeper-tag">K</span>
          <span
            v-if="props.actualUserPick.playerId === null"
            class="unmatched-tag"
            title="Player not matched in active catalog"
          >
            ?
          </span>
        </div>
        <button
          type="button"
          class="apply-actual-btn"
          title="Apply your historical pick (or click My Pick on #1 card to branch counterfactually)"
          @click="emit('take-actual-pick')"
        >
          Apply Actual
        </button>
      </div>
    </template>

    <!-- Inline Uploader / Paste Drawer: Draft Recap -->
    <div v-if="activeDrawer === 'recap'" class="drawer">
      <div class="drawer-head">
        <span class="drawer-title">Load Past Draft Recap</span>
        <span class="drawer-hint">CSV · JSON · ESPN Paste</span>
      </div>

      <input
        v-model="recapLabel"
        type="text"
        class="drawer-input"
        placeholder="Label (e.g. 2025 ESPN 12tm PPR)"
        aria-label="Draft recap label"
      />

      <textarea
        v-model="recapText"
        class="drawer-textarea"
        rows="4"
        placeholder="Paste ESPN Draft Recap, CSV (pickNo,round,teamSlot,playerName,isKeeper), or JSON array..."
        aria-label="Draft recap content"
      ></textarea>

      <p v-if="drawerError" class="drawer-error">{{ drawerError }}</p>

      <div class="drawer-actions">
        <input
          ref="recapFileRef"
          type="file"
          accept=".csv,.json,.txt"
          class="hidden-file"
          @change="onRecapFileChange"
        />
        <button type="button" class="drawer-btn" @click="triggerRecapFile">
          Upload File
        </button>
        <div class="drawer-actions-right">
          <button type="button" class="drawer-btn" @click="closeDrawer">
            Cancel
          </button>
          <button
            type="button"
            class="drawer-btn submit-btn"
            @click="handleSubmitRecap"
          >
            Load Recap
          </button>
        </div>
      </div>
    </div>

    <!-- Inline Uploader / Paste Drawer: ESPN Preseason Rankings -->
    <div v-if="activeDrawer === 'ranks'" class="drawer">
      <div class="drawer-head">
        <span class="drawer-title">ESPN Preseason Rankings</span>
        <span class="drawer-hint">Sets hostBoardOrder</span>
      </div>

      <textarea
        v-model="ranksText"
        class="drawer-textarea"
        rows="4"
        placeholder="Paste numbered list (1. Ja'Marr Chase), CSV with Player/Name column, or JSON array..."
        aria-label="ESPN preseason rankings content"
      ></textarea>

      <p v-if="drawerError" class="drawer-error">{{ drawerError }}</p>

      <div class="drawer-actions">
        <input
          ref="ranksFileRef"
          type="file"
          accept=".csv,.json,.txt"
          class="hidden-file"
          @change="onRanksFileChange"
        />
        <button type="button" class="drawer-btn" @click="triggerRanksFile">
          Upload File
        </button>
        <div class="drawer-actions-right">
          <button type="button" class="drawer-btn" @click="closeDrawer">
            Cancel
          </button>
          <button
            type="button"
            class="drawer-btn submit-btn"
            @click="handleSubmitRanks"
          >
            Load Ranks
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.replay-bar {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px 8px;
  border-radius: var(--radius-lg, 8px);
  background: var(--bg-surface, var(--bg-surface));
  border: 1px solid var(--border-subtle, var(--border-subtle));
  overflow-x: hidden;
}

.replay-bar.is-active {
  border-color: var(--accent-violet-border, rgba(167, 139, 250, 0.3));
  background: linear-gradient(
    180deg,
    rgba(167, 139, 250, 0.06) 0%,
    var(--bg-surface, var(--bg-surface)) 100%
  );
}

/* Collapsed inactive bar */
.collapsed-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.replay-launch-btn {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  flex: 1 1 auto;
  min-width: 0;
  padding: 4px 8px;
  border-radius: var(--radius-md, 6px);
  background: var(--bg-inset, var(--bg-inset));
  border: 1px solid var(--border-subtle, var(--border-subtle));
  color: var(--text-secondary, var(--text-secondary));
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: color 120ms ease, border-color 120ms ease, background 120ms ease;
}

.replay-launch-btn:hover,
.replay-launch-btn.is-open {
  color: var(--text-primary, var(--text-primary));
  background: var(--bg-surface-hover, var(--bg-surface-hover));
  border-color: var(--accent-violet-border, rgba(167, 139, 250, 0.35));
}

.launch-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent-violet, var(--accent-violet));
  flex-shrink: 0;
}

.ranks-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  padding: 4px 8px;
  border-radius: var(--radius-md, 6px);
  background: var(--bg-inset, var(--bg-inset));
  border: 1px solid var(--border-subtle, var(--border-subtle));
  color: var(--text-secondary, var(--text-secondary));
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: color 120ms ease, border-color 120ms ease, background 120ms ease;
}

.ranks-btn:hover,
.ranks-btn.is-open {
  color: var(--text-primary, var(--text-primary));
  background: var(--bg-surface-hover, var(--bg-surface-hover));
  border-color: var(--accent-sky-border, rgba(56, 189, 248, 0.35));
}

.ranks-btn.has-ranks {
  color: var(--accent-sky, var(--accent-sky));
  border-color: var(--accent-sky-border, rgba(56, 189, 248, 0.3));
  background: var(--accent-sky-bg, rgba(56, 189, 248, 0.1));
}

.ranks-count {
  padding: 0 4px;
  border-radius: 3px;
  background: rgba(56, 189, 248, 0.18);
  font-size: 9.5px;
  font-weight: 700;
}

/* Active Replay Bar */
.active-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 5px;
  min-width: 0;
}

.active-meta {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex: 1 1 auto;
}

.replay-badge {
  padding: 1px 5px;
  border-radius: var(--radius-sm, 4px);
  background: var(--accent-violet-bg, rgba(167, 139, 250, 0.14));
  border: 1px solid var(--accent-violet-border, rgba(167, 139, 250, 0.3));
  color: var(--accent-violet, var(--accent-violet));
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.04em;
  flex-shrink: 0;
}

.source-label {
  font-size: 10.5px;
  font-weight: 600;
  color: var(--text-primary, var(--text-primary));
  flex: 0 1 auto;
}

.progress-pill {
  font-size: 10px;
  font-weight: 600;
  color: var(--text-secondary, var(--text-secondary));
  white-space: nowrap;
  flex-shrink: 0;
}

.sub-badge {
  padding: 1px 4px;
  border-radius: var(--radius-sm, 4px);
  background: var(--accent-amber-bg, rgba(251, 191, 36, 0.14));
  border: 1px solid var(--accent-amber-border, rgba(251, 191, 36, 0.3));
  color: var(--accent-amber, var(--accent-amber));
  font-size: 9.5px;
  font-weight: 700;
  white-space: nowrap;
  flex-shrink: 0;
  cursor: help;
}

.header-right {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.mini-btn {
  padding: 2px 6px;
  border-radius: var(--radius-sm, 4px);
  background: var(--bg-inset, var(--bg-inset));
  border: 1px solid var(--border-subtle, var(--border-subtle));
  color: var(--text-secondary, var(--text-secondary));
  font-size: 10px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: color 120ms ease, border-color 120ms ease, background 120ms ease;
}

.mini-btn:hover,
.mini-btn.is-open {
  color: var(--text-primary, var(--text-primary));
  border-color: var(--border-strong, rgba(255, 255, 255, 0.18));
  background: var(--bg-surface-hover, var(--bg-surface-hover));
}

.mini-btn.has-ranks {
  color: var(--accent-sky, var(--accent-sky));
  border-color: var(--accent-sky-border, rgba(56, 189, 248, 0.3));
}

.mini-btn.exit-btn:hover {
  color: var(--accent-rose, var(--accent-rose));
  border-color: var(--accent-rose-border, rgba(251, 113, 133, 0.35));
  background: var(--accent-rose-bg, rgba(251, 113, 133, 0.12));
}

/* Mode Toggle Pills */
.mode-row {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 3px;
  padding: 2px;
  border-radius: var(--radius-md, 6px);
  background: var(--bg-inset, var(--bg-inset));
  border: 1px solid var(--border-subtle, var(--border-subtle));
}

.mode-pill {
  padding: 3px 6px;
  border-radius: var(--radius-sm, 4px);
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-muted, var(--text-muted));
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: color 120ms ease, background 120ms ease, border-color 120ms ease;
}

.mode-pill:hover {
  color: var(--text-secondary, var(--text-secondary));
}

.mode-pill.active {
  background: var(--accent-violet-bg, rgba(167, 139, 250, 0.16));
  border-color: var(--accent-violet-border, rgba(167, 139, 250, 0.34));
  color: var(--accent-violet);
}

/* Step / Jump Action Buttons */
.controls-row {
  display: grid;
  grid-template-columns: auto 1fr 1fr auto;
  gap: 5px;
}

.auto-ctrl {
  background: var(--accent-emerald-bg);
  border-color: var(--accent-emerald-border);
  color: var(--accent-emerald);
}

.auto-ctrl:hover:not(:disabled) {
  background: rgba(31, 122, 90, 0.2);
}

.reset-ctrl {
  background: var(--bg-inset);
  border-color: var(--border-strong);
  color: var(--text-secondary);
}

.reset-ctrl:hover:not(:disabled) {
  color: var(--accent-rose);
  border-color: var(--accent-rose-border);
  background: var(--accent-rose-bg);
}

.grade-card {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border-radius: 6px;
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
}

.grade-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.grade-left {
  display: flex;
  align-items: center;
  gap: 6px;
}

.grade-pill {
  font-size: 11px;
  font-weight: 800;
  padding: 1px 6px;
  border-radius: 4px;
  background: rgba(148, 163, 184, 0.18);
  color: var(--text-primary);
}

.grade-pill.is-pos {
  background: rgba(52, 211, 153, 0.2);
  color: var(--accent-emerald);
}

.grade-pill.is-neg {
  background: rgba(251, 113, 133, 0.2);
  color: var(--accent-rose);
}

.grade-title {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-secondary);
}

.grade-delta {
  font-size: 11px;
  font-weight: 700;
  color: var(--text-secondary);
}

.grade-delta.is-pos {
  color: var(--accent-emerald);
}

.grade-delta.is-neg {
  color: var(--accent-rose);
}

.grade-meta {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-size: 10px;
  color: var(--text-secondary);
}

.rank-pill {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--text-primary);
}

.actual-rank-hint {
  font-size: 10px;
  color: var(--text-muted);
}

.team-toggle-btn {
  padding: 1px 6px;
  border-radius: 4px;
  border: 1px solid var(--border-strong);
  background: var(--border-subtle);
  color: #93c5fd;
  font-size: 10px;
  font-weight: 600;
  cursor: pointer;
}

.team-toggle-btn:hover {
  background: rgba(147, 197, 253, 0.14);
}

.backtest-team-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 4px;
  padding-top: 4px;
  border-top: 1px solid var(--border-subtle);
  max-height: 220px;
  overflow-y: auto;
}

.bt-row {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 10.5px;
  padding: 2px 4px;
  border-radius: 4px;
}

.bt-row.is-changed {
  background: rgba(52, 211, 153, 0.06);
}

.bt-rd {
  width: 22px;
  flex-shrink: 0;
  color: var(--text-muted);
  font-weight: 700;
}

.bt-pos {
  width: 26px;
  flex-shrink: 0;
  text-align: center;
  font-size: 9px;
  font-weight: 700;
  border-radius: 3px;
  padding: 0 2px;
}

.bt-pos.pos-0 { color: var(--accent-rose); background: rgba(251, 113, 133, 0.14); }
.bt-pos.pos-1 { color: var(--accent-emerald); background: rgba(52, 211, 153, 0.14); }
.bt-pos.pos-2 { color: var(--accent-sky); background: rgba(56, 189, 248, 0.14); }
.bt-pos.pos-3 { color: var(--accent-amber); background: rgba(251, 191, 36, 0.14); }
.bt-pos.pos-4 { color: var(--accent-violet); background: rgba(167, 139, 250, 0.14); }
.bt-pos.pos-5 { color: var(--text-secondary); background: rgba(148, 163, 184, 0.14); }

.bt-name {
  flex: 1;
  color: var(--text-primary);
}

.bt-diff-dot {
  color: var(--accent-emerald);
  font-size: 8px;
}

.bt-pts {
  font-size: 10px;
  color: var(--text-secondary);
  font-weight: 600;
}

.replay-options-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.opt-field {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 10px;
  color: var(--text-secondary);
}

.opt-r1 {
  flex: 1;
  min-width: 0;
}

.opt-label {
  font-weight: 700;
  color: var(--text-muted);
  text-transform: uppercase;
  font-size: 9.5px;
}

.opt-select {
  background: var(--bg-inset);
  color: var(--text-primary);
  border: 1px solid var(--border-strong);
  border-radius: 4px;
  padding: 2px 4px;
  font-size: 10.5px;
  min-width: 0;
  max-width: 100%;
  flex: 1;
}

.ctrl-btn {
  padding: 4px 8px;
  border-radius: var(--radius-md, 6px);
  background: var(--bg-inset, var(--bg-inset));
  border: 1px solid var(--border-strong, var(--border-strong));
  color: var(--text-primary, var(--text-primary));
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: background 120ms ease, border-color 120ms ease;
}

.ctrl-btn:hover:not(:disabled) {
  background: var(--bg-surface-hover, var(--bg-surface-hover));
  border-color: var(--border-strong);
}

.ctrl-btn.primary-ctrl {
  background: var(--accent-sky-bg);
  border-color: var(--accent-sky-border);
  color: var(--accent-sky);
}

.ctrl-btn.primary-ctrl:hover:not(:disabled) {
  background: rgba(47, 102, 144, 0.2);
  border-color: var(--accent-sky);
  color: var(--accent-sky);
}

.ctrl-btn:disabled {
  opacity: 0.42;
  cursor: not-allowed;
}

/* On-the-clock Actual Draft Pick Callout */
.actual-callout {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 5px 7px;
  border-radius: var(--radius-md, 6px);
  background: var(--accent-amber-bg, rgba(251, 191, 36, 0.11));
  border: 1px solid var(--accent-amber-border, rgba(251, 191, 36, 0.34));
  min-width: 0;
}

.actual-info {
  display: flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  flex: 1 1 auto;
}

.actual-label {
  font-size: 10px;
  font-weight: 600;
  color: var(--accent-amber, var(--accent-amber));
  white-space: nowrap;
  flex-shrink: 0;
}

.actual-name {
  font-size: 11px;
  font-weight: 700;
  color: var(--text-primary, var(--text-primary));
}

.keeper-tag {
  padding: 0 4px;
  border-radius: 3px;
  background: rgba(167, 139, 250, 0.2);
  border: 1px solid rgba(167, 139, 250, 0.35);
  color: var(--accent-violet);
  font-size: 9px;
  font-weight: 700;
  flex-shrink: 0;
}

.unmatched-tag {
  padding: 0 4px;
  border-radius: 3px;
  background: rgba(251, 113, 133, 0.18);
  border: 1px solid rgba(251, 113, 133, 0.35);
  color: var(--accent-rose);
  font-size: 9px;
  font-weight: 700;
  flex-shrink: 0;
  cursor: help;
}

.apply-actual-btn {
  padding: 3px 7px;
  border-radius: var(--radius-sm, 4px);
  background: rgba(251, 191, 36, 0.22);
  border: 1px solid rgba(251, 191, 36, 0.5);
  color: var(--accent-amber);
  font-size: 10.5px;
  font-weight: 700;
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  transition: background 120ms ease, border-color 120ms ease;
}

.apply-actual-btn:hover {
  background: rgba(251, 191, 36, 0.34);
  border-color: var(--accent-amber, var(--accent-amber));
}

/* Inline Paste / Upload Drawer */
.drawer {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px;
  border-radius: var(--radius-md, 6px);
  background: var(--bg-inset, var(--bg-inset));
  border: 1px solid var(--border-strong, var(--border-strong));
}

.drawer-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.drawer-title {
  font-size: 10.5px;
  font-weight: 700;
  color: var(--text-primary, var(--text-primary));
}

.drawer-hint {
  font-size: 9.5px;
  color: var(--text-muted, var(--text-muted));
}

.drawer-input,
.drawer-textarea {
  width: 100%;
  min-width: 0;
  padding: 5px 7px;
  border-radius: var(--radius-sm, 4px);
  background: var(--bg-canvas, var(--bg-canvas));
  border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.1));
  color: var(--text-primary, var(--text-primary));
  font-family: inherit;
  font-size: 11px;
  outline: none;
  resize: vertical;
}

.drawer-textarea {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 10px;
  line-height: 1.35;
}

.drawer-input:focus,
.drawer-textarea:focus {
  border-color: var(--accent-sky-border, rgba(56, 189, 248, 0.45));
}

.drawer-error {
  margin: 0;
  font-size: 10px;
  color: var(--accent-rose, var(--accent-rose));
}

.drawer-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.drawer-actions-right {
  display: flex;
  align-items: center;
  gap: 4px;
}

.hidden-file {
  display: none;
}

.drawer-btn {
  padding: 3px 7px;
  border-radius: var(--radius-sm, 4px);
  background: var(--bg-surface, var(--bg-surface));
  border: 1px solid var(--border-strong, var(--border-strong));
  color: var(--text-secondary, var(--text-secondary));
  font-size: 10.5px;
  font-weight: 600;
  cursor: pointer;
  white-space: nowrap;
  transition: color 120ms ease, background 120ms ease, border-color 120ms ease;
}

.drawer-btn:hover {
  color: var(--text-primary, var(--text-primary));
  background: var(--bg-surface-hover, var(--bg-surface-hover));
}

.drawer-btn.submit-btn {
  background: var(--accent-emerald-bg, rgba(52, 211, 153, 0.16));
  border-color: var(--accent-emerald-border, rgba(52, 211, 153, 0.42));
  color: var(--accent-emerald);
}

.drawer-btn.submit-btn:hover {
  background: rgba(52, 211, 153, 0.26);
  border-color: var(--accent-emerald, var(--accent-emerald));
  color: var(--accent-emerald);
}
</style>
