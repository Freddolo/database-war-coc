import crypto from 'node:crypto';

/**
 * Normalizes a Clash of Clans tag (clan or player) to uppercase with leading '#'.
 * @param {string} tag
 * @returns {string}
 */
export function normalizeTag(tag) {
  if (!tag || typeof tag !== 'string') return '';
  const cleaned = tag.trim().toUpperCase().replace(/[^A-Z0-9#]/g, '');
  if (!cleaned) return '';
  return cleaned.startsWith('#') ? cleaned : `#${cleaned}`;
}

/**
 * Parses Supercell compact ISO timestamps like "20261214T183000.000Z" into ISO-8601 strings.
 * Also accepts standard ISO-8601 strings.
 * @param {string | undefined | null} value
 * @returns {string | null}
 */
export function parseCocTimestamp(value) {
  if (!value || typeof value !== 'string') return null;
  const compact = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(?:\.(\d{3}))?Z$/.exec(value.trim());
  if (compact) {
    const [, y, m, d, hh, mm, ss, ms = '000'] = compact;
    return `${y}-${m}-${d}T${hh}:${mm}:${ss}.${ms}Z`;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/**
 * Builds a deterministic war UID independent of which side observed the war.
 * @param {string} tagA
 * @param {string} tagB
 * @param {string} prepStartIso
 * @returns {string}
 */
export function computeWarUid(tagA, tagB, prepStartIso) {
  const [first, second] = [normalizeTag(tagA), normalizeTag(tagB)].sort();
  const minuteBucket = prepStartIso ? prepStartIso.slice(0, 16) : 'unknown';
  const raw = `${first}|${second}|${minuteBucket}`;
  return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 24);
}

/**
 * Classifies a war payload from /currentwar into 'regular' | 'friendly' | 'cwl'.
 * Regular matchmaking wars always have 2 attacks per member, NONE modifier,
 * ~23h-24h preparation, and ~24h battle day.
 * @param {object} war
 */
export function classifyWar(war) {
  const prepIso = parseCocTimestamp(war.preparationStartTime);
  const startIso = parseCocTimestamp(war.startTime);
  const endIso = parseCocTimestamp(war.endTime);

  const prepSeconds = prepIso && startIso
    ? Math.max(0, Math.round((new Date(startIso).getTime() - new Date(prepIso).getTime()) / 1000))
    : 0;
  const battleSeconds = startIso && endIso
    ? Math.max(0, Math.round((new Date(endIso).getTime() - new Date(startIso).getTime()) / 1000))
    : 0;

  const attacksPerMember = Number(war.attacksPerMember || 2);
  const battleModifier = String(war.battleModifier || 'NONE').toUpperCase();

  let warType = 'regular';
  if (attacksPerMember === 1) {
    warType = 'cwl';
  } else if (battleModifier !== 'NONE') {
    warType = 'friendly';
  } else if (prepSeconds > 0 && (prepSeconds < 21 * 3600 || prepSeconds > 25 * 3600)) {
    // Standard regular wars have ~23h (or 24h) prep; friendly wars use custom prep times.
    warType = 'friendly';
  } else if (battleSeconds > 0 && (battleSeconds < 22 * 3600 || battleSeconds > 25 * 3600)) {
    warType = 'friendly';
  }

  return {
    warType,
    prepIso,
    startIso,
    endIso,
    prepSeconds,
    battleSeconds,
    attacksPerMember,
    battleModifier,
  };
}

/**
 * Evaluates the war outcome using the strict rule:
 * Any tie (including 100% vs 100%) has isStrictWin = 0 (counted as a loss).
 */
export function evaluateStrictResult(clanStars, clanDestruction, oppStars, oppDestruction, teamSize, state) {
  const maxStars = Number(teamSize || 0) * 3;
  const eps = 0.005;
  const destDiff = Number(clanDestruction || 0) - Number(oppDestruction || 0);

  const isTie = clanStars === oppStars && Math.abs(destDiff) <= eps;
  const isPerfectTie =
    isTie &&
    maxStars > 0 &&
    clanStars === maxStars &&
    Math.abs(Number(clanDestruction || 0) - 100) <= eps;

  if (state !== 'warEnded') {
    return {
      rawResult: 'pending',
      isStrictWin: 0,
      isTie: false,
      isPerfectTie: false,
    };
  }

  let rawResult = 'loss';
  if (clanStars > oppStars || (clanStars === oppStars && destDiff > eps)) {
    rawResult = 'win';
  } else if (isTie) {
    rawResult = 'tie';
  }

  return {
    rawResult,
    isStrictWin: rawResult === 'win' ? 1 : 0,
    isTie,
    isPerfectTie,
  };
}

/**
 * Extracts Town Hall breakdown signature, spread, archetype, and attack/defense stats
 * from a clan's war member array.
 * @param {Array<object>} members
 */
export function extractBreakdown(members = []) {
  const counts = {};
  let sumTh = 0;
  let topTh = 0;
  let bottomTh = 99;
  let threeStarAttacks = 0;
  let totalAttackEvents = 0;
  let defensesHeld = 0;

  for (const m of members) {
    const th = Number(m.townhallLevel || m.townHallLevel || 0);
    if (th > 0) {
      counts[th] = (counts[th] || 0) + 1;
      sumTh += th;
      if (th > topTh) topTh = th;
      if (th < bottomTh) bottomTh = th;
    }

    const attacks = Array.isArray(m.attacks) ? m.attacks : [];
    for (const atk of attacks) {
      totalAttackEvents += 1;
      if (Number(atk.stars || 0) === 3) threeStarAttacks += 1;
    }

    const bestOppStars = m.bestOpponentAttack ? Number(m.bestOpponentAttack.stars || 0) : 0;
    if (bestOppStars < 3) {
      defensesHeld += 1;
    }
  }

  if (bottomTh === 99) bottomTh = 0;

  const sortedThs = Object.keys(counts)
    .map(Number)
    .sort((a, b) => b - a);

  const bdSignature = sortedThs.map((th) => `TH${th}:${counts[th]}`).join(' | ');
  const totalSlots = members.length;
  const avgTh = totalSlots > 0 ? Number((sumTh / totalSlots).toFixed(2)) : 0;
  const thSpread = topTh > 0 && bottomTh > 0 ? topTh - bottomTh : 0;

  let lineupArchetype = 'Unknown';
  if (totalSlots > 0) {
    if (thSpread === 0) lineupArchetype = `Full TH${topTh}`;
    else if (thSpread === 1) lineupArchetype = `Tight (Spread 1)`;
    else if (thSpread <= 3) lineupArchetype = `Balanced (Spread ${thSpread})`;
    else lineupArchetype = `Anchor / Mixed (Spread ${thSpread})`;
  }

  return {
    bdSignature,
    thCounts: counts,
    topTh,
    bottomTh,
    avgTh,
    thSpread,
    lineupArchetype,
    threeStarAttacks,
    totalAttackEvents,
    defensesHeld,
    totalSlots,
  };
}

/**
 * Computes Wilson score lower bound (0..100) to rank clans fairly by both
 * strict win-rate and sample size.
 * @param {number} wins
 * @param {number} total
 * @param {number} z
 * @returns {number}
 */
export function wilsonLowerBound(wins, total, z = 1.96) {
  if (!total || total <= 0) return 0;
  const p = Math.max(0, Math.min(1, wins / total));
  const z2 = z * z;
  const denom = 1 + z2 / total;
  const center = p + z2 / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p) + z2 / (4 * total)) / total);
  return Number((((center - margin) / denom) * 100).toFixed(2));
}

