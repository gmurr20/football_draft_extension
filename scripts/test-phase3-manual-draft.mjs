#!/usr/bin/env node
/**
 * Phase 3 End-to-End Verification:
 * 1. Full 16-round manual draft progression via `reducer.ts` (keepers, opponent + user picks,
 *    duplicate guard, undoLastPick, resetDraft).
 * 2. Durable MV3 `chrome.storage.local` reload persistence round-trip + onChanged + 8 MB quota guard.
 * 3. Footballguys CSV (raw stats + rankings) & JSON catalog import via `parseCatalogImport`.
 * 4. Strict 3-recommendation contract sorted descending by `expectedLineupPts` across
 *    early/mid/late rounds in both `draft_sim_wasm_bg.wasm` and `fallback.ts`.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

import esbuild from '../extension/node_modules/esbuild/lib/main.js';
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

async function importTsModule(relPath) {
  const absPath = path.join(ROOT_DIR, relPath);
  const result = await esbuild.build({
    entryPoints: [absPath],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'neutral',
    target: 'es2022',
  });
  const code = result.outputFiles[0].text;
  const dataUrl = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
  return import(dataUrl);
}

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

function assertValidEvaluation(output, draftedSet, label) {
  assertFiniteTree(output, label);
  assert.equal(output.recommendations.length, 3, `${label}: recommendations.length must be 3`);
  assert.equal(output.calibratedWaiverPpg.length, 6, `${label}: calibratedWaiverPpg must have 6 entries`);
  for (let i = 0; i < 6; i++) {
    assert.ok(
      output.calibratedWaiverPpg[i] > 0,
      `${label}: calibratedWaiverPpg[${i}] must be > 0, got ${output.calibratedWaiverPpg[i]}`
    );
  }

  for (let i = 0; i < output.recommendations.length; i++) {
    const rec = output.recommendations[i];
    assert.equal(rec.rank, i + 1, `${label}: rank mismatch at index ${i}`);
    if (rec.playerId >= 0) {
      assert.ok(
        !draftedSet.has(rec.playerId),
        `${label}: recommended already-drafted player ${rec.name} (${rec.playerId})`
      );
    }
    if (i > 0) {
      assert.ok(
        output.recommendations[i - 1].expectedLineupPts >= rec.expectedLineupPts - 1e-6,
        `${label}: recommendations not sorted descending (${output.recommendations[i - 1].expectedLineupPts} < ${rec.expectedLineupPts})`
      );
    }
  }

  const top3Ids = new Set(output.recommendations.map((r) => r.playerId));
  assert.ok(
    output.nextTurnWatchlist.length >= 1 && output.nextTurnWatchlist.length <= 2,
    `${label}: nextTurnWatchlist length must be 1..2, got ${output.nextTurnWatchlist.length}`
  );
  for (const wl of output.nextTurnWatchlist) {
    assert.ok(!top3Ids.has(wl.playerId), `${label}: watchlist player ${wl.name} duplicates top 3`);
    assert.ok(!draftedSet.has(wl.playerId), `${label}: watchlist player ${wl.name} is already drafted`);
  }
}

function runWasmEval(draftState, simConfig, seed, stateSeq) {
  const draftStateJson = JSON.stringify(draftState);
  const simConfigJson = JSON.stringify(simConfig);
  const t0 = performance.now();
  const prunedIds = prune_candidates(draftStateJson, simConfig.rootCandidateLimit);
  const summariesJson = evaluate_candidates(draftStateJson, simConfigJson, prunedIds, seed);
  const outputJson = finalize_evaluation(draftStateJson, simConfigJson, summariesJson, seed, stateSeq);
  const elapsedMs = performance.now() - t0;
  return { output: JSON.parse(outputJson), elapsedMs };
}

function installMockChromeStorage() {
  const store = new Map();
  const listeners = new Set();

  globalThis.chrome = {
    storage: {
      local: {
        async get(key) {
          if (typeof key === 'string') {
            return store.has(key) ? { [key]: structuredClone(store.get(key)) } : {};
          }
          const out = {};
          for (const [k, v] of store.entries()) {
            out[k] = structuredClone(v);
          }
          return out;
        },
        async set(obj) {
          const changes = {};
          for (const [k, v] of Object.entries(obj)) {
            const oldValue = store.has(k) ? structuredClone(store.get(k)) : undefined;
            const newValue = structuredClone(v);
            store.set(k, newValue);
            changes[k] = { oldValue, newValue };
          }
          for (const fn of listeners) {
            fn(changes, 'local');
          }
        },
        async remove(key) {
          const oldValue = store.has(key) ? structuredClone(store.get(key)) : undefined;
          store.delete(key);
          for (const fn of listeners) {
            fn({ [key]: { oldValue, newValue: undefined } }, 'local');
          }
        },
      },
      onChanged: {
        addListener(fn) {
          listeners.add(fn);
        },
        removeListener(fn) {
          listeners.delete(fn);
        },
      },
    },
  };

  return { store, listeners };
}

async function main() {
  const [reducer, storage, fallback] = await Promise.all([
    importTsModule('extension/src/shared/reducer.ts'),
    importTsModule('extension/src/shared/storage.ts'),
    importTsModule('extension/src/engine/fallback.ts'),
  ]);

  const wasmPath = path.join(ROOT_DIR, 'extension/src/wasm/draft_sim_wasm_bg.wasm');
  const catalogPath = path.join(ROOT_DIR, 'data/sample-catalog.json');
  const leaguePath = path.join(ROOT_DIR, 'data/leagues/espn-12tm-ppr-1k.json');

  const wasmBytes = fs.readFileSync(wasmPath);
  initSync({ module: wasmBytes });

  const catalogJson = fs.readFileSync(catalogPath, 'utf8');
  const leagueJson = fs.readFileSync(leaguePath, 'utf8');
  const catalog = JSON.parse(catalogJson);
  const league = JSON.parse(leagueJson);

  init_catalog(catalogJson, leagueJson);

  // =========================================================================
  // 1. Catalog Import Verification (JSON + Footballguys Raw Stats & Rankings CSV)
  // =========================================================================
  const importedJsonCat = reducer.parseCatalogImport('sample-catalog.json', catalogJson);
  assert.equal(importedJsonCat.players.length, catalog.players.length);
  assert.equal(importedJsonCat.players[0].id, 0);

  const fbgRawStatsCsv = [
    'Player,Team,Pos,Bye,GP,pyds,ptds,ints,ryds,rtds,rec,recyds,rectds,adp',
    'Josh Allen,BUF,QB,12,17,4300,32,10,550,11,0,0,0,22.4',
    'Bijan Robinson,ATL,RB,12,17,0,0,0,1380,11,62,480,3,3.1',
    'JaMarr Chase,CIN,WR,12,17,0,0,0,20,0,112,1550,13,1.8',
    'Sam LaPorta,DET,TE,5,17,0,0,0,0,0,84,920,9,36.5',
    'Brandon Aubrey,DAL,K,7,17,0,0,0,0,0,0,0,0,135.0',
    'Baltimore Ravens,BAL,DST,14,17,0,0,0,0,0,0,0,0,140.0',
  ].join('\n');
  const importedRawCsv = reducer.parseCatalogImport('fbg-raw-stats.csv', fbgRawStatsCsv);
  assert.equal(importedRawCsv.players.length, 6);
  assert.deepEqual(
    importedRawCsv.players.map((p) => p.pos_id),
    [0, 1, 2, 3, 4, 5]
  );
  assert.ok(importedRawCsv.players[0].raw_stats.pass_yds > 200, 'Expected per-game pass_yds > 200');
  assertFiniteTree(importedRawCsv, 'importedRawCsv');

  const fbgRankingsCsv = [
    'Player,Team,Pos,Points,Games,Bye,ADP',
    'Lamar Jackson,BAL,QB,365.5,17,14,28.0',
    'Saquon Barkley,PHI,RB,312.8,17,5,6.2',
    'CeeDee Lamb,DAL,WR,338.3,17,7,2.4',
    'Trey McBride,ARI,TE,241.4,17,11,34.0',
  ].join('\n');
  const importedRankCsv = reducer.parseCatalogImport('fbg-rankings.csv', fbgRankingsCsv);
  assert.equal(importedRankCsv.players.length, 4);
  assert.equal(importedRankCsv.players[0].id, 0);
  assert.equal(importedRankCsv.players[3].id, 3);
  assertFiniteTree(importedRankCsv, 'importedRankCsv');

  // =========================================================================
  // 2. Full 16-Round Manual Draft Progression + WASM & Fallback 3-Card Checks
  // =========================================================================
  const totalSlots =
    league.roster_slots.qb +
    league.roster_slots.rb +
    league.roster_slots.wr +
    league.roster_slots.te +
    league.roster_slots.flex +
    league.roster_slots.superflex +
    league.roster_slots.k +
    league.roster_slots.dst +
    league.roster_slots.bench;
  assert.equal(totalSlots, 16, 'Expected 16-round league fixture');
  const totalBoardPicks = league.num_teams * totalSlots; // 192
  const expectedManualPicks = totalBoardPicks - league.keepers.length; // 180

  let draftState = reducer.createInitialDraftState('phase3-e2e-draft', league.default_user_slot);
  const simConfig = {
    ...reducer.createDefaultSimConfig(league.num_teams),
    numRollouts: 80,
    seasonDrawsPerRollout: 2,
    rootCandidateLimit: 12,
  };

  const keeperIds = new Set(league.keepers.map((k) => k.player_id).filter((id) => id !== null));
  assert.equal(keeperIds.size, 12, 'Expected 12 resolved keeper IDs');

  // Verify double-draft guard blocks drafting a keeper
  const keeperPlayerId = league.keepers[0].player_id;
  const blockedKeeperState = reducer.markPlayerDrafted(draftState, league, keeperPlayerId, false);
  assert.equal(blockedKeeperState, draftState, 'Drafting a pre-locked keeper must be a no-op');

  // Checkpoint rounds to evaluate both WASM and TS Fallback
  const checkpointPickCounts = new Set([0, 72, 156]); // Round 1, Round ~7, Round ~14
  let round1WasmMs = 0;
  let checkpointsVerified = 0;
  let stateSeq = 1;

  // Build ordered list of non-keeper players by consensus ADP
  const availableQueue = [...catalog.players]
    .filter((p) => !keeperIds.has(p.id))
    .sort((a, b) => a.consensus_adp - b.consensus_adp);

  let qIdx = 0;
  let didMidDraftUndoCheck = false;
  let midDraftSnapshot = null;

  while (true) {
    const open = reducer.getNextOpenPickInfo(league, draftState.picks);
    if (open.isComplete) {
      break;
    }

    // Run WASM + TS Fallback verification at early, mid, and late checkpoints
    if (checkpointPickCounts.has(draftState.picks.length)) {
      const draftedSet = new Set([
        ...keeperIds,
        ...draftState.picks.map((p) => p.playerId).filter((id) => id !== null),
      ]);
      const wasmRes = runWasmEval(draftState, simConfig, 42n, stateSeq++);
      if (draftState.picks.length === 0) {
        round1WasmMs = wasmRes.elapsedMs;
      }
      assertValidEvaluation(wasmRes.output, draftedSet, `WASM@picks=${draftState.picks.length}`);

      const fbOut = fallback.evaluateFallbackVbd(catalog, league, draftState, stateSeq++);
      assertValidEvaluation(fbOut, draftedSet, `Fallback@picks=${draftState.picks.length}`);
      checkpointsVerified++;
    }

    // Pick next available player
    const draftedNow = new Set([
      ...keeperIds,
      ...draftState.picks.map((p) => p.playerId).filter((id) => id !== null),
    ]);
    while (qIdx < availableQueue.length && draftedNow.has(availableQueue[qIdx].id)) {
      qIdx++;
    }
    assert.ok(qIdx < availableQueue.length, 'Ran out of players before draft completion');
    const nextPlayer = availableQueue[qIdx++];
    const isUsersTurn = open.teamSlot === draftState.userSlot;

    const beforeLen = draftState.picks.length;
    draftState = reducer.markPlayerDrafted(draftState, league, nextPlayer.id, isUsersTurn);
    assert.equal(draftState.picks.length, beforeLen + 1, 'markPlayerDrafted should append 1 pick');

    // Verify duplicate pick guard on the player just drafted
    const dupState = reducer.markPlayerDrafted(draftState, league, nextPlayer.id, false);
    assert.equal(dupState, draftState, 'Re-drafting an already drafted player must be a no-op');

    // Mid-draft undo + re-draft verification at pick 40
    if (!didMidDraftUndoCheck && draftState.picks.length === 40) {
      didMidDraftUndoCheck = true;
      midDraftSnapshot = structuredClone(draftState);
      const undone = reducer.undoLastPick(draftState);
      assert.equal(undone.picks.length, 39, 'undoLastPick must remove latest pick');
      const redrafted = reducer.markPlayerDrafted(undone, league, nextPlayer.id, isUsersTurn);
      assert.equal(redrafted.picks.length, 40, 'Re-drafting undone player must succeed');
      assert.equal(
        redrafted.picks[39].playerId,
        nextPlayer.id,
        'Re-drafted pick must restore same player'
      );
      draftState = redrafted;
    }
  }

  assert.equal(
    draftState.picks.length,
    expectedManualPicks,
    `Expected ${expectedManualPicks} manual picks (192 - 12 keepers), got ${draftState.picks.length}`
  );
  assert.equal(checkpointsVerified, 3, 'Expected all 3 early/mid/late checkpoints to run');
  assert.ok(
    round1WasmMs < 2000,
    `REQ-UI-05 latency exceeded: Round 1 WASM eval took ${round1WasmMs.toFixed(1)} ms (>= 2000 ms)`
  );

  // Verify user got 16 total roster players (1 keeper + 15 drafted picks)
  const userDraftedCount = draftState.picks.filter((p) => p.teamSlot === draftState.userSlot).length;
  const userKeeperCount = league.keepers.filter((k) => k.team_slot === draftState.userSlot).length;
  assert.equal(userDraftedCount + userKeeperCount, totalSlots, 'User must have full 16-player roster');

  // =========================================================================
  // 3. Durable MV3 Storage Round-Trip + onChanged + 8 MB Quota Guard
  // =========================================================================
  installMockChromeStorage();
  const observedKeys = [];
  const unsubscribe = storage.subscribeLocalChanges((changes) => {
    observedKeys.push(...Object.keys(changes));
  });

  await storage.saveDraftState(midDraftSnapshot);
  await storage.saveLeagueFormat(league);
  await storage.saveSimConfig(simConfig);
  await storage.saveActiveCatalogId('custom-fbg');
  await storage.saveStoredCatalogs({
    'custom-fbg': {
      id: 'custom-fbg',
      label: 'FBG Raw Stats',
      source: importedRawCsv.source,
      generatedAt: importedRawCsv.generated_at,
      catalog: importedRawCsv,
    },
  });

  unsubscribe();

  assert.ok(observedKeys.includes(storage.STORAGE_KEYS.DRAFT_STATE), 'onChanged missed DRAFT_STATE');
  assert.ok(observedKeys.includes(storage.STORAGE_KEYS.LEAGUE_FORMAT), 'onChanged missed LEAGUE_FORMAT');

  // Simulate reload by reading everything back from storage
  const reloadedDraft = await storage.loadDraftState();
  const reloadedLeague = await storage.loadLeagueFormat();
  const reloadedSimCfg = await storage.loadSimConfig();
  const reloadedCatId = await storage.loadActiveCatalogId();
  const reloadedCats = await storage.loadStoredCatalogs();

  assert.deepEqual(reloadedDraft, midDraftSnapshot, 'Reloaded DraftState mismatch');
  assert.deepEqual(reloadedLeague, league, 'Reloaded LeagueFormat mismatch');
  assert.deepEqual(reloadedSimCfg, simConfig, 'Reloaded SimConfig mismatch');
  assert.equal(reloadedCatId, 'custom-fbg', 'Reloaded activeCatalogId mismatch');
  assert.equal(reloadedCats['custom-fbg'].catalog.players.length, 6, 'Reloaded custom catalog mismatch');

  // Verify 8 MB quota guard rejects oversized payload
  const oversizedPayload = 'x'.repeat(storage.MAX_STORAGE_ITEM_BYTES + 1024);
  await assert.rejects(
    () => storage.writeLocal('dc_v1_oversized_test', oversizedPayload),
    /Storage quota guard blocked write/,
    'Expected 8 MB quota guard to reject oversized write'
  );

  // Verify resetDraft clears picks while preserving draftId and userSlot
  const resetState = reducer.resetDraft(draftState);
  assert.equal(resetState.picks.length, 0, 'resetDraft must clear all picks');
  assert.equal(resetState.draftId, draftState.draftId, 'resetDraft must preserve draftId');
  assert.equal(resetState.userSlot, draftState.userSlot, 'resetDraft must preserve userSlot');

  console.log('========================================================');
  console.log(' Phase 3 Manual Draft, Persistence & 3-Card Verification');
  console.log('========================================================');
  console.log(
    `  OK: 16-round manual draft completed (${draftState.picks.length} manual picks + ${league.keepers.length} keepers = ${totalBoardPicks})`
  );
  console.log(
    `  OK: Undo/re-draft, duplicate-pick guard, and resetDraft verified`
  );
  console.log(
    `  OK: MV3 chrome.storage.local reload round-trip + onChanged + 8 MiB quota guard verified`
  );
  console.log(
    `  OK: JSON (${importedJsonCat.players.length}p), FBG raw CSV (${importedRawCsv.players.length}p), FBG rankings CSV (${importedRankCsv.players.length}p) imports verified`
  );
  console.log(
    `  OK: Strict 3-card descending invariant verified across 3 rounds in WASM + TS Fallback (R1 WASM: ${round1WasmMs.toFixed(1)} ms < 2000 ms)`
  );
}

main().catch((err) => {
  console.error('Phase 3 verification FAILED:', err);
  process.exit(1);
});
