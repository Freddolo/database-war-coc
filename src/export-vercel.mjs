import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { WarDatabase } from './db.mjs';
import { seedDemoDatabase } from './demo-seeder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const OUT_DIR = path.join(ROOT_DIR, 'vercel-dist');

const TEAM_SIZES = [5, 10, 15, 20, 25, 30, 40, 50];
const SHARD_COUNT = 64;

export function getShardId(key) {
  let hash = 2166136261;
  const s = String(key || '');
  for (let i = 0; i < s.length; i += 1) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const idx = (hash >>> 0) % SHARD_COUNT;
  return String(idx).padStart(2, '0');
}

export function exportShardedSite(db, outDir = OUT_DIR, { log = () => {} } = {}) {
  const tmpDir = `${outDir}.tmp`;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmpDir, 'static-data', 'shards'), { recursive: true });

  for (const file of ['index.html', 'styles.css', 'app.js']) {
    fs.copyFileSync(path.join(PUBLIC_DIR, file), path.join(tmpDir, file));
  }

  fs.writeFileSync(
    path.join(tmpDir, 'vercel.json'),
    JSON.stringify(
      {
        $schema: 'https://openapi.vercel.sh/vercel.json',
        framework: null,
        buildCommand: null,
        cleanUrls: true,
        headers: [
          {
            source: '/static-data/(.*)',
            headers: [{ key: 'Cache-Control', value: 'public, max-age=300, s-maxage=3600' }],
          },
        ],
      },
      null,
      2
    ),
    'utf8'
  );

  const writeJson = (relPath, data) => {
    fs.writeFileSync(path.join(tmpDir, 'static-data', relPath), JSON.stringify(data), 'utf8');
  };

  const cutoffIso = db.getRetentionCutoffIso();

  log('[1/5] Esportazione panoramica e classifica completa (tutti i clan con BD + top 20.000)...');
  const overview = db.getOverview();
  const rawAllLeaderboard = db.getLeaderboard({ minWars: 1, limit: 35000 });
  const allLeaderboard = rawAllLeaderboard
    .filter((r) => (r.primary_bd && !r.primary_bd.startsWith('Warlog')) || r.total_wars >= 2)
    .slice(0, 22000);
  const leaderboardMap = new Map(allLeaderboard.map((r) => [r.clan_tag, r]));

  writeJson('overview.json', {
    shardedMode: true,
    generatedAt: new Date().toISOString(),
    overview,
  });
  writeJson('leaderboard-all.json', allLeaderboard);

  for (const sz of TEAM_SIZES) {
    const rows = db.getLeaderboard({ teamSize: sz, minWars: 1, limit: 5000 });
    if (rows.length > 0) {
      writeJson(`leaderboard-${sz}.json`, rows);
    }
  }

  log('[2/5] Esportazione BD Meta Analyzer (tutti i breakdown)...');
  const metaAll = {
    breakdowns: db.getBreakdownMeta({ minSample: 1 }).slice(0, 2500),
    archetypes: db.getLineupArchetypes({}),
  };
  const metaBySize = { all: metaAll };
  for (const sz of TEAM_SIZES) {
    const bdRows = db.getBreakdownMeta({ teamSize: sz, minSample: 1 }).slice(0, 1000);
    const archRows = db.getLineupArchetypes({ teamSize: sz });
    if (bdRows.length > 0 || archRows.length > 0) {
      metaBySize[String(sz)] = { breakdowns: bdRows, archetypes: archRows };
    }
  }
  writeJson('meta.json', metaBySize);

  log('[3/5] Esportazione War Report recenti...');
  const recentWars = db.getRecentWars({ limit: 500 });
  writeJson('wars.json', recentWars);

  log('[4/5] Costruzione shards clan (query bulk)...');
  const clanProfiles = new Map();
  for (const c of db.db.prepare("SELECT tag, name, clan_level, location_name, is_war_log_public FROM clans WHERE last_war_state != 'passive_cap'").all()) {
    clanProfiles.set(c.tag, c);
  }

  const clanBdsMap = new Map();
  const bdAggRows = db.db
    .prepare(`
      SELECT ws.clan_tag, ws.bd_signature, w.team_size, COUNT(*) AS wars,
             SUM(ws.is_strict_win) AS strict_wins,
             SUM(CASE WHEN w.is_perfect_tie = 1 THEN 1 ELSE 0 END) AS perfect_ties
      FROM war_sides ws
      JOIN wars w ON w.war_uid = ws.war_uid
      WHERE ws.bd_signature != '' AND w.war_type = 'regular' AND w.state = 'warEnded' AND w.end_time >= ?
      GROUP BY ws.clan_tag, ws.bd_signature, w.team_size
      ORDER BY wars DESC
    `)
    .all(cutoffIso);

  for (const b of bdAggRows) {
    if (!clanBdsMap.has(b.clan_tag)) clanBdsMap.set(b.clan_tag, []);
    clanBdsMap.get(b.clan_tag).push({
      bd_signature: b.bd_signature,
      team_size: b.team_size,
      wars: b.wars,
      strict_wins: b.strict_wins,
      perfect_ties: b.perfect_ties,
    });
  }

  // Collect recent wars per clan (max 15 per clan) in one chronological scan
  const clanWarsMap = new Map();
  const warPairRows = db.db
    .prepare(`
      SELECT
        w.war_uid, w.team_size, w.state, w.prep_start_time, w.start_time, w.end_time,
        w.is_tie, w.is_perfect_tie,
        s1.clan_tag AS side_a_tag, s1.clan_name AS side_a_name, s1.stars AS side_a_stars,
        s1.destruction AS side_a_dest, s1.raw_result AS side_a_result, s1.bd_signature AS side_a_bd,
        s2.clan_tag AS side_b_tag, s2.clan_name AS side_b_name, s2.stars AS side_b_stars,
        s2.destruction AS side_b_dest, s2.raw_result AS side_b_result, s2.bd_signature AS side_b_bd
      FROM wars w
      JOIN war_sides s1 ON s1.war_uid = w.war_uid
      JOIN war_sides s2 ON s2.war_uid = w.war_uid AND s1.clan_tag < s2.clan_tag
      WHERE w.war_type = 'regular' AND w.end_time >= ?
      ORDER BY w.end_time DESC
    `)
    .all(cutoffIso);

  const warPairById = new Map();
  for (const wp of warPairRows) {
    warPairById.set(wp.war_uid, wp);
    for (const t of [wp.side_a_tag, wp.side_b_tag]) {
      if (!leaderboardMap.has(t)) continue;
      let list = clanWarsMap.get(t);
      if (!list) {
        list = [];
        clanWarsMap.set(t, list);
      }
      if (list.length < 10) {
        list.push(wp);
      }
    }
  }

  const clanShards = Array.from({ length: SHARD_COUNT }, () => ({}));
  for (const row of allLeaderboard) {
    const idx = Number(getShardId(row.clan_tag));
    clanShards[idx][row.clan_tag] = {
      clan: clanProfiles.get(row.clan_tag) || {
        tag: row.clan_tag,
        name: row.clan_name,
        clan_level: row.clan_level,
        location_name: row.location_name,
        is_war_log_public: row.is_war_log_public,
      },
      stats: row,
      breakdowns: clanBdsMap.get(row.clan_tag) || [],
      recent_wars: clanWarsMap.get(row.clan_tag) || [],
    };
  }
  for (let i = 0; i < SHARD_COUNT; i += 1) {
    writeJson(`shards/clans_${String(i).padStart(2, '0')}.json`, clanShards[i]);
  }

  log('[5/5] Costruzione shards dettagli war con BD completo...');
  // Export detailed war records for all wars with BD + recent wars,
  // keeping full player-by-player rosters for the newest 1,500 BD wars to stay well under 75 MB total.
  const targetWarIds = new Set(recentWars.map((w) => w.war_uid));
  const rosterWarIds = new Set(recentWars.map((w) => w.war_uid));
  let bdWarCount = 0;
  for (const wp of warPairRows) {
    if (wp.side_a_bd || wp.side_b_bd) {
      targetWarIds.add(wp.war_uid);
      if (bdWarCount < 1500) {
        rosterWarIds.add(wp.war_uid);
      }
      bdWarCount += 1;
    }
  }

  const membersByWar = new Map();
  const memberRows = db.db
    .prepare(`
      SELECT wm.war_uid, wm.clan_tag, wm.player_tag, wm.player_name, wm.map_position,
             wm.townhall_level, wm.attacks_used, wm.stars_earned, wm.three_stars_scored,
             wm.best_def_stars, wm.best_def_dest
      FROM war_members wm
      JOIN wars w ON w.war_uid = wm.war_uid
      WHERE w.end_time >= ?
      ORDER BY wm.war_uid, wm.clan_tag, wm.map_position ASC
    `)
    .all(cutoffIso);

  for (const m of memberRows) {
    if (!rosterWarIds.has(m.war_uid)) continue;
    let mapByClan = membersByWar.get(m.war_uid);
    if (!mapByClan) {
      mapByClan = new Map();
      membersByWar.set(m.war_uid, mapByClan);
    }
    if (!mapByClan.has(m.clan_tag)) mapByClan.set(m.clan_tag, []);
    mapByClan.get(m.clan_tag).push(m);
  }

  const warShards = Array.from({ length: SHARD_COUNT }, () => ({}));
  for (const warUid of targetWarIds) {
    const wp = warPairById.get(warUid);
    if (!wp) continue;
    const mMap = membersByWar.get(warUid);
    const idx = Number(getShardId(warUid));
    warShards[idx][warUid] = {
      war: {
        war_uid: wp.war_uid,
        team_size: wp.team_size,
        state: wp.state,
        prep_start_time: wp.prep_start_time,
        start_time: wp.start_time,
        end_time: wp.end_time,
      },
      sides: [
        {
          clan_tag: wp.side_a_tag,
          clan_name: wp.side_a_name,
          stars: wp.side_a_stars,
          destruction: wp.side_a_dest,
          bd_signature: wp.side_a_bd,
          members: mMap?.get(wp.side_a_tag) || [],
        },
        {
          clan_tag: wp.side_b_tag,
          clan_name: wp.side_b_name,
          stars: wp.side_b_stars,
          destruction: wp.side_b_dest,
          bd_signature: wp.side_b_bd,
          members: mMap?.get(wp.side_b_tag) || [],
        },
      ],
    };
  }
  for (let i = 0; i < SHARD_COUNT; i += 1) {
    writeJson(`shards/wars_${String(i).padStart(2, '0')}.json`, warShards[i]);
  }

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.renameSync(tmpDir, outDir);

  return {
    outDir,
    clansCount: allLeaderboard.length,
    bdWarsCount: targetWarIds.size,
    shardCount: SHARD_COUNT,
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cfg = loadConfig();
  const db = new WarDatabase(cfg.dbPath, {
    retentionDays: cfg.retentionDays,
    maxSnowballClans: cfg.maxSnowballClans,
  });
  db.pruneExpiredWars();
  const warCount = db.db.prepare('SELECT COUNT(*) AS cnt FROM wars').get().cnt;
  if (warCount === 0 && !cfg.apiKeys.length && cfg.autoDemoWhenNoKeys) {
    seedDemoDatabase(db, { force: false });
  }
  const result = exportShardedSite(db, OUT_DIR, { log: (m) => console.log(m) });
  console.log(`\n=== Export Vercel Sharded completato ===`);
  console.log(`Cartella pronta : ${result.outDir}`);
  console.log(`Clan esportati  : ${result.clansCount} (TUTTI quelli attivi in classifica)`);
  console.log(`War dettagliate : ${result.bdWarsCount} (distribuite in ${result.shardCount} shards)\n`);
  db.close();
}
