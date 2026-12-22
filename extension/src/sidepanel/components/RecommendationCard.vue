<script setup lang="ts">
import { computed, ref } from 'vue';
import type {
  PositionalDeltas,
  RecommendationCard,
} from '../../shared/generated';

const props = withDefaults(
  defineProps<{
    card: RecommendationCard;
    myRank?: number | null;
    espnRank?: number | null;
    tier?: number | null;
  }>(),
  {
    myRank: null,
    espnRank: null,
    tier: null,
  }
);

const emit = defineEmits<{
  (e: 'mark-drafted', playerId: number, byMe: boolean): void;
}>();

const showDetails = ref(false);

const POS_NAMES = ['QB', 'RB', 'WR', 'TE', 'K', 'DST'] as const;
const POS_CLASSES = ['pos-qb', 'pos-rb', 'pos-wr', 'pos-te', 'pos-k', 'pos-dst'] as const;

function safeFinite(value: number, fallback = 0): number {
  return Number.isFinite(value) ? value : fallback;
}

function formatPts(value: number, decimals = 1): string {
  return safeFinite(value, 0).toFixed(decimals);
}

function formatSigned(value: number, decimals = 1): string {
  const n = safeFinite(value, 0);
  if (Math.abs(n) < 0.05 && decimals === 1) return '0.0';
  return `${n > 0 ? '+' : ''}${n.toFixed(decimals)}`;
}

function formatSurvivalPct(raw: number): number {
  const n = safeFinite(raw, 0);
  const scaled = n <= 1.001 && n >= 0 ? n * 100 : n;
  return Math.min(100, Math.max(0, Math.round(scaled)));
}

const isHero = computed(() => props.card.rank === 1);

const posLabel = computed(() => POS_NAMES[props.card.posId] ?? 'FLEX');
const posClass = computed(() => POS_CLASSES[props.card.posId] ?? 'pos-dst');

const teamByeText = computed(() => {
  const team = props.card.team || 'FA';
  return props.card.byeWeek > 0 ? `${team} · Bye ${props.card.byeWeek}` : team;
});

const deltaClass = computed(() => {
  const d = safeFinite(props.card.deltaVsComparison, 0);
  if (d >= 0.05) return 'delta-pos';
  if (d <= -0.05) return 'delta-neg';
  return 'delta-flat';
});

const survMix = computed(() => formatSurvivalPct(props.card.survivalMixed));
const survEspn = computed(() => formatSurvivalPct(props.card.survivalEspn));
const survAdp = computed(() => formatSurvivalPct(props.card.survivalConsensus));

interface PosDeltaChip {
  key: string;
  label: string;
  value: number;
  text: string;
  positive: boolean;
}

const topPosDeltas = computed<PosDeltaChip[]>(() => {
  const pd: PositionalDeltas | undefined = props.card.posDeltas;
  if (!pd) return [];
  const entries: Array<[string, number]> = [
    ['QB', safeFinite(pd.qb, 0)],
    ['RB', safeFinite(pd.rb, 0)],
    ['WR', safeFinite(pd.wr, 0)],
    ['TE', safeFinite(pd.te, 0)],
    ['FLX', safeFinite(pd.flex, 0)],
    ['K', safeFinite(pd.k, 0)],
    ['DST', safeFinite(pd.dst, 0)],
  ];
  return entries
    .filter(([, v]) => Math.abs(v) >= 0.1)
    .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
    .slice(0, 3)
    .map(([label, value]) => ({
      key: label,
      label,
      value,
      text: `${label} ${formatSigned(value, 1)}`,
      positive: value > 0,
    }));
});

const nextTurnText = computed(() => {
  const list = props.card.likelyNextTurnPlayers || [];
  return list.slice(0, 3).join(', ');
});

