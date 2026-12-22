<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import HeaderBar from './components/HeaderBar.vue';
import RecommendationList from './components/RecommendationList.vue';
import NextTurnWatchlist from './components/NextTurnWatchlist.vue';
import ReplayBar from './components/ReplayBar.vue';
import ManualControls from './components/ManualControls.vue';
import RosterDrawer from './components/RosterDrawer.vue';
import RecentPicks from './components/RecentPicks.vue';
import SetupModal from './components/SetupModal.vue';
import { useDraftCockpit } from './useDraftCockpit';

const {
  platform,
  engineMode,
  evalLatencyMs,
  isEvaluating,
  errorBanner,
  activeCatalogId,
  catalog,
  catalogOptions,
  catalogLabel,
  catalogAge,
  league,
  presets,
  draftState,
  simConfig,
  evaluation,
  sleeperStatus,
  sleeperDraftId,
  sleeperPicksObserved,
  espnConnected,
  unmatchedNotices,
  replaySession,
  actualUserPick,
  backtestGrade,
  isAutoBacktesting,
  availablePlayers,
  myRoster,
  recentPicks,
  canUndo,
  totalPicks,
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
} = useDraftCockpit();

const setupOpen = ref(false);
const activeTab = ref<'draft' | 'replay'>('draft');

onMounted(() => {
  void init();
});

onUnmounted(() => {
  dispose();
});

function handleImportCatalog(filename: string, rawText: string): void {
  void importCatalogFile(filename, rawText).catch((err) => {
    errorBanner.value = err instanceof Error ? err.message : String(err);
  });
}

function handleConnectSleeper(draftIdOrUrl: string): void {
  void connectSleeper(draftIdOrUrl).catch((err) => {
    errorBanner.value = err instanceof Error ? err.message : String(err);
  });
}
</script>

