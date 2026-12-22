<script setup lang="ts">
import { computed, ref } from 'vue';
import type { PlayerRecord, RosterSlots } from '../../shared/generated';

export interface RosterEntry {
  player: PlayerRecord;
  round: number;
  isKeeper: boolean;
}

interface SlotRow {
  key: string;
  slotLabel: string;
  entry: RosterEntry | null;
}

interface ByeCollision {
  week: number;
  count: number;
  summary: string;
}

const props = withDefaults(
  defineProps<{
    roster?: RosterEntry[];
    slots?: RosterSlots;
    userSlot?: number;
    numTeams?: number;
  }>(),
  {
    roster: () => [],
    slots: () => ({
      qb: 1,
      rb: 2,
      wr: 2,
      te: 1,
      flex: 1,
      superflex: 0,
      k: 1,
      dst: 1,
      bench: 7,
    }),
    userSlot: 0,
    numTeams: 12,
  },
);

const POS_LABELS = ['QB', 'RB', 'WR', 'TE', 'K', 'DST'] as const;
const isOpen = ref(false);

function posLabel(posId: number): string {
  return POS_LABELS[posId] ?? 'UNK';
}

function posClass(posId: number): string {
  return `pos-${posLabel(posId).toLowerCase()}`;
}

const totalCapacity = computed(() => {
  const s = props.slots;
  return s.qb + s.rb + s.wr + s.te + s.flex + s.superflex + s.k + s.dst + s.bench;
});

const layout = computed<{
  starters: SlotRow[];
  bench: SlotRow[];
  openLabels: string[];
}>(() => {
  const s = props.slots;
  // Sort roster so earlier/stronger picks (lower ADP, then earlier round) claim starter slots first
  const remaining = [...props.roster].sort((a, b) => {
    if (a.player.consensus_adp !== b.player.consensus_adp) {
      return a.player.consensus_adp - b.player.consensus_adp;
    }
    return a.round - b.round;
  });

  const takeFirst = (allowedPos: number[]): RosterEntry | null => {
    const idx = remaining.findIndex((item) => allowedPos.includes(item.player.pos_id));
    if (idx === -1) return null;
    const [picked] = remaining.splice(idx, 1);
    return picked ?? null;
  };

  const starters: SlotRow[] = [];
  const openCounts: Array<{ label: string; count: number }> = [];

  const pushSlots = (label: string, count: number, allowedPos: number[]) => {
    let missing = 0;
    for (let i = 0; i < count; i += 1) {
      const entry = takeFirst(allowedPos);
      if (!entry) missing += 1;
      starters.push({
        key: `${label}-${i}`,
        slotLabel: count > 1 ? `${label}${i + 1}` : label,
        entry,
      });
    }
    if (missing > 0) {
      openCounts.push({ label, count: missing });
    }
  };

  pushSlots('QB', s.qb, [0]);
  pushSlots('RB', s.rb, [1]);
  pushSlots('WR', s.wr, [2]);
  pushSlots('TE', s.te, [3]);
  pushSlots('FLEX', s.flex, [1, 2, 3]);
  pushSlots('SFLEX', s.superflex, [0, 1, 2, 3]);
  pushSlots('K', s.k, [4]);
  pushSlots('DST', s.dst, [5]);

  const benchCount = Math.max(s.bench, remaining.length);
  const bench: SlotRow[] = [];
  for (let i = 0; i < benchCount; i += 1) {
    bench.push({
      key: `BN-${i}`,
      slotLabel: `BN${i + 1}`,
      entry: remaining[i] ?? null,
    });
  }

  const openLabels = openCounts.map((o) => (o.count > 1 ? `${o.label}×${o.count}` : o.label));
  return { starters, bench, openLabels };
});

