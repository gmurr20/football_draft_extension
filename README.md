<p align="center">
  <img src="assets/logo.png" alt="Draft Copilot Logo" width="220" />
</p>

# Draft Copilot

Self-contained **Manifest V3 Chrome Side Panel extension** running a full-board **Rust → WebAssembly** Common Random Numbers (CRN) fantasy football draft simulator across dedicated Web Workers—zero backend servers, zero local daemons, and 100% format-agnostic math.

## Architecture & Spec-Driven Development (SDD)

- [AGENTS.md](file:///Users/gregmurray/Documents/git/football_draft_extension/AGENTS.md) — Root AI agent constitution & nearest-file precedence hierarchy (`crates/AGENTS.md`, `extension/AGENTS.md`, `extension/src/adapters/AGENTS.md`, `python-prep/AGENTS.md`).
- [DESIGN.md](file:///Users/gregmurray/Documents/git/football_draft_extension/DESIGN.md) — Complete engineering & mathematical specification.
- [specs/README.md](file:///Users/gregmurray/Documents/git/football_draft_extension/specs/README.md) — Modular domain specs (`01..05.spec.md`) and JSON Schema contracts (`specs/contracts/`).

## Quick Verification Commands

```bash
# Run automated SDD phase verification gate
./scripts/verify-gate.sh phase0

# Rust workspace check & tests
cargo check --workspace
cargo test --workspace

# Extension typecheck & MV3 production bundle
cd extension && npm run typecheck && npm run build
```

## Loading Unpacked in Chrome

1. Run `cd extension && npm run build`.
2. Open `chrome://extensions`, enable **Developer mode**, click **Load unpacked**, and select `extension/dist/`.
3. Click the **Draft Copilot** toolbar icon on any tab (or ESPN / Sleeper draft room) to open the Side Panel cockpit.
