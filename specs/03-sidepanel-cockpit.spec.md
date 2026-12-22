# Spec 03: Side Panel Draft Cockpit & Manual Draft Mode

- **Status:** Scaffolded (Phase 0) → Target Implementation: **Phase 3**
- **Owners:** `extension/src/sidepanel/`, `extension/src/shared/storage.ts`, `extension/src/shared/reducer.ts`

## 1. Requirements & Invariants

- **`REQ-UI-01` (320–420 px Above-the-Fold Cockpit):** Zero horizontal scroll at `320 px` width; `HeaderBar` + all **3 Recommendation Cards** fit cleanly above the fold during an active pick clock.
- **`REQ-UI-02` (Strict 3-Card Display Contract):** Render `#1`, `#2`, `#3` sorted descending by `expectedLineupPts`, displaying identity, `Target Slot`, roster shift strip (`posDeltas`, `topBuildPath`, `likelyNextTurnPlayers`), value/gamble strip (`boardDeltaSpots`, 3 survivals, `reachTag`, `breakEvenSurvivalPct` verdict), decomposition (`Bye/Depth`, `Cuff EV`, `Upside`, `p10/p90`), `reasonLine`, and quick draft buttons.
- **`REQ-UI-03` (Below-the-Fold Controls):** `NextTurnWatchlist` (`1–2` players), `ManualControls` (fuzzy search `Mark Drafted`, `Drafted by Me`, `Undo Last`, `Reset`), `RosterDrawer`, `RecentPicks`, and `SetupModal` (catalog dropdown/JSON/CSV import, draft slot, keepers, seat sharpness, `handcuff_mode`, `lambda_bpa`, playoff weights).
- **`REQ-UI-04` (Durable MV3 Storage):** Persist all state in versioned `chrome.storage.local` with `onChanged` reactivity so reloads and worker restarts lose zero picks.
- **`REQ-UI-05` (Latency Target):** Round 1 full-board evaluation completes within `1.5–2.0 s` in Chrome.

## 2. Phase 3 Verification Gate Checklist
- [ ] Complete an end-to-end draft via `ManualControls` with keeper pre-locks, undo, reload survival, and worker restart recovery.
- [ ] Verify 3-card invariant and `< 2.0 s` Round 1 evaluation latency.
