# Spec 04: Live Platform Adapters (Sleeper & ESPN)

- **Status:** Scaffolded (Phase 0) → Target Implementation: **Phases 4 & 5**
- **Owners:** `extension/src/adapters/sleeper/`, `extension/src/adapters/espn/`

## 1. Requirements & Invariants

- **`REQ-ADP-01` (Idempotent Pick Normalization):** Emit `DraftPickEvent[]` deduplicated by `(draftId, pickNo)` and canonical `catalogPlayerId` via 3-tier matching (`external_ids` → normalized `name+pos+team` → unmatched toast).
- **`REQ-ADP-02` (Sleeper Live Poller & Format Auto-Import):** Poll `GET /v1/draft/{draft_id}/picks` every `1.5–2.0 s` while open & `live`; auto-import `LeagueFormat` from `/v1/draft/{draft_id}` + `/v1/league/{league_id}`.
- **`REQ-ADP-03` (Sleeper 10 MB Storage Guard):** Refresh `/v1/players/nfl` at most once per 24 h and trim immediately to `{ player_id, full_name, pos, team }` (`< 1 MB`) before writing to `chrome.storage.local`.
- **`REQ-ADP-04` (ESPN Isolated Selector Layer):** Isolate all ESPN DOM selectors in `espn/selectors.ts`. Observe picks and visible `hostBoardOrder` via `MutationObserver` in `content-isolated.ts`, plus same-origin `mSettings` normalization.
- **`REQ-ADP-05` (Feature-Flagged Passive ESPN WS Observer):** Keep `content-main.ts` behind an explicit opt-in flag; validate `event.source === window` and `event.origin` on `postMessage`.
- **`REQ-ADP-06` (Zero Cookie Leakage & Read-Only Safety):** Never read/store/transmit `espn_s2` or `SWID`; never open external ESPN WebSockets; never click host `"Draft"` buttons.

## 2. Phases 4 & 5 Verification Gate Checklist
- [ ] Phase 4: Live/mock Sleeper draft picks appear in `<= 3 s` without duplicate application; trimmed player cache verified `< 2 MB`.
- [ ] Phase 5: ESPN mock draft + anonymized replay fixtures under `extension/tests/adapters/` pass; zero cookie reads verified.
