/**
 * ESPN isolated-world content script (`Phase 5`).
 *
 * Strictly READ-ONLY advisory:
 * - Observes pick history and visible available-player queue (`hostBoardOrder`) via a
 *   debounced `100 ms` `MutationObserver` using ONLY selectors from `./selectors`.
 * - Reads `mSettings` via same-origin authenticated tab fetch (`credentials: 'include'`)
 *   without ever accessing or logging browser cookies, stripping everything except `LeagueFormat`.
 * - Bridges validated optional passive WebSocket frames from `content-main.ts`.
 * - NEVER clicks or dispatches events to ESPN draft, queue, or autopick controls.
 */

import type { LeagueFormat } from '../../shared/generated';
import {
  normalizeEspnMSettings,
  parseEspnWsPickFrame,
  type EspnMSettingsPayload,
  type EspnWsPickFrame,
  type RawEspnDomPick,
  type RawEspnQueueRow,
} from './normalize';
import {
  queryEspnAll,
  queryEspnFirst,
  readEspnAttr,
} from './selectors';

const ESPN_ALLOWED_ORIGIN = 'https://fantasy.espn.com';
const ESPN_WS_BRIDGE_TAG = 'DRAFT_COPILOT_ESPN_WS_V1';
const MUTATION_DEBOUNCE_MS = 100;

export interface EspnDraftContext {
  draftId: string;
  leagueId: string | null;
  seasonId: number | null;
}

export interface EspnDraftSnapshotMessage {
  type: 'ESPN_DRAFT_SNAPSHOT';
  draftId: string;
  rawPicks: RawEspnDomPick[];
  rawQueue: RawEspnQueueRow[];
  timestampMs: number;
}

export interface EspnLeagueSettingsMessage {
  type: 'ESPN_LEAGUE_SETTINGS';
  league: LeagueFormat;
}

export interface EspnWsPickFrameMessage {
  type: 'ESPN_WS_PICK_FRAME';
  draftId: string;
  frame: EspnWsPickFrame;
  timestampMs: number;
}

/** Extracts `leagueId`, `seasonId`, and a stable `draftId` from an ESPN draft URL. */
export function extractEspnDraftContext(urlStr: string): EspnDraftContext {
  let leagueId: string | null = null;
  let seasonId: number | null = null;
  let mockDraftId: string | null = null;

  try {
    const url = new URL(urlStr);
    const params = url.searchParams;

    const rawLeague = params.get('leagueId') ?? params.get('leagueid');
    if (rawLeague && /^\d+$/.test(rawLeague.trim())) {
      leagueId = rawLeague.trim();
    }

    const rawSeason = params.get('seasonId') ?? params.get('seasonid');
    if (rawSeason && /^\d{4}$/.test(rawSeason.trim())) {
      seasonId = Number(rawSeason.trim());
    }

    const rawDraft = params.get('draftId') ?? params.get('roomId');
    if (rawDraft && rawDraft.trim().length > 0) {
      mockDraftId = rawDraft.trim();
    }
  } catch {
    // Ignore malformed URLs and fall back to default context
  }

  const draftId = leagueId
    ? `espn-${leagueId}-${seasonId ?? new Date().getFullYear()}`
    : mockDraftId
      ? `espn-mock-${mockDraftId}`
      : 'espn-draft-active';

  return { draftId, leagueId, seasonId };
}