/**
 * Parses search queries like "th19:23 th18:2", "th19:20+", "th19>=15", or "Dream th19:1".
 * @param {string} rawQuery
 */
export function parseLeaderboardSearch(rawQuery = '') {
  const tokens = String(rawQuery || '')
    .trim()
    .split(/[\s,]+/)
    .filter(Boolean);

  const thFilters = [];
  const textTerms = [];

  for (const token of tokens) {
    // Matches: th19:23, th19:23+, th19>=23, th19<=5, th19=10, 19:23
    const m = /^(?:th)?(\d{1,2})\s*(>=|<=|=|:)\s*(\d+)(\+)?$/i.exec(token);
    if (m) {
      const th = Number(m[1]);
      let op = m[2] === ':' || m[2] === '=' ? 'eq' : m[2] === '>=' ? 'gte' : 'lte';
      if (m[4] === '+') op = 'gte';
      const count = Number(m[3]);
      if (th >= 1 && th <= 30) {
        thFilters.push({ th, op, count });
        continue;
      }
    }
    textTerms.push(token.toLowerCase());
  }

  return { thFilters, textTerms };
}

/**
 * Parses a bdSignature like "TH19:23 | TH18:2" into { 19: 23, 18: 2 }.
 * @param {string} bdSignature
 */
