import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  classifyWar,
  computeWarUid,
  evaluateStrictResult,
  extractBreakdown,
  matchesLeaderboardFilters,
  normalizeTag,
  parseCocTimestamp,
  parseLeaderboardSearch,
  wilsonLowerBound,
} from './war-classifier.mjs';

export class WarDatabase {
  constructor(dbPath, { retentionDays = 180, maxSnowballClans = 25000 } = {}) {
    this.dbPath = dbPath;
    this.retentionDays = Math.max(1, Number(retentionDays || 180));
    this.maxSnowballClans = Math.max(0, Number(maxSnowballClans ?? 25000));
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.db.exec('PRAGMA synchronous = NORMAL;');
    this.db.exec('PRAGMA cache_size = -64000;');
    this.db.exec('PRAGMA temp_store = MEMORY;');
    this._cache = new Map();
    this.initSchema();
  }

  invalidateCache() {
    this._cache.clear();
  }

  cached(key, ttlMs, computeFn) {
    const now = Date.now();
    const hit = this._cache.get(key);
    if (hit && now - hit.ts < ttlMs) {
      return hit.value;
    }
    const value = computeFn();
    this._cache.set(key, { ts: now, value });
    if (this._cache.size > 40) {
      const oldestKey = this._cache.keys().next().value;
      this._cache.delete(oldestKey);
    }
    return value;
  }

  getTrackedClanCount() {
    return this.db
      .prepare("SELECT COUNT(*) AS cnt FROM clans WHERE is_demo = 0 AND next_check_at < '9999-01-01'")
      .get().cnt;
  }

  isSnowballCapReached() {
    return this.maxSnowballClans > 0 && this.getTrackedClanCount() >= this.maxSnowballClans;
  }

  getRetentionCutoffIso() {
    return new Date(Date.now() - this.retentionDays * 24 * 3600 * 1000).toISOString();
  }

  isWithinRetention(isoTimestamp) {
    if (!isoTimestamp) return false;
    const ms = new Date(isoTimestamp).getTime();
    if (Number.isNaN(ms)) return false;
    return ms >= Date.now() - this.retentionDays * 24 * 3600 * 1000;
  }

  pruneExpiredWars() {
    const cutoffIso = this.getRetentionCutoffIso();
    const res = this.db.prepare('DELETE FROM wars WHERE end_time < ?').run(cutoffIso);
    if (res.changes > 0) this.invalidateCache();
    return Number(res.changes || 0);
  }

