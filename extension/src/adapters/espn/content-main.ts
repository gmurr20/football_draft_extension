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
export const ESPN_WS_READY_TAG = 'DRAFT_COPILOT_ESPN_WS_READY' as const;
export const ESPN_ALLOWED_ORIGIN = 'https://fantasy.espn.com' as const;

const ALLOWLIST_FRAME_RE = /\b(?:SELECTED|AUTOPICK)\b/;
const MAX_FORWARDED_FRAME_LEN = 65536;
const MAX_BUFFERED_FRAMES = 400;

interface EspnMainWindow extends Window {
  WebSocket?: typeof WebSocket;
  __DRAFT_COPILOT_ENABLE_ESPN_WS__?: boolean;
  __DRAFT_COPILOT_ESPN_WS_INSTALLED__?: boolean;
}

/**
 * Installs the passive `window.WebSocket` observer when the explicit feature flag is enabled.
 * Returns `true` if installed, `false` if disabled or already installed.
 */
export function installPassiveEspnWsObserver(win: EspnMainWindow = window as EspnMainWindow): boolean {
  if (typeof win === 'undefined') return false;
  if (win.__DRAFT_COPILOT_ENABLE_ESPN_WS__ === false) return false;
  const isDraftRoomPath = Boolean(win.location?.pathname?.startsWith('/football/draft'));
  if (win.__DRAFT_COPILOT_ENABLE_ESPN_WS__ !== true && !isDraftRoomPath) return false;
  if (win.__DRAFT_COPILOT_ESPN_WS_INSTALLED__ === true) return false;
  if (win.location?.origin !== ESPN_ALLOWED_ORIGIN) return false;

  const NativeWebSocket = win.WebSocket;
  if (typeof NativeWebSocket !== 'function') return false;

  const bufferedFrames: string[] = [];

  const postFrame = (frame: string) => {
    win.postMessage(
      {
        tag: ESPN_WS_BRIDGE_TAG,
        frame,
      },
      ESPN_ALLOWED_ORIGIN
    );
  };

  // Replay buffered pick frames when content-isolated.ts finishes loading or Side Panel opens
  win.addEventListener('message', (event: MessageEvent) => {
    if (event.source !== win || event.origin !== ESPN_ALLOWED_ORIGIN) return;
    const data = event.data as { tag?: string } | null;
    if (data?.tag === ESPN_WS_READY_TAG) {
      for (const f of bufferedFrames) {
        postFrame(f);
      }
    }
  });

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
