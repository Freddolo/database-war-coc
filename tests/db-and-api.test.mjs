import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { loadConfig } from '../src/config.mjs';
import { WarDatabase } from '../src/db.mjs';
import { seedDemoDatabase } from '../src/demo-seeder.mjs';
import { exportStaticSite } from '../src/export-netlify.mjs';
import { exportShardedSite, getShardId } from '../src/export-vercel.mjs';
import { createAppServer } from '../src/web-server.mjs';

test('WarDatabase ingests regular wars, excludes friendly wars from leaderboard, and counts 100% ties as losses', () => {
  const db = new WarDatabase(':memory:');

  // 1. Regular win for #CLANA vs #CLANB
  db.upsertWarFromPayload({
    state: 'warEnded',
    teamSize: 10,
    attacksPerMember: 2,
    battleModifier: 'NONE',
    preparationStartTime: '20261210T100000.000Z',
    startTime: '20261211T090000.000Z',
    endTime: '20261212T090000.000Z',
    clan: {
      tag: '#CLANA',
      name: 'Alpha',
      clanLevel: 20,
      stars: 30,
      destructionPercentage: 100,
      members: Array.from({ length: 10 }, (_, idx) => ({
        tag: `#PA${idx}`,
        name: `A${idx}`,
        mapPosition: idx + 1,
        townhallLevel: idx < 5 ? 17 : 16,
        attacks: [{ stars: 3, destructionPercentage: 100 }],
        bestOpponentAttack: { stars: 2, destructionPercentage: 85 },
      })),
    },
    opponent: {
      tag: '#CLANB',
      name: 'Beta',
      clanLevel: 18,
      stars: 28,
      destructionPercentage: 95,
      members: Array.from({ length: 10 }, (_, idx) => ({
        tag: `#PB${idx}`,
        name: `B${idx}`,
        mapPosition: idx + 1,
        townhallLevel: 17,
        attacks: [{ stars: 2, destructionPercentage: 85 }],
        bestOpponentAttack: { stars: 3, destructionPercentage: 100 },
      })),
    },
  });

  // 2. Regular 100%-100% tie for #CLANA vs #CLANC (must count as strict loss!)
  db.upsertWarFromPayload({
    state: 'warEnded',
    teamSize: 10,
    attacksPerMember: 2,
    battleModifier: 'NONE',
    preparationStartTime: '20261212T100000.000Z',
    startTime: '20261213T090000.000Z',
    endTime: '20261214T090000.000Z',
    clan: {
      tag: '#CLANA',
      name: 'Alpha',
      clanLevel: 20,
      stars: 30,
      destructionPercentage: 100,
      members: Array.from({ length: 10 }, (_, idx) => ({
        tag: `#PA${idx}`,
        name: `A${idx}`,
        mapPosition: idx + 1,
        townhallLevel: idx < 5 ? 17 : 16,
        attacks: [{ stars: 3, destructionPercentage: 100 }],
        bestOpponentAttack: { stars: 3, destructionPercentage: 100 },
      })),
    },
    opponent: {
      tag: '#CLANC',
      name: 'Gamma',
      clanLevel: 21,
      stars: 30,
      destructionPercentage: 100,
      members: Array.from({ length: 10 }, (_, idx) => ({
        tag: `#PC${idx}`,
        name: `C${idx}`,
        mapPosition: idx + 1,
        townhallLevel: 17,
        attacks: [{ stars: 3, destructionPercentage: 100 }],
        bestOpponentAttack: { stars: 3, destructionPercentage: 100 },
      })),
    },
  });

  // 3. Friendly war (1h prep) — must be excluded from regular leaderboard!
  db.upsertWarFromPayload({
    state: 'warEnded',
    teamSize: 10,
    attacksPerMember: 2,
    battleModifier: 'NONE',
    preparationStartTime: '20261214T100000.000Z',
    startTime: '20261214T110000.000Z',
    endTime: '20261214T120000.000Z',
    clan: { tag: '#CLANA', name: 'Alpha', stars: 30, destructionPercentage: 100, members: [] },
    opponent: { tag: '#CLAND', name: 'Delta', stars: 20, destructionPercentage: 70, members: [] },
  });

  const lb = db.getLeaderboard({ minWars: 1 });
  const alpha = lb.find((r) => r.clan_tag === '#CLANA');
  const gamma = lb.find((r) => r.clan_tag === '#CLANC');

  assert.equal(alpha.total_wars, 2);
  assert.equal(alpha.strict_wins, 1);
  assert.equal(alpha.perfect_ties, 1);
  assert.equal(alpha.strict_win_rate_pct, 50);
  assert.equal(alpha.primary_bd, 'TH17:5 | TH16:5');

  assert.equal(gamma.total_wars, 1);
  assert.equal(gamma.strict_wins, 0);
  assert.equal(gamma.perfect_ties, 1);
  assert.equal(gamma.strict_win_rate_pct, 0);

  // Breakdown analyzer checks
  const meta = db.getBreakdownMeta({ teamSize: 10, minSample: 1 });
  const alphaBd = meta.find((m) => m.bd_signature === 'TH17:5 | TH16:5');
  assert.equal(alphaBd.sample_wars, 2);
  assert.equal(alphaBd.strict_wins, 1);
  assert.equal(alphaBd.perfect_ties, 1);

  db.close();
});