  initSchema() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS app_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS clans (
        tag TEXT PRIMARY KEY,
        name TEXT NOT NULL DEFAULT '',
        clan_level INTEGER NOT NULL DEFAULT 0,
        location_id INTEGER,
        location_name TEXT NOT NULL DEFAULT '',
        war_frequency TEXT NOT NULL DEFAULT 'unknown',
        is_war_log_public INTEGER NOT NULL DEFAULT 1,
        members_count INTEGER NOT NULL DEFAULT 0,
        badge_url TEXT NOT NULL DEFAULT '',
        discovered_from TEXT NOT NULL DEFAULT '',
        discovery_depth INTEGER NOT NULL DEFAULT 0,
        last_warlog_at TEXT,
        last_checked_at TEXT,
        next_check_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_war_state TEXT NOT NULL DEFAULT 'unknown',
        consecutive_idle INTEGER NOT NULL DEFAULT 0,
        is_demo INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_clans_next_check ON clans (next_check_at);
      CREATE INDEX IF NOT EXISTS idx_clans_public_check ON clans (is_war_log_public, next_check_at);
      CREATE INDEX IF NOT EXISTS idx_clans_state ON clans (last_war_state);

      CREATE TABLE IF NOT EXISTS wars (
        war_uid TEXT PRIMARY KEY,
        team_size INTEGER NOT NULL,
        attacks_per_member INTEGER NOT NULL DEFAULT 2,
        battle_modifier TEXT NOT NULL DEFAULT 'NONE',
        prep_start_time TEXT NOT NULL,
        start_time TEXT NOT NULL,
        end_time TEXT NOT NULL,
        prep_seconds INTEGER NOT NULL DEFAULT 0,
        battle_seconds INTEGER NOT NULL DEFAULT 0,
        war_type TEXT NOT NULL DEFAULT 'regular',
        state TEXT NOT NULL DEFAULT 'inWar',
        is_verified_regular INTEGER NOT NULL DEFAULT 0,
        is_tie INTEGER NOT NULL DEFAULT 0,
        is_perfect_tie INTEGER NOT NULL DEFAULT 0,
        is_demo INTEGER NOT NULL DEFAULT 0,
        first_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
        last_updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_wars_regular_state ON wars (war_type, state, end_time DESC);
      CREATE INDEX IF NOT EXISTS idx_wars_type_end ON wars (war_type, end_time DESC);
      CREATE INDEX IF NOT EXISTS idx_wars_end_time ON wars (end_time DESC);
      CREATE INDEX IF NOT EXISTS idx_wars_size ON wars (team_size, end_time DESC);

      CREATE TABLE IF NOT EXISTS war_sides (
        war_uid TEXT NOT NULL REFERENCES wars(war_uid) ON DELETE CASCADE,
        clan_tag TEXT NOT NULL REFERENCES clans(tag) ON DELETE CASCADE,
        opponent_tag TEXT NOT NULL,
        clan_name TEXT NOT NULL DEFAULT '',
        opponent_name TEXT NOT NULL DEFAULT '',
        stars INTEGER NOT NULL DEFAULT 0,
        destruction REAL NOT NULL DEFAULT 0,
        attacks_used INTEGER NOT NULL DEFAULT 0,
        raw_result TEXT NOT NULL DEFAULT 'pending',
        is_strict_win INTEGER NOT NULL DEFAULT 0,
        bd_signature TEXT NOT NULL DEFAULT '',
        th_counts_json TEXT NOT NULL DEFAULT '{}',
        top_th INTEGER NOT NULL DEFAULT 0,
        bottom_th INTEGER NOT NULL DEFAULT 0,
        avg_th REAL NOT NULL DEFAULT 0,
        th_spread INTEGER NOT NULL DEFAULT 0,
        lineup_archetype TEXT NOT NULL DEFAULT '',
        three_star_attacks INTEGER NOT NULL DEFAULT 0,
        total_attack_events INTEGER NOT NULL DEFAULT 0,
        defenses_held INTEGER NOT NULL DEFAULT 0,
        total_slots INTEGER NOT NULL DEFAULT 0,
        is_demo INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (war_uid, clan_tag)
      );

      CREATE INDEX IF NOT EXISTS idx_war_sides_clan ON war_sides (clan_tag, is_strict_win);
      CREATE INDEX IF NOT EXISTS idx_war_sides_bd ON war_sides (bd_signature, is_strict_win);
      CREATE INDEX IF NOT EXISTS idx_war_sides_bd_only ON war_sides (war_uid, clan_tag, bd_signature) WHERE bd_signature != '';

      CREATE TABLE IF NOT EXISTS war_members (
        war_uid TEXT NOT NULL REFERENCES wars(war_uid) ON DELETE CASCADE,
        clan_tag TEXT NOT NULL,
        player_tag TEXT NOT NULL,
        player_name TEXT NOT NULL DEFAULT '',
        map_position INTEGER NOT NULL,
        townhall_level INTEGER NOT NULL,
        attacks_used INTEGER NOT NULL DEFAULT 0,
        stars_earned INTEGER NOT NULL DEFAULT 0,
        destruction_earned REAL NOT NULL DEFAULT 0,
        three_stars_scored INTEGER NOT NULL DEFAULT 0,
        best_def_stars INTEGER NOT NULL DEFAULT 0,
        best_def_dest REAL NOT NULL DEFAULT 0,
        held_defense INTEGER NOT NULL DEFAULT 1,
        PRIMARY KEY (war_uid, clan_tag, player_tag)
      );

      CREATE INDEX IF NOT EXISTS idx_war_members_war_clan ON war_members (war_uid, clan_tag, map_position);

      CREATE TABLE IF NOT EXISTS crawler_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        level TEXT NOT NULL DEFAULT 'info',
        message TEXT NOT NULL
      );
    `);
  }

  close() {
    this.db.close();
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  setMeta(key, value) {
    this.db
      .prepare('INSERT INTO app_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, String(value));
  }

  getMeta(key, defaultValue = null) {
    const row = this.db.prepare('SELECT value FROM app_meta WHERE key = ?').get(key);
    return row ? row.value : defaultValue;
  }

  logEvent(level, message) {
    this.db.prepare('INSERT INTO crawler_events (level, message) VALUES (?, ?)').run(level, message);
    this.db.exec('DELETE FROM crawler_events WHERE id NOT IN (SELECT id FROM crawler_events ORDER BY id DESC LIMIT 120)');
  }

  clearDemoData() {
    this.transaction(() => {
      this.db.exec('DELETE FROM war_sides WHERE is_demo = 1');
      this.db.exec('DELETE FROM wars WHERE is_demo = 1');
      this.db.exec('DELETE FROM clans WHERE is_demo = 1');
      this.setMeta('demo_mode', 'false');
    });
    this.invalidateCache();
  }

  enqueueClan(tag, meta = {}) {
    const norm = normalizeTag(tag);
    if (!norm) return false;
    const nowIso = new Date().toISOString();
    let nextCheck = meta.nextCheckAt || nowIso;
    let initialState = 'unknown';

    const existing = this.db.prepare('SELECT tag FROM clans WHERE tag = ?').get(norm);
    if (existing) {
      if (meta.forceImmediate) {
        this.db
          .prepare("UPDATE clans SET next_check_at = ?, last_war_state = CASE WHEN last_war_state = 'passive_cap' THEN 'unknown' ELSE last_war_state END, updated_at = ? WHERE tag = ?")
          .run(nowIso, nowIso, norm);
      }
      return false;
    }

    const capped = !meta.isDemo && !meta.forceImmediate && this.isSnowballCapReached();
    if (capped) {
      nextCheck = '9999-12-31T23:59:59.000Z';
      initialState = 'passive_cap';
    }

    this.db
      .prepare(`
        INSERT INTO clans (
          tag, name, clan_level, location_id, location_name, war_frequency,
          is_war_log_public, members_count, badge_url, discovered_from,
          discovery_depth, next_check_at, last_war_state, is_demo, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        norm,
        meta.name || '',
        Number(meta.clanLevel || 0),
        meta.locationId ?? null,
        meta.locationName || '',
        meta.warFrequency || 'unknown',
        meta.isWarLogPublic === false ? 0 : 1,
        Number(meta.members || 0),
        meta.badgeUrl || '',
        meta.discoveredFrom || 'seed',
        Number(meta.discoveryDepth || 0),
        nextCheck,
        initialState,
        meta.isDemo ? 1 : 0,
        nowIso,
        nowIso
      );
    return !capped;
  }

  upsertClanProfile(profile, discoveredFrom = 'api', depth = 0) {
    const norm = normalizeTag(profile.tag);
    if (!norm) return;
    const nowIso = new Date().toISOString();
    const badgeUrl = profile.badgeUrls?.small || profile.badgeUrls?.medium || '';
    const existing = this.db.prepare('SELECT tag FROM clans WHERE tag = ?').get(norm);

    if (!existing) {
      this.enqueueClan(norm, {
        name: profile.name || '',
        clanLevel: profile.clanLevel || 0,
        locationId: profile.location?.id ?? null,
        locationName: profile.location?.name || '',
        warFrequency: profile.warFrequency || 'unknown',
        isWarLogPublic: profile.isWarLogPublic !== false,
        members: profile.members || 0,
        badgeUrl,
        discoveredFrom,
        discoveryDepth: depth,
      });
      return;
    }

    this.db
      .prepare(`
        UPDATE clans SET
          name = COALESCE(NULLIF(?, ''), name),
          clan_level = CASE WHEN ? > 0 THEN ? ELSE clan_level END,
          location_id = COALESCE(?, location_id),
          location_name = COALESCE(NULLIF(?, ''), location_name),
          war_frequency = COALESCE(NULLIF(?, ''), war_frequency),
          is_war_log_public = ?,
          members_count = CASE WHEN ? > 0 THEN ? ELSE members_count END,
          badge_url = COALESCE(NULLIF(?, ''), badge_url),
          is_demo = 0,
          updated_at = ?
        WHERE tag = ?
      `)
      .run(
        profile.name || '',
        Number(profile.clanLevel || 0),
        Number(profile.clanLevel || 0),
        profile.location?.id ?? null,
        profile.location?.name || '',
        profile.warFrequency || '',
        profile.isWarLogPublic === false ? 0 : 1,
        Number(profile.members || 0),
        Number(profile.members || 0),
        badgeUrl,
        nowIso,
        norm
      );
  }

