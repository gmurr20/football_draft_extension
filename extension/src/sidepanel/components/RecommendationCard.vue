<script setup lang="ts">
defineProps<{ rank: number }>();
</script>

<template>
  <article class="rec-card">
    <span class="rank">#{{ rank }}</span>
    <span class="placeholder">Draft Copilot Phase 0 Scaffold Ready</span>
  </article>
</template>

<style scoped>
.rec-card {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px;
  border-radius: 8px;
  background: #121a2b;
  border: 1px solid #22304d;
  font-size: 12px;
}
.rank {
  font-weight: 700;
  color: #93c5fd;
}
.placeholder {
  color: #94a3b8;
}
</style>
