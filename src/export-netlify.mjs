import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { WarDatabase } from './db.mjs';
import { seedDemoDatabase } from './demo-seeder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const PUBLIC_DIR = path.join(ROOT_DIR, 'public');
const OUT_DIR = path.join(ROOT_DIR, 'netlify-dist');

const TEAM_SIZES = [5, 10, 15, 20, 25, 30, 40, 50];

export function exportStaticSite(db, outDir = OUT_DIR, { log = () => {} } = {}) {
  const tmpDir = `${outDir}.tmp`;
  fs.rmSync(tmpDir, { recursive: true, force: true });
  fs.mkdirSync(path.join(tmpDir, 'static-data'), { recursive: true });

  for (const file of ['index.html', 'styles.css', 'app.js']) {
    fs.copyFileSync(path.join(PUBLIC_DIR, file), path.join(tmpDir, file));
  }
  fs.writeFileSync(path.join(tmpDir, '_redirects'), '/* /index.html 200\n', 'utf8');

  log('[1/4] Calcolo statistiche generali e classifica...');
  const overview = db.getOverview();

  const leaderboardBySize = {
    all: db.getLeaderboard({ minWars: 1, limit: 1500 }),
  };
  const breakdownsBySize = {
    all: {
      breakdowns: db.getBreakdownMeta({ minSample: 1 }).slice(0, 300),
      archetypes: db.getLineupArchetypes({}),
    },
  };

  log('[2/4] Esportazione tagli war (5v5 .. 50v50) e BD Meta...');
  for (const sz of TEAM_SIZES) {
    const lbRows = db.getLeaderboard({ teamSize: sz, minWars: 1, limit: 300 });
    if (lbRows.length > 0) {
      leaderboardBySize[String(sz)] = lbRows;
    }
    const bdRows = db.getBreakdownMeta({ teamSize: sz, minSample: 1 }).slice(0, 200);
    const archRows = db.getLineupArchetypes({ teamSize: sz });
    if (bdRows.length > 0 || archRows.length > 0) {
      breakdownsBySize[String(sz)] = { breakdowns: bdRows, archetypes: archRows };
    }
  }

  log('[3/4] Esportazione war recenti e schede clan...');
  const wars = db.getRecentWars({ limit: 250 });
  const warDetails = {};
  for (const w of wars.slice(0, 120)) {
    const detail = db.getWarDetail(w.war_uid);
    if (detail) warDetails[w.war_uid] = detail;
  }

  const clanDetails = {};
  for (const c of leaderboardBySize.all.slice(0, 200)) {
    const detail = db.getClanDetail(c.clan_tag);
    if (detail) {
      clanDetails[c.clan_tag] = detail;
      for (const rw of detail.recent_wars || []) {
        if (!warDetails[rw.war_uid] && (rw.side_a_bd || rw.side_b_bd || Object.keys(warDetails).length < 400)) {
          const wDetail = db.getWarDetail(rw.war_uid);
          if (wDetail) warDetails[rw.war_uid] = wDetail;
        }
      }
    }
  }

  log('[4/4] Scrittura bundle JSON...');

  const bundle = {
    staticMode: true,
    generatedAt: new Date().toISOString(),
    overview,
    leaderboardBySize,
    breakdownsBySize,
    wars,
    warDetails,
    clanDetails,
  };

  const bundlePath = path.join(tmpDir, 'static-data', 'bundle.json');
  fs.writeFileSync(bundlePath, JSON.stringify(bundle), 'utf8');

  const sizeKb = Math.round(fs.statSync(bundlePath).size / 1024);

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.renameSync(tmpDir, outDir);

  return {
    outDir,
    bundlePath: path.join(outDir, 'static-data', 'bundle.json'),
    sizeKb,
    clansCount: leaderboardBySize.all.length,
    warsCount: wars.length,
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
  } else if (warCount === 0 && cfg.apiKeys.length > 0) {
    console.log('\n[AVVISO] Il database locale ha ancora 0 war raccolte.');
    console.log('Lascia girare start.bat per 1-2 minuti finche\' compaiono i clan reali, poi riesegui export-netlify.bat.\n');
  }
  const result = exportStaticSite(db, OUT_DIR, { log: (msg) => console.log(msg) });
  console.log(`\n=== Export Netlify completato ===`);
  console.log(`Cartella pronta : ${result.outDir}`);
  console.log(`Dimensione dati : ${result.sizeKb} KB (${result.clansCount} clan in classifica, ${result.warsCount} war)`);
  console.log(`Carica la cartella 'netlify-dist' su https://app.netlify.com/drop per pubblicarla gratis!\n`);
  db.close();
}
