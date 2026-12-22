# Draft Copilot — Spec-Driven Development (`/specs/`)

This directory holds executable **Spec-Driven Development (SDD)** specifications and machine-validated JSON Schema contracts for **Draft Copilot**.

## SDD Rules of Engagement
1. **Single Source of Truth:** `@DESIGN.md` defines the system architecture; each `.spec.md` file in `/specs/` decomposes a phase/subsystem into numbered requirements (`REQ-*`) mapped 1-to-1 to automated verification gates.
2. **Spec-First Change Control:** When adding a feature or changing behavior, update the relevant `.spec.md` (and `specs/contracts/*.schema.json` if schemas change) **before** editing Rust or TypeScript implementation code.
3. **Executable Phase Gates:** Run `./scripts/verify-gate.sh phase<N>` to validate contracts, builds, and tests before advancing to Phase `N + 1`.

## Specification Index

| Spec File | Subsystem | Phases | Requirement Prefix | Status |
|---|---|---|---|---|
| [01-sim-core.spec.md](file:///Users/gregmurray/Documents/git/football_draft_extension/specs/01-sim-core.spec.md) | Pure Rust Simulation Kernel (`draft-sim-core`) | Phase 1 | `REQ-CORE-*` | Complete (Verified) |
| [02-wasm-worker-pool.spec.md](file:///Users/gregmurray/Documents/git/football_draft_extension/specs/02-wasm-worker-pool.spec.md) | WASM Wrapper, Web Worker Pool & TS Fallback | Phase 2 | `REQ-WASM-*` | Complete (Verified) |
| [03-sidepanel-cockpit.spec.md](file:///Users/gregmurray/Documents/git/football_draft_extension/specs/03-sidepanel-cockpit.spec.md) | MV3 Side Panel UI, Storage & Manual Draft Mode | Phase 3 | `REQ-UI-*` | Complete (Verified) |
| [04-platform-adapters.spec.md](file:///Users/gregmurray/Documents/git/football_draft_extension/specs/04-platform-adapters.spec.md) | Sleeper Live Poller & ESPN DOM/WS Adapters | Phases 4–5 | `REQ-ADP-*` | Complete (Verified) |
| [05-offline-prep-cli.spec.md](file:///Users/gregmurray/Documents/git/football_draft_extension/specs/05-offline-prep-cli.spec.md) | Offline Catalog Builder, LP Parity & `draft-cli` | Phase 6 | `REQ-CLI-*` | Complete (Verified) |

## Contract Schemas

- [catalog.schema.json](file:///Users/gregmurray/Documents/git/football_draft_extension/specs/contracts/catalog.schema.json) — Validates `data/sample-catalog.json` and `extension/public/data/default-catalog.json`.
- [league-format.schema.json](file:///Users/gregmurray/Documents/git/football_draft_extension/specs/contracts/league-format.schema.json) — Validates `data/leagues/*.json` (e.g., `espn-12tm-ppr-1k.json`).
