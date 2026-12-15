const state = {
  activeTab: 'leaderboard',
  staticBundle: null,
  shardedOverview: null,
  shardedCache: {
    leaderboards: new Map(),
    meta: null,
    wars: null,
    clanShards: new Map(),
    warShards: new Map(),
  },
  modePromise: null,
};

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function renderBdPills(bdSignature) {
  if (!bdSignature) return '<span class="muted">N/D</span>';
  return `<div class="bd-pills">${bdSignature
    .split('|')
    .map((part) => `<span class="bd-pill">${esc(part.trim())}</span>`)
    .join('')}</div>`;
}

function formatDate(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' });
}

function getShardId(key) {
  let hash = 2166136261;
  const s = String(key || '');
  for (let i = 0; i < s.length; i += 1) {
    hash ^= s.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return String((hash >>> 0) % 64).padStart(2, '0');
}

async function fetchJsonCached(cacheMap, key, url) {
  if (cacheMap.has(key)) return cacheMap.get(key);
  const res = await fetch(url);
  if (!res.ok) return null;
  const data = await res.json();
  cacheMap.set(key, data);
  return data;
}

async function detectMode() {
  if (!state.modePromise) {
    state.modePromise = (async () => {
      try {
        const res = await fetch('/api/overview');
        const ctype = res.headers.get('content-type') || '';
        if (res.ok && ctype.includes('application/json')) {
          return;
        }
      } catch {
        // fallback to static mode
      }

      try {
        const shardedRes = await fetch('/static-data/overview.json');
        const stype = shardedRes.headers.get('content-type') || '';
        if (shardedRes.ok && stype.includes('application/json')) {
          state.shardedOverview = await shardedRes.json();
          document.getElementById('track-form')?.classList.add('hidden');
          document.querySelectorAll('.engine-actions button').forEach((btn) => btn.classList.add('hidden'));
          return;
        }
      } catch {
        // fallback to legacy single bundle
      }

      const staticRes = await fetch('/static-data/bundle.json');
      if (staticRes.ok) {
        state.staticBundle = await staticRes.json();
        document.getElementById('track-form')?.classList.add('hidden');
        document.querySelectorAll('.engine-actions button').forEach((btn) => btn.classList.add('hidden'));
      }
    })();
  }
  return state.modePromise;
}

function parseSearchFilters(rawQuery = '') {
  const tokens = String(rawQuery || '').trim().split(/[\s,]+/).filter(Boolean);
  const thFilters = [];
  const textTerms = [];
  for (const token of tokens) {
    const m = /^(?:th)?(\d{1,2})\s*(>=|<=|=|:)\s*(\d+)(\+)?$/i.exec(token);
    if (m) {
      const th = Number(m[1]);
      let op = m[2] === ':' || m[2] === '=' ? 'eq' : m[2] === '>=' ? 'gte' : 'lte';
      if (m[4] === '+') op = 'gte';
      if (th >= 1 && th <= 30) {
        thFilters.push({ th, op, count: Number(m[3]) });
        continue;
      }
    }
    textTerms.push(token.toLowerCase());
  }
  return { thFilters, textTerms };
}

function matchesSearchFilters(row, parsed) {
  if (parsed.thFilters.length > 0) {
    const map = {};
    for (const part of String(row.primary_bd || '').split('|')) {
      const m = /TH(\d+)\s*:\s*(\d+)/i.exec(part.trim());
      if (m) map[Number(m[1])] = Number(m[2]);
    }
    if (Object.keys(map).length === 0) return false;
    for (const f of parsed.thFilters) {
      const actual = map[f.th] || 0;
      if (f.op === 'eq' && actual !== f.count) return false;
      if (f.op === 'gte' && actual < f.count) return false;
      if (f.op === 'lte' && actual > f.count) return false;
    }
  }
  if (parsed.textTerms.length > 0) {
    const hay = `${row.clan_name || ''} ${row.clan_tag || ''} ${row.primary_bd || ''} ${row.location_name || ''}`.toLowerCase();
    for (const term of parsed.textTerms) {
      if (!hay.includes(term)) return false;
    }
  }
  return true;
}

function queryStatic(path) {
  const url = new URL(path, 'http://local');
  const p = url.pathname;
  const b = state.staticBundle;

  if (p === '/api/overview') {
    return {
      ...b.overview,
      crawler: { running: false, hasApiKeys: true, state: 'static_snapshot', generatedAt: b.generatedAt },
      config: { staticSnapshot: true },
    };
  }

  if (p === '/api/leaderboard') {
    const teamSize = url.searchParams.get('teamSize') || 'all';
    const minWars = Number(url.searchParams.get('minWars') || 1);
    const sortBy = url.searchParams.get('sortBy') || 'wilson';
    const search = (url.searchParams.get('search') || '').trim();
    const limit = Number(url.searchParams.get('limit') || 100);
    const parsed = parseSearchFilters(search);

    const baseList = b.leaderboardBySize[teamSize || 'all'] || [];
    const filtered = baseList.filter((r) => {
      if (r.total_wars < minWars) return false;
      return matchesSearchFilters(r, parsed);
    });

    filtered.sort((x, y) => {
      if (sortBy === 'winrate') return y.strict_win_rate_pct - x.strict_win_rate_pct || y.strict_wins - x.strict_wins;
      if (sortBy === 'wins') return y.strict_wins - x.strict_wins || y.strict_win_rate_pct - x.strict_win_rate_pct;
      if (sortBy === 'defense') return (y.defense_hold_rate_pct || 0) - (x.defense_hold_rate_pct || 0);
      return y.wilson_score - x.wilson_score || y.strict_wins - x.strict_wins;
    });

    const totalWars = filtered.reduce((s, r) => s + r.total_wars, 0);
    const totalStrictWins = filtered.reduce((s, r) => s + r.strict_wins, 0);
    const totalPerfectTies = filtered.reduce((s, r) => s + r.perfect_ties, 0);

    return {
      items: filtered.slice(0, limit),
      count: filtered.length,
      total_matching: filtered.length,
      summary: {
        matching_clans: filtered.length,
        total_wars: totalWars,
        total_strict_wins: totalStrictWins,
        total_perfect_ties: totalPerfectTies,
        avg_strict_win_rate_pct: totalWars > 0 ? Number(((totalStrictWins / totalWars) * 100).toFixed(1)) : 0,
        perfect_tie_rate_pct: totalWars > 0 ? Number(((totalPerfectTies / totalWars) * 100).toFixed(1)) : 0,
      },
    };
  }

  if (p === '/api/meta/breakdowns') {
    const teamSize = url.searchParams.get('teamSize') || 'all';
    const minSample = Number(url.searchParams.get('minSample') || 1);
    const slot = b.breakdownsBySize[teamSize || 'all'] || { breakdowns: [], archetypes: [] };
    return {
      breakdowns: slot.breakdowns.filter((row) => row.sample_wars >= minSample),
      archetypes: slot.archetypes,
    };
  }

  if (p === '/api/wars') {
    const stateVal = url.searchParams.get('state') || '';
    const teamSize = Number(url.searchParams.get('teamSize') || 0);
    const clanTag = (url.searchParams.get('clanTag') || '').trim().toUpperCase();
    const items = b.wars.filter((w) => {
      if (stateVal && w.state !== stateVal) return false;
      if (teamSize && w.team_size !== teamSize) return false;
      if (clanTag && !w.side_a_tag.includes(clanTag) && !w.side_b_tag.includes(clanTag)) return false;
      return true;
    });
    return { items: items.slice(0, 36) };
  }

  if (p.startsWith('/api/wars/')) {
    const uid = decodeURIComponent(p.slice('/api/wars/'.length));
    return b.warDetails[uid] || null;
  }

  if (p.startsWith('/api/clans/')) {
    const tag = decodeURIComponent(p.slice('/api/clans/'.length));
    return b.clanDetails[tag] || null;
  }

  return {};
}

async function querySharded(path) {
  const url = new URL(path, 'http://local');
  const p = url.pathname;
  const ov = state.shardedOverview;

  if (p === '/api/overview') {
    return {
      ...ov.overview,
      crawler: { running: false, hasApiKeys: true, state: 'sharded_snapshot', generatedAt: ov.generatedAt },
      config: { staticSnapshot: true, sharded: true },
    };
  }

  if (p === '/api/leaderboard') {
    const teamSize = url.searchParams.get('teamSize') || 'all';
    const minWars = Number(url.searchParams.get('minWars') || 1);
    const sortBy = url.searchParams.get('sortBy') || 'wilson';
    const search = (url.searchParams.get('search') || '').trim();
    const limit = Number(url.searchParams.get('limit') || 100);
    const parsed = parseSearchFilters(search);

    const key = teamSize || 'all';
    let baseList = await fetchJsonCached(
      state.shardedCache.leaderboards,
      key,
      `/static-data/leaderboard-${key}.json`
    );
    if (!baseList && key !== 'all') {
      baseList = await fetchJsonCached(
        state.shardedCache.leaderboards,
        'all',
        '/static-data/leaderboard-all.json'
      );
      baseList = (baseList || []).filter((r) => String(r.primary_team_size) === key);
    }
    baseList = baseList || [];

    const filtered = baseList.filter((r) => {
      if (r.total_wars < minWars) return false;
      return matchesSearchFilters(r, parsed);
    });

    filtered.sort((x, y) => {
      if (sortBy === 'winrate') return y.strict_win_rate_pct - x.strict_win_rate_pct || y.strict_wins - x.strict_wins;
      if (sortBy === 'wins') return y.strict_wins - x.strict_wins || y.strict_win_rate_pct - x.strict_win_rate_pct;
      if (sortBy === 'defense') return (y.defense_hold_rate_pct || 0) - (x.defense_hold_rate_pct || 0);
      return y.wilson_score - x.wilson_score || y.strict_wins - x.strict_wins;
    });

    const totalWars = filtered.reduce((s, r) => s + r.total_wars, 0);
    const totalStrictWins = filtered.reduce((s, r) => s + r.strict_wins, 0);
    const totalPerfectTies = filtered.reduce((s, r) => s + r.perfect_ties, 0);

    return {
      items: filtered.slice(0, limit),
      count: filtered.length,
      total_matching: filtered.length,
      summary: {
        matching_clans: filtered.length,
        total_wars: totalWars,
        total_strict_wins: totalStrictWins,
        total_perfect_ties: totalPerfectTies,
        avg_strict_win_rate_pct: totalWars > 0 ? Number(((totalStrictWins / totalWars) * 100).toFixed(1)) : 0,
        perfect_tie_rate_pct: totalWars > 0 ? Number(((totalPerfectTies / totalWars) * 100).toFixed(1)) : 0,
      },
    };
  }

  if (p === '/api/meta/breakdowns') {
    if (!state.shardedCache.meta) {
      const res = await fetch('/static-data/meta.json');
      state.shardedCache.meta = res.ok ? await res.json() : { all: { breakdowns: [], archetypes: [] } };
    }
    const teamSize = url.searchParams.get('teamSize') || 'all';
    const minSample = Number(url.searchParams.get('minSample') || 1);
    const slot = state.shardedCache.meta[teamSize || 'all'] || { breakdowns: [], archetypes: [] };
    return {
      breakdowns: slot.breakdowns.filter((row) => row.sample_wars >= minSample),
      archetypes: slot.archetypes,
    };
  }

  if (p === '/api/wars') {
    if (!state.shardedCache.wars) {
      const res = await fetch('/static-data/wars.json');
      state.shardedCache.wars = res.ok ? await res.json() : [];
    }
    const stateVal = url.searchParams.get('state') || '';
    const teamSize = Number(url.searchParams.get('teamSize') || 0);
    const clanTag = (url.searchParams.get('clanTag') || '').trim().toUpperCase();
    const items = state.shardedCache.wars.filter((w) => {
      if (stateVal && w.state !== stateVal) return false;
      if (teamSize && w.team_size !== teamSize) return false;
      if (clanTag && !w.side_a_tag.includes(clanTag) && !w.side_b_tag.includes(clanTag)) return false;
      return true;
    });
    return { items: items.slice(0, 36) };
  }

  if (p.startsWith('/api/wars/')) {
    const uid = decodeURIComponent(p.slice('/api/wars/'.length));
    const sid = getShardId(uid);
    const shard = await fetchJsonCached(
      state.shardedCache.warShards,
      sid,
      `/static-data/shards/wars_${sid}.json`
    );
    return shard?.[uid] || null;
  }

  if (p.startsWith('/api/clans/')) {
    const tag = decodeURIComponent(p.slice('/api/clans/'.length));
    const sid = getShardId(tag);
    const shard = await fetchJsonCached(
      state.shardedCache.clanShards,
      sid,
      `/static-data/shards/clans_${sid}.json`
    );
    return shard?.[tag] || null;
  }

  return {};
}

async function api(path, options) {
  await detectMode();
  if (state.shardedOverview) {
    const result = await querySharded(path);
    if (!result) throw new Error('Dettaglio non disponibile nello snapshot sharded');
    return result;
  }
  if (state.staticBundle) {
    const result = queryStatic(path);
    if (!result) throw new Error('Dettaglio non disponibile nello snapshot statico');
    return result;
  }
  const res = await fetch(path, options);
  const data = await res.json();
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function downloadStaticCsv(items) {
  const header = [
    'Rank', 'ClanTag', 'ClanName', 'Level', 'Location', 'TeamSize',
    'TotalWars', 'StrictWins', 'PerfectTies100', 'OtherTies', 'OutrightLosses',
    'StrictWinRatePct', 'WilsonScore', 'ThreeStarRatePct', 'DefenseHoldPct', 'PrimaryBD',
  ];
  const escCsv = (v) => {
    const s = String(v ?? '');
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const lines = [header.join(',')];
  items.forEach((r, i) => {
    lines.push([
      i + 1, r.clan_tag, r.clan_name, r.clan_level, r.location_name, r.primary_team_size || '',
      r.total_wars, r.strict_wins, r.perfect_ties, r.other_ties, r.outright_losses,
      r.strict_win_rate_pct, r.wilson_score, r.three_star_rate_pct ?? '', r.defense_hold_rate_pct ?? '', r.primary_bd,
    ].map(escCsv).join(','));
  });
  const blob = new Blob([lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'coc_strict_leaderboard.csv';
  a.click();
}

async function loadOverview() {
  const data = await api('/api/overview');
  document.getElementById('kpi-clans').textContent = (data.total_clans || 0).toLocaleString('it-IT');
  document.getElementById('kpi-clans-sub').textContent = `${data.public_clans || 0} log pubblici • ${data.queue_due || 0} in coda`;

  document.getElementById('kpi-wars').textContent = (data.regular_ended_wars || 0).toLocaleString('it-IT');
  document.getElementById('kpi-wars-sub').textContent = `${data.regular_live_wars || 0} war live in corso`;

  document.getElementById('kpi-bd').textContent = (data.wars_with_bd || 0).toLocaleString('it-IT');
  document.getElementById('kpi-ties').textContent = `${data.perfect_tie_rate_pct ?? 0}%`;

  const isStatic = Boolean(state.shardedOverview || state.staticBundle);
  const modePill = document.getElementById('mode-pill');
  const demoBanner = document.getElementById('demo-banner');
  if (state.shardedOverview) {
    modePill.textContent = `VERCEL FULL DB • ${formatDate(state.shardedOverview.generatedAt)}`;
    modePill.className = 'status-pill live';
  } else if (state.staticBundle) {
    modePill.textContent = `SNAPSHOT PUBBLICO • ${formatDate(state.staticBundle.generatedAt)}`;
    modePill.className = 'status-pill live';
  } else if (data.crawler?.hasApiKeys) {
    modePill.textContent = `LIVE API • ${data.crawler.state}`;
    modePill.className = 'status-pill live';
  } else {
    modePill.textContent = data.is_demo_mode ? 'PREVIEW DEMO' : 'ATTESA API KEY';
    modePill.className = 'status-pill demo';
  }
  demoBanner.classList.toggle('hidden', !data.is_demo_mode || isStatic);

  document.getElementById('crawler-status-box').textContent = JSON.stringify(
    {
      crawler: data.crawler,
      config: data.config,
      queue_due: data.queue_due,
      active_war_clans: data.active_war_clans,
    },
    null,
    2
  );

  const eventLog = document.getElementById('event-log');
  eventLog.innerHTML = (data.recent_events || [])
    .map(
      (e) =>
        `<li><span class="ts">${esc(formatDate(e.created_at))}</span><strong>[${esc(e.level)}]</strong> ${esc(e.message)}</li>`
    )
    .join('');
}

async function loadLeaderboard() {
  const teamSize = document.getElementById('lb-size').value;
  const minWars = document.getElementById('lb-min-wars').value || 1;
  const sortBy = document.getElementById('lb-sort').value;
  const search = document.getElementById('lb-search').value;

  const qs = new URLSearchParams({ teamSize, minWars, sortBy, search, limit: '100' });
  const isStatic = Boolean(state.shardedOverview || state.staticBundle);
  const exportBtn = document.getElementById('export-csv-btn');
  if (!isStatic) {
    exportBtn.href = `/api/export/leaderboard.csv?${qs.toString()}`;
    exportBtn.onclick = null;
  }

  const { items, summary } = await api(`/api/leaderboard?${qs.toString()}`);
  if (isStatic) {
    exportBtn.href = '#';
    exportBtn.onclick = (e) => {
      e.preventDefault();
      downloadStaticCsv(items);
    };
  }

  const summaryEl = document.getElementById('lb-summary');
  if (summary && (search.trim() || teamSize)) {
    summaryEl.classList.remove('hidden');
    summaryEl.innerHTML = `
      <span>Clan trovati con questo filtro: <strong>${summary.matching_clans.toLocaleString('it-IT')}</strong></span>
      <span>War totali: <strong>${summary.total_wars.toLocaleString('it-IT')}</strong></span>
      <span>Strict Win Rate medio: <strong>${summary.avg_strict_win_rate_pct}%</strong></span>
      <span>Pareggi 100%: <strong>${summary.perfect_tie_rate_pct}%</strong></span>
    `;
  } else {
    summaryEl.classList.add('hidden');
  }

  const tbody = document.getElementById('leaderboard-body');

  if (!items.length) {
    tbody.innerHTML = '<tr><td colspan="11" class="muted">Nessun clan soddisfa i filtri correnti.</td></tr>';
    return;
  }

  tbody.innerHTML = items
    .map((r, idx) => {
      const rank = idx + 1;
      const rankCls = rank <= 3 ? `rank-${rank}` : '';
      const totalTies = (r.perfect_ties || 0) + (r.other_ties || 0);
      return `
        <tr data-clan="${esc(r.clan_tag)}">
          <td class="rank-num ${rankCls}">#${rank}</td>
          <td>
            <div class="clan-cell">
              <span class="clan-name">${esc(r.clan_name)} ${r.primary_team_size ? `<span class="badge badge-live">${r.primary_team_size}v${r.primary_team_size}</span>` : ''}</span>
              <span class="clan-meta">${esc(r.clan_tag)} • Lv.${r.clan_level || '?'} ${r.location_name ? `• ${esc(r.location_name)}` : ''}</span>
            </div>
          </td>
          <td><strong>${r.total_wars}</strong></td>
          <td><span class="badge badge-win">${r.strict_wins}</span></td>
          <td><span class="badge badge-tie">${totalTies} (${r.perfect_ties} 100%)</span></td>
          <td><span class="badge badge-loss">${r.outright_losses}</span></td>
          <td>
            <div class="bar-wrap">
              <strong>${r.strict_win_rate_pct}%</strong>
              <div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, r.strict_win_rate_pct)}%"></div></div>
            </div>
          </td>
          <td><strong>${r.wilson_score}</strong></td>
          <td>${renderBdPills(r.primary_bd)}</td>
          <td>${r.three_star_rate_pct !== null ? `${r.three_star_rate_pct}%` : '—'}</td>
          <td>${r.defense_hold_rate_pct !== null ? `${r.defense_hold_rate_pct}%` : '—'}</td>
        </tr>
      `;
    })
    .join('');

  tbody.querySelectorAll('tr[data-clan]').forEach((tr) => {
    tr.addEventListener('click', () => openClanModal(tr.dataset.clan).catch((err) => alert(err.message)));
  });
}

async function loadMeta() {
  const teamSize = document.getElementById('meta-size').value;
  const minSample = document.getElementById('meta-min-sample').value || 1;
  const qs = new URLSearchParams({ teamSize, minSample });
  const { breakdowns, archetypes } = await api(`/api/meta/breakdowns?${qs.toString()}`);

  const archGrid = document.getElementById('archetype-cards');
  archGrid.innerHTML = archetypes
    .map(
      (a) => `
      <div class="arch-card">
        <h4>${esc(a.lineup_archetype)}</h4>
        <div class="arch-stats">
          <div>Strict Win %<strong>${a.strict_win_rate_pct}%</strong></div>
          <div>100% Tie %<strong>${a.perfect_tie_rate_pct}%</strong></div>
          <div>Difesa Hold %<strong>${a.defense_hold_rate_pct}%</strong></div>
          <div>Campione<strong>${a.sample_wars} war</strong></div>
        </div>
      </div>
    `
    )
    .join('');

  const tbody = document.getElementById('meta-body');
  if (!breakdowns.length) {
    tbody.innerHTML = '<tr><td colspan="10" class="muted">Nessun breakdown disponibile per questi filtri.</td></tr>';
    return;
  }

  tbody.innerHTML = breakdowns
    .map(
      (b) => `
      <tr>
        <td><span class="badge badge-live">${b.team_size}v${b.team_size}</span></td>
        <td>${renderBdPills(b.bd_signature)}</td>
        <td>${esc(b.lineup_archetype)}</td>
        <td>TH ${b.avg_th}</td>
        <td>${b.sample_wars} (${b.unique_clans} clan)</td>
        <td>
          <div class="bar-wrap">
            <strong>${b.strict_win_rate_pct}%</strong>
            <div class="bar-track"><div class="bar-fill" style="width:${Math.min(100, b.strict_win_rate_pct)}%"></div></div>
          </div>
        </td>
        <td>
          <div class="bar-wrap">
            <span>${b.perfect_tie_rate_pct}%</span>
            <div class="bar-track"><div class="bar-fill warn" style="width:${Math.min(100, b.perfect_tie_rate_pct)}%"></div></div>
          </div>
        </td>
        <td>${b.three_star_rate_pct}%</td>
        <td>${b.defense_hold_rate_pct}%</td>
        <td><strong>${b.wilson_score}</strong></td>
      </tr>
    `
    )
    .join('');
}

async function loadWars() {
  const stateVal = document.getElementById('wars-state').value;
  const teamSize = document.getElementById('wars-size').value;
  const clanTag = document.getElementById('wars-clan-filter').value;
  const qs = new URLSearchParams({ state: stateVal, teamSize, clanTag, limit: '36' });
  const { items } = await api(`/api/wars?${qs.toString()}`);

  const grid = document.getElementById('wars-grid');
  if (!items.length) {
    grid.innerHTML = '<div class="muted">Nessuna war trovata con i filtri correnti.</div>';
    return;
  }

  grid.innerHTML = items
    .map((w) => {
      let badge = '<span class="badge badge-live">LIVE</span>';
      if (w.state === 'warEnded') {
        if (w.is_perfect_tie) badge = '<span class="badge badge-tie">100%-100% PAREGGIO (SCONF.)</span>';
        else if (w.is_tie) badge = '<span class="badge badge-tie">PAREGGIO (SCONF.)</span>';
        else badge = '<span class="badge badge-win">VITTORIA NETTA</span>';
      }

      return `
        <article class="war-card" data-war="${esc(w.war_uid)}">
          <div class="war-head">
            <span>${w.team_size}v${w.team_size} • ${esc(formatDate(w.end_time))}</span>
            ${badge}
          </div>
          <div class="war-sides">
            <div class="war-side">
              <strong>${esc(w.side_a_name || w.side_a_tag)}</strong>
              <span class="clan-meta">${esc(w.side_a_tag)} • ${w.side_a_dest}%</span>
            </div>
            <div class="war-score">★ ${w.side_a_stars} - ${w.side_b_stars} ★</div>
            <div class="war-side right">
              <strong>${esc(w.side_b_name || w.side_b_tag)}</strong>
              <span class="clan-meta">${w.side_b_dest}% • ${esc(w.side_b_tag)}</span>
            </div>
          </div>
          <div class="war-bds">
            <div>${renderBdPills(w.side_a_bd)}</div>
            <div>${renderBdPills(w.side_b_bd)}</div>
          </div>
        </article>
      `;
    })
    .join('');

  grid.querySelectorAll('.war-card').forEach((card) => {
    card.addEventListener('click', () => openWarModal(card.dataset.war).catch((err) => alert(err.message)));
  });
}

async function openWarModal(warUid, backClanTag = null) {
  const data = await api(`/api/wars/${encodeURIComponent(warUid)}`);
  const { war, sides } = data;
  const content = document.getElementById('modal-content');

  content.innerHTML = `
    ${backClanTag ? `<button id="modal-back-clan" class="btn btn-ghost btn-sm" style="margin-bottom:10px;">← Torna al clan ${esc(backClanTag)}</button>` : ''}
    <h2>War Report • ${war.team_size}v${war.team_size} (${esc(war.state)})</h2>
    <p class="muted">Prep: ${esc(formatDate(war.prep_start_time))} • Start: ${esc(formatDate(war.start_time))} • End: ${esc(formatDate(war.end_time))}</p>
    <div class="roster-split">
      ${sides
        .map(
          (s) => `
          <div>
            <h3>${esc(s.clan_name || s.clan_tag)} (${s.stars}★ • ${s.destruction}%)</h3>
            ${s.bd_signature ? renderBdPills(s.bd_signature) : '<span class="muted">WarLog storico (Supercell non espone il BD per war già chiuse)</span>'}
            <div class="table-wrap" style="margin-top:10px;">
              <table class="data-table">
                <thead>
                  <tr><th>#</th><th>Player</th><th>TH</th><th>Attacchi</th><th>Difesa</th></tr>
                </thead>
                <tbody>
                  ${
                    s.members.length
                      ? s.members
                          .map(
                            (m) => `
                          <tr>
                            <td>#${m.map_position}</td>
                            <td>${esc(m.player_name)}<br><span class="clan-meta">${esc(m.player_tag)}</span></td>
                            <td>TH${m.townhall_level}</td>
                            <td>${m.attacks_used} att • ${m.stars_earned}★ (${m.three_stars_scored}× 3★)</td>
                            <td>${m.best_def_stars}★ (${m.best_def_dest}%)</td>
                          </tr>`
                          )
                          .join('')
                      : '<tr><td colspan="5" class="muted">Roster non disponibile per war storiche dal WarLog</td></tr>'
                  }
                </tbody>
              </table>
            </div>
          </div>`
        )
        .join('')}
    </div>
  `;

  if (backClanTag) {
    document.getElementById('modal-back-clan')?.addEventListener('click', () => {
      openClanModal(backClanTag).catch((err) => alert(err.message));
    });
  }

  document.getElementById('detail-modal').classList.remove('hidden');
}

async function openClanModal(tag) {
  const data = await api(`/api/clans/${encodeURIComponent(tag)}`);
  const { clan, stats, breakdowns, recent_wars } = data;
  const content = document.getElementById('modal-content');

  content.innerHTML = `
    <h2>${esc(clan?.name || stats?.clan_name || tag)} <span class="muted">${esc(tag)}</span></h2>
    <p class="muted">${esc(clan?.location_name || '')} • Livello ${clan?.clan_level || '?'} • War Log: ${clan?.is_war_log_public ? 'Pubblico' : 'Privato'}</p>
    ${
      stats
        ? `<div class="kpi-grid" style="margin-top:12px;">
            <div class="kpi-card"><span class="kpi-label">Strict Win Rate</span><strong class="kpi-value">${stats.strict_win_rate_pct}%</strong><span class="kpi-sub">Wilson Score: ${stats.wilson_score}</span></div>
            <div class="kpi-card"><span class="kpi-label">Vittorie / Pareggi 100% / Sconf.</span><strong class="kpi-value">${stats.strict_wins} / ${stats.perfect_ties} / ${stats.outright_losses}</strong></div>
            <div class="kpi-card"><span class="kpi-label">3★ Hit &amp; Difesa Hold</span><strong class="kpi-value">${stats.three_star_rate_pct ?? '—'}% / ${stats.defense_hold_rate_pct ?? '—'}%</strong></div>
          </div>`
        : ''
    }
    <h3>BD Schierati dal Clan (War catturate live)</h3>
    <div class="table-wrap" style="margin-bottom:14px;">
      <table class="data-table">
        <thead><tr><th>Taglio</th><th>Breakdown</th><th>War</th><th>Vittorie Nette</th><th>Pareggi 100%</th></tr></thead>
        <tbody>
          ${
            breakdowns.length
              ? breakdowns
                  .map(
                    (b) => `<tr><td>${b.team_size}v${b.team_size}</td><td>${renderBdPills(b.bd_signature)}</td><td>${b.wars}</td><td>${b.strict_wins}</td><td>${b.perfect_ties}</td></tr>`
                  )
                  .join('')
              : '<tr><td colspan="5" class="muted">Nessun BD completo ancora fotografato (le war storiche dal WarLog non hanno BD; apparirà appena fa una nuova war)</td></tr>'
          }
        </tbody>
      </table>
    </div>
    <h3>Ultime War Registrate <span class="muted" style="font-weight:400;">(clicca una riga per aprire BD e roster completo)</span></h3>
    <div class="table-wrap">
      <table class="data-table">
        <thead><tr><th>Taglio</th><th>Avversario</th><th>Esito</th><th>Punteggio</th><th>BD (Noi vs Avv.)</th><th>Fine</th></tr></thead>
        <tbody>
          ${recent_wars
            .map((w) => {
              const isSideA = w.side_a_tag === tag;
              const oppName = isSideA ? (w.side_b_name || w.side_b_tag) : (w.side_a_name || w.side_a_tag);
              const usStars = isSideA ? w.side_a_stars : w.side_b_stars;
              const usDest = isSideA ? w.side_a_dest : w.side_b_dest;
              const themStars = isSideA ? w.side_b_stars : w.side_a_stars;
              const themDest = isSideA ? w.side_b_dest : w.side_a_dest;
              const usBd = isSideA ? w.side_a_bd : w.side_b_bd;
              const themBd = isSideA ? w.side_b_bd : w.side_a_bd;
              const rawRes = isSideA ? w.side_a_result : w.side_b_result;

              let resBadge = '<span class="badge badge-live">LIVE</span>';
              if (w.state === 'warEnded') {
                if (rawRes === 'win') resBadge = '<span class="badge badge-win">VITTORIA</span>';
                else if (w.is_perfect_tie) resBadge = '<span class="badge badge-tie">100% PAREGGIO</span>';
                else if (rawRes === 'tie') resBadge = '<span class="badge badge-tie">PAREGGIO</span>';
                else resBadge = '<span class="badge badge-loss">SCONFITTA</span>';
              }

              const bdCell =
                usBd || themBd
                  ? `<div style="display:flex;flex-direction:column;gap:4px;">${renderBdPills(usBd)}<span class="muted">vs</span>${renderBdPills(themBd)}</div>`
                  : '<span class="muted">WarLog storico (no BD)</span>';

              return `<tr data-war="${esc(w.war_uid)}" title="Clicca per aprire il dettaglio war">
                <td>${w.team_size}v${w.team_size}</td>
                <td>vs ${esc(oppName)}</td>
                <td>${resBadge}</td>
                <td>${usStars}★ (${usDest}%) - ${themStars}★ (${themDest}%)</td>
                <td>${bdCell}</td>
                <td>${esc(formatDate(w.end_time))}</td>
              </tr>`;
            })
            .join('')}
        </tbody>
      </table>
    </div>
  `;

  content.querySelectorAll('tr[data-war]').forEach((tr) => {
    tr.addEventListener('click', () => openWarModal(tr.dataset.war, tag).catch((err) => alert(err.message)));
  });

  document.getElementById('detail-modal').classList.remove('hidden');
}

function debounce(fn, delayMs = 220) {
  let t;
  return (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), delayMs);
  };
}

async function refreshActive() {
  const tasks = [loadOverview()];
  if (state.activeTab === 'leaderboard') tasks.push(loadLeaderboard());
  else if (state.activeTab === 'meta') tasks.push(loadMeta());
  else if (state.activeTab === 'wars') tasks.push(loadWars());
  await Promise.all(tasks);
}

async function refreshAll() {
  await Promise.all([loadOverview(), loadLeaderboard(), loadMeta(), loadWars()]);
}

document.querySelectorAll('.tab').forEach((btn) => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach((b) => b.classList.remove('active'));
    document.querySelectorAll('.panel').forEach((p) => p.classList.remove('active'));
    btn.classList.add('active');
    document.getElementById(`tab-${btn.dataset.tab}`).classList.add('active');
    state.activeTab = btn.dataset.tab;
    refreshActive();
  });
});

