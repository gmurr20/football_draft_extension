/**
 * Sleeper live draft poller (`1.75 s` interval while Side Panel is open and drafting),
 * league format auto-importer, exponential backoff on 429/network failures, and
 * 24-hour guarded trimmed `/v1/players/nfl` cache (`Phase 4`).
 */

import type { Catalog, LeagueFormat } from '../../shared/generated';
import { readLocal, writeLocal } from '../../shared/storage';
import type {
  AdapterConnectionState,
  AdapterConnectionStatus,
  DraftPickEvent,
  UnmatchedPickNotice,
} from '../types';
import {
  normalizeSleeperLeagueFormat,
  normalizeSleeperPicks,
  parseSleeperDraftId,
  trimSleeperPlayersDictionary,
  type SleeperDraftMeta,
  type SleeperLeagueMeta,
  type SleeperPlayersCacheRecord,
  type SleeperRawPick,
  type TrimmedSleeperPlayer,
} from './normalize';

export const SLEEPER_API_BASE = 'https://api.sleeper.app/v1';
export const SLEEPER_LIVE_POLL_MS = 1750;
export const SLEEPER_PRE_DRAFT_POLL_MS = 5000;
export const SLEEPER_MAX_BACKOFF_MS = 30000;
export const SLEEPER_PLAYERS_CACHE_KEY = 'dc_v1_sleeper_players_cache';
export const SLEEPER_PLAYERS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;

export interface SleeperPollerCallbacks {
  onLeagueFormat?: (
    league: LeagueFormat,
    draftMeta: SleeperDraftMeta,
    leagueMeta: SleeperLeagueMeta | null
  ) => void;
  onPicks?: (events: DraftPickEvent[], unmatched: UnmatchedPickNotice[]) => void;
  onStateChange?: (state: AdapterConnectionState) => void;
  onError?: (error: Error) => void;
}

export interface SleeperPollerOptions {
  fetchImpl?: typeof fetch;
  livePollMs?: number;
  preDraftPollMs?: number;
  maxBackoffMs?: number;
  now?: () => number;
}

class HttpStatusError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;

  constructor(status: number, url: string, retryAfterHeader: string | null) {
    super(`Sleeper API HTTP ${status} for ${url}`);
    this.name = 'HttpStatusError';
    this.status = status;
    this.retryAfterMs = parseRetryAfterMs(retryAfterHeader);
  }
}

function parseRetryAfterMs(header: string | null): number | null {
  if (!header) {
    return null;
  }
  const seconds = Number(header.trim());
  if (Number.isFinite(seconds) && seconds > 0) {
    return Math.round(seconds * 1000);
  }
  const dateMs = Date.parse(header);
  if (Number.isFinite(dateMs)) {
    const delta = dateMs - Date.now();
    return delta > 0 ? delta : null;
  }
  return null;
}

function mapSleeperStatus(rawStatus: string | undefined): AdapterConnectionStatus {
  switch ((rawStatus ?? '').toLowerCase()) {
    case 'drafting':
      return 'live';
    case 'pre_draft':
      return 'pre_draft';
    case 'paused':
      return 'paused';
    case 'complete':
      return 'complete';
    default:
      return 'live';
  }
}

export class SleeperDraftPoller {
  private readonly fetchImpl: typeof fetch;
  private readonly livePollMs: number;
  private readonly preDraftPollMs: number;
  private readonly maxBackoffMs: number;
  private readonly now: () => number;

  private draftId: string | null = null;
  private leagueId: string | null = null;
  private numTeams = 12;
  private totalExpectedPicks = 0;
  private catalog: Catalog | null = null;
  private callbacks: SleeperPollerCallbacks = {};
  private trimmedDict: Record<string, TrimmedSleeperPlayer> | null = null;
  private dictRefreshAttempted = false;

  private stopped = true;
  private pollTimer: ReturnType<typeof setTimeout> | null = null;
  private abortController: AbortController | null = null;
  private consecutiveErrors = 0;

  private state: AdapterConnectionState = {
    platform: 'sleeper',
    status: 'disconnected',
    draftId: null,
    leagueId: null,
    lastSyncMs: null,
    picksObserved: 0,
    errorMessage: null,
    pollIntervalMs: SLEEPER_LIVE_POLL_MS,
  };

  constructor(options: SleeperPollerOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? ((input, init) => globalThis.fetch(input, init));
    this.livePollMs = options.livePollMs ?? SLEEPER_LIVE_POLL_MS;
    this.preDraftPollMs = options.preDraftPollMs ?? SLEEPER_PRE_DRAFT_POLL_MS;
    this.maxBackoffMs = options.maxBackoffMs ?? SLEEPER_MAX_BACKOFF_MS;
    this.now = options.now ?? (() => Date.now());
  }

  getState(): AdapterConnectionState {
    return { ...this.state };
  }

  isRunning(): boolean {
    return !this.stopped;
  }

