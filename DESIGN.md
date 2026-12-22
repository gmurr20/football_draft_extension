# DESIGN.md — Draft Copilot Architecture & Engineering Specification

**Draft Copilot** is a self-contained **Manifest V3 Chrome Side Panel extension** powered by a **Rust → WebAssembly** full-board fantasy football draft simulator running across a capped pool of dedicated ES-module Web Workers. It operates completely inside Chrome with zero backend servers, zero local daemons, and zero terminal setup for end users.

---

## 1. Product Goal & Hard Non-Goals

### 1.1 Product Goal
Sit inside Chrome's **Side Panel** (`320–420 px` wide) during live or mock NFL fantasy football drafts (ESPN, Sleeper, and offline Manual mode), track picks, keepers, and league rules in real time, show the user's next projected turn, and render **strictly 3 player recommendations sorted highest to lowest** by **optimal expected weighted weekly starting points** (`J(R)`):
- Accounts for full-roster construction shifts across remaining rounds (`posDeltas`, `topBuildPath`, `likelyNextTurnPlayers`).
- Prices bye weeks and starter injury depth organically against calibrated positional streaming waiver floors (`waiver_ppg`).
- Models coupled handcuff contingencies (`starter_id == OUT -> contingent_ppg`) with configurable risk preference (`"neutral" | "insurance" | "lottery"`).
- Quantifies pairwise **Take-Now vs. Wait** gamble math (`waitLossPts`, `reachCostPts`, `breakEvenSurvivalPct`, `reachTag`, `boardDeltaSpots`) under three parallel survival models (`Mixed`, `ESPN`, `Consensus`).

### 1.2 Format-Agnostic Requirement
- **Primary Baseline Fixture:** 12-team PPR, 1-keeper snake draft (`1 QB / 2 RB / 2 WR / 1 TE / 1 FLEX / 1 DST / 1 K / 7 BENCH`).
- **Arbitrary Format Support:** Works identically for any team count (`4..=20`), any combination of `QB`, `RB`, `WR`, `TE`, `FLEX` (`RB/WR/TE`), `SUPERFLEX` (`QB/RB/WR/TE`), `K`, `DST`, `BENCH`, any reception scoring (`0` / `0.5` / `1.0` PPR), positional reception bonuses (`rec_rb_bonus`, `rec_wr_bonus`, `rec_te_bonus` for TE Premium), and `4`-pt vs `6`-pt passing TDs.
- **Zero Hardcoded Positional Heuristics:** No code path may encode positional thumb-rules (e.g., `"go RB-RB"`, `"prefer WR in FLEX"`, `"fade QB early"`). Roster construction emerges strictly from `J(R)` under the active catalog and `LeagueFormat`.

### 1.3 Explicit Non-Goals & Hard Rules
1. **No server or local daemon** required on draft night.
2. **No auto-picking:** Strictly advisory/read-only. Never click host `"Draft"` buttons or submit picks.
3. **No remote executable code:** Zero `eval()`, `new Function()`, or external JS/WASM URLs. Remote requests are restricted to static JSON endpoints and Sleeper's public read-only REST API.
4. **Browser/Network isolation:** Keep all `chrome.*` APIs, DOM queries, and `fetch()` calls in TypeScript (`extension/src/`), never in Rust/WASM, keeping Chrome Web Store static review transparent.
5. **No `SharedArrayBuffer` or nightly WASM threads:** Do not use `wasm-bindgen-rayon`, nightly `build-std`, `SharedArrayBuffer`, or `COOP`/`COEP: require-corp` headers. Use plain single-threaded `.wasm` instances inside dedicated ES-module Web Workers.
6. **Zero ESPN credential leakage:** Never open a separate external WebSocket to ESPN; never read, store, transmit, or log `espn_s2` or `SWID` cookies.
7. **Storage safety:** Never use `chrome.storage.sync` for catalogs or draft state (100 KB total / 8 KB item limit). Use versioned `chrome.storage.local` (10 MB default quota) and never rely on transient MV3 service-worker globals for live draft state.

---

## 2. Repository Structure

