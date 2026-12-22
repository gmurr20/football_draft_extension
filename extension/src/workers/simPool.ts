/**
 * Capped Web Worker pool (`2..6` workers) with `stateSeq` fencing, shared CRN `seed`,
 * and `2,500 ms` watchdog (`Phase 2`).
 */

import type {
  Catalog,
  DraftState,
  LeagueFormat,
  SimConfig,
  SimEvaluationOutput,
} from '../shared/generated';
import { evaluateFallbackVbd, estimateCalibratedWaiverPpg, scoreRawBlock } from '../engine/fallback';
import type { WorkerRequest, WorkerResponse } from './sim.worker';

export const WATCHDOG_TIMEOUT_MS = 2500;

export type EngineMode = 'wasm-live' | 'ts-fallback';

export interface SimEvaluationResult {
  output: SimEvaluationOutput;
  engineMode: EngineMode;
  elapsedMs: number;
  stateSeq: number;
}

export interface InitCatalogSummary {
  numPlayers: number;
  calibratedWaiverPpg: [number, number, number, number, number, number];
  truthRanks: number[];
  engineMode: EngineMode;
}

export interface SimWorkerPoolOptions {
  poolSize?: number;
  watchdogTimeoutMs?: number;
  workerFactory?: () => Worker;
}

export class StaleEvaluationError extends Error {
  readonly stateSeq: number;
  readonly latestStateSeq: number;

  constructor(stateSeq: number, latestStateSeq: number) {
    super(`Discarded stale evaluation stateSeq=${stateSeq} (latest=${latestStateSeq})`);
    this.name = 'StaleEvaluationError';
    this.stateSeq = stateSeq;
    this.latestStateSeq = latestStateSeq;
  }
}

class WatchdogTimeoutError extends Error {
  readonly workerIndex: number;

  constructor(workerIndex: number, timeoutMs: number) {
    super(`Worker ${workerIndex} exceeded ${timeoutMs} ms watchdog`);
    this.name = 'WatchdogTimeoutError';
    this.workerIndex = workerIndex;
  }
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type WorkerRequestPayload = DistributiveOmit<WorkerRequest, 'reqId'>;

interface PendingRequest {
  reqId: number;
  stateSeq?: number;
  resolve: (response: WorkerResponse) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface ManagedWorker {
  index: number;
  worker: Worker;
  pending: Map<number, PendingRequest>;
  initialized: boolean;
}

export function computeWorkerPoolSize(
  concurrency = typeof navigator !== 'undefined' ? navigator.hardwareConcurrency || 2 : 2
): number {
  return Math.min(Math.max(concurrency - 1, 2), 6);
}

function generateCrnSeed(): bigint {
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    const words = new Uint32Array(2);
    crypto.getRandomValues(words);
    const seed = (BigInt(words[0]) << 32n) | BigInt(words[1]);
    return seed === 0n ? 1n : seed;
  }
  const hi = BigInt(Math.floor(Math.random() * 0xffffffff));
  const lo = BigInt(Date.now() >>> 0);
  const seed = (hi << 32n) | lo;
  return seed === 0n ? 1n : seed;
}

function partitionCandidates(candidateIds: Uint16Array, workerCount: number): Uint16Array[] {
  const count = Math.min(workerCount, candidateIds.length);
  if (count <= 0) return [];
  const buckets: number[][] = Array.from({ length: count }, () => []);
  // Even contiguous chunking preserves deterministic candidate ordering across workers
  const baseSize = Math.floor(candidateIds.length / count);
  const remainder = candidateIds.length % count;
  let offset = 0;
  for (let i = 0; i < count; i++) {
    const size = baseSize + (i < remainder ? 1 : 0);
    for (let j = 0; j < size; j++) {
      buckets[i].push(candidateIds[offset + j]);
    }
    offset += size;
  }
  return buckets.map((b) => Uint16Array.from(b));
}

function nowMs(): number {
  return typeof performance !== 'undefined' ? performance.now() : Date.now();
}

export class SimWorkerPool {
  readonly poolSize: number;
  readonly watchdogTimeoutMs: number;

  private readonly workerFactory: () => Worker;
  private workers: ManagedWorker[] = [];
  private nextReqId = 1;
  private latestStateSeq = 0;
  private disposed = false;

