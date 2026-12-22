<script setup lang="ts">
import { computed } from 'vue';
import type { WatchlistEntry } from '../../shared/generated';

const props = withDefaults(
  defineProps<{
    watchlist?: WatchlistEntry[];
  }>(),
  {
    watchlist: () => [],
  }
);

const emit = defineEmits<{
  (e: 'mark-drafted', playerId: number, byMe: boolean): void;
}>();

const POS_NAMES = ['QB', 'RB', 'WR', 'TE', 'K', 'DST'] as const;
const POS_CLASSES = ['pos-qb', 'pos-rb', 'pos-wr', 'pos-te', 'pos-k', 'pos-dst'] as const;

const visibleEntries = computed(() => (props.watchlist || []).slice(0, 2));

function posLabel(posId: number): string {
  return POS_NAMES[posId] ?? 'FLEX';
}

function posClass(posId: number): string {
  return POS_CLASSES[posId] ?? 'pos-dst';
}

function formatDelta(spots: number): string {
  const n = Number.isFinite(spots) ? Math.round(spots) : 0;
  return n > 0 ? `+${n} vs Host` : `${n} vs Host`;
}

function clampPct(pct: number): number {
  const n = Number.isFinite(pct) ? Math.round(pct) : 0;
  return Math.min(100, Math.max(0, n));
}
</script>

<template>
  <section
    v-if="visibleEntries.length > 0"
    class="watchlist-strip"
    aria-label="Next Turn Watchlist"
  >
    <div class="wl-header">
      <span class="wl-title">NEXT-TURN SLEEPERS</span>
      <span class="wl-hint">Likely to survive</span>
    </div>

    <div class="wl-list">
      <div
        v-for="entry in visibleEntries"
        :key="entry.playerId"
        class="wl-row"
      >
        <div class="wl-id">
          <span class="pos-pill" :class="posClass(entry.posId)">
            {{ posLabel(entry.posId) }}
          </span>
          <span class="wl-name truncate" :title="entry.name">
            {{ entry.name }}
          </span>
          <span class="wl-team">{{ entry.team }}</span>
        </div>

        <div class="wl-metrics tabular">
          <span class="wl-surv">Mix {{ clampPct(entry.survivalMixedPct) }}%</span>
          <span
            class="wl-delta"
            :class="entry.boardDeltaSpots > 0 ? 'is-pos' : 'is-flat'"
          >
            {{ formatDelta(entry.boardDeltaSpots) }}
          </span>
          <button
            type="button"
            class="wl-taken-btn"
            :title="`Mark ${entry.name} taken`"
            :aria-label="`Mark ${entry.name} taken`"
            @click="emit('mark-drafted', entry.playerId, false)"
          >
            <svg
              width="11"
              height="11"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              stroke-width="2.4"
              stroke-linecap="round"
              stroke-linejoin="round"
              aria-hidden="true"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.watchlist-strip {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 6px 8px;
  border-radius: var(--radius-lg, 8px);
  background: var(--bg-surface, var(--bg-surface));
  border: 1px solid var(--border-subtle, var(--border-subtle));
  width: 100%;
  min-width: 0;
}

.wl-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
}

.wl-title {
  font-size: 9.5px;
  font-weight: 800;
  letter-spacing: 0.06em;
  color: var(--text-muted, var(--text-muted));
}

.wl-hint {
  font-size: 9.5px;
  color: var(--text-muted, var(--text-muted));
}

.wl-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.wl-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 3px 6px;
  border-radius: var(--radius-sm, 4px);
  background: var(--bg-inset, var(--bg-inset));
  border: 1px solid var(--border-subtle, var(--border-subtle));
  min-width: 0;
}

.wl-id {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1;
}

.wl-name {
  font-size: 11px;
  font-weight: 600;
  color: var(--text-primary, var(--text-primary));
}

.wl-team {
  font-size: 10px;
  color: var(--text-muted, var(--text-muted));
  flex-shrink: 0;
}

.wl-metrics {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  font-size: 10px;
}

.wl-surv {
  color: var(--accent-sky);
  font-weight: 600;
  white-space: nowrap;
}

.wl-delta {
  font-weight: 700;
  white-space: nowrap;
}

.wl-delta.is-pos {
  color: var(--accent-emerald);
}

.wl-delta.is-flat {
  color: var(--text-muted, var(--text-muted));
}

.wl-taken-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border-radius: 3px;
  background: transparent;
  color: var(--text-muted, var(--text-muted));
  border: 1px solid transparent;
  cursor: pointer;
  flex-shrink: 0;
  transition: color 120ms ease, background-color 120ms ease, border-color 120ms ease;
}

.wl-taken-btn:hover {
  color: var(--accent-rose);
  background: rgba(251, 113, 133, 0.12);
  border-color: rgba(251, 113, 133, 0.25);
}
</style>