const debouncedLeaderboard = debounce(loadLeaderboard, 220);
const debouncedMeta = debounce(loadMeta, 220);
const debouncedWars = debounce(loadWars, 220);

['lb-size', 'lb-sort'].forEach((id) => {
  document.getElementById(id).addEventListener('change', loadLeaderboard);
});
['lb-min-wars', 'lb-search'].forEach((id) => {
  document.getElementById(id).addEventListener('input', debouncedLeaderboard);
});

const infoBtn = document.getElementById('search-info-btn');
const infoPopover = document.getElementById('search-info-popover');
infoBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  infoPopover.classList.toggle('hidden');
});
infoPopover.addEventListener('click', (e) => e.stopPropagation());
document.addEventListener('click', () => infoPopover.classList.add('hidden'));
infoPopover.querySelectorAll('.chip-btn').forEach((chip) => {
  chip.addEventListener('click', () => {
    document.getElementById('lb-search').value = chip.dataset.q;
    infoPopover.classList.add('hidden');
    loadLeaderboard();
  });
});
document.getElementById('meta-size').addEventListener('change', loadMeta);
document.getElementById('meta-min-sample').addEventListener('input', debouncedMeta);
['wars-state', 'wars-size'].forEach((id) => {
  document.getElementById(id).addEventListener('change', loadWars);
});
document.getElementById('wars-clan-filter').addEventListener('input', debouncedWars);