const decompSummary = computed(() => {
  const bye = formatSigned(props.card.byeAndDepthDelta, 1);
  const cuff = formatSigned(props.card.handcuffEvDelta, 1);
  const up = formatSigned(props.card.upsideResidual, 1);
  const p10 = Math.round(safeFinite(props.card.p10Pts, 0));
  const p90 = Math.round(safeFinite(props.card.p90Pts, 0));
  return {
    bye,
    cuff,
    up,
    range: `${p10}–${p90}`,
    fullTitle: `Bye/Depth ${bye} · Cuff EV ${cuff} · Upside ${up} · p10–p90 ${p10}–${p90}`,
  };
});
const fitMeta = computed<{ label: string; cls: string }>(() => {
  const slot = (props.card.targetSlot || '').toUpperCase();
  const isStarter = slot !== '' && slot !== 'BENCH';
  const delta = safeFinite(props.card.deltaVsComparison, 0);
  if (isStarter && (props.card.rank === 1 || delta >= 0.3)) {
    return { label: 'Great Fit', cls: 'fit-great' };
  }
  if (isStarter) {
    return { label: 'Fills Need', cls: 'fit-need' };
  }
  if (props.card.rank === 1 || delta >= 0.1) {
    return { label: 'Good Depth', cls: 'fit-good' };
  }
  return { label: 'Depth', cls: 'fit-depth' };
});

const survClass = computed(() => {
  if (survMix.value <= 25) return 'metric-urgent';
  if (survMix.value >= 65) return 'metric-safe';
  return 'metric-mid';
});

const tierClass = computed(() => {
  const t = props.tier ?? 6;
  if (t === 1) return 'tier-1';
  if (t === 2) return 'tier-2';
  if (t === 3) return 'tier-3';
  return 'tier-other';
});
</script>

<template>
  <article class="rec-card" :class="{ 'is-hero': isHero }">
    <!-- Row 1: Identity, Tier & Projected Team PPG -->
    <div class="row-1">
      <div class="id-block">
        <div class="id-top">
          <span class="rank-badge tabular" :class="{ 'rank-hero': isHero }">
            #{{ props.card.rank }}
          </span>
          <span class="pos-pill" :class="posClass">{{ posLabel }}</span>
          <h3 class="player-name truncate" :title="props.card.name">
            {{ props.card.name }}
          </h3>
        </div>
        <div class="id-sub">
          <span v-if="props.tier !== null" class="tier-pill tabular" :class="tierClass">
            Tier {{ props.tier }}
          </span>
          <span class="team-bye tabular">{{ teamByeText }}</span>
          <span v-if="props.card.targetSlot" class="slot-pill">
            {{ props.card.targetSlot }}
          </span>
        </div>
      </div>

      <div class="score-block tabular" title="Projected weekly starting lineup points if you draft this player">
        <span class="ev-label">Team PPG</span>
        <div class="ev-row">
          <span class="ev-pts" :class="{ 'ev-hero': isHero }">
            {{ formatPts(props.card.expectedLineupPts, 1) }}
          </span>
          <span class="ev-delta" :class="deltaClass">
            {{ formatSigned(props.card.deltaVsComparison, 1) }}
          </span>
        </div>
      </div>
    </div>

    <!-- Row 2: Clean 4-Metric Human Strip -->
    <div class="metric-grid tabular">
      <div class="metric-cell" title="Overall rank in your active projection rankings">
        <span class="metric-k">My Rank</span>
        <span class="metric-v">{{ props.myRank !== null ? `#${props.myRank}` : '—' }}</span>
      </div>
      <div class="metric-cell" title="ESPN live draft room ranking">
        <span class="metric-k">ESPN</span>
        <span class="metric-v">{{ props.espnRank !== null ? `#${props.espnRank}` : '—' }}</span>
      </div>
      <div class="metric-cell" title="Estimated chance this player is still available at your next pick">
        <span class="metric-k">Avail Next</span>
        <span class="metric-v" :class="survClass">{{ survMix }}%</span>
      </div>
      <div class="metric-cell" title="How well this player fits your current roster needs">
        <span class="metric-k">Team Fit</span>
        <span class="fit-pill" :class="fitMeta.cls">{{ fitMeta.label }}</span>
      </div>
    </div>

    <!-- Row 3: Actions + Optional Expandable Math Details -->
    <div class="footer-strip">
      <button
        type="button"
        class="details-toggle"
        :aria-expanded="showDetails"
        @click="showDetails = !showDetails"
      >
        {{ showDetails ? 'Hide details ▴' : 'Details ▾' }}
      </button>

      <div class="action-btns">
        <button
          type="button"
          class="btn-action btn-mine"
          :title="`Draft ${props.card.name} to my roster`"
          @click="emit('mark-drafted', props.card.playerId, true)"
        >
          My Pick
        </button>
        <button
          type="button"
          class="btn-action btn-taken"
          :title="`Mark ${props.card.name} taken by opponent`"
          @click="emit('mark-drafted', props.card.playerId, false)"
        >
          Taken
        </button>
      </div>
    </div>

    <!-- Collapsible Deep Math Drawer (Hidden by Default) -->
    <div v-if="showDetails" class="details-drawer">
      <div v-if="props.card.topBuildPath" class="detail-line">
        <span class="detail-k">Build:</span>
        <span class="detail-v">{{ props.card.topBuildPath }}</span>
      </div>
      <div v-if="nextTurnText" class="detail-line">
        <span class="detail-k">Likely Next:</span>
        <span class="detail-v">{{ nextTurnText }}</span>
      </div>
      <div class="detail-line tabular">
        <span class="detail-k">Survival:</span>
        <span class="detail-v">Mix {{ survMix }}% · ESPN {{ survEspn }}% · ADP {{ survAdp }}%</span>
      </div>
      <div v-if="topPosDeltas.length > 0" class="pos-deltas">
        <span
          v-for="chip in topPosDeltas"
          :key="chip.key"
          class="delta-chip tabular"
          :class="chip.positive ? 'chip-pos' : 'chip-neg'"
        >
          {{ chip.text }}
        </span>
      </div>
      <div class="detail-line tabular">
        <span class="detail-k">Breakdown:</span>
        <span class="detail-v">Bye {{ decompSummary.bye }} · Cuff {{ decompSummary.cuff }} · Upside {{ decompSummary.up }} · Range {{ decompSummary.range }}</span>
      </div>
    </div>
  </article>
