<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue';
import type { PlayerRecord } from '../../shared/generated';

const props = withDefaults(
  defineProps<{
    availablePlayers?: PlayerRecord[];
    canUndo?: boolean;
    totalPicks?: number;
  }>(),
  {
    availablePlayers: () => [],
    canUndo: false,
    totalPicks: 0,
  },
);

const emit = defineEmits<{
  (e: 'mark-drafted', playerId: number, byMe: boolean): void;
  (e: 'undo'): void;
  (e: 'reset'): void;
}>();

const POS_LABELS = ['QB', 'RB', 'WR', 'TE', 'K', 'DST'] as const;

const query = ref('');
const activeIndex = ref(0);
const confirmReset = ref(false);
const searchInputRef = ref<HTMLInputElement | null>(null);
let resetTimer: ReturnType<typeof setTimeout> | null = null;

function posLabel(posId: number): string {
  return POS_LABELS[posId] ?? 'UNK';
}

function posClass(posId: number): string {
  return `pos-${posLabel(posId).toLowerCase()}`;
}

function formatAdp(adp: number): string {
  if (!Number.isFinite(adp) || adp <= 0 || adp >= 900) return '—';
  return adp.toFixed(1);
}

function normalizeText(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function fuzzyScore(player: PlayerRecord, rawQuery: string): number {
  const normQuery = normalizeText(rawQuery);
  if (!normQuery) return 0;

  const normName = normalizeText(player.name);
  const normTeam = normalizeText(player.team);
  const normPos = posLabel(player.pos_id).toLowerCase();
  const combined = `${normName} ${normTeam} ${normPos}`;

  if (normName === normQuery) return 1000;
  if (normName.startsWith(normQuery)) return 850 - (normName.length - normQuery.length) * 0.5;

  const words = normName.split(' ');
  if (words.some((w) => w.startsWith(normQuery))) return 760;
  if (normName.includes(normQuery)) return 680;

  const tokens = normQuery.split(' ').filter(Boolean);
  if (tokens.length > 1) {
    const allMatch = tokens.every((tok) => combined.includes(tok));
    if (allMatch) return 620;
  } else if (normTeam === normQuery || normPos === normQuery) {
    return 540;
  }

  // Ordered subsequence fuzzy match against normalized name
  const compactQuery = normQuery.replace(/\s+/g, '');
  const compactName = normName.replace(/\s+/g, '');
  let qi = 0;
  let consecutive = 0;
  let maxConsecutive = 0;
  for (let ni = 0; ni < compactName.length && qi < compactQuery.length; ni += 1) {
    if (compactName[ni] === compactQuery[qi]) {
      qi += 1;
      consecutive += 1;
      if (consecutive > maxConsecutive) maxConsecutive = consecutive;
    } else {
      consecutive = 0;
    }
  }
  if (qi === compactQuery.length) {
    return 300 + maxConsecutive * 18 - (compactName.length - compactQuery.length) * 0.4;
  }

  return 0;
}

const matches = computed<PlayerRecord[]>(() => {
  const q = query.value.trim();
  if (!q) return [];

  const scored: Array<{ player: PlayerRecord; score: number }> = [];
  for (const player of props.availablePlayers) {
    const score = fuzzyScore(player, q);
    if (score > 0) {
      scored.push({ player, score });
    }
  }

  scored.sort((a, b) => {
    if (Math.abs(b.score - a.score) > 0.01) return b.score - a.score;
    return a.player.consensus_adp - b.player.consensus_adp;
  });

  return scored.slice(0, 6).map((entry) => entry.player);
});

watch(matches, (list) => {
  if (list.length === 0) {
    activeIndex.value = 0;
  } else if (activeIndex.value >= list.length) {
    activeIndex.value = 0;
  }
});

function selectPlayer(player: PlayerRecord, byMe: boolean): void {
  emit('mark-drafted', player.id, byMe);
  query.value = '';
  activeIndex.value = 0;
  searchInputRef.value?.focus();
}

function handleKeydown(event: KeyboardEvent): void {
  const list = matches.value;
  if (event.key === 'Escape') {
    if (query.value) {
      event.preventDefault();
      query.value = '';
      activeIndex.value = 0;
    }
    return;
  }
  if (list.length === 0) return;

  if (event.key === 'ArrowDown') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value + 1) % list.length;
  } else if (event.key === 'ArrowUp') {
    event.preventDefault();
    activeIndex.value = (activeIndex.value - 1 + list.length) % list.length;
  } else if (event.key === 'Enter') {
    event.preventDefault();
    const chosen = list[activeIndex.value] ?? list[0];
    if (chosen) {
      selectPlayer(chosen, event.shiftKey);
    }
  }
}