/** Scrapes pick history rows and visible available-player queue rows using centralized selectors. */
export function scrapeEspnDomSnapshot(root: ParentNode): {
  rawPicks: RawEspnDomPick[];
  rawQueue: RawEspnQueueRow[];
} {
  const pickContainer = queryEspnFirst(root, 'pickHistoryContainer') ?? root;
  const pickItems = queryEspnAll(pickContainer, 'pickHistoryItem');
  const rawPicks: RawEspnDomPick[] = [];

  for (const item of pickItems) {
    const nameEl = queryEspnFirst(item, 'pickPlayerName');
    const playerName = nameEl?.textContent?.trim() ?? '';
    if (!playerName) continue;

    const pickNoEl = queryEspnFirst(item, 'pickNo');
    const metaEl = queryEspnFirst(item, 'pickPlayerMeta');
    const teamSlotEl = queryEspnFirst(item, 'pickTeamSlot');

    const pickNo = readEspnAttr(item, 'pickNo') ?? pickNoEl?.textContent?.trim() ?? null;
    const round = readEspnAttr(item, 'round');
    const teamSlot = readEspnAttr(item, 'teamSlot') ?? teamSlotEl?.textContent?.trim() ?? null;
    const espnPlayerId = readEspnAttr(item, 'playerId');
    const keeperAttr = readEspnAttr(item, 'keeper');
    const isKeeper = keeperAttr === 'true' || keeperAttr === '1';

    rawPicks.push({
      pickNo,
      round,
      teamSlot,
      playerName,
      posTeamText: metaEl?.textContent?.trim() || undefined,
      espnPlayerId,
      isKeeper,
    });
  }

  const queueContainer = queryEspnFirst(root, 'playerQueueContainer') ?? root;
  const queueRows = queryEspnAll(queueContainer, 'playerQueueRow');
  const rawQueue: RawEspnQueueRow[] = [];

  for (let i = 0; i < queueRows.length; i++) {
    const row = queueRows[i];
    const nameEl = queryEspnFirst(row, 'queuePlayerName');
    const playerName = nameEl?.textContent?.trim() ?? '';
    if (!playerName) continue;

    const metaEl = queryEspnFirst(row, 'queuePlayerPosTeam');
    const espnPlayerId = readEspnAttr(row, 'playerId');

    rawQueue.push({
      playerName,
      posTeamText: metaEl?.textContent?.trim() || undefined,
      espnPlayerId,
      rank: i + 1,
    });
  }

  return { rawPicks, rawQueue };
}

function sendRuntimeMessageSafe(
  message: EspnDraftSnapshotMessage | EspnLeagueSettingsMessage | EspnWsPickFrameMessage
): void {
  try {
    if (typeof chrome !== 'undefined' && chrome.runtime?.sendMessage) {
      void chrome.runtime.sendMessage(message).catch(() => {
        // Side panel or background receiver may not be listening yet.
      });
    }
  } catch {
    // Ignore extension context invalidation on reload.
  }
}

function snapshotFingerprint(rawPicks: RawEspnDomPick[], rawQueue: RawEspnQueueRow[]): string {
  const pickSig = rawPicks
    .map((p) => `${p.pickNo ?? ''}:${p.espnPlayerId ?? p.playerName}`)
    .join('|');
  const queueSig = rawQueue
    .slice(0, 40)
    .map((q) => q.espnPlayerId ?? q.playerName)
    .join(',');
  return `${pickSig}##${queueSig}`;
}

/**
 * Fetches ESPN `mSettings` using the tab's authenticated browser session (`credentials: 'include'`)
 * and immediately strips everything except the normalized `LeagueFormat`.
 */
async function fetchAndEmitLeagueSettings(leagueId: string, seasonId: number): Promise<void> {
  const url =
    `https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/` +
    `${encodeURIComponent(String(seasonId))}/segments/0/leagues/` +
    `${encodeURIComponent(leagueId)}?view=mSettings`;

  try {
    const resp = await fetch(url, {
      method: 'GET',
      credentials: 'include',
      headers: { Accept: 'application/json' },
    });
    if (!resp.ok) return;

    const payload = (await resp.json()) as EspnMSettingsPayload;
    const league = normalizeEspnMSettings(payload, `ESPN League ${leagueId}`);
    sendRuntimeMessageSafe({
      type: 'ESPN_LEAGUE_SETTINGS',
      league,
    });
  } catch {
    // Silently ignore network/auth errors; manual & default league format remain active.
  }
}

