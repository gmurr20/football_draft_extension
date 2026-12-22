# Spec 02: WASM Wrapper & Dedicated Web Worker Pool

- **Status:** Scaffolded (Phase 0) → Target Implementation: **Phase 2**
- **Owners:** `crates/draft-sim-wasm`, `extension/src/workers/`, `extension/src/engine/fallback.ts`

## 1. Requirements & Invariants

- **`REQ-WASM-01` (Pure Math `cdylib` Boundary):** `draft-sim-wasm` compiles on **stable** Rust via `wasm-pack --target web --release` with zero `chrome.*`, DOM, network, `SharedArrayBuffer`, or `wasm-bindgen-rayon` dependencies.
- **`REQ-WASM-02` (Capped Dedicated Worker Pool):** `simPool.ts` spawns `clamp((hardwareConcurrency || 2) - 1, 2, 6)` ES-module Web Workers (`sim.worker.ts`) and broadcasts `INIT_CATALOG` once per catalog/format change.
- **`REQ-WASM-03` (CRN Seed Fan-Out):** Partition ~12 pruned root candidates across workers while broadcasting the **exact same `seed`** so CRN outcomes match single-worker/CLI runs.
- **`REQ-WASM-04` (`stateSeq` Fencing & 2,500 ms Watchdog):** Discard responses where `stateSeq < latestStateSeq`. Terminate/respawn any worker exceeding `2,500 ms` and seamlessly return results from `fallback.ts` with `"TS Fallback"` status.
- **`REQ-WASM-05` (MV3 CSP Compliance):** Built bundle under `extension/dist/` contains zero `eval()`, `new Function()`, or external JS/WASM URLs.

## 2. Phase 2 Verification Gate Checklist
- [ ] `wasm-pack build crates/draft-sim-wasm --target web --release --out-dir ../../extension/src/wasm` passes on stable Rust.
- [ ] Automated parity test confirms identical CRN outputs between native `draft-cli` and partitioned WASM worker evaluations.
- [ ] Static audit of `extension/dist/` finds zero `eval` or remote script references.
