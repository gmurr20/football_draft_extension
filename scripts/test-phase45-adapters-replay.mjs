#!/usr/bin/env node
/**
 * Phases 4 & 5 + Historical Draft Replay Playground Verification:
 * 1. Phase 4 Sleeper fixture: league auto-import, 3-tier matching, idempotent pick dedup,
 *    trimmed player dictionary (< 1 MB), and mock SleeperDraftPoller lifecycle.
 * 2. Phase 5 ESPN fixture: 12-team PPR & 10-team Superflex mSettings auto-import,
 *    DOM picks + hostBoardOrder mapping, WS frame parsing, and static security audit
 *    (zero espn_s2/SWID/document.cookie, zero .click()/dispatchEvent on host controls,
 *    zero CSS selectors outside espn/selectors.ts).
 * 3. Historical Draft Replay Playground: ESPN rankings -> hostBoardOrder, Side-by-Side
 *    Audit + actual user pick lookup, and Counterfactual auto-substitution on sniped pick.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import esbuild from '../extension/node_modules/esbuild/lib/main.js';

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

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/.*$/gm, '$1');
}

async function runPhase4SleeperTests(catalog, reducer) {
  const sleeperNorm = await importTsModule('extension/src/adapters/sleeper/normalize.ts');
  const sleeperPollerMod = await importTsModule('extension/src/adapters/sleeper/poller.ts');

  const fixturePath = path.join(ROOT_DIR, 'extension/tests/adapters/sleeper-fixture.json');
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

  // 1. Draft ID parsing
  assert.equal(
    sleeperNorm.parseSleeperDraftId('112233445566778899'),
    '112233445566778899',
    'Raw Sleeper draft ID should parse cleanly'
  );
  assert.equal(
    sleeperNorm.parseSleeperDraftId('https://sleeper.com/draft/nfl/112233445566778899?ref=1'),
    '112233445566778899',
    'Full Sleeper draft URL should parse cleanly'
  );
  assert.equal(sleeperNorm.parseSleeperDraftId('not-a-draft-id'), null);

  // 2. League format auto-import
  const league = sleeperNorm.normalizeSleeperLeagueFormat(fixture.draftMeta, fixture.leagueMeta);
  assert.equal(league.platform, 'sleeper');
  assert.equal(league.num_teams, 12);
  assert.equal(league.scoring.rec_pts, 1.0);
  assert.equal(league.scoring.rec_te_bonus, 0.5);
  assert.equal(league.roster_slots.qb, 1);
  assert.equal(league.roster_slots.rb, 2);
  assert.equal(league.roster_slots.wr, 2);
  assert.equal(league.roster_slots.te, 1);
  assert.equal(league.roster_slots.flex, 1);
  assert.equal(league.roster_slots.bench, 7);

  // 3. Trimmed players dictionary (< 1 MB ceiling)
  const trimmed = sleeperNorm.trimSleeperPlayersDictionary(fixture.playersDict);
  const trimmedBytes = Buffer.byteLength(JSON.stringify(trimmed), 'utf8');
  assert.ok(trimmedBytes < 1024 * 1024, `Trimmed Sleeper dict must be < 1 MB, got ${trimmedBytes}`);
  assert.ok(Object.keys(trimmed).length > 0, 'Trimmed Sleeper dict must retain fantasy players');
  for (const rec of Object.values(trimmed)) {
    assert.ok(
      ['QB', 'RB', 'WR', 'TE', 'K', 'DEF', 'DST'].includes(rec.pos),
      `Unexpected non-fantasy position retained: ${rec.pos}`
    );
  }

  // 4. 3-tier pick normalization & idempotent deduplication
  const norm = sleeperNorm.normalizeSleeperPicks(
    fixture.draftMeta.draft_id,
    fixture.picks,
    catalog,
    trimmed,
    league.num_teams
  );
  assert.equal(norm.events.length, fixture.picks.length, 'Every Sleeper pick should emit a canonical event');
  assert.ok(
    norm.events.filter((e) => e.catalogPlayerId !== null).length >= fixture.picks.length - 1,
    'At least all catalog-present Sleeper picks should resolve'
  );
  assert.ok(norm.unmatched.length >= 1, 'Unmatched fixture pick should emit UnmatchedPickNotice');

  let state = reducer.createInitialDraftState(`sleeper-${fixture.draftMeta.draft_id}`, 4);
  for (const ev of norm.events) {
    if (ev.catalogPlayerId !== null) {
      state = reducer.applyPickIdempotent(state, {
        pickNo: ev.pickNo,
        round: ev.round,
        teamSlot: ev.teamSlot,
        playerId: ev.catalogPlayerId,
        isKeeper: ev.isKeeper,
      });
    }
  }
  const countAfterFirstPass = state.picks.length;
  // Re-apply identical events -> strictly idempotent
  for (const ev of norm.events) {
    if (ev.catalogPlayerId !== null) {
      state = reducer.applyPickIdempotent(state, {
        pickNo: ev.pickNo,
        round: ev.round,
        teamSlot: ev.teamSlot,
        playerId: ev.catalogPlayerId,
        isKeeper: ev.isKeeper,
      });
    }
  }
  assert.equal(state.picks.length, countAfterFirstPass, 'Sleeper pick application must be idempotent');

  // 5. Mock SleeperDraftPoller sync check
  let importedLeague = null;
  let receivedEvents = [];
  const mockFetch = async (url) => {
    const u = String(url);
    let body = {};
    if (u.endsWith('/picks')) body = fixture.picks;
    else if (u.includes('/draft/')) body = fixture.draftMeta;
    else if (u.includes('/league/')) body = fixture.leagueMeta;
    else if (u.includes('/players/nfl')) body = fixture.playersDict;
    return {
      ok: true,
      status: 200,
      headers: { get: () => null },
      json: async () => body,
    };
  };

  const poller = new sleeperPollerMod.SleeperDraftPoller({
    fetchImpl: mockFetch,
    livePollMs: 1750,
  });
  const t0 = Date.now();
  await poller.connect(fixture.draftMeta.draft_id, catalog, {
    onLeagueFormat: (lf) => {
      importedLeague = lf;
    },
    onPicks: (events) => {
      receivedEvents = events;
    },
  });
  const elapsedMs = Date.now() - t0;
  poller.stop();

  assert.ok(importedLeague !== null, 'SleeperDraftPoller should auto-import LeagueFormat');
  assert.equal(receivedEvents.length, fixture.picks.length);
  assert.ok(elapsedMs < 3000, `Sleeper initial sync exceeded 3 s: ${elapsedMs} ms`);
  assert.equal(poller.isRunning(), false, 'SleeperDraftPoller.stop() must halt polling');

  console.log(
    `  OK [Phase 4 Sleeper]: league auto-imported (${league.num_teams}tm PPR+TEP), ` +
      `${countAfterFirstPass} picks idempotently matched (${norm.unmatched.length} unmatched toast), ` +
      `trimmed dict=${(trimmedBytes / 1024).toFixed(1)} KiB (< 1 MB), poller synced in ${elapsedMs} ms`
  );
}

async function runPhase5EspnTests(catalog, reducer) {
  const espnNorm = await importTsModule('extension/src/adapters/espn/normalize.ts');

  const fixturePath = path.join(ROOT_DIR, 'extension/tests/adapters/espn-replay-fixture.json');
  const fixture = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));

  // 1. 12-team PPR mSettings auto-import
  const pprLeague = espnNorm.normalizeEspnMSettings(fixture.mSettings);
  assert.equal(pprLeague.platform, 'espn');
  assert.equal(pprLeague.num_teams, 12);
  assert.equal(pprLeague.scoring.rec_pts, 1.0);
  assert.equal(pprLeague.scoring.pass_td_pts, 4.0);
  assert.equal(pprLeague.roster_slots.qb, 1);
  assert.equal(pprLeague.roster_slots.rb, 2);
  assert.equal(pprLeague.roster_slots.wr, 2);
  assert.equal(pprLeague.roster_slots.te, 1);
  assert.equal(pprLeague.roster_slots.flex, 1);
  assert.equal(pprLeague.roster_slots.superflex, 0);

  // 2. 10-team Superflex Half-PPR + 3RR mSettings auto-import
  const sfLeague = espnNorm.normalizeEspnMSettings(fixture.mSettingsSuperflex);
  assert.equal(sfLeague.platform, 'espn');
  assert.equal(sfLeague.num_teams, 10);
  assert.equal(sfLeague.third_round_reversal, true);
  assert.equal(sfLeague.scoring.rec_pts, 0.5);
  assert.equal(sfLeague.scoring.pass_td_pts, 6.0);
  assert.equal(sfLeague.roster_slots.superflex, 1);
  assert.equal(sfLeague.roster_slots.wr, 3);
  assert.equal(sfLeague.roster_slots.k, 0);
  assert.equal(sfLeague.roster_slots.dst, 0);

  // 3. DOM picks normalization + idempotent dedup
  const domRes = espnNorm.normalizeEspnDomPicks(
    fixture.draftId,
    fixture.domPicks,
    catalog,
    pprLeague.num_teams
  );
  assert.equal(domRes.events.length, 12);
  assert.equal(domRes.events.filter((e) => e.catalogPlayerId !== null).length, 11);
  assert.equal(domRes.unmatched.length, 1);
  assert.equal(domRes.unmatched[0].rawPlayerName, 'Unlisted Practice Squad Rookie');

  let state = reducer.createInitialDraftState(fixture.draftId, 4);
  for (const ev of domRes.events) {
    if (ev.catalogPlayerId !== null) {
      state = reducer.applyPickIdempotent(state, {
        pickNo: ev.pickNo,
        round: ev.round,
        teamSlot: ev.teamSlot,
        playerId: ev.catalogPlayerId,
        isKeeper: ev.isKeeper,
      });
    }
  }
  assert.equal(state.picks.length, 11);
  // Re-apply -> strictly idempotent
  for (const ev of domRes.events) {
    if (ev.catalogPlayerId !== null) {
      state = reducer.applyPickIdempotent(state, {
        pickNo: ev.pickNo,
        round: ev.round,
        teamSlot: ev.teamSlot,
        playerId: ev.catalogPlayerId,
        isKeeper: ev.isKeeper,
      });
    }
  }
  assert.equal(state.picks.length, 11, 'ESPN DOM pick application must be idempotent');

  // 4. hostBoardOrder mapping
  const hostOrder = espnNorm.mapHostBoardOrder(fixture.queueRows, catalog);
  assert.equal(hostOrder.length, 12, 'All 12 ESPN queue rows should map cleanly to catalog IDs');
  assert.equal(new Set(hostOrder).size, 12, 'hostBoardOrder must be deduplicated');

  // 5. Passive WS frame parser
  const parsedFrames = fixture.wsFrames.map((f) => espnNorm.parseEspnWsPickFrame(f));
  assert.deepEqual(parsedFrames[0], { pickNo: 1, playerId: '3900000', teamSlot: 0 });
  assert.deepEqual(parsedFrames[1], { pickNo: 2, playerId: '3900017', teamSlot: 1 });
  assert.deepEqual(parsedFrames[2], { pickNo: 3, playerId: '3900034', teamSlot: 2 });
  assert.equal(parsedFrames[3], null, 'HEARTBEAT frame must be ignored');
  assert.equal(parsedFrames[4], null, 'CHAT frame must be ignored');

  // 6. Static security & architectural audit for ESPN & Sleeper adapters
  const adapterFiles = [
    'extension/src/adapters/types.ts',
    'extension/src/adapters/sleeper/normalize.ts',
    'extension/src/adapters/sleeper/poller.ts',
    'extension/src/adapters/espn/selectors.ts',
    'extension/src/adapters/espn/normalize.ts',
    'extension/src/adapters/espn/content-isolated.ts',
    'extension/src/adapters/espn/content-main.ts',
  ];

  for (const rel of adapterFiles) {
    const code = stripComments(fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8'));
    assert.ok(!/\bespn_s2\b/i.test(code), `Forbidden espn_s2 reference in ${rel}`);
    assert.ok(!/\bSWID\b/.test(code), `Forbidden SWID reference in ${rel}`);
    assert.ok(!/document\.cookie/.test(code), `Forbidden document.cookie access in ${rel}`);
    assert.ok(!/\.click\s*\(/.test(code), `Forbidden .click() mutation in ${rel}`);
    assert.ok(!/dispatchEvent\s*\(/.test(code), `Forbidden dispatchEvent() mutation in ${rel}`);
    assert.ok(
      !/chrome\.storage\.sync/.test(code),
      `Forbidden chrome.storage.sync usage in ${rel}`
    );
    if (!rel.endsWith('content-main.ts')) {
      assert.ok(!/new\s+WebSocket\s*\(/.test(code), `Forbidden external WebSocket in ${rel}`);
    }
  }

  // Single-file selector rule: zero CSS selector calls outside espn/selectors.ts
  for (const rel of [
    'extension/src/adapters/espn/content-isolated.ts',
    'extension/src/adapters/espn/normalize.ts',
  ]) {
    const code = stripComments(fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8'));
    assert.ok(
      !/querySelector(?:All)?\s*\(/.test(code),
      `Forbidden direct querySelector outside selectors.ts in ${rel}`
    );
    assert.ok(
      !/\.closest\s*\(/.test(code),
      `Forbidden direct .closest() outside selectors.ts in ${rel}`
    );
  }

  // Feature flag default check in content-main.ts
  const mainCode = stripComments(
    fs.readFileSync(path.join(ROOT_DIR, 'extension/src/adapters/espn/content-main.ts'), 'utf8')
  );
  assert.ok(
    /ESPN_MAIN_WS_FLAG_DEFAULT\s*=\s*false/.test(mainCode),
    'content-main.ts passive WS observer must be disabled by default'
  );

  console.log(
    `  OK [Phase 5 ESPN]: 12tm PPR & 10tm Superflex mSettings imported, 11/12 DOM picks + 12 queue rows mapped, ` +
      `3/5 allowlisted WS frames parsed, static security & single-file selector audit clean`
  );
}

async function runReplayPlaygroundTests(catalog, reducer) {
  const replay = await importTsModule('extension/src/shared/replay.ts');
  const league = reducer.LEAGUE_PRESETS[0]; // 12-team PPR, default_user_slot = 4 (pick #5)

  // 1. ESPN preseason rankings -> hostBoardOrder
  const espnRankingsText = [
    '1. Ja\'Marr Chase, CIN WR',
    '2. Bijan Robinson, ATL RB',
    '3. Saquon Barkley, PHI RB',
    '4. Justin Jefferson, MIN WR',
    '5. Jahmyr Gibbs, DET RB',
    '6. CeeDee Lamb, DAL WR',
    '7. Puka Nacua, LAR WR',
    '8. Christian McCaffrey, SF RB',
    '9. Amon-Ra St. Brown, DET WR',
    '10. Malik Nabers, NYG WR',
  ].join('\n');

  const hostOrder = replay.parseEspnHostRankings(espnRankingsText, catalog);
  assert.equal(
    hostOrder.length,
    catalog.players.length,
    'parseEspnHostRankings should include ranked prefix + full ADP tail'
  );
  const topNames = hostOrder.slice(0, 6).map((id) => catalog.players[id].name);
  assert.deepEqual(topNames, [
    "Ja'Marr Chase",
    'Bijan Robinson',
    'Saquon Barkley',
    'Justin Jefferson',
    'Jahmyr Gibbs',
    'CeeDee Lamb',
  ]);

  // 2. Parse pasted ESPN draft recap
  const recapText = [
    'Round 1',
    "1\tJa'Marr Chase, CIN WR\tTeam 1",
    '2\tBijan Robinson, ATL RB\tTeam 2',
    '3\tSaquon Barkley, PHI RB\tTeam 3',
    '4\tJustin Jefferson, MIN WR\tTeam 4',
    '5\tJahmyr Gibbs, DET RB\tMy Team',
    '6\tCeeDee Lamb, DAL WR\tTeam 6',
    '7\tPuka Nacua, LA WR\tTeam 7',
    '8\tChristian McCaffrey, SF RB\tTeam 8',
  ].join('\n');

  const entries = replay.parseDraftRecap(recapText, catalog, league.num_teams);
  assert.equal(entries.length, 8, 'Recap should parse all 8 picks');
  assert.equal(entries[4].teamSlot, 4, 'Pick #5 should belong to userSlot 4');
  assert.equal(entries[4].playerName, 'Jahmyr Gibbs');

  // 3. Side-by-Side Audit mode
  let auditSession = replay.createReplaySession(entries, '2025 ESPN Audit', 'audit');
  let auditState = reducer.setHostBoardOrder(
    reducer.createInitialDraftState('replay-audit', 4),
    hostOrder
  );

  const jumpAudit = replay.jumpReplayToUserTurn(auditSession, auditState, league, catalog);
  assert.equal(jumpAudit.reachedUserTurn, true);
  assert.equal(jumpAudit.appliedCount, 4, 'Jump to user slot 4 should apply picks 1..4');
  auditSession = jumpAudit.session;
  auditState = jumpAudit.draftState;

  const actualPick = replay.getActualUserPickAtCurrentTurn(auditSession, auditState);
  assert.ok(actualPick !== null, 'Actual user pick must be surfaced on user turn');
  assert.equal(actualPick.pickNo, 5);
  assert.equal(actualPick.playerName, 'Jahmyr Gibbs');

  const auditStep = replay.stepReplayOnePick(auditSession, auditState, league, catalog);
  assert.equal(auditStep.appliedPick?.playerName, 'Jahmyr Gibbs');
  assert.equal(auditStep.draftState.picks.length, 5);

  // 4. Counterfactual mode: user snipes CeeDee Lamb (historical pick #6) at pick #5!
  let cfSession = replay.createReplaySession(entries, '2025 Counterfactual', 'counterfactual');
  let cfState = reducer.setHostBoardOrder(
    reducer.createInitialDraftState('replay-cf', 4),
    hostOrder
  );

  const cfJump = replay.jumpReplayToUserTurn(cfSession, cfState, league, catalog);
  cfSession = cfJump.session;
  cfState = cfJump.draftState;
  assert.equal(cfState.picks.length, 4);

  const ceedee = catalog.players.find((p) => p.name === 'CeeDee Lamb');
  assert.ok(ceedee, 'CeeDee Lamb must exist in catalog');

  // User takes Copilot recommendation (CeeDee Lamb) at pick #5
  cfState = reducer.markPlayerDrafted(cfState, league, ceedee.id, true);
  assert.equal(cfState.picks.length, 5);
  assert.equal(cfState.picks[4].playerId, ceedee.id);

  // Step pick #6 (Team 6 originally drafted CeeDee Lamb -> must auto-substitute Jahmyr Gibbs from hostBoardOrder!)
  const cfStep6 = replay.stepReplayOnePick(cfSession, cfState, league, catalog);
  cfSession = cfStep6.session;
  cfState = cfStep6.draftState;

  assert.equal(cfSession.substitutions.length, 1, 'Counterfactual snipe must record 1 substitution');
  assert.equal(cfSession.substitutions[0].pickNo, 6);
  assert.equal(cfSession.substitutions[0].originalName, 'CeeDee Lamb');
  assert.equal(
    cfSession.substitutions[0].substitutedName,
    'Jahmyr Gibbs',
    'Opponent should auto-substitute highest-ranked available player from hostBoardOrder (Jahmyr Gibbs)'
  );
  assert.equal(cfState.picks.length, 6);

  console.log(
    `  OK [Replay Playground]: ESPN host rankings (${hostOrder.length} IDs), ` +
      `Side-by-Side Audit (actual #5 = ${actualPick.playerName}), ` +
      `Counterfactual snipe auto-substituted #6 CeeDee Lamb -> ${cfSession.substitutions[0].substitutedName}`
  );
}

async function main() {
  const catalog = JSON.parse(
    fs.readFileSync(path.join(ROOT_DIR, 'data/sample-catalog.json'), 'utf8')
  );
  const reducer = await importTsModule('extension/src/shared/reducer.ts');

  await runPhase4SleeperTests(catalog, reducer);
  await runPhase5EspnTests(catalog, reducer);
  await runReplayPlaygroundTests(catalog, reducer);
}

main().catch((err) => {
  console.error('FAIL: Phase 4-5 & Replay verification failed:', err);
  process.exit(1);
});