export function parseBdSignature(bdSignature = '') {
  const map = {};
  if (!bdSignature || typeof bdSignature !== 'string') return map;
  for (const part of bdSignature.split('|')) {
    const m = /TH(\d+)\s*:\s*(\d+)/i.exec(part.trim());
    if (m) {
      map[Number(m[1])] = Number(m[2]);
    }
  }
  return map;
}

/**
 * Checks whether a clan row matches parsed TH filters + text terms.
 */
export function matchesLeaderboardFilters(clanRow, { thFilters = [], textTerms = [] }) {
  if (thFilters.length > 0) {
    const bdMap = parseBdSignature(clanRow.primary_bd);
    if (Object.keys(bdMap).length === 0) return false;
    for (const f of thFilters) {
      const actual = bdMap[f.th] || 0;
      if (f.op === 'eq' && actual !== f.count) return false;
      if (f.op === 'gte' && actual < f.count) return false;
      if (f.op === 'lte' && actual > f.count) return false;
    }
  }

  if (textTerms.length > 0) {
    const hay = `${clanRow.clan_name || ''} ${clanRow.clan_tag || ''} ${clanRow.primary_bd || ''} ${clanRow.location_name || ''}`.toLowerCase();
    for (const term of textTerms) {
      if (!hay.includes(term)) return false;
    }
  }

  return true;
}

function pctBucket(count, teamSize) {
  if (!count || count <= 0 || !teamSize) return '0';
  const pct = (count / teamSize) * 100;
  if (pct >= 99.9) return '100';
  if (pct >= 86) return '86-99';
  if (pct >= 61) return '61-85';
  if (pct >= 36) return '36-60';
  if (pct >= 16) return '16-35';
  return '1-15';
}

export function getMacroArchetype(spread) {
  const s = Number(spread || 0);
  if (s === 0) return 'Full TH Unico (Spread 0)';
  if (s <= 2) return 'Stacco Stretto (1–2 TH)';
  if (s <= 5) return 'Bilanciato (3–5 TH)';
  return 'Con Ancore / Misto (6+ TH)';
}

/**
 * Aggregates raw exact breakdown rows into either:
 * - 'cluster': merges small TH count variations into strategic BD families
 * - 'top2': merges by exact Top-1 & Top-2 TH counts, ignoring lower filler tail
 * - 'exact': keeps exact bd_signature
 */
