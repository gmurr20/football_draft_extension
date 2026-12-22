# crates/AGENTS.md — Rust Simulation Kernel & WASM Rules

Inherits root `/AGENTS.md`. Governs `draft-sim-core`, `draft-sim-wasm`, and `draft-cli` (see `@DESIGN.md` §3–4 and `/specs/01-sim-core.spec.md`, `/specs/02-wasm-worker-pool.spec.md`).

## 1. Crate Isolation Boundaries
- **`draft-sim-core`:** Pure deterministic math kernel.
  - **Forbidden dependencies:** `wasm-bindgen`, `web-sys`, `js-sys`, `reqwest`, `tokio`, `std::net`, `std::fs` (file I/O belongs in `draft-cli`).
  - `rayon` is allowed **only** behind optional `feature = "parallel"` (enabled by `draft-cli`, **never** by `draft-sim-wasm`).
- **`draft-sim-wasm`:** Thin synchronous `wasm-bindgen` wrapper (`crate-type = ["cdylib", "rlib"]`).
  - Expose only pure math entrypoints (`init_catalog`, `evaluate_candidates`, `prune_candidates`, `finalize_evaluation`).
  - Zero `web-sys` DOM, `fetch`, `Worker`, or storage bindings.
- **`draft-cli`:** Native binary for Pre-Draft Format Discovery, `waiver_ppg` calibration, LP parity dumps, and CRN parity checks.

## 2. Numerical & Memory Invariants
- **Zero Rollout Heap Churn:** Use stack-allocated `DraftMask([u64; 8])` (`N <= 512`) and fixed-capacity buffers inside rollout loops.
- **CRN Sub-Stream Independence:** Key PRNG streams strictly by `(seed, rollout_idx, stream_tag, pick_or_week)` via `SplitMix64` / `Xoshiro256PlusPlus` so evaluating candidate `A` alone yields bit-identical rollouts to evaluating `[A, B, C]` together.
- **Finite Boundary Check:** Assert/sanitize every exported float (`f32::is_finite`); map `missCostA <= 1e-6` to `break_even_survival_pct: None` (`null` in JSON).

## 3. Contract Synchronization
- Public cross-language DTOs in `draft-sim-core/src/types.rs` derive `Serialize`, `Deserialize`, and `ts_rs::TS`.
- Whenever `types.rs` changes, immediately run:
  ```bash
  cargo test -p draft-sim-core export_bindings
  ```
  to keep `extension/src/shared/generated.ts` synchronized.

## 4. Verification Commands
```bash
cargo check --workspace
cargo test --workspace
wasm-pack build crates/draft-sim-wasm --target web --release --out-dir ../../extension/src/wasm
```