const byeCollisions = computed<ByeCollision[]>(() => {
  const byWeek = new Map<number, RosterEntry[]>();
  for (const row of layout.value.starters) {
    if (!row.entry) continue;
    const week = row.entry.player.bye_week;
    if (!week || week <= 0) continue;
    const list = byWeek.get(week) ?? [];
    list.push(row.entry);
    byWeek.set(week, list);
  }

  const collisions: ByeCollision[] = [];
  for (const [week, entries] of byWeek.entries()) {
    if (entries.length >= 2) {
      const posCounts = new Map<string, number>();
      for (const e of entries) {
        const lbl = posLabel(e.player.pos_id);
        posCounts.set(lbl, (posCounts.get(lbl) ?? 0) + 1);
      }
      const parts = Array.from(posCounts.entries()).map(([p, c]) => (c > 1 ? `${c}${p}` : p));
      collisions.push({
        week,
        count: entries.length,
        summary: `W${week} (${parts.join('/')})`,
      });
    }
  }

  return collisions.sort((a, b) => b.count - a.count || a.week - b.week);
});

const openSummaryText = computed(() => {
  const open = layout.value.openLabels;
  if (open.length === 0) return 'Starters filled';
  return `Open: ${open.join(', ')}`;
});

const filledBenchCount = computed(
  () => layout.value.bench.filter((row) => row.entry !== null).length,
);
</script>

<template>
  <section class="drawer-panel" aria-label="My Roster Drawer">
    <button
      type="button"
      class="drawer-header"
      :aria-expanded="isOpen"
      @click="isOpen = !isOpen"
    >
      <div class="header-left">
        <span class="chevron" :class="{ open: isOpen }">▸</span>
        <span class="drawer-title">
          My Roster
          <span class="count-num">({{ roster.length }}/{{ totalCapacity }})</span>
        </span>
        <span class="slot-chip">S{{ userSlot + 1 }}/{{ numTeams }}</span>
      </div>
      <div class="header-right">
        <span
          v-if="byeCollisions.length > 0"
          class="bye-warn-pill"
          :title="byeCollisions.map((b) => b.summary).join(', ')"
        >
          Bye ×{{ byeCollisions.length }}
        </span>
        <span
          class="open-summary"
          :class="{ complete: layout.openLabels.length === 0 }"
          :title="openSummaryText"
        >
          {{ openSummaryText }}
        </span>
      </div>
    </button>

    <div v-if="isOpen" class="drawer-body">
      <div v-if="byeCollisions.length > 0" class="bye-banner">
        <span class="bye-banner-label">Starter Bye Overlap:</span>
        <span class="bye-banner-items">
          {{ byeCollisions.map((b) => b.summary).join(' · ') }}
        </span>
      </div>

      <div class="section-label">Starters</div>
      <div class="slot-list">
        <div
          v-for="row in layout.starters"
          :key="row.key"
          class="slot-row"
          :class="{ empty: !row.entry }"
        >
          <span class="slot-tag">{{ row.slotLabel }}</span>

          <template v-if="row.entry">
            <span class="pos-pill" :class="posClass(row.entry.player.pos_id)">
              {{ posLabel(row.entry.player.pos_id) }}
            </span>
            <span class="player-name" :title="row.entry.player.name">
              {{ row.entry.player.name }}
            </span>
            <span v-if="row.entry.isKeeper" class="keeper-badge" title="Keeper">K</span>
            <span class="meta-chip">{{ row.entry.player.team }}</span>
            <span class="meta-chip bye-chip">W{{ row.entry.player.bye_week }}</span>
            <span class="round-chip">R{{ row.entry.round }}</span>
          </template>

          <template v-else>
            <span class="empty-slot-label">Open starter need</span>
          </template>
        </div>
      </div>

      <div class="section-label bench-header">
        <span>Bench</span>
        <span class="bench-count">{{ filledBenchCount }}/{{ slots.bench }}</span>
      </div>
      <div class="slot-list">
        <div
          v-for="row in layout.bench"
          :key="row.key"
          class="slot-row bench-row"
          :class="{ empty: !row.entry }"
        >
          <span class="slot-tag">{{ row.slotLabel }}</span>

          <template v-if="row.entry">
            <span class="pos-pill" :class="posClass(row.entry.player.pos_id)">
              {{ posLabel(row.entry.player.pos_id) }}
            </span>
            <span class="player-name" :title="row.entry.player.name">
              {{ row.entry.player.name }}
            </span>
            <span v-if="row.entry.isKeeper" class="keeper-badge" title="Keeper">K</span>
            <span class="meta-chip">{{ row.entry.player.team }}</span>
            <span class="meta-chip bye-chip">W{{ row.entry.player.bye_week }}</span>
            <span class="round-chip">R{{ row.entry.round }}</span>
          </template>

          <template v-else>
            <span class="empty-bench-label">—</span>
          </template>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.drawer-panel {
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
  flex-direction: column;
  gap: 3px;
  cursor: pointer;
  text-align: left;
  transition: background 0.12s ease;
}