```text
draft-copilot/
├── AGENTS.md                        # Lean always-on rules referencing @DESIGN.md (<12 KB)
├── DESIGN.md                        # Full architecture specification
├── Cargo.toml                       # Workspace: draft-sim-core, draft-sim-wasm, draft-cli
├── crates/
│   ├── draft-sim-core/              # Pure Rust simulation kernel (zero OS/HTTP/browser deps)
│   │   ├── Cargo.toml               # serde, serde_json, ts-rs; optional feature "parallel" -> rayon
│   │   └── src/
│   │       ├── lib.rs
│   │       ├── types.rs             # Shared DTOs annotated with ts-rs
│   │       ├── bitset.rs            # DraftMask([u64; 8]) up to 512 players
│   │       ├── prng.rs              # Seedable deterministic PRNG (SplitMix64 + Xoshiro256++)
│   │       ├── catalog.rs           # Raw stats × LeagueFormat scoring -> flat contiguous arrays
│   │       ├── snake.rs             # Round/slot math, nextUserPick, back-to-back turn lookahead
│   │       ├── opponent.rs          # Per-seat hostBoardOrder vs. consensus ADP mixture + saturation
│   │       ├── lineup.rs            # Exact nested-flex solver, waiver floor, coupled handcuffs
│   │       ├── rollout.rs           # CRN full-board rollouts, root pruning, build-path aggregation
│   │       └── value_reach.rs       # Pairwise Take-Now vs. Wait + break-even survival %
│   ├── draft-sim-wasm/              # cdylib wrapper (pure math I/O only; NO chrome.* or web-sys storage)
│   │   ├── Cargo.toml               # crate-type = ["cdylib", "rlib"], wasm-bindgen, serde-wasm-bindgen
│   │   └── src/lib.rs               # init_catalog(...) & evaluate_candidates(..., subset_ids)
│   └── draft-cli/                   # Native CLI sharing draft-sim-core (with "parallel" rayon feature)
│       ├── Cargo.toml
│       └── src/main.rs              # Pre-Draft Format Discovery, waiver calibration, CRN parity checks
├── python-prep/                     # Offline only (NOT used on draft night)
│   ├── build_catalog.py             # Ingest raw stat projections + bye weeks + handcuff profiles -> JSON
│   └── verify_lp_parity.py          # Cross-check Rust nested-flex solver against PuLP on fixtures
├── data/
│   ├── sample-catalog.json          # ≥250 players with raw weekly stats, byes, ADP, handcuff links
│   └── leagues/
│       └── espn-12tm-ppr-1k.json    # Normalized 12-team PPR 1-keeper fixture
└── extension/                       # Self-contained MV3 Chrome extension (Vite + Vue 3 + TS)
    ├── package.json
    ├── tsconfig.json
    ├── manifest.json
    ├── vite.config.ts               # @vitejs/plugin-vue + @crxjs/vite-plugin (or MV3 multi-entry)
    ├── public/data/
    │   └── default-catalog.json     # Bundled offline baseline snapshot
    └── src/
        ├── wasm/                    # Generated by wasm-pack --target web --release
        ├── shared/
        │   ├── generated.ts         # Emitted by ts-rs from draft-sim-core/src/types.rs
        │   ├── storage.ts           # Versioned chrome.storage.local wrapper + quota guard
        │   └── reducer.ts           # Idempotent pick application, keepers, undo
        ├── workers/
        │   ├── sim.worker.ts        # ES-module worker loading single-threaded .wasm
        │   └── simPool.ts           # Capped worker pool (2..6), CRN fan-out, stateSeq, watchdog
        ├── engine/
        │   └── fallback.ts          # Thin pure-TS Dynamic VBD scorer (only if WASM fails/times out)
        ├── adapters/
        │   ├── types.ts
        │   ├── sleeper/
        │   │   ├── poller.ts        # REST poller inside open side panel + league auto-importer
        │   │   └── normalize.ts
        │   └── espn/
        │       ├── selectors.ts     # All ESPN DOM selectors isolated in ONE file
        │       ├── content-isolated.ts # MutationObserver + hostBoardOrder + mSettings read + bridge
        │       ├── content-main.ts  # Optional MAIN-world passive WebSocket observer (feature-flagged)
        │       └── normalize.ts
        ├── background/
        │   └── service-worker.ts    # Minimal router + sidePanel.setPanelBehavior
        └── sidepanel/
            ├── index.html
            ├── main.ts
            ├── App.vue
            └── components/          # HeaderBar, RecommendationList, RecommendationCard,
                                     # NextTurnWatchlist, ManualControls, RosterDrawer,
                                     # RecentPicks, SetupModal
```

---

## 3. Simulation Engine Design (`crates/draft-sim-core`)

### 3.1 Raw Stat Catalog (`catalog.rs`) — Truth vs. Market
Catalogs store **raw per-game (weekly active) stat projections** rather than pre-baked fantasy point totals so a single catalog dynamically scores any league format:

- **Player Indexing:** Contiguous dense `0..N` (`N <= 512`) sorted by baseline consensus rank/ID at load time.
- **Identity & Metadata:**
  - `id: u16` (`0..N`)
  - `name: String`
  - `team: String` (NFL abbreviation, e.g., `"CIN"`, `"SF"`)
  - `pos_id: u8` (`0 = QB`, `1 = RB`, `2 = WR`, `3 = TE`, `4 = K`, `5 = DST`)
  - `bye_week: u8` (`0` if none, else `1..=18`)
  - `external_ids`: `{ sleeper_id: Option<String>, espn_id: Option<String> }`
- **Raw Weekly Stat Block (`RawStatBlock`):**
  - Passing: `pass_yds: f32`, `pass_td: f32`, `interceptions: f32`
  - Rushing: `rush_yds: f32`, `rush_td: f32`
  - Receiving: `rec: f32`, `rec_yds: f32`, `rec_td: f32`
  - Misc / Turnovers: `fumbles_lost: f32`, `two_pt_conv: f32`
  - Special / Team baseline: `fg_0_39: f32`, `fg_40_49: f32`, `fg_50_plus: f32`, `xp_made: f32`, `dst_base_ppg: f32`
