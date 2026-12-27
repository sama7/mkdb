-- 003_letterboxd_profiles.sql
-- Cache of public Letterboxd watched films and watchlists, used by the "hide
-- films I've seen" option on the rankings. One row per username someone has
-- entered (not only community members), filled on demand by lib/profiles.ts.
--
-- The lists hold films.film_id values, and only for films MKDB already knows:
-- a film with no ratings here can never appear in the rankings anyway.
--
-- Apply once:   psql mkdb -f sql/003_letterboxd_profiles.sql

CREATE TABLE IF NOT EXISTS letterboxd_profiles (
    letterboxd_id       varchar(32) PRIMARY KEY,
    username            varchar(255) NOT NULL UNIQUE,   -- lowercase
    watched             integer[],
    watched_synced_at   timestamptz,
    watchlist           integer[],
    watchlist_synced_at timestamptz
);
