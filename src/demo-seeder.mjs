import { fileURLToPath } from 'node:url';
import { loadConfig } from './config.mjs';
import { WarDatabase } from './db.mjs';

function makeTag(seed) {
  const chars = '0289PYLQGRJCUV';
  let out = '#';
  let n = seed + 100000;
  for (let i = 0; i < 7; i += 1) {
    out += chars[n % chars.length];
    n = Math.floor(n / chars.length) + i * 7 + 3;
  }
  return out;
}

function buildRoster(bdSpec, seedBase, isStrongDefense) {
  // bdSpec e.g. [[17, 5], [16, 5], [15, 5]]
  const members = [];
  let pos = 1;
  for (const [th, count] of bdSpec) {
    for (let i = 0; i < count; i += 1) {
      const triple1 = isStrongDefense ? 3 : pos % 3 === 0 ? 2 : 3;
      const triple2 = isStrongDefense ? (pos % 4 === 0 ? 2 : 3) : 2;
      const gotTripled = isStrongDefense ? pos > Math.ceil(count * 0.5) && pos % 2 === 0 : pos <= 12;

      members.push({
        tag: makeTag(seedBase * 100 + pos),
        name: `Player_${th}_${pos}`,
        mapPosition: pos,
        townhallLevel: th,
        attacks: [
          { stars: triple1, destructionPercentage: triple1 === 3 ? 100 : 88 },
          { stars: triple2, destructionPercentage: triple2 === 3 ? 100 : 84 },
        ],
        bestOpponentAttack: {
          stars: gotTripled ? 3 : 2,
          destructionPercentage: gotTripled ? 100 : 86 + (pos % 11),
        },
      });
      pos += 1;
    }
  }
  return members;
}