- **Parallel Optional Stat Profiles:**
  - `contingent_stats: Option<RawStatBlock>` — Active projection when `starter_id >= 0` and `starter_id` is `OUT` in week `w`.
  - `ceiling_stats: Option<RawStatBlock>` — Upper-tail projection (e.g., 85th–90th percentile weekly usage) powering late-round `UpsideResidual`.
- **Handcuff, Health & Market Fields:**
  - `starter_id: i16` (`-1` if independent; otherwise catalog `id` of the teammate starter whose absence unlocks `contingent_stats`).
  - `injury_prob: f32` (per-week unavailability probability in `[0.0, 0.5]`).
  - `breakout_prob: f32` (probability in `[0.0, 1.0]` of realizing `ceiling_stats` role).
  - `consensus_adp: f32` (sharp/consensus market ADP).
- **Flat SoA Scoring Compilation:**
  On `CompiledCatalog::new(catalog, league_format)`, multiply raw stats by `LeagueFormat.scoring` (including `ppr` + positional `rec_rb_bonus`, `rec_wr_bonus`, `rec_te_bonus`, `pass_td_pts`, `pass_yd_pts`, `int_pts`, `rush_yd_pts`, `rush_td_pts`, `rec_yd_pts`, `rec_td_pts`, `fumble_lost_pts`, K/DST multipliers) into contiguous `Vec<f32>` arrays:
  - `base_ppg[0..N]`
  - `contingent_ppg[0..N]` (defaults to `base_ppg[p]` if `contingent_stats` is `None`)
  - `ceiling_ppg[0..N]` (defaults to `base_ppg[p]` if `ceiling_stats` is `None`)
- **Zero-Allocation Bitmask (`bitset.rs`):**
  `DraftMask([u64; 8])` tracks up to `512` players in `64` bytes on the stack (`set`, `clear`, `contains`, `iter_unset` via `trailing_zeros`), eliminating heap allocations inside rollout loops.

### 3.2 Pre-Load Keepers & Snake Draft Math (`snake.rs`)
- **Keeper Pre-Lock:** All declared keepers (`team_slot`, `round_cost`, `player_id`) are locked onto their respective rosters and marked in `DraftMask` before Round 1 Pick 1. When the draft reaches a pick corresponding to `(team_slot, round_cost)`, that slot is skipped/auto-resolved as the locked keeper so pick counts, positional scarcity, open slots, and `waiver_ppg` calibrate accurately.
- **Snake Slot Mapping:**
  - `num_teams = T`, `total_rounds = R_total` (sum of starter + bench slots).
  - `overall_pick` (`0`-indexed `0 .. T * R_total`): `round = overall_pick / T`; `offset = overall_pick % T`; `team_slot = offset` if `round % 2 == 0` (or non-snake linear if configured) else `T - 1 - offset` (supports 3rd-round reversal toggle if enabled in `LeagueFormat`).
- **Back-to-Back Wheel Turn Handling:**
  Compute `nextUserPick` and `picksUntilUser` (count of non-keeper opponent picks between the user's current pick and next open user pick).
  - **Edge case:** At snake wheel turns (`1.12` & `2.01`, or `2.12` & `3.01` for slot 1), `0` opponent picks separate the user's two consecutive turns. Raw next-turn survival would trivially be `100%` and raw `VONA` would collapse to `0`.
  - **Rule:** Whenever `0` opponent picks intervene before the user's immediately following open pick, advance the survival/gamble evaluation horizon (`horizonUserPick`) to the **next user pick separated by `>= 1` opponent picks** (while simulating the user's paired wheel pick optimally along each rollout).

### 3.3 Exact Generalized Weekly Lineup Solver (`lineup.rs`)
Across active fantasy weeks `w` (`1..=num_weeks`, default `1..=17`, weighted by `week_weights[w]` such as `1.0` regular season and `1.2..=1.5` in Weeks `15..=17`):

$$J(R) = \mathbb{E}_{\text{CRN}}\!\left[\sum_{w=1}^{W} \text{week\_weights}[w] \cdot \text{OptLineup}(R, w, \omega)\right] + \lambda_{\text{bpa}} \cdot \text{UpsideResidual}(R) + \text{HandcuffRiskAdj}(R)$$

Because standard fantasy flex eligibility is strictly nested (`{RB, WR, TE} ⊂ {QB, RB, WR, TE}`), a 3-stage greedy assignment is mathematically exact (proven equivalent to the Linear Program assignment verified by `python-prep/verify_lp_parity.py`):

1. **Effective Weekly Score Construction (`eff_ppg`):**
   For each rostered player `p ∈ R` in week `w` under CRN availability draw `ω`:
   - If `bye_week[p] == w` or `active(ω, w, p) == false`, `eff_ppg = 0.0`.
   - Else if `starter_id[p] >= 0` and `active(ω, w, starter_id[p]) == false`, `eff_ppg = contingent_ppg[p]`.
   - Else `eff_ppg = base_ppg[p]`.
2. **Stage 1 — Strict Positional Slots (`QB`, `RB`, `WR`, `TE`, `K`, `DST`):**
   For each strict position `pos` requiring `k = slots[pos]` starters, take the top `k` rostered players at `pos` whose `eff_ppg > waiver_ppg[pos]`; pad any remaining unfilled or sub-waiver slots with `waiver_ppg[pos]`.
