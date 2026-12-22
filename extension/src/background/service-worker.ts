/**
 * Minimal Manifest V3 background service worker.
 * Configures toolbar action to open Chrome's Side Panel and routes adapter messages
 * into `chrome.storage.local` (never holding authoritative state in SW globals).
 */

chrome.runtime.onInstalled.addListener(() => {
  if (chrome.sidePanel?.setPanelBehavior) {
    void chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  }
});
