/**
 * Minimal Manifest V3 background service worker.
 * Configures toolbar action to open Chrome's Side Panel and relays adapter messages
 * into versioned `chrome.storage.local` keys (never holding authoritative state in SW globals).
 */

import { STORAGE_KEYS, writeLocal } from '../shared/storage';

chrome.runtime.onInstalled.addListener(() => {
  if (chrome.sidePanel?.setPanelBehavior) {
    void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  }
});

chrome.runtime.onMessage.addListener((message: unknown) => {
  if (!message || typeof message !== 'object') {
    return;
  }
  const msg = message as Record<string, unknown>;

  if (msg.type === 'ESPN_DRAFT_SNAPSHOT') {
    void writeLocal(STORAGE_KEYS.ESPN_SNAPSHOT, msg).catch(() => {
      // Ignore storage quota or transient SW write errors
    });
    return;
  }

  if (msg.type === 'ESPN_LEAGUE_SETTINGS' && msg.league && typeof msg.league === 'object') {
    void writeLocal(STORAGE_KEYS.ESPN_SETTINGS, msg.league).catch(() => {
      // Ignore storage quota or transient SW write errors
    });
  }
});
