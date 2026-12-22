/**
 * Capped Web Worker pool (`2..6` workers) with `stateSeq` fencing, shared CRN `seed`,
 * and `2,500 ms` watchdog (`Phase 2`).
 */

export const WATCHDOG_TIMEOUT_MS = 2500;

export function computeWorkerPoolSize(concurrency = navigator.hardwareConcurrency || 2): number {
  return Math.min(Math.max(concurrency - 1, 2), 6);
}
