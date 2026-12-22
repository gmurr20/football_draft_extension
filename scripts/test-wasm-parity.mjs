#!/usr/bin/env node
/**
 * Phase 2 CRN Parity & Latency Verification:
 * Verifies exact CRN parity between native `draft-cli crn-eval` and
 * 4-way partitioned `draft-sim-wasm` evaluations sharing the identical seed.
 */

import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import {
  evaluate_candidates,
  finalize_evaluation,
  init_catalog,
  initSync,
  prune_candidates,
} from '../extension/src/wasm/draft_sim_wasm.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const SEED = 42n;
const ROLLOUTS = 120;
const USER_SLOT = 4;
const STATE_SEQ = 1;
const CANDIDATE_LIMIT = 12;
const NUM_WORKERS = 4;
const FLOAT_TOL = 1e-4;

function assertFiniteTree(value, pathLabel = 'root') {
  if (typeof value === 'number') {
    assert.ok(Number.isFinite(value), `Non-finite number at ${pathLabel}: ${value}`);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertFiniteTree(item, `${pathLabel}[${idx}]`));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) {
      assertFiniteTree(v, `${pathLabel}.${k}`);
    }
  }
}

function assertClose(actual, expected, label) {
  if (actual === null || expected === null) {
    assert.equal(actual, expected, `${label}: expected ${expected}, got ${actual}`);
    return;
  }
  const diff = Math.abs(actual - expected);
  assert.ok(
    diff <= FLOAT_TOL,
    `${label}: expected ${expected}, got ${actual} (diff ${diff} > ${FLOAT_TOL})`
  );
}

function partitionCandidates(candidateIds, numPartitions) {
  const buckets = Array.from({ length: numPartitions }, () => []);
  for (let i = 0; i < candidateIds.length; i++) {
    buckets[i % numPartitions].push(candidateIds[i]);
  }
  return buckets.filter((b) => b.length > 0).map((b) => new Uint16Array(b));
}

