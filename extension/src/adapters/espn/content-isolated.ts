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
const ESPN_HTTP_SNAPSHOT_TAG = 'DRAFT_COPILOT_ESPN_HTTP_SNAPSHOT_V1';
const ESPN_WS_READY_TAG = 'DRAFT_COPILOT_ESPN_WS_READY';
const MUTATION_DEBOUNCE_MS = 100;

export interface EspnDraftContext {
  draftId: string;
  leagueId: string | null;
  seasonId: number | null;
  teamId: number | null;
}

export interface EspnDraftSnapshotMessage {
  type: 'ESPN_DRAFT_SNAPSHOT';
  draftId: string;
  userSlot?: number | null;
  rawPicks: RawEspnDomPick[];
  rawQueue: RawEspnQueueRow[];
  timestampMs: number;
}

export interface EspnLeagueSettingsMessage {
  type: 'ESPN_LEAGUE_SETTINGS';
  league: LeagueFormat;
  userSlot?: number | null;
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
  let teamId: number | null = null;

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

    const rawTeam = params.get('teamId') ?? params.get('teamid');
    if (rawTeam && /^\d+$/.test(rawTeam.trim())) {
      const parsedTeam = Number(rawTeam.trim());
      if (Number.isFinite(parsedTeam) && parsedTeam >= 1) {
        teamId = parsedTeam;
      }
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

  return { draftId, leagueId, seasonId, teamId };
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

  // Fallback universal scanner for ESPN's virtualized/hashed React pick feed
  // (matches elements displaying `1.01`, `2.12`, etc. alongside a player name when CSS classes shift).
  if (rawPicks.length === 0) {
    const seenPickNos = new Set<string>();
    const candidates = queryEspnAll(root, 'pickFallbackRow');
    for (const el of candidates) {
      if (el.children.length > 8) continue;
      const txt = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
      if (txt.length < 6 || txt.length > 140) continue;
      // Match ESPN formats like "1.01 Ja'Marr Chase, Cin WR" or "R1 P1 · Bijan Robinson ATL RB"
      const m = txt.match(/^(?:R(?:d\.?)?\s*(\d+)\s*[,·\s]\s*P(?:k\.?)?\s*(\d+)|(\d+)\.(\d{1,2}))\s*[-·:•]?\s*([A-Za-z][A-Za-z'.\- ]{2,30}?)(?:\s*[,(•·-]\s*([A-Za-z]{2,4})?\s*(QB|RB|WR|TE|K|PK|D\/ST|DST))?(?:\s|$)/i);
      if (!m) continue;
      const rd = Number(m[1] ?? m[3]);
      const pkInRd = Number(m[2] ?? m[4]);
      if (!Number.isFinite(rd) || !Number.isFinite(pkInRd) || rd < 1 || rd > 25 || pkInRd < 1 || pkInRd > 20) {
        continue;
      }
      const key = `${rd}.${pkInRd}`;
      if (seenPickNos.has(key)) continue;
      const pName = (m[5] ?? '').trim();
      if (pName.split(' ').length < 2 && !pName.includes('D/ST')) continue;
      seenPickNos.add(key);
      rawPicks.push({
        pickNo: null,
        round: rd,
        teamSlot: null,
        playerName: pName,
        posTeamText: [m[6], m[7]].filter(Boolean).join(' ') || undefined,
        espnPlayerId: readEspnAttr(el, 'playerId'),
        isKeeper: /\bkeeper\b/i.test(txt),
      });
    }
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
 * and immediately strips everything except the normalized `LeagueFormat` and `pickOrder`.
 */
async function fetchAndEmitLeagueSettings(
  leagueId: string,
  seasonId: number,
  userTeamId: number | null,
  onPickOrder: (order: number[]) => void
): Promise<void> {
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
    const rawPickOrder =
      payload.settings?.draftSettings?.pickOrder ?? payload.draftSettings?.pickOrder;
    const pickOrder = Array.isArray(rawPickOrder)
      ? rawPickOrder.filter((n): n is number => typeof n === 'number' && Number.isFinite(n))
      : [];
    if (pickOrder.length > 0) {
      onPickOrder(pickOrder);
    }

    const league = normalizeEspnMSettings(payload, `ESPN League ${leagueId}`);
    let userSlot: number | null = null;
    if (userTeamId !== null) {
      const idx = pickOrder.indexOf(userTeamId);
      userSlot = idx >= 0 ? idx : Math.max(0, userTeamId - 1);
    }
    sendRuntimeMessageSafe({
      type: 'ESPN_LEAGUE_SETTINGS',
      league,
      userSlot,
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

  let context = extractEspnDraftContext(window.location.href);
  let lastHref = window.location.href;
  let draftPickOrder: number[] = [];
  const teamIdToDraftSlot = (teamId: number | null | undefined): number | null => {
    if (typeof teamId !== 'number' || !Number.isFinite(teamId) || teamId < 1) return null;
    const idx = draftPickOrder.indexOf(teamId);
    return idx >= 0 ? idx : teamId - 1;
  };
  const refreshContextFromUrl = (): boolean => {
    const href = window.location.href;
    if (href === lastHref) return false;
    lastHref = href;
    const next = extractEspnDraftContext(href);
    const leagueChanged = next.draftId !== context.draftId;
    const teamChanged = next.teamId !== context.teamId;
    context = next;
    if (leagueChanged) {
      draftPickOrder = [];
      lastFingerprint = '';
      lastApiPickCount = -1;
      wsPicksByKey.clear();
    }
    if (leagueChanged || teamChanged) {
      const season = context.seasonId ?? new Date().getFullYear();
      if (context.leagueId) {
        void fetchAndEmitLeagueSettings(context.leagueId, season, context.teamId, (order) => {
          draftPickOrder = order;
        });
      }
      return true;
    }
    return false;
  };
  const getUserSlot = (): number | null => {
    refreshContextFromUrl();
    return teamIdToDraftSlot(context.teamId);
  };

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
      userSlot: getUserSlot(),
      rawPicks,
      rawQueue,
      timestampMs: Date.now(),
    });
  };

  // Same-origin authenticated `mDraftDetail` poller + `kona_player_info` name resolver
  // (catches up all picks even when user joins mid-draft or is viewing the Players tab)
  const ESPN_POS_ID_TO_LABEL: Record<number, string> = {
    1: 'QB',
    2: 'RB',
    3: 'WR',
    4: 'TE',
    5: 'K',
    16: 'DST',
  };
  const espnPlayerCache = new Map<number, { fullName: string; posLabel: string }>();

  const resolveEspnPlayerNames = async (seasonId: number, playerIds: number[]): Promise<void> => {
    const uniqueMissing = Array.from(
      new Set(playerIds.filter((id) => Number.isFinite(id) && id !== 0 && !espnPlayerCache.has(id)))
    );
    if (uniqueMissing.length === 0) return;

    // Fetch in batches of 150 via ESPN's lightweight `players_wl` endpoint (no sort required)
    for (let i = 0; i < uniqueMissing.length; i += 150) {
      const chunk = uniqueMissing.slice(i, i + 150);
      try {
        const url = `https://lm-api-reads.fantasy.espn.com/apis/v3/games/ffl/seasons/${seasonId}/players?view=players_wl`;
        const resp = await fetch(url, {
          method: 'GET',
          headers: {
            Accept: 'application/json',
            'x-fantasy-filter': JSON.stringify({
              filterIds: { value: chunk },
            }),
          },
        });
        if (!resp.ok) {
          console.warn('[Draft Copilot ESPN] players_wl failed:', resp.status, 'sampleIds:', chunk.slice(0, 5));
          continue;
        }
        type EspnPlayerSummary = {
          id?: number;
          fullName?: string;
          defaultPositionId?: number;
        };
        type EspnPlayerEntry = EspnPlayerSummary & {
          player?: EspnPlayerSummary;
        };
        const payload = (await resp.json()) as
          | EspnPlayerEntry[]
          | { players?: EspnPlayerEntry[] };
        const list: EspnPlayerEntry[] = Array.isArray(payload)
          ? payload
          : (payload.players ?? []);
        let resolvedCount = 0;
        for (const entry of list) {
          const inner: EspnPlayerSummary = entry.player ?? entry;
          const pid = entry.id ?? inner.id;
          const fullName = inner.fullName?.trim();
          if (typeof pid === 'number' && fullName) {
            const posLabel =
              ESPN_POS_ID_TO_LABEL[inner.defaultPositionId ?? -1] ?? '';
            espnPlayerCache.set(pid, { fullName, posLabel });
            resolvedCount += 1;
          }
        }
        console.info('[Draft Copilot ESPN] players_wl resolved', resolvedCount, 'of', chunk.length, 'sampleIds:', chunk.slice(0, 5));
      } catch {
        // Ignore transient lookup errors
      }
    }
  };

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
      if (resp.status === 404) {
        // Public mock drafts do not expose mDraftDetail; stop polling to avoid 404 spam
        if (apiPollTimer !== null) {
          clearInterval(apiPollTimer);
          apiPollTimer = null;
        }
        return;
      }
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
      if (!Array.isArray(picks) || picks.length === 0) {
        return;
      }

      // ESPN pre-populates unpicked slots with playerId === -1 (or 0); real D/ST IDs are <= -16000
      const validPicks = picks.filter(
        (p) => typeof p.playerId === 'number' && p.playerId !== 0 && p.playerId !== -1
      );
      if (validPicks.length === 0 || validPicks.length === lastApiPickCount) {
        return;
      }

      await resolveEspnPlayerNames(
        context.seasonId,
        validPicks.map((p) => p.playerId as number)
      );

      lastApiPickCount = validPicks.length;
      const apiRawPicks: RawEspnDomPick[] = validPicks.map((p) => {
        const pid = p.playerId as number;
        const info = espnPlayerCache.get(pid);
        return {
          pickNo: p.overallPickNumber ?? null,
          round: p.roundId ?? null,
          teamSlot: teamIdToDraftSlot(p.teamId),
          playerName: info?.fullName ?? '',
          posTeamText: info?.posLabel || undefined,
          espnPlayerId: String(pid),
          isKeeper: Boolean(p.keeper),
        };
      });

      if (apiRawPicks.length > 0) {
        sendRuntimeMessageSafe({
          type: 'ESPN_DRAFT_SNAPSHOT',
          draftId: context.draftId,
          userSlot: getUserSlot(),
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

  // Listen for validated passive WS frames from `content-main.ts` and resolve ESPN playerIds -> names
  const wsPicksByKey = new Map<string, RawEspnDomPick>();
  let wsEmitTimer: ReturnType<typeof setTimeout> | null = null;

  const flushWsPicks = async () => {
    if (wsPicksByKey.size === 0) return;
    const seasonId = context.seasonId ?? new Date().getFullYear();
    const numericIds: number[] = [];
    for (const p of wsPicksByKey.values()) {
      const n = Number(p.espnPlayerId);
      if (Number.isFinite(n) && n !== 0) numericIds.push(n);
    }
    await resolveEspnPlayerNames(seasonId, numericIds);

    const resolved: RawEspnDomPick[] = [];
    let maxKnownPickNo = 0;
    for (const p of wsPicksByKey.values()) {
      if (typeof p.pickNo === 'number' && p.pickNo > maxKnownPickNo) {
        maxKnownPickNo = p.pickNo;
      }
    }
    let nextSeqPickNo = maxKnownPickNo > 0 ? maxKnownPickNo + 1 : 1;
    for (const p of wsPicksByKey.values()) {
      const n = Number(p.espnPlayerId);
      const info = Number.isFinite(n) ? espnPlayerCache.get(n) : undefined;
      const pickNo = typeof p.pickNo === 'number' && p.pickNo > 0 ? p.pickNo : nextSeqPickNo++;
      resolved.push({
        ...p,
        pickNo,
        playerName: p.playerName || info?.fullName || '',
        posTeamText: p.posTeamText || info?.posLabel || undefined,
      });
    }

    if (resolved.length > 0) {
      sendRuntimeMessageSafe({
        type: 'ESPN_DRAFT_SNAPSHOT',
        draftId: context.draftId,
        userSlot: getUserSlot(),
        rawPicks: resolved,
        rawQueue: [],
        timestampMs: Date.now(),
      });
    }
  };

  const scheduleWsFlush = () => {
    if (wsEmitTimer !== null) clearTimeout(wsEmitTimer);
    wsEmitTimer = setTimeout(() => {
      wsEmitTimer = null;
      void flushWsPicks();
    }, 150);
  };

  const handleWindowMessage = (event: MessageEvent) => {
    if (event.source !== window) return;
    if (event.origin !== ESPN_ALLOWED_ORIGIN) return;

    const data = event.data as Record<string, unknown> | null;
    if (!data || typeof data !== 'object') return;

    // Authoritative HTTP snapshot captured passively from ESPN's own draft-state load
    if (data.tag === ESPN_HTTP_SNAPSHOT_TAG && Array.isArray(data.picks)) {
      let added = false;
      for (const raw of data.picks) {
        if (!raw || typeof raw !== 'object') continue;
        const item = raw as {
          pickNo?: number | null;
          round?: number | null;
          teamId?: number | null;
          teamSlot?: number | null;
          playerId?: string;
          isKeeper?: boolean;
        };
        const pidStr = typeof item.playerId === 'string' ? item.playerId.trim() : '';
        const pidNum = Number(pidStr);
        if (!pidStr || !Number.isFinite(pidNum) || pidNum === 0 || pidNum === -1) continue;

        const mappedSlot =
          typeof item.teamId === 'number'
            ? teamIdToDraftSlot(item.teamId)
            : typeof item.teamSlot === 'number'
              ? item.teamSlot
              : null;

        const existing = wsPicksByKey.get(pidStr);
        if (!existing || (existing.pickNo === null && typeof item.pickNo === 'number')) {
          wsPicksByKey.set(pidStr, {
            pickNo: typeof item.pickNo === 'number' && item.pickNo > 0 ? item.pickNo : (existing?.pickNo ?? null),
            round: typeof item.round === 'number' && item.round > 0 ? item.round : (existing?.round ?? null),
            teamSlot: mappedSlot ?? existing?.teamSlot ?? null,
            playerName: existing?.playerName ?? '',
            espnPlayerId: pidStr,
            isKeeper: Boolean(item.isKeeper || existing?.isKeeper),
          });
          added = true;
        }
      }
      if (added) {
        scheduleWsFlush();
      }
      return;
    }

    if (data.tag !== ESPN_WS_BRIDGE_TAG) return;
    if (typeof data.frame !== 'string') return;

    // Support multi-line catch-up bursts separated by newlines
    const lines = data.frame.split(/\r?\n/);
    if (wsPicksByKey.size < 3 && lines.length > 0) {
      console.info('[Draft Copilot ESPN] WS sample line:', lines[0].slice(0, 120), `(lines=${lines.length})`);
    }
    let added = false;
    for (const line of lines) {
      const parsed = parseEspnWsPickFrame(line);
      if (!parsed || !parsed.playerId) continue;

      const pidNum = Number(parsed.playerId);
      if (!Number.isFinite(pidNum) || pidNum === 0 || pidNum === -1) continue;

      // Live ESPN `SELECTED <teamId> <playerId> <slot>` frames put 1-based teamId first, NOT pickNo.
      // Key strictly by playerId so every unique pick gets sequential pickNo 1, 2, 3...
      const isPlainSelected = /^(?:SELECTED|AUTOPICK)\s+\d+\s+-?\d+/.test(line.trim());
      const teamSlot =
        isPlainSelected && parsed.pickNo !== undefined && parsed.pickNo >= 1
          ? teamIdToDraftSlot(parsed.pickNo)
          : (parsed.teamSlot ?? null);

      const key = parsed.playerId;
      if (!wsPicksByKey.has(key)) {
        wsPicksByKey.set(key, {
          pickNo: null,
          round: null,
          teamSlot,
          playerName: '',
          espnPlayerId: parsed.playerId,
          isKeeper: false,
        });
        added = true;
      }

      sendRuntimeMessageSafe({
        type: 'ESPN_WS_PICK_FRAME',
        draftId: context.draftId,
        frame: parsed,
        timestampMs: Date.now(),
      });
    }

    if (added) {
      scheduleWsFlush();
    }
  };

  window.addEventListener('message', handleWindowMessage);

  // Request any buffered WS catch-up frames captured at document_start by content-main.ts
  window.postMessage({ tag: ESPN_WS_READY_TAG }, ESPN_ALLOWED_ORIGIN);

  // Respond immediately when the Side Panel opens and requests the current ESPN room state
  const handleRuntimeRequest = (msg: unknown) => {
    if (msg && typeof msg === 'object' && (msg as { type?: string }).type === 'REQUEST_ESPN_SNAPSHOT') {
      lastFingerprint = '';
      lastApiPickCount = -1;
      emitSnapshot();
      window.postMessage({ tag: ESPN_WS_READY_TAG }, ESPN_ALLOWED_ORIGIN);
      void flushWsPicks();
      if (context.leagueId && context.seasonId) {
        void fetchAndEmitLeagueSettings(
          context.leagueId,
          context.seasonId,
          context.teamId,
          (order) => {
            draftPickOrder = order;
          }
        );
        void pollEspnDraftDetail();
      }
    }
  };
  if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
    chrome.runtime.onMessage.addListener(handleRuntimeRequest);
  }

  // Perform initial DOM snapshot & optional same-origin `mSettings` + `mDraftDetail` polling
  emitSnapshot();
  const initialSeason = context.seasonId ?? new Date().getFullYear();
  if (context.leagueId) {
    void fetchAndEmitLeagueSettings(
      context.leagueId,
      initialSeason,
      context.teamId,
      (order) => {
        draftPickOrder = order;
      }
    );
    void pollEspnDraftDetail();
    apiPollTimer = setInterval(() => {
      refreshContextFromUrl();
      void pollEspnDraftDetail();
    }, 2500);
  } else {
    apiPollTimer = setInterval(() => {
      refreshContextFromUrl();
    }, 1500);
  }

  return () => {
    observer.disconnect();
    window.removeEventListener('message', handleWindowMessage);
    if (typeof chrome !== 'undefined' && chrome.runtime?.onMessage) {
      chrome.runtime.onMessage.removeListener(handleRuntimeRequest);
    }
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
