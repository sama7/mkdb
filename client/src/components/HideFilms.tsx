import { useState, type FormEvent } from 'react';
import type { ProfileListKind } from '../../../types/api';
import type { HideFilmsState } from '../hideFilms';
import '../filters.css';

const LISTS: { kind: ProfileListKind; label: string }[] = [
    { kind: 'watched', label: 'Hide watched' },
    { kind: 'watchlist', label: 'Hide watchlist' },
];

function timeLeft(seconds: number): string {
    if (seconds <= 3) return 'Almost done';
    if (seconds < 60) return `About ${seconds < 10 ? seconds : Math.ceil(seconds / 5) * 5} seconds left`;
    const minutes = Math.ceil(seconds / 60);
    return `About ${minutes} minute${minutes === 1 ? '' : 's'} left`;
}

/** Hide the films a Letterboxd member has watched or watchlisted. */
const HideFilms = ({ hide }: { hide: HideFilmsState }) => {
    const { settings, update, status, error } = hide;
    const [draft, setDraft] = useState('');

    const submit = (e: FormEvent) => {
        e.preventDefault();
        const username = draft.trim().replace(/^@/, '').toLowerCase();
        if (username) update({ username });
        setDraft('');
    };

    if (!settings.username) {
        return (
            <div className="filters-panel">
                <form className="hide-films" onSubmit={submit}>
                    <label className="hide-films-prompt" htmlFor="hide-films-username">Hide films you’ve seen</label>
                    <div className="hide-films-entry">
                        <input
                            id="hide-films-username"
                            type="text"
                            placeholder="Letterboxd username"
                            autoCapitalize="none"
                            autoCorrect="off"
                            autoComplete="off"
                            spellCheck={false}
                            value={draft}
                            onChange={(e) => setDraft(e.target.value)}
                        />
                        <button type="submit" className={`filters-apply${draft.trim() ? ' is-dirty' : ''}`}>Go</button>
                    </div>
                </form>
            </div>
        );
    }

    const enabled = LISTS.filter(({ kind }) => settings[kind]);
    const loading = enabled.flatMap(({ kind }) => {
        const list = status?.[kind];
        return list?.state === 'loading' ? [list] : [];
    });
    // Before the first reply there is nothing to report but that we're on it.
    const isBusy = !error && (loading.length > 0 || enabled.some(({ kind }) => !status?.[kind]));
    const loaded = loading.reduce((sum, list) => sum + list.count, 0);
    const hasTotal = loading.length > 0 && loading.every((list) => list.total !== undefined);
    const total = loading.reduce((sum, list) => sum + (list.total ?? 0), 0);
    // Stops short of full: the last step is saving the list, not fetching it.
    const percent = hasTotal && total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : null;
    const seconds = loading.every((list) => list.secondsLeft !== undefined)
        ? Math.max(0, ...loading.map((list) => list.secondsLeft ?? 0))
        : null;
    const emptyWatchlist = settings.watchlist && status?.watchlist?.state === 'ready' && status.watchlist.count === 0;

    return (
        <div className="filters-panel">
            <div className="hide-films">
                <div className="hide-films-user">
                    <span className="hide-films-name">{settings.username}</span>
                    <button type="button" className="filters-reset" onClick={() => update({ username: '' })}>Change</button>
                </div>
                <div className="hide-films-switches">
                    {LISTS.map(({ kind, label }) => (
                        <label className="hide-switch" key={kind}>
                            <input
                                type="checkbox"
                                role="switch"
                                checked={settings[kind]}
                                onChange={(e) => update({ [kind]: e.target.checked })}
                            />
                            <span className="hide-switch-track" aria-hidden="true" />
                            {label}
                        </label>
                    ))}
                </div>
                <div className="hide-films-status" role="status">
                    {error && <span className="is-error">{error}</span>}
                    {!isBusy && !error && emptyWatchlist && 'This watchlist is empty or private.'}
                </div>
                {isBusy && (
                    <div className="hide-progress">
                        <div className="hide-progress-text">
                            <span>
                                {percent === null
                                    ? 'Getting your films from Letterboxd…'
                                    : `Getting your films: ${loaded.toLocaleString()} of ${total.toLocaleString()}`}
                            </span>
                            {percent !== null && seconds !== null && <span>{timeLeft(seconds)}</span>}
                        </div>
                        <div
                            className={`hide-progress-track${percent === null ? ' is-indeterminate' : ''}`}
                            role="progressbar"
                            aria-label="Loading films from Letterboxd"
                            aria-valuemin={0}
                            aria-valuemax={100}
                            aria-valuenow={percent ?? undefined}
                        >
                            <div className="hide-progress-bar" style={percent === null ? undefined : { width: `${percent}%` }} />
                        </div>
                    </div>
                )}
            </div>
        </div>
    );
};

export default HideFilms;