3. **Stage 2 — `FLEX` Slots (`RB / WR / TE`):**
   From remaining unassigned `{RB, WR, TE}` players, take top `slots.flex` scores exceeding `flex_waiver = max(waiver_ppg[RB], waiver_ppg[WR], waiver_ppg[TE])`; pad remaining slots with `flex_waiver`.
4. **Stage 3 — `SUPERFLEX` Slots (`QB / RB / WR / TE`):**
   From remaining unassigned `{QB, RB, WR, TE}` players, take top `slots.superflex` scores exceeding `sflex_waiver = max(waiver_ppg[QB], flex_waiver)`; pad remaining slots with `sflex_waiver`.

#### Critical Invariants in `lineup.rs`:
- **Non-zero `waiver_ppg[pos]`:** Self-calibrated at catalog/league initialization by simulating a fast baseline draft to completion and taking the `k`-th unrostered free agent per position (with reasonable minimum positive floor and user override support). Consequently, a single QB/TE/K/DST bye week only costs `(starter_ppg - waiver_ppg[pos])` for 1 week rather than `starter_ppg`, preventing wasteful mid-round backup QB/K/DST picks.
- **Zero Double-Counting of Bench Roles:**
  - *Bye & Injury Depth (`byeAndDepthDelta`):* Difference between full `OptLineup` across bye/injury draws vs. healthy starters padded purely by `waiver_ppg`.
  - *Coupled Handcuffs (`handcuffEvDelta`):* Marginal gain attributable specifically to `starter_id == OUT -> contingent_ppg` swaps. `handcuff_mode` (`"neutral" | "insurance" | "lottery"`) adds a small bounded quantile risk preference (`0.0` in `"neutral"`, `+alpha * (p10Pts - meanPts)` weighting in `"insurance"` rewarding own-starter floor protection, `+alpha * (p90Pts - meanPts)` in `"lottery"` rewarding external contingent ceiling).
  - *Breakout Upside (`upsideResidual`):* `sum_{p in bench(R)} breakout_prob[p] * max(0.0, ceiling_ppg[p] - starter_threshold[pos[p]])`, scaled by `lambda_bpa` (default small e.g. `0.15`, tunable in `SetupModal`).
- **Decomposition Fields Returned:** `expectedLineupPts` (`J(R)` primary sort key), `startingLineupPts`, `byeAndDepthDelta`, `handcuffEvDelta`, `upsideResidual`, `p10Pts`, `p90Pts`.

### 3.4 Heterogeneous Opponent Mixture & CRN Rollouts (`opponent.rs`, `rollout.rs`)
- **Root Candidate Pruning:** Pre-filter available players to top `~12` root candidates: union of top `3–4` per draftable position by fast dynamic slot-adjusted VBD + top market rankers, ensuring positional build pivots are always represented while keeping per-pick simulation under `1.5 s`.
- **Opponent Pick Policy (`opponent.rs`):**
  - Each opponent seat `s` has `w_host = seat_espn_weight[s] ∈ [0.0, 1.0]` (`1.0` = live `hostBoardOrder` / room default rank, `0.0` = `consensus_adp`; presets `"espn" => 0.85`, `"mixed" => 0.50`, `"sharp" => 0.15`).
  - Blended effective rank for available player `p`: `blended_rank = w_host * host_rank[p] + (1.0 - w_host) * adp_rank[p]`.
  - Perturb with deterministic CRN Gumbel/Gaussian rank noise (`sigma` scaling gently with round) and apply **positional saturation penalties**:
    - Once an opponent fills required starters + reasonable depth at a position (especially `1-QB`, `K`, `DST`, `TE`), apply progressive rank penalties (`+penalty_spots`) and enforce hard roster/positional caps (`K`/`DST` typically drafted only in final rounds unless already elite).
- **Simulated Future User Policy:**
  On future user turns inside a rollout, select the available player maximizing fast incremental **Truth** starting-lineup value (fast analytical marginal `OptLineup` + waiver-floor delta), **never** `hostBoardOrder`. This captures taking a scarce market target now and rebounding onto an undervalued sleeper (`boardDeltaSpots > 0`) on the next turn.
- **Common Random Numbers (CRN) Across Workers:**
  Derive independent deterministic sub-streams via `SplitMix64(seed ^ tag ^ rollout_idx)` for:
  1. Opponent pick noise per `(rollout_idx, overall_pick_no)`.
  2. Weekly player injury/availability draws `(rollout_idx, season_draw_idx, week, player_id)`.
  Because sub-streams depend ONLY on `(seed, rollout_idx)` and NOT on which root candidate or worker runs first, Candidate A on Worker 1 and Candidate B on Worker 4 face the **exact same opponent noise and injury seasons**.
- **Three Parallel Survival Metrics (up to `horizonUserPick`):**
  - `survivalMixed`: Survival fraction under the configured per-seat opponent mixture.
  - `survivalEspn`: Survival fraction when all opponent seats use `"espn"` (`w_host = 0.85..1.0`).
  - `survivalConsensus`: Survival fraction when all opponent seats use `"sharp"` (`w_host = 0.0..0.15`).
