<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
import HeaderBar from './components/HeaderBar.vue';
import RecommendationList from './components/RecommendationList.vue';
import NextTurnWatchlist from './components/NextTurnWatchlist.vue';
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
  dispose,
} = useDraftCockpit();

const setupOpen = ref(false);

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

    <RecommendationList
      :recommendations="evaluation?.recommendations ?? []"
      :is-evaluating="isEvaluating"
      @mark-drafted="markDrafted"
    />

    <NextTurnWatchlist
      :watchlist="evaluation?.nextTurnWatchlist ?? []"
      @mark-drafted="markDrafted"
    />

    <ManualControls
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
      @close="setupOpen = false"
      @apply-preset="applyPreset"
      @update-league="updateLeague"
      @update-user-slot="setUserSlot"
      @update-sim-config="updateSimConfig"
      @select-catalog="selectCatalog"
      @import-catalog="handleImportCatalog"
    />
  </main>
</template>

<style scoped>
.error-banner {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  padding: 6px 8px;
  border-radius: var(--radius-md, 6px);
  background: var(--accent-rose-bg, rgba(251, 113, 133, 0.14));
  border: 1px solid var(--accent-rose-border, rgba(251, 113, 133, 0.3));
  color: var(--accent-rose, #fb7185);
  font-size: 11px;
  line-height: 1.35;
}

.error-text {
  min-width: 0;
  word-break: break-word;
}

.error-dismiss {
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

.error-dismiss:hover {
  opacity: 0.8;
}
</style>
