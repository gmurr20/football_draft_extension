# extension/AGENTS.md — MV3 Chrome Extension, Worker Pool & Side Panel Rules

Inherits root `/AGENTS.md`. Governs `extension/` (see `@DESIGN.md` §4–6 and `/specs/02-wasm-worker-pool.spec.md`, `/specs/03-sidepanel-cockpit.spec.md`).

## 1. Manifest V3 & Chrome Web Store Hardening
- **Strict CSP:** `script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' 'wasm-unsafe-eval'; object-src 'self';`. Zero `eval()`, `new Function()`, inline scripts, or remote script URLs.
- **Minimal Permissions:** Keep `permissions` limited to `["sidePanel", "storage", "activeTab"]` and narrow `host_permissions` (`api.sleeper.app`, `sleeper.com`, `fantasy.espn.com`).
- **State Persistence (`src/shared/storage.ts`):**
  - Persist live draft state, settings, and cached catalogs exclusively in versioned `chrome.storage.local` (10 MB quota) with byte-size quota guards.
  - Never store live state solely in `src/background/service-worker.ts` globals (MV3 suspends idle service workers after ~30 s).
  - Never use `chrome.storage.sync`.

## 2. Worker Pool & CRN Determinism (`src/workers/`)
- Instantiate `simPool.ts` inside the open Side Panel context (`2..6` dedicated ES-module Web Workers).
- Every pick transition increments monotonic `stateSeq` and broadcasts the **identical `seed`** across all workers for CRN parity.
- Discard stale responses (`response.stateSeq < latestStateSeq`).
- Enforce a `2,500 ms` watchdog per evaluation; on timeout or WASM init failure, terminate/respawn the hung worker, compute results via `src/engine/fallback.ts`, and render the `"TS Fallback"` engine pill.

## 3. Side Panel UI Invariants (`src/sidepanel/`)
- **Viewport:** Must fit `320–420 px` width with **zero horizontal scroll** (`overflow-x: hidden`) and keep HeaderBar + all 3 recommendation cards visible above the fold.
- **Strict Output Contract:** Always render **exact length 3** cards sorted descending by `expectedLineupPts`.
- **DTO Single Source of Truth:** Import simulation DTO types from `src/shared/generated.ts` (emitted by `ts-rs`); never duplicate diverging manual interfaces.

## 4. Verification Commands
```bash
cd extension && npm run typecheck && npm run build
```
