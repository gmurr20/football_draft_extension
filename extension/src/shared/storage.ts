/**
 * Versioned `chrome.storage.local` persistence layer with 8 MB per-item quota guard
 * and `localStorage` fallback for non-extension environments (e.g., Vite dev preview).
 *
 * Never uses `chrome.storage.sync` or transient MV3 service-worker globals.
 */

import type { Catalog, DraftState, LeagueFormat, SimConfig } from './generated';

export const STORAGE_SCHEMA_VERSION = 1;
export const MAX_STORAGE_ITEM_BYTES = 8 * 1024 * 1024; // 8 MB safety ceiling under 10 MB quota

export const STORAGE_KEYS = {
  DRAFT_STATE: 'dc_v1_draft_state',
  LEAGUE_FORMAT: 'dc_v1_league_format',
  SIM_CONFIG: 'dc_v1_sim_config',
  CATALOGS: 'dc_v1_catalogs',
  ACTIVE_CATALOG_ID: 'dc_v1_active_catalog_id',
  ESPN_SNAPSHOT: 'dc_v1_espn_snapshot',
  ESPN_SETTINGS: 'dc_v1_espn_settings',
} as const;

export type StorageKey = (typeof STORAGE_KEYS)[keyof typeof STORAGE_KEYS];

export interface StoredCatalogEntry {
  id: string;
  label: string;
  source: string;
  generatedAt: string;
  catalog: Catalog;
}

export type StoredCatalogMap = Record<string, StoredCatalogEntry>;

export interface StorageChangeRecord {
  oldValue?: unknown;
  newValue?: unknown;
}

export type StorageChangeCallback = (changes: Record<string, StorageChangeRecord>) => void;

function hasChromeStorageLocal(): boolean {
  return typeof chrome !== 'undefined' && Boolean(chrome.storage?.local);
}

function hasBrowserLocalStorage(): boolean {
  try {
    return typeof window !== 'undefined' && typeof window.localStorage !== 'undefined';
  } catch {
    return false;
  }
}

export function measureSerializedBytes(value: unknown): number {
  const json = JSON.stringify(value);
  return new TextEncoder().encode(json).byteLength;
}

export async function readLocal<T>(key: string): Promise<T | null> {
  if (hasChromeStorageLocal()) {
    const result = await chrome.storage.local.get(key);
    return (result[key] as T | undefined) ?? null;
  }

  if (hasBrowserLocalStorage()) {
    const raw = window.localStorage.getItem(key);
    if (raw === null) {
      return null;
    }
    try {
      return JSON.parse(raw) as T;
    } catch {
      return null;
    }
  }

  return null;
}

export function coerceArray<T>(value: unknown): T[] {
  if (Array.isArray(value)) {
    return value as T[];
  }
  if (value && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, T>)
      .filter(([k]) => /^\d+$/.test(k))
      .sort(([a], [b]) => Number(a) - Number(b));
    return entries.map(([, v]) => v);
  }
  return [];
}

export async function writeLocal<T>(key: string, value: T): Promise<void> {
  const serialized = JSON.stringify(value);
  const serializedBytes = new TextEncoder().encode(serialized).byteLength;
  if (serializedBytes > MAX_STORAGE_ITEM_BYTES) {
    throw new Error(
      `Storage quota guard blocked write for '${key}' (${serializedBytes} bytes > ${MAX_STORAGE_ITEM_BYTES} limit)`
    );
  }

  if (hasChromeStorageLocal()) {
    // Strip Vue 3 reactive Proxies before Chrome IPC structured serialization;
    // passing a Proxy-wrapped array directly to chrome.storage.local.set turns it into `{}`.
    const plainValue = JSON.parse(serialized) as T;
    await chrome.storage.local.set({ [key]: plainValue });
    return;
  }

  if (hasBrowserLocalStorage()) {
    try {
      window.localStorage.setItem(key, serialized);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`localStorage write failed for '${key}': ${msg}`);
    }
  }
}

export async function removeLocal(key: string): Promise<void> {
  if (hasChromeStorageLocal()) {
    await chrome.storage.local.remove(key);
    return;
  }

  if (hasBrowserLocalStorage()) {
    window.localStorage.removeItem(key);
  }
}

/**
 * Subscribe to `chrome.storage.onChanged` (area `'local'`), with a cross-tab
 * `window.addEventListener('storage', ...)` fallback outside extension contexts.
 * Returns an unsubscribe function.
 */
export function subscribeLocalChanges(cb: StorageChangeCallback): () => void {
  if (typeof chrome !== 'undefined' && chrome.storage?.onChanged) {
    const listener = (
      changes: Record<string, chrome.storage.StorageChange>,
      areaName: string
    ): void => {
      if (areaName !== 'local') {
        return;
      }
      const normalized: Record<string, StorageChangeRecord> = {};
      for (const [key, change] of Object.entries(changes)) {
        normalized[key] = {
          oldValue: change.oldValue,
          newValue: change.newValue,
        };
      }
      cb(normalized);
    };
    chrome.storage.onChanged.addListener(listener);
    return () => {
      chrome.storage.onChanged.removeListener(listener);
    };
  }

  if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    const listener = (event: StorageEvent): void => {
      if (!event.key) {
        return;
      }
      let oldValue: unknown;
      let newValue: unknown;
      if (event.oldValue !== null) {
        try {
          oldValue = JSON.parse(event.oldValue);
        } catch {
          oldValue = event.oldValue;
        }
      }
      if (event.newValue !== null) {
        try {
          newValue = JSON.parse(event.newValue);
        } catch {
          newValue = event.newValue;
        }
      }
      cb({
        [event.key]: { oldValue, newValue },
      });
    };
    window.addEventListener('storage', listener);
    return () => {
      window.removeEventListener('storage', listener);
    };
  }

  return () => {};
}

export function loadDraftState(): Promise<DraftState | null> {
  return readLocal<DraftState>(STORAGE_KEYS.DRAFT_STATE);
}

export function saveDraftState(state: DraftState): Promise<void> {
  return writeLocal(STORAGE_KEYS.DRAFT_STATE, state);
}

export function loadLeagueFormat(): Promise<LeagueFormat | null> {
  return readLocal<LeagueFormat>(STORAGE_KEYS.LEAGUE_FORMAT);
}

export function saveLeagueFormat(league: LeagueFormat): Promise<void> {
  return writeLocal(STORAGE_KEYS.LEAGUE_FORMAT, league);
}

export function loadSimConfig(): Promise<SimConfig | null> {
  return readLocal<SimConfig>(STORAGE_KEYS.SIM_CONFIG);
}

export function saveSimConfig(config: SimConfig): Promise<void> {
  return writeLocal(STORAGE_KEYS.SIM_CONFIG, config);
}

export function loadStoredCatalogs(): Promise<StoredCatalogMap | null> {
  return readLocal<StoredCatalogMap>(STORAGE_KEYS.CATALOGS);
}

export function saveStoredCatalogs(catalogs: StoredCatalogMap): Promise<void> {
  return writeLocal(STORAGE_KEYS.CATALOGS, catalogs);
}

export function loadActiveCatalogId(): Promise<string | null> {
  return readLocal<string>(STORAGE_KEYS.ACTIVE_CATALOG_ID);
}

export function saveActiveCatalogId(catalogId: string): Promise<void> {
  return writeLocal(STORAGE_KEYS.ACTIVE_CATALOG_ID, catalogId);
}
