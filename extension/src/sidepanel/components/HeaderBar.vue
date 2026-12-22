<script setup lang="ts">
import { computed } from 'vue';

export interface CatalogOption {
  id: string;
  label: string;
}

const props = withDefaults(
  defineProps<{
    platform?: 'espn' | 'sleeper' | 'manual';
    engineMode?: 'wasm-live' | 'ts-fallback' | 'initializing';
    evalLatencyMs?: number;
    isEvaluating?: boolean;
    catalogLabel?: string;
    catalogAge?: string;
    catalogOptions?: Array<CatalogOption>;
    activeCatalogId?: string;
    currentRound?: number;
    currentPickNo?: number;
    onTheClock?: boolean;
    nextUserPickNo?: number | null;
    picksUntilUser?: number;
    leagueName?: string;
  }>(),
  {
    platform: 'manual',
    engineMode: 'initializing',
    evalLatencyMs: 0,
    isEvaluating: false,
    catalogLabel: 'Default Catalog',
    catalogAge: '',
    catalogOptions: () => [],
    activeCatalogId: '',
    currentRound: 1,
    currentPickNo: 1,
    onTheClock: false,
    nextUserPickNo: null,
    picksUntilUser: 0,
    leagueName: '',
  }
);

const emit = defineEmits<{
  (e: 'open-setup'): void;
  (e: 'select-catalog', id: string): void;
}>();

const platformText = computed(() => {
  if (props.platform === 'espn') return 'ESPN';
  if (props.platform === 'sleeper') return 'SLEEPER';
  return 'MANUAL';
});

const engineText = computed(() => {
  if (props.engineMode === 'wasm-live') return 'WASM';
  if (props.engineMode === 'ts-fallback') return 'TS FALLBACK';
  return 'INIT';
});

const formattedLatency = computed(() => {
  const ms = Number.isFinite(props.evalLatencyMs) ? Math.max(0, Math.round(props.evalLatencyMs)) : 0;
  return ms > 0 ? `${ms}ms` : '';
});

const catalogTooltip = computed(() => {
  if (props.catalogAge) {
    return `${props.catalogLabel} (${props.catalogAge})`;
  }
  return props.catalogLabel;
});

const nextTurnLabel = computed(() => {
  if (props.nextUserPickNo === null || props.nextUserPickNo <= 0) {
    return 'Draft Complete';
  }
  const n = Math.max(0, Math.round(props.picksUntilUser));
  if (n === 0) {
    return `Next: #${props.nextUserPickNo} (wheel)`;
  }
  const unit = n === 1 ? 'pick' : 'picks';
  return `Next: #${props.nextUserPickNo} (in ${n} ${unit})`;
});

const brandIconUrl = computed(() => {
  if (typeof chrome !== 'undefined' && typeof chrome.runtime?.getURL === 'function') {
    return chrome.runtime.getURL('icons/icon-48.png');
  }
  return '/icons/icon-48.png';
});

function onCatalogChange(event: Event): void {
  const target = event.target as HTMLSelectElement | null;
  if (target && target.value) {
    emit('select-catalog', target.value);
  }
}
</script>

<template>
  <header class="header-bar" :class="{ 'is-clock': props.onTheClock }">
    <div class="header-top">
      <div class="status-pills">
        <img
          :src="brandIconUrl"
          alt="Draft Copilot"
          class="brand-logo"
          width="20"
          height="20"
        />
        <span class="pill platform-pill" :class="`plat-${props.platform}`">
          {{ platformText }}
        </span>
        <span
          class="pill engine-pill tabular"
          :class="`eng-${props.engineMode}`"
          :title="props.engineMode === 'wasm-live' ? 'Rust WebAssembly Worker Pool' : props.engineMode === 'ts-fallback' ? 'TypeScript Fallback Engine' : 'Initializing Engine'"
        >
          <span class="eng-dot" aria-hidden="true"></span>
          <span>{{ engineText }}</span>
          <span v-if="formattedLatency" class="latency">{{ formattedLatency }}</span>
        </span>
      </div>

      <div class="catalog-controls">
        <select
          v-if="props.catalogOptions.length > 0"
          class="catalog-select"
          :value="props.activeCatalogId"
          :title="catalogTooltip"
          aria-label="Projection Source"
          @change="onCatalogChange"
        >
          <option
            v-for="opt in props.catalogOptions"
            :key="opt.id"
            :value="opt.id"
          >
            {{ opt.label }}
          </option>
        </select>
        <span v-else class="catalog-badge truncate" :title="catalogTooltip">
          {{ props.catalogLabel }}
        </span>

        <button
          type="button"
          class="gear-btn"
          title="Draft & Engine Setup"
          aria-label="Open Setup"
          @click="emit('open-setup')"
        >
          <svg
            width="13"
            height="13"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
            stroke-linejoin="round"
            aria-hidden="true"
          >
            <circle cx="12" cy="12" r="3" />
            <path
              d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"
            />
          </svg>
        </button>
      </div>
    </div>

    <div class="header-bottom">
      <div class="clock-meta" :title="props.leagueName || undefined">
        <span class="round-pick tabular">
          Rd {{ props.currentRound }} · Pk {{ props.currentPickNo }}
        </span>
        <span v-if="props.leagueName" class="league-tag truncate">
          {{ props.leagueName }}
        </span>
      </div>

      <div
        v-if="props.onTheClock"
        class="turn-banner on-clock"
        role="status"
        aria-live="polite"
      >
        <span class="clock-dot" aria-hidden="true"></span>
        <span>ON THE CLOCK</span>
      </div>
      <div v-else class="turn-banner waiting tabular" role="status">
        {{ nextTurnLabel }}
      </div>
    </div>

    <div class="eval-track" :class="{ active: props.isEvaluating }" aria-hidden="true">
      <div class="eval-bar"></div>
    </div>
  </header>
