<template>
  <header class="header-bar">
    <div class="header-row">
      <span class="badge">MANUAL</span>
      <span class="badge engine">WASM Scaffold</span>
      <span class="clock">Rd 1 · Pk 1</span>
    </div>
  </header>
</template>

<style scoped>
.header-bar {
  padding: 8px 10px;
  border-radius: 8px;
  background: #131b2e;
  border: 1px solid #22304f;
}
.header-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  font-size: 12px;
}
.badge {
  padding: 2px 6px;
  border-radius: 4px;
  background: #1f2b46;
  font-weight: 600;
}
.badge.engine {
  color: #6ee7b7;
}
.clock {
  font-weight: 700;
}
</style>