export function seedDemoDatabase(db, { force = false } = {}) {
  const existingWars = db.db.prepare('SELECT COUNT(*) AS cnt FROM wars').get().cnt;
  if (existingWars > 0 && !force) return false;

  if (force) {
    db.clearDemoData();
  }

  const demoClans = [
    { tag: '#2PP0ALPHA', name: 'Apex Defense IT', level: 26, loc: 'Italy', bd: [[17, 6], [16, 6], [15, 3]], tier: 'elite' },
    { tag: '#9VQ0TITAN', name: 'Titan Anchors', level: 24, loc: 'Germany', bd: [[17, 5], [16, 5], [15, 3], [13, 2]], tier: 'elite' },
    { tag: '#8LR0NOVA', name: 'Nova Perfecta', level: 28, loc: 'United States', bd: [[17, 15]], tier: 'tie_prone' },
    { tag: '#Q880STORM', name: 'Storm Breakers', level: 21, loc: 'Italy', bd: [[17, 4], [16, 6], [15, 5]], tier: 'strong' },
    { tag: '#P220VALKY', name: 'Valkyrie Elite', level: 23, loc: 'Japan', bd: [[17, 5], [16, 7], [15, 3]], tier: 'strong' },
    { tag: '#L770IRON', name: 'Iron Bastion', level: 22, loc: 'Brazil', bd: [[17, 3], [16, 5], [15, 5], [14, 2]], tier: 'mid' },
    { tag: '#C550SHADOW', name: 'Shadow Roster', level: 19, loc: 'India', bd: [[17, 10]], tier: 'tie_prone' },
    { tag: '#G440BLITZ', name: 'Blitz 10v10', level: 25, loc: 'United States', bd: [[17, 4], [16, 4], [14, 2]], tier: 'elite' },
    { tag: '#K330PHANT', name: 'Phantom Core', level: 20, loc: 'Indonesia', bd: [[17, 4], [16, 4], [15, 2]], tier: 'mid' },
    { tag: '#R110AEGIS', name: 'Aegis Zero-Tie', level: 27, loc: 'Italy', bd: [[17, 8], [16, 8], [15, 4]], tier: 'elite' },
    { tag: '#M990OMEGA', name: 'Omega Challengers', level: 18, loc: 'France', bd: [[16, 6], [15, 6], [14, 3]], tier: 'weak' },
    { tag: '#V660SPARK', name: 'Spark Legends', level: 21, loc: 'Spain', bd: [[17, 5], [16, 5], [15, 5]], tier: 'mid' },
  ];

  for (const c of demoClans) {
    db.enqueueClan(c.tag, {
      name: c.name,
      clanLevel: c.level,
      locationName: c.loc,
      warFrequency: 'always',
      isWarLogPublic: true,
      members: 45,
      discoveredFrom: 'demo_seed',
      discoveryDepth: 0,
      isDemo: true,
    });
  }

  const now = Date.now();
  let warCounter = 1;

  // Generate 75 realistic ended regular wars + 3 live inWar matches
  for (let i = 0; i < demoClans.length; i += 1) {
    const clanA = demoClans[i];
    const teamSize = clanA.bd.reduce((s, [, cnt]) => s + cnt, 0);

    // Pair with clans of same teamSize
    const compatible = demoClans.filter(
      (c, idx) => idx !== i && c.bd.reduce((s, [, cnt]) => s + cnt, 0) === teamSize
    );

    for (let w = 0; w < 14; w += 1) {
      const clanB = compatible[(w + i) % compatible.length];
      if (!clanB) continue;

      const hoursAgo = 48 * (w + 1) + i * 3;
      const endMs = now - hoursAgo * 3600 * 1000;
      const startMs = endMs - 24 * 3600 * 1000;
      const prepMs = startMs - 23 * 3600 * 1000;

      const maxStars = teamSize * 3;
      let starsA = maxStars;
      let destA = 100;
      let starsB = maxStars;
      let destB = 100;

      // Simulate realistic outcomes:
      // - 'tie_prone' full-TH17 clans hit 100% vs 100% ties often (which count as LOSS!)
      // - 'elite' spread/defense-focused clans win outright (e.g. 45 vs 43 stars or 99.2% vs 97.4%)
      if (clanA.tier === 'elite' && clanB.tier !== 'elite') {
        starsA = maxStars;
        destA = 100;
        starsB = maxStars - (1 + ((w + i) % 3));
        destB = Number((94.2 + ((w * 3) % 5)).toFixed(1));
      } else if (clanA.tier === 'tie_prone' && clanB.tier === 'tie_prone') {
        starsA = maxStars;
        destA = 100;
        starsB = maxStars;
        destB = 100;
      } else if (clanA.tier === 'elite' && clanB.tier === 'elite') {
        if ((w + i) % 4 === 0) {
          starsA = maxStars;
          destA = 100;
          starsB = maxStars;
          destB = 100;
        } else {
          starsA = maxStars - (w % 2);
          destA = w % 2 === 0 ? 100 : 98.7;
          starsB = maxStars - 1 - (w % 2);
          destB = 96.4;
        }
      } else if (clanA.tier === 'weak') {
        starsA = maxStars - 4;
        destA = 91.5;
        starsB = maxStars - 1;
        destB = 98.1;
      } else {
        const aBetter = (w + i) % 3 !== 0;
        starsA = aBetter ? maxStars - 1 : maxStars - 3;
        destA = aBetter ? 98.6 : 93.4;
        starsB = aBetter ? maxStars - 2 : maxStars - 1;
        destB = aBetter ? 95.8 : 98.2;
      }

      const membersA = buildRoster(clanA.bd, warCounter * 2, clanA.tier === 'elite');
      const membersB = buildRoster(clanB.bd, warCounter * 2 + 1, clanB.tier === 'elite');

      db.upsertWarFromPayload(
        {
          state: 'warEnded',
          teamSize,
          attacksPerMember: 2,
          battleModifier: 'NONE',
          preparationStartTime: new Date(prepMs).toISOString(),
          startTime: new Date(startMs).toISOString(),
          endTime: new Date(endMs).toISOString(),
          clan: {
            tag: clanA.tag,
            name: clanA.name,
            clanLevel: clanA.level,
            stars: starsA,
            destructionPercentage: destA,
            attacks: teamSize * 2,
            members: membersA,
          },
          opponent: {
            tag: clanB.tag,
            name: clanB.name,
            clanLevel: clanB.level,
            stars: starsB,
            destructionPercentage: destB,
            attacks: teamSize * 2,
            members: membersB,
          },
        },
        { isDemo: true, verifiedRegular: true }
      );
      warCounter += 1;
    }
  }

  // Add 2 live wars in progress
  const livePairs = [
    [demoClans[0], demoClans[3]],
    [demoClans[7], demoClans[8]],
  ];
  for (let k = 0; k < livePairs.length; k += 1) {
    const [a, b] = livePairs[k];
    const teamSize = a.bd.reduce((s, [, cnt]) => s + cnt, 0);
    const startMs = now - 8 * 3600 * 1000;
    const prepMs = startMs - 23 * 3600 * 1000;
    const endMs = startMs + 24 * 3600 * 1000;

    db.upsertWarFromPayload(
      {
        state: 'inWar',
        teamSize,
        attacksPerMember: 2,
        battleModifier: 'NONE',
        preparationStartTime: new Date(prepMs).toISOString(),
        startTime: new Date(startMs).toISOString(),
        endTime: new Date(endMs).toISOString(),
        clan: {
          tag: a.tag,
          name: a.name,
          clanLevel: a.level,
          stars: teamSize * 2 + 4,
          destructionPercentage: 78.4,
          attacks: Math.floor(teamSize * 1.4),
          members: buildRoster(a.bd, 900 + k, true),
        },
        opponent: {
          tag: b.tag,
          name: b.name,
          clanLevel: b.level,
          stars: teamSize * 2 + 1,
          destructionPercentage: 72.1,
          attacks: Math.floor(teamSize * 1.3),
          members: buildRoster(b.bd, 950 + k, false),
        },
      },
      { isDemo: true }
    );
  }

  db.setMeta('demo_mode', 'true');
  db.logEvent('info', 'Dataset Demo caricato: esplora subito la classifica Strict Win Rate e il BD Meta Analyzer.');
  return true;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cfg = loadConfig();
  const db = new WarDatabase(cfg.dbPath);
  seedDemoDatabase(db, { force: process.argv.includes('--force') });
  console.log(`Demo data seeded in ${cfg.dbPath}`);
  db.close();
}
