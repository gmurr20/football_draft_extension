<script setup lang="ts">
import { computed } from 'vue';
import type {
  PlayerRecord,
  RecommendationCard as RecommendationCardDto,
} from '../../shared/generated';
import RecommendationCard from './RecommendationCard.vue';

const props = withDefaults(
  defineProps<{
    recommendations?: RecommendationCardDto[];
    isEvaluating?: boolean;
    catalogPlayers?: PlayerRecord[];
    hostBoardOrder?: number[];
  }>(),
  {
    recommendations: () => [],
    isEvaluating: false,
    catalogPlayers: () => [],
    hostBoardOrder: () => [],
  }
);

const myRankById = computed<Map<number, number>>(() => {
  const map = new Map<number, number>();
  const sorted = [...props.catalogPlayers].sort(
    (a, b) => a.consensus_adp - b.consensus_adp || a.id - b.id
  );
  for (let i = 0; i < sorted.length; i++) {
    map.set(sorted[i].id, i + 1);
  }
  return map;
});

const espnRankById = computed<Map<number, number>>(() => {
  const map = new Map<number, number>();
  for (let i = 0; i < props.hostBoardOrder.length; i++) {
    const pid = props.hostBoardOrder[i];
    if (!map.has(pid)) {
      map.set(pid, i + 1);
    }
  }
  return map;
});

function computeTier(myRank: number | null): number | null {
  if (myRank === null) return null;
  if (myRank <= 12) return 1;
  if (myRank <= 28) return 2;
  if (myRank <= 52) return 3;
  if (myRank <= 88) return 4;
  if (myRank <= 135) return 5;
  return 6;
}

const emit = defineEmits<{
  (e: 'mark-drafted', playerId: number, byMe: boolean): void;
}>();

/**
 * Enforce strict 3-card contract sorted descending by expectedLineupPts.
 */
const sortedTopThree = computed<RecommendationCardDto[]>(() => {
  if (!props.recommendations || props.recommendations.length === 0) {
    return [];
  }
  return [...props.recommendations]
    .sort((a, b) => {
      const ptsA = Number.isFinite(a.expectedLineupPts) ? a.expectedLineupPts : -Infinity;
      const ptsB = Number.isFinite(b.expectedLineupPts) ? b.expectedLineupPts : -Infinity;
      return ptsB - ptsA;
    })
    .slice(0, 3)
    .map((card, idx) => ({
      ...card,
      rank: idx + 1,
    }));
});

const skeletonSlots = computed<number[]>(() => {
  const missing = Math.max(0, 3 - sortedTopThree.value.length);
  const startRank = sortedTopThree.value.length + 1;
  return Array.from({ length: missing }, (_, i) => startRank + i);
});

function handleMarkDrafted(playerId: number, byMe: boolean): void {
  emit('mark-drafted', playerId, byMe);
}
</script>

<template>
  <section
    class="rec-list"
    :class="{ 'is-evaluating': props.isEvaluating && sortedTopThree.length > 0 }"
    aria-label="Top 3 Draft Recommendations"
  >
    <RecommendationCard
      v-for="card in sortedTopThree"
      :key="`${card.rank}-${card.playerId}`"
      :card="card"
      :my-rank="myRankById.get(card.playerId) ?? null"
      :espn-rank="espnRankById.get(card.playerId) ?? null"
      :tier="computeTier(myRankById.get(card.playerId) ?? null)"
      @mark-drafted="handleMarkDrafted"
    />

    <article
      v-for="slotRank in skeletonSlots"
      :key="`skel-${slotRank}`"
      class="rec-skeleton"
      :class="{ 'is-hero': slotRank === 1 }"
      aria-busy="true"
      aria-label="Calculating recommendation"
    >
      <div class="skel-row">
        <span class="skel-pill rank-skel">#{{ slotRank }}</span>
        <span class="skel-line w-45"></span>
        <span class="skel-line w-22 ml-auto"></span>
      </div>
      <div class="skel-well">
        <span class="skel-line w-70"></span>
        <span class="skel-line w-55"></span>
      </div>
      <div class="skel-row">
        <span class="skel-line w-35"></span>
        <span class="skel-line w-48"></span>
      </div>
      <div class="skel-row">
        <span class="skel-line w-60"></span>
        <span class="skel-btn-group">
          <span class="skel-btn"></span>
          <span class="skel-btn"></span>
        </span>
      </div>
    </article>
  </section>
</template>

<style scoped>
.rec-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
  width: 100%;
  transition: opacity 140ms ease;
}

.rec-list.is-evaluating {
  opacity: 0.88;
}

.rec-skeleton {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 8px 9px;
  min-height: 170px;
  border-radius: var(--radius-lg, 8px);
  background: var(--bg-surface, var(--bg-surface));
  border: 1px solid var(--border-subtle, var(--border-subtle));
}

.rec-skeleton.is-hero {
  background: var(--bg-hero, var(--bg-hero));
  border-color: rgba(52, 211, 153, 0.22);
}

.skel-row {
  display: flex;
  align-items: center;
  gap: 6px;
}

.skel-well {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 6px 7px;
  border-radius: var(--radius-md, 6px);
  background: var(--bg-inset, var(--bg-inset));
  border: 1px solid var(--border-subtle, var(--border-subtle));
}

.skel-pill {
  font-size: 10px;
  font-weight: 700;
  color: var(--text-muted, var(--text-muted));
  padding: 1px 5px;
  border-radius: var(--radius-sm, 4px);
  background: rgba(148, 163, 184, 0.1);
}

.skel-line {
  display: inline-block;
  height: 10px;
  border-radius: 3px;
  background: rgba(148, 163, 184, 0.14);
  animation: skeleton-pulse 1.3s ease-in-out infinite;
}

.w-22 {
  width: 22%;
}
.w-35 {
  width: 35%;
}
.w-45 {
  width: 45%;
}
.w-48 {
  width: 48%;
}
.w-55 {
  width: 55%;
}
.w-60 {
  width: 60%;
}
.w-70 {
  width: 70%;
}
.ml-auto {
  margin-left: auto;
}

.skel-btn-group {
  margin-left: auto;
  display: inline-flex;
  gap: 4px;
}

.skel-btn {
  display: inline-block;
  width: 42px;
  height: 20px;
  border-radius: var(--radius-sm, 4px);
  background: rgba(148, 163, 184, 0.12);
  animation: skeleton-pulse 1.3s ease-in-out infinite;
}
</style>