- **Roster Construction Summaries per Root Candidate:**
  - `targetSlot`: Primary slot filled (`"QB"`, `"RB"`, `"WR"`, `"TE"`, `"FLEX"`, `"SUPERFLEX"`, `"BENCH"`, `"K"`, `"DST"`).
  - `posDeltas`: Per-position expected weekly starting point contribution delta (`{ QB, RB, WR, TE, FLEX, K, DST }`) vs. `#2` (for `#1`) or vs. `#1` (for `#2` and `#3`).
  - `topBuildPath`: Modal position sequence across the user's current + next 3 picks (e.g., `"R1 RB → R2 WR → R3 WR → R4 TE"`).
  - `likelyNextTurnPlayers`: Top `2–3` specific players most frequently available & selected by the user at `horizonUserPick` conditioned on drafting this candidate now.

### 3.5 Value vs. Reach / Pairwise Take-Now vs. Wait (`value_reach.rs`)
Compare pair `(A, B)`:
- For Rank `#1`: `A = #1`, `B = #2` (runner-up).
- For Rank `#2`: `A = #2`, `B = #1`.
- For Rank `#3`: `A = #3`, `B = #1`.

Using paired CRN draws (supplemented by a fast targeted conditional batch of `64` CRN draws evaluating the 2-turn joint outcomes `(A now, B next if survives else fallback_B)` vs `(B now, A next if survives else fallback_A)` on identical CRN seeds so variance never suffers from small joint sample counts):
- `V(A, B)`: Expected `J(R)` when user secures both `A` and `B` across the two turns.
- `V(B, fallback_A)`: Expected `J(R)` when user takes `B` now, `A` is sniped before `horizonUserPick`, and user takes best surviving `fallback_A`.
- `V(A, fallback_B)`: Expected `J(R)` when user takes `A` now, `B` is sniped before `horizonUserPick`, and user takes best surviving `fallback_B`.
- `missCostA = max(0.0, V(A, B) - V(B, fallback_A))`
- `missCostB = max(0.0, V(A, B) - V(A, fallback_B))`
- `waitLossPts = (1.0 - survivalA) * missCostA` (using `survivalMixed`)
- `reachCostPts = (1.0 - survivalB) * missCostB`
- `breakEvenSurvivalPct`:
  - If `missCostA <= 1e-6`: emit `null` + `breakEvenLabel = "wait-dominant"` (never `NaN`/`Inf`).
  - Else `s_star = 1.0 - (reachCostPts / missCostA)`:
    - If `s_star <= 0.0`: `0`, label `"wait-dominant"`.
    - If `s_star >= 1.0`: `100`, label `"lock-now"`.
    - Else `round(s_star * 100.0)` integer `0..=100`, label `"threshold"`.
