-- Production PostgreSQL / Supabase schema for CoC War Atlas
-- Mirrors the local SQLite model for effortless scaling to millions of wars.

CREATE TABLE IF NOT EXISTS clans (
    tag                 TEXT PRIMARY KEY,
    name                TEXT NOT NULL DEFAULT '',
    clan_level          INTEGER NOT NULL DEFAULT 0,
    location_id         INTEGER,
    location_name       TEXT,
    war_frequency       TEXT,
    is_war_log_public   BOOLEAN NOT NULL DEFAULT FALSE,
    members_count       INTEGER NOT NULL DEFAULT 0,
    badge_url           TEXT,
    discovered_from     TEXT,
    discovery_depth     INTEGER NOT NULL DEFAULT 0,
    last_warlog_at      TIMESTAMPTZ,
    last_checked_at     TIMESTAMPTZ,
    next_check_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_war_state      TEXT NOT NULL DEFAULT 'unknown',
    consecutive_idle    INTEGER NOT NULL DEFAULT 0,
    created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_clans_next_check ON clans (next_check_at);
CREATE INDEX IF NOT EXISTS idx_clans_public_log ON clans (is_war_log_public, next_check_at);

CREATE TABLE IF NOT EXISTS wars (
    war_uid             TEXT PRIMARY KEY,
    team_size           INTEGER NOT NULL,
    attacks_per_member  INTEGER NOT NULL DEFAULT 2,
    battle_modifier     TEXT NOT NULL DEFAULT 'NONE',
    prep_start_time     TIMESTAMPTZ NOT NULL,
    start_time          TIMESTAMPTZ NOT NULL,
    end_time            TIMESTAMPTZ NOT NULL,
    prep_seconds        INTEGER NOT NULL,
    battle_seconds      INTEGER NOT NULL,
    war_type            TEXT NOT NULL, -- 'regular' | 'friendly' | 'cwl'
    state               TEXT NOT NULL, -- 'preparation' | 'inWar' | 'warEnded'
    is_verified_regular BOOLEAN NOT NULL DEFAULT FALSE,
    is_tie              BOOLEAN NOT NULL DEFAULT FALSE,
    is_perfect_tie      BOOLEAN NOT NULL DEFAULT FALSE,
    first_seen_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_wars_regular_end ON wars (war_type, state, end_time DESC);
CREATE INDEX IF NOT EXISTS idx_wars_team_size ON wars (team_size, end_time DESC);

CREATE TABLE IF NOT EXISTS war_sides (
    war_uid             TEXT NOT NULL REFERENCES wars(war_uid) ON DELETE CASCADE,
    clan_tag            TEXT NOT NULL REFERENCES clans(tag) ON DELETE CASCADE,
    opponent_tag        TEXT NOT NULL,
    clan_name           TEXT NOT NULL DEFAULT '',
    opponent_name       TEXT NOT NULL DEFAULT '',
    stars               INTEGER NOT NULL DEFAULT 0,
    destruction         DOUBLE PRECISION NOT NULL DEFAULT 0,
    attacks_used        INTEGER NOT NULL DEFAULT 0,
    raw_result          TEXT NOT NULL DEFAULT 'pending', -- 'win' | 'loss' | 'tie' | 'pending'
    is_strict_win       SMALLINT NOT NULL DEFAULT 0,     -- 1 ONLY if win; ties (incl 100%-100%) = 0
    bd_signature        TEXT NOT NULL DEFAULT '',        -- e.g. '17:5|16:5|15:5'
    th_counts_json      JSONB NOT NULL DEFAULT '{}'::jsonb,
    top_th              INTEGER NOT NULL DEFAULT 0,
    bottom_th           INTEGER NOT NULL DEFAULT 0,
    avg_th              DOUBLE PRECISION NOT NULL DEFAULT 0,
    th_spread           INTEGER NOT NULL DEFAULT 0,
    three_star_attacks  INTEGER NOT NULL DEFAULT 0,
    total_attack_events INTEGER NOT NULL DEFAULT 0,
    defenses_held       INTEGER NOT NULL DEFAULT 0,
    total_slots         INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (war_uid, clan_tag)
);

CREATE INDEX IF NOT EXISTS idx_war_sides_clan ON war_sides (clan_tag, is_strict_win);
CREATE INDEX IF NOT EXISTS idx_war_sides_bd ON war_sides (bd_signature, is_strict_win);

CREATE TABLE IF NOT EXISTS war_members (
    war_uid             TEXT NOT NULL REFERENCES wars(war_uid) ON DELETE CASCADE,
    clan_tag            TEXT NOT NULL,
    player_tag          TEXT NOT NULL,
    player_name         TEXT NOT NULL DEFAULT '',
    map_position        INTEGER NOT NULL,
    townhall_level      INTEGER NOT NULL,
    attacks_used        INTEGER NOT NULL DEFAULT 0,
    stars_earned        INTEGER NOT NULL DEFAULT 0,
    destruction_earned  DOUBLE PRECISION NOT NULL DEFAULT 0,
    three_stars_scored  INTEGER NOT NULL DEFAULT 0,
    best_def_stars      INTEGER NOT NULL DEFAULT 0,
    best_def_dest       DOUBLE PRECISION NOT NULL DEFAULT 0,
    held_defense        BOOLEAN NOT NULL DEFAULT TRUE,
    PRIMARY KEY (war_uid, clan_tag, player_tag)
);

-- Strict Win-Rate Leaderboard View (excluding ties / treating 100%-100% ties as losses)
CREATE OR REPLACE VIEW v_strict_clan_leaderboard AS
SELECT
    ws.clan_tag,
    MAX(c.name) AS clan_name,
    MAX(c.clan_level) AS clan_level,
    MAX(c.location_name) AS location_name,
    COUNT(*) AS total_wars,
    SUM(ws.is_strict_win) AS strict_wins,
    SUM(CASE WHEN w.is_perfect_tie THEN 1 ELSE 0 END) AS perfect_ties_counted_as_loss,
    SUM(CASE WHEN w.is_tie AND NOT w.is_perfect_tie THEN 1 ELSE 0 END) AS other_ties_counted_as_loss,
    SUM(CASE WHEN ws.raw_result = 'loss' THEN 1 ELSE 0 END) AS outright_losses,
    ROUND((SUM(ws.is_strict_win)::numeric / NULLIF(COUNT(*), 0)) * 100, 2) AS strict_win_rate_pct,
    ROUND((SUM(ws.three_star_attacks)::numeric / NULLIF(SUM(ws.total_attack_events), 0)) * 100, 2) AS three_star_rate_pct,
    ROUND((SUM(ws.defenses_held)::numeric / NULLIF(SUM(ws.total_slots), 0)) * 100, 2) AS defense_hold_rate_pct
FROM war_sides ws
JOIN wars w ON w.war_uid = ws.war_uid
JOIN clans c ON c.tag = ws.clan_tag
WHERE w.war_type = 'regular'
  AND w.state = 'warEnded'
  AND w.end_time >= NOW() - INTERVAL '180 days'
GROUP BY ws.clan_tag;
