<script setup lang="ts">
import HeaderBar from './components/HeaderBar.vue';
import RecommendationList from './components/RecommendationList.vue';
import NextTurnWatchlist from './components/NextTurnWatchlist.vue';
import ManualControls from './components/ManualControls.vue';
import RosterDrawer from './components/RosterDrawer.vue';
import RecentPicks from './components/RecentPicks.vue';
import SetupModal from './components/SetupModal.vue';
</script>

<template>
  <main class="cockpit-shell">
    <HeaderBar />
    <RecommendationList />
    <NextTurnWatchlist />
    <ManualControls />
    <RosterDrawer />
    <RecentPicks />
    <SetupModal />
  </main>
</template>

<style>
*,
*::before,
*::after {
  box-sizing: border-box;
}

html,
body {
  margin: 0;
  padding: 0;
  background: #0b101b;
  color: #e7edf8;
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;
  overflow-x: hidden;
}

.cockpit-shell {
  width: 100%;
  max-width: 420px;
  min-width: 300px;
  margin: 0 auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
</style>
