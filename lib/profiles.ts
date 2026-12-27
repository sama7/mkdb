// Public Letterboxd watched films and watchlists for any username, cached in
// letterboxd_profiles. Nothing here needs the member to sign in.
//
// A list is fetched the first time somebody asks for it and again once it is
// older than STALE_AFTER_MS. A big account takes about half a minute (100 films
// per call, 2 calls per second), so loads run in the background and the client
// polls loadProfile() until each list is ready.
import pool from '../db/conn.js';
import { apiRequest, paginate } from '../sync/lbx-client.js';
import type { ProfileListKind, ProfileListStatus, ProfileStatus } from '../types/api.js';

const STALE_AFTER_MS = 24 * 60 * 60 * 1000;
/** After a failed load, answer with the error for this long before retrying. */
const RETRY_AFTER_MS = 60 * 1000;
/** Loads run one at a time, so this bounds the work anonymous visitors can queue. */
const MAX_QUEUED_LOADS = 20;
const PER_PAGE = 100;
/** Measured pace of a page: the client's 500 ms throttle plus a little overhead. */
const SECONDS_PER_PAGE = 0.55;
const USERNAME_RE = /^[a-z0-9_]{1,40}$/;

interface ProfileRow {
    letterboxd_id: string;
    username: string;
    watched_count: number | null;
    watched_synced_at: Date | null;
    watchlist_count: number | null;
    watchlist_synced_at: Date | null;
}

interface Load {
    loaded: number;
    /** List size according to the member's statistics, once that call returns. */
    total?: number;
    failedAt?: number;
}

// In queue order: a Map iterates by insertion, which secondsLeft() relies on.
const loads = new Map<string, Load>();
let queue: Promise<void> = Promise.resolve();
let queued = 0;

export class ProfileError extends Error {
    constructor(readonly status: number, message: string) {
        super(message);
    }
}

export function normalizeUsername(raw: unknown): string | null {
    const username = String(raw ?? '').trim().replace(/^@/, '').toLowerCase();
    return USERNAME_RE.test(username) ? username : null;
}

async function readProfile(username: string): Promise<ProfileRow | null> {
    const { rows } = await pool.query<ProfileRow>(
        `SELECT letterboxd_id, username,
                cardinality(watched) AS watched_count, watched_synced_at,
                cardinality(watchlist) AS watchlist_count, watchlist_synced_at
           FROM letterboxd_profiles WHERE username = $1`,
        [username],
    );
    return rows[0] ?? null;
}

interface MemberSearchResponse {
    items?: { member?: { id: string; username: string } }[];
}

/** Community members are already in `users`; anyone else is looked up on Letterboxd. */
async function findLetterboxdId(username: string): Promise<string | null> {
    const { rows } = await pool.query<{ letterboxd_id: string }>(
        'SELECT letterboxd_id FROM users WHERE lower(username) = $1 AND letterboxd_id IS NOT NULL',
        [username],
    );
    if (rows[0]) return rows[0].letterboxd_id;

    const search = await apiRequest<MemberSearchResponse>('GET', '/search', {
        query: { input: username, include: 'MemberSearchItem', perPage: '20' },
        maxRetries: 2,
    });
    return search.items?.find((i) => i.member?.username.toLowerCase() === username)?.member?.id ?? null;
}

async function createProfile(username: string): Promise<ProfileRow> {
    const id = await findLetterboxdId(username);
    if (!id) throw new ProfileError(404, `No Letterboxd account called "${username}"`);
    // Keyed on the Letterboxd ID so a renamed account keeps its row.
    await pool.query(
        `INSERT INTO letterboxd_profiles (letterboxd_id, username) VALUES ($1, $2)
         ON CONFLICT (letterboxd_id) DO UPDATE SET username = EXCLUDED.username`,
        [id, username],
    );
    return (await readProfile(username))!;
}

