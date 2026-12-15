import assert from 'node:assert/strict';
import test from 'node:test';
import {
  classifyWar,
  computeWarUid,
  evaluateStrictResult,
  extractBreakdown,
  groupBreakdownRows,
  matchesLeaderboardFilters,
  normalizeTag,
  parseCocTimestamp,
  parseLeaderboardSearch,
  summarizeMacroArchetypes,
  wilsonLowerBound,
} from '../src/war-classifier.mjs';

test('normalizeTag cleans and uppercases clan/player tags', () => {
  assert.equal(normalizeTag(' 2pp0v88jc '), '#2PP0V88JC');
  assert.equal(normalizeTag('#abc-123'), '#ABC123');
});

test('parseCocTimestamp parses compact Supercell timestamps', () => {
  assert.equal(parseCocTimestamp('20261214T183000.000Z'), '2026-12-14T18:30:00.000Z');
  assert.equal(parseCocTimestamp('2026-12-14T18:30:00.000Z'), '2026-12-14T18:30:00.000Z');
});

test('classifyWar distinguishes regular matchmaking wars from friendly and CWL', () => {
  const regular = classifyWar({
    attacksPerMember: 2,
    battleModifier: 'NONE',
    preparationStartTime: '20261212T100000.000Z',
    startTime: '20261213T090000.000Z', // 23h prep
    endTime: '20261214T090000.000Z',   // 24h battle
  });
  assert.equal(regular.warType, 'regular');

  const friendlyShortPrep = classifyWar({
    attacksPerMember: 2,
    battleModifier: 'NONE',
    preparationStartTime: '20261213T080000.000Z',
    startTime: '20261213T090000.000Z', // 1h prep
    endTime: '20261214T090000.000Z',
  });
  assert.equal(friendlyShortPrep.warType, 'friendly');

  const friendlyHardMode = classifyWar({
    attacksPerMember: 2,
    battleModifier: 'HARD_MODE',
    preparationStartTime: '20261212T100000.000Z',
    startTime: '20261213T090000.000Z',
    endTime: '20261214T090000.000Z',
  });
  assert.equal(friendlyHardMode.warType, 'friendly');

  const cwl = classifyWar({
    attacksPerMember: 1,
    battleModifier: 'NONE',
    preparationStartTime: '20261212T100000.000Z',
    startTime: '20261213T100000.000Z',
    endTime: '20261214T100000.000Z',
  });
  assert.equal(cwl.warType, 'cwl');
});

test('evaluateStrictResult treats 100%-100% ties and all ties as loss (isStrictWin = 0)', () => {
  const perfectTie = evaluateStrictResult(45, 100, 45, 100, 15, 'warEnded');
  assert.equal(perfectTie.rawResult, 'tie');
  assert.equal(perfectTie.isTie, true);
  assert.equal(perfectTie.isPerfectTie, true);
  assert.equal(perfectTie.isStrictWin, 0);

  const partialTie = evaluateStrictResult(42, 96.4, 42, 96.4, 15, 'warEnded');
  assert.equal(partialTie.rawResult, 'tie');
  assert.equal(partialTie.isPerfectTie, false);
  assert.equal(partialTie.isStrictWin, 0);

  const destWin = evaluateStrictResult(44, 99.1, 44, 98.4, 15, 'warEnded');
  assert.equal(destWin.rawResult, 'win');
  assert.equal(destWin.isStrictWin, 1);
});

test('computeWarUid is symmetric between clan and opponent', () => {
  const uid1 = computeWarUid('#AAA', '#BBB', '2026-12-12T10:00:00.000Z');
  const uid2 = computeWarUid('#BBB', '#AAA', '2026-12-12T10:00:00.000Z');
  assert.equal(uid1, uid2);
});

