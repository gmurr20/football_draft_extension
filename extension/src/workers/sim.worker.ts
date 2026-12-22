/**
 * Dedicated ES-module Web Worker hosting single-threaded `draft-sim-wasm` (`Phase 2`).
 *
 * Security invariants:
 * - Zero `eval()`, zero `new Function()`, zero remote script/WASM URLs.
 * - Lazily loads the local `wasm-pack --target web` bundle via Vite's static glob
 *   so builds succeed cleanly both before and after `wasm-pack` emits `src/wasm/`.
 */

export interface DraftSimWasmModule {
  default: () => Promise<unknown>;
  init_catalog: (catalogJson: string, leagueJson: string) => string;
  prune_candidates: (draftStateJson: string, limit: number) => Uint16Array;
  evaluate_candidates: (
    draftStateJson: string,
    simConfigJson: string,
    subsetIds: Uint16Array,
    seed: bigint
  ) => string;
  finalize_evaluation: (
    draftStateJson: string,
    simConfigJson: string,
    summariesJson: string,
    seed: bigint,
    stateSeq: number
  ) => string;
}

export type WorkerRequest =
  | { type: 'PING'; reqId: number; stateSeq?: number }
  | { type: 'INIT_CATALOG'; reqId: number; catalogJson: string; leagueJson: string }
  | { type: 'PRUNE_CANDIDATES'; reqId: number; stateSeq: number; draftStateJson: string; limit: number }
  | {
      type: 'EVAL_SUBSET';
      reqId: number;
      stateSeq: number;
      draftStateJson: string;
      simConfigJson: string;
      subsetIds: Uint16Array;
      seed: bigint;
    }
  | {
      type: 'FINALIZE_EVALUATION';
      reqId: number;
      stateSeq: number;
      draftStateJson: string;
      simConfigJson: string;
      summariesJson: string;
      seed: bigint;
    };

export type WorkerErrorCode =
  | 'WASM_LOAD_FAILED'
  | 'WASM_CALL_FAILED'
  | 'NOT_INITIALIZED'
  | 'UNKNOWN_MESSAGE';

export type WorkerResponse =
  | { type: 'PONG'; reqId: number; stateSeq: number; wasmReady: boolean }
  | { type: 'INIT_CATALOG_OK'; reqId: number; resultJson: string }
  | { type: 'PRUNE_CANDIDATES_OK'; reqId: number; stateSeq: number; candidateIds: Uint16Array }
  | { type: 'EVAL_SUBSET_OK'; reqId: number; stateSeq: number; summariesJson: string }
  | { type: 'FINALIZE_EVALUATION_OK'; reqId: number; stateSeq: number; outputJson: string }
  | {
      type: 'ERROR';
      reqId: number;
      stateSeq?: number;
      code: WorkerErrorCode;
      message: string;
    };

// Discovered statically at build time by Vite; empty object if wasm-pack hasn't run yet.
const wasmModules = import.meta.glob<DraftSimWasmModule>('../wasm/draft_sim_wasm.js');

let wasmInstance: DraftSimWasmModule | null = null;
let wasmInitPromise: Promise<DraftSimWasmModule> | null = null;
let catalogInitialized = false;

async function ensureWasmLoaded(): Promise<DraftSimWasmModule> {
  if (wasmInstance) return wasmInstance;
  if (wasmInitPromise) return wasmInitPromise;

  wasmInitPromise = (async () => {
    const loader = wasmModules['../wasm/draft_sim_wasm.js'];
    if (!loader) {
      throw new Error('WASM module ../wasm/draft_sim_wasm.js is not built yet');
    }
    const mod = await loader();
    if (typeof mod.default === 'function') {
      await mod.default();
    }
    if (
      typeof mod.init_catalog !== 'function' ||
      typeof mod.prune_candidates !== 'function' ||
      typeof mod.evaluate_candidates !== 'function' ||
      typeof mod.finalize_evaluation !== 'function'
    ) {
      throw new Error('WASM module is missing required simulation exports');
    }
    wasmInstance = mod;
    return mod;
  })().catch((err) => {
    wasmInitPromise = null;
    wasmInstance = null;
    throw err;
  });

  return wasmInitPromise;
}

