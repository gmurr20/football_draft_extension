# AGENTS.md — Draft Copilot Global Constitution (SDD)

Full architecture, mathematical derivations, DTO schemas, and phase gates live in `@DESIGN.md`. Modular domain specs and JSON contracts live in `/specs/`.

> **Nearest-File Precedence:** Sub-packages define scoped `AGENTS.md` files (`crates/AGENTS.md`, `extension/AGENTS.md`, `extension/src/adapters/AGENTS.md`, `python-prep/AGENTS.md`). Always apply this root constitution **plus** the nearest `AGENTS.md` to the files you edit.

---

## 1. Spec-Driven Development (SDD) Workflow

Never code ad-hoc from memory. Follow a strict **Spec → Contract → Test → Code → Gate** loop:
1. **Spec First:** Read `@DESIGN.md` and the active domain spec in `/specs/*.spec.md` (`REQ-*` IDs). If requirements change, update the `.spec.md` and `@DESIGN.md` **before** touching source code.
2. **Contract First:** Cross-boundary types live in `crates/draft-sim-core/src/types.rs` (`ts-rs` → `extension/src/shared/generated.ts`) and JSON Schemas in `specs/contracts/*.schema.json`. Never hand-edit `generated.ts`.
3. **Phase Gate Discipline:** Execute Phases `0 → 6` strictly in order (`@DESIGN.md` §7). Run `./scripts/verify-gate.sh phase<N>` and pass 100% of checks before advancing.

### Blast-Radius Tiers
- **Tier 1 (Safe — Auto-Execute):** Unit/parity tests, internal refactors preserving DTO contracts, UI styling inside `320–420 px`, spec clarifications.
- **Tier 2 (Contract — Sync & Verify):** Editing `types.rs`, `storage.ts` schema version, or `selectors.ts`. Must regenerate `generated.ts` and pass contract + workspace tests.
- **Tier 3 (Restricted — Hard Stop / Human Approval):** Adding new `manifest.json` permissions or `host_permissions`, changing CSP, or altering core objective `J(R)` semantics.

---

## 2. Core Mission & Format-Agnostic Invariants

- **Product:** Self-contained Manifest V3 Chrome Side Panel extension (`320–420 px` wide) running a full-board **Rust → WebAssembly** CRN draft simulator across `2..6` dedicated ES-module Web Workers.
- **Output Contract:** Always surface **strictly 3 recommendations** (`recommendations.length === 3`), sorted descending by `expectedLineupPts` (`J(R)`), plus `nextTurnWatchlist` (`1–2` players outside top 3).
- **100% Format-Agnostic Math:**
  - **Zero hardcoded positional strategies** anywhere in Rust or TypeScript (never encode `"go RB-RB"`, `"prefer WR in FLEX"`, or `"wait on QB"`).
  - Roster builds emerge strictly from raw weekly stat projections × `LeagueFormat.scoring`, exact nested-flex weekly `OptLineup`, calibrated non-zero `waiver_ppg[pos]`, coupled handcuff swaps (`starter_id == OUT -> contingent_ppg`), and heterogeneous opponent CRN rollouts.
- **Mathematical Guardrails:**
  - `waiver_ppg[pos] > 0` for all draftable positions so single bye weeks never trigger wasteful mid-round backup QB/K/DST picks.
  - Back-to-back wheel turns (`0` opponent picks between consecutive user turns) must evaluate survival/gamble math against the **next separated** user turn.
  - Guard `missCostA <= 1e-6 => breakEvenSurvivalPct = null`. Never emit `NaN` or `Infinity` across WASM/JSON boundaries.

---

## 3. Hard Security, Privacy & Chrome Web Store Boundaries

1. **Zero Server / Daemon:** Runs completely offline from bundled `extension/public/data/default-catalog.json`; optional remote updates are static JSON fetches only (≤1/day) or manual JSON/CSV upload.
2. **Read-Only Advisory:** Never programmatically click host-room `"Draft"` buttons or mutate host-site state.
3. **Zero Dynamic Code:** No `eval()`, `new Function()`, or remote JS/WASM URLs. CSP permits only `'self' 'wasm-unsafe-eval'`.
4. **Rust vs. TS Boundary:** Keep **all** `chrome.*` APIs, DOM queries, and `fetch()` calls in TypeScript (`extension/src/`), never in Rust/WASM.
5. **Plain Single-Threaded WASM:** Build on **stable** Rust (`wasm-pack --target web --release`). Forbidden: `wasm-bindgen-rayon`, nightly `build-std`, `SharedArrayBuffer`, `COOP`/`COEP: require-corp`.
6. **Zero ESPN Cookie / Socket Leakage:** Never read, store, transmit, or log `espn_s2` or `SWID` cookies; never open an external WebSocket to ESPN.
7. **Storage Safety:** Never use `chrome.storage.sync` or MV3 service-worker globals for draft state/catalogs. Use versioned `chrome.storage.local` (10 MB quota) and trim Sleeper `/v1/players/nfl` caches before storing.

---

## 4. Repository Topology & Verification Commands

- `specs/` — SDD domain specs (`01..05.spec.md`) & JSON Schema contracts (`specs/contracts/`).
- `crates/` — `draft-sim-core` (pure Rust kernel), `draft-sim-wasm` (`cdylib`), `draft-cli` (native CLI).
- `extension/` — MV3 Vite + Vue 3 + TypeScript Chrome extension.
- `python-prep/` — Offline catalog builder (`build_catalog.py`, incl. Footballguys CSV importer) & `PuLP` LP parity verifier (`verify_lp_parity.py`).
- `data/` — Canonical fixtures (`sample-catalog.json` ≥250 players, `leagues/espn-12tm-ppr-1k.json`).

### Standard Commands
- Phase gate runner: `./scripts/verify-gate.sh phase0` (or `phase1`..`phase6`)
- Rust check & test: `cargo check --workspace && cargo test --workspace`
- Export TS DTOs: `cargo test -p draft-sim-core export_bindings`
- Build WASM: `wasm-pack build crates/draft-sim-wasm --target web --release --out-dir ../../extension/src/wasm`
- Extension check & build: `cd extension && npm run typecheck && npm run build`
