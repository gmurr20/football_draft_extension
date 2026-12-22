# Spec 05: Offline Prep Pipeline & Pre-Draft Format Discovery CLI

- **Status:** Scaffolded (Phase 0) → Target Implementation: **Phase 6**
- **Owners:** `crates/draft-cli`, `python-prep/build_catalog.py`, `python-prep/verify_lp_parity.py`

## 1. Requirements & Invariants

- **`REQ-CLI-01` (Raw Stat Catalog Ingestion):** `python-prep/build_catalog.py` ingests raw projections (including Footballguys preseason CSV/rankings exports), bye weeks, and handcuff contingency links into schema-validated `catalog.json` files.
- **`REQ-CLI-02` (Pre-Draft Format Discovery):** `draft-cli` (with `rayon` parallel feature) simulates `500+` full drafts per draft slot to report winning positional build archetypes, FLEX positional split %, and self-calibrated `waiver_ppg` JSON.

## 2. Phase 6 Verification Gate Checklist
- [ ] `cargo run --release -p draft-cli -- discover --catalog data/sample-catalog.json --league data/leagues/espn-12tm-ppr-1k.json` emits reproducible archetype report and calibrated `waiver_ppg` JSON.
