# python-prep/AGENTS.md — Offline Data Pipeline & LP Parity Rules

Inherits root `/AGENTS.md` (see `@DESIGN.md` §3.3, §7 and `/specs/05-offline-prep-cli.spec.md`).

## 1. Offline-Only Boundary
- Everything in `python-prep/` runs **strictly offline during development or pre-draft catalog preparation**.
- The Chrome extension (`extension/`) must never depend on Python, a local HTTP server, or runtime scraping on draft night.

## 2. Catalog Builder (`build_catalog.py`)
- Outputs must conform to `specs/contracts/catalog.schema.json` (`250 <= len(players) <= 512`).
- Store **raw per-game (active weekly) stat projections**, never pre-baked PPR totals, so `draft-sim-core` can dynamically score any `LeagueFormat`.
- Supports both curated baseline generation and external projection CSV/JSON ingestion (including Footballguys preseason CSV / rankings exports).
- Always validate `starter_id` integrity (`-1` or valid `0..N-1` teammate starter index) and sync `data/sample-catalog.json` with `extension/public/data/default-catalog.json`.

## 3. LP Parity Verifier (`verify_lp_parity.py`)
- Independently formulates weekly lineup selection as a Linear / Mixed-Integer Program (via `PuLP`) and verifies `draft-sim-core`'s exact nested-flex greedy solver within `1e-5` tolerance across standard PPR, 3-WR/2-FLEX Half-PPR, and Superflex + TE Premium fixtures.