- `boardDeltaSpots = hostBoardRank - userTruthRank` (`> 0` means host room buries the player relative to Truth value; `< 0` means market overdrafts the player).
- `reachTag`:
  - `"value-lock"`: `boardDeltaSpots >= -3` and `survivalMixed < 0.45` (great value and won't survive).
  - `"justified-reach"`: `boardDeltaSpots <= -6` (or reaching ahead of host board) yet `survivalMixed < (s_star)` so waiting loses EV.
  - `"wait-target"`: `survivalMixed >= 0.65` and `waitLossPts < reachCostPts`.
  - `"toss-up"`: Near-tie (`|expectedLineupPts(A) - expectedLineupPts(B)| < 0.35`).
- `nextTurnWatchlist`: Top `1–2` available players outside the top 3 recommendations with `survivalMixed >= 0.60` ranked by `boardDeltaSpots` + Truth VBD.
- **Output Invariant:** `recommendations` ALWAYS has **exact length 3** (if `< 3` players remain undrafted in extreme end-of-draft edge cases, pad from remaining pool/waiver placeholders so UI contract never breaks), sorted descending by `expectedLineupPts`.

---

## 4. WebAssembly Boundary & Manifest V3 Worker Pool

### 4.1 Manifest V3 Configuration (`extension/manifest.json`)
- `"manifest_version": 3`
- `"permissions": ["sidePanel", "storage", "activeTab"]`
- `"host_permissions"`:
  - `"https://api.sleeper.app/*"`
  - `"https://sleeper.com/*"`
  - `"https://fantasy.espn.com/*"`
  - `"https://lm-api-reads.fantasy.espn.com/*"` (for reading normalized settings inside active ESPN contexts if needed, or strictly via content script on `fantasy.espn.com`)
- `"content_security_policy"`:
  ```json
  {
    "extension_pages": "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' 'wasm-unsafe-eval'; object-src 'self';"
  }
  ```
- `"side_panel": { "default_path": "src/sidepanel/index.html" }`
- Background service worker calls `chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true })`.

### 4.2 Worker Pool Protocol (`sim.worker.ts` & `simPool.ts`)
- **Build Target:** `wasm-pack build crates/draft-sim-wasm --target web --release --out-dir ../../extension/src/wasm` on **stable** Rust.
- **Pool Sizing:** `const poolSize = Math.min(Math.max((navigator.hardwareConcurrency || 2) - 1, 2), 6);` instantiated inside the open Side Panel document (which enjoys full DOM/Worker lifetime while open during the draft, avoiding MV3 service-worker 30s suspension!).
- **Lifecycle Messages:**
  1. `INIT_CATALOG { catalogJson, leagueFormatJson }` -> Each worker initializes its thread-local `CompiledSimulationContext` (including self-calibrated `waiver_ppg` and Truth baseline ranks). Returns `{ ok: true, calibratedWaiverPpg, truthRanks }`.
  2. `PRUNE_AND_PREPARE { draftStateJson }` -> Lightweight call on Worker 0 (or deterministic root pruner) returning the `~12` pruned root `candidateIds` in `< 2 ms`.
  3. `EVAL_SUBSET { stateSeq, seed, draftStateJson, simConfigJson, subsetIds, allRootIds }` -> Partition `~12` root candidates across the `poolSize` workers (`2–3` candidates per worker), passing the **exact same `seed`** and `stateSeq`. Each worker runs full CRN rollouts for its `subsetIds` and returns raw `CandidateRolloutSummary[]`.
  4. `FINALIZE_RANKING { stateSeq, seed, summariesJson, draftStateJson, simConfigJson }` -> Worker 0 runs pairwise `value_reach` conditional refinement on the top 3 sorted summaries (`< 15 ms`) and emits the complete `SimEvaluationResponse` (`recommendations` of exact length 3 + `nextTurnWatchlist`).
- **Concurrency & Fault Tolerance:**
  - Monotonic `stateSeq`: Any in-flight response with `msg.stateSeq < currentStateSeq` is discarded immediately when rapid picks arrive.
  - `2,500 ms` Watchdog: If a worker fails to respond within `2,500 ms`, `simPool` terminates and respawns that worker (`new Worker(...)` + `INIT_CATALOG`), and immediately computes a synchronous result via `src/engine/fallback.ts` (`engineMode: "ts-fallback"` badge in HeaderBar) so the user is never left without recommendations on the clock.
- **Latency Budget:** Round 1 (12 teams × 16 rounds = 192 picks, 12 root candidates × ~150–250 CRN rollouts partitioned across 4–6 workers) completes in **< 500–1,200 ms** in Chrome.

---

## 5. Platform Adapters (`extension/src/adapters/`)

### 5.1 Canonical Pick Normalization & Matching
Every adapter emits `DraftPickEvent`:
```ts
interface DraftPickEvent {
  draftId: string;
  pickNo: number;          // 1-indexed overall pick
  round: number;           // 1-indexed round
  teamSlot: number;        // 0-indexed draft seat (0..numTeams-1)
  catalogPlayerId: number | null;
  rawPlayerName?: string;
  rawPos?: string;
  rawTeam?: string;
  isKeeper: boolean;
  source: 'sleeper' | 'espn-dom' | 'espn-ws' | 'manual';
  timestampMs: number;
}
```
- **Idempotent Reducer (`reducer.ts`):** Deduplicates by `(draftId, pickNo)` and prevents any `catalogPlayerId` from being drafted twice. Supports `APPLY_PICKS`, `MARK_DRAFTED`, `UNDO_LAST_PICK`, `SET_KEEPERS`, and `RESET_DRAFT`.
- **3-Tier Player Matcher:**
  1. Exact `external_ids.sleeper_id` or `external_ids.espn_id`.
  2. Normalized name (lowercase, strip suffixes `Jr./Sr./II/III/IV`, punctuation, whitespace) + `pos` + NFL `team` alias (`JAC`/`JAX`, `WAS`/`WSH`, `LAR`/`LA`).
  3. Fuzzy name + `pos` match; if ambiguous or unmatched, emit an `UnmatchedPickNotice` toast in the Side Panel prompting 1-click manual resolution while still advancing the pick counter.

### 5.2 Sleeper Adapter (`src/adapters/sleeper/`)
- **Live Polling (`poller.ts`):** Runs inside the open Side Panel while a Sleeper draft ID/URL is connected:
  - Bootstrap: `GET https://api.sleeper.app/v1/draft/{draft_id}` (extracts `type`, `status`, `settings`, `slot_to_roster_id`, `draft_order`) and, if `league_id` exists, `GET https://api.sleeper.app/v1/league/{league_id}` (`roster_positions`, `scoring_settings`).
  - Live loop: Poll `GET https://api.sleeper.app/v1/draft/{draft_id}/picks` every `1,750 ms` (`~34 req/min`, safely below Sleeper's `1,000 req/min` rate limit). Back off exponentially on HTTP `429` or network errors; switch to `5,000 ms` when status is `pre_draft` and stop polling when `complete`.
- **14+ MB Player Dictionary Guard:**
  - Fetch `GET https://api.sleeper.app/v1/players/nfl` **at most once per 24 hours** (and only if a Sleeper `player_id` isn't already mapped in `catalog.external_ids.sleeper_id` or `pick.metadata`!).
  - Note: Sleeper pick objects already include `metadata: { first_name, last_name, position, team }` on most drafts! Use `pick.metadata` + `catalog.external_ids.sleeper_id` immediately so drafts work with **zero delay**, and when refreshing `/v1/players/nfl`, immediately strip every entry down to `[fullName, pos, team]` for fantasy-relevant offensive/K/DST positions (`< 450 KB` JSON) before saving to `chrome.storage.local`.

### 5.3 ESPN Adapter (`src/adapters/espn/`)
- **Selector Isolation (`selectors.ts`):** Every CSS selector, data-testid, and DOM pattern for ESPN's draft room lives in `selectors.ts` with fallback chains so UI tweaks require editing only one file.
- **Layer 1 — Isolated Content Script (`content-isolated.ts`):**
  - Attaches a debounced `MutationObserver` (`100 ms` batch window) to the draft pick feed / draft board container and visible available-player queue table.
  - Extracts `DraftPickEvent[]` and live visible `hostBoardOrder: number[]` (mapped catalog IDs of ESPN's top visible available queue) and forwards normalized messages via `chrome.runtime.sendMessage` -> `chrome.storage.local` / Side Panel port.
  - Reads league settings (`mSettings`: `draftSettings`, `rosterSettings.lineupSlotCounts`, `scoringSettings.scoringItems`) via same-origin read inside the authenticated page context and strips everything except normalized `LeagueFormat` numbers—never reading or touching `document.cookie`.
- **Layer 2 — Optional Passive MAIN-World WebSocket Observer (`content-main.ts`):**
  - Disabled by default (`enableEspnWsObserver: false` feature flag in `SetupModal`).
  - Wraps `window.WebSocket` passively in `"world": "MAIN"` to inspect incoming text frames matching ESPN draft pick tokens (`SELECTED` / `AUTOPICK`), emitting strictly sanitized `{ sourceTag, rawFrameSummary }` via `window.postMessage` to `content-isolated.ts` (validated by `event.source === window`, `event.origin === 'https://fantasy.espn.com'`, and schema check).
- **Always-On Manual Fallback:** Fuzzy-search `Mark Drafted` + `Undo Last` bar remains 1 click away in the Side Panel at all times.

---

## 6. Side Panel UI Specification (`320–420 px` Draft Cockpit)

Designed as a high-contrast, dark-mode tactical cockpit with zero horizontal overflow at `320 px` width:

1. **HeaderBar (`HeaderBar.vue`):**
   - Platform pill (`ESPN` / `Sleeper` / `Manual`), Engine pill (`WASM Live` + latency ms / `TS Fallback`), Catalog badge + age.
   - Draft clock status: `Rd R · Pk P (#Overall)` and prominent status banner: **`ON THE CLOCK`** (pulsing accent) or **`Next: #Z (in N picks)`** (plus wheel indicator when back-to-back).
   - Gear button opening `SetupModal.vue`.
2. **Primary Surface — Strictly 3 Recommendation Cards (`RecommendationList.vue` / `RecommendationCard.vue`):**
   - Always renders `#1`, `#2`, `#3` sorted descending by `expectedLineupPts`.
   - **Row 1 (Identity & Primary Value):** Rank badge, Player Name, `POS · TEAM · Bye W`, `expectedLineupPts` (`+Δ` vs `#2`, or `-Δ` vs `#1`), `Target Slot` pill.
   - **Row 2 (Roster Construction Shift):** Compact `posDeltas` chips (e.g., `RB +2.4 · WR -1.8`), `topBuildPath` (`R1 RB → R2 WR → R3 WR → R4 TE`), and `Next turn:` `likelyNextTurnPlayers`.
   - **Row 3 (Value / Gamble Strip):** `reachTag` badge (`VALUE LOCK` / `JUSTIFIED REACH` / `WAIT TARGET` / `TOSS-UP`), `boardDeltaSpots` (`+14 vs Host` or `Reach -8`), survival pills (`Mix 42% · ESPN 78% · ADP 28%`), and break-even verdict (`Need ≥55% to wait` / `Lock now` / `Wait-dominant`).
   - **Row 4 (Decomposition & Quick Actions):** `Bye/Depth +0.9 · Cuff +0.4 · Upside +0.3 · p10/p90 124–141`, concise 1-line `reasonLine`, plus hover/tap quick buttons: `My Pick` and `Taken`.
3. **Below the Fold / Collapsible Drawers:**
   - **`NextTurnWatchlist.vue`:** 1–2 high-value sleepers likely (`≥60%` mixed survival) to make it back to the user's next turn.
   - **`ManualControls.vue`:** Instant keyboard-friendly fuzzy search (`Enter` = Taken by Opponent, `Shift+Enter` or button = Drafted by Me), `Undo`, `Reset`.
   - **`RosterDrawer.vue`:** User's filled starters, keepers (`K` badge), flex assignments, bench slots, and bye-week collision indicator.
   - **`RecentPicks.vue`:** Last `8` picks with round/pick label and 1-click undo/reassign.
   - **`SetupModal.vue`:** Catalog selector / JSON+CSV uploader, League Format editor / JSON importer, Draft Slot (`1..N`), Keeper editor, Opponent Room Sharpness (`"espn" | "mixed" | "sharp"` + per-seat overrides), `handcuff_mode` (`"neutral" | "insurance" | "lottery"`), `lambda_bpa`, Playoff Week Weights (`W15–W17`).

---

## 7. Phased Execution Plan & Verification Gates

### Phase 0 — Scaffold & Docs
- Create `/AGENTS.md`, `/DESIGN.md`, Cargo workspace (`draft-sim-core`, `draft-sim-wasm`, `draft-cli`), Vite + Vue 3 + MV3 extension scaffold, `data/sample-catalog.json` (≥250 players with raw weekly stats, byes, ADP, handcuff links) synced to `extension/public/data/default-catalog.json`, and `data/leagues/espn-12tm-ppr-1k.json`.
- **Verification Gate:**
  1. `cargo check --workspace` passes with zero errors.
  2. `cd extension && npm run build` emits `extension/dist/manifest.json` and compiled side panel bundle ready to load unpacked in Chrome.

### Phase 1 — Rust Core (`draft-sim-core`) & Parity Tests
- Implement `types`, `bitset`, `prng`, `catalog`, `snake`, `opponent`, `lineup`, `rollout`, `value_reach`, plus `ts-rs` DTO generation to `extension/src/shared/generated.ts` and `python-prep/verify_lp_parity.py`.
- **Verification Gate:** `cargo test --workspace` + `python3 python-prep/verify_lp_parity.py` pass:
  - (a) Keeper pre-lock & snake back-to-back wheel turn lookahead (`1.12`/`2.01` and `2.12`/`3.01`).
  - (b) Exact nested-flex solver parity vs. brute-force and `PuLP` LP solver across `2RB/2WR/1FLEX` PPR, `3WR/2FLEX` Half-PPR, and `Superflex + TE Premium` within `1e-5`.
  - (c) Bye waiver-floor test confirming drafting a backup QB purely for 1 bye week loses EV vs. `waiver_ppg[QB]` + skill depth.
  - (d) Coupled handcuff trigger (`starter_id == OUT -> contingent_ppg`) + `"insurance"` (`p10Pts`) vs `"lottery"` (`p90Pts`) directional shifts.
  - (e) Pairwise break-even algebra & `missCostA <= 1e-6 -> null` guard (zero `NaN`/`Inf`).
  - (f) Room sharpness shift (`seat_espn_weight` `1.0 -> 0.0`) shifting `survivalEspn` vs `survivalConsensus`.
  - (g) Fixed-seed CRN determinism across arbitrary candidate subset partitions.

### Phase 2 — WASM Wrapper & Worker Pool (`draft-sim-wasm` + `simPool.ts`)
- Implement `draft-sim-wasm` (`init_catalog`, `evaluate_candidates`), build with `wasm-pack` on stable Rust, implement `sim.worker.ts`, `simPool.ts`, and `fallback.ts`.
- **Verification Gate:**
  - `wasm-pack build crates/draft-sim-wasm --target web --release --out-dir ../../extension/src/wasm` succeeds on stable Rust.
  - Automated parity test confirms identical CRN outputs between native Rust (`draft-cli` / single-batch) and multi-worker partitioned WASM execution within `1e-4` float tolerance.
  - Static bundle audit verifies zero `eval(`, `new Function`, or remote JS/WASM URLs in `extension/dist/`.

### Phase 3 — Side Panel UI + Manual Draft Mode
- Build full Vue 3 cockpit (`HeaderBar`, `RecommendationList`/`Card`, `NextTurnWatchlist`, `ManualControls`, `RosterDrawer`, `RecentPicks`, `SetupModal`) wired to `chrome.storage.local`, `reducer.ts`, and `simPool.ts`.
- **Verification Gate:**
  - Complete a simulated/manual draft via `ManualControls` + reducer/UI tests.
  - State survives page reload and worker respawn.
  - Strictly 3 cards always render sorted descending by `expectedLineupPts` at `320–420 px` with zero horizontal scroll.
  - Round 1 full-board evaluation completes comfortably inside `1.5–2.0 s`.

### Phase 4 — Sleeper Live Adapter
- Implement `adapters/sleeper/poller.ts` and `normalize.ts` with league auto-import and trimmed `<10 MB` daily `/v1/players/nfl` cache.
- **Verification Gate:** Live/mock Sleeper draft verification + unit tests for idempotency, rate-limit backoff, and trimmed cache size well under `10 MB`.

### Phase 5 — ESPN Live Adapter
- Implement `adapters/espn/selectors.ts`, `content-isolated.ts`, feature-flagged `content-main.ts`, `normalize.ts`, and anonymized replay fixtures under `extension/tests/adapters/`.
- **Verification Gate:** Fixture replay tests + live ESPN mock draft check pass; manual override seamlessly patches picks; audit confirms zero cookie access/transmission.

### Phase 6 — Offline Prep & Format Discovery (`draft-cli`, `python-prep/`)
- Complete `python-prep/build_catalog.py` and `draft-cli` Pre-Draft Format Discovery (`500+` simulated drafts per slot outputting winning build archetypes, FLEX positional split %, and self-calibrated `waiver_ppg` JSON).
- **Verification Gate:** `cargo run --release -p draft-cli -- discover ...` outputs reproducible archetype summary and calibrated `waiver_ppg` JSON for `data/leagues/espn-12tm-ppr-1k.json`.
