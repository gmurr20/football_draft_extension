/**
 * Dedicated ES-module Web Worker hosting single-threaded `draft-sim-wasm` (`Phase 2`).
 */

self.addEventListener('message', (event: MessageEvent) => {
  const msg = event.data as { type?: string; stateSeq?: number };
  if (msg?.type === 'PING') {
    self.postMessage({ type: 'PONG', stateSeq: msg.stateSeq ?? 0 });
  }
});