function main() {
  const wasmPath = path.join(ROOT_DIR, 'extension/src/wasm/draft_sim_wasm_bg.wasm');
  const catalogPath = path.join(ROOT_DIR, 'data/sample-catalog.json');
  const leaguePath = path.join(ROOT_DIR, 'data/leagues/espn-12tm-ppr-1k.json');

  const wasmBytes = fs.readFileSync(wasmPath);
  initSync({ module: wasmBytes });

  const catalogJson = fs.readFileSync(catalogPath, 'utf8');
  const leagueJson = fs.readFileSync(leaguePath, 'utf8');
  const league = JSON.parse(leagueJson);

  const tInit0 = performance.now();
  const initMeta = JSON.parse(init_catalog(catalogJson, leagueJson));
  const initMs = performance.now() - tInit0;
  assert.ok(initMeta.numPlayers >= 250, `Expected >= 250 players, got ${initMeta.numPlayers}`);
  assert.equal(initMeta.calibratedWaiverPpg.length, 6);

  const draftState = {
    draftId: `cli-crn-eval-${league.league_id}`,
    userSlot: USER_SLOT,
    picks: [],
    hostBoardOrder: [],
  };
  const simConfig = {
    numRollouts: ROLLOUTS,
    seasonDrawsPerRollout: 2,
    rootCandidateLimit: CANDIDATE_LIMIT,
    lambdaBpa: 0.15,
    handcuffMode: 'neutral',
    seatEspnWeights: Array(league.num_teams).fill(0.5),
    waiverPpgOverride: null,
  };

  const draftStateJson = JSON.stringify(draftState);
  const simConfigJson = JSON.stringify(simConfig);

  // Simulate 4-worker CRN fan-out with identical seed
  const tEvalStart = performance.now();
  const tPrune0 = performance.now();
  const prunedIds = prune_candidates(draftStateJson, CANDIDATE_LIMIT);
  const pruneMs = performance.now() - tPrune0;
  assert.equal(prunedIds.length, CANDIDATE_LIMIT, `Expected ${CANDIDATE_LIMIT} pruned candidates`);

  const subsets = partitionCandidates(prunedIds, NUM_WORKERS);
  assert.equal(subsets.length, NUM_WORKERS, `Expected ${NUM_WORKERS} worker partitions`);

  const mergedSummaries = [];
  const workerTimesMs = [];
  for (const subset of subsets) {
    const tWorker0 = performance.now();
    const summariesJson = evaluate_candidates(draftStateJson, simConfigJson, subset, SEED);
    workerTimesMs.push(performance.now() - tWorker0);
    const parsed = JSON.parse(summariesJson);
    assert.equal(parsed.length, subset.length, 'Summary count must match subset length');
    mergedSummaries.push(...parsed);
  }

  const tFin0 = performance.now();
  const wasmOutputJson = finalize_evaluation(
    draftStateJson,
    simConfigJson,
    JSON.stringify(mergedSummaries),
    SEED,
    STATE_SEQ
  );
  const finalizeMs = performance.now() - tFin0;
  const totalSequentialMs = performance.now() - tEvalStart;
  const est4WorkerWallMs = pruneMs + Math.max(...workerTimesMs) + finalizeMs;

  const wasmOut = JSON.parse(wasmOutputJson);
  assertFiniteTree(wasmOut, 'wasmOut');

  // Execute native draft-cli crn-eval for exact CRN parity reference
  const cliEnv = {
    ...process.env,
    PATH: `${process.env.HOME}/.cargo/bin:/opt/homebrew/bin:${process.env.PATH ?? ''}`,
  };
  const cliStdout = execFileSync(
    'cargo',
    [
      'run',
      '--release',
      '-q',
      '-p',
      'draft-cli',
      '--',
      'crn-eval',
      '--seed',
      SEED.toString(),
      '--rollouts',
      String(ROLLOUTS),
      '--user-slot',
      String(USER_SLOT),
      '--state-seq',
      String(STATE_SEQ),
    ],
    { cwd: ROOT_DIR, env: cliEnv, encoding: 'utf8' }
  );
  const cliOut = JSON.parse(cliStdout.trim());
  assertFiniteTree(cliOut, 'cliOut');

  assert.equal(wasmOut.recommendations.length, 3, 'WASM must emit strictly 3 recommendations');
  assert.equal(cliOut.recommendations.length, 3, 'CLI must emit strictly 3 recommendations');
  assert.equal(wasmOut.stateSeq, cliOut.stateSeq, 'stateSeq mismatch');
  assert.equal(wasmOut.currentPickNo, cliOut.currentPickNo, 'currentPickNo mismatch');
  assert.equal(wasmOut.currentRound, cliOut.currentRound, 'currentRound mismatch');
  assert.equal(wasmOut.picksUntilUser, cliOut.picksUntilUser, 'picksUntilUser mismatch');

  for (let i = 0; i < 3; i++) {
    const w = wasmOut.recommendations[i];
    const c = cliOut.recommendations[i];
    const prefix = `rec[${i}] (${c.name})`;

    assert.equal(w.playerId, c.playerId, `${prefix}.playerId mismatch`);
    assert.equal(w.reachTag, c.reachTag, `${prefix}.reachTag mismatch`);
    assertClose(w.expectedLineupPts, c.expectedLineupPts, `${prefix}.expectedLineupPts`);
    assertClose(w.survivalMixed, c.survivalMixed, `${prefix}.survivalMixed`);
    assertClose(w.survivalEspn, c.survivalEspn, `${prefix}.survivalEspn`);
    assertClose(w.survivalConsensus, c.survivalConsensus, `${prefix}.survivalConsensus`);
    assertClose(
      w.breakEvenSurvivalPct,
      c.breakEvenSurvivalPct,
      `${prefix}.breakEvenSurvivalPct`
    );
  }

  assert.equal(
    wasmOut.nextTurnWatchlist.length,
    cliOut.nextTurnWatchlist.length,
    'nextTurnWatchlist length mismatch'
  );
  for (let i = 0; i < cliOut.nextTurnWatchlist.length; i++) {
    assert.equal(
      wasmOut.nextTurnWatchlist[i].playerId,
      cliOut.nextTurnWatchlist[i].playerId,
      `watchlist[${i}].playerId mismatch`
    );
  }

  console.log(
    `  OK: 4-way partitioned WASM matches native draft-cli CRN output (tol <= ${FLOAT_TOL})`
  );
  console.log(
    `  Timing (Round 1, ${ROLLOUTS} rollouts, ${CANDIDATE_LIMIT} candidates): ` +
      `init=${initMs.toFixed(1)}ms | sequential=${totalSequentialMs.toFixed(1)}ms ` +
      `| est-4-worker=${est4WorkerWallMs.toFixed(1)}ms ` +
      `(workers: ${workerTimesMs.map((t) => t.toFixed(1) + 'ms').join(', ')})`
  );
  for (const rec of wasmOut.recommendations) {
    console.log(
      `    #${rec.rank} ${rec.name} (id=${rec.playerId}): ` +
        `J=${rec.expectedLineupPts.toFixed(2)} pts | ` +
        `survMixed=${(rec.survivalMixed * 100).toFixed(1)}% | ` +
        `tag=${rec.reachTag}`
    );
  }
}

main();