test('HTTP server serves overview, leaderboard, breakdowns, CSV export, and clan tracking', async () => {
  const db = new WarDatabase(':memory:');
  seedDemoDatabase(db, { force: true });
  const config = { ...loadConfig(), apiKeys: [] };
  const server = createAppServer({ db, crawler: null, config });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const overviewRes = await fetch(`${base}/api/overview`);
    assert.equal(overviewRes.status, 200);
    const overview = await overviewRes.json();
    assert.ok(overview.total_clans >= 12);
    assert.ok(overview.regular_ended_wars > 0);
    assert.equal(overview.is_demo_mode, true);

    const lbRes = await fetch(`${base}/api/leaderboard?minWars=3`);
    assert.equal(lbRes.status, 200);
    const lb = await lbRes.json();
    assert.ok(lb.items.length > 0);
    assert.ok(lb.items[0].wilson_score >= lb.items[lb.items.length - 1].wilson_score);

    const metaRes = await fetch(`${base}/api/meta/breakdowns?minSample=1`);
    assert.equal(metaRes.status, 200);
    const meta = await metaRes.json();
    assert.ok(meta.breakdowns.length > 0);
    assert.ok(meta.archetypes.length > 0);

    const csvRes = await fetch(`${base}/api/export/leaderboard.csv`);
    assert.equal(csvRes.status, 200);
    const csvText = await csvRes.text();
    assert.ok(csvText.startsWith('Rank,ClanTag,ClanName'));

    const trackRes = await fetch(`${base}/api/clans/track`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag: '2pp0test9' }),
    });
    assert.equal(trackRes.status, 200);
    const trackJson = await trackRes.json();
    assert.equal(trackJson.tag, '#2PP0TEST9');
    assert.equal(trackJson.newlyAdded, true);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    db.close();
  }
});

test('exportStaticSite generates a self-contained Netlify bundle', () => {
  const db = new WarDatabase(':memory:');
  seedDemoDatabase(db, { force: true });
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-netlify-'));
  try {
    const res = exportStaticSite(db, tmpOut);
    assert.ok(fs.existsSync(path.join(tmpOut, 'index.html')));
    assert.ok(fs.existsSync(path.join(tmpOut, 'static-data', 'bundle.json')));
    assert.ok(res.clansCount >= 10);
    assert.ok(res.warsCount > 0);
    const bundle = JSON.parse(fs.readFileSync(path.join(tmpOut, 'static-data', 'bundle.json'), 'utf8'));
    assert.equal(bundle.staticMode, true);
    assert.ok(bundle.leaderboardBySize.all.length >= 10);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
    db.close();
  }
});

test('WarDatabase enforces 180-day (6-month) rolling retention on ingestion, stats, and pruning', () => {
  const db = new WarDatabase(':memory:', { retentionDays: 180 });
  const now = Date.now();
  const recentEnd = new Date(now - 20 * 24 * 3600 * 1000);
  const recentStart = new Date(recentEnd.getTime() - 24 * 3600 * 1000);
  const recentPrep = new Date(recentStart.getTime() - 23 * 3600 * 1000);

  const oldEnd = new Date(now - 210 * 24 * 3600 * 1000);
  const oldStart = new Date(oldEnd.getTime() - 24 * 3600 * 1000);
  const oldPrep = new Date(oldStart.getTime() - 23 * 3600 * 1000);

  // Recent war (20 days ago) -> kept
  const resRecent = db.upsertWarFromPayload({
    state: 'warEnded',
    teamSize: 10,
    attacksPerMember: 2,
    battleModifier: 'NONE',
    preparationStartTime: recentPrep.toISOString(),
    startTime: recentStart.toISOString(),
    endTime: recentEnd.toISOString(),
    clan: { tag: '#RECENT1', name: 'Recent Clan', stars: 30, destructionPercentage: 100, members: [] },
    opponent: { tag: '#OPP1', name: 'Opp 1', stars: 25, destructionPercentage: 90, members: [] },
  });
  assert.equal(resRecent.skippedExpired, undefined);

  // Old war (210 days ago) -> skipped at ingestion
  const resOld = db.upsertWarFromPayload({
    state: 'warEnded',
    teamSize: 10,
    attacksPerMember: 2,
    battleModifier: 'NONE',
    preparationStartTime: oldPrep.toISOString(),
    startTime: oldStart.toISOString(),
    endTime: oldEnd.toISOString(),
    clan: { tag: '#OLD1', name: 'Old Clan', stars: 30, destructionPercentage: 100, members: [] },
    opponent: { tag: '#OPP2', name: 'Opp 2', stars: 20, destructionPercentage: 80, members: [] },
  });
  assert.equal(resOld.skippedExpired, true);

  // Old warlog entries (210 days ago) -> skipped; recent warlog entry -> imported
  db.enqueueClan('#LOGCLAN', { name: 'Log Clan' });
  db.reconcileWarlogEntries('#LOGCLAN', [
    {
      teamSize: 10,
      attacksPerMember: 2,
      battleModifier: 'NONE',
      endTime: oldEnd.toISOString(),
      clan: { tag: '#LOGCLAN', name: 'Log Clan', stars: 30, destructionPercentage: 100 },
      opponent: { tag: '#OLDOPP', name: 'Old Opp', stars: 20, destructionPercentage: 70 },
    },
    {
      teamSize: 10,
      attacksPerMember: 2,
      battleModifier: 'NONE',
      endTime: recentEnd.toISOString(),
      clan: { tag: '#LOGCLAN', name: 'Log Clan', stars: 30, destructionPercentage: 100 },
      opponent: { tag: '#NEWOPP', name: 'New Opp', stars: 26, destructionPercentage: 92 },
    },
  ]);

  const lb = db.getLeaderboard({ minWars: 1 });
  assert.ok(lb.some((r) => r.clan_tag === '#RECENT1'));
  assert.ok(lb.some((r) => r.clan_tag === '#LOGCLAN'));
  assert.ok(!lb.some((r) => r.clan_tag === '#OLD1'));
  assert.ok(!lb.some((r) => r.clan_tag === '#OLDOPP'));

  // Insert an artificially aged war and verify pruneExpiredWars removes it
  db.db
    .prepare(`
      INSERT INTO wars (war_uid, team_size, prep_start_time, start_time, end_time, war_type, state)
      VALUES ('aged_war', 10, ?, ?, ?, 'regular', 'warEnded')
    `)
    .run(oldPrep.toISOString(), oldStart.toISOString(), oldEnd.toISOString());

  const pruned = db.pruneExpiredWars();
  assert.equal(pruned, 1);

  db.close();
});