  /**
   * Connects to a Sleeper draft by raw draft ID or full URL, auto-imports
   * `LeagueFormat`, runs an immediate initial pick sync, and starts polling.
   */
  async connect(
    draftIdOrUrl: string,
    catalog: Catalog,
    callbacks: SleeperPollerCallbacks
  ): Promise<void> {
    this.stop();

    const parsedDraftId = parseSleeperDraftId(draftIdOrUrl);
    if (!parsedDraftId) {
      const err = new Error(
        `Invalid Sleeper draft ID or URL: "${draftIdOrUrl}". Expected a numeric draft ID or sleeper.com/draft/nfl/{id} URL.`
      );
      this.updateState({
        status: 'error',
        draftId: null,
        leagueId: null,
        errorMessage: err.message,
      });
      callbacks.onError?.(err);
      throw err;
    }

    this.draftId = parsedDraftId;
    this.leagueId = null;
    this.catalog = catalog;
    this.callbacks = callbacks;
    this.stopped = false;
    this.consecutiveErrors = 0;
    this.dictRefreshAttempted = false;

    this.updateState({
      status: 'connecting',
      draftId: parsedDraftId,
      leagueId: null,
      picksObserved: 0,
      errorMessage: null,
      pollIntervalMs: this.livePollMs,
    });

    try {
      const draftMeta = await this.fetchJson<SleeperDraftMeta>(
        `${SLEEPER_API_BASE}/draft/${encodeURIComponent(parsedDraftId)}`
      );
      if (this.stopped) {
        return;
      }

      let leagueMeta: SleeperLeagueMeta | null = null;
      if (draftMeta.league_id) {
        this.leagueId = draftMeta.league_id;
        try {
          leagueMeta = await this.fetchJson<SleeperLeagueMeta>(
            `${SLEEPER_API_BASE}/league/${encodeURIComponent(draftMeta.league_id)}`
          );
        } catch {
          // Optional league metadata failure is non-fatal (e.g., standalone mock drafts)
          leagueMeta = null;
        }
      }
      if (this.stopped) {
        return;
      }

      const leagueFormat = normalizeSleeperLeagueFormat(draftMeta, leagueMeta);
      this.numTeams = leagueFormat.num_teams;
      const slots = leagueFormat.roster_slots;
      const rounds =
        slots.qb +
        slots.rb +
        slots.wr +
        slots.te +
        slots.flex +
        slots.superflex +
        slots.k +
        slots.dst +
        slots.bench;
      this.totalExpectedPicks = this.numTeams * Math.max(1, rounds);

      this.callbacks.onLeagueFormat?.(leagueFormat, draftMeta, leagueMeta);

      // Warm any already-cached trimmed players dictionary from chrome.storage.local
      await this.loadCachedPlayersDictionary();
      if (this.stopped) {
        return;
      }

      const initialStatus = mapSleeperStatus(draftMeta.status);
      const nextDelay = this.baseDelayForStatus(initialStatus);
      this.updateState({
        status: initialStatus,
        leagueId: this.leagueId,
        pollIntervalMs: nextDelay,
        errorMessage: null,
      });

      await this.pollOnce(initialStatus);
    } catch (err) {
      if (this.stopped || isAbortError(err)) {
        return;
      }
      const error = err instanceof Error ? err : new Error(String(err));
      this.updateState({
        status: 'error',
        errorMessage: error.message,
      });
      this.callbacks.onError?.(error);
      throw error;
    }
  }