</template>

<style scoped>
.rec-card {
  display: flex;
  flex-direction: column;
  gap: 10px;
  padding: 12px;
  border-radius: var(--radius-lg);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  box-shadow: var(--shadow-card);
  width: 100%;
  min-width: 0;
  transition: border-color 140ms ease, box-shadow 140ms ease;
}

.rec-card.is-hero {
  background: var(--bg-hero);
  border-color: var(--border-hero);
  box-shadow: var(--shadow-hero);
}

.tier-pill {
  display: inline-flex;
  align-items: center;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 700;
  letter-spacing: 0.02em;
}

.tier-1 {
  background: var(--accent-emerald-bg);
  color: var(--accent-emerald);
  border: 1px solid var(--accent-emerald-border);
}

.tier-2 {
  background: var(--accent-sky-bg);
  color: var(--accent-sky);
  border: 1px solid var(--accent-sky-border);
}

.tier-3 {
  background: var(--accent-violet-bg);
  color: var(--accent-violet);
  border: 1px solid var(--accent-violet-border);
}

.tier-other {
  background: var(--bg-inset);
  color: var(--text-secondary);
  border: 1px solid var(--border-subtle);
}

.ev-label {
  font-size: 9px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.05em;
  color: var(--text-muted);
  line-height: 1;
}

.ev-row {
  display: flex;
  align-items: baseline;
  justify-content: flex-end;
  gap: 4px;
}

.metric-grid {
  display: grid;
  grid-template-columns: repeat(4, minmax(0, 1fr));
  gap: 6px;
  padding: 8px 6px;
  border-radius: var(--radius-md);
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
}

.metric-cell {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  min-width: 0;
}

.metric-k {
  font-size: 9px;
  font-weight: 600;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-muted);
  line-height: 1.1;
}

.metric-v {
  font-size: 13px;
  font-weight: 700;
  color: var(--text-primary);
  line-height: 1.2;
}

.metric-urgent {
  color: var(--accent-rose);
}

.metric-mid {
  color: var(--accent-amber);
}