function clearResetTimer(): void {
  if (resetTimer !== null) {
    clearTimeout(resetTimer);
    resetTimer = null;
  }
}

function handleResetClick(): void {
  if (!confirmReset.value) {
    confirmReset.value = true;
    clearResetTimer();
    resetTimer = setTimeout(() => {
      confirmReset.value = false;
      resetTimer = null;
    }, 4000);
    return;
  }
  clearResetTimer();
  confirmReset.value = false;
  emit('reset');
}

function cancelResetConfirm(): void {
  if (confirmReset.value) {
    clearResetTimer();
    confirmReset.value = false;
  }
}

onBeforeUnmount(() => {
  clearResetTimer();
});
</script>

<template>
  <section class="manual-panel" aria-label="Manual Draft Controls">
    <div class="panel-header">
      <div class="title-group">
        <span class="panel-title">Manual Pick</span>
        <span class="pick-count" :title="`${totalPicks} total picks recorded`">
          {{ totalPicks }} picked
        </span>
      </div>
      <div class="header-actions">
        <button
          type="button"
          class="action-btn"
          :disabled="!canUndo"
          title="Undo last pick"
          @click="emit('undo')"
        >
          Undo
        </button>
        <button
          type="button"
          class="action-btn"
          :class="{ 'confirm-danger': confirmReset }"
          :title="confirmReset ? 'Click again to confirm reset' : 'Reset draft board'"
          @click="handleResetClick"
          @blur="cancelResetConfirm"
        >
          {{ confirmReset ? 'Confirm?' : 'Reset' }}
        </button>
      </div>
    </div>

    <div class="search-wrap">
      <input
        ref="searchInputRef"
        v-model="query"
        type="text"
        class="search-input"
        placeholder="Search player to mark drafted..."
        autocomplete="off"
        spellcheck="false"
        aria-label="Search player to mark drafted"
        @keydown="handleKeydown"
      />
      <button
        v-if="query.length > 0"
        type="button"
        class="clear-btn"
        aria-label="Clear search"
        @click="query = ''"
      >
        ×
      </button>
    </div>

    <div v-if="matches.length > 0" class="results-list" role="listbox">
      <div
        v-for="(player, idx) in matches"
        :key="player.id"
        class="result-row"
        :class="{ active: idx === activeIndex }"
        role="option"
        :aria-selected="idx === activeIndex"
        @mouseenter="activeIndex = idx"
      >
        <div class="player-info" @click="selectPlayer(player, false)">
          <span class="pos-pill" :class="posClass(player.pos_id)">
            {{ posLabel(player.pos_id) }}
          </span>
          <span class="player-name" :title="player.name">{{ player.name }}</span>
          <span class="player-meta">{{ player.team }}</span>
          <span class="player-adp">ADP {{ formatAdp(player.consensus_adp) }}</span>
        </div>
        <div class="row-actions">
          <button
            type="button"
            class="pick-btn taken-btn"
            title="Mark taken by opponent (Enter)"
            @click="selectPlayer(player, false)"
          >
            Taken
          </button>
          <button
            type="button"
            class="pick-btn me-btn"
            title="Drafted by Me (Shift+Enter)"
            @click="selectPlayer(player, true)"
          >
            Me
          </button>
        </div>
      </div>
    </div>

    <p v-else-if="query.trim().length > 0" class="empty-msg">
      No undrafted players match "{{ query.trim() }}".
    </p>

    <div class="kbd-hint">
      <span><kbd>Enter</kbd> Taken</span>
      <span class="dot">·</span>
      <span><kbd>Shift+Enter</kbd> Me</span>
      <span class="dot">·</span>
      <span><kbd>↑↓</kbd> Select</span>
    </div>
  </section>
</template>