.drawer-header:hover {
  background: var(--bg-inset);
}

.header-left {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.chevron {
  font-size: 11px;
  color: var(--text-secondary);
  display: inline-block;
  transition: transform 0.14s ease;
  flex-shrink: 0;
}

.chevron.open {
  transform: rotate(90deg);
}

.drawer-title {
  font-size: 12px;
  font-weight: 700;
  color: var(--text-primary);
  white-space: nowrap;
}

.count-num {
  color: var(--text-secondary);
  font-weight: 600;
  font-variant-numeric: tabular-nums;
}

.slot-chip {
  margin-left: auto;
  font-size: 10px;
  font-weight: 600;
  color: var(--text-secondary);
  background: var(--bg-inset);
  border: 1px solid #262c3a;
  border-radius: 4px;
  padding: 1px 5px;
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.header-right {
  display: flex;
  align-items: center;
  gap: 6px;
  padding-left: 14px;
  min-width: 0;
}

.open-summary {
  font-size: 11px;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.open-summary.complete {
  color: var(--accent-emerald);
}

.bye-warn-pill {
  font-size: 10px;
  font-weight: 700;
  color: var(--accent-amber);
  background: rgba(245, 158, 11, 0.14);
  border: 1px solid rgba(245, 158, 11, 0.35);
  border-radius: 4px;
  padding: 1px 5px;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
}

.drawer-body {
  border-top: 1px solid #262c3a;
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  background: var(--bg-inset);
}

.bye-banner {
  background: rgba(245, 158, 11, 0.12);
  border: 1px solid rgba(245, 158, 11, 0.3);
  border-radius: 6px;
  padding: 5px 7px;
  font-size: 11px;
  color: var(--accent-amber);
  display: flex;
  flex-wrap: wrap;
  gap: 4px;
}

.bye-banner-label {
  font-weight: 700;
}

.bye-banner-items {
  font-variant-numeric: tabular-nums;
}

.section-label {
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.05em;
  text-transform: uppercase;
  color: var(--text-muted);
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.bench-header {
  margin-top: 4px;
}

.bench-count {
  font-variant-numeric: tabular-nums;
}

.slot-list {
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.slot-row {
  display: flex;
  align-items: center;
  gap: 5px;
  padding: 4px 6px;
  border-radius: 6px;
  background: var(--bg-inset);
  border: 1px solid #222836;
  min-width: 0;
}

.slot-row.empty {
  border-style: dashed;
  border-color: rgba(245, 158, 11, 0.32);
  background: rgba(245, 158, 11, 0.04);
}

.slot-row.bench-row.empty {
  border-color: #202634;
  background: var(--bg-inset);
}

.slot-tag {
  font-size: 10px;
  font-weight: 700;
  color: var(--text-secondary);
  width: 34px;
  flex-shrink: 0;
  font-variant-numeric: tabular-nums;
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

.keeper-badge {
  font-size: 9px;
  font-weight: 800;
  color: var(--accent-amber);
  background: rgba(245, 158, 11, 0.18);
  border: 1px solid rgba(245, 158, 11, 0.4);
  border-radius: 3px;
  padding: 0 4px;
  line-height: 1.3;
  flex-shrink: 0;
}

.meta-chip {
  font-size: 10px;
  color: var(--text-secondary);
  flex-shrink: 0;
}

.bye-chip {
  font-variant-numeric: tabular-nums;
  color: var(--text-muted);
}

.round-chip {
  font-size: 10px;
  color: var(--text-muted);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.empty-slot-label {
  font-size: 11px;
  color: #d97706;
  font-style: italic;
}

.empty-bench-label {
  font-size: 11px;
  color: #475569;
}
</style>