  private catalog: Catalog | null = null;
  private league: LeagueFormat | null = null;
  private catalogJson = '';
  private leagueJson = '';
  private wasmAvailable = false;

  constructor(options: SimWorkerPoolOptions = {}) {
    this.poolSize = options.poolSize
      ? Math.min(Math.max(options.poolSize, 1), 6)
      : computeWorkerPoolSize();
    this.watchdogTimeoutMs = options.watchdogTimeoutMs ?? WATCHDOG_TIMEOUT_MS;
    this.workerFactory =
      options.workerFactory ??
      (() => new Worker(new URL('./sim.worker.ts', import.meta.url), { type: 'module' }));
  }

  get currentStateSeq(): number {
    return this.latestStateSeq;
  }

  get isWasmReady(): boolean {
    return this.wasmAvailable && this.workers.length > 0;
  }

  private spawnWorker(index: number): ManagedWorker {
    const worker = this.workerFactory();
    const managed: ManagedWorker = {
      index,
      worker,
      pending: new Map(),
      initialized: false,
    };

    worker.addEventListener('message', (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      if (!msg || typeof msg !== 'object' || typeof msg.reqId !== 'number') {
        return;
      }

      const pending = managed.pending.get(msg.reqId);
      if (!pending) {
        return;
      }
      managed.pending.delete(msg.reqId);
      clearTimeout(pending.timer);

      // Discard stale responses where stateSeq < latestStateSeq
      if ('stateSeq' in msg && typeof msg.stateSeq === 'number' && msg.stateSeq < this.latestStateSeq) {
        pending.reject(new StaleEvaluationError(msg.stateSeq, this.latestStateSeq));
        return;
      }

      if (msg.type === 'ERROR') {
        pending.reject(new Error(`${msg.code}: ${msg.message}`));
        return;
      }

      pending.resolve(msg);
    });

    worker.addEventListener('error', (event: ErrorEvent) => {
      const err = new Error(event.message || `Worker ${index} crashed`);
      this.rejectAllPending(managed, err);
    });

    return managed;
  }

  private rejectAllPending(managed: ManagedWorker, err: Error): void {
    for (const req of managed.pending.values()) {
      clearTimeout(req.timer);
      req.reject(err);
    }
    managed.pending.clear();
  }

  private cancelSupersededRequests(newStateSeq: number): void {
    for (const managed of this.workers) {
      for (const [reqId, req] of managed.pending.entries()) {
        if (req.stateSeq !== undefined && req.stateSeq < newStateSeq) {
          clearTimeout(req.timer);
          managed.pending.delete(reqId);
          req.reject(new StaleEvaluationError(req.stateSeq, newStateSeq));
        }
      }
    }
  }

  private ensurePoolSpawned(): void {
    if (this.workers.length === this.poolSize) return;
    this.terminateAllWorkers();
    this.workers = [];
    for (let i = 0; i < this.poolSize; i++) {
      this.workers.push(this.spawnWorker(i));
    }
  }