export function groupBreakdownRows(rows = [], mode = 'cluster') {
  if (mode === 'exact') {
    return rows.map((r) => ({
      ...r,
      macro_archetype: getMacroArchetype(r.avg_spread ?? r.th_spread),
      variants_count: 1,
      examples: [],
    }));
  }

  const groups = new Map();

  for (const r of rows) {
    const map = parseBdSignature(r.bd_signature);
    const ths = Object.keys(map).map(Number).sort((a, b) => b - a);
    const top = ths[0] || 0;
    const subTh = top > 1 ? top - 1 : 0;

    let cTop = 0;
    let cSub = 0;
    let cMid = 0;
    let cLow = 0;

    for (const [thStr, cnt] of Object.entries(map)) {
      const th = Number(thStr);
      const diff = top - th;
      if (diff === 0) cTop += cnt;
      else if (diff === 1) cSub += cnt;
      else if (diff <= 3) cMid += cnt;
      else cLow += cnt;
    }

    let key;
    if (mode === 'top2') {
      const tail = r.team_size - cTop - cSub;
      key = `${r.team_size}|TH${top}:${cTop}|TH${subTh}:${cSub}|TAIL:${tail > 0 ? 'mix' : '0'}`;
    } else {
      key = `${r.team_size}|TH${top}:${pctBucket(cTop, r.team_size)}|Sub:${pctBucket(cSub, r.team_size)}|Mid:${pctBucket(cMid, r.team_size)}|Low:${pctBucket(cLow, r.team_size)}`;
    }

    let g = groups.get(key);
    if (!g) {
      g = {
        team_size: r.team_size,
        top_th: top,
        sub_th: subTh,
        mode,
        sample_wars: 0,
        unique_clans_sum: 0,
        strict_wins: 0,
        perfect_ties: 0,
        outright_losses: 0,
        three_star_attacks: 0,
        total_attack_events: 0,
        defenses_held: 0,
        total_slots: 0,
        weighted_th_sum: 0,
        weighted_spread_sum: 0,
        minTop: cTop,
        maxTop: cTop,
        minSub: cSub,
        maxSub: cSub,
        minMid: cMid,
        maxMid: cMid,
        minLow: cLow,
        maxLow: cLow,
        variants: [],
      };
      groups.set(key, g);
    }

    const w = Number(r.sample_wars || 0);
    g.sample_wars += w;
    g.unique_clans_sum += Number(r.unique_clans || 0);
    g.strict_wins += Number(r.strict_wins || 0);
    g.perfect_ties += Number(r.perfect_ties || 0);
    g.outright_losses += Number(r.outright_losses || 0);
    g.three_star_attacks += Number(r.three_star_attacks || 0);
    g.total_attack_events += Number(r.total_attack_events || 0);
    g.defenses_held += Number(r.defenses_held || 0);
    g.total_slots += Number(r.total_slots || 0);
    g.weighted_th_sum += Number(r.avg_th || 0) * w;
    g.weighted_spread_sum += Number(r.avg_spread ?? r.th_spread ?? 0) * w;

    g.minTop = Math.min(g.minTop, cTop);
    g.maxTop = Math.max(g.maxTop, cTop);
    g.minSub = Math.min(g.minSub, cSub);
    g.maxSub = Math.max(g.maxSub, cSub);
    g.minMid = Math.min(g.minMid, cMid);
    g.maxMid = Math.max(g.maxMid, cMid);
    g.minLow = Math.min(g.minLow, cLow);
    g.maxLow = Math.max(g.maxLow, cLow);
    g.variants.push({ bd: r.bd_signature, wars: w });
  }

  const fmtRange = (min, max) => (min === max ? `${min}` : `${min}–${max}`);

  return [...groups.values()]
    .map((g) => {
      const avgTh = g.sample_wars > 0 ? Number((g.weighted_th_sum / g.sample_wars).toFixed(2)) : 0;
      const avgSpread = g.sample_wars > 0 ? Number((g.weighted_spread_sum / g.sample_wars).toFixed(1)) : 0;
      const parts = [`TH${g.top_th}:${fmtRange(g.minTop, g.maxTop)}`];
      if (g.maxSub > 0) parts.push(`TH${g.sub_th}:${fmtRange(g.minSub, g.maxSub)}`);
      if (mode === 'top2') {
        const tailMax = g.maxMid + g.maxLow;
        if (tailMax > 0) parts.push(`Coda(≤TH${g.top_th - 2}):${fmtRange(g.minMid + g.minLow, tailMax)}`);
      } else {
        if (g.maxMid > 0) parts.push(`Mid:${fmtRange(g.minMid, g.maxMid)}`);
        if (g.maxLow > 0) parts.push(`Ancore:${fmtRange(g.minLow, g.maxLow)}`);
      }

      g.variants.sort((a, b) => b.wars - a.wars);
      const strictWinRate = g.sample_wars > 0 ? Number(((g.strict_wins / g.sample_wars) * 100).toFixed(1)) : 0;
      const perfectTieRate = g.sample_wars > 0 ? Number(((g.perfect_ties / g.sample_wars) * 100).toFixed(1)) : 0;

      return {
        team_size: g.team_size,
        bd_signature: parts.join(' | '),
        lineup_archetype: getMacroArchetype(avgSpread),
        macro_archetype: getMacroArchetype(avgSpread),
        avg_th: avgTh,
        avg_spread: avgSpread,
        sample_wars: g.sample_wars,
        unique_clans: g.unique_clans_sum,
        variants_count: g.variants.length,
        examples: g.variants.slice(0, 3).map((v) => v.bd),
        strict_wins: g.strict_wins,
        perfect_ties: g.perfect_ties,
        outright_losses: g.outright_losses,
        strict_win_rate_pct: strictWinRate,
        perfect_tie_rate_pct: perfectTieRate,
        wilson_score: wilsonLowerBound(g.strict_wins, g.sample_wars),
        three_star_rate_pct:
          g.total_attack_events > 0 ? Number(((g.three_star_attacks / g.total_attack_events) * 100).toFixed(1)) : 0,
        defense_hold_rate_pct:
          g.total_slots > 0 ? Number(((g.defenses_held / g.total_slots) * 100).toFixed(1)) : 0,
      };
    })
    .sort((a, b) => b.wilson_score - a.wilson_score || b.sample_wars - a.sample_wars);
}