  scheduleClanNextCheck(tag, { nextCheckAt, warState, isWarLogPublic, warlogChecked = false, resetIdle = false }) {
    const norm = normalizeTag(tag);
    if (!norm) return;
    const nowIso = new Date().toISOString();
    this.db
      .prepare(`
        UPDATE clans SET
          last_checked_at = ?,
          next_check_at = ?,
          last_war_state = COALESCE(?, last_war_state),
          is_war_log_public = COALESCE(?, is_war_log_public),
          last_warlog_at = CASE WHEN ? = 1 THEN ? ELSE last_warlog_at END,
          consecutive_idle = CASE WHEN ? = 1 THEN 0 ELSE consecutive_idle + 1 END,
          updated_at = ?
        WHERE tag = ?
      `)
      .run(
        nowIso,
        nextCheckAt,
        warState || null,
        typeof isWarLogPublic === 'boolean' ? (isWarLogPublic ? 1 : 0) : null,
        warlogChecked ? 1 : 0,
        nowIso,
        resetIdle ? 1 : 0,
        nowIso,
        norm
      );
  }

  getDueClans(limit = 20) {
    const nowIso = new Date().toISOString();
    return this.db
      .prepare(`
        SELECT *
        FROM clans
        WHERE next_check_at <= ?
          AND is_demo = 0
        ORDER BY
          CASE last_war_state
            WHEN 'inWar' THEN 0
            WHEN 'preparation' THEN 1
            WHEN 'unknown' THEN 2
            ELSE 3
          END ASC,
          is_war_log_public DESC,
          next_check_at ASC
        LIMIT ?
      `)
      .all(nowIso, limit);
  }

