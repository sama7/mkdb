# mkdb

A film-ranking site for the **Metropolis** and **Lycan** Letterboxd communities on Discord. Live at **[mkdb.co](https://mkdb.co)** (Metropolis) and **[mkdb.co/lank](https://mkdb.co/lank)** (Lycan).

mkdb pulls weekly Letterboxd ratings from everyone the [metrodb](https://letterboxd.com/metrodb/) and [lycandb](https://letterboxd.com/lycandb/) accounts follow, computes pairwise user-similarity scores from rating overlap, and produces a community ranking that updates every Monday. Members can browse top films — filtered by genre, director, country, language, year, runtime, or rating count — plus week-over-week risers/fallers/new-entries and "neighbor" pages comparing two members' tastes side-by-side. Anyone can also enter a Letterboxd username to hide the films they've already watched or watchlisted.

Each Monday the pipeline also pushes the top 1000 to a Letterboxd list per network and posts a status update with five generated images to the Discord **#mank** channel. A Discord bot exposes the same data in-chat.

## How it works

1. **Discover.** Enumerate metrodb's and lycandb's followings into `users_stg` via the Letterboxd API, OR-merging the network flags so a user followed by both is stored once.
2. **Ratings.** For each member, page their rated films into `ratings_stg`, stubbing new films into `films`.
3. **Film details.** For films we've never seen before (`details_fetched_at IS NULL`), fetch full metadata + poster JPG. Existing films are skipped — details are fetched once and reused.
4. **Promote.** In one transaction: TRUNCATE+INSERT live `users` and `ratings` from staging, recompute `user_similarity_scores` (overlap-weighted average rating distance), append a new week to `film_rankings_history`, trim history to the last 3 weeks, and delete orphan films + their poster files.

## Tech stack

- **Backend:** TypeScript + Node.js (ES modules) + Express + `pg` driver
- **Database:** PostgreSQL 16
- **Frontend:** React + Vite + react-bootstrap + react-router-dom (in [`client/`](client/))
- **Discord bot:** mankbot — Discord.js slash commands (`/mkdb`, `/lkdb`) that call the `/api/discord/*` endpoints (TypeScript, in [`discord-bot/`](discord-bot/))
- **Images:** `sharp` — poster grids for the bot and the five weekly #mank images, composited from SVG overlays
- **Data source:** [Letterboxd API](https://api-docs.letterboxd.com/) (HMAC-SHA256 signed requests; client-credentials Bearer token for reads, refresh-token grant for list writes)
- **Process management:** pm2 (`server`, `mankbot`)
- **Reverse proxy:** nginx → Node on `localhost:3000`

## Project layout

```
mkdb/
├── server.ts                 # Express entrypoint
├── routes/
│   ├── filmRoutes.ts         # /api/* — site routes
│   └── discordRoutes.ts      # /api/discord/* — Discord bot routes
├── controllers/
│   ├── filmController.ts
│   ├── profileController.ts  # "hide films you've seen" endpoint
│   └── discordController.ts
├── db/conn.ts                # pg Pool (reads DB_USER / DB_PASSWORD)
├── sync/                     # Weekly Letterboxd → DB pipeline
│   ├── index.ts              #   orchestrator: discover → ratings → films → promote
│   ├── lbx-client.ts         #   HMAC signer + token cache + rate-limited fetch
│   ├── discover-members.ts   #   enumerate metrodb's followings
│   ├── sync-ratings.ts       #   page each member's ratings into ratings_stg
│   ├── sync-films.ts         #   fetch detail + poster for new films
│   └── download-image.ts     #   shared HTTPS-with-redirect downloader
├── scripts/
│   ├── promote.ts            #   runs sql/promote_and_rank.sql + unlinks orphan posters
│   ├── scheduled-sync.ts     #   data-driven sync start time (see "Dynamic sync start time")
│   ├── update-letterboxd-list.ts  # weekly top-1000 push to Letterboxd
│   ├── weekly-images.ts      #   renders the five #mank grid images with sharp
│   ├── post-weekly-update.ts #   posts the weekly status + images to #mank
│   └── mkdb.crontab          #   source of truth for the production schedule
├── lib/
│   ├── fontconfig.ts         # points fontconfig at the bundled fonts (VPS has none)
│   ├── log-timestamps.ts     # prepends an ISO timestamp to every console line
│   └── profiles.ts           # on-demand watched/watchlist cache (see "Hiding films you've seen")
├── assets/fonts/             # Roboto (text) + Inter (▲/▼ glyphs Roboto lacks)
├── sql/
│   ├── 001_schema_for_api.sql        # one-time API-migration ALTERs
│   ├── 002_lank_network.sql          # one-time multi-network migration
│   ├── 003_letterboxd_profiles.sql   # one-time table for "Hiding films you've seen"
│   └── promote_and_rank.sql          # the promote transaction
├── client/                   # React + Vite frontend
├── discord-bot/              # mankbot — Discord.js slash commands (/mkdb, /lkdb)
├── images/
│   ├── posters/<slug>.jpg          # film posters (one-shot download, served by Express)
│   ├── placeholder-poster.svg      # SVG served in place of empty-stub posters (films Letterboxd has no artwork for)
│   └── avatars/<username>.jpg, <username>-large.jpg
└── dumps/                    # sync logs (`sync_YYYY-MM-DD.log`)
```

## Database schema

Key tables (all live in the `mkdb` database):

| Table | Purpose |
|---|---|
| `films` | Film metadata. PK `film_id`, unique `slug` and `letterboxd_id`. `details_fetched_at` gates re-fetching. |
| `users` | Community members. PK `user_id`, unique `username` and `letterboxd_id`. `is_metro` / `is_lycan` bool flags track which network(s) a user belongs to (a user can be in both). |
| `ratings` | `UNIQUE (user_id, film_id)`, `rating numeric(2,1) CHECK 0.5–5.0`. Shared across networks — no duplication for users in both. |
| `user_similarity_scores` | `(user_a, user_b, network)`, `overlap_count`, `avg_rating_distance`, `similarity_score`. Symmetric. One row per pair per network. |
| `film_rankings_history` | `(film_id, week, network)`. Monotonic `week` counter; trimmed to last 3 weeks per network on each promote. |
| `letterboxd_profiles` | Cache of public watched films and watchlists, one row per username someone has entered on the site (members or not). PK `letterboxd_id`, unique lowercase `username`. `watched` / `watchlist` are `integer[]` of `film_id`, each with a `*_synced_at`. Safe to empty: it refills on demand. |
| `users_stg`, `ratings_stg` | Staging mirrors. Truncated at start of each sync, swapped in by promote. |

## Networks (metro vs lank)

Two parallel communities ride on the same `users` / `ratings` / `films` tables:

- **metro** (default) — the films-and-ratings pool from everyone the `metrodb` Letterboxd account follows. Surfaced at `mkdb.co` (`/`, `/film/...`, `/new`, `/members`, `/masterlist`, `/evil-mank`).
- **lank** — same pool restricted to users followed by the `lycandb` Letterboxd account. Surfaced at `mkdb.co/lank` (`/lank`, `/lank/film/...`, `/lank/new`, `/lank/members`).

The two seeds overlap (~25 users at time of writing). A user followed by both is stored once with `is_metro = is_lycan = true`; their ratings sync once. Each sync's discover step calls Letterboxd's API for both seeds in turn and OR-merges the network flags into one `users_stg` row per Letterboxd ID.

Each promote computes two ranking snapshots (one per network) into `film_rankings_history` and two similarity-score sets into `user_similarity_scores`. **Each network has its own week counter** — metro started at 1 in early 2026 and ticks weekly; lank started at 1 with the bootstrap and advances each Sunday alongside metro. They are not in lockstep. metro's HAVING floor is `>= 10` raters (community is ~340 users); lank lowers it to `>= 5` since the lycan pool is ~10× smaller.

## Hiding films you've seen

The main metro and lank rankings have a "Hide films you've seen" box. A visitor enters any public Letterboxd username and can switch on **Hide watched** and **Hide watchlist**. There is no sign-in, and the choice is remembered in that browser (`localStorage`, key `mkdb.hideFilms`).

- **Loaded on demand.** There is no scheduled sync. The first request for a username pages the list from Letterboxd (100 films per call, 2 calls per second: about 5 seconds for a typical member, 30 for someone with 5,000 films) and stores it in `letterboxd_profiles`. A copy older than 24 hours is still served immediately while a fresh one loads behind it.
- **Progress.** The client repeats `POST /api/profile/:username` until each list is `ready`. While loading, the response carries `count`, `total` (from the member's Letterboxd statistics) and `secondsLeft`, which drive the progress bar.
- **One load at a time.** Loads run in a single in-memory queue of up to 20 to stay polite to Letterboxd, and `secondsLeft` includes the loads ahead. A server restart drops the queue; the next poll starts the load again.
- **Real ranks are kept.** Films are hidden after ranking, so a list can read #3, #8, #11.
- **Private lists.** A private watchlist comes back empty, and the page says so.

Syncing all 357 members daily was considered in December 2026 and rejected for now: about 5,600 calls (51 minutes) for watched films, plus 4,700 (44 minutes) for watchlists.

## Environment variables

Copy [`.env.example`](.env.example) to `.env` at the repo root and fill in the values:

```bash
# Letterboxd API (https://api-docs.letterboxd.com/)
LETTERBOXD_CLIENT_ID=
LETTERBOXD_CLIENT_SECRET=
LETTERBOXD_REFRESH_TOKEN= # write scope, for the weekly top-1000 list updates

# PostgreSQL
DB_USER=                  # production
DB_PASSWORD=
DEV_DB_USER=              # local dev fallback (db/conn.ts falls back to these)
DEV_DB_PASSWORD=
DB_PORT=5432

# Express
PORT=3000
NODE_ENV=                 # set to "production" on the VPS
RATE_LIMIT_SKIP_IPS=      # optional, comma-separated IPs exempt from rate limiting (loopback already exempt)

# Weekly Discord post (scripts/post-weekly-update.ts)
DISCORD_TOKEN=            # same bot token the bot uses
MANK_CHANNEL_ID=          # defaults to the #mank channel if unset

# Critical alerts (lib/alert.ts) — email over HTTPS, not SMTP: the droplet has
# no MTA and DigitalOcean blocks outbound 25/587. ALERT_EMAIL_ENDPOINT defaults
# to Resend. Unset values disable sending; alerts still go to the run log.
ALERT_EMAIL_TO=
ALERT_EMAIL_FROM=
ALERT_EMAIL_API_KEY=
ALERT_EMAIL_ENDPOINT=

# Health check (scripts/healthcheck.ts) — override only for local testing.
HEALTHCHECK_BASE_URL=
HEALTHCHECK_STATE_FILE=
```

The `/lank` subset is not configured via env — it's the set of users followed by the `lycandb` Letterboxd account, discovered automatically each sync. See "Networks (metro vs lank)" above.

The Discord bot has its own [`discord-bot/.env.example`](discord-bot/.env.example) — copy it to `discord-bot/.env` and fill in `DISCORD_TOKEN`, `clientId`, one or more `guildId*` entries, `MKDB_API_BASE_URL`, and `MKDB_BASE_URL`. `deploy-commands` picks up every env var matching `/^guildId/i` and registers **that guild's own network command**: `guildIdMetro` gets `/mkdb`, `guildIdLycan` gets `/lkdb`, and a bare `guildId` (dev) gets both. So prod serves multiple servers with no code change, and neither guild can be handed the other's command. We prefer guild-scoped registration because it propagates instantly; global commands sit in Discord's CDN cache for up to an hour.

## Local development

The site needs two processes running: Node serves the API + images on port 3000, and the Vite dev server serves the React SPA on port 5173. Vite proxies `/api/*` and `/images/*` through to Node so the SPA sees a unified origin. The Discord bot is a third optional process — only needed if you're working on the bot.

```bash
# 1. Backend
npm install
npm run build
npm start                 # http://localhost:3000  (API + /images)

# 2. Frontend (separate terminal)
cd client
npm install
npm run dev               # http://localhost:5173  (SPA, with hot reload)

# 3. Discord bot (optional, separate terminal)
cd discord-bot
npm install
npm run build
npm run deploy-commands   # one-time: register slash commands with Discord
npm start                 # run the bot
```

The frontend deep-links — `/film/:slug`, `/members/:username`, `/members/:a/:b` — work in both dev and prod.

**In production there's no Vite dev server** — only the static bundle it produces. The deploy step is `npm run build && cd client && npm run build`, which writes the optimized SPA to `client/dist/` and compiles the backend to `dist/`. Node then serves that bundle via the `*` catchall in [server.ts](server.ts), alongside the API routes and `/images/*` static files. nginx sits in front and proxies all traffic to Node on `localhost:3000`. So Vite is a build-time tool in prod, not a runtime one.

## Local validation

```bash
npm run typecheck
npm run build
npm start
npm run smoke:api

cd client
npm run typecheck
npm run lint
npm run build
```

`sharp` ships native binaries via npm optional dependencies (one per platform). `npm install` picks the right one for the current `os`/`cpu`. If `npm start` ever fails with `Could not load the "sharp" module using the <platform> runtime`, the optional binary didn't install — usually because `node_modules` was populated under a different Node architecture. Repair:

```bash
rm -f node_modules/.package-lock.json
npm install --include=optional
```

## Weekly sync

Three stages, scheduled and monitored independently:

- `npm run sync` — discover community members → pull ratings into staging → fetch details + posters for new films. Truncates staging at the start so each run is self-contained. Recent runs take ~45-50 minutes. On a Letterboxd outage it stops and waits rather than skipping members — see [Outages and alerting](#outages-and-alerting).
- `npm run promote` — swap staging into live tables in one transaction, recompute similarity, append the new ranking week, trim history to 3 weeks, delete orphan films + posters. Typically <30 seconds.
- `npm run update-letterboxd-list:metro` / `:lank` — push the latest top 1000 for each network to Letterboxd ([mkdb-top-1000](https://letterboxd.com/samah_/list/mkdb-top-1000/) / [lkdb-top-1000](https://letterboxd.com/samah_/list/lkdb-top-1000/)) via the Letterboxd API. Auth uses `LETTERBOXD_REFRESH_TOKEN` (refresh_token grant — required for write scope on the owner's lists). ~40 seconds per run; a no-op run that finds the list already correct takes ~13s. See "Letterboxd list updates" below for why the rebuild looks the way it does.
- `npm run post-weekly-update` — post the weekly status to Discord **#mank** as the bot: the `MKDb Week N is now live` message plus five grid images (top ranked, risers, fallers, new entries, new departures) generated server-side by [`scripts/weekly-images.ts`](scripts/weekly-images.ts) with `sharp`. Needs `DISCORD_TOKEN`. Text is rendered via the bundled font in [`assets/fonts/Roboto.ttf`](assets/fonts/) (the VPS has no system fonts, so the script points fontconfig at the bundled font at runtime — nothing to install).

Promote, both list updates and the Discord post run as one **weekly pipeline** ([`scripts/weekly-pipeline.ts`](scripts/weekly-pipeline.ts)), fired hourly by cron. Each run does whatever is still outstanding this week, and finished steps are recorded in `weekly_pipeline_steps`, so a step that fails is retried on the next tick instead of being forgotten. Once the promote has run, the steps don't block each other: a failed list update doesn't stop the other list or the post. The post waits up to 2 hours for the lists, then goes out with a "working on it" note rather than claiming the list was updated. When the lists catch up later that week, the pipeline posts the missing "list has been updated on letterboxd" line as a short follow-up. It replaced a crontab `promote && list && list && post` chain that failed silently in December 2026 (see [Outages and alerting](#outages-and-alerting)). An advisory lock stops two runs from ever overlapping.

**The promote is gated on the sync having been complete.** [`scripts/preflight-promote.ts`](scripts/preflight-promote.ts) runs before the promote and holds it — nothing else in the pipeline runs that hour — unless every member in staging has both a watched count and at least one rating. Zero tolerance is deliberate: the rankings are an average across the whole community, so a member missing their ratings doesn't merely omit that member, it shifts every film they would have rated. A mostly-complete week is a wrong week, not a slightly stale one. Holding leaves last week's correct data live.

Because of that gate the pipeline is safe to re-run, so cron fires it **hourly** rather than once at Monday midnight. The gate holds quietly while a sync is still running or staging is incomplete. The first tick where the data is good promotes, and every tick after that is a few cheap queries. This is what keeps a week from being lost when a sync runs long (see below).

```bash
# Manual local run (one-off)
npm run build
npm run sync 2>&1    | tee dumps/sync_$(date +%F).log
npm run promote 2>&1 | tee dumps/promote_$(date +%F).log

# Manual VPS run (one-off, detached)
nohup npm run sync > dumps/sync_$(date +%F).log 2>&1 &
# wait for the sync to finish, then:
nohup npm run promote > dumps/promote_$(date +%F).log 2>&1 &
```

In production the **sync scheduler** fires at Sun 5:00 PM ET and the weekly pipeline hourly (so it promotes at Mon 12:00 AM ET once the sync is done). The source of truth is [`scripts/mkdb.crontab`](scripts/mkdb.crontab); install (or re-install on a new VPS) with:

```bash
crontab scripts/mkdb.crontab
crontab -l                # verify
```

The VPS timezone must be `America/New_York` (`timedatectl` to check, `timedatectl set-timezone America/New_York` to fix).

**Dynamic sync start time.** The sync no longer fires at a fixed clock time. Cron instead fires a wrapper ([`scripts/scheduled-sync.ts`](scripts/scheduled-sync.ts)) at Sun 5:00 PM ET that:

1. Reads the last 5 `dumps/sync_*.log` files, parses each `[sync] done in …` line
2. Computes `target_start = next_midnight − max(prior 5 durations) − 30 min`
3. Sleeps until `target_start`, then spawns `npm run sync`

So if the longest of the last 5 syncs took 1h 10m, sync starts at 10:20 PM (midnight − 1h 10m − 30m). If a week's sync is genuinely 4 hours, the next week's sync starts at 7:30 PM automatically — no crontab edit needed. The 5 PM cron-fire time gives the wrapper up to 7 hours of headroom to sleep, which covers any realistic max. If you ever exceed that, the wrapper logs a warning and starts sync immediately.

Tuning knobs live at the top of [`scripts/scheduled-sync.ts`](scripts/scheduled-sync.ts) — `LOOKBACK` (default 5 weeks), `BUFFER_MS` (default 30 min), `FALLBACK_DURATION_MS` (used when no prior logs exist).

Throughput: ~120 films/min for full detail fetches (measured during the initial backfill of ~59k films, which took ~9 hours). Steady-state weekly syncs only hit the detail endpoint for genuinely new films (`details_fetched_at IS NULL`); the bulk of runtime is paginating each member's ratings.

## Outages and alerting

### What the sync does when Letterboxd goes down

On 2026-09-20 Letterboxd degraded for several minutes mid-sync. The per-member
`try/catch` swallowed 26 consecutive failures, the sync exited 0, and promote
swapped the incomplete data into the live tables. Those members landed with a
`NULL num_films_watched`, which sorts first under `ORDER BY num_films_watched
DESC` and so took over page 1 of `/members` — where the client called
`.toLocaleString()` on it and crashed the render. The page was blank for ~14
hours and nothing reported a failure, because nothing had failed loudly: sync
exited 0, promote exited 0, nginx served 200s, and the API returned well-formed
JSON. Only the *content* was wrong.

The sync now stops on the first failed member and probes Letterboxd directly to
tell an outage apart from a member-specific problem:

- **Outage** — waits, re-probing every 30 minutes, then retries the *same*
  member in place. The cursor only advances once that member is ingested, so
  nothing is skipped. A 12-hour ceiling per run stops a sustained outage from
  leaving the sync hanging forever with staging half-populated.
- **Member-specific** (Letterboxd is answering, but this member fails 3 times —
  a deleted, renamed or private account) — recorded as incomplete and the run
  moves on. The promote gate then holds the week.

A sync that waits out an outage can finish many hours late, which is why the
promote chain runs hourly instead of once at midnight.

### December 2026: the silent list-update failure

Between Dec 14 and Dec 21 Letterboxd revoked the `LETTERBOXD_REFRESH_TOKEN` (`POST /auth/token` started returning `401 {"error":"invalid_grant"}`). On Monday the metro list update failed at authentication. The crontab `&&` chain then skipped the lank list and the #mank post, and since the `>>` redirect bound only to the last command, cron discarded the error. Every hourly rerun saw "already promoted" and stopped. mkdb.co had week 107 the whole time, but #mank stayed silent for a day and nothing alerted.

Fixed by the weekly pipeline (per-step retries and an alert on each failure) and by the health check, which now exchanges the refresh token every hour so a revoked token raises an alert within the hour, well before Monday's run. The updater fails at authentication before touching either list, so the public lists stay up and simply keep last week's contents until the token is replaced.

**Replacing the refresh token:** issue a new one through the authorization_code flow, put it in `LETTERBOXD_REFRESH_TOKEN` in `/root/mkdb/.env`, then either wait for the next hourly pipeline run or run `npm run weekly-pipeline` by hand. No restart is needed, because every job reads `.env` when it starts.

### Alerting

Critical alerts go out by email through [`lib/alert.ts`](lib/alert.ts). Delivery
is over an HTTPS provider API rather than SMTP because the droplet has no MTA
and DigitalOcean blocks outbound 25/587 — anything SMTP-shaped fails silently.
Configured via `ALERT_EMAIL_*` in `.env`; if those are unset, alerts still land
in the run log, loudly, and nothing crashes.

Alerts fire for the cases a human has to act on:

| Source | Fires when |
| --- | --- |
| `npm run sync` | the run finishes with incomplete members, or crashes outright |
| `npm run preflight-promote` | a week is still unpromotable 14h in (deduplicated to once per week via `promote_alert_log`) |
| `npm run weekly-pipeline` | a step (promote, either list, the post) fails — once per step per week with the tail of its output, plus one note when a retry recovers it |
| `npm run healthcheck` | a live-site check fails, or Letterboxd rejects the list-update refresh token (once per failure, plus one note on recovery) |

### Health check

[`scripts/healthcheck.ts`](scripts/healthcheck.ts) runs hourly and asserts on
response **content**, not status codes — every layer returned 200s throughout
the incident above, so an uptime pinger would have seen a healthy site. It
checks that the SPA shell still contains the React root, that both `/members`
endpoints return a full page with no null watched counts, and that both
rankings endpoints return films.

Failures are deduplicated through a state file (`logs/healthcheck-state.json`):
a check that keeps failing emails once and then stays quiet until it recovers,
so a persistent outage doesn't produce hourly mail. Recovery sends one note.

### Recovering from a bad week

```bash
# Repair only missing watched counts (seconds — no full re-sync needed)
npm run backfill-watched -- --dry-run
npm run backfill-watched

# Redo a week whose source data was wrong, keeping its week number
npm run sync
npm run preflight-promote -- --redo     # skips the already-promoted guard
node dist/scripts/promote.js --same-week
```

`--same-week` drops the current top ranking week per network so the promote's
`MAX(week) + 1` lands back on the same number, and does both in one transaction
so a failure leaves the existing week intact. Keeping the number matters because
the Letterboxd list and the #mank post both refer to "week N" — and because
risers/fallers derive from `MAX(week)` vs `MAX(week) - 1`, a redone week 94 is
still compared against week 93.

Ad-hoc #mank messages (for example, a note explaining a correction):

```bash
npm run mank-message post "some text"
npm run mank-message delete <messageId>
```

### Letterboxd list updates

The API has no atomic "replace all entries" operation, so the weekly top-1000 list is rebuilt in place. That would be visible to the public — the list shrinking to one entry and regrowing — so the rebuild runs while the list is **unpublished**. An unpublished list 404s for everyone but the owner, and entry mutations still work, so nobody sees a partial list; it flips back in one step at the end. On failure it is deliberately left hidden rather than republished half-built, and re-running the job recovers it from any state.

Behaviors established by probing the API (all verified against throwaway lists, not the live ones):

- `DELETE` position is **0-indexed**; `ADD`'s position field is **ignored** — ADDs always append.
- Many actions batch into one `PATCH`. Phase A shrinks 1000 → 1 in ~10 requests instead of ~999.
- An `ADD` batch is **all-or-nothing**: one unrecognized film ID rejects every entry in the request. Letterboxd retires IDs when it merges duplicate film entries, so a rejected batch is bisected to isolate the offender and add the rest. Dropped films are reported by ID and excluded from the final position check, capped at `MAX_REJECTED` — beyond that the run aborts rather than publish a list with a big hole.
- Lists cap at 1000 entries, can't be emptied, and duplicate ADDs are refused.

## API endpoints

Site routes (mounted at `/api`, see [`routes/filmRoutes.ts`](routes/filmRoutes.ts)):

| Route | Description |
|---|---|
| `GET /rankings` | Top film rankings with optional filters |
| `GET /film/:slug` | Film details + ratings histogram |
| `GET /risers`, `/fallers` | Week-over-week ranking changes |
| `GET /new-entries`, `/new-departures` | Films entering/leaving the top list |
| `GET /members` | Paginated community members |
| `GET /members/:username` | Member profile + their rating distribution |
| `GET /member/:username` | Member's nearest neighbors |
| `GET /neighbors/:a/:b` | Side-by-side neighbor comparison |
| `GET /neighbors-agreed/:a/:b` | Films two neighbors rated similarly |
| `GET /neighbors-differ/:a/:b` | Films two neighbors disagreed on |
| `POST /profile/:username?lists=watched,watchlist` | Load, or poll, a public Letterboxd profile for hiding films. `/rankings` and `/lank` then accept `hideFor`, `hideWatched` and `hideWatchlist` in `filters`. |
| `GET /evil-mank` | Bottom-ranked films (inverse of `/rankings`) |
| `GET /lank` | Top-ranked films restricted to the **lank** subset (users followed by `lycandb`) |
| `GET /lank/film/:slug` | Film details for the lank subset (lank rank, lank ratings only) |
| `GET /lank/risers`, `/lank/fallers`, `/lank/new-entries`, `/lank/new-departures` | Lank-only what's-new endpoints |
| `GET /lank/members` | Lank members listing (paginated) |
| `GET /lank/members/:username` | Lank member profile |
| `GET /lank/member/:username` | Lank member's nearest neighbors |
| `GET /lank/neighbors/:a/:b`, `/lank/neighbors-agreed/:a/:b`, `/lank/neighbors-differ/:a/:b` | Lank-context neighbor comparison |

Routes the Discord bot consumes (mounted at `/api/discord`, see [`routes/discordRoutes.ts`](routes/discordRoutes.ts)):

| Route | Description |
|---|---|
| `GET /films/search?query=…` | Resolve a search term to a slug + film payload |
| `GET /films/rank/:rank` | Film at the given top-rankings position |
| `GET /films/nearmank/:rank` | Film at the given near-mank position (top 100 of the films that just miss the ranking cutoff — 7–9 raters for metro, derived from each network's own threshold) |
| `GET /films/ratings?query=…` | Search a film and return its ratings histogram |
| `GET /films/by-contributor?query=…&type=Director\|Actor` | Films by a director or actor, joined against the database |
| `GET /top?limit=&filters=` | Backs `/mkdb top` — reuses the site's ranking query verbatim, so the bot and the website can't drift apart |
| `GET /filter-options` | Distinct genres / countries / languages, for autocomplete |
| `GET /directors/search?query=` | Director type-ahead, ordered by film count |
| `GET /posters-grid?slugs=…&labels=…` | Adaptive JPEG composite of 1-8 film posters (single row for 1-4, two rows for 5-8), generated on-demand by `sharp`. With `labels`, each poster is drawn as a numbered card. Slugs with no artwork fall back to the placeholder SVG. |

Every route above is also mounted under **`/api/discord/lank/…`**, ranked against the lycandb membership — that's what `/lkdb` calls. Posters and the filter vocabularies come from the shared `films` table, so both prefixes reuse those handlers.

### Rate limits

External clients are rate-limited per IP via [`express-rate-limit`](https://www.npmjs.com/package/express-rate-limit):

- **100 req/min** for any `/api/*` route
- **30 req/min** for `films/by-contributor` and `posters-grid` under both `/api/discord` and `/api/discord/lank` (these hit the Letterboxd API and run `sharp`)

Loopback (`127.0.0.1`, `::1`) is exempt — that's how mankbot reaches the API in prod, by calling `http://localhost:3000` directly. Add comma-separated IPs to `RATE_LIMIT_SKIP_IPS` to exempt others. Pagination endpoints also cap `?limit=N` at 500.

## Discord bot

mankbot serves both communities from one application, with one command per network: **`/mkdb`** in the Metropolis guild and **`/lkdb`** in the Lycan guild. The subcommands are identical — only the branding (MKDb/LKDb), the API prefix, and the links differ — so there is exactly one implementation of each, parameterized by [`discord-bot/commands/mkdb/_brand.ts`](discord-bot/commands/mkdb/_brand.ts). All replies are paginated embeds with ⏮ ◀ ▶ ⏭ buttons where applicable.

| Subcommand | Description |
|---|---|
| `search query:<text>` | Search for a film |
| `rank number:<1–1000>` | Film at the given rank |
| `random scope:<top1000\|ultramank\|nearmank>` | Random film from the chosen bucket |
| `ratings query:<text>` | Show community ratings for a film |
| `director query:<text>` | Films directed by someone, matched against the database |
| `actor query:<text>` | Films an actor appeared in, matched against the database |
| `top [count] [filters…]` | Top ranked films (1–120, default 40) with the same filters as the website |

**Which guild sees which command** is decided at registration, not at runtime: `deploy-commands` reads the suffix on each `guildId*` env var (`guildIdMetro` → `/mkdb`, `guildIdLycan` → `/lkdb`), so a guild is only ever sent its own network's command. A bare `guildId=…` (the local dev server) gets both so either can be tested.

`top` accepts every filter the web UI has — `genres`, `directors`, `countries`, `languages`, plus year/runtime/rating-count ranges. The list filters take a comma-separated string where a leading `-` excludes, e.g. `countries: japan, -usa`. Multiple values are ANDed (`japan,france` means co-productions, not either). Each option autocompletes: only the segment being typed is completed and the choice carries the whole rebuilt string, so picking one appends rather than replaces. Directors are queried live (~29k names, kept in film-count order); the other vocabularies come from a 30-minute cache.

`director`, `actor`, and `top` attach a numbered card grid — 1 to 8 tiles depending on how many films land on that page — so a row in the text list maps to a tile at a glance. It's rendered by the `posters-grid` endpoint and uploaded as a Discord file attachment, so no public image URL is required.

`post-weekly-update` posts to **#mank** as the bot; that needs Send Messages **and** Attach Files in the channel.

## Production

Hosted on a DigitalOcean droplet. Process management with pm2:

```bash
pm2 list                  # server (Node) + mankbot (Discord)
pm2 logs server           # tail Node logs
pm2 restart server
```

**First-time pm2 setup** (or after wiping the process list):

```bash
npm run build && cd client && npm run build && cd ..
pm2 start dist/server.js --name server
cd discord-bot && npm ci && npm run build
pm2 start dist/index.js --name mankbot --cwd "$PWD"
cd ..
pm2 save
```

**Deploying new code** — `dist/` is gitignored on every layer, so TypeScript must be compiled on the VPS from source on every deploy. If only one layer changed, only that layer needs to be rebuilt and restarted.

```bash
git pull
npm ci
npm run build             # compile backend TypeScript → dist/
cd client && npm run build && cd ..    # compile SPA → client/dist/
cd discord-bot && npm ci && npm run build && cd ..   # compile bot → discord-bot/dist/
pm2 restart server
pm2 restart mankbot
```

If the change adds a file under `sql/`, apply it before restarting: `sudo -u postgres psql mkdb < sql/<file>.sql`.

PostgreSQL runs locally on the droplet (UNIX socket, peer auth). nginx terminates TLS (Let's Encrypt) and reverse-proxies all traffic — including `/images/*` and the SPA HTML — to Node on `localhost:3000`. Posters and avatars are served from disk by Express's static middleware (`app.use('/images', express.static(...))`); the React `client/dist` bundle is served the same way.

**nginx forwarded-headers:** the `location /` block in the vhost forwards client identity so the rate limiter sees real IPs (without these, Express sees every request as coming from `127.0.0.1` and skips the limit):

```nginx
proxy_set_header X-Real-IP $remote_addr;
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
proxy_set_header X-Forwarded-Proto $scheme;
```

Express trusts one proxy hop (`app.set('trust proxy', 1)` in [`server.ts`](server.ts)) when `NODE_ENV=production`.

**Bot's API base URL:** on the VPS, `discord-bot/.env` sets `MKDB_API_BASE_URL=http://localhost:3000/api/discord` so mankbot reaches the API via loopback — faster (no nginx round-trip) and rate-limit-exempt.

**SSH access:** key-only (Ed25519). Password authentication is disabled, root login is `prohibit-password`. fail2ban watches the systemd journal and bans IPs after repeated SSH failures.

## License

ISC.