test('getLeaderboardResult supports exact TH BD search (th17:6) and returns aggregate summary', () => {
  const db = new WarDatabase(':memory:');
  seedDemoDatabase(db, { force: true });

  const res = db.getLeaderboardResult({ minWars: 3, search: 'th17:6' });
  assert.equal(res.totalMatching, 1);
  assert.equal(res.items[0].clan_name, 'Apex Defense IT');
  assert.equal(res.summary.matching_clans, 1);
  assert.ok(res.summary.avg_strict_win_rate_pct > 0);

  // Ensure th17:1 does not falsely match th17:15 or th17:10
  const resExactOne = db.getLeaderboardResult({ minWars: 1, search: 'th17:1' });
  assert.equal(resExactOne.totalMatching, 0);

  db.close();
});

test('WarDatabase enforces maxSnowballClans cap while allowing manual forceImmediate tracking', () => {
  const db = new WarDatabase(':memory:', { maxSnowballClans: 2 });

  assert.equal(db.enqueueClan('#CAP1', { name: 'One' }), true);
  assert.equal(db.enqueueClan('#CAP2', { name: 'Two' }), true);
  assert.equal(db.isSnowballCapReached(), true);

  // Automated discovery past cap is passive and does not enter getDueClans
  assert.equal(db.enqueueClan('#CAP3', { name: 'Three' }), false);
  assert.equal(db.getTrackedClanCount(), 2);
  const dueTags = db.getDueClans(10).map((c) => c.tag);
  assert.deepEqual(dueTags.sort(), ['#CAP1', '#CAP2']);

  // Manual tracking still promotes/adds above cap
  db.enqueueClan('#CAP3', { forceImmediate: true, discoveredFrom: 'manual_user' });
  assert.equal(db.getTrackedClanCount(), 3);
  assert.ok(db.getDueClans(10).some((c) => c.tag === '#CAP3'));

  db.close();
});

test('exportShardedSite generates sharded GitHub/Vercel export with full clan & war shard lookup', () => {
  const db = new WarDatabase(':memory:');
  seedDemoDatabase(db, { force: true });
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'coc-vercel-'));
  try {
    const res = exportShardedSite(db, tmpOut);
    assert.ok(res.clansCount >= 10);
    assert.ok(fs.existsSync(path.join(tmpOut, 'static-data', 'overview.json')));
    assert.ok(fs.existsSync(path.join(tmpOut, 'static-data', 'leaderboard-all.json')));
    assert.ok(fs.existsSync(path.join(tmpOut, 'static-data', 'meta.json')));

    const lb = JSON.parse(fs.readFileSync(path.join(tmpOut, 'static-data', 'leaderboard-all.json'), 'utf8'));
    const firstTag = lb[0].clan_tag;
    const shardFile = path.join(tmpOut, 'static-data', 'shards', `clans_${getShardId(firstTag)}.json`);
    assert.ok(fs.existsSync(shardFile));
    const shardData = JSON.parse(fs.readFileSync(shardFile, 'utf8'));
    assert.ok(shardData[firstTag]);
    assert.equal(shardData[firstTag].stats.clan_tag, firstTag);
  } finally {
    fs.rmSync(tmpOut, { recursive: true, force: true });
    db.close();
  }
});
