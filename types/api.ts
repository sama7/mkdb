export type PgNumeric = string;
export type PgCount = string;
export type Genre = string;

export type GenreFilterMode = 'include' | 'exclude';
/** Tri-state multi-select: a value is either included, excluded, or absent. */
export type MultiSelectFilters = Record<string, GenreFilterMode>;
export type GenreFilters = MultiSelectFilters;

/** The `films` array columns that support include/exclude multi-select. */
export const ARRAY_FILTER_FIELDS = ['genres', 'directors', 'countries', 'languages'] as const;
export type ArrayFilterField = (typeof ARRAY_FILTER_FIELDS)[number];

export interface RankingFilters {
  page?: string | number;
  minYear?: string | number;
  maxYear?: string | number;
  minRatings?: string | number;
  maxRatings?: string | number;
  minRuntime?: string | number;
  maxRuntime?: string | number;
  limit?: string | number;
  genres?: MultiSelectFilters;
  directors?: MultiSelectFilters;
  countries?: MultiSelectFilters;
  languages?: MultiSelectFilters;
  /** Letterboxd username whose films the two flags below hide. */
  hideFor?: string;
  hideWatched?: boolean;
  hideWatchlist?: boolean;
}

/** Public Letterboxd lists that can be hidden from the rankings. */
export const PROFILE_LIST_KINDS = ['watched', 'watchlist'] as const;
export type ProfileListKind = (typeof PROFILE_LIST_KINDS)[number];

export interface ProfileListStatus {
  state: 'loading' | 'ready' | 'error';
  /** Films fetched so far while loading, films known to MKDB once ready. */
  count: number;
  /** Size of the list on Letterboxd. Absent until known. */
  total?: number;
  /** Estimated time left, including any loads queued ahead of this one. */
  secondsLeft?: number;
}

export type ProfileStatus = { username: string } & Partial<Record<ProfileListKind, ProfileListStatus>>;

/** Distinct values available for the multi-select filters (see /api/filter-options). */
export interface FilterOptions {
  countries: string[];
  languages: string[];
  genres: string[];
}

export interface FilmRanking {
  total_count: PgCount;
  ranking: PgCount;
  title: string;
  year: number | null;
  slug: string;
  genres: Genre[];
  average_rating: PgNumeric;
  rating_count: PgCount;
}

export interface Film {
  title: string;
  year: number | null;
  slug?: string;
  directors?: string[];
  genres?: Genre[];
  countries?: string[];
  languages?: string[];
  runtime?: number | null;
  synopsis?: string | null;
  average_rating?: PgNumeric;
  rating_count?: PgCount;
  current_rank?: number | PgCount | null;
  previous_rank?: number | PgCount | null;
}

export interface Rating {
  username: string;
  display_name: string;
  rating: PgNumeric;
}

export interface FilmDetailsResponse {
  film: Film;
  ratings: Rating[];
}

export interface User {
  user_id: number;
  username: string;
  display_name: string;
  num_films_watched: number | null;
}

export interface MemberDetails extends User {
  avg_rating: PgNumeric | null;
}

export interface SearchResult {
  slug: string;
  film: Film;
}