  private sendRequest(
    managed: ManagedWorker,
    request: WorkerRequestPayload,
    timeoutMs: number
  ): Promise<WorkerResponse> {
    if (this.disposed) {
      return Promise.reject(new Error('SimWorkerPool has been disposed'));
    }

    const reqId = this.nextReqId++;
    const fullRequest = { ...request, reqId } as WorkerRequest;
    const stateSeq =
      'stateSeq' in request && typeof request.stateSeq === 'number'
        ? request.stateSeq
        : undefined;

    return new Promise<WorkerResponse>((resolve, reject) => {
      const effectiveTimeout = Math.max(50, timeoutMs);
      const timer = setTimeout(() => {
        managed.pending.delete(reqId);
        reject(new WatchdogTimeoutError(managed.index, effectiveTimeout));
      }, effectiveTimeout);

      managed.pending.set(reqId, {
        reqId,
        stateSeq,
        resolve,
        reject,
        timer,
      });

      try {
        managed.worker.postMessage(fullRequest);
      } catch (err) {
        clearTimeout(timer);
        managed.pending.delete(reqId);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  private respawnWorker(index: number): void {
    if (this.disposed || index < 0 || index >= this.workers.length) return;
    const old = this.workers[index];
    this.rejectAllPending(old, new Error(`Worker ${index} terminated for respawn`));
    old.worker.terminate();

    const fresh = this.spawnWorker(index);
    this.workers[index] = fresh;

    // Re-initialize catalog in the background so subsequent picks use WASM live
    if (this.catalogJson && this.leagueJson) {
      this.sendRequest(
        fresh,
        {
          type: 'INIT_CATALOG',
          catalogJson: this.catalogJson,
          leagueJson: this.leagueJson,
        },
        this.watchdogTimeoutMs
      )
        .then(() => {
          fresh.initialized = true;
        })
        .catch(() => {
          fresh.initialized = false;
        });
    }
  }

  /**
   * Broadcast `INIT_CATALOG` to all workers once per catalog/league change.
   * Gracefully falls back to TS engine metadata if WASM is unavailable.
   */
  async init(catalog: Catalog, league: LeagueFormat): Promise<InitCatalogSummary> {
    if (this.disposed) {
      throw new Error('Cannot init a disposed SimWorkerPool');
    }

    this.catalog = catalog;
    this.league = league;
    this.catalogJson = JSON.stringify(catalog);
    this.leagueJson = JSON.stringify(league);

    try {
      this.ensurePoolSpawned();
      const responses = await Promise.all(
        this.workers.map((managed) =>
          this.sendRequest(
            managed,
            {
              type: 'INIT_CATALOG',
              catalogJson: this.catalogJson,
              leagueJson: this.leagueJson,
            },
            this.watchdogTimeoutMs
          ).then((res) => {
            managed.initialized = true;
            return res;
          })
        )
      );

      const first = responses[0];
      if (first && first.type === 'INIT_CATALOG_OK') {
        const parsed = JSON.parse(first.resultJson) as {
          numPlayers: number;
          calibratedWaiverPpg: [number, number, number, number, number, number];
          truthRanks: number[];
        };
        this.wasmAvailable = true;
        return {
          numPlayers: parsed.numPlayers,
          calibratedWaiverPpg: parsed.calibratedWaiverPpg,
          truthRanks: parsed.truthRanks,
          engineMode: 'wasm-live',
        };
      }
      throw new Error('Unexpected INIT_CATALOG worker response');
    } catch {
      this.wasmAvailable = false;
      const basePpg = catalog.players.map((p) => scoreRawBlock(p.raw_stats, p.pos_id, league.scoring));
      const waiver = estimateCalibratedWaiverPpg(catalog.players, basePpg, league);
      const truthRanks = catalog.players.map((_, idx) => idx + 1);
      return {
        numPlayers: catalog.players.length,
        calibratedWaiverPpg: waiver,
        truthRanks,
        engineMode: 'ts-fallback',
      };
    }
  }

  /**
   * Evaluate the current draft state across the worker pool using a shared CRN `seed`
   * and monotonic `stateSeq` fencing. Falls back to `evaluateFallbackVbd` on any
   * WASM error or `2,500 ms` watchdog timeout.
   */
  async evaluate(
    draftState: DraftState,
    simConfig: SimConfig,
    seed?: bigint
  ): Promise<SimEvaluationResult> {
    if (!this.catalog || !this.league) {
      throw new Error('SimWorkerPool.init(catalog, league) must be called before evaluate()');
    }

    const startMs = nowMs();
    const stateSeq = ++this.latestStateSeq;
    const activeSeed = seed ?? generateCrnSeed();

    // Immediately fence off any in-flight work for older stateSeq values
    this.cancelSupersededRequests(stateSeq);

    const runFallback = (): SimEvaluationResult => {
      const output = evaluateFallbackVbd(this.catalog!, this.league!, draftState, stateSeq);
      return {
        output,
        engineMode: 'ts-fallback',
        elapsedMs: Math.max(0, Math.round(nowMs() - startMs)),
        stateSeq,
      };
    };

    if (!this.wasmAvailable || this.workers.length === 0) {
      return runFallback();
    }

    const draftStateJson = JSON.stringify(draftState);
    const simConfigJson = JSON.stringify(simConfig);
    const deadlineMs = startMs + this.watchdogTimeoutMs;
    const remainingMs = () => deadlineMs - nowMs();

    const hungWorkerIndices = new Set<number>();

    try {
      // Step 1: Prune root candidates on Worker 0
      const worker0 = this.workers[0];
      if (!worker0.initialized) {
        return runFallback();
      }

      const pruneLimit = Math.max(3, simConfig.rootCandidateLimit || 12);
      const pruneResp = await this.sendRequest(
        worker0,
        {
          type: 'PRUNE_CANDIDATES',
          stateSeq,
          draftStateJson,
          limit: pruneLimit,
        },
        remainingMs()
      );

      if (stateSeq < this.latestStateSeq) {
        throw new StaleEvaluationError(stateSeq, this.latestStateSeq);
      }

      if (pruneResp.type !== 'PRUNE_CANDIDATES_OK') {
        throw new Error(`Unexpected response to PRUNE_CANDIDATES: ${pruneResp.type}`);
      }

      const prunedIds =
        pruneResp.candidateIds instanceof Uint16Array
          ? pruneResp.candidateIds
          : Uint16Array.from(pruneResp.candidateIds);

      // Step 2: Partition pruned candidate IDs evenly across initialized workers
      const readyWorkers = this.workers.filter((w) => w.initialized);
      if (readyWorkers.length === 0) {
        return runFallback();
      }

      const chunks = partitionCandidates(prunedIds, readyWorkers.length);

      // Step 3: Fan out EVAL_SUBSET with the EXACT same `seed` and `stateSeq`
      const evalPromises = chunks.map((subsetIds, idx) => {
        const targetWorker = readyWorkers[idx];
        return this.sendRequest(
          targetWorker,
          {
            type: 'EVAL_SUBSET',
            stateSeq,
            draftStateJson,
            simConfigJson,
            subsetIds,
            seed: activeSeed,
          },
          remainingMs()
        ).catch((err) => {
          if (err instanceof WatchdogTimeoutError) {
            hungWorkerIndices.add(err.workerIndex);
          }
          throw err;
        });
      });

      const evalResponses = await Promise.all(evalPromises);

      if (stateSeq < this.latestStateSeq) {
        throw new StaleEvaluationError(stateSeq, this.latestStateSeq);
      }

      // Step 4: Merge all worker CandidateRolloutSummary[] arrays
      const mergedSummaries: unknown[] = [];
      for (const resp of evalResponses) {
        if (resp.type !== 'EVAL_SUBSET_OK') {
          throw new Error(`Unexpected response to EVAL_SUBSET: ${resp.type}`);
        }
        const parsed = JSON.parse(resp.summariesJson) as unknown;
        if (Array.isArray(parsed)) {
          mergedSummaries.push(...parsed);
        }
      }

      // Step 5: Finalize evaluation on Worker 0
      const finalizeResp = await this.sendRequest(
        worker0,
        {
          type: 'FINALIZE_EVALUATION',
          stateSeq,
          draftStateJson,
          simConfigJson,
          summariesJson: JSON.stringify(mergedSummaries),
          seed: activeSeed,
        },
        remainingMs()
      );

      if (stateSeq < this.latestStateSeq) {
        throw new StaleEvaluationError(stateSeq, this.latestStateSeq);
      }

      if (finalizeResp.type !== 'FINALIZE_EVALUATION_OK') {
        throw new Error(`Unexpected response to FINALIZE_EVALUATION: ${finalizeResp.type}`);
      }

      const output = JSON.parse(finalizeResp.outputJson) as SimEvaluationOutput;
      return {
        output,
        engineMode: 'wasm-live',
        elapsedMs: Math.max(0, Math.round(nowMs() - startMs)),
        stateSeq,
      };
    } catch (err) {
      if (err instanceof StaleEvaluationError) {
        throw err;
      }

      if (err instanceof WatchdogTimeoutError) {
        hungWorkerIndices.add(err.workerIndex);
      }

      // Terminate and respawn any hung workers so future picks recover cleanly
      if (hungWorkerIndices.size > 0) {
        for (const workerIdx of hungWorkerIndices) {
          this.respawnWorker(workerIdx);
        }
      }

      return runFallback();
    }
  }

  private terminateAllWorkers(): void {
    for (const managed of this.workers) {
      this.rejectAllPending(managed, new Error('SimWorkerPool disposed'));
      managed.worker.terminate();
    }
    this.workers = [];
  }

  dispose(): void {
    this.disposed = true;
    this.wasmAvailable = false;
    this.terminateAllWorkers();
  }
}