</template>

<style scoped>
.header-bar {
  position: relative;
  display: flex;
  flex-direction: column;
  gap: 5px;
  padding: 7px 9px 8px;
  border-radius: var(--radius-lg, 8px);
  background: var(--bg-surface, var(--bg-surface));
  border: 1px solid var(--border-subtle, var(--border-subtle));
  overflow: hidden;
}

.header-bar.is-clock {
  border-color: rgba(52, 211, 153, 0.32);
}

.header-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  min-width: 0;
}

.status-pills {
  display: flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
}

.brand-logo {
  width: 20px;
  height: 20px;
  flex-shrink: 0;
  border-radius: 4px;
  object-fit: contain;
}

.pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 5px;
  border-radius: var(--radius-sm, 4px);
  font-size: 9.5px;
  font-weight: 700;
  letter-spacing: 0.04em;
  line-height: 1.25;
  border: 1px solid transparent;
}

.platform-pill.plat-espn {
  color: var(--accent-rose);
  background: rgba(251, 113, 133, 0.14);
  border-color: rgba(251, 113, 133, 0.28);
}

.platform-pill.plat-sleeper {
  color: var(--accent-sky);
  background: rgba(56, 189, 248, 0.14);
  border-color: rgba(56, 189, 248, 0.28);
}

.platform-pill.plat-manual {
  color: var(--text-secondary);
  background: rgba(148, 163, 184, 0.13);
  border-color: rgba(148, 163, 184, 0.24);
}

.engine-pill.eng-wasm-live {
  color: var(--accent-emerald);
  background: rgba(52, 211, 153, 0.12);
  border-color: rgba(52, 211, 153, 0.26);
}

.engine-pill.eng-ts-fallback {
  color: var(--accent-amber);
  background: rgba(251, 191, 36, 0.13);
  border-color: rgba(251, 191, 36, 0.28);
}

.engine-pill.eng-initializing {
  color: var(--text-secondary);
  background: rgba(148, 163, 184, 0.12);
  border-color: rgba(148, 163, 184, 0.22);
}

.eng-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  flex-shrink: 0;
}

.latency {
  opacity: 0.85;
  font-weight: 600;
}

.catalog-controls {
  display: flex;
  align-items: center;
  gap: 5px;
  min-width: 0;
  flex: 1;
  justify-content: flex-end;
}

.catalog-select {
  min-width: 0;
  max-width: 145px;
  flex: 1 1 auto;
  height: 22px;
  padding: 0 5px;
  border-radius: var(--radius-sm, 4px);
  background: var(--bg-inset, var(--bg-inset));
  color: var(--text-secondary, var(--text-secondary));
  border: 1px solid var(--border-subtle, var(--border-subtle));
  font-size: 10.5px;
  font-weight: 500;
  outline: none;
  cursor: pointer;
  text-overflow: ellipsis;
}

.catalog-select:hover,
.catalog-select:focus {
  border-color: var(--border-strong, rgba(255, 255, 255, 0.18));
  color: var(--text-primary, var(--text-primary));
}

.catalog-badge {
  max-width: 135px;
  padding: 2px 6px;
  border-radius: var(--radius-sm, 4px);
  background: var(--bg-inset, var(--bg-inset));
  border: 1px solid var(--border-subtle, var(--border-subtle));
  color: var(--text-secondary, var(--text-secondary));
  font-size: 10px;
}

.gear-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border-radius: var(--radius-sm, 4px);
  background: var(--bg-inset, var(--bg-inset));
  color: var(--text-secondary, var(--text-secondary));
  border: 1px solid var(--border-subtle, var(--border-subtle));
  cursor: pointer;
  flex-shrink: 0;
  transition: color 120ms ease, border-color 120ms ease, background 120ms ease;
}

.gear-btn:hover {
  color: var(--text-primary, var(--text-primary));
  background: var(--bg-surface-hover, var(--bg-surface-hover));
  border-color: var(--border-strong, rgba(255, 255, 255, 0.18));
}

.header-bottom {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  min-width: 0;
}

.clock-meta {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  flex: 1;
}

.round-pick {
  font-size: 12px;
  font-weight: 700;
  color: var(--text-primary, var(--text-primary));
  white-space: nowrap;
  flex-shrink: 0;
}

.league-tag {
  font-size: 10px;
  color: var(--text-muted, var(--text-muted));
}

.turn-banner {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: var(--radius-sm, 4px);
  font-size: 10.5px;
  font-weight: 700;
  white-space: nowrap;
  flex-shrink: 0;
}

.turn-banner.on-clock {
  color: var(--accent-emerald);
  background: rgba(52, 211, 153, 0.16);
  border: 1px solid rgba(52, 211, 153, 0.55);
  letter-spacing: 0.05em;
  animation: pulse-clock 1.8s ease-in-out infinite;
}

.clock-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--accent-emerald);
  animation: pulse-dot 1.4s ease-in-out infinite;
}

.turn-banner.waiting {
  color: var(--text-secondary, var(--text-secondary));
  background: var(--bg-inset, var(--bg-inset));
  border: 1px solid var(--border-subtle, var(--border-subtle));
  font-weight: 600;
}

.eval-track {
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  height: 2px;
  background: transparent;
  overflow: hidden;
  opacity: 0;
  transition: opacity 150ms ease;
}

.eval-track.active {
  opacity: 1;
  background: rgba(56, 189, 248, 0.12);
}

.eval-bar {
  width: 42%;
  height: 100%;
  background: linear-gradient(90deg, transparent, var(--accent-sky), var(--accent-emerald), transparent);
  animation: eval-shimmer 1.1s linear infinite;
}
</style>
