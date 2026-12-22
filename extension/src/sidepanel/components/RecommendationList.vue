<script setup lang="ts">
import RecommendationCard from './RecommendationCard.vue';
</script>

<template>
  <section class="rec-list" aria-label="Top 3 Draft Recommendations">
    <RecommendationCard :rank="1" />
    <RecommendationCard :rank="2" />
    <RecommendationCard :rank="3" />
  </section>
</template>

<style scoped>
.rec-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}
</style>
