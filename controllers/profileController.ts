import type { Request, Response } from 'express';
import { loadProfile, normalizeUsername, ProfileError } from '../lib/profiles.js';
import { PROFILE_LIST_KINDS } from '../types/api.js';

// POST because the first request for a username starts a Letterboxd load. The
// client repeats the same request to poll for progress.
export const postProfile = async (req: Request<{ username: string }>, res: Response) => {
    const username = normalizeUsername(req.params.username);
    if (!username) {
        res.status(400).json({ error: 'That doesn’t look like a Letterboxd username' });
        return;
    }
    const requested = String(req.query.lists ?? '').split(',');
    try {
        res.json(await loadProfile(username, PROFILE_LIST_KINDS.filter((kind) => requested.includes(kind))));
    } catch (error) {
        if (error instanceof ProfileError) {
            res.status(error.status).json({ error: error.message });
            return;
        }
        console.error(`Error loading Letterboxd profile ${username}:`, error);
        res.status(502).json({ error: 'Couldn’t reach Letterboxd. Try again in a minute.' });
    }
};