async function fetchList(letterboxdId: string, kind: ProfileListKind, load: Load): Promise<void> {
    const memberRelationship = kind === 'watched' ? 'Watched' : 'InWatchlist';
    const ids: string[] = [];
    for await (const film of paginate<{ id: string }>('/films', { member: letterboxdId, memberRelationship, perPage: PER_PAGE })) {
        ids.push(film.id);
        load.loaded = ids.length;
    }
    // Written only once every page has arrived, so a failure part-way through
    // leaves the previous copy in place. `kind` is a fixed union, not user input.
    await pool.query(
        `UPDATE letterboxd_profiles
            SET ${kind} = ARRAY(SELECT film_id FROM films WHERE letterboxd_id = ANY($2::text[])),
                ${kind}_synced_at = NOW()
          WHERE letterboxd_id = $1`,
        [letterboxdId, ids],
    );
}

interface MemberStatistics {
    counts?: { watches?: number; watchlist?: number };
}

/** Best effort: without a total the client shows a bar with no percentage. */
async function fetchTotal(letterboxdId: string, kind: ProfileListKind, load: Load): Promise<void> {
    try {
        const { counts } = await apiRequest<MemberStatistics>('GET', `/member/${encodeURIComponent(letterboxdId)}/statistics`, { maxRetries: 1 });
        load.total = kind === 'watched' ? counts?.watches : counts?.watchlist;
    } catch (err) {
        console.warn(`[profiles] no ${kind} total for ${letterboxdId}:`, err.message);
    }
}

function secondsLeft(load: Load): number | undefined {
    let pages = 0;
    for (const other of loads.values()) {
        if (other.failedAt) continue;
        if (other.total === undefined) return undefined;
        pages += Math.max(1, Math.ceil((other.total - other.loaded) / PER_PAGE));
        if (other === load) break;
    }
    return Math.ceil(pages * SECONDS_PER_PAGE);
}

/** Queue a load unless one is already running, queued or has just failed. */
function startLoad(letterboxdId: string, kind: ProfileListKind): Load {
    const key = `${letterboxdId}:${kind}`;
    const existing = loads.get(key);
    if (existing && (!existing.failedAt || Date.now() - existing.failedAt < RETRY_AFTER_MS)) return existing;
    if (queued >= MAX_QUEUED_LOADS) throw new ProfileError(503, 'Too many people are loading films right now. Try again in a minute.');

    const load: Load = { loaded: 0 };
    loads.delete(key);   // a retry goes to the back of the queue
    loads.set(key, load);
    void fetchTotal(letterboxdId, kind, load);
    queued++;
    queue = queue.then(async () => {
        try {
            await fetchList(letterboxdId, kind, load);
            loads.delete(key);
        } catch (err) {
            console.error(`[profiles] ${kind} load failed for ${letterboxdId}:`, err.message);
            load.failedAt = Date.now();
        } finally {
            queued--;
        }
    });
    return load;
}

function listStatus(profile: ProfileRow, kind: ProfileListKind): ProfileListStatus {
    const syncedAt = profile[`${kind}_synced_at`];
    const count = profile[`${kind}_count`] ?? 0;
    if (syncedAt) {
        // A day-old copy is still useful: serve it and refresh behind it.
        if (Date.now() - syncedAt.getTime() > STALE_AFTER_MS) {
            try { startLoad(profile.letterboxd_id, kind); } catch { /* queue full, so refresh next time */ }
        }
        return { state: 'ready', count };
    }
    const load = startLoad(profile.letterboxd_id, kind);
    if (load.failedAt) return { state: 'error', count: 0 };
    return { state: 'loading', count: load.loaded, total: load.total, secondsLeft: secondsLeft(load) };
}

/** Report the requested lists for a username, starting any load that is needed. */
export async function loadProfile(username: string, kinds: ProfileListKind[]): Promise<ProfileStatus> {
    const profile = await readProfile(username) ?? await createProfile(username);
    const status: ProfileStatus = { username: profile.username };
    for (const kind of kinds) status[kind] = listStatus(profile, kind);
    return status;
}