function post(response: WorkerResponse): void {
  self.postMessage(response);
}

function formatError(err: unknown): string {
  if (err instanceof Error) return err.message;
  return String(err);
}

self.addEventListener('message', async (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') {
    return;
  }

  const reqId = typeof msg.reqId === 'number' ? msg.reqId : 0;

  if (msg.type === 'PING') {
    post({
      type: 'PONG',
      reqId,
      stateSeq: msg.stateSeq ?? 0,
      wasmReady: wasmInstance !== null && catalogInitialized,
    });
    return;
  }

  let wasm: DraftSimWasmModule;
  try {
    wasm = await ensureWasmLoaded();
  } catch (err) {
    post({
      type: 'ERROR',
      reqId,
      stateSeq: 'stateSeq' in msg ? msg.stateSeq : undefined,
      code: 'WASM_LOAD_FAILED',
      message: formatError(err),
    });
    return;
  }

  try {
    switch (msg.type) {
      case 'INIT_CATALOG': {
        const resultJson = wasm.init_catalog(msg.catalogJson, msg.leagueJson);
        catalogInitialized = true;
        post({
          type: 'INIT_CATALOG_OK',
          reqId,
          resultJson,
        });
        return;
      }

      case 'PRUNE_CANDIDATES': {
        if (!catalogInitialized) {
          post({
            type: 'ERROR',
            reqId,
            stateSeq: msg.stateSeq,
            code: 'NOT_INITIALIZED',
            message: 'Worker catalog not initialized before PRUNE_CANDIDATES',
          });
          return;
        }
        const candidateIds = wasm.prune_candidates(msg.draftStateJson, msg.limit);
        post({
          type: 'PRUNE_CANDIDATES_OK',
          reqId,
          stateSeq: msg.stateSeq,
          candidateIds,
        });
        return;
      }

      case 'EVAL_SUBSET': {
        if (!catalogInitialized) {
          post({
            type: 'ERROR',
            reqId,
            stateSeq: msg.stateSeq,
            code: 'NOT_INITIALIZED',
            message: 'Worker catalog not initialized before EVAL_SUBSET',
          });
          return;
        }
        const subset =
          msg.subsetIds instanceof Uint16Array ? msg.subsetIds : new Uint16Array(msg.subsetIds);
        const seed = typeof msg.seed === 'bigint' ? msg.seed : BigInt(msg.seed);
        const summariesJson = wasm.evaluate_candidates(
          msg.draftStateJson,
          msg.simConfigJson,
          subset,
          seed
        );
        post({
          type: 'EVAL_SUBSET_OK',
          reqId,
          stateSeq: msg.stateSeq,
          summariesJson,
        });
        return;
      }

      case 'FINALIZE_EVALUATION': {
        if (!catalogInitialized) {
          post({
            type: 'ERROR',
            reqId,
            stateSeq: msg.stateSeq,
            code: 'NOT_INITIALIZED',
            message: 'Worker catalog not initialized before FINALIZE_EVALUATION',
          });
          return;
        }
        const seed = typeof msg.seed === 'bigint' ? msg.seed : BigInt(msg.seed);
        const outputJson = wasm.finalize_evaluation(
          msg.draftStateJson,
          msg.simConfigJson,
          msg.summariesJson,
          seed,
          msg.stateSeq
        );
        post({
          type: 'FINALIZE_EVALUATION_OK',
          reqId,
          stateSeq: msg.stateSeq,
          outputJson,
        });
        return;
      }

      default: {
        post({
          type: 'ERROR',
          reqId,
          code: 'UNKNOWN_MESSAGE',
          message: `Unhandled worker message type`,
        });
      }
    }
  } catch (err) {
    post({
      type: 'ERROR',
      reqId,
      stateSeq: 'stateSeq' in msg ? msg.stateSeq : undefined,
      code: 'WASM_CALL_FAILED',
      message: formatError(err),
    });
  }
});