<style scoped>
.manual-panel {
  background: var(--bg-surface);
  border: 1px solid #262c3a;
  border-radius: 10px;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  color: var(--text-primary);
  overflow-x: hidden;
}

.panel-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.title-group {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.panel-title {
  font-size: 11px;
  font-weight: 700;
  letter-spacing: 0.04em;
  text-transform: uppercase;
  color: var(--text-secondary);
}

.pick-count {
  font-size: 11px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
}

.header-actions {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.action-btn {
  appearance: none;
  border: 1px solid #2d3546;
  background: var(--bg-inset);
  color: var(--text-secondary);
  font-size: 11px;
  font-weight: 600;
  padding: 3px 8px;
  border-radius: 6px;
  cursor: pointer;
  line-height: 1.2;
  transition: background 0.12s ease, border-color 0.12s ease, color 0.12s ease;
}

.action-btn:hover:not(:disabled) {
  background: var(--bg-inset);
  border-color: #3d475e;
  color: var(--text-primary);
}

.action-btn:disabled {
  opacity: 0.4;
  cursor: not-allowed;
}

.action-btn.confirm-danger {
  background: rgba(239, 68, 68, 0.18);
  border-color: rgba(239, 68, 68, 0.55);
  color: #fca5a5;
}

.search-wrap {
  position: relative;
  display: flex;
  align-items: center;
  min-width: 0;
}

.search-input {
  width: 100%;
  min-width: 0;
  background: var(--bg-inset);
  border: 1px solid #2a3142;
  border-radius: 7px;
  color: var(--text-primary);
  font-size: 12px;
  padding: 7px 26px 7px 9px;
  outline: none;
  transition: border-color 0.12s ease;
}

.search-input::placeholder {
  color: var(--text-muted);
}

.search-input:focus {
  border-color: #4b5875;
}

.clear-btn {
  position: absolute;
  right: 5px;
  appearance: none;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font-size: 15px;
  line-height: 1;
  padding: 2px 5px;
  cursor: pointer;
}

.clear-btn:hover {
  color: var(--text-primary);
}

.results-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
  background: var(--bg-inset);
  border: 1px solid #262c3a;
  border-radius: 8px;
  padding: 4px;
}

.result-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  padding: 4px 5px;
  border-radius: 6px;
  min-width: 0;
  transition: background 0.1s ease;
}

.result-row.active {
  background: var(--bg-inset);
}

.player-info {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1 1 auto;
  cursor: pointer;
}

.pos-pill {
  font-size: 9px;
  font-weight: 700;
  letter-spacing: 0.03em;
  padding: 2px 4px;
  border-radius: 4px;
  border: 1px solid transparent;
  flex-shrink: 0;
  line-height: 1.1;
  text-align: center;
  min-width: 24px;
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
  font-size: 12px;
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
  flex: 1 1 auto;
}

.player-meta {
  font-size: 10px;
  color: var(--text-secondary);
  flex-shrink: 0;
}

.player-adp {
  font-size: 10px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.row-actions {
  display: flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}

.pick-btn {
  appearance: none;
  border-radius: 5px;
  font-size: 10px;
  font-weight: 700;
  padding: 3px 6px;
  cursor: pointer;
  line-height: 1.15;
  border: 1px solid transparent;
  transition: background 0.12s ease, border-color 0.12s ease;
}

.taken-btn {
  background: var(--bg-inset);
  border-color: #2e374a;
  color: var(--text-secondary);
}

.taken-btn:hover {
  background: var(--bg-inset);
  color: var(--text-primary);
}

.me-btn {
  background: rgba(16, 185, 129, 0.16);
  border-color: rgba(16, 185, 129, 0.45);
  color: var(--accent-emerald);
}

.me-btn:hover {
  background: rgba(16, 185, 129, 0.28);
  border-color: #10b981;
  color: var(--accent-emerald);
}

.empty-msg {
  margin: 0;
  font-size: 11px;
  color: var(--text-secondary);
  padding: 4px 2px;
}

.kbd-hint {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px;
  font-size: 10px;
  color: var(--text-muted);
}

.kbd-hint kbd {
  font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  font-size: 9px;
  background: var(--bg-inset);
  border: 1px solid #2a3142;
  border-radius: 3px;
  padding: 0 3px;
  color: var(--text-secondary);
}

.dot {
  color: #475569;
}
</style>
