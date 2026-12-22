<script setup lang="ts">
import { computed, ref } from 'vue';

export interface RecentPickItem {
  pickNo: number;
  round: number;
  teamSlot: number;
  playerName: string;
  posId: number;
  team: string;
  isKeeper: boolean;
  isUser: boolean;
}

const props = withDefaults(
  defineProps<{
    picks?: RecentPickItem[];
  }>(),
  {
    picks: () => [],
  },
);

const emit = defineEmits<{
  (e: 'undo'): void;
}>();

const POS_LABELS = ['QB', 'RB', 'WR', 'TE', 'K', 'DST'] as const;
const isOpen = ref(false);

function posLabel(posId: number): string {
  return POS_LABELS[posId] ?? 'UNK';
}

function posClass(posId: number): string {
  return `pos-${posLabel(posId).toLowerCase()}`;
}

const recentEight = computed<RecentPickItem[]>(() =>
  [...props.picks].sort((a, b) => b.pickNo - a.pickNo).slice(0, 8),
);

const latestPick = computed<RecentPickItem | null>(() => recentEight.value[0] ?? null);
</script>

<template>
  <section class="recent-panel" aria-label="Recent Picks Log">
    <button
      type="button"
      class="drawer-header"
      :aria-expanded="isOpen"
      @click="isOpen = !isOpen"
    >
      <div class="header-left">
        <span class="chevron" :class="{ open: isOpen }">▸</span>
        <span class="drawer-title">
          Recent Picks
          <span class="count-num">({{ picks.length }})</span>
        </span>
      </div>
      <span v-if="latestPick" class="latest-preview" :title="latestPick.playerName">
        R{{ latestPick.round }}·#{{ latestPick.pickNo }} {{ latestPick.playerName }}
      </span>
      <span v-else class="latest-preview empty-preview">No picks yet</span>
    </button>

    <div v-if="isOpen" class="drawer-body">
      <div v-if="recentEight.length === 0" class="empty-state">
        No picks recorded yet.
      </div>

      <div v-else class="pick-list">
        <div
          v-for="(pick, idx) in recentEight"
          :key="`${pick.pickNo}-${pick.playerName}`"
          class="pick-row"
          :class="{ 'is-user': pick.isUser }"
        >
          <span class="pick-label">R{{ pick.round }}·#{{ pick.pickNo }}</span>
          <span class="team-badge" :class="pick.isUser ? 'badge-me' : 'badge-opp'">
            {{ pick.isUser ? 'ME' : `T${pick.teamSlot + 1}` }}
          </span>
          <span class="pos-pill" :class="posClass(pick.posId)">
            {{ posLabel(pick.posId) }}
          </span>
          <span class="player-name" :title="pick.playerName">
            {{ pick.playerName }}
          </span>
          <span v-if="pick.isKeeper" class="keeper-badge" title="Keeper">K</span>
          <span v-else class="nfl-team">{{ pick.team }}</span>
          <button
            v-if="idx === 0"
            type="button"
            class="undo-chip"
            title="Undo latest pick"
            @click="emit('undo')"
          >
            Undo
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.recent-panel {
  background: var(--bg-surface);
  border: 1px solid #262c3a;
  border-radius: 10px;
  color: var(--text-primary);
  overflow: hidden;
}

.drawer-header {
  width: 100%;
  appearance: none;
  border: none;
  background: transparent;
  color: inherit;
  padding: 8px 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  cursor: pointer;
  text-align: left;
  min-width: 0;
  transition: background 0.12s ease;
}

.drawer-header:hover {
  background: var(--bg-inset);
}

.header-left {
  display: flex;
  align-items: center;
  gap: 5px;
  flex-shrink: 0;
}

.chevron {
  font-size: 11px;
  color: var(--text-secondary);
  display: inline-block;
  transition: transform 0.14s ease;
}

.chevron.open {
  transform: rotate(90deg);
}

.drawer-title {
  font-size: 12px;
  font-weight: 700;
  color: var(--text-primary);
}

.count-num {
  color: var(--text-secondary);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.latest-preview {
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  font-variant-numeric: tabular-nums;
}

.empty-preview {
  color: var(--text-muted);
}

.drawer-body {
  border-top: 1px solid #262c3a;
  padding: 6px 8px 8px;
  background: var(--bg-inset);
}

.empty-state {
  font-size: 11px;
  color: var(--text-muted);
  padding: 4px 2px;
}

.pick-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.pick-row {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 4px 6px;
  border-radius: 6px;
  background: var(--bg-inset);
  border: 1px solid #222836;
  min-width: 0;
}

.pick-row.is-user {
  border-color: rgba(16, 185, 129, 0.3);
  background: rgba(16, 185, 129, 0.05);
}

.pick-label {
  font-size: 10px;
  font-weight: 600;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
  min-width: 38px;
}

.team-badge {
  font-size: 9px;
  font-weight: 700;
  padding: 1px 4px;
  border-radius: 4px;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
  min-width: 24px;
  text-align: center;
}

.badge-me {
  background: rgba(16, 185, 129, 0.18);
  color: var(--accent-emerald);
  border: 1px solid rgba(16, 185, 129, 0.4);
}

.badge-opp {
  background: var(--bg-hero);
  color: var(--text-secondary);
  border: 1px solid #2b3345;
}

.pos-pill {
  font-size: 9px;
  font-weight: 700;
  padding: 1px 4px;
  border-radius: 4px;
  border: 1px solid transparent;
  flex-shrink: 0;
  min-width: 24px;
  text-align: center;
}

.pos-qb {
  background: rgba(244, 114, 182, 0.14);
  color: #f472b6;
  border-color: rgba(244, 114, 182, 0.28);
}

.pos-rb {
  background: rgba(52, 211, 153, 0.14);
  color: var(--accent-emerald);
  border-color: rgba(52, 211, 153, 0.28);
}

.pos-wr {
  background: rgba(96, 165, 250, 0.14);
  color: #60a5fa;
  border-color: rgba(96, 165, 250, 0.28);
}

.pos-te {
  background: rgba(251, 191, 36, 0.14);
  color: var(--accent-amber);
  border-color: rgba(251, 191, 36, 0.28);
}

.pos-k {
  background: rgba(167, 139, 250, 0.14);
  color: var(--accent-violet);
  border-color: rgba(167, 139, 250, 0.28);
}

.pos-dst {
  background: rgba(148, 163, 184, 0.16);
  color: var(--text-secondary);
  border-color: rgba(148, 163, 184, 0.3);
}

.player-name {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  flex: 1 1 auto;
}

.nfl-team {
  font-size: 10px;
  color: var(--text-muted);
  flex-shrink: 0;
}

.keeper-badge {
  font-size: 9px;
  font-weight: 800;
  color: var(--accent-amber);
  background: rgba(245, 158, 11, 0.18);
  border: 1px solid rgba(245, 158, 11, 0.4);
  border-radius: 3px;
  padding: 0 4px;
  flex-shrink: 0;
}

.undo-chip {
  appearance: none;
  border: 1px solid #333c50;
  background: var(--bg-inset);
  color: var(--text-secondary);
  font-size: 10px;
  font-weight: 600;
  padding: 2px 6px;
  border-radius: 5px;
  cursor: pointer;
  flex-shrink: 0;
  transition: background 0.12s ease, color 0.12s ease;
}

.undo-chip:hover {
  background: var(--bg-inset);
  color: var(--text-primary);
}
</style>