<template>
  <main class="cockpit-shell">
    <HeaderBar
      :platform="platform"
      :engine-mode="engineMode"
      :eval-latency-ms="evalLatencyMs"
      :is-evaluating="isEvaluating"
      :catalog-label="catalogLabel"
      :catalog-age="catalogAge"
      :catalog-options="catalogOptions"
      :active-catalog-id="activeCatalogId"
      :current-round="evaluation?.currentRound ?? 1"
      :current-pick-no="evaluation?.currentPickNo ?? 1"
      :on-the-clock="evaluation?.onTheClock ?? false"
      :next-user-pick-no="evaluation?.nextUserPickNo ?? null"
      :picks-until-user="evaluation?.picksUntilUser ?? 0"
      :league-name="league.name"
      @open-setup="setupOpen = true"
      @select-catalog="selectCatalog"
    />

    <nav class="mode-tabs" aria-label="Workspace View">
      <button
        type="button"
        class="mode-tab"
        :class="{ 'mode-tab--active': activeTab === 'draft' }"
        @click="activeTab = 'draft'"
      >
        Live Draft
      </button>
      <button
        type="button"
        class="mode-tab"
        :class="{ 'mode-tab--active': activeTab === 'replay' }"
        @click="activeTab = 'replay'"
      >
        Replay Lab
        <span v-if="replaySession?.active" class="mode-tab-dot" aria-hidden="true" />
      </button>
    </nav>

    <div v-if="errorBanner" class="error-banner" role="alert">
      <span class="error-text">{{ errorBanner }}</span>
      <button
        type="button"
        class="error-dismiss"
        aria-label="Dismiss error"
        @click="errorBanner = null"
      >
        ✕
      </button>
    </div>

    <div
      v-for="notice in unmatchedNotices.slice(0, 3)"
      :key="notice.pickNo"
      class="unmatched-toast"
      role="status"
    >
      <span class="unmatched-text">
        <strong>Unmatched #{{ notice.pickNo }}:</strong>
        {{ notice.rawPlayerName || (notice.externalId ? `ESPN ID ${notice.externalId}` : 'Unknown') }}
        <template v-if="notice.rawPos || notice.rawTeam">
          ({{ [notice.rawPos, notice.rawTeam].filter(Boolean).join(' · ') }})
        </template>
      </span>
      <button
        type="button"
        class="toast-dismiss"
        :aria-label="`Dismiss unmatched pick ${notice.pickNo}`"
        @click="dismissUnmatched(notice.pickNo)"
      >
        ✕
      </button>
    </div>
    <div v-if="unmatchedNotices.length > 3" class="unmatched-toast" role="status">
      <span class="unmatched-text">
        +{{ unmatchedNotices.length - 3 }} more unmatched picks
      </span>
      <button
        type="button"
        class="toast-dismiss"
        aria-label="Clear all unmatched picks"
        @click="[...unmatchedNotices].forEach((n) => dismissUnmatched(n.pickNo))"
      >
        Clear all
      </button>
    </div>

    <ReplayBar
      v-if="activeTab === 'replay'"
      :session="replaySession"
      :actual-user-pick="actualUserPick"
      :backtest-grade="backtestGrade"
      :is-auto-backtesting="isAutoBacktesting"
      :on-the-clock="evaluation?.onTheClock ?? false"
      :host-rankings-count="draftState.hostBoardOrder.length"
      :user-slot="draftState.userSlot"
      :num-teams="league.num_teams"
      :available-players="availablePlayers"
      @load-recap="loadReplayRecap"
      @load-bundled-pro-am="loadBundledProAmDraft"
      @load-host-rankings="loadEspnHostRankings"
      @set-mode="setReplayMode"
      @set-replay-seat="setReplaySeat"
      @step-one="stepReplayOne"
      @jump-to-user="jumpReplayToUser"
      @take-actual-pick="takeActualReplayPick"
      @auto-backtest="autoSimFullBacktest"
      @clear-replay="clearReplay"
    />

    <RecommendationList
      :recommendations="evaluation?.recommendations ?? []"
      :is-evaluating="isEvaluating"
      :catalog-players="catalog?.players ?? []"
      :host-board-order="draftState.hostBoardOrder"
      @mark-drafted="markDrafted"
    />

    <NextTurnWatchlist
      v-if="activeTab === 'draft'"
      :watchlist="evaluation?.nextTurnWatchlist ?? []"
      @mark-drafted="markDrafted"
    />

    <ManualControls
      v-if="activeTab === 'draft'"
      :available-players="availablePlayers"
      :can-undo="canUndo"
      :total-picks="totalPicks"
      @mark-drafted="markDrafted"
      @undo="undoLast"
      @reset="resetAll"
    />

    <RosterDrawer
      :roster="myRoster"
      :slots="league.roster_slots"
      :user-slot="draftState.userSlot"
      :num-teams="league.num_teams"
    />

    <RecentPicks :picks="recentPicks" @undo="undoLast" />

    <SetupModal
      :open="setupOpen"
      :league="league"
      :presets="presets"
      :user-slot="draftState.userSlot"
      :sim-config="simConfig"
      :catalog-players="catalog?.players ?? []"
      :catalog-options="catalogOptions"
      :active-catalog-id="activeCatalogId"
      :sleeper-status="sleeperStatus"
      :sleeper-draft-id="sleeperDraftId"
      :sleeper-picks-observed="sleeperPicksObserved"
      :espn-connected="espnConnected"
      @close="setupOpen = false"
      @apply-preset="applyPreset"
      @update-league="updateLeague"
      @update-user-slot="setUserSlot"
      @update-sim-config="updateSimConfig"
      @select-catalog="selectCatalog"
      @import-catalog="handleImportCatalog"
      @connect-sleeper="handleConnectSleeper"
      @disconnect-sleeper="disconnectSleeper"
    />
  </main>
</template>

<style scoped>
.mode-tabs {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 4px;
  padding: 4px;
  border-radius: var(--radius-md);
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
}

.mode-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  padding: 6px 10px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  transition: background 140ms ease, color 140ms ease, box-shadow 140ms ease;
}

.mode-tab:hover {
  color: var(--text-primary);
}

.mode-tab--active {
  background: var(--bg-surface);
  color: var(--text-primary);
  box-shadow: 0 1px 3px rgba(28, 25, 23, 0.08);
}

.mode-tab-dot {
  width: 6px;
  height: 6px;
  border-radius: 999px;
  background: var(--accent-emerald);
}

.error-banner {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--radius-md);
  background: var(--accent-rose-bg);
  border: 1px solid var(--accent-rose-border);
  color: var(--accent-rose);
  font-size: 11px;
  line-height: 1.35;
}

.error-text,
.unmatched-text {
  min-width: 0;
  word-break: break-word;
}

.unmatched-toast {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: 8px 10px;
  border-radius: var(--radius-md);
  background: var(--accent-amber-bg);
  border: 1px solid var(--accent-amber-border);
  color: var(--accent-amber);
  font-size: 11px;
  line-height: 1.35;
}

.error-dismiss,
.toast-dismiss {
  appearance: none;
  border: none;
  background: transparent;
  color: inherit;
  cursor: pointer;
  padding: 0 2px;
  font-size: 11px;
  line-height: 1;
  flex-shrink: 0;
}

.error-dismiss:hover,
.toast-dismiss:hover {
  opacity: 0.8;
}
</style>