.metric-safe {
  color: var(--accent-emerald);
}

.fit-pill {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 2px 7px;
  border-radius: 999px;
  font-size: 10px;
  font-weight: 700;
  white-space: nowrap;
}

.fit-great {
  background: var(--accent-emerald-bg);
  color: var(--accent-emerald);
}

.fit-need {
  background: var(--accent-sky-bg);
  color: var(--accent-sky);
}

.fit-good {
  background: var(--accent-amber-bg);
  color: var(--accent-amber);
}

.fit-depth {
  background: var(--bg-surface);
  color: var(--text-secondary);
  border: 1px solid var(--border-subtle);
}

.details-toggle {
  appearance: none;
  border: none;
  background: transparent;
  color: var(--text-muted);
  font-size: 10px;
  font-weight: 600;
  padding: 3px 6px;
  border-radius: var(--radius-sm);
  cursor: pointer;
}

.details-toggle:hover {
  color: var(--text-primary);
  background: var(--bg-inset);
}

.details-drawer {
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 8px 10px;
  border-radius: var(--radius-md);
  background: var(--bg-inset);
  border: 1px solid var(--border-subtle);
  font-size: 10.5px;
  color: var(--text-secondary);
}

.detail-line {
  display: flex;
  gap: 6px;
  line-height: 1.35;
}

.detail-k {
  color: var(--text-muted);
  font-weight: 600;
  flex-shrink: 0;
}

.detail-v {
  color: var(--text-primary);
}

