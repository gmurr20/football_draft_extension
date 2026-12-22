/**
 * Versioned `chrome.storage.local` wrapper with 10 MB quota guard (`Phase 3`).
 * Never uses `chrome.storage.sync` or transient MV3 service-worker globals.
 */

export const STORAGE_SCHEMA_VERSION = 1;
export const MAX_STORAGE_ITEM_BYTES = 8 * 1024 * 1024; // 8 MB safety ceiling under 10 MB quota

export async function readLocal<T>(key: string): Promise<T | null> {
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return null;
  }
  const result = await chrome.storage.local.get(key);
  return (result[key] as T | undefined) ?? null;
}

export async function writeLocal<T>(key: string, value: T): Promise<void> {
  const serializedBytes = new TextEncoder().encode(JSON.stringify(value)).byteLength;
  if (serializedBytes > MAX_STORAGE_ITEM_BYTES) {
    throw new Error(
      `Storage quota guard blocked write for '${key}' (${serializedBytes} bytes > ${MAX_STORAGE_ITEM_BYTES} limit)`
    );
  }
  if (typeof chrome === 'undefined' || !chrome.storage?.local) {
    return;
  }
  await chrome.storage.local.set({ [key]: value });
}