document.getElementById('track-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const input = document.getElementById('track-input');
  const tag = input.value.trim();
  if (!tag) return;
  try {
    const res = await api('/api/clans/track', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tag }),
    });
    input.value = '';
    alert(`Clan ${res.tag} aggiunto nello Snowball!`);
    await loadOverview();
  } catch (err) {
    alert(err.message);
  }
});

document.getElementById('trigger-crawl-btn').addEventListener('click', async () => {
  try {
    const res = await api('/api/crawler/trigger', { method: 'POST' });
    alert(`Ciclo completato: ${res.processed} clan analizzati.`);
    await refreshAll();
  } catch (err) {
    alert(err.message);
  }
});

document.getElementById('seed-diverse-btn').addEventListener('click', async () => {
  try {
    const res = await api('/api/crawler/seed', { method: 'POST' });
    alert(`Multi-BD Seed completato: +${res.added} nuovi clan eterogenei aggiunti nello Snowball!`);
    await refreshAll();
  } catch (err) {
    alert(err.message);
  }
});

document.getElementById('clear-demo-btn').addEventListener('click', async () => {
  await api('/api/demo/clear', { method: 'POST' });
  await refreshAll();
});

document.getElementById('reseed-demo-btn').addEventListener('click', async () => {
  await api('/api/demo/seed', { method: 'POST' });
  await refreshAll();
});

document.getElementById('modal-close').addEventListener('click', () => {
  document.getElementById('detail-modal').classList.add('hidden');
});
document.querySelector('.modal-backdrop').addEventListener('click', () => {
  document.getElementById('detail-modal').classList.add('hidden');
});

refreshActive();
setInterval(() => {
  if (!state.staticBundle && !state.shardedOverview) refreshActive();
}, 60000);