/* Row 1 */
.row-1 {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.id-block {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
  flex: 1;
}

.id-top {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.rank-badge {
  font-size: 10.5px;
  font-weight: 800;
  color: var(--text-secondary, var(--text-secondary));
  flex-shrink: 0;
}

.rank-badge.rank-hero {
  color: var(--accent-emerald);
}

.player-name {
  margin: 0;
  font-size: 13px;
  font-weight: 700;
  color: var(--text-primary, var(--text-primary));
  line-height: 1.2;
}

.id-sub {
  display: flex;
  align-items: center;
  gap: 5px;
  padding-left: 19px;
  min-width: 0;
}

.team-bye {
  font-size: 10.5px;
  color: var(--text-secondary, var(--text-secondary));
  white-space: nowrap;
}

.slot-pill {
  padding: 0 4px;
  border-radius: 3px;
  font-size: 9.5px;
  font-weight: 700;
  letter-spacing: 0.03em;
  color: var(--text-secondary, var(--text-secondary));
  background: rgba(148, 163, 184, 0.12);
  border: 1px solid rgba(148, 163, 184, 0.2);
  white-space: nowrap;
}

.score-block {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  flex-shrink: 0;
  line-height: 1.1;
}

.ev-pts {
  font-size: 14px;
  font-weight: 800;
  color: var(--text-primary, var(--text-primary));
  letter-spacing: -0.01em;
}

.ev-pts.ev-hero {
  font-size: 15px;
  color: var(--text-primary);
}

.ev-delta {
  font-size: 10.5px;
  font-weight: 700;
  margin-top: 1px;
}

.delta-pos {
  color: var(--accent-emerald);
}

.delta-neg {
  color: var(--accent-rose);
}

.delta-flat {
  color: var(--text-muted, var(--text-muted));
}

/* Row 2 — Inset metric well */
.row-2-well {
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 5px 7px;
  border-radius: var(--radius-md, 6px);
  background: var(--bg-inset, var(--bg-inset));
  border: 1px solid var(--border-subtle, var(--border-subtle));
  min-width: 0;
}

.gamble-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.gamble-tags {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex-shrink: 1;
}

.reach-pill {
  padding: 1px 5px;
  border-radius: 3px;
  font-size: 9px;
  font-weight: 800;
  letter-spacing: 0.04em;
  white-space: nowrap;
  flex-shrink: 0;
  border: 1px solid transparent;
}

.tag-value-lock {
  color: var(--accent-emerald);
  background: rgba(52, 211, 153, 0.14);
  border-color: rgba(52, 211, 153, 0.28);
}

.tag-justified-reach {
  color: var(--accent-amber);
  background: rgba(251, 191, 36, 0.14);
  border-color: rgba(251, 191, 36, 0.28);
}

.tag-wait-target {
  color: var(--accent-sky);
  background: rgba(56, 189, 248, 0.14);
  border-color: rgba(56, 189, 248, 0.28);
}

.tag-toss-up {
  color: var(--text-secondary);
  background: rgba(148, 163, 184, 0.14);
  border-color: rgba(148, 163, 184, 0.25);
}

.board-delta {
  font-size: 10px;
  font-weight: 700;
  white-space: nowrap;
}

.bd-value {
  color: var(--accent-emerald);
}

.bd-reach {
  color: var(--accent-amber);
}

.bd-even {
  color: var(--text-muted, var(--text-muted));
}

.be-verdict {
  font-size: 10px;
  font-weight: 600;
  white-space: nowrap;
  flex-shrink: 0;
}

.be-lock {
  color: var(--accent-rose);
}

.be-wait {
  color: var(--accent-sky);
}

.be-thresh {
  color: var(--text-secondary, var(--text-secondary));
}

.survival-row {
  display: flex;
  align-items: center;
  gap: 4px;
  font-size: 10.5px;
  color: var(--text-secondary, var(--text-secondary));
  white-space: nowrap;
  overflow: hidden;
}

.surv-primary {
  color: var(--text-primary, var(--text-primary));
  font-weight: 600;
}

.surv-sep {
  color: var(--text-muted, var(--text-muted));
}

/* Row 3 — Roster shift & build path */
.row-3 {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.shift-line {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
}

.pos-deltas {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  flex-shrink: 0;
}

.delta-chip {
  padding: 0 4px;
  border-radius: 3px;
  font-size: 9.5px;
  font-weight: 700;
  line-height: 1.45;
  white-space: nowrap;
}

.chip-pos {
  color: var(--accent-emerald);
  background: rgba(52, 211, 153, 0.11);
}

.chip-neg {
  color: var(--accent-rose);
  background: rgba(251, 113, 133, 0.11);
}

.build-path {
  font-size: 10px;
  color: var(--text-muted, var(--text-muted));
  flex: 1;
}

.next-turn-line {
  font-size: 10.5px;
  color: var(--text-secondary, var(--text-secondary));
}

.next-label {
  color: var(--text-muted, var(--text-muted));
  font-weight: 600;
}

/* Row 4 — Reason, decomposition, actions */
.row-4 {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding-top: 4px;
  border-top: 1px solid var(--border-subtle, var(--border-subtle));
  min-width: 0;
}

.reason-line {
  margin: 0;
  font-size: 10.5px;
  color: var(--text-secondary, var(--text-secondary));
  line-height: 1.25;
}

.footer-strip {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.decomp-strip {
  display: flex;
  align-items: center;
  gap: 3px;
  font-size: 9.5px;
  color: var(--text-muted, var(--text-muted));
  min-width: 0;
  flex: 1;
}

.dot {
  opacity: 0.6;
}

.action-btns {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.btn-action {
  height: 21px;
  padding: 0 7px;
  border-radius: var(--radius-sm, 4px);
  font-size: 10px;
  font-weight: 700;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color 120ms ease, border-color 120ms ease, color 120ms ease;
}

.btn-mine {
  color: var(--accent-emerald);
  background: rgba(52, 211, 153, 0.14);
  border: 1px solid rgba(52, 211, 153, 0.34);
}

.btn-mine:hover {
  background: rgba(52, 211, 153, 0.24);
  border-color: rgba(52, 211, 153, 0.55);
}

.btn-taken {
  color: var(--text-secondary, var(--text-secondary));
  background: var(--bg-inset, var(--bg-inset));
  border: 1px solid var(--border-subtle, rgba(255, 255, 255, 0.1));
}

.btn-taken:hover {
  color: var(--text-primary, var(--text-primary));
  background: var(--bg-surface-hover, var(--bg-surface-hover));
  border-color: var(--border-strong, rgba(255, 255, 255, 0.2));
}
</style>