/** Starts the debounced read-only ESPN draft-room observer and WS bridge listener. */
export function startEspnIsolatedObserver(): () => void {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return () => {};
  }

  const context = extractEspnDraftContext(window.location.href);
  let lastFingerprint = '';
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;

  const emitSnapshot = () => {
    const root = queryEspnFirst(document, 'draftRoomRoot') ?? document.body ?? document;
    const { rawPicks, rawQueue } = scrapeEspnDomSnapshot(root);
    if (rawPicks.length === 0 && rawQueue.length === 0) {
      return;
    }

    const fp = snapshotFingerprint(rawPicks, rawQueue);
    if (fp === lastFingerprint) {
      return;
    }
    lastFingerprint = fp;

    sendRuntimeMessageSafe({
      type: 'ESPN_DRAFT_SNAPSHOT',
      draftId: context.draftId,
      rawPicks,
      rawQueue,
      timestampMs: Date.now(),
    });
  };

  // Same-origin authenticated `mDraftDetail` poller (works even when ESPN changes React DOM class names)
  let lastApiPickCount = -1;
  let apiPollTimer: ReturnType<typeof setInterval> | null = null;
  const pollEspnDraftDetail = async () => {
    if (!context.leagueId || !context.seasonId) return;
    try {
      const apiUrl =
        `https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/${context.seasonId}` +
        `/segments/0/leagues/${context.leagueId}?view=mDraftDetail`;
      const resp = await fetch(apiUrl, {
        method: 'GET',
        credentials: 'include',
        headers: { Accept: 'application/json' },
      });
      if (!resp.ok) return;
      const json = (await resp.json()) as {
        draftDetail?: {
          picks?: Array<{
            overallPickNumber?: number;
            roundId?: number;
            teamId?: number;
            playerId?: number;
            keeper?: boolean;
          }>;
        };
      };
      const picks = json.draftDetail?.picks;
      if (!Array.isArray(picks) || picks.length === 0 || picks.length === lastApiPickCount) {
        return;
      }
      lastApiPickCount = picks.length;
      const apiRawPicks: RawEspnDomPick[] = picks
        .filter((p) => typeof p.playerId === 'number' && p.playerId > 0)
        .map((p) => ({
          pickNo: p.overallPickNumber ?? null,
          round: p.roundId ?? null,
          teamSlot: typeof p.teamId === 'number' ? p.teamId - 1 : null,
          playerName: '',
          espnPlayerId: String(p.playerId),
          isKeeper: Boolean(p.keeper),
        }));
      if (apiRawPicks.length > 0) {
        sendRuntimeMessageSafe({
          type: 'ESPN_DRAFT_SNAPSHOT',
          draftId: context.draftId,
          rawPicks: apiRawPicks,
          rawQueue: [],
          timestampMs: Date.now(),
        });
      }
    } catch {
      // Silently ignore network/CORS errors on mock rooms without mDraftDetail persistence
    }
  };

  const scheduleEmit = () => {
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
    }
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      emitSnapshot();
    }, MUTATION_DEBOUNCE_MS);
  };

  // Always observe `document.body` so late-mounting React portals/draft boards are never missed
  const observeTarget = document.body ?? document.documentElement;
  const observer = new MutationObserver(() => {
    scheduleEmit();
  });

  if (observeTarget) {
    observer.observe(observeTarget, {
      childList: true,
      subtree: true,
      characterData: true,
    });
  }

  // Listen for validated optional passive WS frames from `content-main.ts`
  const handleWindowMessage = (event: MessageEvent) => {
    if (event.source !== window) return;
    if (event.origin !== ESPN_ALLOWED_ORIGIN) return;

    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object') return;
    if (data.tag !== ESPN_WS_BRIDGE_TAG) return;
    if (typeof data.frame !== 'string') return;

    const parsed = parseEspnWsPickFrame(data.frame);
    if (!parsed) return;

    sendRuntimeMessageSafe({
      type: 'ESPN_WS_PICK_FRAME',
      draftId: context.draftId,
      frame: parsed,
      timestampMs: Date.now(),
    });
  };

  window.addEventListener('message', handleWindowMessage);

  // Perform initial DOM snapshot & optional same-origin `mSettings` + `mDraftDetail` polling
  emitSnapshot();
  if (context.leagueId && context.seasonId) {
    void fetchAndEmitLeagueSettings(context.leagueId, context.seasonId);
    void pollEspnDraftDetail();
    apiPollTimer = setInterval(() => {
      void pollEspnDraftDetail();
    }, 2500);
  }

  return () => {
    observer.disconnect();
    window.removeEventListener('message', handleWindowMessage);
    if (debounceTimer !== null) {
      clearTimeout(debounceTimer);
      debounceTimer = null;
    }
    if (apiPollTimer !== null) {
      clearInterval(apiPollTimer);
      apiPollTimer = null;
    }
  };
}

// Auto-initialize when loaded as an MV3 content script on `https://fantasy.espn.com/*`
if (
  typeof window !== 'undefined' &&
  typeof document !== 'undefined' &&
  window.location?.origin === ESPN_ALLOWED_ORIGIN
) {
  startEspnIsolatedObserver();
}
