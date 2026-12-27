import { useCallback, useEffect, useState } from 'react';
import type { ProfileListKind, ProfileStatus } from '../../types/api';

const STORAGE_KEY = 'mkdb.hideFilms';
const POLL_MS = 1500;
const RATE_LIMITED_RETRY_MS = 5000;

export interface HideSettings {
    username: string;
    watched: boolean;
    watchlist: boolean;
}

/** The ranking-filter fields the API understands (see RankingFilters). */
export interface HideParams {
    hideFor?: string;
    hideWatched?: boolean;
    hideWatchlist?: boolean;
}

const EMPTY: HideSettings = { username: '', watched: true, watchlist: false };

function readSettings(): HideSettings {
    try {
        const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}');
        return {
            username: typeof saved.username === 'string' ? saved.username : EMPTY.username,
            watched: typeof saved.watched === 'boolean' ? saved.watched : EMPTY.watched,
            watchlist: typeof saved.watchlist === 'boolean' ? saved.watchlist : EMPTY.watchlist,
        };
    } catch {
        return EMPTY;   // storage blocked or corrupted
    }
}

/**
 * The visitor's "hide films" choice, remembered in this browser, plus the state
 * of their Letterboxd lists on the server. `params` only names a list once it
 * has loaded, so the rankings refetch at the moment there is something to hide.
 */
export function useHideFilms() {
    const [settings, setSettings] = useState<HideSettings>(readSettings);
    const [status, setStatus] = useState<ProfileStatus | null>(null);
    const [error, setError] = useState<string | null>(null);
    const { username, watched, watchlist } = settings;

    const update = useCallback((next: Partial<HideSettings>) => {
        setSettings((current) => ({ ...current, ...next }));
    }, []);

    useEffect(() => {
        try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(settings));
        } catch { /* storage blocked: the choice just won't be remembered */ }
    }, [settings]);

    useEffect(() => {
        setError(null);
        const lists = [watched && 'watched', watchlist && 'watchlist'].filter(Boolean).join(',');
        if (!username || !lists) return;

        let cancelled = false;
        let timer: ReturnType<typeof setTimeout>;
        const poll = async () => {
            try {
                const res = await fetch(`/api/profile/${encodeURIComponent(username)}?lists=${lists}`, { method: 'POST' });
                const body = await res.json().catch(() => ({}));
                if (cancelled) return;
                if (res.status === 429) {   // our own per-IP limit, not a failure
                    timer = setTimeout(poll, RATE_LIMITED_RETRY_MS);
                    return;
                }
                if (!res.ok) {
                    setError(body.error || 'Something went wrong. Try again in a minute.');
                    return;
                }
                const next = body as ProfileStatus;
                setStatus(next);
                if (next.watched?.state === 'error' || next.watchlist?.state === 'error') {
                    setError('Couldn’t load this account from Letterboxd. Try again in a minute.');
                } else if (next.watched?.state === 'loading' || next.watchlist?.state === 'loading') {
                    timer = setTimeout(poll, POLL_MS);
                }
            } catch {
                if (!cancelled) setError('Couldn’t reach MKDB. Check your connection.');
            }
        };
        poll();
        return () => { cancelled = true; clearTimeout(timer); };
    }, [username, watched, watchlist]);

    const current = status?.username === username ? status : null;
    const isReady = (kind: ProfileListKind) => settings[kind] && current?.[kind]?.state === 'ready';
    const hideWatched = isReady('watched');
    const hideWatchlist = isReady('watchlist');
    const params: HideParams = hideWatched || hideWatchlist ? { hideFor: username, hideWatched, hideWatchlist } : {};

    // Handed out as a string so it is stable across renders and safe as an
    // effect dependency.
    return { settings, update, status: current, error, paramsKey: JSON.stringify(params) };
}

export type HideFilmsState = ReturnType<typeof useHideFilms>;
