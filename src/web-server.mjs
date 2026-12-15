import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { seedDemoDatabase } from './demo-seeder.mjs';
import { groupBreakdownRows, normalizeTag, summarizeMacroArchetypes } from './war-classifier.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, '..', 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function sendJson(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 1024 * 256) {
        reject(new Error('Body too large'));
      }
    });
    req.on('end', () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function toCsvCell(val) {
  const str = String(val ?? '');
  if (/[",\n]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

export function createAppServer({ db, crawler, config }) {
  return http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      const pathname = decodeURIComponent(url.pathname);

      // API Routes
      if (pathname === '/api/overview' && req.method === 'GET') {
        const overview = db.getOverview();
        return sendJson(res, 200, {
          ...overview,
          crawler: crawler ? crawler.getStatus() : { running: false, hasApiKeys: config.apiKeys.length > 0 },
          config: {
            minWarsForRanking: config.minWarsForRanking,
            inWarRefreshMinutes: config.inWarRefreshMinutes,
            idleRefreshMinutes: config.idleRefreshMinutes,
            retentionDays: config.retentionDays,
            maxSnowballClans: config.maxSnowballClans,
          },
        });
      }

      if (pathname === '/api/leaderboard' && req.method === 'GET') {
        const teamSize = url.searchParams.get('teamSize');
        const minWars = Number(url.searchParams.get('minWars') || 1);
        const search = url.searchParams.get('search') || '';
        const sortBy = url.searchParams.get('sortBy') || 'wilson';
        const limit = Number(url.searchParams.get('limit') || 100);

        const result = db.getLeaderboardResult({
          teamSize: teamSize ? Number(teamSize) : null,
          minWars,
          search,
          sortBy,
          limit,
        });
        return sendJson(res, 200, {
          items: result.items,
          count: result.items.length,
          total_matching: result.totalMatching,
          summary: result.summary,
        });
      }

      if (pathname === '/api/export/leaderboard.csv' && req.method === 'GET') {
        const teamSize = url.searchParams.get('teamSize');
        const minWars = Number(url.searchParams.get('minWars') || 1);
        const search = url.searchParams.get('search') || '';
        const sortBy = url.searchParams.get('sortBy') || 'wilson';
        const rows = db.getLeaderboard({
          teamSize: teamSize ? Number(teamSize) : null,
          minWars,
          search,
          sortBy,
          limit: 500,
        });

        const header = [
          'Rank',
          'ClanTag',
          'ClanName',
          'Level',
          'Location',
          'TeamSize',
          'TotalWars',
          'StrictWins',
          'PerfectTies100',
          'OtherTies',
          'OutrightLosses',
          'StrictWinRatePct',
          'WilsonScore',
          'ThreeStarRatePct',
          'DefenseHoldPct',
          'PrimaryBD',
        ];
        const lines = [header.join(',')];
        rows.forEach((r, idx) => {
          lines.push(
            [
              idx + 1,
              r.clan_tag,
              r.clan_name,
              r.clan_level,
              r.location_name,
              r.primary_team_size || '',
              r.total_wars,
              r.strict_wins,
              r.perfect_ties,
              r.other_ties,
              r.outright_losses,
              r.strict_win_rate_pct,
              r.wilson_score,
              r.three_star_rate_pct ?? '',
              r.defense_hold_rate_pct ?? '',
              r.primary_bd,
            ]
              .map(toCsvCell)
              .join(',')
          );
        });

        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': 'attachment; filename="coc_strict_leaderboard.csv"',
        });
        return res.end(lines.join('\n'));
      }

      if (pathname === '/api/meta/breakdowns' && req.method === 'GET') {
        const teamSize = url.searchParams.get('teamSize');
        const minSample = Number(url.searchParams.get('minSample') || 2);
        const groupBy = url.searchParams.get('groupBy') || 'cluster';
        const search = (url.searchParams.get('search') || '').trim().toLowerCase();

        const rawBreakdowns = db.getBreakdownMeta({
          teamSize: teamSize ? Number(teamSize) : null,
          minSample: 1,
        });
        let grouped = groupBreakdownRows(rawBreakdowns, groupBy).filter((b) => b.sample_wars >= minSample);
        if (search) {
          grouped = grouped.filter((b) => {
            const hay = `${b.bd_signature} ${b.lineup_archetype} ${(b.examples || []).join(' ')} ${b.team_size}v${b.team_size}`.toLowerCase();
            return hay.includes(search);
          });
        }

        const rawArchetypes = db.getLineupArchetypes({
          teamSize: teamSize ? Number(teamSize) : null,
        });
        const archetypes = summarizeMacroArchetypes(rawArchetypes);
        return sendJson(res, 200, { breakdowns: grouped.slice(0, 300), archetypes });
      }

      if (pathname === '/api/wars' && req.method === 'GET') {
        const teamSize = url.searchParams.get('teamSize');
        const state = url.searchParams.get('state') || null;
        const clanTag = url.searchParams.get('clanTag') || '';
        const limit = Number(url.searchParams.get('limit') || 40);
        const items = db.getRecentWars({
          teamSize: teamSize ? Number(teamSize) : null,
          state,
          clanTag,
          limit,
        });
        return sendJson(res, 200, { items });
      }

      if (pathname.startsWith('/api/wars/') && req.method === 'GET') {
        const warUid = pathname.slice('/api/wars/'.length);
        const detail = db.getWarDetail(warUid);
        if (!detail) return sendJson(res, 404, { error: 'War not found' });
        return sendJson(res, 200, detail);
      }

      if (pathname.startsWith('/api/clans/') && req.method === 'GET') {
        const tag = pathname.slice('/api/clans/'.length);
        const detail = db.getClanDetail(tag);
        if (!detail) return sendJson(res, 404, { error: 'Clan not found' });
        return sendJson(res, 200, detail);
      }

      if (pathname === '/api/clans/track' && req.method === 'POST') {
        const body = await readJsonBody(req);
        const norm = normalizeTag(body.tag);
        if (!norm || norm.length < 4) {
          return sendJson(res, 400, { error: 'Inserisci un Clan Tag valido (es. #2PP0V88JC)' });
        }
        const inserted = db.enqueueClan(norm, {
          discoveredFrom: 'manual_user',
          discoveryDepth: 0,
          forceImmediate: true,
        });
        db.logEvent('info', `Clan ${norm} aggiunto manualmente alla coda Snowball.`);
        if (crawler && crawler.client.hasKeys()) {
          crawler.runCycle().catch(() => {});
        }
        return sendJson(res, 200, { ok: true, tag: norm, newlyAdded: inserted });
      }

      if (pathname === '/api/crawler/trigger' && req.method === 'POST') {
        if (!crawler || !crawler.client.hasKeys()) {
          return sendJson(res, 400, { error: 'Configura prima COC_API_KEYS nel file .env' });
        }
        const result = await crawler.runCycle();
        return sendJson(res, 200, { ok: true, ...result });
      }

      if (pathname === '/api/crawler/seed' && req.method === 'POST') {
        if (!crawler || !crawler.client.hasKeys()) {
          return sendJson(res, 400, { error: 'Configura prima COC_API_KEYS nel file .env' });
        }
        const added = await crawler.seedFromRankings();
        return sendJson(res, 200, { ok: true, added });
      }

      if (pathname === '/api/demo/clear' && req.method === 'POST') {
        db.clearDemoData();
        return sendJson(res, 200, { ok: true });
      }

      if (pathname === '/api/demo/seed' && req.method === 'POST') {
        seedDemoDatabase(db, { force: true });
        return sendJson(res, 200, { ok: true });
      }

      // Static frontend serving
      let relPath = pathname === '/' ? '/index.html' : pathname;
      const resolved = path.resolve(PUBLIC_DIR, `.${relPath}`);
      if (!resolved.startsWith(PUBLIC_DIR)) {
        return sendJson(res, 403, { error: 'Forbidden' });
      }

      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        const ext = path.extname(resolved);
        res.writeHead(200, { 'Content-Type': MIME_TYPES[ext] || 'application/octet-stream' });
        return fs.createReadStream(resolved).pipe(res);
      }

      return sendJson(res, 404, { error: 'Not found' });
    } catch (err) {
      return sendJson(res, 500, { error: err.message || 'Internal Server Error' });
    }
  });
}
