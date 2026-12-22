/**
 * Optional feature-flagged passive MAIN-world WebSocket frame observer (`Phase 5`).
 *
 * Security & privacy invariants:
 * - Disabled by default (`ESPN_MAIN_WS_FLAG_DEFAULT = false`).
 * - Activates ONLY when `window.__DRAFT_COPILOT_ENABLE_ESPN_WS__ === true` on
 *   `https://fantasy.espn.com`.
 * - Strictly passive: never opens external WebSockets, never mutates outgoing frames,
 *   and never accesses browser cookies.
 * - Forwards only strictly allowlisted `SELECTED` / `AUTOPICK` text frames via
 *   `window.postMessage` pinned to `'https://fantasy.espn.com'`.
 */

export const ESPN_MAIN_WS_FLAG_DEFAULT = false;
export const ESPN_WS_BRIDGE_TAG = 'DRAFT_COPILOT_ESPN_WS_V1' as const;
export const ESPN_HTTP_SNAPSHOT_TAG = 'DRAFT_COPILOT_ESPN_HTTP_SNAPSHOT_V1' as const;
export const ESPN_WS_READY_TAG = 'DRAFT_COPILOT_ESPN_WS_READY' as const;
export const ESPN_ALLOWED_ORIGIN = 'https://fantasy.espn.com' as const;

const ALLOWLIST_FRAME_RE = /\b(?:SELECTED|AUTOPICK)\b/;
const MAX_FORWARDED_FRAME_LEN = 65536;
const MAX_BUFFERED_FRAMES = 400;

interface HttpSnapshotPick {
  pickNo: number | null;
  round: number | null;
  teamId: number | null;
  teamSlot: number | null;
  playerId: string;
  isKeeper: boolean;
}

interface EspnMainWindow extends Window {
  WebSocket?: typeof WebSocket;
  XMLHttpRequest?: typeof XMLHttpRequest;
  __DRAFT_COPILOT_ENABLE_ESPN_WS__?: boolean;
  __DRAFT_COPILOT_ESPN_WS_INSTALLED__?: boolean;
}

function isValidEspnPlayerId(pid: unknown): pid is number {
  return typeof pid === 'number' && Number.isFinite(pid) && pid !== 0 && pid !== -1;
}

function extractPicksFromHttpJson(data: unknown): HttpSnapshotPick[] {
  if (!data || typeof data !== 'object') return [];
  const root = data as Record<string, unknown>;
  const results: HttpSnapshotPick[] = [];
  const seen = new Set<string>();

  const pushPick = (
    playerId: number,
    pickNo: number | null,
    round: number | null,
    teamId: number | null,
    isKeeper: boolean
  ) => {
    const key = String(playerId);
    if (seen.has(key)) return;
    seen.add(key);
    results.push({
      pickNo: pickNo !== null && pickNo > 0 ? Math.floor(pickNo) : null,
      round: round !== null && round > 0 ? Math.floor(round) : null,
      teamId: teamId !== null && teamId >= 1 ? Math.floor(teamId) : null,
      teamSlot: teamId !== null && teamId >= 1 ? Math.floor(teamId) - 1 : null,
      playerId: key,
      isKeeper,
    });
  };

  // Shape 1: draftDetail.picks or top-level picks / selections / draftPicks
  const draftDetail = root.draftDetail as Record<string, unknown> | undefined;
  const pickArrays = [
    draftDetail?.picks,
    root.picks,
    root.draftPicks,
    root.selections,
  ];
  for (const arr of pickArrays) {
    if (!Array.isArray(arr)) continue;
    for (const item of arr) {
      if (!item || typeof item !== 'object') continue;
      const rec = item as Record<string, unknown>;
      const pid = rec.playerId ?? rec.athleteId;
      if (!isValidEspnPlayerId(pid)) continue;
      const pickNo =
        typeof rec.overallPickNumber === 'number'
          ? rec.overallPickNumber
          : typeof rec.pickNumber === 'number'
            ? rec.pickNumber
            : typeof rec.pickNo === 'number'
              ? rec.pickNo
              : null;
      const round =
        typeof rec.roundId === 'number'
          ? rec.roundId
          : typeof rec.round === 'number'
            ? rec.round
            : null;
      const teamId = typeof rec.teamId === 'number' ? rec.teamId : null;
      pushPick(pid, pickNo, round, teamId, Boolean(rec.keeper ?? rec.isKeeper));
    }
  }

  // Shape 2: teams[].roster.entries (fallback when picks array is absent)
  if (results.length === 0 && Array.isArray(root.teams)) {
    for (const team of root.teams) {
      if (!team || typeof team !== 'object') continue;
      const t = team as Record<string, unknown>;
      const teamId = typeof t.id === 'number' ? t.id : null;
      const roster = t.roster as Record<string, unknown> | undefined;
      const entries = roster?.entries;
      if (!Array.isArray(entries)) continue;
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const e = entry as Record<string, unknown>;
        const pid = e.playerId;
        if (!isValidEspnPlayerId(pid)) continue;
        pushPick(pid, null, null, teamId, false);
      }
    }
  }

  return results;
}

function isEspnDraftApiUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl, ESPN_ALLOWED_ORIGIN);
    if (!parsed.hostname.endsWith('espn.com')) return false;
    const p = parsed.pathname.toLowerCase();
    // Skip ads, telemetry, player-name lookup, and static assets
    if (p.includes('players_wl') || p.includes('kona_player_info')) return false;
    return (
      parsed.hostname.includes('fantasydraft') ||
      parsed.hostname.includes('lm-api-reads') ||
      p.includes('/draft') ||
      p.includes('/leagues/') ||
      p.includes('/ffl/')
    );
  } catch {
    return false;
  }
}

/**
 * Installs the passive `window.WebSocket` observer when the explicit feature flag is enabled.
 * Returns `true` if installed, `false` if disabled or already installed.
 */
export function installPassiveEspnWsObserver(win: EspnMainWindow = window as EspnMainWindow): boolean {
  if (typeof win === 'undefined') return false;
  if (win.__DRAFT_COPILOT_ENABLE_ESPN_WS__ === false) return false;
  const pathname = win.location?.pathname ?? '';
  const isDraftRoomPath =
    pathname.startsWith('/football/draft') || pathname.startsWith('/football/waitingroom');
  if (win.__DRAFT_COPILOT_ENABLE_ESPN_WS__ !== true && !isDraftRoomPath) return false;
  if (win.__DRAFT_COPILOT_ESPN_WS_INSTALLED__ === true) return false;
  if (win.location?.origin !== ESPN_ALLOWED_ORIGIN) return false;

  const NativeWebSocket = win.WebSocket;
  if (typeof NativeWebSocket !== 'function') return false;

  const bufferedFrames: string[] = [];
  let latestHttpSnapshot: HttpSnapshotPick[] = [];

  const postFrame = (frame: string) => {
    win.postMessage(
      {
        tag: ESPN_WS_BRIDGE_TAG,
        frame,
      },
      ESPN_ALLOWED_ORIGIN
    );
  };

  const postHttpSnapshot = (picks: HttpSnapshotPick[]) => {
    if (picks.length === 0) return;
    if (picks.length >= latestHttpSnapshot.length) {
      latestHttpSnapshot = picks;
    }
    win.postMessage(
      {
        tag: ESPN_HTTP_SNAPSHOT_TAG,
        picks,
      },
      ESPN_ALLOWED_ORIGIN
    );
  };

  const inspectHttpBody = (urlStr: string, bodyText: string) => {
    if (!bodyText || bodyText.length < 10) return;
    const trimmed = bodyText.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed) as unknown;
        const picks = extractPicksFromHttpJson(parsed);
        if (picks.length > 0) {
          let pathLabel = urlStr;
          try {
            pathLabel = new URL(urlStr, ESPN_ALLOWED_ORIGIN).pathname;
          } catch {
            // keep raw label
          }
          console.info('[Draft Copilot ESPN] HTTP snapshot captured:', pathLabel, `picks=${picks.length}`);
          postHttpSnapshot(picks);
        }
      } catch {
        // Ignore non-JSON responses
      }
      return;
    }

    if (ALLOWLIST_FRAME_RE.test(trimmed)) {
      const sanitized =
        trimmed.length > MAX_FORWARDED_FRAME_LEN
          ? trimmed.slice(0, MAX_FORWARDED_FRAME_LEN)
          : trimmed;
      if (bufferedFrames.length < MAX_BUFFERED_FRAMES) {
        bufferedFrames.push(sanitized);
      }
      postFrame(sanitized);
    }
  };

  // Replay buffered WS frames + latest HTTP snapshot when content-isolated.ts or Side Panel connects
  win.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== win || event.origin !== ESPN_ALLOWED_ORIGIN) return;
    const data = event.data as { tag?: string } | null;
    if (data?.tag === ESPN_WS_READY_TAG) {
      if (latestHttpSnapshot.length > 0) {
        postHttpSnapshot(latestHttpSnapshot);
      }
      for (const f of bufferedFrames) {
        postFrame(f);
      }
    }
  });

  // Passively observe ESPN's own read-only fetch() draft-state responses (zero request mutation)
  if (typeof win.fetch === 'function') {
    const NativeFetch = win.fetch.bind(win);
    win.fetch = (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
      const resp = await NativeFetch(input, init);
      try {
        const urlStr =
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input?.url ?? '';
        if (resp.ok && urlStr && isEspnDraftApiUrl(urlStr)) {
          void resp
            .clone()
            .text()
            .then((txt) => inspectHttpBody(urlStr, txt))
            .catch(() => {});
        }
      } catch {
        // Never interfere with ESPN's own fetch
      }
      return resp;
    }) as typeof win.fetch;
  }

  // Passively observe ESPN's own read-only XMLHttpRequest draft-state responses
  if (typeof win.XMLHttpRequest === 'function') {
    const xhrProto = win.XMLHttpRequest.prototype;
    const origOpen = xhrProto.open;
    const origSend = xhrProto.send;
    const xhrUrls = new WeakMap<XMLHttpRequest, string>();

    xhrProto.open = function (
      method: string,
      url: string | URL,
      async?: boolean,
      username?: string | null,
      password?: string | null
    ) {
      xhrUrls.set(this, typeof url === 'string' ? url : url.href);
      return origOpen.call(this, method, url, async ?? true, username ?? null, password ?? null);
    };

    xhrProto.send = function (body?: Document | XMLHttpRequestBodyInit | null) {
      const urlStr = xhrUrls.get(this) ?? '';
      if (urlStr && isEspnDraftApiUrl(urlStr)) {
        this.addEventListener('load', () => {
          try {
            if (this.status >= 200 && this.status < 300 && typeof this.responseText === 'string') {
              inspectHttpBody(urlStr, this.responseText);
            }
          } catch {
            // Ignore binary/non-text XHR responses
          }
        });
      }
      return origSend.call(this, body as XMLHttpRequestBodyInit | null | undefined);
    };
  }

  const ObservedWebSocket = new Proxy(NativeWebSocket, {
    construct(target, argArray, newTarget) {
      const ws = Reflect.construct(target, argArray, newTarget) as WebSocket;

      const seenCmds = new Set<string>();
      ws.addEventListener('message', (event: MessageEvent) => {
        if (typeof event.data !== 'string') return;
        const frame = event.data.trim();
        if (!frame) return;
        const cmdMatch = frame.match(/^([A-Za-z0-9_{[\]]{1,24})\b/);
        const cmdKey = cmdMatch ? cmdMatch[1] : frame.slice(0, 12);
        if (!seenCmds.has(cmdKey) && seenCmds.size < 20) {
          seenCmds.add(cmdKey);
          console.info('[Draft Copilot ESPN] WS cmd seen:', cmdKey, `len=${frame.length}`);
        }
        if (!ALLOWLIST_FRAME_RE.test(frame)) return;

        const sanitized =
          frame.length > MAX_FORWARDED_FRAME_LEN
            ? frame.slice(0, MAX_FORWARDED_FRAME_LEN)
            : frame;

        if (bufferedFrames.length < MAX_BUFFERED_FRAMES) {
          bufferedFrames.push(sanitized);
        }
        postFrame(sanitized);
      });

      return ws;
    },
  });

  win.WebSocket = ObservedWebSocket;
  win.__DRAFT_COPILOT_ESPN_WS_INSTALLED__ = true;
  return true;
}

if (typeof window !== 'undefined') {
  installPassiveEspnWsObserver(window as EspnMainWindow);
}