  /**
   * Persists a /currentwar payload (both clan & opponent sides + member roster)
   * and returns summary metadata including newly discovered opponent tags.
   */
  upsertWarFromPayload(warPayload, { sourceDepth = 0, isDemo = false, verifiedRegular = false } = {}) {
    if (!warPayload || !warPayload.clan?.tag || !warPayload.opponent?.tag) {
      return null;
    }

    const clanTag = normalizeTag(warPayload.clan.tag);
    const oppTag = normalizeTag(warPayload.opponent.tag);
    const state = warPayload.state || 'inWar';
    if (state === 'notInWar') return null;

    const classified = classifyWar(warPayload);
    if (!classified.prepIso || !classified.startIso || !classified.endIso) return null;

    // Ignore wars that ended more than retentionDays ago (default 180 days / 6 months)
    if (state === 'warEnded' && !this.isWithinRetention(classified.endIso)) {
      return { skippedExpired: true, warType: classified.warType, state, newlyDiscovered: 0 };
    }

    const warUid = computeWarUid(clanTag, oppTag, classified.prepIso);
    const teamSize = Number(warPayload.teamSize || warPayload.clan.members?.length || 0);
    if (teamSize <= 0) return null;

    const clanStars = Number(warPayload.clan.stars || 0);
    const clanDest = Number(warPayload.clan.destructionPercentage || 0);
    const oppStars = Number(warPayload.opponent.stars || 0);
    const oppDest = Number(warPayload.opponent.destructionPercentage || 0);

    const sideAOutcome = evaluateStrictResult(clanStars, clanDest, oppStars, oppDest, teamSize, state);
    const sideBOutcome = evaluateStrictResult(oppStars, oppDest, clanStars, clanDest, teamSize, state);

    const sideABd = extractBreakdown(warPayload.clan.members || []);
    const sideBBd = extractBreakdown(warPayload.opponent.members || []);
    const nowIso = new Date().toISOString();

    let newlyDiscovered = 0;

    this.transaction(() => {
      // Ensure both clans exist in the snowball graph
      if (
        this.enqueueClan(clanTag, {
          name: warPayload.clan.name || '',
          clanLevel: warPayload.clan.clanLevel || 0,
          badgeUrl: warPayload.clan.badgeUrls?.small || '',
          discoveredFrom: 'war_payload',
          discoveryDepth: sourceDepth,
          isDemo,
        })
      ) {
        newlyDiscovered += 1;
      }

      if (
        this.enqueueClan(oppTag, {
          name: warPayload.opponent.name || '',
          clanLevel: warPayload.opponent.clanLevel || 0,
          badgeUrl: warPayload.opponent.badgeUrls?.small || '',
          discoveredFrom: clanTag,
          discoveryDepth: sourceDepth + 1,
          isDemo,
        })
      ) {
        newlyDiscovered += 1;
      }

      // Keep clan names/levels fresh if missing
      this.db
        .prepare(`
          UPDATE clans SET
            name = COALESCE(NULLIF(?, ''), name),
            clan_level = CASE WHEN ? > 0 THEN ? ELSE clan_level END,
            badge_url = COALESCE(NULLIF(?, ''), badge_url),
            updated_at = ?
          WHERE tag = ?
        `)
        .run(
          warPayload.opponent.name || '',
          Number(warPayload.opponent.clanLevel || 0),
          Number(warPayload.opponent.clanLevel || 0),
          warPayload.opponent.badgeUrls?.small || '',
          nowIso,
          oppTag
        );

      this.db
        .prepare(`
          INSERT INTO wars (
            war_uid, team_size, attacks_per_member, battle_modifier,
            prep_start_time, start_time, end_time, prep_seconds, battle_seconds,
            war_type, state, is_verified_regular, is_tie, is_perfect_tie, is_demo,
            first_seen_at, last_updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(war_uid) DO UPDATE SET
            state = CASE WHEN wars.state = 'warEnded' THEN 'warEnded' ELSE excluded.state END,
            war_type = excluded.war_type,
            is_verified_regular = MAX(wars.is_verified_regular, excluded.is_verified_regular),
            is_tie = excluded.is_tie,
            is_perfect_tie = excluded.is_perfect_tie,
            last_updated_at = excluded.last_updated_at
        `)
        .run(
          warUid,
          teamSize,
          classified.attacksPerMember,
          classified.battleModifier,
          classified.prepIso,
          classified.startIso,
          classified.endIso,
          classified.prepSeconds,
          classified.battleSeconds,
          classified.warType,
          state,
          verifiedRegular ? 1 : 0,
          sideAOutcome.isTie ? 1 : 0,
          sideAOutcome.isPerfectTie ? 1 : 0,
          isDemo ? 1 : 0,
          nowIso,
          nowIso
        );

      const upsertSide = this.db.prepare(`
        INSERT INTO war_sides (
          war_uid, clan_tag, opponent_tag, clan_name, opponent_name,
          stars, destruction, attacks_used, raw_result, is_strict_win,
          bd_signature, th_counts_json, top_th, bottom_th, avg_th, th_spread, lineup_archetype,
          three_star_attacks, total_attack_events, defenses_held, total_slots, is_demo
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(war_uid, clan_tag) DO UPDATE SET
          clan_name = COALESCE(NULLIF(excluded.clan_name, ''), war_sides.clan_name),
          opponent_name = COALESCE(NULLIF(excluded.opponent_name, ''), war_sides.opponent_name),
          stars = excluded.stars,
          destruction = excluded.destruction,
          attacks_used = excluded.attacks_used,
          raw_result = excluded.raw_result,
          is_strict_win = excluded.is_strict_win,
          bd_signature = CASE WHEN excluded.bd_signature != '' THEN excluded.bd_signature ELSE war_sides.bd_signature END,
          th_counts_json = CASE WHEN excluded.bd_signature != '' THEN excluded.th_counts_json ELSE war_sides.th_counts_json END,
          top_th = CASE WHEN excluded.top_th > 0 THEN excluded.top_th ELSE war_sides.top_th END,
          bottom_th = CASE WHEN excluded.bottom_th > 0 THEN excluded.bottom_th ELSE war_sides.bottom_th END,
          avg_th = CASE WHEN excluded.avg_th > 0 THEN excluded.avg_th ELSE war_sides.avg_th END,
          th_spread = CASE WHEN excluded.bd_signature != '' THEN excluded.th_spread ELSE war_sides.th_spread END,
          lineup_archetype = CASE WHEN excluded.lineup_archetype != '' THEN excluded.lineup_archetype ELSE war_sides.lineup_archetype END,
          three_star_attacks = excluded.three_star_attacks,
          total_attack_events = excluded.total_attack_events,
          defenses_held = excluded.defenses_held,
          total_slots = excluded.total_slots
      `);

      upsertSide.run(
        warUid,
        clanTag,
        oppTag,
        warPayload.clan.name || '',
        warPayload.opponent.name || '',
        clanStars,
        Number(clanDest.toFixed(2)),
        Number(warPayload.clan.attacks || sideABd.totalAttackEvents || 0),
        sideAOutcome.rawResult,
        sideAOutcome.isStrictWin,
        sideABd.bdSignature,
        JSON.stringify(sideABd.thCounts),
        sideABd.topTh,
        sideABd.bottomTh,
        sideABd.avgTh,
        sideABd.thSpread,
        sideABd.lineupArchetype,
        sideABd.threeStarAttacks,
        sideABd.totalAttackEvents,
        sideABd.defensesHeld,
        sideABd.totalSlots,
        isDemo ? 1 : 0
      );

      upsertSide.run(
        warUid,
        oppTag,
        clanTag,
        warPayload.opponent.name || '',
        warPayload.clan.name || '',
        oppStars,
        Number(oppDest.toFixed(2)),
        Number(warPayload.opponent.attacks || sideBBd.totalAttackEvents || 0),
        sideBOutcome.rawResult,
        sideBOutcome.isStrictWin,
        sideBBd.bdSignature,
        JSON.stringify(sideBBd.thCounts),
        sideBBd.topTh,
        sideBBd.bottomTh,
        sideBBd.avgTh,
        sideBBd.thSpread,
        sideBBd.lineupArchetype,
        sideBBd.threeStarAttacks,
        sideBBd.totalAttackEvents,
        sideBBd.defensesHeld,
        sideBBd.totalSlots,
        isDemo ? 1 : 0
      );

      const upsertMember = this.db.prepare(`
        INSERT INTO war_members (
          war_uid, clan_tag, player_tag, player_name, map_position, townhall_level,
          attacks_used, stars_earned, destruction_earned, three_stars_scored,
          best_def_stars, best_def_dest, held_defense
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(war_uid, clan_tag, player_tag) DO UPDATE SET
          map_position = excluded.map_position,
          townhall_level = excluded.townhall_level,
          attacks_used = excluded.attacks_used,
          stars_earned = excluded.stars_earned,
          destruction_earned = excluded.destruction_earned,
          three_stars_scored = excluded.three_stars_scored,
          best_def_stars = excluded.best_def_stars,
          best_def_dest = excluded.best_def_dest,
          held_defense = excluded.held_defense
      `);

      const saveSideMembers = (sideTag, members = []) => {
        for (const m of members) {
          const pTag = normalizeTag(m.tag);
          if (!pTag) continue;
          const attacks = Array.isArray(m.attacks) ? m.attacks : [];
          const starsEarned = attacks.reduce((acc, a) => acc + Number(a.stars || 0), 0);
          const destEarned = attacks.reduce((acc, a) => acc + Number(a.destructionPercentage || 0), 0);
          const threeStars = attacks.filter((a) => Number(a.stars || 0) === 3).length;
          const bestDefStars = m.bestOpponentAttack ? Number(m.bestOpponentAttack.stars || 0) : 0;
          const bestDefDest = m.bestOpponentAttack ? Number(m.bestOpponentAttack.destructionPercentage || 0) : 0;

          upsertMember.run(
            warUid,
            sideTag,
            pTag,
            m.name || '',
            Number(m.mapPosition || 0),
            Number(m.townhallLevel || m.townHallLevel || 0),
            attacks.length,
            starsEarned,
            Number(destEarned.toFixed(2)),
            threeStars,
            bestDefStars,
            Number(bestDefDest.toFixed(2)),
            bestDefStars < 3 ? 1 : 0
          );
        }
      };

      saveSideMembers(clanTag, warPayload.clan.members || []);
      saveSideMembers(oppTag, warPayload.opponent.members || []);
    });

    return {
      warUid,
      warType: classified.warType,
      state,
      startIso: classified.startIso,
      endIso: classified.endIso,
      newlyDiscovered,
      sideAOutcome,
      sideABd,
      sideBBd,
    };
  }