/**
 * Summarizes raw archetype rows into 4 clean Italian macro-archetypes.
 */
export function summarizeMacroArchetypes(rawArchetypes = []) {
  const order = [
    'Full TH Unico (Spread 0)',
    'Stacco Stretto (1–2 TH)',
    'Bilanciato (3–5 TH)',
    'Con Ancore / Misto (6+ TH)',
  ];
  const map = new Map();

  for (const r of rawArchetypes) {
    const m = /Spread\s+(\d+)/i.exec(r.lineup_archetype || '');
    const spread = m ? Number(m[1]) : 0;
    const macro = getMacroArchetype(spread);

    let g = map.get(macro);
    if (!g) {
      g = {
        lineup_archetype: macro,
        sample_wars: 0,
        strict_wins: 0,
        perfect_ties: 0,
        defenses_held: 0,
        total_slots: 0,
      };
      map.set(macro, g);
    }
    g.sample_wars += Number(r.sample_wars || 0);
    g.strict_wins += Number(r.strict_wins || 0);
    g.perfect_ties += Number(r.perfect_ties || 0);
    g.defenses_held += Number(r.defenses_held || 0);
    g.total_slots += Number(r.total_slots || 0);
  }

  return [...map.values()]
    .map((g) => ({
      ...g,
      strict_win_rate_pct: g.sample_wars > 0 ? Number(((g.strict_wins / g.sample_wars) * 100).toFixed(1)) : 0,
      perfect_tie_rate_pct: g.sample_wars > 0 ? Number(((g.perfect_ties / g.sample_wars) * 100).toFixed(1)) : 0,
      defense_hold_rate_pct: g.total_slots > 0 ? Number(((g.defenses_held / g.total_slots) * 100).toFixed(1)) : 0,
    }))
    .sort((a, b) => order.indexOf(a.lineup_archetype) - order.indexOf(b.lineup_archetype));
}