  /**
   * Stops all polling timers and aborts any in-flight HTTP requests cleanly.
   */
  stop(): void {
    this.stopped = true;
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.abortController !== null) {
      this.abortController.abort();
      this.abortController = null;
    }
    if (this.state.status !== 'disconnected') {
      this.updateState({
        status: 'disconnected',
        errorMessage: null,
      });
    }
  }

  private baseDelayForStatus(status: AdapterConnectionStatus): number {
    return status === 'pre_draft' || status === 'paused'
      ? this.preDraftPollMs
      : this.livePollMs;
  }

  private scheduleNextPoll(delayMs: number): void {
    if (this.stopped) {
      return;
    }
    if (this.pollTimer !== null) {
      clearTimeout(this.pollTimer);
    }
    this.pollTimer = setTimeout(() => {
      this.pollTimer = null;
      void this.pollOnce(this.state.status);
    }, delayMs);
  }

  private async pollOnce(currentStatus: AdapterConnectionStatus): Promise<void> {
    if (this.stopped || !this.draftId || !this.catalog) {
      return;
    }

    try {
      let effectiveStatus = currentStatus;

      // While pre_draft or paused, refresh draft metadata so transition to drafting/complete is detected
      if (effectiveStatus === 'pre_draft' || effectiveStatus === 'paused') {
        const meta = await this.fetchJson<SleeperDraftMeta>(
          `${SLEEPER_API_BASE}/draft/${encodeURIComponent(this.draftId)}`
        );
        if (this.stopped) return;
        effectiveStatus = mapSleeperStatus(meta.status);
      }

      const rawPicks = await this.fetchJson<SleeperRawPick[]>(
        `${SLEEPER_API_BASE}/draft/${encodeURIComponent(this.draftId)}/picks`
      );
      if (this.stopped) return;

      let normalized = normalizeSleeperPicks(
        this.draftId,
        Array.isArray(rawPicks) ? rawPicks : [],
        this.catalog,
        this.trimmedDict,
        this.numTeams
      );

      // 24-hour guarded /v1/players/nfl refresh ONLY when unmatched IDs lack metadata
      if (normalized.needsDictionaryFallback && !this.dictRefreshAttempted) {
        this.dictRefreshAttempted = true;
        const refreshed = await this.refreshTrimmedPlayersDictionaryIfStale();
        if (this.stopped) return;
        if (refreshed) {
          normalized = normalizeSleeperPicks(
            this.draftId,
            Array.isArray(rawPicks) ? rawPicks : [],
            this.catalog,
            this.trimmedDict,
            this.numTeams
          );
        }
      }

      this.consecutiveErrors = 0;

      if (
        this.totalExpectedPicks > 0 &&
        normalized.events.length >= this.totalExpectedPicks
      ) {
        effectiveStatus = 'complete';
      } else if (effectiveStatus === 'pre_draft' && normalized.events.length > 0) {
        effectiveStatus = 'live';
      }

      this.callbacks.onPicks?.(normalized.events, normalized.unmatched);

      const baseDelay = this.baseDelayForStatus(effectiveStatus);
      this.updateState({
        status: effectiveStatus,
        lastSyncMs: this.now(),
        picksObserved: normalized.events.length,
        errorMessage: null,
        pollIntervalMs: effectiveStatus === 'complete' ? 0 : baseDelay,
      });

      if (effectiveStatus === 'complete') {
        this.stopped = true;
        return;
      }

      this.scheduleNextPoll(baseDelay);
    } catch (err) {
      if (this.stopped || isAbortError(err)) {
        return;
      }

      this.consecutiveErrors++;
      const error = err instanceof Error ? err : new Error(String(err));
      const baseDelay = this.baseDelayForStatus(currentStatus);
      const exponentialDelay = Math.min(
        this.maxBackoffMs,
        baseDelay * Math.pow(2, this.consecutiveErrors)
      );
      const retryDelay =
        err instanceof HttpStatusError && err.retryAfterMs !== null
          ? Math.min(this.maxBackoffMs, Math.max(baseDelay, err.retryAfterMs))
          : exponentialDelay;

      this.updateState({
        errorMessage: error.message,
        pollIntervalMs: retryDelay,
      });
      this.callbacks.onError?.(error);
      this.scheduleNextPoll(retryDelay);
    }
  }

  private async loadCachedPlayersDictionary(): Promise<SleeperPlayersCacheRecord | null> {
    try {
      const cached = await readLocal<SleeperPlayersCacheRecord>(SLEEPER_PLAYERS_CACHE_KEY);
      if (cached && cached.players && typeof cached.players === 'object') {
        this.trimmedDict = cached.players;
        return cached;
      }
    } catch {
      // Non-fatal storage read failure
    }
    return null;
  }

  /**
   * Refreshes `/v1/players/nfl` at most once per 24 hours, immediately trimming
   * the 14+ MB payload via `trimSleeperPlayersDictionary` (`< 1 MB`) before
   * persisting to `chrome.storage.local` via `writeLocal`.
   */
  private async refreshTrimmedPlayersDictionaryIfStale(): Promise<boolean> {
    const existing = await this.loadCachedPlayersDictionary();
    if (
      existing &&
      typeof existing.fetchedAtMs === 'number' &&
      this.now() - existing.fetchedAtMs < SLEEPER_PLAYERS_CACHE_TTL_MS
    ) {
      return false;
    }

    try {
      const rawPlayers = await this.fetchJson<Record<string, unknown>>(
        `${SLEEPER_API_BASE}/players/nfl`
      );
      if (this.stopped) {
        return false;
      }
      const trimmed = trimSleeperPlayersDictionary(rawPlayers);
      this.trimmedDict = trimmed;

      const record: SleeperPlayersCacheRecord = {
        schemaVersion: 1,
        fetchedAtMs: this.now(),
        players: trimmed,
      };
      await writeLocal(SLEEPER_PLAYERS_CACHE_KEY, record);
      return true;
    } catch {
      return false;
    }
  }

  private async fetchJson<T>(url: string): Promise<T> {
    const controller = new AbortController();
    this.abortController = controller;
    try {
      const response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      if (!response.ok) {
        throw new HttpStatusError(
          response.status,
          url,
          response.headers?.get?.('Retry-After') ?? null
        );
      }
      return (await response.json()) as T;
    } finally {
      if (this.abortController === controller) {
        this.abortController = null;
      }
    }
  }

  private updateState(patch: Partial<AdapterConnectionState>): void {
    this.state = {
      ...this.state,
      ...patch,
    };
    this.callbacks.onStateChange?.(this.getState());
  }
}

function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === 'AbortError' || err.message.toLowerCase().includes('aborted'))
  );
}