  /**
   * Reconciles /warlog entries for snowball discovery and marks matching wars as verified regular.
   * Note: CoC /warlog only returns regular matchmaking wars (not friendly wars or CWL),
   * though it omits member breakdowns unless previously captured via /currentwar.
   */
  reconcileWarlogEntries(clanTag, entries = [], sourceDepth = 0) {
    const normClan = normalizeTag(clanTag);
    if (!normClan || !Array.isArray(entries)) return { discovered: 0, verified: 0 };

    let discovered = 0;
    let verified = 0;

    this.transaction(() => {
      for (const entry of entries) {
        if (!entry?.opponent?.tag) continue;
        const oppTag = normalizeTag(entry.opponent.tag);
        if (!oppTag) continue;

        const endIso = parseCocTimestamp(entry.endTime);
        if (!endIso || !this.isWithinRetention(endIso)) continue;

        if (
          this.enqueueClan(oppTag, {
            name: entry.opponent.name || '',
            clanLevel: entry.opponent.clanLevel || 0,
            badgeUrl: entry.opponent.badgeUrls?.small || '',
            discoveredFrom: normClan,
            discoveryDepth: sourceDepth + 1,
          })
        ) {
          discovered += 1;
        }

        // If we already captured this war via /currentwar, verify it as regular!
        const endDateMs = new Date(endIso).getTime();
        const minWindow = new Date(endDateMs - 15 * 60 * 1000).toISOString();
        const maxWindow = new Date(endDateMs + 15 * 60 * 1000).toISOString();

        const matched = this.db
          .prepare(`
            SELECT w.war_uid
            FROM wars w
            JOIN war_sides ws ON ws.war_uid = w.war_uid
            WHERE ws.clan_tag = ? AND ws.opponent_tag = ?
              AND w.end_time BETWEEN ? AND ?
            LIMIT 1
          `)
          .get(normClan, oppTag, minWindow, maxWindow);

        if (matched) {
          this.db
            .prepare(`
              UPDATE wars SET
                war_type = 'regular',
                is_verified_regular = 1,
                state = 'warEnded',
                last_updated_at = ?
              WHERE war_uid = ?
            `)
            .run(new Date().toISOString(), matched.war_uid);
          verified += 1;
          continue;
        }

        // Historical war from warlog not yet in DB (no member BD, but valid win/loss/tie record!)
        const teamSize = Number(entry.teamSize || 0);
        if (teamSize <= 0) continue;
        if (String(entry.battleModifier || 'NONE').toUpperCase() !== 'NONE') continue;
        if (Number(entry.attacksPerMember || 2) !== 2) continue;

        const approxPrepIso = new Date(endDateMs - 47 * 3600 * 1000).toISOString();
        const approxStartIso = new Date(endDateMs - 24 * 3600 * 1000).toISOString();
        const warUid = computeWarUid(normClan, oppTag, approxPrepIso);

        const clanStars = Number(entry.clan?.stars || 0);
        const clanDest = Number(entry.clan?.destructionPercentage || 0);
        const oppStars = Number(entry.opponent?.stars || 0);
        const oppDest = Number(entry.opponent?.destructionPercentage || 0);

        const sideA = evaluateStrictResult(clanStars, clanDest, oppStars, oppDest, teamSize, 'warEnded');
        const sideB = evaluateStrictResult(oppStars, oppDest, clanStars, clanDest, teamSize, 'warEnded');
        const nowIso = new Date().toISOString();

        this.db
          .prepare(`
            INSERT OR IGNORE INTO wars (
              war_uid, team_size, attacks_per_member, battle_modifier,
              prep_start_time, start_time, end_time, prep_seconds, battle_seconds,
              war_type, state, is_verified_regular, is_tie, is_perfect_tie, is_demo,
              first_seen_at, last_updated_at
            ) VALUES (?, ?, 2, 'NONE', ?, ?, ?, 82800, 86400, 'regular', 'warEnded', 1, ?, ?, 0, ?, ?)
          `)
          .run(
            warUid,
            teamSize,
            approxPrepIso,
            approxStartIso,
            endIso,
            sideA.isTie ? 1 : 0,
            sideA.isPerfectTie ? 1 : 0,
            nowIso,
            nowIso
          );

        const insertHistSide = this.db.prepare(`
          INSERT OR IGNORE INTO war_sides (
            war_uid, clan_tag, opponent_tag, clan_name, opponent_name,
            stars, destruction, attacks_used, raw_result, is_strict_win
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);

        insertHistSide.run(
          warUid,
          normClan,
          oppTag,
          entry.clan?.name || '',
          entry.opponent?.name || '',
          clanStars,
          Number(clanDest.toFixed(2)),
          Number(entry.clan?.attacks || 0),
          sideA.rawResult,
          sideA.isStrictWin
        );

        insertHistSide.run(
          warUid,
          oppTag,
          normClan,
          entry.opponent?.name || '',
          entry.clan?.name || '',
          oppStars,
          Number(oppDest.toFixed(2)),
          Number(entry.opponent?.attacks || 0),
          sideB.rawResult,
          sideB.isStrictWin
        );
      }
    });

    return { discovered, verified };
  }

  getOverview() {
    return this.cached('overview', 10000, () => {
    const cutoffIso = this.getRetentionCutoffIso();
    const clanStats = this.db
      .prepare(`
        SELECT
          SUM(CASE WHEN last_war_state != 'passive_cap' THEN 1 ELSE 0 END) AS total_clans,
          SUM(CASE WHEN is_war_log_public = 1 AND last_war_state != 'passive_cap' THEN 1 ELSE 0 END) AS public_clans,
          SUM(CASE WHEN last_war_state IN ('inWar', 'preparation') THEN 1 ELSE 0 END) AS active_war_clans,
          SUM(CASE WHEN next_check_at <= ? AND is_demo = 0 THEN 1 ELSE 0 END) AS queue_due
        FROM clans
      `)
      .get(new Date().toISOString());

    const warStats = this.db
      .prepare(`
        SELECT
          COUNT(*) AS total_wars,
          SUM(CASE WHEN war_type = 'regular' AND state = 'warEnded' THEN 1 ELSE 0 END) AS regular_ended_wars,
          SUM(CASE WHEN war_type = 'regular' AND state IN ('preparation', 'inWar') THEN 1 ELSE 0 END) AS regular_live_wars,
          SUM(CASE WHEN war_type = 'regular' AND state = 'warEnded' AND is_perfect_tie = 1 THEN 1 ELSE 0 END) AS perfect_ties,
          SUM(CASE WHEN war_type = 'regular' AND state = 'warEnded' AND is_tie = 1 THEN 1 ELSE 0 END) AS total_ties
        FROM wars
        WHERE end_time >= ?
      `)
      .get(cutoffIso);

    const bdCaptured = this.db
      .prepare(`
        SELECT COUNT(DISTINCT ws.war_uid) AS wars_with_bd
        FROM war_sides ws
        JOIN wars w ON w.war_uid = ws.war_uid
        WHERE ws.bd_signature != '' AND w.end_time >= ?
      `)
      .get(cutoffIso);

    const recentEvents = this.db
      .prepare('SELECT created_at, level, message FROM crawler_events ORDER BY id DESC LIMIT 12')
      .all();

    return {
      ...clanStats,
      ...warStats,
      wars_with_bd: bdCaptured?.wars_with_bd || 0,
      perfect_tie_rate_pct:
        warStats?.regular_ended_wars > 0
          ? Number(((warStats.perfect_ties / warStats.regular_ended_wars) * 100).toFixed(1))
          : 0,
      is_demo_mode: this.getMeta('demo_mode', 'false') === 'true',
      recent_events: recentEvents,
    };
    });
  }

  /**
   * Returns the Strict Win-Rate Leaderboard:
   * - Only regular matchmaking wars (excludes friendly & CWL)
   * - Ties (including 100% vs 100%) are counted as LOSSES (is_strict_win = 0)
   * - Ranks by Wilson Score Lower Bound or strict win rate / wins
   */
  getLeaderboard(options = {}) {
    return this.getLeaderboardResult(options).items;
  }

  getLeaderboardResult({ teamSize = null, minWars = 5, search = '', sortBy = 'wilson', limit = 100 } = {}) {
    const parsedSearch = parseLeaderboardSearch(search);
    const baseKey = `lb_base:${teamSize || 'all'}:${Number(minWars || 1)}`;

    const baseEnriched = this.cached(baseKey, 15000, () => {
      const cutoffIso = this.getRetentionCutoffIso();
      const params = [cutoffIso];
      let where = "w.war_type = 'regular' AND w.state = 'warEnded' AND w.end_time >= ?";

      if (teamSize && Number(teamSize) > 0) {
        where += ' AND w.team_size = ?';
        params.push(Number(teamSize));
      }

      const rows = this.db
        .prepare(`
          SELECT
            ws.clan_tag,
            COALESCE(NULLIF(MAX(c.name), ''), MAX(ws.clan_name), ws.clan_tag) AS clan_name,
            MAX(c.clan_level) AS clan_level,
            MAX(c.location_name) AS location_name,
            MAX(c.is_war_log_public) AS is_war_log_public,
            COUNT(*) AS total_wars,
            SUM(ws.is_strict_win) AS strict_wins,
            SUM(CASE WHEN w.is_perfect_tie = 1 THEN 1 ELSE 0 END) AS perfect_ties,
            SUM(CASE WHEN w.is_tie = 1 AND w.is_perfect_tie = 0 THEN 1 ELSE 0 END) AS other_ties,
            SUM(CASE WHEN ws.raw_result = 'loss' THEN 1 ELSE 0 END) AS outright_losses,
            ROUND(AVG(ws.stars), 1) AS avg_stars,
            ROUND(AVG(ws.destruction), 1) AS avg_destruction,
            ROUND(AVG(CASE WHEN ws.avg_th > 0 THEN ws.avg_th END), 2) AS avg_th,
            SUM(ws.three_star_attacks) AS three_star_attacks,
            SUM(ws.total_attack_events) AS total_attack_events,
            SUM(ws.defenses_held) AS defenses_held,
            SUM(ws.total_slots) AS total_slots,
            MAX(w.end_time) AS last_war_at
          FROM war_sides ws
          JOIN wars w ON w.war_uid = ws.war_uid
          LEFT JOIN clans c ON c.tag = ws.clan_tag
          WHERE ${where}
          GROUP BY ws.clan_tag
          HAVING COUNT(*) >= ?
        `)
        .all(...params, Number(minWars || 1));

      // Single bulk query for primary BD across all clans (replaces N+1 loop!)
      const bdParams = [cutoffIso];
      let bdExtra = '';
      if (teamSize && Number(teamSize) > 0) {
        bdExtra = ' AND w.team_size = ?';
        bdParams.push(Number(teamSize));
      }
      const bdRows = this.db
        .prepare(`
          SELECT ws.clan_tag, ws.bd_signature, w.team_size, COUNT(*) AS freq
          FROM war_sides ws
          JOIN wars w ON w.war_uid = ws.war_uid
          WHERE ws.bd_signature != '' AND w.war_type = 'regular' AND w.end_time >= ?${bdExtra}
          GROUP BY ws.clan_tag, ws.bd_signature, w.team_size
          ORDER BY freq DESC
        `)
        .all(...bdParams);

      const topBdMap = new Map();
      for (const b of bdRows) {
        if (!topBdMap.has(b.clan_tag)) {
          topBdMap.set(b.clan_tag, b);
        }
      }

      return rows.map((r) => {
        const strictLosses = r.total_wars - r.strict_wins;
        const strictWinRate = r.total_wars > 0 ? Number(((r.strict_wins / r.total_wars) * 100).toFixed(2)) : 0;
        const wilsonScore = wilsonLowerBound(r.strict_wins, r.total_wars);
        const threeStarRate =
          r.total_attack_events > 0 ? Number(((r.three_star_attacks / r.total_attack_events) * 100).toFixed(1)) : null;
        const defenseHoldRate =
          r.total_slots > 0 ? Number(((r.defenses_held / r.total_slots) * 100).toFixed(1)) : null;

        const topBd = topBdMap.get(r.clan_tag);

        return {
          ...r,
          strict_losses: strictLosses,
          strict_win_rate_pct: strictWinRate,
          wilson_score: wilsonScore,
          three_star_rate_pct: threeStarRate,
          defense_hold_rate_pct: defenseHoldRate,
          primary_bd: topBd?.bd_signature || 'Warlog (senza BD)',
          primary_team_size: topBd?.team_size || null,
        };
      });
    });

    const enriched =
      parsedSearch.thFilters.length > 0 || parsedSearch.textTerms.length > 0
        ? baseEnriched.filter((row) => matchesLeaderboardFilters(row, parsedSearch))
        : [...baseEnriched];

    enriched.sort((a, b) => {
      if (sortBy === 'winrate') {
        return b.strict_win_rate_pct - a.strict_win_rate_pct || b.strict_wins - a.strict_wins;
      }
      if (sortBy === 'wins') {
        return b.strict_wins - a.strict_wins || b.strict_win_rate_pct - a.strict_win_rate_pct;
      }
      if (sortBy === 'defense') {
        return (b.defense_hold_rate_pct || 0) - (a.defense_hold_rate_pct || 0) || b.wilson_score - a.wilson_score;
      }
      return b.wilson_score - a.wilson_score || b.strict_wins - a.strict_wins;
    });

    const totalWars = enriched.reduce((s, r) => s + r.total_wars, 0);
    const totalStrictWins = enriched.reduce((s, r) => s + r.strict_wins, 0);
    const totalPerfectTies = enriched.reduce((s, r) => s + r.perfect_ties, 0);

    return {
      items: enriched.slice(0, Number(limit || 100)),
      totalMatching: enriched.length,
      summary: {
        matching_clans: enriched.length,
        total_wars: totalWars,
        total_strict_wins: totalStrictWins,
        total_perfect_ties: totalPerfectTies,
        avg_strict_win_rate_pct: totalWars > 0 ? Number(((totalStrictWins / totalWars) * 100).toFixed(1)) : 0,
        perfect_tie_rate_pct: totalWars > 0 ? Number(((totalPerfectTies / totalWars) * 100).toFixed(1)) : 0,
      },
    };
  }

  /**
   * Breakdown Meta Analyzer: discovers which Town Hall compositions (BD)
   * win outright most often WITHOUT getting dragged into 100%-100% ties.
   */
  getBreakdownMeta({ teamSize = null, minSample = 2 } = {}) {
    return this.cached(`meta_bd:${teamSize || 'all'}:${Number(minSample || 1)}`, 15000, () => {
    const cutoffIso = this.getRetentionCutoffIso();
    const params = [cutoffIso];
    let where = "w.war_type = 'regular' AND w.state = 'warEnded' AND ws.bd_signature != '' AND w.end_time >= ?";

    if (teamSize && Number(teamSize) > 0) {
      where += ' AND w.team_size = ?';
      params.push(Number(teamSize));
    }

    const rows = this.db
      .prepare(`
        SELECT
          w.team_size,
          ws.bd_signature,
          ws.lineup_archetype,
          ROUND(AVG(ws.avg_th), 2) AS avg_th,
          ROUND(AVG(ws.th_spread), 1) AS avg_spread,
          COUNT(*) AS sample_wars,
          COUNT(DISTINCT ws.clan_tag) AS unique_clans,
          SUM(ws.is_strict_win) AS strict_wins,
          SUM(CASE WHEN w.is_perfect_tie = 1 THEN 1 ELSE 0 END) AS perfect_ties,
          SUM(CASE WHEN ws.raw_result = 'loss' THEN 1 ELSE 0 END) AS outright_losses,
          SUM(ws.three_star_attacks) AS three_star_attacks,
          SUM(ws.total_attack_events) AS total_attack_events,
          SUM(ws.defenses_held) AS defenses_held,
          SUM(ws.total_slots) AS total_slots
        FROM war_sides ws
        JOIN wars w ON w.war_uid = ws.war_uid
        WHERE ${where}
        GROUP BY w.team_size, ws.bd_signature, ws.lineup_archetype
        HAVING COUNT(*) >= ?
      `)
      .all(...params, Number(minSample || 1));

    return rows
      .map((r) => ({
        ...r,
        strict_win_rate_pct: Number(((r.strict_wins / r.sample_wars) * 100).toFixed(1)),
        perfect_tie_rate_pct: Number(((r.perfect_ties / r.sample_wars) * 100).toFixed(1)),
        wilson_score: wilsonLowerBound(r.strict_wins, r.sample_wars),
        three_star_rate_pct:
          r.total_attack_events > 0 ? Number(((r.three_star_attacks / r.total_attack_events) * 100).toFixed(1)) : 0,
        defense_hold_rate_pct:
          r.total_slots > 0 ? Number(((r.defenses_held / r.total_slots) * 100).toFixed(1)) : 0,
      }))
      .sort((a, b) => b.wilson_score - a.wilson_score || b.sample_wars - a.sample_wars);
    });
  }

  getLineupArchetypes({ teamSize = null } = {}) {
    return this.cached(`meta_arch:${teamSize || 'all'}`, 15000, () => {
    const cutoffIso = this.getRetentionCutoffIso();
    const params = [cutoffIso];
    let where = "w.war_type = 'regular' AND w.state = 'warEnded' AND ws.lineup_archetype != '' AND w.end_time >= ?";
    if (teamSize && Number(teamSize) > 0) {
      where += ' AND w.team_size = ?';
      params.push(Number(teamSize));
    }

    const rows = this.db
      .prepare(`
        SELECT
          ws.lineup_archetype,
          COUNT(*) AS sample_wars,
          SUM(ws.is_strict_win) AS strict_wins,
          SUM(CASE WHEN w.is_perfect_tie = 1 THEN 1 ELSE 0 END) AS perfect_ties,
          SUM(ws.defenses_held) AS defenses_held,
          SUM(ws.total_slots) AS total_slots
        FROM war_sides ws
        JOIN wars w ON w.war_uid = ws.war_uid
        WHERE ${where}
        GROUP BY ws.lineup_archetype
      `)
      .all(...params);

    return rows
      .map((r) => ({
        ...r,
        strict_win_rate_pct: Number(((r.strict_wins / r.sample_wars) * 100).toFixed(1)),
        perfect_tie_rate_pct: Number(((r.perfect_ties / r.sample_wars) * 100).toFixed(1)),
        defense_hold_rate_pct:
          r.total_slots > 0 ? Number(((r.defenses_held / r.total_slots) * 100).toFixed(1)) : 0,
      }))
      .sort((a, b) => b.strict_win_rate_pct - a.strict_win_rate_pct);
    });
  }

  getRecentWars({ teamSize = null, state = null, clanTag = '', limit = 40 } = {}) {
    const normTag = normalizeTag(clanTag);
    const cacheKey = `wars:${teamSize || 'all'}:${state || 'all'}:${normTag}:${Number(limit || 40)}`;
    return this.cached(cacheKey, 10000, () => {
    const cutoffIso = this.getRetentionCutoffIso();
    const params = [cutoffIso];
    let where = "w.war_type = 'regular' AND w.end_time >= ?";

    if (teamSize && Number(teamSize) > 0) {
      where += ' AND w.team_size = ?';
      params.push(Number(teamSize));
    }
    if (state) {
      where += ' AND w.state = ?';
      params.push(state);
    }

    if (normTag) {
      return this.db
        .prepare(`
          WITH my_wars AS MATERIALIZED (
            SELECT war_uid
            FROM war_sides
            WHERE clan_tag = ?
          )
          SELECT
            w.war_uid, w.team_size, w.state, w.prep_start_time, w.start_time, w.end_time,
            w.is_verified_regular, w.is_tie, w.is_perfect_tie,
            s1.clan_tag AS side_a_tag, s1.clan_name AS side_a_name, s1.stars AS side_a_stars,
            s1.destruction AS side_a_dest, s1.raw_result AS side_a_result, s1.is_strict_win AS side_a_strict_win, s1.bd_signature AS side_a_bd,
            s2.clan_tag AS side_b_tag, s2.clan_name AS side_b_name, s2.stars AS side_b_stars,
            s2.destruction AS side_b_dest, s2.raw_result AS side_b_result, s2.is_strict_win AS side_b_strict_win, s2.bd_signature AS side_b_bd
          FROM my_wars mw
          CROSS JOIN wars w ON w.war_uid = mw.war_uid
          CROSS JOIN war_sides s1 ON s1.war_uid = w.war_uid AND s1.clan_tag = ?
          CROSS JOIN war_sides s2 ON s2.war_uid = w.war_uid AND s2.clan_tag != s1.clan_tag
          WHERE ${where}
          ORDER BY +w.end_time DESC
          LIMIT ?
        `)
        .all(normTag, normTag, ...params, Number(limit || 40));
    }

    return this.db
      .prepare(`
        WITH picked AS (
          SELECT w.war_uid, w.team_size, w.state, w.prep_start_time, w.start_time, w.end_time,
                 w.is_verified_regular, w.is_tie, w.is_perfect_tie
          FROM wars w
          WHERE ${where}
          ORDER BY w.end_time DESC
          LIMIT ?
        )
        SELECT
          p.war_uid, p.team_size, p.state, p.prep_start_time, p.start_time, p.end_time,
          p.is_verified_regular, p.is_tie, p.is_perfect_tie,
          s1.clan_tag AS side_a_tag, s1.clan_name AS side_a_name, s1.stars AS side_a_stars,
          s1.destruction AS side_a_dest, s1.raw_result AS side_a_result, s1.is_strict_win AS side_a_strict_win, s1.bd_signature AS side_a_bd,
          s2.clan_tag AS side_b_tag, s2.clan_name AS side_b_name, s2.stars AS side_b_stars,
          s2.destruction AS side_b_dest, s2.raw_result AS side_b_result, s2.is_strict_win AS side_b_strict_win, s2.bd_signature AS side_b_bd
        FROM picked p
        JOIN war_sides s1 ON s1.war_uid = p.war_uid
        JOIN war_sides s2 ON s2.war_uid = p.war_uid AND s1.clan_tag < s2.clan_tag
        ORDER BY p.end_time DESC
      `)
      .all(...params, Number(limit || 40));
    });
  }

  getWarDetail(warUid) {
    const war = this.db.prepare('SELECT * FROM wars WHERE war_uid = ?').get(warUid);
    if (!war) return null;

    const sides = this.db.prepare('SELECT * FROM war_sides WHERE war_uid = ?').all(warUid);
    const members = this.db
      .prepare('SELECT * FROM war_members WHERE war_uid = ? ORDER BY clan_tag, map_position ASC')
      .all(warUid);

    return {
      war,
      sides: sides.map((s) => ({
        ...s,
        members: members.filter((m) => m.clan_tag === s.clan_tag),
      })),
    };
  }

  getClanDetail(tag) {
    const norm = normalizeTag(tag);
    const clan = this.db.prepare('SELECT * FROM clans WHERE tag = ?').get(norm);
    const cutoffIso = this.getRetentionCutoffIso();

    const row = this.db
      .prepare(`
        WITH my_sides AS MATERIALIZED (
          SELECT * FROM war_sides WHERE clan_tag = ?
        )
        SELECT
          ws.clan_tag,
          COALESCE(NULLIF(MAX(c.name), ''), MAX(ws.clan_name), ws.clan_tag) AS clan_name,
          MAX(c.clan_level) AS clan_level,
          MAX(c.location_name) AS location_name,
          COUNT(*) AS total_wars,
          SUM(ws.is_strict_win) AS strict_wins,
          SUM(CASE WHEN w.is_perfect_tie = 1 THEN 1 ELSE 0 END) AS perfect_ties,
          SUM(CASE WHEN w.is_tie = 1 AND w.is_perfect_tie = 0 THEN 1 ELSE 0 END) AS other_ties,
          SUM(CASE WHEN ws.raw_result = 'loss' THEN 1 ELSE 0 END) AS outright_losses,
          SUM(ws.three_star_attacks) AS three_star_attacks,
          SUM(ws.total_attack_events) AS total_attack_events,
          SUM(ws.defenses_held) AS defenses_held,
          SUM(ws.total_slots) AS total_slots
        FROM my_sides ws
        CROSS JOIN wars w ON w.war_uid = ws.war_uid
        LEFT JOIN clans c ON c.tag = ws.clan_tag
        WHERE w.war_type = 'regular' AND w.state = 'warEnded' AND w.end_time >= ?
        GROUP BY ws.clan_tag
      `)
      .get(norm, cutoffIso);

    let stats = null;
    if (row) {
      stats = {
        ...row,
        strict_losses: row.total_wars - row.strict_wins,
        strict_win_rate_pct: row.total_wars > 0 ? Number(((row.strict_wins / row.total_wars) * 100).toFixed(2)) : 0,
        wilson_score: wilsonLowerBound(row.strict_wins, row.total_wars),
        three_star_rate_pct:
          row.total_attack_events > 0 ? Number(((row.three_star_attacks / row.total_attack_events) * 100).toFixed(1)) : null,
        defense_hold_rate_pct:
          row.total_slots > 0 ? Number(((row.defenses_held / row.total_slots) * 100).toFixed(1)) : null,
      };
    }

    const wars = this.getRecentWars({ clanTag: norm, limit: 25 });
    const bds = this.db
      .prepare(`
        WITH my_bd_sides AS MATERIALIZED (
          SELECT war_uid, bd_signature, is_strict_win
          FROM war_sides
          WHERE clan_tag = ? AND bd_signature != ''
        )
        SELECT ws.bd_signature, w.team_size, COUNT(*) AS wars, SUM(ws.is_strict_win) AS strict_wins,
               SUM(CASE WHEN w.is_perfect_tie = 1 THEN 1 ELSE 0 END) AS perfect_ties
        FROM my_bd_sides ws
        CROSS JOIN wars w ON w.war_uid = ws.war_uid
        WHERE w.war_type = 'regular' AND w.state = 'warEnded' AND w.end_time >= ?
        GROUP BY ws.bd_signature, w.team_size
        ORDER BY wars DESC
      `)
      .all(norm, cutoffIso);

    if (!clan && !stats) return null;
    return { clan, stats, breakdowns: bds, recent_wars: wars };
  }
}
