# Spec 01: Simulation Engine Kernel (`crates/draft-sim-core`)

- **Status:** Scaffolded (Phase 0) → Target Implementation: **Phase 1**
- **Owner Crate:** `crates/draft-sim-core`
- **Upstream Contracts:** `specs/contracts/catalog.schema.json`, `specs/contracts/league-format.schema.json`
- **Downstream Contract:** `extension/src/shared/generated.ts` (via `ts-rs`)

## 1. Requirements & Invariants

- **`REQ-CORE-01` (Format-Agnostic Raw Stat Compilation):** Multiply raw per-game stats (`pass_yds`, `pass_td`, `interceptions`, `rush_yds`, `rush_td`, `rec`, `rec_yds`, `rec_td`, `fumbles_lost`, `two_pt_conv`, K/DST fields) by `LeagueFormat.scoring` (including positional `rec_rb_bonus`, `rec_wr_bonus`, `rec_te_bonus`) into flat SoA arrays `base_ppg`, `contingent_ppg`, `ceiling_ppg`. Zero hardcoded positional draft rules.
- **`REQ-CORE-02` (Stack Bitmask `DraftMask`):** Represent drafted/available players (`N <= 512`) in `[u64; 8]` with O(1) operations and zero rollout heap allocations.
- **`REQ-CORE-03` (Keeper Pre-Lock & Wheel-Turn Snake Math):** Pre-lock declared keepers onto team rosters and `DraftMask` prior to Round 1. Compute `nextUserPick` and `picksUntilUser`. When `picksUntilUser == 0` (back-to-back snake wheel turns), advance survival/gamble evaluation horizon to the next separated user turn (`>= 1` intervening opponent picks).
- **`REQ-CORE-04` (Exact Nested-Flex Weekly Lineup Solver):** Solve `OptLineup(R, w, active)` greedily across strict slots (`QB`, `RB`, `WR`, `TE`, `K`, `DST`) → `FLEX` (`RB/WR/TE`) → `SUPERFLEX` (`QB/RB/WR/TE`), padding unfilled/sub-waiver slots with calibrated non-zero `waiver_ppg[pos]`. Must match exact `PuLP` LP solution within `1e-5`.
- **`REQ-CORE-05` (Non-Zero Waiver Streaming Floor):** Self-calibrate `waiver_ppg[pos] > 0` from post-draft unrostered free agents (with override support) so single bye weeks cost only `(starter_ppg - waiver_ppg[pos])` for 1 week and never induce wasteful mid-round backup QB/K/DST picks.
- **`REQ-CORE-06` (Coupled Handcuffs & Risk Mode):** Substitute `contingent_ppg[p]` when `starter_id[p] >= 0` is `OUT` in week `w`. Support `handcuff_mode` (`"neutral" | "insurance" | "lottery"`) shifting `p10Pts` floor vs `p90Pts` ceiling without double-counting bench roles.
- **`REQ-CORE-07` (Heterogeneous Opponent Mixture & CRN Rollouts):** Blend `hostBoardOrder` and `consensus_adp` per seat via `seat_espn_weight[slot]`, apply rank noise + positional saturation penalties, simulate future user turns via Truth value, and track `survivalMixed`, `survivalEspn`, `survivalConsensus`, `posDeltas`, `topBuildPath`, and `likelyNextTurnPlayers`.
- **`REQ-CORE-08` (Pairwise Take-Now vs. Wait & Finite Algebra):** Compute `missCostA`, `missCostB`, `waitLossPts`, `reachCostPts`, `breakEvenSurvivalPct` (`null` when `missCostA <= 1e-6`), `boardDeltaSpots`, `reachTag`, and `nextTurnWatchlist`. Always emit **exact length 3** `recommendations` sorted descending by `expectedLineupPts` with zero `NaN`/`Inf`.
- **`REQ-CORE-09` (CRN Partition Determinism):** Evaluating candidate subsets independently with the same `seed` must produce bit/float-identical scores regardless of batch partitioning.

## 2. Phase 1 Verification Gate Checklist
- [ ] `cargo test -p draft-sim-core` passes unit tests `(a)` through `(g)` in `@DESIGN.md` §7.
- [ ] `cargo test -p draft-sim-core export_bindings` emits clean TypeScript DTOs to `extension/src/shared/generated.ts`.
- [ ] `python3 python-prep/verify_lp_parity.py` confirms `< 1e-5` parity across PPR, 3WR/2FLEX Half-PPR, and Superflex + TE Premium.
