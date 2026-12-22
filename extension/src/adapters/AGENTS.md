# extension/src/adapters/AGENTS.md — Host-Page & API Adapter Rules

Inherits `/AGENTS.md` and `/extension/AGENTS.md` (see `@DESIGN.md` §5 and `/specs/04-platform-adapters.spec.md`).

## 1. Universal Adapter Rules
- **Read-Only Advisory:** Adapters observe picks, settings, and board order only. **Never** click, dispatch synthetic events to, or mutate `"Draft"`, `"Queue"`, or `"Autopick"` controls on ESPN or Sleeper.
- **Idempotent Events:** Emit canonical `DraftPickEvent[]` keyed by `(draftId, pickNo)` and deduplicated through `src/shared/reducer.ts`.
- **3-Tier Player Resolution:** Match by `(1) external_ids`, `(2) normalized name + pos + team alias`, `(3) fuzzy name + pos -> UnmatchedPickNotice manual confirmation`.

## 2. Sleeper Adapter (`sleeper/`)
- Poll `GET https://api.sleeper.app/v1/draft/{draft_id}/picks` every `1.5–2.0 s` only while the Side Panel is open and draft status is active (`~30–40 req/min`, far under Sleeper's `1,000 req/min` ceiling).
- **14+ MB Dictionary Trap:** Never write raw `/v1/players/nfl` payloads into `chrome.storage.local`. Prefer pick `metadata` + catalog `sleeper_id`; when refreshing `/v1/players/nfl` (at most once per 24 h), immediately trim to `{ player_id, full_name, pos, team }` for fantasy positions (`< 1 MB`) before saving.

## 3. ESPN Adapter (`espn/`)
- **Single-File Selector Rule:** Every ESPN CSS selector and DOM attribute pattern **must** live in `espn/selectors.ts`—never hardcode CSS selectors inside `content-isolated.ts` or `normalize.ts`.
- **Zero Auth Leakage:** Read strictly from the active logged-in ESPN draft tab. Never read, store, log, or transmit `espn_s2` or `SWID` cookies, and never open an external WebSocket to ESPN servers.
- **Feature-Flagged MAIN World (`content-main.ts`):** Passive WebSocket frame inspection must stay disabled by default behind an explicit feature flag and validate `event.source === window`, `event.origin === "https://fantasy.espn.com"`, and payload schema tags before bridging to `content-isolated.ts`.