test('extractBreakdown summarizes TH distribution and defense holds', () => {
  const bd = extractBreakdown([
    { tag: '#P1', townhallLevel: 17, attacks: [{ stars: 3 }, { stars: 2 }], bestOpponentAttack: { stars: 2 } },
    { tag: '#P2', townhallLevel: 17, attacks: [{ stars: 3 }, { stars: 3 }], bestOpponentAttack: { stars: 3 } },
    { tag: '#P3', townhallLevel: 15, attacks: [{ stars: 2 }], bestOpponentAttack: { stars: 3 } },
  ]);
  assert.equal(bd.bdSignature, 'TH17:2 | TH15:1');
  assert.equal(bd.topTh, 17);
  assert.equal(bd.bottomTh, 15);
  assert.equal(bd.thSpread, 2);
  assert.equal(bd.threeStarAttacks, 3);
  assert.equal(bd.totalAttackEvents, 5);
  assert.equal(bd.defensesHeld, 1);
});

test('wilsonLowerBound penalizes tiny sample sizes compared to large proven records', () => {
  const tiny = wilsonLowerBound(2, 2);
  const proven = wilsonLowerBound(38, 40);
  assert.ok(proven > tiny);
});

test('parseLeaderboardSearch and matchesLeaderboardFilters match exact TH counts without substring collisions', () => {
  const row23 = { clan_name: 'Elite', clan_tag: '#E23', primary_bd: 'TH19:23 | TH18:2' };
  const row2 = { clan_name: 'Small', clan_tag: '#S2', primary_bd: 'TH19:2 | TH18:8' };

  const q2 = parseLeaderboardSearch('th19:2');
  assert.equal(matchesLeaderboardFilters(row2, q2), true);
  assert.equal(matchesLeaderboardFilters(row23, q2), false);

  const q23Combo = parseLeaderboardSearch('th19:23 th18:2');
  assert.equal(matchesLeaderboardFilters(row23, q23Combo), true);
  assert.equal(matchesLeaderboardFilters(row2, q23Combo), false);

  const qMin = parseLeaderboardSearch('th19:20+');
  assert.equal(matchesLeaderboardFilters(row23, qMin), true);
  assert.equal(matchesLeaderboardFilters(row2, qMin), false);
});

test('groupBreakdownRows clusters minor TH variations and summarizes 4 macro-archetypes', () => {
  const raw = [
    {
      team_size: 25,
      bd_signature: 'TH19:23 | TH18:2',
      avg_th: 18.92,
      avg_spread: 1,
      sample_wars: 3,
      unique_clans: 2,
      strict_wins: 2,
      perfect_ties: 1,
      outright_losses: 0,
      three_star_attacks: 80,
      total_attack_events: 100,
      defenses_held: 10,
      total_slots: 75,
    },
    {
      team_size: 25,
      bd_signature: 'TH19:22 | TH18:3',
      avg_th: 18.88,
      avg_spread: 1,
      sample_wars: 2,
      unique_clans: 2,
      strict_wins: 1,
      perfect_ties: 0,
      outright_losses: 1,
      three_star_attacks: 50,
      total_attack_events: 80,
      defenses_held: 8,
      total_slots: 50,
    },
  ];

  const clustered = groupBreakdownRows(raw, 'cluster');
  assert.equal(clustered.length, 1);
  assert.equal(clustered[0].sample_wars, 5);
  assert.equal(clustered[0].variants_count, 2);
  assert.equal(clustered[0].bd_signature, 'TH19:22–23 | TH18:2–3');
  assert.equal(clustered[0].strict_win_rate_pct, 60);

  const top2 = groupBreakdownRows(raw, 'top2');
  assert.equal(top2.length, 2);

  const macros = summarizeMacroArchetypes([
    { lineup_archetype: 'Anchor / Mixed (Spread 6)', sample_wars: 10, strict_wins: 5, perfect_ties: 1, defenses_held: 20, total_slots: 100 },
    { lineup_archetype: 'Anchor / Mixed (Spread 12)', sample_wars: 10, strict_wins: 6, perfect_ties: 2, defenses_held: 30, total_slots: 100 },
    { lineup_archetype: 'Full TH19', sample_wars: 10, strict_wins: 2, perfect_ties: 6, defenses_held: 5, total_slots: 100 },
  ]);
  assert.equal(macros.length, 2);
  assert.equal(macros[0].lineup_archetype, 'Full TH Unico (Spread 0)');
  assert.equal(macros[1].lineup_archetype, 'Con Ancore / Misto (6+ TH)');
  assert.equal(macros[1].sample_wars, 20);
});
